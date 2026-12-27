import { describe, expect, it } from 'vitest'
import {
  BILLING_AUTHORITY_MODES,
  BillingAuthorityModeSchema,
  BillingSnapshotSchema,
  CANONICAL_ENTITLEMENT_KEYS,
  DEFAULT_LANE_QUOTA_MESSAGES,
  DEFAULT_LANE_QUOTA_POLICY,
  LaneQuotaPolicySchema,
  PLAN_KINDS,
  PLAN_SCOPES,
  POOL_PRIORITY_TIERS,
  PlanCatalogEntrySchema,
  PlanKindSchema,
  PlanScopeSchema,
  PlanSnapshotSchema,
  RuntimeEntitlementsSummarySchema,
  buildLaneQuotaSummary,
  evaluateLaneQuota,
  evaluateWaterfallDeduction,
  resolvePoolPriority,
  type BillingQuotaPool,
  type LaneQuotaAccountSnapshot,
} from '../src/index.ts'

describe('Unified Billing Authority, Plan Catalog, LaneQuota v2 & 4-Tier Waterfall Protocol', () => {
  it('exposes all 3 authority modes, plan scopes/kinds, 7 canonical entitlement keys, and medium default reserveEffortLevel', () => {
    expect(BILLING_AUTHORITY_MODES).toEqual(['standalone', 'platform_shared', 'hybrid'])
    expect(PLAN_SCOPES).toEqual(['platform_universal', 'app_scoped', 'bundle'])
    expect(PLAN_KINDS).toEqual([
      'trial_welcome',
      'referral_trial',
      'monthly_pool',
      'weekly_rolling',
      'project_pack',
      'daily_pass_compat',
    ])
    expect(CANONICAL_ENTITLEMENT_KEYS).toEqual([
      'collaborationModes',
      'maxActiveProjects',
      'liveTeamBoard',
      'meetingCaptureEnabled',
      'meetingCaptureMaxMinutes',
      'wechatChannelsLimit',
      'peerAgentContactsLimit',
    ])

    for (const m of BILLING_AUTHORITY_MODES) expect(BillingAuthorityModeSchema.parse(m)).toBe(m)
    for (const s of PLAN_SCOPES) expect(PlanScopeSchema.parse(s)).toBe(s)
    for (const k of PLAN_KINDS) expect(PlanKindSchema.parse(k)).toBe(k)

    // Founder-locked invariant: reserveEffortLevel defaults strictly to 'medium', NEVER 'low'!
    // Empirical agy 1.6.4 live staging canary proved prompt_only_no_respawn preserves 89.2% KV-cache hit rate!
    expect(DEFAULT_LANE_QUOTA_POLICY.reserveEffortLevel).toBe('medium')
    expect(DEFAULT_LANE_QUOTA_POLICY.reserveEffortApplyStrategy).toBe('prompt_only_no_respawn')
    expect(DEFAULT_LANE_QUOTA_MESSAGES.frontdeskUpgradeAdvisorNote).toContain('primary business advisor')

    // Per-plan fine-grained Frontdesk Reserve + Worker Taste Pool policies parse cleanly
    const withTierPolicies = LaneQuotaPolicySchema.parse({
      reserveCredits: 1000,
      planLanePolicies: {
        trial_welcome: { reserveCredits: 300, reserveEffortLevel: 'medium' },
        pro_monthly: { reserveCredits: 2000, reserveEffortLevel: 'medium' },
      },
    })
    expect(withTierPolicies.planLanePolicies?.trial_welcome?.reserveCredits).toBe(300)
    expect(withTierPolicies.planLanePolicies?.pro_monthly?.reserveCredits).toBe(2000)

    const catalogEntry = PlanCatalogEntrySchema.parse({
      planId: 'trial_welcome',
      label: '新人体验',
      summary: '体验标准协同与主顾问咨询',
      scope: 'app_scoped',
      planKind: 'trial_welcome',
      resetPolicy: 'never',
      poolPoints: 1000,
      workerPoolCapPoints: 700,
      entitlements: {
        collaborationModes: ['teamwork'],
        maxActiveProjects: 1,
        liveTeamBoard: false,
        meetingCaptureEnabled: true,
        meetingCaptureMaxMinutes: 15,
        wechatChannelsLimit: 1,
        peerAgentContactsLimit: 1,
      },
      laneQuotaPolicy: {
        reserveCredits: 300,
        reserveEffortLevel: 'medium',
      },
    })
    expect(catalogEntry.priceFen).toBeNull()
    expect(catalogEntry.workerPoolCapPoints).toBe(700)

    const snap = PlanSnapshotSchema.parse({
      planId: catalogEntry.planId,
      label: catalogEntry.label,
      scope: catalogEntry.scope,
      planKind: catalogEntry.planKind,
      resetPolicy: catalogEntry.resetPolicy,
      poolPoints: catalogEntry.poolPoints,
      workerPoolCapPoints: catalogEntry.workerPoolCapPoints,
      entitlements: catalogEntry.entitlements,
      laneQuotaPolicy: catalogEntry.laneQuotaPolicy ?? null,
      capturedAt: new Date().toISOString(),
    })
    expect(snap.schemaVersion).toBe('1.0')
    expect(snap.entitlements.collaborationModes).toEqual(['teamwork'])

    const rt = RuntimeEntitlementsSummarySchema.parse({
      planId: 'trial_welcome',
      planName: '新人体验',
      collaborationModes: ['single', 'teamwork'],
      liveTeamBoard: false,
      swarmUpgradePlanName: '专业协同版',
    })
    expect(rt.reserveEffortLevel).toBe('medium')
    expect(rt.reserveEffortApplyStrategy).toBe('prompt_only_no_respawn')
  })

  it('executes 4-tier priority waterfall (trial -> app_scoped -> platform_universal with daily soft-spill & multiplier -> wallet preserving Frontdesk floor)', () => {
    const trialPool: BillingQuotaPool = {
      poolId: 'pool_trial',
      sourceAuthority: 'local',
      scope: 'app_scoped',
      planKind: 'trial_welcome',
      planId: 'trial_welcome',
      planLabel: '新人体验',
      priority: resolvePoolPriority('app_scoped', 'trial_welcome'),
      unit: 'points',
      totalAmount: 1000,
      usedAmount: 500,
      remainingAmount: 500,
      resetPolicy: 'never',
      nextResetAt: null,
      expiresAt: '2027-01-10T00:00:00.000Z',
      appBurnMultiplier: 1.0,
      dailyAppCapPoints: null,
      dailyAppUsedPoints: 0,
      softSpillOnLimit: true,
      workerPoolCapAmount: 700,
      workerPoolUsedAmount: 500, // 200 pts left for worker (300 pts reserved strictly for Frontdesk!)
      workerFrozenReason: null,
    }

    const appPack: BillingQuotaPool = {
      poolId: 'pool_pack',
      sourceAuthority: 'local',
      scope: 'app_scoped',
      planKind: 'project_pack',
      planId: 'project_pack_1',
      planLabel: '项目加量包',
      priority: resolvePoolPriority('app_scoped', 'project_pack'),
      unit: 'points',
      totalAmount: 500,
      usedAmount: 200,
      remainingAmount: 300,
      resetPolicy: 'never',
      nextResetAt: null,
      expiresAt: '2027-03-01T00:00:00.000Z',
      appBurnMultiplier: 1.0,
      dailyAppCapPoints: null,
      dailyAppUsedPoints: 0,
      softSpillOnLimit: true,
      workerPoolCapAmount: null,
      workerPoolUsedAmount: 0,
      workerFrozenReason: null,
    }

    const universalDaily: BillingQuotaPool = {
      poolId: 'pool_univ_daily',
      sourceAuthority: 'platform_store',
      scope: 'platform_universal',
      planKind: 'daily_pass_compat',
      planId: 'univ_daily',
      planLabel: '通用日卡兼容',
      priority: resolvePoolPriority('platform_universal', 'daily_pass_compat'),
      unit: 'points',
      totalAmount: 2000,
      usedAmount: 0,
      remainingAmount: 2000,
      resetPolicy: 'daily_soft_spill',
      nextResetAt: '2026-12-28T00:00:00.000Z',
      expiresAt: '2027-01-27T00:00:00.000Z',
      appBurnMultiplier: 1.25, // 1.25x burn multiplier!
      dailyAppCapPoints: 250, // max 250 pool pts today -> covers 200 gross pts, then soft-spills!
      dailyAppUsedPoints: 0,
      softSpillOnLimit: true,
      workerPoolCapAmount: null,
      workerPoolUsedAmount: 0,
      workerFrozenReason: null,
    }

    expect(trialPool.priority).toBe(POOL_PRIORITY_TIERS.TRIAL)
    expect(appPack.priority).toBe(POOL_PRIORITY_TIERS.APP_SCOPED)
    expect(universalDaily.priority).toBe(POOL_PRIORITY_TIERS.PLATFORM_UNIVERSAL)

    // Gated worker needs 1200 gross points:
    // - Tier 1 (trial): capped at 200 worker pts (leaving 300 pts for Frontdesk!)
    // - Tier 2 (app project_pack): takes full 300 pts (burst-friendly, zero daily cap!)
    // - Tier 3 (platform daily_pass_compat): 250 pool pts / 1.25 = 200 gross pts, then soft-spills!
    // - Tier 4 (wallet): local 1400 pts with protectedFloor 1000 -> spendable = 400 pts
    // - Total covered = 200 + 300 + 200 + 400 = 1100; remaining 100 isolated to unsettledArrearsPoints!
    const res = evaluateWaterfallDeduction({
      amountPoints: 1200,
      isGatedLane: true,
      pools: [universalDaily, appPack, trialPool], // intentionally unsorted input
      localWalletPoints: 1400,
      platformWalletPoints: 0,
      protectedFloorPoints: 1000,
      allowProtectedFloorDraw: false,
    })

    expect(res.lines.map((l) => [l.tier, l.grossCoveredPoints, l.poolDebitedPoints])).toEqual([
      ['trial', 200, 200],
      ['app_scoped', 300, 300],
      ['platform_universal', 200, 250],
      ['local_wallet', 400, 400],
    ])
    expect(res.softSpillTriggered).toBe(true)
    expect(res.lines[2]?.softSpilled).toBe(true)
    expect(res.lines[2]?.spillReason).toBe('daily_pass_soft_spill')
    expect(res.totalCoveredPoints).toBe(1100)
    expect(res.unsettledArrearsPoints).toBe(100)

    // Protected Frontdesk lane can STILL draw the remaining 300 pts from trialPool AND wallet floor!
    const fdRes = evaluateWaterfallDeduction({
      amountPoints: 600,
      isGatedLane: false,
      pools: [{ ...trialPool, usedAmount: 700, remainingAmount: 300, workerPoolUsedAmount: 700 }],
      localWalletPoints: 1000,
      protectedFloorPoints: 1000,
      allowProtectedFloorDraw: true,
    })
    expect(fdRes.totalCoveredPoints).toBe(600)
    expect(fdRes.unsettledArrearsPoints).toBe(0)
    expect(fdRes.lines.map((l) => [l.tier, l.grossCoveredPoints])).toEqual([
      ['trial', 300],
      ['local_wallet', 300],
    ])
  })

  it('gates worker to reserve_only on frozen or capped trial pool while keeping Frontdesk available & exposing policyMeta v2 fields', () => {
    const baseSnap: LaneQuotaAccountSnapshot = {
      payerType: 'personal',
      totalBalanceCredits: 0,
      overageMode: 'metered_overage',
      minCreditsToContinue: 100,
      projectQuotaBlocked: false,
      projectQuotaStatus: 'normal',
      monthlyPassTokensTotal: 100_000,
      monthlyPassTokensUsed: 0,
      effectiveIncludedTokens: 0,
      nonPassBillableTokens: 0,
      hardCapTokens: null,
      billableTokens: 0,
      memberMonthlyTokenLimit: null,
      memberMonthlyTokensUsed: 0,
      pools: [
        {
          poolId: 'sub_trial_alt',
          planKind: 'trial_welcome',
          unit: 'points',
          totalAmount: 1000,
          usedAmount: 100,
          remainingAmount: 900,
          workerPoolCapAmount: 100,
          workerPoolUsedAmount: 100,
          workerFrozenReason: 'alt_account_fingerprint_collision',
        },
      ],
    }

    const wkDec = evaluateLaneQuota(baseSnap, 'worker', DEFAULT_LANE_QUOTA_POLICY)
    expect(wkDec.allowed).toBe(false)
    expect(wkDec.state).toBe('reserve_only')
    expect(wkDec.reason).toBe('trial_worker_frozen')

    const fdDec = evaluateLaneQuota(baseSnap, 'frontdesk', DEFAULT_LANE_QUOTA_POLICY)
    expect(fdDec.allowed).toBe(true)
    expect(fdDec.state).toBe('available')

    const summary = buildLaneQuotaSummary(baseSnap, DEFAULT_LANE_QUOTA_POLICY, 'active_plan_snapshot')
    expect(summary.workerQuotaState).toBe('reserve_only')
    expect(summary.policyMeta.source).toBe('active_plan_snapshot')
    expect(summary.policyMeta.reserveEffortLevel).toBe('medium')
    expect(summary.policyMeta.reserveEffortApplyStrategy).toBe('prompt_only_no_respawn')
    expect(summary.policyMeta.messages.frontdeskUpgradeAdvisorNote).toBeTruthy()

    // Validate normalized BillingSnapshot v2.0 schema round-trip
    const parsedSnap = BillingSnapshotSchema.parse({
      schemaVersion: '2.0',
      authorityMode: 'standalone',
      appId: 'bid-delivery-v1',
      subject: 'loc_user_1',
      billingAccountId: 'bac_p_1',
      payerType: 'personal',
      wallet: {
        localBalancePoints: 1000,
        platformBalancePoints: 0,
        effectiveTotalBalancePoints: 1000,
        heldPoints: 0,
        autoPlatformOverflow: true,
      },
      pools: [],
      activePlan: null,
      entitlements: {
        planId: null,
        planName: null,
        isOperator: false,
        values: { collaborationModes: ['teamwork'] },
        sources: { collaborationModes: 'default' },
        upgradePathByFeature: {},
      },
      syncMeta: {
        fetchedAt: new Date().toISOString(),
        staleAfterAt: new Date(Date.now() + 15_000).toISOString(),
        degraded: false,
        authoritativeSource: 'local_pg',
      },
    })
    expect(parsedSnap.pointsPerYuan).toBe(100)
  })
})
