// Pure-Node AWS Signature Version 4 (SigV4) signer for S3-compatible object storage.
// Supports Header Auth (server-to-storage calls) AND Query-String Presigned URLs
// (browser direct-to-COS / OSS / R2 / MinIO / AWS S3 uploads), virtual-host & path-style
// endpoints, custom public acceleration endpoints, and strict bucket/key traversal protection.

import { createHash, createHmac } from 'node:crypto'

export const AWS4_ALGORITHM = 'AWS4-HMAC-SHA256'
export const EMPTY_PAYLOAD_SHA256 =
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
export const UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD'
export const MAX_PRESIGN_EXPIRES_SECONDS = 604_800 // 7 days (AWS SigV4 hard limit)
export const MIN_PRESIGN_EXPIRES_SECONDS = 1

const MAX_OBJECT_KEY_UTF8_BYTES = 1024

export interface S3Credentials {
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
}

export interface S3EndpointTarget {
  endpoint: string
  bucket: string
  region: string
  forcePathStyle?: boolean
}

export interface SignS3RequestInput {
  method: string
  endpoint: string
  bucket: string
  region: string
  credentials: S3Credentials
  /** Object key (omit or pass empty string for bucket-level operations like HeadBucket / ListObjectsV2). */
  key?: string
  query?: Record<string, string | undefined>
  headers?: Record<string, string | undefined>
  /** SHA-256 hex digest of payload, or UNSIGNED-PAYLOAD. Defaults to EMPTY_PAYLOAD_SHA256. */
  payloadSha256?: string
  forcePathStyle?: boolean
  service?: string
  now?: Date
}

export interface SignedS3Request {
  url: string
  method: string
  headers: Record<string, string>
  amzDate: string
  dateStamp: string
  canonicalRequest: string
  stringToSign: string
  signedHeaders: string
  signature: string
  authorization: string
}

export interface PresignS3UrlInput {
  method: 'GET' | 'PUT' | 'HEAD' | 'DELETE'
  endpoint: string
  bucket: string
  region: string
  credentials: S3Credentials
  key: string
  expiresInSeconds: number
  query?: Record<string, string | undefined>
  headers?: Record<string, string | undefined>
  /** Defaults to UNSIGNED-PAYLOAD per AWS SigV4 presigned URL specification. */
  payloadSha256?: string
  forcePathStyle?: boolean
  service?: string
  now?: Date
}

export interface PresignedS3Url {
  url: string
  method: 'GET' | 'PUT' | 'HEAD' | 'DELETE'
  /** Headers that the caller MUST send to match X-Amz-SignedHeaders (excluding host). */
  headers: Record<string, string>
  signedHeaders: string
  amzDate: string
  expiresAt: string
  expiresInSeconds: number
  canonicalRequest: string
  stringToSign: string
  signature: string
}

// ---- Strict Sanitization (Zero Traversal / Zero SSRF Injection) ----

export function sanitizeBucketName(rawBucket: string): string {
  const bucket = rawBucket.trim()
  if (!bucket || bucket.length < 3 || bucket.length > 63) {
    throw new Error('Invalid S3 bucket name: must be 3..63 characters')
  }
  if (
    bucket.includes('/') ||
    bucket.includes('\\') ||
    bucket.includes('..') ||
    bucket.includes('\0') ||
    /[\u0000-\u001f\u007f\s?#@:%]/.test(bucket)
  ) {
    throw new Error('Invalid S3 bucket name: contains forbidden path or control characters')
  }
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
    throw new Error(
      'Invalid S3 bucket name: must use lowercase ASCII letters, digits, hyphens, or dots',
    )
  }
  if (bucket.includes('.-') || bucket.includes('-.')) {
    throw new Error('Invalid S3 bucket name: dots and hyphens cannot be adjacent')
  }
  return bucket
}

