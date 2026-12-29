// Comprehensive tests for shared signin.agentrouter.top OIDC AuthRequest start,
// shared-session hint on /me, AJAX + navigation callback, OIDC back-channel logout + sid revocation,
// SIGNIN_INTERFACE_URL validation, and dynamic recipe <title> injection in html-rewriter.
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_GENERIC_CONTAINER } from '../server/config.ts'
import { parseSigninInterfaceUrl } from '../server/config/env-auth.ts'
import { startContainerRuntime } from '../server/index.ts'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

function extractCookies(res: Response): Map<string, string> {
  const map = new Map<string, string>()
  const headers = (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.() ?? []
  for (const h of headers) {
    const pair = h.split(';')[0] ?? ''
    const eq = pair.indexOf('=')
    if (eq > 0) map.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim())
  }
  return map
}

async function createTestDbUrl(): Promise<string> {
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const db = new PGlite()
  await db.waitReady
  const server = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0 })
  await server.start()
  const port = server.getServerConn().match(/:(\d+)$/)?.[1]
  if (!port) throw new Error('Unexpected PGlite socket conn')
  cleanups.push(async () => {
    await server.stop()
    await db.close()
    if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
    else process.env.PG_POOL_MAX = prevPoolMax
  })
  return `postgres://postgres@127.0.0.1:${port}/postgres`
}

async function startStubIdp() {
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const jwk = await exportJWK(publicKey)
  jwk.kid = 'idp-key-1'
  jwk.use = 'sig'
  jwk.alg = 'RS256'

  let authorizeMode: 'ok' | 'missing_auth_request' | 'http_500' = 'ok'
  let lastAuthorizeQuery: URLSearchParams | null = null
  let lastTokenForm: URLSearchParams | null = null
  let nextSid = 'sid_shared_001'
  let issuer = ''

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/.well-known/openid-configuration') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          issuer,
          authorization_endpoint: `${issuer}/oauth/v2/authorize`,
          token_endpoint: `${issuer}/oauth/v2/token`,
          jwks_uri: `${issuer}/oauth/v2/keys`,
        }),
      )
      return
    }
    if (url.pathname === '/oauth/v2/keys') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ keys: [jwk] }))
      return
    }
    if (url.pathname === '/oauth/v2/authorize') {
      lastAuthorizeQuery = url.searchParams
      if (authorizeMode === 'http_500') {
        res.writeHead(500, { 'Content-Type': 'text/plain' })
        res.end('upstream error')
        return
      }
      if (authorizeMode === 'missing_auth_request') {
        res.writeHead(302, { Location: 'https://signin.agentrouter.top/login?error=invalid_client' })
        res.end()
        return
      }
      res.writeHead(302, { Location: 'https://signin.agentrouter.top/ui/v2/login?authRequest=V2_345678901234' })
      res.end()
      return
    }
    if (url.pathname === '/oauth/v2/token' && req.method === 'POST') {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
      lastTokenForm = new URLSearchParams(Buffer.concat(chunks).toString('utf8'))
      const idToken = await new SignJWT({
        sub: 'usr_zitadel_alice',
        name: 'Alice Zhou',
        email: 'alice@example.com',
        sid: nextSid,
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'idp-key-1' })
        .setIssuer(issuer)
        .setAudience('desk-client-id')
        .setIssuedAt()
        .setExpirationTime('10m')
        .sign(privateKey)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ id_token: idToken, access_token: idToken, token_type: 'Bearer' }))
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as AddressInfo
  issuer = `http://127.0.0.1:${port}`
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))

  const signLogoutToken = async (claims: Record<string, unknown>, key = privateKey) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'idp-key-1' })
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(key)

  return {
    issuer,
    privateKey,
    setAuthorizeMode: (m: 'ok' | 'missing_auth_request' | 'http_500') => { authorizeMode = m },
    setNextSid: (sid: string) => { nextSid = sid },
    getLastAuthorizeQuery: () => lastAuthorizeQuery,
    getLastTokenForm: () => lastTokenForm,
    signLogoutToken,
  }
}

