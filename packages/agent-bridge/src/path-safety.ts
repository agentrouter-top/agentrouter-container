// Safe local sandbox path & filename utilities.
// Prevents path traversal, Windows reserved device names, illegal filename characters,
// and ensures every local read/write stays strictly inside the project's isolated sandbox directory.
import { lstat, realpath } from 'node:fs/promises'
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

/** Sanitize a single filename or directory segment safely across Windows, macOS, and Linux. */
export function sanitizeSegment(raw: string): string {
  // Replace control characters, null bytes, and Windows-illegal characters.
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

/** Build a safe, deterministic local project folder name (`prj_<id>`). */
export function safeProjectDirName(projectId: string): string {
  const safeId = projectId.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+|_+$/g, '') || 'unknown'
  return safeId.startsWith('prj_') ? safeId : `prj_${safeId}`
}

/**
 * Sanitize a remote relative path into safe path segments.
 * Rejects any traversal segments (`..`) or Windows drive prefixes (`C:`).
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

/**
 * Resolve a safe destination path strictly inside `<projectDir>/<subdir>/...`.
 * Throws if the resolved path would ever escape `<projectDir>/<subdir>`.
 */
export function resolveSafeSandboxPath(
  projectDir: string,
  subdir: string,
  relativePath: string,
): string {
  const safeSubdir = sanitizeSegment(subdir)
  const root = path.resolve(projectDir, safeSubdir)
  const segments = sanitizeRelativeSegments(relativePath)
  const resolved = path.resolve(root, ...segments)
  const rel = path.relative(root, resolved)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Resolved path escaped sandbox root: ${resolved}`)
  }
  return resolved
}

/**
 * Verify that `candidatePath` is strictly contained inside `rootDir` BOTH lexically
 * AND physically on disk — rejecting any symlink or Windows directory junction anywhere
 * along the path inside `rootDir` (and verifying `realpath` containment for existing ancestors).
 */
export async function isPathSafelyInsideRoot(
  rootDir: string,
  candidatePath: string,
): Promise<boolean> {
  const resolvedRoot = path.resolve(rootDir)
  const resolvedTarget = path.resolve(candidatePath)
  const rel = path.relative(resolvedRoot, resolvedTarget)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return false
  }

  const segments = rel.split(path.sep).filter(Boolean)
  let cursor = resolvedRoot
  let deepestExisting = resolvedRoot

  for (const seg of segments) {
    cursor = path.join(cursor, seg)
    try {
      const st = await lstat(cursor)
      if (st.isSymbolicLink()) return false
      deepestExisting = cursor
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') break
      return false
    }
  }

  try {
    const realRoot = await realpath(resolvedRoot)
    const realExisting = await realpath(deepestExisting)
    if (realExisting === realRoot) return true
    const realRel = path.relative(realRoot, realExisting)
    return Boolean(realRel && !realRel.startsWith('..') && !path.isAbsolute(realRel))
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    // Root may not exist yet before initial mkdir; lexical + lstat checks above already passed.
    return code === 'ENOENT'
  }
}

export async function assertPathSafelyInsideRoot(
  rootDir: string,
  candidatePath: string,
): Promise<void> {
  if (!(await isPathSafelyInsideRoot(rootDir, candidatePath))) {
    throw new Error(
      `Refusing symlink/junction or out-of-sandbox path outside ${rootDir}: ${candidatePath}`,
    )
  }
}
