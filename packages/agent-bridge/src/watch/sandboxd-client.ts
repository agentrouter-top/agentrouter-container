// Hardened `sandboxd` HTTP/Unix-Socket + NDJSON streaming client for `agent-bridge watch` (Bucket 4 PR 2B).
// Protocol matches `apps/sandbox-runner` (`GET /healthz`, `POST /v1/exec`, `POST /v1/exec/:execId/cancel`)
// with fail-closed HS256 `AR-SBX` scoped execution tokens. Zero external runtime dependencies.
import {
  MAX_SANDBOXD_TOKEN_TTL_SEC,
  SandboxdClientError,
  scrubSandboxdErrorText,
  signSandboxdExecToken,
  validateSandboxdSecret,
  type SandboxdClientOptions,
  type SandboxdExecInput,
  type SandboxdExecResult,
  type SandboxdHealthStatus,
  type SandboxdWatchConfig,
} from './sandboxd/config-and-tokens.ts'
import { consumeSandboxdNdjsonStream, formatSandboxdExecHttpError } from './sandboxd/ndjson-stream.ts'
import { openSandboxdRequest, readBoundedStreamText } from './sandboxd/transport.ts'

export * from './sandboxd/config-and-tokens.ts'

export class SandboxdClient {
  readonly config: SandboxdWatchConfig
  private readonly fetchImpl?: typeof fetch
  private readonly nowFn: () => number
  private readonly requestTimeoutOverheadMs: number
  private cachedHealth: SandboxdHealthStatus | null = null

  constructor(options: SandboxdClientOptions) {
    this.config = options.config
    this.fetchImpl = options.fetchImpl
    this.nowFn = options.nowFn ?? (() => Date.now())
    this.requestTimeoutOverheadMs = Math.max(0, options.requestTimeoutOverheadMs ?? 15_000)
  }

  getLastHealth(): SandboxdHealthStatus | null { return this.cachedHealth }
  invalidateHealthCache(): void { this.cachedHealth = null }

  async checkHealth(force = false): Promise<SandboxdHealthStatus> {
    const nowMs = this.nowFn()
    if (!force && this.cachedHealth && nowMs - this.cachedHealth.checkedAtMs < this.config.healthTtlMs) {
      return this.cachedHealth
    }

    try {
      validateSandboxdSecret(this.config.tokenSecret)
    } catch (err) {
      this.cachedHealth = {
        healthy: false,
        checkedAtMs: nowMs,
        code: err instanceof SandboxdClientError ? err.code : 'SANDBOXD_SECRET_MISSING',
        error: scrubSandboxdErrorText(err instanceof Error ? err.message : String(err), [this.config.tokenSecret]),
      }
      return this.cachedHealth
    }

    try {
      const res = await openSandboxdRequest(this.config, this.fetchImpl, {
        method: 'GET',
        pathname: '/healthz',
        headers: { Accept: 'application/json' },
        timeoutMs: this.config.healthTimeoutMs,
      })
      const text = await readBoundedStreamText(res.stream, 64 * 1024)
      if (res.statusCode !== 200) {
        this.cachedHealth = {
          healthy: false,
          checkedAtMs: nowMs,
          code: 'SANDBOXD_HTTP_ERROR',
          error: scrubSandboxdErrorText(`sandboxd /healthz returned HTTP ${res.statusCode}: ${text.slice(0, 200)}`, [this.config.tokenSecret]),
        }
        return this.cachedHealth
      }
      const parsed = JSON.parse(text) as Record<string, unknown>
      const ok = parsed.ok === true && parsed.service === 'sandboxd'
      this.cachedHealth = {
        healthy: ok,
        checkedAtMs: nowMs,
        backend: typeof parsed.backend === 'string' ? parsed.backend : undefined,
        activeExecs: typeof parsed.activeExecs === 'number' ? parsed.activeExecs : undefined,
        maxConcurrentExecs: typeof parsed.maxConcurrentExecs === 'number' ? parsed.maxConcurrentExecs : undefined,
        uptimeSec: typeof parsed.uptimeSec === 'number' ? parsed.uptimeSec : undefined,
        ...(ok ? {} : { code: 'SANDBOXD_UNAVAILABLE', error: 'Unexpected /healthz payload from sandboxd' }),
      }
      return this.cachedHealth
    } catch (err) {
      this.cachedHealth = {
        healthy: false,
        checkedAtMs: nowMs,
        code: 'SANDBOXD_UNAVAILABLE',
        error: scrubSandboxdErrorText(err instanceof Error ? err.message : String(err), [this.config.tokenSecret]),
      }
      return this.cachedHealth
    }
  }

