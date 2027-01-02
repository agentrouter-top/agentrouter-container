// Agent Bridge Protocol (ABP v1) and companion Customer Container API schemas.
// Shared identically by Cloud Container Server (apps/api or standalone), Web UI, and Local Agent Bridge.
import { z } from 'zod'
import {
  ANNOTATION_STATUSES,
  ArtifactAnchorSchema,
  ProjectAnnotationSchema,
  TRIAGE_DECISIONS,
} from './annotations.ts'
import { ArtifactKindSchema, ProjectArtifactViewSchema } from './artifacts.ts'
import {
  CardContributorSchema,
  CardResponseInputSchema,
  DeliverableFileRefSchema,
  DeliverableMatrixSchema,
  VaultProposalItemSchema,
} from './cards.ts'
import {
  CapabilityCatalogSchema,
  CliStreamProfileSchema,
  ContainerDefinitionSchema,
  SpecialistRoleProfileSchema,
} from './catalog.ts'
import {
  CreditAccountSchema,
  CreditHoldSchema,
  CreditLedgerEntrySchema,
  ProjectCollaborationModeSchema,
  ProjectKindSchema,
  ProjectQuotaStatusSchema,
  ProjectSchema,
  ProjectStatusSchema,
  ProjectUsageSummarySchema,
  SafeRelativePathSchema,
  SandboxAreaSchema,
  SandboxFileSchema,
  SharedSpaceScopeSchema,
  SpaceFileSchema,
  StudioActiveWaveSchema,
  StudioSpecialistRuntimeStatusSchema,
  StudioStatusSummarySchema,
  VaultItemSchema,
  VaultProfileSchema,
  WorkflowModeSchema,
} from './domain.ts'
import {
  CoordinatorReceiptStageSchema,
  EventLaneSchema,
  ProjectEventSchema,
  UiComponentEventBodySchema,
  UiComponentStatusSchema,
  UiInteractionEventBodySchema,
} from './events.ts'
import {
  LaneQuotaDecisionSchema,
  LaneQuotaSummarySchema,
  WorkerQuotaStateSchema,
} from './lane-quota.ts'
import {
  BridgeExternalRefFileDescriptorSchema,
  type BridgeExternalRefFileDescriptor,
} from './tree-crud.ts'
import { DirectoryIndexSchema } from './directory-index.ts'

export { BridgeExternalRefFileDescriptorSchema, type BridgeExternalRefFileDescriptor }
export * from './directory-index.ts'
export * from './directory-index-assembler.ts'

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
  kind: z.array(ProjectKindSchema).optional(),
  hasPendingWork: z.boolean().optional(),
  limit: z.number().int().min(1).max(100).default(50),
})
export type ListProjectsQuery = z.infer<typeof ListProjectsQuerySchema>

export const ListProjectsResponseSchema = z.object({
  projects: z.array(ProjectSchema),
})
export type ListProjectsResponse = z.infer<typeof ListProjectsResponseSchema>

export const BridgeCreateSpaceRequestSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(4000).optional(),
  initialPrompt: z.string().trim().max(4000).optional(),
  copyFileIds: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
  workflowMode: WorkflowModeSchema.default('direct'),
  collaborationMode: ProjectCollaborationModeSchema.optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})
export type BridgeCreateSpaceRequest = z.input<typeof BridgeCreateSpaceRequestSchema>

export const BridgeCreateSpaceResponseSchema = z.object({
  space: ProjectSchema,
  event: ProjectEventSchema,
  copiedFilesCount: z.number().int().nonnegative(),
  deduplicated: z.boolean(),
})
export type BridgeCreateSpaceResponse = z.infer<typeof BridgeCreateSpaceResponseSchema>

export const GetProjectResponseSchema = z.object({
  project: ProjectSchema,
})
export type GetProjectResponse = z.infer<typeof GetProjectResponseSchema>

export const ClaimProjectRequestSchema = z.object({
  agentId: z.string().min(1).max(128),
  executorId: z.string().min(1).max(128).optional(),
  workerId: z.string().trim().min(1).max(128).optional(),
  leaseTtlSeconds: z.number().int().min(15).max(3600).default(300),
  activeRuns: z.number().int().nonnegative().max(1000).optional(),
  maxConcurrent: z.number().int().positive().max(1000).optional(),
  quotaHeadroomPct: z.number().int().min(0).max(100).optional(),
  draining: z.boolean().optional(),
  cooldownUntil: z.string().datetime().nullable().optional(),
})
export type ClaimProjectRequest = z.infer<typeof ClaimProjectRequestSchema>

export const ClaimProjectResponseSchema = z.object({
  project: ProjectSchema,
  leaseTtlSeconds: z.number().int().positive(),
  leaseExpiresAt: z.string().datetime(),
  leaseEpoch: z.number().int().nonnegative().optional(),
  workerId: z.string().min(1).optional(),
  leaseToken: z.string().min(1).optional(),
  leaseTokenExpiresAt: z.string().datetime().optional(),
})
export type ClaimProjectResponse = z.infer<typeof ClaimProjectResponseSchema>

