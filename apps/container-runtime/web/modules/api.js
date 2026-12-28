// HTTP & SSE transport module for Warm Service Studio (Website 2).
// Strictly decoupled behind /api/container/v1/* endpoints.

import { normalizeRelativePath, sanitizePathSegment } from './folder-drop.js'
import {
  DEFAULT_MAX_BATCH_BYTES,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_UPLOAD_BATCH_SIZE,
  DEFAULT_UPLOAD_CONCURRENCY,
  isRetryableUploadError,
  resolveProjectUploadMeta,
  uploadFilesInBatches,
} from './resumable-uploader.js'

export function isSafeRedirectUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false
  if (rawUrl.startsWith('/') && !rawUrl.startsWith('//')) return true
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

export function generateIdempotencyKey(prefix = 'req') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
}

function extractExtraErrorDetails(data) {
  if (!data || typeof data !== 'object') return undefined
  const out = {}
  for (const [k, v] of Object.entries(data)) {
    if (k === 'error' || k === 'message') continue
    out[k] = v
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function buildApiError(status, isJson, data) {
  const rawErr = isJson && data ? data.error : null
  const errIsObj = Boolean(rawErr && typeof rawErr === 'object')
  const code = errIsObj
    ? rawErr.code || 'http_error'
    : typeof rawErr === 'string' && rawErr
      ? rawErr
      : 'http_error'
  const message =
    (errIsObj && rawErr.message) ||
    (isJson && typeof data?.message === 'string' && data.message) ||
    `请求失败 (${status})`
  const details = errIsObj
    ? rawErr.details ?? extractExtraErrorDetails(data)
    : isJson
      ? extractExtraErrorDetails(data)
      : undefined
  const err = new Error(message)
  err.status = status
  err.code = code
  err.error = code
  err.details = details
  if (details && typeof details === 'object') {
    if (details.activeCount !== undefined) err.activeCount = details.activeCount
    if (details.archivedCount !== undefined) err.archivedCount = details.archivedCount
    if (details.maxActiveProjects !== undefined) err.maxActiveProjects = details.maxActiveProjects
  }
  return err
}

export function parseContentDispositionFilename(headerValue, fallback = 'master-doc.docx') {
  const raw = String(headerValue || '').trim()
  if (!raw) return fallback
  const starMatch = raw.match(/filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i)
  if (starMatch && starMatch[1]) {
    try {
      const decoded = decodeURIComponent(starMatch[1].trim().replace(/^["']|["']$/g, ''))
      const clean = decoded.replace(/[/\\:*?"<>|\r\n]+/g, '_').trim()
      if (clean) return clean
    } catch {
      // fall through to plain filename
    }
  }
  const plainMatch = raw.match(/filename\s*=\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^;\r\n]+))/i)
  const candidate = (plainMatch?.[1] || plainMatch?.[2] || plainMatch?.[3] || '').trim()
  if (candidate) {
    const clean = candidate.replace(/[/\\:*?"<>|\r\n]+/g, '_').trim()
    if (clean) return clean
  }
  return fallback
}

export async function apiFetch(url, options = {}) {
  const res = await fetch(url, {
    credentials: 'same-origin',
    cache: 'no-store',
    ...options,
  })
  const contentType = res.headers.get('content-type') || ''
  const isJson = contentType.includes('application/json')
  const data = isJson ? await res.json() : await res.text()
  if (!res.ok) {
    throw buildApiError(res.status, isJson, data)
  }
  return data
}

const V5_RETRYABLE_STATUSES = new Set([408, 429, 502, 503, 504])
// Deterministic server business gates must fail fast without retrying in a loop.
const V5_NON_RETRYABLE_ERROR_CODES = new Set([
  'CONCURRENT_TURN_ACTIVE',
  'DAILY_QUOTA_EXCEEDED',
  'SITE_DAILY_BUDGET_REACHED',
])
const DEFAULT_V5_RETRY_DELAYS_MS = [400, 1200]

function isAbortError(err) {
  return Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'))
}

function createAbortError() {
  if (typeof DOMException === 'function') {
    return new DOMException('The operation was aborted.', 'AbortError')
  }
  const err = new Error('The operation was aborted.')
  err.name = 'AbortError'
  return err
}

function waitAbortable(ms, signal, sleepFn) {
  if (signal?.aborted) return Promise.reject(createAbortError())
  if (typeof sleepFn === 'function') {
    return Promise.resolve(sleepFn(ms)).then(() => {
      if (signal?.aborted) throw createAbortError()
    })
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(createAbortError())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

export function isRetryableApiError(err) {
  if (!err || isAbortError(err)) return false
  const rawCode =
    typeof err.code === 'string' && err.code.trim()
      ? err.code.trim()
      : typeof err.error === 'string' && err.error.trim()
        ? err.error.trim()
        : ''
  if (rawCode && V5_NON_RETRYABLE_ERROR_CODES.has(rawCode.toUpperCase())) {
    return false
  }
  const status = Number(err.status)
  if (Number.isFinite(status) && status > 0) {
    return V5_RETRYABLE_STATUSES.has(status)
  }
  return true
}

export async function apiFetchWithRetry(url, options = {}) {
  const {
    retries = 0,
    retryDelaysMs = DEFAULT_V5_RETRY_DELAYS_MS,
    sleepFn = null,
    signal,
    ...fetchOptions
  } = options || {}
  const maxRetries = Math.max(0, Math.min(Number(retries) || 0, 5))
  const delays =
    Array.isArray(retryDelaysMs) && retryDelaysMs.length > 0
      ? retryDelaysMs
      : DEFAULT_V5_RETRY_DELAYS_MS

  let attempt = 0
  while (true) {
    if (signal?.aborted) {
      throw createAbortError()
    }
    try {
      return await apiFetch(url, signal ? { ...fetchOptions, signal } : fetchOptions)
    } catch (err) {
      if (attempt >= maxRetries || !isRetryableApiError(err)) {
        throw err
      }
      const delayMs = Number(delays[Math.min(attempt, delays.length - 1)]) || 400
      attempt += 1
      await waitAbortable(delayMs, signal, sleepFn)
    }
  }
}

export async function getDefinition() {
  return apiFetch('/api/container/v1/definition')
}

export async function getMe() {
  return apiFetch('/api/container/v1/me')
}

export async function ensureGuestSession() {
  return apiFetch('/api/container/v1/auth/guest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
}

export async function loginLocalAccount(username, password) {
  return apiFetch('/api/container/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
}

export async function registerLocalAccount({ username, password, name, bindGuest = true }) {
  return apiFetch('/api/container/v1/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username,
      password,
      name: name || undefined,
      bindGuest,
    }),
  })
}

export async function createDevSession(subject, name) {
  return apiFetch('/api/container/v1/auth/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ subject, name: name || undefined }),
  })
}

export async function logout() {
  return apiFetch('/api/container/v1/auth/logout', { method: 'POST' })
}

export async function redeemInviteCode(code) {
  return apiFetch('/api/auth/redeem-invite', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: String(code || '').trim() }),
  })
}

export async function getCredits() {
  return apiFetch('/api/container/v1/credits')
}

export async function getBillingSummary() {
  return apiFetch('/api/container/v1/billing/summary')
}

export async function subscribeMonthlyPlan({
  planId,
  billingAccountId,
  simulated = false,
  idempotencyKey,
}) {
  return apiFetch('/api/container/v1/billing/subscriptions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      planId,
      ...(billingAccountId ? { billingAccountId } : {}),
      simulated: Boolean(simulated),
      idempotencyKey: idempotencyKey || generateIdempotencyKey('sub'),
    }),
  })
}

