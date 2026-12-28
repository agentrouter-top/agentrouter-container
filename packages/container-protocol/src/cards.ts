// The 5 domain-agnostic interactive card schemas + typed card responses.
// Zero domain-specific business logic: any workflow (document delivery, legal review,
// software sprint, design studio, procurement, etc.) composes these 5 primitives.
import { z } from 'zod'
import { DelegationLevelSchema, SelectOptionSchema } from './catalog.ts'

export const CARD_TYPES = [
  'analysis_report',
  'clarification_form',
  'approval_gate',
  'deliverable_bundle',
  'vault_proposal',
] as const

export const CardTypeSchema = z.enum(CARD_TYPES)
export type CardType = z.infer<typeof CardTypeSchema>

export const CardContributorSchema = z.object({
  role: z.string().min(1).max(64),
  label: z.string().min(1).max(120).optional(),
  summary: z.string().max(300).optional(),
})
export type CardContributor = z.infer<typeof CardContributorSchema>

// ---- 1. analysis_report ----------------------------------------------------------------------------------

export const AnalysisMetricSchema = z.object({
  label: z.string().min(1),
  value: z.union([z.string(), z.number()]),
  unit: z.string().optional(),
  status: z.enum(['neutral', 'good', 'warning', 'critical']).default('neutral'),
})
export type AnalysisMetric = z.infer<typeof AnalysisMetricSchema>

export const AnalysisSectionSchema = z.object({
  id: z.string().min(1),
  heading: z.string().min(1),
  body: z.string().optional(),
  bullets: z.array(z.string().min(1)).default([]),
  items: z
    .array(
      z.object({
        key: z.string().min(1),
        value: z.string(),
        status: z.enum(['neutral', 'ok', 'warn', 'missing', 'risk']).default('neutral'),
        note: z.string().optional(),
      }),
    )
    .default([]),
})
export type AnalysisSection = z.infer<typeof AnalysisSectionSchema>

export const AnalysisRiskSchema = z.object({
  id: z.string().min(1),
  level: z.enum(['low', 'medium', 'high']),
  title: z.string().min(1),
  detail: z.string().min(1),
  mitigation: z.string().optional(),
})
export type AnalysisRisk = z.infer<typeof AnalysisRiskSchema>

export const AnalysisReportCardSchema = z.object({
  type: z.literal('analysis_report'),
  title: z.string().min(1),
  summary: z.string().min(1),
  severity: z.enum(['info', 'attention', 'warning', 'critical']).default('info'),
  metrics: z.array(AnalysisMetricSchema).default([]),
  sections: z.array(AnalysisSectionSchema).min(1),
  risks: z.array(AnalysisRiskSchema).default([]),
  nextStepHint: z.string().optional(),
  contributors: z.array(CardContributorSchema).max(16).optional(),
})
export type AnalysisReportCard = z.infer<typeof AnalysisReportCardSchema>

// ---- 2. clarification_form -------------------------------------------------------------------------------

export const FormFieldSchema = z.object({
  id: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/),
  label: z.string().min(1),
  type: z.enum(['text', 'textarea', 'number', 'select', 'multiselect', 'boolean', 'date', 'file']),
  required: z.boolean().default(false),
  placeholder: z.string().optional(),
  helpText: z.string().optional(),
  defaultValue: z.unknown().optional(),
  options: z.array(SelectOptionSchema).optional(),
})
export type FormField = z.infer<typeof FormFieldSchema>

export const ClarificationFormCardSchema = z.object({
  type: z.literal('clarification_form'),
  title: z.string().min(1),
  description: z.string().optional(),
  submitLabel: z.string().min(1).default('Submit'),
  fields: z.array(FormFieldSchema).min(1),
})
export type ClarificationFormCard = z.infer<typeof ClarificationFormCardSchema>

// ---- 3. approval_gate ------------------------------------------------------------------------------------

export const ApprovalScopeItemSchema = z.object({
  label: z.string().min(1),
  detail: z.string().optional(),
  included: z.boolean().default(true),
})
export type ApprovalScopeItem = z.infer<typeof ApprovalScopeItemSchema>

export const ApprovalQuoteBreakdownSchema = z.object({
  label: z.string().min(1),
  credits: z.number().int().nonnegative(),
  note: z.string().optional(),
})
export type ApprovalQuoteBreakdown = z.infer<typeof ApprovalQuoteBreakdownSchema>

export const ApprovalQuoteSchema = z.object({
  credits: z.number().int().nonnegative(),
  currency: z.literal('CNY').default('CNY'),
  creditsPerYuan: z.literal(100).default(100),
  breakdown: z.array(ApprovalQuoteBreakdownSchema).default([]),
  note: z.string().optional(),
})
export type ApprovalQuote = z.infer<typeof ApprovalQuoteSchema>

export const APPROVAL_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'callback_sent',
  'callback_failed',
  'recovered_upstream',
] as const
export const ApprovalStatusSchema = z.enum(APPROVAL_STATUSES)
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>

