// Low-level HTTP transport, header assembly, lease-epoch fencing, and traffic metering for ABP v1.
import {
  ABP_PROTOCOL_VERSION,
  BridgeErrorResponseSchema,
} from '@agentrouter-top/container-protocol'
import {
  BridgeHttpError,
  type AgentBridgeClientOptions,
  type BridgeClientTrafficStats,
  type ExecutorLoadSnapshot,
} from './types.ts'

export class BridgeClientTransport {
  readonly baseUrl: string
  private readonly staticToken: string
  private readonly tokenProvider?: () => string
  readonly agentId: string
  readonly fetchImpl: typeof fetch
  readonly requestTimeoutMs: number
  private executorId?: string
  private getExecutorLoad?: () => ExecutorLoadSnapshot
  private onStaleLeaseEpoch?: (projectId: string, err: BridgeHttpError) => void
  private readonly projectLeaseEpochs = new Map<string, number>()
  private trafficBytesIn = 0
  private trafficBytesOut = 0
  private readonly trafficByProject = new Map<string, { bytesIn: number; bytesOut: number }>()

  constructor(options: AgentBridgeClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.staticToken = options.token
    this.tokenProvider = options.tokenProvider
    this.agentId = options.agentId
    this.executorId = options.workerId?.trim() || options.executorId?.trim() || undefined
    this.getExecutorLoad = options.getExecutorLoad
    this.onStaleLeaseEpoch = options.onStaleLeaseEpoch
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000
  }

  get token(): string {
    const provided = this.tokenProvider?.()?.trim()
    return provided || this.staticToken
  }

  setExecutorLoadProvider(
    provider: (() => ExecutorLoadSnapshot) | undefined,
    executorId?: string,
  ): void {
    this.getExecutorLoad = provider
    if (executorId !== undefined) {
      this.executorId = executorId.trim() || undefined
    }
  }

  setOnStaleLeaseEpoch(
    handler: ((projectId: string, err: BridgeHttpError) => void) | undefined,
  ): void {
    this.onStaleLeaseEpoch = handler
  }

  setProjectLeaseEpoch(projectId: string, leaseEpoch: number | null | undefined): void {
    if (
      leaseEpoch === null ||
      leaseEpoch === undefined ||
      !Number.isInteger(leaseEpoch) ||
      leaseEpoch < 0
    ) {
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

  getExecutorLoadSnapshot(): ExecutorLoadSnapshot | undefined {
    return this.getExecutorLoad?.()
  }

  getConfiguredExecutorId(): string | undefined {
    return this.executorId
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

  extractProjectId(endpointPath: string): string | null {
    const match = endpointPath.match(/^\/api\/bridge\/v1\/projects\/([^/?#]+)/)
    if (!match?.[1]) return null
    try {
      return decodeURIComponent(match[1])
    } catch {
      return match[1]
    }
  }

  recordTraffic(projectId: string | null, deltaIn: number, deltaOut: number): void {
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

  headers(extra?: Record<string, string>): Record<string, string> {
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

  async requestJson<T>(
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

  async throwHttpError(response: Response, projectId?: string | null): Promise<never> {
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
}
