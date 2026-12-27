// WeChat iLink CDN Media Downloader, Dual-Format AES-128-ECB Decryptor & Voice Transcriber.
// Security & Protocol Invariants:
// 1. Strictly allowlists CDN hosts to `https:` `*.weixin.qq.com`, `*.qpic.cn`, `*.qq.com` with
//    DNS-validated IP-pinned sockets (DNS-rebinding proof), `maxUploadBytes` cap, and 20s timeout.
// 2. Dual-format AES-128-ECB decryption:
//    - IMAGE(2): prefers 32-hex `image_item.aeskey` -> 16B over `media.aes_key` (base64 of 16B) or plain.
//    - VOICE(3)/FILE(4)/VIDEO(5): decodes `media.aes_key` as `base64(32-char ASCII hex)` -> hex -> 16B!
// 3. Validates decrypted magic bytes (blocks executables, verifies image/PDF/audio/video magic).
// 4. For VOICE(3): uses built-in `voice_item.text` directly at ¥0 ASR cost when non-empty;
//    otherwise invokes `asr-client.ts` when configured & format supported, or archives gracefully.
import { createDecipheriv } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import path from 'node:path'
import { HttpError } from '../../errors.ts'
import { sanitizeSegment } from '../../path-safety.ts'
import { transcribeAudioWithProvider } from '../voice/asr-client.ts'
import { sanitizeExternalIngestFile, verifyExternalFileMagicBytes } from './ingest-router.ts'
import {
  validateAndResolveUrlHop,
  type SsrfLookupFn,
  type ValidatedHopTarget,
} from './ssrf-fetch.ts'
import {
  DEFAULT_ILINK_CDN_BASE_URL,
  ILINK_MESSAGE_ITEM_TYPE,
  type IlinkMediaRef,
  type IlinkMessageItem,
} from './wechat-ilink-protocol.ts'

export const WECHAT_CDN_DEFAULT_TIMEOUT_MS = 20_000
export const WECHAT_CDN_MAX_REDIRECTS = 2
export const WECHAT_IMAGE_MAX_BYTES = 25 * 1024 * 1024
export const WECHAT_VOICE_MAX_BYTES = 15 * 1024 * 1024
export const WECHAT_FILE_MAX_BYTES = 50 * 1024 * 1024

const HEX_32_RE = /^[a-f0-9]{32}$/i
const STRICT_DNS_HOST_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308])
const ALLOWED_HTTPS_PORT = new Set([443])

const ASR_SUPPORTED_MIMES = new Set([
  'audio/wav',
  'audio/mpeg',
  'audio/mp4',
  'audio/ogg',
  'audio/webm',
  'audio/flac',
  'audio/aac',
])

export interface WechatAsrRuntimeConfig {
  enabled: boolean
  baseUrl: string
  apiKey: string
  model: string
  timeoutMs?: number
  maxDurationSec?: number
  fetchImpl?: typeof fetch
}

export interface WechatCdnDownloadOptions {
  maxBytes?: number
  timeoutMs?: number
  signal?: AbortSignal
  lookupFn?: SsrfLookupFn
  /**
   * Test-only socket-connect address rewriter / allowlisted test origins.
   * NEVER populated by production runtime config or HTTP requests.
   */
  connectAddressMapper?: (
    validatedIp: string,
    family: 4 | 6,
    hostname: string,
  ) => { address: string; family: 4 | 6 }
  allowedOriginsForTest?: ReadonlySet<string>
}

export interface DetectedMagicFormat {
  mimeType: string
  ext: string
  category: 'image' | 'audio' | 'video' | 'pdf' | 'unknown'
}

export interface ProcessedWechatVoiceResult {
  filename: string
  mimeType: string
  data: Uint8Array
  transcriptionSource: 'wechat_builtin' | 'asr' | 'audio_only_fallback' | 'note_only_fallback'
  transcriptText?: string
  rawMeta: Record<string, unknown>
}

