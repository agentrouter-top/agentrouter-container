// Password scrypt hashing, HMAC-signed session/transaction cookies, constant-time token comparison, and operator RBAC.
import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { promisify } from 'node:util'
import type { WorkspaceAccess } from '@agentrouter-top/container-protocol'
import type { AuthMode } from '../../config.ts'

const scryptAsync = promisify(scrypt)

export const SESSION_COOKIE_NAME = 'ar_session'
export const OIDC_TX_COOKIE_NAME = 'ar_oidc_tx'
export const SHARED_SIGNIN_HINT_COOKIE_NAME = '__Secure-agentrouter-signed-in'
export const DEFAULT_SESSION_TTL_SEC = 60 * 60 * 24 * 7 // 7 days
export const BRIDGE_PROJECT_LEASE_TOKEN_TYPE = 'bridge_project_lease' as const
export const BRIDGE_PROJECT_LEASE_HMAC_CONTEXT = 'ar:bridge_project_lease:v1' as const

export interface CustomerIdentity {
  subject: string
  name: string | null
  source: 'dev_header' | 'session_cookie' | 'session_bearer' | 'oidc_bearer'
}

export interface OperatorPrincipal {
  actor: string
  actorKind: 'operator_token' | 'operator_session'
  subject: string | null
  name: string | null
}

export interface SessionPayload {
  sub: string
  name: string | null
  sid?: string | null
  iat: number
  exp: number
}

export interface OidcTransactionPayload {
  state: string
  verifier: string
  redirectUri: string
  returnTo?: string
  exp: number
}

export interface BridgeProjectLeasePayload {
  typ: typeof BRIDGE_PROJECT_LEASE_TOKEN_TYPE
  sub: string
  ownerSubject: string
  leaseEpoch: number
  workerId?: string
  iat: number
  exp: number
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex')
  const derived = (await scryptAsync(password, salt, 64)) as Buffer
  return `${salt}:${derived.toString('hex')}`
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const colon = storedHash.indexOf(':')
  if (colon <= 0) return false
  const salt = storedHash.slice(0, colon)
  const expectedHex = storedHash.slice(colon + 1)
  if (!salt || !/^[0-9a-f]{128}$/i.test(expectedHex)) return false
  const expected = Buffer.from(expectedHex, 'hex')
  const derived = (await scryptAsync(password, salt, 64)) as Buffer
  return derived.length === expected.length && timingSafeEqual(derived, expected)
}

export function isAuthorizedOperator(
  identity: CustomerIdentity | null,
  isGuest: boolean,
  operatorSubjects: readonly string[] = [],
  _options?: {
    workspaceAccess?: WorkspaceAccess
    authMode?: AuthMode
  },
): boolean {
  if (!identity || isGuest || identity.subject.startsWith('gst_')) {
    return false
  }
  if (operatorSubjects.length === 0) {
    return false
  }
  return operatorSubjects.includes(identity.subject)
}

export function timingSafeTokenMatch(provided: string, expected: string): boolean {
  if (!provided || !expected) return false
  const a = createHash('sha256').update(provided).digest()
  const b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {}
  if (!cookieHeader) return result
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const key = part.slice(0, idx).trim()
    const val = part.slice(idx + 1).trim()
    if (key) {
      try {
        result[key] = decodeURIComponent(val)
      } catch {
        result[key] = val
      }
    }
  }
  return result
}

export function signToken(payload: object, secret: string): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sig = createHmac('sha256', secret).update(encoded).digest('base64url')
  return `${encoded}.${sig}`
}

export function verifyToken<T>(raw: string | undefined, secret: string): T | null {
  if (!raw) return null
  const dot = raw.indexOf('.')
  if (dot <= 0) return null
  const encoded = raw.slice(0, dot)
  const providedSig = raw.slice(dot + 1)
  if (!providedSig) return null

  const expectedSig = createHmac('sha256', secret).update(encoded).digest('base64url')
  if (!timingSafeTokenMatch(providedSig, expectedSig)) return null

  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as T & {
      exp?: number
    }
    if (typeof parsed.exp === 'number' && parsed.exp < Math.floor(Date.now() / 1000)) {
      return null
    }
    return parsed
  } catch {
    return null
  }
}

export function deriveBridgeLeaseHmacKey(sessionSecret: string): string {
  return createHmac('sha256', sessionSecret)
    .update(BRIDGE_PROJECT_LEASE_HMAC_CONTEXT)
    .digest('hex')
}

