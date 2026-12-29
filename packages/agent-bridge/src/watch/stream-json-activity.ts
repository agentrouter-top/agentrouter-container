// Stream-JSON usage & step-activity frame parsing helpers for local AI CLI runners.
import { resolveCliStreamProfile } from '@agentrouter-top/container-protocol'
import type { RunnerTurnUsage } from './types.ts'
export function parseNonNegInt(val: unknown): number {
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

export interface StreamJsonStepActivity {
  kind: 'init' | 'tool_start' | 'tool_done' | 'thinking' | 'text_delta' | 'result'
  toolName?: string
  toolCallId?: string
  args?: Record<string, unknown>
  toolOutput?: string
  failed?: boolean
  waiting?: boolean
  model?: string
  thoughtText?: string
  thoughtDelta?: string
  thoughtDone?: boolean
  stepIndex?: number
  state?: string
  timestampMs: number
}

const STREAM_DONE_STATES = new Set(['DONE', 'COMPLETED', 'SUCCESS', 'FINISHED'])
const STREAM_WAITING_STATES = new Set(['WAITING', 'PENDING', 'PAUSED', 'QUEUED', 'AWAITING'])
const STREAM_FAILED_STATES = new Set(['ERROR', 'FAILED', 'FAILURE', 'CANCELLED', 'CANCELED'])

function unwrapMaybeJsonString(val: unknown): unknown {
  if (typeof val !== 'string') return val
  let cur = val.trim()
  for (let i = 0; i < 2; i += 1) {
    if (cur.startsWith('"') && cur.endsWith('"') && cur.length >= 2) {
      try {
        const parsed = JSON.parse(cur)
        if (typeof parsed === 'string') {
          cur = parsed
          continue
        }
      } catch {
        break
      }
    }
    break
  }
  return cur
}

export function parseStreamToolArgs(raw: unknown): Record<string, unknown> | undefined {
  let obj: Record<string, unknown> | undefined
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>
  } else if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>
      }
    } catch {
      return undefined
    }
  }
  if (!obj) return undefined
  const unwrapped: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    unwrapped[k] = unwrapMaybeJsonString(v)
  }
  return unwrapped
}

function readBoundedString(raw: unknown, maxChars = 4096): string | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed ? trimmed.slice(0, maxChars) : undefined
  }
  if (raw && typeof raw === 'object') {
    try {
      const json = JSON.stringify(raw)
      return json ? json.slice(0, maxChars) : undefined
    } catch {
      return undefined
    }
  }
  return undefined
}

function extractEmbeddedThoughtTagContent(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw) return undefined
  const matches = [...raw.matchAll(/<(?:thought|think)\b[^>]*>([\s\S]*?)<\/(?:thought|think)>/gi)]
  if (matches.length === 0) return undefined
  const combined = matches
    .map((m) => (m[1] ?? '').trim())
    .filter(Boolean)
    .join('\n')
    .trim()
  return combined || undefined
}

/**
 * Shared parser turning any `agy --output-format stream-json` NDJSON object into
 * normalized `StreamJsonStepActivity` pulses (thoughts, thought deltas, tool calls, outcomes).
 * Used identically by `StreamJsonTurnAccumulator` and `AgyWarmFrontdeskPool`.
 */
