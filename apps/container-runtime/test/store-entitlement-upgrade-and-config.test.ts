import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { Pool } from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { loadBillingAndStoreConfig, validateStoreEntitlementWebhookEnv } from '../server/config/env-billing-store.ts'
import { loadRuntimeConfig } from '../server/config.ts'
import { bootstrapSchema } from '../server/db.ts'
import { ensureUnifiedPlanSchema } from '../server/domains/billing/unified-plan-schemas.ts'
import {
  applyStoreEntitlementGrant,
  STORE_ENTITLEMENT_EVENT_TYPE,
  STORE_ENTITLEMENT_SCHEMA_VERSION,
  StoreEntitlementGrantPayloadSchema,
  type StoreEntitlementGrantPayload,
} from '../server/domains/billing/store-entitlement-receiver.ts'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn()
  }
})

async function createIsolatedBillingPool(): Promise<Pool> {
  const db = new PGlite()
  await db.waitReady
  const server = new PGLiteSocketServer({ db, port: 0, host: '127.0.0.1' })
  await server.start()
  const connStr = server.getServerConn()
  const pool = new Pool({ connectionString: `postgresql://postgres:postgres@${connStr}/postgres` })
  await bootstrapSchema(pool)
  await ensureUnifiedPlanSchema(pool)

  cleanups.push(async () => {
    await pool.end()
    await server.stop()
    await db.close()
  })
  return pool
}

function makeGrantPayload(
  overrides: Partial<StoreEntitlementGrantPayload> = {},
): StoreEntitlementGrantPayload {
  return StoreEntitlementGrantPayloadSchema.parse({
    schemaVersion: STORE_ENTITLEMENT_SCHEMA_VERSION,
    eventType: STORE_ENTITLEMENT_EVENT_TYPE,
    grantKind: 'subscription_grant',
    orderId: 'ord_001',
    subscriptionSeq: 1,
    idempotencyKey: 'idem_001',
    appId: 'xuzhang',
    account: 'acc_upgrade_user_1',
    offerId: 'xuzhang_starter_28d',
    revision: 'rev_1',
    title: '序章标准版',
    planKind: 'monthly_pool',
    resetPolicy: 'weekly_rolling',
    poolPointsTotal: 100,
    workerPoolCapPoints: 60,
    windowSeconds: 18_000,
    windowCapPoints: 30,
    cycleDays: 28,
    periodStart: '2026-12-01T00:00:00.000Z',
    periodEnd: '2026-12-29T00:00:00.000Z',
    previousPeriodEnd: null,
    nextResetAt: '2026-12-08T00:00:00.000Z',
    entitlements: { maxConcurrentSpecialists: 1 },
    laneQuotaPolicy: null,
    issuedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  })
}

