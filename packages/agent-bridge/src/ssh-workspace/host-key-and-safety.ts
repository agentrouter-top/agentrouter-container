// Strict host-key verification (pinned SHA-256 & OpenSSH known_hosts), POSIX path confinement,
// zero-injection shell quoting, secret redaction, and compact unified diff preview.
import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  assertSafeHost,
  assertSafePort,
  assertSafeSshUser,
  redactOpsSecrets,
} from '../miniprogram-ops/safety-and-redaction.ts'
import { SshHostKeyError, SshWorkspaceError, type SshWorkspaceTarget } from './types.ts'

const CONTROL_CHARS_RE = /[\x00-\x1F\x7F]/
const SAFE_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const BLOCKED_ENV_NAMES = new Set([
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'BASH_ENV',
  'ENV',
  'PROMPT_COMMAND',
  'IFS',
  'PATH',
])

export function redactSshSecrets(
  raw: string,
  extraSecrets?: readonly string[],
): string {
  return redactOpsSecrets(raw, extraSecrets)
}

export function normalizeTargetKey(target: SshWorkspaceTarget): string {
  const host = assertSafeHost(target.host)
  const port = assertSafePort(target.port ?? 22)
  const username = assertSafeSshUser(target.username)
  const root = assertWorkspaceRoot(target.workspaceRoot)
  // NEVER include privateKey, passphrase, or secret tokens in pool keys.
  return `${target.id?.trim() ? `${target.id.trim()}|` : ''}${username}@${host}:${port}|${root}`
}

export function assertWorkspaceRoot(rawRoot: string): string {
  const trimmed = rawRoot?.trim() ?? ''
  if (!trimmed || !trimmed.startsWith('/') || CONTROL_CHARS_RE.test(trimmed)) {
    throw new SshWorkspaceError(
      'invalid_path',
      `workspaceRoot must be a clean absolute POSIX path: ${JSON.stringify(rawRoot)}`,
    )
  }
  const normalized = path.posix.normalize(trimmed).replace(/\/+$/, '') || '/'
  return normalized
}

export function resolveRemoteWorkspacePath(
  workspaceRoot: string,
  inputPath: string | undefined | null,
  options: { allowRoot?: boolean } = {},
): { absolutePath: string; relativePath: string } {
  const root = assertWorkspaceRoot(workspaceRoot)
  const raw = inputPath === undefined || inputPath === null ? '.' : String(inputPath).trim()
  if (!raw || CONTROL_CHARS_RE.test(raw)) {
    throw new SshWorkspaceError(
      'invalid_path',
      'Remote path contains empty or disallowed control characters',
    )
  }
  const candidate = raw.startsWith('/')
    ? path.posix.normalize(raw)
    : path.posix.resolve(root, raw)
  const normalized = candidate.replace(/\/+$/, '') || '/'
  const prefix = root === '/' ? '/' : `${root}/`
  const isInside = normalized === root || normalized.startsWith(prefix)
  if (!isInside) {
    throw new SshWorkspaceError(
      'invalid_path',
      `Remote path escapes workspaceRoot (${root}): ${raw}`,
    )
  }
  if (normalized === root && !options.allowRoot) {
    throw new SshWorkspaceError(
      'invalid_path',
      `Operation requires a file path strictly inside workspaceRoot (${root})`,
    )
  }
  const relativePath = normalized === root ? '.' : normalized.slice(prefix.length)
  return { absolutePath: normalized, relativePath }
}

/**
 * Strictly quote an arbitrary POSIX shell argument using single quotes.
 * Rejects NUL bytes because POSIX argv cannot contain `\0`.
 */
export function posixShellQuote(arg: string): string {
  if (arg.includes('\0')) {
    throw new SshWorkspaceError('invalid_path', 'Shell argument cannot contain NUL bytes')
  }
  if (arg.length === 0) return "''"
  return `'${arg.replace(/'/g, "'\\''")}'`
}

export function buildSafeEnvPrefix(env: Record<string, string> | undefined): string {
  const merged: Record<string, string> = {
    DEBIAN_FRONTEND: 'noninteractive',
    GIT_TERMINAL_PROMPT: '0',
    PAGER: 'cat',
    TERM: 'dumb',
  }
  if (env) {
    for (const [k, v] of Object.entries(env)) {
      if (!SAFE_ENV_NAME_RE.test(k) || BLOCKED_ENV_NAMES.has(k.toUpperCase())) {
        throw new SshWorkspaceError(
          'invalid_target',
          `Disallowed environment variable name: ${k}`,
        )
      }
      if (CONTROL_CHARS_RE.test(v)) {
        throw new SshWorkspaceError(
          'invalid_target',
          `Environment variable ${k} contains disallowed control characters`,
        )
      }
      merged[k] = v
    }
  }
  return Object.entries(merged)
    .map(([k, v]) => `${k}=${posixShellQuote(v)}`)
    .join(' ')
}

