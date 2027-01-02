// Autonomous Local Fulfillment Daemon (`agent-bridge watch`) for AgentRouter Business Containers (ABP v1).
// Cohesive runtime subsystems live under `./watch/*`; this facade preserves 100% backward-compatible
// exports and hosts `AgentWatchDaemon` (Dual-Lane Frontdesk + Worker + Two-Layer Handoff Memory).
import type { ChildProcess } from 'node:child_process'
import { appendFile, mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  isProjectQuotaBlocked,
  resolveCliStreamProfile,
  type BridgeAgentProfileResponse,
  type CliStreamProfile,
  type PlatformSignal,
  type Project,
} from '@agentrouter-top/container-protocol'
import { AgentBridgeClient, BridgeHttpError } from './client.ts'
import { TurnEdgeBudget, redactSecrets } from './edge-filter.ts'
import { HeartbeatManager } from './heartbeat.ts'
import { getProjectSandboxDir, type SandboxDirOptions } from './sandbox.ts'
import {
  StoreExecutorHeartbeatReporter,
  resolveStoreHeartbeatConfig,
} from './store-heartbeat.ts'
import {
  extractAgyTranscriptSteps,
  getAgyTranscriptPath,
  resolveAgyAppDataDir,
} from './subagent-tree.ts'
import type {
  FrontdeskTurnParams,
  ProjectTeamRuntimeState,
  WatchDaemonContext,
  WatchDaemonMutableState,
  WatchLogFields,
  WatchLogLevel,
} from './watch/daemon-context.ts'
import {
  cleanupStaleOwnDrainMarkers,
  consumePromoteGate,
  DRAIN_POLL_INTERVAL_MS,
  isProcessAlive,
} from './watch/drain.ts'
import {
  checkDrainMarkerOnce,
  performDrain,
  performShutdownCleanup,
  startDrainMarkerPoller,
  stopDrainMarkerPoller,
} from './watch/drain-lifecycle-runtime.ts'
import { evaluateProjectFrontdesk } from './watch/frontdesk-eval-runtime.ts'
import { executeFrontdeskOrSingleTurn } from './watch/frontdesk-turn-runtime.ts'
import { resolveWatchExecutorId } from './watch/handoff.ts'
import { ImSenderContextTracker } from './watch/im-context.ts'
import { WatchLeaseManager } from './watch/lease-manager.ts'
import { runWatchPollOnce } from './watch/poll-cycle-runtime.ts'
import {
  buildStoreHeartbeatSnapshot,
  ensureAgentProfileSynced as syncAgentProfile,
  ensureCatalogLoaded,
} from './watch/profile-lease-runtime.ts'
import { SandboxdClient } from './watch/sandboxd-client.ts'
import {
  ensurePlatformReplyCursorLoaded,
  ensurePlatformReplySseSubscription,
  ensureSseSubscription,
  handleIncomingMeshSignal as processMeshSignal,
  handleIncomingPlatformReplySignal as processPlatformReplySignal,
  isProjectDrainingOnPeer,
  stopAllSseSubscriptions,
} from './watch/sse-signal-runtime.ts'
import { sleep } from './watch/state.ts'
import type { SwarmBoardRelay } from './watch/swarm-board-relay.ts'
import {
  DEFAULT_FRONTDESK_AGY_MODEL,
  DEFAULT_MAX_CONCURRENT_WORKERS,
  DEFAULT_MAX_SPECIALISTS_PER_PROJECT,
  DEFAULT_WORKER_AGY_MODEL,
  TERMINAL_PROJECT_STATUSES,
  type AgentWatchDaemonOptions,
  type WatchConfig,
  type WatchMode,
  type WatchPollSummary,
  type WatchRunnerExecutor,
  type WatchWorkspaceMode,
} from './watch/types.ts'
import type { DirtyUsageReportEntry } from './watch/usage-metering.ts'
import {
  enqueueAndPersistDirtyUsageReports as enqueueDirtyUsage,
  flushDirtyUsageReports as flushDirtyUsage,
} from './watch/usage-queue-runtime.ts'
import { AgyWarmFrontdeskPool } from './watch/warm-pool.ts'
import { WorkerQuotaProbe } from './watch/worker-quota-probe.ts'
import { maybeLaunchPendingWorker } from './watch/worker-launch-runtime.ts'

export {
  extractAgyTranscriptSteps,
  getAgyTranscriptPath,
  redactSecrets,
  resolveAgyAppDataDir,
}
export * from './watch/types.ts'
export * from './watch/entitlements-effort.ts'
export * from './watch/runner-command.ts'
export * from './watch/warm-pool.ts'
export * from './watch/state.ts'
export * from './watch/drain.ts'
export * from './watch/bundle-ssrf.ts'
export * from './watch/voice.ts'
export * from './watch/handoff.ts'
export * from './watch/session-handoff.ts'
export * from './watch/platform-reply-inbox.ts'
export * from './watch/mesh-inbox.ts'
export * from './watch/mesh-runtime.ts'
export * from './watch/prompt-safety.ts'
export * from './watch/prompt-builders.ts'
export * from './watch/slash-isolation.ts'
export * from './watch/swarm-board-relay.ts'
export * from './watch/workspace-pack.ts'
export * from './watch/workspace-agents-md.ts'
export * from './watch/workspace-skills.ts'
export * from './watch/upload-soft-hint.ts'
export * from './watch/meeting-handoff-hint.ts'
export * from './watch/im-context.ts'
export * from './watch/usage-metering.ts'
export * from './watch/worker-quota-probe.ts'
export * from './watch/lease-manager.ts'
export * from './watch/sandboxd-client.ts'

export class AgentWatchDaemon {
  private readonly config: WatchConfig
  private readonly mode: WatchMode
  private readonly workspaceMode: WatchWorkspaceMode
  private readonly emitCoordinatorReceipts: boolean
  private readonly client: AgentBridgeClient
  private readonly heartbeats: HeartbeatManager
  private readonly ownsHeartbeats: boolean
  private readonly storeHeartbeat: StoreExecutorHeartbeatReporter | null
  private readonly storeHeartbeatMissingEnv: string[]
  private readonly customRunnerExecutor?: WatchRunnerExecutor
  private readonly fetchImpl?: typeof fetch
  private readonly bundleLookupFn?: (
    hostname: string,
  ) => Promise<Array<{ address: string; family: number }>>
  private readonly warmFrontdeskPool: AgyWarmFrontdeskPool
  private readonly quotaProbe: WorkerQuotaProbe
  private readonly leaseManager: WatchLeaseManager
  private readonly sandboxdClient: SandboxdClient | null
  private readonly imContextTracker = new ImSenderContextTracker()
  private readonly logToStdout: boolean
  private readonly baseRetryMs: number
  private readonly sseBaseReconnectMs: number
  private readonly onLog?: (line: string) => void

