// Unified / Standalone-Configurable Billing Authority, Plan Catalog, Buy-Time Immutable Snapshots,
// Normalized `BillingSnapshot` v2.0, `RuntimeEntitlementsSummary`, and 4-Tier Waterfall Deduction Engine.
// Zero hardcoded commercial prices — all retail prices, pool sizes, and tariffs are declarative configuration.
import { z } from 'zod'
import { EntitlementMapSchema, ResolvedEntitlementsSchema } from './entitlements.ts'
import {
  AgyEffortLevelSchema,
  PlanLaneQuotaPolicyPatchSchema,
  ReserveEffortStrategySchema,
} from './lane-quota.ts'
export * from './model-tiers.ts'

// ---- 1. Authority Mode, Plan Scope, Kind & Reset Policy Enums --------------------------------------------

export const BILLING_AUTHORITY_MODES = ['standalone', 'platform_shared', 'hybrid'] as const
export const BillingAuthorityModeSchema = z.enum(BILLING_AUTHORITY_MODES)
export type BillingAuthorityMode = z.infer<typeof BillingAuthorityModeSchema>

export const PLAN_SCOPES = ['platform_universal', 'app_scoped', 'bundle'] as const
export const PlanScopeSchema = z.enum(PLAN_SCOPES)
export type PlanScope = z.infer<typeof PlanScopeSchema>

export const PLAN_KINDS = [
  'trial_welcome',
  'referral_trial',
  'monthly_pool',
  'weekly_rolling',
  'project_pack',
  'daily_pass_compat',
] as const
export const PlanKindSchema = z.enum(PLAN_KINDS)
export type PlanKind = z.infer<typeof PlanKindSchema>

export const POOL_RESET_POLICIES = [
  'never',
  'daily_soft_spill',
  'weekly_rolling',
  'monthly_cycle',
] as const
export const PoolResetPolicySchema = z.enum(POOL_RESET_POLICIES)
export type PoolResetPolicy = z.infer<typeof PoolResetPolicySchema>

export const POOL_PRIORITY_TIERS = Object.freeze({
  TRIAL: 100,
  APP_SCOPED: 200,
  PLATFORM_UNIVERSAL: 300,
  WALLET: 400,
})

export const DEFAULT_ROLLING_WINDOW_SECONDS = 18_000 as const
export const WEEKLY_ROLLING_SECONDS = 604_800 as const
export const MONTHLY_CYCLE_SECONDS = 2_592_000 as const
export const DAILY_RESET_SECONDS = 86_400 as const
export const WEEKLY_PLAN_CYCLE_DAYS = 28 as const
export const WEEKLY_PLAN_WINDOWS_PER_CYCLE = 4 as const
export const TOPUP_PACK_DEFAULT_CYCLE_DAYS = 90 as const
export const MONTHLY_PLAN_DEFAULT_CYCLE_DAYS = 30 as const
export const TRIAL_DEFAULT_CYCLE_DAYS = 14 as const

/**
 * Canonical default cycle duration (in days) when a declarative plan catalog entry omits `billingCycleDays`:
 * - `weekly_rolling` plans default to `28` days (exact 4 × 7-day weekly reset windows — never a 5th reset!)
 * - `project_pack` top-up packs default to `90` days (non-resetting)
 * - `trial_welcome` / `referral_trial` default to `14` days
 * - legacy `monthly_pool` defaults to `30` days
 */
export function resolveDefaultBillingCycleDays(
  planKind?: PlanKind | null,
  resetPolicy?: PoolResetPolicy | null,
): number {
  if (planKind === 'weekly_rolling' || resetPolicy === 'weekly_rolling') {
    return WEEKLY_PLAN_CYCLE_DAYS
  }
  if (planKind === 'project_pack') {
    return TOPUP_PACK_DEFAULT_CYCLE_DAYS
  }
  if (planKind === 'trial_welcome' || planKind === 'referral_trial') {
    return TRIAL_DEFAULT_CYCLE_DAYS
  }
  return MONTHLY_PLAN_DEFAULT_CYCLE_DAYS
}

export interface PlanCycleWindow {
  /** 1-based window index within the subscription cycle (1..4 for 28-day weekly-pool plans). */
  index: number
  startAt: string
  endAt: string
  isFinalWindow: boolean
}

export interface PlanResetSchedule {
  periodStart: string
  periodEnd: string
  cycleDays: number
  resetPolicy: PoolResetPolicy
  windowCount: number
  windows: PlanCycleWindow[]
  /** Exact mid-cycle reset timestamps strictly inside `(periodStart, periodEnd)`. Never includes `periodEnd`. */
  resetTimestamps: string[]
}

export function resetWindowSecondsForPolicy(policy: PoolResetPolicy): number | null {
  if (policy === 'weekly_rolling') return WEEKLY_ROLLING_SECONDS
  if (policy === 'monthly_cycle') return MONTHLY_CYCLE_SECONDS
  if (policy === 'daily_soft_spill') return DAILY_RESET_SECONDS
  return null
}

