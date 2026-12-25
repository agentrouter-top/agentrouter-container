import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants, createWriteStream } from 'node:fs'
import { access, chmod, copyFile, mkdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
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

  async writeProjectFileFromStream(input: {
    subject: string
    projectId: string
    area: SandboxArea
    fileId: string
    relativePath: string
    stream: AsyncIterable<Buffer | Uint8Array | string>
    maxBytes: number
    maxRemainingProjectBytes?: number
    createQuotaError?: (writtenBytes: number) => Error
    expectedSha256?: string
  }): Promise<StoredFileResult> {
    const area = SandboxAreaSchema.parse(input.area)
    const validatedRel = SafeRelativePathSchema.parse(input.relativePath)

    const projectRoot = this.getProjectRootDir(input.subject, input.projectId)
    const areaRoot = resolveContainedPath(projectRoot, area)
    const safeFileId = sanitizeSegment(input.fileId)
    const relSegments = sanitizeRelativeSegments(validatedRel)
    const absPath = resolveContainedPath(areaRoot, safeFileId, ...relSegments)
    const tempPath = `${absPath}.part-${randomUUID().slice(0, 8)}`

    await mkdir(path.dirname(absPath), { recursive: true })

    const hash = createHash('sha256')
    let totalBytes = 0
    let writeStreamError: Error | null = null
    const ws = createWriteStream(tempPath)
    ws.on('error', (err) => {
      writeStreamError = err
    })

    const waitForDrain = () =>
      new Promise<void>((resolve, reject) => {
        if (writeStreamError) {
          reject(writeStreamError)
          return
        }
        const onDrain = () => {
          cleanup()
          resolve()
        }
        const onErr = (err: Error) => {
          cleanup()
          reject(err)
        }
        const cleanup = () => {
          ws.off('drain', onDrain)
          ws.off('error', onErr)
        }
        ws.once('drain', onDrain)
        ws.once('error', onErr)
      })

    try {
      for await (const chunk of input.stream) {
        if (writeStreamError) throw writeStreamError
        const buf =
          typeof chunk === 'string'
            ? Buffer.from(chunk)
            : Buffer.isBuffer(chunk)
              ? chunk
              : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
        totalBytes += buf.byteLength
        if (totalBytes > input.maxBytes) {
          throw new HttpError(
            413,
            'payload_too_large',
            `Request body exceeds maximum size (${input.maxBytes} bytes)`,
          )
        }
        if (
          input.maxRemainingProjectBytes !== undefined &&
          totalBytes > input.maxRemainingProjectBytes
        ) {
          throw input.createQuotaError
            ? input.createQuotaError(totalBytes)
            : new HttpError(413, 'project_storage_quota_exceeded', '项目存储空间已达到上限')
        }
        if (buf.byteLength > 0) {
          hash.update(buf)
          if (!ws.write(buf)) {
            await waitForDrain()
          }
        }
      }

      if (writeStreamError) throw writeStreamError
      await new Promise<void>((resolve, reject) => {
        if (writeStreamError) {
          reject(writeStreamError)
          return
        }
        const onFinish = () => {
          cleanup()
          resolve()
        }
        const onErr = (err: Error) => {
          cleanup()
          reject(err)
        }
        const cleanup = () => {
          ws.off('finish', onFinish)
          ws.off('error', onErr)
        }
        ws.once('finish', onFinish)
        ws.once('error', onErr)
        ws.end()
      })

      const sha256 = hash.digest('hex')
      if (input.expectedSha256 && input.expectedSha256.toLowerCase() !== sha256) {
        throw new HttpError(
          400,
          'sha256_mismatch',
          'Uploaded payload SHA-256 does not match X-Sandbox-Sha256 header',
        )
      }

      await rename(tempPath, absPath)
      const storageRelPath = path.relative(this.baseDir, absPath).split(path.sep).join('/')
      return {
        storageRelPath,
        bytes: totalBytes,
        sha256,
      }
    } catch (err) {
      if (!ws.closed) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 200)
          ws.once('close', () => {
            clearTimeout(timer)
            resolve()
          })
          ws.destroy()
        })
      }
      await rm(tempPath, { force: true }).catch(() => {})
      throw err
    }
  }

  async copyProjectFileBlob(input: {
    sourceStorageRelPath: string
    expectedSourceSha256: string
    expectedBytes: number
    subject: string
    projectId: string
    area: SandboxArea
    fileId: string
    relativePath: string
  }): Promise<StoredFileResult | null> {
    if (!input.sourceStorageRelPath || !input.sourceStorageRelPath.trim()) {
      return null
    }
    const area = SandboxAreaSchema.parse(input.area)
    const validatedRel = SafeRelativePathSchema.parse(input.relativePath)
    const projectRoot = this.getProjectRootDir(input.subject, input.projectId)

    let srcAbsPath: string
    try {
      const srcSegments = sanitizeRelativeSegments(input.sourceStorageRelPath)
      srcAbsPath = resolveContainedPath(this.baseDir, ...srcSegments)
    } catch {
      return null
    }

    // Strict project containment defense-in-depth: source blob MUST live inside THIS project's root
    const projectPrefix = projectRoot.endsWith(path.sep) ? projectRoot : `${projectRoot}${path.sep}`
    if (!srcAbsPath.startsWith(projectPrefix)) {
      return null
    }

    let srcStat
    try {
      srcStat = await stat(srcAbsPath)
    } catch {
      return null
    }
    if (!srcStat.isFile() || srcStat.size !== input.expectedBytes) {
      return null
    }

    const areaRoot = resolveContainedPath(projectRoot, area)
    const safeFileId = sanitizeSegment(input.fileId)
    const relSegments = sanitizeRelativeSegments(validatedRel)
    const destAbsPath = resolveContainedPath(areaRoot, safeFileId, ...relSegments)
    if (destAbsPath === srcAbsPath) {
      return null
    }

    const tempPath = `${destAbsPath}.copy-${randomUUID().slice(0, 8)}`
    await mkdir(path.dirname(destAbsPath), { recursive: true })
    try {
      await copyFile(srcAbsPath, tempPath)
      const destStat = await stat(tempPath)
      if (!destStat.isFile() || destStat.size !== input.expectedBytes) {
        await rm(tempPath, { force: true }).catch(() => {})
        return null
      }
      await rename(tempPath, destAbsPath)
      const storageRelPath = path.relative(this.baseDir, destAbsPath).split(path.sep).join('/')
      return {
        storageRelPath,
        bytes: input.expectedBytes,
        sha256: input.expectedSourceSha256.toLowerCase(),
      }
    } catch {
      await rm(tempPath, { force: true }).catch(() => {})
      return null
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
