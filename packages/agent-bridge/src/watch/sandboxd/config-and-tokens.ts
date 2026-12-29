// Env resolution, HS256 AR-SBX token minting, safe command quoting, env allowlisting, and error scrubbing.
import crypto from 'node:crypto'
import path from 'node:path'
import { redactSecrets } from '../../edge-filter.ts'
import {
  DEFAULT_SANDBOXD_ENDPOINT,
  DEFAULT_SANDBOXD_HEALTH_TIMEOUT_MS,
  DEFAULT_SANDBOXD_HEALTH_TTL_MS,
  DEFAULT_SANDBOXD_TIMEOUT_MS,
  DEFAULT_SANDBOXD_TOKEN_TTL_SEC,
  MAX_SANDBOXD_TOKEN_TTL_SEC,
  SANDBOXD_MIN_SECRET_BYTES,
  SANDBOXD_TOKEN_ALG,
  SANDBOXD_TOKEN_TYP,
  SandboxdClientError,
  type SandboxdNetworkMode,
  type SandboxdWatchConfig,
  type SignSandboxdTokenInput,
} from './types.ts'

export * from './types.ts'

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
  const enabled = overrides?.enabled ?? parseBoolFlag(env.AGENTROUTER_SANDBOXD_ENABLED, false)
  const strict = overrides?.strict ?? parseBoolFlag(env.AGENTROUTER_SANDBOXD_STRICT, false)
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
  const rawNet = (overrides?.networkMode ?? env.AGENTROUTER_SANDBOXD_NETWORK_MODE ?? 'none')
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
      parsePositiveInt(env.AGENTROUTER_SANDBOXD_HEALTH_TIMEOUT_MS, DEFAULT_SANDBOXD_HEALTH_TIMEOUT_MS),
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
    (env.AGENTROUTER_SANDBOXD_SANDBOX_ROOT?.trim() || env.SANDBOXD_SANDBOX_ROOT?.trim() || undefined)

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
  const sigB64 = crypto.createHmac('sha256', keyBuf).update(signingInput, 'utf8').digest('base64url')
  return `${signingInput}.${sigB64}`
}

const UNSAFE_CMD_CONTROL_RE = /[\0\r\n]/
const WIN32_CMD_META_RE = /[&|<>^%!'"`$;]/
const SAFE_POSIX_UNQUOTED_RE = /^[a-zA-Z0-9_./:@%+=,-]+$/
const SAFE_WIN32_UNQUOTED_RE = /^[a-zA-Z0-9_./:@+=,\\-]+$/

/**
 * Quote a command + argv list into a single shell command line safe for `sandboxd` (`sh -c` / `cmd.exe`).
 * Rejects NUL (`\0`) and CR/LF (`\r`/`\n`) control characters on all platforms, and rejects `cmd.exe`
 * shell metacharacters (`&|<>^%!'"`$;`) on `'win32'` to prevent command injection.
 */
export function formatCommandForSandboxd(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string {
  if (UNSAFE_CMD_CONTROL_RE.test(command)) {
    throw new SandboxdClientError(
      'SANDBOXD_EXEC_ERROR',
      'Refusing sandboxd command containing NUL or CR/LF control characters.',
      { retryable: false },
    )
  }
  if (platform === 'win32' && WIN32_CMD_META_RE.test(command)) {
    throw new SandboxdClientError(
      'SANDBOXD_EXEC_ERROR',
      'Refusing sandboxd win32 command containing cmd.exe metacharacters.',
      { retryable: false },
    )
  }
  for (const arg of args) {
    if (UNSAFE_CMD_CONTROL_RE.test(arg)) {
      throw new SandboxdClientError(
        'SANDBOXD_EXEC_ERROR',
        'Refusing sandboxd argument containing NUL or CR/LF control characters.',
        { retryable: false },
      )
    }
    if (platform === 'win32' && WIN32_CMD_META_RE.test(arg)) {
      throw new SandboxdClientError(
        'SANDBOXD_EXEC_ERROR',
        'Refusing sandboxd win32 argument containing cmd.exe metacharacters.',
        { retryable: false },
      )
    }
  }
  const quoteArg = (raw: string): string => {
    if (platform === 'win32') {
      if (SAFE_WIN32_UNQUOTED_RE.test(raw)) return raw
      return `"${raw.replace(/\\+$/, (m) => m + m)}"`
    }
    if (SAFE_POSIX_UNQUOTED_RE.test(raw)) return raw
    return `'${raw.replace(/'/g, "'\\''")}'`
  }
  if (args.length === 0) return platform === 'win32' ? quoteArg(command) : command
  return [quoteArg(command), ...args.map(quoteArg)].join(' ')
}

export function resolveWorkspaceRootForSandboxd(
  sandboxDir: string,
  workDir: string,
  sandboxRoot?: string,
): string {
  const base = sandboxRoot ? path.resolve(sandboxRoot) : path.resolve(workDir)
  const resolvedSandbox = path.resolve(sandboxDir)
  const rel = path.relative(base, resolvedSandbox)
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.replace(/\\/g, '/')
  return path.basename(resolvedSandbox) || resolvedSandbox
}

export function filterSafeSandboxdEnv(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
): Record<string, string> {
  const SAFE_EXACT_KEYS = new Set([
    'AR_BRIDGE_URL', 'AR_AGENT_ID', 'AR_PROJECT_ID', 'AR_WATCH_LANE',
    'AR_WATCH_WORKSPACE_MODE', 'AR_WATCH_WORKER_ID', 'AR_LEASE_EPOCH',
    'AR_TURN_REASON', 'AR_DISPATCH_ID', 'AR_WAVE_ID', 'AR_SPECIALIST_ROLE',
    'AR_STUDIO_DISPATCH_TYPE', 'AR_STUDIO_MODEL_TIER', 'AR_LAST_EVENT_SEQ',
    'AR_COORD_ROLE', 'AR_SWARM_ROLE', 'NODE_ENV', 'LANG', 'LC_ALL', 'TZ', 'CI',
  ])
  const out: Record<string, string> = {}
  for (const key of SAFE_EXACT_KEYS) {
    const val = env[key]
    if (typeof val === 'string' && val.length > 0 && val.length <= 4096) out[key] = val
  }
  return out
}

const JWT_LIKE_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g
const BEARER_HEADER_RE = /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi

/**
 * Scrub `tokenSecret`, signed `AR-SBX` Bearer tokens, JWT patterns, and control chars from error text.
 */
export function scrubSandboxdErrorText(
  raw: string,
  secrets: readonly (string | undefined)[] = [],
): string {
  const nonEmpty = secrets.filter((s): s is string => typeof s === 'string' && s.length > 0)
  return redactSecrets(raw, nonEmpty)
    .replace(BEARER_HEADER_RE, 'Bearer [REDACTED]')
    .replace(JWT_LIKE_RE, '[REDACTED]')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
}
