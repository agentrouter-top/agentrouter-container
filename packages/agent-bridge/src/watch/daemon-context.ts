// Shared internal context & mutable runtime state contract for modularized `AgentWatchDaemon` subsystems.
import type { ChildProcess } from 'node:child_process'
import type {
  BridgeAgentProfileResponse,
  CliStreamProfile,
  ContainerDefinition,
  Project,
  ProjectEvent,
  StudioActiveWave,
  StudioSpecialistRuntimeStatus,
} from '@agentrouter-top/container-protocol'
import type { AgentBridgeClient } from '../client.ts'
import type { TurnEdgeBudget } from '../edge-filter.ts'
import type { HeartbeatManager } from '../heartbeat.ts'
import type { SandboxDirOptions } from '../sandbox.ts'
import type { StoreExecutorHeartbeatReporter } from '../store-heartbeat.ts'
import type { ImSenderContextTracker } from './im-context.ts'
import type { WatchLeaseManager } from './lease-manager.ts'
import type { PendingMeshInboxItem } from './mesh-inbox.ts'
import type { PendingPlatformReplyItem } from './platform-reply-inbox.ts'
import type { StreamJsonStepActivity } from './runner-command.ts'
import type { SandboxdClient } from './sandboxd-client.ts'
import type { SwarmBoardRelay } from './swarm-board-relay.ts'
import type {
  ProjectWatchState,
  StudioDispatchRequest,
  WatchConfig,
  WatchLane,
  WatchMode,
  WatchRunnerExecutor,
  WatchWorkspaceMode,
} from './types.ts'
import type { DirtyUsageReportEntry } from './usage-metering.ts'
import type { AgyWarmFrontdeskPool } from './warm-pool.ts'
import type { WorkerQuotaProbe } from './worker-quota-probe.ts'

export type WatchLogLevel = 'INFO' | 'WARN' | 'ERROR'

export type WatchLogFields = Record<string, string | number | boolean | null | undefined>

export type WatchLogFn = (level: WatchLogLevel, event: string, fields?: WatchLogFields) => void

export interface RunnerExecHooks {
  onConversationId?: (conversationId: string) => void
  onStepActivity?: (activity: StreamJsonStepActivity) => void
  onActivity?: () => void
}

export interface ProjectTeamRuntimeState {
  waveId: string | null
  phase: StudioActiveWave['phase']
  summary: string | null
  startedAt: string | null
  totalJobs: number
  completedJobs: number
  rejectedCount: number
  specialists: Map<string, StudioSpecialistRuntimeStatus>
}

export interface FrontdeskTurnParams {
  project: Project
  state: ProjectWatchState
  reason: 'new_project' | 'customer_events' | 'platform_reply' | 'mesh_event'
  newCustomerEvents: ProjectEvent[]
  targetSeq: number
  platformReplies?: PendingPlatformReplyItem[]
  meshItems?: PendingMeshInboxItem[]
}

export interface WorkerTurnParams {
  project: Project
  sandboxDir: string
  dispatch: StudioDispatchRequest
  dispatchId: string
  inflightPath: string
  requeuePath: string
}

export interface WatchDaemonMutableState {
  containerCache: ContainerDefinition | null
  catalogAttempted: boolean
  agentProfileCache: BridgeAgentProfileResponse | null
  agentProfileAttempted: boolean
  syncedRecipeSkillsId?: string | null
  effectiveIsolationProfileId: string | undefined
  effectiveFrontdeskModel: string | undefined
  effectiveWorkerModel: string | undefined
  effectiveMaxSpecialistsPerProject: number
  profileInstructionsFile: string | undefined
  profileInstructionsText: string | null
  stopController: AbortController | null
  pollSleepController: AbortController | null
  stopping: boolean
  draining: boolean
  standbyNotPromoted: boolean
  drainPromise: Promise<void> | null
  shutdownCleanupPromise: Promise<void> | null
  drainPollTimer: ReturnType<typeof setInterval> | null
  workerHeartbeatTimer: ReturnType<typeof setInterval> | null
  drainCheckInFlight: boolean
  activeDrainMarkerPath: string | null
  startedAtMs: number
  peerDrainingCache: { fetchedAt: number; projectIds: Set<string> } | null
  sseEnabled: boolean
  lastBridgeLatencyMs: number | null
  lastPollError: string | null
  lastWorkerError: { message: string; at: number } | null
  cumulativeEdgeFilteredBytesSaved: number
  lastSubagentRunsCount: number
  platformReplyCursor: number
  platformReplyCursorInitialized: boolean
  platformReplySseSubscription: {
    controller: AbortController
    promise: Promise<void>
  } | null
  platformReplyScopedMode: boolean
  projectSignalSseSubscriptions: Map<
    string,
    { controller: AbortController; promise: Promise<void> }
  >
  projectSignalCursors: Map<string, number>
  lastUsageCatchupSweepAt: number
  usageCatchupCursorIndex: number
  workerLaunchQueue: Promise<void>
}