export const HeartbeatRequestSchema = z.object({
  agentId: z.string().min(1).max(128),
  executorId: z.string().min(1).max(128).optional(),
  workerId: z.string().trim().min(1).max(128).optional(),
  leaseEpoch: z.number().int().nonnegative().optional(),
  leaseTtlSeconds: z.number().int().min(15).max(3600).default(300),
  activeRuns: z.number().int().nonnegative().max(1000).optional(),
  maxConcurrent: z.number().int().positive().max(1000).optional(),
  quotaHeadroomPct: z.number().int().min(0).max(100).optional(),
  draining: z.boolean().optional(),
  cooldownUntil: z.string().datetime().nullable().optional(),
})
export type HeartbeatRequest = z.infer<typeof HeartbeatRequestSchema>

export const HeartbeatResponseSchema = z.object({
  projectId: z.string().min(1),
  agentId: z.string().min(1),
  leaseExpiresAt: z.string().datetime(),
  leaseEpoch: z.number().int().nonnegative().optional(),
  workerId: z.string().min(1).optional(),
  leaseToken: z.string().min(1).optional(),
  leaseTokenExpiresAt: z.string().datetime().optional(),
})
export type HeartbeatResponse = z.infer<typeof HeartbeatResponseSchema>

export const ReleaseProjectRequestSchema = z.object({
  agentId: z.string().min(1).max(128),
  executorId: z.string().min(1).max(128).optional(),
  workerId: z.string().trim().min(1).max(128).optional(),
  leaseEpoch: z.number().int().nonnegative().optional(),
  handoverTargetWorkerId: z.string().trim().min(1).max(128).optional(),
  reason: z.string().max(500).optional(),
  clearAffinity: z.boolean().default(true),
  silent: z.boolean().default(false),
})
export type ReleaseProjectRequest = z.infer<typeof ReleaseProjectRequestSchema>

export const ReleaseProjectResponseSchema = z.object({
  project: ProjectSchema,
  releasedBy: z.string().min(1),
  leaseEpoch: z.number().int().nonnegative().optional(),
})
export type ReleaseProjectResponse = z.infer<typeof ReleaseProjectResponseSchema>

export const UpdateStudioStatusRequestSchema = z.object({
  state: z.enum(['idle', 'running']),
  taskType: z.string().min(1).nullable().optional(),
  summary: z.string().nullable().optional(),
  startedAt: z.string().datetime().nullable().optional(),
  coordinatorStage: CoordinatorReceiptStageSchema.nullable().optional(),
  activeWave: StudioActiveWaveSchema.nullable().optional(),
  specialists: z.array(StudioSpecialistRuntimeStatusSchema).optional(),
})
export type UpdateStudioStatusRequest = z.input<typeof UpdateStudioStatusRequestSchema>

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
  externalRefs: z.array(BridgeExternalRefFileDescriptorSchema).optional(),
  directoryIndex: DirectoryIndexSchema.optional(),
})
export type SandboxManifestResponse = z.infer<typeof SandboxManifestResponseSchema>

export const DeliverableVersionModeSchema = z.enum(['draft', 'release'])
export type DeliverableVersionMode = z.infer<typeof DeliverableVersionModeSchema>

export const UploadSandboxFileMetadataSchema = z.object({
  area: SandboxAreaSchema.default('deliverables'),
  path: SafeRelativePathSchema,
  filename: z.string().min(1),
  mimeType: z.string().min(1).default('application/octet-stream'),
  version: z.string().min(1).optional(),
  versionMode: DeliverableVersionModeSchema.optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
})
export type UploadSandboxFileMetadata = z.infer<typeof UploadSandboxFileMetadataSchema>

export const UploadSandboxFileResponseSchema = z.object({
  file: SandboxFileDescriptorSchema,
  unchanged: z.boolean().optional(),
})
export type UploadSandboxFileResponse = z.infer<typeof UploadSandboxFileResponseSchema>

// ---- 3b. Dual-Layer Spaces Bridge Schemas ----------------------------------------------------------------

export const BridgeProjectSpacesResponseSchema = z.object({
  projectId: z.string().min(1),
  ownerSubject: z.string().min(1),
  sharedStudio: z.array(SpaceFileSchema),
  sharedCustomer: z.array(SpaceFileSchema),
  projectFiles: z.array(SandboxFileSchema),
  externalRefs: z.array(BridgeExternalRefFileDescriptorSchema).optional(),
  directoryIndex: DirectoryIndexSchema.optional(),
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

export const UiComponentInteractRequestSchema = UiInteractionEventBodySchema
  .omit({ kind: true, componentId: true, componentType: true })
  .extend({
    action: z.string().trim().min(1).max(64),
    idempotencyKey: z.string().trim().min(1).max(128).optional(),
  })
export type UiComponentInteractRequest = z.input<typeof UiComponentInteractRequestSchema>

export const UiComponentInteractResponseSchema = z.object({
  event: ProjectEventSchema,
  componentId: z.string().min(1),
  status: UiComponentStatusSchema,
  deduplicated: z.boolean(),
})
export type UiComponentInteractResponse = z.infer<typeof UiComponentInteractResponseSchema>

export const EmitUiComponentRequestSchema = UiComponentEventBodySchema
  .omit({ kind: true, status: true })
  .extend({
    componentId: UiComponentEventBodySchema.shape.componentId.optional(),
    interactive: z.boolean().optional(),
    idempotencyKey: z.string().trim().min(1).max(128).optional(),
  })
export type EmitUiComponentRequest = z.input<typeof EmitUiComponentRequestSchema>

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
        artifactKind: ArtifactKindSchema.optional(),
        artifactTitle: z.string().trim().min(1).max(200).optional(),
        artifactSummary: z.string().trim().max(500).optional(),
        includeInPack: z.boolean().optional(),
      }),
    )
    .min(1),
  matrix: DeliverableMatrixSchema.optional(),
  revisionNumber: z.number().int().nonnegative().optional(),
  includedRevisionsRemaining: z.number().int().nonnegative().optional(),
  nextRevisionFeeCredits: z.number().int().nonnegative().optional(),
  settleHoldId: z.string().min(1).optional(),
  contributors: z.array(CardContributorSchema).max(16).optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
})
export type PublishDeliverablesRequest = z.input<typeof PublishDeliverablesRequestSchema>

