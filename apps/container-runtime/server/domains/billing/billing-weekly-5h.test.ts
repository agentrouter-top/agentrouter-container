// Comprehensive unit + PGlite integration tests for:
// 1. Standalone / hybrid-local `+7d` weekly_rolling `next_reset_at` creation & lazy reset on read + debit (incl. multi-week skip)
// 2. Document-Container optional `5h` first-spend rolling window (`T0 + 5h`): idle before first spend,
//    `window_5h_soft_spill` into `project_pack` -> wallet, Frontdesk reserve protection (`prompt_only_no_respawn`),
//    and automatic recovery after `T0 + 5h`
// 3. `platform_shared` & `hybrid` `5h` DTO hydration parity with Store Metered Apps (#902/#903)
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_ROLLING_WINDOW_SECONDS,
  WEEKLY_ROLLING_SECONDS,
  type BillingQuotaPool,
} from '@agentrouter-top/container-protocol'
import { startContainerRuntime } from '../../index.ts'
import {
  advanceLocalResetIfDue,
  computeInitialNextResetAt,
  normalizeStoreQuotaPool,
} from './billing-authority-helpers.ts'
import type { StoreBillingSnapshotResponse, StoreUsageDebitRequest } from './platform-store-client.ts'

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

const makeBaseEnv = (databaseUrl: string, storageDir: string, extra: Record<string, string> = {}) => ({
  HOST: '127.0.0.1',
  PORT: '0',
  DATABASE_URL: databaseUrl,
  STORAGE_DIR: storageDir,
  CONTAINER_RECIPE: 'bid-delivery-v1',
  AUTH_MODE: 'local_account',
  BRIDGE_TOKEN: 'brg_weekly_5h_test',
  ADMIN_TOKEN: 'adm_weekly_5h_test',
  SESSION_SECRET: 'sess_weekly_5h_secret_0001',
  BILLING_MODE: 'payg',
  STARTER_GRANT_CREDITS: '0',
  AUTO_GRANT_STARTER_CREDITS: 'false',
  ALLOW_DEV_SELF_TOPUP: 'true',
  ALLOW_DEV_SIMULATED_PAYMENT: 'true',
  USAGE_QUOTA_ENABLED: 'true',
  USAGE_QUOTA_INCLUDED_TOKENS: '0',
  USAGE_QUOTA_OVERAGE_MODE: 'metered_overage',
  USAGE_QUOTA_OVERAGE_UNIT_TOKENS: '10000',
  USAGE_QUOTA_OVERAGE_CREDITS_PER_UNIT: '100',
  USAGE_QUOTA_MIN_CREDITS_TO_CONTINUE: '100',
  FRONTDESK_RESERVE_CREDITS: '1000',
  ...extra,
})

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