export function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex')
}

export function formatSshSha256Fingerprint(digestBytes: Buffer): string {
  return `SHA256:${digestBytes.toString('base64').replace(/=+$/, '')}`
}

export function parseFingerprintToSha256Bytes(raw: string | Buffer): Buffer | null {
  if (Buffer.isBuffer(raw)) {
    // Raw Buffers from ssh2 `hostVerifier` (when hostHash is omitted) are wire public-key blobs;
    // ALWAYS hash them with SHA-256 rather than guessing by length.
    return raw.length > 0 ? crypto.createHash('sha256').update(raw).digest() : null
  }
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return null
  if (/^SHA256:/i.test(trimmed)) {
    const b64 = trimmed.slice(7).trim()
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null
    const buf = Buffer.from(b64, 'base64')
    return buf.length === 32 ? buf : null
  }
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex')
  }
  const parts = trimmed.split(/\s+/)
  const maybeB64 = parts.length >= 2 && /^(?:ssh-|ecdsa-|sk-)/i.test(parts[0]!) ? parts[1]! : trimmed
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(maybeB64) && maybeB64.length >= 24) {
    const blob = Buffer.from(maybeB64, 'base64')
    if (blob.length > 0) return crypto.createHash('sha256').update(blob).digest()
  }
  return null
}

function constantTimeBufferEqual(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

function knownHostPatternMatches(pattern: string, host: string, port: number): boolean {
  const token = port === 22 ? host.toLowerCase() : `[${host.toLowerCase()}]:${port}`
  const p = pattern.trim()
  if (!p || p.startsWith('!') || p.includes('*') || p.includes('?')) {
    return false
  }
  if (p.startsWith('|1|')) {
    const segs = p.split('|')
    if (segs.length !== 4) return false
    const salt = Buffer.from(segs[2]!, 'base64')
    const expectedHash = Buffer.from(segs[3]!, 'base64')
    if (salt.length === 0 || expectedHash.length !== 20) return false
    const actualHash = crypto.createHmac('sha1', salt).update(token).digest()
    return constantTimeBufferEqual(actualHash, expectedHash)
  }
  return p.toLowerCase() === token
}

interface ParsedKnownHostsMatch {
  matchedAllowed: boolean
  matchedRevoked: boolean
  hostEntryCount: number
}

function evaluateKnownHostsLines(
  lines: readonly string[],
  host: string,
  port: number,
  presentedSha256: Buffer,
): ParsedKnownHostsMatch {
  let matchedAllowed = false
  let matchedRevoked = false
  let hostEntryCount = 0

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const tokens = line.split(/\s+/)
    let marker: string | null = null
    let idx = 0
    if (tokens[0]?.startsWith('@')) {
      marker = tokens[0]
      idx = 1
    }
    if (tokens.length < idx + 3) continue
    const hostPatterns = tokens[idx]!.split(',')
    const keyB64 = tokens[idx + 2]!
    const hostMatched = hostPatterns.some((pat) => knownHostPatternMatches(pat, host, port))
    if (!hostMatched) continue
    hostEntryCount += 1

    const keyBlob = Buffer.from(keyB64, 'base64')
    if (keyBlob.length === 0) continue
    const entrySha256 = crypto.createHash('sha256').update(keyBlob).digest()
    if (!constantTimeBufferEqual(presentedSha256, entrySha256)) continue
    if (marker === '@revoked') {
      matchedRevoked = true
    } else if (!marker) {
      matchedAllowed = true
    }
  }

  return { matchedAllowed, matchedRevoked, hostEntryCount }
}

/**
 * Strictly verify a server's presented SSH host key against pinned SHA-256 fingerprints
 * and/or OpenSSH `known_hosts` entries. Fails closed unless `strictHostKeyChecking === 'off_test_only'`.
 */
