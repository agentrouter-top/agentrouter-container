// Deterministic Chunked Usage Metering, Durable Pending Fallback Queue,
// and Bounded Idle Catch-Up Target Discovery for AgentWatchDaemon.
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  computeBillableTokens,
  type ConversationUsageSteps,
  type ModelUsageBreakdown,
  type ReportProjectUsageRequest,
} from '@agentrouter-top/container-protocol'
import {
  MAX_USAGE_MODEL_LENGTH,
  MAX_USAGE_ROLE_LENGTH,
  MAX_USAGE_TYPE_NAME_LENGTH,
  buildAgyTreeUsageIdempotencyKey,
  type AgySubagentTreeUsageResult,
} from '../subagent-tree.ts'
import { renameWithRetry } from './state.ts'
import type { ProjectWatchState, WatchMode } from './types.ts'

export const MAX_USAGE_STEPS_PER_CONVERSATION_CHUNK = 250
export const MAX_USAGE_TOTAL_STEPS_PER_CHUNK = 250
export const MAX_USAGE_CONVERSATIONS_PER_CHUNK = 32
export const PENDING_USAGE_FILENAME = '.ar-pending-usage.json'
export const MAX_PERSISTED_PENDING_USAGE_ENTRIES = 64
export const DEFAULT_USAGE_CATCHUP_INTERVAL_MS = 60_000
export const MAX_USAGE_CATCHUP_PROJECTS_PER_SWEEP = 16

export interface DirtyUsageReportEntry {
  payload: ReportProjectUsageRequest
  conversationId: string | null
  maxStepIndex: number | null
  nextCursors: Record<string, number> | null
  durableFallback?: boolean
}

export interface BuildChunkedAgyUsagePayloadsOptions {
  projectId: string
  rootConversationId: string
  lane?: 'frontdesk' | 'worker'
  model?: string
  turnCount: number
  dispatchId?: string
  metadata?: Record<string, unknown>
  treeResult: AgySubagentTreeUsageResult
  maxStepsPerConversation?: number
  maxTotalStepsPerChunk?: number
  maxConversationsPerChunk?: number
}

export interface TrackedAgyCatchupTarget {
  conversationId: string
  lane: 'frontdesk' | 'worker' | undefined
  role: string
}

function clampField(val: string | undefined, maxLen: number): string | undefined {
  if (typeof val !== 'string') return undefined
  const trimmed = val.trim()
  return trimmed.length > 0 ? trimmed.slice(0, maxLen) : undefined
}

function summarizeChunkPayloads(
  conversationSteps: readonly ConversationUsageSteps[],
  fallbackModel?: string,
): {
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  byModel: Record<string, ModelUsageBreakdown>
} {
  let inputTokens = 0
  let cacheReadTokens = 0
  let outputTokens = 0
  const byModel: Record<string, ModelUsageBreakdown> = {}

  for (const conv of conversationSteps) {
    for (const step of conv.steps) {
      inputTokens += step.inputTokens
      cacheReadTokens += step.cacheReadTokens
      outputTokens += step.outputTokens

      const modelKey = (step.model ?? conv.model ?? fallbackModel ?? 'unknown').slice(0, 128)
      const existing = byModel[modelKey] ?? {
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        billableTokens: 0,
        stepCount: 0,
      }
      existing.inputTokens += step.inputTokens
      existing.cacheReadTokens += step.cacheReadTokens
      existing.outputTokens += step.outputTokens
      existing.stepCount = (existing.stepCount ?? 0) + 1
      existing.billableTokens = computeBillableTokens({
        inputTokens: existing.inputTokens,
        cacheReadTokens: existing.cacheReadTokens,
        outputTokens: existing.outputTokens,
      })
      byModel[modelKey] = existing
    }
  }

  return { inputTokens, cacheReadTokens, outputTokens, byModel }
}

