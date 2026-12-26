// Self-contained HTTP API client for XuZhang V5 FE-5 (`v5-extras`):
// - #3 Personal Long-Term Preferences Doc: GET/PUT /api/personal-space/preferences
// - #4 Owner Read-Only Share Links: POST/GET/DELETE /api/projects/:id/shares(/:shareId)
// - #4 Public Read-Only Share Viewer: GET /api/shares/:token, POST /api/shares/:token/unlock, GET /api/shares/:token/content
// - Modular Plans & Entitlements: /api/container/v1/billing/me (fallback /billing/summary),
//   /api/container/v1/entitlements (fallback /billing/plans), POST /api/container/v1/billing/subscriptions.

import { computeUtf8Bytes } from './dom-utils.js'

export const PREFERENCES_MAX_BYTES = 100 * 1024
export const AUTO_FALLBACK_STORAGE_KEY = 'xuzhang.v5.autoBalanceFallback'

function buildHttpError(status, isJson, data) {
  const rawErr = isJson && data ? data.error : null
  const errObj = rawErr && typeof rawErr === 'object' ? rawErr : null
  const code =
    (errObj && errObj.code) ||
    (typeof rawErr === 'string' && rawErr) ||
    'http_error'
  const message =
    (errObj && errObj.message) ||
    (isJson && typeof data?.message === 'string' && data.message) ||
    `请求失败 (${status})`
  const err = new Error(message)
  err.status = status
  err.code = code
  err.details = errObj?.details ?? (isJson && data && typeof data === 'object' ? data : undefined)
  return err
}

function makeIdempotencyKey(prefix = 'v5x') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
}

async function requestJson(url, { fetchImpl = null, credentials = 'same-origin', ...init } = {}) {
  const fn = fetchImpl || (typeof fetch === 'function' ? fetch : null)
  if (!fn) {
    throw new Error('当前环境不支持网络请求')
  }
  const res = await fn(url, { credentials, ...init })
  const ct = res.headers?.get?.('content-type') || ''
  const isJson = ct.includes('application/json')
  const data = isJson
    ? await res.json().catch(() => null)
    : await res.text().catch(() => '')
  if (!res.ok) {
    throw buildHttpError(res.status, isJson, data)
  }
  return data
}

// ---- #3 Personal Long-Term Preferences Doc (`偏好与规范.md`) --------------------------------------------

export async function getPersonalPreferences(opts = {}) {
  const res = await requestJson('/api/personal-space/preferences', {
    method: 'GET',
    signal: opts.signal,
    fetchImpl: opts.fetchImpl,
  })
  const markdown = String(res?.markdown ?? res?.content ?? '')
  const bytes = Number.isFinite(Number(res?.bytes))
    ? Number(res.bytes)
    : computeUtf8Bytes(markdown)
  return {
    exists: Boolean(res?.exists),
    hasPreferences: Boolean(res?.hasPreferences ?? markdown.trim().length > 0),
    fileId: res?.fileId || null,
    path: res?.path || '偏好与规范.md',
    filename: res?.filename || '偏好与规范.md',
    markdown,
    content: markdown,
    bytes,
    sha256: res?.sha256 || null,
    updatedAt: res?.updatedAt || null,
  }
}

export async function savePersonalPreferences(markdownInput, opts = {}) {
  const markdown = String(markdownInput ?? '')
  const bytes = computeUtf8Bytes(markdown)
  if (bytes > PREFERENCES_MAX_BYTES) {
    const err = new Error(`个人偏好与规范文档大小超出上限（最大 ${PREFERENCES_MAX_BYTES / 1024} KB）`)
    err.status = 413
    err.code = 'payload_too_large'
    throw err
  }
  const res = await requestJson('/api/personal-space/preferences', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ markdown }),
    signal: opts.signal,
    fetchImpl: opts.fetchImpl,
  })
  const savedMarkdown = String(res?.markdown ?? res?.content ?? markdown)
  return {
    exists: true,
    hasPreferences: Boolean(res?.hasPreferences ?? savedMarkdown.trim().length > 0),
    fileId: res?.fileId || null,
    path: res?.path || '偏好与规范.md',
    filename: res?.filename || '偏好与规范.md',
    markdown: savedMarkdown,
    content: savedMarkdown,
    bytes: Number.isFinite(Number(res?.bytes)) ? Number(res.bytes) : bytes,
    sha256: res?.sha256 || null,
    updatedAt: res?.updatedAt || new Date().toISOString(),
  }
}

// ---- #4 Owner Read-Only Share Links Management -----------------------------------------------------------

