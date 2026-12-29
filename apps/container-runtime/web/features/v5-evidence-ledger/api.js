// Read-only API client for XuZhang Studio Project Evidence Ledger
// (`facts-ledger.json` / `facts.json` + Personal Vault `vault-links.json`).

function resolveFetch(fetchImpl) {
  if (typeof fetchImpl === 'function') return fetchImpl
  if (typeof fetch === 'function') return fetch
  return null
}

export async function fetchProjectEvidenceLedger(projectId, { fetchImpl = null } = {}) {
  const fn = resolveFetch(fetchImpl)
  if (!fn) throw new Error('当前环境暂不可用网络请求')
  const pid = encodeURIComponent(String(projectId || '').trim())
  if (!pid) throw new Error('缺少项目标识')

  const resp = await fn(`/api/container/v1/projects/${pid}/evidence-ledger`, {
    method: 'GET',
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  })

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
      `加载事实出处失败 (${resp.status})`
    const err = new Error(msg)
    err.status = resp.status
    err.code = data?.error?.code || 'evidence_ledger_request_failed'
    throw err
  }
  return data
}