  // Strictly separated per-project concurrency locks so Lane 1 (Frontdesk) is NEVER blocked by Lane 2 (Worker)
  private readonly frontdeskActiveRuns = new Set<string>()
  private readonly frontdeskRunPromises = new Map<string, Promise<void>>()
  private readonly frontdeskEvaluating = new Set<string>()
  private readonly frontdeskPendingRecheck = new Set<string>()

  private readonly workerActiveJobs = new Map<string, Set<string>>()
  private readonly workerRunPromises = new Map<string, Promise<void>>()
  private readonly activeNotesBaseline = new Map<string, string>()
  private readonly activeWaveJobs = new Map<string, Map<string, 'writers' | 'qa' | 'assemble'>>()
  private readonly activeWaveAnnotations = new Map<string, Set<string>>()
  private readonly teamRuntimeStates = new Map<string, ProjectTeamRuntimeState>()

  private readonly activeChildren = new Map<string, ChildProcess>()
  private readonly activeTurnControllers = new Map<string, Set<AbortController>>()
  private readonly activeSwarmRelays = new Map<string, SwarmBoardRelay>()
  private readonly teamworkMilestoneKeys = new Map<string, Set<string>>()
  private readonly frontdeskRetryState = new Map<string, { failures: number; nextRetryAt: number }>()
  private readonly workerRetryState = new Map<string, { failures: number; nextRetryAt: number }>()
  private readonly stateMutexes = new Map<string, Promise<void>>()
  private readonly knownProjects = new Map<string, Project>()
  private readonly dirtyUsageProjects = new Map<string, DirtyUsageReportEntry[]>()
  private readonly pendingUsageMutexes = new Map<string, Promise<void>>()
  private readonly usageCatchupPriorityProjects = new Set<string>()
  private readonly usageCatchupActiveProjects = new Set<string>()
  private readonly loadedPendingUsageProjects = new Set<string>()
  private readonly previouslyDrainingProjects = new Set<string>()
  private readonly activeTurnBudgets = new Map<string, TurnEdgeBudget>()
  private readonly sseSubscriptions = new Map<
    string,
    { controller: AbortController; promise: Promise<void> }
  >()
  private readonly secretsToRedact: string[]
  private readonly baseSecretsCount: number

  private readonly rt: WatchDaemonMutableState
  private readonly processPid: number
  private readonly drainPollIntervalMs: number
  private readonly isProcessAliveFn: (pid: number) => boolean
  private logQueue: Promise<void> = Promise.resolve()
  private logDirReady = false
  private readonly executorId: string
  private readonly handledLowRatingIds = new Set<string>()
  private readonly pendingHandoffUpdates = new Set<Promise<void>>()
  private readonly pendingSseWakeups = new Set<Promise<void>>()
  private readonly heldLeaseProjectIds = new Set<string>()
  private readonly affinityWakeupTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly ctx: WatchDaemonContext

