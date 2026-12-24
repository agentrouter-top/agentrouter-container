import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentBridgeClient } from '@agentrouter-top/agent-bridge'
import {
  BridgeAgentProfileResponseSchema,
  DEFAULT_FALLBACK_ANNOTATION_PRESETS,
  ProjectAnnotationSchema,
  ProjectEventSchema,
  SaveDraftFileResponseSchema,
} from '@agentrouter-top/container-protocol'
import { loadRuntimeConfig } from '../server/config.ts'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import { startContainerRuntime } from '../server/index.ts'

interface TestDatabase {
  databaseUrl: string
  close: () => Promise<void>
}

async function createTestDatabase(): Promise<TestDatabase> {
  const externalUrl = process.env.TEST_DATABASE_URL?.trim()
  if (externalUrl) {
    const pool = createDatabasePool(externalUrl)
    await bootstrapSchema(pool)
    await pool.query(
      `TRUNCATE TABLE project_annotations, project_usage_reports, project_usage_conversations,
                      credit_ledger, credit_holds, credit_accounts,
                      topup_orders, customer_accounts,
                      vault_items, vault_profiles, sandbox_files,
                      project_events, projects, container_config CASCADE`,
    )
    await pool.end()
    return { databaseUrl: externalUrl, close: async () => {} }
  }

  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const rawConn = socketServer.getServerConn()
  const portMatch = rawConn.match(/:(\d+)$/)
  if (!portMatch) throw new Error(`Unexpected PGLiteSocketServer conn: ${rawConn}`)
  const databaseUrl = `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`
  return {
    databaseUrl,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
    },
  }
}

async function openSseReader(
  url: string,
  headers: Record<string, string>,
): Promise<{
  readUntil: (
    predicate: (frames: Array<{ event: string; data: unknown }>, rawText: string) => boolean,
    timeoutMs?: number,
  ) => Promise<{ frames: Array<{ event: string; data: unknown }>; rawText: string }>
  close: () => void
}> {
  const controller = new AbortController()
  const res = await fetch(url, {
    headers: { Accept: 'text/event-stream', ...headers },
    signal: controller.signal,
  })
  if (!res.ok || !res.body) {
    throw new Error(`Failed to open SSE stream: ${res.status}`)
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  const frames: Array<{ event: string; data: unknown }> = []
  let rawText = ''
  let buffer = ''
  let eventName = 'message'
  let dataLines: string[] = []

  const flush = () => {
    if (dataLines.length === 0) {
      eventName = 'message'
      return
    }
    const raw = dataLines.join('\n')
    const name = eventName
    eventName = 'message'
    dataLines = []
    try {
      frames.push({ event: name, data: JSON.parse(raw) })
    } catch {
      frames.push({ event: name, data: raw })
    }
  }

  // Wait for initial `: connected` chunk and initial drain to settle for pglite-socket
  const firstChunk = await reader.read()
  if (firstChunk.value) {
    const chunkText = decoder.decode(firstChunk.value, { stream: true })
    rawText += chunkText
    buffer += chunkText
    const lines = buffer.split(/\r?\n/)
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (line === '') flush()
      else if (line.startsWith(':')) { /* keepalive */ }
      else if (line.startsWith('event:')) eventName = line.slice(6).trim()
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
    }
  }
  await new Promise((r) => setTimeout(r, 80))

  return {
    readUntil: async (predicate, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline && !predicate(frames, rawText)) {
        const remaining = Math.max(10, deadline - Date.now())
        const next = await Promise.race([
          reader.read(),
          new Promise<{ done: true; value: undefined }>((resolve) =>
            setTimeout(() => resolve({ done: true, value: undefined }), remaining),
          ),
        ])
        if (next.done || !next.value) break
        const chunkText = decoder.decode(next.value, { stream: true })
        rawText += chunkText
        buffer += chunkText
        const lines = buffer.split(/\r?\n/)
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          if (line === '') {
            flush()
          } else if (line.startsWith(':')) {
            // keepalive
          } else if (line.startsWith('event:')) {
            eventName = line.slice(6).trim()
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart())
          }
        }
      }
      return { frames, rawText }
    },
    close: () => {
      controller.abort()
      try {
        reader.releaseLock()
      } catch {
        // ignore
      }
    },
  }
}