export async function createBillingOrganization({ name, switchContext = true }) {
  return apiFetch('/api/container/v1/billing/organizations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, switchContext }),
  })
}

export async function switchBillingContext(billingAccountId) {
  return apiFetch('/api/container/v1/billing/context', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ billingAccountId }),
  })
}

export async function listOrganizationMembers(orgId) {
  return apiFetch(`/api/container/v1/billing/organizations/${encodeURIComponent(orgId)}/members`)
}

export async function addOrganizationMember(
  orgId,
  { subject, displayName, role = 'member', monthlyTokenLimit = null },
) {
  return apiFetch(`/api/container/v1/billing/organizations/${encodeURIComponent(orgId)}/members`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      subject,
      ...(displayName ? { displayName } : {}),
      role,
      monthlyTokenLimit,
    }),
  })
}

export async function updateOrganizationMember(orgId, memberSubject, patch) {
  return apiFetch(
    `/api/container/v1/billing/organizations/${encodeURIComponent(orgId)}/members/${encodeURIComponent(memberSubject)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    },
  )
}

export async function getOrganizationUsage(orgId, period) {
  const qs = period ? `?period=${encodeURIComponent(period)}` : ''
  return apiFetch(`/api/container/v1/billing/organizations/${encodeURIComponent(orgId)}/usage${qs}`)
}

export async function topUpOrganization(
  orgId,
  { amountCredits, reason, simulated = true, idempotencyKey },
) {
  return apiFetch(`/api/container/v1/billing/organizations/${encodeURIComponent(orgId)}/topup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      amountCredits,
      ...(reason ? { reason } : {}),
      simulated,
      idempotencyKey: idempotencyKey || generateIdempotencyKey('org_topup'),
    }),
  })
}

export async function simulatedWalletTopUp({ amountCredits, billingAccountId, reason, idempotencyKey }) {
  return apiFetch('/api/container/v1/billing/topup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      amountCredits,
      ...(billingAccountId ? { billingAccountId } : {}),
      ...(reason ? { reason } : {}),
      idempotencyKey: idempotencyKey || generateIdempotencyKey('sim_topup'),
    }),
  })
}

export async function createTopUpOrder({ amountYuan, paymentType, idempotencyKey }) {
  return apiFetch('/api/container/v1/credits/topup-orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      amountYuan,
      paymentType,
      idempotencyKey: idempotencyKey || generateIdempotencyKey('epay_order'),
    }),
  })
}

export async function getTopUpOrder(orderId) {
  return apiFetch(`/api/container/v1/credits/topup-orders/${encodeURIComponent(orderId)}`)
}

export async function devSelfTopUp({ amountCredits, reason, idempotencyKey }) {
  return apiFetch('/api/container/v1/credits/topup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      amountCredits,
      reason: reason || 'Dev instant self top-up',
      idempotencyKey: idempotencyKey || generateIdempotencyKey('dev_topup'),
    }),
  })
}

export async function devSimulatedCheckout({ projectId, cardId, paymentMethod, idempotencyKey }) {
  return apiFetch('/api/container/v1/payments/dev-simulated/checkout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      projectId,
      cardId,
      paymentMethod: paymentMethod || 'wxpay',
      idempotencyKey: idempotencyKey || generateIdempotencyKey('devsim'),
    }),
  })
}

export async function listProjects() {
  return apiFetch('/api/container/v1/projects')
}

export async function createProject({
  title,
  workflowMode = 'direct',
  intakeData = {},
  mountedVaultProfileId,
  starterTemplate,
}) {
  return apiFetch('/api/container/v1/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title,
      workflowMode,
      intakeData,
      mountedVaultProfileId: mountedVaultProfileId || undefined,
      ...(starterTemplate ? { starterTemplate } : {}),
    }),
  })
}

export async function getProjectDetail(projectId) {
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}`)
}

export async function renameProject(projectId, title) {
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title }),
  })
}

export async function archiveProject(projectId) {
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/archive`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
}

export async function unarchiveProject(projectId) {
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/unarchive`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
}

export async function getProjectMasterDoc(projectId, { manifestPath } = {}) {
  const qs = manifestPath ? `?manifestPath=${encodeURIComponent(manifestPath)}` : ''
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/master-doc${qs}`)
}

export async function compileProjectMasterDoc(
  projectId,
  { manifestPath, saveToDeliverables = false } = {},
) {
  const payload = {
    ...(manifestPath ? { manifestPath } : {}),
    saveToDeliverables: Boolean(saveToDeliverables),
  }
  const res = await fetch(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/master-doc/compile`,
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
  )
  const contentType = res.headers?.get?.('content-type') || ''
  const isJson = contentType.includes('application/json')
  if (!res.ok) {
    const errData = isJson ? await res.json().catch(() => null) : await res.text().catch(() => '')
    throw buildApiError(res.status, isJson, errData)
  }
  const disposition = res.headers?.get?.('content-disposition') || ''
  const filename = parseContentDispositionFilename(disposition, 'master-doc.docx')
  const blob =
    typeof res.blob === 'function'
      ? await res.blob()
      : new Blob([await res.arrayBuffer()], {
          type:
            contentType ||
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        })
  return {
    blob,
    filename,
    contentType:
      contentType ||
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    size: Number(blob?.size || 0),
  }
}

export async function deleteProjectFile(projectId, fileId) {
  return apiFetch(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}`,
    { method: 'DELETE' },
  )
}

export async function importSharedFileToProject(projectId, spaceFileId) {
  return apiFetch(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/files/import-shared`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ spaceFileId }),
    },
  )
}

export async function listOperatorProjects(limit = 100) {
  return apiFetch(`/api/container/v1/operator/projects?limit=${encodeURIComponent(limit)}`)
}

export async function updateProjectReleaseMode(projectId, deliveryReleaseMode) {
  return apiFetch(
    `/api/container/v1/operator/projects/${encodeURIComponent(projectId)}/release-mode`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deliveryReleaseMode }),
    },
  )
}

export async function updateProjectCollaborationMode(projectId, mode) {
  return apiFetch(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/collaboration-mode`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
    },
  )
}

export async function publishOperatorRelease(projectId, payload) {
  return apiFetch(
    `/api/container/v1/operator/projects/${encodeURIComponent(projectId)}/publish-release`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
  )
}

