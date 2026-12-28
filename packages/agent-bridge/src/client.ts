// Typed HTTPS + SSE client for the Agent Bridge Protocol (ABP v1).
// Uses Node 24 native fetch + crypto — zero external HTTP/SSE dependencies.
import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  ABP_PROTOCOL_VERSION,
  AckMeshDeliveryResponseSchema,
  AcquireWorkerLeaseResponseSchema,
  ArchiveProjectArtifactResponseSchema,
  BridgeAgentProfileResponseSchema,
  BridgeCatalogResponseSchema,
  BridgeErrorResponseSchema,
  BridgeExecutorHeartbeatResponseSchema,
  BridgeProjectSpacesResponseSchema,
  BridgeSpaceOrganizeResponseSchema,
  BridgeSpacePatchTextResponseSchema,
  BridgeSpaceReadTextResponseSchema,
  BridgeSpaceWriteTextResponseSchema,
  ClaimProjectResponseSchema,
  CreateOfficeVerifyJobResponseSchema,
  ExternalChannelReplyResponseSchema,
  GetEventsResponseSchema,
  GetOfficeVerifyJobResponseSchema,
  HandoffContextResponseSchema,
  HeartbeatResponseSchema,
  ListAnnotationsResponseSchema,
  ListMeshDeliveriesResponseSchema,
  ListMeshPeersResponseSchema,
  ListOfficeVerifyJobsResponseSchema,
  ListPlatformSignalsResponseSchema as ProtocolListPlatformSignalsResponseSchema,
  ListProjectArtifactsResponseSchema,
  ListProjectsResponseSchema,
  MeshSendResponseSchema,
  PlatformSignalSchema as ProtocolPlatformSignalSchema,
  PostEventResponseSchema,
  ProjectEventSchema,
  PromoteProjectFileResponseSchema,
  ProposeVaultResponseSchema,
  PublishDeliverablesResponseSchema,
  ReleaseProjectResponseSchema,
  ReleaseWorkerLeaseResponseSchema,
  ReportProjectUsageResponseSchema,
  ResolveAnnotationsResponseSchema,
  SandboxManifestResponseSchema,
  StudioStatusSummarySchema,
  TrafficSummaryResponseSchema,
  UnlockUploadResponseSchema,
  UpdateAnnotationResponseSchema,
  UpdateHandoffSummaryResponseSchema,
  UpdateStudioStatusResponseSchema,
  UploadSandboxFileResponseSchema,
  UpsertProjectArtifactResponseSchema,
  WatchWorkerHeartbeatResponseSchema,
  type AckMeshDeliveryRequest,
  type AckMeshDeliveryResponse,
  type AcquireWorkerLeaseRequest,
  type AcquireWorkerLeaseResponse,
  type ArchiveProjectArtifactInput,
  type ArchiveProjectArtifactResponse,
  type BridgeAgentProfileResponse,
  type BridgeCatalogResponse,
  type BridgeExecutorHeartbeatRequest,
  type BridgeExecutorHeartbeatResponse,
  type BridgeExecutorStatus,
  type BridgePromoteSpaceFileRequest,
  type BridgeProjectSpacesResponse,
  type BridgeSpaceOrganizeRequest,
  type BridgeSpaceOrganizeResponse,
  type BridgeSpacePatchTextRequest,
  type BridgeSpacePatchTextResponse,
  type BridgeSpaceReadTextResponse,
  type BridgeSpaceWriteTextRequest,
  type BridgeSpaceWriteTextResponse,
  type ClaimProjectResponse,
  type CreateOfficeVerifyJobRequest,
  type CreateOfficeVerifyJobResponse,
  type ExternalChannelReplyRequest,
  type ExternalChannelReplyResponse,
  type GetEventsResponse,
  type GetOfficeVerifyJobResponse,
  type HandoffContextResponse,
  type HeartbeatResponse,
  type ListAnnotationsQuery,
  type ListAnnotationsResponse,
  type ListMeshDeliveriesResponse,
  type ListMeshPeersResponse,
  type ListOfficeVerifyJobsResponse,
  type OfficeVerifyJobStatus,
  type ListPlatformSignalsResponse as ProtocolListPlatformSignalsResponse,
  type ListProjectArtifactsQuery,
  type ListProjectArtifactsResponse,
  type ListProjectsQuery,
  type ListProjectsResponse,
  type MeshSendRequest,
  type MeshSendResponse,
  type PlatformSignal as ProtocolPlatformSignal,
  type PostAgentEventInput,
  type PostEventResponse,
  type ProjectEvent,
  type PromoteProjectFileResponse,
  type ProposeVaultRequest,
  type ProposeVaultResponse,
  type PublishDeliverablesRequest,
  type PublishDeliverablesResponse,
  type ReleaseProjectResponse,
  type ReleaseWorkerLeaseRequest,
  type ReleaseWorkerLeaseResponse,
  type ReportProjectUsageRequest,
  type ReportProjectUsageResponse,
  type ResolveAnnotationsRequest,
  type ResolveAnnotationsResponse,
  type SandboxArea,
  type SandboxManifestResponse,
  type StudioStatusSummary,
  type TrafficSummaryResponse,
  type UnlockUploadResponse,
  type UpdateAnnotationRequest,
  type UpdateAnnotationResponse,
  type UpdateHandoffSummaryRequest,
  type UpdateHandoffSummaryResponse,
  type UpdateStudioStatusRequest,
  type UpdateStudioStatusResponse,
  type UploadSandboxFileResponse,
  type UpsertProjectArtifactInput,
  type UpsertProjectArtifactResponse,
  type WatchWorkerHeartbeatRequest,
  type WatchWorkerHeartbeatResponse,
} from '@agentrouter-top/container-protocol'

import {
  BridgeCanvasFocusResponseSchema,
  BridgeReportFeedbackResponseSchema,
  CanvasFocusPayloadSchema,
  type BridgeCanvasFocusResponse,
  type BridgeReportFeedbackResponse,
  type CanvasFocusPayload,
  type ContainerCanvasFocusInput,
  type ContainerReportFeedbackInput,
} from './tools-canvas-feedback.ts'
import {
  AckPlatformSignalResponseSchema,
  EmitPlatformSignalResponseSchema,
  ListPlatformSignalsResponseSchema,
  PlatformSignalSchema,
  ProjectPlatformThreadDetailResponseSchema,
  ProjectPlatformThreadsListResponseSchema,
  ReplyPlatformSignalResponseSchema,
  ReplyProjectPlatformThreadResponseSchema,
  type AckPlatformSignalRequest,
  type AckPlatformSignalResponse,
  type EmitPlatformSignalRequest,
  type EmitPlatformSignalResponse,
  type ListPlatformSignalsResponse,
  type PlatformDeliveryPolicy,
  type PlatformMessageAudience,
  type PlatformSignal,
  type ProjectPlatformThreadDetailResponse,
  type ProjectPlatformThreadsListResponse,
  type ReplyPlatformSignalRequest,
  type ReplyPlatformSignalResponse,
  type ReplyProjectPlatformThreadRequest,
  type ReplyProjectPlatformThreadResponse,
} from './tools-signals.ts'