  constructor(options: AgentWatchDaemonOptions) {
    this.config = options.config
    this.executorId = resolveWatchExecutorId(options.config)
    this.mode = options.config.mode ?? 'dual'
    this.workspaceMode = options.config.workspaceMode ?? 'cloud_mcp'
    this.emitCoordinatorReceipts = Boolean(options.config.emitCoordinatorReceipts)
    this.secretsToRedact = [
      options.config.token,
      options.config.storeTelemetryToken ?? '',
      options.config.sandboxd?.tokenSecret ?? '',
    ].filter(Boolean)
    this.baseSecretsCount = this.secretsToRedact.length

    this.rt = {
      containerCache: null,
      catalogAttempted: false,
      agentProfileCache: null,
      agentProfileAttempted: false,
      effectiveIsolationProfileId: options.config.isolationProfileId,
      effectiveFrontdeskModel: options.config.frontdeskModel,
      effectiveWorkerModel: options.config.workerModel,
      effectiveMaxSpecialistsPerProject: Math.max(
        1,
        options.config.maxConcurrentSpecialistsPerProject ?? DEFAULT_MAX_SPECIALISTS_PER_PROJECT,
      ),
      profileInstructionsFile: undefined,
      profileInstructionsText: null,
      stopController: null,
      pollSleepController: null,
      stopping: false,
      draining: false,
      standbyNotPromoted: false,
      drainPromise: null,
      shutdownCleanupPromise: null,
      drainPollTimer: null,
      workerHeartbeatTimer: null,
      drainCheckInFlight: false,
      activeDrainMarkerPath: null,
      startedAtMs: Date.now(),
      peerDrainingCache: null,
      sseEnabled: false,
      lastBridgeLatencyMs: null,
      lastPollError: null,
      lastWorkerError: null,
      cumulativeEdgeFilteredBytesSaved: 0,
      lastSubagentRunsCount: 0,
      platformReplyCursor: 0,
      platformReplyCursorInitialized: false,
      platformReplySseSubscription: null,
      platformReplyScopedMode: false,
      projectSignalSseSubscriptions: new Map(),
      projectSignalCursors: new Map(),
      lastUsageCatchupSweepAt: 0,
      usageCatchupCursorIndex: 0,
      workerLaunchQueue: Promise.resolve(),
    }

    this.quotaProbe =
      options.quotaProbe ??
      new WorkerQuotaProbe({
        runner: options.config.runner,
        agyBin: options.config.agyBin,
        enableCliProbe:
          options.config.runner === 'agy' &&
          !options.runnerExecutor &&
          (process.env.VITEST !== 'true' || options.config.quotaProbeIntervalMs !== undefined),
        probeIntervalMs: options.config.quotaProbeIntervalMs,
        defaultCooldownMs: options.config.cooldownDurationMs,
        soft5hTokenBudget: options.config.soft5hTokenBudget,
        quotaPctOverride: options.config.quotaPctOverride,
        quotaProbeCmd: options.config.quotaProbeCmd,
      })

    const resolvedSandboxdConfig =
      options.config.sandboxd ??
      (options.sandboxdClient ? options.sandboxdClient.config : undefined)
    if (resolvedSandboxdConfig && !this.config.sandboxd) {
      this.config.sandboxd = resolvedSandboxdConfig
    }
    this.sandboxdClient =
      options.sandboxdClient !== undefined
        ? options.sandboxdClient
        : resolvedSandboxdConfig?.enabled
          ? new SandboxdClient({
              config: resolvedSandboxdConfig,
              fetchImpl: options.fetchImpl,
            })
          : null

    this.fetchImpl = options.fetchImpl
    this.bundleLookupFn = options.bundleLookupFn
    this.client =
      options.client ??
      new AgentBridgeClient({
        baseUrl: options.config.url,
        token: options.config.token,
        agentId: options.config.agentId,
        executorId: this.executorId,
        workerId: this.executorId,
      })
    if (typeof this.client.setExecutorLoadProvider === 'function') {
      this.client.setExecutorLoadProvider(
        () => {
          const qSnap = this.quotaProbe.getSnapshot()
          return {
            executorId: this.executorId,
            workerId: this.executorId,
            // In dual mode, customer turns enter through Frontdesk slots: report Frontdesk intake
            // capacity so Frontdesk saturation triggers instant 0ms peer failover instead of stalling.
            activeRuns:
              this.mode === 'dual'
                ? this.frontdeskActiveRuns.size
                : this.frontdeskActiveRuns.size + this.getTotalActiveWorkerJobs(),
            maxConcurrent:
              this.mode === 'dual' ? this.maxConcurrentFrontdesk : this.config.maxConcurrentRuns,
            status: this.rt.stopping
              ? 'offline'
              : this.rt.draining
                ? 'draining'
                : qSnap.status,
            quotaHeadroomPct: qSnap.quotaHeadroomPct,
            draining: this.rt.draining,
            cooldownUntil: qSnap.cooldownUntil,
          }
        },
        this.executorId,
      )
    }
    if (typeof this.client.setOnStaleLeaseEpoch === 'function') {
      this.client.setOnStaleLeaseEpoch((projectId, err) => {
        this.leaseManager.handleLeaseFenced(projectId, err, 'stale_lease_epoch')
      })
    }
    this.ownsHeartbeats = !options.heartbeats
    this.heartbeats =
      options.heartbeats ??
      new HeartbeatManager(this.client, {
        onRenewed: (projectId, res) => {
          void this.leaseManager.recordLeaseRenewal(projectId, res)
        },
        onLeaseLost: (projectId, err) => {
          this.leaseManager.handleLeaseFenced(projectId, err, 'heartbeat_lease_lost')
        },
        onError: (projectId, err) => {
          const msg = err instanceof Error ? err.message : String(err)
          this.log('WARN', 'heartbeat_error', { projectId, error: msg })
          if (err instanceof BridgeHttpError && err.status === 409) {
            this.heartbeats.stop(projectId)
          }
        },
      })

    this.leaseManager = new WatchLeaseManager({
      workerId: this.executorId,
      machineLabel: options.config.machineLabel ?? options.config.executorDisplayName,
      workerTier: options.config.workerTier,
      config: this.config,
      mode: this.mode,
      workspaceMode: this.workspaceMode,
      processPid:
        typeof options.processPid === 'number' &&
        Number.isInteger(options.processPid) &&
        options.processPid > 0
          ? options.processPid
          : process.pid,
      client: this.client,
      heartbeats: this.heartbeats,
      quotaProbe: this.quotaProbe,
      sandboxdClient: this.sandboxdClient,
      heldLeaseProjectIds: this.heldLeaseProjectIds,
      resolveProjectSandboxDir: (projectId) => this.resolveProjectSandboxDir(projectId),
      getLoadState: () => ({
        stopping: this.rt.stopping,
        draining: this.rt.draining,
        activeRuns:
          this.mode === 'dual'
            ? this.frontdeskActiveRuns.size
            : this.frontdeskActiveRuns.size + this.getTotalActiveWorkerJobs(),
        activeProjects: this.getActiveRuns().length,
        maxConcurrent:
          this.mode === 'dual' ? this.maxConcurrentFrontdesk : this.config.maxConcurrentRuns,
      }),
      onLeaseFenced: (projectId, reason) => {
        this.abortProjectRuns(projectId, reason)
      },
      onLeaseTokenIssued: (_projectId, leaseToken) => {
        this.registerSecretToRedact(leaseToken)
      },
      log: (level, event, fields) => this.log(level, event, fields),
    })
    this.customRunnerExecutor = options.runnerExecutor
    this.warmFrontdeskPool = new AgyWarmFrontdeskPool({
      config: options.config,
      secretsToRedact: this.secretsToRedact,
      onLog: (level, event, fields) => this.log(level, event, fields),
    })
    this.logToStdout = options.logToStdout ?? true
    this.baseRetryMs = options.baseRetryMs ?? 30_000
    this.sseBaseReconnectMs = options.sseBaseReconnectMs ?? 1_000
    this.processPid =
      typeof options.processPid === 'number' &&
      Number.isInteger(options.processPid) &&
      options.processPid > 0
        ? options.processPid
        : process.pid
    this.drainPollIntervalMs = Math.max(
      25,
      options.drainPollIntervalMs ?? DRAIN_POLL_INTERVAL_MS,
    )
    this.isProcessAliveFn = options.isProcessAliveFn ?? isProcessAlive
    this.onLog = options.onLog

    if (options.storeHeartbeatReporter) {
      this.storeHeartbeat = options.storeHeartbeatReporter
      this.storeHeartbeatMissingEnv = []
    } else {
      const resolvedStoreHb = resolveStoreHeartbeatConfig({
        apiUrl: options.config.storeApiUrl,
        projectId: options.config.storeProjectId,
        telemetryToken: options.config.storeTelemetryToken,
        appId: options.config.storeAppId,
        nodeId: options.config.executorNodeId,
        displayName: options.config.executorDisplayName,
        intervalMs: options.config.storeHeartbeatIntervalMs,
      })
      this.storeHeartbeatMissingEnv = resolvedStoreHb.missing
      this.storeHeartbeat = resolvedStoreHb.config
        ? new StoreExecutorHeartbeatReporter({
            config: resolvedStoreHb.config,
            getSnapshot: () => buildStoreHeartbeatSnapshot(this.ctx),
            defaultNodeId: os.hostname() || options.config.agentId,
            defaultDisplayName: os.hostname() || options.config.agentId,
            fetchImpl: this.fetchImpl,
            secretsToRedact: this.secretsToRedact,
            onLog: (level, event, fields) =>
              this.log(level, event, { ...fields, pid: this.processPid }),
          })
        : null
    }

    this.ctx = {
      config: this.config,
      mode: this.mode,
      workspaceMode: this.workspaceMode,
      emitCoordinatorReceipts: this.emitCoordinatorReceipts,
      executorId: this.executorId,
      client: this.client,
      heartbeats: this.heartbeats,
      ownsHeartbeats: this.ownsHeartbeats,
      storeHeartbeat: this.storeHeartbeat,
      storeHeartbeatMissingEnv: this.storeHeartbeatMissingEnv,
      customRunnerExecutor: this.customRunnerExecutor,
      fetchImpl: this.fetchImpl,
      bundleLookupFn: this.bundleLookupFn,
      warmFrontdeskPool: this.warmFrontdeskPool,
      quotaProbe: this.quotaProbe,
      leaseManager: this.leaseManager,
      sandboxdClient: this.sandboxdClient,
      imContextTracker: this.imContextTracker,
      baseRetryMs: this.baseRetryMs,
      sseBaseReconnectMs: this.sseBaseReconnectMs,
      processPid: this.processPid,
      drainPollIntervalMs: this.drainPollIntervalMs,
      isProcessAliveFn: this.isProcessAliveFn,
      secretsToRedact: this.secretsToRedact,
      frontdeskActiveRuns: this.frontdeskActiveRuns,
      frontdeskRunPromises: this.frontdeskRunPromises,
      frontdeskEvaluating: this.frontdeskEvaluating,
      frontdeskPendingRecheck: this.frontdeskPendingRecheck,
      workerActiveJobs: this.workerActiveJobs,
      workerRunPromises: this.workerRunPromises,
      activeNotesBaseline: this.activeNotesBaseline,
      activeWaveJobs: this.activeWaveJobs,
      activeWaveAnnotations: this.activeWaveAnnotations,
      teamRuntimeStates: this.teamRuntimeStates,
      activeChildren: this.activeChildren,
      activeTurnControllers: this.activeTurnControllers,
      activeSwarmRelays: this.activeSwarmRelays,
      teamworkMilestoneKeys: this.teamworkMilestoneKeys,
      frontdeskRetryState: this.frontdeskRetryState,
      workerRetryState: this.workerRetryState,
      stateMutexes: this.stateMutexes,
      knownProjects: this.knownProjects,
      dirtyUsageProjects: this.dirtyUsageProjects,
      pendingUsageMutexes: this.pendingUsageMutexes,
      usageCatchupPriorityProjects: this.usageCatchupPriorityProjects,
      usageCatchupActiveProjects: this.usageCatchupActiveProjects,
      loadedPendingUsageProjects: this.loadedPendingUsageProjects,
      previouslyDrainingProjects: this.previouslyDrainingProjects,
      activeTurnBudgets: this.activeTurnBudgets,
      sseSubscriptions: this.sseSubscriptions,
      handledLowRatingIds: this.handledLowRatingIds,
      pendingHandoffUpdates: this.pendingHandoffUpdates,
      pendingSseWakeups: this.pendingSseWakeups,
      heldLeaseProjectIds: this.heldLeaseProjectIds,
      affinityWakeupTimers: this.affinityWakeupTimers,
      rt: this.rt,
      log: (level, event, fields) => this.log(level, event, fields),
      getSandboxOptions: () => this.getSandboxOptions(),
      resolveProjectSandboxDir: (projectId) => this.resolveProjectSandboxDir(projectId),
      getProjectActiveWorkerCount: (projectId) => this.getProjectActiveWorkerCount(projectId),
      getTotalActiveWorkerJobs: () => this.getTotalActiveWorkerJobs(),
      addActiveWorkerJob: (projectId, dispatchId) => this.addActiveWorkerJob(projectId, dispatchId),
      removeActiveWorkerJob: (projectId, dispatchId) =>
        this.removeActiveWorkerJob(projectId, dispatchId),
      getActiveRuns: () => this.getActiveRuns(),
      getEffectiveCliStreamProfile: () => this.getEffectiveCliStreamProfile(),
      getClientTrafficStats: () => this.getClientTrafficStats(),
      resolveProjectTurnBudget: (projectId, laneKey) =>
        this.resolveProjectTurnBudget(projectId, laneKey),
      getMaxConcurrentFrontdesk: () => this.maxConcurrentFrontdesk,
      getMaxConcurrentWorkers: () => this.maxConcurrentWorkers,
      getMaxConcurrentSpecialistsPerProject: () => this.maxConcurrentSpecialistsPerProject,
      scheduleDeferredSseWakeup: (projectId) => this.scheduleDeferredSseWakeup(projectId),
      enqueueHandoffSummaryUpdate: (fn) => this.enqueueHandoffSummaryUpdate(fn),
      scheduleAffinityWakeup: (projectId, delayMs) =>
        this.scheduleAffinityWakeup(projectId, delayMs),
      clearAffinityWakeup: (projectId) => this.clearAffinityWakeup(projectId),
      clearAllAffinityWakeups: () => this.clearAllAffinityWakeups(),
      triggerSseWakeup: (projectId) => this.handleSseWakeup(projectId),
      abortProjectRuns: (projectId, reason) => this.abortProjectRuns(projectId, reason),
      sendWorkerHeartbeatNow: (statusOverride) => this.sendWorkerHeartbeatNow(statusOverride),
      reportUpstreamRateLimit429: (retryAfterMs, source) =>
        this.reportUpstreamRateLimit429(retryAfterMs, source),
    }
  }

