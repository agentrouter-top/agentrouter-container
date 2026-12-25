// Generic, declarative, developer-customizable Plan Entitlements & Feature-Gate Protocol.
// Strictly domain-agnostic: zero vertical or product-specific feature keys or plan names.
// Any developer can define boolean flags, numeric limits (0 = unlimited), enum sets, or string tiers
// purely via declarative JSON plan configuration and evaluate/resolve them deterministically.
import { z } from 'zod'

const FORBIDDEN_ENTITLEMENT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export const ENTITLEMENT_KEY_REGEX = /^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/

export const EntitlementKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(
    ENTITLEMENT_KEY_REGEX,
    'Entitlement key must start with an ASCII letter and contain only letters, digits, ".", "_", or "-"',
  )
  .refine((key) => !FORBIDDEN_ENTITLEMENT_KEYS.has(key), {
    message: 'Entitlement key cannot be a reserved JavaScript prototype property',
  })

export const PlanEntitlementValueSchema = z.union([
  z.boolean(),
  z.number().finite(),
  z.string(),
  z.array(z.string()),
])
export type PlanEntitlementValue = z.infer<typeof PlanEntitlementValueSchema>

function rejectForbiddenOwnKeys(raw: unknown, ctx: z.RefinementCtx, label: string): void {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
  for (const key of Object.getOwnPropertyNames(raw)) {
    if (FORBIDDEN_ENTITLEMENT_KEYS.has(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [key],
        message: `Forbidden ${label} key "${key}"`,
      })
    }
  }
}

export const EntitlementMapSchema = z
  .unknown()
  .superRefine((raw, ctx) => rejectForbiddenOwnKeys(raw, ctx, 'entitlement'))
  .pipe(z.record(EntitlementKeySchema, PlanEntitlementValueSchema))
export type EntitlementMap = z.infer<typeof EntitlementMapSchema>

export const ENTITLEMENT_KINDS = ['boolean', 'limit', 'enum_set'] as const
export const EntitlementKindSchema = z.enum(ENTITLEMENT_KINDS)
export type EntitlementKind = z.infer<typeof EntitlementKindSchema>

export const EntitlementDefinitionSchema = z
  .object({
    key: EntitlementKeySchema,
    kind: EntitlementKindSchema,
    label: z.string().trim().min(1).max(120),
    description: z.string().trim().max(400).default(''),
    defaultValue: PlanEntitlementValueSchema,
    unit: z.string().trim().min(1).max(32).optional(),
    valueLabels: z.record(z.string(), z.string().trim().min(1).max(80)).optional(),
  })
  .superRefine((def, ctx) => {
    if (def.kind === 'boolean' && typeof def.defaultValue !== 'boolean') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['defaultValue'],
        message: `Boolean entitlement "${def.key}" requires a boolean defaultValue`,
      })
    } else if (
      def.kind === 'limit' &&
      (typeof def.defaultValue !== 'number' ||
        !Number.isFinite(def.defaultValue) ||
        def.defaultValue < 0)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['defaultValue'],
        message: `Limit entitlement "${def.key}" requires a non-negative finite number defaultValue (0 = unlimited)`,
      })
    } else if (def.kind === 'enum_set' && !Array.isArray(def.defaultValue)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['defaultValue'],
        message: `Enum-set entitlement "${def.key}" requires a string[] defaultValue`,
      })
    }
  })
export type EntitlementDefinition = z.infer<typeof EntitlementDefinitionSchema>

export const EntitlementPlanInputSchema = z.object({
  id: z.string().trim().min(1).max(64),
  label: z.string().trim().min(1).max(120),
  priceCredits: z.number().int().nonnegative().optional(),
  monthlyTokens: z.number().int().positive().optional(),
  waiveOutcomeFee: z.boolean().optional(),
  allowImmediateUpload: z.boolean().optional(),
  maxActiveProjects: z.number().int().nonnegative().optional(),
  tierOrder: z.number().int().optional(),
  summary: z.string().max(400).optional(),
  entitlements: EntitlementMapSchema.optional(),
  featureHighlights: z.array(z.string().trim().min(1).max(160)).max(20).optional(),
})
export type EntitlementPlanInput = z.infer<typeof EntitlementPlanInputSchema>