/**
 * Pure deterministic subscription cycle & reset window calculator.
 * For a 28-day `weekly_rolling` plan (`cycleDays: 28`), produces exact 4 × 7-day windows:
 *   Window 1: [Day 0, Day 7)  -> reset #1 at Day 7
 *   Window 2: [Day 7, Day 14) -> reset #2 at Day 14
 *   Window 3: [Day 14, Day 21) -> reset #3 at Day 21
 *   Window 4: [Day 21, Day 28) -> final window, expires at Day 28 (NEVER a 5th reset!).
 * For a 90-day `project_pack` (`resetPolicy: 'never'`), produces 1 non-resetting 90-day window.
 */
export function computePlanResetSchedule(input: {
  periodStart: Date | number | string
  cycleDays: number
  resetPolicy: PoolResetPolicy
}): PlanResetSchedule {
  const startMs =
    input.periodStart instanceof Date
      ? input.periodStart.getTime()
      : typeof input.periodStart === 'number'
        ? input.periodStart
        : Date.parse(input.periodStart)
  if (!Number.isFinite(startMs)) {
    throw new Error('Invalid periodStart timestamp for computePlanResetSchedule')
  }
  const cycleDays = Math.max(1, Math.floor(input.cycleDays))
  const periodEndMs = startMs + cycleDays * DAILY_RESET_SECONDS * 1000
  const resetSec = resetWindowSecondsForPolicy(input.resetPolicy)

  if (resetSec === null) {
    return {
      periodStart: new Date(startMs).toISOString(),
      periodEnd: new Date(periodEndMs).toISOString(),
      cycleDays,
      resetPolicy: input.resetPolicy,
      windowCount: 1,
      windows: [
        {
          index: 1,
          startAt: new Date(startMs).toISOString(),
          endAt: new Date(periodEndMs).toISOString(),
          isFinalWindow: true,
        },
      ],
      resetTimestamps: [],
    }
  }

  const stepMs = resetSec * 1000
  const windows: PlanCycleWindow[] = []
  const resetTimestamps: string[] = []
  let cursor = startMs
  let idx = 1
  while (cursor < periodEndMs) {
    const nextEnd = Math.min(cursor + stepMs, periodEndMs)
    const isFinalWindow = nextEnd >= periodEndMs
    windows.push({
      index: idx,
      startAt: new Date(cursor).toISOString(),
      endAt: new Date(nextEnd).toISOString(),
      isFinalWindow,
    })
    if (!isFinalWindow) {
      resetTimestamps.push(new Date(nextEnd).toISOString())
    }
    cursor = nextEnd
    idx += 1
  }

  return {
    periodStart: new Date(startMs).toISOString(),
    periodEnd: new Date(periodEndMs).toISOString(),
    cycleDays,
    resetPolicy: input.resetPolicy,
    windowCount: windows.length,
    windows,
    resetTimestamps,
  }
}

/**
 * Locate the active cycle window at `now`, or `null` when before `periodStart` or at/after `periodEnd` (expired).
 */
export function getActivePlanCycleWindow(
  schedule: PlanResetSchedule,
  now: Date | number | string = Date.now(),
): PlanCycleWindow | null {
  const nowMs =
    now instanceof Date ? now.getTime() : typeof now === 'number' ? now : Date.parse(now)
  if (!Number.isFinite(nowMs)) return null
  for (const win of schedule.windows) {
    const startMs = Date.parse(win.startAt)
    const endMs = Date.parse(win.endAt)
    if (nowMs >= startMs && nowMs < endMs) return win
  }
  return null
}

export const CANONICAL_ENTITLEMENT_KEYS = [
  'collaborationModes',
  'maxActiveProjects',
  'liveTeamBoard',
  'meetingCaptureEnabled',
  'meetingCaptureMaxMinutes',
  'wechatChannelsLimit',
  'peerAgentContactsLimit',
] as const
export type CanonicalEntitlementKey = (typeof CANONICAL_ENTITLEMENT_KEYS)[number]

export const OBJECTIVE_METER_KEYS = [
  'ag_frontdesk_tokens',
  'ag_worker_tokens',
  'ag_swarm_tokens',
  'ag_tokens_flash',
  'ag_tokens_standard',
  'ag_tokens_pro',
  'ag_tokens_ultra',
  'moss_asr_seconds',
  'tts_seconds',
  'gotenberg_renders',
  'storage_gb_days',
] as const
export const ObjectiveMeterKeySchema = z.enum(OBJECTIVE_METER_KEYS)
export type ObjectiveMeterKey = z.infer<typeof ObjectiveMeterKeySchema>

export const ObjectiveMeterObservationSchema = z.object({
  meterKey: z.string().trim().min(1).max(64),
  quantity: z.number().nonnegative(),
  breakdown: z.record(z.string(), z.unknown()).default({}),
})
export type ObjectiveMeterObservation = z.infer<typeof ObjectiveMeterObservationSchema>

