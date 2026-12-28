import { describe, expect, it } from 'vitest'
import {
  ReplayCache,
  ScopedTokenVerifier,
  assertCommandAllowed,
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
})
