// Empirical Tencent WeChat ClawBot iLink Wire Protocol Client (`wechat-ilink-protocol.ts`).
// Grounded on live HTTP probes & `@tencent-weixin/openclaw-weixin@2.4.10`:
// - Required headers: `iLink-App-Id: bot`, `iLink-App-ClientVersion: 132106`,
//   `AuthorizationType: ilink_bot_token`, `X-WECHAT-UIN: base64(uint32)`.
// - Parses JSON from text regardless of `application/octet-stream` response MIME.
// - NEVER sets manual `Content-Length` on Node 24 undici `fetch()`.
// - Pre-quotes bare uint64 `message_id`/`msg_id`/`svr_id` via string-aware JSON scanner BEFORE `JSON.parse()`.
// - Strictly allowlists `redirect_host` / `baseurl` to `https://*.weixin.qq.com` & `https://*.qq.com`.
import { randomBytes, randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import type {
  WechatIlinkQrRawStatus,
  WechatQrUxStatus,
} from '../../../../../packages/container-protocol/src/external-ingest.ts'
import { HttpError } from '../../errors.ts'

export const DEFAULT_ILINK_BASE_URL = 'https://ilinkai.weixin.qq.com'
export const DEFAULT_ILINK_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com'
export const ILINK_APP_ID = 'bot'
export const ILINK_CHANNEL_VERSION = '2.4.10'
export const ILINK_CLIENT_VERSION = '132106' // ((2 & 0xff) << 16) | ((4 & 0xff) << 8) | (10 & 0xff)
export const ILINK_BOT_AGENT = 'XuZhang/1.0.0'
export const ILINK_STALE_TOKEN_ERRCODE = -14
export const ILINK_DEFAULT_GETUPDATES_TIMEOUT_MS = 35_000
export const ILINK_DEFAULT_QR_STATUS_TIMEOUT_MS = 35_000
export const ILINK_DEFAULT_API_TIMEOUT_MS = 15_000
export const ILINK_MAX_JSON_RESPONSE_BYTES = 4 * 1024 * 1024 // 4 MiB hard upstream OOM cap

export const ILINK_MESSAGE_ITEM_TYPE = Object.freeze({
  TEXT: 1,
  IMAGE: 2,
  VOICE: 3,
  FILE: 4,
  VIDEO: 5,
})

const STRICT_DNS_HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/

const UINT64_JSON_KEYS = new Set(['message_id', 'msg_id', 'svr_id'])

const VALID_RAW_QR_STATUSES = new Set<WechatIlinkQrRawStatus>([
  'wait',
  'scaned',
  'scaned_but_redirect',
  'need_verifycode',
  'verify_code_blocked',
  'binded_redirect',
  'expired',
  'confirmed',
])

// ---- Wire Types ------------------------------------------------------------------------------------------

export interface IlinkBaseInfo {
  channel_version: string
  bot_agent: string
}

export interface IlinkGetBotQrcodeResponse {
  ret?: number
  errcode?: number
  errmsg?: string
  qrcode?: string
  qrcode_img_content?: string
}

export interface IlinkQrStatusApiResponse {
  ret?: number
  errcode?: number
  errmsg?: string
  status: WechatIlinkQrRawStatus
  bot_token?: string
  ilink_bot_id?: string
  baseurl?: string
  ilink_user_id?: string
  redirect_host?: string
}

export interface IlinkMediaRef {
  full_url?: string
  encrypt_query_param?: string
  encrypted_query_param?: string
  aes_key?: string
  encrypt_type?: number
}

export interface IlinkRefMessage {
  message_item?: IlinkMessageItem
  title?: string
}

export interface IlinkMessageItem {
  type: number
  text_item?: { text?: string }
  image_item?: {
    aeskey?: string
    media?: IlinkMediaRef
    mid_size?: number
    hd_size?: number
    url?: string
  }
  voice_item?: {
    text?: string
    encode_type?: number
    playtime?: number
    media?: IlinkMediaRef
  }
  file_item?: {
    file_name?: string
    len?: string | number
    media?: IlinkMediaRef
  }
  video_item?: {
    media?: IlinkMediaRef
    video_size?: number
    play_length?: number
  }
  ref_msg?: IlinkRefMessage
}

export interface IlinkWeixinMessage {
  seq?: number
  message_id?: string
  msg_id?: string
  svr_id?: string
  from_user_id?: string
  to_user_id?: string
  client_id?: string
  create_time_ms?: number
  message_type?: number
  message_state?: number
  context_token?: string
  item_list?: IlinkMessageItem[]
}

export interface IlinkGetUpdatesResponse {
  ret?: number
  errcode?: number
  errmsg?: string
  msgs?: IlinkWeixinMessage[]
  get_updates_buf?: string
  longpolling_timeout_ms?: number
}

export interface IlinkSendMessageResult {
  ok: boolean
  ret: number
  errcode?: number
  errmsg?: string
  staleToken: boolean
}

export interface WechatIlinkProtocolClientOptions {
  baseUrl?: string
  skRouteTag?: string | null
  channelVersion?: string
  clientVersion?: string
  botAgent?: string
  maxResponseBytes?: number
  fetchImpl?: typeof fetch
  /**
   * Test-only allowlist of extra origins (e.g. local fake HTTP servers in unit tests).
   * NEVER populated by production runtime config or user requests.
   */
  allowedOriginsForTest?: ReadonlySet<string>
}

// ---- Lossless Uint64 String-Aware JSON Scanner -----------------------------------------------------------

function isJsonWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n'
}