// ---- 2. Declarative Plan Catalog & Buy-Time Immutable Plan Snapshot --------------------------------------

export const PlanCatalogEntrySchema = z
  .object({
    planId: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{1,63}$/),
    revision: z.string().trim().min(1).max(32).default('r1'),
    label: z.string().trim().min(1).max(120),
    badge: z.string().trim().max(40).optional(),
    summary: z.string().trim().min(1).max(400),
    tierOrder: z.number().int().min(0).max(999).default(0),

    scope: PlanScopeSchema.default('app_scoped'),
    planKind: PlanKindSchema.default('monthly_pool'),
    /** Null/omitted for non-purchasable grant plans (trial_welcome / referral_trial); founder-configured only. */
    priceFen: z.number().int().nonnegative().nullable().default(null),
    priceCredits: z.number().int().nonnegative().nullable().default(null),
    billingCycleDays: z.number().int().min(1).max(3660).nullable().optional(),
    resetPolicy: PoolResetPolicySchema.default('monthly_cycle'),
    /** Pool allowance in unified integer Points (¥1.00 = 100 points) and optional legacy billable tokens. */
    poolPoints: z.number().int().nonnegative().default(0),
    monthlyTokens: z.number().int().nonnegative().optional(),
    /** Optional explicit gated-lane (worker) ceiling inside this pool; remainder stays protected Frontdesk reserve. */
    workerPoolCapPoints: z.number().int().nonnegative().nullable().default(null),
    /** Optional first-spend rolling burst window length in seconds (default 18_000 = 5h when windowCapPoints > 0). */
    windowSeconds: z.number().int().positive().nullable().default(null),
    /** Optional first-spend rolling burst cap in unified Points (`T0 + windowSeconds`); null/0 disables. */
    windowCapPoints: z.number().int().nonnegative().nullable().default(null),
    carryOverUnusedOnRenew: z.boolean().default(false),
    walletOverflow: z.boolean().default(true),
    waiveOutcomeFee: z.boolean().default(true),
    allowImmediateUpload: z.boolean().default(true),

    allowedApps: z.union([z.literal('*'), z.array(z.string().min(1).max(64)).min(1)]).default('*'),
    dailyCapByApp: z.record(z.string().min(1).max(64), z.number().int().nonnegative()).default({}),
    appBurnMultiplier: z.record(z.string().min(1).max(64), z.number().positive().max(10)).default({}),

    entitlements: EntitlementMapSchema.default({}),
    laneQuotaPolicy: PlanLaneQuotaPolicyPatchSchema.optional(),
    featureHighlights: z.array(z.string().trim().min(1).max(160)).max(20).default([]),
    visibleOnPricingPage: z.boolean().default(true),
  })
  .transform((val) => ({
    ...val,
    billingCycleDays:
      val.billingCycleDays === undefined
        ? resolveDefaultBillingCycleDays(val.planKind, val.resetPolicy)
        : val.billingCycleDays,
  }))
export type PlanCatalogEntry = z.infer<typeof PlanCatalogEntrySchema>
export type PlanCatalogEntryInput = z.input<typeof PlanCatalogEntrySchema>

/**
 * Buy-time immutable plan snapshot persisted on `billing_subscriptions.plan_snapshot` (JSONB).
 * Runtime entitlement & lane-quota resolution reads this snapshot FIRST so later catalog edits
 * never retroactively corrupt active subscriber terms.
 */
export const PlanSnapshotSchema = z.object({
  schemaVersion: z.literal('1.0').default('1.0'),
  planId: z.string().min(1).max(64),
  revision: z.string().min(1).max(32).default('r1'),
  label: z.string().min(1).max(120),
  scope: PlanScopeSchema.default('app_scoped'),
  planKind: PlanKindSchema.default('monthly_pool'),
  resetPolicy: PoolResetPolicySchema.default('monthly_cycle'),
  billingCycleDays: z.number().int().min(1).max(3660).nullable().optional(),
  tierOrder: z.number().int().default(0),
  priceFen: z.number().int().nonnegative().nullable().default(null),
  priceCredits: z.number().int().nonnegative().nullable().default(null),
  poolPoints: z.number().int().nonnegative().default(0),
  monthlyTokens: z.number().int().nonnegative().default(0),
  workerPoolCapPoints: z.number().int().nonnegative().nullable().default(null),
  windowSeconds: z.number().int().positive().nullable().default(null),
  windowCapPoints: z.number().int().nonnegative().nullable().default(null),
  carryOverUnusedOnRenew: z.boolean().default(false),
  walletOverflow: z.boolean().default(true),
  allowedApps: z.union([z.literal('*'), z.array(z.string().min(1).max(64))]).default('*'),
  dailyCapByApp: z.record(z.string().min(1).max(64), z.number().int().nonnegative()).default({}),
  appBurnMultiplier: z.record(z.string().min(1).max(64), z.number().positive().max(10)).default({}),
  entitlements: EntitlementMapSchema.default({}),
  laneQuotaPolicy: PlanLaneQuotaPolicyPatchSchema.nullable().default(null),
  capturedAt: z.string().datetime(),
})
export type PlanSnapshot = z.infer<typeof PlanSnapshotSchema>

