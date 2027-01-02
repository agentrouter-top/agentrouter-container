// Remote sandboxd execution runtime (fail-closed in strict mode, local fallback only when non-strict).
import path from 'node:path'
import { redactSecrets } from '../edge-filter.ts'
import type { RunnerExecHooks, WatchDaemonContext } from './daemon-context.ts'
import { StreamJsonTurnAccumulator, buildRunnerCommand } from './runner-command.ts'
import {
  SandboxdClientError,
  filterSafeSandboxdEnv,
  formatCommandForSandboxd,
  resolveWorkspaceRootForSandboxd,
} from './sandboxd-client.ts'
import { MAX_INLINE_PROMPT_CHARS, type RunnerTurnRequest, type RunnerTurnResult } from './types.ts'

function buildSingleLineSandboxdPromptPointer(req: RunnerTurnRequest): string {
  const sanitizeInline = (value: string, fallback: string) =>
    String(value ?? '')
      .replace(/[\0\r\n]+/g, ' ')
      .trim() || fallback
  const safeReason = sanitizeInline(req.reason, 'turn')
  const safeProjectId = sanitizeInline(req.project.id, 'project')
  const relPrompt = req.promptFile
    ? path.relative(req.sandboxDir, req.promptFile).replace(/\\/g, '/')
    : ''
  const promptRef =
    relPrompt && !relPrompt.startsWith('..') && !path.isAbsolute(relPrompt)
      ? sanitizeInline(relPrompt, '.ar-prompt.txt')
      : sanitizeInline(path.basename(req.promptFile || '.ar-prompt.txt'), '.ar-prompt.txt')
  return `Process turn (${safeReason}) for project ${safeProjectId}. Read full turn instructions from ${promptRef} in the workspace and exit without calling container_wait_reply.`
}

/**
 * Dispatch command execution through `sandboxd` when `AGENTROUTER_SANDBOXD_ENABLED=1`.
 * Returns `null` ONLY in non-strict mode when `sandboxd` is unhealthy/unreachable so caller
 * safely falls back to local execution. In `AGENTROUTER_SANDBOXD_STRICT=1` mode, ALWAYS fails
 * closed and NEVER falls back to host process spawning.
 */
export async function tryExecuteViaSandboxd(
  ctx: WatchDaemonContext,
  req: RunnerTurnRequest,
  hooks: RunnerExecHooks | undefined,
  timeoutMs: number,
): Promise<RunnerTurnResult | null> {
  const startedAt = Date.now()
  const turnSecrets = req.leaseToken?.trim()
    ? [...ctx.secretsToRedact, req.leaseToken.trim()]
    : ctx.secretsToRedact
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

  const effectiveTimeoutMs =
    timeoutMs > 0 ? timeoutMs : sandboxdCfg.defaultTimeoutMs
  const accumulator = new StreamJsonTurnAccumulator({
    onConversationId: hooks?.onConversationId,
    onStepActivity: hooks?.onStepActivity,
  })
  let stderrAcc = ''

  try {
    // Keep multiline or oversized prompts off remote argv; sandbox already has req.promptFile on disk.
    const sandboxdReq: RunnerTurnRequest =
      /[\0\r\n]/.test(req.promptText) || req.promptText.length > MAX_INLINE_PROMPT_CHARS
        ? { ...req, promptText: buildSingleLineSandboxdPromptPointer(req) }
        : req
    const built = buildRunnerCommand(ctx.config, sandboxdReq, { platform: 'linux' })
    const commandStr = formatCommandForSandboxd(built.command, built.args, 'linux')
    const workspaceRoot = resolveWorkspaceRootForSandboxd(
      req.sandboxDir,
      ctx.config.workDir,
      sandboxdCfg.sandboxRoot,
    )
    const safeEnv = filterSafeSandboxdEnv(built.env)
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
    const stderrSummary = redactSecrets(combinedStderr, turnSecrets).slice(0, 400)
    const rawSummarySource = parsed.responseText?.trim() || parsed.rawStdoutTail.trim()
    const stdoutSummary = redactSecrets(rawSummarySource, turnSecrets).slice(0, 400)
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
      turnSecrets,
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
