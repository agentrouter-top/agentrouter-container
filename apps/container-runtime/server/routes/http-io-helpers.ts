// HTTP request parsing, multipart/raw upload reading, gzip JSON serialization, and MIME helpers.
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { HttpError } from '../errors.ts'

export function headerStr(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()]
  return Array.isArray(value) ? value[0] : value
}

export function decodePathParam(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new HttpError(400, 'invalid_path_param', 'Malformed URI component')
  }
}

export function decodeHeaderValue(raw: string): string {
  if (!raw) return ''
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

export function parseTrafficQuery(url: URL): { projectId?: string; days?: number } {
  const projectId = url.searchParams.get('projectId')?.trim() || undefined
  const rawDays = url.searchParams.get('days')?.trim()
  let days: number | undefined
  if (rawDays) {
    const parsed = Number(rawDays)
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 365) {
      throw new HttpError(400, 'invalid_query', 'days must be an integer between 1 and 365')
    }
    days = parsed
  }
  return {
    ...(projectId ? { projectId } : {}),
    ...(days !== undefined ? { days } : {}),
  }
}

export function parseAnnotationQuery(url: URL): Record<string, string> {
  const query: Record<string, string> = {}
  const targetId = url.searchParams.get('targetId')?.trim()
  const status = url.searchParams.get('status')?.trim()
  const batchId = url.searchParams.get('batchId')?.trim()
  if (targetId) query.targetId = targetId
  if (status) query.status = status
  if (batchId) query.batchId = batchId
  return query
}

export function parseCursor(url: URL, req: IncomingMessage): number {
  const candidates = [
    url.searchParams.get('afterSeq'),
    url.searchParams.get('cursor'),
    headerStr(req, 'last-event-id'),
  ]
  let maxVal = 0
  for (const raw of candidates) {
    if (!raw) continue
    const n = Number(raw)
    if (Number.isFinite(n) && n > maxVal) {
      maxVal = Math.floor(n)
    }
  }
  return maxVal
}

export async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Uint8Array> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    total += buf.byteLength
    if (total > maxBytes) {
      throw new HttpError(413, 'payload_too_large', `Request body exceeds maximum size (${maxBytes} bytes)`)
    }
    chunks.push(buf)
  }
  const combined = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks)
  return new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength)
}

export async function readJsonBodyWithBytes(
  req: IncomingMessage,
  maxBytes = 2 * 1024 * 1024,
): Promise<{ body: unknown; bytes: number }> {
  const raw = await readRawBody(req, maxBytes)
  if (raw.byteLength === 0) return { body: {}, bytes: 0 }
  try {
    return {
      body: JSON.parse(Buffer.from(raw).toString('utf8')),
      bytes: raw.byteLength,
    }
  } catch {
    throw new HttpError(400, 'invalid_json', 'Request body must be valid JSON')
  }
}

export async function readJsonBody(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<unknown> {
  const { body } = await readJsonBodyWithBytes(req, maxBytes)
  return body
}

export function parseTagsValue(raw: string | undefined): string[] | undefined {
  if (!raw || !raw.trim()) return undefined
  const trimmed = raw.trim()
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed)) {
        return parsed.map((v) => String(v).trim()).filter(Boolean)
      }
    } catch {
      // fall back to comma split
    }
  }
  return trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

