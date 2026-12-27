// 5-Tier Lane Quota Policy Resolver:
//   account_override -> env_override -> active_plan_snapshot -> recipe_default -> platform_default
// and strict startup environment variable parser for the Dual-Pool Frontdesk Reserve substrate.
import { z } from 'zod'
import {
  AgyEffortLevelSchema,
  DEFAULT_LANE_QUOTA_POLICY,
  LaneQuotaMessagesSchema,
  LaneQuotaPolicySchema,
  LaneQuotaReserveModeSchema,
  PlanLaneQuotaPolicyPatchSchema,
  ReserveEffortStrategySchema,
  type LaneQuotaMessages,
  type LaneQuotaPolicy,
  type LaneQuotaPolicySource,
  type PlanLaneQuotaPolicyPatch,
  type UsageQuotaPolicy,
} from '@agentrouter-top/container-protocol'

export const LaneQuotaPolicyOverrideSchema = z.object({
  enabled: z.boolean().optional(),
  reserveMode: LaneQuotaReserveModeSchema.optional(),
  reserveCredits: z.number().int().nonnegative().optional(),
  orgReserveCredits: z.number().int().nonnegative().optional(),
  reservePercentBps: z.number().int().min(0).max(5000).optional(),
  reserveMinCredits: z.number().int().nonnegative().optional(),
  reserveMaxCredits: z.number().int().nonnegative().optional(),
  tokenPoolReservePctBps: z.number().int().min(0).max(5000).optional(),
  tokenPoolReserveFloor: z.number().int().nonnegative().optional(),
  tokenPoolReserveCap: z.number().int().nonnegative().optional(),
  protectedLanes: z.array(z.string().trim().min(1).max(64)).min(1).max(16).optional(),
  gatedLanes: z.array(z.string().trim().min(1).max(64)).max(16).optional(),
  perLaneFairUseDailyCaps: z
    .record(z.string().trim().min(1).max(64), z.number().int().nonnegative())
    .optional(),
  workerLeaseCredits: z.number().int().nonnegative().optional(),
  workerLeaseTokens: z.number().int().nonnegative().optional(),
  workerLeaseTtlSeconds: z.number().int().min(60).max(3600).optional(),
  protectedLaneMaxWriteBytesWhenGated: z.number().int().nonnegative().optional(),
  reserveEffortLevel: AgyEffortLevelSchema.nullable().optional(),
  reserveEffortApplyStrategy: ReserveEffortStrategySchema.optional(),
  planLanePolicies: z
    .record(z.string().trim().min(1).max(64), PlanLaneQuotaPolicyPatchSchema)
    .optional(),
  messages: LaneQuotaMessagesSchema.optional(),
})
export type LaneQuotaPolicyOverride = z.infer<typeof LaneQuotaPolicyOverrideSchema>

function parseOptionalBool(
  env: Record<string, string | undefined>,
  key: string,
): boolean | undefined {
  const raw = env[key]?.trim()
  if (!raw) return undefined
  if (raw === 'true' || raw === '1') return true
  if (raw === 'false' || raw === '0') return false
  throw new Error(`Invalid boolean env ${key}="${raw}" (expected true/false/1/0)`)
}

function parseOptionalInt(
  env: Record<string, string | undefined>,
  key: string,
): number | undefined {
  const raw = env[key]?.trim()
  if (!raw) return undefined
  const num = Number(raw)
  if (!Number.isInteger(num)) {
    throw new Error(`Invalid integer env ${key}="${raw}"`)
  }
  return num
}

