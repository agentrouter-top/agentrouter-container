import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProjectSchema, type Project } from '@agentrouter-top/container-protocol'
import { AgentBridgeClient, BridgeHttpError } from '../src/client.ts'
import { HeartbeatManager } from '../src/heartbeat.ts'
import type { WatchDaemonContext, WatchLogFields } from '../src/watch/daemon-context.ts'
import {
  DEFAULT_STEAL_FAILURE_BACKOFF_BASE_MS,
  DEFAULT_STEAL_FAILURE_BACKOFF_MAX_MS,
  DEFAULT_STEAL_IDLE_BACKOFF_BASE_MS,
  DEFAULT_STEAL_IDLE_BACKOFF_MAX_MS,
  LeaseStealBackoffTracker,
  WatchLeaseManager,
} from '../src/watch/lease-manager.ts'
import { runWatchPollOnce } from '../src/watch/poll-cycle-runtime.ts'
import type { WatchConfig } from '../src/watch/types.ts'
import { WorkerQuotaProbe } from '../src/watch/worker-quota-probe.ts'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeProject(overrides: Partial<Project> = {}): Project {
  const nowIso = '2026-12-29T05:00:00.000Z'
  return ProjectSchema.parse({
    id: 'prj_4e624645-fa1',
    containerId: 'generic-workspace-v1',
    subject: 'usr_1',
    title: 'Expired Peer Project',
    status: 'in_progress',
    workflowMode: 'direct',
    uploadUnlocked: true,
    deliveryReleaseMode: 'auto',
    currentStageId: null,
    intakeData: {},
    mountedVaultProfileId: null,
    claimedBy: 'owner-bid-agent',
    preferredExecutorId: 'owner-bid-agent',
    leaseExpiresAt: '2026-12-23T01:44:03.545Z',
    activeHoldId: null,
    lastEventSeq: 10,
    createdAt: nowIso,
    updatedAt: nowIso,
    ...overrides,
  })
}

function makeBaseConfig(workDir: string): WatchConfig {
  return {
    url: 'https://container.example.test',
    token: 'ar_brg_test_token',
    agentId: 'agent-active-worker',
    workDir,
    runner: 'custom',
    customCmd: 'node -e "console.log(1)"',
    mode: 'single',
    workspaceMode: 'cloud_mcp',
    pollIntervalMs: 4_000,
    leaseTtlSeconds: 90,
    once: false,
    logFile: '',
    maxConcurrentRuns: 2,
    maxConcurrentFrontdesk: 2,
    maxConcurrentWorkers: 1,
    runTimeoutMs: 30_000,
    agySkipPermissions: true,
    agyNoServer: true,
    useServer: false,
    useSse: false,
    smartStartupSeed: true,
  }
}

function makeMockPollContext(params: {
  workDir: string
  config: WatchConfig
  client: AgentBridgeClient
  maxConcurrentFrontdesk?: number
  frontdeskActiveRuns?: Set<string>
  onLog: (level: string, event: string, fields?: WatchLogFields) => void
}): { ctx: WatchDaemonContext; heartbeats: HeartbeatManager; leaseManager: WatchLeaseManager } {
  const maxFrontdesk = params.maxConcurrentFrontdesk ?? 2
  const frontdeskActiveRuns = params.frontdeskActiveRuns ?? new Set<string>()
  const heartbeats = new HeartbeatManager(params.client)
  const leaseManager = new WatchLeaseManager({
    workerId: 'pc-eu-1',
    config: params.config,
    mode: 'single',
    workspaceMode: 'cloud_mcp',
    processPid: process.pid,
    client: params.client,
    heartbeats,
    quotaProbe: new WorkerQuotaProbe({ runner: 'custom', enableCliProbe: false }),
    heldLeaseProjectIds: new Set<string>(),
    resolveProjectSandboxDir: (pid) => path.join(params.workDir, pid),
    getLoadState: () => ({
      stopping: false,
      draining: false,
      activeRuns: frontdeskActiveRuns.size,
      activeProjects: frontdeskActiveRuns.size,
      maxConcurrent: maxFrontdesk,
    }),
    onLeaseFenced: () => {},
    log: params.onLog,
    nowFn: () => Date.now(),
  })

  const ctx = {
    config: params.config,
    client: params.client,
    heartbeats,
    leaseManager,
    mode: 'single',
    executorId: 'pc-eu-1',
    processPid: process.pid,
    isProcessAliveFn: () => true,
    knownProjects: new Map<string, Project>(),
    frontdeskActiveRuns,
    frontdeskRetryState: new Map(),
    workerRetryState: new Map(),
    workerRunPromises: new Map(),
    sseSubscriptions: new Map(),
    warmFrontdeskPool: { closeProject: vi.fn() },
    storeHeartbeat: null,
    dirtyUsageProjects: new Map(),
    pendingUsageMutexes: new Map(),
    usageCatchupPriorityProjects: new Set<string>(),
    usageCatchupActiveProjects: new Set<string>(),
    loadedPendingUsageProjects: new Set<string>(),
    previouslyDrainingProjects: new Set<string>(),
    rt: {
      stopping: false,
      draining: false,
      sseEnabled: false,
      agentProfileAttempted: true,
      catalogAttempted: true,
      lastPollError: null,
      lastBridgeLatencyMs: 0,
      peerDrainingCache: { fetchedAt: 0, projectIds: new Set<string>() },
      lastUsageCatchupSweepAt: Date.now(),
      usageCatchupCursorIndex: 0,
      platformReplyCursor: 0,
      platformReplyCursorInitialized: true,
    },
    getSandboxOptions: () => ({}),
    resolveProjectSandboxDir: (pid: string) => path.join(params.workDir, pid),
    getMaxConcurrentFrontdesk: () => maxFrontdesk,
    getProjectActiveWorkerCount: () => 0,
    log: params.onLog,
    clearAffinityWakeup: () => {},
  } as unknown as WatchDaemonContext

  return { ctx, heartbeats, leaseManager }
}