  private registerSecretToRedact(secret: string): void {
    const clean = secret.trim()
    if (!clean || clean.length < 4) return
    if (this.secretsToRedact.includes(clean)) return
    this.secretsToRedact.push(clean)
    const maxDynamicSecrets = 64
    while (this.secretsToRedact.length > this.baseSecretsCount + maxDynamicSecrets) {
      this.secretsToRedact.splice(this.baseSecretsCount, 1)
    }
  }

  private getSandboxOptions(): SandboxDirOptions {
    return {
      isolationProfileId: this.rt.effectiveIsolationProfileId,
      strictIsolation: this.config.strictIsolation,
    }
  }

  private resolveProjectSandboxDir(projectId: string): string {
    return getProjectSandboxDir(this.config.workDir, projectId, this.getSandboxOptions())
  }

  private getProjectActiveWorkerCount(projectId: string): number {
    return this.workerActiveJobs.get(projectId)?.size ?? 0
  }

  private getTotalActiveWorkerJobs(): number {
    let total = 0
    for (const set of this.workerActiveJobs.values()) {
      total += set.size
    }
    return total
  }

  private addActiveWorkerJob(projectId: string, dispatchId: string): void {
    let set = this.workerActiveJobs.get(projectId)
    if (!set) {
      set = new Set()
      this.workerActiveJobs.set(projectId, set)
    }
    const prevSize = set.size
    set.add(dispatchId)
    if (set.size !== prevSize) {
      this.storeHeartbeat?.notifyTransition('worker_start')
    }
  }

