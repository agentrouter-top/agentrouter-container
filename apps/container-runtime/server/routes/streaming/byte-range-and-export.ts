import type { IncomingMessage, ServerResponse } from 'node:http'
import { promisify } from 'node:util'
import { gzip as zlibGzip } from 'node:zlib'
import { isActiveOrScriptableDownload } from '../../domains/artifacts/html-sandbox.ts'
import {
  buildExportDocxFilename,
  extractMarkdownTitle,
  isDocxFile,
  isMarkdownOrTextFile,
  markdownToDocxBuffer,
} from '../../docx-export.ts'
import { HttpError } from '../../errors.ts'

const gzipAsync = promisify(zlibGzip)
const GZIP_MIN_BYTES = 1024
const DOWNLOAD_CACHE_CONTROL = 'private, max-age=300, must-revalidate'
const Q_VALUE_RE = /^(?:\d+(?:\.\d+)?|\.\d+)$/

function readHeader(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()]
  return Array.isArray(value) ? value[0] : value
}

function toWellFormedString(value: string): string {
  const maybeWellFormed = value as string & { toWellFormed?: () => string }
  if (typeof maybeWellFormed.toWellFormed === 'function') {
    return maybeWellFormed.toWellFormed()
  }
  return value.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    '\uFFFD',
  )
}

function encodeRfc5987ValueChars(value: string): string {
  return encodeURIComponent(toWellFormedString(value)).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

function buildContentDisposition(
  dispositionType: 'attachment' | 'inline',
  filename: string,
  fallbackName: string,
): string {
  const raw = String(filename ?? '')
  const asciiFallback = raw.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || fallbackName
  return `${dispositionType}; filename="${asciiFallback}"; filename*=UTF-8''${encodeRfc5987ValueChars(raw)}`
}

export function contentDisposition(filename: string): string {
  return buildContentDisposition('attachment', filename, 'download')
}

export function contentDispositionInline(filename: string): string {
  return buildContentDisposition('inline', filename, 'media')
}

/**
 * RFC 9110 Section 12.5.3 / 12.4.2 Accept-Encoding negotiation for gzip/x-gzip.
 * Honors explicit q=0 rejection (including when combined with wildcard `*`).
 */
export function acceptsGzipEncoding(acceptEncodingHeader: string | undefined): boolean {
  if (!acceptEncodingHeader) return false
  let explicitQ: number | null = null
  let wildcardQ: number | null = null

  for (const rawEntry of acceptEncodingHeader.split(',')) {
    const entry = rawEntry.trim()
    if (!entry) continue
    const parts = entry.split(';')
    const coding = (parts[0] ?? '').trim().toLowerCase()
    if (coding !== 'gzip' && coding !== 'x-gzip' && coding !== '*') continue

    let q = 1
    let malformed = false
    for (let i = 1; i < parts.length; i += 1) {
      const param = (parts[i] ?? '').trim()
      const eqIdx = param.indexOf('=')
      if (eqIdx < 0 || param.slice(0, eqIdx).trim().toLowerCase() !== 'q') continue
      const val = param.slice(eqIdx + 1).trim()
      const parsed = Q_VALUE_RE.test(val) ? Number(val) : Number.NaN
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
        malformed = true
        break
      }
      q = parsed
    }
    if (malformed) continue

    if (coding === '*') wildcardQ = wildcardQ === null ? q : Math.max(wildcardQ, q)
    else explicitQ = explicitQ === null ? q : Math.max(explicitQ, q)
  }

  if (explicitQ !== null) return explicitQ > 0
  return wildcardQ !== null && wildcardQ > 0
}

