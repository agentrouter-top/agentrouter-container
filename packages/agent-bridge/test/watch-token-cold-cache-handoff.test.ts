import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  HandoffContextResponse,
  Project,
  ProjectEvent,
} from '@agentrouter-top/container-protocol'
import { parseCliArgs } from '../src/cli.ts'
import { getProjectSandboxDir } from '../src/sandbox.ts'
import { getAgyTranscriptPath } from '../src/subagent-tree.ts'
import {
  AgentWatchDaemon,
  DEFAULT_SESSION_COLD_CACHE_IDLE_MS,
  DEFAULT_SESSION_COLD_CACHE_MIN_TOKENS,
  DEFAULT_SESSION_MAX_CONTEXT_TOKENS,
  evaluateProactiveSessionRotation,
  evaluateWorkerProactiveSessionRotation,
  readAgyTranscriptTailStatsSafe,
  readWatchState,
  resolveSessionAutoHandoffConfig,
  saveWatchState,
  writeStudioDispatchAtomic,
  type ProjectWatchState,
  type WatchConfig,
} from '../src/watch.ts'

function makeWatchConfig(
  overrides: Partial<WatchConfig> & { url?: string; workDir?: string; agentId?: string } = {},
): WatchConfig {
  return {
    url: 'http://127.0.0.1:4100',
    token: 'ar_brg_token_handoff_test',
    agentId: 'exec-token-1',
    workDir: os.tmpdir(),
    runner: 'agy',
    mode: 'dual',
    workspaceMode: 'cloud_mcp',
    pollIntervalMs: 250,
    leaseTtlSeconds: 120,
    once: false,
    maxConcurrentRuns: 2,
    runTimeoutMs: 15_000,
    agySkipPermissions: true,
    agyNoServer: true,
    useSse: false,
    smartStartupSeed: false,
    emitCoordinatorReceipts: true,
    ...overrides,
  }
}

function makeProject(overrides: Partial<Project> = {}): Project {
  const nowIso = new Date().toISOString()
  return {
    id: 'prj_token_handoff_1',
    containerId: 'bid-delivery-v1',
    subject: 'cust_token_1',
    title: 'Token & Cold-Cache Auto-Handoff Project',
    kind: 'space',
    status: 'in_progress',
    workflowMode: 'direct',
    paymentStatus: 'waived',
    uploadUnlocked: true,
    studioStatus: null,
    usageSummary: null,
    currentStageId: 'drafting',
    intakeData: { scope: 'Contract verification for proactive context & cold-cache rotation' },
    mountedVaultProfileId: null,
    claimedBy: null,
    leaseExpiresAt: null,
    preferredExecutorId: null,
    lastExecutorSeenAt: null,
    handoffSummary: '已锁定报价基准 48.50 万元与 99.95% SLA 承诺，待输出正式交付稿。',
    handoffSummarySeq: 4,
    sessionEpoch: 1,
    activeHoldId: null,
    lastEventSeq: 4,
    createdAt: nowIso,
    updatedAt: nowIso,
    ...overrides,
  }
}

function makeWatchState(overrides: Partial<ProjectWatchState> = {}): ProjectWatchState {
  return {
    version: 1,
    projectId: 'prj_token_handoff_1',
    runner: 'agy',
    conversationId: 'conv-hot-1',
    frontdeskConversationId: 'conv-hot-1',
    workerConversationId: null,
    specialistConversations: {},
    lastHandledSeq: 4,
    initialized: true,
    lastRunAt: new Date().toISOString(),
    lastRunStatus: 'ok',
    lastError: null,
    turnCount: 3,
    workerTurnCount: 0,
    lastWorkerRunAt: null,
    lastWorkerStatus: null,
    lastWorkerError: null,
    transcriptCursors: {},
    activeSession: {
      conversationId: 'conv-hot-1',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      turnCount: 3,
      promptBytesIn: 4096,
      trafficBaselineBytesIn: 0,
    },
    ...overrides,
  }
}

async function writeRealAgyTranscript(params: {
  agyAppDataDir: string
  conversationId: string
  lines: Array<Record<string, unknown> | string>
  mtimeMs?: number
}): Promise<string> {
  const transcriptPath = getAgyTranscriptPath(params.conversationId, {
    AGY_APP_DATA_DIR: params.agyAppDataDir,
  })
  await mkdir(path.dirname(transcriptPath), { recursive: true })
  const body =
    params.lines
      .map((line) => (typeof line === 'string' ? line : JSON.stringify(line)))
      .join('\n') + '\n'
  await writeFile(transcriptPath, body, 'utf8')
  if (params.mtimeMs !== undefined) {
    const dt = new Date(params.mtimeMs)
    await utimes(transcriptPath, dt, dt)
  }
  return transcriptPath
}

