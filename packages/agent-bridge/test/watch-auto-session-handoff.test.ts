import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  HandoffContextResponse,
  Project,
  ProjectEvent,
  SpacesIndexResponse,
} from '@agentrouter-top/container-protocol'
import { parseCliArgs } from '../src/cli.ts'
import { getAgyTranscriptPath } from '../src/subagent-tree.ts'
import {
  AgentWatchDaemon,
  classifyReactiveSessionFailure,
  computeNextActiveSessionMetrics,
  mergeProjectWatchStates,
  readWatchState,
  resolveSessionAutoHandoffConfig,
  type ProjectWatchState,
  type WatchConfig,
} from '../src/watch.ts'

function makeWatchConfig(
  overrides: Partial<WatchConfig> & { url: string; workDir: string; agentId: string },
): WatchConfig {
  return {
    token: 'ar_brg_auto_handoff_test_token',
    runner: 'codex',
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

interface SimAutoHandoffServer {
  baseUrl: string
  project: Project
  events: ProjectEvent[]
  postedAgentEvents: Array<Record<string, unknown>>
  handoffUpdates: Array<{
    handoffSummary: string
    handoffSummarySeq: number
    bumpSessionEpoch?: boolean
    preferredExecutorId?: string
  }>
  setTrafficBytesIn: (bytes: number) => void
  addCustomerMessage: (body: string) => ProjectEvent
  addAssistantMessage: (body: string) => ProjectEvent
  close: () => Promise<void>
}

async function startSimAutoHandoffServer(options?: {
  kind?: 'main' | 'space' | 'chat'
  handoffContext404?: boolean
}): Promise<SimAutoHandoffServer> {
  const nowIso = new Date().toISOString()
  let seq = 0
  const events: ProjectEvent[] = []
  const postedAgentEvents: Array<Record<string, unknown>> = []
  const handoffUpdates: SimAutoHandoffServer['handoffUpdates'] = []

  const project: Project = {
    id: 'prj_auto_handoff_1',
    containerId: 'bid-delivery-v1',
    subject: 'cust_long_chat',
    title: '超长对话自动无感冷交接验证项目',
    kind: options?.kind ?? 'main',
    status: 'in_progress',
    workflowMode: 'direct',
    paymentStatus: 'waived',
    uploadUnlocked: true,
    studioStatus: null,
    usageSummary: {
      quotaStatus: 'normal',
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      billableTokens: 0,
      turnCount: 0,
      includedTokens: 0,
      bonusTokens: 0,
      effectiveIncludedTokens: 0,
      hardCapTokens: null,
      usagePercent: 0,
      warnAtPercent: 80,
      overageMode: null,
      overageTokens: 0,
      overageUnitTokens: 0,
      overageCreditsPerUnit: 0,
      overageUnitsBilled: 0,
      overageCreditsCharged: 0,
      unpaidOverageCredits: 0,
      flatRevisionFeeWaived: false,
      blocked: false,
      blockReason: null,
      warnedAt: null,
      overageStartedAt: null,
      blockedAt: null,
      updatedAt: nowIso,
      billingMode: 'outcome_hybrid',
      payerType: 'personal',
      payerAccountId: null,
      payerName: null,
      activeBillingSource: 'free_pilot',
      monthlyPassTokensTotal: null,
      monthlyPassTokensUsed: 0,
      monthlyPassPlanLabel: null,
      memberMonthlyTokenLimit: null,
      memberMonthlyTokensUsed: 0,
      monthlyTokensCharged: 0,
      subagentRunsCount: 0,
      trafficBytesIn: 0,
      trafficBytesOut: 0,
    },
    currentStageId: 'drafting',
    intakeData: { scope: 'Multi-week iterative technical consulting' },
    mountedVaultProfileId: null,
    claimedBy: null,
    leaseExpiresAt: null,
    preferredExecutorId: null,
    lastExecutorSeenAt: null,
    handoffSummary: null,
    handoffSummarySeq: 0,
    sessionEpoch: 1,
    activeHoldId: null,
    lastEventSeq: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
  }

  const userMemoryContent = '回复请用简明中文要点，金额保留两位小数，不要编造测试数据。'
  const userMemorySha = 'a'.repeat(64)
  const spacesIndex: SpacesIndexResponse = {
    schemaVersion: 1,
    readOnly: true,
    source: 'runtime_derived',
    ownerSubject: project.subject,
    forProjectId: project.id,
    version: 'idx_v1_main_spaces',
    generatedAt: nowIso,
    totalActiveSpaces: 1,
    truncated: false,
    spaces: [
      {
        projectId: 'prj_topic_erp',
        title: 'ERP 升级招标方案',
        status: 'in_progress',
        stageId: 'drafting',
        primaryDraft: { title: 'erp-plan.md', version: 'v1.2' },
        versionTag: 'v1.2',
        runningBackgroundCount: 0,
        unresolvedAnnotationCount: 0,
        updatedAt: nowIso,
        lines: ['**ERP 升级招标方案**', '当前已完成技术偏离表初稿'],
      },
    ],
  }

  const addCustomerMessage = (body: string): ProjectEvent => {
    seq += 1
    const evt: ProjectEvent = {
      seq,
      id: `evt_${seq}`,
      projectId: project.id,
      actor: { role: 'customer', id: project.subject, name: '老板' },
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
      actor: { role: 'agent', id: 'exec-auto-1', name: '主助手' },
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
        executorId: String(b.executorId ?? 'exec-auto-1'),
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
      project.claimedBy = String(b.agentId ?? 'exec-auto-1')
      project.preferredExecutorId = String(b.executorId ?? b.agentId ?? 'exec-auto-1')
      const ttl = Number(b.leaseTtlSeconds ?? 120)
      const leaseExpiresAt = new Date(Date.now() + ttl * 1000).toISOString()
      project.leaseExpiresAt = leaseExpiresAt
      return send(res, 200, { project, leaseTtlSeconds: ttl, leaseExpiresAt })
    }
    if (method === 'POST' && rest === '/heartbeat') {
      const b = await readBody(req)
      const ttl = Number(b.leaseTtlSeconds ?? 120)
      const leaseExpiresAt = new Date(Date.now() + ttl * 1000).toISOString()
      project.leaseExpiresAt = leaseExpiresAt
      return send(res, 200, { projectId: project.id, agentId: String(b.agentId ?? ''), leaseExpiresAt })
    }
    if (method === 'POST' && rest === '/release') {
      project.claimedBy = null
      project.leaseExpiresAt = null
      return send(res, 200, { project, releasedBy: 'exec-auto-1' })
    }
    if (method === 'POST' && rest === '/studio-status') {
      return send(res, 200, { project, studioStatus: { state: 'idle' } })
    }
    if (method === 'GET' && rest === '/spaces') {
      return send(res, 200, {
        projectId: project.id,
        ownerSubject: project.subject,
        sharedStudio: [],
        sharedCustomer: [
          {
            id: 'fil_pref_1',
            scope: 'shared_customer',
            ownerSubject: project.subject,
            path: '偏好与规范.md',
            filename: '偏好与规范.md',
            mimeType: 'text/markdown; charset=utf-8',
            sizeBytes: Buffer.byteLength(userMemoryContent, 'utf8'),
            sha256: userMemorySha,
            uploadedBy: 'customer',
            tags: [],
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ],
        projectFiles: [
          {
            id: 'fil_ledger_1',
            projectId: project.id,
            subject: project.subject,
            area: 'deliverables',
            path: 'v1/facts-ledger.md',
            filename: 'facts-ledger.md',
            mimeType: 'text/markdown; charset=utf-8',
            bytes: 1024,
            sha256: 'b'.repeat(64),
            version: 'v1.0',
            uploadedBy: 'agent',
            createdAt: nowIso,
          },
        ],
      })
    }
    if (method === 'GET' && rest === '/spaces-index') {
      return send(res, 200, spacesIndex)
    }
    if (method === 'GET' && rest.startsWith('/spaces/files/') && rest.endsWith('/text')) {
      return send(res, 200, {
        fileId: 'fil_pref_1',
        scope: 'shared_customer',
        readOnly: true,
        area: null,
        path: '偏好与规范.md',
        filename: '偏好与规范.md',
        mimeType: 'text/markdown; charset=utf-8',
        bytes: Buffer.byteLength(userMemoryContent, 'utf8'),
        sha256: userMemorySha,
        totalLines: 1,
        startLine: 1,
        endLine: 1,
        truncated: false,
        content: userMemoryContent,
      })
    }
    if (method === 'GET' && rest === '/events') {
      const afterSeq = Number(url.searchParams.get('afterSeq') ?? '0')
      const filtered = events.filter((e) => e.seq > afterSeq)
      return send(res, 200, {
        projectId: project.id,
        events: filtered,
        lastSeq: project.lastEventSeq,
        hasMore: false,
      })
    }
    if (method === 'POST' && rest === '/events') {
      const b = await readBody(req)
      postedAgentEvents.push(b)
      const payload = b.payload as ProjectEvent['payload']
      seq += 1
      const evt: ProjectEvent = {
        seq,
        id: `evt_${seq}`,
        projectId: project.id,
        actor: { role: 'agent', id: String(req.headers['x-agent-id'] ?? 'exec-auto-1') },
        createdAt: new Date().toISOString(),
        payload,
      }
      events.push(evt)
      project.lastEventSeq = seq
      return send(res, 201, { event: evt, deduplicated: false })
    }
    if (method === 'GET' && rest === '/handoff-context') {
      if (options?.handoffContext404) {
        return send(res, 404, { error: { code: 'not_found', message: 'handoff context unsupported' } })
      }
      const ctx: HandoffContextResponse = {
        projectId: project.id,
        sessionEpoch: project.sessionEpoch ?? 1,
        preferredExecutorId: project.preferredExecutorId ?? null,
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
            fileId: 'fil_ledger_1',
            area: 'deliverables',
            path: 'v1/facts-ledger.md',
            filename: 'facts-ledger.md',
            bytes: 1024,
            version: 'v1.0',
          },
        ],
        unresolvedAnnotations: [
          {
            id: 'ann_1',
            targetId: 'fil_ledger_1',
            presetLabel: '核对SLA',
            status: 'open',
            comment: '确认可用性指标为 99.95%',
            sectionTitle: '服务等级协议',
            quote: '高可用保障',
          },
        ],
        userMemory: {
          fileId: 'fil_pref_1',
          path: '偏好与规范.md',
          content: userMemoryContent,
          sha256: userMemorySha,
          bytes: Buffer.byteLength(userMemoryContent, 'utf8'),
          truncated: false,
          updatedAt: nowIso,
          readOnly: true,
        },
      }
      return send(res, 200, ctx)
    }
    if (method === 'POST' && rest === '/handoff-summary') {
      const b = await readBody(req)
      const summary = String(b.handoffSummary ?? '')
      const summarySeq = Number(b.handoffSummarySeq ?? 0)
      const bumpSessionEpoch = Boolean(b.bumpSessionEpoch)
      handoffUpdates.push({
        handoffSummary: summary,
        handoffSummarySeq: summarySeq,
        bumpSessionEpoch,
        preferredExecutorId:
          typeof b.preferredExecutorId === 'string' ? b.preferredExecutorId : undefined,
      })
      if (bumpSessionEpoch) {
        project.sessionEpoch = (project.sessionEpoch ?? 1) + 1
      }
      if (summarySeq >= (project.handoffSummarySeq ?? 0)) {
        project.handoffSummary = summary
        project.handoffSummarySeq = summarySeq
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
        appliedSteps: 1,
        deltaBillableTokens: 100,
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
    postedAgentEvents,
    handoffUpdates,
    setTrafficBytesIn: (bytes: number) => {
      if (project.usageSummary) {
        project.usageSummary.trafficBytesIn = bytes
      }
    },
    addCustomerMessage,
    addAssistantMessage,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('Watch Auto Session Cold Handoff (L1 -> L2 Proactive Rotation & Reactive Resume Fallback)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn().catch(() => {})
    }
  })

  it('resumes warmly below watermarks, then proactively rotates on turn-count threshold with full L2 memory + recent dialogue + Route C context and archives old sessionId -> newSessionId', async () => {
    const sim = await startSimAutoHandoffServer({ kind: 'main' })
    cleanups.push(() => sim.close())
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-auto-handoff-proactive-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const calls: Array<{ conversationId: string | null; promptText: string }> = []
    const logs: string[] = []
    let nextSessionCounter = 0

    const daemon = new AgentWatchDaemon({
      config: makeWatchConfig({
        url: sim.baseUrl,
        workDir,
        agentId: 'exec-auto-1',
        sessionMaxTurns: 2,
        sessionMaxBytesIn: 10 * 1024 * 1024,
        sessionMaxTranscriptBytes: 16 * 1024 * 1024,
        sessionMaxTurnInputBytes: 512 * 1024,
      }),
      logToStdout: false,
      onLog: (line) => logs.push(line),
      runnerExecutor: async (req) => {
        calls.push({ conversationId: req.conversationId, promptText: req.promptText })
        const convId = req.conversationId ?? `conv-sess-${++nextSessionCounter}`
        const latestCustomer = [...req.newCustomerEvents]
          .reverse()
          .find((e) => e.actor.role === 'customer' && e.payload.kind === 'text')
        const userText =
          latestCustomer && latestCustomer.payload.kind === 'text' ? latestCustomer.payload.body : ''
        const reply = `已处理请求（${convId}）：${userText}`
        sim.addAssistantMessage(reply)
        return {
          exitCode: 0,
          conversationId: convId,
          durationMs: 12,
          responseText: reply,
        }
      },
    })
    cleanups.push(() => daemon.stop())

    // Turn 1: fresh session conv-sess-1
    sim.addCustomerMessage('第一轮：请锁定核心报价基准为 48.50 万元')
    await daemon.pollOnce({ waitForRuns: true })
    await daemon.waitForIdle()

    expect(calls).toHaveLength(1)
    expect(calls[0]!.conversationId).toBeNull()
    const state1 = await readWatchState(workDir, sim.project.id)
    expect(state1?.frontdeskConversationId).toBe('conv-sess-1')
    expect(state1?.activeSession?.conversationId).toBe('conv-sess-1')
    expect(state1?.activeSession?.turnCount).toBe(1)
    expect(state1?.archivedSessions ?? []).toHaveLength(0)

    // Turn 2: BELOW watermark (turnCount=1 < 2) -> normal warm --resume on conv-sess-1!
    sim.addCustomerMessage('第二轮：再补充运维驻场 12 个月条款')
    await daemon.pollOnce({ waitForRuns: true })
    await daemon.waitForIdle()

    expect(calls).toHaveLength(2)
    expect(calls[1]!.conversationId).toBe('conv-sess-1')
    expect(calls[1]!.promptText).not.toContain('## Cloud Handoff Memory')
    expect(calls[1]!.promptText).not.toContain('## Active Spaces Index')
    const state2 = await readWatchState(workDir, sim.project.id)
    expect(state2?.activeSession?.turnCount).toBe(2)
    expect(state2?.archivedSessions ?? []).toHaveLength(0)

    // Turn 3: AT watermark (sessionTurnCount=2 >= 2) -> proactive L1 -> L2 seamless auto rotation!
    sim.addCustomerMessage('第三轮：基于前面锁定的报价和驻场条款，给我列执行清单')
    await daemon.pollOnce({ waitForRuns: true })
    await daemon.waitForIdle()

    expect(calls).toHaveLength(3)
    // Underlying CLI started a fresh session (conversationId: null) instead of resuming conv-sess-1
    expect(calls[2]!.conversationId).toBeNull()
    // Fresh session prompt carries L2 Handoff Memory + verbatim recent dialogue + Route C memory + current turn!
    const rotatedPrompt = calls[2]!.promptText
    expect(rotatedPrompt).toContain('## Cloud Handoff Memory (L2 Authoritative Context)')
    expect(rotatedPrompt).toContain('48.50 万元')
    expect(rotatedPrompt).toContain('运维驻场 12 个月')
    expect(rotatedPrompt).toContain('facts-ledger.md')
    expect(rotatedPrompt).toContain('99.95%')
    expect(rotatedPrompt).toContain('偏好与规范.md')
    expect(rotatedPrompt).toContain('ERP 升级招标方案')
    expect(rotatedPrompt).toContain('给我列执行清单')

    // Foreground customer received normal assistant reply with ZERO refusal / error text
    const agentTextReplies = sim.events.filter(
      (e) => e.actor.role === 'agent' && e.payload.kind === 'text',
    )
    expect(agentTextReplies).toHaveLength(3)
    expect(
      agentTextReplies[2]!.payload.kind === 'text' ? agentTextReplies[2]!.payload.body : '',
    ).toContain('conv-sess-2')

    // State updated to conv-sess-2, activeSession reset to turnCount=1, old session archived cleanly
    const state3 = await readWatchState(workDir, sim.project.id)
    expect(state3?.frontdeskConversationId).toBe('conv-sess-2')
    expect(state3?.activeSession?.conversationId).toBe('conv-sess-2')
    expect(state3?.activeSession?.turnCount).toBe(1)
    expect(state3?.archivedSessions).toHaveLength(1)
    expect(state3?.archivedSessions?.[0]).toMatchObject({
      conversationId: 'conv-sess-1',
      replacedByConversationId: 'conv-sess-2',
      lane: 'frontdesk',
      trigger: 'proactive',
      reason: 'session_turn_count_threshold',
      sessionTurnCount: 2,
    })

    // L2 handoff summary was persisted with bumpSessionEpoch=true
    expect(sim.handoffUpdates.some((u) => u.bumpSessionEpoch === true)).toBe(true)

    // Structured runtime logs & non-intrusive project event recorded oldSessionId -> newSessionId
    expect(
      logs.some(
        (l) =>
          l.includes('session_auto_handoff_triggered') &&
          l.includes('previousConversationId=conv-sess-1') &&
          l.includes('reason=session_turn_count_threshold'),
      ),
    ).toBe(true)
    expect(
      logs.some(
        (l) =>
          l.includes('session_auto_handoff_completed') &&
          l.includes('previousConversationId=conv-sess-1') &&
          l.includes('newConversationId=conv-sess-2'),
      ),
    ).toBe(true)
    const rotationEvent = sim.postedAgentEvents.find((ev) => {
      const p = ev.payload as Record<string, unknown> | undefined
      const meta = p?.meta as Record<string, unknown> | undefined
      return p?.kind === 'coordinator_receipt' && meta?.kind === 'session_auto_handoff'
    })
    expect(rotationEvent).toBeDefined()
    expect((rotationEvent!.payload as { meta: Record<string, unknown> }).meta).toMatchObject({
      kind: 'session_auto_handoff',
      trigger: 'proactive',
      reason: 'session_turn_count_threshold',
      previousConversationId: 'conv-sess-1',
      newConversationId: 'conv-sess-2',
    })

    // Turn 4: resumes conv-sess-2 warmly (does NOT rotate again since activeSession.turnCount=1 < 2!)
    sim.addCustomerMessage('第四轮：继续细化第一条清单项')
    await daemon.pollOnce({ waitForRuns: true })
    await daemon.waitForIdle()

    expect(calls).toHaveLength(4)
    expect(calls[3]!.conversationId).toBe('conv-sess-2')
    const state4 = await readWatchState(workDir, sim.project.id)
    expect(state4?.activeSession?.conversationId).toBe('conv-sess-2')
    expect(state4?.activeSession?.turnCount).toBe(2)
    expect(state4?.archivedSessions).toHaveLength(1)
  })

  it('proactively rotates when on-disk agy transcript.jsonl or project trafficBytesIn crosses configured thresholds (even when /handoff-context returns 404)', async () => {
    const sim = await startSimAutoHandoffServer({ kind: 'space', handoffContext404: true })
    cleanups.push(() => sim.close())
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-auto-handoff-bytes-'))
    const agyAppDataDir = await mkdtemp(path.join(os.tmpdir(), 'ar-agy-appdata-'))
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
        agentId: 'exec-agy-1',
        runner: 'agy',
        sessionMaxTurns: 100,
        sessionMaxBytesIn: 50_000,
        sessionMaxTranscriptBytes: 4_096,
        sessionMaxTurnInputBytes: 512 * 1024,
      }),
      logToStdout: false,
      runnerExecutor: async (req) => {
        calls.push({ conversationId: req.conversationId, promptText: req.promptText })
        const convId = req.conversationId ?? `agy-conv-${++convSeq}`
        sim.addAssistantMessage(`回复 ${convId}`)
        return { exitCode: 0, conversationId: convId, durationMs: 10, responseText: `回复 ${convId}` }
      },
    })
    cleanups.push(() => daemon.stop())

    // Turn 1: creates agy-conv-1
    sim.addCustomerMessage('记住暗号：蓝鲸-2026')
    await daemon.pollOnce({ waitForRuns: true })
    await daemon.waitForIdle()
    expect(calls[0]!.conversationId).toBeNull()

    // Simulate bloated on-disk agy transcript.jsonl (> 4096 bytes) for agy-conv-1
    const transcriptPath = getAgyTranscriptPath('agy-conv-1', { AGY_APP_DATA_DIR: agyAppDataDir })
    await mkdir(path.dirname(transcriptPath), { recursive: true })
    await writeFile(transcriptPath, `${JSON.stringify({ step_index: 0, pad: 'x'.repeat(5_000) })}\n`, 'utf8')

    // Turn 2: proactively rotates due to transcript_bytes_threshold AND preserves transcriptCursors['agy-conv-1']!
    sim.addCustomerMessage('我刚才说的暗号是什么？')
    await daemon.pollOnce({ waitForRuns: true })
    await daemon.waitForIdle()

    expect(calls).toHaveLength(2)
    expect(calls[1]!.conversationId).toBeNull()
    // Even with /handoff-context returning 404, Watch synthesized recent dialogue from project events!
    expect(calls[1]!.promptText).toContain('## Cloud Handoff Memory (L2 Authoritative Context)')
    expect(calls[1]!.promptText).toContain('蓝鲸-2026')

    const state2 = await readWatchState(workDir, sim.project.id)
    expect(state2?.frontdeskConversationId).toBe('agy-conv-2')
    expect(state2?.transcriptCursors).toHaveProperty('agy-conv-1')
    expect(state2?.transcriptCursors).toHaveProperty('agy-conv-2')
    expect(state2?.archivedSessions?.[0]).toMatchObject({
      conversationId: 'agy-conv-1',
      replacedByConversationId: 'agy-conv-2',
      reason: 'transcript_bytes_threshold',
    })

    // Turn 3: simulate project trafficBytesIn crossing 50_000 bytes -> rotates agy-conv-2 -> agy-conv-3!
    sim.setTrafficBytesIn(60_000)
    sim.addCustomerMessage('再核对一遍大流量场景')
    await daemon.pollOnce({ waitForRuns: true })
    await daemon.waitForIdle()

    expect(calls).toHaveLength(3)
    expect(calls[2]!.conversationId).toBeNull()
    const state3 = await readWatchState(workDir, sim.project.id)
    expect(state3?.frontdeskConversationId).toBe('agy-conv-3')
    expect(state3?.archivedSessions?.[1]).toMatchObject({
      conversationId: 'agy-conv-2',
      replacedByConversationId: 'agy-conv-3',
      reason: 'session_bytes_in_threshold',
    })
  })

  it('recovers seamlessly via single-shot reactive cold handoff when --resume stalls/times out, and never loops infinitely if the fresh retry also fails', async () => {
    const sim = await startSimAutoHandoffServer({ kind: 'space' })
    cleanups.push(() => sim.close())
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-auto-handoff-reactive-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const calls: Array<{ conversationId: string | null; promptText: string }> = []
    const logs: string[] = []
    let mode: 'normal' | 'stall_on_resume' | 'always_fail_after_overflow' = 'normal'

    const daemon = new AgentWatchDaemon({
      config: makeWatchConfig({
        url: sim.baseUrl,
        workDir,
        agentId: 'exec-reactive-1',
        sessionMaxTurns: 100,
      }),
      baseRetryMs: 1,
      logToStdout: false,
      onLog: (line) => logs.push(line),
      runnerExecutor: async (req) => {
        calls.push({ conversationId: req.conversationId, promptText: req.promptText })
        if (mode === 'stall_on_resume' && req.conversationId === 'conv-stuck-1') {
          return {
            exitCode: 124,
            conversationId: 'conv-stuck-1',
            durationMs: 300_000,
            timedOut: true,
            errorMessage: 'Frontdesk stalled with zero output for 300000ms',
          }
        }
        if (mode === 'always_fail_after_overflow') {
          if (req.conversationId) {
            return {
              exitCode: 1,
              conversationId: req.conversationId,
              durationMs: 40,
              errorMessage: 'context_length_exceeded: input exceeds maximum context window',
            }
          }
          return {
            exitCode: 1,
            conversationId: null,
            durationMs: 30,
            errorMessage: 'upstream backend unavailable',
          }
        }
        const nextId =
          req.conversationId ?? (calls.length === 1 ? 'conv-stuck-1' : 'conv-recovered-2')
        sim.addAssistantMessage(`正常回复（${nextId}）`)
        return {
          exitCode: 0,
          conversationId: nextId,
          durationMs: 15,
          responseText: `正常回复（${nextId}）`,
        }
      },
    })
    cleanups.push(() => daemon.stop())

    // Turn 1: establishes conv-stuck-1
    sim.addCustomerMessage('第一轮：记住合同编号 HT-8899')
    await daemon.pollOnce({ waitForRuns: true })
    await daemon.waitForIdle()
    expect((await readWatchState(workDir, sim.project.id))?.frontdeskConversationId).toBe(
      'conv-stuck-1',
    )

    // Turn 2: resuming conv-stuck-1 stalls (300s timeout) -> Watch transparently retries ONCE on a fresh L2-seeded session!
    mode = 'stall_on_resume'
    sim.addCustomerMessage('第二轮：继续检查 HT-8899 的付款节点')
    await daemon.pollOnce({ waitForRuns: true })
    await daemon.waitForIdle()

    expect(calls).toHaveLength(3) // Turn 1 + Turn 2 stalled resume + Turn 2 fresh reactive retry
    expect(calls[1]!.conversationId).toBe('conv-stuck-1')
    expect(calls[2]!.conversationId).toBeNull()
    expect(calls[2]!.promptText).toContain('## Cloud Handoff Memory (L2 Authoritative Context)')
    expect(calls[2]!.promptText).toContain('HT-8899')

    const stateAfterRecover = await readWatchState(workDir, sim.project.id)
    expect(stateAfterRecover?.frontdeskConversationId).toBe('conv-recovered-2')
    expect(stateAfterRecover?.lastRunStatus).toBe('ok')
    expect(stateAfterRecover?.archivedSessions?.[0]).toMatchObject({
      conversationId: 'conv-stuck-1',
      replacedByConversationId: 'conv-recovered-2',
      trigger: 'reactive',
      reason: 'resume_timeout',
    })

    // Turn 3: conv-recovered-2 hits context overflow AND fresh retry ALSO fails -> exact 1 retry (no infinite loop) & broken session cleared!
    mode = 'always_fail_after_overflow'
    sim.addCustomerMessage('第三轮：触发溢出的超长任务')
    await daemon.pollOnce({ waitForRuns: true })
    await daemon.waitForIdle()

    expect(calls).toHaveLength(5) // +2 calls (failed resume + exactly 1 failed fresh retry)
    expect(calls[3]!.conversationId).toBe('conv-recovered-2')
    expect(calls[4]!.conversationId).toBeNull()
    expect(logs.some((l) => l.includes('session_auto_handoff_retry_failed'))).toBe(true)

    const stateAfterDoubleFail = await readWatchState(workDir, sim.project.id)
    expect(stateAfterDoubleFail?.lastRunStatus).toBe('error')
    expect(stateAfterDoubleFail?.lastError).toContain('upstream backend unavailable')
    // Must NEVER revert back to the broken conv-recovered-2!
    expect(stateAfterDoubleFail?.frontdeskConversationId).toBeNull()
  })

  it('classifies reactive failures conservatively and honors AR_WATCH_SESSION_* environment overrides', () => {
    expect(
      classifyReactiveSessionFailure({
        exitCode: 124,
        conversationId: 'c1',
        durationMs: 300_000,
        timedOut: true,
        errorMessage: 'Frontdesk stalled',
      }),
    ).toBe('resume_timeout')
    expect(
      classifyReactiveSessionFailure({
        exitCode: 1,
        conversationId: 'c1',
        durationMs: 100,
        errorMessage: 'API error 413: prompt is too long for context window',
      }),
    ).toBe('resume_context_overflow')
    expect(
      classifyReactiveSessionFailure({
        exitCode: 1,
        conversationId: 'c1',
        durationMs: 100,
        stderrSummary: 'Failed to resume conversation: conversation not found',
      }),
    ).toBe('resume_session_failed')

    // Must NOT rotate on 429 rate-limit, spawn/auth error, or generic transient errors
    expect(
      classifyReactiveSessionFailure({
        exitCode: 1,
        conversationId: 'c1',
        durationMs: 50,
        errorMessage: 'HTTP 429 Too Many Requests: rate limit exceeded',
      }),
    ).toBeNull()
    expect(
      classifyReactiveSessionFailure({
        exitCode: 1,
        conversationId: 'c1',
        durationMs: 50,
        errorMessage: 'Failed to spawn runner "agy": ENOENT',
      }),
    ).toBeNull()
    expect(
      classifyReactiveSessionFailure({
        exitCode: 1,
        conversationId: 'c1',
        durationMs: 50,
        errorMessage: 'boom',
      }),
    ).toBeNull()

    const parsed = parseCliArgs(
      ['watch', '--url', 'http://127.0.0.1:4100', '--token', 'ar_brg_tok'],
      {
        AR_WATCH_AUTO_HANDOFF: 'true',
        AR_WATCH_SESSION_MAX_TURNS: '25',
        AR_WATCH_SESSION_MAX_BYTES_IN: '1048576',
        AR_WATCH_SESSION_MAX_TRANSCRIPT_BYTES: '8388608',
        AR_WATCH_SESSION_MAX_TURN_INPUT_BYTES: '0',
      },
    )
    expect(parsed.mode).toBe('watch')
    if (parsed.mode === 'watch') {
      expect(resolveSessionAutoHandoffConfig(parsed.config, {})).toEqual({
        enabled: true,
        maxTurns: 25,
        maxBytesIn: 1_048_576,
        maxTranscriptBytes: 8_388_608,
        maxTurnInputBytes: 0,
        maxContextTokens: 120_000,
        coldCacheIdleMs: 1_200_000,
        coldCacheMinTokens: 60_000,
      })
    }
  })

  it('enforces /clear boundary on auto-rotation, prevents archived session resurrection on stale state merge, and preserves legacy pre-upgrade session metrics', async () => {
    // 1. Tombstone guard: stale concurrent state snapshot must NEVER resurrect archived frontdesk or worker sessions
    const baseState: ProjectWatchState = {
      version: 1,
      projectId: 'prj_merge_1',
      runner: 'agy',
      conversationId: 'conv-new-2',
      frontdeskConversationId: 'conv-new-2',
      workerConversationId: null,
      specialistConversations: {},
      lastHandledSeq: 10,
      initialized: true,
      lastRunAt: '2026-12-30T10:05:00.000Z',
      lastRunStatus: 'ok',
      lastError: null,
      turnCount: 41,
      workerTurnCount: 3,
      lastWorkerRunAt: '2026-12-30T10:04:00.000Z',
      lastWorkerStatus: 'error',
      lastWorkerError: 'timeout',
      transcriptCursors: { 'conv-old-1': 50, 'conv-new-2': 2 },
      activeSession: {
        conversationId: 'conv-new-2',
        startedAt: '2026-12-30T10:05:00.000Z',
        turnCount: 1,
        promptBytesIn: 2048,
        trafficBaselineBytesIn: 5000,
      },
      archivedSessions: [
        {
          conversationId: 'conv-old-1',
          replacedByConversationId: 'conv-new-2',
          lane: 'frontdesk',
          trigger: 'proactive',
          reason: 'session_turn_count_threshold',
          rotatedAt: '2026-12-30T10:04:50.000Z',
          sessionTurnCount: 40,
          sessionBytesIn: 10000,
          transcriptBytes: 0,
        },
        {
          conversationId: 'wk-old-1',
          replacedByConversationId: null,
          lane: 'worker',
          trigger: 'reactive',
          reason: 'resume_timeout',
          rotatedAt: '2026-12-30T10:04:00.000Z',
          sessionTurnCount: 3,
          sessionBytesIn: 0,
          transcriptBytes: 0,
        },
      ],
    }
    const staleConcurrentWrite: ProjectWatchState = {
      ...baseState,
      conversationId: 'conv-old-1',
      frontdeskConversationId: 'conv-old-1',
      workerConversationId: 'wk-old-1',
      specialistConversations: { default: 'wk-old-1', drafter: 'wk-old-1', qa: 'wk-live-qa' },
      activeSession: {
        conversationId: 'conv-old-1',
        startedAt: '2026-12-30T09:00:00.000Z',
        turnCount: 40,
        promptBytesIn: 99999,
        trafficBaselineBytesIn: 0,
      },
      archivedSessions: undefined,
      lastRunAt: '2026-12-30T10:06:00.000Z',
    }
    const merged = mergeProjectWatchStates(baseState, staleConcurrentWrite)
    expect(merged.conversationId).toBe('conv-new-2')
    expect(merged.frontdeskConversationId).toBe('conv-new-2')
    expect(merged.workerConversationId).toBeNull()
    expect(merged.specialistConversations).toEqual({ qa: 'wk-live-qa' })
    expect(merged.activeSession).toBeNull()
    expect(merged.transcriptCursors['conv-old-1']).toBe(50)

    // 2. Legacy pre-upgrade session metrics inheritance (39 turns -> 40 turns, baseline=0, NOT reset to 1)
    const inherited = computeNextActiveSessionMetrics({
      existing: undefined,
      previousConversationId: 'conv-legacy-39',
      priorProjectTurnCount: 39,
      nextConversationId: 'conv-legacy-39',
      turnPromptAndResponseBytes: 4096,
      projectTrafficBytesIn: 1_500_000,
      wasReset: false,
      nowIso: '2026-12-30T10:10:00.000Z',
    })
    expect(inherited).toEqual({
      conversationId: 'conv-legacy-39',
      startedAt: '2026-12-30T10:10:00.000Z',
      updatedAt: '2026-12-30T10:10:00.000Z',
      turnCount: 40,
      promptBytesIn: 4096,
      trafficBaselineBytesIn: 0,
    })

    // 3. `/clear` boundary: pre-clear history must NEVER be resurrected into L2 on subsequent auto-rotation
    const sim = await startSimAutoHandoffServer({ kind: 'space' })
    cleanups.push(() => sim.close())
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-auto-handoff-clear-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const prompts: string[] = []
    let convIdx = 0
    const daemon = new AgentWatchDaemon({
      config: makeWatchConfig({
        url: sim.baseUrl,
        workDir,
        agentId: 'exec-clear-1',
        sessionMaxTurns: 1,
      }),
      logToStdout: false,
      runnerExecutor: async (req) => {
        prompts.push(req.promptText)
        const cid = req.conversationId ?? `conv-clr-${++convIdx}`
        sim.addAssistantMessage(`ok:${cid}`)
        return { exitCode: 0, conversationId: cid, durationMs: 10, responseText: `ok:${cid}` }
      },
    })
    cleanups.push(() => daemon.stop())

    sim.addCustomerMessage('PRE_CLEAR_FORBIDDEN_TOKEN_999')
    await daemon.pollOnce({ waitForRuns: true })
    await daemon.waitForIdle()

    // Customer runs /clear
    sim.addCustomerMessage('/clear')
    await daemon.pollOnce({ waitForRuns: true })
    await daemon.waitForIdle()

    // Turn after /clear (starts fresh session)
    sim.addCustomerMessage('POST_CLEAR_TOPIC_ALPHA')
    await daemon.pollOnce({ waitForRuns: true })
    await daemon.waitForIdle()

    // Next turn triggers proactive rotation (sessionMaxTurns=1) -> must carry POST_CLEAR_TOPIC_ALPHA, NOT PRE_CLEAR_FORBIDDEN_TOKEN_999!
    sim.addCustomerMessage('POST_CLEAR_FOLLOWUP_BETA')
    await daemon.pollOnce({ waitForRuns: true })
    await daemon.waitForIdle()

    const rotatedPrompt = prompts[prompts.length - 1]!
    expect(rotatedPrompt).toContain('POST_CLEAR_TOPIC_ALPHA')
    expect(rotatedPrompt).toContain('POST_CLEAR_FOLLOWUP_BETA')
    expect(rotatedPrompt).not.toContain('PRE_CLEAR_FORBIDDEN_TOKEN_999')
  })
})
