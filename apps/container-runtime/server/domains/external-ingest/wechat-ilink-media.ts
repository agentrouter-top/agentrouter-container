// WeChat iLink Dual-Format AES-128-ECB Decryptor, Magic-Byte Validator & Budget-Guarded Voice Transcriber.
// Security & Protocol Invariants:
// 1. Dual-format AES-128-ECB decryption:
//    - IMAGE(2): prefers 32-hex `image_item.aeskey` -> 16B over `media.aes_key` (base64 of 16B) or plain.
//    - VOICE(3)/FILE(4)/VIDEO(5): decodes `media.aes_key` as `base64(32-char ASCII hex)` -> hex -> 16B!
// 2. Validates decrypted magic bytes (blocks executables AND HTML/SVG polyglots on FILE/VOICE;
//    requires real audio magic before archiving VOICE as audio).
// 3. For VOICE(3): uses built-in `voice_item.text` directly at ¥0 ASR cost when non-empty;
//    otherwise checks `playtime <= maxDurationSec*1000` + per-tenant `WechatAsrUsageGuard` before
//    invoking `asr-client.ts`, falling back gracefully to raw audio archival when capped/unconfigured.
import { createDecipheriv } from 'node:crypto'
import path from 'node:path'
import { HttpError } from '../../errors.ts'
import { sanitizeSegment } from '../../path-safety.ts'
import { transcribeAudioWithProvider } from '../voice/asr-client.ts'
import { sanitizeExternalIngestFile, verifyExternalFileMagicBytes } from './ingest-router.ts'
import {
  WECHAT_CDN_DEFAULT_TIMEOUT_MS,
  WECHAT_FILE_MAX_BYTES,
  WECHAT_IMAGE_MAX_BYTES,
  WECHAT_VOICE_MAX_BYTES,
  downloadWechatCdnBytes,
  isAllowedWechatCdnHost,
  resolveWechatMediaDownloadUrl,
  type WechatCdnDownloadOptions,
} from './wechat-ilink-cdn.ts'
import { ILINK_MESSAGE_ITEM_TYPE, type IlinkMessageItem } from './wechat-ilink-protocol.ts'

export {
  WECHAT_CDN_DEFAULT_TIMEOUT_MS,
  WECHAT_FILE_MAX_BYTES,
  WECHAT_IMAGE_MAX_BYTES,
  WECHAT_VOICE_MAX_BYTES,
  downloadWechatCdnBytes,
  isAllowedWechatCdnHost,
  resolveWechatMediaDownloadUrl,
  type WechatCdnDownloadOptions,
}

const HEX_32_RE = /^[a-f0-9]{32}$/i
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/
const DEFAULT_ASR_MAX_DURATION_SEC = 120
const DEFAULT_ASR_MAX_CALLS_PER_HOUR = 10
const DEFAULT_ASR_MAX_SECONDS_PER_DAY = 600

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
  provider?: 'openai_compat' | 'gemini'
  baseUrl: string
  apiKey: string
  model: string
  timeoutMs?: number
  maxDurationSec?: number
  maxCallsPerHourPerSubject?: number
  maxSecondsPerDayPerSubject?: number
  fetchImpl?: typeof fetch
}

