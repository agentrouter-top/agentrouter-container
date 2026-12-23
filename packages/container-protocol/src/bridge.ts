// Agent Bridge Protocol (ABP v1) and companion Customer Container API schemas.
// Shared identically by Cloud Container Server (apps/api or standalone), Web UI, and Local Agent Bridge.
import { z } from 'zod'
import {
  CardResponseInputSchema,
  DeliverableFileRefSchema,
  DeliverableMatrixSchema,
  VaultProposalItemSchema,
} from './cards.ts'
import { CapabilityCatalogSchema, ContainerDefinitionSchema } from './catalog.ts'
import {
  CreditAccountSchema,
  CreditHoldSchema,
  CreditLedgerEntrySchema,
  ProjectQuotaStatusSchema,
  ProjectSchema,
  ProjectStatusSchema,
  ProjectUsageSummarySchema,
  SafeRelativePathSchema,
  SandboxAreaSchema,
  SandboxFileSchema,
  SharedSpaceScopeSchema,
  SpaceFileSchema,
  StudioStatusSummarySchema,
  VaultItemSchema,
  VaultProfileSchema,
} from './domain.ts'
import { EventLaneSchema, ProjectEventSchema } from './events.ts'

export const ABP_PROTOCOL_VERSION = 'abp/1.0' as const

// ---- Error Envelope --------------------------------------------------------------------------------------

export const BridgeErrorResponseSchema = z.object({
  error: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
})
export type BridgeErrorResponse = z.infer<typeof BridgeErrorResponseSchema>

// ---- 1. Catalog & Manifest -------------------------------------------------------------------------------

export const BridgeCatalogResponseSchema = z.object({
  protocolVersion: z.string().min(1),
  catalog: CapabilityCatalogSchema,
  container: ContainerDefinitionSchema,
})
export type BridgeCatalogResponse = z.infer<typeof BridgeCatalogResponseSchema>

// ---- 2. Projects & Claim / Lease Heartbeat ---------------------------------------------------------------

export const ListProjectsQuerySchema = z.object({
  status: z.array(ProjectStatusSchema).optional(),
  limit: z.number().int().min(1).max(100).default(50),
})
export type ListProjectsQuery = z.infer<typeof ListProjectsQuerySchema>

export const ListProjectsResponseSchema = z.object({
  projects: z.array(ProjectSchema),
})
export type ListProjectsResponse = z.infer<typeof ListProjectsResponseSchema>

export const ClaimProjectRequestSchema = z.object({
  agentId: z.string().min(1).max(128),
  leaseTtlSeconds: z.number().int().min(30).max(3600).default(300),
})
export type ClaimProjectRequest = z.infer<typeof ClaimProjectRequestSchema>

export const ClaimProjectResponseSchema = z.object({
  project: ProjectSchema,
  leaseTtlSeconds: z.number().int().positive(),
  leaseExpiresAt: z.string().datetime(),
})
export type ClaimProjectResponse = z.infer<typeof ClaimProjectResponseSchema>

export const HeartbeatRequestSchema = z.object({
  agentId: z.string().min(1).max(128),
  leaseTtlSeconds: z.number().int().min(30).max(3600).default(300),
})
export type HeartbeatRequest = z.infer<typeof HeartbeatRequestSchema>

export const HeartbeatResponseSchema = z.object({
  projectId: z.string().min(1),
  agentId: z.string().min(1),
  leaseExpiresAt: z.string().datetime(),
})
export type HeartbeatResponse = z.infer<typeof HeartbeatResponseSchema>

export const ReleaseProjectRequestSchema = z.object({
  agentId: z.string().min(1).max(128),
  reason: z.string().max(500).optional(),
})
export type ReleaseProjectRequest = z.infer<typeof ReleaseProjectRequestSchema>

export const ReleaseProjectResponseSchema = z.object({
  project: ProjectSchema,
  releasedBy: z.string().min(1),
})
export type ReleaseProjectResponse = z.infer<typeof ReleaseProjectResponseSchema>

export const UpdateStudioStatusRequestSchema = z.object({
  state: z.enum(['idle', 'running']),
  taskType: z.string().min(1).nullable().optional(),
  summary: z.string().nullable().optional(),
  startedAt: z.string().datetime().nullable().optional(),
})
export type UpdateStudioStatusRequest = z.infer<typeof UpdateStudioStatusRequestSchema>

export const UpdateStudioStatusResponseSchema = z.object({
  project: ProjectSchema,
  studioStatus: StudioStatusSummarySchema,
})
export type UpdateStudioStatusResponse = z.infer<typeof UpdateStudioStatusResponseSchema>

export const UnlockUploadRequestSchema = z.object({
  reason: z.string().max(500).optional(),
})
export type UnlockUploadRequest = z.infer<typeof UnlockUploadRequestSchema>

export const UnlockUploadResponseSchema = z.object({
  project: ProjectSchema,
})
export type UnlockUploadResponse = z.infer<typeof UnlockUploadResponseSchema>

// ---- 3. Sandbox & Mounted Vault --------------------------------------------------------------------------

