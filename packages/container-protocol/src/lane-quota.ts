// Declarative Multi-Lane Quota Substrate & Dual-Pool Frontdesk Reserve (`主顾问保底保护线 / 锁底不预扣`).
// Pure deterministic integer-arithmetic engine (zero DB / zero framework deps / zero float drift).
import { z } from 'zod'
import type { UsageOverageMode } from './catalog.ts'
import type { BillingAccountType, ProjectQuotaStatus } from './domain.ts'

export const LANE_QUOTA_RESERVE_MODES = ['fixed', 'percent_clamped'] as const
export const LaneQuotaReserveModeSchema = z.enum(LANE_QUOTA_RESERVE_MODES)
export type LaneQuotaReserveMode = z.infer<typeof LaneQuotaReserveModeSchema>

export const WORKER_QUOTA_STATES = ['available', 'reserve_only', 'exhausted'] as const
export const WorkerQuotaStateSchema = z.enum(WORKER_QUOTA_STATES)
export type WorkerQuotaState = z.infer<typeof WorkerQuotaStateSchema>

export const LANE_QUOTA_POLICY_SOURCES = [
  'account_override',
  'env_override',
  'active_plan_snapshot',
  'recipe_default',
  'platform_default',
] as const
export const LaneQuotaPolicySourceSchema = z.enum(LANE_QUOTA_POLICY_SOURCES)
export type LaneQuotaPolicySource = z.infer<typeof LaneQuotaPolicySourceSchema>

export const AGY_EFFORT_LEVELS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export const AgyEffortLevelSchema = z.enum(AGY_EFFORT_LEVELS)
export type AgyEffortLevel = z.infer<typeof AgyEffortLevelSchema>

export const RESERVE_EFFORT_STRATEGIES = [
  'cli_flag_respawn',
  'prompt_only_no_respawn',
  'disabled',
] as const
export const ReserveEffortStrategySchema = z.enum(RESERVE_EFFORT_STRATEGIES)
export type ReserveEffortStrategy = z.infer<typeof ReserveEffortStrategySchema>

export const LANE_CLASSES = ['protected', 'gated', 'unrestricted'] as const
export const LaneClassSchema = z.enum(LANE_CLASSES)
export type LaneClass = z.infer<typeof LaneClassSchema>

export const LANE_DECISION_STATES = [
  'available',
  'reserve_only',
  'exhausted',
  'daily_cap_reached',
] as const
export const LaneDecisionStateSchema = z.enum(LANE_DECISION_STATES)
export type LaneDecisionState = z.infer<typeof LaneDecisionStateSchema>

export const LaneQuotaMessagesSchema = z.object({
  /** Shown to customer / returned to Frontdesk when a gated lane hits the protected floor. */
  workerReserveProtected: z.string().trim().min(1).max(600).optional(),
  /** Shown when total balance + reserve are both exhausted. */
  workerPoolExhausted: z.string().trim().min(1).max(600).optional(),
  /**
   * Calm inline breakdown rendered under Total Balance in U1 modal.
   * Supports safe placeholders: {workerSpendableYuan}, {protectedFloorYuan}.
   */
  inlineBalanceBreakdownTemplate: z.string().trim().min(1).max(300).optional(),
  /** Custom anti-bypass reminder injected into protected-lane prompt while gated lanes are paused. */
  frontdeskAntiBypassNote: z.string().trim().min(1).max(800).optional(),
  /** Tail-appended consultative upgrade advisor guidance injected only inside current turn notice (never system prompt prefix). */
  frontdeskUpgradeAdvisorNote: z.string().trim().min(1).max(1000).optional(),
})
export type LaneQuotaMessages = z.infer<typeof LaneQuotaMessagesSchema>