// ---- 3. Normalized Quota Pool, `BillingSnapshot` v2.0 & `RuntimeEntitlementsSummary` ---------------------

export const BillingQuotaPoolSchema = z.object({
  poolId: z.string().min(1).max(128),
  sourceAuthority: z.enum(['local', 'platform_store']),
  scope: PlanScopeSchema,
  planKind: PlanKindSchema,
  planId: z.string().min(1).max(64),
  planLabel: z.string().min(1).max(120),
  /** Canonical Deduction Priority: 100=trial/referral, 200=app_scoped, 300=platform_universal, 400=wallet */
  priority: z.number().int().min(1).max(999),
  unit: z.enum(['points', 'billable_tokens']),
  totalAmount: z.number().int().nonnegative(),
  usedAmount: z.number().int().nonnegative(),
  remainingAmount: z.number().int().nonnegative(),
  resetPolicy: PoolResetPolicySchema,
  nextResetAt: z.string().datetime().nullable().default(null),
  expiresAt: z.string().datetime().nullable().default(null),
  appBurnMultiplier: z.number().positive().max(10).default(1.0),
  dailyAppCapPoints: z.number().int().nonnegative().nullable().default(null),
  dailyAppUsedPoints: z.number().int().nonnegative().default(0),
  /** Optional first-spend rolling burst window (`T0 + windowSeconds`, synced 1:1 with Store Metered Apps). */
  windowSeconds: z.number().int().positive().nullable().optional(),
  windowCapPoints: z.number().int().nonnegative().nullable().optional(),
  windowUsedPoints: z.number().int().nonnegative().optional(),
  windowResetAt: z.string().datetime().nullable().optional(),
  /** True for daily_pass_compat & 5h burst windows: hitting limit spills to next pool instead of blocking */
  softSpillOnLimit: z.boolean().default(true),
  workerPoolCapAmount: z.number().int().nonnegative().nullable().default(null),
  workerPoolUsedAmount: z.number().int().nonnegative().default(0),
  workerFrozenReason: z.string().max(128).nullable().default(null),
})
export type BillingQuotaPool = z.infer<typeof BillingQuotaPoolSchema>

export const RuntimeEntitlementsSummarySchema = z.object({
  planId: z.string().nullable(),
  planName: z.string().nullable(),
  collaborationModes: z.array(z.string().min(1)).default(['single', 'teamwork']),
  liveTeamBoard: z.boolean().default(false),
  swarmUpgradePlanName: z.string().nullable().default(null),
  reserveEffortLevel: AgyEffortLevelSchema.nullable().default('medium'),
  reserveEffortApplyStrategy: ReserveEffortStrategySchema.default('prompt_only_no_respawn'),
  maxActiveProjects: z.number().int().nonnegative().optional(),
  meetingCaptureEnabled: z.boolean().optional(),
  meetingCaptureMaxMinutes: z.number().int().nonnegative().optional(),
  wechatChannelsLimit: z.number().int().nonnegative().optional(),
  peerAgentContactsLimit: z.number().int().nonnegative().optional(),
})
export type RuntimeEntitlementsSummary = z.infer<typeof RuntimeEntitlementsSummarySchema>

export const BillingSnapshotSchema = z.object({
  schemaVersion: z.literal('2.0').default('2.0'),
  authorityMode: BillingAuthorityModeSchema,
  appId: z.string().min(1).max(64),
  subject: z.string().min(1).max(128),
  storeAccountId: z.string().regex(/^acc_.+$/).nullable().default(null),
  billingAccountId: z.string().min(1).max(128),
  payerType: z.enum(['personal', 'organization']),
  currency: z.literal('CNY').default('CNY'),
  pointsPerYuan: z.literal(100).default(100),
  wallet: z.object({
    localBalancePoints: z.number().int().nonnegative().default(0),
    platformBalancePoints: z.number().int().nonnegative().default(0),
    /** Truthful displayed total balance (`锁底不预扣`, never pre-deducted for reserve floor). */
    effectiveTotalBalancePoints: z.number().int().nonnegative().default(0),
    heldPoints: z.number().int().nonnegative().default(0),
    autoPlatformOverflow: z.boolean().default(true),
    allowWalletDraw: z.boolean().optional(),
  }),
  /** Ordered ascending by (priority, expiresAt ASC NULLS LAST, poolId). */
  pools: z.array(BillingQuotaPoolSchema).default([]),
  activePlan: z
    .object({
      subscriptionId: z.string().min(1),
      planId: z.string().min(1),
      planLabel: z.string().min(1),
      scope: PlanScopeSchema,
      planKind: PlanKindSchema,
      tierOrder: z.number().int().default(0),
      periodStart: z.string().datetime(),
      periodEnd: z.string().datetime().nullable(),
      workerFrozenReason: z.string().max(128).nullable().default(null),
      entitlementsSnapshot: EntitlementMapSchema,
      laneQuotaPolicySnapshot: PlanLaneQuotaPolicyPatchSchema.nullable().default(null),
    })
    .nullable()
    .default(null),
  entitlements: ResolvedEntitlementsSchema,
  syncMeta: z.object({
    fetchedAt: z.string().datetime(),
    staleAfterAt: z.string().datetime(),
    degraded: z.boolean().default(false),
    authoritativeSource: z.enum(['local_pg', 'store_live', 'store_cache_stale', 'hybrid_merged']),
  }),
})
export type BillingSnapshot = z.infer<typeof BillingSnapshotSchema>