export const SubjectEntitlementOverridesSchema = z
  .unknown()
  .superRefine((raw, ctx) => rejectForbiddenOwnKeys(raw, ctx, 'subject override'))
  .pipe(
    z.record(
      z
        .string()
        .trim()
        .min(1)
        .max(128)
        .refine((subject) => !FORBIDDEN_ENTITLEMENT_KEYS.has(subject), {
          message: 'Forbidden subject key',
        }),
      EntitlementMapSchema,
    ),
  )
export type SubjectEntitlementOverrides = z.infer<typeof SubjectEntitlementOverridesSchema>

export const ENTITLEMENT_SOURCES = [
  'default',
  'plan',
  'env_override',
  'subject_override',
  'operator',
] as const
export const EntitlementSourceSchema = z.enum(ENTITLEMENT_SOURCES)
export type EntitlementSource = z.infer<typeof EntitlementSourceSchema>

export const UpgradePlanRefSchema = z.object({
  planId: z.string().min(1),
  planName: z.string().min(1),
  priceCredits: z.number().int().nonnegative().nullable().default(null),
})
export type UpgradePlanRef = z.infer<typeof UpgradePlanRefSchema>

export const FeatureUpgradeTargetSchema = z.object({
  planId: z.string().min(1),
  planName: z.string().min(1),
  priceCredits: z.number().int().nonnegative().nullable().default(null),
  value: PlanEntitlementValueSchema,
  byValue: z.record(z.string(), UpgradePlanRefSchema).optional(),
})
export type FeatureUpgradeTarget = z.infer<typeof FeatureUpgradeTargetSchema>

export const ResolvedEntitlementsSchema = z.object({
  planId: z.string().nullable(),
  planName: z.string().nullable(),
  isOperator: z.boolean(),
  values: EntitlementMapSchema,
  sources: z.record(z.string(), EntitlementSourceSchema),
  upgradePathByFeature: z.record(z.string(), FeatureUpgradeTargetSchema),
})
export type ResolvedEntitlements = z.infer<typeof ResolvedEntitlementsSchema>

export const ENTITLEMENT_DECISION_REASONS = [
  'allowed',
  'operator_exempt',
  'feature_disabled',
  'limit_reached',
  'value_not_included',
  'value_mismatch',
  'entitlement_missing',
] as const
export const EntitlementDecisionReasonSchema = z.enum(ENTITLEMENT_DECISION_REASONS)
export type EntitlementDecisionReason = z.infer<typeof EntitlementDecisionReasonSchema>

export interface EntitlementEvaluationDecision {
  allowed: boolean
  reason: EntitlementDecisionReason
  key: string
  currentValue: PlanEntitlementValue | undefined
  requiredValue: PlanEntitlementValue | undefined
  requiredPlanId: string | null
  requiredPlanName: string | null
  upgradeSuggested: boolean
}

export interface ResolveAccountEntitlementsInput {
  plans?: readonly EntitlementPlanInput[] | null
  activePlanId?: string | null
  defaultEntitlements?: EntitlementMap | null
  envOverrides?: EntitlementMap | null
  subjectOverrides?: EntitlementMap | null
  definitions?: readonly EntitlementDefinition[] | null
  isOperator?: boolean
}

export interface EvaluateEntitlementQuery {
  key: string
  requestedValue?: PlanEntitlementValue
  currentUsage?: number
  plans?: readonly EntitlementPlanInput[] | null
  defaultEntitlements?: EntitlementMap | null
  definitions?: readonly EntitlementDefinition[] | null
}

export interface MinimumUnlockingPlanResult {
  planId: string
  planName: string
  priceCredits: number | null
  value: PlanEntitlementValue
}

function isSafeKey(key: string): boolean {
  return Boolean(key) && !FORBIDDEN_ENTITLEMENT_KEYS.has(key) && ENTITLEMENT_KEY_REGEX.test(key)
}

