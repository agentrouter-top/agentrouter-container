import { mkdtemp, mkdir, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  diffWorkspaceSnapshots,
  isSensitiveHostPath,
  resolveConfinedPath,
  resolveExecutionCwd,
  resolveProjectWorkspaceRoot,
  snapshotWorkspace,
} from '../src/confinement.ts'
import { SandboxError } from '../src/types.ts'

async function createDirLink(target: string, linkPath: string): Promise<void> {
  if (process.platform === 'win32') {
    await symlink(target, linkPath, 'junction')
  } else {
    await symlink(target, linkPath, 'dir')
  }
}

async function expectRejectCode(promise: Promise<unknown>, expectedCode: string): Promise<void> {
  try {
    await promise
    expect.fail(`Expected SandboxError(${expectedCode})`)
  } catch (err) {
    expect(err).toBeInstanceOf(SandboxError)
    expect((err as SandboxError).code).toBe(expectedCode)
  }
}

describe('Path & Workspace Confinement', () => {
  let tempRoot: string
  let sandboxRoot: string
  let outsideDir: string
  let projectDir: string

  beforeEach(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), 'ar-sbx-confine-'))
    sandboxRoot = path.join(tempRoot, 'sandboxes')
    outsideDir = path.join(tempRoot, 'host-secrets')
    projectDir = path.join(sandboxRoot, 'prj_alpha')
    await mkdir(path.join(projectDir, 'working', 'sub'), { recursive: true })
    await mkdir(outsideDir, { recursive: true })
    await writeFile(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET', 'utf8')
  })

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true })
  })

  it('resolves valid confined relative paths and cwds inside project workspace', async () => {
    const ws = await resolveProjectWorkspaceRoot(sandboxRoot, 'prj_alpha', 'prj_alpha')
    const cwd = await resolveExecutionCwd(ws, 'working/sub')
    expect(cwd.containerRelCwd).toBe('working/sub')
    expect(cwd.hostCwd.endsWith(path.join('prj_alpha', 'working', 'sub'))).toBe(true)

    const rootCwd = await resolveExecutionCwd(ws)
    expect(rootCwd.containerRelCwd).toBe('')
  })

  it('rejects parent traversal (..), absolute escapes, null bytes, and sensitive host paths', async () => {
    await expectRejectCode(resolveConfinedPath(projectDir, '../other'), 'PATH_TRAVERSAL_REJECTED')
    await expectRejectCode(
      resolveConfinedPath(projectDir, 'working/../../host-secrets'),
      'PATH_TRAVERSAL_REJECTED',
    )
    await expectRejectCode(
      resolveConfinedPath(projectDir, 'working\\..\\..\\host-secrets'),
      'PATH_TRAVERSAL_REJECTED',
    )
    await expectRejectCode(resolveConfinedPath(projectDir, '/etc/passwd'), 'ABSOLUTE_PATH_REJECTED')
    await expectRejectCode(
      resolveConfinedPath(projectDir, 'C:\\Windows\\System32'),
      'ABSOLUTE_PATH_REJECTED',
    )
    await expectRejectCode(
      resolveConfinedPath(projectDir, 'working/\0evil'),
      'PATH_TRAVERSAL_REJECTED',
    )
    await expectRejectCode(
      resolveProjectWorkspaceRoot(sandboxRoot, '../host-secrets', 'prj_alpha'),
      'PATH_TRAVERSAL_REJECTED',
    )
    await expectRejectCode(
      resolveProjectWorkspaceRoot(sandboxRoot, outsideDir, 'prj_alpha'),
      'WORKSPACE_ESCAPE_REJECTED',
    )
    await expectRejectCode(
      resolveProjectWorkspaceRoot(sandboxRoot, '.', 'prj_alpha'),
      'PATH_CONFINEMENT_VIOLATION',
    )
  })

  it('rejects symlink / junction escapes pointing outside the confined workspace', async () => {
    const escapeLink = path.join(projectDir, 'working', 'escape-link')
    await createDirLink(outsideDir, escapeLink)

    await expectRejectCode(
      resolveConfinedPath(projectDir, 'working/escape-link'),
      'SYMLINK_ESCAPE_REJECTED',
    )
    await expectRejectCode(
      resolveConfinedPath(projectDir, 'working/escape-link/secret.txt'),
      'SYMLINK_ESCAPE_REJECTED',
    )
    await expectRejectCode(
      resolveExecutionCwd(projectDir, 'working/escape-link'),
      'SYMLINK_ESCAPE_REJECTED',
    )

    // Symlinked workspace root itself must also be rejected
    const symlinkedProject = path.join(sandboxRoot, 'prj_symlinked')
    await createDirLink(outsideDir, symlinkedProject)
    await expectRejectCode(
      resolveProjectWorkspaceRoot(sandboxRoot, 'prj_symlinked', 'prj_symlinked'),
      'SYMLINK_ESCAPE_REJECTED',
    )
    await expectRejectCode(
      resolveProjectWorkspaceRoot(sandboxRoot, symlinkedProject, 'prj_symlinked'),
      'SYMLINK_ESCAPE_REJECTED',
    )
  })

  it('blocks sensitive host paths as sandboxRoot or target segments', async () => {
    expect(isSensitiveHostPath('/etc')).toBe(true)
    expect(isSensitiveHostPath('/etc/passwd')).toBe(true)
    expect(isSensitiveHostPath('/proc/1/environ')).toBe(true)
    expect(isSensitiveHostPath('/var/run/docker.sock')).toBe(true)
    expect(isSensitiveHostPath('/home/user/.ssh/id_rsa')).toBe(true)
    expect(isSensitiveHostPath('/home/user/.aws/credentials')).toBe(true)
    expect(isSensitiveHostPath('C:\\Windows\\System32')).toBe(true)
    expect(isSensitiveHostPath('\\\\fileserver\\share')).toBe(true)

    await expectRejectCode(
      resolveConfinedPath(projectDir, 'working/.ssh'),
      'SENSITIVE_HOST_PATH_REJECTED',
    )
  })

  it('computes accurate created/modified/deleted artifactsDiff while ignoring symlinks', async () => {
    const fileA = path.join(projectDir, 'working', 'a.txt')
    const fileB = path.join(projectDir, 'working', 'b.txt')
    const fileC = path.join(projectDir, 'working', 'c.txt')
    await writeFile(fileA, 'initial-a', 'utf8')
    await writeFile(fileB, 'initial-b', 'utf8')

    const before = await snapshotWorkspace(projectDir)

    await writeFile(fileA, 'updated-a', 'utf8') // modified
    await unlink(fileB) // deleted
    await writeFile(fileC, 'brand-new-c', 'utf8') // created
    // Create a symlink pointing outside — must NOT appear in snapshot/diff!
    await createDirLink(outsideDir, path.join(projectDir, 'working', 'evil-link'))

    const after = await snapshotWorkspace(projectDir)
    const diff = diffWorkspaceSnapshots(before, after)

    expect(diff.created).toEqual(['working/c.txt'])
    expect(diff.modified).toEqual(['working/a.txt'])
    expect(diff.deleted).toEqual(['working/b.txt'])
  })
})
