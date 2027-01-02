// Typed HTTPS + SSE client facade for the Agent Bridge Protocol (ABP v1).
// Delegates domain operations to cohesive submodules under `./client/*.ts`.
import type {
  AckMeshDeliveryRequest,
  AcquireWorkerLeaseRequest,
  ArchiveProjectArtifactInput,
  BridgeCreateSpaceRequest,
  BridgeExecutorHeartbeatRequest,
  BridgePromoteSpaceFileRequest,
  BridgeSpaceOrganizeRequest,
  BridgeSpacePatchTextRequest,
  BridgeSpaceWriteTextRequest,
  CreateOfficeVerifyJobRequest,
  EmitUiComponentRequest,
  ExternalChannelReplyRequest,
  ListAnnotationsQuery,
  ListProjectArtifactsQuery,
  ListProjectsQuery,
  MeshSendRequest,
  OfficeVerifyJobStatus,
  PostAgentEventInput,
  ProposeVaultRequest,
  PublishDeliverablesRequest,
  ReleaseWorkerLeaseRequest,
  ReportProjectUsageRequest,
  ResolveAnnotationsRequest,
  UpdateAnnotationRequest,
  UpdateHandoffSummaryRequest,
  UpdateStudioStatusRequest,
  UpsertProjectArtifactInput,
  WatchWorkerHeartbeatRequest,
} from '@agentrouter-top/container-protocol'
import type {
  ContainerCanvasFocusInput,
  ContainerReportFeedbackInput,
} from './tools-canvas-feedback.ts'
import type {
  AckPlatformSignalRequest,
  EmitPlatformSignalRequest,
  ReplyPlatformSignalRequest,
  ReplyProjectPlatformThreadRequest,
} from './tools-signals.ts'
import * as deliverablesOps from './client/deliverables-annotations.ts'
import * as eventsOps from './client/events-sse.ts'
import * as projectsOps from './client/projects-leases.ts'
import * as signalsOps from './client/signals-mesh.ts'
import * as spacesOps from './client/spaces-sandbox.ts'
import { BridgeClientTransport } from './client/transport.ts'
import {
  BridgeHttpError,
  type AgentBridgeClientOptions,
  type BridgeClientTrafficStats,
  type ClaimProjectExtra,
  type ExecutorLoadSnapshot,
  type HeartbeatExtra,
  type ListMeshDeliveriesQuery,
  type ListSignalsQuery,
  type PostThreadMessageInput,
  type ReleaseProjectOptions,
  type StreamEventsOptions,
  type StreamSignalsOptions,
  type UploadFileInput,
  type WaitForEventOptions,
  type WaitForEventResult,
} from './client/types.ts'

export {
  BridgeHttpError,
  type AgentBridgeClientOptions,
  type BridgeClientTrafficStats,
  type ExecutorLoadSnapshot,
  type UploadFileInput,
  type WaitForEventOptions,
  type WaitForEventResult,
}

export class AgentBridgeClient {
  readonly baseUrl: string
  readonly token: string
  readonly agentId: string
  // Preserved directly on the instance for standalone client-* helpers (client-assets/im/personas/pulse).
  private readonly fetchImpl: typeof fetch
  private readonly requestTimeoutMs: number
  private readonly transport: BridgeClientTransport

  constructor(options: AgentBridgeClientOptions) {
    this.transport = new BridgeClientTransport(options)
    this.baseUrl = this.transport.baseUrl
    this.token = this.transport.token
    this.agentId = this.transport.agentId
    this.fetchImpl = this.transport.fetchImpl
    this.requestTimeoutMs = this.transport.requestTimeoutMs
  }

