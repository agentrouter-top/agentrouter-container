import path from 'node:path'
import {
  resolveCliStreamProfile,
  type UsageReportStep,
} from '@agentrouter-top/container-protocol'
import {
  DEFAULT_FRONTDESK_AGY_MODEL,
  DEFAULT_WORKER_AGY_MODEL,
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
  stepIndex?: number
  state?: string
  timestampMs: number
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

    if (parsed.event === 'init') {
      this.onStepActivity?.({ kind: 'init', timestampMs: Date.now() })
      return
    }

    if (parsed.event === 'step_update' && stepUpdate) {
      const nowMs = Date.now()
      const stepIndex = typeof stepUpdate.step_index === 'number' ? stepUpdate.step_index : undefined
      const stepState = typeof stepUpdate.state === 'string' ? stepUpdate.state : typeof stepUpdate.status === 'string' ? stepUpdate.status : undefined
      const emittedTools = this.emitToolActivitiesFromStep(stepUpdate, stepIndex, stepState, nowMs)
      if (typeof stepUpdate.text_delta === 'string' && stepUpdate.text_delta.length > 0) {
        const remaining = this.maxDeltaChars - this.textDeltaBuffer.length
        if (remaining > 0) {
          this.textDeltaBuffer += stepUpdate.text_delta.slice(0, remaining)
        }
        if (!emittedTools) {
          this.onStepActivity?.({ kind: 'text_delta', stepIndex, state: stepState, timestampMs: nowMs })
        }
      } else if (!emittedTools) {
        this.onStepActivity?.({ kind: 'thinking', stepIndex, state: stepState, timestampMs: nowMs })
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

  private emitToolActivitiesFromStep(
    stepObj: Record<string, unknown>,
    stepIndex: number | undefined,
    stepState: string | undefined,
    nowMs: number,
  ): boolean {
    if (!this.onStepActivity) return false
    const isDone =
      stepState !== undefined &&
      ['DONE', 'COMPLETED', 'SUCCESS', 'FINISHED'].includes(stepState.toUpperCase())
    const kind: 'tool_start' | 'tool_done' = isDone ? 'tool_done' : 'tool_start'

    const parseArgs = (raw: unknown): Record<string, unknown> | undefined => {
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        return raw as Record<string, unknown>
      }
      if (typeof raw === 'string' && raw.trim().startsWith('{')) {
        try {
          const parsed = JSON.parse(raw)
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>
          }
        } catch {
          return undefined
        }
      }
      return undefined
    }

    let emitted = false
    const toolCalls = Array.isArray(stepObj.tool_calls) ? stepObj.tool_calls : []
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
      this.onStepActivity({
        kind,
        toolName: name,
        toolCallId: tcId,
        args: parseArgs(tc.args ?? tc.arguments),
        stepIndex,
        state: stepState,
        timestampMs: nowMs,
      })
      emitted = true
    }

    if (!emitted) {
      const singleTool =
        (stepObj.tool_call && typeof stepObj.tool_call === 'object' && !Array.isArray(stepObj.tool_call)
          ? (stepObj.tool_call as Record<string, unknown>)
          : null) ??
        (typeof stepObj.tool_name === 'string' || typeof stepObj.toolName === 'string' ? stepObj : null)
      if (singleTool) {
        const name = String(singleTool.name ?? singleTool.tool_name ?? singleTool.toolName ?? '').trim()
        if (name) {
          const tcId =
            typeof singleTool.id === 'string'
              ? singleTool.id.trim()
              : typeof singleTool.tool_call_id === 'string'
                ? singleTool.tool_call_id.trim()
                : undefined
          this.onStepActivity({
            kind,
            toolName: name,
            toolCallId: tcId,
            args: parseArgs(singleTool.args ?? singleTool.arguments),
            stepIndex,
            state: stepState,
            timestampMs: nowMs,
          })
          emitted = true
        }
      }
    }

    return emitted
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

export function resolveLaneEffort(config: WatchConfig, req: RunnerTurnRequest): string | undefined {
  if (req.lane === 'frontdesk') {
    return config.frontdeskEffort
  }
  return config.effort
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

