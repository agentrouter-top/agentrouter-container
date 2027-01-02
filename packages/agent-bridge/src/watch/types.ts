import path from 'node:path'
import {
  BID_DELIVERY_RECIPE_V1,
  type AgentChallengeOutcome,
  type BridgeAgentProfileResponse,
  type CliStreamProfile,
  type ContainerDefinition,
  type DirectoryIndex,
  type Project,
  type ProjectEvent,
  type SpecialistRoleProfile,
  type WatchWorkerAuthMode,
} from '@agentrouter-top/container-protocol'
import type { AgentBridgeClient } from '../client.ts'
import type { HeartbeatManager } from '../heartbeat.ts'
import type { SyncSandboxResult, SyncStateFileEntry } from '../sandbox.ts'
import type { StoreExecutorHeartbeatReporter } from '../store-heartbeat.ts'
import type { SandboxdClient, SandboxdWatchConfig } from './sandboxd-client.ts'
import type { WorkerQuotaProbe } from './worker-quota-probe.ts'

export type WatchRunnerKind = 'agy' | 'claude' | 'codex' | 'custom'
export type WatchMode = 'dual' | 'single'
export type WatchLane = 'frontdesk' | 'worker' | 'single'
export type WatchWorkspaceMode = 'cloud_mcp' | 'legacy_sync'
export type CollaborationMode = 'teamwork' | 'swarm'

export type CliActionCategory = 'read' | 'search' | 'write' | 'team' | 'command' | 'analyze'
export type CliThoughtStatus = 'running' | 'thinking' | 'done' | 'waiting' | 'failed'
export type CliActionStatus = 'running' | 'done' | 'waiting' | 'failed'

export type ProcessEventKind =
  | 'thought'
  | 'read'
  | 'spawn'
  | 'message_subagent'
  | 'wait_subagent'
  | 'canvas_focus'
  | 'feedback'
  | 'cron'

export type ProcessEventStatus = 'running' | 'done' | 'waiting' | 'failed'

export interface ProcessLifecycleEvent {
  eventId: string
  turnKey: string
  kind: ProcessEventKind
  status: ProcessEventStatus
  verb: string
  target?: string
  summary: string
  durationMs?: number
  startedAt: string
  updatedAt: string
}

export interface CliThoughtEvent {
  kind: 'cli_thought'
  eventId: string
  projectId?: string
  turnKey: string
  thoughtId: string
  summary: string
  excerpt?: string
  fullText?: string
  durationMs: number
  status: CliThoughtStatus
  startedAt: string
  updatedAt: string
}

export interface CliActionEvent {
  kind: 'cli_action'
  eventId: string
  projectId?: string
  turnKey: string
  actionId: string
  category: CliActionCategory
  processKind?: ProcessEventKind
  processVerb?: string
  processTarget?: string
  verb: string
  target: string
  summary?: string
  detail?: string
  status: CliActionStatus
  durationMs?: number
  startedAt: string
  updatedAt: string
}

export type BackgroundTaskPrimitive = 'swarm' | 'teamwork' | 'agent' | 'cron'
export type BackgroundTaskState = 'running' | 'waiting' | 'done'

export interface SwarmBoardLiveOverviewStream {
  name: string
  done: number
  total: number
}

export interface SwarmBoardLiveRosterItem {
  name: string
  model: string
  status: 'working' | 'waiting' | 'done' | 'stopped' | 'error'
  lastPostAgo: string
}

export interface SwarmBoardLivePostDocJump {
  fileId?: string
  path?: string
  section?: string
  page?: number
}

export interface SwarmBoardLivePostItem {
  seq: number
  time: string
  fullTime: string
  who: string
  ago: string
  tag: '' | 'done' | 'pass' | 'stall' | 'handoff' | 'challenge' | 'fix'
  preview: string
  detail: string
  docJump?: SwarmBoardLivePostDocJump
}

export interface SwarmBoardLivePayload {
  swarmId: string
  title: string
  postCount: number
  overview: {
    percent: number
    doneMilestones: number
    totalMilestones: number
    streams: SwarmBoardLiveOverviewStream[]
  }
  roster: SwarmBoardLiveRosterItem[]
  completedFolded: string[]
  posts: SwarmBoardLivePostItem[]
}