export function sanitizeObjectKey(rawKey: string): string {
  if (!rawKey || typeof rawKey !== 'string') {
    throw new Error('Invalid S3 object key: key must be a non-empty string')
  }
  if (rawKey.includes('\0') || /[\u0000-\u001f\u007f]/.test(rawKey)) {
    throw new Error('Invalid S3 object key: control characters are not allowed')
  }
  if (rawKey.includes('\\')) {
    throw new Error('Invalid S3 object key: backslashes are not allowed')
  }
  if (rawKey.startsWith('/') || rawKey.endsWith('/') || /^[a-zA-Z]:/.test(rawKey)) {
    throw new Error('Invalid S3 object key: absolute or trailing-slash keys are not allowed')
  }
  if (Buffer.byteLength(rawKey, 'utf8') > MAX_OBJECT_KEY_UTF8_BYTES) {
    throw new Error(`Invalid S3 object key: exceeds ${MAX_OBJECT_KEY_UTF8_BYTES} UTF-8 bytes`)
  }

  const segments = rawKey.split('/')
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new Error('Invalid S3 object key: empty or path traversal segment is not allowed')
    }
    try {
      const decoded = decodeURIComponent(seg)
      if (
        decoded === '.' ||
        decoded === '..' ||
        decoded.includes('/') ||
        decoded.includes('\\') ||
        decoded.includes('\0')
      ) {
        throw new Error(
          'Invalid S3 object key: encoded path traversal or separator segment is not allowed',
        )
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Invalid S3 object key:')) {
        throw err
      }
      // Malformed percent sequence in a literal filename (e.g. "report 100%.pdf") is safe because
      // uriEncode encodes '%' -> '%25' before constructing any request URI.
    }
  }
  return rawKey
}

export function sanitizeKeyPrefix(rawPrefix: string | undefined): string {
  if (!rawPrefix) return ''
  const trimmed = rawPrefix.trim().replace(/^\/+|\/+$/g, '')
  if (!trimmed) return ''
  return sanitizeObjectKey(trimmed)
}

export function joinObjectKey(prefix: string | undefined, key: string): string {
  const safeKey = sanitizeObjectKey(key)
  const safePrefix = sanitizeKeyPrefix(prefix)
  if (!safePrefix) return safeKey
  return sanitizeObjectKey(`${safePrefix}/${safeKey}`)
}

export function sanitizeRegion(rawRegion: string): string {
  const region = rawRegion.trim()
  if (!region || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(region)) {
    throw new Error('Invalid S3 region: expected lowercase alphanumeric/hyphen identifier')
  }
  return region
}

export function parseEndpointUrl(rawEndpoint: string): URL {
  const trimmed = rawEndpoint.trim()
  if (!trimmed) {
    throw new Error('Invalid S3 endpoint: endpoint URL is required')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Invalid S3 endpoint: must be a valid http(s) URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid S3 endpoint protocol "${parsed.protocol}": expected http: or https:`)
  }
  if (parsed.username || parsed.password) {
    throw new Error('Invalid S3 endpoint: embedded credentials in URL are not allowed')
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Invalid S3 endpoint: query strings and fragments are not allowed')
  }
  return parsed
}

/** Strips query strings (including X-Amz-Signature / X-Amz-Credential) before logging or throwing. */
export function redactUrlForError(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return rawUrl.split('?')[0] ?? '[redacted-url]'
  }
}

// ---- RFC 3986 Percent-Encoding & Crypto Primitives ----

/**
 * AWS SigV4 RFC 3986 URI encoding.
 * Unreserved characters: A-Z a-z 0-9 - _ . ~ (and '/' when encodeSlash is false).
 * Encodes UTF-8 bytes with uppercase hex digits (including !, ', (, ), *).
 */
export function uriEncode(input: string, encodeSlash = true): string {
  let out = ''
  const bytes = Buffer.from(input, 'utf8')
  for (const b of bytes) {
    const isUnreserved =
      (b >= 0x41 && b <= 0x5a) || // A-Z
      (b >= 0x61 && b <= 0x7a) || // a-z
      (b >= 0x30 && b <= 0x39) || // 0-9
      b === 0x2d || // -
      b === 0x5f || // _
      b === 0x2e || // .
      b === 0x7e // ~
    if (isUnreserved) {
      out += String.fromCharCode(b)
    } else if (b === 0x2f && !encodeSlash) {
      out += '/'
    } else {
      out += `%${b.toString(16).toUpperCase().padStart(2, '0')}`
    }
  }
  return out
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest()
}

export function deriveSigningKey(
  secretAccessKey: string,
  dateStamp: string,
  region: string,
  service = 's3',
): Buffer {
  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp)
  const kRegion = hmacSha256(kDate, region)
  const kService = hmacSha256(kRegion, service)
  return hmacSha256(kService, 'aws4_request')
}

export function formatAmzTimestamps(now: Date = new Date()): { amzDate: string; dateStamp: string } {
  const iso = now.toISOString() // e.g. 2026-12-25T08:05:09.123Z
  const dateStamp = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`
  const timeStamp = `${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`
  return {
    amzDate: `${dateStamp}T${timeStamp}Z`,
    dateStamp,
  }
}

// ---- Endpoint / URL Resolution ----

function isIpLiteralOrLocalhost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  if (lower === 'localhost' || lower.endsWith('.localhost')) return true
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(lower)) return true
  if (lower.startsWith('[') && lower.endsWith(']')) return true
  return false
}

