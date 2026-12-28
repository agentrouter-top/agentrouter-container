// Environment variable allowlist and secret scrubbing for sandbox child/container processes.
// Defense-in-depth: sandboxes start from a minimal clean environment (never inheriting process.env),
// and any caller overrides must pass BOTH a strict allowlist AND a sensitive-key denylist.
import os from 'node:os'
import path from 'node:path'

const SENSITIVE_ENV_KEY_PATTERNS: readonly RegExp[] = [
  /^AR_/i,
  /_TOKEN$/i,
  /_TOKEN_/i,
  /^TOKEN$/i,
  /_KEY$/i,
  /_KEY_/i,
  /^API_?KEY$/i,
  /_SECRET$/i,
  /_SECRET_/i,
  /^SECRET$/i,
  /^AWS_/i,
  /^R2_/i,
  /^S3_/i,
  /^COS_/i,
  /^OSS_/i,
  /^GCP_/i,
  /^GOOGLE_/i,
  /^AGY_/i,
  /^OPENAI_/i,
  /^ANTHROPIC_/i,
  /^GEMINI_/i,
  /^SANDBOXD_/i,
  /^PG(?:HOST|PORT|USER|PASSWORD|DATABASE|PASSFILE|SSL)/i,
  /^DATABASE_URL$/i,
  /^REDIS_URL$/i,
  /PASSWORD/i,
  /PASSWD/i,
  /CREDENTIAL/i,
  /PRIVATE_KEY/i,
  /AUTH_HEADER/i,
  /AUTHORIZATION/i,
  /COOKIE/i,
  /^NPM_TOKEN$/i,
  /^GH_TOKEN$/i,
  /^GITHUB_TOKEN$/i,
  /^DOCKER_AUTH/i,
  /^SSH_/i,
  /^KUBECONFIG$/i,
]

/** Default non-secret environment variables callers are permitted to pass into sandbox execs. */
export const DEFAULT_ALLOWED_USER_ENV_KEYS: ReadonlySet<string> = new Set([
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'PYTHONIOENCODING',
  'PYTHONUNBUFFERED',
  'NODE_ENV',
  'NO_COLOR',
  'FORCE_COLOR',
  'TERM',
  'CI',
  'COLUMNS',
  'LINES',
])

const SAFE_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const MAX_ENV_VALUE_BYTES = 4096

/** Returns true when an environment variable name looks sensitive or host-privileged. */
export function isSensitiveEnvKey(key: string): boolean {
  const trimmed = key.trim()
  if (!trimmed) return true
  return SENSITIVE_ENV_KEY_PATTERNS.some((pattern) => pattern.test(trimmed))
}

/**
 * Strip all sensitive keys (`AR_*`, `*_TOKEN`, `*_KEY`, `*_SECRET`, `AWS_*`, `R2_*`, etc.)
 * from an arbitrary environment map.
 */
export function scrubHostEnv(
  rawEnv: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const cleaned: Record<string, string> = {}
  for (const [key, value] of Object.entries(rawEnv)) {
    if (value === undefined) continue
    if (!SAFE_ENV_KEY_RE.test(key)) continue
    if (isSensitiveEnvKey(key)) continue
    if (value.includes('\0')) continue
    cleaned[key] = value
  }
  return cleaned
}

function applyAllowlistedUserEnv(
  base: Record<string, string>,
  userEnv?: Record<string, string>,
  extraAllowedKeys?: readonly string[],
): Record<string, string> {
  if (!userEnv) return base
  const allowed =
    extraAllowedKeys && extraAllowedKeys.length > 0
      ? new Set([...DEFAULT_ALLOWED_USER_ENV_KEYS, ...extraAllowedKeys])
      : DEFAULT_ALLOWED_USER_ENV_KEYS

  for (const [key, rawValue] of Object.entries(userEnv)) {
    if (!SAFE_ENV_KEY_RE.test(key)) continue
    if (isSensitiveEnvKey(key)) continue
    if (!allowed.has(key)) continue
    const value = String(rawValue)
    if (value.includes('\0')) continue
    if (Buffer.byteLength(value, 'utf8') > MAX_ENV_VALUE_BYTES) continue
    base[key] = value
  }
  return base
}

/**
 * Build a minimal, secret-free environment for Docker container execution.
 * Never reads or inherits `process.env`.
 */
export function buildSanitizedDockerEnv(
  userEnv?: Record<string, string>,
  extraAllowedKeys?: readonly string[],
): Record<string, string> {
  const base: Record<string, string> = {
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: '/tmp',
    TMPDIR: '/tmp',
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    PYTHONIOENCODING: 'utf-8',
  }
  return applyAllowlistedUserEnv(base, userEnv, extraAllowedKeys)
}

/**
 * Build a minimal, secret-free environment for LocalProcessExecutor subprocesses.
 * Never spreads `process.env`; includes only essential OS executable search paths
 * and temp directories needed to spawn basic tools inside the confined workspace.
 */
export function buildSanitizedLocalEnv(
  workspaceRoot: string,
  userEnv?: Record<string, string>,
  extraAllowedKeys?: readonly string[],
): Record<string, string> {
  const nodeBinDir = path.dirname(process.execPath)
  const base: Record<string, string> =
    process.platform === 'win32'
      ? {
          PATH: [
            nodeBinDir,
            `${process.env.SystemRoot || 'C:\\Windows'}\\System32`,
            process.env.SystemRoot || 'C:\\Windows',
          ].join(';'),
          SystemRoot: process.env.SystemRoot || 'C:\\Windows',
          ComSpec: process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe',
          HOME: workspaceRoot,
          USERPROFILE: workspaceRoot,
          TEMP: os.tmpdir(),
          TMP: os.tmpdir(),
          LANG: 'C.UTF-8',
          PYTHONIOENCODING: 'utf-8',
        }
      : {
          PATH: Array.from(
            new Set([nodeBinDir, '/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin']),
          ).join(':'),
          HOME: workspaceRoot,
          TMPDIR: os.tmpdir(),
          LANG: 'C.UTF-8',
          LC_ALL: 'C.UTF-8',
          PYTHONIOENCODING: 'utf-8',
        }

  const merged = applyAllowlistedUserEnv(base, userEnv, extraAllowedKeys)
  // Final defense-in-depth scrub guarantee
  return scrubHostEnv(merged)
}

/**
 * Minimal host environment for invoking the local `docker` CLI binary itself
 * (still strips all application secrets; retains only PATH and optional DOCKER_HOST/DOCKER_CERT_PATH).
 */
export function buildDockerCliHostEnv(
  hostEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const env: Record<string, string> = {}
  const cliKeys = [
    'PATH',
    'HOME',
    'USER',
    'TMPDIR',
    'TEMP',
    'TMP',
    'SystemRoot',
    'DOCKER_HOST',
    'DOCKER_TLS_VERIFY',
    'DOCKER_CERT_PATH',
    'DOCKER_CONTEXT',
  ]
  for (const key of cliKeys) {
    const val = hostEnv[key]
    if (val && !val.includes('\0')) {
      env[key] = val
    }
  }
  return env
}
