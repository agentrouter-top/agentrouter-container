// Comprehensive Vitest suite for Store #397 Metered App Entitlement Webhook Receiver & Pull Reconciliation:
// 1. Exact Store #397 HMAC-SHA256 signature verification (`timestamp.idempotencyKey.rawBody`, +/-300s skew,
//    timingSafeEqual, tampered body/header rejection, fail-closed 503 when unconfigured)
// 2. All 3 grant actions: `subscription_grant` (28d 4x7d weekly pool), `subscription_extend` (seamless active
//    period extension preserving mid-cycle weekly usage & final-week reset scheduling), and `topup_pack`
//    (non-resetting 90d pool coexisting alongside the weekly pool)
// 3. Durable transactional idempotency: sequential replay & concurrent duplicate deliveries -> zero double-crediting
// 4. Pull reconciliation (`reconcileStoreEntitlementOrder` + admin HTTP route) for missed-webhook recovery
import { createHmac, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import { startContainerRuntime } from '../server/index.ts'
import { advanceLocalResetIfDue } from '../server/domains/billing/plan-catalog-repo.ts'
import { PlatformStoreClient } from '../server/domains/billing/platform-store-client.ts'
import {
  STORE_ENTITLEMENT_EVENT_TYPE,
  STORE_ENTITLEMENT_SCHEMA_VERSION,
  reconcileStoreEntitlementOrder,
  signStoreEntitlementWebhook,
  verifyStoreEntitlementWebhookSignature,
  type StoreEntitlementGrantPayload,
} from '../server/domains/billing/store-entitlement-receiver.ts'

const DAY_MS = 86_400_000
const APP_ID = 'xuzhang'
const APP_SECRET = 'appsec_xuzhang_reconcile_secret_99'
const WEBHOOK_SECRET = 'whsec_xuzhang_entitlement_receiver_test_v1'
const ADMIN_TOKEN = 'adm_entitlement_test_token'

async function createTestDatabase(): Promise<{ databaseUrl: string; close: () => Promise<void> }> {
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const db = new PGlite()
  await db.waitReady
  const server = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0 })
  await server.start()
  const port = server.getServerConn().match(/:(\d+)$/)?.[1]
  if (!port) throw new Error('Unexpected PGlite socket conn')
  return {
    databaseUrl: `postgres://postgres@127.0.0.1:${port}/postgres`,
    close: async () => {
      await server.stop()
      await db.close()
      if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
      else process.env.PG_POOL_MAX = prevPoolMax
    },
  }
}

function makeBaseEnv(
  databaseUrl: string,
  storageDir: string,
  extra: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    HOST: '127.0.0.1',
    PORT: '0',
    DATABASE_URL: databaseUrl,
    STORAGE_DIR: storageDir,
    CONTAINER_RECIPE: 'bid-delivery-v1',
    AUTH_MODE: 'local_account',
    BRIDGE_TOKEN: 'brg_entitlement_test',
    ADMIN_TOKEN,
    SESSION_SECRET: 'sess_entitlement_test_secret_0001',
    BILLING_MODE: 'payg',
    STARTER_GRANT_CREDITS: '0',
    AUTO_GRANT_STARTER_CREDITS: 'false',
    STORE_BILLING_APP_ID: APP_ID,
    STORE_ENTITLEMENT_WEBHOOK_SECRET: WEBHOOK_SECRET,
    ...extra,
  }
}

