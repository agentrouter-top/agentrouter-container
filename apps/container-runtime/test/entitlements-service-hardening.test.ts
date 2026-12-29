import type { Pool } from 'pg'
import { describe, expect, it } from 'vitest'
import type { ContainerDefinition } from '@agentrouter-top/container-protocol'
import {
  EntitlementsService,
  buildRuntimeEntitlementsConfig,
  type RawMonthlyPlanOverlay,
} from '../server/domains/billing/entitlements-service.ts'

function createMockPool(): Pool {
  return {
    query: async () => ({ rows: [], rowCount: 0 }),
  } as unknown as Pool
}

function createContainerWithPlans(
  plans: Array<{ id: string; label: string; priceCredits: number; monthlyTokens: number }>,
): ContainerDefinition {
  return {
    id: 'bid-delivery-v1',
    name: 'Test Container',
    description: 'Entitlements hardening test container',
    pricingPolicy: {
      currency: 'CNY',
      billingMode: 'outcome_hybrid',
      monthlyPlans: plans.map((p) => ({
        ...p,
        waiveOutcomeFee: false,
        allowImmediateUpload: true,
        summary: p.label,
      })),
    },
  } as unknown as ContainerDefinition
}

describe('EntitlementsService hardening (hidden plans, visible upgrades, null cache overrides)', () => {
  it('preserves active hidden/grandfathered plan entitlements without snapshot while computing upgrades strictly against visible plans', async () => {
    const container = createContainerWithPlans([
      {
        id: 'legacy_vip_hidden',
        label: 'Legacy VIP (Retired)',
        priceCredits: 50,
        monthlyTokens: 1_000_000,
      },
      {
        id: 'starter_visible',
        label: 'Starter',
        priceCredits: 99,
        monthlyTokens: 1_000_000,
      },
      {
        id: 'pro_visible',
        label: 'Pro',
        priceCredits: 299,
        monthlyTokens: 5_000_000,
      },
      {
        id: 'hidden_ultra',
        label: 'Internal Ultra (Hidden)',
        priceCredits: 100,
        monthlyTokens: 10_000_000,
      },
    ])

    const overlays = new Map<string, RawMonthlyPlanOverlay>([
      [
        'legacy_vip_hidden',
        {
          visibleOnPricingPage: false,
          tierOrder: 1,
          entitlements: {
            liveTeamBoard: true,
            maxActiveProjects: 7,
            collaborationModes: ['teamwork'],
          },
        },
      ],
      [
        'starter_visible',
        {
          visibleOnPricingPage: true,
          tierOrder: 1,
          entitlements: {
            liveTeamBoard: false,
            maxActiveProjects: 2,
            collaborationModes: ['teamwork'],
          },
        },
      ],
      [
        'pro_visible',
        {
          visibleOnPricingPage: true,
          tierOrder: 2,
          entitlements: {
            liveTeamBoard: true,
            maxActiveProjects: 20,
            collaborationModes: ['teamwork', 'swarm'],
          },
        },
      ],
      [
        'hidden_ultra',
        {
          visibleOnPricingPage: false,
          tierOrder: 3,
          entitlements: {
            liveTeamBoard: true,
            maxActiveProjects: 50,
            collaborationModes: ['teamwork', 'swarm'],
          },
        },
      ],
    ])

    const config = buildRuntimeEntitlementsConfig({
      container,
      planOverlaysById: overlays,
    })
    const service = new EntitlementsService({
      pool: createMockPool(),
      container,
      entitlementsConfig: config,
    })

    // Active subscriber on retired/hidden plan with NO plan_snapshot.entitlements
    const resolved = await service.resolveForSubject({
      subject: 'sub_legacy_1',
      activePlanOverride: {
        planId: 'legacy_vip_hidden',
        planLabel: 'Legacy VIP (Retired)',
        entitlementsSnapshot: null,
      },
    })

    expect(resolved.planId).toBe('legacy_vip_hidden')
    expect(resolved.values.liveTeamBoard).toBe(true)
    expect(resolved.values.maxActiveProjects).toBe(7)
    // Upgrade suggestion for swarm must point to visible pro_visible, NEVER cheaper hidden_ultra!
    expect(resolved.upgradePathByFeature.collaborationModes?.byValue?.swarm?.planId).toBe(
      'pro_visible',
    )
    for (const target of Object.values(resolved.upgradePathByFeature)) {
      expect(target.planId).not.toBe('hidden_ultra')
      expect(target.planId).not.toBe('legacy_vip_hidden')
    }
  })

  it('never recommends hidden plans (visibleOnPricingPage: false) in evaluateForSubject()', async () => {
    const container = createContainerWithPlans([
      {
        id: 'hidden_promo',
        label: 'Retired Internal Promo',
        priceCredits: 10,
        monthlyTokens: 5_000_000,
      },
      {
        id: 'visible_pro',
        label: 'Pro Plan',
        priceCredits: 299,
        monthlyTokens: 5_000_000,
      },
    ])

    const overlays = new Map<string, RawMonthlyPlanOverlay>([
      [
        'hidden_promo',
        {
          visibleOnPricingPage: false,
          tierOrder: 1,
          entitlements: {
            liveTeamBoard: true,
            collaborationModes: ['teamwork', 'swarm'],
            maxActiveProjects: 50,
          },
        },
      ],
      [
        'visible_pro',
        {
          visibleOnPricingPage: true,
          tierOrder: 2,
          entitlements: {
            liveTeamBoard: true,
            collaborationModes: ['teamwork', 'swarm'],
            maxActiveProjects: 15,
          },
        },
      ],
    ])

    const config = buildRuntimeEntitlementsConfig({
      container,
      planOverlaysById: overlays,
    })
    const service = new EntitlementsService({
      pool: createMockPool(),
      container,
      entitlementsConfig: config,
    })

    const boardEval = await service.evaluateForSubject({
      subject: 'sub_free_user',
      activePlanOverride: null,
      key: 'liveTeamBoard',
      requestedValue: true,
    })
    expect(boardEval.decision.allowed).toBe(false)
    expect(boardEval.decision.requiredPlanId).toBe('visible_pro')
    expect(boardEval.decision.requiredPlanName).toBe('Pro Plan')

    const swarmEval = await service.evaluateForSubject({
      subject: 'sub_free_user',
      activePlanOverride: null,
      key: 'collaborationModes',
      requestedValue: 'swarm',
    })
    expect(swarmEval.decision.allowed).toBe(false)
    expect(swarmEval.decision.requiredPlanId).toBe('visible_pro')
    expect(swarmEval.decision.requiredPlanName).toBe('Pro Plan')
  })

  it('respects explicit null entries in activePlanOverridesByKey without re-invoking activePlanResolver', async () => {
    const container = createContainerWithPlans([
      {
        id: 'visible_pro',
        label: 'Pro Plan',
        priceCredits: 299,
        monthlyTokens: 5_000_000,
      },
    ])
    const overlays = new Map<string, RawMonthlyPlanOverlay>([
      [
        'visible_pro',
        {
          visibleOnPricingPage: true,
          tierOrder: 2,
          entitlements: {
            liveTeamBoard: true,
            collaborationModes: ['teamwork', 'swarm'],
          },
        },
      ],
    ])
    const config = buildRuntimeEntitlementsConfig({
      container,
      planOverlaysById: overlays,
    })
    const service = new EntitlementsService({
      pool: createMockPool(),
      container,
      entitlementsConfig: config,
    })

    const resolverCalls: string[] = []
    service.setActivePlanResolver(async ({ subject }) => {
      resolverCalls.push(subject)
      return null
    })

    const overrides = new Map<
      string,
      { planId: string; planLabel: string } | null
    >([
      ['sub_free::acc_1', null],
      ['sub_pro::acc_2', { planId: 'visible_pro', planLabel: 'Pro Plan' }],
    ])

    const enriched = await service.attachRuntimeEntitlementsToProjects(
      [
        {
          id: 'p1',
          subject: 'sub_free',
          billingAccountId: 'acc_1',
          usageSummary: {
            laneQuota: {
              policyMeta: {
                reserveEffortLevel: 'medium',
                reserveEffortApplyStrategy: 'prompt_only_no_respawn',
              },
            },
          },
        },
        {
          id: 'p2',
          subject: 'sub_free',
          billingAccountId: 'acc_1',
          usageSummary: {
            laneQuota: {
              policyMeta: {
                reserveEffortLevel: 'low',
                reserveEffortApplyStrategy: 'prompt_only_no_respawn',
              },
            },
          },
        },
        {
          id: 'p3',
          subject: 'sub_pro',
          billingAccountId: 'acc_2',
        },
        {
          id: 'p4',
          subject: 'sub_uncached',
          billingAccountId: 'acc_3',
        },
      ],
      { reserveEffortLevel: 'medium', reserveEffortApplyStrategy: 'prompt_only_no_respawn' },
      createMockPool(),
      overrides,
    )

    // Explicit `null` for sub_free::acc_1 must skip activePlanResolver on BOTH projects (even across distinct policyMeta cache keys)!
    expect(resolverCalls).toEqual(['sub_uncached'])
    expect(enriched[0]!.runtimeEntitlements.liveTeamBoard).toBe(false)
    expect(enriched[1]!.runtimeEntitlements.liveTeamBoard).toBe(false)
    expect(enriched[2]!.runtimeEntitlements.liveTeamBoard).toBe(true)
    expect(enriched[2]!.runtimeEntitlements.collaborationModes).toContain('swarm')
    expect(enriched[3]!.runtimeEntitlements.liveTeamBoard).toBe(false)
  })
})
