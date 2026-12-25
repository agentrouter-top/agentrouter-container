// Zero-SDK S3-compatible ObjectStorageProvider built on native fetch + Node crypto SigV4.
// Compatible with Tencent Cloud COS, Alibaba Cloud OSS S3-compatible endpoint,
// Cloudflare R2, MinIO, and AWS S3.

import { createHash } from 'node:crypto'
import { HttpError } from '../errors.ts'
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
  EMPTY_PAYLOAD_SHA256,
  UNSIGNED_PAYLOAD,
  createPresignedS3Url,
  joinObjectKey,
  parseEndpointUrl,
  redactUrlForError,
  sanitizeBucketName,
  sanitizeKeyPrefix,
  sanitizeObjectKey,
  sanitizeRegion,
  sha256Hex,
  signS3Request,
  uriEncode,
  type S3Credentials,
} from './s3-sigv4.ts'

export const DEFAULT_S3_PRESIGN_EXPIRES_SECONDS = 900 // 15 minutes
export const DEFAULT_S3_REQUEST_TIMEOUT_MS = 60_000
export const DEFAULT_S3_MULTIPART_PART_BYTES = 8 * 1024 * 1024 // 8 MiB (>= 5 MiB S3 minimum)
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
  /** Optional custom fetch implementation (useful for tests or custom HTTP agents). */
  fetchImpl?: typeof fetch
}

// ---- Minimal Safe XML Helpers (Zero External Dependencies) ----

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function unescapeXml(raw: string): string {
  return raw
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function extractXmlTag(xml: string, tagName: string): string | undefined {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</${tagName}>`, 'i')
  const match = re.exec(xml)
  return match?.[1] !== undefined ? unescapeXml(match[1].trim()) : undefined
}

function extractAllXmlTags(xml: string, tagName: string): string[] {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</${tagName}>`, 'gi')
  const results: string[] = []
  let match: RegExpExecArray | null
  while ((match = re.exec(xml)) !== null) {
    if (match[1] !== undefined) {
      results.push(unescapeXml(match[1].trim()))
    }
  }
  return results
}

function parseS3XmlError(body: string): { code?: string; message?: string } | null {
  if (!body || !/<Error[\s>]/i.test(body)) return null
  const code = extractXmlTag(body, 'Code')
  const message = extractXmlTag(body, 'Message')
  if (!code && !message) return null
  return { code, message }
}

function normalizeEtag(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  return trimmed.replace(/^"+|"+$/g, '')
}

function formatEtagForXml(raw: string): string {
  const clean = raw.trim().replace(/^"+|"+$/g, '')
  if (!clean) {
    throw new Error('Multipart part ETag cannot be empty')
  }
  return `"${clean}"`
}

function sanitizeMetadataHeaders(metadata?: Record<string, string>): Record<string, string> {
  if (!metadata) return {}
  const out: Record<string, string> = {}
  for (const [rawKey, rawVal] of Object.entries(metadata)) {
    const cleanKey = rawKey.toLowerCase().replace(/[^a-z0-9_-]/g, '')
    if (!cleanKey) continue
    // S3 HTTP headers must be single-line ASCII without CR/LF
    const cleanVal = String(rawVal).replace(/[\r\n\u0000-\u001f\u007f]/g, ' ').trim()
    if (!cleanVal) continue
    out[`x-amz-meta-${cleanKey}`] = cleanVal
  }
  return out
}

