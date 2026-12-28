// Hardened `sandboxd` HTTP/Unix-Socket + NDJSON streaming client for `agent-bridge watch` (Bucket 4 PR 2B).
// Protocol matches `apps/sandbox-runner` (`GET /healthz`, `POST /v1/exec`, `POST /v1/exec/:execId/cancel`)
// with fail-closed HS256 `AR-SBX` scoped execution tokens. Zero external runtime dependencies.
import crypto from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { URL } from 'node:url'

export const SANDBOXD_TOKEN_ALG = 'HS256'
export const SANDBOXD_TOKEN_TYP = 'AR-SBX'
export const SANDBOXD_MIN_SECRET_BYTES = 16
export const DEFAULT_SANDBOXD_ENDPOINT = 'http://127.0.0.1:8090'
export const DEFAULT_SANDBOXD_HEALTH_TTL_MS = 15_000
export const DEFAULT_SANDBOXD_HEALTH_TIMEOUT_MS = 3_000
export const DEFAULT_SANDBOXD_TIMEOUT_MS = 120_000
export const DEFAULT_SANDBOXD_TOKEN_TTL_SEC = 300
export const MAX_SANDBOXD_TOKEN_TTL_SEC = 3_600

export type SandboxdNetworkMode = 'none' | 'egress_allowlist'

export interface SandboxdWatchConfig {
  enabled: boolean
  strict: boolean
  endpoint: string
  socketPath?: string
  tokenSecret?: string
  networkMode: SandboxdNetworkMode
  defaultTimeoutMs: number
  healthTtlMs: number
  healthTimeoutMs: number
  tokenTtlSec: number
  sandboxRoot?: string
}

export interface SandboxdHealthStatus {
  healthy: boolean
  checkedAtMs: number
  backend?: 'docker' | 'local' | string
  activeExecs?: number
  maxConcurrentExecs?: number
  uptimeSec?: number
  error?: string
  code?: string
}

export interface SandboxdArtifactsDiff {
  created: string[]
  modified: string[]
  deleted: string[]
}

export interface SandboxdExecResult {
  execId: string
  exitCode: number | null
  signal: NodeJS.Signals | null
  timedOut: boolean
  cancelled: boolean
  truncated: boolean
  stdout: string
  stderr: string
  durationMs: number
  artifactsDiff: SandboxdArtifactsDiff
}

export interface SandboxdExecInput {
  projectId: string
  workspaceRoot: string
  command: string
  cwd?: string
  timeoutMs?: number
  maxOutputBytes?: number
  networkMode?: SandboxdNetworkMode
  env?: Record<string, string>
  allowedCommands?: string[]
  workerId?: string
  leaseEpoch?: number
  sandboxId?: string
  stream?: boolean
  signal?: AbortSignal
  onStart?: (info: { execId: string; projectId: string; timestamp: string }) => void
  onStdout?: (chunk: string) => void
  onStderr?: (chunk: string) => void
  onHeartbeat?: (info: { execId: string; elapsedMs: number }) => void
}

export interface SignSandboxdTokenInput {
  projectId: string
  workspaceRoot: string
  networkMode?: SandboxdNetworkMode
  ttlSec?: number
  jti?: string
  singleUse?: boolean
  allowedCommands?: string[]
  workerId?: string
  leaseEpoch?: number
  sandboxId?: string
  nowMs?: number
}

export type SandboxdErrorCode =
  | 'SANDBOXD_SECRET_MISSING'
  | 'SANDBOXD_SECRET_WEAK'
  | 'SANDBOXD_UNAVAILABLE'
  | 'SANDBOXD_HTTP_ERROR'
  | 'SANDBOXD_EXEC_ERROR'
  | 'SANDBOXD_STRICT_REJECTED'

export class SandboxdClientError extends Error {
  readonly code: SandboxdErrorCode
  readonly statusCode?: number
  readonly retryable: boolean

