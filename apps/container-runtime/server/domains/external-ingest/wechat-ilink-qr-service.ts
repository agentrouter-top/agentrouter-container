// Ephemeral WeChat ClawBot iLink QR Bind Session Manager (`wechat-ilink-qr-service.ts`).
// - Strict per-subject session ownership, 5-minute TTL, bounded session store cap.
// - Handles ALL 8 empirical iLink QR states (`wait`, `scaned`, `scaned_but_redirect` [strict
//   *.weixin.qq.com/*.qq.com allowlist!], `need_verifycode`, `verify_code_blocked`,
//   `binded_redirect`, `expired`, `confirmed`).
// - Fail-closed HTTP 503 (`credential_vault_unconfigured`) when production master key is unset.
// - On `confirmed`: encrypts `{ bot_token, ilink_bot_id, baseurl, ilink_user_id }` via Vault,
//   upserts `wechat_ilink` endpoint (`status: 'active'`), triggers immediate poller wakeup, and
//   returns strictly sanitized `WechatQrStatusResponse` (ZERO secret/token fields!).
import { randomUUID } from 'node:crypto'
import {
  WechatEndpointSummarySchema,
  WechatQrStartRequestSchema,
  WechatQrStartResponseSchema,
  WechatQrStatusResponseSchema,
  type WechatEndpointSummary,
  type WechatQrStartResponse,
  type WechatQrStatusResponse,
} from '../../../../../packages/container-protocol/src/external-ingest.ts'
import { HttpError } from '../../errors.ts'
import type { ExternalIngestService } from './ingest-batcher.ts'
import {
  DEFAULT_ILINK_CDN_BASE_URL,
  mapRawQrStatusToUxStatus,
  type WechatIlinkProtocolClient,
} from './wechat-ilink-protocol.ts'

export const WECHAT_QR_SESSION_TTL_MS = 5 * 60 * 1000
export const MAX_QR_SESSIONS_PER_SUBJECT = 10
export const MAX_GLOBAL_QR_SESSIONS = 2_000

interface EphemeralWechatQrSession {
  sessionId: string
  ownerSubject: string
  qrcode: string
  qrUrl: string
  activeBaseUrl: string
  defaultProjectId: string | null
  displayName: string
  wakeupPolicy: 'passive_index' | 'when_idle'
  debounceWindowMs: number
  createdAtMs: number
  expiresAtMs: number
  confirmedEndpointId: string | null
  confirmInFlight?: Promise<WechatQrStatusResponse> | null
}

export interface WechatIlinkQrServiceOptions {
  ingestService: ExternalIngestService
  protocolClient: WechatIlinkProtocolClient
  cdnBaseUrl?: string
  sessionTtlMs?: number
  qrStatusTimeoutMs?: number
  now?: () => Date
}

export class WechatIlinkQrService {
  private readonly ingestService: ExternalIngestService
  private readonly protocolClient: WechatIlinkProtocolClient
  private readonly cdnBaseUrl: string
  private readonly sessionTtlMs: number
  private readonly qrStatusTimeoutMs?: number
  private readonly nowFn: () => Date
  private readonly sessions = new Map<string, EphemeralWechatQrSession>()

  constructor(options: WechatIlinkQrServiceOptions) {
    this.ingestService = options.ingestService
    this.protocolClient = options.protocolClient
    this.cdnBaseUrl =
      options.cdnBaseUrl?.trim().replace(/\/+$/, '') || DEFAULT_ILINK_CDN_BASE_URL
    this.sessionTtlMs = Math.max(5_000, Math.floor(options.sessionTtlMs ?? WECHAT_QR_SESSION_TTL_MS))
    this.qrStatusTimeoutMs = options.qrStatusTimeoutMs
    this.nowFn = options.now ?? (() => new Date())
  }

  clearAllSessions(): void {
    this.sessions.clear()
  }

  getActiveSessionCount(): number {
    this.pruneExpiredSessions(this.nowFn().getTime())
    return this.sessions.size
  }

  private pruneExpiredSessions(nowMs: number): void {
    for (const [id, s] of this.sessions.entries()) {
      if (nowMs >= s.expiresAtMs) {
        this.sessions.delete(id)
      }
    }
  }

  private evictOldestForSubject(ownerSubject: string): void {
    const owned = [...this.sessions.values()]
      .filter((s) => s.ownerSubject === ownerSubject)
      .sort((a, b) => a.createdAtMs - b.createdAtMs)
    while (owned.length >= MAX_QR_SESSIONS_PER_SUBJECT) {
      const oldest = owned.shift()
      if (oldest) this.sessions.delete(oldest.sessionId)
    }
  }