export const PublishDeliverablesResponseSchema = z.object({
  event: ProjectEventSchema,
  deliverables: z.array(DeliverableFileRefSchema),
  settledHold: CreditHoldSchema.nullable().default(null),
  ledgerEntry: CreditLedgerEntrySchema.nullable().default(null),
  artifacts: z.array(ProjectArtifactViewSchema).optional(),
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

export const ModelUsageBreakdownSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative(),
  billableTokens: z.number().int().nonnegative().optional(),
  stepCount: z.number().int().nonnegative().optional(),
})
export type ModelUsageBreakdown = z.infer<typeof ModelUsageBreakdownSchema>

export const ConversationUsageStepsSchema = z.object({
  conversationId: z.string().min(1).max(160),
  parentConversationId: z.string().min(1).max(160).optional(),
  role: z.string().min(1).max(120).optional(),
  typeName: z.string().min(1).max(120).optional(),
  model: z.string().min(1).max(128).optional(),
  isSubagent: z.boolean().optional(),
  steps: z.array(UsageReportStepSchema).max(500),
})
export type ConversationUsageSteps = z.infer<typeof ConversationUsageStepsSchema>

export const ReportProjectUsageRequestSchema = z
  .object({
    idempotencyKey: z.string().min(1).max(160),
    lane: z.string().trim().min(1).max(64).optional(),
    runner: z.string().min(1).max(64).optional(),
    model: z.string().min(1).max(128).optional(),
    conversationId: z.string().min(1).max(160).optional(),
    turnCount: z.number().int().nonnegative().default(1),
    inputTokens: z.number().int().nonnegative().optional(),
    cacheReadTokens: z.number().int().nonnegative().optional(),
    outputTokens: z.number().int().nonnegative().optional(),
    steps: z.array(UsageReportStepSchema).max(500).optional(),
    conversationSteps: z.array(ConversationUsageStepsSchema).max(128).optional(),
    subagentRunsCount: z.number().int().nonnegative().optional(),
    byModel: z.record(z.string().min(1).max(128), ModelUsageBreakdownSchema).optional(),
    metadata: z.record(z.string(), z.unknown()).default({}),
  })
  .refine(
    (val) =>
      (val.steps !== undefined && val.steps.length > 0) ||
      (val.conversationSteps !== undefined &&
        val.conversationSteps.some((c) => c.steps.length > 0)) ||
      val.inputTokens !== undefined ||
      val.cacheReadTokens !== undefined ||
      val.outputTokens !== undefined,
    { message: 'Either non-empty steps, conversationSteps, or token counts must be provided' },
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
  lane: z.string().trim().min(1).max(64).nullable().default(null),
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

// ---- 8. Zero-Config Agent Profile, Project Annotations & Working-Draft Save -----------------------------

export const AgentExecutionModeSchema = z.enum(['local_bridge', 'cloud_sandbox'])
export type AgentExecutionMode = z.infer<typeof AgentExecutionModeSchema>

export const AgentRunnerKindSchema = z.enum(['agy', 'claude', 'codex', 'custom'])
export type AgentRunnerKind = z.infer<typeof AgentRunnerKindSchema>

export const BridgeAgentProfileResponseSchema = z.object({
  recipe: z.string().trim().min(1).max(120).nullable().default(null),
  executionMode: AgentExecutionModeSchema.nullable().default(null),
  isolationProfileId: z.string().trim().min(1).max(120).nullable().default(null),
  bundleRef: z.string().trim().min(1).max(512).nullable().default(null),
  bundleVersion: z.string().trim().min(1).max(64).nullable().default(null),
  checksum: z.string().trim().min(1).max(128).nullable().default(null),
  defaultRunner: AgentRunnerKindSchema.nullable().default(null),
  frontdeskModel: z.string().trim().min(1).max(120).nullable().default(null),
  workerModel: z.string().trim().min(1).max(120).nullable().default(null),
  maxConcurrentSpecialists: z.number().int().min(1).max(8).nullable().default(null),
  instructionsMarkdown: z.string().max(32_768).nullable().default(null),
  coordinatorLabel: z.string().trim().min(1).max(120).nullable().optional(),
  qaLoopEnabled: z.boolean().optional(),
  specialists: z.array(SpecialistRoleProfileSchema).optional(),
  cliStreamProfile: CliStreamProfileSchema.nullable().optional(),
  updatedAt: z.string().datetime().nullable().default(null),
})
export type BridgeAgentProfileResponse = z.infer<typeof BridgeAgentProfileResponseSchema>

export const ProjectTrafficDailyItemSchema = z.object({
  projectId: z.string().min(1),
  dayUtc: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  subject: z.string().min(1),
  billingAccountId: z.string().min(1).nullable().optional(),
  bridgeEventsBytesIn: z.number().int().nonnegative().default(0),
  bridgeEventsBytesOut: z.number().int().nonnegative().default(0),
  fileBytesIn: z.number().int().nonnegative().default(0),
  fileBytesOut: z.number().int().nonnegative().default(0),
  trafficBytesIn: z.number().int().nonnegative().default(0),
  trafficBytesOut: z.number().int().nonnegative().default(0),
  subagentRunsCount: z.number().int().nonnegative().default(0),
  updatedAt: z.string().datetime().optional(),
})
export type ProjectTrafficDailyItem = z.infer<typeof ProjectTrafficDailyItemSchema>

export const TrafficSummaryResponseSchema = z.object({
  days: z.number().int().positive().default(30),
  projectId: z.string().min(1).nullable().default(null),
  totals: z.object({
    trafficBytesIn: z.number().int().nonnegative().default(0),
    trafficBytesOut: z.number().int().nonnegative().default(0),
    bridgeEventsBytesIn: z.number().int().nonnegative().default(0),
    bridgeEventsBytesOut: z.number().int().nonnegative().default(0),
    fileBytesIn: z.number().int().nonnegative().default(0),
    fileBytesOut: z.number().int().nonnegative().default(0),
    subagentRunsCount: z.number().int().nonnegative().default(0),
  }),
  items: z.array(ProjectTrafficDailyItemSchema).default([]),
})
export type TrafficSummaryResponse = z.infer<typeof TrafficSummaryResponseSchema>

export const ListAnnotationsQuerySchema = z.object({
  targetId: z.string().min(1).max(128).optional(),
  status: z.enum(ANNOTATION_STATUSES).optional(),
  batchId: z.string().min(1).max(128).optional(),
})
export type ListAnnotationsQuery = z.infer<typeof ListAnnotationsQuerySchema>

export const ListAnnotationsResponseSchema = z.object({
  projectId: z.string().min(1),
  annotations: z.array(ProjectAnnotationSchema),
})
export type ListAnnotationsResponse = z.infer<typeof ListAnnotationsResponseSchema>

export const CreateAnnotationRequestSchema = z.object({
  anchor: ArtifactAnchorSchema,
  presetId: z.string().min(1).max(64),
  comment: z.string().max(4000).nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
})
export type CreateAnnotationRequest = z.input<typeof CreateAnnotationRequestSchema>

export const CreateAnnotationResponseSchema = z.object({
  annotation: ProjectAnnotationSchema,
  event: ProjectEventSchema,
})
export type CreateAnnotationResponse = z.infer<typeof CreateAnnotationResponseSchema>

export const CreateAnnotationBatchRequestSchema = z.object({
  items: z.array(CreateAnnotationRequestSchema).min(1).max(50),
  summary: z.string().max(2000).optional(),
})
export type CreateAnnotationBatchRequest = z.input<typeof CreateAnnotationBatchRequestSchema>

export const CreateAnnotationBatchResponseSchema = z.object({
  batchId: z.string().min(1),
  annotations: z.array(ProjectAnnotationSchema),
  event: ProjectEventSchema,
})
export type CreateAnnotationBatchResponse = z.infer<typeof CreateAnnotationBatchResponseSchema>

export const UpdateAnnotationRequestSchema = z.object({
  comment: z.string().max(4000).nullable().optional(),
  status: z.enum(ANNOTATION_STATUSES).optional(),
  triageDecision: z.enum(TRIAGE_DECISIONS).nullable().optional(),
  batchId: z.string().min(1).max(128).nullable().optional(),
  specialistRole: z.string().min(1).max(64).nullable().optional(),
  resolutionNote: z.string().max(2000).nullable().optional(),
})
export type UpdateAnnotationRequest = z.input<typeof UpdateAnnotationRequestSchema>

export const UpdateAnnotationResponseSchema = z.object({
  annotation: ProjectAnnotationSchema,
})
export type UpdateAnnotationResponse = z.infer<typeof UpdateAnnotationResponseSchema>

export const ResolveAnnotationsRequestSchema = z.object({
  annotationIds: z.array(z.string().min(1)).min(1).max(100),
  status: z.enum(['triaged', 'in_progress', 'resolved', 'dismissed']),
  triageDecision: z.enum(TRIAGE_DECISIONS).optional(),
  specialistRole: z.string().min(1).max(64).optional(),
  note: z.string().max(2000).optional(),
  targetAnchor: ArtifactAnchorSchema.optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
})
export type ResolveAnnotationsRequest = z.input<typeof ResolveAnnotationsRequestSchema>

export const ResolveAnnotationsResponseSchema = z.object({
  annotations: z.array(ProjectAnnotationSchema),
  event: ProjectEventSchema,
  deduplicated: z.boolean().default(false),
})
export type ResolveAnnotationsResponse = z.infer<typeof ResolveAnnotationsResponseSchema>

export const SaveDraftFileRequestSchema = z.object({
  content: z.string().max(5_000_000),
  expectedSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  createWorkingCopy: z.boolean().default(true),
})
export type SaveDraftFileRequest = z.input<typeof SaveDraftFileRequestSchema>

export const SaveDraftFileResponseSchema = z.object({
  file: SandboxFileSchema,
  forkedFromArea: SandboxAreaSchema.nullable().default(null),
  unchanged: z.boolean().optional(),
})
export type SaveDraftFileResponse = z.infer<typeof SaveDraftFileResponseSchema>

// ---- 9. Direct Cloud-First Space Read / Write / Patch Schemas --------------------------------------------

export const BridgeSpaceReadTextResponseSchema = z.object({
  fileId: z.string().min(1),
  scope: z.enum(['project', 'shared_customer', 'shared_studio', 'external_ref']),
  readOnly: z.boolean().optional(),
  area: SandboxAreaSchema.nullable().default(null),
  path: z.string().min(1),
  filename: z.string().min(1),
  mimeType: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().min(1),
  version: z.string().nullable().optional(),
  totalLines: z.number().int().nonnegative(),
  startLine: z.number().int().positive(),
  endLine: z.number().int().nonnegative(),
  truncated: z.boolean().default(false),
  content: z.string(),
})
export type BridgeSpaceReadTextResponse = z.infer<typeof BridgeSpaceReadTextResponseSchema>

export const BridgeSpaceWriteTextRequestSchema = z.object({
  area: z.enum(['working', 'deliverables']).default('working'),
  path: SafeRelativePathSchema,
  filename: z.string().trim().min(1).max(260).optional(),
  content: z.string().max(5_000_000),
  mimeType: z.string().trim().min(1).max(160).optional(),
  version: z.string().trim().min(1).max(64).optional(),
  versionMode: DeliverableVersionModeSchema.optional(),
  expectedSha256: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
  summary: z.string().trim().max(1000).optional(),
  agentRole: z.string().trim().min(1).max(64).optional(),
  agentLabel: z.string().trim().min(1).max(120).optional(),
  waveId: z.string().trim().min(1).max(128).optional(),
  emitFileUpdatedEvent: z.boolean().optional(),
})
export type BridgeSpaceWriteTextRequest = z.input<typeof BridgeSpaceWriteTextRequestSchema>

export const BridgeSpaceWriteTextResponseSchema = z.object({
  file: SandboxFileDescriptorSchema,
  created: z.boolean().default(false),
  previousFileId: z.string().min(1).nullable().default(null),
  event: ProjectEventSchema.nullable().default(null),
  unchanged: z.boolean().optional(),
})
export type BridgeSpaceWriteTextResponse = z.infer<typeof BridgeSpaceWriteTextResponseSchema>

export const BridgeSpacePatchEditSchema = z.object({
  target: z.string().min(1),
  replacement: z.string(),
  replaceAll: z.boolean().default(false),
})
export type BridgeSpacePatchEdit = z.input<typeof BridgeSpacePatchEditSchema>

export const BridgeSpacePatchTextRequestSchema = z.object({
  edits: z.array(BridgeSpacePatchEditSchema).min(1).max(50),
  expectedSha256: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
  createWorkingCopy: z.boolean().default(true),
  targetPath: SafeRelativePathSchema.optional(),
  version: z.string().trim().min(1).max(64).optional(),
  versionMode: DeliverableVersionModeSchema.optional(),
  summary: z.string().trim().max(1000).optional(),
  agentRole: z.string().trim().min(1).max(64).optional(),
  agentLabel: z.string().trim().min(1).max(120).optional(),
  waveId: z.string().trim().min(1).max(128).optional(),
  emitFileUpdatedEvent: z.boolean().optional(),
})
export type BridgeSpacePatchTextRequest = z.input<typeof BridgeSpacePatchTextRequestSchema>

export const BridgeSpacePatchTextResponseSchema = z.object({
  file: SandboxFileDescriptorSchema,
  forkedFromArea: SandboxAreaSchema.nullable().default(null),
  previousFileId: z.string().min(1).nullable().default(null),
  appliedEdits: z.number().int().nonnegative(),
  event: ProjectEventSchema.nullable().default(null),
  unchanged: z.boolean().optional(),
})
export type BridgeSpacePatchTextResponse = z.infer<typeof BridgeSpacePatchTextResponseSchema>

// ---- 9b. Non-Destructive Space Organize & Unified Workspace Tree -----------------------------------------

export const BridgeSpaceOrganizeOperationSchema = z.object({
  fileId: z.string().trim().min(1).max(128),
  targetFolder: z.string().trim().max(220).default(''),
  targetFilename: z.string().trim().min(1).max(200).optional(),
})
export type BridgeSpaceOrganizeOperation = z.input<typeof BridgeSpaceOrganizeOperationSchema>

export const BridgeSpaceOrganizeRequestSchema = z.object({
  operations: z.array(BridgeSpaceOrganizeOperationSchema).min(1).max(200),
  summary: z.string().trim().max(1000).optional(),
  agentRole: z.string().trim().min(1).max(64).optional(),
  agentLabel: z.string().trim().min(1).max(120).optional(),
  waveId: z.string().trim().min(1).max(128).optional(),
  emitEvent: z.boolean().default(true),
})
export type BridgeSpaceOrganizeRequest = z.input<typeof BridgeSpaceOrganizeRequestSchema>

export const BridgeSpaceOrganizeResultItemSchema = z.object({
  fileId: z.string().min(1),
  area: SandboxAreaSchema,
  previousPath: z.string().min(1),
  newPath: z.string().min(1),
  originalRelativePath: z.string().min(1).nullable(),
  previousFilename: z.string().min(1),
  newFilename: z.string().min(1),
  changed: z.boolean(),
  file: SandboxFileSchema,
})
export type BridgeSpaceOrganizeResultItem = z.infer<typeof BridgeSpaceOrganizeResultItemSchema>

export const BridgeSpaceOrganizeResponseSchema = z.object({
  projectId: z.string().min(1),
  movedCount: z.number().int().nonnegative(),
  unchangedCount: z.number().int().nonnegative(),
  results: z.array(BridgeSpaceOrganizeResultItemSchema),
  summary: z.string().nullable().default(null),
  event: ProjectEventSchema.nullable().default(null),
})
export type BridgeSpaceOrganizeResponse = z.infer<typeof BridgeSpaceOrganizeResponseSchema>

export const WorkspaceTreeFileItemSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1).nullable(),
  spaceScope: z.enum(['project', 'shared_customer', 'shared_studio']),
  area: z.enum(['inputs', 'working', 'deliverables', 'shared_customer', 'shared_studio']),
  path: z.string().min(1),
  originalRelativePath: z.string().min(1).nullable().optional(),
  filename: z.string().min(1),
  mimeType: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().min(1),
  version: z.string().nullable().optional(),
  uploadedBy: z.string().min(1),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime().optional(),
  downloadUrl: z.string().min(1),
})
export type WorkspaceTreeFileItem = z.infer<typeof WorkspaceTreeFileItemSchema>

export const WorkspaceTreeRootNodeSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['project', 'shared']),
  name: z.string().min(1),
  slug: z.string().min(1).optional(),
  projectId: z.string().min(1).nullable(),
  status: ProjectStatusSchema.optional(),
  archivedAt: z.string().datetime().nullable().optional(),
  fileCount: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  updatedAt: z.string().datetime(),
  files: z.array(WorkspaceTreeFileItemSchema),
})
export type WorkspaceTreeRootNode = z.infer<typeof WorkspaceTreeRootNodeSchema>

export const WorkspaceTreeResponseSchema = z.object({
  rootName: z.string().min(1),
  totalProjects: z.number().int().nonnegative(),
  totalFiles: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  roots: z.array(WorkspaceTreeRootNodeSchema),
})
export type WorkspaceTreeResponse = z.infer<typeof WorkspaceTreeResponseSchema>

// ---- 10. Two-Layer Conversation Memory (Soft Executor Affinity + Cloud Rolling Handoff Memory) -----------

export const WatchWorkerAuthModeSchema = z.enum(['keyring', 'adc_payg', 'api_key'])
export type WatchWorkerAuthMode = z.infer<typeof WatchWorkerAuthModeSchema>

export const WatchWorkerStatusSchema = z.enum(['online', 'draining', 'cooldown', 'offline'])
export type WatchWorkerStatus = z.infer<typeof WatchWorkerStatusSchema>

