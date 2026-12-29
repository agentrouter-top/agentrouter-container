// Incremental NDJSON stream-json accumulator and single-line JSON fallback parser.
import type { UsageReportStep } from '@agentrouter-top/container-protocol'
import {
  MAX_STREAM_INLINE_PROMPT_CHARS,
  type ParsedRunnerJsonOutput,
  type RunnerTurnUsage,
} from './types.ts'
import {
  extractStepActivitiesFromStreamJsonFrame,
  parseUsageObject,
  type StreamJsonStepActivity,
} from './stream-json-activity.ts'
export interface StreamJsonTurnAccumulatorOptions {
  onConversationId?: (conversationId: string) => void
  onStepActivity?: (activity: StreamJsonStepActivity) => void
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
  private readonly onStepActivity?: (activity: StreamJsonStepActivity) => void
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
    this.onStepActivity = options.onStepActivity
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

    if (
      parsed.event === 'init' ||
      parsed.event === 'thinking' ||
      parsed.event === 'thought' ||
      parsed.event === 'reasoning'
    ) {
      if (this.onStepActivity) {
        for (const act of extractStepActivitiesFromStreamJsonFrame(parsed, Date.now())) {
          this.onStepActivity(act)
        }
      }
      return
    }

    if (parsed.event === 'step_update' && stepUpdate) {
      const nowMs = Date.now()
      if (this.onStepActivity) {
        for (const act of extractStepActivitiesFromStreamJsonFrame(parsed, nowMs)) {
          this.onStepActivity(act)
        }
      }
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
      this.onStepActivity?.({ kind: 'result', timestampMs: Date.now() })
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
