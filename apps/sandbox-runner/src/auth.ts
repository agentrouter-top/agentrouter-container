// Scoped Execution Token signing & verification (HMAC-SHA256) with fail-closed semantics,
// single-use / replay window protection (jti), and strict project/command/network scope checks.
import crypto from 'node:crypto'
import { SandboxError, type ExecTokenClaims, type NetworkMode } from './types.ts'

export const TOKEN_ALG = 'HS256'
export const TOKEN_TYP = 'AR-SBX'
export const MIN_TOKEN_SECRET_BYTES = 16
export const DEFAULT_TOKEN_TTL_SEC = 180
export const DEFAULT_MAX_TOKEN_TTL_SEC = 3600
export const DEFAULT_CLOCK_SKEW_SEC = 10
export const DEFAULT_REPLAY_CACHE_MAX_ENTRIES = 50_000
export const DEFAULT_REPLAY_CACHE_MAX_TTL_MS = (DEFAULT_MAX_TOKEN_TTL_SEC + DEFAULT_CLOCK_SKEW_SEC) * 1000
export const DEFAULT_REPLAY_CACHE_PRUNE_INTERVAL_MS = 60_000
const MAX_TOKEN_LENGTH = 8192

/**
 * Returns true when `SANDBOXD_REQUIRE_ALLOWLIST` is enabled (`1` or `true`, case-insensitive).
 */
export function isRequireAllowlistEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const raw = env.SANDBOXD_REQUIRE_ALLOWLIST?.trim().toLowerCase()
  return raw === '1' || raw === 'true'
}

