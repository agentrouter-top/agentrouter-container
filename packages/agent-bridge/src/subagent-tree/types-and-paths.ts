// Shared constants, types, path guards, and primitive helpers for `agy` subagent-tree traversal.
import os from 'node:os'
import path from 'node:path'
import type {
  ConversationUsageSteps,
  ModelUsageBreakdown,
  UsageReportStep,
} from '@agentrouter-top/container-protocol'
import type { SubagentTreeSnapshot } from '../edge-filter.ts'

export const DEFAULT_SUBAGENT_MAX_DEPTH = 6
export const DEFAULT_SUBAGENT_MAX_NODES = 128
export const DEFAULT_SUBAGENT_MAX_CONCURRENT_READS = 4
export const DEFAULT_TRANSCRIPT_RETRY_DELAYS_MS: readonly number[] = [0, 50, 150, 300]
export const DEFAULT_MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024
export const MAX_SAFE_CONVERSATION_ID_LENGTH = 128
export const MAX_USAGE_ROLE_LENGTH = 120
export const MAX_USAGE_TYPE_NAME_LENGTH = 120
export const MAX_USAGE_MODEL_LENGTH = 128

const SAFE_CONVERSATION_ID_RE = /^[A-Za-z0-9._-]+$/

/** Transient FS error codes retried when reading `transcript.jsonl` (includes delayed file creation). */
export const RETRYABLE_FS_ERRORS = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOENT'])

/** Transient Windows file-lock error codes retried when reading `swarm/members.json` (excludes ENOENT). */
export const RETRYABLE_LOCK_FS_ERRORS = new Set(['EBUSY', 'EPERM', 'EACCES'])

export interface CreatedSubagentPayload {
  conversationId: string
  role?: string
  typeName?: string
  model?: string
}

export interface ExtractAgyTranscriptStepsResult {
  steps: UsageReportStep[]
  maxStepIndex: number
  foundFile: boolean
}

export interface CollectAgySubagentTreeUsageOptions {
  projectId?: string
  rootConversationId: string
  cursors?: Readonly<Record<string, number>>
  env?: Record<string, string | undefined>
  maxDepth?: number
  maxNodes?: number
  maxConcurrentReads?: number
  retryDelaysMs?: readonly number[]
  maxTranscriptBytes?: number
  rootRole?: string
  rootTypeName?: string
  rootModel?: string
}

export interface AgySubagentTreeUsageResult {
  conversationSteps: ConversationUsageSteps[]
  totals: {
    inputTokens: number
    cacheReadTokens: number
    outputTokens: number
    totalSteps: number
  }
  byModel: Record<string, ModelUsageBreakdown>
  subagentRunsCount: number
  nextCursors: Record<string, number>
  treeSnapshot: SubagentTreeSnapshot
  foundRootFile: boolean
  idempotencyKey: string | null
  hasRunningBillableStep: boolean
}

export interface CollectBaselineTreeCursorsOptions {
  rootConversationId: string
  existingCursors?: Readonly<Record<string, number>>
  env?: Record<string, string | undefined>
  maxDepth?: number
  maxNodes?: number
  maxConcurrentReads?: number
  retryDelaysMs?: readonly number[]
  maxTranscriptBytes?: number
}

export interface PendingToolCall {
  name: string
  toolCallId?: string
  role?: string
  typeName?: string
  model?: string
}

export interface DiscoveredChildEdge {
  conversationId: string
  role?: string
  typeName?: string
  model?: string
}

export interface ParsedTranscriptData {
  foundFile: boolean
  earliestRunningStepIndex: number | null
  maxCompletedStepIndex: number
  billedSteps: UsageReportStep[]
  children: DiscoveredChildEdge[]
  allStepsTotals: {
    stepCount: number
    inputTokens: number
    cacheReadTokens: number
    outputTokens: number
  }
  primaryModel?: string
  status: 'running' | 'done' | 'error'
  toolNames: string[]
  toolSummaries: string[]
  thinkingSummary?: string
}

export function clampOptionalField(val: string | undefined, maxLen: number): string | undefined {
  if (typeof val !== 'string') return undefined
  const trimmed = val.trim()
  return trimmed.length > 0 ? trimmed.slice(0, maxLen) : undefined
}

export function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function parseNonNegInt(val: unknown): number {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return 0
  return Math.floor(val)
}

