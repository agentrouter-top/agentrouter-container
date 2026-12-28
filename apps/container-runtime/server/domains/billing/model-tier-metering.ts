// Pure 4-tier model-weighted metering helpers (`flash` / `standard` / `pro` / `ultra`):
// - Strict fail-closed JSON env parsers (`USAGE_QUOTA_MODEL_TIER_WEIGHTS_JSON`, `OVERRIDES_JSON`)
// - Per-step weighted `billableTokens` computation & zero-drift per-tier accumulation
// - Protected vs gated lane+tier attribution (exact raw/billable conservation, zero cross-leg bleed)
// - Canonical per-tier Store `ObjectiveMeterObservation[]` builder (`ag_tokens_<tier>`)
import {
  MODEL_BILLING_TIERS,
  ModelTierOverridesSchema,
  ModelTierWeightsBpsSchema,
  classifyLane,
  classifyModelBillingTier,
  computeBillableTokens,
  meterKeyForModelTier,
  resolveModelTierWeightBps,
  type LaneQuotaPolicy,
  type ModelBillingTier,
  type ModelTierOverrides,
  type ModelTierUsageBreakdown,
  type ModelTierWeightsBps,
  type ObjectiveMeterObservation,
  type UsageQuotaPolicy,
} from '@agentrouter-top/container-protocol'

export type ModelTierBreakdownMap = Partial<Record<ModelBillingTier, ModelTierUsageBreakdown>>

const MAX_TRACKED_MODELS_PER_TIER = 32
const MAX_MODEL_NAME_LENGTH = 128

const nonNegInt = (v: number | undefined | null): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0

const normalizeModelName = (model: string | null | undefined): string | null => {
  if (typeof model !== 'string') return null
  const trimmed = model.trim()
  if (!trimmed) return null
  return trimmed.length > MAX_MODEL_NAME_LENGTH ? trimmed.slice(0, MAX_MODEL_NAME_LENGTH) : trimmed
}