  constructor(
    code: SandboxdErrorCode,
    message: string,
    options?: { statusCode?: number; retryable?: boolean },
  ) {
    super(message)
    this.name = 'SandboxdClientError'
    this.code = code
    this.statusCode = options?.statusCode
    this.retryable = options?.retryable ?? false
  }
}

function parseBoolFlag(raw: string | undefined, defaultValue: boolean): boolean {
  if (raw === undefined || raw === '') return defaultValue
  const lower = raw.trim().toLowerCase()
  if (lower === '1' || lower === 'true' || lower === 'yes' || lower === 'on') return true
  if (lower === '0' || lower === 'false' || lower === 'no' || lower === 'off') return false
  return defaultValue
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim()) return fallback
  const n = Number.parseInt(raw.trim(), 10)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

export function resolveSandboxdConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
  overrides?: Partial<SandboxdWatchConfig>,
): SandboxdWatchConfig {
  const enabled =
    overrides?.enabled ?? parseBoolFlag(env.AGENTROUTER_SANDBOXD_ENABLED, false)
  const strict =
    overrides?.strict ?? parseBoolFlag(env.AGENTROUTER_SANDBOXD_STRICT, false)
  const rawEndpoint =
    overrides?.endpoint ??
    env.AGENTROUTER_SANDBOXD_ENDPOINT?.trim() ??
    env.SANDBOXD_ENDPOINT?.trim() ??
    DEFAULT_SANDBOXD_ENDPOINT
  const endpoint = rawEndpoint.replace(/\/+$/, '') || DEFAULT_SANDBOXD_ENDPOINT
  const socketPath =
    overrides?.socketPath ??
    (env.AGENTROUTER_SANDBOXD_SOCKET?.trim() || env.SANDBOXD_SOCKET?.trim() || undefined)
  const tokenSecret =
    overrides?.tokenSecret ??
    (env.AGENTROUTER_SANDBOXD_TOKEN_SECRET || env.SANDBOXD_TOKEN_SECRET || undefined)
  const rawNet = (
    overrides?.networkMode ??
    env.AGENTROUTER_SANDBOXD_NETWORK_MODE ??
    'none'
  )
    .trim()
    .toLowerCase()
  const networkMode: SandboxdNetworkMode =
    rawNet === 'egress_allowlist' ? 'egress_allowlist' : 'none'
  const defaultTimeoutMs = Math.max(
    1_000,
    overrides?.defaultTimeoutMs ??
      parsePositiveInt(env.AGENTROUTER_SANDBOXD_TIMEOUT_MS, DEFAULT_SANDBOXD_TIMEOUT_MS),
  )
  const healthTtlMs = Math.max(
    500,
    overrides?.healthTtlMs ??
      parsePositiveInt(env.AGENTROUTER_SANDBOXD_HEALTH_TTL_MS, DEFAULT_SANDBOXD_HEALTH_TTL_MS),
  )
  const healthTimeoutMs = Math.max(
    250,
    overrides?.healthTimeoutMs ??
      parsePositiveInt(
        env.AGENTROUTER_SANDBOXD_HEALTH_TIMEOUT_MS,
        DEFAULT_SANDBOXD_HEALTH_TIMEOUT_MS,
      ),
  )
  const tokenTtlSec = Math.min(
    MAX_SANDBOXD_TOKEN_TTL_SEC,
    Math.max(
      15,
      overrides?.tokenTtlSec ??
        parsePositiveInt(env.AGENTROUTER_SANDBOXD_TOKEN_TTL_SEC, DEFAULT_SANDBOXD_TOKEN_TTL_SEC),
    ),
  )
  const sandboxRoot =
    overrides?.sandboxRoot ??
    (env.AGENTROUTER_SANDBOXD_SANDBOX_ROOT?.trim() ||
      env.SANDBOXD_SANDBOX_ROOT?.trim() ||
      undefined)

  return {
    enabled,
    strict,
    endpoint,
    ...(socketPath ? { socketPath } : {}),
    ...(tokenSecret ? { tokenSecret } : {}),
    networkMode,
    defaultTimeoutMs,
    healthTtlMs,
    healthTimeoutMs,
    tokenTtlSec,
    ...(sandboxRoot ? { sandboxRoot } : {}),
  }
}

