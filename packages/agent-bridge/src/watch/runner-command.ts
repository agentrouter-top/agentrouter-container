import path from 'node:path'
import {
  resolveCliStreamProfile,
  type UsageReportStep,
} from '@agentrouter-top/container-protocol'
import {
  MAX_INLINE_PROMPT_CHARS,
  MAX_STREAM_INLINE_PROMPT_CHARS,
  STUDIO_DISPATCH_FILENAME,
  STUDIO_NOTES_FILENAME,
  STUDIO_STATUS_FILENAME,
  type BuiltRunnerCommand,
  type ParsedRunnerJsonOutput,
  type RunnerTurnRequest,
  type RunnerTurnUsage,
  type WatchConfig,
} from './types.ts'
import { canPassAgyEffortFlag } from './entitlements-effort.ts'
import { resolveWatchWorkerId } from './handoff.ts'
import {
  normalizeDispatchModelTier,
  resolveWatchLaneEffort,
  resolveWatchLaneModel,
} from './model-tier-routing.ts'

export {
  DEFAULT_FAST_WORKER_AGY_EFFORT,
  DEFAULT_FAST_WORKER_AGY_MODEL,
  isForbiddenFastTierModel,
  normalizeDispatchModelTier,
  resolveFastWorkerEffort,
  resolveFastWorkerModel,
  resolveWatchLaneEffort,
  resolveWatchLaneModel,
} from './model-tier-routing.ts'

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

export function buildInlinePromptArg(req: RunnerTurnRequest, maxChars = MAX_INLINE_PROMPT_CHARS): string {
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

export function shouldUseShellForBinary(command: string): boolean {
  if (process.platform !== 'win32') return false
  return /\.(cmd|bat)$/i.test(command)
}

export function resolveLaneModel(config: WatchConfig, req: RunnerTurnRequest): string | undefined {
  return resolveWatchLaneModel(config, req, process.env)
}

export function resolveLaneEffort(config: WatchConfig, req: RunnerTurnRequest): string | undefined {
  return resolveWatchLaneEffort(config, req, process.env)
}

export function buildRunnerEnv(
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
    AR_STUDIO_MODEL_TIER: normalizeDispatchModelTier(req.dispatch?.modelTier) ?? '',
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
  const resolvedWorkerId = req.workerId?.trim() || resolveWatchWorkerId(config)
  if (resolvedWorkerId) {
    env.AR_WATCH_WORKER_ID = resolvedWorkerId
    env.AGENTROUTER_WORKER_ID = resolvedWorkerId
  }
  if (req.leaseEpoch !== undefined && Number.isInteger(req.leaseEpoch) && req.leaseEpoch >= 0) {
    env.AR_LEASE_EPOCH = String(req.leaseEpoch)
  } else {
    delete env.AR_LEASE_EPOCH
  }

  const effectiveProfile = req.isolationProfileId ?? config.isolationProfileId
  if (effectiveProfile) {
    env.AR_WATCH_ISOLATION_PROFILE = effectiveProfile
  } else {
    delete env.AR_WATCH_ISOLATION_PROFILE
  }

  // Dual-Role Gentle Time-Awareness Guard role wiring (CONTRACT.md Section 3.4)
  if (req.lane === 'frontdesk') {
    env.AR_COORD_ROLE = 'frontdesk'
    env.AR_COORD_GUARD_ENABLED = '1'
    env.AR_FRONTDESK_SOLO_LIMIT_SEC = process.env.AR_FRONTDESK_SOLO_LIMIT_SEC || '60'
    env.AR_FRONTDESK_SOLO_COOLDOWN_SEC = process.env.AR_FRONTDESK_SOLO_COOLDOWN_SEC || '180'
    delete env.AR_SWARM_ROLE
  } else if (req.lane === 'worker') {
    env.AR_COORD_ROLE = 'worker'
    env.AR_SWARM_ROLE = 'worker'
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
    if (effectiveEffort && canPassAgyEffortFlag(effectiveModel)) {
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
  const useShell = shouldUseShellForBinary(command)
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
    args.push('--model', useShell ? `"${effectiveModel}"` : effectiveModel)
  }
  if (effectiveEffort && canPassAgyEffortFlag(effectiveModel)) {
    args.push('--effort', effectiveEffort)
  }
  args.push('--add-dir', useShell ? `"${req.sandboxDir}"` : req.sandboxDir)
  if (config.agyNoServer) {
    args.push('--no-server')
  }

  return {
    command,
    args,
    shell: useShell,
    cwd: req.sandboxDir,
    env: buildRunnerEnv(config, req, effectiveModel),
  }
}

