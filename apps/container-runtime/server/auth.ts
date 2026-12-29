import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { promisify } from 'node:util'
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose'
import type { WorkspaceAccess } from '@agentrouter-top/container-protocol'
import type { AuthMode, OidcConfig } from './config.ts'
import { sanitizeOidcReturnTo } from './domains/auth/oidc-helpers.ts'
import { HttpError } from './errors.ts'

const scryptAsync = promisify(scrypt)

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

export const SESSION_COOKIE_NAME = 'ar_session'
const OIDC_TX_COOKIE_NAME = 'ar_oidc_tx'
const DEFAULT_SESSION_TTL_SEC = 60 * 60 * 24 * 7 // 7 days

export interface CustomerIdentity {
  subject: string
  name: string | null
  source: 'dev_header' | 'session_cookie' | 'oidc_bearer'
}

export interface OperatorPrincipal {
  actor: string
  actorKind: 'operator_token' | 'operator_session'
  subject: string | null
  name: string | null
}

const SAFE_OPERATOR_ACTOR_RE = /^[A-Za-z0-9._:@-]{1,64}$/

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

interface SessionPayload {
  sub: string
  name: string | null
  iat: number
  exp: number
}

interface OidcTransactionPayload {
  state: string
  verifier: string
  redirectUri: string
  returnTo?: string
  exp: number
}

interface OidcDiscoveryDoc {
  issuer: string
  authorization_endpoint: string
  token_endpoint: string
  jwks_uri: string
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

function signToken(payload: object, secret: string): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sig = createHmac('sha256', secret).update(encoded).digest('base64url')
  return `${encoded}.${sig}`
}

function verifyToken<T>(raw: string | undefined, secret: string): T | null {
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

function extractBearerToken(req: IncomingMessage): string | null {
  const auth = req.headers.authorization
  if (!auth) return null
  const match = auth.match(/^Bearer\s+(.+)$/i)
  return match?.[1]?.trim() ?? null
}

function headerStr(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name.toLowerCase()]
  return Array.isArray(raw) ? raw[0] : raw
}

export class AuthService {
  readonly authMode: AuthMode
  readonly oidc?: OidcConfig
  private readonly bridgeToken: string
  private readonly operatorToken?: string
  private readonly adminToken?: string
  private readonly sessionSecret: string
  private readonly cookieSecure: boolean
  private jwks?: JWTVerifyGetKey
  private discoveryCache?: OidcDiscoveryDoc

  constructor(options: {
    authMode: AuthMode
    bridgeToken: string
    operatorToken?: string
    adminToken?: string
    sessionSecret: string
    cookieSecure: boolean
    oidc?: OidcConfig
    customJwks?: JWTVerifyGetKey
  }) {
    if (options.operatorToken && timingSafeTokenMatch(options.operatorToken, options.bridgeToken)) {
      throw new Error(
        'SECURITY VIOLATION: OPERATOR_TOKEN must not equal BRIDGE_TOKEN (hard privilege separation required)',
      )
    }
    if (options.adminToken && timingSafeTokenMatch(options.adminToken, options.bridgeToken)) {
      throw new Error(
        'SECURITY VIOLATION: ADMIN_TOKEN must not equal BRIDGE_TOKEN (hard privilege separation required)',
      )
    }
    this.authMode = options.authMode
    this.bridgeToken = options.bridgeToken
    this.operatorToken = options.operatorToken
    this.adminToken = options.adminToken
    this.sessionSecret = options.sessionSecret
    this.cookieSecure = options.cookieSecure
    this.oidc = options.oidc
    this.jwks = options.customJwks
  }

  isBridgeRequest(req: IncomingMessage): boolean {
    const token = extractBearerToken(req)
    return Boolean(token && timingSafeTokenMatch(token, this.bridgeToken))
  }

  requireBridgeAuth(req: IncomingMessage): void {
    if (!this.isBridgeRequest(req)) {
      throw new HttpError(401, 'unauthorized', 'Invalid or missing scoped Bearer token')
    }
  }

  isAdminRequest(req: IncomingMessage): boolean {
    if (!this.adminToken) return false
    const bearer = extractBearerToken(req)
    const adminHeader = headerStr(req, 'x-admin-token')?.trim()
    const candidates = [bearer, adminHeader].filter((v): v is string => Boolean(v))
    for (const candidate of candidates) {
      if (timingSafeTokenMatch(candidate, this.adminToken)) return true
    }
    return false
  }

