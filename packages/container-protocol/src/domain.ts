// Core domain models: Projects, Sandbox Files, Customer Vault, and Credit Ledger (¥1 = 100 credits).
// Security model for V1: standard tenant `subject` ownership + scoped Bearer token for Agent Bridge.
import { z } from 'zod'
import {
  BillingModeSchema,
  UsageOverageModeSchema,
  type BillingMode,
  type UsageQuotaPolicy,
} from './catalog.ts'
import {
  CoordinatorReceiptStageSchema,
  LIFECYCLE_BUCKETS,
  LifecycleBucketSchema,
  type LifecycleBucket,
} from './events.ts'
import {
  LaneQuotaSummarySchema,
  LaneUsageMetricsSchema,
  WorkerQuotaStateSchema,
} from './lane-quota.ts'
import {
  DEFAULT_MODEL_TIER_WEIGHT_BPS,
  classifyModelBillingTier,
  resolveModelTierWeightBps,
  type ModelBillingTier,
} from './model-tiers.ts'
import {
  PlanKindSchema,
  PlanScopeSchema,
  PlanSnapshotSchema,
  PoolResetPolicySchema,
  RuntimeEntitlementsSummarySchema,
} from './billing-authority.ts'

export { LIFECYCLE_BUCKETS, LifecycleBucketSchema, type LifecycleBucket }

export const CREDITS_PER_YUAN = 100 as const

/** Convert integer credits to yuan (exact to 2 decimals). */
export function creditsToYuan(credits: number): number {
  return Math.round(credits) / CREDITS_PER_YUAN
}

/** Convert yuan amount to exact integer credits (rounds to nearest credit). */
export function yuanToCredits(yuan: number): number {
  if (!Number.isFinite(yuan) || yuan < 0) {
    throw new RangeError(`yuan must be a finite non-negative number, got ${yuan}`)
  }
  return Math.round(yuan * CREDITS_PER_YUAN)
}

// ---- Projects --------------------------------------------------------------------------------------------

export const PROJECT_STATUSES = [
  'draft',
  'open',
  'claimed',
  'in_progress',
  'awaiting_customer',
  'delivered',
  'completed',
  'cancelled',
] as const

export const ProjectStatusSchema = z.enum(PROJECT_STATUSES)
export type ProjectStatus = z.infer<typeof ProjectStatusSchema>

export const PROJECT_KINDS = ['main', 'chat', 'space'] as const
export const ProjectKindSchema = z.enum(PROJECT_KINDS)
export type ProjectKind = z.infer<typeof ProjectKindSchema>

export function resolveProjectKind(
  project?: Pick<Project, 'kind'> | null,
): ProjectKind {
  if (project?.kind === 'main' || project?.kind === 'chat' || project?.kind === 'space') {
    return project.kind
  }
  return 'space'
}

export const WORKFLOW_MODES = ['consult', 'direct'] as const
export const WorkflowModeSchema = z.enum(WORKFLOW_MODES)
export type WorkflowMode = z.infer<typeof WorkflowModeSchema>

export const PROJECT_COLLABORATION_MODES = ['autonomous', 'chat_first'] as const
export const ProjectCollaborationModeSchema = z.enum(PROJECT_COLLABORATION_MODES)
export type ProjectCollaborationMode = z.infer<typeof ProjectCollaborationModeSchema>

export function resolveProjectCollaborationMode(
  project?: Pick<Project, 'collaborationMode'> | null,
): ProjectCollaborationMode {
  return project?.collaborationMode === 'chat_first' ? 'chat_first' : 'autonomous'
}

export function isChatFirstProject(
  project?: Pick<Project, 'collaborationMode'> | null,
): boolean {
  return resolveProjectCollaborationMode(project) === 'chat_first'
}

export const PAYMENT_STATUSES = ['unpaid', 'held', 'paid', 'waived'] as const
export const PaymentStatusSchema = z.enum(PAYMENT_STATUSES)
export type PaymentStatus = z.infer<typeof PaymentStatusSchema>

export const DELIVERY_RELEASE_MODES = ['auto', 'manual_release'] as const
export const DeliveryReleaseModeSchema = z.enum(DELIVERY_RELEASE_MODES)
export type DeliveryReleaseMode = z.infer<typeof DeliveryReleaseModeSchema>

export const StudioSpecialistRuntimeStatusSchema = z.object({
  role: z.string().min(1).max(64),
  label: z.string().min(1).max(120),
  state: z
    .enum(['idle', 'queued', 'working', 'reviewing', 'rejected', 'revising', 'done', 'error'])
    .default('idle'),
  dispatchId: z.string().min(1).max(128).optional(),
  waveId: z.string().min(1).max(128).optional(),
  taskType: z.string().min(1).max(64).optional(),
  targetFileId: z.string().min(1).max(128).optional(),
  targetSection: z.string().max(256).optional(),
  annotationIds: z.array(z.string().min(1)).max(100).optional(),
  summary: z.string().max(500).nullable().optional(),
  round: z.number().int().positive().optional(),
  updatedAt: z.string().datetime().optional(),
})
export type StudioSpecialistRuntimeStatus = z.infer<typeof StudioSpecialistRuntimeStatusSchema>

export const StudioActiveWaveSchema = z.object({
  waveId: z.string().min(1).max(128),
  phase: z
    .enum([
      'triaging',
      'dispatching',
      'executing',
      'qa_review',
      'rewriting',
      'assembling',
      'completed',
      'error',
    ])
    .default('executing'),
  summary: z.string().max(500).optional(),
  startedAt: z.string().datetime().optional(),
  updatedAt: z.string().datetime().optional(),
  totalJobs: z.number().int().nonnegative().default(0),
  completedJobs: z.number().int().nonnegative().default(0),
  rejectedCount: z.number().int().nonnegative().default(0),
})
export type StudioActiveWave = z.infer<typeof StudioActiveWaveSchema>