export function validateSandboxdSecret(secret: string | undefined): Buffer {
  if (typeof secret !== 'string' || secret.trim().length === 0) {
    throw new SandboxdClientError(
      'SANDBOXD_SECRET_MISSING',
      'AGENTROUTER_SANDBOXD_TOKEN_SECRET (or SANDBOXD_TOKEN_SECRET) is required when sandboxd is enabled.',
      { retryable: false },
    )
  }
  const keyBuf = Buffer.from(secret, 'utf8')
  if (keyBuf.byteLength < SANDBOXD_MIN_SECRET_BYTES) {
    throw new SandboxdClientError(
      'SANDBOXD_SECRET_WEAK',
      `sandboxd token secret must be at least ${SANDBOXD_MIN_SECRET_BYTES} bytes.`,
      { retryable: false },
    )
  }
  return keyBuf
}

/**
 * Mint an HMAC-SHA256 `AR-SBX` execution token wire-compatible with `apps/sandbox-runner/src/auth.ts`.
 */
export function signSandboxdExecToken(
  input: SignSandboxdTokenInput,
  secret: string | undefined,
): string {
  const keyBuf = validateSandboxdSecret(secret)
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000)
  const ttlSec = Math.min(
    MAX_SANDBOXD_TOKEN_TTL_SEC,
    Math.max(10, Math.floor(input.ttlSec ?? DEFAULT_SANDBOXD_TOKEN_TTL_SEC)),
  )
  const claims: Record<string, unknown> = {
    projectId: input.projectId.trim(),
    workspaceRoot: input.workspaceRoot.trim(),
    networkMode: input.networkMode ?? 'none',
    iat: nowSec,
    exp: nowSec + ttlSec,
    jti: input.jti?.trim() || crypto.randomUUID(),
    singleUse: input.singleUse ?? true,
    ...(input.allowedCommands !== undefined ? { allowedCommands: [...input.allowedCommands] } : {}),
    ...(input.workerId ? { workerId: input.workerId } : {}),
    ...(input.leaseEpoch !== undefined ? { leaseEpoch: input.leaseEpoch } : {}),
    ...(input.sandboxId ? { sandboxId: input.sandboxId } : {}),
  }
  const headerB64 = Buffer.from(
    JSON.stringify({ alg: SANDBOXD_TOKEN_ALG, typ: SANDBOXD_TOKEN_TYP }),
    'utf8',
  ).toString('base64url')
  const payloadB64 = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')
  const signingInput = `${headerB64}.${payloadB64}`
  const sigB64 = crypto
    .createHmac('sha256', keyBuf)
    .update(signingInput, 'utf8')
    .digest('base64url')
  return `${signingInput}.${sigB64}`
}

/**
 * Quote a command + argv list into a single shell command line safe for `sandboxd` (`sh -c` / `cmd.exe`).
 */
export function formatCommandForSandboxd(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string {
  if (args.length === 0) return command
  const quoteArg = (raw: string): string => {
    if (/^[a-zA-Z0-9_./:@%+=,-]+$/.test(raw)) return raw
    if (platform === 'win32') {
      return `"${raw.replace(/(["\\])/g, '\\$1')}"`
    }
    return `'${raw.replace(/'/g, "'\\''")}'`
  }
  return [quoteArg(command), ...args.map(quoteArg)].join(' ')
}

/**
 * Compute a `sandboxd`-compatible workspaceRoot path relative to `sandboxRoot` (or `workDir`)
 * so `sandboxd`'s strict lexical/realpath confinement accepts it cleanly.
 */
export function resolveWorkspaceRootForSandboxd(
  sandboxDir: string,
  workDir: string,
  sandboxRoot?: string,
): string {
  const base = sandboxRoot ? path.resolve(sandboxRoot) : path.resolve(workDir)
  const resolvedSandbox = path.resolve(sandboxDir)
  const rel = path.relative(base, resolvedSandbox)
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return rel.replace(/\\/g, '/')
  }
  return path.basename(resolvedSandbox) || resolvedSandbox
}