  resolveAdminOrBridgeCaller(req: IncomingMessage): 'admin' | 'bridge' {
    this.requireAdminOrBridgeAuth(req)
    return this.isAdminRequest(req) ? 'admin' : 'bridge'
  }

  isAdminOrBridgeRequest(req: IncomingMessage): boolean {
    const bearer = extractBearerToken(req)
    const adminHeader = headerStr(req, 'x-admin-token')?.trim()
    const candidates = [bearer, adminHeader].filter((v): v is string => Boolean(v))

    for (const candidate of candidates) {
      if (this.adminToken && timingSafeTokenMatch(candidate, this.adminToken)) {
        return true
      }
      if (timingSafeTokenMatch(candidate, this.bridgeToken)) {
        return true
      }
    }
    return false
  }

  requireAdminOrBridgeAuth(req: IncomingMessage): void {
    if (!this.isAdminOrBridgeRequest(req)) {
      throw new HttpError(401, 'unauthorized', 'Admin or Bridge token required')
    }
  }

  /**
   * Returns true ONLY for explicit `OPERATOR_TOKEN` or `ADMIN_TOKEN` (via `Authorization: Bearer`,
   * `X-Operator-Token`, or `X-Admin-Token`). NEVER returns true for `BRIDGE_TOKEN`.
   */
  isOperatorOrAdminRequest(req: IncomingMessage): boolean {
    const evalRes = this.isExplicitOperatorTokenRequest(req)
    return evalRes.matched && !evalRes.isBridgeToken
  }

  /**
   * Strict privilege-separated auth gate for high-privilege mutations (credit minting, quota grants,
   * top-ups, entitlement reconciliation, release management).
   * - Accepts ONLY `OPERATOR_TOKEN` or `ADMIN_TOKEN` (`Authorization: Bearer`, `X-Operator-Token`, `X-Admin-Token`).
   * - Explicitly REJECTS `BRIDGE_TOKEN` with `403 operator_forbidden`.
   * - Rejects missing or invalid credentials with `401 unauthorized`.
   */
  requireOperatorAuth(req: IncomingMessage): void {
    const evalRes = this.isExplicitOperatorTokenRequest(req)
    if (evalRes.isBridgeToken) {
      throw new HttpError(
        403,
        'operator_forbidden',
        'Bridge tokens are forbidden on privileged operator/admin endpoints (OPERATOR_TOKEN or ADMIN_TOKEN required)',
      )
    }
    if (!evalRes.matched) {
      throw new HttpError(401, 'unauthorized', 'Operator or Admin token required')
    }
  }

  /** Alias for strict operator/admin token gate (NEVER accepts `BRIDGE_TOKEN`). */
  requireAdminAuth(req: IncomingMessage): void {
    this.requireOperatorAuth(req)
  }

  isExplicitOperatorTokenRequest(req: IncomingMessage): {
    matched: boolean
    isBridgeToken: boolean
    hadExplicitTokenHeader: boolean
    actorLabel: string
  } {
    const bearer = extractBearerToken(req)
    const opHeader = headerStr(req, 'x-operator-token')?.trim() || null
    const admHeader = headerStr(req, 'x-admin-token')?.trim() || null
    const candidates = [bearer, opHeader, admHeader].filter((v): v is string => Boolean(v))

    const rawActor = headerStr(req, 'x-operator-actor')?.trim() ?? ''
    const actorLabel = SAFE_OPERATOR_ACTOR_RE.test(rawActor) ? rawActor : 'operator_token'
    const hadExplicitTokenHeader =
      req.headers['x-operator-token'] !== undefined ||
      req.headers['x-admin-token'] !== undefined

    for (const candidate of candidates) {
      if (timingSafeTokenMatch(candidate, this.bridgeToken)) {
        return {
          matched: false,
          isBridgeToken: true,
          hadExplicitTokenHeader,
          actorLabel,
        }
      }
    }

    for (const candidate of candidates) {
      if (
        (this.operatorToken && timingSafeTokenMatch(candidate, this.operatorToken)) ||
        (this.adminToken && timingSafeTokenMatch(candidate, this.adminToken))
      ) {
        return {
          matched: true,
          isBridgeToken: false,
          hadExplicitTokenHeader,
          actorLabel,
        }
      }
    }

    return {
      matched: false,
      isBridgeToken: false,
      hadExplicitTokenHeader,
      actorLabel,
    }
  }

