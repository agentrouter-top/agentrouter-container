// Strict path & workspace confinement for sandboxd.
// Enforces lexical + lstat + realpath containment under configured sandbox root,
// rejects `..`, absolute escapes, symlinks/junctions, and sensitive host paths,
// and computes symlink-safe workspace artifact diffs.
import crypto from 'node:crypto'
import { lstat, mkdir, readdir, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { SandboxError, type ArtifactsDiff } from './types.ts'

const PROJECT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/

const SENSITIVE_POSIX_PREFIXES = [
  '/etc',
  '/proc',
  '/sys',
  '/dev',
  '/boot',
  '/root',
  '/sbin',
  '/usr/sbin',
  '/var/run',
  '/run',
  '/var/lib/docker',
  '/private/etc',
  '/private/var/run',
]

const SENSITIVE_WINDOWS_PREFIXES = [
  'c:/windows',
  'c:/programdata',
  'c:/program files',
  'c:/program files (x86)',
]

const SENSITIVE_PATH_SEGMENTS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  'docker.sock',
])

const IGNORED_DIFF_DIRS = new Set([
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.git',
  '.pytest_cache',
])

const MAX_DIFF_FILES = 5000
const MAX_HASH_BYTES = 5 * 1024 * 1024

function normalizePosixSlashes(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/+$/, '') || '/'
}

function checkNormalizedPathSensitive(norm: string): boolean {
  const lower = norm.toLowerCase()
  if (norm === '/' || /^[a-z]:$/i.test(lower)) return true

  for (const prefix of SENSITIVE_POSIX_PREFIXES) {
    if (lower === prefix || lower.startsWith(`${prefix}/`)) return true
  }
  for (const prefix of SENSITIVE_WINDOWS_PREFIXES) {
    if (lower === prefix || lower.startsWith(`${prefix}/`)) return true
  }

  const segments = lower.split('/').filter(Boolean)
  for (const seg of segments) {
    if (SENSITIVE_PATH_SEGMENTS.has(seg)) return true
  }
  return false
}

/**
 * Defense-in-depth check blocking sensitive host directories and credential paths.
 */
export function isSensitiveHostPath(targetPath: string): boolean {
  const raw = targetPath.trim()
  if (!raw || CONTROL_CHAR_RE.test(raw)) return true
  if (raw.startsWith('\\\\') || raw.startsWith('//')) return true

  const rawNorm = normalizePosixSlashes(raw)
  if (checkNormalizedPathSensitive(rawNorm)) return true

  const resolvedNorm = normalizePosixSlashes(path.resolve(raw))
  return checkNormalizedPathSensitive(resolvedNorm)
}

export function assertNotSensitiveHostPath(targetPath: string, label = 'path'): void {
  if (isSensitiveHostPath(targetPath)) {
    throw new SandboxError(
      'SENSITIVE_HOST_PATH_REJECTED',
      `Refusing sensitive host ${label}: ${JSON.stringify(targetPath)}`,
      403,
    )
  }
}

export function assertValidProjectId(projectId: string): string {
  const trimmed = String(projectId ?? '').trim()
  if (!trimmed || trimmed === '.' || trimmed === '..' || !PROJECT_ID_RE.test(trimmed)) {
    throw new SandboxError('INVALID_PROJECT_ID', `Unsafe projectId: ${JSON.stringify(projectId)}`, 400)
  }
  return trimmed
}

/**
 * Validate a relative path string: rejects null bytes, control chars, absolute paths,
 * Windows drive prefixes, UNC paths, and `..` traversal segments.
 */
