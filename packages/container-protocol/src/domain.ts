// Core domain models: Projects, Sandbox Files, Customer Vault, and Credit Ledger (¥1 = 100 credits).
// Security model for V1: standard tenant `subject` ownership + scoped Bearer token for Agent Bridge.
import { z } from 'zod'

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

export const CREDIT_LEDGER_TYPES = ['grant', 'topup', 'hold', 'settle', 'release'] as const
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
