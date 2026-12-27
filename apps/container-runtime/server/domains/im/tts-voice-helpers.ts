// MP3 Magic-Byte Verification, Duration Estimation, Safe Owner Audio Loading & Per-Subject Caps
// for Outbound TTS Voice Replies (`tts-voice-helpers.ts`).
// Strictly blocks HTML/SVG, PE/ELF/Mach-O executables, dotfiles, traversal, and oversized >5 MiB audio.
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import path from 'node:path'
import type { Pool } from 'pg'
import { HttpError } from '../../errors.ts'
import type { SandboxStorage } from '../../storage.ts'
import { isDisallowedOutboundAttachmentFile } from '../external-ingest/channel-reply-attachments.ts'
import {
  validateAndResolveUrlHop,
  type SsrfLookupFn,
  type ValidatedHopTarget,
} from '../external-ingest/ssrf-fetch.ts'
import { hasDangerousHtmlOrSvgMagic } from '../external-ingest/wechat-ilink-media.ts'

export const TTS_AUDIO_MAX_BYTES = 5 * 1024 * 1024 // 5 MiB
export const TTS_ERROR_BODY_MAX_BYTES = 8 * 1024 // 8 KiB
export const TTS_MAX_TEXT_CHARS = 600
export const TTS_MAX_DURATION_SEC = 60
export const TTS_RATE_LIMIT_CALLS_PER_HOUR = 15
export const TTS_RATE_LIMIT_SECONDS_PER_DAY = 300
export const TTS_DEFAULT_TIMEOUT_MS = 15_000
export const TTS_DEFAULT_FILENAME = '语音回复.mp3'

const HTTPS_ONLY_PORTS = new Set([443])

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const MAX_LIMITER_SUBJECTS = 2_000

const MPEG1_LAYER3_BITRATES_KBPS = [
  0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0,
] as const
const MPEG2_LAYER3_BITRATES_KBPS = [
  0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0,
] as const

function hasExecutableOrArchiveMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 2) return false
  // Windows PE / MZ
  if (bytes[0] === 0x4d && bytes[1] === 0x5a) return true
  // Unix shebang #!
  if (bytes[0] === 0x23 && bytes[1] === 0x21) return true
  if (bytes.byteLength < 4) return false
  // ELF
  if (bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) return true
  // Mach-O (32/64 big/little endian & fat)
  if (
    (bytes[0] === 0xfe && bytes[1] === 0xed && bytes[2] === 0xfa && (bytes[3] === 0xce || bytes[3] === 0xcf)) ||
    ((bytes[0] === 0xce || bytes[0] === 0xcf) && bytes[1] === 0xfa && bytes[2] === 0xed && bytes[3] === 0xfe) ||
    (bytes[0] === 0xca && bytes[1] === 0xfe && bytes[2] === 0xba && bytes[3] === 0xbe)
  ) {
    return true
  }
  // ZIP / PK
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05)) return true
  // PDF
  if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) return true
  return false
}

function isValidMpegSyncAt(bytes: Uint8Array, offset: number): boolean {
  if (offset + 3 >= bytes.byteLength) return false
  const b0 = bytes[offset]!
  const b1 = bytes[offset + 1]!
  const b2 = bytes[offset + 2]!
  // 11-bit frame sync (0xFF followed by 0xE0..0xFE; reject 0xFF 0xFF padding)
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0 || b1 === 0xff) return false
  const versionBits = (b1 >> 3) & 0x03 // 01 is reserved
  const layerBits = (b1 >> 1) & 0x03 // 00 is reserved
  const bitrateIdx = (b2 >> 4) & 0x0f // 0x0f is invalid
  const sampleRateIdx = (b2 >> 2) & 0x03 // 0x03 is reserved
  if (versionBits === 1 || layerBits === 0 || bitrateIdx === 0x0f || sampleRateIdx === 0x03) {
    return false
  }
  return true
}

