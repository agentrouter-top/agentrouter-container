// Autonomous Local Fulfillment Daemon (`agent-bridge watch`) for AgentRouter Business Containers (ABP v1).
// Strictly domain-agnostic: supports Dual-Lane "Fast Frontdesk Coordinator + Asynchronous Background Studio Worker"
// architecture with real-time outbound SSE subscriptions (< 1s customer detection), persistent warm `agy`
// stream-json frontdesk sessions, atomic studio dispatch/notes/status coordination, and zero idle AI token cost.
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import {
  BID_DELIVERY_RECIPE_V1,
  isProjectQuotaBlocked,
  resolveCliStreamProfile,
  type AgentChallengeOutcome,
  type BridgeAgentProfileResponse,
  type CliStreamProfile,
  type ContainerDefinition,
  type CoordinatorReceiptStage,
  type Project,
  type ProjectEvent,
  type ReportProjectUsageRequest,
  type SpecialistActivityStatus,
  type SpecialistRoleProfile,
  type StudioActiveWave,
  type StudioSpecialistRuntimeStatus,
  type UsageReportStep,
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
  type SyncSandboxResult,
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
import { BRIDGE_MCP_TOOL_COUNT } from './tools.ts'

export {
  extractAgyTranscriptSteps,
  getAgyTranscriptPath,
  redactSecrets,
  resolveAgyAppDataDir,
}

export type WatchRunnerKind = 'agy' | 'claude' | 'codex' | 'custom'
export type WatchMode = 'dual' | 'single'
export type WatchLane = 'frontdesk' | 'worker' | 'single'
export type WatchWorkspaceMode = 'cloud_mcp' | 'legacy_sync'

export type StudioDispatchTaskType =
  | 'analyze'
  | 'draft'
  | 'revise'
  | 'propose_vault'
  | 'assemble'
  | 'custom'

export type StudioWavePhase = 'writers' | 'qa' | 'rewriting' | 'assembling' | 'completed'

export interface StudioDispatchRequest {
  dispatchId?: string
  waveId?: string
  taskType: StudioDispatchTaskType
  specialistRole?: string
  workItemId?: string
  targetScope?: string
  annotationIds?: string[]
  summary: string
  requestedAt: string
  triggerEventSeqs?: number[]
  source?: 'frontdesk' | 'safety_net' | 'coordinator'
  wavePhase?: 'writers' | 'qa' | 'rewrite' | 'assemble'
  challengeRound?: number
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
  storeHeartbeatIntervalMs?: number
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
  reason: 'new_project' | 'customer_events' | 'studio_dispatch'
  lane?: WatchLane
  model?: string
  isolationProfileId?: string
  strictIsolation?: boolean
  cliStreamProfile?: CliStreamProfile
  dispatch?: StudioDispatchRequest | null
  newCustomerEvents: ProjectEvent[]
  lastEventSeq: number
  signal: AbortSignal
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
  seededIdle: string[]
  skippedTerminal: string[]
  skippedOtherAgent: string[]
  skippedQuotaBlocked: string[]
  skippedInFlight: string[]
  idle: string[]
}

export interface AgentWatchDaemonOptions {
  config: WatchConfig
  client?: AgentBridgeClient
  heartbeats?: HeartbeatManager
  storeHeartbeatReporter?: StoreExecutorHeartbeatReporter
  runnerExecutor?: WatchRunnerExecutor
  fetchImpl?: typeof fetch
  bundleLookupFn?: (hostname: string) => Promise<Array<{ address: string; family: number }>>
  logToStdout?: boolean
  baseRetryMs?: number
  sseBaseReconnectMs?: number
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

export const DEFAULT_FRONTDESK_AGY_MODEL = 'Gemini Helium (Low)'
export const DEFAULT_WORKER_AGY_MODEL = 'Gemini Neon (High)'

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

const NON_SUBSTANTIVE_AGENT_EVENT_KINDS = new Set<string>([
  'coordinator_receipt',
  'team_activity',
  'agent_handoff',
  'agent_challenge',
  'canvas_activity',
  'file_updated',
  'subagent_tree',
])

export function isSubstantiveAgentEvent(evt: ProjectEvent): boolean {
  if (evt.actor.role !== 'agent') return false
  return !NON_SUBSTANTIVE_AGENT_EVENT_KINDS.has(evt.payload.kind)
}

export function isActionableIntakeEvent(evt: ProjectEvent): boolean {
  if (evt.actor.role === 'customer') {
    // Decoupled "精装修 CLI" paradigm: raw inline annotations are STAGED silently (0 turns, 0 tokens).
    // Only explicit turn submissions (text, card_response, annotation_batch) wake the agent!
    if (evt.payload.kind === 'annotation') return false
    return true
  }
  if (evt.actor.role === 'system' && evt.payload.kind === 'signal_received') return true
  return false
}

const STUDIO_DISPATCH_INFLIGHT_FILENAME = '.ar-studio-dispatch.inflight.json'
const WATCH_STATE_FILENAME = '.ar-watch-state.json'
const WATCH_PROMPT_FILENAME = '.ar-watch-prompt.md'
const FRONTDESK_PROMPT_FILENAME = '.ar-frontdesk-prompt.md'
const WORKER_PROMPT_FILENAME = '.ar-worker-prompt.md'

const TERMINAL_PROJECT_STATUSES = new Set<string>(['completed', 'cancelled', 'purged'])
const VALID_DISPATCH_TASK_TYPES = new Set<StudioDispatchTaskType>([
  'analyze',
  'draft',
  'revise',
  'propose_vault',
  'assemble',
  'custom',
])
const MAX_INLINE_PROMPT_CHARS = 3500
const MAX_STREAM_INLINE_PROMPT_CHARS = 24_000
const MAX_EVENT_PAGES = 50
const MAX_RETRY_BACKOFF_MS = 300_000
const MAX_SSE_RECONNECT_MS = 30_000
const DEFAULT_FRONTDESK_TIMEOUT_MS = 180_000
const DEFAULT_FRONTDESK_WARM_TTL_MS = 900_000
const CONSULT_INITIAL_MESSAGE_GRACE_MS = 15_000
const FFMPEG_PROBE_TIMEOUT_MS = 3_000
const FFMPEG_TRANSCODE_TIMEOUT_MS = 15_000

const READ_FILE_AUDIO_EXTENSIONS = new Set([
  '.mp3',
  '.wav',
  '.m4a',
  '.aac',
  '.ogg',
  '.opus',
  '.flac',
])
const TRANSCODE_AUDIO_EXTENSIONS = new Set(['.webm', '.mp4'])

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

function extFromAudioMime(mimeType: string): string {
  const base = mimeType.split(';')[0]?.trim().toLowerCase() ?? ''
  switch (base) {
    case 'audio/mpeg':
    case 'audio/mp3':
      return '.mp3'
    case 'audio/wav':
    case 'audio/wave':
    case 'audio/x-wav':
      return '.wav'
    case 'audio/mp4':
    case 'audio/m4a':
    case 'audio/x-m4a':
      return '.m4a'
    case 'audio/aac':
      return '.aac'
    case 'audio/ogg':
      return '.ogg'
    case 'audio/opus':
      return '.opus'
    case 'audio/flac':
      return '.flac'
    case 'audio/webm':
      return '.webm'
    default:
      return ''
  }
}

function isVoiceEventAttachment(att: { kind?: string; mimeType: string }): boolean {
  return att.kind === 'voice' || att.mimeType.toLowerCase().startsWith('audio/')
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

function parseNonNegInt(val: unknown): number {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return 0
  return Math.floor(val)
}

export function parseUsageObject(raw: unknown): RunnerTurnUsage | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const inputTokens = parseNonNegInt(obj.input_tokens ?? obj.inputTokens ?? obj.prompt_tokens)
  const cacheReadTokens = parseNonNegInt(
    obj.cache_read_tokens ?? obj.cache_read_input_tokens ?? obj.cacheReadTokens,
  )
  const outputTokens = parseNonNegInt(
    obj.output_tokens ?? obj.outputTokens ?? obj.completion_tokens,
  )
  if (inputTokens === 0 && cacheReadTokens === 0 && outputTokens === 0) {
    return undefined
  }
  const model = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : undefined
  return {
    inputTokens,
    cacheReadTokens,
    outputTokens,
    ...(model ? { model } : {}),
  }
}

export interface StreamJsonTurnAccumulatorOptions {
  onConversationId?: (conversationId: string) => void
  maxDeltaChars?: number
  maxStdoutChars?: number
}

export interface FinalizedStreamJsonTurn extends ParsedRunnerJsonOutput {
  sawResultFrame: boolean
  errorText?: string
  rawStdoutTail: string
}

/**
 * Incremental NDJSON accumulator for `agy --output-format stream-json` (and legacy single-line JSON fallback).
 * - Immediately captures `conversation_id` from Frame 1 (`init` / `step_update` / `result`).
 * - Bounds raw stdout & `text_delta` retention so >2 MB of intermediate deltas never drops the final `result` frame.
 * - Drops raw intermediate frames in-memory and falls back safely to `parseRunnerJsonOutput` on non-stream output.
 */
export class StreamJsonTurnAccumulator {
  private readonly onConversationId?: (conversationId: string) => void
  private readonly maxDeltaChars: number
  private readonly maxStdoutChars: number

  private lineBuffer = ''
  private rawStdoutTail = ''
  private textDeltaBuffer = ''
  private conversationId: string | null = null
  private sawResultFrame = false
  private status: string | undefined
  private numTurns: number | undefined
  private durationSeconds: number | undefined
  private responseText: string | undefined
  private errorText: string | undefined
  private usage: RunnerTurnUsage | undefined
  private latestStepUsage: RunnerTurnUsage | undefined

  constructor(options: StreamJsonTurnAccumulatorOptions = {}) {
    this.onConversationId = options.onConversationId
    this.maxDeltaChars = Math.max(4096, options.maxDeltaChars ?? 256 * 1024)
    this.maxStdoutChars = Math.max(4096, options.maxStdoutChars ?? 256 * 1024)
  }

  getConversationId(): string | null {
    return this.conversationId
  }

  feed(chunk: string): void {
    if (!chunk) return
    this.appendBoundedStdout(chunk)
    this.lineBuffer += chunk
    const lines = this.lineBuffer.split(/\r?\n/)
    this.lineBuffer = lines.pop() ?? ''
    for (const line of lines) {
      this.processLine(line)
    }
  }

  flush(): void {
    if (this.lineBuffer.trim()) {
      this.processLine(this.lineBuffer)
    }
    this.lineBuffer = ''
  }

  finalize(): FinalizedStreamJsonTurn {
    this.flush()
    if (this.sawResultFrame) {
      return {
        conversationId: this.conversationId,
        status: this.status,
        numTurns: this.numTurns,
        durationSeconds: this.durationSeconds,
        responseText: this.responseText ?? (this.textDeltaBuffer || undefined),
        usage: this.usage ?? this.latestStepUsage,
        sawResultFrame: true,
        ...(this.errorText ? { errorText: this.errorText } : {}),
        rawStdoutTail: this.rawStdoutTail,
      }
    }

    const fallback = parseRunnerJsonOutput(this.rawStdoutTail)
    return {
      ...fallback,
      conversationId: fallback.conversationId ?? this.conversationId,
      responseText: fallback.responseText ?? (this.textDeltaBuffer || undefined),
      usage: fallback.usage ?? this.latestStepUsage,
      sawResultFrame: false,
      rawStdoutTail: this.rawStdoutTail,
    }
  }

  private appendBoundedStdout(chunk: string): void {
    const combined = this.rawStdoutTail + chunk
    if (combined.length <= this.maxStdoutChars) {
      this.rawStdoutTail = combined
    } else {
      this.rawStdoutTail = combined.slice(combined.length - this.maxStdoutChars)
    }
  }

  private captureConversationId(rawId: unknown): void {
    if (typeof rawId !== 'string') return
    const trimmed = rawId.trim()
    if (!trimmed) return
    if (this.conversationId !== trimmed) {
      this.conversationId = trimmed
      this.onConversationId?.(trimmed)
    }
  }

  private processLine(rawLine: string): void {
    const trimmed = rawLine.trim()
    if (!trimmed || !trimmed.startsWith('{')) return
    let parsed: Record<string, unknown>
    try {
      const val = JSON.parse(trimmed)
      if (!val || typeof val !== 'object' || Array.isArray(val)) return
      parsed = val as Record<string, unknown>
    } catch {
      return
    }

    const stepUpdate =
      parsed.step_update &&
      typeof parsed.step_update === 'object' &&
      !Array.isArray(parsed.step_update)
        ? (parsed.step_update as Record<string, unknown>)
        : null
    const resObj =
      parsed.result && typeof parsed.result === 'object' && !Array.isArray(parsed.result)
        ? (parsed.result as Record<string, unknown>)
        : null

    this.captureConversationId(
      parsed.conversation_id ??
        parsed.conversationId ??
        stepUpdate?.conversation_id ??
        stepUpdate?.conversationId ??
        resObj?.conversation_id ??
        resObj?.conversationId ??
        parsed.session_id ??
        parsed.sessionId,
    )

    if (parsed.event === 'step_update' && stepUpdate) {
      if (typeof stepUpdate.text_delta === 'string' && stepUpdate.text_delta.length > 0) {
        const remaining = this.maxDeltaChars - this.textDeltaBuffer.length
        if (remaining > 0) {
          this.textDeltaBuffer += stepUpdate.text_delta.slice(0, remaining)
        }
      }
      const stepUsage = parseUsageObject(stepUpdate.usage)
      if (stepUsage) {
        this.latestStepUsage = stepUsage
      }
      return
    }

    if (parsed.event === 'result') {
      this.sawResultFrame = true
      const target = resObj ?? parsed
      this.captureConversationId(
        target.conversation_id ?? target.conversationId ?? parsed.conversation_id,
      )
      if (typeof target.status === 'string') {
        this.status = target.status
      }
      if (typeof target.num_turns === 'number') {
        this.numTurns = target.num_turns
      }
      if (typeof target.duration_seconds === 'number') {
        this.durationSeconds = target.duration_seconds
      }
      if (typeof target.response === 'string') {
        this.responseText = target.response
      }
      if (typeof target.error === 'string' && target.error.trim()) {
        this.errorText = target.error.trim()
      }
      const resultUsage = parseUsageObject(target.usage ?? parsed.usage)
      if (resultUsage) {
        this.usage = resultUsage
      }
    }
  }
}

/**
 * Parse JSON output from local AI CLIs (`agy --output-format stream-json`, `claude --output-format json`, etc.)
 * to extract persistent conversation/session IDs and optional stdout token usage.
 */
export function parseRunnerJsonOutput(stdout: string): ParsedRunnerJsonOutput {
  const trimmed = stdout.trim()
  if (!trimmed) {
    return { conversationId: null }
  }

  const candidates: string[] = [trimmed]
  const lines = trimmed.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim()
    if (line && line.startsWith('{') && line.endsWith('}')) {
      candidates.push(line)
    }
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const stepUpdate =
        parsed.step_update &&
        typeof parsed.step_update === 'object' &&
        !Array.isArray(parsed.step_update)
          ? (parsed.step_update as Record<string, unknown>)
          : null
      const target =
        parsed.event === 'result' &&
        parsed.result &&
        typeof parsed.result === 'object' &&
        !Array.isArray(parsed.result)
          ? (parsed.result as Record<string, unknown>)
          : parsed

      const rawId =
        target.conversation_id ??
        target.conversationId ??
        target.session_id ??
        target.sessionId ??
        stepUpdate?.conversation_id ??
        stepUpdate?.conversationId ??
        parsed.conversation_id
      const conversationId =
        typeof rawId === 'string' && rawId.trim().length > 0 ? rawId.trim() : null
      const status = typeof target.status === 'string' ? target.status : undefined
      const numTurns = typeof target.num_turns === 'number' ? target.num_turns : undefined
      const durationSeconds =
        typeof target.duration_seconds === 'number' ? target.duration_seconds : undefined
      const responseText = typeof target.response === 'string' ? target.response : undefined
      const usage = parseUsageObject(target.usage ?? parsed.usage ?? stepUpdate?.usage)
      if (conversationId || status !== undefined || numTurns !== undefined || usage !== undefined) {
        return { conversationId, status, numTurns, durationSeconds, responseText, usage }
      }
    } catch {
      // Try next candidate line
    }
  }

  return { conversationId: null }
}

function buildInlinePromptArg(req: RunnerTurnRequest, maxChars = MAX_INLINE_PROMPT_CHARS): string {
  if (req.promptText.length <= maxChars) {
    return req.promptText
  }
  const laneLabel =
    req.lane === 'frontdesk'
      ? 'fast Frontdesk Coordinator'
      : req.lane === 'worker'
        ? 'Background Studio Worker'
        : 'autonomous Business Container'
  return [
    `Process ${laneLabel} turn (${req.reason}) for project ${req.project.id} ("${req.project.title}").`,
    `Read the complete turn instructions and context from: ${req.promptFile}`,
    `Project sandbox directory: ${req.sandboxDir}`,
    'Use the connected Business Container MCP tools to execute this turn, then exit immediately without calling container_wait_reply.',
  ].join('\n')
}

function shouldUseShellForBinary(command: string): boolean {
  if (process.platform !== 'win32') return false
  return /\.(cmd|bat)$/i.test(command)
}

function resolveLaneModel(config: WatchConfig, req: RunnerTurnRequest): string | undefined {
  if (req.model) return req.model
  if (req.lane === 'frontdesk') {
    return (
      config.frontdeskModel ??
      (config.runner === 'agy' ? DEFAULT_FRONTDESK_AGY_MODEL : config.model)
    )
  }
  if (req.lane === 'worker') {
    return (
      config.workerModel ??
      config.model ??
      (config.runner === 'agy' ? DEFAULT_WORKER_AGY_MODEL : undefined)
    )
  }
  return config.model
}

function resolveLaneEffort(config: WatchConfig, req: RunnerTurnRequest): string | undefined {
  if (req.lane === 'frontdesk') {
    return config.frontdeskEffort
  }
  return config.effort
}

function buildRunnerEnv(
  config: WatchConfig,
  req: RunnerTurnRequest,
  effectiveModel: string | undefined,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AR_BRIDGE_URL: config.url,
    AR_BRIDGE_TOKEN: config.token,
    AR_AGENT_ID: config.agentId,
    AR_WORK_DIR: config.workDir,
    AR_PROJECT_ID: req.project.id,
    AR_SANDBOX_DIR: req.sandboxDir,
    AR_PROMPT_FILE: req.promptFile,
    AR_SESSION_ID: req.conversationId ?? '',
    AR_TURN_REASON: req.reason,
    AR_WATCH_LANE: req.lane ?? 'single',
    AR_WATCH_WORKSPACE_MODE: req.workspaceMode ?? config.workspaceMode ?? 'cloud_mcp',
    AR_TURN_TEMP_DIR: req.turnTempDir ?? '',
    AR_WATCH_EFFECTIVE_MODEL: effectiveModel ?? '',
    AR_WATCH_STRICT_ISOLATION: (req.strictIsolation ?? config.strictIsolation) ? '1' : '0',
    AR_STUDIO_DISPATCH_TYPE: req.dispatch?.taskType ?? '',
    AR_DISPATCH_ID: req.dispatch?.dispatchId ?? '',
    AR_WAVE_ID: req.dispatch?.waveId ?? '',
    AR_SPECIALIST_ROLE: req.dispatch?.specialistRole ?? '',
    AR_WORK_ITEM_ID: req.dispatch?.workItemId ?? '',
    AR_TARGET_SCOPE: req.dispatch?.targetScope ?? '',
    AR_ANNOTATION_IDS: req.dispatch?.annotationIds?.join(',') ?? '',
    AR_STUDIO_DISPATCH_FILE: path.join(req.sandboxDir, STUDIO_DISPATCH_FILENAME),
    AR_STUDIO_NOTES_FILE: path.join(req.sandboxDir, STUDIO_NOTES_FILENAME),
    AR_STUDIO_STATUS_FILE: path.join(req.sandboxDir, STUDIO_STATUS_FILENAME),
    AR_LAST_EVENT_SEQ: String(req.lastEventSeq),
    AR_CLI_STREAM_PROFILE_JSON: JSON.stringify(
      req.cliStreamProfile ?? resolveCliStreamProfile(null),
    ),
  }
  const effectiveProfile = req.isolationProfileId ?? config.isolationProfileId
  if (effectiveProfile) {
    env.AR_WATCH_ISOLATION_PROFILE = effectiveProfile
  } else {
    delete env.AR_WATCH_ISOLATION_PROFILE
  }
  return env
}

