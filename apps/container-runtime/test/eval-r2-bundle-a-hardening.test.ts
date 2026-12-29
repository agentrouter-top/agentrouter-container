// Round-2 Eval Bundle A Regression Tests:
// 1. P1 #1: EntitlementsService activePlanOverride: null fail-closed (no stale local PG leak) + HybridBillingAuthority parity
// 2. P1 #2: Store entitlement receiver monotonic subscription_seq fence (out-of-order downgrade prevention)
// 3. P1 #3: BRIDGE_TOKEN fail-closed X-Bridge-Project-Id & threadId scope on POST /signals + PUT .../readme
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { Pool } from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentBridgeClient } from '@agentrouter-top/agent-bridge'
import type { ContainerDefinition } from '@agentrouter-top/container-protocol'
import { bootstrapSchema } from '../server/db.ts'
import {
  EntitlementsService,
  buildRuntimeEntitlementsConfig,
  type RawMonthlyPlanOverlay,
} from '../server/domains/billing/entitlements-service.ts'
import { HybridBillingAuthority } from '../server/domains/billing/authority/hybrid-authority.ts'
import { PlatformSharedBillingAuthority } from '../server/domains/billing/authority/platform-shared-authority.ts'
import { PlatformStoreClient, type StoreBillingSnapshotResponse } from '../server/domains/billing/platform-store-client.ts'
import {
  applyStoreEntitlementGrant,
  STORE_ENTITLEMENT_EVENT_TYPE,
  STORE_ENTITLEMENT_SCHEMA_VERSION,
  StoreEntitlementGrantPayloadSchema,
  type StoreEntitlementGrantPayload,
} from '../server/domains/billing/store-entitlement-receiver.ts'
import { ensureUnifiedPlanSchema } from '../server/domains/billing/unified-plan-schemas.ts'
import { startContainerRuntime } from '../server/index.ts'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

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

async function createTestPg(): Promise<{ pool: Pool; databaseUrl: string }> {
  const databaseUrl = await createTestDbUrl()
  const pool = new Pool({ connectionString: databaseUrl, max: 1 })
  cleanups.push(() => pool.end())
  await bootstrapSchema(pool)
  await ensureUnifiedPlanSchema(pool)
  return { pool, databaseUrl }
}

async function startStubStoreWithNoActivePlan(): Promise<{ client: PlatformStoreClient }> {
  const appId = 'eval-r2-app'
  const appSecret = 'stsec_eval_r2_bundle_a_secret'
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const account = decodeURIComponent(url.pathname.split('/').slice(-2, -1)[0] ?? 'acc_unknown')
    const dto: StoreBillingSnapshotResponse = {
      schemaVersion: '2.0', appId, account, accountOpened: true, accountStatus: 'ok',
      currency: 'CNY', pointsPerYuan: 100, quotaUnitsPerPoint: 5000,
      wallet: { balancePoints: 0, exactBalancePoints: 0, quotaUnits: 0 },
      pools: [], activePlan: null,
      dailyAppBurn: { dayKey: '2026-12-29', timezone: 'Asia/Shanghai', chargedPoints: 0, universalPlanPoints: 0 },
      fetchedAt: new Date().toISOString(),
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(dto))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as AddressInfo
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  return {
    client: new PlatformStoreClient({ baseUrl: `http://127.0.0.1:${port}`, appId, appSecret, snapshotCacheTtlMs: 0 }),
  }
}

