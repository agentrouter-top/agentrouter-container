// Shared types and error class for the Agent Bridge Protocol (ABP v1) client.
import type {
  BridgeExecutorStatus,
  DeliverableVersionMode,
  PlatformSignal as ProtocolPlatformSignal,
  ProjectEvent,
  SandboxArea,
  StudioStatusSummary,
} from '@agentrouter-top/container-protocol'
import type { CanvasFocusPayload } from '../tools-canvas-feedback.ts'
import type { PlatformDeliveryPolicy, PlatformMessageAudience } from '../tools-signals.ts'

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
  tokenProvider?: () => string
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
  versionMode?: DeliverableVersionMode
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

export interface ClaimProjectExtra {
  executorId?: string
  workerId?: string
  activeRuns?: number
  maxConcurrent?: number
  quotaHeadroomPct?: number
  draining?: boolean
  cooldownUntil?: string | null
}

export interface HeartbeatExtra extends ClaimProjectExtra {
  leaseEpoch?: number
}

export interface ReleaseProjectOptions {
  clearAffinity?: boolean
  silent?: boolean
  executorId?: string
  workerId?: string
  leaseEpoch?: number
  handoverTargetWorkerId?: string
}

export interface ListSignalsQuery {
  afterSeq?: number
  topics?: string[]
  status?: string[]
  severity?: string[]
  projectId?: string
  limit?: number
}

export interface ListMeshDeliveriesQuery {
  toUri?: string
  projectId?: string
  status?: string[]
  afterSeq?: number
  limit?: number
}

export interface StreamSignalsOptions {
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
}

export interface PostThreadMessageInput {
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
}

export interface StreamEventsOptions {
  afterSeq?: number
  signal?: AbortSignal
  onEvent: (event: ProjectEvent) => void | Promise<void>
  onStudioStatus?: (payload: {
    projectId: string
    studioStatus: StudioStatusSummary
  }) => void | Promise<void>
  onCanvasFocus?: (focus: CanvasFocusPayload) => void | Promise<void>
}