afterEach(async () => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('WatchLeaseManager & poll-cycle-runtime lease-steal backoff', () => {
  it('applies exponential backoff with cap, logs once per unchanged fingerprint, and invalidates immediately on activity change', () => {
    const tracker = new LeaseStealBackoffTracker()
    const project = makeProject({ lastEventSeq: 10 })
    const stealEval = {
      isSteal: true,
      previousHolder: 'owner-bid-agent',
      previousLeaseExpiresAt: '2026-12-23T01:44:03.545Z',
    }
    let now = 1_000_000

    expect(tracker.check(project, stealEval, now).inCooldown).toBe(false)

    // Attempt 1 -> 30s, shouldLog = true
    const d1 = tracker.recordNoAction(project, stealEval, now)
    expect(d1.attempts).toBe(1)
    expect(d1.cooldownMs).toBe(DEFAULT_STEAL_IDLE_BACKOFF_BASE_MS)
    expect(d1.shouldLog).toBe(true)

    // Mid-cooldown at +4s -> inCooldown = true
    const c1 = tracker.check(project, stealEval, now + 4_000)
    expect(c1.inCooldown).toBe(true)
    expect(c1.reason).toBe('idle_no_action')

    // After 30s -> eligible again; still idle -> 60s, shouldLog = false
    now += DEFAULT_STEAL_IDLE_BACKOFF_BASE_MS
    expect(tracker.check(project, stealEval, now).inCooldown).toBe(false)
    const d2 = tracker.recordNoAction(project, stealEval, now)
    expect(d2.attempts).toBe(2)
    expect(d2.cooldownMs).toBe(60_000)
    expect(d2.shouldLog).toBe(false)

    // Exponential progression caps at 600s
    let lastDecision = d2
    for (let i = 0; i < 6; i += 1) {
      now += lastDecision.cooldownMs
      lastDecision = tracker.recordNoAction(project, stealEval, now)
      expect(lastDecision.shouldLog).toBe(false)
    }
    expect(lastDecision.cooldownMs).toBe(DEFAULT_STEAL_IDLE_BACKOFF_MAX_MS)

    // Customer sends new message -> lastEventSeq bumps -> instant bypass mid-cooldown!
    const wokenCheck = tracker.check({ ...project, lastEventSeq: 11 }, stealEval, now + 4_000)
    expect(wokenCheck.inCooldown).toBe(false)
    expect(wokenCheck.fingerprintChanged).toBe(true)
    expect(tracker.size).toBe(0)

    // Failure backoff starts at 15s and caps at 300s
    const f1 = tracker.recordFailure(project, stealEval, now)
    expect(f1.cooldownMs).toBe(DEFAULT_STEAL_FAILURE_BACKOFF_BASE_MS)
    const f2 = tracker.recordFailure(project, stealEval, now + f1.cooldownMs)
    expect(f2.cooldownMs).toBe(DEFAULT_STEAL_FAILURE_BACKOFF_BASE_MS * 2)
    let lastFail = f2
    for (let i = 0; i < 6; i += 1) {
      lastFail = tracker.recordFailure(project, stealEval, now + 999_999)
    }
    expect(lastFail.cooldownMs).toBe(DEFAULT_STEAL_FAILURE_BACKOFF_MAX_MS)

    // Prune drops removed projects cleanly
    expect(tracker.prune(new Set(['other-project']))).toBe(1)
    expect(tracker.size).toBe(0)
  })

  it('stops 4s watch_lease_steal_candidate log & poll storm on idle expired project and wakes immediately when lastEventSeq advances', async () => {
    vi.useFakeTimers()
    const baseTime = Date.parse('2026-12-29T05:15:00.000Z')
    vi.setSystemTime(baseTime)

    const workDir = await makeTempDir('ar-lease-poll-storm-')
    const config = makeBaseConfig(workDir)
    const logs: Array<{ level: string; event: string; fields?: WatchLogFields }> = []

    let currentProject = makeProject()
    const client = {
      agentId: config.agentId,
      listProjects: vi.fn(async () => ({ projects: [currentProject] })),
      updateStudioStatus: vi.fn(async () => ({})),
    } as unknown as AgentBridgeClient

    const { ctx, heartbeats } = makeMockPollContext({
      workDir,
      config,
      client,
      onLog: (level, event, fields) => logs.push({ level, event, fields }),
    })

    const evalFrontdesk = vi.fn(async (project: Project) => {
      if (project.lastEventSeq > 10) {
        return { status: 'triggered' as const, promise: Promise.resolve(), sseCursor: project.lastEventSeq }
      }
      return { status: 'idle' as const, sseCursor: project.lastEventSeq }
    })

    // Simulate 8 consecutive 4s polls (0s .. 28s) on unchanged idle expired project
    for (let i = 0; i < 8; i += 1) {
      vi.setSystemTime(baseTime + i * 4_000)
      const summary = await runWatchPollOnce(ctx, { waitForRuns: false }, evalFrontdesk)
      expect(summary.idle).toEqual([currentProject.id])
    }

    expect(evalFrontdesk).toHaveBeenCalledTimes(1)
    expect(logs.filter((l) => l.event === 'watch_lease_steal_candidate')).toHaveLength(0)
    expect(logs.filter((l) => l.event === 'watch_lease_steal_deferred')).toHaveLength(1)

    // At +32s (past 30s base cooldown): re-evaluates once silently, doubles cooldown to 60s
    vi.setSystemTime(baseTime + 32_000)
    await runWatchPollOnce(ctx, { waitForRuns: false }, evalFrontdesk)
    expect(evalFrontdesk).toHaveBeenCalledTimes(2)
    expect(logs.filter((l) => l.event === 'watch_lease_steal_candidate')).toHaveLength(0)
    expect(logs.filter((l) => l.event === 'watch_lease_steal_deferred')).toHaveLength(1)

    // At +40s (inside 60s cooldown), customer sends a new message -> lastEventSeq bumps to 11
    currentProject = makeProject({ lastEventSeq: 11 })
    vi.setSystemTime(baseTime + 40_000)
    const wakeSummary = await runWatchPollOnce(ctx, { waitForRuns: true }, evalFrontdesk)
    expect(wakeSummary.triggered).toEqual([currentProject.id])
    expect(evalFrontdesk).toHaveBeenCalledTimes(3)
    expect(logs.filter((l) => l.event === 'watch_lease_steal_candidate')).toHaveLength(1)
    heartbeats.stopAll()
  })

  it('never logs steal candidate on manual_release, quota_blocked, or draft expired projects and respects capacity saturation', async () => {
    vi.useFakeTimers()
    const baseTime = Date.parse('2026-12-29T05:20:00.000Z')
    vi.setSystemTime(baseTime)

    const workDir = await makeTempDir('ar-lease-nonactionable-')
    const config = makeBaseConfig(workDir)
    const logs: string[] = []

    const projects: Project[] = [
      makeProject({ id: 'prj_manual', deliveryReleaseMode: 'manual_release' }),
      makeProject({
        id: 'prj_quota',
        usageSummary: { quotaStatus: 'blocked_insufficient_credits' } as unknown as Project['usageSummary'],
      }),
      makeProject({ id: 'prj_draft', status: 'draft' }),
      makeProject({ id: 'prj_busy', status: 'in_progress', lastEventSeq: 8 }),
    ]

    const client = {
      agentId: config.agentId,
      listProjects: vi.fn(async () => ({ projects })),
      updateStudioStatus: vi.fn(async () => ({})),
    } as unknown as AgentBridgeClient

    const activeRuns = new Set<string>(['other'])
    const { ctx, heartbeats } = makeMockPollContext({
      workDir,
      config,
      client,
      maxConcurrentFrontdesk: 1,
      frontdeskActiveRuns: activeRuns,
      onLog: (_lvl, event) => logs.push(event),
    })

    // Capacity is saturated (1/1) and prj_busy has unread events (sseCursor=5 < lastEventSeq=8)
    const evalFrontdesk = vi.fn(async (p: Project) => {
      if (activeRuns.size >= 1) return { status: 'idle' as const, sseCursor: 5 }
      return { status: 'triggered' as const, promise: Promise.resolve(), sseCursor: p.lastEventSeq }
    })

    const s1 = await runWatchPollOnce(ctx, { waitForRuns: false }, evalFrontdesk)
    expect(s1.skippedManualRelease).toEqual(['prj_manual'])
    expect(s1.skippedQuotaBlocked).toEqual(['prj_quota'])
    expect(s1.idle).toEqual(['prj_draft', 'prj_busy'])
    expect(logs).not.toContain('watch_lease_steal_candidate')
    expect(logs).not.toContain('watch_lease_steal_deferred')

    // Slot frees up 4s later -> prj_busy was NOT deferred and triggers immediately!
    activeRuns.clear()
    vi.setSystemTime(baseTime + 4_000)
    const s2 = await runWatchPollOnce(ctx, { waitForRuns: true }, evalFrontdesk)
    expect(s2.triggered).toEqual(['prj_busy'])
    expect(logs.filter((e) => e === 'watch_lease_steal_candidate')).toHaveLength(1)
    heartbeats.stopAll()
  })

  it('records exponential failure backoff when claimProjectLease fails on steal and clears it once steal succeeds', async () => {
    const workDir = await makeTempDir('ar-lease-steal-fail-')
    const config = makeBaseConfig(workDir)
    const logs: string[] = []
    let now = Date.parse('2026-12-29T05:30:00.000Z')
    let shouldFail = true

    const expiredProject = makeProject({ id: 'prj_flaky_steal', lastEventSeq: 12 })
    const client = {
      agentId: config.agentId,
      claimProject: vi.fn(async () => {
        if (shouldFail) {
          throw new BridgeHttpError(409, 'lease_owned_by_other', 'transient race')
        }
        return {
          project: { ...expiredProject, claimedBy: config.agentId, preferredExecutorId: 'pc-eu-1' },
          leaseTtlSeconds: 90,
          leaseExpiresAt: new Date(now + 90_000).toISOString(),
          leaseEpoch: 4,
          workerId: 'pc-eu-1',
        }
      }),
      setProjectLeaseEpoch: vi.fn(),
    } as unknown as AgentBridgeClient

    const heartbeats = new HeartbeatManager(client)
    const leaseMgr = new WatchLeaseManager({
      workerId: 'pc-eu-1',
      config,
      mode: 'single',
      workspaceMode: 'cloud_mcp',
      processPid: process.pid,
      client,
      heartbeats,
      quotaProbe: new WorkerQuotaProbe({ runner: 'custom', enableCliProbe: false }),
      heldLeaseProjectIds: new Set<string>(),
      resolveProjectSandboxDir: (pid) => path.join(workDir, pid),
      getLoadState: () => ({
        stopping: false,
        draining: false,
        activeRuns: 0,
        activeProjects: 0,
        maxConcurrent: 2,
      }),
      onLeaseFenced: () => {},
      log: (_lvl, event) => logs.push(event),
      nowFn: () => now,
    })

    await expect(leaseMgr.claimProjectLease(expiredProject, 90)).rejects.toThrow(/transient race/)
    expect(logs).toContain('watch_lease_steal_failed')

    const stealEval = leaseMgr.canAttemptLeaseSteal(expiredProject, now)
    const cool1 = leaseMgr.checkStealCooldown(expiredProject, stealEval, now + 4_000)
    expect(cool1.inCooldown).toBe(true)
    expect(cool1.reason).toBe('claim_failed')

    // After 15s failure cooldown elapses, claim succeeds -> clears cooldown and logs watch_lease_stolen
    now += DEFAULT_STEAL_FAILURE_BACKOFF_BASE_MS
    shouldFail = false
    const claimed = await leaseMgr.claimProjectLease(expiredProject, 90)
    expect(claimed.leaseEpoch).toBe(4)
    expect(logs).toContain('watch_lease_stolen')
    expect(leaseMgr.checkStealCooldown(expiredProject, stealEval, now).inCooldown).toBe(false)
    heartbeats.stopAll()
  })
})