  private removeActiveWorkerJob(projectId: string, dispatchId: string): void {
    const set = this.workerActiveJobs.get(projectId)
    if (!set) return
    const removed = set.delete(dispatchId)
    if (set.size === 0) {
      this.workerActiveJobs.delete(projectId)
    }
    if (removed) {
      this.storeHeartbeat?.notifyTransition('worker_finish')
    }
  }

  getEffectiveCliStreamProfile(): CliStreamProfile {
    return resolveCliStreamProfile(
      this.rt.agentProfileCache?.cliStreamProfile ??
        this.rt.containerCache?.agentProfile?.cliStreamProfile ??
        { tier: 'L2' },
    )
  }

  private getClientTrafficStats(): { bytesIn: number; bytesOut: number } {
    if (typeof this.client.getTrafficStats === 'function') {
      return this.client.getTrafficStats()
    }
    return { bytesIn: 0, bytesOut: 0 }
  }

  private resolveProjectTurnBudget(projectId: string, laneKey?: string): TurnEdgeBudget {
    if (laneKey) {
      const keyed = this.activeTurnBudgets.get(`${projectId}:${laneKey}`)
      if (keyed) return keyed
    }
    const existing = this.activeTurnBudgets.get(projectId)
    if (existing) return existing
    return new TurnEdgeBudget(this.getEffectiveCliStreamProfile().maxPayloadBytesPerTurn)
  }

  private get maxConcurrentFrontdesk(): number {
    return Math.max(
      1,
      this.config.maxConcurrentFrontdesk ??
        (this.mode === 'dual'
          ? Math.max(6, this.config.maxConcurrentRuns * 2)
          : this.config.maxConcurrentRuns),
    )
  }

  private get maxConcurrentWorkers(): number {
    return Math.max(1, this.config.maxConcurrentWorkers ?? DEFAULT_MAX_CONCURRENT_WORKERS)
  }

  private get maxConcurrentSpecialistsPerProject(): number {
    return this.rt.effectiveMaxSpecialistsPerProject
  }

  getActiveRuns(): string[] {
    const combined = new Set<string>([...this.frontdeskActiveRuns, ...this.getWorkerActiveRuns()])
    return [...combined]
  }

  getFrontdeskActiveRuns(): string[] {
    return [...this.frontdeskActiveRuns]
  }

  getWorkerActiveRuns(): string[] {
    return [...this.workerActiveJobs.entries()]
      .filter(([, set]) => set.size > 0)
      .map(([projectId]) => projectId)
  }

  getWorkerActiveJobIds(projectId: string): string[] {
    return [...(this.workerActiveJobs.get(projectId) ?? [])]
  }

  getEffectiveProfileSettings(): {
    isolationProfileId: string | undefined
    frontdeskModel: string | undefined
    workerModel: string | undefined
    maxConcurrentSpecialistsPerProject: number
    profileInstructionsFile: string | undefined
  } {
    return {
      isolationProfileId: this.rt.effectiveIsolationProfileId,
      frontdeskModel: this.rt.effectiveFrontdeskModel,
      workerModel: this.rt.effectiveWorkerModel,
      maxConcurrentSpecialistsPerProject: this.rt.effectiveMaxSpecialistsPerProject,
      profileInstructionsFile: this.rt.profileInstructionsFile,
    }
  }

  getActiveSseProjects(): string[] {
    return [...this.sseSubscriptions.keys()]
  }

  isPlatformReplySseActive(): boolean {
    return (
      this.rt.platformReplySseSubscription !== null ||
      (this.rt.projectSignalSseSubscriptions?.size ?? 0) > 0
    )
  }

  getPlatformReplyCursor(): number {
    return this.rt.platformReplyCursor
  }

  getWarmFrontdeskProjects(): string[] {
    return this.warmFrontdeskPool.getWarmProjectIds()
  }

  isDraining(): boolean {
    return this.rt.draining
  }

  getWorkerId(): string {
    return this.executorId
  }

  getQuotaProbe(): WorkerQuotaProbe {
    return this.quotaProbe
  }

  getLeaseManager(): WatchLeaseManager {
    return this.leaseManager
  }

  getSandboxdClient(): SandboxdClient | null {
    return this.sandboxdClient
  }

  abortProjectRuns(projectId: string, reason: string): void {
    this.heartbeats.stop(projectId)
    this.heldLeaseProjectIds.delete(projectId)
    if (typeof this.client.clearProjectLeaseEpoch === 'function') {
      this.client.clearProjectLeaseEpoch(projectId)
    }
    this.warmFrontdeskPool.closeProject(projectId)

    const controllers = this.activeTurnControllers.get(projectId)
    let abortedControllers = 0
    if (controllers) {
      for (const ctrl of [...controllers]) {
        if (!ctrl.signal.aborted) {
          ctrl.abort(new Error(`Aborted zombie run for ${projectId}: ${reason}`))
          abortedControllers += 1
        }
      }
    }

    let killedChildren = 0
    for (const [key, child] of [...this.activeChildren.entries()]) {
      if (key.includes(`:${projectId}:`)) {
        try {
          child.kill('SIGTERM')
          killedChildren += 1
        } catch {
          // ignore
        }
      }
    }

    this.log('WARN', 'zombie_run_aborted_stale_lease', {
      projectId,
      workerId: this.executorId,
      reason: reason.slice(0, 200),
      abortedControllers,
      killedChildren,
    })
  }

  async sendWorkerHeartbeatNow(
    statusOverride?: 'online' | 'draining' | 'cooldown' | 'offline',
  ): Promise<void> {
    await this.leaseManager.sendWorkerHeartbeat(statusOverride)
  }

  async reportUpstreamRateLimit429(retryAfterMs?: number, source?: string): Promise<void> {
    const cooldownUntil = this.quotaProbe.recordRateLimit429(retryAfterMs)
    this.log('WARN', 'worker_rate_limit_cooldown', {
      workerId: this.executorId,
      cooldownUntil,
      source: source ?? 'runner',
    })
    await this.sendWorkerHeartbeatNow('cooldown')
  }