export function extractStepActivitiesFromStreamJsonFrame(
  parsed: Record<string, unknown>,
  nowMs: number,
): StreamJsonStepActivity[] {
  const out: StreamJsonStepActivity[] = []
  const eventName = typeof parsed.event === 'string' ? parsed.event.toLowerCase() : ''

  if (eventName === 'init') {
    out.push({ kind: 'init', timestampMs: nowMs })
    return out
  }

  if (eventName === 'result') {
    out.push({ kind: 'result', timestampMs: nowMs })
    return out
  }

  // Direct top-level thinking/thought events emitted by some CLI builds
  if (eventName === 'thinking' || eventName === 'thought' || eventName === 'reasoning') {
    const thoughtText = readBoundedString(
      parsed.thinking ?? parsed.thought ?? parsed.reasoning ?? parsed.summary ?? parsed.text,
      8192,
    )
    const thoughtDelta = readBoundedString(
      parsed.thinking_delta ?? parsed.thought_delta ?? parsed.reasoning_delta ?? parsed.delta,
      4096,
    )
    const state =
      typeof parsed.state === 'string'
        ? parsed.state
        : typeof parsed.status === 'string'
          ? parsed.status
          : undefined
    const upperState = state?.toUpperCase() ?? ''
    out.push({
      kind: 'thinking',
      ...(thoughtText ? { thoughtText } : {}),
      ...(thoughtDelta ? { thoughtDelta } : {}),
      thoughtDone: STREAM_DONE_STATES.has(upperState),
      stepIndex: typeof parsed.step_index === 'number' ? parsed.step_index : undefined,
      state,
      timestampMs: nowMs,
    })
    return out
  }

  const stepUpdate =
    parsed.step_update &&
    typeof parsed.step_update === 'object' &&
    !Array.isArray(parsed.step_update)
      ? (parsed.step_update as Record<string, unknown>)
      : null

  if (eventName !== 'step_update' || !stepUpdate) {
    return out
  }

  const stepIndex = typeof stepUpdate.step_index === 'number' ? stepUpdate.step_index : undefined
  const stepState =
    typeof stepUpdate.state === 'string'
      ? stepUpdate.state
      : typeof stepUpdate.status === 'string'
        ? stepUpdate.status
        : undefined
  const upperStepState = stepState?.toUpperCase() ?? ''
  const stepIsDone = STREAM_DONE_STATES.has(upperStepState)
  const stepIsWaiting = STREAM_WAITING_STATES.has(upperStepState)
  const stepIsFailed =
    STREAM_FAILED_STATES.has(upperStepState) ||
    stepUpdate.is_error === true ||
    (typeof stepUpdate.exit_code === 'number' && stepUpdate.exit_code !== 0)
  const stepModel =
    typeof stepUpdate.model === 'string' && stepUpdate.model.trim()
      ? stepUpdate.model.trim()
      : typeof parsed.model === 'string' && parsed.model.trim()
        ? parsed.model.trim()
        : undefined

  const toolCalls = Array.isArray(stepUpdate.tool_calls) ? stepUpdate.tool_calls : []
  const singleTool =
    (stepUpdate.tool_call &&
    typeof stepUpdate.tool_call === 'object' &&
    !Array.isArray(stepUpdate.tool_call)
      ? (stepUpdate.tool_call as Record<string, unknown>)
      : null) ??
    (typeof stepUpdate.tool_name === 'string' || typeof stepUpdate.toolName === 'string'
      ? stepUpdate
      : null)
  const hasTools = toolCalls.length > 0 || singleTool !== null

  // 1. Capture rich thinking / thought / reasoning text or deltas BEFORE tools (same planner frame often carries both)
  const embeddedThought =
    extractEmbeddedThoughtTagContent(stepUpdate.text_delta) ??
    extractEmbeddedThoughtTagContent(stepUpdate.content)
  const thoughtText =
    readBoundedString(
      stepUpdate.thinking ??
        stepUpdate.thought ??
        stepUpdate.reasoning ??
        stepUpdate.thinking_summary ??
        stepUpdate.thought_summary,
      8192,
    ) ?? embeddedThought
  const thoughtDelta = readBoundedString(
    stepUpdate.thinking_delta ?? stepUpdate.thought_delta ?? stepUpdate.reasoning_delta,
    4096,
  )

  if (thoughtText || thoughtDelta) {
    out.push({
      kind: 'thinking',
      ...(thoughtText ? { thoughtText } : {}),
      ...(thoughtDelta ? { thoughtDelta } : {}),
      thoughtDone: stepIsDone || hasTools,
      stepIndex,
      state: stepState,
      timestampMs: nowMs,
    })
  }

  // 2. Capture tool calls (with args, output hints, and failure status)
  let emittedTool = false
  for (const rawTc of toolCalls) {
    if (!rawTc || typeof rawTc !== 'object' || Array.isArray(rawTc)) continue
    const tc = rawTc as Record<string, unknown>
    const name = typeof tc.name === 'string' ? tc.name.trim() : ''
    if (!name) continue
    const tcId =
      typeof tc.id === 'string'
        ? tc.id.trim()
        : typeof tc.tool_call_id === 'string'
          ? tc.tool_call_id.trim()
          : undefined
    const tcState =
      typeof tc.state === 'string'
        ? tc.state
        : typeof tc.status === 'string'
          ? tc.status
          : stepState
    const tcUpper = tcState?.toUpperCase() ?? ''
    const tcWaiting = stepIsWaiting || STREAM_WAITING_STATES.has(tcUpper)
    const tcFailed =
      stepIsFailed ||
      STREAM_FAILED_STATES.has(tcUpper) ||
      tc.is_error === true ||
      Boolean(tc.error)
    const tcDone = stepIsDone || STREAM_DONE_STATES.has(tcUpper) || tcFailed
    const toolOutput = readBoundedString(
      tc.output ?? tc.result ?? tc.content ?? stepUpdate.tool_output,
      4096,
    )
    out.push({
      kind: tcDone ? 'tool_done' : 'tool_start',
      toolName: name,
      toolCallId: tcId,
      args: parseStreamToolArgs(tc.args ?? tc.arguments),
      ...(toolOutput ? { toolOutput } : {}),
      ...(tcWaiting && !tcDone ? { waiting: true } : {}),
      ...(tcFailed ? { failed: true } : {}),
      ...(stepModel ? { model: stepModel } : {}),
      stepIndex,
      state: tcState,
      timestampMs: nowMs,
    })
    emittedTool = true
  }

  if (!emittedTool && singleTool) {
    const name = String(
      singleTool.name ?? singleTool.tool_name ?? singleTool.toolName ?? '',
    ).trim()
    if (name) {
      const tcId =
        typeof singleTool.id === 'string'
          ? singleTool.id.trim()
          : typeof singleTool.tool_call_id === 'string'
            ? singleTool.tool_call_id.trim()
            : undefined
      const tcState =
        typeof singleTool.state === 'string'
          ? singleTool.state
          : typeof singleTool.status === 'string'
            ? singleTool.status
            : stepState
      const tcUpper = tcState?.toUpperCase() ?? ''
      const tcWaiting = stepIsWaiting || STREAM_WAITING_STATES.has(tcUpper)
      const tcFailed =
        stepIsFailed ||
        STREAM_FAILED_STATES.has(tcUpper) ||
        singleTool.is_error === true ||
        Boolean(singleTool.error)
      const tcDone = stepIsDone || STREAM_DONE_STATES.has(tcUpper) || tcFailed
      const toolOutput = readBoundedString(
        singleTool.output ?? singleTool.result ?? stepUpdate.tool_output ?? stepUpdate.content,
        4096,
      )
      out.push({
        kind: tcDone ? 'tool_done' : 'tool_start',
        toolName: name,
        toolCallId: tcId,
        args: parseStreamToolArgs(singleTool.args ?? singleTool.arguments),
        ...(toolOutput ? { toolOutput } : {}),
        ...(tcWaiting && !tcDone ? { waiting: true } : {}),
        ...(tcFailed ? { failed: true } : {}),
        ...(stepModel ? { model: stepModel } : {}),
        stepIndex,
        state: tcState,
        timestampMs: nowMs,
      })
      emittedTool = true
    }
  }

  // 3. Text delta or plain thinking heartbeat when no tools/thoughts emitted
  const hasVisibleTextDelta =
    typeof stepUpdate.text_delta === 'string' &&
    stepUpdate.text_delta.replace(/<(?:thought|think)\b[^>]*>[\s\S]*?<\/(?:thought|think)>/gi, '').trim()
      .length > 0

  if (hasVisibleTextDelta && !emittedTool) {
    out.push({ kind: 'text_delta', stepIndex, state: stepState, timestampMs: nowMs })
  } else if (!emittedTool && !thoughtText && !thoughtDelta) {
    out.push({
      kind: 'thinking',
      thoughtDone: stepIsDone,
      stepIndex,
      state: stepState,
      timestampMs: nowMs,
    })
  }

  return out
}
