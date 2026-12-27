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
  type ExternalEndpointAppScope,
  type WechatEndpointSummary,
  type WechatQrStartResponse,
  type WechatQrStatusResponse,
} from '../../../../../packages/container-protocol/src/external-ingest.ts'
import { HttpError } from '../../errors.ts'
import { parseProjectIdFromTargetUri } from './channel-authority.ts'
import { computeWechatBotFingerprint } from './endpoints-repo.ts'
import type { ExternalIngestService } from './ingest-batcher.ts'
import {
  DEFAULT_ILINK_CDN_BASE_URL,
  mapRawQrStatusToUxStatus,
  type WechatIlinkProtocolClient,
} from './wechat-ilink-protocol.ts'

export const WECHAT_QR_SESSION_TTL_MS = 5 * 60 * 1000
export const MAX_QR_SESSIONS_PER_SUBJECT = 10
export const MAX_GLOBAL_QR_SESSIONS = 2_000

interface InFlightQrPoll {
  verifyCode: string
  controller: AbortController
  waiters: number
  promise: Promise<WechatQrStatusResponse>
}

interface EphemeralWechatQrSession {
  sessionId: string
  ownerSubject: string
  qrcode: string
  qrUrl: string
  activeBaseUrl: string
  rebindEndpointId: string | null
  defaultProjectId: string | null
  defaultTargetUri: string | null
  displayName: string | null
  appScope: ExternalEndpointAppScope | null
  wakeupPolicy: 'passive_index' | 'when_idle' | null
  debounceWindowMs: number | null
  createdAtMs: number
  expiresAtMs: number
  confirmedEndpointId: string | null
  inFlightPoll: InFlightQrPoll | null
}

