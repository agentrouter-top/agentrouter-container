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
export const DEFAULT_OFFICE_PREVIEW_TIMEOUT_MS = 60_000
export const DEFAULT_PRESENTATION_PREVIEW_TIMEOUT_MS = 120_000
const CONFIG_DEFAULT_PREVIEW_TIMEOUT_MS = 45_000
const LARGE_OFFICE_PREVIEW_BYTES_THRESHOLD = 1_500_000
const PRESENTATION_PREVIEW_EXTS = new Set(['.ppt', '.pptx', '.pptm', '.odp', '.dps'])
const DEFAULT_RETRY_DELAY_MS = 350
const DEFAULT_MAX_BYTES = 40 * 1024 * 1024
export const DEFAULT_MAX_CONVERTED_PDF_BYTES = 50 * 1024 * 1024

export function resolveEffectivePreviewTimeoutMs({
  safeExt,
  fileBytesLength,
  requestedTimeoutMs,
}: {
  safeExt: string
  fileBytesLength: number
  requestedTimeoutMs?: number
}): number {
  const base =
    typeof requestedTimeoutMs === 'number' && Number.isFinite(requestedTimeoutMs)
      ? Math.max(1_000, Math.floor(requestedTimeoutMs))
      : DEFAULT_OFFICE_PREVIEW_TIMEOUT_MS
  const isDefaultBudget =
    requestedTimeoutMs === undefined ||
    base === CONFIG_DEFAULT_PREVIEW_TIMEOUT_MS ||
    base === DEFAULT_OFFICE_PREVIEW_TIMEOUT_MS
  const isHeavyDeck =
    PRESENTATION_PREVIEW_EXTS.has(safeExt.toLowerCase()) ||
    fileBytesLength >= LARGE_OFFICE_PREVIEW_BYTES_THRESHOLD
  if (isDefaultBudget && isHeavyDeck) {
    return Math.max(base, DEFAULT_PRESENTATION_PREVIEW_TIMEOUT_MS)
  }
  return base
}

const MIME_TO_SAFE_EXT: Record<string, string> = {
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-word.document.macroenabled.12': '.docm',
  'application/rtf': '.rtf',
  'text/rtf': '.rtf',
  'application/vnd.oasis.opendocument.text': '.odt',
  'application/kswps': '.wps',
  'application/vnd.ms-works': '.wps',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/vnd.ms-powerpoint.presentation.macroenabled.12': '.pptm',
  'application/vnd.oasis.opendocument.presentation': '.odp',
  'application/ksdps': '.dps',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-excel.sheet.macroenabled.12': '.xlsm',
  'application/vnd.oasis.opendocument.spreadsheet': '.ods',
  'application/kset': '.et',
}

export interface OfficePreviewLogger {
  warn?: (event: string, meta: Record<string, unknown>) => void
}

export interface OfficePreviewConvertOptions {
  fileBytes: Uint8Array
  filename: string
  mimeType?: string | null
  sha256: string
  cacheDir: string
  gotenbergUrl: string | null
  timeoutMs?: number
  retryDelayMs?: number
  maxBytes?: number
  maxPdfBytes?: number
  fetchImpl?: typeof fetch
  logger?: OfficePreviewLogger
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

function defaultLogPreviewWarn(event: string, meta: Record<string, unknown>): void {
  try {
    console.warn(`[office-preview] ${event} ${JSON.stringify(meta)}`)
  } catch {
    // ignore logging failure
  }
}

function buildConvertFormData(
  fileBytes: Uint8Array,
  safeExt: string,
  mimeType: string | null,
): FormData {
  const form = new FormData()
  const safeUploadName = `document${safeExt}`
  const blobBytes = new Uint8Array(fileBytes.byteLength)
  blobBytes.set(fileBytes)
  form.append(
    'files',
    new Blob([blobBytes], { type: mimeType || 'application/octet-stream' }),
    safeUploadName,
  )
  return form
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function readBoundedPdfResponseBytes(
  response: Response,
  maxPdfBytes: number,
): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > maxPdfBytes) {
    await response.body?.cancel().catch(() => {})
    throw new HttpError(
      413,
      'preview_pdf_too_large',
      `Converted PDF exceeds maximum allowed size (${maxPdfBytes} bytes)`,
    )
  }
  if (!response.body) {
    const arrayBuf = await response.arrayBuffer()
    if (arrayBuf.byteLength > maxPdfBytes) {
      throw new HttpError(
        413,
        'preview_pdf_too_large',
        `Converted PDF exceeds maximum allowed size (${maxPdfBytes} bytes)`,
      )
    }
    return new Uint8Array(arrayBuf)
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxPdfBytes) {
        await reader.cancel().catch(() => {})
        throw new HttpError(
          413,
          'preview_pdf_too_large',
          `Converted PDF exceeds maximum allowed size (${maxPdfBytes} bytes)`,
        )
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  if (chunks.length === 1) return chunks[0]!
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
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
    timeoutMs = DEFAULT_OFFICE_PREVIEW_TIMEOUT_MS,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
    maxBytes = DEFAULT_MAX_BYTES,
    maxPdfBytes = DEFAULT_MAX_CONVERTED_PDF_BYTES,
    fetchImpl = globalThis.fetch,
    logger,
  } = options
  const logWarn = logger?.warn ?? defaultLogPreviewWarn