function parseId3v2TagSize(bytes: Uint8Array): number | null {
  if (bytes.byteLength < 10) return null
  if (bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return null // "ID3"
  if (bytes[3]! === 0xff || bytes[4]! === 0xff) return null
  const s0 = bytes[6]!
  const s1 = bytes[7]!
  const s2 = bytes[8]!
  const s3 = bytes[9]!
  if ((s0 & 0x80) !== 0 || (s1 & 0x80) !== 0 || (s2 & 0x80) !== 0 || (s3 & 0x80) !== 0) {
    return null
  }
  const bodySize = (s0 << 21) | (s1 << 14) | (s2 << 7) | s3
  return 10 + bodySize
}

/**
 * Verifies MP3 magic bytes (`ID3` tag or valid MPEG frame sync `0xFF 0xE*`/`0xFF 0xF*`),
 * enforcing `<= 5 MiB` cap and blocking HTML/SVG, PE/ELF/Mach-O, ZIP, PDF, and empty payloads.
 */
export function verifyMp3AudioBytes(bytes: Uint8Array): { hasId3: boolean; audioOffset: number } {
  if (bytes.byteLength === 0) {
    throw new HttpError(415, 'invalid_audio_magic', 'Audio payload is empty')
  }
  if (bytes.byteLength > TTS_AUDIO_MAX_BYTES) {
    throw new HttpError(
      413,
      'audio_too_large',
      `Audio payload (${bytes.byteLength} bytes) exceeds 5 MiB limit`,
    )
  }
  if (hasDangerousHtmlOrSvgMagic(bytes) || hasExecutableOrArchiveMagic(bytes)) {
    throw new HttpError(
      415,
      'invalid_audio_magic',
      'Refused dangerous HTML/SVG/executable payload disguised as MP3 audio',
    )
  }

  const id3End = parseId3v2TagSize(bytes)
  if (id3End !== null) {
    if (id3End >= bytes.byteLength) {
      throw new HttpError(
        415,
        'invalid_audio_magic',
        'ID3-tagged payload contains no MPEG audio frames',
      )
    }
    const afterId3 = bytes.subarray(id3End)
    if (hasDangerousHtmlOrSvgMagic(afterId3) || hasExecutableOrArchiveMagic(afterId3)) {
      throw new HttpError(
        415,
        'invalid_audio_magic',
        'Refused dangerous HTML/SVG/executable payload hidden after ID3 header',
      )
    }
    // Allow up to 16 bytes of standard zero-padding between ID3v2 tag and first MPEG frame
    let audioStart = id3End
    while (audioStart < bytes.byteLength && audioStart - id3End < 16 && bytes[audioStart] === 0) {
      audioStart += 1
    }
    if (!isValidMpegSyncAt(bytes, audioStart)) {
      throw new HttpError(
        415,
        'invalid_audio_magic',
        'ID3-tagged audio payload failed MPEG frame-sync verification',
      )
    }
    return { hasId3: true, audioOffset: audioStart }
  }
  if (isValidMpegSyncAt(bytes, 0)) {
    return { hasId3: false, audioOffset: 0 }
  }

  throw new HttpError(
    415,
    'invalid_audio_magic',
    'Audio payload failed MP3 magic-byte verification (expected ID3 header or MPEG audio sync)',
  )
}

/** Estimates MP3 duration in milliseconds from MPEG header bitrate (fallback ~128 kbps). */
export function estimateMp3DurationMs(bytes: Uint8Array, audioOffset = 0): number {
  const payloadBytes = Math.max(0, bytes.byteLength - audioOffset)
  let bitrateBps = 128_000
  if (isValidMpegSyncAt(bytes, audioOffset)) {
    const b1 = bytes[audioOffset + 1]!
    const b2 = bytes[audioOffset + 2]!
    const versionBits = (b1 >> 3) & 0x03
    const bitrateIdx = (b2 >> 4) & 0x0f
    const kbps =
      versionBits === 3
        ? MPEG1_LAYER3_BITRATES_KBPS[bitrateIdx] ?? 0
        : MPEG2_LAYER3_BITRATES_KBPS[bitrateIdx] ?? 0
    if (kbps > 0) bitrateBps = kbps * 1_000
  }
  const ms = Math.round((payloadBytes * 8 * 1000) / bitrateBps)
  return Math.max(1_000, ms)
}

/** Scrubs API keys, Bearer tokens, and upstream URLs from error strings prior to logging/returning. */
export function scrubTtsErrorText(raw: string, secrets: readonly string[] = []): string {
  let out = String(raw ?? '')
  for (const secret of [...new Set(secrets.map((s) => s.trim()).filter((s) => s.length >= 3))]) {
    const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    out = out.replace(new RegExp(escaped, 'gi'), '[REDACTED]')
  }
  return out
    .replace(/\bhttps?:\/\/[^\s"'<>)}\]]+/gi, '[REDACTED_URL]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9._-]{4,}/gi, '[REDACTED]')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 240)
}

// ---- Per-Subject TTS Usage Limiter (`15 calls/hr`, `300s/day`) ------------------------------------------

interface TtsDailyUsageRecord {
  ts: number
  seconds: number
}

export class TtsUsageLimiter {
  private readonly hourlyCalls = new Map<string, number[]>()
  private readonly dailySeconds = new Map<string, TtsDailyUsageRecord[]>()

  private evictIfNeeded<V>(map: Map<string, V>): void {
    while (map.size >= MAX_LIMITER_SUBJECTS) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
  }

  checkBeforeSynthesizeOrThrow(
    subject: string,
    nowMs = Date.now(),
    limits: { maxCallsPerHour?: number; maxSecondsPerDay?: number } = {},
  ): void {
    const maxCalls = limits.maxCallsPerHour ?? TTS_RATE_LIMIT_CALLS_PER_HOUR
    const maxSecs = limits.maxSecondsPerDay ?? TTS_RATE_LIMIT_SECONDS_PER_DAY
    const hourCutoff = nowMs - HOUR_MS
    const dayCutoff = nowMs - DAY_MS

    const calls = (this.hourlyCalls.get(subject) ?? []).filter((ts) => ts > hourCutoff)
    if (calls.length >= maxCalls) {
      const oldest = calls[0] ?? nowMs
      throw new HttpError(
        429,
        'tts_rate_limited',
        `TTS hourly call limit exceeded (${maxCalls} calls/hour)`,
        { retryAfterSeconds: Math.max(1, Math.ceil((oldest + HOUR_MS - nowMs) / 1000)), scope: 'hourly_calls', limit: maxCalls },
      )
    }
    this.hourlyCalls.set(subject, calls)

    const recs = (this.dailySeconds.get(subject) ?? []).filter((r) => r.ts > dayCutoff)
    const usedSecs = recs.reduce((acc, r) => acc + r.seconds, 0)
    if (usedSecs >= maxSecs) {
      const oldest = recs[0]?.ts ?? nowMs
      throw new HttpError(
        429,
        'tts_rate_limited',
        `TTS daily duration limit exceeded (${maxSecs}s/day)`,
        { retryAfterSeconds: Math.max(1, Math.ceil((oldest + DAY_MS - nowMs) / 1000)), scope: 'daily_seconds', limit: maxSecs, usedSeconds: usedSecs },
      )
    }
    this.dailySeconds.set(subject, recs)
  }

  recordSynthesis(subject: string, durationSeconds: number, nowMs = Date.now()): void {
    const hourCutoff = nowMs - HOUR_MS
    const dayCutoff = nowMs - DAY_MS
    this.evictIfNeeded(this.hourlyCalls)
    this.evictIfNeeded(this.dailySeconds)

    const calls = (this.hourlyCalls.get(subject) ?? []).filter((ts) => ts > hourCutoff)
    calls.push(nowMs)
    this.hourlyCalls.delete(subject)
    this.hourlyCalls.set(subject, calls)

    const recs = (this.dailySeconds.get(subject) ?? []).filter((r) => r.ts > dayCutoff)
    recs.push({ ts: nowMs, seconds: Math.max(1, Math.ceil(durationSeconds)) })
    this.dailySeconds.delete(subject)
    this.dailySeconds.set(subject, recs)
  }

  reset(): void {
    this.hourlyCalls.clear()
    this.dailySeconds.clear()
  }
}

const poolTtsLimiters = new WeakMap<Pool, TtsUsageLimiter>()

export function getTtsUsageLimiter(pool: Pool): TtsUsageLimiter {
  let limiter = poolTtsLimiters.get(pool)
  if (!limiter) {
    limiter = new TtsUsageLimiter()
    poolTtsLimiters.set(pool, limiter)
  }
  return limiter
}

// ---- Validated Owner-Scoped `audioFileId` Loader --------------------------------------------------------

export interface LoadedOwnerMp3Audio {
  fileId: string
  inProjectDeliverables: boolean
  filename: string
  bytes: Uint8Array
  durationMs: number
}

function isDisallowedAudioPath(filename: string, relPath: string): boolean {
  const name = String(filename ?? '').trim()
  const p = String(relPath ?? '').trim()
  if (!name || name.startsWith('.') || name.includes('/') || name.includes('\\') || name.includes('..')) {
    return true
  }
  if (/[\u0000-\u001f\u007f]/.test(name) || /[\u0000-\u001f\u007f]/.test(p)) return true
  const segs = p.split(/[/\\]+/).filter(Boolean)
  for (const s of segs) {
    if (s === '.' || s === '..' || s.includes('..') || s.startsWith('.')) return true
  }
  // Explicitly allow `audio/*` while blocking dotfiles / `.ar-*` / `.env` / `.git`
  const ext = path.extname(name).toLowerCase()
  if (ext !== '.mp3') return true
  return isDisallowedOutboundAttachmentFile({ filename: name, path: p, mimeType: 'application/octet-stream' })
}

export async function loadValidatedOwnerMp3File(
  pool: Pool,
  storage: SandboxStorage,
  ownerSubject: string,
  projectId: string,
  audioFileId: string,
): Promise<LoadedOwnerMp3Audio> {
  const sfRes = await pool.query(
    `SELECT id, project_id, subject, area, filename, path, bytes, sha256, storage_rel_path, deleted_at, purged_at
     FROM sandbox_files
     WHERE id = $1 LIMIT 1`,
    [audioFileId],
  )
  const sf = sfRes.rows[0]
  if (sf) {
    if (String(sf.subject) !== ownerSubject) {
      throw new HttpError(403, 'forbidden', 'Audio file belongs to a different tenant subject')
    }
    if (sf.deleted_at || sf.purged_at) {
      throw new HttpError(404, 'audio_file_not_found', `Audio file not found: ${audioFileId}`)
    }
    const filename = String(sf.filename)
    const relPath = String(sf.path)
    if (isDisallowedAudioPath(filename, relPath)) {
      throw new HttpError(403, 'audio_file_disallowed', 'Audio file must be a visible .mp3 file (dotfiles/hidden paths blocked)')
    }
    const dbBytes = Math.max(0, Number(sf.bytes ?? 0))
    const storageRelPath = String(sf.storage_rel_path ?? '')
    const head = storageRelPath ? await storage.headStoredFile(storageRelPath) : null
    if (Math.max(dbBytes, head?.bytes ?? 0) > TTS_AUDIO_MAX_BYTES) {
      throw new HttpError(413, 'audio_too_large', 'Audio file exceeds 5 MiB limit')
    }
    const bytes = await storage.readStoredFile(storageRelPath, String(sf.sha256 ?? ''))
    const verified = verifyMp3AudioBytes(bytes)
    return {
      fileId: String(sf.id),
      inProjectDeliverables: String(sf.project_id) === projectId && String(sf.area) === 'deliverables',
      filename,
      bytes,
      durationMs: estimateMp3DurationMs(bytes, verified.audioOffset),
    }
  }

  const spRes = await pool.query(
    `SELECT id, scope, owner_subject, filename, path, size_bytes, sha256, storage_rel_path
     FROM space_files
     WHERE id = $1 LIMIT 1`,
    [audioFileId],
  )
  const sp = spRes.rows[0]
  if (sp) {
    if (String(sp.scope) !== 'shared_customer' || String(sp.owner_subject ?? '') !== ownerSubject) {
      throw new HttpError(403, 'forbidden', 'Audio file belongs to a different tenant subject')
    }
    const filename = String(sp.filename)
    const relPath = String(sp.path)
    if (isDisallowedAudioPath(filename, relPath)) {
      throw new HttpError(403, 'audio_file_disallowed', 'Audio file must be a visible .mp3 file (dotfiles/hidden paths blocked)')
    }
    const dbBytes = Math.max(0, Number(sp.size_bytes ?? 0))
    const storageRelPath = String(sp.storage_rel_path ?? '')
    const head = storageRelPath ? await storage.headStoredFile(storageRelPath) : null
    if (Math.max(dbBytes, head?.bytes ?? 0) > TTS_AUDIO_MAX_BYTES) {
      throw new HttpError(413, 'audio_too_large', 'Audio file exceeds 5 MiB limit')
    }
    const bytes = await storage.readStoredFile(storageRelPath, String(sp.sha256 ?? ''))
    const verified = verifyMp3AudioBytes(bytes)
    return {
      fileId: String(sp.id),
      inProjectDeliverables: false,
      filename,
      bytes,
      durationMs: estimateMp3DurationMs(bytes, verified.audioOffset),
    }
  }

  throw new HttpError(404, 'audio_file_not_found', `Audio file not found: ${audioFileId}`)
}

// ---- DNS-Pinned HTTPS TTS Transport (Zero DNS-Rebinding TOCTOU + Bounded Streaming Caps) ---------------

export async function resolveValidatedTtsHop(
  rawEndpoint: string,
  options: { allowedOriginsForTest?: ReadonlySet<string>; lookupFn?: SsrfLookupFn } = {},
): Promise<ValidatedHopTarget> {
  const trimmed = String(rawEndpoint ?? '').trim()
  if (!trimmed) {
    throw new HttpError(503, 'tts_not_configured', 'TTS provider endpoint is not configured')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new HttpError(400, 'tts_ssrf_blocked', 'Malformed TTS API URL')
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(400, 'tts_ssrf_blocked', 'Credentials in TTS API URL are forbidden')
  }
  if (options.allowedOriginsForTest?.has(parsed.origin)) {
    const host = parsed.hostname.replace(/^\[|\]$/g, '')
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80
    if (options.lookupFn && !isIP(host)) {
      const raw = await options.lookupFn(host)
      const first = Array.isArray(raw) ? raw[0] : raw
      if (first) {
        return {
          url: parsed,
          hostname: host,
          port,
          pinnedAddress: first.address,
          pinnedFamily: (first.family === 6 ? 6 : 4) as 4 | 6,
        }
      }
    }
    const fam: 4 | 6 = isIP(host) === 6 ? 6 : 4
    return {
      url: parsed,
      hostname: host,
      port,
      pinnedAddress: isIP(host) ? host : '127.0.0.1',
      pinnedFamily: fam,
    }
  }
  if (parsed.protocol !== 'https:') {
    throw new HttpError(400, 'tts_ssrf_blocked', 'TTS API endpoint must use https:')
  }
  if (parsed.port && parsed.port !== '443') {
    throw new HttpError(400, 'tts_ssrf_blocked', 'TTS API endpoint must use port 443')
  }
  try {
    return await validateAndResolveUrlHop(parsed.toString(), {
      allowedPorts: HTTPS_ONLY_PORTS,
      lookupFn: options.lookupFn,
    })
  } catch (err) {
    if (err instanceof HttpError) {
      throw new HttpError(400, 'tts_ssrf_blocked', err.message)
    }
    throw err
  }
}

export async function validateTtsEndpointUrl(
  rawEndpoint: string,
  options: { allowedOriginsForTest?: ReadonlySet<string>; lookupFn?: SsrfLookupFn } = {},
): Promise<URL> {
  const hop = await resolveValidatedTtsHop(rawEndpoint, options)
  return hop.url
}

export async function readBoundedTextPreview(res: Response, maxBytes = TTS_ERROR_BODY_MAX_BYTES): Promise<string> {
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      const remaining = maxBytes - total
      if (value.byteLength >= remaining) {
        chunks.push(value.subarray(0, remaining))
        total += remaining
        await reader.cancel().catch(() => {})
        break
      }
      chunks.push(value)
      total += value.byteLength
    }
  } catch {
    // non-fatal preview read failure
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.byteLength
  }
  return Buffer.from(out).toString('utf8')
}

export function executePinnedTtsPost(
  hop: ValidatedHopTarget,
  opts: {
    bodyJson: string
    apiKey: string
    baseUrlForScrub: string
    timeoutMs: number
    maxAudioBytes?: number
    maxErrorBytes?: number
    signal?: AbortSignal
  },
): Promise<{ statusCode: number; body: Uint8Array }> {
  const maxAudioBytes = opts.maxAudioBytes ?? TTS_AUDIO_MAX_BYTES
  const maxErrorBytes = opts.maxErrorBytes ?? TTS_ERROR_BODY_MAX_BYTES
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new HttpError(502, 'tts_provider_failed', 'TTS synthesis request aborted'))
      return
    }
    let settled = false
    const onAbort = () => {
      req.destroy()
      finishErr(new HttpError(502, 'tts_provider_failed', 'TTS synthesis request aborted'))
    }
    const cleanup = () => {
      clearTimeout(deadlineTimer)
      opts.signal?.removeEventListener('abort', onAbort)
    }
    const finishErr = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }
    const finishOk = (out: { statusCode: number; body: Uint8Array }) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(out)
    }

    const isHttps = hop.url.protocol === 'https:'
    const requestFn = isHttps ? https.request : http.request
    const bodyBuf = Buffer.from(opts.bodyJson, 'utf8')
    const pinnedLookup: http.ClientRequestArgs['lookup'] = (_host, lookupOpts, cb) => {
      const callback =
        typeof lookupOpts === 'function'
          ? lookupOpts
          : (cb as (
              err: NodeJS.ErrnoException | null,
              address: string | Array<{ address: string; family: number }>,
              family?: number,
            ) => void)
      const wantAll = typeof lookupOpts === 'object' && lookupOpts !== null && Boolean(lookupOpts.all)
      if (wantAll) {
        callback(null, [{ address: hop.pinnedAddress, family: hop.pinnedFamily }])
      } else {
        callback(null, hop.pinnedAddress, hop.pinnedFamily)
      }
    }

    const req = requestFn(
      {
        protocol: hop.url.protocol,
        hostname: hop.hostname,
        port: hop.port,
        path: `${hop.url.pathname}${hop.url.search}`,
        method: 'POST',
        agent: false,
        headers: {
          Host: hop.url.host,
          Authorization: `Bearer ${opts.apiKey}`,
          'Content-Type': 'application/json',
          'Content-Length': String(bodyBuf.byteLength),
          Accept: 'audio/mpeg',
          Connection: 'close',
        },
        lookup: pinnedLookup,
        ...(isHttps && isIP(hop.hostname) === 0 ? { servername: hop.hostname } : {}),
      },
      (res) => {
        const statusCode = res.statusCode ?? 0
        if (statusCode >= 300 && statusCode < 400) {
          res.destroy()
          finishErr(
            new HttpError(400, 'tts_ssrf_blocked', `Blocked HTTP ${statusCode} redirect from TTS provider`),
          )
          return
        }
        const isOk = statusCode >= 200 && statusCode < 300
        const limit = isOk ? maxAudioBytes : maxErrorBytes
        const contentLen = Number(res.headers['content-length'] ?? '0')
        if (isOk && Number.isFinite(contentLen) && contentLen > maxAudioBytes) {
          res.destroy()
          finishErr(new HttpError(413, 'audio_too_large', `TTS audio exceeds ${maxAudioBytes} bytes limit`))
          return
        }

        const chunks: Buffer[] = []
        let total = 0
        let truncatedError = false
        res.on('data', (chunk: Buffer) => {
          if (settled) return
          if (isOk) {
            total += chunk.byteLength
            if (total > maxAudioBytes) {
              res.destroy()
              req.destroy()
              finishErr(
                new HttpError(413, 'audio_too_large', `TTS audio exceeds ${maxAudioBytes} bytes limit`),
              )
              return
            }
            chunks.push(chunk)
          } else {
            const remaining = limit - total
            if (remaining <= 0) {
              truncatedError = true
              res.destroy()
              return
            }
            const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk
            chunks.push(slice)
            total += slice.byteLength
            if (total >= limit) {
              truncatedError = true
              res.destroy()
              finishOk({ statusCode, body: new Uint8Array(Buffer.concat(chunks, total)) })
            }
          }
        })
        res.on('end', () => {
          finishOk({ statusCode, body: new Uint8Array(Buffer.concat(chunks, total)) })
        })
        res.on('close', () => {
          if (!settled && !res.complete && !truncatedError) {
            finishErr(new HttpError(502, 'tts_provider_failed', 'TTS provider connection closed prematurely'))
          }
        })
        res.on('error', (err) => {
          if (truncatedError) return
          const msg = scrubTtsErrorText(err.message, [opts.apiKey, opts.baseUrlForScrub])
          finishErr(new HttpError(502, 'tts_provider_failed', `TTS response error: ${msg}`))
        })
      },
    )

    const deadlineTimer = setTimeout(() => {
      req.destroy()
      finishErr(new HttpError(502, 'tts_provider_failed', 'TTS synthesis request timed out'))
    }, opts.timeoutMs)
    deadlineTimer.unref?.()

    opts.signal?.addEventListener('abort', onAbort, { once: true })
    req.on('error', (err) => {
      const msg = scrubTtsErrorText(err.message, [opts.apiKey, opts.baseUrlForScrub])
      finishErr(new HttpError(502, 'tts_provider_failed', `TTS synthesis request failed: ${msg}`))
    })
    req.end(bodyBuf)
  })
}