export class BridgeHttpError extends Error {
  readonly status: number
  readonly code: string
  readonly details?: Record<string, unknown>

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(`ABP HTTP ${status} [${code}]: ${message}`)
    this.name = 'BridgeHttpError'
    this.status = status
    this.code = code
    this.details = details
  }
}

export interface ExecutorLoadSnapshot {
  executorId?: string
  workerId?: string
  activeRuns: number
  maxConcurrent: number
  status?: BridgeExecutorStatus | 'cooldown'
  quotaHeadroomPct?: number
  draining?: boolean
  cooldownUntil?: string | null
}

export interface AgentBridgeClientOptions {
  baseUrl: string
  token: string
  agentId: string
  executorId?: string
  workerId?: string
  getExecutorLoad?: () => ExecutorLoadSnapshot
  onStaleLeaseEpoch?: (projectId: string, err: BridgeHttpError) => void
  fetchImpl?: typeof fetch
  requestTimeoutMs?: number
}

export interface UploadFileInput {
  area: SandboxArea
  path: string
  filename: string
  mimeType?: string
  version?: string
  data: Uint8Array
}

export interface WaitForEventOptions {
  afterSeq: number
  timeoutMs?: number
  pollIntervalMs?: number
  useSse?: boolean
  signal?: AbortSignal
  predicate?: (event: ProjectEvent) => boolean
}

export interface WaitForEventResult {
  matched: ProjectEvent | null
  events: ProjectEvent[]
  lastSeq: number
  timedOut: boolean
}

export interface BridgeClientTrafficStats {
  bytesIn: number
  bytesOut: number
  byProject: Record<string, { bytesIn: number; bytesOut: number }>
}

const REPLY_WITH_ATTACHMENTS_MIN_TIMEOUT_MS = 90_000

export class AgentBridgeClient {
  readonly baseUrl: string
  readonly token: string
  readonly agentId: string
  private executorId?: string
  private getExecutorLoad?: () => ExecutorLoadSnapshot
  private onStaleLeaseEpoch?: (projectId: string, err: BridgeHttpError) => void
  private readonly projectLeaseEpochs = new Map<string, number>()
  private readonly fetchImpl: typeof fetch
  private readonly requestTimeoutMs: number
  private trafficBytesIn = 0
  private trafficBytesOut = 0
  private readonly trafficByProject = new Map<string, { bytesIn: number; bytesOut: number }>()

  constructor(options: AgentBridgeClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.token = options.token
    this.agentId = options.agentId
    this.executorId = options.workerId?.trim() || options.executorId?.trim() || undefined
    this.getExecutorLoad = options.getExecutorLoad
    this.onStaleLeaseEpoch = options.onStaleLeaseEpoch
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000
  }

  setExecutorLoadProvider(provider: (() => ExecutorLoadSnapshot) | undefined, executorId?: string): void {
    this.getExecutorLoad = provider
    if (executorId !== undefined) {
      this.executorId = executorId.trim() || undefined
    }
  }

  setOnStaleLeaseEpoch(handler: ((projectId: string, err: BridgeHttpError) => void) | undefined): void {
    this.onStaleLeaseEpoch = handler
  }

  setProjectLeaseEpoch(projectId: string, leaseEpoch: number | null | undefined): void {
    if (leaseEpoch === null || leaseEpoch === undefined || !Number.isInteger(leaseEpoch) || leaseEpoch < 0) {
      this.projectLeaseEpochs.delete(projectId)
      return
    }
    this.projectLeaseEpochs.set(projectId, leaseEpoch)
  }

  getProjectLeaseEpoch(projectId: string): number | undefined {
    return this.projectLeaseEpochs.get(projectId)
  }

  clearProjectLeaseEpoch(projectId: string): void {
    this.projectLeaseEpochs.delete(projectId)
  }

  getExecutorId(): string {
    const snap = this.getExecutorLoad?.()
    return snap?.workerId?.trim() || snap?.executorId?.trim() || this.executorId || this.agentId
  }

  getWorkerId(): string {
    return this.getExecutorId()
  }

  getTrafficStats(): BridgeClientTrafficStats {
    const byProject: Record<string, { bytesIn: number; bytesOut: number }> = {}
    for (const [pid, stats] of this.trafficByProject.entries()) {
      byProject[pid] = { bytesIn: stats.bytesIn, bytesOut: stats.bytesOut }
    }
    return {
      bytesIn: this.trafficBytesIn,
      bytesOut: this.trafficBytesOut,
      byProject,
    }
  }