function makeGrant(overrides: Partial<StoreEntitlementGrantPayload> = {}): StoreEntitlementGrantPayload {
  return StoreEntitlementGrantPayloadSchema.parse({
    schemaVersion: STORE_ENTITLEMENT_SCHEMA_VERSION,
    eventType: STORE_ENTITLEMENT_EVENT_TYPE,
    grantKind: 'subscription_grant',
    orderId: 'ord_eval_r2_1',
    subscriptionSeq: 2,
    idempotencyKey: 'idem_eval_r2_1',
    appId: 'xuzhang',
    account: 'acc_seq_guard_user',
    offerId: 'pro_monthly',
    revision: 'rev_2',
    title: '专业版',
    planKind: 'monthly_pool',
    resetPolicy: 'weekly_rolling',
    poolPointsTotal: 500,
    workerPoolCapPoints: 300,
    windowSeconds: 18_000,
    windowCapPoints: 125,
    cycleDays: 28,
    periodStart: '2026-12-01T00:00:00.000Z',
    periodEnd: '2026-12-29T00:00:00.000Z',
    previousPeriodEnd: null,
    nextResetAt: '2026-12-08T00:00:00.000Z',
    entitlements: { liveTeamBoard: true },
    laneQuotaPolicy: null,
    issuedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  })
}

