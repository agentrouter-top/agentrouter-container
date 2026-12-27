// Comprehensive PR-P3 Part B Tests: Standalone / PlatformShared / Hybrid BillingAuthority,
// PlatformStoreClient (15s TTL cache, checkout links, SPEC §1.3 4-window outage resilience),
// Durable BillingDebitOutbox (idempotent retry, backoff, abandonment @ 50 + ops alert),
// and Signed Store Domain Event Webhooks (`order.paid.v1` / `wallet.credited.v1`).
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_LANE_QUOTA_POLICY, type BillingQuotaPool } from '@agentrouter-top/container-protocol'
import { startContainerRuntime } from '../../index.ts'
import { signWebhookPayload } from '../../signals.ts'
import {
  BILLING_OUTBOX_ABANDONED_EVENT,
  BillingDebitOutboxService,
  computeDebitOutboxBackoffMs,
  enqueueBillingDebitTx,
  type BillingOutboxAbandonedAlert,
} from './billing-debit-outbox.ts'
import {
  PlatformStoreClient,
  evaluateStoreSnapshotFreshness,
  type StoreBillingSnapshotResponse,
  type StoreUsageDebitRequest,
  type StoreUsageDebitResponse,
} from './platform-store-client.ts'

async function createTestDb(): Promise<{ databaseUrl: string; close: () => Promise<void> }> {
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const port = socketServer.getServerConn().match(/:(\d+)$/)?.[1]
  if (!port) throw new Error('Unexpected PGlite socket conn')
  return {
    databaseUrl: `postgres://postgres@127.0.0.1:${port}/postgres`,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
      if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
      else process.env.PG_POOL_MAX = prevPoolMax
    },
  }
}

interface StubAccountState {
  walletPoints: number
  pools: BillingQuotaPool[]
  activePlan: StoreBillingSnapshotResponse['activePlan']
}

interface StubStoreHandle {
  baseUrl: string
  appId: string
  appSecret: string
  snapshotCalls: Array<{ account: string; appIdHeader: string; authHeader: string }>
  debitCalls: Array<{ idempotencyHeader: string; body: StoreUsageDebitRequest }>
  accounts: Map<string, StubAccountState>
  receipts: Map<string, StoreUsageDebitResponse>
  failSnapshotStatus: number | null
  failDebitStatus: number | null
  pointsPer10kBillable: number
  close: () => Promise<void>
}