const LaneQuotaPolicyBaseShape = {
  enabled: z.boolean().default(true),
  /**
   * - 'fixed' (recommended default): constant target reserveCredits (rock-steady floor that never
   *   shrinks as gated lanes spend).
   * - 'percent_clamped': clamp(floor(balance * reservePercentBps / 10000), reserveMinCredits, reserveMaxCredits),
   *   always enforcing reserveMinCredits as an inviolable floor.
   */
  reserveMode: LaneQuotaReserveModeSchema.default('fixed'),
  /** Wallet reserve target when reserveMode === 'fixed' (integer credits; ¥1.00 = 100 credits). */
  reserveCredits: z.number().int().nonnegative().default(1000),
  /** Optional organization-wallet reserve override when reserveMode === 'fixed' (defaults to reserveCredits). */
  orgReserveCredits: z.number().int().nonnegative().optional(),
  /** Basis points used when reserveMode === 'percent_clamped' (1000 = 10%, max 5000 = 50%). */
  reservePercentBps: z.number().int().min(0).max(5000).default(1000),
  /** Minimum credit floor when reserveMode === 'percent_clamped'. */
  reserveMinCredits: z.number().int().nonnegative().default(500),
  /** Maximum credit cap when reserveMode === 'percent_clamped'. */
  reserveMaxCredits: z.number().int().nonnegative().default(1000),

  /** Constant-denominator token-pool reserve (Monthly Pass / Included / Hard Cap / Org Member / Daily Cap). */
  tokenPoolReservePctBps: z.number().int().min(0).max(5000).default(1500),
  tokenPoolReserveFloor: z.number().int().nonnegative().default(30_000),
  tokenPoolReserveCap: z.number().int().nonnegative().default(300_000),

  /** Lanes permitted to draw down through the protected floor (default: ['frontdesk']). */
  protectedLanes: z.array(z.string().trim().min(1).max(64)).min(1).max(16).default(['frontdesk']),
  /** Lanes cleanly gated once spendable balance reaches protected floor (default: ['worker', 'meeting_asr']). */
  gatedLanes: z.array(z.string().trim().min(1).max(64)).max(16).default(['worker', 'meeting_asr']),

  /** Optional extensible per-lane daily billable-token fair-use caps (empty = disabled, 0 SQL overhead). */
  perLaneFairUseDailyCaps: z
    .record(z.string().trim().min(1).max(64), z.number().int().nonnegative())
    .default({}),

  /** Concurrent dispatch soft-lease parameters (prevents parallel worker stampedes). */
  workerLeaseCredits: z.number().int().nonnegative().default(200),
  workerLeaseTokens: z.number().int().nonnegative().default(30_000),
  workerLeaseTtlSeconds: z.number().int().min(60).max(3600).default(900),

  /** Anti-bypass foreground write cap (bytes; 0 = disabled) while gated lanes are paused (exempts README.md). */
  protectedLaneMaxWriteBytesWhenGated: z.number().int().nonnegative().default(16_384),

  /** Cache-preserving monotonic step-down effort during `reserve_only` (default STRICTLY 'medium', NEVER 'low'!). */
  reserveEffortLevel: AgyEffortLevelSchema.nullable().default('medium'),
  /** Rollout/rollback strategy for applying `reserveEffortLevel` on warm Frontdesk sessions. */
  reserveEffortApplyStrategy: ReserveEffortStrategySchema.default('prompt_only_no_respawn'),

  /** App-customizable customer/agent copy (zero hardcoded vertical copy inside core engine). */
  messages: LaneQuotaMessagesSchema.optional(),
}

export const PlanLaneQuotaPolicyPatchSchema = z.object(LaneQuotaPolicyBaseShape).partial()
export type PlanLaneQuotaPolicyPatch = z.infer<typeof PlanLaneQuotaPolicyPatchSchema>

export const LaneQuotaPolicySchema = z
  .object({
    ...LaneQuotaPolicyBaseShape,
    /** Optional per-plan fine-grained Frontdesk Reserve + Worker Taste Pool overrides keyed by planId. */
    planLanePolicies: z
      .record(z.string().trim().min(1).max(64), PlanLaneQuotaPolicyPatchSchema)
      .optional(),
  })
  .superRefine((val, ctx) => {
    if (val.reserveMaxCredits < val.reserveMinCredits) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['reserveMaxCredits'],
        message: 'reserveMaxCredits must be >= reserveMinCredits',
      })
    }
    const overlap = val.protectedLanes.filter((l) => val.gatedLanes.includes(l))
    if (overlap.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['gatedLanes'],
        message: `Lanes cannot appear in both protectedLanes and gatedLanes: ${overlap.join(', ')}`,
      })
    }
  })
export type LaneQuotaPolicy = z.infer<typeof LaneQuotaPolicySchema>

export const DEFAULT_LANE_QUOTA_MESSAGES = Object.freeze({
  workerReserveProtected:
    '当前专才推进额度已触及主顾问预留保护线，无法新启动后台批量成稿；您仍可随时与我对话咨询或查看现有文件，补充额度后即可继续推进全量生成。',
  workerPoolExhausted:
    '当前账户可用额度已用尽，自动处理已暂停；历史记录与已生成文件仍可随时查看和下载，充值或续费后将自动恢复。',
  inlineBalanceBreakdownTemplate:
    '专才推进可用 ¥{workerSpendableYuan} · 主顾问常驻保护 ¥{protectedFloorYuan}（防后台任务用尽余额导致无法对话）',
  frontdeskAntiBypassNote:
    'Do NOT ghostwrite full multi-chapter deliverables, lengthy full drafts, or bulk rewrites in foreground chat or via large container_space_write calls to bypass paused background specialists. Q&A, concise analysis, outlines, README updates, and targeted light edits remain completely welcome.',
  frontdeskUpgradeAdvisorNote:
    "While background specialist drafting is paused at the protected dialogue floor, you remain the customer's trusted primary business advisor AND consultative upgrade guide. Answer their questions thoroughly from existing files, help them inspect or refine plans, and when they express interest in continuing full generation or unlocking expert-panel collaboration, concisely explain their current remaining allowance and recommend the best-fit next tier cleanly—without pushy sales language or exposing internal billing mechanics.",
})

export const DEFAULT_LANE_QUOTA_POLICY: LaneQuotaPolicy = LaneQuotaPolicySchema.parse({})

export const LaneUsageMetricsSchema = z.object({
  billableTokens: z.number().int().nonnegative().default(0),
  creditsCharged: z.number().int().nonnegative().default(0),
  arrearsCredits: z.number().int().nonnegative().default(0),
})
export type LaneUsageMetrics = z.infer<typeof LaneUsageMetricsSchema>