// ---- Strict CDN SSRF Allowlist ---------------------------------------------------------------------------

/** Returns true ONLY for valid subdomains of `weixin.qq.com`, `qpic.cn`, or `qq.com`. */
export function isAllowedWechatCdnHost(rawHost: string): boolean {
  const host = String(rawHost ?? '').trim().toLowerCase()
  if (!host || host.length > 253) return false
  if (isIP(host) !== 0) return false
  if (!STRICT_DNS_HOST_RE.test(host)) return false
  return (
    host.endsWith('.weixin.qq.com') ||
    host.endsWith('.qpic.cn') ||
    host.endsWith('.qq.com')
  )
}

export function resolveWechatMediaDownloadUrl(
  media: IlinkMediaRef | undefined,
  cdnBaseUrl: string = DEFAULT_ILINK_CDN_BASE_URL,
  fallbackDirectUrl?: string,
): string | null {
  const fullUrl = media?.full_url?.trim() || fallbackDirectUrl?.trim() || ''
  if (fullUrl) return fullUrl
  const encParam =
    media?.encrypt_query_param?.trim() || media?.encrypted_query_param?.trim() || ''
  if (!encParam) return null
  const base = (cdnBaseUrl.trim() || DEFAULT_ILINK_CDN_BASE_URL).replace(/\/+$/, '')
  return `${base}/c2c/download?encrypted_query_param=${encodeURIComponent(encParam)}`
}

function assertAllowedCdnUrlSyntax(
  rawUrl: string,
  allowedOriginsForTest?: ReadonlySet<string>,
): { parsed: URL; isTestOrigin: boolean } {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new HttpError(400, 'wechat_cdn_ssrf_blocked', 'Malformed WeChat CDN URL')
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(400, 'wechat_cdn_ssrf_blocked', 'Credentials in WeChat CDN URL are forbidden')
  }
  if (allowedOriginsForTest && allowedOriginsForTest.has(parsed.origin)) {
    return { parsed, isTestOrigin: true }
  }
  if (parsed.protocol !== 'https:') {
    throw new HttpError(400, 'wechat_cdn_ssrf_blocked', 'WeChat CDN URL must use https:')
  }
  if (parsed.port && parsed.port !== '443') {
    throw new HttpError(400, 'wechat_cdn_ssrf_blocked', 'WeChat CDN URL must use port 443')
  }
  if (!isAllowedWechatCdnHost(parsed.hostname)) {
    throw new HttpError(
      400,
      'wechat_cdn_ssrf_blocked',
      `Blocked non-allowlisted WeChat CDN host: "${parsed.hostname}"`,
    )
  }
  return { parsed, isTestOrigin: false }
}

