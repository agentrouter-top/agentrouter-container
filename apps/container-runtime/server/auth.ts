import type { IncomingMessage } from 'node:http'
import type { JWTVerifyGetKey } from 'jose'
import type { AuthMode, OidcConfig } from './config.ts'
import { OidcClient } from './domains/auth/oidc-client.ts'
import {
  BRIDGE_PROJECT_LEASE_TOKEN_TYPE,
  DEFAULT_SESSION_TTL_SEC,
  RevokedSidStore,
  SESSION_COOKIE_NAME,
  SHARED_SIGNIN_HINT_COOKIE_NAME,
  buildAuthCookieHeader,
  extractBearerToken,
  hashPassword,
  headerStr,
  isAuthorizedOperator,
  parseCookies,
  signBridgeProjectLeaseToken,
  signToken,
  timingSafeTokenMatch,
  verifyBridgeProjectLeaseToken,
  verifyPassword,
  verifyToken,
  type BridgeProjectLeasePayload,
  type CustomerIdentity,
  type OperatorPrincipal,
  type SessionPayload,
} from './domains/auth/token-crypto.ts'
import { HttpError } from './errors.ts'
import type { ProxyTrustOptions } from './routes/proxy-trust.ts'

export {
  DEFAULT_SESSION_TTL_SEC,
  SESSION_COOKIE_NAME,
  hashPassword,
  isAuthorizedOperator,
  parseCookies,
  timingSafeTokenMatch,
  verifyPassword,
  type BridgeProjectLeasePayload,
  type CustomerIdentity,
  type OperatorPrincipal,
}

export type BridgeAuthContext =
  | { kind: 'daemon' }
  | {
      kind: 'project_lease'
      projectId: string
      ownerSubject: string
      leaseEpoch: number
      workerId?: string
    }

const SAFE_OPERATOR_ACTOR_RE = /^[A-Za-z0-9._:@-]{1,64}$/

export class AuthService {
  readonly authMode: AuthMode
  readonly oidc?: OidcConfig
  private readonly bridgeToken: string
  private readonly operatorToken?: string
  private readonly adminToken?: string
  private readonly sessionSecret: string
  private readonly cookieSecure: boolean
  private readonly oidcClient: OidcClient
  private readonly revokedSids = new RevokedSidStore()

