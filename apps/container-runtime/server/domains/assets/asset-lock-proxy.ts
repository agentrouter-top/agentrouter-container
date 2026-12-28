// Thin fail-closed Bridge Proxy for Store Cognitive Assets & Project Asset-Lock (PR-B).
// Reuses `config.personaStore` URL/token with a 60s unsupported-route cooldown so Dev works
// seamlessly in `local_fallback` mode even before Dev Store rolls out PR-A.
import {
  AssetBlobsBatchResponseSchema,
  COGNITIVE_ASSET_SHA256_REGEX,
  ProjectAssetLockResponseSchema,
  type AssetBlobsBatchItemRequest,
  type AssetBlobsBatchResponse,
  type ProjectAssetLockResponse,
} from '@agentrouter-top/container-protocol'
import type { PersonaStoreConfig, RuntimeConfig } from '../../config.ts'
import { HttpError } from '../../errors.ts'

export interface AssetLockProxyContext {
  config: RuntimeConfig
  fetchImpl?: typeof fetch
}

export interface AssetLockProxyCaller {
  subject: string
  projectId: string
  actorId: string
}

export type ProxyAssetLockResult =
  | { status: 'not_modified'; etag: string }
  | { status: 'ok'; lock: ProjectAssetLockResponse; etag: string }
  | { status: 'fallback' }

interface ResolvedAssetStoreTarget {
  baseUrl: string
  rootPrefix: string
  token: string
  cacheKey: string
}

const UNSUPPORTED_COOLDOWN_MS = 60_000
const MAX_LOCK_RESPONSE_BYTES = 512 * 1024
const MAX_BLOBS_RESPONSE_BYTES = 2 * 1024 * 1024
const VALID_STORE_ACTOR_RE = /^acc_[A-Za-z0-9][A-Za-z0-9._:@-]{0,123}$/
const FORBIDDEN_STORE_ACTOR_PREFIX_RE = /^acc_(?:nap_|sk-|whsec_|art_)/i
const UNSUPPORTED_404_CODES = new Set(['operation_unknown', 'route_not_found', 'not_found'])
const NO_LOCK_404_CODES = new Set(['asset_lock_not_found', 'project_asset_lock_not_found', 'lock_not_found'])
const PASSTHROUGH_CLIENT_STATUSES = new Set([400, 401, 403, 413, 422, 429])
const unsupportedUntil = new Map<string, number>()

export function resetAssetLockProxyProbeCache(): void {
  unsupportedUntil.clear()
}

export function resolveAssetStoreTarget(cfg: PersonaStoreConfig): ResolvedAssetStoreTarget | null {
  if (cfg.mode === 'local') return null
  const baseUrl = cfg.baseUrl?.trim().replace(/\/+$/, '') || ''
  const token = cfg.token?.trim() || ''
  if (token && /^art_/i.test(token)) {
    if (cfg.mode === 'remote') {
      throw new HttpError(403, 'TELEMETRY_TOKEN_SCOPE_INVALID', 'STORE_PERSONAS_TOKEN must never use an art_* token')
    }
    return null
  }
  if (!baseUrl || !token) {
    if (cfg.mode === 'remote') {
      throw new HttpError(503, 'ASSET_STORE_NOT_CONFIGURED', 'STORE_PERSONAS_MODE=remote requires Store URL and token')
    }
    return null
  }
  const explicitPrefix = cfg.pathPrefix?.trim()
  const rootPrefix = explicitPrefix
    ? `/${explicitPrefix.replace(/^\/+|\/+$/g, '')}`.replace(/\/personas$/i, '') || '/v1'
    : cfg.isPrivateControlUrl && !token.startsWith('nap_')
      ? '/v1'
      : '/api/agentrouter/v1/operator'
  return { baseUrl, rootPrefix, token, cacheKey: `${baseUrl}${rootPrefix}/asset-lock` }
}

function isInCooldown(cacheKey: string): boolean {
  const until = unsupportedUntil.get(cacheKey)
  if (!until) return false
  if (Date.now() < until) return true
  unsupportedUntil.delete(cacheKey)
  return false
}

function normalizeEtagHeader(raw?: string | null): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  return COGNITIVE_ASSET_SHA256_REGEX.test(trimmed) ? `"${trimmed}"` : trimmed
}