export const WatchWorkerQuotaSourceSchema = z.enum([
  'agy_usage',
  'soft_5h',
  'rate_limit_429',
  'unknown',
])
export type WatchWorkerQuotaSource = z.infer<typeof WatchWorkerQuotaSourceSchema>

export const WatchWorkerHeartbeatRequestSchema = z.object({
  workerId: z.string().trim().min(1).max(128),
  agentId: z.string().trim().min(1).max(128).optional(),
  hostOs: z.string().trim().min(1).max(32).optional(),
  authMode: WatchWorkerAuthModeSchema.optional(),
  accountFingerprint: z.string().trim().max(64).nullable().optional(),
  status: WatchWorkerStatusSchema.default('online'),
  draining: z.boolean().optional(),
  activeRuns: z.number().int().nonnegative().max(1000).optional(),
  activeProjects: z.number().int().nonnegative().max(1000).optional(),
  maxConcurrent: z.number().int().positive().max(1000).optional(),
  maxConcurrency: z.number().int().positive().max(1000).optional(),
  quotaHeadroomPct: z.number().int().min(0).max(100).default(100),
  quota5hUsedPct: z.number().int().min(0).max(100).nullable().optional(),
  quotaSource: WatchWorkerQuotaSourceSchema.default('unknown'),
  quotaResetAt: z.string().datetime().nullable().optional(),
  cooldownUntil: z.string().datetime().nullable().optional(),
  capabilities: z.record(z.string(), z.unknown()).default({}),
  metadata: z.record(z.string(), z.unknown()).default({}),
  pid: z.number().int().positive().max(4_194_304).optional(),
  runner: z.string().trim().min(1).max(32).optional(),
  bridgeVersion: z.string().trim().min(1).max(32).optional(),
})
export type WatchWorkerHeartbeatRequest = z.input<typeof WatchWorkerHeartbeatRequestSchema>