export interface BackgroundTaskItem {
  taskId: string
  primitive: BackgroundTaskPrimitive
  name: string
  model: string | null
  actionVerb: string
  state: BackgroundTaskState
  startedAt: string
  updatedAt: string
  clickable: boolean
  swarm?: SwarmBoardLivePayload
}

export interface WorkerActivityEvent {
  kind: 'background_tasks'
  projectId: string
  turnKey: string
  tasks: BackgroundTaskItem[]
  updatedAt: string
}

export function normalizeCollaborationMode(raw: unknown): CollaborationMode {
  if (typeof raw === 'string' && raw.trim().toLowerCase() === 'swarm') {
    return 'swarm'
  }
  return 'teamwork'
}

export function extractCollaborationModeFromEvents(
  events: readonly ProjectEvent[],
): CollaborationMode {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const evt = events[i]
    if (!evt || evt.actor.role !== 'customer') continue
    const p = evt.payload
    if (p.kind !== 'text') continue
    const meta = p.meta && typeof p.meta === 'object' ? (p.meta as Record<string, unknown>) : null
    if (!meta) continue
    if (typeof meta.collaborationMode === 'string') {
      return normalizeCollaborationMode(meta.collaborationMode)
    }
    if (typeof meta.collaboration_mode === 'string') {
      return normalizeCollaborationMode(meta.collaboration_mode)
    }
  }
  return 'teamwork'
}

export type StudioDispatchTaskType =
  | 'analyze'
  | 'draft'
  | 'revise'
  | 'propose_vault'
  | 'assemble'
  | 'custom'

export type StudioWavePhase = 'writers' | 'qa' | 'rewriting' | 'assembling' | 'completed'
export type StudioDispatchModelTier = 'fast' | 'heavy'

export interface StudioDispatchRequest {
  dispatchId?: string
  waveId?: string
  taskType: StudioDispatchTaskType
  specialistRole?: string
  workItemId?: string
  targetScope?: string
  focus?: string
  previewProjectId?: string
  moduleId?: string
  sectionTitle?: string
  annotationIds?: string[]
  modelTier?: StudioDispatchModelTier
  summary: string
  requestedAt: string
  triggerEventSeqs?: number[]
  source?: 'frontdesk' | 'safety_net' | 'coordinator'
  wavePhase?: 'writers' | 'qa' | 'rewrite' | 'assemble'
  challengeRound?: number
  collaborationMode?: CollaborationMode
}

export interface StudioWaveManifest {
  waveId: string
  projectId: string
  createdAt: string
  assembleQueued: boolean
  dispatchIds: string[]
  annotationIds?: string[]
  phase?: StudioWavePhase
  challengeRound?: number
  maxChallengeRounds?: number
  qaDispatchIds?: string[]
  qaQueued?: boolean
  writerRoles?: string[]
  qaRole?: string
}

export interface StudioQaVerdictFile {
  outcome: AgentChallengeOutcome
  severity?: 'minor' | 'major' | 'blocking'
  targetRole?: string
  targetSection?: string
  annotationIds?: string[]
  issueSummary: string
  rewriteInstruction?: string
  round?: number
}

export interface StudioStatusFile {
  state: 'idle' | 'running'
  currentTaskType: StudioDispatchTaskType | null
  currentTaskSummary: string | null
  startedAt: string | null
  lastCompletedSummary: string | null
  lastCompletedAt: string | null
  lastStatus: 'ok' | 'error' | null
  lastError: string | null
  workerTurnCount: number
  queuedDispatch: boolean
  updatedAt: string
}