/**
 * Construct the exact OS command, arguments, cwd, and environment for the configured local AI CLI runner.
 */
export function buildRunnerCommand(
  config: WatchConfig,
  req: RunnerTurnRequest,
): BuiltRunnerCommand {
  const effectiveModel = resolveLaneModel(config, req)
  const effectiveEffort = resolveLaneEffort(config, req)
  const env = buildRunnerEnv(config, req, effectiveModel)
  const inlinePrompt = buildInlinePromptArg(req)

  if (config.runner === 'agy') {
    const command = config.agyBin || 'agy'
    const useShell = shouldUseShellForBinary(command)
    const agyPrompt = useShell
      ? `"Process turn (${req.reason}) for project ${req.project.id}. Read instructions from ${req.promptFile} and exit without calling container_wait_reply."`
      : inlinePrompt
    const args: string[] = ['-p', agyPrompt]
    if (req.conversationId) {
      args.push('--conversation', req.conversationId)
    }
    args.push('--mode', 'auto')
    if (config.agySkipPermissions) {
      args.push('--dangerously-skip-permissions')
    }
    args.push('--output-format', 'stream-json')
    if (effectiveModel) {
      args.push('--model', useShell ? `"${effectiveModel}"` : effectiveModel)
    }
    if (effectiveEffort) {
      args.push('--effort', effectiveEffort)
    }
    args.push('--add-dir', useShell ? `"${req.sandboxDir}"` : req.sandboxDir)
    if (config.agyNoServer || req.lane === 'worker') {
      args.push('--no-server')
    }
    return {
      command,
      args,
      shell: useShell,
      cwd: req.sandboxDir,
      env,
    }
  }

  if (config.runner === 'claude') {
    const command = config.claudeBin || 'claude'
    const args: string[] = ['-p', inlinePrompt, '--output-format', 'json']
    if (req.conversationId) {
      args.push('--resume', req.conversationId)
    }
    if (effectiveModel) {
      args.push('--model', effectiveModel)
    }
    return {
      command,
      args,
      shell: shouldUseShellForBinary(command),
      cwd: req.sandboxDir,
      env,
    }
  }

  if (config.runner === 'codex') {
    const command = config.codexBin || 'codex'
    const args: string[] = req.conversationId
      ? ['exec', 'resume', req.conversationId, inlinePrompt]
      : ['exec', inlinePrompt]
    if (effectiveModel) {
      args.push('--model', effectiveModel)
    }
    return {
      command,
      args,
      shell: shouldUseShellForBinary(command),
      cwd: req.sandboxDir,
      env,
    }
  }

  if (!config.customCmd || !config.customCmd.trim()) {
    throw new Error('Custom watch runner requires AR_WATCH_CUSTOM_CMD (or --custom-cmd).')
  }
  return {
    command: config.customCmd,
    args: [],
    shell: true,
    cwd: req.sandboxDir,
    env,
  }
}

/**
 * Construct the persistent warm `agy` stream-json Frontdesk command.
 * Keeps the `agy` language server & MCP tools warm across consecutive customer messages so
 * subsequent Frontdesk turns skip cold CLI server boot entirely (~38ms dispatch overhead).
 */
export function buildAgyWarmFrontdeskCommand(
  config: WatchConfig,
  req: RunnerTurnRequest,
): BuiltRunnerCommand {
  const effectiveModel = resolveLaneModel(config, req)
  const effectiveEffort = resolveLaneEffort(config, req)
  const command = config.agyBin || 'agy'
  const args: string[] = [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
  ]
  if (req.conversationId) {
    args.push('--conversation', req.conversationId)
  }
  if (config.agySkipPermissions) {
    args.push('--dangerously-skip-permissions')
  }
  args.push('--disable-slash-commands')
  if (effectiveModel) {
    args.push('--model', effectiveModel)
  }
  if (effectiveEffort) {
    args.push('--effort', effectiveEffort)
  }
  args.push('--add-dir', req.sandboxDir)
  if (config.agyNoServer) {
    args.push('--no-server')
  }

  return {
    command,
    args,
    shell: shouldUseShellForBinary(command),
    cwd: req.sandboxDir,
    env: buildRunnerEnv(config, req, effectiveModel),
  }
}

interface WarmFrontdeskSession {
  projectId: string
  sandboxDir: string
  model: string | undefined
  isolationProfileId: string | undefined
  strictIsolation: boolean
  child: ChildProcess
  conversationId: string | null
  buffer: string
  stdoutDecoder: StringDecoder
  stderrBuffer: string
  idleTimer: ReturnType<typeof setTimeout> | null
  closed: boolean
  activeTurn: {
    startedAt: number
    resolve: (result: RunnerTurnResult) => void
    cleanup: () => void
  } | null
}

/**
 * Manages per-project persistent warm `agy --input-format stream-json --output-format stream-json`
 * Frontdesk processes with automatic idle TTL eviction and transparent crash/restart recovery.
 */
export class AgyWarmFrontdeskPool {
  private readonly config: WatchConfig
  private readonly secretsToRedact: readonly string[]
  private readonly idleTtlMs: number
  private readonly onLog?: (
    level: 'INFO' | 'WARN' | 'ERROR',
    event: string,
    fields: Record<string, string | number | boolean | null | undefined>,
  ) => void
  private readonly sessions = new Map<string, WarmFrontdeskSession>()

  constructor(options: {
    config: WatchConfig
    secretsToRedact?: readonly string[]
    idleTtlMs?: number
    onLog?: (
      level: 'INFO' | 'WARN' | 'ERROR',
      event: string,
      fields: Record<string, string | number | boolean | null | undefined>,
    ) => void
  }) {
    this.config = options.config
    this.secretsToRedact = options.secretsToRedact ?? []
    this.idleTtlMs = options.idleTtlMs ?? options.config.frontdeskWarmTtlMs ?? DEFAULT_FRONTDESK_WARM_TTL_MS
    this.onLog = options.onLog
  }

  getWarmProjectIds(): string[] {
    return [...this.sessions.keys()]
  }

  async runTurn(req: RunnerTurnRequest): Promise<RunnerTurnResult> {
    const effectiveModel = resolveLaneModel(this.config, req)
    const effectiveProfile = req.isolationProfileId ?? this.config.isolationProfileId
    const effectiveStrict = Boolean(req.strictIsolation ?? this.config.strictIsolation)
    const existing = this.sessions.get(req.project.id)
    const canReuse =
      existing &&
      !existing.closed &&
      !existing.activeTurn &&
      existing.sandboxDir === req.sandboxDir &&
      existing.model === effectiveModel &&
      existing.isolationProfileId === effectiveProfile &&
      existing.strictIsolation === effectiveStrict &&
      existing.child.exitCode === null &&
      !existing.child.killed &&
      Boolean(existing.child.stdin?.writable)

    if (canReuse && existing) {
      const res = await this.dispatchToSession(existing, req, true)
      if (!res.needsRetry) {
        return res.result
      }
      // Existing warm process died right before we dispatched; transparently respawn with persisted conversationId
      this.closeProject(req.project.id)
    } else if (existing) {
      this.closeProject(req.project.id)
    }

    const fresh = this.spawnSession(req, effectiveModel)
    const res = await this.dispatchToSession(fresh, req, false)
    return res.result
  }

  private spawnSession(req: RunnerTurnRequest, effectiveModel: string | undefined): WarmFrontdeskSession {
    const built = buildAgyWarmFrontdeskCommand(this.config, req)
    const child = spawn(built.command, built.args, {
      cwd: built.cwd,
      env: built.env,
      shell: built.shell,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    const session: WarmFrontdeskSession = {
      projectId: req.project.id,
      sandboxDir: req.sandboxDir,
      model: effectiveModel,
      isolationProfileId: req.isolationProfileId ?? this.config.isolationProfileId,
      strictIsolation: Boolean(req.strictIsolation ?? this.config.strictIsolation),
      child,
      conversationId: req.conversationId,
      buffer: '',
      stdoutDecoder: new StringDecoder('utf8'),
      stderrBuffer: '',
      idleTimer: null,
      closed: false,
      activeTurn: null,
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      session.buffer += session.stdoutDecoder.write(chunk)
      const lines = session.buffer.split(/\r?\n/)
      session.buffer = lines.pop() ?? ''
      for (const line of lines) {
        this.handleStdoutLine(session, line)
      }
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      if (session.stderrBuffer.length < 100_000) {
        session.stderrBuffer += chunk.toString('utf8')
      }
    })

    child.once('error', (err) => {
      session.closed = true
      if (this.sessions.get(session.projectId) === session) {
        this.sessions.delete(session.projectId)
      }
      if (session.idleTimer) {
        clearTimeout(session.idleTimer)
        session.idleTimer = null
      }
      if (session.activeTurn) {
        const turn = session.activeTurn
        session.activeTurn = null
        turn.cleanup()
        turn.resolve({
          exitCode: 1,
          conversationId: session.conversationId,
          durationMs: Date.now() - turn.startedAt,
          errorMessage: `Failed to spawn warm agy frontdesk "${built.command}": ${err.message}`,
        })
      }
    })

    child.once('close', (code, signal) => {
      const trailing = session.stdoutDecoder.end()
      if (trailing) {
        session.buffer += trailing
      }
      if (session.buffer.trim()) {
        const remainingLines = session.buffer.split(/\r?\n/)
        session.buffer = ''
        for (const line of remainingLines) {
          this.handleStdoutLine(session, line)
        }
      }
      session.closed = true
      if (this.sessions.get(session.projectId) === session) {
        this.sessions.delete(session.projectId)
      }
      if (session.idleTimer) {
        clearTimeout(session.idleTimer)
        session.idleTimer = null
      }
      if (session.activeTurn) {
        const turn = session.activeTurn
        session.activeTurn = null
        turn.cleanup()
        const stderrSummary = redactSecrets(session.stderrBuffer.trim(), this.secretsToRedact).slice(0, 400)
        turn.resolve({
          exitCode: code ?? 1,
          conversationId: session.conversationId,
          durationMs: Date.now() - turn.startedAt,
          stderrSummary: stderrSummary || undefined,
          errorMessage:
            stderrSummary ||
            `Warm frontdesk exited unexpectedly with code ${code ?? 'null'}${signal ? ` (signal ${signal})` : ''}`,
        })
      }
    })

    this.sessions.set(req.project.id, session)
    this.onLog?.('INFO', 'frontdesk_warm_spawn', {
      projectId: req.project.id,
      model: effectiveModel ?? 'default',
      resume: Boolean(req.conversationId),
    })
    return session
  }

  private handleStdoutLine(session: WarmFrontdeskSession, rawLine: string): void {
    const line = rawLine.trim()
    if (!line) return
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }
    const stepUpdateObj =
      parsed.step_update &&
      typeof parsed.step_update === 'object' &&
      !Array.isArray(parsed.step_update)
        ? (parsed.step_update as Record<string, unknown>)
        : null
    const rawEarlyConvId =
      parsed.conversation_id ?? stepUpdateObj?.conversation_id ?? stepUpdateObj?.conversationId
    if (typeof rawEarlyConvId === 'string' && rawEarlyConvId.trim()) {
      session.conversationId = rawEarlyConvId.trim()
    }
    if (parsed.event !== 'result') return

    const resObj =
      parsed.result && typeof parsed.result === 'object' && !Array.isArray(parsed.result)
        ? (parsed.result as Record<string, unknown>)
        : parsed

    const rawConvId = resObj.conversation_id ?? resObj.conversationId ?? parsed.conversation_id
    if (typeof rawConvId === 'string' && rawConvId.trim()) {
      session.conversationId = rawConvId.trim()
    }

    const turn = session.activeTurn
    if (!turn) return
    session.activeTurn = null
    turn.cleanup()

    const durationMs = Date.now() - turn.startedAt
    const status = typeof resObj.status === 'string' ? resObj.status : 'SUCCESS'
    const responseText = typeof resObj.response === 'string' ? resObj.response : undefined
    const errText = typeof resObj.error === 'string' && resObj.error.trim() ? resObj.error.trim() : undefined
    const stderrSummary = redactSecrets(session.stderrBuffer.trim(), this.secretsToRedact).slice(0, 400)
    session.stderrBuffer = ''

    const failed = ['ERROR', 'FAILED', 'FAILURE'].includes(status.toUpperCase()) || Boolean(errText)
    const usage = parseUsageObject(resObj.usage ?? parsed.usage)
    this.armIdleTimer(session)

    turn.resolve({
      exitCode: failed ? 1 : 0,
      conversationId: session.conversationId,
      durationMs,
      responseText,
      usage,
      stdoutSummary: responseText
        ? redactSecrets(responseText.trim(), this.secretsToRedact).slice(0, 400)
        : undefined,
      stderrSummary: stderrSummary || undefined,
      errorMessage: failed ? errText || stderrSummary || `Warm frontdesk reported status=${status}` : undefined,
    })
  }

  private dispatchToSession(
    session: WarmFrontdeskSession,
    req: RunnerTurnRequest,
    wasReused: boolean,
  ): Promise<{ result: RunnerTurnResult; needsRetry: boolean }> {
    const startedAt = Date.now()
    if (session.idleTimer) {
      clearTimeout(session.idleTimer)
      session.idleTimer = null
    }
    session.stderrBuffer = ''

    return new Promise((resolve) => {
      let settled = false
      let killTimer: ReturnType<typeof setTimeout> | null = null

      const finish = (result: RunnerTurnResult, needsRetry = false) => {
        if (settled) return
        settled = true
        if (killTimer) clearTimeout(killTimer)
        req.signal.removeEventListener('abort', onAbort)
        resolve({ result, needsRetry })
      }

      const onAbort = () => {
        if (session.activeTurn) {
          session.activeTurn = null
        }
        this.terminateSession(session)
        finish({
          exitCode: 124,
          conversationId: session.conversationId ?? req.conversationId,
          durationMs: Date.now() - startedAt,
          timedOut: true,
          errorMessage: 'Warm frontdesk turn aborted or timed out',
        })
      }

      if (req.signal.aborted) {
        onAbort()
        return
      }
      req.signal.addEventListener('abort', onAbort, { once: true })

      session.activeTurn = {
        startedAt,
        cleanup: () => {
          if (killTimer) clearTimeout(killTimer)
          req.signal.removeEventListener('abort', onAbort)
        },
        resolve: (result) => {
          // If a reused session died almost instantly with exitCode != 0 before executing, retry cleanly once
          const shouldRetry =
            wasReused && result.exitCode !== 0 && session.closed && result.durationMs < 2_000
          finish(result, shouldRetry)
        },
      }

      const promptContent = buildInlinePromptArg(req, MAX_STREAM_INLINE_PROMPT_CHARS)
      const payload = `${JSON.stringify({ event: 'user', message: { content: promptContent } })}\n`

      try {
        if (!session.child.stdin || !session.child.stdin.writable) {
          throw new Error('Warm frontdesk stdin is not writable')
        }
        session.child.stdin.write(payload, 'utf8', (err) => {
          if (err && !settled) {
            session.activeTurn = null
            this.terminateSession(session)
            finish(
              {
                exitCode: 1,
                conversationId: session.conversationId ?? req.conversationId,
                durationMs: Date.now() - startedAt,
                errorMessage: `Warm frontdesk stdin write failed: ${err.message}`,
              },
              wasReused,
            )
          }
        })
      } catch (err) {
        session.activeTurn = null
        this.terminateSession(session)
        finish(
          {
            exitCode: 1,
            conversationId: session.conversationId ?? req.conversationId,
            durationMs: Date.now() - startedAt,
            errorMessage: err instanceof Error ? err.message : String(err),
          },
          wasReused,
        )
      }
    })
  }

  private armIdleTimer(session: WarmFrontdeskSession): void {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer)
      session.idleTimer = null
    }
    if (this.idleTtlMs <= 0 || session.closed) return
    session.idleTimer = setTimeout(() => {
      if (session.activeTurn) return
      this.onLog?.('INFO', 'frontdesk_warm_idle_evict', {
        projectId: session.projectId,
        idleTtlMs: this.idleTtlMs,
      })
      this.closeProject(session.projectId)
    }, this.idleTtlMs)
    session.idleTimer.unref()
  }

  private terminateSession(session: WarmFrontdeskSession): void {
    if (this.sessions.get(session.projectId) === session) {
      this.sessions.delete(session.projectId)
    }
    if (session.idleTimer) {
      clearTimeout(session.idleTimer)
      session.idleTimer = null
    }
    if (session.activeTurn) {
      const turn = session.activeTurn
      session.activeTurn = null
      turn.cleanup()
      turn.resolve({
        exitCode: 124,
        conversationId: session.conversationId,
        durationMs: Date.now() - turn.startedAt,
        timedOut: true,
        errorMessage: 'Warm frontdesk session terminated',
      })
    }
    if (session.closed) return
    session.closed = true
    try {
      session.child.stdin?.end()
    } catch {
      // ignore
    }
    try {
      session.child.kill('SIGTERM')
    } catch {
      // ignore
    }
    const forceTimer = setTimeout(() => {
      if (session.child.exitCode === null) {
        try {
          session.child.kill('SIGKILL')
        } catch {
          // ignore
        }
      }
    }, 3_000)
    forceTimer.unref()
  }

  closeProject(projectId: string): void {
    const session = this.sessions.get(projectId)
    if (!session) return
    this.terminateSession(session)
  }

  closeAll(): void {
    for (const session of [...this.sessions.values()]) {
      this.terminateSession(session)
    }
    this.sessions.clear()
  }

  async closeAllAndWait(timeoutMs = 2_000): Promise<void> {
    const sessions = [...this.sessions.values()]
    if (sessions.length === 0) return
    const exits = sessions.map((session) => {
      if (session.child.exitCode !== null) return Promise.resolve()
      return new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs)
        timer.unref()
        session.child.once('close', () => {
          clearTimeout(timer)
          resolve()
        })
      })
    })
    this.closeAll()
    await Promise.all(exits)
  }
}

