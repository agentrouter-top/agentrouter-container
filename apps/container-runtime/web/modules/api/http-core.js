// Core HTTP transport, error normalization, retry & abort helpers for Container Runtime Web UI.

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

export function buildApiError(status, isJson, data) {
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

export function createAbortError() {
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

export function pickRetryOpts(opts = {}) {
  if (!opts || typeof opts !== 'object') return {}
  return {
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.retries !== undefined ? { retries: opts.retries } : {}),
    ...(opts.retryDelaysMs ? { retryDelaysMs: opts.retryDelaysMs } : {}),
    ...(opts.sleepFn ? { sleepFn: opts.sleepFn } : {}),
  }
}