/**
 * Deterministically split an `AgySubagentTreeUsageResult` into schema-safe HTTP chunks
 * (strictly bounded below `ConversationUsageStepsSchema.steps.max(500)`,
 * `ReportProjectUsageRequestSchema.conversationSteps.max(128)`, and the 2 MB HTTP body cap).
 *
 * - Exact token conservation: `sum(chunks) === exact treeResult totals`.
 * - Each chunk carries its own deterministic step-range `idempotencyKey`.
 * - `turnCount` is attributed ONLY to chunk 0 (`0` on chunks `1..N-1`).
 * - Each chunk's `nextCursors` advances each conversation ONLY through the steps confirmed in that chunk,
 *   so partial transient failures never skip later chunks and retries never double-bill.
 */
export function buildChunkedAgyUsagePayloads(
  options: BuildChunkedAgyUsagePayloadsOptions,
): DirtyUsageReportEntry[] {
  const { projectId, rootConversationId, lane, model, turnCount, dispatchId, treeResult } = options
  if (!treeResult.foundRootFile || treeResult.conversationSteps.length === 0) {
    return []
  }

  const maxStepsPerConv = Math.max(
    1,
    Math.min(500, options.maxStepsPerConversation ?? MAX_USAGE_STEPS_PER_CONVERSATION_CHUNK),
  )
  const maxTotalSteps = Math.max(
    1,
    Math.min(500, options.maxTotalStepsPerChunk ?? MAX_USAGE_TOTAL_STEPS_PER_CHUNK),
  )
  const maxConvsPerChunk = Math.max(
    1,
    Math.min(128, options.maxConversationsPerChunk ?? MAX_USAGE_CONVERSATIONS_PER_CHUNK),
  )

  // Deterministic ordering: root conversation first, then subagents sorted by conversationId
  const orderedConvs: ConversationUsageSteps[] = [...treeResult.conversationSteps]
    .filter((c) => c.steps.length > 0)
    .sort((a, b) => {
      if (a.conversationId === rootConversationId && b.conversationId !== rootConversationId) {
        return -1
      }
      if (b.conversationId === rootConversationId && a.conversationId !== rootConversationId) {
        return 1
      }
      return a.conversationId.localeCompare(b.conversationId)
    })
    .map((conv) => {
      const safeRole = clampField(conv.role, MAX_USAGE_ROLE_LENGTH)
      const safeTypeName = clampField(conv.typeName, MAX_USAGE_TYPE_NAME_LENGTH)
      const safeConvModel = clampField(conv.model, MAX_USAGE_MODEL_LENGTH)
      return {
        conversationId: conv.conversationId,
        ...(conv.parentConversationId ? { parentConversationId: conv.parentConversationId } : {}),
        ...(safeRole ? { role: safeRole } : {}),
        ...(safeTypeName ? { typeName: safeTypeName } : {}),
        ...(safeConvModel ? { model: safeConvModel } : {}),
        ...(conv.isSubagent !== undefined ? { isSubagent: conv.isSubagent } : {}),
        steps: [...conv.steps]
          .sort((a, b) => a.stepIndex - b.stepIndex)
          .map((step) => {
            const safeStepModel = clampField(step.model, MAX_USAGE_MODEL_LENGTH)
            return {
              ...step,
              ...(safeStepModel ? { model: safeStepModel } : {}),
            }
          }),
      }
    })

  if (orderedConvs.length === 0) {
    return []
  }

  // Track which chunk index is the FINAL chunk containing each conversationId
  const rawChunks: ConversationUsageSteps[][] = []
  let currentChunk: ConversationUsageSteps[] = []
  let currentStepCount = 0

  const flushCurrentChunk = () => {
    if (currentChunk.length > 0) {
      rawChunks.push(currentChunk)
      currentChunk = []
      currentStepCount = 0
    }
  }

  for (const conv of orderedConvs) {
    let offset = 0
    while (offset < conv.steps.length) {
      if (currentChunk.length >= maxConvsPerChunk || currentStepCount >= maxTotalSteps) {
        flushCurrentChunk()
      }
      const remainingTotal = maxTotalSteps - currentStepCount
      const take = Math.min(maxStepsPerConv, remainingTotal, conv.steps.length - offset)
      if (take <= 0) {
        flushCurrentChunk()
        continue
      }
      const slice = conv.steps.slice(offset, offset + take)
      currentChunk.push({
        ...conv,
        steps: slice,
      })
      currentStepCount += slice.length
      offset += slice.length
    }
  }
  flushCurrentChunk()

  const lastChunkIdxByConv = new Map<string, number>()
  for (let i = 0; i < rawChunks.length; i += 1) {
    for (const conv of rawChunks[i]!) {
      lastChunkIdxByConv.set(conv.conversationId, i)
    }
  }

  const baseMetadata: Record<string, unknown> = {
    ...(options.metadata ?? {}),
    ...(dispatchId ? { dispatchId } : {}),
  }
  const hasBaseMetadata = Object.keys(baseMetadata).length > 0

  const entries: DirtyUsageReportEntry[] = []
  for (let i = 0; i < rawChunks.length; i += 1) {
    const chunkConvs = rawChunks[i]!
    const idempotencyKey = buildAgyTreeUsageIdempotencyKey(
      projectId,
      rootConversationId,
      chunkConvs,
    )
    if (!idempotencyKey) continue

    const isSingleRootOnly =
      chunkConvs.length === 1 && chunkConvs[0]!.conversationId === rootConversationId
    const totals = summarizeChunkPayloads(chunkConvs, model)

    const chunkCursors: Record<string, number> = {}
    for (const conv of chunkConvs) {
      const lastStepInChunk = conv.steps[conv.steps.length - 1]!.stepIndex
      const isFinalForConv = lastChunkIdxByConv.get(conv.conversationId) === i
      const fullCursor = treeResult.nextCursors[conv.conversationId]
      chunkCursors[conv.conversationId] =
        isFinalForConv && fullCursor !== undefined
          ? Math.max(lastStepInChunk, fullCursor)
          : lastStepInChunk
    }

    // On the final chunk, also include any tracked conversations from treeResult.nextCursors
    // that had 0 billable steps in this pass (e.g., non-token steps only).
    if (i === rawChunks.length - 1) {
      for (const [cid, cursorVal] of Object.entries(treeResult.nextCursors)) {
        if (!Object.prototype.hasOwnProperty.call(chunkCursors, cid)) {
          chunkCursors[cid] = cursorVal
        }
      }
    }

    const chunkMetadata =
      rawChunks.length > 1
        ? { ...baseMetadata, usageChunkIndex: i, usageChunkCount: rawChunks.length }
        : hasBaseMetadata
          ? baseMetadata
          : undefined

    const safeTopModel = clampField(model, MAX_USAGE_MODEL_LENGTH)
    const payload: ReportProjectUsageRequest = {
      idempotencyKey,
      ...(lane ? { lane } : {}),
      runner: 'agy',
      ...(safeTopModel ? { model: safeTopModel } : {}),
      conversationId: rootConversationId,
      turnCount: i === 0 ? turnCount : 0,
      inputTokens: totals.inputTokens,
      cacheReadTokens: totals.cacheReadTokens,
      outputTokens: totals.outputTokens,
      ...(isSingleRootOnly ? { steps: chunkConvs[0]!.steps } : {}),
      conversationSteps: chunkConvs,
      subagentRunsCount: i === 0 ? treeResult.subagentRunsCount : 0,
      byModel: totals.byModel,
      ...(chunkMetadata ? { metadata: chunkMetadata } : {}),
    }

    entries.push({
      payload,
      conversationId: rootConversationId,
      maxStepIndex: chunkCursors[rootConversationId] ?? null,
      nextCursors: chunkCursors,
    })
  }

  return entries
}

