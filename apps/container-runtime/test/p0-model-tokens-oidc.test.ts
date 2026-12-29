import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { afterEach, describe, expect, it } from 'vitest'
import { BID_DELIVERY_RECIPE_V1 } from '@agentrouter-top/container-protocol'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import { sanitizeOidcReturnTo } from '../server/domains/auth/oidc-helpers.ts'
import { startContainerRuntime } from '../server/index.ts'

async function createTestDatabase() {
  const externalUrl = process.env.TEST_DATABASE_URL?.trim()
  if (externalUrl) {
    const pool = createDatabasePool(externalUrl)
    await bootstrapSchema(pool)
    await pool.query(`TRUNCATE TABLE local_accounts, container_config CASCADE`)
    await pool.end()
    return { databaseUrl: externalUrl, close: async () => {} }
  }
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const portMatch = socketServer.getServerConn().match(/:(\d+)$/)
  if (!portMatch) throw new Error('Unexpected PGLiteSocketServer conn')
  return {
    databaseUrl: `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
      if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
      else process.env.PG_POOL_MAX = prevPoolMax
    },
  }
}

function getSetCookies(res: Response): string[] {
  const hdrs = res.headers as Headers & { getSetCookie?: () => string[] }
  if (typeof hdrs.getSetCookie === 'function') return hdrs.getSetCookie()
  const single = res.headers.get('set-cookie')
  return single ? [single] : []
}

function extractCookie(setCookies: string[], name: string): string {
  const found = setCookies.find((c) => c.startsWith(`${name}=`))
  if (!found) throw new Error(`Missing Set-Cookie for ${name}: ${setCookies.join(' | ')}`)
  return found.split(';')[0]!
}

async function startStubOidcProvider() {
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const jwk = await exportJWK(publicKey)
  jwk.kid = 'stub-oidc-key-1'
  jwk.alg = 'RS256'
  jwk.use = 'sig'

  let issuer = ''
  const server = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', issuer)
    if (req.method === 'GET' && reqUrl.pathname === '/.well-known/openid-configuration') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
        }),
      )
      return
    }
    if (req.method === 'GET' && reqUrl.pathname === '/jwks') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ keys: [jwk] }))
      return
    }
    if (req.method === 'POST' && reqUrl.pathname === '/token') {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'))
      if ((form.get('code') ?? '') === 'fail_exchange') {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'invalid_grant' }))
        return
      }
      const idToken = await new SignJWT({
        sub: 'oidc_user_1',
        name: 'OIDC Customer',
        email: 'oidc@example.com',
      })
        .setProtectedHeader({ alg: 'RS256', kid: jwk.kid })
        .setIssuer(issuer)
        .setAudience('test-client-id')
        .setIssuedAt()
        .setExpirationTime('10m')
        .sign(privateKey)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ id_token: idToken, token_type: 'Bearer' }))
      return
    }
    res.writeHead(404)
    res.end('not found')
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as AddressInfo
  issuer = `http://127.0.0.1:${port}`
  return {
    issuer,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

describe('P0 Security & Funnel: Model Tokens Guest Block + OIDC returnTo & Error UX', () => {
  it('blocks unauthenticated guests and regular customers from extracting shared MODEL_API_KEY', async () => {
    const db = await createTestDatabase()
    cleanups.push(() => db.close())
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-p0-sec-model-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const enabledManifest = {
      ...BID_DELIVERY_RECIPE_V1,
      id: 'model-sec-test-v1',
      primitives: BID_DELIVERY_RECIPE_V1.primitives.map((p) =>
        p.id === 'model_compute' ? { ...p, enabled: true } : p,
      ),
    }
    const secretKey = 'sk-upstream-shared-billing-key-999'
    const rt = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      AUTH_MODE: 'local_account',
      BRIDGE_TOKEN: 'brg_model_sec',
      OPERATOR_TOKEN: 'op_model_sec',
      ADMIN_TOKEN: 'adm_model_sec',
      OPERATOR_SUBJECTS: 'op_alice',
      CONTAINER_DEFINITION_JSON: JSON.stringify(enabledManifest),
      MODEL_GATEWAY_URL: 'https://models.example/v1',
      MODEL_API_KEY: secretKey,
      MODEL_ALLOWED_MODELS: 'gpt-5.4',
    })
    cleanups.push(() => rt.close())

    // 1. Unauthenticated -> 401
    const unauth = await fetch(`${rt.baseUrl}/api/container/v1/model-tokens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.4' }),
    })
    expect(unauth.status).toBe(401)
    expect(await unauth.text()).not.toContain(secretKey)

    // 2. Anonymous guest session via POST /auth/guest -> 403 guest_model_token_forbidden
    const guestRes = await fetch(`${rt.baseUrl}/api/container/v1/auth/guest`, { method: 'POST' })
    expect(guestRes.status).toBe(201)
    const guestCookie = extractCookie(getSetCookies(guestRes), 'ar_session')

    const guestTokenRes = await fetch(`${rt.baseUrl}/api/container/v1/model-tokens`, {
      method: 'POST',
      headers: { Cookie: guestCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.4' }),
    })
    expect(guestTokenRes.status).toBe(403)
    const guestBody = await guestTokenRes.text()
    expect(guestBody).not.toContain(secretKey)
    expect((JSON.parse(guestBody) as { error: { code: string } }).error.code).toBe(
      'guest_model_token_forbidden',
    )

    // 3. Regular registered customer -> 403 model_token_operator_required
    const regRes = await fetch(`${rt.baseUrl}/api/container/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'cust_regular', password: 'password1234', name: 'Regular' }),
    })
    expect(regRes.status).toBe(201)
    const custCookie = extractCookie(getSetCookies(regRes), 'ar_session')

    const custTokenRes = await fetch(`${rt.baseUrl}/api/container/v1/model-tokens`, {
      method: 'POST',
      headers: { Cookie: custCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.4' }),
    })
    expect(custTokenRes.status).toBe(403)
    const custBody = await custTokenRes.text()
    expect(custBody).not.toContain(secretKey)
    expect((JSON.parse(custBody) as { error: { code: string } }).error.code).toBe(
      'model_token_operator_required',
    )

    // 4. Bridge, Operator, and Admin tokens succeed with Cache-Control: no-store
    const privilegedHeaders: Array<Record<string, string>> = [
      { Authorization: 'Bearer brg_model_sec' },
      { 'X-Operator-Token': 'op_model_sec' },
      { 'X-Admin-Token': 'adm_model_sec' },
    ]
    for (const hdrs of privilegedHeaders) {
      const ok = await fetch(`${rt.baseUrl}/api/container/v1/model-tokens`, {
        method: 'POST',
        headers: { ...hdrs, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-5.4' }),
      })
      expect(ok.status).toBe(200)
      expect(ok.headers.get('cache-control')).toBe('no-store')
      expect(((await ok.json()) as { apiKey: string }).apiKey).toBe(secretKey)
    }

    // 5. Non-OIDC runtime still returns 400 oidc_login_unavailable on OIDC callback
    const nonOidcCb = await fetch(`${rt.baseUrl}/api/container/v1/auth/oidc/callback`, {
      redirect: 'manual',
    })
    expect(nonOidcCb.status).toBe(400)
    expect(((await nonOidcCb.json()) as { error: { code: string } }).error.code).toBe(
      'oidc_login_unavailable',
    )
  })

  it('preserves validated relative OIDC returnTo, blocks open redirects, and redirects errors cleanly', async () => {
    expect(sanitizeOidcReturnTo('/projects/prj_1?tab=canvas&v=2#sec1')).toBe(
      '/projects/prj_1?tab=canvas&v=2#sec1',
    )
    for (const bad of [
      '',
      'https://evil.example/steal',
      'http://evil.example',
      '//evil.example/path',
      '/\\evil.example',
      'javascript:alert(1)',
      '/projects/p\r\nSet-Cookie: a=1',
      '/api/container/v1/auth/oidc/login',
      '/api/container/v1/auth/oidc/callback?code=1',
      `/${'a'.repeat(1100)}`,
    ]) {
      expect(sanitizeOidcReturnTo(bad)).toBe('/')
    }

    const db = await createTestDatabase()
    cleanups.push(() => db.close())
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-p0-sec-oidc-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
    const idp = await startStubOidcProvider()
    cleanups.push(() => idp.close())

    const rt = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      AUTH_MODE: 'oidc',
      OIDC_ISSUER: idp.issuer,
      OIDC_CLIENT_ID: 'test-client-id',
      OIDC_AUDIENCE: 'test-client-id',
      BRIDGE_TOKEN: 'brg_oidc_sec',
    })
    cleanups.push(() => rt.close())

    // 1. Valid relative returnTo preserved end-to-end
    const targetPath = '/projects/prj_42?tab=canvas#top'
    const loginRes = await fetch(
      `${rt.baseUrl}/api/container/v1/auth/oidc/login?returnTo=${encodeURIComponent(targetPath)}`,
      { redirect: 'manual' },
    )
    expect(loginRes.status).toBe(302)
    expect(loginRes.headers.get('cache-control')).toBe('no-store')
    const state = new URL(loginRes.headers.get('location')!).searchParams.get('state')!
    const txCookie = extractCookie(getSetCookies(loginRes), 'ar_oidc_tx')

    const cbOk = await fetch(
      `${rt.baseUrl}/api/container/v1/auth/oidc/callback?code=valid_code&state=${encodeURIComponent(state)}`,
      { headers: { Cookie: txCookie }, redirect: 'manual' },
    )
    expect(cbOk.status).toBe(302)
    expect(cbOk.headers.get('location')).toBe(targetPath)
    expect(cbOk.headers.get('cache-control')).toBe('no-store')
    const cbCookies = getSetCookies(cbOk)
    const sessionCookie = extractCookie(cbCookies, 'ar_session')
    expect(cbCookies.some((c) => c.startsWith('ar_oidc_tx=') && c.includes('Max-Age=0'))).toBe(true)

    const meRes = await fetch(`${rt.baseUrl}/api/container/v1/me`, {
      headers: { Cookie: sessionCookie },
    })
    expect(meRes.status).toBe(200)
    expect((await meRes.json()) as { subject: string }).toMatchObject({
      authenticated: true,
      subject: 'oidc_user_1',
    })

    // 2. Open-redirect attempt sanitized to '/'
    const evilLogin = await fetch(
      `${rt.baseUrl}/api/container/v1/auth/oidc/login?returnTo=${encodeURIComponent('https://evil.example/phish')}`,
      { redirect: 'manual' },
    )
    const evilState = new URL(evilLogin.headers.get('location')!).searchParams.get('state')!
    const evilTx = extractCookie(getSetCookies(evilLogin), 'ar_oidc_tx')
    const evilCb = await fetch(
      `${rt.baseUrl}/api/container/v1/auth/oidc/callback?code=valid_code&state=${encodeURIComponent(evilState)}`,
      { headers: { Cookie: evilTx }, redirect: 'manual' },
    )
    expect(evilCb.status).toBe(302)
    expect(evilCb.headers.get('location')).toBe('/')

    // 3. Error UX: cancel, missing params, expired/mismatched state, and failed token exchange -> 302 /?auth_error=...
    const cancelCb = await fetch(
      `${rt.baseUrl}/api/container/v1/auth/oidc/callback?error=access_denied&state=${encodeURIComponent(state)}`,
      { headers: { Cookie: txCookie }, redirect: 'manual' },
    )
    expect(cancelCb.status).toBe(302)
    expect(cancelCb.headers.get('location')).toBe('/?auth_error=oidc_cancelled')
    expect(
      getSetCookies(cancelCb).some((c) => c.startsWith('ar_oidc_tx=') && c.includes('Max-Age=0')),
    ).toBe(true)

    const missingCb = await fetch(`${rt.baseUrl}/api/container/v1/auth/oidc/callback`, {
      redirect: 'manual',
    })
    expect(missingCb.status).toBe(302)
    expect(missingCb.headers.get('location')).toBe('/?auth_error=oidc_invalid_callback')

    const badStateCb = await fetch(
      `${rt.baseUrl}/api/container/v1/auth/oidc/callback?code=valid_code&state=tampered_state`,
      { headers: { Cookie: txCookie }, redirect: 'manual' },
    )
    expect(badStateCb.status).toBe(302)
    expect(badStateCb.headers.get('location')).toBe('/?auth_error=oidc_state_expired')

    const failExchangeCb = await fetch(
      `${rt.baseUrl}/api/container/v1/auth/oidc/callback?code=fail_exchange&state=${encodeURIComponent(state)}`,
      { headers: { Cookie: txCookie }, redirect: 'manual' },
    )
    expect(failExchangeCb.status).toBe(302)
    expect(failExchangeCb.headers.get('location')).toBe('/?auth_error=oidc_login_failed')
  })
})