export async function readSpaceUploadPayload(
  req: IncomingMessage,
  maxBytes: number,
): Promise<{
  relativePath: string
  filename: string
  mimeType: string
  description?: string
  tags?: string[]
  expectedSha256?: string
  data: Uint8Array
}> {
  const contentType = headerStr(req, 'content-type') ?? ''
  const isMultipart = contentType.toLowerCase().startsWith('multipart/form-data')

  if (isMultipart) {
    // Allow modest multipart header overhead above maxBytes; actual file bytes checked below
    const rawBody = await readRawBody(req, maxBytes + 256 * 1024)
    let form: FormData
    try {
      form = await new Response(Buffer.from(rawBody), {
        headers: { 'content-type': contentType },
      }).formData()
    } catch {
      throw new HttpError(400, 'invalid_multipart', 'Failed to parse multipart/form-data upload')
    }

    const fileEntry = form.get('file')
    if (!fileEntry || typeof fileEntry === 'string') {
      throw new HttpError(400, 'missing_file', 'Multipart upload requires a "file" field')
    }
    const arrayBuf = await fileEntry.arrayBuffer()
    if (arrayBuf.byteLength > maxBytes) {
      throw new HttpError(
        413,
        'payload_too_large',
        `Uploaded file exceeds maximum size (${maxBytes} bytes)`,
      )
    }
    const data = new Uint8Array(arrayBuf)
    const rawFilenameField = typeof form.get('filename') === 'string' ? String(form.get('filename')).trim() : ''
    const rawPathField = typeof form.get('path') === 'string' ? String(form.get('path')).trim() : ''
    const descField = typeof form.get('description') === 'string' ? String(form.get('description')).trim() : ''
    const tagsField = typeof form.get('tags') === 'string' ? String(form.get('tags')).trim() : ''
    const shaField = typeof form.get('sha256') === 'string' ? String(form.get('sha256')).trim() : ''

    const uploadedName =
      rawFilenameField ||
      (typeof (fileEntry as File).name === 'string' ? (fileEntry as File).name.trim() : '') ||
      (rawPathField ? rawPathField.split('/').pop() ?? '' : '') ||
      'shared-file.bin'
    const relPath = rawPathField || uploadedName
    const mimeType =
      (typeof form.get('mimeType') === 'string' && String(form.get('mimeType')).trim()) ||
      fileEntry.type ||
      'application/octet-stream'

    return {
      relativePath: relPath,
      filename: uploadedName,
      mimeType,
      description: descField || undefined,
      tags: parseTagsValue(tagsField),
      expectedSha256: shaField || headerStr(req, 'x-space-sha256') || headerStr(req, 'x-sandbox-sha256'),
      data,
    }
  }

  // Raw binary upload (mirrors POST /projects/:id/files ergonomics)
  const data = await readRawBody(req, maxBytes)
  const rawPath = decodeHeaderValue(
    headerStr(req, 'x-space-path') ?? headerStr(req, 'x-sandbox-path') ?? '',
  ).trim()
  const rawFilename = decodeHeaderValue(
    headerStr(req, 'x-space-filename') ?? headerStr(req, 'x-sandbox-filename') ?? '',
  ).trim()
  const filename = rawFilename || (rawPath ? rawPath.split('/').pop() ?? '' : '') || 'shared-file.bin'
  const relativePath = rawPath || filename
  const mimeType =
    headerStr(req, 'x-space-mime-type') ??
    headerStr(req, 'x-sandbox-mime-type') ??
    (contentType && !contentType.toLowerCase().startsWith('application/octet-stream')
      ? contentType
      : 'application/octet-stream')
  const description = decodeHeaderValue(headerStr(req, 'x-space-description') ?? '').trim() || undefined
  const tags = parseTagsValue(decodeHeaderValue(headerStr(req, 'x-space-tags') ?? ''))
  const expectedSha256 = headerStr(req, 'x-space-sha256') ?? headerStr(req, 'x-sandbox-sha256')

  return {
    relativePath,
    filename,
    mimeType,
    description,
    tags,
    expectedSha256,
    data,
  }
}

export const JSON_GZIP_THRESHOLD_BYTES = 1024

function acceptsGzipEncoding(req: IncomingMessage | undefined): boolean {
  const raw = req?.headers?.['accept-encoding']
  const header = Array.isArray(raw) ? raw.join(',') : (raw ?? '')
  if (!header) return false
  for (const part of header.split(',')) {
    const segments = part.trim().toLowerCase().split(';')
    const coding = segments[0]?.trim()
    if (coding !== 'gzip') continue
    let q = 1
    for (let i = 1; i < segments.length; i += 1) {
      const m = segments[i]?.trim().match(/^q\s*=\s*([0-9.]+)$/)
      if (m) {
        const parsed = Number(m[1])
        if (Number.isFinite(parsed)) q = parsed
      }
    }
    return q > 0
  }
  return false
}

function hasHeaderCaseInsensitive(
  headers: Record<string, string | string[]> | undefined,
  targetLower: string,
): boolean {
  if (!headers) return false
  return Object.keys(headers).some((k) => k.toLowerCase() === targetLower)
}

