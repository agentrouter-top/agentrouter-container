// Zero-SDK S3-compatible ObjectStorageProvider built on native fetch + Node crypto SigV4.
// Compatible with Tencent Cloud COS, Alibaba Cloud OSS S3-compatible endpoint,
// Cloudflare R2, MinIO, and AWS S3.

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
import {
  parseEndpointUrl,
  sanitizeBucketName,
  sanitizeKeyPrefix,
  sanitizeRegion,
  type S3Credentials,
} from './s3-sigv4.ts'
import { createS3ClientContext, type S3ClientContext } from './s3/http-client.ts'
import {
  abortMultipartObjectUpload,
  completeMultipartObjectUpload,
  initMultipartObjectUpload,
  putObjectFromStream,
} from './s3/multipart.ts'
import {
  checkBucketAccessible,
  computeObjectSha256,
  copyObject,
  getObject,
  headObject,
  putObject,
} from './s3/object-ops.ts'
import {
  createPresignedGetObjectUrl,
  createPresignedPutObjectUrl,
  signMultipartObjectPart,
} from './s3/presign.ts'
import { deleteObject, deleteObjectsByPrefix } from './s3/delete-ops.ts'

export const DEFAULT_S3_PRESIGN_EXPIRES_SECONDS = 900 // 15 minutes
export const DEFAULT_S3_REQUEST_TIMEOUT_MS = 60_000
export const DEFAULT_S3_MULTIPART_PART_BYTES = 8 * 1024 * 1024 // 8 MiB (>= 5 MiB S3 minimum)
export const DEFAULT_S3_MAX_DELETE_PAGES = 1_000
const MIN_ALLOWED_PART_BYTES = 64 * 1024 // Allows smaller part sizes in unit tests

export interface S3CompatStorageConfig {
  endpoint: string
  /** Optional public or CDN/acceleration endpoint for browser presigned URLs (defaults to endpoint). */
  publicEndpoint?: string
  region: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  forcePathStyle?: boolean
  keyPrefix?: string
  requestTimeoutMs?: number
  defaultPresignExpiresSeconds?: number
  /** Chunk size for streaming auto-multipart uploads (defaults to 8 MiB; S3/COS/OSS min is 5 MiB). */
  multipartPartSizeBytes?: number
  /** Bounded page limit for deletePrefix() ListObjectsV2 pagination (defaults to 1000). */
  maxDeletePrefixPages?: number
  /** Optional custom fetch implementation (useful for tests or custom HTTP agents). */
  fetchImpl?: typeof fetch
}

export class S3CompatObjectStorage implements ObjectStorageProvider {
  readonly kind = 's3' as const
  readonly supportsPresignedDirectUpload = true

  readonly endpoint: string
  readonly publicEndpoint: string
  readonly region: string
  readonly bucket: string
  readonly forcePathStyle: boolean
  readonly keyPrefix: string
  readonly requestTimeoutMs: number
  readonly defaultPresignExpiresSeconds: number
  readonly multipartPartSizeBytes: number

  private readonly client: S3ClientContext

