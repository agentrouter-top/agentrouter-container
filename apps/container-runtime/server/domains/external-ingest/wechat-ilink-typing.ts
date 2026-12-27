// Empirical Tencent WeChat ClawBot iLink Typing Indicator Client (`getconfig` + `sendtyping`).
// Wire contract verified byte-for-byte against `@tencent-weixin/openclaw-weixin@2.4.10`:
// - `POST /ilink/bot/getconfig`: `{ ilink_user_id, context_token?, base_info }`
//   -> `{ ret?, errcode?, errmsg?, typing_ticket? }`
// - `POST /ilink/bot/sendtyping`: `{ ilink_user_id, typing_ticket, status: 1 | 2, base_info }`
//   -> `{ ret?, errcode?, errmsg? }` (`1 = TYPING`, `2 = CANCEL`)
// Strictly best-effort & non-blocking: NEVER fails ingest/reply, NEVER logs tokens or tickets.
import type { ExternalEndpointRecord } from './connector-types.ts'
import {
  isStaleTokenResponse,
  type WechatIlinkProtocolClient,
} from './wechat-ilink-protocol.ts'

export const ILINK_TYPING_STATUS = Object.freeze({
  TYPING: 1 as const,
  CANCEL: 2 as const,
})

export type IlinkTypingStatus = (typeof ILINK_TYPING_STATUS)[keyof typeof ILINK_TYPING_STATUS]

export const ILINK_DEFAULT_TYPING_TIMEOUT_MS = 10_000
const DEFAULT_TICKET_TTL_MS = 6 * 60 * 60 * 1000 // 6h fresh ticket TTL
const DEFAULT_INITIAL_RETRY_MS = 2_000
const DEFAULT_MAX_RETRY_MS = 10 * 60 * 1000 // 10m backoff ceiling
const MAX_CACHE_ENTRIES = 2_000

export interface IlinkGetConfigResponse {
  ret?: number
  errcode?: number
  errmsg?: string
  typing_ticket?: string
}

export interface IlinkSendTypingResult {
  ok: boolean
  ret: number
  errcode?: number
  errmsg?: string
  staleToken: boolean
}

