// Standalone typed HTTP client for `AgentPulse` Bridge routes (`/api/bridge/v1/projects/:id/pulses*`).
// Operates directly against `AgentBridgeClient.{baseUrl, token, agentId}` with ZERO edits to `client.ts`.
import {
  ABP_PROTOCOL_VERSION,
  BridgeErrorResponseSchema,
  CancelBridgePulseResponseSchema,
  CreateBridgePulseResponseSchema,
  GetBridgePulseResponseSchema,
  ListBridgePulsesResponseSchema,
  type AgentPulseSource,
  type AgentPulseStatus,
  type CancelBridgePulseResponse,
  type CreateBridgePulseRequest,
  type CreateBridgePulseResponse,
  type GetBridgePulseResponse,
  type ListBridgePulsesResponse,
} from '@agentrouter-top/container-protocol'
import { BridgeHttpError, type AgentBridgeClient } from './client.ts'

export type PulseClientTarget = Pick<AgentBridgeClient, 'baseUrl' | 'token' | 'agentId'>

export interface PulseClientRequestOptions {
  fetchImpl?: typeof fetch
  requestTimeoutMs?: number
}

export interface ListBridgePulsesClientQuery {
  status?: AgentPulseStatus[]
  source?: AgentPulseSource[]
  limit?: number
}

async function pulseRequest<T>(
  target: PulseClientTarget,
  projectId: string,
  method: 'GET' | 'POST' | 'DELETE',
  endpointPath: string,
  body?: unknown,
  options: PulseClientRequestOptions = {},
): Promise<T> {
  const internal = target as unknown as { fetchImpl?: typeof fetch; requestTimeoutMs?: number }
  const fetchFn = options.fetchImpl ?? internal.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.requestTimeoutMs ?? internal.requestTimeoutMs ?? 30_000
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

export async function scheduleBridgePulse(
  client: PulseClientTarget,
  projectId: string,
  input: CreateBridgePulseRequest,
  options?: PulseClientRequestOptions,
): Promise<CreateBridgePulseResponse> {
  const raw = await pulseRequest<unknown>(
    client,
    projectId,
    'POST',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/pulses`,
    input,
    options,
  )
  return CreateBridgePulseResponseSchema.parse(raw)
}

export async function listBridgePulses(
  client: PulseClientTarget,
  projectId: string,
  query: ListBridgePulsesClientQuery = {},
  options?: PulseClientRequestOptions,
): Promise<ListBridgePulsesResponse> {
  const params = new URLSearchParams()
  if (query.status && query.status.length > 0) params.set('status', query.status.join(','))
  if (query.source && query.source.length > 0) params.set('source', query.source.join(','))
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  const qs = params.toString()
  const raw = await pulseRequest<unknown>(
    client,
    projectId,
    'GET',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/pulses${qs ? `?${qs}` : ''}`,
    undefined,
    options,
  )
  return ListBridgePulsesResponseSchema.parse(raw)
}

export async function getBridgePulse(
  client: PulseClientTarget,
  projectId: string,
  pulseId: string,
  options?: PulseClientRequestOptions,
): Promise<GetBridgePulseResponse> {
  const raw = await pulseRequest<unknown>(
    client,
    projectId,
    'GET',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/pulses/${encodeURIComponent(pulseId)}`,
    undefined,
    options,
  )
  return GetBridgePulseResponseSchema.parse(raw)
}

export async function cancelBridgePulse(
  client: PulseClientTarget,
  projectId: string,
  pulseId: string,
  options?: PulseClientRequestOptions,
): Promise<CancelBridgePulseResponse> {
  const raw = await pulseRequest<unknown>(
    client,
    projectId,
    'DELETE',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/pulses/${encodeURIComponent(pulseId)}`,
    undefined,
    options,
  )
  return CancelBridgePulseResponseSchema.parse(raw)
}