function executePinnedCdnGet(
  hop: ValidatedHopTarget,
  opts: {
    remainingMs: number
    maxBytes: number
    connectAddress: string
    connectFamily: 4 | 6
    signal?: AbortSignal
  },
): Promise<{ statusCode: number; headers: Record<string, string>; body: Uint8Array }> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new HttpError(499, 'wechat_cdn_aborted', 'WeChat CDN download aborted'))
      return
    }
    if (opts.remainingMs <= 0) {
      reject(new HttpError(504, 'wechat_cdn_timeout', 'WeChat CDN download timed out'))
      return
    }

    let settled = false
    const onAbort = () => {
      req.destroy()
      finishErr(new HttpError(499, 'wechat_cdn_aborted', 'WeChat CDN download aborted'))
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
    const finishOk = (out: { statusCode: number; headers: Record<string, string>; body: Uint8Array }) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(out)
    }

    const isHttps = hop.url.protocol === 'https:'
    const requestFn = isHttps ? https.request : http.request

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
        callback(null, [{ address: opts.connectAddress, family: opts.connectFamily }])
      } else {
        callback(null, opts.connectAddress, opts.connectFamily)
      }
    }

    const req = requestFn(
      {
        protocol: hop.url.protocol,
        hostname: hop.hostname,
        port: hop.port,
        path: `${hop.url.pathname}${hop.url.search}`,
        method: 'GET',
        agent: false,
        headers: {
          Host: hop.url.host,
          'User-Agent': 'XuZhang-WechatIlink/1.0',
          Connection: 'close',
        },
        lookup: pinnedLookup,
        ...(isHttps && isIP(hop.hostname) === 0 ? { servername: hop.hostname } : {}),
      },
      (res) => {
        const statusCode = res.statusCode ?? 0
        const flatHeaders: Record<string, string> = {}
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue
          flatHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v
        }

        if (REDIRECT_STATUS_CODES.has(statusCode)) {
          finishOk({ statusCode, headers: flatHeaders, body: new Uint8Array(0) })
          res.destroy()
          req.destroy()
          return
        }

        const declared = Number(flatHeaders['content-length'] ?? '')
        if (Number.isFinite(declared) && declared > opts.maxBytes) {
          res.destroy()
          req.destroy()
          finishErr(new HttpError(413, 'wechat_cdn_too_large', `WeChat CDN payload exceeds maximum allowed size (${opts.maxBytes} bytes)`))
          return
        }

        const chunks: Buffer[] = []
        let total = 0
        res.on('data', (chunk: Buffer) => {
          if (settled) return
          total += chunk.byteLength
          if (total > opts.maxBytes) {
            res.destroy()
            req.destroy()
            finishErr(new HttpError(413, 'wechat_cdn_too_large', `WeChat CDN payload exceeded maximum allowed size (${opts.maxBytes} bytes)`))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          const combined = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks)
          finishOk({
            statusCode,
            headers: flatHeaders,
            body: new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength),
          })
        })
        res.on('error', (err) => {
          finishErr(new HttpError(502, 'wechat_cdn_fetch_failed', `WeChat CDN stream error: ${err.message}`))
        })
      },
    )

    const deadlineTimer = setTimeout(() => {
      req.destroy()
      finishErr(new HttpError(504, 'wechat_cdn_timeout', 'WeChat CDN download timed out'))
    }, opts.remainingMs)
    deadlineTimer.unref?.()

    opts.signal?.addEventListener('abort', onAbort, { once: true })
    req.on('error', (err) => {
      finishErr(new HttpError(502, 'wechat_cdn_fetch_failed', `WeChat CDN request failed: ${err.message}`))
    })
    req.end()
  })
}

/**
 * Downloads encrypted/raw media bytes from an allowlisted Tencent CDN URL using DNS-validated
 * IP-pinned sockets, redirect re-validation, `maxBytes` cap, and `20s` timeout.
 */