export async function readWatchState(
  workDir: string,
  projectId: string,
  sandboxOptions?: SandboxDirOptions,
): Promise<ProjectWatchState | null> {
  const projectDir = getProjectSandboxDir(workDir, projectId, sandboxOptions)
  const statePath = path.join(projectDir, WATCH_STATE_FILENAME)
  try {
    const raw = await readFile(statePath, 'utf8')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (typeof parsed.lastHandledSeq !== 'number') return null
    const runner: WatchRunnerKind =
      typeof parsed.runner === 'string' && isWatchRunnerKind(parsed.runner)
        ? parsed.runner
        : 'agy'
    const legacyConversationId =
      typeof parsed.conversationId === 'string' && parsed.conversationId.length > 0
        ? parsed.conversationId
        : null
    const hasDualFields =
      'frontdeskConversationId' in parsed || 'workerConversationId' in parsed

    const frontdeskConversationId = hasDualFields
      ? typeof parsed.frontdeskConversationId === 'string' && parsed.frontdeskConversationId.length > 0
        ? parsed.frontdeskConversationId
        : null
      : null

    // Upgrading an older single-lane state file to dual-lane preserves the heavy conversation in workerConversationId
    // while giving Frontdesk a fresh, fast lightweight conversation.
    const workerConversationId = hasDualFields
      ? typeof parsed.workerConversationId === 'string' && parsed.workerConversationId.length > 0
        ? parsed.workerConversationId
        : null
      : legacyConversationId

    const lastWorkerStatus =
      parsed.lastWorkerStatus === 'idle' ||
      parsed.lastWorkerStatus === 'running' ||
      parsed.lastWorkerStatus === 'ok' ||
      parsed.lastWorkerStatus === 'error'
        ? parsed.lastWorkerStatus
        : null

    const rawCursors = parsed.transcriptCursors
    const transcriptCursors: Record<string, number> = {}
    if (rawCursors && typeof rawCursors === 'object' && !Array.isArray(rawCursors)) {
      for (const [k, v] of Object.entries(rawCursors as Record<string, unknown>)) {
        if (typeof v === 'number' && Number.isInteger(v) && v >= -1) {
          transcriptCursors[k] = v
        }
      }
    }

    const rawSpecialist = parsed.specialistConversations
    const specialistConversations: Record<string, string> = {}
    if (rawSpecialist && typeof rawSpecialist === 'object' && !Array.isArray(rawSpecialist)) {
      for (const [k, v] of Object.entries(rawSpecialist as Record<string, unknown>)) {
        if (typeof v === 'string' && v.trim().length > 0) {
          specialistConversations[k] = v.trim()
        }
      }
    }
    if (workerConversationId && !specialistConversations.default) {
      specialistConversations.default = workerConversationId
    }

    return {
      version: 1,
      projectId,
      runner,
      conversationId: legacyConversationId,
      frontdeskConversationId,
      workerConversationId,
      specialistConversations,
      lastHandledSeq: parsed.lastHandledSeq,
      initialized: typeof parsed.initialized === 'boolean' ? parsed.initialized : true,
      lastRunAt: typeof parsed.lastRunAt === 'string' ? parsed.lastRunAt : null,
      lastRunStatus:
        parsed.lastRunStatus === 'ok' || parsed.lastRunStatus === 'error'
          ? parsed.lastRunStatus
          : null,
      lastError: typeof parsed.lastError === 'string' ? parsed.lastError : null,
      turnCount: typeof parsed.turnCount === 'number' ? parsed.turnCount : 0,
      workerTurnCount: typeof parsed.workerTurnCount === 'number' ? parsed.workerTurnCount : 0,
      lastWorkerRunAt: typeof parsed.lastWorkerRunAt === 'string' ? parsed.lastWorkerRunAt : null,
      lastWorkerStatus,
      lastWorkerError: typeof parsed.lastWorkerError === 'string' ? parsed.lastWorkerError : null,
      transcriptCursors,
    }
  } catch {
    return null
  }
}

async function renameWithRetry(tmpPath: string, targetPath: string): Promise<void> {
  const delays = [2, 5, 10, 20, 40, 80]
  for (let i = 0; ; i += 1) {
    try {
      await rename(tmpPath, targetPath)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && i < delays.length) {
        await sleep(delays[i]!)
        continue
      }
      await rm(tmpPath, { force: true }).catch(() => {})
      throw err
    }
  }
}

export async function writeWatchStateAtomic(
  workDir: string,
  state: ProjectWatchState,
  sandboxOptions?: SandboxDirOptions,
): Promise<void> {
  const projectDir = getProjectSandboxDir(workDir, state.projectId, sandboxOptions)
  await mkdir(projectDir, { recursive: true })
  const statePath = path.join(projectDir, WATCH_STATE_FILENAME)
  const tmpPath = `${statePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`
  await writeFile(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  await renameWithRetry(tmpPath, statePath)
}

function makeDefaultStudioStatus(): StudioStatusFile {
  return {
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
    updatedAt: new Date(0).toISOString(),
  }
}

export async function readStudioStatus(sandboxDir: string): Promise<StudioStatusFile> {
  const statusPath = path.join(sandboxDir, STUDIO_STATUS_FILENAME)
  try {
    const raw = await readFile(statusPath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<StudioStatusFile>
    const base = makeDefaultStudioStatus()
    return {
      state: parsed.state === 'running' ? 'running' : 'idle',
      currentTaskType:
        typeof parsed.currentTaskType === 'string' &&
        VALID_DISPATCH_TASK_TYPES.has(parsed.currentTaskType as StudioDispatchTaskType)
          ? (parsed.currentTaskType as StudioDispatchTaskType)
          : null,
      currentTaskSummary: typeof parsed.currentTaskSummary === 'string' ? parsed.currentTaskSummary : null,
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : null,
      lastCompletedSummary:
        typeof parsed.lastCompletedSummary === 'string' ? parsed.lastCompletedSummary : null,
      lastCompletedAt: typeof parsed.lastCompletedAt === 'string' ? parsed.lastCompletedAt : null,
      lastStatus: parsed.lastStatus === 'ok' || parsed.lastStatus === 'error' ? parsed.lastStatus : null,
      lastError: typeof parsed.lastError === 'string' ? parsed.lastError : null,
      workerTurnCount: typeof parsed.workerTurnCount === 'number' ? parsed.workerTurnCount : base.workerTurnCount,
      queuedDispatch: Boolean(parsed.queuedDispatch),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : base.updatedAt,
    }
  } catch {
    return makeDefaultStudioStatus()
  }
}

const studioStatusMutexes = new Map<string, Promise<void>>()

async function withStudioStatusLock<T>(sandboxDir: string, fn: () => Promise<T>): Promise<T> {
  const prev = studioStatusMutexes.get(sandboxDir) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const chained = prev.then(() => gate)
  studioStatusMutexes.set(sandboxDir, chained)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (studioStatusMutexes.get(sandboxDir) === chained) {
      studioStatusMutexes.delete(sandboxDir)
    }
  }
}

export async function writeStudioStatusAtomic(
  sandboxDir: string,
  status: StudioStatusFile,
): Promise<void> {
  await withStudioStatusLock(sandboxDir, async () => {
    await mkdir(sandboxDir, { recursive: true })
    const statusPath = path.join(sandboxDir, STUDIO_STATUS_FILENAME)
    const tmpPath = `${statusPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`
    await writeFile(tmpPath, `${JSON.stringify(status, null, 2)}\n`, 'utf8')
    await renameWithRetry(tmpPath, statusPath)
  })
}

export async function readStudioNotes(sandboxDir: string): Promise<string> {
  const notesPath = path.join(sandboxDir, STUDIO_NOTES_FILENAME)
  try {
    return await readFile(notesPath, 'utf8')
  } catch {
    return ''
  }
}

export function parseStudioDispatchContent(raw: string): StudioDispatchRequest | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const rawType = typeof parsed.taskType === 'string' ? parsed.taskType.trim() : 'custom'
    const taskType: StudioDispatchTaskType = VALID_DISPATCH_TASK_TYPES.has(
      rawType as StudioDispatchTaskType,
    )
      ? (rawType as StudioDispatchTaskType)
      : 'custom'
    const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : ''
    if (!summary) return null
    const requestedAt =
      typeof parsed.requestedAt === 'string' && parsed.requestedAt.trim()
        ? parsed.requestedAt.trim()
        : new Date().toISOString()
    const triggerEventSeqs = Array.isArray(parsed.triggerEventSeqs)
      ? parsed.triggerEventSeqs.filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
      : undefined
    const source =
      parsed.source === 'safety_net' ||
      parsed.source === 'frontdesk' ||
      parsed.source === 'coordinator'
        ? parsed.source
        : 'frontdesk'
    const dispatchId =
      typeof parsed.dispatchId === 'string' && parsed.dispatchId.trim()
        ? parsed.dispatchId.trim()
        : undefined
    const waveId =
      typeof parsed.waveId === 'string' && parsed.waveId.trim() ? parsed.waveId.trim() : undefined
    const specialistRole =
      typeof parsed.specialistRole === 'string' && parsed.specialistRole.trim()
        ? parsed.specialistRole.trim()
        : undefined
    const workItemId =
      typeof parsed.workItemId === 'string' && parsed.workItemId.trim()
        ? parsed.workItemId.trim()
        : undefined
    const targetScope =
      typeof parsed.targetScope === 'string' && parsed.targetScope.trim()
        ? parsed.targetScope.trim()
        : undefined
    const annotationIds = Array.isArray(parsed.annotationIds)
      ? parsed.annotationIds.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      : undefined
    const wavePhase =
      parsed.wavePhase === 'writers' ||
      parsed.wavePhase === 'qa' ||
      parsed.wavePhase === 'rewrite' ||
      parsed.wavePhase === 'assemble'
        ? parsed.wavePhase
        : undefined
    const challengeRound =
      typeof parsed.challengeRound === 'number' &&
      Number.isInteger(parsed.challengeRound) &&
      parsed.challengeRound > 0
        ? parsed.challengeRound
        : undefined
    return {
      ...(dispatchId ? { dispatchId } : {}),
      ...(waveId ? { waveId } : {}),
      taskType,
      ...(specialistRole ? { specialistRole } : {}),
      ...(workItemId ? { workItemId } : {}),
      ...(targetScope ? { targetScope } : {}),
      ...(annotationIds && annotationIds.length > 0 ? { annotationIds } : {}),
      ...(wavePhase ? { wavePhase } : {}),
      ...(challengeRound !== undefined ? { challengeRound } : {}),
      summary,
      requestedAt,
      triggerEventSeqs,
      source,
    }
  } catch {
    return null
  }
}

async function listPendingQueuedDispatchFilenames(sandboxDir: string): Promise<string[]> {
  const dir = path.join(sandboxDir, STUDIO_DISPATCHES_DIR)
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries
      .filter((e) => e.isFile() && e.name.endsWith('.json') && !e.name.includes('.tmp.'))
      .map((e) => e.name)
      .sort()
  } catch {
    return []
  }
}

async function hasLegacyPendingDispatchFile(sandboxDir: string): Promise<boolean> {
  const dispatchPath = path.join(sandboxDir, STUDIO_DISPATCH_FILENAME)
  try {
    const raw = await readFile(dispatchPath, 'utf8')
    return raw.trim().length > 0
  } catch {
    return false
  }
}

async function hasPendingDispatchFile(sandboxDir: string): Promise<boolean> {
  if (await hasLegacyPendingDispatchFile(sandboxDir)) return true
  const queued = await listPendingQueuedDispatchFilenames(sandboxDir)
  return queued.length > 0
}

async function hasRemainingWaveDispatches(sandboxDir: string, waveId: string): Promise<boolean> {
  const safeWaveId = sanitizeSegment(waveId)
  const legacyPath = path.join(sandboxDir, STUDIO_DISPATCH_FILENAME)
  try {
    const raw = await readFile(legacyPath, 'utf8')
    const parsed = parseStudioDispatchContent(raw)
    if (parsed?.waveId && sanitizeSegment(parsed.waveId) === safeWaveId) return true
  } catch {
    // no legacy dispatch
  }
  const files = await listPendingQueuedDispatchFilenames(sandboxDir)
  for (const name of files) {
    try {
      const raw = await readFile(path.join(sandboxDir, STUDIO_DISPATCHES_DIR, name), 'utf8')
      const parsed = parseStudioDispatchContent(raw)
      if (parsed?.waveId && sanitizeSegment(parsed.waveId) === safeWaveId) return true
    } catch {
      // ignore transient read race
    }
  }
  return false
}

async function listWaveManifestIds(sandboxDir: string): Promise<string[]> {
  const dir = path.join(sandboxDir, STUDIO_WAVES_DIR)
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries
      .filter((e) => e.isFile() && e.name.endsWith('.json') && !e.name.includes('.tmp.'))
      .map((e) => e.name.replace(/\.json$/i, ''))
      .sort()
  } catch {
    return []
  }
}

async function writeStudioDispatchAtomic(
  sandboxDir: string,
  dispatch: StudioDispatchRequest,
): Promise<void> {
  await mkdir(sandboxDir, { recursive: true })
  const dispatchPath = path.join(sandboxDir, STUDIO_DISPATCH_FILENAME)
  const tmpPath = `${dispatchPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`
  await writeFile(tmpPath, `${JSON.stringify(dispatch, null, 2)}\n`, 'utf8')
  await renameWithRetry(tmpPath, dispatchPath)
}

async function writeQueuedSpecialistDispatchAtomic(
  sandboxDir: string,
  dispatch: StudioDispatchRequest,
): Promise<string> {
  const dispatchId = sanitizeSegment(
    dispatch.dispatchId ?? `dsp_${Date.now()}_${randomUUID().slice(0, 8)}`,
  )
  const dispatchPath = resolveSafeSandboxPath(
    sandboxDir,
    STUDIO_DISPATCHES_DIR,
    `${dispatchId}.json`,
  )
  await mkdir(path.dirname(dispatchPath), { recursive: true })
  const payload: StudioDispatchRequest = { ...dispatch, dispatchId }
  const tmpPath = `${dispatchPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`
  await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  await renameWithRetry(tmpPath, dispatchPath)
  return dispatchId
}

export interface ClaimedStudioDispatch {
  dispatch: StudioDispatchRequest
  dispatchId: string
  inflightPath: string
  requeuePath: string
}

/**
 * Atomically claim `<sandboxDir>/.ar-studio-dispatch.json` by renaming it to an inflight file,
 * ensuring any new dispatch written while the worker runs never collides with the active job.
 */
export async function claimStudioDispatchAtomic(
  sandboxDir: string,
): Promise<ClaimedStudioDispatch | null> {
  const dispatchPath = path.join(sandboxDir, STUDIO_DISPATCH_FILENAME)
  const inflightPath = path.join(sandboxDir, STUDIO_DISPATCH_INFLIGHT_FILENAME)
  try {
    await rename(dispatchPath, inflightPath)
  } catch {
    return null
  }

  try {
    const raw = await readFile(inflightPath, 'utf8')
    const dispatch = parseStudioDispatchContent(raw)
    if (!dispatch) {
      await rm(inflightPath, { force: true }).catch(() => {})
      return null
    }
    const dispatchId = sanitizeSegment(dispatch.dispatchId ?? 'default')
    return {
      dispatch: { ...dispatch, dispatchId },
      dispatchId,
      inflightPath,
      requeuePath: dispatchPath,
    }
  } catch {
    await rm(inflightPath, { force: true }).catch(() => {})
    return null
  }
}

export async function claimQueuedStudioDispatches(
  sandboxDir: string,
  options: {
    maxToClaim: number
    activeJobIds: ReadonlySet<string>
    canClaim?: (
      dispatch: StudioDispatchRequest,
      alreadyClaimed: readonly ClaimedStudioDispatch[],
    ) => boolean | Promise<boolean>
  },
): Promise<ClaimedStudioDispatch[]> {
  const claimed: ClaimedStudioDispatch[] = []
  if (options.maxToClaim <= 0) return claimed

  // 1. Legacy single-dispatch file (uses dispatchId 'default' unless overridden)
  if (!options.activeJobIds.has('default')) {
    const legacy = await claimStudioDispatchAtomic(sandboxDir)
    if (legacy) {
      if (options.canClaim && !(await options.canClaim(legacy.dispatch, claimed))) {
        await rename(legacy.inflightPath, legacy.requeuePath).catch(() => {})
      } else {
        claimed.push(legacy)
      }
    }
  }

  if (claimed.length >= options.maxToClaim) {
    return claimed
  }

  // 2. Parallel specialist queue under `.ar-studio-dispatches/*.json`
  const filenames = await listPendingQueuedDispatchFilenames(sandboxDir)
  if (filenames.length === 0) return claimed

  const inflightDir = path.join(sandboxDir, STUDIO_DISPATCHES_INFLIGHT_DIR)
  await mkdir(inflightDir, { recursive: true })

  for (const name of filenames) {
    if (claimed.length >= options.maxToClaim) break
    const srcPath = path.join(sandboxDir, STUDIO_DISPATCHES_DIR, name)
    const inflightPath = path.join(inflightDir, name)
    try {
      await rename(srcPath, inflightPath)
    } catch {
      continue
    }

    try {
      const raw = await readFile(inflightPath, 'utf8')
      const parsed = parseStudioDispatchContent(raw)
      if (!parsed) {
        await rm(inflightPath, { force: true }).catch(() => {})
        continue
      }
      const stem = name.replace(/\.json$/i, '')
      const dispatchId = sanitizeSegment(parsed.dispatchId ?? stem)
      if (options.activeJobIds.has(dispatchId) || claimed.some(c => c.dispatchId === dispatchId)) {
        // Already running with the same dispatchId; return to queue cleanly
        await rename(inflightPath, srcPath).catch(() => {})
        continue
      }
      const dispatchWithId = { ...parsed, dispatchId }
      if (options.canClaim && !(await options.canClaim(dispatchWithId, claimed))) {
        await rename(inflightPath, srcPath).catch(() => {})
        continue
      }
      claimed.push({
        dispatch: dispatchWithId,
        dispatchId,
        inflightPath,
        requeuePath: srcPath,
      })
    } catch {
      await rm(inflightPath, { force: true }).catch(() => {})
    }
  }

  return claimed
}

function isPrivateIpv4Tuple(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets
  if (a === 0) return true // 0.0.0.0/8
  if (a === 10) return true // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 CGNAT
  if (a === 127) return true // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12
  if (a === 192 && b === 0 && octets[2] === 0) return true // 192.0.0.0/24
  if (a === 192 && b === 0 && octets[2] === 2) return true // TEST-NET-1
  if (a === 192 && b === 168) return true // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18.0.0/15
  if (a === 198 && b === 51 && octets[2] === 100) return true // TEST-NET-2
  if (a === 203 && b === 0 && octets[2] === 113) return true // TEST-NET-3
  if (a >= 224) return true // multicast & reserved
  return false
}

export function isPublicIpAddress(ipRaw: string): boolean {
  const ip = ipRaw.trim().toLowerCase()
  const family = isIP(ip)
  if (family === 4) {
    const parts = ip.split('.').map(Number)
    if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) {
      return false
    }
    return !isPrivateIpv4Tuple(parts as [number, number, number, number])
  }
  if (family === 6) {
    const bare = ip.split('%')[0] ?? ip
    if (bare === '::' || bare === '::1') return false
    if (bare.startsWith('::ffff:')) {
      const tail = bare.slice(7)
      if (isIP(tail) === 4) {
        return isPublicIpAddress(tail)
      }
      const hexParts = tail.split(':')
      if (hexParts.length === 2) {
        const hi = Number.parseInt(hexParts[0]!, 16)
        const lo = Number.parseInt(hexParts[1]!, 16)
        if (Number.isFinite(hi) && Number.isFinite(lo)) {
          return !isPrivateIpv4Tuple([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff])
        }
      }
      return false
    }
    if (/^fe[89ab]/i.test(bare)) return false // fe80::/10 link-local
    if (/^f[cd]/i.test(bare)) return false // fc00::/7 unique local
    if (/^ff/i.test(bare)) return false // ff00::/8 multicast
    if (bare.startsWith('2001:db8:')) return false // documentation
    return true
  }
  return false
}