export const LaneSpendableStatusSchema = z.object({
  laneClass: LaneClassSchema,
  spendableCredits: z.number().int().nonnegative(),
  availableCredits: z.number().int().nonnegative(),
  spendablePassTokens: z.number().int().nonnegative(),
  spendableIncludedTokens: z.number().int().nonnegative(),
  state: LaneDecisionStateSchema,
  dailyTokensUsed: z.number().int().nonnegative().default(0),
  dailyTokenCap: z.number().int().nonnegative().nullable().default(null),
})
export type LaneSpendableStatus = z.infer<typeof LaneSpendableStatusSchema>

export const LaneQuotaPolicyMetaSchema = z.object({
  source: LaneQuotaPolicySourceSchema,
  reserveMode: LaneQuotaReserveModeSchema,
  reserveCredits: z.number().int().nonnegative(),
  orgReserveCredits: z.number().int().nonnegative().optional(),
  reservePercentBps: z.number().int().min(0).max(5000),
  reserveMinCredits: z.number().int().nonnegative(),
  reserveMaxCredits: z.number().int().nonnegative(),
  protectedLanes: z.array(z.string()),
  gatedLanes: z.array(z.string()),
  reserveEffortLevel: AgyEffortLevelSchema.nullable().default('medium'),
  reserveEffortApplyStrategy: ReserveEffortStrategySchema.default('prompt_only_no_respawn'),
  messages: z.object({
    workerReserveProtected: z.string(),
    workerPoolExhausted: z.string(),
    inlineBalanceBreakdownTemplate: z.string(),
    frontdeskAntiBypassNote: z.string(),
    frontdeskUpgradeAdvisorNote: z.string(),
  }),
})
export type LaneQuotaPolicyMeta = z.infer<typeof LaneQuotaPolicyMetaSchema>

export const LaneQuotaDecisionSchema = z.object({
  lane: z.string().min(1),
  laneClass: LaneClassSchema,
  allowed: z.boolean(),
  state: LaneDecisionStateSchema,
  reason: z.string().min(1),
  totalBalanceCredits: z.number().int().nonnegative(),
  targetReserveCredits: z.number().int().nonnegative(),
  protectedFrontdeskFloor: z.number().int().nonnegative(),
  laneSpendableCredits: z.number().int().nonnegative(),
  laneAvailableCredits: z.number().int().nonnegative(),
  laneSpendablePassTokens: z.number().int().nonnegative(),
  laneAvailablePassTokens: z.number().int().nonnegative(),
  laneSpendableIncludedTokens: z.number().int().nonnegative(),
  laneAvailableIncludedTokens: z.number().int().nonnegative(),
  passReserveTargetTokens: z.number().int().nonnegative(),
  includedReserveTargetTokens: z.number().int().nonnegative(),
  dailyTokensUsed: z.number().int().nonnegative(),
  dailyTokenCap: z.number().int().nonnegative().nullable(),
  allowWalletDraw: z.boolean().optional(),
  monthlyPassOnly: z.boolean().optional(),
  windowResetAt: z.string().datetime().nullable().optional(),
  customerMessage: z.string().optional(),
})
export type LaneQuotaDecision = z.infer<typeof LaneQuotaDecisionSchema>

export const LaneQuotaSummarySchema = z.object({
  enabled: z.boolean(),
  allowWalletDraw: z.boolean().optional(),
  monthlyPassOnly: z.boolean().optional(),
  totalBalanceCredits: z.number().int().nonnegative(),
  targetReserveCredits: z.number().int().nonnegative(),
  protectedFloorCredits: z.number().int().nonnegative(),
  workerSpendableCredits: z.number().int().nonnegative(),
  workerQuotaState: WorkerQuotaStateSchema,
  activeWorkerLeases: z.number().int().nonnegative().default(0),
  activeLeasedCredits: z.number().int().nonnegative().default(0),
  activeLeasedPassTokens: z.number().int().nonnegative().default(0),
  activeLeasedIncludedTokens: z.number().int().nonnegative().default(0),
  passReserveTargetTokens: z.number().int().nonnegative().default(0),
  includedReserveTargetTokens: z.number().int().nonnegative().default(0),
  workerArrearsCredits: z.number().int().nonnegative().default(0),
  windowResetAt: z.string().datetime().nullable().optional(),
  spendableByLane: z.record(z.string(), LaneSpendableStatusSchema),
  perLaneUsage: z.record(z.string(), LaneUsageMetricsSchema),
  policyMeta: LaneQuotaPolicyMetaSchema,
})
export type LaneQuotaSummary = z.infer<typeof LaneQuotaSummarySchema>