export async function getProjectUsage(projectId) {
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/usage`)
}

export async function listProjectFiles(projectId) {
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/files`)
}

export async function instantCheckProjectFiles(projectId, items) {
  return apiFetch(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/files/instant-check`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: Array.isArray(items) ? items : [] }),
    },
  )
}

export async function presignProjectFile(projectId, fileOrMeta, prefix = null, options = {}) {
  const isPlainMeta =
    Boolean(fileOrMeta) &&
    typeof fileOrMeta === 'object' &&
    !('size' in fileOrMeta) &&
    ('filename' in fileOrMeta || 'bytes' in fileOrMeta)
  const mergedOptions = isPlainMeta
    ? {
        filename: fileOrMeta.filename,
        relativePath: fileOrMeta.relativePath,
        sha256: fileOrMeta.sha256,
        area: fileOrMeta.area,
        ...options,
      }
    : options
  const meta = resolveProjectUploadMeta(
    isPlainMeta
      ? {
          name: mergedOptions.filename,
          size: fileOrMeta.bytes,
          type: fileOrMeta.mimeType,
        }
      : fileOrMeta,
    prefix,
    mergedOptions,
  )
  const payload = {
    filename: meta.filename,
    relativePath: meta.relativePath,
    mimeType: meta.mimeType,
    bytes: meta.bytes,
    ...(mergedOptions.sha256 ? { sha256: String(mergedOptions.sha256).toLowerCase() } : {}),
    ...(mergedOptions.area ? { area: String(mergedOptions.area) } : {}),
    ...(mergedOptions.lifecycleBucket || mergedOptions.bucket
      ? { lifecycleBucket: String(mergedOptions.lifecycleBucket || mergedOptions.bucket) }
      : {}),
    ...(mergedOptions.collisionMode || mergedOptions.collision
      ? { collisionMode: String(mergedOptions.collisionMode || mergedOptions.collision) }
      : {}),
    ...(mergedOptions.replaceFileId ? { replaceFileId: String(mergedOptions.replaceFileId) } : {}),
  }
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/files/presign`, {
    method: 'POST',
    ...(mergedOptions.signal ? { signal: mergedOptions.signal } : {}),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
}

export async function completePresignedProjectFile(
  projectId,
  { uploadToken, sha256 } = {},
  options = {},
) {
  return apiFetch(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/files/presign/complete`,
    {
      method: 'POST',
      ...(options.signal ? { signal: options.signal } : {}),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        uploadToken: String(uploadToken || ''),
        ...(sha256 ? { sha256: String(sha256).toLowerCase() } : {}),
      }),
    },
  )
}

const VALID_INTAKE_NOTIFY_ENTRIES = new Set(['concierge_drop', 'drop', 'workspace'])

export async function notifyProjectIntake(
  projectId,
  { batchId, fileCount = 0, totalBytes = 0, entry = 'concierge_drop' } = {},
) {
  const safeBatchId = String(batchId || '').trim() || generateIdempotencyKey('intake')
  const safeFileCount = Math.max(0, Math.min(100_000, Math.floor(Number(fileCount) || 0)))
  const safeTotalBytes = Math.max(0, Math.floor(Number(totalBytes) || 0))
  const safeEntry = VALID_INTAKE_NOTIFY_ENTRIES.has(entry) ? entry : 'concierge_drop'
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/intake-notify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      batchId: safeBatchId,
      fileCount: safeFileCount,
      totalBytes: safeTotalBytes,
      entry: safeEntry,
    }),
  })
}

export async function uploadProjectFile(projectId, file, prefix = null, options = {}) {
  const { filename: safeName, relativePath: relPath, mimeType } = resolveProjectUploadMeta(
    file,
    prefix,
    options,
  )
  const headers = {
    'Content-Type': 'application/octet-stream',
    'X-Sandbox-Path': encodeURIComponent(relPath),
    'X-Sandbox-Filename': encodeURIComponent(safeName),
    'X-Sandbox-Mime-Type': mimeType,
  }
  if (options.area) {
    headers['X-Sandbox-Area'] = String(options.area)
  }
  if (options.lifecycleBucket || options.bucket) {
    headers['X-Sandbox-Bucket'] = String(options.lifecycleBucket || options.bucket)
  }
  if (options.collisionMode || options.collision) {
    headers['X-Sandbox-Collision'] = String(options.collisionMode || options.collision)
  }
  if (options.sha256) {
    headers['X-Sandbox-Sha256'] = String(options.sha256)
  }
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/files`, {
    method: 'POST',
    ...(options.signal ? { signal: options.signal } : {}),
    headers,
    body: file,
  })
}

export async function uploadProjectFiles(
  projectId,
  files,
  {
    prefix = null,
    batchSize = DEFAULT_UPLOAD_BATCH_SIZE,
    concurrency = DEFAULT_UPLOAD_CONCURRENCY,
    maxBatchBytes = DEFAULT_MAX_BATCH_BYTES,
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    enableInstantCheck = true,
    onFileStatus,
    onProgress,
  } = {},
) {
  return uploadFilesInBatches(
    files,
    (file, ctx) => uploadProjectFile(projectId, file, prefix, ctx?.sha256 ? { sha256: ctx.sha256 } : {}),
    {
      batchSize,
      concurrency,
      maxBatchBytes,
      maxFileBytes,
      generateLocalId: () => generateIdempotencyKey('up'),
      resolveFileMetaFn: (file) => resolveProjectUploadMeta(file, prefix),
      instantCheckFn: enableInstantCheck ? (items) => instantCheckProjectFiles(projectId, items) : null,
      onFileStatus,
      onProgress,
    },
  )
}

export async function uploadVoiceBlob(projectId, blob, mimeType) {
  const normalizedMime = (mimeType || blob.type || 'audio/webm').split(';')[0].trim() || 'audio/webm'
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/voice`, {
    method: 'POST',
    headers: {
      'Content-Type': normalizedMime,
      'X-Sandbox-Mime-Type': normalizedMime,
    },
    body: blob,
  })
}

export async function transcribeProjectVoice(
  projectId,
  audioBlob,
  { mimeType, filename, durationSec, signal } = {},
) {
  const rawMime = mimeType || audioBlob?.type || 'audio/webm'
  const normalizedMime = String(rawMime).split(';')[0].trim().toLowerCase() || 'audio/webm'
  const headers = {
    'Content-Type': normalizedMime,
    'X-Sandbox-Mime-Type': normalizedMime,
  }
  if (filename) {
    headers['X-Sandbox-Filename'] = encodeURIComponent(String(filename))
  }
  if (Number.isFinite(Number(durationSec)) && Number(durationSec) > 0) {
    headers['X-Voice-Duration-Sec'] = String(Math.ceil(Number(durationSec)))
  }
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/voice/transcribe`, {
    method: 'POST',
    ...(signal ? { signal } : {}),
    headers,
    body: audioBlob,
  })
}

export async function postProjectMessage(
  projectId,
  {
    body,
    format = 'plain',
    attachments = [],
    quote = undefined,
    previewContext = undefined,
    stagedAnnotationIds = undefined,
    stagedFileIds = undefined,
    collaborationMode = undefined,
    idempotencyKey,
  },
) {
  const cleanAnns = Array.isArray(stagedAnnotationIds) ? stagedAnnotationIds.filter(Boolean) : []
  const cleanFiles = Array.isArray(stagedFileIds) ? stagedFileIds.filter(Boolean) : []
  const validQuote =
    quote &&
    String(quote.fileId || '').trim() &&
    String(quote.filename || '').trim() &&
    String(quote.selectedText || '').trim()
      ? {
          fileId: String(quote.fileId).trim(),
          filename: String(quote.filename).trim(),
          selectedText: String(quote.selectedText).trim(),
          ...(String(quote.sectionTitle || '').trim()
            ? { sectionTitle: String(quote.sectionTitle).trim() }
            : {}),
          ...(quote.spaceScope ? { spaceScope: quote.spaceScope } : {}),
        }
      : undefined
  const ctxMeta = {}
  const ctxSource = previewContext && typeof previewContext === 'object' ? previewContext : null
  if (ctxSource) {
    if (String(ctxSource.previewProjectId || '').trim()) {
      ctxMeta.previewProjectId = String(ctxSource.previewProjectId).trim()
    }
    if (String(ctxSource.moduleId || '').trim()) {
      ctxMeta.moduleId = String(ctxSource.moduleId).trim()
    }
    if (String(ctxSource.modulePath || '').trim()) {
      ctxMeta.modulePath = String(ctxSource.modulePath).trim()
    }
    if (String(ctxSource.sectionTitle || '').trim()) {
      ctxMeta.sectionTitle = String(ctxSource.sectionTitle).trim()
    }
  }
  const cleanCollabMode =
    typeof collaborationMode === 'string' && collaborationMode.trim()
      ? collaborationMode.trim()
      : undefined
  if (cleanCollabMode) {
    ctxMeta.collaborationMode = cleanCollabMode
  }
  const hasCtxMeta = Object.keys(ctxMeta).length > 0
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      body,
      format,
      attachments,
      ...(validQuote ? { quote: validQuote } : {}),
      ...(cleanCollabMode ? { collaborationMode: cleanCollabMode } : {}),
      ...(hasCtxMeta ? { ...ctxMeta, meta: ctxMeta } : {}),
      ...(cleanAnns.length > 0 ? { stagedAnnotationIds: cleanAnns } : {}),
      ...(cleanFiles.length > 0 ? { stagedFileIds: cleanFiles } : {}),
      idempotencyKey: idempotencyKey || generateIdempotencyKey('msg'),
    }),
  })
}