export async function listProjectShares(projectId, opts = {}) {
  const res = await requestJson(
    `/api/projects/${encodeURIComponent(projectId)}/shares`,
    {
      method: 'GET',
      signal: opts.signal,
      fetchImpl: opts.fetchImpl,
    },
  )
  return {
    projectId: res?.projectId || projectId,
    shares: Array.isArray(res?.shares) ? res.shares : [],
  }
}

export async function createProjectShare(
  projectId,
  {
    scope = 'doc',
    fileId = undefined,
    title = undefined,
    includeMarginNotes = true,
    expiresInHours = 168,
    passcode = '',
  } = {},
  opts = {},
) {
  const cleanPass = String(passcode ?? '').trim()
  const payload = {
    scope: scope === 'readme' ? 'readme' : 'doc',
    includeMarginNotes: Boolean(includeMarginNotes),
    expiresInHours: Number(expiresInHours) || 168,
  }
  if (fileId && payload.scope === 'doc') payload.fileId = String(fileId)
  if (title && String(title).trim()) payload.title = String(title).trim()
  if (cleanPass) payload.passcode = cleanPass

  const res = await requestJson(
    `/api/projects/${encodeURIComponent(projectId)}/shares`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: opts.signal,
      fetchImpl: opts.fetchImpl,
    },
  )
  return {
    share: res?.share || null,
    token: res?.token || '',
    shareUrl: res?.shareUrl || (res?.token ? `/share/${encodeURIComponent(res.token)}` : ''),
  }
}

export async function revokeProjectShare(projectId, shareId, opts = {}) {
  return requestJson(
    `/api/projects/${encodeURIComponent(projectId)}/shares/${encodeURIComponent(shareId)}`,
    {
      method: 'DELETE',
      signal: opts.signal,
      fetchImpl: opts.fetchImpl,
    },
  )
}

// ---- #4 Public Read-Only Share Endpoints (NO Customer Session Required) ----------------------------------

function buildShareAuthHeaders(accessToken) {
  const headers = {}
  if (accessToken && String(accessToken).trim()) {
    headers['X-Share-Access-Token'] = String(accessToken).trim()
  }
  return headers
}

export async function getPublicShare(token, { accessToken = '', signal, fetchImpl } = {}) {
  return requestJson(`/api/shares/${encodeURIComponent(token)}`, {
    method: 'GET',
    headers: buildShareAuthHeaders(accessToken),
    signal,
    fetchImpl,
  })
}

