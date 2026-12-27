// WeChat ClawBot iLink `IngestConnector` (`kind: 'wechat_ilink'`, `mode: 'long_poll'`).
// - Runs strictly while the pod holds the DB lease (`PollerLeaseManager` + monotonic fencing).
// - Persists `get_updates_buf` via fenced `updateCursorState` & latest `context_token` via encrypted vault.
// - Immediately halts on `errcode === -14 || ret === -14`, marks `status = 'reauth_required'`, and
//   emits `external.endpoint.reauth_required` mesh signal (ZERO spin loops!).
// - Handles inbound text, image, file, voice (`voice_item.text` ¥0 shortcut + ASR fallback), video,
//   and auto-detects `http(s)://` URLs inside text messages to chain `UrlIngestAdapter` into the same batch!
// - Sends ONE concise plain-text receipt via `sendmessage` after 5s debounced batch flush
//   (or best-effort non-blocking `sendtyping` when waking an active Agent to respond naturally).
import { createHash } from 'node:crypto'
import { formatWechatHumanUri } from '@agentrouter-top/container-protocol'
import { HttpError } from '../../errors.ts'
import { sanitizeSegment } from '../../path-safety.ts'
import type {
  BatchReceiptContext,
  ExternalEndpointRecord,
  IngestConnector,
  PollerRunContext,
} from './connector-types.ts'
import { parseHashProjectTag } from './ingest-router.ts'
import type { UrlIngestAdapter } from './url-ingest-adapter.ts'
import {
  createWechatAsrUsageGuard,
  downloadAndDecryptFileItem,
  downloadAndDecryptImageItem,
  downloadAndDecryptVideoItem,
  processWechatVoiceItem,
  type WechatAsrRuntimeConfig,
  type WechatAsrUsageGuard,
  type WechatCdnDownloadOptions,
} from './wechat-ilink-media.ts'
import {
  ILINK_TYPING_STATUS,
  WechatTypingTicketCache,
} from './wechat-ilink-typing.ts'
import {
  DEFAULT_ILINK_BASE_URL,
  DEFAULT_ILINK_CDN_BASE_URL,
  ILINK_DEFAULT_GETUPDATES_TIMEOUT_MS,
  ILINK_MESSAGE_ITEM_TYPE,
  isAbortOrTimeoutError,
  isStaleTokenResponse,
  type IlinkWeixinMessage,
  type WechatIlinkProtocolClient,
} from './wechat-ilink-protocol.ts'

export const MAX_AUTO_URLS_PER_WECHAT_MESSAGE = 3

const HTTP_URL_IN_TEXT_RE = /https?:\/\/[^\s<>"'`\u3000-\u303f\uff00-\uffef]+/gi
const TRAILING_URL_PUNCT_RE = /[.,;:!?)}\]]+$/

export interface WechatIlinkStoredCredentials {
  bot_token: string
  ilink_bot_id: string
  baseurl: string
  ilink_user_id: string
  cdn_baseurl: string
  context_token?: string
  context_token_updated_at?: string
}

export interface WechatIlinkConnectorOptions {
  protocolClient: WechatIlinkProtocolClient
  urlIngest: UrlIngestAdapter
  maxUploadBytes?: number
  cdnBaseUrl?: string
  asrConfig?: WechatAsrRuntimeConfig | null
  asrGuard?: WechatAsrUsageGuard | null
  cdnDownloadOptions?: WechatCdnDownloadOptions
  decodeSilkToWav?: (silkBytes: Uint8Array) => Promise<Uint8Array>
  getUpdatesTimeoutMs?: number
  typingTicketTtlMs?: number
  typingTimeoutMs?: number
  errorBackoffBaseMs?: number
  errorBackoffMaxMs?: number
  onStaleToken?: (endpoint: ExternalEndpointRecord, errorCode: string) => Promise<void>
  now?: () => Date
  onLog?: (message: string) => void
}

// ---- Pure Helpers ----------------------------------------------------------------------------------------