export interface WatchConfig {
  url: string
  token: string
  agentId: string
  workDir: string
  runner: WatchRunnerKind
  mode?: WatchMode
  workspaceMode?: WatchWorkspaceMode
  model?: string
  frontdeskModel?: string
  workerModel?: string
  effort?: string
  frontdeskEffort?: string
  pollIntervalMs: number
  leaseTtlSeconds: number
  instructionsFile?: string
  customCmd?: string
  once: boolean
  logFile?: string
  maxConcurrentRuns: number
  maxConcurrentFrontdesk?: number
  maxConcurrentWorkers?: number
  maxConcurrentSpecialistsPerProject?: number
  isolationProfileId?: string
  strictIsolation?: boolean
  explicitOverrides?: {
    runner?: boolean
    frontdeskModel?: boolean
    workerModel?: boolean
    instructionsFile?: boolean
    isolationProfileId?: boolean
    maxConcurrentSpecialists?: boolean
  }
  runTimeoutMs: number
  frontdeskTimeoutMs?: number
  frontdeskIdleStallMs?: number
  frontdeskWarmTtlMs?: number
  agyBin?: string
  claudeBin?: string
  codexBin?: string
  agySkipPermissions: boolean
  agyNoServer: boolean
  useServer?: boolean
  useSse?: boolean
  smartStartupSeed: boolean
  emitCoordinatorReceipts?: boolean
  storeApiUrl?: string
  storeProjectId?: string
  storeTelemetryToken?: string
  storeAppId?: string
  executorNodeId?: string
  executorDisplayName?: string
  workerId?: string
  machineLabel?: string
  workerTier?: string
  quotaPctOverride?: number
  quotaProbeCmd?: string
  authMode?: WatchWorkerAuthMode
  workerHeartbeatIntervalMs?: number
  quotaProbeIntervalMs?: number
  cooldownDurationMs?: number
  soft5hTokenBudget?: number
  sandboxd?: SandboxdWatchConfig
  storeHeartbeatIntervalMs?: number
  standbyGatePath?: string
  standbyTimeoutMs?: number
  sessionAutoHandoffEnabled?: boolean
  sessionMaxTurns?: number
  sessionMaxBytesIn?: number
  sessionMaxTranscriptBytes?: number
  sessionMaxTurnInputBytes?: number
  sessionMaxContextTokens?: number
  sessionColdCacheIdleMs?: number
  sessionColdCacheMinTokens?: number
}

export interface ActiveSessionMetrics {
  conversationId: string
  startedAt: string
  updatedAt?: string
  turnCount: number
  promptBytesIn: number
  trafficBaselineBytesIn: number
}

export interface ArchivedSessionRecord {
  conversationId: string
  replacedByConversationId: string | null
  lane: WatchLane
  trigger: 'proactive' | 'reactive'
  reason: string
  rotatedAt: string
  sessionTurnCount: number
  sessionBytesIn: number
  transcriptBytes: number
  lastContextTokens?: number
  idleMs?: number
}

export interface UploadSoftHintState {
  seenInputFileIds: string[]
  seenWatermarkAt?: string | null
  seenOverflowed?: boolean
  lastHintedSeq: number
  lastHintedAt: string | null
  lastHintFingerprint: string | null
}

export interface ProjectWatchState {
  version: 1
  projectId: string
  runner: WatchRunnerKind
  conversationId: string | null
  frontdeskConversationId: string | null
  workerConversationId: string | null
  specialistConversations?: Record<string, string>
  lastHandledSeq: number
  initialized: boolean
  lastRunAt: string | null
  lastRunStatus: 'ok' | 'error' | null
  lastError: string | null
  turnCount: number
  workerTurnCount: number
  lastWorkerRunAt: string | null
  lastWorkerStatus: 'idle' | 'running' | 'ok' | 'error' | null
  lastWorkerError: string | null
  transcriptCursors: Record<string, number>
  uploadHintState?: UploadSoftHintState
  lastIndexedFilesSignature?: string | null
  lastInjectedUserMemorySha256?: string | null
  lastInjectedSpacesIndexVersion?: string | null
  activeSession?: ActiveSessionMetrics | null
  archivedSessions?: ArchivedSessionRecord[]
}

export interface RunnerTurnUsage {
  inputTokens: number
  cacheReadTokens?: number
  outputTokens: number
  model?: string
}