// ---- 4. Pure Deterministic 4-Tier Deduction Priority Waterfall Engine ------------------------------------

export const WaterfallDeductionLineSchema = z.object({
  tier: z.enum(['trial', 'app_scoped', 'platform_universal', 'local_wallet', 'platform_wallet']),
  poolId: z.string().min(1),
  planKind: z.string().min(1),
  grossCoveredPoints: z.number().int().nonnegative(),
  poolDebitedPoints: z.number().int().nonnegative(),
  burnMultiplier: z.number().positive().default(1),
  softSpilled: z.boolean().default(false),
  spillReason: z.string().nullable().default(null),
})
export type WaterfallDeductionLine = z.infer<typeof WaterfallDeductionLineSchema>

export const WaterfallDeductionResultSchema = z.object({
  requestedPoints: z.number().int().nonnegative(),
  totalCoveredPoints: z.number().int().nonnegative(),
  totalPoolDebitedPoints: z.number().int().nonnegative(),
  walletDebitedPoints: z.number().int().nonnegative(),
  localWalletDebitedPoints: z.number().int().nonnegative(),
  platformWalletDebitedPoints: z.number().int().nonnegative(),
  unsettledArrearsPoints: z.number().int().nonnegative(),
  softSpillTriggered: z.boolean(),
  lines: z.array(WaterfallDeductionLineSchema),
})
export type WaterfallDeductionResult = z.infer<typeof WaterfallDeductionResultSchema>

export interface EvaluateWaterfallDeductionInput {
  amountPoints: number
  isGatedLane: boolean
  pools: readonly BillingQuotaPool[]
  localWalletPoints: number
  platformWalletPoints?: number
  autoPlatformOverflow?: boolean
  allowWalletDraw?: boolean
  protectedFloorPoints: number
  /** When false (gated lane), wallet spend never crosses protectedFloorPoints. */
  allowProtectedFloorDraw: boolean
  /** Optional deterministic wall-clock timestamp (ms) for testing 5h window expiry. */
  nowMs?: number
}

export interface EffectiveWindowUsageState {
  enabled: boolean
  active: boolean
  windowSeconds: number | null
  windowCapPoints: number | null
  effectiveWindowUsedPoints: number
  windowRemainingPoints: number | null
  windowResetAt: string | null
}

/**
 * Pure O(1) evaluator for optional first-spend rolling burst windows (`T0 + windowSeconds`, default 5h):
 * - Disabled when `windowCapPoints` is null/0.
 * - Idle or expired when `windowResetAt` is null or `<= nowMs` (`effectiveWindowUsedPoints = 0`).
 * - Active when `windowResetAt > nowMs` (`windowRemainingPoints = max(0, cap - used)`).
 */
export function computeEffectiveWindowUsage(
  pool: {
    windowSeconds?: number | null
    windowCapPoints?: number | null
    windowUsedPoints?: number | null
    windowResetAt?: string | null
  },
  nowMs = Date.now(),
): EffectiveWindowUsageState {
  const rawCap = pool.windowCapPoints
  if (rawCap === null || rawCap === undefined || !Number.isFinite(rawCap) || rawCap <= 0) {
    return {
      enabled: false,
      active: false,
      windowSeconds: null,
      windowCapPoints: null,
      effectiveWindowUsedPoints: 0,
      windowRemainingPoints: null,
      windowResetAt: null,
    }
  }
  const cap = Math.floor(rawCap)
  const rawSecs = pool.windowSeconds
  const secs =
    rawSecs !== null && rawSecs !== undefined && Number.isFinite(rawSecs) && rawSecs > 0
      ? Math.floor(rawSecs)
      : DEFAULT_ROLLING_WINDOW_SECONDS
  const resetMs = pool.windowResetAt ? Date.parse(pool.windowResetAt) : NaN
  const active = Number.isFinite(resetMs) && resetMs > nowMs
  const used = active ? Math.max(0, Math.floor(Number(pool.windowUsedPoints ?? 0))) : 0
  return {
    enabled: true,
    active,
    windowSeconds: secs,
    windowCapPoints: cap,
    effectiveWindowUsedPoints: used,
    windowRemainingPoints: Math.max(0, cap - used),
    windowResetAt: active ? new Date(resetMs).toISOString() : null,
  }
}

