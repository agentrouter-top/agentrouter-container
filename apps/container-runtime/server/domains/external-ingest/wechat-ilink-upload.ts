// Empirical Tencent WeChat ClawBot iLink Outbound File & Image Attachment Upload & Send Client.
// Wire contract empirically verified byte-for-byte against `@tencent-weixin/openclaw-weixin@2.4.10`:
// 1. `POST /ilink/bot/getuploadurl`:
//    - Request: `{ filekey, media_type: 1 (IMAGE) | 3 (FILE), to_user_id, rawsize, rawfilemd5,
//      filesize, no_need_thumb: true, aeskey: <32-char lowercase hex>, base_info }`
//    - Response: `{ upload_full_url?, upload_param?, thumb_upload_param?, ret?, errcode?, errmsg? }`
// 2. AES-128-ECB + PKCS#7 encryption (`filesize === Math.ceil((rawsize + 1) / 16) * 16`):
//    - `POST` encrypted ciphertext (`Content-Type: application/octet-stream`, explicit `Content-Length`
//      on DNS-pinned `https.request` so >64KB payloads NEVER downgrade to `Transfer-Encoding: chunked`)
//      to `upload_full_url` (or `${cdnBaseUrl}/c2c/upload?encrypted_query_param=...&filekey=...`)
//    - Response `200` header `x-encrypted-param` becomes `media.encrypt_query_param`.
// 3. `POST /ilink/bot/sendmessage`:
//    - Separate call per message item (text caption first if present, then each IMAGE/FILE bubble)
//    - IMAGE (`type: 2`): `image_item: { media: { encrypt_query_param, aes_key: base64(32-char-hex),
//      encrypt_type: 1 }, mid_size: ciphertextSize }`
//    - FILE (`type: 4`): `file_item: { media: { encrypt_query_param, aes_key: base64(32-char-hex),
//      encrypt_type: 1 }, file_name, len: String(rawsize) }`
// 4. Hard SSRF Defense: CDN upload URL strictly allowlisted to `https://` `*.weixin.qq.com` / `*.qpic.cn`
//    (blocks IP literals, `http://`, userinfo, non-443 ports, non-public DNS targets, and 3xx redirects).
import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { EXTERNAL_INGEST_DEFAULTS } from '../../../../../packages/container-protocol/src/external-ingest.ts'
import { HttpError } from '../../errors.ts'
import {
  validateAndResolveUrlHop,
  type SsrfLookupFn,
  type ValidatedHopTarget,
} from './ssrf-fetch.ts'
import { isAllowedWechatCdnHost } from './wechat-ilink-cdn.ts'
import { detectWechatMediaMagic, hasDangerousHtmlOrSvgMagic } from './wechat-ilink-media.ts'
import {
  DEFAULT_ILINK_CDN_BASE_URL,
  ILINK_DEFAULT_API_TIMEOUT_MS,
  ILINK_MESSAGE_ITEM_TYPE,
  isStaleTokenResponse,
  type IlinkSendMessageResult,
  type WechatIlinkProtocolClient,
} from './wechat-ilink-protocol.ts'

export const ILINK_UPLOAD_MEDIA_TYPE = Object.freeze({
  IMAGE: 1,
  VIDEO: 2,
  FILE: 3,
  VOICE: 4,
})

export const WECHAT_OUTBOUND_UPLOAD_TIMEOUT_MS =
  EXTERNAL_INGEST_DEFAULTS.WECHAT_OUTBOUND_UPLOAD_TIMEOUT_MS
export const WECHAT_OUTBOUND_LARGE_FILE_THRESHOLD_BYTES =
  EXTERNAL_INGEST_DEFAULTS.WECHAT_OUTBOUND_LARGE_FILE_THRESHOLD_BYTES
export const WECHAT_OUTBOUND_LARGE_FILE_TIMEOUT_MS =
  EXTERNAL_INGEST_DEFAULTS.WECHAT_OUTBOUND_LARGE_FILE_TIMEOUT_MS
export const WECHAT_OUTBOUND_CDN_MAX_RETRIES = 3
export const WECHAT_OUTBOUND_LARGE_FILE_MAX_RETRIES = 1