  private startWorkerHeartbeatTimer(): void {
    this.leaseManager.startWorkerHeartbeatLoop()
  }

  private stopWorkerHeartbeatTimer(): void {
    this.leaseManager.stopWorkerHeartbeatLoop()
    if (this.rt.workerHeartbeatTimer) {
      clearInterval(this.rt.workerHeartbeatTimer)
      this.rt.workerHeartbeatTimer = null
    }
  }

  async waitForIdle(): Promise<void> {
    while (
      this.frontdeskRunPromises.size > 0 ||
      this.workerRunPromises.size > 0 ||
      this.pendingHandoffUpdates.size > 0 ||
      this.pendingSseWakeups.size > 0
    ) {
      const batch = [
        ...this.frontdeskRunPromises.values(),
        ...this.workerRunPromises.values(),
        ...this.pendingHandoffUpdates.values(),
        ...this.pendingSseWakeups.values(),
      ]
      await Promise.allSettled(batch)
    }
  }

  private scheduleDeferredSseWakeup(projectId: string): void {
    const task = this.handleSseWakeup(projectId)
      .catch(() => {})
      .finally(() => {
        this.pendingSseWakeups.delete(task)
      })
    this.pendingSseWakeups.add(task)
  }

  private enqueueHandoffSummaryUpdate(fn: () => Promise<void>): void {
    const task = Promise.resolve()
      .then(fn)
      .catch(() => {})
      .finally(() => {
        this.pendingHandoffUpdates.delete(task)
      })
    this.pendingHandoffUpdates.add(task)
  }

  private scheduleAffinityWakeup(projectId: string, delayMs: number): void {
    this.clearAffinityWakeup(projectId)
    if (this.rt.stopping || this.rt.draining) return
    const clampedDelay = Math.max(50, Math.min(10_000, delayMs))
    const timer = setTimeout(() => {
      this.affinityWakeupTimers.delete(projectId)
      if (this.rt.stopping || this.rt.draining) return
      // Guard against OS/libuv timer slack firing 1-15ms before Date.now() reaches nextRetryAt,
      // which would otherwise cause evaluateProjectFrontdesk() to silently drop the wakeup.
      const retry = this.frontdeskRetryState.get(projectId)
      if (retry && retry.failures === 0) {
        const remaining = retry.nextRetryAt - Date.now()
        if (remaining > 50) {
          this.scheduleAffinityWakeup(projectId, remaining)
          return
        }
        this.frontdeskRetryState.delete(projectId)
      }
      void this.handleSseWakeup(projectId)
    }, clampedDelay + 15)
    timer.unref?.()
    this.affinityWakeupTimers.set(projectId, timer)
  }

  private clearAffinityWakeup(projectId: string): void {
    const existing = this.affinityWakeupTimers.get(projectId)
    if (existing) {
      clearTimeout(existing)
      this.affinityWakeupTimers.delete(projectId)
    }
  }

  private clearAllAffinityWakeups(): void {
    for (const [projectId, timer] of [...this.affinityWakeupTimers.entries()]) {
      clearTimeout(timer)
      this.affinityWakeupTimers.delete(projectId)
    }
  }

  private getLogFilePath(): string | null {
    if (this.config.logFile === '') return null
    return this.config.logFile ?? path.join(this.config.workDir, 'watch.log')
  }

  private log(level: WatchLogLevel, event: string, fields: WatchLogFields = {}): void {
    const parts: string[] = [`[${new Date().toISOString()}]`, `[${level}]`, event]
    for (const [key, val] of Object.entries(fields)) {
      if (val === undefined) continue
      const str = String(val).replace(/\s+/g, ' ').trim()
      parts.push(`${key}=${str.includes(' ') ? JSON.stringify(str) : str}`)
    }
    const safeLine = redactSecrets(parts.join(' '), this.secretsToRedact)

    if (this.logToStdout) {
      process.stdout.write(`${safeLine}\n`)
    }
    this.onLog?.(safeLine)

    const logFile = this.getLogFilePath()
    if (logFile) {
      this.logQueue = this.logQueue
        .then(async () => {
          if (!this.logDirReady) {
            await mkdir(path.dirname(logFile), { recursive: true })
            this.logDirReady = true
          }
          await appendFile(logFile, `${safeLine}\n`, 'utf8')
        })
        .catch(() => {
          // Never crash watch loop on non-fatal log append failures
        })
    }
  }

  async flushLogs(): Promise<void> {
    await this.logQueue
  }

  async ensureAgentProfileSynced(): Promise<BridgeAgentProfileResponse | null> {
    return syncAgentProfile(this.ctx)
  }

  // Preserved private wrappers for white-box concurrency & red-team tests
  private async enqueueAndPersistDirtyUsageReports(
    projectId: string,
    entries: readonly DirtyUsageReportEntry[],
  ): Promise<void> {
    await enqueueDirtyUsage(this.ctx, projectId, entries)
  }

  private async flushDirtyUsageReports(
    drainingOtherProjects: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    await flushDirtyUsage(this.ctx, drainingOtherProjects)
  }

  async handleIncomingPlatformReplySignal(
    signal: PlatformSignal,
    options: { deferSchedule?: boolean } = {},
  ): Promise<{ status: string; dedupeKey?: string }> {
    return processPlatformReplySignal(this.ctx, signal, options)
  }

  async handleIncomingMeshSignal(
    signal: PlatformSignal,
    options: { deferSchedule?: boolean } = {},
  ): Promise<{ status: string; dedupeKey?: string }> {
    return processMeshSignal(this.ctx, signal, options)
  }

  private async handleSseWakeup(projectId: string): Promise<void> {
    if (this.rt.stopping || this.rt.draining) return
    if (await isProjectDrainingOnPeer(this.ctx, projectId)) return
    let project = this.knownProjects.get(projectId)
    let fetchedOnDemand = false
    if (!project && typeof this.client.getProject === 'function') {
      try {
        const res = await this.client.getProject(projectId)
        if (res?.project) {
          project = res.project
          this.knownProjects.set(project.id, project)
          fetchedOnDemand = true
          this.log('INFO', 'sse_wakeup_fetched_unknown_project', {
            projectId: project.id,
            kind: project.kind,
            status: project.status,
          })
        }
      } catch (err) {
        this.log('WARN', 'sse_wakeup_fetch_project_failed', {
          projectId,
          error: err instanceof Error ? err.message.slice(0, 200) : String(err),
        })
      }
    }
    if (!project) return
    if (TERMINAL_PROJECT_STATUSES.has(project.status)) return
    if (project.deliveryReleaseMode === 'manual_release') {
      this.log('INFO', 'skip_manual_release', { projectId: project.id, source: 'sse' })
      return
    }
    if (isProjectQuotaBlocked(project)) return
    const nowMs = Date.now()
    if (fetchedOnDemand) {
      const stealEval = this.leaseManager.canAttemptLeaseSteal(project, nowMs)
      if (!stealEval.allowed) return
    }
    const outcome = await evaluateProjectFrontdesk(
      this.ctx,
      project,
      nowMs,
      { fromSse: true },
      (params) => this.launchFrontdeskTurn(params),
    )
    if (fetchedOnDemand && this.rt.sseEnabled && project.status !== 'draft') {
      ensureSseSubscription(this.ctx, project, outcome.sseCursor ?? project.lastEventSeq)
    }
  }