function toFetchBody(bytes: Uint8Array | undefined): Uint8Array<ArrayBuffer> | undefined {
  if (bytes === undefined) return undefined
  if (bytes.buffer instanceof ArrayBuffer) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy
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

  private readonly credentials: S3Credentials
  private readonly fetchImpl: typeof fetch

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
    this.credentials = {
      accessKeyId,
      secretAccessKey,
      ...(config.sessionToken?.trim() ? { sessionToken: config.sessionToken.trim() } : {}),
    }

    const timeout = config.requestTimeoutMs ?? DEFAULT_S3_REQUEST_TIMEOUT_MS
    this.requestTimeoutMs = Number.isFinite(timeout) && timeout >= 1000 ? Math.floor(timeout) : DEFAULT_S3_REQUEST_TIMEOUT_MS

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

    this.fetchImpl = config.fetchImpl ?? globalThis.fetch
  }

  private resolveObjectKey(rawKey: string): string {
    return joinObjectKey(this.keyPrefix, rawKey)
  }

  private resolveListPrefix(rawPrefix: string): string {
    const clean = sanitizeKeyPrefix(rawPrefix)
    if (!clean) {
      throw new Error('Refusing to delete an empty object storage prefix')
    }
    const combined = joinObjectKey(this.keyPrefix, clean)
    return `${combined}/`
  }

  private async sendSigned(input: {
    method: string
    key?: string
    query?: Record<string, string | undefined>
    headers?: Record<string, string | undefined>
    body?: Uint8Array | string
    payloadSha256?: string
    timeoutMs?: number
  }): Promise<Response> {
    const bodyBytes =
      input.body === undefined
        ? undefined
        : typeof input.body === 'string'
          ? Buffer.from(input.body, 'utf8')
          : input.body
    const computedSha =
      input.payloadSha256 ??
      (bodyBytes && bodyBytes.byteLength > 0 ? sha256Hex(bodyBytes) : EMPTY_PAYLOAD_SHA256)

    const headers: Record<string, string | undefined> = { ...(input.headers ?? {}) }
    if (bodyBytes !== undefined) {
      headers['content-length'] = String(bodyBytes.byteLength)
    }

    const signed = signS3Request({
      method: input.method,
      endpoint: this.endpoint,
      bucket: this.bucket,
      region: this.region,
      credentials: this.credentials,
      key: input.key,
      query: input.query,
      headers,
      payloadSha256: computedSha,
      forcePathStyle: this.forcePathStyle,
    })

    const timeoutMs = input.timeoutMs ?? this.requestTimeoutMs
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const fetchBody = toFetchBody(bodyBytes)
      return await this.fetchImpl(signed.url, {
        method: signed.method,
        headers: signed.headers,
        body: fetchBody,
        signal: controller.signal,
      })
    } catch (err) {
      const safeTarget = redactUrlForError(signed.url)
      const reason = err instanceof Error ? err.message : String(err)
      throw new Error(`S3 request ${signed.method} ${safeTarget} failed: ${reason}`)
    } finally {
      clearTimeout(timer)
    }
  }

  private async formatHttpFailure(
    operation: string,
    res: Response,
    key?: string,
  ): Promise<Error> {
    const rawText = await res.text().catch(() => '')
    const parsed = parseS3XmlError(rawText)
    const detail = parsed
      ? `${parsed.code ?? 'S3Error'}${parsed.message ? `: ${parsed.message}` : ''}`
      : `HTTP ${res.status}`
    const target = key ? `bucket="${this.bucket}" key="${key}"` : `bucket="${this.bucket}"`
    return new Error(`S3 ${operation} failed (${target}, status=${res.status}): ${detail}`)
  }

  async checkAccessible(): Promise<void> {
    const res = await this.sendSigned({ method: 'HEAD' })
    if (!res.ok) {
      throw await this.formatHttpFailure('HeadBucket', res)
    }
  }

  async ensureReady(): Promise<void> {
    await this.checkAccessible()
  }

  async putFile(input: PutFileInput): Promise<StoredObjectResult> {
    const logicalKey = sanitizeObjectKey(input.key)
    const fullKey = this.resolveObjectKey(logicalKey)
    const sha256 = sha256Hex(input.data)

    if (input.expectedSha256 && input.expectedSha256.toLowerCase() !== sha256) {
      throw new HttpError(
        400,
        'sha256_mismatch',
        'Uploaded payload SHA-256 does not match expected SHA-256 header',
      )
    }

    const metaHeaders = sanitizeMetadataHeaders({
      ...(input.metadata ?? {}),
      sha256,
    })

    const res = await this.sendSigned({
      method: 'PUT',
      key: fullKey,
      headers: {
        'content-type': input.contentType ?? 'application/octet-stream',
        ...metaHeaders,
      },
      body: input.data,
      payloadSha256: sha256,
    })
    if (!res.ok) {
      throw await this.formatHttpFailure('PutObject', res, logicalKey)
    }

    return {
      key: logicalKey,
      bytes: input.data.byteLength,
      sha256,
      etag: normalizeEtag(res.headers.get('etag')),
    }
  }

  async putFileFromStream(input: PutFileFromStreamInput): Promise<StoredObjectResult> {
    const logicalKey = sanitizeObjectKey(input.key)
    const fullKey = this.resolveObjectKey(logicalKey)
    const contentType = input.contentType ?? 'application/octet-stream'

    const hash = createHash('sha256')
    let totalBytes = 0
    let bufferedChunks: Buffer[] = []
    let bufferedBytes = 0
    let uploadId: string | null = null
    let nextPartNumber = 1
    const completedParts: Array<{ partNumber: number; etag: string }> = []

    const flushPart = async (partBuf: Buffer): Promise<void> => {
      if (!uploadId) {
        const init = await this.initMultipartUpload({
          key: logicalKey,
          contentType,
          metadata: input.metadata,
        })
        uploadId = init.uploadId
      }
      const partNumber = nextPartNumber++
      const partSha = sha256Hex(partBuf)
      const res = await this.sendSigned({
        method: 'PUT',
        key: fullKey,
        query: {
          partNumber: String(partNumber),
          uploadId,
        },
        body: partBuf,
        payloadSha256: partSha,
      })
      if (!res.ok) {
        throw await this.formatHttpFailure(`UploadPart(${partNumber})`, res, logicalKey)
      }
      const etag = normalizeEtag(res.headers.get('etag'))
      if (!etag) {
        throw new Error(`S3 UploadPart(${partNumber}) did not return an ETag header`)
      }
      completedParts.push({ partNumber, etag })
    }

    const drainFullParts = async (): Promise<void> => {
      while (bufferedBytes >= this.multipartPartSizeBytes) {
        const combined = bufferedChunks.length === 1 ? bufferedChunks[0]! : Buffer.concat(bufferedChunks)
        const partBuf = combined.subarray(0, this.multipartPartSizeBytes)
        const remainder = combined.subarray(this.multipartPartSizeBytes)
        bufferedChunks = remainder.byteLength > 0 ? [Buffer.from(remainder)] : []
        bufferedBytes = remainder.byteLength
        await flushPart(partBuf)
      }
    }

    try {
      for await (const chunk of input.stream) {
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
          bufferedChunks.push(buf)
          bufferedBytes += buf.byteLength
          if (bufferedBytes >= this.multipartPartSizeBytes) {
            await drainFullParts()
          }
        }
      }

      const sha256 = hash.digest('hex')
      if (input.expectedSha256 && input.expectedSha256.toLowerCase() !== sha256) {
        throw new HttpError(
          400,
          'sha256_mismatch',
          'Uploaded payload SHA-256 does not match X-Sandbox-Sha256 header',
        )
      }

      const remaining =
        bufferedChunks.length === 0
          ? Buffer.alloc(0)
          : bufferedChunks.length === 1
            ? bufferedChunks[0]!
            : Buffer.concat(bufferedChunks)

      // Small stream that never crossed multipartPartSizeBytes -> single exact PutObject
      // (guarantees exact Content-Length + exact SHA-256 + zero 411 errors on COS/OSS/R2/S3).
      if (!uploadId) {
        return await this.putFile({
          key: logicalKey,
          data: new Uint8Array(remaining.buffer, remaining.byteOffset, remaining.byteLength),
          contentType,
          expectedSha256: sha256,
          metadata: input.metadata,
        })
      }

      if (remaining.byteLength > 0) {
        await flushPart(remaining)
      }

      const completed = await this.completeMultipartUpload({
        key: logicalKey,
        uploadId,
        parts: completedParts,
      })

      return {
        key: logicalKey,
        bytes: totalBytes,
        sha256,
        etag: completed.etag,
      }
    } catch (err) {
      if (uploadId) {
        await this.abortMultipartUpload({ key: logicalKey, uploadId }).catch(() => {})
      }
      throw err
    }
  }

  async getFile(key: string, expectedSha256?: string): Promise<Uint8Array> {
    const logicalKey = sanitizeObjectKey(key)
    const fullKey = this.resolveObjectKey(logicalKey)

    const res = await this.sendSigned({
      method: 'GET',
      key: fullKey,
    })
    if (res.status === 404) {
      throw new HttpError(
        404,
        'file_content_missing',
        'Stored file payload is unavailable in object storage',
      )
    }
    if (!res.ok) {
      throw await this.formatHttpFailure('GetObject', res, logicalKey)
    }

    const arrayBuf = await res.arrayBuffer()
    const bytes = new Uint8Array(arrayBuf)
    if (expectedSha256) {
      const actual = sha256Hex(bytes)
      if (actual !== expectedSha256.toLowerCase()) {
        throw new HttpError(500, 'file_integrity_error', 'Stored file SHA-256 verification failed')
      }
    }
    return bytes
  }

  async computeFileSha256(key: string): Promise<{ bytes: number; sha256: string }> {
    const logicalKey = sanitizeObjectKey(key)
    const fullKey = this.resolveObjectKey(logicalKey)

    const res = await this.sendSigned({
      method: 'GET',
      key: fullKey,
    })
    if (res.status === 404) {
      throw new HttpError(
        404,
        'file_content_missing',
        'Stored file payload is unavailable in object storage',
      )
    }
    if (!res.ok) {
      throw await this.formatHttpFailure('GetObject', res, logicalKey)
    }

    const hash = createHash('sha256')
    let totalBytes = 0
    if (res.body) {
      for await (const chunk of res.body) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        totalBytes += buf.byteLength
        hash.update(buf)
      }
    } else {
      const buf = Buffer.from(await res.arrayBuffer())
      totalBytes = buf.byteLength
      hash.update(buf)
    }
    return { bytes: totalBytes, sha256: hash.digest('hex') }
  }

  async headFile(key: string): Promise<ObjectHeadResult | null> {
    const logicalKey = sanitizeObjectKey(key)
    const fullKey = this.resolveObjectKey(logicalKey)

    const res = await this.sendSigned({
      method: 'HEAD',
      key: fullKey,
    })
    if (res.status === 404) {
      return null
    }
    if (!res.ok) {
      throw await this.formatHttpFailure('HeadObject', res, logicalKey)
    }

    const rawLength = res.headers.get('content-length')
    const bytes = rawLength !== null ? Number(rawLength) : 0
    const metadata: Record<string, string> = {}
    res.headers.forEach((value, name) => {
      const lower = name.toLowerCase()
      if (lower.startsWith('x-amz-meta-')) {
        metadata[lower.slice('x-amz-meta-'.length)] = value
      }
    })

    return {
      key: logicalKey,
      bytes: Number.isFinite(bytes) && bytes >= 0 ? Math.floor(bytes) : 0,
      contentType: res.headers.get('content-type') ?? undefined,
      etag: normalizeEtag(res.headers.get('etag')),
      lastModified: res.headers.get('last-modified') ?? undefined,
      sha256: metadata.sha256 || undefined,
      metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
    }
  }

  async copyFile(input: CopyFileInput): Promise<CopyFileResult> {
    const logicalSrc = sanitizeObjectKey(input.sourceKey)
    const logicalDst = sanitizeObjectKey(input.destinationKey)
    const fullSrc = this.resolveObjectKey(logicalSrc)
    const fullDst = this.resolveObjectKey(logicalDst)

    const encodedCopySource = `/${uriEncode(this.bucket, true)}/${uriEncode(fullSrc, false)}`
    const replaceMeta = Boolean(input.contentType || (input.metadata && Object.keys(input.metadata).length > 0))
    const headers: Record<string, string | undefined> = {
      'x-amz-copy-source': encodedCopySource,
      'x-amz-metadata-directive': replaceMeta ? 'REPLACE' : 'COPY',
      ...(input.contentType ? { 'content-type': input.contentType } : {}),
      ...sanitizeMetadataHeaders(input.metadata),
    }

    const res = await this.sendSigned({
      method: 'PUT',
      key: fullDst,
      headers,
      payloadSha256: EMPTY_PAYLOAD_SHA256,
    })
    if (res.status === 404) {
      throw new HttpError(404, 'file_content_missing', 'Source object not found for copy')
    }
    if (!res.ok) {
      throw await this.formatHttpFailure('CopyObject', res, logicalDst)
    }

    // S3 CopyObject may return HTTP 200 with an embedded <Error> XML body on mid-copy failures.
    const xml = await res.text()
    const embeddedErr = parseS3XmlError(xml)
    if (embeddedErr) {
      throw new Error(
        `S3 CopyObject failed (${logicalSrc} -> ${logicalDst}): ${embeddedErr.code ?? 'S3Error'}${embeddedErr.message ? `: ${embeddedErr.message}` : ''}`,
      )
    }

    return {
      key: logicalDst,
      etag: normalizeEtag(extractXmlTag(xml, 'ETag') ?? res.headers.get('etag')),
    }
  }

  async deleteFile(key: string): Promise<void> {
    if (!key) return
    const logicalKey = sanitizeObjectKey(key)
    const fullKey = this.resolveObjectKey(logicalKey)

    const res = await this.sendSigned({
      method: 'DELETE',
      key: fullKey,
    })
    if (res.status === 404 || res.ok) {
      return
    }
    throw await this.formatHttpFailure('DeleteObject', res, logicalKey)
  }

  async deletePrefix(prefix: string): Promise<void> {
    const fullPrefix = this.resolveListPrefix(prefix)
    let continuationToken: string | undefined

    do {
      const res = await this.sendSigned({
        method: 'GET',
        query: {
          'list-type': '2',
          prefix: fullPrefix,
          ...(continuationToken ? { 'continuation-token': continuationToken } : {}),
        },
      })
      if (res.status === 404) return
      if (!res.ok) {
        throw await this.formatHttpFailure('ListObjectsV2', res)
      }
      const xml = await res.text()
      const keys = extractAllXmlTags(xml, 'Key')

      // Delete individually with bounded concurrency (avoids Content-MD5 vs CRC32 quirks across COS/OSS/R2).
      const concurrency = 8
      for (let i = 0; i < keys.length; i += concurrency) {
        const batch = keys.slice(i, i + concurrency)
        await Promise.all(
          batch.map(async (fullKey) => {
            if (!fullKey.startsWith(fullPrefix)) return
            const delRes = await this.sendSigned({
              method: 'DELETE',
              key: fullKey,
            })
            if (!delRes.ok && delRes.status !== 404) {
              throw await this.formatHttpFailure('DeleteObject', delRes, fullKey)
            }
          }),
        )
      }

      const isTruncated = extractXmlTag(xml, 'IsTruncated')?.toLowerCase() === 'true'
      continuationToken = isTruncated ? extractXmlTag(xml, 'NextContinuationToken') : undefined
    } while (continuationToken)
  }

  async createPresignedPutUrl(input: PresignedUrlOptions): Promise<PresignedUrlResult> {
    const logicalKey = sanitizeObjectKey(input.key)
    const fullKey = this.resolveObjectKey(logicalKey)
    const expiresInSeconds = input.expiresInSeconds ?? this.defaultPresignExpiresSeconds

    const signedHeaders: Record<string, string | undefined> = {}
    if (input.contentType) {
      signedHeaders['Content-Type'] = input.contentType
    }
    if (input.contentLength !== undefined) {
      if (!Number.isInteger(input.contentLength) || input.contentLength < 0) {
        throw new Error(`Invalid presign contentLength: ${input.contentLength}`)
      }
      signedHeaders['Content-Length'] = String(input.contentLength)
    }

    const presigned = createPresignedS3Url({
      method: 'PUT',
      endpoint: this.publicEndpoint,
      bucket: this.bucket,
      region: this.region,
      credentials: this.credentials,
      key: fullKey,
      expiresInSeconds,
      headers: signedHeaders,
      payloadSha256: input.contentSha256 ?? UNSIGNED_PAYLOAD,
      forcePathStyle: this.forcePathStyle,
    })

    return {
      url: presigned.url,
      method: 'PUT',
      headers: presigned.headers,
      expiresAt: presigned.expiresAt,
      expiresInSeconds: presigned.expiresInSeconds,
      key: logicalKey,
    }
  }

  async createPresignedGetUrl(input: PresignedUrlOptions): Promise<PresignedUrlResult> {
    const logicalKey = sanitizeObjectKey(input.key)
    const fullKey = this.resolveObjectKey(logicalKey)
    const expiresInSeconds = input.expiresInSeconds ?? this.defaultPresignExpiresSeconds

    const query: Record<string, string | undefined> = {}
    if (input.responseContentDisposition) {
      query['response-content-disposition'] = input.responseContentDisposition
    }
    if (input.responseContentType) {
      query['response-content-type'] = input.responseContentType
    }

    const presigned = createPresignedS3Url({
      method: 'GET',
      endpoint: this.publicEndpoint,
      bucket: this.bucket,
      region: this.region,
      credentials: this.credentials,
      key: fullKey,
      expiresInSeconds,
      query,
      payloadSha256: UNSIGNED_PAYLOAD,
      forcePathStyle: this.forcePathStyle,
    })

    return {
      url: presigned.url,
      method: 'GET',
      headers: presigned.headers,
      expiresAt: presigned.expiresAt,
      expiresInSeconds: presigned.expiresInSeconds,
      key: logicalKey,
    }
  }

  async initMultipartUpload(input: InitMultipartUploadInput): Promise<InitMultipartUploadResult> {
    const logicalKey = sanitizeObjectKey(input.key)
    const fullKey = this.resolveObjectKey(logicalKey)

    const res = await this.sendSigned({
      method: 'POST',
      key: fullKey,
      query: { uploads: '' },
      headers: {
        'content-type': input.contentType ?? 'application/octet-stream',
        ...sanitizeMetadataHeaders(input.metadata),
      },
      payloadSha256: EMPTY_PAYLOAD_SHA256,
    })
    if (!res.ok) {
      throw await this.formatHttpFailure('CreateMultipartUpload', res, logicalKey)
    }

    const xml = await res.text()
    const uploadId = extractXmlTag(xml, 'UploadId')
    if (!uploadId) {
      throw new Error(`S3 CreateMultipartUpload did not return an UploadId for key "${logicalKey}"`)
    }
    return {
      key: logicalKey,
      uploadId,
    }
  }

  async signMultipartPart(input: SignMultipartPartInput): Promise<PresignedUrlResult> {
    const logicalKey = sanitizeObjectKey(input.key)
    const fullKey = this.resolveObjectKey(logicalKey)
    const uploadId = input.uploadId.trim()
    if (!uploadId) {
      throw new Error('signMultipartPart requires a non-empty uploadId')
    }
    if (!Number.isInteger(input.partNumber) || input.partNumber < 1 || input.partNumber > 10_000) {
      throw new Error(`Invalid multipart partNumber (${input.partNumber}): must be integer 1..10000`)
    }

    const signedHeaders: Record<string, string | undefined> = {}
    if (input.contentLength !== undefined) {
      if (!Number.isInteger(input.contentLength) || input.contentLength < 0) {
        throw new Error(`Invalid multipart part contentLength: ${input.contentLength}`)
      }
      signedHeaders['Content-Length'] = String(input.contentLength)
    }

    const presigned = createPresignedS3Url({
      method: 'PUT',
      endpoint: this.publicEndpoint,
      bucket: this.bucket,
      region: this.region,
      credentials: this.credentials,
      key: fullKey,
      expiresInSeconds: input.expiresInSeconds ?? this.defaultPresignExpiresSeconds,
      query: {
        partNumber: String(input.partNumber),
        uploadId,
      },
      headers: signedHeaders,
      payloadSha256: UNSIGNED_PAYLOAD,
      forcePathStyle: this.forcePathStyle,
    })

    return {
      url: presigned.url,
      method: 'PUT',
      headers: presigned.headers,
      expiresAt: presigned.expiresAt,
      expiresInSeconds: presigned.expiresInSeconds,
      key: logicalKey,
    }
  }

  async completeMultipartUpload(
    input: CompleteMultipartUploadInput,
  ): Promise<CompleteMultipartUploadResult> {
    const logicalKey = sanitizeObjectKey(input.key)
    const fullKey = this.resolveObjectKey(logicalKey)
    const uploadId = input.uploadId.trim()
    if (!uploadId) {
      throw new Error('completeMultipartUpload requires a non-empty uploadId')
    }
    if (!Array.isArray(input.parts) || input.parts.length === 0) {
      throw new Error('completeMultipartUpload requires at least one completed part')
    }

    const sortedParts = [...input.parts].sort((a, b) => a.partNumber - b.partNumber)
    const partsXml = sortedParts
      .map((part) => {
        if (!Number.isInteger(part.partNumber) || part.partNumber < 1 || part.partNumber > 10_000) {
          throw new Error(`Invalid multipart partNumber (${part.partNumber}): must be 1..10000`)
        }
        const etag = escapeXml(formatEtagForXml(part.etag))
        return `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${etag}</ETag></Part>`
      })
      .join('')
    const bodyXml = `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUpload>${partsXml}</CompleteMultipartUpload>`

    const res = await this.sendSigned({
      method: 'POST',
      key: fullKey,
      query: { uploadId },
      headers: { 'content-type': 'application/xml' },
      body: bodyXml,
    })
    if (!res.ok) {
      throw await this.formatHttpFailure('CompleteMultipartUpload', res, logicalKey)
    }

    const xml = await res.text()
    const embeddedErr = parseS3XmlError(xml)
    if (embeddedErr) {
      throw new Error(
        `S3 CompleteMultipartUpload failed (${logicalKey}): ${embeddedErr.code ?? 'S3Error'}${embeddedErr.message ? `: ${embeddedErr.message}` : ''}`,
      )
    }

    return {
      key: logicalKey,
      etag: normalizeEtag(extractXmlTag(xml, 'ETag') ?? res.headers.get('etag')),
      location: extractXmlTag(xml, 'Location'),
    }
  }

  async abortMultipartUpload(input: AbortMultipartUploadInput): Promise<void> {
    const logicalKey = sanitizeObjectKey(input.key)
    const fullKey = this.resolveObjectKey(logicalKey)
    const uploadId = input.uploadId.trim()
    if (!uploadId) return

    const res = await this.sendSigned({
      method: 'DELETE',
      key: fullKey,
      query: { uploadId },
    })
    if (res.ok || res.status === 404) {
      return
    }
    throw await this.formatHttpFailure('AbortMultipartUpload', res, logicalKey)
  }
}
