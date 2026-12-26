// Universal Office Document -> PDF preview conversion service backed by Gotenberg LibreOffice
// with atomic sha256 disk caching and concurrent in-flight request deduplication.
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { HttpError } from '../../errors.ts'
import {
  GOTENBERG_CONVERTIBLE_EXTENSIONS,
  isGotenbergConvertibleFile,
} from '../personal-space/preview-classifier.ts'

const SHA256_HEX_RE = /^[a-f0-9]{64}$/
const DEFAULT_TIMEOUT_MS = 45_000
const DEFAULT_MAX_BYTES = 40 * 1024 * 1024

const MIME_TO_SAFE_EXT: Record<string, string> = {
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/rtf': '.rtf',
  'text/rtf': '.rtf',
  'application/vnd.oasis.opendocument.text': '.odt',
  'application/kswps': '.wps',
  'application/vnd.ms-works': '.wps',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/vnd.oasis.opendocument.presentation': '.odp',
  'application/ksdps': '.dps',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.oasis.opendocument.spreadsheet': '.ods',
  'application/kset': '.et',
}

export interface OfficePreviewConvertOptions {
  fileBytes: Uint8Array
  filename: string
  mimeType?: string | null
  sha256: string
  cacheDir: string
  gotenbergUrl: string | null
  timeoutMs?: number
  maxBytes?: number
  fetchImpl?: typeof fetch
}

export interface OfficePreviewConvertResult {
  pdfBytes: Uint8Array
  cacheStatus: 'HIT' | 'MISS'
  pdfFilename: string
}

const inFlightConversions = new Map<string, Promise<Uint8Array>>()

export function sanitizePreviewSha256(rawSha256: string): string {
  const clean = String(rawSha256 || '').trim().toLowerCase()
  if (!SHA256_HEX_RE.test(clean)) {
    throw new HttpError(400, 'invalid_sha256', 'Invalid SHA-256 digest for preview cache lookup')
  }
  return clean
}

export function hasPdfMagicHeader(bytes: Uint8Array | null | undefined): boolean {
  if (!bytes || bytes.byteLength < 5) return false
  return (
    bytes[0] === 0x25 && // %
    bytes[1] === 0x50 && // P
    bytes[2] === 0x44 && // D
    bytes[3] === 0x46 && // F
    bytes[4] === 0x2d // -
  )
}

export function buildPreviewPdfFilename(filename: string): string {
  const base = path.posix.basename(String(filename || 'document').replace(/\\/g, '/')).trim()
  if (!base) return 'preview.pdf'
  if (/\.pdf$/i.test(base)) return base
  const dot = base.lastIndexOf('.')
  const stem = dot > 0 ? base.slice(0, dot) : base
  return `${stem || 'preview'}.pdf`
}

function resolveSafeConvertExtension(filename: string, mimeType?: string | null): string {
  const cleanName = String(filename || '').trim().toLowerCase()
  const ext = cleanName ? path.posix.extname(cleanName) : ''
  if (ext && GOTENBERG_CONVERTIBLE_EXTENSIONS.has(ext)) {
    return ext
  }
  const baseMime =
    String(mimeType || '')
      .split(';')[0]
      ?.trim()
      .toLowerCase() ?? ''
  if (baseMime && MIME_TO_SAFE_EXT[baseMime]) {
    return MIME_TO_SAFE_EXT[baseMime]!
  }
  return ''
}

async function readCachedPdf(cacheFilePath: string): Promise<Uint8Array | null> {
  try {
    const buf = await readFile(cacheFilePath)
    const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    if (hasPdfMagicHeader(bytes)) {
      return bytes
    }
    return null
  } catch {
    return null
  }
}

async function writeCachedPdfAtomic(cacheRoot: string, cacheFilePath: string, pdfBytes: Uint8Array): Promise<void> {
  await mkdir(cacheRoot, { recursive: true })
  const tmpPath = `${cacheFilePath}.${randomUUID().slice(0, 12)}.tmp`
  try {
    await writeFile(tmpPath, pdfBytes)
    await rename(tmpPath, cacheFilePath)
  } catch (err) {
    try {
      await rm(tmpPath, { force: true })
    } catch {
      // ignore temp cleanup failure
    }
    // If another concurrent worker won the atomic rename race on Windows, verify the target exists
    const existing = await readCachedPdf(cacheFilePath)
    if (!existing) {
      throw err
    }
  }
}