async function bootOidcServer(extraEnv: Record<string, string | undefined>) {
  const databaseUrl = await createTestDbUrl()
  const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-signin-iface-'))
  cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
  const runtime = await startContainerRuntime({
    HOST: '127.0.0.1',
    PORT: '0',
    DATABASE_URL: databaseUrl,
    STORAGE_DIR: storageDir,
    BRIDGE_TOKEN: 'ar_brg_signin_test_tok',
    AUTH_MODE: 'oidc',
    OIDC_CLIENT_ID: 'desk-client-id',
    OIDC_AUDIENCE: 'desk-client-id',
    SSE_POLL_INTERVAL_MS: '60000',
    ...extraEnv,
  })
  cleanups.push(() => runtime.close())
  return { baseUrl: runtime.baseUrl }
}

describe('Shared signin.agentrouter.top OIDC Start, Hint, Callback, Back-Channel Logout & Dynamic <title>', () => {
  it('validates SIGNIN_INTERFACE_URL strictly (HTTPS or localhost/127.0.0.1 only, trimmed)', () => {
    expect(parseSigninInterfaceUrl(undefined)).toBeUndefined()
    expect(parseSigninInterfaceUrl('   ')).toBeUndefined()
    expect(parseSigninInterfaceUrl('https://signin.agentrouter.top/')).toBe('https://signin.agentrouter.top')
    expect(parseSigninInterfaceUrl('http://127.0.0.1:8787/')).toBe('http://127.0.0.1:8787')
    expect(parseSigninInterfaceUrl('http://localhost:3001')).toBe('http://localhost:3001')
    expect(() => parseSigninInterfaceUrl('http://evil.example.com')).toThrow(/Invalid SIGNIN_INTERFACE_URL/)
    expect(() => parseSigninInterfaceUrl('javascript:alert(1)')).toThrow(/Invalid SIGNIN_INTERFACE_URL/)
    expect(() => parseSigninInterfaceUrl('https://user:pass@signin.agentrouter.top')).toThrow(/Invalid SIGNIN_INTERFACE_URL/)
    expect(() => parseSigninInterfaceUrl('https://signin.agentrouter.top?foo=1')).toThrow(/Invalid SIGNIN_INTERFACE_URL/)
  })

  it('supports POST /auth/oidc/start, signinHint on /me, AJAX+redirect callback, and JWKS back-channel logout sid revocation', async () => {
    const idp = await startStubIdp()
    const { baseUrl } = await bootOidcServer({
      OIDC_ISSUER: idp.issuer,
      SIGNIN_INTERFACE_URL: 'https://signin.agentrouter.top/',
    })

    // 1. /me exposes auth.mode, auth.signinInterfaceUrl, and auth.signinHint from __Secure-agentrouter-signed-in=1
    const meNoHint = (await (await fetch(`${baseUrl}/api/container/v1/me`)).json()) as {
      authenticated: boolean
      auth: { mode: string; signinInterfaceUrl: string | null; signinHint: boolean }
    }
    expect(meNoHint.authenticated).toBe(false)
    expect(meNoHint.auth).toEqual({
      mode: 'oidc',
      signinInterfaceUrl: 'https://signin.agentrouter.top',
      signinHint: false,
    })

    const meWithHint = (await (
      await fetch(`${baseUrl}/api/container/v1/me`, {
        headers: { Cookie: '__Secure-agentrouter-signed-in=1' },
      })
    ).json()) as { auth: { signinHint: boolean } }
    expect(meWithHint.auth.signinHint).toBe(true)

    // 1b. DESK-4: silent/prompt=none OIDC start without shared hint returns 200 skipped with ZERO outbound IdP authorize calls
    const silentSkipRes = await fetch(`${baseUrl}/api/container/v1/auth/oidc/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ silent: true, returnTo: '/' }),
    })
    expect(silentSkipRes.status).toBe(200)
    expect(await silentSkipRes.json()).toEqual({
      skipped: true,
      reason: 'no_signin_hint',
      authRequest: null,
      signinInterfaceUrl: 'https://signin.agentrouter.top',
    })
    expect(idp.getLastAuthorizeQuery()).toBeNull()
    expect(extractCookies(silentSkipRes).get('ar_oidc_tx')).toBeUndefined()

    // 2. POST /auth/oidc/start fetches authorize URL (redirect: manual), extracts authRequest, sets signed HttpOnly tx cookie
    const startRes = await fetch(`${baseUrl}/api/container/v1/auth/oidc/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ returnTo: '/?view=workroom', fresh: true, maxAge: 300 }),
    })
    expect(startRes.status).toBe(200)
    expect(startRes.headers.get('cache-control')).toBe('no-store')
    const startBody = (await startRes.json()) as { authRequest: string; signinInterfaceUrl: string }
    expect(startBody).toEqual({
      authRequest: 'V2_345678901234',
      signinInterfaceUrl: 'https://signin.agentrouter.top',
    })
    const txCookies = extractCookies(startRes)
    const txCookie = txCookies.get('ar_oidc_tx')
    expect(txCookie).toBeTruthy()
    const authQ = idp.getLastAuthorizeQuery()!
    expect(authQ.get('client_id')).toBe('desk-client-id')
    expect(authQ.get('code_challenge_method')).toBe('S256')
    expect(authQ.get('prompt')).toBe('login')
    expect(authQ.get('max_age')).toBe('300')
    const state = authQ.get('state')!

    // 3. Fail-closed 502 when upstream authorize omits authRequest or returns 5xx
    idp.setAuthorizeMode('missing_auth_request')
    expect((await fetch(`${baseUrl}/api/container/v1/auth/oidc/start`, { method: 'POST' })).status).toBe(502)
    idp.setAuthorizeMode('http_500')
    expect((await fetch(`${baseUrl}/api/container/v1/auth/oidc/start`, { method: 'POST' })).status).toBe(502)
    idp.setAuthorizeMode('ok')

    // 4. AJAX/JSON completion of GET /auth/oidc/callback exchanges code with PKCE verifier & captures sid in session cookie
    idp.setNextSid('sid_live_desk_1')
    const cbRes = await fetch(
      `${baseUrl}/api/container/v1/auth/oidc/callback?code=code_abc&state=${encodeURIComponent(state)}`,
      {
        headers: { Accept: 'application/json', Cookie: `ar_oidc_tx=${txCookie}` },
      },
    )
    expect(cbRes.status).toBe(200)
    const cbJson = (await cbRes.json()) as {
      ok: boolean
      authenticated: boolean
      subject: string
      name: string
      returnTo: string
    }
    expect(cbJson).toEqual({
      ok: true,
      authenticated: true,
      subject: 'usr_zitadel_alice',
      name: 'Alice Zhou',
      returnTo: '/?view=workroom',
    })
    expect(idp.getLastTokenForm()?.get('code_verifier')).toBeTruthy()
    const sessionCookie = extractCookies(cbRes).get('ar_session')!
    expect(sessionCookie).toBeTruthy()

    const meAuthed = (await (
      await fetch(`${baseUrl}/api/container/v1/me`, { headers: { Cookie: `ar_session=${sessionCookie}` } })
    ).json()) as { authenticated: boolean; subject: string }
    expect(meAuthed.authenticated).toBe(true)
    expect(meAuthed.subject).toBe('usr_zitadel_alice')

    // 5. Back-channel logout rejects bad tokens (400) and revokes matching sid on valid signed logout_token (200)
    const { privateKey: foreignKey } = await generateKeyPair('RS256')
    const badTokens = [
      '',
      'not-a-jwt',
      await idp.signLogoutToken(
        { iss: idp.issuer, aud: 'desk-client-id', sid: 'sid_live_desk_1', events: { 'http://schemas.openid.net/event/backchannel-logout': {} } },
        foreignKey,
      ),
      await idp.signLogoutToken({
        iss: idp.issuer, aud: 'wrong-client', sid: 'sid_live_desk_1', events: { 'http://schemas.openid.net/event/backchannel-logout': {} },
      }),
      await idp.signLogoutToken({
        iss: idp.issuer, aud: 'desk-client-id', sid: 'sid_live_desk_1', nonce: 'forbidden', events: { 'http://schemas.openid.net/event/backchannel-logout': {} },
      }),
      await idp.signLogoutToken({ iss: idp.issuer, aud: 'desk-client-id', sid: 'sid_live_desk_1' }),
    ]
    for (const bad of badTokens) {
      const r = await fetch(`${baseUrl}/api/container/v1/auth/oidc/backchannel-logout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ logout_token: bad }).toString(),
      })
      expect(r.status).toBe(400)
      expect(r.headers.get('cache-control')).toBe('no-store')
    }

    const validLogout = await idp.signLogoutToken({
      iss: idp.issuer,
      aud: 'desk-client-id',
      sid: 'sid_live_desk_1',
      events: { 'http://schemas.openid.net/event/backchannel-logout': {} },
    })
    const logoutRes = await fetch(`${baseUrl}/api/container/v1/auth/oidc/backchannel-logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ logout_token: validLogout }).toString(),
    })
    expect(logoutRes.status).toBe(200)
    expect(logoutRes.headers.get('cache-control')).toBe('no-store')

    // Session carrying revoked sid is immediately treated as signed out!
    const meRevoked = (await (
      await fetch(`${baseUrl}/api/container/v1/me`, { headers: { Cookie: `ar_session=${sessionCookie}` } })
    ).json()) as { authenticated: boolean; subject: string | null }
    expect(meRevoked.authenticated).toBe(false)
    expect(meRevoked.subject).toBeNull()
  })

  it('falls back cleanly when SIGNIN_INTERFACE_URL is unset and injects HTML-escaped recipe branding title into index.html', async () => {
    const idp = await startStubIdp()
    const { baseUrl } = await bootOidcServer({
      OIDC_ISSUER: idp.issuer,
      CONTAINER_DEFINITION_JSON: JSON.stringify({
        ...DEFAULT_GENERIC_CONTAINER,
        name: '小书桌',
        branding: {
          ...DEFAULT_GENERIC_CONTAINER.branding,
          title: '小书桌 · 智能协作 <script>alert(1)</script>',
        },
      }),
    })

    const me = (await (await fetch(`${baseUrl}/api/container/v1/me`)).json()) as {
      oidcLoginUrl: string | null
      auth: { mode: string; signinInterfaceUrl: string | null; signinHint: boolean }
    }
    expect(me.oidcLoginUrl).toBe('/api/container/v1/auth/oidc/login')
    expect(me.auth).toEqual({ mode: 'oidc', signinInterfaceUrl: null, signinHint: false })

    // POST /auth/oidc/start returns 400 when SIGNIN_INTERFACE_URL is unset, while standard /oidc/login 302 stays intact
    const startUnavail = await fetch(`${baseUrl}/api/container/v1/auth/oidc/start`, { method: 'POST' })
    expect(startUnavail.status).toBe(400)
    const stdLogin = await fetch(`${baseUrl}/api/container/v1/auth/oidc/login`, { redirect: 'manual' })
    expect(stdLogin.status).toBe(302)
    expect(stdLogin.headers.get('location')).toContain('/oauth/v2/authorize')

    // Dynamic <title> injection in html-rewriter.ts escapes HTML entities cleanly
    const html = await (await fetch(`${baseUrl}/`)).text()
    expect(html).toContain('<title>小书桌 · 智能协作 &lt;script&gt;alert(1)&lt;/script&gt;</title>')
    expect(html).not.toContain('<title>序章 · 智能协作交付空间</title>')
  })
})
