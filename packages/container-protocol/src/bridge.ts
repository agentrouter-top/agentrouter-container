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
  ProjectSchema,
  ProjectStatusSchema,
  SafeRelativePathSchema,
  SandboxAreaSchema,
  SandboxFileSchema,
  StudioStatusSummarySchema,
  VaultItemSchema,
  VaultProfileSchema,
} from './domain.ts'
import { ProjectEventSchema } from './events.ts'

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
