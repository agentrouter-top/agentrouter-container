// Autonomous Local Fulfillment Daemon (`agent-bridge watch`) for AgentRouter Business Containers (ABP v1).
// Modularized helpers live under `./watch/*`; this entrypoint preserves 100% backward-compatible exports
// while hosting `AgentWatchDaemon` (Dual-Lane Frontdesk + Worker + Breakthrough 7 Two-Layer Memory).
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import {
  isProjectQuotaBlocked,
  isWorkerQuotaBlocked,
  resolveCliStreamProfile,
  type BridgeAgentProfileResponse,
  type BridgeExternalRefFileDescriptor,
  type CliStreamProfile,
  type ContainerDefinition,
  type CoordinatorReceiptStage,
  type DirectoryIndex,
  type HandoffContextResponse,
  type PlatformSignal,
  type Project,
  type ProjectEvent,
  type ReportProjectUsageRequest,
  type SpecialistActivityStatus,
  type StudioActiveWave,
  type StudioSpecialistRuntimeStatus,
} from '@agentrouter-top/container-protocol'
import { AgentBridgeClient, BridgeHttpError } from './client.ts'
import {
  TurnEdgeBudget,
  buildFilteredSubagentTreeEvent,
  filterOutboundTurnEvent,
  filterStudioStatusUpdate,
  redactSecrets,
} from './edge-filter.ts'
import { HeartbeatManager } from './heartbeat.ts'
import { resolveSafeSandboxPath, sanitizeSegment } from './path-safety.ts'
import {
  getProjectSandboxDir,
  syncProjectSandbox,
  type SandboxDirOptions,
  type SyncStateExternalFileEntry,
  type SyncStateFileEntry,
} from './sandbox.ts'
import {
  STORE_HEARTBEAT_BRIDGE_VERSION,
  StoreExecutorHeartbeatReporter,
  resolveStoreHeartbeatConfig,
  type StoreExecutorHeartbeatSnapshot,
} from './store-heartbeat.ts'
import {
  collectAgySubagentTreeUsage,
  collectBaselineTreeCursors,
  extractAgyTranscriptSteps,
  getAgyTranscriptPath,
  resolveAgyAppDataDir,
} from './subagent-tree.ts'
import {
  DEFAULT_FRONTDESK_SOLO_COOLDOWN_SEC,
  DEFAULT_FRONTDESK_SOLO_LIMIT_SEC,
  writeCoordRoleMarker,
} from './sidecar/coord-discipline.ts'
import { BRIDGE_MCP_TOOL_COUNT } from './tools.ts'
import { fetchVerifiedBundleInstructions } from './watch/bundle-ssrf.ts'
import {
  WATCH_MESH_TOPICS,
  readPendingMeshItems,
  type PendingMeshInboxItem,
} from './watch/mesh-inbox.ts'
import {
  checkPostClaimMeshWakeup,
  processIncomingMeshSignal,
  settleTurnMeshItemsFailure,
  settleTurnMeshItemsSuccess,
  tryTriggerPendingMeshTurn,
} from './watch/mesh-runtime.ts'
import {
  PLATFORM_REPLY_TOPIC,
  enqueuePlatformReplyAtomic,
  hasIdleWakeupPlatformReply,
  markPlatformRepliesConsumedAtomic,
  parsePlatformReplySignalToInboxItem,
  platformReplyWantsIdleWakeup,
  readPendingPlatformReplies,
  readWatchPlatformReplyCursor,
  recordPlatformReplyAttemptAtomic,
  writeWatchPlatformReplyCursorAtomic,
  type PendingPlatformReplyItem,
} from './watch/platform-reply-inbox.ts'
import {
  DEFAULT_DRAIN_MAX_WAIT_MS,
  DRAIN_POLL_INTERVAL_MS,
  cleanupStaleOwnDrainMarkers,
  clearDrainMarker,
  consumePromoteGate,
  getDotDrainMarkerPath,
  getDrainMarkerPath,
  hasOtherLiveWatchOwner,
  isPerPidDrainMarkerPath,
  isProcessAlive,
  listActiveDrainingProjects,
  readMatchingDrainMarker,
  writeDrainMarker,
  type DrainMarker,
} from './watch/drain.ts'
import {
  buildClientRollingHandoffSummary,
  computeAffinityRetryDelayMs,
  isAffinityGraceConflict,
  resolveWatchExecutorId,
} from './watch/handoff.ts'
import {
  buildFrontdeskPrompt,
  buildWatchPrompt,
  buildWorkerPrompt,
} from './watch/prompt-builders.ts'
import { evaluateWatchRuntimeEntitlement } from './watch/entitlements-effort.ts'
import { listBridgeImContacts } from './client-im.ts'
import {
  ImSenderContextTracker,
  buildImSenderContextFromContact,
  resolveTurnSenderFromInputs,
} from './watch/im-context.ts'
import {
  detectSafetyNetDispatch,
  sanitizeWatchCustomerSummary,
} from './watch/prompt-safety.ts'
import {
  StreamJsonTurnAccumulator,
  buildRunnerCommand,
  parseRunnerJsonOutput,
  resolveLaneEffort,
  resolveLaneModel,
  type StreamJsonStepActivity,
} from './watch/runner-command.ts'
import {
  claimQueuedStudioDispatches,
  claimStudioDispatchAtomic,
  fetchAllEventsAfter,
  hasLegacyPendingDispatchFile,
  hasPendingDispatchFile,
  hasRemainingWaveDispatches,
  isLeaseExpired,
  listPendingQueuedDispatchFilenames,
  listWaveManifestIds,
  parseStudioDispatchContent,
  readStudioNotes,
  readStudioStatus,
  readWatchState,
  renameWithRetry,
  saveWatchState,
  sleep,
  writeQueuedSpecialistDispatchAtomic,
  writeStudioDispatchAtomic,
  writeStudioStatusAtomic,
  writeWatchStateAtomic,
  type ClaimedStudioDispatch,
} from './watch/state.ts'
import {
  CONSULT_INITIAL_MESSAGE_GRACE_MS,
  DEFAULT_FRONTDESK_AGY_MODEL,
  DEFAULT_FRONTDESK_IDLE_STALL_MS,
  DEFAULT_FRONTDESK_TIMEOUT_MS,
  DEFAULT_MAX_CHALLENGE_ROUNDS,
  DEFAULT_MAX_CONCURRENT_WORKERS,
  DEFAULT_MAX_SPECIALISTS_PER_PROJECT,
  DEFAULT_WORKER_AGY_MODEL,
  FRONTDESK_PROMPT_FILENAME,
  MAX_RETRY_BACKOFF_MS,
  MAX_SSE_RECONNECT_MS,
  QA_VERDICT_FILE_PREFIX,
  STUDIO_DISPATCHES_DIR,
  STUDIO_DISPATCHES_INFLIGHT_DIR,
  STUDIO_DISPATCH_FILENAME,
  STUDIO_NOTES_FILENAME,
  STUDIO_WAVES_DIR,
  TERMINAL_PROJECT_STATUSES,
  WATCH_PROMPT_FILENAME,
  WORKER_PROMPT_FILENAME,
  extractCollaborationModeFromEvents,
  extractStarterTemplateInfo,
  findAssemblerSpecialistProfile,
  findQaSpecialistProfile,
  hasConfiguredAgentProfile,
  hasDeliverableOrWorkingArtifacts,
  hasNonVoiceInputFiles,
  isActionableIntakeEvent,
  isBlankProjectEntry,
  isQaLoopActive,
  isSubstantiveAgentEvent,
  resolveCoordinatorLabel,
  resolveTeamSpecialists,
  type AgentWatchDaemonOptions,
  type CollaborationMode,
  type ProjectWatchState,
  type PromptSyncResult,
  type RunnerTurnRequest,
  type RunnerTurnResult,
  type StudioDispatchRequest,
  type StudioQaVerdictFile,
  type StudioWaveManifest,
  type WatchConfig,
  type WatchLane,
  type WatchMode,
  type WatchPollSummary,
  type WatchRunnerExecutor,
  type WatchWorkspaceMode,
} from './watch/types.ts'
import {
  LiveTurnActivityRelay,
  SwarmBoardRelay,
  emitTeamworkSubagentMilestones,
  type SwarmBoardTeamEventSink,
} from './watch/swarm-board-relay.ts'
import { isVoiceEventAttachment, prepareVoiceAttachmentsForTurn } from './watch/voice.ts'
import { AgyWarmFrontdeskPool } from './watch/warm-pool.ts'
import {
  analyzeCustomerBatchSlashIsolation,
  buildCompactedHandoffMemory,
  buildCompactSeedPrompt,
  buildLowRatingFollowupMessage,
  extractLowRatingFollowupSignal,
  WATCH_BLOCKED_SLASH_REPLY,
  WATCH_CLEAR_CONFIRMATION_REPLY,
  WATCH_COMPACT_CONFIRMATION_REPLY,
} from './watch/slash-isolation.ts'
import { syncProjectAssetLock } from './watch/asset-lock-sync.ts'
import { ensureCloudWorkspaceAgentsMd } from './watch/workspace-agents-md.ts'
import { ensureCloudWorkspaceSkills } from './watch/workspace-skills.ts'
import {
  buildNextUploadSoftHintState,
  detectUploadSoftHint,
  type UploadSoftHintResult,
} from './watch/upload-soft-hint.ts'
import {
  DEFAULT_USAGE_CATCHUP_INTERVAL_MS,
  MAX_USAGE_CATCHUP_PROJECTS_PER_SWEEP,
  buildChunkedAgyUsagePayloads,
  collectTrackedAgyCatchupTargets,
  readPendingUsageEntries,
  writePendingUsageEntriesAtomic,
  type DirtyUsageReportEntry,
} from './watch/usage-metering.ts'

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

const WATCH_REVERSE_SIGNAL_TOPICS: string[] = [PLATFORM_REPLY_TOPIC, ...WATCH_MESH_TOPICS]