  setExecutorLoadProvider(provider: (() => ExecutorLoadSnapshot) | undefined, executorId?: string): void {
    this.transport.setExecutorLoadProvider(provider, executorId)
  }
  setOnStaleLeaseEpoch(handler: ((projectId: string, err: BridgeHttpError) => void) | undefined): void {
    this.transport.setOnStaleLeaseEpoch(handler)
  }
  setProjectLeaseEpoch(projectId: string, leaseEpoch: number | null | undefined): void {
    this.transport.setProjectLeaseEpoch(projectId, leaseEpoch)
  }
  getProjectLeaseEpoch(projectId: string): number | undefined {
    return this.transport.getProjectLeaseEpoch(projectId)
  }
  clearProjectLeaseEpoch(projectId: string): void {
    this.transport.clearProjectLeaseEpoch(projectId)
  }
  getExecutorId(): string { return this.transport.getExecutorId() }
  getWorkerId(): string { return this.transport.getWorkerId() }
  getTrafficStats(): BridgeClientTrafficStats { return this.transport.getTrafficStats() }

  // --- Catalog, Profile, Projects, Heartbeats, Leases & Handoff ---
  getCatalog() { return projectsOps.getCatalog(this.transport) }
  getAgentProfile() { return projectsOps.getAgentProfile(this.transport) }
  listProjects(query?: Partial<ListProjectsQuery>) { return projectsOps.listProjects(this.transport, query) }
  getProject(projectId: string) { return projectsOps.getProject(this.transport, projectId) }
  claimProject(projectId: string, leaseTtlSeconds?: number, extra?: ClaimProjectExtra) {
    return projectsOps.claimProject(this.transport, projectId, leaseTtlSeconds, extra)
  }
  heartbeat(projectId: string, leaseTtlSeconds?: number, extra?: HeartbeatExtra) {
    return projectsOps.heartbeat(this.transport, projectId, leaseTtlSeconds, extra)
  }
  releaseProject(projectId: string, reason?: string, options?: ReleaseProjectOptions) {
    return projectsOps.releaseProject(this.transport, projectId, reason, options)
  }
  sendWorkerHeartbeat(input: WatchWorkerHeartbeatRequest) {
    return projectsOps.sendWorkerHeartbeat(this.transport, input, (payload) =>
      this.sendExecutorHeartbeat(payload),
    )
  }
  sendExecutorHeartbeat(input: BridgeExecutorHeartbeatRequest) {
    return projectsOps.sendExecutorHeartbeat(this.transport, input)
  }
  acquireWorkerLease(projectId: string, input: AcquireWorkerLeaseRequest) {
    return projectsOps.acquireWorkerLease(this.transport, projectId, input)
  }
  releaseWorkerLease(projectId: string, dispatchId: string, input?: ReleaseWorkerLeaseRequest) {
    return projectsOps.releaseWorkerLease(this.transport, projectId, dispatchId, input)
  }
  getHandoffContext(projectId: string) { return projectsOps.getHandoffContext(this.transport, projectId) }
  updateHandoffSummary(projectId: string, input: UpdateHandoffSummaryRequest) {
    return projectsOps.updateHandoffSummary(this.transport, projectId, input)
  }

