import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ContainerDefinitionSchema,
  type BridgeProjectSpacesResponse,
  type SandboxFile,
  type SpaceFile,
} from '@agentrouter-top/container-protocol'
import { AgentBridgeClient } from '../src/client.ts'
import { FetchDiskCache } from '../src/fetch-cache.ts'
import { HeartbeatManager } from '../src/heartbeat.ts'
import { McpStdioServer } from '../src/mcp-server.ts'
import { InMemoryContainerServer } from '../src/mock-server.ts'
import { createBridgeTools } from '../src/tools.ts'
import {
  AgentWatchDaemon,
  CLOUD_WORKSPACE_AGENTS_END_MARKER,
  CLOUD_WORKSPACE_AGENTS_MD_FILENAME,
  CLOUD_WORKSPACE_AGENTS_START_MARKER,
  ensureCloudWorkspaceAgentsMd,
  type WatchConfig,
} from '../src/watch.ts'

const sha256Hex = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex')

function createMcpHarness(tools: ReturnType<typeof createBridgeTools>) {
  const input = new PassThrough()
  const output = new PassThrough()
  const server = new McpStdioServer({ tools, input, output })
  let nextId = 1
  const pending = new Map<number, (msg: Record<string, unknown>) => void>()
  let buf = ''

  output.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8')
    const lines = buf.split('\n')
    buf = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.trim()) continue
      const msg = JSON.parse(line) as Record<string, unknown>
      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        pending.get(msg.id)!(msg)
        pending.delete(msg.id)
      }
    }
  })

  const runPromise = server.start()
  const request = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const id = nextId++
      pending.set(id, resolve)
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })

  const callToolRaw = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await request('tools/call', { name, arguments: args })
    if (res.error) throw new Error(`RPC error: ${JSON.stringify(res.error)}`)
    const result = res.result as {
      isError?: boolean
      structuredContent?: Record<string, unknown>
      content?: Array<{ text: string }>
    }
    return { isError: result.isError, structuredContent: result.structuredContent, text: result.content?.[0]?.text ?? '' }
  }

  const callTool = async (name: string, args: Record<string, unknown> = {}) => {
    const raw = await callToolRaw(name, args)
    if (raw.isError) throw new Error(`Tool ${name} failed: ${raw.text}`)
    return raw.structuredContent ?? (JSON.parse(raw.text || '{}') as Record<string, unknown>)
  }

  return { request, callTool, callToolRaw, close: async () => { input.end(); await runPromise } }
}

const CUSTOM_NON_DOC_RECIPE = ContainerDefinitionSchema.parse({
  id: 'supply-ops-v1',
  version: '1.2.0',
  name: 'Supply Operations Container',
  description: 'Recipe-agnostic supply-chain exception triage container.',
  branding: { title: 'Supply Operations Hub', locale: 'en-US' },
  primitives: [
    { id: 'frontdoor', enabled: true, tier: 'starter', config: {} },
    { id: 'sandbox_storage', enabled: true, tier: 'standard', config: {} },
    { id: 'collab_channel', enabled: true, tier: 'standard', config: {} },
    { id: 'billing_credits', enabled: true, tier: 'standard', config: {} },
    { id: 'model_compute', enabled: false, tier: 'payg', config: {} },
  ],
  intake: { fields: [], vaultMount: { enabled: false, profileType: 'default', label: 'Vault', required: false } },
  stages: [],
  pricingPolicy: { currency: 'CNY', creditsPerYuan: 100, holdOnApprovalGate: false, settleOnDeliverablePublish: false, starterGrantCredits: 0, tiers: [] },
})

async function createCustomerProject(baseUrl: string, subject: string, title: string) {
  const res = await fetch(`${baseUrl}/api/container/v1/projects`, {
    method: 'POST',
    headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title }),
  })
  expect(res.status).toBe(201)
  return ((await res.json()) as { project: { id: string; title: string } }).project
}

async function uploadCustomerInput(
  baseUrl: string,
  subject: string,
  projectId: string,
  relPath: string,
  filename: string,
  body: Buffer,
) {
  const res = await fetch(`${baseUrl}/api/container/v1/projects/${projectId}/files`, {
    method: 'POST',
    headers: {
      'X-Subject': subject,
      'Content-Type': 'application/octet-stream',
      'X-Sandbox-Path': encodeURIComponent(relPath),
      'X-Sandbox-Filename': encodeURIComponent(filename),
    },
    body: new Uint8Array(body),
  })
  expect(res.status).toBe(201)
  return ((await res.json()) as { file: { id: string; sha256: string } }).file
}