/**
 * Resolve all `agy` conversations eligible for automatic startup/idle usage catch-up on a project.
 *
 * Strict safety rule: ONLY includes conversations that already have an explicit watermark entry in
 * `state.transcriptCursors` (including `-1` written on Frame 1 for brand-new conversations).
 * This guarantees:
 *  - Every interrupted, crashed, restarted, warm-pool, or post-`/clear` conversation is caught up.
 *  - Pre-step-billing legacy conversations (absent from `transcriptCursors`) are NEVER retroactively billed.
 */
export function collectTrackedAgyCatchupTargets(
  state: ProjectWatchState,
  mode: WatchMode,
): TrackedAgyCatchupTarget[] {
  const cursors = state.transcriptCursors ?? {}
  const hasCursor = (cid: string | null | undefined): cid is string =>
    typeof cid === 'string' &&
    cid.trim().length > 0 &&
    Object.prototype.hasOwnProperty.call(cursors, cid)

  const seen = new Set<string>()
  const targets: TrackedAgyCatchupTarget[] = []
  const push = (
    cid: string | null | undefined,
    lane: 'frontdesk' | 'worker' | undefined,
    role: string,
  ) => {
    if (!hasCursor(cid) || seen.has(cid)) return
    seen.add(cid)
    targets.push({ conversationId: cid, lane, role })
  }

  const frontdeskLane: 'frontdesk' | undefined = mode === 'single' ? undefined : 'frontdesk'
  const workerLane: 'worker' | undefined = mode === 'single' ? undefined : 'worker'

  // 1. Active frontdesk / single-lane root first
  push(state.frontdeskConversationId, frontdeskLane, mode === 'single' ? 'agent' : 'coordinator')
  push(state.conversationId, frontdeskLane, mode === 'single' ? 'agent' : 'coordinator')

  // 2. Active worker & specialist roots
  push(state.workerConversationId, workerLane, 'worker')
  const specEntries = Object.entries(state.specialistConversations ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  )
  for (const [roleKey, cid] of specEntries) {
    push(cid, workerLane, roleKey || 'worker')
  }

  // 3. Any remaining tracked conversation IDs (e.g., archived specialists, pre-`/clear` roots, or
  // detached subagents): fail-closed to gated `worker` lane in `dual` mode so archived/subagent
  // catch-up can NEVER drain the customer's protected frontdesk floor!
  for (const cid of Object.keys(cursors).sort()) {
    push(cid, workerLane, mode === 'single' ? 'agent' : 'archived_worker')
  }

  return targets
}