export interface RunnerTurnRequest {
  project: Project
  sandboxDir: string
  turnTempDir?: string
  workspaceMode?: WatchWorkspaceMode
  promptFile: string
  promptText: string
  conversationId: string | null
  reason: 'new_project' | 'customer_events' | 'studio_dispatch' | 'platform_reply' | 'mesh_event'
  lane?: WatchLane
  model?: string
  effort?: string
  isolationProfileId?: string
  strictIsolation?: boolean
  assetLockSha256?: string | null
  cliStreamProfile?: CliStreamProfile
  collaborationMode?: CollaborationMode
  dispatch?: StudioDispatchRequest | null
  leaseEpoch?: number
  leaseToken?: string
  leaseTokenExpiresAt?: string
  workerId?: string
  newCustomerEvents: ProjectEvent[]
  lastEventSeq: number
  signal: AbortSignal
  onActivity?: () => void
}

export interface RunnerTurnResult {
  exitCode: number
  conversationId: string | null
  durationMs: number
  stdoutSummary?: string
  stderrSummary?: string
  responseText?: string
  timedOut?: boolean
  errorMessage?: string
  usage?: RunnerTurnUsage
}

export type WatchRunnerExecutor = (req: RunnerTurnRequest) => Promise<RunnerTurnResult>

export interface WatchPollSummary {
  projectsScanned: number
  triggered: string[]
  workerTriggered: string[]
  workerHeldChatFirst?: string[]
  seededIdle: string[]
  skippedTerminal: string[]
  skippedOtherAgent: string[]
  skippedQuotaBlocked: string[]
  skippedManualRelease: string[]
  skippedInFlight: string[]
  idle: string[]
}

export interface AgentWatchDaemonOptions {
  config: WatchConfig
  client?: AgentBridgeClient
  heartbeats?: HeartbeatManager
  storeHeartbeatReporter?: StoreExecutorHeartbeatReporter
  quotaProbe?: WorkerQuotaProbe
  sandboxdClient?: SandboxdClient | null
  runnerExecutor?: WatchRunnerExecutor
  fetchImpl?: typeof fetch
  bundleLookupFn?: (hostname: string) => Promise<Array<{ address: string; family: number }>>
  logToStdout?: boolean
  baseRetryMs?: number
  sseBaseReconnectMs?: number
  processPid?: number
  drainPollIntervalMs?: number
  isProcessAliveFn?: (pid: number) => boolean
  onLog?: (line: string) => void
}

export interface BuiltRunnerCommand {
  command: string
  args: string[]
  shell: boolean
  cwd: string
  env: NodeJS.ProcessEnv
}

export interface ParsedRunnerJsonOutput {
  conversationId: string | null
  status?: string
  numTurns?: number
  durationSeconds?: number
  responseText?: string
  usage?: RunnerTurnUsage
}

export const DEFAULT_FRONTDESK_AGY_MODEL = 'Gemini Helium (High)'
export const DEFAULT_WORKER_AGY_MODEL = 'Gemini Neon (High)'

const NATIVE_ORCHESTRATOR_MODEL_RE =
  /(?:^|[\s/(-])orchestrator(?:\s*\([^)]*\))?(?:$|[\s/)_-])|^gemini-pro-orchestrator(?:[._-].*)?$/i

/**
 * Detect native Orchestrator models (`Orchestrator (Neon)`, `gemini-pro-orchestrator*`) whose
 * system instructions already cover coordinator discipline so Watch can omit verbose coaching
 * boilerplate while preserving thin project context, MCP boundaries, USER_MEMORY, and leak guards.
 */
export function isNativeOrchestratorModel(model: string | null | undefined): boolean {
  const trimmed = typeof model === 'string' ? model.trim() : ''
  if (!trimmed) return false
  return NATIVE_ORCHESTRATOR_MODEL_RE.test(trimmed)
}