export interface LaneQuotaAccountSnapshot {
  payerType: BillingAccountType
  totalBalanceCredits: number
  /** When false (monthly-pass + free-trial only app), wallet balance is NEVER spendable quota. */
  allowWalletDraw?: boolean
  overageMode: UsageOverageMode | null
  minCreditsToContinue: number
  projectQuotaBlocked: boolean
  projectQuotaStatus: ProjectQuotaStatus
  /** Layer 1: Active Monthly Pass */
  monthlyPassTokensTotal: number | null
  monthlyPassTokensUsed: number
  /** Layer 2: Per-Project Included Allowance */
  effectiveIncludedTokens: number
  nonPassBillableTokens: number
  /** Hard & Org Member Caps */
  hardCapTokens: number | null
  billableTokens: number
  memberMonthlyTokenLimit: number | null
  memberMonthlyTokensUsed: number
  /** Free-trial / paid daily account cap (from access-gate) */
  dailyAccountTokenCap?: number
  dailyAccountTokensUsed?: number
  /** Active soft-leases currently held by in-flight gated dispatches */
  activeLeasedCredits?: number
  activeLeasedPassTokens?: number
  activeLeasedIncludedTokens?: number
  activeWorkerLeases?: number
  /** Unsettled gated-lane overrun isolated from protected floor */
  workerArrearsCredits?: number
  /** Optional per-lane daily usage map (populated only when perLaneFairUseDailyCaps is non-empty) */
  perLaneDailyTokensUsed?: Record<string, number>
  /** Optional per-lane cumulative totals for summary rendering */
  perLaneUsage?: Record<string, LaneUsageMetrics>
  /** Optional normalized multi-tier quota pools (Trial / App / Platform Universal) from BillingSnapshot */
  pools?: ReadonlyArray<{
    poolId: string
    planKind: string
    unit: 'points' | 'billable_tokens'
    totalAmount: number
    usedAmount: number
    remainingAmount: number
    dailyAppCapPoints?: number | null
    dailyAppUsedPoints?: number
    windowSeconds?: number | null
    windowCapPoints?: number | null
    windowUsedPoints?: number
    windowResetAt?: string | null
    softSpillOnLimit?: boolean
    workerPoolCapAmount?: number | null
    workerPoolUsedAmount?: number
    workerFrozenReason?: string | null
  }>
  /** Optional deterministic wall-clock timestamp (ms) for 5h window expiry evaluation */
  nowMs?: number
}

export function resolveLaneQuotaMessages(policy: LaneQuotaPolicy): {
  workerReserveProtected: string
  workerPoolExhausted: string
  inlineBalanceBreakdownTemplate: string
  frontdeskAntiBypassNote: string
  frontdeskUpgradeAdvisorNote: string
} {
  return {
    workerReserveProtected:
      policy.messages?.workerReserveProtected ?? DEFAULT_LANE_QUOTA_MESSAGES.workerReserveProtected,
    workerPoolExhausted:
      policy.messages?.workerPoolExhausted ?? DEFAULT_LANE_QUOTA_MESSAGES.workerPoolExhausted,
    inlineBalanceBreakdownTemplate:
      policy.messages?.inlineBalanceBreakdownTemplate ??
      DEFAULT_LANE_QUOTA_MESSAGES.inlineBalanceBreakdownTemplate,
    frontdeskAntiBypassNote:
      policy.messages?.frontdeskAntiBypassNote ?? DEFAULT_LANE_QUOTA_MESSAGES.frontdeskAntiBypassNote,
    frontdeskUpgradeAdvisorNote:
      policy.messages?.frontdeskUpgradeAdvisorNote ??
      DEFAULT_LANE_QUOTA_MESSAGES.frontdeskUpgradeAdvisorNote,
  }
}

export function classifyLane(lane: string, policy: LaneQuotaPolicy): LaneClass {
  if (policy.protectedLanes.includes(lane)) return 'protected'
  if (policy.gatedLanes.includes(lane)) return 'gated'
  return 'unrestricted'
}

export function computeWalletTargetReserveCredits(
  spendableBalance: number,
  payerType: BillingAccountType,
  policy: LaneQuotaPolicy,
): number {
  if (!policy.enabled) return 0
  const balance = Math.max(0, Math.floor(Number.isFinite(spendableBalance) ? spendableBalance : 0))
  if (policy.reserveMode === 'percent_clamped') {
    const pctRaw = Number((BigInt(balance) * BigInt(policy.reservePercentBps)) / 10_000n)
    return Math.min(policy.reserveMaxCredits, Math.max(policy.reserveMinCredits, pctRaw))
  }
  return payerType === 'organization'
    ? (policy.orgReserveCredits ?? policy.reserveCredits)
    : policy.reserveCredits
}

export function computeTokenPoolReserveTarget(
  poolTotal: number,
  policy: LaneQuotaPolicy,
): number {
  if (!policy.enabled || !Number.isFinite(poolTotal) || poolTotal <= 0 || policy.tokenPoolReservePctBps <= 0) {
    return 0
  }
  const total = Math.floor(poolTotal)
  const pctTarget = Number((BigInt(total) * BigInt(policy.tokenPoolReservePctBps)) / 10_000n)
  // Floor never exceeds 25% of poolTotal so small pools / unit-test fixtures never over-lock
  const safeFloor = Math.min(policy.tokenPoolReserveFloor, Math.floor(total / 4))
  return Math.min(total, policy.tokenPoolReserveCap, Math.max(pctTarget, safeFloor))
}

function clampNonNegInt(val: number | null | undefined): number {
  if (val === null || val === undefined || !Number.isFinite(val)) return 0
  return Math.max(0, Math.floor(val))
}