export function resolvePoolPriority(scope: PlanScope, planKind: PlanKind): number {
  if (planKind === 'trial_welcome' || planKind === 'referral_trial') {
    return POOL_PRIORITY_TIERS.TRIAL
  }
  if (scope === 'app_scoped' || scope === 'bundle') {
    return POOL_PRIORITY_TIERS.APP_SCOPED
  }
  return POOL_PRIORITY_TIERS.PLATFORM_UNIVERSAL
}

function comparePoolsForWaterfall(a: BillingQuotaPool, b: BillingQuotaPool): number {
  if (a.priority !== b.priority) return a.priority - b.priority
  const expA = a.expiresAt ? Date.parse(a.expiresAt) : Number.MAX_SAFE_INTEGER
  const expB = b.expiresAt ? Date.parse(b.expiresAt) : Number.MAX_SAFE_INTEGER
  if (expA !== expB) return expA - expB
  // Within same priority & expiry, burn resetting pools first so non-resetting project_pack acts as spillover
  const kindRank = (k: PlanKind): number =>
    k === 'trial_welcome' || k === 'referral_trial'
      ? 0
      : k === 'daily_pass_compat'
        ? 1
        : k === 'weekly_rolling'
          ? 2
          : k === 'monthly_pool'
            ? 3
            : 4
  const rk = kindRank(a.planKind) - kindRank(b.planKind)
  if (rk !== 0) return rk
  return a.poolId.localeCompare(b.poolId)
}

function tierLabelForPool(pool: BillingQuotaPool): WaterfallDeductionLine['tier'] {
  if (pool.priority < POOL_PRIORITY_TIERS.APP_SCOPED) return 'trial'
  if (pool.priority < POOL_PRIORITY_TIERS.PLATFORM_UNIVERSAL) return 'app_scoped'
  return 'platform_universal'
}

/**
 * Pure deterministic 4-Tier Deduction Priority Waterfall:
 *   Tier 1 (100): trial_welcome / referral_trial (respects workerPoolCapAmount & workerFrozenReason)
 *   Tier 2 (200): app_scoped plans & project_pack (burst-friendly, zero daily lockout)
 *   Tier 3 (300): platform_universal plans (applies appBurnMultiplier & dailyAppCapPoints with soft-spill)
 *   Tier 4 (400): wallet (local -> platform overflow, strictly preserving protectedFloorPoints for gated lanes)
 */
