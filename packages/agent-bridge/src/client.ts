// Typed HTTPS + SSE client for the Agent Bridge Protocol (ABP v1).
// Uses Node 24 native fetch + crypto — zero external HTTP/SSE dependencies.
import { createHash } from 'node:crypto'
import {
  ABP_PROTOCOL_VERSION,
  BridgeAgentProfileResponseSchema,
  BridgeCatalogResponseSchema,
  BridgeErrorResponseSchema,
  BridgeProjectSpacesResponseSchema,
  BridgeSpacePatchTextResponseSchema,
  BridgeSpaceReadTextResponseSchema,
  BridgeSpaceWriteTextResponseSchema,
  ClaimProjectResponseSchema,
  GetEventsResponseSchema,
  HeartbeatResponseSchema,
  ListAnnotationsResponseSchema,
  ListProjectsResponseSchema,
  PostEventResponseSchema,
  ProjectEventSchema,
  PromoteProjectFileResponseSchema,
  ProposeVaultResponseSchema,
  PublishDeliverablesResponseSchema,
  ReleaseProjectResponseSchema,
  ReportProjectUsageResponseSchema,
  ResolveAnnotationsResponseSchema,
  SandboxManifestResponseSchema,
  StudioStatusSummarySchema,
  UnlockUploadResponseSchema,
  UpdateAnnotationResponseSchema,
  UpdateStudioStatusResponseSchema,
  UploadSandboxFileResponseSchema,
  type BridgeAgentProfileResponse,
  type BridgeCatalogResponse,
  type BridgePromoteSpaceFileRequest,
  type BridgeProjectSpacesResponse,
  type BridgeSpacePatchTextRequest,
  type BridgeSpacePatchTextResponse,
  type BridgeSpaceReadTextResponse,
  type BridgeSpaceWriteTextRequest,
  type BridgeSpaceWriteTextResponse,
  type ClaimProjectResponse,
  type GetEventsResponse,
  type HeartbeatResponse,
  type ListAnnotationsQuery,
  type ListAnnotationsResponse,
  type ListProjectsQuery,
  type ListProjectsResponse,
  type PostAgentEventInput,
  type PostEventResponse,
  type ProjectEvent,
  type PromoteProjectFileResponse,
  type ProposeVaultRequest,
  type ProposeVaultResponse,
  type PublishDeliverablesRequest,
  type PublishDeliverablesResponse,
  type ReleaseProjectResponse,
  type ReportProjectUsageRequest,
  type ReportProjectUsageResponse,
  type ResolveAnnotationsRequest,
  type ResolveAnnotationsResponse,
  type SandboxArea,
  type SandboxManifestResponse,
  type StudioStatusSummary,
  type UnlockUploadResponse,
  type UpdateAnnotationRequest,
  type UpdateAnnotationResponse,
  type UpdateStudioStatusRequest,
  type UpdateStudioStatusResponse,
  type UploadSandboxFileResponse,
} from '@agentrouter-top/container-protocol'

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

export interface AgentBridgeClientOptions {
  baseUrl: string
  token: string
  agentId: string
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

export class AgentBridgeClient {
  readonly baseUrl: string
  readonly token: string
  readonly agentId: string
  private readonly fetchImpl: typeof fetch
  private readonly requestTimeoutMs: number

  constructor(options: AgentBridgeClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.token = options.token
    this.agentId = options.agentId
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      'X-Agent-Id': this.agentId,
      'X-ABP-Version': ABP_PROTOCOL_VERSION,
      ...extra,
    }
  }

  private async requestJson<T>(
    method: string,
    endpointPath: string,
    schema: { parse: (input: unknown) => T },
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const url = `${this.baseUrl}${endpointPath}`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs)
    const combinedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal

    try {
      const response = await this.fetchImpl(url, {
        method,
        headers: this.headers(body !== undefined ? { 'Content-Type': 'application/json' } : undefined),
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: combinedSignal,
      })

      if (!response.ok) {
        await this.throwHttpError(response)
      }
      const json = await response.json()
      return schema.parse(json)
    } finally {
      clearTimeout(timer)
    }
  }

  private async throwHttpError(response: Response): Promise<never> {
    let rawText = ''
    try {
      rawText = await response.text()
      const parsed = BridgeErrorResponseSchema.safeParse(JSON.parse(rawText))
      if (parsed.success) {
        throw new BridgeHttpError(
          response.status,
          parsed.data.error.code,
          parsed.data.error.message,
          parsed.data.error.details,
        )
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

  async claimProject(projectId: string, leaseTtlSeconds = 300): Promise<ClaimProjectResponse> {
    return this.requestJson(
      'POST',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/claim`,
      ClaimProjectResponseSchema,
      { agentId: this.agentId, leaseTtlSeconds },
    )
  }

  async heartbeat(projectId: string, leaseTtlSeconds = 300): Promise<HeartbeatResponse> {
    return this.requestJson(
      'POST',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/heartbeat`,
      HeartbeatResponseSchema,
      { agentId: this.agentId, leaseTtlSeconds },
    )
  }

  async releaseProject(projectId: string, reason?: string): Promise<ReleaseProjectResponse> {
    return this.requestJson(
      'POST',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/release`,
      ReleaseProjectResponseSchema,
      reason !== undefined ? { agentId: this.agentId, reason } : { agentId: this.agentId },
    )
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
    return this.requestJson(
      'PUT',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/space/files`,
      BridgeSpaceWriteTextResponseSchema,
      input,
    )
  }

  async patchSpaceFileText(
    projectId: string,
    fileId: string,
    input: BridgeSpacePatchTextRequest,
  ): Promise<BridgeSpacePatchTextResponse> {
    return this.requestJson(
      'PATCH',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/space/files/${encodeURIComponent(fileId)}`,
      BridgeSpacePatchTextResponseSchema,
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

  async uploadFile(projectId: string, input: UploadFileInput): Promise<UploadSandboxFileResponse> {
    const sha256 = createHash('sha256').update(input.data).digest('hex')
    const url = `${this.baseUrl}/api/bridge/v1/projects/${encodeURIComponent(projectId)}/sandbox/files`
    const headers: Record<string, string> = this.headers({
      'Content-Type': 'application/octet-stream',
      'X-Sandbox-Area': input.area,
      'X-Sandbox-Path': encodeURIComponent(input.path),
      'X-Sandbox-Filename': encodeURIComponent(input.filename),
      'X-Sandbox-Mime-Type': input.mimeType ?? 'application/octet-stream',
      'X-Sandbox-Sha256': sha256,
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
      await this.throwHttpError(response)
    }
    const json = await response.json()
    return UploadSandboxFileResponseSchema.parse(json)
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
      }
    }

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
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