  async cancel(execId: string, projectId: string, workspaceRoot: string): Promise<boolean> {
    try {
      const cancelToken = signSandboxdExecToken(
        { projectId, workspaceRoot, networkMode: 'none', ttlSec: 60, singleUse: false, nowMs: this.nowFn() },
        this.config.tokenSecret,
      )
      const res = await openSandboxdRequest(this.config, this.fetchImpl, {
        method: 'POST',
        pathname: `/v1/exec/${encodeURIComponent(execId)}/cancel`,
        headers: { Authorization: `Bearer ${cancelToken}`, Accept: 'application/json' },
        timeoutMs: 5_000,
      })
      await readBoundedStreamText(res.stream, 16 * 1024).catch(() => '')
      return res.statusCode === 200
    } catch {
      return false
    }
  }

  async exec(input: SandboxdExecInput): Promise<SandboxdExecResult> {
    const startedAt = this.nowFn()
    const networkMode = input.networkMode ?? this.config.networkMode
    const effectiveTimeoutMs = Math.max(100, input.timeoutMs ?? this.config.defaultTimeoutMs)
    const tokenTtlSec = Math.min(
      MAX_SANDBOXD_TOKEN_TTL_SEC,
      Math.max(this.config.tokenTtlSec, Math.ceil(effectiveTimeoutMs / 1000) + 60),
    )

    const token = signSandboxdExecToken(
      {
        projectId: input.projectId,
        workspaceRoot: input.workspaceRoot,
        networkMode,
        ttlSec: tokenTtlSec,
        singleUse: true,
        allowedCommands: input.allowedCommands,
        workerId: input.workerId,
        leaseEpoch: input.leaseEpoch,
        sandboxId: input.sandboxId,
        nowMs: startedAt,
      },
      this.config.tokenSecret,
    )
    const secretsToScrub = [this.config.tokenSecret, token]
    const wantStream = input.stream ?? true
    const bodyJson = JSON.stringify({
      projectId: input.projectId,
      command: input.command,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      timeoutMs: effectiveTimeoutMs,
      ...(input.maxOutputBytes !== undefined ? { maxOutputBytes: input.maxOutputBytes } : {}),
      networkMode,
      ...(input.env && Object.keys(input.env).length > 0 ? { env: input.env } : {}),
      stream: wantStream,
    })

    let activeExecId: string | null = null
    let cancelSent = false
    const triggerCancel = () => {
      if (cancelSent || !activeExecId) return
      cancelSent = true
      void this.cancel(activeExecId, input.projectId, input.workspaceRoot)
    }
    if (input.signal) input.signal.addEventListener('abort', triggerCancel, { once: true })

    try {
      const res = await openSandboxdRequest(this.config, this.fetchImpl, {
        method: 'POST',
        pathname: '/v1/exec',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: wantStream ? 'application/x-ndjson' : 'application/json',
        },
        body: bodyJson,
        timeoutMs: effectiveTimeoutMs + this.requestTimeoutOverheadMs,
        signal: input.signal,
      })

      const execIdHeader = res.headers['x-exec-id']
      if (typeof execIdHeader === 'string' && execIdHeader.trim()) {
        activeExecId = execIdHeader.trim()
        if (input.signal?.aborted) triggerCancel()
      }

      if (res.statusCode !== 200) {
        const errText = await readBoundedStreamText(res.stream, 64 * 1024)
        throw new SandboxdClientError(
          'SANDBOXD_HTTP_ERROR',
          formatSandboxdExecHttpError(res.statusCode, errText, secretsToScrub),
          { statusCode: res.statusCode, retryable: res.statusCode >= 500 || res.statusCode === 429 },
        )
      }

      const contentType = String(res.headers['content-type'] ?? '').toLowerCase()
      if (!wantStream || !contentType.includes('application/x-ndjson')) {
        return JSON.parse(await readBoundedStreamText(res.stream, 4 * 1024 * 1024)) as SandboxdExecResult
      }

      return await consumeSandboxdNdjsonStream({
        stream: res.stream,
        input,
        startedAt,
        nowFn: this.nowFn,
        initialExecId: activeExecId,
        onExecId: (id) => { activeExecId = id },
        triggerCancel,
        secretsToScrub,
      })
    } catch (err) {
      if (err instanceof SandboxdClientError) throw err
      if (input.signal?.aborted) {
        triggerCancel()
        return {
          execId: activeExecId ?? '',
          exitCode: 124,
          signal: 'SIGTERM',
          timedOut: true,
          cancelled: true,
          truncated: false,
          stdout: '',
          stderr: scrubSandboxdErrorText(err instanceof Error ? err.message : String(err), secretsToScrub),
          durationMs: this.nowFn() - startedAt,
          artifactsDiff: { created: [], modified: [], deleted: [] },
        }
      }
      this.invalidateHealthCache()
      throw new SandboxdClientError(
        'SANDBOXD_UNAVAILABLE',
        scrubSandboxdErrorText(`sandboxd execution failed: ${err instanceof Error ? err.message : String(err)}`, secretsToScrub),
        { retryable: true },
      )
    } finally {
      if (input.signal) input.signal.removeEventListener('abort', triggerCancel)
    }
  }
}
