import type {
  PresignedUrlOptions,
  PresignedUrlResult,
  SignMultipartPartInput,
} from '../provider.ts'
import {
  UNSIGNED_PAYLOAD,
  createPresignedS3Url,
  sanitizeObjectKey,
} from '../s3-sigv4.ts'
import type { S3ClientContext } from './http-client.ts'

export function createPresignedPutObjectUrl(
  client: S3ClientContext,
  input: PresignedUrlOptions,
): PresignedUrlResult {
  const logicalKey = sanitizeObjectKey(input.key)
  const fullKey = client.resolveObjectKey(logicalKey)
  const expiresInSeconds = input.expiresInSeconds ?? client.defaultPresignExpiresSeconds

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
    endpoint: client.publicEndpoint,
    bucket: client.bucket,
    region: client.region,
    credentials: client.credentials,
    key: fullKey,
    expiresInSeconds,
    headers: signedHeaders,
    payloadSha256: input.contentSha256 ?? UNSIGNED_PAYLOAD,
    forcePathStyle: client.forcePathStyle,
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

export function createPresignedGetObjectUrl(
  client: S3ClientContext,
  input: PresignedUrlOptions,
): PresignedUrlResult {
  const logicalKey = sanitizeObjectKey(input.key)
  const fullKey = client.resolveObjectKey(logicalKey)
  const expiresInSeconds = input.expiresInSeconds ?? client.defaultPresignExpiresSeconds

  const query: Record<string, string | undefined> = {}
  if (input.responseContentDisposition) {
    query['response-content-disposition'] = input.responseContentDisposition
  }
  if (input.responseContentType) {
    query['response-content-type'] = input.responseContentType
  }

  const presigned = createPresignedS3Url({
    method: 'GET',
    endpoint: client.publicEndpoint,
    bucket: client.bucket,
    region: client.region,
    credentials: client.credentials,
    key: fullKey,
    expiresInSeconds,
    query,
    payloadSha256: UNSIGNED_PAYLOAD,
    forcePathStyle: client.forcePathStyle,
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

export function signMultipartObjectPart(
  client: S3ClientContext,
  input: SignMultipartPartInput,
): PresignedUrlResult {
  const logicalKey = sanitizeObjectKey(input.key)
  const fullKey = client.resolveObjectKey(logicalKey)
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
    endpoint: client.publicEndpoint,
    bucket: client.bucket,
    region: client.region,
    credentials: client.credentials,
    key: fullKey,
    expiresInSeconds: input.expiresInSeconds ?? client.defaultPresignExpiresSeconds,
    query: {
      partNumber: String(input.partNumber),
      uploadId,
    },
    headers: signedHeaders,
    payloadSha256: UNSIGNED_PAYLOAD,
    forcePathStyle: client.forcePathStyle,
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
