// Zero-shell input validators and secret/PEM/token redaction primitives for
// Mini-Program Delivery & Customer-Server Ops MCP tools.
import path from 'node:path'

const SHELL_META_RE = /[;|&$`><(){}[\]!*?~'"\\\r\n\0]/
const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g
const HOST_LABEL_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/
const IPV6_RE = /^[0-9a-fA-F:]{2,45}$/
const SSH_USER_RE = /^[a-zA-Z_][a-zA-Z0-9._-]{0,63}$/
const UNIT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9@._:-]{0,127}$/
const CONTAINER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/
const VAR_LOG_CHAR_RE = /^\/var\/log\/[a-zA-Z0-9._/-]+$/
const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/
const APPID_RE = /^wx[a-zA-Z0-9_-]{6,32}$/

const PLACEHOLDER_PATTERNS: readonly RegExp[] = [
  /^wx0{8,}$/i,
  /^touristappid$/i,
  /placeholder/i,
  /replace[_-]?me/i,
  /your[_-]?appid/i,
  /change[_-]?me/i,
  /^todo$/i,
  /^xxx+$/i,
]

export function isPlaceholderValue(value: string | null | undefined): boolean {
  const trimmed = value?.trim() ?? ''
  if (!trimmed) return true
  return PLACEHOLDER_PATTERNS.some((re) => re.test(trimmed))
}

export function isIpAddress(host: string): boolean {
  const m = IPV4_RE.exec(host)
  if (m) {
    return m.slice(1).every((oct) => Number(oct) >= 0 && Number(oct) <= 255)
  }
  return host.includes(':') && IPV6_RE.test(host)
}

export function assertSafeHost(raw: string): string {
  const host = raw.trim()
  if (!host || host.length > 253 || host.startsWith('-') || /\s/.test(host) || SHELL_META_RE.test(host)) {
    throw new Error(`Invalid host identifier: ${JSON.stringify(raw.slice(0, 64))}`)
  }
  if (isIpAddress(host)) return host
  const labels = host.split('.')
  if (labels.some((label) => !HOST_LABEL_RE.test(label))) {
    throw new Error(`Invalid hostname syntax: ${JSON.stringify(host.slice(0, 64))}`)
  }
  return host
}

export function assertSafePort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid TCP port: ${String(port)}`)
  }
  return port
}

export function assertSafeSshUser(raw: string): string {
  const user = raw.trim()
  if (!SSH_USER_RE.test(user) || SHELL_META_RE.test(user)) {
    throw new Error(`Invalid SSH username: ${JSON.stringify(raw.slice(0, 64))}`)
  }
  return user
}

export function assertSafeUnitName(raw: string): string {
  const unit = raw.trim()
  if (!UNIT_NAME_RE.test(unit) || unit.includes('..') || SHELL_META_RE.test(unit)) {
    throw new Error(`Invalid systemd unit name: ${JSON.stringify(raw.slice(0, 64))}`)
  }
  return unit
}

export function assertSafeContainerName(raw: string): string {
  const name = raw.trim()
  if (!CONTAINER_NAME_RE.test(name) || name.includes('..') || SHELL_META_RE.test(name)) {
    throw new Error(`Invalid container/compose name: ${JSON.stringify(raw.slice(0, 64))}`)
  }
  return name
}

export function assertSafeVarLogPath(raw: string): string {
  const trimmed = raw.trim()
  if (
    !trimmed ||
    trimmed.length > 256 ||
    /\s/.test(trimmed) ||
    SHELL_META_RE.test(trimmed) ||
    !VAR_LOG_CHAR_RE.test(trimmed)
  ) {
    throw new Error(`Log file path must stay strictly under /var/log/: ${JSON.stringify(raw.slice(0, 80))}`)
  }
  const segments = trimmed.split('/')
  if (segments.some((seg) => seg === '.' || seg === '..')) {
    throw new Error(`Path traversal is forbidden in log file path: ${JSON.stringify(raw.slice(0, 80))}`)
  }
  const normalized = path.posix.normalize(trimmed)
  if (!normalized.startsWith('/var/log/') || normalized === '/var/log/') {
    throw new Error(`Normalized log file path must stay under /var/log/: ${JSON.stringify(raw.slice(0, 80))}`)
  }
  return normalized
}

