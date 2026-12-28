// API client for XuZhang Studio Project Document Governance & Reusable Vault Audience Personas.
// Uses same-origin credentials, structured error extraction, and safe path encoding.

function resolveFetch(fetchImpl) {
  if (typeof fetchImpl === 'function') return fetchImpl
  if (typeof fetch === 'function') return fetch
  return null
}

async function requestJson(url, { method = 'GET', body = undefined, fetchImpl = null } = {}) {
  const fn = resolveFetch(fetchImpl)
  if (!fn) throw new Error('当前环境缺少网络请求能力')
  const headers = { Accept: 'application/json' }
  const init = {
    method,
    credentials: 'same-origin',
    headers,
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  const resp = await fn(url, init)
  let data = null
  try {
    data = await resp.json()
  } catch {
    data = null
  }
  if (!resp.ok) {
    const msg =
      data?.error?.message ||
      (typeof data?.error === 'string' ? data.error : '') ||
      data?.message ||
      `请求失败 (${resp.status})`
    const err = new Error(msg)
    err.status = resp.status
    err.code = data?.error?.code || 'request_failed'
    throw err
  }
  return data
}

export async function fetchProjectDocGovernance(projectId, { fetchImpl = null } = {}) {
  const pid = encodeURIComponent(String(projectId || '').trim())
  return requestJson(`/api/container/v1/projects/${pid}/doc-governance`, {
    method: 'GET',
    fetchImpl,
  })
}

export async function saveProjectDocGovernance(projectId, payload, { fetchImpl = null } = {}) {
  const pid = encodeURIComponent(String(projectId || '').trim())
  return requestJson(`/api/container/v1/projects/${pid}/doc-governance`, {
    method: 'PUT',
    body: payload,
    fetchImpl,
  })
}

export async function runProjectDocCi(projectId, payload = {}, { fetchImpl = null } = {}) {
  const pid = encodeURIComponent(String(projectId || '').trim())
  return requestJson(`/api/container/v1/projects/${pid}/doc-governance/run-ci`, {
    method: 'POST',
    body: payload,
    fetchImpl,
  })
}

export async function listVaultAudiencePersonas({ fetchImpl = null } = {}) {
  const res = await requestJson('/api/container/v1/vault/audience-personas', {
    method: 'GET',
    fetchImpl,
  })
  return Array.isArray(res?.personas) ? res.personas : []
}

export async function saveVaultAudiencePersona(payload, { fetchImpl = null } = {}) {
  const res = await requestJson('/api/container/v1/vault/audience-personas', {
    method: 'POST',
    body: payload,
    fetchImpl,
  })
  return res?.persona || null
}

export async function deleteVaultAudiencePersona(itemId, { fetchImpl = null } = {}) {
  const id = encodeURIComponent(String(itemId || '').trim())
  return requestJson(`/api/container/v1/vault/audience-personas/${id}`, {
    method: 'DELETE',
    fetchImpl,
  })
}