export interface WechatAsrUsageGuard {
  checkAndReserve(input: {
    ownerSubject: string
    estimatedSeconds: number
  }): Promise<{ allowed: boolean; reason?: string }>
  recordCompleted(input: { ownerSubject: string; actualSeconds: number }): void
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

// ---- Bounded Per-Tenant ASR Rate & Daily Duration Budget Guard -------------------------------------------

export function createWechatAsrUsageGuard(options: {
  maxCallsPerHour?: number
  maxSecondsPerDay?: number
  budgetCheck?: (input: { ownerSubject: string; estimatedSeconds: number }) => Promise<{
    allowed: boolean
    reason?: string
  }>
  nowMs?: () => number
} = {}): WechatAsrUsageGuard {
  const maxCallsPerHour = Math.max(1, Math.floor(options.maxCallsPerHour ?? DEFAULT_ASR_MAX_CALLS_PER_HOUR))
  const maxSecondsPerDay = Math.max(1, Math.floor(options.maxSecondsPerDay ?? DEFAULT_ASR_MAX_SECONDS_PER_DAY))
  const nowFn = options.nowMs ?? (() => Date.now())
  const ledger = new Map<string, Array<{ ts: number; seconds: number }>>()

  const pruneSubject = (subject: string, now: number) => {
    const dayCutoff = now - 86_400_000
    const prev = ledger.get(subject)
    if (!prev) return []
    const recent = prev.filter((e) => e.ts > dayCutoff)
    if (recent.length === 0) {
      ledger.delete(subject)
    } else {
      ledger.set(subject, recent)
    }
    return recent
  }

  return {
    async checkAndReserve({ ownerSubject, estimatedSeconds }) {
      const now = nowFn()
      const recentDay = pruneSubject(ownerSubject, now)
      const hourCutoff = now - 3_600_000
      const recentHourCalls = recentDay.filter((e) => e.ts > hourCutoff).length
      if (recentHourCalls >= maxCallsPerHour) {
        return { allowed: false, reason: 'asr_hourly_rate_limit' }
      }
      const usedDaySec = recentDay.reduce((sum, e) => sum + e.seconds, 0)
      const est = Math.max(1, Math.ceil(estimatedSeconds))
      if (usedDaySec + est > maxSecondsPerDay) {
        return { allowed: false, reason: 'asr_daily_duration_budget_exceeded' }
      }
      if (options.budgetCheck) {
        const res = await options.budgetCheck({ ownerSubject, estimatedSeconds: est }).catch(() => ({
          allowed: false,
          reason: 'asr_budget_check_failed',
        }))
        if (!res.allowed) {
          return { allowed: false, reason: res.reason ?? 'asr_quota_protected' }
        }
      }
      recentDay.push({ ts: now, seconds: est })
      ledger.set(ownerSubject, recentDay)
      if (ledger.size > 4_096) {
        const oldestKey = ledger.keys().next().value
        if (oldestKey) ledger.delete(oldestKey)
      }
      return { allowed: true }
    },
    recordCompleted({ ownerSubject, actualSeconds }) {
      const entries = ledger.get(ownerSubject)
      if (!entries || entries.length === 0) return
      const last = entries[entries.length - 1]
      if (last && Number.isFinite(actualSeconds) && actualSeconds > 0) {
        last.seconds = Math.max(1, Math.ceil(actualSeconds))
      }
    },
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
        throw new HttpError(422, 'wechat_media_invalid_aes_key', 'Invalid 32-char hex image_item.aeskey')
      }
      return Buffer.from(hexCandidate, 'hex')
    }
  }

  const b64 = options.mediaAesKeyBase64?.trim() || ''
  if (!b64) return null
  if (!STRICT_BASE64_RE.test(b64) || b64.length % 4 !== 0) {
    throw new HttpError(422, 'wechat_media_invalid_aes_key', 'Malformed base64 media.aes_key')
  }

  const decoded = Buffer.from(b64, 'base64')
  if (itemType === ILINK_MESSAGE_ITEM_TYPE.IMAGE) {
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

// ---- Magic-Byte & HTML/SVG Polyglot Detection ------------------------------------------------------------

function matchesPrefix(buf: Uint8Array, sig: readonly number[]): boolean {
  if (buf.byteLength < sig.length) return false
  for (let i = 0; i < sig.length; i += 1) {
    if (buf[i] !== sig[i]) return false
  }
  return true
}

/**
 * Detects HTML / SVG / active-script markup disguised under benign extensions (e.g. `.bin`, `.xml`, `.silk`).
 */
export function hasDangerousHtmlOrSvgMagic(data: Uint8Array): boolean {
  if (data.byteLength < 4) return false
  const head = Buffer.from(data.subarray(0, 512))
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart()
    .toLowerCase()
  if (!head) return false
  if (
    head.startsWith('<!doctype html') ||
    head.startsWith('<html') ||
    head.startsWith('<script') ||
    head.startsWith('<svg') ||
    head.startsWith('<iframe') ||
    head.startsWith('<object') ||
    head.startsWith('<embed')
  ) {
    return true
  }
  if (
    (head.startsWith('<?xml') || head.startsWith('<!--')) &&
    /<(?:!doctype\s+html|html|svg|script|iframe)\b/i.test(head)
  ) {
    return true
  }
  return false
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
  if (head16.startsWith('\x02#!SILK_V3') || head16.startsWith('#!SILK_V3')) {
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
  if (hasDangerousHtmlOrSvgMagic(plain)) {
    throw new HttpError(
      415,
      'disallowed_file_magic',
      'HTML/SVG payloads are not permitted in WeChat file ingest',
    )
  }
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

export async function processWechatVoiceItem(input: {
  item: IlinkMessageItem
  msgIdShort: string
  cdnBaseUrl: string
  maxUploadBytes: number
  ownerSubject?: string
  asrConfig?: WechatAsrRuntimeConfig | null
  asrGuard?: WechatAsrUsageGuard | null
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

  // Rule 2: Download & AES-128-ECB decrypt audio + strict audio magic validation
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
  if (hasDangerousHtmlOrSvgMagic(audioBytes)) {
    throw new HttpError(
      415,
      'disallowed_file_magic',
      'HTML/SVG payloads are not permitted in WeChat voice ingest',
    )
  }
  let magic = detectWechatMediaMagic(audioBytes)
  verifyExternalFileMagicBytes(magic.mimeType, audioBytes)
  if (magic.category !== 'audio') {
    throw new HttpError(
      415,
      'invalid_audio_magic',
      'Decrypted WeChat voice payload failed audio magic check',
    )
  }

  if (magic.mimeType === 'audio/silk' && input.decodeSilkToWav) {
    try {
      const wavBytes = await input.decodeSilkToWav(audioBytes)
      const wavMagic = detectWechatMediaMagic(wavBytes)
      if (wavMagic.mimeType === 'audio/wav') {
        audioBytes = wavBytes
        magic = wavMagic
      }
    } catch {
      // keep verified SILK bytes for graceful archive fallback
    }
  }

  const asr = input.asrConfig
  let fallbackReason: string | undefined
  if (asr?.enabled && asr.baseUrl && asr.apiKey && ASR_SUPPORTED_MIMES.has(magic.mimeType)) {
    const maxDurationSec = Math.max(1, Math.floor(asr.maxDurationSec ?? DEFAULT_ASR_MAX_DURATION_SEC))
    const playtimeMs =
      typeof voiceItem?.playtime === 'number' && Number.isFinite(voiceItem.playtime) && voiceItem.playtime > 0
        ? voiceItem.playtime
        : null
    const estimatedSec =
      playtimeMs !== null
        ? Math.ceil(playtimeMs / 1000)
        : Math.max(1, Math.ceil(audioBytes.byteLength / 4_000))

    if (playtimeMs !== null && playtimeMs > maxDurationSec * 1000) {
      fallbackReason = 'asr_duration_exceeded'
    } else {
      let permitted = true
      if (input.asrGuard && input.ownerSubject) {
        const verdict = await input.asrGuard.checkAndReserve({
          ownerSubject: input.ownerSubject,
          estimatedSeconds: estimatedSec,
        })
        permitted = verdict.allowed
        if (!permitted) fallbackReason = verdict.reason ?? 'asr_budget_exceeded'
      }

      if (permitted) {
        try {
          const asrResult = await transcribeAudioWithProvider({
            provider: asr.provider,
            baseUrl: asr.baseUrl,
            apiKey: asr.apiKey,
            model: asr.model,
            audioBytes,
            mimeType: magic.mimeType,
            filename: `wechat_voice_${safeId}${magic.ext}`,
            timeoutMs: asr.timeoutMs,
            maxDurationSec,
            hintDurationSeconds: playtimeMs !== null ? Math.ceil(playtimeMs / 1000) : undefined,
            signal: input.downloadOptions?.signal,
            fetchImpl: asr.fetchImpl,
          })
          if (input.asrGuard && input.ownerSubject) {
            input.asrGuard.recordCompleted({
              ownerSubject: input.ownerSubject,
              actualSeconds: asrResult.durationSeconds,
            })
          }
          if (asrResult.text.trim().length > 0) {
            const md = `# 微信语音转文字\n\n${asrResult.text.trim()}\n`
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
          fallbackReason = 'asr_upstream_failed'
        }
      }
    }
  }

  return {
    filename: `wechat_voice_${safeId}${magic.ext}`,
    mimeType: magic.mimeType,
    data: audioBytes,
    transcriptionSource: 'audio_only_fallback',
    rawMeta: {
      transcriptionSource: 'audio_only_fallback',
      note: '已保留原始语音文件（暂未自动转写文字）',
      detectedMime: magic.mimeType,
      ...(fallbackReason ? { reason: fallbackReason } : {}),
    },
  }
}
