import {
  EMPTY_PAYLOAD_SHA256,
  joinObjectKey,
  redactUrlForError,
  sanitizeKeyPrefix,
  sha256Hex,
  signS3Request,
  type S3Credentials,
} from '../s3-sigv4.ts'
import { parseS3XmlError } from './xml.ts'

export const MAX_S3_ERROR_BODY_CHARS = 8_192

export interface S3SignedRequestInput {
  method: string
  key?: string
  query?: Record<string, string | undefined>
  headers?: Record<string, string | undefined>
  body?: Uint8Array | string
  payloadSha256?: string
  timeoutMs?: number
}

export interface S3ClientContext {
  readonly endpoint: string
  readonly publicEndpoint: string
  readonly region: string
  readonly bucket: string
  readonly forcePathStyle: boolean
  readonly keyPrefix: string
  readonly requestTimeoutMs: number
  readonly defaultPresignExpiresSeconds: number
  readonly multipartPartSizeBytes: number
  readonly maxDeletePrefixPages: number
  readonly credentials: S3Credentials
  readonly fetchImpl: typeof fetch
  resolveObjectKey(rawKey: string): string
  resolveListPrefix(rawPrefix: string): string
  sendSigned(input: S3SignedRequestInput): Promise<Response>
  formatHttpFailure(operation: string, res: Response, key?: string): Promise<Error>
  sanitizeErrorText(raw: string): string
}

export function sanitizeMetadataHeaders(
  metadata?: Record<string, string>,
): Record<string, string> {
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

export function toFetchBody(bytes: Uint8Array | undefined): Uint8Array<ArrayBuffer> | undefined {
  if (bytes === undefined) return undefined
  if (bytes.buffer instanceof ArrayBuffer) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy
}

export function cancelResponseBody(res: Response): void {
  try {
    res.body?.cancel?.().catch(() => {})
  } catch {
    // Ignore body cancel errors on already-locked or closed streams
  }
}

export async function readBoundedResponseText(
  res: Response,
  maxChars = MAX_S3_ERROR_BODY_CHARS,
): Promise<string> {
  if (!res.body) {
    const text = await res.text().catch(() => '')
    return text.slice(0, maxChars)
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let out = ''
  let truncated = false
  try {
    while (out.length < maxChars) {
      const { done, value } = await reader.read()
      if (done) break
      if (value && value.byteLength > 0) {
        out += decoder.decode(value, { stream: true })
        if (out.length >= maxChars) {
          out = out.slice(0, maxChars)
          truncated = true
          break
        }
      }
    }
    if (!truncated) {
      out += decoder.decode()
      if (out.length > maxChars) out = out.slice(0, maxChars)
    }
  } catch {
    // Preserve any error detail safely collected prior to stream abort
  } finally {
    if (truncated) {
      await reader.cancel().catch(() => {})
    }
    reader.releaseLock()
  }
  return out
}

export function sanitizeS3ErrorText(
  raw: string,
  secrets: readonly (string | undefined)[] = [],
): string {
  let clean = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()

  for (const secret of secrets) {
    if (!secret) continue
    clean = clean.split(secret).join('[REDACTED]')
    const encoded = encodeURIComponent(secret)
    if (encoded && encoded !== secret) {
      clean = clean.split(encoded).join('[REDACTED]')
    }
  }

  clean = clean
    .replace(/\b(https?:\/\/)([^@\s/]+)@/gi, '$1[REDACTED]@')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(
      /\b(X-Amz-(?:Signature|Credential|Security-Token)|Signature|AWSAccessKeyId)\s*=\s*[^&\s"';,}]+/gi,
      '$1=[REDACTED]',
    )
    .replace(/\b(?:art_[A-Za-z0-9_-]{3,}|sk[-_][A-Za-z0-9_-]{3,})\b/g, '[REDACTED]')
    .replace(
      /(["']?\b(?:token|api[_-]?key|secret|authorization|access[_-]?token|refresh[_-]?token|password)\b["']?\s*[:=]\s*["']?)(?!Bearer\b|Basic\b|\[REDACTED\])([^"'\s&;,}]+)/gi,
      '$1[REDACTED]',
    )

  return clean.slice(0, 500)
}

export function createS3ClientContext(params: {
  endpoint: string
  publicEndpoint: string
  region: string
  bucket: string
  forcePathStyle: boolean
  keyPrefix: string
  requestTimeoutMs: number
  defaultPresignExpiresSeconds: number
  multipartPartSizeBytes: number
  maxDeletePrefixPages: number
  credentials: S3Credentials
  fetchImpl: typeof fetch
}): S3ClientContext {
  const secrets = [params.credentials.secretAccessKey, params.credentials.sessionToken]
  const sanitizeErrorText = (raw: string) => sanitizeS3ErrorText(raw, secrets)

  const resolveObjectKey = (rawKey: string): string => joinObjectKey(params.keyPrefix, rawKey)

  const resolveListPrefix = (rawPrefix: string): string => {
    const clean = sanitizeKeyPrefix(rawPrefix)
    if (!clean) {
      throw new Error('Refusing to delete an empty object storage prefix')
    }
    const combined = joinObjectKey(params.keyPrefix, clean)
    return `${combined}/`
  }

  const sendSigned = async (input: S3SignedRequestInput): Promise<Response> => {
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
      endpoint: params.endpoint,
      bucket: params.bucket,
      region: params.region,
      credentials: params.credentials,
      key: input.key,
      query: input.query,
      headers,
      payloadSha256: computedSha,
      forcePathStyle: params.forcePathStyle,
    })

    const timeoutMs = input.timeoutMs ?? params.requestTimeoutMs
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const fetchBody = toFetchBody(bodyBytes)
      return await params.fetchImpl(signed.url, {
        method: signed.method,
        headers: signed.headers,
        body: fetchBody,
        signal: controller.signal,
      })
    } catch (err) {
      const safeTarget = redactUrlForError(signed.url)
      const reason = sanitizeErrorText(err instanceof Error ? err.message : String(err))
      throw new Error(`S3 request ${signed.method} ${safeTarget} failed: ${reason}`)
    } finally {
      clearTimeout(timer)
    }
  }

  const formatHttpFailure = async (
    operation: string,
    res: Response,
    key?: string,
  ): Promise<Error> => {
    const rawText = await readBoundedResponseText(res, MAX_S3_ERROR_BODY_CHARS)
    const parsed = parseS3XmlError(rawText)
    const rawDetail = parsed
      ? `${parsed.code ?? 'S3Error'}${parsed.message ? `: ${parsed.message}` : ''}`
      : `HTTP ${res.status}`
    const detail = sanitizeErrorText(rawDetail) || `HTTP ${res.status}`
    const target = key ? `bucket="${params.bucket}" key="${key}"` : `bucket="${params.bucket}"`
    return new Error(`S3 ${operation} failed (${target}, status=${res.status}): ${detail}`)
  }

  return {
    ...params,
    resolveObjectKey,
    resolveListPrefix,
    sendSigned,
    formatHttpFailure,
    sanitizeErrorText,
  }
}
