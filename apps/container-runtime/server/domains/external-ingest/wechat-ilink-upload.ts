// Empirical Tencent WeChat ClawBot iLink Outbound File Attachment Upload & Send Client.
// Wire contract empirically verified byte-for-byte against `@tencent-weixin/openclaw-weixin@2.4.10`:
// 1. `POST /ilink/bot/getuploadurl`:
//    - Request: `{ filekey, media_type: 3 (FILE), to_user_id, rawsize, rawfilemd5, filesize,
//      no_need_thumb: true, aeskey: <32-char lowercase hex>, base_info }`
//    - Response: `{ upload_full_url?, upload_param?, thumb_upload_param?, ret?, errcode?, errmsg? }`
// 2. AES-128-ECB + PKCS#7 encryption (`filesize === Math.ceil((rawsize + 1) / 16) * 16`):
//    - `POST` encrypted ciphertext (`Content-Type: application/octet-stream`, NEVER manual `Content-Length`)
//      to `upload_full_url` (or `${cdnBaseUrl}/c2c/upload?encrypted_query_param=...&filekey=...`)
//    - Response `200` header `x-encrypted-param` becomes `file_item.media.encrypt_query_param`.
// 3. `POST /ilink/bot/sendmessage`:
//    - Separate call per message item (text caption first if present, then each FILE bubble)
//    - `item_list: [{ type: 4, file_item: { media: { encrypt_query_param, aes_key: base64(32-char-ascii-hex),
//      encrypt_type: 1 }, file_name, len: String(rawsize) } }]`
// 4. Hard SSRF Defense: CDN upload URL strictly allowlisted to `https://` `*.weixin.qq.com` / `*.qpic.cn`
//    (blocks IP literals, `http://`, userinfo, non-443 ports, non-public DNS targets, and 3xx redirects).
import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { EXTERNAL_INGEST_DEFAULTS } from '../../../../../packages/container-protocol/src/external-ingest.ts'
import { HttpError } from '../../errors.ts'
import { validateAndResolveUrlHop, type SsrfLookupFn } from './ssrf-fetch.ts'
import { isAllowedWechatCdnHost } from './wechat-ilink-cdn.ts'
import {
  DEFAULT_ILINK_CDN_BASE_URL,
  ILINK_DEFAULT_API_TIMEOUT_MS,
  ILINK_MESSAGE_ITEM_TYPE,
  isStaleTokenResponse,
  parseWeixinApiJson,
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
export const WECHAT_OUTBOUND_CDN_MAX_RETRIES = 3

const ALLOWED_HTTPS_PORTS = new Set([443])
const HEX_32_RE = /^[a-f0-9]{32}$/i
const CONTROL_OR_WS_RE = /[\u0000-\u001f\u007f\s]/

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
  baseUrlOverride?: string | null
  cdnBaseUrl?: string | null
  maxBytes?: number
  timeoutMs?: number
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
): Promise<string> {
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
    return parsed.toString()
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

  // DNS-rebinding & internal-IP defense-in-depth (verifies every resolved A/AAAA record is public)
  try {
    await validateAndResolveUrlHop(parsed.toString(), {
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

  return parsed.toString()
}

// ---- Bounded JSON Helper Sharing `WechatIlinkProtocolClient` --------------------------------------------

async function postIlinkJson<T>(input: {
  protocolClient: WechatIlinkProtocolClient
  pathAndQuery: string
  botToken: string
  body: Record<string, unknown>
  baseUrlOverride?: string | null
  timeoutMs: number
  signal?: AbortSignal
}): Promise<T> {
  const base =
    input.baseUrlOverride && input.baseUrlOverride.trim()
      ? input.protocolClient.validateBaseUrl(input.baseUrlOverride)
      : input.protocolClient.baseUrl
  const url = `${base}${input.pathAndQuery.startsWith('/') ? '' : '/'}${input.pathAndQuery}`
  const headers = input.protocolClient.buildHeaders({ method: 'POST', botToken: input.botToken })

  const timeoutSignal = AbortSignal.timeout(Math.max(100, Math.floor(input.timeoutMs)))
  const combinedSignal = input.signal
    ? AbortSignal.any([input.signal, timeoutSignal])
    : timeoutSignal

  const response = await input.protocolClient.fetchImpl(url, {
    method: 'POST',
    headers,
    redirect: 'manual',
    body: JSON.stringify(input.body),
    signal: combinedSignal,
  })

  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {})
    throw new HttpError(
      400,
      'wechat_ilink_redirect_blocked',
      `Blocked unexpected HTTP ${response.status} redirect from WeChat iLink upstream`,
    )
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new HttpError(
      502,
      'wechat_ilink_upstream_http_error',
      `WeChat iLink upstream returned HTTP ${response.status}`,
      { upstreamStatus: response.status },
    )
  }

  const maxBytes = input.protocolClient.maxResponseBytes
  const declaredLen = Number(response.headers.get('content-length') ?? '')
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    await response.body?.cancel().catch(() => {})
    throw new HttpError(
      502,
      'wechat_ilink_response_too_large',
      `WeChat iLink response exceeds maximum allowed size (${maxBytes} bytes)`,
    )
  }

  let rawText: string
  if (response.body) {
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let totalBytes = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        totalBytes += value.byteLength
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new HttpError(
            502,
            'wechat_ilink_response_too_large',
            `WeChat iLink response exceeded maximum allowed size (${maxBytes} bytes)`,
          )
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    rawText = Buffer.concat(
      chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)),
    ).toString('utf8')
  } else {
    rawText = await response.text()
    if (Buffer.byteLength(rawText, 'utf8') > maxBytes) {
      throw new HttpError(
        502,
        'wechat_ilink_response_too_large',
        `WeChat iLink response exceeded maximum allowed size (${maxBytes} bytes)`,
      )
    }
  }

  return parseWeixinApiJson<T>(rawText)
}