  constructor(options: {
    authMode: AuthMode
    bridgeToken: string
    operatorToken?: string
    adminToken?: string
    sessionSecret: string
    cookieSecure: boolean
    oidc?: OidcConfig
    customJwks?: JWTVerifyGetKey
    oidcFetchImpl?: typeof fetch
    oidcFetchTimeoutMs?: number
    proxyTrustOptions?: ProxyTrustOptions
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
    this.oidcClient = new OidcClient({
      authMode: options.authMode,
      oidc: options.oidc,
      sessionSecret: options.sessionSecret,
      cookieSecure: options.cookieSecure,
      customJwks: options.customJwks,
      fetchImpl: options.oidcFetchImpl,
      fetchTimeoutMs: options.oidcFetchTimeoutMs,
      proxyTrustOptions: options.proxyTrustOptions,
      createSessionCookieHeader: (sub, name, sid) =>
        this.createSessionCookieHeader(sub, name, DEFAULT_SESSION_TTL_SEC, sid),
    })
  }

  createBridgeProjectLeaseToken(input: {
    projectId: string
    ownerSubject: string
    leaseEpoch: number
    workerId?: string
    ttlSec: number
    nowSec?: number
  }): { token: string; expiresAt: string; exp: number } {
    return signBridgeProjectLeaseToken(input, this.sessionSecret)
  }

  verifyBridgeProjectLeaseToken(raw: string | undefined): BridgeProjectLeasePayload | null {
    return verifyBridgeProjectLeaseToken(raw, this.sessionSecret)
  }

  resolveBridgeTokenString(token: string | null | undefined): BridgeAuthContext | null {
    if (!token) return null
    if (timingSafeTokenMatch(token, this.bridgeToken)) {
      return { kind: 'daemon' }
    }
    const lease = verifyBridgeProjectLeaseToken(token, this.sessionSecret)
    if (!lease) return null
    return {
      kind: 'project_lease',
      projectId: lease.sub,
      ownerSubject: lease.ownerSubject,
      leaseEpoch: lease.leaseEpoch,
      ...(lease.workerId ? { workerId: lease.workerId } : {}),
    }
  }

  resolveBridgeAuth(req: IncomingMessage): BridgeAuthContext | null {
    return this.resolveBridgeTokenString(extractBearerToken(req))
  }

  isBridgeRequest(req: IncomingMessage): boolean {
    return this.resolveBridgeAuth(req) !== null
  }

  isDaemonBridgeRequest(req: IncomingMessage): boolean {
    return this.resolveBridgeAuth(req)?.kind === 'daemon'
  }

  requireBridgeAuth(req: IncomingMessage): BridgeAuthContext {
    const auth = this.resolveBridgeAuth(req)
    if (!auth) {
      throw new HttpError(401, 'unauthorized', 'Invalid or missing scoped Bearer token')
    }
    return auth
  }

  requireDaemonBridgeAuth(req: IncomingMessage): { kind: 'daemon' } {
    const auth = this.requireBridgeAuth(req)
    if (auth.kind !== 'daemon') {
      throw new HttpError(
        403,
        'bridge_daemon_token_required',
        'Project-scoped lease token cannot access daemon-level bridge endpoint; global BRIDGE_TOKEN required',
      )
    }
    return auth
  }

  assertBridgeProjectScope(
    auth: BridgeAuthContext,
    projectId: string,
    label = 'project resource',
  ): void {
    if (auth.kind === 'project_lease' && auth.projectId !== projectId) {
      throw new HttpError(
        403,
        'bridge_project_scope_mismatch',
        `Bridge lease token scoped to ${auth.projectId} cannot access ${label} for ${projectId}`,
      )
    }
  }

  resolveScopedProjectId(
    auth: BridgeAuthContext,
    req: IncomingMessage,
    label = 'bridge resource',
  ): string | null {
    const headerProjectId = headerStr(req, 'x-bridge-project-id')?.trim() || null
    if (auth.kind === 'project_lease') {
      if (headerProjectId && headerProjectId !== auth.projectId) {
        throw new HttpError(
          403,
          'bridge_project_scope_mismatch',
          `Bridge lease token scoped to ${auth.projectId} cannot spoof X-Bridge-Project-Id ${headerProjectId} on ${label}`,
        )
      }
      return auth.projectId
    }
    return headerProjectId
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
    if (this.resolveBridgeAuth(req)?.kind === 'project_lease') {
      throw new HttpError(
        403,
        'bridge_daemon_token_required',
        'Project-scoped lease token cannot access admin or daemon-level endpoint',
      )
    }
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
   */
  requireOperatorAuth(req: IncomingMessage): void {
    const evalRes = this.isExplicitOperatorTokenRequest(req)
    if (evalRes.isBridgeToken) {
      throw new HttpError(
        403,
        'operator_forbidden',
        'BRIDGE_TOKEN cannot perform operator/admin mutations; configure and present OPERATOR_TOKEN or ADMIN_TOKEN',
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
      if (
        timingSafeTokenMatch(candidate, this.bridgeToken) ||
        verifyBridgeProjectLeaseToken(candidate, this.sessionSecret) !== null
      ) {
        return { matched: false, isBridgeToken: true, hadExplicitTokenHeader, actorLabel }
      }
    }

    for (const candidate of candidates) {
      if (
        (this.operatorToken && timingSafeTokenMatch(candidate, this.operatorToken)) ||
        (this.adminToken && timingSafeTokenMatch(candidate, this.adminToken))
      ) {
        return { matched: true, isBridgeToken: false, hadExplicitTokenHeader, actorLabel }
      }
    }

    return { matched: false, isBridgeToken: false, hadExplicitTokenHeader, actorLabel }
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

    let identity: CustomerIdentity | null
    try {
      identity = await this.resolveCustomerIdentity(req)
    } catch (err) {
      if (err instanceof HttpError && err.status === 401) {
        throw new HttpError(401, 'operator_unauthorized', err.message)
      }
      throw err
    }

    if (
      req.headers.authorization !== undefined &&
      identity?.source !== 'session_bearer' &&
      identity?.source !== 'oidc_bearer'
    ) {
      throw new HttpError(401, 'operator_unauthorized', 'Invalid operator token')
    }

    if (!identity) {
      throw new HttpError(401, 'operator_unauthorized', 'Operator authentication required')
    }

    const isGuest = await options.computeIsGuest(identity)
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
    }

    const bearer = extractBearerToken(req)
    if (
      bearer &&
      (this.resolveBridgeTokenString(bearer) !== null ||
        (this.operatorToken && timingSafeTokenMatch(bearer, this.operatorToken)) ||
        (this.adminToken && timingSafeTokenMatch(bearer, this.adminToken)))
    ) {
      return null
    }

    const token = bearer || parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME]
    const session = verifyToken<SessionPayload & { typ?: string }>(token, this.sessionSecret)
    if (
      session?.sub &&
      session.typ !== BRIDGE_PROJECT_LEASE_TOKEN_TYPE &&
      (!session.sid || !this.isSidRevoked(session.sid))
    ) {
      return {
        subject: session.sub,
        name: session.name ?? session.sub,
        source: bearer ? 'session_bearer' : 'session_cookie',
      }
    }
    if (bearer && this.authMode === 'oidc') {
      const verified = await this.verifyOidcJwt(bearer)
      return { subject: verified.subject, name: verified.name, source: 'oidc_bearer' }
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

  createSessionToken(
    subject: string,
    name?: string | null,
    ttlSec = DEFAULT_SESSION_TTL_SEC,
    sid?: string | null,
  ): string {
    const now = Math.floor(Date.now() / 1000)
    const payload: SessionPayload = {
      sub: subject,
      name: name?.trim() || subject,
      ...(sid ? { sid } : {}),
      iat: now,
      exp: now + ttlSec,
    }
    return signToken(payload, this.sessionSecret)
  }

  createSessionCookieHeader(
    subject: string,
    name?: string | null,
    ttlSec = DEFAULT_SESSION_TTL_SEC,
    sid?: string | null,
  ): string {
    const value = this.createSessionToken(subject, name, ttlSec, sid)
    return buildAuthCookieHeader(SESSION_COOKIE_NAME, encodeURIComponent(value), ttlSec, this.cookieSecure)
  }

  clearSessionCookieHeader(): string {
    return buildAuthCookieHeader(SESSION_COOKIE_NAME, '', 0, this.cookieSecure)
  }

  getOidcLoginUrl(): string | null {
    return this.oidcClient.getOidcLoginUrl()
  }

  getSigninInterfaceUrl(): string | null {
    return this.oidcClient.getSigninInterfaceUrl()
  }

  hasSharedSigninHint(req: IncomingMessage): boolean {
    return parseCookies(req.headers.cookie)[SHARED_SIGNIN_HINT_COOKIE_NAME] === '1'
  }

  revokeSessionId(sid: string, ttlSec = DEFAULT_SESSION_TTL_SEC): void {
    this.revokedSids.revoke(sid, ttlSec)
  }

  isSidRevoked(sid: string): boolean {
    return this.revokedSids.isRevoked(sid)
  }

  async verifyOidcJwt(token: string): Promise<{ subject: string; name: string | null; sid: string | null }> {
    return this.oidcClient.verifyOidcJwt(token)
  }

  clearOidcTransactionCookieHeader(): string {
    return this.oidcClient.clearOidcTransactionCookieHeader()
  }

  async buildOidcLoginRedirect(
    req: IncomingMessage,
    returnTo?: string | null,
  ): Promise<{ redirectUrl: string; setCookie: string; returnTo: string }> {
    return this.oidcClient.buildOidcLoginRedirect(req, returnTo)
  }

  async startOidcAuthRequest(
    req: IncomingMessage,
    options?: { returnTo?: string | null; fresh?: boolean; prompt?: string | null; maxAge?: number | null },
  ): Promise<{ authRequest: string; signinInterfaceUrl: string; setCookie: string; returnTo: string }> {
    return this.oidcClient.startOidcAuthRequest(req, options)
  }

  async handleOidcCallback(
    req: IncomingMessage,
    code: string,
    state: string,
  ): Promise<{ setCookies: string[]; returnTo: string; subject: string; name: string | null; sid: string | null }> {
    return this.oidcClient.handleOidcCallback(req, code, state)
  }

  async handleOidcBackchannelLogout(logoutToken: string): Promise<{ sid: string | null; sub: string | null }> {
    const verified = await this.oidcClient.verifyBackchannelLogoutToken(logoutToken)
    if (verified.sid) this.revokeSessionId(verified.sid)
    return verified
  }
}