function parseOptionalCsvList(
  env: Record<string, string | undefined>,
  key: string,
): string[] | undefined {
  const raw = env[key]
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  return trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

/**
 * Parse deployment-level lane quota environment overrides (`LANE_QUOTA_POLICY_JSON` + scalar env vars).
 * Scalar environment variables override individual keys inside `LANE_QUOTA_POLICY_JSON` so operators can
 * toggle `DUAL_POOL_RESERVE_ENABLED=false` or adjust `FRONTDESK_RESERVE_CREDITS` without re-serializing JSON.
 */
export function parseLaneQuotaEnvOverrides(
  env: Record<string, string | undefined> = process.env,
): LaneQuotaPolicyOverride | null {
  let base: Record<string, unknown> = {}
  let hasAny = false

  const rawJson = env.LANE_QUOTA_POLICY_JSON?.trim()
  if (rawJson) {
    let parsed: unknown
    try {
      parsed = JSON.parse(rawJson)
    } catch (err) {
      throw new Error(
        `Invalid LANE_QUOTA_POLICY_JSON: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid LANE_QUOTA_POLICY_JSON: expected a JSON object')
    }
    base = { ...(LaneQuotaPolicyOverrideSchema.parse(parsed) as Record<string, unknown>) }
    hasAny = true
  }

  const enabled = parseOptionalBool(env, 'DUAL_POOL_RESERVE_ENABLED')
  if (enabled !== undefined) {
    base.enabled = enabled
    hasAny = true
  }

  const reserveMode = env.FRONTDESK_RESERVE_MODE?.trim()
  if (reserveMode) {
    base.reserveMode = LaneQuotaReserveModeSchema.parse(reserveMode)
    hasAny = true
  }

  const intMappings: Array<[string, keyof LaneQuotaPolicyOverride]> = [
    ['FRONTDESK_RESERVE_CREDITS', 'reserveCredits'],
    ['FRONTDESK_RESERVE_ORG_CREDITS', 'orgReserveCredits'],
    ['FRONTDESK_RESERVE_PERCENT_BPS', 'reservePercentBps'],
    ['FRONTDESK_RESERVE_MIN_CREDITS', 'reserveMinCredits'],
    ['FRONTDESK_RESERVE_MAX_CREDITS', 'reserveMaxCredits'],
    ['FRONTDESK_RESERVE_TOKEN_PCT_BPS', 'tokenPoolReservePctBps'],
    ['FRONTDESK_RESERVE_TOKEN_FLOOR', 'tokenPoolReserveFloor'],
    ['FRONTDESK_RESERVE_TOKEN_CAP', 'tokenPoolReserveCap'],
    ['WORKER_LEASE_ESTIMATED_CREDITS', 'workerLeaseCredits'],
    ['WORKER_LEASE_ESTIMATED_TOKENS', 'workerLeaseTokens'],
    ['WORKER_LEASE_TTL_SECONDS', 'workerLeaseTtlSeconds'],
    ['FRONTDESK_RESERVE_MAX_WRITE_BYTES', 'protectedLaneMaxWriteBytesWhenGated'],
  ]
  for (const [envKey, field] of intMappings) {
    const val = parseOptionalInt(env, envKey)
    if (val !== undefined) {
      base[field] = val
      hasAny = true
    }
  }

  const protectedLanes = parseOptionalCsvList(env, 'LANE_QUOTA_PROTECTED_LANES')
  if (protectedLanes !== undefined) {
    base.protectedLanes = protectedLanes
    hasAny = true
  }
  const gatedLanes = parseOptionalCsvList(env, 'LANE_QUOTA_GATED_LANES')
  if (gatedLanes !== undefined) {
    base.gatedLanes = gatedLanes
    hasAny = true
  }

  const rawDailyCapsJson = env.LANE_FAIR_USE_DAILY_CAPS_JSON?.trim()
  if (rawDailyCapsJson) {
    let parsedCaps: unknown
    try {
      parsedCaps = JSON.parse(rawDailyCapsJson)
    } catch (err) {
      throw new Error(
        `Invalid LANE_FAIR_USE_DAILY_CAPS_JSON: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    base.perLaneFairUseDailyCaps = z
      .record(z.string().trim().min(1).max(64), z.number().int().nonnegative())
      .parse(parsedCaps)
    hasAny = true
  }

  const rawEffortLevel = env.FRONTDESK_RESERVE_EFFORT_LEVEL?.trim()
  if (rawEffortLevel) {
    base.reserveEffortLevel =
      rawEffortLevel.toLowerCase() === 'null'
        ? null
        : AgyEffortLevelSchema.parse(rawEffortLevel.toLowerCase())
    hasAny = true
  }

  const rawEffortStrategy = env.RESERVE_EFFORT_APPLY_STRATEGY?.trim()
  if (rawEffortStrategy) {
    base.reserveEffortApplyStrategy = ReserveEffortStrategySchema.parse(rawEffortStrategy)
    hasAny = true
  }

  const rawAdvisorNote = env.FRONTDESK_UPGRADE_ADVISOR_NOTE?.trim()
  if (rawAdvisorNote) {
    base.messages = {
      ...((base.messages as Record<string, unknown> | undefined) ?? {}),
      frontdeskUpgradeAdvisorNote: rawAdvisorNote,
    }
    hasAny = true
  }

  if (!hasAny) return null
  const validated = LaneQuotaPolicyOverrideSchema.parse(base)
  // Cross-validate against defaults so startup rejects invalid combinations immediately
  LaneQuotaPolicySchema.parse(mergePolicyTiers([DEFAULT_LANE_QUOTA_POLICY, validated]))
  return validated
}

function mergeMessages(
  a?: LaneQuotaMessages,
  b?: LaneQuotaMessages,
): LaneQuotaMessages | undefined {
  if (!a && !b) return undefined
  return { ...(a ?? {}), ...(b ?? {}) }
}

function mergePolicyTiers(
  tiers: Array<LaneQuotaPolicy | LaneQuotaPolicyOverride | null | undefined>,
): Record<string, unknown> {
  const acc: Record<string, unknown> = {}
  for (const tier of tiers) {
    if (!tier || typeof tier !== 'object') continue
    for (const [k, v] of Object.entries(tier)) {
      if (v === undefined) continue
      if (k === 'messages') {
        acc.messages = mergeMessages(
          acc.messages as LaneQuotaMessages | undefined,
          v as LaneQuotaMessages | undefined,
        )
      } else if (k === 'perLaneFairUseDailyCaps') {
        acc.perLaneFairUseDailyCaps = {
          ...((acc.perLaneFairUseDailyCaps as Record<string, number> | undefined) ?? {}),
          ...(v as Record<string, number>),
        }
      } else if (k === 'planLanePolicies') {
        acc.planLanePolicies = {
          ...((acc.planLanePolicies as Record<string, PlanLaneQuotaPolicyPatch> | undefined) ?? {}),
          ...(v as Record<string, PlanLaneQuotaPolicyPatch>),
        }
      } else {
        acc[k] = v
      }
    }
  }
  return acc
}

export function parseAccountLaneQuotaOverride(
  raw: unknown,
): LaneQuotaPolicyOverride | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const parsed = LaneQuotaPolicyOverrideSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

/**
 * Resolve the effective `LaneQuotaPolicy` using the locked 5-tier precedence:
 *   Tier 1 (Highest): account_override       (`billing_accounts.lane_quota_override`)
 *   Tier 2:           env_override           (`LANE_QUOTA_POLICY_JSON` + scalar env vars)
 *   Tier 3:           active_plan_snapshot   (`billing_subscriptions.plan_snapshot.laneQuotaPolicy` or `planLanePolicies[activePlanId]`)
 *   Tier 4:           recipe_default         (`ContainerDefinition.pricingPolicy.usageQuota.laneQuota`)
 *   Tier 5 (Base):    platform_default       (`DEFAULT_LANE_QUOTA_POLICY`, `reserveEffortLevel: 'medium'`)
 */
export function resolveEffectiveLaneQuotaPolicy(params: {
  usageQuotaPolicy?: UsageQuotaPolicy | null
  envOverride?: LaneQuotaPolicyOverride | null
  activePlanId?: string | null
  activePlanLaneQuotaPolicy?: PlanLaneQuotaPolicyPatch | Record<string, unknown> | null
  accountOverride?: unknown
}): { policy: LaneQuotaPolicy; source: LaneQuotaPolicySource } {
  const recipeDefault = params.usageQuotaPolicy?.laneQuota ?? null
  const envOverride = params.envOverride ?? null
  const accountOverride = parseAccountLaneQuotaOverride(params.accountOverride)

  // Tier 3: Plan-specific lane policy (buy-time immutable snapshot preferred; falls back to planLanePolicies[activePlanId])
  let planPolicyTier: PlanLaneQuotaPolicyPatch | null = null
  const parsedSnapshotPolicy = params.activePlanLaneQuotaPolicy
    ? PlanLaneQuotaPolicyPatchSchema.safeParse(params.activePlanLaneQuotaPolicy)
    : null
  const planId = params.activePlanId?.trim() || null
  const catalogPlanPatch =
    planId
      ? (envOverride?.planLanePolicies?.[planId] ??
          recipeDefault?.planLanePolicies?.[planId] ??
          null)
      : null
  if (parsedSnapshotPolicy?.success && Object.keys(parsedSnapshotPolicy.data).length > 0) {
    planPolicyTier = catalogPlanPatch
      ? (mergePolicyTiers([catalogPlanPatch, parsedSnapshotPolicy.data]) as PlanLaneQuotaPolicyPatch)
      : parsedSnapshotPolicy.data
  } else if (catalogPlanPatch && Object.keys(catalogPlanPatch).length > 0) {
    planPolicyTier = catalogPlanPatch
  }

  let source: LaneQuotaPolicySource = 'platform_default'
  if (accountOverride) source = 'account_override'
  else if (envOverride) source = 'env_override'
  else if (planPolicyTier) source = 'active_plan_snapshot'
  else if (recipeDefault) source = 'recipe_default'

  const merged = mergePolicyTiers([
    DEFAULT_LANE_QUOTA_POLICY,
    recipeDefault,
    planPolicyTier,
    envOverride,
    accountOverride,
  ])

  const parsed = LaneQuotaPolicySchema.safeParse(merged)
  if (parsed.success) {
    return { policy: parsed.data, source }
  }
  // If a corrupted DB account_override causes cross-field conflict, fall back safely without crashing billing
  if (accountOverride) {
    const withoutAccount = mergePolicyTiers([
      DEFAULT_LANE_QUOTA_POLICY,
      recipeDefault,
      planPolicyTier,
      envOverride,
    ])
    return {
      policy: LaneQuotaPolicySchema.parse(withoutAccount),
      source: envOverride
        ? 'env_override'
        : planPolicyTier
          ? 'active_plan_snapshot'
          : recipeDefault
            ? 'recipe_default'
            : 'platform_default',
    }
  }
  return { policy: LaneQuotaPolicySchema.parse(merged), source }
}