  private launchFrontdeskTurn(params: FrontdeskTurnParams): Promise<void> {
    const { project } = params
    this.frontdeskActiveRuns.add(project.id)
    if (this.mode === 'single') {
      this.storeHeartbeat?.notifyTransition('single_run_start')
    }
    const runPromise = executeFrontdeskOrSingleTurn(this.ctx, params, (p, nowMs) =>
      maybeLaunchPendingWorker(this.ctx, p, nowMs),
    ).finally(() => {
      this.frontdeskActiveRuns.delete(project.id)
      this.frontdeskRunPromises.delete(project.id)
      if (this.mode === 'single') {
        this.storeHeartbeat?.notifyTransition('single_run_finish')
      }
      // If an SSE customer event arrived while this Frontdesk turn was in-flight, re-evaluate immediately!
      if (
        this.frontdeskPendingRecheck.delete(project.id) &&
        !this.rt.stopping &&
        !this.rt.draining
      ) {
        void this.handleSseWakeup(project.id)
      }
    })
    this.frontdeskRunPromises.set(project.id, runPromise)
    return runPromise
  }

  /**
   * Perform a single poll sweep across projects.
   * When `waitForRuns` is true, waits for all Frontdesk and Worker runs launched in this sweep.
   * When `waitForRuns` is `'frontdesk'`, waits only for Frontdesk runs launched in this sweep.
   */
  async pollOnce(options: { waitForRuns?: boolean | 'frontdesk' } = {}): Promise<WatchPollSummary> {
    return runWatchPollOnce(this.ctx, options, (project, nowMs, evalOpts) =>
      evaluateProjectFrontdesk(this.ctx, project, nowMs, evalOpts, (params) =>
        this.launchFrontdeskTurn(params),
      ),
    )
  }

  async drain(options?: {
    reason?: string
    maxWaitMs?: number
    markerPath?: string
  }): Promise<void> {
    if (this.rt.stopping) {
      await this.waitForShutdownCleanup()
      return
    }
    if (this.rt.drainPromise) {
      return this.rt.drainPromise
    }
    this.rt.draining = true
    this.rt.drainPromise = performDrain(this.ctx, options, {
      stopDaemon: () => this.stop(),
      waitForShutdownCleanup: () => this.waitForShutdownCleanup(),
    })
    return this.rt.drainPromise
  }

