import { describe, expect, it } from 'vitest'
import {
  EntitlementDefinitionSchema,
  EntitlementMapSchema,
  EntitlementPlanInputSchema,
  SubjectEntitlementOverridesSchema,
  evaluateEntitlement,
  findMinimumUnlockingPlan,
  normalizePlanEntitlements,
  resolveAccountEntitlements,
  type EntitlementDefinition,
  type EntitlementPlanInput,
} from '../src/index.ts'

const CUSTOM_DEFINITIONS: EntitlementDefinition[] = [
  {
    key: 'customExport4k',
    kind: 'boolean',
    label: '4K Ultra Export',
    description: 'Export deliverables in 4K lossless format',
    defaultValue: false,
  },
  {
    key: 'maxTeamSeats',
    kind: 'limit',
    label: 'Team Seats',
    description: 'Maximum collaborating seats (0 = unlimited)',
    defaultValue: 3,
    unit: 'seats',
  },
  {
    key: 'executionModes',
    kind: 'enum_set',
    label: 'Execution Modes',
    description: 'Available orchestration execution engines',
    defaultValue: ['standard'],
    valueLabels: {
      standard: 'Standard',
      turbo: 'Turbo Multi-Agent',
      dedicated: 'Dedicated Cluster',
    },
  },
  {
    key: 'maxActiveProjects',
    kind: 'limit',
    label: 'Active Projects',
    description: 'Maximum concurrent active projects (0 = unlimited)',
    defaultValue: 2,
    unit: 'projects',
  },
]

const CUSTOM_PLANS: EntitlementPlanInput[] = [
  {
    id: 'starter',
    label: 'Starter Plan',
    priceCredits: 9900,
    monthlyTokens: 100_000,
    tierOrder: 1,
    entitlements: {
      customExport4k: false,
      maxTeamSeats: 5,
      executionModes: ['standard'],
      maxActiveProjects: 4,
      privateKnowledgeDocs: true,
    },
  },
  {
    id: 'pro',
    label: 'Pro Plan',
    priceCredits: 29900,
    monthlyTokens: 500_000,
    tierOrder: 2,
    entitlements: {
      customExport4k: true,
      maxTeamSeats: 20,
      executionModes: ['standard', 'turbo'],
      maxActiveProjects: 10,
      privateKnowledgeDocs: true,
      customApiRate: 120,
    },
  },
  {
    id: 'enterprise',
    label: 'Enterprise Plan',
    priceCredits: 99900,
    monthlyTokens: 2_000_000,
    tierOrder: 3,
    entitlements: {
      customExport4k: true,
      maxTeamSeats: 0, // unlimited
      executionModes: ['standard', 'turbo', 'dedicated'],
      maxActiveProjects: 0, // unlimited
      privateKnowledgeDocs: true,
      customApiRate: 0, // unlimited
    },
  },
]