function cloneEntitlementValue(value: PlanEntitlementValue): PlanEntitlementValue {
  return Array.isArray(value) ? [...value] : value
}

function createSafeRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>
}

function toPlainRecord<T>(src: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {}
  for (const key of Object.keys(src)) {
    if (!FORBIDDEN_ENTITLEMENT_KEYS.has(key)) {
      out[key] = src[key]!
    }
  }
  return out
}

/**
 * Extract a clean normalized `EntitlementMap` for a plan, automatically mirroring
 * the protocol-level `maxActiveProjects` field into `entitlements.maxActiveProjects`
 * when not explicitly set inside `plan.entitlements`.
 */
export function normalizePlanEntitlements(plan: EntitlementPlanInput): EntitlementMap {
  const out = createSafeRecord<PlanEntitlementValue>()
  if (plan.entitlements) {
    for (const [key, value] of Object.entries(plan.entitlements)) {
      if (!isSafeKey(key)) continue
      out[key] = cloneEntitlementValue(value)
    }
  }
  if (
    out.maxActiveProjects === undefined &&
    typeof plan.maxActiveProjects === 'number' &&
    Number.isFinite(plan.maxActiveProjects) &&
    plan.maxActiveProjects >= 0
  ) {
    out.maxActiveProjects = Math.floor(plan.maxActiveProjects)
  }
  return toPlainRecord(out)
}

function sortPlansByTier<T extends EntitlementPlanInput>(plans: readonly T[]): T[] {
  return plans
    .map((plan, index) => ({ plan, index }))
    .sort((a, b) => {
      const tierA = a.plan.tierOrder
      const tierB = b.plan.tierOrder
      if (tierA !== undefined && tierB !== undefined && tierA !== tierB) {
        return tierA - tierB
      }
      const priceA = a.plan.priceCredits ?? Number.MAX_SAFE_INTEGER
      const priceB = b.plan.priceCredits ?? Number.MAX_SAFE_INTEGER
      if (priceA !== priceB) return priceA - priceB
      const tokA = a.plan.monthlyTokens ?? Number.MAX_SAFE_INTEGER
      const tokB = b.plan.monthlyTokens ?? Number.MAX_SAFE_INTEGER
      if (tokA !== tokB) return tokA - tokB
      return a.index - b.index
    })
    .map((entry) => entry.plan)
}

