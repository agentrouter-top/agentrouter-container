// CLI runner invocation, timeout / idle-stall supervision, warm-pool dispatch, and retry backoff.
import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { redactSecrets } from '../edge-filter.ts'
import type { RunnerExecHooks, WatchDaemonContext } from './daemon-context.ts'
import {
  StreamJsonTurnAccumulator,
  buildRunnerCommand,
  type StreamJsonStepActivity,
} from './runner-command.ts'
import {
  SandboxdClientError,
  filterSafeSandboxdEnv,
  formatCommandForSandboxd,
  resolveWorkspaceRootForSandboxd,
} from './sandboxd-client.ts'
import {
  MAX_RETRY_BACKOFF_MS,
  type RunnerTurnRequest,
  type RunnerTurnResult,
} from './types.ts'

export async function invokeRunnerWithTimeout(
  ctx: WatchDaemonContext,
  reqWithoutSignal: Omit<RunnerTurnRequest, 'signal'>,
  timeoutMs: number,
  hooks?: RunnerExecHooks,
  idleStallMs = 0,
): Promise<RunnerTurnResult> {
  const turnController = new AbortController()
  const projectId = reqWithoutSignal.project.id
  let controllerSet = ctx.activeTurnControllers.get(projectId)
  if (!controllerSet) {
    controllerSet = new Set()
    ctx.activeTurnControllers.set(projectId, controllerSet)
  }
  controllerSet.add(turnController)
  const parentSignal = ctx.rt.stopController?.signal
  const combinedSignal = parentSignal
    ? AbortSignal.any([parentSignal, turnController.signal])
    : turnController.signal

  let timeoutHandle: ReturnType<typeof setTimeout> | null = null
  let idleStallHandle: ReturnType<typeof setTimeout> | null = null
  let didTimeout = false
  let didIdleStall = false
  if (timeoutMs > 0) {
    timeoutHandle = setTimeout(() => {
      didTimeout = true
      turnController.abort(new Error(`Runner timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    timeoutHandle.unref()
  }

  const resetIdleStallTimer = () => {
    if (idleStallHandle) {
      clearTimeout(idleStallHandle)
      idleStallHandle = null
    }
    if (idleStallMs > 0 && !turnController.signal.aborted) {
      idleStallHandle = setTimeout(() => {
        didIdleStall = true
        turnController.abort(new Error(`Frontdesk stalled with zero output for ${idleStallMs}ms`))
      }, idleStallMs)
      idleStallHandle.unref()
    }
  }

  resetIdleStallTimer()

  const handleActivity = () => {
    resetIdleStallTimer()
    hooks?.onActivity?.()
  }

  const wrappedHooks: RunnerExecHooks = {
    onConversationId: (convId: string) => {
      handleActivity()
      hooks?.onConversationId?.(convId)
    },
    onStepActivity: (activity: StreamJsonStepActivity) => {
      handleActivity()
      hooks?.onStepActivity?.(activity)
    },
    onActivity: handleActivity,
  }

  const req: RunnerTurnRequest = {
    ...reqWithoutSignal,
    signal: combinedSignal,
    onActivity: handleActivity,
  }

  let result: RunnerTurnResult
  try {
    result = await executeRunner(ctx, req, wrappedHooks, timeoutMs)
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle)
    if (idleStallHandle) clearTimeout(idleStallHandle)
    const set = ctx.activeTurnControllers.get(projectId)
    if (set) {
      set.delete(turnController)
      if (set.size === 0) {
        ctx.activeTurnControllers.delete(projectId)
      }
    }
  }

  if (didIdleStall) {
    const stallMsg = `Frontdesk stalled with zero output for ${idleStallMs}ms`
    result = {
      ...result,
      timedOut: true,
      exitCode: result.exitCode === 0 ? 124 : result.exitCode,
      errorMessage: stallMsg,
    }
  } else if (didTimeout && !result.timedOut) {
    result = {
      ...result,
      timedOut: true,
      exitCode: result.exitCode === 0 ? 124 : result.exitCode,
      errorMessage: result.errorMessage ?? `Runner timed out after ${timeoutMs}ms`,
    }
  }

  return result
}

export async function executeRunner(
  ctx: WatchDaemonContext,
  req: RunnerTurnRequest,
  hooks?: RunnerExecHooks,
  timeoutMs = 0,
): Promise<RunnerTurnResult> {
  if (ctx.customRunnerExecutor) {
    return ctx.customRunnerExecutor(req)
  }

  const sandboxdCfg = ctx.config.sandboxd
  if (sandboxdCfg?.enabled) {
    const sandboxdResult = await tryExecuteViaSandboxd(ctx, req, hooks, timeoutMs)
    if (sandboxdResult !== null) {
      return sandboxdResult
    }
  }

  const useWarmFrontdesk =
    ctx.config.runner === 'agy' &&
    req.lane === 'frontdesk' &&
    req.collaborationMode !== 'swarm' &&
    ctx.config.useServer !== false &&
    !ctx.config.once
  if (useWarmFrontdesk) {
    return ctx.warmFrontdeskPool.runTurn(req, hooks)
  }
  return spawnCliRunner(ctx, req, hooks)
}

/**
 * Dispatch command execution through `sandboxd` when `AGENTROUTER_SANDBOXD_ENABLED=1`.
 * Returns `null` ONLY in non-strict mode when `sandboxd` is unhealthy/unreachable so caller
 * safely falls back to local execution. In `AGENTROUTER_SANDBOXD_STRICT=1` mode, ALWAYS fails
 * closed and NEVER falls back to host process spawning.
 */
async function tryExecuteViaSandboxd(
  ctx: WatchDaemonContext,
  req: RunnerTurnRequest,
  hooks: RunnerExecHooks | undefined,
  timeoutMs: number,
): Promise<RunnerTurnResult | null> {
  const startedAt = Date.now()
  const sandboxdCfg = ctx.config.sandboxd!
  const client = ctx.sandboxdClient
  const strict = Boolean(sandboxdCfg.strict)

  if (!client) {
    const reason = 'sandboxd client is not initialized'
    if (strict) {
      ctx.log('ERROR', 'sandboxd_strict_reject', {
        projectId: req.project.id,
        workerId: ctx.executorId,
        reason,
      })
      return {
        exitCode: 1,
        conversationId: req.conversationId,
        durationMs: Date.now() - startedAt,
        errorMessage: `sandboxd strict mode rejected local fallback: ${reason}`,
      }
    }
    ctx.log('WARN', 'sandboxd_fallback_local', {
      projectId: req.project.id,
      workerId: ctx.executorId,
      reason,
    })
    return null
  }

  const health = await client.checkHealth()
  if (!health.healthy) {
    const safeErr = redactSecrets(health.error ?? 'health check failed', ctx.secretsToRedact).slice(
      0,
      300,
    )
    if (strict) {
      ctx.log('ERROR', 'sandboxd_strict_reject', {
        projectId: req.project.id,
        workerId: ctx.executorId,
        code: health.code ?? 'SANDBOXD_UNAVAILABLE',
        reason: safeErr,
      })
      return {
        exitCode: 1,
        conversationId: req.conversationId,
        durationMs: Date.now() - startedAt,
        errorMessage: `sandboxd strict mode rejected local fallback (${health.code ?? 'SANDBOXD_UNAVAILABLE'}): ${safeErr}`,
      }
    }
    ctx.log('WARN', 'sandboxd_fallback_local', {
      projectId: req.project.id,
      workerId: ctx.executorId,
      code: health.code ?? 'SANDBOXD_UNAVAILABLE',
      reason: safeErr,
    })
    return null
  }

  const built = buildRunnerCommand(ctx.config, req)
  const commandStr = formatCommandForSandboxd(built.command, built.args)
  const workspaceRoot = resolveWorkspaceRootForSandboxd(
    req.sandboxDir,
    ctx.config.workDir,
    sandboxdCfg.sandboxRoot,
  )
  const effectiveTimeoutMs =
    timeoutMs > 0 ? timeoutMs : sandboxdCfg.defaultTimeoutMs
  const safeEnv = filterSafeSandboxdEnv(built.env)
  const accumulator = new StreamJsonTurnAccumulator({
    onConversationId: hooks?.onConversationId,
    onStepActivity: hooks?.onStepActivity,
  })
  let stderrAcc = ''

  try {
    const execResult = await client.exec({
      projectId: req.project.id,
      workspaceRoot,
      command: commandStr,
      timeoutMs: effectiveTimeoutMs,
      networkMode: sandboxdCfg.networkMode,
      env: safeEnv,
      workerId: ctx.executorId,
      leaseEpoch: req.leaseEpoch ?? ctx.leaseManager.getLeaseEpoch(req.project.id),
      stream: true,
      signal: req.signal,
      onStart: (info) => {
        ctx.log('INFO', 'sandboxd_exec_start', {
          projectId: req.project.id,
          execId: info.execId,
          workerId: ctx.executorId,
          backend: health.backend ?? 'unknown',
          networkMode: sandboxdCfg.networkMode,
        })
      },
      onStdout: (chunk) => {
        hooks?.onActivity?.()
        accumulator.feed(chunk)
      },
      onStderr: (chunk) => {
        hooks?.onActivity?.()
        if (stderrAcc.length < 200_000) {
          stderrAcc += chunk
        }
      },
      onHeartbeat: () => {
        hooks?.onActivity?.()
      },
    })

    // Ensure non-streamed stdout (if server responded JSON) is also parsed
    if (!accumulator.getConversationId() && execResult.stdout && !execResult.cancelled) {
      accumulator.feed(execResult.stdout)
    }
    const parsed = accumulator.finalize()
    const combinedStderr = (stderrAcc || execResult.stderr || '').trim()
    const stderrSummary = redactSecrets(combinedStderr, ctx.secretsToRedact).slice(0, 400)
    const rawSummarySource = parsed.responseText?.trim() || parsed.rawStdoutTail.trim()
    const stdoutSummary = redactSecrets(rawSummarySource, ctx.secretsToRedact).slice(0, 400)
    const abortedOrTimedOut = execResult.timedOut || execResult.cancelled || req.signal.aborted
    const exitCode =
      execResult.exitCode !== null ? execResult.exitCode : abortedOrTimedOut ? 124 : 1

    let errorMessage: string | undefined
    if (abortedOrTimedOut) {
      const reasonMsg =
        req.signal.reason instanceof Error && req.signal.reason.message
          ? req.signal.reason.message
          : typeof req.signal.reason === 'string' && req.signal.reason.trim()
            ? req.signal.reason.trim()
            : undefined
      errorMessage = reasonMsg || 'sandboxd execution aborted or timed out'
    } else if (exitCode !== 0) {
      errorMessage =
        parsed.errorText ||
        stderrSummary ||
        `sandboxd command exited with code ${exitCode}`
    } else if (
      (parsed.status && ['ERROR', 'FAILED', 'FAILURE'].includes(parsed.status.toUpperCase())) ||
      Boolean(parsed.errorText)
    ) {
      errorMessage = parsed.errorText || `Runner reported status=${parsed.status}`
    }

    return {
      exitCode,
      conversationId: parsed.conversationId ?? req.conversationId,
      durationMs: execResult.durationMs || Date.now() - startedAt,
      stdoutSummary: stdoutSummary || undefined,
      stderrSummary: stderrSummary || undefined,
      responseText: parsed.responseText,
      usage: parsed.usage,
      timedOut: abortedOrTimedOut,
      errorMessage,
    }
  } catch (err) {
    const safeMsg = redactSecrets(
      err instanceof Error ? err.message : String(err),
      ctx.secretsToRedact,
    ).slice(0, 300)
    const isUnavailable =
      err instanceof SandboxdClientError &&
      (err.code === 'SANDBOXD_UNAVAILABLE' ||
        err.code === 'SANDBOXD_SECRET_MISSING' ||
        err.code === 'SANDBOXD_SECRET_WEAK')

    if (!strict && isUnavailable) {
      ctx.log('WARN', 'sandboxd_fallback_local', {
        projectId: req.project.id,
        workerId: ctx.executorId,
        code: err.code,
        reason: safeMsg,
      })
      return null
    }

    ctx.log('ERROR', strict ? 'sandboxd_strict_reject' : 'sandboxd_exec_error', {
      projectId: req.project.id,
      workerId: ctx.executorId,
      error: safeMsg,
    })
    return {
      exitCode: 1,
      conversationId: req.conversationId,
      durationMs: Date.now() - startedAt,
      errorMessage: strict
        ? `sandboxd strict mode error (no local fallback): ${safeMsg}`
        : safeMsg,
    }
  }
}

export function recordRetryBackoff(
  baseRetryMs: number,
  map: Map<string, { failures: number; nextRetryAt: number }>,
  projectId: string,
): void {
  const prev = map.get(projectId)
  const failures = (prev?.failures ?? 0) + 1
  const delayMs = Math.min(MAX_RETRY_BACKOFF_MS, baseRetryMs * Math.pow(2, failures - 1))
  map.set(projectId, {
    failures,
    nextRetryAt: Date.now() + delayMs,
  })
}

export function spawnCliRunner(
  ctx: WatchDaemonContext,
  req: RunnerTurnRequest,
  hooks?: RunnerExecHooks,
): Promise<RunnerTurnResult> {
  const startedAt = Date.now()
  const built = buildRunnerCommand(ctx.config, req)
  const childKey = `${req.lane ?? 'single'}:${req.project.id}:${req.dispatch?.dispatchId ?? 'default'}`

  return new Promise<RunnerTurnResult>((resolve) => {
    const accumulator = new StreamJsonTurnAccumulator({
      onConversationId: hooks?.onConversationId,
      onStepActivity: hooks?.onStepActivity,
    })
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
      ctx.activeChildren.delete(childKey)
      resolve(result)
    }

    const child = spawn(built.command, built.args, {
      cwd: built.cwd,
      env: built.env,
      shell: built.shell,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })

    ctx.activeChildren.set(childKey, child)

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
      hooks?.onActivity?.()
      const decoded = stdoutDecoder.write(chunk)
      if (decoded) accumulator.feed(decoded)
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      hooks?.onActivity?.()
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
      const stderrSummary = redactSecrets(stderr.trim(), ctx.secretsToRedact).slice(0, 400)
      const rawSummarySource = parsed.responseText?.trim() || parsed.rawStdoutTail.trim()
      const stdoutSummary = redactSecrets(rawSummarySource, ctx.secretsToRedact).slice(0, 400)

      let errorMessage: string | undefined
      if (timedOutOrAborted) {
        const reasonMsg =
          req.signal.reason instanceof Error && req.signal.reason.message
            ? req.signal.reason.message
            : typeof req.signal.reason === 'string' && req.signal.reason.trim()
              ? req.signal.reason.trim()
              : undefined
        errorMessage = reasonMsg || 'Runner aborted or timed out'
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
