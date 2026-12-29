import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  HandoffContextResponse,
  Project,
  ProjectEvent,
  ReportProjectUsageRequest,
} from '@agentrouter-top/container-protocol'
import { AgentBridgeClient } from '../src/client.ts'
import { AgentWatchDaemon, type WatchConfig } from '../src/watch.ts'

function makeWatchConfig(overrides: Partial<WatchConfig> & { url: string; workDir: string; agentId: string }): WatchConfig {
  return {
    token: 'ar_brg_handoff_test_token',
    runner: 'codex',
    mode: 'dual',
    workspaceMode: 'cloud_mcp',
    pollIntervalMs: 250,
    leaseTtlSeconds: 120,
    once: false,
    maxConcurrentRuns: 2,
    runTimeoutMs: 15_000,
    agySkipPermissions: true,
    agyNoServer: false,
    useSse: false,
    smartStartupSeed: true,
    ...overrides,
  }
}

interface SimProjectServer {
  baseUrl: string
  project: Project
  events: ProjectEvent[]
  handoffUpdates: Array<{ handoffSummary: string; handoffSummarySeq: number; preferredExecutorId?: string }>
  executorHeartbeats: Array<{ executorId: string; status: string; activeRuns: number; maxConcurrent: number }>
  usageWatermarks: Map<string, number>
  totalBillableTokens: number
  claimResponses: Array<'grace' | 'ok'>
  handoffLegacy404: boolean
  addCustomerMessage: (body: string) => ProjectEvent
  addAssistantMessage: (agentId: string, body: string) => ProjectEvent
  close: () => Promise<void>
}

