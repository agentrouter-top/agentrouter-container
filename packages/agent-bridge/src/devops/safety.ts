// Shared fail-closed safety guards, protected-branch enforcement, URL/SSRF/registry validation,
// AgentRouter-Request-Id validation, and secret redaction for Phase 2 DevOps MCP tools.
import { randomUUID } from 'node:crypto'
import { redactOpsSecrets } from '../miniprogram-ops/safety-and-redaction.ts'
import { redactSshSecrets } from '../ssh-workspace/host-key-and-safety.ts'

export const DEFAULT_PROTECTED_BRANCHES = ['main', 'master', 'production'] as const

export type DevopsSafetyErrorCode =
  | 'protected_branch_blocked'
  | 'force_push_blocked'
  | 'invalid_branch_name'
  | 'invalid_repo_url'
  | 'invalid_provider_url'
  | 'invalid_image_ref'
  | 'invalid_request_id'
  | 'rollback_image_required'
  | 'invalid_subdir'
  | 'invalid_deploy_option'

export class DevopsSafetyError extends Error {
  readonly code: DevopsSafetyErrorCode
  readonly details?: Record<string, unknown>

  constructor(code: DevopsSafetyErrorCode, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'DevopsSafetyError'
    this.code = code
    this.details = details
  }
}

const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/
const SAFE_BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/
const SAFE_SUBDIR_RE = /^[A-Za-z0-9._/-]{1,256}$/
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g
const SENSITIVE_ENV_KEY_RE = /secret|token|key|pass|auth|dsn|pwd|cred|cookie|priv/i

export function normalizeBranchShortName(raw: string): string {
  return raw
    .trim()
    .replace(/^refs\/heads\//i, '')
    .replace(/^refs\/remotes\/[^/]+\//i, '')
    .replace(/^origin\//i, '')
    .toLowerCase()
}

export function normalizeProtectedBranches(extra?: readonly string[] | null): Set<string> {
  const out = new Set<string>(DEFAULT_PROTECTED_BRANCHES)
  if (extra) {
    for (const item of extra) {
      const norm = normalizeBranchShortName(String(item ?? ''))
      if (norm) out.add(norm)
    }
  }
  return out
}

export function assertSafeGitBranchName(raw: string, label = 'branch'): string {
  const trimmed = raw.trim()
  if (
    !trimmed ||
    !SAFE_BRANCH_RE.test(trimmed) ||
    trimmed.includes('..') ||
    trimmed.includes('@{') ||
    trimmed.includes('//') ||
    trimmed.endsWith('/') ||
    trimmed.endsWith('.lock') ||
    trimmed.endsWith('.') ||
    trimmed.startsWith('-')
  ) {
    throw new DevopsSafetyError(
      'invalid_branch_name',
      `Invalid git ${label} name: ${JSON.stringify(raw.slice(0, 80))}`,
    )
  }
  return trimmed
}

export function isProtectedBranchName(branch: string, protectedSet: ReadonlySet<string>): boolean {
  const norm = normalizeBranchShortName(branch)
  if (!norm) return false
  if (protectedSet.has(norm)) return true
  const colonIdx = branch.lastIndexOf(':')
  if (colonIdx >= 0) {
    const dst = normalizeBranchShortName(branch.slice(colonIdx + 1))
    if (dst && protectedSet.has(dst)) return true
  }
  return false
}

export function assertNotProtectedBranch(
  branch: string,
  protectedSet: ReadonlySet<string>,
  actionLabel: string,
): void {
  if (isProtectedBranchName(branch, protectedSet)) {
    throw new DevopsSafetyError(
      'protected_branch_blocked',
      `Blocked ${actionLabel}: branch "${branch}" is protected (${[...protectedSet].join(', ')}). Use a feature/work branch and submit a PR instead.`,
      { branch, protectedBranches: [...protectedSet] },
    )
  }
}

export function assertSafeRelativePathEntry(raw: string, label = 'path'): string {
  const trimmed = raw.trim()
  if (
    !trimmed ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /^[A-Za-z]:/.test(trimmed) ||
    trimmed.includes('\0')
  ) {
    throw new DevopsSafetyError('invalid_subdir', `Unsafe ${label}: must be a relative path inside the workspace.`)
  }
  const normalized = trimmed.replace(/\\/g, '/').replace(/\/+$/, '')
  if (
    !normalized ||
    normalized === '.' ||
    !SAFE_SUBDIR_RE.test(normalized) ||
    normalized.split('/').some((seg) => seg === '..' || seg === '.' || seg === '')
  ) {
    throw new DevopsSafetyError('invalid_subdir', `Unsafe ${label}: ${JSON.stringify(raw.slice(0, 80))}`)
  }
  return normalized
}

export function assertSafeRelativeSubdir(raw: string | undefined, label = 'repoSubdir'): string | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  return assertSafeRelativePathEntry(trimmed, label)
}

export function isPrivateOrLoopbackHost(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!host) return true
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host === '::'
  ) {
    return true
  }
  if (
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^0\./.test(host)
  ) {
    return true
  }
  const m172 = /^172\.(\d{1,3})\./.exec(host)
  if (m172) {
    const octet = Number(m172[1])
    if (octet >= 16 && octet <= 31) return true
  }
  if (
    /^(?:fc|fd|fe80:)/i.test(host) ||
    /^::ffff:(?:127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.)/i.test(host)
  ) {
    return true
  }
  return false
}