function effectivePoolWindowRemaining(
  p: { windowCapPoints?: number | null; windowUsedPoints?: number; windowResetAt?: string | null },
  nowMs: number,
): { rem: number | null; resetAt: string | null } {
  if (p.windowCapPoints == null || p.windowCapPoints <= 0) return { rem: null, resetAt: null }
  const cap = clampNonNegInt(p.windowCapPoints)
  const rMs = p.windowResetAt ? Date.parse(p.windowResetAt) : NaN
  if (!Number.isFinite(rMs) || rMs <= nowMs) return { rem: cap, resetAt: null }
  return { rem: Math.max(0, cap - clampNonNegInt(p.windowUsedPoints)), resetAt: new Date(rMs).toISOString() }
}

export function computeTotalPoolWorkerAllowance(
  pools: NonNullable<LaneQuotaAccountSnapshot['pools']>,
  policy: LaneQuotaPolicy,
  nowMs = Date.now(),
): {
  totalPoolWorkerPoints: number; totalPoolWorkerTokens: number; trialWorkerFrozen: boolean
  anyPoolWorkerCapped: boolean; anyPoolWindowCapped: boolean; earliestWindowResetAt: string | null; onlyPointsPools: boolean
} {
  let totalPoolWorkerPoints = 0, totalPoolWorkerTokens = 0
  let trialWorkerFrozen = false, anyPoolWorkerCapped = false, anyPoolWindowCapped = false
  let earliestWindowResetAt: string | null = null
  const onlyPointsPools = pools.length > 0 && pools.every((p) => p.unit === 'points')
  for (const pool of pools) {
    const rem = clampNonNegInt(pool.remainingAmount)
    if (rem <= 0) continue
    if (pool.workerFrozenReason) { trialWorkerFrozen = true; continue }
    let gatedAllowance = rem
    const win = effectivePoolWindowRemaining(pool, nowMs)
    if (win.rem !== null) {
      if (win.rem <= 0) {
        anyPoolWindowCapped = true
        if (win.resetAt && (!earliestWindowResetAt || win.resetAt < earliestWindowResetAt)) earliestWindowResetAt = win.resetAt
      }
      gatedAllowance = Math.min(gatedAllowance, win.rem)
    }
    if (pool.workerPoolCapAmount != null) {
      const capRem = Math.max(0, clampNonNegInt(pool.workerPoolCapAmount) - clampNonNegInt(pool.workerPoolUsedAmount))
      if (capRem <= 0) anyPoolWorkerCapped = true
      gatedAllowance = Math.min(gatedAllowance, capRem)
    } else if (pool.unit === 'billable_tokens') {
      gatedAllowance = Math.max(0, gatedAllowance - computeTokenPoolReserveTarget(pool.totalAmount, policy))
    }
    if (pool.dailyAppCapPoints != null) {
      gatedAllowance = Math.min(gatedAllowance, Math.max(0, clampNonNegInt(pool.dailyAppCapPoints) - clampNonNegInt(pool.dailyAppUsedPoints)))
    }
    if (gatedAllowance > 0) {
      if (pool.unit === 'points') totalPoolWorkerPoints += gatedAllowance
      else totalPoolWorkerTokens += gatedAllowance
    }
  }
  return { totalPoolWorkerPoints, totalPoolWorkerTokens, trialWorkerFrozen, anyPoolWorkerCapped, anyPoolWindowCapped, earliestWindowResetAt, onlyPointsPools }
}