function evaluateValueCheck(
  currentValue: PlanEntitlementValue | undefined,
  options: {
    requestedValue?: PlanEntitlementValue
    currentUsage?: number
    kind?: EntitlementKind
  },
): { allowed: boolean; reason: EntitlementDecisionReason; requiredValue: PlanEntitlementValue | undefined } {
  const { requestedValue, currentUsage, kind } = options

  // 1. Numeric limit semantics (0 = unlimited)
  if (
    kind === 'limit' ||
    typeof currentValue === 'number' ||
    (currentValue === undefined && (currentUsage !== undefined || typeof requestedValue === 'number'))
  ) {
    const reqVal =
      requestedValue !== undefined
        ? requestedValue
        : currentUsage !== undefined
          ? Math.max(1, Math.floor(currentUsage) + 1)
          : 1
    if (typeof currentValue !== 'number' || !Number.isFinite(currentValue) || currentValue < 0) {
      return { allowed: false, reason: 'entitlement_missing', requiredValue: reqVal }
    }
    if (currentValue === 0) {
      return { allowed: true, reason: 'allowed', requiredValue: reqVal }
    }
    if (currentUsage !== undefined) {
      const normalizedUsage = Math.max(0, Math.floor(currentUsage))
      if (normalizedUsage < currentValue) {
        return { allowed: true, reason: 'allowed', requiredValue: normalizedUsage + 1 }
      }
      return { allowed: false, reason: 'limit_reached', requiredValue: normalizedUsage + 1 }
    }
    if (typeof requestedValue === 'number' && Number.isFinite(requestedValue)) {
      if (requestedValue <= currentValue) {
        return { allowed: true, reason: 'allowed', requiredValue: requestedValue }
      }
      return { allowed: false, reason: 'limit_reached', requiredValue: requestedValue }
    }
    return {
      allowed: currentValue > 0,
      reason: currentValue > 0 ? 'allowed' : 'limit_reached',
      requiredValue: reqVal,
    }
  }

  // 2. Enum-set semantics (allowed list of strings)
  if (kind === 'enum_set' || Array.isArray(currentValue)) {
    if (!Array.isArray(currentValue)) {
      return {
        allowed: false,
        reason: 'entitlement_missing',
        requiredValue: requestedValue,
      }
    }
    if (requestedValue !== undefined) {
      if (Array.isArray(requestedValue)) {
        const allIncluded = requestedValue.every((item) => currentValue.includes(item))
        return {
          allowed: allIncluded,
          reason: allIncluded ? 'allowed' : 'value_not_included',
          requiredValue: requestedValue,
        }
      }
      const target = String(requestedValue)
      const included = currentValue.includes(target)
      return {
        allowed: included,
        reason: included ? 'allowed' : 'value_not_included',
        requiredValue: target,
      }
    }
    const nonEmpty = currentValue.length > 0
    return {
      allowed: nonEmpty,
      reason: nonEmpty ? 'allowed' : 'value_not_included',
      requiredValue: requestedValue,
    }
  }

  // 3. Boolean flag semantics
  if (kind === 'boolean' || typeof currentValue === 'boolean') {
    const expected = typeof requestedValue === 'boolean' ? requestedValue : true
    if (typeof currentValue !== 'boolean') {
      return {
        allowed: expected === false,
        reason: expected === false ? 'allowed' : 'entitlement_missing',
        requiredValue: expected,
      }
    }
    return {
      allowed: currentValue === expected,
      reason: currentValue === expected ? 'allowed' : 'feature_disabled',
      requiredValue: expected,
    }
  }

  // 4. Scalar string tier semantics
  if (typeof currentValue === 'string') {
    if (requestedValue !== undefined) {
      const target = String(requestedValue)
      return {
        allowed: currentValue === target,
        reason: currentValue === target ? 'allowed' : 'value_mismatch',
        requiredValue: target,
      }
    }
    const present = currentValue.trim().length > 0
    return {
      allowed: present,
      reason: present ? 'allowed' : 'value_mismatch',
      requiredValue: requestedValue,
    }
  }

  // 5. Missing value
  if (requestedValue === false) {
    return { allowed: true, reason: 'allowed', requiredValue: false }
  }
  return {
    allowed: false,
    reason: 'entitlement_missing',
    requiredValue: requestedValue !== undefined ? requestedValue : true,
  }
}

/**
 * Automatically locate the cheapest / lowest-tier plan that unlocks a given entitlement requirement,
 * eliminating all hand-coded "Upgrade to Plan X to unlock Y" mappings.
 */
export function findMinimumUnlockingPlan(
  plans: readonly EntitlementPlanInput[] | null | undefined,
  key: string,
  requestedValue?: PlanEntitlementValue,
  options: {
    currentUsage?: number
    defaultEntitlements?: EntitlementMap | null
    kind?: EntitlementKind
  } = {},
): MinimumUnlockingPlanResult | null {
  if (!Array.isArray(plans) || plans.length === 0 || !isSafeKey(key)) {
    return null
  }
  const sorted = sortPlansByTier(plans)
  const fallbackVal =
    options.defaultEntitlements && Object.prototype.hasOwnProperty.call(options.defaultEntitlements, key)
      ? options.defaultEntitlements[key]
      : undefined

  for (const plan of sorted) {
    const planEnt = normalizePlanEntitlements(plan)
    const candidateVal = Object.prototype.hasOwnProperty.call(planEnt, key)
      ? planEnt[key]
      : fallbackVal
    const check = evaluateValueCheck(candidateVal, {
      requestedValue,
      currentUsage: options.currentUsage,
      kind: options.kind,
    })
    if (check.allowed && candidateVal !== undefined) {
      return {
        planId: plan.id,
        planName: plan.label,
        priceCredits: plan.priceCredits ?? null,
        value: cloneEntitlementValue(candidateVal),
      }
    }
  }
  return null
}