export function assertSafeRegistryAddress(raw: string, label = 'registry.address'): string {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 253 || /[\s/?#@\r\n\0]/.test(trimmed)) {
    throw new DevopsSafetyError('invalid_image_ref', `Invalid ${label}: ${JSON.stringify(raw.slice(0, 80))}`)
  }
  let hostOnly = ''
  let portStr: string | undefined
  if (trimmed.startsWith('[')) {
    const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(trimmed)
    if (!m) {
      throw new DevopsSafetyError('invalid_image_ref', `Malformed bracketed IPv6 ${label}: ${JSON.stringify(raw.slice(0, 80))}`)
    }
    hostOnly = m[1]!
    portStr = m[2]
  } else {
    const parts = trimmed.split(':')
    if (parts.length > 2) {
      throw new DevopsSafetyError('invalid_image_ref', `Invalid ${label}: ${JSON.stringify(raw.slice(0, 80))}`)
    }
    hostOnly = parts[0]!
    portStr = parts[1]
  }
  if (portStr !== undefined) {
    const p = Number(portStr)
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      throw new DevopsSafetyError('invalid_image_ref', `Invalid port in ${label}: ${portStr}`)
    }
  }
  if (!hostOnly || isPrivateOrLoopbackHost(hostOnly)) {
    throw new DevopsSafetyError(
      'invalid_image_ref',
      `${label} cannot target localhost or private address: ${trimmed}`,
    )
  }
  return trimmed.toLowerCase()
}

export function assertSafeAgentDeployBaseUrl(
  rawUrl: string,
  options: { allowLoopbackForTests?: boolean } = {},
): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '')
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) {
    throw new DevopsSafetyError('invalid_provider_url', 'AgentDeploy providerBaseUrl is required.')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new DevopsSafetyError('invalid_provider_url', `Malformed providerBaseUrl: ${JSON.stringify(trimmed.slice(0, 80))}`)
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new DevopsSafetyError('invalid_provider_url', 'providerBaseUrl must not contain credentials, query, or fragment.')
  }
  const allowDevHttp = options.allowLoopbackForTests === true || process.env.AR_AGENTDEPLOY_ALLOW_DEV_HTTP === '1'
  const normHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const isLoopback = normHost === '127.0.0.1' || normHost === 'localhost' || normHost === '::1'
  if (parsed.protocol === 'http:') {
    if (!(allowDevHttp && isLoopback)) {
      throw new DevopsSafetyError('invalid_provider_url', 'AgentDeploy providerBaseUrl must use https://.')
    }
  } else if (parsed.protocol !== 'https:') {
    throw new DevopsSafetyError('invalid_provider_url', `Unsupported providerBaseUrl scheme: ${parsed.protocol}`)
  }
  if (isPrivateOrLoopbackHost(parsed.hostname) && !(allowDevHttp && isLoopback)) {
    throw new DevopsSafetyError(
      'invalid_provider_url',
      `AgentDeploy providerBaseUrl cannot target private/loopback host: ${parsed.hostname}`,
    )
  }
  return parsed.toString().replace(/\/+$/, '')
}