export function evaluateLaneQuota(
  snapshot: LaneQuotaAccountSnapshot,
  lane: string,
  policy: LaneQuotaPolicy,
  _source: LaneQuotaPolicySource = 'platform_default',
): LaneQuotaDecision {
  const laneClass = classifyLane(lane, policy)
  const messages = resolveLaneQuotaMessages(policy)
  const allowWalletDraw = snapshot.allowWalletDraw !== false
  const monthlyPassOnly = !allowWalletDraw
  const B = allowWalletDraw ? clampNonNegInt(snapshot.totalBalanceCredits) : 0
  const targetReserveCredits = computeWalletTargetReserveCredits(B, snapshot.payerType, policy)
  const protectedFrontdeskFloor = Math.min(B, targetReserveCredits)
  const workerSpendableCredits = Math.max(0, B - targetReserveCredits)
  const activeLeasedCredits = clampNonNegInt(snapshot.activeLeasedCredits)
  const workerAvailableCredits = Math.max(0, workerSpendableCredits - activeLeasedCredits)

  const passTotal =
    snapshot.monthlyPassTokensTotal !== null && snapshot.monthlyPassTokensTotal > 0
      ? clampNonNegInt(snapshot.monthlyPassTokensTotal)
      : 0
  const passRemaining = passTotal > 0 ? Math.max(0, passTotal - clampNonNegInt(snapshot.monthlyPassTokensUsed)) : 0
  const passReserveTargetTokens = computeTokenPoolReserveTarget(passTotal, policy)
  const workerSpendablePassTokens = policy.enabled
    ? Math.max(0, passRemaining - passReserveTargetTokens)
    : passRemaining
  const activeLeasedPassTokens = clampNonNegInt(snapshot.activeLeasedPassTokens)
  const workerAvailablePassTokens = Math.max(0, workerSpendablePassTokens - activeLeasedPassTokens)

  const includedTotal = clampNonNegInt(snapshot.effectiveIncludedTokens)
  const includedRemaining = Math.max(0, includedTotal - clampNonNegInt(snapshot.nonPassBillableTokens))
  const includedReserveTargetTokens = computeTokenPoolReserveTarget(includedTotal, policy)
  const workerSpendableIncludedTokens = policy.enabled
    ? Math.max(0, includedRemaining - includedReserveTargetTokens)
    : includedRemaining
  const activeLeasedIncludedTokens = clampNonNegInt(snapshot.activeLeasedIncludedTokens)
  const workerAvailableIncludedTokens = Math.max(
    0,
    workerSpendableIncludedTokens - activeLeasedIncludedTokens,
  )

  const isGated = laneClass === 'gated' && policy.enabled
  const laneSpendableCredits = isGated ? workerSpendableCredits : B
  const laneAvailableCredits = isGated ? workerAvailableCredits : B
  const laneSpendablePassTokens = isGated ? workerSpendablePassTokens : passRemaining
  const laneAvailablePassTokens = isGated ? workerAvailablePassTokens : passRemaining
  const laneSpendableIncludedTokens = isGated ? workerSpendableIncludedTokens : includedRemaining
  const laneAvailableIncludedTokens = isGated ? workerAvailableIncludedTokens : includedRemaining

  const rawDailyCap = policy.perLaneFairUseDailyCaps?.[lane]
  const dailyTokenCap =
    rawDailyCap !== undefined && Number.isInteger(rawDailyCap) && rawDailyCap > 0
      ? rawDailyCap
      : null
  const dailyTokensUsed = clampNonNegInt(snapshot.perLaneDailyTokensUsed?.[lane])

  const baseFields = {
    lane,
    laneClass,
    totalBalanceCredits: B,
    targetReserveCredits,
    protectedFrontdeskFloor,
    laneSpendableCredits,
    laneAvailableCredits,
    laneSpendablePassTokens,
    laneAvailablePassTokens,
    laneSpendableIncludedTokens,
    laneAvailableIncludedTokens,
    passReserveTargetTokens,
    includedReserveTargetTokens,
    dailyTokensUsed,
    dailyTokenCap,
    ...(monthlyPassOnly ? { allowWalletDraw: false, monthlyPassOnly: true } : {}),
  }

  // 1. Per-lane fair-use daily cap
  if (dailyTokenCap !== null && dailyTokensUsed >= dailyTokenCap) {
    return {
      ...baseFields,
      allowed: false,
      state: 'daily_cap_reached',
      reason: 'lane_fair_use_daily_cap',
      customerMessage: messages.workerReserveProtected,
    }
  }

  // 2. Full project quota exhaustion / hard cap / org member limit
  if (snapshot.projectQuotaBlocked) {
    return {
      ...baseFields,
      allowed: false,
      state: 'exhausted',
      reason: 'project_quota_blocked',
      customerMessage: messages.workerPoolExhausted,
    }
  }

  // 3. Policy disabled or non-gated lane -> always allowed while project is not blocked
  if (!policy.enabled || laneClass !== 'gated') {
    return {
      ...baseFields,
      allowed: true,
      state: 'available',
      reason: policy.enabled ? 'allowed' : 'policy_disabled',
    }
  }

  // 4. Ceiling barriers for gated lanes (hard cap / member limit / daily account cap)
  if (snapshot.hardCapTokens !== null && snapshot.hardCapTokens > 0) {
    const hardCapTotal = clampNonNegInt(snapshot.hardCapTokens)
    const hardCapRemaining = Math.max(0, hardCapTotal - clampNonNegInt(snapshot.billableTokens))
    const hardCapReserve = computeTokenPoolReserveTarget(hardCapTotal, policy)
    if (hardCapRemaining - hardCapReserve <= 0) {
      return {
        ...baseFields,
        allowed: false,
        state: 'reserve_only',
        reason: 'hard_cap_reserve_protected',
        customerMessage: messages.workerReserveProtected,
      }
    }
  }

  if (snapshot.memberMonthlyTokenLimit !== null && snapshot.memberMonthlyTokenLimit > 0) {
    const memberTotal = clampNonNegInt(snapshot.memberMonthlyTokenLimit)
    const memberRemaining = Math.max(0, memberTotal - clampNonNegInt(snapshot.memberMonthlyTokensUsed))
    const memberReserve = computeTokenPoolReserveTarget(memberTotal, policy)
    if (memberRemaining - memberReserve <= 0) {
      return {
        ...baseFields,
        allowed: false,
        state: 'reserve_only',
        reason: 'member_limit_reserve_protected',
        customerMessage: messages.workerReserveProtected,
      }
    }
  }

  const dailyAccCap = clampNonNegInt(snapshot.dailyAccountTokenCap)
  if (dailyAccCap > 0) {
    const dailyAccRemaining = Math.max(0, dailyAccCap - clampNonNegInt(snapshot.dailyAccountTokensUsed))
    const dailyAccReserve = computeTokenPoolReserveTarget(dailyAccCap, policy)
    if (dailyAccRemaining - dailyAccReserve <= 0) {
      return {
        ...baseFields,
        allowed: false,
        state: 'reserve_only',
        reason: 'daily_cap_reserve_protected',
        customerMessage: messages.workerReserveProtected,
      }
    }
  }

  // 5. Spendable funding sources (any ONE available => ALLOW)
  // Layer 0 (Unified Plan Pools): Trial / App-Scoped / Platform-Universal pools with worker-cap, lease & anti-farming freeze awareness
  let onlyPointsPoolsPresent = false
  if (Array.isArray(snapshot.pools) && snapshot.pools.length > 0) {
    const poolTotals = computeTotalPoolWorkerAllowance(snapshot.pools, policy, snapshot.nowMs ?? Date.now())
    onlyPointsPoolsPresent = poolTotals.onlyPointsPools
    const availPoolPoints = Math.max(0, poolTotals.totalPoolWorkerPoints - activeLeasedCredits)
    const availPoolTokens = Math.max(0, poolTotals.totalPoolWorkerTokens - activeLeasedPassTokens)
    if (availPoolPoints > 0 || availPoolTokens > 0) {
      return { ...baseFields, allowed: true, state: 'available', reason: 'allowed_quota_pool' }
    }
    const paidWalletFallback =
      allowWalletDraw &&
      snapshot.overageMode === 'metered_overage' &&
      clampNonNegInt(snapshot.workerArrearsCredits) === 0 &&
      workerAvailableCredits >= clampNonNegInt(snapshot.minCreditsToContinue) &&
      workerAvailableCredits > 0
    if (poolTotals.trialWorkerFrozen || poolTotals.anyPoolWorkerCapped || poolTotals.anyPoolWindowCapped) {
      if (paidWalletFallback) return { ...baseFields, allowed: true, state: 'available', reason: 'allowed_wallet' }
      const reason = poolTotals.trialWorkerFrozen ? 'trial_worker_frozen'
        : poolTotals.anyPoolWorkerCapped ? 'worker_pool_cap_reached' : 'window_5h_cap_reached'
      return {
        ...baseFields, allowed: false, state: 'reserve_only', reason,
        ...(poolTotals.earliestWindowResetAt ? { windowResetAt: poolTotals.earliestWindowResetAt } : {}),
        customerMessage: messages.workerReserveProtected,
      }
    }
    if (
      (poolTotals.totalPoolWorkerPoints > 0 || poolTotals.totalPoolWorkerTokens > 0) &&
      !paidWalletFallback
    ) {
      return {
        ...baseFields,
        allowed: false,
        state: 'reserve_only',
        reason: 'frontdesk_reserve_protected',
        customerMessage: messages.workerReserveProtected,
      }
    }
  }
  // Layer 1: Active Monthly Pass (skip when points-only pools present so legacy monthlyTokensTotal never leaks!)
  if (!onlyPointsPoolsPresent && workerSpendablePassTokens > 0) {
    return { ...baseFields, allowed: true, state: 'available', reason: 'allowed_monthly_pass' }
  }
  // Layer 2: Project Included Allowance
  if (workerSpendableIncludedTokens > 0) {
    return { ...baseFields, allowed: true, state: 'available', reason: 'allowed_project_included' }
  }
  // Layer 3: Wallet PAYG (`metered_overage`) — strictly skipped when allowWalletDraw === false (monthly-pass only)
  if (!allowWalletDraw) {
    return {
      ...baseFields,
      allowed: false,
      state: 'exhausted',
      reason: 'monthly_pass_required',
      customerMessage: '体验额度或今日月卡额度已用完，开通或升级月卡继续使用 · 绝不扣除按量钱包',
    }
  }
  const minCredits = clampNonNegInt(snapshot.minCreditsToContinue)
  const workerArrears = clampNonNegInt(snapshot.workerArrearsCredits)
  if (snapshot.overageMode === 'metered_overage') {
    if (workerArrears === 0 && workerSpendableCredits >= minCredits) {
      return { ...baseFields, allowed: true, state: 'available', reason: 'allowed_wallet' }
    }
    return {
      ...baseFields,
      allowed: false,
      state: 'reserve_only',
      reason: 'frontdesk_reserve_protected',
      customerMessage: messages.workerReserveProtected,
    }
  }

  // Non-blocking modes (`warn_only` or `null` without hard_stop)
  if (snapshot.overageMode === 'warn_only' || snapshot.overageMode === null) {
    return { ...baseFields, allowed: true, state: 'available', reason: 'allowed_non_blocking' }
  }

  // `hard_stop` with zero spendable included tokens left
  return {
    ...baseFields,
    allowed: false,
    state: 'reserve_only',
    reason: 'frontdesk_reserve_protected',
    customerMessage: messages.workerReserveProtected,
  }
}