export function parseWechatStoredCredentials(
  raw: Record<string, unknown> | null | undefined,
  fallbackBaseUrl: string = DEFAULT_ILINK_BASE_URL,
  fallbackCdnBaseUrl: string = DEFAULT_ILINK_CDN_BASE_URL,
): WechatIlinkStoredCredentials | null {
  if (!raw || typeof raw !== 'object') return null
  const botToken = String(raw.bot_token ?? raw.botToken ?? '').trim()
  if (!botToken) return null
  return {
    bot_token: botToken,
    ilink_bot_id: String(raw.ilink_bot_id ?? raw.ilinkBotId ?? '').trim(),
    baseurl: String(raw.baseurl ?? raw.baseUrl ?? fallbackBaseUrl).trim() || fallbackBaseUrl,
    ilink_user_id: String(raw.ilink_user_id ?? raw.ilinkUserId ?? '').trim(),
    cdn_baseurl:
      String(raw.cdn_baseurl ?? raw.cdnBaseUrl ?? fallbackCdnBaseUrl).trim() || fallbackCdnBaseUrl,
    ...(typeof (raw.context_token ?? raw.contextToken) === 'string' &&
    String(raw.context_token ?? raw.contextToken).trim()
      ? { context_token: String(raw.context_token ?? raw.contextToken).trim() }
      : {}),
    ...(typeof (raw.context_token_updated_at ?? raw.contextTokenUpdatedAt) === 'string'
      ? { context_token_updated_at: String(raw.context_token_updated_at ?? raw.contextTokenUpdatedAt) }
      : {}),
  }
}

export function extractHttpUrlsFromText(
  text: string,
  maxUrls = MAX_AUTO_URLS_PER_WECHAT_MESSAGE,
): string[] {
  if (!text || maxUrls <= 0) return []
  const seen = new Set<string>()
  const out: string[] = []
  const matches = text.match(HTTP_URL_IN_TEXT_RE) ?? []
  for (const raw of matches) {
    const cleaned = raw.replace(TRAILING_URL_PUNCT_RE, '').trim()
    if (!cleaned) continue
    try {
      const parsed = new URL(cleaned)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue
      const normalized = parsed.toString()
      if (seen.has(normalized)) continue
      seen.add(normalized)
      out.push(normalized)
      if (out.length >= maxUrls) break
    } catch {
      // ignore malformed URL fragments
    }
  }
  return out
}

export function resolveWechatMessageId(msg: IlinkWeixinMessage): string {
  const candidates = [
    msg.message_id,
    msg.msg_id,
    msg.svr_id,
    msg.seq !== undefined && msg.seq !== null ? String(msg.seq) : '',
  ]
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim().length > 0) {
      return c.trim()
    }
  }
  const digest = createHash('sha256')
    .update(`${msg.from_user_id ?? ''}\0${msg.create_time_ms ?? 0}\0${JSON.stringify(msg.item_list ?? [])}`)
    .digest('hex')
    .slice(0, 24)
  return `h_${digest}`
}

export function formatWechatBatchReceiptText(ctx: BatchReceiptContext): string {
  const targetLabel =
    ctx.targetKind === 'project' && ctx.targetProjectTitle?.trim()
      ? `《${ctx.targetProjectTitle.trim()}》`
      : '个人收件箱'
  return `已收到 ${ctx.itemCount} 项资料，已存入${targetLabel}`
}

async function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return
  await new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function isLeaseFencingError(err: unknown): boolean {
  return err instanceof HttpError && err.code === 'lease_fencing_lost'
}

// ---- Connector Implementation ----------------------------------------------------------------------------

export class WechatIlinkConnector implements IngestConnector {
  readonly kind = 'wechat_ilink' as const
  readonly mode = 'long_poll' as const