export interface ResolvedS3TargetUrl {
  origin: string
  hostHeader: string
  canonicalUri: string
}

export function buildS3TargetUrl(input: {
  endpoint: string
  bucket: string
  key?: string
  forcePathStyle?: boolean
}): ResolvedS3TargetUrl {
  const parsed = parseEndpointUrl(input.endpoint)
  const bucket = sanitizeBucketName(input.bucket)
  const hasKey = Boolean(input.key && input.key.length > 0)
  const safeKey = hasKey ? sanitizeObjectKey(input.key!) : ''
  const encodedKey = safeKey ? uriEncode(safeKey, false) : ''

  const rawBasePath = parsed.pathname.replace(/\/+$/, '')
  const encodedBasePath =
    rawBasePath && rawBasePath !== '/'
      ? `/${rawBasePath
          .replace(/^\/+/, '')
          .split('/')
          .filter(Boolean)
          .map((seg) => uriEncode(seg, true))
          .join('/')}`
      : ''

  const effectivePathStyle = Boolean(input.forcePathStyle || isIpLiteralOrLocalhost(parsed.hostname))

  if (effectivePathStyle) {
    const encodedBucket = uriEncode(bucket, true)
    const canonicalUri = encodedKey
      ? `${encodedBasePath}/${encodedBucket}/${encodedKey}`
      : `${encodedBasePath}/${encodedBucket}`
    return {
      origin: `${parsed.protocol}//${parsed.host}`,
      hostHeader: parsed.host,
      canonicalUri,
    }
  }

  // Virtual-host style (Tencent COS, Alibaba OSS S3-compatible endpoint, AWS S3).
  // If endpoint hostname already starts with "<bucket>." (e.g. bucket-scoped COS acceleration
  // domain like "mybucket-125000.cos.accelerate.myqcloud.com"), avoid double-prefixing.
  const alreadyBucketHost = parsed.hostname.toLowerCase().startsWith(`${bucket.toLowerCase()}.`)
  const targetHostname = alreadyBucketHost ? parsed.hostname : `${bucket}.${parsed.hostname}`
  const isDefaultPort =
    !parsed.port ||
    (parsed.protocol === 'https:' && parsed.port === '443') ||
    (parsed.protocol === 'http:' && parsed.port === '80')
  const hostHeader = isDefaultPort ? targetHostname : `${targetHostname}:${parsed.port}`
  const canonicalUri = encodedKey ? `${encodedBasePath}/${encodedKey}` : `${encodedBasePath || ''}/`

  return {
    origin: `${parsed.protocol}//${hostHeader}`,
    hostHeader,
    canonicalUri,
  }
}