/**
 * Pre-quotes bare integer values of `"message_id"`, `"msg_id"`, and `"svr_id"` JSON properties
 * BEFORE `JSON.parse()` so 64-bit unsigned integer IDs (> `Number.MAX_SAFE_INTEGER`) NEVER lose
 * precision, while strictly ignoring occurrences inside JSON string literals.
 */
export function preQuoteUint64JsonFields(rawText: string): string {
  const len = rawText.length
  let out = ''
  let i = 0

  while (i < len) {
    const ch = rawText[i]!
    if (ch !== '"') {
      out += ch
      i += 1
      continue
    }

    // Scan JSON string literal verbatim (handling backslash escapes).
    const strStart = i
    i += 1
    while (i < len) {
      const c = rawText[i]!
      if (c === '\\') {
        i += 2
        continue
      }
      if (c === '"') {
        i += 1
        break
      }
      i += 1
    }
    const strToken = rawText.slice(strStart, i)
    out += strToken

    // Determine whether this string literal is an object key matching UINT64_JSON_KEYS.
    if (strToken.length < 4 || strToken.length > 24) continue
    const rawKey = strToken.slice(1, -1)
    if (!UINT64_JSON_KEYS.has(rawKey)) continue

    // Peek ahead past optional whitespace for `:`.
    let j = i
    while (j < len && isJsonWhitespace(rawText[j]!)) j += 1
    if (j >= len || rawText[j] !== ':') continue

    j += 1 // consume `:`
    while (j < len && isJsonWhitespace(rawText[j]!)) j += 1
    if (j >= len) continue

    // Check if value starts with an unquoted integer (`0-9` or `-` followed by `0-9`).
    let numEnd = j
    if (rawText[numEnd] === '-' && numEnd + 1 < len && rawText[numEnd + 1]! >= '0' && rawText[numEnd + 1]! <= '9') {
      numEnd += 1
    }
    const digitStart = numEnd
    while (numEnd < len && rawText[numEnd]! >= '0' && rawText[numEnd]! <= '9') {
      numEnd += 1
    }
    if (numEnd === digitStart) continue

    // Leave floating-point / scientific numbers untouched (only wrap pure integer literals).
    const after = numEnd < len ? rawText[numEnd] : ''
    if (after === '.' || after === 'e' || after === 'E') continue

    // Emit `: ` separator and the quoted integer string, advancing `i` past the integer literal.
    out += rawText.slice(i, j)
    out += `"${rawText.slice(j, numEnd)}"`
    i = numEnd
  }

  return out
}