function parseJsonObjectEnv<T>(raw: string | undefined, envName: string, parse: (v: unknown) => T): T | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (err) {
    throw new Error(`Invalid ${envName}: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid ${envName}: expected a JSON object`)
  }
  try {
    return parse(parsed)
  } catch (err) {
    throw new Error(`Invalid ${envName}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

export const parseModelTierWeightsEnv = (raw: string | undefined): ModelTierWeightsBps | undefined =>
  parseJsonObjectEnv(raw, 'USAGE_QUOTA_MODEL_TIER_WEIGHTS_JSON', (v) => ModelTierWeightsBpsSchema.parse(v))

export const parseModelTierOverridesEnv = (raw: string | undefined): ModelTierOverrides | undefined =>
  parseJsonObjectEnv(raw, 'USAGE_QUOTA_MODEL_TIER_OVERRIDES_JSON', (v) => ModelTierOverridesSchema.parse(v))

export function computeStepBillableTokens(
  step: { inputTokens: number; cacheReadTokens?: number; outputTokens: number; model?: string | null },
  policy: UsageQuotaPolicy | null | undefined,
): { tier: ModelBillingTier; weightBps: number; billableTokens: number } {
  const tier = classifyModelBillingTier(step.model, policy?.modelTierOverrides)
  const weightBps = resolveModelTierWeightBps(tier, policy?.modelTierWeightsBps)
  const billableTokens = computeBillableTokens(
    { inputTokens: step.inputTokens, cacheReadTokens: step.cacheReadTokens ?? 0, outputTokens: step.outputTokens, modelTier: tier },
    { cacheReadWeightBps: policy?.cacheReadWeightBps, outputWeightBps: policy?.outputWeightBps, modelTierWeightBps: weightBps },
  )
  return { tier, weightBps, billableTokens }
}

export function accumulateTierUsage(
  byTier: ModelTierBreakdownMap,
  input: { inputTokens: number; cacheReadTokens?: number; outputTokens: number; model?: string | null; stepIncrement?: number },
  policy: UsageQuotaPolicy | null | undefined,
): { tier: ModelBillingTier; weightBps: number; billableTokens: number } {
  const computed = computeStepBillableTokens(input, policy)
  const modelName = normalizeModelName(input.model)
  const bucket = byTier[computed.tier] ?? {
    tier: computed.tier, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0,
    billableTokens: 0, weightBps: computed.weightBps, stepCount: 0, models: [],
  }
  bucket.inputTokens += nonNegInt(input.inputTokens)
  bucket.cacheReadTokens += nonNegInt(input.cacheReadTokens)
  bucket.outputTokens += nonNegInt(input.outputTokens)
  bucket.billableTokens += computed.billableTokens
  bucket.weightBps = computed.weightBps
  bucket.stepCount += nonNegInt(input.stepIncrement ?? 1)
  if (modelName && !bucket.models.includes(modelName) && bucket.models.length < MAX_TRACKED_MODELS_PER_TIER) {
    bucket.models.push(modelName)
  }
  byTier[computed.tier] = bucket
  return computed
}

export function sumTierBillableTokens(byTier: ModelTierBreakdownMap | null | undefined): number {
  if (!byTier) return 0
  let total = 0
  for (const tier of MODEL_BILLING_TIERS) total += nonNegInt(byTier[tier]?.billableTokens)
  return total
}

export function sumTierRawTokens(byTier: ModelTierBreakdownMap | null | undefined): {
  inputTokens: number; cacheReadTokens: number; outputTokens: number; billableTokens: number
} {
  let inputTokens = 0, cacheReadTokens = 0, outputTokens = 0, billableTokens = 0
  if (!byTier) return { inputTokens, cacheReadTokens, outputTokens, billableTokens }
  for (const tier of MODEL_BILLING_TIERS) {
    const b = byTier[tier]
    if (!b) continue
    inputTokens += nonNegInt(b.inputTokens)
    cacheReadTokens += nonNegInt(b.cacheReadTokens)
    outputTokens += nonNegInt(b.outputTokens)
    billableTokens += nonNegInt(b.billableTokens)
  }
  return { inputTokens, cacheReadTokens, outputTokens, billableTokens }
}

export function hasNonZeroTierUsage(byTier: ModelTierBreakdownMap | null | undefined): boolean {
  if (!byTier) return false
  return MODEL_BILLING_TIERS.some((tier) => {
    const b = byTier[tier]
    return Boolean(b && (b.inputTokens > 0 || b.cacheReadTokens > 0 || b.outputTokens > 0 || b.billableTokens > 0))
  })
}

export function mergeTierBreakdowns(
  a: ModelTierBreakdownMap | null | undefined,
  b: ModelTierBreakdownMap | null | undefined,
): ModelTierBreakdownMap {
  const merged: ModelTierBreakdownMap = {}
  for (const tier of MODEL_BILLING_TIERS) {
    const left = a?.[tier]
    const right = b?.[tier]
    if (!left && !right) continue
    const models: string[] = []
    for (const m of [...(left?.models ?? []), ...(right?.models ?? [])]) {
      if (!models.includes(m) && models.length < MAX_TRACKED_MODELS_PER_TIER) models.push(m)
    }
    merged[tier] = {
      tier,
      inputTokens: nonNegInt(left?.inputTokens) + nonNegInt(right?.inputTokens),
      cacheReadTokens: nonNegInt(left?.cacheReadTokens) + nonNegInt(right?.cacheReadTokens),
      outputTokens: nonNegInt(left?.outputTokens) + nonNegInt(right?.outputTokens),
      billableTokens: nonNegInt(left?.billableTokens) + nonNegInt(right?.billableTokens),
      weightBps: left?.weightBps ?? right?.weightBps ?? 10_000,
      stepCount: nonNegInt(left?.stepCount) + nonNegInt(right?.stepCount),
      models,
    }
  }
  return merged
}

export function attributeUsageLanesAndTiers(input: {
  lane?: string
  lanePolicy: LaneQuotaPolicy
  deltaBillableTokens: number
  rootBillableTokens: number
  subagentBillableTokens: number
  rootByTier: ModelTierBreakdownMap
  subagentByTier: ModelTierBreakdownMap
  computedByTier: ModelTierBreakdownMap
}): {
  effectiveLane: string
  effectiveLaneClass: ReturnType<typeof classifyLane>
  deltaProtectedBillable: number
  deltaGatedBillable: number
  protectedLaneKey: string | null
  gatedLaneKey: string | null
  protectedByTier: ModelTierBreakdownMap
  gatedByTier: ModelTierBreakdownMap
} {
  const effectiveLane = input.lane?.trim() || input.lanePolicy.protectedLanes[0] || 'frontdesk'
  const primaryGatedLane = input.lanePolicy.gatedLanes[0] ?? 'worker'
  const effectiveLaneClass = classifyLane(effectiveLane, input.lanePolicy)

  if (effectiveLaneClass === 'gated') {
    return {
      effectiveLane, effectiveLaneClass, deltaProtectedBillable: 0, deltaGatedBillable: input.deltaBillableTokens,
      protectedLaneKey: null, gatedLaneKey: effectiveLane, protectedByTier: {}, gatedByTier: input.computedByTier,
    }
  }
  if (input.subagentBillableTokens > 0 && input.lanePolicy.enabled && input.lanePolicy.gatedLanes.length > 0) {
    return {
      effectiveLane, effectiveLaneClass, deltaProtectedBillable: input.rootBillableTokens, deltaGatedBillable: input.subagentBillableTokens,
      protectedLaneKey: effectiveLane, gatedLaneKey: primaryGatedLane, protectedByTier: input.rootByTier, gatedByTier: input.subagentByTier,
    }
  }
  return {
    effectiveLane, effectiveLaneClass, deltaProtectedBillable: input.deltaBillableTokens, deltaGatedBillable: 0,
    protectedLaneKey: effectiveLane, gatedLaneKey: null, protectedByTier: input.computedByTier, gatedByTier: {},
  }
}

export function buildTierObjectiveMeters(input: {
  lane: string
  deltaInput: number
  deltaCacheRead: number
  deltaOutput: number
  deltaBillableTokens: number
  effectiveModel: string | null
  byTier?: ModelTierBreakdownMap
  modelTierOverrides?: Record<string, ModelBillingTier>
  metadata?: Record<string, unknown>
}): ObjectiveMeterObservation[] {
  const collab = typeof input.metadata?.collaborationMode === 'string' && input.metadata.collaborationMode.trim()
    ? input.metadata.collaborationMode.trim()
    : undefined

  if (hasNonZeroTierUsage(input.byTier)) {
    const meters: ObjectiveMeterObservation[] = []
    for (const tier of MODEL_BILLING_TIERS) {
      const b = input.byTier?.[tier]
      if (!b) continue
      const inTok = nonNegInt(b.inputTokens), cacheTok = nonNegInt(b.cacheReadTokens), outTok = nonNegInt(b.outputTokens)
      const billable = nonNegInt(b.billableTokens), rawTotal = inTok + cacheTok + outTok
      if (rawTotal === 0 && billable === 0) continue
      meters.push({
        meterKey: meterKeyForModelTier(tier),
        quantity: rawTotal > 0 ? rawTotal : billable,
        breakdown: {
          inputTokens: inTok, cacheReadTokens: cacheTok, outputTokens: outTok, billableTokens: billable,
          modelTier: tier, lane: input.lane, ...(collab ? { collaborationMode: collab } : {}),
          ...(b.models.length === 1 ? { model: b.models[0] } : {}),
          ...(b.models.length > 0 ? { models: [...b.models] } : {}),
        },
      })
    }
    return meters
  }

  const inTok = nonNegInt(input.deltaInput), cacheTok = nonNegInt(input.deltaCacheRead), outTok = nonNegInt(input.deltaOutput)
  const billable = nonNegInt(input.deltaBillableTokens), totalRaw = inTok + cacheTok + outTok
  if (totalRaw === 0 && billable === 0) return []

  const model = normalizeModelName(input.effectiveModel)
  if (model) {
    const tier = classifyModelBillingTier(model, input.modelTierOverrides)
    return [{
      meterKey: meterKeyForModelTier(tier),
      quantity: totalRaw > 0 ? totalRaw : billable,
      breakdown: {
        inputTokens: inTok, cacheReadTokens: cacheTok, outputTokens: outTok, billableTokens: billable,
        modelTier: tier, lane: input.lane, ...(collab ? { collaborationMode: collab } : {}), model, models: [model],
      },
    }]
  }

  const legacyMeterKey = collab === 'swarm' ? 'ag_swarm_tokens' : input.lane === 'frontdesk' ? 'ag_frontdesk_tokens' : 'ag_worker_tokens'
  return [{
    meterKey: legacyMeterKey,
    quantity: totalRaw > 0 ? totalRaw : billable,
    breakdown: {
      inputTokens: inTok, cacheReadTokens: cacheTok, outputTokens: outTok, billableTokens: billable,
      lane: input.lane, ...(collab ? { collaborationMode: collab } : {}),
    },
  }]
}
