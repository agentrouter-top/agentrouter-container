// Cryptographic token/passcode helpers & brute-force rate limiter for Read-Only Share Links.
import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { HttpError } from '../../errors.ts'

export interface ShareAccessPayload {
  v: 1
  shareId: string
  tokenHash: string
  exp: number
}

const PASSCODE_SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 } as const
const UNLOCK_RATE_WINDOW_MS = 60_000
const UNLOCK_MAX_FAILURES_PER_WINDOW = 8
const UNLOCK_RATE_MAX_KEYS = 5_000
const unlockFailureTimestamps = new Map<string, number[]>()

export function generateRawShareToken(): string {
  return randomBytes(32).toString('base64url')
}

export function hashShareToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex')
}

export function hashSharePasscode(passcode: string): string {
  const salt = randomBytes(16).toString('hex')
  const derived = scryptSync(passcode, salt, 64, PASSCODE_SCRYPT_OPTIONS).toString('hex')
  return `scrypt_v1:${salt}:${derived}`
}

export function verifySharePasscode(candidate: string, storedHash: string): boolean {
  const parts = storedHash.split(':')
  if (parts.length !== 3 || parts[0] !== 'scrypt_v1') return false
  const salt = parts[1]!
  const expectedHex = parts[2]!
  if (!salt || !/^[0-9a-f]{128}$/i.test(expectedHex)) return false
  const expected = Buffer.from(expectedHex, 'hex')
  const derived = scryptSync(candidate, salt, 64, PASSCODE_SCRYPT_OPTIONS)
  return derived.length === expected.length && timingSafeEqual(derived, expected)
}

function shareAccessSigningKey(secret: string): string {
  return `${secret}:xuzhang-share-access-v1`
}

export function shareAccessCookieName(shareId: string): string {
  const safeId = shareId.replace(/[^a-zA-Z0-9_-]/g, '')
  return `ar_share_${safeId}`
}

export function signShareAccessToken(
  payload: ShareAccessPayload,
  sessionSecret: string,
): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sig = createHmac('sha256', shareAccessSigningKey(sessionSecret))
    .update(encoded)
    .digest('base64url')
  return `${encoded}.${sig}`
}

export function verifyShareAccessToken(
  rawToken: string | null | undefined,
  expectedShareId: string,
  expectedTokenHash: string,
  sessionSecret: string,
): boolean {
  if (!rawToken) return false
  const dot = rawToken.indexOf('.')
  if (dot <= 0) return false
  const encoded = rawToken.slice(0, dot)
  const providedSig = rawToken.slice(dot + 1)
  if (!providedSig) return false

  const expectedSig = createHmac('sha256', shareAccessSigningKey(sessionSecret))
    .update(encoded)
    .digest('base64url')

  const a = createHash('sha256').update(providedSig).digest()
  const b = createHash('sha256').update(expectedSig).digest()
  if (!timingSafeEqual(a, b)) return false

  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8'),
    ) as Partial<ShareAccessPayload>
    if (parsed.v !== 1) return false
    if (parsed.shareId !== expectedShareId) return false
    if (parsed.tokenHash !== expectedTokenHash) return false
    if (typeof parsed.exp !== 'number' || parsed.exp < Math.floor(Date.now() / 1000)) return false
    return true
  } catch {
    return false
  }
}

export function buildUnlockRateKey(clientIp: string, tokenHash: string): string {
  return `${clientIp}:${tokenHash.slice(0, 16)}`
}

export function assertUnlockRateLimitAllowed(rateKey: string, nowMs = Date.now()): void {
  const cutoff = nowMs - UNLOCK_RATE_WINDOW_MS
  const existing = unlockFailureTimestamps.get(rateKey)
  if (!existing) return
  const recent = existing.filter((ts) => ts > cutoff)
  if (recent.length === 0) {
    unlockFailureTimestamps.delete(rateKey)
    return
  }
  unlockFailureTimestamps.set(rateKey, recent)
  if (recent.length >= UNLOCK_MAX_FAILURES_PER_WINDOW) {
    const oldest = recent[0]!
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((oldest + UNLOCK_RATE_WINDOW_MS - nowMs) / 1000),
    )
    throw new HttpError(429, 'rate_limited', '访问密码尝试次数过多，请稍后再试', {
      retryAfterSeconds,
    })
  }
}

export function recordUnlockFailure(rateKey: string, nowMs = Date.now()): void {
  const cutoff = nowMs - UNLOCK_RATE_WINDOW_MS
  const existing = unlockFailureTimestamps.get(rateKey)
  const recent = existing ? existing.filter((ts) => ts > cutoff) : []
  if (!existing && unlockFailureTimestamps.size >= UNLOCK_RATE_MAX_KEYS) {
    for (const [k, list] of unlockFailureTimestamps) {
      if (list.every((ts) => ts <= cutoff)) {
        unlockFailureTimestamps.delete(k)
      }
      if (unlockFailureTimestamps.size < UNLOCK_RATE_MAX_KEYS) break
    }
    if (unlockFailureTimestamps.size >= UNLOCK_RATE_MAX_KEYS) {
      const oldestKey = unlockFailureTimestamps.keys().next().value
      if (oldestKey !== undefined) unlockFailureTimestamps.delete(oldestKey)
    }
  }
  recent.push(nowMs)
  unlockFailureTimestamps.set(rateKey, recent)
}

export function clearUnlockFailures(rateKey: string): void {
  unlockFailureTimestamps.delete(rateKey)
}