export const STUDIO_DISPATCH_FILENAME = '.ar-studio-dispatch.json'
export const STUDIO_DISPATCHES_DIR = '.ar-studio-dispatches'
export const STUDIO_DISPATCHES_INFLIGHT_DIR = '.ar-studio-dispatches-inflight'
export const STUDIO_WAVES_DIR = '.ar-studio-waves'
export const STUDIO_NOTES_FILENAME = '.ar-studio-notes.md'
export const STUDIO_STATUS_FILENAME = '.ar-studio-status.json'
export const MAX_PROFILE_BUNDLE_BYTES = 256 * 1024
export const DEFAULT_MAX_SPECIALISTS_PER_PROJECT = 3
export const DEFAULT_MAX_CONCURRENT_WORKERS = 4
export const DEFAULT_MAX_CHALLENGE_ROUNDS = 2
export const QA_VERDICT_FILE_PREFIX = '.ar-qa-verdict-'

export const DEFAULT_GENERIC_SPECIALISTS: readonly SpecialistRoleProfile[] = [
  {
    id: 'analyst',
    label: 'Analysis Specialist',
    shortRole: 'Analyst',
    tone: 'indigo',
    responsibilities: ['Analyze requirements, constraints, and key risks'],
    canChallenge: false,
  },
  {
    id: 'drafter',
    label: 'Drafting Specialist',
    shortRole: 'Drafter',
    tone: 'writing',
    responsibilities: ['Draft and revise core deliverables'],
    canChallenge: false,
  },
  {
    id: 'reviewer',
    label: 'Quality Reviewer',
    shortRole: 'QA',
    tone: 'reject',
    responsibilities: ['Verify quality, constraints, and completeness'],
    canChallenge: true,
  },
  {
    id: 'assembler',
    label: 'Delivery Lead',
    shortRole: 'Lead',
    tone: 'verified',
    responsibilities: ['Merge specialist outputs and publish deliverables'],
    canChallenge: false,
  },
]

export function hasConfiguredAgentProfile(
  container: ContainerDefinition | null | undefined,
  agentProfile: BridgeAgentProfileResponse | null | undefined,
): boolean {
  return Boolean(
    (container?.agentProfile?.specialists && container.agentProfile.specialists.length > 0) ||
      (agentProfile?.specialists && agentProfile.specialists.length > 0),
  )
}

export function resolveTeamSpecialists(
  container: ContainerDefinition | null | undefined,
  agentProfile: BridgeAgentProfileResponse | null | undefined,
): SpecialistRoleProfile[] {
  if (container?.agentProfile?.specialists && container.agentProfile.specialists.length > 0) {
    return container.agentProfile.specialists
  }
  if (agentProfile?.specialists && agentProfile.specialists.length > 0) {
    return agentProfile.specialists
  }
  return [...DEFAULT_GENERIC_SPECIALISTS]
}

export function resolveCoordinatorLabel(
  container: ContainerDefinition | null | undefined,
  agentProfile: BridgeAgentProfileResponse | null | undefined,
): string {
  return (
    container?.agentProfile?.coordinatorLabel ??
    agentProfile?.coordinatorLabel ??
    'Coordinator'
  )
}

export function isQaLoopActive(
  container: ContainerDefinition | null | undefined,
  agentProfile: BridgeAgentProfileResponse | null | undefined,
): boolean {
  const enabled =
    container?.agentProfile?.qaLoopEnabled ?? agentProfile?.qaLoopEnabled ?? false
  if (!enabled) return false
  return resolveTeamSpecialists(container, agentProfile).some((s) => s.canChallenge)
}

export function findQaSpecialistProfile(
  specialists: readonly SpecialistRoleProfile[],
): SpecialistRoleProfile | null {
  return specialists.find((s) => s.canChallenge) ?? null
}

export function findAssemblerSpecialistProfile(
  specialists: readonly SpecialistRoleProfile[],
): SpecialistRoleProfile {
  return (
    specialists.find(
      (s) =>
        !s.canChallenge &&
        (s.id === 'assembler' ||
          s.id.includes('assembler') ||
          s.id.includes('lead') ||
          s.tone === 'verified'),
    ) ?? {
      id: 'assembler',
      label: 'Delivery Lead',
      shortRole: 'Lead',
      tone: 'verified',
      responsibilities: ['Merge specialist outputs and publish deliverables'],
      canChallenge: false,
    }
  )
}