export const SandboxFileDescriptorSchema = SandboxFileSchema.extend({
  downloadPath: z.string().min(1),
})
export type SandboxFileDescriptor = z.infer<typeof SandboxFileDescriptorSchema>

export const SandboxManifestResponseSchema = z.object({
  project: ProjectSchema,
  files: z.array(SandboxFileDescriptorSchema),
  vault: z
    .object({
      profile: VaultProfileSchema,
      items: z.array(VaultItemSchema),
    })
    .nullable(),
})
export type SandboxManifestResponse = z.infer<typeof SandboxManifestResponseSchema>

export const UploadSandboxFileMetadataSchema = z.object({
  area: SandboxAreaSchema.default('deliverables'),
  path: SafeRelativePathSchema,
  filename: z.string().min(1),
  mimeType: z.string().min(1).default('application/octet-stream'),
  version: z.string().min(1).optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
})
export type UploadSandboxFileMetadata = z.infer<typeof UploadSandboxFileMetadataSchema>

export const UploadSandboxFileResponseSchema = z.object({
  file: SandboxFileDescriptorSchema,
})
export type UploadSandboxFileResponse = z.infer<typeof UploadSandboxFileResponseSchema>

// ---- 3b. Dual-Layer Spaces Bridge Schemas ----------------------------------------------------------------

export const BridgeProjectSpacesResponseSchema = z.object({
  projectId: z.string().min(1),
  ownerSubject: z.string().min(1),
  sharedStudio: z.array(SpaceFileSchema),
  sharedCustomer: z.array(SpaceFileSchema),
  projectFiles: z.array(SandboxFileSchema),
})
export type BridgeProjectSpacesResponse = z.infer<typeof BridgeProjectSpacesResponseSchema>

export const BridgePromoteSpaceFileRequestSchema = z.object({
  fileId: z.string().min(1),
  scope: SharedSpaceScopeSchema.default('shared_customer'),
  targetPath: SafeRelativePathSchema.optional(),
  description: z.string().max(1000).optional(),
  tags: z.array(z.string().min(1)).max(32).optional(),
})
export type BridgePromoteSpaceFileRequest = z.input<typeof BridgePromoteSpaceFileRequestSchema>

// ---- 4. Events (Cursor Catch-up + SSE) -------------------------------------------------------------------

export const GetEventsQuerySchema = z.object({
  afterSeq: z.number().int().nonnegative().default(0),
  limit: z.number().int().min(1).max(200).default(100),
})
export type GetEventsQuery = z.infer<typeof GetEventsQuerySchema>

export const GetEventsResponseSchema = z.object({
  projectId: z.string().min(1),
  events: z.array(ProjectEventSchema),
  lastSeq: z.number().int().nonnegative(),
  hasMore: z.boolean().default(false),
})
export type GetEventsResponse = z.infer<typeof GetEventsResponseSchema>

export const PostEventResponseSchema = z.object({
  event: ProjectEventSchema,
  deduplicated: z.boolean().default(false),
})
export type PostEventResponse = z.infer<typeof PostEventResponseSchema>

// ---- 5. Atomic Deliverable Publish & Vault Proposal ------------------------------------------------------

export const PublishDeliverablesRequestSchema = z.object({
  version: z.string().min(1),
  title: z.string().min(1),
  summary: z.string().min(1),
  files: z
    .array(
      z.object({
        fileId: z.string().min(1),
        role: z.string().optional(),
        description: z.string().optional(),
      }),
    )
    .min(1),
  matrix: DeliverableMatrixSchema.optional(),
  revisionNumber: z.number().int().nonnegative().optional(),
  includedRevisionsRemaining: z.number().int().nonnegative().optional(),
  nextRevisionFeeCredits: z.number().int().nonnegative().optional(),
  settleHoldId: z.string().min(1).optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
})
export type PublishDeliverablesRequest = z.input<typeof PublishDeliverablesRequestSchema>

export const PublishDeliverablesResponseSchema = z.object({
  event: ProjectEventSchema,
  deliverables: z.array(DeliverableFileRefSchema),
  settledHold: CreditHoldSchema.nullable().default(null),
  ledgerEntry: CreditLedgerEntrySchema.nullable().default(null),
})
export type PublishDeliverablesResponse = z.infer<typeof PublishDeliverablesResponseSchema>

export const ProposeVaultRequestSchema = z.object({
  title: z.string().min(1),
  summary: z.string().min(1),
  targetProfileId: z.string().min(1).optional(),
  items: z.array(VaultProposalItemSchema).min(1),
  idempotencyKey: z.string().min(1).max(128).optional(),
})
export type ProposeVaultRequest = z.input<typeof ProposeVaultRequestSchema>

export const ProposeVaultResponseSchema = z.object({
  event: ProjectEventSchema,
  deduplicated: z.boolean().default(false),
})
export type ProposeVaultResponse = z.infer<typeof ProposeVaultResponseSchema>

// ---- 6. Companion Customer Container API Schemas ---------------------------------------------------------

export const RespondCardRequestSchema = CardResponseInputSchema
export type RespondCardRequest = z.infer<typeof RespondCardRequestSchema>