function buildStoreHeaders(
  target: ResolvedAssetStoreTarget,
  caller: AssetLockProxyCaller,
  extra?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${target.token}`,
    Accept: 'application/json',
    'X-Agent-Id': caller.actorId,
    'X-AgentRouter-Actor-Kind': 'agent',
    ...extra,
  }
  if (VALID_STORE_ACTOR_RE.test(caller.subject) && !FORBIDDEN_STORE_ACTOR_PREFIX_RE.test(caller.subject)) {
    headers['X-AgentRouter-Actor'] = caller.subject
  }
  return headers
}

function extractStoreError(parsed: unknown, status: number, fallbackText: string): {
  code: string
  message: string
  details?: Record<string, unknown>
  structured: boolean
} {
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>
    if (typeof obj.error === 'string' && obj.error.trim()) {
      const msg =
        (typeof obj.error_description === 'string' && obj.error_description.trim()) ||
        (typeof obj.message === 'string' && obj.message.trim()) ||
        fallbackText.slice(0, 300) ||
        `Store Assets HTTP ${status}`
      return { code: obj.error.trim(), message: msg, structured: true }
    }
    if (obj.error && typeof obj.error === 'object' && !Array.isArray(obj.error)) {
      const errObj = obj.error as Record<string, unknown>
      const rawCode = typeof errObj.code === 'string' ? errObj.code.trim() : ''
      const details =
        errObj.details && typeof errObj.details === 'object' && !Array.isArray(errObj.details)
          ? (errObj.details as Record<string, unknown>)
          : undefined
      return {
        code: rawCode || `http_${status}`,
        message: (typeof errObj.message === 'string' && errObj.message.trim()) || fallbackText.slice(0, 300) || `Store Assets HTTP ${status}`,
        ...(details ? { details } : {}),
        structured: Boolean(rawCode),
      }
    }
  }
  return { code: `http_${status}`, message: fallbackText.slice(0, 300) || `Store Assets HTTP ${status}`, structured: false }
}

async function readResponseTextBounded(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    const text = await res.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new HttpError(502, 'ASSET_STORE_RESPONSE_TOO_LARGE', `Store response exceeded ${maxBytes} bytes`)
    }
    return text
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new HttpError(502, 'ASSET_STORE_RESPONSE_TOO_LARGE', `Store response exceeded ${maxBytes} bytes`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function fetchStoreBounded(svc: AssetLockProxyContext, url: string, init: RequestInit): Promise<Response> {
  const fetchFn = svc.fetchImpl ?? globalThis.fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), svc.config.personaStore.timeoutMs)
  timer.unref?.()
  try {
    return await fetchFn(url, { ...init, redirect: 'error', signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

function parseJsonSafe(text: string): unknown {
  if (!text) return null
  try { return JSON.parse(text) } catch { return null }
}

export async function getProjectAssetLockFromStore(
  svc: AssetLockProxyContext,
  caller: AssetLockProxyCaller,
  ifNoneMatch?: string | null,
): Promise<ProxyAssetLockResult> {
  const cfg = svc.config.personaStore
  const target = resolveAssetStoreTarget(cfg)
  if (!target || (cfg.mode === 'auto' && isInCooldown(target.cacheKey))) return { status: 'fallback' }

  const normalizedEtag = normalizeEtagHeader(ifNoneMatch)
  const url = `${target.baseUrl}${target.rootPrefix}/projects/${encodeURIComponent(caller.projectId)}/asset-lock?subject=${encodeURIComponent(caller.subject)}`
  const headers = buildStoreHeaders(target, caller, normalizedEtag ? { 'If-None-Match': normalizedEtag } : undefined)

  let res: Response
  try {
    res = await fetchStoreBounded(svc, url, { method: 'GET', headers })
  } catch (err) {
    if (cfg.mode === 'auto') return { status: 'fallback' }
    throw new HttpError(502, 'ASSET_STORE_UNAVAILABLE', `Store asset-lock failed: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (res.status === 304) return { status: 'not_modified', etag: res.headers.get('etag') || normalizedEtag || '' }

  const text = await readResponseTextBounded(res, MAX_LOCK_RESPONSE_BYTES)
  const parsed = parseJsonSafe(text)
  if (res.ok) {
    const lock = ProjectAssetLockResponseSchema.parse(parsed)
    return { status: 'ok', lock, etag: res.headers.get('etag') || `"${lock.lockSha256}"` }
  }

  const errInfo = extractStoreError(parsed, res.status, text)
  const lowerCode = errInfo.code.toLowerCase()
  if (res.status === 501 || (res.status === 404 && (!errInfo.structured || UNSUPPORTED_404_CODES.has(lowerCode)))) {
    unsupportedUntil.set(target.cacheKey, Date.now() + UNSUPPORTED_COOLDOWN_MS)
    if (cfg.mode === 'auto') return { status: 'fallback' }
    throw new HttpError(res.status === 501 ? 501 : 502, 'ASSET_STORE_UNSUPPORTED', errInfo.message)
  }
  if (res.status === 404) {
    if (NO_LOCK_404_CODES.has(lowerCode)) return { status: 'fallback' }
    throw new HttpError(404, errInfo.code, errInfo.message, errInfo.details)
  }
  if (PASSTHROUGH_CLIENT_STATUSES.has(res.status)) {
    throw new HttpError(res.status, errInfo.code, errInfo.message, errInfo.details)
  }
  if (cfg.mode === 'auto') return { status: 'fallback' }
  throw new HttpError(res.status >= 500 ? 502 : res.status, errInfo.code, errInfo.message)
}

export async function fetchAssetBlobsBatchFromStore(
  svc: AssetLockProxyContext,
  caller: AssetLockProxyCaller,
  items: readonly AssetBlobsBatchItemRequest[],
): Promise<AssetBlobsBatchResponse> {
  const target = resolveAssetStoreTarget(svc.config.personaStore)
  if (!target) throw new HttpError(503, 'ASSET_STORE_NOT_CONFIGURED', 'Cognitive Asset Store is not configured')
  const url = `${target.baseUrl}${target.rootPrefix}/assets/blobs/batch`
  const headers = buildStoreHeaders(target, caller, { 'Content-Type': 'application/json' })
  let res: Response
  try {
    res = await fetchStoreBounded(svc, url, { method: 'POST', headers, body: JSON.stringify({ subject: caller.subject, items }) })
  } catch (err) {
    throw new HttpError(502, 'ASSET_STORE_UNAVAILABLE', `Store blobs fetch failed: ${err instanceof Error ? err.message : String(err)}`)
  }
  const text = await readResponseTextBounded(res, MAX_BLOBS_RESPONSE_BYTES)
  const parsed = parseJsonSafe(text)
  if (res.ok) return AssetBlobsBatchResponseSchema.parse(parsed)

  const errInfo = extractStoreError(parsed, res.status, text)
  if (res.status === 404 || PASSTHROUGH_CLIENT_STATUSES.has(res.status)) {
    throw new HttpError(res.status, errInfo.code, errInfo.message, errInfo.details)
  }
  throw new HttpError(res.status >= 500 ? 502 : res.status, errInfo.code, errInfo.message)
}