  async start(): Promise<void> {
    this.rt.stopping = false
    this.rt.draining = false
    this.rt.standbyNotPromoted = false
    this.rt.drainPromise = null
    this.rt.shutdownCleanupPromise = null
    this.rt.activeDrainMarkerPath = null
    this.rt.startedAtMs = Date.now()
    this.rt.stopController = new AbortController()
    this.rt.pollSleepController = new AbortController()
    this.rt.sseEnabled = !this.config.once && (this.config.useSse ?? true)

    await mkdir(this.config.workDir, { recursive: true })
    const staleMarkers = await cleanupStaleOwnDrainMarkers(
      this.config.workDir,
      this.processPid,
      this.rt.startedAtMs,
    )
    for (const markerPath of staleMarkers) {
      this.log('WARN', 'watch_stale_drain_marker_removed', {
        pid: this.processPid,
        markerPath,
      })
    }

    await syncAgentProfile(this.ctx)
    await ensureCatalogLoaded(this.ctx)
    if (this.sandboxdClient && this.config.sandboxd?.enabled) {
      const sbxHealth = await this.sandboxdClient.checkHealth(true)
      if (sbxHealth.healthy) {
        this.log('INFO', 'sandboxd_health_ok', {
          workerId: this.executorId,
          backend: sbxHealth.backend ?? 'unknown',
          strict: Boolean(this.config.sandboxd.strict),
          endpoint: this.config.sandboxd.socketPath ?? this.config.sandboxd.endpoint,
        })
      } else {
        this.log(this.config.sandboxd.strict ? 'ERROR' : 'WARN', 'sandboxd_health_degraded', {
          workerId: this.executorId,
          strict: Boolean(this.config.sandboxd.strict),
          code: sbxHealth.code ?? 'SANDBOXD_UNAVAILABLE',
          error: redactSecrets(sbxHealth.error ?? 'unhealthy', this.secretsToRedact).slice(0, 200),
        })
      }
    }
    if (this.storeHeartbeatMissingEnv.length > 0) {
      this.log('WARN', 'store_heartbeat_disabled', {
        pid: this.processPid,
        missing: this.storeHeartbeatMissingEnv.join(','),
      })
    }
    this.log('INFO', 'watch_started', {
      pid: this.processPid,
      url: this.config.url,
      agentId: this.config.agentId,
      workDir: this.config.workDir,
      mode: this.mode,
      runner: this.config.runner,
      standby: Boolean(this.config.standbyGatePath),
      model: this.config.model ?? 'default',
      frontdeskModel:
        this.mode === 'dual'
          ? (this.rt.effectiveFrontdeskModel ??
            (this.config.runner === 'agy'
              ? DEFAULT_FRONTDESK_AGY_MODEL
              : (this.config.model ?? 'default')))
          : 'n/a',
      workerModel:
        this.mode === 'dual'
          ? (this.rt.effectiveWorkerModel ??
            this.config.model ??
            (this.config.runner === 'agy' ? DEFAULT_WORKER_AGY_MODEL : 'default'))
          : 'n/a',
      isolationProfileId: this.rt.effectiveIsolationProfileId ?? 'default',
      useServer: this.config.useServer ?? true,
      sse: this.rt.sseEnabled,
      pollMs: this.config.pollIntervalMs,
      once: this.config.once,
      smartStartupSeed: this.config.smartStartupSeed,
      maxConcurrentFrontdesk: this.maxConcurrentFrontdesk,
      maxConcurrentWorkers: this.maxConcurrentWorkers,
      maxConcurrentSpecialistsPerProject: this.maxConcurrentSpecialistsPerProject,
      storeHeartbeat: Boolean(this.storeHeartbeat),
    })

    if (this.config.once) {
      try {
        await this.leaseManager.registerWorker()
        await this.pollOnce({ waitForRuns: true })
        if (this.storeHeartbeat) {
          await this.storeHeartbeat.sendNow('once')
        }
      } finally {
        await this.leaseManager.releaseAllLeases({ clearAffinity: false, silent: true }).catch(() => {})
        await this.sendWorkerHeartbeatNow('offline')
        this.storeHeartbeat?.stop()
        this.warmFrontdeskPool.closeAll()
        if (this.ownsHeartbeats) {
          this.heartbeats.stopAll()
        }
        this.log('INFO', 'watch_once_complete', { pid: this.processPid })
        await this.flushLogs()
      }
      return
    }

    // Two-Phase Standby-First Blue/Green Gate:
    // Verify Bridge auth + Store Control Plane heartbeat WITHOUT opening SSEs, polling projects,
    // claiming leases, or mutating any shared files until swapper writes watch-promote.<nonce>.json.
    if (this.config.standbyGatePath) {
      const gatePath = this.config.standbyGatePath
      const standbyTimeoutMs = Math.max(50, this.config.standbyTimeoutMs ?? 60_000)
      const standbyStartedAt = Date.now()
      this.rt.standbyNotPromoted = true

      // Propagate Bridge auth/reachability errors loudly so swapper rolls back with 0ms Blue impact
      await this.client.listProjects({ limit: 1 })
      const storeHeartbeatOk = this.storeHeartbeat
        ? await this.storeHeartbeat.sendNow('standby_boot')
        : 'disabled'

      this.log('INFO', 'watch_standby_ready', {
        pid: this.processPid,
        bridgeOk: true,
        storeHeartbeatOk,
        gate: gatePath,
      })
      await this.flushLogs()

      const standbyDeadline = standbyStartedAt + standbyTimeoutMs
      let promoted = false
      while (!this.rt.stopping && !this.rt.draining) {
        if (await consumePromoteGate(gatePath, this.processPid)) {
          promoted = true
          break
        }
        const remainingMs = standbyDeadline - Date.now()
        if (remainingMs <= 0) {
          break
        }
        await sleep(Math.min(100, remainingMs), this.rt.stopController.signal)
      }

      if (this.rt.stopping) {
        await this.waitForShutdownCleanup()
        return
      }

      if (!promoted) {
        this.log('WARN', 'watch_standby_timeout', {
          pid: this.processPid,
          standbyMs: Date.now() - standbyStartedAt,
          timeoutMs: standbyTimeoutMs,
        })
        this.rt.stopping = true
        await this.waitForShutdownCleanup()
        return
      }

      this.rt.standbyNotPromoted = false
      this.log('INFO', 'watch_promoted', {
        pid: this.processPid,
        standbyMs: Date.now() - standbyStartedAt,
      })
      // Immediately flip shared worker status from Blue's 'draining' back to 'online'
      // so soft-affinity protection & quota-aware routing resume immediately.
      await this.leaseManager.registerWorker()
      await this.flushLogs()
    } else {
      await this.leaseManager.registerWorker()
    }

    if (this.config.runner === 'agy' && !this.config.agyNoServer) {
      this.log('WARN', 'watch_agy_shared_server_mcp_risk', {
        runner: 'agy',
        agyNoServer: false,
        hint: 'Set AR_WATCH_AGY_NO_SERVER=1 (default) for multi-instance Watch MCP env isolation',
      })
    }
    this.storeHeartbeat?.start()
    this.startWorkerHeartbeatTimer()
    startDrainMarkerPoller(this.ctx, (drainOpts) => this.drain(drainOpts))
    if (this.rt.sseEnabled) {
      await ensurePlatformReplyCursorLoaded(this.ctx)
      ensurePlatformReplySseSubscription(this.ctx)
    }

    while (!this.rt.stopping && !this.rt.draining) {
      const marker = await checkDrainMarkerOnce(this.ctx)
      if (marker) {
        void this.drain({
          reason: marker.reason ?? 'drain_marker',
          maxWaitMs: marker.maxWaitMs,
          markerPath: marker.markerPath,
        })
        break
      }

      try {
        await this.pollOnce({ waitForRuns: false })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        this.rt.lastPollError = redactSecrets(msg, this.secretsToRedact).slice(0, 500)
        this.log('ERROR', 'poll_error', { error: msg })
        this.storeHeartbeat?.notifyTransition('poll_error')
      }

      if (this.rt.stopping || this.rt.draining) break
      const sleepSignal = AbortSignal.any([
        this.rt.stopController.signal,
        this.rt.pollSleepController.signal,
      ])
      await sleep(this.config.pollIntervalMs, sleepSignal)
    }

    stopDrainMarkerPoller(this.ctx)
    this.stopWorkerHeartbeatTimer()
    if (this.rt.drainPromise) {
      await this.rt.drainPromise
    }
    await this.waitForShutdownCleanup()
  }

  private async waitForShutdownCleanup(): Promise<void> {
    if (this.rt.shutdownCleanupPromise) {
      return this.rt.shutdownCleanupPromise
    }
    this.rt.shutdownCleanupPromise = performShutdownCleanup(this.ctx, () => this.flushLogs())
    return this.rt.shutdownCleanupPromise
  }

  async stop(): Promise<void> {
    if (this.rt.stopping) {
      await this.waitForShutdownCleanup()
      return
    }
    this.rt.stopping = true
    this.rt.sseEnabled = false
    stopDrainMarkerPoller(this.ctx)
    this.stopWorkerHeartbeatTimer()
    this.storeHeartbeat?.stop()
    this.log('INFO', 'watch_stopping', {
      pid: this.processPid,
      frontdeskActive: this.frontdeskActiveRuns.size,
      workerActive: this.getTotalActiveWorkerJobs(),
      sseActive: this.sseSubscriptions.size,
    })
    this.rt.pollSleepController?.abort()
    this.rt.stopController?.abort()
    stopAllSseSubscriptions(this.ctx)
    this.warmFrontdeskPool.closeAll()

    for (const child of this.activeChildren.values()) {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
    }

    await this.waitForShutdownCleanup()
  }
}