describe('Generic Plan Entitlements & Feature-Gate Protocol (`entitlements.ts`)', () => {
  it('validates arbitrary developer schemas and blocks prototype-pollution keys', () => {
    const parsedMap = EntitlementMapSchema.parse({
      customExport4k: true,
      maxTeamSeats: 10,
      executionModes: ['standard', 'turbo'],
      supportTier: 'priority',
    })
    expect(parsedMap.customExport4k).toBe(true)
    expect(parsedMap.maxTeamSeats).toBe(10)

    expect(() =>
      EntitlementDefinitionSchema.parse({
        key: 'badFlag',
        kind: 'boolean',
        label: 'Bad Flag',
        defaultValue: 'yes',
      }),
    ).toThrow()

    expect(() =>
      EntitlementDefinitionSchema.parse({
        key: 'badLimit',
        kind: 'limit',
        label: 'Bad Limit',
        defaultValue: -5,
      }),
    ).toThrow()

    expect(() =>
      EntitlementDefinitionSchema.parse({
        key: '__proto__',
        kind: 'boolean',
        label: 'Poison',
        defaultValue: true,
      }),
    ).toThrow()

    expect(() =>
      SubjectEntitlementOverridesSchema.parse(JSON.parse('{"__proto__":{"customExport4k":true}}')),
    ).toThrow()

    const legacyPlan = EntitlementPlanInputSchema.parse({
      id: 'legacy_pro',
      label: 'Legacy Pro',
      priceCredits: 19900,
      maxActiveProjects: 6,
    })
    expect(normalizePlanEntitlements(legacyPlan)).toEqual({ maxActiveProjects: 6 })
  })

  it('resolves entitlements across precedence layers (defaults -> plan -> envOverrides -> subjectOverrides)', () => {
    const freeResolved = resolveAccountEntitlements({
      plans: CUSTOM_PLANS,
      activePlanId: null,
      definitions: CUSTOM_DEFINITIONS,
      defaultEntitlements: {
        customApiRate: 30,
      },
    })

    expect(freeResolved.planId).toBeNull()
    expect(freeResolved.planName).toBeNull()
    expect(freeResolved.values).toMatchObject({
      customExport4k: false,
      maxTeamSeats: 3,
      executionModes: ['standard'],
      maxActiveProjects: 2,
      customApiRate: 30,
    })
    expect(freeResolved.sources.customExport4k).toBe('default')
    expect(freeResolved.sources.customApiRate).toBe('default')

    // Auto-computed cheapest unlocking plans
    expect(freeResolved.upgradePathByFeature.customExport4k).toMatchObject({
      planId: 'pro',
      planName: 'Pro Plan',
      value: true,
    })
    expect(freeResolved.upgradePathByFeature.privateKnowledgeDocs).toMatchObject({
      planId: 'starter',
      planName: 'Starter Plan',
      value: true,
    })
    expect(freeResolved.upgradePathByFeature.maxTeamSeats).toMatchObject({
      planId: 'starter',
      planName: 'Starter Plan',
      value: 5,
    })
    expect(freeResolved.upgradePathByFeature.executionModes?.byValue?.turbo).toMatchObject({
      planId: 'pro',
      planName: 'Pro Plan',
    })
    expect(freeResolved.upgradePathByFeature.executionModes?.byValue?.dedicated).toMatchObject({
      planId: 'enterprise',
      planName: 'Enterprise Plan',
    })

    // Plan + envOverrides + subjectOverrides precedence
    const vipResolved = resolveAccountEntitlements({
      plans: CUSTOM_PLANS,
      activePlanId: 'starter',
      definitions: CUSTOM_DEFINITIONS,
      defaultEntitlements: { customApiRate: 30 },
      envOverrides: { customExport4k: true, maxTeamSeats: 8 },
      subjectOverrides: { maxTeamSeats: 0, executionModes: ['standard', 'turbo'] },
    })

    expect(vipResolved.planId).toBe('starter')
    expect(vipResolved.planName).toBe('Starter Plan')
    expect(vipResolved.values.privateKnowledgeDocs).toBe(true)
    expect(vipResolved.sources.privateKnowledgeDocs).toBe('plan')
    expect(vipResolved.values.customExport4k).toBe(true)
    expect(vipResolved.sources.customExport4k).toBe('env_override')
    expect(vipResolved.values.maxTeamSeats).toBe(0)
    expect(vipResolved.sources.maxTeamSeats).toBe('subject_override')
    expect(vipResolved.values.executionModes).toEqual(['standard', 'turbo'])
    expect(vipResolved.sources.executionModes).toBe('subject_override')
  })

  it('evaluates boolean, numeric limit (0 = unlimited), enum_set, and auto-computes minimum unlocking plan', () => {
    const starterResolved = resolveAccountEntitlements({
      plans: CUSTOM_PLANS,
      activePlanId: 'starter',
      definitions: CUSTOM_DEFINITIONS,
    })

    // Boolean blocked -> auto suggests Pro
    const exportDecision = evaluateEntitlement(starterResolved, {
      key: 'customExport4k',
      plans: CUSTOM_PLANS,
      definitions: CUSTOM_DEFINITIONS,
    })
    expect(exportDecision).toMatchObject({
      allowed: false,
      reason: 'feature_disabled',
      key: 'customExport4k',
      currentValue: false,
      requiredValue: true,
      requiredPlanId: 'pro',
      requiredPlanName: 'Pro Plan',
      upgradeSuggested: true,
    })

    // Numeric limit allowed under cap, blocked at cap, and picks exact unlocking tier for high usage
    const seatAllowed = evaluateEntitlement(starterResolved, {
      key: 'maxTeamSeats',
      currentUsage: 4,
      plans: CUSTOM_PLANS,
      definitions: CUSTOM_DEFINITIONS,
    })
    expect(seatAllowed.allowed).toBe(true)
    expect(seatAllowed.reason).toBe('allowed')

    const seatBlocked = evaluateEntitlement(starterResolved, {
      key: 'maxTeamSeats',
      currentUsage: 5,
      plans: CUSTOM_PLANS,
      definitions: CUSTOM_DEFINITIONS,
    })
    expect(seatBlocked).toMatchObject({
      allowed: false,
      reason: 'limit_reached',
      currentValue: 5,
      requiredValue: 6,
      requiredPlanId: 'pro',
      requiredPlanName: 'Pro Plan',
      upgradeSuggested: true,
    })

    const seatNeedsEnterprise = evaluateEntitlement(starterResolved, {
      key: 'maxTeamSeats',
      currentUsage: 25,
      plans: CUSTOM_PLANS,
      definitions: CUSTOM_DEFINITIONS,
    })
    expect(seatNeedsEnterprise).toMatchObject({
      allowed: false,
      reason: 'limit_reached',
      requiredPlanId: 'enterprise',
      requiredPlanName: 'Enterprise Plan',
      upgradeSuggested: true,
    })

    // Enum-set checks both using precomputed upgradePathByFeature (no plans passed) and full plans
    const turboBlocked = evaluateEntitlement(starterResolved, {
      key: 'executionModes',
      requestedValue: 'turbo',
    })
    expect(turboBlocked).toMatchObject({
      allowed: false,
      reason: 'value_not_included',
      requiredValue: 'turbo',
      requiredPlanId: 'pro',
      requiredPlanName: 'Pro Plan',
      upgradeSuggested: true,
    })

    const dedicatedBlocked = evaluateEntitlement(starterResolved, {
      key: 'executionModes',
      requestedValue: 'dedicated',
    })
    expect(dedicatedBlocked).toMatchObject({
      allowed: false,
      reason: 'value_not_included',
      requiredPlanId: 'enterprise',
      requiredPlanName: 'Enterprise Plan',
      upgradeSuggested: true,
    })

    // Enterprise unlimited (0) allows arbitrarily high usage
    const enterpriseResolved = resolveAccountEntitlements({
      plans: CUSTOM_PLANS,
      activePlanId: 'enterprise',
      definitions: CUSTOM_DEFINITIONS,
    })
    const unlimitedCheck = evaluateEntitlement(enterpriseResolved, {
      key: 'maxTeamSeats',
      currentUsage: 9999,
      definitions: CUSTOM_DEFINITIONS,
    })
    expect(unlimitedCheck.allowed).toBe(true)
    expect(unlimitedCheck.reason).toBe('allowed')
    expect(enterpriseResolved.upgradePathByFeature.maxTeamSeats).toBeUndefined()
  })

  it('finds cheapest unlocking plan regardless of input array order and grants operator exemption', () => {
    const shuffledPlans = [CUSTOM_PLANS[2]!, CUSTOM_PLANS[0]!, CUSTOM_PLANS[1]!]
    const cheapest4k = findMinimumUnlockingPlan(shuffledPlans, 'customExport4k', true)
    expect(cheapest4k).toMatchObject({
      planId: 'pro',
      planName: 'Pro Plan',
      priceCredits: 29900,
    })

    const cheapestDedicated = findMinimumUnlockingPlan(shuffledPlans, 'executionModes', 'dedicated')
    expect(cheapestDedicated).toMatchObject({
      planId: 'enterprise',
      planName: 'Enterprise Plan',
    })

    // Operator is always exempt with upgradeSuggested=false
    const opResolved = resolveAccountEntitlements({
      plans: CUSTOM_PLANS,
      activePlanId: null,
      definitions: CUSTOM_DEFINITIONS,
      isOperator: true,
    })
    expect(opResolved.isOperator).toBe(true)
    expect(opResolved.upgradePathByFeature).toEqual({})

    const opMode = evaluateEntitlement(opResolved, {
      key: 'executionModes',
      requestedValue: 'dedicated',
      plans: CUSTOM_PLANS,
    })
    expect(opMode).toMatchObject({
      allowed: true,
      reason: 'operator_exempt',
      requiredPlanId: null,
      upgradeSuggested: false,
    })

    const opLimit = evaluateEntitlement(opResolved, {
      key: 'maxTeamSeats',
      currentUsage: 500,
      plans: CUSTOM_PLANS,
    })
    expect(opLimit).toMatchObject({
      allowed: true,
      reason: 'operator_exempt',
      upgradeSuggested: false,
    })
  })
})
