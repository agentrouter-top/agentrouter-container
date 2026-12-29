// Client, normalizers & payload validation for encrypted per-project DevOps target bindings (Track 1 API).
// Never caches or echoes plaintext secrets; write-only secrets flow strictly inside PUT payloads.

import { apiFetch } from '../../api/http-core.js'
import { sanitizeSafePreviewUrl } from './miniprogram-ops-normalize.js'

export const DEVOPS_TARGET_KINDS = ['git_repo', 'agentdeploy_app', 'ssh_host']
export const MANDATORY_PROTECTED_BRANCHES = ['main', 'master', 'production']

export const KIND_META = {
  git_repo: { label: 'Git 仓库', readyChip: 'Git 已接入', idleChip: 'Git 未接入', addLabel: '+ 接入 Git 仓库' },
  agentdeploy_app: { label: '网页部署底座', readyChip: '网页预览底座已就绪', idleChip: '网页底座未接入', addLabel: '+ 接入网页部署底座' },
  ssh_host: { label: '服务器 SSH', readyChip: 'SSH 已绑定', idleChip: 'SSH 未绑定', addLabel: '+ 接入服务器 SSH' },
}

export const ENV_SCOPE_LABELS = { preview: '预览', staging: '预发', production: '生产' }
export const SSH_POLICY_LABELS = {
  read_only: '只读优先',
  approval_gated: '变更需审批',
  trusted_operator: '受控开发机',
}


export function sanitizeSafeDeployBaseUrl(raw) {
  const trimmed = String(raw || "").trim()
  if (!trimmed || /[\r\n\0\s]/.test(trimmed)) return ""
  try {
    const u = new URL(trimmed)
    if (u.username || u.password || u.search || u.hash) return ""
    const host = u.hostname.toLowerCase()
    const isLoopback = host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]"
    if (u.protocol !== "https:" && !(u.protocol === "http:" && isLoopback)) return ""
    return u.toString().replace(/\/+$/, "")
  } catch {
    return ""
  }
}

export function normalizeProtectedBranches(raw) {
  const parts = Array.isArray(raw)
    ? raw
    : String(raw || '')
        .split(/[,\n\s]+/)
        .filter(Boolean)
  const merged = new Set(MANDATORY_PROTECTED_BRANCHES)
  for (const item of parts) {
    const clean = String(item || '').trim()
    if (clean) merged.add(clean)
  }
  return Array.from(merged)
}