function isValidDirtyUsageEntry(raw: unknown): raw is DirtyUsageReportEntry {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const rec = raw as Record<string, unknown>
  if (!rec.payload || typeof rec.payload !== 'object' || Array.isArray(rec.payload)) return false
  const payload = rec.payload as Record<string, unknown>
  if (typeof payload.idempotencyKey !== 'string' || !payload.idempotencyKey.trim()) return false
  return true
}

/**
 * Load durably persisted deferred usage reports (if any) from `<sandboxDir>/.ar-pending-usage.json`.
 */
export async function readPendingUsageEntries(sandboxDir: string): Promise<DirtyUsageReportEntry[]> {
  const filePath = path.join(sandboxDir, PENDING_USAGE_FILENAME)
  try {
    const raw = await readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isValidDirtyUsageEntry).slice(0, MAX_PERSISTED_PENDING_USAGE_ENTRIES)
  } catch {
    return []
  }
}

/**
 * Atomically persist deferred usage entries to `<sandboxDir>/.ar-pending-usage.json`,
 * or delete the file cleanly when the queue is empty.
 */
export async function writePendingUsageEntriesAtomic(
  sandboxDir: string,
  entries: readonly DirtyUsageReportEntry[],
): Promise<void> {
  const filePath = path.join(sandboxDir, PENDING_USAGE_FILENAME)
  if (entries.length === 0) {
    await rm(filePath, { force: true }).catch(() => {})
    return
  }
  await mkdir(sandboxDir, { recursive: true })
  const bounded = entries.slice(0, MAX_PERSISTED_PENDING_USAGE_ENTRIES)
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`
  await writeFile(tmpPath, `${JSON.stringify(bounded, null, 2)}\n`, 'utf8')
  await renameWithRetry(tmpPath, filePath)
}
