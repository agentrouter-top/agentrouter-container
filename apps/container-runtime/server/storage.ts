// Pluggable SandboxStorage facade delegating to LocalDiskStorage (default) or S3CompatObjectStorage.
// Preserves 100% backward-compatible method signatures while unlocking vendor-neutral
// COS / OSS / R2 / MinIO / S3 object storage, server-side CopyObject dedup, and presigned uploads.

import path from 'node:path'
import {
  SafeRelativePathSchema,
  SandboxAreaSchema,
  SharedSpaceScopeSchema,
  type SandboxArea,
  type SharedSpaceScope,
} from '@agentrouter-top/container-protocol'
import type { StorageRuntimeConfig } from './config.ts'
import { HttpError } from './errors.ts'
import {
  resolveContainedPath,
  safeEntitySegment,
  sanitizeRelativeSegments,
  sanitizeSegment,
} from './path-safety.ts'
import { LocalDiskStorage } from './storage/local-provider.ts'
import type {
  AbortMultipartUploadInput,
  CompleteMultipartUploadInput,
  CompleteMultipartUploadResult,
  InitMultipartUploadResult,
  ObjectHeadResult,
  ObjectStorageKind,
  ObjectStorageProvider,
  PresignedUrlOptions,
  PresignedUrlResult,
  SignMultipartPartInput,
} from './storage/provider.ts'
import { S3CompatObjectStorage } from './storage/s3-provider.ts'

export interface StoredFileResult {
  storageRelPath: string
  bytes: number
  sha256: string
}

export function createObjectStorageProvider(config: StorageRuntimeConfig): ObjectStorageProvider {
  if (config.provider === 's3') {
    if (!config.s3) {
      throw new Error('STORAGE_PROVIDER="s3" requires S3 storage configuration')
    }
    return new S3CompatObjectStorage({
      endpoint: config.s3.endpoint,
      publicEndpoint: config.s3.publicEndpoint,
      region: config.s3.region,
      bucket: config.s3.bucket,
      accessKeyId: config.s3.accessKeyId,
      secretAccessKey: config.s3.secretAccessKey,
      sessionToken: config.s3.sessionToken,
      forcePathStyle: config.s3.forcePathStyle,
      keyPrefix: config.s3.keyPrefix,
      defaultPresignExpiresSeconds: config.s3.presignExpiresSeconds,
    })
  }
  return new LocalDiskStorage(config.localDir)
}

export function createSandboxStorage(config: StorageRuntimeConfig): SandboxStorage {
  const provider = createObjectStorageProvider(config)
  return new SandboxStorage(provider, config.localDir)
}

export class SandboxStorage {
  readonly baseDir: string
  readonly provider: ObjectStorageProvider
  readonly kind: ObjectStorageKind
  readonly supportsPresignedDirectUpload: boolean

  constructor(providerOrBaseDir: string | ObjectStorageProvider, fallbackBaseDir?: string) {
    if (typeof providerOrBaseDir === 'string') {
      const local = new LocalDiskStorage(providerOrBaseDir)
      this.provider = local
      this.baseDir = local.baseDir
    } else {
      this.provider = providerOrBaseDir
      this.baseDir =
        providerOrBaseDir instanceof LocalDiskStorage
          ? providerOrBaseDir.baseDir
          : path.resolve(fallbackBaseDir ?? '/data/sandbox')
    }
    this.kind = this.provider.kind
    this.supportsPresignedDirectUpload = this.provider.supportsPresignedDirectUpload
  }

  async checkAccessible(): Promise<void> {
    await this.provider.checkAccessible()
  }

  async ensureWritable(): Promise<void> {
    await this.provider.ensureReady()
  }

  getProjectRootDir(subject: string, projectId: string): string {
    const safeSubject = safeEntitySegment(subject, 'tenant')
    const safeProject = safeEntitySegment(projectId, 'project')
    return resolveContainedPath(this.baseDir, 'tenants', safeSubject, 'projects', safeProject)
  }

  buildProjectPrefix(subject: string, projectId: string): string {
    const safeSubject = safeEntitySegment(subject, 'tenant')
    const safeProject = safeEntitySegment(projectId, 'project')
    return `tenants/${safeSubject}/projects/${safeProject}`
  }

