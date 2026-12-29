// Platform signals, project platform threads, mesh messaging/deliveries, and external channel replies.
import { z } from 'zod'
import {
  AckMeshDeliveryResponseSchema,
  ExternalChannelReplyResponseSchema,
  ListMeshDeliveriesResponseSchema,
  ListMeshPeersResponseSchema,
  ListPlatformSignalsResponseSchema as ProtocolListPlatformSignalsResponseSchema,
  MeshSendResponseSchema,
  PlatformSignalSchema as ProtocolPlatformSignalSchema,
  type AckMeshDeliveryRequest,
  type AckMeshDeliveryResponse,
  type ExternalChannelReplyRequest,
  type ExternalChannelReplyResponse,
  type ListMeshDeliveriesResponse,
  type ListMeshPeersResponse,
  type ListPlatformSignalsResponse as ProtocolListPlatformSignalsResponse,
  type MeshSendRequest,
  type MeshSendResponse,
} from '@agentrouter-top/container-protocol'
import {
  AckPlatformSignalResponseSchema,
  EmitPlatformSignalResponseSchema,
  ProjectPlatformThreadDetailResponseSchema,
  ProjectPlatformThreadsListResponseSchema,
  ReplyPlatformSignalResponseSchema,
  ReplyProjectPlatformThreadResponseSchema,
  type AckPlatformSignalRequest,
  type AckPlatformSignalResponse,
  type EmitPlatformSignalRequest,
  type EmitPlatformSignalResponse,
  type ProjectPlatformThreadDetailResponse,
  type ProjectPlatformThreadsListResponse,
  type ReplyPlatformSignalRequest,
  type ReplyPlatformSignalResponse,
  type ReplyProjectPlatformThreadRequest,
  type ReplyProjectPlatformThreadResponse,
} from '../tools-signals.ts'
import { consumeSseStream } from './events-sse.ts'
import type { BridgeClientTransport } from './transport.ts'
import type {
  ListMeshDeliveriesQuery,
  ListSignalsQuery,
  PostThreadMessageInput,
  StreamSignalsOptions,
} from './types.ts'

const REPLY_WITH_ATTACHMENTS_MIN_TIMEOUT_MS = 90_000

export async function listSignals(
  transport: BridgeClientTransport,
  query: ListSignalsQuery = {},
): Promise<ProtocolListPlatformSignalsResponse> {
  const params = new URLSearchParams()
  if (query.afterSeq !== undefined) params.set('afterSeq', String(query.afterSeq))
  if (query.topics && query.topics.length > 0) params.set('topics', query.topics.join(','))
  if (query.status && query.status.length > 0) params.set('status', query.status.join(','))
  if (query.severity && query.severity.length > 0) params.set('severity', query.severity.join(','))
  if (query.projectId) params.set('projectId', query.projectId)
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  const qs = params.toString()
  const scopedProjectId = typeof query.projectId === 'string' ? query.projectId.trim() : ''
  return transport.requestJson(
    'GET',
    `/api/bridge/v1/signals${qs ? `?${qs}` : ''}`,
    ProtocolListPlatformSignalsResponseSchema,
    undefined,
    undefined,
    scopedProjectId ? { 'X-Bridge-Project-Id': scopedProjectId } : undefined,
  )
}

export async function sendMeshMessage(
  transport: BridgeClientTransport,
  input: MeshSendRequest,
): Promise<MeshSendResponse> {
  return transport.requestJson('POST', '/api/bridge/v1/mesh/send', MeshSendResponseSchema, input)
}

export async function listMeshPeers(
  transport: BridgeClientTransport,
  projectId: string,
): Promise<ListMeshPeersResponse> {
  return transport.requestJson(
    'GET',
    `/api/bridge/v1/mesh/peers?projectId=${encodeURIComponent(projectId)}`,
    ListMeshPeersResponseSchema,
  )
}

export async function listMeshDeliveries(
  transport: BridgeClientTransport,
  query: ListMeshDeliveriesQuery = {},
): Promise<ListMeshDeliveriesResponse> {
  const params = new URLSearchParams()
  if (query.toUri) params.set('toUri', query.toUri)
  if (query.projectId) params.set('projectId', query.projectId)
  if (query.status && query.status.length > 0) params.set('status', query.status.join(','))
  if (query.afterSeq !== undefined) params.set('afterSeq', String(query.afterSeq))
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  const qs = params.toString()
  return transport.requestJson(
    'GET',
    `/api/bridge/v1/mesh/deliveries${qs ? `?${qs}` : ''}`,
    ListMeshDeliveriesResponseSchema,
  )
}

export async function ackMeshDelivery(
  transport: BridgeClientTransport,
  deliveryId: string,
  input: AckMeshDeliveryRequest = {},
): Promise<AckMeshDeliveryResponse> {
  return transport.requestJson(
    'POST',
    `/api/bridge/v1/mesh/deliveries/${encodeURIComponent(deliveryId)}/ack`,
    AckMeshDeliveryResponseSchema,
    input,
  )
}

export async function replyExternalChannel(
  transport: BridgeClientTransport,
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
      ? Math.max(transport.requestTimeoutMs, REPLY_WITH_ATTACHMENTS_MIN_TIMEOUT_MS)
      : transport.requestTimeoutMs)
  return transport.requestJson(
    'POST',
    `/api/bridge/v1/external-endpoints/${encodeURIComponent(endpointId)}/reply`,
    ExternalChannelReplyResponseSchema,
    input,
    undefined,
    undefined,
    timeoutMs,
  )
}