  async startQrSession(
    ownerSubject: string,
    rawBody?: unknown,
    signal?: AbortSignal,
  ): Promise<WechatQrStartResponse> {
    const req = WechatQrStartRequestSchema.parse(rawBody ?? {})

    // Fail-closed BEFORE calling upstream if production credential vault is unconfigured!
    if (!this.ingestService.vault.isConfigured()) {
      throw new HttpError(
        503,
        'credential_vault_unconfigured',
        '当前环境尚未开启微信收件服务（未配置外部凭证加密主密钥）',
      )
    }

    if (req.defaultProjectId) {
      await this.ingestService.store.getProjectOrThrow(req.defaultProjectId, ownerSubject)
    }

    const nowMs = this.nowFn().getTime()
    this.pruneExpiredSessions(nowMs)
    this.evictOldestForSubject(ownerSubject)
    if (this.sessions.size >= MAX_GLOBAL_QR_SESSIONS) {
      const oldestKey = this.sessions.keys().next().value
      if (oldestKey) this.sessions.delete(oldestKey)
    }

    // Supply existing decrypted bot_token(s) so upstream can detect `binded_redirect`
    const localTokenList = await this.ingestService.endpoints.listDecryptedWechatBotTokens(ownerSubject)
    const qr = await this.protocolClient.getBotQrcode({
      botType: 3,
      localTokenList,
      method: 'POST',
      signal,
    })

    const sessionId = `wqs_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    const expiresAtMs = nowMs + this.sessionTtlMs
    const expiresAt = new Date(expiresAtMs).toISOString()

    this.sessions.set(sessionId, {
      sessionId,
      ownerSubject,
      qrcode: qr.qrcode,
      qrUrl: qr.qrcodeImgContent,
      activeBaseUrl: this.protocolClient.baseUrl,
      defaultProjectId: req.defaultProjectId ?? null,
      displayName: req.displayName?.trim() || '微信收件助手',
      wakeupPolicy: req.wakeupPolicy ?? 'passive_index',
      debounceWindowMs: req.debounceWindowMs ?? 20_000,
      createdAtMs: nowMs,
      expiresAtMs,
      confirmedEndpointId: null,
    })

    return WechatQrStartResponseSchema.parse({
      sessionId,
      qrUrl: qr.qrcodeImgContent,
      expiresAt,
    })
  }

  async pollQrStatus(
    ownerSubject: string,
    sessionId: string,
    options: { verifyCode?: string; signal?: AbortSignal } = {},
  ): Promise<WechatQrStatusResponse> {
    const trimmedId = sessionId.trim()
    const session = this.sessions.get(trimmedId)
    if (!session) {
      throw new HttpError(404, 'qr_session_not_found', 'QR bind session not found or expired')
    }
    if (session.ownerSubject !== ownerSubject) {
      throw new HttpError(403, 'forbidden', 'QR bind session belongs to a different subject')
    }

    const expiresAt = new Date(session.expiresAtMs).toISOString()

    // Coalesce concurrent polls while a confirmation upsert is already in flight
    if (session.confirmInFlight) {
      return session.confirmInFlight
    }

    // Idempotent poll after confirmation: return sanitized endpoint without re-calling Tencent
    if (session.confirmedEndpointId) {
      const summary = await this.ingestService.getEndpointSummary(
        ownerSubject,
        session.confirmedEndpointId,
      )
      const wechatEndpoint = WechatEndpointSummarySchema.parse(summary)
      return WechatQrStatusResponseSchema.parse({
        sessionId: session.sessionId,
        status: 'confirmed',
        rawStatus: 'confirmed',
        expiresAt,
        endpoint: wechatEndpoint,
      })
    }

    const nowMs = this.nowFn().getTime()
    if (nowMs >= session.expiresAtMs) {
      this.sessions.delete(session.sessionId)
      return WechatQrStatusResponseSchema.parse({
        sessionId: session.sessionId,
        status: 'expired',
        rawStatus: 'expired',
        expiresAt,
        endpoint: null,
      })
    }

    const statusResp = await this.protocolClient.getQrcodeStatus({
      qrcode: session.qrcode,
      verifyCode: options.verifyCode,
      baseUrlOverride: session.activeBaseUrl,
      timeoutMs: this.qrStatusTimeoutMs,
      signal: options.signal,
    })

    const rawStatus = statusResp.status

    // Handle `scaned_but_redirect`: strictly allowlist redirect_host (`*.weixin.qq.com`/`*.qq.com`)
    if (rawStatus === 'scaned_but_redirect') {
      const redirectedBase = this.protocolClient.resolveRedirectBaseUrl(statusResp.redirect_host)
      session.activeBaseUrl = redirectedBase
      return WechatQrStatusResponseSchema.parse({
        sessionId: session.sessionId,
        status: 'scanned',
        rawStatus: 'scaned_but_redirect',
        expiresAt,
        endpoint: null,
      })
    }

    if (rawStatus === 'expired') {
      this.sessions.delete(session.sessionId)
      return WechatQrStatusResponseSchema.parse({
        sessionId: session.sessionId,
        status: 'expired',
        rawStatus: 'expired',
        expiresAt,
        endpoint: null,
      })
    }

    if (rawStatus === 'confirmed' || rawStatus === 'binded_redirect') {
      const finalizeConfirm = async (): Promise<WechatQrStatusResponse> => {
        const botToken = typeof statusResp.bot_token === 'string' ? statusResp.bot_token.trim() : ''
        if (botToken) {
          const resolvedBaseUrl = statusResp.baseurl?.trim()
            ? this.protocolClient.validateBaseUrl(statusResp.baseurl)
            : session.activeBaseUrl

          const upserted = await this.ingestService.endpoints.upsertWechatIlinkEndpoint({
            ownerSubject,
            displayName: session.displayName,
            defaultProjectId: session.defaultProjectId,
            wakeupPolicy: session.wakeupPolicy,
            debounceWindowMs: session.debounceWindowMs,
            credentials: {
              bot_token: botToken,
              ilink_bot_id: String(statusResp.ilink_bot_id ?? '').trim(),
              baseurl: resolvedBaseUrl,
              ilink_user_id: String(statusResp.ilink_user_id ?? '').trim(),
              cdn_baseurl: this.cdnBaseUrl,
            },
          })
          session.confirmedEndpointId = upserted.id
          // Trigger immediate poller wakeup so inbound messages flow right away!
          void this.ingestService.leaseManager.scanAndSpawnOnce().catch(() => {})

          const wechatEndpoint: WechatEndpointSummary = WechatEndpointSummarySchema.parse(upserted)
          return WechatQrStatusResponseSchema.parse({
            sessionId: session.sessionId,
            status: 'confirmed',
            rawStatus,
            expiresAt,
            endpoint: wechatEndpoint,
            ...(rawStatus === 'binded_redirect' ? { alreadyBound: true } : {}),
          })
        }

        if (rawStatus === 'binded_redirect') {
          const existing = await this.ingestService.endpoints.findLatestActiveWechatEndpoint(ownerSubject)
          if (existing) {
            let summary = await this.ingestService.getEndpointSummary(ownerSubject, existing.id)
            if (session.defaultProjectId && existing.defaultProjectId !== session.defaultProjectId) {
              summary = await this.ingestService.updateEndpoint(ownerSubject, existing.id, {
                defaultProjectId: session.defaultProjectId,
              })
            }
            session.confirmedEndpointId = existing.id
            void this.ingestService.leaseManager.scanAndSpawnOnce().catch(() => {})
            return WechatQrStatusResponseSchema.parse({
              sessionId: session.sessionId,
              status: 'confirmed',
              rawStatus: 'binded_redirect',
              expiresAt,
              endpoint: WechatEndpointSummarySchema.parse(summary),
              alreadyBound: true,
            })
          }
          return WechatQrStatusResponseSchema.parse({
            sessionId: session.sessionId,
            status: 'confirmed',
            rawStatus: 'binded_redirect',
            expiresAt,
            endpoint: null,
            alreadyBound: true,
          })
        }

        throw new HttpError(
          502,
          'wechat_ilink_invalid_confirm',
          'WeChat confirmation response did not include a valid bot token',
        )
      }

      const promise = finalizeConfirm()
      session.confirmInFlight = promise
      try {
        return await promise
      } finally {
        if (session.confirmInFlight === promise) {
          session.confirmInFlight = null
        }
      }
    }

    return WechatQrStatusResponseSchema.parse({
      sessionId: session.sessionId,
      status: mapRawQrStatusToUxStatus(rawStatus),
      rawStatus,
      expiresAt,
      endpoint: null,
    })
  }
}