export async function respondToCard(projectId, cardId, payload) {
  return apiFetch(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/cards/${encodeURIComponent(cardId)}/respond`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
  )
}

export async function purgeProject(projectId) {
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/purge`, {
    method: 'DELETE',
  })
}

export async function listVaultProfiles() {
  return apiFetch('/api/container/v1/vault/profiles')
}

export async function createVaultProfile({ name, profileType = 'default' }) {
  return apiFetch('/api/container/v1/vault/profiles', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, profileType }),
  })
}

export async function listVaultItems(profileId) {
  return apiFetch(`/api/container/v1/vault/items?profileId=${encodeURIComponent(profileId)}`)
}

export async function createVaultItem({ profileId, category, title, summary, content }) {
  return apiFetch('/api/container/v1/vault/items', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      profileId: profileId || undefined,
      category,
      title,
      summary: summary || undefined,
      content,
    }),
  })
}

export function buildFileDownloadUrl(projectId, fileId, { inline = false } = {}) {
  const base = `/api/container/v1/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/download`
  return inline ? `${base}?inline=1` : base
}

export function buildFilePreviewPdfUrl(projectId, fileId) {
  return `/api/container/v1/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/preview-pdf`
}

export function buildFileExportUrl(projectId, fileId, format = 'docx') {
  const base = `/api/container/v1/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/export`
  return `${base}?format=${encodeURIComponent(format)}`
}

export async function fetchFileArrayBuffer(projectId, fileId, opts = {}) {
  const res = await fetch(buildFileDownloadUrl(projectId, fileId), {
    credentials: 'same-origin',
    cache: 'no-cache',
    ...(opts?.signal ? { signal: opts.signal } : {}),
  })
  if (!res.ok) {
    throw new Error(`加载文件失败 (${res.status})`)
  }
  return res.arrayBuffer()
}

export async function fetchFilePreviewPdfArrayBuffer(projectId, fileId, opts = {}) {
  const res = await fetch(buildFilePreviewPdfUrl(projectId, fileId), {
    credentials: 'same-origin',
    cache: 'no-cache',
    ...(opts?.signal ? { signal: opts.signal } : {}),
  })
  if (!res.ok) {
    const contentType = res.headers?.get?.('content-type') || ''
    const isJson = contentType.includes('application/json')
    const data = isJson ? await res.json().catch(() => null) : await res.text().catch(() => '')
    throw buildApiError(res.status, isJson, data)
  }
  return res.arrayBuffer()
}

export async function fetchFileText(projectId, fileId, opts = {}) {
  const buf = await fetchFileArrayBuffer(projectId, fileId, opts)
  return new TextDecoder('utf-8').decode(buf)
}

// ---- Unified Workspace File Space Tree & Shared Spaces API ----

export async function getWorkspaceTree({ includeArchived = false } = {}) {
  const qs = includeArchived ? '?includeArchived=1' : ''
  return apiFetch(`/api/container/v1/workspace/tree${qs}`)
}

export async function getSharedSpaces() {
  return apiFetch('/api/container/v1/spaces/shared')
}

export async function uploadSharedFile(file, opts = {}) {
  const safeName = sanitizePathSegment(
    opts.filename || file?.uploadName || file?.name || 'shared-file.bin',
    'shared-file.bin',
  )
  const safePrefix = opts.prefix
    ? String(opts.prefix).replace(/^[/\\]+|[/\\]+$/g, '').replace(/\.\.+/g, '_')
    : ''
  const rawRelPath =
    opts.path ||
    file?.uploadRelativePath ||
    file?.relativePath ||
    (safePrefix ? `${safePrefix}/${safeName}` : safeName)
  const relPath = normalizeRelativePath(rawRelPath, safeName)
  const headers = {
    'Content-Type': 'application/octet-stream',
    'X-Space-Path': encodeURIComponent(relPath),
    'X-Space-Filename': encodeURIComponent(safeName),
    'X-Space-Mime-Type': file.type || 'application/octet-stream',
  }
  if (opts.description) {
    headers['X-Space-Description'] = encodeURIComponent(String(opts.description))
  }
  if (Array.isArray(opts.tags) && opts.tags.length > 0) {
    headers['X-Space-Tags'] = encodeURIComponent(opts.tags.join(','))
  }
  return apiFetch('/api/container/v1/spaces/shared/files', {
    method: 'POST',
    headers,
    body: file,
  })
}