interface SimTokenHandoffServer {
  baseUrl: string
  project: Project
  events: ProjectEvent[]
  addCustomerMessage: (body: string) => ProjectEvent
  addAssistantMessage: (body: string) => ProjectEvent
  close: () => Promise<void>
}

async function startSimTokenHandoffServer(): Promise<SimTokenHandoffServer> {
  const nowIso = new Date().toISOString()
  let seq = 0
  const events: ProjectEvent[] = []
  const project = makeProject({
    lastEventSeq: 0,
    handoffSummary: '前期已确认：核心方案采用双活架构，报价上限 120.00 万元，SLA 99.95%。',
    handoffSummarySeq: 0,
  })

  const addCustomerMessage = (body: string): ProjectEvent => {
    seq += 1
    const evt: ProjectEvent = {
      seq,
      id: `evt_${seq}`,
      projectId: project.id,
      actor: { role: 'customer', id: project.subject, name: '客户' },
      createdAt: new Date().toISOString(),
      payload: { kind: 'text', body, format: 'plain', attachments: [] },
    }
    events.push(evt)
    project.lastEventSeq = seq
    return evt
  }

  const addAssistantMessage = (body: string): ProjectEvent => {
    seq += 1
    const evt: ProjectEvent = {
      seq,
      id: `evt_${seq}`,
      projectId: project.id,
      actor: { role: 'agent', id: 'exec-token-1', name: '主助手' },
      createdAt: new Date().toISOString(),
      payload: { kind: 'text', body, format: 'markdown', attachments: [] },
    }
    events.push(evt)
    project.lastEventSeq = seq
    return evt
  }

  const readBody = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(typeof c === 'string' ? Buffer.from(c) : c)
    const raw = Buffer.concat(chunks).toString('utf8').trim()
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
  }

  const send = (res: ServerResponse, status: number, body: unknown) => {
    const buf = Buffer.from(JSON.stringify(body))
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Content-Length': String(buf.byteLength),
    })
    res.end(buf)
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const method = (req.method ?? 'GET').toUpperCase()
    const pathname = url.pathname

    if (method === 'GET' && (pathname === '/api/bridge/v1/agent-profile' || pathname === '/api/bridge/v1/catalog')) {
      return send(res, 404, { error: { code: 'not_found', message: 'not configured' } })
    }
    if (method === 'POST' && pathname === '/api/bridge/v1/executors/heartbeat') {
      const b = await readBody(req)
      return send(res, 200, {
        executorId: String(b.executorId ?? 'exec-token-1'),
        status: String(b.status ?? 'online'),
        activeRuns: Number(b.activeRuns ?? 0),
        maxConcurrent: Number(b.maxConcurrent ?? 2),
        lastSeenAt: new Date().toISOString(),
      })
    }
    if (method === 'GET' && pathname === '/api/bridge/v1/projects') {
      return send(res, 200, { projects: [project] })
    }

    const prefix = `/api/bridge/v1/projects/${project.id}`
    if (!pathname.startsWith(prefix)) {
      return send(res, 404, { error: { code: 'not_found', message: pathname } })
    }
    const rest = pathname.slice(prefix.length)

    if (method === 'POST' && rest === '/claim') {
      const b = await readBody(req)
      project.claimedBy = String(b.agentId ?? 'exec-token-1')
      project.preferredExecutorId = String(b.executorId ?? b.agentId ?? 'exec-token-1')
      const ttl = Number(b.leaseTtlSeconds ?? 120)
      const leaseExpiresAt = new Date(Date.now() + ttl * 1000).toISOString()
      project.leaseExpiresAt = leaseExpiresAt
      return send(res, 200, { project, leaseTtlSeconds: ttl, leaseExpiresAt })
    }
    if (method === 'POST' && rest === '/heartbeat') {
      const ttl = 120
      const leaseExpiresAt = new Date(Date.now() + ttl * 1000).toISOString()
      project.leaseExpiresAt = leaseExpiresAt
      return send(res, 200, { projectId: project.id, agentId: 'exec-token-1', leaseExpiresAt })
    }
    if (method === 'POST' && rest === '/release') {
      project.claimedBy = null
      project.leaseExpiresAt = null
      return send(res, 200, { project, releasedBy: 'exec-token-1' })
    }
    if (method === 'POST' && rest === '/studio-status') {
      return send(res, 200, { project, studioStatus: { state: 'idle' } })
    }
    if (method === 'GET' && rest === '/spaces') {
      return send(res, 200, {
        projectId: project.id,
        ownerSubject: project.subject,
        sharedStudio: [],
        sharedCustomer: [],
        projectFiles: [
          {
            id: 'fil_design_v1',
            projectId: project.id,
            subject: project.subject,
            area: 'working',
            path: 'proposal-v1.md',
            filename: 'proposal-v1.md',
            mimeType: 'text/markdown; charset=utf-8',
            bytes: 4096,
            sha256: 'c'.repeat(64),
            version: 'v1.0',
            uploadedBy: 'agent',
            createdAt: nowIso,
          },
        ],
      })
    }
    if (method === 'GET' && rest === '/events') {
      const afterSeq = Number(url.searchParams.get('afterSeq') ?? '0')
      return send(res, 200, {
        projectId: project.id,
        events: events.filter((e) => e.seq > afterSeq),
        lastSeq: project.lastEventSeq,
        hasMore: false,
      })
    }
    if (method === 'POST' && rest === '/events') {
      const b = await readBody(req)
      seq += 1
      const evt: ProjectEvent = {
        seq,
        id: `evt_${seq}`,
        projectId: project.id,
        actor: { role: 'agent', id: 'exec-token-1' },
        createdAt: new Date().toISOString(),
        payload: b.payload as ProjectEvent['payload'],
      }
      events.push(evt)
      project.lastEventSeq = seq
      return send(res, 201, { event: evt, deduplicated: false })
    }
    if (method === 'GET' && rest === '/handoff-context') {
      const ctx: HandoffContextResponse = {
        projectId: project.id,
        sessionEpoch: project.sessionEpoch ?? 1,
        preferredExecutorId: project.preferredExecutorId ?? 'exec-token-1',
        handoffSummary: project.handoffSummary ?? null,
        handoffSummarySeq: project.handoffSummarySeq ?? 0,
        recentTurns: events
          .filter((e) => e.payload.kind === 'text')
          .slice(-8)
          .map((e) => ({
            seq: e.seq,
            role: e.actor.role === 'customer' ? 'customer' : 'assistant',
            kind: 'text',
            summary: e.payload.kind === 'text' ? e.payload.body : '',
            createdAt: e.createdAt,
          })),
        spaceManifest: [
          {
            fileId: 'fil_design_v1',
            area: 'working',
            path: 'proposal-v1.md',
            filename: 'proposal-v1.md',
            bytes: 4096,
            version: 'v1.0',
          },
        ],
        unresolvedAnnotations: [
          {
            id: 'ann_sla_9995',
            targetId: 'fil_design_v1',
            presetLabel: '补充容灾指标',
            status: 'open',
            comment: '确保 RPO<=5 分钟，RTO<=30 分钟',
            sectionTitle: '灾备章节',
            quote: '双活容灾架构',
          },
        ],
      }
      return send(res, 200, ctx)
    }
    if (method === 'POST' && rest === '/handoff-summary') {
      const b = await readBody(req)
      if (b.bumpSessionEpoch) {
        project.sessionEpoch = (project.sessionEpoch ?? 1) + 1
      }
      if (typeof b.handoffSummary === 'string') {
        project.handoffSummary = b.handoffSummary
      }
      if (typeof b.handoffSummarySeq === 'number') {
        project.handoffSummarySeq = Math.max(project.handoffSummarySeq ?? 0, b.handoffSummarySeq)
      }
      return send(res, 200, {
        projectId: project.id,
        sessionEpoch: project.sessionEpoch ?? 1,
        preferredExecutorId: project.preferredExecutorId ?? null,
        handoffSummary: project.handoffSummary ?? null,
        handoffSummarySeq: project.handoffSummarySeq ?? 0,
        updated: true,
      })
    }
    if (method === 'POST' && rest === '/usage') {
      return send(res, 201, {
        project,
        usageSummary: project.usageSummary,
        deduplicated: false,
        appliedSteps: 0,
        deltaBillableTokens: 0,
        chargedCredits: 0,
        ledgerEntry: null,
        emittedEvents: [],
      })
    }
    return send(res, 404, { error: { code: 'not_found', message: pathname } })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    project,
    events,
    addCustomerMessage,
    addAssistantMessage,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('Real LLM Context Token Threshold, Cold-Cache Idle Rotation & Lane 2 Clean-Window Policy', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn().catch(() => {})
    }
  })

  it('evaluates the 4 Frontdesk token/idle regimes accurately from real agy transcript.jsonl files', async () => {
    const agyAppDataDir = await mkdtemp(path.join(os.tmpdir(), 'ar-agy-token-eval-'))
    cleanups.push(() => rm(agyAppDataDir, { recursive: true, force: true }))
    const env = { AGY_APP_DATA_DIR: agyAppDataDir }
    const nowMs = Date.parse('2026-12-31T10:00:00.000Z')
    const config = makeWatchConfig({ runner: 'agy' })
    const project = makeProject()

    // 1. Hot session under threshold (50k tokens, idle 2 min) -> preserve warm prompt cache!
    const hotId = 'conv-hot-50k'
    await writeRealAgyTranscript({
      agyAppDataDir,
      conversationId: hotId,
      lines: [
        {
          step_index: 12,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(nowMs - 2 * 60_000).toISOString(),
          model: 'gemini-4-helium-high',
          input_tokens: 4_000,
          cache_read_tokens: 46_000,
          output_tokens: 320,
          content: '收到，继续整理。',
        },
        {
          step_index: 13,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          created_at: new Date(nowMs - 2 * 60_000 + 500).toISOString(),
          content: '{"ok":true}',
        },
      ],
    })
    const hotEval = await evaluateProactiveSessionRotation({
      config,
      state: makeWatchState({ conversationId: hotId, frontdeskConversationId: hotId }),
      project,
      currentConversationId: hotId,
      newCustomerEvents: [],
      env,
      nowMs,
    })
    expect(hotEval.shouldRotate).toBe(false)
    expect(hotEval.reason).toBeNull()
    expect(hotEval.metrics.lastContextTokens).toBe(50_000)
    expect(hotEval.metrics.idleMs).toBe(2 * 60_000)

    // 2. Oversized session (135k tokens, idle 1 min) -> context_tokens_threshold!
    const bloatedId = 'conv-bloated-135k'
    await writeRealAgyTranscript({
      agyAppDataDir,
      conversationId: bloatedId,
      lines: [
        {
          step_index: 84,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(nowMs - 1 * 60_000).toISOString(),
          model: 'gemini-4-helium-high',
          input_tokens: 8_000,
          cache_read_tokens: 127_000,
          output_tokens: 610,
        },
      ],
    })
    const bloatedEval = await evaluateProactiveSessionRotation({
      config,
      state: makeWatchState({ conversationId: bloatedId, frontdeskConversationId: bloatedId }),
      project,
      currentConversationId: bloatedId,
      newCustomerEvents: [],
      env,
      nowMs,
    })
    expect(bloatedEval.shouldRotate).toBe(true)
    expect(bloatedEval.reason).toBe('context_tokens_threshold')
    expect(bloatedEval.metrics.lastContextTokens).toBe(135_000)
    expect(bloatedEval.metrics.idleMs).toBe(60_000)

    // 3. Cold-cache idle session (85k tokens, idle 25 min) -> cold_cache_idle_threshold!
    const coldId = 'conv-cold-85k'
    await writeRealAgyTranscript({
      agyAppDataDir,
      conversationId: coldId,
      lines: [
        {
          step_index: 41,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(nowMs - 25 * 60_000).toISOString(),
          model: 'gemini-4-helium-high',
          input_tokens: 6_000,
          cache_read_tokens: 79_000,
          output_tokens: 410,
        },
      ],
    })
    const coldEval = await evaluateProactiveSessionRotation({
      config,
      state: makeWatchState({ conversationId: coldId, frontdeskConversationId: coldId }),
      project,
      currentConversationId: coldId,
      newCustomerEvents: [],
      env,
      nowMs,
    })
    expect(coldEval.shouldRotate).toBe(true)
    expect(coldEval.reason).toBe('cold_cache_idle_threshold')
    expect(coldEval.metrics.lastContextTokens).toBe(85_000)
    expect(coldEval.metrics.idleMs).toBe(25 * 60_000)

    // 4. Small idle session (25k tokens, idle 40 min) -> no pointless rotation!
    const smallIdleId = 'conv-small-25k'
    await writeRealAgyTranscript({
      agyAppDataDir,
      conversationId: smallIdleId,
      lines: [
        {
          step_index: 5,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(nowMs - 40 * 60_000).toISOString(),
          model: 'gemini-4-helium-high',
          input_tokens: 4_000,
          cache_read_tokens: 21_000,
          output_tokens: 180,
        },
      ],
    })
    const smallIdleEval = await evaluateProactiveSessionRotation({
      config,
      state: makeWatchState({ conversationId: smallIdleId, frontdeskConversationId: smallIdleId }),
      project,
      currentConversationId: smallIdleId,
      newCustomerEvents: [],
      env,
      nowMs,
    })
    expect(smallIdleEval.shouldRotate).toBe(false)
    expect(smallIdleEval.reason).toBeNull()
    expect(smallIdleEval.metrics.lastContextTokens).toBe(25_000)
    expect(smallIdleEval.metrics.idleMs).toBe(40 * 60_000)
  })

  it('tail-reads multi-MB transcript.jsonl efficiently, ignores trailing GENERIC/partial lines, and falls back to file mtime when created_at is absent', async () => {
    const agyAppDataDir = await mkdtemp(path.join(os.tmpdir(), 'ar-agy-multimb-tail-'))
    cleanups.push(() => rm(agyAppDataDir, { recursive: true, force: true }))
    const env = { AGY_APP_DATA_DIR: agyAppDataDir }

    // Build a > 2.5 MiB transcript where step 0 at the start has 400k tokens and the tail has 135k tokens
    const bigConvId = 'conv-multimb-tail-1'
    const fillerLine = JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-26T00:00:00.000Z',
      content: 'A'.repeat(10_000),
    })
    const lines: Array<Record<string, unknown> | string> = [
      {
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-25T00:00:00.000Z',
        input_tokens: 100_000,
        cache_read_tokens: 300_000,
        output_tokens: 500,
      },
    ]
    for (let i = 0; i < 260; i += 1) {
      lines.push(fillerLine)
    }
    const tailCreatedAt = '2026-12-31T09:58:00.000Z'
    lines.push(
      {
        step_index: 300,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: tailCreatedAt,
        model: 'gemini-4-neon-high',
        input_tokens: 5_000,
        cache_read_tokens: 130_000,
        output_tokens: 450,
      },
      {
        step_index: 301,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-31T09:58:02.000Z',
        content: '{"ok":true}',
      },
      // Partial mid-write JSON line at EOF must be ignored cleanly
      '{"step_index":302,"source":"MODEL","type":"PLANNER_RESPONSE","status":"RUN',
    )

    await writeRealAgyTranscript({
      agyAppDataDir,
      conversationId: bigConvId,
      lines,
    })

    const tailStats = await readAgyTranscriptTailStatsSafe(bigConvId, env)
    expect(tailStats.transcriptBytes).toBeGreaterThan(2.5 * 1024 * 1024)
    expect(tailStats.lastContextTokens).toBe(135_000)
    expect(tailStats.lastModelStepMs).toBe(Date.parse(tailCreatedAt))

    // Fallback test: model step without created_at falls back to transcript file mtime
    const noTsConvId = 'conv-no-created-at'
    const forcedMtimeMs = Date.parse('2026-12-31T09:15:00.000Z')
    await writeRealAgyTranscript({
      agyAppDataDir,
      conversationId: noTsConvId,
      lines: [
        {
          step_index: 10,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          input_tokens: 10_000,
          cache_read_tokens: 70_000,
          output_tokens: 200,
        },
      ],
      mtimeMs: forcedMtimeMs,
    })
    const mtimeStats = await readAgyTranscriptTailStatsSafe(noTsConvId, env)
    expect(mtimeStats.lastContextTokens).toBe(80_000)
    expect(mtimeStats.lastModelStepMs).not.toBeNull()
    expect(Math.abs((mtimeStats.lastModelStepMs ?? 0) - forcedMtimeMs)).toBeLessThanOrEqual(2_000)
  })

  it('rotates Lane 2 Studio Worker cleanly on >= 20 min idle (c3591cf1-style 5-day zombie) with handoff-context seed, while preserving hot same-wave worker resume', async () => {
    const sim = await startSimTokenHandoffServer()
    cleanups.push(() => sim.close())
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-worker-clean-window-'))
    const agyAppDataDir = await mkdtemp(path.join(os.tmpdir(), 'ar-agy-worker-window-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))
    cleanups.push(() => rm(agyAppDataDir, { recursive: true, force: true }))

    const prevAgyDir = process.env.AGY_APP_DATA_DIR
    process.env.AGY_APP_DATA_DIR = agyAppDataDir
    cleanups.push(async () => {
      if (prevAgyDir === undefined) delete process.env.AGY_APP_DATA_DIR
      else process.env.AGY_APP_DATA_DIR = prevAgyDir
    })

    // Seed a 5-day-old zombie Studio Worker conversation (`c3591cf1` at step 821, 400k tokens)
    const zombieConvId = 'c3591cf1-5day-zombie'
    const fiveDaysAgoIso = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString()
    await writeRealAgyTranscript({
      agyAppDataDir,
      conversationId: zombieConvId,
      lines: [
        {
          step_index: 821,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: fiveDaysAgoIso,
          model: 'gemini-4-neon-high',
          input_tokens: 15_000,
          cache_read_tokens: 385_000,
          output_tokens: 900,
        },
      ],
    })

    // Also test pure evaluator for a 30k-token worker idle 25 min -> rotates across idle waves!
    const idleSmallWorkerId = 'wk-idle-25m-30k'
    const nowMs = Date.now()
    await writeRealAgyTranscript({
      agyAppDataDir,
      conversationId: idleSmallWorkerId,
      lines: [
        {
          step_index: 12,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(nowMs - 25 * 60_000).toISOString(),
          model: 'gemini-4-neon-high',
          input_tokens: 5_000,
          cache_read_tokens: 25_000,
          output_tokens: 250,
        },
      ],
    })
    const idleWorkerEval = await evaluateWorkerProactiveSessionRotation({
      config: makeWatchConfig({ runner: 'agy' }),
      state: makeWatchState({ workerConversationId: idleSmallWorkerId, workerTurnCount: 2 }),
      currentConversationId: idleSmallWorkerId,
      env: { AGY_APP_DATA_DIR: agyAppDataDir },
      nowMs,
    })
    expect(idleWorkerEval.shouldRotate).toBe(true)
    expect(idleWorkerEval.reason).toBe('worker_cold_cache_idle_threshold')

    // Pre-populate watch state pointing to the 5-day-old zombie worker session + a pending dispatch
    sim.addCustomerMessage('请开始新一轮技术方案深化编写')
    sim.addAssistantMessage('已收到，正在安排后台专才起草。')
    await saveWatchState(
      workDir,
      makeWatchState({
        projectId: sim.project.id,
        conversationId: 'fd-live-1',
        frontdeskConversationId: 'fd-live-1',
        workerConversationId: zombieConvId,
        specialistConversations: { default: zombieConvId },
        lastHandledSeq: sim.project.lastEventSeq,
        workerTurnCount: 7,
        lastWorkerRunAt: fiveDaysAgoIso,
        lastWorkerStatus: 'ok',
      }),
    )

    const sandboxDir = getProjectSandboxDir(workDir, sim.project.id)
    await writeStudioDispatchAtomic(sandboxDir, {
      taskType: 'draft',
      summary: '根据最新容灾指标起草双活方案正文',
      requestedAt: new Date().toISOString(),
      source: 'frontdesk',
    })

    const workerCalls: Array<{ conversationId: string | null; promptText: string }> = []
    const logs: string[] = []
    let workerConvSeq = 0

    const daemon = new AgentWatchDaemon({
      config: makeWatchConfig({
        url: sim.baseUrl,
        workDir,
        agentId: 'exec-token-1',
        runner: 'agy',
      }),
      logToStdout: false,
      onLog: (line) => logs.push(line),
      runnerExecutor: async (req) => {
        if (req.lane === 'worker') {
          workerCalls.push({ conversationId: req.conversationId, promptText: req.promptText })
          const convId = req.conversationId ?? `wk-clean-${++workerConvSeq}`
          // Write a fresh small hot transcript for the new worker session
          await writeRealAgyTranscript({
            agyAppDataDir,
            conversationId: convId,
            lines: [
              {
                step_index: 1,
                source: 'MODEL',
                type: 'PLANNER_RESPONSE',
                status: 'DONE',
                created_at: new Date().toISOString(),
                model: 'gemini-4-neon-high',
                input_tokens: 5_000,
                cache_read_tokens: 35_000,
                output_tokens: 400,
              },
            ],
          })
          return { exitCode: 0, conversationId: convId, durationMs: 20, responseText: 'draft ok' }
        }
        return { exitCode: 0, conversationId: req.conversationId ?? 'fd-live-1', durationMs: 10 }
      },
    })
    cleanups.push(() => daemon.stop())

    // Wave 1: must NOT resume c3591cf1-5day-zombie; must start fresh clean worker seeded from handoff-context!
    await daemon.pollOnce({ waitForRuns: true })
    await daemon.waitForIdle()

    expect(workerCalls).toHaveLength(1)
    expect(workerCalls[0]!.conversationId).toBeNull()
    expect(workerCalls[0]!.promptText).toContain('## Cloud Handoff Memory (L2 Authoritative Context)')
    expect(workerCalls[0]!.promptText).toContain('双活架构')
    expect(workerCalls[0]!.promptText).toContain('proposal-v1.md')
    expect(workerCalls[0]!.promptText).toContain('RPO<=5 分钟')

    const stateAfterWave1 = await readWatchState(workDir, sim.project.id)
    expect(stateAfterWave1?.workerConversationId).toBe('wk-clean-1')
    expect(stateAfterWave1?.specialistConversations?.default).toBe('wk-clean-1')
    expect(stateAfterWave1?.archivedSessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          conversationId: zombieConvId,
          replacedByConversationId: 'wk-clean-1',
          lane: 'worker',
          trigger: 'proactive',
          reason: 'worker_context_tokens_threshold',
          lastContextTokens: 400_000,
        }),
      ]),
    )
    expect(
      logs.some(
        (l) =>
          l.includes('session_auto_handoff_completed') &&
          l.includes(`previousConversationId=${zombieConvId}`) &&
          l.includes('newConversationId=wk-clean-1'),
      ),
    ).toBe(true)

    // Wave 2 immediately after (< 1 min idle, 40k tokens) -> warm resume wk-clean-1 (cache preserved!)
    await writeStudioDispatchAtomic(sandboxDir, {
      taskType: 'revise',
      summary: '补充灾备演练时间表',
      requestedAt: new Date().toISOString(),
      source: 'frontdesk',
    })
    await daemon.pollOnce({ waitForRuns: true })
    await daemon.waitForIdle()

    expect(workerCalls).toHaveLength(2)
    expect(workerCalls[1]!.conversationId).toBe('wk-clean-1')
  })

  it('parses AR_WATCH_SESSION_MAX_CONTEXT_TOKENS, AR_WATCH_SESSION_COLD_CACHE_IDLE_MS, and AR_WATCH_SESSION_COLD_CACHE_MIN_TOKENS including 0 disable', async () => {
    // 1. Defaults
    const defaultsParsed = parseCliArgs(
      ['watch', '--url', 'http://127.0.0.1:4100', '--token', 'ar_brg_tok'],
      {},
    )
    expect(defaultsParsed.mode).toBe('watch')
    if (defaultsParsed.mode === 'watch') {
      const cfg = resolveSessionAutoHandoffConfig(defaultsParsed.config, {})
      expect(cfg.maxContextTokens).toBe(DEFAULT_SESSION_MAX_CONTEXT_TOKENS)
      expect(cfg.maxContextTokens).toBe(120_000)
      expect(cfg.coldCacheIdleMs).toBe(DEFAULT_SESSION_COLD_CACHE_IDLE_MS)
      expect(cfg.coldCacheIdleMs).toBe(20 * 60 * 1000)
      expect(cfg.coldCacheMinTokens).toBe(DEFAULT_SESSION_COLD_CACHE_MIN_TOKENS)
      expect(cfg.coldCacheMinTokens).toBe(60_000)
    }

    // 2. Custom overrides
    const customParsed = parseCliArgs(
      ['watch', '--url', 'http://127.0.0.1:4100', '--token', 'ar_brg_tok'],
      {
        AR_WATCH_SESSION_MAX_CONTEXT_TOKENS: '180000',
        AR_WATCH_SESSION_COLD_CACHE_IDLE_MS: '900000',
        AR_WATCH_SESSION_COLD_CACHE_MIN_TOKENS: '45000',
      },
    )
    expect(customParsed.mode).toBe('watch')
    if (customParsed.mode === 'watch') {
      const cfg = resolveSessionAutoHandoffConfig(customParsed.config, {})
      expect(cfg.maxContextTokens).toBe(180_000)
      expect(cfg.coldCacheIdleMs).toBe(900_000)
      expect(cfg.coldCacheMinTokens).toBe(45_000)
    }

    // 3. Explicit 0 disables both token & cold-cache idle rotation
    const disabledParsed = parseCliArgs(
      ['watch', '--url', 'http://127.0.0.1:4100', '--token', 'ar_brg_tok'],
      {
        AR_WATCH_SESSION_MAX_CONTEXT_TOKENS: '0',
        AR_WATCH_SESSION_COLD_CACHE_IDLE_MS: '0',
        AR_WATCH_SESSION_COLD_CACHE_MIN_TOKENS: '0',
      },
    )
    expect(disabledParsed.mode).toBe('watch')
    if (disabledParsed.mode === 'watch') {
      const cfg = resolveSessionAutoHandoffConfig(disabledParsed.config, {})
      expect(cfg.maxContextTokens).toBe(0)
      expect(cfg.coldCacheIdleMs).toBe(0)
      expect(cfg.coldCacheMinTokens).toBe(0)

      // Verify 0 actually disables rotation even for a 350k-token / 3-hour-idle session!
      const agyAppDataDir = await mkdtemp(path.join(os.tmpdir(), 'ar-agy-disable-zero-'))
      cleanups.push(() => rm(agyAppDataDir, { recursive: true, force: true }))
      const nowMs = Date.parse('2026-12-31T10:00:00.000Z')
      await writeRealAgyTranscript({
        agyAppDataDir,
        conversationId: 'conv-huge-disabled',
        lines: [
          {
            step_index: 99,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: new Date(nowMs - 3 * 60 * 60_000).toISOString(),
            input_tokens: 10_000,
            cache_read_tokens: 340_000,
            output_tokens: 500,
          },
        ],
      })
      const fdEval = await evaluateProactiveSessionRotation({
        config: { ...disabledParsed.config, runner: 'agy' },
        state: makeWatchState({
          conversationId: 'conv-huge-disabled',
          frontdeskConversationId: 'conv-huge-disabled',
        }),
        project: makeProject(),
        currentConversationId: 'conv-huge-disabled',
        newCustomerEvents: [],
        env: { AGY_APP_DATA_DIR: agyAppDataDir },
        nowMs,
      })
      expect(fdEval.shouldRotate).toBe(false)

      const wkEval = await evaluateWorkerProactiveSessionRotation({
        config: { ...disabledParsed.config, runner: 'agy' },
        state: makeWatchState({ workerConversationId: 'conv-huge-disabled' }),
        currentConversationId: 'conv-huge-disabled',
        env: { AGY_APP_DATA_DIR: agyAppDataDir },
        nowMs,
      })
      expect(wkEval.shouldRotate).toBe(false)
    }
  })

  it('proactively rotates a bloated Frontdesk agy session end-to-end on context_tokens_threshold and clears stale conversationId cleanly', async () => {
    const sim = await startSimTokenHandoffServer()
    cleanups.push(() => sim.close())
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-fd-token-e2e-'))
    const agyAppDataDir = await mkdtemp(path.join(os.tmpdir(), 'ar-agy-fd-e2e-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))
    cleanups.push(() => rm(agyAppDataDir, { recursive: true, force: true }))

    const prevAgyDir = process.env.AGY_APP_DATA_DIR
    process.env.AGY_APP_DATA_DIR = agyAppDataDir
    cleanups.push(async () => {
      if (prevAgyDir === undefined) delete process.env.AGY_APP_DATA_DIR
      else process.env.AGY_APP_DATA_DIR = prevAgyDir
    })

    const calls: Array<{ conversationId: string | null; promptText: string }> = []
    let convSeq = 0
    const daemon = new AgentWatchDaemon({
      config: makeWatchConfig({
        url: sim.baseUrl,
        workDir,
        agentId: 'exec-token-1',
        runner: 'agy',
        sessionMaxTurns: 100,
        sessionMaxTranscriptBytes: 64 * 1024 * 1024,
      }),
      logToStdout: false,
      runnerExecutor: async (req) => {
        calls.push({ conversationId: req.conversationId, promptText: req.promptText })
        const convId = req.conversationId ?? `fd-agy-${++convSeq}`
        sim.addAssistantMessage(`回复 ${convId}`)
        return { exitCode: 0, conversationId: convId, durationMs: 12, responseText: `回复 ${convId}` }
      },
    })
    cleanups.push(() => daemon.stop())

    // Turn 1: creates fd-agy-1
    sim.addCustomerMessage('第一轮：锁定预算上限 120.00 万元')
    await daemon.pollOnce({ waitForRuns: true })
    await daemon.waitForIdle()
    expect(calls[0]!.conversationId).toBeNull()

    // Simulate fd-agy-1 growing to 135k tokens (idle 1 min) -> must trigger context_tokens_threshold!
    await writeRealAgyTranscript({
      agyAppDataDir,
      conversationId: 'fd-agy-1',
      lines: [
        {
          step_index: 25,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(Date.now() - 60_000).toISOString(),
          model: 'gemini-4-helium-high',
          input_tokens: 7_000,
          cache_read_tokens: 128_000,
          output_tokens: 350,
        },
      ],
    })

    sim.addCustomerMessage('第二轮：继续梳理里程碑节点')
    await daemon.pollOnce({ waitForRuns: true })
    await daemon.waitForIdle()

    expect(calls).toHaveLength(2)
    expect(calls[1]!.conversationId).toBeNull()
    expect(calls[1]!.promptText).toContain('## Cloud Handoff Memory (L2 Authoritative Context)')
    expect(calls[1]!.promptText).toContain('120.00 万元')

    const state2 = await readWatchState(workDir, sim.project.id)
    expect(state2?.frontdeskConversationId).toBe('fd-agy-2')
    expect(state2?.conversationId).toBe('fd-agy-2')
    expect(state2?.activeSession?.conversationId).toBe('fd-agy-2')
    expect(state2?.activeSession?.turnCount).toBe(1)
    expect(state2?.activeSession?.updatedAt).toBeTruthy()
    expect(state2?.archivedSessions?.[0]).toMatchObject({
      conversationId: 'fd-agy-1',
      replacedByConversationId: 'fd-agy-2',
      lane: 'frontdesk',
      trigger: 'proactive',
      reason: 'context_tokens_threshold',
      lastContextTokens: 135_000,
    })
  })
})
