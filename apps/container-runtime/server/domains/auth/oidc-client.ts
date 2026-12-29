// Bounded-timeout OIDC discovery, JWKS verification, PKCE login redirect, and callback token exchange.
import { createHash, randomBytes } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose'
import type { AuthMode, OidcConfig } from '../../config.ts'
import { HttpError } from '../../errors.ts'
import { resolveRequestBaseUrl, type ProxyTrustOptions } from '../../routes/proxy-trust.ts'
import { sanitizeOidcReturnTo } from './oidc-helpers.ts'
import {
  OIDC_TX_COOKIE_NAME,
  buildAuthCookieHeader,
  parseCookies,
  signToken,
  timingSafeTokenMatch,
  verifyToken,
  type OidcTransactionPayload,
} from './token-crypto.ts'

export const DEFAULT_OIDC_FETCH_TIMEOUT_MS = 10_000

export interface OidcDiscoveryDoc {
  issuer: string
  authorization_endpoint: string
  token_endpoint: string
  jwks_uri: string
}

export interface OidcClientOptions {
  authMode: AuthMode
  oidc?: OidcConfig
  sessionSecret: string
  cookieSecure: boolean
  customJwks?: JWTVerifyGetKey
  fetchImpl?: typeof fetch
  fetchTimeoutMs?: number
  proxyTrustOptions?: ProxyTrustOptions
  createSessionCookieHeader: (subject: string, name?: string | null) => string
}

export class OidcClient {
  private readonly authMode: AuthMode
  private readonly oidc?: OidcConfig
  private readonly sessionSecret: string
  private readonly cookieSecure: boolean
  private readonly fetchImpl: typeof fetch
  private readonly fetchTimeoutMs: number
  private readonly proxyTrustOptions?: ProxyTrustOptions
  private readonly createSessionCookieHeader: (subject: string, name?: string | null) => string
  private jwks?: JWTVerifyGetKey
  private discoveryCache?: OidcDiscoveryDoc
  private discoveryInFlight: Promise<OidcDiscoveryDoc> | null = null

  constructor(options: OidcClientOptions) {
    this.authMode = options.authMode
    this.oidc = options.oidc
    this.sessionSecret = options.sessionSecret
    this.cookieSecure = options.cookieSecure
    this.jwks = options.customJwks
    this.fetchImpl = options.fetchImpl ?? fetch
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? DEFAULT_OIDC_FETCH_TIMEOUT_MS
    this.proxyTrustOptions = options.proxyTrustOptions
    this.createSessionCookieHeader = options.createSessionCookieHeader
  }

  getOidcLoginUrl(): string | null {
    if (this.authMode !== 'oidc' || !this.oidc) return null
    if (this.oidc.loginUrl) return this.oidc.loginUrl
    if (this.oidc.clientId) return '/api/container/v1/auth/oidc/login'
    return null
  }

  async getDiscovery(): Promise<OidcDiscoveryDoc> {
    if (!this.oidc) {
      throw new HttpError(500, 'oidc_not_configured', 'OIDC is not configured')
    }
    if (this.discoveryCache) return this.discoveryCache
    if (this.discoveryInFlight) return this.discoveryInFlight

    const issuer = this.oidc.issuer
    const discoveryUrl = `${issuer}/.well-known/openid-configuration`
    const loadPromise = (async () => {
      let res: Response
      try {
        res = await this.fetchImpl(discoveryUrl, {
          signal: AbortSignal.timeout(this.fetchTimeoutMs),
        })
      } catch {
        throw new HttpError(502, 'oidc_discovery_failed', `Failed to load OIDC discovery from ${discoveryUrl}`)
      }
      if (!res.ok) {
        throw new HttpError(502, 'oidc_discovery_failed', `Failed to load OIDC discovery from ${discoveryUrl}`)
      }
      let doc: Partial<OidcDiscoveryDoc>
      try {
        doc = (await res.json()) as Partial<OidcDiscoveryDoc>
      } catch {
        throw new HttpError(502, 'oidc_discovery_invalid', 'OIDC discovery response is not valid JSON')
      }
      if (!doc.jwks_uri || !doc.authorization_endpoint || !doc.token_endpoint) {
        throw new HttpError(502, 'oidc_discovery_invalid', 'OIDC discovery response missing required endpoints')
      }
      this.discoveryCache = {
        issuer: doc.issuer ?? issuer,
        authorization_endpoint: doc.authorization_endpoint,
        token_endpoint: doc.token_endpoint,
        jwks_uri: doc.jwks_uri,
      }
      return this.discoveryCache
    })()

    this.discoveryInFlight = loadPromise
    try {
      return await loadPromise
    } finally {
      if (this.discoveryInFlight === loadPromise) {
        this.discoveryInFlight = null
      }
    }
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
    this.jwks = createRemoteJWKSet(new URL(jwksUri), {
      timeoutDuration: this.fetchTimeoutMs,
    })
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
    return buildAuthCookieHeader(OIDC_TX_COOKIE_NAME, '', 0, this.cookieSecure)
  }

  resolvePublicBaseUrl(req: IncomingMessage): string {
    if (this.oidc?.publicBaseUrl) return this.oidc.publicBaseUrl
    return resolveRequestBaseUrl(req, this.proxyTrustOptions)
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

    return {
      redirectUrl: authUrl.toString(),
      setCookie: buildAuthCookieHeader(
        OIDC_TX_COOKIE_NAME,
        encodeURIComponent(txToken),
        600,
        this.cookieSecure,
      ),
      returnTo: safeReturnTo,
    }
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

    let tokenRes: Response
    try {
      tokenRes = await this.fetchImpl(discovery.token_endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
        signal: AbortSignal.timeout(this.fetchTimeoutMs),
      })
    } catch {
      throw new HttpError(401, 'oidc_token_exchange_failed', 'Failed to exchange OIDC authorization code')
    }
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
}