export const WatchWorkerHeartbeatResponseSchema = z.object({
  workerId: z.string().min(1),
  agentId: z.string(),
  hostOs: z.string().min(1),
  authMode: WatchWorkerAuthModeSchema,
  accountFingerprint: z.string().nullable().optional(),
  status: WatchWorkerStatusSchema,
  draining: z.boolean(),
  activeRuns: z.number().int().nonnegative(),
  activeProjects: z.number().int().nonnegative(),
  maxConcurrent: z.number().int().positive(),
  maxConcurrency: z.number().int().positive(),
  quotaHeadroomPct: z.number().int().min(0).max(100),
  quota5hUsedPct: z.number().int().min(0).max(100).nullable().optional(),
  quotaSource: WatchWorkerQuotaSourceSchema,
  quotaResetAt: z.string().datetime().nullable().optional(),
  cooldownUntil: z.string().datetime().nullable().optional(),
  capabilities: z.record(z.string(), z.unknown()).default({}),
  lastHeartbeatAt: z.string().datetime(),
})
export type WatchWorkerHeartbeatResponse = z.infer<typeof WatchWorkerHeartbeatResponseSchema>

export const BridgeExecutorStatusSchema = z.enum(['online', 'draining', 'offline'])
export type BridgeExecutorStatus = z.infer<typeof BridgeExecutorStatusSchema>