function buildUpgradePathByFeature(
  plans: readonly EntitlementPlanInput[],
  currentValues: EntitlementMap,
  defaultEntitlements: EntitlementMap,
  defByKey: Map<string, EntitlementDefinition>,
  isOperator: boolean,
): Record<string, FeatureUpgradeTarget> {
  if (isOperator || plans.length === 0) return {}

  const sortedPlans = sortPlansByTier(plans)
  const normalizedPlans = sortedPlans.map((plan) => ({
    plan,
    entitlements: normalizePlanEntitlements(plan),
  }))

  const allKeys = new Set<string>([
    ...defByKey.keys(),
    ...Object.keys(defaultEntitlements),
    ...Object.keys(currentValues),
  ])
  for (const { entitlements } of normalizedPlans) {
    for (const key of Object.keys(entitlements)) {
      allKeys.add(key)
    }
  }

  const upgradePath = createSafeRecord<FeatureUpgradeTarget>()

  for (const key of allKeys) {
    if (!isSafeKey(key)) continue
    const def = defByKey.get(key)
    const currentVal = Object.prototype.hasOwnProperty.call(currentValues, key)
      ? currentValues[key]
      : undefined

    // Determine effective value type from definition, current value, or any plan value
    let sampleVal: PlanEntitlementValue | undefined = currentVal
    if (sampleVal === undefined) {
      for (const { entitlements } of normalizedPlans) {
        if (Object.prototype.hasOwnProperty.call(entitlements, key)) {
          sampleVal = entitlements[key]
          break
        }
      }
    }

    // Enum-set upgrade path (compute per-value cheapest unlocking plan)
    if (def?.kind === 'enum_set' || Array.isArray(sampleVal)) {
      const currentSet = new Set(Array.isArray(currentVal) ? currentVal : [])
      const allValues = new Set<string>()
      for (const { entitlements } of normalizedPlans) {
        const pv = entitlements[key]
        if (Array.isArray(pv)) {
          for (const item of pv) allValues.add(item)
        }
      }
      const byValue = createSafeRecord<UpgradePlanRef>()
      let primaryTarget: MinimumUnlockingPlanResult | null = null

      for (const item of allValues) {
        if (currentSet.has(item)) continue
        const unlocking = findMinimumUnlockingPlan(sortedPlans, key, item, {
          defaultEntitlements,
          kind: 'enum_set',
        })
        if (unlocking) {
          byValue[item] = {
            planId: unlocking.planId,
            planName: unlocking.planName,
            priceCredits: unlocking.priceCredits,
          }
          if (
            !primaryTarget ||
            (unlocking.priceCredits ?? Number.MAX_SAFE_INTEGER) <
              (primaryTarget.priceCredits ?? Number.MAX_SAFE_INTEGER)
          ) {
            primaryTarget = unlocking
          }
        }
      }

      if (primaryTarget && Object.keys(byValue).length > 0) {
        upgradePath[key] = {
          planId: primaryTarget.planId,
          planName: primaryTarget.planName,
          priceCredits: primaryTarget.priceCredits,
          value: primaryTarget.value,
          byValue: toPlainRecord(byValue),
        }
      }
      continue
    }

    // Limit upgrade path (find cheapest plan with higher cap or 0 = unlimited)
    if (def?.kind === 'limit' || typeof sampleVal === 'number') {
      if (currentVal === 0) continue // already unlimited
      const currentCap = typeof currentVal === 'number' && currentVal >= 0 ? currentVal : 0
      const unlocking = findMinimumUnlockingPlan(sortedPlans, key, undefined, {
        currentUsage: currentCap,
        defaultEntitlements,
        kind: 'limit',
      })
      if (unlocking) {
        upgradePath[key] = {
          planId: unlocking.planId,
          planName: unlocking.planName,
          priceCredits: unlocking.priceCredits,
          value: unlocking.value,
        }
      }
      continue
    }

    // Boolean upgrade path
    if (def?.kind === 'boolean' || typeof sampleVal === 'boolean') {
      if (currentVal === true) continue
      const unlocking = findMinimumUnlockingPlan(sortedPlans, key, true, {
        defaultEntitlements,
        kind: 'boolean',
      })
      if (unlocking) {
        upgradePath[key] = {
          planId: unlocking.planId,
          planName: unlocking.planName,
          priceCredits: unlocking.priceCredits,
          value: true,
        }
      }
      continue
    }

    // Scalar string tier upgrade path
    if (typeof sampleVal === 'string') {
      const byValue = createSafeRecord<UpgradePlanRef>()
      let primaryTarget: MinimumUnlockingPlanResult | null = null
      for (const { plan, entitlements } of normalizedPlans) {
        const pv = entitlements[key]
        if (typeof pv !== 'string' || !pv.trim() || pv === currentVal) continue
        if (!byValue[pv]) {
          byValue[pv] = {
            planId: plan.id,
            planName: plan.label,
            priceCredits: plan.priceCredits ?? null,
          }
          if (!primaryTarget) {
            primaryTarget = {
              planId: plan.id,
              planName: plan.label,
              priceCredits: plan.priceCredits ?? null,
              value: pv,
            }
          }
        }
      }
      if (primaryTarget && Object.keys(byValue).length > 0) {
        upgradePath[key] = {
          planId: primaryTarget.planId,
          planName: primaryTarget.planName,
          priceCredits: primaryTarget.priceCredits,
          value: primaryTarget.value,
          byValue: toPlainRecord(byValue),
        }
      }
    }
  }

  return toPlainRecord(upgradePath)
}

