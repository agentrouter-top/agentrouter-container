// Standalone typed HTTP client for Persona Registry Bridge routes (`/api/bridge/v1/personas/*`).
// Operates directly against `AgentBridgeClient.{baseUrl, token, agentId}` with ZERO edits to `client.ts`.
import {
  ABP_PROTOCOL_VERSION,
  BridgeErrorResponseSchema,
  BridgePersonaBindResponseSchema,
  BridgePersonaBindingsResponseSchema,
  BridgePersonaGetResponseSchema,
  BridgePersonaListResponseSchema,
  BridgePersonaUpsertResponseSchema,
  type BridgePersonaBindRequest,
  type BridgePersonaBindResponse,
  type BridgePersonaBindingsQuery,
  type BridgePersonaBindingsResponse,
  type BridgePersonaGetQuery,
  type BridgePersonaGetResponse,
  type BridgePersonaListQuery,
  type BridgePersonaListResponse,
  type BridgePersonaUpsertRequest,
  type BridgePersonaUpsertResponse,
} from '@agentrouter-top/container-protocol'
import { BridgeHttpError, type AgentBridgeClient } from './client.ts'

export type PersonaClientTarget = Pick<AgentBridgeClient, 'baseUrl' | 'token' | 'agentId'>

export interface PersonaClientRequestOptions {
  fetchImpl?: typeof fetch
  requestTimeoutMs?: number
}

async function personaRequest<T>(
  target: PersonaClientTarget,
  projectId: string,
  method: 'GET' | 'POST',
  endpointPath: string,
  body?: unknown,
  options: PersonaClientRequestOptions = {},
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

export async function listBridgePersonas(
  client: PersonaClientTarget,
  query: BridgePersonaListQuery,
  options?: PersonaClientRequestOptions,
): Promise<BridgePersonaListResponse> {
  const params = new URLSearchParams()
  params.set('projectId', query.projectId)
  if (query.scope) params.set('scope', query.scope)
  if (query.vertical) params.set('vertical', query.vertical)
  if (query.tag) params.set('tag', query.tag)
  if (query.q) params.set('q', query.q)
  if (query.includeArchived) params.set('includeArchived', '1')
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  const raw = await personaRequest<unknown>(
    client,
    query.projectId,
    'GET',
    `/api/bridge/v1/personas?${params.toString()}`,
    undefined,
    options,
  )
  return BridgePersonaListResponseSchema.parse(raw)
}

export async function getBridgePersona(
  client: PersonaClientTarget,
  query: BridgePersonaGetQuery,
  options?: PersonaClientRequestOptions,
): Promise<BridgePersonaGetResponse> {
  const params = new URLSearchParams()
  params.set('projectId', query.projectId)
  if (query.version !== undefined) params.set('version', String(query.version))
  if (query.includeVersions) params.set('includeVersions', '1')
  if (query.diffFrom !== undefined) params.set('diffFrom', String(query.diffFrom))
  const raw = await personaRequest<unknown>(
    client,
    query.projectId,
    'GET',
    `/api/bridge/v1/personas/${encodeURIComponent(query.idOrSlug)}?${params.toString()}`,
    undefined,
    options,
  )
  return BridgePersonaGetResponseSchema.parse(raw)
}

export async function upsertBridgePersona(
  client: PersonaClientTarget,
  input: BridgePersonaUpsertRequest,
  options?: PersonaClientRequestOptions,
): Promise<BridgePersonaUpsertResponse> {
  const raw = await personaRequest<unknown>(
    client,
    input.projectId,
    'POST',
    '/api/bridge/v1/personas/upsert',
    input,
    options,
  )
  return BridgePersonaUpsertResponseSchema.parse(raw)
}

export async function bindBridgePersona(
  client: PersonaClientTarget,
  input: BridgePersonaBindRequest,
  options?: PersonaClientRequestOptions,
): Promise<BridgePersonaBindResponse> {
  const raw = await personaRequest<unknown>(
    client,
    input.projectId,
    'POST',
    '/api/bridge/v1/personas/bind',
    input,
    options,
  )
  return BridgePersonaBindResponseSchema.parse(raw)
}

export async function listBridgePersonaBindings(
  client: PersonaClientTarget,
  query: BridgePersonaBindingsQuery,
  options?: PersonaClientRequestOptions,
): Promise<BridgePersonaBindingsResponse> {
  const params = new URLSearchParams()
  params.set('projectId', query.projectId)
  if (query.targetType) params.set('targetType', query.targetType)
  if (query.targetId) params.set('targetId', query.targetId)
  if (query.relation) params.set('relation', query.relation)
  if (query.includeBody) params.set('includeBody', '1')
  const raw = await personaRequest<unknown>(
    client,
    query.projectId,
    'GET',
    `/api/bridge/v1/personas/bindings?${params.toString()}`,
    undefined,
    options,
  )
  return BridgePersonaBindingsResponseSchema.parse(raw)
}