  private readonly protocolClient: WechatIlinkProtocolClient
  private readonly urlIngest: UrlIngestAdapter
  private readonly maxUploadBytes: number
  private readonly defaultCdnBaseUrl: string
  private readonly asrConfig?: WechatAsrRuntimeConfig | null
  private readonly asrGuard: WechatAsrUsageGuard
  private readonly cdnDownloadOptions?: WechatCdnDownloadOptions
  private readonly decodeSilkToWav?: (silkBytes: Uint8Array) => Promise<Uint8Array>
  private readonly getUpdatesTimeoutMs: number
  private readonly errorBackoffBaseMs: number
  private readonly errorBackoffMaxMs: number
  private readonly onStaleToken?: (endpoint: ExternalEndpointRecord, errorCode: string) => Promise<void>
  private readonly typingCache: WechatTypingTicketCache
  private readonly nowFn: () => Date
  private readonly log: (msg: string) => void

  constructor(options: WechatIlinkConnectorOptions) {
    this.protocolClient = options.protocolClient
    this.urlIngest = options.urlIngest
    this.maxUploadBytes = Math.max(1024, Math.floor(options.maxUploadBytes ?? 50 * 1024 * 1024))
    this.defaultCdnBaseUrl =
      options.cdnBaseUrl?.trim().replace(/\/+$/, '') || DEFAULT_ILINK_CDN_BASE_URL
    this.asrConfig = options.asrConfig
    this.asrGuard =
      options.asrGuard ??
      createWechatAsrUsageGuard({
        maxCallsPerHour: options.asrConfig?.maxCallsPerHourPerSubject,
        maxSecondsPerDay: options.asrConfig?.maxSecondsPerDayPerSubject,
      })
    this.cdnDownloadOptions = options.cdnDownloadOptions
    this.decodeSilkToWav = options.decodeSilkToWav
    this.getUpdatesTimeoutMs = Math.max(
      200,
      Math.floor(options.getUpdatesTimeoutMs ?? ILINK_DEFAULT_GETUPDATES_TIMEOUT_MS),
    )
    this.errorBackoffBaseMs = Math.max(20, Math.floor(options.errorBackoffBaseMs ?? 500))
    this.errorBackoffMaxMs = Math.max(
      this.errorBackoffBaseMs,
      Math.floor(options.errorBackoffMaxMs ?? 10_000),
    )
    this.onStaleToken = options.onStaleToken
    this.nowFn = options.now ?? (() => new Date())
    this.typingCache = new WechatTypingTicketCache({
      protocolClient: this.protocolClient,
      ticketTtlMs: options.typingTicketTtlMs,
      timeoutMs: options.typingTimeoutMs,
      onStaleToken: this.onStaleToken,
      now: this.nowFn,
    })
    this.log =
      options.onLog ??
      ((msg: string) => {
        process.stderr.write(`[external-ingest:wechat-ilink] ${msg}\n`)
      })
  }