const ALLOWED_HTTPS_PORTS = new Set([443])
const HEX_32_RE = /^[a-f0-9]{32}$/i
const CONTROL_OR_WS_RE = /[\u0000-\u001f\u007f\s]/

const OUTBOUND_IMAGE_EXT_TO_MIME: ReadonlyMap<string, string> = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
])

/**
 * Classifies an outbound WeChat attachment as native `image` (`.png`/`.jpg`/`.jpeg`/`.webp`/`.gif`)
 * ONLY when verified raster magic bytes strictly match its declared extension.
 * Rejects HTML/SVG or non-image bytes spoofed under an image extension with HTTP 415.
 */
export function classifyOutboundWechatAttachmentKind(
  filename: string,
  plaintext: Uint8Array,
): 'image' | 'file' {
  const ext = path.extname(String(filename ?? '').trim()).toLowerCase()
  const expectedMime = OUTBOUND_IMAGE_EXT_TO_MIME.get(ext)
  if (!expectedMime) return 'file'

  if (hasDangerousHtmlOrSvgMagic(plaintext)) {
    throw new HttpError(
      415,
      'invalid_image_magic',
      `Refused spoofed HTML/SVG payload disguised as "${ext}" image`,
    )
  }
  const magic = detectWechatMediaMagic(plaintext)
  if (magic.category !== 'image' || magic.mimeType !== expectedMime) {
    throw new HttpError(
      415,
      'invalid_image_magic',
      `Image attachment "${ext}" failed matching raster magic-byte verification`,
    )
  }
  return 'image'
}

export interface IlinkGetUploadUrlResponse {
  ret?: number
  errcode?: number
  errmsg?: string
  upload_param?: string
  thumb_upload_param?: string
  upload_full_url?: string
}

export interface UploadedWechatIlinkFile {
  filekey: string
  downloadEncryptedQueryParam: string
  /** 32-char lowercase ASCII hex string representing the 16-byte raw AES-128 key. */
  aesKeyHex: string
  /** `base64(aesKeyHex)` as required by `CDNMedia.aes_key` on `FILE` items. */
  mediaAesKeyBase64: string
  /** Plaintext byte length (`rawsize`, sent as `file_item.len`). */
  rawSize: number
  /** AES-128-ECB + PKCS#7 ciphertext byte length (`filesize`). */
  ciphertextSize: number
  /** Lowercase hex MD5 digest of plaintext (`rawfilemd5`). */
  rawFileMd5: string
}

export interface WechatCdnUploadSecurityOptions {
  /** Test-only allowlist of extra origins (NEVER populated in production). */
  allowedOriginsForTest?: ReadonlySet<string>
  /** Test-only socket-connect address rewriter (NEVER populated in production). */
  connectAddressMapper?: (
    validatedIp: string,
    family: 4 | 6,
    hostname: string,
  ) => { address: string; family: 4 | 6 }
  lookupFn?: SsrfLookupFn
  fetchImpl?: typeof fetch
  maxRetries?: number
  retryDelayMs?: number
}

export interface UploadWechatIlinkFileInput {
  protocolClient: WechatIlinkProtocolClient
  botToken: string
  toUserId: string
  plaintext: Uint8Array
  /** Upload media type: `1` (IMAGE) or `3` (FILE, default). */
  mediaType?: number
  baseUrlOverride?: string | null
  cdnBaseUrl?: string | null
  maxBytes?: number
  timeoutMs?: number
  /** Byte threshold at or above which fast-fallback timeout & single-attempt retry budget applies (default 1 MiB). */
  largeFileThresholdBytes?: number
  /** Total upload deadline (ms) for attachments >= `largeFileThresholdBytes` (default 12_000ms). */
  largeFileTimeoutMs?: number
  signal?: AbortSignal
  cdnUploadOptions?: WechatCdnUploadSecurityOptions
}

export interface SendWechatIlinkFileMessageInput {
  protocolClient: WechatIlinkProtocolClient
  botToken: string
  toUserId: string
  contextToken: string
  fileName: string
  uploaded: Pick<
    UploadedWechatIlinkFile,
    'downloadEncryptedQueryParam' | 'mediaAesKeyBase64' | 'rawSize'
  >
  clientId?: string
  baseUrlOverride?: string | null
  timeoutMs?: number
  signal?: AbortSignal
}