export function assertSafeContainerImageRef(raw: string, label = 'image'): string {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 300 || /[\s\r\n\0]/.test(trimmed)) {
    throw new DevopsSafetyError('invalid_image_ref', `Invalid container ${label} reference.`)
  }
  const firstSlash = trimmed.indexOf('/')
  if (firstSlash > 0) {
    const firstSeg = trimmed.slice(0, firstSlash)
    if (firstSeg.includes('.') || firstSeg.includes(':') || firstSeg.startsWith('[') || firstSeg.toLowerCase() === 'localhost') {
      const normalizedRegistry = assertSafeRegistryAddress(firstSeg, `Container ${label} registry host`)
      return `${normalizedRegistry}${trimmed.slice(firstSlash)}`
    }
  }
  return trimmed
}

export function assertSafeHealthPath(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('/') || /[\s\r\n\0]/.test(trimmed) || trimmed.length > 256) {
    throw new DevopsSafetyError('invalid_deploy_option', `Invalid health path (must start with "/"): ${JSON.stringify(raw.slice(0, 80))}`)
  }
  return trimmed
}

export function assertSafeVolumePath(raw: string): string {
  const trimmed = raw.trim()
  if (
    !trimmed.startsWith('/') ||
    /[\s\r\n\0\\]/.test(trimmed) ||
    trimmed.length > 256 ||
    trimmed.split('/').some((seg) => seg === '..')
  ) {
    throw new DevopsSafetyError('invalid_deploy_option', `Invalid volume mount path (must be absolute POSIX without ".."): ${JSON.stringify(raw.slice(0, 80))}`)
  }
  return trimmed
}

export function extractSensitiveEnvSecrets(env: Record<string, string> | undefined): string[] {
  if (!env) return []
  const out: string[] = []
  for (const [k, v] of Object.entries(env)) {
    if (SENSITIVE_ENV_KEY_RE.test(k) && typeof v === 'string' && v.length >= 6) {
      out.push(v)
    }
  }
  return out
}

export function assertOrCreateAgentRouterRequestId(raw?: string): string {
  if (!raw || !raw.trim()) return `ar-deploy-${randomUUID()}`
  const trimmed = raw.trim()
  if (!REQUEST_ID_RE.test(trimmed)) {
    throw new DevopsSafetyError(
      'invalid_request_id',
      'AgentRouter-Request-Id must be 8..128 chars from [A-Za-z0-9._:-] starting with alphanumeric.',
    )
  }
  return trimmed
}

export function sanitizeGitRepoUrl(rawUrl: string): {
  cleanUrl: string
  githubOwnerRepo: { owner: string; repo: string } | null
} {
  const trimmed = rawUrl.trim()
  if (!trimmed || /[\s\r\n\0]/.test(trimmed)) {
    throw new DevopsSafetyError('invalid_repo_url', 'Git repoUrl must be a valid non-empty URL without whitespace.')
  }
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      throw new DevopsSafetyError('invalid_repo_url', 'Malformed HTTPS git repoUrl.')
    }
    if (parsed.protocol !== 'https:' && process.env.AR_GIT_ALLOW_HTTP_TESTS !== '1') {
      throw new DevopsSafetyError('invalid_repo_url', 'Git repoUrl must use https:// or git@ SSH.')
    }
    if (parsed.username || parsed.password) {
      throw new DevopsSafetyError(
        'invalid_repo_url',
        'Git repoUrl must NOT embed inline username/token credentials; use encrypted target binding secret instead.',
      )
    }
    const cleanUrl = parsed.toString().replace(/\/+$/, '')
    const ghMatch = /^\/([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(parsed.pathname)
    const githubOwnerRepo =
      parsed.hostname.toLowerCase() === 'github.com' && ghMatch
        ? { owner: ghMatch[1]!, repo: ghMatch[2]! }
        : null
    return { cleanUrl, githubOwnerRepo }
  }
  const sshMatch = /^git@([A-Za-z0-9.-]+):([^/\s]+)\/([^\s]+?)(?:\.git)?$/i.exec(trimmed)
  if (sshMatch) {
    const host = sshMatch[1]!.toLowerCase()
    const githubOwnerRepo = host === 'github.com' ? { owner: sshMatch[2]!, repo: sshMatch[3]! } : null
    return { cleanUrl: trimmed, githubOwnerRepo }
  }
  throw new DevopsSafetyError('invalid_repo_url', 'Git repoUrl must use https:// or git@<host>:<owner>/<repo>.git.')
}

export function redactDevopsSecrets(text: string, extraSecrets?: readonly string[]): string {
  if (!text) return ''
  let out = redactSshSecrets(redactOpsSecrets(text, extraSecrets), extraSecrets)
  out = out.replace(/\b(?:github_pat_|ghs_|ghu_|ghr_)[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_TOKEN]')
  return out
}
