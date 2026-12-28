// Shared types, interfaces, and runtime constants for the Swarm Board Relay
// and Live Turn Activity Relay sub-modules.
import type {
  CliStreamProfile,
  PostAgentEventInput,
  SpecialistRoleProfile,
  UpdateStudioStatusRequest,
} from '@agentrouter-top/container-protocol'
import type { SubagentTreeSnapshot, TurnEdgeBudget } from '../../edge-filter.ts'
import type { TurnTraceWirePayload } from '../turn-trace-compactor.ts'
import type {
  CliActionCategory,
  CliActionEvent,
  CliActionStatus,
  CliThoughtEvent,
  CollaborationMode,
  ProcessEventKind,
  ProcessLifecycleEvent,
  SwarmBoardLivePayload,
  WorkerActivityEvent,
} from '../types.ts'

export type SwarmBoardPostTag =
  | 'handoff'
  | 'challenge'
  | 'fix'
  | 'verified'
  | 'done'
  | 'update'

export type SwarmRosterMemberState = 'working' | 'waiting' | 'done' | 'stopped' | 'error'

export interface SwarmRosterMember {
  name: string
  label: string
  state: SwarmRosterMemberState
  role: string
  model?: string | null
  lastPostAt?: string
}

export interface SwarmThreadProgress {
  id: string
  title: string
  progress: number
  completedTasks?: number
  totalTasks?: number
}

export interface SwarmBoardPost {
  seq: number
  fromAgent: string
  fromLabel: string
  toAgents: string[]
  toLabels: string[]
  tag: SwarmBoardPostTag
  summary: string
  timestamp: string
  rosterSnapshot: SwarmRosterMember[]
  threadsSnapshot: SwarmThreadProgress[]
}

export interface SwarmBoardSnapshot {
  swarmId: string
  goalTitle: string
  goalLine?: string
  mode: CollaborationMode
  activeCount: number
  totalCount: number
  rosterSnapshot: SwarmRosterMember[]
  threadsSnapshot: SwarmThreadProgress[]
  latestPostSeq: number
  postCount?: number
  completedFolded?: string[]
  livePayload?: SwarmBoardLivePayload
  updatedAt: string
}

export interface ToolActivityStep {
  stepKey: string
  label: string
  status: 'running' | 'done' | 'warn'
  startedAt: string
  completedAt?: string
  durationMs?: number
  lastActivityAt: string
  staleWarning?: boolean
  elapsedMs?: number
}

export type SwarmBoardRelayEvent =
  | {
      kind: 'swarm_board_post'
      projectId: string
      swarmId: string
      collaborationMode: CollaborationMode
      post: SwarmBoardPost
    }
  | {
      kind: 'swarm_board_snapshot'
      projectId: string
      swarmId: string
      collaborationMode: CollaborationMode
      snapshot: SwarmBoardSnapshot
    }
  | {
      kind: 'tool_activity'
      projectId: string
      turnId: string
      collaborationMode: CollaborationMode
      step: ToolActivityStep
      stepsCount: number
      lastActivityAt: string
      staleWarning: boolean
      elapsedMs: number
    }
  | {
      kind: 'process_event'
      projectId: string
      event: ProcessLifecycleEvent
    }
  | {
      kind: 'turn_trace'
      projectId: string
      turnId: string
      payload: TurnTraceWirePayload
    }
  | WorkerActivityEvent
  | CliThoughtEvent
  | CliActionEvent

export interface SwarmBoardTeamEventSink {
  postTeamEvent?: (projectId: string, event: SwarmBoardRelayEvent) => Promise<unknown> | unknown
  postEvent?: (projectId: string, input: PostAgentEventInput) => Promise<unknown>
  updateStudioStatus?: (projectId: string, input: UpdateStudioStatusRequest) => Promise<unknown>
}

export type SwarmRelayLogger = (
  level: 'INFO' | 'WARN' | 'ERROR',
  event: string,
  fields?: Record<string, string | number | boolean | null | undefined>,
) => void

export interface SwarmBoardRelayOptions {
  projectId: string
  conversationId: string
  client: SwarmBoardTeamEventSink
  appDataDir?: string
  env?: Record<string, string | undefined>
  cliStreamProfile?: CliStreamProfile | null
  turnBudget?: TurnEdgeBudget
  secrets?: readonly string[]
  specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[]
  knownFileNames?: ReadonlyMap<string, string>
  turnKey?: string
  coordinatorModel?: string | null
  collaborationMode?: CollaborationMode
  pollIntervalMs?: number
  minEmitIntervalMs?: number
  maxPostsPerPoll?: number
  maxSummaryChars?: number
  emitProtocolEvents?: boolean
  now?: () => number
  onLog?: SwarmRelayLogger
}

export interface SwarmBoardRelayPollResult {
  foundSwarmDir: boolean
  newPostsParsed: number
  postsEmitted: number
  snapshotEmitted: boolean
  lastSeq: number
  byteOffset: number
}

export interface SwarmBoardRelayStats {
  byteOffset: number
  lastSeq: number
  postsEmitted: number
  snapshotsEmitted: number
  postsSuppressed: number
  bytesSaved: number
  running: boolean
}