function buildSynthetic400FileSpaces(projectId: string): BridgeProjectSpacesResponse {
  const now = '2026-12-25T08:00:00.000Z'
  const subject = 'sub_enterprise_01'
  const projectFiles: SandboxFile[] = []
  const folders = [
    'rfp/requirements', 'rfp/scoring', 'rfp/annexes/2026', 'company/certs/iso', 'company/cases',
    'docs/guide', 'docs-old/archive', 'finance/quotes', 'engineering/specs/v2', 'engineering/diagrams',
    'deploy/packages/linux', 'deploy/packages/docker', 'media/site-photos', 'hr/resumes',
  ]
  const extensions = [
    { ext: '.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', baseBytes: 420_000 },
    { ext: '.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', baseBytes: 310_000 },
    { ext: '.pdf', mime: 'application/pdf', baseBytes: 1_800_000 },
    { ext: '.md', mime: 'text/markdown; charset=utf-8', baseBytes: 14_000 },
    { ext: '.csv', mime: 'text/csv; charset=utf-8', baseBytes: 65_000 },
    { ext: '.json', mime: 'application/json; charset=utf-8', baseBytes: 24_000 },
    { ext: '.png', mime: 'image/png', baseBytes: 950_000 },
    { ext: '.zip', mime: 'application/zip', baseBytes: 18_000_000 },
  ]

  // 370 inputs (including 6 giant deployment archives so catalog reaches ~1.5 GB)
  for (let i = 0; i < 370; i += 1) {
    const folder = folders[i % folders.length]!
    const spec = extensions[i % extensions.length]!
    const isGiant = i < 6
    const filename = isGiant
      ? `deploy-bundle-${i + 1}.tar.gz`
      : i === 20
        ? 'Tender_Scoring_Matrix_2026.DOCX'
        : i === 21
          ? '招标评分标准细则.pdf'
          : i === 22
            ? 'guide-backup.docx.bak'
            : `doc_${String(i).padStart(3, '0')}${spec.ext}`
    const relPath = isGiant ? `deploy/packages/linux/${filename}` : `${folder}/${filename}`
    const bytes = isGiant ? 200_000_000 - i * 5_000_000 : spec.baseBytes + (i % 17) * 4_096
    projectFiles.push({
      id: `fil_in_${String(i).padStart(3, '0')}`,
      projectId,
      subject,
      area: 'inputs',
      path: relPath,
      filename,
      mimeType: isGiant ? 'application/gzip' : spec.mime,
      bytes,
      sha256: sha256Hex(`synthetic-input-${i}`),
      uploadedBy: 'customer',
      createdAt: now,
    })
  }
  for (let i = 0; i < 20; i += 1) {
    const filename = `draft_section_${String(i + 1).padStart(2, '0')}.md`
    projectFiles.push({
      id: `fil_wk_${String(i).padStart(3, '0')}`,
      projectId,
      subject,
      area: 'working',
      path: `drafts/${filename}`,
      filename,
      mimeType: 'text/markdown; charset=utf-8',
      bytes: 18_500 + i * 512,
      sha256: sha256Hex(`synthetic-working-${i}`),
      uploadedBy: 'agent',
      createdAt: now,
    })
  }
  for (let i = 0; i < 10; i += 1) {
    const filename = `deliverable_v1_${i + 1}.docx`
    projectFiles.push({
      id: `fil_dl_${String(i).padStart(3, '0')}`,
      projectId,
      subject,
      area: 'deliverables',
      path: `v1.0/${filename}`,
      filename,
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      bytes: 520_000 + i * 10_000,
      sha256: sha256Hex(`synthetic-deliverable-${i}`),
      uploadedBy: 'agent',
      createdAt: now,
    })
  }

  const sharedCustomer: SpaceFile[] = Array.from({ length: 5 }, (_, i) => ({
    id: `sf_cust_${i + 1}`,
    scope: 'shared_customer',
    ownerSubject: subject,
    path: `company/certs/shared_cert_${i + 1}.pdf`,
    filename: `shared_cert_${i + 1}.pdf`,
    mimeType: 'application/pdf',
    sizeBytes: 1_200_000 + i * 50_000,
    sha256: sha256Hex(`shared-cust-${i}`),
    uploadedBy: 'customer',
    tags: ['cert'],
    description: `Shared certification #${i + 1}`,
    createdAt: now,
    updatedAt: now,
  }))
  const sharedStudio: SpaceFile[] = Array.from({ length: 3 }, (_, i) => ({
    id: `sf_studio_${i + 1}`,
    scope: 'shared_studio',
    ownerSubject: null,
    path: `playbooks/standard_${i + 1}.md`,
    filename: `standard_${i + 1}.md`,
    mimeType: 'text/markdown; charset=utf-8',
    sizeBytes: 12_000 + i * 1_000,
    sha256: sha256Hex(`shared-studio-${i}`),
    uploadedBy: 'admin',
    tags: ['playbook'],
    description: `Studio reference #${i + 1}`,
    createdAt: now,
    updatedAt: now,
  }))

  return { projectId, ownerSubject: subject, sharedStudio, sharedCustomer, projectFiles }
}