// ---- Canonicalization Helpers ----

function asciiCompare(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

export function buildCanonicalQueryString(
  query: Record<string, string | undefined> | undefined,
): string {
  if (!query) return ''
  const pairs: Array<[string, string]> = []
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined) continue
    pairs.push([uriEncode(k, true), uriEncode(v, true)])
  }
  if (pairs.length === 0) return ''
  pairs.sort((a, b) => {
    const keyCmp = asciiCompare(a[0], b[0])
    if (keyCmp !== 0) return keyCmp
    return asciiCompare(a[1], b[1])
  })
  return pairs.map(([k, v]) => `${k}=${v}`).join('&')
}

function normalizeHeaderValue(raw: string): string {
  return raw.trim().replace(/[ \t]+/g, ' ')
}

function buildCanonicalHeaders(headers: Record<string, string>): {
  canonicalHeaders: string
  signedHeaders: string
  normalizedMap: Map<string, string>
} {
  const normalizedMap = new Map<string, string>()
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase().trim()
    if (!lower) continue
    normalizedMap.set(lower, normalizeHeaderValue(v))
  }
  const sortedNames = [...normalizedMap.keys()].sort(asciiCompare)
  const canonicalHeaders = sortedNames.map((name) => `${name}:${normalizedMap.get(name)!}\n`).join('')
  const signedHeaders = sortedNames.join(';')
  return { canonicalHeaders, signedHeaders, normalizedMap }
}

function assertValidCredentials(credentials: S3Credentials): void {
  if (!credentials.accessKeyId?.trim() || !credentials.secretAccessKey?.trim()) {
    throw new Error('Missing S3 credentials (accessKeyId and secretAccessKey are required)')
  }
}

// ---- Header Auth Signing (Server-to-S3 Calls) ----