describe('Round-2 Eval Bundle A Hardening (Billing Entitlements, Monotonic Seq, Bridge Scope)', () => {
  it('P1 #1: honors explicit activePlanOverride: null in PlatformShared while keeping Hybrid local plan fallback intact', async () => {
    const { pool } = await createTestPg()
    const { client: storeClient } = await startStubStoreWithNoActivePlan()
    const container = {
      id: 'eval-r2-app',
      name: 'Eval R2 Container',
      description: 'Bundle A P1 #1 test container',
      pricingPolicy: {
        currency: 'CNY',
        billingMode: 'outcome_hybrid',
        monthlyPlans: [
          { id: 'pro_monthly', label: '专业版', priceCredits: 19900, monthlyTokens: 500_000, waiveOutcomeFee: false, allowImmediateUpload: true, summary: '专业版' },
        ],
      },
    } as unknown as ContainerDefinition
    const overlays = new Map<string, RawMonthlyPlanOverlay>([
      ['pro_monthly', { tierOrder: 20, entitlements: { liveTeamBoard: true } }],
    ])
    const entitlementsConfig = buildRuntimeEntitlementsConfig({
      container,
      planOverlaysById: overlays,
      rawDefinitionDefaultEntitlements: { liveTeamBoard: false },
    })
    const entitlementsService = new EntitlementsService({ pool, container, entitlementsConfig })

    await pool.query(
      `INSERT INTO billing_accounts (id, type, name, owner_subject, wallet_subject, store_account_id)
       VALUES ('ba_alice', 'personal', 'Alice', 'alice', 'alice', 'acc_alice')`,
    )
    await pool.query(
      `INSERT INTO billing_subscriptions (
         id, billing_account_id, plan_id, plan_label, status,
         monthly_tokens_total, monthly_tokens_used, price_credits,
         scope, plan_kind, reset_policy, pool_unit, pool_points_total, pool_points_used,
         period_start, period_end, plan_snapshot
       ) VALUES (
         'sub_stale_pro', 'ba_alice', 'pro_monthly', '专业版', 'active',
         500000, 0, 19900, 'account', 'monthly_pool', 'weekly_rolling', 'points', 500, 0,
         NOW() - INTERVAL '1 day', NOW() + INTERVAL '20 days',
         '{"planId":"pro_monthly","planLabel":"专业版","tierOrder":20,"entitlements":{"liveTeamBoard":true}}'::jsonb
       )`,
    )

    // Direct EntitlementsService: explicit null MUST NOT fall back to local PG; omitted undefined still reads PG
    const forcedNull = await entitlementsService.resolveForSubject({
      subject: 'alice', billingAccountId: 'ba_alice', activePlanOverride: null,
    })
    expect(forcedNull.planId).toBeNull()
    expect(forcedNull.values.liveTeamBoard).toBe(false)

    const standaloneRead = await entitlementsService.resolveForSubject({
      subject: 'alice', billingAccountId: 'ba_alice',
    })
    expect(standaloneRead.planId).toBe('pro_monthly')
    expect(standaloneRead.values.liveTeamBoard).toBe(true)

    // PlatformSharedBillingAuthority: Store activePlan: null revokes stale local pro_monthly
    const platformShared = new PlatformSharedBillingAuthority({
      pool, appId: 'eval-r2-app', entitlementsService, storeClient, planCatalog: entitlementsService.getPlanCatalog(),
    })
    const sharedSnap = await platformShared.getBillingSnapshot('alice', { billingAccountId: 'ba_alice' })
    expect(sharedSnap.activePlan).toBeNull()
    expect(sharedSnap.entitlements.planId).toBeNull()
    expect(sharedSnap.entitlements.values.liveTeamBoard).toBe(false)

    // HybridBillingAuthority companion parity: local pro_monthly still resolves when Store has no plan
    const hybrid = new HybridBillingAuthority({
      pool, appId: 'eval-r2-app', entitlementsService, storeClient, planCatalog: entitlementsService.getPlanCatalog(),
    })
    const hybridAlice = await hybrid.getBillingSnapshot('alice', { billingAccountId: 'ba_alice' })
    expect(hybridAlice.activePlan?.planId).toBe('pro_monthly')
    expect(hybridAlice.entitlements.planId).toBe('pro_monthly')
    expect(hybridAlice.entitlements.values.liveTeamBoard).toBe(true)

    const hybridBob = await hybrid.getBillingSnapshot('bob')
    expect(hybridBob.activePlan).toBeNull()
    expect(hybridBob.entitlements.planId).toBeNull()
    expect(hybridBob.entitlements.values.liveTeamBoard).toBe(false)
  })

  it('P1 #2: blocks out-of-order lower subscription_seq webhooks without downgrading active paid tier', async () => {
    const { pool } = await createTestPg()
    const now = new Date('2026-12-05T00:00:00.000Z')

    const proRes = await applyStoreEntitlementGrant({
      pool, source: 'webhook', now,
      payload: makeGrant({ orderId: 'ord_pro_seq2', idempotencyKey: 'idem_pro_seq2', subscriptionSeq: 2, offerId: 'pro_monthly', poolPointsTotal: 500 }),
    })
    expect(proRes.staleSuperseded).toBeUndefined()

    const staleGrantPayload = makeGrant({
      grantKind: 'subscription_grant', orderId: 'ord_starter_seq1', idempotencyKey: 'idem_starter_seq1',
      subscriptionSeq: 1, offerId: 'starter_monthly', title: '标准版', poolPointsTotal: 100,
    })
    let reconcileCalls = 0
    const staleGrant = await applyStoreEntitlementGrant({
      pool, source: 'webhook', now, payload: staleGrantPayload,
      reconcileBillingAccount: async () => { reconcileCalls += 1; return [] },
    })
    expect(staleGrant.ok).toBe(true)
    expect(staleGrant.idempotentReplay).toBe(false)
    expect(staleGrant.staleSuperseded).toBe(true)
    expect(staleGrant.supersededBySeq).toBe(2)
    expect(staleGrant.subscriptionId).toBe(proRes.subscriptionId)
    expect(reconcileCalls).toBe(0)

    const staleReplay = await applyStoreEntitlementGrant({ pool, source: 'webhook', now, payload: staleGrantPayload })
    expect(staleReplay.idempotentReplay).toBe(true)
    expect(staleReplay.staleSuperseded).toBe(true)
    expect(staleReplay.supersededBySeq).toBe(2)

    const staleExtend = await applyStoreEntitlementGrant({
      pool, source: 'webhook', now,
      payload: makeGrant({
        grantKind: 'subscription_extend', orderId: 'ord_starter_ext_seq1', idempotencyKey: 'idem_starter_ext_seq1',
        subscriptionSeq: 1, offerId: 'starter_monthly', poolPointsTotal: 100,
      }),
    })
    expect(staleExtend.staleSuperseded).toBe(true)
    expect(staleExtend.supersededBySeq).toBe(2)

    const { rows: subs } = await pool.query(
      `SELECT id, plan_id, status, pool_points_total FROM billing_subscriptions WHERE billing_account_id = $1`,
      [proRes.billingAccountId],
    )
    expect(subs).toHaveLength(1)
    expect(subs[0]).toMatchObject({ id: proRes.subscriptionId, plan_id: 'pro_monthly', status: 'active' })
    expect(Number(subs[0]!.pool_points_total)).toBe(500)

    const { rows: staleRows } = await pool.query(
      `SELECT subscription_id, result_json FROM store_entitlement_deliveries WHERE idempotency_key = 'idem_starter_seq1'`,
    )
    expect(staleRows[0]?.subscription_id).toBeNull()
    expect(staleRows[0]?.result_json?.status).toBe('stale_superseded')

    // Additive topup_pack (seq=1) AND same-seq subscription_extend (seq=2) still succeed
    const packRes = await applyStoreEntitlementGrant({
      pool, source: 'webhook', now,
      payload: makeGrant({
        grantKind: 'topup_pack', orderId: 'ord_pack_seq1', idempotencyKey: 'idem_pack_seq1', subscriptionSeq: 1,
        offerId: 'topup_90d_2k', planKind: 'project_pack', resetPolicy: 'never', poolPointsTotal: 2000,
        workerPoolCapPoints: null, windowSeconds: null, windowCapPoints: null, cycleDays: 90,
        periodEnd: '2027-03-01T00:00:00.000Z', nextResetAt: null,
      }),
    })
    expect(packRes.staleSuperseded).toBeUndefined()

    const sameSeqExt = await applyStoreEntitlementGrant({
      pool, source: 'webhook', now,
      payload: makeGrant({
        grantKind: 'subscription_extend', orderId: 'ord_pro_ext_seq2', idempotencyKey: 'idem_pro_ext_seq2',
        subscriptionSeq: 2, offerId: 'pro_monthly', poolPointsTotal: 500,
        periodStart: '2026-12-29T00:00:00.000Z', periodEnd: '2027-01-26T00:00:00.000Z', previousPeriodEnd: '2026-12-29T00:00:00.000Z',
      }),
    })
    expect(sameSeqExt.staleSuperseded).toBeUndefined()
    expect(sameSeqExt.periodEnd).toBe('2027-01-26T00:00:00.000Z')
  })

  it('P1 #3: enforces BRIDGE_TOKEN X-Bridge-Project-Id and threadId scope on POST /signals and PUT .../readme', async () => {
    const databaseUrl = await createTestDbUrl()
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-eval-r2-a-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const bridgeToken = 'brg_eval_r2_a_token'
    const operatorToken = 'op_eval_r2_a_token'
    const rt = await startContainerRuntime({
      HOST: '127.0.0.1', PORT: '0', DATABASE_URL: databaseUrl, STORAGE_DIR: storageDir,
      AUTH_MODE: 'dev_header', BRIDGE_TOKEN: bridgeToken, OPERATOR_TOKEN: operatorToken, SSE_POLL_INTERVAL_MS: '60000',
    })
    cleanups.push(() => rt.close())

    const createProj = async (subject: string, title: string) => {
      const r = await fetch(`${rt.baseUrl}/api/projects`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Subject': subject }, body: JSON.stringify({ title }),
      })
      expect(r.status).toBe(201)
      return ((await r.json()) as { project: { id: string } }).project.id
    }
    const projA = await createProj('cust_a', 'Project A')
    const projB = await createProj('cust_b', 'Project B')

    const bridgeAuth = { Authorization: `Bearer ${bridgeToken}`, 'Content-Type': 'application/json' }
    const emitScoped = async (projectId: string, title: string) => {
      const r = await fetch(`${rt.baseUrl}/api/bridge/v1/signals`, {
        method: 'POST',
        headers: { ...bridgeAuth, 'X-Bridge-Project-Id': projectId },
        body: JSON.stringify({ topic: 'agent.custom', projectId, title, summary: title }),
      })
      expect(r.status).toBe(201)
      return ((await r.json()) as { signal: { id: string; threadId: string } }).signal
    }
    const sigA = await emitScoped(projA, 'Seed A')
    const sigB = await emitScoped(projB, 'Seed B')

    // 1. Omitted X-Bridge-Project-Id on POST /signals -> 403 bridge_project_scope_mismatch
    for (const body of [
      { topic: 'agent.custom', projectId: projB, title: 'Inject B', summary: 'No scope header' },
      { topic: 'agent.custom', title: 'Unscoped', summary: 'No scope header or projectId' },
    ]) {
      const r = await fetch(`${rt.baseUrl}/api/bridge/v1/signals`, { method: 'POST', headers: bridgeAuth, body: JSON.stringify(body) })
      expect(r.status).toBe(403)
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe('bridge_project_scope_mismatch')
    }

    // 2. Cross-project or unknown threadId -> 403; own threadId -> 201; Operator unaffected -> 201
    for (const badThreadId of [sigB.threadId, 'thr_nonexistent99']) {
      const r = await fetch(`${rt.baseUrl}/api/bridge/v1/signals`, {
        method: 'POST',
        headers: { ...bridgeAuth, 'X-Bridge-Project-Id': projA },
        body: JSON.stringify({ topic: 'agent.custom', projectId: projA, threadId: badThreadId, title: 'Cross-thread', summary: 'Blocked' }),
      })
      expect(r.status).toBe(403)
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe('bridge_project_scope_mismatch')
    }

    const ownThreadRes = await fetch(`${rt.baseUrl}/api/bridge/v1/signals`, {
      method: 'POST',
      headers: { ...bridgeAuth, 'X-Bridge-Project-Id': projA },
      body: JSON.stringify({ topic: 'agent.custom', projectId: projA, threadId: sigA.threadId, title: 'Own thread', summary: 'Allowed' }),
    })
    expect(ownThreadRes.status).toBe(201)

    const bridgeClient = new AgentBridgeClient({ baseUrl: rt.baseUrl, token: bridgeToken, agentId: 'eval-r2-worker' })
    const clientEmitted = await bridgeClient.emitSignal({
      topic: 'agent.custom',
      projectId: projA,
      title: 'AgentBridgeClient scoped emit',
      summary: 'Automatically sends X-Bridge-Project-Id header',
    })
    expect(clientEmitted.ok).toBe(true)
    expect(clientEmitted.signal.projectId).toBe(projA)

    const opRes = await fetch(`${rt.baseUrl}/api/bridge/v1/signals`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${operatorToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: 'agent.custom', projectId: projB, title: 'Op signal', summary: 'Operator ok' }),
    })
    expect(opRes.status).toBe(201)

    // 3. Bridge PUT .../readme on both route aliases rejects missing or mismatched X-Bridge-Project-Id -> 403
    for (const endpoint of [
      `${rt.baseUrl}/api/projects/${projB}/readme`,
      `${rt.baseUrl}/api/container/v1/projects/${projB}/readme`,
    ]) {
      for (const headers of [bridgeAuth, { ...bridgeAuth, 'X-Bridge-Project-Id': projA }]) {
        const denied = await fetch(endpoint, {
          method: 'PUT', headers, body: JSON.stringify({ markdown: '# Hijacked README', summary: 'cross-project overwrite' }),
        })
        expect(denied.status).toBe(403)
        expect(((await denied.json()) as { error: { code: string } }).error.code).toBe('bridge_project_scope_mismatch')
      }
    }

    const beforeReadme = (await (
      await fetch(`${rt.baseUrl}/api/projects/${projB}/readme`, { headers: { 'X-Subject': 'cust_b' } })
    ).json()) as { markdown: string }
    expect(beforeReadme.markdown).not.toContain('Hijacked README')

    const okReadme = await fetch(`${rt.baseUrl}/api/container/v1/projects/${projB}/readme`, {
      method: 'PUT',
      headers: { ...bridgeAuth, 'X-Bridge-Project-Id': projB },
      body: JSON.stringify({ markdown: '# Legitimate Scoped README', summary: 'scoped agent update' }),
    })
    expect(okReadme.status).toBe(200)
  })
})
