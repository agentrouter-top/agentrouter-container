import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BridgeAgentProfileResponseSchema,
  ContainerDefinitionSchema,
  ProjectEventSchema,
  StudioStatusSummarySchema,
} from '@agentrouter-top/container-protocol'
import { loadContainerDefinition, loadRuntimeConfig } from '../server/config.ts'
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

  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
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
      if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
      else process.env.PG_POOL_MAX = prevPoolMax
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
    predicate: (
      frames: Array<{ id?: string; event: string; data: unknown }>,
      rawText: string,
    ) => boolean,
    timeoutMs?: number,
  ) => Promise<{ frames: Array<{ id?: string; event: string; data: unknown }>; rawText: string }>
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
  const frames: Array<{ id?: string; event: string; data: unknown }> = []
  let rawText = ''
  let buffer = ''
  let eventName = 'message'
  let eventId: string | undefined
  let dataLines: string[] = []

  const flush = () => {
    if (dataLines.length === 0) {
      eventName = 'message'
      eventId = undefined
      return
    }
    const raw = dataLines.join('\n')
    const name = eventName
    const id = eventId
    eventName = 'message'
    eventId = undefined
    dataLines = []
    try {
      frames.push({ ...(id ? { id } : {}), event: name, data: JSON.parse(raw) })
    } catch {
      frames.push({ ...(id ? { id } : {}), event: name, data: raw })
    }
  }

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
      else if (line.startsWith('id:')) eventId = line.slice(3).trim()
      else if (line.startsWith('event:')) eventName = line.slice(6).trim()
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
    }
  }
  await new Promise((r) => setTimeout(r, 60))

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
          } else if (line.startsWith('id:')) {
            eventId = line.slice(3).trim()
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

describe('Multi-Agent Runtime Backend (M2)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('propagates container.agentProfile into definition & bridge agent-profile unless overridden by AGENT_PROFILE_JSON', async () => {
    const inheritedCfg = loadRuntimeConfig({
      DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/postgres',
      BRIDGE_TOKEN: 'brg_inherit_test',
      CONTAINER_RECIPE: 'bid-delivery-v1',
    })
    expect(inheritedCfg.container.agentProfile?.coordinatorLabel).toBe('交付统筹')
    expect(inheritedCfg.container.agentProfile?.qaLoopEnabled).toBe(true)
    expect(inheritedCfg.container.agentProfile?.specialists).toHaveLength(4)

    expect(inheritedCfg.agentProfile.coordinatorLabel).toBe('交付统筹')
    expect(inheritedCfg.agentProfile.qaLoopEnabled).toBe(true)
    expect(inheritedCfg.agentProfile.specialists?.map((s) => s.id)).toEqual([
      'bid_analyst',
      'compliance_qa',
      'tech_writer',
      'delivery_lead',
    ])

    const overriddenCfg = loadRuntimeConfig({
      DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/postgres',
      BRIDGE_TOKEN: 'brg_override_test',
      CONTAINER_RECIPE: 'bid-delivery-v1',
      AGENT_PROFILE_JSON: JSON.stringify({
        coordinatorLabel: 'Custom Coordinator',
        qaLoopEnabled: false,
        specialists: [
          {
            id: 'reviewer',
            label: 'Reviewer',
            tone: 'indigo',
            responsibilities: ['Verify output'],
            canChallenge: true,
          },
        ],
      }),
    })
    expect(overriddenCfg.agentProfile.coordinatorLabel).toBe('Custom Coordinator')
    expect(overriddenCfg.agentProfile.qaLoopEnabled).toBe(false)
    expect(overriddenCfg.agentProfile.specialists).toHaveLength(1)
    expect(overriddenCfg.agentProfile.specialists?.[0]?.id).toBe('reviewer')
  })

  it('inherits agentProfile from matching built-in recipe when CONTAINER_DEFINITION_JSON omits it, while preserving explicit agentProfile', () => {
    const builtIn = loadContainerDefinition({ CONTAINER_RECIPE: 'bid-delivery-v1' })
    const { agentProfile: _omitted, ...legacySnapshot } = builtIn
    expect('agentProfile' in legacySnapshot).toBe(false)

    const upgradedDef = loadContainerDefinition({
      CONTAINER_DEFINITION_JSON: JSON.stringify(legacySnapshot),
    })
    expect(upgradedDef.agentProfile?.coordinatorLabel).toBe('交付统筹')
    expect(upgradedDef.agentProfile?.qaLoopEnabled).toBe(true)
    expect(upgradedDef.agentProfile?.specialists).toHaveLength(4)
    expect(upgradedDef.agentProfile?.specialists?.map((s) => s.id)).toEqual([
      'bid_analyst',
      'compliance_qa',
      'tech_writer',
      'delivery_lead',
    ])

    const upgradedRuntimeCfg = loadRuntimeConfig({
      DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/postgres',
      BRIDGE_TOKEN: 'brg_legacy_snapshot_test',
      CONTAINER_DEFINITION_JSON: JSON.stringify(legacySnapshot),
    })
    expect(upgradedRuntimeCfg.agentProfile.coordinatorLabel).toBe('交付统筹')
    expect(upgradedRuntimeCfg.agentProfile.specialists).toHaveLength(4)

    const explicitDef = loadContainerDefinition({
      CONTAINER_DEFINITION_JSON: JSON.stringify({
        ...legacySnapshot,
        agentProfile: {
          coordinatorLabel: 'Explicit Lead',
          qaLoopEnabled: false,
          specialists: [
            {
              id: 'custom_writer',
              label: 'Custom Writer',
              tone: 'writing',
              responsibilities: ['Draft sections'],
              canChallenge: false,
            },
          ],
        },
      }),
    })
    expect(explicitDef.agentProfile?.coordinatorLabel).toBe('Explicit Lead')
    expect(explicitDef.agentProfile?.qaLoopEnabled).toBe(false)
    expect(explicitDef.agentProfile?.specialists).toHaveLength(1)
    expect(explicitDef.agentProfile?.specialists?.[0]?.id).toBe('custom_writer')
  })

  it(
    'persists 6 new multi-agent events with actor_meta, leaves project status/stage unchanged, streams SSE, updates structured studio-status, and publishes deliverables with contributors',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m2-multiagent-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_m2_secret',
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        SSE_POLL_INTERVAL_MS: '60000',
      })
      cleanups.push(() => runtime.close())

      const customerHeaders = {
        'X-Subject': 'cust_m2_1',
        'X-Subject-Name': 'Alice',
        'Content-Type': 'application/json',
      }
      const bridgeHeaders = {
        Authorization: 'Bearer brg_m2_secret',
        'X-Agent-Id': 'watch-team-1',
        'Content-Type': 'application/json',
      }

      // 1. Verify GET /api/container/v1/definition and GET /api/bridge/v1/agent-profile
      const defRes = await fetch(`${runtime.baseUrl}/api/container/v1/definition`)
      expect(defRes.status).toBe(200)
      const defJson = (await defRes.json()) as { container: unknown }
      const containerDef = ContainerDefinitionSchema.parse(defJson.container)
      expect(containerDef.agentProfile?.coordinatorLabel).toBe('交付统筹')
      expect(containerDef.agentProfile?.specialists).toHaveLength(4)

      const profRes = await fetch(`${runtime.baseUrl}/api/bridge/v1/agent-profile`, {
        headers: { Authorization: 'Bearer brg_m2_secret' },
      })
      expect(profRes.status).toBe(200)
      const profJson = BridgeAgentProfileResponseSchema.parse(await profRes.json())
      expect(profJson.coordinatorLabel).toBe('交付统筹')
      expect(profJson.qaLoopEnabled).toBe(true)
      expect(profJson.specialists).toHaveLength(4)

      // 2. Create project and post a milestone first so currentStageId & status are established
      const createRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: customerHeaders,
        body: JSON.stringify({
          title: 'M2 Multiagent Test Project',
          workflowMode: 'direct',
          intakeData: {
            project_code: 'PRJ-001',
            bid_deadline: '2027-01-15',
            project_scope: 'Test multi-agent events',
          },
        }),
      })
      expect(createRes.status).toBe(201)
      const created = (await createRes.json()) as { project: { id: string; status: string; currentStageId: string | null } }
      const projectId = created.project.id

      const claimRes = await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${projectId}/claim`, {
        method: 'POST',
        headers: bridgeHeaders,
        body: JSON.stringify({ agentId: 'watch-team-1', leaseTtlSeconds: 300 }),
      })
      expect(claimRes.status).toBe(200)

      const milestoneRes = await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${projectId}/events`, {
        method: 'POST',
        headers: bridgeHeaders,
        body: JSON.stringify({
          payload: {
            kind: 'milestone',
            stageId: 'drafting',
            label: 'Initial Drafting Stage',
            status: 'in_progress',
          },
        }),
      })
      expect(milestoneRes.status).toBe(201)
      const milestoneEvt = (await milestoneRes.json()) as { event: { seq: number; actor: Record<string, unknown> } }
      // Legacy event without actor_meta keeps clean { role, id }
      expect(milestoneEvt.event.actor).toEqual({ role: 'agent', id: 'watch-team-1' })

      // Open SSE stream starting after milestone seq
      const sse = await openSseReader(
        `${runtime.baseUrl}/api/container/v1/projects/${projectId}/events/stream?afterSeq=${milestoneEvt.event.seq}`,
        { 'X-Subject': 'cust_m2_1' },
      )
      cleanups.push(async () => sse.close())

      // 3. Post all 6 new event kinds with actor metadata
      const eventFixtures = [
        {
          idempotencyKey: 'm2-rcpt-1',
          actor: {
            name: 'Coordinator',
            agentRole: 'delivery_lead',
            agentLabel: '交付统筹',
            waveId: 'wave_01',
          },
          payload: {
            kind: 'coordinator_receipt',
            stage: 'triaging',
            replyToSeq: milestoneEvt.event.seq,
            summary: 'Triaging incoming revision request',
            specialistCount: 2,
            waveId: 'wave_01',
            lane: 'frontdesk',
          },
        },
        {
          idempotencyKey: 'm2-team-1',
          actor: {
            agentRole: 'tech_writer',
            agentLabel: '技术主笔',
            waveId: 'wave_01',
            dispatchId: 'dsp_01',
          },
          payload: {
            kind: 'team_activity',
            agentRole: 'tech_writer',
            agentLabel: '技术主笔',
            status: 'working',
            waveId: 'wave_01',
            dispatchId: 'dsp_01',
            taskType: 'draft_section',
            targetSection: 'Section 3.2',
            summary: 'Drafting architecture section',
            progress: 40,
            lane: 'worker',
          },
        },
        {
          idempotencyKey: 'm2-handoff-1',
          actor: {
            agentRole: 'tech_writer',
            agentLabel: '技术主笔',
            waveId: 'wave_01',
            dispatchId: 'dsp_01',
          },
          payload: {
            kind: 'agent_handoff',
            fromRole: 'tech_writer',
            fromLabel: '技术主笔',
            toRole: 'compliance_qa',
            toLabel: '合规质检',
            waveId: 'wave_01',
            dispatchId: 'dsp_01',
            reason: 'Ready for compliance verification',
            targetSection: 'Section 3.2',
          },
        },
        {
          idempotencyKey: 'm2-challenge-1',
          actor: {
            agentRole: 'compliance_qa',
            agentLabel: '合规质检',
            waveId: 'wave_01',
            dispatchId: 'dsp_qa_01',
          },
          payload: {
            kind: 'agent_challenge',
            challengerRole: 'compliance_qa',
            challengerLabel: '合规质检',
            targetRole: 'tech_writer',
            targetLabel: '技术主笔',
            outcome: 'rewrite_requested',
            severity: 'major',
            waveId: 'wave_01',
            dispatchId: 'dsp_qa_01',
            targetSection: 'Section 3.2',
            issueSummary: 'Missing SLA latency metric',
            rewriteInstruction: 'Add explicit P99 latency target',
            round: 1,
          },
        },
        {
          idempotencyKey: 'm2-canvas-1',
          actor: {
            agentRole: 'tech_writer',
            agentLabel: '技术主笔',
            waveId: 'wave_01',
            dispatchId: 'dsp_02',
          },
          payload: {
            kind: 'canvas_activity',
            agentRole: 'tech_writer',
            agentLabel: '技术主笔',
            action: 'editing',
            targetKind: 'file',
            targetId: 'fil_draft_1',
            filename: 'proposal.md',
            sectionTitle: 'Section 3.2',
            waveId: 'wave_01',
            dispatchId: 'dsp_02',
            summary: 'Updating Section 3.2 per QA feedback',
          },
        },
        {
          idempotencyKey: 'm2-file-1',
          actor: {
            agentRole: 'delivery_lead',
            agentLabel: '交付统筹',
            waveId: 'wave_01',
          },
          payload: {
            kind: 'file_updated',
            fileId: 'fil_v2',
            filename: 'proposal.md',
            area: 'deliverables',
            version: 'v0.2',
            previousFileId: 'fil_v1',
            previousVersion: 'v0.1',
            agentRole: 'delivery_lead',
            agentLabel: '交付统筹',
            summary: 'Merged revised sections into v0.2',
            waveId: 'wave_01',
          },
        },
      ] as const

      for (const fixture of eventFixtures) {
        const res = await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${projectId}/events`, {
          method: 'POST',
          headers: bridgeHeaders,
          body: JSON.stringify(fixture),
        })
        const bodyText = await res.text()
        expect(res.status, `fixture ${fixture.payload.kind}: ${bodyText}`).toBe(201)
        const body = JSON.parse(bodyText) as { event: unknown; deduplicated: boolean }
        expect(body.deduplicated).toBe(false)
        const parsedEvt = ProjectEventSchema.parse(body.event)
        expect(parsedEvt.actor.agentRole).toBe(fixture.actor.agentRole)
        expect(parsedEvt.actor.agentLabel).toBe(fixture.actor.agentLabel)
        expect(parsedEvt.actor.waveId).toBe(fixture.actor.waveId)
        if ('dispatchId' in fixture.actor && fixture.actor.dispatchId) {
          expect(parsedEvt.actor.dispatchId).toBe(fixture.actor.dispatchId)
        }
      }

      // Idempotent replay preserves actor metadata and deduplicates
      const replayRes = await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${projectId}/events`, {
        method: 'POST',
        headers: bridgeHeaders,
        body: JSON.stringify(eventFixtures[3]),
      })
      expect(replayRes.status).toBe(200)
      const replayJson = (await replayRes.json()) as { event: unknown; deduplicated: boolean }
      expect(replayJson.deduplicated).toBe(true)
      const replayParsed = ProjectEventSchema.parse(replayJson.event)
      expect(replayParsed.actor.agentRole).toBe('compliance_qa')
      expect(replayParsed.actor.dispatchId).toBe('dsp_qa_01')

      // Verify projects.status and projects.currentStageId were NOT mutated by the 6 new event kinds
      const projAfterEventsRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects/${projectId}`, {
        headers: { 'X-Subject': 'cust_m2_1' },
      })
      expect(projAfterEventsRes.status).toBe(200)
      const projAfterEvents = (await projAfterEventsRes.json()) as {
        project: { status: string; currentStageId: string | null; lastEventSeq: number }
      }
      expect(projAfterEvents.project.status).toBe('in_progress')
      expect(projAfterEvents.project.currentStageId).toBe('drafting')

      // 4. Incremental replay via GET /events?afterSeq=
      const replayPageRes = await fetch(
        `${runtime.baseUrl}/api/bridge/v1/projects/${projectId}/events?afterSeq=${milestoneEvt.event.seq}`,
        { headers: { Authorization: 'Bearer brg_m2_secret' } },
      )
      expect(replayPageRes.status).toBe(200)
      const replayPage = (await replayPageRes.json()) as {
        events: Array<{ seq: number; payload: { kind: string }; actor: Record<string, unknown> }>
        lastSeq: number
      }
      expect(replayPage.events.map((e) => e.payload.kind)).toEqual([
        'coordinator_receipt',
        'team_activity',
        'agent_handoff',
        'agent_challenge',
        'canvas_activity',
        'file_updated',
      ])
      expect(replayPage.events[1]?.actor.agentRole).toBe('tech_writer')
      expect(replayPage.events[1]?.actor.dispatchId).toBe('dsp_01')

      // 5. Studio status backward compatibility (scalar-only) + structured activeWave/specialists
      const scalarStudioRes = await fetch(
        `${runtime.baseUrl}/api/bridge/v1/projects/${projectId}/studio-status`,
        {
          method: 'POST',
          headers: bridgeHeaders,
          body: JSON.stringify({
            state: 'running',
            taskType: 'draft',
            summary: 'Legacy scalar status',
          }),
        },
      )
      expect(scalarStudioRes.status).toBe(200)
      const scalarStudioJson = (await scalarStudioRes.json()) as { studioStatus: Record<string, unknown> }
      expect(Object.keys(scalarStudioJson.studioStatus).sort()).toEqual([
        'startedAt',
        'state',
        'summary',
        'taskType',
        'updatedAt',
      ])

      const nowIso = new Date().toISOString()
      const structuredStudioRes = await fetch(
        `${runtime.baseUrl}/api/bridge/v1/projects/${projectId}/studio-status`,
        {
          method: 'POST',
          headers: bridgeHeaders,
          body: JSON.stringify({
            state: 'running',
            taskType: 'teamwork',
            summary: 'Multi-specialist wave running',
            startedAt: nowIso,
            coordinatorStage: 'dispatching',
            activeWave: {
              waveId: 'wave_01',
              phase: 'qa_review',
              summary: 'QA reviewing specialist drafts',
              startedAt: nowIso,
              updatedAt: nowIso,
              totalJobs: 2,
              completedJobs: 1,
              rejectedCount: 1,
            },
            specialists: [
              {
                role: 'tech_writer',
                label: '技术主笔',
                state: 'revising',
                dispatchId: 'dsp_02',
                waveId: 'wave_01',
                targetSection: 'Section 3.2',
                round: 2,
                updatedAt: nowIso,
              },
              {
                role: 'compliance_qa',
                label: '合规质检',
                state: 'reviewing',
                dispatchId: 'dsp_qa_01',
                waveId: 'wave_01',
                updatedAt: nowIso,
              },
            ],
          }),
        },
      )
      expect(structuredStudioRes.status).toBe(200)
      const structuredStudioJson = (await structuredStudioRes.json()) as { studioStatus: unknown }
      const parsedStudio = StudioStatusSummarySchema.parse(structuredStudioJson.studioStatus)
      expect(parsedStudio.coordinatorStage).toBe('dispatching')
      expect(parsedStudio.activeWave?.phase).toBe('qa_review')
      expect(parsedStudio.specialists).toHaveLength(2)

      // Verify SSE received all 6 project_event frames (with id) + studio_status frames
      const sseResult = await sse.readUntil((frames) => {
        const eventKinds = frames
          .filter((f) => f.event === 'project_event')
          .map((f) => (f.data as { payload: { kind: string } }).payload.kind)
        const hasStructuredStudio = frames.some(
          (f) =>
            f.event === 'studio_status' &&
            (f.data as { studioStatus?: { activeWave?: { waveId?: string } } }).studioStatus?.activeWave
              ?.waveId === 'wave_01',
        )
        return eventKinds.length >= 6 && hasStructuredStudio
      })
      const sseProjectEvents = sseResult.frames.filter((f) => f.event === 'project_event')
      expect(sseProjectEvents).toHaveLength(6)
      for (const frame of sseProjectEvents) {
        const parsed = ProjectEventSchema.parse(frame.data)
        expect(frame.id).toBe(String(parsed.seq))
      }

      // 6. Upload a deliverable file and publish deliverables with contributors[]
      const contentBytes = Buffer.from('# Deliverable v0.2\n\nRevised content', 'utf8')
      const sha256 = createHash('sha256').update(contentBytes).digest('hex')
      const uploadRes = await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${projectId}/sandbox/files`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer brg_m2_secret',
          'x-sandbox-area': 'deliverables',
          'x-sandbox-path': 'v0.2/proposal.md',
          'x-sandbox-filename': 'proposal.md',
          'x-sandbox-mime-type': 'text/markdown; charset=utf-8',
          'x-sandbox-version': 'v0.2',
          'x-sandbox-sha256': sha256,
        },
        body: contentBytes,
      })
      expect(uploadRes.status).toBe(201)
      const uploaded = (await uploadRes.json()) as { file: { id: string } }

      const seqBeforePublishRes = await fetch(
        `${runtime.baseUrl}/api/bridge/v1/projects/${projectId}/events?afterSeq=0`,
        { headers: { Authorization: 'Bearer brg_m2_secret' } },
      )
      const seqBeforePublish = ((await seqBeforePublishRes.json()) as { lastSeq: number }).lastSeq

      const publishRes = await fetch(
        `${runtime.baseUrl}/api/bridge/v1/projects/${projectId}/deliverables`,
        {
          method: 'POST',
          headers: bridgeHeaders,
          body: JSON.stringify({
            version: 'v0.2',
            title: 'Revised Proposal v0.2',
            summary: 'Published after QA verification',
            files: [{ fileId: uploaded.file.id, role: 'primary', description: 'Main proposal' }],
            contributors: [
              { role: 'tech_writer', label: '技术主笔', summary: 'Authored Section 3.2' },
              { role: 'compliance_qa', label: '合规质检', summary: 'Verified compliance' },
            ],
          }),
        },
      )
      expect(publishRes.status).toBe(201)
      const publishJson = (await publishRes.json()) as {
        event: { seq: number; payload: { kind: string; card: { contributors?: unknown[] } } }
      }
      // Exactly 1 new event emitted by publishDeliverables (no extra events)
      expect(publishJson.event.seq).toBe(seqBeforePublish + 1)
      expect(publishJson.event.payload.card.contributors).toEqual([
        { role: 'tech_writer', label: '技术主笔', summary: 'Authored Section 3.2' },
        { role: 'compliance_qa', label: '合规质检', summary: 'Verified compliance' },
      ])

      // 7. Purge project redacts all 6 new event kinds validly under ProjectEventSchema
      const purgeRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects/${projectId}/purge`, {
        method: 'DELETE',
        headers: { 'X-Subject': 'cust_m2_1' },
      })
      expect(purgeRes.status).toBe(200)

      const redactedEventsRes = await fetch(
        `${runtime.baseUrl}/api/bridge/v1/projects/${projectId}/events?afterSeq=0`,
        { headers: { Authorization: 'Bearer brg_m2_secret' } },
      )
      expect(redactedEventsRes.status).toBe(200)
      const redactedPage = (await redactedEventsRes.json()) as { events: unknown[] }
      for (const rawEvt of redactedPage.events) {
        ProjectEventSchema.parse(rawEvt)
      }
    },
  )
})
