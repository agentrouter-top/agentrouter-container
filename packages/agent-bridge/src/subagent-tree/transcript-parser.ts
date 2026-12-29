// Streaming-capable single-pass `agy` `transcript.jsonl` parser with `RUNNING`-step clamping
// and monotonic per-`step_index` token/status merging.
import type { UsageReportStep } from '@agentrouter-top/container-protocol'
import { sanitizeEdgeText } from '../edge-filter.ts'
import { pairGenericSubagentResult, recordToolCalls } from './tool-call-pairing.ts'
import {
  MAX_USAGE_MODEL_LENGTH,
  clampOptionalField,
  isBillableStepCandidate,
  parseNonNegInt,
  parseOptionalIsoDate,
  type DiscoveredChildEdge,
  type ParsedTranscriptData,
  type PendingToolCall,
} from './types-and-paths.ts'

interface StepAccumulatorRecord {
  stepIndex: number
  status: string | undefined
  isTerminalDone: boolean
  isBillableCandidate: boolean
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  model?: string
  createdAt?: string
}

export interface TranscriptLineParser {
  feedLine(line: string): void
  finalize(): Omit<ParsedTranscriptData, 'foundFile'>
}

function mergeStepRecord(
  stepRecords: Map<number, StepAccumulatorRecord>,
  stepIndex: number,
  obj: Record<string, unknown>,
): void {
  const incomingStatus = typeof obj.status === 'string' ? obj.status : undefined
  const incomingBillable = isBillableStepCandidate(obj)
  const inputTokens = parseNonNegInt(obj.input_tokens)
  const cacheReadTokens = parseNonNegInt(obj.cache_read_tokens)
  const outputTokens = parseNonNegInt(obj.output_tokens)
  const model = clampOptionalField(
    typeof obj.model === 'string' ? obj.model : undefined,
    MAX_USAGE_MODEL_LENGTH,
  )
  const createdAt = parseOptionalIsoDate(obj.created_at)

  const existing = stepRecords.get(stepIndex)
  if (!existing) {
    stepRecords.set(stepIndex, {
      stepIndex,
      status: incomingStatus,
      isTerminalDone: incomingStatus === 'DONE',
      isBillableCandidate: incomingBillable,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      ...(model ? { model } : {}),
      ...(createdAt ? { createdAt } : {}),
    })
    return
  }

  // Never let an out-of-order RUNNING (or status-less) line downgrade a DONE step back to RUNNING.
  if (incomingStatus === 'DONE') {
    existing.status = 'DONE'
    existing.isTerminalDone = true
  } else if (!existing.isTerminalDone) {
    existing.status = incomingStatus
  } else if (incomingStatus !== undefined && incomingStatus !== 'RUNNING') {
    existing.status = incomingStatus
  }

  existing.isBillableCandidate = existing.isBillableCandidate || incomingBillable
  // Monotonic per-counter merge prevents repeated/out-of-order lines for the same step_index from dropping tokens.
  existing.inputTokens = Math.max(existing.inputTokens, inputTokens)
  existing.cacheReadTokens = Math.max(existing.cacheReadTokens, cacheReadTokens)
  existing.outputTokens = Math.max(existing.outputTokens, outputTokens)
  if (model && (incomingStatus !== 'RUNNING' || !existing.model)) {
    existing.model = model
  }
  if (createdAt && (incomingStatus !== 'RUNNING' || !existing.createdAt)) {
    existing.createdAt = createdAt
  }
}

/**
 * Create a bounded-memory streaming line parser for `agy` `transcript.jsonl`.
 * Used identically by both the fast-path `readFile` parser and the oversized streaming reader.
 */