export async function uploadSharedFiles(
  files,
  {
    prefix = null,
    batchSize = DEFAULT_UPLOAD_BATCH_SIZE,
    concurrency = DEFAULT_UPLOAD_CONCURRENCY,
    maxBatchBytes = DEFAULT_MAX_BATCH_BYTES,
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    onFileStatus,
    onProgress,
  } = {},
) {
  return uploadFilesInBatches(
    files,
    (file) => uploadSharedFile(file, { prefix }),
    {
      batchSize,
      concurrency,
      maxBatchBytes,
      maxFileBytes,
      generateLocalId: () => generateIdempotencyKey('shup'),
      onFileStatus,
      onProgress,
    },
  )
}

export async function deleteSharedFile(fileId) {
  return apiFetch(`/api/container/v1/spaces/shared/files/${encodeURIComponent(fileId)}`, {
    method: 'DELETE',
  })
}

export async function promoteProjectFileToShared(projectId, fileId, opts = {}) {
  return apiFetch(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/promote`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts),
    },
  )
}

export function sharedFileContentUrl(fileId, inline = false) {
  const base = `/api/container/v1/spaces/shared/files/${encodeURIComponent(fileId)}/content`
  return inline ? `${base}?inline=1` : base
}

export function sharedFileExportUrl(fileId, format = 'docx') {
  const base = `/api/container/v1/spaces/shared/files/${encodeURIComponent(fileId)}/export`
  return `${base}?format=${encodeURIComponent(format)}`
}

export async function fetchSharedFileArrayBuffer(fileId) {
  const res = await fetch(sharedFileContentUrl(fileId, true), {
    credentials: 'same-origin',
  })
  if (!res.ok) {
    throw new Error(`加载共享空间文件失败 (${res.status})`)
  }
  return res.arrayBuffer()
}

export async function fetchSharedFileText(fileId) {
  const buf = await fetchSharedFileArrayBuffer(fileId)
  return new TextDecoder('utf-8').decode(buf)
}

// ---- Project Annotations & Working-Draft Persistence ----

export async function listAnnotations(projectId, { targetId, status, batchId } = {}) {
  const qs = new URLSearchParams()
  if (targetId) qs.set('targetId', targetId)
  if (status) qs.set('status', status)
  if (batchId) qs.set('batchId', batchId)
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/annotations${suffix}`)
}

export async function createAnnotation(projectId, { anchor, presetId, comment, metadata }) {
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/annotations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      anchor,
      presetId,
      ...(comment !== undefined ? { comment } : {}),
      ...(metadata ? { metadata } : {}),
    }),
  })
}

export async function createAnnotationBatch(projectId, { items, summary }) {
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/annotations/batch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      items,
      ...(summary ? { summary } : {}),
    }),
  })
}

export async function updateAnnotation(projectId, annotationId, patch) {
  return apiFetch(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/annotations/${encodeURIComponent(annotationId)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    },
  )
}

export async function saveDraftFile(
  projectId,
  fileId,
  { content, expectedSha256, createWorkingCopy = true },
) {
  return apiFetch(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content,
        ...(expectedSha256 ? { expectedSha256 } : {}),
        createWorkingCopy: Boolean(createWorkingCopy),
      }),
    },
  )
}