export interface SendWechatIlinkImageMessageInput {
  protocolClient: WechatIlinkProtocolClient
  botToken: string
  toUserId: string
  contextToken: string
  uploaded: Pick<
    UploadedWechatIlinkFile,
    'downloadEncryptedQueryParam' | 'mediaAesKeyBase64' | 'ciphertextSize'
  >
  clientId?: string
  baseUrlOverride?: string | null
  timeoutMs?: number
  signal?: AbortSignal
}

// ---- Pure Crypto & URL Helpers ---------------------------------------------------------------------------

/** Computes exact AES-128-ECB + PKCS#7 ciphertext size (always padded to next 16-byte boundary). */
export function aesEcbPaddedSize(plaintextSize: number): number {
  const safeSize = Math.max(0, Math.floor(plaintextSize))
  return Math.ceil((safeSize + 1) / 16) * 16
}

/** Encrypts plaintext bytes with AES-128-ECB + PKCS#7 padding matching Tencent Weixin CDN contract. */
export function encryptWechatAes128Ecb(plaintext: Uint8Array, key16: Buffer): Buffer {
  if (key16.byteLength !== 16) {
    throw new HttpError(500, 'wechat_upload_invalid_aes_key', 'AES-128 key must be exactly 16 bytes')
  }
  const cipher = createCipheriv('aes-128-ecb', key16, null)
  cipher.setAutoPadding(true)
  return Buffer.concat([cipher.update(plaintext), cipher.final()])
}

/**
 * Encodes the 32-char ASCII hex AES key into the exact `CDNMedia.aes_key` format expected by
 * WeChat iLink `FILE` items (`base64(asciiHex32)` — 44 base64 chars -> 32 ASCII hex -> 16 raw bytes).
 */
export function encodeWechatMediaAesKeyBase64(aesKeyHex: string): string {
  const trimmed = aesKeyHex.trim()
  if (!HEX_32_RE.test(trimmed)) {
    throw new HttpError(500, 'wechat_upload_invalid_aes_key', 'AES key hex must be 32 hex chars')
  }
  return Buffer.from(trimmed, 'utf8').toString('base64')
}

/** Builds fallback CDN upload URL when `getuploadurl` omits `upload_full_url`. */
export function buildWechatCdnUploadUrl(params: {
  cdnBaseUrl?: string | null
  uploadParam: string
  filekey: string
}): string {
  const rawBase = (params.cdnBaseUrl?.trim() || DEFAULT_ILINK_CDN_BASE_URL).replace(/\/+$/, '')
  const c2cBase = rawBase.endsWith('/c2c') ? rawBase : `${rawBase}/c2c`
  return `${c2cBase}/upload?encrypted_query_param=${encodeURIComponent(params.uploadParam)}&filekey=${encodeURIComponent(params.filekey)}`
}

/**
 * Validates an outbound WeChat CDN upload URL against the strict HTTPS Tencent CDN allowlist
 * (`*.cdn.weixin.qq.com`, `*.weixin.qq.com`, `*.qpic.cn`), rejecting IP literals, `http://`,
 * embedded credentials, custom ports, and DNS resolution to non-public IPs.
 */
