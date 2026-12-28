// HTTP + NDJSON Streaming Server for sandboxd.
// Endpoints:
//   GET  /healthz
//   POST /v1/exec               (JSON or NDJSON streaming response)
//   POST /v1/exec/:execId/cancel
import crypto from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { isRequireAllowlistEnabled, ScopedTokenVerifier, type ReplayCache } from './auth.ts'
import {
  assertNotSensitiveHostPath,
  resolveExecutionCwd,
  resolveProjectWorkspaceRoot,
} from './confinement.ts'
import { DEFAULT_MAX_OUTPUT_BYTES, DEFAULT_TIMEOUT_MS } from './executor.ts'
import {
  SandboxError,
  type ExecNdjsonEvent,
  type NetworkMode,
  type SandboxExecutor,
} from './types.ts'

const MAX_BODY_BYTES = 256 * 1024
const MAX_COMMAND_BYTES = 64 * 1024
const DEFAULT_MAX_CONCURRENT = 16
const DEFAULT_MAX_TIMEOUT_MS = 600_000
const DEFAULT_MAX_OUTPUT_BYTES_CAP = 1024 * 1024
const DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000

const CANCEL_PATH_RE = /^\/v1\/exec\/([a-zA-Z0-9._-]{1,128})\/cancel$/

export interface SandboxServerOptions {
  /** Required HMAC-SHA256 secret (fails closed if missing or < 16 bytes). */
  tokenSecret: string | undefined
  /** Root directory under which all project workspaces must be confined. */
  sandboxRoot: string
  /** Execution backend (DockerSandboxExecutor or LocalProcessExecutor). */
  executor: SandboxExecutor
  /** Automatically mkdir missing project workspace inside sandboxRoot (default: false). */
  autoCreateWorkspace?: boolean
  /** Maximum concurrent executions (default: 16). */
  maxConcurrentExecs?: number
  /** Default execution timeout in milliseconds (default: 120_000). */
  defaultTimeoutMs?: number
  /** Maximum permitted execution timeout in milliseconds (default: 600_000). */
  maxTimeoutMs?: number
  /** Default max stdout/stderr bytes per stream (default: 256 KiB). */
  defaultMaxOutputBytes?: number
  /** Maximum permitted output bytes per stream (default: 1 MiB). */
  maxOutputBytesCap?: number
  /** NDJSON heartbeat interval in ms (default: 10_000). */
  heartbeatIntervalMs?: number
  /** Optional shared ReplayCache instance. */
  replayCache?: ReplayCache
  /** Fail closed on tokens missing `allowedCommands`. Defaults to `SANDBOXD_REQUIRE_ALLOWLIST=1`. */
  requireAllowlist?: boolean
  /** Optional clock provider for deterministic tests. */
  now?: () => number
}

export interface SandboxServerHandle {
  server: http.Server
  verifier: ScopedTokenVerifier
  listen(port?: number, host?: string): Promise<{ host: string; port: number; baseUrl: string }>
  close(): Promise<void>
  activeExecCount(): number
}

interface ExecBodyInput {
  projectId: string
  command: string
  cwd?: string
  timeoutSec?: number
  timeoutMs?: number
  maxOutputBytes?: number
  networkMode?: NetworkMode
  env?: Record<string, string>
  stream?: boolean
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  if (res.headersSent || res.writableEnded) return
  const payload = JSON.stringify(body)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload, 'utf8'),
    'Cache-Control': 'no-store',
  })
  res.end(payload)
}

function writeNdjson(res: ServerResponse, event: ExecNdjsonEvent): void {
  if (res.writableEnded || res.destroyed) return
  res.write(`${JSON.stringify(event)}\n`)
}

function extractBearerToken(req: IncomingMessage): string | undefined {
  const authHeader = req.headers.authorization
  if (typeof authHeader === 'string') {
    const match = authHeader.match(/^Bearer\s+(.+)$/i)
    if (match?.[1]) return match[1].trim()
  }
  const altHeader = req.headers['x-sandbox-token']
  if (typeof altHeader === 'string' && altHeader.trim()) {
    return altHeader.trim()
  }
  return undefined
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0

  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer)
    total += buf.byteLength
    if (total > MAX_BODY_BYTES) {
      throw new SandboxError('BODY_TOO_LARGE', `Request body exceeds ${MAX_BODY_BYTES} bytes.`, 413)
    }
    chunks.push(buf)
  }

  if (total === 0) {
    throw new SandboxError('EMPTY_BODY', 'Request body must be a JSON object.', 400)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.concat(chunks, total).toString('utf8'))
  } catch {
    throw new SandboxError('INVALID_JSON', 'Request body is not valid JSON.', 400)
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SandboxError('INVALID_BODY', 'Request body must be a JSON object.', 400)
  }
  return parsed as Record<string, unknown>
}