export const BridgeExecutorHeartbeatRequestSchema = z.object({
  executorId: z.string().trim().min(1).max(128),
  activeRuns: z.number().int().nonnegative().max(1000).default(0),
  maxConcurrent: z.number().int().positive().max(1000).default(3),
  status: BridgeExecutorStatusSchema.default('online'),
  pid: z.number().int().positive().max(4_194_304).optional(),
  runner: z.string().trim().min(1).max(32).optional(),
  bridgeVersion: z.string().trim().min(1).max(32).optional(),
  quotaHeadroomPct: z.number().int().min(0).max(100).optional(),
  quota5hUsedPct: z.number().int().min(0).max(100).nullable().optional(),
  quotaSource: WatchWorkerQuotaSourceSchema.optional(),
  cooldownUntil: z.string().datetime().nullable().optional(),
  draining: z.boolean().optional(),
  authMode: WatchWorkerAuthModeSchema.optional(),
  hostOs: z.string().trim().min(1).max(32).optional(),
})
export type BridgeExecutorHeartbeatRequest = z.input<typeof BridgeExecutorHeartbeatRequestSchema>

export const BridgeExecutorHeartbeatResponseSchema = z.object({
  executorId: z.string().min(1),
  status: BridgeExecutorStatusSchema,
  activeRuns: z.number().int().nonnegative(),
  maxConcurrent: z.number().int().positive(),
  pid: z.number().int().positive().nullable().optional(),
  runner: z.string().nullable().optional(),
  bridgeVersion: z.string().nullable().optional(),
  lastSeenAt: z.string().datetime(),
})
export type BridgeExecutorHeartbeatResponse = z.infer<typeof BridgeExecutorHeartbeatResponseSchema>

export const HandoffRecentTurnSchema = z.object({
  seq: z.number().int().positive(),
  role: z.enum(['customer', 'assistant', 'system']),
  kind: z.string().min(1).max(64),
  summary: z.string().max(4000),
  createdAt: z.string().datetime(),
})
export type HandoffRecentTurn = z.infer<typeof HandoffRecentTurnSchema>

export const HandoffSpaceFileItemSchema = z.object({
  fileId: z.string().min(1),
  area: SandboxAreaSchema,
  path: z.string().min(1),
  filename: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  version: z.string().nullable().optional(),
})
export type HandoffSpaceFileItem = z.infer<typeof HandoffSpaceFileItemSchema>

export const HandoffUnresolvedAnnotationSchema = z.object({
  id: z.string().min(1),
  targetId: z.string().min(1),
  presetLabel: z.string().min(1),
  status: z.enum(['open', 'triaged', 'in_progress']),
  comment: z.string().max(1000).nullable().default(null),
  sectionTitle: z.string().max(256).nullable().default(null),
  quote: z.string().max(500).nullable().default(null),
})
export type HandoffUnresolvedAnnotation = z.infer<typeof HandoffUnresolvedAnnotationSchema>

export const HandoffUserMemorySchema = z.object({
  fileId: z.string().min(1).nullable().default(null),
  path: z.string().min(1).default('偏好与规范.md'),
  content: z.string().max(8_192),
  sha256: z.string().min(1).nullable().default(null),
  bytes: z.number().int().nonnegative(),
  truncated: z.boolean().default(false),
  updatedAt: z.string().datetime().nullable().default(null),
  readOnly: z.literal(true).default(true),
})
export type HandoffUserMemory = z.infer<typeof HandoffUserMemorySchema>

export const HandoffContextResponseSchema = z.object({
  projectId: z.string().min(1),
  sessionEpoch: z.number().int().nonnegative(),
  preferredExecutorId: z.string().min(1).max(128).nullable(),
  handoffSummary: z.string().max(16_000).nullable(),
  handoffSummarySeq: z.number().int().nonnegative(),
  recentTurns: z.array(HandoffRecentTurnSchema).max(20),
  spaceManifest: z.array(HandoffSpaceFileItemSchema).max(50),
  unresolvedAnnotations: z.array(HandoffUnresolvedAnnotationSchema).max(50),
  userMemory: HandoffUserMemorySchema.nullable().optional(),
})
export type HandoffContextResponse = z.infer<typeof HandoffContextResponseSchema>