export async function downloadWechatCdnBytes(
  rawUrl: string,
  options: WechatCdnDownloadOptions = {},
): Promise<Uint8Array> {
  const maxBytes = Math.max(1_024, Math.floor(options.maxBytes ?? WECHAT_IMAGE_MAX_BYTES))
  const timeoutMs = Math.max(200, Math.floor(options.timeoutMs ?? WECHAT_CDN_DEFAULT_TIMEOUT_MS))
  const deadlineMs = Date.now() + timeoutMs

  let currentUrl = rawUrl.trim()
  let redirects = 0

  while (true) {
    const remaining = deadlineMs - Date.now()
    if (remaining <= 0) {
      throw new HttpError(504, 'wechat_cdn_timeout', 'WeChat CDN download timed out')
    }
    const { parsed, isTestOrigin } = assertAllowedCdnUrlSyntax(
      currentUrl,
      options.allowedOriginsForTest,
    )

    let hop: ValidatedHopTarget
    if (isTestOrigin) {
      const host = parsed.hostname.replace(/^\[|\]$/g, '')
      const fam: 4 | 6 = isIP(host) === 6 ? 6 : 4
      const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80
      hop = {
        url: parsed,
        hostname: host,
        port,
        pinnedAddress: isIP(host) ? host : '127.0.0.1',
        pinnedFamily: fam,
      }
    } else {
      hop = await validateAndResolveUrlHop(currentUrl, {
        allowedPorts: ALLOWED_HTTPS_PORT,
        lookupFn: options.lookupFn,
        timeoutMs: remaining,
      })
    }

    const connectTarget = options.connectAddressMapper
      ? options.connectAddressMapper(hop.pinnedAddress, hop.pinnedFamily, hop.hostname)
      : { address: hop.pinnedAddress, family: hop.pinnedFamily }

    const res = await executePinnedCdnGet(hop, {
      remainingMs: deadlineMs - Date.now(),
      maxBytes,
      connectAddress: connectTarget.address,
      connectFamily: connectTarget.family,
      signal: options.signal,
    })

    if (REDIRECT_STATUS_CODES.has(res.statusCode)) {
      const loc = res.headers['location']?.trim()
      if (!loc) {
        throw new HttpError(502, 'wechat_cdn_invalid_redirect', 'WeChat CDN redirect missing Location')
      }
      redirects += 1
      if (redirects > WECHAT_CDN_MAX_REDIRECTS) {
        throw new HttpError(400, 'wechat_cdn_too_many_redirects', 'WeChat CDN exceeded max redirects')
      }
      currentUrl = new URL(loc, hop.url).toString()
      continue
    }

    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new HttpError(
        502,
        'wechat_cdn_upstream_error',
        `WeChat CDN returned HTTP ${res.statusCode}`,
        { upstreamStatus: res.statusCode },
      )
    }

    return res.body
  }
}

// ---- Dual-Format AES-128-ECB Key Derivation & Decryption -------------------------------------------------

/**
 * Resolves the 16-byte AES-128-ECB key for a WeChat iLink item using the empirical dual-format rule:
 * - `IMAGE(2)`: prefers 32-hex `image_item.aeskey` -> 16B over `media.aes_key` (base64 of 16B, or
 *   base64 of 32-hex ASCII) or `null` (plaintext fallback).
 * - `VOICE(3)` / `FILE(4)` / `VIDEO(5)`: decodes `media.aes_key` as `base64(32-char ASCII hex)` ->
 *   hex-decode to 16B (also accepting raw 16B base64 defensively), or `null` if absent.
 */
export function resolveWechatItemAes128Key(
  itemType: number,
  options: { imageAesKeyHex?: string | null; mediaAesKeyBase64?: string | null },
): Buffer | null {
  if (itemType === ILINK_MESSAGE_ITEM_TYPE.IMAGE) {
    const hexCandidate = options.imageAesKeyHex?.trim() || ''
    if (hexCandidate) {
      if (!HEX_32_RE.test(hexCandidate)) {
        throw new HttpError(
          422,
          'wechat_media_invalid_aes_key',
          'Invalid 32-char hex image_item.aeskey',
        )
      }
      return Buffer.from(hexCandidate, 'hex')
    }
  }

  const b64 = options.mediaAesKeyBase64?.trim() || ''
  if (!b64) return null
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0) {
    throw new HttpError(422, 'wechat_media_invalid_aes_key', 'Malformed base64 media.aes_key')
  }

  const decoded = Buffer.from(b64, 'base64')
  if (itemType === ILINK_MESSAGE_ITEM_TYPE.IMAGE) {
    // IMAGE prefers base64(16 raw bytes), also accepts base64(32-char ASCII hex)
    if (decoded.byteLength === 16) return decoded
    if (decoded.byteLength === 32 && HEX_32_RE.test(decoded.toString('ascii'))) {
      return Buffer.from(decoded.toString('ascii'), 'hex')
    }
    throw new HttpError(422, 'wechat_media_invalid_aes_key', 'Invalid image media.aes_key format')
  }

  // VOICE(3) / FILE(4) / VIDEO(5): primary format is base64(32-char ASCII hex) -> 16B
  if (decoded.byteLength === 32 && HEX_32_RE.test(decoded.toString('ascii'))) {
    return Buffer.from(decoded.toString('ascii'), 'hex')
  }
  if (decoded.byteLength === 16) return decoded
  throw new HttpError(422, 'wechat_media_invalid_aes_key', 'Invalid media.aes_key format for WeChat media item')
}