  async resolveOperatorPrincipal(
    req: IncomingMessage,
    options: {
      operatorSubjects: readonly string[]
      computeIsGuest: (identity: CustomerIdentity) => Promise<boolean>
    },
  ): Promise<OperatorPrincipal> {
    const tokenEval = this.isExplicitOperatorTokenRequest(req)

    if (tokenEval.isBridgeToken) {
      throw new HttpError(
        403,
        'operator_forbidden',
        'Bridge tokens are forbidden on Operator Control Plane endpoints',
      )
    }

    if (tokenEval.matched) {
      return {
        actor: `token:${tokenEval.actorLabel}`,
        actorKind: 'operator_token',
        subject: null,
        name: tokenEval.actorLabel,
      }
    }

    if (tokenEval.hadExplicitTokenHeader) {
      throw new HttpError(401, 'operator_unauthorized', 'Invalid operator token')
    }

    if (this.authMode !== 'oidc' && req.headers.authorization !== undefined) {
      throw new HttpError(401, 'operator_unauthorized', 'Invalid operator token')
    }

    let identity: CustomerIdentity | null
    try {
      identity = await this.resolveCustomerIdentity(req)
    } catch (err) {
      if (err instanceof HttpError && err.status === 401) {
        throw new HttpError(401, 'operator_unauthorized', err.message)
      }
      throw err
    }

    if (!identity) {
      throw new HttpError(401, 'operator_unauthorized', 'Operator authentication required')
    }

    const isGuest = await options.computeIsGuest(identity)
    // Fail-closed explicit operator allowlist check (OPERATOR_SUBJECTS must be non-empty and match)
    const isExplicitOperator = isAuthorizedOperator(identity, isGuest, options.operatorSubjects)

    if (!isExplicitOperator) {
      throw new HttpError(
        403,
        'operator_forbidden',
        'Explicit operator authorization required (OPERATOR_SUBJECTS or OPERATOR_TOKEN)',
      )
    }

    return {
      actor: `op:${identity.subject}`,
      actorKind: 'operator_session',
      subject: identity.subject,
      name: identity.name,
    }
  }

  async resolveCustomerIdentity(req: IncomingMessage): Promise<CustomerIdentity | null> {
    if (this.authMode === 'dev_header') {
      const headerSubject = headerStr(req, 'x-subject')?.trim()
      if (headerSubject) {
        return {
          subject: headerSubject,
          name: headerStr(req, 'x-subject-name')?.trim() || headerSubject,
          source: 'dev_header',
        }
      }

      const cookies = parseCookies(req.headers.cookie)
      const session = verifyToken<SessionPayload>(cookies[SESSION_COOKIE_NAME], this.sessionSecret)
      if (session?.sub) {
        return {
          subject: session.sub,
          name: session.name ?? session.sub,
          source: 'session_cookie',
        }
      }
      return null
    }

    if (this.authMode === 'local_account') {
      const cookies = parseCookies(req.headers.cookie)
      const session = verifyToken<SessionPayload>(cookies[SESSION_COOKIE_NAME], this.sessionSecret)
      if (session?.sub) {
        return {
          subject: session.sub,
          name: session.name ?? session.sub,
          source: 'session_cookie',
        }
      }
      return null
    }

    // OIDC mode: accept verified JWT Bearer token OR signed HttpOnly session cookie from OIDC callback.
    const bearer = extractBearerToken(req)
    if (bearer) {
      const verified = await this.verifyOidcJwt(bearer)
      return {
        subject: verified.subject,
        name: verified.name,
        source: 'oidc_bearer',
      }
    }

    const cookies = parseCookies(req.headers.cookie)
    const session = verifyToken<SessionPayload>(cookies[SESSION_COOKIE_NAME], this.sessionSecret)
    if (session?.sub) {
      return {
        subject: session.sub,
        name: session.name ?? session.sub,
        source: 'session_cookie',
      }
    }
    return null
  }