/**
 * Filter runner env variables to non-secret allowlisted execution context keys suitable for `sandboxd`.
 * Never forwards secrets (`AR_BRIDGE_TOKEN`, `SANDBOXD_TOKEN_SECRET`, `*_KEY`, `*_SECRET`, `*_TOKEN`).
 */
export function filterSafeSandboxdEnv(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
): Record<string, string> {
  const SAFE_EXACT_KEYS = new Set([
    'AR_BRIDGE_URL',
    'AR_AGENT_ID',
    'AR_PROJECT_ID',
    'AR_WATCH_LANE',
    'AR_WATCH_WORKSPACE_MODE',
    'AR_WATCH_WORKER_ID',
    'AR_LEASE_EPOCH',
    'AR_TURN_REASON',
    'AR_DISPATCH_ID',
    'AR_WAVE_ID',
    'AR_SPECIALIST_ROLE',
    'AR_STUDIO_DISPATCH_TYPE',
    'AR_STUDIO_MODEL_TIER',
    'AR_LAST_EVENT_SEQ',
    'AR_COORD_ROLE',
    'AR_SWARM_ROLE',
    'NODE_ENV',
    'LANG',
    'LC_ALL',
    'TZ',
    'CI',
  ])
  const out: Record<string, string> = {}
  for (const key of SAFE_EXACT_KEYS) {
    const val = env[key]
    if (typeof val === 'string' && val.length > 0 && val.length <= 4096) {
      out[key] = val
    }
  }
  return out
}

export interface SandboxdClientOptions {
  config: SandboxdWatchConfig
  fetchImpl?: typeof fetch
  nowFn?: () => number
}

interface RawHttpResponse {
  statusCode: number
  headers: Record<string, string | string[] | undefined>
  stream: AsyncIterable<Buffer>
}

export class SandboxdClient {
  readonly config: SandboxdWatchConfig
  private readonly fetchImpl?: typeof fetch
  private readonly nowFn: () => number
  private cachedHealth: SandboxdHealthStatus | null = null

  constructor(options: SandboxdClientOptions) {
    this.config = options.config
    this.fetchImpl = options.fetchImpl
    this.nowFn = options.nowFn ?? (() => Date.now())
  }

  getLastHealth(): SandboxdHealthStatus | null {
    return this.cachedHealth
  }

  invalidateHealthCache(): void {
    this.cachedHealth = null
  }