export async function serveDocxExportResponse(
  res: ServerResponse,
  method: string,
  meta: { filename: string; mimeType: string; sha256: string; version?: string | null },
  bytes: Uint8Array,
  onBeforeSend?: (bytesOut: number) => Promise<void>,
): Promise<number> {
  const docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

  if (isDocxFile(meta.filename, meta.mimeType)) {
    const outBytes = method === 'HEAD' ? 0 : bytes.byteLength
    if (onBeforeSend && outBytes > 0) await onBeforeSend(outBytes)
    res.writeHead(200, {
      'Content-Type': docxMime,
      'Content-Length': String(bytes.byteLength),
      'X-Content-Sha256': meta.sha256,
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': contentDisposition(meta.filename),
    })
    res.end(method === 'HEAD' ? undefined : Buffer.from(bytes))
    return outBytes
  }

  if (isMarkdownOrTextFile(meta.filename, meta.mimeType)) {
    const markdown = Buffer.from(bytes).toString('utf8')
    const title = extractMarkdownTitle(markdown, meta.filename)
    const docxBuf = await markdownToDocxBuffer({
      markdown,
      title,
      version: meta.version ?? undefined,
    })
    const exportName = buildExportDocxFilename(meta.filename)
    const outBytes = method === 'HEAD' ? 0 : docxBuf.byteLength
    if (onBeforeSend && outBytes > 0) await onBeforeSend(outBytes)
    res.writeHead(200, {
      'Content-Type': docxMime,
      'Content-Length': String(docxBuf.byteLength),
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': contentDisposition(exportName),
      'Cache-Control': 'no-store',
    })
    res.end(method === 'HEAD' ? undefined : docxBuf)
    return outBytes
  }

  throw new HttpError(
    400,
    'unsupported_export_source',
    `File "${meta.filename}" cannot be exported to Word (.docx)`,
  )
}

function isCompressibleDownloadMime(rawMime: string): boolean {
  const mime = String(rawMime || '').split(';')[0]?.trim().toLowerCase() || ''
  if (!mime) return false
  if (mime.startsWith('text/')) return true
  return (
    mime === 'application/json' ||
    mime.endsWith('+json') ||
    mime === 'image/svg+xml' ||
    mime === 'application/xml' ||
    mime === 'application/javascript'
  )
}

