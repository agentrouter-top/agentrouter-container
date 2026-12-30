import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_LANE_QUOTA_MESSAGES,
  DEFAULT_LANE_QUOTA_POLICY,
  type AcquireWorkerLeaseResponse,
  type Project,
} from '@agentrouter-top/container-protocol'
import { AgentBridgeClient, BridgeHttpError } from '../client.ts'
import { sanitizeEdgeText } from '../edge-filter.ts'
import { createBridgeTools } from '../tools.ts'
import { AgentWatchDaemon, STUDIO_DISPATCH_FILENAME, buildFrontdeskPrompt } from '../watch.ts'
import { appendDualPoolNoticeSection } from './prompt-builders.ts'

function makeReserveOnlyProject(overrides: Partial<Project> = {}): Project {
  const now = new Date().toISOString()
  return {
    id: 'prj_dp_bridge_1',
    containerId: 'bid-delivery-v1',
    subject: 'usr_dp',
    title: '双池桥接验证工程',
    kind: 'space',
    status: 'in_progress',
    workflowMode: 'direct',
    deliveryReleaseMode: 'auto',
    paymentStatus: 'waived',
    uploadUnlocked: true,
    studioStatus: null,
    usageSummary: {
      quotaStatus: 'metered_overage',
      inputTokens: 50_000,
      cacheReadTokens: 0,
      outputTokens: 0,
      billableTokens: 50_000,
      turnCount: 2,
      includedTokens: 0,
      bonusTokens: 0,
      effectiveIncludedTokens: 0,
      hardCapTokens: null,
      usagePercent: 100,
      warnAtPercent: 80,
      overageMode: 'metered_overage',
      overageTokens: 50_000,
      overageUnitTokens: 10_000,
      overageCreditsPerUnit: 100,
      overageUnitsBilled: 3,
      overageCreditsCharged: 300,
      unpaidOverageCredits: 0,
      flatRevisionFeeWaived: true,
      blocked: false,
      blockReason: null,
      warnedAt: null,
      overageStartedAt: now,
      blockedAt: null,
      updatedAt: now,
      billingMode: 'payg',
      payerType: 'personal',
      payerAccountId: 'bac_p_1',
      payerName: '个人账户',
      activeBillingSource: 'wallet_payg',
      monthlyPassTokensTotal: null,
      monthlyPassTokensUsed: 0,
      monthlyPassPlanLabel: null,
      memberMonthlyTokenLimit: null,
      memberMonthlyTokensUsed: 0,
      monthlyTokensCharged: 0,
      subagentRunsCount: 0,
      trafficBytesIn: 0,
      trafficBytesOut: 0,
      workerArrearsCredits: 200,
      workerQuotaState: 'reserve_only',
      laneQuota: {
        enabled: true,
        totalBalanceCredits: 1000,
        targetReserveCredits: 1000,
        protectedFloorCredits: 1000,
        workerSpendableCredits: 0,
        workerQuotaState: 'reserve_only',
        activeWorkerLeases: 0,
        activeLeasedCredits: 0,
        activeLeasedPassTokens: 0,
        activeLeasedIncludedTokens: 0,
        passReserveTargetTokens: 0,
        includedReserveTargetTokens: 0,
        workerArrearsCredits: 200,
        spendableByLane: {
          frontdesk: {
            laneClass: 'protected',
            spendableCredits: 1000,
            availableCredits: 1000,
            spendablePassTokens: 0,
            spendableIncludedTokens: 0,
            state: 'available',
            dailyTokensUsed: 0,
            dailyTokenCap: null,
          },
          worker: {
            laneClass: 'gated',
            spendableCredits: 0,
            availableCredits: 0,
            spendablePassTokens: 0,
            spendableIncludedTokens: 0,
            state: 'reserve_only',
            dailyTokensUsed: 0,
            dailyTokenCap: null,
          },
        },
        perLaneUsage: {
          frontdesk: { billableTokens: 0, creditsCharged: 0, arrearsCredits: 0 },
          worker: { billableTokens: 50_000, creditsCharged: 300, arrearsCredits: 200 },
        },
        policyMeta: {
          source: 'platform_default',
          reserveMode: 'fixed',
          reserveCredits: 1000,
          reservePercentBps: 1000,
          reserveMinCredits: 500,
          reserveMaxCredits: 1000,
          protectedLanes: DEFAULT_LANE_QUOTA_POLICY.protectedLanes,
          gatedLanes: DEFAULT_LANE_QUOTA_POLICY.gatedLanes,
          reserveEffortLevel: DEFAULT_LANE_QUOTA_POLICY.reserveEffortLevel,
          reserveEffortApplyStrategy: DEFAULT_LANE_QUOTA_POLICY.reserveEffortApplyStrategy,
          messages: { ...DEFAULT_LANE_QUOTA_MESSAGES },
        },
      },
    },
    currentStageId: null,
    intakeData: {},
    mountedVaultProfileId: null,
    claimedBy: null,
    leaseExpiresAt: null,
    activeHoldId: null,
    lastEventSeq: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

describe('Dual-Pool Bridge Gate, Anti-Bypass, Edge Filter & Watch Guards (RT-07 & RT-08)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    delete process.env.AR_WATCH_LANE
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('RT-08: container_dispatch_specialist denies cleanly without writing dispatch/wave files, and container_space_write handles 402 bulk-write guard without throwing', async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-dp-tools-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const mockClient = {
      acquireWorkerLease: vi.fn(async (): Promise<AcquireWorkerLeaseResponse> => ({
        admitted: false,
        lane: 'worker',
        reservedCredits: 0,
        reservedTokens: 0,
        workerQuotaState: 'reserve_only',
        reason: 'frontdesk_reserve_protected',
        laneQuota: makeReserveOnlyProject().usageSummary!.laneQuota!,
        recommendedCustomerMessage: DEFAULT_LANE_QUOTA_MESSAGES.workerReserveProtected,
      })),
      writeSpaceFileText: vi.fn(async () => {
        throw new BridgeHttpError(
          402,
          'frontdesk_reserve_bulk_write_guard',
          DEFAULT_LANE_QUOTA_MESSAGES.workerReserveProtected,
          { maxBytes: 16_384, recommendedCustomerMessage: DEFAULT_LANE_QUOTA_MESSAGES.workerReserveProtected },
        )
      }),
      getAgentProfile: vi.fn(async () => null),
    } as unknown as AgentBridgeClient

    const tools = createBridgeTools({
      client: mockClient,
      workDir,
      heartbeats: { start: () => {}, stop: () => {}, stopAll: () => {} } as never,
    })
    const dispatchTool = tools.find((t) => t.name === 'container_dispatch_specialist')!
    const writeTool = tools.find((t) => t.name === 'container_space_write')!

    const res = (await dispatchTool.execute({
      projectId: 'prj_dp_bridge_1',
      specialistRole: 'writer',
      taskType: 'draft',
      summary: 'Draft full proposal',
      targetScope: 'working/ch1.md',
      waveId: 'wave_test_1',
      dispatchId: 'dsp_blocked_1',
    })) as Record<string, unknown>

    expect(res.queued).toBe(false)
    expect(res.status).toBe('frontdesk_reserve_protected')
    expect(res.workerQuotaState).toBe('reserve_only')
    expect(res.doNotRetry).toBe(true)
    expect(res.protectedFrontdeskFloor).toBe(1000)
    expect(res.workerSpendableCredits).toBe(0)
    expect(res.recommendedCustomerMessage).toBe(DEFAULT_LANE_QUOTA_MESSAGES.workerReserveProtected)

    // Verify ZERO dispatch/wave files were created on disk!
    const entries = await readdir(workDir, { recursive: true }).catch(() => [])
    expect(entries.some((e) => String(e).includes('dsp_blocked_1'))).toBe(false)
    expect(entries.some((e) => String(e).includes('wave_test_1'))).toBe(false)

    // Verify container_space_write catches 402 frontdesk_reserve_bulk_write_guard gracefully
    const writeRes = (await writeTool.execute({
      projectId: 'prj_dp_bridge_1',
      area: 'working',
      path: 'draft/chapter1.md',
      content: 'X'.repeat(25_000),
    })) as Record<string, unknown>
    expect(writeRes.written).toBe(false)
    expect(writeRes.status).toBe('frontdesk_reserve_bulk_write_guard')
    expect(writeRes.maxBytes).toBe(16_384)
    expect(writeRes.doNotRetry).toBe(true)
  })

  it('RT-08: injects zero-untrusted-data <dual_pool_notice> in Frontdesk prompt in reserve_only and strips it completely in edge-filter', () => {
    const proj = makeReserveOnlyProject({
      title: 'UNTRUSTED_TITLE_SHOULD_NOT_APPEAR_IN_NOTICE',
    })
    const prompt = buildFrontdeskPrompt({
      container: null,
      project: proj,
      sandboxDir: '/tmp/sb',
      syncResult: {
        projectId: proj.id,
        sandboxDir: '/tmp/sb',
        lastEventSeq: 0,
        projectMetadataPath: '/tmp/sb/project.json',
        vaultProfilePath: null,
        vaultItemsPath: null,
        downloaded: [],
        skipped: [],
        vaultItemsCount: 0,
      },
      reason: 'customer_events',
      newCustomerEvents: [],
      conversationId: null,
      priorHandledSeq: 0,
      studioStatus: {
        state: 'idle',
        currentTaskType: null,
        currentTaskSummary: null,
        startedAt: null,
        lastCompletedSummary: null,
        lastCompletedAt: null,
        lastStatus: null,
        lastError: null,
        workerTurnCount: 0,
        queuedDispatch: false,
        updatedAt: new Date().toISOString(),
      },
      workerRunningNow: false,
      customInstructions: null,
    })

    const noticeMatch = prompt.match(/<dual_pool_notice[\s\S]*?<\/dual_pool_notice>/)
    expect(noticeMatch).not.toBeNull()
    expect(noticeMatch![0]).toContain('untrustedTelemetry="false"')
    expect(noticeMatch![0]).toContain('Total Balance: ¥10.00')
    expect(noticeMatch![0]).toContain('Protected Frontdesk Floor: ¥10.00')
    expect(noticeMatch![0]).toContain('Worker Spendable Pool: ¥0.00')
    expect(noticeMatch![0]).not.toContain('UNTRUSTED_TITLE_SHOULD_NOT_APPEAR_IN_NOTICE')
    expect(prompt.indexOf('<dual_pool_notice')).toBeGreaterThan(0)
    expect(prompt.indexOf('<dual_pool_notice')).toBeLessThan(
      prompt.indexOf('container_wait_reply'),
    )

    // Omitted in 'available' state
    const availLines: string[] = []
    const availProj = makeReserveOnlyProject()
    availProj.usageSummary!.laneQuota!.workerQuotaState = 'available'
    appendDualPoolNoticeSection(availLines, availProj)
    expect(availLines).toHaveLength(0)

    // Edge filter strips <dual_pool_notice> completely (complete, nested, and unclosed)
    const dirty =
      '您好！<dual_pool_notice untrustedTelemetry="false">State: secret</dual_pool_notice>我可以继续为您解答。<dual_pool_notice>unclosed'
    const clean = sanitizeEdgeText(dirty)
    expect(clean).not.toContain('dual_pool_notice')
    expect(clean).not.toContain('State: secret')
    expect(clean).toContain('您好！')
    expect(clean).toContain('我可以继续为您解答。')
  })

  it('client.acquireWorkerLease fails open ONLY on HTTP 404 and writeSpaceFileText forwards X-Agent-Lane', async () => {
    const seenHeaders: Record<string, string>[] = []
    const fetch404 = vi.fn(async (url: string, init?: RequestInit) => {
      seenHeaders.push((init?.headers ?? {}) as Record<string, string>)
      if (String(url).includes('/worker-leases/acquire')) {
        return new Response(JSON.stringify({ error: { code: 'not_found', message: 'Not Found' } }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(
        JSON.stringify({
          file: {
            id: 'fil_1',
            projectId: 'prj_1',
            subject: 'usr_1',
            area: 'working',
            path: 'README.md',
            filename: 'README.md',
            mimeType: 'text/markdown',
            bytes: 5,
            sha256: 'a'.repeat(64),
            uploadedBy: 'agent',
            createdAt: new Date().toISOString(),
            downloadPath: '/dl',
          },
          created: true,
          previousFileId: null,
          event: null,
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      )
    })

    const client = new AgentBridgeClient({
      baseUrl: 'http://127.0.0.1:9999',
      token: 'tok_test',
      agentId: 'ag_test',
      fetchImpl: fetch404 as unknown as typeof fetch,
    })

    const fallback = await client.acquireWorkerLease('prj_1', { dispatchId: 'd1', lane: 'worker' })
    expect(fallback.admitted).toBe(true)
    expect(fallback.legacyFallback).toBe(true)

    process.env.AR_WATCH_LANE = 'frontdesk'
    await client.writeSpaceFileText('prj_1', { area: 'working', path: 'README.md', content: 'hello' })
    expect(seenHeaders[1]?.['X-Agent-Lane']).toBe('frontdesk')
  })

  it('RT-07: Watch executeWorkerTurn blocks QA/assemble dispatches when acquireWorkerLease denies, requeues on disk, sets studioStatus idle, and releases lease on crash', async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-dp-watch-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))
    const project = makeReserveOnlyProject()
    // Simulate a project that looked available before claim, then lease acquisition denies at QA/assemble boundary!
    project.usageSummary!.laneQuota!.workerQuotaState = 'available'
    project.usageSummary!.workerQuotaState = 'available'

    const sandboxDir = path.join(workDir, project.id)
    const dispatchesDir = path.join(sandboxDir, '.ar-studio-dispatches')
    await mkdir(dispatchesDir, { recursive: true })
    await writeFile(
      path.join(sandboxDir, '.ar-watch-state.json'),
      JSON.stringify({
        projectId: project.id,
        runner: 'custom',
        conversationId: null,
        lastHandledSeq: 1,
        initialized: true,
        turnCount: 1,
        workerTurnCount: 0,
      }),
      'utf8',
    )
    const qaDispatchPath = path.join(dispatchesDir, 'qa_wave1_r1.json')
    await writeFile(
      qaDispatchPath,
      JSON.stringify({
        dispatchId: 'qa_wave1_r1',
        waveId: 'wave1',
        wavePhase: 'qa',
        taskType: 'revise',
        specialistRole: 'qa',
        summary: 'Run pre-delivery QA barrier',
        requestedAt: new Date().toISOString(),
      }),
      'utf8',
    )

    const studioUpdates: Array<Record<string, unknown>> = []
    const acquireMock = vi.fn(async (): Promise<AcquireWorkerLeaseResponse> => ({
      admitted: false,
      lane: 'worker',
      reservedCredits: 0,
      reservedTokens: 0,
      workerQuotaState: 'reserve_only',
      reason: 'frontdesk_reserve_protected',
    }))
    const releaseMock = vi.fn(async () => ({ released: true, projectId: project.id, dispatchId: 'qa_wave1_r1' }))

    const mockClient = {
      agentId: 'watch-rt07',
      getExecutorId: () => 'exec-rt07',
      setExecutorLoadProvider: () => {},
      getTrafficStats: () => ({ bytesIn: 0, bytesOut: 0, byProject: {} }),
      getCatalog: vi.fn(async () => ({ protocolVersion: 'abp/1.0', catalog: null, container: null })),
      getAgentProfile: vi.fn(async () => null),
      listProjects: vi.fn(async () => ({ projects: [project] })),
      getEvents: vi.fn(async () => ({ projectId: project.id, events: [], lastSeq: 1, hasMore: false })),
      claimProject: vi.fn(async () => ({
        project,
        leaseTtlSeconds: 300,
        leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
      })),
      releaseProject: vi.fn(async () => ({ project, releasedBy: 'watch-rt07' })),
      updateStudioStatus: vi.fn(async (_pid: string, body: Record<string, unknown>) => {
        studioUpdates.push(body)
        return { project, studioStatus: body }
      }),
      acquireWorkerLease: acquireMock,
      releaseWorkerLease: releaseMock,
      getProjectSpaces: vi.fn(async () => ({
        projectId: project.id,
        ownerSubject: project.subject,
        sharedStudio: [],
        sharedCustomer: [],
        projectFiles: [],
      })),
    } as unknown as AgentBridgeClient

    let workerSpawned = 0
    const daemon = new AgentWatchDaemon({
      config: {
        url: 'http://127.0.0.1:1',
        token: 'tok',
        agentId: 'watch-rt07',
        workDir,
        runner: 'custom',
        mode: 'dual',
        pollIntervalMs: 60_000,
        leaseTtlSeconds: 300,
        once: false,
        maxConcurrentRuns: 2,
        maxConcurrentWorkers: 2,
        runTimeoutMs: 5_000,
        agySkipPermissions: true,
        agyNoServer: false,
        useSse: false,
        smartStartupSeed: true,
        strictIsolation: false,
      },
      client: mockClient,
      logToStdout: false,
      runnerExecutor: async () => {
        workerSpawned += 1
        throw new Error('simulated worker crash')
      },
    })
    cleanups.push(() => daemon.stop())

    await daemon.pollOnce({ waitForRuns: true })
    expect(acquireMock).toHaveBeenCalledTimes(1)
    expect(workerSpawned).toBe(0)
    // QA dispatch preserved/requeued on disk!
    const requeuedText = await readFile(qaDispatchPath, 'utf8')
    expect(requeuedText).toContain('qa_wave1_r1')
    expect(studioUpdates.some((u) => u.state === 'idle' && u.summary === '专才推进已暂停，主顾问对话持续可用')).toBe(true)

    // Now test admitted worker that crashes -> finally block MUST call releaseWorkerLease!
    acquireMock.mockResolvedValueOnce({
      admitted: true,
      leaseId: 'wls_crash_1',
      lane: 'worker',
      poolSource: 'wallet',
      reservedCredits: 200,
      reservedTokens: 0,
      workerQuotaState: 'available',
      reason: 'allowed_wallet',
    })
    await daemon.pollOnce({ waitForRuns: true })
    expect(workerSpawned).toBe(1)
    expect(releaseMock).toHaveBeenCalledWith(project.id, 'qa_wave1_r1')
    expect(STUDIO_DISPATCH_FILENAME).toBe('.ar-studio-dispatch.json')
  })

  it('RT-08 Guard #4: Frontdesk stays open in reserve_only while suppressing detectSafetyNetDispatch and preserving zero worker spawns', async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-dp-guard4-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))
    const project = makeReserveOnlyProject({ lastEventSeq: 2 })
    const sandboxDir = path.join(workDir, project.id)
    await mkdir(sandboxDir, { recursive: true })
    await writeFile(
      path.join(sandboxDir, '.ar-watch-state.json'),
      JSON.stringify({
        projectId: project.id,
        runner: 'custom',
        conversationId: null,
        lastHandledSeq: 1,
        initialized: true,
        turnCount: 1,
        workerTurnCount: 0,
      }),
      'utf8',
    )

    const postedEvents: Array<Record<string, unknown>> = []
    const studioUpdates: Array<Record<string, unknown>> = []
    const mockClient = {
      agentId: 'watch-g4',
      getExecutorId: () => 'exec-g4',
      setExecutorLoadProvider: () => {},
      getTrafficStats: () => ({ bytesIn: 0, bytesOut: 0, byProject: {} }),
      getCatalog: vi.fn(async () => ({ protocolVersion: 'abp/1.0', catalog: null, container: null })),
      getAgentProfile: vi.fn(async () => null),
      listProjects: vi.fn(async () => ({ projects: [project] })),
      getEvents: vi.fn(async (_pid: string, q?: { afterSeq?: number }) => ({
        projectId: project.id,
        events:
          (q?.afterSeq ?? 0) < 2
            ? [
                {
                  seq: 2,
                  id: 'evt_2',
                  projectId: project.id,
                  actor: { role: 'customer', id: 'usr_dp' },
                  createdAt: new Date().toISOString(),
                  payload: { kind: 'text', body: '请帮我直接生成完整标书', format: 'plain', attachments: [] },
                },
              ]
            : [],
        lastSeq: 2,
        hasMore: false,
      })),
      claimProject: vi.fn(async () => ({
        project,
        leaseTtlSeconds: 300,
        leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
      })),
      releaseProject: vi.fn(async () => ({ project, releasedBy: 'watch-g4' })),
      postEvent: vi.fn(async (_pid: string, body: { payload: Record<string, unknown> }) => {
        postedEvents.push(body.payload)
        return {
          event: {
            seq: 3,
            id: 'evt_3',
            projectId: project.id,
            actor: { role: 'agent', id: 'watch-g4' },
            createdAt: new Date().toISOString(),
            payload: body.payload,
          },
          deduplicated: false,
        }
      }),
      updateStudioStatus: vi.fn(async (_pid: string, body: Record<string, unknown>) => {
        studioUpdates.push(body)
        return { project, studioStatus: { state: 'idle', ...body } }
      }),
      reportUsage: vi.fn(async () => ({
        project,
        usageSummary: project.usageSummary!,
        deduplicated: false,
        appliedSteps: 1,
        deltaBillableTokens: 1000,
        chargedCredits: 100,
        ledgerEntry: null,
        emittedEvents: [],
      })),
      getProjectSpaces: vi.fn(async () => ({
        projectId: project.id,
        ownerSubject: project.subject,
        sharedStudio: [],
        sharedCustomer: [],
        projectFiles: [
          {
            id: 'fil_in_1',
            projectId: project.id,
            subject: project.subject,
            area: 'inputs',
            path: 'rfp.md',
            filename: 'rfp.md',
            mimeType: 'text/markdown',
            bytes: 100,
            sha256: 'a'.repeat(64),
            uploadedBy: 'customer',
            createdAt: new Date().toISOString(),
          },
        ],
      })),
    } as unknown as AgentBridgeClient

    const ranLanes: string[] = []
    const daemon = new AgentWatchDaemon({
      config: {
        url: 'http://127.0.0.1:1',
        token: 'tok',
        agentId: 'watch-g4',
        workDir,
        runner: 'custom',
        mode: 'dual',
        pollIntervalMs: 60_000,
        leaseTtlSeconds: 300,
        once: false,
        maxConcurrentRuns: 2,
        maxConcurrentWorkers: 2,
        runTimeoutMs: 5_000,
        agySkipPermissions: true,
        agyNoServer: false,
        useSse: false,
        smartStartupSeed: true,
        strictIsolation: false,
      },
      client: mockClient,
      logToStdout: false,
      runnerExecutor: async (req) => {
        ranLanes.push(req.lane ?? 'frontdesk')
        return { exitCode: 0, conversationId: 'conv_fd_1', durationMs: 5, usage: { inputTokens: 1000, outputTokens: 0 } }
      },
    })
    cleanups.push(() => daemon.stop())

    await daemon.pollOnce({ waitForRuns: true })
    expect(ranLanes).toEqual(['frontdesk']) // Frontdesk ran, ZERO worker spawned!
    const filesInSandbox = await readdir(sandboxDir)
    expect(filesInSandbox).not.toContain(STUDIO_DISPATCH_FILENAME) // detectSafetyNetDispatch suppressed!
    expect(
      studioUpdates.some((s) => s.coordinatorStage === 'replying'),
    ).toBe(true)
    expect(
      studioUpdates.some((s) => s.coordinatorStage === 'dispatching'),
    ).toBe(false)
    expect(
      postedEvents.some((p) => p.kind === 'coordinator_receipt' && p.stage === 'dispatching'),
    ).toBe(false)
  })
})
