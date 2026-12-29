// Annotations, deliverables, artifacts, vault proposals, studio status, usage, canvas feedback, and office verify ops.
import {
  ArchiveProjectArtifactResponseSchema,
  CreateOfficeVerifyJobResponseSchema,
  GetOfficeVerifyJobResponseSchema,
  ListAnnotationsResponseSchema,
  ListOfficeVerifyJobsResponseSchema,
  ListProjectArtifactsResponseSchema,
  ProposeVaultResponseSchema,
  PublishDeliverablesResponseSchema,
  ReportProjectUsageResponseSchema,
  ResolveAnnotationsResponseSchema,
  UnlockUploadResponseSchema,
  UpdateAnnotationResponseSchema,
  UpdateStudioStatusResponseSchema,
  UpsertProjectArtifactResponseSchema,
  type ArchiveProjectArtifactInput,
  type ArchiveProjectArtifactResponse,
  type CreateOfficeVerifyJobRequest,
  type CreateOfficeVerifyJobResponse,
  type GetOfficeVerifyJobResponse,
  type ListAnnotationsQuery,
  type ListAnnotationsResponse,
  type ListOfficeVerifyJobsResponse,
  type ListProjectArtifactsQuery,
  type ListProjectArtifactsResponse,
  type OfficeVerifyJobStatus,
  type ProposeVaultRequest,
  type ProposeVaultResponse,
  type PublishDeliverablesRequest,
  type PublishDeliverablesResponse,
  type ReportProjectUsageRequest,
  type ReportProjectUsageResponse,
  type ResolveAnnotationsRequest,
  type ResolveAnnotationsResponse,
  type UnlockUploadResponse,
  type UpdateAnnotationRequest,
  type UpdateAnnotationResponse,
  type UpdateStudioStatusRequest,
  type UpdateStudioStatusResponse,
  type UpsertProjectArtifactInput,
  type UpsertProjectArtifactResponse,
} from '@agentrouter-top/container-protocol'
import {
  BridgeCanvasFocusResponseSchema,
  BridgeReportFeedbackResponseSchema,
  type BridgeCanvasFocusResponse,
  type BridgeReportFeedbackResponse,
  type ContainerCanvasFocusInput,
  type ContainerReportFeedbackInput,
} from '../tools-canvas-feedback.ts'
import type { BridgeClientTransport } from './transport.ts'

export async function listAnnotations(
  transport: BridgeClientTransport,
  projectId: string,
  query: Partial<ListAnnotationsQuery> = {},
): Promise<ListAnnotationsResponse> {
  const params = new URLSearchParams()
  if (query.targetId) params.set('targetId', query.targetId)
  if (query.status) params.set('status', query.status)
  if (query.batchId) params.set('batchId', query.batchId)
  const qs = params.toString()
  return transport.requestJson(
    'GET',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/annotations${qs ? `?${qs}` : ''}`,
    ListAnnotationsResponseSchema,
  )
}

export async function updateAnnotation(
  transport: BridgeClientTransport,
  projectId: string,
  annotationId: string,
  input: UpdateAnnotationRequest,
): Promise<UpdateAnnotationResponse> {
  return transport.requestJson(
    'PATCH',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/annotations/${encodeURIComponent(annotationId)}`,
    UpdateAnnotationResponseSchema,
    input,
  )
}

export async function resolveAnnotations(
  transport: BridgeClientTransport,
  projectId: string,
  input: ResolveAnnotationsRequest,
): Promise<ResolveAnnotationsResponse> {
  return transport.requestJson(
    'POST',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/annotations/resolve`,
    ResolveAnnotationsResponseSchema,
    input,
  )
}

export async function publishDeliverables(
  transport: BridgeClientTransport,
  projectId: string,
  input: PublishDeliverablesRequest,
): Promise<PublishDeliverablesResponse> {
  return transport.requestJson(
    'POST',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/deliverables`,
    PublishDeliverablesResponseSchema,
    input,
  )
}

