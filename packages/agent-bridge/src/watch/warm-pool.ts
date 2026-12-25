import { spawn, type ChildProcess } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { redactSecrets } from '../edge-filter.ts'
import {
  StreamJsonTurnAccumulator,
  buildAgyWarmFrontdeskCommand,
  buildInlinePromptArg,
  parseUsageObject,
  resolveLaneModel,
  type StreamJsonStepActivity,
} from './runner-command.ts'
import {
  DEFAULT_FRONTDESK_WARM_TTL_MS,
  MAX_STREAM_INLINE_PROMPT_CHARS,
  type RunnerTurnRequest,
  type RunnerTurnResult,
  type WatchConfig,
} from './types.ts'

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
    onConversationId?: (conversationId: string) => void
    onStepActivity?: (activity: StreamJsonStepActivity) => void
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

  async runTurn(
    req: RunnerTurnRequest,
    hooks?: {
      onConversationId?: (conversationId: string) => void
      onStepActivity?: (activity: StreamJsonStepActivity) => void
    },
  ): Promise<RunnerTurnResult> {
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
      const res = await this.dispatchToSession(existing, req, true, hooks)
      if (!res.needsRetry) {
        return res.result
      }
      // Existing warm process died right before we dispatched; transparently respawn with persisted conversationId
      this.closeProject(req.project.id)
    } else if (existing) {
      this.closeProject(req.project.id)
    }

    const fresh = this.spawnSession(req, effectiveModel)
    const res = await this.dispatchToSession(fresh, req, false, hooks)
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
      const trimmedConv = rawEarlyConvId.trim()
      if (session.conversationId !== trimmedConv) {
        session.conversationId = trimmedConv
        session.activeTurn?.onConversationId?.(trimmedConv)
      }
    }
    if (parsed.event === 'init') {
      session.activeTurn?.onStepActivity?.({ kind: 'init', timestampMs: Date.now() })
      return
    }
    if (parsed.event === 'step_update' && stepUpdateObj && session.activeTurn?.onStepActivity) {
      const nowMs = Date.now()
      const stepIndex = typeof stepUpdateObj.step_index === 'number' ? stepUpdateObj.step_index : undefined
      const stepState =
        typeof stepUpdateObj.state === 'string'
          ? stepUpdateObj.state
          : typeof stepUpdateObj.status === 'string'
            ? stepUpdateObj.status
            : undefined
      const isDone =
        stepState !== undefined &&
        ['DONE', 'COMPLETED', 'SUCCESS', 'FINISHED'].includes(stepState.toUpperCase())
      const toolCalls = Array.isArray(stepUpdateObj.tool_calls) ? stepUpdateObj.tool_calls : []
      let emittedTool = false
      for (const rawTc of toolCalls) {
        if (!rawTc || typeof rawTc !== 'object' || Array.isArray(rawTc)) continue
        const tc = rawTc as Record<string, unknown>
        const name = typeof tc.name === 'string' ? tc.name.trim() : ''
        if (!name) continue
        const rawArgs = tc.args ?? tc.arguments
        const args =
          rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
            ? (rawArgs as Record<string, unknown>)
            : undefined
        session.activeTurn.onStepActivity({
          kind: isDone ? 'tool_done' : 'tool_start',
          toolName: name,
          toolCallId:
            typeof tc.id === 'string'
              ? tc.id
              : typeof tc.tool_call_id === 'string'
                ? tc.tool_call_id
                : undefined,
          args,
          stepIndex,
          state: stepState,
          timestampMs: nowMs,
        })
        emittedTool = true
      }
      if (!emittedTool) {
        const singleName = String(
          stepUpdateObj.tool_name ??
            stepUpdateObj.toolName ??
            ((stepUpdateObj.tool_call as Record<string, unknown> | undefined)?.name ?? ''),
        ).trim()
        if (singleName) {
          session.activeTurn.onStepActivity({
            kind: isDone ? 'tool_done' : 'tool_start',
            toolName: singleName,
            stepIndex,
            state: stepState,
            timestampMs: nowMs,
          })
          emittedTool = true
        }
      }
      if (!emittedTool) {
        session.activeTurn.onStepActivity({
          kind: typeof stepUpdateObj.text_delta === 'string' && stepUpdateObj.text_delta ? 'text_delta' : 'thinking',
          stepIndex,
          state: stepState,
          timestampMs: nowMs,
        })
      }
      return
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
    hooks?: {
      onConversationId?: (conversationId: string) => void
      onStepActivity?: (activity: StreamJsonStepActivity) => void
    },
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
        onConversationId: hooks?.onConversationId,
        onStepActivity: hooks?.onStepActivity,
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
      if (session.conversationId) {
        hooks?.onConversationId?.(session.conversationId)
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

