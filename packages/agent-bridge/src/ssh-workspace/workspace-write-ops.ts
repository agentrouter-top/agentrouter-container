// Atomic SFTP mutation primitives: `ssh_edit_file` (optimistic SHA-256 + diff) and `ssh_write_file` (tmp+rename).
import crypto from 'node:crypto'
import path from 'node:path'
import {
  buildCompactUnifiedDiff,
  resolveRemoteWorkspacePath,
  sha256Hex,
} from './host-key-and-safety.ts'
import { assertSshActionAllowed, classifySshWorkspaceAction } from './policy.ts'
import {
  SshConflictError,
  SshWorkspaceError,
  type SshActionApproval,
  type SshSftpSession,
} from './types.ts'
import {
  assertRemoteRealpathContained,
  isSftpNotFoundError,
  type SshWorkspaceContext,
} from './workspace-read-ops.ts'

const DEFAULT_WRITE_MAX_BYTES = 2 * 1024 * 1024

export interface SshEditFileInput {
  path: string
  target: string
  replacement: string
  expectedSha256: string
  replaceAll?: boolean
  dryRun?: boolean
  approval?: SshActionApproval
}

export interface SshEditFileResult {
  path: string
  relativePath: string
  dryRun: boolean
  changed: boolean
  replacements: number
  previousSha256: string
  newSha256: string
  bytes: number
  diffPreview: string
}

export interface SshWriteFileInput {
  path: string
  content: string
  expectedSha256?: string | null
  createParents?: boolean
  mode?: number
  dryRun?: boolean
  approval?: SshActionApproval
}

export interface SshWriteFileResult {
  path: string
  relativePath: string
  dryRun: boolean
  created: boolean
  previousSha256: string | null
  newSha256: string
  bytes: number
  diffPreview: string
}

async function ensureRemoteParentDirs(
  sftp: SshSftpSession,
  workspaceRoot: string,
  targetAbsPath: string,
): Promise<void> {
  const parent = path.posix.dirname(targetAbsPath)
  if (parent === workspaceRoot || parent === '/') return
  const rel = path.posix.relative(workspaceRoot, parent)
  if (!rel || rel.startsWith('..')) return
  let current = workspaceRoot
  for (const seg of rel.split('/').filter(Boolean)) {
    current = path.posix.join(current, seg)
    try {
      const st = await sftp.lstat(current)
      if (st.isSymbolicLink) {
        throw new SshWorkspaceError(
          'invalid_path',
          `Refusing to traverse symbolic link parent directory during write: ${current}`,
        )
      }
      if (!st.isDirectory) {
        throw new SshWorkspaceError(
          'sftp_error',
          `Cannot create parent directory because ${current} exists and is not a directory`,
        )
      }
    } catch (err) {
      if (!isSftpNotFoundError(err)) throw err
      await sftp.mkdir(current, 0o755)
    }
  }
}

async function atomicSftpWrite(
  sftp: SshSftpSession,
  targetAbsPath: string,
  buf: Buffer,
  mode?: number,
): Promise<void> {
  const dir = path.posix.dirname(targetAbsPath)
  const tmpPath = path.posix.join(dir, `.ar-ssh-tmp.${crypto.randomBytes(8).toString('hex')}`)
  try {
    await sftp.writeFile(tmpPath, buf, mode)
    if (mode !== undefined && sftp.chmod) {
      await sftp.chmod(tmpPath, mode & 0o777).catch(() => {})
    }
    await sftp.rename(tmpPath, targetAbsPath)
  } catch (err) {
    await sftp.unlink(tmpPath).catch(() => {})
    throw err
  }
}

export async function runSshEditFile(
  ctx: SshWorkspaceContext,
  input: SshEditFileInput,
): Promise<SshEditFileResult> {
  if (!input.target) {
    throw new SshWorkspaceError('target_not_found', 'ssh_edit_file requires a non-empty target string')
  }
  const expectedSha = input.expectedSha256?.trim().toLowerCase() ?? ''
  if (!/^[0-9a-f]{64}$/.test(expectedSha)) {
    throw new SshWorkspaceError(
      'conflict_sha256_mismatch',
      'ssh_edit_file requires a valid 64-char hex expectedSha256 for optimistic concurrency safety',
    )
  }
  const resolved = resolveRemoteWorkspacePath(ctx.target.workspaceRoot, input.path, {
    allowRoot: false,
  })
  const classification = classifySshWorkspaceAction('ssh_edit_file', {
    path: resolved.relativePath,
    dryRun: Boolean(input.dryRun),
  })
  await assertSshActionAllowed({
    policyMode: ctx.policyMode,
    classification,
    target: ctx.target,
    approval: input.approval,
    approvalVerifier: ctx.approvalVerifier,
  })

  return ctx.pool.withSession(
    ctx.target,
    async (session) => {
      const sftp = await session.getSftp()
      await assertRemoteRealpathContained(sftp, ctx.target.workspaceRoot, resolved.absolutePath, {
        rejectTargetSymlink: true,
      })
      const st = await sftp.lstat(resolved.absolutePath)
      const { data, truncated } = await sftp.readFile(resolved.absolutePath, DEFAULT_WRITE_MAX_BYTES)
      if (truncated) {
        throw new SshWorkspaceError(
          'file_too_large',
          `File ${resolved.relativePath} exceeds max editable size (${DEFAULT_WRITE_MAX_BYTES} bytes)`,
        )
      }
      const actualSha = sha256Hex(data)
      if (actualSha !== expectedSha) {
        throw new SshConflictError(
          `Optimistic lock failed for ${resolved.relativePath}: expected sha256=${expectedSha}, actual=${actualSha}`,
          expectedSha,
          actualSha,
        )
      }
      const beforeText = data.toString('utf8')
      const occurrences = beforeText.split(input.target).length - 1
      if (occurrences === 0) {
        throw new SshWorkspaceError('target_not_found', `Target text not found in ${resolved.relativePath}`)
      }
      if (occurrences > 1 && !input.replaceAll) {
        throw new SshWorkspaceError(
          'target_ambiguous',
          `Target text matched ${occurrences} times in ${resolved.relativePath}; pass replaceAll: true or narrow target`,
          { occurrences },
        )
      }
      const afterText = input.replaceAll
        ? beforeText.split(input.target).join(input.replacement)
        : beforeText.replace(input.target, () => input.replacement)
      const outBuf = Buffer.from(afterText, 'utf8')
      if (outBuf.length > DEFAULT_WRITE_MAX_BYTES) {
        throw new SshWorkspaceError(
          'file_too_large',
          `Edited file exceeds max writable size (${DEFAULT_WRITE_MAX_BYTES} bytes)`,
        )
      }
      const newSha = sha256Hex(outBuf)
      const diffPreview = buildCompactUnifiedDiff(resolved.relativePath, beforeText, afterText)
      const changed = newSha !== actualSha
      if (!input.dryRun && changed) {
        await atomicSftpWrite(sftp, resolved.absolutePath, outBuf, st.mode ? st.mode & 0o777 : undefined)
      }
      return {
        path: resolved.absolutePath,
        relativePath: resolved.relativePath,
        dryRun: Boolean(input.dryRun),
        changed,
        replacements: input.replaceAll ? occurrences : 1,
        previousSha256: actualSha,
        newSha256: newSha,
        bytes: outBuf.length,
        diffPreview,
      }
    },
    { idempotent: Boolean(input.dryRun) },
  )
}

