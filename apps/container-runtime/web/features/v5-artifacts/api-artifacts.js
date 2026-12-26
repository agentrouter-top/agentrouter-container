// HTTP client & declarative defaults for XuZhang V5 Multi-App Artifact Substrate (`v5-artifacts`).
// Matches SPEC.md Pillars 1, 5 & 6 endpoints verbatim (customer artifacts, shares, ZIP pack & public guest shares).

export const DEFAULT_ARTIFACT_SUBSTRATE_CONFIG = Object.freeze({
  enabled: true,
  categories: Object.freeze([
    Object.freeze({
      id: 'design_draft',
      label: 'HTML 设计稿',
      shortLabel: '设计稿',
      accentTone: 'glacier',
      defaultIncludeInPack: false,
      displayOrder: 10,
    }),
    Object.freeze({
      id: 'official',
      label: '正式正件',
      shortLabel: '正件',
      accentTone: 'indigo',
      defaultIncludeInPack: true,
      displayOrder: 20,
    }),
    Object.freeze({
      id: 'companion',
      label: '个人辅助',
      shortLabel: '辅助',
      accentTone: 'neutral',
      defaultIncludeInPack: false,
      displayOrder: 30,
    }),
  ]),
  packPolicy: Object.freeze({
    defaultKind: 'official',
    maxFiles: 100,
    maxTotalBytes: 209_715_200,
    includeCategorySubfoldersWhenAll: true,
    filenameTemplate: '{projectTitle}-正式正件-{date}.zip',
  }),
  sharePolicy: Object.freeze({
    enabled: true,
    defaultVersionMode: 'live_head',
    allowLiveHead: true,
    allowLockedSnapshot: true,
    defaultAllowDownload: true,
    defaultExpiresDays: 30,
    maxExpiresDays: 365,
    allowNeverExpire: true,
    allowPackShare: true,
    allowHtmlDraftShare: true,
    requirePasscode: false,
  }),
  htmlSandboxPolicy: Object.freeze({
    enabled: true,
    maxHtmlBytes: 2_097_152,
    allowSelectionBridge: true,
    maxChoicePayloadBytes: 2048,
  }),
})

export function resolveArtifactSubstrateConfig(rawConfig = null) {
  if (!rawConfig || typeof rawConfig !== 'object') {
    return DEFAULT_ARTIFACT_SUBSTRATE_CONFIG
  }
  const categories =
    Array.isArray(rawConfig.categories) && rawConfig.categories.length > 0
      ? [...rawConfig.categories].sort(
          (a, b) => (Number(a?.displayOrder) || 100) - (Number(b?.displayOrder) || 100),
        )
      : DEFAULT_ARTIFACT_SUBSTRATE_CONFIG.categories
  return {
    enabled: rawConfig.enabled !== false,
    categories,
    packPolicy: {
      ...DEFAULT_ARTIFACT_SUBSTRATE_CONFIG.packPolicy,
      ...(rawConfig.packPolicy && typeof rawConfig.packPolicy === 'object' ? rawConfig.packPolicy : {}),
    },
    sharePolicy: {
      ...DEFAULT_ARTIFACT_SUBSTRATE_CONFIG.sharePolicy,
      ...(rawConfig.sharePolicy && typeof rawConfig.sharePolicy === 'object' ? rawConfig.sharePolicy : {}),
    },
    htmlSandboxPolicy: {
      ...DEFAULT_ARTIFACT_SUBSTRATE_CONFIG.htmlSandboxPolicy,
      ...(rawConfig.htmlSandboxPolicy && typeof rawConfig.htmlSandboxPolicy === 'object'
        ? rawConfig.htmlSandboxPolicy
        : {}),
    },
  }
}

function buildHttpError(status, isJson, data, headers = null) {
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
  const retryHeader = headers?.get?.('retry-after')
  const retryBody = errObj?.details?.retryAfterSeconds ?? data?.retryAfterSeconds
  const parsedRetry = Number(retryHeader || retryBody)
  if (Number.isFinite(parsedRetry) && parsedRetry > 0) {
    err.retryAfterSeconds = Math.ceil(parsedRetry)
  }
  return err
}

function resolveFetch(fetchImpl = null) {
  const fn = fetchImpl || (typeof fetch === 'function' ? fetch : null)
  if (!fn) throw new Error('当前环境不支持网络请求')
  return fn
}

async function requestJson(url, { fetchImpl = null, credentials = 'same-origin', ...init } = {}) {
  const fn = resolveFetch(fetchImpl)
  const res = await fn(url, { credentials, cache: 'no-store', ...init })
  const ct = res.headers?.get?.('content-type') || ''
  const isJson = ct.includes('application/json')
  const data = isJson ? await res.json().catch(() => null) : await res.text().catch(() => '')
  if (!res.ok) {
    throw buildHttpError(res.status, isJson, data, res.headers)
  }
  return data
}