export function evaluateWaterfallDeduction(
  input: EvaluateWaterfallDeductionInput,
): WaterfallDeductionResult {
  const requested = Math.max(0, Math.floor(Number.isFinite(input.amountPoints) ? input.amountPoints : 0))
  if (requested === 0) {
    return {
      requestedPoints: 0,
      totalCoveredPoints: 0,
      totalPoolDebitedPoints: 0,
      walletDebitedPoints: 0,
      localWalletDebitedPoints: 0,
      platformWalletDebitedPoints: 0,
      unsettledArrearsPoints: 0,
      softSpillTriggered: false,
      lines: [],
    }
  }

  let remainingGross = requested
  let totalPoolDebitedPoints = 0
  let softSpillTriggered = false
  const lines: WaterfallDeductionLine[] = []
  const nowMs = input.nowMs ?? Date.now()

  const sortedPools = [...input.pools]
    .filter((p) => p.unit === 'points')
    .sort(comparePoolsForWaterfall)

  for (const pool of sortedPools) {
    if (remainingGross <= 0) break
    const poolRem = Math.max(0, Math.floor(pool.remainingAmount))
    if (poolRem <= 0) continue

    // Anti-farming / trial worker freeze guard: gated lanes CANNOT draw from frozen worker pool
    if (input.isGatedLane && pool.workerFrozenReason) {
      softSpillTriggered = true
      continue
    }

    let maxPoolDebit = poolRem
    let spillReason: string | null = null

    // Optional first-spend rolling burst window (`T0 + 5h`) -> seamless soft-spill to project_pack / wallet!
    const winState = computeEffectiveWindowUsage(pool, nowMs)
    if (winState.enabled && winState.windowRemainingPoints !== null) {
      if (winState.windowRemainingPoints < maxPoolDebit) {
        maxPoolDebit = winState.windowRemainingPoints
        spillReason = 'window_5h_soft_spill'
      }
    }

    // Trial / tier explicit worker taste cap (keeps remainder strictly for Frontdesk reserve!)
    if (input.isGatedLane && pool.workerPoolCapAmount !== null && pool.workerPoolCapAmount !== undefined) {
      const workerRem = Math.max(0, Math.floor(pool.workerPoolCapAmount) - Math.floor(pool.workerPoolUsedAmount))
      if (workerRem < maxPoolDebit) {
        maxPoolDebit = workerRem
        spillReason = 'worker_pool_cap_reached'
      }
    }

    // Per-app daily cap (e.g. daily_pass_compat or anti-arbitrage dailyCapByApp -> graceful soft-spill!)
    if (pool.dailyAppCapPoints !== null && pool.dailyAppCapPoints !== undefined) {
      const dailyRem = Math.max(0, Math.floor(pool.dailyAppCapPoints) - Math.floor(pool.dailyAppUsedPoints))
      if (dailyRem < maxPoolDebit) {
        maxPoolDebit = dailyRem
        spillReason = pool.planKind === 'daily_pass_compat' ? 'daily_pass_soft_spill' : 'daily_app_cap_soft_spill'
      }
    }

    if (maxPoolDebit <= 0) {
      if (spillReason && pool.softSpillOnLimit) {
        softSpillTriggered = true
      }
      continue
    }

    const multBps = Math.max(1, Math.round((pool.appBurnMultiplier || 1) * 10_000))
    const neededPoolDebit = Math.ceil((remainingGross * multBps) / 10_000)

    let actualPoolDebit: number
    let grossCovered: number
    if (neededPoolDebit <= maxPoolDebit) {
      actualPoolDebit = neededPoolDebit
      grossCovered = remainingGross
    } else {
      actualPoolDebit = maxPoolDebit
      grossCovered = Math.min(remainingGross, Math.floor((actualPoolDebit * 10_000) / multBps))
      if (grossCovered <= 0 && actualPoolDebit > 0) {
        grossCovered = 1
      }
    }

    const hitCapAndSpilled = grossCovered < remainingGross && Boolean(spillReason) && pool.softSpillOnLimit
    if (hitCapAndSpilled) {
      softSpillTriggered = true
    }

    if (grossCovered > 0) {
      lines.push({
        tier: tierLabelForPool(pool),
        poolId: pool.poolId,
        planKind: pool.planKind,
        grossCoveredPoints: grossCovered,
        poolDebitedPoints: actualPoolDebit,
        burnMultiplier: multBps / 10_000,
        softSpilled: hitCapAndSpilled,
        spillReason: hitCapAndSpilled ? spillReason : null,
      })
      remainingGross -= grossCovered
      totalPoolDebitedPoints += actualPoolDebit
    }
  }

  // Tier 4: Wallet (Local App Wallet -> Platform Universal Wallet overflow) with protected Frontdesk floor!
  let localWalletDebitedPoints = 0
  let platformWalletDebitedPoints = 0

  if (remainingGross > 0 && input.allowWalletDraw !== false) {
    const localBal = Math.max(0, Math.floor(input.localWalletPoints))
    const platformBal = input.autoPlatformOverflow !== false
      ? Math.max(0, Math.floor(input.platformWalletPoints ?? 0))
      : 0
    const combinedWallet = localBal + platformBal
    const floor = input.allowProtectedFloorDraw
      ? 0
      : Math.max(0, Math.floor(input.protectedFloorPoints))
    let totalWalletSpendable = Math.max(0, combinedWallet - floor)

    if (totalWalletSpendable > 0) {
      const localTake = Math.min(remainingGross, localBal, totalWalletSpendable)
      if (localTake > 0) {
        localWalletDebitedPoints = localTake
        remainingGross -= localTake
        totalWalletSpendable -= localTake
        lines.push({
          tier: 'local_wallet',
          poolId: 'wallet:local',
          planKind: 'wallet',
          grossCoveredPoints: localTake,
          poolDebitedPoints: localTake,
          burnMultiplier: 1,
          softSpilled: false,
          spillReason: null,
        })
      }

      if (remainingGross > 0 && platformBal > 0 && totalWalletSpendable > 0) {
        const platformTake = Math.min(remainingGross, platformBal, totalWalletSpendable)
        if (platformTake > 0) {
          platformWalletDebitedPoints = platformTake
          remainingGross -= platformTake
          lines.push({
            tier: 'platform_wallet',
            poolId: 'wallet:platform',
            planKind: 'wallet',
            grossCoveredPoints: platformTake,
            poolDebitedPoints: platformTake,
            burnMultiplier: 1,
            softSpilled: false,
            spillReason: null,
          })
        }
      }
    }
  }

  const walletDebitedPoints = localWalletDebitedPoints + platformWalletDebitedPoints
  const totalCoveredPoints = requested - remainingGross

  return {
    requestedPoints: requested,
    totalCoveredPoints,
    totalPoolDebitedPoints,
    walletDebitedPoints,
    localWalletDebitedPoints,
    platformWalletDebitedPoints,
    unsettledArrearsPoints: remainingGross,
    softSpillTriggered,
    lines,
  }
}

// ---- 5. Soft 5-Hour Pace Advisory (Non-Blocking; Zero Cache-Miss Telemetry) -----------------------------

export const DEFAULT_SOFT_5H_PACE_WINDOW_SECONDS = DEFAULT_ROLLING_WINDOW_SECONDS
export const DEFAULT_SOFT_5H_PACE_WARN_RATIO_BPS = 2500 as const
export const DEFAULT_SOFT_5H_PACE_COOLDOWN_SECONDS = 3600 as const