  private extractProjectId(endpointPath: string): string | null {
    const match = endpointPath.match(/^\/api\/bridge\/v1\/projects\/([^/?#]+)/)
    if (!match?.[1]) return null
    try {
      return decodeURIComponent(match[1])
    } catch {
      return match[1]
    }
  }

  private recordTraffic(projectId: string | null, deltaIn: number, deltaOut: number): void {
    const inBytes = Math.max(0, Math.floor(deltaIn))
    const outBytes = Math.max(0, Math.floor(deltaOut))
    this.trafficBytesIn += inBytes
    this.trafficBytesOut += outBytes
    if (projectId) {
      let entry = this.trafficByProject.get(projectId)
      if (!entry) {
        entry = { bytesIn: 0, bytesOut: 0 }
        this.trafficByProject.set(projectId, entry)
      }
      entry.bytesIn += inBytes
      entry.bytesOut += outBytes
    }
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const load = this.getExecutorLoad?.()
    const execId = load?.workerId?.trim() || load?.executorId?.trim() || this.executorId
    return {
      Authorization: `Bearer ${this.token}`,
      'X-Agent-Id': this.agentId,
      'X-ABP-Version': ABP_PROTOCOL_VERSION,
      ...(execId
        ? {
            'X-Worker-Id': execId,
            'X-Executor-Id': execId,
            'X-Executor-Pid': String(process.pid),
          }
        : {}),
      ...(load
        ? {
            'X-Executor-Active-Runs': String(Math.max(0, Math.trunc(load.activeRuns))),
            'X-Executor-Max-Concurrent': String(Math.max(1, Math.trunc(load.maxConcurrent))),
          }
        : {}),
      ...extra,
    }
  }

  private resolveProjectMutationLeaseHeaders(
    method: string,
    endpointPath: string,
    projectId: string | null,
    extraHeaders?: Record<string, string>,
  ): Record<string, string> {
    if (!projectId) return {}
    if (method === 'GET' || method === 'HEAD') return {}
    if (endpointPath.endsWith('/claim')) return {}
    if (
      extraHeaders &&
      Object.keys(extraHeaders).some((k) => k.toLowerCase() === 'x-lease-epoch')
    ) {
      return {}
    }
    const epoch = this.projectLeaseEpochs.get(projectId)
    if (epoch === undefined) return {}
    return { 'X-Lease-Epoch': String(epoch) }
  }

  private async requestJson<T>(
    method: string,
    endpointPath: string,
    schema: { parse: (input: unknown) => T },
    body?: unknown,
    signal?: AbortSignal,
    extraHeaders?: Record<string, string>,
    timeoutMsOverride?: number,
  ): Promise<T> {
    const url = `${this.baseUrl}${endpointPath}`
    const controller = new AbortController()
    const effectiveTimeoutMs =
      timeoutMsOverride !== undefined && Number.isFinite(timeoutMsOverride) && timeoutMsOverride > 0
        ? Math.floor(timeoutMsOverride)
        : this.requestTimeoutMs
    const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs)
    const combinedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    const projectId = this.extractProjectId(endpointPath)
    const bodyText = body !== undefined ? JSON.stringify(body) : undefined
    const reqBytes = bodyText !== undefined ? Buffer.byteLength(bodyText, 'utf8') : 0

    try {
      const leaseHeaders = this.resolveProjectMutationLeaseHeaders(
        method,
        endpointPath,
        projectId,
        extraHeaders,
      )
      const response = await this.fetchImpl(url, {
        method,
        headers: this.headers({
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...leaseHeaders,
          ...(extraHeaders ?? {}),
        }),
        body: bodyText,
        signal: combinedSignal,
      })

      if (!response.ok) {
        this.recordTraffic(projectId, 0, reqBytes)
        await this.throwHttpError(response, projectId)
      }
      let json: unknown
      let respBytes = 0
      if (typeof response.text === 'function') {
        const rawText = await response.text()
        respBytes = Buffer.byteLength(rawText, 'utf8')
        json = JSON.parse(rawText)
      } else {
        json = await response.json()
        respBytes = Buffer.byteLength(JSON.stringify(json), 'utf8')
      }
      this.recordTraffic(projectId, respBytes, reqBytes)
      return schema.parse(json)
    } finally {
      clearTimeout(timer)
    }
  }

  private async throwHttpError(response: Response, projectId?: string | null): Promise<never> {
    let rawText = ''
    try {
      rawText = await response.text()
      const parsed = BridgeErrorResponseSchema.safeParse(JSON.parse(rawText))
      if (parsed.success) {
        const err = new BridgeHttpError(
          response.status,
          parsed.data.error.code,
          parsed.data.error.message,
          parsed.data.error.details,
        )
        if (projectId && err.status === 409 && err.code === 'stale_lease_epoch') {
          this.projectLeaseEpochs.delete(projectId)
          try {
            this.onStaleLeaseEpoch?.(projectId, err)
          } catch {
            // Never mask the original 409 error
          }
        }
        throw err
      }
    } catch (err) {
      if (err instanceof BridgeHttpError) throw err
    }
    throw new BridgeHttpError(
      response.status,
      'http_error',
      rawText || response.statusText || 'Request failed',
    )
  }

  async getCatalog(): Promise<BridgeCatalogResponse> {
    return this.requestJson('GET', '/api/bridge/v1/catalog', BridgeCatalogResponseSchema)
  }

  async getAgentProfile(): Promise<BridgeAgentProfileResponse | null> {
    try {
      return await this.requestJson(
        'GET',
        '/api/bridge/v1/agent-profile',
        BridgeAgentProfileResponseSchema,
      )
    } catch (err) {
      if (err instanceof BridgeHttpError && err.status === 404) {
        return null
      }
      throw err
    }
  }

  async listAnnotations(
    projectId: string,
    query: Partial<ListAnnotationsQuery> = {},
  ): Promise<ListAnnotationsResponse> {
    const params = new URLSearchParams()
    if (query.targetId) params.set('targetId', query.targetId)
    if (query.status) params.set('status', query.status)
    if (query.batchId) params.set('batchId', query.batchId)
    const qs = params.toString()
    return this.requestJson(
      'GET',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/annotations${qs ? `?${qs}` : ''}`,
      ListAnnotationsResponseSchema,
    )
  }

  async updateAnnotation(
    projectId: string,
    annotationId: string,
    input: UpdateAnnotationRequest,
  ): Promise<UpdateAnnotationResponse> {
    return this.requestJson(
      'PATCH',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/annotations/${encodeURIComponent(annotationId)}`,
      UpdateAnnotationResponseSchema,
      input,
    )
  }

  async resolveAnnotations(
    projectId: string,
    input: ResolveAnnotationsRequest,
  ): Promise<ResolveAnnotationsResponse> {
    return this.requestJson(
      'POST',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/annotations/resolve`,
      ResolveAnnotationsResponseSchema,
      input,
    )
  }

  async listProjects(query: Partial<ListProjectsQuery> = {}): Promise<ListProjectsResponse> {
    const params = new URLSearchParams()
    if (query.status && query.status.length > 0) {
      params.set('status', query.status.join(','))
    }
    if (query.limit !== undefined) {
      params.set('limit', String(query.limit))
    }
    const qs = params.toString()
    return this.requestJson(
      'GET',
      `/api/bridge/v1/projects${qs ? `?${qs}` : ''}`,
      ListProjectsResponseSchema,
    )
  }

  async claimProject(
    projectId: string,
    leaseTtlSeconds = 300,
    extra?: {
      executorId?: string
      workerId?: string
      activeRuns?: number
      maxConcurrent?: number
      quotaHeadroomPct?: number
      draining?: boolean
      cooldownUntil?: string | null
    },
  ): Promise<ClaimProjectResponse> {
    const load = this.getExecutorLoad?.()
    const workerId =
      extra?.workerId?.trim() ||
      extra?.executorId?.trim() ||
      load?.workerId?.trim() ||
      load?.executorId?.trim() ||
      this.executorId
    const activeRuns = extra?.activeRuns ?? load?.activeRuns
    const maxConcurrent = extra?.maxConcurrent ?? load?.maxConcurrent
    const quotaHeadroomPct = extra?.quotaHeadroomPct ?? load?.quotaHeadroomPct
    const draining = extra?.draining ?? load?.draining
    const cooldownUntil = extra?.cooldownUntil !== undefined ? extra.cooldownUntil : load?.cooldownUntil
    const res = await this.requestJson(
      'POST',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/claim`,
      ClaimProjectResponseSchema,
      {
        agentId: this.agentId,
        leaseTtlSeconds,
        ...(workerId ? { executorId: workerId, workerId } : {}),
        ...(activeRuns !== undefined ? { activeRuns } : {}),
        ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
        ...(quotaHeadroomPct !== undefined ? { quotaHeadroomPct } : {}),
        ...(draining !== undefined ? { draining } : {}),
        ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
      },
    )
    if (res.leaseEpoch !== undefined) {
      this.setProjectLeaseEpoch(projectId, res.leaseEpoch)
    }
    return res
  }

  async heartbeat(
    projectId: string,
    leaseTtlSeconds = 300,
    extra?: {
      executorId?: string
      workerId?: string
      leaseEpoch?: number
      activeRuns?: number
      maxConcurrent?: number
      quotaHeadroomPct?: number
      draining?: boolean
      cooldownUntil?: string | null
    },
  ): Promise<HeartbeatResponse> {
    const load = this.getExecutorLoad?.()
    const workerId =
      extra?.workerId?.trim() ||
      extra?.executorId?.trim() ||
      load?.workerId?.trim() ||
      load?.executorId?.trim() ||
      this.executorId
    const activeRuns = extra?.activeRuns ?? load?.activeRuns
    const maxConcurrent = extra?.maxConcurrent ?? load?.maxConcurrent
    const quotaHeadroomPct = extra?.quotaHeadroomPct ?? load?.quotaHeadroomPct
    const draining = extra?.draining ?? load?.draining
    const cooldownUntil = extra?.cooldownUntil !== undefined ? extra.cooldownUntil : load?.cooldownUntil
    const leaseEpoch = extra?.leaseEpoch ?? this.projectLeaseEpochs.get(projectId)
    const res = await this.requestJson(
      'POST',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/heartbeat`,
      HeartbeatResponseSchema,
      {
        agentId: this.agentId,
        leaseTtlSeconds,
        ...(workerId ? { executorId: workerId, workerId } : {}),
        ...(leaseEpoch !== undefined ? { leaseEpoch } : {}),
        ...(activeRuns !== undefined ? { activeRuns } : {}),
        ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
        ...(quotaHeadroomPct !== undefined ? { quotaHeadroomPct } : {}),
        ...(draining !== undefined ? { draining } : {}),
        ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
      },
      undefined,
      leaseEpoch !== undefined ? { 'X-Lease-Epoch': String(leaseEpoch) } : undefined,
    )
    if (res.leaseEpoch !== undefined) {
      this.setProjectLeaseEpoch(projectId, res.leaseEpoch)
    }
    return res
  }

  async releaseProject(
    projectId: string,
    reason?: string,
    options?: {
      clearAffinity?: boolean
      silent?: boolean
      executorId?: string
      workerId?: string
      leaseEpoch?: number
      handoverTargetWorkerId?: string
    },
  ): Promise<ReleaseProjectResponse> {
    const load = this.getExecutorLoad?.()
    const workerId =
      options?.workerId?.trim() ||
      options?.executorId?.trim() ||
      load?.workerId?.trim() ||
      load?.executorId?.trim() ||
      this.executorId
    const leaseEpoch = options?.leaseEpoch ?? this.projectLeaseEpochs.get(projectId)
    const body: Record<string, unknown> = { agentId: this.agentId }
    if (workerId) {
      body.executorId = workerId
      body.workerId = workerId
    }
    if (leaseEpoch !== undefined) body.leaseEpoch = leaseEpoch
    if (options?.handoverTargetWorkerId) body.handoverTargetWorkerId = options.handoverTargetWorkerId
    if (reason !== undefined) body.reason = reason
    if (options?.clearAffinity !== undefined) body.clearAffinity = options.clearAffinity
    if (options?.silent !== undefined) body.silent = options.silent
    try {
      return await this.requestJson(
        'POST',
        `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/release`,
        ReleaseProjectResponseSchema,
        body,
        undefined,
        leaseEpoch !== undefined ? { 'X-Lease-Epoch': String(leaseEpoch) } : undefined,
      )
    } finally {
      this.projectLeaseEpochs.delete(projectId)
    }
  }

  async sendWorkerHeartbeat(
    input: WatchWorkerHeartbeatRequest,
  ): Promise<WatchWorkerHeartbeatResponse | null> {
    try {
      const payload: WatchWorkerHeartbeatRequest = {
        ...input,
        agentId: input.agentId ?? this.agentId,
        pid: input.pid ?? process.pid,
        bridgeVersion: input.bridgeVersion ?? '0.1.0',
      }
      return await this.requestJson(
        'POST',
        '/api/bridge/v1/workers/heartbeat',
        WatchWorkerHeartbeatResponseSchema,
        payload,
      )
    } catch (err) {
      if (err instanceof BridgeHttpError && err.status === 404) {
        // Backwards-compatible fallback for older servers without `/workers/heartbeat`
        await this.sendExecutorHeartbeat({
          executorId: input.workerId,
          activeRuns: input.activeRuns ?? input.activeProjects ?? 0,
          maxConcurrent: input.maxConcurrent ?? input.maxConcurrency ?? 3,
          status:
            input.status === 'offline'
              ? 'offline'
              : input.status === 'draining' || input.status === 'cooldown' || input.draining
                ? 'draining'
                : 'online',
          pid: input.pid ?? process.pid,
          runner: input.runner,
          bridgeVersion: input.bridgeVersion ?? '0.1.0',
        }).catch(() => null)
        return null
      }
      throw err
    }
  }

  async sendExecutorHeartbeat(
    input: BridgeExecutorHeartbeatRequest,
  ): Promise<BridgeExecutorHeartbeatResponse | null> {
    try {
      const payload: BridgeExecutorHeartbeatRequest = {
        ...input,
        pid: input.pid ?? process.pid,
        bridgeVersion: input.bridgeVersion ?? '0.1.0',
      }
      return await this.requestJson(
        'POST',
        '/api/bridge/v1/executors/heartbeat',
        BridgeExecutorHeartbeatResponseSchema,
        payload,
      )
    } catch (err) {
      if (err instanceof BridgeHttpError && err.status === 404) {
        return null
      }
      throw err
    }
  }

  async getHandoffContext(projectId: string): Promise<HandoffContextResponse | null> {
    try {
      return await this.requestJson(
        'GET',
        `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/handoff-context`,
        HandoffContextResponseSchema,
      )
    } catch (err) {
      if (err instanceof BridgeHttpError && err.status === 404) {
        return null
      }
      throw err
    }
  }

  async updateHandoffSummary(
    projectId: string,
    input: UpdateHandoffSummaryRequest,
  ): Promise<UpdateHandoffSummaryResponse | null> {
    try {
      return await this.requestJson(
        'POST',
        `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/handoff-summary`,
        UpdateHandoffSummaryResponseSchema,
        input,
      )
    } catch (err) {
      if (err instanceof BridgeHttpError && err.status === 404) {
        return null
      }
      throw err
    }
  }

  async getSandbox(projectId: string): Promise<SandboxManifestResponse> {
    return this.requestJson(
      'GET',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/sandbox`,
      SandboxManifestResponseSchema,
    )
  }

  async getProjectSpaces(projectId: string): Promise<BridgeProjectSpacesResponse> {
    return this.requestJson(
      'GET',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/spaces`,
      BridgeProjectSpacesResponseSchema,
    )
  }

  async downloadSpaceFile(
    fileId: string,
    expectedSha256?: string,
  ): Promise<{ bytes: Uint8Array; sha256: string; contentType: string }> {
    const url = `${this.baseUrl}/api/bridge/v1/spaces/files/${encodeURIComponent(fileId)}/content`
    const response = await this.fetchImpl(url, {
      method: 'GET',
      headers: this.headers(),
    })
    if (!response.ok) {
      await this.throwHttpError(response)
    }
    const bytes = new Uint8Array(await response.arrayBuffer())
    this.recordTraffic(null, bytes.byteLength, 0)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    if (expectedSha256 && sha256 !== expectedSha256) {
      throw new Error(
        `SHA-256 mismatch for space file ${fileId}: expected ${expectedSha256}, got ${sha256}`,
      )
    }
    return {
      bytes,
      sha256,
      contentType: response.headers.get('content-type') ?? 'application/octet-stream',
    }
  }

  async promoteSpaceFile(
    projectId: string,
    input: BridgePromoteSpaceFileRequest,
  ): Promise<PromoteProjectFileResponse> {
    return this.requestJson(
      'POST',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/spaces/promote`,
      PromoteProjectFileResponseSchema,
      input,
    )
  }

  async readSpaceFileText(
    projectId: string,
    fileId: string,
    options: { startLine?: number; endLine?: number } = {},
  ): Promise<BridgeSpaceReadTextResponse> {
    const params = new URLSearchParams()
    if (options.startLine !== undefined) params.set('startLine', String(options.startLine))
    if (options.endLine !== undefined) params.set('endLine', String(options.endLine))
    const qs = params.toString()
    return this.requestJson(
      'GET',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/space/files/${encodeURIComponent(fileId)}/text${qs ? `?${qs}` : ''}`,
      BridgeSpaceReadTextResponseSchema,
    )
  }

  async writeSpaceFileText(
    projectId: string,
    input: BridgeSpaceWriteTextRequest,
  ): Promise<BridgeSpaceWriteTextResponse> {
    const watchLane = process.env.AR_WATCH_LANE?.trim()
    return this.requestJson(
      'PUT',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/space/files`,
      BridgeSpaceWriteTextResponseSchema,
      input,
      undefined,
      watchLane ? { 'X-Agent-Lane': watchLane } : undefined,
    )
  }

  async acquireWorkerLease(
    projectId: string,
    input: AcquireWorkerLeaseRequest,
  ): Promise<AcquireWorkerLeaseResponse> {
    try {
      return await this.requestJson(
        'POST',
        `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/worker-leases/acquire`,
        AcquireWorkerLeaseResponseSchema,
        input,
      )
    } catch (err) {
      // Zero-downtime rolling-upgrade fallback ONLY on HTTP 404 from older servers
      if (err instanceof BridgeHttpError && err.status === 404) {
        return {
          admitted: true,
          lane: input.lane ?? 'worker',
          reservedCredits: 0,
          reservedTokens: 0,
          workerQuotaState: 'available',
          reason: 'legacy_server_fallback',
          legacyFallback: true,
        }
      }
      throw err
    }
  }

  async releaseWorkerLease(
    projectId: string,
    dispatchId: string,
    input?: ReleaseWorkerLeaseRequest,
  ): Promise<ReleaseWorkerLeaseResponse> {
    try {
      return await this.requestJson(
        'POST',
        `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/worker-leases/${encodeURIComponent(dispatchId)}/release`,
        ReleaseWorkerLeaseResponseSchema,
        input ?? {},
      )
    } catch (err) {
      if (err instanceof BridgeHttpError && err.status === 404) {
        return { released: false, projectId, dispatchId }
      }
      throw err
    }
  }

  async patchSpaceFileText(
    projectId: string,
    fileId: string,
    input: BridgeSpacePatchTextRequest,
  ): Promise<BridgeSpacePatchTextResponse> {
    const watchLane = process.env.AR_WATCH_LANE?.trim()
    return this.requestJson(
      'PATCH',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/space/files/${encodeURIComponent(fileId)}`,
      BridgeSpacePatchTextResponseSchema,
      input,
      undefined,
      watchLane ? { 'X-Agent-Lane': watchLane } : undefined,
    )
  }

  async organizeProjectFiles(
    projectId: string,
    input: BridgeSpaceOrganizeRequest,
  ): Promise<BridgeSpaceOrganizeResponse> {
    return this.requestJson(
      'POST',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/space/organize`,
      BridgeSpaceOrganizeResponseSchema,
      input,
    )
  }

  async downloadFile(
    projectId: string,
    fileId: string,
    expectedSha256?: string,
  ): Promise<{ bytes: Uint8Array; sha256: string; contentType: string }> {
    const url = `${this.baseUrl}/api/bridge/v1/projects/${encodeURIComponent(projectId)}/sandbox/files/${encodeURIComponent(fileId)}/content`
    const response = await this.fetchImpl(url, {
      method: 'GET',
      headers: this.headers(),
    })
    if (!response.ok) {
      await this.throwHttpError(response)
    }
    const bytes = new Uint8Array(await response.arrayBuffer())
    this.recordTraffic(projectId, bytes.byteLength, 0)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    if (expectedSha256 && sha256 !== expectedSha256) {
      throw new Error(
        `SHA-256 mismatch for file ${fileId}: expected ${expectedSha256}, got ${sha256}`,
      )
    }
    return {
      bytes,
      sha256,
      contentType: response.headers.get('content-type') ?? 'application/octet-stream',
    }
  }

  async downloadExternalRefFile(
    projectId: string,
    refId: string,
    fileId: string,
    expectedSha256?: string,
  ): Promise<{ bytes: Uint8Array; sha256: string; contentType: string; readOnly: true }> {
    const url = `${this.baseUrl}/api/bridge/v1/projects/${encodeURIComponent(projectId)}/external-refs/${encodeURIComponent(refId)}/files/${encodeURIComponent(fileId)}/content`
    const response = await this.fetchImpl(url, {
      method: 'GET',
      headers: this.headers(),
    })
    if (!response.ok) {
      await this.throwHttpError(response)
    }
    const bytes = new Uint8Array(await response.arrayBuffer())
    this.recordTraffic(projectId, bytes.byteLength, 0)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    if (expectedSha256 && sha256 !== expectedSha256.toLowerCase()) {
      throw new Error(
        `SHA-256 mismatch for external ref file ${refId}/${fileId}: expected ${expectedSha256}, got ${sha256}`,
      )
    }
    return {
      bytes,
      sha256,
      contentType: response.headers.get('content-type') ?? 'application/octet-stream',
      readOnly: true,
    }
  }

  async uploadFile(projectId: string, input: UploadFileInput): Promise<UploadSandboxFileResponse> {
    const sha256 = createHash('sha256').update(input.data).digest('hex')
    const url = `${this.baseUrl}/api/bridge/v1/projects/${encodeURIComponent(projectId)}/sandbox/files`
    const leaseEpoch = this.projectLeaseEpochs.get(projectId)
    const headers: Record<string, string> = this.headers({
      'Content-Type': 'application/octet-stream',
      'X-Sandbox-Area': input.area,
      'X-Sandbox-Path': encodeURIComponent(input.path),
      'X-Sandbox-Filename': encodeURIComponent(input.filename),
      'X-Sandbox-Mime-Type': input.mimeType ?? 'application/octet-stream',
      'X-Sandbox-Sha256': sha256,
      ...(leaseEpoch !== undefined ? { 'X-Lease-Epoch': String(leaseEpoch) } : {}),
    })
    if (input.version) {
      headers['X-Sandbox-Version'] = encodeURIComponent(input.version)
    }

    const bodyBytes = Buffer.from(input.data)
    const response = await this.fetchImpl(url, {
      method: 'POST',
      headers,
      body: bodyBytes,
    })
    if (!response.ok) {
      this.recordTraffic(projectId, 0, bodyBytes.byteLength)
      await this.throwHttpError(response, projectId)
    }
    let json: unknown
    let respBytes = 0
    if (typeof response.text === 'function') {
      const rawText = await response.text()
      respBytes = Buffer.byteLength(rawText, 'utf8')
      json = JSON.parse(rawText)
    } else {
      json = await response.json()
      respBytes = Buffer.byteLength(JSON.stringify(json), 'utf8')
    }
    this.recordTraffic(projectId, respBytes, bodyBytes.byteLength)
    return UploadSandboxFileResponseSchema.parse(json)
  }

  async getTrafficSummary(
    options: { projectId?: string; days?: number } = {},
  ): Promise<TrafficSummaryResponse> {
    const params = new URLSearchParams()
    if (options.projectId) params.set('projectId', options.projectId)
    if (options.days !== undefined) params.set('days', String(options.days))
    const qs = params.toString()
    return this.requestJson(
      'GET',
      `/api/bridge/v1/telemetry/traffic${qs ? `?${qs}` : ''}`,
      TrafficSummaryResponseSchema,
    )
  }

  async getEvents(
    projectId: string,
    options: { afterSeq?: number; limit?: number } = {},
  ): Promise<GetEventsResponse> {
    const params = new URLSearchParams()
    params.set('afterSeq', String(options.afterSeq ?? 0))
    if (options.limit !== undefined) {
      params.set('limit', String(options.limit))
    }
    return this.requestJson(
      'GET',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/events?${params.toString()}`,
      GetEventsResponseSchema,
    )
  }

  async postEvent(projectId: string, input: PostAgentEventInput): Promise<PostEventResponse> {
    return this.requestJson(
      'POST',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/events`,
      PostEventResponseSchema,
      input,
    )
  }

  async publishDeliverables(
    projectId: string,
    input: PublishDeliverablesRequest,
  ): Promise<PublishDeliverablesResponse> {
    return this.requestJson(
      'POST',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/deliverables`,
      PublishDeliverablesResponseSchema,
      input,
    )
  }

  async upsertArtifact(
    projectId: string,
    input: UpsertProjectArtifactInput,
  ): Promise<UpsertProjectArtifactResponse> {
    return this.requestJson(
      'POST',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/artifacts/upsert`,
      UpsertProjectArtifactResponseSchema,
      input,
    )
  }

  async listArtifacts(
    projectId: string,
    query: Partial<ListProjectArtifactsQuery> = {},
  ): Promise<ListProjectArtifactsResponse> {
    const params = new URLSearchParams()
    if (query.kind) params.set('kind', query.kind)
    if (query.status) params.set('status', query.status)
    if (query.includeStale !== undefined) params.set('includeStale', String(query.includeStale))
    const qs = params.toString()
    return this.requestJson(
      'GET',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/artifacts${qs ? `?${qs}` : ''}`,
      ListProjectArtifactsResponseSchema,
    )
  }

  async archiveArtifact(
    projectId: string,
    artifactId: string,
    input: ArchiveProjectArtifactInput = { status: 'archived' },
  ): Promise<ArchiveProjectArtifactResponse> {
    return this.requestJson(
      'POST',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/artifacts/${encodeURIComponent(artifactId)}/archive`,
      ArchiveProjectArtifactResponseSchema,
      input,
    )
  }

  async proposeVault(
    projectId: string,
    input: ProposeVaultRequest,
  ): Promise<ProposeVaultResponse> {
    return this.requestJson(
      'POST',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/vault-proposals`,
      ProposeVaultResponseSchema,
      input,
    )
  }

  async updateStudioStatus(
    projectId: string,
    input: UpdateStudioStatusRequest,
  ): Promise<UpdateStudioStatusResponse> {
    return this.requestJson(
      'POST',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/studio-status`,
      UpdateStudioStatusResponseSchema,
      input,
    )
  }

  async unlockUpload(projectId: string, reason?: string): Promise<UnlockUploadResponse> {
    return this.requestJson(
      'POST',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/unlock-upload`,
      UnlockUploadResponseSchema,
      reason !== undefined ? { reason } : {},
    )
  }

  async reportUsage(
    projectId: string,
    input: ReportProjectUsageRequest,
  ): Promise<ReportProjectUsageResponse> {
    return this.requestJson(
      'POST',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/usage`,
      ReportProjectUsageResponseSchema,
      input,
    )
  }

  async canvasFocus(
    projectId: string,
    input: Omit<ContainerCanvasFocusInput, 'projectId'> & { projectId?: string },
  ): Promise<BridgeCanvasFocusResponse> {
    return this.requestJson(
      'POST',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/canvas-focus`,
      BridgeCanvasFocusResponseSchema,
      { ...input, projectId },
    )
  }

  async reportFeedback(
    input: ContainerReportFeedbackInput,
  ): Promise<BridgeReportFeedbackResponse> {
    const endpoint = input.projectId
      ? `/api/bridge/v1/projects/${encodeURIComponent(input.projectId)}/feedback`
      : '/api/bridge/v1/feedback'
    return this.requestJson('POST', endpoint, BridgeReportFeedbackResponseSchema, input)
  }

  async listSignals(
    query: {
      afterSeq?: number
      topics?: string[]
      status?: string[]
      severity?: string[]
      projectId?: string
      limit?: number
    } = {},
  ): Promise<ProtocolListPlatformSignalsResponse> {
    const params = new URLSearchParams()
    if (query.afterSeq !== undefined) params.set('afterSeq', String(query.afterSeq))
    if (query.topics && query.topics.length > 0) params.set('topics', query.topics.join(','))
    if (query.status && query.status.length > 0) params.set('status', query.status.join(','))
    if (query.severity && query.severity.length > 0) params.set('severity', query.severity.join(','))
    if (query.projectId) params.set('projectId', query.projectId)
    if (query.limit !== undefined) params.set('limit', String(query.limit))
    const qs = params.toString()
    return this.requestJson(
      'GET',
      `/api/bridge/v1/signals${qs ? `?${qs}` : ''}`,
      ProtocolListPlatformSignalsResponseSchema,
    )
  }

  async sendMeshMessage(input: MeshSendRequest): Promise<MeshSendResponse> {
    return this.requestJson('POST', '/api/bridge/v1/mesh/send', MeshSendResponseSchema, input)
  }

  async listMeshPeers(projectId: string): Promise<ListMeshPeersResponse> {
    return this.requestJson(
      'GET',
      `/api/bridge/v1/mesh/peers?projectId=${encodeURIComponent(projectId)}`,
      ListMeshPeersResponseSchema,
    )
  }

  async listMeshDeliveries(
    query: {
      toUri?: string
      projectId?: string
      status?: string[]
      afterSeq?: number
      limit?: number
    } = {},
  ): Promise<ListMeshDeliveriesResponse> {
    const params = new URLSearchParams()
    if (query.toUri) params.set('toUri', query.toUri)
    if (query.projectId) params.set('projectId', query.projectId)
    if (query.status && query.status.length > 0) params.set('status', query.status.join(','))
    if (query.afterSeq !== undefined) params.set('afterSeq', String(query.afterSeq))
    if (query.limit !== undefined) params.set('limit', String(query.limit))
    const qs = params.toString()
    return this.requestJson(
      'GET',
      `/api/bridge/v1/mesh/deliveries${qs ? `?${qs}` : ''}`,
      ListMeshDeliveriesResponseSchema,
    )
  }

  async ackMeshDelivery(
    deliveryId: string,
    input: AckMeshDeliveryRequest = {},
  ): Promise<AckMeshDeliveryResponse> {
    return this.requestJson(
      'POST',
      `/api/bridge/v1/mesh/deliveries/${encodeURIComponent(deliveryId)}/ack`,
      AckMeshDeliveryResponseSchema,
      input,
    )
  }

  async replyExternalChannel(
    endpointId: string,
    input: ExternalChannelReplyRequest,
    options?: { timeoutMs?: number },
  ): Promise<ExternalChannelReplyResponse> {
    const hasAttachments =
      (Array.isArray(input.attachFileIds) && input.attachFileIds.length > 0) ||
      (Array.isArray(input.attachArtifactIds) && input.attachArtifactIds.length > 0)
    const timeoutMs =
      options?.timeoutMs ??
      (hasAttachments
        ? Math.max(this.requestTimeoutMs, REPLY_WITH_ATTACHMENTS_MIN_TIMEOUT_MS)
        : this.requestTimeoutMs)
    return this.requestJson(
      'POST',
      `/api/bridge/v1/external-endpoints/${encodeURIComponent(endpointId)}/reply`,
      ExternalChannelReplyResponseSchema,
      input,
      undefined,
      undefined,
      timeoutMs,
    )
  }

  async createOfficeVerifyJob(
    projectId: string,
    input: CreateOfficeVerifyJobRequest,
  ): Promise<CreateOfficeVerifyJobResponse> {
    return this.requestJson(
      'POST',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/office-verify`,
      CreateOfficeVerifyJobResponseSchema,
      input,
    )
  }

  async getOfficeVerifyJob(
    projectId: string,
    jobId: string,
  ): Promise<GetOfficeVerifyJobResponse> {
    return this.requestJson(
      'GET',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/office-verify/${encodeURIComponent(jobId)}`,
      GetOfficeVerifyJobResponseSchema,
    )
  }

  async listOfficeVerifyJobs(
    projectId: string,
    query: { limit?: number; status?: OfficeVerifyJobStatus } = {},
  ): Promise<ListOfficeVerifyJobsResponse> {
    const params = new URLSearchParams()
    if (query.limit !== undefined) params.set('limit', String(query.limit))
    if (query.status) params.set('status', query.status)
    const qs = params.toString()
    return this.requestJson(
      'GET',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/office-verify${qs ? `?${qs}` : ''}`,
      ListOfficeVerifyJobsResponseSchema,
    )
  }

  async emitSignal(input: EmitPlatformSignalRequest): Promise<EmitPlatformSignalResponse> {
    return this.requestJson(
      'POST',
      '/api/bridge/v1/signals',
      EmitPlatformSignalResponseSchema,
      input,
    )
  }

  async ackSignal(
    signalId: string,
    input: AckPlatformSignalRequest = {},
  ): Promise<AckPlatformSignalResponse> {
    return this.requestJson(
      'POST',
      `/api/bridge/v1/signals/${encodeURIComponent(signalId)}/ack`,
      AckPlatformSignalResponseSchema,
      input,
    )
  }

  async replySignal(
    signalId: string,
    input: ReplyPlatformSignalRequest,
  ): Promise<ReplyPlatformSignalResponse> {
    return this.requestJson(
      'POST',
      `/api/bridge/v1/signals/${encodeURIComponent(signalId)}/reply`,
      ReplyPlatformSignalResponseSchema,
      input,
    )
  }

  async listProjectPlatformThreads(
    projectId: string,
    query: {
      status?: string
      kind?: string
      limit?: number
      offset?: number
    } = {},
  ): Promise<ProjectPlatformThreadsListResponse> {
    const params = new URLSearchParams()
    if (query.status) params.set('status', query.status)
    if (query.kind) params.set('kind', query.kind)
    if (query.limit !== undefined) params.set('limit', String(query.limit))
    if (query.offset !== undefined) params.set('offset', String(query.offset))
    const qs = params.toString()
    return this.requestJson(
      'GET',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/threads${qs ? `?${qs}` : ''}`,
      ProjectPlatformThreadsListResponseSchema,
    )
  }

  async readProjectPlatformThread(
    projectId: string,
    threadId: string,
    query: { afterSeq?: number; limit?: number } = {},
  ): Promise<ProjectPlatformThreadDetailResponse> {
    const params = new URLSearchParams()
    if (query.afterSeq !== undefined) params.set('afterSeq', String(query.afterSeq))
    if (query.limit !== undefined) params.set('limit', String(query.limit))
    const qs = params.toString()
    return this.requestJson(
      'GET',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/threads/${encodeURIComponent(threadId)}${qs ? `?${qs}` : ''}`,
      ProjectPlatformThreadDetailResponseSchema,
    )
  }

  async replyProjectPlatformThread(
    projectId: string,
    threadId: string,
    input: ReplyProjectPlatformThreadRequest,
  ): Promise<ReplyProjectPlatformThreadResponse> {
    return this.requestJson(
      'POST',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/threads/${encodeURIComponent(threadId)}/reply`,
      ReplyProjectPlatformThreadResponseSchema,
      input,
    )
  }

  async streamSignals(options: {
    afterSeq?: number
    topics?: string[]
    status?: string[]
    severity?: string[]
    projectId?: string
    signal?: AbortSignal
    onSignal: (signal: ProtocolPlatformSignal) => void | Promise<void>
    onSignalUpdated?: (signal: ProtocolPlatformSignal) => void | Promise<void>
    onServerHello?: (info: Record<string, unknown>) => void | Promise<void>
    onServerRestarting?: (info: { reason: string; retryMs: number }) => void | Promise<void>
  }): Promise<void> {
    const afterSeq = Math.max(0, Math.floor(options.afterSeq ?? 0))
    const params = new URLSearchParams()
    params.set('afterSeq', String(afterSeq))
    params.set('cursor', String(afterSeq))
    if (options.topics && options.topics.length > 0) {
      params.set('topics', options.topics.join(','))
    }
    if (options.status && options.status.length > 0) {
      params.set('status', options.status.join(','))
    }
    if (options.severity && options.severity.length > 0) {
      params.set('severity', options.severity.join(','))
    }
    if (options.projectId) {
      params.set('projectId', options.projectId)
    }

    const url = `${this.baseUrl}/api/bridge/v1/signals/stream?${params.toString()}`
    const response = await this.fetchImpl(url, {
      method: 'GET',
      headers: this.headers({
        Accept: 'text/event-stream',
        'Last-Event-ID': String(afterSeq),
      }),
      signal: options.signal,
    })
    if (!response.ok) {
      await this.throwHttpError(response)
    }
    if (!response.body) {
      return
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let eventName = 'message'
    let dataLines: string[] = []

    const flushFrame = async () => {
      if (dataLines.length === 0) {
        eventName = 'message'
        return
      }
      const rawData = dataLines.join('\n')
      const currentEvent = eventName
      eventName = 'message'
      dataLines = []

      if (currentEvent === 'platform_signal' || currentEvent === 'message') {
        const parsed = ProtocolPlatformSignalSchema.parse(JSON.parse(rawData))
        await options.onSignal(parsed)
      } else if (currentEvent === 'platform_signal_updated' && options.onSignalUpdated) {
        const parsed = ProtocolPlatformSignalSchema.parse(JSON.parse(rawData))
        await options.onSignalUpdated(parsed)
      } else if (currentEvent === 'server_hello' && options.onServerHello) {
        const parsed = JSON.parse(rawData) as Record<string, unknown>
        await options.onServerHello(parsed)
      } else if (currentEvent === 'server_restarting' && options.onServerRestarting) {
        let reason = 'restarting'
        let retryMs = 300
        try {
          const parsed = JSON.parse(rawData) as { reason?: unknown; retryMs?: unknown }
          if (typeof parsed.reason === 'string' && parsed.reason.trim()) {
            reason = parsed.reason.trim()
          }
          if (typeof parsed.retryMs === 'number' && Number.isFinite(parsed.retryMs) && parsed.retryMs > 0) {
            retryMs = Math.floor(parsed.retryMs)
          }
        } catch {
          // Use safe defaults
        }
        await options.onServerRestarting({ reason, retryMs })
      }
    }

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
          this.recordTraffic(null, value.byteLength, 0)
        }
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split(/\r?\n/)
        buffer = lines.pop() ?? ''

        for (const line of lines) {
          if (line === '') {
            await flushFrame()
          } else if (line.startsWith(':')) {
            // SSE keepalive comment
          } else if (line.startsWith('event:')) {
            eventName = line.slice(6).trim()
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart())
          }
        }
      }
      await flushFrame()
    } finally {
      reader.releaseLock()
    }
  }

  async postThreadMessage(
    threadId: string,
    input: {
      body?: string
      richBlocks?: unknown[]
      authorRole?: 'operator' | 'platform_agent'
      authorName?: string
      audience?: PlatformMessageAudience
      notifyProjectAgent?: boolean
      deliveryPolicy?: Partial<PlatformDeliveryPolicy>
      threadStatus?: string
      requestIteration?: boolean
      emitSignal?: boolean
      idempotencyKey?: string
    },
  ): Promise<Record<string, unknown>> {
    return this.requestJson(
      'POST',
      `/api/container/v1/threads/${encodeURIComponent(threadId)}/messages`,
      z.record(z.string(), z.unknown()),
      input,
    )
  }

  /**
   * Consume real-time project events over SSE (`text/event-stream`) starting after `afterSeq`.
   * Resolves cleanly when `signal` aborts or the stream ends.
   */
  async streamEvents(
    projectId: string,
    options: {
      afterSeq?: number
      signal?: AbortSignal
      onEvent: (event: ProjectEvent) => void | Promise<void>
      onStudioStatus?: (payload: {
        projectId: string
        studioStatus: StudioStatusSummary
      }) => void | Promise<void>
      onCanvasFocus?: (focus: CanvasFocusPayload) => void | Promise<void>
    },
  ): Promise<void> {
    const afterSeq = options.afterSeq ?? 0
    const url = `${this.baseUrl}/api/bridge/v1/projects/${encodeURIComponent(projectId)}/events/stream?cursor=${afterSeq}&afterSeq=${afterSeq}`
    const response = await this.fetchImpl(url, {
      method: 'GET',
      headers: this.headers({ Accept: 'text/event-stream' }),
      signal: options.signal,
    })
    if (!response.ok) {
      await this.throwHttpError(response)
    }
    if (!response.body) {
      return
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let eventName = 'message'
    let dataLines: string[] = []

    const flushFrame = async () => {
      if (dataLines.length === 0) {
        eventName = 'message'
        return
      }
      const rawData = dataLines.join('\n')
      const currentEvent = eventName
      eventName = 'message'
      dataLines = []

      if (currentEvent === 'project_event' || currentEvent === 'message') {
        const parsed = ProjectEventSchema.parse(JSON.parse(rawData))
        await options.onEvent(parsed)
      } else if (currentEvent === 'studio_status' && options.onStudioStatus) {
        const rawObj = JSON.parse(rawData) as { projectId?: string; studioStatus?: unknown }
        if (rawObj && rawObj.studioStatus) {
          const studioStatus = StudioStatusSummarySchema.parse(rawObj.studioStatus)
          await options.onStudioStatus({
            projectId: rawObj.projectId ?? projectId,
            studioStatus,
          })
        }
      } else if (currentEvent === 'canvas_focus' && options.onCanvasFocus) {
        const parsed = CanvasFocusPayloadSchema.parse(JSON.parse(rawData))
        await options.onCanvasFocus(parsed)
      }
    }

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
          this.recordTraffic(projectId, value.byteLength, 0)
        }
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split(/\r?\n/)
        buffer = lines.pop() ?? ''

        for (const line of lines) {
          if (line === '') {
            await flushFrame()
          } else if (line.startsWith(':')) {
            // SSE heartbeat comment
          } else if (line.startsWith('event:')) {
            eventName = line.slice(6).trim()
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart())
          }
        }
      }
      await flushFrame()
    } finally {
      reader.releaseLock()
    }
  }

  /**
   * Wait for the next matching event after `afterSeq`.
   * 1. Immediately catches up via cursor polling (`getEvents`) so events sent during sleep/restart are never missed.
   * 2. Uses SSE for instant wakeup, transparently falling back to cursor polling if SSE disconnects or is unsupported.
   */
  async waitForEvent(projectId: string, options: WaitForEventOptions): Promise<WaitForEventResult> {
    const timeoutMs = options.timeoutMs ?? 60_000
    const pollIntervalMs = options.pollIntervalMs ?? 500
    const useSse = options.useSse ?? true
    const predicate = options.predicate ?? (() => true)

    let cursor = options.afterSeq
    const collected: ProjectEvent[] = []
    const deadline = Date.now() + timeoutMs

    // Step 1: deterministic cursor catch-up before opening stream.
    const initial = await this.getEvents(projectId, { afterSeq: cursor })
    for (const evt of initial.events) {
      if (evt.seq > cursor) {
        cursor = evt.seq
        collected.push(evt)
        if (predicate(evt)) {
          return { matched: evt, events: collected, lastSeq: cursor, timedOut: false }
        }
      }
    }

    // Step 2: SSE listen with graceful fallback to cursor polling until deadline.
    while (Date.now() < deadline) {
      if (options.signal?.aborted) {
        return { matched: null, events: collected, lastSeq: cursor, timedOut: false }
      }
      const remainingMs = Math.max(1, deadline - Date.now())

      if (useSse) {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), remainingMs)
        const combinedSignal = options.signal
          ? AbortSignal.any([options.signal, controller.signal])
          : controller.signal
        let matched: ProjectEvent | null = null

        try {
          await this.streamEvents(projectId, {
            afterSeq: cursor,
            signal: combinedSignal,
            onEvent: (evt) => {
              if (evt.seq > cursor) {
                cursor = evt.seq
                collected.push(evt)
                if (predicate(evt)) {
                  matched = evt
                  controller.abort()
                }
              }
            },
          })
        } catch {
          // Expected on AbortController cancellation or transient SSE drop; fall through to catch-up check.
        } finally {
          clearTimeout(timer)
        }

        if (matched) {
          return { matched, events: collected, lastSeq: cursor, timedOut: false }
        }
        if (Date.now() >= deadline || options.signal?.aborted) {
          break
        }
      }

      // Fallback poll / reconnect backoff
      await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())), options.signal)
      if (options.signal?.aborted) break

      const polled = await this.getEvents(projectId, { afterSeq: cursor })
      for (const evt of polled.events) {
        if (evt.seq > cursor) {
          cursor = evt.seq
          collected.push(evt)
          if (predicate(evt)) {
            return { matched: evt, events: collected, lastSeq: cursor, timedOut: false }
          }
        }
      }
    }

    return { matched: null, events: collected, lastSeq: cursor, timedOut: true }
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