/** Decrypts an AES-128-ECB + PKCS#7 encrypted WeChat CDN payload. */
export function decryptWechatAes128Ecb(ciphertext: Uint8Array, key16: Buffer): Uint8Array {
  if (key16.byteLength !== 16) {
    throw new HttpError(422, 'wechat_media_invalid_aes_key', 'AES-128 key must be 16 bytes')
  }
  if (ciphertext.byteLength === 0 || ciphertext.byteLength % 16 !== 0) {
    throw new HttpError(422, 'wechat_media_decrypt_failed', 'Encrypted WeChat media payload has invalid AES block length')
  }
  try {
    const decipher = createDecipheriv('aes-128-ecb', key16, null)
    decipher.setAutoPadding(true)
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    return new Uint8Array(plain.buffer, plain.byteOffset, plain.byteLength)
  } catch {
    throw new HttpError(422, 'wechat_media_decrypt_failed', 'Failed to decrypt WeChat media payload')
  }
}

export function decryptWechatItemBytes(
  rawBytes: Uint8Array,
  itemType: number,
  options: { imageAesKeyHex?: string | null; mediaAesKeyBase64?: string | null },
): Uint8Array {
  const key = resolveWechatItemAes128Key(itemType, options)
  if (!key) return rawBytes
  return decryptWechatAes128Ecb(rawBytes, key)
}

// ---- Magic-Byte Detection & Validation -------------------------------------------------------------------

function matchesPrefix(buf: Uint8Array, sig: readonly number[]): boolean {
  if (buf.byteLength < sig.length) return false
  for (let i = 0; i < sig.length; i += 1) {
    if (buf[i] !== sig[i]) return false
  }
  return true
}

