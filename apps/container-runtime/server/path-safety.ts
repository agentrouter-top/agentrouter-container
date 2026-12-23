// Strict sandbox path & filename safety utilities (cross-platform: Linux, macOS, Windows).
// Mirrors packages/agent-bridge/src/path-safety.ts so server-side PVC storage enforces identical invariants.
import path from 'node:path'

const WINDOWS_RESERVED_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
])

const MAX_SEGMENT_LEN = 120

export function sanitizeSegment(raw: string): string {
  let cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/g, '_')
    .replace(/[<>:"/\\|?*]/g, '_')
    .trim()
    .replace(/[. ]+$/g, '')

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    cleaned = 'file'
  }

  const dotIdx = cleaned.indexOf('.')
  const baseName = (dotIdx === -1 ? cleaned : cleaned.slice(0, dotIdx)).toUpperCase()
  if (WINDOWS_RESERVED_NAMES.has(baseName)) {
    cleaned = `_${cleaned}`
  }

  if (cleaned.length > MAX_SEGMENT_LEN) {
    const ext = path.extname(cleaned)
    if (ext && ext.length < 20) {
      cleaned = `${cleaned.slice(0, MAX_SEGMENT_LEN - ext.length)}${ext}`
    } else {
      cleaned = cleaned.slice(0, MAX_SEGMENT_LEN)
    }
  }

  return cleaned
}

export function safeEntitySegment(raw: string, fallback = 'unknown'): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 96)
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return fallback
  }
  return cleaned
}

export function sanitizeRelativeSegments(rawPath: string): string[] {
  if (!rawPath || rawPath.includes('\0')) {
    throw new Error(`Unsafe sandbox path: ${JSON.stringify(rawPath)}`)
  }
  if (/^[a-zA-Z]:/.test(rawPath) || rawPath.startsWith('/') || rawPath.startsWith('\\')) {
    throw new Error(`Absolute sandbox path is not allowed: ${JSON.stringify(rawPath)}`)
  }
  const rawSegments = rawPath.split(/[\\/]+/).filter(Boolean)
  if (rawSegments.length === 0) {
    throw new Error(`Empty sandbox path: ${JSON.stringify(rawPath)}`)
  }
  const safeSegments: string[] = []
  for (const seg of rawSegments) {
    if (seg === '..' || seg === '.') {
      throw new Error(`Path traversal segment "${seg}" is not allowed in: ${JSON.stringify(rawPath)}`)
    }
    safeSegments.push(sanitizeSegment(seg))
  }
  return safeSegments
}

export function resolveContainedPath(rootDir: string, ...segments: string[]): string {
  const resolvedRoot = path.resolve(rootDir)
  const resolved = path.resolve(resolvedRoot, ...segments)
  const rel = path.relative(resolvedRoot, resolved)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Resolved path escaped storage root: ${resolved}`)
  }
  return resolved
}