  private async openRequest(args: {
    method: 'GET' | 'POST'
    pathname: string
    headers?: Record<string, string>
    body?: string
    timeoutMs: number
    signal?: AbortSignal
  }): Promise<RawHttpResponse> {
    // Use injected fetchImpl when provided and not using a Unix/named-pipe socket
    if (this.fetchImpl && !this.config.socketPath) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(new Error('sandboxd request timed out')), args.timeoutMs)
      timer.unref?.()
      const combined = args.signal
        ? AbortSignal.any([args.signal, controller.signal])
        : controller.signal
      try {
        const res = await this.fetchImpl(`${this.config.endpoint}${args.pathname}`, {
          method: args.method,
          headers: args.headers,
          body: args.body,
          signal: combined,
        })
        clearTimeout(timer)
        const headersObj: Record<string, string> = {}
        res.headers.forEach((v, k) => {
          headersObj[k.toLowerCase()] = v
        })
        const bodyStream: AsyncIterable<Buffer> = {
          async *[Symbol.asyncIterator]() {
            if (!res.body) return
            const reader = res.body.getReader()
            try {
              while (true) {
                const { done, value } = await reader.read()
                if (done) break
                if (value) yield Buffer.from(value)
              }
            } finally {
              reader.releaseLock()
            }
          },
        }
        return {
          statusCode: res.status,
          headers: headersObj,
          stream: bodyStream,
        }
      } catch (err) {
        clearTimeout(timer)
        throw err
      }
    }

    // Native Node http/https supporting BOTH TCP endpoints and Unix sockets / Windows named pipes
    return new Promise<RawHttpResponse>((resolve, reject) => {
      const targetUrl = new URL(
        args.pathname,
        this.config.socketPath ? 'http://localhost' : this.config.endpoint,
      )
      const isHttps = !this.config.socketPath && targetUrl.protocol === 'https:'
      const transport = isHttps ? https : http

      const reqHeaders: Record<string, string> = { ...(args.headers ?? {}) }
      if (args.body !== undefined) {
        reqHeaders['Content-Length'] = String(Buffer.byteLength(args.body, 'utf8'))
      }

      const reqOptions: http.RequestOptions = this.config.socketPath
        ? {
            socketPath: this.config.socketPath,
            path: `${targetUrl.pathname}${targetUrl.search}`,
            method: args.method,
            headers: reqHeaders,
          }
        : {
            protocol: targetUrl.protocol,
            hostname: targetUrl.hostname,
            port: targetUrl.port || (isHttps ? 443 : 80),
            path: `${targetUrl.pathname}${targetUrl.search}`,
            method: args.method,
            headers: reqHeaders,
          }

      let settled = false
      const req = transport.request(reqOptions, (res) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({
          statusCode: res.statusCode ?? 0,
          headers: res.headers,
          stream: res as AsyncIterable<Buffer>,
        })
      })

      const onAbort = () => {
        req.destroy(
          args.signal?.reason instanceof Error
            ? args.signal.reason
            : new Error('sandboxd request aborted'),
        )
      }
      if (args.signal) {
        if (args.signal.aborted) {
          onAbort()
        } else {
          args.signal.addEventListener('abort', onAbort, { once: true })
        }
      }

      const timer = setTimeout(() => {
        req.destroy(new Error(`sandboxd request timed out after ${args.timeoutMs}ms`))
      }, args.timeoutMs)
      timer.unref?.()

      req.once('error', (err) => {
        clearTimeout(timer)
        if (args.signal) args.signal.removeEventListener('abort', onAbort)
        if (!settled) {
          settled = true
          reject(err)
        }
      })

      req.once('close', () => {
        clearTimeout(timer)
        if (args.signal) args.signal.removeEventListener('abort', onAbort)
      })

      if (args.body !== undefined) {
        req.write(args.body)
      }
      req.end()
    })
  }

  private async readStreamText(stream: AsyncIterable<Buffer>, maxBytes = 1024 * 1024): Promise<string> {
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of stream) {
      total += chunk.byteLength
      if (total <= maxBytes) {
        chunks.push(chunk)
      }
    }
    return Buffer.concat(chunks).toString('utf8')
  }

  async checkHealth(force = false): Promise<SandboxdHealthStatus> {
    const nowMs = this.nowFn()
    if (
      !force &&
      this.cachedHealth &&
      nowMs - this.cachedHealth.checkedAtMs < this.config.healthTtlMs
    ) {
      return this.cachedHealth
    }

    // Validate secret locally first (fail-closed)
    try {
      validateSandboxdSecret(this.config.tokenSecret)
    } catch (err) {
      const code = err instanceof SandboxdClientError ? err.code : 'SANDBOXD_SECRET_MISSING'
      const status: SandboxdHealthStatus = {
        healthy: false,
        checkedAtMs: nowMs,
        code,
        error: err instanceof Error ? err.message : String(err),
      }
      this.cachedHealth = status
      return status
    }

    try {
      const res = await this.openRequest({
        method: 'GET',
        pathname: '/healthz',
        headers: { Accept: 'application/json' },
        timeoutMs: this.config.healthTimeoutMs,
      })
      const text = await this.readStreamText(res.stream, 64 * 1024)
      if (res.statusCode !== 200) {
        const status: SandboxdHealthStatus = {
          healthy: false,
          checkedAtMs: nowMs,
          code: 'SANDBOXD_HTTP_ERROR',
          error: `sandboxd /healthz returned HTTP ${res.statusCode}: ${text.slice(0, 200)}`,
        }
        this.cachedHealth = status
        return status
      }
      const parsed = JSON.parse(text) as Record<string, unknown>
      const ok = parsed.ok === true && parsed.service === 'sandboxd'
      const status: SandboxdHealthStatus = {
        healthy: ok,
        checkedAtMs: nowMs,
        backend: typeof parsed.backend === 'string' ? parsed.backend : undefined,
        activeExecs: typeof parsed.activeExecs === 'number' ? parsed.activeExecs : undefined,
        maxConcurrentExecs:
          typeof parsed.maxConcurrentExecs === 'number' ? parsed.maxConcurrentExecs : undefined,
        uptimeSec: typeof parsed.uptimeSec === 'number' ? parsed.uptimeSec : undefined,
        ...(ok ? {} : { code: 'SANDBOXD_UNAVAILABLE', error: 'Unexpected /healthz payload from sandboxd' }),
      }
      this.cachedHealth = status
      return status
    } catch (err) {
      const status: SandboxdHealthStatus = {
        healthy: false,
        checkedAtMs: nowMs,
        code: 'SANDBOXD_UNAVAILABLE',
        error: err instanceof Error ? err.message : String(err),
      }
      this.cachedHealth = status
      return status
    }
  }

  async cancel(execId: string, projectId: string, workspaceRoot: string): Promise<boolean> {
    try {
      const cancelToken = signSandboxdExecToken(
        {
          projectId,
          workspaceRoot,
          networkMode: 'none',
          ttlSec: 60,
          singleUse: false,
          nowMs: this.nowFn(),
        },
        this.config.tokenSecret,
      )
      const res = await this.openRequest({
        method: 'POST',
        pathname: `/v1/exec/${encodeURIComponent(execId)}/cancel`,
        headers: {
          Authorization: `Bearer ${cancelToken}`,
          Accept: 'application/json',
        },
        timeoutMs: 5_000,
      })
      await this.readStreamText(res.stream, 16 * 1024).catch(() => '')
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

    if (input.signal) {
      input.signal.addEventListener('abort', triggerCancel, { once: true })
    }

    try {
      const res = await this.openRequest({
        method: 'POST',
        pathname: '/v1/exec',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: wantStream ? 'application/x-ndjson' : 'application/json',
        },
        body: bodyJson,
        timeoutMs: effectiveTimeoutMs + 15_000,
        signal: input.signal,
      })

      const execIdHeader = res.headers['x-exec-id']
      if (typeof execIdHeader === 'string' && execIdHeader.trim()) {
        activeExecId = execIdHeader.trim()
        if (input.signal?.aborted) triggerCancel()
      }

      if (res.statusCode !== 200) {
        const errText = await this.readStreamText(res.stream, 64 * 1024)
        let errMsg = `sandboxd /v1/exec failed with HTTP ${res.statusCode}`
        try {
          const parsedErr = JSON.parse(errText) as { error?: string; code?: string }
          if (parsedErr.error) {
            errMsg = `sandboxd [${parsedErr.code ?? res.statusCode}]: ${parsedErr.error}`
          }
        } catch {
          if (errText.trim()) errMsg = `${errMsg}: ${errText.trim().slice(0, 300)}`
        }
        throw new SandboxdClientError('SANDBOXD_HTTP_ERROR', errMsg, {
          statusCode: res.statusCode,
          retryable: res.statusCode >= 500 || res.statusCode === 429,
        })
      }

      const contentType = String(res.headers['content-type'] ?? '').toLowerCase()
      if (!wantStream || !contentType.includes('application/x-ndjson')) {
        const text = await this.readStreamText(res.stream, 4 * 1024 * 1024)
        return JSON.parse(text) as SandboxdExecResult
      }

      let lineBuf = ''
      let exitResult: SandboxdExecResult | null = null
      let streamError: { code: string; error: string } | null = null
      let stdoutAcc = ''
      let stderrAcc = ''

      const handleLine = (rawLine: string) => {
        const line = rawLine.trim()
        if (!line) return
        let evt: Record<string, unknown>
        try {
          evt = JSON.parse(line) as Record<string, unknown>
        } catch {
          return
        }
        if (evt.type === 'start' && typeof evt.execId === 'string') {
          activeExecId = evt.execId
          input.onStart?.({
            execId: evt.execId,
            projectId: String(evt.projectId ?? input.projectId),
            timestamp: String(evt.timestamp ?? new Date().toISOString()),
          })
          if (input.signal?.aborted) triggerCancel()
        } else if (evt.type === 'stdout' && typeof evt.data === 'string') {
          stdoutAcc += evt.data
          input.onStdout?.(evt.data)
        } else if (evt.type === 'stderr' && typeof evt.data === 'string') {
          stderrAcc += evt.data
          input.onStderr?.(evt.data)
        } else if (evt.type === 'heartbeat' && typeof evt.execId === 'string') {
          input.onHeartbeat?.({
            execId: evt.execId,
            elapsedMs: typeof evt.elapsedMs === 'number' ? evt.elapsedMs : this.nowFn() - startedAt,
          })
        } else if (evt.type === 'exit') {
          exitResult = {
            execId: String(evt.execId ?? activeExecId ?? ''),
            exitCode: typeof evt.exitCode === 'number' ? evt.exitCode : null,
            signal: (typeof evt.signal === 'string' ? evt.signal : null) as NodeJS.Signals | null,
            timedOut: Boolean(evt.timedOut),
            cancelled: Boolean(evt.cancelled),
            truncated: Boolean(evt.truncated),
            stdout: typeof evt.stdout === 'string' ? evt.stdout : stdoutAcc,
            stderr: typeof evt.stderr === 'string' ? evt.stderr : stderrAcc,
            durationMs:
              typeof evt.durationMs === 'number' ? evt.durationMs : this.nowFn() - startedAt,
            artifactsDiff:
              evt.artifactsDiff && typeof evt.artifactsDiff === 'object'
                ? (evt.artifactsDiff as SandboxdArtifactsDiff)
                : { created: [], modified: [], deleted: [] },
          }
        } else if (evt.type === 'error') {
          streamError = {
            code: String(evt.code ?? 'EXEC_ERROR'),
            error: String(evt.error ?? 'Unknown sandboxd stream error'),
          }
        }
      }

      for await (const chunk of res.stream) {
        lineBuf += chunk.toString('utf8')
        const lines = lineBuf.split(/\r?\n/)
        lineBuf = lines.pop() ?? ''
        for (const line of lines) {
          handleLine(line)
        }
      }
      if (lineBuf.trim()) {
        handleLine(lineBuf)
      }

      if (streamError) {
        const errInfo = streamError as { code: string; error: string }
        throw new SandboxdClientError(
          'SANDBOXD_EXEC_ERROR',
          `sandboxd [${errInfo.code}]: ${errInfo.error}`,
          { retryable: false },
        )
      }

      if (exitResult) {
        return exitResult
      }

      return {
        execId: activeExecId ?? '',
        exitCode: input.signal?.aborted ? 124 : 1,
        signal: null,
        timedOut: Boolean(input.signal?.aborted),
        cancelled: Boolean(input.signal?.aborted),
        truncated: false,
        stdout: stdoutAcc,
        stderr: stderrAcc,
        durationMs: this.nowFn() - startedAt,
        artifactsDiff: { created: [], modified: [], deleted: [] },
      }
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
          stderr: err instanceof Error ? err.message : String(err),
          durationMs: this.nowFn() - startedAt,
          artifactsDiff: { created: [], modified: [], deleted: [] },
        }
      }
      this.invalidateHealthCache()
      throw new SandboxdClientError(
        'SANDBOXD_UNAVAILABLE',
        `sandboxd execution failed: ${err instanceof Error ? err.message : String(err)}`,
        { retryable: true },
      )
    } finally {
      if (input.signal) {
        input.signal.removeEventListener('abort', triggerCancel)
      }
    }
  }
}