export function createTranscriptLineParser(afterStepIndex: number): TranscriptLineParser {
  const stepRecords = new Map<number, StepAccumulatorRecord>()
  const byToolCallId = new Map<string, PendingToolCall>()
  const pendingToolCalls: PendingToolCall[] = []
  const discoveredChildrenMap = new Map<string, DiscoveredChildEdge>()
  const toolNameSet = new Set<string>()
  const toolSummaryList: string[] = []

  let sawError = false
  let highestStepIndex = -1
  let latestThinking: string | undefined

  return {
    feedLine(line: string): void {
      const trimmed = line.trim()
      if (!trimmed || !trimmed.startsWith('{')) return
      let obj: Record<string, unknown>
      try {
        const parsed = JSON.parse(trimmed)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
        obj = parsed as Record<string, unknown>
      } catch {
        // Partial / malformed trailing JSONL line — ignore safely
        return
      }

      const rawStepIndex = obj.step_index
      const stepIndex =
        typeof rawStepIndex === 'number' && Number.isInteger(rawStepIndex) && rawStepIndex >= 0
          ? rawStepIndex
          : null

      if (stepIndex !== null) {
        mergeStepRecord(stepRecords, stepIndex, obj)
        if (stepIndex > highestStepIndex) {
          highestStepIndex = stepIndex
        }
      }
      if (
        obj.status === 'ERROR' ||
        obj.status === 'FAILED' ||
        obj.status === 'FAILURE' ||
        obj.is_error === true
      ) {
        sawError = true
      }

      // Always scan FULL graph (0..N) for invoke_subagent calls and GENERIC subagent creation results
      recordToolCalls(obj, toolNameSet, toolSummaryList, pendingToolCalls, byToolCallId)

      const rawThinking =
        typeof obj.thinking === 'string'
          ? obj.thinking
          : typeof obj.thought === 'string'
            ? obj.thought
            : undefined
      if (rawThinking && rawThinking.trim()) {
        const cleaned = sanitizeEdgeText(rawThinking, { maxChars: 300 })
        if (cleaned) latestThinking = cleaned
      }

      pairGenericSubagentResult(obj, pendingToolCalls, byToolCallId, discoveredChildrenMap)
    },

    finalize(): Omit<ParsedTranscriptData, 'foundFile'> {
      let earliestRunningStepIndex: number | null = null
      for (const [idx, rec] of stepRecords.entries()) {
        if (
          rec.status === 'RUNNING' &&
          rec.isBillableCandidate &&
          (earliestRunningStepIndex === null || idx < earliestRunningStepIndex)
        ) {
          earliestRunningStepIndex = idx
        }
      }
      const hasTrailingRunningStep =
        highestStepIndex >= 0 && stepRecords.get(highestStepIndex)?.status === 'RUNNING'

      const sortedRecords = [...stepRecords.values()].sort((a, b) => a.stepIndex - b.stepIndex)
      let maxCompletedStepIndex = afterStepIndex
      let primaryModel: string | undefined
      let allStepCount = 0
      let allInputTokens = 0
      let allCacheReadTokens = 0
      let allOutputTokens = 0
      const rawBilledSteps: UsageReportStep[] = []

      for (const rec of sortedRecords) {
        const isBlockedByRunning =
          (rec.status === 'RUNNING' && rec.isBillableCandidate) ||
          (earliestRunningStepIndex !== null && rec.stepIndex >= earliestRunningStepIndex)
        if (isBlockedByRunning) continue

        // Never advance the watermark onto a still-RUNNING step (protects trailing unknown/future
        // step types that start at 0 tokens while still allowing later DONE steps to advance past
        // permanent mid-transcript GENERIC:RUNNING background-task lines).
        if (rec.status !== 'RUNNING' && rec.stepIndex > maxCompletedStepIndex) {
          maxCompletedStepIndex = rec.stepIndex
        }
        if (rec.model) {
          primaryModel = rec.model
        }
        if (rec.inputTokens === 0 && rec.cacheReadTokens === 0 && rec.outputTokens === 0) {
          continue
        }

        allStepCount += 1
        allInputTokens += rec.inputTokens
        allCacheReadTokens += rec.cacheReadTokens
        allOutputTokens += rec.outputTokens

        if (rec.stepIndex <= afterStepIndex) continue

        rawBilledSteps.push({
          stepIndex: rec.stepIndex,
          ...(rec.model ? { model: rec.model } : {}),
          inputTokens: rec.inputTokens,
          cacheReadTokens: rec.cacheReadTokens,
          outputTokens: rec.outputTokens,
          ...(rec.createdAt ? { createdAt: rec.createdAt } : {}),
        })
      }

      // Clamp maxCompletedStepIndex strictly below earliestRunningStepIndex (billable/LLM steps only)
      if (earliestRunningStepIndex !== null) {
        const runningClamp = earliestRunningStepIndex - 1
        if (maxCompletedStepIndex > runningClamp) {
          maxCompletedStepIndex = Math.max(afterStepIndex, runningClamp)
        }
      }

      const billedSteps = rawBilledSteps.map((step) =>
        !step.model && primaryModel ? { ...step, model: primaryModel } : step,
      )
      const finalStatus: 'running' | 'done' | 'error' =
        earliestRunningStepIndex !== null || hasTrailingRunningStep
          ? 'running'
          : sawError
            ? 'error'
            : 'done'

      return {
        earliestRunningStepIndex,
        maxCompletedStepIndex,
        billedSteps,
        children: [...discoveredChildrenMap.values()],
        allStepsTotals: {
          stepCount: allStepCount,
          inputTokens: allInputTokens,
          cacheReadTokens: allCacheReadTokens,
          outputTokens: allOutputTokens,
        },
        primaryModel,
        status: finalStatus,
        toolNames: [...toolNameSet].slice(0, 64),
        toolSummaries: toolSummaryList.slice(0, 32),
        ...(latestThinking ? { thinkingSummary: latestThinking } : {}),
      }
    },
  }
}

export function parseTranscriptContent(
  raw: string,
  afterStepIndex: number,
): Omit<ParsedTranscriptData, 'foundFile'> {
  const parser = createTranscriptLineParser(afterStepIndex)
  let start = 0
  while (start <= raw.length) {
    const nl = raw.indexOf('\n', start)
    const end = nl === -1 ? raw.length : nl
    if (end > start) {
      parser.feedLine(raw.slice(start, end))
    }
    if (nl === -1) break
    start = nl + 1
  }
  return parser.finalize()
}