export interface EmitTeamworkSubagentMilestonesOptions {
  projectId: string
  snapshot: SubagentTreeSnapshot
  client: SwarmBoardTeamEventSink
  cliStreamProfile?: CliStreamProfile | null
  turnBudget?: TurnEdgeBudget
  secrets?: readonly string[]
  specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[]
  emittedKeys?: Set<string>
  maxMilestones?: number
}

export interface LiveTurnActivityRelayOptions {
  projectId: string
  turnId: string
  turnKey?: string
  client: SwarmBoardTeamEventSink
  agentRole?: string
  agentLabel?: string
  model?: string | null
  lane?: 'frontdesk' | 'worker'
  collaborationMode?: CollaborationMode
  cliStreamProfile?: CliStreamProfile | null
  turnBudget?: TurnEdgeBudget
  secrets?: readonly string[]
  specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[]
  knownFileNames?: ReadonlyMap<string, string>
  appDataDir?: string
  env?: Record<string, string | undefined>
  conversationId?: string | null
  resumeTranscriptFromEnd?: boolean
  traceEmitMode?: 'folded' | 'legacy'
  traceThrottleMs?: number
  livenessCheckIntervalMs?: number
  staleWarnThresholdMs?: number
  transcriptPollIntervalMs?: number
  thoughtThrottleMs?: number
  thoughtCadenceMs?: number
  emitProtocolEvents?: boolean
  emitWakeupAsProjectEvent?: boolean
  skipWakeupEmit?: boolean
  now?: () => number
  onLog?: SwarmRelayLogger
}

// Internal raw JSON shapes written by the Antigravity native swarm runtime
export interface RawSwarmJson {
  swarm_id?: string
  created_at?: string
}

export interface RawPlanThread {
  id?: string
  title?: string
  goal?: string
  tasks?: unknown[]
  progress?: number
}

export interface RawPlanJson {
  goal?: { title?: string; line?: string }
  tasks?: Record<string, string>
  threads?: RawPlanThread[]
}

export interface RawMemberEntry {
  role?: string
  phase?: string
  desired_state?: string
  wake_mode?: string
  killed?: boolean
  model?: string
  model_id?: string
  model_display_name?: string
  modelDisplayName?: string
  last_post_time?: string
  updated_at?: string
  started_at?: string
}

export interface RawMembersJson {
  title?: string
  members?: Record<string, RawMemberEntry>
}

export interface RawBoardEntry {
  seq?: number
  agent?: string
  text?: string
  time?: string
  kind?: string
}

// Internal tracking structures for LiveTurnActivityRelay
export interface TrackedToolStep {
  stepKey: string
  label: string
  startedAtMs: number
  done: boolean
}

export interface TrackedCliAction {
  actionId: string
  toolName: string
  category: CliActionCategory
  processKind?: ProcessEventKind
  args?: Record<string, unknown>
  count?: number
  silent?: boolean
  verb: string
  target: string
  summary?: string
  detail?: string
  stepIndex?: number
  startedAtMs: number
  status: CliActionStatus
  done: boolean
}

export interface ActiveCliThought {
  thoughtId: string
  stepIndex?: number
  rawBuffer: string
  startedAtMs: number
  lastEmitAtMs: number
  lastSummary: string
  lastExcerpt: string
  pulseCount: number
  dirty: boolean
  emittedOnce: boolean
  done: boolean
}

export interface ChildTranscriptCursor {
  conversationId: string
  byteOffset: number
  partial: string
  done: boolean
}

// Shared runtime defaults & safety bounds
export const DEFAULT_POLL_INTERVAL_MS = 2_000
export const DEFAULT_MIN_EMIT_INTERVAL_MS = 1_200
export const DEFAULT_MAX_POSTS_PER_POLL = 8
export const DEFAULT_MAX_SUMMARY_CHARS = 240
export const MAX_BOARD_READ_CHUNK_BYTES = 256 * 1024
export const MAX_ROSTER_MEMBERS = 16
export const MAX_THREADS = 8
export const RETRYABLE_FS_CODES = new Set(['EBUSY', 'EPERM', 'EACCES'])
export const FS_RETRY_DELAYS_MS = [0, 30, 80] as const

export const DEFAULT_LIVENESS_INTERVAL_MS = 5_000
export const DEFAULT_STALE_WARN_THRESHOLD_MS = 20_000
export const DEFAULT_TRANSCRIPT_POLL_INTERVAL_MS = 1_500
export const DEFAULT_THOUGHT_THROTTLE_MS = 2_500
export const DEFAULT_TRACE_THROTTLE_MS = 1_500
export const MAX_THOUGHT_PULSES_PER_PHASE = 32
export const MAX_TOOL_STEPS_PER_TURN = 24
export const MAX_FOLDED_TOOL_STEPS_PER_TURN = 256
export const MAX_RAW_THOUGHT_BUFFER_CHARS = 16_384
export const MAX_LIVE_CHILD_TRANSCRIPTS = 8
export const MAX_CHILD_TRANSCRIPT_CHUNK_BYTES = 64 * 1024