function awaitInFlightPoll(
  inFlight: InFlightQrPoll,
  callerSignal?: AbortSignal,
): Promise<WechatQrStatusResponse> {
  if (!callerSignal) {
    return inFlight.promise.finally(() => {
      inFlight.waiters = Math.max(0, inFlight.waiters - 1)
    })
  }
  if (callerSignal.aborted) {
    inFlight.waiters = Math.max(0, inFlight.waiters - 1)
    if (inFlight.waiters === 0) {
      inFlight.controller.abort(callerSignal.reason ?? new Error('client_disconnected'))
    }
    return Promise.reject(callerSignal.reason ?? new DOMException('Aborted', 'AbortError'))
  }
  return new Promise<WechatQrStatusResponse>((resolve, reject) => {
    let settled = false
    const releaseWaiter = (shouldAbortUpstream: boolean) => {
      if (settled) return
      settled = true
      callerSignal.removeEventListener('abort', onAbort)
      inFlight.waiters = Math.max(0, inFlight.waiters - 1)
      if (shouldAbortUpstream && inFlight.waiters === 0) {
        inFlight.controller.abort(callerSignal.reason ?? new Error('client_disconnected'))
      }
    }
    const onAbort = () => {
      releaseWaiter(true)
      reject(callerSignal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    callerSignal.addEventListener('abort', onAbort, { once: true })
    inFlight.promise.then(
      (val) => {
        if (settled) return
        releaseWaiter(false)
        resolve(val)
      },
      (err) => {
        if (settled) return
        releaseWaiter(false)
        reject(err)
      },
    )
  })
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

    let validatedRebindEndpointId: string | null = null
    if (req.rebindEndpointId) {
      const targetRec = await this.ingestService.endpoints.getEndpointRecordOrThrow(
        ownerSubject,
        req.rebindEndpointId,
      )
      if (targetRec.kind !== 'wechat_ilink') {
        throw new HttpError(
          400,
          'invalid_rebind_endpoint',
          `Endpoint ${req.rebindEndpointId} is not a WeChat channel`,
        )
      }
      if (targetRec.status === 'revoked') {
        throw new HttpError(
          409,
          'endpoint_revoked',
          `WeChat channel ${req.rebindEndpointId} has been revoked and cannot be rebound`,
        )
      }
      validatedRebindEndpointId = targetRec.id
    }

    const parsedTargetProj = parseProjectIdFromTargetUri(req.defaultTargetUri)
    const effectiveDefaultProjectId = req.defaultProjectId ?? parsedTargetProj?.projectId ?? null
    if (effectiveDefaultProjectId) {
      await this.ingestService.store.getProjectOrThrow(effectiveDefaultProjectId, ownerSubject)
    }
    if (req.defaultProjectId && parsedTargetProj && req.defaultProjectId !== parsedTargetProj.projectId) {
      throw new HttpError(
        400,
        'target_uri_project_mismatch',
        'defaultTargetUri and defaultProjectId refer to different projects',
      )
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
      rebindEndpointId: validatedRebindEndpointId,
      defaultProjectId: effectiveDefaultProjectId,
      defaultTargetUri: req.defaultTargetUri ?? null,
      displayName: req.displayName?.trim() || null,
      appScope: req.appScope ?? null,
      wakeupPolicy: req.wakeupPolicy ?? null,
      debounceWindowMs: req.debounceWindowMs ?? null,
      createdAtMs: nowMs,
      expiresAtMs,
      confirmedEndpointId: null,
      inFlightPoll: null,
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

    // Per-session single-flight guard: prevents concurrent long-poll amplification against upstream!
    const reqVerifyCode = options.verifyCode?.trim() || ''
    if (session.inFlightPoll) {
      if (session.inFlightPoll.verifyCode !== reqVerifyCode) {
        throw new HttpError(
          409,
          'qr_poll_in_progress',
          'Another QR status poll is already in progress for this session',
        )
      }
      session.inFlightPoll.waiters += 1
      return awaitInFlightPoll(session.inFlightPoll, options.signal)
    }

    const controller = new AbortController()
    const promise = this.executeSingleStatusPoll(
      session,
      ownerSubject,
      reqVerifyCode || undefined,
      expiresAt,
      controller.signal,
    )
    const inFlight: InFlightQrPoll = {
      verifyCode: reqVerifyCode,
      controller,
      waiters: 1,
      promise,
    }
    session.inFlightPoll = inFlight
    void promise.finally(() => {
      if (session.inFlightPoll === inFlight) {
        session.inFlightPoll = null
      }
    }).catch(() => {})

    return awaitInFlightPoll(inFlight, options.signal)
  }

  private async executeSingleStatusPoll(
    session: EphemeralWechatQrSession,
    ownerSubject: string,
    verifyCode: string | undefined,
    expiresAt: string,
    signal: AbortSignal,
  ): Promise<WechatQrStatusResponse> {
    const statusResp = await this.protocolClient.getQrcodeStatus({
      qrcode: session.qrcode,
      verifyCode,
      baseUrlOverride: session.activeBaseUrl,
      timeoutMs: this.qrStatusTimeoutMs,
      signal,
    })

    const rawStatus = statusResp.status

    // Handle `scaned_but_redirect`: strictly allowlist redirect_host (`*.weixin.qq.com`)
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
      const botToken = typeof statusResp.bot_token === 'string' ? statusResp.bot_token.trim() : ''
      if (botToken) {
        const resolvedBaseUrl = statusResp.baseurl?.trim()
          ? this.protocolClient.validateBaseUrl(statusResp.baseurl)
          : session.activeBaseUrl

        const preFp = computeWechatBotFingerprint(
          String(statusResp.ilink_bot_id ?? '').trim().toLowerCase() || null,
          String(statusResp.ilink_user_id ?? '').trim().toLowerCase() || null,
        )
        const existingBefore =
          Boolean(session.rebindEndpointId) ||
          rawStatus === 'binded_redirect' ||
          Boolean(
            preFp
              ? await this.ingestService.endpoints.findActiveWechatEndpointByFingerprint(
                  ownerSubject,
                  preFp,
                )
              : null,
          )
        const isRebind = existingBefore
        const firstTimeBind = !isRebind

        const upserted = await this.ingestService.endpoints.upsertWechatIlinkEndpoint({
          ownerSubject,
          rebindEndpointId: session.rebindEndpointId,
          displayName: session.displayName,
          defaultProjectId: session.defaultProjectId,
          ...(session.defaultTargetUri !== null ? { defaultTargetUri: session.defaultTargetUri } : {}),
          appScope: session.appScope,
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
        this.emitWechatBoundPulseCue(ownerSubject, upserted, { firstTimeBind, isRebind, sessionId: session.sessionId })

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
        const redirectFp = computeWechatBotFingerprint(
          statusResp.ilink_bot_id,
          statusResp.ilink_user_id,
        )
        const existing =
          (redirectFp
            ? await this.ingestService.endpoints.findActiveWechatEndpointByFingerprint(
                ownerSubject,
                redirectFp,
              )
            : null) ??
          (session.rebindEndpointId
            ? await this.ingestService.endpoints
                .getEndpointRecordOrThrow(ownerSubject, session.rebindEndpointId)
                .then((r) => (r.kind === 'wechat_ilink' && r.status !== 'revoked' ? r : null))
                .catch(() => null)
            : null) ??
          (await this.ingestService.endpoints.findLatestActiveWechatEndpoint(ownerSubject))
        // Sync with anti-farming: ALWAYS record WeChat fingerprint bind even when `bot_token` is omitted on `binded_redirect`
        await this.ingestService.endpoints.notifyWechatFingerprintBound(
          ownerSubject,
          existing?.id ?? session.rebindEndpointId ?? 'binded_redirect',
          statusResp.ilink_bot_id,
          statusResp.ilink_user_id,
        )
        if (existing) {
          let summary = await this.ingestService.getEndpointSummary(ownerSubject, existing.id)
          if (session.defaultProjectId && existing.defaultProjectId !== session.defaultProjectId) {
            summary = await this.ingestService.updateEndpoint(ownerSubject, existing.id, {
              defaultProjectId: session.defaultProjectId,
            })
          } else if (session.defaultTargetUri && existing.defaultTargetUri !== session.defaultTargetUri) {
            summary = await this.ingestService.updateEndpoint(ownerSubject, existing.id, {
              defaultTargetUri: session.defaultTargetUri,
            })
          }
          session.confirmedEndpointId = existing.id
          void this.ingestService.leaseManager.scanAndSpawnOnce().catch(() => {})
          this.emitWechatBoundPulseCue(ownerSubject, summary, {
            firstTimeBind: false,
            isRebind: true,
            sessionId: session.sessionId,
          })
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

    return WechatQrStatusResponseSchema.parse({
      sessionId: session.sessionId,
      status: mapRawQrStatusToUxStatus(rawStatus),
      rawStatus,
      expiresAt,
      endpoint: null,
    })
  }

  private emitWechatBoundPulseCue(
    ownerSubject: string,
    endpoint: { id: string; defaultProjectId?: string | null; defaultTargetUri?: string | null },
    meta: { firstTimeBind: boolean; isRebind: boolean; sessionId: string },
  ): void {
    const projectId =
      endpoint.defaultProjectId ??
      (endpoint.defaultTargetUri ? (parseProjectIdFromTargetUri(endpoint.defaultTargetUri)?.projectId ?? null) : null)
    this.ingestService.store.eventsBus?.emit('agent_pulse_cue', {
      topic: 'channel.wechat.bound',
      ownerSubject,
      projectId,
      facts: {
        endpointId: endpoint.id,
        channelKind: 'wechat_ilink',
        firstTimeBind: meta.firstTimeBind,
        isRebind: meta.isRebind,
        canReplyInWechat: false,
      },
      idempotencyKey: `wx_bind:${endpoint.id}:${meta.sessionId}`,
    })
  }
}