function matchesIfNoneMatch(headerVal: string | undefined, etag: string): boolean {
  if (!headerVal) return false
  const trimmed = headerVal.trim()
  if (!trimmed) return false
  if (trimmed === '*') return true
  const normTarget = etag.replace(/^W\//i, '').trim()
  for (const part of trimmed.split(',')) {
    const candidate = part.trim().replace(/^W\//i, '').trim()
    if (candidate && candidate === normTarget) return true
  }
  return false
}

function parseByteRange(rangeHeader: string, total: number): { start: number; end: number } | null {
  const match = rangeHeader.match(/^bytes=(\d*)-(\d*)$/i)
  if (!match || (!match[1] && !match[2]) || total === 0) return null
  const startStr = match[1]!
  const endStr = match[2]!
  let start: number
  let end: number
  if (!startStr && endStr) {
    const suffix = Number(endStr)
    if (!Number.isInteger(suffix) || suffix <= 0) return null
    start = Math.max(0, total - suffix)
    end = total - 1
  } else {
    start = Number(startStr)
    end = endStr ? Number(endStr) : total - 1
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= total || end < start) {
    return null
  }
  return { start, end: Math.min(end, total - 1) }
}

export async function serveByteStreamWithRange(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  url: URL,
  meta: { filename: string; mimeType: string; sha256: string },
  bytes: Uint8Array,
  onBeforeSend?: (bytesOut: number) => Promise<void>,
): Promise<number> {
  const total = bytes.byteLength
  const sha256 = String(meta.sha256 || '').trim()
  const etag = sha256 ? `"${sha256}"` : ''
  // Central defense-in-depth: active/scriptable files (.html/.htm/.xhtml/.svg/.xml)
  // MUST NEVER render inline on download endpoints (/files, /external-refs, /personal-space, /shares).
  const isScriptable = isActiveOrScriptableDownload(meta.filename, meta.mimeType)
  const effectiveMimeType = isScriptable ? 'application/octet-stream' : meta.mimeType
  const forceDownload = isScriptable || url.searchParams.get('download') === '1'
  const forceInline = !isScriptable && url.searchParams.get('inline') === '1'
  const useInline =
    !forceDownload && (forceInline || effectiveMimeType.toLowerCase().startsWith('audio/'))
  const disposition = useInline
    ? contentDispositionInline(meta.filename)
    : contentDisposition(meta.filename)
  const sandboxCspHeader: Record<string, string> =
    isScriptable && !res.getHeader('Content-Security-Policy')
      ? { 'Content-Security-Policy': 'sandbox' }
      : {}

  const rangeHeader = readHeader(req, 'range')?.trim()
  if (rangeHeader) {
    const parsedRange = parseByteRange(rangeHeader, total)
    if (!parsedRange) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}`, 'Accept-Ranges': 'bytes' })
      res.end()
      return 0
    }
    const slice = bytes.subarray(parsedRange.start, parsedRange.end + 1)
    const outBytes = method === 'HEAD' ? 0 : slice.byteLength
    if (onBeforeSend && outBytes > 0) await onBeforeSend(outBytes)
    res.writeHead(206, {
      'Content-Type': effectiveMimeType,
      'Content-Length': String(slice.byteLength),
      'Content-Range': `bytes ${parsedRange.start}-${parsedRange.end}/${total}`,
      'Accept-Ranges': 'bytes',
      'X-Content-Sha256': meta.sha256,
      ...(etag ? { ETag: etag } : {}),
      ...sandboxCspHeader,
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': disposition,
    })
    res.end(method === 'HEAD' ? undefined : Buffer.from(slice))
    return outBytes
  }

  const compressible = isCompressibleDownloadMime(effectiveMimeType)
  const presetCacheControl = res.getHeader('Cache-Control')
  const hasPresetNoStore =
    presetCacheControl !== undefined &&
    String(presetCacheControl).toLowerCase().includes('no-store')
  const effectiveCacheControl =
    presetCacheControl !== undefined ? String(presetCacheControl) : DOWNLOAD_CACHE_CONTROL

  if (etag && !hasPresetNoStore && (method === 'GET' || method === 'HEAD')) {
    if (matchesIfNoneMatch(readHeader(req, 'if-none-match'), etag)) {
      res.writeHead(304, {
        ETag: etag,
        'Cache-Control': effectiveCacheControl,
        'X-Content-Sha256': sha256,
        ...(compressible ? { Vary: 'Accept-Encoding' } : {}),
      })
      res.end()
      return 0
    }
  }

  const clientAcceptsGzip = acceptsGzipEncoding(readHeader(req, 'accept-encoding'))
  let payloadBuf: Buffer = Buffer.from(bytes)
  let gzipped = false

  if (compressible && clientAcceptsGzip && total > GZIP_MIN_BYTES) {
    try {
      const compressed = await gzipAsync(payloadBuf, { level: 6 })
      if (compressed.byteLength < payloadBuf.byteLength) {
        payloadBuf = compressed
        gzipped = true
      }
    } catch {
      // Fallback to uncompressed bytes if zlib fails
    }
  }

  const outBytes = method === 'HEAD' ? 0 : payloadBuf.byteLength
  if (onBeforeSend && outBytes > 0) await onBeforeSend(outBytes)
  res.writeHead(200, {
    'Content-Type': effectiveMimeType,
    'Content-Length': String(payloadBuf.byteLength),
    'Accept-Ranges': 'bytes',
    'Cache-Control': effectiveCacheControl,
    ...(etag && !hasPresetNoStore ? { ETag: etag } : {}),
    ...(gzipped ? { 'Content-Encoding': 'gzip' } : {}),
    ...(compressible ? { Vary: 'Accept-Encoding' } : {}),
    ...sandboxCspHeader,
    'X-Content-Sha256': meta.sha256,
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': disposition,
  })
  res.end(method === 'HEAD' ? undefined : payloadBuf)
  return outBytes
}