export async function runSshWriteFile(
  ctx: SshWorkspaceContext,
  input: SshWriteFileInput,
): Promise<SshWriteFileResult> {
  const resolved = resolveRemoteWorkspacePath(ctx.target.workspaceRoot, input.path, {
    allowRoot: false,
  })
  const outBuf = Buffer.from(input.content, 'utf8')
  if (outBuf.length > DEFAULT_WRITE_MAX_BYTES) {
    throw new SshWorkspaceError(
      'file_too_large',
      `Content exceeds max writable size (${DEFAULT_WRITE_MAX_BYTES} bytes)`,
    )
  }
  const classification = classifySshWorkspaceAction('ssh_write_file', {
    path: resolved.relativePath,
    dryRun: Boolean(input.dryRun),
  })
  await assertSshActionAllowed({
    policyMode: ctx.policyMode,
    classification,
    target: ctx.target,
    approval: input.approval,
    approvalVerifier: ctx.approvalVerifier,
  })

  return ctx.pool.withSession(
    ctx.target,
    async (session) => {
      const sftp = await session.getSftp()
      const { existed } = await assertRemoteRealpathContained(
        sftp,
        ctx.target.workspaceRoot,
        resolved.absolutePath,
        { rejectTargetSymlink: true, allowMissingLeaf: true },
      )
      let prevText = ''
      let prevSha: string | null = null
      let prevMode: number | undefined
      if (existed) {
        const st = await sftp.lstat(resolved.absolutePath)
        if (st.isDirectory) {
          throw new SshWorkspaceError(
            'sftp_error',
            `Cannot write file over directory: ${resolved.relativePath}`,
            { causeCode: 'EISDIR' },
          )
        }
        prevMode = st.mode ? st.mode & 0o777 : undefined
        const prevRead = await sftp.readFile(resolved.absolutePath, DEFAULT_WRITE_MAX_BYTES)
        if (prevRead.truncated) {
          throw new SshWorkspaceError(
            'file_too_large',
            `Existing file ${resolved.relativePath} exceeds max writable size (${DEFAULT_WRITE_MAX_BYTES} bytes)`,
          )
        }
        prevSha = sha256Hex(prevRead.data)
        prevText = prevRead.data.toString('utf8')
      }
      if (input.expectedSha256 === null && existed) {
        throw new SshConflictError(
          `Create-only guard failed: ${resolved.relativePath} already exists`,
          null,
          prevSha,
        )
      }
      if (typeof input.expectedSha256 === 'string') {
        const exp = input.expectedSha256.trim().toLowerCase()
        if (!existed || prevSha !== exp) {
          throw new SshConflictError(
            `Optimistic lock failed for ${resolved.relativePath}: expected sha256=${exp}, actual=${prevSha ?? 'missing'}`,
            exp,
            prevSha,
          )
        }
      }
      const newSha = sha256Hex(outBuf)
      const diffPreview = buildCompactUnifiedDiff(resolved.relativePath, prevText, input.content)
      if (!input.dryRun) {
        if (input.createParents) {
          await ensureRemoteParentDirs(sftp, ctx.target.workspaceRoot, resolved.absolutePath)
        }
        await atomicSftpWrite(sftp, resolved.absolutePath, outBuf, input.mode ?? prevMode)
      }
      return {
        path: resolved.absolutePath,
        relativePath: resolved.relativePath,
        dryRun: Boolean(input.dryRun),
        created: !existed,
        previousSha256: prevSha,
        newSha256: newSha,
        bytes: outBuf.length,
        diffPreview,
      }
    },
    { idempotent: Boolean(input.dryRun) },
  )
}
