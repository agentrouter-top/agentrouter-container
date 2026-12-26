// Zero-Dependency Pure Node 24 (`node:zlib`) Streaming PKZIP 2.0 Archive Builder.
// Features:
// - UTF-8 Language Encoding Flag (`0x0800`) for mojibake-free CJK filenames on Windows/macOS/Linux
// - Smart STORE (0) vs DEFLATE (8) selection (line-rate for pre-compressed Office/PDF/images)
// - Collision-safe entry naming (`报告.docx` -> `报告 (2).docx`) & strict path-traversal stripping
// - Pre-flight file-count & byte-budget caps returning HTTP 413 BEFORE sending HTTP 200 headers
import type { ServerResponse } from 'node:http'
import path from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'
import { HttpError } from '../../errors.ts'
import { contentDisposition } from '../../routes/streaming.ts'

const ZIP_FLAG_UTF8 = 0x0800
const ZIP_METHOD_STORE = 0
const ZIP_METHOD_DEFLATE = 8
const ZIP_VERSION_NEEDED = 20
const ZIP_VERSION_MADE_BY = (3 << 8) | 20 // UNIX + PKZIP 2.0
const ZIP_MAX_UINT32 = 0xffffffff

const PRECOMPRESSED_EXTS = new Set([
  '.docx',
  '.pptx',
  '.xlsx',
  '.pdf',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.avif',
  '.zip',
  '.gz',
  '.7z',
  '.rar',
  '.mp4',
  '.mp3',
  '.m4a',
  '.webm',
  '.woff',
  '.woff2',
])

export interface ZipPackSourceEntry {
  filename: string
  folder?: string
  declaredBytes: number
  modifiedAt?: Date | string
  readBytes: () => Promise<Uint8Array>
}

export interface ZipPackPolicyLimits {
  maxFiles: number
  maxTotalBytes: number
}

interface CentralDirectoryRecord {
  nameBuf: Buffer
  method: number
  dosTime: number
  dosDate: number
  crc: number
  compressedSize: number
  uncompressedSize: number
  localHeaderOffset: number
}

function clampUtf8Filename(name: string, maxUtf8Bytes: number): string {
  if (Buffer.byteLength(name, 'utf8') <= maxUtf8Bytes) return name
  const ext = path.posix.extname(name)
  const safeExt = Buffer.byteLength(ext, 'utf8') <= 24 ? ext : ''
  const stem = safeExt ? name.slice(0, name.length - safeExt.length) : name
  const budget = Math.max(8, maxUtf8Bytes - Buffer.byteLength(safeExt, 'utf8'))
  let out = ''
  let used = 0
  for (const ch of stem) {
    const b = Buffer.byteLength(ch, 'utf8')
    if (used + b > budget) break
    out += ch
    used += b
  }
  return `${out.trim() || 'artifact'}${safeExt}`
}

/**
 * Strips path separators, traversal segments, control chars, leading dots, and Windows reserved chars.
 * Guarantees a safe single leaf filename suitable for ZIP archives across all OSes.
 */
export function sanitizeZipEntryName(rawFilename: string, maxUtf8Bytes = 180): string {
  const normalized = String(rawFilename || '')
    .normalize('NFC')
    .replace(/\\/g, '/')
  // Extract the last non-empty non-dot segment so `../../evil.txt` becomes `evil.txt`
  const segments = normalized
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== '.' && s !== '..')
  const rawLeaf = segments.length > 0 ? segments[segments.length - 1]! : 'artifact.bin'

  let cleaned = rawLeaf
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .replace(/\.\.+/g, '.')
    .replace(/^[.\s]+/, '')
    .replace(/[\s.]+$/, '')

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    cleaned = 'artifact.bin'
  }
  return clampUtf8Filename(cleaned, maxUtf8Bytes)
}

