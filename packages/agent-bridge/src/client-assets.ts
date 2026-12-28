// Standalone typed HTTP client for Cognitive Asset-Lock & Blob Batch Bridge routes (PR-B).
// Operates directly against `AgentBridgeClient.{baseUrl, token, agentId}` with ZERO edits to `client.ts`.
import {
  ABP_PROTOCOL_VERSION,
  AssetBlobsBatchResponseSchema,
  BridgeErrorResponseSchema,
  BridgeProjectAssetLockResponseSchema,
  COGNITIVE_ASSET_SHA256_REGEX,
  ProjectAssetLockResponseSchema,
  type AssetBlobsBatchItemRequest,
  type AssetBlobsBatchResponse,
  type ProjectAssetLockResponse,
} from '@agentrouter-top/container-protocol'
import { BridgeHttpError, type AgentBridgeClient } from './client.ts'

export type AssetClientTarget = Pick<AgentBridgeClient, 'baseUrl' | 'token' | 'agentId'>

export interface AssetClientRequestOptions {
  fetchImpl?: typeof fetch
  requestTimeoutMs?: number
}

export type GetProjectAssetLockResult =
  | { status: 'not_modified'; etag?: string }
  | { status: 'ok'; lock: ProjectAssetLockResponse; etag: string }
  | { status: 'fallback' }

function resolveTransport(target: AssetClientTarget, options: AssetClientRequestOptions = {}) {
  const internal = target as unknown as { fetchImpl?: typeof fetch; requestTimeoutMs?: number }
  return {
    fetchFn: options.fetchImpl ?? internal.fetchImpl ?? globalThis.fetch,
    timeoutMs: options.requestTimeoutMs ?? internal.requestTimeoutMs ?? 10_000,
    baseUrl: typeof target.baseUrl === 'string' ? target.baseUrl.replace(/\/+$/, '') : '',
  }
}

function buildHeaders(
  target: AssetClientTarget,
  projectId: string,
  extra?: Record<string, string>,
): Record<string, string> {
  return {
    Authorization: `Bearer ${target.token}`,
    'X-Agent-Id': target.agentId,
    'X-Bridge-Protocol-Version': ABP_PROTOCOL_VERSION,
    'X-Bridge-Project-Id': projectId,
    Accept: 'application/json',
    ...extra,
  }
}

function parseJsonSafe(text: string): unknown {
  if (!text) return null
  try { return JSON.parse(text) } catch { return null }
}

function throwBridgeError(status: number, statusText: string, text: string, parsed: unknown): never {
  const errParsed = BridgeErrorResponseSchema.safeParse(parsed)
  if (errParsed.success) {
    throw new BridgeHttpError(status, errParsed.data.error.code, errParsed.data.error.message, errParsed.data.error.details)
  }
  throw new BridgeHttpError(status, 'http_error', text.slice(0, 300) || statusText || `HTTP ${status}`)
}

export async function getProjectAssetLock(
  client: AssetClientTarget,
  projectId: string,
  etag?: string | null,
  options: AssetClientRequestOptions = {},
): Promise<GetProjectAssetLockResult> {
  const { fetchFn, timeoutMs, baseUrl } = resolveTransport(client, options)
  if (!baseUrl) return { status: 'fallback' }
  const trimmedEtag = etag?.trim()
  const ifNoneMatch = trimmedEtag
    ? COGNITIVE_ASSET_SHA256_REGEX.test(trimmedEtag)
      ? `"${trimmedEtag}"`
      : trimmedEtag
    : undefined
  const url = `${baseUrl}/api/bridge/v1/projects/${encodeURIComponent(projectId)}/asset-lock`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()

  try {
    const res = await fetchFn(url, {
      method: 'GET',
      headers: buildHeaders(client, projectId, ifNoneMatch ? { 'If-None-Match': ifNoneMatch } : undefined),
      signal: controller.signal,
    })
    if (res.status === 304) {
      return { status: 'not_modified', etag: res.headers.get('etag') ?? ifNoneMatch }
    }
    const text = await res.text()
    const parsed = parseJsonSafe(text)
    if (res.status === 501 || res.status === 404) {
      const errParsed = BridgeErrorResponseSchema.safeParse(parsed)
      const code = errParsed.success ? errParsed.data.error.code.toLowerCase() : ''
      if (res.status === 501 || !errParsed.success || code === 'not_found' || code === 'operation_unknown') {
        return { status: 'fallback' }
      }
    }
    if (!res.ok) throwBridgeError(res.status, res.statusText, text, parsed)

    const bridgeEnvelope = BridgeProjectAssetLockResponseSchema.safeParse(parsed)
    if (bridgeEnvelope.success) {
      if (bridgeEnvelope.data.mode === 'local_fallback') return { status: 'fallback' }
      return {
        status: 'ok',
        lock: bridgeEnvelope.data.lock,
        etag: res.headers.get('etag') ?? `"${bridgeEnvelope.data.lock.lockSha256}"`,
      }
    }
    const directLock = ProjectAssetLockResponseSchema.parse(parsed)
    return { status: 'ok', lock: directLock, etag: res.headers.get('etag') ?? `"${directLock.lockSha256}"` }
  } finally {
    clearTimeout(timer)
  }
}

export async function fetchAssetBlobsBatch(
  client: AssetClientTarget,
  projectId: string,
  items: readonly AssetBlobsBatchItemRequest[],
  options: AssetClientRequestOptions = {},
): Promise<AssetBlobsBatchResponse> {
  const { fetchFn, timeoutMs, baseUrl } = resolveTransport(client, options)
  const url = `${baseUrl}/api/bridge/v1/projects/${encodeURIComponent(projectId)}/assets/blobs/batch`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()

  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: buildHeaders(client, projectId, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ items }),
      signal: controller.signal,
    })
    const text = await res.text()
    const parsed = parseJsonSafe(text)
    if (!res.ok) throwBridgeError(res.status, res.statusText, text, parsed)
    return AssetBlobsBatchResponseSchema.parse(parsed)
  } finally {
    clearTimeout(timer)
  }
}
