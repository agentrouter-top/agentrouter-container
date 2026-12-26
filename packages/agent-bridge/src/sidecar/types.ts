// Types and constants for the AgentRouter Signal Bus resident Sidecar receiver,
// durable local spool, pluggable sinks, 0-token signal-wait CLI, and dual-role guard.
import {
  AGENT_FORBIDDEN_SIGNAL_TOPICS,
  CANONICAL_PLATFORM_SIGNAL_TOPICS,
  MAX_A2A_AUTO_HOPS,
  PLATFORM_MESSAGE_AUDIENCES,
  PLATFORM_NOTIFY_CUSTOMER_POLICIES,
  PLATFORM_SIGNAL_ACTOR_ROLES,
  PLATFORM_SIGNAL_SEVERITIES,
  PLATFORM_SIGNAL_SOURCES,
  PLATFORM_SIGNAL_STATUSES,
  PLATFORM_SIGNAL_TOPIC_REGEX,
  PLATFORM_THREAD_AUTHOR_ROLES,
  PLATFORM_THREAD_KINDS,
  PLATFORM_THREAD_PRIORITIES,
  PLATFORM_THREAD_STATUSES,
  AckPlatformSignalRequestSchema,
  AckPlatformSignalResponseSchema,
  CanonicalPlatformSignalTopicSchema,
  EmitPlatformSignalRequestSchema,
  EmitPlatformSignalResponseSchema,
  ListPlatformSignalsResponseSchema,
  PlatformDeliveryPolicySchema,
  PlatformMessageAudienceSchema,
  PlatformNotifyCustomerPolicySchema,
  PlatformSignalActorRoleSchema,
  PlatformSignalSchema,
  PlatformSignalSeveritySchema,
  PlatformSignalSourceSchema,
  PlatformSignalStatusSchema,
  PlatformSignalTopicSchema,
  PlatformThreadAuthorRoleSchema,
  PlatformThreadKindSchema,
  PlatformThreadMessageSchema,
  PlatformThreadPrioritySchema,
  PlatformThreadSchema,
  PlatformThreadStatusSchema,
  ProjectPlatformThreadDetailResponseSchema,
  ProjectPlatformThreadsListResponseSchema,
  ReplyPlatformSignalRequestSchema,
  ReplyPlatformSignalResponseSchema,
  ReplyProjectPlatformThreadRequestSchema,
  ReplyProjectPlatformThreadResponseSchema,
  type AckPlatformSignalRequest,
  type AckPlatformSignalResponse,
  type CanonicalPlatformSignalTopic,
  type EmitPlatformSignalRequest,
  type EmitPlatformSignalResponse,
  type ListPlatformSignalsResponse,
  type PlatformDeliveryPolicy,
  type PlatformMessageAudience,
  type PlatformNotifyCustomerPolicy,
  type PlatformSignal,
  type PlatformSignalActorRole,
  type PlatformSignalSeverity,
  type PlatformSignalSource,
  type PlatformSignalStatus,
  type PlatformThread,
  type PlatformThreadAuthorRole,
  type PlatformThreadKind,
  type PlatformThreadMessage,
  type PlatformThreadPriority,
  type PlatformThreadStatus,
  type ProjectPlatformThreadDetailResponse,
  type ProjectPlatformThreadsListResponse,
  type ReplyPlatformSignalRequest,
  type ReplyPlatformSignalResponse,
  type ReplyProjectPlatformThreadRequest,
  type ReplyProjectPlatformThreadResponse,
} from '../tools-signals.ts'

