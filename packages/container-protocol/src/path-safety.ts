// Canonical, pure zero-Node path normalization, sanitization & validation helpers.
// Single Source of Truth shared across `@agentrouter-top/container-protocol`,
// `apps/container-runtime`, `packages/agent-bridge`, and browser/edge consumers.
// Strictly zero `node:*` imports so this module works identically in Node, browsers, and workers.

export const WINDOWS_RESERVED_NAMES: ReadonlySet<string> = new Set([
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

export const MAX_SANDBOX_SEGMENT_LEN = 120
export const MAX_DELIVERABLE_REL_PATH_LEN = 256

/**
 * Matches standard ASCII file extensions (e.g. `.txt`, `.md`, `.json`, `.7z`, `.3gp`),
 * while avoiding mistaking numeric version folders (`v1.4`) or CJK numbered folders (`01.正式件`)
 * for filenames with extensions.
 */
export const LIKELY_FILE_EXT_RE = /^\.(?:[a-z][a-z0-9]{0,11}|7z|3gp)$/i

/** Pure POSIX-equivalent extname extraction for a path or single segment (zero `node:path`). */
export function extractSegmentExtname(segment: string): string {
  const s = String(segment ?? '').replace(/[\\/]+$/, '')
  if (!s) return ''
  const slashIdx = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'))
  const base = slashIdx === -1 ? s : s.slice(slashIdx + 1)
  if (!base || base === '.' || base === '..') return ''
  const dotIdx = base.lastIndexOf('.')
  if (dotIdx <= 0) return ''
  return base.slice(dotIdx)
}

/** Sanitize a single filename or directory segment safely across Windows, macOS, and Linux. */
export function sanitizeSegment(raw: string): string {
  let cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/g, '_')
    .replace(/[<>:"/\\|?*]/g, '_')
    .trim()
    .replace(/[. ]+$/g, '')

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    cleaned = 'file'
  }

  // Guard Windows reserved device names (e.g. CON, NUL.txt).
  const dotIdx = cleaned.indexOf('.')
  const baseName = (dotIdx === -1 ? cleaned : cleaned.slice(0, dotIdx)).toUpperCase()
  if (WINDOWS_RESERVED_NAMES.has(baseName)) {
    cleaned = `_${cleaned}`
  }

  // Cap segment length while preserving extension when possible.
  if (cleaned.length > MAX_SANDBOX_SEGMENT_LEN) {
    const ext = extractSegmentExtname(cleaned)
    if (ext && ext.length < 20) {
      cleaned = `${cleaned.slice(0, MAX_SANDBOX_SEGMENT_LEN - ext.length)}${ext}`
    } else {
      cleaned = cleaned.slice(0, MAX_SANDBOX_SEGMENT_LEN)
    }
  }

  return cleaned
}

/** Sanitize a storage/tenant/project entity identifier into a safe path segment. */
export function safeEntitySegment(raw: string, fallback = 'unknown'): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 96)
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return fallback
  }
  return cleaned
}

/** Build a safe, deterministic local project folder name (`prj_<id>`). */
export function safeProjectDirName(projectId: string): string {
  const safeId = projectId.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+|_+$/g, '') || 'unknown'
  return safeId.startsWith('prj_') ? safeId : `prj_${safeId}`
}

/**
 * Sanitize a relative path into safe path segments.
 * Rejects empty paths, null bytes, traversal segments (`.` / `..`), leading slashes,
 * and Windows drive prefixes (`C:`).
 */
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

/** Normalize a relative path into a POSIX `/`-joined safe relative path string. */
export function normalizePosixRelativePath(rawPath: string): string {
  return sanitizeRelativeSegments(rawPath).join('/')
}

/** Returns true when a path segment appears to end with a real file extension. */
export function hasLikelyFileExtension(segment: string): boolean {
  const ext = extractSegmentExtname(String(segment ?? '').trim())
  return Boolean(ext && LIKELY_FILE_EXT_RE.test(ext))
}

/**
 * Validate and sanitize a single deliverable filename (no path separators, traversal,
 * null bytes, control chars, drive letters, or reserved `.ar-*` prefix).
 */