function parseExecBody(raw: Record<string, unknown>): ExecBodyInput {
  if (typeof raw.projectId !== 'string' || !raw.projectId.trim()) {
    throw new SandboxError('INVALID_REQUEST', 'Field "projectId" must be a non-empty string.', 400)
  }
  if (typeof raw.command !== 'string' || !raw.command.trim()) {
    throw new SandboxError('INVALID_REQUEST', 'Field "command" must be a non-empty string.', 400)
  }
  if (Buffer.byteLength(raw.command, 'utf8') > MAX_COMMAND_BYTES) {
    throw new SandboxError('COMMAND_TOO_LARGE', `Command exceeds ${MAX_COMMAND_BYTES} bytes.`, 400)
  }
  if (raw.cwd !== undefined && typeof raw.cwd !== 'string') {
    throw new SandboxError('INVALID_REQUEST', 'Field "cwd" must be a string.', 400)
  }
  if (raw.timeoutSec !== undefined && (typeof raw.timeoutSec !== 'number' || !Number.isFinite(raw.timeoutSec) || raw.timeoutSec <= 0)) {
    throw new SandboxError('INVALID_REQUEST', 'Field "timeoutSec" must be a positive number.', 400)
  }
  if (raw.timeoutMs !== undefined && (typeof raw.timeoutMs !== 'number' || !Number.isFinite(raw.timeoutMs) || raw.timeoutMs <= 0)) {
    throw new SandboxError('INVALID_REQUEST', 'Field "timeoutMs" must be a positive number.', 400)
  }
  if (
    raw.maxOutputBytes !== undefined &&
    (typeof raw.maxOutputBytes !== 'number' || !Number.isFinite(raw.maxOutputBytes) || raw.maxOutputBytes < 1)
  ) {
    throw new SandboxError('INVALID_REQUEST', 'Field "maxOutputBytes" must be a positive number.', 400)
  }
  if (raw.networkMode !== undefined && raw.networkMode !== 'none' && raw.networkMode !== 'egress_allowlist') {
    throw new SandboxError('INVALID_REQUEST', 'Field "networkMode" must be "none" or "egress_allowlist".', 400)
  }
  if (raw.stream !== undefined && typeof raw.stream !== 'boolean') {
    throw new SandboxError('INVALID_REQUEST', 'Field "stream" must be a boolean.', 400)
  }

  let env: Record<string, string> | undefined
  if (raw.env !== undefined) {
    if (!raw.env || typeof raw.env !== 'object' || Array.isArray(raw.env)) {
      throw new SandboxError('INVALID_REQUEST', 'Field "env" must be a key-value object.', 400)
    }
    env = {}
    for (const [k, v] of Object.entries(raw.env as Record<string, unknown>)) {
      if (typeof v !== 'string') {
        throw new SandboxError('INVALID_REQUEST', `Field "env.${k}" must be a string.`, 400)
      }
      env[k] = v
    }
  }

  return {
    projectId: raw.projectId.trim(),
    command: raw.command,
    cwd: raw.cwd,
    timeoutSec: raw.timeoutSec,
    timeoutMs: raw.timeoutMs,
    maxOutputBytes: raw.maxOutputBytes,
    networkMode: raw.networkMode,
    env,
    stream: raw.stream,
  }
}

/**
 * Create the standalone `sandboxd` HTTP + NDJSON server.
 * Fails closed at construction time if `tokenSecret` is missing/weak or `sandboxRoot` is sensitive.
 */