export function detectWechatMediaMagic(data: Uint8Array): DetectedMagicFormat {
  if (matchesPrefix(data, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { mimeType: 'image/png', ext: '.png', category: 'image' }
  }
  if (matchesPrefix(data, [0xff, 0xd8, 0xff])) {
    return { mimeType: 'image/jpeg', ext: '.jpg', category: 'image' }
  }
  const head6 = Buffer.from(data.subarray(0, 6)).toString('ascii')
  if (head6 === 'GIF87a' || head6 === 'GIF89a') {
    return { mimeType: 'image/gif', ext: '.gif', category: 'image' }
  }
  const head4 = Buffer.from(data.subarray(0, 4)).toString('ascii')
  const head8To12 = Buffer.from(data.subarray(8, 12)).toString('ascii')
  if (head4 === 'RIFF' && head8To12 === 'WEBP') {
    return { mimeType: 'image/webp', ext: '.webp', category: 'image' }
  }
  if (head4 === 'RIFF' && head8To12 === 'WAVE') {
    return { mimeType: 'audio/wav', ext: '.wav', category: 'audio' }
  }
  const head16 = Buffer.from(data.subarray(0, 16)).toString('ascii')
  if (head16.includes('%PDF-')) {
    return { mimeType: 'application/pdf', ext: '.pdf', category: 'pdf' }
  }
  if (head4 === 'OggS') {
    return { mimeType: 'audio/ogg', ext: '.ogg', category: 'audio' }
  }
  if (head4 === 'fLaC') {
    return { mimeType: 'audio/flac', ext: '.flac', category: 'audio' }
  }
  if (
    head16.startsWith('\x02#!SILK_V3') ||
    head16.startsWith('#!SILK_V3')
  ) {
    return { mimeType: 'audio/silk', ext: '.silk', category: 'audio' }
  }
  if (head16.startsWith('#!AMR')) {
    return { mimeType: 'audio/amr', ext: '.amr', category: 'audio' }
  }
  if (
    head4.startsWith('ID3') ||
    (data.byteLength >= 2 && data[0] === 0xff && (data[1]! & 0xe0) === 0xe0)
  ) {
    return { mimeType: 'audio/mpeg', ext: '.mp3', category: 'audio' }
  }
  if (data.byteLength >= 8 && Buffer.from(data.subarray(4, 8)).toString('ascii') === 'ftyp') {
    const brand = Buffer.from(data.subarray(8, 12)).toString('ascii')
    if (brand === 'M4A ') {
      return { mimeType: 'audio/mp4', ext: '.m4a', category: 'audio' }
    }
    return { mimeType: 'video/mp4', ext: '.mp4', category: 'video' }
  }
  if (matchesPrefix(data, [0x1a, 0x45, 0xdf, 0xa3])) {
    return { mimeType: 'video/webm', ext: '.webm', category: 'video' }
  }
  return { mimeType: 'application/octet-stream', ext: '.bin', category: 'unknown' }
}

// ---- High-Level Item Media Processors --------------------------------------------------------------------

export async function downloadAndDecryptImageItem(input: {
  item: IlinkMessageItem
  msgIdShort: string
  cdnBaseUrl: string
  maxUploadBytes: number
  downloadOptions?: WechatCdnDownloadOptions
}): Promise<{ filename: string; mimeType: string; data: Uint8Array }> {
  const imageItem = input.item.image_item
  const url = resolveWechatMediaDownloadUrl(imageItem?.media, input.cdnBaseUrl, imageItem?.url)
  if (!url) {
    throw new HttpError(422, 'wechat_media_missing_url', 'Image item missing CDN download URL')
  }
  const encrypted = await downloadWechatCdnBytes(url, {
    ...input.downloadOptions,
    maxBytes: Math.min(input.maxUploadBytes, WECHAT_IMAGE_MAX_BYTES),
  })
  const plain = decryptWechatItemBytes(encrypted, ILINK_MESSAGE_ITEM_TYPE.IMAGE, {
    imageAesKeyHex: imageItem?.aeskey,
    mediaAesKeyBase64: imageItem?.media?.aes_key,
  })
  const magic = detectWechatMediaMagic(plain)
  if (magic.category !== 'image') {
    throw new HttpError(
      415,
      'invalid_image_magic',
      'Decrypted WeChat image payload failed PNG/JPEG/GIF/WEBP magic check',
    )
  }
  verifyExternalFileMagicBytes(magic.mimeType, plain)
  return {
    filename: `wechat_image_${sanitizeSegment(input.msgIdShort)}${magic.ext}`,
    mimeType: magic.mimeType,
    data: plain,
  }
}

export async function downloadAndDecryptFileItem(input: {
  item: IlinkMessageItem
  msgIdShort: string
  cdnBaseUrl: string
  maxUploadBytes: number
  downloadOptions?: WechatCdnDownloadOptions
}): Promise<{ filename: string; mimeType: string; data: Uint8Array }> {
  const fileItem = input.item.file_item
  const url = resolveWechatMediaDownloadUrl(fileItem?.media, input.cdnBaseUrl)
  if (!url) {
    throw new HttpError(422, 'wechat_media_missing_url', 'File item missing CDN download URL')
  }
  const encrypted = await downloadWechatCdnBytes(url, {
    ...input.downloadOptions,
    maxBytes: Math.min(input.maxUploadBytes, WECHAT_FILE_MAX_BYTES),
  })
  const plain = decryptWechatItemBytes(encrypted, ILINK_MESSAGE_ITEM_TYPE.FILE, {
    mediaAesKeyBase64: fileItem?.media?.aes_key,
  })
  const magic = detectWechatMediaMagic(plain)
  const rawName = fileItem?.file_name?.trim() || `wechat_file_${sanitizeSegment(input.msgIdShort)}${magic.ext}`
  const ext = path.extname(rawName).toLowerCase()
  const declaredMime =
    !ext && magic.mimeType !== 'application/octet-stream' ? magic.mimeType : undefined
  const { safeFilename, mimeType } = sanitizeExternalIngestFile({
    filename: rawName,
    mimeType: declaredMime,
    data: plain,
  })
  return { filename: safeFilename, mimeType, data: plain }
}

export async function downloadAndDecryptVideoItem(input: {
  item: IlinkMessageItem
  msgIdShort: string
  cdnBaseUrl: string
  maxUploadBytes: number
  downloadOptions?: WechatCdnDownloadOptions
}): Promise<{ filename: string; mimeType: string; data: Uint8Array }> {
  const videoItem = input.item.video_item
  const url = resolveWechatMediaDownloadUrl(videoItem?.media, input.cdnBaseUrl)
  if (!url) {
    throw new HttpError(422, 'wechat_media_missing_url', 'Video item missing CDN download URL')
  }
  const encrypted = await downloadWechatCdnBytes(url, {
    ...input.downloadOptions,
    maxBytes: Math.min(input.maxUploadBytes, WECHAT_FILE_MAX_BYTES),
  })
  const plain = decryptWechatItemBytes(encrypted, ILINK_MESSAGE_ITEM_TYPE.VIDEO, {
    mediaAesKeyBase64: videoItem?.media?.aes_key,
  })
  const magic = detectWechatMediaMagic(plain)
  if (magic.category !== 'video') {
    throw new HttpError(
      415,
      'invalid_video_magic',
      'Decrypted WeChat video payload failed MP4/WebM magic check',
    )
  }
  verifyExternalFileMagicBytes(magic.mimeType, plain)
  return {
    filename: `wechat_video_${sanitizeSegment(input.msgIdShort)}${magic.ext}`,
    mimeType: magic.mimeType,
    data: plain,
  }
}

/**
 * Processes a WeChat `VOICE(3)` item:
 * 1. If `voice_item.text` is non-empty -> uses it directly at ¥0 ASR cost!
 * 2. Otherwise downloads & AES-128-ECB decrypts the audio; when ASR is configured and the audio
 *    format is supported (or decoded via optional `decodeSilkToWav`), transcribes via `asr-client.ts`.
 * 3. Falls back gracefully to archiving the decrypted audio (or clean note) without failing ingest.
 */
export async function processWechatVoiceItem(input: {
  item: IlinkMessageItem
  msgIdShort: string
  cdnBaseUrl: string
  maxUploadBytes: number
  asrConfig?: WechatAsrRuntimeConfig | null
  downloadOptions?: WechatCdnDownloadOptions
  decodeSilkToWav?: (silkBytes: Uint8Array) => Promise<Uint8Array>
}): Promise<ProcessedWechatVoiceResult> {
  const voiceItem = input.item.voice_item
  const safeId = sanitizeSegment(input.msgIdShort)
  const builtInText = typeof voiceItem?.text === 'string' ? voiceItem.text.trim() : ''

  // Rule 1: Built-in WeChat STT shortcut (¥0 ASR cost!)
  if (builtInText.length > 0) {
    const md = `# 微信语音转文字\n\n${builtInText}\n`
    return {
      filename: `wechat_voice_${safeId}.md`,
      mimeType: 'text/markdown; charset=utf-8',
      data: Buffer.from(md, 'utf8'),
      transcriptionSource: 'wechat_builtin',
      transcriptText: builtInText,
      rawMeta: {
        transcriptionSource: 'wechat_builtin',
        asrCostYuan: 0,
        ...(typeof voiceItem?.playtime === 'number' ? { playtimeMs: voiceItem.playtime } : {}),
      },
    }
  }

  // Rule 2: Download & AES-128-ECB decrypt audio
  const url = resolveWechatMediaDownloadUrl(voiceItem?.media, input.cdnBaseUrl)
  if (!url) {
    const fallbackMd = '# 微信语音消息\n\n收到一条语音消息，但暂无法提取文字内容。\n'
    return {
      filename: `wechat_voice_${safeId}.md`,
      mimeType: 'text/markdown; charset=utf-8',
      data: Buffer.from(fallbackMd, 'utf8'),
      transcriptionSource: 'note_only_fallback',
      rawMeta: { transcriptionSource: 'note_only_fallback', reason: 'missing_media_url' },
    }
  }

  const encrypted = await downloadWechatCdnBytes(url, {
    ...input.downloadOptions,
    maxBytes: Math.min(input.maxUploadBytes, WECHAT_VOICE_MAX_BYTES),
  })
  let audioBytes = decryptWechatItemBytes(encrypted, ILINK_MESSAGE_ITEM_TYPE.VOICE, {
    mediaAesKeyBase64: voiceItem?.media?.aes_key,
  })
  let magic = detectWechatMediaMagic(audioBytes)
  verifyExternalFileMagicBytes(magic.mimeType, audioBytes)

  // Optional SILK -> WAV decoding hook when provided
  if (magic.mimeType === 'audio/silk' && input.decodeSilkToWav) {
    try {
      const wavBytes = await input.decodeSilkToWav(audioBytes)
      const wavMagic = detectWechatMediaMagic(wavBytes)
      if (wavMagic.mimeType === 'audio/wav') {
        audioBytes = wavBytes
        magic = wavMagic
      }
    } catch {
      // keep raw silk bytes for graceful archive fallback
    }
  }

  const asr = input.asrConfig
  if (
    asr?.enabled &&
    asr.baseUrl &&
    asr.apiKey &&
    ASR_SUPPORTED_MIMES.has(magic.mimeType)
  ) {
    try {
      const asrResult = await transcribeAudioWithProvider({
        baseUrl: asr.baseUrl,
        apiKey: asr.apiKey,
        model: asr.model,
        audioBytes,
        mimeType: magic.mimeType,
        filename: `wechat_voice_${safeId}${magic.ext}`,
        timeoutMs: asr.timeoutMs,
        maxDurationSec: asr.maxDurationSec,
        hintDurationSeconds:
          typeof voiceItem?.playtime === 'number' && voiceItem.playtime > 0
            ? Math.ceil(voiceItem.playtime / 1000)
            : undefined,
        signal: input.downloadOptions?.signal,
        fetchImpl: asr.fetchImpl,
      })
      if (asrResult.text.trim().length > 0) {
        const md = ['# 微信语音转文字', '', asrResult.text.trim(), ''].join('\n')
        return {
          filename: `wechat_voice_${safeId}.md`,
          mimeType: 'text/markdown; charset=utf-8',
          data: Buffer.from(md, 'utf8'),
          transcriptionSource: 'asr',
          transcriptText: asrResult.text.trim(),
          rawMeta: {
            transcriptionSource: 'asr',
            asrModel: asrResult.model,
            durationSeconds: asrResult.durationSeconds,
          },
        }
      }
    } catch {
      // Graceful fallback to archiving raw audio below
    }
  }

  // Rule 3: Graceful raw audio archival with clean metadata note
  const fallbackExt = magic.ext !== '.bin' ? magic.ext : '.silk'
  const fallbackMime = magic.mimeType !== 'application/octet-stream' ? magic.mimeType : 'audio/silk'
  return {
    filename: `wechat_voice_${safeId}${fallbackExt}`,
    mimeType: fallbackMime,
    data: audioBytes,
    transcriptionSource: 'audio_only_fallback',
    rawMeta: {
      transcriptionSource: 'audio_only_fallback',
      note: '已保留原始语音文件（暂未自动转写文字）',
      detectedMime: fallbackMime,
    },
  }
}