export function signBridgeProjectLeaseToken(
  input: {
    projectId: string
    ownerSubject: string
    leaseEpoch: number
    workerId?: string
    ttlSec: number
    nowSec?: number
  },
  sessionSecret: string,
): { token: string; expiresAt: string; exp: number } {
  const projectId = input.projectId.trim()
  const ownerSubject = input.ownerSubject.trim()
  const workerId = input.workerId?.trim() || undefined
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000)
  const ttlSec = Math.max(1, Math.floor(input.ttlSec))
  const exp = nowSec + ttlSec
  const payload: BridgeProjectLeasePayload = {
    typ: BRIDGE_PROJECT_LEASE_TOKEN_TYPE,
    sub: projectId,
    ownerSubject,
    leaseEpoch: Math.max(0, Math.floor(input.leaseEpoch)),
    ...(workerId ? { workerId } : {}),
    iat: nowSec,
    exp,
  }
  const token = signToken(payload, deriveBridgeLeaseHmacKey(sessionSecret))
  return {
    token,
    expiresAt: new Date(exp * 1000).toISOString(),
    exp,
  }
}

export function verifyBridgeProjectLeaseToken(
  raw: string | undefined,
  sessionSecret: string,
): BridgeProjectLeasePayload | null {
  const parsed = verifyToken<Partial<BridgeProjectLeasePayload>>(
    raw,
    deriveBridgeLeaseHmacKey(sessionSecret),
  )
  if (!parsed) return null
  if (parsed.typ !== BRIDGE_PROJECT_LEASE_TOKEN_TYPE) return null
  if (typeof parsed.sub !== 'string' || parsed.sub.trim().length === 0) return null
  if (typeof parsed.ownerSubject !== 'string' || parsed.ownerSubject.trim().length === 0) {
    return null
  }
  if (
    typeof parsed.leaseEpoch !== 'number' ||
    !Number.isInteger(parsed.leaseEpoch) ||
    parsed.leaseEpoch < 0
  ) {
    return null
  }
  if (typeof parsed.iat !== 'number' || !Number.isFinite(parsed.iat)) return null
  if (typeof parsed.exp !== 'number' || !Number.isFinite(parsed.exp)) return null
  if (parsed.exp <= Math.floor(Date.now() / 1000)) return null
  if (
    parsed.workerId !== undefined &&
    (typeof parsed.workerId !== 'string' || parsed.workerId.trim().length === 0)
  ) {
    return null
  }
  return {
    typ: BRIDGE_PROJECT_LEASE_TOKEN_TYPE,
    sub: parsed.sub.trim(),
    ownerSubject: parsed.ownerSubject.trim(),
    leaseEpoch: parsed.leaseEpoch,
    ...(parsed.workerId ? { workerId: parsed.workerId.trim() } : {}),
    iat: parsed.iat,
    exp: parsed.exp,
  }
}

export function extractBearerToken(req: IncomingMessage): string | null {
  const auth = req.headers.authorization
  if (!auth) return null
  const match = auth.match(/^Bearer\s+(.+)$/i)
  return match?.[1]?.trim() ?? null
}

export function headerStr(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name.toLowerCase()]
  return Array.isArray(raw) ? raw[0] : raw
}

export function buildAuthCookieHeader(
  name: string,
  encodedValue: string,
  maxAgeSec: number,
  cookieSecure: boolean,
): string {
  const parts = [
    `${name}=${encodedValue}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`,
  ]
  if (cookieSecure) parts.push('Secure')
  return parts.join('; ')
}

export class RevokedSidStore {
  private readonly entries = new Map<string, number>()
  private readonly maxEntries: number

  constructor(maxEntries = 10_000) {
    this.maxEntries = maxEntries
  }

  revoke(sid: string, ttlSec = DEFAULT_SESSION_TTL_SEC): void {
    const clean = sid.trim()
    if (!clean) return
    const nowSec = Math.floor(Date.now() / 1000)
    if (this.entries.size >= this.maxEntries) {
      for (const [key, exp] of this.entries) {
        if (exp <= nowSec || this.entries.size >= this.maxEntries) this.entries.delete(key)
        if (this.entries.size < this.maxEntries) break
      }
    }
    this.entries.set(clean, nowSec + Math.max(60, ttlSec))
  }

  isRevoked(sid: string): boolean {
    const exp = this.entries.get(sid)
    if (exp === undefined) return false
    if (exp <= Math.floor(Date.now() / 1000)) {
      this.entries.delete(sid)
      return false
    }
    return true
  }
}