export async function upsertArtifact(
  transport: BridgeClientTransport,
  projectId: string,
  input: UpsertProjectArtifactInput,
): Promise<UpsertProjectArtifactResponse> {
  return transport.requestJson(
    'POST',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/artifacts/upsert`,
    UpsertProjectArtifactResponseSchema,
    input,
  )
}

export async function listArtifacts(
  transport: BridgeClientTransport,
  projectId: string,
  query: Partial<ListProjectArtifactsQuery> = {},
): Promise<ListProjectArtifactsResponse> {
  const params = new URLSearchParams()
  if (query.kind) params.set('kind', query.kind)
  if (query.status) params.set('status', query.status)
  if (query.includeStale !== undefined) params.set('includeStale', String(query.includeStale))
  const qs = params.toString()
  return transport.requestJson(
    'GET',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/artifacts${qs ? `?${qs}` : ''}`,
    ListProjectArtifactsResponseSchema,
  )
}

export async function archiveArtifact(
  transport: BridgeClientTransport,
  projectId: string,
  artifactId: string,
  input: ArchiveProjectArtifactInput = { status: 'archived' },
): Promise<ArchiveProjectArtifactResponse> {
  return transport.requestJson(
    'POST',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/artifacts/${encodeURIComponent(artifactId)}/archive`,
    ArchiveProjectArtifactResponseSchema,
    input,
  )
}

export async function proposeVault(
  transport: BridgeClientTransport,
  projectId: string,
  input: ProposeVaultRequest,
): Promise<ProposeVaultResponse> {
  return transport.requestJson(
    'POST',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/vault-proposals`,
    ProposeVaultResponseSchema,
    input,
  )
}

export async function updateStudioStatus(
  transport: BridgeClientTransport,
  projectId: string,
  input: UpdateStudioStatusRequest,
): Promise<UpdateStudioStatusResponse> {
  return transport.requestJson(
    'POST',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/studio-status`,
    UpdateStudioStatusResponseSchema,
    input,
  )
}

export async function unlockUpload(
  transport: BridgeClientTransport,
  projectId: string,
  reason?: string,
): Promise<UnlockUploadResponse> {
  return transport.requestJson(
    'POST',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/unlock-upload`,
    UnlockUploadResponseSchema,
    reason !== undefined ? { reason } : {},
  )
}

export async function reportUsage(
  transport: BridgeClientTransport,
  projectId: string,
  input: ReportProjectUsageRequest,
): Promise<ReportProjectUsageResponse> {
  return transport.requestJson(
    'POST',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/usage`,
    ReportProjectUsageResponseSchema,
    input,
  )
}

export async function canvasFocus(
  transport: BridgeClientTransport,
  projectId: string,
  input: Omit<ContainerCanvasFocusInput, 'projectId'> & { projectId?: string },
): Promise<BridgeCanvasFocusResponse> {
  return transport.requestJson(
    'POST',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/canvas-focus`,
    BridgeCanvasFocusResponseSchema,
    { ...input, projectId },
  )
}

export async function reportFeedback(
  transport: BridgeClientTransport,
  input: ContainerReportFeedbackInput,
): Promise<BridgeReportFeedbackResponse> {
  const endpoint = input.projectId
    ? `/api/bridge/v1/projects/${encodeURIComponent(input.projectId)}/feedback`
    : '/api/bridge/v1/feedback'
  return transport.requestJson('POST', endpoint, BridgeReportFeedbackResponseSchema, input)
}

export async function createOfficeVerifyJob(
  transport: BridgeClientTransport,
  projectId: string,
  input: CreateOfficeVerifyJobRequest,
): Promise<CreateOfficeVerifyJobResponse> {
  return transport.requestJson(
    'POST',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/office-verify`,
    CreateOfficeVerifyJobResponseSchema,
    input,
  )
}

export async function getOfficeVerifyJob(
  transport: BridgeClientTransport,
  projectId: string,
  jobId: string,
): Promise<GetOfficeVerifyJobResponse> {
  return transport.requestJson(
    'GET',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/office-verify/${encodeURIComponent(jobId)}`,
    GetOfficeVerifyJobResponseSchema,
  )
}

export async function listOfficeVerifyJobs(
  transport: BridgeClientTransport,
  projectId: string,
  query: { limit?: number; status?: OfficeVerifyJobStatus } = {},
): Promise<ListOfficeVerifyJobsResponse> {
  const params = new URLSearchParams()
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  if (query.status) params.set('status', query.status)
  const qs = params.toString()
  return transport.requestJson(
    'GET',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/office-verify${qs ? `?${qs}` : ''}`,
    ListOfficeVerifyJobsResponseSchema,
  )
}