const PROJECT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
const SHELL_CHAIN_METACHAR_RE = /[;&|`\r\n]|\$\(|\$\{|<\(|>\(/

export interface SignExecTokenInput {
  projectId: string
  workspaceRoot: string
  allowedCommands?: string[]
  networkMode?: NetworkMode
  ttlSec?: number
  exp?: number
  iat?: number
  jti?: string
  singleUse?: boolean
  workerId?: string
  leaseEpoch?: number
  sandboxId?: string
}

export interface SignExecTokenOptions {
  nowMs?: number
  maxTtlSec?: number
}

export interface VerifyExecTokenOptions {
  nowMs?: number
  clockSkewSec?: number
  maxTtlSec?: number
  replayCache?: ReplayCache
  /** Consume jti on verification (default true when claims.singleUse !== false). */
  consume?: boolean
  /** Enforce that token.projectId matches this projectId. */
  expectedProjectId?: string
  /** Enforce that command is permitted by token.allowedCommands (if present). */
  command?: string
  /**
   * Fail closed if token omits `allowedCommands` or specifies an empty/blank allowlist.
   * Defaults to `isRequireAllowlistEnabled()` (`SANDBOXD_REQUIRE_ALLOWLIST=1`).
   */
  requireAllowlist?: boolean
  /** Enforce that requested networkMode does not escalate beyond token.networkMode. */
  requestedNetworkMode?: NetworkMode
}

function assertValidSecret(secret: string | undefined): Buffer {
  if (typeof secret !== 'string' || secret.trim().length === 0) {
    throw new SandboxError(
      'TOKEN_SECRET_MISSING',
      'Sandbox execution token secret is not configured (fail closed).',
      500,
    )
  }
  const keyBuf = Buffer.from(secret, 'utf8')
  if (keyBuf.byteLength < MIN_TOKEN_SECRET_BYTES) {
    throw new SandboxError(
      'TOKEN_SECRET_WEAK',
      `Sandbox execution token secret must be at least ${MIN_TOKEN_SECRET_BYTES} bytes (fail closed).`,
      500,
    )
  }
  return keyBuf
}

function base64UrlEncode(input: string | Buffer): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input
  return buf.toString('base64url')
}

function base64UrlDecode(segment: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) {
    throw new SandboxError('TOKEN_MALFORMED', 'Token contains invalid base64url characters.', 401)
  }
  return Buffer.from(segment, 'base64url')
}

function computeHmac(signingInput: string, keyBuf: Buffer): Buffer {
  return crypto.createHmac('sha256', keyBuf).update(signingInput, 'utf8').digest()
}

export interface ReplayCacheOptions {
  /** Maximum entries retained simultaneously (FIFO eviction after TTL sweep). Default: 50_000. */
  maxEntries?: number
  /** Upper bound on per-entry retention TTL in milliseconds. Default: 3_610_000 (1h + 10s skew). */
  maxTtlMs?: number
  /** Minimum interval between automatic opportunistic TTL sweeps on `consume()`. Default: 60_000. */
  pruneIntervalMs?: number
}

/**
 * Bounded in-memory replay cache keyed by token `jti` with strict per-entry TTL cap,
 * opportunistic expired-entry pruning, and FIFO max-entries eviction to prevent unbounded
 * memory growth under token replay floods.
 */
export class ReplayCache {
  private readonly seen = new Map<string, number>()
  readonly maxEntries: number
  readonly maxTtlMs: number
  private readonly pruneIntervalMs: number
  private lastPruneMs: number | null = null
  private _evictedCount = 0

  constructor(optionsOrMaxEntries: number | ReplayCacheOptions = DEFAULT_REPLAY_CACHE_MAX_ENTRIES) {
    const opts: ReplayCacheOptions =
      typeof optionsOrMaxEntries === 'number'
        ? { maxEntries: optionsOrMaxEntries }
        : optionsOrMaxEntries
    const rawMaxEntries = opts.maxEntries ?? DEFAULT_REPLAY_CACHE_MAX_ENTRIES
    const rawMaxTtlMs = opts.maxTtlMs ?? DEFAULT_REPLAY_CACHE_MAX_TTL_MS
    const rawPruneIntervalMs = opts.pruneIntervalMs ?? DEFAULT_REPLAY_CACHE_PRUNE_INTERVAL_MS

    this.maxEntries =
      Number.isFinite(rawMaxEntries) && rawMaxEntries >= 1
        ? Math.floor(rawMaxEntries)
        : DEFAULT_REPLAY_CACHE_MAX_ENTRIES
    this.maxTtlMs =
      Number.isFinite(rawMaxTtlMs) && rawMaxTtlMs >= 1
        ? Math.floor(rawMaxTtlMs)
        : DEFAULT_REPLAY_CACHE_MAX_TTL_MS
    this.pruneIntervalMs =
      Number.isFinite(rawPruneIntervalMs) && rawPruneIntervalMs >= 0
        ? Math.floor(rawPruneIntervalMs)
        : DEFAULT_REPLAY_CACHE_PRUNE_INTERVAL_MS
  }

  prune(nowMs = Date.now()): number {
    let removed = 0
    for (const [jti, expMs] of this.seen) {
      if (expMs <= nowMs) {
        this.seen.delete(jti)
        removed += 1
      }
    }
    this.lastPruneMs = nowMs
    return removed
  }

  has(jti: string, nowMs = Date.now()): boolean {
    const expMs = this.seen.get(jti)
    if (expMs === undefined) return false
    if (expMs <= nowMs) {
      this.seen.delete(jti)
      return false
    }
    return true
  }

  /**
   * Atomically records `jti` if not yet seen. Returns `false` if this `jti` was already used.
   * Always checks existing unexpired entries BEFORE evicting so replay floods cannot evict
   * an active `jti` to bypass single-use protection.
   */
  consume(jti: string, expiresAtMs: number, nowMs = Date.now()): boolean {
    const existing = this.seen.get(jti)
    if (existing !== undefined) {
      if (existing > nowMs) {
        return false
      }
      this.seen.delete(jti)
    }

    // Clamp retention TTL to configured upper bound to prevent immortal entries.
    const rawExpMs = Number.isFinite(expiresAtMs) ? expiresAtMs : nowMs + this.maxTtlMs
    const boundedExpMs = Math.min(rawExpMs, nowMs + this.maxTtlMs)
    if (boundedExpMs <= nowMs) {
      return true
    }

    // Opportunistic periodic TTL sweep prevents stale entries from accumulating below maxEntries.
    if (
      this.seen.size > 0 &&
      (this.lastPruneMs === null || nowMs - this.lastPruneMs >= this.pruneIntervalMs)
    ) {
      this.prune(nowMs)
    }

    if (this.seen.size >= this.maxEntries) {
      this.prune(nowMs)
      while (this.seen.size >= this.maxEntries) {
        const oldestKey = this.seen.keys().next().value
        if (oldestKey === undefined) break
        this.seen.delete(oldestKey)
        this._evictedCount += 1
      }
    }

    this.seen.set(jti, boundedExpMs)
    return true
  }

  get size(): number {
    return this.seen.size
  }

  get evictedCount(): number {
    return this._evictedCount
  }
}

/**
 * Mint a short-lived HMAC-SHA256 scoped execution token.
 */
export function signExecToken(
  input: SignExecTokenInput,
  secret: string | undefined,
  options?: SignExecTokenOptions,
): string {
  const keyBuf = assertValidSecret(secret)
  const nowSec = Math.floor((options?.nowMs ?? Date.now()) / 1000)
  const maxTtlSec = options?.maxTtlSec ?? DEFAULT_MAX_TOKEN_TTL_SEC

  const projectId = String(input.projectId ?? '').trim()
  if (!PROJECT_ID_RE.test(projectId)) {
    throw new SandboxError('TOKEN_INVALID_PROJECT_ID', `Invalid projectId: ${JSON.stringify(input.projectId)}`, 400)
  }

  const workspaceRoot = String(input.workspaceRoot ?? '').trim()
  if (!workspaceRoot || workspaceRoot.includes('\0')) {
    throw new SandboxError('TOKEN_INVALID_WORKSPACE', 'workspaceRoot must be a non-empty path without null bytes.', 400)
  }

  const networkMode: NetworkMode = input.networkMode ?? 'none'
  if (networkMode !== 'none' && networkMode !== 'egress_allowlist') {
    throw new SandboxError('TOKEN_INVALID_NETWORK_MODE', `Unsupported networkMode: ${String(networkMode)}`, 400)
  }

  const iat = input.iat ?? nowSec
  const ttlSec = input.ttlSec ?? DEFAULT_TOKEN_TTL_SEC
  const exp = input.exp ?? iat + ttlSec
  if (!Number.isFinite(iat) || !Number.isFinite(exp) || exp <= iat) {
    throw new SandboxError('TOKEN_INVALID_EXPIRY', 'Token exp must be strictly greater than iat.', 400)
  }
  if (exp - iat > maxTtlSec) {
    throw new SandboxError(
      'TOKEN_TTL_EXCEEDED',
      `Token lifetime (${exp - iat}s) exceeds maximum allowed (${maxTtlSec}s).`,
      400,
    )
  }

  const jti = (input.jti ?? crypto.randomUUID()).trim()
  if (!jti || jti.length > 128) {
    throw new SandboxError('TOKEN_INVALID_JTI', 'Token jti must be 1..128 characters.', 400)
  }

  const claims: ExecTokenClaims = {
    projectId,
    workspaceRoot,
    networkMode,
    exp,
    iat,
    jti,
    singleUse: input.singleUse ?? true,
    ...(input.allowedCommands !== undefined ? { allowedCommands: [...input.allowedCommands] } : {}),
    ...(input.workerId !== undefined ? { workerId: input.workerId } : {}),
    ...(input.leaseEpoch !== undefined ? { leaseEpoch: input.leaseEpoch } : {}),
    ...(input.sandboxId !== undefined ? { sandboxId: input.sandboxId } : {}),
  }

  const headerB64 = base64UrlEncode(JSON.stringify({ alg: TOKEN_ALG, typ: TOKEN_TYP }))
  const payloadB64 = base64UrlEncode(JSON.stringify(claims))
  const signingInput = `${headerB64}.${payloadB64}`
  const sigB64 = base64UrlEncode(computeHmac(signingInput, keyBuf))
  return `${signingInput}.${sigB64}`
}

/**
 * Validate a command string against a token's `allowedCommands` policy.
 * When `allowedCommands` is specified, shell chaining/substitution metacharacters are rejected
 * to prevent allowlist bypasses (e.g. `python3 -V; cat /etc/passwd`).
 */
export function assertCommandAllowed(command: string, allowedCommands: readonly string[]): void {
  const trimmed = command.trim()
  if (!trimmed) {
    throw new SandboxError('EMPTY_COMMAND', 'Command must not be empty.', 400)
  }
  if (allowedCommands.length === 0) {
    throw new SandboxError('TOKEN_COMMAND_NOT_ALLOWED', 'Token does not allow any commands.', 403)
  }
  if (SHELL_CHAIN_METACHAR_RE.test(trimmed)) {
    throw new SandboxError(
      'TOKEN_COMMAND_NOT_ALLOWED',
      'Shell chaining or substitution metacharacters are forbidden when allowedCommands is restricted.',
      403,
    )
  }

  const firstToken = trimmed.split(/\s+/)[0] ?? ''
  const matched = allowedCommands.some((rawRule) => {
    const rule = rawRule.trim()
    if (!rule) return false
    // Exact command prefix (with whitespace boundary) or exact executable match
    if (rule.includes(' ')) {
      return trimmed === rule || trimmed.startsWith(`${rule} `)
    }
    return firstToken === rule
  })

  if (!matched) {
    throw new SandboxError(
      'TOKEN_COMMAND_NOT_ALLOWED',
      `Command "${firstToken}" is not permitted by token allowedCommands scope.`,
      403,
    )
  }
}

/**
 * Verify a scoped execution token. Always fails closed on missing/weak secret,
 * invalid signature, expiry, replay, or scope mismatch.
 */
export function verifyExecToken(
  rawToken: string | undefined,
  secret: string | undefined,
  options?: VerifyExecTokenOptions,
): ExecTokenClaims {
  const keyBuf = assertValidSecret(secret)

  if (typeof rawToken !== 'string' || rawToken.trim().length === 0) {
    throw new SandboxError('TOKEN_MISSING', 'Missing execution bearer token.', 401)
  }
  const token = rawToken.trim()
  if (token.length > MAX_TOKEN_LENGTH) {
    throw new SandboxError('TOKEN_TOO_LARGE', 'Execution token exceeds maximum permitted length.', 401)
  }

  const parts = token.split('.')
  if (parts.length !== 3) {
    throw new SandboxError('TOKEN_MALFORMED', 'Execution token must have three dot-separated segments.', 401)
  }
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string]

  const providedSig = base64UrlDecode(sigB64)
  const expectedSig = computeHmac(`${headerB64}.${payloadB64}`, keyBuf)
  if (
    providedSig.byteLength !== expectedSig.byteLength ||
    !crypto.timingSafeEqual(providedSig, expectedSig)
  ) {
    throw new SandboxError('TOKEN_SIGNATURE_INVALID', 'Execution token signature verification failed.', 401)
  }

  let header: Record<string, unknown>
  let payload: Record<string, unknown>
  try {
    header = JSON.parse(base64UrlDecode(headerB64).toString('utf8')) as Record<string, unknown>
    payload = JSON.parse(base64UrlDecode(payloadB64).toString('utf8')) as Record<string, unknown>
  } catch {
    throw new SandboxError('TOKEN_MALFORMED', 'Execution token JSON could not be parsed.', 401)
  }

  if (header?.alg !== TOKEN_ALG || header?.typ !== TOKEN_TYP) {
    throw new SandboxError('TOKEN_HEADER_INVALID', 'Unsupported execution token header.', 401)
  }

  const projectId = payload.projectId
  const workspaceRoot = payload.workspaceRoot
  const exp = payload.exp
  const iat = payload.iat
  const jti = payload.jti
  const networkMode = (payload.networkMode ?? 'none') as NetworkMode
  const allowedCommands = payload.allowedCommands
  const singleUse = payload.singleUse === undefined ? true : Boolean(payload.singleUse)

  if (typeof projectId !== 'string' || !PROJECT_ID_RE.test(projectId)) {
    throw new SandboxError('TOKEN_CLAIMS_INVALID', 'Invalid token projectId claim.', 401)
  }
  if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim() || workspaceRoot.includes('\0')) {
    throw new SandboxError('TOKEN_CLAIMS_INVALID', 'Invalid token workspaceRoot claim.', 401)
  }
  if (typeof exp !== 'number' || !Number.isFinite(exp) || typeof iat !== 'number' || !Number.isFinite(iat)) {
    throw new SandboxError('TOKEN_CLAIMS_INVALID', 'Invalid token exp/iat claims.', 401)
  }
  if (typeof jti !== 'string' || !jti.trim() || jti.length > 128) {
    throw new SandboxError('TOKEN_CLAIMS_INVALID', 'Invalid token jti claim.', 401)
  }
  if (networkMode !== 'none' && networkMode !== 'egress_allowlist') {
    throw new SandboxError('TOKEN_CLAIMS_INVALID', 'Invalid token networkMode claim.', 401)
  }
  if (
    allowedCommands !== undefined &&
    (!Array.isArray(allowedCommands) || !allowedCommands.every((item) => typeof item === 'string'))
  ) {
    throw new SandboxError('TOKEN_CLAIMS_INVALID', 'Invalid token allowedCommands claim.', 401)
  }

  const nowMs = options?.nowMs ?? Date.now()
  const nowSec = Math.floor(nowMs / 1000)
  const clockSkewSec = options?.clockSkewSec ?? DEFAULT_CLOCK_SKEW_SEC
  const maxTtlSec = options?.maxTtlSec ?? DEFAULT_MAX_TOKEN_TTL_SEC

  if (exp <= iat || exp - iat > maxTtlSec) {
    throw new SandboxError('TOKEN_TTL_EXCEEDED', 'Token lifetime is invalid or exceeds configured maximum.', 401)
  }
  if (nowSec >= exp) {
    throw new SandboxError('TOKEN_EXPIRED', 'Execution token has expired.', 401)
  }
  if (iat > nowSec + clockSkewSec) {
    throw new SandboxError('TOKEN_NOT_YET_VALID', 'Execution token iat is in the future.', 401)
  }

  // Scope checks (before consuming jti on clearly misrouted requests? No — check project/network/command
  // before replay consume only for read-only validation, or consume to prevent probing. Checking scope first
  // avoids a buggy client burning a token, while invalid signature/expired already rejected above.)
  if (options?.expectedProjectId !== undefined && options.expectedProjectId !== projectId) {
    throw new SandboxError(
      'TOKEN_PROJECT_MISMATCH',
      `Token is scoped to project "${projectId}", not "${options.expectedProjectId}".`,
      403,
    )
  }

  if (options?.requestedNetworkMode === 'egress_allowlist' && networkMode === 'none') {
    throw new SandboxError(
      'TOKEN_NETWORK_ESCALATION',
      'Requested egress_allowlist network mode exceeds token networkMode="none".',
      403,
    )
  }

  const requireAllowlist = options?.requireAllowlist ?? isRequireAllowlistEnabled()
  if (requireAllowlist) {
    if (
      allowedCommands === undefined ||
      allowedCommands.length === 0 ||
      allowedCommands.every((rule) => !rule.trim())
    ) {
      throw new SandboxError(
        'TOKEN_ALLOWLIST_REQUIRED',
        'Execution token must specify a non-empty allowedCommands allowlist (fail closed).',
        403,
      )
    }
  }

  if (options?.command !== undefined && allowedCommands !== undefined) {
    assertCommandAllowed(options.command, allowedCommands)
  }

  // Replay protection
  const shouldConsume = (options?.consume ?? true) && singleUse
  if (shouldConsume && options?.replayCache) {
    const replayExpMs = (exp + clockSkewSec) * 1000
    if (!options.replayCache.consume(jti, replayExpMs, nowMs)) {
      throw new SandboxError('TOKEN_REPLAYED', 'Execution token jti has already been consumed.', 401)
    }
  }

  return {
    projectId,
    workspaceRoot,
    networkMode,
    exp,
    iat,
    jti,
    singleUse,
    ...(allowedCommands !== undefined ? { allowedCommands: allowedCommands as string[] } : {}),
    ...(typeof payload.workerId === 'string' ? { workerId: payload.workerId } : {}),
    ...(typeof payload.leaseEpoch === 'number' ? { leaseEpoch: payload.leaseEpoch } : {}),
    ...(typeof payload.sandboxId === 'string' ? { sandboxId: payload.sandboxId } : {}),
  }
}

export interface ScopedTokenVerifierOptions {
  secret: string | undefined
  clockSkewSec?: number
  maxTtlSec?: number
  replayCache?: ReplayCache
  /** Fail closed when token omits or empties `allowedCommands`. Defaults to `SANDBOXD_REQUIRE_ALLOWLIST`. */
  requireAllowlist?: boolean
  now?: () => number
}

/**
 * Stateful fail-closed verifier bound to a secret and replay cache.
 */
export class ScopedTokenVerifier {
  private readonly secret: string
  readonly replayCache: ReplayCache
  private readonly clockSkewSec: number
  private readonly maxTtlSec: number
  private readonly requireAllowlist?: boolean
  private readonly now: () => number

  constructor(options: ScopedTokenVerifierOptions) {
    assertValidSecret(options.secret)
    this.secret = options.secret!
    this.replayCache = options.replayCache ?? new ReplayCache()
    this.clockSkewSec = options.clockSkewSec ?? DEFAULT_CLOCK_SKEW_SEC
    this.maxTtlSec = options.maxTtlSec ?? DEFAULT_MAX_TOKEN_TTL_SEC
    this.requireAllowlist = options.requireAllowlist
    this.now = options.now ?? (() => Date.now())
  }

  verify(
    token: string | undefined,
    overrides?: Omit<VerifyExecTokenOptions, 'replayCache' | 'clockSkewSec' | 'maxTtlSec'>,
  ): ExecTokenClaims {
    return verifyExecToken(token, this.secret, {
      nowMs: overrides?.nowMs ?? this.now(),
      clockSkewSec: this.clockSkewSec,
      maxTtlSec: this.maxTtlSec,
      replayCache: this.replayCache,
      consume: overrides?.consume,
      expectedProjectId: overrides?.expectedProjectId,
      command: overrides?.command,
      requireAllowlist: overrides?.requireAllowlist ?? this.requireAllowlist,
      requestedNetworkMode: overrides?.requestedNetworkMode,
    })
  }
}