export function buildLaneQuotaSummary(
  snapshot: LaneQuotaAccountSnapshot,
  policy: LaneQuotaPolicy,
  source: LaneQuotaPolicySource = 'platform_default',
): LaneQuotaSummary {
  const messages = resolveLaneQuotaMessages(policy)
  const allowWalletDraw = snapshot.allowWalletDraw !== false
  const monthlyPassOnly = !allowWalletDraw
  const B = allowWalletDraw ? clampNonNegInt(snapshot.totalBalanceCredits) : 0
  const targetReserveCredits = computeWalletTargetReserveCredits(B, snapshot.payerType, policy)
  const protectedFloorCredits = Math.min(B, targetReserveCredits)
  const workerSpendableCredits = Math.max(0, B - targetReserveCredits)

  const laneSet = new Set<string>([
    ...policy.protectedLanes,
    ...policy.gatedLanes,
    ...Object.keys(policy.perLaneFairUseDailyCaps ?? {}),
    ...Object.keys(snapshot.perLaneUsage ?? {}),
  ])

  const spendableByLane: Record<string, LaneSpendableStatus> = {}
  for (const lane of laneSet) {
    const decision = evaluateLaneQuota(snapshot, lane, policy, source)
    spendableByLane[lane] = {
      laneClass: decision.laneClass,
      spendableCredits: decision.laneSpendableCredits,
      availableCredits: decision.laneAvailableCredits,
      spendablePassTokens: decision.laneSpendablePassTokens,
      spendableIncludedTokens: decision.laneSpendableIncludedTokens,
      state: decision.state,
      dailyTokensUsed: decision.dailyTokensUsed,
      dailyTokenCap: decision.dailyTokenCap,
    }
  }

  const primaryGatedLane = policy.gatedLanes[0] ?? 'worker'
  const primaryDecision = evaluateLaneQuota(snapshot, primaryGatedLane, policy, source)
  let workerQuotaState: WorkerQuotaState
  if (snapshot.projectQuotaBlocked || primaryDecision.state === 'exhausted') {
    workerQuotaState = 'exhausted'
  } else if (primaryDecision.state === 'reserve_only' || primaryDecision.state === 'daily_cap_reached') {
    workerQuotaState = 'reserve_only'
  } else {
    workerQuotaState = 'available'
  }

  const perLaneUsage: Record<string, LaneUsageMetrics> = {}
  for (const lane of laneSet) {
    const m = snapshot.perLaneUsage?.[lane]
    perLaneUsage[lane] = {
      billableTokens: clampNonNegInt(m?.billableTokens),
      creditsCharged: clampNonNegInt(m?.creditsCharged),
      arrearsCredits: clampNonNegInt(m?.arrearsCredits),
    }
  }

  return {
    enabled: policy.enabled,
    allowWalletDraw,
    monthlyPassOnly,
    totalBalanceCredits: B,
    targetReserveCredits,
    protectedFloorCredits,
    workerSpendableCredits,
    workerQuotaState,
    activeWorkerLeases: clampNonNegInt(snapshot.activeWorkerLeases),
    activeLeasedCredits: clampNonNegInt(snapshot.activeLeasedCredits),
    activeLeasedPassTokens: clampNonNegInt(snapshot.activeLeasedPassTokens),
    activeLeasedIncludedTokens: clampNonNegInt(snapshot.activeLeasedIncludedTokens),
    passReserveTargetTokens: primaryDecision.passReserveTargetTokens,
    includedReserveTargetTokens: primaryDecision.includedReserveTargetTokens,
    workerArrearsCredits: clampNonNegInt(snapshot.workerArrearsCredits),
    ...(primaryDecision.windowResetAt ? { windowResetAt: primaryDecision.windowResetAt } : {}),
    spendableByLane,
    perLaneUsage,
    policyMeta: {
      source,
      reserveMode: policy.reserveMode,
      reserveCredits: policy.reserveCredits,
      ...(policy.orgReserveCredits !== undefined
        ? { orgReserveCredits: policy.orgReserveCredits }
        : {}),
      reservePercentBps: policy.reservePercentBps,
      reserveMinCredits: policy.reserveMinCredits,
      reserveMaxCredits: policy.reserveMaxCredits,
      protectedLanes: [...policy.protectedLanes],
      gatedLanes: [...policy.gatedLanes],
      reserveEffortLevel: policy.reserveEffortLevel ?? 'medium',
      reserveEffortApplyStrategy: policy.reserveEffortApplyStrategy ?? 'prompt_only_no_respawn',
      messages,
    },
  }
}