export async function validateBundleUrlSafe(
  rawUrl: string,
  lookupFn: (hostname: string) => Promise<Array<{ address: string; family: number }>> = (h) =>
    dnsLookup(h, { all: true }),
): Promise<URL> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`Invalid bundleRef URL: ${rawUrl}`)
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Unsafe bundleRef protocol "${parsed.protocol}": only https: is allowed`)
  }
  if (parsed.username || parsed.password) {
    throw new Error('bundleRef URL must not contain embedded credentials')
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.localdomain')
  ) {
    throw new Error(`Unsafe bundleRef hostname "${hostname}": local/internal hosts are blocked`)
  }
  if (isIP(hostname) !== 0) {
    if (!isPublicIpAddress(hostname)) {
      throw new Error(`Unsafe bundleRef IP address "${hostname}": non-public IP is blocked`)
    }
    return parsed
  }

  const resolved = await lookupFn(hostname)
  if (!Array.isArray(resolved) || resolved.length === 0) {
    throw new Error(`Unable to resolve bundleRef hostname "${hostname}"`)
  }
  for (const entry of resolved) {
    if (!isPublicIpAddress(entry.address)) {
      throw new Error(
        `Unsafe bundleRef DNS resolution for "${hostname}": resolved non-public IP ${entry.address}`,
      )
    }
  }
  return parsed
}

function normalizeSha256Checksum(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/^sha256:/, '')
  if (!/^[a-f0-9]{64}$/.test(cleaned)) {
    throw new Error(`Invalid SHA-256 checksum format: ${raw}`)
  }
  return cleaned
}

export async function fetchVerifiedBundleInstructions(input: {
  bundleRef?: string | null
  instructionsMarkdown?: string | null
  checksum?: string | null
  fetchImpl?: typeof fetch
  lookupFn?: (hostname: string) => Promise<Array<{ address: string; family: number }>>
}): Promise<{ markdown: string; sha256: string; source: 'inline' | 'bundleRef' } | null> {
  const expectedChecksum = input.checksum ? normalizeSha256Checksum(input.checksum) : null

  if (typeof input.instructionsMarkdown === 'string' && input.instructionsMarkdown.length > 0) {
    const bytes = Buffer.from(input.instructionsMarkdown, 'utf8')
    if (bytes.byteLength > MAX_PROFILE_BUNDLE_BYTES) {
      throw new Error(
        `Inline instructionsMarkdown exceeds ${MAX_PROFILE_BUNDLE_BYTES} bytes (${bytes.byteLength})`,
      )
    }
    const actualSha256 = createHash('sha256').update(bytes).digest('hex')
    if (expectedChecksum && actualSha256 !== expectedChecksum) {
      throw new Error(
        `Inline instructionsMarkdown checksum mismatch: expected ${expectedChecksum}, got ${actualSha256}`,
      )
    }
    return { markdown: input.instructionsMarkdown, sha256: actualSha256, source: 'inline' }
  }

  if (!input.bundleRef) {
    return null
  }

  const safeUrl = await validateBundleUrlSafe(input.bundleRef, input.lookupFn)
  const fetchImpl = input.fetchImpl ?? globalThis.fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15_000)
  timer.unref()

  let bytes: Uint8Array
  try {
    const response = await fetchImpl(safeUrl.toString(), {
      method: 'GET',
      redirect: 'error',
      signal: controller.signal,
    })
    if (!response.ok) {
      throw new Error(`bundleRef fetch failed with HTTP ${response.status}`)
    }
    const contentLengthHeader = response.headers.get('content-length')
    if (contentLengthHeader) {
      const declared = Number(contentLengthHeader)
      if (Number.isFinite(declared) && declared > MAX_PROFILE_BUNDLE_BYTES) {
        throw new Error(
          `bundleRef payload exceeds ${MAX_PROFILE_BUNDLE_BYTES} bytes (Content-Length=${declared})`,
        )
      }
    }
    if (!response.body) {
      const buf = new Uint8Array(await response.arrayBuffer())
      if (buf.byteLength > MAX_PROFILE_BUNDLE_BYTES) {
        throw new Error(`bundleRef payload exceeds ${MAX_PROFILE_BUNDLE_BYTES} bytes`)
      }
      bytes = buf
    } else {
      const reader = response.body.getReader()
      const chunks: Uint8Array[] = []
      let total = 0
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (value) {
            total += value.byteLength
            if (total > MAX_PROFILE_BUNDLE_BYTES) {
              throw new Error(`bundleRef payload exceeds ${MAX_PROFILE_BUNDLE_BYTES} bytes`)
            }
            chunks.push(value)
          }
        }
      } finally {
        reader.releaseLock()
      }
      const merged = new Uint8Array(total)
      let offset = 0
      for (const c of chunks) {
        merged.set(c, offset)
        offset += c.byteLength
      }
      bytes = merged
    }
  } finally {
    clearTimeout(timer)
  }

  const actualSha256 = createHash('sha256').update(bytes).digest('hex')
  if (expectedChecksum && actualSha256 !== expectedChecksum) {
    throw new Error(
      `bundleRef checksum mismatch: expected ${expectedChecksum}, got ${actualSha256}`,
    )
  }

  const markdown = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  return { markdown, sha256: actualSha256, source: 'bundleRef' }
}

async function probeFfmpegCandidate(candidate: string): Promise<boolean> {
  const hasSeparator = candidate.includes('/') || candidate.includes('\\')
  if (hasSeparator) {
    try {
      const info = await stat(candidate)
      if (!info.isFile()) return false
    } catch {
      return false
    }
  }
  return new Promise<boolean>((resolve) => {
    const child = spawn(candidate, ['-version'], {
      shell: shouldUseShellForBinary(candidate),
      stdio: 'ignore',
      windowsHide: true,
    })
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
      resolve(false)
    }, FFMPEG_PROBE_TIMEOUT_MS)
    timer.unref()
    child.once('error', () => {
      clearTimeout(timer)
      resolve(false)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      resolve(code === 0)
    })
  })
}

export async function resolveFfmpegBinary(
  env: Record<string, string | undefined> = process.env,
): Promise<string | null> {
  const candidates: string[] = []
  const customBin = env.AR_WATCH_FFMPEG_BIN?.trim()
  if (customBin) {
    candidates.push(customBin)
  }
  candidates.push('ffmpeg')
  if (process.platform === 'win32') {
    candidates.push('F:\\FFMpeg\\ffmpeg.exe')
  }
  const seen = new Set<string>()
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue
    seen.add(candidate)
    if (await probeFfmpegCandidate(candidate)) {
      return candidate
    }
  }
  return null
}

async function runFfmpegTranscodeToMp3(
  ffmpegBin: string,
  inputPath: string,
  outputPath: string,
): Promise<boolean> {
  const tmpPath = `${outputPath}.tmp.${process.pid}.${Date.now()}.mp3`
  const exitCode = await new Promise<number | null>((resolve) => {
    const child = spawn(
      ffmpegBin,
      ['-y', '-i', inputPath, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '32k', tmpPath],
      {
        shell: shouldUseShellForBinary(ffmpegBin),
        stdio: 'ignore',
        windowsHide: true,
      },
    )
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
      resolve(null)
    }, FFMPEG_TRANSCODE_TIMEOUT_MS)
    timer.unref()
    child.once('error', () => {
      clearTimeout(timer)
      resolve(null)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      resolve(code)
    })
  })

  if (exitCode !== 0) {
    await rm(tmpPath, { force: true }).catch(() => {})
    return false
  }
  try {
    const info = await stat(tmpPath)
    if (!info.isFile() || info.size <= 0) {
      await rm(tmpPath, { force: true }).catch(() => {})
      return false
    }
    await rename(tmpPath, outputPath)
    return true
  } catch {
    await rm(tmpPath, { force: true }).catch(() => {})
    return false
  }
}

async function fileExistsNonEmpty(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath)
    return info.isFile() && info.size > 0
  } catch {
    return false
  }
}

export async function prepareVoiceAttachmentsForTurn(input: {
  sandboxDir: string
  syncResult: Pick<SyncSandboxResult, 'downloaded' | 'skipped'>
  newCustomerEvents: readonly ProjectEvent[]
  ffmpegBin?: string | null
  env?: Record<string, string | undefined>
  onWarn?: (event: string, fields: Record<string, string | number | boolean | null | undefined>) => void
}): Promise<VoiceAttachmentPromptItem[]> {
  const byFileId = new Map<string, SyncStateFileEntry>()
  for (const entry of [...input.syncResult.downloaded, ...input.syncResult.skipped]) {
    byFileId.set(entry.fileId, entry)
  }

  let syncStateFilesCache: Record<string, SyncStateFileEntry> | null = null
  const getSyncStateFiles = async (): Promise<Record<string, SyncStateFileEntry>> => {
    if (syncStateFilesCache) return syncStateFilesCache
    try {
      const raw = await readFile(path.join(input.sandboxDir, '.ar-sync-state.json'), 'utf8')
      const parsed = JSON.parse(raw) as { files?: Record<string, SyncStateFileEntry> }
      syncStateFilesCache = parsed.files && typeof parsed.files === 'object' ? parsed.files : {}
    } catch {
      syncStateFilesCache = {}
    }
    return syncStateFilesCache
  }

  let resolvedFfmpeg: string | null | undefined = input.ffmpegBin
  const getFfmpeg = async (): Promise<string | null> => {
    if (resolvedFfmpeg === undefined) {
      resolvedFfmpeg = await resolveFfmpegBinary(input.env ?? process.env)
    }
    return resolvedFfmpeg
  }

  const results: VoiceAttachmentPromptItem[] = []

  for (const evt of input.newCustomerEvents) {
    if (evt.actor.role !== 'customer' || evt.payload.kind !== 'text') continue
    for (const att of evt.payload.attachments) {
      if (!isVoiceEventAttachment(att)) continue

      let originalPath: string | null = null
      const synced = byFileId.get(att.fileId)
      if (synced) {
        originalPath = synced.remotePath
          ? resolveSafeSandboxPath(input.sandboxDir, synced.area, synced.remotePath)
          : synced.localPath
      } else {
        const persisted = (await getSyncStateFiles())[att.fileId]
        if (persisted) {
          originalPath = persisted.remotePath
            ? resolveSafeSandboxPath(input.sandboxDir, persisted.area, persisted.remotePath)
            : persisted.localPath
        } else {
          const candidates = [
            resolveSafeSandboxPath(input.sandboxDir, 'inputs', `voice/${att.filename}`),
            resolveSafeSandboxPath(input.sandboxDir, 'inputs', att.filename),
          ]
          for (const candidate of candidates) {
            if (await fileExistsNonEmpty(candidate)) {
              originalPath = candidate
              break
            }
          }
        }
      }

      if (!originalPath) continue

      const ext = path.extname(originalPath).toLowerCase() || extFromAudioMime(att.mimeType)
      let localPath = originalPath
      let transcoded = false

      if (TRANSCODE_AUDIO_EXTENSIONS.has(ext)) {
        const voiceOutDir = path.join(input.sandboxDir, 'working', 'voice')
        const cachedMp3Path = path.join(voiceOutDir, `${sanitizeSegment(att.fileId)}.mp3`)
        if (await fileExistsNonEmpty(cachedMp3Path)) {
          localPath = cachedMp3Path
          transcoded = true
        } else {
          const ffmpeg = await getFfmpeg()
          if (ffmpeg) {
            await mkdir(voiceOutDir, { recursive: true })
            const ok = await runFfmpegTranscodeToMp3(ffmpeg, originalPath, cachedMp3Path)
            if (ok) {
              localPath = cachedMp3Path
              transcoded = true
            } else {
              input.onWarn?.('voice_transcode_fallback', {
                fileId: att.fileId,
                originalPath,
              })
            }
          }
        }
      }

      results.push({
        eventSeq: evt.seq,
        fileId: att.fileId,
        filename: att.filename,
        mimeType: att.mimeType,
        durationMs: att.durationMs,
        originalPath,
        localPath,
        transcoded,
      })
    }
  }

  return results
}

function collectFallbackVoiceAttachments(
  sandboxDir: string,
  syncResult: Pick<SyncSandboxResult, 'downloaded' | 'skipped'>,
  newCustomerEvents: readonly ProjectEvent[],
): VoiceAttachmentPromptItem[] {
  const byFileId = new Map<string, SyncStateFileEntry>()
  for (const entry of [...syncResult.downloaded, ...syncResult.skipped]) {
    byFileId.set(entry.fileId, entry)
  }
  const results: VoiceAttachmentPromptItem[] = []
  for (const evt of newCustomerEvents) {
    if (evt.actor.role !== 'customer' || evt.payload.kind !== 'text') continue
    for (const att of evt.payload.attachments) {
      if (!isVoiceEventAttachment(att)) continue
      const entry = byFileId.get(att.fileId)
      if (!entry) continue
      const resolvedPath = entry.remotePath
        ? resolveSafeSandboxPath(sandboxDir, entry.area, entry.remotePath)
        : entry.localPath
      results.push({
        eventSeq: evt.seq,
        fileId: att.fileId,
        filename: att.filename,
        mimeType: att.mimeType,
        durationMs: att.durationMs,
        originalPath: resolvedPath,
        localPath: resolvedPath,
        transcoded: false,
      })
    }
  }
  return results
}

function appendVoicePromptSection(
  lines: string[],
  voiceAttachments: readonly VoiceAttachmentPromptItem[],
  includeWorkerHandoffRule: boolean,
): void {
  if (voiceAttachments.length === 0) return
  lines.push('')
  lines.push('## Voice Messages Attached (ACTION REQUIRED)')
  for (const v of voiceAttachments) {
    const durationText =
      v.durationMs !== undefined
        ? `${Math.max(1, Math.round(v.durationMs / 1000))}s (${v.durationMs}ms)`
        : 'unknown'
    const transcodeNote = v.transcoded ? ', transcoded=.mp3' : ''
    lines.push(
      `- Event #${v.eventSeq}: \`${v.localPath}\` (filename=${v.filename}, duration=${durationText}${transcodeNote})`,
    )
  }
  lines.push(
    '- **MUST LISTEN BEFORE REPLYING**: You MUST call `read_file` on each local audio file path above BEFORE sending any reply to the customer.',
  )
  lines.push(
    '- Understand the customer\'s spoken intent and reply directly and concisely in plain, natural Chinese (or the customer\'s language), summarizing the concrete facts you heard and giving clear next steps — no sales clichés or generic customer-service greetings.',
  )
  lines.push(
    '- Never fabricate or guess spoken content if an audio file is silent, inaudible, or corrupted — state plainly what could not be heard and ask the customer to re-record or type it.',
  )
  if (includeWorkerHandoffRule) {
    lines.push(
      '- **Worker Voice Context Handoff**: Whenever you write `.ar-studio-dispatch.json` (`summary`) or append to `.ar-studio-notes.md`, you MUST include a clear summary/transcript of the customer\'s spoken requirements from the voice message(s) so the Background Studio Worker has full context.',
    )
  }
}