describe('Cloud-First Lightweight AGENTS.md Workspace & Selective Large-Catalog MCP Engine', () => {
  const cleanups: Array<() => Promise<void>> = []
  const savedEnv = new Map<string, string | undefined>()

  const makeTempDir = async (prefix: string) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    return dir
  }

  const setTempEnv = (key: string, value: string | undefined) => {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }

  afterEach(async () => {
    for (const [key, prev] of savedEnv.entries()) {
      if (prev === undefined) delete process.env[key]
      else process.env[key] = prev
    }
    savedEnv.clear()
    while (cleanups.length > 0) await cleanups.pop()!()
  })

  it('bootstraps recipe-agnostic AGENTS.md in cloud_mcp workspace with zero pre-synced inputs and preserves operator additions idempotently', async () => {
    const server = new InMemoryContainerServer({ container: CUSTOM_NON_DOC_RECIPE, bridgeToken: 'ar_brg_cloud_ws_test' })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())
    const workDir = await makeTempDir('ar-cloud-ws-agents-')

    const project = await createCustomerProject(baseUrl, 'sub_ops_cust', 'Q4 Warehouse Exception Triage')
    for (const name of ['manifest.xlsx', 'incident-report.pdf', 'notes.md']) {
      await uploadCustomerInput(baseUrl, 'sub_ops_cust', project.id, `intake/${name}`, name, Buffer.from(`cloud-content-${name}`, 'utf8'))
    }

    let capturedSandboxDir = ''
    const config: WatchConfig = {
      url: baseUrl,
      token: 'ar_brg_cloud_ws_test',
      agentId: 'agent-cloud-ws-01',
      workDir,
      runner: 'custom',
      mode: 'single',
      workspaceMode: 'cloud_mcp',
      pollIntervalMs: 1000,
      leaseTtlSeconds: 180,
      once: true,
      maxConcurrentRuns: 1,
      runTimeoutMs: 30_000,
      agySkipPermissions: true,
      agyNoServer: true,
      smartStartupSeed: false,
      logFile: '',
    }
    const daemon = new AgentWatchDaemon({
      config,
      logToStdout: false,
      runnerExecutor: async (req) => {
        capturedSandboxDir = req.sandboxDir
        return { exitCode: 0, conversationId: 'conv-cloud-ws-1', durationMs: 15 }
      },
    })
    cleanups.push(() => daemon.stop())

    const summary = await daemon.pollOnce({ waitForRuns: true })
    expect(summary.triggered).toEqual([project.id])

    // 1. Verify managed AGENTS.md has dynamic recipe branding (no Doc Studio hardcoding) and all 5 Cloud-First rules
    const agentsMdPath = path.join(capturedSandboxDir, CLOUD_WORKSPACE_AGENTS_MD_FILENAME)
    const agentsContent = await readFile(agentsMdPath, 'utf8')
    expect(agentsContent).toContain(CLOUD_WORKSPACE_AGENTS_START_MARKER)
    expect(agentsContent).toContain(CLOUD_WORKSPACE_AGENTS_END_MARKER)
    expect(agentsContent).toContain('Supply Operations Hub')
    expect(agentsContent).toContain('`supply-ops-v1`')
    expect(agentsContent).toContain(project.id)
    expect(agentsContent).not.toContain('Doc Studio')
    for (const token of ['summaryOnly: true', 'container_space_list', 'container_space_read', 'container_space_fetch_local', 'fileIds', 'SHA-256', 'container_space_write', 'container_propose_vault', 'container_publish_deliverables']) {
      expect(agentsContent).toContain(token)
    }

    // 2. Zero pre-downloaded customer files on local disk
    await expect(stat(path.join(capturedSandboxDir, 'inputs'))).rejects.toThrow()
    await expect(stat(path.join(capturedSandboxDir, 'inputs', 'intake', 'manifest.xlsx'))).rejects.toThrow()

    // 3. Idempotent no-op when metadata unchanged
    const secondRun = await ensureCloudWorkspaceAgentsMd({
      sandboxDir: capturedSandboxDir,
      projectId: project.id,
      projectTitle: project.title,
      container: CUSTOM_NON_DOC_RECIPE,
    })
    expect(secondRun).toMatchObject({ written: false, created: false })

    // 4. Operator additions outside markers survive updates verbatim
    await writeFile(agentsMdPath, `${agentsContent}\n## Operator Notes\n- Escalate P0 warehouse outages within 10m.\n`, 'utf8')
    const updatedRun = await ensureCloudWorkspaceAgentsMd({
      sandboxDir: capturedSandboxDir,
      projectId: project.id,
      projectTitle: 'Q4 Warehouse Exception Triage (Updated)',
      container: CUSTOM_NON_DOC_RECIPE,
    })
    expect(updatedRun).toMatchObject({ written: true, preservedCustomContent: true })
    const afterUpdate = await readFile(agentsMdPath, 'utf8')
    expect(afterUpdate).toContain('Q4 Warehouse Exception Triage (Updated)')
    expect(afterUpdate).toContain('Escalate P0 warehouse outages within 10m.')

    // 5. Pre-existing custom AGENTS.md without markers keeps 100% of operator instructions intact
    const standaloneDir = await makeTempDir('ar-custom-agents-md-')
    const customOnlyPath = path.join(standaloneDir, CLOUD_WORKSPACE_AGENTS_MD_FILENAME)
    await writeFile(customOnlyPath, '# My Team Custom Playbook\n- Never delete audit logs.\n', 'utf8')
    const merged = await ensureCloudWorkspaceAgentsMd({ sandboxDir: standaloneDir, projectId: 'prj_custom_01', container: CUSTOM_NON_DOC_RECIPE })
    expect(merged).toMatchObject({ written: true, created: false, preservedCustomContent: true })
    const mergedText = await readFile(customOnlyPath, 'utf8')
    expect(mergedText).toContain(CLOUD_WORKSPACE_AGENTS_START_MARKER)
    expect(mergedText).toContain('# My Team Custom Playbook')
    expect(mergedText).toContain('Never delete audit logs.')
    expect((await ensureCloudWorkspaceAgentsMd({ sandboxDir: standaloneDir, projectId: 'prj_custom_01', container: CUSTOM_NON_DOC_RECIPE })).written).toBe(false)
  })

  it('handles 400-file (~1.5 GB) catalogs in container_space_list with <3 KB summaryOnly, query, extensions, folder boundary, and limit/offset pagination', async () => {
    const projectId = 'prj_enterprise_400'
    const syntheticSpaces = buildSynthetic400FileSpaces(projectId)
    const workDir = await makeTempDir('ar-space-list-400-')

    const mockClient = { getProjectSpaces: async () => syntheticSpaces } as unknown as AgentBridgeClient
    const tools = createBridgeTools({ client: mockClient, heartbeats: new HeartbeatManager(mockClient), workDir })
    const mcp = createMcpHarness(tools)
    cleanups.push(() => mcp.close())

    // Verify Zod v4 JSON Schema generation exposes all new optional params cleanly
    const listToolsRes = await mcp.request('tools/list')
    const toolSchemas = (listToolsRes.result as { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> }).tools
    const spaceListProps = (toolSchemas.find((t) => t.name === 'container_space_list')!.inputSchema.properties ?? {}) as Record<string, unknown>
    expect(Object.keys(spaceListProps)).toEqual(
      expect.arrayContaining(['projectId', 'summaryOnly', 'query', 'extensions', 'folder', 'limit', 'offset']),
    )

    // 1. Backward compatibility: { projectId } returns all 408 files
    const full = await mcp.callTool('container_space_list', { projectId })
    expect((full.projectFiles as unknown[]).length).toBe(400)
    expect((full.sharedCustomer as unknown[]).length).toBe(5)
    expect((full.sharedStudio as unknown[]).length).toBe(3)
    expect(full).toMatchObject({ totalCount: 408, totalMatched: 408, returned: 408, hasMore: false, nextOffset: null })

    // 2. summaryOnly: true compact breakdown strictly < 3 KB
    const summary = await mcp.callTool('container_space_list', { projectId, summaryOnly: true })
    expect(summary.summaryOnly).toBe(true)
    expect(summary.projectFiles).toBeUndefined()
    expect(summary.totalFiles).toBe(408)
    expect(summary.totalBytes as number).toBeGreaterThan(1_000_000_000)
    expect(Buffer.byteLength(JSON.stringify(summary), 'utf8')).toBeLessThan(3072)

    const byArea = summary.byArea as Record<string, { count: number; bytes: number; mb: number }>
    expect(byArea.inputs?.count).toBe(370)
    expect(byArea.working?.count).toBe(20)
    expect(byArea.deliverables?.count).toBe(10)
    expect(byArea.shared_customer?.count).toBe(5)
    expect(byArea.shared_studio?.count).toBe(3)

    const byExtension = summary.byExtension as Array<{ extension: string; count: number; mb: number }>
    expect(byExtension.length).toBeLessThanOrEqual(10)
    expect(byExtension.some((e) => e.extension === '.docx' && e.count > 0)).toBe(true)
    expect(byExtension.some((e) => e.extension === '.gz' && e.count === 6)).toBe(true)

    const byFolder = summary.byFolder as Array<{ folder: string; count: number; mb: number }>
    expect(byFolder.length).toBeLessThanOrEqual(10)
    expect(byFolder[0]!.folder).toBe('deploy/packages')
    expect(byFolder.some((f) => f.folder === 'company/certs')).toBe(true)

    const largestFiles = summary.largestFiles as Array<{ fileId: string; bytes: number; path: string }>
    expect(largestFiles).toHaveLength(10)
    expect(largestFiles[0]!.path).toContain('deploy-bundle-1.tar.gz')
    for (let i = 1; i < largestFiles.length; i += 1) {
      expect(largestFiles[i - 1]!.bytes).toBeGreaterThanOrEqual(largestFiles[i]!.bytes)
    }

    // 3. query filter (case-insensitive ASCII + CJK)
    const scoringAscii = await mcp.callTool('container_space_list', { projectId, query: 'scoring_matrix' })
    expect(scoringAscii.totalMatched).toBe(1)
    expect((scoringAscii.projectFiles as Array<{ filename: string }>)[0]!.filename).toBe('Tender_Scoring_Matrix_2026.DOCX')

    const scoringCjk = await mcp.callTool('container_space_list', { projectId, query: '评分标准' })
    expect(scoringCjk.totalMatched).toBe(1)
    expect((scoringCjk.projectFiles as Array<{ filename: string }>)[0]!.filename).toBe('招标评分标准细则.pdf')

    // 4. extensions filter normalizes .DOCX / pdf and ignores .docx.bak
    const docsOnly = await mcp.callTool('container_space_list', { projectId, scope: 'project', area: 'inputs', extensions: ['DOCX', '.pdf'] })
    const docFiles = docsOnly.projectFiles as Array<{ filename: string }>
    expect(docFiles.length).toBeGreaterThan(80)
    expect(docFiles.some((f) => f.filename === 'Tender_Scoring_Matrix_2026.DOCX')).toBe(true)
    expect(docFiles.some((f) => f.filename === 'guide-backup.docx.bak')).toBe(false)
    expect(docFiles.every((f) => f.filename.toLowerCase().endsWith('.docx') || f.filename.toLowerCase().endsWith('.pdf'))).toBe(true)

    // 5. folder filter enforces segment boundaries (`docs` excludes `docs-old`) and supports area-prefixed `inputs/rfp`
    const docsFolder = (await mcp.callTool('container_space_list', { projectId, folder: 'docs' })).projectFiles as Array<{ path: string }>
    expect(docsFolder.length).toBeGreaterThan(0)
    expect(docsFolder.every((f) => f.path.startsWith('docs/'))).toBe(true)

    const rfpFolder = (await mcp.callTool('container_space_list', { projectId, folder: 'inputs/rfp' })).projectFiles as Array<{ area: string; path: string }>
    expect(rfpFolder.length).toBeGreaterThan(0)
    expect(rfpFolder.every((f) => f.area === 'inputs' && f.path.startsWith('rfp/'))).toBe(true)

    // 6. limit & offset pagination walks every matched item with zero duplicates
    const seenIds = new Set<string>()
    let offset = 0
    let pages = 0
    let expectedTotal = -1
    while (true) {
      const page = await mcp.callTool('container_space_list', {
        projectId,
        scope: 'project',
        area: 'inputs',
        extensions: ['docx', 'xlsx', 'pdf'],
        limit: 25,
        offset,
      })
      if (expectedTotal === -1) expectedTotal = page.totalMatched as number
      const items = page.projectFiles as Array<{ fileId: string }>
      expect(page.returned).toBe(items.length)
      for (const item of items) {
        expect(seenIds.has(item.fileId)).toBe(false)
        seenIds.add(item.fileId)
      }
      pages += 1
      if (!page.hasMore) {
        expect(page.nextOffset).toBeNull()
        break
      }
      expect(page.nextOffset).toBe(offset + items.length)
      offset = page.nextOffset as number
    }
    expect(pages).toBeGreaterThan(3)
    expect(seenIds.size).toBe(expectedTotal)
  })

  it('supports container_space_fetch_local batch fileIds (concurrency <= 4, partial failures isolated), 0-HTTP SHA-256 cache hits across turn cleanups, and shared scope caching', async () => {
    const server = new InMemoryContainerServer({ container: CUSTOM_NON_DOC_RECIPE, bridgeToken: 'ar_brg_fetch_batch_test' })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const workDir = await makeTempDir('ar-fetch-work-')
    const cacheDir = await makeTempDir('ar-fetch-cache-')
    const turn1Dir = await makeTempDir('ar-turn-1-')
    const turn2Dir = await makeTempDir('ar-turn-2-')
    setTempEnv('AR_FETCH_CACHE_DIR', cacheDir)
    setTempEnv('AR_TURN_TEMP_DIR', turn1Dir)

    const subject = 'sub_batch_fetch'
    const project = await createCustomerProject(baseUrl, subject, 'Batch Selective Binary Fetch Test')

    const uploaded: Array<{ id: string; filename: string; content: Buffer; sha256: string }> = []
    for (let i = 0; i < 8; i += 1) {
      const ext = i % 3 === 0 ? '.docx' : i % 3 === 1 ? '.xlsx' : '.pdf'
      const filename = `binary_doc_${i + 1}${ext}`
      const content = Buffer.from(`BINARY-PAYLOAD-${i + 1}-${'x'.repeat(256 + i * 31)}`, 'utf8')
      const file = await uploadCustomerInput(baseUrl, subject, project.id, `docs/${filename}`, filename, content)
      uploaded.push({ id: file.id, filename, content, sha256: file.sha256 })
    }

    const sharedBytes = Buffer.from('SHARED-CERT-PDF-BYTES-2026', 'utf8')
    const sharedMeta = server.addSpaceFile({
      scope: 'shared_customer',
      ownerSubject: subject,
      path: 'certs/iso9001.pdf',
      mimeType: 'application/pdf',
      bytes: sharedBytes,
    })

    const client = new AgentBridgeClient({ baseUrl, token: 'ar_brg_fetch_batch_test', agentId: 'agent-fetch-01' })
    let downloadFileCalls = 0
    let downloadSpaceFileCalls = 0
    let inFlight = 0
    let maxInFlight = 0

    const origDownloadFile = client.downloadFile.bind(client)
    client.downloadFile = async (pid, fid, expectedSha) => {
      downloadFileCalls += 1
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      try {
        await new Promise((r) => setTimeout(r, 25))
        return await origDownloadFile(pid, fid, expectedSha)
      } finally {
        inFlight -= 1
      }
    }
    const origDownloadSpaceFile = client.downloadSpaceFile.bind(client)
    client.downloadSpaceFile = async (fid, expectedSha) => {
      downloadSpaceFileCalls += 1
      return origDownloadSpaceFile(fid, expectedSha)
    }

    const tools = createBridgeTools({ client, heartbeats: new HeartbeatManager(client), workDir })
    const mcp = createMcpHarness(tools)
    cleanups.push(() => mcp.close())

    // 1. Single-file backward compatibility + cache hit with 0 HTTP calls
    const single1 = await mcp.callTool('container_space_fetch_local', { projectId: project.id, fileId: uploaded[0]!.id })
    expect(single1).toMatchObject({ fileId: uploaded[0]!.id, filename: uploaded[0]!.filename, cacheHit: false })
    expect(downloadFileCalls).toBe(1)
    expect(await readFile(single1.localPath as string)).toEqual(uploaded[0]!.content)

    const single2 = await mcp.callTool('container_space_fetch_local', { projectId: project.id, fileId: uploaded[0]!.id })
    expect(single2.cacheHit).toBe(true)
    expect(downloadFileCalls).toBe(1)

    // 2. Batch fetch of 7 uncached files + 1 missing file (partial failure isolated, concurrency 2..4)
    const batch1 = await mcp.callTool('container_space_fetch_local', {
      projectId: project.id,
      fileIds: [...uploaded.slice(1).map((u) => u.id), 'fil_nonexistent_999'],
    })
    expect(batch1).toMatchObject({ requestedCount: 8, fetchedCount: 7, failedCount: 1, cacheHits: 0 })
    expect(downloadFileCalls).toBe(9)
    expect(maxInFlight).toBeGreaterThan(1)
    expect(maxInFlight).toBeLessThanOrEqual(4)
    expect((batch1.errors as Array<{ fileId: string }>)[0]!.fileId).toBe('fil_nonexistent_999')
    for (const fetched of batch1.files as Array<{ fileId: string; localPath: string }>) {
      const orig = uploaded.find((u) => u.id === fetched.fileId)!
      expect(await readFile(fetched.localPath)).toEqual(orig.content)
      expect(path.resolve(fetched.localPath).startsWith(path.resolve(turn1Dir))).toBe(true)
    }

    // 3. Purge disposable turn1Dir -> switch to turn2Dir -> 2nd batch fetch hits cache with 0 HTTP downloadFile calls!
    await rm(turn1Dir, { recursive: true, force: true })
    setTempEnv('AR_TURN_TEMP_DIR', turn2Dir)
    const downloadsBeforeTurn2 = downloadFileCalls

    const batch2 = await mcp.callTool('container_space_fetch_local', {
      projectId: project.id,
      fileIds: uploaded.map((u) => u.id),
    })
    expect(batch2).toMatchObject({ requestedCount: 8, fetchedCount: 8, failedCount: 0, cacheHits: 8 })
    expect(downloadFileCalls).toBe(downloadsBeforeTurn2)
    for (const fetched of batch2.files as Array<{ fileId: string; localPath: string; cacheHit: boolean }>) {
      expect(fetched.cacheHit).toBe(true)
      const orig = uploaded.find((u) => u.id === fetched.fileId)!
      expect(await readFile(fetched.localPath)).toEqual(orig.content)
    }

    // 4. Shared space caching (2nd fetch = 0 HTTP downloadSpaceFile calls)
    const shared1 = await mcp.callTool('container_space_fetch_local', { projectId: project.id, fileId: sharedMeta.id, scope: 'shared_customer' })
    expect(shared1.cacheHit).toBe(false)
    expect(downloadSpaceFileCalls).toBe(1)
    expect(await readFile(shared1.localPath as string)).toEqual(sharedBytes)

    const shared2 = await mcp.callTool('container_space_fetch_local', { projectId: project.id, fileId: sharedMeta.id, scope: 'shared_customer' })
    expect(shared2.cacheHit).toBe(true)
    expect(downloadSpaceFileCalls).toBe(1)

    // 5. Path-traversal containment + input validation guards
    const traversal = await mcp.callTool('container_space_fetch_local', {
      projectId: project.id,
      fileId: uploaded[0]!.id,
      filename: '../../escape/evil.docx',
    })
    expect(path.resolve(traversal.localPath as string).startsWith(path.resolve(turn2Dir))).toBe(true)

    expect((await mcp.callToolRaw('container_space_fetch_local', { projectId: project.id })).isError).toBe(true)
    expect((await mcp.callToolRaw('container_space_fetch_local', { projectId: project.id, fileId: uploaded[0]!.id, fileIds: [uploaded[0]!.id] })).isError).toBe(true)
    expect((await mcp.callToolRaw('container_space_fetch_local', { projectId: project.id, fileIds: Array.from({ length: 26 }, (_, i) => `fil_${i}`) })).isError).toBe(true)
  })

  it('enforces bounded LRU eviction by mtime and automatically recovers from on-disk SHA-256 cache corruption', async () => {
    const cacheDir = await makeTempDir('ar-cache-lru-')
    const destDir = await makeTempDir('ar-cache-dest-')

    // 1. Bounded LRU eviction (maxBytes = 2500; each blob = 1000 bytes -> holds at most 2)
    const cache = new FetchDiskCache({ cacheDir, maxBytes: 2500 })
    const [bufA, bufB, bufC, bufD] = [0x41, 0x42, 0x43, 0x44].map((b) => Buffer.alloc(1000, b))
    const [shaA, shaB, shaC, shaD] = [bufA!, bufB!, bufC!, bufD!].map(sha256Hex)

    expect(await cache.put(shaA!, bufA!)).toBe(true)
    expect(await cache.put(shaB!, bufB!)).toBe(true)
    const oldTime = new Date(Date.now() - 60_000)
    await utimes(cache.getBlobPath(shaA!), oldTime, oldTime)

    // Inserting C evicts LRU oldest (A), keeping B & C
    expect(await cache.put(shaC!, bufC!)).toBe(true)
    expect(await cache.getStats()).toMatchObject({ entryCount: 2, totalBytes: 2000 })
    await expect(stat(cache.getBlobPath(shaA!))).rejects.toThrow()
    expect((await stat(cache.getBlobPath(shaB!))).isFile()).toBe(true)
    expect((await stat(cache.getBlobPath(shaC!))).isFile()).toBe(true)

    // Verified hit on B refreshes its mtime; backdate C so C is evicted when D arrives
    const hitB = await cache.materializeIfValid(shaB!, path.join(destDir, 'hit-b.bin'))
    expect(hitB).toMatchObject({ hit: true, corrupted: false })
    expect(await readFile(path.join(destDir, 'hit-b.bin'))).toEqual(bufB!)
    const olderC = new Date(Date.now() - 30_000)
    await utimes(cache.getBlobPath(shaC!), olderC, olderC)

    expect(await cache.put(shaD!, bufD!)).toBe(true)
    expect(await cache.getStats()).toMatchObject({ entryCount: 2, totalBytes: 2000 })
    await expect(stat(cache.getBlobPath(shaC!))).rejects.toThrow()
    expect((await stat(cache.getBlobPath(shaB!))).isFile()).toBe(true)
    expect((await stat(cache.getBlobPath(shaD!))).isFile()).toBe(true)

    // Invalid / traversal SHA-256 keys are rejected
    expect(() => cache.getBlobPath('../etc/passwd')).toThrow()
    expect(await cache.materializeIfValid('../etc/passwd', path.join(destDir, 'bad.bin'))).toEqual({ hit: false, corrupted: false })

    // 2. End-to-end corruption recovery via container_space_fetch_local
    const server = new InMemoryContainerServer({ container: CUSTOM_NON_DOC_RECIPE, bridgeToken: 'ar_brg_corrupt_test' })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())
    const workDir = await makeTempDir('ar-corrupt-work-')
    const turnDir = await makeTempDir('ar-corrupt-turn-')
    setTempEnv('AR_TURN_TEMP_DIR', turnDir)

    const project = await createCustomerProject(baseUrl, 'sub_corrupt_test', 'Cache Corruption Recovery')
    const cleanPayload = Buffer.from('GENUINE-VERIFIED-PDF-CONTENT-2026', 'utf8')
    const file = await uploadCustomerInput(baseUrl, 'sub_corrupt_test', project.id, 'docs/contract.pdf', 'contract.pdf', cleanPayload)

    const client = new AgentBridgeClient({ baseUrl, token: 'ar_brg_corrupt_test', agentId: 'agent-corrupt-01' })
    let downloads = 0
    const origDl = client.downloadFile.bind(client)
    client.downloadFile = async (pid, fid, expectedSha) => {
      downloads += 1
      return origDl(pid, fid, expectedSha)
    }
    const tools = createBridgeTools({
      client,
      heartbeats: new HeartbeatManager(client),
      workDir,
      fetchCacheDir: cacheDir,
      fetchCacheMaxBytes: 1024 * 1024,
    })
    const mcp = createMcpHarness(tools)
    cleanups.push(() => mcp.close())

    expect((await mcp.callTool('container_space_fetch_local', { projectId: project.id, fileId: file.id })).cacheHit).toBe(false)
    expect(downloads).toBe(1)

    // Tamper with on-disk cached blob -> next fetch detects mismatch, purges corrupt entry, re-downloads clean bytes, heals cache
    await writeFile(cache.getBlobPath(file.sha256), Buffer.from('TAMPERED-CORRUPT-BYTES!', 'utf8'))
    const r2 = await mcp.callTool('container_space_fetch_local', { projectId: project.id, fileId: file.id })
    expect(r2.cacheHit).toBe(false)
    expect(downloads).toBe(2)
    expect(await readFile(r2.localPath as string)).toEqual(cleanPayload)

    // Third fetch hits the healed cache with 0 additional HTTP downloads
    const r3 = await mcp.callTool('container_space_fetch_local', { projectId: project.id, fileId: file.id })
    expect(r3.cacheHit).toBe(true)
    expect(downloads).toBe(2)
    expect(await readFile(r3.localPath as string)).toEqual(cleanPayload)
  })
})
