// Local PVC / filesystem implementation of ObjectStorageProvider.
// Preserves 100% of existing local-disk behavior (OOM-safe streaming, backpressure,
// strict containment, atomic rename, probe-based writability diagnostics).

import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants, createReadStream, createWriteStream } from 'node:fs'
import {
  access,
  chmod,
  copyFile as fsCopyFile,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { HttpError } from '../errors.ts'
import { resolveContainedPath, sanitizeRelativeSegments } from '../path-safety.ts'
import type {
  AbortMultipartUploadInput,
  CompleteMultipartUploadInput,
  CompleteMultipartUploadResult,
  CopyFileInput,
  CopyFileResult,
  InitMultipartUploadInput,
  InitMultipartUploadResult,
  ObjectHeadResult,
  ObjectStorageProvider,
  PresignedUrlOptions,
  PresignedUrlResult,
  PutFileFromStreamInput,
  PutFileInput,
  SignMultipartPartInput,
  StoredObjectResult,
} from './provider.ts'

function createDirectUploadUnsupportedError(): HttpError {
  return new HttpError(
    501,
    'direct_upload_not_configured',
    'Presigned direct object upload is not enabled when STORAGE_PROVIDER=local',
  )
}

export class LocalDiskStorage implements ObjectStorageProvider {
  readonly kind = 'local' as const
  readonly supportsPresignedDirectUpload = false
  readonly baseDir: string

  constructor(baseDir: string) {
    this.baseDir = path.resolve(baseDir)
  }

  private resolveKeyPath(key: string): { absPath: string; normalizedKey: string } {
    const segments = sanitizeRelativeSegments(key)
    const absPath = resolveContainedPath(this.baseDir, ...segments)
    const normalizedKey = path.relative(this.baseDir, absPath).split(path.sep).join('/')
    return { absPath, normalizedKey }
  }

  async checkAccessible(): Promise<void> {
    await access(this.baseDir, fsConstants.R_OK | fsConstants.W_OK)
  }

  async ensureReady(): Promise<void> {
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

  async putFile(input: PutFileInput): Promise<StoredObjectResult> {
    const sha256 = createHash('sha256').update(input.data).digest('hex')
    if (input.expectedSha256 && input.expectedSha256.toLowerCase() !== sha256) {
      throw new HttpError(
        400,
        'sha256_mismatch',
        'Uploaded payload SHA-256 does not match X-Sandbox-Sha256 header',
      )
    }

    const { absPath, normalizedKey } = this.resolveKeyPath(input.key)
    await mkdir(path.dirname(absPath), { recursive: true })
    await writeFile(absPath, input.data)

    return {
      key: normalizedKey,
      bytes: input.data.byteLength,
      sha256,
    }
  }

  async putFileFromStream(input: PutFileFromStreamInput): Promise<StoredObjectResult> {
    const { absPath, normalizedKey } = this.resolveKeyPath(input.key)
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
        if (input.maxRemainingBytes !== undefined && totalBytes > input.maxRemainingBytes) {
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
      return {
        key: normalizedKey,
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

  async getFile(key: string, expectedSha256?: string): Promise<Uint8Array> {
    const { absPath } = this.resolveKeyPath(key)
    let buf: Buffer
    try {
      buf = await readFile(absPath)
    } catch {
      throw new HttpError(404, 'file_content_missing', 'Stored file payload is unavailable on disk')
    }
    const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    if (expectedSha256) {
      const actual = createHash('sha256').update(bytes).digest('hex')
      if (actual !== expectedSha256.toLowerCase()) {
        throw new HttpError(500, 'file_integrity_error', 'Stored file SHA-256 verification failed')
      }
    }
    return bytes
  }

  async computeFileSha256(key: string): Promise<{ bytes: number; sha256: string }> {
    const { absPath } = this.resolveKeyPath(key)
    const hash = createHash('sha256')
    let totalBytes = 0
    try {
      const rs = createReadStream(absPath)
      for await (const chunk of rs) {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
        totalBytes += buf.byteLength
        hash.update(buf)
      }
    } catch {
      throw new HttpError(404, 'file_content_missing', 'Stored file payload is unavailable on disk')
    }
    return { bytes: totalBytes, sha256: hash.digest('hex') }
  }

  async headFile(key: string): Promise<ObjectHeadResult | null> {
    const { absPath, normalizedKey } = this.resolveKeyPath(key)
    try {
      const info = await stat(absPath)
      if (!info.isFile()) return null
      return {
        key: normalizedKey,
        bytes: info.size,
        lastModified: info.mtime.toUTCString(),
      }
    } catch {
      return null
    }
  }

  async copyFile(input: CopyFileInput): Promise<CopyFileResult> {
    const src = this.resolveKeyPath(input.sourceKey)
    const dst = this.resolveKeyPath(input.destinationKey)
    let info: Awaited<ReturnType<typeof stat>>
    try {
      info = await stat(src.absPath)
      if (!info.isFile()) {
        throw new Error('not_a_file')
      }
    } catch {
      throw new HttpError(404, 'file_content_missing', 'Source file payload is unavailable on disk')
    }
    await mkdir(path.dirname(dst.absPath), { recursive: true })
    await fsCopyFile(src.absPath, dst.absPath)
    return {
      key: dst.normalizedKey,
      bytes: info.size,
    }
  }

  async deleteFile(key: string): Promise<void> {
    if (!key) return
    const { absPath } = this.resolveKeyPath(key)
    await rm(absPath, { force: true })
  }

  async deletePrefix(prefix: string): Promise<void> {
    if (!prefix) return
    const { absPath } = this.resolveKeyPath(prefix)
    await rm(absPath, { recursive: true, force: true })
  }

  async createPresignedPutUrl(_input: PresignedUrlOptions): Promise<PresignedUrlResult> {
    throw createDirectUploadUnsupportedError()
  }

  async createPresignedGetUrl(_input: PresignedUrlOptions): Promise<PresignedUrlResult> {
    throw createDirectUploadUnsupportedError()
  }

  async initMultipartUpload(_input: InitMultipartUploadInput): Promise<InitMultipartUploadResult> {
    throw createDirectUploadUnsupportedError()
  }

  async signMultipartPart(_input: SignMultipartPartInput): Promise<PresignedUrlResult> {
    throw createDirectUploadUnsupportedError()
  }

  async completeMultipartUpload(
    _input: CompleteMultipartUploadInput,
  ): Promise<CompleteMultipartUploadResult> {
    throw createDirectUploadUnsupportedError()
  }

  async abortMultipartUpload(_input: AbortMultipartUploadInput): Promise<void> {
    throw createDirectUploadUnsupportedError()
  }
}
