import { z } from 'zod'
import {
  EntitlementDefinitionSchema,
  EntitlementMapSchema,
  SubjectEntitlementOverridesSchema,
  normalizePlanEntitlements,
  type ContainerDefinition,
  type EntitlementDefinition,
  type EntitlementMap,
} from '@agentrouter-top/container-protocol'
import { loadDeclarativePlanCatalog } from '../plan-catalog-repo.ts'
import {
  BASELINE_DEFAULT_ENTITLEMENTS,
  BASELINE_ENTITLEMENT_DEFINITIONS,
  RECIPE_ENTITLEMENT_PRESETS,
  cloneMap,
  cloneValue,
  type NormalizedMonthlyPlan,
  type RawMonthlyPlanOverlay,
  type RuntimeEntitlementsConfig,
} from './types-and-presets.ts'

// Non-enumerable WeakMap keeps `RuntimeEntitlementsConfig` (including private `subjectOverrides`)
// attached to a `ContainerDefinition` instance without EVER leaking into `JSON.stringify(container)`.
const attachedConfigByContainer = new WeakMap<ContainerDefinition, RuntimeEntitlementsConfig>()

export function attachRuntimeEntitlementsConfig(
  container: ContainerDefinition,
  config: RuntimeEntitlementsConfig,
): void {
  attachedConfigByContainer.set(container, config)
}

export function getAttachedRuntimeEntitlementsConfig(
  container: ContainerDefinition,
): RuntimeEntitlementsConfig | null {
  return attachedConfigByContainer.get(container) ?? null
}

function parseJsonEnv<T>(
  env: Record<string, string | undefined>,
  envKey: string,
  schema: z.ZodType<T>,
): T | undefined {
  const raw = env[envKey]?.trim()
  if (!raw) return undefined
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(raw)
  } catch (err) {
    throw new Error(`Invalid ${envKey}: ${err instanceof Error ? err.message : String(err)}`)
  }
  try {
    return schema.parse(parsedJson)
  } catch (err) {
    throw new Error(`Invalid ${envKey}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function mergeDefinitions(
  lists: Array<readonly EntitlementDefinition[] | undefined>,
): EntitlementDefinition[] {
  const byKey = new Map<string, EntitlementDefinition>()
  for (const list of lists) {
    if (!list) continue
    for (const def of list) {
      byKey.set(def.key, {
        ...def,
        defaultValue: cloneValue(def.defaultValue),
        ...(def.valueLabels ? { valueLabels: { ...def.valueLabels } } : {}),
      })
    }
  }
  return [...byKey.values()]
}

export function buildRuntimeEntitlementsConfig(options: {
  container: ContainerDefinition
  env?: Record<string, string | undefined>
  planOverlaysById?: ReadonlyMap<string, RawMonthlyPlanOverlay>
  rawDefinitionEntitlementDefinitions?: unknown
  rawDefinitionDefaultEntitlements?: unknown
  maxActiveProjectsPerAccount?: number
}): RuntimeEntitlementsConfig {
  const env = options.env ?? {}
  const preset = RECIPE_ENTITLEMENT_PRESETS[options.container.id]

  const defFromRawContainer =
    options.rawDefinitionEntitlementDefinitions !== undefined
      ? z.array(EntitlementDefinitionSchema).parse(options.rawDefinitionEntitlementDefinitions)
      : undefined
  const defaultsFromRawContainer =
    options.rawDefinitionDefaultEntitlements !== undefined
      ? EntitlementMapSchema.parse(options.rawDefinitionDefaultEntitlements)
      : undefined

  const envDefinitions = parseJsonEnv(
    env,
    'ENTITLEMENT_DEFINITIONS_JSON',
    z.array(EntitlementDefinitionSchema),
  )
  const envDefaultEntitlements = parseJsonEnv(
    env,
    'DEFAULT_ENTITLEMENTS_JSON',
    EntitlementMapSchema,
  )
  const envOverrides =
    parseJsonEnv(env, 'ENV_ENTITLEMENTS_OVERRIDES_JSON', EntitlementMapSchema) ?? {}
  const subjectOverrides =
    parseJsonEnv(env, 'PLAN_ENTITLEMENTS_OVERRIDES_JSON', SubjectEntitlementOverridesSchema) ?? {}

  const plans: NormalizedMonthlyPlan[] = (options.container.pricingPolicy?.monthlyPlans ?? []).map(
    (plan) => {
      const overlay = options.planOverlaysById?.get(plan.id)
      const normalizedEntitlements = normalizePlanEntitlements({
        ...plan,
        ...(overlay?.entitlements ? { entitlements: overlay.entitlements } : {}),
        ...(overlay?.tierOrder !== undefined ? { tierOrder: overlay.tierOrder } : {}),
      })
      return {
        ...plan,
        entitlements: normalizedEntitlements,
        featureHighlights: overlay?.featureHighlights ? [...overlay.featureHighlights] : [],
        ...(overlay?.tierOrder !== undefined ? { tierOrder: overlay.tierOrder } : {}),
        ...(overlay?.scope ? { scope: overlay.scope } : {}),
        ...(overlay?.planKind ? { planKind: overlay.planKind } : {}),
        ...(overlay?.resetPolicy ? { resetPolicy: overlay.resetPolicy } : {}),
        ...(overlay?.poolPoints !== undefined ? { poolPoints: overlay.poolPoints } : {}),
        ...(overlay?.workerPoolCapPoints !== undefined
          ? { workerPoolCapPoints: overlay.workerPoolCapPoints }
          : {}),
        ...(overlay?.billingCycleDays !== undefined
          ? { billingCycleDays: overlay.billingCycleDays }
          : {}),
        ...(overlay?.laneQuotaPolicy ? { laneQuotaPolicy: overlay.laneQuotaPolicy } : {}),
        ...(overlay?.visibleOnPricingPage !== undefined
          ? { visibleOnPricingPage: overlay.visibleOnPricingPage }
          : {}),
      }
    },
  )

  const planCatalog = loadDeclarativePlanCatalog({
    env,
    legacyPlans: options.container.pricingPolicy?.monthlyPlans ?? [],
    overlaysByPlanId: options.planOverlaysById,
  })

  const envMaxActiveProjects = Math.max(0, Math.floor(options.maxActiveProjectsPerAccount ?? 0))

  const definitions = mergeDefinitions([
    BASELINE_ENTITLEMENT_DEFINITIONS,
    preset?.definitions,
    defFromRawContainer,
    envDefinitions,
  ])

  const defaultEntitlements: EntitlementMap = cloneMap(BASELINE_DEFAULT_ENTITLEMENTS)
  for (const def of definitions) {
    defaultEntitlements[def.key] = cloneValue(def.defaultValue)
  }
  if (preset?.defaultEntitlements) {
    Object.assign(defaultEntitlements, cloneMap(preset.defaultEntitlements))
  }
  if (defaultsFromRawContainer) {
    Object.assign(defaultEntitlements, cloneMap(defaultsFromRawContainer))
  }
  if (envMaxActiveProjects > 0) {
    defaultEntitlements.maxActiveProjects = envMaxActiveProjects
  }
  if (envDefaultEntitlements) {
    Object.assign(defaultEntitlements, cloneMap(envDefaultEntitlements))
  }

  return {
    plans,
    planCatalog,
    definitions,
    defaultEntitlements,
    envOverrides,
    subjectOverrides,
  }
}