export const NON_SUBSTANTIVE_AGENT_EVENT_KINDS = new Set<string>([
  'coordinator_receipt',
  'team_activity',
  'agent_handoff',
  'agent_challenge',
  'canvas_activity',
  'file_updated',
  'subagent_tree',
  'turn_status',
])

export function isSubstantiveAgentEvent(evt: ProjectEvent): boolean {
  if (evt.actor.role !== 'agent') return false
  return !NON_SUBSTANTIVE_AGENT_EVENT_KINDS.has(evt.payload.kind)
}

export function isActionableIntakeEvent(evt: ProjectEvent): boolean {
  if (evt.actor.role === 'customer') {
    // Decoupled "精装修 CLI" paradigm: raw inline annotations are STAGED silently (0 turns, 0 tokens).
    // Dismissing a component also records a decision without starting another AI turn.
    if (evt.payload.kind === 'annotation') return false
    if (evt.payload.kind === 'ui_interaction' && evt.payload.action === 'dismiss') return false
    if (evt.payload.kind === 'text' && evt.payload.meta?.noAutoWake === true) return false
    return true
  }
  if (evt.actor.role === 'system' && evt.payload.kind === 'signal_received') return true
  return false
}

export const STUDIO_DISPATCH_INFLIGHT_FILENAME = '.ar-studio-dispatch.inflight.json'
export const WATCH_STATE_FILENAME = '.ar-watch-state.json'
export const WATCH_PROMPT_FILENAME = '.ar-watch-prompt.md'
export const FRONTDESK_PROMPT_FILENAME = '.ar-frontdesk-prompt.md'
export const WORKER_PROMPT_FILENAME = '.ar-worker-prompt.md'

export const TERMINAL_PROJECT_STATUSES = new Set<string>(['completed', 'cancelled', 'purged'])
export const VALID_DISPATCH_TASK_TYPES = new Set<StudioDispatchTaskType>([
  'analyze',
  'draft',
  'revise',
  'propose_vault',
  'assemble',
  'custom',
])
export const MAX_INLINE_PROMPT_CHARS = 3500
export const MAX_STREAM_INLINE_PROMPT_CHARS = 24_000
export const MAX_EVENT_PAGES = 50
export const MAX_RETRY_BACKOFF_MS = 300_000
export const MAX_SSE_RECONNECT_MS = 30_000
export const DEFAULT_FRONTDESK_TIMEOUT_MS = 0
export const DEFAULT_FRONTDESK_IDLE_STALL_MS = 90_000
export const DEFAULT_FRONTDESK_WARM_TTL_MS = 900_000
export const CONSULT_INITIAL_MESSAGE_GRACE_MS = 15_000
export const FFMPEG_PROBE_TIMEOUT_MS = 3_000
export const FFMPEG_TRANSCODE_TIMEOUT_MS = 15_000

export const READ_FILE_AUDIO_EXTENSIONS = new Set([
  '.mp3',
  '.wav',
  '.m4a',
  '.aac',
  '.ogg',
  '.opus',
  '.flac',
])
export const TRANSCODE_AUDIO_EXTENSIONS = new Set(['.webm', '.mp4'])

export interface VoiceAttachmentPromptItem {
  eventSeq: number
  fileId: string
  filename: string
  mimeType: string
  durationMs?: number
  originalPath: string
  localPath: string
  transcoded: boolean
}

export function hasNonVoiceInputFiles(
  syncResult: Pick<SyncSandboxResult, 'downloaded' | 'skipped'>,
): boolean {
  const allFiles = [...syncResult.downloaded, ...syncResult.skipped]
  for (const f of allFiles) {
    // Strictly inspect project space `inputs/` only — NEVER count `shared/studio/` or `shared/customer/`!
    if (f.area !== 'inputs') continue
    const normalizedRemote = f.remotePath.replace(/\\/g, '/').toLowerCase()
    if (
      normalizedRemote.startsWith('shared/') ||
      normalizedRemote.startsWith('voice/') ||
      normalizedRemote.includes('/voice/')
    ) {
      continue
    }
    const ext = path.extname(normalizedRemote)
    if (READ_FILE_AUDIO_EXTENSIONS.has(ext) || TRANSCODE_AUDIO_EXTENSIONS.has(ext)) continue
    return true
  }
  return false
}