export async function emitSignal(
  transport: BridgeClientTransport,
  input: EmitPlatformSignalRequest,
): Promise<EmitPlatformSignalResponse> {
  const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : ''
  return transport.requestJson(
    'POST',
    '/api/bridge/v1/signals',
    EmitPlatformSignalResponseSchema,
    input,
    undefined,
    projectId ? { 'X-Bridge-Project-Id': projectId } : undefined,
  )
}

export async function ackSignal(
  transport: BridgeClientTransport,
  signalId: string,
  input: AckPlatformSignalRequest = {},
): Promise<AckPlatformSignalResponse> {
  return transport.requestJson(
    'POST',
    `/api/bridge/v1/signals/${encodeURIComponent(signalId)}/ack`,
    AckPlatformSignalResponseSchema,
    input,
  )
}

export async function replySignal(
  transport: BridgeClientTransport,
  signalId: string,
  input: ReplyPlatformSignalRequest,
): Promise<ReplyPlatformSignalResponse> {
  return transport.requestJson(
    'POST',
    `/api/bridge/v1/signals/${encodeURIComponent(signalId)}/reply`,
    ReplyPlatformSignalResponseSchema,
    input,
  )
}

export async function listProjectPlatformThreads(
  transport: BridgeClientTransport,
  projectId: string,
  query: { status?: string; kind?: string; limit?: number; offset?: number } = {},
): Promise<ProjectPlatformThreadsListResponse> {
  const params = new URLSearchParams()
  if (query.status) params.set('status', query.status)
  if (query.kind) params.set('kind', query.kind)
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  if (query.offset !== undefined) params.set('offset', String(query.offset))
  const qs = params.toString()
  const scopedProjectId = projectId.trim()
  return transport.requestJson(
    'GET',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/threads${qs ? `?${qs}` : ''}`,
    ProjectPlatformThreadsListResponseSchema,
    undefined,
    undefined,
    scopedProjectId ? { 'X-Bridge-Project-Id': scopedProjectId } : undefined,
  )
}

export async function readProjectPlatformThread(
  transport: BridgeClientTransport,
  projectId: string,
  threadId: string,
  query: { afterSeq?: number; limit?: number } = {},
): Promise<ProjectPlatformThreadDetailResponse> {
  const params = new URLSearchParams()
  if (query.afterSeq !== undefined) params.set('afterSeq', String(query.afterSeq))
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  const qs = params.toString()
  const scopedProjectId = projectId.trim()
  return transport.requestJson(
    'GET',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/threads/${encodeURIComponent(threadId)}${qs ? `?${qs}` : ''}`,
    ProjectPlatformThreadDetailResponseSchema,
    undefined,
    undefined,
    scopedProjectId ? { 'X-Bridge-Project-Id': scopedProjectId } : undefined,
  )
}

export async function replyProjectPlatformThread(
  transport: BridgeClientTransport,
  projectId: string,
  threadId: string,
  input: ReplyProjectPlatformThreadRequest,
): Promise<ReplyProjectPlatformThreadResponse> {
  const scopedProjectId = projectId.trim()
  return transport.requestJson(
    'POST',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/threads/${encodeURIComponent(threadId)}/reply`,
    ReplyProjectPlatformThreadResponseSchema,
    input,
    undefined,
    scopedProjectId ? { 'X-Bridge-Project-Id': scopedProjectId } : undefined,
  )
}

export async function streamSignals(
  transport: BridgeClientTransport,
  options: StreamSignalsOptions,
): Promise<void> {
  const afterSeq = Math.max(0, Math.floor(options.afterSeq ?? 0))
  const params = new URLSearchParams()
  params.set('afterSeq', String(afterSeq))
  params.set('cursor', String(afterSeq))
  if (options.topics && options.topics.length > 0) params.set('topics', options.topics.join(','))
  if (options.status && options.status.length > 0) params.set('status', options.status.join(','))
  if (options.severity && options.severity.length > 0) {
    params.set('severity', options.severity.join(','))
  }
  if (options.projectId) params.set('projectId', options.projectId)

  const scopedProjectId = typeof options.projectId === 'string' ? options.projectId.trim() : ''
  const url = `${transport.baseUrl}/api/bridge/v1/signals/stream?${params.toString()}`
  const response = await transport.fetchImpl(url, {
    method: 'GET',
    headers: transport.headers({
      Accept: 'text/event-stream',
      'Last-Event-ID': String(afterSeq),
      ...(scopedProjectId ? { 'X-Bridge-Project-Id': scopedProjectId } : {}),
    }),
    signal: options.signal,
  })
  if (!response.ok) {
    await transport.throwHttpError(response)
  }
  if (!response.body) {
    return
  }

  await consumeSseStream(
    response.body,
    (byteLength) => transport.recordTraffic(null, byteLength, 0),
    async (currentEvent, rawData) => {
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
          if (
            typeof parsed.retryMs === 'number' &&
            Number.isFinite(parsed.retryMs) &&
            parsed.retryMs > 0
          ) {
            retryMs = Math.floor(parsed.retryMs)
          }
        } catch {
          // Use safe defaults
        }
        await options.onServerRestarting({ reason, retryMs })
      }
    },
  )
}

export async function postThreadMessage(
  transport: BridgeClientTransport,
  threadId: string,
  input: PostThreadMessageInput,
): Promise<Record<string, unknown>> {
  return transport.requestJson(
    'POST',
    `/api/container/v1/threads/${encodeURIComponent(threadId)}/messages`,
    z.record(z.string(), z.unknown()),
    input,
  )
}