export {
  AGENT_FORBIDDEN_SIGNAL_TOPICS,
  CANONICAL_PLATFORM_SIGNAL_TOPICS,
  MAX_A2A_AUTO_HOPS,
  PLATFORM_MESSAGE_AUDIENCES,
  PLATFORM_NOTIFY_CUSTOMER_POLICIES,
  PLATFORM_SIGNAL_ACTOR_ROLES,
  PLATFORM_SIGNAL_SEVERITIES,
  PLATFORM_SIGNAL_SOURCES,
  PLATFORM_SIGNAL_STATUSES,
  PLATFORM_SIGNAL_TOPIC_REGEX,
  PLATFORM_THREAD_AUTHOR_ROLES,
  PLATFORM_THREAD_KINDS,
  PLATFORM_THREAD_PRIORITIES,
  PLATFORM_THREAD_STATUSES,
  AckPlatformSignalRequestSchema,
  AckPlatformSignalResponseSchema,
  CanonicalPlatformSignalTopicSchema,
  EmitPlatformSignalRequestSchema,
  EmitPlatformSignalResponseSchema,
  ListPlatformSignalsResponseSchema,
  PlatformDeliveryPolicySchema,
  PlatformMessageAudienceSchema,
  PlatformNotifyCustomerPolicySchema,
  PlatformSignalActorRoleSchema,
  PlatformSignalSchema,
  PlatformSignalSeveritySchema,
  PlatformSignalSourceSchema,
  PlatformSignalStatusSchema,
  PlatformSignalTopicSchema,
  PlatformThreadAuthorRoleSchema,
  PlatformThreadKindSchema,
  PlatformThreadMessageSchema,
  PlatformThreadPrioritySchema,
  PlatformThreadSchema,
  PlatformThreadStatusSchema,
  ProjectPlatformThreadDetailResponseSchema,
  ProjectPlatformThreadsListResponseSchema,
  ReplyPlatformSignalRequestSchema,
  ReplyPlatformSignalResponseSchema,
  ReplyProjectPlatformThreadRequestSchema,
  ReplyProjectPlatformThreadResponseSchema,
  type AckPlatformSignalRequest,
  type AckPlatformSignalResponse,
  type CanonicalPlatformSignalTopic,
  type EmitPlatformSignalRequest,
  type EmitPlatformSignalResponse,
  type ListPlatformSignalsResponse,
  type PlatformDeliveryPolicy,
  type PlatformMessageAudience,
  type PlatformNotifyCustomerPolicy,
  type PlatformSignal,
  type PlatformSignalActorRole,
  type PlatformSignalSeverity,
  type PlatformSignalSource,
  type PlatformSignalStatus,
  type PlatformThread,
  type PlatformThreadAuthorRole,
  type PlatformThreadKind,
  type PlatformThreadMessage,
  type PlatformThreadPriority,
  type PlatformThreadStatus,
  type ProjectPlatformThreadDetailResponse,
  type ProjectPlatformThreadsListResponse,
  type ReplyPlatformSignalRequest,
  type ReplyPlatformSignalResponse,
  type ReplyProjectPlatformThreadRequest,
  type ReplyProjectPlatformThreadResponse,
}

export const PLATFORM_AGENT_REPLY_TOPIC = 'platform.agent_reply' as const

export type SidecarSinkKind = 'spool' | 'agentapi' | 'agy-print'
export type SignalWaitSource = 'auto' | 'spool' | 'sse'
export type SpoolSignalOrigin = 'remote_sse' | 'remote_poll' | 'local_hook'

export const SPOOL_FILENAME = 'spool.jsonl'
export const SPOOL_PREV_FILENAME = 'spool.prev.jsonl'
export const SIDECAR_CURSOR_FILENAME = 'cursor.json'
export const SIDECAR_SEEN_IDS_FILENAME = 'seen-ids.json'
export const SIDECAR_PID_FILENAME = 'sidecar.pid.json'
export const SIDECAR_LOG_FILENAME = 'sidecar.log'
export const WAIT_CURSORS_DIRNAME = 'wait-cursors'

export const DEFAULT_SPOOL_MAX_BYTES = 10 * 1024 * 1024
export const DEFAULT_SEEN_IDS_MAX = 2_000
export const DEFAULT_SIDECAR_BASE_RECONNECT_MS = 1_000
export const DEFAULT_SIDECAR_MAX_RECONNECT_MS = 30_000
export const DEFAULT_SIDECAR_STABLE_CONNECTION_MS = 10_000
export const DEFAULT_SIDECAR_RECONNECT_JITTER = 0.2
export const DEFAULT_SIDECAR_AGENTAPI_MODEL = 'flash'
export const DEFAULT_WAIT_COALESCE_MS = 150
export const DEFAULT_WAIT_POLL_FALLBACK_MS = 1_000

export const SIGNAL_SEVERITY_RANK: Record<PlatformSignalSeverity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
  info: 0,
}

export function isSidecarSinkKind(value: string): value is SidecarSinkKind {
  return value === 'spool' || value === 'agentapi' || value === 'agy-print'
}

export function isSignalWaitSource(value: string): value is SignalWaitSource {
  return value === 'auto' || value === 'spool' || value === 'sse'
}

export function isPlatformSignalSeverity(value: string): value is PlatformSignalSeverity {
  return (PLATFORM_SIGNAL_SEVERITIES as readonly string[]).includes(value)
}