export const RespondCardResponseSchema = z.object({
  event: ProjectEventSchema,
  creditHold: CreditHoldSchema.nullable().default(null),
  creditLedgerEntry: CreditLedgerEntrySchema.nullable().default(null),
  committedVaultItems: z.array(VaultItemSchema).default([]),
})
export type RespondCardResponse = z.infer<typeof RespondCardResponseSchema>

export const CreditStatusResponseSchema = z.object({
  account: CreditAccountSchema,
  holds: z.array(CreditHoldSchema),
  ledger: z.array(CreditLedgerEntrySchema),
})
export type CreditStatusResponse = z.infer<typeof CreditStatusResponseSchema>

export const TopUpCreditsRequestSchema = z.object({
  amountCredits: z.number().int().positive(),
  reason: z.string().min(1).default('Manual top-up'),
  idempotencyKey: z.string().min(1).max(128),
})
export type TopUpCreditsRequest = z.infer<typeof TopUpCreditsRequestSchema>

export const ModelTokenRequestSchema = z.object({
  projectId: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
})
export type ModelTokenRequest = z.infer<typeof ModelTokenRequestSchema>

export const ModelTokenResponseSchema = z.object({
  baseUrl: z.string().url(),
  apiKey: z.string().min(1),
  allowedModels: z.array(z.string()),
  expiresAt: z.string().datetime().optional(),
})
export type ModelTokenResponse = z.infer<typeof ModelTokenResponseSchema>

// ---- 7. Project Usage Reporting & Quota Grant ------------------------------------------------------------

export const UsageReportStepSchema = z.object({
  stepIndex: z.number().int().nonnegative(),
  model: z.string().min(1).max(128).optional(),
  inputTokens: z.number().int().nonnegative().default(0),
  cacheReadTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  createdAt: z.string().datetime().optional(),
})
export type UsageReportStep = z.infer<typeof UsageReportStepSchema>

export const ReportProjectUsageRequestSchema = z
  .object({
    idempotencyKey: z.string().min(1).max(160),
    lane: EventLaneSchema.optional(),
    runner: z.string().min(1).max(64).optional(),
    model: z.string().min(1).max(128).optional(),
    conversationId: z.string().min(1).max(160).optional(),
    turnCount: z.number().int().nonnegative().default(1),
    inputTokens: z.number().int().nonnegative().optional(),
    cacheReadTokens: z.number().int().nonnegative().optional(),
    outputTokens: z.number().int().nonnegative().optional(),
    steps: z.array(UsageReportStepSchema).max(500).optional(),
    metadata: z.record(z.string(), z.unknown()).default({}),
  })
  .refine(
    (val) =>
      (val.steps !== undefined && val.steps.length > 0) ||
      val.inputTokens !== undefined ||
      val.cacheReadTokens !== undefined ||
      val.outputTokens !== undefined,
    { message: 'Either non-empty steps or token counts must be provided' },
  )
export type ReportProjectUsageRequest = z.input<typeof ReportProjectUsageRequestSchema>

export const ReportProjectUsageResponseSchema = z.object({
  project: ProjectSchema,
  usageSummary: ProjectUsageSummarySchema,
  deduplicated: z.boolean().default(false),
  appliedSteps: z.number().int().nonnegative().default(0),
  deltaBillableTokens: z.number().int().nonnegative().default(0),
  chargedCredits: z.number().int().nonnegative().default(0),
  ledgerEntry: CreditLedgerEntrySchema.nullable().default(null),
  emittedEvents: z.array(ProjectEventSchema).default([]),
})
export type ReportProjectUsageResponse = z.infer<typeof ReportProjectUsageResponseSchema>

export const GrantProjectQuotaRequestSchema = z.object({
  bonusTokens: z.number().int().positive(),
  reason: z.string().trim().min(1).max(500).default('Admin quota bonus grant'),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})
export type GrantProjectQuotaRequest = z.input<typeof GrantProjectQuotaRequestSchema>

export const GrantProjectQuotaResponseSchema = z.object({
  project: ProjectSchema,
  usageSummary: ProjectUsageSummarySchema,
  grantedBonusTokens: z.number().int().nonnegative(),
  unblocked: z.boolean().default(false),
  emittedEvents: z.array(ProjectEventSchema).default([]),
})
export type GrantProjectQuotaResponse = z.infer<typeof GrantProjectQuotaResponseSchema>

export const ProjectUsageHistoryItemSchema = z.object({
  id: z.string().min(1),
  lane: EventLaneSchema.nullable().default(null),
  inputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  billableTokens: z.number().int().nonnegative(),
  turnCount: z.number().int().nonnegative(),
  chargedCredits: z.number().int().nonnegative(),
  quotaStatusAfter: ProjectQuotaStatusSchema,
  createdAt: z.string().datetime(),
})
export type ProjectUsageHistoryItem = z.infer<typeof ProjectUsageHistoryItemSchema>

export const GetProjectUsageResponseSchema = z.object({
  projectId: z.string().min(1),
  usageSummary: ProjectUsageSummarySchema,
  history: z.array(ProjectUsageHistoryItemSchema),
})
export type GetProjectUsageResponse = z.infer<typeof GetProjectUsageResponseSchema>