export function createSandboxServer(options: SandboxServerOptions): SandboxServerHandle {
  // Fail-closed startup checks
  const requireAllowlist = options.requireAllowlist ?? isRequireAllowlistEnabled()
  const verifier = new ScopedTokenVerifier({
    secret: options.tokenSecret,
    replayCache: options.replayCache,
    requireAllowlist,
    now: options.now,
  })
  assertNotSensitiveHostPath(options.sandboxRoot, 'sandboxRoot')

  const maxConcurrentExecs = Math.max(1, options.maxConcurrentExecs ?? DEFAULT_MAX_CONCURRENT)
  const defaultTimeoutMs = Math.max(100, options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS)
  const maxTimeoutMs = Math.max(defaultTimeoutMs, options.maxTimeoutMs ?? DEFAULT_MAX_TIMEOUT_MS)
  const defaultMaxOutputBytes = Math.max(256, options.defaultMaxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES)
  const maxOutputBytesCap = Math.max(
    defaultMaxOutputBytes,
    options.maxOutputBytesCap ?? DEFAULT_MAX_OUTPUT_BYTES_CAP,
  )
  const heartbeatIntervalMs = Math.max(500, options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS)
  const autoCreateWorkspace = options.autoCreateWorkspace ?? false

  const startedAtMs = Date.now()
  const activeExecs = new Map<string, { projectId: string; startedAtMs: number }>()

  async function handleExec(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawToken = extractBearerToken(req)
    // Verify basic token authenticity early (without consuming jti yet so malformed body doesn't burn jti)
    if (!rawToken) {
      throw new SandboxError('TOKEN_MISSING', 'Missing Authorization Bearer token.', 401)
    }

    const rawBody = await readJsonBody(req)
    const body = parseExecBody(rawBody)

    const requestedNetworkMode: NetworkMode = body.networkMode ?? 'none'

    // Full scoped verification + single-use jti consumption
    const claims = verifier.verify(rawToken, {
      expectedProjectId: body.projectId,
      command: body.command,
      requestedNetworkMode,
      consume: true,
    })

    if (activeExecs.size >= maxConcurrentExecs) {
      throw new SandboxError(
        'CONCURRENCY_LIMIT_EXCEEDED',
        `Maximum concurrent executions (${maxConcurrentExecs}) reached.`,
        429,
      )
    }

    // Strict workspace + cwd confinement
    const workspaceRoot = await resolveProjectWorkspaceRoot(
      options.sandboxRoot,
      claims.workspaceRoot,
      claims.projectId,
      { ensureExists: autoCreateWorkspace },
    )
    const { hostCwd, containerRelCwd } = await resolveExecutionCwd(workspaceRoot, body.cwd, {
      ensureExists: false,
    })

    const requestedTimeoutMs =
      body.timeoutMs !== undefined
        ? Math.floor(body.timeoutMs)
        : body.timeoutSec !== undefined
          ? Math.floor(body.timeoutSec * 1000)
          : defaultTimeoutMs
    const timeoutMs = Math.min(Math.max(100, requestedTimeoutMs), maxTimeoutMs)

    const requestedOutputBytes = body.maxOutputBytes ?? defaultMaxOutputBytes
    const maxOutputBytes = Math.min(Math.max(64, Math.floor(requestedOutputBytes)), maxOutputBytesCap)

    const execId = `exec_${crypto.randomBytes(12).toString('hex')}`
    const acceptHeader = String(req.headers.accept ?? '')
    const wantStream = body.stream === true || acceptHeader.includes('application/x-ndjson')

    activeExecs.set(execId, { projectId: claims.projectId, startedAtMs: Date.now() })

    let heartbeatTimer: ReturnType<typeof setInterval> | null = null
    let execFinished = false

    const onResponseClose = () => {
      if (!execFinished) {
        void options.executor.cancel(execId)
      }
    }

    try {
      if (wantStream) {
        res.writeHead(200, {
          'Content-Type': 'application/x-ndjson; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Exec-Id': execId,
        })
        writeNdjson(res, {
          type: 'start',
          execId,
          projectId: claims.projectId,
          timestamp: new Date().toISOString(),
        })

        res.on('close', onResponseClose)

        const execStartMs = Date.now()
        heartbeatTimer = setInterval(() => {
          writeNdjson(res, {
            type: 'heartbeat',
            execId,
            elapsedMs: Date.now() - execStartMs,
          })
        }, heartbeatIntervalMs)
        heartbeatTimer.unref()
      }

      const result = await options.executor.execute({
        execId,
        projectId: claims.projectId,
        workspaceRoot,
        cwd: hostCwd,
        containerRelCwd,
        command: body.command,
        timeoutMs,
        maxOutputBytes,
        networkMode: requestedNetworkMode,
        env: body.env,
        onChunk: wantStream
          ? (chunk) => {
              writeNdjson(res, { type: chunk.stream, data: chunk.data })
            }
          : undefined,
      })

      execFinished = true

      if (wantStream) {
        writeNdjson(res, { type: 'exit', ...result })
        res.end()
      } else {
        sendJson(res, 200, result)
      }
    } catch (err) {
      execFinished = true
      if (wantStream && res.headersSent) {
        const code = err instanceof SandboxError ? err.code : 'EXEC_INTERNAL_ERROR'
        const message = err instanceof Error ? err.message : String(err)
        writeNdjson(res, { type: 'error', code, error: message })
        res.end()
      } else {
        throw err
      }
    } finally {
      if (heartbeatTimer) clearInterval(heartbeatTimer)
      res.off('close', onResponseClose)
      activeExecs.delete(execId)
    }
  }

  async function handleCancel(
    req: IncomingMessage,
    res: ServerResponse,
    execId: string,
  ): Promise<void> {
    const rawToken = extractBearerToken(req)
    // Verify valid, non-expired token without requiring replay consumption or command allowlist
    // (cancel does not execute a command and may use a short-lived project-scoped cancel token).
    const claims = verifier.verify(rawToken, { consume: false, requireAllowlist: false })

    const active = activeExecs.get(execId)
    if (!active) {
      throw new SandboxError('EXEC_NOT_FOUND', `No active execution found for execId "${execId}".`, 404)
    }
    if (active.projectId !== claims.projectId) {
      throw new SandboxError(
        'TOKEN_PROJECT_MISMATCH',
        `Token project "${claims.projectId}" cannot cancel execution owned by another project.`,
        403,
      )
    }

    const cancelled = await options.executor.cancel(execId)
    if (!cancelled) {
      throw new SandboxError('EXEC_NOT_FOUND', `Execution "${execId}" already completed.`, 404)
    }
    sendJson(res, 200, { cancelled: true, execId })
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const method = (req.method ?? 'GET').toUpperCase()
        const pathname = new URL(req.url ?? '/', 'http://localhost').pathname

        if (method === 'GET' && pathname === '/healthz') {
          sendJson(res, 200, {
            ok: true,
            service: 'sandboxd',
            backend: options.executor.backend,
            requireAllowlist,
            activeExecs: activeExecs.size,
            maxConcurrentExecs,
            uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
            timestamp: new Date().toISOString(),
          })
          return
        }

        if (method === 'POST' && pathname === '/v1/exec') {
          await handleExec(req, res)
          return
        }

        if (method === 'POST') {
          const cancelMatch = pathname.match(CANCEL_PATH_RE)
          if (cancelMatch?.[1]) {
            await handleCancel(req, res, cancelMatch[1])
            return
          }
        }

        sendJson(res, 404, { error: 'Not found', code: 'NOT_FOUND' })
      } catch (err) {
        if (err instanceof SandboxError) {
          sendJson(res, err.statusCode, { error: err.message, code: err.code })
          return
        }
        sendJson(res, 500, {
          error: err instanceof Error ? err.message : 'Internal server error',
          code: 'INTERNAL_ERROR',
        })
      }
    })()
  })

  return {
    server,
    verifier,
    activeExecCount: () => activeExecs.size,
    listen(port = 8090, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, () => {
          server.off('error', reject)
          const addr = server.address()
          const boundPort = typeof addr === 'object' && addr ? addr.port : port
          const boundHost = typeof addr === 'object' && addr ? addr.address : host
          const urlHost = boundHost === '0.0.0.0' || boundHost === '::' ? '127.0.0.1' : boundHost
          resolve({
            host: boundHost,
            port: boundPort,
            baseUrl: `http://${urlHost}:${boundPort}`,
          })
        })
      })
    },
    async close() {
      // Cancel any in-flight executions before shutting down
      await Promise.all([...activeExecs.keys()].map((id) => options.executor.cancel(id)))
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
        server.closeAllConnections()
      })
    },
  }
}