export async function validateWechatCdnUploadUrl(
  rawUrl: string,
  options: {
    allowedOriginsForTest?: ReadonlySet<string>
    lookupFn?: SsrfLookupFn
    timeoutMs?: number
  } = {},
): Promise<ValidatedHopTarget> {
  const trimmed = String(rawUrl ?? '').trim()
  if (!trimmed || CONTROL_OR_WS_RE.test(trimmed)) {
    throw new HttpError(400, 'wechat_cdn_ssrf_blocked', 'Malformed WeChat CDN upload URL')
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new HttpError(400, 'wechat_cdn_ssrf_blocked', 'Malformed WeChat CDN upload URL')
  }

  if (parsed.username || parsed.password) {
    throw new HttpError(
      400,
      'wechat_cdn_ssrf_blocked',
      'Credentials in WeChat CDN upload URL are forbidden',
    )
  }

  if (options.allowedOriginsForTest && options.allowedOriginsForTest.has(parsed.origin)) {
    const host = parsed.hostname.replace(/^\[|\]$/g, '')
    const fam: 4 | 6 = isIP(host) === 6 ? 6 : 4
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80
    if (options.lookupFn && !isIP(host)) {
      const raw = await options.lookupFn(host)
      const list = (Array.isArray(raw) ? raw : [raw]).map((r) => ({
        address: r.address,
        family: (r.family === 6 ? 6 : 4) as 4 | 6,
      }))
      const ordered = [...list.filter((a) => a.family === 4), ...list.filter((a) => a.family === 6)]
      const primary = ordered[0]
      if (primary) {
        return { url: parsed, hostname: host, port, pinnedAddress: primary.address, pinnedFamily: primary.family, pinnedAddresses: ordered }
      }
    }
    return { url: parsed, hostname: host, port, pinnedAddress: isIP(host) ? host : '127.0.0.1', pinnedFamily: fam }
  }

  if (parsed.protocol !== 'https:') {
    throw new HttpError(400, 'wechat_cdn_ssrf_blocked', 'WeChat CDN upload URL must use https:')
  }
  if (parsed.port && parsed.port !== '443') {
    throw new HttpError(400, 'wechat_cdn_ssrf_blocked', 'WeChat CDN upload URL must use port 443')
  }
  if (!isAllowedWechatCdnHost(parsed.hostname)) {
    throw new HttpError(
      400,
      'wechat_cdn_ssrf_blocked',
      `Blocked non-allowlisted WeChat CDN upload host: "${parsed.hostname}"`,
    )
  }

  // DNS-rebinding & internal-IP defense-in-depth (returns pinned public IP for socket connect)
  try {
    return await validateAndResolveUrlHop(parsed.toString(), {
      allowedPorts: ALLOWED_HTTPS_PORTS,
      lookupFn: options.lookupFn,
      timeoutMs: options.timeoutMs,
    })
  } catch (err) {
    if (err instanceof HttpError && err.code === 'url_ingest_ssrf_blocked') {
      throw new HttpError(400, 'wechat_cdn_ssrf_blocked', err.message)
    }
    throw err
  }
}

function executePinnedCdnPost(
  hop: ValidatedHopTarget,
  opts: {
    body: Uint8Array
    remainingMs: number
    connectAddress: string
    connectFamily: 4 | 6
    signal?: AbortSignal
  },
): Promise<{ statusCode: number; headers: Record<string, string> }> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new HttpError(499, 'wechat_cdn_upload_aborted', 'WeChat CDN upload aborted'))
      return
    }
    if (opts.remainingMs <= 0) {
      reject(new HttpError(504, 'wechat_cdn_upload_timeout', 'WeChat CDN upload timed out'))
      return
    }

    let settled = false
    const onAbort = () => {
      req.destroy()
      finishErr(new HttpError(499, 'wechat_cdn_upload_aborted', 'WeChat CDN upload aborted'))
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
    const finishOk = (out: { statusCode: number; headers: Record<string, string> }) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(out)
    }

    const isHttps = hop.url.protocol === 'https:'
    const requestFn = isHttps ? https.request : http.request
    const bodyBuf = Buffer.from(opts.body.buffer, opts.body.byteOffset, opts.body.byteLength)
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
        method: 'POST',
        agent: false,
        headers: {
          Host: hop.url.host,
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(bodyBuf.byteLength),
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
        res.resume()
        res.on('end', () => finishOk({ statusCode, headers: flatHeaders }))
        res.on('close', () => {
          if (!res.complete) {
            finishErr(
              new HttpError(502, 'wechat_cdn_upload_server_error', 'WeChat CDN connection closed prematurely'),
            )
          }
        })
        res.on('error', (err) =>
          finishErr(
            new HttpError(502, 'wechat_cdn_upload_server_error', `WeChat CDN response error: ${err.message}`),
          ),
        )
      },
    )

    const deadlineTimer = setTimeout(() => {
      req.destroy()
      finishErr(new HttpError(504, 'wechat_cdn_upload_timeout', 'WeChat CDN upload timed out'))
    }, opts.remainingMs)
    deadlineTimer.unref?.()

    opts.signal?.addEventListener('abort', onAbort, { once: true })
    req.on('error', (err) => {
      const sockCode = (err as NodeJS.ErrnoException)?.code
      finishErr(
        new HttpError(
          502,
          'wechat_cdn_upload_server_error',
          `WeChat CDN request failed: ${err.message}`,
          sockCode ? { socketErrorCode: sockCode } : undefined,
        ),
      )
    })
    req.end(bodyBuf)
  })
}