export const Soft5hPaceAdvisoryConfigSchema = z.object({
  enabled: z.boolean().default(true),
  windowSeconds: z
    .number()
    .int()
    .min(300)
    .max(86_400)
    .default(DEFAULT_SOFT_5H_PACE_WINDOW_SECONDS),
  /** Basis points of the weekly pool burned in the rolling 5h window that triggers a gentle pace hint (default 2500 = 25%). */
  warnRatioBps: z
    .number()
    .int()
    .min(100)
    .max(10_000)
    .default(DEFAULT_SOFT_5H_PACE_WARN_RATIO_BPS),
  /** Minimum cooldown between consecutive pace hints per project (seconds). */
  cooldownSeconds: z
    .number()
    .int()
    .min(0)
    .max(86_400)
    .default(DEFAULT_SOFT_5H_PACE_COOLDOWN_SECONDS),
})
export type Soft5hPaceAdvisoryConfig = z.infer<typeof Soft5hPaceAdvisoryConfigSchema>

export const Soft5hPaceAdvisorySchema = z.object({
  triggered: z.boolean(),
  enabled: z.boolean(),
  /** Always false: soft 5h pace advisory NEVER hard-blocks tool calls or worker dispatches. */
  hardBlocked: z.literal(false),
  windowHours: z.number().positive(),
  rolling5hPointsBurned: z.number().int().nonnegative(),
  weeklyPoolTotalPoints: z.number().int().nonnegative(),
  weeklyPoolRemainingPoints: z.number().int().nonnegative(),
  burnPercentOfWeeklyPool: z.number().int().nonnegative(),
  warnThresholdPercent: z.number().int().min(1).max(100),
  nextWeeklyResetAt: z.string().datetime().nullable(),
  /** Concise non-intrusive hint for the primary Agent (null when not triggered or disabled). */
  agentHint: z.string().max(400).nullable(),
})
export type Soft5hPaceAdvisory = z.infer<typeof Soft5hPaceAdvisorySchema>

export interface EvaluateSoft5hPaceAdvisoryInput {
  config: Partial<Soft5hPaceAdvisoryConfig>
  rolling5hPointsBurned: number
  weeklyPoolTotalPoints: number
  weeklyPoolRemainingPoints: number
  nextWeeklyResetAt?: string | null
}

/**
 * Pure deterministic evaluator for the Soft 5h Pace Advisory.
 * - Compares rolling 5h weighted points burn against the active weekly pool threshold.
 * - NEVER hard-blocks (`hardBlocked: false` invariant); only weekly/total pool enforces hard quota.
 * - Strictly omits all cache-miss / cache-drop / cache-hit telemetry fields.
 */
export function evaluateSoft5hPaceAdvisory(
  input: EvaluateSoft5hPaceAdvisoryInput,
): Soft5hPaceAdvisory {
  const cfg = Soft5hPaceAdvisoryConfigSchema.parse(input.config)
  const burned = Math.max(
    0,
    Math.floor(Number.isFinite(input.rolling5hPointsBurned) ? input.rolling5hPointsBurned : 0),
  )
  const total = Math.max(
    0,
    Math.floor(Number.isFinite(input.weeklyPoolTotalPoints) ? input.weeklyPoolTotalPoints : 0),
  )
  const remaining = Math.max(
    0,
    Math.floor(Number.isFinite(input.weeklyPoolRemainingPoints) ? input.weeklyPoolRemainingPoints : 0),
  )
  const windowHours = Math.max(0.5, Math.round((cfg.windowSeconds / 3600) * 10) / 10)
  const warnThresholdPercent = Math.max(1, Math.min(100, Math.round(cfg.warnRatioBps / 100)))
  const nextReset = input.nextWeeklyResetAt ?? null

  if (!cfg.enabled || total <= 0) {
    return {
      triggered: false,
      enabled: cfg.enabled,
      hardBlocked: false,
      windowHours,
      rolling5hPointsBurned: burned,
      weeklyPoolTotalPoints: total,
      weeklyPoolRemainingPoints: remaining,
      burnPercentOfWeeklyPool: total > 0 ? Math.floor((burned * 100) / total) : 0,
      warnThresholdPercent,
      nextWeeklyResetAt: nextReset,
      agentHint: null,
    }
  }

  const burnBps = Number((BigInt(burned) * 10_000n) / BigInt(total))
  const burnPercentOfWeeklyPool = Math.floor(burnBps / 100)
  const triggered = burned > 0 && burnBps >= cfg.warnRatioBps
  const agentHint = triggered
    ? `Soft pace advisory (non-blocking): ~${burnPercentOfWeeklyPool}% of the weekly pool (${burned}/${total} pts) was used in the last ${windowHours}h (${remaining} pts left this week). Consider pacing heavy multi-agent work smoothly.`
    : null

  return {
    triggered,
    enabled: true,
    hardBlocked: false,
    windowHours,
    rolling5hPointsBurned: burned,
    weeklyPoolTotalPoints: total,
    weeklyPoolRemainingPoints: remaining,
    burnPercentOfWeeklyPool,
    warnThresholdPercent,
    nextWeeklyResetAt: nextReset,
    agentHint,
  }
}