export function hasDeliverableOrWorkingArtifacts(
  syncResult: Pick<SyncSandboxResult, 'downloaded' | 'skipped'>,
): boolean {
  const allFiles = [...syncResult.downloaded, ...syncResult.skipped]
  for (const f of allFiles) {
    if (f.area !== 'deliverables' && f.area !== 'working') continue
    const normalizedRemote = f.remotePath.replace(/\\/g, '/').toLowerCase()
    if (
      normalizedRemote.startsWith('shared/') ||
      normalizedRemote.startsWith('voice/') ||
      normalizedRemote.includes('/voice/')
    ) {
      continue
    }
    return true
  }
  return false
}

export function hasEditableProjectArtifacts(
  syncResult: Pick<SyncSandboxResult, 'downloaded' | 'skipped'>,
): boolean {
  return hasNonVoiceInputFiles(syncResult) || hasDeliverableOrWorkingArtifacts(syncResult)
}

export function isWatchRunnerKind(value: string): value is WatchRunnerKind {
  return value === 'agy' || value === 'claude' || value === 'codex' || value === 'custom'
}

export function isWatchMode(value: string): value is WatchMode {
  return value === 'dual' || value === 'single'
}

export function isWatchWorkspaceMode(value: string): value is WatchWorkspaceMode {
  return value === 'cloud_mcp' || value === 'legacy_sync'
}


export type PromptSyncResult = Omit<
  SyncSandboxResult,
  | 'sharedStudioCount'
  | 'sharedCustomerCount'
  | 'sharedFiles'
  | 'sharedDownloaded'
  | 'sharedSkipped'
  | 'prunedSharedFiles'
> &
  Partial<
    Pick<
      SyncSandboxResult,
      | 'sharedStudioCount'
      | 'sharedCustomerCount'
      | 'sharedFiles'
      | 'sharedDownloaded'
      | 'sharedSkipped'
      | 'prunedSharedFiles'
    >
  > & {
    cloudMode?: boolean
    directoryIndex?: DirectoryIndex | null
  }

export interface StarterTemplateContextInfo {
  templateId: string | null
  templateTitle: string | null
  fileId: string | null
  filename: string
  versionLabel: string
  relativeSandboxPath: string
}

export function isBlankProjectEntry(
  project: Pick<Project, 'intakeData'> & Partial<Pick<Project, 'kind'>>,
): boolean {
  if (project.kind === 'main' || project.kind === 'chat') return true
  const intake = project.intakeData
  return Boolean(intake && typeof intake === 'object' && intake.entry === 'blank_project')
}

export function extractStarterTemplateInfo(
  project: Pick<Project, 'intakeData'>,
): StarterTemplateContextInfo | null {
  const intake = project.intakeData
  if (!intake || typeof intake !== 'object') return null
  const filename =
    typeof intake.starterTemplateFilename === 'string' && intake.starterTemplateFilename.trim()
      ? intake.starterTemplateFilename.trim()
      : null
  if (!filename) return null
  const versionLabel =
    typeof intake.starterTemplateVersion === 'string' && intake.starterTemplateVersion.trim()
      ? intake.starterTemplateVersion.trim()
      : 'v0.1'
  const relativeSandboxPath =
    typeof intake.starterTemplatePath === 'string' && intake.starterTemplatePath.trim()
      ? intake.starterTemplatePath.trim()
      : `deliverables/${versionLabel}/${filename}`
  const templateId =
    typeof intake.templateId === 'string' && intake.templateId.trim() ? intake.templateId.trim() : null
  const templateTitle =
    typeof intake.templateTitle === 'string' && intake.templateTitle.trim()
      ? intake.templateTitle.trim()
      : null
  const fileId =
    typeof intake.starterTemplateFileId === 'string' && intake.starterTemplateFileId.trim()
      ? intake.starterTemplateFileId.trim()
      : null
  return {
    templateId,
    templateTitle,
    fileId,
    filename,
    versionLabel,
    relativeSandboxPath,
  }
}