export function isExplicitArtifactEditOrAnalysisDirective(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false

  const pureGreetingOrStatus =
    /^(你好|您好|谢谢|多谢|感谢|在吗|进度怎么样[？?]?|好了吗[？?]?|怎么收费[？?]?|多少钱[？?]?|hi|hello|thanks|thank you)[!！。.~～?？\s]*$/i
  if (pureGreetingOrStatus.test(trimmed)) {
    return false
  }

  const directivePattern =
    /(修改|调整|改写|重写|补充|完善|增加|新增|删除|去掉|替换|优化|重构|拆分|合并|编制|起草|撰写|生成|制定|分析|拆解|审阅|核对|核实|润色|更新|重新组织|结构调整|调整结构|章节调整|目录调整|\b(revise|rewrite|restructure|edit|draft|modify|replace|update\s+section|add\s+section|remove\s+section|analyze|review\s+and\s+revise)\b)/i

  const textOnlyDisclaimer =
    /(只需文字解答|仅文字回复|仅文字解答|只文字回复|只做文字解答|文字解答即可|文字回复即可|纯咨询)/i
  const contrastivePositiveEdit =
    /(?:但|但是|不过|而是|只要|只把|请帮我|麻烦).{0,20}(?:修改|调整|改写|重写|补充|完善|增加|新增|删除|去掉|替换|优化|重构|生成|更新|revise|rewrite|edit)/i
  if (textOnlyDisclaimer.test(trimmed) && !contrastivePositiveEdit.test(trimmed)) {
    return false
  }

  // Split into sentence/clause segments (preserving trailing ?/？) so a negated clause like
  // "不需要修改第1章，但请帮我修改第3章的报价表。" still detects the positive edit clause.
  const rawClauses = trimmed
    .split(/(?<=[，,。；;！？!?])|\n+/)
    .map((s) => s.trim())
    .filter(Boolean)
  const clauses = rawClauses.length > 0 ? rawClauses : [trimmed]

  const negativeEditClausePattern =
    /(?:不需要|暂不需要|无需|不用|不必|无须|不要|暂不|先不)(?:再)?(?:修改|改写|改动|改稿|调整|生成|制作)|(?:不用|无需|不)改稿|(?:不|不用|无需)改文档/i
  const pricingOrFeeMetaQuestion =
    /(怎么收费|怎么计费|如何收费|如何计费|怎么算|如何算|多少钱|收费标准|要付费|另收费|额外收费|收费吗|扣费|价格|how much|what does it cost)/i
  const howToQuestionPattern =
    /(?:(?:如何|怎么|怎样).{0,20}(?:修改|调整|改写|重写|补充|完善|删除|去掉|替换|导出|下载|保存|使用|操作|查看|打开|上传|计费|收费|算|生成)|\b(?:how\s+to\s+(?:export|download|use|edit|modify)|how\s+do\s+i)\b)/i
  const statusOrChecklistQuestionPattern =
    /(?:工作时间|营业时间|几点到几点|什么时候|方便吗|可以吗|行吗|支持吗|能导出吗|能修改吗|可以修改吗|能改吗|可以改吗|主要应?核对哪些|需要核对哪些|应该核对哪些|核对哪些要素|有哪些要素|注意什么|有哪些注意事项|什么意思|怎么回事|为什么还没|怎么还没|还没更新|进度怎样|进度怎么样|一般怎么|通常怎么|通常是怎样|是怎么.*的|是如何.*的|怎么工作的|什么原理|\b(?:when\s+will|why\s+hasn't|why\s+has\s+it\s+not|how\s+does\s+.*\s+generate)\b)/i
  const capabilityQuestionSuffix =
    /(?:能|可以|能不能|可不可以|是否可以|是否能)[^，,。；;]{0,20}(?:修改|调整|改写|重写|补充|导出|下载|删除|替换|生成|改)[^，,。；;]{0,8}(?:吗|嘛|么)[？?]?$/i
  const directPoliteEditInQuestion =
    /(?:请(?!问)|帮我|帮忙|麻烦|请您(?!问)|请你(?!问))\s*(?:把|将|修改|调整|改写|重写|补充|完善|更新|删除|替换|生成)/
  const hasDirectImperativePrefix =
    /(?:请(?!问)|帮我|帮忙|麻烦|请您(?!问)|请你(?!问)|(?:^|[，,。；;\s])(?!.*(?:如何|怎么|怎样|能否|可以|能不能).{0,6}(?:把|将))(?:把|将)|按要求|根据.*(?:修改|调整|补充|生成|改写|重写)|重新(?:撰写|生成|整理|编写|修改)|立即|马上)/

  for (const rawClause of clauses) {
    const clause = rawClause
      .replace(/^(?:但|但是|不过|可是|然而|而是|另外|顺便|还有|只要|只把|只要把|只要将)\s*/, '')
      .trim()
    if (!clause) continue

    if (negativeEditClausePattern.test(clause)) {
      continue
    }
    if (pricingOrFeeMetaQuestion.test(clause)) {
      continue
    }
    if (howToQuestionPattern.test(clause) && !hasDirectImperativePrefix.test(clause)) {
      continue
    }
    if (statusOrChecklistQuestionPattern.test(clause) && !directPoliteEditInQuestion.test(clause)) {
      continue
    }
    if (capabilityQuestionSuffix.test(clause) && !directPoliteEditInQuestion.test(clause)) {
      continue
    }
    if (
      /^如果.*(?:怎么|多少|要|会|吗|[？?]$)/.test(clause) &&
      !hasDirectImperativePrefix.test(clause)
    ) {
      continue
    }

    if (clause.includes('【引用修订】') || clause.includes('【引用共享空间】')) {
      return true
    }
    if (directivePattern.test(clause)) {
      return true
    }
  }

  return false
}

export function sanitizeWatchCustomerSummary(
  raw: string | null | undefined,
  specialistLabel?: string,
  specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[],
): string {
  if (!raw) return ''
  let text = String(raw).trim()
  if (!text) return ''

  // Strip duplicate leading [Role] / [QA Round N Rewrite] tags and internal taskType prefixes
  text = text.replace(/^\[(?:QA\s+Round\s+\d+\s+Rewrite|[^\]]{1,40})\]\s*/i, '')
  text = text.replace(/^(?:analyze|draft|revise|propose_vault|assemble|custom)\s*[:：]\s*/i, '')
  if (specialistLabel) {
    const escapedLabel = specialistLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    text = text.replace(new RegExp(`^${escapedLabel}\\s*[:：]?\\s*`), '')
  }

  // Map internal Wave / Safety-net English dispatch boilerplate to clean customer-facing Chinese
  if (/^Wave\s+[A-Za-z0-9_-]+\s+specialists\s+completed/i.test(text)) {
    return '各专才已完成协作，正在合并成果并生成交付版本'
  }
  if (/^Review\s+Phase-1\s+specialist\s+outputs/i.test(text)) {
    return '正在复核各专才产出质量与一致性'
  }
  if (/^Safety-net\s+dispatch:\s*customer\s+approved/i.test(text)) {
    return '已确认方案，正在推进正式成果制作与交付'
  }
  if (/^Safety-net\s+dispatch:\s*customer\s+requested\s+revisions\s+on\s+deliverable_bundle/i.test(text)) {
    const match = text.match(/requested changes:\s*(.+)$/i)
    text = match?.[1] ? `根据修改意见修订交付成果：${match[1]}` : '正在根据修改意见修订交付成果'
  } else if (/^Safety-net\s+dispatch:\s*customer\s+requested\s+revisions\s+on\s+approval_gate/i.test(text)) {
    const match = text.match(/requested outline adjustments:\s*(.+)$/i)
    text = match?.[1] ? `根据调整意见更新方案大纲：${match[1]}` : '正在根据调整意见更新方案大纲'
  } else if (/^Safety-net\s+annotation\s+teamwork\s+dispatch/i.test(text)) {
    const match = text.match(/\):\s*(.+)$/)
    const detail = match?.[1] && !/Address customer annotations/i.test(match[1]) ? match[1] : ''
    text = detail ? `正在处理文稿批注修订：${detail}` : '正在处理文稿批注并生成修订版本'
  } else if (/^Safety-net\s+dispatch:\s*customer\s+uploaded\s+project\s+materials/i.test(text)) {
    const filesMatch = text.match(/project\s+materials\s*\(([^)]+)\)/i)
    const noteMatch = text.match(/Customer note:\s*(.+)$/i)
    const parts: string[] = []
    if (filesMatch?.[1]) parts.push(`已接收项目资料（${filesMatch[1]}），正在分析整理`)
    else parts.push('已接收项目资料，正在分析整理')
    if (noteMatch?.[1]) parts.push(noteMatch[1])
    text = parts.join('：')
  } else if (/^Safety-net\s+artifact\s+edit\s+dispatch/i.test(text)) {
    text = text.replace(
      /^Safety-net\s+artifact\s+edit\s+dispatch(?:\s*:\s*customer\s+requested[^—–-]*)?\s*[—–:-]\s*/i,
      '',
    )
  } else {
    text = text
      .replace(/\bSafety-net[^:：\n]*[:：]\s*(?:customer\s+requested[^—–\n-]*[—–-]\s*)?/gi, '')
      .replace(/\bSafety-net[^:：\n]*[:：]?[ \t]*/gi, '')
  }

  // Strip redundant parenthesized raw role slugs before mapping standalone role IDs
  text = text.replace(/[ \t]*\(\s*`[a-z][a-z0-9_-]*`\s*\)/g, '')

  // Unwrap markdown links pointing to local AgentTeam/file paths, then strip bare local paths & internal prefixes
  text = text
    .replace(/\[([^\]]+)\]\((?:file:\/\/\/[^)\s]+|[A-Za-z]:[/\\]AgentTeam[^)\s]+)\)/gi, '$1')
    .replace(/file:\/\/\/[^\s)\]>]+/gi, '')
    .replace(/[A-Za-z]:[/\\]AgentTeam[^\s)\]>]+/gi, '')
    .replace(/\bWave\s+[A-Za-z0-9_-]+\b[ \t]*/gi, '')
    .replace(/\bworking\/specialists\/[A-Za-z0-9_/-]*/gi, '协作草稿')
    .replace(/\bworking\/specialists\/?/gi, '协作草稿')
    .replace(/\bdeliverables\/(?:v\d+\.\d+\/)?/gi, '')
    .replace(/\binputs\/(?:voice\/)?/gi, '')
    .replace(/\bworking\/(?=[A-Za-z0-9_.-])/gi, '')
    .replace(/\bv\d+\.\d+\/(?=\S)/gi, '')
    .replace(/\bcontainer_[a-z_]+\b/gi, '')
    .replace(/\bfil_[a-zA-Z0-9-]+\b/g, '当前文档')
    .replace(/\bann_[a-zA-Z0-9-]+\b/g, '')
    .replace(/\.(?:markdown|md)(?=$|[\s》」』)）"'`\]，,。.;；:：!?！？])/gi, '')
    .replace(/\(?creditHoldId=[a-zA-Z0-9_-]+\)?/gi, '')
    .replace(/\(?revision[ \t]+creditHoldId=[a-zA-Z0-9_-]+\)?/gi, '')
    .replace(/\b(?:card|hold)[ \t]+(?:crd|hld)_[a-zA-Z0-9_-]+\b/gi, '')
    .replace(/\b(?:crd|hld)_[a-zA-Z0-9_-]+\b/g, '')
    .replace(/[（(][^()（）\n]*(?:内测(?:体验)?期[^()（）\n]*免费|免费[ \t]*¥0)[^()（）\n]*[)）]/g, '')
    .replace(/(?:当前)?内测(?:体验)?期(?:内)?(?:初稿[、，,与和]?修改[、，,与和]?验收)?(?:全部)?(?:免费[ \t]*(?:¥0)?|¥0)/g, '')
    .replace(/免费[ \t]*¥0/g, '')

  // Map raw role slugs and deliverable role enums to clean Chinese display labels
  const roleMap = new Map<string, string>()
  for (const s of [
    ...DEFAULT_GENERIC_SPECIALISTS,
    ...(BID_DELIVERY_RECIPE_V1.agentProfile?.specialists ?? []),
    ...(specialists ?? []),
  ]) {
    roleMap.set(s.id, s.label)
  }
  for (const [roleId, roleLabel] of roleMap.entries()) {
    const escapedId = roleId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    text = text.replace(new RegExp(`\`?\\b${escapedId}\\b\`?`, 'g'), roleLabel)
  }
  text = text
    .replace(/`?\bprimary_deliverable\b`?/g, '主交付文件')
    .replace(/`?\bqa_report\b`?/g, '质量核验报告')

  // Clean empty parentheses and whitespace while preserving line breaks (\n)
  text = text
    .replace(/\([ \t]*\)|（[ \t]*）/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^[ \t·•，,、。.;；:：-]+|[ \t·•，,、;；-]+$/g, '')
    .trim()

  return text
}

/**
 * Minimal deterministic safety-net detector: ONLY handles explicit structured `card_response`
 * workflow transitions (`approval_gate` approved/revision, `deliverable_bundle` `request_changes`).
 * Fragile keyword-guessing heuristics and raw annotation/file auto-dispatches have been removed
 * in favor of native CLI Agent judgment and explicit staged-context submission.
 */
export function detectSafetyNetDispatch(
  newCustomerEvents: readonly ProjectEvent[],
  options?: {
    project?: Pick<Project, 'workflowMode'> & Partial<Pick<Project, 'uploadUnlocked'>>
    hasNonVoiceInputs?: boolean
    hasDeliverableOrWorkingArtifacts?: boolean
    workerRunningNow?: boolean
  },
): StudioDispatchRequest | null {
  for (let i = newCustomerEvents.length - 1; i >= 0; i -= 1) {
    const evt = newCustomerEvents[i]
    if (!evt || evt.actor.role !== 'customer') continue
    const p = evt.payload
    if (p.kind !== 'card_response') continue

    if (p.cardType === 'approval_gate' && p.action === 'approve') {
      if (options?.project?.workflowMode === 'consult' && !options.hasNonVoiceInputs) {
        continue
      }
      const holdNote = p.creditHoldId ? ` (creditHoldId=${p.creditHoldId})` : ''
      const commentNote = p.comment ? ` — customer note: ${p.comment}` : ''
      return {
        taskType: 'draft',
        summary: `Customer approved approval_gate card ${p.cardId}${holdNote}${commentNote}. Proceed with deliverable production and publish via container_publish_deliverables.`,
        requestedAt: new Date().toISOString(),
        triggerEventSeqs: [evt.seq],
        source: 'safety_net',
      }
    }

    if (p.cardType === 'deliverable_bundle' && p.action === 'request_changes') {
      const holdNote = p.creditHoldId ? ` (revision creditHoldId=${p.creditHoldId})` : ''
      const attachNote =
        p.attachmentFileIds && p.attachmentFileIds.length > 0
          ? ` (attachments: ${p.attachmentFileIds.join(', ')})`
          : ''
      const commentNote = p.comment ? ` — requested changes: ${p.comment}` : ''
      return {
        taskType: 'revise',
        summary: `Customer requested revisions on deliverable_bundle card ${p.cardId}${holdNote}${attachNote}${commentNote}. Execute revisions and publish updated deliverables.`,
        requestedAt: new Date().toISOString(),
        triggerEventSeqs: [evt.seq],
        source: 'safety_net',
      }
    }

    if (p.cardType === 'approval_gate' && p.action === 'request_revision') {
      const commentNote = p.comment ? ` — requested outline adjustments: ${p.comment}` : ''
      return {
        taskType: 'revise',
        summary: `Customer requested revisions on approval_gate card ${p.cardId}${commentNote}. Update plan/scope and post revised approval_gate.`,
        requestedAt: new Date().toISOString(),
        triggerEventSeqs: [evt.seq],
        source: 'safety_net',
      }
    }
  }

  return null
}

export function formatEventForPrompt(event: ProjectEvent): string {
  const header = `- Event #${event.seq} (${event.createdAt}) by ${event.actor.role}:${event.actor.id}`
  const p = event.payload
  if (p.kind === 'text') {
    const attachNote =
      p.attachments.length > 0
        ? `\n  Attachments: ${p.attachments.map(a => `${a.filename} (${a.fileId}, kind=${a.kind ?? 'file'}${a.durationMs !== undefined ? `, durationMs=${a.durationMs}` : ''}, ${a.bytes} bytes)`).join(', ')}`
        : ''
    const meta = p.meta && typeof p.meta === 'object' ? (p.meta as Record<string, unknown>) : null
    const stagedAnns = Array.isArray(meta?.stagedAnnotationIds)
      ? (meta!.stagedAnnotationIds as unknown[]).filter((v): v is string => typeof v === 'string' && v.length > 0)
      : []
    const stagedFiles = Array.isArray(meta?.stagedFileIds)
      ? (meta!.stagedFileIds as unknown[]).filter((v): v is string => typeof v === 'string' && v.length > 0)
      : []
    const stagedNoteParts: string[] = []
    if (stagedAnns.length > 0) {
      stagedNoteParts.push(
        `\n  StagedAnnotationIds (${stagedAnns.length}): ${JSON.stringify(stagedAnns)} — inspect via container_list_annotations and resolve via container_resolve_annotations`,
      )
    }
    if (stagedFiles.length > 0) {
      stagedNoteParts.push(
        `\n  StagedFileIds (${stagedFiles.length}): ${JSON.stringify(stagedFiles)} — inspect via container_space_read (or container_space_fetch_local for binaries)`,
      )
    }
    return `${header} [text]\n  ${p.body.replace(/\r?\n/g, '\n  ')}${attachNote}${stagedNoteParts.join('')}`
  }
  if (p.kind === 'card_response') {
    const parts: string[] = [
      `${header} [card_response] cardId=${p.cardId} cardType=${p.cardType} action=${p.action}`,
    ]
    if (p.comment) parts.push(`  Comment: ${p.comment}`)
    if (p.values && Object.keys(p.values).length > 0) {
      parts.push(`  Values: ${JSON.stringify(p.values)}`)
    }
    if (p.approvedItemIds && p.approvedItemIds.length > 0) {
      parts.push(`  ApprovedItemIds: ${JSON.stringify(p.approvedItemIds)}`)
    }
    if (p.attachmentFileIds && p.attachmentFileIds.length > 0) {
      parts.push(`  AttachmentFileIds: ${JSON.stringify(p.attachmentFileIds)}`)
    }
    if (p.chargedCredits !== undefined) {
      parts.push(`  ChargedCredits: ${p.chargedCredits}`)
    }
    if (p.creditHoldId) {
      parts.push(`  CreditHoldId: ${p.creditHoldId}`)
    }
    if (p.vaultCommitIds && p.vaultCommitIds.length > 0) {
      parts.push(`  VaultCommitIds: ${JSON.stringify(p.vaultCommitIds)}`)
    }
    return parts.join('\n')
  }
  if (p.kind === 'milestone') {
    return `${header} [milestone] stage=${p.stageId} status=${p.status} label=${p.label}`
  }
  if (p.kind === 'annotation') {
    const loc = p.anchor.locator
    const parts = [
      `${header} [annotation] annotationId=${p.annotationId} preset=${p.presetId} (${p.presetLabel}) intent=${p.intent} status=${p.status}`,
      `  Target: ${p.anchor.targetKind}:${p.anchor.targetId} (locatorKind=${loc.kind})`,
    ]
    if (loc.sectionTitle) parts.push(`  Section: ${loc.sectionTitle}`)
    if (loc.page !== undefined) parts.push(`  Page: ${loc.page}`)
    if (loc.cellRef) parts.push(`  CellRef: ${loc.cellRef}`)
    if (loc.exact) parts.push(`  Quoted: ${loc.exact.replace(/\r?\n/g, ' ')}`)
    if (p.comment) parts.push(`  Comment: ${p.comment.replace(/\r?\n/g, ' ')}`)
    return parts.join('\n')
  }
  if (p.kind === 'annotation_batch') {
    const parts = [
      `${header} [annotation_batch] batchId=${p.batchId} count=${p.annotationIds.length} annotationIds=${JSON.stringify(p.annotationIds)}`,
    ]
    if (p.triageDecision) parts.push(`  TriageDecision: ${p.triageDecision}`)
    if (p.summary) parts.push(`  Summary: ${p.summary.replace(/\r?\n/g, ' ')}`)
    return parts.join('\n')
  }
  if (p.kind === 'annotation_resolution') {
    const parts = [
      `${header} [annotation_resolution] status=${p.status} annotationIds=${JSON.stringify(p.annotationIds)}`,
    ]
    if (p.triageDecision) parts.push(`  TriageDecision: ${p.triageDecision}`)
    if (p.specialistRole) parts.push(`  SpecialistRole: ${p.specialistRole}`)
    if (p.note) parts.push(`  Note: ${p.note.replace(/\r?\n/g, ' ')}`)
    return parts.join('\n')
  }
  if (p.kind === 'coordinator_receipt') {
    return `${header} [coordinator_receipt] stage=${p.stage}${p.summary ? ` summary=${p.summary}` : ''}`
  }
  if (p.kind === 'team_activity') {
    return `${header} [team_activity] role=${p.agentRole} status=${p.status} summary=${p.summary}`
  }
  if (p.kind === 'agent_handoff') {
    return `${header} [agent_handoff] ${p.fromRole} -> ${p.toRole}: ${p.reason}`
  }
  if (p.kind === 'agent_challenge') {
    return `${header} [agent_challenge] challenger=${p.challengerRole} target=${p.targetRole} outcome=${p.outcome} round=${p.round} issue=${p.issueSummary}`
  }
  if (p.kind === 'canvas_activity') {
    return `${header} [canvas_activity] role=${p.agentRole} action=${p.action}${p.filename ? ` file=${p.filename}` : ''}`
  }
  if (p.kind === 'file_updated') {
    return `${header} [file_updated] fileId=${p.fileId} filename=${p.filename}${p.version ? ` version=${p.version}` : ''}`
  }
  if (p.kind === 'signal_received') {
    return [
      `${header} [signal_received] eventType=${p.eventType} severity=${p.severity} subject=${p.subject} dedupeKey=${p.dedupeKey} traceId=${p.traceId} caseId=${p.caseId} coalesced=${p.coalesced} occurrenceCount=${p.occurrenceCount}`,
      `  Payload: ${JSON.stringify(p.payload)}`,
    ].join('\n')
  }
  if (p.kind === 'subagent_tree') {
    return `${header} [subagent_tree] root=${p.rootConversationId} tier=${p.tier} totalNodes=${p.totalNodes} truncated=${p.truncated}`
  }
  return `${header} [card] cardId=${p.cardId} type=${p.card.type} status=${p.status}`
}

function appendContainerContextLines(lines: string[], container: ContainerDefinition): void {
  lines.push('')
  lines.push('## Container Definition Context')
  lines.push(`- Container: ${container.name} (\`${container.id}\` v${container.version})`)
  lines.push(`- Description: ${container.description}`)
  if (container.branding.locale) {
    lines.push(`- Locale: ${container.branding.locale}`)
  }
  if (container.stages.length > 0) {
    lines.push(
      `- Workflow Stages: ${container.stages.map(s => `${s.id} (${s.label})`).join(' -> ')}`,
    )
  }
  if (container.pricingPolicy) {
    const pp = container.pricingPolicy
    lines.push(
      `- Pricing Policy: billingMode=${pp.billingMode}, ${pp.creditsPerYuan} credits = 1 ${pp.currency}, holdOnApprovalGate=${pp.holdOnApprovalGate}, settleOnDeliverablePublish=${pp.settleOnDeliverablePublish}`,
    )
    if (pp.usageQuota?.enabled) {
      const uq = pp.usageQuota
      lines.push(
        `- Usage Quota: includedTokensPerProject=${uq.includedTokensPerProject}, overageMode=${uq.overageMode}, overageRate=${uq.overageCreditsPerUnit} credits / ${uq.overageUnitTokens} billable tokens`,
      )
    }
    if (pp.monthlyPlans && pp.monthlyPlans.length > 0) {
      lines.push(
        `- Monthly Pass Plans: ${pp.monthlyPlans.map((p) => `${p.label} (¥${(p.priceCredits / pp.creditsPerYuan).toFixed(0)} / ${p.monthlyTokens.toLocaleString('en-US')} tokens)`).join('; ')}`,
      )
    }
    if (pp.outcomeFees && pp.billingMode !== 'payg') {
      const of = pp.outcomeFees
      lines.push(
        `- Outcome Fees: analysis=${of.analysisCredits}, initialDraft=${of.initialDraftCredits}, includedFreeRevisions=${of.includedFreeRevisions}, revisionRequest=${of.revisionRequestCredits}, finalAcceptance=${of.finalAcceptanceCredits}`,
      )
    }
  }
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
  }

export interface StarterTemplateContextInfo {
  templateId: string | null
  templateTitle: string | null
  fileId: string | null
  filename: string
  versionLabel: string
  relativeSandboxPath: string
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

function appendStarterTemplatePromptSection(
  lines: string[],
  project: Pick<Project, 'intakeData'>,
  lane: WatchLane,
): void {
  const info = extractStarterTemplateInfo(project)
  if (!info) return
  lines.push('')
  lines.push('## Starter Template Context (IMPORTANT)')
  lines.push(
    `- This project started from real starter template \`${info.filename}\` (\`${info.versionLabel}\`${info.templateTitle ? ` · ${info.templateTitle}` : ''}), already open in the customer's right-hand Document Canvas and synced locally at \`${info.relativeSandboxPath}\`.`,
  )
  if (lane === 'worker') {
    lines.push(
      `- Read \`${info.relativeSandboxPath}\` first as your authoritative baseline structure. Incorporate the customer's provided details, uploaded RFP/files, voice summaries, and quoted edits, replacing every applicable \`[待替换：...]\` placeholder cleanly with concrete project-specific content.`,
    )
    lines.push(
      `- Publish the customized deliverable as \`v1.0\` under \`deliverables/v1.0/${info.filename}\` (preserving the exact same base filename \`${info.filename}\` so the customer sees exact \`${info.versionLabel} → v1.0\` improvements in Version Diff!).`,
    )
  } else {
    lines.push(
      `- The customer has already seen the proactive template guide pointing out \`[待替换：...]\` placeholders and inviting them to upload materials, speak/type project specifics, or click/quote placeholders directly from the open template. Do NOT repeat a generic welcome greeting.`,
    )
    lines.push(
      `- Guide them naturally to provide any missing project details (or analyze their uploaded RFP/files/quotes) and dispatch heavy drafting/revision to the Background Studio Team so they replace \`[待替换：...]\` placeholders cleanly when drafting \`v1.0\` (enabling exact \`${info.versionLabel} → v1.0\` Version Diff in the Document Canvas).`,
    )
  }
}

function isInternalOrVoiceSyncEntry(entry: SyncStateFileEntry): boolean {
  const normalizedRemote = entry.remotePath.replace(/\\/g, '/')
  const base = path.posix.basename(normalizedRemote)
  const localBase = path.basename(entry.localPath)
  if (base.startsWith('.ar-') || localBase.startsWith('.ar-')) {
    return true
  }
  if (normalizedRemote.split('/').some((seg) => seg.startsWith('.ar-'))) {
    return true
  }
  if (
    entry.area === 'working' &&
    (normalizedRemote.startsWith('specialists/') ||
      normalizedRemote.includes('/specialists/') ||
      normalizedRemote.startsWith('voice/') ||
      normalizedRemote.includes('/voice/'))
  ) {
    return true
  }
  const lowerRemote = normalizedRemote.toLowerCase()
  if (
    entry.area === 'inputs' &&
    (lowerRemote.startsWith('voice/') || lowerRemote.includes('/voice/')) &&
    (READ_FILE_AUDIO_EXTENSIONS.has(path.posix.extname(lowerRemote)) ||
      TRANSCODE_AUDIO_EXTENSIONS.has(path.posix.extname(lowerRemote)))
  ) {
    return true
  }
  return false
}

export function appendWorkspaceSpaceMapSection(
  lines: string[],
  syncResult: Pick<
    PromptSyncResult,
    'downloaded' | 'skipped' | 'sharedStudioCount' | 'sharedCustomerCount' | 'sharedFiles' | 'cloudMode'
  >,
): void {
  const studioCount = syncResult.sharedStudioCount ?? 0
  const customerCount = syncResult.sharedCustomerCount ?? 0
  const sharedList = syncResult.sharedFiles ?? []
  const isCloudMode = Boolean(syncResult.cloudMode)

  const seenKeys = new Set<string>()
  const projectFiles: SyncStateFileEntry[] = []
  for (const entry of [...(syncResult.downloaded ?? []), ...(syncResult.skipped ?? [])]) {
    if (isInternalOrVoiceSyncEntry(entry)) continue
    const dedupKey = isCloudMode ? `${entry.fileId}:${entry.area}:${entry.remotePath}` : path.normalize(entry.localPath)
    if (seenKeys.has(dedupKey)) continue
    seenKeys.add(dedupKey)
    projectFiles.push(entry)
  }

  if (
    studioCount === 0 &&
    customerCount === 0 &&
    sharedList.length === 0 &&
    projectFiles.length === 0
  ) {
    return
  }

  const studioFiles = sharedList.filter((f) => f.scope === 'shared_studio')
  const customerFiles = sharedList.filter((f) => f.scope === 'shared_customer')
  const inputsFiles = projectFiles.filter((f) => f.area === 'inputs')
  const workingFiles = projectFiles.filter((f) => f.area === 'working')
  const deliverablesFiles = projectFiles.filter((f) => f.area === 'deliverables')

  lines.push('')
  lines.push(isCloudMode ? '## Cloud Space Map (MCP Direct Access)' : '## Workspace Space Map (Dual-Layer Spaces)')

  const fmtProjFile = (prefix: string, f: SyncStateFileEntry) => {
    const cleanRemote = f.remotePath.replace(/\\/g, '/')
    return isCloudMode
      ? `  - \`${prefix}/${cleanRemote}\` (fileId=\`${f.fileId}\`, ${f.bytes} bytes)`
      : `  - \`${prefix}/${cleanRemote}\` (${f.bytes} bytes, localPath=\`${f.localPath}\`)`
  }

  if (inputsFiles.length > 0) {
    lines.push(
      `- \`inputs/\` (项目资料，共 ${inputsFiles.length} 个文件${isCloudMode ? ' — use container_space_read / container_space_fetch_local' : ''})`,
    )
    for (const f of inputsFiles.slice(0, 40)) {
      lines.push(fmtProjFile('inputs', f))
    }
  } else {
    lines.push('- `inputs/` (项目资料，当前暂无文件)')
  }

  if (workingFiles.length > 0) {
    lines.push(`- \`working/\` (工作草稿，共 ${workingFiles.length} 个文件)`)
    for (const f of workingFiles.slice(0, 30)) {
      lines.push(fmtProjFile('working', f))
    }
  }

  if (deliverablesFiles.length > 0) {
    lines.push(`- \`deliverables/\` (交付成果，共 ${deliverablesFiles.length} 个文件)`)
    for (const f of deliverablesFiles.slice(0, 30)) {
      lines.push(fmtProjFile('deliverables', f))
    }
  }

  if (studioCount > 0 || studioFiles.length > 0) {
    lines.push(`- \`shared/studio/\` (工作室规范，只读参考，共 ${studioCount || studioFiles.length} 个文件)`)
    for (const f of studioFiles.slice(0, 20)) {
      lines.push(
        `  - \`shared/studio/${f.remotePath}\` (${isCloudMode ? `fileId=\`${f.fileId}\`, ` : ''}${f.bytes} bytes${f.description ? ` · ${f.description}` : ''})`,
      )
    }
  }

  if (customerCount > 0 || customerFiles.length > 0) {
    lines.push(`- \`shared/customer/\` (客户跨项目共享空间，共 ${customerCount || customerFiles.length} 个文件)`)
    for (const f of customerFiles.slice(0, 30)) {
      lines.push(
        `  - \`shared/customer/${f.remotePath}\` (${isCloudMode ? `fileId=\`${f.fileId}\`, ` : ''}${f.bytes} bytes${f.description ? ` · ${f.description}` : ''})`,
      )
    }
  }

  if (isCloudMode) {
    lines.push(
      '- Cloud-First MCP Access: use `container_space_list`, `container_space_read`, `container_space_write`, `container_space_patch` directly on cloud files; use `container_space_fetch_local` ONLY for large binary or media files.',
    )
  } else {
    lines.push(
      '- Note: All synced files above are present locally inside this sandbox directory and can be inspected via `read_file` or Cloud Space MCP tools.',
    )
  }
}

export function buildWatchPrompt(input: {
  container: ContainerDefinition | null
  project: Project
  sandboxDir: string
  syncResult: PromptSyncResult
  reason: 'new_project' | 'customer_events'
  newCustomerEvents: ProjectEvent[]
  conversationId: string | null
  priorHandledSeq: number
  customInstructions: string | null
  voiceAttachments?: VoiceAttachmentPromptItem[]
}): string {
  const lines: string[] = []
  const isResuming = Boolean(input.conversationId)
  const voiceAttachments =
    input.voiceAttachments ??
    collectFallbackVoiceAttachments(input.sandboxDir, input.syncResult, input.newCustomerEvents)

  lines.push('# Autonomous Business Container Turn')
  lines.push('')
  lines.push(`- Project ID: \`${input.project.id}\``)
  lines.push(`- Project Title: ${input.project.title}`)
  lines.push(`- Current Status: \`${input.project.status}\``)
  lines.push(`- Workflow Mode: \`${input.project.workflowMode}\` (uploadUnlocked=${String(input.project.uploadUnlocked)}, paymentStatus=${input.project.paymentStatus})`)
  if (input.project.currentStageId) {
    lines.push(`- Current Stage: \`${input.project.currentStageId}\``)
  }
  if (input.project.activeHoldId) {
    lines.push(`- Active Credit Hold ID: \`${input.project.activeHoldId}\``)
  }
  lines.push(`- Turn Trigger: \`${input.reason}\` (${isResuming ? 'resuming existing session' : 'new local session'})`)
  lines.push(`- Local Sandbox Directory: \`${input.sandboxDir}\``)
  lines.push(`- Synced Files: ${input.syncResult.downloaded.length} newly downloaded, ${input.syncResult.skipped.length} up-to-date, ${input.syncResult.vaultItemsCount} mounted Vault items`)
  if (input.syncResult.downloaded.length > 0) {
    lines.push('- Newly Downloaded Sandbox Files:')
    for (const f of input.syncResult.downloaded) {
      lines.push(`  - \`${f.localPath}\` (area=${f.area}, remote=${f.remotePath}, ${f.bytes} bytes)`)
    }
  }

  appendWorkspaceSpaceMapSection(lines, input.syncResult)
  appendStarterTemplatePromptSection(lines, input.project, 'single')

  if (!isResuming && input.container) {
    appendContainerContextLines(lines, input.container)
  }

  if (!isResuming && Object.keys(input.project.intakeData).length > 0) {
    lines.push('')
    lines.push('## Project Intake Data')
    lines.push('```json')
    lines.push(JSON.stringify(input.project.intakeData, null, 2))
    lines.push('```')
  }

  if (!isResuming && input.priorHandledSeq > 0) {
    lines.push('')
    lines.push('## Session Handoff Notice')
    lines.push(
      `Prior timeline events up to seq #${input.priorHandledSeq} were handled before this local AI conversation started. Call \`container_get_events\` (with \`afterSeq: 0\`) and inspect \`project.json\` / sandbox files if you need prior context before responding.`,
    )
  }

  if (input.newCustomerEvents.length > 0) {
    lines.push('')
    lines.push('## New Customer Events Since Last Handled Cursor')
    for (const evt of input.newCustomerEvents) {
      lines.push(formatEventForPrompt(evt))
    }
  } else if (input.reason === 'new_project') {
    lines.push('')
    lines.push('## Initial Project Intake')
    lines.push(
      'This project was newly submitted and claimed for you. Inspect `project.json`, any files under `inputs/`, and mounted `vault/` metadata, then begin fulfillment according to the container workflow.',
    )
  }

  appendVoicePromptSection(lines, voiceAttachments, false)

  if (input.customInstructions && input.customInstructions.trim().length > 0) {
    lines.push('')
    lines.push('## Operator Instructions')
    lines.push(input.customInstructions.trim())
  }

  lines.push('')
  lines.push('## Native CLI Workspace Discipline')
  lines.push(
    '- **MCP Tools**: Use `container_space_list`, `container_space_read`, `container_space_write`, `container_space_patch` (and `container_space_fetch_local` only for large binary files), `container_list_annotations`, `container_resolve_annotations`, `container_post_message`, `container_post_card`, `container_publish_deliverables`, `container_propose_vault`, and `container_get_events`.',
  )
  lines.push(
    '- **3 Core Boundaries**: (1) Speak in a natural, direct customer tone (no sales clichés, no false free-trial claims); (2) Never expose local file paths, internal directory prefixes, raw file/annotation IDs, or internal role slugs in customer-facing outputs; (3) Publish deliverables via MCP (`container_space_write` + `container_publish_deliverables`) and resolve handled annotations via `container_resolve_annotations`.',
  )
  lines.push(
    '- **Single-Turn Exit**: Complete this turn and exit immediately — do NOT call `container_wait_reply`.',
  )

  return `${lines.join('\n')}\n`
}

/**
 * Lane 1 Prompt: Fast, attentive Frontdesk Coordinator.
 * Replies in seconds, relays live background studio status, dispatches heavy tasks to
 * `.ar-studio-dispatch.json` (or relays mid-flight tweaks to `.ar-studio-notes.md`), and exits immediately.
 */
export function buildFrontdeskPrompt(input: {
  container: ContainerDefinition | null
  agentProfile?: BridgeAgentProfileResponse | null
  project: Project
  sandboxDir: string
  syncResult: PromptSyncResult
  reason: 'new_project' | 'customer_events'
  newCustomerEvents: ProjectEvent[]
  conversationId: string | null
  priorHandledSeq: number
  studioStatus: StudioStatusFile
  workerRunningNow: boolean
  customInstructions: string | null
  voiceAttachments?: VoiceAttachmentPromptItem[]
}): string {
  const lines: string[] = []
  const isResuming = Boolean(input.conversationId)
  const dispatchPath = path.join(input.sandboxDir, STUDIO_DISPATCH_FILENAME)
  const notesPath = path.join(input.sandboxDir, STUDIO_NOTES_FILENAME)
  const effectiveStudioRunning = input.workerRunningNow || input.studioStatus.state === 'running'
  const isConsultMode = input.project.workflowMode === 'consult'
  const isConsultPrePayment = isConsultMode && !input.project.uploadUnlocked
  const isConsultUnlocked = isConsultMode && input.project.uploadUnlocked
  const hasNonVoiceDocs = hasNonVoiceInputFiles(input.syncResult)
  const hasEditableArtifacts = hasEditableProjectArtifacts(input.syncResult)
  const teamSpecialists = resolveTeamSpecialists(input.container, input.agentProfile)
  const coordinatorLabel = resolveCoordinatorLabel(input.container, input.agentProfile)
  const qaLoopEnabled = isQaLoopActive(input.container, input.agentProfile)
  const voiceAttachments =
    input.voiceAttachments ??
    collectFallbackVoiceAttachments(input.sandboxDir, input.syncResult, input.newCustomerEvents)

  lines.push('# Fast Frontdesk Coordinator Turn (Lane 1 — Non-Blocking Customer Communications)')
  lines.push('')
  lines.push(`- Project ID: \`${input.project.id}\``)
  lines.push(`- Project Title: ${input.project.title}`)
  lines.push(`- Current Status: \`${input.project.status}\``)
  lines.push(`- Workflow Mode: \`${input.project.workflowMode}\` (uploadUnlocked=${String(input.project.uploadUnlocked)}, paymentStatus=${input.project.paymentStatus}, nonVoiceInputDocs=${String(hasNonVoiceDocs)}, editableArtifacts=${String(hasEditableArtifacts)})`)
  lines.push(`- Coordinator Role: ${coordinatorLabel} (qaLoopEnabled=${String(qaLoopEnabled)})`)
  if (input.project.currentStageId) {
    lines.push(`- Current Stage: \`${input.project.currentStageId}\``)
  }
  if (input.project.activeHoldId) {
    lines.push(`- Active Credit Hold ID: \`${input.project.activeHoldId}\``)
  }
  lines.push(`- Turn Trigger: \`${input.reason}\` (${isResuming ? 'resuming warm frontdesk session' : 'new frontdesk session'})`)
  lines.push(`- Local Sandbox Directory: \`${input.sandboxDir}\``)
  lines.push(`- Synced Files: ${input.syncResult.downloaded.length} newly downloaded, ${input.syncResult.skipped.length} up-to-date, ${input.syncResult.vaultItemsCount} mounted Vault items`)
  if (input.syncResult.downloaded.length > 0) {
    lines.push('- Newly Uploaded/Synced Files:')
    for (const f of input.syncResult.downloaded) {
      lines.push(`  - \`${f.remotePath}\` (area=${f.area}, ${f.bytes} bytes)`)
    }
  }

  appendWorkspaceSpaceMapSection(lines, input.syncResult)
  appendStarterTemplatePromptSection(lines, input.project, 'frontdesk')

  lines.push('')
  lines.push('## Active Specialist Team Roster')
  for (const spec of teamSpecialists) {
    const resp = spec.responsibilities.length > 0 ? spec.responsibilities.join('; ') : spec.label
    lines.push(
      `- \`${spec.id}\` (${spec.label}${spec.canChallenge ? ', QA Challenger' : ''}): ${resp}`,
    )
  }

  lines.push('')
  lines.push('## Live Background Studio Team Status')
  if (effectiveStudioRunning) {
    lines.push(`- Studio State: **RUNNING**`)
    lines.push(`- Active Task Type: \`${input.studioStatus.currentTaskType ?? 'custom'}\``)
    lines.push(`- Active Task Summary: ${input.studioStatus.currentTaskSummary ?? 'Executing background fulfillment work'}`)
    if (input.studioStatus.startedAt) {
      lines.push(`- Started At: ${input.studioStatus.startedAt}`)
    }
    if (input.studioStatus.queuedDispatch) {
      lines.push('- Queued Follow-Up Dispatch: yes (waiting behind current task)')
    }
  } else {
    lines.push('- Studio State: **IDLE**')
    if (input.studioStatus.lastCompletedSummary) {
      lines.push(`- Last Completed Work: ${input.studioStatus.lastCompletedSummary}`)
    }
    if (input.studioStatus.lastCompletedAt) {
      lines.push(`- Last Completed At: ${input.studioStatus.lastCompletedAt}`)
    }
    if (input.studioStatus.lastStatus === 'error' && input.studioStatus.lastError) {
      lines.push(`- Last Worker Error: ${input.studioStatus.lastError}`)
    }
  }

  if (!isResuming && input.container) {
    appendContainerContextLines(lines, input.container)
  }

  if (!isResuming && Object.keys(input.project.intakeData).length > 0) {
    lines.push('')
    lines.push('## Project Intake Data')
    lines.push('```json')
    lines.push(JSON.stringify(input.project.intakeData, null, 2))
    lines.push('```')
  }

  if (!isResuming && input.priorHandledSeq > 0) {
    lines.push('')
    lines.push('## Session Handoff Notice')
    lines.push(
      `Prior timeline events up to seq #${input.priorHandledSeq} were already handled before this frontdesk session started. Answer concisely based on the current event & live Studio Team Status above; only call \`container_get_events\` if the customer explicitly refers to earlier timeline history you lack.`,
    )
  }

  if (input.newCustomerEvents.length > 0) {
    lines.push('')
    lines.push('## New Customer Events')
    for (const evt of input.newCustomerEvents) {
      lines.push(formatEventForPrompt(evt))
    }
  } else if (input.reason === 'new_project') {
    lines.push('')
    lines.push('## New Project Intake')
    if (isConsultPrePayment) {
      lines.push(
        'This is a new Consult-First (`consult`) project before confirmation (`uploadUnlocked=false`). Briefly state how you can help and ask for their concrete goal, deadline, and key requirements via voice or text. Do NOT dispatch Background Studio work yet.',
      )
    } else if (isConsultUnlocked && !hasEditableArtifacts) {
      lines.push(
        'This Consult-First project has unlocked file upload (`uploadUnlocked=true`), and no project documents or editable artifacts have been uploaded yet. Confirm upload is open and ask them to upload their materials.',
      )
    } else {
      lines.push(
        'This project was just submitted by the customer with editable project artifacts or materials. Confirm receipt concisely and dispatch parallel specialist teamwork via `container_dispatch_specialist`.',
      )
    }
  }

  appendVoicePromptSection(lines, voiceAttachments, true)

  const billingMode = input.container?.pricingPolicy?.billingMode ?? 'outcome_hybrid'
  const hasActiveMonthlyPass = Boolean(
    input.project.usageSummary &&
      input.project.usageSummary.monthlyPassTokensTotal !== null &&
      input.project.usageSummary.monthlyPassTokensTotal >
        input.project.usageSummary.monthlyPassTokensUsed,
  )
  const isMeteredBilling =
    billingMode === 'payg' ||
    hasActiveMonthlyPass ||
    Boolean(input.container?.pricingPolicy?.usageQuota?.enabled)
  const defaultQuoteCredits =
    input.container?.pricingPolicy?.outcomeFees?.initialDraftCredits ??
    input.container?.pricingPolicy?.tiers?.[0]?.credits ??
    29900
  const quoteCreditsPerYuan =
    input.container?.pricingPolicy?.outcomeFees?.creditsPerYuan ??
    input.container?.pricingPolicy?.creditsPerYuan ??
    100
  const isZeroCostConsult = defaultQuoteCredits === 0
  const defaultApproveLabel = isZeroCostConsult ? '确认并开始' : '确认下单并付款'
  const isCloudMode = Boolean(input.syncResult.cloudMode)

  if (input.customInstructions && input.customInstructions.trim().length > 0) {
    lines.push('')
    lines.push('## Operator Instructions (AGENTS.md / Highest Priority)')
    lines.push(input.customInstructions.trim())
  }

  lines.push('')
  lines.push('## Native CLI Workspace & MCP Discipline')
  lines.push(
    isCloudMode
      ? `- **Cloud-First MCP Tools**: Inspect customer/project files directly via \`container_space_list\` and \`container_space_read\` (use \`container_space_fetch_local\` ONLY for large binary or media files); edit drafts via \`container_space_write\` / \`container_space_patch\`; inspect/resolve staged annotations via \`container_list_annotations\` / \`container_resolve_annotations\`.`
      : `- **Workspace & MCP Tools**: Inspect files via \`container_space_list\` / \`container_space_read\` (or local sandbox \`read_file\`), edit via \`container_space_write\` / \`container_space_patch\`, and handle staged annotations via \`container_list_annotations\` / \`container_resolve_annotations\`.`,
  )
  lines.push(
    `- **Autonomous Execution Choice**: Reply promptly via \`container_post_message\` (\`projectId: "${input.project.id}"\`). You decide natively whether to answer/edit directly OR spawn background specialists via \`container_dispatch_specialist\` (or fallback \`${dispatchPath}\`; relay mid-flight tweaks to \`${notesPath}\` while studio is running).${isConsultPrePayment ? ` (Consult upload is locked: clarify scope and post \`approval_gate\` \`${defaultApproveLabel}\` when ready; do not dispatch heavy work until unlocked.)` : ''}`,
  )
  lines.push(
    `- **3 Crisp Boundaries**: (1) Natural, candid customer tone matching the user's language (no sales clichés${isMeteredBilling ? '; never claim "内测期免费" or "免费 ¥0"' : ''}); (2) NEVER output local filesystem paths, internal folder prefixes, raw \`fil_\`/\`ann_\`/\`wave_\` IDs, or internal role slugs in customer-facing messages/cards; (3) Publish deliverables via MCP (\`container_space_write\` + \`container_publish_deliverables\`) and exit immediately without calling \`container_wait_reply\`.`,
  )

  return `${lines.join('\n')}\n`
}

/**
 * Lane 2 Prompt: Asynchronous Background Studio Worker.
 * Runs heavy analysis, drafting, revisions, deliverable publishing, and Vault proposals without
 * ever blocking Lane 1 customer communication.
 */
export function buildWorkerPrompt(input: {
  container: ContainerDefinition | null
  agentProfile?: BridgeAgentProfileResponse | null
  project: Project
  sandboxDir: string
  syncResult: PromptSyncResult
  dispatch: StudioDispatchRequest
  studioNotes: string
  conversationId: string | null
  customInstructions: string | null
}): string {
  const lines: string[] = []
  const isResuming = Boolean(input.conversationId)
  const notesPath = path.join(input.sandboxDir, STUDIO_NOTES_FILENAME)

  lines.push('# Background Studio Worker Turn (Lane 2 — Asynchronous Heavy Fulfillment)')
  lines.push('')
  lines.push(`- Project ID: \`${input.project.id}\``)
  lines.push(`- Project Title: ${input.project.title}`)
  lines.push(`- Current Status: \`${input.project.status}\``)
  if (input.project.currentStageId) {
    lines.push(`- Current Stage: \`${input.project.currentStageId}\``)
  }
  if (input.project.activeHoldId) {
    lines.push(`- Active Credit Hold ID: \`${input.project.activeHoldId}\``)
  }
  lines.push(`- Worker Session: ${isResuming ? 'resuming existing studio worker conversation' : 'new studio worker conversation'}`)
  lines.push(`- Local Sandbox Directory: \`${input.sandboxDir}\``)
  lines.push(`- Synced Files: ${input.syncResult.downloaded.length} newly downloaded, ${input.syncResult.skipped.length} up-to-date, ${input.syncResult.vaultItemsCount} mounted Vault items`)
  if (input.syncResult.downloaded.length > 0) {
    lines.push('- Newly Downloaded Sandbox Files:')
    for (const f of input.syncResult.downloaded) {
      lines.push(`  - \`${f.localPath}\` (area=${f.area}, remote=${f.remotePath}, ${f.bytes} bytes)`)
    }
  }

  appendWorkspaceSpaceMapSection(lines, input.syncResult)
  appendStarterTemplatePromptSection(lines, input.project, 'worker')

  lines.push('')
  lines.push('## Dispatched Studio Assignment')
  lines.push(`- Task Type: \`${input.dispatch.taskType}\``)
  if (input.dispatch.dispatchId) {
    lines.push(`- Dispatch ID: \`${input.dispatch.dispatchId}\``)
  }
  if (input.dispatch.waveId) {
    lines.push(`- Wave ID: \`${input.dispatch.waveId}\``)
  }
  if (input.dispatch.specialistRole) {
    lines.push(`- Specialist Role: \`${input.dispatch.specialistRole}\``)
  }
  if (input.dispatch.workItemId) {
    lines.push(`- Work Item ID: \`${input.dispatch.workItemId}\``)
  }
  if (input.dispatch.targetScope) {
    lines.push(`- Assigned Disjoint Target Scope: \`${input.dispatch.targetScope}\``)
  }
  if (input.dispatch.annotationIds && input.dispatch.annotationIds.length > 0) {
    lines.push(`- Target Annotation IDs: ${input.dispatch.annotationIds.join(', ')}`)
  }
  lines.push(`- Requested At: ${input.dispatch.requestedAt}`)
  if (input.dispatch.source) {
    lines.push(`- Dispatch Source: \`${input.dispatch.source}\``)
  }
  if (input.dispatch.triggerEventSeqs && input.dispatch.triggerEventSeqs.length > 0) {
    lines.push(`- Trigger Event Seqs: ${input.dispatch.triggerEventSeqs.join(', ')}`)
  }
  lines.push(`- Brief: ${input.dispatch.summary}`)

  if (input.studioNotes.trim().length > 0) {
    lines.push('')
    lines.push('## Mid-Flight Customer Notes Relayed by Frontdesk')
    lines.push(input.studioNotes.trim())
  }

  if (!isResuming && input.container) {
    appendContainerContextLines(lines, input.container)
  }

  if (!isResuming && Object.keys(input.project.intakeData).length > 0) {
    lines.push('')
    lines.push('## Project Intake Data')
    lines.push('```json')
    lines.push(JSON.stringify(input.project.intakeData, null, 2))
    lines.push('```')
  }

  if (input.customInstructions && input.customInstructions.trim().length > 0) {
    lines.push('')
    lines.push('## Operator Instructions')
    lines.push(input.customInstructions.trim())
  }

  const workerBillingMode = input.container?.pricingPolicy?.billingMode ?? 'outcome_hybrid'
  const workerHasPass = Boolean(
    input.project.usageSummary &&
      input.project.usageSummary.monthlyPassTokensTotal !== null &&
      input.project.usageSummary.monthlyPassTokensTotal >
        input.project.usageSummary.monthlyPassTokensUsed,
  )
  const workerIsMetered =
    workerBillingMode === 'payg' ||
    workerHasPass ||
    Boolean(input.container?.pricingPolicy?.usageQuota?.enabled)

  lines.push('')
  lines.push('## Background Studio Execution Discipline')
  lines.push(
    input.syncResult.cloudMode
      ? '- **Cloud-First MCP**: Read project/shared text files via `container_space_read` (use `container_space_fetch_local` ONLY for large binary files), write/patch drafts via `container_space_write` / `container_space_patch`, and publish deliverables via `container_publish_deliverables` (accepts cloud `fileId` directly).'
      : '- **Workspace & MCP**: Read/write files via Cloud Space MCP tools (`container_space_read`, `container_space_write`, `container_space_patch`) or local sandbox, and publish deliverables via `container_publish_deliverables`.',
  )
  if (input.dispatch.taskType === 'assemble') {
    lines.push(
      '- **Wave Assembler**: Merge specialist outputs cleanly, publish deliverables via `container_publish_deliverables`, and mark completed annotations via `container_resolve_annotations`.',
    )
  } else if (input.dispatch.wavePhase === 'qa') {
    const waveId = input.dispatch.waveId ? sanitizeSegment(input.dispatch.waveId) : 'wave'
    const verdictPath = path.join(input.sandboxDir, `${QA_VERDICT_FILE_PREFIX}${waveId}.json`)
    lines.push(
      `- **QA Review**: Review specialist outputs and report via \`container_post_team_event\` (\`kind: "agent_challenge"\`). If blocking gaps exist, dispatch a rewrite or write \`${verdictPath}\` with \`{"outcome": "rejected", "targetRole": "...", "issueSummary": "...", "rewriteInstruction": "..."}\`; otherwise emit \`verified\`.`,
    )
  } else if (input.dispatch.targetScope) {
    lines.push(
      `- **Disjoint Scope**: Write outputs ONLY under \`${input.dispatch.targetScope}\` so parallel specialists never collide.`,
    )
  }
  lines.push(
    `- **Mid-Flight Notes & 3 Boundaries**: Check \`${notesPath}\` if present; keep customer-facing outputs natural with zero internal paths/IDs/role slugs${workerIsMetered ? ' and no false free-trial claims' : ''}; exit cleanly without calling \`container_wait_reply\`.`,
  )

  return `${lines.join('\n')}\n`
}

function isLeaseExpired(leaseExpiresAt: string | null, nowMs: number): boolean {
  if (!leaseExpiresAt) return true
  const parsed = Date.parse(leaseExpiresAt)
  if (!Number.isFinite(parsed)) return true
  return parsed <= nowMs
}

async function fetchAllEventsAfter(
  client: AgentBridgeClient,
  projectId: string,
  afterSeq: number,
): Promise<ProjectEvent[]> {
  const collected: ProjectEvent[] = []
  let cursor = afterSeq
  for (let page = 0; page < MAX_EVENT_PAGES; page += 1) {
    const res = await client.getEvents(projectId, { afterSeq: cursor, limit: 200 })
    for (const evt of res.events) {
      if (evt.seq > cursor) {
        cursor = evt.seq
        collected.push(evt)
      }
    }
    if (!res.hasMore || res.events.length === 0) break
  }
  return collected
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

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
  private readonly frontdeskRetryState = new Map<string, { failures: number; nextRetryAt: number }>()
  private readonly workerRetryState = new Map<string, { failures: number; nextRetryAt: number }>()
  private readonly stateMutexes = new Map<string, Promise<void>>()
  private readonly knownProjects = new Map<string, Project>()
  private readonly dirtyUsageProjects = new Map<
    string,
    Array<{
      payload: ReportProjectUsageRequest
      conversationId: string | null
      maxStepIndex: number | null
      nextCursors: Record<string, number> | null
    }>
  >()
  private readonly activeTurnBudgets = new Map<string, TurnEdgeBudget>()
  private readonly sseSubscriptions = new Map<
    string,
    { controller: AbortController; promise: Promise<void> }
  >()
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
  private stopping = false
  private sseEnabled = false
  private logQueue: Promise<void> = Promise.resolve()
  private logDirReady = false
  private lastBridgeLatencyMs: number | null = null
  private lastPollError: string | null = null
  private lastWorkerError: { message: string; at: number } | null = null
  private cumulativeEdgeFilteredBytesSaved = 0
  private lastSubagentRunsCount = 0

  constructor(options: AgentWatchDaemonOptions) {
    this.config = options.config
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
      })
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
            onLog: (level, event, fields) => this.log(level, event, fields),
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
        bridgeVersion: STORE_HEARTBEAT_BRIDGE_VERSION,
        mode: this.mode,
        agentId: this.config.agentId,
        frontdeskModel: this.effectiveFrontdeskModel ?? null,
        workerModel: this.effectiveWorkerModel ?? null,
        maxSpecialistsPerProject: this.maxConcurrentSpecialistsPerProject,
        activeFrontdeskRuns: this.frontdeskActiveRuns.size,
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
        null,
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

  getWarmFrontdeskProjects(): string[] {
    return this.warmFrontdeskPool.getWarmProjectIds()
  }

  async waitForIdle(): Promise<void> {
    while (this.frontdeskRunPromises.size > 0 || this.workerRunPromises.size > 0) {
      const batch = [...this.frontdeskRunPromises.values(), ...this.workerRunPromises.values()]
      await Promise.allSettled(batch)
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
      await writeWatchStateAtomic(this.config.workDir, next, sandboxOpts)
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
            await rename(tmpPath, targetPath)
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
    if (project.claimedBy !== this.client.agentId) return
    if (TERMINAL_PROJECT_STATUSES.has(project.status)) {
      this.heartbeats.stop(project.id)
      return
    }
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

  private enqueueDirtyUsageReport(
    projectId: string,
    entry: {
      payload: ReportProjectUsageRequest
      conversationId: string | null
      maxStepIndex: number | null
      nextCursors: Record<string, number> | null
    },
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

  private async flushDirtyUsageReports(): Promise<void> {
    if (this.dirtyUsageProjects.size === 0) return
    for (const [projectId, queue] of [...this.dirtyUsageProjects.entries()]) {
      const remaining: typeof queue = []
      for (const item of queue) {
        try {
          const res = await this.client.reportUsage(projectId, item.payload)
          this.knownProjects.set(projectId, res.project)
          if (item.nextCursors && Object.keys(item.nextCursors).length > 0) {
            const nextCursors = item.nextCursors
            await this.updateWatchStateAtomic(projectId, (cur) => {
              const merged = { ...cur.transcriptCursors }
              for (const [cid, val] of Object.entries(nextCursors)) {
                merged[cid] = Math.max(merged[cid] ?? -1, val)
              }
              return { ...cur, transcriptCursors: merged }
            })
          } else if (item.conversationId && item.maxStepIndex !== null) {
            const convId = item.conversationId
            const maxStep = item.maxStepIndex
            await this.updateWatchStateAtomic(projectId, (cur) => ({
              ...cur,
              transcriptCursors: {
                ...cur.transcriptCursors,
                [convId]: Math.max(cur.transcriptCursors[convId] ?? -1, maxStep),
              },
            }))
          }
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
            // Project no longer exists; drop stale entry cleanly
            continue
          }
          remaining.push(item)
          const msg = redactSecrets(
            err instanceof Error ? err.message : String(err),
            this.secretsToRedact,
          )
          this.log('WARN', 'usage_report_flush_retry', {
            projectId,
            idempotencyKey: item.payload.idempotencyKey,
            error: msg.slice(0, 200),
          })
        }
      }
      if (remaining.length > 0) {
        this.dirtyUsageProjects.set(projectId, remaining)
      } else {
        this.dirtyUsageProjects.delete(projectId)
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
  }): Promise<Project | null> {
    const { projectId, lane, conversationId, baselineCursor, result, turnKey, model } = params
    const eventLane = lane === 'single' ? undefined : lane
    const streamProfile = params.streamProfile ?? this.getEffectiveCliStreamProfile()
    const turnBudget =
      params.turnBudget ?? new TurnEdgeBudget(streamProfile.maxPayloadBytesPerTurn)

    let payload: ReportProjectUsageRequest | null = null
    let maxStepIndex: number | null = null
    let nextCursors: Record<string, number> | null = null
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

      const treeResult = await collectAgySubagentTreeUsage({
        projectId,
        rootConversationId: conversationId,
        cursors: existingCursors,
        retryDelaysMs: this.customRunnerExecutor ? [0] : undefined,
        rootRole: params.role ?? (lane === 'frontdesk' ? 'coordinator' : 'worker'),
        rootModel: model,
      })
      foundRootTranscript = treeResult.foundRootFile
      subagentRunsCount = treeResult.subagentRunsCount
      if (subagentRunsCount > 0) {
        this.lastSubagentRunsCount = Math.max(this.lastSubagentRunsCount, subagentRunsCount)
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

      if (treeResult.foundRootFile && treeResult.conversationSteps.length > 0) {
        const isSingleRootOnly =
          treeResult.conversationSteps.length === 1 &&
          treeResult.conversationSteps[0]!.conversationId === conversationId
        nextCursors = treeResult.nextCursors
        maxStepIndex = nextCursors[conversationId] ?? null
        payload = {
          idempotencyKey: treeResult.idempotencyKey!,
          ...(eventLane ? { lane: eventLane } : {}),
          runner: 'agy',
          model,
          conversationId,
          turnCount: 1,
          inputTokens: treeResult.totals.inputTokens,
          cacheReadTokens: treeResult.totals.cacheReadTokens,
          outputTokens: treeResult.totals.outputTokens,
          ...(isSingleRootOnly ? { steps: treeResult.conversationSteps[0]!.steps } : {}),
          conversationSteps: treeResult.conversationSteps,
          subagentRunsCount: treeResult.subagentRunsCount,
          byModel: treeResult.byModel,
        }
      }
    }

    if (
      !payload &&
      !foundRootTranscript &&
      result.usage &&
      (result.usage.inputTokens > 0 ||
        (result.usage.cacheReadTokens ?? 0) > 0 ||
        result.usage.outputTokens > 0)
    ) {
      payload = {
        idempotencyKey: `turn:${projectId}:${lane}:${turnKey}`,
        ...(eventLane ? { lane: eventLane } : {}),
        runner: this.config.runner,
        model: result.usage.model ?? model,
        ...(conversationId ? { conversationId } : {}),
        turnCount: 1,
        inputTokens: result.usage.inputTokens,
        cacheReadTokens: result.usage.cacheReadTokens ?? 0,
        outputTokens: result.usage.outputTokens,
      }
    }

    if (!payload) {
      return this.knownProjects.get(projectId) ?? null
    }

    try {
      const res = await this.client.reportUsage(projectId, payload)
      this.knownProjects.set(projectId, res.project)
      if (nextCursors && Object.keys(nextCursors).length > 0) {
        const finalCursors = nextCursors
        await this.updateWatchStateAtomic(projectId, (cur) => {
          const merged = { ...cur.transcriptCursors }
          for (const [cid, val] of Object.entries(finalCursors)) {
            merged[cid] = Math.max(merged[cid] ?? -1, val)
          }
          return { ...cur, transcriptCursors: merged }
        })
      } else if (conversationId && maxStepIndex !== null) {
        const finalMax = maxStepIndex
        await this.updateWatchStateAtomic(projectId, (cur) => ({
          ...cur,
          transcriptCursors: {
            ...cur.transcriptCursors,
            [conversationId]: Math.max(cur.transcriptCursors[conversationId] ?? -1, finalMax),
          },
        }))
      }
      if (isProjectQuotaBlocked(res.project)) {
        this.warmFrontdeskPool.closeProject(projectId)
        this.heartbeats.stop(projectId)
      }
      const trafficStats = this.getClientTrafficStats()
      this.log('INFO', 'usage_reported', {
        projectId,
        lane,
        appliedSteps: res.appliedSteps,
        deltaBillableTokens: res.deltaBillableTokens,
        chargedCredits: res.chargedCredits,
        quotaStatus: res.usageSummary?.quotaStatus ?? 'unknown',
        deduplicated: res.deduplicated,
        subagentRunsCount,
        cliStreamTier: streamProfile.tier,
        edgeFilteredBytesSaved: turnBudget.bytesSaved,
        trafficBytesIn: trafficStats.bytesIn,
        trafficBytesOut: trafficStats.bytesOut,
      })
      return res.project
    } catch (err) {
      const msg = redactSecrets(
        err instanceof Error ? err.message : String(err),
        this.secretsToRedact,
      )
      this.enqueueDirtyUsageReport(projectId, {
        payload,
        conversationId,
        maxStepIndex,
        nextCursors,
      })
      this.log('WARN', 'usage_report_deferred', {
        projectId,
        lane,
        idempotencyKey: payload.idempotencyKey,
        error: msg.slice(0, 200),
      })
      return this.knownProjects.get(projectId) ?? null
    }
  }

  // ---- Real-Time Outbound SSE Subscriptions (< 1s detection) ---------------------------------------------

  private ensureSseSubscription(project: Project, initialCursor: number): void {
    if (!this.sseEnabled || this.stopping) return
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
    const entry = this.sseSubscriptions.get(projectId)
    if (!entry) return
    this.sseSubscriptions.delete(projectId)
    entry.controller.abort()
  }

  private stopAllSseSubscriptions(): void {
    for (const [projectId, entry] of [...this.sseSubscriptions.entries()]) {
      this.sseSubscriptions.delete(projectId)
      entry.controller.abort()
    }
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

    while (!signal.aborted && !this.stopping) {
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
            if (isActionableIntakeEvent(evt) && !this.stopping) {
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
        if (signal.aborted || this.stopping) break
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

      if (signal.aborted || this.stopping) break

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
    if (this.stopping) return
    const project = this.knownProjects.get(projectId)
    if (!project) return
    if (TERMINAL_PROJECT_STATUSES.has(project.status)) return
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
      skippedInFlight: [],
      idle: [],
    }

    await this.ensureAgentProfileSynced()
    await this.ensureCatalogLoaded()
    await this.flushDirtyUsageReports()
    const listStartedAt = Date.now()
    const { projects } = await this.client.listProjects({ limit: 100 })
    this.lastBridgeLatencyMs = Math.max(0, Date.now() - listStartedAt)
    if (this.lastPollError !== null) {
      this.lastPollError = null
      this.storeHeartbeat?.notifyTransition('poll_recovered')
    }
    summary.projectsScanned = projects.length

    const nowMs = Date.now()
    const activeWatchableIds = new Set<string>()
    const launchedFrontdesk: Promise<void>[] = []
    const launchedWorkers: Promise<void>[] = []

    for (const project of projects) {
      if (this.stopping) break
      this.knownProjects.set(project.id, project)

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
        project.claimedBy !== this.client.agentId &&
        !isLeaseExpired(project.leaseExpiresAt, nowMs)
      if (ownedByOther) {
        this.stopSseSubscription(project.id)
        summary.skippedOtherAgent.push(project.id)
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
        project.studioStatus?.state === 'running' &&
        this.getProjectActiveWorkerCount(project.id) === 0
      ) {
        const sandboxDir = this.resolveProjectSandboxDir(project.id)
        if (!(await hasPendingDispatchFile(sandboxDir))) {
          await this.client
            .updateStudioStatus(project.id, {
              state: 'idle',
              taskType: null,
              summary: null,
              startedAt: null,
            })
            .catch(() => {})
          const localStatus = await readStudioStatus(sandboxDir)
          if (localStatus.state === 'running') {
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
    // Quota guard #2: never start Frontdesk evaluation on a quota-blocked project
    if (isProjectQuotaBlocked(project)) {
      this.warmFrontdeskPool.closeProject(project.id)
      return { status: 'idle' }
    }

    // Synchronous guard prevents concurrent SSE + poll sweeps from ever launching duplicate Lane 1 turns
    if (this.frontdeskActiveRuns.has(project.id) || this.frontdeskEvaluating.has(project.id)) {
      if (options.fromSse) {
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
            return { status: 'seeded_idle', sseCursor: latestAgentSeq }
          }

          if (this.frontdeskActiveRuns.size >= this.maxConcurrentFrontdesk) {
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

      // Fast idle short-circuit: zero extra HTTP requests when no new events arrived
      if (!options.fromSse && project.lastEventSeq <= state.lastHandledSeq) {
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
          await this.updateWatchStateAtomic(project.id, (cur) => ({
            ...cur,
            lastHandledSeq: Math.max(cur.lastHandledSeq, maxDeltaSeq),
          }))
        }
        return { status: 'idle', sseCursor: maxDeltaSeq }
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
    reason: 'new_project' | 'customer_events'
    newCustomerEvents: ProjectEvent[]
    targetSeq: number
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
      if (this.frontdeskPendingRecheck.delete(project.id) && !this.stopping) {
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
  }> {
    const sandboxOpts = this.getSandboxOptions()
    if (this.workspaceMode === 'legacy_sync') {
      const syncResult = await syncProjectSandbox(
        this.client,
        projectId,
        this.config.workDir,
        sandboxOpts,
      )
      return { syncResult, turnTempDir: null }
    }

    // Cloud-First Standard Workspace mode (`cloud_mcp`):
    // Zero full-directory customer file downloads! Only fetch lightweight cloud metadata
    // and create a disposable per-turn temp folder for on-demand binary/voice fetches.
    const sandboxDir = getProjectSandboxDir(this.config.workDir, projectId, sandboxOpts)
    await mkdir(sandboxDir, { recursive: true })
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
    let vaultItemsCount = 0
    let lastEventSeq = 0

    try {
      const spaces = await this.client.getProjectSpaces(projectId)
      sharedStudioCount = spaces.sharedStudio.length
      sharedCustomerCount = spaces.sharedCustomer.length
      projectFiles = spaces.projectFiles.map((f) => ({
        fileId: f.id,
        area: f.area,
        remotePath: f.path,
        localPath: `cloud://${projectId}/${f.area}/${f.path}`,
        sha256: f.sha256,
        bytes: f.bytes,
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
      projectFiles = manifest.files.map((f) => ({
        fileId: f.id,
        area: f.area,
        remotePath: f.path,
        localPath: `cloud://${projectId}/${f.area}/${f.path}`,
        sha256: f.sha256,
        bytes: f.bytes,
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
      vaultItemsCount,
      lastEventSeq,
      cloudMode: true,
    }
    return { syncResult, turnTempDir }
  }

  private async executeFrontdeskOrSingleTurn(params: {
    project: Project
    state: ProjectWatchState
    reason: 'new_project' | 'customer_events'
    newCustomerEvents: ProjectEvent[]
    targetSeq: number
  }): Promise<void> {
    const { project, state, reason, newCustomerEvents, targetSeq } = params
    const startedAt = Date.now()
    const lane: WatchLane = this.mode === 'dual' ? 'frontdesk' : 'single'
    const currentConversationId =
      lane === 'frontdesk' ? state.frontdeskConversationId : state.conversationId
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
    this.activeTurnBudgets.set(project.id, turnBudget)
    this.activeTurnBudgets.set(`${project.id}:${lane}`, turnBudget)

    let turnTempDir: string | null = null
    try {
      // 1. Claim project (or renew lease if already owned by this agent)
      const claimed = await this.client.claimProject(project.id, this.config.leaseTtlSeconds)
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
      this.heartbeats.start(project.id, claimed.leaseTtlSeconds, claimed.leaseExpiresAt)

      // 1b. Instant <1s Coordinator Receipt strictly AFTER claim + quota pass
      await this.emitCoordinatorStage({
        project: claimed.project,
        stage: 'received',
        replyToSeq: targetSeq,
        summary: '已接收请求，正在整理上下文',
        lane,
        budget: turnBudget,
      })

      // 2. Prepare Cloud-First workspace manifest (zero full-dir disk sync in cloud_mcp mode!)
      const prepared = await this.prepareTurnWorkspace(project.id, newCustomerEvents)
      const syncResult = prepared.syncResult
      turnTempDir = prepared.turnTempDir

      // 2b. Prepare voice attachments (match across downloaded+skipped, transcode .webm/.mp4 -> .mp3)
      const voiceAttachments = await prepareVoiceAttachmentsForTurn({
        sandboxDir: turnTempDir ?? syncResult.sandboxDir,
        syncResult,
        newCustomerEvents,
        onWarn: (event, fields) => this.log('WARN', event, { projectId: project.id, ...fields }),
      })

      // 3. Build lane-specific prompt
      const customInstructions = await this.loadCustomInstructions()
      let promptText: string
      let promptFile: string
      const workerActiveNow = this.getProjectActiveWorkerCount(project.id) > 0

      if (lane === 'frontdesk') {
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
          voiceAttachments,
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
          voiceAttachments,
        })
        promptFile = path.join(syncResult.sandboxDir, WATCH_PROMPT_FILENAME)
      }
      await writeFile(promptFile, promptText, 'utf8')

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
      await this.emitCoordinatorStage({
        project: claimed.project,
        stage: 'triaging',
        replyToSeq: targetSeq,
        summary: '正在查看需求并安排协作',
        lane,
        budget: turnBudget,
      })

      // 4. Invoke AI CLI runner (using warm stream-json pool for `agy` Frontdesk when enabled)
      const timeoutMs =
        lane === 'frontdesk'
          ? (this.config.frontdeskTimeoutMs ?? Math.min(this.config.runTimeoutMs || DEFAULT_FRONTDESK_TIMEOUT_MS, DEFAULT_FRONTDESK_TIMEOUT_MS))
          : this.config.runTimeoutMs

      const result = await this.invokeRunnerWithTimeout(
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
          isolationProfileId: this.effectiveIsolationProfileId,
          strictIsolation: this.config.strictIsolation,
          cliStreamProfile: streamProfile,
          newCustomerEvents,
          lastEventSeq: targetSeq,
        },
        timeoutMs,
      )

      const nextConversationId = result.conversationId ?? currentConversationId
      const ok = result.exitCode === 0 && !result.timedOut && !result.errorMessage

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
        })) ??
        this.knownProjects.get(project.id) ??
        claimed.project

      if (ok) {
        let safeHandledSeq = Math.max(state.lastHandledSeq, targetSeq)
        try {
          const postEvents = await fetchAllEventsAfter(this.client, project.id, safeHandledSeq)
          for (const evt of postEvents) {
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

        const updatedState = await this.updateWatchStateAtomic(
          project.id,
          (cur) => ({
            ...cur,
            runner: this.config.runner,
            conversationId: nextConversationId,
            frontdeskConversationId:
              lane === 'frontdesk' ? nextConversationId : cur.frontdeskConversationId,
            lastHandledSeq: Math.max(cur.lastHandledSeq, safeHandledSeq),
            initialized: true,
            lastRunAt: new Date().toISOString(),
            lastRunStatus: 'ok',
            lastError: null,
            turnCount: cur.turnCount + 1,
          }),
          state,
        )
        this.frontdeskRetryState.delete(project.id)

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

        // 5. In dual mode, check for studio dispatch written by Frontdesk (or safety-net milestone!)
        if (lane === 'frontdesk' && !this.stopping) {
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
            await this.emitCoordinatorStage({
              project: projectAfterUsage,
              stage: 'dispatching',
              replyToSeq: targetSeq,
              summary: '已分派专才协同处理',
              specialistCount: dispatchedCount,
              waveId: dispatchedWaveId,
              lane,
            })
          } else {
            await this.emitCoordinatorStage({
              project: projectAfterUsage,
              stage: 'replying',
              replyToSeq: targetSeq,
              summary: '已生成回复',
              lane,
            })
          }

          // Quota guard #4: post-Frontdesk check BEFORE launching worker (preserve `.ar-studio-dispatch.json` for auto-unblock!)
          if (isProjectQuotaBlocked(projectAfterUsage)) {
            this.warmFrontdeskPool.closeProject(project.id)
            this.heartbeats.stop(project.id)
            this.log('INFO', 'worker_skipped_quota_blocked', {
              projectId: project.id,
              quotaStatus: projectAfterUsage.usageSummary?.quotaStatus ?? 'blocked',
            })
          } else {
            await this.maybeLaunchPendingWorker(projectAfterUsage, Date.now())
          }
        } else {
          await this.emitCoordinatorStage({
            project: projectAfterUsage,
            stage: 'replying',
            replyToSeq: targetSeq,
            summary: '已生成回复',
            lane,
          })
        }
      } else {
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
            lastRunAt: new Date().toISOString(),
            lastRunStatus: 'error',
            lastError: errorText.slice(0, 500),
          }),
          state,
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
      this.recordRetryBackoff(this.frontdeskRetryState, project.id)
      this.log('ERROR', 'run_exception', {
        projectId: project.id,
        lane,
        durationMs,
        error: msg.slice(0, 300),
      })
    } finally {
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
      if (this.stopping || this.mode !== 'dual') return null
      if (isProjectQuotaBlocked(project)) return null
      const sandboxDir = this.resolveProjectSandboxDir(project.id)

      if (!(await hasPendingDispatchFile(sandboxDir))) {
        return null
      }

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
        if (!this.stopping) {
          const latestProject = this.knownProjects.get(project.id) ?? project
          await this.maybeLaunchPendingWorker(latestProject, Date.now())
          // If global worker slots remain available, wake any other known projects waiting on maxConcurrentWorkers
          if (this.getTotalActiveWorkerJobs() < this.maxConcurrentWorkers) {
            for (const other of this.knownProjects.values()) {
              if (this.stopping || this.getTotalActiveWorkerJobs() >= this.maxConcurrentWorkers) {
                break
              }
              if (
                other.id === project.id ||
                other.status === 'draft' ||
                TERMINAL_PROJECT_STATUSES.has(other.status)
              ) {
                continue
              }
              await this.maybeLaunchPendingWorker(other, Date.now())
            }
          }
        }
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
    this.activeTurnBudgets.set(project.id, turnBudget)
    this.activeTurnBudgets.set(`${project.id}:worker`, turnBudget)

    let workerTurnTempDir: string | null = null
    try {
      // 1. Ensure active project lease & heartbeat while background studio works
      const claimed = await this.client.claimProject(project.id, this.config.leaseTtlSeconds)
      this.knownProjects.set(project.id, claimed.project)

      // Quota guard #5: post-claim check in worker — preserve dispatch for auto-unblock!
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

      // 5. Execute flagship Background Studio Worker turn
      const result = await this.invokeRunnerWithTimeout(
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
          cliStreamProfile: streamProfile,
          dispatch,
          newCustomerEvents: [],
          lastEventSeq: claimed.project.lastEventSeq,
        },
        this.config.runTimeoutMs,
      )

      const nextWorkerConversationId = result.conversationId ?? specialistConversationId
      const ok = result.exitCode === 0 && !result.timedOut && !result.errorMessage
      const finishedAtIso = new Date().toISOString()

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
  ): Promise<RunnerTurnResult> {
    const turnController = new AbortController()
    const parentSignal = this.stopController?.signal
    const combinedSignal = parentSignal
      ? AbortSignal.any([parentSignal, turnController.signal])
      : turnController.signal

    let timeoutHandle: ReturnType<typeof setTimeout> | null = null
    let didTimeout = false
    if (timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        didTimeout = true
        turnController.abort()
      }, timeoutMs)
      timeoutHandle.unref()
    }

    const req: RunnerTurnRequest = {
      ...reqWithoutSignal,
      signal: combinedSignal,
    }

    let result: RunnerTurnResult
    try {
      result = await this.executeRunner(req)
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle)
    }

    if (didTimeout && !result.timedOut) {
      result = {
        ...result,
        timedOut: true,
        exitCode: result.exitCode === 0 ? 124 : result.exitCode,
        errorMessage: result.errorMessage ?? `Runner timed out after ${timeoutMs}ms`,
      }
    }

    return result
  }

  private async executeRunner(req: RunnerTurnRequest): Promise<RunnerTurnResult> {
    if (this.customRunnerExecutor) {
      return this.customRunnerExecutor(req)
    }
    const useWarmFrontdesk =
      this.config.runner === 'agy' &&
      req.lane === 'frontdesk' &&
      this.config.useServer !== false &&
      !this.config.once
    if (useWarmFrontdesk) {
      return this.warmFrontdeskPool.runTurn(req)
    }
    return this.spawnCliRunner(req)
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

  private spawnCliRunner(req: RunnerTurnRequest): Promise<RunnerTurnResult> {
    const startedAt = Date.now()
    const built = buildRunnerCommand(this.config, req)
    const childKey = `${req.lane ?? 'single'}:${req.project.id}:${req.dispatch?.dispatchId ?? 'default'}`

    return new Promise<RunnerTurnResult>((resolve) => {
      const accumulator = new StreamJsonTurnAccumulator()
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
        const decoded = stdoutDecoder.write(chunk)
        if (decoded) accumulator.feed(decoded)
      })

      child.stderr?.on('data', (chunk: Buffer) => {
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
          errorMessage = 'Runner aborted or timed out'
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

  async start(): Promise<void> {
    this.stopping = false
    this.stopController = new AbortController()
    this.sseEnabled = !this.config.once && (this.config.useSse ?? true)

    await mkdir(this.config.workDir, { recursive: true })
    await this.ensureAgentProfileSynced()
    await this.ensureCatalogLoaded()
    if (this.storeHeartbeatMissingEnv.length > 0) {
      this.log('WARN', 'store_heartbeat_disabled', {
        missing: this.storeHeartbeatMissingEnv.join(','),
      })
    }
    this.log('INFO', 'watch_started', {
      url: this.config.url,
      agentId: this.config.agentId,
      workDir: this.config.workDir,
      mode: this.mode,
      runner: this.config.runner,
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
        this.log('INFO', 'watch_once_complete', {})
        await this.flushLogs()
      }
      return
    }

    this.storeHeartbeat?.start()

    while (!this.stopping) {
      try {
        await this.pollOnce({ waitForRuns: false })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        this.lastPollError = redactSecrets(msg, this.secretsToRedact).slice(0, 500)
        this.log('ERROR', 'poll_error', { error: msg })
        this.storeHeartbeat?.notifyTransition('poll_error')
      }

      if (this.stopping) break
      await sleep(this.config.pollIntervalMs, this.stopController.signal)
    }

    await this.waitForShutdownCleanup()
  }

  private async waitForShutdownCleanup(): Promise<void> {
    this.storeHeartbeat?.stop()
    this.stopAllSseSubscriptions()
    await this.warmFrontdeskPool.closeAllAndWait()
    const running = [
      ...this.frontdeskRunPromises.values(),
      ...this.workerRunPromises.values(),
    ]
    if (running.length > 0) {
      await Promise.allSettled(running)
    }
    if (this.ownsHeartbeats) {
      this.heartbeats.stopAll()
    }
    this.log('INFO', 'watch_stopped', {})
    await this.flushLogs()
  }

  async stop(): Promise<void> {
    if (this.stopping) return
    this.stopping = true
    this.sseEnabled = false
    this.storeHeartbeat?.stop()
    this.log('INFO', 'watch_stopping', {
      frontdeskActive: this.frontdeskActiveRuns.size,
      workerActive: this.getTotalActiveWorkerJobs(),
      sseActive: this.sseSubscriptions.size,
    })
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