export function sanitizeZipFolderName(rawFolder: string): string {
  const cleaned = String(rawFolder || '')
    .normalize('NFC')
    .replace(/\\/g, '/')
    .split('/')
    .map((seg) =>
      seg
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .replace(/[<>:"|?*]/g, '_')
        .replace(/\.\.+/g, '')
        .replace(/^[.\s]+|[\s.]+$/g, ''),
    )
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..')
    .map((seg) => clampUtf8Filename(seg, 64))
    .join('/')
  return cleaned
}

/**
 * Deduplicates entry paths case-insensitively (`报告.docx` -> `报告 (2).docx` -> `报告 (3).docx`).
 */
export function assignUniqueZipEntryNames(
  entries: ReadonlyArray<{ filename: string; folder?: string }>,
): string[] {
  const usedLower = new Set<string>()
  const result: string[] = []

  for (const item of entries) {
    const safeLeaf = sanitizeZipEntryName(item.filename)
    const safeFolder = item.folder ? sanitizeZipFolderName(item.folder) : ''
    const ext = path.posix.extname(safeLeaf)
    const stem = ext && safeLeaf.length > ext.length ? safeLeaf.slice(0, -ext.length) : safeLeaf

    let candidateLeaf = safeLeaf
    let fullPath = safeFolder ? `${safeFolder}/${candidateLeaf}` : candidateLeaf
    let counter = 2
    while (usedLower.has(fullPath.toLowerCase())) {
      candidateLeaf = `${stem} (${counter})${ext}`
      fullPath = safeFolder ? `${safeFolder}/${candidateLeaf}` : candidateLeaf
      counter += 1
    }
    usedLower.add(fullPath.toLowerCase())
    result.push(fullPath)
  }

  return result
}

export function shouldStoreUncompressed(filename: string): boolean {
  const ext = path.posix.extname(String(filename || '').trim().toLowerCase())
  return PRECOMPRESSED_EXTS.has(ext)
}

export function resolveEffectivePackMaxBytes(
  policyMaxBytes: number,
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.ARTIFACT_PACK_MAX_BYTES?.trim()
  if (raw) {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed)
    }
  }
  return Math.max(1, Math.floor(policyMaxBytes))
}

export function buildPackDownloadFilename(
  template: string,
  projectTitle: string,
  kindLabel: string,
  now: Date = new Date(),
): string {
  const yyyy = now.getUTCFullYear()
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(now.getUTCDate()).padStart(2, '0')
  const dateStr = `${yyyy}${mm}${dd}`
  const safeTitle = sanitizeZipEntryName(projectTitle || '项目成果', 80).replace(/\.[^.]+$/, '') || '项目成果'
  const safeKind = sanitizeZipEntryName(kindLabel || '正式正件', 40).replace(/\.[^.]+$/, '') || '正式正件'

  let rendered = String(template || '{projectTitle}-{kind}-{date}.zip')
    .replace(/\{projectTitle\}/g, safeTitle)
    .replace(/\{kind\}/g, safeKind)
    .replace(/\{date\}/g, dateStr)

  rendered = sanitizeZipEntryName(rendered, 140)
  if (!rendered.toLowerCase().endsWith('.zip')) {
    rendered = `${rendered}.zip`
  }
  return rendered
}

function encodeDosDateTime(input?: Date | string): { dosTime: number; dosDate: number } {
  const d = input instanceof Date ? input : input ? new Date(input) : new Date()
  const valid = Number.isNaN(d.getTime()) ? new Date() : d
  const year = Math.max(1980, Math.min(2107, valid.getUTCFullYear()))
  const month = valid.getUTCMonth() + 1
  const day = valid.getUTCDate()
  const hours = valid.getUTCHours()
  const minutes = valid.getUTCMinutes()
  const seconds = Math.floor(valid.getUTCSeconds() / 2)

  const dosTime = (hours << 11) | (minutes << 5) | seconds
  const dosDate = ((year - 1980) << 9) | (month << 5) | day
  return { dosTime, dosDate }
}

function buildLocalFileHeader(rec: CentralDirectoryRecord): Buffer {
  const buf = Buffer.allocUnsafe(30 + rec.nameBuf.byteLength)
  buf.writeUInt32LE(0x04034b50, 0) // Local file header signature
  buf.writeUInt16LE(ZIP_VERSION_NEEDED, 4)
  buf.writeUInt16LE(ZIP_FLAG_UTF8, 6)
  buf.writeUInt16LE(rec.method, 8)
  buf.writeUInt16LE(rec.dosTime, 10)
  buf.writeUInt16LE(rec.dosDate, 12)
  buf.writeUInt32LE(rec.crc >>> 0, 14)
  buf.writeUInt32LE(rec.compressedSize >>> 0, 18)
  buf.writeUInt32LE(rec.uncompressedSize >>> 0, 22)
  buf.writeUInt16LE(rec.nameBuf.byteLength, 26)
  buf.writeUInt16LE(0, 28) // extra field length
  rec.nameBuf.copy(buf, 30)
  return buf
}

