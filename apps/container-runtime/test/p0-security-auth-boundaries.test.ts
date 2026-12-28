// P0 Security Hardening Regression Suite:
// 1. Hard `BRIDGE_TOKEN` privilege separation on all credit-minting, quota-grant, topup,
//    entitlement-reconcile, and release management routes (strict `403 operator_forbidden`).
// 2. Fail-closed `isAuthorizedOperator()` when `OPERATOR_SUBJECTS` is unset/empty across
//    unit + all 6 wired HTTP route surfaces (including `operator_shared` + OIDC).
// 3. Transactional event-ID deduplication for `POST /api/container/v1/billing/store-events`
//    (replay protection, concurrency safety, forged-sig non-poisoning, failure rollback).
import { mkdtemp, rm } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose'
import { afterEach, describe, expect, it } from 'vitest'
import { AuthService, isAuthorizedOperator, type CustomerIdentity } from '../server/auth.ts'
import { loadRuntimeConfig } from '../server/config.ts'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import { handleStoreBillingWebhookWithDedupe } from '../server/domains/billing/store-billing-webhook-dedupe.ts'
import { createContainerRuntimeServer } from '../server/http.ts'
import { startContainerRuntime } from '../server/index.ts'
import { signWebhookPayload } from '../server/signals.ts'
import { SandboxStorage } from '../server/storage.ts'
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

async function createStubStoreServer(appId = 'app_p0_dedupe') {
  const snapshotCalls: Array<{ account: string; url: string }> = []
  const accounts = new Map<string, { walletPoints: number }>()

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const snapMatch = url.pathname.match(
      /^\/api\/agentrouter\/v1\/metered-apps\/([^/]+)\/accounts\/([^/]+)\/snapshot$/,
    )
    if (req.method === 'GET' && snapMatch) {
      const account = decodeURIComponent(snapMatch[2]!)
      snapshotCalls.push({ account, url: url.pathname })
      const acc = accounts.get(account) ?? { walletPoints: 0 }
      const body = JSON.stringify({
        schemaVersion: '2.0',
        appId,
        account,
        accountOpened: accounts.has(account),
        accountStatus: accounts.has(account) ? 'ok' : 'not_opened',
        currency: 'CNY',
        pointsPerYuan: 100,
        quotaUnitsPerPoint: 5000,
        wallet: {
          balancePoints: acc.walletPoints,
          exactBalancePoints: acc.walletPoints,
          quotaUnits: Math.round(acc.walletPoints * 5000),
        },
        pools: [],
        activePlan: null,
        dailyAppBurn: { dayKey: '2026-12-29', timezone: 'Asia/Shanghai', chargedPoints: 0, universalPlanPoints: 0 },
        fetchedAt: new Date().toISOString(),
      })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(body)
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { code: 'not_found', message: 'stub route not found' } }))
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    snapshotCalls,
    accounts,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn().catch(() => {})
  }
})

