import { describe, expect, it } from 'vitest'
import {
  ReplayCache,
  ScopedTokenVerifier,
  assertCommandAllowed,
  isRequireAllowlistEnabled,
  signExecToken,
  verifyExecToken,
} from '../src/auth.ts'
import { SandboxError } from '../src/types.ts'

const SECRET = 'sandboxd-test-hmac-secret-key-0123456789'

function expectSandboxError(fn: () => unknown, expectedCode: string, expectedStatus?: number): void {
  try {
    fn()
    expect.fail(`Expected SandboxError(${expectedCode}) to be thrown`)
  } catch (err) {
    expect(err).toBeInstanceOf(SandboxError)
    const sbErr = err as SandboxError
    expect(sbErr.code).toBe(expectedCode)
    if (expectedStatus !== undefined) {
      expect(sbErr.statusCode).toBe(expectedStatus)
    }
  }
}

describe('Scoped Exec Token Auth (HMAC-SHA256)', () => {
  it('signs and verifies a valid scoped execution token', () => {
    const nowMs = 1_750_000_000_000
    const token = signExecToken(
      {
        projectId: 'prj_alpha',
        workspaceRoot: 'prj_alpha',
        allowedCommands: ['node', 'python3'],
        networkMode: 'none',
        ttlSec: 120,
        workerId: 'pc-1',
        leaseEpoch: 7,
      },
      SECRET,
      { nowMs },
    )

    const claims = verifyExecToken(token, SECRET, {
      nowMs: nowMs + 10_000,
      expectedProjectId: 'prj_alpha',
      command: 'node -v',
      requestedNetworkMode: 'none',
    })

    expect(claims.projectId).toBe('prj_alpha')
    expect(claims.workspaceRoot).toBe('prj_alpha')
    expect(claims.networkMode).toBe('none')
    expect(claims.allowedCommands).toEqual(['node', 'python3'])
    expect(claims.workerId).toBe('pc-1')
    expect(claims.leaseEpoch).toBe(7)
    expect(claims.singleUse).toBe(true)
    expect(claims.jti).toBeTruthy()
  })

  it('fails closed when signing or verification secret is missing or weak', () => {
    expectSandboxError(
      () => signExecToken({ projectId: 'prj_1', workspaceRoot: 'prj_1' }, undefined),
      'TOKEN_SECRET_MISSING',
      500,
    )
    expectSandboxError(
      () => signExecToken({ projectId: 'prj_1', workspaceRoot: 'prj_1' }, '   '),
      'TOKEN_SECRET_MISSING',
      500,
    )
    expectSandboxError(
      () => signExecToken({ projectId: 'prj_1', workspaceRoot: 'prj_1' }, 'too-short'),
      'TOKEN_SECRET_WEAK',
      500,
    )
    expectSandboxError(
      () => verifyExecToken('a.b.c', ''),
      'TOKEN_SECRET_MISSING',
      500,
    )
    expectSandboxError(
      () => new ScopedTokenVerifier({ secret: 'short' }),
      'TOKEN_SECRET_WEAK',
      500,
    )
  })

  it('rejects expired, future, and excessive-TTL tokens', () => {
    const nowMs = 1_750_000_000_000
    const token = signExecToken(
      { projectId: 'prj_exp', workspaceRoot: 'prj_exp', ttlSec: 60 },
      SECRET,
      { nowMs },
    )

    // Expired at exact exp second
    expectSandboxError(
      () => verifyExecToken(token, SECRET, { nowMs: nowMs + 60_000 }),
      'TOKEN_EXPIRED',
      401,
    )

    // Future iat beyond clock skew
    expectSandboxError(
      () => verifyExecToken(token, SECRET, { nowMs: nowMs - 30_000, clockSkewSec: 10 }),
      'TOKEN_NOT_YET_VALID',
      401,
    )

    // Excessive TTL at sign time
    expectSandboxError(
      () => signExecToken({ projectId: 'prj_exp', workspaceRoot: 'prj_exp', ttlSec: 99999 }, SECRET, { nowMs }),
      'TOKEN_TTL_EXCEEDED',
      400,
    )
  })

  it('rejects tampered payload, tampered header, wrong secret, and malformed tokens', () => {
    const nowMs = 1_750_000_000_000
    const token = signExecToken(
      { projectId: 'prj_a', workspaceRoot: 'prj_a', ttlSec: 120 },
      SECRET,
      { nowMs },
    )
    const [headerB64, payloadB64, sigB64] = token.split('.') as [string, string, string]

    // Tamper payload (swap projectId to prj_b)
    const tamperedPayload = Buffer.from(
      JSON.stringify({
        projectId: 'prj_b',
        workspaceRoot: 'prj_b',
        networkMode: 'none',
        iat: Math.floor(nowMs / 1000),
        exp: Math.floor(nowMs / 1000) + 120,
        jti: 'tampered',
      }),
    ).toString('base64url')
    expectSandboxError(
      () => verifyExecToken(`${headerB64}.${tamperedPayload}.${sigB64}`, SECRET, { nowMs }),
      'TOKEN_SIGNATURE_INVALID',
      401,
    )

    // Tamper header (alg: none)
    const noneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'AR-SBX' })).toString('base64url')
    expectSandboxError(
      () => verifyExecToken(`${noneHeader}.${payloadB64}.${sigB64}`, SECRET, { nowMs }),
      'TOKEN_SIGNATURE_INVALID',
      401,
    )

    // Wrong verification secret
    expectSandboxError(
      () => verifyExecToken(token, 'completely-different-secret-key-9876543210', { nowMs }),
      'TOKEN_SIGNATURE_INVALID',
      401,
    )

    // Malformed token
    expectSandboxError(() => verifyExecToken('not-a-token', SECRET, { nowMs }), 'TOKEN_MALFORMED', 401)
    expectSandboxError(() => verifyExecToken('', SECRET, { nowMs }), 'TOKEN_MISSING', 401)
  })

  it('enforces single-use jti replay protection and prunes expired replay records', () => {
    let clockMs = 1_750_000_000_000
    const replayCache = new ReplayCache()
    const verifier = new ScopedTokenVerifier({
      secret: SECRET,
      replayCache,
      clockSkewSec: 5,
      now: () => clockMs,
    })

    const token = signExecToken(
      { projectId: 'prj_replay', workspaceRoot: 'prj_replay', ttlSec: 60, jti: 'jti-once-1' },
      SECRET,
      { nowMs: clockMs },
    )

    // First use succeeds
    const claims = verifier.verify(token, { expectedProjectId: 'prj_replay' })
    expect(claims.jti).toBe('jti-once-1')
    expect(replayCache.has('jti-once-1', clockMs)).toBe(true)

    // Second use is rejected as replay
    expectSandboxError(
      () => verifier.verify(token, { expectedProjectId: 'prj_replay' }),
      'TOKEN_REPLAYED',
      401,
    )

    // After expiration + skew, replay cache entry prunes cleanly
    clockMs += 70_000
    replayCache.prune(clockMs)
    expect(replayCache.size).toBe(0)
  })

  it('enforces cross-project, network escalation, and allowedCommands scopes', () => {
    const nowMs = 1_750_000_000_000
    const token = signExecToken(
      {
        projectId: 'prj_owner',
        workspaceRoot: 'prj_owner',
        networkMode: 'none',
        allowedCommands: ['python3', 'node -v'],
        ttlSec: 120,
      },
      SECRET,
      { nowMs },
    )

    // Cross-project scope rejection
    expectSandboxError(
      () => verifyExecToken(token, SECRET, { nowMs, expectedProjectId: 'prj_other' }),
      'TOKEN_PROJECT_MISMATCH',
      403,
    )

    // Network escalation rejection
    expectSandboxError(
      () =>
        verifyExecToken(token, SECRET, {
          nowMs,
          expectedProjectId: 'prj_owner',
          requestedNetworkMode: 'egress_allowlist',
        }),
      'TOKEN_NETWORK_ESCALATION',
      403,
    )

    // Disallowed binary
    expectSandboxError(
      () =>
        verifyExecToken(token, SECRET, {
          nowMs,
          expectedProjectId: 'prj_owner',
          command: 'curl https://example.com',
        }),
      'TOKEN_COMMAND_NOT_ALLOWED',
      403,
    )

    // Shell-chaining bypass attempt against allowlisted command
    expectSandboxError(
      () => assertCommandAllowed('python3 -V; cat /etc/passwd', ['python3']),
      'TOKEN_COMMAND_NOT_ALLOWED',
      403,
    )
    expectSandboxError(
      () => assertCommandAllowed('python3 -V && id', ['python3']),
      'TOKEN_COMMAND_NOT_ALLOWED',
      403,
    )
    expectSandboxError(
      () => assertCommandAllowed('python3 $(whoami)', ['python3']),
      'TOKEN_COMMAND_NOT_ALLOWED',
      403,
    )

    // Empty allowlist denies all commands (fail closed)
    expectSandboxError(() => assertCommandAllowed('echo hi', []), 'TOKEN_COMMAND_NOT_ALLOWED', 403)

    // Valid allowlisted commands succeed
    expect(() => assertCommandAllowed('python3 script.py --flag', ['python3'])).not.toThrow()
    expect(() => assertCommandAllowed('node -v', ['node -v'])).not.toThrow()
  })

  it('fails closed when SANDBOXD_REQUIRE_ALLOWLIST=1 or requireAllowlist=true is enabled', () => {
    const nowMs = 1_750_000_000_000
    const noAllowlistToken = signExecToken(
      { projectId: 'prj_strict', workspaceRoot: 'prj_strict', ttlSec: 120 },
      SECRET,
      { nowMs },
    )
    const emptyAllowlistToken = signExecToken(
      { projectId: 'prj_strict', workspaceRoot: 'prj_strict', allowedCommands: [], ttlSec: 120 },
      SECRET,
      { nowMs },
    )
    const blankAllowlistToken = signExecToken(
      { projectId: 'prj_strict', workspaceRoot: 'prj_strict', allowedCommands: ['  ', ''], ttlSec: 120 },
      SECRET,
      { nowMs },
    )
    const validAllowlistToken = signExecToken(
      { projectId: 'prj_strict', workspaceRoot: 'prj_strict', allowedCommands: ['node'], ttlSec: 120 },
      SECRET,
      { nowMs },
    )

    // Explicit requireAllowlist option fails closed for missing, empty, or blank allowlists
    expectSandboxError(
      () => verifyExecToken(noAllowlistToken, SECRET, { nowMs, command: 'node -v', requireAllowlist: true }),
      'TOKEN_ALLOWLIST_REQUIRED',
      403,
    )
    expectSandboxError(
      () => verifyExecToken(emptyAllowlistToken, SECRET, { nowMs, command: 'node -v', requireAllowlist: true }),
      'TOKEN_ALLOWLIST_REQUIRED',
      403,
    )
    expectSandboxError(
      () => verifyExecToken(blankAllowlistToken, SECRET, { nowMs, command: 'node -v', requireAllowlist: true }),
      'TOKEN_ALLOWLIST_REQUIRED',
      403,
    )

    // Valid allowlist succeeds for allowlisted command and rejects non-allowlisted command
    const okClaims = verifyExecToken(validAllowlistToken, SECRET, {
      nowMs,
      command: 'node -v',
      requireAllowlist: true,
    })
    expect(okClaims.allowedCommands).toEqual(['node'])
    expectSandboxError(
      () => verifyExecToken(validAllowlistToken, SECRET, { nowMs, command: 'rm -rf /', requireAllowlist: true }),
      'TOKEN_COMMAND_NOT_ALLOWED',
      403,
    )

    // SANDBOXD_REQUIRE_ALLOWLIST=1 env var activates fail-closed enforcement by default
    const savedEnv = process.env.SANDBOXD_REQUIRE_ALLOWLIST
    process.env.SANDBOXD_REQUIRE_ALLOWLIST = '1'
    try {
      expect(isRequireAllowlistEnabled()).toBe(true)
      expectSandboxError(
        () => verifyExecToken(noAllowlistToken, SECRET, { nowMs, command: 'node -v' }),
        'TOKEN_ALLOWLIST_REQUIRED',
        403,
      )
      const verifier = new ScopedTokenVerifier({ secret: SECRET, now: () => nowMs })
      expectSandboxError(
        () => verifier.verify(noAllowlistToken, { command: 'node -v' }),
        'TOKEN_ALLOWLIST_REQUIRED',
        403,
      )
      // Explicit override (used by cancel endpoint) remains possible
      expect(verifier.verify(noAllowlistToken, { consume: false, requireAllowlist: false }).projectId).toBe(
        'prj_strict',
      )
    } finally {
      if (savedEnv === undefined) delete process.env.SANDBOXD_REQUIRE_ALLOWLIST
      else process.env.SANDBOXD_REQUIRE_ALLOWLIST = savedEnv
    }
  })

  it('enforces bounded maxEntries FIFO eviction, check-before-evict, and bounded TTL on ReplayCache', () => {
    const t0 = 1_750_000_000_000
    const cache = new ReplayCache({
      maxEntries: 3,
      maxTtlMs: 10_000,
      pruneIntervalMs: 5_000,
    })

    // Fill cache to capacity (3 entries) with far-future requested expiry (should be clamped to t0 + 10_000)
    expect(cache.consume('jti-1', t0 + 999_999, t0)).toBe(true)
    expect(cache.consume('jti-2', t0 + 999_999, t0 + 100)).toBe(true)
    expect(cache.consume('jti-3', t0 + 999_999, t0 + 200)).toBe(true)
    expect(cache.size).toBe(3)
    expect(cache.evictedCount).toBe(0)

    // CRITICAL: Replaying the oldest unexpired entry (`jti-1`) when cache is full MUST still
    // be rejected (check-before-evict prevents self-eviction replay bypass) and MUST NOT evict anything.
    expect(cache.consume('jti-1', t0 + 999_999, t0 + 300)).toBe(false)
    expect(cache.size).toBe(3)
    expect(cache.evictedCount).toBe(0)
    expect(cache.has('jti-1', t0 + 300)).toBe(true)

    // New unique jti under flood evicts oldest entry (`jti-1`) while keeping size strictly <= maxEntries
    expect(cache.consume('jti-4', t0 + 999_999, t0 + 400)).toBe(true)
    expect(cache.size).toBe(3)
    expect(cache.evictedCount).toBe(1)
    expect(cache.has('jti-1', t0 + 400)).toBe(false)
    expect(cache.has('jti-2', t0 + 400)).toBe(true)
    expect(cache.has('jti-3', t0 + 400)).toBe(true)
    expect(cache.has('jti-4', t0 + 400)).toBe(true)

    // Bounded TTL clamping: even though caller passed t0 + 999_999, entries expire after maxTtlMs (10_000ms)
    expect(cache.has('jti-2', t0 + 10_099)).toBe(true)
    expect(cache.has('jti-2', t0 + 10_100)).toBe(false)

    // Opportunistic TTL sweep on consume() purges expired entries without counting them as FIFO evictions
    expect(cache.consume('jti-fresh', t0 + 30_000, t0 + 11_000)).toBe(true)
    expect(cache.size).toBe(1)
    expect(cache.evictedCount).toBe(1)
    expect(cache.has('jti-fresh', t0 + 11_000)).toBe(true)
  })
})