export async function getWechatIlinkConfig(input: {
  protocolClient: WechatIlinkProtocolClient
  botToken: string
  ilinkUserId: string
  contextToken?: string
  baseUrlOverride?: string | null
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<{ ok: boolean; typingTicket: string | null; staleToken: boolean }> {
  const data = await input.protocolClient.postJson<IlinkGetConfigResponse>({
    pathAndQuery: '/ilink/bot/getconfig',
    botToken: input.botToken,
    baseUrlOverride: input.baseUrlOverride,
    timeoutMs: input.timeoutMs ?? ILINK_DEFAULT_TYPING_TIMEOUT_MS,
    signal: input.signal,
    body: {
      ilink_user_id: input.ilinkUserId,
      ...(input.contextToken?.trim() ? { context_token: input.contextToken.trim() } : {}),
      base_info: input.protocolClient.buildBaseInfo(),
    },
  })

  const ret = typeof data.ret === 'number' ? data.ret : 0
  const errcode = typeof data.errcode === 'number' ? data.errcode : undefined
  const staleToken = isStaleTokenResponse({ ret, errcode })
  const ok = ret === 0 && (errcode === undefined || errcode === 0)
  const ticket = typeof data.typing_ticket === 'string' ? data.typing_ticket.trim() : ''
  return {
    ok,
    typingTicket: ok && ticket.length > 0 ? ticket : null,
    staleToken,
  }
}

export async function sendWechatIlinkTyping(input: {
  protocolClient: WechatIlinkProtocolClient
  botToken: string
  ilinkUserId: string
  typingTicket: string
  status?: IlinkTypingStatus
  baseUrlOverride?: string | null
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<IlinkSendTypingResult> {
  const data = await input.protocolClient.postJson<{
    ret?: number
    errcode?: number
    errmsg?: string
  }>({
    pathAndQuery: '/ilink/bot/sendtyping',
    botToken: input.botToken,
    baseUrlOverride: input.baseUrlOverride,
    timeoutMs: input.timeoutMs ?? ILINK_DEFAULT_TYPING_TIMEOUT_MS,
    signal: input.signal,
    body: {
      ilink_user_id: input.ilinkUserId,
      typing_ticket: input.typingTicket,
      status: input.status ?? ILINK_TYPING_STATUS.TYPING,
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

interface TypingCacheEntry {
  typingTicket: string | null
  expiresAtMs: number
  retryDelayMs: number
}

export interface WechatTypingTicketCacheOptions {
  protocolClient: WechatIlinkProtocolClient
  ticketTtlMs?: number
  initialRetryMs?: number
  maxRetryMs?: number
  timeoutMs?: number
  onStaleToken?: (endpoint: ExternalEndpointRecord, errorCode: string) => Promise<void>
  now?: () => Date
}

/**
 * Per-(endpointId, ilink_user_id) `typing_ticket` cache with bounded size, TTL refresh,
 * and exponential backoff on `getconfig` failure so typing indicators stay strictly best-effort.
 */
export class WechatTypingTicketCache {
  private readonly protocolClient: WechatIlinkProtocolClient
  private readonly ticketTtlMs: number
  private readonly initialRetryMs: number
  private readonly maxRetryMs: number
  private readonly timeoutMs: number
  private readonly onStaleToken?: (endpoint: ExternalEndpointRecord, errorCode: string) => Promise<void>
  private readonly nowFn: () => Date
  private readonly cache = new Map<string, TypingCacheEntry>()

  constructor(options: WechatTypingTicketCacheOptions) {
    this.protocolClient = options.protocolClient
    this.ticketTtlMs = Math.max(1_000, Math.floor(options.ticketTtlMs ?? DEFAULT_TICKET_TTL_MS))
    this.initialRetryMs = Math.max(100, Math.floor(options.initialRetryMs ?? DEFAULT_INITIAL_RETRY_MS))
    this.maxRetryMs = Math.max(
      this.initialRetryMs,
      Math.floor(options.maxRetryMs ?? DEFAULT_MAX_RETRY_MS),
    )
    this.timeoutMs = Math.max(200, Math.floor(options.timeoutMs ?? ILINK_DEFAULT_TYPING_TIMEOUT_MS))
    this.onStaleToken = options.onStaleToken
    this.nowFn = options.now ?? (() => new Date())
  }

  private cacheKey(endpointId: string, ilinkUserId: string): string {
    return `${endpointId}\0${ilinkUserId}`
  }

  invalidate(endpointId: string, ilinkUserId: string): void {
    this.cache.delete(this.cacheKey(endpointId, ilinkUserId))
  }

  clear(): void {
    this.cache.clear()
  }

  async getOrFetchTicket(input: {
    endpoint: ExternalEndpointRecord
    botToken: string
    ilinkUserId: string
    contextToken?: string
    baseUrlOverride?: string | null
    signal?: AbortSignal
  }): Promise<string | null> {
    const key = this.cacheKey(input.endpoint.id, input.ilinkUserId)
    const nowMs = this.nowFn().getTime()
    const existing = this.cache.get(key)
    if (existing && nowMs < existing.expiresAtMs) {
      return existing.typingTicket
    }

    try {
      const resp = await getWechatIlinkConfig({
        protocolClient: this.protocolClient,
        botToken: input.botToken,
        ilinkUserId: input.ilinkUserId,
        contextToken: input.contextToken,
        baseUrlOverride: input.baseUrlOverride,
        timeoutMs: this.timeoutMs,
        signal: input.signal,
      })

      if (resp.staleToken) {
        this.cache.delete(key)
        await this.onStaleToken?.(input.endpoint, 'ilink_stale_token_-14').catch(() => {})
        return null
      }

      if (resp.ok && resp.typingTicket) {
        this.putEntry(key, {
          typingTicket: resp.typingTicket,
          expiresAtMs: nowMs + this.ticketTtlMs,
          retryDelayMs: this.initialRetryMs,
        })
        return resp.typingTicket
      }
    } catch {
      // Strictly non-fatal; back off before retrying getconfig
    }

    const prevDelay = existing?.retryDelayMs ?? this.initialRetryMs
    const nextDelay = existing ? Math.min(prevDelay * 2, this.maxRetryMs) : this.initialRetryMs
    this.putEntry(key, {
      typingTicket: null,
      expiresAtMs: nowMs + nextDelay,
      retryDelayMs: nextDelay,
    })
    return null
  }

  private putEntry(key: string, entry: TypingCacheEntry): void {
    if (!this.cache.has(key) && this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value
      if (oldest) this.cache.delete(oldest)
    }
    this.cache.set(key, entry)
  }

  async sendBestEffortTyping(input: {
    endpoint: ExternalEndpointRecord
    botToken: string
    ilinkUserId: string
    contextToken?: string
    baseUrlOverride?: string | null
    status?: IlinkTypingStatus
    signal?: AbortSignal
  }): Promise<{ sent: boolean; reason?: string }> {
    const ticket = await this.getOrFetchTicket(input)
    if (!ticket) {
      return { sent: false, reason: 'no_typing_ticket' }
    }
    try {
      const res = await sendWechatIlinkTyping({
        protocolClient: this.protocolClient,
        botToken: input.botToken,
        ilinkUserId: input.ilinkUserId,
        typingTicket: ticket,
        status: input.status ?? ILINK_TYPING_STATUS.TYPING,
        baseUrlOverride: input.baseUrlOverride,
        timeoutMs: this.timeoutMs,
        signal: input.signal,
      })
      if (res.staleToken) {
        this.invalidate(input.endpoint.id, input.ilinkUserId)
        await this.onStaleToken?.(input.endpoint, 'ilink_stale_token_-14').catch(() => {})
        return { sent: false, reason: 'stale_token' }
      }
      if (!res.ok) {
        this.invalidate(input.endpoint.id, input.ilinkUserId)
        return { sent: false, reason: `ret_${res.errcode ?? res.ret}` }
      }
      return { sent: true }
    } catch {
      return { sent: false, reason: 'network_error' }
    }
  }
}