  // --- Sandbox, Dual Spaces, Binary Transfer & Traffic Telemetry ---
  getSandbox(projectId: string) { return spacesOps.getSandbox(this.transport, projectId) }
  getProjectSpaces(projectId: string) { return spacesOps.getProjectSpaces(this.transport, projectId) }
  getSpacesIndex(projectId: string, options?: { limit?: number }) {
    return spacesOps.getSpacesIndex(this.transport, projectId, options)
  }
  downloadSpaceFile(fileId: string, expectedSha256?: string) {
    return spacesOps.downloadSpaceFile(this.transport, fileId, expectedSha256)
  }
  promoteSpaceFile(projectId: string, input: BridgePromoteSpaceFileRequest) {
    return spacesOps.promoteSpaceFile(this.transport, projectId, input)
  }
  readSpaceFileText(projectId: string, fileId: string, options?: { startLine?: number; endLine?: number }) {
    return spacesOps.readSpaceFileText(this.transport, projectId, fileId, options)
  }
  writeSpaceFileText(projectId: string, input: BridgeSpaceWriteTextRequest) {
    return spacesOps.writeSpaceFileText(this.transport, projectId, input)
  }
  patchSpaceFileText(projectId: string, fileId: string, input: BridgeSpacePatchTextRequest) {
    return spacesOps.patchSpaceFileText(this.transport, projectId, fileId, input)
  }
  organizeProjectFiles(projectId: string, input: BridgeSpaceOrganizeRequest) {
    return spacesOps.organizeProjectFiles(this.transport, projectId, input)
  }
  downloadFile(projectId: string, fileId: string, expectedSha256?: string) {
    return spacesOps.downloadFile(this.transport, projectId, fileId, expectedSha256)
  }
  downloadExternalRefFile(projectId: string, refId: string, fileId: string, expectedSha256?: string) {
    return spacesOps.downloadExternalRefFile(this.transport, projectId, refId, fileId, expectedSha256)
  }
  downloadMeshAttachmentFile(
    projectId: string,
    fileId: string,
    options?: { deliveryId?: string; expectedSha256?: string },
  ) {
    return spacesOps.downloadMeshAttachmentFile(this.transport, projectId, fileId, options)
  }
  uploadFile(projectId: string, input: UploadFileInput) {
    return spacesOps.uploadFile(this.transport, projectId, input)
  }
  getTrafficSummary(options?: { projectId?: string; days?: number }) {
    return spacesOps.getTrafficSummary(this.transport, options)
  }

  // --- Annotations, Deliverables, Artifacts, Vault, Studio Status, Feedback & Office Verify ---
  listAnnotations(projectId: string, query?: Partial<ListAnnotationsQuery>) {
    return deliverablesOps.listAnnotations(this.transport, projectId, query)
  }
  updateAnnotation(projectId: string, annotationId: string, input: UpdateAnnotationRequest) {
    return deliverablesOps.updateAnnotation(this.transport, projectId, annotationId, input)
  }
  resolveAnnotations(projectId: string, input: ResolveAnnotationsRequest) {
    return deliverablesOps.resolveAnnotations(this.transport, projectId, input)
  }
  publishDeliverables(projectId: string, input: PublishDeliverablesRequest) {
    return deliverablesOps.publishDeliverables(this.transport, projectId, input)
  }
  upsertArtifact(projectId: string, input: UpsertProjectArtifactInput) {
    return deliverablesOps.upsertArtifact(this.transport, projectId, input)
  }
  listArtifacts(projectId: string, query?: Partial<ListProjectArtifactsQuery>) {
    return deliverablesOps.listArtifacts(this.transport, projectId, query)
  }
  archiveArtifact(projectId: string, artifactId: string, input?: ArchiveProjectArtifactInput) {
    return deliverablesOps.archiveArtifact(this.transport, projectId, artifactId, input)
  }
  proposeVault(projectId: string, input: ProposeVaultRequest) {
    return deliverablesOps.proposeVault(this.transport, projectId, input)
  }
  updateStudioStatus(projectId: string, input: UpdateStudioStatusRequest) {
    return deliverablesOps.updateStudioStatus(this.transport, projectId, input)
  }
  unlockUpload(projectId: string, reason?: string) {
    return deliverablesOps.unlockUpload(this.transport, projectId, reason)
  }
  reportUsage(projectId: string, input: ReportProjectUsageRequest) {
    return deliverablesOps.reportUsage(this.transport, projectId, input)
  }
  canvasFocus(projectId: string, input: Omit<ContainerCanvasFocusInput, 'projectId'> & { projectId?: string }) {
    return deliverablesOps.canvasFocus(this.transport, projectId, input)
  }
  reportFeedback(input: ContainerReportFeedbackInput) {
    return deliverablesOps.reportFeedback(this.transport, input)
  }
  createOfficeVerifyJob(projectId: string, input: CreateOfficeVerifyJobRequest) {
    return deliverablesOps.createOfficeVerifyJob(this.transport, projectId, input)
  }
  getOfficeVerifyJob(projectId: string, jobId: string) {
    return deliverablesOps.getOfficeVerifyJob(this.transport, projectId, jobId)
  }
  listOfficeVerifyJobs(projectId: string, query?: { limit?: number; status?: OfficeVerifyJobStatus }) {
    return deliverablesOps.listOfficeVerifyJobs(this.transport, projectId, query)
  }