/** Parses iLink JSON response text with lossless uint64 preservation for message IDs. */
export function parseWeixinApiJson<T = Record<string, unknown>>(rawText: string): T {
  const trimmed = String(rawText ?? '').trim()
  if (!trimmed) {
    return {} as T
  }
  const preQuoted = preQuoteUint64JsonFields(trimmed)
  try {
    return JSON.parse(preQuoted) as T
  } catch {
    throw new HttpError(502, 'wechat_ilink_invalid_json', 'WeChat iLink upstream returned malformed JSON')
  }
}

// ---- Strict Host Allowlist (SSRF Defense) ----------------------------------------------------------------

/** Returns true ONLY for valid subdomains of `weixin.qq.com` (rejects `evil-weixin.qq.com`, bare `weixin.qq.com`, arbitrary `*.qq.com`, IPs). */
export function isAllowedWechatIlinkHost(rawHost: string): boolean {
  const host = String(rawHost ?? '').trim().toLowerCase()
  if (!host || host.length > 253) return false
  if (isIP(host) !== 0) return false
  if (!STRICT_DNS_HOSTNAME_RE.test(host)) return false
  return host.endsWith('.weixin.qq.com')
}

/**
 * Validates a Tencent `redirect_host` value (from `scaned_but_redirect`) and returns `https://<host>`.
 * Rejects any SSRF/internal/non-Tencent host, scheme smuggling, embedded credentials, paths, or custom ports.
 */
export function resolveValidatedRedirectBaseUrl(
  rawRedirectHost: string | undefined | null,
  allowedOriginsForTest?: ReadonlySet<string>,
): string {
  const trimmed = String(rawRedirectHost ?? '').trim()
  if (!trimmed || /[\s/?#\\@\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new HttpError(
      400,
      'wechat_ilink_redirect_blocked',
      'Blocked invalid or unsafe WeChat redirect host',
    )
  }

  // Test-only bypass for explicitly registered local fake HTTP servers (never enabled in production).
  if (allowedOriginsForTest && allowedOriginsForTest.size > 0) {
    for (const candidate of [`http://${trimmed}`, `https://${trimmed}`]) {
      try {
        const parsedTest = new URL(candidate)
        if (allowedOriginsForTest.has(parsedTest.origin) && parsedTest.pathname === '/') {
          return parsedTest.origin
        }
      } catch {
        // continue to strict validation
      }
    }
  }

  let parsed: URL
  try {
    parsed = new URL(`https://${trimmed}`)
  } catch {
    throw new HttpError(
      400,
      'wechat_ilink_redirect_blocked',
      'Blocked malformed WeChat redirect host',
    )
  }

  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== '/' ||
    parsed.search ||
    parsed.hash ||
    (parsed.port && parsed.port !== '443') ||
    !isAllowedWechatIlinkHost(parsed.hostname)
  ) {
    throw new HttpError(
      400,
      'wechat_ilink_redirect_blocked',
      'Blocked non-allowlisted WeChat redirect host',
    )
  }

  return `https://${parsed.hostname.toLowerCase()}`
}