export const StudioStatusSummarySchema = z.object({
  state: z.enum(['idle', 'running']).default('idle'),
  taskType: z.string().min(1).nullable().default(null),
  summary: z.string().nullable().default(null),
  startedAt: z.string().datetime().nullable().default(null),
  updatedAt: z.string().datetime().nullable().default(null),
  coordinatorStage: CoordinatorReceiptStageSchema.nullable().optional(),
  activeWave: StudioActiveWaveSchema.nullable().optional(),
  specialists: z.array(StudioSpecialistRuntimeStatusSchema).optional(),
})
export type StudioStatusSummary = z.infer<typeof StudioStatusSummarySchema>

// ---- Unified Billing Accounts, Monthly Subscriptions & Enterprise Quotas ---------------------------------

export const BILLING_ACCOUNT_TYPES = ['personal', 'organization'] as const
export const BillingAccountTypeSchema = z.enum(BILLING_ACCOUNT_TYPES)
export type BillingAccountType = z.infer<typeof BillingAccountTypeSchema>

export const BILLING_MEMBER_ROLES = ['owner', 'admin', 'member'] as const
export const BillingMemberRoleSchema = z.enum(BILLING_MEMBER_ROLES)
export type BillingMemberRole = z.infer<typeof BillingMemberRoleSchema>

export const BILLING_MEMBER_STATUSES = ['active', 'disabled'] as const
export const BillingMemberStatusSchema = z.enum(BILLING_MEMBER_STATUSES)
export type BillingMemberStatus = z.infer<typeof BillingMemberStatusSchema>

export const BILLING_SUBSCRIPTION_STATUSES = ['active', 'expired', 'cancelled'] as const
export const BillingSubscriptionStatusSchema = z.enum(BILLING_SUBSCRIPTION_STATUSES)
export type BillingSubscriptionStatus = z.infer<typeof BillingSubscriptionStatusSchema>

export const ACTIVE_BILLING_SOURCES = [
  'monthly_pass',
  'project_included',
  'wallet_payg',
  'free_pilot',
] as const
export const ActiveBillingSourceSchema = z.enum(ACTIVE_BILLING_SOURCES)
export type ActiveBillingSource = z.infer<typeof ActiveBillingSourceSchema>