  constructor(config: S3CompatStorageConfig) {
    const parsedEndpoint = parseEndpointUrl(config.endpoint)
    this.endpoint = parsedEndpoint.toString().replace(/\/+$/, '')

    if (config.publicEndpoint && config.publicEndpoint.trim().length > 0) {
      const parsedPublic = parseEndpointUrl(config.publicEndpoint)
      this.publicEndpoint = parsedPublic.toString().replace(/\/+$/, '')
    } else {
      this.publicEndpoint = this.endpoint
    }

    this.region = sanitizeRegion(config.region)
    this.bucket = sanitizeBucketName(config.bucket)
    this.forcePathStyle = Boolean(config.forcePathStyle)
    this.keyPrefix = sanitizeKeyPrefix(config.keyPrefix)

    const accessKeyId = config.accessKeyId?.trim()
    const secretAccessKey = config.secretAccessKey?.trim()
    if (!accessKeyId || !secretAccessKey) {
      throw new Error('S3CompatObjectStorage requires non-empty accessKeyId and secretAccessKey')
    }
    const credentials: S3Credentials = {
      accessKeyId,
      secretAccessKey,
      ...(config.sessionToken?.trim() ? { sessionToken: config.sessionToken.trim() } : {}),
    }

    const timeout = config.requestTimeoutMs ?? DEFAULT_S3_REQUEST_TIMEOUT_MS
    this.requestTimeoutMs =
      Number.isFinite(timeout) && timeout >= 1000
        ? Math.floor(timeout)
        : DEFAULT_S3_REQUEST_TIMEOUT_MS

    const presignTtl = config.defaultPresignExpiresSeconds ?? DEFAULT_S3_PRESIGN_EXPIRES_SECONDS
    this.defaultPresignExpiresSeconds =
      Number.isFinite(presignTtl) && presignTtl >= 1 && presignTtl <= 604_800
        ? Math.floor(presignTtl)
        : DEFAULT_S3_PRESIGN_EXPIRES_SECONDS

    const partBytes = config.multipartPartSizeBytes ?? DEFAULT_S3_MULTIPART_PART_BYTES
    if (!Number.isFinite(partBytes) || partBytes < MIN_ALLOWED_PART_BYTES) {
      throw new Error(`Invalid multipartPartSizeBytes: must be >= ${MIN_ALLOWED_PART_BYTES}`)
    }
    this.multipartPartSizeBytes = Math.floor(partBytes)

    const rawMaxPages = config.maxDeletePrefixPages ?? DEFAULT_S3_MAX_DELETE_PAGES
    const maxDeletePrefixPages =
      Number.isFinite(rawMaxPages) && rawMaxPages >= 1
        ? Math.floor(rawMaxPages)
        : DEFAULT_S3_MAX_DELETE_PAGES

    this.client = createS3ClientContext({
      endpoint: this.endpoint,
      publicEndpoint: this.publicEndpoint,
      region: this.region,
      bucket: this.bucket,
      forcePathStyle: this.forcePathStyle,
      keyPrefix: this.keyPrefix,
      requestTimeoutMs: this.requestTimeoutMs,
      defaultPresignExpiresSeconds: this.defaultPresignExpiresSeconds,
      multipartPartSizeBytes: this.multipartPartSizeBytes,
      maxDeletePrefixPages,
      credentials,
      fetchImpl: config.fetchImpl ?? globalThis.fetch,
    })
  }

  async checkAccessible(): Promise<void> {
    return checkBucketAccessible(this.client)
  }

  async ensureReady(): Promise<void> {
    await this.checkAccessible()
  }

  async putFile(input: PutFileInput): Promise<StoredObjectResult> {
    return putObject(this.client, input)
  }

  async putFileFromStream(input: PutFileFromStreamInput): Promise<StoredObjectResult> {
    return putObjectFromStream(this.client, input)
  }

  async getFile(key: string, expectedSha256?: string): Promise<Uint8Array> {
    return getObject(this.client, key, expectedSha256)
  }

  async computeFileSha256(key: string): Promise<{ bytes: number; sha256: string }> {
    return computeObjectSha256(this.client, key)
  }

  async headFile(key: string): Promise<ObjectHeadResult | null> {
    return headObject(this.client, key)
  }

  async copyFile(input: CopyFileInput): Promise<CopyFileResult> {
    return copyObject(this.client, input)
  }

  async deleteFile(key: string): Promise<void> {
    return deleteObject(this.client, key)
  }

  async deletePrefix(prefix: string): Promise<void> {
    return deleteObjectsByPrefix(this.client, prefix)
  }

  async createPresignedPutUrl(input: PresignedUrlOptions): Promise<PresignedUrlResult> {
    return createPresignedPutObjectUrl(this.client, input)
  }

  async createPresignedGetUrl(input: PresignedUrlOptions): Promise<PresignedUrlResult> {
    return createPresignedGetObjectUrl(this.client, input)
  }

  async initMultipartUpload(input: InitMultipartUploadInput): Promise<InitMultipartUploadResult> {
    return initMultipartObjectUpload(this.client, input)
  }

  async signMultipartPart(input: SignMultipartPartInput): Promise<PresignedUrlResult> {
    return signMultipartObjectPart(this.client, input)
  }

  async completeMultipartUpload(
    input: CompleteMultipartUploadInput,
  ): Promise<CompleteMultipartUploadResult> {
    return completeMultipartObjectUpload(this.client, input)
  }

  async abortMultipartUpload(input: AbortMultipartUploadInput): Promise<void> {
    return abortMultipartObjectUpload(this.client, input)
  }
}
