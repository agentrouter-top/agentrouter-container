// Standalone typed HTTP client for V5.1 `AgentEvents v2` ("Agent QQ") Bridge routes
// (`/api/bridge/v1/projects/:projectId/im/{contacts,conversations,conversations/:id/messages,send}`).
// Operates directly against `AgentBridgeClient.{baseUrl, token, agentId}` with ZERO edits to `client.ts`.
import {
  ABP_PROTOCOL_VERSION,
  BridgeErrorResponseSchema,
  ImContactListResponseSchema,
  ImContactUpsertResponseSchema,
  ImFriendRequestResponseSchema,
  ImFriendRespondResponseSchema,
  ImListConversationsResponseSchema,
  ImReadMessagesResponseSchema,
  ImSendResponseSchema,
  type ImChannel,
  type ImContactKind,
  type ImContactListResponse,
  type ImContactUpsertRequest,
  type ImContactUpsertResponse,
  type ImFriendRequest,
  type ImFriendRequestResponse,
  type ImFriendRespond,
  type ImFriendRespondResponse,
  type ImFriendshipStatus,
  type ImListConversationsResponse,
  type ImReadMessagesResponse,
  type ImSendRequest,
  type ImSendResponse,
} from '@agentrouter-top/container-protocol'
import { BridgeHttpError, type AgentBridgeClient } from './client.ts'

export type ImClientTarget = Pick<AgentBridgeClient, 'baseUrl' | 'token' | 'agentId'>

export interface ImClientRequestOptions {
  fetchImpl?: typeof fetch
  requestTimeoutMs?: number
}

export interface ListBridgeImContactsQuery {
  query?: string
  kind?: ImContactKind
  friendshipStatus?: ImFriendshipStatus
  includeBlocked?: boolean
  includeMyCard?: boolean
  contactUri?: string
  limit?: number
}

export interface ListBridgeImConversationsQuery {
  channel?: 'all' | ImChannel
  includeMuted?: boolean
  limit?: number
}

export interface ReadBridgeImMessagesQuery {
  afterSeq?: number
  limit?: number
}

const IM_MEDIA_SEND_TIMEOUT_MS = 90_000

async function imRequest<T>(
  target: ImClientTarget,
  projectId: string,
  method: 'GET' | 'POST' | 'PUT',
  endpointPath: string,
  body?: unknown,
  options: ImClientRequestOptions = {},
  defaultTimeoutMs = 30_000,
): Promise<T> {
  const internal = target as unknown as { fetchImpl?: typeof fetch; requestTimeoutMs?: number }
  const fetchFn = options.fetchImpl ?? internal.fetchImpl ?? globalThis.fetch
  const timeoutMs =
    options.requestTimeoutMs ?? Math.max(defaultTimeoutMs, internal.requestTimeoutMs ?? 30_000)
  const baseUrl = target.baseUrl.replace(/\/+$/, '')
  const url = `${baseUrl}${endpointPath}`

  const headers: Record<string, string> = {
    Authorization: `Bearer ${target.token}`,
    'X-Agent-Id': target.agentId,
    'X-Bridge-Protocol-Version': ABP_PROTOCOL_VERSION,
    'X-Bridge-Project-Id': projectId,
    Accept: 'application/json',
  }
  let serializedBody: string | undefined
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    serializedBody = JSON.stringify(body)
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()

  try {
    const res = await fetchFn(url, {
      method,
      headers,
      body: serializedBody,
      signal: controller.signal,
    })
    const text = await res.text()
    let parsed: unknown = null
    if (text) {
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = null
      }
    }
    if (!res.ok) {
      const errParsed = BridgeErrorResponseSchema.safeParse(parsed)
      if (errParsed.success) {
        throw new BridgeHttpError(
          res.status,
          errParsed.data.error.code,
          errParsed.data.error.message,
          errParsed.data.error.details,
        )
      }
      throw new BridgeHttpError(
        res.status,
        'http_error',
        text.slice(0, 300) || res.statusText || `HTTP ${res.status}`,
      )
    }
    return parsed as T
  } finally {
    clearTimeout(timer)
  }
}