  buildProjectFileKey(input: {
    subject: string
    projectId: string
    area: SandboxArea
    fileId: string
    relativePath: string
  }): string {
    const area = SandboxAreaSchema.parse(input.area)
    const validatedRel = SafeRelativePathSchema.parse(input.relativePath)
    const prefix = this.buildProjectPrefix(input.subject, input.projectId)
    const safeFileId = sanitizeSegment(input.fileId)
    const relSegments = sanitizeRelativeSegments(validatedRel)
    return `${prefix}/${area}/${safeFileId}/${relSegments.join('/')}`
  }

  buildMeetingPrefix(subject: string, projectId: string, sessionId: string): string {
    const prefix = this.buildProjectPrefix(subject, projectId)
    const safeSessionId = sanitizeSegment(sessionId)
    return `${prefix}/meetings/${safeSessionId}`
  }

  buildMeetingChunkKey(input: {
    subject: string
    projectId: string
    sessionId: string
    seq: number
    ext: string
    chunkId?: string
  }): string {
    const meetingPrefix = this.buildMeetingPrefix(input.subject, input.projectId, input.sessionId)
    const cleanExt = input.ext.replace(/[^a-zA-Z0-9.]/g, '').replace(/^\.+/, '') || 'wav'
    const safeSeq = Math.max(0, Math.floor(input.seq))
    const uniqueSuffix = input.chunkId ? `_${sanitizeSegment(input.chunkId)}` : ''
    return `${meetingPrefix}/chunks/${String(safeSeq).padStart(5, '0')}${uniqueSuffix}.${cleanExt}`
  }

  async writeMeetingChunk(input: {
    subject: string
    projectId: string
    sessionId: string
    seq: number
    ext: string
    chunkId?: string
    data: Uint8Array
    expectedSha256?: string
    contentType?: string
  }): Promise<StoredFileResult> {
    const key = this.buildMeetingChunkKey({
      subject: input.subject,
      projectId: input.projectId,
      sessionId: input.sessionId,
      seq: input.seq,
      ext: input.ext,
      chunkId: input.chunkId,
    })
    const stored = await this.provider.putFile({
      key,
      data: input.data,
      contentType: input.contentType,
      expectedSha256: input.expectedSha256,
    })
    return {
      storageRelPath: stored.key,
      bytes: stored.bytes,
      sha256: stored.sha256,
    }
  }

  async deleteMeetingChunksPrefix(
    subject: string,
    projectId: string,
    sessionId: string,
  ): Promise<void> {
    const prefix = `${this.buildMeetingPrefix(subject, projectId, sessionId)}/chunks`
    await this.provider.deletePrefix(prefix)
  }

  async createPresignedMeetingChunkPutUrl(input: {
    subject: string
    projectId: string
    sessionId: string
    seq: number
    ext: string
    chunkId?: string
    contentType?: string
    contentLength?: number
    expiresInSeconds?: number
  }): Promise<PresignedUrlResult> {
    const key = this.buildMeetingChunkKey({
      subject: input.subject,
      projectId: input.projectId,
      sessionId: input.sessionId,
      seq: input.seq,
      ext: input.ext,
      chunkId: input.chunkId,
    })
    return this.provider.createPresignedPutUrl({
      key,
      contentType: input.contentType,
      contentLength: input.contentLength,
      expiresInSeconds: input.expiresInSeconds,
    })
  }

  private buildSpaceFileKey(input: {
    scope: SharedSpaceScope
    ownerSubject: string | null
    fileId: string
    filename: string
  }): string {
    const scope = SharedSpaceScopeSchema.parse(input.scope)
    const safeFileId = sanitizeSegment(input.fileId)
    const safeFilename = sanitizeSegment(input.filename)
    const storedFilename = sanitizeSegment(`${safeFileId}_${safeFilename}`)

    if (scope === 'shared_studio') {
      return `spaces/studio/${storedFilename}`
    }
    const owner = input.ownerSubject?.trim()
    if (!owner) {
      throw new HttpError(400, 'invalid_subject', 'ownerSubject is required for shared_customer files')
    }
    const safeSubject = safeEntitySegment(owner, 'tenant')
    return `spaces/customers/${safeSubject}/${storedFilename}`
  }