async function createStubStoreServer(opts: { appId?: string; appSecret?: string; pointsPer10kBillable?: number } = {}): Promise<StubStoreHandle> {
  const appId = opts.appId ?? 'bid-delivery-v1'
  const appSecret = opts.appSecret ?? 'stsec_fixture_secret_987654321'
  const state: Omit<StubStoreHandle, 'baseUrl' | 'close'> = {
    appId, appSecret, snapshotCalls: [], debitCalls: [], accounts: new Map(), receipts: new Map(),
    failSnapshotStatus: null, failDebitStatus: null, pointsPer10kBillable: opts.pointsPer10kBillable ?? 100,
  }

  const buildSnapshotDto = (account: string): StoreBillingSnapshotResponse => {
    const acc = state.accounts.get(account) ?? { walletPoints: 0, pools: [], activePlan: null }
    return {
      schemaVersion: '2.0', appId, account, accountOpened: state.accounts.has(account),
      accountStatus: state.accounts.has(account) ? 'ok' : 'not_opened', currency: 'CNY', pointsPerYuan: 100, quotaUnitsPerPoint: 5000,
      wallet: { balancePoints: acc.walletPoints, exactBalancePoints: acc.walletPoints, quotaUnits: Math.round(acc.walletPoints * 5000) },
      pools: acc.pools, activePlan: acc.activePlan,
      dailyAppBurn: { dayKey: '2026-12-27', timezone: 'Asia/Shanghai', chargedPoints: 0, universalPlanPoints: 0 },
      fetchedAt: new Date().toISOString(),
    }
  }

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const appIdHeader = String(req.headers['x-store-app-id'] ?? '')
    const authHeader = String(req.headers.authorization ?? '')
    const send = (status: number, payload: unknown) => {
      const buf = Buffer.from(JSON.stringify(payload), 'utf8')
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(buf.byteLength) })
      res.end(buf)
    }

    if (authHeader !== `Bearer ${appSecret}`) {
      return send(401, { error: 'APP_AUTH_INVALID', error_description: 'Invalid app secret', component: 'store-metered-apps', operation: 'auth', retryable: false, next: 'check secret', request_id: 'req_auth' })
    }
    const snapMatch = url.pathname.match(/^\/api\/agentrouter\/v1\/metered-apps\/([^/]+)\/accounts\/([^/]+)\/snapshot$/)
    if (req.method === 'GET' && snapMatch) {
      const pathApp = decodeURIComponent(snapMatch[1]!)
      const account = decodeURIComponent(snapMatch[2]!)
      if (appIdHeader !== pathApp || pathApp !== appId) {
        return send(403, { error: 'APP_ID_MISMATCH', error_description: 'App ID mismatch', component: 'store-metered-apps', operation: 'snapshot', retryable: false, next: 'fix header', request_id: 'req_app' })
      }
      state.snapshotCalls.push({ account, appIdHeader, authHeader })
      if (state.failSnapshotStatus !== null) {
        return send(state.failSnapshotStatus, { error: 'TEMPORARILY_UNAVAILABLE', error_description: 'Simulated outage', component: 'store-metered-apps', operation: 'snapshot', retryable: state.failSnapshotStatus >= 500, next: 'retry', request_id: 'req_fail' })
      }
      return send(200, buildSnapshotDto(account))
    }

    const debitMatch = url.pathname.match(/^\/api\/agentrouter\/v1\/metered-apps\/([^/]+)\/usage\/debit$/)
    if (req.method === 'POST' && debitMatch) {
      const pathApp = decodeURIComponent(debitMatch[1]!)
      if (appIdHeader !== pathApp || pathApp !== appId) {
        return send(403, { error: 'APP_ID_MISMATCH', error_description: 'App ID mismatch', component: 'store-metered-apps', operation: 'debit', retryable: false, next: 'fix header', request_id: 'req_app' })
      }
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(typeof c === 'string' ? Buffer.from(c) : c)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as StoreUsageDebitRequest
      const idemHeader = String(req.headers['idempotency-key'] ?? '')
      if (idemHeader && body.idempotencyKey && idemHeader !== body.idempotencyKey) {
        return send(400, { error: 'IDEMPOTENCY_KEY_MISMATCH', error_description: 'Header/body mismatch', component: 'store-metered-apps', operation: 'debit', retryable: false, next: 'align key', request_id: 'req_idem' })
      }
      state.debitCalls.push({ idempotencyHeader: idemHeader, body })
      if (state.failDebitStatus !== null) {
        return send(state.failDebitStatus, { error: 'TEMPORARILY_UNAVAILABLE', error_description: 'Simulated debit failure', component: 'store-metered-apps', operation: 'debit', retryable: state.failDebitStatus >= 500, next: 'retry', request_id: 'req_dfail' })
      }
      const key = `${appId}:${body.idempotencyKey}`
      const existing = state.receipts.get(key)
      if (existing) return send(200, { ...existing, deduplicated: true })

      const acc = state.accounts.get(body.account) ?? { walletPoints: 0, pools: [], activePlan: null }
      state.accounts.set(body.account, acc)
      let grossPoints = 0
      for (const m of body.meters) {
        const billable = Number((m.breakdown as { billableTokens?: unknown })?.billableTokens ?? m.quantity)
        grossPoints += Math.ceil(billable / 10_000) * state.pointsPer10kBillable
      }
      const appliedLocal = Math.min(grossPoints, Math.max(0, Number(body.localCoveredPoints ?? 0)))
      let remaining = Math.max(0, grossPoints - appliedLocal)
      const breakdown: StoreUsageDebitResponse['breakdown'] = []

      for (const pool of acc.pools) {
        if (remaining <= 0) break
        const take = Math.min(remaining, pool.remainingAmount)
        if (take > 0) {
          pool.usedAmount += take
          pool.remainingAmount -= take
          remaining -= take
          breakdown.push({ tier: pool.scope === 'platform_universal' ? 'platform_universal' : 'app_scoped', poolId: pool.poolId, planKind: pool.planKind, grossCoveredPoints: take, poolDebitedPoints: take, burnMultiplier: 1, softSpilled: false, spillReason: null, storeChargeOrderId: null })
        }
      }
      const floor = body.allowProtectedFloorDraw ? 0 : Math.max(0, body.protectedFloorPoints)
      const walletTake = Math.min(remaining, Math.max(0, acc.walletPoints - floor))
      if (walletTake > 0) {
        acc.walletPoints = Math.max(0, Number((acc.walletPoints - walletTake).toFixed(4)))
        remaining -= walletTake
        breakdown.push({ tier: 'platform_wallet', poolId: 'wallet:platform', planKind: 'wallet', grossCoveredPoints: walletTake, poolDebitedPoints: walletTake, burnMultiplier: 1, softSpilled: false, spillReason: null, storeChargeOrderId: 'ord_store_wallet_1' })
      }
      const receipt: StoreUsageDebitResponse = {
        receiptId: `rcpt_${state.receipts.size + 1}`, appId, idempotencyKey: body.idempotencyKey, account: body.account,
        projectId: body.projectId, lane: body.lane, deduplicated: false, status: 'settled', grossPoints, localCoveredPoints: appliedLocal,
        chargedPoints: grossPoints - appliedLocal - remaining, unsettledWorkerArrearsPoints: remaining, softSpillTriggered: false,
        meterCharges: body.meters.map((m) => ({ meterKey: m.meterKey, tariffId: 1, modelPattern: '*', quantity: m.quantity, grossPoints, quotaUnits: grossPoints * 5000 })),
        breakdown, snapshot: buildSnapshotDto(body.account), settledAt: new Date().toISOString(),
      }
      state.receipts.set(key, receipt)
      return send(200, receipt)
    }
    return send(404, { error: 'NOT_FOUND', error_description: 'Unknown path', component: 'store-metered-apps', operation: 'route', retryable: false, next: 'check path', request_id: 'req_404' })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as AddressInfo
  return Object.assign(state, {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  })
}