export async function convertOfficeFileToPdf(
  options: OfficePreviewConvertOptions,
): Promise<OfficePreviewConvertResult> {
  const {
    fileBytes,
    filename,
    mimeType = null,
    sha256,
    cacheDir,
    gotenbergUrl,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = DEFAULT_MAX_BYTES,
    fetchImpl = globalThis.fetch,
  } = options

  const pdfFilename = buildPreviewPdfFilename(filename)
  const cleanExt = path.posix.extname(String(filename || '').trim().toLowerCase())

  // Pass through already-PDF files directly if valid
  if (cleanExt === '.pdf' || String(mimeType || '').toLowerCase().startsWith('application/pdf')) {
    if (!hasPdfMagicHeader(fileBytes)) {
      throw new HttpError(400, 'invalid_pdf', '文件内容不是有效的 PDF 文档')
    }
    return { pdfBytes: fileBytes, cacheStatus: 'HIT', pdfFilename }
  }

  if (!isGotenbergConvertibleFile(filename, mimeType)) {
    throw new HttpError(
      400,
      'unsupported_preview_format',
      `文件格式不支持在线 PDF 转换预览: ${filename}`,
    )
  }

  if (fileBytes.byteLength > maxBytes) {
    throw new HttpError(
      413,
      'preview_file_too_large',
      `文件体积超过在线转换预览上限 (${Math.round(maxBytes / (1024 * 1024))} MB)，请下载原件查看`,
    )
  }

  const cleanSha = sanitizePreviewSha256(sha256)
  const cacheRoot = path.resolve(cacheDir, '.preview-cache')
  const cacheFilePath = path.join(cacheRoot, `${cleanSha}.pdf`)

  const cached = await readCachedPdf(cacheFilePath)
  if (cached) {
    return { pdfBytes: cached, cacheStatus: 'HIT', pdfFilename }
  }

  const cleanGotenbergUrl = gotenbergUrl?.trim().replace(/\/+$/, '') || ''
  if (!cleanGotenbergUrl) {
    throw new HttpError(
      503,
      'preview_converter_unavailable',
      '文档在线转换服务暂未启用，请下载原件查看',
    )
  }

  const safeExt = resolveSafeConvertExtension(filename, mimeType)
  if (!safeExt) {
    throw new HttpError(
      400,
      'unsupported_preview_format',
      `无法识别可转换的文件扩展名: ${filename}`,
    )
  }

  const inflightKey = `${cacheRoot}:${cleanSha}`
  const existingFlight = inFlightConversions.get(inflightKey)
  if (existingFlight) {
    const pdfBytes = await existingFlight
    return { pdfBytes, cacheStatus: 'HIT', pdfFilename }
  }

  const conversionPromise = (async (): Promise<Uint8Array> => {
    const form = new FormData()
    const safeUploadName = `document${safeExt}`
    const blobBytes = new Uint8Array(fileBytes.byteLength)
    blobBytes.set(fileBytes)
    form.append(
      'files',
      new Blob([blobBytes], { type: mimeType || 'application/octet-stream' }),
      safeUploadName,
    )

    const endpoint = `${cleanGotenbergUrl}/forms/libreoffice/convert`
    let response: Response
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (err) {
      const errName = err instanceof Error ? err.name : ''
      if (errName === 'TimeoutError' || errName === 'AbortError') {
        throw new HttpError(
          504,
          'preview_conversion_timeout',
          '文档在线转换超时，请稍后重试或下载原件查看',
        )
      }
      throw new HttpError(
        502,
        'preview_conversion_failed',
        `文档在线转换服务连接失败: ${err instanceof Error ? err.message : String(err)}`,
      )
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new HttpError(
        502,
        'preview_conversion_failed',
        `文档在线转换失败 (HTTP ${response.status})${detail ? `: ${detail.slice(0, 200)}` : ''}`,
      )
    }

    const arrayBuf = await response.arrayBuffer()
    const pdfBytes = new Uint8Array(arrayBuf)
    if (!hasPdfMagicHeader(pdfBytes)) {
      throw new HttpError(
        502,
        'invalid_preview_pdf',
        '文档转换服务返回了无效的 PDF 数据，请下载原件查看',
      )
    }

    try {
      await writeCachedPdfAtomic(cacheRoot, cacheFilePath, pdfBytes)
    } catch {
      // Cache write failure should not prevent returning the already-converted PDF
    }
    return pdfBytes
  })()

  inFlightConversions.set(inflightKey, conversionPromise)
  try {
    const pdfBytes = await conversionPromise
    return { pdfBytes, cacheStatus: 'MISS', pdfFilename }
  } finally {
    inFlightConversions.delete(inflightKey)
  }
}