  async writeProjectFile(input: {
    subject: string
    projectId: string
    area: SandboxArea
    fileId: string
    relativePath: string
    data: Uint8Array
    expectedSha256?: string
    contentType?: string
  }): Promise<StoredFileResult> {
    const key = this.buildProjectFileKey({
      subject: input.subject,
      projectId: input.projectId,
      area: input.area,
      fileId: input.fileId,
      relativePath: input.relativePath,
    })
    const stored = await this.provider.putFile({
      key,
      data: input.data,
      contentType: input.contentType,
      expectedSha256: input.expectedSha256,
    })
    return {
      storageRelPath: stored.key,
      bytes: stored.bytes,
      sha256: stored.sha256,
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
    contentType?: string
  }): Promise<StoredFileResult> {
    const key = this.buildProjectFileKey({
      subject: input.subject,
      projectId: input.projectId,
      area: input.area,
      fileId: input.fileId,
      relativePath: input.relativePath,
    })
    const stored = await this.provider.putFileFromStream({
      key,
      stream: input.stream,
      contentType: input.contentType,
      maxBytes: input.maxBytes,
      maxRemainingBytes: input.maxRemainingProjectBytes,
      createQuotaError: input.createQuotaError,
      expectedSha256: input.expectedSha256,
    })
    return {
      storageRelPath: stored.key,
      bytes: stored.bytes,
      sha256: stored.sha256,
    }
  }

  async copyProjectFileBlob(input: {
    sourceStorageRelPath: string
    expectedSourceSha256: string
    expectedBytes: number
    sourceSubject?: string
    sourceProjectId?: string
    subject: string
    projectId: string
    area: SandboxArea
    fileId: string
    relativePath: string
  }): Promise<StoredFileResult | null> {
    if (!input.sourceStorageRelPath || !input.sourceStorageRelPath.trim()) {
      return null
    }
    const sourceSubject = input.sourceSubject ?? input.subject
    const sourceProjectId = input.sourceProjectId ?? input.projectId
    const sourceProjectPrefix = `${this.buildProjectPrefix(sourceSubject, sourceProjectId)}/`
    let normalizedSourceKey: string
    try {
      normalizedSourceKey = sanitizeRelativeSegments(input.sourceStorageRelPath).join('/')
    } catch {
      return null
    }

    // Strict project containment defense-in-depth: source blob MUST live inside source project's root
    if (!normalizedSourceKey.startsWith(sourceProjectPrefix)) {
      return null
    }

    let head: ObjectHeadResult | null
    try {
      head = await this.provider.headFile(normalizedSourceKey)
    } catch {
      return null
    }
    if (!head || head.bytes !== input.expectedBytes) {
      return null
    }

    const destKey = this.buildProjectFileKey({
      subject: input.subject,
      projectId: input.projectId,
      area: input.area,
      fileId: input.fileId,
      relativePath: input.relativePath,
    })
    if (destKey === normalizedSourceKey) {
      return null
    }

    try {
      const copied = await this.provider.copyFile({
        sourceKey: normalizedSourceKey,
        destinationKey: destKey,
      })
      if (copied.bytes !== undefined && copied.bytes !== input.expectedBytes) {
        await this.provider.deleteFile(copied.key).catch(() => {})
        return null
      }
      return {
        storageRelPath: copied.key,
        bytes: input.expectedBytes,
        sha256: input.expectedSourceSha256.toLowerCase(),
      }
    } catch {
      await this.provider.deleteFile(destKey).catch(() => {})
      return null
    }
  }

  async copyProjectBlobToSpace(input: {
    sourceStorageRelPath: string
    expectedSourceSha256: string
    expectedBytes: number
    sourceSubject: string
    sourceProjectId: string
    scope: SharedSpaceScope
    ownerSubject: string | null
    fileId: string
    filename: string
  }): Promise<StoredFileResult | null> {
    if (!input.sourceStorageRelPath || !input.sourceStorageRelPath.trim()) {
      return null
    }
    const sourceProjectPrefix = `${this.buildProjectPrefix(input.sourceSubject, input.sourceProjectId)}/`
    let normalizedSourceKey: string
    try {
      normalizedSourceKey = sanitizeRelativeSegments(input.sourceStorageRelPath).join('/')
    } catch {
      return null
    }
    if (!normalizedSourceKey.startsWith(sourceProjectPrefix)) {
      return null
    }
    let head: ObjectHeadResult | null
    try {
      head = await this.provider.headFile(normalizedSourceKey)
    } catch {
      return null
    }
    if (!head || head.bytes !== input.expectedBytes) {
      return null
    }
    const destKey = this.buildSpaceFileKey({
      scope: input.scope,
      ownerSubject: input.ownerSubject,
      fileId: input.fileId,
      filename: input.filename,
    })
    if (destKey === normalizedSourceKey) {
      return null
    }
    try {
      const copied = await this.provider.copyFile({
        sourceKey: normalizedSourceKey,
        destinationKey: destKey,
      })
      if (copied.bytes !== undefined && copied.bytes !== input.expectedBytes) {
        await this.provider.deleteFile(copied.key).catch(() => {})
        return null
      }
      return {
        storageRelPath: copied.key,
        bytes: input.expectedBytes,
        sha256: input.expectedSourceSha256.toLowerCase(),
      }
    } catch {
      await this.provider.deleteFile(destKey).catch(() => {})
      return null
    }
  }