export function assertSafeSemver(raw: string): string {
  const version = raw.trim()
  if (!version || version.length > 40 || !SEMVER_RE.test(version)) {
    throw new Error(`Version must follow semantic versioning (e.g. 1.2.3): ${JSON.stringify(raw.slice(0, 48))}`)
  }
  return version
}

export function assertSafeAppId(raw: string): string {
  const appId = raw.trim()
  if (!APPID_RE.test(appId) || isPlaceholderValue(appId)) {
    throw new Error(`Invalid WeChat Mini-Program AppID format: ${JSON.stringify(raw.slice(0, 48))}`)
  }
  return appId
}

export function assertSafeKeyFilePath(raw: string, label = 'privateKeyPath'): string {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 512) {
    throw new Error(`${label} must be a valid local file path.`)
  }
  if (/-----BEGIN[\sA-Z0-9-]*-----/.test(trimmed) || /[\r\n\0]/.test(trimmed)) {
    throw new Error(`${label} must be a local file path, never inline private key material.`)
  }
  return trimmed
}

export function assertSafeHttpHealthUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 1024 || /[\r\n\0]/.test(trimmed)) {
    throw new Error(`Invalid HTTP health probe URL: ${JSON.stringify(raw.slice(0, 80))}`)
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`Malformed HTTP health probe URL: ${JSON.stringify(raw.slice(0, 80))}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Health probe URL must use http or https: ${parsed.protocol}`)
  }
  if (parsed.username || parsed.password) {
    throw new Error('Health probe URL must not embed credentials.')
  }
  assertSafeHost(parsed.hostname.replace(/^\[|\]$/g, ''))
  return parsed.toString()
}

export function assertSafeRollbackCommand(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length < 3 || trimmed.length > 500) {
    throw new Error('rollbackCommand is required (3..500 chars) before any mutating ops action.')
  }
  if (/[\r\n\0]/.test(trimmed) || /-----BEGIN[\sA-Z0-9-]*-----/.test(trimmed)) {
    throw new Error('rollbackCommand must be a single-line auditable command with no inline keys.')
  }
  return trimmed
}

export function assertSafeSingleLineNote(raw: string, label: string, maxLen = 500): string {
  const cleaned = raw.replace(CONTROL_CHARS_RE, '').replace(/\r?\n+/g, ' ').trim()
  if (cleaned.length < 3 || cleaned.length > maxLen) {
    throw new Error(`${label} is required (3..${maxLen} chars).`)
  }
  return cleaned
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function redactOpsSecrets(text: string, extraSecrets?: readonly string[]): string {
  if (!text) return ''
  let out = text.replace(CONTROL_CHARS_RE, '')
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    '[REDACTED_PRIVATE_KEY]',
  )
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY|RSA|EC|OPENSSH)-----[\s\S]*/g,
    '[REDACTED_PRIVATE_KEY]',
  )
  out = out.replace(
    /(Authorization\s*:\s*(?:Bearer|Basic|Token)\s+)[^\s'",;]+/gi,
    '$1[REDACTED]',
  )
  out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/g, '$1[REDACTED]')
  out = out.replace(
    /\b((?:https?|ssh|redis|postgres(?:ql)?|mysql|mongodb(?:\+srv)?):\/\/[^:@/\s]+):([^@/\s]+)@/gi,
    '$1:[REDACTED]@',
  )
  out = out.replace(
    /\b((?:app_?secret|private_?key|api_?key|access_?token|refresh_?token|auth_?token|ssh_?pass(?:word)?|password|passwd|secret|token|jwt|cookie)\s*[:=]\s*["']?)[^\s"',;}{]+(["']?)/gi,
    '$1[REDACTED]$2',
  )
  out = out.replace(/\b(?:ar_brg_|sk-|ghp_|gho_|AKIA)[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_TOKEN]')
  if (extraSecrets) {
    for (const secret of extraSecrets) {
      if (secret && secret.length >= 6) {
        out = out.replace(new RegExp(escapeRegExp(secret), 'g'), '[REDACTED]')
      }
    }
  }
  return out
}

export function clampUtf8Bytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8')
  if (buf.byteLength <= maxBytes) return { text, truncated: false }
  const slice = buf.subarray(0, Math.max(0, maxBytes)).toString('utf8')
  return { text: `${slice}\n...[truncated]`, truncated: true }
}
