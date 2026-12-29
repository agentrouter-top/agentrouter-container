import type { IncomingMessage } from 'node:http'
import { describe, expect, it } from 'vitest'
import {
  AuthService,
  SESSION_COOKIE_NAME,
  hashPassword,
  isAuthorizedOperator,
  parseCookies,
  timingSafeTokenMatch,
  verifyPassword,
} from '../server/auth.ts'

function mockReq(input: {
  remoteAddress?: string
  encrypted?: boolean
  headers?: Record<string, string | string[]>
}): IncomingMessage {
  return {
    headers: Object.fromEntries(
      Object.entries(input.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    ),
    socket: {
      remoteAddress: input.remoteAddress,
      encrypted: input.encrypted ?? false,
    },
  } as unknown as IncomingMessage
}

const DISCOVERY_DOC = {
  issuer: 'https://idp.example',
  authorization_endpoint: 'https://idp.example/authorize',
  token_endpoint: 'https://idp.example/token',
  jwks_uri: 'https://idp.example/jwks',
}

describe('AuthService OIDC Proxy-Trust Alignment & Bounded Timeout Resilience', () => {
  it('blocks spoofed X-Forwarded-Host / X-Forwarded-Proto in OIDC redirect_uri from untrusted peers', async () => {
    const auth = new AuthService({
      authMode: 'oidc',
      bridgeToken: 'brg_auth_resilience',
      sessionSecret: 'sec_auth_resilience',
      cookieSecure: false,
      oidc: {
        issuer: 'https://idp.example',
        clientId: 'client_1',
      },
      oidcFetchImpl: async () =>
        new Response(JSON.stringify(DISCOVERY_DOC), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      proxyTrustOptions: { env: {} },
    })

    // External untrusted peer cannot inject evil.phish.example or https into redirect_uri
    const untrustedReq = mockReq({
      remoteAddress: '203.0.113.55',
      headers: {
        Host: 'container.internal:3000',
        'X-Forwarded-Host': 'evil.phish.example',
        'X-Forwarded-Proto': 'https',
      },
    })
    const { redirectUrl } = await auth.buildOidcLoginRedirect(untrustedReq, '/projects/p1')
    const redirectUri = new URL(redirectUrl).searchParams.get('redirect_uri')
    expect(redirectUri).toBe('http://container.internal:3000/api/container/v1/auth/oidc/callback')

    // Trusted proxy peer honors validated X-Forwarded-Host & X-Forwarded-Proto
    const trustedAuth = new AuthService({
      authMode: 'oidc',
      bridgeToken: 'brg_auth_resilience',
      sessionSecret: 'sec_auth_resilience',
      cookieSecure: true,
      oidc: {
        issuer: 'https://idp.example',
        clientId: 'client_1',
      },
      oidcFetchImpl: async () =>
        new Response(JSON.stringify(DISCOVERY_DOC), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      proxyTrustOptions: { env: { TRUSTED_PROXY_CIDRS: '10.0.0.0/8' } },
    })
    const trustedReq = mockReq({
      remoteAddress: '10.0.0.9',
      headers: {
        Host: '127.0.0.1:3000',
        'X-Forwarded-Host': 'xuzhang.agentrouter.top',
        'X-Forwarded-Proto': 'https',
      },
    })
    const trustedRedirect = await trustedAuth.buildOidcLoginRedirect(trustedReq, '/projects/p2')
    expect(new URL(trustedRedirect.redirectUrl).searchParams.get('redirect_uri')).toBe(
      'https://xuzhang.agentrouter.top/api/container/v1/auth/oidc/callback',
    )
    expect(trustedRedirect.setCookie).toContain('Secure')
  })

  it('aborts hanging OIDC discovery and token exchange within bounded timeout and recovers on retry', async () => {
    let discoveryAttempts = 0
    const flakyDiscoveryAuth = new AuthService({
      authMode: 'oidc',
      bridgeToken: 'brg_auth_timeout',
      sessionSecret: 'sec_auth_timeout',
      cookieSecure: false,
      oidc: {
        issuer: 'https://idp.example',
        clientId: 'client_1',
        publicBaseUrl: 'https://xuzhang.agentrouter.top',
      },
      oidcFetchTimeoutMs: 60,
      oidcFetchImpl: (url, init) => {
        const href = String(url)
        if (href.endsWith('/.well-known/openid-configuration')) {
          discoveryAttempts += 1
          if (discoveryAttempts === 1) {
            return new Promise((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => reject(new Error('timeout')), { once: true })
            })
          }
          return Promise.resolve(new Response(JSON.stringify(DISCOVERY_DOC), { status: 200 }))
        }
        // Hanging token endpoint -> must abort cleanly with 401 oidc_token_exchange_failed
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('token_timeout')), { once: true })
        })
      },
    })

    const req = mockReq({ remoteAddress: '127.0.0.1', headers: { Host: 'localhost:3000' } })
    const t0 = Date.now()
    await expect(flakyDiscoveryAuth.buildOidcLoginRedirect(req)).rejects.toMatchObject({
      status: 502,
      code: 'oidc_discovery_failed',
    })
    expect(Date.now() - t0).toBeLessThan(1500)

    // Subsequent concurrent calls coalesce into 1 single discovery request (failure did not poison cache!)
    const [r1, r2] = await Promise.all([
      flakyDiscoveryAuth.buildOidcLoginRedirect(req, '/projects/a'),
      flakyDiscoveryAuth.buildOidcLoginRedirect(req, '/projects/b'),
    ])
    expect(discoveryAttempts).toBe(2)
    expect(r1.returnTo).toBe('/projects/a')
    expect(r2.returnTo).toBe('/projects/b')

    // Hanging token endpoint aborts cleanly within bounded timeout
    const state = new URL(r1.redirectUrl).searchParams.get('state')!
    const txCookie = r1.setCookie.split(';')[0]!
    const cbReq = mockReq({
      remoteAddress: '127.0.0.1',
      headers: { Cookie: txCookie },
    })
    const t1 = Date.now()
    await expect(flakyDiscoveryAuth.handleOidcCallback(cbReq, 'code_1', state)).rejects.toMatchObject({
      status: 401,
      code: 'oidc_token_exchange_failed',
    })
    expect(Date.now() - t1).toBeLessThan(1500)
  })

  it('preserves full auth helper export parity', async () => {
    expect(SESSION_COOKIE_NAME).toBe('ar_session')
    expect(timingSafeTokenMatch('abc', 'abc')).toBe(true)
    expect(timingSafeTokenMatch('abc', 'abd')).toBe(false)
    expect(parseCookies('a=1; b=hello%20world')).toEqual({ a: '1', b: 'hello world' })
    const hashed = await hashPassword('secret-pass-2026')
    expect(await verifyPassword('secret-pass-2026', hashed)).toBe(true)
    expect(await verifyPassword('wrong-pass', hashed)).toBe(false)
    expect(
      isAuthorizedOperator({ subject: 'op_1', name: 'Op', source: 'session_cookie' }, false, ['op_1']),
    ).toBe(true)
    expect(
      isAuthorizedOperator({ subject: 'gst_1', name: 'Guest', source: 'session_cookie' }, true, ['gst_1']),
    ).toBe(false)
  })
})
