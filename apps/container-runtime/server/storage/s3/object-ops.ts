import { createHash } from 'node:crypto'
import { HttpError } from '../../errors.ts'
import type {
  CopyFileInput,
  CopyFileResult,
  ObjectHeadResult,
  PutFileInput,
  StoredObjectResult,
} from '../provider.ts'
import {
  EMPTY_PAYLOAD_SHA256,
  sanitizeObjectKey,
  sha256Hex,
  uriEncode,
} from '../s3-sigv4.ts'
import {
  cancelResponseBody,
  sanitizeMetadataHeaders,
  type S3ClientContext,
} from './http-client.ts'
import {
  extractXmlTag,
  normalizeEtag,
  parseS3XmlError,
} from './xml.ts'

export async function checkBucketAccessible(client: S3ClientContext): Promise<void> {
  const res = await client.sendSigned({ method: 'HEAD' })
  if (!res.ok) {
    throw await client.formatHttpFailure('HeadBucket', res)
  }
  cancelResponseBody(res)
}

export async function putObject(
  client: S3ClientContext,
  input: PutFileInput,
): Promise<StoredObjectResult> {
  const logicalKey = sanitizeObjectKey(input.key)
  const fullKey = client.resolveObjectKey(logicalKey)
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

  const res = await client.sendSigned({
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
    throw await client.formatHttpFailure('PutObject', res, logicalKey)
  }
  cancelResponseBody(res)

  return {
    key: logicalKey,
    bytes: input.data.byteLength,
    sha256,
    etag: normalizeEtag(res.headers.get('etag')),
  }
}

export async function getObject(
  client: S3ClientContext,
  key: string,
  expectedSha256?: string,
): Promise<Uint8Array> {
  const logicalKey = sanitizeObjectKey(key)
  const fullKey = client.resolveObjectKey(logicalKey)

  const res = await client.sendSigned({
    method: 'GET',
    key: fullKey,
  })
  if (res.status === 404) {
    cancelResponseBody(res)
    throw new HttpError(
      404,
      'file_content_missing',
      'Stored file payload is unavailable in object storage',
    )
  }
  if (!res.ok) {
    throw await client.formatHttpFailure('GetObject', res, logicalKey)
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

export async function computeObjectSha256(
  client: S3ClientContext,
  key: string,
): Promise<{ bytes: number; sha256: string }> {
  const logicalKey = sanitizeObjectKey(key)
  const fullKey = client.resolveObjectKey(logicalKey)

  const res = await client.sendSigned({
    method: 'GET',
    key: fullKey,
  })
  if (res.status === 404) {
    cancelResponseBody(res)
    throw new HttpError(
      404,
      'file_content_missing',
      'Stored file payload is unavailable in object storage',
    )
  }
  if (!res.ok) {
    throw await client.formatHttpFailure('GetObject', res, logicalKey)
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

export async function headObject(
  client: S3ClientContext,
  key: string,
): Promise<ObjectHeadResult | null> {
  const logicalKey = sanitizeObjectKey(key)
  const fullKey = client.resolveObjectKey(logicalKey)

  const res = await client.sendSigned({
    method: 'HEAD',
    key: fullKey,
  })
  if (res.status === 404) {
    cancelResponseBody(res)
    return null
  }
  if (!res.ok) {
    throw await client.formatHttpFailure('HeadObject', res, logicalKey)
  }
  cancelResponseBody(res)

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

export async function copyObject(
  client: S3ClientContext,
  input: CopyFileInput,
): Promise<CopyFileResult> {
  const logicalSrc = sanitizeObjectKey(input.sourceKey)
  const logicalDst = sanitizeObjectKey(input.destinationKey)
  const fullSrc = client.resolveObjectKey(logicalSrc)
  const fullDst = client.resolveObjectKey(logicalDst)

  const encodedCopySource = `/${uriEncode(client.bucket, true)}/${uriEncode(fullSrc, false)}`
  const replaceMeta = Boolean(
    input.contentType || (input.metadata && Object.keys(input.metadata).length > 0),
  )
  const headers: Record<string, string | undefined> = {
    'x-amz-copy-source': encodedCopySource,
    'x-amz-metadata-directive': replaceMeta ? 'REPLACE' : 'COPY',
    ...(input.contentType ? { 'content-type': input.contentType } : {}),
    ...sanitizeMetadataHeaders(input.metadata),
  }

  const res = await client.sendSigned({
    method: 'PUT',
    key: fullDst,
    headers,
    payloadSha256: EMPTY_PAYLOAD_SHA256,
  })
  if (res.status === 404) {
    cancelResponseBody(res)
    throw new HttpError(404, 'file_content_missing', 'Source object not found for copy')
  }
  if (!res.ok) {
    throw await client.formatHttpFailure('CopyObject', res, logicalDst)
  }

  // S3 CopyObject may return HTTP 200 with an embedded <Error> XML body on mid-copy failures.
  const xml = await res.text()
  const embeddedErr = parseS3XmlError(xml)
  if (embeddedErr) {
    const safeDetail = client.sanitizeErrorText(
      `${embeddedErr.code ?? 'S3Error'}${embeddedErr.message ? `: ${embeddedErr.message}` : ''}`,
    )
    throw new Error(`S3 CopyObject failed (${logicalSrc} -> ${logicalDst}): ${safeDetail}`)
  }

  return {
    key: logicalDst,
    etag: normalizeEtag(extractXmlTag(xml, 'ETag') ?? res.headers.get('etag')),
  }
}