export function parseSafeRelativeSegments(rawPath: string): string[] {
  if (typeof rawPath !== 'string' || CONTROL_CHAR_RE.test(rawPath)) {
    throw new SandboxError('PATH_TRAVERSAL_REJECTED', `Unsafe path: ${JSON.stringify(rawPath)}`, 400)
  }
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed === '.') return []

  if (
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /^[a-zA-Z]:/.test(trimmed) ||
    path.isAbsolute(trimmed)
  ) {
    throw new SandboxError(
      'ABSOLUTE_PATH_REJECTED',
      `Absolute path escape is not allowed: ${JSON.stringify(rawPath)}`,
      403,
    )
  }

  const segments = trimmed.split(/[\\/]+/).filter(Boolean)
  const result: string[] = []
  for (const seg of segments) {
    if (seg === '..') {
      throw new SandboxError(
        'PATH_TRAVERSAL_REJECTED',
        `Path traversal segment ".." is not allowed: ${JSON.stringify(rawPath)}`,
        403,
      )
    }
    if (seg === '.') continue
    if (SENSITIVE_PATH_SEGMENTS.has(seg.toLowerCase())) {
      throw new SandboxError(
        'SENSITIVE_HOST_PATH_REJECTED',
        `Sensitive path segment "${seg}" is not allowed: ${JSON.stringify(rawPath)}`,
        403,
      )
    }
    result.push(seg)
  }
  return result
}

function isContainedLexically(rootDir: string, candidatePath: string, allowEqual: boolean): boolean {
  const rel = path.relative(rootDir, candidatePath)
  if (rel === '') return allowEqual
  return !rel.startsWith('..') && !path.isAbsolute(rel)
}

/**
 * Resolve `relativePath` strictly inside `rootDir` with both lexical AND physical
 * (`lstat` + `realpath`) confinement, rejecting any symlink or junction along the path.
 */
export async function resolveConfinedPath(
  rootDir: string,
  relativePath: string,
  options?: { allowRoot?: boolean; mustExist?: boolean },
): Promise<{ hostPath: string; relPosixPath: string }> {
  const allowRoot = options?.allowRoot ?? true
  const mustExist = options?.mustExist ?? false

  const resolvedRoot = path.resolve(rootDir)
  assertNotSensitiveHostPath(resolvedRoot, 'sandbox root')

  let realRoot: string
  try {
    realRoot = await realpath(resolvedRoot)
  } catch (err) {
    throw new SandboxError(
      'SANDBOX_ROOT_UNAVAILABLE',
      `Sandbox root does not exist or is inaccessible: ${resolvedRoot} (${(err as Error).message})`,
      500,
    )
  }
  assertNotSensitiveHostPath(realRoot, 'sandbox real root')

  const segments = parseSafeRelativeSegments(relativePath)
  if (segments.length === 0) {
    if (!allowRoot) {
      throw new SandboxError('PATH_CONFINEMENT_VIOLATION', 'Target path cannot equal root directory.', 403)
    }
    return { hostPath: realRoot, relPosixPath: '' }
  }

  const candidate = path.resolve(realRoot, ...segments)
  if (!isContainedLexically(realRoot, candidate, allowRoot)) {
    throw new SandboxError(
      'PATH_TRAVERSAL_REJECTED',
      `Resolved path escaped confined root: ${JSON.stringify(relativePath)}`,
      403,
    )
  }

  // Walk every segment with lstat to reject symlinks & junctions even when dangling.
  let cursor = realRoot
  let deepestExisting = realRoot
  let missingEncountered = false

  for (const seg of segments) {
    cursor = path.join(cursor, seg)
    try {
      const st = await lstat(cursor)
      if (st.isSymbolicLink()) {
        throw new SandboxError(
          'SYMLINK_ESCAPE_REJECTED',
          `Symlink/junction is forbidden inside confined sandbox path: ${JSON.stringify(relativePath)}`,
          403,
        )
      }
      deepestExisting = cursor
    } catch (err) {
      if (err instanceof SandboxError) throw err
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') {
        missingEncountered = true
        break
      }
      throw new SandboxError('PATH_STAT_FAILED', `Failed to inspect path: ${(err as Error).message}`, 403)
    }
  }

  if (mustExist && missingEncountered) {
    throw new SandboxError('PATH_NOT_FOUND', `Confined path does not exist: ${JSON.stringify(relativePath)}`, 400)
  }

  const realExisting = await realpath(deepestExisting)
  if (!isContainedLexically(realRoot, realExisting, true)) {
    throw new SandboxError(
      'SYMLINK_ESCAPE_REJECTED',
      `Physical realpath escaped confined root: ${JSON.stringify(relativePath)}`,
      403,
    )
  }
  assertNotSensitiveHostPath(candidate, 'target path')

  return {
    hostPath: candidate,
    relPosixPath: segments.join('/'),
  }
}