export async function unlockPublicShare(token, passcode, { signal, fetchImpl } = {}) {
  return requestJson(`/api/shares/${encodeURIComponent(token)}/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode: String(passcode ?? '').trim() }),
    signal,
    fetchImpl,
  })
}

export function buildPublicShareContentUrl(token, { download = false, accessToken = '' } = {}) {
  const params = new URLSearchParams()
  if (download) params.set('download', '1')
  if (accessToken && String(accessToken).trim()) {
    params.set('accessToken', String(accessToken).trim())
  }
  const qs = params.toString()
  const base = `/api/shares/${encodeURIComponent(token)}/content`
  return qs ? `${base}?${qs}` : base
}

export function buildPublicShareExportDocxUrl(token, { accessToken = '' } = {}) {
  const params = new URLSearchParams({ format: 'docx' })
  if (accessToken && String(accessToken).trim()) {
    params.set('accessToken', String(accessToken).trim())
  }
  return `/api/shares/${encodeURIComponent(token)}/export?${params.toString()}`
}

export async function fetchPublicShareContentBuffer(
  token,
  { accessToken = '', signal, fetchImpl } = {},
) {
  const fn = fetchImpl || (typeof fetch === 'function' ? fetch : null)
  if (!fn) throw new Error('当前环境不支持网络请求')
  const res = await fn(buildPublicShareContentUrl(token, { download: false }), {
    method: 'GET',
    credentials: 'same-origin',
    headers: buildShareAuthHeaders(accessToken),
    signal,
  })
  if (!res.ok) {
    const ct = res.headers?.get?.('content-type') || ''
    const isJson = ct.includes('application/json')
    const data = isJson ? await res.json().catch(() => null) : await res.text().catch(() => '')
    throw buildHttpError(res.status, isJson, data)
  }
  const contentType = res.headers?.get?.('content-type') || 'application/octet-stream'
  const buffer = await res.arrayBuffer()
  return { buffer, contentType }
}

export async function fetchPublicShareContentText(
  token,
  { accessToken = '', signal, fetchImpl } = {},
) {
  const { buffer, contentType } = await fetchPublicShareContentBuffer(token, {
    accessToken,
    signal,
    fetchImpl,
  })
  const text = new TextDecoder('utf-8').decode(buffer)
  return { text, contentType }
}

// ---- Billing, Monthly Tiers & Entitlements APIs (Graceful Multi-Endpoint Resolution) ---------------------

export async function fetchBillingMe(opts = {}) {
  try {
    return await requestJson('/api/container/v1/billing/me', {
      method: 'GET',
      signal: opts.signal,
      fetchImpl: opts.fetchImpl,
    })
  } catch (err) {
    if (err?.status !== 404 && err?.status !== 405) throw err
    return requestJson('/api/container/v1/billing/summary', {
      method: 'GET',
      signal: opts.signal,
      fetchImpl: opts.fetchImpl,
    })
  }
}

export async function fetchAccountEntitlements(opts = {}) {
  try {
    return await requestJson('/api/container/v1/entitlements', {
      method: 'GET',
      signal: opts.signal,
      fetchImpl: opts.fetchImpl,
    })
  } catch (err) {
    if (err?.status !== 404 && err?.status !== 405) throw err
    return requestJson('/api/container/v1/billing/plans', {
      method: 'GET',
      signal: opts.signal,
      fetchImpl: opts.fetchImpl,
    })
  }
}

export async function fetchBillingAndEntitlementsSnapshot(opts = {}) {
  const [billingRes, entitlementsRes] = await Promise.allSettled([
    fetchBillingMe(opts),
    fetchAccountEntitlements(opts),
  ])
  return {
    billing: billingRes.status === 'fulfilled' ? billingRes.value : null,
    entitlements: entitlementsRes.status === 'fulfilled' ? entitlementsRes.value : null,
    billingError: billingRes.status === 'rejected' ? billingRes.reason : null,
    entitlementsError: entitlementsRes.status === 'rejected' ? entitlementsRes.reason : null,
  }
}

export async function subscribeMonthlyTier(
  { planId, billingCycle = 'monthly', billingAccountId = undefined, simulated = false, idempotencyKey } = {},
  opts = {},
) {
  return requestJson('/api/container/v1/billing/subscriptions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      planId,
      billingCycle,
      ...(billingAccountId ? { billingAccountId } : {}),
      simulated: Boolean(simulated),
      idempotencyKey: idempotencyKey || makeIdempotencyKey('sub'),
    }),
    signal: opts.signal,
    fetchImpl: opts.fetchImpl,
  })
}

export function readStoredAutoFallback(storage = null) {
  const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null)
  if (!store?.getItem) return null
  try {
    const raw = store.getItem(AUTO_FALLBACK_STORAGE_KEY)
    if (raw === '1' || raw === 'true') return true
    if (raw === '0' || raw === 'false') return false
    return null
  } catch {
    return null
  }
}

export async function persistAutoBalanceFallback(enabled, opts = {}) {
  const val = Boolean(enabled)
  const store = opts.storage || (typeof localStorage !== 'undefined' ? localStorage : null)
  try {
    store?.setItem?.(AUTO_FALLBACK_STORAGE_KEY, val ? '1' : '0')
  } catch {
    // ignore storage restrictions
  }
  // Best-effort sync to billing preference endpoint when supported by host runtime
  if (opts.skipRemote !== true) {
    try {
      await requestJson('/api/container/v1/billing/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoBalanceFallback: val }),
        signal: opts.signal,
        fetchImpl: opts.fetchImpl,
      })
    } catch {
      // Runtime may not expose PATCH /billing/me yet; local persistence remains authoritative
    }
  }
  return { autoBalanceFallback: val }
}

// ---- Bidirectional User <-> Platform Threads (Module #20 v2 + v2.1) --------------------------------------

export async function listPlatformThreads(query = {}, opts = {}) {
  const params = new URLSearchParams()
  if (query.scope === 'mine' || query.scope === 'all') params.set('scope', query.scope)
  if (query.subject && String(query.subject).trim()) params.set('subject', String(query.subject).trim())
  if (query.kind && String(query.kind).trim()) params.set('kind', String(query.kind).trim())
  if (query.status && String(query.status).trim()) params.set('status', String(query.status).trim())
  if (query.projectId && String(query.projectId).trim()) {
    params.set('projectId', String(query.projectId).trim())
  }
  if (Number.isInteger(Number(query.limit)) && Number(query.limit) > 0) {
    params.set('limit', String(Math.min(100, Number(query.limit))))
  }
  if (Number.isInteger(Number(query.offset)) && Number(query.offset) >= 0) {
    params.set('offset', String(Number(query.offset)))
  }
  const qs = params.toString()
  const url = qs ? `/api/container/v1/threads?${qs}` : '/api/container/v1/threads'
  const res = await requestJson(url, {
    method: 'GET',
    signal: opts.signal,
    fetchImpl: opts.fetchImpl,
  })
  return {
    threads: Array.isArray(res?.threads) ? res.threads : [],
    unreadTotal: Math.max(0, Number(res?.unreadTotal ?? 0) || 0),
    pagination: {
      limit: Number(res?.pagination?.limit ?? 50) || 50,
      offset: Number(res?.pagination?.offset ?? 0) || 0,
      hasMore: Boolean(res?.pagination?.hasMore),
    },
  }
}

export async function createPlatformThread(payload = {}, opts = {}) {
  const body = {
    kind: payload.kind || 'feedback',
    title: String(payload.title ?? '').trim(),
    priority: payload.priority || 'medium',
    ...(payload.projectId ? { projectId: String(payload.projectId).trim() } : {}),
    ...(payload.subject ? { subject: String(payload.subject).trim() } : {}),
    ...(payload.body !== undefined ? { body: String(payload.body) } : {}),
    ...(Array.isArray(payload.richBlocks) && payload.richBlocks.length > 0
      ? { richBlocks: payload.richBlocks }
      : {}),
    ...(payload.authorRole ? { authorRole: payload.authorRole } : {}),
    ...(payload.authorName ? { authorName: String(payload.authorName).trim() } : {}),
    ...(payload.metadata && typeof payload.metadata === 'object'
      ? { metadata: payload.metadata }
      : {}),
    ...(payload.emitSignal !== undefined ? { emitSignal: Boolean(payload.emitSignal) } : {}),
    idempotencyKey: payload.idempotencyKey || makeIdempotencyKey('thr'),
  }
  const res = await requestJson('/api/container/v1/threads', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: opts.signal,
    fetchImpl: opts.fetchImpl,
  })
  return {
    ok: Boolean(res?.ok ?? true),
    thread: res?.thread || null,
    message: res?.message || null,
    signal: res?.signal || null,
    deduplicated: Boolean(res?.deduplicated),
  }
}

export async function getPlatformThread(threadId, query = {}, opts = {}) {
  const params = new URLSearchParams()
  if (Number.isInteger(Number(query.afterSeq)) && Number(query.afterSeq) >= 0) {
    params.set('afterSeq', String(Number(query.afterSeq)))
  }
  if (Number.isInteger(Number(query.limit)) && Number(query.limit) > 0) {
    params.set('limit', String(Math.min(200, Number(query.limit))))
  }
  if (query.markRead === true) {
    params.set('markRead', '1')
  }
  const qs = params.toString()
  const base = `/api/container/v1/threads/${encodeURIComponent(String(threadId))}/messages`
  const url = qs ? `${base}?${qs}` : base
  const res = await requestJson(url, {
    method: 'GET',
    signal: opts.signal,
    fetchImpl: opts.fetchImpl,
  })
  return {
    thread: res?.thread || null,
    messages: Array.isArray(res?.messages) ? res.messages : [],
    lastSeq: Math.max(0, Number(res?.lastSeq ?? 0) || 0),
    hasMore: Boolean(res?.hasMore),
  }
}

export async function postPlatformThreadMessage(threadId, payload = {}, opts = {}) {
  const body = {
    body: String(payload.body ?? ''),
    richBlocks: Array.isArray(payload.richBlocks) ? payload.richBlocks : [],
    ...(payload.authorRole ? { authorRole: payload.authorRole } : {}),
    ...(payload.authorName ? { authorName: String(payload.authorName).trim() } : {}),
    ...(payload.threadStatus ? { threadStatus: payload.threadStatus } : {}),
    ...(payload.requestIteration !== undefined
      ? { requestIteration: Boolean(payload.requestIteration) }
      : {}),
    ...(payload.emitSignal !== undefined ? { emitSignal: Boolean(payload.emitSignal) } : {}),
    idempotencyKey: payload.idempotencyKey || makeIdempotencyKey('tmg'),
  }
  const res = await requestJson(
    `/api/container/v1/threads/${encodeURIComponent(String(threadId))}/messages`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: opts.signal,
      fetchImpl: opts.fetchImpl,
    },
  )
  return {
    ok: Boolean(res?.ok ?? true),
    thread: res?.thread || null,
    message: res?.message || null,
    signal: res?.signal || null,
    deduplicated: Boolean(res?.deduplicated),
  }
}
