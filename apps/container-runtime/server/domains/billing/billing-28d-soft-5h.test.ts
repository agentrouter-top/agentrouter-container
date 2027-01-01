// End-to-end unit + PGlite integration tests for:
// 1. 28-day weekly-pool plan cycle (exact 4 x 7d windows: days 0, 7, 14, 21, expiring day 28 — NEVER a 5th reset!)
//    plus 90-day top-up pack coexistence without cancelling the active weekly plan
// 2. Soft 5h pace advisory (rolling 5h weighted points burn vs weekly pool threshold):
//    - Triggers concise non-intrusive passive_index AgentPulse hint WITHOUT hard-blocking tool calls or worker dispatches
//    - Deduplicates cleanly inside cooldown window
//    - Toggles off cleanly via AR_SOFT_5H_PACE_ENABLED=false
// 3. Explicit negative assertion: Agent-facing pulse & advisory payloads contain ZERO cache-miss/drop/hit/read fields
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import {
  WEEKLY_PLAN_CYCLE_DAYS,
  WEEKLY_ROLLING_SECONDS,
  computePlanResetSchedule,
} from '@agentrouter-top/container-protocol'
import { startContainerRuntime } from '../../index.ts'
import { filterFactsByAllowlist } from '../pulse/pulse-packs.ts'
import { scrubPulseFacts } from '../pulse/pulse-repo.ts'
import {
  advanceLocalResetIfDue,
  computeInitialNextResetAt,
} from './plan-catalog-repo.ts'
import { buildSoft5hPacePulseFacts, loadSoft5hPaceConfig } from './soft-5h-pace.ts'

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
  BRIDGE_TOKEN: 'brg_28d_soft5h_test',
  ADMIN_TOKEN: 'adm_28d_soft5h_test',
  SESSION_SECRET: 'sess_28d_soft5h_secret_0001',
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
  AGENT_PULSE_CALENDAR_FEED_JSON: '[]',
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

const DAY_MS = 86_400_000