// ---- Outbound Upload & File-Message Wire Operations ------------------------------------------------------

/**
 * Step 1 + 2 of outbound file delivery:
 * Encrypts `plaintext` with a fresh 16-byte AES-128-ECB key, calls `POST /ilink/bot/getuploadurl`
 * (`media_type: 3`), strictly validates the returned CDN upload URL against the Tencent CDN SSRF
 * allowlist, and uploads the ciphertext (`POST`, `application/octet-stream`, no manual `Content-Length`)
 * with up to 3 retries on transient 5xx/network errors.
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

  const timeoutMs = Math.max(500, Math.floor(input.timeoutMs ?? WECHAT_OUTBOUND_UPLOAD_TIMEOUT_MS))
  const rawFileMd5 = createHash('md5').update(input.plaintext).digest('hex')
  const filekey = randomBytes(16).toString('hex')
  const aesKeyRaw = randomBytes(16)
  const aesKeyHex = aesKeyRaw.toString('hex')
  const ciphertext = encryptWechatAes128Ecb(input.plaintext, aesKeyRaw)
  const ciphertextSize = ciphertext.byteLength

  // 1. Request pre-signed CDN upload URL from iLink
  const uploadUrlResp = await postIlinkJson<IlinkGetUploadUrlResponse>({
    protocolClient: input.protocolClient,
    pathAndQuery: '/ilink/bot/getuploadurl',
    botToken: input.botToken,
    baseUrlOverride: input.baseUrlOverride,
    timeoutMs: Math.min(timeoutMs, ILINK_DEFAULT_API_TIMEOUT_MS),
    signal: input.signal,
    body: {
      filekey,
      media_type: ILINK_UPLOAD_MEDIA_TYPE.FILE,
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
  const validatedUploadUrl = await validateWechatCdnUploadUrl(candidateUploadUrl, {
    allowedOriginsForTest,
    lookupFn: input.cdnUploadOptions?.lookupFn,
    timeoutMs,
  })

  // 2. Upload AES-128-ECB ciphertext to Tencent CDN (NEVER set manual Content-Length!)
  const cdnFetch = input.cdnUploadOptions?.fetchImpl ?? input.protocolClient.fetchImpl
  const maxRetries = Math.max(
    1,
    Math.min(5, Math.floor(input.cdnUploadOptions?.maxRetries ?? WECHAT_OUTBOUND_CDN_MAX_RETRIES)),
  )
  const retryDelayMs = Math.max(0, Math.floor(input.cdnUploadOptions?.retryDelayMs ?? 150))

  let downloadEncryptedQueryParam = ''
  let lastError: unknown
  const uploadDeadlineMs = Date.now() + timeoutMs

  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    if (input.signal?.aborted) {
      throw new HttpError(499, 'wechat_cdn_upload_aborted', 'WeChat CDN upload aborted')
    }
    const remainingMs = uploadDeadlineMs - Date.now()
    if (remainingMs <= 0) {
      lastError = new HttpError(504, 'wechat_cdn_upload_timeout', 'WeChat CDN upload timed out')
      break
    }
    const attemptTimeout = AbortSignal.timeout(remainingMs)
    const combinedSignal = input.signal
      ? AbortSignal.any([input.signal, attemptTimeout])
      : attemptTimeout

    try {
      const res = await cdnFetch(validatedUploadUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(ciphertext),
        redirect: 'manual',
        signal: combinedSignal,
      })

      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => {})
        throw new HttpError(
          400,
          'wechat_cdn_ssrf_blocked',
          `Blocked unexpected HTTP ${res.status} redirect from WeChat CDN upload`,
        )
      }

      if (res.status >= 400 && res.status < 500) {
        const errHeader = res.headers.get('x-error-message')?.trim() || ''
        await res.body?.cancel().catch(() => {})
        throw new HttpError(
          502,
          'wechat_cdn_upload_client_error',
          `WeChat CDN upload client error HTTP ${res.status}${errHeader ? `: ${errHeader}` : ''}`,
          { upstreamStatus: res.status },
        )
      }

      if (res.status !== 200) {
        const errHeader = res.headers.get('x-error-message')?.trim() || ''
        await res.body?.cancel().catch(() => {})
        throw new HttpError(
          502,
          'wechat_cdn_upload_server_error',
          `WeChat CDN upload failed with HTTP ${res.status}${errHeader ? `: ${errHeader}` : ''}`,
          { upstreamStatus: res.status },
        )
      }

      const encryptedParam = res.headers.get('x-encrypted-param')?.trim() || ''
      await res.body?.cancel().catch(() => {})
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
      // Security blocks, 4xx client errors, and caller aborts NEVER retry.
      if (
        err instanceof HttpError &&
        (err.code === 'wechat_cdn_ssrf_blocked' ||
          err.code === 'wechat_cdn_upload_client_error' ||
          err.code === 'wechat_cdn_upload_aborted')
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
  const data = await postIlinkJson<{ ret?: number; errcode?: number; errmsg?: string }>({
    protocolClient: input.protocolClient,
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
