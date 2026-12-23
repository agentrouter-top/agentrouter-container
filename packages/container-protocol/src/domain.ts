// Core domain models: Projects, Sandbox Files, Customer Vault, and Credit Ledger (¥1 = 100 credits).
// Security model for V1: standard tenant `subject` ownership + scoped Bearer token for Agent Bridge.
import { z } from 'zod'
import { UsageOverageModeSchema, type UsageQuotaPolicy } from './catalog.ts'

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

export const WORKFLOW_MODES = ['consult', 'direct'] as const
export const WorkflowModeSchema = z.enum(WORKFLOW_MODES)
export type WorkflowMode = z.infer<typeof WorkflowModeSchema>

export const PAYMENT_STATUSES = ['unpaid', 'held', 'paid', 'waived'] as const
export const PaymentStatusSchema = z.enum(PAYMENT_STATUSES)
export type PaymentStatus = z.infer<typeof PaymentStatusSchema>

export const StudioStatusSummarySchema = z.object({
  state: z.enum(['idle', 'running']).default('idle'),
  taskType: z.string().min(1).nullable().default(null),
  summary: z.string().nullable().default(null),
  startedAt: z.string().datetime().nullable().default(null),
  updatedAt: z.string().datetime().nullable().default(null),
})
export type StudioStatusSummary = z.infer<typeof StudioStatusSummarySchema>

// ---- Project Usage Quota & Metered Overage ---------------------------------------------------------------

export const PROJECT_QUOTA_STATUSES = [
  'normal',
  'warning',
  'metered_overage',
  'blocked_insufficient_credits',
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
})
export type ProjectUsageSummary = z.infer<typeof ProjectUsageSummarySchema>

/**
 * Pure deterministic integer math for weighted billable tokens (zero float drift).
 * Basis points (bps): 10_000 = 1.0x, 1_000 = 0.1x.
 */
export function computeBillableTokens(
  tokens: {
    inputTokens: number
    cacheReadTokens?: number
    outputTokens: number
  },
  weights?: {
    cacheReadWeightBps?: number
    outputWeightBps?: number
  },
): number {
  const inputTok = Math.max(0, Math.floor(Number.isFinite(tokens.inputTokens) ? tokens.inputTokens : 0))
  const cacheTok = Math.max(
    0,
    Math.floor(Number.isFinite(tokens.cacheReadTokens ?? 0) ? (tokens.cacheReadTokens ?? 0) : 0),
  )
  const outputTok = Math.max(
    0,
    Math.floor(Number.isFinite(tokens.outputTokens) ? tokens.outputTokens : 0),
  )
  const cacheBps = Math.max(0, Math.floor(weights?.cacheReadWeightBps ?? 1000))
  const outputBps = Math.max(0, Math.floor(weights?.outputWeightBps ?? 10_000))

  const weightedCache = Number((BigInt(cacheTok) * BigInt(cacheBps) + 5000n) / 10000n)
  const weightedOutput = Number((BigInt(outputTok) * BigInt(outputBps) + 5000n) / 10000n)
  return inputTok + weightedCache + weightedOutput
}

export interface EvaluateUsageQuotaInput {
  policy: UsageQuotaPolicy | null | undefined
  inputTokens?: number
  cacheReadTokens?: number
  outputTokens?: number
  billableTokens: number
  turnCount?: number
  bonusTokens?: number
  overageUnitsBilled?: number
  overageCreditsCharged?: number
  availableBalanceCredits?: number
  persistedQuotaStatus?: ProjectQuotaStatus | null
  warnedAt?: string | null
  overageStartedAt?: string | null
  blockedAt?: string | null
  updatedAt?: string | null
}

/**
 * Deterministic project quota state evaluator shared identically by runtime, mock-server, and tests.
 */