export function sanitizeDeliverableFilename(
  rawName: string,
  options?: { allowPinnedReadmeName?: boolean },
): string {
  const trimmed = String(rawName ?? '').trim()
  if (
    !trimmed ||
    trimmed.length > MAX_DELIVERABLE_REL_PATH_LEN ||
    /[\u0000-\u001f\u007f]/.test(trimmed) ||
    /^[a-zA-Z]:/.test(trimmed) ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed === '.' ||
    trimmed === '..' ||
    /^\.ar-/i.test(trimmed)
  ) {
    throw new Error(`Unsafe deliverable filename: ${JSON.stringify(rawName)}`)
  }
  const safe = sanitizeSegment(trimmed)
  if (/^\.ar-/i.test(safe)) {
    throw new Error(`Reserved internal deliverable filename is not allowed: ${JSON.stringify(rawName)}`)
  }
  if (!options?.allowPinnedReadmeName && safe.toLowerCase() === 'readme.md') {
    throw new Error(`Pinned project brief "${safe}" cannot be published as a deliverable`)
  }
  return safe
}

/**
 * Sanitize an optional clean relative path for deliverables (e.g. `reports/summary.txt`).
 * Rejects path traversal (`.` / `..`), reserved `.ar-*` segments, null bytes, control characters,
 * leading slashes, Windows drive letters, and paths exceeding 256 characters.
 *
 * When `rawPath` is a directory path (ends with `/` or `\`, or has no file extension while
 * `fallbackFilename` has a file extension and differs from the last segment), auto-joins
 * `<cleanDir>/<safeFallback>` to prevent distinct files from colliding onto the same directory.
 */
export function sanitizeDeliverableRelativePath(
  rawPath: string,
  fallbackFilename?: string,
): { remotePath: string; filename: string } {
  const raw = String(rawPath ?? '').trim()
  if (!raw || raw.length > MAX_DELIVERABLE_REL_PATH_LEN || /[\u0000-\u001f\u007f]/.test(raw)) {
    throw new Error(`Unsafe deliverable relativePath: ${JSON.stringify(rawPath)}`)
  }
  if (/^[a-zA-Z]:/.test(raw) || raw.startsWith('/') || raw.startsWith('\\')) {
    throw new Error(`Absolute deliverable relativePath is not allowed: ${JSON.stringify(rawPath)}`)
  }
  const trailingSlash = raw.endsWith('/') || raw.endsWith('\\')
  const rawSegments = raw.split(/[\\/]+/).filter(Boolean)
  if (rawSegments.length === 0) {
    throw new Error(`Empty deliverable relativePath: ${JSON.stringify(rawPath)}`)
  }
  const safeSegments: string[] = []
  for (const seg of rawSegments) {
    if (seg === '.' || seg === '..') {
      throw new Error(
        `Path traversal segment "${seg}" is not allowed in deliverable path: ${JSON.stringify(rawPath)}`,
      )
    }
    if (/^\.ar-/i.test(seg)) {
      throw new Error(
        `Reserved internal segment "${seg}" is not allowed in deliverable path: ${JSON.stringify(rawPath)}`,
      )
    }
    const clean = sanitizeSegment(seg)
    if (/^\.ar-/i.test(clean)) {
      throw new Error(
        `Reserved internal segment "${clean}" is not allowed in deliverable path: ${JSON.stringify(rawPath)}`,
      )
    }
    safeSegments.push(clean)
  }
  if (trailingSlash) {
    if (!fallbackFilename) {
      throw new Error(`Trailing-slash deliverable path requires a filename: ${JSON.stringify(rawPath)}`)
    }
    safeSegments.push(sanitizeDeliverableFilename(fallbackFilename, { allowPinnedReadmeName: true }))
  } else if (fallbackFilename) {
    const lastSegment = safeSegments[safeSegments.length - 1]!
    if (!hasLikelyFileExtension(lastSegment)) {
      const safeFallback = sanitizeDeliverableFilename(fallbackFilename, {
        allowPinnedReadmeName: true,
      })
      if (
        hasLikelyFileExtension(safeFallback) &&
        lastSegment.toLowerCase() !== safeFallback.toLowerCase()
      ) {
        safeSegments.push(safeFallback)
      }
    }
  }
  const remotePath = safeSegments.join('/')
  if (remotePath.length > MAX_DELIVERABLE_REL_PATH_LEN) {
    throw new Error(
      `Deliverable relativePath exceeds ${MAX_DELIVERABLE_REL_PATH_LEN} characters: ${remotePath.length}`,
    )
  }
  const lowerRemote = remotePath.toLowerCase()
  if (lowerRemote === 'readme.md' || lowerRemote === 'deliverables/readme.md') {
    throw new Error(`Pinned project brief "${remotePath}" cannot be published as a deliverable`)
  }
  const filename = safeSegments[safeSegments.length - 1]!
  return { remotePath, filename }
}