describe('28-Day Weekly-Pool Cycle (4 x 7d, Never 5th Reset) + Soft 5h Pace Advisory', () => {
  const cleanups: Array<() => Promise<void> | void> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!()
  })

  it('1. 28-day weekly-pool plan executes exact 4 weekly cycles (days 0, 7, 14, 21), expires day 28, and NEVER triggers a 5th reset', () => {
    const t0 = new Date('2026-12-01T00:00:00.000Z')
    const day = (n: number) => new Date(t0.getTime() + n * DAY_MS)
    const periodEnd = day(WEEKLY_PLAN_CYCLE_DAYS) // Day 28: 2026-12-29T00:00:00.000Z

    const sched = computePlanResetSchedule({
      periodStart: t0,
      cycleDays: 28,
      resetPolicy: 'weekly_rolling',
    })
    expect(sched.windowCount).toBe(4)
    expect(sched.resetTimestamps).toEqual([
      day(7).toISOString(),
      day(14).toISOString(),
      day(21).toISOString(),
    ])

    // Initial activation at Day 0 -> next_reset_at = Day 7
    const initNext = computeInitialNextResetAt('weekly_rolling', t0, periodEnd)
    expect(initNext?.toISOString()).toBe(day(7).toISOString())

    // Simulate a mutable subscription row across all 28 days
    const row: Record<string, unknown> = {
      reset_policy: 'weekly_rolling',
      pool_points_used: 1500,
      worker_pool_used_points: 1000,
      monthly_tokens_used: 0,
      next_reset_at: initNext!.toISOString(),
      period_end: periodEnd.toISOString(),
    }

    let resetsFired = 0

    // Day 6.99: Window 1 still active, no reset yet
    const w1Late = advanceLocalResetIfDue(row, new Date(day(7).getTime() - 1000))
    expect(w1Late.resetDue).toBe(false)
    expect(w1Late.poolPointsUsed).toBe(1500)
    expect(w1Late.nextResetAt).toBe(day(7).toISOString())

    // Day 7: Reset #1 (entering Window 2: Day 7..14)
    const w2Start = advanceLocalResetIfDue(row, day(7))
    expect(w2Start.resetDue).toBe(true)
    expect(w2Start.poolPointsUsed).toBe(0)
    expect(w2Start.nextResetAt).toBe(day(14).toISOString())
    resetsFired += 1
    row.pool_points_used = 2200
    row.next_reset_at = w2Start.nextResetAt

    // Day 14: Reset #2 (entering Window 3: Day 14..21)
    const w3Start = advanceLocalResetIfDue(row, day(14))
    expect(w3Start.resetDue).toBe(true)
    expect(w3Start.poolPointsUsed).toBe(0)
    expect(w3Start.nextResetAt).toBe(day(21).toISOString())
    resetsFired += 1
    row.pool_points_used = 3100
    row.next_reset_at = w3Start.nextResetAt

    // Day 21: Reset #3 (entering final Window 4: Day 21..28) -> nextResetAt MUST be null (no 5th reset!)
    const w4Start = advanceLocalResetIfDue(row, day(21))
    expect(w4Start.resetDue).toBe(true)
    expect(w4Start.poolPointsUsed).toBe(0)
    expect(w4Start.nextResetAt).toBeNull()
    resetsFired += 1
    row.pool_points_used = 4000
    row.next_reset_at = w4Start.nextResetAt

    // Day 27.99: Final Window 4 still active, no reset
    const w4Late = advanceLocalResetIfDue(row, new Date(day(28).getTime() - 1000))
    expect(w4Late.resetDue).toBe(false)
    expect(w4Late.poolPointsUsed).toBe(4000)
    expect(w4Late.nextResetAt).toBeNull()

    // Day 28 (exact expiry) & Day 29: NEVER a 5th reset (even if stale next_reset_at === period_end!)
    const atExpiry = advanceLocalResetIfDue(
      { ...row, next_reset_at: periodEnd.toISOString() },
      day(28),
    )
    expect(atExpiry.resetDue).toBe(false)
    expect(atExpiry.poolPointsUsed).toBe(4000)
    expect(atExpiry.nextResetAt).toBeNull()

    const afterExpiry = advanceLocalResetIfDue(
      { ...row, next_reset_at: day(21).toISOString() },
      day(29),
    )
    expect(afterExpiry.resetDue).toBe(false)
    expect(afterExpiry.poolPointsUsed).toBe(4000)
    expect(afterExpiry.nextResetAt).toBeNull()

    // Total resets across the entire 28-day plan = 3 mid-cycle resets => exact 4 weekly pools!
    expect(resetsFired).toBe(3)
  })

  it(
    '2. Standalone PGlite: 28-day weekly plan + 90-day top-up pack coexist cleanly, anchor exact 28d/90d cycles, and freeze billingCycleDays in snapshot',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const dir = mkdtempSync(join(tmpdir(), 'ar-28d-90d-'))
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

      const plans = [
        {
          id: 'week_28d_tier1',
          label: '28天周池卡',
          priceCredits: 1000,
          monthlyTokens: 400_000,
          scope: 'platform_universal',
          planKind: 'weekly_rolling',
          resetPolicy: 'weekly_rolling',
          // Omit billingCycleDays -> must default cleanly to 28 (NOT 30!)
          poolPoints: 4000,
          summary: '每 7 天刷新，共 4 周 28 天',
        },
        {
          id: 'pack_90d_topup',
          label: '90天项目加油包',
          priceCredits: 500,
          monthlyTokens: 200_000,
          scope: 'app_scoped',
          planKind: 'project_pack',
          resetPolicy: 'never',
          // Omit billingCycleDays -> must default cleanly to 90!
          poolPoints: 2000,
          summary: '90 天非重置补充池',
        },
      ]
      const rt = await startContainerRuntime(
        makeBaseEnv(db.databaseUrl, dir, { MONTHLY_PLANS_JSON: JSON.stringify(plans) }),
      )
      cleanups.push(() => rt.close())

      const user = await registerUser(rt.baseUrl, 'u_28d_pack', '28d Pack User')

      // Subscribe to 28-day weekly plan
      const wkRes = await fetch(`${rt.baseUrl}/api/container/v1/billing/subscriptions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: user.cookie },
        body: JSON.stringify({ planId: 'week_28d_tier1', simulated: true }),
      })
      expect(wkRes.status).toBe(201)
      const wkSub = ((await wkRes.json()) as { subscription: { id: string } }).subscription

      const wkRow = (
        await rt.store.pool.query(
          `SELECT period_start, period_end, next_reset_at, plan_snapshot FROM billing_subscriptions WHERE id = $1`,
          [wkSub.id],
        )
      ).rows[0]!
      const wkStartMs = new Date(wkRow.period_start).getTime()
      const wkEndMs = new Date(wkRow.period_end).getTime()
      const wkResetMs = new Date(wkRow.next_reset_at).getTime()
      expect(wkEndMs - wkStartMs).toBe(28 * DAY_MS)
      expect(wkResetMs - wkStartMs).toBe(WEEKLY_ROLLING_SECONDS * 1000)
      expect(wkRow.plan_snapshot.billingCycleDays).toBe(28)

      // Purchase additive 90-day top-up pack -> MUST NOT cancel the 28-day weekly plan!
      const pkRes = await fetch(`${rt.baseUrl}/api/container/v1/billing/subscriptions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: user.cookie },
        body: JSON.stringify({ planId: 'pack_90d_topup', simulated: true }),
      })
      expect(pkRes.status).toBe(201)
      const pkSub = ((await pkRes.json()) as { subscription: { id: string } }).subscription

      const pkRow = (
        await rt.store.pool.query(
          `SELECT period_start, period_end, next_reset_at, plan_snapshot FROM billing_subscriptions WHERE id = $1`,
          [pkSub.id],
        )
      ).rows[0]!
      expect(new Date(pkRow.period_end).getTime() - new Date(pkRow.period_start).getTime()).toBe(90 * DAY_MS)
      expect(pkRow.next_reset_at).toBeNull()
      expect(pkRow.plan_snapshot.billingCycleDays).toBe(90)

      // Both pools are active simultaneously; activePlan remains the 28-day weekly plan!
      const snap = await rt.store.getBillingSnapshot(user.subject)
      expect(snap.pools).toHaveLength(2)
      expect(snap.activePlan?.planId).toBe('week_28d_tier1')

      // Advance weekly plan 1 minute past Day 21 (entering final Window 4: Day 21..28):
      // next_reset_at + 7d === period_end -> clears nextResetAt to NULL (no 5th reset!)
      await rt.store.pool.query(
        `UPDATE billing_subscriptions
         SET period_start = NOW() - INTERVAL '21 days' - INTERVAL '1 minute',
             period_end = NOW() + INTERVAL '7 days' - INTERVAL '1 minute',
             next_reset_at = NOW() - INTERVAL '1 minute',
             pool_points_used = 3500
         WHERE id = $1`,
        [wkSub.id],
      )
      const snapW4 = await rt.store.getBillingSnapshot(user.subject)
      const wkPoolW4 = snapW4.pools.find((p) => p.poolId === wkSub.id)!
      expect(wkPoolW4.usedAmount).toBe(0)
      expect(wkPoolW4.remainingAmount).toBe(4000)
      expect(wkPoolW4.nextResetAt).toBeNull()
    },
  )

  it(
    '3. Soft 5h pace advisory triggers passive_index pulse WITHOUT hard blocking, deduplicates within cooldown, omits ALL cache-miss/drop fields, and toggles off cleanly via AR_SOFT_5H_PACE_ENABLED=false',
    { timeout: 30_000 },
    async () => {
      // Config parser checks
      expect(loadSoft5hPaceConfig({}).enabled).toBe(true)
      expect(loadSoft5hPaceConfig({ AR_SOFT_5H_PACE_ENABLED: 'false' }).enabled).toBe(false)
      expect(loadSoft5hPaceConfig({ AR_SOFT_5H_PACE_ENABLED: '0' }).enabled).toBe(false)
      expect(loadSoft5hPaceConfig({ AR_SOFT_5H_PACE_WARN_PERCENT: '30' }).warnRatioBps).toBe(3000)

      const plans = [
        {
          id: 'week_28d_soft5h',
          label: '28天柔速周池版',
          priceCredits: 1000,
          monthlyTokens: 400_000,
          scope: 'app_scoped',
          planKind: 'weekly_rolling',
          resetPolicy: 'weekly_rolling',
          billingCycleDays: 28,
          poolPoints: 4000,
          // Explicitly NO hard 5h lockout (`windowCapPoints: null`)!
          windowCapPoints: null,
          summary: '28天4周循环周池，仅软5h节流提醒不硬封',
        },
      ]

      // --- A. Enabled (AR_SOFT_5H_PACE_ENABLED=true, threshold = 25% of 4000 = 1000 pts in 5h) ---
      const dbOn = await createTestDatabase()
      cleanups.push(() => dbOn.close())
      const dirOn = mkdtempSync(join(tmpdir(), 'ar-soft5h-on-'))
      cleanups.push(() => rmSync(dirOn, { recursive: true, force: true }))

      const rtOn = await startContainerRuntime(
        makeBaseEnv(dbOn.databaseUrl, dirOn, {
          MONTHLY_PLANS_JSON: JSON.stringify(plans),
          AR_SOFT_5H_PACE_ENABLED: 'true',
          AR_SOFT_5H_PACE_WARN_PERCENT: '25',
          AR_SOFT_5H_PACE_COOLDOWN_SECONDS: '3600',
        }),
      )
      cleanups.push(() => rtOn.close())

      const userOn = await registerUser(rtOn.baseUrl, 'u_soft5h_on', 'Soft 5h On')
      const subResOn = await fetch(`${rtOn.baseUrl}/api/container/v1/billing/subscriptions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: userOn.cookie },
        body: JSON.stringify({ planId: 'week_28d_soft5h', simulated: true }),
      })
      expect(subResOn.status).toBe(201)
      const { project: projOn } = await rtOn.store.createProject(userOn.subject, {
        title: 'Soft 5h Advisory Project',
        workflowMode: 'direct',
      })

      // Turn 1: 40k input + 200k cacheRead (@0.1x = 20k) = 60k billable = 600 pts (15% < 25%) -> NO advisory
      const rep1 = await rtOn.store.reportProjectUsage(projOn.id, 'w1', {
        idempotencyKey: 's5h_t1',
        lane: 'worker',
        inputTokens: 40_000,
        cacheReadTokens: 200_000,
        outputTokens: 0,
        turnCount: 1,
      })
      expect(rep1.soft5hPaceAdvisory?.enabled).toBe(true)
      expect(rep1.soft5hPaceAdvisory?.triggered).toBe(false)
      expect(rep1.soft5hPaceAdvisory?.hardBlocked).toBe(false)
      await rtOn.agentPulseWorker.runOnce()
      const sigsAfter1 = await rtOn.store.pool.query(
        `SELECT * FROM platform_signals WHERE project_id = $1 AND topic = 'agent.pulse.fired'`,
        [projOn.id],
      )
      expect(sigsAfter1.rows).toHaveLength(0)

      // Turn 2: +700 pts (rolling 5h >= 1200/4000 = 30% >= 25%) -> triggers soft advisory WITHOUT hard blocking!
      const rep2 = await rtOn.store.reportProjectUsage(projOn.id, 'w1', {
        idempotencyKey: 's5h_t2',
        lane: 'worker',
        inputTokens: 70_000,
        cacheReadTokens: 1_200_000,
        outputTokens: 0,
        turnCount: 1,
      })
      expect(rep2.soft5hPaceAdvisory?.triggered).toBe(true)
      expect(rep2.soft5hPaceAdvisory?.hardBlocked).toBe(false)
      expect(rep2.soft5hPaceAdvisory?.agentHint).toContain('non-blocking')
      expect(rep2.usageSummary.blocked).toBe(false)
      expect(rep2.usageSummary.laneQuota?.workerQuotaState).toBe('available')

      // Worker dispatch lease MUST STILL BE ADMITTED (NO hard 5h lockout!)
      const lease = await rtOn.store.acquireWorkerDispatchLease(projOn.id, {
        dispatchId: 'disp_soft5h_not_blocked',
        lane: 'worker',
      })
      expect(lease.admitted).toBe(true)
      expect(lease.workerQuotaState).toBe('available')
      await rtOn.store.releaseWorkerDispatchLease(projOn.id, 'disp_soft5h_not_blocked')

      // Pulse worker delivers concise passive_index signal to primary Agent
      await rtOn.agentPulseWorker.runOnce()
      const sigsAfter2 = await rtOn.store.pool.query(
        `SELECT wakeup_policy, summary, payload_json FROM platform_signals
         WHERE project_id = $1 AND topic = 'agent.pulse.fired'`,
        [projOn.id],
      )
      expect(sigsAfter2.rows).toHaveLength(1)
      const pulseSignal = sigsAfter2.rows[0]!
      expect(pulseSignal.wakeup_policy).toBe('passive_index')
      const pulseBody = pulseSignal.payload_json.pulse as {
        cueKind: string
        wakeupPolicy: string
        note: string
        facts: Record<string, unknown>
      }
      expect(pulseBody.cueKind).toBe('quota.pace_5h_advisory')
      expect(pulseBody.wakeupPolicy).toBe('passive_index')
      expect(pulseBody.facts.hardBlocked).toBe(false)
      expect(Number(pulseBody.facts.rolling5hPointsBurned)).toBeGreaterThanOrEqual(1200)
      expect(pulseBody.facts.weeklyPoolTotalPoints).toBe(4000)

      // EXPLICIT NEGATIVE ASSERTION: ZERO cache-miss/drop/hit/read telemetry anywhere in Agent-facing payload!
      const serializedPayload = JSON.stringify(pulseSignal.payload_json).toLowerCase()
      const serializedAdvisory = JSON.stringify(rep2.soft5hPaceAdvisory).toLowerCase()
      const forbiddenCachePattern = /cache[_-]?(?:miss|drop|hit|read|ratio|rate|evict|loss|tokens)|drop[_-]?cache|prompt[_-]?cache/
      expect(serializedPayload).not.toMatch(forbiddenCachePattern)
      expect(serializedAdvisory).not.toMatch(forbiddenCachePattern)
      for (const factKey of Object.keys(pulseBody.facts)) {
        expect(factKey.toLowerCase()).not.toContain('cache')
      }

      // Defense-in-depth scrubbers strip injected cache-miss/drop keys on every AgentPulse ingress path
      const poisonedFacts = {
        windowHours: 5,
        rolling5hPointsBurned: 1500,
        cacheMissRate: 0.44,
        cache_miss_tokens: 99_000,
        cacheDropCount: 3,
        cache_drop_ratio: 0.2,
        cacheHitRatio: 0.56,
        cache_read_tokens: 500_000,
        promptCacheEvictions: 2,
      }
      expect(scrubPulseFacts(poisonedFacts)).toEqual({ windowHours: 5, rolling5hPointsBurned: 1500 })
      expect(filterFactsByAllowlist(poisonedFacts)).toEqual({ windowHours: 5, rolling5hPointsBurned: 1500 })
      expect(buildSoft5hPacePulseFacts(rep2.soft5hPaceAdvisory!)).not.toHaveProperty('cacheMissRate')

      // Turn 3 inside same 1h cooldown bucket -> deduplicated (no spam!)
      await rtOn.store.reportProjectUsage(projOn.id, 'w1', {
        idempotencyKey: 's5h_t3',
        lane: 'worker',
        inputTokens: 20_000,
        cacheReadTokens: 0,
        outputTokens: 0,
        turnCount: 1,
      })
      await rtOn.agentPulseWorker.runOnce()
      const sigsAfter3 = await rtOn.store.pool.query(
        `SELECT id FROM platform_signals WHERE project_id = $1 AND topic = 'agent.pulse.fired'`,
        [projOn.id],
      )
      expect(sigsAfter3.rows).toHaveLength(1)

      // --- B. Disabled (AR_SOFT_5H_PACE_ENABLED=false) -> cleanly off, zero advisory emitted! ---
      const dbOff = await createTestDatabase()
      cleanups.push(() => dbOff.close())
      const dirOff = mkdtempSync(join(tmpdir(), 'ar-soft5h-off-'))
      cleanups.push(() => rmSync(dirOff, { recursive: true, force: true }))

      const rtOff = await startContainerRuntime(
        makeBaseEnv(dbOff.databaseUrl, dirOff, {
          MONTHLY_PLANS_JSON: JSON.stringify(plans),
          AR_SOFT_5H_PACE_ENABLED: 'false',
          AR_SOFT_5H_PACE_WARN_PERCENT: '25',
        }),
      )
      cleanups.push(() => rtOff.close())

      const userOff = await registerUser(rtOff.baseUrl, 'u_soft5h_off', 'Soft 5h Off')
      const subResOff = await fetch(`${rtOff.baseUrl}/api/container/v1/billing/subscriptions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: userOff.cookie },
        body: JSON.stringify({ planId: 'week_28d_soft5h', simulated: true }),
      })
      expect(subResOff.status).toBe(201)
      const { project: projOff } = await rtOff.store.createProject(userOff.subject, {
        title: 'Soft 5h Off Project',
        workflowMode: 'direct',
      })

      const repOff = await rtOff.store.reportProjectUsage(projOff.id, 'w1', {
        idempotencyKey: 's5h_off_t1',
        lane: 'worker',
        inputTokens: 150_000, // 37.5% of 4000 pts in 5h -> would trigger if enabled!
        cacheReadTokens: 0,
        outputTokens: 0,
        turnCount: 1,
      })
      expect(repOff.soft5hPaceAdvisory?.enabled).toBe(false)
      expect(repOff.soft5hPaceAdvisory?.triggered).toBe(false)
      expect(repOff.soft5hPaceAdvisory?.hardBlocked).toBe(false)
      expect(repOff.soft5hPaceAdvisory?.agentHint).toBeNull()
      await rtOff.agentPulseWorker.runOnce()
      const sigsOff = await rtOff.store.pool.query(
        `SELECT id FROM platform_signals WHERE project_id = $1 AND topic = 'agent.pulse.fired'`,
        [projOff.id],
      )
      expect(sigsOff.rows).toHaveLength(0)
    },
  )
})