async function registerUser(baseUrl: string, username: string, name: string) {
  const res = await fetch(`${baseUrl}/api/container/v1/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: 'Password123!', name }),
  })
  expect(res.status).toBe(201)
  const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
  const data = (await res.json()) as { subject: string }
  return { cookie, subject: data.subject }
}

function buildWeekly28dPayload(input: {
  orderId?: string
  account: string
  grantKind?: 'subscription_grant' | 'subscription_extend'
  periodStart: Date
  periodEnd: Date
  previousPeriodEnd?: Date | null
  subscriptionSeq?: number
  extendedFromSubscriptionSeq?: number | null
  poolPointsTotal?: number
  appId?: string
}): StoreEntitlementGrantPayload {
  const orderId = input.orderId ?? randomUUID()
  const grantKind = input.grantKind ?? 'subscription_grant'
  const startMs = input.periodStart.getTime()
  const endMs = input.periodEnd.getTime()
  const windows = [0, 1, 2, 3].map((i) => ({
    index: i + 1,
    startAt: new Date(startMs + i * 7 * DAY_MS).toISOString(),
    endAt: new Date(Math.min(startMs + (i + 1) * 7 * DAY_MS, endMs)).toISOString(),
    isFinalWindow: i === 3,
  }))
  return {
    schemaVersion: STORE_ENTITLEMENT_SCHEMA_VERSION,
    eventType: STORE_ENTITLEMENT_EVENT_TYPE,
    idempotencyKey: orderId,
    orderId,
    paymentId: `pay_${orderId.slice(0, 8)}`,
    appId: input.appId ?? APP_ID,
    allowedApps: [input.appId ?? APP_ID],
    account: input.account,
    subscriptionSeq: input.subscriptionSeq ?? 101,
    grantKind,
    extendedFromSubscriptionSeq: input.extendedFromSubscriptionSeq ?? null,
    previousPeriodEnd: input.previousPeriodEnd ? input.previousPeriodEnd.toISOString() : null,
    offerId: 'xuzhang_pro_28d',
    revision: 'rev-2026-12-28',
    title: 'XuZhang Pro (28d 4x7d Weekly Pool)',
    planKind: 'weekly_rolling',
    resetPolicy: 'weekly_rolling',
    poolPointsTotal: input.poolPointsTotal ?? 10_000,
    workerPoolCapPoints: 7_500,
    windowSeconds: 18_000,
    windowCapPoints: 4_000,
    cycleDays: 28,
    periodStart: input.periodStart.toISOString(),
    periodEnd: input.periodEnd.toISOString(),
    nextResetAt: new Date(startMs + 7 * DAY_MS).toISOString(),
    resetSchedule: {
      periodStart: input.periodStart.toISOString(),
      periodEnd: input.periodEnd.toISOString(),
      cycleDays: 28,
      resetPolicy: 'weekly_rolling',
      windowCount: 4,
      windows,
      resetTimestamps: [
        new Date(startMs + 7 * DAY_MS).toISOString(),
        new Date(startMs + 14 * DAY_MS).toISOString(),
        new Date(startMs + 21 * DAY_MS).toISOString(),
      ],
    },
    entitlements: {
      collaborationModes: ['teamwork', 'swarm'],
      maxActiveProjects: 5,
      liveTeamBoard: true,
    },
    laneQuotaPolicy: {
      reserveCredits: 1500,
      reserveEffortLevel: 'medium',
    },
    issuedAt: new Date().toISOString(),
  }
}

function buildTopUp90dPayload(input: {
  orderId?: string
  account: string
  periodStart: Date
  periodEnd?: Date
  subscriptionSeq?: number
  poolPointsTotal?: number
  appId?: string
}): StoreEntitlementGrantPayload {
  const orderId = input.orderId ?? randomUUID()
  const periodEnd = input.periodEnd ?? new Date(input.periodStart.getTime() + 90 * DAY_MS)
  return {
    schemaVersion: STORE_ENTITLEMENT_SCHEMA_VERSION,
    eventType: STORE_ENTITLEMENT_EVENT_TYPE,
    idempotencyKey: orderId,
    orderId,
    paymentId: `pay_${orderId.slice(0, 8)}`,
    appId: input.appId ?? APP_ID,
    allowedApps: [input.appId ?? APP_ID],
    account: input.account,
    subscriptionSeq: input.subscriptionSeq ?? 201,
    grantKind: 'topup_pack',
    extendedFromSubscriptionSeq: null,
    previousPeriodEnd: null,
    offerId: 'xuzhang_topup_90d_5k',
    revision: 'rev-2026-12-28',
    title: 'XuZhang 90d Top-Up Pack',
    planKind: 'project_pack',
    resetPolicy: 'never',
    poolPointsTotal: input.poolPointsTotal ?? 5_000,
    workerPoolCapPoints: null,
    windowSeconds: null,
    windowCapPoints: null,
    cycleDays: 90,
    periodStart: input.periodStart.toISOString(),
    periodEnd: periodEnd.toISOString(),
    nextResetAt: null,
    resetSchedule: {
      periodStart: input.periodStart.toISOString(),
      periodEnd: periodEnd.toISOString(),
      cycleDays: 90,
      resetPolicy: 'never',
      windowCount: 1,
      windows: [
        {
          index: 1,
          startAt: input.periodStart.toISOString(),
          endAt: periodEnd.toISOString(),
          isFinalWindow: true,
        },
      ],
      resetTimestamps: [],
    },
    entitlements: {},
    laneQuotaPolicy: null,
    issuedAt: new Date().toISOString(),
  }
}

/** Independent Store #397 exact wire-format signer (matches `entitlement-bridge.ts` verbatim). */
function buildSignedStoreWebhookRequest(input: {
  payload: StoreEntitlementGrantPayload
  secret?: string
  timestampSec?: number
  idempotencyKeyHeader?: string
  deliveryId?: string
  appIdHeader?: string
  rawBodyOverride?: string
}): { rawBody: string; headers: Record<string, string> } {
  const rawBody = input.rawBodyOverride ?? JSON.stringify(input.payload)
  const ts = String(input.timestampSec ?? Math.floor(Date.now() / 1000))
  const idemKey = input.idempotencyKeyHeader ?? input.payload.idempotencyKey
  const canonical = `${ts}.${idemKey}.${rawBody}`
  const sig = `sha256=${createHmac('sha256', input.secret ?? WEBHOOK_SECRET).update(canonical, 'utf8').digest('hex')}`
  return {
    rawBody,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Store-App-Id': input.appIdHeader ?? input.payload.appId,
      'X-Store-Delivery-Id': input.deliveryId ?? `entdel_${randomUUID().replace(/-/g, '')}`,
      'X-Store-Idempotency-Key': idemKey,
      'X-Store-Timestamp': ts,
      'X-Store-Signature-256': sig,
    },
  }
}

async function createStubStoreDeliveryServer(input: {
  appId: string
  appSecret: string
  deliveries: Map<string, { status: 'pending' | 'delivered' | 'failed' | 'dead_letter'; deliveryId: string; payload: StoreEntitlementGrantPayload }>
}): Promise<{ baseUrl: string; requests: Array<{ orderId: string; appIdHeader: string }>; close: () => Promise<void> }> {
  const requests: Array<{ orderId: string; appIdHeader: string }> = []
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const send = (status: number, body: unknown) => {
      const buf = Buffer.from(JSON.stringify(body), 'utf8')
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(buf.byteLength),
      })
      res.end(buf)
    }

    const appIdHeader = String(req.headers['x-store-app-id'] ?? '')
    const authHeader = String(req.headers.authorization ?? '')
    if (authHeader !== `Bearer ${input.appSecret}` || appIdHeader !== input.appId) {
      return send(401, { error: 'APP_AUTH_INVALID', error_description: 'Unauthorized metered app' })
    }

    const match = url.pathname.match(
      /^\/api\/agentrouter\/v1\/metered-apps\/([^/]+)\/entitlement-deliveries\/([^/]+)$/,
    )
    if (req.method === 'GET' && match) {
      const pathApp = decodeURIComponent(match[1]!)
      const orderId = decodeURIComponent(match[2]!).toLowerCase()
      if (pathApp !== input.appId) {
        return send(403, { error: 'APP_ID_MISMATCH', error_description: 'App ID mismatch' })
      }
      requests.push({ orderId, appIdHeader })
      const entry = input.deliveries.get(orderId)
      if (!entry) {
        return send(404, { error: 'DELIVERY_NOT_FOUND', error_description: 'Not found' })
      }
      const nowIso = new Date().toISOString()
      return send(200, {
        deliveryId: entry.deliveryId,
        appId: input.appId,
        orderId: entry.payload.orderId,
        idempotencyKey: entry.payload.idempotencyKey,
        subscriptionSeq: entry.payload.subscriptionSeq,
        account: entry.payload.account,
        grantKind: entry.payload.grantKind,
        offerId: entry.payload.offerId,
        revision: entry.payload.revision,
        status: entry.status,
        attemptCount: entry.status === 'delivered' ? 1 : 3,
        maxAttempts: 8,
        nextAttemptAt: nowIso,
        lastHttpStatus: entry.status === 'delivered' ? 200 : 503,
        lastError: entry.status === 'delivered' ? null : 'HTTP 503: upstream timeout',
        deliveredAt: entry.status === 'delivered' ? nowIso : null,
        createdAt: nowIso,
        updatedAt: nowIso,
        payload: entry.payload,
      })
    }

    return send(404, { error: 'NOT_FOUND' })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  }
}

describe('Store #397 Metered App Entitlement Webhook Receiver & Pull Reconciliation', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('1. verifies exact Store #397 HMAC-SHA256 signatures, enforces +/-300s clock skew, and rejects tampered payloads/headers', () => {
    const rawBody = JSON.stringify({ orderId: '00000000-0000-0000-0000-000000000001', grantKind: 'subscription_grant' })
    const now = new Date('2026-12-28T12:00:00.000Z')
    const ts = Math.floor(now.getTime() / 1000)
    const key = '00000000-0000-0000-0000-000000000001'

    const signed = signStoreEntitlementWebhook({ rawBody, timestamp: ts, idempotencyKey: key, secret: WEBHOOK_SECRET })
    const expectedHmac = `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(`${ts}.${key}.${rawBody}`, 'utf8').digest('hex')}`
    expect(signed.signature).toBe(expectedHmac)

    // Valid within skew window
    expect(
      verifyStoreEntitlementWebhookSignature({
        rawBody,
        timestamp: signed.timestamp,
        idempotencyKey: key,
        signature: signed.signature,
        secret: WEBHOOK_SECRET,
        now,
      }),
    ).toEqual({ ok: true, timestampSec: ts })

    // Boundary: exact +/-300s allowed, +/-301s rejected
    expect(
      verifyStoreEntitlementWebhookSignature({
        rawBody,
        timestamp: signed.timestamp,
        idempotencyKey: key,
        signature: signed.signature,
        secret: WEBHOOK_SECRET,
        now: new Date(now.getTime() + 300_000),
      }).ok,
    ).toBe(true)
    expect(
      verifyStoreEntitlementWebhookSignature({
        rawBody,
        timestamp: signed.timestamp,
        idempotencyKey: key,
        signature: signed.signature,
        secret: WEBHOOK_SECRET,
        now: new Date(now.getTime() + 301_000),
      }),
    ).toEqual({ ok: false, reason: 'timestamp_out_of_range' })
    expect(
      verifyStoreEntitlementWebhookSignature({
        rawBody,
        timestamp: signed.timestamp,
        idempotencyKey: key,
        signature: signed.signature,
        secret: WEBHOOK_SECRET,
        now: new Date(now.getTime() - 301_000),
      }),
    ).toEqual({ ok: false, reason: 'timestamp_out_of_range' })

    // Tampered body, tampered idempotency key, wrong secret, malformed signature, missing headers
    expect(
      verifyStoreEntitlementWebhookSignature({
        rawBody: rawBody.replace('subscription_grant', 'topup_pack'),
        timestamp: signed.timestamp,
        idempotencyKey: key,
        signature: signed.signature,
        secret: WEBHOOK_SECRET,
        now,
      }),
    ).toEqual({ ok: false, reason: 'signature_mismatch' })
    expect(
      verifyStoreEntitlementWebhookSignature({
        rawBody,
        timestamp: signed.timestamp,
        idempotencyKey: '00000000-0000-0000-0000-000000000002',
        signature: signed.signature,
        secret: WEBHOOK_SECRET,
        now,
      }),
    ).toEqual({ ok: false, reason: 'signature_mismatch' })
    expect(
      verifyStoreEntitlementWebhookSignature({
        rawBody,
        timestamp: signed.timestamp,
        idempotencyKey: key,
        signature: signed.signature,
        secret: 'wrong_secret',
        now,
      }),
    ).toEqual({ ok: false, reason: 'signature_mismatch' })
    expect(
      verifyStoreEntitlementWebhookSignature({
        rawBody,
        timestamp: signed.timestamp,
        idempotencyKey: key,
        signature: 'md5=deadbeef',
        secret: WEBHOOK_SECRET,
        now,
      }),
    ).toEqual({ ok: false, reason: 'invalid_signature_format' })
    expect(
      verifyStoreEntitlementWebhookSignature({
        rawBody,
        timestamp: '',
        idempotencyKey: key,
        signature: signed.signature,
        secret: WEBHOOK_SECRET,
        now,
      }),
    ).toEqual({ ok: false, reason: 'missing_headers' })
  })

  it(
    '2. fails closed with 503 when STORE_ENTITLEMENT_WEBHOOK_SECRET is unset (never reuses STORE_BILLING_WEBHOOK_SECRET) and returns 401 on invalid/expired/tampered HTTP webhooks',
    { timeout: 30_000 },
    async () => {
      const db1 = await createTestDatabase()
      cleanups.push(() => db1.close())
      const dir1 = mkdtempSync(join(tmpdir(), 'ar-ent-unconf-'))
      cleanups.push(() => rmSync(dir1, { recursive: true, force: true }))

      // Runtime WITHOUT STORE_ENTITLEMENT_WEBHOOK_SECRET (even though STORE_BILLING_WEBHOOK_SECRET is set!)
      const rtUnconf = await startContainerRuntime(
        makeBaseEnv(db1.databaseUrl, dir1, {
          STORE_ENTITLEMENT_WEBHOOK_SECRET: '',
          STORE_BILLING_WEBHOOK_SECRET: 'other_domain_secret_must_not_leak',
        }),
      )
      cleanups.push(() => rtUnconf.close())

      const now = new Date()
      const payload = buildWeekly28dPayload({
        account: 'acc_unconf_user',
        periodStart: now,
        periodEnd: new Date(now.getTime() + 28 * DAY_MS),
      })
      const req503 = buildSignedStoreWebhookRequest({
        payload,
        secret: 'other_domain_secret_must_not_leak',
      })
      const res503 = await fetch(`${rtUnconf.baseUrl}/api/container/v1/billing/store-entitlements`, {
        method: 'POST',
        headers: req503.headers,
        body: req503.rawBody,
      })
      expect(res503.status).toBe(503)
      await rtUnconf.close()

      // Configured runtime: verify 401 on stale timestamp, future timestamp, tampered body, missing headers
      const db2 = await createTestDatabase()
      cleanups.push(() => db2.close())
      const dir2 = mkdtempSync(join(tmpdir(), 'ar-ent-auth-'))
      cleanups.push(() => rmSync(dir2, { recursive: true, force: true }))
      const rt = await startContainerRuntime(makeBaseEnv(db2.databaseUrl, dir2))
      cleanups.push(() => rt.close())

      const staleReq = buildSignedStoreWebhookRequest({
        payload,
        timestampSec: Math.floor(Date.now() / 1000) - 305,
      })
      const staleRes = await fetch(`${rt.baseUrl}/api/container/v1/billing/store-entitlements`, {
        method: 'POST',
        headers: staleReq.headers,
        body: staleReq.rawBody,
      })
      expect(staleRes.status).toBe(401)

      const futureReq = buildSignedStoreWebhookRequest({
        payload,
        timestampSec: Math.floor(Date.now() / 1000) + 305,
      })
      const futureRes = await fetch(`${rt.baseUrl}/api/container/v1/billing/store-entitlements`, {
        method: 'POST',
        headers: futureReq.headers,
        body: futureReq.rawBody,
      })
      expect(futureRes.status).toBe(401)

      const validReq = buildSignedStoreWebhookRequest({ payload })
      const tamperedRes = await fetch(`${rt.baseUrl}/api/container/v1/billing/store-entitlements`, {
        method: 'POST',
        headers: validReq.headers,
        body: validReq.rawBody.replace('10000', '999999'),
      })
      expect(tamperedRes.status).toBe(401)

      const missingHdrRes = await fetch(`${rt.baseUrl}/api/container/v1/billing/store-entitlements`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: validReq.rawBody,
      })
      expect(missingHdrRes.status).toBe(401)

      // Zero deliveries or subscriptions written from rejected webhooks
      const delCnt = await rt.store.pool.query(`SELECT COUNT(*)::int AS c FROM store_entitlement_deliveries`)
      const subCnt = await rt.store.pool.query(`SELECT COUNT(*)::int AS c FROM billing_subscriptions`)
      expect(delCnt.rows[0]!.c).toBe(0)
      expect(subCnt.rows[0]!.c).toBe(0)
    },
  )

  it(
    '3. handles subscription_grant (28d 4x7d weekly pool), subscription_extend (preserving mid-cycle & final-week progress), topup_pack (90d coexistence), and sequential idempotent replays',
    { timeout: 35_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const dir = mkdtempSync(join(tmpdir(), 'ar-ent-loop-'))
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

      const rt = await startContainerRuntime(makeBaseEnv(db.databaseUrl, dir))
      cleanups.push(() => rt.close())

      const user = await registerUser(rt.baseUrl, 'xuzhang_buyer_1', 'XuZhang Buyer 1')
      const storeAccount = `acc_${user.subject}`
      const day0 = new Date()
      const day28 = new Date(day0.getTime() + 28 * DAY_MS)
      const day56 = new Date(day0.getTime() + 56 * DAY_MS)
      const day84 = new Date(day0.getTime() + 84 * DAY_MS)

      // --- A) `subscription_grant`: provisions 28d 4x7d weekly pool ---
      const grantPayload = buildWeekly28dPayload({
        account: storeAccount,
        grantKind: 'subscription_grant',
        periodStart: day0,
        periodEnd: day28,
        subscriptionSeq: 1001,
      })
      const grantReq = buildSignedStoreWebhookRequest({ payload: grantPayload })
      const grantRes = await fetch(`${rt.baseUrl}/api/container/v1/billing/store-entitlements`, {
        method: 'POST',
        headers: grantReq.headers,
        body: grantReq.rawBody,
      })
      expect(grantRes.status).toBe(200)
      const grantBody = (await grantRes.json()) as {
        ok: boolean
        idempotentReplay: boolean
        grantKind: string
        subscriptionId: string
        periodStart: string
        periodEnd: string
        nextResetAt: string
        poolPointsTotal: number
      }
      expect(grantBody.ok).toBe(true)
      expect(grantBody.idempotentReplay).toBe(false)
      expect(grantBody.grantKind).toBe('subscription_grant')
      expect(grantBody.poolPointsTotal).toBe(10_000)
      expect(new Date(grantBody.periodEnd).getTime() - new Date(grantBody.periodStart).getTime()).toBe(28 * DAY_MS)
      expect(new Date(grantBody.nextResetAt).getTime() - new Date(grantBody.periodStart).getTime()).toBe(7 * DAY_MS)

      // Verify entitlements & snapshot immediately reflect Store purchase
      const snapAfterGrant = await rt.store.getBillingSnapshot(user.subject)
      expect(snapAfterGrant.activePlan?.planId).toBe('xuzhang_pro_28d')
      expect(snapAfterGrant.activePlan?.planKind).toBe('weekly_rolling')
      expect(snapAfterGrant.pools.length).toBe(1)
      expect(snapAfterGrant.pools[0]!.totalAmount).toBe(10_000)
      expect(snapAfterGrant.entitlements.values.collaborationModes).toEqual(['teamwork', 'swarm'])
      expect(snapAfterGrant.entitlements.values.maxActiveProjects).toBe(5)
      expect(snapAfterGrant.entitlements.values.liveTeamBoard).toBe(true)

      // Verify 28d 4x7d boundary: exact 3 mid-cycle resets, NEVER a 5th reset at Day 28
      const subRowAfterGrant = (
        await rt.store.pool.query(`SELECT * FROM billing_subscriptions WHERE id = $1`, [grantBody.subscriptionId])
      ).rows[0]!
      const atDay28 = advanceLocalResetIfDue(
        { ...subRowAfterGrant, pool_points_used: 4200, next_reset_at: day28.toISOString() },
        day28,
      )
      expect(atDay28.resetDue).toBe(false)
      expect(atDay28.poolPointsUsed).toBe(4200)
      expect(atDay28.nextResetAt).toBeNull()

      // Sequential idempotent replay of `subscription_grant` -> 200 { ok: true, idempotentReplay: true }
      const grantReplayRes = await fetch(`${rt.baseUrl}/api/container/v1/billing/store-entitlements`, {
        method: 'POST',
        headers: grantReq.headers,
        body: grantReq.rawBody,
      })
      expect(grantReplayRes.status).toBe(200)
      const grantReplayBody = (await grantReplayRes.json()) as {
        ok: boolean
        idempotentReplay: boolean
        subscriptionId: string
      }
      expect(grantReplayBody.ok).toBe(true)
      expect(grantReplayBody.idempotentReplay).toBe(true)
      expect(grantReplayBody.subscriptionId).toBe(grantBody.subscriptionId)

      // --- B) `subscription_extend` mid-cycle (Week 2): extends period_end to Day 56 WITHOUT wiping usage! ---
      const day14 = new Date(day0.getTime() + 14 * DAY_MS)
      await rt.store.pool.query(
        `UPDATE billing_subscriptions
         SET pool_points_used = 3500,
             worker_pool_used_points = 2100,
             window_used_points = 1200,
             next_reset_at = $2::timestamptz
         WHERE id = $1`,
        [grantBody.subscriptionId, day14.toISOString()],
      )

      const extend1Payload = buildWeekly28dPayload({
        account: storeAccount,
        grantKind: 'subscription_extend',
        periodStart: day28,
        periodEnd: day56,
        previousPeriodEnd: day28,
        subscriptionSeq: 1002,
        extendedFromSubscriptionSeq: 1001,
      })
      const extend1Req = buildSignedStoreWebhookRequest({ payload: extend1Payload })
      const extend1Res = await fetch(`${rt.baseUrl}/api/container/v1/billing/store-entitlements`, {
        method: 'POST',
        headers: extend1Req.headers,
        body: extend1Req.rawBody,
      })
      expect(extend1Res.status).toBe(200)
      const extend1Body = (await extend1Res.json()) as {
        ok: boolean
        idempotentReplay: boolean
        subscriptionId: string
        periodStart: string
        periodEnd: string
        nextResetAt: string | null
      }
      expect(extend1Body.ok).toBe(true)
      expect(extend1Body.idempotentReplay).toBe(false)
      expect(extend1Body.subscriptionId).toBe(grantBody.subscriptionId)
      expect(new Date(extend1Body.periodStart).getTime()).toBe(day0.getTime())
      expect(new Date(extend1Body.periodEnd).getTime()).toBe(day56.getTime())
      expect(extend1Body.nextResetAt).toBe(day14.toISOString())

      const subRowAfterExt1 = (
        await rt.store.pool.query(`SELECT * FROM billing_subscriptions WHERE id = $1`, [grantBody.subscriptionId])
      ).rows[0]!
      expect(Number(subRowAfterExt1.pool_points_used)).toBe(3500)
      expect(Number(subRowAfterExt1.worker_pool_used_points)).toBe(2100)
      expect(Number(subRowAfterExt1.window_used_points)).toBe(1200)

      // Replay of `subscription_extend` must NOT double-extend to Day 84!
      const extend1Replay = await fetch(`${rt.baseUrl}/api/container/v1/billing/store-entitlements`, {
        method: 'POST',
        headers: extend1Req.headers,
        body: extend1Req.rawBody,
      })
      expect(extend1Replay.status).toBe(200)
      expect(((await extend1Replay.json()) as { idempotentReplay: boolean }).idempotentReplay).toBe(true)
      const checkNotDoubleExt = (
        await rt.store.pool.query(`SELECT period_end FROM billing_subscriptions WHERE id = $1`, [grantBody.subscriptionId])
      ).rows[0]!
      expect(new Date(checkNotDoubleExt.period_end).getTime()).toBe(day56.getTime())

      // Final-week renewal case: when `next_reset_at` was cleared to NULL in the final window,
      // extending to Day 84 schedules the next weekly reset cleanly at the former `period_end` (Day 56)!
      await rt.store.pool.query(
        `UPDATE billing_subscriptions SET next_reset_at = NULL, pool_points_used = 6100 WHERE id = $1`,
        [grantBody.subscriptionId],
      )
      const extend2Payload = buildWeekly28dPayload({
        account: storeAccount,
        grantKind: 'subscription_extend',
        periodStart: day56,
        periodEnd: day84,
        previousPeriodEnd: day56,
        subscriptionSeq: 1003,
        extendedFromSubscriptionSeq: 1002,
      })
      const extend2Req = buildSignedStoreWebhookRequest({ payload: extend2Payload })
      const extend2Res = await fetch(`${rt.baseUrl}/api/container/v1/billing/store-entitlements/grant`, {
        method: 'POST',
        headers: extend2Req.headers,
        body: extend2Req.rawBody,
      })
      expect(extend2Res.status).toBe(200)
      const extend2Body = (await extend2Res.json()) as {
        periodEnd: string
        nextResetAt: string | null
      }
      expect(new Date(extend2Body.periodEnd).getTime()).toBe(day84.getTime())
      expect(extend2Body.nextResetAt).toBe(day56.toISOString())
      const subRowAfterExt2 = (
        await rt.store.pool.query(`SELECT pool_points_used FROM billing_subscriptions WHERE id = $1`, [
          grantBody.subscriptionId,
        ])
      ).rows[0]!
      expect(Number(subRowAfterExt2.pool_points_used)).toBe(6100)

      // --- C) `topup_pack`: non-resetting 90d pool coexisting with active weekly pool ---
      const topupStart = new Date(day0.getTime() + 1_000)
      const topupPayload = buildTopUp90dPayload({
        account: storeAccount,
        periodStart: topupStart,
        poolPointsTotal: 5_000,
        subscriptionSeq: 2001,
      })
      const topupReq = buildSignedStoreWebhookRequest({ payload: topupPayload })
      const topupRes = await fetch(`${rt.baseUrl}/api/container/v1/billing/store-entitlements`, {
        method: 'POST',
        headers: topupReq.headers,
        body: topupReq.rawBody,
      })
      expect(topupRes.status).toBe(200)
      const topupBody = (await topupRes.json()) as {
        ok: boolean
        idempotentReplay: boolean
        grantKind: string
        subscriptionId: string
        nextResetAt: string | null
        poolPointsTotal: number
      }
      expect(topupBody.ok).toBe(true)
      expect(topupBody.idempotentReplay).toBe(false)
      expect(topupBody.grantKind).toBe('topup_pack')
      expect(topupBody.nextResetAt).toBeNull()
      expect(topupBody.poolPointsTotal).toBe(5_000)
      expect(topupBody.subscriptionId).not.toBe(grantBody.subscriptionId)

      // Both pools coexist in snapshot; weekly plan stays active & primary!
      const snapFinal = await rt.store.getBillingSnapshot(user.subject)
      expect(snapFinal.activePlan?.subscriptionId).toBe(grantBody.subscriptionId)
      expect(snapFinal.activePlan?.planKind).toBe('weekly_rolling')
      expect(snapFinal.pools.length).toBe(2)
      const weeklyPool = snapFinal.pools.find((p) => p.planKind === 'weekly_rolling')!
      const packPool = snapFinal.pools.find((p) => p.planKind === 'project_pack')!
      expect(weeklyPool.totalAmount).toBe(10_000)
      expect(weeklyPool.usedAmount).toBe(6_100)
      expect(packPool.totalAmount).toBe(5_000)
      expect(packPool.usedAmount).toBe(0)
      expect(packPool.resetPolicy).toBe('never')
      expect(packPool.nextResetAt).toBeNull()
    },
  )

  it(
    '4. handles concurrent duplicate deliveries safely with ZERO double-crediting and ZERO double-extending',
    { timeout: 35_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const dir = mkdtempSync(join(tmpdir(), 'ar-ent-conc-'))
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

      const rt = await startContainerRuntime(makeBaseEnv(db.databaseUrl, dir))
      cleanups.push(() => rt.close())

      const account = 'acc_concurrent_customer_1'
      const day0 = new Date()
      const day28 = new Date(day0.getTime() + 28 * DAY_MS)
      const day56 = new Date(day0.getTime() + 56 * DAY_MS)

      // Seed initial grant (also verifies auto-provisioning of personal account for pre-registration Store purchase!)
      const initPayload = buildWeekly28dPayload({
        account,
        grantKind: 'subscription_grant',
        periodStart: day0,
        periodEnd: day28,
        subscriptionSeq: 3001,
      })
      const initReq = buildSignedStoreWebhookRequest({ payload: initPayload })
      const initRes = await fetch(`${rt.baseUrl}/api/container/v1/billing/store-entitlements`, {
        method: 'POST',
        headers: initReq.headers,
        body: initReq.rawBody,
      })
      expect(initRes.status).toBe(200)

      // Fire 5 concurrent duplicate `topup_pack` deliveries with the exact same orderId / idempotencyKey
      const dupPackPayload = buildTopUp90dPayload({
        account,
        periodStart: day0,
        poolPointsTotal: 5_000,
        subscriptionSeq: 3002,
      })
      const dupPackReq = buildSignedStoreWebhookRequest({ payload: dupPackPayload })
      const packResponses = await Promise.all(
        Array.from({ length: 5 }, () =>
          fetch(`${rt.baseUrl}/api/container/v1/billing/store-entitlements`, {
            method: 'POST',
            headers: dupPackReq.headers,
            body: dupPackReq.rawBody,
          }).then(async (r) => ({ status: r.status, body: (await r.json()) as { ok: boolean; idempotentReplay: boolean; subscriptionId: string } })),
        ),
      )

      for (const r of packResponses) {
        expect(r.status).toBe(200)
        expect(r.body.ok).toBe(true)
      }
      expect(packResponses.filter((r) => r.body.idempotentReplay === false).length).toBe(1)
      expect(packResponses.filter((r) => r.body.idempotentReplay === true).length).toBe(4)
      const uniquePackSubIds = new Set(packResponses.map((r) => r.body.subscriptionId))
      expect(uniquePackSubIds.size).toBe(1)

      // Fire 5 concurrent duplicate `subscription_extend` deliveries -> period_end extended ONCE (Day 56, NEVER Day 168!)
      const dupExtPayload = buildWeekly28dPayload({
        account,
        grantKind: 'subscription_extend',
        periodStart: day28,
        periodEnd: day56,
        previousPeriodEnd: day28,
        subscriptionSeq: 3003,
        extendedFromSubscriptionSeq: 3001,
      })
      const dupExtReq = buildSignedStoreWebhookRequest({ payload: dupExtPayload })
      const extResponses = await Promise.all(
        Array.from({ length: 5 }, () =>
          fetch(`${rt.baseUrl}/api/container/v1/billing/store-entitlements`, {
            method: 'POST',
            headers: dupExtReq.headers,
            body: dupExtReq.rawBody,
          }).then(async (r) => ({ status: r.status, body: (await r.json()) as { ok: boolean; idempotentReplay: boolean; periodEnd: string } })),
        ),
      )
      for (const r of extResponses) {
        expect(r.status).toBe(200)
        expect(r.body.ok).toBe(true)
        expect(new Date(r.body.periodEnd).getTime()).toBe(day56.getTime())
      }
      expect(extResponses.filter((r) => r.body.idempotentReplay === false).length).toBe(1)
      expect(extResponses.filter((r) => r.body.idempotentReplay === true).length).toBe(4)

      // Exactly 2 active subscriptions (1 weekly extended once + 1 topup_pack) & 3 delivery ledger rows
      const snapByAcc = await rt.store.getBillingSnapshot(account)
      const snapByBare = await rt.store.getBillingSnapshot('concurrent_customer_1')
      expect(snapByAcc.pools.length).toBe(2)
      expect(snapByBare.pools.length).toBe(2)
      const delRows = await rt.store.pool.query(`SELECT COUNT(*)::int AS c FROM store_entitlement_deliveries`)
      expect(delRows.rows[0]!.c).toBe(3)
    },
  )

  it(
    '5. supports pull reconciliation (reconcileStoreEntitlementOrder + admin HTTP route) for missed-webhook recovery and deduplicates against delayed webhooks',
    { timeout: 35_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const dir = mkdtempSync(join(tmpdir(), 'ar-ent-reconcile-'))
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

      const missedOrderId = randomUUID()
      const alreadyDeliveredOrderId = randomUUID()
      const day0 = new Date()
      const day28 = new Date(day0.getTime() + 28 * DAY_MS)

      const deliveries = new Map<
        string,
        { status: 'pending' | 'delivered' | 'failed' | 'dead_letter'; deliveryId: string; payload: StoreEntitlementGrantPayload }
      >()
      const stubStore = await createStubStoreDeliveryServer({
        appId: APP_ID,
        appSecret: APP_SECRET,
        deliveries,
      })
      cleanups.push(() => stubStore.close())

      const rt = await startContainerRuntime(
        makeBaseEnv(db.databaseUrl, dir, {
          STORE_BILLING_BASE_URL: stubStore.baseUrl,
          STORE_BILLING_APP_ID: APP_ID,
          STORE_BILLING_APP_SECRET: APP_SECRET,
        }),
      )
      cleanups.push(() => rt.close())

      const user = await registerUser(rt.baseUrl, 'reconcile_buyer', 'Reconcile Buyer')
      const storeAccount = `acc_${user.subject}`

      const missedPayload = buildWeekly28dPayload({
        orderId: missedOrderId,
        account: storeAccount,
        grantKind: 'subscription_grant',
        periodStart: day0,
        periodEnd: day28,
        subscriptionSeq: 4001,
      })
      deliveries.set(missedOrderId.toLowerCase(), {
        status: 'failed',
        deliveryId: 'entdel_missed_001',
        payload: missedPayload,
      })

      const topupPayload = buildTopUp90dPayload({
        orderId: alreadyDeliveredOrderId,
        account: storeAccount,
        periodStart: day0,
        poolPointsTotal: 6_000,
        subscriptionSeq: 4002,
      })
      deliveries.set(alreadyDeliveredOrderId.toLowerCase(), {
        status: 'delivered',
        deliveryId: 'entdel_delivered_002',
        payload: topupPayload,
      })

      // 1) Direct server helper `reconcileStoreEntitlementOrder` recovers the missed webhook from Store
      const storeClient = new PlatformStoreClient({
        baseUrl: stubStore.baseUrl,
        appId: APP_ID,
        appSecret: APP_SECRET,
      })
      const rec1 = await reconcileStoreEntitlementOrder(missedOrderId, {
        pool: rt.store.pool,
        storeClient,
        catalogEntries: rt.store.getPlanCatalog(),
      })
      expect(rec1.ok).toBe(true)
      expect(rec1.idempotentReplay).toBe(false)
      expect(rec1.source).toBe('reconcile')
      expect(rec1.storeDeliveryStatus).toBe('failed')
      expect(rec1.storeDeliveryId).toBe('entdel_missed_001')
      expect(rec1.poolPointsTotal).toBe(10_000)

      // 2) Delayed Store webhook for the SAME missedOrderId arrives later -> clean idempotent replay!
      const delayedReq = buildSignedStoreWebhookRequest({
        payload: missedPayload,
        deliveryId: 'entdel_missed_001',
      })
      const delayedRes = await fetch(`${rt.baseUrl}/api/container/v1/billing/store-entitlements`, {
        method: 'POST',
        headers: delayedReq.headers,
        body: delayedReq.rawBody,
      })
      expect(delayedRes.status).toBe(200)
      const delayedBody = (await delayedRes.json()) as {
        ok: boolean
        idempotentReplay: boolean
        subscriptionId: string
      }
      expect(delayedBody.ok).toBe(true)
      expect(delayedBody.idempotentReplay).toBe(true)
      expect(delayedBody.subscriptionId).toBe(rec1.subscriptionId)

      // 3) Admin HTTP reconcile route rejects unauthenticated requests with 401
      const unauthRec = await fetch(`${rt.baseUrl}/api/container/v1/billing/store-entitlements/reconcile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: alreadyDeliveredOrderId }),
      })
      expect(unauthRec.status).toBe(401)

      // 4) Admin HTTP reconcile recovers topup_pack, and a second reconcile returns idempotentReplay: true
      const httpRec1 = await fetch(`${rt.baseUrl}/api/container/v1/billing/store-entitlements/reconcile`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ADMIN_TOKEN}`,
        },
        body: JSON.stringify({ orderId: alreadyDeliveredOrderId }),
      })
      expect(httpRec1.status).toBe(200)
      const httpRec1Body = (await httpRec1.json()) as {
        ok: boolean
        idempotentReplay: boolean
        grantKind: string
        poolPointsTotal: number
      }
      expect(httpRec1Body.ok).toBe(true)
      expect(httpRec1Body.idempotentReplay).toBe(false)
      expect(httpRec1Body.grantKind).toBe('topup_pack')
      expect(httpRec1Body.poolPointsTotal).toBe(6_000)

      const httpRec2 = await fetch(`${rt.baseUrl}/api/container/v1/billing/store-entitlements/reconcile`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ADMIN_TOKEN}`,
        },
        body: JSON.stringify({ orderId: alreadyDeliveredOrderId }),
      })
      expect(httpRec2.status).toBe(200)
      expect(((await httpRec2.json()) as { idempotentReplay: boolean }).idempotentReplay).toBe(true)

      // 5) Missing orderId in Store -> 404
      const missingRec = await fetch(`${rt.baseUrl}/api/container/v1/billing/store-entitlements/reconcile`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ADMIN_TOKEN}`,
        },
        body: JSON.stringify({ orderId: randomUUID() }),
      })
      expect(missingRec.status).toBe(404)

      // Final account state: 2 active pools (10k weekly + 6k 90d pack) with zero duplicates
      const snap = await rt.store.getBillingSnapshot(user.subject)
      expect(snap.pools.length).toBe(2)
      expect(stubStore.requests.length).toBe(4)
    },
  )
})
