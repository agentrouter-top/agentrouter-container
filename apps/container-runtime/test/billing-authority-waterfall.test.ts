// Integration tests for Three-Mode BillingAuthority Seam, 4-Tier Deduction Waterfall,
// Buy-Time Immutable Plan Snapshots, 5-Tier LaneQuotaPolicy Resolution, and
// Trial Grant Claims + WeChat `ilinkBotFingerprint` Anti-Farming Retroactive Freeze (PGlite).
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_LANE_QUOTA_POLICY,
  type BillingQuotaPool,
} from '@agentrouter-top/container-protocol'
import { startContainerRuntime } from '../server/index.ts'
import {
  parseLaneQuotaEnvOverrides,
  resolveEffectiveLaneQuotaPolicy,
} from '../server/domains/billing/lane-quota-policy.ts'
import { parseBillingAuthorityMode } from '../server/domains/billing/plan-catalog-repo.ts'
import { WORKER_FROZEN_REASON_ALT_FINGERPRINT } from '../server/domains/billing/trial-grants-repo.ts'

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

function extractCookie(res: Response): string {
  return (res.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
}

async function registerUser(
  base: string,
  username: string,
  name: string,
): Promise<{ cookie: string; subject: string }> {
  const res = await fetch(`${base}/api/container/v1/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: 'Password123!', name }),
  })
  expect(res.status).toBe(201)
  const data = (await res.json()) as { subject: string }
  return { cookie: extractCookie(res), subject: data.subject }
}

describe('BillingAuthority Seam, 4-Tier Waterfall, Immutable Snapshots & WeChat Anti-Farming (PGlite)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => {})
    }
  })

  it('parses all 3 BillingAuthority modes and enforces 5-tier LaneQuotaPolicy precedence with medium default reserveEffortLevel', () => {
    expect(parseBillingAuthorityMode({})).toBe('standalone')
    expect(parseBillingAuthorityMode({ BILLING_AUTHORITY_MODE: 'platform_shared' })).toBe('platform_shared')
    expect(parseBillingAuthorityMode({ BILLING_AUTHORITY_MODE: 'hybrid' })).toBe('hybrid')
    expect(() => parseBillingAuthorityMode({ BILLING_AUTHORITY_MODE: 'invalid' })).toThrow()

    // Tier 5: platform_default strictly has reserveEffortLevel === 'medium' (NEVER 'low')
    const t5 = resolveEffectiveLaneQuotaPolicy({})
    expect(t5.source).toBe('platform_default')
    expect(t5.policy.reserveEffortLevel).toBe('medium')
    expect(t5.policy.reserveEffortApplyStrategy).toBe('prompt_only_no_respawn')

    // Tier 3: active_plan_snapshot beats recipe_default and binds per-plan reserve + effort!
    const recipeQuota = {
      enabled: true,
      includedTokensPerProject: 0,
      warnAtPercent: 80,
      overageMode: 'metered_overage' as const,
      overageUnitTokens: 10_000,
      overageCreditsPerUnit: 100,
      cacheReadWeightBps: 1000,
      outputWeightBps: 10_000,
      waiveFlatRevisionFeeInOverage: true,
      laneQuota: {
        ...DEFAULT_LANE_QUOTA_POLICY,
        reserveCredits: 1200,
        planLanePolicies: {
          trial_welcome: { reserveCredits: 300, reserveEffortLevel: 'medium' as const },
        },
      },
    }
    const t3FromCatalog = resolveEffectiveLaneQuotaPolicy({
      usageQuotaPolicy: recipeQuota,
      activePlanId: 'trial_welcome',
    })
    expect(t3FromCatalog.source).toBe('active_plan_snapshot')
    expect(t3FromCatalog.policy.reserveCredits).toBe(300)
    expect(t3FromCatalog.policy.reserveEffortLevel).toBe('medium')

    const t3FromSnapshot = resolveEffectiveLaneQuotaPolicy({
      usageQuotaPolicy: recipeQuota,
      activePlanId: 'pro_monthly',
      activePlanLaneQuotaPolicy: { reserveCredits: 2400, reserveEffortLevel: 'medium' },
    })
    expect(t3FromSnapshot.source).toBe('active_plan_snapshot')
    expect(t3FromSnapshot.policy.reserveCredits).toBe(2400)

    // Tier 2: env_override (including instant rollback RESERVE_EFFORT_APPLY_STRATEGY=prompt_only_no_respawn)
    const envOv = parseLaneQuotaEnvOverrides({
      FRONTDESK_RESERVE_EFFORT_LEVEL: 'medium',
      RESERVE_EFFORT_APPLY_STRATEGY: 'prompt_only_no_respawn',
      FRONTDESK_UPGRADE_ADVISOR_NOTE: 'Custom warm consultative advisor note.',
    })
    const t2 = resolveEffectiveLaneQuotaPolicy({
      usageQuotaPolicy: recipeQuota,
      activePlanId: 'pro_monthly',
      activePlanLaneQuotaPolicy: { reserveCredits: 2400 },
      envOverride: envOv,
    })
    expect(t2.source).toBe('env_override')
    expect(t2.policy.reserveEffortApplyStrategy).toBe('prompt_only_no_respawn')
    expect(t2.policy.messages?.frontdeskUpgradeAdvisorNote).toBe(
      'Custom warm consultative advisor note.',
    )

    // Tier 1: account_override beats everything
    const t1 = resolveEffectiveLaneQuotaPolicy({
      usageQuotaPolicy: recipeQuota,
      activePlanLaneQuotaPolicy: { reserveCredits: 2400 },
      envOverride: envOv,
      accountOverride: { reserveCredits: 3500, reserveEffortLevel: 'high' },
    })
    expect(t1.source).toBe('account_override')
    expect(t1.policy.reserveCredits).toBe(3500)
    expect(t1.policy.reserveEffortLevel).toBe('high')
  })

  it(
    'preserves buy-time immutable plan_snapshot even after live catalog plan terms & prices change on restart',
    { timeout: 35_000 },
    async () => {
      const db = await createTestDb()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-snap-imm-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const plansV1 = [
        {
          id: 'starter_tier',
          label: '标准版 V1',
          priceCredits: 5000,
          monthlyTokens: 200_000,
          scope: 'app_scoped',
          planKind: 'monthly_pool',
          resetPolicy: 'monthly_cycle',
          poolPoints: 5000,
          summary: '买断时刻含 10 个工程与 120 分钟会议',
          entitlements: {
            collaborationModes: ['teamwork', 'swarm'],
            maxActiveProjects: 10,
            liveTeamBoard: true,
            meetingCaptureEnabled: true,
            meetingCaptureMaxMinutes: 120,
            wechatChannelsLimit: 3,
            peerAgentContactsLimit: 10,
          },
          laneQuotaPolicy: {
            reserveCredits: 1800,
            reserveEffortLevel: 'medium',
          },
        },
      ]

      // Boot 1: User subscribes to starter_tier V1 -> buy-time snapshot persisted in JSONB
      const rt1 = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_snap_1',
        AUTH_MODE: 'local_account',
        SESSION_SECRET: 'snap-secret',
        ALLOW_DEV_SIMULATED_PAYMENT: 'true',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        MONTHLY_PLANS_JSON: JSON.stringify(plansV1),
      })
      const user = await registerUser(rt1.baseUrl, 'alice_snap', 'Alice Snap')
      const subRes = await fetch(`${rt1.baseUrl}/api/container/v1/billing/subscriptions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: user.cookie },
        body: JSON.stringify({ planId: 'starter_tier', simulated: true }),
      })
      expect(subRes.status).toBe(201)
      const subBody = (await subRes.json()) as {
        subscription: { planSnapshot?: { entitlements: Record<string, unknown>; poolPoints: number } }
      }
      expect(subBody.subscription.planSnapshot?.poolPoints).toBe(5000)
      expect(subBody.subscription.planSnapshot?.entitlements.collaborationModes).toEqual([
        'teamwork',
        'swarm',
      ])
      await rt1.close()

      // Boot 2: Catalog changes starter_tier retroactively (strips swarm & shrinks limits & raises price!)
      const plansV2Mutated = [
        {
          id: 'starter_tier',
          label: '标准版 V2（已收紧）',
          priceCredits: 9900,
          monthlyTokens: 50_000,
          summary: '收紧后的新目录',
          entitlements: {
            collaborationModes: ['teamwork'],
            maxActiveProjects: 2,
            liveTeamBoard: false,
            meetingCaptureMaxMinutes: 30,
          },
          laneQuotaPolicy: {
            reserveCredits: 500,
          },
        },
      ]
      const rt2 = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_snap_1',
        AUTH_MODE: 'local_account',
        SESSION_SECRET: 'snap-secret',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        MONTHLY_PLANS_JSON: JSON.stringify(plansV2Mutated),
      })
      cleanups.push(() => rt2.close())

      // Re-login & verify Alice STILL has her exact buy-time V1 entitlements & laneQuotaPolicy!
      const loginRes = await fetch(`${rt2.baseUrl}/api/container/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'alice_snap', password: 'Password123!' }),
      })
      expect(loginRes.status).toBe(200)
      const cookie2 = extractCookie(loginRes)

      const me = (await (
        await fetch(`${rt2.baseUrl}/api/container/v1/me`, { headers: { Cookie: cookie2 } })
      ).json()) as {
        entitlements: { values: Record<string, unknown> }
        runtimeEntitlements: { collaborationModes: string[]; liveTeamBoard: boolean; reserveEffortLevel: string }
      }
      expect(me.entitlements.values.collaborationModes).toEqual(['teamwork', 'swarm'])
      expect(me.entitlements.values.maxActiveProjects).toBe(10)
      expect(me.entitlements.values.liveTeamBoard).toBe(true)
      expect(me.entitlements.values.meetingCaptureMaxMinutes).toBe(120)
      expect(me.runtimeEntitlements.liveTeamBoard).toBe(true)
      expect(me.runtimeEntitlements.reserveEffortLevel).toBe('medium')

      const summary = (await (
        await fetch(`${rt2.baseUrl}/api/container/v1/billing/summary`, { headers: { Cookie: cookie2 } })
      ).json()) as {
        laneQuota: { policyMeta: { source: string; reserveCredits: number; reserveEffortLevel: string } }
        billingSnapshot: { activePlan: { entitlementsSnapshot: Record<string, unknown> } }
      }
      expect(summary.laneQuota.policyMeta.source).toBe('active_plan_snapshot')
      expect(summary.laneQuota.policyMeta.reserveCredits).toBe(1800)
      expect(summary.laneQuota.policyMeta.reserveEffortLevel).toBe('medium')
      expect(summary.billingSnapshot.activePlan.entitlementsSnapshot.maxActiveProjects).toBe(10)
    },
  )

  it(
    'enforces 1-trial-per-owner, salted SHA-256 ilinkBotFingerprint anti-farming retroactive worker freeze while keeping Frontdesk alive, AND 4-tier waterfall deduction with daily soft-spill',
    { timeout: 35_000 },
    async () => {
      const db = await createTestDb()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-trial-af-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_af_test',
        ADMIN_TOKEN: 'adm_af_test',
        AUTH_MODE: 'local_account',
        SESSION_SECRET: 'af-session-secret',
        TRIAL_FINGERPRINT_SALT: 'af-test-salt-999',
        TRIAL_WELCOME_POOL_POINTS: '1000',
        TRIAL_WELCOME_WORKER_CAP_POINTS: '700',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        BILLING_MODE: 'payg',
        STARTER_GRANT_CREDITS: '0',
        USAGE_QUOTA_ENABLED: 'true',
        USAGE_QUOTA_INCLUDED_TOKENS: '0',
        USAGE_QUOTA_OVERAGE_MODE: 'metered_overage',
        USAGE_QUOTA_OVERAGE_UNIT_TOKENS: '10000',
        USAGE_QUOTA_OVERAGE_CREDITS_PER_UNIT: '100',
        USAGE_QUOTA_MIN_CREDITS_TO_CONTINUE: '100',
        FRONTDESK_RESERVE_CREDITS: '1000',
      })
      cleanups.push(() => runtime.close())
      const base = runtime.baseUrl

      // 1. Guest account cannot claim trial_welcome
      const guestRes = await fetch(`${base}/api/container/v1/auth/guest`, { method: 'POST' })
      expect(guestRes.status).toBe(201)
      const guestCookie = extractCookie(guestRes)
      const guestTrial = await fetch(`${base}/api/container/v1/billing/trial/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: guestCookie },
        body: JSON.stringify({}),
      })
      expect(guestTrial.status).toBe(403)

      // 2. Primary user A claims trial_welcome once -> 201; duplicate claim -> 409!
      const userA = await registerUser(base, 'trial_primary_a', 'Primary A')
      const claimA1 = await fetch(`${base}/api/container/v1/billing/trial/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: userA.cookie },
        body: JSON.stringify({}),
      })
      expect(claimA1.status).toBe(201)
      const claimA1Json = (await claimA1.json()) as {
        granted: boolean
        subscription: { poolPointsTotal: number; workerPoolCapPoints: number; planKind: string }
      }
      expect(claimA1Json.granted).toBe(true)
      expect(claimA1Json.subscription.planKind).toBe('trial_welcome')
      expect(claimA1Json.subscription.poolPointsTotal).toBe(1000)
      expect(claimA1Json.subscription.workerPoolCapPoints).toBe(700)

      const claimA2 = await fetch(`${base}/api/container/v1/billing/trial/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: userA.cookie },
        body: JSON.stringify({}),
      })
      expect(claimA2.status).toBe(409)
      expect(((await claimA2.json()) as { error: string }).error).toBe('already_claimed_owner_subject')

      // 3. Primary user A binds WeChat channel via upsertWechatIlinkEndpoint -> records salted SHA-256 digest!
      await runtime.externalIngest.ingestService.endpoints.upsertWechatIlinkEndpoint({
        ownerSubject: userA.subject,
        displayName: 'Primary WeChat',
        credentials: {
          bot_token: 'tok_primary_1',
          ilink_bot_id: 'bot_shared_farm_99',
          baseurl: 'https://ilinkai.weixin.qq.com',
          ilink_user_id: 'wx_user_99',
          cdn_baseurl: 'https://novac2c.cdn.weixin.qq.com/c2c',
        },
      })

      // Verify ZERO raw bot ID stored in trial_grant_claims (salted SHA-256 only!)
      const rawClaims = await runtime.store.pool.query(
        `SELECT fingerprint_type, fingerprint_hash, owner_subject FROM trial_grant_claims`,
      )
      expect(rawClaims.rows.some((r) => r.fingerprint_type === 'ilink_bot')).toBe(true)
      for (const r of rawClaims.rows) {
        expect(String(r.fingerprint_hash)).not.toContain('bot_shared_farm_99')
        expect(String(r.fingerprint_hash)).not.toContain('wx_user_99')
      }

      // 4. Alt account B claims trial_welcome BEFORE binding WeChat -> initially gets active worker pool!
      const userB = await registerUser(base, 'trial_alt_b', 'Alt B')
      const claimB = await fetch(`${base}/api/container/v1/billing/trial/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: userB.cookie },
        body: JSON.stringify({}),
      })
      expect(claimB.status).toBe(201)

      const projBRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: userB.cookie },
        body: JSON.stringify({ title: 'Alt B Project', workflowMode: 'direct' }),
      })
      expect(projBRes.status).toBe(201)
      const projB = ((await projBRes.json()) as { project: { id: string } }).project

      const leaseBefore = await runtime.store.acquireWorkerDispatchLease(projB.id, {
        dispatchId: 'disp_b_before',
        lane: 'worker',
      })
      expect(leaseBefore.admitted).toBe(true)
      await runtime.store.releaseWorkerDispatchLease(projB.id, 'disp_b_before')

      // 5. Alt account B binds the SAME WeChat account -> RETROACTIVE worker freeze!
      const boundB = await runtime.externalIngest.ingestService.endpoints.upsertWechatIlinkEndpoint({
        ownerSubject: userB.subject,
        displayName: 'Alt B WeChat',
        credentials: {
          bot_token: 'tok_alt_b_1',
          ilink_bot_id: 'bot_shared_farm_99',
          baseurl: 'https://ilinkai.weixin.qq.com',
          ilink_user_id: 'wx_user_99',
          cdn_baseurl: 'https://novac2c.cdn.weixin.qq.com/c2c',
        },
      })
      expect(boundB.status).toBe('active')

      // Alt B's trial worker pool is immediately frozen (`worker_frozen_reason = 'alt_account_fingerprint_collision'`)!
      const snapB = await runtime.store.getBillingSnapshot(userB.subject)
      expect(snapB.activePlan?.workerFrozenReason).toBe(WORKER_FROZEN_REASON_ALT_FINGERPRINT)
      expect(snapB.pools[0]?.workerFrozenReason).toBe(WORKER_FROZEN_REASON_ALT_FINGERPRINT)

      const leaseAfter = await runtime.store.acquireWorkerDispatchLease(projB.id, {
        dispatchId: 'disp_b_after',
        lane: 'worker',
      })
      expect(leaseAfter.admitted).toBe(false)
      expect(leaseAfter.workerQuotaState).toBe('reserve_only')
      expect(leaseAfter.reason).toBe('trial_worker_frozen')

      // Frontdesk read-only Q&A for Alt B stays 100% ALIVE!
      const fdMsg = await fetch(`${base}/api/container/v1/projects/${projB.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: userB.cookie },
        body: JSON.stringify({ body: '请帮我解读现有文件内容' }),
      })
      expect(fdMsg.status).toBe(201)

      // 6. Alt account C binds SAME WeChat first, then tries to claim trial -> 409 alt_account_fingerprint_collision!
      const userC = await registerUser(base, 'trial_alt_c', 'Alt C')
      await runtime.externalIngest.ingestService.endpoints.upsertWechatIlinkEndpoint({
        ownerSubject: userC.subject,
        displayName: 'Alt C WeChat',
        credentials: {
          bot_token: 'tok_alt_c_1',
          ilink_bot_id: 'bot_shared_farm_99',
          baseurl: 'https://ilinkai.weixin.qq.com',
          ilink_user_id: 'wx_user_99',
          cdn_baseurl: 'https://novac2c.cdn.weixin.qq.com/c2c',
        },
      })
      const claimC = await fetch(`${base}/api/container/v1/billing/trial/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: userC.cookie },
        body: JSON.stringify({}),
      })
      expect(claimC.status).toBe(409)
      expect(((await claimC.json()) as { error: string }).error).toBe(
        WORKER_FROZEN_REASON_ALT_FINGERPRINT,
      )

      // 7. StandaloneBillingAuthority 4-tier waterfall evaluation on User A (Trial + Wallet + Platform daily soft-spill)
      await runtime.store.grantCredits({
        subject: userA.subject,
        amountCredits: 1500, // 1000 reserve floor + 500 worker spendable
        reason: 'topup',
        idempotencyKey: 'grant_a_waterfall',
      })
      const dailyCompatPool: BillingQuotaPool = {
        poolId: 'ext_daily_compat',
        sourceAuthority: 'platform_store',
        scope: 'platform_universal',
        planKind: 'daily_pass_compat',
        planId: 'daily_card',
        planLabel: '日卡兼容',
        priority: 300,
        unit: 'points',
        totalAmount: 1000,
        usedAmount: 0,
        remainingAmount: 1000,
        resetPolicy: 'daily_soft_spill',
        nextResetAt: null,
        expiresAt: null,
        appBurnMultiplier: 1.0,
        dailyAppCapPoints: 200,
        dailyAppUsedPoints: 0,
        softSpillOnLimit: true,
        workerPoolCapAmount: null,
        workerPoolUsedAmount: 0,
        workerFrozenReason: null,
      }
      // Worker demands 1300 pts: 700 from trial worker cap + 200 from daily_pass_compat (soft-spills!) + 400 from wallet (above 1000 floor)!
      const wfEval = await runtime.store.billingAuthority.evaluateUsageDeduction({
        subject: userA.subject,
        amountPoints: 1300,
        lane: 'worker',
        extraPools: [dailyCompatPool],
      })
      expect(wfEval.deduction.softSpillTriggered).toBe(true)
      expect(wfEval.deduction.totalCoveredPoints).toBe(1300)
      expect(wfEval.deduction.unsettledArrearsPoints).toBe(0)
      expect(wfEval.deduction.lines.map((l) => [l.tier, l.grossCoveredPoints])).toEqual([
        ['trial', 700],
        ['platform_universal', 200],
        ['local_wallet', 400],
      ])
    },
  )
})
