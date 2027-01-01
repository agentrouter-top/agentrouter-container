import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose'
import { afterEach, describe, expect, it } from 'vitest'
import { AuthService } from '../server/auth.ts'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import { loadRuntimeConfig } from '../server/config.ts'
import { createContainerRuntimeServer } from '../server/http.ts'
import { startContainerRuntime } from '../server/index.ts'
import { createSandboxStorage } from '../server/storage.ts'
import { ContainerStore } from '../server/store.ts'

async function createTestDatabase(): Promise<{ databaseUrl: string; close: () => Promise<void> }> {
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const rawConn = socketServer.getServerConn()
  const portMatch = rawConn.match(/:(\d+)$/)
  if (!portMatch) throw new Error(`Unexpected PGLiteSocketServer conn: ${rawConn}`)
  const databaseUrl = `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`
  return {
    databaseUrl,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
      if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
      else process.env.PG_POOL_MAX = prevPoolMax
    },
  }
}

function parseVaryTokens(res: Response): string[] {
  return (res.headers.get('vary') ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn().catch(() => {})
  }
})

describe('PR 1: Env-gated CORS (CORS_ALLOWED_ORIGINS) & Cross-origin Customer Bearer Token', () => {
  it(
    'disables CORS completely by default when CORS_ALLOWED_ORIGINS is unset',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-cors-default-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_cors_default',
        AUTH_MODE: 'local_account',
        SSE_POLL_INTERVAL_MS: '60000',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      cleanups.push(() => runtime.close())

      const healthRes = await fetch(`${runtime.baseUrl}/api/health`, {
        headers: { Origin: 'https://aistudio.google.com' },
      })
      expect(healthRes.status).toBe(200)
      expect(healthRes.headers.get('access-control-allow-origin')).toBeNull()
      expect(healthRes.headers.get('access-control-allow-credentials')).toBeNull()

      const meRes = await fetch(`${runtime.baseUrl}/api/container/v1/me`, {
        headers: { Origin: 'https://aistudio.google.com' },
      })
      expect(meRes.status).toBe(200)
      expect(meRes.headers.get('access-control-allow-origin')).toBeNull()
      expect(parseVaryTokens(meRes)).toContain('cookie')
      expect(parseVaryTokens(meRes)).not.toContain('origin')

      const preflightRes = await fetch(`${runtime.baseUrl}/api/health`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://aistudio.google.com' },
      })
      expect(preflightRes.status).not.toBe(204)
      expect(preflightRes.headers.get('access-control-allow-origin')).toBeNull()
    },
  )

  it(
    'enforces exact + safe wildcard CORS origins, rejects evil origins, handles OPTIONS 204, and merges Vary: Origin, Cookie',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-cors-allowlist-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_cors_allow',
        AUTH_MODE: 'local_account',
        CORS_ALLOWED_ORIGINS:
          'https://aistudio.google.com,https://*.ai.studio,https://*.scf.usercontent.goog,http://localhost:*,http://127.0.0.1:*,*',
        SSE_POLL_INTERVAL_MS: '60000',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      cleanups.push(() => runtime.close())

      const allowedOrigins = [
        'https://aistudio.google.com',
        'https://demo.ai.studio',
        'https://nested.demo.ai.studio',
        'https://abc123.scf.usercontent.goog',
        'http://localhost:5173',
        'http://127.0.0.1:4173',
      ]

      for (const origin of allowedOrigins) {
        const res = await fetch(`${runtime.baseUrl}/api/health`, {
          headers: { Origin: origin },
        })
        expect(res.status).toBe(200)
        expect(res.headers.get('access-control-allow-origin')).toBe(origin)
        expect(res.headers.get('access-control-allow-credentials')).toBe('true')
        expect(parseVaryTokens(res)).toContain('origin')
      }

      const rejectedOrigins = [
        'https://evil.example.com',
        'https://ai.studio',
        'https://evil-ai.studio',
        'http://demo.ai.studio',
        'https://demo.ai.studio:8443',
        'https://aistudio.google.com.evil.example',
      ]

      for (const origin of rejectedOrigins) {
        const res = await fetch(`${runtime.baseUrl}/api/health`, {
          headers: { Origin: origin },
        })
        expect(res.status).toBe(200)
        expect(res.headers.get('access-control-allow-origin')).toBeNull()
        expect(res.headers.get('access-control-allow-credentials')).toBeNull()
      }

      const optRes = await fetch(`${runtime.baseUrl}/api/container/v1/me`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://demo.ai.studio',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'Authorization, Content-Type',
        },
      })
      expect(optRes.status).toBe(204)
      expect(optRes.headers.get('access-control-allow-origin')).toBe('https://demo.ai.studio')
      expect(optRes.headers.get('access-control-allow-credentials')).toBe('true')
      expect(optRes.headers.get('access-control-max-age')).toBe('600')
      expect(optRes.headers.get('access-control-allow-methods')).toBe(
        'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS',
      )
      expect(optRes.headers.get('access-control-allow-headers')).toContain('Authorization')
      expect(optRes.headers.get('access-control-allow-headers')).toContain('Last-Event-ID')
      expect(optRes.headers.get('access-control-expose-headers')).toContain('Retry-After')

      // Vary: Origin MUST be merged with Vary: Cookie (and Accept-Encoding if > 1KB) on /me
      const meRes = await fetch(`${runtime.baseUrl}/api/container/v1/me`, {
        headers: { Origin: 'https://demo.ai.studio' },
      })
      expect(meRes.status).toBe(200)
      expect(meRes.headers.get('access-control-allow-origin')).toBe('https://demo.ai.studio')
      const varyTokens = parseVaryTokens(meRes)
      expect(varyTokens).toContain('origin')
      expect(varyTokens).toContain('cookie')
    },
  )

  it(
    'supports cross-origin Bearer session token across guest upgrade, login, /me, /auth/session-token, SSE stream, and strict token isolation',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-bearer-auth-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const BRIDGE_TOKEN = 'brg_bearer_test_01'
      const OPERATOR_TOKEN = 'op_bearer_test_02'
      const ADMIN_TOKEN = 'adm_bearer_test_03'

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN,
        OPERATOR_TOKEN,
        ADMIN_TOKEN,
        AUTH_MODE: 'local_account',
        CORS_ALLOWED_ORIGINS: 'https://*.ai.studio',
        OPERATOR_SUBJECTS: 'loc_operator_bob',
        SSE_POLL_INTERVAL_MS: '60000',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      cleanups.push(() => runtime.close())
      const base = runtime.baseUrl

      // 1. Guest session returns accessToken + works via Authorization: Bearer without Cookie
      const guestRes = await fetch(`${base}/api/container/v1/auth/guest`, {
        method: 'POST',
        headers: { Origin: 'https://app.ai.studio' },
      })
      expect(guestRes.status).toBe(201)
      expect(guestRes.headers.get('set-cookie')).toBeTruthy()
      const guestBody = (await guestRes.json()) as {
        authenticated: boolean
        subject: string
        isGuest: boolean
        accessToken: string
      }
      expect(guestBody.authenticated).toBe(true)
      expect(guestBody.subject).toMatch(/^gst_/)
      expect(guestBody.accessToken).toBeTruthy()

      const guestMeRes = await fetch(`${base}/api/container/v1/me`, {
        headers: { Authorization: `Bearer ${guestBody.accessToken}` },
      })
      expect(guestMeRes.status).toBe(200)
      const guestMe = (await guestMeRes.json()) as {
        authenticated: boolean
        subject: string
        isGuest: boolean
      }
      expect(guestMe).toMatchObject({
        authenticated: true,
        subject: guestBody.subject,
        isGuest: true,
      })

      // 2. Guest -> register via Bearer upgrades without losing identity, returns fresh accessToken
      const regRes = await fetch(`${base}/api/container/v1/auth/register`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${guestBody.accessToken}`,
        },
        body: JSON.stringify({
          username: 'alice_cors',
          password: 'password-1234',
          name: 'Alice CORS',
        }),
      })
      expect(regRes.status).toBe(201)
      const regBody = (await regRes.json()) as {
        authenticated: boolean
        subject: string
        username: string
        isGuest: boolean
        accessToken: string
      }
      expect(regBody.authenticated).toBe(true)
      expect(regBody.subject).toBe(guestBody.subject)
      expect(regBody.isGuest).toBe(false)
      expect(regBody.accessToken).toBeTruthy()

      // 3. Login returns accessToken + works via Bearer on /me and /auth/session-token
      const loginRes = await fetch(`${base}/api/container/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'alice_cors', password: 'password-1234' }),
      })
      expect(loginRes.status).toBe(200)
      const loginBody = (await loginRes.json()) as {
        authenticated: boolean
        subject: string
        accessToken: string
      }
      expect(loginBody.authenticated).toBe(true)
      expect(loginBody.subject).toBe(regBody.subject)
      expect(loginBody.accessToken).toBeTruthy()

      const refreshTokRes = await fetch(`${base}/api/container/v1/auth/session-token`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${loginBody.accessToken}` },
      })
      expect(refreshTokRes.status).toBe(200)
      expect(refreshTokRes.headers.get('cache-control')).toContain('no-store')
      const refreshTok = (await refreshTokRes.json()) as {
        accessToken: string
        expiresInSec: number
        subject: string
        name: string
        authMode: string
      }
      expect(refreshTok).toMatchObject({
        subject: loginBody.subject,
        name: 'Alice CORS',
        authMode: 'local_account',
      })
      expect(refreshTok.expiresInSec).toBeGreaterThan(0)
      expect(refreshTok.accessToken).toBeTruthy()

      // 4. Create project & open SSE stream with Authorization: Bearer + Origin -> CORS headers preserved
      const projRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${refreshTok.accessToken}`,
        },
        body: JSON.stringify({ title: 'Cross-Origin SSE Space' }),
      })
      expect(projRes.status).toBe(201)
      const { project } = (await projRes.json()) as { project: { id: string } }

      const sseAbort = new AbortController()
      const sseRes = await fetch(
        `${base}/api/container/v1/projects/${project.id}/events/stream?afterSeq=0`,
        {
          headers: {
            Authorization: `Bearer ${refreshTok.accessToken}`,
            Origin: 'https://demo.ai.studio',
          },
          signal: sseAbort.signal,
        },
      )
      expect(sseRes.status).toBe(200)
      expect(sseRes.headers.get('content-type')).toContain('text/event-stream')
      expect(sseRes.headers.get('access-control-allow-origin')).toBe('https://demo.ai.studio')
      expect(sseRes.headers.get('access-control-allow-credentials')).toBe('true')
      expect(parseVaryTokens(sseRes)).toContain('origin')

      const reader = sseRes.body!.getReader()
      const decoder = new TextDecoder()
      let sseText = ''
      while (!sseText.includes('event: sse_synced')) {
        const chunk = await reader.read()
        if (chunk.done) break
        sseText += decoder.decode(chunk.value, { stream: true })
      }
      sseAbort.abort()
      expect(sseText).toContain('event: server_hello')
      expect(sseText).toContain('event: sse_synced')

      // 5. Privilege separation: Bridge/Operator/Admin tokens NEVER authenticate as customer
      for (const privToken of [BRIDGE_TOKEN, OPERATOR_TOKEN, ADMIN_TOKEN]) {
        const badCustomerRes = await fetch(`${base}/api/container/v1/auth/session-token`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${privToken}` },
        })
        expect(badCustomerRes.status).toBe(401)
      }

      // Customer bearer CANNOT call bridge or operator endpoints
      const bridgeAttempt = await fetch(`${base}/api/bridge/v1/projects`, {
        headers: { Authorization: `Bearer ${refreshTok.accessToken}` },
      })
      expect(bridgeAttempt.status).toBe(401)

      const opAttempt = await fetch(`${base}/api/operator/v1/fleet/live`, {
        headers: { Authorization: `Bearer ${refreshTok.accessToken}` },
      })
      expect(opAttempt.status).toBe(403)
    },
  )

  it(
    'preserves OIDC JWT verification in oidc mode alongside session_bearer and revokes sid cleanly',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-oidc-bearer-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const { publicKey, privateKey } = await generateKeyPair('RS256')
      const publicJwk = await exportJWK(publicKey)
      publicJwk.kid = 'k1'
      publicJwk.alg = 'RS256'
      publicJwk.use = 'sig'
      const customJwks = createLocalJWKSet({ keys: [publicJwk] })

      const config = loadRuntimeConfig({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_oidc_bearer_01',
        AUTH_MODE: 'oidc',
        OIDC_ISSUER: 'https://issuer.example.test',
        OIDC_AUDIENCE: 'desk-api',
        SESSION_SECRET: 'oidc-test-session-secret',
        SSE_POLL_INTERVAL_MS: '60000',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      const pool = createDatabasePool(config.databaseUrl)
      cleanups.push(() => pool.end())
      await bootstrapSchema(pool)

      const storage = createSandboxStorage(config.storage)
      const store = new ContainerStore({
        pool,
        storage,
        container: config.container,
        authMode: config.authMode,
      })
      const auth = new AuthService({
        authMode: config.authMode,
        bridgeToken: config.bridgeToken,
        sessionSecret: config.sessionSecret,
        cookieSecure: false,
        oidc: config.oidc,
        customJwks,
      })
      const server = createContainerRuntimeServer({ config, store, auth })
      const baseUrl = await server.start()
      cleanups.push(() => server.stop())

      // 1. OIDC JWT still resolves as oidc_bearer
      const jwt = await new SignJWT({ name: 'OIDC User' })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer('https://issuer.example.test')
        .setAudience('desk-api')
        .setSubject('oidc_user_1')
        .setExpirationTime('1h')
        .sign(privateKey)

      const jwtTokRes = await fetch(`${baseUrl}/api/container/v1/auth/session-token`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}` },
      })
      expect(jwtTokRes.status).toBe(200)
      const exchanged = (await jwtTokRes.json()) as {
        accessToken: string
        subject: string
        authMode: string
      }
      expect(exchanged.subject).toBe('oidc_user_1')
      expect(exchanged.authMode).toBe('oidc')

      // 2. Exchanged HMAC session_bearer works in oidc mode too
      const meRes = await fetch(`${baseUrl}/api/container/v1/me`, {
        headers: { Authorization: `Bearer ${exchanged.accessToken}` },
      })
      expect(meRes.status).toBe(200)
      const me = (await meRes.json()) as { authenticated: boolean; subject: string }
      expect(me).toMatchObject({ authenticated: true, subject: 'oidc_user_1' })

      // 3. Revoked sid blocks session_bearer
      const sidToken = auth.createSessionToken('oidc_user_1', 'OIDC User', 3600, 'sid_revoked_1')
      auth.revokeSessionId('sid_revoked_1')
      const revokedRes = await fetch(`${baseUrl}/api/container/v1/auth/session-token`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sidToken}` },
      })
      expect(revokedRes.status).toBe(401)
    },
  )
})
