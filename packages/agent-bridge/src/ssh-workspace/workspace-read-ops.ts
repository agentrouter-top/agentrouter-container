// SFTP-backed read-only workspace primitives: `ssh_read_file` and `ssh_list_dir`.
import path from 'node:path'
import {
  redactSshSecrets,
  resolveRemoteWorkspacePath,
  sha256Hex,
} from './host-key-and-safety.ts'
import type { SshWorkspacePool } from './pool.ts'
import {
  SshWorkspaceError,
  type SshApprovalVerifier,
  type SshPolicyMode,
  type SshSftpSession,
  type SshWorkspaceTarget,
} from './types.ts'

const DEFAULT_READ_MAX_BYTES = 256 * 1024
const HARD_READ_MAX_BYTES = 1024 * 1024
const DEFAULT_LIST_MAX_ENTRIES = 200
const HARD_LIST_MAX_ENTRIES = 1_000

export interface SshWorkspaceContext {
  pool: SshWorkspacePool
  target: SshWorkspaceTarget
  policyMode: SshPolicyMode
  approvalVerifier?: SshApprovalVerifier
  extraSecrets: readonly string[]
}

export interface SshReadFileInput {
  path: string
  startLine?: number
  endLine?: number
  maxBytes?: number
  redactSecrets?: boolean
}

export interface SshReadFileResult {
  path: string
  relativePath: string
  content: string
  binary: boolean
  bytes: number
  sha256: string
  totalLines: number
  startLine: number
  endLine: number
  truncated: boolean
}

export interface SshListDirInput {
  path?: string
  maxEntries?: number
  includeHidden?: boolean
  recursive?: boolean
  maxDepth?: number
}

export interface SshListDirEntry {
  name: string
  relativePath: string
  kind: 'file' | 'dir' | 'symlink' | 'other'
  bytes: number
  mode: number
  mtimeIso: string
}

export interface SshListDirResult {
  path: string
  relativePath: string
  entries: SshListDirEntry[]
  truncated: boolean
}

export function isSftpNotFoundError(err: unknown): boolean {
  if (!(err instanceof SshWorkspaceError) || err.code !== 'sftp_error') return false
  return err.details?.causeCode === 'ENOENT'
}

function isPathInsideCanonicalRoot(canonicalRoot: string, candidate: string): boolean {
  const root = path.posix.normalize(canonicalRoot).replace(/\/+$/, '') || '/'
  const norm = path.posix.normalize(candidate).replace(/\/+$/, '') || '/'
  const prefix = root === '/' ? '/' : `${root}/`
  return norm === root || norm.startsWith(prefix)
}

/**
 * Verify remote canonical `realpath` containment inside `realpath(workspaceRoot)`.
 * Blocks symlink escapes (`workspaceRoot/link -> /etc`) for reads, listings, edits, and writes.
 */
export async function assertRemoteRealpathContained(
  sftp: SshSftpSession,
  workspaceRoot: string,
  targetAbsPath: string,
  options: { rejectTargetSymlink?: boolean; allowMissingLeaf?: boolean } = {},
): Promise<{ canonicalRoot: string; existed: boolean }> {
  const canonicalRoot = await sftp.realpath(workspaceRoot)
  try {
    const lst = await sftp.lstat(targetAbsPath)
    if (options.rejectTargetSymlink && lst.isSymbolicLink) {
      throw new SshWorkspaceError(
        'invalid_path',
        `Refusing to mutate symbolic link target: ${targetAbsPath}`,
      )
    }
    const realTarget = await sftp.realpath(targetAbsPath)
    if (!isPathInsideCanonicalRoot(canonicalRoot, realTarget)) {
      throw new SshWorkspaceError(
        'invalid_path',
        `Remote symlink target escapes workspaceRoot (${canonicalRoot}): ${targetAbsPath}`,
      )
    }
    return { canonicalRoot, existed: true }
  } catch (err) {
    if (!options.allowMissingLeaf || !isSftpNotFoundError(err)) {
      throw err
    }
  }

  // Leaf does not exist yet (writeFile create): verify deepest existing ancestor stays inside canonicalRoot.
  let ancestor = path.posix.dirname(targetAbsPath)
  while (ancestor && ancestor !== '/' && ancestor.length >= workspaceRoot.length) {
    try {
      const realAnc = await sftp.realpath(ancestor)
      if (!isPathInsideCanonicalRoot(canonicalRoot, realAnc)) {
        throw new SshWorkspaceError(
          'invalid_path',
          `Remote parent symlink escapes workspaceRoot (${canonicalRoot}): ${ancestor}`,
        )
      }
      return { canonicalRoot, existed: false }
    } catch (err) {
      if (!isSftpNotFoundError(err)) throw err
      const next = path.posix.dirname(ancestor)
      if (next === ancestor) break
      ancestor = next
    }
  }
  return { canonicalRoot, existed: false }
}

function isLikelyBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096)
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return true
  }
  return false
}

export async function runSshReadFile(
  ctx: SshWorkspaceContext,
  input: SshReadFileInput,
): Promise<SshReadFileResult> {
  const resolved = resolveRemoteWorkspacePath(ctx.target.workspaceRoot, input.path, {
    allowRoot: false,
  })
  const maxBytes = Math.max(1, Math.min(HARD_READ_MAX_BYTES, input.maxBytes ?? DEFAULT_READ_MAX_BYTES))
  return ctx.pool.withSession(
    ctx.target,
    async (session) => {
      const sftp = await session.getSftp()
      await assertRemoteRealpathContained(sftp, ctx.target.workspaceRoot, resolved.absolutePath)
      const { data, truncated } = await sftp.readFile(resolved.absolutePath, maxBytes)
      const digest = sha256Hex(data)
      if (isLikelyBinaryBuffer(data)) {
        return {
          path: resolved.absolutePath,
          relativePath: resolved.relativePath,
          content: '',
          binary: true,
          bytes: data.length,
          sha256: digest,
          totalLines: 0,
          startLine: 0,
          endLine: 0,
          truncated,
        }
      }
      const decoded = input.redactSecrets
        ? redactSshSecrets(data.toString('utf8'), ctx.extraSecrets)
        : data.toString('utf8')
      const allLines = decoded.length === 0 ? [] : decoded.split('\n')
      const totalLines = allLines.length
      const startLine = Math.max(1, Math.floor(input.startLine ?? 1))
      const endLine =
        input.endLine !== undefined
          ? Math.min(totalLines, Math.max(startLine, Math.floor(input.endLine)))
          : totalLines
      const sliced = totalLines === 0 ? '' : allLines.slice(startLine - 1, endLine).join('\n')
      return {
        path: resolved.absolutePath,
        relativePath: resolved.relativePath,
        content: sliced,
        binary: false,
        bytes: data.length,
        sha256: digest,
        totalLines,
        startLine: totalLines === 0 ? 0 : startLine,
        endLine: totalLines === 0 ? 0 : endLine,
        truncated: truncated || endLine < totalLines,
      }
    },
    { idempotent: true },
  )
}

export async function runSshListDir(
  ctx: SshWorkspaceContext,
  input: SshListDirInput = {},
): Promise<SshListDirResult> {
  const resolved = resolveRemoteWorkspacePath(ctx.target.workspaceRoot, input.path ?? '.', {
    allowRoot: true,
  })
  const maxEntries = Math.max(1, Math.min(HARD_LIST_MAX_ENTRIES, input.maxEntries ?? DEFAULT_LIST_MAX_ENTRIES))
  const includeHidden = Boolean(input.includeHidden)
  const maxDepth = input.recursive ? Math.max(1, Math.min(4, input.maxDepth ?? 2)) : 1

  return ctx.pool.withSession(
    ctx.target,
    async (session) => {
      const sftp = await session.getSftp()
      await assertRemoteRealpathContained(sftp, ctx.target.workspaceRoot, resolved.absolutePath)
      const entries: SshListDirEntry[] = []
      let truncated = false

      const walk = async (absDir: string, relBase: string, depth: number): Promise<void> => {
        const items = await sftp.readdir(absDir)
        const sorted = [...items].sort((a, b) =>
          a.isDirectory !== b.isDirectory
            ? a.isDirectory
              ? -1
              : 1
            : a.filename.localeCompare(b.filename),
        )
        for (const item of sorted) {
          if (item.filename === '.' || item.filename === '..') continue
          if (!includeHidden && item.filename.startsWith('.')) continue
          if (entries.length >= maxEntries) {
            truncated = true
            return
          }
          const relPath = relBase === '.' ? item.filename : `${relBase}/${item.filename}`
          const kind: SshListDirEntry['kind'] = item.isSymbolicLink
            ? 'symlink'
            : item.isDirectory
              ? 'dir'
              : item.isFile
                ? 'file'
                : 'other'
          entries.push({
            name: item.filename,
            relativePath: relPath,
            kind,
            bytes: item.size,
            mode: item.mode,
            mtimeIso: Number.isFinite(item.mtimeMs) ? new Date(item.mtimeMs).toISOString() : '',
          })
          if (kind === 'dir' && depth < maxDepth) {
            await walk(path.posix.join(absDir, item.filename), relPath, depth + 1)
            if (truncated) return
          }
        }
      }

      await walk(resolved.absolutePath, resolved.relativePath, 1)
      return { path: resolved.absolutePath, relativePath: resolved.relativePath, entries, truncated }
    },
    { idempotent: true },
  )
}