  async requireCustomerIdentity(req: IncomingMessage): Promise<CustomerIdentity> {
    const identity = await this.resolveCustomerIdentity(req)
    if (!identity) {
      if (this.authMode === 'local_account' && headerStr(req, 'x-subject')?.trim()) {
        throw new HttpError(
          403,
          'dev_header_disabled',
          'X-Subject header authentication is disabled in local_account mode',
        )
      }
      const hint =
        this.authMode === 'dev_header'
          ? 'Provide X-Subject header or sign in via /api/container/v1/auth/session'
          : this.authMode === 'local_account'
            ? 'Sign in or register via /api/container/v1/auth/login or /api/container/v1/auth/register'
            : 'Provide a valid OIDC Bearer JWT or sign in via OIDC'
      throw new HttpError(401, 'unauthorized', `Authentication required. ${hint}`)
    }
    return identity
  }

  createSessionCookieHeader(subject: string, name?: string | null, ttlSec = DEFAULT_SESSION_TTL_SEC): string {
    const now = Math.floor(Date.now() / 1000)
    const payload: SessionPayload = {
      sub: subject,
      name: name?.trim() || subject,
      iat: now,
      exp: now + ttlSec,
    }
    const value = signToken(payload, this.sessionSecret)
    const parts = [
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${ttlSec}`,
    ]
    if (this.cookieSecure) parts.push('Secure')
    return parts.join('; ')
  }

  clearSessionCookieHeader(): string {
    const parts = [
      `${SESSION_COOKIE_NAME}=`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      'Max-Age=0',
    ]
    if (this.cookieSecure) parts.push('Secure')
    return parts.join('; ')
  }

  getOidcLoginUrl(): string | null {
    if (this.authMode !== 'oidc' || !this.oidc) return null
    if (this.oidc.loginUrl) return this.oidc.loginUrl
    if (this.oidc.clientId) return '/api/container/v1/auth/oidc/login'
    return null
  }

  private async getDiscovery(): Promise<OidcDiscoveryDoc> {
    if (!this.oidc) {
      throw new HttpError(500, 'oidc_not_configured', 'OIDC is not configured')
    }
    if (this.discoveryCache) return this.discoveryCache

    const discoveryUrl = `${this.oidc.issuer}/.well-known/openid-configuration`
    const res = await fetch(discoveryUrl)
    if (!res.ok) {
      throw new HttpError(502, 'oidc_discovery_failed', `Failed to load OIDC discovery from ${discoveryUrl}`)
    }
    const doc = (await res.json()) as Partial<OidcDiscoveryDoc>
    if (!doc.jwks_uri || !doc.authorization_endpoint || !doc.token_endpoint) {
      throw new HttpError(502, 'oidc_discovery_invalid', 'OIDC discovery response missing required endpoints')
    }
    this.discoveryCache = {
      issuer: doc.issuer ?? this.oidc.issuer,
      authorization_endpoint: doc.authorization_endpoint,
      token_endpoint: doc.token_endpoint,
      jwks_uri: doc.jwks_uri,
    }
    return this.discoveryCache
  }

  private async getJwks(): Promise<JWTVerifyGetKey> {
    if (this.jwks) return this.jwks
    if (!this.oidc) {
      throw new HttpError(500, 'oidc_not_configured', 'OIDC is not configured')
    }
    let jwksUri = this.oidc.jwksUri
    if (!jwksUri) {
      const discovery = await this.getDiscovery()
      jwksUri = discovery.jwks_uri
    }
    this.jwks = createRemoteJWKSet(new URL(jwksUri))
    return this.jwks
  }

  async verifyOidcJwt(token: string): Promise<{ subject: string; name: string | null }> {
    if (!this.oidc) {
      throw new HttpError(500, 'oidc_not_configured', 'OIDC is not configured')
    }
    try {
      const jwks = await this.getJwks()
      const { payload } = await jwtVerify(token, jwks, {
        issuer: this.oidc.issuer,
        audience: this.oidc.audience,
      })
      const sub = typeof payload.sub === 'string' ? payload.sub.trim() : ''
      if (!sub) {
        throw new HttpError(401, 'invalid_token', 'OIDC JWT is missing subject (sub) claim')
      }
      const nameCandidate =
        (typeof payload.name === 'string' && payload.name) ||
        (typeof payload.preferred_username === 'string' && payload.preferred_username) ||
        (typeof payload.email === 'string' && payload.email) ||
        sub
      return { subject: sub, name: nameCandidate }
    } catch (err) {
      if (err instanceof HttpError) throw err
      throw new HttpError(401, 'invalid_token', 'OIDC JWT verification failed')
    }
  }

  clearOidcTransactionCookieHeader(): string {
    const parts = [
      `${OIDC_TX_COOKIE_NAME}=`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      'Max-Age=0',
    ]
    if (this.cookieSecure) parts.push('Secure')
    return parts.join('; ')
  }

  async buildOidcLoginRedirect(
    req: IncomingMessage,
    returnTo?: string | null,
  ): Promise<{ redirectUrl: string; setCookie: string; returnTo: string }> {
    if (this.authMode !== 'oidc' || !this.oidc?.clientId) {
      throw new HttpError(400, 'oidc_login_unavailable', 'OIDC interactive login is not configured')
    }
    const discovery = await this.getDiscovery()
    const baseUrl = this.resolvePublicBaseUrl(req)
    const redirectUri = `${baseUrl}/api/container/v1/auth/oidc/callback`
    const safeReturnTo = sanitizeOidcReturnTo(returnTo)
    const state = randomBytes(16).toString('base64url')
    const verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')

    const authUrl = new URL(discovery.authorization_endpoint)
    authUrl.searchParams.set('response_type', 'code')
    authUrl.searchParams.set('client_id', this.oidc.clientId)
    authUrl.searchParams.set('redirect_uri', redirectUri)
    authUrl.searchParams.set('scope', 'openid profile email')
    authUrl.searchParams.set('state', state)
    authUrl.searchParams.set('code_challenge', challenge)
    authUrl.searchParams.set('code_challenge_method', 'S256')

    const txToken = signToken(
      {
        state,
        verifier,
        redirectUri,
        returnTo: safeReturnTo,
        exp: Math.floor(Date.now() / 1000) + 600,
      } satisfies OidcTransactionPayload,
      this.sessionSecret,
    )
    const parts = [
      `${OIDC_TX_COOKIE_NAME}=${encodeURIComponent(txToken)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      'Max-Age=600',
    ]
    if (this.cookieSecure) parts.push('Secure')

    return { redirectUrl: authUrl.toString(), setCookie: parts.join('; '), returnTo: safeReturnTo }
  }

  async handleOidcCallback(
    req: IncomingMessage,
    code: string,
    state: string,
  ): Promise<{ setCookies: string[]; returnTo: string }> {
    if (this.authMode !== 'oidc' || !this.oidc?.clientId) {
      throw new HttpError(400, 'oidc_login_unavailable', 'OIDC callback is not configured')
    }
    const cookies = parseCookies(req.headers.cookie)
    const tx = verifyToken<OidcTransactionPayload>(cookies[OIDC_TX_COOKIE_NAME], this.sessionSecret)
    if (!tx || !timingSafeTokenMatch(state, tx.state)) {
      throw new HttpError(400, 'invalid_oidc_state', 'OIDC state validation failed')
    }

    const discovery = await this.getDiscovery()
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: tx.redirectUri,
      client_id: this.oidc.clientId,
      code_verifier: tx.verifier,
    })
    if (this.oidc.clientSecret) {
      body.set('client_secret', this.oidc.clientSecret)
    }

    const tokenRes = await fetch(discovery.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    })
    if (!tokenRes.ok) {
      throw new HttpError(401, 'oidc_token_exchange_failed', 'Failed to exchange OIDC authorization code')
    }
    const tokens = (await tokenRes.json()) as { id_token?: string; access_token?: string }
    const jwt = tokens.id_token ?? tokens.access_token
    if (!jwt) {
      throw new HttpError(401, 'oidc_missing_token', 'OIDC token endpoint did not return a JWT')
    }
    const verified = await this.verifyOidcJwt(jwt)
    const clearTx = this.clearOidcTransactionCookieHeader()
    return {
      setCookies: [this.createSessionCookieHeader(verified.subject, verified.name), clearTx],
      returnTo: sanitizeOidcReturnTo(tx.returnTo),
    }
  }

  private resolvePublicBaseUrl(req: IncomingMessage): string {
    if (this.oidc?.publicBaseUrl) return this.oidc.publicBaseUrl
    const proto = headerStr(req, 'x-forwarded-proto')?.split(',')[0]?.trim() || 'http'
    const host = headerStr(req, 'x-forwarded-host')?.split(',')[0]?.trim() || req.headers.host || '127.0.0.1:3000'
    return `${proto}://${host}`
  }
}