function mergeVaryAcceptEncoding(
  headers: Record<string, string | string[]>,
): Record<string, string | string[]> {
  const existingKey = Object.keys(headers).find((k) => k.toLowerCase() === 'vary')
  if (!existingKey) {
    headers.Vary = 'Accept-Encoding'
    return headers
  }
  const existingVal = headers[existingKey]
  const raw = Array.isArray(existingVal) ? existingVal.join(', ') : String(existingVal ?? '')
  const tokens = raw
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)
  if (!tokens.some((t) => t.toLowerCase() === 'accept-encoding' || t === '*')) {
    tokens.push('Accept-Encoding')
    headers[existingKey] = tokens.join(', ')
  }
  return headers
}

function prepareJsonResponseBody(
  res: ServerResponse,
  rawBody: Buffer,
  extraHeaders?: Record<string, string | string[]>,
): { wireBody: Buffer; headers: Record<string, string | string[]> } {
  const headers: Record<string, string | string[]> = {
    'Content-Type': 'application/json; charset=utf-8',
    ...extraHeaders,
  }
  const hasExplicitCacheControl =
    hasHeaderCaseInsensitive(extraHeaders, 'cache-control') ||
    (typeof res.getHeader === 'function' && res.getHeader('Cache-Control') !== undefined)
  if (!hasExplicitCacheControl) {
    headers['Cache-Control'] = 'private, no-store'
  }
  const req = (res as ServerResponse & { req?: IncomingMessage }).req
  const alreadyEncoded = hasHeaderCaseInsensitive(extraHeaders, 'content-encoding')
  const shouldCompress =
    !alreadyEncoded && rawBody.byteLength > JSON_GZIP_THRESHOLD_BYTES && acceptsGzipEncoding(req)

  if (rawBody.byteLength > JSON_GZIP_THRESHOLD_BYTES && !alreadyEncoded) {
    mergeVaryAcceptEncoding(headers)
  }

  if (shouldCompress) {
    const wireBody = gzipSync(rawBody, { level: 6 })
    headers['Content-Encoding'] = 'gzip'
    headers['Content-Length'] = String(wireBody.byteLength)
    return { wireBody, headers }
  }

  headers['Content-Length'] = String(rawBody.byteLength)
  return { wireBody: rawBody, headers }
}

export async function sendJsonAndMeter(
  res: ServerResponse,
  status: number,
  payload: unknown,
  onBeforeSend: (bytesOut: number) => Promise<void>,
  extraHeaders?: Record<string, string | string[]>,
): Promise<number> {
  const rawBody = Buffer.from(JSON.stringify(payload))
  await onBeforeSend(rawBody.byteLength)
  const { wireBody, headers } = prepareJsonResponseBody(res, rawBody, extraHeaders)
  res.writeHead(status, headers)
  res.end(wireBody)
  return wireBody.byteLength
}

export function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Record<string, string | string[]>,
): number {
  const rawBody = Buffer.from(JSON.stringify(payload))
  const { wireBody, headers } = prepareJsonResponseBody(res, rawBody, extraHeaders)
  res.writeHead(status, headers)
  res.end(wireBody)
  return wireBody.byteLength
}

export function staticMimeType(filePath: string): string {
  switch (path.extname(filePath).toLowerCase()) {
    case '.html':
      return 'text/html; charset=utf-8'
    case '.css':
      return 'text/css; charset=utf-8'
    case '.js':
    case '.mjs':
      return 'application/javascript; charset=utf-8'
    case '.wasm':
      return 'application/wasm'
    case '.json':
    case '.map':
      return 'application/json; charset=utf-8'
    case '.txt':
      return 'text/plain; charset=utf-8'
    case '.svg':
      return 'image/svg+xml'
    case '.webp':
      return 'image/webp'
    case '.png':
      return 'image/png'
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.gif':
      return 'image/gif'
    case '.avif':
      return 'image/avif'
    case '.ico':
      return 'image/x-icon'
    case '.woff2':
      return 'font/woff2'
    case '.woff':
      return 'font/woff'
    default:
      return 'application/octet-stream'
  }
}