interface ProjectTeamRuntimeState {
  waveId: string | null
  phase: StudioActiveWave['phase']
  summary: string | null
  startedAt: string | null
  totalJobs: number
  completedJobs: number
  rejectedCount: number
  specialists: Map<string, StudioSpecialistRuntimeStatus>
}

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
  private workerLaunchQueue: Promise<void> = Promise.resolve()

  private readonly activeChildren = new Map<string, ChildProcess>()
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
  private lastUsageCatchupSweepAt = 0
  private usageCatchupCursorIndex = 0
  private readonly activeTurnBudgets = new Map<string, TurnEdgeBudget>()
  private readonly sseSubscriptions = new Map<
    string,
    { controller: AbortController; promise: Promise<void> }
  >()
  private platformReplyCursor = 0
  private platformReplyCursorInitialized = false
  private platformReplySseSubscription: {
    controller: AbortController
    promise: Promise<void>
  } | null = null
  private readonly secretsToRedact: string[]

  private containerCache: ContainerDefinition | null = null
  private catalogAttempted = false
  private agentProfileCache: BridgeAgentProfileResponse | null = null
  private agentProfileAttempted = false
  private effectiveIsolationProfileId: string | undefined
  private effectiveFrontdeskModel: string | undefined
  private effectiveWorkerModel: string | undefined
  private effectiveMaxSpecialistsPerProject: number
  private profileInstructionsFile: string | undefined
  private profileInstructionsText: string | null = null
  private stopController: AbortController | null = null
  private pollSleepController: AbortController | null = null
  private stopping = false
  private draining = false
  private standbyNotPromoted = false
  private drainPromise: Promise<void> | null = null
  private shutdownCleanupPromise: Promise<void> | null = null
  private drainPollTimer: ReturnType<typeof setInterval> | null = null
  private drainCheckInFlight = false
  private activeDrainMarkerPath: string | null = null
  private startedAtMs = Date.now()
  private readonly processPid: number
  private readonly drainPollIntervalMs: number
  private readonly isProcessAliveFn: (pid: number) => boolean
  private peerDrainingCache: { fetchedAt: number; projectIds: Set<string> } | null = null
  private sseEnabled = false
  private logQueue: Promise<void> = Promise.resolve()
  private logDirReady = false
  private lastBridgeLatencyMs: number | null = null
  private lastPollError: string | null = null
  private lastWorkerError: { message: string; at: number } | null = null
  private cumulativeEdgeFilteredBytesSaved = 0
  private lastSubagentRunsCount = 0
  private readonly executorId: string
  private readonly handledLowRatingIds = new Set<string>()
  private readonly pendingHandoffUpdates = new Set<Promise<void>>()
  private readonly pendingSseWakeups = new Set<Promise<void>>()
  private readonly heldLeaseProjectIds = new Set<string>()
  private readonly affinityWakeupTimers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(options: AgentWatchDaemonOptions) {
    this.config = options.config
    this.executorId = resolveWatchExecutorId(options.config)
    this.mode = options.config.mode ?? 'dual'
    this.workspaceMode = options.config.workspaceMode ?? 'cloud_mcp'
    this.emitCoordinatorReceipts = Boolean(options.config.emitCoordinatorReceipts)
    this.secretsToRedact = [
      options.config.token,
      options.config.storeTelemetryToken ?? '',
    ].filter(Boolean)
    this.effectiveIsolationProfileId = options.config.isolationProfileId
    this.effectiveFrontdeskModel = options.config.frontdeskModel
    this.effectiveWorkerModel = options.config.workerModel
    this.effectiveMaxSpecialistsPerProject = Math.max(
      1,
      options.config.maxConcurrentSpecialistsPerProject ?? DEFAULT_MAX_SPECIALISTS_PER_PROJECT,
    )
    this.fetchImpl = options.fetchImpl
    this.bundleLookupFn = options.bundleLookupFn
    this.client =
      options.client ??
      new AgentBridgeClient({
        baseUrl: options.config.url,
        token: options.config.token,
        agentId: options.config.agentId,
        executorId: this.executorId,
      })
    if (typeof this.client.setExecutorLoadProvider === 'function') {
      this.client.setExecutorLoadProvider(
        () => ({
          executorId: this.executorId,
          // In dual mode, customer turns enter through Frontdesk slots: report Frontdesk intake
          // capacity so Frontdesk saturation triggers instant 0ms peer failover instead of stalling.
          activeRuns:
            this.mode === 'dual'
              ? this.frontdeskActiveRuns.size
              : this.frontdeskActiveRuns.size + this.getTotalActiveWorkerJobs(),
          maxConcurrent:
            this.mode === 'dual' ? this.maxConcurrentFrontdesk : this.config.maxConcurrentRuns,
          status: this.stopping ? 'offline' : this.draining ? 'draining' : 'online',
        }),
        this.executorId,
      )
    }
    this.ownsHeartbeats = !options.heartbeats
    this.heartbeats =
      options.heartbeats ??
      new HeartbeatManager(this.client, {
        onError: (projectId, err) => {
          const msg = err instanceof Error ? err.message : String(err)
          this.log('WARN', 'heartbeat_error', { projectId, error: msg })
          if (err instanceof BridgeHttpError && err.status === 409) {
            this.heartbeats.stop(projectId)
          }
        },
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
            getSnapshot: () => this.buildStoreHeartbeatSnapshot(),
            defaultNodeId: os.hostname() || options.config.agentId,
            defaultDisplayName: os.hostname() || options.config.agentId,
            fetchImpl: this.fetchImpl,
            secretsToRedact: this.secretsToRedact,
            onLog: (level, event, fields) =>
              this.log(level, event, { ...fields, pid: this.processPid }),
          })
        : null
    }
  }

  private getSandboxOptions(): SandboxDirOptions {
    return {
      isolationProfileId: this.effectiveIsolationProfileId,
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

  private async countQueuedWorkerJobs(): Promise<number> {
    if (this.mode !== 'dual') return 0
    let total = 0
    for (const project of this.knownProjects.values()) {
      if (TERMINAL_PROJECT_STATUSES.has(project.status)) continue
      if (project.deliveryReleaseMode === 'manual_release') continue
      const sandboxDir = this.resolveProjectSandboxDir(project.id)
      try {
        const queuedFiles = await listPendingQueuedDispatchFilenames(sandboxDir)
        total += queuedFiles.length
        if (await hasLegacyPendingDispatchFile(sandboxDir)) {
          total += 1
        }
      } catch {
        // Ignore transient sandbox read errors while counting queued jobs
      }
    }
    return total
  }

  private getEffectiveExecutorError(): string | null {
    if (this.lastPollError) return this.lastPollError
    if (this.lastWorkerError) {
      const staleErrorWindowMs = 5 * 60_000
      if (
        this.workerRetryState.size === 0 &&
        Date.now() - this.lastWorkerError.at > staleErrorWindowMs
      ) {
        this.lastWorkerError = null
        return null
      }
      return this.lastWorkerError.message
    }
    return null
  }

  private async buildStoreHeartbeatSnapshot(): Promise<StoreExecutorHeartbeatSnapshot> {
    const activeJobs =
      this.mode === 'dual' ? this.getTotalActiveWorkerJobs() : this.frontdeskActiveRuns.size
    const maxConcurrency =
      this.mode === 'dual' ? this.maxConcurrentWorkers : Math.max(1, this.config.maxConcurrentRuns)
    const queuedJobs = await this.countQueuedWorkerJobs()
    const profileRecipe =
      this.agentProfileCache?.recipe?.trim() || this.containerCache?.id?.trim() || null
    const profileVersion =
      this.agentProfileCache?.bundleVersion?.trim() || this.containerCache?.version?.trim() || null
    const streamProfile = this.getEffectiveCliStreamProfile()
    const traffic = this.getClientTrafficStats()

    return {
      runner: this.config.runner,
      profileRecipe,
      profileVersion,
      mcpToolCount: BRIDGE_MCP_TOOL_COUNT,
      maxConcurrency,
      activeJobs,
      queuedJobs,
      lastLatencyMs: this.lastBridgeLatencyMs,
      lastError: this.getEffectiveExecutorError(),
      meta: {
        pid: this.processPid,
        bridgeVersion: STORE_HEARTBEAT_BRIDGE_VERSION,
        mode: this.mode,
        agentId: this.config.agentId,
        frontdeskModel: this.effectiveFrontdeskModel ?? null,
        workerModel: this.effectiveWorkerModel ?? null,
        maxSpecialistsPerProject: this.maxConcurrentSpecialistsPerProject,
        activeFrontdeskRuns: this.frontdeskActiveRuns.size,
        draining: this.draining,
        sseSubscriptions: this.sseSubscriptions.size,
        warmFrontdeskSessions: this.warmFrontdeskPool.getWarmProjectIds().length,
        cliStreamTier: streamProfile.tier,
        edgeFilteredBytesSaved: this.cumulativeEdgeFilteredBytesSaved,
        trafficBytesIn: traffic.bytesIn,
        trafficBytesOut: traffic.bytesOut,
        subagentRunsCount: this.lastSubagentRunsCount,
      },
    }
  }

  getEffectiveCliStreamProfile(): CliStreamProfile {
    return resolveCliStreamProfile(
      this.agentProfileCache?.cliStreamProfile ??
        this.containerCache?.agentProfile?.cliStreamProfile ??
        { tier: 'L2' },
    )
  }

  private buildKnownFileNameMap(syncResult: PromptSyncResult): Map<string, string> {
    const map = new Map<string, string>()
    for (const f of [...syncResult.downloaded, ...syncResult.skipped]) {
      const base = f.remotePath.split(/[/\\]+/).filter(Boolean).pop()
      if (f.fileId && base) map.set(f.fileId, base)
    }
    for (const sf of syncResult.sharedFiles ?? []) {
      const name = sf.filename || sf.remotePath.split(/[/\\]+/).filter(Boolean).pop()
      if (sf.fileId && name) map.set(sf.fileId, name)
    }
    for (const ef of syncResult.externalFiles ?? []) {
      const name = ef.filename || ef.mountRelPath.split(/[/\\]+/).filter(Boolean).pop()
      if (ef.sourceFileId && name) map.set(ef.sourceFileId, name)
    }
    for (const er of syncResult.externalRefs ?? []) {
      const name = er.filename || er.mountRelPath.split(/[/\\]+/).filter(Boolean).pop()
      if (er.sourceFileId && name && !map.has(er.sourceFileId)) map.set(er.sourceFileId, name)
    }
    return map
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
    return this.effectiveMaxSpecialistsPerProject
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
      isolationProfileId: this.effectiveIsolationProfileId,
      frontdeskModel: this.effectiveFrontdeskModel,
      workerModel: this.effectiveWorkerModel,
      maxConcurrentSpecialistsPerProject: this.effectiveMaxSpecialistsPerProject,
      profileInstructionsFile: this.profileInstructionsFile,
    }
  }

  getActiveSseProjects(): string[] {
    return [...this.sseSubscriptions.keys()]
  }

  isPlatformReplySseActive(): boolean {
    return this.platformReplySseSubscription !== null
  }

  getPlatformReplyCursor(): number {
    return this.platformReplyCursor
  }

  getWarmFrontdeskProjects(): string[] {
    return this.warmFrontdeskPool.getWarmProjectIds()
  }

  isDraining(): boolean {
    return this.draining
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
    if (this.stopping || this.draining) return
    const clampedDelay = Math.max(50, Math.min(10_000, delayMs))
    const timer = setTimeout(() => {
      this.affinityWakeupTimers.delete(projectId)
      if (this.stopping || this.draining) return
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

  private async releaseIdleLeaseIfUnused(
    projectId: string,
    sandboxDir: string,
    options: { ignoreCurrentFrontdesk?: boolean; clearAffinity?: boolean } = {},
  ): Promise<void> {
    if (!options.ignoreCurrentFrontdesk && this.frontdeskActiveRuns.has(projectId)) return
    if (this.getProjectActiveWorkerCount(projectId) > 0) return
    if (
      !this.stopping &&
      !this.draining &&
      (await hasPendingDispatchFile(sandboxDir).catch(() => false))
    ) {
      return
    }

    this.heartbeats.stop(projectId)
    const wasHeld = this.heldLeaseProjectIds.delete(projectId)
    const known = this.knownProjects.get(projectId)
    const isOwnedByUs =
      wasHeld ||
      (known?.claimedBy === this.client.agentId &&
        (!known.preferredExecutorId || known.preferredExecutorId === this.executorId))
    if (!isOwnedByUs || typeof this.client.releaseProject !== 'function') return

    try {
      const res = await this.client.releaseProject(projectId, undefined, {
        clearAffinity: options.clearAffinity ?? false,
        silent: true,
      })
      if (res?.project) {
        this.knownProjects.set(projectId, res.project)
      }
    } catch (err) {
      // Fail-open: older servers or already-released leases must never break turn completion
      const msg = err instanceof Error ? err.message : String(err)
      this.log('WARN', 'idle_lease_release_failed', { projectId, error: msg.slice(0, 200) })
    }
  }

  private getLogFilePath(): string | null {
    if (this.config.logFile === '') return null
    return this.config.logFile ?? path.join(this.config.workDir, 'watch.log')
  }

  private log(
    level: 'INFO' | 'WARN' | 'ERROR',
    event: string,
    fields: Record<string, string | number | boolean | null | undefined> = {},
  ): void {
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

  /**
   * Serialize state mutations per project so concurrent Lane 1 (Frontdesk) and Lane 2 (Worker)
   * updates never clobber each other's conversation IDs or cursors.
   */
  private async updateWatchStateAtomic(
    projectId: string,
    updater: (current: ProjectWatchState) => ProjectWatchState,
    fallbackBase?: ProjectWatchState,
    options?: { resetConversation?: boolean },
  ): Promise<ProjectWatchState> {
    const prev = this.stateMutexes.get(projectId) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const chained = prev.then(() => gate)
    this.stateMutexes.set(projectId, chained)

    const sandboxOpts = this.getSandboxOptions()
    await prev
    try {
      const existing =
        (await readWatchState(this.config.workDir, projectId, sandboxOpts)) ??
        fallbackBase ?? {
          version: 1,
          projectId,
          runner: this.config.runner,
          conversationId: null,
          frontdeskConversationId: null,
          workerConversationId: null,
          specialistConversations: {},
          lastHandledSeq: 0,
          initialized: false,
          lastRunAt: null,
          lastRunStatus: null,
          lastError: null,
          turnCount: 0,
          workerTurnCount: 0,
          lastWorkerRunAt: null,
          lastWorkerStatus: null,
          lastWorkerError: null,
          transcriptCursors: {},
        }
      const next = updater(existing)
      await writeWatchStateAtomic(this.config.workDir, next, sandboxOpts, options)
      return next
    } finally {
      release()
      if (this.stateMutexes.get(projectId) === chained) {
        this.stateMutexes.delete(projectId)
      }
    }
  }

  async ensureAgentProfileSynced(): Promise<BridgeAgentProfileResponse | null> {
    if (this.agentProfileAttempted) {
      return this.agentProfileCache
    }
    this.agentProfileAttempted = true
    try {
      const profile = await this.client.getAgentProfile()
      this.agentProfileCache = profile
      if (!profile) return null

      const overrides = this.config.explicitOverrides
      if (
        !overrides?.isolationProfileId &&
        !this.config.isolationProfileId &&
        profile.isolationProfileId
      ) {
        this.effectiveIsolationProfileId = profile.isolationProfileId
      }
      const frontdeskWasExplicit =
        overrides?.frontdeskModel ??
        (this.config.frontdeskModel !== undefined &&
          this.config.frontdeskModel !== DEFAULT_FRONTDESK_AGY_MODEL)
      if (!frontdeskWasExplicit && profile.frontdeskModel) {
        this.effectiveFrontdeskModel = profile.frontdeskModel
      }
      const workerWasExplicit =
        overrides?.workerModel ??
        (this.config.workerModel !== undefined &&
          this.config.workerModel !== DEFAULT_WORKER_AGY_MODEL)
      if (!workerWasExplicit && profile.workerModel) {
        this.effectiveWorkerModel = profile.workerModel
      }
      const maxSpecWasExplicit =
        overrides?.maxConcurrentSpecialists ??
        this.config.maxConcurrentSpecialistsPerProject !== undefined
      if (!maxSpecWasExplicit && profile.maxConcurrentSpecialists) {
        this.effectiveMaxSpecialistsPerProject = Math.max(1, profile.maxConcurrentSpecialists)
      }

      const instructionsWasExplicit =
        overrides?.instructionsFile ?? Boolean(this.config.instructionsFile)
      if (!instructionsWasExplicit && (profile.instructionsMarkdown || profile.bundleRef)) {
        try {
          const verified = await fetchVerifiedBundleInstructions({
            bundleRef: profile.bundleRef,
            instructionsMarkdown: profile.instructionsMarkdown,
            checksum: profile.checksum,
            fetchImpl: this.fetchImpl,
            lookupFn: this.bundleLookupFn,
          })
          if (verified) {
            const safeProfileKey = sanitizeSegment(this.effectiveIsolationProfileId || 'default')
            const targetPath = path.resolve(
              this.config.workDir,
              'profiles',
              safeProfileKey,
              'instructions.md',
            )
            await mkdir(path.dirname(targetPath), { recursive: true })
            const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`
            await writeFile(tmpPath, verified.markdown, 'utf8')
            await renameWithRetry(tmpPath, targetPath)
            this.profileInstructionsFile = targetPath
            this.profileInstructionsText = verified.markdown
            this.log('INFO', 'agent_profile_bundle_synced', {
              isolationProfileId: this.effectiveIsolationProfileId ?? 'default',
              source: verified.source,
              sha256: verified.sha256,
              bytes: Buffer.byteLength(verified.markdown, 'utf8'),
            })
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          this.log('WARN', 'agent_profile_bundle_rejected', {
            error: redactSecrets(msg, this.secretsToRedact).slice(0, 300),
          })
        }
      }

      this.log('INFO', 'agent_profile_loaded', {
        recipe: profile.recipe ?? 'none',
        executionMode: profile.executionMode ?? 'local_bridge',
        isolationProfileId: this.effectiveIsolationProfileId ?? 'default',
        maxConcurrentSpecialists: this.effectiveMaxSpecialistsPerProject,
      })
      this.storeHeartbeat?.notifyTransition('profile_loaded')
    } catch (err) {
      this.agentProfileAttempted = false
      const msg = err instanceof Error ? err.message : String(err)
      this.log('WARN', 'agent_profile_fetch_failed', { error: msg })
    }
    return this.agentProfileCache
  }

  private async ensureCatalogLoaded(): Promise<ContainerDefinition | null> {
    if (this.containerCache || this.catalogAttempted) {
      return this.containerCache
    }
    this.catalogAttempted = true
    try {
      const res = await this.client.getCatalog()
      this.containerCache = res.container
      this.log('INFO', 'connected', {
        url: this.config.url,
        agentId: this.config.agentId,
        containerId: res.container.id,
        mode: this.mode,
        runner: this.config.runner,
        frontdeskModel:
          this.mode === 'dual'
            ? (this.config.frontdeskModel ??
              (this.config.runner === 'agy' ? DEFAULT_FRONTDESK_AGY_MODEL : this.config.model ?? 'default'))
            : 'n/a',
        workerModel:
          this.mode === 'dual'
            ? (this.config.workerModel ??
              this.config.model ??
              (this.config.runner === 'agy' ? DEFAULT_WORKER_AGY_MODEL : 'default'))
            : (this.config.model ?? 'default'),
        pollMs: this.config.pollIntervalMs,
        sse: this.config.useSse ?? true,
      })
      this.storeHeartbeat?.notifyTransition('catalog_loaded')
    } catch (err) {
      this.catalogAttempted = false
      const msg = err instanceof Error ? err.message : String(err)
      this.log('WARN', 'catalog_fetch_failed', { error: msg })
    }
    return this.containerCache
  }

  private async ensureOwnedLeaseFresh(project: Project): Promise<void> {
    if (this.stopping || this.draining) return
    const isOwnedByUs =
      project.claimedBy === this.client.agentId &&
      (!project.preferredExecutorId || project.preferredExecutorId === this.executorId)
    if (!isOwnedByUs) return
    if (TERMINAL_PROJECT_STATUSES.has(project.status)) {
      this.heartbeats.stop(project.id)
      this.heldLeaseProjectIds.delete(project.id)
      return
    }
    const sandboxDir = this.resolveProjectSandboxDir(project.id)
    const hasLocalActiveWork =
      this.frontdeskActiveRuns.has(project.id) ||
      this.getProjectActiveWorkerCount(project.id) > 0 ||
      (await hasPendingDispatchFile(sandboxDir).catch(() => false))
    if (this.stopping || this.draining) return
    if (!hasLocalActiveWork) {
      // Idle between turns: never hold an exclusive hard lease forever; release silently while
      // preserving soft executor affinity (`preferred_executor_id`) so failover works immediately.
      await this.releaseIdleLeaseIfUnused(project.id, sandboxDir, { clearAffinity: false })
      return
    }
    this.heldLeaseProjectIds.add(project.id)
    const existing = this.heartbeats.list().find(l => l.projectId === project.id)
    if (existing) return

    try {
      const res = await this.client.heartbeat(project.id, this.config.leaseTtlSeconds)
      this.heartbeats.start(project.id, this.config.leaseTtlSeconds, res.leaseExpiresAt)
      this.log('INFO', 'lease_refreshed', {
        projectId: project.id,
        leaseExpiresAt: res.leaseExpiresAt,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.log('WARN', 'lease_refresh_failed', { projectId: project.id, error: msg })
    }
  }

  private async loadCustomInstructions(): Promise<string | null> {
    const file = this.config.instructionsFile ?? this.profileInstructionsFile
    if (!file) return this.profileInstructionsText
    try {
      return await readFile(file, 'utf8')
    } catch (err) {
      if (!this.config.instructionsFile && this.profileInstructionsText) {
        return this.profileInstructionsText
      }
      const msg = err instanceof Error ? err.message : String(err)
      this.log('WARN', 'instructions_file_unreadable', { file, error: msg })
      return null
    }
  }

  // ---- Multi-Specialist Runtime Tracking, Coordinator Receipts & 2-Phase QA Barrier ----------------------

  private getSpecialistLabel(roleId: string): string {
    const roster = resolveTeamSpecialists(this.containerCache, this.agentProfileCache)
    const found = roster.find((s) => s.id === roleId)
    if (found) return found.label
    if (roleId === 'assembler') {
      return findAssemblerSpecialistProfile(roster).label
    }
    return roleId
  }

  private isQaRole(roleId: string | undefined): boolean {
    if (!roleId) return false
    const roster = resolveTeamSpecialists(this.containerCache, this.agentProfileCache)
    return roster.some((s) => s.id === roleId && s.canChallenge)
  }

  private getOrInitProjectTeamState(projectId: string): ProjectTeamRuntimeState {
    let teamState = this.teamRuntimeStates.get(projectId)
    if (!teamState) {
      teamState = {
        waveId: null,
        phase: 'executing',
        summary: null,
        startedAt: null,
        totalJobs: 0,
        completedJobs: 0,
        rejectedCount: 0,
        specialists: new Map(),
      }
      this.teamRuntimeStates.set(projectId, teamState)
    }
    if (hasConfiguredAgentProfile(this.containerCache, this.agentProfileCache)) {
      const roster = resolveTeamSpecialists(this.containerCache, this.agentProfileCache)
      for (const spec of roster) {
        if (!teamState.specialists.has(spec.id)) {
          teamState.specialists.set(spec.id, {
            role: spec.id,
            label: spec.label,
            state: 'idle',
          })
        }
      }
    }
    return teamState
  }

  private async emitStructuredStudioStatus(
    projectId: string,
    opts: {
      state?: 'idle' | 'running'
      taskType?: string | null
      summary?: string | null
      startedAt?: string | null
      coordinatorStage?: CoordinatorReceiptStage | null
      lane?: WatchLane
      budget?: TurnEdgeBudget
    } = {},
  ): Promise<void> {
    if (typeof this.client.updateStudioStatus !== 'function') return
    const teamState = this.getOrInitProjectTeamState(projectId)
    const activeWorkerCount = this.getProjectActiveWorkerCount(projectId)
    const anySpecialistBusy = [...teamState.specialists.values()].some(
      (s) =>
        s.state === 'queued' ||
        s.state === 'working' ||
        s.state === 'reviewing' ||
        s.state === 'rejected' ||
        s.state === 'revising',
    )
    const computedState = opts.state ?? (activeWorkerCount > 0 || anySpecialistBusy ? 'running' : 'idle')
    const now = new Date().toISOString()
    const roster = resolveTeamSpecialists(this.containerCache, this.agentProfileCache)
    const cleanWaveSummary = sanitizeWatchCustomerSummary(teamState.summary, undefined, roster)
    const rawTopSummary =
      opts.summary !== undefined
        ? opts.summary
        : computedState === 'running'
          ? teamState.summary
          : null
    const cleanTopSummary = rawTopSummary ? sanitizeWatchCustomerSummary(rawTopSummary, undefined, roster) : null
    const sanitizedSpecialists = [...teamState.specialists.values()].map((spec) => ({
      ...spec,
      ...(spec.summary ? { summary: sanitizeWatchCustomerSummary(spec.summary, spec.label, roster) } : {}),
    }))

    const payload: Parameters<AgentBridgeClient['updateStudioStatus']>[1] = {
      state: computedState,
      taskType: opts.taskType !== undefined ? opts.taskType : (computedState === 'running' ? 'custom' : null),
      summary: cleanTopSummary || (computedState === 'running' ? '正在协同处理中' : null),
      startedAt:
        opts.startedAt !== undefined
          ? opts.startedAt
          : computedState === 'running'
            ? teamState.startedAt ?? now
            : null,
      ...(opts.coordinatorStage !== undefined ? { coordinatorStage: opts.coordinatorStage } : {}),
      ...(teamState.waveId
        ? {
            activeWave: {
              waveId: teamState.waveId,
              phase: teamState.phase,
              ...(cleanWaveSummary ? { summary: cleanWaveSummary.slice(0, 500) } : {}),
              ...(teamState.startedAt ? { startedAt: teamState.startedAt } : {}),
              updatedAt: now,
              totalJobs: teamState.totalJobs,
              completedJobs: teamState.completedJobs,
              rejectedCount: teamState.rejectedCount,
            },
          }
        : {}),
      ...(sanitizedSpecialists.length > 0 ? { specialists: sanitizedSpecialists } : {}),
    }

    const profile = this.getEffectiveCliStreamProfile()
    const budget = opts.budget ?? this.resolveProjectTurnBudget(projectId, opts.lane)
    const prevSaved = budget.bytesSaved
    const filtered = filterStudioStatusUpdate(payload, profile, budget, {
      secrets: this.secretsToRedact,
    })
    this.cumulativeEdgeFilteredBytesSaved += Math.max(0, budget.bytesSaved - prevSaved)
    if (!filtered) return

    await this.client.updateStudioStatus(projectId, filtered).catch(() => {})
  }

  private createSwarmBoardSink(
    projectId: string,
    turnBudget: TurnEdgeBudget,
  ): SwarmBoardTeamEventSink {
    const rawClient = this.client as AgentBridgeClient & Partial<SwarmBoardTeamEventSink>
    return {
      ...(typeof rawClient.postTeamEvent === 'function'
        ? {
            postTeamEvent: (pid, event) => rawClient.postTeamEvent!(pid, event),
          }
        : {}),
      postEvent: async (pid, input) => {
        if (typeof this.client.postEvent !== 'function') return
        await this.client.postEvent(pid, input)
      },
      updateStudioStatus: async (pid, input) => {
        if (typeof this.client.updateStudioStatus !== 'function') return
        if (input.specialists && input.specialists.length > 0) {
          await this.client.updateStudioStatus(pid, input)
          return
        }
        await this.emitStructuredStudioStatus(pid, {
          state: input.state,
          taskType: input.taskType,
          summary: input.summary,
          startedAt: input.startedAt,
          budget: turnBudget,
        })
      },
    }
  }

  private ensureSwarmBoardRelayAttached(params: {
    projectId: string
    conversationId: string
    collaborationMode: CollaborationMode
    streamProfile: CliStreamProfile
    turnBudget: TurnEdgeBudget
    forceAttach?: boolean
    knownFileNames?: ReadonlyMap<string, string>
    turnKey?: string
    coordinatorModel?: string | null
  }): SwarmBoardRelay | null {
    if (params.collaborationMode !== 'swarm' && !params.forceAttach) return null
    const cleanConvId = params.conversationId.trim()
    if (!cleanConvId) return null
    const key = `${params.projectId}:${cleanConvId}`
    const existing = this.activeSwarmRelays.get(key)
    if (existing) return existing

    try {
      const relay = new SwarmBoardRelay({
        projectId: params.projectId,
        conversationId: cleanConvId,
        client: this.createSwarmBoardSink(params.projectId, params.turnBudget),
        cliStreamProfile: params.streamProfile,
        turnBudget: params.turnBudget,
        secrets: this.secretsToRedact,
        specialists: resolveTeamSpecialists(this.containerCache, this.agentProfileCache),
        ...(params.knownFileNames ? { knownFileNames: params.knownFileNames } : {}),
        ...(params.turnKey ? { turnKey: params.turnKey } : {}),
        ...(params.coordinatorModel ? { coordinatorModel: params.coordinatorModel } : {}),
        collaborationMode: 'swarm',
        onLog: (level, event, fields) => this.log(level, event, fields),
      })
      this.activeSwarmRelays.set(key, relay)
      relay.start()
      return relay
    } catch (err) {
      this.log('WARN', 'swarm_board_relay_attach_failed', {
        projectId: params.projectId,
        conversationId: cleanConvId,
        error: err instanceof Error ? err.message.slice(0, 160) : String(err),
      })
      return null
    }
  }

  private async detachSwarmBoardRelaysForTurn(
    relays: readonly SwarmBoardRelay[],
    turnBudget: TurnEdgeBudget,
  ): Promise<void> {
    const prevSaved = turnBudget.bytesSaved
    for (const relay of relays) {
      const key = `${relay.projectId}:${relay.conversationId}`
      if (this.activeSwarmRelays.get(key) === relay) {
        this.activeSwarmRelays.delete(key)
      }
      await relay.stop().catch(() => {})
    }
    this.cumulativeEdgeFilteredBytesSaved += Math.max(0, turnBudget.bytesSaved - prevSaved)
  }

  private async postTeamEventGuarded(
    projectId: string,
    input: Parameters<AgentBridgeClient['postEvent']>[1],
    budget?: TurnEdgeBudget,
  ): Promise<void> {
    if (typeof this.client.postEvent !== 'function') return
    const profile = this.getEffectiveCliStreamProfile()
    const laneHint = 'lane' in input.payload ? input.payload.lane : undefined
    const activeBudget = budget ?? this.resolveProjectTurnBudget(projectId, laneHint)
    const prevSaved = activeBudget.bytesSaved
    const filtered = filterOutboundTurnEvent(input, profile, activeBudget, {
      secrets: this.secretsToRedact,
    })
    this.cumulativeEdgeFilteredBytesSaved += Math.max(0, activeBudget.bytesSaved - prevSaved)
    if (!filtered) return
    await this.client.postEvent(projectId, filtered).catch(() => {})
  }

  private async emitCoordinatorStage(params: {
    project: Project
    stage: CoordinatorReceiptStage
    replyToSeq: number
    summary: string
    specialistCount?: number
    waveId?: string
    lane: WatchLane
    budget?: TurnEdgeBudget
  }): Promise<void> {
    const activeWorkerCount = this.getProjectActiveWorkerCount(params.project.id)
    const teamState = this.getOrInitProjectTeamState(params.project.id)
    const keepRunning = activeWorkerCount > 0 || params.project.studioStatus?.state === 'running'
    const cleanSummary = sanitizeWatchCustomerSummary(params.summary) || params.summary
    await this.emitStructuredStudioStatus(params.project.id, {
      state: keepRunning ? 'running' : 'idle',
      taskType: keepRunning ? (params.project.studioStatus?.taskType ?? 'custom') : null,
      summary: keepRunning ? (teamState.summary ?? params.project.studioStatus?.summary ?? null) : null,
      startedAt: keepRunning ? (teamState.startedAt ?? params.project.studioStatus?.startedAt ?? null) : null,
      coordinatorStage: params.stage,
      lane: params.lane,
      budget: params.budget,
    })

    if (!this.emitCoordinatorReceipts) return

    const coordinatorLabel = resolveCoordinatorLabel(this.containerCache, this.agentProfileCache)
    const assemblerProfile = findAssemblerSpecialistProfile(
      resolveTeamSpecialists(this.containerCache, this.agentProfileCache),
    )

    await this.postTeamEventGuarded(
      params.project.id,
      {
        idempotencyKey: `rcpt:${params.stage}:${params.project.id}:${params.replyToSeq}`,
        actor: {
          name: coordinatorLabel,
          agentRole: assemblerProfile.id,
          agentLabel: coordinatorLabel,
          ...(params.waveId ? { waveId: params.waveId } : {}),
        },
        payload: {
          kind: 'coordinator_receipt',
          stage: params.stage,
          ...(params.replyToSeq > 0 ? { replyToSeq: params.replyToSeq } : {}),
          summary: cleanSummary,
          ...(params.specialistCount !== undefined ? { specialistCount: params.specialistCount } : {}),
          ...(params.waveId ? { waveId: params.waveId } : {}),
          lane: params.lane === 'single' ? 'frontdesk' : params.lane,
        },
      },
      params.budget,
    )
  }

  private async countPendingWaveDispatches(sandboxDir: string, waveId: string): Promise<{
    total: number
    writers: number
    qa: number
    assemble: number
  }> {
    const safeWaveId = sanitizeSegment(waveId)
    const files = await listPendingQueuedDispatchFilenames(sandboxDir)
    let writers = 0
    let qa = 0
    let assemble = 0
    const qaLoop = isQaLoopActive(this.containerCache, this.agentProfileCache)
    for (const name of files) {
      try {
        const raw = await readFile(path.join(sandboxDir, STUDIO_DISPATCHES_DIR, name), 'utf8')
        const parsed = parseStudioDispatchContent(raw)
        if (!parsed?.waveId || sanitizeSegment(parsed.waveId) !== safeWaveId) continue
        if (parsed.taskType === 'assemble' || parsed.wavePhase === 'assemble') {
          assemble += 1
        } else if (
          parsed.wavePhase === 'qa' ||
          (qaLoop && parsed.taskType !== 'revise' && this.isQaRole(parsed.specialistRole))
        ) {
          qa += 1
        } else {
          writers += 1
        }
      } catch {
        // ignore transient read race
      }
    }
    return { total: writers + qa + assemble, writers, qa, assemble }
  }

  private async hasQueuedWaveReviseDispatch(sandboxDir: string, waveId: string): Promise<StudioDispatchRequest | null> {
    const safeWaveId = sanitizeSegment(waveId)
    const files = await listPendingQueuedDispatchFilenames(sandboxDir)
    for (const name of files) {
      try {
        const raw = await readFile(path.join(sandboxDir, STUDIO_DISPATCHES_DIR, name), 'utf8')
        const parsed = parseStudioDispatchContent(raw)
        if (!parsed?.waveId || sanitizeSegment(parsed.waveId) !== safeWaveId) continue
        if (parsed.taskType === 'revise' || parsed.wavePhase === 'rewrite') {
          return parsed
        }
      } catch {
        // ignore
      }
    }
    return null
  }

  private async discardPendingWaveReviseDispatches(sandboxDir: string, waveId: string): Promise<void> {
    const safeWaveId = sanitizeSegment(waveId)
    const files = await listPendingQueuedDispatchFilenames(sandboxDir)
    for (const name of files) {
      const fullPath = path.join(sandboxDir, STUDIO_DISPATCHES_DIR, name)
      try {
        const raw = await readFile(fullPath, 'utf8')
        const parsed = parseStudioDispatchContent(raw)
        if (!parsed?.waveId || sanitizeSegment(parsed.waveId) !== safeWaveId) continue
        if (parsed.taskType === 'revise' || parsed.wavePhase === 'rewrite') {
          await rm(fullPath, { force: true }).catch(() => {})
        }
      } catch {
        // ignore
      }
    }
  }

  private async readAndConsumeQaVerdictFile(
    sandboxDir: string,
    safeWaveId: string,
  ): Promise<StudioQaVerdictFile | null> {
    const verdictPath = path.join(sandboxDir, `${QA_VERDICT_FILE_PREFIX}${safeWaveId}.json`)
    try {
      const raw = await readFile(verdictPath, 'utf8')
      await rm(verdictPath, { force: true }).catch(() => {})
      const parsed = JSON.parse(raw) as Partial<StudioQaVerdictFile>
      if (!parsed || typeof parsed !== 'object' || typeof parsed.outcome !== 'string') return null
      if (
        parsed.outcome !== 'rejected' &&
        parsed.outcome !== 'rewrite_requested' &&
        parsed.outcome !== 'verified' &&
        parsed.outcome !== 'resolved'
      ) {
        return null
      }
      return {
        outcome: parsed.outcome,
        severity:
          parsed.severity === 'minor' || parsed.severity === 'major' || parsed.severity === 'blocking'
            ? parsed.severity
            : 'major',
        targetRole: typeof parsed.targetRole === 'string' ? parsed.targetRole : undefined,
        targetSection: typeof parsed.targetSection === 'string' ? parsed.targetSection : undefined,
        annotationIds: Array.isArray(parsed.annotationIds)
          ? parsed.annotationIds.filter((s): s is string => typeof s === 'string')
          : undefined,
        issueSummary:
          typeof parsed.issueSummary === 'string' && parsed.issueSummary.trim()
            ? parsed.issueSummary.trim()
            : 'QA review check result',
        rewriteInstruction:
          typeof parsed.rewriteInstruction === 'string' ? parsed.rewriteInstruction.trim() : undefined,
        round: typeof parsed.round === 'number' ? parsed.round : undefined,
      }
    } catch {
      return null
    }
  }

  private async synthesizeCoordinatorWave(params: {
    project: Project
    sandboxDir: string
    safetyDispatch: StudioDispatchRequest
  }): Promise<{ waveId: string; specialistCount: number }> {
    const { project, sandboxDir, safetyDispatch } = params
    const roster = resolveTeamSpecialists(this.containerCache, this.agentProfileCache)
    const qaLoop = isQaLoopActive(this.containerCache, this.agentProfileCache)
    const qaProfile = findQaSpecialistProfile(roster)
    const assemblerProfile = findAssemblerSpecialistProfile(roster)

    const writerProfiles = roster.filter(
      (s) => !s.canChallenge && s.id !== assemblerProfile.id,
    )
    const chosenWriters =
      writerProfiles.length > 0
        ? writerProfiles.slice(0, Math.max(1, Math.min(2, this.effectiveMaxSpecialistsPerProject)))
        : [
            {
              id: 'drafter',
              label: 'Drafting Specialist',
              tone: 'writing' as const,
              responsibilities: ['Draft and revise deliverables'],
              canChallenge: false,
            },
          ]

    const waveId = sanitizeSegment(`wave_${Date.now()}_${randomUUID().slice(0, 6)}`)
    const now = new Date().toISOString()
    const dispatchIds: string[] = []
    const qaDispatchIds: string[] = []

    const cleanSafetySummary =
      sanitizeWatchCustomerSummary(safetyDispatch.summary, undefined, roster) || '已启动多专才协同处理'
    const teamState = this.getOrInitProjectTeamState(project.id)
    teamState.waveId = waveId
    teamState.phase = 'dispatching'
    teamState.summary = cleanSafetySummary.slice(0, 400)
    teamState.startedAt = now
    teamState.totalJobs = chosenWriters.length + (qaLoop && qaProfile ? 1 : 0) + 1
    teamState.completedJobs = 0
    teamState.rejectedCount = 0

    for (const writer of chosenWriters) {
      const dispatchId = await writeQueuedSpecialistDispatchAtomic(sandboxDir, {
        waveId,
        taskType: safetyDispatch.taskType,
        specialistRole: writer.id,
        targetScope: `working/specialists/${writer.id}`,
        ...(safetyDispatch.annotationIds ? { annotationIds: safetyDispatch.annotationIds } : {}),
        ...(safetyDispatch.triggerEventSeqs
          ? { triggerEventSeqs: safetyDispatch.triggerEventSeqs }
          : {}),
        wavePhase: 'writers',
        summary: `[${writer.label}] ${safetyDispatch.summary}`,
        requestedAt: now,
        source: 'coordinator',
      })
      dispatchIds.push(dispatchId)
      teamState.specialists.set(writer.id, {
        role: writer.id,
        label: writer.label,
        state: 'queued',
        dispatchId,
        waveId,
        taskType: safetyDispatch.taskType,
        ...(safetyDispatch.annotationIds ? { annotationIds: safetyDispatch.annotationIds } : {}),
        summary: cleanSafetySummary.slice(0, 300),
        updatedAt: now,
      })

      await this.postTeamEventGuarded(project.id, {
        actor: {
          name: writer.label,
          agentRole: writer.id,
          agentLabel: writer.label,
          waveId,
          dispatchId,
        },
        payload: {
          kind: 'team_activity',
          agentRole: writer.id,
          agentLabel: writer.label,
          status: 'queued',
          waveId,
          dispatchId,
          taskType: safetyDispatch.taskType,
          targetScope: `working/specialists/${writer.id}`,
          ...(safetyDispatch.annotationIds ? { annotationIds: safetyDispatch.annotationIds } : {}),
          summary: `${writer.label} 已领取协同子任务`,
          lane: 'worker',
        },
      })
    }

    if (qaLoop && qaProfile) {
      const qaDispatchId = await writeQueuedSpecialistDispatchAtomic(sandboxDir, {
        dispatchId: `qa_${waveId}_r1`,
        waveId,
        taskType: 'analyze',
        specialistRole: qaProfile.id,
        targetScope: `working/specialists/${qaProfile.id}`,
        ...(safetyDispatch.annotationIds ? { annotationIds: safetyDispatch.annotationIds } : {}),
        wavePhase: 'qa',
        challengeRound: 1,
        summary: `[${qaProfile.label}] 复核阶段一各专才产出质量与约束一致性（第 1 轮）。`,
        requestedAt: now,
        source: 'coordinator',
      })
      dispatchIds.push(qaDispatchId)
      qaDispatchIds.push(qaDispatchId)
      teamState.specialists.set(qaProfile.id, {
        role: qaProfile.id,
        label: qaProfile.label,
        state: 'queued',
        dispatchId: qaDispatchId,
        waveId,
        taskType: 'analyze',
        summary: `等待阶段一专才完成后开展质检复核`,
        round: 1,
        updatedAt: now,
      })
    }

    const wavePath = resolveSafeSandboxPath(sandboxDir, STUDIO_WAVES_DIR, `${waveId}.json`)
    await mkdir(path.dirname(wavePath), { recursive: true })
    const waveManifest: StudioWaveManifest = {
      waveId,
      projectId: project.id,
      createdAt: now,
      assembleQueued: false,
      dispatchIds,
      ...(safetyDispatch.annotationIds ? { annotationIds: safetyDispatch.annotationIds } : {}),
      phase: 'writers',
      challengeRound: 0,
      maxChallengeRounds: DEFAULT_MAX_CHALLENGE_ROUNDS,
      qaDispatchIds,
      qaQueued: qaDispatchIds.length > 0,
      writerRoles: chosenWriters.map((w) => w.id),
      ...(qaProfile ? { qaRole: qaProfile.id } : {}),
    }
    const tmpWave = `${wavePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`
    await writeFile(tmpWave, `${JSON.stringify(waveManifest, null, 2)}\n`, 'utf8')
    await renameWithRetry(tmpWave, wavePath)

    await this.emitStructuredStudioStatus(project.id, {
      state: 'running',
      taskType: safetyDispatch.taskType,
      summary: safetyDispatch.summary.slice(0, 400),
      startedAt: now,
    })

    return {
      waveId,
      specialistCount: chosenWriters.length + (qaLoop && qaProfile ? 1 : 0),
    }
  }

  // ---- Usage Metering, Transcript Snapshotting & Dirty Retry Queue ---------------------------------------

  private async ensureTrackedTranscriptCursor(
    projectId: string,
    conversationId: string | null | undefined,
  ): Promise<void> {
    if (this.config.runner !== 'agy' || !conversationId || !conversationId.trim()) {
      return
    }
    const cleanConvId = conversationId.trim()
    await this.updateWatchStateAtomic(projectId, (cur) => {
      if (Object.prototype.hasOwnProperty.call(cur.transcriptCursors, cleanConvId)) {
        return cur
      }
      return {
        ...cur,
        transcriptCursors: {
          ...cur.transcriptCursors,
          [cleanConvId]: -1,
        },
      }
    })
  }

  private async snapshotBaselineTranscriptCursorIfNeeded(
    projectId: string,
    conversationId: string | null,
  ): Promise<number> {
    if (this.config.runner !== 'agy' || !conversationId) {
      return -1
    }
    const existingState = await readWatchState(
      this.config.workDir,
      projectId,
      this.getSandboxOptions(),
    )
    if (existingState && Object.prototype.hasOwnProperty.call(existingState.transcriptCursors, conversationId)) {
      return existingState.transcriptCursors[conversationId]!
    }
    // Pre-existing conversationId absent from transcriptCursors -> recursively snapshot current
    // highest step_index across root + any pre-existing child subagent transcripts BEFORE invoking runner!
    const baselineCursors = await collectBaselineTreeCursors({
      rootConversationId: conversationId,
      existingCursors: existingState?.transcriptCursors ?? {},
      retryDelaysMs: [0],
    })
    await this.updateWatchStateAtomic(projectId, (cur) => {
      const merged = { ...cur.transcriptCursors }
      let changed = false
      for (const [convId, cursor] of Object.entries(baselineCursors)) {
        if (!Object.prototype.hasOwnProperty.call(merged, convId)) {
          merged[convId] = cursor
          changed = true
        }
      }
      return changed ? { ...cur, transcriptCursors: merged } : cur
    })
    return baselineCursors[conversationId] ?? -1
  }

  private async withPendingUsageLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.pendingUsageMutexes.get(projectId) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const chained = prev.then(() => gate)
    this.pendingUsageMutexes.set(projectId, chained)
    await prev
    try {
      return await fn()
    } finally {
      release()
      if (this.pendingUsageMutexes.get(projectId) === chained) {
        this.pendingUsageMutexes.delete(projectId)
      }
    }
  }

  private async persistDirtyUsageQueueUnlocked(
    projectId: string,
    entries: readonly DirtyUsageReportEntry[],
  ): Promise<void> {
    const sandboxDir = this.resolveProjectSandboxDir(projectId)
    await writePendingUsageEntriesAtomic(sandboxDir, entries).catch(() => {})
  }

  private enqueueDirtyUsageReportUnlocked(
    projectId: string,
    entry: DirtyUsageReportEntry,
  ): void {
    let list = this.dirtyUsageProjects.get(projectId)
    if (!list) {
      list = []
      this.dirtyUsageProjects.set(projectId, list)
    }
    if (!list.some((item) => item.payload.idempotencyKey === entry.payload.idempotencyKey)) {
      list.push(entry)
    }
  }

  private async enqueueAndPersistDirtyUsageReports(
    projectId: string,
    entries: readonly DirtyUsageReportEntry[],
  ): Promise<void> {
    if (entries.length === 0) return
    await this.withPendingUsageLock(projectId, async () => {
      for (const entry of entries) {
        this.enqueueDirtyUsageReportUnlocked(projectId, entry)
      }
      await this.persistDirtyUsageQueueUnlocked(
        projectId,
        this.dirtyUsageProjects.get(projectId) ?? [],
      )
    })
  }

  private async hydratePersistedPendingUsage(
    projects: readonly Project[],
    drainingOtherProjects: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    // If a project was previously draining on a Blue peer and is now released, force a fresh disk
    // hydration so Green never misses a `.ar-pending-usage.json` written right before Blue exited.
    for (const prevPid of [...this.previouslyDrainingProjects]) {
      if (!drainingOtherProjects.has(prevPid)) {
        this.previouslyDrainingProjects.delete(prevPid)
        this.loadedPendingUsageProjects.delete(prevPid)
      }
    }
    for (const pid of drainingOtherProjects) {
      this.previouslyDrainingProjects.add(pid)
    }

    for (const project of projects) {
      if (drainingOtherProjects.has(project.id)) continue
      if (this.loadedPendingUsageProjects.has(project.id)) continue
      this.loadedPendingUsageProjects.add(project.id)
      const sandboxDir = this.resolveProjectSandboxDir(project.id)
      const persisted = await readPendingUsageEntries(sandboxDir)
      if (persisted.length === 0) continue
      await this.withPendingUsageLock(project.id, async () => {
        for (const entry of persisted) {
          this.enqueueDirtyUsageReportUnlocked(project.id, entry)
        }
      })
    }
  }

  private isProjectOwnedByOther(project: Project, nowMs: number): boolean {
    return (
      project.claimedBy !== null &&
      (project.claimedBy !== this.client.agentId ||
        (Boolean(project.preferredExecutorId) && project.preferredExecutorId !== this.executorId)) &&
      !isLeaseExpired(project.leaseExpiresAt, nowMs)
    )
  }

  private async applyReportedUsageCursors(
    projectId: string,
    entry: DirtyUsageReportEntry,
  ): Promise<void> {
    if (entry.nextCursors && Object.keys(entry.nextCursors).length > 0) {
      const finalCursors = entry.nextCursors
      await this.updateWatchStateAtomic(projectId, (cur) => {
        const merged = { ...cur.transcriptCursors }
        for (const [cid, val] of Object.entries(finalCursors)) {
          merged[cid] = Math.max(merged[cid] ?? -1, val)
        }
        return { ...cur, transcriptCursors: merged }
      })
    } else if (entry.conversationId && entry.maxStepIndex !== null) {
      const convId = entry.conversationId
      const maxStep = entry.maxStepIndex
      await this.updateWatchStateAtomic(projectId, (cur) => ({
        ...cur,
        transcriptCursors: {
          ...cur.transcriptCursors,
          [convId]: Math.max(cur.transcriptCursors[convId] ?? -1, maxStep),
        },
      }))
    }
  }

  private async flushDirtyUsageReports(
    drainingOtherProjects: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    if (this.dirtyUsageProjects.size === 0 || typeof this.client.reportUsage !== 'function') return
    for (const projectId of [...this.dirtyUsageProjects.keys()]) {
      if (drainingOtherProjects.has(projectId)) continue
      await this.withPendingUsageLock(projectId, async () => {
        if (drainingOtherProjects.has(projectId)) return
        const queue = [...(this.dirtyUsageProjects.get(projectId) ?? [])]
        if (queue.length === 0) return

        const remaining: DirtyUsageReportEntry[] = []
        for (let i = 0; i < queue.length; i += 1) {
          const item = queue[i]!
          try {
            const res = await this.client.reportUsage(projectId, item.payload)
            this.knownProjects.set(projectId, res.project)
            await this.applyReportedUsageCursors(projectId, item)
            if (isProjectQuotaBlocked(res.project)) {
              this.warmFrontdeskPool.closeProject(projectId)
              this.heartbeats.stop(projectId)
            }
            this.log('INFO', 'usage_report_flushed', {
              projectId,
              idempotencyKey: item.payload.idempotencyKey,
              deltaBillableTokens: res.deltaBillableTokens,
              chargedCredits: res.chargedCredits,
              quotaStatus: res.usageSummary?.quotaStatus ?? 'unknown',
            })
          } catch (err) {
            if (err instanceof BridgeHttpError && err.status === 404) {
              // Project no longer exists; drop entire stale queue for this project cleanly
              remaining.length = 0
              break
            }
            const msg = redactSecrets(
              err instanceof Error ? err.message : String(err),
              this.secretsToRedact,
            )
            if (err instanceof BridgeHttpError && (err.status === 400 || err.status === 422)) {
              // Permanent schema/validation rejection (poison pill): log loud ERROR & drop so
              // subsequent chunks and idle catch-up are NEVER permanently deadlocked!
              this.log('ERROR', 'usage_report_dropped_permanent', {
                projectId,
                status: err.status,
                code: err.code ?? 'validation_error',
                idempotencyKey: item.payload.idempotencyKey,
                error: msg.slice(0, 200),
              })
              continue
            }
            // Strict per-project FIFO: preserve current failed chunk + all subsequent chunks in
            // order and STOP so a later chunk can NEVER advance the server watermark past a failed earlier chunk!
            remaining.push(...queue.slice(i))
            this.log('WARN', 'usage_report_flush_retry', {
              projectId,
              idempotencyKey: item.payload.idempotencyKey,
              remainingChunks: queue.length - i,
              error: msg.slice(0, 200),
            })
            break
          }
        }

        if (remaining.length > 0) {
          this.dirtyUsageProjects.set(projectId, remaining)
        } else {
          this.dirtyUsageProjects.delete(projectId)
        }
        await this.persistDirtyUsageQueueUnlocked(projectId, remaining)
      })
    }
  }

  private async submitUsageEntries(params: {
    projectId: string
    lane: WatchLane
    entries: readonly DirtyUsageReportEntry[]
    subagentRunsCount: number
    streamProfile?: CliStreamProfile
    turnBudget?: TurnEdgeBudget
    logEvent?: 'usage_reported' | 'usage_catchup_reported'
  }): Promise<Project | null> {
    const { projectId, lane, entries, subagentRunsCount } = params
    if (entries.length === 0 || typeof this.client.reportUsage !== 'function') {
      return this.knownProjects.get(projectId) ?? null
    }
    const logEvent = params.logEvent ?? 'usage_reported'

    let latestProject: Project | null = this.knownProjects.get(projectId) ?? null
    let totalAppliedSteps = 0
    let totalDeltaBillableTokens = 0
    let totalChargedCredits = 0
    let allDeduplicated = true
    let latestQuotaStatus = 'unknown'
    let reportedCount = 0

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!
      try {
        const res = await this.client.reportUsage(projectId, entry.payload)
        latestProject = res.project
        this.knownProjects.set(projectId, res.project)
        await this.applyReportedUsageCursors(projectId, entry)
        if (isProjectQuotaBlocked(res.project)) {
          this.warmFrontdeskPool.closeProject(projectId)
          this.heartbeats.stop(projectId)
        }
        reportedCount += 1
        totalAppliedSteps += res.appliedSteps
        totalDeltaBillableTokens += res.deltaBillableTokens
        totalChargedCredits += res.chargedCredits
        if (!res.deduplicated) allDeduplicated = false
        latestQuotaStatus = res.usageSummary?.quotaStatus ?? latestQuotaStatus
      } catch (err) {
        if (err instanceof BridgeHttpError && err.status === 404) {
          break
        }
        const msg = redactSecrets(
          err instanceof Error ? err.message : String(err),
          this.secretsToRedact,
        )
        if (err instanceof BridgeHttpError && (err.status === 400 || err.status === 422)) {
          this.log('ERROR', 'usage_report_dropped_permanent', {
            projectId,
            lane,
            status: err.status,
            code: err.code ?? 'validation_error',
            idempotencyKey: entry.payload.idempotencyKey,
            error: msg.slice(0, 200),
          })
          continue
        }
        await this.enqueueAndPersistDirtyUsageReports(projectId, entries.slice(i))
        this.log('WARN', 'usage_report_deferred', {
          projectId,
          lane,
          idempotencyKey: entry.payload.idempotencyKey,
          remainingChunks: entries.length - i,
          error: msg.slice(0, 200),
        })
        break
      }
    }

    if (reportedCount > 0) {
      const trafficStats = this.getClientTrafficStats()
      this.log('INFO', logEvent, {
        projectId,
        lane,
        appliedSteps: totalAppliedSteps,
        deltaBillableTokens: totalDeltaBillableTokens,
        chargedCredits: totalChargedCredits,
        quotaStatus: latestQuotaStatus,
        deduplicated: allDeduplicated,
        subagentRunsCount,
        ...(entries.length > 1 ? { chunks: reportedCount } : {}),
        ...(params.streamProfile ? { cliStreamTier: params.streamProfile.tier } : {}),
        ...(params.turnBudget ? { edgeFilteredBytesSaved: params.turnBudget.bytesSaved } : {}),
        trafficBytesIn: trafficStats.bytesIn,
        trafficBytesOut: trafficStats.bytesOut,
      })
    }

    return latestProject
  }

  private isProjectBusyForUsageCatchup(
    project: Project,
    drainingOtherProjects: ReadonlySet<string>,
    nowMs: number,
  ): boolean {
    return (
      drainingOtherProjects.has(project.id) ||
      this.isProjectOwnedByOther(project, nowMs) ||
      this.frontdeskActiveRuns.has(project.id) ||
      this.frontdeskEvaluating.has(project.id) ||
      this.getProjectActiveWorkerCount(project.id) > 0 ||
      this.dirtyUsageProjects.has(project.id) ||
      this.usageCatchupActiveProjects.has(project.id)
    )
  }

  private async sweepIdleUsageCatchup(
    projects: readonly Project[],
    drainingOtherProjects: ReadonlySet<string>,
    nowMs: number,
  ): Promise<void> {
    if (
      this.stopping ||
      this.draining ||
      this.config.runner !== 'agy' ||
      typeof this.client.reportUsage !== 'function' ||
      projects.length === 0
    ) {
      return
    }

    const fullSweepDue =
      this.lastUsageCatchupSweepAt === 0 ||
      nowMs - this.lastUsageCatchupSweepAt >= DEFAULT_USAGE_CATCHUP_INTERVAL_MS
    if (!fullSweepDue && this.usageCatchupPriorityProjects.size === 0) {
      return
    }

    const byId = new Map<string, Project>()
    for (const p of projects) byId.set(p.id, p)

    const candidates: Project[] = []
    const addedIds = new Set<string>()

    for (const pid of [...this.usageCatchupPriorityProjects]) {
      const proj = byId.get(pid)
      if (!proj) {
        this.usageCatchupPriorityProjects.delete(pid)
        continue
      }
      if (candidates.length >= MAX_USAGE_CATCHUP_PROJECTS_PER_SWEEP) break
      candidates.push(proj)
      addedIds.add(pid)
    }

    if (fullSweepDue) {
      const total = projects.length
      const start = total > 0 ? this.usageCatchupCursorIndex % total : 0
      let scanned = 0
      while (scanned < total && candidates.length < MAX_USAGE_CATCHUP_PROJECTS_PER_SWEEP) {
        const proj = projects[(start + scanned) % total]!
        scanned += 1
        if (!addedIds.has(proj.id)) {
          candidates.push(proj)
          addedIds.add(proj.id)
        }
      }
      this.usageCatchupCursorIndex = total > 0 ? (start + scanned) % total : 0
      this.lastUsageCatchupSweepAt = nowMs
    }

    for (const project of candidates) {
      if (this.stopping || this.draining) break
      if (this.isProjectBusyForUsageCatchup(project, drainingOtherProjects, nowMs)) {
        continue
      }

      this.usageCatchupActiveProjects.add(project.id)
      try {
        const state = await readWatchState(
          this.config.workDir,
          project.id,
          this.getSandboxOptions(),
        )
        if (!state || Object.keys(state.transcriptCursors).length === 0) {
          this.usageCatchupPriorityProjects.delete(project.id)
          continue
        }

        const targets = collectTrackedAgyCatchupTargets(state, this.mode)
        if (targets.length === 0) {
          this.usageCatchupPriorityProjects.delete(project.id)
          continue
        }

        const visitedInSweep = new Set<string>()
        let anyRunningBillable = false

        for (const target of targets) {
          if (this.stopping || this.draining) break
          if (visitedInSweep.has(target.conversationId)) continue
          if (
            this.frontdeskActiveRuns.has(project.id) ||
            this.frontdeskEvaluating.has(project.id) ||
            this.getProjectActiveWorkerCount(project.id) > 0 ||
            this.dirtyUsageProjects.has(project.id)
          ) {
            break
          }

          const latestState = await readWatchState(
            this.config.workDir,
            project.id,
            this.getSandboxOptions(),
          )
          const latestCursors = latestState?.transcriptCursors ?? state.transcriptCursors
          const treeResult = await collectAgySubagentTreeUsage({
            projectId: project.id,
            rootConversationId: target.conversationId,
            cursors: latestCursors,
            retryDelaysMs: [0],
            rootRole: target.role,
          })
          for (const node of treeResult.treeSnapshot.nodes) {
            visitedInSweep.add(node.conversationId)
          }
          if (treeResult.hasRunningBillableStep) {
            anyRunningBillable = true
          }
          if (!treeResult.foundRootFile || treeResult.conversationSteps.length === 0) {
            continue
          }

          const chunks = buildChunkedAgyUsagePayloads({
            projectId: project.id,
            rootConversationId: target.conversationId,
            lane: target.lane,
            turnCount: 0,
            metadata: { source: 'usage_catchup' },
            treeResult,
          })
          if (chunks.length === 0) continue

          // Re-check live activity guards right before submitting catch-up chunks
          if (
            this.stopping ||
            this.draining ||
            this.frontdeskActiveRuns.has(project.id) ||
            this.frontdeskEvaluating.has(project.id) ||
            this.getProjectActiveWorkerCount(project.id) > 0 ||
            this.dirtyUsageProjects.has(project.id)
          ) {
            break
          }

          await this.submitUsageEntries({
            projectId: project.id,
            lane: target.lane ?? 'single',
            entries: chunks,
            subagentRunsCount: treeResult.subagentRunsCount,
            logEvent: 'usage_catchup_reported',
          })
        }

        if (!anyRunningBillable) {
          this.usageCatchupPriorityProjects.delete(project.id)
        }
      } finally {
        this.usageCatchupActiveProjects.delete(project.id)
        if (this.frontdeskPendingRecheck.delete(project.id) && !this.stopping && !this.draining) {
          this.scheduleDeferredSseWakeup(project.id)
        }
      }
    }
  }

  private async reportTurnUsage(params: {
    projectId: string
    lane: WatchLane
    conversationId: string | null
    baselineCursor: number
    result: RunnerTurnResult
    turnKey: string
    model?: string
    streamProfile?: CliStreamProfile
    turnBudget?: TurnEdgeBudget
    role?: string
    waveId?: string
    dispatchId?: string
    collaborationMode?: CollaborationMode
  }): Promise<Project | null> {
    const { projectId, lane, conversationId, baselineCursor, result, turnKey, model } = params
    const eventLane = lane === 'single' ? undefined : lane
    const streamProfile = params.streamProfile ?? this.getEffectiveCliStreamProfile()
    const turnBudget =
      params.turnBudget ?? new TurnEdgeBudget(streamProfile.maxPayloadBytesPerTurn)

    let entries: DirtyUsageReportEntry[] = []
    let subagentRunsCount = 0
    let foundRootTranscript = false

    if (this.config.runner === 'agy' && conversationId) {
      const currentState = await readWatchState(
        this.config.workDir,
        projectId,
        this.getSandboxOptions(),
      )
      const existingCursors: Record<string, number> = {
        ...(currentState?.transcriptCursors ?? {}),
      }
      existingCursors[conversationId] = Math.max(
        baselineCursor,
        existingCursors[conversationId] ?? -1,
      )

      const collectTree = () =>
        collectAgySubagentTreeUsage({
          projectId,
          rootConversationId: conversationId,
          cursors: existingCursors,
          retryDelaysMs: this.customRunnerExecutor ? [0] : undefined,
          rootRole: params.role ?? (lane === 'frontdesk' ? 'coordinator' : 'worker'),
          rootModel: model,
        })

      let treeResult = await collectTree()
      // Guard against slight OS/Windows flush delay right after warm-pool `result` frame on real `agy` runs
      if (
        !this.customRunnerExecutor &&
        treeResult.foundRootFile &&
        treeResult.conversationSteps.length === 0 &&
        !treeResult.hasRunningBillableStep &&
        result.exitCode === 0 &&
        !result.timedOut
      ) {
        await sleep(150)
        treeResult = await collectTree()
      }

      foundRootTranscript = treeResult.foundRootFile
      subagentRunsCount = treeResult.subagentRunsCount
      if (subagentRunsCount > 0) {
        this.lastSubagentRunsCount = Math.max(this.lastSubagentRunsCount, subagentRunsCount)
      }

      if (
        treeResult.hasRunningBillableStep ||
        treeResult.subagentRunsCount > 0 ||
        result.timedOut ||
        result.exitCode !== 0
      ) {
        this.usageCatchupPriorityProjects.add(projectId)
      }

      if (
        streamProfile.includeSubagentTree &&
        treeResult.foundRootFile &&
        treeResult.treeSnapshot.totalNodes > 0 &&
        typeof this.client.postEvent === 'function'
      ) {
        const prevSaved = turnBudget.bytesSaved
        const treeEvent = buildFilteredSubagentTreeEvent(
          treeResult.treeSnapshot,
          streamProfile,
          turnBudget,
          {
            ...(params.waveId ? { waveId: params.waveId } : {}),
            ...(eventLane ? { lane: eventLane } : {}),
            secrets: this.secretsToRedact,
          },
        )
        this.cumulativeEdgeFilteredBytesSaved += Math.max(0, turnBudget.bytesSaved - prevSaved)
        if (treeEvent) {
          await this.client
            .postEvent(projectId, { payload: treeEvent })
            .catch(() => {})
        }
      }

      if (
        (params.collaborationMode ?? 'teamwork') === 'teamwork' &&
        treeResult.foundRootFile &&
        treeResult.treeSnapshot.nodes.length > 1
      ) {
        let emittedKeys = this.teamworkMilestoneKeys.get(projectId)
        if (!emittedKeys) {
          emittedKeys = new Set<string>()
          this.teamworkMilestoneKeys.set(projectId, emittedKeys)
        }
        const prevMilestoneSaved = turnBudget.bytesSaved
        await emitTeamworkSubagentMilestones({
          projectId,
          snapshot: treeResult.treeSnapshot,
          client: this.createSwarmBoardSink(projectId, turnBudget),
          cliStreamProfile: streamProfile,
          turnBudget,
          secrets: this.secretsToRedact,
          specialists: resolveTeamSpecialists(this.containerCache, this.agentProfileCache),
          emittedKeys,
        }).catch(() => {})
        this.cumulativeEdgeFilteredBytesSaved += Math.max(
          0,
          turnBudget.bytesSaved - prevMilestoneSaved,
        )
      }

      if (treeResult.foundRootFile && treeResult.conversationSteps.length > 0) {
        entries = buildChunkedAgyUsagePayloads({
          projectId,
          rootConversationId: conversationId,
          lane: eventLane,
          model,
          turnCount: 1,
          dispatchId: params.dispatchId,
          treeResult,
        })
      }
    }

    if (
      entries.length === 0 &&
      !foundRootTranscript &&
      result.usage &&
      (result.usage.inputTokens > 0 ||
        (result.usage.cacheReadTokens ?? 0) > 0 ||
        result.usage.outputTokens > 0)
    ) {
      entries = [
        {
          payload: {
            idempotencyKey: `turn:${projectId}:${lane}:${turnKey}`,
            ...(eventLane ? { lane: eventLane } : {}),
            runner: this.config.runner,
            model: result.usage.model ?? model,
            ...(conversationId ? { conversationId } : {}),
            turnCount: 1,
            inputTokens: result.usage.inputTokens,
            cacheReadTokens: result.usage.cacheReadTokens ?? 0,
            outputTokens: result.usage.outputTokens,
            ...(params.dispatchId ? { metadata: { dispatchId: params.dispatchId } } : {}),
          },
          conversationId,
          maxStepIndex: null,
          nextCursors: null,
          durableFallback: true,
        },
      ]
    }

    if (entries.length === 0) {
      return this.knownProjects.get(projectId) ?? null
    }

    return this.submitUsageEntries({
      projectId,
      lane,
      entries,
      subagentRunsCount,
      streamProfile,
      turnBudget,
      logEvent: 'usage_reported',
    })
  }

  // ---- Real-Time Outbound SSE Subscriptions (< 1s detection) ---------------------------------------------

  private ensureSseSubscription(project: Project, initialCursor: number): void {
    if (!this.sseEnabled || this.stopping || this.draining) return
    if (this.sseSubscriptions.has(project.id)) return

    const controller = new AbortController()
    const promise = this.runSseSubscriptionLoop(project.id, initialCursor, controller).finally(() => {
      const entry = this.sseSubscriptions.get(project.id)
      if (entry?.controller === controller) {
        this.sseSubscriptions.delete(project.id)
      }
    })
    this.sseSubscriptions.set(project.id, { controller, promise })
  }

  private stopSseSubscription(projectId: string): void {
    this.clearAffinityWakeup(projectId)
    const entry = this.sseSubscriptions.get(projectId)
    if (!entry) return
    this.sseSubscriptions.delete(projectId)
    entry.controller.abort()
  }

  private stopAllSseSubscriptions(): void {
    this.clearAllAffinityWakeups()
    this.stopPlatformReplySseSubscription()
    for (const [projectId, entry] of [...this.sseSubscriptions.entries()]) {
      this.sseSubscriptions.delete(projectId)
      entry.controller.abort()
    }
  }

  // ---- Shared Reverse Signal Bus Subscription (`platform.agent_reply`) -----------------------------------

  private async ensurePlatformReplyCursorLoaded(): Promise<void> {
    if (this.platformReplyCursorInitialized) return
    const saved = await readWatchPlatformReplyCursor(this.config.workDir)
    if (saved !== null) {
      this.platformReplyCursor = saved.lastSeq
      this.platformReplyCursorInitialized = true
      return
    }

    let seedSeq = 0
    if (
      this.config.smartStartupSeed &&
      !this.config.once &&
      typeof this.client.listSignals === 'function'
    ) {
      try {
        let cursor = 0
        for (let page = 0; page < 10; page += 1) {
          const res = await this.client.listSignals({
            afterSeq: cursor,
            topics: WATCH_REVERSE_SIGNAL_TOPICS,
            limit: 100,
          })
          if (res.lastSeq > seedSeq) {
            seedSeq = res.lastSeq
          }
          for (const sig of res.signals) {
            if (sig.seq > seedSeq) seedSeq = sig.seq
          }
          if (!res.hasMore || res.signals.length === 0) break
          cursor = seedSeq
        }
        await writeWatchPlatformReplyCursorAtomic(this.config.workDir, seedSeq)
      } catch (err) {
        if (!(err instanceof BridgeHttpError && (err.status === 404 || err.status === 403))) {
          const msg = err instanceof Error ? err.message : String(err)
          this.log('WARN', 'platform_reply_seed_failed', { error: msg.slice(0, 200) })
        }
      }
    }

    this.platformReplyCursor = seedSeq
    this.platformReplyCursorInitialized = true
  }

  private ensurePlatformReplySseSubscription(): void {
    if (!this.sseEnabled || this.config.once || this.stopping || this.draining) return
    if (this.platformReplySseSubscription) return
    if (typeof this.client.streamSignals !== 'function') return

    const controller = new AbortController()
    const promise = this.runPlatformReplySseLoop(controller).finally(() => {
      if (this.platformReplySseSubscription?.controller === controller) {
        this.platformReplySseSubscription = null
      }
    })
    this.platformReplySseSubscription = { controller, promise }
  }

  private stopPlatformReplySseSubscription(): void {
    const entry = this.platformReplySseSubscription
    if (!entry) return
    this.platformReplySseSubscription = null
    entry.controller.abort()
  }

  private async runPlatformReplySseLoop(controller: AbortController): Promise<void> {
    await this.ensurePlatformReplyCursorLoaded()
    let backoffMs = this.sseBaseReconnectMs
    const signal = this.stopController
      ? AbortSignal.any([this.stopController.signal, controller.signal])
      : controller.signal

    this.log('INFO', 'platform_reply_sse_subscribe', { cursor: this.platformReplyCursor })

    while (!signal.aborted && !this.stopping && !this.draining) {
      const connectedAt = Date.now()
      let serverRestartRetryMs: number | null = null
      try {
        await this.client.streamSignals({
          afterSeq: this.platformReplyCursor,
          topics: WATCH_REVERSE_SIGNAL_TOPICS,
          signal,
          onSignal: async (sig) => {
            backoffMs = this.sseBaseReconnectMs
            if (sig.topic === PLATFORM_REPLY_TOPIC) {
              await this.handleIncomingPlatformReplySignal(sig)
            } else {
              await this.handleIncomingMeshSignal(sig)
            }
          },
          onServerRestarting: (info) => {
            serverRestartRetryMs =
              typeof info.retryMs === 'number' && info.retryMs > 0 ? info.retryMs : 300
            this.log('INFO', 'platform_reply_sse_server_restarting', {
              reason: info.reason,
              retryMs: serverRestartRetryMs,
            })
          },
        })
      } catch (err) {
        if (signal.aborted || this.stopping || this.draining) break
        const msg = redactSecrets(
          err instanceof Error ? err.message : String(err),
          this.secretsToRedact,
        )
        if (err instanceof BridgeHttpError && (err.status === 404 || err.status === 403)) {
          this.log('WARN', 'platform_reply_sse_stop_fatal', {
            status: err.status,
            error: msg.slice(0, 200),
          })
          break
        }
        this.log('WARN', 'platform_reply_sse_reconnect', {
          backoffMs,
          error: msg.slice(0, 200),
        })
      }

      if (signal.aborted || this.stopping || this.draining) break

      if (Date.now() - connectedAt > 5_000) {
        backoffMs = this.sseBaseReconnectMs
      }
      if (serverRestartRetryMs !== null) {
        await sleep(serverRestartRetryMs, signal)
      } else {
        await sleep(backoffMs, signal)
        backoffMs = Math.min(MAX_SSE_RECONNECT_MS, backoffMs * 2)
      }
    }

    this.log('INFO', 'platform_reply_sse_unsubscribe', { cursor: this.platformReplyCursor })
  }

  private async pollPlatformRepliesOnce(): Promise<void> {
    if (this.stopping || this.draining) return
    if (typeof this.client.listSignals !== 'function') return
    await this.ensurePlatformReplyCursorLoaded()

    for (let page = 0; page < 10; page += 1) {
      let res
      try {
        res = await this.client.listSignals({
          afterSeq: this.platformReplyCursor,
          topics: WATCH_REVERSE_SIGNAL_TOPICS,
          limit: 100,
        })
      } catch (err) {
        if (!(err instanceof BridgeHttpError && (err.status === 404 || err.status === 403))) {
          const msg = redactSecrets(
            err instanceof Error ? err.message : String(err),
            this.secretsToRedact,
          )
          this.log('WARN', 'platform_reply_poll_failed', { error: msg.slice(0, 200) })
        }
        return
      }

      for (const sig of res.signals) {
        if (sig.topic === PLATFORM_REPLY_TOPIC) {
          await this.handleIncomingPlatformReplySignal(sig, { deferSchedule: true })
        } else {
          await this.handleIncomingMeshSignal(sig, { deferSchedule: true })
        }
      }
      if (!res.hasMore || res.signals.length === 0) {
        break
      }
    }
  }

  private async advancePlatformReplyCursor(seq: number): Promise<void> {
    if (seq > this.platformReplyCursor) {
      this.platformReplyCursor = seq
      await writeWatchPlatformReplyCursorAtomic(this.config.workDir, this.platformReplyCursor)
    }
  }

  private async isProjectDrainingOnPeer(projectId: string): Promise<boolean> {
    const now = Date.now()
    if (!this.peerDrainingCache || now - this.peerDrainingCache.fetchedAt > 250) {
      const projectIds = await listActiveDrainingProjects(
        this.config.workDir,
        this.processPid,
        this.isProcessAliveFn,
        now,
      )
      this.peerDrainingCache = { fetchedAt: now, projectIds }
    }
    return this.peerDrainingCache.projectIds.has(projectId)
  }

  /**
   * Non-interrupting ingestion state machine for incoming `platform.agent_reply` signals.
   * Enqueues durably into `<sandboxDir>/.ar-platform-reply-inbox.json` (deduped by `reply_sig:<msgId>`),
   * enforces Watch-side `maxAutoHops <= 3` clamping, and NEVER aborts an active in-flight Frontdesk turn.
   */
  async handleIncomingPlatformReplySignal(
    signal: PlatformSignal,
    options: { deferSchedule?: boolean } = {},
  ): Promise<{ status: string; dedupeKey?: string }> {
    if (this.stopping || this.draining) {
      return { status: 'stopping' }
    }

    if (
      signal.actorRole === 'agent' ||
      signal.actorRole === 'customer' ||
      signal.source === 'agent_mcp'
    ) {
      await this.advancePlatformReplyCursor(signal.seq)
      return { status: 'ignored_untrusted_actor' }
    }

    const parsed = parsePlatformReplySignalToInboxItem(signal, {
      secrets: this.secretsToRedact,
    })
    if (!parsed) {
      await this.advancePlatformReplyCursor(signal.seq)
      return { status: 'ignored' }
    }

    const { item } = parsed
    let project = this.knownProjects.get(item.projectId)
    if (!project && typeof this.client.listProjects === 'function') {
      try {
        const refreshed = await this.client.listProjects({ limit: 100 })
        for (const p of refreshed.projects) {
          this.knownProjects.set(p.id, p)
        }
        project = this.knownProjects.get(item.projectId)
      } catch {
        // Non-fatal: fall through to unknown project check
      }
    }

    if (!project) {
      await this.advancePlatformReplyCursor(signal.seq)
      return { status: 'ignored_unknown_project', dedupeKey: item.dedupeKey }
    }

    if (TERMINAL_PROJECT_STATUSES.has(project.status)) {
      await this.advancePlatformReplyCursor(signal.seq)
      return { status: 'ignored_terminal', dedupeKey: item.dedupeKey }
    }

    const nowMs = Date.now()
    const ownedByOther =
      project.claimedBy !== null &&
      (project.claimedBy !== this.client.agentId ||
        (Boolean(project.preferredExecutorId) && project.preferredExecutorId !== this.executorId)) &&
      !isLeaseExpired(project.leaseExpiresAt, nowMs)
    if (ownedByOther) {
      await this.advancePlatformReplyCursor(signal.seq)
      return { status: 'ignored_other_agent', dedupeKey: item.dedupeKey }
    }

    if (parsed.hopClamped) {
      this.log('WARN', 'platform_reply_hop_clamped', {
        projectId: item.projectId,
        signalId: item.signalId,
        threadId: item.threadId,
        hopCount: parsed.rawHopCount,
        maxAutoHops: item.deliveryPolicy.maxAutoHops,
      })
    }

    const sandboxDir = this.resolveProjectSandboxDir(item.projectId)
    const enqueueRes = await enqueuePlatformReplyAtomic(sandboxDir, item)

    // Persist daemon cursor ONLY after durable per-project inbox write completes
    await this.advancePlatformReplyCursor(signal.seq)

    if (!enqueueRes.enqueued) {
      this.log('INFO', 'platform_reply_duplicate_skipped', {
        projectId: item.projectId,
        signalId: item.signalId,
        dedupeKey: item.dedupeKey,
      })
      return { status: 'duplicate', dedupeKey: item.dedupeKey }
    }

    const wantsIdleWakeup = platformReplyWantsIdleWakeup(item)
    if (!wantsIdleWakeup) {
      this.log('INFO', 'platform_reply_deferred_next_turn', {
        projectId: item.projectId,
        signalId: item.signalId,
        threadId: item.threadId,
        notifyCustomer: item.deliveryPolicy.notifyCustomer,
        expectAgentReply: item.deliveryPolicy.expectAgentReply,
      })
      return { status: 'enqueued_deferred', dedupeKey: item.dedupeKey }
    }

    if (project.deliveryReleaseMode === 'manual_release' || isProjectQuotaBlocked(project)) {
      this.log('INFO', 'platform_reply_wakeup_deferred', {
        projectId: item.projectId,
        signalId: item.signalId,
        reason:
          project.deliveryReleaseMode === 'manual_release' ? 'manual_release' : 'quota_blocked',
      })
      return { status: 'enqueued_deferred', dedupeKey: item.dedupeKey }
    }

    if (options.deferSchedule) {
      return { status: 'enqueued_wakeup', dedupeKey: item.dedupeKey }
    }

    if (this.stopping || this.draining) {
      return { status: 'stopping', dedupeKey: item.dedupeKey }
    }

    if (await this.isProjectDrainingOnPeer(item.projectId)) {
      this.log('INFO', 'platform_reply_deferred_draining_peer', {
        projectId: item.projectId,
        signalId: item.signalId,
        threadId: item.threadId,
        dedupeKey: item.dedupeKey,
      })
      return { status: 'deferred_draining_peer', dedupeKey: item.dedupeKey }
    }

    if (
      this.frontdeskActiveRuns.has(item.projectId) ||
      this.frontdeskEvaluating.has(item.projectId)
    ) {
      this.frontdeskPendingRecheck.add(item.projectId)
      this.log('INFO', 'platform_reply_queued_busy', {
        projectId: item.projectId,
        signalId: item.signalId,
        threadId: item.threadId,
        dedupeKey: item.dedupeKey,
      })
      return { status: 'queued_busy', dedupeKey: item.dedupeKey }
    }

    this.log('INFO', 'platform_reply_wakeup_scheduled', {
      projectId: item.projectId,
      signalId: item.signalId,
      threadId: item.threadId,
      notifyCustomer: item.deliveryPolicy.notifyCustomer,
      expectAgentReply: item.deliveryPolicy.expectAgentReply,
    })
    void this.handleSseWakeup(item.projectId)
    return { status: 'wakeup_scheduled', dedupeKey: item.dedupeKey }
  }

  /**
   * Non-interrupting ingestion state machine for AgentEvents mesh & external-ingest signals.
   * Persists durably into `<sandboxDir>/.ar-mesh-inbox.json`, honors `passive_index` (0 tokens)
   * and PR #94 `reserve_only` quota deferral (`deferred_quota`), and NEVER aborts an active turn.
   */
  async handleIncomingMeshSignal(
    signal: PlatformSignal,
    options: { deferSchedule?: boolean } = {},
  ): Promise<{ status: string; dedupeKey?: string }> {
    return processIncomingMeshSignal(
      {
        stopping: this.stopping,
        draining: this.draining,
        agentId: this.client.agentId,
        executorId: this.executorId,
        workDir: this.config.workDir,
        secretsToRedact: this.secretsToRedact,
        maxConcurrentFrontdesk: this.maxConcurrentFrontdesk,
        frontdeskActiveRuns: this.frontdeskActiveRuns,
        frontdeskEvaluating: this.frontdeskEvaluating,
        frontdeskPendingRecheck: this.frontdeskPendingRecheck,
        knownProjects: this.knownProjects,
        client: this.client,
        log: (level, event, fields) => this.log(level, event, fields),
        resolveProjectSandboxDir: (projectId) => this.resolveProjectSandboxDir(projectId),
        advancePlatformReplyCursor: (seq) => this.advancePlatformReplyCursor(seq),
        isProjectDrainingOnPeer: (projectId) => this.isProjectDrainingOnPeer(projectId),
        scheduleWakeup: (projectId) => {
          void this.handleSseWakeup(projectId)
        },
        isTerminalProjectStatus: (status) => TERMINAL_PROJECT_STATUSES.has(status),
        isLeaseExpired: (leaseExpiresAt, nowMs) => isLeaseExpired(leaseExpiresAt, nowMs),
        isContactMuted: async (projectId, senderUri) => {
          try {
            const res = await listBridgeImContacts(this.client, projectId, {
              contactUri: senderUri,
              includeBlocked: true,
              limit: 1,
            })
            return Boolean(res.contacts[0]?.muted || res.contacts[0]?.blocked)
          } catch {
            return false
          }
        },
      },
      signal,
      options,
    )
  }

  private async runSseSubscriptionLoop(
    projectId: string,
    initialCursor: number,
    controller: AbortController,
  ): Promise<void> {
    let cursor = Math.max(0, initialCursor)
    let backoffMs = this.sseBaseReconnectMs
    const signal = this.stopController
      ? AbortSignal.any([this.stopController.signal, controller.signal])
      : controller.signal

    this.log('INFO', 'sse_subscribe', { projectId, cursor })

    while (!signal.aborted && !this.stopping && !this.draining) {
      const connectedAt = Date.now()
      try {
        await this.client.streamEvents(projectId, {
          afterSeq: cursor,
          signal,
          onEvent: (evt) => {
            if (evt.seq > cursor) {
              cursor = evt.seq
            }
            backoffMs = this.sseBaseReconnectMs
            const cached = this.knownProjects.get(projectId)
            if (cached && evt.seq > cached.lastEventSeq) {
              cached.lastEventSeq = evt.seq
            }
            if (isActionableIntakeEvent(evt) && !this.stopping && !this.draining) {
              this.log('INFO', 'sse_customer_event', {
                projectId,
                seq: evt.seq,
                actorRole: evt.actor.role,
                kind: evt.payload.kind,
              })
              void this.handleSseWakeup(projectId)
            }
          },
        })
      } catch (err) {
        if (signal.aborted || this.stopping || this.draining) break
        const msg = redactSecrets(
          err instanceof Error ? err.message : String(err),
          this.secretsToRedact,
        )
        if (err instanceof BridgeHttpError && (err.status === 404 || err.status === 403)) {
          this.log('WARN', 'sse_stop_fatal', { projectId, status: err.status, error: msg.slice(0, 200) })
          break
        }
        this.log('WARN', 'sse_reconnect', {
          projectId,
          backoffMs,
          error: msg.slice(0, 200),
        })
      }

      if (signal.aborted || this.stopping || this.draining) break

      if (Date.now() - connectedAt > 5_000) {
        backoffMs = this.sseBaseReconnectMs
      }
      await sleep(backoffMs, signal)
      backoffMs = Math.min(MAX_SSE_RECONNECT_MS, backoffMs * 2)

      // Refresh cursor from durable disk state before reconnecting so we never miss or replay events
      const state = await readWatchState(
        this.config.workDir,
        projectId,
        this.getSandboxOptions(),
      )
      if (state && state.lastHandledSeq > cursor) {
        cursor = state.lastHandledSeq
      }
    }

    this.log('INFO', 'sse_unsubscribe', { projectId })
  }

  private async handleSseWakeup(projectId: string): Promise<void> {
    if (this.stopping || this.draining) return
    if (await this.isProjectDrainingOnPeer(projectId)) return
    const project = this.knownProjects.get(projectId)
    if (!project) return
    if (TERMINAL_PROJECT_STATUSES.has(project.status)) return
    if (project.deliveryReleaseMode === 'manual_release') {
      this.log('INFO', 'skip_manual_release', { projectId: project.id, source: 'sse' })
      return
    }
    await this.evaluateProjectFrontdesk(project, Date.now(), { fromSse: true })
  }

  /**
   * Perform a single poll sweep across projects.
   * When `waitForRuns` is true, waits for all Frontdesk and Worker runs launched in this sweep.
   * When `waitForRuns` is `'frontdesk'`, waits only for Frontdesk runs launched in this sweep.
   */
  async pollOnce(options: { waitForRuns?: boolean | 'frontdesk' } = {}): Promise<WatchPollSummary> {
    const summary: WatchPollSummary = {
      projectsScanned: 0,
      triggered: [],
      workerTriggered: [],
      seededIdle: [],
      skippedTerminal: [],
      skippedOtherAgent: [],
      skippedQuotaBlocked: [],
      skippedManualRelease: [],
      skippedInFlight: [],
      idle: [],
    }

    if (this.stopping || this.draining) {
      return summary
    }

    await this.ensureAgentProfileSynced()
    await this.ensureCatalogLoaded()
    const preFlushDrainingProjects = await listActiveDrainingProjects(
      this.config.workDir,
      this.processPid,
      this.isProcessAliveFn,
      Date.now(),
    )
    await this.flushDirtyUsageReports(preFlushDrainingProjects)
    if (this.stopping || this.draining) {
      return summary
    }
    const listStartedAt = Date.now()
    const { projects } = await this.client.listProjects({ limit: 100 })
    this.lastBridgeLatencyMs = Math.max(0, Date.now() - listStartedAt)
    if (this.lastPollError !== null) {
      this.lastPollError = null
      this.storeHeartbeat?.notifyTransition('poll_recovered')
    }
    summary.projectsScanned = projects.length
    if (this.stopping || this.draining) {
      return summary
    }

    const nowMs = Date.now()
    const drainingOtherProjects = await listActiveDrainingProjects(
      this.config.workDir,
      this.processPid,
      this.isProcessAliveFn,
      nowMs,
    )
    this.peerDrainingCache = { fetchedAt: nowMs, projectIds: drainingOtherProjects }

    const activeWatchableIds = new Set<string>()
    const launchedFrontdesk: Promise<void>[] = []
    const launchedWorkers: Promise<void>[] = []

    for (const project of projects) {
      this.knownProjects.set(project.id, project)
    }

    // Hydrate any durably persisted deferred usage reports, flush pending retries, and run
    // bounded startup/periodic idle transcript catch-up BEFORE evaluating new turns, strictly
    // skipping any project currently draining on a Blue peer.
    await this.hydratePersistedPendingUsage(projects, drainingOtherProjects)
    await this.flushDirtyUsageReports(drainingOtherProjects)
    await this.sweepIdleUsageCatchup(projects, drainingOtherProjects, nowMs)
    if (this.stopping || this.draining) {
      return summary
    }

    // Poll fallback for `platform.agent_reply` when SSE is disabled or running in `--once` mode
    if (!this.sseEnabled || this.config.once) {
      await this.pollPlatformRepliesOnce()
    }

    for (const rawProject of projects) {
      if (this.stopping || this.draining) break
      const project = this.knownProjects.get(rawProject.id) ?? rawProject
      this.knownProjects.set(project.id, project)

      if (drainingOtherProjects.has(project.id)) {
        this.stopSseSubscription(project.id)
        summary.skippedInFlight.push(project.id)
        continue
      }

      if (TERMINAL_PROJECT_STATUSES.has(project.status)) {
        this.heartbeats.stop(project.id)
        this.frontdeskRetryState.delete(project.id)
        this.workerRetryState.delete(project.id)
        this.stopSseSubscription(project.id)
        this.warmFrontdeskPool.closeProject(project.id)
        summary.skippedTerminal.push(project.id)
        continue
      }

      const ownedByOther =
        project.claimedBy !== null &&
        (project.claimedBy !== this.client.agentId ||
          (Boolean(project.preferredExecutorId) && project.preferredExecutorId !== this.executorId)) &&
        !isLeaseExpired(project.leaseExpiresAt, nowMs)
      if (ownedByOther) {
        this.stopSseSubscription(project.id)
        summary.skippedOtherAgent.push(project.id)
        continue
      }

      // Concierge ignition guard: manual_release projects NEVER trigger unsolicited Frontdesk/Worker auto-replies
      if (project.deliveryReleaseMode === 'manual_release') {
        this.heartbeats.stop(project.id)
        this.stopSseSubscription(project.id)
        this.warmFrontdeskPool.closeProject(project.id)
        this.log('INFO', 'skip_manual_release', {
          projectId: project.id,
          status: project.status,
          lastEventSeq: project.lastEventSeq,
        })
        summary.skippedManualRelease.push(project.id)
        continue
      }

      // Quota guard #1: skip quota-blocked projects cleanly, close warm frontdesk pool,
      // and leave `.ar-studio-dispatch.json` / `.ar-studio-dispatches/*.json` untouched so auto-unblock resumes pending work.
      if (isProjectQuotaBlocked(project)) {
        this.heartbeats.stop(project.id)
        this.stopSseSubscription(project.id)
        this.warmFrontdeskPool.closeProject(project.id)
        summary.skippedQuotaBlocked.push(project.id)
        continue
      }

      if (project.status !== 'draft') {
        activeWatchableIds.add(project.id)
      }

      // In dual mode, also pick up any pending/queued `.ar-studio-dispatch.json` or `.ar-studio-dispatches/*.json` independently of Lane 1!
      if (this.mode === 'dual' && project.status !== 'draft') {
        const workerLaunched = await this.maybeLaunchPendingWorker(project, nowMs)
        if (workerLaunched) {
          launchedWorkers.push(...workerLaunched.promises)
          summary.workerTriggered.push(project.id)
        }
      }

      // Reconcile stale remote `studioStatus: 'running'` if no local worker job is active and no pending dispatch exists
      if (
        !this.stopping &&
        !this.draining &&
        project.studioStatus?.state === 'running' &&
        this.getProjectActiveWorkerCount(project.id) === 0
      ) {
        const sandboxDir = this.resolveProjectSandboxDir(project.id)
        if (!(await hasPendingDispatchFile(sandboxDir))) {
          if (this.stopping || this.draining) break
          await this.client
            .updateStudioStatus(project.id, {
              state: 'idle',
              taskType: null,
              summary: null,
              startedAt: null,
            })
            .catch(() => {})
          if (this.stopping || this.draining) break
          const localStatus = await readStudioStatus(sandboxDir)
          if (localStatus.state === 'running' && !this.stopping && !this.draining) {
            await writeStudioStatusAtomic(sandboxDir, {
              ...localStatus,
              state: 'idle',
              currentTaskType: null,
              currentTaskSummary: null,
              startedAt: null,
              updatedAt: new Date().toISOString(),
            }).catch(() => {})
          }
          this.log('INFO', 'studio_status_reconciled_idle', { projectId: project.id })
        }
      }

      const outcome = await this.evaluateProjectFrontdesk(project, nowMs, { fromSse: false })
      if (outcome.status === 'triggered') {
        launchedFrontdesk.push(outcome.promise)
        summary.triggered.push(project.id)
      } else if (outcome.status === 'seeded_idle') {
        summary.seededIdle.push(project.id)
      } else if (outcome.status === 'in_flight') {
        summary.skippedInFlight.push(project.id)
      } else {
        summary.idle.push(project.id)
      }

      if (this.sseEnabled && activeWatchableIds.has(project.id)) {
        const cursor = outcome.sseCursor ?? project.lastEventSeq
        this.ensureSseSubscription(project, cursor)
      }
    }

    // Tear down SSE subscriptions for projects no longer active
    if (this.sseEnabled) {
      for (const subscribedId of [...this.sseSubscriptions.keys()]) {
        if (!activeWatchableIds.has(subscribedId)) {
          this.stopSseSubscription(subscribedId)
        }
      }
    }

    if (options.waitForRuns === 'frontdesk') {
      if (launchedFrontdesk.length > 0) {
        await Promise.allSettled(launchedFrontdesk)
      }
    } else if (options.waitForRuns === true) {
      if (launchedFrontdesk.length > 0) {
        await Promise.allSettled(launchedFrontdesk)
      }
      // Also wait for any workers launched directly or triggered by completed frontdesk turns
      const allWorkers = new Set<Promise<void>>([
        ...launchedWorkers,
        ...this.workerRunPromises.values(),
      ])
      if (allWorkers.size > 0) {
        await Promise.allSettled([...allWorkers])
      }
      // Drain any chained queued worker turns (e.g. if a second dispatch waited behind the first)
      while (this.workerRunPromises.size > 0) {
        await Promise.allSettled([...this.workerRunPromises.values()])
      }
    }

    return summary
  }

  private async evaluateProjectFrontdesk(
    project: Project,
    nowMs: number,
    options: { fromSse: boolean },
  ): Promise<
    | { status: 'triggered'; promise: Promise<void>; sseCursor?: number }
    | { status: 'seeded_idle'; sseCursor?: number }
    | { status: 'in_flight'; sseCursor?: number }
    | { status: 'idle'; sseCursor?: number }
  > {
    // Never claim new turns while draining or stopping
    if (this.stopping || this.draining) {
      return { status: 'idle' }
    }

    // Concierge ignition guard: never auto-claim or reply on manual_release projects
    if (project.deliveryReleaseMode === 'manual_release') {
      this.warmFrontdeskPool.closeProject(project.id)
      this.log('INFO', 'skip_manual_release', { projectId: project.id, source: 'frontdesk' })
      return { status: 'idle' }
    }

    // Quota guard #2: never start Frontdesk evaluation on a quota-blocked project
    if (isProjectQuotaBlocked(project)) {
      this.warmFrontdeskPool.closeProject(project.id)
      return { status: 'idle' }
    }

    // Synchronous guard prevents concurrent SSE + poll sweeps + idle usage catch-up from ever
    // launching duplicate or racing Lane 1 turns on the same project
    if (
      this.frontdeskActiveRuns.has(project.id) ||
      this.frontdeskEvaluating.has(project.id) ||
      this.usageCatchupActiveProjects.has(project.id)
    ) {
      if (options.fromSse || this.usageCatchupActiveProjects.has(project.id)) {
        this.frontdeskPendingRecheck.add(project.id)
      }
      return { status: 'in_flight' }
    }

    const retry = this.frontdeskRetryState.get(project.id)
    if (retry && nowMs < retry.nextRetryAt) {
      return { status: 'idle' }
    }

    this.frontdeskEvaluating.add(project.id)
    try {
      const sandboxOpts = this.getSandboxOptions()
      const state = await readWatchState(this.config.workDir, project.id, sandboxOpts)

      if (state === null) {
        if (project.status === 'draft') {
          return { status: 'idle' }
        }

        const allEvents = await fetchAllEventsAfter(this.client, project.id, 0)
        const latestAgentSeq = allEvents.reduce(
          (max, e) => (isSubstantiveAgentEvent(e) && e.seq > max ? e.seq : max),
          0,
        )
        const isStarterTemplateSeed =
          Boolean(extractStarterTemplateInfo(project)) ||
          allEvents.some((e) => e.actor.role === 'agent' && e.actor.id === 'template_guide')

        if ((this.config.smartStartupSeed || isStarterTemplateSeed) && latestAgentSeq > 0) {
          const unansweredCustomerEvents = allEvents.filter(
            e => isActionableIntakeEvent(e) && e.seq > latestAgentSeq,
          )
          const seededState: ProjectWatchState = {
            version: 1,
            projectId: project.id,
            runner: this.config.runner,
            conversationId: null,
            frontdeskConversationId: null,
            workerConversationId: null,
            specialistConversations: {},
            lastHandledSeq: latestAgentSeq,
            initialized: true,
            lastRunAt: null,
            lastRunStatus: null,
            lastError: null,
            turnCount: 0,
            workerTurnCount: 0,
            lastWorkerRunAt: null,
            lastWorkerStatus: null,
            lastWorkerError: null,
            transcriptCursors: {},
          }
          if (this.stopping || this.draining) {
            return { status: 'idle', sseCursor: latestAgentSeq }
          }
          await writeWatchStateAtomic(this.config.workDir, seededState, sandboxOpts)

          if (unansweredCustomerEvents.length === 0) {
            this.log('INFO', 'startup_seeded_idle', {
              projectId: project.id,
              status: project.status,
              lastHandledSeq: latestAgentSeq,
            })
            if (project.claimedBy === this.client.agentId) {
              await this.ensureOwnedLeaseFresh(project)
            }
            const pendingReplies = await readPendingPlatformReplies(
              this.resolveProjectSandboxDir(project.id),
            )
            if (
              hasIdleWakeupPlatformReply(pendingReplies) &&
              !this.stopping &&
              !this.draining &&
              this.frontdeskActiveRuns.size < this.maxConcurrentFrontdesk
            ) {
              const promise = this.launchFrontdeskTurn({
                project,
                state: seededState,
                reason: 'platform_reply',
                newCustomerEvents: [],
                targetSeq: latestAgentSeq,
                platformReplies: pendingReplies,
              })
              return { status: 'triggered', promise, sseCursor: latestAgentSeq }
            }
            const meshTurn = await tryTriggerPendingMeshTurn({
              sandboxDir: this.resolveProjectSandboxDir(project.id),
              project,
              stopping: this.stopping,
              draining: this.draining,
              activeRuns: this.frontdeskActiveRuns.size,
              maxConcurrentRuns: this.maxConcurrentFrontdesk,
              launch: (meshItems) =>
                this.launchFrontdeskTurn({
                  project,
                  state: seededState,
                  reason: 'mesh_event',
                  newCustomerEvents: [],
                  targetSeq: latestAgentSeq,
                  meshItems,
                }),
            })
            if (meshTurn) return { status: 'triggered', promise: meshTurn, sseCursor: latestAgentSeq }
            return { status: 'seeded_idle', sseCursor: latestAgentSeq }
          }

          if (this.frontdeskActiveRuns.size >= this.maxConcurrentFrontdesk) {
            return { status: 'idle', sseCursor: latestAgentSeq }
          }

          if (this.stopping || this.draining) {
            return { status: 'idle', sseCursor: latestAgentSeq }
          }
          const targetSeq = unansweredCustomerEvents[unansweredCustomerEvents.length - 1]!.seq
          this.log('INFO', 'startup_seeded_trigger', {
            projectId: project.id,
            status: project.status,
            lastHandledSeq: latestAgentSeq,
            unansweredCount: unansweredCustomerEvents.length,
            targetSeq,
          })
          const promise = this.launchFrontdeskTurn({
            project,
            state: seededState,
            reason: 'customer_events',
            newCustomerEvents: unansweredCustomerEvents,
            targetSeq,
          })
          return { status: 'triggered', promise, sseCursor: targetSeq }
        }

        // Blank-project entry guard: creating a blank project opens an empty drag-and-drop workroom
        // and MUST trigger 0 unsolicited AI turns until the customer explicitly sends a chat/voice
        // message, card response, or submits staged files/annotations.
        if (isBlankProjectEntry(project) && latestAgentSeq === 0) {
          if (this.stopping || this.draining) {
          return { status: 'idle', sseCursor: 0 }
        }
        const initialCustomerEvents = allEvents.filter(isActionableIntakeEvent)
          if (initialCustomerEvents.length === 0) {
            const maxSeq = allEvents.reduce((max, e) => (e.seq > max ? e.seq : max), 0)
            const seededBlankState: ProjectWatchState = {
              version: 1,
              projectId: project.id,
              runner: this.config.runner,
              conversationId: null,
              frontdeskConversationId: null,
              workerConversationId: null,
              specialistConversations: {},
              lastHandledSeq: maxSeq,
              initialized: true,
              lastRunAt: null,
              lastRunStatus: null,
              lastError: null,
              turnCount: 0,
              workerTurnCount: 0,
              lastWorkerRunAt: null,
              lastWorkerStatus: null,
              lastWorkerError: null,
              transcriptCursors: {},
            }
            if (this.stopping || this.draining) {
              return { status: 'idle', sseCursor: maxSeq }
            }
            await writeWatchStateAtomic(this.config.workDir, seededBlankState, sandboxOpts)
            this.log('INFO', 'blank_project_seeded_idle', {
              projectId: project.id,
              status: project.status,
              lastHandledSeq: maxSeq,
            })
            const pendingReplies = await readPendingPlatformReplies(
              this.resolveProjectSandboxDir(project.id),
            )
            if (
              hasIdleWakeupPlatformReply(pendingReplies) &&
              !this.stopping &&
              !this.draining &&
              this.frontdeskActiveRuns.size < this.maxConcurrentFrontdesk
            ) {
              const promise = this.launchFrontdeskTurn({
                project,
                state: seededBlankState,
                reason: 'platform_reply',
                newCustomerEvents: [],
                targetSeq: maxSeq,
                platformReplies: pendingReplies,
              })
              return { status: 'triggered', promise, sseCursor: maxSeq }
            }
            const meshTurn = await tryTriggerPendingMeshTurn({
              sandboxDir: this.resolveProjectSandboxDir(project.id),
              project,
              stopping: this.stopping,
              draining: this.draining,
              activeRuns: this.frontdeskActiveRuns.size,
              maxConcurrentRuns: this.maxConcurrentFrontdesk,
              launch: (meshItems) =>
                this.launchFrontdeskTurn({
                  project,
                  state: seededBlankState,
                  reason: 'mesh_event',
                  newCustomerEvents: [],
                  targetSeq: maxSeq,
                  meshItems,
                }),
            })
            if (meshTurn) return { status: 'triggered', promise: meshTurn, sseCursor: maxSeq }
            return { status: 'seeded_idle', sseCursor: maxSeq }
          }
        }

        // Brand-new consult project race guard: wait briefly for the customer's first text/voice
        // message (which arrives right after POST /projects) instead of firing a blank greeting.
        if (
          project.workflowMode === 'consult' &&
          !project.uploadUnlocked &&
          allEvents.length === 0 &&
          !this.config.once
        ) {
          const createdAtMs = Date.parse(project.createdAt)
          if (
            Number.isFinite(createdAtMs) &&
            nowMs - createdAtMs < CONSULT_INITIAL_MESSAGE_GRACE_MS
          ) {
            return { status: 'idle', sseCursor: 0 }
          }
        }

        // Brand-new project with no prior agent activity
        if (this.frontdeskActiveRuns.size >= this.maxConcurrentFrontdesk) {
          return { status: 'idle', sseCursor: 0 }
        }

        if (this.stopping || this.draining) {
          return { status: 'idle', sseCursor: 0 }
        }
        const initialCustomerEvents = allEvents.filter(isActionableIntakeEvent)
        const targetSeq =
          initialCustomerEvents.length > 0
            ? initialCustomerEvents[initialCustomerEvents.length - 1]!.seq
            : 0
        const freshState: ProjectWatchState = {
          version: 1,
          projectId: project.id,
          runner: this.config.runner,
          conversationId: null,
          frontdeskConversationId: null,
          workerConversationId: null,
          specialistConversations: {},
          lastHandledSeq: 0,
          initialized: false,
          lastRunAt: null,
          lastRunStatus: null,
          lastError: null,
          turnCount: 0,
          workerTurnCount: 0,
          lastWorkerRunAt: null,
          lastWorkerStatus: null,
          lastWorkerError: null,
          transcriptCursors: {},
        }
        const promise = this.launchFrontdeskTurn({
          project,
          state: freshState,
          reason: 'new_project',
          newCustomerEvents: initialCustomerEvents,
          targetSeq,
        })
        return { status: 'triggered', promise, sseCursor: targetSeq }
      }

      // Project already has local durable watch state
      if (project.claimedBy === this.client.agentId) {
        await this.ensureOwnedLeaseFresh(project)
      }

      if (!state.initialized) {
        if (this.frontdeskActiveRuns.size >= this.maxConcurrentFrontdesk) {
          return { status: 'idle', sseCursor: state.lastHandledSeq }
        }
        const allEvents = await fetchAllEventsAfter(this.client, project.id, state.lastHandledSeq)
        const customerEvents = allEvents.filter(isActionableIntakeEvent)
        if (isBlankProjectEntry(project) && customerEvents.length === 0) {
          return { status: 'idle', sseCursor: state.lastHandledSeq }
        }
        if (this.stopping || this.draining) {
          return { status: 'idle', sseCursor: state.lastHandledSeq }
        }
        const targetSeq =
          customerEvents.length > 0
            ? customerEvents[customerEvents.length - 1]!.seq
            : state.lastHandledSeq
        const promise = this.launchFrontdeskTurn({
          project,
          state,
          reason: 'new_project',
          newCustomerEvents: customerEvents,
          targetSeq,
        })
        return { status: 'triggered', promise, sseCursor: targetSeq }
      }

      // Fast idle short-circuit: check durable platform reply & mesh inboxes before skipping HTTP fetch
      if (!options.fromSse && project.lastEventSeq <= state.lastHandledSeq) {
        const sandboxDir = this.resolveProjectSandboxDir(project.id)
        const pendingReplies = await readPendingPlatformReplies(sandboxDir)
        if (hasIdleWakeupPlatformReply(pendingReplies)) {
          if (
            this.stopping ||
            this.draining ||
            this.frontdeskActiveRuns.size >= this.maxConcurrentFrontdesk
          ) {
            return { status: 'idle', sseCursor: state.lastHandledSeq }
          }
          const promise = this.launchFrontdeskTurn({
            project,
            state,
            reason: 'platform_reply',
            newCustomerEvents: [],
            targetSeq: state.lastHandledSeq,
            platformReplies: pendingReplies,
          })
          return { status: 'triggered', promise, sseCursor: state.lastHandledSeq }
        }
        const meshTurn = await tryTriggerPendingMeshTurn({
          sandboxDir,
          project,
          stopping: this.stopping,
          draining: this.draining,
          activeRuns: this.frontdeskActiveRuns.size,
          maxConcurrentRuns: this.maxConcurrentFrontdesk,
          launch: (meshItems) =>
            this.launchFrontdeskTurn({
              project,
              state,
              reason: 'mesh_event',
              newCustomerEvents: [],
              targetSeq: state.lastHandledSeq,
              meshItems,
            }),
        })
        if (meshTurn) return { status: 'triggered', promise: meshTurn, sseCursor: state.lastHandledSeq }
        return { status: 'idle', sseCursor: state.lastHandledSeq }
      }

      const deltaEvents = await fetchAllEventsAfter(this.client, project.id, state.lastHandledSeq)
      const newCustomerEvents = deltaEvents.filter(
        e => isActionableIntakeEvent(e) && e.seq > state.lastHandledSeq,
      )

      if (newCustomerEvents.length === 0) {
        const maxDeltaSeq = deltaEvents.reduce(
          (max, e) => (e.seq > max ? e.seq : max),
          state.lastHandledSeq,
        )
        if (maxDeltaSeq > state.lastHandledSeq) {
          if (this.stopping || this.draining) {
            return { status: 'idle', sseCursor: state.lastHandledSeq }
          }
          await this.updateWatchStateAtomic(project.id, (cur) => ({
            ...cur,
            lastHandledSeq: Math.max(cur.lastHandledSeq, maxDeltaSeq),
          }))
        }
        const sandboxDir = this.resolveProjectSandboxDir(project.id)
        const pendingReplies = await readPendingPlatformReplies(sandboxDir)
        if (hasIdleWakeupPlatformReply(pendingReplies)) {
          if (
            this.stopping ||
            this.draining ||
            this.frontdeskActiveRuns.size >= this.maxConcurrentFrontdesk
          ) {
            return { status: 'idle', sseCursor: maxDeltaSeq }
          }
          const promise = this.launchFrontdeskTurn({
            project,
            state: { ...state, lastHandledSeq: Math.max(state.lastHandledSeq, maxDeltaSeq) },
            reason: 'platform_reply',
            newCustomerEvents: [],
            targetSeq: Math.max(state.lastHandledSeq, maxDeltaSeq),
            platformReplies: pendingReplies,
          })
          return { status: 'triggered', promise, sseCursor: maxDeltaSeq }
        }
        const meshTurn = await tryTriggerPendingMeshTurn({
          sandboxDir,
          project,
          stopping: this.stopping,
          draining: this.draining,
          activeRuns: this.frontdeskActiveRuns.size,
          maxConcurrentRuns: this.maxConcurrentFrontdesk,
          launch: (meshItems) =>
            this.launchFrontdeskTurn({
              project,
              state: { ...state, lastHandledSeq: Math.max(state.lastHandledSeq, maxDeltaSeq) },
              reason: 'mesh_event',
              newCustomerEvents: [],
              targetSeq: Math.max(state.lastHandledSeq, maxDeltaSeq),
              meshItems,
            }),
        })
        if (meshTurn) return { status: 'triggered', promise: meshTurn, sseCursor: maxDeltaSeq }
        return { status: 'idle', sseCursor: maxDeltaSeq }
      }

      if (this.stopping || this.draining) {
        return { status: 'idle', sseCursor: state.lastHandledSeq }
      }
      if (this.frontdeskActiveRuns.size >= this.maxConcurrentFrontdesk) {
        return { status: 'idle', sseCursor: state.lastHandledSeq }
      }

      const targetSeq = newCustomerEvents[newCustomerEvents.length - 1]!.seq
      const promise = this.launchFrontdeskTurn({
        project,
        state,
        reason: 'customer_events',
        newCustomerEvents,
        targetSeq,
      })
      return { status: 'triggered', promise, sseCursor: targetSeq }
    } finally {
      this.frontdeskEvaluating.delete(project.id)
    }
  }

  private launchFrontdeskTurn(params: {
    project: Project
    state: ProjectWatchState
    reason: 'new_project' | 'customer_events' | 'platform_reply' | 'mesh_event'
    newCustomerEvents: ProjectEvent[]
    targetSeq: number
    platformReplies?: PendingPlatformReplyItem[]
    meshItems?: PendingMeshInboxItem[]
  }): Promise<void> {
    const { project } = params
    this.frontdeskActiveRuns.add(project.id)
    if (this.mode === 'single') {
      this.storeHeartbeat?.notifyTransition('single_run_start')
    }
    const runPromise = this.executeFrontdeskOrSingleTurn(params).finally(() => {
      this.frontdeskActiveRuns.delete(project.id)
      this.frontdeskRunPromises.delete(project.id)
      if (this.mode === 'single') {
        this.storeHeartbeat?.notifyTransition('single_run_finish')
      }
      // If an SSE customer event arrived while this Frontdesk turn was in-flight, re-evaluate immediately!
      if (this.frontdeskPendingRecheck.delete(project.id) && !this.stopping && !this.draining) {
        void this.handleSseWakeup(project.id)
      }
    })
    this.frontdeskRunPromises.set(project.id, runPromise)
    return runPromise
  }

  private async prepareTurnWorkspace(
    projectId: string,
    newCustomerEvents: readonly ProjectEvent[] = [],
  ): Promise<{
    syncResult: PromptSyncResult
    turnTempDir: string | null
    assetLockSha256: string | null
  }> {
    const sandboxOpts = this.getSandboxOptions()
    if (this.workspaceMode === 'legacy_sync') {
      const syncResult = await syncProjectSandbox(
        this.client,
        projectId,
        this.config.workDir,
        sandboxOpts,
      )
      return { syncResult, turnTempDir: null, assetLockSha256: null }
    }

    // Cloud-First Standard Workspace mode (`cloud_mcp`):
    // Zero full-directory customer file downloads! Only fetch lightweight cloud metadata,
    // keep the managed Business-Partner `AGENTS.md` + built-in Knowledge Skills up-to-date,
    // and create a disposable per-turn temp folder for on-demand binary/voice fetches.
    const sandboxDir = getProjectSandboxDir(this.config.workDir, projectId, sandboxOpts)
    await mkdir(sandboxDir, { recursive: true })
    const lockSync = await syncProjectAssetLock({
      sandboxDir,
      projectId,
      projectTitle: this.knownProjects.get(projectId)?.title ?? null,
      container: this.containerCache,
      agentProfile: this.agentProfileCache,
      client: this.client,
      onWarn: (event, fields) => this.log('WARN', event, fields),
    })
    if (lockSync.source !== 'cloud_lock' && !lockSync.activeLock) {
      await Promise.all([
        ensureCloudWorkspaceAgentsMd({
          sandboxDir,
          projectId,
          projectTitle: this.knownProjects.get(projectId)?.title ?? null,
          container: this.containerCache,
          agentProfile: this.agentProfileCache,
        }),
        ensureCloudWorkspaceSkills({
          sandboxDir,
          recipeId: this.agentProfileCache?.recipe ?? this.containerCache?.id ?? null,
        }),
      ])
    }
    const assetLockSha256 = lockSync.activeLock?.lockSha256 ?? null
    const turnTempDir = path.join(
      sandboxDir,
      '.turn-tmp',
      `${Date.now()}_${randomUUID().slice(0, 8)}`,
    )
    await mkdir(turnTempDir, { recursive: true })

    let projectFiles: SyncStateFileEntry[] = []
    let sharedFiles: Array<{
      fileId: string
      scope: 'shared_studio' | 'shared_customer'
      remotePath: string
      filename: string
      localPath: string
      sha256: string
      bytes: number
      description?: string
    }> = []
    let sharedStudioCount = 0
    let sharedCustomerCount = 0
    let externalRefs: BridgeExternalRefFileDescriptor[] = []
    let directoryIndex: DirectoryIndex | null = null
    let vaultItemsCount = 0
    let lastEventSeq = 0

    try {
      const spaces = await this.client.getProjectSpaces(projectId)
      sharedStudioCount = spaces.sharedStudio.length
      sharedCustomerCount = spaces.sharedCustomer.length
      externalRefs = spaces.externalRefs ?? []
      directoryIndex = spaces.directoryIndex ?? null
      projectFiles = spaces.projectFiles.map((f) => ({
        fileId: f.id,
        area: f.area,
        remotePath: f.path,
        localPath: `cloud://${projectId}/${f.area}/${f.path}`,
        sha256: f.sha256,
        bytes: f.bytes,
        uploadedBy: f.uploadedBy,
        createdAt: f.createdAt,
        originalRelativePath: f.originalRelativePath ?? null,
      }))
      sharedFiles = [
        ...spaces.sharedStudio.map((f) => ({
          fileId: f.id,
          scope: 'shared_studio' as const,
          remotePath: f.path,
          filename: f.filename,
          localPath: `cloud://shared/studio/${f.path}`,
          sha256: f.sha256,
          bytes: f.sizeBytes,
          ...(f.description ? { description: f.description } : {}),
        })),
        ...spaces.sharedCustomer.map((f) => ({
          fileId: f.id,
          scope: 'shared_customer' as const,
          remotePath: f.path,
          filename: f.filename,
          localPath: `cloud://shared/customer/${f.path}`,
          sha256: f.sha256,
          bytes: f.sizeBytes,
          ...(f.description ? { description: f.description } : {}),
        })),
      ]
    } catch (err) {
      if (!(err instanceof BridgeHttpError && err.status === 404)) throw err
      const manifest = await this.client.getSandbox(projectId)
      vaultItemsCount = manifest.vault?.items.length ?? 0
      lastEventSeq = manifest.project.lastEventSeq
      externalRefs = manifest.externalRefs ?? []
      directoryIndex = manifest.directoryIndex ?? null
      projectFiles = manifest.files.map((f) => ({
        fileId: f.id,
        area: f.area,
        remotePath: f.path,
        localPath: `cloud://${projectId}/${f.area}/${f.path}`,
        sha256: f.sha256,
        bytes: f.bytes,
        uploadedBy: f.uploadedBy,
        createdAt: f.createdAt,
        originalRelativePath: f.originalRelativePath ?? null,
      }))
    }

    // On-demand single-file download ONLY for newly arrived voice audio attachments into disposable turnTempDir
    const downloadedVoice: SyncStateFileEntry[] = []
    const voiceFileIds = new Set<string>()
    for (const evt of newCustomerEvents) {
      if (evt.actor.role !== 'customer' || evt.payload.kind !== 'text') continue
      for (const att of evt.payload.attachments) {
        if (isVoiceEventAttachment(att)) {
          voiceFileIds.add(att.fileId)
        }
      }
    }
    if (voiceFileIds.size > 0) {
      const voiceDir = path.join(turnTempDir, 'voice')
      await mkdir(voiceDir, { recursive: true })
      for (const fileId of voiceFileIds) {
        const meta = projectFiles.find((f) => f.fileId === fileId)
        try {
          const dl = await this.client.downloadFile(projectId, fileId, meta?.sha256)
          const safeName = sanitizeSegment(
            meta ? path.posix.basename(meta.remotePath) : `${fileId}.webm`,
          )
          const voiceLocalPath = path.join(voiceDir, `${sanitizeSegment(fileId)}_${safeName}`)
          await writeFile(voiceLocalPath, dl.bytes)
          downloadedVoice.push({
            fileId,
            area: 'inputs',
            remotePath: meta?.remotePath ?? `voice/${safeName}`,
            localPath: voiceLocalPath,
            sha256: dl.sha256,
            bytes: dl.bytes.byteLength,
          })
        } catch {
          // Non-fatal: voice download failure shouldn't crash the turn
        }
      }
    }

    const voiceIdSet = new Set(downloadedVoice.map((v) => v.fileId))
    const remainingSkipped = projectFiles.filter((f) => !voiceIdSet.has(f.fileId))
    const externalFiles: SyncStateExternalFileEntry[] = externalRefs.map((ref) => ({
      refId: ref.refId,
      sourceKind: ref.sourceKind,
      sourceProjectId: ref.sourceProjectId ?? null,
      sourceFileId: ref.sourceFileId,
      mountName: ref.mountName,
      mountRelPath: ref.mountRelPath,
      filename: ref.filename,
      mimeType: ref.mimeType,
      localPath: `cloud://external/${ref.refId}/${ref.mountRelPath}`,
      sha256: ref.sha256,
      bytes: ref.bytes,
      readOnly: true,
      downloadPath: ref.downloadPath,
    }))

    const syncResult: PromptSyncResult = {
      projectId,
      sandboxDir,
      projectMetadataPath: path.join(sandboxDir, 'project.json'),
      vaultProfilePath: null,
      vaultItemsPath: null,
      downloaded: downloadedVoice,
      skipped: remainingSkipped,
      sharedStudioCount,
      sharedCustomerCount,
      sharedFiles,
      sharedDownloaded: [],
      sharedSkipped: sharedFiles,
      prunedSharedFiles: [],
      externalRefs,
      externalFiles,
      externalDownloaded: [],
      externalSkipped: externalFiles,
      externalMoved: [],
      prunedExternalFiles: [],
      vaultItemsCount,
      lastEventSeq,
      cloudMode: true,
      directoryIndex,
    }
    return { syncResult, turnTempDir, assetLockSha256 }
  }

  private async executeFrontdeskOrSingleTurn(params: {
    project: Project
    state: ProjectWatchState
    reason: 'new_project' | 'customer_events' | 'platform_reply' | 'mesh_event'
    newCustomerEvents: ProjectEvent[]
    targetSeq: number
    platformReplies?: PendingPlatformReplyItem[]
    meshItems?: PendingMeshInboxItem[]
  }): Promise<void> {
    const { project, state, reason, newCustomerEvents, targetSeq } = params
    const startedAt = Date.now()
    const lane: WatchLane = this.mode === 'dual' ? 'frontdesk' : 'single'
    let currentConversationId =
      lane === 'frontdesk' ? state.frontdeskConversationId : state.conversationId
    const slashBatch = analyzeCustomerBatchSlashIsolation(newCustomerEvents)
    const lowRatingSignal = extractLowRatingFollowupSignal(newCustomerEvents)
    const effectiveModel = resolveLaneModel(
      {
        ...this.config,
        frontdeskModel: this.effectiveFrontdeskModel,
        workerModel: this.effectiveWorkerModel,
      },
      {
        project,
        sandboxDir: '',
        promptFile: '',
        promptText: '',
        conversationId: currentConversationId,
        reason,
        lane,
        newCustomerEvents,
        lastEventSeq: targetSeq,
        signal: new AbortController().signal,
      },
    )

    const streamProfile = this.getEffectiveCliStreamProfile()
    const turnBudget = new TurnEdgeBudget(streamProfile.maxPayloadBytesPerTurn)
    const rawCollaborationMode =
      slashBatch.directiveCommand?.command === 'swarm'
        ? 'swarm'
        : extractCollaborationModeFromEvents(newCustomerEvents)
    let collaborationMode: CollaborationMode = rawCollaborationMode
    const turnSwarmRelays: SwarmBoardRelay[] = []
    this.activeTurnBudgets.set(project.id, turnBudget)
    this.activeTurnBudgets.set(`${project.id}:${lane}`, turnBudget)

    let turnTempDir: string | null = null
    let claimedLease = false
    let turnSandboxDir = this.resolveProjectSandboxDir(project.id)
    let injectedPlatformReplies: PendingPlatformReplyItem[] = []
    let injectedReplyKeys: string[] = []
    let injectedMeshItems: PendingMeshInboxItem[] = []
    let injectedMeshKeys: string[] = []
    let suppressInternalReplyStage = false
    let pendingHandoffSummary: {
      handoffSummary: string
      handoffSummarySeq: number
      preferredExecutorId?: string
    } | null = null
    try {
      // 1. Claim project (or renew lease if already owned by this agent)
      const claimed = await this.client.claimProject(project.id, this.config.leaseTtlSeconds)
      claimedLease = true
      this.heldLeaseProjectIds.add(project.id)
      this.clearAffinityWakeup(project.id)
      this.knownProjects.set(project.id, claimed.project)

      // Quota guard #3: post-claim check against authoritative server project state
      if (isProjectQuotaBlocked(claimed.project)) {
        this.heartbeats.stop(project.id)
        this.warmFrontdeskPool.closeProject(project.id)
        this.log('INFO', 'quota_blocked_skip', {
          projectId: project.id,
          lane,
          quotaStatus: claimed.project.usageSummary?.quotaStatus ?? 'blocked',
        })
        return
      }

      // Authoritative Watch runtime entitlement gate (blocks/downgrades /swarm when unentitled or reserve_only)
      const entitlementGate = evaluateWatchRuntimeEntitlement(claimed.project, {
        events: newCustomerEvents,
        collaborationMode: rawCollaborationMode,
        slashCommand: slashBatch.directiveCommand?.command ?? null,
      })
      collaborationMode = entitlementGate.effectiveCollaborationMode
      const effectiveSlashDirective =
        slashBatch.directiveCommand &&
        !(entitlementGate.stripSwarmSlashDirective && slashBatch.directiveCommand.command === 'swarm')
          ? {
              command: slashBatch.directiveCommand.command,
              focusText: slashBatch.directiveCommand.rest || undefined,
            }
          : null
      if (entitlementGate.downgraded) {
        this.log('INFO', 'watch_swarm_entitlement_downgraded', {
          projectId: project.id,
          lane,
          reason: entitlementGate.reason,
          effectiveMode: entitlementGate.effectiveModeLabel,
          upgradePlanName: entitlementGate.upgradePlanName ?? 'none',
        })
      }
      if (reason === 'mesh_event') {
        const postClaimMesh = await checkPostClaimMeshWakeup({
          claimedProject: claimed.project,
          sandboxDir: turnSandboxDir,
          lane,
          client: this.client,
          log: (level, event, fields) => this.log(level, event, fields),
        })
        if (!postClaimMesh.shouldProceed) {
          this.heartbeats.stop(project.id)
          return
        }
      }
      this.heartbeats.start(project.id, claimed.leaseTtlSeconds, claimed.leaseExpiresAt)

      // Layer 3a: Strict CLI slash command allowlist — NEVER pass unknown leading `/xxx` to `agy`!
      if (slashBatch.allEventsBlocked) {
        this.log('INFO', 'slash_command_blocked', {
          projectId: project.id,
          lane,
          commands: slashBatch.blockedCommands.join(','),
          targetSeq,
        })
        if (typeof this.client.postEvent === 'function') {
          await this.client
            .postEvent(project.id, {
              idempotencyKey: `slash_blocked_${project.id}_${targetSeq}`,
              payload: {
                kind: 'text',
                body: WATCH_BLOCKED_SLASH_REPLY,
                format: 'plain',
                attachments: [],
                meta: {
                  slashCommandBlocked: true,
                  blockedCommands: slashBatch.blockedCommands,
                },
              },
            })
            .catch(() => {})
        }
        await this.updateWatchStateAtomic(
          project.id,
          (cur) => ({
            ...cur,
            lastHandledSeq: Math.max(cur.lastHandledSeq, targetSeq),
            initialized: true,
            lastRunAt: new Date().toISOString(),
            lastRunStatus: 'ok',
            lastError: null,
          }),
          state,
        )
        return
      }

      // Non-intrusive gentle follow-up for low inline rating signals (`<= 3`, idle, non-manual_release)
      if (
        lowRatingSignal &&
        newCustomerEvents.every((e) => e.actor.role !== 'customer') &&
        claimed.project.deliveryReleaseMode !== 'manual_release'
      ) {
        const dedupeKey = `${project.id}:${lowRatingSignal.ratingEventId}`
        if (!this.handledLowRatingIds.has(dedupeKey)) {
          this.handledLowRatingIds.add(dedupeKey)
          if (typeof this.client.postEvent === 'function') {
            await this.client
              .postEvent(project.id, {
                idempotencyKey: `rating_followup_${lowRatingSignal.ratingEventId}`.slice(0, 128),
                payload: {
                  kind: 'text',
                  body: buildLowRatingFollowupMessage(lowRatingSignal.rating),
                  format: 'plain',
                  attachments: [],
                  meta: {
                    kind: 'rating_inline_followup',
                    rating: lowRatingSignal.rating,
                    ratingEventId: lowRatingSignal.ratingEventId,
                  },
                },
              })
              .catch(() => {})
          }
        }
        await this.updateWatchStateAtomic(
          project.id,
          (cur) => ({
            ...cur,
            lastHandledSeq: Math.max(cur.lastHandledSeq, targetSeq),
            initialized: true,
            lastRunAt: new Date().toISOString(),
            lastRunStatus: 'ok',
            lastError: null,
          }),
          state,
        )
        return
      }

      // Layer 3b: Real `/clear` handler — resets Frontdesk conversationId cleanly while preserving ALL files & UI chat history!
      let compactSeedPromptText: string | null = null
      let compactSeedFocus: string | null = null
      if (slashBatch.controlCommand?.command === 'clear') {
        const prevConvId = currentConversationId
        this.warmFrontdeskPool.closeProject(project.id)
        currentConversationId = null
        await this.updateWatchStateAtomic(
          project.id,
          (cur) => ({
            ...cur,
            conversationId: null,
            frontdeskConversationId: null,
            lastIndexedFilesSignature: null,
            lastHandledSeq: Math.max(cur.lastHandledSeq, targetSeq),
            initialized: true,
            lastRunAt: new Date().toISOString(),
            lastRunStatus: 'ok',
            lastError: null,
          }),
          state,
          { resetConversation: true },
        )
        if (typeof this.client.updateHandoffSummary === 'function') {
          pendingHandoffSummary = {
            handoffSummary: `Context window reset cleanly by customer (/clear at seq #${targetSeq}). Start fresh while keeping all workspace files accessible on demand.`,
            handoffSummarySeq: targetSeq,
            ...(this.draining || this.stopping ? {} : { preferredExecutorId: this.executorId }),
          }
        }
        this.log('INFO', 'slash_clear_executed', {
          projectId: project.id,
          lane,
          previousConversationId: prevConvId ?? 'none',
          targetSeq,
          hasFollowupText: Boolean(slashBatch.controlCommand.rest),
        })
        if (!slashBatch.controlCommand.rest) {
          if (typeof this.client.postEvent === 'function') {
            await this.client
              .postEvent(project.id, {
                idempotencyKey: `slash_clear_${project.id}_${targetSeq}`,
                payload: {
                  kind: 'text',
                  body: WATCH_CLEAR_CONFIRMATION_REPLY,
                  format: 'plain',
                  attachments: [],
                  meta: { slashCommandResult: 'clear', previousConversationId: prevConvId },
                },
              })
              .catch(() => {})
          }
          return
        }
      }

      // Layer 3c: Real `/compact` handler — summarizes active project context into compact handoff memory,
      // resets old conversationId, and starts a fresh conversationId seeded with that summary (preserving ALL files & UI history!).
      let preloadedHandoffContext: HandoffContextResponse | null = null
      if (slashBatch.controlCommand?.command === 'compact') {
        const prevConvId = currentConversationId
        if (typeof this.client.getHandoffContext === 'function') {
          preloadedHandoffContext = await this.client.getHandoffContext(project.id).catch(() => null)
        }
        let recentEventsForCompact: ProjectEvent[] = []
        try {
          recentEventsForCompact = await fetchAllEventsAfter(
            this.client,
            project.id,
            Math.max(0, targetSeq - 40),
          )
        } catch {
          recentEventsForCompact = [...newCustomerEvents]
        }
        const compactedSummary = buildCompactedHandoffMemory({
          project: claimed.project,
          handoffContext: preloadedHandoffContext,
          recentEvents: recentEventsForCompact,
          focusNote: slashBatch.controlCommand.rest || undefined,
          secretsToRedact: this.secretsToRedact,
        })
        if (typeof this.client.updateHandoffSummary === 'function') {
          await this.client
            .updateHandoffSummary(project.id, {
              handoffSummary: compactedSummary,
              handoffSummarySeq: targetSeq,
              ...(this.draining || this.stopping ? {} : { preferredExecutorId: this.executorId }),
            })
            .catch(() => {})
        }
        this.warmFrontdeskPool.closeProject(project.id)
        currentConversationId = null
        await this.updateWatchStateAtomic(
          project.id,
          (cur) => ({
            ...cur,
            conversationId: null,
            frontdeskConversationId: null,
            lastIndexedFilesSignature: null,
            initialized: true,
          }),
          state,
          { resetConversation: true },
        )
        preloadedHandoffContext = {
          projectId: claimed.project.id,
          sessionEpoch: (preloadedHandoffContext?.sessionEpoch ?? claimed.project.sessionEpoch ?? 1),
          preferredExecutorId: this.executorId,
          handoffSummary: compactedSummary,
          handoffSummarySeq: targetSeq,
          recentTurns: preloadedHandoffContext?.recentTurns ?? [],
          spaceManifest: preloadedHandoffContext?.spaceManifest ?? [],
          unresolvedAnnotations: preloadedHandoffContext?.unresolvedAnnotations ?? [],
        }
        compactSeedFocus = slashBatch.controlCommand.rest || null
        compactSeedPromptText = buildCompactSeedPrompt({
          project: claimed.project,
          compactedSummary,
          focusNote: compactSeedFocus ?? undefined,
        })
        this.log('INFO', 'slash_compact_prepared', {
          projectId: project.id,
          lane,
          previousConversationId: prevConvId ?? 'none',
          summaryChars: compactedSummary.length,
          targetSeq,
        })
      }

      const preTurnReplies =
        params.platformReplies ?? (await readPendingPlatformReplies(turnSandboxDir))
      suppressInternalReplyStage =
        reason === 'mesh_event' ||
        (reason === 'platform_reply' &&
          preTurnReplies.length > 0 &&
          preTurnReplies.every((r) => r.deliveryPolicy.notifyCustomer === 'internal_only'))

      // 1b. Instant <1s Coordinator Receipt strictly AFTER claim + quota pass
      if (!suppressInternalReplyStage) {
        await this.emitCoordinatorStage({
          project: claimed.project,
          stage: 'received',
          replyToSeq: targetSeq,
          summary: '已接收请求，正在整理上下文',
          lane,
          budget: turnBudget,
        })
      }

      // 2. Prepare Cloud-First workspace manifest (zero full-dir disk sync in cloud_mcp mode!)
      const prepared = await this.prepareTurnWorkspace(project.id, newCustomerEvents)
      const syncResult = prepared.syncResult
      turnSandboxDir = syncResult.sandboxDir
      turnTempDir = prepared.turnTempDir

      // 2a. Snapshot durable pending Platform Support/Ops replies right at turn start (all turn reasons
      // except bare `/compact` housekeeping, whose compactSeedPromptText bypasses buildFrontdeskPrompt
      // and must NEVER mark unseen pending replies as consumed).
      if (!compactSeedPromptText) {
        injectedPlatformReplies = await readPendingPlatformReplies(syncResult.sandboxDir)
        injectedReplyKeys = injectedPlatformReplies.map((r) => r.dedupeKey)
        injectedMeshItems = await readPendingMeshItems(syncResult.sandboxDir)
        injectedMeshKeys = injectedMeshItems.map((m) => m.dedupeKey)
        suppressInternalReplyStage =
          reason === 'mesh_event' ||
          (reason === 'platform_reply' &&
            injectedPlatformReplies.length > 0 &&
            injectedPlatformReplies.every((r) => r.deliveryPolicy.notifyCustomer === 'internal_only'))
      }

      // 2b. Prepare voice attachments (match across downloaded+skipped, transcode .webm/.mp4 -> .mp3)
      const voiceAttachments = await prepareVoiceAttachmentsForTurn({
        sandboxDir: turnTempDir ?? syncResult.sandboxDir,
        syncResult,
        newCustomerEvents,
        onWarn: (event, fields) => this.log('WARN', event, { projectId: project.id, ...fields }),
      })

      // 3. Build lane-specific prompt (inject Cloud Rolling Handoff Memory on multi-machine cold handoff!)
      const customInstructions = await this.loadCustomInstructions()
      let handoffContext: HandoffContextResponse | null = preloadedHandoffContext
      const isColdHandoff =
        !handoffContext &&
        !currentConversationId &&
        slashBatch.controlCommand?.command !== 'clear' &&
        (state.lastHandledSeq > 0 || (claimed.project.handoffSummarySeq ?? 0) > 0)
      if (isColdHandoff && typeof this.client.getHandoffContext === 'function') {
        try {
          handoffContext = await this.client.getHandoffContext(project.id)
          if (handoffContext) {
            this.log('INFO', 'cold_handoff_context_loaded', {
              projectId: project.id,
              lane,
              sessionEpoch: handoffContext.sessionEpoch,
              summarySeq: handoffContext.handoffSummarySeq,
              recentTurns: handoffContext.recentTurns.length,
              spaceFiles: handoffContext.spaceManifest.length,
              unresolvedAnnotations: handoffContext.unresolvedAnnotations.length,
            })
          }
        } catch (err) {
          this.log('WARN', 'cold_handoff_context_failed', {
            projectId: project.id,
            lane,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }

      let promptText: string
      let promptFile: string
      const workerActiveNow = this.getProjectActiveWorkerCount(project.id) > 0
      const shouldEvaluateUploadSoftHint =
        !compactSeedPromptText &&
        slashBatch.controlCommand?.command !== 'clear' &&
        reason !== 'platform_reply' &&
        reason !== 'mesh_event' &&
        !(claimed.project.workflowMode === 'consult' && !claimed.project.uploadUnlocked)
      const candidateDirectoryIndex = syncResult.directoryIndex ?? null
      const isResumingSession = Boolean(currentConversationId)
      const shouldAttachDirectoryIndex =
        shouldEvaluateUploadSoftHint &&
        candidateDirectoryIndex !== null &&
        candidateDirectoryIndex.totalFiles > 0 &&
        (!isResumingSession ||
          candidateDirectoryIndex.filesSignature !== (state.lastIndexedFilesSignature ?? null))
      const directoryIndexForPrompt: DirectoryIndex | null = shouldAttachDirectoryIndex
        ? candidateDirectoryIndex
        : null
      if (directoryIndexForPrompt) {
        this.log('INFO', 'directory_index_attached', {
          projectId: project.id,
          lane,
          totalFiles: directoryIndexForPrompt.totalFiles,
          filesSignature: directoryIndexForPrompt.filesSignature,
          exactDuplicateGroups: directoryIndexForPrompt.exactDuplicates.groupCount,
          versionClusters: directoryIndexForPrompt.versionClusters.clusterCount,
          flaggedCount: directoryIndexForPrompt.flaggedNonDocOrLarge.totalFlaggedCount,
        })
      }
      const uploadSoftHint: UploadSoftHintResult | null = shouldEvaluateUploadSoftHint
        ? detectUploadSoftHint({
            syncResult,
            watchState: state,
            newCustomerEvents,
          })
        : null
      if (uploadSoftHint?.triggered) {
        this.log('INFO', 'upload_soft_hint_attached', {
          projectId: project.id,
          lane,
          flatNewCount: uploadSoftHint.flatNewCount,
          newUploadCount: uploadSoftHint.newCustomerUploadCount,
          messyClusterCount: uploadSoftHint.messyClusterCount,
          hasCanonicalReadme: uploadSoftHint.hasCanonicalReadme,
        })
      }

      let imContextEval: ReturnType<ImSenderContextTracker['evaluate']> = null
      if (!compactSeedPromptText) {
        const resolvedSender = resolveTurnSenderFromInputs({
          projectId: claimed.project.id,
          ownerSubject: claimed.project.subject,
          newCustomerEvents,
          meshItems: injectedMeshItems,
        })
        if (resolvedSender) {
          let matchedContact = null
          if (this.client.baseUrl) {
            try {
              const contactRes = await listBridgeImContacts(
                this.client,
                claimed.project.id,
                { contactUri: resolvedSender.senderUri, includeBlocked: true, limit: 1 },
                { fetchImpl: this.fetchImpl, requestTimeoutMs: 5_000 },
              )
              matchedContact = contactRes.contacts[0] ?? null
            } catch {
              // Best-effort contact lookup; never blocks turn execution
            }
          }
          const senderCtx = buildImSenderContextFromContact(resolvedSender, matchedContact)
          imContextEval = this.imContextTracker.evaluate({
            projectId: claimed.project.id,
            isResuming: Boolean(currentConversationId),
            context: senderCtx,
            extraSecrets: this.secretsToRedact,
          })
        }
      }

      if (compactSeedPromptText) {
        promptText = compactSeedPromptText
        promptFile = path.join(
          syncResult.sandboxDir,
          lane === 'frontdesk' ? FRONTDESK_PROMPT_FILENAME : WATCH_PROMPT_FILENAME,
        )
      } else if (lane === 'frontdesk') {
        const studioStatus = await readStudioStatus(syncResult.sandboxDir)
        promptText = buildFrontdeskPrompt({
          container: this.containerCache,
          agentProfile: this.agentProfileCache,
          project: claimed.project,
          sandboxDir: syncResult.sandboxDir,
          syncResult,
          reason,
          newCustomerEvents,
          conversationId: currentConversationId,
          priorHandledSeq: state.lastHandledSeq,
          studioStatus,
          workerRunningNow: workerActiveNow,
          customInstructions,
          collaborationMode,
          slashDirective: effectiveSlashDirective,
          voiceAttachments,
          handoffContext,
          platformReplies: injectedPlatformReplies,
          meshItems: injectedMeshItems,
          uploadSoftHint,
          directoryIndex: directoryIndexForPrompt,
          entitlementNotice: entitlementGate.noticeBlock,
          imSenderContext: imContextEval?.block ?? null,
        })
        promptFile = path.join(syncResult.sandboxDir, FRONTDESK_PROMPT_FILENAME)
      } else {
        promptText = buildWatchPrompt({
          container: this.containerCache,
          project: claimed.project,
          sandboxDir: syncResult.sandboxDir,
          syncResult,
          reason,
          newCustomerEvents,
          conversationId: currentConversationId,
          priorHandledSeq: state.lastHandledSeq,
          customInstructions,
          collaborationMode,
          slashDirective: effectiveSlashDirective,
          voiceAttachments,
          handoffContext,
          platformReplies: injectedPlatformReplies,
          meshItems: injectedMeshItems,
          uploadSoftHint,
          directoryIndex: directoryIndexForPrompt,
          entitlementNotice: entitlementGate.noticeBlock,
          imSenderContext: imContextEval?.block ?? null,
        })
        promptFile = path.join(syncResult.sandboxDir, WATCH_PROMPT_FILENAME)
      }
      await writeFile(promptFile, promptText, 'utf8')

      const effectiveEffort = resolveLaneEffort(
        {
          ...this.config,
          frontdeskModel: this.effectiveFrontdeskModel,
          workerModel: this.effectiveWorkerModel,
        },
        {
          project: claimed.project,
          sandboxDir: syncResult.sandboxDir,
          promptFile,
          promptText,
          conversationId: currentConversationId,
          reason,
          lane,
          model: effectiveModel,
          newCustomerEvents,
          lastEventSeq: targetSeq,
          signal: new AbortController().signal,
        },
      )

      const seqsSummary =
        newCustomerEvents.length > 0
          ? newCustomerEvents.map(e => e.seq).join(',')
          : 'initial'

      this.log('INFO', 'run_start', {
        projectId: project.id,
        lane,
        reason,
        runner: this.config.runner,
        model: effectiveModel ?? 'default',
        effort: effectiveEffort ?? 'default',
        resume: Boolean(currentConversationId),
        conversationId: currentConversationId ?? 'new',
        eventSeqs: seqsSummary,
        targetSeq,
        downloadedFiles: syncResult.downloaded.length,
        workerActive: workerActiveNow,
      })

      // 3b. Snapshot baseline transcript cursor for pre-existing conversations before invoking runner
      const baselineCursor = await this.snapshotBaselineTranscriptCursorIfNeeded(
        project.id,
        currentConversationId,
      )

      // 3c. Emit triaging receipt stage right before invoking Frontdesk runner
      if (!suppressInternalReplyStage) {
        await this.emitCoordinatorStage({
          project: claimed.project,
          stage: 'triaging',
          replyToSeq: targetSeq,
          summary:
            collaborationMode === 'swarm'
              ? '正在唤醒专家团协同中枢…'
              : '正在唤醒工作引擎…',
          lane,
          budget: turnBudget,
        })
      }

      // 4. Invoke AI CLI runner (using warm stream-json pool for `agy` Frontdesk when enabled).
      // Zero arbitrary wall-clock kill on active Frontdesk turns (`DEFAULT_FRONTDESK_TIMEOUT_MS = 0`);
      // protect against truly frozen/deadlocked processes with activity-resettable `idleStallMs` (300s default).
      const timeoutMs =
        lane === 'frontdesk'
          ? (this.config.frontdeskTimeoutMs ?? DEFAULT_FRONTDESK_TIMEOUT_MS)
          : this.config.runTimeoutMs
      const idleStallMs =
        lane === 'frontdesk'
          ? (this.config.frontdeskIdleStallMs ?? DEFAULT_FRONTDESK_IDLE_STALL_MS)
          : 0

      if (lane === 'frontdesk') {
        const rawLimit = Number(process.env.AR_FRONTDESK_SOLO_LIMIT_SEC)
        const rawCooldown = Number(process.env.AR_FRONTDESK_SOLO_COOLDOWN_SEC)
        await writeCoordRoleMarker(syncResult.sandboxDir, {
          role: 'frontdesk',
          projectId: project.id,
          limitSec:
            Number.isFinite(rawLimit) && rawLimit > 0
              ? Math.floor(rawLimit)
              : DEFAULT_FRONTDESK_SOLO_LIMIT_SEC,
          cooldownSec:
            Number.isFinite(rawCooldown) && rawCooldown > 0
              ? Math.floor(rawCooldown)
              : DEFAULT_FRONTDESK_SOLO_COOLDOWN_SEC,
        }).catch(() => {})
      }

      const knownFiles = this.buildKnownFileNameMap(syncResult)
      const activityTurnKey = `${state.turnCount + 1}:${targetSeq}:${startedAt}`
      let activeConvIdForSwarm: string | null = currentConversationId
      const attachTurnSwarmRelay = (convId: string | null | undefined, forceAttach = false) => {
        if (!entitlementGate.allowSwarmBoardRelay) return
        if ((collaborationMode !== 'swarm' && !forceAttach) || !convId) return
        const relay = this.ensureSwarmBoardRelayAttached({
          projectId: project.id,
          conversationId: convId,
          collaborationMode,
          streamProfile,
          turnBudget,
          forceAttach,
          knownFileNames: knownFiles,
          turnKey: activityTurnKey,
          coordinatorModel: effectiveModel,
        })
        if (relay && !turnSwarmRelays.includes(relay)) {
          turnSwarmRelays.push(relay)
        }
      }
      attachTurnSwarmRelay(currentConversationId)

      const coordinatorLabel = resolveCoordinatorLabel(this.containerCache, this.agentProfileCache)
      const activityTurnId = `${lane}_${targetSeq}_${startedAt}`
      const activityRelay = new LiveTurnActivityRelay({
        projectId: project.id,
        turnId: activityTurnId,
        turnKey: activityTurnKey,
        client: this.createSwarmBoardSink(project.id, turnBudget),
        agentRole: 'coordinator',
        agentLabel: coordinatorLabel,
        model: effectiveModel,
        lane: lane === 'single' ? 'frontdesk' : lane,
        collaborationMode,
        cliStreamProfile: streamProfile,
        turnBudget,
        secrets: this.secretsToRedact,
        specialists: resolveTeamSpecialists(this.containerCache, this.agentProfileCache),
        knownFileNames: knownFiles,
        conversationId: currentConversationId,
        resumeTranscriptFromEnd: Boolean(currentConversationId),
        traceEmitMode: 'folded',
        skipWakeupEmit: true,
        onLog: (level, event, fields) => this.log(level, event, fields),
      })
      activityRelay.start()

      let result: RunnerTurnResult
      const trackedTurnConvIds = new Set<string>()
      try {
        result = await this.invokeRunnerWithTimeout(
          {
            project: claimed.project,
            sandboxDir: syncResult.sandboxDir,
            turnTempDir: turnTempDir ?? undefined,
            workspaceMode: this.workspaceMode,
            promptFile,
            promptText,
            conversationId: currentConversationId,
            reason,
            lane,
            model: effectiveModel,
            effort: effectiveEffort,
            isolationProfileId: this.effectiveIsolationProfileId,
            strictIsolation: this.config.strictIsolation,
            assetLockSha256: prepared.assetLockSha256,
            cliStreamProfile: streamProfile,
            collaborationMode,
            newCustomerEvents,
            lastEventSeq: targetSeq,
          },
          timeoutMs,
          {
            onConversationId: (convId) => {
              activeConvIdForSwarm = convId
              activityRelay.setConversationId(convId)
              attachTurnSwarmRelay(convId)
              if (!trackedTurnConvIds.has(convId)) {
                trackedTurnConvIds.add(convId)
                void this.ensureTrackedTranscriptCursor(project.id, convId).catch(() => {})
              }
            },
            onStepActivity: (activity) => {
              if (activity.toolName?.toLowerCase() === 'swarm' && activeConvIdForSwarm) {
                attachTurnSwarmRelay(activeConvIdForSwarm, true)
              }
              activityRelay.recordStreamActivity(activity)
            },
          },
          idleStallMs,
        )
        if (result.conversationId) {
          activityRelay.setConversationId(result.conversationId)
        }
      } finally {
        await activityRelay.finish().catch(() => {})
      }

      const nextConversationId = result.conversationId ?? currentConversationId
      attachTurnSwarmRelay(nextConversationId)
      const ok = result.exitCode === 0 && !result.timedOut && !result.errorMessage

      // Durably register new conversationId in transcriptCursors (-1 if absent) BEFORE reporting
      // so transient HTTP failures or Watch restarts can NEVER cause Turn 1 to be skipped as baseline!
      await this.ensureTrackedTranscriptCursor(project.id, nextConversationId)

      // 4b. ALWAYS report usage idempotently (both success AND error/timeout!)
      const turnKey = `${state.turnCount + 1}:${targetSeq}:${startedAt}`
      const projectAfterUsage =
        (await this.reportTurnUsage({
          projectId: project.id,
          lane,
          conversationId: nextConversationId,
          baselineCursor,
          result,
          turnKey,
          model: effectiveModel,
          streamProfile,
          turnBudget,
          role: lane === 'frontdesk' ? 'coordinator' : 'agent',
          collaborationMode,
        })) ??
        this.knownProjects.get(project.id) ??
        claimed.project

      if (ok) {
        if (imContextEval?.key) {
          this.imContextTracker.commit(project.id, imContextEval.key)
        }
        if (injectedReplyKeys.length > 0) {
          await markPlatformRepliesConsumedAtomic(syncResult.sandboxDir, injectedReplyKeys)
        }
        await settleTurnMeshItemsSuccess({
          sandboxDir: syncResult.sandboxDir,
          items: injectedMeshItems,
          dedupeKeys: injectedMeshKeys,
          client: this.client,
        })

        let safeHandledSeq = Math.max(state.lastHandledSeq, targetSeq)
        let sawAgentTextReplyAfterTarget = false
        try {
          const postEvents = await fetchAllEventsAfter(this.client, project.id, safeHandledSeq)
          for (const evt of postEvents) {
            if (evt.actor.role === 'agent' && evt.payload.kind === 'text') {
              sawAgentTextReplyAfterTarget = true
            }
            if (isActionableIntakeEvent(evt)) {
              // Stop before any newly arrived customer/signal event so the next pass processes it
              break
            }
            if (evt.seq > safeHandledSeq) {
              safeHandledSeq = evt.seq
            }
          }
        } catch {
          // Non-fatal: next sweep will advance past non-customer events safely
        }

        if (compactSeedPromptText && !sawAgentTextReplyAfterTarget && typeof this.client.postEvent === 'function') {
          const confirmRes = await this.client
            .postEvent(project.id, {
              idempotencyKey: `slash_compact_${project.id}_${targetSeq}`,
              payload: {
                kind: 'text',
                body: WATCH_COMPACT_CONFIRMATION_REPLY,
                format: 'plain',
                attachments: [],
                meta: {
                  slashCommandResult: 'compact',
                  conversationId: nextConversationId,
                },
              },
            })
            .catch(() => null)
          if (confirmRes?.event?.seq && confirmRes.event.seq > safeHandledSeq) {
            safeHandledSeq = confirmRes.event.seq
          }
        }

        const updatedState = await this.updateWatchStateAtomic(
          project.id,
          (cur) => {
            const nextHandledSeq = Math.max(cur.lastHandledSeq, safeHandledSeq)
            const nextUploadHintState = uploadSoftHint
              ? buildNextUploadSoftHintState({
                  priorState: cur.uploadHintState,
                  hintResult: uploadSoftHint,
                  targetSeq: nextHandledSeq,
                })
              : cur.uploadHintState
            const nextIndexedFilesSignature = directoryIndexForPrompt
              ? directoryIndexForPrompt.filesSignature
              : compactSeedPromptText || slashBatch.controlCommand?.command === 'clear'
                ? null
                : (cur.lastIndexedFilesSignature ?? null)
            return {
              ...cur,
              runner: this.config.runner,
              conversationId: nextConversationId,
              frontdeskConversationId:
                lane === 'frontdesk' ? nextConversationId : cur.frontdeskConversationId,
              lastHandledSeq: nextHandledSeq,
              initialized: true,
              lastRunAt: new Date().toISOString(),
              lastRunStatus: 'ok',
              lastError: null,
              turnCount: cur.turnCount + 1,
              ...(nextUploadHintState ? { uploadHintState: nextUploadHintState } : {}),
              lastIndexedFilesSignature: nextIndexedFilesSignature,
            }
          },
          state,
          compactSeedPromptText || slashBatch.controlCommand?.command === 'clear'
            ? { resetConversation: true }
            : undefined,
        )
        this.frontdeskRetryState.delete(project.id)

        // Prepare Cloud Rolling Handoff Memory (L2) update; dispatched right after idle-lease
        // release in finally so `/release` and `/handoff-summary` never contend on the same project row.
        if (typeof this.client.updateHandoffSummary === 'function') {
          const summaryText = buildClientRollingHandoffSummary({
            project: projectAfterUsage,
            previousSummary: handoffContext?.handoffSummary ?? projectAfterUsage.handoffSummary,
            handledEvents: newCustomerEvents,
            assistantSummary: result.responseText ?? result.stdoutSummary ?? null,
            secretsToRedact: this.secretsToRedact,
          })
          const summarySeq = Math.max(updatedState.lastHandledSeq, targetSeq)
          pendingHandoffSummary = {
            handoffSummary: summaryText,
            handoffSummarySeq: summarySeq,
            ...(this.draining || this.stopping ? {} : { preferredExecutorId: this.executorId }),
          }
        }

        const trafficStats = this.getClientTrafficStats()
        this.log('INFO', 'run_finish', {
          projectId: project.id,
          lane,
          status: 'ok',
          exitCode: result.exitCode,
          durationMs: result.durationMs,
          conversationId: nextConversationId ?? 'none',
          lastHandledSeq: updatedState.lastHandledSeq,
          turnCount: updatedState.turnCount,
          cliStreamTier: streamProfile.tier,
          edgeFilteredBytesSaved: turnBudget.bytesSaved,
          trafficBytesIn: trafficStats.bytesIn,
          trafficBytesOut: trafficStats.bytesOut,
          subagentRunsCount: this.lastSubagentRunsCount,
        })

        // 5. In dual mode, check worker quota guard #4 BEFORE safety-net dispatch & worker launch!
        if (lane === 'frontdesk' && !this.stopping) {
          const fullyQuotaBlocked = isProjectQuotaBlocked(projectAfterUsage)
          const workerQuotaPaused = isWorkerQuotaBlocked(projectAfterUsage)

          if (workerQuotaPaused) {
            if (!suppressInternalReplyStage) {
              await this.emitCoordinatorStage({
                project: projectAfterUsage,
                stage: 'replying',
                replyToSeq: targetSeq,
                summary: '已生成回复',
                lane,
              })
            }
            if (fullyQuotaBlocked) {
              this.warmFrontdeskPool.closeProject(project.id)
              this.heartbeats.stop(project.id)
              this.log('INFO', 'worker_skipped_quota_blocked', {
                projectId: project.id,
                quotaStatus: projectAfterUsage.usageSummary?.quotaStatus ?? 'blocked',
              })
            } else {
              // Frontdesk stays warm & open in `reserve_only`; queued dispatches stay untouched on disk!
              this.log('INFO', 'worker_skipped_reserve_protected', {
                projectId: project.id,
                workerQuotaState:
                  projectAfterUsage.usageSummary?.laneQuota?.workerQuotaState ?? 'reserve_only',
              })
            }
          } else {
            let hasDispatch = await hasPendingDispatchFile(syncResult.sandboxDir)
            let dispatchedWaveId: string | undefined
            let dispatchedCount: number | undefined

            if (!hasDispatch) {
              const safetyDispatch = detectSafetyNetDispatch(newCustomerEvents, {
                project: projectAfterUsage,
                hasNonVoiceInputs: hasNonVoiceInputFiles(syncResult),
                hasDeliverableOrWorkingArtifacts: hasDeliverableOrWorkingArtifacts(syncResult),
                workerRunningNow: this.getProjectActiveWorkerCount(project.id) > 0,
              })
              if (safetyDispatch) {
                const shouldSynthesizeWave =
                  hasConfiguredAgentProfile(this.containerCache, this.agentProfileCache) ||
                  Boolean(safetyDispatch.annotationIds?.length) ||
                  hasDeliverableOrWorkingArtifacts(syncResult)

                if (shouldSynthesizeWave) {
                  const waveInfo = await this.synthesizeCoordinatorWave({
                    project: projectAfterUsage,
                    sandboxDir: syncResult.sandboxDir,
                    safetyDispatch,
                  })
                  dispatchedWaveId = waveInfo.waveId
                  dispatchedCount = waveInfo.specialistCount
                } else {
                  await writeStudioDispatchAtomic(syncResult.sandboxDir, safetyDispatch)
                  dispatchedCount = 1
                }
                hasDispatch = true
                this.log('INFO', 'safety_net_dispatch', {
                  projectId: project.id,
                  taskType: safetyDispatch.taskType,
                  eventSeqs: safetyDispatch.triggerEventSeqs?.join(',') ?? '',
                  waveId: dispatchedWaveId,
                })
              }
            } else {
              const queuedFiles = await listPendingQueuedDispatchFilenames(syncResult.sandboxDir)
              dispatchedCount = Math.max(1, queuedFiles.length)
            }

            if (hasDispatch) {
              if (!suppressInternalReplyStage) {
                await this.emitCoordinatorStage({
                  project: projectAfterUsage,
                  stage: 'dispatching',
                  replyToSeq: targetSeq,
                  summary: '已分派专才协同处理',
                  specialistCount: dispatchedCount,
                  waveId: dispatchedWaveId,
                  lane,
                })
              }
            } else if (!suppressInternalReplyStage) {
              await this.emitCoordinatorStage({
                project: projectAfterUsage,
                stage: 'replying',
                replyToSeq: targetSeq,
                summary: '已生成回复',
                lane,
              })
            }

            await this.maybeLaunchPendingWorker(projectAfterUsage, Date.now())
          }
        } else if (!suppressInternalReplyStage) {
          await this.emitCoordinatorStage({
            project: projectAfterUsage,
            stage: 'replying',
            replyToSeq: targetSeq,
            summary: '已生成回复',
            lane,
          })
        }
      } else {
        if (injectedReplyKeys.length > 0) {
          const { dropped } = await recordPlatformReplyAttemptAtomic(
            syncResult.sandboxDir,
            injectedReplyKeys,
          )
          for (const item of dropped) {
            this.log('ERROR', 'platform_reply_dropped_max_attempts', {
              projectId: project.id,
              signalId: item.signalId,
              threadId: item.threadId,
              dedupeKey: item.dedupeKey,
              attempts: item.attempts,
            })
          }
        }
        await settleTurnMeshItemsFailure({
          projectId: project.id,
          sandboxDir: syncResult.sandboxDir,
          dedupeKeys: injectedMeshKeys,
          client: this.client,
          log: (level, event, fields) => this.log(level, event, fields),
        })
        const errorText = redactSecrets(
          result.errorMessage ||
            result.stderrSummary ||
            `Runner exited with code ${result.exitCode}`,
          this.secretsToRedact,
        )
        await this.updateWatchStateAtomic(
          project.id,
          (cur) => ({
            ...cur,
            runner: this.config.runner,
            conversationId: nextConversationId,
            frontdeskConversationId:
              lane === 'frontdesk' ? nextConversationId : cur.frontdeskConversationId,
            ...(compactSeedPromptText ? { lastIndexedFilesSignature: null } : {}),
            lastRunAt: new Date().toISOString(),
            lastRunStatus: 'error',
            lastError: errorText.slice(0, 500),
          }),
          state,
          compactSeedPromptText ? { resetConversation: true } : undefined,
        )
        this.recordRetryBackoff(this.frontdeskRetryState, project.id)

        this.log('ERROR', 'run_finish', {
          projectId: project.id,
          lane,
          status: result.timedOut ? 'timeout' : 'error',
          exitCode: result.exitCode,
          durationMs: result.durationMs,
          conversationId: nextConversationId ?? 'none',
          error: errorText.slice(0, 300),
        })
      }
    } catch (err) {
      const durationMs = Date.now() - startedAt
      if (isAffinityGraceConflict(err)) {
        const retryAfterMs = computeAffinityRetryDelayMs(err)
        this.frontdeskRetryState.set(project.id, {
          failures: 0,
          nextRetryAt: Date.now() + retryAfterMs,
        })
        this.scheduleAffinityWakeup(project.id, retryAfterMs)
        this.log('INFO', 'affinity_grace_deferred', {
          projectId: project.id,
          lane,
          preferredExecutorId: String(err.details?.preferredExecutorId ?? ''),
          retryAfterMs,
          durationMs,
        })
        return
      }
      if (err instanceof BridgeHttpError && err.status === 409) {
        this.log('WARN', 'claim_conflict', {
          projectId: project.id,
          lane,
          code: err.code,
          durationMs,
        })
        return
      }
      const msg = redactSecrets(
        err instanceof Error ? err.message : String(err),
        this.secretsToRedact,
      )
      if (injectedReplyKeys.length > 0) {
        const { dropped } = await recordPlatformReplyAttemptAtomic(
          turnSandboxDir,
          injectedReplyKeys,
        ).catch(() => ({ dropped: [] as PendingPlatformReplyItem[] }))
        for (const item of dropped) {
          this.log('ERROR', 'platform_reply_dropped_max_attempts', {
            projectId: project.id,
            signalId: item.signalId,
            threadId: item.threadId,
            dedupeKey: item.dedupeKey,
            attempts: item.attempts,
          })
        }
      }
      await settleTurnMeshItemsFailure({
        projectId: project.id,
        sandboxDir: turnSandboxDir,
        dedupeKeys: injectedMeshKeys,
        client: this.client,
        log: (level, event, fields) => this.log(level, event, fields),
      })
      this.recordRetryBackoff(this.frontdeskRetryState, project.id)
      this.log('ERROR', 'run_exception', {
        projectId: project.id,
        lane,
        durationMs,
        error: msg.slice(0, 300),
      })
    } finally {
      if (turnSwarmRelays.length > 0) {
        await this.detachSwarmBoardRelaysForTurn(turnSwarmRelays, turnBudget)
      }
      if (claimedLease) {
        await this.releaseIdleLeaseIfUnused(project.id, turnSandboxDir, {
          ignoreCurrentFrontdesk: true,
          clearAffinity: this.stopping || this.draining,
        })
      }
      if (pendingHandoffSummary && typeof this.client.updateHandoffSummary === 'function') {
        const summaryToPost = pendingHandoffSummary
        this.enqueueHandoffSummaryUpdate(async () => {
          await this.client.updateHandoffSummary(project.id, summaryToPost)
        })
      }
      if (this.activeTurnBudgets.get(project.id) === turnBudget) {
        this.activeTurnBudgets.delete(project.id)
      }
      if (this.activeTurnBudgets.get(`${project.id}:${lane}`) === turnBudget) {
        this.activeTurnBudgets.delete(`${project.id}:${lane}`)
      }
      if (turnTempDir) {
        await rm(turnTempDir, { recursive: true, force: true }).catch(() => {})
      }
    }
  }

  // ---- Lane 2: Asynchronous Background Studio Worker -----------------------------------------------------

  private withWorkerLaunchLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.workerLaunchQueue.then(fn, fn)
    this.workerLaunchQueue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private async maybeLaunchPendingWorker(
    project: Project,
    nowMs: number,
  ): Promise<{ promises: Promise<void>[] } | null> {
    return this.withWorkerLaunchLock(async () => {
      if (this.stopping || this.draining || this.mode !== 'dual') return null
      if (project.deliveryReleaseMode === 'manual_release') {
        this.log('INFO', 'skip_manual_release', { projectId: project.id, source: 'worker' })
        return null
      }
      if (isWorkerQuotaBlocked(project)) return null
      if (await this.isProjectDrainingOnPeer(project.id)) return null
      const sandboxDir = this.resolveProjectSandboxDir(project.id)

      if (!(await hasPendingDispatchFile(sandboxDir))) {
        return null
      }
      if (this.stopping || this.draining) return null

      const retry = this.workerRetryState.get(project.id)
      if (retry && nowMs < retry.nextRetryAt) {
        return null
      }

      const activeForProject = this.getProjectActiveWorkerCount(project.id)
      const totalActive = this.getTotalActiveWorkerJobs()
      const availableProjectSlots = Math.max(0, this.maxConcurrentSpecialistsPerProject - activeForProject)
      const availableGlobalSlots = Math.max(0, this.maxConcurrentWorkers - totalActive)
      const maxToClaim = Math.min(availableProjectSlots, availableGlobalSlots)

      if (maxToClaim <= 0) {
        if (activeForProject > 0) {
          const curStatus = await readStudioStatus(sandboxDir)
          if (!curStatus.queuedDispatch) {
            await writeStudioStatusAtomic(sandboxDir, {
              ...curStatus,
              queuedDispatch: true,
              updatedAt: new Date().toISOString(),
            })
            this.log('INFO', 'worker_dispatch_queued', { projectId: project.id })
          }
        }
        return null
      }

      const activeJobIds = this.workerActiveJobs.get(project.id) ?? new Set<string>()
      const qaLoop = isQaLoopActive(this.containerCache, this.agentProfileCache)
      const claimedList = await claimQueuedStudioDispatches(sandboxDir, {
        maxToClaim,
        activeJobIds,
        canClaim: async (candidate, alreadyClaimed) => {
          if (!candidate.waveId) return true
          const safeWaveId = sanitizeSegment(candidate.waveId)
          const waveKey = `${project.id}:${safeWaveId}`
          const activePhaseMap = this.activeWaveJobs.get(waveKey)
          let activeWriters = 0
          let activeQa = 0
          if (activePhaseMap) {
            for (const phase of activePhaseMap.values()) {
              if (phase === 'writers') activeWriters += 1
              else if (phase === 'qa') activeQa += 1
            }
          }
          for (const prev of alreadyClaimed) {
            if (!prev.dispatch.waveId || sanitizeSegment(prev.dispatch.waveId) !== safeWaveId) {
              continue
            }
            const prevKind = this.classifyWaveJobKind(prev.dispatch)
            if (prevKind === 'writers') activeWriters += 1
            else if (prevKind === 'qa') activeQa += 1
          }
          const pending = await this.countPendingWaveDispatches(sandboxDir, safeWaveId)

          const isAssemble =
            candidate.taskType === 'assemble' || candidate.wavePhase === 'assemble'
          if (isAssemble) {
            return activeWriters === 0 && activeQa === 0 && pending.writers === 0 && pending.qa === 0
          }
          const isQa =
            candidate.wavePhase === 'qa' ||
            (qaLoop && candidate.taskType !== 'revise' && this.isQaRole(candidate.specialistRole))
          if (isQa) {
            return activeWriters === 0 && pending.writers === 0
          }
          return true
        },
      })

      if (claimedList.length === 0) {
        if (activeForProject > 0 && (await hasPendingDispatchFile(sandboxDir))) {
          const curStatus = await readStudioStatus(sandboxDir)
          if (!curStatus.queuedDispatch) {
            await writeStudioStatusAtomic(sandboxDir, {
              ...curStatus,
              queuedDispatch: true,
              updatedAt: new Date().toISOString(),
            })
            this.log('INFO', 'worker_dispatch_queued', { projectId: project.id })
          }
        }
        return null
      }

      const promises = claimedList.map((item) =>
        this.launchWorkerTurn({
          project,
          sandboxDir,
          dispatch: item.dispatch,
          dispatchId: item.dispatchId,
          inflightPath: item.inflightPath,
          requeuePath: item.requeuePath,
        }),
      )

      return { promises }
    })
  }

  private classifyWaveJobKind(dispatch: StudioDispatchRequest): 'writers' | 'qa' | 'assemble' {
    if (dispatch.taskType === 'assemble' || dispatch.wavePhase === 'assemble') {
      return 'assemble'
    }
    if (
      dispatch.wavePhase === 'qa' ||
      (isQaLoopActive(this.containerCache, this.agentProfileCache) &&
        dispatch.taskType !== 'revise' &&
        this.isQaRole(dispatch.specialistRole))
    ) {
      return 'qa'
    }
    return 'writers'
  }

  private addActiveWaveJob(
    projectId: string,
    safeWaveId: string,
    dispatchId: string,
    kind: 'writers' | 'qa' | 'assemble',
  ): void {
    const waveKey = `${projectId}:${safeWaveId}`
    let map = this.activeWaveJobs.get(waveKey)
    if (!map) {
      map = new Map()
      this.activeWaveJobs.set(waveKey, map)
    }
    map.set(dispatchId, kind)
  }

  private removeActiveWaveJob(projectId: string, safeWaveId: string, dispatchId: string): void {
    const waveKey = `${projectId}:${safeWaveId}`
    const map = this.activeWaveJobs.get(waveKey)
    if (!map) return
    map.delete(dispatchId)
    if (map.size === 0) {
      this.activeWaveJobs.delete(waveKey)
    }
  }

  private async readWaveManifest(
    sandboxDir: string,
    projectId: string,
    safeWaveId: string,
    finishedDispatch?: StudioDispatchRequest,
  ): Promise<{ wavePath: string; waveDoc: StudioWaveManifest }> {
    const wavePath = resolveSafeSandboxPath(sandboxDir, STUDIO_WAVES_DIR, `${safeWaveId}.json`)
    let waveDoc: StudioWaveManifest = {
      waveId: safeWaveId,
      projectId,
      createdAt: new Date().toISOString(),
      assembleQueued: false,
      dispatchIds: finishedDispatch?.dispatchId ? [finishedDispatch.dispatchId] : [],
      annotationIds: finishedDispatch?.annotationIds ?? [],
      phase: 'writers',
      challengeRound: 0,
      maxChallengeRounds: DEFAULT_MAX_CHALLENGE_ROUNDS,
      qaQueued: false,
    }
    try {
      const raw = await readFile(wavePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<StudioWaveManifest>
      if (parsed && typeof parsed === 'object') {
        waveDoc = {
          waveId: parsed.waveId ?? safeWaveId,
          projectId: parsed.projectId ?? projectId,
          createdAt: parsed.createdAt ?? waveDoc.createdAt,
          assembleQueued: Boolean(parsed.assembleQueued),
          dispatchIds: Array.isArray(parsed.dispatchIds) ? parsed.dispatchIds : waveDoc.dispatchIds,
          annotationIds: Array.isArray(parsed.annotationIds)
            ? parsed.annotationIds
            : waveDoc.annotationIds,
          phase: parsed.phase ?? 'writers',
          challengeRound: typeof parsed.challengeRound === 'number' ? parsed.challengeRound : 0,
          maxChallengeRounds:
            typeof parsed.maxChallengeRounds === 'number'
              ? parsed.maxChallengeRounds
              : DEFAULT_MAX_CHALLENGE_ROUNDS,
          qaDispatchIds: Array.isArray(parsed.qaDispatchIds) ? parsed.qaDispatchIds : undefined,
          qaQueued: Boolean(parsed.qaQueued),
          writerRoles: Array.isArray(parsed.writerRoles) ? parsed.writerRoles : undefined,
          qaRole: typeof parsed.qaRole === 'string' ? parsed.qaRole : undefined,
        }
      }
    } catch {
      // Wave manifest optional if coordinator wrote dispatch files directly
    }
    return { wavePath, waveDoc }
  }

  private async writeWaveManifestAtomic(
    wavePath: string,
    waveDoc: StudioWaveManifest,
  ): Promise<void> {
    await mkdir(path.dirname(wavePath), { recursive: true })
    const tmpWave = `${wavePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`
    await writeFile(tmpWave, `${JSON.stringify(waveDoc, null, 2)}\n`, 'utf8')
    await renameWithRetry(tmpWave, wavePath)
  }

  private async handleWavePhaseTransition(
    projectId: string,
    sandboxDir: string,
    waveId: string,
    finishedDispatch: StudioDispatchRequest,
    qaTurnStartSeq: number,
  ): Promise<void> {
    const safeWaveId = sanitizeSegment(waveId)
    const waveKey = `${projectId}:${safeWaveId}`
    const activePhaseMap = this.activeWaveJobs.get(waveKey)
    if (activePhaseMap && activePhaseMap.size > 0) {
      // Wait until all currently running jobs in this wave drain
      let anyWriterOrQaActive = false
      for (const kind of activePhaseMap.values()) {
        if (kind === 'writers' || kind === 'qa') {
          anyWriterOrQaActive = true
          break
        }
      }
      if (anyWriterOrQaActive) return
    }

    const pending = await this.countPendingWaveDispatches(sandboxDir, safeWaveId)
    const { wavePath, waveDoc } = await this.readWaveManifest(
      sandboxDir,
      projectId,
      safeWaveId,
      finishedDispatch,
    )
    if (waveDoc.assembleQueued) return

    const qaLoop = isQaLoopActive(this.containerCache, this.agentProfileCache)
    const finishedKind = this.classifyWaveJobKind(finishedDispatch)
    const roster = resolveTeamSpecialists(this.containerCache, this.agentProfileCache)
    const qaProfile = findQaSpecialistProfile(roster)
    const assemblerProfile = findAssemblerSpecialistProfile(roster)
    const teamState = this.getOrInitProjectTeamState(projectId)

    if (finishedKind === 'qa' && qaLoop) {
      // Phase 2 QA finished: inspect queued revise dispatches, .ar-qa-verdict-<waveId>.json, OR agent_challenge events
      const queuedRevise = await this.hasQueuedWaveReviseDispatch(sandboxDir, safeWaveId)
      const verdictFile = await this.readAndConsumeQaVerdictFile(sandboxDir, safeWaveId)

      let challengeEventFromQa: Extract<ProjectEvent['payload'], { kind: 'agent_challenge' }> | null =
        null
      if (typeof this.client.getEvents === 'function') {
        try {
          const postEvents = await fetchAllEventsAfter(this.client, projectId, qaTurnStartSeq)
          for (let i = postEvents.length - 1; i >= 0; i -= 1) {
            const evt = postEvents[i]!
            if (evt.payload.kind === 'agent_challenge' && (!evt.payload.waveId || evt.payload.waveId === safeWaveId)) {
              challengeEventFromQa = evt.payload
              break
            }
          }
        } catch {
          // non-fatal
        }
      }

      const isRejected =
        Boolean(queuedRevise) ||
        verdictFile?.outcome === 'rejected' ||
        verdictFile?.outcome === 'rewrite_requested' ||
        challengeEventFromQa?.outcome === 'rejected' ||
        challengeEventFromQa?.outcome === 'rewrite_requested'

      const currentRound = waveDoc.challengeRound ?? 0
      const maxRounds = waveDoc.maxChallengeRounds ?? DEFAULT_MAX_CHALLENGE_ROUNDS

      if (isRejected && currentRound < maxRounds) {
        const nextRound = currentRound + 1
        const defaultWriterRole =
          waveDoc.writerRoles?.[0] ??
          roster.find((s) => !s.canChallenge && s.id !== assemblerProfile.id)?.id ??
          'drafter'
        const targetRole =
          queuedRevise?.specialistRole ??
          verdictFile?.targetRole ??
          challengeEventFromQa?.targetRole ??
          defaultWriterRole
        const targetLabel = this.getSpecialistLabel(targetRole)
        const qaRole = finishedDispatch.specialistRole ?? qaProfile?.id ?? 'reviewer'
        const qaLabel = this.getSpecialistLabel(qaRole)
        const issueSummary =
          verdictFile?.issueSummary ??
          challengeEventFromQa?.issueSummary ??
          queuedRevise?.summary ??
          'QA review requested targeted revisions'
        const rewriteInstruction =
          verdictFile?.rewriteInstruction ??
          challengeEventFromQa?.rewriteInstruction ??
          queuedRevise?.summary ??
          issueSummary
        const targetSection = verdictFile?.targetSection ?? challengeEventFromQa?.targetSection
        const annIds = Array.from(
          new Set([
            ...(verdictFile?.annotationIds ?? []),
            ...(challengeEventFromQa?.annotationIds ?? []),
            ...(queuedRevise?.annotationIds ?? []),
            ...(waveDoc.annotationIds ?? []),
          ]),
        )

        teamState.phase = 'rewriting'
        teamState.rejectedCount += 1
        teamState.specialists.set(targetRole, {
          role: targetRole,
          label: targetLabel,
          state: 'rejected',
          waveId: safeWaveId,
          summary: issueSummary.slice(0, 300),
          round: nextRound,
          updatedAt: new Date().toISOString(),
        })

        if (!challengeEventFromQa) {
          await this.postTeamEventGuarded(projectId, {
            actor: {
              name: qaLabel,
              agentRole: qaRole,
              agentLabel: qaLabel,
              waveId: safeWaveId,
              dispatchId: finishedDispatch.dispatchId,
            },
            payload: {
              kind: 'agent_challenge',
              challengerRole: qaRole,
              challengerLabel: qaLabel,
              targetRole,
              targetLabel,
              outcome: verdictFile?.outcome ?? 'rejected',
              severity: verdictFile?.severity ?? 'major',
              waveId: safeWaveId,
              dispatchId: finishedDispatch.dispatchId,
              ...(targetSection ? { targetSection } : {}),
              ...(annIds.length > 0 ? { annotationIds: annIds } : {}),
              issueSummary,
              rewriteInstruction,
              round: nextRound,
              lane: 'worker',
            },
          })
        }

        await this.postTeamEventGuarded(projectId, {
          actor: {
            name: qaLabel,
            agentRole: qaRole,
            agentLabel: qaLabel,
            waveId: safeWaveId,
          },
          payload: {
            kind: 'agent_handoff',
            fromRole: qaRole,
            fromLabel: qaLabel,
            toRole: targetRole,
            toLabel: targetLabel,
            waveId: safeWaveId,
            reason: `第 ${nextRound} 轮复核退回修改：${sanitizeWatchCustomerSummary(rewriteInstruction).slice(0, 300)}`,
            ...(targetSection ? { targetSection } : {}),
            ...(annIds.length > 0 ? { annotationIds: annIds } : {}),
            lane: 'worker',
          },
        })

        let reviseDispatchId = queuedRevise?.dispatchId
        if (!queuedRevise) {
          reviseDispatchId = await writeQueuedSpecialistDispatchAtomic(sandboxDir, {
            dispatchId: `revise_${safeWaveId}_r${nextRound}`,
            waveId: safeWaveId,
            taskType: 'revise',
            specialistRole: targetRole,
            targetScope: `working/specialists/${targetRole}`,
            ...(annIds.length > 0 ? { annotationIds: annIds } : {}),
            wavePhase: 'rewrite',
            challengeRound: nextRound,
            summary: `[QA Round ${nextRound} Rewrite] ${rewriteInstruction}`,
            requestedAt: new Date().toISOString(),
            source: 'coordinator',
          })
        }

        await this.writeWaveManifestAtomic(wavePath, {
          ...waveDoc,
          phase: 'rewriting',
          challengeRound: nextRound,
          qaQueued: false,
          dispatchIds: reviseDispatchId
            ? Array.from(new Set([...waveDoc.dispatchIds, reviseDispatchId]))
            : waveDoc.dispatchIds,
        })

        await this.postTeamEventGuarded(projectId, {
          actor: {
            name: targetLabel,
            agentRole: targetRole,
            agentLabel: targetLabel,
            waveId: safeWaveId,
            ...(reviseDispatchId ? { dispatchId: reviseDispatchId } : {}),
          },
          payload: {
            kind: 'team_activity',
            agentRole: targetRole,
            agentLabel: targetLabel,
            status: 'revising',
            waveId: safeWaveId,
            ...(reviseDispatchId ? { dispatchId: reviseDispatchId } : {}),
            taskType: 'revise',
            targetScope: `working/specialists/${targetRole}`,
            ...(targetSection ? { targetSection } : {}),
            ...(annIds.length > 0 ? { annotationIds: annIds } : {}),
            summary: `${targetLabel} 根据质检意见启动第 ${nextRound} 轮重写`,
            lane: 'worker',
          },
        })

        await this.emitStructuredStudioStatus(projectId, {
          state: 'running',
          taskType: 'revise',
          summary: `质检打回第 ${nextRound} 轮重写：${issueSummary.slice(0, 200)}`,
        })

        this.log('INFO', 'qa_challenge_rewrite_enqueued', {
          projectId,
          waveId: safeWaveId,
          round: nextRound,
          targetRole,
          reviseDispatchId: reviseDispatchId ?? 'queued',
        })
        return
      }

      // QA reached maxChallengeRounds while still rejecting, OR QA verified -> resolve/verify and handoff to assembler
      const qaRole = finishedDispatch.specialistRole ?? qaProfile?.id ?? 'reviewer'
      const qaLabel = this.getSpecialistLabel(qaRole)
      const targetWriterRole = waveDoc.writerRoles?.[0] ?? 'drafter'
      const targetWriterLabel = this.getSpecialistLabel(targetWriterRole)

      if (isRejected) {
        // Enforce strict cap: discard any pending rewrite dispatches queued by QA on this capped round
        await this.discardPendingWaveReviseDispatches(sandboxDir, safeWaveId)
        await this.postTeamEventGuarded(projectId, {
          actor: {
            name: qaLabel,
            agentRole: qaRole,
            agentLabel: qaLabel,
            waveId: safeWaveId,
            dispatchId: finishedDispatch.dispatchId,
          },
          payload: {
            kind: 'agent_challenge',
            challengerRole: qaRole,
            challengerLabel: qaLabel,
            targetRole: targetWriterRole,
            targetLabel: targetWriterLabel,
            outcome: 'resolved',
            severity: 'minor',
            waveId: safeWaveId,
            dispatchId: finishedDispatch.dispatchId,
            issueSummary: `已达最大质检打回轮次（${maxRounds} 轮），由${assemblerProfile.label}直接合稿收口`,
            round: Math.max(1, currentRound || 1),
            lane: 'worker',
          },
        })
      } else if (!challengeEventFromQa) {
        await this.postTeamEventGuarded(projectId, {
          actor: {
            name: qaLabel,
            agentRole: qaRole,
            agentLabel: qaLabel,
            waveId: safeWaveId,
            dispatchId: finishedDispatch.dispatchId,
          },
          payload: {
            kind: 'agent_challenge',
            challengerRole: qaRole,
            challengerLabel: qaLabel,
            targetRole: targetWriterRole,
            targetLabel: targetWriterLabel,
            outcome: 'verified',
            severity: 'minor',
            waveId: safeWaveId,
            dispatchId: finishedDispatch.dispatchId,
            issueSummary:
              sanitizeWatchCustomerSummary(verdictFile?.issueSummary) || '质量复核已通过',
            round: Math.max(1, currentRound || 1),
            lane: 'worker',
          },
        })
      }

      await this.postTeamEventGuarded(projectId, {
        actor: {
          name: qaLabel,
          agentRole: qaRole,
          agentLabel: qaLabel,
          waveId: safeWaveId,
        },
        payload: {
          kind: 'agent_handoff',
          fromRole: qaRole,
          fromLabel: qaLabel,
          toRole: assemblerProfile.id,
          toLabel: assemblerProfile.label,
          waveId: safeWaveId,
          reason: isRejected
            ? `已达最大质检轮次（${maxRounds} 轮），移交 ${assemblerProfile.label} 终稿合稿`
            : `质检通过，移交 ${assemblerProfile.label} 合稿发布`,
          lane: 'worker',
        },
      })

      await this.maybeEnqueueWaveAssemblerForWave(projectId, sandboxDir, safeWaveId, finishedDispatch)
      return
    }

    // Phase 1 writer/rewrite finished: wait if any other writers are still pending in queue
    if (pending.writers > 0) return

    // If QA loop is active and QA hasn't run for this round yet, transition to Phase 2 (QA)
    if (qaLoop && qaProfile && !waveDoc.qaQueued && finishedKind !== 'assemble') {
      const nextRound = (waveDoc.challengeRound ?? 0) + 1
      let qaDispatchId: string
      if (pending.qa > 0) {
        qaDispatchId = `qa_${safeWaveId}_r${nextRound}`
      } else {
        qaDispatchId = await writeQueuedSpecialistDispatchAtomic(sandboxDir, {
          dispatchId: `qa_${safeWaveId}_r${nextRound}`,
          waveId: safeWaveId,
          taskType: 'analyze',
          specialistRole: qaProfile.id,
          targetScope: `working/specialists/${qaProfile.id}`,
          ...(waveDoc.annotationIds?.length ? { annotationIds: waveDoc.annotationIds } : {}),
          wavePhase: 'qa',
          challengeRound: nextRound,
          summary: `[${qaProfile.label}] 第 ${nextRound} 轮质检复核。`,
          requestedAt: new Date().toISOString(),
          source: 'coordinator',
        })
      }

      teamState.phase = 'qa_review'
      teamState.specialists.set(qaProfile.id, {
        role: qaProfile.id,
        label: qaProfile.label,
        state: 'queued',
        dispatchId: qaDispatchId,
        waveId: safeWaveId,
        taskType: 'analyze',
        summary: `第 ${nextRound} 轮合规与质量复核排队中`,
        round: nextRound,
        updatedAt: new Date().toISOString(),
      })

      await this.writeWaveManifestAtomic(wavePath, {
        ...waveDoc,
        phase: 'qa',
        qaQueued: true,
        qaRole: qaProfile.id,
        qaDispatchIds: Array.from(new Set([...(waveDoc.qaDispatchIds ?? []), qaDispatchId])),
      })

      const fromRole = finishedDispatch.specialistRole ?? waveDoc.writerRoles?.[0] ?? 'drafter'
      const fromLabel = this.getSpecialistLabel(fromRole)
      await this.postTeamEventGuarded(projectId, {
        actor: {
          name: fromLabel,
          agentRole: fromRole,
          agentLabel: fromLabel,
          waveId: safeWaveId,
        },
        payload: {
          kind: 'agent_handoff',
          fromRole,
          fromLabel,
          toRole: qaProfile.id,
          toLabel: qaProfile.label,
          waveId: safeWaveId,
          reason: `阶段一撰写完成，移交 ${qaProfile.label} 质检复核`,
          lane: 'worker',
        },
      })

      await this.emitStructuredStudioStatus(projectId, {
        state: 'running',
        taskType: 'analyze',
        summary: `${qaProfile.label} 正在进行第 ${nextRound} 轮质检复核`,
      })
      return
    }

    // If QA dispatch is still pending in queue (e.g. just unlocked after writers drained), don't assemble yet
    if (pending.qa > 0) return

    // Otherwise proceed to Phase 3 (assemble)
    await this.maybeEnqueueWaveAssemblerForWave(projectId, sandboxDir, safeWaveId, finishedDispatch)
  }

  private async maybeEnqueueWaveAssemblerForWave(
    projectId: string,
    sandboxDir: string,
    waveId: string,
    finishedDispatch?: StudioDispatchRequest,
  ): Promise<void> {
    const safeWaveId = sanitizeSegment(waveId)
    const waveKey = `${projectId}:${safeWaveId}`
    if ((this.activeWaveJobs.get(waveKey)?.size ?? 0) > 0) return
    if (await hasRemainingWaveDispatches(sandboxDir, safeWaveId)) return

    const { wavePath, waveDoc } = await this.readWaveManifest(
      sandboxDir,
      projectId,
      safeWaveId,
      finishedDispatch,
    )

    if (waveDoc.assembleQueued) return

    const projectActive = this.workerActiveJobs.get(projectId)
    if (projectActive && waveDoc.dispatchIds.some((id) => projectActive.has(id))) {
      return
    }

    const trackedWaveAnns = [...(this.activeWaveAnnotations.get(waveKey) ?? [])]
    const mergedAnnotationIds = Array.from(
      new Set([
        ...(waveDoc.annotationIds ?? []),
        ...trackedWaveAnns,
        ...(finishedDispatch?.annotationIds ?? []),
      ]),
    )
    this.activeWaveAnnotations.delete(waveKey)
    const updatedWave: StudioWaveManifest = {
      ...waveDoc,
      phase: 'assembling',
      assembleQueued: true,
      annotationIds: mergedAnnotationIds,
    }
    await this.writeWaveManifestAtomic(wavePath, updatedWave)

    const roster = resolveTeamSpecialists(this.containerCache, this.agentProfileCache)
    const assemblerRole = hasConfiguredAgentProfile(this.containerCache, this.agentProfileCache)
      ? findAssemblerSpecialistProfile(roster)
      : { id: 'assembler', label: 'Delivery Lead' }

    const teamState = this.getOrInitProjectTeamState(projectId)
    teamState.phase = 'assembling'
    teamState.specialists.set(assemblerRole.id, {
      role: assemblerRole.id,
      label: assemblerRole.label,
      state: 'queued',
      dispatchId: `assemble_${safeWaveId}`,
      waveId: safeWaveId,
      taskType: 'assemble',
      summary: '合稿与版本发布准备中',
      updatedAt: new Date().toISOString(),
    })

    const assembleDispatchId = await writeQueuedSpecialistDispatchAtomic(sandboxDir, {
      dispatchId: `assemble_${safeWaveId}`,
      waveId: safeWaveId,
      taskType: 'assemble',
      specialistRole: assemblerRole.id,
      targetScope: 'deliverables',
      wavePhase: 'assemble',
      ...(mergedAnnotationIds.length > 0 ? { annotationIds: mergedAnnotationIds } : {}),
      summary: '各专才已完成协作，正在合并成果并生成交付版本。',
      requestedAt: new Date().toISOString(),
      source: 'coordinator',
    })

    this.log('INFO', 'wave_assembler_enqueued', {
      projectId,
      waveId: safeWaveId,
      assembleDispatchId,
      annotationCount: mergedAnnotationIds.length,
    })
  }

  private launchWorkerTurn(params: {
    project: Project
    sandboxDir: string
    dispatch: StudioDispatchRequest
    dispatchId: string
    inflightPath: string
    requeuePath: string
  }): Promise<void> {
    const { project, dispatch, dispatchId, sandboxDir } = params
    const jobKey = `${project.id}:${dispatchId}`
    const safeWaveId =
      dispatch.waveId?.trim() && dispatch.taskType !== 'assemble'
        ? sanitizeSegment(dispatch.waveId.trim())
        : null
    const waveJobKind = this.classifyWaveJobKind(dispatch)
    const qaTurnStartSeq = project.lastEventSeq
    this.addActiveWorkerJob(project.id, dispatchId)
    if (safeWaveId) {
      this.addActiveWaveJob(project.id, safeWaveId, dispatchId, waveJobKind)
      if (dispatch.annotationIds?.length) {
        const waveKey = `${project.id}:${safeWaveId}`
        let set = this.activeWaveAnnotations.get(waveKey)
        if (!set) {
          set = new Set()
          this.activeWaveAnnotations.set(waveKey, set)
        }
        for (const annId of dispatch.annotationIds) {
          set.add(annId)
        }
      }
    }
    const runPromise = this.executeWorkerTurn(params)
      .then((ok) => ok)
      .catch(() => false)
      .then(async (ok) => {
        this.removeActiveWorkerJob(project.id, dispatchId)
        if (safeWaveId) {
          this.removeActiveWaveJob(project.id, safeWaveId, dispatchId)
        }
        this.workerRunPromises.delete(jobKey)

        // Trigger 2-phase QA barrier / wave assembler for this wave AND any other drained wave manifests
        if (!this.stopping && ok) {
          const checkedWaves = new Set<string>()
          if (safeWaveId) {
            checkedWaves.add(safeWaveId)
            await this.handleWavePhaseTransition(
              project.id,
              sandboxDir,
              safeWaveId,
              dispatch,
              qaTurnStartSeq,
            )
          }
          for (const manifestWaveId of await listWaveManifestIds(sandboxDir)) {
            if (checkedWaves.has(manifestWaveId)) continue
            checkedWaves.add(manifestWaveId)
            const pending = await this.countPendingWaveDispatches(sandboxDir, manifestWaveId)
            if (pending.writers === 0 && pending.qa === 0) {
              await this.maybeEnqueueWaveAssemblerForWave(project.id, sandboxDir, manifestWaveId)
            }
          }
        }

        // Reconcile consumed mid-flight notes ONLY after the last active worker job finishes
        // AND no pending dispatch files remain on disk (including queued specialists or assemblers).
        if (
          this.getProjectActiveWorkerCount(project.id) === 0 &&
          !(await hasPendingDispatchFile(sandboxDir))
        ) {
          const consumedNotes = this.activeNotesBaseline.get(project.id)
          if (consumedNotes !== undefined) {
            this.activeNotesBaseline.delete(project.id)
            await this.reconcileConsumedStudioNotes(sandboxDir, consumedNotes, project.id)
          }
        }

        // Immediately claim & launch any follow-up, QA, rewrite, or assembler dispatch queued while this worker ran
        // BEFORE this runPromise settles so waitForIdle() / --once never observe a race gap.
        if (!this.stopping && !this.draining) {
          const latestProject = this.knownProjects.get(project.id) ?? project
          await this.maybeLaunchPendingWorker(latestProject, Date.now())
          // If global worker slots remain available, wake any other known projects waiting on maxConcurrentWorkers
          if (this.getTotalActiveWorkerJobs() < this.maxConcurrentWorkers) {
            for (const other of this.knownProjects.values()) {
              if (
                this.stopping ||
                this.draining ||
                this.getTotalActiveWorkerJobs() >= this.maxConcurrentWorkers
              ) {
                break
              }
              if (
                other.id === project.id ||
                other.status === 'draft' ||
                other.deliveryReleaseMode === 'manual_release' ||
                TERMINAL_PROJECT_STATUSES.has(other.status)
              ) {
                continue
              }
              await this.maybeLaunchPendingWorker(other, Date.now())
            }
          }
        }

        // Release idle hard lease silently (preserving soft affinity) once all local work on this project finishes
        await this.releaseIdleLeaseIfUnused(project.id, sandboxDir, {
          clearAffinity: this.stopping || this.draining,
        })
      })
    this.workerRunPromises.set(jobKey, runPromise)
    return runPromise
  }

  private async executeWorkerTurn(params: {
    project: Project
    sandboxDir: string
    dispatch: StudioDispatchRequest
    dispatchId: string
    inflightPath: string
    requeuePath: string
  }): Promise<boolean> {
    const { project, sandboxDir, dispatch, dispatchId, inflightPath, requeuePath } = params
    const startedAt = Date.now()
    const startedAtIso = new Date(startedAt).toISOString()
    const roleKey = dispatch.specialistRole?.trim() || 'default'
    const isSpecialistJob =
      Boolean(dispatch.specialistRole) ||
      Boolean(dispatch.waveId) ||
      hasConfiguredAgentProfile(this.containerCache, this.agentProfileCache)
    const specialistLabel = this.getSpecialistLabel(roleKey)
    const safeWave = dispatch.waveId ? sanitizeSegment(dispatch.waveId) : undefined
    const starterInfo = extractStarterTemplateInfo(project)
    let targetFileId: string | undefined = starterInfo?.fileId ?? undefined
    let targetFilename: string | undefined = starterInfo?.filename

    const streamProfile = this.getEffectiveCliStreamProfile()
    const turnBudget = new TurnEdgeBudget(streamProfile.maxPayloadBytesPerTurn)
    const rawWorkerCollaborationMode: CollaborationMode = dispatch.collaborationMode ?? 'teamwork'
    let collaborationMode: CollaborationMode = rawWorkerCollaborationMode
    const workerSwarmRelays: SwarmBoardRelay[] = []
    this.activeTurnBudgets.set(project.id, turnBudget)
    this.activeTurnBudgets.set(`${project.id}:worker`, turnBudget)

    let workerTurnTempDir: string | null = null
    let acquiredWorkerLease = false
    try {
      // 1. Ensure active project lease & heartbeat while background studio works
      const claimed = await this.client.claimProject(project.id, this.config.leaseTtlSeconds)
      this.heldLeaseProjectIds.add(project.id)
      this.knownProjects.set(project.id, claimed.project)

      // Quota guard #5a: full project block check in worker — preserve dispatch for auto-unblock!
      if (isProjectQuotaBlocked(claimed.project)) {
        const hasNewer = await hasLegacyPendingDispatchFile(sandboxDir)
        if (requeuePath.endsWith(STUDIO_DISPATCH_FILENAME) && hasNewer) {
          await rm(inflightPath, { force: true }).catch(() => {})
        } else {
          await rename(inflightPath, requeuePath).catch(() => {})
        }
        this.heartbeats.stop(project.id)
        this.warmFrontdeskPool.closeProject(project.id)
        this.log('INFO', 'worker_aborted_quota_blocked', {
          projectId: project.id,
          dispatchId,
          taskType: dispatch.taskType,
          quotaStatus: claimed.project.usageSummary?.quotaStatus ?? 'blocked',
        })
        return false
      }

      // Quota guard #5b: Dual-Pool worker soft-lease admission (guards writers, QA, rewrite & wave assemble!)
      let reserveBlockedReason: string | null = isWorkerQuotaBlocked(claimed.project)
        ? 'frontdesk_reserve_protected'
        : null
      let deniedLaneQuota = claimed.project.usageSummary?.laneQuota ?? null
      if (!reserveBlockedReason && typeof this.client.acquireWorkerLease === 'function') {
        const leaseRes = await this.client.acquireWorkerLease(project.id, {
          dispatchId,
          lane: 'worker',
          ...(safeWave ? { waveId: safeWave } : {}),
          specialistRole: roleKey,
          taskType: dispatch.taskType,
        })
        if (!leaseRes.admitted) {
          reserveBlockedReason = leaseRes.reason
          if (leaseRes.laneQuota) deniedLaneQuota = leaseRes.laneQuota
        } else if (!leaseRes.legacyFallback) {
          acquiredWorkerLease = true
        }
      }
      if (reserveBlockedReason) {
        // Persist reserve_only into knownProjects so runPromise.finally does NOT spin-loop re-claiming!
        const curKnown = this.knownProjects.get(project.id) ?? claimed.project
        if (curKnown.usageSummary) {
          this.knownProjects.set(project.id, {
            ...curKnown,
            usageSummary: {
              ...curKnown.usageSummary,
              workerQuotaState: 'reserve_only',
              ...(deniedLaneQuota
                ? { laneQuota: { ...deniedLaneQuota, workerQuotaState: 'reserve_only' } }
                : curKnown.usageSummary.laneQuota
                  ? {
                      laneQuota: {
                        ...curKnown.usageSummary.laneQuota,
                        workerQuotaState: 'reserve_only',
                      },
                    }
                  : {}),
            },
          })
        }
        const hasNewer = await hasLegacyPendingDispatchFile(sandboxDir)
        if (requeuePath.endsWith(STUDIO_DISPATCH_FILENAME) && hasNewer) {
          await rm(inflightPath, { force: true }).catch(() => {})
        } else {
          await rename(inflightPath, requeuePath).catch(() => {})
        }
        const otherJobsRunning = (this.workerActiveJobs.get(project.id)?.size ?? 0) > 1
        if (!otherJobsRunning) {
          const pausedSummary = '专才推进已暂停，主顾问对话持续可用'
          await writeStudioStatusAtomic(sandboxDir, {
            ...(await readStudioStatus(sandboxDir)),
            state: 'idle',
            currentTaskType: null,
            currentTaskSummary: null,
            startedAt: null,
            queuedDispatch: true,
            updatedAt: new Date().toISOString(),
          }).catch(() => {})
          await this.emitStructuredStudioStatus(project.id, {
            state: 'idle',
            taskType: null,
            summary: pausedSummary,
            startedAt: null,
            lane: 'worker',
            budget: turnBudget,
          })
        }
        this.log('INFO', 'worker_paused_frontdesk_reserve', {
          projectId: project.id,
          dispatchId,
          taskType: dispatch.taskType,
          reason: reserveBlockedReason,
        })
        return false
      }
      this.heartbeats.start(project.id, claimed.leaseTtlSeconds, claimed.leaseExpiresAt)

      // 2. Prepare Cloud-First workspace manifest (zero full-dir disk sync in cloud_mcp mode!)
      const sandboxOpts = this.getSandboxOptions()
      const preparedWorker = await this.prepareTurnWorkspace(project.id)
      const syncResult = preparedWorker.syncResult
      workerTurnTempDir = preparedWorker.turnTempDir

      // 3. Read specialist conversation state + snapshot any mid-flight customer notes
      const watchState = await readWatchState(this.config.workDir, project.id, sandboxOpts)
      const specialistConversationId =
        watchState?.specialistConversations?.[roleKey] ??
        (roleKey === 'default' ? watchState?.workerConversationId ?? null : null)
      const notesBefore = await readStudioNotes(syncResult.sandboxDir)
      const prevStatus = await readStudioStatus(syncResult.sandboxDir)

      const waveJobKind = this.classifyWaveJobKind(dispatch)
      const specialistStatus: SpecialistActivityStatus =
        waveJobKind === 'qa'
          ? 'reviewing'
          : dispatch.wavePhase === 'rewrite' || (dispatch.challengeRound ?? 0) > 0
            ? 'revising'
            : 'working'
      const claimedStarterInfo = extractStarterTemplateInfo(claimed.project)
      targetFileId =
        claimedStarterInfo?.fileId ?? syncResult.downloaded[0]?.fileId ?? syncResult.skipped[0]?.fileId
      targetFilename =
        claimedStarterInfo?.filename ?? syncResult.downloaded[0]?.remotePath?.split('/').pop()

      // Snapshot existing deliverables before running assemble so we can emit file_updated with previousFileId
      let preDeliverableFiles: Array<{ id: string; filename: string; path: string; version?: string; area: string }> = []
      if (dispatch.taskType === 'assemble' && typeof this.client.getSandbox === 'function') {
        try {
          const sb = await this.client.getSandbox(project.id)
          preDeliverableFiles = sb.files.filter((f) => f.area === 'deliverables')
        } catch {
          // non-fatal
        }
      }

      await writeStudioStatusAtomic(syncResult.sandboxDir, {
        ...prevStatus,
        state: 'running',
        currentTaskType: dispatch.taskType,
        currentTaskSummary: dispatch.summary,
        startedAt: startedAtIso,
        queuedDispatch: await hasPendingDispatchFile(syncResult.sandboxDir),
        updatedAt: startedAtIso,
      })

      const roster = resolveTeamSpecialists(this.containerCache, this.agentProfileCache)
      const cleanDispatchSummary =
        sanitizeWatchCustomerSummary(dispatch.summary, specialistLabel, roster) || '正在协同处理中'

      if (isSpecialistJob) {
        const teamState = this.getOrInitProjectTeamState(project.id)
        if (dispatch.waveId) {
          teamState.waveId = sanitizeSegment(dispatch.waveId)
        }
        teamState.phase =
          dispatch.taskType === 'assemble'
            ? 'assembling'
            : specialistStatus === 'reviewing'
              ? 'qa_review'
              : specialistStatus === 'revising'
                ? 'rewriting'
                : 'executing'
        teamState.summary = cleanDispatchSummary.slice(0, 400)
        if (!teamState.startedAt) teamState.startedAt = startedAtIso
        teamState.specialists.set(roleKey, {
          role: roleKey,
          label: specialistLabel,
          state: specialistStatus,
          dispatchId,
          ...(dispatch.waveId ? { waveId: sanitizeSegment(dispatch.waveId) } : {}),
          taskType: dispatch.taskType,
          ...(starterInfo?.fileId ? { targetFileId: starterInfo.fileId } : {}),
          ...(dispatch.annotationIds?.length ? { annotationIds: dispatch.annotationIds } : {}),
          summary: cleanDispatchSummary.slice(0, 300),
          ...(dispatch.challengeRound ? { round: dispatch.challengeRound } : {}),
          updatedAt: startedAtIso,
        })
      }

      await this.emitStructuredStudioStatus(project.id, {
        state: 'running',
        taskType: dispatch.taskType,
        summary: cleanDispatchSummary,
        startedAt: startedAtIso,
        lane: 'worker',
        budget: turnBudget,
      })

      if (isSpecialistJob) {
        const safeWave = dispatch.waveId ? sanitizeSegment(dispatch.waveId) : undefined
        await this.postTeamEventGuarded(
          project.id,
          {
            actor: {
              name: specialistLabel,
              agentRole: roleKey,
              agentLabel: specialistLabel,
              ...(safeWave ? { waveId: safeWave } : {}),
              dispatchId,
            },
            payload: {
              kind: 'team_activity',
              agentRole: roleKey,
              agentLabel: specialistLabel,
              status: specialistStatus,
              ...(safeWave ? { waveId: safeWave } : {}),
              dispatchId,
              taskType: dispatch.taskType,
              ...(dispatch.targetScope ? { targetScope: dispatch.targetScope } : {}),
              ...(starterInfo?.fileId ? { targetFileId: starterInfo.fileId } : {}),
              ...(dispatch.annotationIds?.length ? { annotationIds: dispatch.annotationIds } : {}),
              summary: `${specialistLabel}：${cleanDispatchSummary.slice(0, 240)}`,
              lane: 'worker',
            },
          },
          turnBudget,
        )

        await this.postTeamEventGuarded(
          project.id,
          {
            actor: {
              name: specialistLabel,
              agentRole: roleKey,
              agentLabel: specialistLabel,
              ...(safeWave ? { waveId: safeWave } : {}),
              dispatchId,
            },
            payload: {
              kind: 'canvas_activity',
              agentRole: roleKey,
              agentLabel: specialistLabel,
              action: specialistStatus === 'reviewing' ? 'reviewing' : 'editing',
              targetKind: 'file',
              ...(targetFileId ? { targetId: targetFileId } : {}),
              ...(targetFilename ? { filename: targetFilename } : {}),
              ...(dispatch.annotationIds?.length ? { annotationIds: dispatch.annotationIds } : {}),
              ...(safeWave ? { waveId: safeWave } : {}),
              dispatchId,
              summary: cleanDispatchSummary.slice(0, 200),
              lane: 'worker',
            },
          },
          turnBudget,
        )

        // Best-effort mark linked annotations as in_progress when specialist begins work
        if (dispatch.annotationIds?.length && typeof this.client.updateAnnotation === 'function') {
          for (const annId of dispatch.annotationIds) {
            await this.client
              .updateAnnotation(project.id, annId, {
                status: 'in_progress',
                specialistRole: roleKey,
              })
              .catch(() => {})
          }
        }
      }

      await this.updateWatchStateAtomic(project.id, (cur) => ({
        ...cur,
        lastWorkerStatus: 'running',
      }))

      // 4. Build worker prompt & write to isolated per-job prompt file
      const workerEntitlementGate = evaluateWatchRuntimeEntitlement(claimed.project, {
        dispatch,
        collaborationMode: rawWorkerCollaborationMode,
      })
      collaborationMode = workerEntitlementGate.effectiveCollaborationMode
      if (workerEntitlementGate.downgraded) {
        this.log('INFO', 'watch_worker_swarm_entitlement_downgraded', {
          projectId: project.id,
          dispatchId,
          reason: workerEntitlementGate.reason,
          upgradePlanName: workerEntitlementGate.upgradePlanName ?? 'none',
        })
      }
      const customInstructions = await this.loadCustomInstructions()
      const promptText = buildWorkerPrompt({
        container: this.containerCache,
        agentProfile: this.agentProfileCache,
        project: claimed.project,
        sandboxDir: syncResult.sandboxDir,
        syncResult,
        dispatch,
        studioNotes: notesBefore,
        conversationId: specialistConversationId,
        customInstructions,
        collaborationMode,
        entitlementNotice: workerEntitlementGate.noticeBlock,
      })
      const safeDispatchId = sanitizeSegment(dispatchId)
      const promptFilename =
        safeDispatchId === 'default'
          ? WORKER_PROMPT_FILENAME
          : `.ar-worker-prompt-${safeDispatchId}.md`
      const promptFile = path.join(syncResult.sandboxDir, promptFilename)
      await writeFile(promptFile, promptText, 'utf8')

      const effectiveModel = resolveLaneModel(
        {
          ...this.config,
          frontdeskModel: this.effectiveFrontdeskModel,
          workerModel: this.effectiveWorkerModel,
        },
        {
          project: claimed.project,
          sandboxDir: syncResult.sandboxDir,
          promptFile,
          promptText,
          conversationId: specialistConversationId,
          reason: 'studio_dispatch',
          lane: 'worker',
          dispatch,
          newCustomerEvents: [],
          lastEventSeq: claimed.project.lastEventSeq,
          signal: new AbortController().signal,
        },
      )

      this.log('INFO', 'worker_start', {
        projectId: project.id,
        lane: 'worker',
        dispatchId,
        specialistRole: roleKey,
        waveId: dispatch.waveId ?? undefined,
        taskType: dispatch.taskType,
        source: dispatch.source ?? 'frontdesk',
        runner: this.config.runner,
        model: effectiveModel ?? 'default',
        resume: Boolean(specialistConversationId),
        conversationId: specialistConversationId ?? 'new',
        hasNotes: notesBefore.trim().length > 0,
      })

      // 4b. Snapshot baseline transcript cursor for pre-existing specialist conversation before invoking runner
      const baselineCursor = await this.snapshotBaselineTranscriptCursorIfNeeded(
        project.id,
        specialistConversationId,
      )

      if (!this.frontdeskActiveRuns.has(project.id)) {
        await writeCoordRoleMarker(syncResult.sandboxDir, {
          role: 'worker',
          projectId: project.id,
        }).catch(() => {})
      }

      // 5. Execute flagship Background Studio Worker turn
      const workerKnownFiles = this.buildKnownFileNameMap(syncResult)
      const workerTurnKey = `${(watchState?.workerTurnCount ?? 0) + 1}:${dispatchId}:${dispatch.taskType}:${startedAt}`
      let activeWorkerConvId: string | null = specialistConversationId
      const attachWorkerSwarmRelay = (convId: string | null | undefined, forceAttach = false) => {
        if (!workerEntitlementGate.allowSwarmBoardRelay) return
        if ((collaborationMode !== 'swarm' && !forceAttach) || !convId) return
        const relay = this.ensureSwarmBoardRelayAttached({
          projectId: project.id,
          conversationId: convId,
          collaborationMode,
          streamProfile,
          turnBudget,
          forceAttach,
          knownFileNames: workerKnownFiles,
          turnKey: workerTurnKey,
          coordinatorModel: effectiveModel,
        })
        if (relay && !workerSwarmRelays.includes(relay)) {
          workerSwarmRelays.push(relay)
        }
      }
      attachWorkerSwarmRelay(specialistConversationId)

      const workerActivityRelay = new LiveTurnActivityRelay({
        projectId: project.id,
        turnId: `wk_${sanitizeSegment(dispatchId)}_${startedAt}`,
        turnKey: workerTurnKey,
        client: this.createSwarmBoardSink(project.id, turnBudget),
        agentRole: roleKey,
        agentLabel: specialistLabel,
        model: effectiveModel,
        lane: 'worker',
        collaborationMode,
        cliStreamProfile: streamProfile,
        turnBudget,
        secrets: this.secretsToRedact,
        specialists: resolveTeamSpecialists(this.containerCache, this.agentProfileCache),
        knownFileNames: workerKnownFiles,
        conversationId: specialistConversationId,
        resumeTranscriptFromEnd: Boolean(specialistConversationId),
        traceEmitMode: 'folded',
        skipWakeupEmit: isSpecialistJob,
        onLog: (level, event, fields) => this.log(level, event, fields),
      })
      workerActivityRelay.start()

      let result: RunnerTurnResult
      const trackedWorkerConvIds = new Set<string>()
      try {
        result = await this.invokeRunnerWithTimeout(
          {
            project: claimed.project,
            sandboxDir: syncResult.sandboxDir,
            turnTempDir: workerTurnTempDir ?? undefined,
            workspaceMode: this.workspaceMode,
            promptFile,
            promptText,
            conversationId: specialistConversationId,
            reason: 'studio_dispatch',
            lane: 'worker',
            model: effectiveModel,
            isolationProfileId: this.effectiveIsolationProfileId,
            strictIsolation: this.config.strictIsolation,
            assetLockSha256: preparedWorker.assetLockSha256,
            cliStreamProfile: streamProfile,
            collaborationMode,
            dispatch,
            newCustomerEvents: [],
            lastEventSeq: claimed.project.lastEventSeq,
          },
          this.config.runTimeoutMs,
          {
            onConversationId: (convId) => {
              activeWorkerConvId = convId
              workerActivityRelay.setConversationId(convId)
              attachWorkerSwarmRelay(convId)
              if (!trackedWorkerConvIds.has(convId)) {
                trackedWorkerConvIds.add(convId)
                void this.ensureTrackedTranscriptCursor(project.id, convId).catch(() => {})
              }
            },
            onStepActivity: (activity) => {
              if (activity.toolName?.toLowerCase() === 'swarm' && activeWorkerConvId) {
                attachWorkerSwarmRelay(activeWorkerConvId, true)
              }
              workerActivityRelay.recordStreamActivity(activity)
            },
          },
        )
        if (result.conversationId) {
          workerActivityRelay.setConversationId(result.conversationId)
        }
      } finally {
        await workerActivityRelay.finish().catch(() => {})
      }

      const nextWorkerConversationId = result.conversationId ?? specialistConversationId
      attachWorkerSwarmRelay(nextWorkerConversationId)
      const ok = result.exitCode === 0 && !result.timedOut && !result.errorMessage
      const finishedAtIso = new Date().toISOString()

      // Durably register new worker conversationId in transcriptCursors (-1 if absent) BEFORE reporting
      await this.ensureTrackedTranscriptCursor(project.id, nextWorkerConversationId)

      // 5b. ALWAYS report worker usage idempotently (both success AND error/timeout!)
      await this.reportTurnUsage({
        projectId: project.id,
        lane: 'worker',
        conversationId: nextWorkerConversationId,
        baselineCursor,
        result,
        turnKey: `${(watchState?.workerTurnCount ?? 0) + 1}:${dispatchId}:${dispatch.taskType}:${startedAt}`,
        model: effectiveModel,
        streamProfile,
        turnBudget,
        role: roleKey,
        waveId: safeWave,
        dispatchId,
        collaborationMode,
      })

      if (ok) {
        await rm(inflightPath, { force: true }).catch(() => {})
        this.workerRetryState.delete(project.id)

        // Defer `.ar-studio-notes.md` cleanup until the last concurrent worker job finishes
        if (notesBefore) {
          const prevRecorded = this.activeNotesBaseline.get(project.id) ?? ''
          if (notesBefore.length >= prevRecorded.length) {
            this.activeNotesBaseline.set(project.id, notesBefore)
          }
        }

        const updatedState = await this.updateWatchStateAtomic(project.id, (cur) => ({
          ...cur,
          workerConversationId:
            roleKey === 'default' ? nextWorkerConversationId : cur.workerConversationId,
          specialistConversations: {
            ...cur.specialistConversations,
            ...(nextWorkerConversationId ? { [roleKey]: nextWorkerConversationId } : {}),
          },
          workerTurnCount: cur.workerTurnCount + 1,
          lastWorkerRunAt: finishedAtIso,
          lastWorkerStatus: 'ok',
          lastWorkerError: null,
        }))

        const queued = await hasPendingDispatchFile(syncResult.sandboxDir)
        const otherJobsRunning = (this.workerActiveJobs.get(project.id)?.size ?? 0) > 1
        const completionSummary = `${dispatch.taskType}: ${dispatch.summary}`.slice(0, 400)
        const roster = resolveTeamSpecialists(this.containerCache, this.agentProfileCache)
        const cleanCompletionText =
          sanitizeWatchCustomerSummary(dispatch.summary, specialistLabel, roster) || '已完成处理'
        const safeWave = dispatch.waveId ? sanitizeSegment(dispatch.waveId) : undefined

        if (isSpecialistJob) {
          const teamState = this.getOrInitProjectTeamState(project.id)
          teamState.completedJobs += 1
          teamState.specialists.set(roleKey, {
            role: roleKey,
            label: specialistLabel,
            state: 'done',
            dispatchId,
            ...(safeWave ? { waveId: safeWave } : {}),
            taskType: dispatch.taskType,
            summary: cleanCompletionText.slice(0, 300),
            updatedAt: finishedAtIso,
          })
          if (dispatch.taskType === 'assemble' && !queued && !otherJobsRunning) {
            teamState.phase = 'completed'
          }

          await this.postTeamEventGuarded(
            project.id,
            {
              actor: {
                name: specialistLabel,
                agentRole: roleKey,
                agentLabel: specialistLabel,
                ...(safeWave ? { waveId: safeWave } : {}),
                dispatchId,
              },
              payload: {
                kind: 'team_activity',
                agentRole: roleKey,
                agentLabel: specialistLabel,
                status: 'done',
                ...(safeWave ? { waveId: safeWave } : {}),
                dispatchId,
                taskType: dispatch.taskType,
                ...(dispatch.targetScope ? { targetScope: dispatch.targetScope } : {}),
                summary: `${specialistLabel} 已完成：${cleanCompletionText.slice(0, 220)}`,
                progress: 100,
                lane: 'worker',
              },
            },
            turnBudget,
          )

          await this.postTeamEventGuarded(
            project.id,
            {
              actor: {
                name: specialistLabel,
                agentRole: roleKey,
                agentLabel: specialistLabel,
                ...(safeWave ? { waveId: safeWave } : {}),
                dispatchId,
              },
              payload: {
                kind: 'canvas_activity',
                agentRole: roleKey,
                agentLabel: specialistLabel,
                action: 'idle',
                targetKind: 'file',
                ...(targetFileId ? { targetId: targetFileId } : {}),
                ...(targetFilename ? { filename: targetFilename } : {}),
                ...(safeWave ? { waveId: safeWave } : {}),
                dispatchId,
                summary: `${specialistLabel} 已完成`,
                lane: 'worker',
              },
            },
            turnBudget,
          )

          // After assemble completes, detect new/updated deliverable files and emit file_updated + canvas_activity(diff_ready)
          if (dispatch.taskType === 'assemble' && typeof this.client.getSandbox === 'function') {
            try {
              const postSb = await this.client.getSandbox(project.id)
              const preIds = new Set(preDeliverableFiles.map((f) => f.id))
              const newDeliverables = postSb.files.filter(
                (f) => f.area === 'deliverables' && !preIds.has(f.id),
              )
              for (const nf of newDeliverables) {
                const stem = nf.filename.replace(/\.[^.]+$/, '')
                const prior =
                  preDeliverableFiles.find((p) => p.filename === nf.filename) ??
                  preDeliverableFiles.find((p) => p.filename.replace(/\.[^.]+$/, '') === stem) ??
                  (starterInfo?.fileId
                    ? {
                        id: starterInfo.fileId,
                        version: starterInfo.versionLabel,
                      }
                    : undefined)
                await this.postTeamEventGuarded(
                  project.id,
                  {
                    actor: {
                      name: specialistLabel,
                      agentRole: roleKey,
                      agentLabel: specialistLabel,
                      ...(safeWave ? { waveId: safeWave } : {}),
                      dispatchId,
                    },
                    payload: {
                      kind: 'file_updated',
                      fileId: nf.id,
                      filename: nf.filename,
                      area: 'deliverables',
                      ...(nf.version ? { version: nf.version } : {}),
                      ...(prior ? { previousFileId: prior.id } : {}),
                      ...(prior?.version ? { previousVersion: prior.version } : {}),
                      agentRole: roleKey,
                      agentLabel: specialistLabel,
                      summary: `已更新交付物 ${nf.filename}`,
                      ...(safeWave ? { waveId: safeWave } : {}),
                      lane: 'worker',
                    },
                  },
                  turnBudget,
                )
                await this.postTeamEventGuarded(
                  project.id,
                  {
                    actor: {
                      name: specialistLabel,
                      agentRole: roleKey,
                      agentLabel: specialistLabel,
                      ...(safeWave ? { waveId: safeWave } : {}),
                      dispatchId,
                    },
                    payload: {
                      kind: 'canvas_activity',
                      agentRole: roleKey,
                      agentLabel: specialistLabel,
                      action: 'diff_ready',
                      targetKind: 'file',
                      targetId: nf.id,
                      filename: nf.filename,
                      ...(safeWave ? { waveId: safeWave } : {}),
                      dispatchId,
                      summary: `${nf.filename} 已生成新版对比`,
                      lane: 'worker',
                    },
                  },
                  turnBudget,
                )
              }
            } catch {
              // non-fatal
            }
          }
        }

        if (!otherJobsRunning) {
          await writeStudioStatusAtomic(syncResult.sandboxDir, {
            state: 'idle',
            currentTaskType: null,
            currentTaskSummary: null,
            startedAt: null,
            lastCompletedSummary: completionSummary,
            lastCompletedAt: finishedAtIso,
            lastStatus: 'ok',
            lastError: null,
            workerTurnCount: updatedState.workerTurnCount,
            queuedDispatch: queued,
            updatedAt: finishedAtIso,
          })

          await this.emitStructuredStudioStatus(project.id, {
            state: 'idle',
            taskType: null,
            summary: completionSummary,
            startedAt: null,
            lane: 'worker',
            budget: turnBudget,
          })
        } else {
          await this.emitStructuredStudioStatus(project.id, {
            state: 'running',
            taskType: dispatch.taskType,
            summary: dispatch.summary,
            lane: 'worker',
            budget: turnBudget,
          })
        }

        const trafficStats = this.getClientTrafficStats()
        this.log('INFO', 'worker_finish', {
          projectId: project.id,
          lane: 'worker',
          dispatchId,
          specialistRole: roleKey,
          taskType: dispatch.taskType,
          status: 'ok',
          exitCode: result.exitCode,
          durationMs: result.durationMs,
          conversationId: nextWorkerConversationId ?? 'none',
          workerTurnCount: updatedState.workerTurnCount,
          queuedNext: queued,
          cliStreamTier: streamProfile.tier,
          edgeFilteredBytesSaved: turnBudget.bytesSaved,
          trafficBytesIn: trafficStats.bytesIn,
          trafficBytesOut: trafficStats.bytesOut,
          subagentRunsCount: this.lastSubagentRunsCount,
        })
        if (this.lastWorkerError !== null) {
          this.lastWorkerError = null
        }
        return true
      } else {
        const errorText = redactSecrets(
          result.errorMessage ||
            result.stderrSummary ||
            `Worker exited with code ${result.exitCode}`,
          this.secretsToRedact,
        )
        // Re-queue inflight dispatch if no newer dispatch superseded it so transient errors auto-retry
        const hasNewerLegacy = await hasLegacyPendingDispatchFile(syncResult.sandboxDir)
        if (requeuePath.endsWith(STUDIO_DISPATCH_FILENAME) && hasNewerLegacy) {
          await rm(inflightPath, { force: true }).catch(() => {})
        } else {
          await rename(inflightPath, requeuePath).catch(() => {})
        }

        const updatedState = await this.updateWatchStateAtomic(project.id, (cur) => ({
          ...cur,
          workerConversationId:
            roleKey === 'default' ? nextWorkerConversationId : cur.workerConversationId,
          specialistConversations: {
            ...cur.specialistConversations,
            ...(nextWorkerConversationId ? { [roleKey]: nextWorkerConversationId } : {}),
          },
          lastWorkerRunAt: finishedAtIso,
          lastWorkerStatus: 'error',
          lastWorkerError: errorText.slice(0, 500),
        }))
        this.recordRetryBackoff(this.workerRetryState, project.id)

        const otherJobsRunning = (this.workerActiveJobs.get(project.id)?.size ?? 0) > 1
        if (isSpecialistJob) {
          const teamState = this.getOrInitProjectTeamState(project.id)
          const safeWave = dispatch.waveId ? sanitizeSegment(dispatch.waveId) : undefined
          teamState.specialists.set(roleKey, {
            role: roleKey,
            label: specialistLabel,
            state: 'error',
            dispatchId,
            ...(safeWave ? { waveId: safeWave } : {}),
            taskType: dispatch.taskType,
            summary: errorText.slice(0, 200),
            updatedAt: finishedAtIso,
          })
          await this.postTeamEventGuarded(
            project.id,
            {
              actor: {
                name: specialistLabel,
                agentRole: roleKey,
                agentLabel: specialistLabel,
                ...(safeWave ? { waveId: safeWave } : {}),
                dispatchId,
              },
              payload: {
                kind: 'team_activity',
                agentRole: roleKey,
                agentLabel: specialistLabel,
                status: 'error',
                ...(safeWave ? { waveId: safeWave } : {}),
                dispatchId,
                taskType: dispatch.taskType,
                summary: errorText.slice(0, 300),
                lane: 'worker',
              },
            },
            turnBudget,
          )

          await this.postTeamEventGuarded(
            project.id,
            {
              actor: {
                name: specialistLabel,
                agentRole: roleKey,
                agentLabel: specialistLabel,
                ...(safeWave ? { waveId: safeWave } : {}),
                dispatchId,
              },
              payload: {
                kind: 'canvas_activity',
                agentRole: roleKey,
                agentLabel: specialistLabel,
                action: 'idle',
                targetKind: 'file',
                ...(targetFileId ? { targetId: targetFileId } : {}),
                ...(targetFilename ? { filename: targetFilename } : {}),
                ...(safeWave ? { waveId: safeWave } : {}),
                dispatchId,
                summary: errorText.slice(0, 200),
                lane: 'worker',
              },
            },
            turnBudget,
          )
        }
        if (!otherJobsRunning) {
          await writeStudioStatusAtomic(syncResult.sandboxDir, {
            ...(await readStudioStatus(syncResult.sandboxDir)),
            state: 'idle',
            currentTaskType: null,
            currentTaskSummary: null,
            startedAt: null,
            lastStatus: 'error',
            lastError: errorText.slice(0, 300),
            workerTurnCount: updatedState.workerTurnCount,
            queuedDispatch: await hasPendingDispatchFile(syncResult.sandboxDir),
            updatedAt: finishedAtIso,
          })

          await this.emitStructuredStudioStatus(project.id, {
            state: 'idle',
            taskType: null,
            summary: null,
            startedAt: null,
            lane: 'worker',
            budget: turnBudget,
          })
        } else {
          await this.emitStructuredStudioStatus(project.id, {
            state: 'running',
            lane: 'worker',
            budget: turnBudget,
          })
        }

        this.log('ERROR', 'worker_finish', {
          projectId: project.id,
          lane: 'worker',
          dispatchId,
          specialistRole: roleKey,
          taskType: dispatch.taskType,
          status: result.timedOut ? 'timeout' : 'error',
          exitCode: result.exitCode,
          durationMs: result.durationMs,
          conversationId: nextWorkerConversationId ?? 'none',
          error: errorText.slice(0, 300),
        })
        this.lastWorkerError = {
          message: errorText.slice(0, 500),
          at: Date.now(),
        }
        return false
      }
    } catch (err) {
      const durationMs = Date.now() - startedAt
      if (isAffinityGraceConflict(err)) {
        const hasNewerLegacy = await hasLegacyPendingDispatchFile(sandboxDir)
        if (requeuePath.endsWith(STUDIO_DISPATCH_FILENAME) && hasNewerLegacy) {
          await rm(inflightPath, { force: true }).catch(() => {})
        } else {
          await rename(inflightPath, requeuePath).catch(() => {})
        }
        const retryAfterMs = computeAffinityRetryDelayMs(err)
        this.workerRetryState.set(project.id, {
          failures: 0,
          nextRetryAt: Date.now() + retryAfterMs,
        })
        this.log('INFO', 'worker_affinity_grace_deferred', {
          projectId: project.id,
          lane: 'worker',
          dispatchId,
          preferredExecutorId: String(err.details?.preferredExecutorId ?? ''),
          retryAfterMs,
          durationMs,
        })
        return false
      }
      const msg = redactSecrets(
        err instanceof Error ? err.message : String(err),
        this.secretsToRedact,
      )
      const hasNewerLegacy = await hasLegacyPendingDispatchFile(sandboxDir)
      if (requeuePath.endsWith(STUDIO_DISPATCH_FILENAME) && hasNewerLegacy) {
        await rm(inflightPath, { force: true }).catch(() => {})
      } else {
        await rename(inflightPath, requeuePath).catch(() => {})
      }
      this.recordRetryBackoff(this.workerRetryState, project.id)
      const finishedErrAtIso = new Date().toISOString()
      if (isSpecialistJob) {
        const teamState = this.getOrInitProjectTeamState(project.id)
        teamState.specialists.set(roleKey, {
          role: roleKey,
          label: specialistLabel,
          state: 'error',
          dispatchId,
          ...(safeWave ? { waveId: safeWave } : {}),
          taskType: dispatch.taskType,
          summary: msg.slice(0, 200),
          updatedAt: finishedErrAtIso,
        })
        await this.postTeamEventGuarded(
          project.id,
          {
            actor: {
              name: specialistLabel,
              agentRole: roleKey,
              agentLabel: specialistLabel,
              ...(safeWave ? { waveId: safeWave } : {}),
              dispatchId,
            },
            payload: {
              kind: 'team_activity',
              agentRole: roleKey,
              agentLabel: specialistLabel,
              status: 'error',
              ...(safeWave ? { waveId: safeWave } : {}),
              dispatchId,
              taskType: dispatch.taskType,
              summary: msg.slice(0, 300),
              lane: 'worker',
            },
          },
          turnBudget,
        )
        await this.postTeamEventGuarded(
          project.id,
          {
            actor: {
              name: specialistLabel,
              agentRole: roleKey,
              agentLabel: specialistLabel,
              ...(safeWave ? { waveId: safeWave } : {}),
              dispatchId,
            },
            payload: {
              kind: 'canvas_activity',
              agentRole: roleKey,
              agentLabel: specialistLabel,
              action: 'idle',
              targetKind: 'file',
              ...(targetFileId ? { targetId: targetFileId } : {}),
              ...(targetFilename ? { filename: targetFilename } : {}),
              ...(safeWave ? { waveId: safeWave } : {}),
              dispatchId,
              summary: msg.slice(0, 200),
              lane: 'worker',
            },
          },
          turnBudget,
        )
      }
      const otherJobsRunning = (this.workerActiveJobs.get(project.id)?.size ?? 0) > 1
      if (!otherJobsRunning) {
        await writeStudioStatusAtomic(sandboxDir, {
          ...(await readStudioStatus(sandboxDir)),
          state: 'idle',
          currentTaskType: null,
          currentTaskSummary: null,
          startedAt: null,
          lastStatus: 'error',
          lastError: msg.slice(0, 300),
          queuedDispatch: await hasPendingDispatchFile(sandboxDir),
          updatedAt: finishedErrAtIso,
        }).catch(() => {})

        await this.emitStructuredStudioStatus(project.id, {
          state: 'idle',
          taskType: null,
          summary: null,
          startedAt: null,
          lane: 'worker',
          budget: turnBudget,
        })
      } else {
        await this.emitStructuredStudioStatus(project.id, {
          state: 'running',
          lane: 'worker',
          budget: turnBudget,
        })
      }

      this.log('ERROR', 'worker_exception', {
        projectId: project.id,
        lane: 'worker',
        dispatchId,
        durationMs,
        error: msg.slice(0, 300),
      })
      this.lastWorkerError = {
        message: msg.slice(0, 500),
        at: Date.now(),
      }
      return false
    } finally {
      if (acquiredWorkerLease && typeof this.client.releaseWorkerLease === 'function') {
        await this.client.releaseWorkerLease(project.id, dispatchId).catch(() => {})
      }
      if (workerSwarmRelays.length > 0) {
        await this.detachSwarmBoardRelaysForTurn(workerSwarmRelays, turnBudget)
      }
      if (this.activeTurnBudgets.get(project.id) === turnBudget) {
        this.activeTurnBudgets.delete(project.id)
      }
      if (this.activeTurnBudgets.get(`${project.id}:worker`) === turnBudget) {
        this.activeTurnBudgets.delete(`${project.id}:worker`)
      }
      if (workerTurnTempDir) {
        await rm(workerTurnTempDir, { recursive: true, force: true }).catch(() => {})
      }
    }
  }

  private async reconcileConsumedStudioNotes(
    sandboxDir: string,
    notesBefore: string,
    projectId?: string,
  ): Promise<void> {
    if (!notesBefore) return
    if (projectId && this.getProjectActiveWorkerCount(projectId) > 0) return
    if (await hasPendingDispatchFile(sandboxDir)) return
    const notesPath = path.join(sandboxDir, STUDIO_NOTES_FILENAME)
    const notesAfter = await readStudioNotes(sandboxDir)
    if (!notesAfter) return
    if (notesAfter === notesBefore) {
      await rm(notesPath, { force: true }).catch(() => {})
      return
    }
    if (notesAfter.startsWith(notesBefore)) {
      const remaining = notesAfter.slice(notesBefore.length).trimStart()
      if (!remaining) {
        await rm(notesPath, { force: true }).catch(() => {})
      } else {
        await writeFile(notesPath, remaining, 'utf8').catch(() => {})
      }
    }
  }

  private async invokeRunnerWithTimeout(
    reqWithoutSignal: Omit<RunnerTurnRequest, 'signal'>,
    timeoutMs: number,
    hooks?: {
      onConversationId?: (conversationId: string) => void
      onStepActivity?: (activity: StreamJsonStepActivity) => void
      onActivity?: () => void
    },
    idleStallMs = 0,
  ): Promise<RunnerTurnResult> {
    const turnController = new AbortController()
    const parentSignal = this.stopController?.signal
    const combinedSignal = parentSignal
      ? AbortSignal.any([parentSignal, turnController.signal])
      : turnController.signal

    let timeoutHandle: ReturnType<typeof setTimeout> | null = null
    let idleStallHandle: ReturnType<typeof setTimeout> | null = null
    let didTimeout = false
    let didIdleStall = false
    if (timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        didTimeout = true
        turnController.abort(new Error(`Runner timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      timeoutHandle.unref()
    }

    const resetIdleStallTimer = () => {
      if (idleStallHandle) {
        clearTimeout(idleStallHandle)
        idleStallHandle = null
      }
      if (idleStallMs > 0 && !turnController.signal.aborted) {
        idleStallHandle = setTimeout(() => {
          didIdleStall = true
          turnController.abort(new Error(`Frontdesk stalled with zero output for ${idleStallMs}ms`))
        }, idleStallMs)
        idleStallHandle.unref()
      }
    }

    resetIdleStallTimer()

    const handleActivity = () => {
      resetIdleStallTimer()
      hooks?.onActivity?.()
    }

    const wrappedHooks = {
      onConversationId: (convId: string) => {
        handleActivity()
        hooks?.onConversationId?.(convId)
      },
      onStepActivity: (activity: StreamJsonStepActivity) => {
        handleActivity()
        hooks?.onStepActivity?.(activity)
      },
      onActivity: handleActivity,
    }

    const req: RunnerTurnRequest = {
      ...reqWithoutSignal,
      signal: combinedSignal,
      onActivity: handleActivity,
    }

    let result: RunnerTurnResult
    try {
      result = await this.executeRunner(req, wrappedHooks)
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle)
      if (idleStallHandle) clearTimeout(idleStallHandle)
    }

    if (didIdleStall) {
      const stallMsg = `Frontdesk stalled with zero output for ${idleStallMs}ms`
      result = {
        ...result,
        timedOut: true,
        exitCode: result.exitCode === 0 ? 124 : result.exitCode,
        errorMessage: stallMsg,
      }
    } else if (didTimeout && !result.timedOut) {
      result = {
        ...result,
        timedOut: true,
        exitCode: result.exitCode === 0 ? 124 : result.exitCode,
        errorMessage: result.errorMessage ?? `Runner timed out after ${timeoutMs}ms`,
      }
    }

    return result
  }

  private async executeRunner(
    req: RunnerTurnRequest,
    hooks?: {
      onConversationId?: (conversationId: string) => void
      onStepActivity?: (activity: StreamJsonStepActivity) => void
      onActivity?: () => void
    },
  ): Promise<RunnerTurnResult> {
    if (this.customRunnerExecutor) {
      return this.customRunnerExecutor(req)
    }
    const useWarmFrontdesk =
      this.config.runner === 'agy' &&
      req.lane === 'frontdesk' &&
      req.collaborationMode !== 'swarm' &&
      this.config.useServer !== false &&
      !this.config.once
    if (useWarmFrontdesk) {
      return this.warmFrontdeskPool.runTurn(req, hooks)
    }
    return this.spawnCliRunner(req, hooks)
  }

  private recordRetryBackoff(
    map: Map<string, { failures: number; nextRetryAt: number }>,
    projectId: string,
  ): void {
    const prev = map.get(projectId)
    const failures = (prev?.failures ?? 0) + 1
    const delayMs = Math.min(MAX_RETRY_BACKOFF_MS, this.baseRetryMs * Math.pow(2, failures - 1))
    map.set(projectId, {
      failures,
      nextRetryAt: Date.now() + delayMs,
    })
  }

  private spawnCliRunner(
    req: RunnerTurnRequest,
    hooks?: {
      onConversationId?: (conversationId: string) => void
      onStepActivity?: (activity: StreamJsonStepActivity) => void
      onActivity?: () => void
    },
  ): Promise<RunnerTurnResult> {
    const startedAt = Date.now()
    const built = buildRunnerCommand(this.config, req)
    const childKey = `${req.lane ?? 'single'}:${req.project.id}:${req.dispatch?.dispatchId ?? 'default'}`

    return new Promise<RunnerTurnResult>((resolve) => {
      const accumulator = new StreamJsonTurnAccumulator({
        onConversationId: hooks?.onConversationId,
        onStepActivity: hooks?.onStepActivity,
      })
      const stdoutDecoder = new StringDecoder('utf8')
      let stderr = ''
      let settled = false
      let timedOutOrAborted = false
      let killTimer: ReturnType<typeof setTimeout> | null = null

      const finish = (result: RunnerTurnResult) => {
        if (settled) return
        settled = true
        if (killTimer) clearTimeout(killTimer)
        req.signal.removeEventListener('abort', onAbort)
        this.activeChildren.delete(childKey)
        resolve(result)
      }

      const child = spawn(built.command, built.args, {
        cwd: built.cwd,
        env: built.env,
        shell: built.shell,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })

      this.activeChildren.set(childKey, child)

      const onAbort = () => {
        timedOutOrAborted = true
        try {
          child.kill('SIGTERM')
        } catch {
          // ignore
        }
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL')
          } catch {
            // ignore
          }
        }, 5_000)
        killTimer.unref()
      }

      if (req.signal.aborted) {
        onAbort()
      } else {
        req.signal.addEventListener('abort', onAbort, { once: true })
      }

      child.stdout?.on('data', (chunk: Buffer) => {
        hooks?.onActivity?.()
        const decoded = stdoutDecoder.write(chunk)
        if (decoded) accumulator.feed(decoded)
      })

      child.stderr?.on('data', (chunk: Buffer) => {
        hooks?.onActivity?.()
        if (stderr.length < 200_000) {
          stderr += chunk.toString('utf8')
        }
      })

      child.once('error', (err) => {
        finish({
          exitCode: 1,
          conversationId: accumulator.getConversationId() ?? req.conversationId,
          durationMs: Date.now() - startedAt,
          errorMessage: `Failed to spawn runner "${built.command}": ${err.message}`,
        })
      })

      child.once('close', (code, signal) => {
        const trailing = stdoutDecoder.end()
        if (trailing) accumulator.feed(trailing)
        const durationMs = Date.now() - startedAt
        const parsed = accumulator.finalize()
        const stderrSummary = redactSecrets(stderr.trim(), this.secretsToRedact).slice(0, 400)
        const rawSummarySource = parsed.responseText?.trim() || parsed.rawStdoutTail.trim()
        const stdoutSummary = redactSecrets(rawSummarySource, this.secretsToRedact).slice(0, 400)

        let errorMessage: string | undefined
        if (timedOutOrAborted) {
          const reasonMsg =
            req.signal.reason instanceof Error && req.signal.reason.message
              ? req.signal.reason.message
              : typeof req.signal.reason === 'string' && req.signal.reason.trim()
                ? req.signal.reason.trim()
                : undefined
          errorMessage = reasonMsg || 'Runner aborted or timed out'
        } else if (code !== 0) {
          errorMessage =
            parsed.errorText ||
            stderrSummary ||
            `Runner exited with code ${code ?? 'null'}${signal ? ` (signal ${signal})` : ''}`
        } else if (
          (parsed.status &&
            ['ERROR', 'FAILED', 'FAILURE'].includes(parsed.status.toUpperCase())) ||
          Boolean(parsed.errorText)
        ) {
          errorMessage = parsed.errorText || `Runner reported status=${parsed.status}`
        }

        finish({
          exitCode: code ?? (timedOutOrAborted ? 124 : 1),
          conversationId: parsed.conversationId ?? req.conversationId,
          durationMs,
          stdoutSummary: stdoutSummary || undefined,
          stderrSummary: stderrSummary || undefined,
          responseText: parsed.responseText,
          usage: parsed.usage,
          timedOut: timedOutOrAborted,
          errorMessage,
        })
      })
    })
  }

  private startDrainMarkerPoller(): void {
    this.stopDrainMarkerPoller()
    this.drainPollTimer = setInterval(() => {
      if (this.stopping || this.draining || this.drainCheckInFlight) return
      this.drainCheckInFlight = true
      void this.checkDrainMarkerOnce()
        .then((marker) => {
          if (marker && !this.stopping && !this.draining) {
            this.stopDrainMarkerPoller()
            void this.drain({
              reason: marker.reason ?? 'drain_marker',
              maxWaitMs: marker.maxWaitMs,
              markerPath: marker.markerPath,
            })
          }
        })
        .catch(() => {})
        .finally(() => {
          this.drainCheckInFlight = false
        })
    }, this.drainPollIntervalMs)
    this.drainPollTimer.unref?.()
  }

  private stopDrainMarkerPoller(): void {
    if (this.drainPollTimer) {
      clearInterval(this.drainPollTimer)
      this.drainPollTimer = null
    }
  }

  private async checkDrainMarkerOnce(): Promise<DrainMarker | null> {
    if (this.stopping || this.draining) return null
    return readMatchingDrainMarker(this.config.workDir, this.processPid, this.startedAtMs)
  }

  private async syncDrainingMarkerSnapshot(reason: string, maxWaitMs: number): Promise<void> {
    const activeProjectIds = this.getActiveRuns()
    const perPidPath = getDrainMarkerPath(this.config.workDir, this.processPid)
    const shouldWritePerPid =
      activeProjectIds.length > 0 ||
      (this.activeDrainMarkerPath !== null && isPerPidDrainMarkerPath(this.activeDrainMarkerPath))
    if (!shouldWritePerPid) return
    await writeDrainMarker(this.config.workDir, {
      targetPid: this.processPid,
      reason,
      maxWaitMs,
      acknowledgedAt: new Date().toISOString(),
      activeProjectIds,
    }).catch(() => {})
    if (!this.activeDrainMarkerPath) {
      this.activeDrainMarkerPath = perPidPath
    }
  }

  async drain(options?: {
    reason?: string
    maxWaitMs?: number
    markerPath?: string
  }): Promise<void> {
    if (this.stopping) {
      await this.waitForShutdownCleanup()
      return
    }
    if (this.drainPromise) {
      return this.drainPromise
    }
    this.draining = true
    this.drainPromise = this.performDrain(options)
    return this.drainPromise
  }

  private async performDrain(options?: {
    reason?: string
    maxWaitMs?: number
    markerPath?: string
  }): Promise<void> {
    const startedDrainAt = Date.now()
    const reason = options?.reason?.trim() || 'manual'
    const maxWaitMs = Math.max(0, options?.maxWaitMs ?? DEFAULT_DRAIN_MAX_WAIT_MS)
    if (options?.markerPath) {
      this.activeDrainMarkerPath = options.markerPath
    }

    this.stopDrainMarkerPoller()
    this.sseEnabled = false
    this.stopAllSseSubscriptions()
    this.frontdeskPendingRecheck.clear()
    this.storeHeartbeat?.stop()
    this.warmFrontdeskPool.closeIdleSessions(new Set(this.frontdeskActiveRuns))

    // Wake any sleeping poll loop WITHOUT aborting stopController (so in-flight runners keep running!)
    this.pollSleepController?.abort()

    // Drain barrier: wait briefly (up to 2s) for in-flight frontdeskEvaluating / workerLaunchQueue
    // critical sections to settle before capturing the authoritative activeProjectIds snapshot.
    await this.workerLaunchQueue.catch(() => {})
    const evalBarrierDeadline = Date.now() + 2_000
    while (this.frontdeskEvaluating.size > 0 && Date.now() < evalBarrierDeadline) {
      await sleep(20)
    }

    // Immediately stop lease heartbeats for any project not in activeProjectIds
    const initialActiveSet = new Set(this.getActiveRuns())
    for (const lease of this.heartbeats.list()) {
      if (!initialActiveSet.has(lease.projectId)) {
        this.heartbeats.stop(lease.projectId)
      }
    }

    const frontdeskActive = this.frontdeskActiveRuns.size
    const workerActive = this.getTotalActiveWorkerJobs()
    this.log('INFO', 'watch_draining', {
      pid: this.processPid,
      reason,
      frontdeskActive,
      workerActive,
      activeFrontdesk: frontdeskActive,
      activeWorkers: workerActive,
      maxWaitMs,
    })

    // Publish draining status & active project list immediately so peer/new Watch takes new traffic
    await this.syncDrainingMarkerSnapshot(reason, maxWaitMs)
    if (typeof this.client.sendExecutorHeartbeat === 'function') {
      await this.client
        .sendExecutorHeartbeat({
          executorId: this.executorId,
          activeRuns:
            this.mode === 'dual'
              ? this.frontdeskActiveRuns.size
              : this.frontdeskActiveRuns.size + this.getTotalActiveWorkerJobs(),
          maxConcurrent:
            this.mode === 'dual' ? this.maxConcurrentFrontdesk : this.config.maxConcurrentRuns,
          status: 'draining',
          pid: this.processPid,
          runner: this.config.runner,
          bridgeVersion: '0.1.0',
        })
        .catch(() => {})
    }

    const deadlineMs = startedDrainAt + maxWaitMs
    let timedOut = false

    while (
      !this.stopping &&
      (this.frontdeskRunPromises.size > 0 || this.workerRunPromises.size > 0)
    ) {
      const remainingMs = deadlineMs - Date.now()
      if (remainingMs <= 0) {
        timedOut = true
        break
      }
      const inFlight = [
        ...this.frontdeskRunPromises.values(),
        ...this.workerRunPromises.values(),
      ]
      await Promise.race([
        Promise.allSettled(inFlight),
        sleep(Math.min(250, remainingMs)),
      ])
      if (!this.stopping) {
        this.warmFrontdeskPool.closeIdleSessions(new Set(this.frontdeskActiveRuns))
        const stillActive = new Set(this.getActiveRuns())
        for (const lease of this.heartbeats.list()) {
          if (!stillActive.has(lease.projectId)) {
            this.heartbeats.stop(lease.projectId)
          }
        }
        if (this.frontdeskRunPromises.size > 0 || this.workerRunPromises.size > 0) {
          await this.syncDrainingMarkerSnapshot(reason, maxWaitMs)
        }
      }
    }

    // Flush any remaining dirty usage reports BEFORE clearing per-PID drain markers so a promoted
    // Green peer waits for Blue's final `.ar-pending-usage.json` write/flush without racing!
    if (!this.stopping) {
      await this.flushDirtyUsageReports().catch(() => {})
    }

    // Clear per-PID drain markers cleanly (both canonical JSON and dotfile alias; never deletes global `watch-drain.json`)
    if (this.activeDrainMarkerPath) {
      await clearDrainMarker(this.activeDrainMarkerPath)
    }
    await clearDrainMarker(getDrainMarkerPath(this.config.workDir, this.processPid))
    await clearDrainMarker(getDotDrainMarkerPath(this.config.workDir, this.processPid))

    if (this.stopping) {
      await this.waitForShutdownCleanup()
      return
    }

    if (timedOut && (this.frontdeskRunPromises.size > 0 || this.workerRunPromises.size > 0)) {
      this.log('WARN', 'watch_drain_timeout', {
        pid: this.processPid,
        reason,
        maxWaitMs,
        elapsedMs: Date.now() - startedDrainAt,
        frontdeskActive: this.frontdeskActiveRuns.size,
        workerActive: this.getTotalActiveWorkerJobs(),
      })
      await this.stop()
      return
    }

    if (this.pendingHandoffUpdates.size > 0) {
      await Promise.allSettled([...this.pendingHandoffUpdates])
    }

    const drainedMs = Date.now() - startedDrainAt
    this.log('INFO', 'watch_drained', {
      pid: this.processPid,
      reason,
      elapsedMs: drainedMs,
      drainedMs,
    })

    this.stopping = true
    await this.waitForShutdownCleanup()
  }

  async start(): Promise<void> {
    this.stopping = false
    this.draining = false
    this.standbyNotPromoted = false
    this.drainPromise = null
    this.shutdownCleanupPromise = null
    this.activeDrainMarkerPath = null
    this.startedAtMs = Date.now()
    this.stopController = new AbortController()
    this.pollSleepController = new AbortController()
    this.sseEnabled = !this.config.once && (this.config.useSse ?? true)

    await mkdir(this.config.workDir, { recursive: true })
    const staleMarkers = await cleanupStaleOwnDrainMarkers(
      this.config.workDir,
      this.processPid,
      this.startedAtMs,
    )
    for (const markerPath of staleMarkers) {
      this.log('WARN', 'watch_stale_drain_marker_removed', {
        pid: this.processPid,
        markerPath,
      })
    }

    await this.ensureAgentProfileSynced()
    await this.ensureCatalogLoaded()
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
          ? (this.effectiveFrontdeskModel ??
            (this.config.runner === 'agy' ? DEFAULT_FRONTDESK_AGY_MODEL : this.config.model ?? 'default'))
          : 'n/a',
      workerModel:
        this.mode === 'dual'
          ? (this.effectiveWorkerModel ??
            this.config.model ??
            (this.config.runner === 'agy' ? DEFAULT_WORKER_AGY_MODEL : 'default'))
          : 'n/a',
      isolationProfileId: this.effectiveIsolationProfileId ?? 'default',
      useServer: this.config.useServer ?? true,
      sse: this.sseEnabled,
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
        await this.pollOnce({ waitForRuns: true })
        if (this.storeHeartbeat) {
          await this.storeHeartbeat.sendNow('once')
        }
      } finally {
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
      this.standbyNotPromoted = true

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
      while (!this.stopping && !this.draining) {
        if (await consumePromoteGate(gatePath, this.processPid)) {
          promoted = true
          break
        }
        const remainingMs = standbyDeadline - Date.now()
        if (remainingMs <= 0) {
          break
        }
        await sleep(Math.min(100, remainingMs), this.stopController.signal)
      }

      if (this.stopping) {
        await this.waitForShutdownCleanup()
        return
      }

      if (!promoted) {
        this.log('WARN', 'watch_standby_timeout', {
          pid: this.processPid,
          standbyMs: Date.now() - standbyStartedAt,
          timeoutMs: standbyTimeoutMs,
        })
        this.stopping = true
        await this.waitForShutdownCleanup()
        return
      }

      this.standbyNotPromoted = false
      this.log('INFO', 'watch_promoted', {
        pid: this.processPid,
        standbyMs: Date.now() - standbyStartedAt,
      })
      // Immediately flip shared executor status from Blue's 'draining' back to 'online'
      // so soft-affinity protection resumes immediately even while promoted Green is idle.
      if (typeof this.client.sendExecutorHeartbeat === 'function') {
        await this.client
          .sendExecutorHeartbeat({
            executorId: this.executorId,
            activeRuns: 0,
            maxConcurrent:
              this.mode === 'dual' ? this.maxConcurrentFrontdesk : this.config.maxConcurrentRuns,
            status: 'online',
            pid: this.processPid,
            runner: this.config.runner,
            bridgeVersion: '0.1.0',
          })
          .catch(() => {})
      }
      await this.flushLogs()
    }

    this.storeHeartbeat?.start()
    this.startDrainMarkerPoller()
    if (this.sseEnabled) {
      await this.ensurePlatformReplyCursorLoaded()
      this.ensurePlatformReplySseSubscription()
    }

    while (!this.stopping && !this.draining) {
      const marker = await this.checkDrainMarkerOnce()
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
        this.lastPollError = redactSecrets(msg, this.secretsToRedact).slice(0, 500)
        this.log('ERROR', 'poll_error', { error: msg })
        this.storeHeartbeat?.notifyTransition('poll_error')
      }

      if (this.stopping || this.draining) break
      const sleepSignal = AbortSignal.any([
        this.stopController.signal,
        this.pollSleepController.signal,
      ])
      await sleep(this.config.pollIntervalMs, sleepSignal)
    }

    this.stopDrainMarkerPoller()
    if (this.drainPromise) {
      await this.drainPromise
    }
    await this.waitForShutdownCleanup()
  }

  private async waitForShutdownCleanup(): Promise<void> {
    if (this.shutdownCleanupPromise) {
      return this.shutdownCleanupPromise
    }
    this.shutdownCleanupPromise = this.performShutdownCleanup()
    return this.shutdownCleanupPromise
  }

  private async performShutdownCleanup(): Promise<void> {
    this.stopDrainMarkerPoller()
    this.storeHeartbeat?.stop()
    this.stopAllSseSubscriptions()
    this.clearAllAffinityWakeups()
    for (const relay of [...this.activeSwarmRelays.values()]) {
      await relay.stop().catch(() => {})
    }
    this.activeSwarmRelays.clear()
    await this.warmFrontdeskPool.closeAllAndWait()
    const running = [
      ...this.frontdeskRunPromises.values(),
      ...this.workerRunPromises.values(),
    ]
    if (running.length > 0) {
      await Promise.allSettled(running)
    }
    if (this.pendingHandoffUpdates.size > 0) {
      await Promise.allSettled([...this.pendingHandoffUpdates])
    }
    // Explicitly release any still-held project leases (clearing affinity silently) so peers take over in 0ms
    const leaseIdsToRelease = [...this.heldLeaseProjectIds]
    this.heldLeaseProjectIds.clear()
    for (const pid of leaseIdsToRelease) {
      this.heartbeats.stop(pid)
      if (typeof this.client.releaseProject === 'function') {
        await this.client
          .releaseProject(pid, undefined, { clearAffinity: true, silent: true })
          .catch(() => {})
      }
    }
    const peerActive =
      (this.draining || this.standbyNotPromoted) &&
      (await hasOtherLiveWatchOwner(
        this.config.workDir,
        this.processPid,
        this.isProcessAliveFn,
      ))
    if (peerActive) {
      this.log('INFO', 'watch_offline_heartbeat_skipped_peer_active', {
        pid: this.processPid,
        executorId: this.executorId,
      })
    } else if (typeof this.client.sendExecutorHeartbeat === 'function') {
      await this.client
        .sendExecutorHeartbeat({
          executorId: this.executorId,
          activeRuns: 0,
          maxConcurrent:
            this.mode === 'dual' ? this.maxConcurrentFrontdesk : this.config.maxConcurrentRuns,
          status: 'offline',
          pid: this.processPid,
          runner: this.config.runner,
          bridgeVersion: '0.1.0',
        })
        .catch(() => {})
    }
    if (this.ownsHeartbeats) {
      this.heartbeats.stopAll()
    }
    this.log('INFO', 'watch_stopped', { pid: this.processPid })
    await this.flushLogs()
  }

  async stop(): Promise<void> {
    if (this.stopping) {
      await this.waitForShutdownCleanup()
      return
    }
    this.stopping = true
    this.sseEnabled = false
    this.stopDrainMarkerPoller()
    this.storeHeartbeat?.stop()
    this.log('INFO', 'watch_stopping', {
      pid: this.processPid,
      frontdeskActive: this.frontdeskActiveRuns.size,
      workerActive: this.getTotalActiveWorkerJobs(),
      sseActive: this.sseSubscriptions.size,
    })
    this.pollSleepController?.abort()
    this.stopController?.abort()
    this.stopAllSseSubscriptions()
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