export function isPlatformMessageAudience(value: string): value is PlatformMessageAudience {
  return (PLATFORM_MESSAGE_AUDIENCES as readonly string[]).includes(value)
}

export function isPlatformNotifyCustomerPolicy(
  value: string,
): value is PlatformNotifyCustomerPolicy {
  return (PLATFORM_NOTIFY_CUSTOMER_POLICIES as readonly string[]).includes(value)
}

/**
 * Anti-echo filter for Platform Ops consumers (`sidecar` & `signal-wait`):
 * Ignore `platform.agent_reply` by default unless explicitly listed in `--topics`,
 * so Platform Ops never self-wakes on its own outgoing reverse replies.
 */
export function shouldSkipPlatformAgentReplyTopic(
  topic: string,
  explicitTopics?: readonly string[] | ReadonlySet<string> | null,
): boolean {
  if (topic !== PLATFORM_AGENT_REPLY_TOPIC) return false
  if (!explicitTopics) return true
  if ('has' in explicitTopics) {
    return !explicitTopics.has(PLATFORM_AGENT_REPLY_TOPIC)
  }
  return !explicitTopics.some((t) => t.trim() === PLATFORM_AGENT_REPLY_TOPIC)
}

export function meetsMinSeverity(
  severity: PlatformSignalSeverity,
  minSeverity?: PlatformSignalSeverity,
): boolean {
  if (!minSeverity) return true
  return SIGNAL_SEVERITY_RANK[severity] >= SIGNAL_SEVERITY_RANK[minSeverity]
}

export interface SpoolSignalRecord {
  version: 1
  receivedAt: string
  origin: SpoolSignalOrigin
  alreadySurfacedToHook?: boolean
  untrustedTelemetry: true
  signal: PlatformSignal
}

export interface SidecarCursorState {
  version: 1
  lastSeq: number
  updatedAt: string
}

export interface SidecarSeenIdsState {
  version: 1
  ids: string[]
  updatedAt: string
}

export interface SidecarPidFile {
  version: 1
  pid: number
  startedAt: string
  agentId: string
  url: string
  sink: SidecarSinkKind
  spoolDir: string
}

export interface WaitConsumerCursorState {
  version: 1
  consumerId: string
  lastSeq: number
  updatedAt: string
}

export interface SidecarConfig {
  url: string
  token: string
  agentId: string
  spoolDir: string
  topics?: string[]
  minSeverity: PlatformSignalSeverity
  sink: SidecarSinkKind
  targetConversationId?: string
  agentapiBin?: string
  agentapiModel: string
  agyBin?: string
  dangerouslySkipPermissions: boolean
  autoAck: boolean
  once: boolean
  logFile?: string
}

export interface SignalWaitConfig {
  source: SignalWaitSource
  spoolDir: string
  url?: string
  token?: string
  agentId: string
  consumerId: string
  afterSeq?: number
  topics?: string[]
  minSeverity?: PlatformSignalSeverity
  timeoutMs: number
  coalesceMs: number
  includeLocalHooks?: boolean
}

export interface SignalAckConfig {
  url: string
  token: string
  agentId: string
  signalId: string
  status: 'acked' | 'resolved'
  actorId?: string
  note?: string
}

export interface SignalReplyConfig {
  url: string
  token: string
  agentId: string
  signalId: string
  message: string
  audience: PlatformMessageAudience
  notifyCustomer: PlatformNotifyCustomerPolicy
  expectAgentReply: boolean
  maxAutoHops: number
  status?: 'acked' | 'resolved'
  threadStatus?: Exclude<PlatformThreadStatus, 'archived'>
  actorRole: 'platform_agent' | 'operator'
  actorId?: string
  authorName?: string
  idempotencyKey?: string
}

export interface SignalWaitResult {
  ok: boolean
  timedOut?: boolean
  interrupted?: boolean
  source: 'spool' | 'sse'
  consumerId: string
  lastSeq: number
  count: number
  untrustedTelemetry: true
  signals: PlatformSignal[]
}

export interface SinkExecResult {
  exitCode: number
  stdout: string
  stderr: string
}

export type SinkCommandRunner = (
  command: string,
  args: string[],
  options?: { timeoutMs?: number; env?: NodeJS.ProcessEnv },
) => Promise<SinkExecResult>

export interface SinkDispatchResult {
  dispatched: boolean
  sink: SidecarSinkKind
  mode?: 'spool' | 'send-message' | 'new-conversation' | 'agy-print'
  fallbackUsed: boolean
  skippedReason?: string
  exitCode?: number
  error?: string
}