/** Validates an explicit `baseurl` (e.g. from `confirmed` payload) against strict Tencent allowlist. */
export function validateWechatIlinkBaseUrl(
  rawBaseUrl: string | undefined | null,
  allowedOriginsForTest?: ReadonlySet<string>,
): string {
  const trimmed = String(rawBaseUrl ?? '').trim().replace(/\/+$/, '')
  if (!trimmed) {
    throw new HttpError(400, 'wechat_ilink_invalid_baseurl', 'Empty WeChat iLink base URL')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new HttpError(400, 'wechat_ilink_invalid_baseurl', 'Malformed WeChat iLink base URL')
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new HttpError(400, 'wechat_ilink_invalid_baseurl', 'Unsafe WeChat iLink base URL')
  }
  if (allowedOriginsForTest && allowedOriginsForTest.has(parsed.origin)) {
    return `${parsed.origin}${parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '')}`
  }
  if (
    parsed.protocol !== 'https:' ||
    (parsed.port && parsed.port !== '443') ||
    !isAllowedWechatIlinkHost(parsed.hostname)
  ) {
    throw new HttpError(
      400,
      'wechat_ilink_redirect_blocked',
      'Blocked non-allowlisted WeChat iLink base URL',
    )
  }
  return `${parsed.origin}${parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '')}`
}

// ---- Header & Status Helpers -----------------------------------------------------------------------------

export function generateWechatUinHeader(): string {
  const uin = randomBytes(4).readUInt32BE(0)
  return Buffer.from(String(uin), 'utf8').toString('base64')
}

export function isStaleTokenResponse(resp: { ret?: number; errcode?: number } | null | undefined): boolean {
  if (!resp) return false
  return resp.errcode === ILINK_STALE_TOKEN_ERRCODE || resp.ret === ILINK_STALE_TOKEN_ERRCODE
}

export function normalizeWechatQrRawStatus(raw: unknown): WechatIlinkQrRawStatus {
  const str = String(raw ?? '').trim() as WechatIlinkQrRawStatus
  if (VALID_RAW_QR_STATUSES.has(str)) {
    return str
  }
  return 'wait'
}

export function mapRawQrStatusToUxStatus(rawStatus: WechatIlinkQrRawStatus): WechatQrUxStatus {
  switch (rawStatus) {
    case 'wait':
      return 'waiting'
    case 'scaned':
    case 'scaned_but_redirect':
      return 'scanned'
    case 'need_verifycode':
      return 'needs_verify_code'
    case 'verify_code_blocked':
      return 'blocked'
    case 'expired':
      return 'expired'
    case 'confirmed':
    case 'binded_redirect':
      return 'confirmed'
  }
}

export function isAbortOrTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { name?: unknown; code?: unknown; cause?: unknown }
  const name = typeof e.name === 'string' ? e.name : ''
  const code = typeof e.code === 'string' ? e.code : ''
  if (
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    code === 'ABORT_ERR' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT'
  ) {
    return true
  }
  if (e.cause && e.cause !== err) {
    return isAbortOrTimeoutError(e.cause)
  }
  return false
}

// ---- iLink HTTP Wire Client ------------------------------------------------------------------------------

export class WechatIlinkProtocolClient {
  readonly baseUrl: string
  readonly skRouteTag: string | null
  readonly channelVersion: string
  readonly clientVersion: string
  readonly botAgent: string
  readonly maxResponseBytes: number
  readonly allowedOriginsForTest?: ReadonlySet<string>
  readonly fetchImpl: typeof fetch

  constructor(options: WechatIlinkProtocolClientOptions = {}) {
    this.allowedOriginsForTest = options.allowedOriginsForTest
    this.baseUrl = (options.baseUrl?.trim() || DEFAULT_ILINK_BASE_URL).replace(/\/+$/, '')
    this.skRouteTag = options.skRouteTag?.trim() || null
    this.channelVersion = options.channelVersion?.trim() || ILINK_CHANNEL_VERSION
    this.clientVersion = options.clientVersion?.trim() || ILINK_CLIENT_VERSION
    this.botAgent = options.botAgent?.trim() || ILINK_BOT_AGENT
    this.maxResponseBytes = Math.max(
      1_024,
      Math.floor(options.maxResponseBytes ?? ILINK_MAX_JSON_RESPONSE_BYTES),
    )
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
  }