export const BillingSubscriptionSchema = z.object({
  id: z.string().min(1),
  billingAccountId: z.string().min(1),
  planId: z.string().min(1),
  planLabel: z.string().min(1),
  status: BillingSubscriptionStatusSchema,
  monthlyTokensTotal: z.number().int().positive(),
  monthlyTokensUsed: z.number().int().nonnegative().default(0),
  monthlyTokensRemaining: z.number().int().nonnegative().default(0),
  priceCredits: z.number().int().nonnegative().default(0),
  periodStart: z.string().datetime(),
  periodEnd: z.string().datetime(),
  scope: PlanScopeSchema.optional(),
  planKind: PlanKindSchema.optional(),
  resetPolicy: PoolResetPolicySchema.optional(),
  poolUnit: z.enum(['points', 'billable_tokens']).optional(),
  poolPointsTotal: z.number().int().nonnegative().optional(),
  poolPointsUsed: z.number().int().nonnegative().optional(),
  workerPoolCapPoints: z.number().int().nonnegative().nullable().optional(),
  workerPoolUsedPoints: z.number().int().nonnegative().optional(),
  workerFrozenReason: z.string().max(128).nullable().optional(),
  planSnapshot: PlanSnapshotSchema.nullable().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type BillingSubscription = z.infer<typeof BillingSubscriptionSchema>

export const BillingAccountMemberSchema = z.object({
  billingAccountId: z.string().min(1),
  subject: z.string().min(1),
  displayName: z.string().nullable().default(null),
  role: BillingMemberRoleSchema,
  monthlyTokenLimit: z.number().int().nonnegative().nullable().default(null),
  monthlyTokensUsed: z.number().int().nonnegative().default(0),
  monthlyOverageCreditsCharged: z.number().int().nonnegative().default(0),
  status: BillingMemberStatusSchema.default('active'),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type BillingAccountMember = z.infer<typeof BillingAccountMemberSchema>

export const BillingAccountSummarySchema = z.object({
  id: z.string().min(1),
  type: BillingAccountTypeSchema,
  name: z.string().min(1),
  ownerSubject: z.string().min(1),
  walletSubject: z.string().min(1),
  role: BillingMemberRoleSchema.default('owner'),
  balanceCredits: z.number().int().nonnegative().default(0),
  heldCredits: z.number().int().nonnegative().default(0),
  frontdeskReserveCredits: z.number().int().nonnegative().optional(),
  workerSpendableCredits: z.number().int().nonnegative().optional(),
  activeSubscription: BillingSubscriptionSchema.nullable().default(null),
  memberCount: z.number().int().nonnegative().default(1),
  memberMonthlyTokenLimit: z.number().int().nonnegative().nullable().default(null),
  memberMonthlyTokensUsed: z.number().int().nonnegative().default(0),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type BillingAccountSummary = z.infer<typeof BillingAccountSummarySchema>

export const OrganizationUsageBreakdownSchema = z.object({
  organizationId: z.string().min(1),
  organizationName: z.string().min(1),
  periodKey: z.string().regex(/^\d{4}-\d{2}$/),
  totalBillableTokens: z.number().int().nonnegative().default(0),
  totalOverageCreditsCharged: z.number().int().nonnegative().default(0),
  balanceCredits: z.number().int().nonnegative().default(0),
  heldCredits: z.number().int().nonnegative().default(0),
  frontdeskReserveCredits: z.number().int().nonnegative().optional(),
  workerSpendableCredits: z.number().int().nonnegative().optional(),
  activeSubscription: BillingSubscriptionSchema.nullable().default(null),
  members: z.array(BillingAccountMemberSchema).default([]),
})
export type OrganizationUsageBreakdown = z.infer<typeof OrganizationUsageBreakdownSchema>

// ---- Project Usage Quota & Metered Overage ---------------------------------------------------------------

export const PROJECT_QUOTA_STATUSES = [
  'normal',
  'warning',
  'metered_overage',
  'blocked_insufficient_credits',
  'blocked_member_limit',
  'blocked_hard_cap',
] as const
export const ProjectQuotaStatusSchema = z.enum(PROJECT_QUOTA_STATUSES)
export type ProjectQuotaStatus = z.infer<typeof ProjectQuotaStatusSchema>

export const ProjectUsageSummarySchema = z.object({
  quotaStatus: ProjectQuotaStatusSchema.default('normal'),
  inputTokens: z.number().int().nonnegative().default(0),
  cacheReadTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  billableTokens: z.number().int().nonnegative().default(0),
  turnCount: z.number().int().nonnegative().default(0),
  includedTokens: z.number().int().nonnegative().default(0),
  bonusTokens: z.number().int().nonnegative().default(0),
  effectiveIncludedTokens: z.number().int().nonnegative().default(0),
  hardCapTokens: z.number().int().nonnegative().nullable().default(null),
  usagePercent: z.number().int().nonnegative().default(0),
  warnAtPercent: z.number().int().min(1).max(99).default(80),
  overageMode: UsageOverageModeSchema.nullable().default(null),
  overageTokens: z.number().int().nonnegative().default(0),
  overageUnitTokens: z.number().int().nonnegative().default(0),
  overageCreditsPerUnit: z.number().int().nonnegative().default(0),
  overageUnitsBilled: z.number().int().nonnegative().default(0),
  overageCreditsCharged: z.number().int().nonnegative().default(0),
  unpaidOverageCredits: z.number().int().nonnegative().default(0),
  flatRevisionFeeWaived: z.boolean().default(false),
  blocked: z.boolean().default(false),
  blockReason: z.string().nullable().default(null),
  warnedAt: z.string().datetime().nullable().default(null),
  overageStartedAt: z.string().datetime().nullable().default(null),
  blockedAt: z.string().datetime().nullable().default(null),
  updatedAt: z.string().datetime().nullable().default(null),
  billingMode: BillingModeSchema.default('outcome_hybrid'),
  payerType: BillingAccountTypeSchema.default('personal'),
  payerAccountId: z.string().nullable().default(null),
  payerName: z.string().nullable().default(null),
  activeBillingSource: ActiveBillingSourceSchema.default('project_included'),
  monthlyPassTokensTotal: z.number().int().nonnegative().nullable().default(null),
  monthlyPassTokensUsed: z.number().int().nonnegative().default(0),
  monthlyPassPlanLabel: z.string().nullable().default(null),
  memberMonthlyTokenLimit: z.number().int().nonnegative().nullable().default(null),
  memberMonthlyTokensUsed: z.number().int().nonnegative().default(0),
  monthlyTokensCharged: z.number().int().nonnegative().default(0),
  subagentRunsCount: z.number().int().nonnegative().default(0),
  trafficBytesIn: z.number().int().nonnegative().default(0),
  trafficBytesOut: z.number().int().nonnegative().default(0),
  frontdeskBillableTokens: z.number().int().nonnegative().optional(),
  workerBillableTokens: z.number().int().nonnegative().optional(),
  frontdeskCreditsCharged: z.number().int().nonnegative().optional(),
  workerCreditsCharged: z.number().int().nonnegative().optional(),
  workerArrearsCredits: z.number().int().nonnegative().optional(),
  workerQuotaState: WorkerQuotaStateSchema.optional(),
  usageByLane: z.record(z.string(), LaneUsageMetricsSchema).optional(),
  laneQuota: LaneQuotaSummarySchema.nullable().optional(),
})
export type ProjectUsageSummary = z.infer<typeof ProjectUsageSummarySchema>

/**
 * Pure deterministic integer math for weighted billable tokens (zero float drift).
 * Basis points (bps): 10_000 = 1.0x, 1_000 = 0.1x.
 * Unconfigured model-tier weights stay neutral `10_000` bps (`1.0x`).
 */
export function computeBillableTokens(
  tokens: {
    inputTokens: number
    cacheReadTokens?: number
    outputTokens: number
    model?: string | null
    modelTier?: ModelBillingTier
  },
  weights?: {
    cacheReadWeightBps?: number
    outputWeightBps?: number
    modelTierWeightBps?: number
    modelTierWeightsBps?: Partial<Record<ModelBillingTier, number>>
    modelTierOverrides?: Record<string, ModelBillingTier>
  },
): number {
  const safeNonNegInt = (v: number | undefined | null): number =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0
  const inputTok = safeNonNegInt(tokens.inputTokens)
  const cacheTok = safeNonNegInt(tokens.cacheReadTokens)
  const outputTok = safeNonNegInt(tokens.outputTokens)
  const rawCacheBps = weights?.cacheReadWeightBps
  const cacheBps =
    typeof rawCacheBps === 'number' && Number.isFinite(rawCacheBps)
      ? Math.max(0, Math.floor(rawCacheBps))
      : 1000
  const rawOutputBps = weights?.outputWeightBps
  const outputBps =
    typeof rawOutputBps === 'number' && Number.isFinite(rawOutputBps)
      ? Math.max(0, Math.floor(rawOutputBps))
      : 10_000

  const weightedCacheBig = (BigInt(cacheTok) * BigInt(cacheBps) + 5000n) / 10000n
  const weightedOutputBig = (BigInt(outputTok) * BigInt(outputBps) + 5000n) / 10000n
  const baseBillableBig = BigInt(inputTok) + weightedCacheBig + weightedOutputBig
  if (baseBillableBig === 0n) return 0

  let tierWeightBps: number = DEFAULT_MODEL_TIER_WEIGHT_BPS
  if (weights?.modelTierWeightBps !== undefined) {
    tierWeightBps = resolveModelTierWeightBps('pro', { pro: weights.modelTierWeightBps })
  } else if (weights?.modelTierWeightsBps) {
    const tier =
      tokens.modelTier ?? classifyModelBillingTier(tokens.model, weights.modelTierOverrides)
    tierWeightBps = resolveModelTierWeightBps(tier, weights.modelTierWeightsBps)
  }

  if (tierWeightBps === DEFAULT_MODEL_TIER_WEIGHT_BPS) {
    return Number(baseBillableBig)
  }
  return Number((baseBillableBig * BigInt(tierWeightBps) + 5000n) / 10000n)
}

export interface EvaluateUsageQuotaInput {
  policy: UsageQuotaPolicy | null | undefined
  billingMode?: BillingMode
  payerType?: BillingAccountType
  payerAccountId?: string | null
  payerName?: string | null
  inputTokens?: number
  cacheReadTokens?: number
  outputTokens?: number
  billableTokens: number
  turnCount?: number
  bonusTokens?: number
  monthlyTokensCharged?: number
  monthlyPassTokensTotal?: number | null
  monthlyPassTokensUsed?: number
  monthlyPassPlanLabel?: string | null
  memberMonthlyTokenLimit?: number | null
  memberMonthlyTokensUsed?: number
  overageUnitsBilled?: number
  overageCreditsCharged?: number
  workerArrearsCredits?: number
  availableBalanceCredits?: number
  persistedQuotaStatus?: ProjectQuotaStatus | null
  warnedAt?: string | null
  overageStartedAt?: string | null
  blockedAt?: string | null
  updatedAt?: string | null
  subagentRunsCount?: number
  trafficBytesIn?: number
  trafficBytesOut?: number
}

/**
 * Deterministic project quota state evaluator shared identically by runtime, mock-server, and tests.
 * Supports 3-layer automatic waterfall deduction:
 *   Layer 1: Active Monthly Pass Pool -> Layer 2: Per-Project Included Allowance (>= 0) -> Layer 3: Unified Wallet PAYG.
 * Precedence: blocked_hard_cap > blocked_member_limit > blocked_insufficient_credits > metered_overage / warning / normal.
 */
export function evaluateUsageQuotaState(input: EvaluateUsageQuotaInput): ProjectUsageSummary {
  const billingMode: BillingMode = input.billingMode ?? 'outcome_hybrid'
  const payerType: BillingAccountType = input.payerType ?? 'personal'
  const payerAccountId = input.payerAccountId ?? null
  const payerName = input.payerName ?? null
  const inputTokens = Math.max(0, Math.floor(input.inputTokens ?? 0))
  const cacheReadTokens = Math.max(0, Math.floor(input.cacheReadTokens ?? 0))
  const outputTokens = Math.max(0, Math.floor(input.outputTokens ?? 0))
  const billableTokens = Math.max(0, Math.floor(input.billableTokens))
  const turnCount = Math.max(0, Math.floor(input.turnCount ?? 0))
  const bonusTokens = Math.max(0, Math.floor(input.bonusTokens ?? 0))
  const monthlyTokensCharged = Math.max(
    0,
    Math.min(billableTokens, Math.floor(input.monthlyTokensCharged ?? 0)),
  )
  const monthlyPassTokensTotal =
    input.monthlyPassTokensTotal !== undefined && input.monthlyPassTokensTotal !== null
      ? Math.max(0, Math.floor(input.monthlyPassTokensTotal))
      : null
  const monthlyPassTokensUsed = Math.max(0, Math.floor(input.monthlyPassTokensUsed ?? 0))
  const monthlyPassPlanLabel = input.monthlyPassPlanLabel ?? null
  const memberMonthlyTokenLimit =
    input.memberMonthlyTokenLimit !== undefined && input.memberMonthlyTokenLimit !== null
      ? Math.max(0, Math.floor(input.memberMonthlyTokenLimit))
      : null
  const memberMonthlyTokensUsed = Math.max(0, Math.floor(input.memberMonthlyTokensUsed ?? 0))
  const overageUnitsBilled = Math.max(0, Math.floor(input.overageUnitsBilled ?? 0))
  const overageCreditsCharged = Math.max(0, Math.floor(input.overageCreditsCharged ?? 0))
  const workerArrearsCredits = Math.max(0, Math.floor(input.workerArrearsCredits ?? 0))
  const warnedAt = input.warnedAt ?? null
  const overageStartedAt = input.overageStartedAt ?? null
  const blockedAt = input.blockedAt ?? null
  const updatedAt = input.updatedAt ?? null
  const subagentRunsCount = Math.max(0, Math.floor(input.subagentRunsCount ?? 0))
  const trafficBytesIn = Math.max(0, Math.floor(input.trafficBytesIn ?? 0))
  const trafficBytesOut = Math.max(0, Math.floor(input.trafficBytesOut ?? 0))

  const hasActiveMonthlyPass = monthlyPassTokensTotal !== null && monthlyPassTokensTotal > 0
  const monthlyPassRemaining = hasActiveMonthlyPass
    ? Math.max(0, monthlyPassTokensTotal - monthlyPassTokensUsed)
    : 0

  const memberCapTripped =
    input.memberMonthlyTokenLimit !== undefined
      ? memberMonthlyTokenLimit !== null && memberMonthlyTokensUsed >= memberMonthlyTokenLimit
      : input.persistedQuotaStatus === 'blocked_member_limit'

  const policy = input.policy
  if (!policy || !policy.enabled) {
    const blocked = memberCapTripped
    return {
      quotaStatus: blocked ? 'blocked_member_limit' : 'normal',
      inputTokens,
      cacheReadTokens,
      outputTokens,
      billableTokens,
      turnCount,
      includedTokens: 0,
      bonusTokens,
      effectiveIncludedTokens: bonusTokens,
      hardCapTokens: null,
      usagePercent: 0,
      warnAtPercent: 80,
      overageMode: null,
      overageTokens: 0,
      overageUnitTokens: 0,
      overageCreditsPerUnit: 0,
      overageUnitsBilled,
      overageCreditsCharged,
      unpaidOverageCredits: 0,
      flatRevisionFeeWaived: false,
      blocked,
      blockReason: blocked
        ? '您本月的个人可用额度已达企业管理员设置的上限，已暂停自动处理（不影响团队其他成员）。历史记录与已生成成果文件仍可随时查看和下载；如需继续，请联系企业管理员调整您的月度限额。'
        : null,
      warnedAt,
      overageStartedAt,
      blockedAt: blocked ? blockedAt : null,
      updatedAt,
      billingMode,
      payerType,
      payerAccountId,
      payerName,
      activeBillingSource: monthlyPassRemaining > 0 ? 'monthly_pass' : 'free_pilot',
      monthlyPassTokensTotal,
      monthlyPassTokensUsed,
      monthlyPassPlanLabel,
      memberMonthlyTokenLimit,
      memberMonthlyTokensUsed,
      monthlyTokensCharged,
      subagentRunsCount,
      trafficBytesIn,
      trafficBytesOut,
    }
  }

  const includedTokens = policy.includedTokensPerProject
  const effectiveIncludedTokens = includedTokens + bonusTokens
  const hardCapTokens =
    policy.overageMode === 'hard_stop'
      ? effectiveIncludedTokens
      : policy.hardCapTokensPerProject !== undefined
        ? policy.hardCapTokensPerProject + bonusTokens
        : null

  const nonPassBillableTokens = Math.max(0, billableTokens - monthlyTokensCharged)

  let usagePercent: number
  if (effectiveIncludedTokens > 0) {
    usagePercent = Number((BigInt(nonPassBillableTokens) * 100n) / BigInt(effectiveIncludedTokens))
  } else if (monthlyPassRemaining > 0 && monthlyPassTokensTotal && monthlyPassTokensTotal > 0) {
    usagePercent = Math.min(
      100,
      Number((BigInt(monthlyPassTokensUsed) * 100n) / BigInt(monthlyPassTokensTotal)),
    )
  } else {
    usagePercent = billableTokens > 0 ? 100 : 0
  }

  const overageTokens = Math.max(0, nonPassBillableTokens - effectiveIncludedTokens)
  const targetOverageUnits =
    policy.overageMode === 'metered_overage' && overageTokens > 0
      ? Math.ceil(overageTokens / policy.overageUnitTokens)
      : 0
  const totalDueCredits = targetOverageUnits * policy.overageCreditsPerUnit
  const unpaidOverageCredits =
    policy.overageMode === 'metered_overage'
      ? Math.max(0, totalDueCredits - overageCreditsCharged - workerArrearsCredits)
      : 0
  const minCreditsToContinue =
    policy.minCreditsToContinue ??
    (policy.overageMode === 'metered_overage' ? policy.overageCreditsPerUnit : 0)

  let quotaStatus: ProjectQuotaStatus
  if (hardCapTokens !== null && billableTokens >= hardCapTokens) {
    quotaStatus = 'blocked_hard_cap'
  } else if (memberCapTripped) {
    quotaStatus = 'blocked_member_limit'
  } else if (monthlyPassRemaining > 0) {
    quotaStatus = 'normal'
  } else if (
    effectiveIncludedTokens === 0 &&
    policy.overageMode === 'metered_overage'
  ) {
    if (unpaidOverageCredits > 0) {
      quotaStatus = 'blocked_insufficient_credits'
    } else if (input.availableBalanceCredits !== undefined) {
      if (input.availableBalanceCredits < minCreditsToContinue) {
        quotaStatus = 'blocked_insufficient_credits'
      } else {
        quotaStatus = billableTokens > 0 ? 'metered_overage' : 'normal'
      }
    } else if (input.persistedQuotaStatus === 'blocked_insufficient_credits') {
      quotaStatus = 'blocked_insufficient_credits'
    } else {
      quotaStatus = billableTokens > 0 ? 'metered_overage' : 'normal'
    }
  } else if (nonPassBillableTokens >= effectiveIncludedTokens) {
    if (policy.overageMode === 'warn_only') {
      quotaStatus = 'warning'
    } else if (policy.overageMode === 'metered_overage') {
      if (unpaidOverageCredits > 0) {
        quotaStatus = 'blocked_insufficient_credits'
      } else if (input.availableBalanceCredits !== undefined) {
        quotaStatus =
          input.availableBalanceCredits < minCreditsToContinue
            ? 'blocked_insufficient_credits'
            : 'metered_overage'
      } else if (input.persistedQuotaStatus === 'blocked_insufficient_credits') {
        quotaStatus = 'blocked_insufficient_credits'
      } else {
        quotaStatus = 'metered_overage'
      }
    } else {
      quotaStatus = 'blocked_hard_cap'
    }
  } else if (
    BigInt(nonPassBillableTokens) * 100n >=
    BigInt(policy.warnAtPercent) * BigInt(effectiveIncludedTokens)
  ) {
    quotaStatus = 'warning'
  } else {
    quotaStatus = 'normal'
  }

  const blocked =
    quotaStatus === 'blocked_hard_cap' ||
    quotaStatus === 'blocked_member_limit' ||
    quotaStatus === 'blocked_insufficient_credits'

  let blockReason: string | null = null
  if (quotaStatus === 'blocked_hard_cap') {
    blockReason =
      policy.hardCapMessage ||
      (policy.overageMode === 'hard_stop'
        ? '本项目包含额度已用完，已暂停自动处理。您仍可随时查看历史记录并下载已生成的成果文件；如需继续，请联系服务工作室扩容。'
        : '本项目已达到最高安全用量上限，已暂停自动处理。您仍可随时查看历史记录并下载已生成的成果文件；如需继续，请联系服务工作室扩容。')
  } else if (quotaStatus === 'blocked_member_limit') {
    blockReason =
      '您本月的个人可用额度已达企业管理员设置的上限，已暂停自动处理（不影响团队其他成员）。历史记录与已生成成果文件仍可随时查看和下载；如需继续，请联系企业管理员调整您的月度限额。'
  } else if (quotaStatus === 'blocked_insufficient_credits') {
    blockReason =
      unpaidOverageCredits > 0
        ? '项目已进入按量超额阶段且存在待结算超额费用，当前账户余额不足，已暂停自动处理。充值或开通月卡后将自动恢复处理。'
        : '当前账户余额不足以继续按量计费，已暂停自动处理。充值或开通月卡后将自动恢复处理。'
  }

  const activeBillingSource: ActiveBillingSource =
    monthlyPassRemaining > 0
      ? 'monthly_pass'
      : effectiveIncludedTokens > 0 && nonPassBillableTokens < effectiveIncludedTokens
        ? 'project_included'
        : policy.overageMode === 'metered_overage'
          ? 'wallet_payg'
          : 'project_included'

  const flatRevisionFeeWaived = Boolean(
    billingMode === 'payg' ||
      monthlyPassRemaining > 0 ||
      (policy.overageMode === 'metered_overage' &&
        policy.waiveFlatRevisionFeeInOverage &&
        nonPassBillableTokens >= effectiveIncludedTokens),
  )

  return {
    quotaStatus,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    billableTokens,
    turnCount,
    includedTokens,
    bonusTokens,
    effectiveIncludedTokens,
    hardCapTokens,
    usagePercent,
    warnAtPercent: policy.warnAtPercent,
    overageMode: policy.overageMode,
    overageTokens,
    overageUnitTokens: policy.overageUnitTokens,
    overageCreditsPerUnit: policy.overageCreditsPerUnit,
    overageUnitsBilled,
    overageCreditsCharged,
    unpaidOverageCredits,
    flatRevisionFeeWaived,
    blocked,
    blockReason,
    warnedAt,
    overageStartedAt,
    blockedAt: blocked ? blockedAt : null,
    updatedAt,
    billingMode,
    payerType,
    payerAccountId,
    payerName,
    activeBillingSource,
    monthlyPassTokensTotal,
    monthlyPassTokensUsed,
    monthlyPassPlanLabel,
    memberMonthlyTokenLimit,
    memberMonthlyTokensUsed,
    monthlyTokensCharged,
    subagentRunsCount,
    trafficBytesIn,
    trafficBytesOut,
  }
}

export function isProjectQuotaBlocked(
  input:
    | Pick<Project, 'usageSummary'>
    | Pick<ProjectUsageSummary, 'quotaStatus' | 'blocked'>
    | ProjectQuotaStatus
    | null
    | undefined,
): boolean {
  if (!input) return false
  if (typeof input === 'string') {
    return (
      input === 'blocked_insufficient_credits' ||
      input === 'blocked_member_limit' ||
      input === 'blocked_hard_cap'
    )
  }
  const summary = 'usageSummary' in input ? input.usageSummary : input
  if (!summary) return false
  return (
    summary.blocked === true ||
    summary.quotaStatus === 'blocked_insufficient_credits' ||
    summary.quotaStatus === 'blocked_member_limit' ||
    summary.quotaStatus === 'blocked_hard_cap'
  )
}

export const ProjectSchema = z.object({
  id: z.string().min(1),
  containerId: z.string().min(1),
  /** Tenant owner from AgentIdentity session (`subject`). */
  subject: z.string().min(1),
  billingAccountId: z.string().min(1).nullable().optional(),
  title: z.string().min(1),
  kind: ProjectKindSchema.default('space'),
  status: ProjectStatusSchema,
  workflowMode: WorkflowModeSchema.default('direct'),
  collaborationMode: ProjectCollaborationModeSchema.optional(),
  deliveryReleaseMode: DeliveryReleaseModeSchema.optional(),
  paymentStatus: PaymentStatusSchema.default('unpaid'),
  uploadUnlocked: z.boolean().default(true),
  studioStatus: StudioStatusSummarySchema.nullable().default(null),
  usageSummary: ProjectUsageSummarySchema.nullable().default(null),
  runtimeEntitlements: RuntimeEntitlementsSummarySchema.nullable().optional(),
  currentStageId: z.string().min(1).nullable().default(null),
  intakeData: z.record(z.string(), z.unknown()).default({}),
  mountedVaultProfileId: z.string().min(1).nullable().default(null),
  claimedBy: z.string().min(1).nullable().default(null),
  leaseExpiresAt: z.string().datetime().nullable().default(null),
  preferredExecutorId: z.string().min(1).max(128).nullable().optional(),
  lastExecutorSeenAt: z.string().datetime().nullable().optional(),
  handoffSummary: z.string().max(16_000).nullable().optional(),
  handoffSummarySeq: z.number().int().nonnegative().optional(),
  sessionEpoch: z.number().int().nonnegative().optional(),
  activeHoldId: z.string().min(1).nullable().default(null),
  lastEventSeq: z.number().int().nonnegative().default(0),
  archivedAt: z.string().datetime().nullable().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type Project = z.infer<typeof ProjectSchema>

export const ProjectQuotaSummarySchema = z.object({
  activeCount: z.number().int().nonnegative(),
  archivedCount: z.number().int().nonnegative(),
  maxActiveProjects: z.number().int().nonnegative(),
  exempt: z.boolean(),
})
export type ProjectQuotaSummary = z.infer<typeof ProjectQuotaSummarySchema>

export const MasterDocSourceMapEntrySchema = z.object({
  moduleId: z.string().min(1),
  path: z.string().min(1),
  title: z.string(),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  factsUsed: z.array(z.string()),
})
export type MasterDocSourceMapEntry = z.infer<typeof MasterDocSourceMapEntrySchema>

export const MasterDocResponseSchema = z.object({
  available: z.boolean(),
  manifestPath: z.string().nullable(),
  docId: z.string().nullable().optional(),
  title: z.string().nullable(),
  version: z.string().nullable().optional(),
  markdown: z.string(),
  sourceMap: z.array(MasterDocSourceMapEntrySchema),
  facts: z.record(z.string(), z.string()).optional(),
  factsCount: z.number().int().nonnegative().optional(),
  unresolvedRefs: z.array(z.string()).optional(),
})
export type MasterDocResponse = z.infer<typeof MasterDocResponseSchema>

export const StarterTemplateSeedSchema = z.object({
  templateId: z.string().trim().min(1).max(80),
  templateTitle: z.string().trim().min(1).max(160),
  filename: z.string().trim().min(1).max(160),
  contentMarkdown: z.string().min(1).max(200_000),
  openingMessage: z.string().trim().min(1).max(4000),
  versionLabel: z.string().trim().min(1).max(32).default('v0.1'),
})
export type StarterTemplateSeed = z.infer<typeof StarterTemplateSeedSchema>

export const CreateProjectInputSchema = z
  .object({
    title: z.string().trim().max(200).optional(),
    kind: z.enum(['chat', 'space']).default('space'),
    workflowMode: WorkflowModeSchema.default('direct'),
    collaborationMode: ProjectCollaborationModeSchema.optional(),
    deliveryReleaseMode: DeliveryReleaseModeSchema.optional(),
    intakeData: z.record(z.string(), z.unknown()).default({}),
    mountedVaultProfileId: z.string().min(1).nullable().optional(),
    starterTemplate: StarterTemplateSeedSchema.optional(),
  })
  .superRefine((val, ctx) => {
    if (val.kind !== 'chat' && (!val.title || val.title.length === 0)) {
      ctx.addIssue({
        code: 'custom',
        path: ['title'],
        message: 'Title is required for space projects',
      })
    }
  })
  .transform((val) => ({
    ...val,
    title: val.title && val.title.length > 0 ? val.title : '新对话',
  }))
export type CreateProjectInput = z.infer<typeof CreateProjectInputSchema>

export const PromoteProjectInputSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().trim().max(4000).optional(),
})
export type PromoteProjectInput = z.infer<typeof PromoteProjectInputSchema>

export const UpdateProjectInputSchema = z.object({
  title: z.string().trim().min(1).max(200),
})
export type UpdateProjectInput = z.infer<typeof UpdateProjectInputSchema>

export const UpdateCollaborationModeInputSchema = z.object({
  mode: ProjectCollaborationModeSchema,
})
export type UpdateCollaborationModeInput = z.infer<typeof UpdateCollaborationModeInputSchema>

export const UpdateReleaseModeInputSchema = z.object({
  deliveryReleaseMode: DeliveryReleaseModeSchema,
})
export type UpdateReleaseModeInput = z.infer<typeof UpdateReleaseModeInputSchema>

export const PublishReleaseInputSchema = z
  .object({
    workingFileIds: z.array(z.string().trim().min(1).max(128)).max(50).optional(),
    workingPaths: z.array(z.string().trim().min(1).max(256)).max(50).optional(),
    message: z.string().trim().max(4000).optional(),
    version: z.string().trim().min(1).max(32).optional(),
    title: z.string().trim().min(1).max(200).optional(),
  })
  .refine(
    (v) => (v.workingFileIds?.length ?? 0) > 0 || (v.workingPaths?.length ?? 0) > 0,
    { message: 'At least one workingFileId or workingPath is required' },
  )
export type PublishReleaseInput = z.infer<typeof PublishReleaseInputSchema>

export const ImportSharedFileInputSchema = z.object({
  spaceFileId: z.string().trim().min(1).max(128),
})
export type ImportSharedFileInput = z.infer<typeof ImportSharedFileInputSchema>

// ---- Sandbox Files ---------------------------------------------------------------------------------------

export const SANDBOX_AREAS = ['inputs', 'working', 'deliverables'] as const
export const SandboxAreaSchema = z.enum(SANDBOX_AREAS)
export type SandboxArea = z.infer<typeof SandboxAreaSchema>

/**
 * Relative POSIX path inside a sandbox area:
 * - non-empty, max 256 chars
 * - no leading slash, no backslashes, no null bytes, no `..` traversal segments
 */
export const SafeRelativePathSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(
    p =>
      !p.startsWith('/') &&
      !p.includes('\\') &&
      !p.includes('\0') &&
      !p.split('/').some(seg => seg === '' || seg === '.' || seg === '..'),
    { message: 'Path must be a normalized relative POSIX path without traversal segments' },
  )

export const SandboxFileSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  subject: z.string().min(1),
  area: SandboxAreaSchema,
  lifecycleBucket: LifecycleBucketSchema.nullable().optional(),
  path: SafeRelativePathSchema,
  originalRelativePath: SafeRelativePathSchema.nullable().optional(),
  filename: z.string().min(1),
  mimeType: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  version: z.string().min(1).optional(),
  versionNum: z.number().int().positive().optional(),
  versionCount: z.number().int().positive().optional(),
  uploadedBy: z.enum(['customer', 'agent']),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime().optional(),
})
export type SandboxFile = z.infer<typeof SandboxFileSchema>

// ---- Dual-Layer Spaces (Shared Space: studio + customer; Project Space: project) -------------------------

export const SPACE_SCOPES = ['shared_studio', 'shared_customer', 'project'] as const
export const SpaceScopeSchema = z.enum(SPACE_SCOPES)
export type SpaceScope = z.infer<typeof SpaceScopeSchema>

export const SHARED_SPACE_SCOPES = ['shared_studio', 'shared_customer'] as const
export const SharedSpaceScopeSchema = z.enum(SHARED_SPACE_SCOPES)
export type SharedSpaceScope = z.infer<typeof SharedSpaceScopeSchema>

export const SpaceFileSchema = z
  .object({
    id: z.string().min(1),
    scope: SharedSpaceScopeSchema,
    ownerSubject: z.string().min(1).nullable(),
    path: SafeRelativePathSchema,
    filename: z.string().min(1),
    mimeType: z.string().min(1),
    sizeBytes: z.number().int().nonnegative(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    uploadedBy: z.enum(['customer', 'agent', 'admin']),
    description: z.string().max(1000).optional(),
    tags: z.array(z.string().min(1)).default([]),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .superRefine((val, ctx) => {
    if (val.scope === 'shared_studio' && val.ownerSubject !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ownerSubject'],
        message: 'shared_studio files must have ownerSubject = null',
      })
    }
    if (val.scope === 'shared_customer' && !val.ownerSubject) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ownerSubject'],
        message: 'shared_customer files require a non-null ownerSubject',
      })
    }
  })
export type SpaceFile = z.infer<typeof SpaceFileSchema>

export const SharedSpacesSnapshotSchema = z.object({
  studioFiles: z.array(SpaceFileSchema),
  customerFiles: z.array(SpaceFileSchema),
})
export type SharedSpacesSnapshot = z.infer<typeof SharedSpacesSnapshotSchema>

export const PromoteProjectFileRequestSchema = z.object({
  targetPath: SafeRelativePathSchema.optional(),
  description: z.string().max(1000).optional(),
  tags: z.array(z.string().min(1)).max(32).optional(),
})
export type PromoteProjectFileRequest = z.input<typeof PromoteProjectFileRequestSchema>

export const PromoteProjectFileResponseSchema = z.object({
  spaceFile: SpaceFileSchema,
  deduplicated: z.boolean().default(false),
})
export type PromoteProjectFileResponse = z.infer<typeof PromoteProjectFileResponseSchema>

// ---- Customer Vault (reusable profiles & items) ----------------------------------------------------------

export const VaultProfileSchema = z.object({
  id: z.string().min(1),
  subject: z.string().min(1),
  containerId: z.string().min(1).optional(),
  profileType: z.string().min(1).default('default'),
  name: z.string().min(1),
  description: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type VaultProfile = z.infer<typeof VaultProfileSchema>

export const VaultItemSchema = z.object({
  id: z.string().min(1),
  profileId: z.string().min(1),
  subject: z.string().min(1),
  category: z.string().min(1),
  title: z.string().min(1),
  summary: z.string().optional(),
  content: z.record(z.string(), z.unknown()),
  fileIds: z.array(z.string().min(1)).default([]),
  tags: z.array(z.string().min(1)).default([]),
  verified: z.boolean().default(true),
  expiresAt: z.string().datetime().nullable().default(null),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type VaultItem = z.infer<typeof VaultItemSchema>

export const CreateVaultProfileInputSchema = z.object({
  profileType: z.string().min(1).default('default'),
  name: z.string().trim().min(1).max(160),
  description: z.string().max(1000).optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
})
export type CreateVaultProfileInput = z.infer<typeof CreateVaultProfileInputSchema>

export const UpsertVaultItemInputSchema = z.object({
  category: z.string().min(1),
  title: z.string().trim().min(1).max(200),
  summary: z.string().max(1000).optional(),
  content: z.record(z.string(), z.unknown()),
  fileIds: z.array(z.string().min(1)).default([]),
  tags: z.array(z.string().min(1)).default([]),
  expiresAt: z.string().datetime().nullable().optional(),
})
export type UpsertVaultItemInput = z.infer<typeof UpsertVaultItemInputSchema>

// ---- Credit Accounts & Ledger (¥1 = 100 credits) ---------------------------------------------------------

export const CreditAccountSchema = z.object({
  subject: z.string().min(1),
  balanceCredits: z.number().int().nonnegative(),
  heldCredits: z.number().int().nonnegative(),
  currency: z.literal('CNY').default('CNY'),
  creditsPerYuan: z.literal(100).default(100),
  updatedAt: z.string().datetime(),
})
export type CreditAccount = z.infer<typeof CreditAccountSchema>

export const CREDIT_LEDGER_TYPES = [
  'grant',
  'topup',
  'hold',
  'settle',
  'release',
  'charge',
  'subscription',
] as const
export const CreditLedgerEntryTypeSchema = z.enum(CREDIT_LEDGER_TYPES)
export type CreditLedgerEntryType = z.infer<typeof CreditLedgerEntryTypeSchema>

export const CreditHoldStatusSchema = z.enum(['held', 'settled', 'released'])
export type CreditHoldStatus = z.infer<typeof CreditHoldStatusSchema>

export const CreditHoldSchema = z.object({
  id: z.string().min(1),
  subject: z.string().min(1),
  projectId: z.string().min(1),
  cardId: z.string().min(1).optional(),
  amountCredits: z.number().int().positive(),
  status: CreditHoldStatusSchema,
  createdAt: z.string().datetime(),
  resolvedAt: z.string().datetime().nullable().default(null),
})
export type CreditHold = z.infer<typeof CreditHoldSchema>

export const CreditLedgerEntrySchema = z.object({
  id: z.string().min(1),
  subject: z.string().min(1),
  type: CreditLedgerEntryTypeSchema,
  amountCredits: z.number().int().positive(),
  balanceAfter: z.number().int().nonnegative(),
  heldAfter: z.number().int().nonnegative(),
  projectId: z.string().min(1).optional(),
  holdId: z.string().min(1).optional(),
  idempotencyKey: z.string().min(1),
  reason: z.string().min(1),
  metadata: z.record(z.string(), z.unknown()).default({}),
  createdAt: z.string().datetime(),
})
export type CreditLedgerEntry = z.infer<typeof CreditLedgerEntrySchema>
