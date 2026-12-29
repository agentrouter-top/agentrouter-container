// Empirical Tencent WeChat ClawBot iLink Wire Protocol Client (`wechat-ilink-protocol.ts`).
// Uses zero-dep IPv4-first Node HTTP/HTTPS transport (`autoSelectFamily: false`) by default
// while preserving explicit `fetchImpl` injection for unit tests.
import { randomUUID } from 'node:crypto'
import type { WechatIlinkQrRawStatus } from '../../../../../packages/container-protocol/src/external-ingest.ts'
import { HttpError } from '../../errors.ts'
import {
  executeIlinkFetchRequest,
  executeIlinkNodeHttpRequest,
  type IlinkNodeTransportHooks,
} from './wechat-ilink-http-transport.ts'
import {
  DEFAULT_ILINK_BASE_URL,
  ILINK_APP_ID,
  ILINK_BOT_AGENT,
  ILINK_CHANNEL_VERSION,
  ILINK_CLIENT_VERSION,
  ILINK_DEFAULT_API_TIMEOUT_MS,
  ILINK_DEFAULT_GETUPDATES_TIMEOUT_MS,
  ILINK_DEFAULT_QR_STATUS_TIMEOUT_MS,
  ILINK_MAX_JSON_RESPONSE_BYTES,
  ILINK_MESSAGE_ITEM_TYPE,
  generateWechatUinHeader,
  isAbortOrTimeoutError,
  isStaleTokenResponse,
  normalizeWechatQrRawStatus,
  resolveValidatedRedirectBaseUrl,
  validateWechatIlinkBaseUrl,
} from './wechat-ilink-json-and-urls.ts'

export * from './wechat-ilink-json-and-urls.ts'
export {
  createIpv4FirstLookup,
  executeIlinkNodeHttpRequest,
  type IlinkDnsLookupFn,
  type IlinkNodeRequestFn,
  type IlinkNodeTransportHooks,
} from './wechat-ilink-http-transport.ts'

export interface IlinkBaseInfo { channel_version: string; bot_agent: string }
export interface IlinkGetBotQrcodeResponse {
  ret?: number; errcode?: number; errmsg?: string; qrcode?: string; qrcode_img_content?: string
}
export interface IlinkQrStatusApiResponse {
  ret?: number; errcode?: number; errmsg?: string; status: WechatIlinkQrRawStatus
  bot_token?: string; ilink_bot_id?: string; baseurl?: string; ilink_user_id?: string; redirect_host?: string
}
export interface IlinkMediaRef {
  full_url?: string; encrypt_query_param?: string; encrypted_query_param?: string
  aes_key?: string; encrypt_type?: number
}
export interface IlinkRefMessage { message_item?: IlinkMessageItem; title?: string }
export interface IlinkMessageItem {
  type: number
  text_item?: { text?: string }
  image_item?: { aeskey?: string; media?: IlinkMediaRef; mid_size?: number; hd_size?: number; url?: string }
  voice_item?: { text?: string; encode_type?: number; playtime?: number; media?: IlinkMediaRef }
  file_item?: { file_name?: string; len?: string | number; media?: IlinkMediaRef }
  video_item?: { media?: IlinkMediaRef; video_size?: number; play_length?: number }
  ref_msg?: IlinkRefMessage
}
export interface IlinkWeixinMessage {
  seq?: number; message_id?: string; msg_id?: string; svr_id?: string
  from_user_id?: string; to_user_id?: string; client_id?: string; create_time_ms?: number
  message_type?: number; message_state?: number; context_token?: string; item_list?: IlinkMessageItem[]
}
export interface IlinkGetUpdatesResponse {
  ret?: number; errcode?: number; errmsg?: string; msgs?: IlinkWeixinMessage[]
  get_updates_buf?: string; longpolling_timeout_ms?: number
}
export interface IlinkSendMessageResult {
  ok: boolean; ret: number; errcode?: number; errmsg?: string; staleToken: boolean
}
export interface WechatIlinkProtocolClientOptions {
  baseUrl?: string; skRouteTag?: string | null; channelVersion?: string; clientVersion?: string
  botAgent?: string; maxResponseBytes?: number; fetchImpl?: typeof fetch
  transportHooks?: IlinkNodeTransportHooks
  /** Test-only allowlist of extra origins (never populated in production). */
  allowedOriginsForTest?: ReadonlySet<string>
}

export class WechatIlinkProtocolClient {
  readonly baseUrl: string
  readonly skRouteTag: string | null
  readonly channelVersion: string
  readonly clientVersion: string
  readonly botAgent: string
  readonly maxResponseBytes: number
  readonly allowedOriginsForTest?: ReadonlySet<string>
  readonly fetchImpl: typeof fetch
  private readonly useCustomFetch: boolean
  private readonly transportHooks?: IlinkNodeTransportHooks