  buildBaseInfo(): IlinkBaseInfo {
    return {
      channel_version: this.channelVersion,
      bot_agent: this.botAgent,
    }
  }

  /**
   * Builds required iLink wire headers.
   * CRITICAL: NEVER sets manual `Content-Length` (Node 24 undici rejects manual Content-Length!).
   */
  buildHeaders(options: { method: 'GET' | 'POST'; botToken?: string }): Record<string, string> {
    const headers: Record<string, string> = {
      'iLink-App-Id': ILINK_APP_ID,
      'iLink-App-ClientVersion': this.clientVersion,
      AuthorizationType: 'ilink_bot_token',
      'X-WECHAT-UIN': generateWechatUinHeader(),
    }
    if (options.method === 'POST') {
      headers['Content-Type'] = 'application/json'
    }
    if (options.botToken) {
      headers.Authorization = `Bearer ${options.botToken}`
    }
    if (this.skRouteTag) {
      headers.SKRouteTag = this.skRouteTag
    }
    return headers
  }

  resolveRedirectBaseUrl(redirectHost: string | undefined | null): string {
    return resolveValidatedRedirectBaseUrl(redirectHost, this.allowedOriginsForTest)
  }

  validateBaseUrl(candidateBaseUrl: string | undefined | null): string {
    return validateWechatIlinkBaseUrl(candidateBaseUrl, this.allowedOriginsForTest)
  }

  private resolveTargetBase(override?: string | null): string {
    if (!override || !override.trim()) return this.baseUrl
    return this.validateBaseUrl(override)
  }