export function hasPositiveTokenCount(obj: Record<string, unknown>): boolean {
  return (
    parseNonNegInt(obj.input_tokens) > 0 ||
    parseNonNegInt(obj.cache_read_tokens) > 0 ||
    parseNonNegInt(obj.output_tokens) > 0
  )
}

/**
 * Determine whether a transcript step is an LLM-producing / billable step whose token counts may
 * still be streaming while `status === "RUNNING"`.
 *
 * Non-billable tool/lifecycle steps (`GENERIC`, `TOOL_RESULT`, `USER_INPUT`, `SYSTEM_MESSAGE`,
 * `ERROR_MESSAGE`) with 0 tokens frequently remain `status: "RUNNING"` permanently in `agy`'s
 * append-only `transcript.jsonl` when a command or background task is detached; they MUST NEVER
 * freeze billing or clamp `maxCompletedStepIndex` for subsequent `PLANNER_RESPONSE` / `CHECKPOINT` steps.
 */
export function isBillableStepCandidate(obj: Record<string, unknown>): boolean {
  if (hasPositiveTokenCount(obj)) return true
  const stepType = typeof obj.type === 'string' ? obj.type.trim().toUpperCase() : ''
  return stepType === 'PLANNER_RESPONSE' || stepType === 'CHECKPOINT'
}

export function parseOptionalIsoDate(val: unknown): string | undefined {
  if (typeof val !== 'string' || !val.trim()) return undefined
  const ms = Date.parse(val)
  if (!Number.isFinite(ms)) return undefined
  return new Date(ms).toISOString()
}

export function normalizeRetryDelays(retryDelaysMs?: readonly number[]): readonly number[] {
  if (!retryDelaysMs || retryDelaysMs.length === 0) return [0]
  return retryDelaysMs
}

export function normalizeMaxTranscriptBytes(maxTranscriptBytes?: number): number {
  if (
    typeof maxTranscriptBytes !== 'number' ||
    !Number.isFinite(maxTranscriptBytes) ||
    maxTranscriptBytes < 0
  ) {
    return DEFAULT_MAX_TRANSCRIPT_BYTES
  }
  return Math.floor(maxTranscriptBytes)
}

/**
 * Resolve the Antigravity (`agy`) CLI App Data directory containing `brain/<conversationId>/.system_generated/logs/transcript.jsonl`.
 */
export function resolveAgyAppDataDir(
  env: Record<string, string | undefined> = process.env,
): string {
  const explicit = env.AGY_APP_DATA_DIR?.trim() || env.ANTIGRAVITY_APP_DATA_DIR?.trim()
  if (explicit) return path.resolve(explicit)
  return path.join(os.homedir(), '.gemini', 'antigravity-cli')
}

/**
 * Validate that a `conversationId` is a safe single path segment (strict safe charset, `<= 128` chars,
 * no path separators, traversal sequences, whitespace, or null bytes).
 */
export function isSafeConversationId(conversationId: string): boolean {
  const cleanId = conversationId.trim()
  return Boolean(
    cleanId &&
      cleanId.length <= MAX_SAFE_CONVERSATION_ID_LENGTH &&
      SAFE_CONVERSATION_ID_RE.test(cleanId) &&
      cleanId !== '.' &&
      cleanId !== '..' &&
      !cleanId.includes('..'),
  )
}

/**
 * Resolve `transcript.jsonl` path for an `agy` conversationId with strict path-traversal protection.
 * Never trusts arbitrary filesystem paths from `logAbsoluteUri`.
 */
export function getAgyTranscriptPath(
  conversationId: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const cleanId = conversationId.trim()
  if (!isSafeConversationId(cleanId)) {
    throw new Error(`Invalid conversationId for transcript path: ${conversationId}`)
  }
  return path.join(
    resolveAgyAppDataDir(env),
    'brain',
    cleanId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  )
}

export function getAgySwarmMembersPath(
  conversationId: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const cleanId = conversationId.trim()
  if (!isSafeConversationId(cleanId)) {
    throw new Error(`Invalid conversationId for swarm members path: ${conversationId}`)
  }
  return path.join(
    resolveAgyAppDataDir(env),
    'brain',
    cleanId,
    '.system_generated',
    'swarm',
    'members.json',
  )
}