/**
 * Resolve and confine a project's workspace root inside `sandboxRoot`.
 * Accepts either a relative `tokenWorkspaceRoot` (e.g. `prj_alpha`) or an absolute path
 * that physically resides strictly inside `sandboxRoot` (never equal to `sandboxRoot`).
 */
export async function resolveProjectWorkspaceRoot(
  sandboxRoot: string,
  tokenWorkspaceRoot: string,
  projectId: string,
  options?: { ensureExists?: boolean },
): Promise<string> {
  assertValidProjectId(projectId)
  if (typeof tokenWorkspaceRoot !== 'string' || !tokenWorkspaceRoot.trim() || CONTROL_CHAR_RE.test(tokenWorkspaceRoot)) {
    throw new SandboxError('INVALID_WORKSPACE_ROOT', 'Invalid workspaceRoot in execution token.', 403)
  }

  const resolvedSandboxRoot = path.resolve(sandboxRoot)
  assertNotSensitiveHostPath(resolvedSandboxRoot, 'sandbox root')
  if (options?.ensureExists) {
    await mkdir(resolvedSandboxRoot, { recursive: true })
  }
  const realSandboxRoot = await realpath(resolvedSandboxRoot)
  assertNotSensitiveHostPath(realSandboxRoot, 'sandbox real root')

  const trimmed = tokenWorkspaceRoot.trim()
  let relativeWorkspace: string

  if (path.isAbsolute(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[a-zA-Z]:/.test(trimmed)) {
    // Absolute workspaceRoot in token must be strictly inside realSandboxRoot (both lexically and physically).
    assertNotSensitiveHostPath(trimmed, 'workspace root')
    const resolvedCandidate = path.resolve(trimmed)
    let normalizedCandidate = resolvedCandidate
    try {
      const st = await lstat(resolvedCandidate)
      if (st.isSymbolicLink()) {
        throw new SandboxError('SYMLINK_ESCAPE_REJECTED', 'Workspace root cannot be a symlink.', 403)
      }
      normalizedCandidate = await realpath(resolvedCandidate)
    } catch (err) {
      if (err instanceof SandboxError) throw err
      const code = (err as NodeJS.ErrnoException)?.code
      if (code !== 'ENOENT') {
        throw new SandboxError('WORKSPACE_ROOT_REJECTED', `Cannot access workspaceRoot: ${(err as Error).message}`, 403)
      }
    }

    const rel = path.relative(realSandboxRoot, normalizedCandidate)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new SandboxError(
        'WORKSPACE_ESCAPE_REJECTED',
        `Token workspaceRoot escapes configured sandbox root: ${JSON.stringify(tokenWorkspaceRoot)}`,
        403,
      )
    }
    relativeWorkspace = rel
  } else {
    relativeWorkspace = trimmed
  }

  const { hostPath } = await resolveConfinedPath(realSandboxRoot, relativeWorkspace, {
    allowRoot: false,
    mustExist: false,
  })

  if (options?.ensureExists) {
    await mkdir(hostPath, { recursive: true })
    // Re-verify post-mkdir realpath containment
    const realWs = await realpath(hostPath)
    if (!isContainedLexically(realSandboxRoot, realWs, false)) {
      throw new SandboxError('SYMLINK_ESCAPE_REJECTED', 'Workspace root escaped sandbox root after mkdir.', 403)
    }
    return realWs
  }

  return hostPath
}