export function evaluateUsageQuotaState(input: EvaluateUsageQuotaInput): ProjectUsageSummary {
  const inputTokens = Math.max(0, Math.floor(input.inputTokens ?? 0))
  const cacheReadTokens = Math.max(0, Math.floor(input.cacheReadTokens ?? 0))
  const outputTokens = Math.max(0, Math.floor(input.outputTokens ?? 0))
  const billableTokens = Math.max(0, Math.floor(input.billableTokens))
  const turnCount = Math.max(0, Math.floor(input.turnCount ?? 0))
  const bonusTokens = Math.max(0, Math.floor(input.bonusTokens ?? 0))
  const overageUnitsBilled = Math.max(0, Math.floor(input.overageUnitsBilled ?? 0))
  const overageCreditsCharged = Math.max(0, Math.floor(input.overageCreditsCharged ?? 0))
  const warnedAt = input.warnedAt ?? null
  const overageStartedAt = input.overageStartedAt ?? null
  const blockedAt = input.blockedAt ?? null
  const updatedAt = input.updatedAt ?? null

  const policy = input.policy
  if (!policy || !policy.enabled) {
    return {
      quotaStatus: 'normal',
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
      blocked: false,
      blockReason: null,
      warnedAt,
      overageStartedAt,
      blockedAt: null,
      updatedAt,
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

  const usagePercent =
    effectiveIncludedTokens > 0
      ? Number((BigInt(billableTokens) * 100n) / BigInt(effectiveIncludedTokens))
      : 0

  const overageTokens = Math.max(0, billableTokens - effectiveIncludedTokens)
  const targetOverageUnits =
    policy.overageMode === 'metered_overage' && overageTokens > 0
      ? Math.ceil(overageTokens / policy.overageUnitTokens)
      : 0
  const totalDueCredits = targetOverageUnits * policy.overageCreditsPerUnit
  const unpaidOverageCredits =
    policy.overageMode === 'metered_overage'
      ? Math.max(0, totalDueCredits - overageCreditsCharged)
      : 0
  const minCreditsToContinue =
    policy.minCreditsToContinue ??
    (policy.overageMode === 'metered_overage' ? policy.overageCreditsPerUnit : 0)

  let quotaStatus: ProjectQuotaStatus
  if (hardCapTokens !== null && billableTokens >= hardCapTokens) {
    quotaStatus = 'blocked_hard_cap'
  } else if (billableTokens >= effectiveIncludedTokens) {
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
    BigInt(billableTokens) * 100n >=
    BigInt(policy.warnAtPercent) * BigInt(effectiveIncludedTokens)
  ) {
    quotaStatus = 'warning'
  } else {
    quotaStatus = 'normal'
  }

  const blocked =
    quotaStatus === 'blocked_hard_cap' || quotaStatus === 'blocked_insufficient_credits'

  let blockReason: string | null = null
  if (quotaStatus === 'blocked_hard_cap') {
    blockReason =
      policy.hardCapMessage ||
      (policy.overageMode === 'hard_stop'
        ? '本项目包含额度已用完，已暂停自动处理。您仍可随时查看历史记录并下载已生成的成果文件；如需继续，请联系服务工作室扩容。'
        : '本项目已达到最高安全用量上限，已暂停自动处理。您仍可随时查看历史记录并下载已生成的成果文件；如需继续，请联系服务工作室扩容。')
  } else if (quotaStatus === 'blocked_insufficient_credits') {
    blockReason =
      unpaidOverageCredits > 0
        ? '项目已进入按量超额阶段且存在待结算超额费用，当前账户余额不足，已暂停自动处理。充值后将自动结算并恢复处理。'
        : '项目已进入按量超额阶段，当前账户余额不足以继续计费，已暂停自动处理。充值后将自动恢复处理。'
  }

  const flatRevisionFeeWaived = Boolean(
    policy.overageMode === 'metered_overage' &&
      policy.waiveFlatRevisionFeeInOverage &&
      billableTokens >= effectiveIncludedTokens,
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
    return input === 'blocked_insufficient_credits' || input === 'blocked_hard_cap'
  }
  const summary = 'usageSummary' in input ? input.usageSummary : input
  if (!summary) return false
  return (
    summary.blocked === true ||
    summary.quotaStatus === 'blocked_insufficient_credits' ||
    summary.quotaStatus === 'blocked_hard_cap'
  )
}

export const ProjectSchema = z.object({
  id: z.string().min(1),
  containerId: z.string().min(1),
  /** Tenant owner from AgentIdentity session (`subject`). */
  subject: z.string().min(1),
  title: z.string().min(1),
  status: ProjectStatusSchema,
  workflowMode: WorkflowModeSchema.default('direct'),
  paymentStatus: PaymentStatusSchema.default('unpaid'),
  uploadUnlocked: z.boolean().default(true),
  studioStatus: StudioStatusSummarySchema.nullable().default(null),
  usageSummary: ProjectUsageSummarySchema.nullable().default(null),
  currentStageId: z.string().min(1).nullable().default(null),
  intakeData: z.record(z.string(), z.unknown()).default({}),
  mountedVaultProfileId: z.string().min(1).nullable().default(null),
  claimedBy: z.string().min(1).nullable().default(null),
  leaseExpiresAt: z.string().datetime().nullable().default(null),
  activeHoldId: z.string().min(1).nullable().default(null),
  lastEventSeq: z.number().int().nonnegative().default(0),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type Project = z.infer<typeof ProjectSchema>

export const CreateProjectInputSchema = z.object({
  title: z.string().trim().min(1).max(200),
  workflowMode: WorkflowModeSchema.default('direct'),
  intakeData: z.record(z.string(), z.unknown()).default({}),
  mountedVaultProfileId: z.string().min(1).nullable().optional(),
})
export type CreateProjectInput = z.infer<typeof CreateProjectInputSchema>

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
  path: SafeRelativePathSchema,
  filename: z.string().min(1),
  mimeType: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  version: z.string().min(1).optional(),
  uploadedBy: z.enum(['customer', 'agent']),
  createdAt: z.string().datetime(),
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

export const CREDIT_LEDGER_TYPES = ['grant', 'topup', 'hold', 'settle', 'release', 'charge'] as const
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