  async readStoredFile(storageRelPath: string, expectedSha256?: string): Promise<Uint8Array> {
    return this.provider.getFile(storageRelPath, expectedSha256)
  }

  async headStoredFile(storageRelPath: string): Promise<ObjectHeadResult | null> {
    if (!storageRelPath) return null
    return this.provider.headFile(storageRelPath)
  }

  async computeStoredFileSha256(storageRelPath: string): Promise<{ bytes: number; sha256: string }> {
    return this.provider.computeFileSha256(storageRelPath)
  }

  async writeSpaceFile(input: {
    scope: SharedSpaceScope
    ownerSubject: string | null
    fileId: string
    filename: string
    data: Uint8Array
    expectedSha256?: string
    contentType?: string
  }): Promise<StoredFileResult> {
    const key = this.buildSpaceFileKey({
      scope: input.scope,
      ownerSubject: input.ownerSubject,
      fileId: input.fileId,
      filename: input.filename,
    })
    const stored = await this.provider.putFile({
      key,
      data: input.data,
      contentType: input.contentType,
      expectedSha256: input.expectedSha256,
    })
    return {
      storageRelPath: stored.key,
      bytes: stored.bytes,
      sha256: stored.sha256,
    }
  }

  async deleteStoredFile(storageRelPath: string): Promise<void> {
    if (!storageRelPath) return
    await this.provider.deleteFile(storageRelPath)
  }

  async deleteProjectFiles(subject: string, projectId: string): Promise<void> {
    const prefix = this.buildProjectPrefix(subject, projectId)
    await this.provider.deletePrefix(prefix)
  }

  // ---- Presigned Direct Upload & Multipart Pass-Throughs (S3/COS/OSS/R2) ----

  async createPresignedProjectPutUrl(input: {
    subject: string
    projectId: string
    area: SandboxArea
    fileId: string
    relativePath: string
    contentType?: string
    contentLength?: number
    expiresInSeconds?: number
  }): Promise<PresignedUrlResult> {
    const key = this.buildProjectFileKey({
      subject: input.subject,
      projectId: input.projectId,
      area: input.area,
      fileId: input.fileId,
      relativePath: input.relativePath,
    })
    return this.provider.createPresignedPutUrl({
      key,
      contentType: input.contentType,
      contentLength: input.contentLength,
      expiresInSeconds: input.expiresInSeconds,
    })
  }

  async createPresignedStoredFileGetUrl(
    storageRelPath: string,
    options: Omit<PresignedUrlOptions, 'key'> = {},
  ): Promise<PresignedUrlResult> {
    return this.provider.createPresignedGetUrl({
      ...options,
      key: storageRelPath,
    })
  }

  async initMultipartProjectUpload(input: {
    subject: string
    projectId: string
    area: SandboxArea
    fileId: string
    relativePath: string
    contentType?: string
  }): Promise<InitMultipartUploadResult> {
    const key = this.buildProjectFileKey({
      subject: input.subject,
      projectId: input.projectId,
      area: input.area,
      fileId: input.fileId,
      relativePath: input.relativePath,
    })
    return this.provider.initMultipartUpload({ key, contentType: input.contentType })
  }

  async signMultipartPart(input: SignMultipartPartInput): Promise<PresignedUrlResult> {
    return this.provider.signMultipartPart(input)
  }

  async completeMultipartUpload(
    input: CompleteMultipartUploadInput,
  ): Promise<CompleteMultipartUploadResult> {
    return this.provider.completeMultipartUpload(input)
  }

  async abortMultipartUpload(input: AbortMultipartUploadInput): Promise<void> {
    return this.provider.abortMultipartUpload(input)
  }
}
