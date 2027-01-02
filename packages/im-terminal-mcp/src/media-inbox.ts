// Authenticated Matrix media validation, magic-byte extension detection,
// path-traversal guard, and atomic persistence to IM_MEDIA_DIR.
import { randomBytes } from 'node:crypto'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { redactSecret } from './sanitize.ts'
import type { DownloadedMediaResult, MatrixDownloadedMedia, SanitizedRoomEvent } from './types.ts'

export const MAX_MEDIA_BYTES = 20 * 1024 * 1024

const DOWNLOADABLE_MSGTYPES = new Set(['m.image', 'm.file', 'm.audio', 'm.video'])

const MIME_TO_EXT = new Map<string, string>([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/jpg', '.jpg'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
  ['application/pdf', '.pdf'],
  ['text/plain', '.txt'],
  ['text/markdown', '.md'],
  ['application/json', '.json'],
  ['text/csv', '.csv'],
  ['application/zip', '.zip'],
  ['video/mp4', '.mp4'],
  ['video/webm', '.webm'],
  ['audio/mpeg', '.mp3'],
  ['audio/ogg', '.ogg'],
  ['audio/wav', '.wav'],
  ['audio/mp4', '.m4a'],
  ['audio/webm', '.webm'],
])

const SAFE_EXT_RE = /^\.[a-z0-9]{1,8}$/u

export interface ParsedMxcUri {
  server: string
  mediaId: string
}

/**
 * Strictly validate an `mxc://<server>/<mediaId>` URI and reject path traversal
 * or control/query/fragment characters.
 */
export function parseMxcUri(mxcUrl: string): ParsedMxcUri | null {
  const raw = String(mxcUrl ?? '').trim()
  const match = /^mxc:\/\/([^/\s\\?#]+)\/([^/\s\\?#]+)$/u.exec(raw)
  if (!match) return null
  const server = match[1]
  const mediaId = match[2]
  if (!server || !mediaId) return null
  if (server === '.' || server === '..' || mediaId === '.' || mediaId === '..') return null
  if (server.includes('..') || mediaId.includes('..')) return null
  if (/[\x00-\x1f\x7f]/u.test(server) || /[\x00-\x1f\x7f]/u.test(mediaId)) return null
  return { server, mediaId }
}

/**
 * Inspect leading magic bytes for common media formats.
 */
export function detectMediaFromMagicBytes(buf: Uint8Array | undefined): { ext: string; mimetype: string } | null {
  if (!buf || buf.byteLength < 4) return null
  const b0 = buf[0]
  const b1 = buf[1]
  const b2 = buf[2]
  const b3 = buf[3]

  if (buf.byteLength >= 8 && b0 === 0x89 && b1 === 0x50 && b2 === 0x4e && b3 === 0x47) {
    return { ext: '.png', mimetype: 'image/png' }
  }
  if (b0 === 0xff && b1 === 0xd8 && b2 === 0xff) {
    return { ext: '.jpg', mimetype: 'image/jpeg' }
  }
  const head4 = Buffer.from(buf.subarray(0, 4)).toString('ascii')
  if (head4 === 'GIF8') {
    return { ext: '.gif', mimetype: 'image/gif' }
  }
  if (
    buf.byteLength >= 12 &&
    head4 === 'RIFF' &&
    Buffer.from(buf.subarray(8, 12)).toString('ascii') === 'WEBP'
  ) {
    return { ext: '.webp', mimetype: 'image/webp' }
  }
  if (head4 === '%PDF') {
    return { ext: '.pdf', mimetype: 'application/pdf' }
  }
  if (b0 === 0x50 && b1 === 0x4b && b2 === 0x03 && b3 === 0x04) {
    return { ext: '.zip', mimetype: 'application/zip' }
  }
  return null
}

function normalizeMime(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return ''
  return raw.split(';')[0]?.trim().toLowerCase() ?? ''
}

/**
 * Choose a safe file extension from MIME type, magic bytes, or filename, defaulting to `.bin`.
 */
export function resolveSafeMediaExtension(params: {
  mimetype?: string | null
  filename?: string | null
  bytes?: Uint8Array
}): string {
  const cleanMime = normalizeMime(params.mimetype)
  const fromMime = cleanMime ? MIME_TO_EXT.get(cleanMime) : undefined
  if (fromMime) return fromMime

  const magic = detectMediaFromMagicBytes(params.bytes)
  if (magic) return magic.ext

  const rawExt = path.extname(String(params.filename ?? '').trim()).toLowerCase()
  if (SAFE_EXT_RE.test(rawExt)) return rawExt

  return '.bin'
}

/**
 * Guard against path traversal: verify `targetPath` resolves strictly inside `baseDir`.
 */
export function assertInsideMediaDir(baseDir: string, targetPath: string): void {
  const resolvedBase = path.resolve(baseDir)
  const resolvedTarget = path.resolve(targetPath)
  const rel = path.relative(resolvedBase, resolvedTarget)
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error('Resolved media path escapes IM_MEDIA_DIR.')
  }
}

async function renameWithWindowsRetry(tmpPath: string, targetPath: string): Promise<void> {
  let lastErr: unknown
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await rename(tmpPath, targetPath)
      return
    } catch (err) {
      lastErr = err
      const code = (err as NodeJS.ErrnoException)?.code
      if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 3) {
        await new Promise((r) => setTimeout(r, 15 * (attempt + 1)))
        continue
      }
      throw err
    }
  }
  throw lastErr
}