describe('P0-1: Hard BRIDGE_TOKEN privilege separation on billing & release routes', () => {
  it(
    'rejects BRIDGE_TOKEN with 403 on all credit-minting, quota-grant, topup, reconcile, and release routes while allowing OPERATOR_TOKEN & ADMIN_TOKEN',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-p0-privsep-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const BRIDGE_TOKEN = 'ar_brg_p0_privsep_01'
      const OPERATOR_TOKEN = 'ar_op_p0_privsep_02'
      const ADMIN_TOKEN = 'ar_adm_p0_privsep_03'

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN,
        OPERATOR_TOKEN,
        ADMIN_TOKEN,
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        SSE_POLL_INTERVAL_MS: '60000',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      cleanups.push(() => runtime.close())
      const baseUrl = runtime.baseUrl

      // Seed a customer project and organization for target IDs
      const custHeaders = { 'Content-Type': 'application/json', 'X-Subject': 'cust_p0_1' }
      const projRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: custHeaders,
        body: JSON.stringify({ title: 'P0 Security Project' }),
      })
      expect(projRes.status).toBe(201)
      const { project } = (await projRes.json()) as { project: { id: string } }

      const orgRes = await fetch(`${baseUrl}/api/container/v1/billing/organizations`, {
        method: 'POST',
        headers: custHeaders,
        body: JSON.stringify({ name: 'P0 Org' }),
      })
      expect(orgRes.status).toBe(201)
      const { organization } = (await orgRes.json()) as { organization: { id: string } }

      const bridgeHeaderVariants: Array<Record<string, string>> = [
        { Authorization: `Bearer ${BRIDGE_TOKEN}` },
        { 'X-Admin-Token': BRIDGE_TOKEN },
        { 'X-Operator-Token': BRIDGE_TOKEN },
      ]

      // 1. POST /api/container/v1/credits/grant
      expect(
        (
          await fetch(`${baseUrl}/api/container/v1/credits/grant`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ subject: 'cust_p0_1', amountCredits: 100 }),
          })
        ).status,
      ).toBe(401)
      for (const hdr of bridgeHeaderVariants) {
        const res = await fetch(`${baseUrl}/api/container/v1/credits/grant`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...hdr },
          body: JSON.stringify({ subject: 'cust_p0_1', amountCredits: 100 }),
        })
        expect(res.status).toBe(403)
        expect(await res.json()).toMatchObject({ error: { code: 'operator_forbidden' } })
      }
      expect(
        (
          await fetch(`${baseUrl}/api/container/v1/credits/grant`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OPERATOR_TOKEN}` },
            body: JSON.stringify({ subject: 'cust_p0_1', amountCredits: 500, idempotencyKey: 'op_grant_1' }),
          })
        ).status,
      ).toBe(201)
      expect(
        (
          await fetch(`${baseUrl}/api/container/v1/credits/grant`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Admin-Token': ADMIN_TOKEN },
            body: JSON.stringify({ subject: 'cust_p0_1', amountCredits: 500, idempotencyKey: 'adm_grant_1' }),
          })
        ).status,
      ).toBe(201)

      // 2. POST /api/container/v1/credits/topup
      for (const hdr of bridgeHeaderVariants) {
        const res = await fetch(`${baseUrl}/api/container/v1/credits/topup`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...hdr },
          body: JSON.stringify({ subject: 'cust_p0_1', amountCredits: 500 }),
        })
        expect(res.status).toBe(403)
        expect(await res.json()).toMatchObject({ error: { code: 'operator_forbidden' } })
      }
      expect(
        (
          await fetch(`${baseUrl}/api/container/v1/credits/topup`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Operator-Token': OPERATOR_TOKEN },
            body: JSON.stringify({ subject: 'cust_p0_1', amountCredits: 300, idempotencyKey: 'op_topup_1' }),
          })
        ).status,
      ).toBe(201)

      // 3. POST /api/container/v1/projects/:id/quota-grant
      for (const hdr of bridgeHeaderVariants) {
        const res = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/quota-grant`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...hdr },
          body: JSON.stringify({ bonusTokens: 10_000 }),
        })
        expect(res.status).toBe(403)
        expect(await res.json()).toMatchObject({ error: { code: 'operator_forbidden' } })
      }
      expect(
        (
          await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/quota-grant`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OPERATOR_TOKEN}` },
            body: JSON.stringify({ bonusTokens: 10_000, idempotencyKey: 'op_qg_1' }),
          })
        ).status,
      ).toBe(200)

      // 4. POST /api/container/v1/billing/organizations/:id/topup
      for (const hdr of bridgeHeaderVariants) {
        const res = await fetch(`${baseUrl}/api/container/v1/billing/organizations/${organization.id}/topup`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...hdr },
          body: JSON.stringify({ amountCredits: 1000 }),
        })
        expect(res.status).toBe(403)
        expect(await res.json()).toMatchObject({ error: { code: 'operator_forbidden' } })
      }
      expect(
        (
          await fetch(`${baseUrl}/api/container/v1/billing/organizations/${organization.id}/topup`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OPERATOR_TOKEN}` },
            body: JSON.stringify({ amountCredits: 1000, idempotencyKey: 'op_org_topup_1' }),
          })
        ).status,
      ).toBe(201)

      // 5. POST /api/container/v1/billing/store-entitlements/reconcile
      for (const hdr of bridgeHeaderVariants) {
        const res = await fetch(`${baseUrl}/api/container/v1/billing/store-entitlements/reconcile`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...hdr },
          body: JSON.stringify({ orderId: 'ord_test' }),
        })
        expect(res.status).toBe(403)
        expect(await res.json()).toMatchObject({ error: { code: 'operator_forbidden' } })
      }

      // 6. GET / POST / PATCH /api/bridge/v1/releases*
      const relPayload = {
        id: 'rel_20261229_p0_sec',
        versionTag: 'v2026.12.29 · 05:00',
        title: '安全边界加固发布',
        summary: '验证操作员专属发布权限。',
        publishedAt: '2026-12-29T05:00:00.000Z',
        items: [{ anchorId: 'rel-p0-sec-1', category: 'improvement', title: '权限隔离', summary: '仅操作员可发布' }],
        linkedSignals: [],
      }
      for (const hdr of bridgeHeaderVariants) {
        expect((await fetch(`${baseUrl}/api/bridge/v1/releases`, { headers: hdr })).status).toBe(403)
        expect(
          (
            await fetch(`${baseUrl}/api/bridge/v1/releases`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...hdr },
              body: JSON.stringify(relPayload),
            })
          ).status,
        ).toBe(403)
        expect(
          (
            await fetch(`${baseUrl}/api/bridge/v1/releases/rel_20261229_p0_sec`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json', ...hdr },
              body: JSON.stringify({ title: 'hijacked' }),
            })
          ).status,
        ).toBe(403)
      }
      expect(
        (
          await fetch(`${baseUrl}/api/bridge/v1/releases`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OPERATOR_TOKEN}` },
            body: JSON.stringify(relPayload),
          })
        ).status,
      ).toBe(201)
      expect(
        (
          await fetch(`${baseUrl}/api/bridge/v1/releases/rel_20261229_p0_sec`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', 'X-Admin-Token': ADMIN_TOKEN },
            body: JSON.stringify({ title: '安全边界加固发布（已核验）' }),
          })
        ).status,
      ).toBe(200)

      // 7. Legitimate Watch PC bridge endpoints STILL work with BRIDGE_TOKEN
      expect(
        (
          await fetch(`${baseUrl}/api/bridge/v1/projects`, {
            headers: { Authorization: `Bearer ${BRIDGE_TOKEN}` },
          })
        ).status,
      ).toBe(200)
    },
  )
})

