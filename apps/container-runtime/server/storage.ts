import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { access, chmod, mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  SafeRelativePathSchema,
  SandboxAreaSchema,
  SharedSpaceScopeSchema,
  type SandboxArea,
  type SharedSpaceScope,
} from '@agentrouter-top/container-protocol'
import { HttpError } from './errors.ts'
import {
  resolveContainedPath,
  safeEntitySegment,
  sanitizeRelativeSegments,
  sanitizeSegment,
} from './path-safety.ts'

export interface StoredFileResult {
  storageRelPath: string
  bytes: number
  sha256: string
}

export class SandboxStorage {
  readonly baseDir: string

  constructor(baseDir: string) {
    this.baseDir = path.resolve(baseDir)
  }

  async checkAccessible(): Promise<void> {
    await access(this.baseDir, fsConstants.R_OK | fsConstants.W_OK)
  }

  async ensureWritable(): Promise<void> {
    await mkdir(this.baseDir, { recursive: true })
    try {
      await access(this.baseDir, fsConstants.R_OK | fsConstants.W_OK)
    } catch {
      try {
        await chmod(this.baseDir, 0o775)
      } catch {
        // best-effort chmod; fall through to access check and diagnostic
      }
      try {
        await access(this.baseDir, fsConstants.R_OK | fsConstants.W_OK)
      } catch (err) {
        throw this.permissionDiagnosticError(err)
      }
    }

    const probeFile = path.join(this.baseDir, `.health-probe-${process.pid}-${randomUUID().slice(0, 8)}`)
    try {
      await writeFile(probeFile, 'ok', 'utf8')
      await unlink(probeFile)
    } catch (err) {
      throw this.permissionDiagnosticError(err)
    }
  }

  private permissionDiagnosticError(err: unknown): Error {
    const code = (err as NodeJS.ErrnoException)?.code ?? 'UNKNOWN'
    const uid = typeof process.getuid === 'function' ? process.getuid() : 'n/a'
    const gid = typeof process.getgid === 'function' ? process.getgid() : 'n/a'
    return new Error(
      `Storage directory "${this.baseDir}" is not writable (code=${code}, uid=${uid}, gid=${gid}). ` +
        `Ensure the mounted PVC directory allows read/write access for container USER node (uid=1000, fsGroup=1000).`,
    )
  }

  getProjectRootDir(subject: string, projectId: string): string {
    const safeSubject = safeEntitySegment(subject, 'tenant')
    const safeProject = safeEntitySegment(projectId, 'project')
    return resolveContainedPath(this.baseDir, 'tenants', safeSubject, 'projects', safeProject)
  }

  async writeProjectFile(input: {
    subject: string
    projectId: string
    area: SandboxArea
    fileId: string
    relativePath: string
    data: Uint8Array
    expectedSha256?: string
  }): Promise<StoredFileResult> {
    const area = SandboxAreaSchema.parse(input.area)
    const validatedRel = SafeRelativePathSchema.parse(input.relativePath)
    const sha256 = createHash('sha256').update(input.data).digest('hex')

    if (input.expectedSha256 && input.expectedSha256.toLowerCase() !== sha256) {
      throw new HttpError(400, 'sha256_mismatch', 'Uploaded payload SHA-256 does not match X-Sandbox-Sha256 header')
    }

    const projectRoot = this.getProjectRootDir(input.subject, input.projectId)
    const areaRoot = resolveContainedPath(projectRoot, area)
    const safeFileId = sanitizeSegment(input.fileId)
    const relSegments = sanitizeRelativeSegments(validatedRel)
    const absPath = resolveContainedPath(areaRoot, safeFileId, ...relSegments)

    await mkdir(path.dirname(absPath), { recursive: true })
    await writeFile(absPath, input.data)

    const storageRelPath = path.relative(this.baseDir, absPath).split(path.sep).join('/')
    return {
      storageRelPath,
      bytes: input.data.byteLength,
      sha256,
    }
  }

  async readStoredFile(storageRelPath: string, expectedSha256?: string): Promise<Uint8Array> {
    const segments = sanitizeRelativeSegments(storageRelPath)
    const absPath = resolveContainedPath(this.baseDir, ...segments)
    let buf: Buffer
    try {
      buf = await readFile(absPath)
    } catch {
      throw new HttpError(404, 'file_content_missing', 'Stored file payload is unavailable on disk')
    }
    const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    if (expectedSha256) {
      const actual = createHash('sha256').update(bytes).digest('hex')
      if (actual !== expectedSha256) {
        throw new HttpError(500, 'file_integrity_error', 'Stored file SHA-256 verification failed')
      }
    }
    return bytes
  }

  async writeSpaceFile(input: {
    scope: SharedSpaceScope
    ownerSubject: string | null
    fileId: string
    filename: string
    data: Uint8Array
    expectedSha256?: string
  }): Promise<StoredFileResult> {
    const scope = SharedSpaceScopeSchema.parse(input.scope)
    const sha256 = createHash('sha256').update(input.data).digest('hex')

    if (input.expectedSha256 && input.expectedSha256.toLowerCase() !== sha256) {
      throw new HttpError(400, 'sha256_mismatch', 'Uploaded payload SHA-256 does not match expected SHA-256 header')
    }

    const safeFileId = sanitizeSegment(input.fileId)
    const safeFilename = sanitizeSegment(input.filename)
    const storedFilename = sanitizeSegment(`${safeFileId}_${safeFilename}`)

    let absPath: string
    if (scope === 'shared_studio') {
      absPath = resolveContainedPath(this.baseDir, 'spaces', 'studio', storedFilename)
    } else {
      const owner = input.ownerSubject?.trim()
      if (!owner) {
        throw new HttpError(400, 'invalid_subject', 'ownerSubject is required for shared_customer files')
      }
      const safeSubject = safeEntitySegment(owner, 'tenant')
      absPath = resolveContainedPath(this.baseDir, 'spaces', 'customers', safeSubject, storedFilename)
    }

    await mkdir(path.dirname(absPath), { recursive: true })
    await writeFile(absPath, input.data)

    const storageRelPath = path.relative(this.baseDir, absPath).split(path.sep).join('/')
    return {
      storageRelPath,
      bytes: input.data.byteLength,
      sha256,
    }
  }

  async deleteStoredFile(storageRelPath: string): Promise<void> {
    if (!storageRelPath) return
    const segments = sanitizeRelativeSegments(storageRelPath)
    const absPath = resolveContainedPath(this.baseDir, ...segments)
    await rm(absPath, { force: true })
  }

  async deleteProjectFiles(subject: string, projectId: string): Promise<void> {
    const projectRoot = this.getProjectRootDir(subject, projectId)
    await rm(projectRoot, { recursive: true, force: true })
  }
}