export function verifyPresentedHostKey(
  presentedKey: Buffer | string,
  target: Pick<
    SshWorkspaceTarget,
    | 'host'
    | 'port'
    | 'strictHostKeyChecking'
    | 'pinnedHostKeyFingerprints'
    | 'knownHostsPath'
    | 'knownHostsEntries'
  >,
): { verified: true; fingerprint: string; source: 'pinned' | 'known_hosts' | 'test_bypass' } {
  const mode = target.strictHostKeyChecking ?? 'strict'
  const presentedSha256 = parseFingerprintToSha256Bytes(presentedKey)
  if (!presentedSha256) {
    throw new SshHostKeyError(
      'host_key_unverified',
      `Server ${target.host} presented an invalid or empty SSH host key`,
    )
  }
  const fingerprint = formatSshSha256Fingerprint(presentedSha256)
  if (mode === 'off_test_only') {
    return { verified: true, fingerprint, source: 'test_bypass' }
  }

  const host = assertSafeHost(target.host)
  const port = assertSafePort(target.port ?? 22)
  const pins = target.pinnedHostKeyFingerprints ?? []
  const knownLines: string[] = [...(target.knownHostsEntries ?? [])]
  if (target.knownHostsPath) {
    try {
      const fileContent = readFileSync(target.knownHostsPath, 'utf8')
      knownLines.push(...fileContent.split(/\r?\n/))
    } catch (err) {
      // Always fail closed if an explicitly configured knownHostsPath cannot be read
      // (prevents silently skipping @revoked entries when pinnedHostKeyFingerprints is also set).
      throw new SshHostKeyError(
        'host_key_unverified',
        `Cannot read known_hosts file (${target.knownHostsPath}): ${err instanceof Error ? err.message : String(err)}`,
        { host, port, fingerprint },
      )
    }
  }

  const khEval = evaluateKnownHostsLines(knownLines, host, port, presentedSha256)
  if (khEval.matchedRevoked) {
    throw new SshHostKeyError(
      'host_key_revoked',
      `SSH host key for ${host}:${port} (${fingerprint}) is explicitly @revoked in known_hosts`,
      { host, port, fingerprint },
    )
  }

  if (pins.length > 0) {
    for (const pin of pins) {
      const expected = parseFingerprintToSha256Bytes(pin)
      if (expected && constantTimeBufferEqual(presentedSha256, expected)) {
        return { verified: true, fingerprint, source: 'pinned' }
      }
    }
  }

  if (khEval.matchedAllowed) {
    return { verified: true, fingerprint, source: 'known_hosts' }
  }

  if (pins.length === 0 && khEval.hostEntryCount === 0) {
    throw new SshHostKeyError(
      'host_key_unverified',
      `Strict SSH host-key verification rejected ${host}:${port} (${fingerprint}): no pinned fingerprint or known_hosts entry configured (blind TOFU is forbidden)`,
      { host, port, fingerprint },
    )
  }

  throw new SshHostKeyError(
    'host_key_mismatch',
    `SSH host key mismatch for ${host}:${port}: presented ${fingerprint} does not match pinned fingerprint or known_hosts`,
    { host, port, fingerprint },
  )
}

export function buildCompactUnifiedDiff(
  filePath: string,
  beforeText: string,
  afterText: string,
  maxLines = 80,
): string {
  if (beforeText === afterText) return ''
  const oldLines = beforeText.split('\n')
  const newLines = afterText.split('\n')
  let prefix = 0
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1
  }
  let suffix = 0
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const ctxStart = Math.max(0, prefix - 2)
  const oldEnd = oldLines.length - suffix
  const newEnd = newLines.length - suffix
  const ctxAfterEnd = Math.min(oldLines.length, oldEnd + 2)

  const out: string[] = [
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -${ctxStart + 1},${Math.max(0, oldEnd - ctxStart + (ctxAfterEnd - oldEnd))} +${ctxStart + 1},${Math.max(0, newEnd - ctxStart + (ctxAfterEnd - oldEnd))} @@`,
  ]
  for (let i = ctxStart; i < prefix; i += 1) out.push(` ${oldLines[i]}`)
  for (let i = prefix; i < oldEnd; i += 1) out.push(`-${oldLines[i]}`)
  for (let i = prefix; i < newEnd; i += 1) out.push(`+${newLines[i]}`)
  for (let i = oldEnd; i < ctxAfterEnd; i += 1) out.push(` ${oldLines[i]}`)

  if (out.length > maxLines) {
    return `${out.slice(0, maxLines).join('\n')}\n... (${out.length - maxLines} more diff lines omitted)`
  }
  return out.join('\n')
}