  // --- Platform Signals, Threads, Mesh & External Channels ---
  listSignals(query?: ListSignalsQuery) { return signalsOps.listSignals(this.transport, query) }
  sendMeshMessage(input: MeshSendRequest) { return signalsOps.sendMeshMessage(this.transport, input) }
  listMeshPeers(projectId: string) { return signalsOps.listMeshPeers(this.transport, projectId) }
  listMeshDeliveries(query?: ListMeshDeliveriesQuery) {
    return signalsOps.listMeshDeliveries(this.transport, query)
  }
  ackMeshDelivery(deliveryId: string, input?: AckMeshDeliveryRequest) {
    return signalsOps.ackMeshDelivery(this.transport, deliveryId, input)
  }
  replyExternalChannel(endpointId: string, input: ExternalChannelReplyRequest, options?: { timeoutMs?: number }) {
    return signalsOps.replyExternalChannel(this.transport, endpointId, input, options)
  }
  emitSignal(input: EmitPlatformSignalRequest) { return signalsOps.emitSignal(this.transport, input) }
  ackSignal(signalId: string, input?: AckPlatformSignalRequest) {
    return signalsOps.ackSignal(this.transport, signalId, input)
  }
  replySignal(signalId: string, input: ReplyPlatformSignalRequest) {
    return signalsOps.replySignal(this.transport, signalId, input)
  }
  listProjectPlatformThreads(
    projectId: string,
    query?: { status?: string; kind?: string; limit?: number; offset?: number },
  ) {
    return signalsOps.listProjectPlatformThreads(this.transport, projectId, query)
  }
  readProjectPlatformThread(projectId: string, threadId: string, query?: { afterSeq?: number; limit?: number }) {
    return signalsOps.readProjectPlatformThread(this.transport, projectId, threadId, query)
  }
  replyProjectPlatformThread(projectId: string, threadId: string, input: ReplyProjectPlatformThreadRequest) {
    return signalsOps.replyProjectPlatformThread(this.transport, projectId, threadId, input)
  }
  streamSignals(options: StreamSignalsOptions) { return signalsOps.streamSignals(this.transport, options) }
  postThreadMessage(threadId: string, input: PostThreadMessageInput) {
    return signalsOps.postThreadMessage(this.transport, threadId, input)
  }

  // --- Project Events & Real-Time SSE ---
  getEvents(projectId: string, options?: { afterSeq?: number; limit?: number }) {
    return eventsOps.getEvents(this.transport, projectId, options)
  }
  postEvent(projectId: string, input: PostAgentEventInput) {
    return eventsOps.postEvent(this.transport, projectId, input)
  }
  emitUiComponent(projectId: string, input: EmitUiComponentRequest) {
    return eventsOps.emitUiComponent(this.transport, projectId, input)
  }
  createSpaceFromProject(projectId: string, input: BridgeCreateSpaceRequest) {
    return eventsOps.createSpaceFromProject(this.transport, projectId, input)
  }
  streamEvents(projectId: string, options: StreamEventsOptions) {
    return eventsOps.streamEvents(this.transport, projectId, options)
  }
  waitForEvent(projectId: string, options: WaitForEventOptions): Promise<WaitForEventResult> {
    return eventsOps.waitForEvent(
      {
        getEvents: (pid, opts) => this.getEvents(pid, opts),
        streamEvents: (pid, opts) => this.streamEvents(pid, opts),
      },
      projectId,
      options,
    )
  }
}