export function signS3Request(input: SignS3RequestInput): SignedS3Request {
  assertValidCredentials(input.credentials)
  const method = input.method.toUpperCase()
  const region = sanitizeRegion(input.region)
  const service = (input.service ?? 's3').trim() || 's3'
  const { amzDate, dateStamp } = formatAmzTimestamps(input.now)
  const payloadSha256 = input.payloadSha256 ?? EMPTY_PAYLOAD_SHA256

  const target = buildS3TargetUrl({
    endpoint: input.endpoint,
    bucket: input.bucket,
    key: input.key,
    forcePathStyle: input.forcePathStyle,
  })

  const headersToSign: Record<string, string> = {
    host: target.hostHeader,
    'x-amz-content-sha256': payloadSha256,
    'x-amz-date': amzDate,
  }
  if (input.credentials.sessionToken) {
    headersToSign['x-amz-security-token'] = input.credentials.sessionToken
  }
  if (input.headers) {
    for (const [rawKey, rawVal] of Object.entries(input.headers)) {
      if (rawVal === undefined) continue
      const lower = rawKey.toLowerCase().trim()
      if (!lower || lower === 'authorization' || lower === 'host') continue
      headersToSign[lower] = rawVal
    }
  }

  const canonicalQueryString = buildCanonicalQueryString(input.query)
  const { canonicalHeaders, signedHeaders } = buildCanonicalHeaders(headersToSign)

  const canonicalRequest = [
    method,
    target.canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    payloadSha256,
  ].join('\n')

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`
  const stringToSign = [
    AWS4_ALGORITHM,
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n')

  const signingKey = deriveSigningKey(
    input.credentials.secretAccessKey,
    dateStamp,
    region,
    service,
  )
  const signature = createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex')
  const authorization =
    `${AWS4_ALGORITHM} Credential=${input.credentials.accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`

  // Outgoing headers map (omit 'host' because Fetch / Node HTTP sets it from URL automatically)
  const requestHeaders: Record<string, string> = {}
  for (const [k, v] of Object.entries(headersToSign)) {
    if (k === 'host') continue
    requestHeaders[k] = normalizeHeaderValue(v)
  }
  requestHeaders['authorization'] = authorization

  const fullUrl = canonicalQueryString
    ? `${target.origin}${target.canonicalUri}?${canonicalQueryString}`
    : `${target.origin}${target.canonicalUri}`

  return {
    url: fullUrl,
    method,
    headers: requestHeaders,
    amzDate,
    dateStamp,
    canonicalRequest,
    stringToSign,
    signedHeaders,
    signature,
    authorization,
  }
}

// ---- Query-String Presigned URLs (Browser Direct-to-COS / OSS / R2 Uploads & Downloads) ----

export function createPresignedS3Url(input: PresignS3UrlInput): PresignedS3Url {
  assertValidCredentials(input.credentials)
  const method = input.method.toUpperCase() as PresignS3UrlInput['method']
  const region = sanitizeRegion(input.region)
  const service = (input.service ?? 's3').trim() || 's3'
  const expiresInSeconds = Math.floor(input.expiresInSeconds)
  if (
    !Number.isFinite(expiresInSeconds) ||
    expiresInSeconds < MIN_PRESIGN_EXPIRES_SECONDS ||
    expiresInSeconds > MAX_PRESIGN_EXPIRES_SECONDS
  ) {
    throw new Error(
      `Invalid presign expiresInSeconds (${input.expiresInSeconds}): must be between ${MIN_PRESIGN_EXPIRES_SECONDS} and ${MAX_PRESIGN_EXPIRES_SECONDS}`,
    )
  }

  const now = input.now ?? new Date()
  const { amzDate, dateStamp } = formatAmzTimestamps(now)
  const payloadSha256 = input.payloadSha256 ?? UNSIGNED_PAYLOAD

  const target = buildS3TargetUrl({
    endpoint: input.endpoint,
    bucket: input.bucket,
    key: input.key,
    forcePathStyle: input.forcePathStyle,
  })

  const headersToSign: Record<string, string> = {
    host: target.hostHeader,
  }
  const callerHeaders: Record<string, string> = {}
  if (input.headers) {
    for (const [rawKey, rawVal] of Object.entries(input.headers)) {
      if (rawVal === undefined) continue
      const lower = rawKey.toLowerCase().trim()
      if (!lower || lower === 'host' || lower === 'authorization') continue
      const normVal = normalizeHeaderValue(rawVal)
      headersToSign[lower] = normVal
      callerHeaders[rawKey] = normVal
    }
  }

  const { canonicalHeaders, signedHeaders } = buildCanonicalHeaders(headersToSign)
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`

  const queryParams: Record<string, string | undefined> = {
    ...(input.query ?? {}),
    'X-Amz-Algorithm': AWS4_ALGORITHM,
    'X-Amz-Credential': `${input.credentials.accessKeyId}/${credentialScope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expiresInSeconds),
    'X-Amz-SignedHeaders': signedHeaders,
  }
  if (input.credentials.sessionToken) {
    queryParams['X-Amz-Security-Token'] = input.credentials.sessionToken
  }

  const canonicalQueryString = buildCanonicalQueryString(queryParams)

  const canonicalRequest = [
    method,
    target.canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    payloadSha256,
  ].join('\n')

  const stringToSign = [
    AWS4_ALGORITHM,
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n')

  const signingKey = deriveSigningKey(
    input.credentials.secretAccessKey,
    dateStamp,
    region,
    service,
  )
  const signature = createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex')

  const signedUrl = `${target.origin}${target.canonicalUri}?${canonicalQueryString}&X-Amz-Signature=${signature}`
  const expiresAt = new Date(now.getTime() + expiresInSeconds * 1000).toISOString()

  return {
    url: signedUrl,
    method,
    headers: callerHeaders,
    signedHeaders,
    amzDate,
    expiresAt,
    expiresInSeconds,
    canonicalRequest,
    stringToSign,
    signature,
  }
}