const makeBaseEnv = (dbUrl: string, storageDir: string, extra: Record<string, string> = {}) => ({
  HOST: '127.0.0.1', PORT: '0', DATABASE_URL: dbUrl, STORAGE_DIR: storageDir,
  BRIDGE_TOKEN: 'brg_p3_test_token', ADMIN_TOKEN: 'adm_p3_test_token', AUTH_MODE: 'dev_header', SESSION_SECRET: 'p3-session-secret',
  CONTAINER_RECIPE: 'bid-delivery-v1', BILLING_MODE: 'payg', STARTER_GRANT_CREDITS: '0',
  USAGE_QUOTA_ENABLED: 'true', USAGE_QUOTA_INCLUDED_TOKENS: '0', USAGE_QUOTA_OVERAGE_MODE: 'metered_overage',
  USAGE_QUOTA_OVERAGE_UNIT_TOKENS: '10000', USAGE_QUOTA_OVERAGE_CREDITS_PER_UNIT: '100', USAGE_QUOTA_MIN_CREDITS_TO_CONTINUE: '100',
  FRONTDESK_RESERVE_CREDITS: '1000', ...extra,
})

describe('PR-P3 Part B: Three-Mode BillingAuthority, PlatformStoreClient, Outbox & Store Webhooks', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!().catch(() => {})
  })

  it('keeps standalone default with ZERO Store calls; platform_shared syncs snapshot, 15s cache, checkout links & signed webhooks', { timeout: 35_000 }, async () => {
    const stub = await createStubStoreServer()
    cleanups.push(() => stub.close())

    // 1. Standalone default -> ZERO Store HTTP calls ever!
    const db1 = await createTestDb()
    cleanups.push(() => db1.close())
    const dir1 = await mkdtemp(path.join(os.tmpdir(), 'ar-p3-standalone-'))
    cleanups.push(() => rm(dir1, { recursive: true, force: true }))
    const rtStandalone = await startContainerRuntime(makeBaseEnv(db1.databaseUrl, dir1, {
      STORE_BILLING_BASE_URL: stub.baseUrl, STORE_BILLING_APP_SECRET: stub.appSecret,
    }))
    cleanups.push(() => rtStandalone.close())
    expect(rtStandalone.config.billingAuthorityMode).toBe('standalone')
    expect(rtStandalone.store.billingDebitOutbox.isEnabled()).toBe(false)
    const stSnap = await rtStandalone.store.getBillingSnapshot('usr_local_1')
    expect(stSnap.authorityMode).toBe('standalone')
    expect(stSnap.syncMeta.authoritativeSource).toBe('local_pg')
    expect(stub.snapshotCalls.length).toBe(0)
    expect(stub.debitCalls.length).toBe(0)

    // 2. platform_shared -> live snapshot, 15s cache hit, debit invalidation, webhook signature & auto-reconcile
    const db2 = await createTestDb()
    cleanups.push(() => db2.close())
    const dir2 = await mkdtemp(path.join(os.tmpdir(), 'ar-p3-platform-'))
    cleanups.push(() => rm(dir2, { recursive: true, force: true }))
    const webhookSecret = 'whsec_store_billing_p3_test'
    stub.accounts.set('acc_usr_p1', {
      walletPoints: 3500.4,
      pools: [{
        poolId: 'newapi_sub:42', sourceAuthority: 'platform_store', scope: 'platform_universal', planKind: 'monthly_pool',
        planId: 'pro_univ', planLabel: 'AgentRouter 专业通用池', priority: 300, unit: 'points',
        totalAmount: 1000, usedAmount: 100.2, remainingAmount: 899.8, resetPolicy: 'monthly_cycle',
        nextResetAt: null, expiresAt: '2027-01-31T00:00:00.000Z', appBurnMultiplier: 1, dailyAppCapPoints: null,
        dailyAppUsedPoints: 0, softSpillOnLimit: true, workerPoolCapAmount: null, workerPoolUsedAmount: 0, workerFrozenReason: null,
      }],
      activePlan: {
        subscriptionId: 'newapi_sub:42', planId: 'pro_univ', planLabel: 'AgentRouter 专业通用池', scope: 'platform_universal',
        planKind: 'monthly_pool', tierOrder: 20, periodStart: '2026-12-01T00:00:00.000Z', periodEnd: '2027-01-31T00:00:00.000Z',
        workerFrozenReason: null, entitlementsSnapshot: { collaborationModes: ['teamwork', 'swarm'], liveTeamBoard: true }, laneQuotaPolicySnapshot: null,
      },
    })

    const rtPlat = await startContainerRuntime(makeBaseEnv(db2.databaseUrl, dir2, {
      BILLING_AUTHORITY_MODE: 'platform_shared', STORE_BILLING_BASE_URL: stub.baseUrl, STORE_BILLING_APP_ID: stub.appId,
      STORE_BILLING_APP_SECRET: stub.appSecret, STORE_BILLING_WEBHOOK_SECRET: webhookSecret, BILLING_SNAPSHOT_CACHE_TTL_MS: '15000',
    }))
    cleanups.push(() => rtPlat.close())

    const snap1 = await rtPlat.store.getBillingSnapshot('usr_p1')
    const snap2 = await rtPlat.store.getBillingSnapshot('usr_p1')
    expect(snap1.authorityMode).toBe('platform_shared')
    expect(snap1.wallet.platformBalancePoints).toBe(3500)
    expect(snap1.wallet.effectiveTotalBalancePoints).toBe(3500)
    expect(snap1.pools[0]?.remainingAmount).toBe(899)
    expect(snap1.entitlements.values.liveTeamBoard).toBe(true)
    expect(snap1.syncMeta.authoritativeSource).toBe('store_live')
    expect(snap2.wallet.platformBalancePoints).toBe(3500)
    expect(stub.snapshotCalls.length).toBe(1)

    const coRes = await fetch(`${rtPlat.baseUrl}/api/container/v1/billing/store-checkout?offerId=pro_univ&revision=r1`, { headers: { 'X-Subject': 'usr_p1' } })
    expect(coRes.status).toBe(200)
    const coBody = (await coRes.json()) as { storeCheckout: { planOrdersApiUrl: string; checkoutUrl: string } }
    expect(coBody.storeCheckout.planOrdersApiUrl).toBe(`${stub.baseUrl}/api/agentrouter/v1/plan-orders`)
    expect(coBody.storeCheckout.checkoutUrl).toContain('offerId=pro_univ')
    const sumRes = await fetch(`${rtPlat.baseUrl}/api/container/v1/billing/summary`, { headers: { 'X-Subject': 'usr_p1' } })
    expect(sumRes.status).toBe(200)
    const sumJson = (await sumRes.json()) as { activeAccount: { balanceCredits: number }; laneQuota: { workerQuotaState: string; protectedFloorCredits: number }; storeCheckout?: { checkoutUrl: string } }
    expect(sumJson.activeAccount.balanceCredits).toBe(3500)
    expect(sumJson.laneQuota.protectedFloorCredits).toBe(1000)
    expect(sumJson.laneQuota.workerQuotaState).toBe('available')
    expect(sumJson.storeCheckout?.checkoutUrl).toContain('/plans')

    const { project: proj } = await rtPlat.store.createProject('usr_p1', { title: 'Platform Shared Project', workflowMode: 'direct' })
    const lease = await rtPlat.store.acquireWorkerDispatchLease(proj.id, { dispatchId: 'disp_p1', lane: 'worker' })
    expect(lease.admitted).toBe(true)

    const usageRes = await rtPlat.store.reportProjectUsage(proj.id, 'watch-1', {
      idempotencyKey: 'turn_p1_1', lane: 'worker', model: 'Gemini Neon (High)', inputTokens: 20_000, cacheReadTokens: 0, outputTokens: 0, turnCount: 1,
    })
    expect(usageRes.chargedCredits).toBe(200)
    expect(stub.debitCalls.length).toBe(1)
    expect(stub.debitCalls[0]!.idempotencyHeader).toBe(`usage:${proj.id}:turn_p1_1`)
    const outboxRow = (await rtPlat.store.pool.query(`SELECT status, store_receipt_id FROM billing_debit_outbox WHERE project_id = $1`, [proj.id])).rows[0]!
    expect(outboxRow).toMatchObject({ status: 'sent', store_receipt_id: 'rcpt_1' })

    // P1-2: debitUsage refreshes snapshotCache with receipt.snapshot (zero extra GET /snapshot call!)
    const snapAfterDebit = await rtPlat.store.getBillingSnapshot('usr_p1')
    expect(stub.snapshotCalls.length).toBe(1)
    expect(snapAfterDebit.pools[0]?.remainingAmount).toBe(699)

    // Signed webhook: invalid sig -> 401; valid order.paid.v1 & wallet.credited.v1 -> 200 + cache invalidation + reconcile!
    await rtPlat.store.pool.query(`UPDATE projects SET quota_status = 'blocked_insufficient_credits', worker_quota_paused_at = NOW(), usage_blocked_at = NOW() WHERE id = $1`, [proj.id])
    const eventId = '0195a000-0000-7000-8000-000000000001'
    const nowSec = Math.floor(Date.now() / 1000)
    const webhookBody = JSON.stringify({
      event_id: eventId, event_type: 'order.paid.v1', schema_version: 'v1', occurred_at: new Date().toISOString(),
      source: 'store-sales', severity: 'info', subject: 'acc_usr_p1', dedupe_key: 'order.paid:ord_1', trace_id: 'tr_1',
      payload: { account: 'acc_usr_p1', orderId: 'ord_1' },
    })
    const badSig = await fetch(`${rtPlat.baseUrl}/api/container/v1/billing/store-events`, {
      method: 'POST', body: webhookBody,
      headers: { 'Content-Type': 'application/json', 'X-AgentRouter-Event-Id': eventId, 'X-AgentRouter-Timestamp': String(nowSec), 'X-AgentRouter-Signature': `sha256=${'0'.repeat(64)}` },
    })
    expect(badSig.status).toBe(401)

    const okHook = await fetch(`${rtPlat.baseUrl}/api/container/v1/billing/store-events`, {
      method: 'POST', body: webhookBody,
      headers: { 'Content-Type': 'application/json', 'X-AgentRouter-Event-Id': eventId, 'X-AgentRouter-Timestamp': String(nowSec), 'X-AgentRouter-Signature': signWebhookPayload({ bodyJson: webhookBody, timestamp: nowSec, eventId, secret: webhookSecret }) },
    })
    expect(okHook.status).toBe(200)
    const hookJson = (await okHook.json()) as { cacheInvalidated: boolean; reconciledProjectIds: string[] }
    expect(hookJson.cacheInvalidated).toBe(true)
    expect(hookJson.reconciledProjectIds).toContain(proj.id)
    const projAfterHook = (await rtPlat.store.pool.query(`SELECT quota_status, worker_quota_paused_at FROM projects WHERE id = $1`, [proj.id])).rows[0]!
    expect(['normal', 'metered_overage']).toContain(projAfterHook.quota_status)
    expect(projAfterHook.worker_quota_paused_at).toBeNull()
    expect(stub.snapshotCalls.length).toBe(2)

    // wallet.credited.v1 also invalidates cache cleanly
    const ev2 = '0195a000-0000-7000-8000-000000000002'
    const body2 = JSON.stringify({ event_id: ev2, event_type: 'wallet.credited.v1', schema_version: 'v1', occurred_at: new Date().toISOString(), source: 'store-sales', severity: 'info', subject: 'acc_usr_p1', dedupe_key: 'wallet.credited:t_1', trace_id: 'tr_2', payload: { account: 'acc_usr_p1', points: 500 } })
    const okHook2 = await fetch(`${rtPlat.baseUrl}/api/container/v1/billing/store-events`, {
      method: 'POST', body: body2,
      headers: { 'Content-Type': 'application/json', 'X-AgentRouter-Event-Id': ev2, 'X-AgentRouter-Timestamp': String(nowSec), 'X-AgentRouter-Signature': signWebhookPayload({ bodyJson: body2, timestamp: nowSec, eventId: ev2, secret: webhookSecret }) },
    })
    expect(okHook2.status).toBe(200)
    await rtPlat.store.getBillingSnapshot('usr_p1')
    expect(stub.snapshotCalls.length).toBe(3)

    // Fail-closed 503 when STORE_BILLING_WEBHOOK_SECRET is unconfigured
    expect((await fetch(`${rtStandalone.baseUrl}/api/container/v1/billing/store-events`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: webhookBody })).status).toBe(503)
  })

  it('enforces all 4 SPEC §1.3 Store outage resilience windows (<=15s live, 15-60s 2x lease grace, 60-300s Frontdesk-only, >300s fail-closed with reads open)', { timeout: 30_000 }, async () => {
    expect(evaluateStoreSnapshotFreshness(10_000)).toMatchObject({ window: 'live', degraded: false, authoritativeSource: 'store_live', frontdeskAllowed: true, workerPolicy: 'normal' })
    expect(evaluateStoreSnapshotFreshness(30_000)).toMatchObject({ window: 'degraded_grace', degraded: true, authoritativeSource: 'store_cache_stale', frontdeskAllowed: true, workerPolicy: 'buffer_2x_lease' })
    expect(evaluateStoreSnapshotFreshness(120_000)).toMatchObject({ window: 'frontdesk_only_stale', degraded: true, authoritativeSource: 'store_cache_stale', frontdeskAllowed: true, workerPolicy: 'fail_closed' })
    expect(evaluateStoreSnapshotFreshness(305_000)).toMatchObject({ window: 'unavailable', degraded: true, authoritativeSource: 'store_cache_stale', frontdeskAllowed: false, workerPolicy: 'fail_closed' })

    const stub = await createStubStoreServer()
    cleanups.push(() => stub.close())
    const db = await createTestDb()
    cleanups.push(() => db.close())
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ar-p3-outage-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    let fakeNow = Date.parse('2026-12-27T10:00:00.000Z')
    stub.accounts.set('acc_usr_out', { walletPoints: 3000, pools: [], activePlan: null })
    stub.accounts.set('acc_usr_lowbuf', { walletPoints: 1300, pools: [], activePlan: null })

    const rt = await startContainerRuntime(makeBaseEnv(db.databaseUrl, dir, {
      BILLING_AUTHORITY_MODE: 'platform_shared', STORE_BILLING_BASE_URL: stub.baseUrl, STORE_BILLING_APP_ID: stub.appId, STORE_BILLING_APP_SECRET: stub.appSecret,
    }))
    cleanups.push(() => rt.close())

    const clockClient = new PlatformStoreClient({ baseUrl: stub.baseUrl, appId: stub.appId, appSecret: stub.appSecret, nowMs: () => fakeNow })
    ;(rt.store.billingAuthority as unknown as { storeClient: PlatformStoreClient }).storeClient = clockClient

    const { project: projHigh } = await rt.store.createProject('usr_out', { title: 'Outage High Buffer', workflowMode: 'direct' })
    const { project: projLow } = await rt.store.createProject('usr_lowbuf', { title: 'Outage Low Buffer', workflowMode: 'direct' })
    await rt.store.getBillingSnapshot('usr_out')
    await rt.store.getBillingSnapshot('usr_lowbuf')

    // Store goes DOWN (503)
    stub.failSnapshotStatus = 503

    // Window 2 (t=+30s): high buffer (2000 >= 2*200) allows Worker; low buffer (300 < 400) denies Worker!
    fakeNow += 30_000
    const leaseHighW2 = await rt.store.acquireWorkerDispatchLease(projHigh.id, { dispatchId: 'd_w2_hi', lane: 'worker' })
    expect(leaseHighW2.admitted).toBe(true)
    await rt.store.releaseWorkerDispatchLease(projHigh.id, 'd_w2_hi')

    const leaseLowW2 = await rt.store.acquireWorkerDispatchLease(projLow.id, { dispatchId: 'd_w2_lo', lane: 'worker' })
    expect(leaseLowW2.admitted).toBe(false)
    expect(leaseLowW2.reason).toBe('billing_authority_unavailable')

    // Window 3 (t=+120s): Frontdesk OPEN on cached floor (201); Worker FAIL-CLOSED!
    fakeNow += 90_000
    const leaseW3 = await rt.store.acquireWorkerDispatchLease(projHigh.id, { dispatchId: 'd_w3', lane: 'worker' })
    expect(leaseW3.admitted).toBe(false)
    expect(leaseW3.reason).toBe('billing_authority_unavailable')
    expect((await fetch(`${rt.baseUrl}/api/container/v1/projects/${projHigh.id}/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Subject': 'usr_out' }, body: JSON.stringify({ body: '请解读现有文件' }),
    })).status).toBe(201)

    // Window 4 (t=+305s): New AI turns FAIL-CLOSED (503), reads remain 100% OPEN (200)!
    fakeNow += 185_000
    expect((await fetch(`${rt.baseUrl}/api/container/v1/projects/${projHigh.id}/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Subject': 'usr_out' }, body: JSON.stringify({ body: '新对话' }),
    })).status).toBe(503)
    expect((await fetch(`${rt.baseUrl}/api/container/v1/projects/${projHigh.id}/events`, { headers: { 'X-Subject': 'usr_out' } })).status).toBe(200)

    // Uncached Store outage also fails closed (503) for new AI turns while reads stay open (200)
    const { project: projCold } = await rt.store.createProject('usr_cold_uncached', { title: 'Cold Uncached', workflowMode: 'direct' })
    expect((await fetch(`${rt.baseUrl}/api/container/v1/projects/${projCold.id}/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Subject': 'usr_cold_uncached' }, body: JSON.stringify({ body: '冷启动新消息' }),
    })).status).toBe(503)
    expect((await fetch(`${rt.baseUrl}/api/container/v1/projects/${projCold.id}/events`, { headers: { 'X-Subject': 'usr_cold_uncached' } })).status).toBe(200)
  })

  it('handles hybrid local-first -> Store overflow, Frontdesk floor preservation & durable outbox retry/backoff/abandonment at 50 attempts', { timeout: 35_000 }, async () => {
    const stub = await createStubStoreServer()
    cleanups.push(() => stub.close())
    const db = await createTestDb()
    cleanups.push(() => db.close())
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ar-p3-hybrid-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    stub.accounts.set('acc_hyb_1', { walletPoints: 1500, pools: [], activePlan: null })
    const rt = await startContainerRuntime(makeBaseEnv(db.databaseUrl, dir, {
      BILLING_AUTHORITY_MODE: 'hybrid', STORE_BILLING_BASE_URL: stub.baseUrl, STORE_BILLING_APP_ID: stub.appId, STORE_BILLING_APP_SECRET: stub.appSecret,
    }))
    cleanups.push(() => rt.close())

    const acct = await rt.store.ensurePersonalBillingAccount('usr_hyb', 'Hybrid User')
    await rt.store.pool.query(`UPDATE billing_accounts SET store_account_id = 'acc_hyb_1', auto_platform_overflow = TRUE WHERE id = $1`, [acct.id])
    await rt.store.grantCredits({ subject: 'usr_hyb', amountCredits: 300, reason: 'local app wallet', idempotencyKey: 'hyb_w_1' })
    await rt.store.pool.query(
      `INSERT INTO billing_subscriptions (id, billing_account_id, plan_id, plan_label, status, monthly_tokens_total, monthly_tokens_used, price_credits, scope, plan_kind, reset_policy, pool_unit, pool_points_total, pool_points_used, period_start, period_end)
       VALUES ('sub_hyb_pack', $1, 'app_pack', '应用项目包', 'active', 1, 0, 400, 'app_scoped', 'project_pack', 'never', 'points', 400, 0, NOW(), NOW() + INTERVAL '30 days')`,
      [acct.id],
    )
    const hybSnap = await rt.store.getBillingSnapshot('usr_hyb')
    expect(hybSnap.syncMeta.authoritativeSource).toBe('hybrid_merged')
    expect(hybSnap.wallet).toMatchObject({ localBalancePoints: 300, platformBalancePoints: 1500, effectiveTotalBalancePoints: 1800 })

    const { project: proj } = await rt.store.createProject('usr_hyb', { title: 'Hybrid Overflow Project', workflowMode: 'direct' })

    // Turn 1 (300 pts): 100% absorbed by local app_scoped points pool -> ZERO Store debit!
    await rt.store.reportProjectUsage(proj.id, 'watch-1', { idempotencyKey: 'hyb_t1', lane: 'worker', inputTokens: 30_000, cacheReadTokens: 0, outputTokens: 0, turnCount: 1 })
    expect(stub.debitCalls.length).toBe(0)
    expect(Number((await rt.store.pool.query(`SELECT pool_points_used FROM billing_subscriptions WHERE id = 'sub_hyb_pack'`)).rows[0]!.pool_points_used)).toBe(300)

    // Turn 2 (600 pts, worker): burns remaining local pool (100) + local wallet (300) -> overflows 200 pts to Store!
    await rt.store.reportProjectUsage(proj.id, 'watch-1', { idempotencyKey: 'hyb_t2', lane: 'worker', inputTokens: 60_000, cacheReadTokens: 0, outputTokens: 0, turnCount: 1 })
    expect(stub.debitCalls.length).toBe(1)
    expect(stub.debitCalls[0]!.body).toMatchObject({ localCoveredPoints: 400, protectedFloorPoints: 1000, allowProtectedFloorDraw: false })
    expect(stub.accounts.get('acc_hyb_1')!.walletPoints).toBe(1300)
    expect(Number((await rt.store.pool.query(`SELECT balance_credits FROM credit_accounts WHERE subject = 'usr_hyb'`)).rows[0]!.balance_credits)).toBe(0)

    // Turn 3 (500 pts, worker): Store charges 300, preserves 1000 Frontdesk floor, returns 200 unsettledWorkerArrearsPoints -> recorded into worker_arrears_credits!
    await rt.store.reportProjectUsage(proj.id, 'watch-1', { idempotencyKey: 'hyb_t3', lane: 'worker', inputTokens: 50_000, cacheReadTokens: 0, outputTokens: 0, turnCount: 1 })
    expect(stub.accounts.get('acc_hyb_1')!.walletPoints).toBe(1000)
    expect(Number((await rt.store.pool.query(`SELECT worker_arrears_credits FROM projects WHERE id = $1`, [proj.id])).rows[0]!.worker_arrears_credits)).toBe(200)

    // Outbox durability + idempotent retry after 503 + backoff curve + abandonment at 50 attempts
    expect([1, 2, 3, 4, 5, 6, 7].map(computeDebitOutboxBackoffMs)).toEqual([2000, 4000, 8000, 16000, 32000, 60000, 60000])
    stub.failDebitStatus = 503
    await rt.store.reportProjectUsage(proj.id, 'watch-1', { idempotencyKey: 'hyb_t4_503', lane: 'frontdesk', inputTokens: 10_000, cacheReadTokens: 0, outputTokens: 0, turnCount: 1 })
    const pendingRow = (await rt.store.pool.query(`SELECT id, status, attempts, last_error FROM billing_debit_outbox WHERE idempotency_key = $1`, [`usage:${proj.id}:hyb_t4_503`])).rows[0]!
    expect(pendingRow.status).toBe('pending')
    expect(Number(pendingRow.attempts)).toBe(1)
    expect(String(pendingRow.last_error)).not.toContain(stub.appSecret)

    stub.failDebitStatus = null
    const flushRes = await rt.store.billingDebitOutbox.flushPending({ nowIso: new Date(Date.now() + 10_000).toISOString() })
    expect(flushRes.sent).toBe(1)
    expect((await rt.store.pool.query(`SELECT status, store_receipt_id FROM billing_debit_outbox WHERE id = $1`, [pendingRow.id])).rows[0]).toMatchObject({ status: 'sent' })
    expect(stub.accounts.get('acc_hyb_1')!.walletPoints).toBe(900)

    // Idempotent replay with same idempotencyKey returns deduplicated=true with ZERO double charge!
    const replayReceipt = await rt.store.platformStoreClient!.debitUsage({
      idempotencyKey: `usage:${proj.id}:hyb_t4_503`, account: 'acc_hyb_1', projectId: proj.id, lane: 'frontdesk',
      occurredAt: new Date().toISOString(), allowProtectedFloorDraw: true, protectedFloorPoints: 1000,
      meters: [{ meterKey: 'ag_frontdesk_tokens', quantity: 10_000, breakdown: { billableTokens: 10_000 } }],
    })
    expect(replayReceipt.deduplicated).toBe(true)
    expect(stub.accounts.get('acc_hyb_1')!.walletPoints).toBe(900)

    // Hybrid with autoPlatformOverflow=false NEVER overflows to Store and preserves local Frontdesk floor!
    const noOvAcct = await rt.store.ensurePersonalBillingAccount('usr_hyb_noov', 'No Overflow User')
    await rt.store.pool.query(`UPDATE billing_accounts SET store_account_id = 'acc_hyb_1', auto_platform_overflow = FALSE WHERE id = $1`, [noOvAcct.id])
    await rt.store.grantCredits({ subject: 'usr_hyb_noov', amountCredits: 1100, reason: 'local only', idempotencyKey: 'noov_w1' })
    const { project: projNoOv } = await rt.store.createProject('usr_hyb_noov', { title: 'No Overflow Project', workflowMode: 'direct' })
    const debitsBefore = stub.debitCalls.length
    await rt.store.reportProjectUsage(projNoOv.id, 'watch-1', { idempotencyKey: 'noov_t1', lane: 'worker', inputTokens: 30_000, cacheReadTokens: 0, outputTokens: 0, turnCount: 1 })
    expect(stub.debitCalls.length).toBe(debitsBefore)
    expect(Number((await rt.store.pool.query(`SELECT balance_credits FROM credit_accounts WHERE subject = 'usr_hyb_noov'`)).rows[0]!.balance_credits)).toBe(1000)
    expect(Number((await rt.store.pool.query(`SELECT worker_arrears_credits FROM projects WHERE id = $1`, [projNoOv.id])).rows[0]!.worker_arrears_credits)).toBe(200)

    // Abandonment after 50 attempts emits ops alert event with ZERO leaked secrets!
    const alerts: BillingOutboxAbandonedAlert[] = []
    const busAlerts: BillingOutboxAbandonedAlert[] = []
    rt.store.eventsBus.on(BILLING_OUTBOX_ABANDONED_EVENT, (a: BillingOutboxAbandonedAlert) => busAlerts.push(a))
    const outbox50 = new BillingDebitOutboxService({
      pool: rt.store.pool, storeClient: new PlatformStoreClient({ baseUrl: stub.baseUrl, appId: stub.appId, appSecret: stub.appSecret }),
      enabled: true, maxAttempts: 50, eventsBus: rt.store.eventsBus, onAbandoned: (a) => alerts.push(a),
    })
    const conn = await rt.store.pool.connect()
    let abId = ''
    try {
      abId = (await enqueueBillingDebitTx(conn, {
        idempotencyKey: `usage:${proj.id}:abandon_50`, appId: stub.appId, subject: 'usr_hyb', storeAccountId: 'acc_hyb_1',
        billingAccountId: acct.id, projectId: proj.id, lane: 'worker',
        payload: { idempotencyKey: `usage:${proj.id}:abandon_50`, account: 'acc_hyb_1', projectId: proj.id, lane: 'worker', occurredAt: new Date().toISOString(), allowProtectedFloorDraw: false, protectedFloorPoints: 1000, meters: [{ meterKey: 'ag_worker_tokens', quantity: 10_000, breakdown: { billableTokens: 10_000 } }] },
      })).id
    } finally { conn.release() }
    await rt.store.pool.query(`UPDATE billing_debit_outbox SET attempts = 49 WHERE id = $1`, [abId])
    stub.failDebitStatus = 503
    const abRes = await outbox50.deliverById(abId)
    expect(abRes).toMatchObject({ outcome: 'abandoned', attempts: 50 })
    expect(alerts.length).toBe(1)
    expect(busAlerts.length).toBe(1)
    expect(alerts[0]!.lastError).not.toContain(stub.appSecret)
    expect((await rt.store.pool.query(`SELECT status, attempts FROM billing_debit_outbox WHERE id = $1`, [abId])).rows[0]).toMatchObject({ status: 'abandoned', attempts: 50 })
    await outbox50.stop()
    expect(DEFAULT_LANE_QUOTA_POLICY.reserveEffortLevel).toBe('medium')
  })
})