// ---- Outbound Upload & File/Image Message Wire Operations -----------------------------------------------

/**
 * Step 1 + 2 of outbound media delivery (`FILE` or `IMAGE`):
 * Encrypts `plaintext` with a fresh 16-byte AES-128-ECB key, calls `POST /ilink/bot/getuploadurl`
 * (`media_type: 1` for IMAGE or `3` for FILE), strictly validates the returned CDN upload URL against
 * the Tencent CDN SSRF allowlist, and uploads the ciphertext via DNS-pinned socket with explicit
 * `Content-Length` (no `Transfer-Encoding: chunked`) under a strict end-to-end deadline.
 */
export async function uploadWechatIlinkFile(
  input: UploadWechatIlinkFileInput,
): Promise<UploadedWechatIlinkFile> {
  const hardCap = EXTERNAL_INGEST_DEFAULTS.WECHAT_OUTBOUND_FILE_HARD_MAX_BYTES
  const maxBytes = Math.min(
    hardCap,
    Math.max(1, Math.floor(input.maxBytes ?? EXTERNAL_INGEST_DEFAULTS.WECHAT_OUTBOUND_FILE_MAX_BYTES)),
  )
  const rawSize = input.plaintext.byteLength
  if (rawSize > maxBytes) {
    throw new HttpError(
      413,
      'wechat_outbound_file_too_large',
      `File size (${rawSize} bytes) exceeds WeChat outbound limit (${maxBytes} bytes)`,
    )
  }

  const mediaType = input.mediaType ?? ILINK_UPLOAD_MEDIA_TYPE.FILE
  const largeFileThresholdBytes = Math.max(
    1,
    Math.floor(input.largeFileThresholdBytes ?? WECHAT_OUTBOUND_LARGE_FILE_THRESHOLD_BYTES),
  )
  const largeFileTimeoutMs = Math.max(
    500,
    Math.floor(input.largeFileTimeoutMs ?? WECHAT_OUTBOUND_LARGE_FILE_TIMEOUT_MS),
  )
  const isLargeFile = rawSize >= largeFileThresholdBytes
  const requestedTimeoutMs = Math.max(
    500,
    Math.floor(input.timeoutMs ?? WECHAT_OUTBOUND_UPLOAD_TIMEOUT_MS),
  )
  const timeoutMs = isLargeFile
    ? Math.min(requestedTimeoutMs, largeFileTimeoutMs)
    : requestedTimeoutMs
  const uploadDeadlineMs = Date.now() + timeoutMs
  const rawFileMd5 = createHash('md5').update(input.plaintext).digest('hex')
  const filekey = randomBytes(16).toString('hex')
  const aesKeyRaw = randomBytes(16)
  const aesKeyHex = aesKeyRaw.toString('hex')
  const ciphertext = encryptWechatAes128Ecb(input.plaintext, aesKeyRaw)
  const ciphertextSize = ciphertext.byteLength

  // 1. Request pre-signed CDN upload URL from iLink (bounded inside overall uploadDeadlineMs)
  const uploadUrlResp = await input.protocolClient.postJson<IlinkGetUploadUrlResponse>({
    pathAndQuery: '/ilink/bot/getuploadurl',
    botToken: input.botToken,
    baseUrlOverride: input.baseUrlOverride,
    timeoutMs: Math.min(Math.max(500, uploadDeadlineMs - Date.now()), ILINK_DEFAULT_API_TIMEOUT_MS),
    signal: input.signal,
    body: {
      filekey,
      media_type: mediaType,
      to_user_id: input.toUserId,
      rawsize: rawSize,
      rawfilemd5: rawFileMd5,
      filesize: ciphertextSize,
      no_need_thumb: true,
      aeskey: aesKeyHex,
      base_info: input.protocolClient.buildBaseInfo(),
    },
  })

  if (isStaleTokenResponse(uploadUrlResp)) {
    throw new HttpError(
      409,
      'wechat_ilink_stale_token',
      'WeChat iLink session expired during getuploadurl',
    )
  }
  const ret = typeof uploadUrlResp.ret === 'number' ? uploadUrlResp.ret : 0
  const errcode = typeof uploadUrlResp.errcode === 'number' ? uploadUrlResp.errcode : 0
  if (ret !== 0 || errcode !== 0) {
    throw new HttpError(
      502,
      'wechat_ilink_getuploadurl_failed',
      `WeChat getuploadurl failed (ret=${ret}, errcode=${errcode})`,
      { upstreamRet: errcode || ret },
    )
  }

  const trimmedFullUrl = uploadUrlResp.upload_full_url?.trim() || ''
  const trimmedUploadParam = uploadUrlResp.upload_param?.trim() || ''
  if (!trimmedFullUrl && !trimmedUploadParam) {
    throw new HttpError(
      502,
      'wechat_ilink_getuploadurl_missing_url',
      'WeChat getuploadurl returned neither upload_full_url nor upload_param',
    )
  }

  const candidateUploadUrl = trimmedFullUrl
    ? trimmedFullUrl
    : buildWechatCdnUploadUrl({
        cdnBaseUrl: input.cdnBaseUrl,
        uploadParam: trimmedUploadParam,
        filekey,
      })

  const allowedOriginsForTest =
    input.cdnUploadOptions?.allowedOriginsForTest ?? input.protocolClient.allowedOriginsForTest
  const validatedHop = await validateWechatCdnUploadUrl(candidateUploadUrl, {
    allowedOriginsForTest,
    lookupFn: input.cdnUploadOptions?.lookupFn,
    timeoutMs: Math.max(500, uploadDeadlineMs - Date.now()),
  })
  const rawCandidates =
    validatedHop.pinnedAddresses && validatedHop.pinnedAddresses.length > 0
      ? validatedHop.pinnedAddresses
      : [{ address: validatedHop.pinnedAddress, family: validatedHop.pinnedFamily }]

  // 2. Upload AES-128-ECB ciphertext to Tencent CDN via DNS-pinned socket (or test-injected fetchImpl)
  // Zero-copy Uint8Array view over ciphertext avoids duplicating up to 50 MiB per retry attempt!
  const ciphertextView = new Uint8Array(
    ciphertext.buffer as ArrayBuffer,
    ciphertext.byteOffset,
    ciphertext.byteLength,
  )
  const injectedCdnFetch = input.cdnUploadOptions?.fetchImpl
  const defaultMaxRetries = isLargeFile
    ? WECHAT_OUTBOUND_LARGE_FILE_MAX_RETRIES
    : WECHAT_OUTBOUND_CDN_MAX_RETRIES
  const maxRetries = Math.max(
    1,
    Math.min(5, Math.floor(input.cdnUploadOptions?.maxRetries ?? defaultMaxRetries)),
  )
  const retryDelayMs = Math.max(0, Math.floor(input.cdnUploadOptions?.retryDelayMs ?? 150))

  let downloadEncryptedQueryParam = ''
  let lastError: unknown

  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    if (input.signal?.aborted) {
      throw new HttpError(499, 'wechat_cdn_upload_aborted', 'WeChat CDN upload aborted')
    }
    const remainingMs = uploadDeadlineMs - Date.now()
    if (remainingMs <= 0) {
      lastError = new HttpError(504, 'wechat_cdn_upload_timeout', 'WeChat CDN upload timed out')
      break
    }

    try {
      let status: number
      let errHeader: string
      let encryptedParam: string

      if (injectedCdnFetch) {
        const attemptTimeout = AbortSignal.timeout(remainingMs)
        const combinedSignal = input.signal
          ? AbortSignal.any([input.signal, attemptTimeout])
          : attemptTimeout
        const res = await injectedCdnFetch(validatedHop.url.toString(), {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: ciphertextView,
          redirect: 'manual',
          signal: combinedSignal,
        })
        status = res.status
        errHeader = res.headers.get('x-error-message')?.trim() || ''
        encryptedParam = res.headers.get('x-encrypted-param')?.trim() || ''
        await res.body?.cancel().catch(() => {})
      } else {
        const rawTarget = rawCandidates[(attempt - 1) % rawCandidates.length]!
        const connectTarget = input.cdnUploadOptions?.connectAddressMapper
          ? input.cdnUploadOptions.connectAddressMapper(rawTarget.address, rawTarget.family, validatedHop.hostname)
          : rawTarget
        const pinnedRes = await executePinnedCdnPost(validatedHop, {
          body: ciphertextView,
          remainingMs,
          connectAddress: connectTarget.address,
          connectFamily: connectTarget.family,
          signal: input.signal,
        })
        status = pinnedRes.statusCode
        errHeader = pinnedRes.headers['x-error-message']?.trim() || ''
        encryptedParam = pinnedRes.headers['x-encrypted-param']?.trim() || ''
      }

      if (status >= 300 && status < 400) {
        throw new HttpError(
          400,
          'wechat_cdn_ssrf_blocked',
          `Blocked unexpected HTTP ${status} redirect from WeChat CDN upload`,
        )
      }
      if (status >= 400 && status < 500) {
        throw new HttpError(
          502,
          'wechat_cdn_upload_client_error',
          `WeChat CDN upload client error HTTP ${status}${errHeader ? `: ${errHeader}` : ''}`,
          { upstreamStatus: status },
        )
      }
      if (status !== 200) {
        throw new HttpError(
          502,
          'wechat_cdn_upload_server_error',
          `WeChat CDN upload failed with HTTP ${status}${errHeader ? `: ${errHeader}` : ''}`,
          { upstreamStatus: status },
        )
      }
      if (!encryptedParam) {
        throw new HttpError(
          502,
          'wechat_cdn_missing_encrypted_param',
          'WeChat CDN upload response missing x-encrypted-param header',
        )
      }

      downloadEncryptedQueryParam = encryptedParam
      break
    } catch (err) {
      lastError = err
      // Security blocks, 4xx client errors, caller aborts, and CDN timeouts NEVER retry
      // (retrying after a timeout multiplies stall latency when CDN is unresponsive).
      if (
        err instanceof HttpError &&
        (err.code === 'wechat_cdn_ssrf_blocked' ||
          err.code === 'wechat_cdn_upload_client_error' ||
          err.code === 'wechat_cdn_upload_aborted' ||
          err.code === 'wechat_cdn_upload_timeout')
      ) {
        throw err
      }
      if (attempt < maxRetries && retryDelayMs > 0) {
        await delay(retryDelayMs * attempt, undefined, { signal: input.signal }).catch(() => {})
      }
    }
  }

  if (!downloadEncryptedQueryParam) {
    if (lastError instanceof HttpError) throw lastError
    throw new HttpError(
      502,
      'wechat_cdn_upload_failed',
      `WeChat CDN upload failed after ${maxRetries} attempt(s)`,
    )
  }

  return {
    filekey,
    downloadEncryptedQueryParam,
    aesKeyHex,
    mediaAesKeyBase64: encodeWechatMediaAesKeyBase64(aesKeyHex),
    rawSize,
    ciphertextSize,
    rawFileMd5,
  }
}

