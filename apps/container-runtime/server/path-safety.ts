// Strict sandbox path & filename safety utilities (cross-platform: Linux, macOS, Windows).
// Thin Node FS wrapper re-exporting pure protocol helpers from `@agentrouter-top/container-protocol`
// and adding lexical + physical (`lstat` / `realpath`) root confinement with zero duplicated rules.
import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'

export {
  LIKELY_FILE_EXT_RE,
  MAX_DELIVERABLE_REL_PATH_LEN,
  MAX_SANDBOX_SEGMENT_LEN,
  WINDOWS_RESERVED_NAMES,
  extractSegmentExtname,
  hasLikelyFileExtension,
  normalizePosixRelativePath,
  safeEntitySegment,
  safeProjectDirName,
  sanitizeDeliverableFilename,
  sanitizeDeliverableRelativePath,
  sanitizeRelativeSegments,
  sanitizeSegment,
} from '@agentrouter-top/container-protocol'

/**
 * Lexically resolves `segments` under `rootDir` and throws if the resolved path
 * equals `rootDir` or escapes outside it.
 */
export function resolveContainedPath(rootDir: string, ...segments: string[]): string {
  const resolvedRoot = path.resolve(rootDir)
  const resolved = path.resolve(resolvedRoot, ...segments)
  const rel = path.relative(resolvedRoot, resolved)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Resolved path escaped storage root: ${resolved}`)
  }
  return resolved
}

/**
 * Verifies that `candidatePath` is strictly contained inside `rootDir` BOTH lexically
 * AND physically on disk — rejecting any symlink or Windows directory junction anywhere
 * along the path inside `rootDir` and verifying `realpath` containment for existing ancestors.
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

/** Throws if `candidatePath` escapes `rootDir` lexically or via symlinks/junctions. */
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