async function startSimulatedHandoffServer(options?: {
  handoffLegacy404?: boolean
}): Promise<SimProjectServer> {
  const nowIso = new Date().toISOString()
  let seq = 0
  const events: ProjectEvent[] = []
  const handoffUpdates: SimProjectServer['handoffUpdates'] = []
  const executorHeartbeats: SimProjectServer['executorHeartbeats'] = []
  const usageWatermarks = new Map<string, number>()
  const seenUsageIdem = new Set<string>()
  const claimResponses: Array<'grace' | 'ok'> = []

  const project: Project = {
    id: 'prj_handoff_sim',
    containerId: 'bid-delivery-v1',
    subject: 'cust_sim_1',
    title: 'Multi-Machine Cold Handoff Tender',
    kind: 'space',
    status: 'open',
    workflowMode: 'direct',
    paymentStatus: 'waived',
    uploadUnlocked: true,
    studioStatus: null,
    usageSummary: null,
    currentStageId: 'drafting',
    intakeData: { scope: 'Smart city 50-page tender' },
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

  const state = {
    totalBillableTokens: 0,
    handoffLegacy404: Boolean(options?.handoffLegacy404),
  }

  const addCustomerMessage = (body: string): ProjectEvent => {
    seq += 1
    const evt: ProjectEvent = {
      seq,
      id: `evt_${seq}`,
      projectId: project.id,
      actor: { role: 'customer', id: project.subject, name: 'Customer' },
      createdAt: new Date().toISOString(),
      payload: { kind: 'text', body, format: 'plain', attachments: [] },
    }
    events.push(evt)
    project.lastEventSeq = seq
    return evt
  }

  const addAssistantMessage = (agentId: string, body: string): ProjectEvent => {
    seq += 1
    const evt: ProjectEvent = {
      seq,
      id: `evt_${seq}`,
      projectId: project.id,
      actor: { role: 'agent', id: agentId, name: 'Coordinator' },
      createdAt: new Date().toISOString(),
      payload: { kind: 'text', body, format: 'plain', attachments: [] },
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

    if (method === 'GET' && pathname === '/api/bridge/v1/agent-profile') {
      return send(res, 404, { error: { code: 'not_found', message: 'no profile' } })
    }
    if (method === 'GET' && pathname === '/api/bridge/v1/catalog') {
      return send(res, 404, { error: { code: 'not_found', message: 'no catalog' } })
    }
    if (method === 'POST' && pathname === '/api/bridge/v1/executors/heartbeat') {
      if (state.handoffLegacy404) {
        return send(res, 404, { error: { code: 'not_found', message: 'legacy server' } })
      }
      const b = await readBody(req)
      executorHeartbeats.push({
        executorId: String(b.executorId ?? ''),
        status: String(b.status ?? 'online'),
        activeRuns: Number(b.activeRuns ?? 0),
        maxConcurrent: Number(b.maxConcurrent ?? 3),
      })
      return send(res, 200, {
        executorId: String(b.executorId ?? ''),
        status: String(b.status ?? 'online'),
        activeRuns: Number(b.activeRuns ?? 0),
        maxConcurrent: Number(b.maxConcurrent ?? 3),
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
      const nextDirective = claimResponses.shift()
      if (nextDirective === 'grace') {
        return send(res, 409, {
          error: {
            code: 'affinity_grace_window',
            message: 'Soft affinity grace active',
            details: {
              preferredExecutorId: project.preferredExecutorId ?? 'exec-A',
              retryAfterMs: 120,
              retryAfterSeconds: 1,
            },
          },
        })
      }
      const execId = String(b.executorId ?? b.agentId ?? 'exec')
      if (project.preferredExecutorId && project.preferredExecutorId !== execId) {
        project.sessionEpoch = (project.sessionEpoch ?? 1) + 1
      }
      project.claimedBy = String(b.agentId ?? execId)
      project.preferredExecutorId = execId
      project.lastExecutorSeenAt = new Date().toISOString()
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
      return send(res, 200, {
        projectId: project.id,
        agentId: String(b.agentId ?? ''),
        leaseExpiresAt,
      })
    }

    if (method === 'POST' && rest === '/release') {
      const b = await readBody(req)
      const clearAffinity = b.clearAffinity !== undefined ? Boolean(b.clearAffinity) : true
      project.claimedBy = null
      project.leaseExpiresAt = null
      if (clearAffinity) {
        project.preferredExecutorId = null
      }
      return send(res, 200, {
        project,
        releasedBy: String(b.agentId ?? ''),
      })
    }

    if (method === 'GET' && rest === '/spaces') {
      return send(res, 200, {
        projectId: project.id,
        ownerSubject: project.subject,
        sharedStudio: [],
        sharedCustomer: [],
        projectFiles: [
          {
            id: 'fil_draft_1',
            projectId: project.id,
            subject: project.subject,
            area: 'deliverables',
            path: 'v1/tender-draft.md',
            filename: 'tender-draft.md',
            mimeType: 'text/markdown; charset=utf-8',
            bytes: 2048,
            sha256: 'a'.repeat(64),
            version: 'v1.0',
            uploadedBy: 'agent',
            createdAt: nowIso,
          },
        ],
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
      const payload = b.payload as ProjectEvent['payload']
      seq += 1
      const evt: ProjectEvent = {
        seq,
        id: `evt_${seq}`,
        projectId: project.id,
        actor: { role: 'agent', id: String(req.headers['x-agent-id'] ?? 'agent') },
        createdAt: new Date().toISOString(),
        payload,
      }
      events.push(evt)
      project.lastEventSeq = seq
      return send(res, 201, { event: evt, deduplicated: false })
    }

    if (method === 'GET' && rest === '/handoff-context') {
      if (state.handoffLegacy404) {
        return send(res, 404, { error: { code: 'not_found', message: 'legacy server' } })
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
            fileId: 'fil_draft_1',
            area: 'deliverables',
            path: 'v1/tender-draft.md',
            filename: 'tender-draft.md',
            bytes: 2048,
            version: 'v1.0',
          },
        ],
        unresolvedAnnotations: [
          {
            id: 'ann_open_1',
            targetId: 'fil_draft_1',
            presetLabel: '补充指标',
            status: 'open',
            comment: 'Add 99.95% uptime guarantee',
            sectionTitle: 'SLA Chapter',
            quote: 'High availability architecture',
          },
        ],
      }
      return send(res, 200, ctx)
    }

    if (method === 'POST' && rest === '/handoff-summary') {
      if (state.handoffLegacy404) {
        return send(res, 404, { error: { code: 'not_found', message: 'legacy server' } })
      }
      const b = await readBody(req)
      const summary = String(b.handoffSummary ?? '')
      const summarySeq = Number(b.handoffSummarySeq ?? 0)
      const preferred =
        typeof b.preferredExecutorId === 'string' && b.preferredExecutorId.trim()
          ? b.preferredExecutorId.trim()
          : project.preferredExecutorId ?? null
      handoffUpdates.push({
        handoffSummary: summary,
        handoffSummarySeq: summarySeq,
        preferredExecutorId: preferred ?? undefined,
      })
      if (summarySeq >= (project.handoffSummarySeq ?? 0)) {
        project.handoffSummary = summary
        project.handoffSummarySeq = summarySeq
        project.preferredExecutorId = preferred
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
      const b = (await readBody(req)) as unknown as ReportProjectUsageRequest
      if (seenUsageIdem.has(b.idempotencyKey)) {
        return send(res, 200, {
          project,
          usageSummary: { quotaStatus: 'normal' },
          deduplicated: true,
          appliedSteps: 0,
          deltaBillableTokens: 0,
          chargedCredits: 0,
          ledgerEntry: null,
          emittedEvents: [],
        })
      }
      seenUsageIdem.add(b.idempotencyKey)
      let delta = 0
      let appliedSteps = 0
      if (b.conversationSteps && b.conversationSteps.length > 0) {
        for (const c of b.conversationSteps) {
          const wm = usageWatermarks.get(c.conversationId) ?? -1
          for (const st of c.steps) {
            if (st.stepIndex > wm) {
              delta += (st.inputTokens ?? 0) + (st.outputTokens ?? 0)
              appliedSteps += 1
              usageWatermarks.set(c.conversationId, st.stepIndex)
            }
          }
        }
      } else {
        delta = (b.inputTokens ?? 0) + (b.outputTokens ?? 0)
      }
      state.totalBillableTokens += delta
      return send(res, 201, {
        project,
        usageSummary: {
          quotaStatus: 'normal',
          inputTokens: state.totalBillableTokens,
          cacheReadTokens: 0,
          outputTokens: 0,
          billableTokens: state.totalBillableTokens,
          turnCount: 1,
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
          updatedAt: new Date().toISOString(),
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
        deduplicated: false,
        appliedSteps,
        deltaBillableTokens: delta,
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
    handoffUpdates,
    executorHeartbeats,
    usageWatermarks,
    get totalBillableTokens() {
      return state.totalBillableTokens
    },
    claimResponses,
    get handoffLegacy404() {
      return state.handoffLegacy404
    },
    set handoffLegacy404(v: boolean) {
      state.handoffLegacy404 = v
    },
    addCustomerMessage,
    addAssistantMessage,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('Breakthrough 7: Multi-Machine Cold Handoff, Affinity Retry & Graceful 404 Degradation in agent-bridge', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn().catch(() => {})
    }
  })

  it('performs seamless Executor A -> Executor B cold handoff with L2 Cloud Handoff Memory injection and zero double-billing', async () => {
    const sim = await startSimulatedHandoffServer()
    cleanups.push(() => sim.close())

    const workDirA = await mkdtemp(path.join(os.tmpdir(), 'ar-exec-a-'))
    const workDirB = await mkdtemp(path.join(os.tmpdir(), 'ar-exec-b-'))
    cleanups.push(() => rm(workDirA, { recursive: true, force: true }))
    cleanups.push(() => rm(workDirB, { recursive: true, force: true }))

    // Turn 1 on Executor A
    sim.addCustomerMessage('Draft the smart city tender with 99.95% SLA requirement')
    const promptsA: string[] = []
    const daemonA = new AgentWatchDaemon({
      config: makeWatchConfig({
        url: sim.baseUrl,
        workDir: workDirA,
        agentId: 'exec-A',
        executorNodeId: 'exec-A',
      }),
      logToStdout: false,
      runnerExecutor: async (req) => {
        promptsA.push(req.promptText)
        sim.addAssistantMessage('exec-A', 'Completed v1.0 smart city tender draft.')
        return {
          exitCode: 0,
          conversationId: 'conv-A-1',
          durationMs: 25,
          responseText: 'Completed v1.0 smart city tender draft with SLA section.',
          usage: { inputTokens: 1000, outputTokens: 500 },
        }
      },
    })

    const sweepA = await daemonA.pollOnce({ waitForRuns: true })
    expect(sweepA.triggered).toEqual([sim.project.id])
    await daemonA.waitForIdle()
    expect(promptsA).toHaveLength(1)
    expect(promptsA[0]).not.toContain('## Cloud Handoff Memory') // Turn 1 is brand new!
    expect(sim.handoffUpdates).toHaveLength(1)
    expect(sim.handoffUpdates[0]!.preferredExecutorId).toBe('exec-A')
    expect(sim.project.handoffSummary).toContain('Completed v1.0 smart city tender draft')

    // Turn 1 completes -> daemonA auto-releases idle hard lease silently while keeping preferredExecutorId='exec-A'!
    expect(sim.project.claimedBy).toBeNull()
    expect(sim.project.preferredExecutorId).toBe('exec-A')

    // Executor A shuts down cleanly -> sends offline heartbeat & clears affinity (no manual lease mutation needed!)
    await daemonA.stop()
    expect(sim.executorHeartbeats.some((h) => h.executorId === 'exec-A' && h.status === 'offline')).toBe(true)
    expect(sim.project.claimedBy).toBeNull()

    // Customer sends Turn 2 while Executor B (brand-new machine, empty workDirB!) takes over
    sim.addCustomerMessage('Now revise the SLA chapter per my open annotation')
    const promptsB: string[] = []
    const daemonB = new AgentWatchDaemon({
      config: makeWatchConfig({
        url: sim.baseUrl,
        workDir: workDirB,
        agentId: 'exec-B',
        executorNodeId: 'exec-B',
      }),
      logToStdout: false,
      runnerExecutor: async (req) => {
        promptsB.push(req.promptText)
        expect(req.conversationId).toBeNull() // Cold handoff: no local conversationId on B
        sim.addAssistantMessage('exec-B', 'Revised SLA chapter to 99.95% on Executor B.')
        return {
          exitCode: 0,
          conversationId: 'conv-B-2',
          durationMs: 30,
          responseText: 'Revised SLA chapter to 99.95% and resolved annotation.',
          usage: { inputTokens: 800, outputTokens: 400 },
        }
      },
    })
    cleanups.push(() => daemonB.stop())

    const sweepB = await daemonB.pollOnce({ waitForRuns: true })
    expect(sweepB.triggered).toEqual([sim.project.id])
    await daemonB.waitForIdle()

    // Verify Executor B automatically injected full L2 Cloud Handoff Memory into Turn 2 prompt!
    expect(promptsB).toHaveLength(1)
    expect(promptsB[0]).toContain('## Cloud Handoff Memory (L2 Authoritative Context)')
    expect(promptsB[0]).toContain('Completed v1.0 smart city tender draft')
    expect(promptsB[0]).toContain('tender-draft.md')
    expect(promptsB[0]).toContain('Add 99.95% uptime guarantee')
    expect(promptsB[0]).toContain('SLA Chapter')

    // Verify Executor B updated cloud handoff summary cleanly with preferredExecutorId=exec-B
    expect(sim.handoffUpdates.length).toBeGreaterThanOrEqual(2)
    expect(sim.project.preferredExecutorId).toBe('exec-B')
    expect(sim.project.handoffSummary).toContain('Revised SLA chapter to 99.95%')

    // Verify Campaign C <conversationId>:<step_index> watermark isolates conv-A-1 & conv-B-2 with ZERO double-billing!
    const client = new AgentBridgeClient({
      baseUrl: sim.baseUrl,
      token: 'ar_brg_handoff_test_token',
      agentId: 'exec-B',
    })
    const beforeSteps = sim.totalBillableTokens
    expect(beforeSteps).toBe(2700) // 1500 (Turn 1) + 1200 (Turn 2)
    const rA = await client.reportUsage(sim.project.id, {
      idempotencyKey: 'steps-conv-A-1',
      conversationId: 'conv-A-1',
      conversationSteps: [
        {
          conversationId: 'conv-A-1',
          steps: [
            { stepIndex: 0, inputTokens: 100, cacheReadTokens: 0, outputTokens: 50 },
            { stepIndex: 1, inputTokens: 200, cacheReadTokens: 0, outputTokens: 100 },
          ],
        },
      ],
    })
    const rB = await client.reportUsage(sim.project.id, {
      idempotencyKey: 'steps-conv-B-2',
      conversationId: 'conv-B-2',
      conversationSteps: [
        {
          conversationId: 'conv-B-2',
          steps: [{ stepIndex: 0, inputTokens: 300, cacheReadTokens: 0, outputTokens: 100 }],
        },
      ],
    })
    // Replaying conv-A-1 step 0..1 under a new idempotencyKey adds 0 tokens (watermark prevents double-billing!)
    const rAReplay = await client.reportUsage(sim.project.id, {
      idempotencyKey: 'steps-conv-A-1-retry',
      conversationId: 'conv-A-1',
      conversationSteps: [
        {
          conversationId: 'conv-A-1',
          steps: [
            { stepIndex: 0, inputTokens: 100, cacheReadTokens: 0, outputTokens: 50 },
            { stepIndex: 1, inputTokens: 200, cacheReadTokens: 0, outputTokens: 100 },
          ],
        },
      ],
    })
    expect(rA.deltaBillableTokens).toBe(450)
    expect(rB.deltaBillableTokens).toBe(400)
    expect(rAReplay.deltaBillableTokens).toBe(0)
    expect(sim.totalBillableTokens).toBe(beforeSteps + 850)
  })

  it('retries promptly after 409 affinity_grace_window without exponential starvation AND degrades cleanly when older server returns 404', async () => {
    const sim = await startSimulatedHandoffServer({ handoffLegacy404: true })
    cleanups.push(() => sim.close())

    const workDirB = await mkdtemp(path.join(os.tmpdir(), 'ar-exec-legacy-'))
    cleanups.push(() => rm(workDirB, { recursive: true, force: true }))

    // Seed prior turn on server so Executor B sees priorHandledSeq > 0
    sim.addCustomerMessage('Earlier question on Turn 1')
    sim.addAssistantMessage('exec-A', 'Earlier reply on Turn 1')
    sim.addCustomerMessage('Follow-up question on Turn 2')
    sim.project.preferredExecutorId = 'exec-A'

    // First claim hits 409 affinity_grace_window (120ms), second claim succeeds!
    sim.claimResponses.push('grace', 'ok')

    const prompts: string[] = []
    // Sweep 1: deferred by soft affinity grace window (120ms) -> abort-safe affinityWakeupTimer
    // automatically re-evaluates and claims WITHOUT needing a second pollOnce() or waiting for 60s pollIntervalMs!
    let resolveWakeup!: () => void
    const wakeupDone = new Promise<void>((r) => {
      resolveWakeup = r
    })
    const daemonAutoWake = new AgentWatchDaemon({
      config: makeWatchConfig({
        url: sim.baseUrl,
        workDir: workDirB,
        agentId: 'exec-B',
        executorNodeId: 'exec-B',
        pollIntervalMs: 60_000,
      }),
      baseRetryMs: 60_000,
      logToStdout: false,
      runnerExecutor: async (req) => {
        prompts.push(req.promptText)
        resolveWakeup()
        return { exitCode: 0, conversationId: 'conv-B-legacy', durationMs: 15 }
      },
    })
    cleanups.push(() => daemonAutoWake.stop())

    await daemonAutoWake.pollOnce({ waitForRuns: true })
    expect(prompts).toHaveLength(0)

    // Wait for automatic affinity timer wakeup (no second pollOnce needed!)
    await Promise.race([
      wakeupDone,
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error('Affinity wakeup timer did not fire promptly')), 2_500),
      ),
    ])
    await daemonAutoWake.waitForIdle()

    // Older server returned 404 on /handoff-context -> gracefully fell back to Session Handoff Notice!
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('## Session Handoff Notice')
    expect(prompts[0]).not.toContain('## Cloud Handoff Memory')
  })
})