/**
 * Resolve effective entitlements for an account across all declarative layers:
 *   definitions defaults -> defaultEntitlements -> active plan -> envOverrides -> subjectOverrides.
 * Automatically computes `upgradePathByFeature` from the configured plans catalog.
 */
export function resolveAccountEntitlements(
  input: ResolveAccountEntitlementsInput,
): ResolvedEntitlements {
  const plans = Array.isArray(input.plans) ? input.plans : []
  const definitions = Array.isArray(input.definitions) ? input.definitions : []
  const isOperator = Boolean(input.isOperator)

  const defByKey = new Map<string, EntitlementDefinition>()
  const values = createSafeRecord<PlanEntitlementValue>()
  const sources = createSafeRecord<EntitlementSource>()
  const mergedDefaults = createSafeRecord<PlanEntitlementValue>()

  // Layer 1: EntitlementDefinition defaults
  for (const def of definitions) {
    if (!isSafeKey(def.key)) continue
    defByKey.set(def.key, def)
    values[def.key] = cloneEntitlementValue(def.defaultValue)
    mergedDefaults[def.key] = cloneEntitlementValue(def.defaultValue)
    sources[def.key] = 'default'
  }

  // Layer 2: defaultEntitlements
  if (input.defaultEntitlements) {
    for (const [key, value] of Object.entries(input.defaultEntitlements)) {
      if (!isSafeKey(key)) continue
      values[key] = cloneEntitlementValue(value)
      mergedDefaults[key] = cloneEntitlementValue(value)
      sources[key] = 'default'
    }
  }

  // Layer 3: Active plan entitlements
  const activePlan = input.activePlanId
    ? plans.find((plan) => plan.id === input.activePlanId) ?? null
    : null
  if (activePlan) {
    const planEnt = normalizePlanEntitlements(activePlan)
    for (const [key, value] of Object.entries(planEnt)) {
      if (!isSafeKey(key)) continue
      values[key] = cloneEntitlementValue(value)
      sources[key] = 'plan'
    }
  }

  // Layer 4: Global environment overrides
  if (input.envOverrides) {
    for (const [key, value] of Object.entries(input.envOverrides)) {
      if (!isSafeKey(key)) continue
      values[key] = cloneEntitlementValue(value)
      sources[key] = 'env_override'
    }
  }

  // Layer 5: Per-subject overrides (VIP / trial accounts)
  if (input.subjectOverrides) {
    for (const [key, value] of Object.entries(input.subjectOverrides)) {
      if (!isSafeKey(key)) continue
      values[key] = cloneEntitlementValue(value)
      sources[key] = 'subject_override'
    }
  }

  const plainValues = toPlainRecord(values)
  const plainSources = toPlainRecord(sources)
  const plainDefaults = toPlainRecord(mergedDefaults)

  const upgradePathByFeature = buildUpgradePathByFeature(
    plans,
    plainValues,
    plainDefaults,
    defByKey,
    isOperator,
  )

  return {
    planId: activePlan?.id ?? null,
    planName: activePlan?.label ?? null,
    isOperator,
    values: plainValues,
    sources: plainSources,
    upgradePathByFeature,
  }
}