export function parseLineList(raw) {
  if (Array.isArray(raw)) return raw.map((x) => String(x || '').trim()).filter(Boolean)
  return String(raw || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
}

export function normalizeDevopsTarget(raw) {
  if (!raw || typeof raw !== 'object') return null
  const kind = String(raw.kind || '').trim()
  if (!DEVOPS_TARGET_KINDS.includes(kind)) return null
  const cfg = raw.config && typeof raw.config === 'object' ? { ...raw.config } : {}
  if (kind === 'git_repo') {
    cfg.repoUrl = String(cfg.repoUrl || '').trim()
    cfg.defaultBranch = String(cfg.defaultBranch || 'main').trim() || 'main'
    cfg.workBranchPrefix = String(cfg.workBranchPrefix || 'xgf/').trim() || 'xgf/'
    cfg.protectedBranches = normalizeProtectedBranches(cfg.protectedBranches)
    cfg.authKind = ['none', 'pat', 'ssh_key'].includes(cfg.authKind) ? cfg.authKind : 'pat'
  } else if (kind === 'agentdeploy_app') {
    cfg.providerBaseUrl = sanitizeSafeDeployBaseUrl(cfg.providerBaseUrl) || String(cfg.providerBaseUrl || '').trim()
    cfg.appId = String(cfg.appId || '').trim()
    cfg.previewUrl = cfg.previewUrl ? sanitizeSafePreviewUrl(cfg.previewUrl) || null : null
    cfg.port = Number.isInteger(Number(cfg.port)) && Number(cfg.port) > 0 ? Number(cfg.port) : 3000
    cfg.healthPath = String(cfg.healthPath || '/healthz').trim() || '/healthz'
    cfg.environmentScope = ['preview', 'staging', 'production'].includes(cfg.environmentScope)
      ? cfg.environmentScope
      : 'preview'
    cfg.registryAddress = cfg.registryAddress ? String(cfg.registryAddress).trim() : null
  } else if (kind === 'ssh_host') {
    cfg.host = String(cfg.host || '').trim()
    cfg.port = Number.isInteger(Number(cfg.port)) && Number(cfg.port) > 0 ? Number(cfg.port) : 22
    cfg.user = String(cfg.user || '').trim()
    cfg.workspaceRoot = String(cfg.workspaceRoot || '').trim()
    cfg.knownHostsEntries = parseLineList(cfg.knownHostsEntries)
    cfg.pinnedFingerprints = parseLineList(cfg.pinnedFingerprints)
    cfg.policyMode = ['read_only', 'approval_gated', 'trusted_operator'].includes(cfg.policyMode)
      ? cfg.policyMode
      : 'approval_gated'
    cfg.authKind = ['agent', 'private_key', 'password'].includes(cfg.authKind) ? cfg.authKind : 'private_key'
  }
  return {
    id: String(raw.id || ''),
    projectId: String(raw.projectId || ''),
    kind,
    label: String(raw.label || KIND_META[kind].label).trim(),
    config: cfg,
    hasSecret: Boolean(raw.hasSecret),
    secretHint: raw.secretHint ? String(raw.secretHint) : null,
    secretUpdatedAt: raw.secretUpdatedAt ? String(raw.secretUpdatedAt) : null,
    createdAt: raw.createdAt ? String(raw.createdAt) : '',
    updatedAt: raw.updatedAt ? String(raw.updatedAt) : '',
  }
}

export function summarizeDevopsTargets(targets) {
  const list = (Array.isArray(targets) ? targets : []).map(normalizeDevopsTarget).filter(Boolean)
  const counts = { git_repo: 0, agentdeploy_app: 0, ssh_host: 0 }
  for (const t of list) counts[t.kind] += 1
  return {
    targets: list,
    counts,
    hasGit: counts.git_repo > 0,
    hasWebDeploy: counts.agentdeploy_app > 0,
    hasSsh: counts.ssh_host > 0,
  }
}

export function buildWebPreviewsFromTargets(targets, existingPreviews = []) {
  const out = Array.isArray(existingPreviews) ? [...existingPreviews] : []
  const seenUrls = new Set(out.map((p) => String(p?.url || '').trim()).filter(Boolean))
  for (const raw of Array.isArray(targets) ? targets : []) {
    const t = normalizeDevopsTarget(raw)
    if (!t || t.kind !== 'agentdeploy_app') continue
    const safeUrl = sanitizeSafePreviewUrl(t.config.previewUrl)
    if (!safeUrl || seenUrls.has(safeUrl)) continue
    seenUrls.add(safeUrl)
    const scopeLabel = ENV_SCOPE_LABELS[t.config.environmentScope] || '预览'
    out.push({
      id: `target:${t.id}`,
      label: t.label || t.config.appId || '网页预览底座',
      targetLabel: `网页底座 · ${scopeLabel}`,
      url: safeUrl,
      status: 'ready',
      statusLabel: '已绑定可访问',
      statusCls: 'tone-healthy',
      version: t.config.appId || '',
      updatedAt: t.updatedAt || t.createdAt || '',
    })
  }
  return out
}

function readVal(source, key) {
  const v = source?.[key]
  if (v && typeof v === 'object' && 'value' in v) return v.value
  return v
}

function readBool(source, key) {
  const v = source?.[key]
  if (v && typeof v === 'object' && 'checked' in v) return Boolean(v.checked)
  return Boolean(v)
}

export function validateAndBuildDevopsTargetPayload(kind, source, existingTarget = null) {
  if (!DEVOPS_TARGET_KINDS.includes(kind)) return { error: '不支持的接入配置类型' }
  const label = String(readVal(source, 'label') || '').trim()
  if (!label) return { error: '请填写接入名称（便于识别目标）' }
  const clearSecret = readBool(source, 'clearSecret')
  let config
  let secret

  if (kind === 'git_repo') {
    const repoUrl = String(readVal(source, 'repoUrl') || '').trim()
    if (!repoUrl) return { error: '请填写 Git 仓库地址' }
    if (/[\r\n\0\s]/.test(repoUrl) || /^https?:\/\/[^/\s]+@/i.test(repoUrl) || /^ssh:\/\/[^/\s:@]+:[^/\s@]+@/i.test(repoUrl)) {
      return { error: '仓库地址不能内嵌账号密码或 Token，请将密钥填在下方只写密钥框中' }
    }
    if (!/^(https:\/\/|ssh:\/\/|git@)/i.test(repoUrl)) {
      return { error: 'Git 仓库地址仅支持 https://、ssh:// 或 git@ 格式' }
    }
    const authKindRaw = String(readVal(source, 'authKind') || 'pat').trim()
    const authKind = ['none', 'pat', 'ssh_key'].includes(authKindRaw) ? authKindRaw : 'pat'
    config = {
      repoUrl,
      defaultBranch: String(readVal(source, 'defaultBranch') || 'main').trim() || 'main',
      workBranchPrefix: String(readVal(source, 'workBranchPrefix') || 'xgf/').trim() || 'xgf/',
      protectedBranches: normalizeProtectedBranches(readVal(source, 'protectedBranches')),
      authKind,
    }
    if (!clearSecret) {
      const token = String(readVal(source, 'secretToken') || '').trim()
      const username = String(readVal(source, 'secretUsername') || '').trim()
      const sshPrivateKey = String(readVal(source, 'secretSshKey') || '').trim()
      const sshPassphrase = String(readVal(source, 'secretPassphrase') || '')
      if (authKind === 'pat' && (token || username)) {
        secret = { ...(token ? { token } : {}), ...(username ? { username } : {}) }
      } else if (authKind === 'ssh_key' && (sshPrivateKey || sshPassphrase)) {
        secret = { ...(sshPrivateKey ? { sshPrivateKey } : {}), ...(sshPassphrase ? { sshPassphrase } : {}) }
      }
    }
  } else if (kind === 'agentdeploy_app') {
    const providerBaseUrl = sanitizeSafeDeployBaseUrl(readVal(source, 'providerBaseUrl'))
    const appId = String(readVal(source, 'appId') || '').trim()
    if (!providerBaseUrl) {
      return { error: '请填写合法的 HTTPS 网页部署底座地址（开发环境支持本地回环，不能包含查询参数或凭据）' }
    }
    if (!appId) return { error: '请填写应用 ID（appId）' }
    const rawPreviewUrl = String(readVal(source, 'previewUrl') || '').trim()
    if (rawPreviewUrl && !sanitizeSafePreviewUrl(rawPreviewUrl)) {
      return { error: '预览链接仅支持安全的 https:// 地址' }
    }
    const portNum = Number(readVal(source, 'port') ?? 3000)
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return { error: '服务端口必须是 1–65535 之间的整数' }
    }
    const healthPath = String(readVal(source, 'healthPath') || '/healthz').trim() || '/healthz'
    if (!healthPath.startsWith('/')) return { error: '健康检查路径必须以 / 开头（如 /healthz）' }
    const scopeRaw = String(readVal(source, 'environmentScope') || 'preview').trim()
    const environmentScope = ['preview', 'staging', 'production'].includes(scopeRaw) ? scopeRaw : 'preview'
    config = {
      providerBaseUrl,
      appId,
      previewUrl: rawPreviewUrl ? sanitizeSafePreviewUrl(rawPreviewUrl) : null,
      port: portNum,
      healthPath,
      environmentScope,
      registryAddress: String(readVal(source, 'registryAddress') || '').trim() || null,
    }
    if (!clearSecret) {
      const apiKey = String(readVal(source, 'secretApiKey') || '').trim()
      const registryUsername = String(readVal(source, 'secretRegUser') || '').trim()
      const registryPassword = String(readVal(source, 'secretRegPass') || '')
      if (apiKey || registryUsername || registryPassword) {
        secret = {
          ...(apiKey ? { apiKey } : {}),
          ...(registryUsername ? { registryUsername } : {}),
          ...(registryPassword ? { registryPassword } : {}),
        }
      }
    }
  } else {
    const host = String(readVal(source, 'host') || '').trim()
    const user = String(readVal(source, 'user') || '').trim()
    const workspaceRoot = String(readVal(source, 'workspaceRoot') || '').trim()
    const portNum = Number(readVal(source, 'port') ?? 22)
    if (!host || /\s/.test(host)) return { error: '请填写合法的服务器主机名或 IP' }
    if (!user || /\s/.test(user)) return { error: '请填写 SSH 登录用户名' }
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return { error: 'SSH 端口必须是 1–65535 之间的整数' }
    }
    if (!workspaceRoot.startsWith('/') || workspaceRoot.includes('..') || /[\r\n\0]/.test(workspaceRoot)) {
      return { error: '远端工作目录必须为 POSIX 绝对路径且不能包含 ..' }
    }
    const authKindRaw = String(readVal(source, 'authKind') || 'private_key').trim()
    const authKind = ['agent', 'private_key', 'password'].includes(authKindRaw) ? authKindRaw : 'private_key'
    const policyRaw = String(readVal(source, 'policyMode') || 'approval_gated').trim()
    const policyMode = ['read_only', 'approval_gated', 'trusted_operator'].includes(policyRaw)
      ? policyRaw
      : 'approval_gated'
    config = {
      host,
      port: portNum,
      user,
      workspaceRoot,
      knownHostsEntries: parseLineList(readVal(source, 'knownHostsEntries')),
      pinnedFingerprints: parseLineList(readVal(source, 'pinnedFingerprints')),
      policyMode,
      authKind,
    }
    if (!clearSecret) {
      const privateKey = String(readVal(source, 'secretPrivateKey') || '').trim()
      const passphrase = String(readVal(source, 'secretPassphrase') || '')
      const password = String(readVal(source, 'secretPassword') || '')
      if (authKind === 'private_key' && (privateKey || passphrase)) {
        secret = { ...(privateKey ? { privateKey } : {}), ...(passphrase ? { passphrase } : {}) }
      } else if (authKind === 'password' && password) {
        secret = { password }
      }
    }
  }

  return {
    payload: {
      kind,
      label,
      config,
      ...(clearSecret ? { clearSecret: true } : secret ? { secret } : {}),
    },
    targetId: existingTarget?.id || null,
  }
}

function buildTargetsBaseUrl(projectId) {
  return `/api/container/v1/projects/${encodeURIComponent(String(projectId || '').trim())}/devops-targets`
}

export async function listProjectDevopsTargets(projectId, { fetchFn = apiFetch } = {}) {
  if (!projectId) return []
  const res = await fetchFn(buildTargetsBaseUrl(projectId), { method: 'GET' })
  const raw = Array.isArray(res?.targets) ? res.targets : []
  return raw.map(normalizeDevopsTarget).filter(Boolean)
}

export async function saveProjectDevopsTarget(projectId, payload, { targetId = null, fetchFn = apiFetch } = {}) {
  const base = buildTargetsBaseUrl(projectId)
  const url = targetId ? `${base}/${encodeURIComponent(String(targetId))}` : base
  const res = await fetchFn(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return {
    target: normalizeDevopsTarget(res?.target),
    created: Boolean(res?.created),
  }
}

export async function deleteProjectDevopsTarget(projectId, targetId, { fetchFn = apiFetch } = {}) {
  const url = `${buildTargetsBaseUrl(projectId)}/${encodeURIComponent(String(targetId))}`
  return fetchFn(url, { method: 'DELETE' })
}
