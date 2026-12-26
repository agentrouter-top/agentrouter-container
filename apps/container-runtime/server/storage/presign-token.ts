// Tamper-proof HMAC-SHA256 upload token binding a presigned S3/COS/OSS PUT URL
// to a specific project, tenant subject, fileId, area, object key, declared size, and expiry.
// Prevents cross-project key hijacking or parameter tampering on /files/presign/complete.

import { createHmac, timingSafeEqual } from 'node:crypto'
import { SafeRelativePathSchema, SandboxAreaSchema, type SandboxArea } from '@agentrouter-top/container-protocol'
import { HttpError } from '../errors.ts'
import { sanitizeObjectKey } from './s3-sigv4.ts'

const TOKEN_DOMAIN_PREFIX = 'ar-presign-upload-v1:'

export interface PresignUploadTokenPayload {
  v: 1
  projectId: string
  subject: string
  fileId: string
  area: SandboxArea
  relativePath: string
  filename: string
  mimeType: string
  key: string
  expectedBytes: number
  expectedSha256?: string
  lifecycleBucket?: 'input' | 'process' | 'output' | 'final'
  replaceFileId?: string
  uploadedBy: 'customer' | 'agent'
  /** Unix timestamp (seconds) after which complete is rejected. */
  exp: number
}

function computeTokenMac(encodedPayload: string, secret: string): Buffer {
  return createHmac('sha256', secret)
    .update(TOKEN_DOMAIN_PREFIX, 'utf8')
    .update(encodedPayload, 'utf8')
    .digest()
}

export function signPresignUploadToken(payload: PresignUploadTokenPayload, secret: string): string {
  if (!secret || !secret.trim()) {
    throw new Error('Cannot sign presign upload token without session secret')
  }
  const safeKey = sanitizeObjectKey(payload.key)
  const normalized: PresignUploadTokenPayload = {
    ...payload,
    v: 1,
    area: SandboxAreaSchema.parse(payload.area),
    relativePath: SafeRelativePathSchema.parse(payload.relativePath),
    key: safeKey,
  }
  const encoded = Buffer.from(JSON.stringify(normalized), 'utf8').toString('base64url')
  const mac = computeTokenMac(encoded, secret).toString('base64url')
  return `${encoded}.${mac}`
}

export function verifyPresignUploadToken(
  token: string,
  secret: string,
  nowMs: number = Date.now(),
): PresignUploadTokenPayload {
  if (!token || typeof token !== 'string') {
    throw new HttpError(400, 'invalid_upload_token', 'Missing or invalid uploadToken')
  }
  const parts = token.split('.')
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new HttpError(400, 'invalid_upload_token', 'Malformed uploadToken')
  }

  const [encoded, providedMacB64] = parts
  let providedMac: Buffer
  try {
    providedMac = Buffer.from(providedMacB64, 'base64url')
  } catch {
    throw new HttpError(400, 'invalid_upload_token', 'Malformed uploadToken signature')
  }

  const expectedMac = computeTokenMac(encoded, secret)
  if (providedMac.byteLength !== expectedMac.byteLength || !timingSafeEqual(providedMac, expectedMac)) {
    throw new HttpError(400, 'invalid_upload_token', 'Invalid uploadToken signature')
  }

  let raw: unknown
  try {
    raw = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
  } catch {
    throw new HttpError(400, 'invalid_upload_token', 'Malformed uploadToken payload')
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'invalid_upload_token', 'Invalid uploadToken payload')
  }

  const obj = raw as Record<string, unknown>
  if (
    obj.v !== 1 ||
    typeof obj.projectId !== 'string' ||
    !obj.projectId ||
    typeof obj.subject !== 'string' ||
    !obj.subject ||
    typeof obj.fileId !== 'string' ||
    !obj.fileId ||
    typeof obj.filename !== 'string' ||
    !obj.filename ||
    typeof obj.mimeType !== 'string' ||
    !obj.mimeType ||
    typeof obj.key !== 'string' ||
    !obj.key ||
    typeof obj.expectedBytes !== 'number' ||
    !Number.isInteger(obj.expectedBytes) ||
    obj.expectedBytes < 0 ||
    (obj.uploadedBy !== 'customer' && obj.uploadedBy !== 'agent') ||
    typeof obj.exp !== 'number' ||
    !Number.isFinite(obj.exp)
  ) {
    throw new HttpError(400, 'invalid_upload_token', 'Incomplete or invalid uploadToken claims')
  }

  const nowSec = Math.floor(nowMs / 1000)
  if (obj.exp <= nowSec) {
    throw new HttpError(
      410,
      'upload_token_expired',
      'Presigned upload token has expired; please request a new upload URL',
    )
  }

  let safeKey: string
  let safeArea: SandboxArea
  let safeRelativePath: string
  try {
    safeKey = sanitizeObjectKey(obj.key)
    safeArea = SandboxAreaSchema.parse(obj.area)
    safeRelativePath = SafeRelativePathSchema.parse(obj.relativePath)
  } catch {
    throw new HttpError(400, 'invalid_upload_token', 'Unsafe uploadToken path or area claim')
  }

  const expectedSha256 =
    typeof obj.expectedSha256 === 'string' && /^[a-f0-9]{64}$/i.test(obj.expectedSha256)
      ? obj.expectedSha256.toLowerCase()
      : undefined
  const lifecycleBucket =
    obj.lifecycleBucket === 'input' ||
    obj.lifecycleBucket === 'process' ||
    obj.lifecycleBucket === 'output' ||
    obj.lifecycleBucket === 'final'
      ? obj.lifecycleBucket
      : undefined
  const replaceFileId =
    typeof obj.replaceFileId === 'string' && obj.replaceFileId.trim().length > 0
      ? obj.replaceFileId.trim()
      : undefined

  return {
    v: 1,
    projectId: obj.projectId,
    subject: obj.subject,
    fileId: obj.fileId,
    area: safeArea,
    relativePath: safeRelativePath,
    filename: obj.filename,
    mimeType: obj.mimeType,
    key: safeKey,
    expectedBytes: obj.expectedBytes,
    ...(expectedSha256 ? { expectedSha256 } : {}),
    ...(lifecycleBucket ? { lifecycleBucket } : {}),
    ...(replaceFileId ? { replaceFileId } : {}),
    uploadedBy: obj.uploadedBy,
    exp: obj.exp,
  }
}