/**
 * Resolve execution working directory strictly inside `workspaceRoot`.
 */
export async function resolveExecutionCwd(
  workspaceRoot: string,
  requestedCwd?: string,
  options?: { ensureExists?: boolean },
): Promise<{ hostCwd: string; containerRelCwd: string }> {
  const { hostPath, relPosixPath } = await resolveConfinedPath(workspaceRoot, requestedCwd ?? '', {
    allowRoot: true,
    mustExist: !options?.ensureExists,
  })
  if (options?.ensureExists) {
    await mkdir(hostPath, { recursive: true })
    const realWs = await realpath(workspaceRoot)
    const realCwd = await realpath(hostPath)
    if (!isContainedLexically(realWs, realCwd, true)) {
      throw new SandboxError('SYMLINK_ESCAPE_REJECTED', 'Execution cwd escaped workspace root.', 403)
    }
    return { hostCwd: realCwd, containerRelCwd: relPosixPath }
  }
  return { hostCwd: hostPath, containerRelCwd: relPosixPath }
}

export interface FileFingerprint {
  size: number
  mtimeMs: number
  sha256: string | null
}

export type WorkspaceSnapshot = Map<string, FileFingerprint>

/**
 * Capture a symlink-safe fingerprint snapshot of files inside `workspaceRoot`
 * to compute `artifactsDiff` after command execution.
 */
export async function snapshotWorkspace(
  workspaceRoot: string,
  maxFiles = MAX_DIFF_FILES,
): Promise<WorkspaceSnapshot> {
  const snapshot: WorkspaceSnapshot = new Map()
  let realRoot: string
  try {
    realRoot = await realpath(workspaceRoot)
  } catch {
    return snapshot
  }

  async function walk(dir: string, relPrefix: string): Promise<void> {
    if (snapshot.size >= maxFiles) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (snapshot.size >= maxFiles) return
      const name = entry.name
      const fullPath = path.join(dir, name)
      const relPath = relPrefix ? `${relPrefix}/${name}` : name

      let st
      try {
        st = await lstat(fullPath)
      } catch {
        continue
      }
      // Never traverse or hash symlinks (prevents symlink exfiltration via artifactsDiff)
      if (st.isSymbolicLink()) continue

      if (st.isDirectory()) {
        if (IGNORED_DIFF_DIRS.has(name)) continue
        await walk(fullPath, relPath)
      } else if (st.isFile()) {
        let sha256: string | null = null
        if (st.size <= MAX_HASH_BYTES) {
          try {
            const buf = await readFile(fullPath)
            sha256 = crypto.createHash('sha256').update(buf).digest('hex')
          } catch {
            sha256 = null
          }
        }
        snapshot.set(relPath, { size: st.size, mtimeMs: Math.trunc(st.mtimeMs), sha256 })
      }
    }
  }

  await walk(realRoot, '')
  return snapshot
}

/**
 * Compute deterministic created / modified / deleted relative file lists between two snapshots.
 */
export function diffWorkspaceSnapshots(
  before: WorkspaceSnapshot,
  after: WorkspaceSnapshot,
): ArtifactsDiff {
  const created: string[] = []
  const modified: string[] = []
  const deleted: string[] = []

  for (const [relPath, afterMeta] of after) {
    const beforeMeta = before.get(relPath)
    if (!beforeMeta) {
      created.push(relPath)
    } else if (
      beforeMeta.size !== afterMeta.size ||
      (beforeMeta.sha256 && afterMeta.sha256
        ? beforeMeta.sha256 !== afterMeta.sha256
        : beforeMeta.mtimeMs !== afterMeta.mtimeMs)
    ) {
      modified.push(relPath)
    }
  }

  for (const relPath of before.keys()) {
    if (!after.has(relPath)) {
      deleted.push(relPath)
    }
  }

  created.sort()
  modified.sort()
  deleted.sort()
  return { created, modified, deleted }
}
