import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { redactSecrets } from '../edge-filter.ts'
import { BRIDGE_MCP_TOOL_COUNT } from '../tools.ts'
import {
  CLOUD_WORKSPACE_AGENTS_END_MARKER,
  CLOUD_WORKSPACE_AGENTS_MD_FILENAME,
  CLOUD_WORKSPACE_AGENTS_START_MARKER,
} from './workspace-agents-md.ts'
import {
  buildAgyWarmFrontdeskCommand,
  buildInlinePromptArg,
  extractStepActivitiesFromStreamJsonFrame,
  parseUsageObject,
  resolveLaneEffort,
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

export const DEFAULT_WARM_CAPABILITY_COMPACT_TIMEOUT_MS = 15_000

/**
 * Deterministic capability fingerprint combining native MCP tool count and the SHA-256 of the
 * managed `AGENTS.md` guide block in `sandboxDir`. Fail-open if `AGENTS.md` is absent.
 */
export function computeWarmCapabilityFingerprint(
  sandboxDir: string,
  mcpToolCount: number = BRIDGE_MCP_TOOL_COUNT,
): string {
  let managedBlock = ''
  try {
    const raw = readFileSync(path.join(sandboxDir, CLOUD_WORKSPACE_AGENTS_MD_FILENAME), 'utf8').replace(/\r\n/g, '\n')
    const startIdx = raw.indexOf(CLOUD_WORKSPACE_AGENTS_START_MARKER)
    const endIdx =
      startIdx !== -1
        ? raw.indexOf(CLOUD_WORKSPACE_AGENTS_END_MARKER, startIdx + CLOUD_WORKSPACE_AGENTS_START_MARKER.length)
        : -1
    managedBlock =
      startIdx !== -1 && endIdx !== -1
        ? raw.slice(startIdx, endIdx + CLOUD_WORKSPACE_AGENTS_END_MARKER.length)
        : raw
  } catch {
    // Missing or unreadable AGENTS.md — fail-open with empty guide hash
  }
  const agentsSha = createHash('sha256').update(managedBlock, 'utf8').digest('hex').slice(0, 16)
  return `mcp:${mcpToolCount}:agents:${agentsSha}`
}

interface WarmFrontdeskSession {
  projectId: string
  sandboxDir: string
  model: string | undefined
  effort: string | undefined
  isolationProfileId: string | undefined
  strictIsolation: boolean
  assetLockSha256: string | null
  leaseEpoch: number | undefined
  leaseToken: string | undefined
  leaseTokenExpiresAt: string | undefined
  capabilityFingerprint: string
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
    onActivity?: () => void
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
  private readonly compactTimeoutMs: number
  private readonly capabilityFingerprintResolver: (sandboxDir: string) => string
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
    compactTimeoutMs?: number
    capabilityFingerprintResolver?: (sandboxDir: string) => string
    onLog?: (
      level: 'INFO' | 'WARN' | 'ERROR',
      event: string,
      fields: Record<string, string | number | boolean | null | undefined>,
    ) => void
  }) {
    this.config = options.config
    this.secretsToRedact = options.secretsToRedact ?? []
    this.idleTtlMs = options.idleTtlMs ?? options.config.frontdeskWarmTtlMs ?? DEFAULT_FRONTDESK_WARM_TTL_MS
    this.compactTimeoutMs = options.compactTimeoutMs ?? DEFAULT_WARM_CAPABILITY_COMPACT_TIMEOUT_MS
    this.capabilityFingerprintResolver =
      options.capabilityFingerprintResolver ?? ((sandboxDir) => computeWarmCapabilityFingerprint(sandboxDir))
    this.onLog = options.onLog
  }

  getWarmProjectIds(): string[] {
    return [...this.sessions.keys()]
  }

  hasStaleCapability(projectId: string, sandboxDir?: string): boolean {
    const session = this.sessions.get(projectId)
    if (!session || session.closed) return false
    return session.capabilityFingerprint !== this.capabilityFingerprintResolver(sandboxDir ?? session.sandboxDir)
  }

  async runTurn(
    req: RunnerTurnRequest,
    hooks?: {
      onConversationId?: (conversationId: string) => void
      onStepActivity?: (activity: StreamJsonStepActivity) => void
      onActivity?: () => void
    },
  ): Promise<RunnerTurnResult> {
    const effectiveModel = resolveLaneModel(this.config, req)
    const effectiveEffort = resolveLaneEffort(this.config, req)
    const effectiveProfile = req.isolationProfileId ?? this.config.isolationProfileId
    const effectiveStrict = Boolean(req.strictIsolation ?? this.config.strictIsolation)
    const effectiveAssetLockSha256 = req.assetLockSha256 ?? null
    const effectiveCapabilityFingerprint = this.capabilityFingerprintResolver(req.sandboxDir)
    const existing = this.sessions.get(req.project.id)
    const leaseEpochCompatible =
      req.leaseEpoch === undefined ||
      existing?.leaseEpoch === undefined ||
      existing.leaseEpoch === req.leaseEpoch
    const existingTokenExpMs = existing?.leaseTokenExpiresAt
      ? Date.parse(existing.leaseTokenExpiresAt)
      : NaN
    const leaseTokenCompatible =
      !req.leaseToken ||
      (Boolean(existing?.leaseToken) &&
        (!Number.isFinite(existingTokenExpMs) || existingTokenExpMs - Date.now() > 60_000))
    const coreCompatible =
      existing &&
      !existing.closed &&
      !existing.activeTurn &&
      existing.sandboxDir === req.sandboxDir &&
      existing.model === effectiveModel &&
      existing.effort === effectiveEffort &&
      existing.isolationProfileId === effectiveProfile &&
      existing.strictIsolation === effectiveStrict &&
      existing.assetLockSha256 === effectiveAssetLockSha256 &&
      leaseEpochCompatible &&
      leaseTokenCompatible &&
      existing.child.exitCode === null &&
      !existing.child.killed &&
      Boolean(existing.child.stdin?.writable)
    const canReuse = Boolean(coreCompatible && existing && existing.capabilityFingerprint === effectiveCapabilityFingerprint)

    let spawnReq = req
    if (canReuse && existing) {
      const res = await this.dispatchToSession(existing, req, true, hooks)
      if (!res.needsRetry) {
        return res.result
      }
      // Existing warm process died right before we dispatched; transparently respawn with persisted conversationId
      const preservedConvId = req.conversationId ?? existing.conversationId
      if (preservedConvId && preservedConvId !== req.conversationId) {
        spawnReq = { ...req, conversationId: preservedConvId }
      }
      this.closeProject(req.project.id)
    } else if (coreCompatible && existing && existing.capabilityFingerprint !== effectiveCapabilityFingerprint) {
      // Soft native /compact refresh before rebinding refreshed MCP tools & managed AGENTS.md (fail-open!)
      const compactSucceeded = await this.runNativeCompactBestEffort(existing, req.signal)
      const preservedConvId = req.conversationId ?? existing.conversationId
      if (preservedConvId && preservedConvId !== req.conversationId) {
        spawnReq = { ...req, conversationId: preservedConvId }
      }
      this.onLog?.('INFO', 'frontdesk_warm_capability_compact_refresh', {
        projectId: req.project.id,
        previousFingerprint: existing.capabilityFingerprint,
        nextFingerprint: effectiveCapabilityFingerprint,
        compactSucceeded,
        conversationId: preservedConvId ?? 'new',
      })
      this.closeProject(req.project.id)
    } else if (existing) {
      // Effort or metadata transition: preserve exact --conversation <id> & --model across single clean recycle!
      const preservedConvId = req.conversationId ?? existing.conversationId
      if (preservedConvId && preservedConvId !== req.conversationId) {
        spawnReq = { ...req, conversationId: preservedConvId }
      }
      if (existing.assetLockSha256 !== effectiveAssetLockSha256) {
        this.onLog?.('INFO', 'frontdesk_warm_asset_lock_recycle', {
          projectId: req.project.id,
          previousLockSha256: existing.assetLockSha256?.slice(0, 12) ?? 'none',
          nextLockSha256: effectiveAssetLockSha256?.slice(0, 12) ?? 'none',
          conversationId: preservedConvId ?? 'new',
        })
      }
      if (existing.effort !== effectiveEffort && existing.model === effectiveModel) {
        this.onLog?.('INFO', 'frontdesk_warm_effort_recycle', {
          projectId: req.project.id,
          model: effectiveModel ?? 'default',
          previousEffort: existing.effort ?? 'default',
          nextEffort: effectiveEffort ?? 'default',
          conversationId: preservedConvId ?? 'new',
        })
      }
      this.closeProject(req.project.id)
    }

    const fresh = this.spawnSession(spawnReq, effectiveModel, effectiveEffort, effectiveCapabilityFingerprint)
    const res = await this.dispatchToSession(fresh, spawnReq, false, hooks)
    return res.result
  }

  private spawnSession(
    req: RunnerTurnRequest,
    effectiveModel: string | undefined,
    effectiveEffort: string | undefined,
    capabilityFingerprint: string,
  ): WarmFrontdeskSession {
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
      effort: effectiveEffort,
      isolationProfileId: req.isolationProfileId ?? this.config.isolationProfileId,
      strictIsolation: Boolean(req.strictIsolation ?? this.config.strictIsolation),
      assetLockSha256: req.assetLockSha256 ?? null,
      leaseEpoch: req.leaseEpoch,
      leaseToken: req.leaseToken?.trim() || undefined,
      leaseTokenExpiresAt: req.leaseTokenExpiresAt?.trim() || undefined,
      capabilityFingerprint,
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
      session.activeTurn?.onActivity?.()
      session.buffer += session.stdoutDecoder.write(chunk)
      const lines = session.buffer.split(/\r?\n/)
      session.buffer = lines.pop() ?? ''
      for (const line of lines) {
        this.handleStdoutLine(session, line)
      }
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      session.activeTurn?.onActivity?.()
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
        const sessionSecrets = session.leaseToken
          ? [...this.secretsToRedact, session.leaseToken]
          : this.secretsToRedact
        const stderrSummary = redactSecrets(session.stderrBuffer.trim(), sessionSecrets).slice(0, 400)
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
      effort: effectiveEffort ?? 'default',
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
      parsed.conversation_id ??
      parsed.conversationId ??
      stepUpdateObj?.conversation_id ??
      stepUpdateObj?.conversationId
    if (typeof rawEarlyConvId === 'string' && rawEarlyConvId.trim()) {
      const trimmedConv = rawEarlyConvId.trim()
      if (session.conversationId !== trimmedConv) {
        session.conversationId = trimmedConv
        session.activeTurn?.onConversationId?.(trimmedConv)
      }
    }
    if (
      parsed.event === 'init' ||
      parsed.event === 'step_update' ||
      parsed.event === 'thinking' ||
      parsed.event === 'thought' ||
      parsed.event === 'reasoning'
    ) {
      session.activeTurn?.onActivity?.()
      if (session.activeTurn?.onStepActivity) {
        const nowMs = Date.now()
        for (const act of extractStepActivitiesFromStreamJsonFrame(parsed, nowMs)) {
          session.activeTurn.onStepActivity(act)
        }
      }
      return
    }
    if (parsed.event !== 'result') return
    session.activeTurn?.onActivity?.()
    session.activeTurn?.onStepActivity?.({ kind: 'result', timestampMs: Date.now() })

    const resObj =
      parsed.result && typeof parsed.result === 'object' && !Array.isArray(parsed.result)
        ? (parsed.result as Record<string, unknown>)
        : parsed

    const rawConvId =
      resObj.conversation_id ??
      resObj.conversationId ??
      parsed.conversation_id ??
      parsed.conversationId
    if (typeof rawConvId === 'string' && rawConvId.trim()) {
      const trimmedConv = rawConvId.trim()
      if (session.conversationId !== trimmedConv) {
        session.conversationId = trimmedConv
        session.activeTurn?.onConversationId?.(trimmedConv)
      }
    }

    const turn = session.activeTurn
    if (!turn) return
    session.activeTurn = null
    turn.cleanup()

    const durationMs = Date.now() - turn.startedAt
    const status = typeof resObj.status === 'string' ? resObj.status : 'SUCCESS'
    const responseText = typeof resObj.response === 'string' ? resObj.response : undefined
    const errText = typeof resObj.error === 'string' && resObj.error.trim() ? resObj.error.trim() : undefined
    const sessionSecrets = session.leaseToken
      ? [...this.secretsToRedact, session.leaseToken]
      : this.secretsToRedact
    const stderrSummary = redactSecrets(session.stderrBuffer.trim(), sessionSecrets).slice(0, 400)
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
        ? redactSecrets(responseText.trim(), sessionSecrets).slice(0, 400)
        : undefined,
      stderrSummary: stderrSummary || undefined,
      errorMessage: failed ? errText || stderrSummary || `Warm frontdesk reported status=${status}` : undefined,
    })
  }

  /**
   * Send native `agy` CLI `/compact` on an idle warm session before rebinding a refreshed MCP/guide
   * process. Strictly fail-open (bounded timeout, swallows unsupported-runner errors) so customer turns
   * are never blocked or lost.
   */
  private async runNativeCompactBestEffort(
    session: WarmFrontdeskSession,
    parentSignal?: AbortSignal,
  ): Promise<boolean> {
    if (session.closed || session.activeTurn || !session.child.stdin?.writable || parentSignal?.aborted) {
      return false
    }
    if (session.idleTimer) {
      clearTimeout(session.idleTimer)
      session.idleTimer = null
    }
    return new Promise<boolean>((resolve) => {
      let settled = false
      const done = (ok: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        parentSignal?.removeEventListener('abort', onAbort)
        if (session.activeTurn?.resolve === onTurnResolve) {
          session.activeTurn = null
        }
        resolve(ok)
      }
      const onAbort = () => done(false)
      const timer = setTimeout(() => done(false), Math.max(100, this.compactTimeoutMs))
      timer.unref()
      parentSignal?.addEventListener('abort', onAbort, { once: true })

      const onTurnResolve = (result: RunnerTurnResult) => done(result.exitCode === 0)
      session.activeTurn = {
        startedAt: Date.now(),
        cleanup: () => {
          clearTimeout(timer)
          parentSignal?.removeEventListener('abort', onAbort)
        },
        resolve: onTurnResolve,
      }

      try {
        const payload = `${JSON.stringify({ event: 'user', message: { content: '/compact' } })}\n`
        session.child.stdin!.write(payload, 'utf8', (err) => {
          if (err) done(false)
        })
      } catch {
        done(false)
      }
    })
  }

  private dispatchToSession(
    session: WarmFrontdeskSession,
    req: RunnerTurnRequest,
    wasReused: boolean,
    hooks?: {
      onConversationId?: (conversationId: string) => void
      onStepActivity?: (activity: StreamJsonStepActivity) => void
      onActivity?: () => void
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
        const abortReason =
          req.signal.reason instanceof Error && req.signal.reason.message
            ? req.signal.reason.message
            : typeof req.signal.reason === 'string' && req.signal.reason.trim()
              ? req.signal.reason.trim()
              : 'Warm frontdesk turn aborted or timed out'
        finish({
          exitCode: 124,
          conversationId: session.conversationId ?? req.conversationId,
          durationMs: Date.now() - startedAt,
          timedOut: true,
          errorMessage: abortReason,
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
        onActivity: hooks?.onActivity ?? req.onActivity,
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

  closeIdleSessions(keepProjectIds?: ReadonlySet<string>): number {
    let closed = 0
    for (const [projectId, session] of [...this.sessions.entries()]) {
      if (session.activeTurn) continue
      if (keepProjectIds?.has(projectId)) continue
      this.terminateSession(session)
      closed += 1
    }
    return closed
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

