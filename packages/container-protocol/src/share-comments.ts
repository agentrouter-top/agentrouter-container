// Preview & Read-Only Share Contextual Feedback Inbox + Unified Space Preview Surface Contracts.
// Strict public/owner separation: PublicShareCommentSchema NEVER exposes projectId, subject, or signalId.
import { z } from 'zod'

export const SHARE_COMMENT_STATUSES = ['open', 'resolved', 'dismissed'] as const
export const ShareCommentStatusSchema = z.enum(SHARE_COMMENT_STATUSES)
export type ShareCommentStatus = z.infer<typeof ShareCommentStatusSchema>

export const SHARE_COMMENT_WAKEUP_POLICIES = ['passive_index', 'when_idle'] as const
export const ShareCommentWakeupPolicySchema = z.enum(SHARE_COMMENT_WAKEUP_POLICIES)
export type ShareCommentWakeupPolicy = z.infer<typeof ShareCommentWakeupPolicySchema>

export const ShareCommentTargetSchema = z
  .object({
    selector: z.string().trim().max(240).optional(),
    x: z.number().finite().min(0).max(100_000).optional(),
    y: z.number().finite().min(0).max(100_000).optional(),
    xPct: z.number().finite().min(0).max(100).optional(),
    yPct: z.number().finite().min(0).max(100).optional(),
    viewportWidth: z.number().int().min(1).max(10_000).optional(),
    viewportHeight: z.number().int().min(1).max(10_000).optional(),
    pageRef: z.string().trim().max(160).optional(),
    quote: z.string().trim().max(240).optional(),
    artifactId: z.string().trim().max(64).optional(),
  })
  .strict()
export type ShareCommentTarget = z.infer<typeof ShareCommentTargetSchema>

export const CreateShareCommentRequestSchema = z.object({
  authorLabel: z.string().trim().min(1).max(64).default('访客审阅人'),
  text: z.string().trim().min(1, '请输入反馈内容').max(2000),
  artifactId: z.string().trim().min(1).max(64).optional(),
  target: ShareCommentTargetSchema.optional(),
})
export type CreateShareCommentRequest = z.input<typeof CreateShareCommentRequestSchema>

/** Strict public allowlist DTO — NEVER includes projectId, subject, or signalId. */
export const PublicShareCommentSchema = z
  .object({
    id: z.string().min(1),
    artifactId: z.string().min(1).nullable(),
    authorLabel: z.string().min(1).max(64),
    text: z.string().min(1).max(2000),
    target: ShareCommentTargetSchema.nullable(),
    status: ShareCommentStatusSchema,
    createdAt: z.string().datetime(),
    resolvedAt: z.string().datetime().nullable(),
  })
  .strict()
export type PublicShareComment = z.infer<typeof PublicShareCommentSchema>

export const CreatePublicShareCommentResponseSchema = z
  .object({
    comment: PublicShareCommentSchema,
  })
  .strict()
export type CreatePublicShareCommentResponse = z.infer<typeof CreatePublicShareCommentResponseSchema>

export const PublicShareCommentsListResponseSchema = z
  .object({
    comments: z.array(PublicShareCommentSchema),
    openCount: z.number().int().nonnegative(),
    totalCount: z.number().int().nonnegative(),
  })
  .strict()
export type PublicShareCommentsListResponse = z.infer<typeof PublicShareCommentsListResponseSchema>

export const ProjectShareCommentSchema = z.object({
  id: z.string().min(1),
  shareId: z.string().min(1),
  shareTitle: z.string().max(200),
  projectId: z.string().min(1),
  artifactId: z.string().min(1).nullable(),
  authorLabel: z.string().min(1).max(64),
  text: z.string().min(1).max(2000),
  target: ShareCommentTargetSchema.nullable(),
  status: ShareCommentStatusSchema,
  signalId: z.string().min(1).nullable(),
  scrubApplied: z.boolean(),
  createdAt: z.string().datetime(),
  resolvedAt: z.string().datetime().nullable(),
})
export type ProjectShareComment = z.infer<typeof ProjectShareCommentSchema>

export const ProjectShareCommentsListResponseSchema = z.object({
  projectId: z.string().min(1),
  wakeupPolicy: ShareCommentWakeupPolicySchema,
  openCount: z.number().int().nonnegative(),
  totalCount: z.number().int().nonnegative(),
  comments: z.array(ProjectShareCommentSchema),
})
export type ProjectShareCommentsListResponse = z.infer<typeof ProjectShareCommentsListResponseSchema>

export const UpdateShareCommentSettingsRequestSchema = z.object({
  wakeupPolicy: ShareCommentWakeupPolicySchema,
})
export type UpdateShareCommentSettingsRequest = z.input<
  typeof UpdateShareCommentSettingsRequestSchema
>

export const UpdateShareCommentStatusRequestSchema = z.object({
  status: ShareCommentStatusSchema,
})
export type UpdateShareCommentStatusRequest = z.input<typeof UpdateShareCommentStatusRequestSchema>

export const SpaceHtmlPreviewCandidateSchema = z.object({
  fileId: z.string().min(1),
  artifactId: z.string().min(1).nullable(),
  filename: z.string().min(1),
  path: z.string().min(1),
  area: z.enum(['inputs', 'working', 'deliverables']),
  version: z.string().nullable(),
  versionNum: z.number().int().positive(),
  sha256: z.string().min(1),
  updatedAt: z.string().datetime(),
  htmlPreviewUrl: z.string().min(1),
})
export type SpaceHtmlPreviewCandidate = z.infer<typeof SpaceHtmlPreviewCandidateSchema>

export const SpaceWebPreviewItemSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1).max(160),
  url: z.string().url(),
  source: z.enum(['devops_target', 'ops_decision', 'showcase_fork']),
  version: z.string().max(160).nullable().default(null),
  status: z.string().max(64).nullable().default(null),
  updatedAt: z.string().datetime().nullable().default(null),
})
export type SpaceWebPreviewItem = z.infer<typeof SpaceWebPreviewItemSchema>

export const SpacePreviewFeedbackSummarySchema = z.object({
  openCount: z.number().int().nonnegative(),
  totalCount: z.number().int().nonnegative(),
  wakeupPolicy: ShareCommentWakeupPolicySchema,
})
export type SpacePreviewFeedbackSummary = z.infer<typeof SpacePreviewFeedbackSummarySchema>