describe('Domain-Agnostic Annotations, Working-Draft Save, Agent Profile & SSE Stream', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('enforces 100% domain-agnostic server core in server/{db,config,store,http}.ts', async () => {
    const serverDir = path.resolve(import.meta.dirname, '../server')
    const files = ['db.ts', 'config.ts', 'store.ts', 'http.ts']
    const forbiddenGeneral = ['标书', '招标', 'bid-delivery', 'tiptap']

    for (const file of files) {
      const content = await readFile(path.join(serverDir, file), 'utf8')
      for (const term of forbiddenGeneral) {
        expect(content, `${file} must not contain "${term}"`).not.toContain(term)
      }
      if (file === 'db.ts' || file === 'config.ts') {
        expect(content, `${file} must not special-case docx`).not.toMatch(/docx/i)
        expect(content, `${file} must not special-case pdf`).not.toMatch(/pdf/i)
      }
    }

    // Also verify annotation/draft modules and store facade have zero docx/pdf special cases
    const storeSrc = await readFile(path.join(serverDir, 'store.ts'), 'utf8')
    expect(storeSrc).not.toMatch(/docx|pdf/i)

    const annSrc = await readFile(
      path.join(serverDir, 'domains', 'projects', 'annotations-repo.ts'),
      'utf8',
    )
    expect(annSrc).not.toMatch(/docx|pdf/i)

    const sandboxSrc = await readFile(
      path.join(serverDir, 'domains', 'spaces', 'sandbox-files-repo.ts'),
      'utf8',
    )
    const draftSectionStart = sandboxSrc.indexOf('async saveWorkingDraftFile')
    const draftSectionEnd = sandboxSrc.indexOf('async getSandboxManifest')
    expect(draftSectionStart).toBeGreaterThan(-1)
    expect(draftSectionEnd).toBeGreaterThan(draftSectionStart)
    const draftSection = sandboxSrc.slice(draftSectionStart, draftSectionEnd)
    expect(draftSection).not.toMatch(/docx|pdf/i)
  })

  it(
    'loads optional agentProfile from env & instructions file, preserving null isolationProfileId by default',
    { timeout: 30_000 },
    async () => {
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-agent-profile-'))
      cleanups.push(() => rm(tmpDir, { recursive: true, force: true }))
      const instructionsPath = path.join(tmpDir, 'instructions.md')
      await writeFile(instructionsPath, '# Custom Coordinator Instructions\nFollow domain presets.', 'utf8')

      // 1. Default config leaves isolationProfileId null (does not touch legacy watch paths)
      const defaultCfg = loadRuntimeConfig({
        DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/postgres',
        BRIDGE_TOKEN: 'brg_profile_default',
      })
      expect(defaultCfg.agentProfile.isolationProfileId).toBeNull()
      expect(defaultCfg.agentProfile.recipe).toBe('generic-workspace-v1')
      expect(defaultCfg.agentProfile.executionMode).toBe('local_bridge')
      expect(defaultCfg.agentProfile.bundleRef).toBeNull()
      expect(defaultCfg.agentProfile.instructionsMarkdown).toBeNull()

      // 2. Explicit env overrides + AGENT_PROFILE_JSON + AGENT_INSTRUCTIONS_FILE
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-profile-storage-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_profile_test',
        AUTH_MODE: 'dev_header',
        AGENT_PROFILE_JSON: JSON.stringify({
          defaultRunner: 'agy',
          frontdeskModel: 'Gemini Helium (Low)',
          workerModel: 'Gemini Neon (High)',
          maxConcurrentSpecialists: 4,
        }),
        AGENT_RECIPE: 'custom-board-v1',
        AGENT_EXECUTION_MODE: 'cloud_sandbox',
        AGENT_BUNDLE_REF: 'https://bundles.example.com/custom-board/v2.json',
        AGENT_BUNDLE_VERSION: '2.1.0',
        AGENT_ISOLATION_PROFILE_ID: 'iso-board-prod',
        AGENT_BUNDLE_CHECKSUM: 'a'.repeat(64),
        AGENT_INSTRUCTIONS_FILE: instructionsPath,
        SSE_POLL_INTERVAL_MS: '60000',
      })
      cleanups.push(() => runtime.close())

      const bridge = new AgentBridgeClient({
        baseUrl: runtime.baseUrl,
        token: 'brg_profile_test',
        agentId: 'agent-profile-check',
      })
      const profile = await bridge.getAgentProfile()
      expect(profile).not.toBeNull()
      const parsed = BridgeAgentProfileResponseSchema.parse(profile)
      expect(parsed.recipe).toBe('custom-board-v1')
      expect(parsed.executionMode).toBe('cloud_sandbox')
      expect(parsed.isolationProfileId).toBe('iso-board-prod')
      expect(parsed.bundleRef).toBe('https://bundles.example.com/custom-board/v2.json')
      expect(parsed.bundleVersion).toBe('2.1.0')
      expect(parsed.checksum).toBe('a'.repeat(64))
      expect(parsed.defaultRunner).toBe('agy')
      expect(parsed.frontdeskModel).toBe('Gemini Helium (Low)')
      expect(parsed.workerModel).toBe('Gemini Neon (High)')
      expect(parsed.maxConcurrentSpecialists).toBe(4)
      expect(parsed.instructionsMarkdown).toContain('Custom Coordinator Instructions')
      expect(parsed.updatedAt).not.toBeNull()
    },
  )

  it(
    'supports 1-click preset annotations, optional/required comments, batch creation, bridge triage & resolve, SSE annotation_event, and cascade purge',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-ann-storage-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const customDefinition = {
        id: 'spreadsheet-review-v1',
        version: '1.0.0',
        name: 'Spreadsheet Review Space',
        description: 'Domain-agnostic table & cell review workspace.',
        branding: {
          title: 'Table Review',
          subtitle: 'Cell-level annotations',
          accentColor: '#2563eb',
          locale: 'en-US',
        },
        primitives: [
          { id: 'frontdoor', enabled: true, tier: 'starter', config: {} },
          { id: 'sandbox_storage', enabled: true, tier: 'standard', config: {} },
          { id: 'collab_channel', enabled: true, tier: 'standard', config: {} },
          { id: 'billing_credits', enabled: false, tier: 'standard', config: {} },
        ],
        intake: {
          fields: [],
          vaultMount: { enabled: false, profileType: 'default', label: 'Vault', required: false },
        },
        stages: [{ id: 'review', label: 'Review' }],
        annotationPresets: [
          { id: 'flag_cell', label: 'Flag Cell', intent: 'verify', tone: 'warn', requiresComment: false },
          { id: 'needs_reason', label: 'Needs Reason', intent: 'revise', tone: 'danger', requiresComment: true },
          { id: 'ok', label: 'Approve', intent: 'approve', tone: 'success', requiresComment: false },
        ],
      }

      const bridgeToken = 'brg_ann_secret'
      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: bridgeToken,
        AUTH_MODE: 'dev_header',
        CONTAINER_DEFINITION_JSON: JSON.stringify(customDefinition),
        SSE_POLL_INTERVAL_MS: '60000',
      })
      cleanups.push(() => runtime.close())

      const baseUrl = runtime.baseUrl
      const subject = 'ann_customer_1'
      const otherSubject = 'ann_customer_2'
      const bridge = new AgentBridgeClient({ baseUrl, token: bridgeToken, agentId: 'coordinator-1' })

      // Create project and upload a file
      const projRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ title: 'Q4 Budget Sheet', workflowMode: 'direct' }),
      })
      expect(projRes.status).toBe(201)
      const { project } = (await projRes.json()) as { project: { id: string } }

      const sheetBytes = Buffer.from('dept,amount\nR&D,120000\nOps,45000\n', 'utf8')
      const fileRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: {
          'X-Subject': subject,
          'X-Sandbox-Path': 'budget.csv',
          'X-Sandbox-Filename': 'budget.csv',
          'X-Sandbox-Mime-Type': 'text/csv',
        },
        body: sheetBytes,
      })
      expect(fileRes.status).toBe(201)
      const { file } = (await fileRes.json()) as { file: { id: string } }

      // 1. 1-click preset WITHOUT comment succeeds
      const oneClickRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/annotations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({
          presetId: 'flag_cell',
          anchor: {
            targetKind: 'file',
            targetId: file.id,
            locator: { kind: 'cell_range', cellRef: 'Sheet1!B2:B2', sectionTitle: 'R&D' },
          },
        }),
      })
      expect(oneClickRes.status).toBe(201)
      const oneClickBody = (await oneClickRes.json()) as {
        annotation: unknown
        event: unknown
      }
      const ann1 = ProjectAnnotationSchema.parse(oneClickBody.annotation)
      const evt1 = ProjectEventSchema.parse(oneClickBody.event)
      expect(ann1.presetId).toBe('flag_cell')
      expect(ann1.presetLabel).toBe('Flag Cell')
      expect(ann1.intent).toBe('verify')
      expect(ann1.comment).toBeNull()
      expect(ann1.status).toBe('open')
      expect(ann1.eventSeq).toBe(evt1.seq)
      expect(evt1.payload.kind).toBe('annotation')

      // 2. Optional comment saved on non-required preset
      const withCommentRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/annotations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({
          presetId: 'ok',
          comment: 'Verified against ledger.',
          anchor: {
            targetKind: 'file',
            targetId: file.id,
            locator: { kind: 'cell_range', cellRef: 'Sheet1!B3:B3', sectionTitle: 'Ops' },
          },
        }),
      })
      expect(withCommentRes.status).toBe(201)
      const withCommentAnn = ProjectAnnotationSchema.parse(
        ((await withCommentRes.json()) as { annotation: unknown }).annotation,
      )
      expect(withCommentAnn.comment).toBe('Verified against ledger.')

      // 3. requiresComment: true preset rejects empty/whitespace comment and accepts valid comment
      const missingCommentRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/annotations`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
          body: JSON.stringify({
            presetId: 'needs_reason',
            comment: '   ',
            anchor: {
              targetKind: 'file',
              targetId: file.id,
              locator: { kind: 'text_quote', exact: '120000' },
            },
          }),
        },
      )
      expect(missingCommentRes.status).toBe(400)
      expect(((await missingCommentRes.json()) as { error: { code: string } }).error.code).toBe(
        'comment_required',
      )

      const validCommentRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/annotations`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
          body: JSON.stringify({
            presetId: 'needs_reason',
            comment: 'Break down Q4 travel line items.',
            anchor: {
              targetKind: 'file',
              targetId: file.id,
              locator: { kind: 'text_quote', exact: '120000' },
            },
          }),
        },
      )
      expect(validCommentRes.status).toBe(201)
      const ann3 = ProjectAnnotationSchema.parse(
        ((await validCommentRes.json()) as { annotation: unknown }).annotation,
      )

      // Unknown preset & missing target checks
      const unknownPresetRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/annotations`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
          body: JSON.stringify({
            presetId: 'nonexistent',
            anchor: { targetKind: 'file', targetId: file.id, locator: { kind: 'block', blockPath: 'row-1' } },
          }),
        },
      )
      expect(unknownPresetRes.status).toBe(400)

      const missingTargetRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/annotations`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
          body: JSON.stringify({
            presetId: 'flag_cell',
            anchor: { targetKind: 'file', targetId: 'fil_missing', locator: { kind: 'block', blockPath: 'row-1' } },
          }),
        },
      )
      expect(missingTargetRes.status).toBe(404)

      // Tenant isolation check
      const otherGetRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/annotations`, {
        headers: { 'X-Subject': otherSubject },
      })
      expect(otherGetRes.status).toBe(403)

      // 4. Batch creation + single annotation_batch event
      const batchRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/annotations/batch`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
          body: JSON.stringify({
            summary: 'Two regional cells need review',
            items: [
              {
                presetId: 'flag_cell',
                anchor: { targetKind: 'file', targetId: file.id, locator: { kind: 'cell_range', cellRef: 'A1' } },
              },
              {
                presetId: 'needs_reason',
                comment: 'Check currency rate',
                anchor: { targetKind: 'file', targetId: file.id, locator: { kind: 'cell_range', cellRef: 'A2' } },
              },
            ],
          }),
        },
      )
      expect(batchRes.status).toBe(201)
      const batchBody = (await batchRes.json()) as {
        batchId: string
        annotations: Array<ReturnType<typeof ProjectAnnotationSchema.parse>>
        event: ReturnType<typeof ProjectEventSchema.parse>
      }
      expect(batchBody.batchId).toMatch(/^bat_/)
      expect(batchBody.annotations).toHaveLength(2)
      expect(batchBody.annotations.every((a) => a.batchId === batchBody.batchId)).toBe(true)
      expect(batchBody.event.payload.kind).toBe('annotation_batch')
      if (batchBody.event.payload.kind === 'annotation_batch') {
        expect(batchBody.event.payload.annotationIds).toEqual(batchBody.annotations.map((a) => a.id))
      }

      // GET /projects/:id includes annotations
      const projDetailRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}`, {
        headers: { 'X-Subject': subject },
      })
      expect(projDetailRes.status).toBe(200)
      const projDetail = (await projDetailRes.json()) as {
        annotations: unknown[]
      }
      expect(projDetail.annotations).toHaveLength(5)

      // Filter by batchId
      const batchFilterRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/annotations?batchId=${encodeURIComponent(batchBody.batchId)}`,
        { headers: { 'X-Subject': subject } },
      )
      expect(batchFilterRes.status).toBe(200)
      const batchFilterBody = (await batchFilterRes.json()) as { annotations: unknown[] }
      expect(batchFilterBody.annotations).toHaveLength(2)

      // Customer PATCH: allowed comment/dismissed, forbidden triage fields
      const forbiddenPatch = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/annotations/${ann1.id}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
          body: JSON.stringify({ status: 'resolved' }),
        },
      )
      expect(forbiddenPatch.status).toBe(403)

      const customerPatch = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/annotations/${ann1.id}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
          body: JSON.stringify({ comment: 'Added note later', status: 'open' }),
        },
      )
      expect(customerPatch.status).toBe(200)
      const patchedAnn1 = ProjectAnnotationSchema.parse(
        ((await customerPatch.json()) as { annotation: unknown }).annotation,
      )
      expect(patchedAnn1.comment).toBe('Added note later')

      // 5. SSE stream emits real-time annotation_event on bridge PATCH & resolve
      const sseStream = await openSseReader(
        `${baseUrl}/api/container/v1/projects/${project.id}/events/stream?afterSeq=${batchBody.event.seq}`,
        { 'X-Subject': subject },
      )
      cleanups.push(async () => sseStream.close())

      // Bridge list & PATCH triage
      const bridgeList = await bridge.listAnnotations(project.id, { status: 'open' })
      expect(bridgeList.annotations).toHaveLength(5)

      const triaged = await bridge.updateAnnotation(project.id, ann3.id, {
        status: 'triaged',
        triageDecision: 'parallel_dispatch',
        specialistRole: 'finance_auditor',
        resolutionNote: 'Assigned to finance auditor',
      })
      expect(triaged.annotation.status).toBe('triaged')
      expect(triaged.annotation.triageDecision).toBe('parallel_dispatch')
      expect(triaged.annotation.specialistRole).toBe('finance_auditor')

      // Bridge POST /annotations/resolve + idempotency
      const resolved = await bridge.resolveAnnotations(project.id, {
        annotationIds: [ann1.id, ann3.id],
        status: 'resolved',
        triageDecision: 'batch',
        specialistRole: 'finance_auditor',
        note: 'Updated R&D and travel breakdown cells.',
        idempotencyKey: 'res-batch-1',
      })
      expect(resolved.deduplicated).toBe(false)
      expect(resolved.event.payload.kind).toBe('annotation_resolution')
      expect(resolved.annotations).toHaveLength(2)
      for (const a of resolved.annotations) {
        expect(a.status).toBe('resolved')
        expect(a.resolutionSeq).toBe(resolved.event.seq)
        expect(a.resolutionNote).toBe('Updated R&D and travel breakdown cells.')
      }

      const sseResult = await sseStream.readUntil(
        (frames) =>
          frames.filter((f) => f.event === 'annotation_event').length >= 3 &&
          frames.some((f) => f.event === 'project_event'),
        5000,
      )
      sseStream.close()
      await new Promise((r) => setTimeout(r, 50))

      const resolvedDup = await bridge.resolveAnnotations(project.id, {
        annotationIds: [ann1.id, ann3.id],
        status: 'resolved',
        idempotencyKey: 'res-batch-1',
      })
      expect(resolvedDup.deduplicated).toBe(true)
      expect(resolvedDup.event.seq).toBe(resolved.event.seq)

      const annFrames = sseResult.frames.filter((f) => f.event === 'annotation_event')
      expect(annFrames.length).toBeGreaterThanOrEqual(3)
      const firstSseData = annFrames[0]!.data as { projectId: string; annotation: { id: string } }
      expect(firstSseData.projectId).toBe(project.id)
      expect(firstSseData.annotation.id).toBe(ann3.id)

      const projFrames = sseResult.frames.filter((f) => f.event === 'project_event')
      expect(projFrames.some((f) => (f.data as { seq: number }).seq === resolved.event.seq)).toBe(
        true,
      )

      // 6. purgeProject cascade cleanup (deletes project_annotations + redacts annotation events)
      const purgeRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/purge`, {
        method: 'DELETE',
        headers: { 'X-Subject': subject },
      })
      expect(purgeRes.status).toBe(200)

      const annRowCheck = await runtime.store.pool.query(
        `SELECT COUNT(*)::int AS cnt FROM project_annotations WHERE project_id = $1`,
        [project.id],
      )
      expect(annRowCheck.rows[0]!.cnt).toBe(0)

      const eventsAfterPurge = await bridge.getEvents(project.id, { afterSeq: 0, limit: 50 })
      for (const evt of eventsAfterPurge.events) {
        const parsed = ProjectEventSchema.parse(evt)
        if (parsed.payload.kind === 'annotation') {
          expect(parsed.payload.presetLabel).toBe('[REDACTED]')
          expect(parsed.payload.comment).toBeNull()
        } else if (parsed.payload.kind === 'annotation_batch') {
          expect(parsed.payload.summary).toBe('[REDACTED]')
        } else if (parsed.payload.kind === 'annotation_resolution') {
          expect(parsed.payload.note).toBe('[REDACTED]')
        }
      }
    },
  )

  it(
    'allows pre-unlock consult starter template annotation & draft fork, keeps deliverables/inputs immutable, enforces expectedSha256 409 conflict, and uses fallback presets when empty',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-draft-storage-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      // Default generic container has empty annotationPresets -> falls back to DEFAULT_FALLBACK_ANNOTATION_PRESETS
      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_draft_secret',
        AUTH_MODE: 'dev_header',
        SSE_POLL_INTERVAL_MS: '60000',
      })
      cleanups.push(() => runtime.close())

      const baseUrl = runtime.baseUrl
      const subject = 'consult_draft_user'
      const starterContent = '# Starter Draft v0.1\n\nInitial section content.\n'

      // 1. Create consult project with uploadUnlocked = false + starterTemplate
      const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({
          title: 'Consult Starter Project',
          workflowMode: 'consult',
          starterTemplate: {
            templateId: 'generic-starter',
            templateTitle: 'Starter Template',
            filename: 'proposal.md',
            contentMarkdown: starterContent,
            openingMessage: 'Welcome to your starter workspace.',
            versionLabel: 'v0.1',
          },
        }),
      })
      expect(createRes.status).toBe(201)
      const created = (await createRes.json()) as {
        project: { id: string; workflowMode: string; uploadUnlocked: boolean }
        starterFile: { id: string; area: string; sha256: string; path: string }
      }
      expect(created.project.workflowMode).toBe('consult')
      expect(created.project.uploadUnlocked).toBe(false)
      expect(created.starterFile.area).toBe('deliverables')

      // Regular upload is still locked in consult mode
      const lockedUploadRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${created.project.id}/files`,
        {
          method: 'POST',
          headers: {
            'X-Subject': subject,
            'X-Sandbox-Path': 'notes.txt',
            'X-Sandbox-Filename': 'notes.txt',
          },
          body: Buffer.from('locked upload', 'utf8'),
        },
      )
      expect(lockedUploadRes.status).toBe(403)

      // Annotation on starter template succeeds WITHOUT uploadUnlocked using fallback preset
      const fallbackPreset = DEFAULT_FALLBACK_ANNOTATION_PRESETS[0]!
      const annRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${created.project.id}/annotations`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
          body: JSON.stringify({
            presetId: fallbackPreset.id,
            anchor: {
              targetKind: 'file',
              targetId: created.starterFile.id,
              locator: { kind: 'text_quote', exact: 'Initial section content.' },
            },
          }),
        },
      )
      expect(annRes.status).toBe(201)

      // 2. PUT on deliverables starter file forks to working-drafts/<filename> while leaving deliverables immutable
      const wrongShaRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${created.project.id}/files/${created.starterFile.id}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
          body: JSON.stringify({
            content: '# Should fail',
            expectedSha256: '0'.repeat(64),
          }),
        },
      )
      expect(wrongShaRes.status).toBe(409)

      const noCopyRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${created.project.id}/files/${created.starterFile.id}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
          body: JSON.stringify({
            content: '# Should fail',
            createWorkingCopy: false,
          }),
        },
      )
      expect(noCopyRes.status).toBe(403)

      const editedV1 = '# Starter Draft v0.1\n\nCustomer edited section content.\n'
      const forkRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${created.project.id}/files/${created.starterFile.id}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
          body: JSON.stringify({
            content: editedV1,
            expectedSha256: created.starterFile.sha256,
          }),
        },
      )
      expect(forkRes.status).toBe(200)
      const forked = SaveDraftFileResponseSchema.parse(await forkRes.json())
      expect(forked.forkedFromArea).toBe('deliverables')
      expect(forked.file.id).not.toBe(created.starterFile.id)
      expect(forked.file.area).toBe('working')
      expect(forked.file.path).toBe('working-drafts/proposal.md')
      expect(forked.file.uploadedBy).toBe('customer')
      expect(forked.file.version).toBe(`draft:${created.starterFile.id}`)
      expect(forked.file.sha256).toBe(createHash('sha256').update(editedV1, 'utf8').digest('hex'))

      // Original deliverables file MUST remain 100% immutable
      const origDlRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${created.project.id}/files/${created.starterFile.id}/download`,
        { headers: { 'X-Subject': subject } },
      )
      expect(origDlRes.status).toBe(200)
      expect(await origDlRes.text()).toBe(starterContent)

      // 3. In-place working-draft update with OCC (409 on stale SHA, 200 on current SHA, updates updated_at)
      const staleWorkingRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${created.project.id}/files/${forked.file.id}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
          body: JSON.stringify({
            content: '# Stale update',
            expectedSha256: created.starterFile.sha256,
          }),
        },
      )
      expect(staleWorkingRes.status).toBe(409)

      const editedV2 = '# Starter Draft v0.1\n\nSecond revision in working draft.\n'
      const updateWorkingRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${created.project.id}/files/${forked.file.id}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
          body: JSON.stringify({
            content: editedV2,
            expectedSha256: forked.file.sha256,
          }),
        },
      )
      expect(updateWorkingRes.status).toBe(200)
      const updatedWorking = SaveDraftFileResponseSchema.parse(await updateWorkingRes.json())
      expect(updatedWorking.forkedFromArea).toBeNull()
      expect(updatedWorking.file.id).toBe(forked.file.id)
      expect(updatedWorking.file.sha256).toBe(
        createHash('sha256').update(editedV2, 'utf8').digest('hex'),
      )

      const dlWorking = await fetch(
        `${baseUrl}/api/container/v1/projects/${created.project.id}/files/${forked.file.id}/download`,
        { headers: { 'X-Subject': subject } },
      )
      expect(dlWorking.status).toBe(200)
      expect(await dlWorking.text()).toBe(editedV2)

      // Verify sandbox_files.updated_at column is populated
      const dbRow = await runtime.store.pool.query(
        `SELECT updated_at FROM sandbox_files WHERE id = $1`,
        [forked.file.id],
      )
      expect(dbRow.rows[0]?.updated_at).toBeTruthy()

      // 4. Test inputs immutability + fork (upload an input via bridge, then PUT to fork)
      const bridge = new AgentBridgeClient({
        baseUrl,
        token: 'brg_draft_secret',
        agentId: 'bridge-draft-check',
      })
      const inputUpload = await bridge.uploadFile(created.project.id, {
        area: 'inputs',
        path: 'raw/brief.md',
        filename: 'brief.md',
        mimeType: 'text/markdown; charset=utf-8',
        data: Buffer.from('# Raw Brief\nImmutable input.\n', 'utf8'),
      })
      const forkInputRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${created.project.id}/files/${inputUpload.file.id}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
          body: JSON.stringify({
            content: '# Raw Brief\nWorking copy edit.\n',
            expectedSha256: inputUpload.file.sha256,
          }),
        },
      )
      expect(forkInputRes.status).toBe(200)
      const forkedInput = SaveDraftFileResponseSchema.parse(await forkInputRes.json())
      expect(forkedInput.forkedFromArea).toBe('inputs')
      expect(forkedInput.file.area).toBe('working')
      expect(forkedInput.file.path).toBe('working-drafts/brief.md')

      // Verify ON DELETE CASCADE on projects -> project_annotations
      await runtime.store.pool.query(`DELETE FROM projects WHERE id = $1`, [created.project.id])
      const cascadeCheck = await runtime.store.pool.query(
        `SELECT COUNT(*)::int AS cnt FROM project_annotations WHERE project_id = $1`,
        [created.project.id],
      )
      expect(cascadeCheck.rows[0]!.cnt).toBe(0)
    },
  )
})