/**
 * Atomically persist downloaded media bytes into `mediaDir` with MIME/magic-byte
 * extension detection and strict path-traversal enforcement.
 */
export async function saveMediaToInbox(params: {
  mediaDir: string
  eventId: string
  bytes: Buffer
  declaredMimetype?: string | null
  responseContentType?: string | null
  filename?: string | null
  maxBytes?: number
}): Promise<DownloadedMediaResult> {
  const maxBytes = params.maxBytes ?? MAX_MEDIA_BYTES
  if (params.bytes.byteLength > maxBytes) {
    throw new Error(`Matrix media exceeds max size (${maxBytes} bytes).`)
  }

  const declared = normalizeMime(params.declaredMimetype)
  const respMime = normalizeMime(params.responseContentType)
  const magic = detectMediaFromMagicBytes(params.bytes)

  const resolvedMime =
    (declared && declared !== 'application/octet-stream' ? declared : '') ||
    (respMime && respMime !== 'application/octet-stream' ? respMime : '') ||
    magic?.mimetype ||
    'application/octet-stream'

  const ext = resolveSafeMediaExtension({
    mimetype: resolvedMime,
    filename: params.filename,
    bytes: params.bytes,
  })

  const safeId =
    String(params.eventId || '')
      .replace(/[^A-Za-z0-9_-]/gu, '')
      .slice(0, 64) || `media_${Date.now()}`

  const baseDir = path.resolve(params.mediaDir)
  await mkdir(baseDir, { recursive: true })

  const targetPath = path.resolve(baseDir, `${safeId}${ext}`)
  assertInsideMediaDir(baseDir, targetPath)

  const tmpPath = `${targetPath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
  try {
    await writeFile(tmpPath, params.bytes, { mode: 0o600 })
    await renameWithWindowsRetry(tmpPath, targetPath)
  } catch (err) {
    await unlink(tmpPath).catch(() => {})
    throw err
  }

  return {
    mediaPath: targetPath,
    mimetype: resolvedMime,
    size: params.bytes.byteLength,
  }
}

export interface MediaDownloader {
  downloadMedia(
    mxcUrl: string,
    options?: { maxBytes?: number; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<MatrixDownloadedMedia>
}

/**
 * Download media attachments (`m.image`, `m.file`, `m.audio`, `m.video` with `mxc://` url)
 * on sanitized room events into `mediaDir`, attaching `mediaPath` and `mimetype`.
 */
export async function enrichEventsWithMedia(
  events: SanitizedRoomEvent[],
  options: {
    downloader: MediaDownloader
    mediaDir: string
    maxBytes?: number
    signal?: AbortSignal
    redactionSecret?: string | null
  },
): Promise<SanitizedRoomEvent[]> {
  for (const ev of events) {
    if (!ev || ev.type !== 'm.room.message') continue
    const msgtype = typeof ev.content.msgtype === 'string' ? ev.content.msgtype : ''
    const mxcUrl = typeof ev.content.url === 'string' ? ev.content.url.trim() : ''
    if (!DOWNLOADABLE_MSGTYPES.has(msgtype) || !mxcUrl.startsWith('mxc://')) continue

    const info =
      ev.content.info && typeof ev.content.info === 'object' && !Array.isArray(ev.content.info)
        ? (ev.content.info as Record<string, unknown>)
        : null
    const declaredMimetype = typeof info?.mimetype === 'string' ? info.mimetype : null
    const filename = typeof ev.content.body === 'string' ? ev.content.body : null

    try {
      const downloaded = await options.downloader.downloadMedia(mxcUrl, {
        maxBytes: options.maxBytes ?? MAX_MEDIA_BYTES,
        signal: options.signal,
      })
      const saved = await saveMediaToInbox({
        mediaDir: options.mediaDir,
        eventId: ev.eventId,
        bytes: downloaded.bytes,
        declaredMimetype,
        responseContentType: downloaded.contentType,
        filename,
        maxBytes: options.maxBytes ?? MAX_MEDIA_BYTES,
      })
      ev.mediaPath = saved.mediaPath
      ev.mimetype = saved.mimetype
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err)
      ev.mediaDownloadError = redactSecret(raw, options.redactionSecret).slice(0, 200)
    }
  }
  return events
}