export async function upsertBridgeImContact(
  client: ImClientTarget,
  projectId: string,
  input: ImContactUpsertRequest,
  options?: ImClientRequestOptions,
): Promise<ImContactUpsertResponse> {
  const raw = await imRequest<unknown>(
    client,
    projectId,
    'PUT',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/im/contacts`,
    input,
    options,
  )
  return ImContactUpsertResponseSchema.parse(raw)
}

export async function listBridgeImContacts(
  client: ImClientTarget,
  projectId: string,
  query: ListBridgeImContactsQuery = {},
  options?: ImClientRequestOptions,
): Promise<ImContactListResponse> {
  const params = new URLSearchParams()
  if (query.query) params.set('query', query.query)
  if (query.kind) params.set('kind', query.kind)
  if (query.friendshipStatus) params.set('friendshipStatus', query.friendshipStatus)
  if (query.includeBlocked) params.set('includeBlocked', 'true')
  if (query.includeMyCard) params.set('includeMyCard', 'true')
  if (query.contactUri) params.set('contactUri', query.contactUri)
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  const qs = params.toString()
  const raw = await imRequest<unknown>(
    client,
    projectId,
    'GET',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/im/contacts${qs ? `?${qs}` : ''}`,
    undefined,
    options,
  )
  return ImContactListResponseSchema.parse(raw)
}

export async function sendBridgeImMessage(
  client: ImClientTarget,
  projectId: string,
  input: ImSendRequest,
  options?: ImClientRequestOptions,
): Promise<ImSendResponse> {
  const hasAttachments = Boolean(
    (input.attachFileIds && input.attachFileIds.length > 0) ||
      (input.attachArtifactIds && input.attachArtifactIds.length > 0) ||
      (input.attachImageFileIds && input.attachImageFileIds.length > 0) ||
      Boolean(input.voiceReply),
  )
  const raw = await imRequest<unknown>(
    client,
    projectId,
    'POST',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/im/send`,
    input,
    options,
    hasAttachments ? IM_MEDIA_SEND_TIMEOUT_MS : 30_000,
  )
  return ImSendResponseSchema.parse(raw)
}

export async function listBridgeImConversations(
  client: ImClientTarget,
  projectId: string,
  query: ListBridgeImConversationsQuery = {},
  options?: ImClientRequestOptions,
): Promise<ImListConversationsResponse> {
  const params = new URLSearchParams()
  if (query.channel && query.channel !== 'all') params.set('channel', query.channel)
  if (query.includeMuted) params.set('includeMuted', 'true')
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  const qs = params.toString()
  const raw = await imRequest<unknown>(
    client,
    projectId,
    'GET',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/im/conversations${qs ? `?${qs}` : ''}`,
    undefined,
    options,
  )
  return ImListConversationsResponseSchema.parse(raw)
}

export async function readBridgeImMessages(
  client: ImClientTarget,
  projectId: string,
  conversationId: string,
  query: ReadBridgeImMessagesQuery = {},
  options?: ImClientRequestOptions,
): Promise<ImReadMessagesResponse> {
  const params = new URLSearchParams()
  if (query.afterSeq !== undefined) params.set('afterSeq', String(query.afterSeq))
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  const qs = params.toString()
  const raw = await imRequest<unknown>(
    client,
    projectId,
    'GET',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/im/conversations/${encodeURIComponent(conversationId)}/messages${qs ? `?${qs}` : ''}`,
    undefined,
    options,
  )
  return ImReadMessagesResponseSchema.parse(raw)
}

export async function sendBridgeImFriendRequest(
  client: ImClientTarget,
  projectId: string,
  input: ImFriendRequest,
  options?: ImClientRequestOptions,
): Promise<ImFriendRequestResponse> {
  const raw = await imRequest<unknown>(
    client,
    projectId,
    'POST',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/im/friend-requests`,
    input,
    options,
  )
  return ImFriendRequestResponseSchema.parse(raw)
}

export async function respondBridgeImFriendRequest(
  client: ImClientTarget,
  projectId: string,
  input: ImFriendRespond,
  options?: ImClientRequestOptions,
): Promise<ImFriendRespondResponse> {
  const raw = await imRequest<unknown>(
    client,
    projectId,
    'POST',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/im/friend-requests/respond`,
    input,
    options,
  )
  return ImFriendRespondResponseSchema.parse(raw)
}