  const pdfFilename = buildPreviewPdfFilename(filename)
  const cleanExt = path.posix.extname(String(filename || '').trim().toLowerCase())

  // Pass through already-PDF files ONLY when the file extension itself is `.pdf`
  // (never trust caller-spoofed `mimeType: application/pdf` on Office extensions!).
  if (cleanExt === '.pdf') {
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
    const endpoint = `${cleanGotenbergUrl}/forms/libreoffice/convert`
    const traceId = `ar-prev-${randomUUID().slice(0, 12)}`
    const startedAt = Date.now()
    const totalTimeoutMs = resolveEffectivePreviewTimeoutMs({
      safeExt,
      fileBytesLength: fileBytes.byteLength,
      requestedTimeoutMs: options.timeoutMs,
    })
    const deadline = startedAt + totalTimeoutMs
    const maxAttempts = 2
    const logBase = {
      traceId,
      filename,
      ext: safeExt,
      bytes: fileBytes.byteLength,
      sha256: cleanSha.slice(0, 12),
      timeoutMs: totalTimeoutMs,
    }

    let response: Response | null = null
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const remainingMs = deadline - Date.now()
      if (remainingMs <= 0) {
        logWarn('conversion_timeout', {
          ...logBase,
          attempt,
          status: 504,
          elapsedMs: Date.now() - startedAt,
          reason: 'deadline_exhausted',
        })
        throw new HttpError(
          504,
          'preview_conversion_timeout',
          '文档在线转换超时，请稍后重试或下载原件查看',
        )
      }

      const attemptStartedAt = Date.now()
      const form = buildConvertFormData(fileBytes, safeExt, mimeType)
      try {
        response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'Gotenberg-Trace': traceId },
          body: form,
          signal: AbortSignal.timeout(remainingMs),
        })
      } catch (err) {
        const errName = err instanceof Error ? err.name : ''
        const errMsg = err instanceof Error ? err.message : String(err)
        const elapsedMs = Date.now() - startedAt
        if (errName === 'TimeoutError' || errName === 'AbortError') {
          logWarn('conversion_timeout', {
            ...logBase,
            attempt,
            status: 504,
            elapsedMs,
            attemptMs: Date.now() - attemptStartedAt,
            reason: errName,
          })
          throw new HttpError(
            504,
            'preview_conversion_timeout',
            '文档在线转换超时，请稍后重试或下载原件查看',
          )
        }
        const canRetryNetwork =
          attempt < maxAttempts && deadline - Date.now() > Math.max(5_000, retryDelayMs + 1_000)
        if (canRetryNetwork) {
          logWarn('conversion_network_retry', {
            ...logBase,
            attempt,
            status: 502,
            elapsedMs,
            attemptMs: Date.now() - attemptStartedAt,
            error: errMsg.slice(0, 240),
          })
          await sleepMs(Math.min(retryDelayMs, Math.max(0, deadline - Date.now() - 1_000)))
          continue
        }
        logWarn('conversion_network_error', {
          ...logBase,
          attempt,
          status: 502,
          elapsedMs,
          attemptMs: Date.now() - attemptStartedAt,
          error: errMsg.slice(0, 240),
        })
        throw new HttpError(
          502,
          'preview_conversion_failed',
          `文档在线转换服务连接失败: ${errMsg}`,
        )
      }

      if (response.ok) {
        break
      }

      const detail = await response.text().catch(() => '')
      const elapsedMs = Date.now() - startedAt
      const attemptMs = Date.now() - attemptStartedAt
      const status = response.status
      const canRetryTransient =
        attempt < maxAttempts &&
        (status === 502 || status === 503) &&
        deadline - Date.now() > Math.max(500, retryDelayMs + 250)

      if (canRetryTransient) {
        logWarn('conversion_transient_retry', {
          ...logBase,
          attempt,
          status,
          elapsedMs,
          attemptMs,
          detail: detail.slice(0, 240),
        })
        await sleepMs(Math.min(retryDelayMs, Math.max(0, deadline - Date.now() - 250)))
        continue
      }

      logWarn('conversion_http_error', {
        ...logBase,
        attempt,
        status,
        elapsedMs,
        attemptMs,
        detail: detail.slice(0, 240),
      })

      if (status === 504) {
        throw new HttpError(
          504,
          'preview_conversion_timeout',
          '文档在线转换超时，请稍后重试或下载原件查看',
        )
      }
      throw new HttpError(
        502,
        'preview_conversion_failed',
        `文档在线转换失败 (HTTP ${status})${detail ? `: ${detail.slice(0, 200)}` : ''}`,
      )
    }

    if (!response) {
      throw new HttpError(502, 'preview_conversion_failed', '文档在线转换服务未返回响应')
    }

    const pdfBytes = await readBoundedPdfResponseBytes(
      response,
      Math.max(1024, Math.floor(maxPdfBytes)),
    )
    if (!hasPdfMagicHeader(pdfBytes)) {
      logWarn('conversion_invalid_pdf', {
        ...logBase,
        status: response.status,
        elapsedMs: Date.now() - startedAt,
        responseBytes: pdfBytes.byteLength,
      })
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
