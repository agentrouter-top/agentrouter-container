// Vendor-neutral Pluggable Object Storage Provider contract.
// Implemented by LocalDiskStorage (local PVC disk) and S3CompatObjectStorage
// (Tencent Cloud COS, Alibaba Cloud OSS S3-compatible endpoint, Cloudflare R2, MinIO, AWS S3).

export type ObjectStorageKind = 'local' | 's3'

export interface PutFileInput {
  key: string
  data: Uint8Array
  contentType?: string
  expectedSha256?: string
  metadata?: Record<string, string>
}

export interface PutFileFromStreamInput {
  key: string
  stream: AsyncIterable<Buffer | Uint8Array | string>
  contentType?: string
  maxBytes: number
  maxRemainingBytes?: number
  createQuotaError?: (writtenBytes: number) => Error
  expectedSha256?: string
  metadata?: Record<string, string>
}

export interface StoredObjectResult {
  key: string
  bytes: number
  sha256: string
  etag?: string
}

export interface ObjectHeadResult {
  key: string
  bytes: number
  contentType?: string
  etag?: string
  lastModified?: string
  sha256?: string
  metadata?: Record<string, string>
}

export interface CopyFileInput {
  sourceKey: string
  destinationKey: string
  contentType?: string
  metadata?: Record<string, string>
}

export interface CopyFileResult {
  key: string
  etag?: string
  bytes?: number
}

export interface PresignedUrlOptions {
  key: string
  /** URL lifetime in seconds (1..604800). Defaults to provider config (usually 900s). */
  expiresInSeconds?: number
  /** Optional Content-Type to sign and require on PUT uploads. */
  contentType?: string
  /** Optional exact Content-Length to sign and enforce on PUT uploads. */
  contentLength?: number
  /** Optional hex SHA-256 to sign as x-amz-content-sha256 (defaults to UNSIGNED-PAYLOAD). */
  contentSha256?: string
  /** Optional Content-Disposition response override for GET presigned URLs. */
  responseContentDisposition?: string
  /** Optional Content-Type response override for GET presigned URLs. */
  responseContentType?: string
}

export interface PresignedUrlResult {
  url: string
  method: 'PUT' | 'GET'
  headers: Record<string, string>
  expiresAt: string
  expiresInSeconds: number
  key: string
}

export interface InitMultipartUploadInput {
  key: string
  contentType?: string
  metadata?: Record<string, string>
}

export interface InitMultipartUploadResult {
  key: string
  uploadId: string
}

export interface SignMultipartPartInput {
  key: string
  uploadId: string
  partNumber: number
  expiresInSeconds?: number
  contentLength?: number
}

export interface MultipartCompletedPart {
  partNumber: number
  etag: string
}

export interface CompleteMultipartUploadInput {
  key: string
  uploadId: string
  parts: MultipartCompletedPart[]
}

export interface CompleteMultipartUploadResult {
  key: string
  etag?: string
  location?: string
}

export interface AbortMultipartUploadInput {
  key: string
  uploadId: string
}

export interface ObjectStorageProvider {
  readonly kind: ObjectStorageKind
  readonly supportsPresignedDirectUpload: boolean

  checkAccessible(): Promise<void>
  ensureReady(): Promise<void>

  putFile(input: PutFileInput): Promise<StoredObjectResult>
  putFileFromStream(input: PutFileFromStreamInput): Promise<StoredObjectResult>
  getFile(key: string, expectedSha256?: string): Promise<Uint8Array>
  computeFileSha256(key: string): Promise<{ bytes: number; sha256: string }>
  headFile(key: string): Promise<ObjectHeadResult | null>
  copyFile(input: CopyFileInput): Promise<CopyFileResult>
  deleteFile(key: string): Promise<void>
  deletePrefix(prefix: string): Promise<void>

  createPresignedPutUrl(input: PresignedUrlOptions): Promise<PresignedUrlResult>
  createPresignedGetUrl(input: PresignedUrlOptions): Promise<PresignedUrlResult>

  initMultipartUpload(input: InitMultipartUploadInput): Promise<InitMultipartUploadResult>
  signMultipartPart(input: SignMultipartPartInput): Promise<PresignedUrlResult>
  completeMultipartUpload(input: CompleteMultipartUploadInput): Promise<CompleteMultipartUploadResult>
  abortMultipartUpload(input: AbortMultipartUploadInput): Promise<void>
}