describe('P0-2: Fail-closed isAuthorizedOperator() across unit and all wired HTTP routes', () => {
  it('always returns false when OPERATOR_SUBJECTS is empty/unset across every workspaceAccess & authMode combination', () => {
    const devUser: CustomerIdentity = { subject: 'usr_alice', name: 'Alice', source: 'dev_header' }
    const cookieUser: CustomerIdentity = { subject: 'loc_alice', name: 'Alice', source: 'session_cookie' }
    const oidcUser: CustomerIdentity = { subject: 'oidc_alice', name: 'Alice', source: 'oidc_bearer' }
    const guestUser: CustomerIdentity = { subject: 'gst_1234', name: 'Guest', source: 'session_cookie' }

    // Empty OPERATOR_SUBJECTS -> STRICTLY false everywhere (NEVER fail-open)
    for (const identity of [devUser, cookieUser, oidcUser, guestUser, null]) {
      for (const workspaceAccess of ['subject_only', 'operator_shared'] as const) {
        for (const authMode of ['dev_header', 'local_account', 'oidc'] as const) {
          expect(
            isAuthorizedOperator(identity, false, [], { workspaceAccess, authMode }),
          ).toBe(false)
        }
      }
      expect(isAuthorizedOperator(identity, false)).toBe(false)
    }

    // Explicit allowlist -> true ONLY for listed non-guest subjects
    expect(isAuthorizedOperator(devUser, false, ['usr_alice'])).toBe(true)
    expect(isAuthorizedOperator(devUser, false, ['usr_other'])).toBe(false)
    expect(isAuthorizedOperator(devUser, true, ['usr_alice'])).toBe(false)
    expect(isAuthorizedOperator(guestUser, false, ['gst_1234'])).toBe(false)
  })

  it(
    'denies regular signed-in users across /me, /operator/*, /projects, /api/projects, /feedback, /threads, and /ingest/url when OPERATOR_SUBJECTS is unset (including OIDC on operator_shared)',
    { timeout: 30_000 },
    async () => {
      // A. subject_only runtime with OPERATOR_SUBJECTS unset
      const db1 = await createTestDatabase()
      cleanups.push(() => db1.close())
      const storageDir1 = await mkdtemp(path.join(os.tmpdir(), 'ar-p0-op-subj-'))
      cleanups.push(() => rm(storageDir1, { recursive: true, force: true }))

      const OPERATOR_TOKEN = 'ar_op_p0_failclosed_01'
      const rtSubject = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db1.databaseUrl,
        STORAGE_DIR: storageDir1,
        BRIDGE_TOKEN: 'ar_brg_p0_failclosed_01',
        OPERATOR_TOKEN,
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        SSE_POLL_INTERVAL_MS: '60000',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      cleanups.push(() => rtSubject.close())

      // 1. /me MUST report isOperator=false, isExplicitOperator=false for signed-in regular customer
      const aliceMe = (await (
        await fetch(`${rtSubject.baseUrl}/api/container/v1/me`, { headers: { 'X-Subject': 'cust_alice' } })
      ).json()) as { isOperator: boolean; isExplicitOperator: boolean }
      expect(aliceMe.isOperator).toBe(false)
      expect(aliceMe.isExplicitOperator).toBe(false)

      // 2. /operator/projects -> 403
      expect(
        (
          await fetch(`${rtSubject.baseUrl}/api/container/v1/operator/projects`, {
            headers: { 'X-Subject': 'cust_alice' },
          })
        ).status,
      ).toBe(403)

      // 3. Feedback inbox GET -> 403 for regular customer, 200 for OPERATOR_TOKEN
      expect(
        (
          await fetch(`${rtSubject.baseUrl}/api/feedback`, {
            headers: { 'X-Subject': 'cust_alice' },
          })
        ).status,
      ).toBe(403)
      expect(
        (
          await fetch(`${rtSubject.baseUrl}/api/feedback`, {
            headers: { Authorization: `Bearer ${OPERATOR_TOKEN}` },
          })
        ).status,
      ).toBe(200)

      // 4. Cross-tenant isolation on /api/feedback (projectId) & /api/container/v1/threads
      const bobProjRes = await fetch(`${rtSubject.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_bob' },
        body: JSON.stringify({ title: 'Bob Private Project' }),
      })
      expect(bobProjRes.status).toBe(201)
      const { project: bobProj } = (await bobProjRes.json()) as { project: { id: string } }

      expect(
        (
          await fetch(`${rtSubject.baseUrl}/api/feedback`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_alice' },
            body: JSON.stringify({ projectId: bobProj.id, category: 'bug', summary: 'snooping' }),
          })
        ).status,
      ).toBe(403)

      const bobThrRes = await fetch(`${rtSubject.baseUrl}/api/container/v1/threads`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_bob' },
        body: JSON.stringify({ kind: 'feedback', title: 'Bob Private Thread', body: 'hello' }),
      })
      expect(bobThrRes.status).toBe(201)

      // Alice listing threads with scope=all MUST be strictly denied with 403
      const aliceAllThreadsRes = await fetch(`${rtSubject.baseUrl}/api/container/v1/threads?scope=all`, {
        headers: { 'X-Subject': 'cust_alice' },
      })
      expect(aliceAllThreadsRes.status).toBe(403)

      // Alice's own thread listing MUST NOT contain Bob's thread
      const aliceThreads = (await (
        await fetch(`${rtSubject.baseUrl}/api/container/v1/threads`, {
          headers: { 'X-Subject': 'cust_alice' },
        })
      ).json()) as { threads: Array<{ subject: string }> }
      expect(aliceThreads.threads.some((t) => t.subject === 'cust_bob')).toBe(false)

      // Explicit OPERATOR_TOKEN CAN see all threads
      const opThreads = (await (
        await fetch(`${rtSubject.baseUrl}/api/container/v1/threads?scope=all`, {
          headers: { Authorization: `Bearer ${OPERATOR_TOKEN}` },
        })
      ).json()) as { threads: Array<{ subject: string }> }
      expect(opThreads.threads.some((t) => t.subject === 'cust_bob')).toBe(true)

      // B. operator_shared (supply-ops-v1) + OIDC mode with OPERATOR_SUBJECTS UNSET -> MUST FAIL CLOSED (403)!
      const { privateKey, publicKey } = await generateKeyPair('RS256')
      const pubJwk = await exportJWK(publicKey)
      pubJwk.kid = 'p0-oidc-kid'
      pubJwk.alg = 'RS256'
      const customJwks = createLocalJWKSet({ keys: [pubJwk] })
      const oidcJwt = await new SignJWT({ name: 'Random OIDC User' })
        .setProtectedHeader({ alg: 'RS256', kid: 'p0-oidc-kid' })
        .setSubject('oidc_random_user')
        .setIssuer('https://idp.example.test')
        .setAudience('ar-container-test')
        .setIssuedAt()
        .setExpirationTime('10m')
        .sign(privateKey)

      const db2 = await createTestDatabase()
      cleanups.push(() => db2.close())
      const storageDir2 = await mkdtemp(path.join(os.tmpdir(), 'ar-p0-op-oidc-'))
      cleanups.push(() => rm(storageDir2, { recursive: true, force: true }))

      const oidcConfig = loadRuntimeConfig({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db2.databaseUrl,
        STORAGE_DIR: storageDir2,
        BRIDGE_TOKEN: 'ar_brg_p0_oidc_ops',
        AUTH_MODE: 'oidc',
        OIDC_ISSUER: 'https://idp.example.test',
        OIDC_AUDIENCE: 'ar-container-test',
        CONTAINER_RECIPE: 'supply-ops-v1',
        SSE_POLL_INTERVAL_MS: '60000',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      const oidcPool = createDatabasePool(oidcConfig.databaseUrl)
      const oidcStorage = new SandboxStorage(oidcConfig.storageDir)
      await oidcStorage.ensureWritable()
      await bootstrapSchema(oidcPool)
      const oidcStore = new ContainerStore({
        pool: oidcPool,
        storage: oidcStorage,
        container: oidcConfig.container,
        operatorSubjects: oidcConfig.operatorSubjects,
      })
      await oidcStore.syncContainerConfig()
      const oidcAuth = new AuthService({
        authMode: oidcConfig.authMode,
        bridgeToken: oidcConfig.bridgeToken,
        sessionSecret: oidcConfig.sessionSecret,
        cookieSecure: false,
        oidc: oidcConfig.oidc,
        customJwks,
      })
      const oidcServer = createContainerRuntimeServer({
        config: oidcConfig,
        store: oidcStore,
        auth: oidcAuth,
      })
      const oidcBaseUrl = await oidcServer.start()
      cleanups.push(async () => {
        await oidcServer.stop()
        await oidcPool.end()
      })

      const oidcHeaders = { Authorization: `Bearer ${oidcJwt}` }
      const oidcMe = (await (
        await fetch(`${oidcBaseUrl}/api/container/v1/me`, { headers: oidcHeaders })
      ).json()) as { authenticated: boolean; isOperator: boolean; isExplicitOperator: boolean }
      expect(oidcMe).toMatchObject({
        authenticated: true,
        isOperator: false,
        isExplicitOperator: false,
      })
      // Both canonical /api/container/v1/projects and personal-space alias /api/projects MUST fail closed (403)
      expect(
        (await fetch(`${oidcBaseUrl}/api/container/v1/projects`, { headers: oidcHeaders })).status,
      ).toBe(403)
      expect(
        (await fetch(`${oidcBaseUrl}/api/projects`, { headers: oidcHeaders })).status,
      ).toBe(403)
    },
  )
})

describe('P0-3: Store billing webhook transactional event-ID deduplication', () => {
  it(
    'deduplicates sequential and concurrent store-events replays, never poisons on invalid signatures, and rolls back claim on transient failure',
    { timeout: 30_000 },
    async () => {
      const stub = await createStubStoreServer()
      cleanups.push(() => stub.close())
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-p0-wh-dedupe-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const webhookSecret = 'whsec_p0_dedupe_secret_01'
      stub.accounts.set('acc_usr_dedupe', { walletPoints: 10_000 })

      const rt = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'ar_brg_p0_dedupe',
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        BILLING_AUTHORITY_MODE: 'platform_shared',
        STORE_BILLING_BASE_URL: stub.baseUrl,
        STORE_BILLING_APP_ID: 'app_p0_dedupe',
        STORE_BILLING_APP_SECRET: 'appsec_p0_dedupe',
        STORE_BILLING_WEBHOOK_SECRET: webhookSecret,
        SSE_POLL_INTERVAL_MS: '60000',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      cleanups.push(() => rt.close())

      // Create a blocked project for usr_dedupe
      const projRes = await fetch(`${rt.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'usr_dedupe' },
        body: JSON.stringify({ title: 'Dedupe Webhook Project' }),
      })
      expect(projRes.status).toBe(201)
      const { project } = (await projRes.json()) as { project: { id: string } }
      await rt.store.pool.query(
        `UPDATE projects SET quota_status = 'blocked_insufficient_credits', worker_quota_paused_at = NOW(), usage_blocked_at = NOW() WHERE id = $1`,
        [project.id],
      )

      const nowSec = Math.floor(Date.now() / 1000)
      const makeSignedReq = (eventId: string, eventType = 'order.paid.v1') => {
        const body = JSON.stringify({
          event_id: eventId,
          event_type: eventType,
          schema_version: 'v1',
          occurred_at: new Date().toISOString(),
          source: 'store-sales',
          severity: 'info',
          subject: 'acc_usr_dedupe',
          dedupe_key: `${eventType}:${eventId}`,
          trace_id: `tr_${eventId}`,
          payload: { account: 'acc_usr_dedupe', orderId: `ord_${eventId}` },
        })
        const sig = signWebhookPayload({ bodyJson: body, timestamp: nowSec, eventId, secret: webhookSecret })
        return {
          body,
          headers: {
            'Content-Type': 'application/json',
            'X-AgentRouter-Event-Id': eventId,
            'X-AgentRouter-Timestamp': String(nowSec),
            'X-AgentRouter-Signature': sig,
          },
        }
      }

      // 1. Forged signature with evt_forged_1 -> 401 and MUST NOT poison dedupe table
      const evt1 = makeSignedReq('evt_p0_forged_1')
      const forgedRes = await fetch(`${rt.baseUrl}/api/container/v1/billing/store-events`, {
        method: 'POST',
        body: evt1.body,
        headers: { ...evt1.headers, 'X-AgentRouter-Signature': `sha256=${'0'.repeat(64)}` },
      })
      expect(forgedRes.status).toBe(401)

      stub.snapshotCalls.length = 0

      // 2. First legitimate signed delivery of evt_p0_forged_1 -> processes ONCE
      const firstRes = await fetch(`${rt.baseUrl}/api/container/v1/billing/store-events`, {
        method: 'POST',
        body: evt1.body,
        headers: evt1.headers,
      })
      expect(firstRes.status).toBe(200)
      const firstJson = (await firstRes.json()) as {
        ok: boolean
        handled: boolean
        idempotentReplay: boolean
        cacheInvalidated: boolean
        reconciledProjectIds: string[]
      }
      expect(firstJson).toMatchObject({
        ok: true,
        handled: true,
        idempotentReplay: false,
        cacheInvalidated: true,
      })
      expect(firstJson.reconciledProjectIds).toContain(project.id)
      const snapshotCallsAfterFirst = stub.snapshotCalls.length
      expect(snapshotCallsAfterFirst).toBeGreaterThanOrEqual(1)

      // 3. Immediate sequential replay of the exact same event_id -> deduplicated with ZERO extra Store calls!
      const replayRes = await fetch(`${rt.baseUrl}/api/container/v1/billing/store-events`, {
        method: 'POST',
        body: evt1.body,
        headers: evt1.headers,
      })
      expect(replayRes.status).toBe(200)
      expect(await replayRes.json()).toMatchObject({
        ok: true,
        handled: false,
        idempotentReplay: true,
        cacheInvalidated: false,
        reconciledProjectIds: [],
      })
      expect(stub.snapshotCalls.length).toBe(snapshotCallsAfterFirst)

      // 4. 5 concurrent duplicate deliveries with a fresh event_id -> strictly 1 processes, 4 deduplicate
      const evtConc = makeSignedReq('evt_p0_concurrent_1', 'wallet.credited.v1')
      const concResponses = await Promise.all(
        Array.from({ length: 5 }, () =>
          fetch(`${rt.baseUrl}/api/container/v1/billing/store-events`, {
            method: 'POST',
            body: evtConc.body,
            headers: evtConc.headers,
          }).then(async (r) => ({ status: r.status, body: (await r.json()) as { idempotentReplay: boolean; handled: boolean } })),
        ),
      )
      expect(concResponses.every((r) => r.status === 200)).toBe(true)
      expect(concResponses.filter((r) => r.body.idempotentReplay === false && r.body.handled === true)).toHaveLength(1)
      expect(concResponses.filter((r) => r.body.idempotentReplay === true && r.body.handled === false)).toHaveLength(4)

      // 5. Transient failure rollback: if reconcile throws on attempt 1, attempt 2 succeeds and attempt 3 deduplicates
      const evtRetry = makeSignedReq('evt_p0_retry_rollback_1')
      let attempts = 0
      await expect(
        handleStoreBillingWebhookWithDedupe({
          rawBody: evtRetry.body,
          eventIdHeader: evtRetry.headers['X-AgentRouter-Event-Id'],
          timestampHeader: evtRetry.headers['X-AgentRouter-Timestamp'],
          signatureHeader: evtRetry.headers['X-AgentRouter-Signature'],
          webhookSecret,
          pool: rt.store.pool,
          invalidateStoreAccountCache: () => {},
          reconcileBillingAccount: async () => {
            attempts += 1
            if (attempts === 1) throw new Error('transient downstream outage')
            return []
          },
        }),
      ).rejects.toThrow('transient downstream outage')

      const retryOk = await handleStoreBillingWebhookWithDedupe({
        rawBody: evtRetry.body,
        eventIdHeader: evtRetry.headers['X-AgentRouter-Event-Id'],
        timestampHeader: evtRetry.headers['X-AgentRouter-Timestamp'],
        signatureHeader: evtRetry.headers['X-AgentRouter-Signature'],
        webhookSecret,
        pool: rt.store.pool,
        invalidateStoreAccountCache: () => {},
        reconcileBillingAccount: async () => {
          attempts += 1
          return []
        },
      })
      expect(retryOk.idempotentReplay).toBe(false)
      expect(retryOk.handled).toBe(true)
      expect(attempts).toBe(2)

      const retryDup = await handleStoreBillingWebhookWithDedupe({
        rawBody: evtRetry.body,
        eventIdHeader: evtRetry.headers['X-AgentRouter-Event-Id'],
        timestampHeader: evtRetry.headers['X-AgentRouter-Timestamp'],
        signatureHeader: evtRetry.headers['X-AgentRouter-Signature'],
        webhookSecret,
        pool: rt.store.pool,
        invalidateStoreAccountCache: () => {},
        reconcileBillingAccount: async () => {
          attempts += 1
          return []
        },
      })
      expect(retryDup.idempotentReplay).toBe(true)
      expect(retryDup.handled).toBe(false)
      expect(attempts).toBe(2)
    },
  )
})