export async function getProjectEvents(projectId, afterSeq = 0, limit = 100, opts = {}) {
  const qs = new URLSearchParams()
  const beforeSeq = Number(opts?.beforeSeq)
  if (Number.isFinite(beforeSeq) && beforeSeq > 0) {
    qs.set('beforeSeq', String(Math.floor(beforeSeq)))
    qs.set('limit', String(Math.max(1, Math.min(500, Number(limit) || 100))))
  } else {
    qs.set('afterSeq', String(Math.max(0, Number(afterSeq) || 0)))
    qs.set('limit', String(Math.max(1, Math.min(200, Number(limit) || 100))))
  }
  return apiFetch(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/events?${qs.toString()}`,
  )
}

export const SSE_RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 15000, 30000]

export function computeReconnectDelayMs(attempt = 0, randomFn = Math.random) {
  const idx = Math.min(Math.max(0, Math.floor(Number(attempt) || 0)), SSE_RECONNECT_DELAYS_MS.length - 1)
  const base = SSE_RECONNECT_DELAYS_MS[idx]
  const rawRand = typeof randomFn === 'function' ? Number(randomFn()) : 0.5
  const r = Number.isFinite(rawRand) ? Math.min(1, Math.max(0, rawRand)) : 0.5
  return Math.min(30000, Math.round(base * (0.85 + 0.15 * r)))
}

export function connectProjectSse(
  projectId,
  afterSeq,
  {
    onEvent,
    onSseSynced,
    onStudioStatus,
    onUsageStatus,
    onAnnotationEvent,
    onCanvasFocus,
    onArtifactUpserted,
    onArtifactArchived,
    onMeetingSessionUpdated,
    onMeetingChunkTranscribed,
    onMeetingSessionFinalized,
    onServerHello,
    onServerRestarting,
    onStatusChange,
    onError,
    EventSourceImpl,
    randomFn,
  } = {},
) {
  const ES = EventSourceImpl || globalThis.EventSource
  let currentCursor = Math.max(0, Number(afterSeq) || 0)
  let reconnectAttempt = 0
  let gracefulRestartRetriesLeft = 0
  let hadDisconnect = false
  let reconnectTimer = null
  let closed = false
  let es = null
  let status = 'connecting'

  function computeJitterMs(maxMs = 150) {
    const rawRand = typeof randomFn === 'function' ? Number(randomFn()) : Math.random()
    const r = Number.isFinite(rawRand) ? Math.min(1, Math.max(0, rawRand)) : 0.5
    return Math.round(r * maxMs)
  }

  function setStatus(nextStatus, meta = {}) {
    status = nextStatus
    onStatusChange?.(nextStatus, { cursor: currentCursor, ...meta })
  }

  function openStream({ silent = false } = {}) {
    if (closed || !ES) return
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (es) {
      try {
        es.close()
      } catch {
        // ignore
      }
      es = null
    }

    const url = `/api/container/v1/projects/${encodeURIComponent(projectId)}/events/stream?cursor=${currentCursor}&afterSeq=${currentCursor}`
    if (!silent) {
      setStatus(reconnectAttempt > 0 ? 'reconnecting' : 'connecting', { attempt: reconnectAttempt })
    }
    const instance = new ES(url)
    es = instance

    instance.onopen = () => {
      if (closed || es !== instance) return
      const recovered = hadDisconnect
      hadDisconnect = false
      reconnectAttempt = 0
      gracefulRestartRetriesLeft = 0
      setStatus('connected', { attempt: 0, recovered })
    }

    instance.addEventListener('server_hello', (msg) => {
      if (closed || es !== instance) return
      try {
        const data = JSON.parse(msg.data)
        gracefulRestartRetriesLeft = 0
        onServerHello?.(data)
      } catch {
        // ignore malformed frames
      }
    })

    instance.addEventListener('server_restarting', (msg) => {
      if (closed || es !== instance) return
      let data = {}
      try {
        data = JSON.parse(msg.data) || {}
      } catch {
        data = {}
      }
      onServerRestarting?.(data)
      const rawRetry = Number(data?.retryMs)
      const baseRetryMs = Number.isFinite(rawRetry)
        ? Math.min(2000, Math.max(150, Math.round(rawRetry)))
        : 300
      const delayMs = baseRetryMs + computeJitterMs(150)
      gracefulRestartRetriesLeft = 3
      try {
        instance.close()
      } catch {
        // ignore
      }
      if (es === instance) {
        es = null
      }
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
      }
      // Zero-flash silent handover: do NOT set hadDisconnect=true or emit 'reconnecting' yet
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null
        if (!closed) {
          openStream({ silent: true })
        }
      }, delayMs)
    })

    instance.addEventListener('project_event', (msg) => {
      if (closed || es !== instance) return
      try {
        const evt = JSON.parse(msg.data)
        if (typeof evt?.seq === 'number' && evt.seq > currentCursor) {
          currentCursor = evt.seq
        }
        reconnectAttempt = 0
        gracefulRestartRetriesLeft = 0
        if (status !== 'connected') {
          const recovered = hadDisconnect
          hadDisconnect = false
          setStatus('connected', { attempt: 0, recovered })
        }
        onEvent?.(evt)
      } catch {
        // ignore malformed frames
      }
    })

    instance.addEventListener('sse_synced', (msg) => {
      if (closed || es !== instance) return
      let data = {}
      try {
        data = JSON.parse(msg.data) || {}
      } catch {
        data = {}
      }
      const syncedSeq = Number(data?.lastSeq)
      if (Number.isFinite(syncedSeq) && syncedSeq > currentCursor) {
        currentCursor = syncedSeq
      }
      reconnectAttempt = 0
      gracefulRestartRetriesLeft = 0
      if (status !== 'connected') {
        const recovered = hadDisconnect
        hadDisconnect = false
        setStatus('connected', { attempt: 0, recovered })
      }
      onSseSynced?.(data)
    })

    instance.addEventListener('studio_status', (msg) => {
      if (closed || es !== instance) return
      try {
        const data = JSON.parse(msg.data)
        onStudioStatus?.(data)
      } catch {
        // ignore malformed frames
      }
    })

    instance.addEventListener('usage_status', (msg) => {
      if (closed || es !== instance) return
      try {
        const data = JSON.parse(msg.data)
        onUsageStatus?.(data)
      } catch {
        // ignore malformed frames
      }
    })

    instance.addEventListener('annotation_event', (msg) => {
      if (closed || es !== instance) return
      try {
        const data = JSON.parse(msg.data)
        onAnnotationEvent?.(data)
      } catch {
        // ignore malformed frames
      }
    })

    instance.addEventListener('canvas_focus', (msg) => {
      if (closed || es !== instance) return
      try {
        const data = JSON.parse(msg.data)
        onCanvasFocus?.(data)
      } catch {
        // ignore malformed frames
      }
    })

    instance.addEventListener('artifact_upserted', (msg) => {
      if (closed || es !== instance) return
      try {
        const data = JSON.parse(msg.data)
        onArtifactUpserted?.(data)
      } catch {
        // ignore malformed frames
      }
    })

    instance.addEventListener('artifact_archived', (msg) => {
      if (closed || es !== instance) return
      try {
        const data = JSON.parse(msg.data)
        onArtifactArchived?.(data)
      } catch {
        // ignore malformed frames
      }
    })

    instance.addEventListener('meeting_session_updated', (msg) => {
      if (closed || es !== instance) return
      try {
        onMeetingSessionUpdated?.(JSON.parse(msg.data))
      } catch {
        // ignore malformed frames
      }
    })

    instance.addEventListener('meeting_chunk_transcribed', (msg) => {
      if (closed || es !== instance) return
      try {
        onMeetingChunkTranscribed?.(JSON.parse(msg.data))
      } catch {
        // ignore malformed frames
      }
    })

    instance.addEventListener('meeting_session_finalized', (msg) => {
      if (closed || es !== instance) return
      try {
        onMeetingSessionFinalized?.(JSON.parse(msg.data))
      } catch {
        // ignore malformed frames
      }
    })

    instance.onerror = (err) => {
      if (closed || es !== instance) return
      try {
        instance.close()
      } catch {
        // ignore
      }
      if (es === instance) {
        es = null
      }
      if (gracefulRestartRetriesLeft > 0) {
        gracefulRestartRetriesLeft -= 1
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null
          if (!closed) {
            openStream({ silent: true })
          }
        }, 400)
        return
      }
      hadDisconnect = true
      const delayMs = computeReconnectDelayMs(reconnectAttempt, randomFn)
      const nextRetryAt = Date.now() + delayMs
      reconnectAttempt += 1
      setStatus('reconnecting', { attempt: reconnectAttempt, delayMs, nextRetryAt })
      onError?.(err, { attempt: reconnectAttempt, delayMs, nextRetryAt, cursor: currentCursor })
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null
        if (!closed) {
          openStream()
        }
      }, delayMs)
    }
  }

  openStream()

  const close = () => {
    closed = true
    gracefulRestartRetriesLeft = 0
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (es) {
      try {
        es.close()
      } catch {
        // ignore
      }
      es = null
    }
    setStatus('closed', { attempt: reconnectAttempt })
  }
  close.isClosed = () => closed || (!es && !reconnectTimer)
  close.getCursor = () => currentCursor
  close.getStatus = () => status
  close.updateCursor = (seq) => {
    const n = Number(seq)
    if (Number.isFinite(n) && n > currentCursor) {
      currentCursor = n
    }
  }
  close.reconnectNow = () => {
    if (closed) return
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    gracefulRestartRetriesLeft = 0
    reconnectAttempt = 0
    openStream()
  }
  return close
}

// ============================================================================
// XuZhang V5 Shared Client API Surface (V5_MODULE_CONTRACTS.md §7)
// Clean error handling + AbortSignal + opt-in transient retry support.
// ============================================================================

function pickRetryOpts(opts = {}) {
  if (!opts || typeof opts !== 'object') return {}
  return {
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.retries !== undefined ? { retries: opts.retries } : {}),
    ...(opts.retryDelaysMs ? { retryDelaysMs: opts.retryDelaysMs } : {}),
    ...(opts.sleepFn ? { sleepFn: opts.sleepFn } : {}),
  }
}

function resolvePersonalSpaceUploadMeta(file, opts = {}) {
  const safeName = sanitizePathSegment(
    opts.filename || file?.uploadName || file?.name || 'upload.bin',
    'upload.bin',
  )
  const safePrefix = opts.prefix
    ? String(opts.prefix).replace(/^[/\\]+|[/\\]+$/g, '').replace(/\.\.+/g, '_')
    : ''
  const rawRelPath =
    opts.path ||
    opts.relativePath ||
    file?.uploadRelativePath ||
    file?.relativePath ||
    file?.webkitRelativePath ||
    (safePrefix ? `${safePrefix}/${safeName}` : safeName)
  const relativePath = normalizeRelativePath(
    safePrefix && !rawRelPath.startsWith(`${safePrefix}/`) && !opts.path && !opts.relativePath
      ? `${safePrefix}/${rawRelPath}`
      : rawRelPath,
    safeName,
  )
  return {
    filename: safeName,
    relativePath,
    bytes: Math.max(0, Number(file?.size) || 0),
    mimeType: file?.type || 'application/octet-stream',
  }
}

// ---- Personal Material Space (个人资料空间) ----

export async function listPersonalSpaceFiles(opts = {}) {
  return apiFetchWithRetry('/api/personal-space/files', pickRetryOpts(opts))
}

export async function uploadPersonalSpaceFile(file, opts = {}) {
  const meta = resolvePersonalSpaceUploadMeta(file, opts)
  const headers = {
    'Content-Type': 'application/octet-stream',
    'X-Space-Path': encodeURIComponent(meta.relativePath),
    'X-Space-Filename': encodeURIComponent(meta.filename),
    'X-Space-Mime-Type': meta.mimeType,
  }
  if (opts.description) {
    headers['X-Space-Description'] = encodeURIComponent(String(opts.description))
  }
  if (Array.isArray(opts.tags) && opts.tags.length > 0) {
    headers['X-Space-Tags'] = encodeURIComponent(opts.tags.join(','))
  }
  return apiFetchWithRetry('/api/personal-space/upload', {
    method: 'POST',
    headers,
    body: file,
    ...pickRetryOpts(opts),
  })
}

export async function uploadPersonalSpaceFiles(
  files,
  {
    prefix = null,
    description = undefined,
    tags = undefined,
    multipart = false,
    batchSize = DEFAULT_UPLOAD_BATCH_SIZE,
    concurrency = DEFAULT_UPLOAD_CONCURRENCY,
    maxBatchBytes = DEFAULT_MAX_BATCH_BYTES,
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    maxRetries = 2,
    retryDelaysMs = undefined,
    sleepFn = undefined,
    signal = undefined,
    onFileStatus,
    onProgress,
  } = {},
) {
  const list = Array.from(files || []).filter(Boolean)
  if (signal?.aborted) {
    throw createAbortError()
  }

  if (multipart && typeof FormData === 'function') {
    const formData = new FormData()
    for (const file of list) {
      const meta = resolvePersonalSpaceUploadMeta(file, { prefix })
      formData.append('files', file, meta.filename)
      formData.append('relativePaths', meta.relativePath)
    }
    if (description) formData.append('description', String(description))
    if (Array.isArray(tags) && tags.length > 0) formData.append('tags', tags.join(','))
    const res = await apiFetchWithRetry('/api/personal-space/upload', {
      method: 'POST',
      body: formData,
      signal,
      retries: maxRetries,
      retryDelaysMs,
      sleepFn,
    })
    const uploaded = Array.isArray(res?.uploaded) ? res.uploaded : res?.file ? [res.file] : []
    const errors = (Array.isArray(res?.errors) ? res.errors : []).map((errItem, idx) => ({
      id: generateIdempotencyKey('ps_err'),
      index: idx,
      path: String(errItem?.path || ''),
      filename: String(errItem?.path || '').split('/').pop() || '未知文件',
      bytes: Number(errItem?.bytes || 0),
      code: String(errItem?.code || 'upload_failed'),
      message: String(errItem?.message || '上传失败'),
      retryable: errItem?.code !== 'file_too_large' && errItem?.code !== 'payload_too_large',
    }))
    return {
      file: uploaded[0] || null,
      uploaded,
      errors,
      total: list.length,
      totalFiles: Number(res?.totalFiles ?? uploaded.length),
      batches: 1,
    }
  }

  const result = await uploadFilesInBatches(
    list,
    (file) => {
      if (signal?.aborted) {
        return Promise.reject(createAbortError())
      }
      return uploadPersonalSpaceFile(file, {
        prefix,
        description,
        tags,
        signal,
      })
    },
    {
      batchSize,
      concurrency,
      maxBatchBytes,
      maxFileBytes,
      maxRetries,
      retryDelaysMs,
      ...(sleepFn ? { sleepFn } : {}),
      generateLocalId: () => generateIdempotencyKey('psup'),
      resolveFileMetaFn: (file) => resolvePersonalSpaceUploadMeta(file, { prefix }),
      onFileStatus,
      onProgress,
    },
  )

  const normalizedErrors = (Array.isArray(result.errors) ? result.errors : []).map((item) => {
    const meta = resolvePersonalSpaceUploadMeta(item.file, { prefix })
    return {
      ...item,
      id: generateIdempotencyKey('ps_err'),
      filename: meta.filename,
      path: meta.relativePath,
      bytes: meta.bytes,
      code: String(item?.error?.code || (item?.error?.status === 413 ? 'file_too_large' : 'upload_failed')),
      retryable: isRetryableUploadError(item?.error),
    }
  })

  return {
    ...result,
    file: result.uploaded[0] || null,
    errors: normalizedErrors,
  }
}

export async function deletePersonalSpaceFile(fileId, opts = {}) {
  return apiFetchWithRetry(`/api/personal-space/files/${encodeURIComponent(fileId)}`, {
    method: 'DELETE',
    ...pickRetryOpts(opts),
  })
}

export function buildPersonalSpaceContentUrl(fileId, { download = false } = {}) {
  const base = `/api/personal-space/files/${encodeURIComponent(fileId)}/content`
  return download ? `${base}?download=1` : base
}

export function buildPersonalSpacePreviewPdfUrl(fileId) {
  return `/api/personal-space/files/${encodeURIComponent(fileId)}/preview-pdf`
}

export async function fetchPersonalSpaceFileArrayBuffer(fileId, opts = {}) {
  const res = await fetch(buildPersonalSpaceContentUrl(fileId), {
    credentials: 'same-origin',
    ...(opts?.signal ? { signal: opts.signal } : {}),
  })
  if (!res.ok) {
    throw buildApiError(res.status, false, `加载个人空间文件失败 (${res.status})`)
  }
  return res.arrayBuffer()
}

export async function fetchPersonalSpacePreviewPdfArrayBuffer(fileId, opts = {}) {
  const res = await fetch(buildPersonalSpacePreviewPdfUrl(fileId), {
    credentials: 'same-origin',
    ...(opts?.signal ? { signal: opts.signal } : {}),
  })
  if (!res.ok) {
    const contentType = res.headers?.get?.('content-type') || ''
    const isJson = contentType.includes('application/json')
    const data = isJson ? await res.json().catch(() => null) : await res.text().catch(() => '')
    throw buildApiError(res.status, isJson, data)
  }
  return res.arrayBuffer()
}

export async function fetchPersonalSpaceFileText(fileId, opts = {}) {
  const buf = await fetchPersonalSpaceFileArrayBuffer(fileId, opts)
  return new TextDecoder('utf-8').decode(buf)
}

export async function linkPersonalSpaceFileToProject(projectId, spaceFileId, opts = {}) {
  return apiFetchWithRetry(`/api/projects/${encodeURIComponent(projectId)}/files/import-shared`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ spaceFileId }),
    ...pickRetryOpts(opts),
  })
}

// ---- Engineering Repo README, Versions & Zero-File Creation ----

export async function listEngineeringRepos(opts = {}) {
  const res = await apiFetchWithRetry('/api/projects', pickRetryOpts(opts))
  const rawList = Array.isArray(res?.projects) ? res.projects : []
  const projects = rawList.map((proj) => ({
    ...proj,
    fileCount: Number.isFinite(Number(proj?.fileCount)) ? Math.max(0, Number(proj.fileCount)) : 0,
    hasReadme: Boolean(proj?.hasReadme),
    latestVersion: typeof proj?.latestVersion === 'string' && proj.latestVersion ? proj.latestVersion : 'v0.1',
    primaryDocFileId: proj?.primaryDocFileId || null,
    primaryDocFilename: proj?.primaryDocFilename || null,
  }))
  return {
    ...res,
    projects,
  }
}

export async function createZeroFileProject(
  {
    title,
    description,
    initialPrompt,
    workflowMode = 'direct',
    intakeData = {},
    mountedVaultProfileId,
  } = {},
  opts = {},
) {
  const cleanTitle = String(title || '').trim() || '未命名项目'
  return apiFetchWithRetry('/api/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: cleanTitle,
      ...(description && String(description).trim()
        ? { description: String(description).trim() }
        : {}),
      ...(initialPrompt && String(initialPrompt).trim()
        ? { initialPrompt: String(initialPrompt).trim() }
        : {}),
      zeroFile: true,
      workflowMode,
      intakeData: {
        entry: 'zero_file',
        ...(intakeData && typeof intakeData === 'object' ? intakeData : {}),
      },
      ...(mountedVaultProfileId ? { mountedVaultProfileId } : {}),
    }),
    ...pickRetryOpts(opts),
  })
}

export async function getProjectReadme(projectId, opts = {}) {
  return apiFetchWithRetry(
    `/api/projects/${encodeURIComponent(projectId)}/readme`,
    pickRetryOpts(opts),
  )
}

export async function updateProjectReadme(projectId, body = {}, opts = {}) {
  const payload = {
    markdown: String(body?.markdown ?? ''),
    ...(body?.version ? { version: String(body.version) } : {}),
    ...(body?.summary ? { summary: String(body.summary) } : {}),
    ...(body?.createSnapshot !== undefined
      ? { createSnapshot: Boolean(body.createSnapshot) }
      : {}),
  }
  return apiFetchWithRetry(`/api/projects/${encodeURIComponent(projectId)}/readme`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    ...pickRetryOpts(opts),
  })
}

export async function getProjectVersions(projectId, opts = {}) {
  return apiFetchWithRetry(
    `/api/projects/${encodeURIComponent(projectId)}/versions`,
    pickRetryOpts(opts),
  )
}

export async function getProjectVersionDiff(
  projectId,
  versionId,
  compareToOrOpts = undefined,
  maybeOpts = {},
) {
  const isOptsObj = Boolean(compareToOrOpts && typeof compareToOrOpts === 'object')
  const compareTo = isOptsObj ? compareToOrOpts.compareTo : compareToOrOpts
  const opts = isOptsObj ? compareToOrOpts : maybeOpts
  const qs = compareTo ? `?compareTo=${encodeURIComponent(String(compareTo))}` : ''
  return apiFetchWithRetry(
    `/api/projects/${encodeURIComponent(projectId)}/versions/${encodeURIComponent(versionId)}/diff${qs}`,
    pickRetryOpts(opts),
  )
}

export async function restoreProjectVersion(projectId, versionId, opts = {}) {
  return apiFetchWithRetry(
    `/api/projects/${encodeURIComponent(projectId)}/versions/${encodeURIComponent(versionId)}/restore`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      ...pickRetryOpts(opts),
    },
  )
}

// ---- Feedback & Inline 1-5 Experience Rating ----

export async function submitExperienceRating(
  { projectId, rating, comment, trigger = 'milestone_idle', idempotencyKey } = {},
  opts = {},
) {
  const numericRating = Number(rating)
  if (!Number.isInteger(numericRating) || numericRating < 1 || numericRating > 5) {
    const err = new Error('评分必须为 1 到 5 的整数')
    err.status = 400
    err.code = 'invalid_rating'
    err.error = 'invalid_rating'
    throw err
  }
  const cleanComment = typeof comment === 'string' ? comment.trim() : ''
  return apiFetchWithRetry('/api/feedback/rating', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...(projectId ? { projectId } : {}),
      rating: numericRating,
      ...(cleanComment ? { comment: cleanComment } : {}),
      ...(trigger ? { trigger } : {}),
      idempotencyKey: idempotencyKey || generateIdempotencyKey('rate'),
    }),
    ...pickRetryOpts(opts),
  })
}

export async function submitUserFeedback(
  {
    projectId,
    category = 'ux_friction',
    severity = 'medium',
    summary,
    suggestedFix,
    context,
    rating,
    idempotencyKey,
  } = {},
  opts = {},
) {
  const cleanSummary = String(summary || '').trim()
  if (!cleanSummary) {
    const err = new Error('请填写反馈摘要')
    err.status = 400
    err.code = 'invalid_feedback_summary'
    err.error = 'invalid_feedback_summary'
    throw err
  }
  const body = {
    ...(projectId ? { projectId } : {}),
    category,
    severity,
    summary: cleanSummary,
    ...(suggestedFix && String(suggestedFix).trim()
      ? { suggestedFix: String(suggestedFix).trim() }
      : {}),
    ...(context !== undefined ? { context } : {}),
    ...(rating !== undefined && rating !== null ? { rating: Number(rating) } : {}),
    idempotencyKey: idempotencyKey || generateIdempotencyKey('fbk'),
  }
  return apiFetchWithRetry('/api/feedback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    ...pickRetryOpts(opts),
  })
}

export async function listFeedbackInbox(query = {}, opts = {}) {
  const qs = new URLSearchParams()
  const fields = ['limit', 'offset', 'category', 'source', 'severity', 'projectId', 'minRating', 'maxRating']
  for (const key of fields) {
    const val = query?.[key]
    if (val !== undefined && val !== null && val !== '') {
      qs.set(key, String(val))
    }
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  return apiFetchWithRetry(`/api/feedback${suffix}`, pickRetryOpts(opts))
}

export * from './api-tree-crud.js'
export * from '../features/v5-meetings/api-meetings.js'