export function parseZipDownloadFilename(headerValue, fallback = '正式正件.zip') {
  const raw = String(headerValue || '').trim()
  if (!raw) return fallback
  const starMatch = raw.match(/filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i)
  if (starMatch?.[1]) {
    try {
      const decoded = decodeURIComponent(starMatch[1].trim().replace(/^["']|["']$/g, ''))
      const clean = decoded.replace(/[/\\:*?"<>|\r\n]+/g, '_').trim()
      if (clean) return clean
    } catch {
      // fallback to plain filename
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

// ---- Customer Authenticated Artifact APIs (`/api/container/v1/projects/:id/artifacts*`) -----------------

export async function listProjectArtifacts(
  projectId,
  { kind = '', status = 'active', includeStale = false } = {},
  opts = {},
) {
  const qs = new URLSearchParams()
  if (kind) qs.set('kind', String(kind))
  if (status) qs.set('status', String(status))
  if (includeStale) qs.set('includeStale', 'true')
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  const res = await requestJson(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/artifacts${suffix}`,
    { method: 'GET', signal: opts.signal, fetchImpl: opts.fetchImpl },
  )
  return {
    projectId: res?.projectId || projectId,
    config: resolveArtifactSubstrateConfig(res?.config),
    artifacts: Array.isArray(res?.artifacts) ? res.artifacts : [],
    counts: res?.counts || null,
  }
}

export async function upsertProjectArtifact(projectId, payload = {}, opts = {}) {
  return requestJson(`/api/container/v1/projects/${encodeURIComponent(projectId)}/artifacts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: opts.signal,
    fetchImpl: opts.fetchImpl,
  })
}

export async function updateProjectArtifact(projectId, artifactId, patch = {}, opts = {}) {
  return requestJson(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/artifacts/${encodeURIComponent(artifactId)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
      signal: opts.signal,
      fetchImpl: opts.fetchImpl,
    },
  )
}

export async function archiveProjectArtifact(projectId, artifactId, opts = {}) {
  return requestJson(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/artifacts/${encodeURIComponent(artifactId)}`,
    {
      method: 'DELETE',
      signal: opts.signal,
      fetchImpl: opts.fetchImpl,
    },
  )
}

export function buildArtifactHtmlPreviewUrl(
  projectId,
  artifactId,
  { versionNum = null, bridge = true } = {},
) {
  const params = new URLSearchParams()
  if (bridge) params.set('bridge', '1')
  const vNum = Number(versionNum)
  if (Number.isInteger(vNum) && vNum >= 1) params.set('versionNum', String(vNum))
  const qs = params.toString()
  const base = `/api/container/v1/projects/${encodeURIComponent(projectId)}/artifacts/${encodeURIComponent(artifactId)}/html-preview`
  return qs ? `${base}?${qs}` : base
}

export function buildArtifactPackZipUrl(projectId, { kind = 'official' } = {}) {
  const qs = new URLSearchParams({ kind: String(kind || 'official') })
  return `/api/container/v1/projects/${encodeURIComponent(projectId)}/artifacts/pack.zip?${qs.toString()}`
}

export async function fetchArtifactPackZip(
  projectId,
  { kind = 'official', signal = undefined, fetchImpl = null } = {},
) {
  const fn = resolveFetch(fetchImpl)
  const url = buildArtifactPackZipUrl(projectId, { kind })
  const res = await fn(url, { method: 'GET', credentials: 'same-origin', cache: 'no-store', signal })
  const ct = res.headers?.get?.('content-type') || ''
  if (!res.ok) {
    const isJson = ct.includes('application/json')
    const data = isJson ? await res.json().catch(() => null) : await res.text().catch(() => '')
    throw buildHttpError(res.status, isJson, data, res.headers)
  }
  const filename = parseZipDownloadFilename(res.headers?.get?.('content-disposition'), '正式正件.zip')
  const fileCount = Number(res.headers?.get?.('x-pack-file-count') || 0) || 0
  const blob =
    typeof res.blob === 'function'
      ? await res.blob()
      : new Blob([await res.arrayBuffer()], { type: 'application/zip' })
  return { blob, filename, fileCount, url }
}

// ---- Customer Authenticated Artifact Share Management APIs ----------------------------------------------

export async function listArtifactShares(
  projectId,
  { artifactId = '', scope = '', includeRevoked = false } = {},
  opts = {},
) {
  const qs = new URLSearchParams()
  if (artifactId) qs.set('artifactId', String(artifactId))
  if (scope) qs.set('scope', String(scope))
  if (includeRevoked) qs.set('includeRevoked', 'true')
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  const res = await requestJson(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/artifacts/shares${suffix}`,
    { method: 'GET', signal: opts.signal, fetchImpl: opts.fetchImpl },
  )
  return {
    projectId: res?.projectId || projectId,
    shares: Array.isArray(res?.shares) ? res.shares : [],
  }
}

export async function createArtifactShare(projectId, payload = {}, opts = {}) {
  const res = await requestJson(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/artifacts/shares`,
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
    token: String(res?.token || ''),
    shareUrl:
      String(res?.shareUrl || '') ||
      (res?.token ? `/share/${encodeURIComponent(res.token)}` : ''),
  }
}

export async function updateArtifactShare(projectId, shareId, patch = {}, opts = {}) {
  const res = await requestJson(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/artifacts/shares/${encodeURIComponent(shareId)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
      signal: opts.signal,
      fetchImpl: opts.fetchImpl,
    },
  )
  return { share: res?.share || null }
}

export async function revokeArtifactShare(projectId, shareId, opts = {}) {
  return requestJson(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/artifacts/shares/${encodeURIComponent(shareId)}`,
    {
      method: 'DELETE',
      signal: opts.signal,
      fetchImpl: opts.fetchImpl,
    },
  )
}

// ---- Public Read-Only Share APIs (`/api/public/v1/shares/:token*`, ZERO Customer Session Required) ------

function buildPublicShareHeaders(accessToken) {
  const headers = {}
  const clean = String(accessToken ?? '').trim()
  if (clean) headers['X-Share-Access-Token'] = clean
  return headers
}

function appendAccessTokenQuery(url, accessToken, extraParams = {}) {
  const params = new URLSearchParams()
  for (const [k, v] of Object.entries(extraParams || {})) {
    if (v !== undefined && v !== null && v !== '' && v !== false) {
      params.set(k, v === true ? '1' : String(v))
    }
  }
  const clean = String(accessToken ?? '').trim()
  if (clean) params.set('accessToken', clean)
  const qs = params.toString()
  if (!qs) return url
  return `${url}${url.includes('?') ? '&' : '?'}${qs}`
}

export async function getPublicArtifactShare(token, { accessToken = '', signal, fetchImpl } = {}) {
  return requestJson(`/api/public/v1/shares/${encodeURIComponent(token)}`, {
    method: 'GET',
    headers: buildPublicShareHeaders(accessToken),
    signal,
    fetchImpl,
  })
}

export async function unlockPublicArtifactShare(token, passcode, { signal, fetchImpl } = {}) {
  return requestJson(`/api/public/v1/shares/${encodeURIComponent(token)}/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode: String(passcode ?? '').trim() }),
    signal,
    fetchImpl,
  })
}

export function buildPublicArtifactContentUrl(
  token,
  artifactId,
  { download = false, accessToken = '' } = {},
) {
  const base = `/api/public/v1/shares/${encodeURIComponent(token)}/artifacts/${encodeURIComponent(artifactId)}/content`
  return appendAccessTokenQuery(base, accessToken, download ? { download: '1' } : {})
}

export function buildPublicArtifactPreviewPdfUrl(token, artifactId, { accessToken = '' } = {}) {
  const base = `/api/public/v1/shares/${encodeURIComponent(token)}/artifacts/${encodeURIComponent(artifactId)}/preview-pdf`
  return appendAccessTokenQuery(base, accessToken)
}

export function buildPublicArtifactHtmlPreviewUrl(token, artifactId, { accessToken = '' } = {}) {
  const base = `/api/public/v1/shares/${encodeURIComponent(token)}/artifacts/${encodeURIComponent(artifactId)}/html-preview`
  return appendAccessTokenQuery(base, accessToken)
}

export function buildPublicArtifactPackZipUrl(token, { accessToken = '' } = {}) {
  const base = `/api/public/v1/shares/${encodeURIComponent(token)}/pack.zip`
  return appendAccessTokenQuery(base, accessToken)
}

export async function fetchPublicArtifactBuffer(url, { accessToken = '', signal, fetchImpl } = {}) {
  const fn = resolveFetch(fetchImpl)
  const res = await fn(url, {
    method: 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: buildPublicShareHeaders(accessToken),
    signal,
  })
  const ct = res.headers?.get?.('content-type') || 'application/octet-stream'
  if (!res.ok) {
    const isJson = ct.includes('application/json')
    const data = isJson ? await res.json().catch(() => null) : await res.text().catch(() => '')
    throw buildHttpError(res.status, isJson, data, res.headers)
  }
  const buffer = await res.arrayBuffer()
  return { buffer, contentType: ct }
}

export async function fetchPublicArtifactText(url, { accessToken = '', signal, fetchImpl } = {}) {
  const { buffer, contentType } = await fetchPublicArtifactBuffer(url, {
    accessToken,
    signal,
    fetchImpl,
  })
  const text = new TextDecoder('utf-8').decode(buffer)
  return { text, contentType }
}