export interface WatchDaemonContext {
  readonly config: WatchConfig
  readonly mode: WatchMode
  readonly workspaceMode: WatchWorkspaceMode
  readonly emitCoordinatorReceipts: boolean
  readonly executorId: string
  readonly client: AgentBridgeClient
  readonly heartbeats: HeartbeatManager
  readonly ownsHeartbeats: boolean
  readonly storeHeartbeat: StoreExecutorHeartbeatReporter | null
  readonly storeHeartbeatMissingEnv: string[]
  readonly customRunnerExecutor?: WatchRunnerExecutor
  readonly fetchImpl?: typeof fetch
  readonly bundleLookupFn?: (
    hostname: string,
  ) => Promise<Array<{ address: string; family: number }>>
  readonly warmFrontdeskPool: AgyWarmFrontdeskPool
  readonly quotaProbe: WorkerQuotaProbe
  readonly leaseManager: WatchLeaseManager
  readonly sandboxdClient: SandboxdClient | null
  readonly imContextTracker: ImSenderContextTracker
  readonly baseRetryMs: number
  readonly sseBaseReconnectMs: number
  readonly processPid: number
  readonly drainPollIntervalMs: number
  readonly isProcessAliveFn: (pid: number) => boolean
  readonly secretsToRedact: string[]

  // Per-project & global runtime maps/sets
  readonly frontdeskActiveRuns: Set<string>
  readonly frontdeskRunPromises: Map<string, Promise<void>>
  readonly frontdeskEvaluating: Set<string>
  readonly frontdeskPendingRecheck: Set<string>
  readonly workerActiveJobs: Map<string, Set<string>>
  readonly workerRunPromises: Map<string, Promise<void>>
  readonly activeNotesBaseline: Map<string, string>
  readonly activeWaveJobs: Map<string, Map<string, 'writers' | 'qa' | 'assemble'>>
  readonly activeWaveAnnotations: Map<string, Set<string>>
  readonly teamRuntimeStates: Map<string, ProjectTeamRuntimeState>
  readonly activeChildren: Map<string, ChildProcess>
  readonly activeTurnControllers: Map<string, Set<AbortController>>
  readonly activeSwarmRelays: Map<string, SwarmBoardRelay>
  readonly teamworkMilestoneKeys: Map<string, Set<string>>
  readonly frontdeskRetryState: Map<string, { failures: number; nextRetryAt: number }>
  readonly workerRetryState: Map<string, { failures: number; nextRetryAt: number }>
  readonly stateMutexes: Map<string, Promise<void>>
  readonly knownProjects: Map<string, Project>
  readonly dirtyUsageProjects: Map<string, DirtyUsageReportEntry[]>
  readonly pendingUsageMutexes: Map<string, Promise<void>>
  readonly usageCatchupPriorityProjects: Set<string>
  readonly usageCatchupActiveProjects: Set<string>
  readonly loadedPendingUsageProjects: Set<string>
  readonly previouslyDrainingProjects: Set<string>
  readonly activeTurnBudgets: Map<string, TurnEdgeBudget>
  readonly sseSubscriptions: Map<string, { controller: AbortController; promise: Promise<void> }>
  readonly handledLowRatingIds: Set<string>
  readonly pendingHandoffUpdates: Set<Promise<void>>
  readonly pendingSseWakeups: Set<Promise<void>>
  readonly heldLeaseProjectIds: Set<string>
  readonly affinityWakeupTimers: Map<string, ReturnType<typeof setTimeout>>

  readonly rt: WatchDaemonMutableState

  // Core daemon utilities exposed to subsystems
  readonly log: WatchLogFn
  readonly getSandboxOptions: () => SandboxDirOptions
  readonly resolveProjectSandboxDir: (projectId: string) => string
  readonly getProjectActiveWorkerCount: (projectId: string) => number
  readonly getTotalActiveWorkerJobs: () => number
  readonly addActiveWorkerJob: (projectId: string, dispatchId: string) => void
  readonly removeActiveWorkerJob: (projectId: string, dispatchId: string) => void
  readonly getActiveRuns: () => string[]
  readonly getEffectiveCliStreamProfile: () => CliStreamProfile
  readonly getClientTrafficStats: () => { bytesIn: number; bytesOut: number }
  readonly resolveProjectTurnBudget: (projectId: string, laneKey?: string) => TurnEdgeBudget
  readonly getMaxConcurrentFrontdesk: () => number
  readonly getMaxConcurrentWorkers: () => number
  readonly getMaxConcurrentSpecialistsPerProject: () => number
  readonly scheduleDeferredSseWakeup: (projectId: string) => void
  readonly enqueueHandoffSummaryUpdate: (fn: () => Promise<void>) => void
  readonly scheduleAffinityWakeup: (projectId: string, delayMs: number) => void
  readonly clearAffinityWakeup: (projectId: string) => void
  readonly clearAllAffinityWakeups: () => void
  readonly triggerSseWakeup: (projectId: string) => Promise<void>
  readonly abortProjectRuns: (projectId: string, reason: string) => void
  readonly sendWorkerHeartbeatNow: (statusOverride?: 'online' | 'draining' | 'cooldown' | 'offline') => Promise<void>
  readonly reportUpstreamRateLimit429: (retryAfterMs?: number, source?: string) => Promise<void>
}
