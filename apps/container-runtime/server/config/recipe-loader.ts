import { z } from 'zod'
import {
  BillingModeSchema,
  ContainerDefinitionSchema,
  MonthlyPlanDefinitionSchema,
  PLATFORM_CAPABILITY_CATALOG,
  UsageQuotaPolicySchema,
  validateContainerManifest,
  type CapabilityCatalog,
  type ContainerDefinition,
  type UsageQuotaPolicy,
} from '@agentrouter-top/container-protocol'
import * as builtInRecipes from '@agentrouter-top/container-protocol/recipes'
import {
  attachRuntimeEntitlementsConfig,
  buildRuntimeEntitlementsConfig,
  extractRawPlanEntitlementOverlays,
  type RawMonthlyPlanOverlay,
} from '../domains/billing/entitlements-service.ts'
import {
  parseModelTierOverridesEnv,
  parseModelTierWeightsEnv,
} from '../domains/billing/model-tier-metering.ts'
import { parseOptionalEnvBoolean, parseOptionalEnvInt } from './env-helpers.ts'
import type { EnvMap } from './types.ts'

export const DEFAULT_GENERIC_CONTAINER: ContainerDefinition = ContainerDefinitionSchema.parse({
  id: 'generic-workspace-v1',
  version: '1.0.0',
  name: 'Generic Business Container',
  description: 'Domain-agnostic Business Container with frontdoor, sandbox, collab channel, and credit billing.',
  branding: {
    title: 'Business Container',
    subtitle: 'Declarative customer workspace & Agent Bridge runtime',
    accentColor: '#2563eb',
    locale: 'en-US',
  },
  primitives: [
    { id: 'frontdoor', enabled: true, tier: 'starter', config: {} },
    { id: 'sandbox_storage', enabled: true, tier: 'standard', config: {} },
    { id: 'collab_channel', enabled: true, tier: 'standard', config: {} },
    { id: 'billing_credits', enabled: true, tier: 'standard', config: {} },
    { id: 'model_compute', enabled: false, tier: 'payg', config: {} },
  ],
  intake: {
    fields: [],
    vaultMount: { enabled: true, profileType: 'default', label: 'Vault', required: false },
  },
  stages: [],
  pricingPolicy: {
    currency: 'CNY',
    creditsPerYuan: 100,
    holdOnApprovalGate: true,
    settleOnDeliverablePublish: true,
    starterGrantCredits: 0,
    tiers: [],
  },
})

function getBuiltInRecipeMap(): Map<string, ContainerDefinition> {
  const map = new Map<string, ContainerDefinition>()
  map.set(DEFAULT_GENERIC_CONTAINER.id, DEFAULT_GENERIC_CONTAINER)
  map.set('generic', DEFAULT_GENERIC_CONTAINER)
  map.set('default', DEFAULT_GENERIC_CONTAINER)

  for (const candidate of Object.values(builtInRecipes)) {
    const parsed = ContainerDefinitionSchema.safeParse(candidate)
    if (parsed.success) {
      map.set(parsed.data.id, parsed.data)
    }
  }
  return map
}

function applyBrandEnvOverrides(
  definition: ContainerDefinition,
  env: EnvMap,
): ContainerDefinition {
  const title = env.CONTAINER_BRAND_TITLE?.trim()
  const subtitle = env.CONTAINER_BRAND_SUBTITLE?.trim()
  const welcomeCopy = env.CONTAINER_BRAND_WELCOME_COPY?.trim()
  const accentColor = env.CONTAINER_BRAND_ACCENT_COLOR?.trim()
  if (!title && !subtitle && !welcomeCopy && !accentColor) return definition

  return ContainerDefinitionSchema.parse({
    ...definition,
    ...(title ? { name: title } : {}),
    branding: {
      ...definition.branding,
      ...(title ? { title } : {}),
      ...(subtitle ? { subtitle } : {}),
      ...(welcomeCopy ? { welcomeCopy } : {}),
      ...(accentColor ? { accentColor } : {}),
    },
    ...(title && definition.metadata && typeof definition.metadata === 'object'
      ? { metadata: { ...definition.metadata, brandName: title } }
      : {}),
  })
}