export const ApprovalGateCardSchema = z.object({
  type: z.literal('approval_gate'),
  title: z.string().min(1),
  summary: z.string().min(1),
  scopeItems: z.array(ApprovalScopeItemSchema).min(1),
  quote: ApprovalQuoteSchema.optional(),
  requireCreditHold: z.boolean().default(false),
  approveLabel: z.string().min(1).default('Approve & Continue'),
  reviseLabel: z.string().min(1).default('Request Revision'),
  rejectLabel: z.string().min(1).default('Cancel'),
  expiresAt: z.string().datetime().optional(),
  delegationLevel: DelegationLevelSchema.optional(),
  zeroSecretIsolated: z.boolean().optional(),
  approvalStatus: ApprovalStatusSchema.optional(),
  proposedAction: z.record(z.string(), z.unknown()).optional(),
  opsDecision: z.record(z.string(), z.unknown()).optional(),
})
export type ApprovalGateCard = z.infer<typeof ApprovalGateCardSchema>

// ---- 4. deliverable_bundle -------------------------------------------------------------------------------

export const DeliverableFileRefSchema = z.object({
  fileId: z.string().min(1),
  filename: z.string().min(1),
  path: z.string().min(1),
  mimeType: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  versionNum: z.number().int().positive().optional(),
  updatedAt: z.string().datetime().optional(),
  role: z.string().optional(),
  description: z.string().optional(),
})
export type DeliverableFileRef = z.infer<typeof DeliverableFileRefSchema>

export const DeliverableMatrixSchema = z.object({
  title: z.string().min(1),
  columns: z.array(z.object({ key: z.string().min(1), label: z.string().min(1) })).min(1),
  rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))),
})
export type DeliverableMatrix = z.infer<typeof DeliverableMatrixSchema>

export const DeliverableBundleCardSchema = z.object({
  type: z.literal('deliverable_bundle'),
  version: z.string().min(1),
  title: z.string().min(1),
  summary: z.string().min(1),
  files: z.array(DeliverableFileRefSchema).min(1),
  matrix: DeliverableMatrixSchema.optional(),
  revisionNumber: z.number().int().nonnegative().default(0),
  includedRevisionsRemaining: z.number().int().nonnegative().optional(),
  nextRevisionFeeCredits: z.number().int().nonnegative().optional(),
  settleHoldId: z.string().min(1).optional(),
  settledCredits: z.number().int().nonnegative().optional(),
  acceptLabel: z.string().min(1).default('Accept Deliverables'),
  requestChangesLabel: z.string().min(1).default('Request Changes'),
  contributors: z.array(CardContributorSchema).max(16).optional(),
})
export type DeliverableBundleCard = z.infer<typeof DeliverableBundleCardSchema>

// ---- 5. vault_proposal -----------------------------------------------------------------------------------

export const VaultProposalItemSchema = z.object({
  proposalItemId: z.string().min(1),
  category: z.string().min(1),
  title: z.string().min(1),
  summary: z.string().optional(),
  content: z.record(z.string(), z.unknown()),
  sourceFileIds: z.array(z.string().min(1)).default([]),
  tags: z.array(z.string().min(1)).default([]),
  expiresAt: z.string().datetime().optional(),
  conflictStrategy: z.enum(['create', 'update', 'skip']).default('create'),
})
export type VaultProposalItem = z.infer<typeof VaultProposalItemSchema>

export const VaultProposalCardSchema = z.object({
  type: z.literal('vault_proposal'),
  title: z.string().min(1),
  summary: z.string().min(1),
  targetProfileId: z.string().min(1).optional(),
  items: z.array(VaultProposalItemSchema).min(1),
  approveAllLabel: z.string().min(1).default('Save Selected to Vault'),
  dismissLabel: z.string().min(1).default('Skip'),
})
export type VaultProposalCard = z.infer<typeof VaultProposalCardSchema>

// ---- Unified InteractiveCard & Response ------------------------------------------------------------------

export const InteractiveCardSchema = z.discriminatedUnion('type', [
  AnalysisReportCardSchema,
  ClarificationFormCardSchema,
  ApprovalGateCardSchema,
  DeliverableBundleCardSchema,
  VaultProposalCardSchema,
])
export type InteractiveCard = z.infer<typeof InteractiveCardSchema>

export const CardStatusSchema = z.enum(['open', 'responded', 'expired', 'superseded'])
export type CardStatus = z.infer<typeof CardStatusSchema>

export const CardResponseActionSchema = z.enum([
  'acknowledge',
  'submit',
  'approve',
  'reject',
  'request_revision',
  'accept',
  'request_changes',
  'commit_vault',
  'dismiss',
])
export type CardResponseAction = z.infer<typeof CardResponseActionSchema>

export const CardResponseInputSchema = z.object({
  action: CardResponseActionSchema,
  values: z.record(z.string(), z.unknown()).optional(),
  approvedItemIds: z.array(z.string().min(1)).optional(),
  attachmentFileIds: z.array(z.string().min(1)).optional(),
  expectedCredits: z.number().int().nonnegative().optional(),
  comment: z.string().max(4000).optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
})
export type CardResponseInput = z.infer<typeof CardResponseInputSchema>