describe('P0 Store Entitlement Mid-Cycle Tier Upgrade & P2 Webhook Secret Validation', () => {
  it('upgrades plan_id, pool_points_total, window_cap_points, and monthly_tokens_total atomically on cross-tier subscription_extend while preserving coexisting packs & same-tier renewals', async () => {
    const pool = await createIsolatedBillingPool()
    const now = new Date('2026-12-10T12:00:00.000Z')

    // 1. Seed initial Starter subscription + coexisting 90d top-up pack
    const starterGrant = await applyStoreEntitlementGrant({
      pool,
      source: 'webhook',
      now: new Date('2026-12-01T00:00:00.000Z'),
      payload: makeGrantPayload(),
    })
    const packGrant = await applyStoreEntitlementGrant({
      pool,
      source: 'webhook',
      now: new Date('2026-12-02T00:00:00.000Z'),
      payload: makeGrantPayload({
        grantKind: 'topup_pack',
        orderId: 'ord_pack_1',
        idempotencyKey: 'idem_pack_1',
        offerId: 'xuzhang_topup_90d_5k',
        title: '90天加油包',
        planKind: 'project_pack',
        resetPolicy: 'never',
        poolPointsTotal: 5000,
        workerPoolCapPoints: null,
        windowSeconds: null,
        windowCapPoints: null,
        cycleDays: 90,
        periodStart: '2026-12-02T00:00:00.000Z',
        periodEnd: '2027-03-02T00:00:00.000Z',
        nextResetAt: null,
      }),
    })

    // Simulate Starter exhausted + worker frozen mid-cycle
    await pool.query(
      `UPDATE billing_subscriptions
       SET pool_points_used = 100,
           worker_pool_used_points = 60,
           worker_frozen_reason = 'quota_exhausted',
           window_used_points = 30,
           window_started_at = '2026-12-10T10:00:00.000Z',
           monthly_tokens_used = 10000
       WHERE id = $1`,
      [starterGrant.subscriptionId],
    )

    // 2. Mid-cycle cross-tier upgrade via `subscription_extend` (Starter -> Pro)
    const upgradePayload = makeGrantPayload({
      grantKind: 'subscription_extend',
      orderId: 'ord_upgrade_pro',
      idempotencyKey: 'idem_upgrade_pro',
      offerId: 'xuzhang_pro_28d',
      revision: 'rev_2',
      title: '序章专业版',
      poolPointsTotal: 500,
      workerPoolCapPoints: 300,
      windowSeconds: 18_000,
      windowCapPoints: 125,
      cycleDays: 28,
      periodStart: '2026-12-10T12:00:00.000Z',
      periodEnd: '2027-01-07T12:00:00.000Z',
      previousPeriodEnd: '2026-12-29T00:00:00.000Z',
      nextResetAt: '2026-12-17T12:00:00.000Z',
      entitlements: { maxConcurrentSpecialists: 3 },
      issuedAt: '2026-12-10T12:00:00.000Z',
    })
    const upgraded = await applyStoreEntitlementGrant({
      pool,
      source: 'webhook',
      now,
      payload: upgradePayload,
    })
    expect(upgraded.idempotentReplay).toBe(false)
    expect(upgraded.subscriptionId).toBe(starterGrant.subscriptionId)
    expect(upgraded.poolPointsTotal).toBe(500)

    const { rows: afterUpgradeRows } = await pool.query(
      `SELECT * FROM billing_subscriptions WHERE id = $1`,
      [starterGrant.subscriptionId],
    )
    const afterUpgrade = afterUpgradeRows[0]!
    expect(afterUpgrade.plan_id).toBe('xuzhang_pro_28d')
    expect(afterUpgrade.plan_label).toBe('序章专业版')
    expect(Number(afterUpgrade.pool_points_total)).toBe(500)
    expect(Number(afterUpgrade.pool_points_used)).toBe(0)
    expect(Number(afterUpgrade.worker_pool_cap_points)).toBe(300)
    expect(Number(afterUpgrade.worker_pool_used_points)).toBe(0)
    expect(afterUpgrade.worker_frozen_reason).toBeNull()
    expect(Number(afterUpgrade.window_cap_points)).toBe(125)
    expect(Number(afterUpgrade.window_used_points)).toBe(0)
    expect(afterUpgrade.window_started_at).toBeNull()
    expect(Number(afterUpgrade.monthly_tokens_total)).toBe(50_000)
    expect(Number(afterUpgrade.monthly_tokens_used)).toBe(0)
    expect(new Date(afterUpgrade.period_end).toISOString()).toBe('2027-01-07T12:00:00.000Z')
    expect(afterUpgrade.plan_snapshot.planId).toBe('xuzhang_pro_28d')
    expect(afterUpgrade.plan_snapshot.poolPoints).toBe(500)

    // Coexisting 90d pack remains active & untouched
    const { rows: packRows } = await pool.query(
      `SELECT status, pool_points_total FROM billing_subscriptions WHERE id = $1`,
      [packGrant.subscriptionId],
    )
    expect(packRows[0]).toMatchObject({ status: 'active', pool_points_total: '5000' })

    // Replay of cross-tier upgrade is strictly idempotent
    const replay = await applyStoreEntitlementGrant({
      pool,
      source: 'webhook',
      now,
      payload: upgradePayload,
    })
    expect(replay.idempotentReplay).toBe(true)

    // 3. Same-tier renewal (`xuzhang_pro_28d` -> `xuzhang_pro_28d`) extends in-place preserving usage
    await pool.query(
      `UPDATE billing_subscriptions SET pool_points_used = 120, window_used_points = 40 WHERE id = $1`,
      [starterGrant.subscriptionId],
    )
    await applyStoreEntitlementGrant({
      pool,
      source: 'webhook',
      now: new Date('2026-12-20T00:00:00.000Z'),
      payload: makeGrantPayload({
        grantKind: 'subscription_extend',
        orderId: 'ord_renew_pro',
        idempotencyKey: 'idem_renew_pro',
        offerId: 'xuzhang_pro_28d',
        title: '序章专业版',
        poolPointsTotal: 500,
        windowCapPoints: 125,
        cycleDays: 28,
        periodStart: '2027-01-07T12:00:00.000Z',
        periodEnd: '2027-02-04T12:00:00.000Z',
        previousPeriodEnd: '2027-01-07T12:00:00.000Z',
      }),
    })
    const { rows: afterRenewRows } = await pool.query(
      `SELECT pool_points_used, window_used_points, period_end FROM billing_subscriptions WHERE id = $1`,
      [starterGrant.subscriptionId],
    )
    expect(Number(afterRenewRows[0]!.pool_points_used)).toBe(120)
    expect(Number(afterRenewRows[0]!.window_used_points)).toBe(40)
    expect(new Date(afterRenewRows[0]!.period_end).toISOString()).toBe('2027-02-04T12:00:00.000Z')

    // 4. Cross-tier transition with higher unused headroom NEVER shrinks remaining paid pool/window/period
    await pool.query(
      `UPDATE billing_subscriptions SET pool_points_used = 50, window_used_points = 10 WHERE id = $1`,
      [starterGrant.subscriptionId],
    )
    await applyStoreEntitlementGrant({
      pool,
      source: 'webhook',
      now: new Date('2026-12-21T00:00:00.000Z'),
      payload: makeGrantPayload({
        grantKind: 'subscription_extend',
        orderId: 'ord_lower_tier',
        idempotencyKey: 'idem_lower_tier',
        offerId: 'xuzhang_starter_28d',
        title: '序章标准版',
        poolPointsTotal: 100,
        windowCapPoints: 30,
        cycleDays: 28,
        periodStart: '2026-12-21T00:00:00.000Z',
        periodEnd: '2027-01-18T00:00:00.000Z',
      }),
    })
    const { rows: afterFloorRows } = await pool.query(
      `SELECT plan_id, pool_points_total, window_cap_points, period_end FROM billing_subscriptions WHERE id = $1`,
      [starterGrant.subscriptionId],
    )
    expect(afterFloorRows[0]!.plan_id).toBe('xuzhang_starter_28d')
    expect(Number(afterFloorRows[0]!.pool_points_total)).toBe(450)
    expect(Number(afterFloorRows[0]!.window_cap_points)).toBe(115)
    expect(new Date(afterFloorRows[0]!.period_end).toISOString()).toBe('2027-02-04T12:00:00.000Z')
  }, 30_000)

  it('validates STORE_ENTITLEMENT_WEBHOOK_SECRET and skew in env-billing-store without reusing STORE_BILLING_WEBHOOK_SECRET', () => {
    const warnings: string[] = []
    const missing = validateStoreEntitlementWebhookEnv(
      { STORE_BILLING_WEBHOOK_SECRET: 'billing_secret_do_not_reuse_123456' },
      'platform_shared',
      (msg) => warnings.push(msg),
    )
    expect(missing.entitlementWebhookSecret).toBeNull()
    expect(missing.entitlementWebhookMaxSkewSeconds).toBe(300)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatch(/STORE_ENTITLEMENT_WEBHOOK_SECRET is unset/)
    expect(warnings[0]).not.toContain('billing_secret_do_not_reuse_123456')

    const shortWarnings: string[] = []
    const shortRes = validateStoreEntitlementWebhookEnv(
      { STORE_ENTITLEMENT_WEBHOOK_SECRET: 'tiny_secret' },
      'hybrid',
      (msg) => shortWarnings.push(msg),
    )
    expect(shortRes.entitlementWebhookSecret).toBe('tiny_secret')
    expect(shortWarnings).toHaveLength(1)
    expect(shortWarnings[0]).toMatch(/shorter than 16/)
    expect(shortWarnings[0]).not.toContain('tiny_secret')

    const standaloneWarnings: string[] = []
    const standaloneRes = validateStoreEntitlementWebhookEnv(
      {},
      'standalone',
      (msg) => standaloneWarnings.push(msg),
    )
    expect(standaloneRes.warnings).toHaveLength(0)
    expect(standaloneWarnings).toHaveLength(0)

    expect(() =>
      validateStoreEntitlementWebhookEnv(
        { STORE_ENTITLEMENT_WEBHOOK_MAX_SKEW_SECONDS: '5' },
        'platform_shared',
        () => {},
      ),
    ).toThrow(/Invalid STORE_ENTITLEMENT_WEBHOOK_MAX_SKEW_SECONDS/)

    expect(() =>
      validateStoreEntitlementWebhookEnv(
        { STORE_ENTITLEMENT_WEBHOOK_MAX_SKEW_SECONDS: 'not-a-num' },
        'platform_shared',
        () => {},
      ),
    ).toThrow(/Invalid STORE_ENTITLEMENT_WEBHOOK_MAX_SKEW_SECONDS/)

    const validCfg = loadBillingAndStoreConfig(
      {
        BILLING_AUTHORITY_MODE: 'hybrid',
        STORE_ENTITLEMENT_WEBHOOK_SECRET: 'whsec_prod_entitlement_secret_32bytes_ok',
        STORE_ENTITLEMENT_WEBHOOK_MAX_SKEW_SECONDS: '180',
      },
      {
        container: loadRuntimeConfig({ DATABASE_URL: 'postgresql://postgres:postgres@127.0.0.1:5432/postgres', BRIDGE_TOKEN: 'test_bridge_tok_0123456789', CONTAINER_RECIPE: 'generic' }).container,
        containerAppId: 'xuzhang',
        sessionSecret: 'test-session-secret-0123456789abcdef',
      },
    )
    expect(validCfg.storeBilling.entitlementWebhookSecret).toBe(
      'whsec_prod_entitlement_secret_32bytes_ok',
    )
    expect(validCfg.storeBilling.entitlementWebhookMaxSkewSeconds).toBe(180)
  })
})