  private async requestJson<T>(input: {
    method: 'GET' | 'POST'
    pathAndQuery: string
    baseUrlOverride?: string | null
    botToken?: string
    body?: Record<string, unknown>
    timeoutMs: number
    signal?: AbortSignal
  }): Promise<{ status: number; data: T }> {
    const targetBase = this.resolveTargetBase(input.baseUrlOverride)
    const url = `${targetBase}${input.pathAndQuery.startsWith('/') ? '' : '/'}${input.pathAndQuery}`
    const headers = this.buildHeaders({ method: input.method, botToken: input.botToken })

    const timeoutSignal = AbortSignal.timeout(Math.max(100, Math.floor(input.timeoutMs)))
    const combinedSignal = input.signal
      ? AbortSignal.any([input.signal, timeoutSignal])
      : timeoutSignal

    const response = await this.fetchImpl(url, {
      method: input.method,
      headers,
      redirect: 'manual',
      ...(input.method === 'POST' ? { body: JSON.stringify(input.body ?? {}) } : {}),
      signal: combinedSignal,
    })

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {})
      throw new HttpError(400, 'wechat_ilink_redirect_blocked', `Blocked unexpected HTTP ${response.status} redirect from WeChat iLink upstream`)
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      if (response.status === 524) return { status: 524, data: {} as T }
      throw new HttpError(502, 'wechat_ilink_upstream_http_error', `WeChat iLink upstream returned HTTP ${response.status}`, { upstreamStatus: response.status })
    }
    const declaredLen = Number(response.headers.get('content-length') ?? '')
    if (Number.isFinite(declaredLen) && declaredLen > this.maxResponseBytes) {
      await response.body?.cancel().catch(() => {})
      throw new HttpError(502, 'wechat_ilink_response_too_large', `WeChat iLink response exceeds maximum allowed size (${this.maxResponseBytes} bytes)`)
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
          if (totalBytes > this.maxResponseBytes) {
            await reader.cancel().catch(() => {})
            throw new HttpError(502, 'wechat_ilink_response_too_large', `WeChat iLink response exceeded maximum allowed size (${this.maxResponseBytes} bytes)`)
          }
          chunks.push(value)
        }
      } finally {
        reader.releaseLock()
      }
      rawText = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8')
    } else {
      rawText = await response.text()
      if (Buffer.byteLength(rawText, 'utf8') > this.maxResponseBytes) {
        throw new HttpError(502, 'wechat_ilink_response_too_large', `WeChat iLink response exceeded maximum allowed size (${this.maxResponseBytes} bytes)`)
      }
    }
    return { status: response.status, data: parseWeixinApiJson<T>(rawText) }
  }

  /** Bounded, redirect-blocking JSON POST helper shared by upload & typing sub-clients. */
  async postJson<T = Record<string, unknown>>(input: {
    pathAndQuery: string
    botToken?: string
    body?: Record<string, unknown>
    baseUrlOverride?: string | null
    timeoutMs?: number
    signal?: AbortSignal
  }): Promise<T> {
    const { data } = await this.requestJson<T>({
      method: 'POST',
      pathAndQuery: input.pathAndQuery,
      baseUrlOverride: input.baseUrlOverride,
      botToken: input.botToken,
      body: input.body ?? {},
      timeoutMs: input.timeoutMs ?? ILINK_DEFAULT_API_TIMEOUT_MS,
      signal: input.signal,
    })
    return data
  }

  /** Step 1: `POST /ilink/bot/get_bot_qrcode?bot_type=3` (or `GET`) */
  async getBotQrcode(options: {
    botType?: number
    localTokenList?: string[]
    method?: 'POST' | 'GET'
    timeoutMs?: number
    signal?: AbortSignal
  } = {}): Promise<{ qrcode: string; qrcodeImgContent: string }> {
    const botType = options.botType ?? 3
    const method = options.method ?? 'POST'
    const { data } = await this.requestJson<IlinkGetBotQrcodeResponse>({
      method,
      pathAndQuery: `/ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(String(botType))}`,
      ...(method === 'POST' ? { body: { local_token_list: options.localTokenList ?? [] } } : {}),
      timeoutMs: options.timeoutMs ?? ILINK_DEFAULT_API_TIMEOUT_MS,
      signal: options.signal,
    })

    if (
      (data.ret !== undefined && data.ret !== 0) ||
      (data.errcode !== undefined && data.errcode !== 0)
    ) {
      throw new HttpError(
        502,
        'wechat_ilink_qr_start_failed',
        'Failed to generate WeChat QR code from upstream',
        { upstreamRet: data.ret ?? data.errcode },
      )
    }
    const qrcode = typeof data.qrcode === 'string' ? data.qrcode.trim() : ''
    const qrcodeImgContent =
      typeof data.qrcode_img_content === 'string' ? data.qrcode_img_content.trim() : ''
    if (!qrcode || !qrcodeImgContent) {
      throw new HttpError(
        502,
        'wechat_ilink_qr_missing_fields',
        'WeChat iLink upstream did not return a valid QR ticket',
      )
    }
    return { qrcode, qrcodeImgContent }
  }

  /** Step 2: `GET /ilink/bot/get_qrcode_status?qrcode=<qr>[&verify_code=<code>]` (~30s server hold) */
  async getQrcodeStatus(input: {
    qrcode: string
    verifyCode?: string
    baseUrlOverride?: string | null
    timeoutMs?: number
    signal?: AbortSignal
  }): Promise<IlinkQrStatusApiResponse> {
    const params = new URLSearchParams({ qrcode: input.qrcode })
    if (input.verifyCode && input.verifyCode.trim()) {
      params.set('verify_code', input.verifyCode.trim())
    }
    try {
      const { status, data } = await this.requestJson<Partial<IlinkQrStatusApiResponse>>({
        method: 'GET',
        pathAndQuery: `/ilink/bot/get_qrcode_status?${params.toString()}`,
        baseUrlOverride: input.baseUrlOverride,
        timeoutMs: input.timeoutMs ?? ILINK_DEFAULT_QR_STATUS_TIMEOUT_MS,
        signal: input.signal,
      })
      if (status === 524) {
        return { ret: 0, status: 'wait' }
      }
      return {
        ...data,
        status: normalizeWechatQrRawStatus(data.status),
      }
    } catch (err) {
      // Caller abort (modal closed) propagates; internal long-poll timeout cleanly maps to `'wait'`.
      if (input.signal?.aborted) throw err
      if (isAbortOrTimeoutError(err)) {
        return { ret: 0, status: 'wait' }
      }
      throw err
    }
  }

  /** Step 3a/3b: Best-effort online/offline presence notifications. */
  async notifyStart(
    botToken: string,
    baseUrlOverride?: string | null,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      await this.requestJson({
        method: 'POST',
        pathAndQuery: '/ilink/bot/msg/notifystart',
        baseUrlOverride,
        botToken,
        body: { base_info: this.buildBaseInfo() },
        timeoutMs: 5_000,
        signal,
      })
    } catch {
      // Presence notification is strictly best-effort
    }
  }

  async notifyStop(
    botToken: string,
    baseUrlOverride?: string | null,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      await this.requestJson({
        method: 'POST',
        pathAndQuery: '/ilink/bot/msg/notifystop',
        baseUrlOverride,
        botToken,
        body: { base_info: this.buildBaseInfo() },
        timeoutMs: 1_800,
        signal,
      })
    } catch {
      // Presence notification is strictly best-effort
    }
  }

  /** Step 4: `POST /ilink/bot/getupdates` (35s long-poll with opaque `get_updates_buf` + `AbortSignal`). */
  async getUpdates(input: {
    botToken: string
    getUpdatesBuf: string
    baseUrlOverride?: string | null
    timeoutMs?: number
    signal?: AbortSignal
  }): Promise<IlinkGetUpdatesResponse> {
    try {
      const { status, data } = await this.requestJson<IlinkGetUpdatesResponse>({
        method: 'POST',
        pathAndQuery: '/ilink/bot/getupdates',
        baseUrlOverride: input.baseUrlOverride,
        botToken: input.botToken,
        body: {
          get_updates_buf: input.getUpdatesBuf,
          base_info: this.buildBaseInfo(),
        },
        timeoutMs: input.timeoutMs ?? ILINK_DEFAULT_GETUPDATES_TIMEOUT_MS,
        signal: input.signal,
      })
      if (status === 524) {
        return { ret: 0, msgs: [], get_updates_buf: input.getUpdatesBuf }
      }
      return data
    } catch (err) {
      if (input.signal?.aborted) throw err
      if (isAbortOrTimeoutError(err)) {
        return { ret: 0, msgs: [], get_updates_buf: input.getUpdatesBuf }
      }
      throw err
    }
  }

  /** Step 5: `POST /ilink/bot/sendmessage` (plain-text receipt echoing fresh `context_token`). */
  async sendMessage(input: {
    botToken: string
    toUserId: string
    text: string
    contextToken: string
    clientId?: string
    baseUrlOverride?: string | null
    timeoutMs?: number
    signal?: AbortSignal
  }): Promise<IlinkSendMessageResult> {
    const clientId = input.clientId?.trim() || `xz_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const { data } = await this.requestJson<{ ret?: number; errcode?: number; errmsg?: string }>({
      method: 'POST',
      pathAndQuery: '/ilink/bot/sendmessage',
      baseUrlOverride: input.baseUrlOverride,
      botToken: input.botToken,
      body: {
        msg: {
          from_user_id: '',
          to_user_id: input.toUserId,
          client_id: clientId,
          message_type: 2,
          message_state: 2,
          item_list: [{ type: ILINK_MESSAGE_ITEM_TYPE.TEXT, text_item: { text: input.text } }],
          context_token: input.contextToken,
        },
        base_info: this.buildBaseInfo(),
      },
      timeoutMs: input.timeoutMs ?? ILINK_DEFAULT_API_TIMEOUT_MS,
      signal: input.signal,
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
}