  constructor(options: WechatIlinkProtocolClientOptions = {}) {
    this.allowedOriginsForTest = options.allowedOriginsForTest
    this.baseUrl = (options.baseUrl?.trim() || DEFAULT_ILINK_BASE_URL).replace(/\/+$/, '')
    this.skRouteTag = options.skRouteTag?.trim() || null
    this.channelVersion = options.channelVersion?.trim() || ILINK_CHANNEL_VERSION
    this.clientVersion = options.clientVersion?.trim() || ILINK_CLIENT_VERSION
    this.botAgent = options.botAgent?.trim() || ILINK_BOT_AGENT
    this.maxResponseBytes = Math.max(1_024, Math.floor(options.maxResponseBytes ?? ILINK_MAX_JSON_RESPONSE_BYTES))
    this.useCustomFetch = typeof options.fetchImpl === 'function'
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.transportHooks = options.transportHooks
  }

  buildBaseInfo(): IlinkBaseInfo {
    return { channel_version: this.channelVersion, bot_agent: this.botAgent }
  }

  /** Builds required iLink wire headers; NEVER sets manual `Content-Length`. */
  buildHeaders(options: { method: 'GET' | 'POST'; botToken?: string }): Record<string, string> {
    const headers: Record<string, string> = {
      'iLink-App-Id': ILINK_APP_ID,
      'iLink-App-ClientVersion': this.clientVersion,
      AuthorizationType: 'ilink_bot_token',
      'X-WECHAT-UIN': generateWechatUinHeader(),
    }
    if (options.method === 'POST') headers['Content-Type'] = 'application/json'
    if (options.botToken) headers.Authorization = `Bearer ${options.botToken}`
    if (this.skRouteTag) headers.SKRouteTag = this.skRouteTag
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

  private requestJson<T>(input: {
    method: 'GET' | 'POST'; pathAndQuery: string; baseUrlOverride?: string | null
    botToken?: string; body?: Record<string, unknown>; timeoutMs: number; signal?: AbortSignal
  }): Promise<{ status: number; data: T }> {
    const targetBase = this.resolveTargetBase(input.baseUrlOverride)
    const url = `${targetBase}${input.pathAndQuery.startsWith('/') ? '' : '/'}${input.pathAndQuery}`
    const transportInput = {
      url,
      method: input.method,
      headers: this.buildHeaders({ method: input.method, botToken: input.botToken }),
      ...(input.method === 'POST' ? { body: input.body ?? {} } : {}),
      timeoutMs: input.timeoutMs,
      maxResponseBytes: this.maxResponseBytes,
      signal: input.signal,
    }
    return this.useCustomFetch
      ? executeIlinkFetchRequest<T>(this.fetchImpl, transportInput)
      : executeIlinkNodeHttpRequest<T>(transportInput, this.transportHooks)
  }

  async postJson<T = Record<string, unknown>>(input: {
    pathAndQuery: string; botToken?: string; body?: Record<string, unknown>
    baseUrlOverride?: string | null; timeoutMs?: number; signal?: AbortSignal
  }): Promise<T> {
    const { data } = await this.requestJson<T>({
      method: 'POST', pathAndQuery: input.pathAndQuery, baseUrlOverride: input.baseUrlOverride,
      botToken: input.botToken, body: input.body ?? {},
      timeoutMs: input.timeoutMs ?? ILINK_DEFAULT_API_TIMEOUT_MS, signal: input.signal,
    })
    return data
  }

  async getBotQrcode(options: {
    botType?: number; localTokenList?: string[]; method?: 'POST' | 'GET'; timeoutMs?: number; signal?: AbortSignal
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
    if ((data.ret !== undefined && data.ret !== 0) || (data.errcode !== undefined && data.errcode !== 0)) {
      throw new HttpError(502, 'wechat_ilink_qr_start_failed', 'Failed to generate WeChat QR code from upstream', {
        upstreamRet: data.ret ?? data.errcode,
      })
    }
    const qrcode = typeof data.qrcode === 'string' ? data.qrcode.trim() : ''
    const qrcodeImgContent = typeof data.qrcode_img_content === 'string' ? data.qrcode_img_content.trim() : ''
    if (!qrcode || !qrcodeImgContent) {
      throw new HttpError(502, 'wechat_ilink_qr_missing_fields', 'WeChat iLink upstream did not return a valid QR ticket')
    }
    return { qrcode, qrcodeImgContent }
  }

  async getQrcodeStatus(input: {
    qrcode: string; verifyCode?: string; baseUrlOverride?: string | null; timeoutMs?: number; signal?: AbortSignal
  }): Promise<IlinkQrStatusApiResponse> {
    const params = new URLSearchParams({ qrcode: input.qrcode })
    if (input.verifyCode && input.verifyCode.trim()) params.set('verify_code', input.verifyCode.trim())
    try {
      const { status, data } = await this.requestJson<Partial<IlinkQrStatusApiResponse>>({
        method: 'GET', pathAndQuery: `/ilink/bot/get_qrcode_status?${params.toString()}`,
        baseUrlOverride: input.baseUrlOverride,
        timeoutMs: input.timeoutMs ?? ILINK_DEFAULT_QR_STATUS_TIMEOUT_MS, signal: input.signal,
      })
      if (status === 524) return { ret: 0, status: 'wait' }
      return { ...data, status: normalizeWechatQrRawStatus(data.status) }
    } catch (err) {
      if (input.signal?.aborted) throw err
      if (isAbortOrTimeoutError(err)) return { ret: 0, status: 'wait' }
      throw err
    }
  }

  async notifyStart(botToken: string, baseUrlOverride?: string | null, signal?: AbortSignal): Promise<void> {
    try {
      await this.requestJson({
        method: 'POST', pathAndQuery: '/ilink/bot/msg/notifystart', baseUrlOverride, botToken,
        body: { base_info: this.buildBaseInfo() }, timeoutMs: 5_000, signal,
      })
    } catch { /* best-effort */ }
  }

  async notifyStop(botToken: string, baseUrlOverride?: string | null, signal?: AbortSignal): Promise<void> {
    try {
      await this.requestJson({
        method: 'POST', pathAndQuery: '/ilink/bot/msg/notifystop', baseUrlOverride, botToken,
        body: { base_info: this.buildBaseInfo() }, timeoutMs: 1_800, signal,
      })
    } catch { /* best-effort */ }
  }

  async getUpdates(input: {
    botToken: string; getUpdatesBuf: string; baseUrlOverride?: string | null; timeoutMs?: number; signal?: AbortSignal
  }): Promise<IlinkGetUpdatesResponse> {
    try {
      const { status, data } = await this.requestJson<IlinkGetUpdatesResponse>({
        method: 'POST', pathAndQuery: '/ilink/bot/getupdates', baseUrlOverride: input.baseUrlOverride,
        botToken: input.botToken,
        body: { get_updates_buf: input.getUpdatesBuf, base_info: this.buildBaseInfo() },
        timeoutMs: input.timeoutMs ?? ILINK_DEFAULT_GETUPDATES_TIMEOUT_MS, signal: input.signal,
      })
      if (status === 524) return { ret: 0, msgs: [], get_updates_buf: input.getUpdatesBuf }
      return data
    } catch (err) {
      if (input.signal?.aborted) throw err
      if (isAbortOrTimeoutError(err)) return { ret: 0, msgs: [], get_updates_buf: input.getUpdatesBuf }
      throw err
    }
  }

  async sendMessage(input: {
    botToken: string; toUserId: string; text: string; contextToken: string
    clientId?: string; baseUrlOverride?: string | null; timeoutMs?: number; signal?: AbortSignal
  }): Promise<IlinkSendMessageResult> {
    const clientId = input.clientId?.trim() || `xz_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const { data } = await this.requestJson<{ ret?: number; errcode?: number; errmsg?: string }>({
      method: 'POST', pathAndQuery: '/ilink/bot/sendmessage', baseUrlOverride: input.baseUrlOverride,
      botToken: input.botToken,
      body: {
        msg: {
          from_user_id: '', to_user_id: input.toUserId, client_id: clientId,
          message_type: 2, message_state: 2,
          item_list: [{ type: ILINK_MESSAGE_ITEM_TYPE.TEXT, text_item: { text: input.text } }],
          context_token: input.contextToken,
        },
        base_info: this.buildBaseInfo(),
      },
      timeoutMs: input.timeoutMs ?? ILINK_DEFAULT_API_TIMEOUT_MS, signal: input.signal,
    })
    const ret = typeof data.ret === 'number' ? data.ret : 0
    const errcode = typeof data.errcode === 'number' ? data.errcode : undefined
    return {
      ok: ret === 0 && (errcode === undefined || errcode === 0),
      ret,
      ...(errcode !== undefined ? { errcode } : {}),
      ...(typeof data.errmsg === 'string' && data.errmsg ? { errmsg: data.errmsg } : {}),
      staleToken: isStaleTokenResponse({ ret, errcode }),
    }
  }
}