/** Convenience wrapper uploading a verified raster image with `media_type: 1` (`IMAGE`). */
export function uploadWechatIlinkImage(
  input: Omit<UploadWechatIlinkFileInput, 'mediaType'>,
): Promise<UploadedWechatIlinkFile> {
  return uploadWechatIlinkFile({ ...input, mediaType: ILINK_UPLOAD_MEDIA_TYPE.IMAGE })
}

/**
 * Step 3 of outbound file delivery:
 * Sends a single native WeChat `FILE` message bubble (`type: 4`) via `POST /ilink/bot/sendmessage`
 * referencing the uploaded CDN media and the active conversation `context_token`.
 */
export async function sendWechatIlinkFileMessage(
  input: SendWechatIlinkFileMessageInput,
): Promise<IlinkSendMessageResult> {
  const clientId =
    input.clientId?.trim() || `xz_file_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  const data = await input.protocolClient.postJson<{ ret?: number; errcode?: number; errmsg?: string }>({
    pathAndQuery: '/ilink/bot/sendmessage',
    botToken: input.botToken,
    baseUrlOverride: input.baseUrlOverride,
    timeoutMs: input.timeoutMs ?? ILINK_DEFAULT_API_TIMEOUT_MS,
    signal: input.signal,
    body: {
      msg: {
        from_user_id: '',
        to_user_id: input.toUserId,
        client_id: clientId,
        message_type: 2,
        message_state: 2,
        item_list: [
          {
            type: ILINK_MESSAGE_ITEM_TYPE.FILE,
            file_item: {
              media: {
                encrypt_query_param: input.uploaded.downloadEncryptedQueryParam,
                aes_key: input.uploaded.mediaAesKeyBase64,
                encrypt_type: 1,
              },
              file_name: input.fileName,
              len: String(input.uploaded.rawSize),
            },
          },
        ],
        context_token: input.contextToken,
      },
      base_info: input.protocolClient.buildBaseInfo(),
    },
  })

  const ret = typeof data.ret === 'number' ? data.ret : 0
  const errcode = typeof data.errcode === 'number' ? data.errcode : undefined
  const staleToken = isStaleTokenResponse({ ret, errcode })
  const ok = ret === 0 && (errcode === undefined || errcode === 0)
  return {
    ok,
    ret,
    ...(errcode !== undefined ? { errcode } : {}),
    ...(typeof data.errmsg === 'string' && data.errmsg ? { errmsg: data.errmsg } : {}),
    staleToken,
  }
}

/**
 * Step 3 of outbound image/sticker delivery:
 * Sends a single native WeChat `IMAGE` bubble (`type: 2`) via `POST /ilink/bot/sendmessage`
 * matching `@tencent-weixin/openclaw-weixin@2.4.10` (`image_item.media.aes_key = base64(hex32)`,
 * `encrypt_type: 1`, `mid_size: ciphertextSize`).
 */
export async function sendWechatIlinkImageMessage(
  input: SendWechatIlinkImageMessageInput,
): Promise<IlinkSendMessageResult> {
  const clientId =
    input.clientId?.trim() || `xz_img_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  const data = await input.protocolClient.postJson<{ ret?: number; errcode?: number; errmsg?: string }>({
    pathAndQuery: '/ilink/bot/sendmessage',
    botToken: input.botToken,
    baseUrlOverride: input.baseUrlOverride,
    timeoutMs: input.timeoutMs ?? ILINK_DEFAULT_API_TIMEOUT_MS,
    signal: input.signal,
    body: {
      msg: {
        from_user_id: '',
        to_user_id: input.toUserId,
        client_id: clientId,
        message_type: 2,
        message_state: 2,
        item_list: [
          {
            type: ILINK_MESSAGE_ITEM_TYPE.IMAGE,
            image_item: {
              media: {
                encrypt_query_param: input.uploaded.downloadEncryptedQueryParam,
                aes_key: input.uploaded.mediaAesKeyBase64,
                encrypt_type: 1,
              },
              mid_size: input.uploaded.ciphertextSize,
            },
          },
        ],
        context_token: input.contextToken,
      },
      base_info: input.protocolClient.buildBaseInfo(),
    },
  })

  const ret = typeof data.ret === 'number' ? data.ret : 0
  const errcode = typeof data.errcode === 'number' ? data.errcode : undefined
  const staleToken = isStaleTokenResponse({ ret, errcode })
  const ok = ret === 0 && (errcode === undefined || errcode === 0)
  return {
    ok,
    ret,
    ...(errcode !== undefined ? { errcode } : {}),
    ...(typeof data.errmsg === 'string' && data.errmsg ? { errmsg: data.errmsg } : {}),
    staleToken,
  }
}
