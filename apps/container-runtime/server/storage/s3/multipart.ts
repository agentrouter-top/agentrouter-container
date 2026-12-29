import { createHash } from 'node:crypto'
import { HttpError } from '../../errors.ts'
import type {
  AbortMultipartUploadInput,
  CompleteMultipartUploadInput,
  CompleteMultipartUploadResult,
  InitMultipartUploadInput,
  InitMultipartUploadResult,
  PutFileFromStreamInput,
  StoredObjectResult,
} from '../provider.ts'
import {
  EMPTY_PAYLOAD_SHA256,
  sanitizeObjectKey,
  sha256Hex,
} from '../s3-sigv4.ts'
import {
  cancelResponseBody,
  sanitizeMetadataHeaders,
  type S3ClientContext,
} from './http-client.ts'
import { putObject } from './object-ops.ts'
import {
  escapeXml,
  extractXmlTag,
  formatEtagForXml,
  normalizeEtag,
  parseS3XmlError,
} from './xml.ts'

export async function initMultipartObjectUpload(
  client: S3ClientContext,
  input: InitMultipartUploadInput,
): Promise<InitMultipartUploadResult> {
  const logicalKey = sanitizeObjectKey(input.key)
  const fullKey = client.resolveObjectKey(logicalKey)

  const res = await client.sendSigned({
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
    throw await client.formatHttpFailure('CreateMultipartUpload', res, logicalKey)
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

export async function completeMultipartObjectUpload(
  client: S3ClientContext,
  input: CompleteMultipartUploadInput,
): Promise<CompleteMultipartUploadResult> {
  const logicalKey = sanitizeObjectKey(input.key)
  const fullKey = client.resolveObjectKey(logicalKey)
  const uploadId = input.uploadId.trim()
  if (!uploadId) {
    throw new Error('completeMultipartUpload requires a non-empty uploadId')
  }
  if (!Array.isArray(input.parts) || input.parts.length === 0) {
    throw new Error('completeMultipartUpload requires at least one completed part')
  }

  const seenPartNumbers = new Set<number>()
  const sortedParts = [...input.parts].sort((a, b) => a.partNumber - b.partNumber)
  const partsXml = sortedParts
    .map((part) => {
      if (!Number.isInteger(part.partNumber) || part.partNumber < 1 || part.partNumber > 10_000) {
        throw new Error(`Invalid multipart partNumber (${part.partNumber}): must be 1..10000`)
      }
      if (seenPartNumbers.has(part.partNumber)) {
        throw new Error(`Duplicate multipart partNumber (${part.partNumber})`)
      }
      seenPartNumbers.add(part.partNumber)
      const etag = escapeXml(formatEtagForXml(part.etag))
      return `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${etag}</ETag></Part>`
    })
    .join('')
  const bodyXml = `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUpload>${partsXml}</CompleteMultipartUpload>`

  const res = await client.sendSigned({
    method: 'POST',
    key: fullKey,
    query: { uploadId },
    headers: { 'content-type': 'application/xml' },
    body: bodyXml,
  })
  if (!res.ok) {
    throw await client.formatHttpFailure('CompleteMultipartUpload', res, logicalKey)
  }

  const xml = await res.text()
  const embeddedErr = parseS3XmlError(xml)
  if (embeddedErr) {
    const safeDetail = client.sanitizeErrorText(
      `${embeddedErr.code ?? 'S3Error'}${embeddedErr.message ? `: ${embeddedErr.message}` : ''}`,
    )
    throw new Error(`S3 CompleteMultipartUpload failed (${logicalKey}): ${safeDetail}`)
  }

  return {
    key: logicalKey,
    etag: normalizeEtag(extractXmlTag(xml, 'ETag') ?? res.headers.get('etag')),
    location: extractXmlTag(xml, 'Location'),
  }
}

export async function abortMultipartObjectUpload(
  client: S3ClientContext,
  input: AbortMultipartUploadInput,
): Promise<void> {
  const logicalKey = sanitizeObjectKey(input.key)
  const fullKey = client.resolveObjectKey(logicalKey)
  const uploadId = input.uploadId.trim()
  if (!uploadId) return

  const res = await client.sendSigned({
    method: 'DELETE',
    key: fullKey,
    query: { uploadId },
  })
  if (res.ok || res.status === 404) {
    cancelResponseBody(res)
    return
  }
  throw await client.formatHttpFailure('AbortMultipartUpload', res, logicalKey)
}

export async function putObjectFromStream(
  client: S3ClientContext,
  input: PutFileFromStreamInput,
): Promise<StoredObjectResult> {
  const logicalKey = sanitizeObjectKey(input.key)
  const fullKey = client.resolveObjectKey(logicalKey)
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
      const init = await initMultipartObjectUpload(client, {
        key: logicalKey,
        contentType,
        metadata: input.metadata,
      })
      uploadId = init.uploadId
    }
    const partNumber = nextPartNumber++
    const partSha = sha256Hex(partBuf)
    const res = await client.sendSigned({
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
      throw await client.formatHttpFailure(`UploadPart(${partNumber})`, res, logicalKey)
    }
    cancelResponseBody(res)
    const etag = normalizeEtag(res.headers.get('etag'))
    if (!etag) {
      throw new Error(`S3 UploadPart(${partNumber}) did not return an ETag header`)
    }
    completedParts.push({ partNumber, etag })
  }

  const drainFullParts = async (): Promise<void> => {
    while (bufferedBytes >= client.multipartPartSizeBytes) {
      const combined =
        bufferedChunks.length === 1 ? bufferedChunks[0]! : Buffer.concat(bufferedChunks)
      const partBuf = combined.subarray(0, client.multipartPartSizeBytes)
      const remainder = combined.subarray(client.multipartPartSizeBytes)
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
        if (bufferedBytes >= client.multipartPartSizeBytes) {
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
      return await putObject(client, {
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

    const completed = await completeMultipartObjectUpload(client, {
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
      await abortMultipartObjectUpload(client, { key: logicalKey, uploadId }).catch(() => {})
    }
    throw err
  }
}