function buildCentralDirectoryHeader(rec: CentralDirectoryRecord): Buffer {
  const buf = Buffer.allocUnsafe(46 + rec.nameBuf.byteLength)
  buf.writeUInt32LE(0x02014b50, 0) // Central file header signature
  buf.writeUInt16LE(ZIP_VERSION_MADE_BY, 4)
  buf.writeUInt16LE(ZIP_VERSION_NEEDED, 6)
  buf.writeUInt16LE(ZIP_FLAG_UTF8, 8)
  buf.writeUInt16LE(rec.method, 10)
  buf.writeUInt16LE(rec.dosTime, 12)
  buf.writeUInt16LE(rec.dosDate, 14)
  buf.writeUInt32LE(rec.crc >>> 0, 16)
  buf.writeUInt32LE(rec.compressedSize >>> 0, 20)
  buf.writeUInt32LE(rec.uncompressedSize >>> 0, 24)
  buf.writeUInt16LE(rec.nameBuf.byteLength, 28)
  buf.writeUInt16LE(0, 30) // extra length
  buf.writeUInt16LE(0, 32) // comment length
  buf.writeUInt16LE(0, 34) // disk number start
  buf.writeUInt16LE(0, 36) // internal file attrs
  buf.writeUInt32LE((0o100644 << 16) >>> 0, 38) // external file attrs (regular 0644)
  buf.writeUInt32LE(rec.localHeaderOffset >>> 0, 42)
  rec.nameBuf.copy(buf, 46)
  return buf
}

function buildEndOfCentralDirectory(
  entryCount: number,
  centralDirSize: number,
  centralDirOffset: number,
): Buffer {
  const buf = Buffer.allocUnsafe(22)
  buf.writeUInt32LE(0x06054b50, 0)
  buf.writeUInt16LE(0, 4) // disk number
  buf.writeUInt16LE(0, 6) // central dir start disk
  buf.writeUInt16LE(entryCount, 8)
  buf.writeUInt16LE(entryCount, 10)
  buf.writeUInt32LE(centralDirSize >>> 0, 12)
  buf.writeUInt32LE(centralDirOffset >>> 0, 16)
  buf.writeUInt16LE(0, 20) // comment length
  return buf
}

export function assertZipPackLimits(
  entries: ReadonlyArray<Pick<ZipPackSourceEntry, 'declaredBytes'>>,
  limits: ZipPackPolicyLimits,
): { fileCount: number; totalDeclaredBytes: number } {
  if (entries.length === 0) {
    throw new HttpError(404, 'empty_artifact_pack', '当前暂无可打包的制品文件')
  }
  if (entries.length > limits.maxFiles) {
    throw new HttpError(
      413,
      'pack_size_limit_exceeded',
      `待打包制品数量（${entries.length}）超过上限（${limits.maxFiles} 份）`,
      { fileCount: entries.length, maxFiles: limits.maxFiles },
    )
  }
  let totalDeclaredBytes = 0
  for (const entry of entries) {
    totalDeclaredBytes += Math.max(0, Math.floor(entry.declaredBytes))
    if (totalDeclaredBytes > limits.maxTotalBytes) {
      throw new HttpError(
        413,
        'pack_size_limit_exceeded',
        `待打包制品总大小超过上限（${limits.maxTotalBytes} 字节）`,
        { totalBytes: totalDeclaredBytes, maxTotalBytes: limits.maxTotalBytes },
      )
    }
  }
  return { fileCount: entries.length, totalDeclaredBytes }
}

function writeChunkWithBackpressure(res: ServerResponse, chunk: Buffer): Promise<void> {
  if (res.write(chunk)) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const onDrain = () => {
      cleanup()
      resolve()
    }
    const onError = (err: Error) => {
      cleanup()
      reject(err)
    }
    const onClose = () => {
      cleanup()
      resolve()
    }
    const cleanup = () => {
      res.off('drain', onDrain)
      res.off('error', onError)
      res.off('close', onClose)
    }
    res.once('drain', onDrain)
    res.once('error', onError)
    res.once('close', onClose)
  })
}