function applyBillingAndQuotaEnvOverrides(
  definition: ContainerDefinition,
  env: EnvMap,
  planOverlaysById?: Map<string, RawMonthlyPlanOverlay>,
): ContainerDefinition {
  const quotaKeys = [
    'USAGE_QUOTA_ENABLED',
    'USAGE_QUOTA_INCLUDED_TOKENS',
    'USAGE_QUOTA_WARN_PERCENT',
    'USAGE_QUOTA_OVERAGE_MODE',
    'USAGE_QUOTA_HARD_CAP_TOKENS',
    'USAGE_QUOTA_OVERAGE_UNIT_TOKENS',
    'USAGE_QUOTA_OVERAGE_CREDITS_PER_UNIT',
    'USAGE_QUOTA_MIN_CREDITS_TO_CONTINUE',
    'USAGE_QUOTA_CACHE_READ_WEIGHT_BPS',
    'USAGE_QUOTA_OUTPUT_WEIGHT_BPS',
    'USAGE_QUOTA_MODEL_TIER_WEIGHTS_JSON',
    'USAGE_QUOTA_MODEL_TIER_OVERRIDES_JSON',
    'USAGE_QUOTA_WAIVE_FLAT_REVISION_FEE',
    'USAGE_QUOTA_HARD_CAP_MESSAGE',
  ] as const

  const billingKeys = [
    'BILLING_MODE',
    'MONTHLY_PLANS_JSON',
    'STARTER_GRANT_CREDITS',
    'ALLOW_ORGANIZATION_BILLING',
  ] as const

  const hasQuotaOverride = quotaKeys.some((k) => env[k] !== undefined && env[k]!.trim().length > 0)
  const hasBillingOverride = billingKeys.some(
    (k) => env[k] !== undefined && env[k]!.trim().length > 0,
  )
  if (!hasQuotaOverride && !hasBillingOverride) return definition

  const billingEnabled = definition.primitives.some((p) => p.id === 'billing_credits' && p.enabled)
  const nextPricingPolicy: Record<string, unknown> = {
    ...(definition.pricingPolicy ?? {
      holdOnApprovalGate: billingEnabled,
      settleOnDeliverablePublish: billingEnabled,
    }),
  }

  const billingModeRaw = env.BILLING_MODE?.trim()
  if (billingModeRaw) {
    nextPricingPolicy.billingMode = BillingModeSchema.parse(billingModeRaw)
  }

  const starterGrantOverride = parseOptionalEnvInt(env, 'STARTER_GRANT_CREDITS')
  if (starterGrantOverride !== undefined) {
    if (starterGrantOverride < 0) {
      throw new Error(`Invalid STARTER_GRANT_CREDITS="${starterGrantOverride}" (must be >= 0)`)
    }
    nextPricingPolicy.starterGrantCredits = starterGrantOverride
  }

  const allowOrgOverride = parseOptionalEnvBoolean(env, 'ALLOW_ORGANIZATION_BILLING')
  if (allowOrgOverride !== undefined) {
    nextPricingPolicy.allowOrganizationBilling = allowOrgOverride
  }

  const monthlyPlansRaw = env.MONTHLY_PLANS_JSON?.trim()
  if (monthlyPlansRaw) {
    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(monthlyPlansRaw)
    } catch (err) {
      throw new Error(
        `Invalid MONTHLY_PLANS_JSON: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    const { plansForSchema, overlaysByPlanId } = extractRawPlanEntitlementOverlays(parsedJson)
    nextPricingPolicy.monthlyPlans = z.array(MonthlyPlanDefinitionSchema).parse(plansForSchema)
    if (planOverlaysById) {
      planOverlaysById.clear()
      for (const [planId, overlay] of overlaysByPlanId.entries()) {
        planOverlaysById.set(planId, overlay)
      }
    }
  }

  if (hasQuotaOverride) {
    const enabledOverride = parseOptionalEnvBoolean(env, 'USAGE_QUOTA_ENABLED')
    const baseQuota = definition.pricingPolicy?.usageQuota

    if (!(enabledOverride === false && !baseQuota)) {
      const includedOverride = parseOptionalEnvInt(env, 'USAGE_QUOTA_INCLUDED_TOKENS')
      const warnPercentOverride = parseOptionalEnvInt(env, 'USAGE_QUOTA_WARN_PERCENT')
      const overageModeOverride = env.USAGE_QUOTA_OVERAGE_MODE?.trim() || undefined
      const rawHardCap = env.USAGE_QUOTA_HARD_CAP_TOKENS?.trim()
      let hardCapOverride: number | null | undefined = undefined
      if (rawHardCap) {
        if (rawHardCap === 'none' || rawHardCap === 'null') {
          hardCapOverride = null
        } else {
          hardCapOverride = parseOptionalEnvInt(env, 'USAGE_QUOTA_HARD_CAP_TOKENS')
        }
      }
      const overageUnitOverride = parseOptionalEnvInt(env, 'USAGE_QUOTA_OVERAGE_UNIT_TOKENS')
      const overageCreditsOverride = parseOptionalEnvInt(env, 'USAGE_QUOTA_OVERAGE_CREDITS_PER_UNIT')
      const minCreditsOverride = parseOptionalEnvInt(env, 'USAGE_QUOTA_MIN_CREDITS_TO_CONTINUE')
      const cacheWeightOverride = parseOptionalEnvInt(env, 'USAGE_QUOTA_CACHE_READ_WEIGHT_BPS')
      const outputWeightOverride = parseOptionalEnvInt(env, 'USAGE_QUOTA_OUTPUT_WEIGHT_BPS')
      const modelTierWeightsOverride = parseModelTierWeightsEnv(
        env.USAGE_QUOTA_MODEL_TIER_WEIGHTS_JSON,
      )
      const modelTierOverridesEnv = parseModelTierOverridesEnv(
        env.USAGE_QUOTA_MODEL_TIER_OVERRIDES_JSON,
      )
      const waiveFlatOverride = parseOptionalEnvBoolean(env, 'USAGE_QUOTA_WAIVE_FLAT_REVISION_FEE')
      const hardCapMessageOverride = env.USAGE_QUOTA_HARD_CAP_MESSAGE?.trim()

      const nextOverageMode = overageModeOverride ?? baseQuota?.overageMode ?? 'hard_stop'

      const mergedRaw: Record<string, unknown> = {
        ...(baseQuota ?? {}),
        ...(enabledOverride !== undefined ? { enabled: enabledOverride } : {}),
        ...(includedOverride !== undefined ? { includedTokensPerProject: includedOverride } : {}),
        ...(warnPercentOverride !== undefined ? { warnAtPercent: warnPercentOverride } : {}),
        ...(overageModeOverride !== undefined ? { overageMode: overageModeOverride } : {}),
        ...(overageUnitOverride !== undefined ? { overageUnitTokens: overageUnitOverride } : {}),
        ...(overageCreditsOverride !== undefined
          ? { overageCreditsPerUnit: overageCreditsOverride }
          : {}),
        ...(minCreditsOverride !== undefined ? { minCreditsToContinue: minCreditsOverride } : {}),
        ...(cacheWeightOverride !== undefined ? { cacheReadWeightBps: cacheWeightOverride } : {}),
        ...(outputWeightOverride !== undefined ? { outputWeightBps: outputWeightOverride } : {}),
        ...(modelTierWeightsOverride !== undefined
          ? {
              modelTierWeightsBps: {
                ...(baseQuota?.modelTierWeightsBps ?? {}),
                ...modelTierWeightsOverride,
              },
            }
          : {}),
        ...(modelTierOverridesEnv !== undefined
          ? {
              modelTierOverrides: {
                ...(baseQuota?.modelTierOverrides ?? {}),
                ...modelTierOverridesEnv,
              },
            }
          : {}),
        ...(waiveFlatOverride !== undefined
          ? { waiveFlatRevisionFeeInOverage: waiveFlatOverride }
          : {}),
        ...(hardCapMessageOverride ? { hardCapMessage: hardCapMessageOverride } : {}),
      }

      if (hardCapOverride === null) {
        delete mergedRaw.hardCapTokensPerProject
      } else if (hardCapOverride !== undefined) {
        mergedRaw.hardCapTokensPerProject = hardCapOverride
      } else if (nextOverageMode === 'hard_stop' && overageModeOverride === 'hard_stop') {
        // Switching an existing metered_overage recipe to hard_stop via env clears stale metered hardCap
        delete mergedRaw.hardCapTokensPerProject
      }

      const parsedQuota: UsageQuotaPolicy = UsageQuotaPolicySchema.parse(mergedRaw)
      nextPricingPolicy.usageQuota = parsedQuota
    }
  }

  return ContainerDefinitionSchema.parse({
    ...definition,
    pricingPolicy: nextPricingPolicy,
  })
}

export function loadContainerDefinition(
  env: EnvMap = process.env,
  catalog: CapabilityCatalog = PLATFORM_CAPABILITY_CATALOG,
): ContainerDefinition {
  let definition: ContainerDefinition
  const recipeId = env.CONTAINER_RECIPE?.trim()
  const planOverlaysById = new Map<string, RawMonthlyPlanOverlay>()
  let rawDefinitionEntitlementDefinitions: unknown = undefined
  let rawDefinitionDefaultEntitlements: unknown = undefined

  if (env.CONTAINER_DEFINITION_JSON && env.CONTAINER_DEFINITION_JSON.trim().length > 0) {
    let raw: unknown
    try {
      raw = JSON.parse(env.CONTAINER_DEFINITION_JSON)
    } catch (err) {
      throw new Error(
        `Invalid CONTAINER_DEFINITION_JSON: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const rawObj = raw as Record<string, unknown>
      const rawPricing =
        rawObj.pricingPolicy &&
        typeof rawObj.pricingPolicy === 'object' &&
        !Array.isArray(rawObj.pricingPolicy)
          ? (rawObj.pricingPolicy as Record<string, unknown>)
          : null
      if (rawPricing) {
        if (rawPricing.entitlementDefinitions !== undefined) {
          rawDefinitionEntitlementDefinitions = rawPricing.entitlementDefinitions
        }
        if (rawPricing.defaultEntitlements !== undefined) {
          rawDefinitionDefaultEntitlements = rawPricing.defaultEntitlements
        }
        if (Array.isArray(rawPricing.monthlyPlans)) {
          const extracted = extractRawPlanEntitlementOverlays(rawPricing.monthlyPlans)
          for (const [planId, overlay] of extracted.overlaysByPlanId.entries()) {
            planOverlaysById.set(planId, overlay)
          }
          raw = {
            ...rawObj,
            pricingPolicy: {
              ...rawPricing,
              monthlyPlans: extracted.plansForSchema,
            },
          }
        }
      }
    }
    definition = ContainerDefinitionSchema.parse(raw)
    if (definition.agentProfile === undefined) {
      const builtIn = getBuiltInRecipeMap().get(definition.id)
      if (builtIn?.agentProfile) {
        definition = ContainerDefinitionSchema.parse({
          ...definition,
          agentProfile: builtIn.agentProfile,
        })
      }
    }
  } else if (!recipeId || recipeId === 'default' || recipeId === 'generic') {
    definition = DEFAULT_GENERIC_CONTAINER
  } else {
    const registry = getBuiltInRecipeMap()
    const found = registry.get(recipeId)
    if (!found) {
      const available = [...registry.keys()].sort().join(', ')
      throw new Error(
        `Unknown CONTAINER_RECIPE "${recipeId}". Available built-in recipes: ${available}`,
      )
    }
    definition = found
  }

  definition = applyBrandEnvOverrides(definition, env)
  definition = applyBillingAndQuotaEnvOverrides(definition, env, planOverlaysById)

  const validation = validateContainerManifest(definition, catalog)
  if (!validation.valid) {
    throw new Error(
      `Invalid ContainerDefinition "${definition.id}": ${validation.errors.join('; ')}`,
    )
  }

  const maxActiveProjectsRaw = parseOptionalEnvInt(env, 'MAX_ACTIVE_PROJECTS_PER_ACCOUNT')
  if (maxActiveProjectsRaw !== undefined && maxActiveProjectsRaw < 0) {
    throw new Error(
      `Invalid MAX_ACTIVE_PROJECTS_PER_ACCOUNT="${maxActiveProjectsRaw}" (must be >= 0)`,
    )
  }
  const entitlementsConfig = buildRuntimeEntitlementsConfig({
    container: definition,
    env,
    planOverlaysById,
    rawDefinitionEntitlementDefinitions,
    rawDefinitionDefaultEntitlements,
    maxActiveProjectsPerAccount: maxActiveProjectsRaw ?? 0,
  })
  attachRuntimeEntitlementsConfig(definition, entitlementsConfig)

  return definition
}