export const SpaceIndexPrimaryDraftSchema = z.object({
  title: z.string().min(1).max(120),
  version: z.string().min(1).max(64).nullable().default(null),
})
export type SpaceIndexPrimaryDraft = z.infer<typeof SpaceIndexPrimaryDraftSchema>

export const SpaceIndexItemSchema = z.object({
  projectId: z.string().min(1),
  title: z.string().min(1).max(120),
  status: z.string().min(1).max(64),
  stageId: z.string().min(1).max(128).nullable().default(null),
  versionTag: z.string().min(1).max(128),
  primaryDraft: SpaceIndexPrimaryDraftSchema.nullable().default(null),
  runningBackgroundCount: z.number().int().nonnegative().default(0),
  unresolvedAnnotationCount: z.number().int().nonnegative().default(0),
  updatedAt: z.string().datetime(),
  lines: z.array(z.string().min(1).max(200)).min(1).max(3),
})
export type SpaceIndexItem = z.infer<typeof SpaceIndexItemSchema>

export const SpacesIndexResponseSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  readOnly: z.literal(true).default(true),
  source: z.literal('runtime_derived').default('runtime_derived'),
  ownerSubject: z.string().min(1),
  forProjectId: z.string().min(1).nullable().default(null),
  version: z.string().min(1).max(64),
  generatedAt: z.string().datetime(),
  totalActiveSpaces: z.number().int().nonnegative(),
  truncated: z.boolean().default(false),
  spaces: z.array(SpaceIndexItemSchema).max(30),
})
export type SpacesIndexResponse = z.infer<typeof SpacesIndexResponseSchema>

export const UpdateHandoffSummaryRequestSchema = z.object({
  handoffSummary: z.string().trim().min(1).max(8_000),
  handoffSummarySeq: z.number().int().nonnegative(),
  preferredExecutorId: z.string().trim().min(1).max(128).optional(),
  bumpSessionEpoch: z.boolean().default(false),
})
export type UpdateHandoffSummaryRequest = z.input<typeof UpdateHandoffSummaryRequestSchema>

export const UpdateHandoffSummaryResponseSchema = z.object({
  projectId: z.string().min(1),
  sessionEpoch: z.number().int().nonnegative(),
  preferredExecutorId: z.string().min(1).max(128).nullable(),
  handoffSummary: z.string().max(16_000).nullable(),
  handoffSummarySeq: z.number().int().nonnegative(),
  updated: z.boolean(),
})
export type UpdateHandoffSummaryResponse = z.infer<typeof UpdateHandoffSummaryResponseSchema>

// ---- 11. Dual-Pool Gated-Lane Worker Dispatch Soft-Leases ------------------------------------------------

export const WORKER_LEASE_POOL_SOURCES = [
  'monthly_pass',
  'project_included',
  'wallet',
  'free_pilot',
] as const
export const WorkerLeasePoolSourceSchema = z.enum(WORKER_LEASE_POOL_SOURCES)
export type WorkerLeasePoolSource = z.infer<typeof WorkerLeasePoolSourceSchema>

export const AcquireWorkerLeaseRequestSchema = z.object({
  dispatchId: z.string().trim().min(1).max(128),
  lane: z.string().trim().min(1).max(64).default('worker'),
  waveId: z.string().trim().min(1).max(128).optional(),
  specialistRole: z.string().trim().min(1).max(64).optional(),
  taskType: z.string().trim().min(1).max(64).optional(),
  estimatedCredits: z.number().int().nonnegative().optional(),
  estimatedTokens: z.number().int().nonnegative().optional(),
  leaseTtlSeconds: z.number().int().min(60).max(3600).optional(),
})
export type AcquireWorkerLeaseRequest = z.input<typeof AcquireWorkerLeaseRequestSchema>

export const AcquireWorkerLeaseResponseSchema = z.object({
  admitted: z.boolean(),
  leaseId: z.string().min(1).nullable().optional(),
  lane: z.string().min(1),
  poolSource: WorkerLeasePoolSourceSchema.nullable().optional(),
  reservedCredits: z.number().int().nonnegative().default(0),
  reservedTokens: z.number().int().nonnegative().default(0),
  expiresAt: z.string().datetime().nullable().optional(),
  workerQuotaState: WorkerQuotaStateSchema,
  reason: z.string().min(1),
  decision: LaneQuotaDecisionSchema.optional(),
  laneQuota: LaneQuotaSummarySchema.optional(),
  recommendedCustomerMessage: z.string().optional(),
  legacyFallback: z.boolean().optional(),
})
export type AcquireWorkerLeaseResponse = z.infer<typeof AcquireWorkerLeaseResponseSchema>

export const ReleaseWorkerLeaseRequestSchema = z.object({
  reason: z.string().trim().max(300).optional(),
})
export type ReleaseWorkerLeaseRequest = z.input<typeof ReleaseWorkerLeaseRequestSchema>

export const ReleaseWorkerLeaseResponseSchema = z.object({
  released: z.boolean(),
  projectId: z.string().min(1),
  dispatchId: z.string().min(1),
})
export type ReleaseWorkerLeaseResponse = z.infer<typeof ReleaseWorkerLeaseResponseSchema>