export interface WorkerQuotaBlockInspectable {
  blocked?: boolean | null
  quotaStatus?: string | null
  workerQuotaState?: WorkerQuotaState | string | null
  laneQuota?: {
    enabled?: boolean | null
    workerQuotaState?: WorkerQuotaState | string | null
  } | null
}

/**
 * Returns true when background gated worker execution is blocked (either fully exhausted OR
 * paused at the Frontdesk protected reserve floor `'reserve_only'`).
 * Distinct from `isProjectQuotaBlocked()`, which remains false during `'reserve_only'` so Frontdesk stays open.
 */
export function isWorkerQuotaBlocked(
  input:
    | { usageSummary?: WorkerQuotaBlockInspectable | null }
    | WorkerQuotaBlockInspectable
    | null
    | undefined,
): boolean {
  if (!input) return false
  const summary: WorkerQuotaBlockInspectable | null | undefined =
    'usageSummary' in input ? input.usageSummary : (input as WorkerQuotaBlockInspectable)
  if (!summary) return false
  if (
    summary.blocked === true ||
    summary.quotaStatus === 'blocked_insufficient_credits' ||
    summary.quotaStatus === 'blocked_member_limit' ||
    summary.quotaStatus === 'blocked_hard_cap'
  ) {
    return true
  }
  if (summary.laneQuota?.enabled === false) {
    return false
  }
  const wState = summary.laneQuota?.workerQuotaState ?? summary.workerQuotaState ?? null
  return wState === 'reserve_only' || wState === 'exhausted'
}