async function createStubStore(poolsByAccount: Record<string, { walletPoints: number; pools: BillingQuotaPool[] }>) {
  const debitCalls: StoreUsageDebitRequest[] = []
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const send = (status: number, body: unknown) => {
      const buf = Buffer.from(JSON.stringify(body), 'utf8')
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(buf.byteLength) })
      res.end(buf)
    }
    const snapMatch = url.pathname.match(/^\/api\/agentrouter\/v1\/metered-apps\/([^/]+)\/accounts\/([^/]+)\/snapshot$/)
    if (req.method === 'GET' && snapMatch) {
      const account = decodeURIComponent(snapMatch[2]!)
      const st = poolsByAccount[account] ?? { walletPoints: 0, pools: [] }
      const dto: StoreBillingSnapshotResponse = {
        schemaVersion: '2.0',
        appId: decodeURIComponent(snapMatch[1]!),
        account,
        accountOpened: true,
        accountStatus: 'ok',
        currency: 'CNY',
        pointsPerYuan: 100,
        quotaUnitsPerPoint: 5000,
        wallet: { balancePoints: st.walletPoints, exactBalancePoints: st.walletPoints, quotaUnits: st.walletPoints * 5000 },
        pools: st.pools,
        activePlan: null,
        dailyAppBurn: { dayKey: '2026-12-27', timezone: 'Asia/Shanghai', chargedPoints: 0, universalPlanPoints: 0 },
        fetchedAt: new Date().toISOString(),
      }
      return send(200, dto)
    }
    if (req.method === 'POST' && url.pathname.endsWith('/usage/debit')) {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(typeof c === 'string' ? Buffer.from(c) : c)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as StoreUsageDebitRequest
      debitCalls.push(body)
      const st = poolsByAccount[body.account] ?? { walletPoints: 0, pools: [] }
      return send(200, {
        receiptId: `rcpt_${debitCalls.length}`,
        appId: 'bid-delivery-v1',
        idempotencyKey: body.idempotencyKey,
        account: body.account,
        projectId: body.projectId,
        lane: body.lane,
        deduplicated: false,
        status: 'settled',
        grossPoints: 300,
        localCoveredPoints: body.localCoveredPoints ?? 0,
        chargedPoints: Math.max(0, 300 - (body.localCoveredPoints ?? 0)),
        unsettledWorkerArrearsPoints: 0,
        softSpillTriggered: true,
        meterCharges: [],
        breakdown: [],
        snapshot: {
          schemaVersion: '2.0',
          appId: 'bid-delivery-v1',
          account: body.account,
          accountOpened: true,
          accountStatus: 'ok',
          currency: 'CNY',
          pointsPerYuan: 100,
          quotaUnitsPerPoint: 5000,
          wallet: { balancePoints: st.walletPoints, exactBalancePoints: st.walletPoints, quotaUnits: st.walletPoints * 5000 },
          pools: st.pools,
          activePlan: null,
          dailyAppBurn: { dayKey: '2026-12-27', timezone: 'Asia/Shanghai', chargedPoints: 0, universalPlanPoints: 0 },
          fetchedAt: new Date().toISOString(),
        },
        settledAt: new Date().toISOString(),
      })
    }
    return send(404, { error: 'NOT_FOUND' })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    debitCalls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('Weekly Rolling (+7d) Lazy Reset, 5h First-Spend Rolling Window (T0 + 5h) & Multi-Mode Hydration', () => {
  const cleanups: Array<() => Promise<void> | void> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!()
  })

  it('1. Pure computeInitialNextResetAt & advanceLocalResetIfDue handle +7d/+30d/never & exact multi-week O(1) skips', () => {
    const t0 = new Date('2026-12-01T10:00:00.000Z')
    expect(computeInitialNextResetAt('weekly_rolling', t0)?.toISOString()).toBe('2026-12-08T10:00:00.000Z')
    expect(computeInitialNextResetAt('monthly_cycle', t0)?.toISOString()).toBe('2026-12-31T10:00:00.000Z')
    expect(computeInitialNextResetAt('daily_soft_spill', t0)?.toISOString()).toBe('2026-12-02T10:00:00.000Z')
    expect(computeInitialNextResetAt('never', t0)).toBeNull()

    // Not due yet
    const notDue = advanceLocalResetIfDue(
      { reset_policy: 'weekly_rolling', pool_points_used: 900, worker_pool_used_points: 600, next_reset_at: '2026-12-08T10:00:00.000Z' },
      new Date('2026-12-08T09:59:59.000Z'),
    )
    expect(notDue.resetDue).toBe(false)
    expect(notDue.poolPointsUsed).toBe(900)
    expect(notDue.workerPoolUsedPoints).toBe(600)
    expect(notDue.nextResetAt).toBe('2026-12-08T10:00:00.000Z')

    // Exact boundary next_reset_at === now -> advances +7d and zeroes used
    const exactBoundary = advanceLocalResetIfDue(
      { reset_policy: 'weekly_rolling', pool_points_used: 900, worker_pool_used_points: 600, next_reset_at: '2026-12-08T10:00:00.000Z' },
      new Date('2026-12-08T10:00:00.000Z'),
    )
    expect(exactBoundary.resetDue).toBe(true)
    expect(exactBoundary.poolPointsUsed).toBe(0)
    expect(exactBoundary.workerPoolUsedPoints).toBe(0)
    expect(exactBoundary.nextResetAt).toBe('2026-12-15T10:00:00.000Z')

    // Multi-week skip: 2.5 weeks past next_reset_at -> advances exact 3 * 7d = +21d strictly > now!
    const multiWeek = advanceLocalResetIfDue(
      { reset_policy: 'weekly_rolling', pool_points_used: 2000, worker_pool_used_points: 1800, next_reset_at: '2026-12-08T10:00:00.000Z' },
      new Date('2026-12-25T22:00:00.000Z'),
    )
    expect(multiWeek.resetDue).toBe(true)
    expect(multiWeek.poolPointsUsed).toBe(0)
    expect(multiWeek.workerPoolUsedPoints).toBe(0)
    expect(multiWeek.nextResetAt).toBe('2026-12-29T10:00:00.000Z')
    expect(Date.parse(multiWeek.nextResetAt!) - Date.parse('2026-12-08T10:00:00.000Z')).toBe(3 * WEEKLY_ROLLING_SECONDS * 1000)

    // `never` policy never resets even if next_reset_at is somehow in the past
    const neverRes = advanceLocalResetIfDue(
      { reset_policy: 'never', pool_points_used: 500, worker_pool_used_points: 500, next_reset_at: '2020-01-01T00:00:00.000Z' },
      new Date('2026-12-27T10:00:00.000Z'),
    )
    expect(neverRes.resetDue).toBe(false)
    expect(neverRes.poolPointsUsed).toBe(500)
  })

  it(
    '2. Standalone PGlite: sets next_reset_at (+7d/+30d/NULL) on activation and runs lazy reset on read & debit (including multi-week skip)',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const dir = mkdtempSync(join(tmpdir(), 'ar-wk-lazy-'))
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

      const plans = [
        {
          id: 'weekly_pro',
          label: '周度循环专业版',
          priceCredits: 1000,
          monthlyTokens: 200_000,
          scope: 'app_scoped',
          planKind: 'weekly_rolling',
          resetPolicy: 'weekly_rolling',
          billingCycleDays: 30,
          poolPoints: 2000,
          summary: '每 7 天滚动刷新 2000 点',
        },
        {
          id: 'monthly_std',
          label: '月度标准版',
          priceCredits: 2000,
          monthlyTokens: 400_000,
          scope: 'app_scoped',
          planKind: 'monthly_pool',
          resetPolicy: 'monthly_cycle',
          billingCycleDays: 30,
          poolPoints: 4000,
          summary: '按月刷新',
        },
      ]
      const rt = await startContainerRuntime(
        makeBaseEnv(db.databaseUrl, dir, { MONTHLY_PLANS_JSON: JSON.stringify(plans) }),
      )
      cleanups.push(() => rt.close())

      // Trial grant with resetPolicy='never' sets next_reset_at = NULL
      const trialClaim = await rt.store.claimTrialGrant({ ownerSubject: 'usr_trial_null', poolPoints: 500 })
      expect(trialClaim.granted).toBe(true)
      const trialRow = (
        await rt.store.pool.query(`SELECT next_reset_at FROM billing_subscriptions WHERE id = $1`, [
          trialClaim.subscription!.id,
        ])
      ).rows[0]!
      expect(trialRow.next_reset_at).toBeNull()

      // Monthly plan sets next_reset_at ~ NOW() + 30d
      const uMon = await registerUser(rt.baseUrl, 'u_monthly_rst', 'Monthly User')
      const mRes = await fetch(`${rt.baseUrl}/api/container/v1/billing/subscriptions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: uMon.cookie },
        body: JSON.stringify({ planId: 'monthly_std', simulated: true }),
      })
      expect(mRes.status).toBe(201)
      const mSub = ((await mRes.json()) as { subscription: { id: string } }).subscription
      const mRow = (
        await rt.store.pool.query(`SELECT next_reset_at FROM billing_subscriptions WHERE id = $1`, [mSub.id])
      ).rows[0]!
      const mDeltaDays = (new Date(mRow.next_reset_at).getTime() - Date.now()) / 86_400_000
      expect(mDeltaDays).toBeGreaterThan(29.9)
      expect(mDeltaDays).toBeLessThan(30.1)

      // Weekly rolling plan sets next_reset_at ~ NOW() + 7d
      const uWk = await registerUser(rt.baseUrl, 'u_weekly_rst', 'Weekly User')
      const wkRes = await fetch(`${rt.baseUrl}/api/container/v1/billing/subscriptions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: uWk.cookie },
        body: JSON.stringify({ planId: 'weekly_pro', simulated: true }),
      })
      expect(wkRes.status).toBe(201)
      const wkSub = ((await wkRes.json()) as { subscription: { id: string } }).subscription
      const wkRow = (
        await rt.store.pool.query(`SELECT next_reset_at, reset_policy FROM billing_subscriptions WHERE id = $1`, [wkSub.id])
      ).rows[0]!
      expect(wkRow.reset_policy).toBe('weekly_rolling')
      const wkDeltaDays = (new Date(wkRow.next_reset_at).getTime() - Date.now()) / 86_400_000
      expect(wkDeltaDays).toBeGreaterThan(6.9)
      expect(wkDeltaDays).toBeLessThan(7.1)

      // Spend 1200 pts on weekly_pro
      const { project } = await rt.store.createProject(uWk.subject, { title: 'Weekly Proj', workflowMode: 'direct' })
      await rt.store.reportProjectUsage(project.id, 'w1', {
        idempotencyKey: 'wk_spend_1',
        lane: 'worker',
        inputTokens: 120_000,
        cacheReadTokens: 0,
        outputTokens: 0,
        turnCount: 1,
      })
      const snapBefore = await rt.store.getBillingSnapshot(uWk.subject)
      expect(snapBefore.pools[0]?.usedAmount).toBe(1200)
      expect(snapBefore.pools[0]?.remainingAmount).toBe(800)

      // Backdate next_reset_at by 18 days (2.5 weeks overdue -> must jump +21 days!)
      const pastReset = new Date(Date.now() - 18 * 86_400_000)
      await rt.store.pool.query(
        `UPDATE billing_subscriptions SET next_reset_at = $2::timestamptz WHERE id = $1`,
        [wkSub.id, pastReset.toISOString()],
      )

      // Read path: lazy reset immediately reflects usedAmount=0, remainingAmount=2000 & advanced nextResetAt > now!
      const snapRead = await rt.store.getBillingSnapshot(uWk.subject)
      expect(snapRead.pools[0]?.usedAmount).toBe(0)
      expect(snapRead.pools[0]?.remainingAmount).toBe(2000)
      expect(snapRead.pools[0]?.workerPoolUsedAmount).toBe(0)
      const expectedNextMs = pastReset.getTime() + 3 * WEEKLY_ROLLING_SECONDS * 1000
      expect(Math.abs(Date.parse(snapRead.pools[0]!.nextResetAt!) - expectedNextMs)).toBeLessThan(2000)

      // Debit path: spend 300 pts -> persists reset + 300 used + advanced next_reset_at atomically in PG!
      await rt.store.reportProjectUsage(project.id, 'w1', {
        idempotencyKey: 'wk_spend_2',
        lane: 'worker',
        inputTokens: 30_000,
        cacheReadTokens: 0,
        outputTokens: 0,
        turnCount: 1,
      })
      const dbAfter = (
        await rt.store.pool.query(
          `SELECT pool_points_used, worker_pool_used_points, next_reset_at FROM billing_subscriptions WHERE id = $1`,
          [wkSub.id],
        )
      ).rows[0]!
      expect(Number(dbAfter.pool_points_used)).toBe(300)
      expect(Number(dbAfter.worker_pool_used_points)).toBe(300)
      expect(Math.abs(new Date(dbAfter.next_reset_at).getTime() - expectedNextMs)).toBeLessThan(2000)
    },
  )

  it(
    '3. Standalone PGlite: 5h first-spend rolling window (idle before spend -> T0+5h -> soft-spill to project_pack/wallet -> Frontdesk reserve protection -> recovery after T0+5h)',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const dir = mkdtempSync(join(tmpdir(), 'ar-5h-win-'))
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

      const plans = [
        {
          id: 'weekly_5h_pro',
          label: '周度高频版',
          priceCredits: 1000,
          monthlyTokens: 500_000,
          scope: 'app_scoped',
          planKind: 'weekly_rolling',
          resetPolicy: 'weekly_rolling',
          billingCycleDays: 30,
          poolPoints: 5000,
          windowSeconds: DEFAULT_ROLLING_WINDOW_SECONDS,
          windowCapPoints: 500,
          summary: '每 7 天刷新 5000 点，5 小时高频窗上限 500 点',
        },
      ]
      const rt = await startContainerRuntime(
        makeBaseEnv(db.databaseUrl, dir, { MONTHLY_PLANS_JSON: JSON.stringify(plans) }),
      )
      cleanups.push(() => rt.close())

      const user = await registerUser(rt.baseUrl, 'u_5h_flow', '5h Flow User')
      const subRes = await fetch(`${rt.baseUrl}/api/container/v1/billing/subscriptions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: user.cookie },
        body: JSON.stringify({ planId: 'weekly_5h_pro', simulated: true }),
      })
      expect(subRes.status).toBe(201)
      const subId = ((await subRes.json()) as { subscription: { id: string } }).subscription.id

      // Before first spend: 5h clock MUST remain completely idle (window_started_at/window_reset_at NULL, used=0)
      const idleRow = (
        await rt.store.pool.query(
          `SELECT window_seconds, window_cap_points, window_used_points, window_started_at, window_reset_at FROM billing_subscriptions WHERE id = $1`,
          [subId],
        )
      ).rows[0]!
      expect(Number(idleRow.window_seconds)).toBe(18_000)
      expect(Number(idleRow.window_cap_points)).toBe(500)
      expect(Number(idleRow.window_used_points)).toBe(0)
      expect(idleRow.window_started_at).toBeNull()
      expect(idleRow.window_reset_at).toBeNull()

      const snapIdle = await rt.store.getBillingSnapshot(user.subject)
      expect(snapIdle.pools[0]).toMatchObject({
        windowSeconds: 18_000,
        windowCapPoints: 500,
        windowUsedPoints: 0,
        windowResetAt: null,
      })

      // First spend d = 200 -> starts T0 + 5h clock!
      const { project } = await rt.store.createProject(user.subject, { title: '5h Window Proj', workflowMode: 'direct' })
      await rt.store.reportProjectUsage(project.id, 'w1', {
        idempotencyKey: 'win_d1',
        lane: 'worker',
        inputTokens: 20_000,
        cacheReadTokens: 0,
        outputTokens: 0,
        turnCount: 1,
      })
      const after1 = (
        await rt.store.pool.query(
          `SELECT window_used_points, window_started_at, window_reset_at FROM billing_subscriptions WHERE id = $1`,
          [subId],
        )
      ).rows[0]!
      expect(Number(after1.window_used_points)).toBe(200)
      expect(after1.window_started_at).not.toBeNull()
      const t0Ms = new Date(after1.window_started_at).getTime()
      const resetMs = new Date(after1.window_reset_at).getTime()
      expect(resetMs - t0Ms).toBe(18_000 * 1000)

      // Second spend d = 100 inside active window -> accumulates to 300 WITHOUT shifting window_reset_at!
      await rt.store.reportProjectUsage(project.id, 'w1', {
        idempotencyKey: 'win_d2',
        lane: 'worker',
        inputTokens: 10_000,
        cacheReadTokens: 0,
        outputTokens: 0,
        turnCount: 1,
      })
      const after2 = (
        await rt.store.pool.query(
          `SELECT window_used_points, window_reset_at FROM billing_subscriptions WHERE id = $1`,
          [subId],
        )
      ).rows[0]!
      expect(Number(after2.window_used_points)).toBe(300)
      expect(new Date(after2.window_reset_at).getTime()).toBe(resetMs)

      // Add a project_pack (400 pts, expires later) + cash wallet (1200 pts = 1000 protected floor + 200 spendable)
      const acctId = snapIdle.billingAccountId
      await rt.store.pool.query(
        `INSERT INTO billing_subscriptions (
           id, billing_account_id, plan_id, plan_label, status, monthly_tokens_total, monthly_tokens_used, price_credits,
           scope, plan_kind, reset_policy, pool_unit, pool_points_total, pool_points_used,
           period_start, period_end, created_at, updated_at
         ) VALUES (
           'sub_pack_spill', $1, 'pack_400', '项目加量包', 'active', 1, 0, 400,
           'app_scoped', 'project_pack', 'never', 'points', 400, 0,
           NOW(), NOW() + INTERVAL '90 days', NOW(), NOW()
         )`,
        [acctId],
      )
      await rt.store.grantCredits({
        subject: user.subject,
        amountCredits: 1200,
        reason: 'wallet buffer + floor',
        idempotencyKey: 'grant_5h_wallet',
      })

      // #922 P2-6: Drain weekly_5h_pro to exact 500/500 5h cap while project_pack STILL has 400 pts remaining ->
      // GET /projects (enrichProjectRowsQuery in mappers.ts) MUST agree with lease ('available', NOT 'reserve_only')!
      await rt.store.reportProjectUsage(project.id, 'w1', {
        idempotencyKey: 'win_d3_cap_only',
        lane: 'worker',
        inputTokens: 20_000,
        cacheReadTokens: 0,
        outputTokens: 0,
        turnCount: 1,
      })
      const listWithPack = (await (
        await fetch(`${rt.baseUrl}/api/container/v1/projects`, { headers: { Cookie: user.cookie } })
      ).json()) as { projects: Array<{ id: string; usageSummary?: { laneQuota?: { workerQuotaState?: string } } }> }
      expect(listWithPack.projects.find((p) => p.id === project.id)?.usageSummary?.laneQuota?.workerQuotaState).toBe('available')

      // In-flight worker turn of 600 pts (NEVER killed!):
      // weekly_5h_pro is 500/500 capped (window_5h_soft_spill!) -> 400 spills into project_pack + 200 spills into wallet (stops at 1000 floor!)
      const spillRes = await rt.store.reportProjectUsage(project.id, 'w1', {
        idempotencyKey: 'win_d3_spill',
        lane: 'worker',
        inputTokens: 60_000,
        cacheReadTokens: 0,
        outputTokens: 0,
        turnCount: 1,
      })
      const weeklyAfterSpill = (
        await rt.store.pool.query(`SELECT pool_points_used, window_used_points FROM billing_subscriptions WHERE id = $1`, [subId])
      ).rows[0]!
      const packAfterSpill = (
        await rt.store.pool.query(`SELECT pool_points_used FROM billing_subscriptions WHERE id = 'sub_pack_spill'`)
      ).rows[0]!
      const walletAfterSpill = (
        await rt.store.pool.query(`SELECT balance_credits FROM credit_accounts WHERE subject = $1`, [user.subject])
      ).rows[0]!
      expect(Number(weeklyAfterSpill.pool_points_used)).toBe(500)
      expect(Number(weeklyAfterSpill.window_used_points)).toBe(500)
      expect(Number(packAfterSpill.pool_points_used)).toBe(400)
      expect(Number(walletAfterSpill.balance_credits)).toBe(1000) // Exact protected Frontdesk floor preserved!
      expect(spillRes.usageSummary.laneQuota?.workerQuotaState).toBe('reserve_only')
      expect(spillRes.usageSummary.laneQuota?.windowResetAt).toBe(new Date(resetMs).toISOString())

      // Now 5h cap is hit, project_pack is 0, wallet is at exact protected floor (1000):
      // New worker dispatch MUST be gated to reserve_only with window_5h_cap_reached + recovery timestamp!
      const gatedLease = await rt.store.acquireWorkerDispatchLease(project.id, {
        dispatchId: 'disp_5h_capped',
        lane: 'worker',
      })
      expect(gatedLease.admitted).toBe(false)
      expect(gatedLease.workerQuotaState).toBe('reserve_only')
      expect(gatedLease.reason).toBe('window_5h_cap_reached')
      expect(gatedLease.decision?.windowResetAt).toBe(new Date(resetMs).toISOString())
      expect(gatedLease.recommendedCustomerMessage).toContain('5 小时高频窗')
      expect(gatedLease.recommendedCustomerMessage).toContain('北京时间')
      expect(gatedLease.recommendedCustomerMessage).toContain('主顾问问答')

      // #922 P1-5: Fixed UTC timestamp + custom 3h windowSeconds -> exact Asia/Shanghai (UTC+8) 15:00 & "3 小时高频窗"!
      await rt.store.pool.query(
        `UPDATE billing_subscriptions SET window_seconds = 10800, window_reset_at = '2099-06-15T07:00:00.000Z'::timestamptz WHERE id = $1`,
        [subId],
      )
      const cstLease = await rt.store.acquireWorkerDispatchLease(project.id, {
        dispatchId: 'disp_3h_cst',
        lane: 'worker',
      })
      expect(cstLease.admitted).toBe(false)
      expect(cstLease.recommendedCustomerMessage).toContain('3 小时高频窗')
      expect(cstLease.recommendedCustomerMessage).toContain('预计北京时间 15:00 自动恢复')

      // Frontdesk Q&A stays 100% ONLINE on prompt_only_no_respawn!
      const fdMsg = await fetch(`${rt.baseUrl}/api/container/v1/projects/${project.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: user.cookie },
        body: JSON.stringify({ body: '请帮我复核已有目录结构' }),
      })
      expect(fdMsg.status).toBe(201)
      const meJson = (await (
        await fetch(`${rt.baseUrl}/api/container/v1/me`, { headers: { Cookie: user.cookie } })
      ).json()) as { runtimeEntitlements: { reserveEffortApplyStrategy: string } }
      expect(meJson.runtimeEntitlements.reserveEffortApplyStrategy).toBe('prompt_only_no_respawn')

      // Fast-forward past T0 + 5h (restoring 18000s window) -> full recovery!
      await rt.store.pool.query(
        `UPDATE billing_subscriptions SET window_seconds = 18000, window_reset_at = NOW() - INTERVAL '1 minute' WHERE id = $1`,
        [subId],
      )
      const snapRecovered = await rt.store.getBillingSnapshot(user.subject)
      expect(snapRecovered.pools[0]?.windowUsedPoints).toBe(0)
      expect(snapRecovered.pools[0]?.windowResetAt).toBeNull()

      const recoveredLease = await rt.store.acquireWorkerDispatchLease(project.id, {
        dispatchId: 'disp_5h_recovered',
        lane: 'worker',
      })
      expect(recoveredLease.admitted).toBe(true)
      expect(recoveredLease.workerQuotaState).toBe('available')
      expect(recoveredLease.reason).toBe('allowed_quota_pool')
      await rt.store.releaseWorkerDispatchLease(project.id, 'disp_5h_recovered')

      // Next spend starts a brand-new T1 + 5h window with window_used_points = 100
      await rt.store.reportProjectUsage(project.id, 'w1', {
        idempotencyKey: 'win_d4_fresh',
        lane: 'worker',
        inputTokens: 10_000,
        cacheReadTokens: 0,
        outputTokens: 0,
        turnCount: 1,
      })
      const freshRow = (
        await rt.store.pool.query(`SELECT window_used_points, window_reset_at FROM billing_subscriptions WHERE id = $1`, [subId])
      ).rows[0]!
      expect(Number(freshRow.window_used_points)).toBe(100)
      expect(new Date(freshRow.window_reset_at).getTime()).toBeGreaterThan(Date.now() + 17_900 * 1000)
    },
  )

  it(
    '4. platform_shared & hybrid modes hydrate Store 5h DTO byte-for-byte, clear expired cached windows, and overflow capped local pools to Store',
    { timeout: 30_000 },
    async () => {
      const futureResetIso = new Date(Date.now() + 3 * 3600 * 1000).toISOString()
      const pastResetIso = new Date(Date.now() - 60_000).toISOString()

      // Expired Store DTO clears windowUsedPoints=0 & windowResetAt=null immediately
      const normalizedExpired = normalizeStoreQuotaPool({
        poolId: 'app_sub:1',
        sourceAuthority: 'platform_store',
        scope: 'app_scoped',
        planKind: 'weekly_rolling',
        planId: 'wk_1',
        planLabel: '周度版',
        priority: 200,
        unit: 'points',
        totalAmount: 5000,
        usedAmount: 1000,
        remainingAmount: 4000,
        resetPolicy: 'weekly_rolling',
        nextResetAt: new Date(Date.now() + 5 * 86_400_000).toISOString(),
        expiresAt: new Date(Date.now() + 20 * 86_400_000).toISOString(),
        appBurnMultiplier: 1,
        dailyAppCapPoints: null,
        dailyAppUsedPoints: 0,
        windowSeconds: 18_000,
        windowCapPoints: 500,
        windowUsedPoints: 500,
        windowResetAt: pastResetIso,
        softSpillOnLimit: true,
        workerPoolCapAmount: null,
        workerPoolUsedAmount: 0,
        workerFrozenReason: null,
      })
      expect(normalizedExpired.windowCapPoints).toBe(500)
      expect(normalizedExpired.windowUsedPoints).toBe(0)
      expect(normalizedExpired.windowResetAt).toBeNull()

      const storeState: Record<string, { walletPoints: number; pools: BillingQuotaPool[] }> = {
        acc_usr_ps_5h: {
          walletPoints: 1000, // exact protected floor -> no wallet spillover above floor!
          pools: [
            {
              poolId: 'app_sub:ps_5h',
              sourceAuthority: 'platform_store',
              scope: 'app_scoped',
              planKind: 'weekly_rolling',
              planId: 'wk_pro',
              planLabel: '平台周度高频版',
              priority: 200,
              unit: 'points',
              totalAmount: 5000,
              usedAmount: 500,
              remainingAmount: 4500,
              resetPolicy: 'weekly_rolling',
              nextResetAt: new Date(Date.now() + 6 * 86_400_000).toISOString(),
              expiresAt: new Date(Date.now() + 25 * 86_400_000).toISOString(),
              appBurnMultiplier: 1,
              dailyAppCapPoints: null,
              dailyAppUsedPoints: 0,
              windowSeconds: 18_000,
              windowCapPoints: 500,
              windowUsedPoints: 500,
              windowResetAt: futureResetIso,
              softSpillOnLimit: true,
              workerPoolCapAmount: null,
              workerPoolUsedAmount: 0,
              workerFrozenReason: null,
            },
          ],
        },
        acc_usr_hyb_5h: {
          walletPoints: 3000,
          pools: [],
        },
        // #922 P1-2: Two pools (index 0 & index 1) BOTH carrying expired windowResetAt in Store DTO
        acc_usr_ps_exp: {
          walletPoints: 0,
          pools: [
            {
              poolId: 'app_sub:exp_0', sourceAuthority: 'platform_store', scope: 'app_scoped', planKind: 'weekly_rolling',
              planId: 'wk_0', planLabel: '过期窗0', priority: 200, unit: 'points', totalAmount: 2000, usedAmount: 500, remainingAmount: 1500,
              resetPolicy: 'weekly_rolling', nextResetAt: new Date(Date.now() + 5 * 86_400_000).toISOString(), expiresAt: new Date(Date.now() + 20 * 86_400_000).toISOString(),
              appBurnMultiplier: 1, dailyAppCapPoints: null, dailyAppUsedPoints: 0, windowSeconds: 18_000, windowCapPoints: 500, windowUsedPoints: 500, windowResetAt: pastResetIso,
              softSpillOnLimit: true, workerPoolCapAmount: null, workerPoolUsedAmount: 0, workerFrozenReason: null,
            },
            {
              poolId: 'app_sub:exp_1', sourceAuthority: 'platform_store', scope: 'app_scoped', planKind: 'weekly_rolling',
              planId: 'wk_1', planLabel: '过期窗1', priority: 200, unit: 'points', totalAmount: 2000, usedAmount: 500, remainingAmount: 1500,
              resetPolicy: 'weekly_rolling', nextResetAt: new Date(Date.now() + 5 * 86_400_000).toISOString(), expiresAt: new Date(Date.now() + 25 * 86_400_000).toISOString(),
              appBurnMultiplier: 1, dailyAppCapPoints: null, dailyAppUsedPoints: 0, windowSeconds: 18_000, windowCapPoints: 500, windowUsedPoints: 500, windowResetAt: pastResetIso,
              softSpillOnLimit: true, workerPoolCapAmount: null, workerPoolUsedAmount: 0, workerFrozenReason: null,
            },
          ],
        },
      }
      const stub = await createStubStore(storeState)
      cleanups.push(() => stub.close())

      // A. platform_shared hydrates 5h DTO byte-for-byte & gates worker to reserve_only with windowResetAt
      const dbPs = await createTestDatabase()
      cleanups.push(() => dbPs.close())
      const dirPs = mkdtempSync(join(tmpdir(), 'ar-ps-5h-'))
      cleanups.push(() => rmSync(dirPs, { recursive: true, force: true }))
      const rtPs = await startContainerRuntime(
        makeBaseEnv(dbPs.databaseUrl, dirPs, {
          BILLING_AUTHORITY_MODE: 'platform_shared',
          STORE_BILLING_BASE_URL: stub.baseUrl,
          STORE_BILLING_APP_ID: 'bid-delivery-v1',
          STORE_BILLING_APP_SECRET: 'sec_ps_5h',
        }),
      )
      cleanups.push(() => rtPs.close())

      const snapPs = await rtPs.store.getBillingSnapshot('usr_ps_5h')
      expect(snapPs.pools[0]).toMatchObject({
        poolId: 'app_sub:ps_5h',
        windowSeconds: 18_000,
        windowCapPoints: 500,
        windowUsedPoints: 500,
        windowResetAt: futureResetIso,
      })

      const { project: projPs } = await rtPs.store.createProject('usr_ps_5h', { title: 'PS 5h Proj', workflowMode: 'direct' })
      const leasePs = await rtPs.store.acquireWorkerDispatchLease(projPs.id, { dispatchId: 'ps_d1', lane: 'worker' })
      expect(leasePs.admitted).toBe(false)
      expect(leasePs.workerQuotaState).toBe('reserve_only')
      expect(leasePs.reason).toBe('window_5h_cap_reached')
      expect(leasePs.decision?.windowResetAt).toBe(futureResetIso)

      // #922 P1-2: Expired cached Store windowResetAt resets cleanly at BOTH index 0 AND index 1 (getBillingSnapshot + getCachedSnapshotForTx)!
      const snapExp = await rtPs.store.getBillingSnapshot('usr_ps_exp')
      expect(snapExp.pools).toHaveLength(2)
      expect(snapExp.pools[0]).toMatchObject({ poolId: 'app_sub:exp_0', windowUsedPoints: 0, windowResetAt: null })
      expect(snapExp.pools[1]).toMatchObject({ poolId: 'app_sub:exp_1', windowUsedPoints: 0, windowResetAt: null })
      const expAcct = await rtPs.store.ensurePersonalBillingAccount('usr_ps_exp', 'Exp User')
      const cachedExp = rtPs.store.billingAuthority.getCachedSnapshotForTx('usr_ps_exp', expAcct)
      expect(cachedExp?.snapshot.pools[0]).toMatchObject({ poolId: 'app_sub:exp_0', windowUsedPoints: 0, windowResetAt: null })
      expect(cachedExp?.snapshot.pools[1]).toMatchObject({ poolId: 'app_sub:exp_1', windowUsedPoints: 0, windowResetAt: null })

      // B. hybrid mode: local weekly_rolling pool at 5h cap (300/300) overflows cleanly to Store outbox!
      const dbHyb = await createTestDatabase()
      cleanups.push(() => dbHyb.close())
      const dirHyb = mkdtempSync(join(tmpdir(), 'ar-hyb-5h-'))
      cleanups.push(() => rmSync(dirHyb, { recursive: true, force: true }))
      const rtHyb = await startContainerRuntime(
        makeBaseEnv(dbHyb.databaseUrl, dirHyb, {
          BILLING_AUTHORITY_MODE: 'hybrid',
          STORE_BILLING_BASE_URL: stub.baseUrl,
          STORE_BILLING_APP_ID: 'bid-delivery-v1',
          STORE_BILLING_APP_SECRET: 'sec_hyb_5h',
        }),
      )
      cleanups.push(() => rtHyb.close())

      const hybAcct = await rtHyb.store.ensurePersonalBillingAccount('usr_hyb_5h', 'Hyb 5h User')
      await rtHyb.store.pool.query(
        `UPDATE billing_accounts SET store_account_id = 'acc_usr_hyb_5h', auto_platform_overflow = TRUE WHERE id = $1`,
        [hybAcct.id],
      )
      const { project: projHyb } = await rtHyb.store.createProject('usr_hyb_5h', { title: 'Hyb 5h Proj', workflowMode: 'direct' })
      const hybAcctId = hybAcct.id
      await rtHyb.store.pool.query(
        `INSERT INTO billing_subscriptions (
           id, billing_account_id, plan_id, plan_label, status, monthly_tokens_total, monthly_tokens_used, price_credits,
           scope, plan_kind, reset_policy, pool_unit, pool_points_total, pool_points_used,
           next_reset_at, window_seconds, window_cap_points, window_used_points, window_started_at, window_reset_at,
           period_start, period_end, created_at, updated_at
         ) VALUES (
           'sub_hyb_5h_local', $1, 'wk_local', '本地周度版', 'active', 1, 0, 1000,
           'app_scoped', 'weekly_rolling', 'weekly_rolling', 'points', 5000, 200,
           NOW() + INTERVAL '5 days', 18000, 300, 200, NOW() - INTERVAL '1 hour', $2::timestamptz,
           NOW(), NOW() + INTERVAL '25 days', NOW(), NOW()
         )`,
        [hybAcctId, futureResetIso],
      )

      // Turn of 300 pts: local pool covers remaining 100 pts of 5h window (hits 300/300 cap) -> remaining 200 pts overflows to Store!
      await rtHyb.store.reportProjectUsage(projHyb.id, 'w1', {
        idempotencyKey: 'hyb_5h_spill_1',
        lane: 'worker',
        inputTokens: 30_000,
        cacheReadTokens: 0,
        outputTokens: 0,
        turnCount: 1,
      })
      const localAfter = (
        await rtHyb.store.pool.query(`SELECT pool_points_used, window_used_points FROM billing_subscriptions WHERE id = 'sub_hyb_5h_local'`)
      ).rows[0]!
      expect(Number(localAfter.pool_points_used)).toBe(300)
      expect(Number(localAfter.window_used_points)).toBe(300)
      expect(stub.debitCalls.length).toBe(1)
      expect(stub.debitCalls[0]?.localCoveredPoints).toBe(100)
    },
  )
})