/**
 * Evaluate a concrete capability / quota / mode check against resolved account entitlements.
 * Handles boolean flags, numeric caps (0 = unlimited, checking currentUsage < limit),
 * enum sets (checking requestedValue membership), and scalar string tiers.
 */
export function evaluateEntitlement(
  resolved: ResolvedEntitlements,
  query: EvaluateEntitlementQuery,
): EntitlementEvaluationDecision {
  const { key, requestedValue, currentUsage, plans, defaultEntitlements, definitions } = query
  const currentValue = Object.prototype.hasOwnProperty.call(resolved.values, key)
    ? resolved.values[key]
    : undefined
  const def = definitions?.find((d) => d.key === key)

  if (resolved.isOperator) {
    const reqVal =
      requestedValue !== undefined
        ? requestedValue
        : currentUsage !== undefined
          ? Math.max(1, Math.floor(currentUsage) + 1)
          : typeof currentValue === 'boolean' || def?.kind === 'boolean'
            ? true
            : undefined
    return {
      allowed: true,
      reason: 'operator_exempt',
      key,
      currentValue,
      requiredValue: reqVal,
      requiredPlanId: null,
      requiredPlanName: null,
      upgradeSuggested: false,
    }
  }

  const check = evaluateValueCheck(currentValue, {
    requestedValue,
    currentUsage,
    kind: def?.kind,
  })

  if (check.allowed) {
    return {
      allowed: true,
      reason: 'allowed',
      key,
      currentValue,
      requiredValue: check.requiredValue,
      requiredPlanId: null,
      requiredPlanName: null,
      upgradeSuggested: false,
    }
  }

  let requiredPlanId: string | null = null
  let requiredPlanName: string | null = null

  if (Array.isArray(plans) && plans.length > 0) {
    const unlocking = findMinimumUnlockingPlan(plans, key, requestedValue, {
      currentUsage,
      defaultEntitlements,
      kind: def?.kind,
    })
    if (unlocking) {
      requiredPlanId = unlocking.planId
      requiredPlanName = unlocking.planName
    }
  } else {
    const target = Object.prototype.hasOwnProperty.call(resolved.upgradePathByFeature, key)
      ? resolved.upgradePathByFeature[key]
      : undefined
    if (target) {
      if (
        typeof requestedValue === 'string' &&
        target.byValue &&
        Object.prototype.hasOwnProperty.call(target.byValue, requestedValue)
      ) {
        const matched = target.byValue[requestedValue]!
        requiredPlanId = matched.planId
        requiredPlanName = matched.planName
      } else if (
        currentUsage !== undefined &&
        typeof target.value === 'number' &&
        target.value > 0 &&
        currentUsage >= target.value
      ) {
        // Precomputed next-tier target is still below requested usage; leave null unless full plans list provided
        requiredPlanId = null
        requiredPlanName = null
      } else {
        requiredPlanId = target.planId
        requiredPlanName = target.planName
      }
    }
  }

  return {
    allowed: false,
    reason: check.reason,
    key,
    currentValue,
    requiredValue: check.requiredValue,
    requiredPlanId,
    requiredPlanName,
    upgradeSuggested: Boolean(requiredPlanId),
  }
}