  async runPoller(ctx: PollerRunContext): Promise<void> {
    const creds = parseWechatStoredCredentials(
      ctx.credentials,
      this.protocolClient.baseUrl,
      this.defaultCdnBaseUrl,
    )
    if (!creds) {
      await ctx.markReauthRequired('wechat_missing_bot_token')
      return
    }

    let latestCursorState: Record<string, unknown> = { ...ctx.endpoint.cursorState }
    let getUpdatesBuf = String(
      latestCursorState.getUpdatesBuf ?? latestCursorState.get_updates_buf ?? '',
    )
    let pollTimeoutMs = this.getUpdatesTimeoutMs
    let consecutiveErrors = 0

    await this.protocolClient.notifyStart(creds.bot_token, creds.baseurl, ctx.signal)

    while (!ctx.signal.aborted) {
      let resp
      try {
        resp = await this.protocolClient.getUpdates({
          botToken: creds.bot_token,
          getUpdatesBuf,
          baseUrlOverride: creds.baseurl,
          timeoutMs: pollTimeoutMs,
          signal: ctx.signal,
        })
      } catch (err) {
        if (ctx.signal.aborted || isAbortOrTimeoutError(err)) {
          if (ctx.signal.aborted) break
          continue
        }
        consecutiveErrors += 1
        const backoff = Math.min(
          this.errorBackoffMaxMs,
          this.errorBackoffBaseMs * Math.pow(2, Math.min(consecutiveErrors - 1, 6)),
        )
        this.log(
          `getupdates transient error for ${ctx.endpoint.id}: ${err instanceof Error ? err.message : String(err)} (backoff ${backoff}ms)`,
        )
        await sleepAbortable(backoff, ctx.signal)
        continue
      }

      if (ctx.signal.aborted) break

      // CRITICAL empirical guard: errcode === -14 || ret === -14 => immediately halt, mark reauth_required!
      if (isStaleTokenResponse(resp)) {
        await ctx.markReauthRequired('ilink_stale_token_-14')
        return
      }

      if (
        (resp.ret !== undefined && resp.ret !== 0) ||
        (resp.errcode !== undefined && resp.errcode !== 0)
      ) {
        consecutiveErrors += 1
        const backoff = Math.min(
          this.errorBackoffMaxMs,
          this.errorBackoffBaseMs * Math.pow(2, Math.min(consecutiveErrors - 1, 6)),
        )
        this.log(
          `getupdates returned ret=${resp.ret ?? 0} errcode=${resp.errcode ?? 0} for ${ctx.endpoint.id}`,
        )
        await sleepAbortable(backoff, ctx.signal)
        continue
      }

      consecutiveErrors = 0

      if (
        typeof resp.longpolling_timeout_ms === 'number' &&
        Number.isFinite(resp.longpolling_timeout_ms) &&
        resp.longpolling_timeout_ms > 0
      ) {
        pollTimeoutMs = Math.max(1_000, Math.min(65_000, Math.floor(resp.longpolling_timeout_ms)))
      }

      const msgs = Array.isArray(resp.msgs) ? resp.msgs : []
      for (const msg of msgs) {
        if (ctx.signal.aborted) break
        try {
          await this.handleInboundMessage(ctx, msg, creds)
        } catch (err) {
          if (isLeaseFencingError(err) || ctx.signal.aborted) return
          this.log(
            `message ingest error for ${ctx.endpoint.id}: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }

      if (ctx.signal.aborted) break

      const nextBuf = typeof resp.get_updates_buf === 'string' ? resp.get_updates_buf : ''
      if (nextBuf && nextBuf !== getUpdatesBuf) {
        const nextCursorState = {
          ...latestCursorState,
          getUpdatesBuf: nextBuf,
          lastSyncAt: this.nowFn().toISOString(),
        }
        try {
          await ctx.updateCursorState(nextCursorState)
          latestCursorState = nextCursorState
          getUpdatesBuf = nextBuf
        } catch (err) {
          if (isLeaseFencingError(err)) return
          throw err
        }
      }
    }
  }

  async handleInboundMessage(
    ctx: PollerRunContext,
    msg: IlinkWeixinMessage,
    creds: WechatIlinkStoredCredentials,
  ): Promise<void> {
    // Ignore outbound bot echo messages (message_type === 2)
    if (msg.message_type === 2) return

    // Enforce strict 1-on-1 bound user allowlist whenever `ilink_user_id` is recorded
    // (rejects BOTH foreign senders AND empty/missing `from_user_id`!).
    const fromUserId = typeof msg.from_user_id === 'string' ? msg.from_user_id.trim() : ''
    if (creds.ilink_user_id && fromUserId !== creds.ilink_user_id) {
      return
    }

    // Persist fresh `context_token` encrypted inside Vault (fenced!), refreshing
    // `context_token_updated_at` even when Tencent reuses the same token string across messages
    // so the 24h outbound reply window accurately tracks the latest inbound customer message.
    const incomingContextToken =
      typeof msg.context_token === 'string' ? msg.context_token.trim() : ''
    const nowDate = this.nowFn()
    const prevUpdatedMs = creds.context_token_updated_at
      ? Date.parse(creds.context_token_updated_at)
      : NaN
    const tokenTimestampStale =
      Boolean(incomingContextToken) &&
      (!Number.isFinite(prevUpdatedMs) || nowDate.getTime() - prevUpdatedMs >= 60_000)
    const needsUserFill = !creds.ilink_user_id && Boolean(fromUserId)
    if (
      (incomingContextToken &&
        (incomingContextToken !== creds.context_token || tokenTimestampStale)) ||
      needsUserFill
    ) {
      if (incomingContextToken) {
        creds.context_token = incomingContextToken
        creds.context_token_updated_at = nowDate.toISOString()
      }
      if (needsUserFill) {
        creds.ilink_user_id = fromUserId
      }
      await ctx.updateCredentials({ ...creds })
    }

    const items = Array.isArray(msg.item_list) ? msg.item_list : []
    if (items.length === 0) return

    const msgId = resolveWechatMessageId(msg)
    const msgIdShort = sanitizeSegment(msgId).slice(-16) || 'msg'
    const wechatFromUserId = fromUserId || creds.ilink_user_id || ''
    const senderUri = wechatFromUserId ? formatWechatHumanUri(wechatFromUserId) : undefined
    const senderMeta: Record<string, unknown> = senderUri
      ? { senderUri, wechatFromUserId }
      : {}

    // Pre-scan message text items so `#项目名` prefix applies uniformly across text/URL/media items
    let messageRoutingText: string | undefined
    for (const item of items) {
      if (item.type === ILINK_MESSAGE_ITEM_TYPE.TEXT && item.text_item?.text) {
        const parsed = parseHashProjectTag(item.text_item.text)
        if (parsed.tag) {
          messageRoutingText = item.text_item.text
          break
        }
      }
    }

    const dlOpts: WechatCdnDownloadOptions = {
      ...this.cdnDownloadOptions,
      signal: ctx.signal,
    }

    for (let idx = 0; idx < items.length; idx += 1) {
      if (ctx.signal.aborted) break
      const item = items[idx]!
      const itemExternalId = `wx:${msgId}:${idx}`

      try {
        if (item.type === ILINK_MESSAGE_ITEM_TYPE.TEXT) {
          await this.handleTextItem({
            ctx,
            item,
            msgId,
            msgIdShort,
            itemExternalId,
            routingText: messageRoutingText ?? item.text_item?.text,
            senderMeta,
          })
          continue
        }

        if (item.type === ILINK_MESSAGE_ITEM_TYPE.IMAGE) {
          const img = await downloadAndDecryptImageItem({
            item,
            msgIdShort: `${msgIdShort}_${idx}`,
            cdnBaseUrl: creds.cdn_baseurl,
            maxUploadBytes: this.maxUploadBytes,
            downloadOptions: dlOpts,
          })
          await ctx.enqueueItem({
            endpointId: ctx.endpoint.id,
            ownerSubject: ctx.endpoint.ownerSubject,
            externalMsgId: itemExternalId,
            contentKind: 'image',
            filename: img.filename,
            mimeType: img.mimeType,
            data: img.data,
            routingText: messageRoutingText,
            rawMeta: { ...senderMeta, wechatMessageId: msgId },
          })
          continue
        }

        if (item.type === ILINK_MESSAGE_ITEM_TYPE.VOICE) {
          const voice = await processWechatVoiceItem({
            item,
            msgIdShort: `${msgIdShort}_${idx}`,
            cdnBaseUrl: creds.cdn_baseurl,
            maxUploadBytes: this.maxUploadBytes,
            ownerSubject: ctx.endpoint.ownerSubject,
            asrConfig: this.asrConfig,
            asrGuard: this.asrGuard,
            downloadOptions: dlOpts,
            decodeSilkToWav: this.decodeSilkToWav,
          })
          await ctx.enqueueItem({
            endpointId: ctx.endpoint.id,
            ownerSubject: ctx.endpoint.ownerSubject,
            externalMsgId: itemExternalId,
            contentKind: 'voice',
            filename: voice.filename,
            mimeType: voice.mimeType,
            data: voice.data,
            routingText: messageRoutingText ?? voice.transcriptText,
            rawMeta: { ...senderMeta, ...voice.rawMeta, wechatMessageId: msgId },
          })
          continue
        }

        if (item.type === ILINK_MESSAGE_ITEM_TYPE.FILE) {
          const file = await downloadAndDecryptFileItem({
            item,
            msgIdShort: `${msgIdShort}_${idx}`,
            cdnBaseUrl: creds.cdn_baseurl,
            maxUploadBytes: this.maxUploadBytes,
            downloadOptions: dlOpts,
          })
          await ctx.enqueueItem({
            endpointId: ctx.endpoint.id,
            ownerSubject: ctx.endpoint.ownerSubject,
            externalMsgId: itemExternalId,
            contentKind: 'file',
            filename: file.filename,
            mimeType: file.mimeType,
            data: file.data,
            routingText: messageRoutingText,
            rawMeta: { ...senderMeta, wechatMessageId: msgId },
          })
          continue
        }

        if (item.type === ILINK_MESSAGE_ITEM_TYPE.VIDEO) {
          const video = await downloadAndDecryptVideoItem({
            item,
            msgIdShort: `${msgIdShort}_${idx}`,
            cdnBaseUrl: creds.cdn_baseurl,
            maxUploadBytes: this.maxUploadBytes,
            downloadOptions: dlOpts,
          })
          await ctx.enqueueItem({
            endpointId: ctx.endpoint.id,
            ownerSubject: ctx.endpoint.ownerSubject,
            externalMsgId: itemExternalId,
            contentKind: 'video',
            filename: video.filename,
            mimeType: video.mimeType,
            data: video.data,
            routingText: messageRoutingText,
            rawMeta: { ...senderMeta, wechatMessageId: msgId },
          })
        }
      } catch (err) {
        if (isLeaseFencingError(err) || ctx.signal.aborted) throw err
        this.log(
          `item[${idx}] ingest skipped for ${ctx.endpoint.id} (msg=${msgIdShort}): ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
  }

  private async handleTextItem(input: {
    ctx: PollerRunContext
    item: NonNullable<IlinkWeixinMessage['item_list']>[number]
    msgId: string
    msgIdShort: string
    itemExternalId: string
    routingText?: string
    senderMeta?: Record<string, unknown>
  }): Promise<void> {
    const rawText = typeof input.item.text_item?.text === 'string' ? input.item.text_item.text.trim() : ''
    const refTitle = input.item.ref_msg?.title?.trim() || ''
    const refText = input.item.ref_msg?.message_item?.text_item?.text?.trim() || ''
    if (!rawText && !refTitle && !refText) return

    const detectedUrls = extractHttpUrlsFromText(rawText)
    let urlsArchived = 0

    // Auto-chain `UrlIngestAdapter` for any http(s):// URLs inside inbound text (into SAME batch!)
    for (let uIdx = 0; uIdx < detectedUrls.length; uIdx += 1) {
      const targetUrl = detectedUrls[uIdx]!
      try {
        const mat = await this.urlIngest.extractUrlMaterial(targetUrl)
        await input.ctx.enqueueItem({
          endpointId: input.ctx.endpoint.id,
          ownerSubject: input.ctx.endpoint.ownerSubject,
          externalMsgId: `${input.itemExternalId}:url:${uIdx}`,
          contentKind: mat.contentKind,
          filename: mat.filename,
          mimeType: mat.mimeType,
          data: mat.payloadBytes,
          routingText: input.routingText,
          rawMeta: {
            ...(input.senderMeta ?? {}),
            wechatMessageId: input.msgId,
            sourceUrl: mat.sourceUrl,
            finalUrl: mat.finalUrl,
            extractionStatus: mat.extractionStatus,
            chainedFromWechatText: true,
          },
        })
        urlsArchived += 1
      } catch (err) {
        this.log(
          `auto-URL chain skipped for ${input.ctx.endpoint.id}: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }

    // Check if there is meaningful non-URL prose left (or if URL chaining did not archive anything)
    const { strippedText } = parseHashProjectTag(rawText)
    let remainingProse = strippedText
    for (const u of detectedUrls) {
      remainingProse = remainingProse.replaceAll(u, '').trim()
    }
    const shouldArchiveTextNote =
      remainingProse.length > 0 || refTitle.length > 0 || refText.length > 0 || urlsArchived === 0

    if (!shouldArchiveTextNote) return

    const mdLines: string[] = ['# 微信文本资料', '']
    if (refTitle || refText) {
      mdLines.push(`> 引用：${refTitle || refText}`, '')
    }
    if (rawText) {
      mdLines.push(rawText, '')
    }
    await input.ctx.enqueueItem({
      endpointId: input.ctx.endpoint.id,
      ownerSubject: input.ctx.endpoint.ownerSubject,
      externalMsgId: input.itemExternalId,
      contentKind: 'text',
      filename: `wechat_note_${input.msgIdShort}.md`,
      mimeType: 'text/markdown; charset=utf-8',
      data: Buffer.from(mdLines.join('\n'), 'utf8'),
      routingText: input.routingText,
      rawMeta: {
        ...(input.senderMeta ?? {}),
        wechatMessageId: input.msgId,
        detectedUrlCount: detectedUrls.length,
        chainedUrlCount: urlsArchived,
      },
    })
  }

  async onLeaseRelease(
    endpoint: ExternalEndpointRecord,
    credentials: Record<string, unknown> | null,
  ): Promise<void> {
    const creds = parseWechatStoredCredentials(
      credentials,
      this.protocolClient.baseUrl,
      this.defaultCdnBaseUrl,
    )
    if (!creds) return
    if (creds.ilink_user_id) {
      this.typingCache.invalidate(endpoint.id, creds.ilink_user_id)
    }
    await this.protocolClient.notifyStop(creds.bot_token, creds.baseurl)
  }

  async sendTypingIndicator(ctx: {
    endpoint: ExternalEndpointRecord
    credentials: Record<string, unknown> | null
    status?: 1 | 2
  }): Promise<void> {
    const creds = parseWechatStoredCredentials(
      ctx.credentials,
      this.protocolClient.baseUrl,
      this.defaultCdnBaseUrl,
    )
    if (!creds || !creds.ilink_user_id) return
    await this.typingCache.sendBestEffortTyping({
      endpoint: ctx.endpoint,
      botToken: creds.bot_token,
      ilinkUserId: creds.ilink_user_id,
      contextToken: creds.context_token,
      baseUrlOverride: creds.baseurl,
      status: ctx.status ?? ILINK_TYPING_STATUS.TYPING,
    })
  }

  async sendBatchReceipt(ctx: BatchReceiptContext): Promise<{ sent: boolean; errorCode?: string }> {
    const creds = parseWechatStoredCredentials(
      ctx.credentials,
      this.protocolClient.baseUrl,
      this.defaultCdnBaseUrl,
    )
    if (!creds || !creds.ilink_user_id || !creds.context_token) {
      return { sent: false, errorCode: 'missing_context_token' }
    }

    const text = formatWechatBatchReceiptText(ctx)
    const result = await this.protocolClient.sendMessage({
      botToken: creds.bot_token,
      toUserId: creds.ilink_user_id,
      text,
      contextToken: creds.context_token,
      clientId: `xz_rcpt_${ctx.batchId}`,
      baseUrlOverride: creds.baseurl,
    })

    if (result.staleToken && this.onStaleToken) {
      await this.onStaleToken(ctx.endpoint, 'ilink_stale_token_-14').catch(() => {})
    }

    if (!result.ok) {
      return {
        sent: false,
        errorCode: `ilink_send_ret_${result.errcode ?? result.ret}`,
      }
    }
    return { sent: true }
  }
}