/**
 * Streams a standard PKZIP 2.0 archive directly to an HTTP response with UTF-8 filenames.
 * Enforces file-count & total-size caps BEFORE writing HTTP 200 headers.
 */
export async function streamZipPackToHttpResponse(input: {
  res: ServerResponse
  method: string
  downloadFilename: string
  entries: ReadonlyArray<ZipPackSourceEntry>
  limits: ZipPackPolicyLimits
  extraHeaders?: Record<string, string>
  onBeforeEnd?: (totalBytesWritten: number) => Promise<void>
}): Promise<{ totalBytesWritten: number; fileCount: number }> {
  const { fileCount } = assertZipPackLimits(input.entries, input.limits)
  const entryNames = assignUniqueZipEntryNames(input.entries)

  const headers: Record<string, string> = {
    'Content-Type': 'application/zip',
    'Content-Disposition': contentDisposition(input.downloadFilename),
    'Cache-Control': 'private, no-store',
    Pragma: 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'X-Pack-File-Count': String(fileCount),
    ...(input.extraHeaders ?? {}),
  }

  if (input.method === 'HEAD') {
    input.res.writeHead(200, headers)
    input.res.end()
    return { totalBytesWritten: 0, fileCount }
  }

  input.res.writeHead(200, headers)

  const records: CentralDirectoryRecord[] = []
  let offset = 0
  let actualRawTotal = 0

  for (let i = 0; i < input.entries.length; i += 1) {
    const src = input.entries[i]!
    const entryName = entryNames[i]!
    const rawBytes = await src.readBytes()
    const rawBuf = Buffer.isBuffer(rawBytes)
      ? rawBytes
      : Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength)

    actualRawTotal += rawBuf.byteLength
    if (actualRawTotal > input.limits.maxTotalBytes || offset > ZIP_MAX_UINT32) {
      input.res.destroy(new Error('ZIP pack actual byte limit exceeded mid-stream'))
      throw new HttpError(413, 'pack_size_limit_exceeded', 'Pack size limit exceeded')
    }

    const useStore = shouldStoreUncompressed(entryName) || rawBuf.byteLength < 64
    let method = ZIP_METHOD_STORE
    let payloadBuf = rawBuf
    if (!useStore) {
      const deflated = deflateRawSync(rawBuf, { level: 6 })
      if (deflated.byteLength < rawBuf.byteLength) {
        method = ZIP_METHOD_DEFLATE
        payloadBuf = deflated
      }
    }

    const { dosTime, dosDate } = encodeDosDateTime(src.modifiedAt)
    const nameBuf = Buffer.from(entryName, 'utf8')
    const rec: CentralDirectoryRecord = {
      nameBuf,
      method,
      dosTime,
      dosDate,
      crc: crc32(rawBuf) >>> 0,
      compressedSize: payloadBuf.byteLength,
      uncompressedSize: rawBuf.byteLength,
      localHeaderOffset: offset,
    }

    const localHdr = buildLocalFileHeader(rec)
    await writeChunkWithBackpressure(input.res, localHdr)
    offset += localHdr.byteLength

    if (payloadBuf.byteLength > 0) {
      await writeChunkWithBackpressure(input.res, payloadBuf)
      offset += payloadBuf.byteLength
    }
    records.push(rec)
  }

  const centralDirOffset = offset
  let centralDirSize = 0
  for (const rec of records) {
    const cdHdr = buildCentralDirectoryHeader(rec)
    await writeChunkWithBackpressure(input.res, cdHdr)
    centralDirSize += cdHdr.byteLength
    offset += cdHdr.byteLength
  }

  const eocd = buildEndOfCentralDirectory(records.length, centralDirSize, centralDirOffset)
  await writeChunkWithBackpressure(input.res, eocd)
  offset += eocd.byteLength

  if (input.onBeforeEnd && offset > 0) {
    await input.onBeforeEnd(offset)
  }

  await new Promise<void>((resolve) => {
    input.res.end(() => resolve())
  })

  return { totalBytesWritten: offset, fileCount }
}
