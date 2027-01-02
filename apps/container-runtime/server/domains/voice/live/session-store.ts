// Stateless HMAC-signed short-lived single-use WebSocket tickets & active-session limiter for
// realtime voice live. Safe across rolling pods / multi-replica deployments sharing `sessionSecret`,
// while preventing single-pod replay via an expiring in-memory `consumedJtis` table.
import { createHmac, randomUUID } from 'node:crypto'
import type { VoiceLiveProviderKind } from '../../../config/types.ts'
import { HttpError } from '../../../errors.ts'
import { signToken, verifyToken } from '../../auth/token-crypto.ts'

export interface PendingVoiceLiveTicket {
  sessionId: string
  sessionToken: string
  projectId: string
  projectTitle: string
  subject: string
  model: string
  provider: VoiceLiveProviderKind
  sampleRateIn: number
  sampleRateOut: number
  expiresAtMs: number
}

interface VoiceLiveTicketPayload {
  typ: typeof VOICE_LIVE_TICKET_TYP
  jti: string
  sid: string
  pid: string
  sub: string
  ttl: string
  mdl: string
  prv: VoiceLiveProviderKind
  sri: number
  sro: number
  iat: number
  exp: number
  expMs: number
}

const VOICE_LIVE_TICKET_DOMAIN = 'ar:voice_live_ticket:v1'
const VOICE_LIVE_TICKET_TYP = 'voice_live_ticket'
const DEFAULT_TICKET_TTL_MS = 60_000
const DEFAULT_MAX_ACTIVE_PER_SUBJECT = 2
const MAX_TITLE_IN_TICKET_CHARS = 160

function deriveVoiceLiveTicketKey(secret: string): string {
  return createHmac('sha256', secret).update(VOICE_LIVE_TICKET_DOMAIN).digest('hex')
}

export class VoiceLiveSessionStore {
  /** Single-use replay guard mapping consumed `jti` -> expiry epoch ms. */
  private readonly consumedJtis = new Map<string, number>()
  private readonly activeBySubject = new Map<string, Set<string>>()
  private readonly activeCleanups = new Map<string, (reason?: string) => void>()
  private readonly ticketTtlMs: number
  private readonly maxActivePerSubject: number
  private readonly defaultSecret: string | null

  constructor(
    options: {
      ticketTtlMs?: number
      maxActivePerSubject?: number
      secret?: string
    } = {},
  ) {
    this.ticketTtlMs = Math.max(1_000, Math.floor(options.ticketTtlMs ?? DEFAULT_TICKET_TTL_MS))
    this.maxActivePerSubject = Math.max(
      1,
      Math.floor(options.maxActivePerSubject ?? DEFAULT_MAX_ACTIVE_PER_SUBJECT),
    )
    this.defaultSecret = options.secret?.trim() || null
  }

  private resolveSecret(explicitSecret?: string): string | null {
    const clean = explicitSecret?.trim() || this.defaultSecret
    return clean && clean.length > 0 ? clean : null
  }

  private pruneExpiredJtis(nowMs = Date.now()): void {
    for (const [jti, expMs] of this.consumedJtis) {
      if (expMs <= nowMs) {
        this.consumedJtis.delete(jti)
      }
    }
  }

  mintTicket(
    input: {
      projectId: string
      projectTitle: string
      subject: string
      model: string
      provider: VoiceLiveProviderKind
      sampleRateIn: number
      sampleRateOut: number
    },
    secret?: string,
  ): PendingVoiceLiveTicket {
    const signingSecret = this.resolveSecret(secret)
    if (!signingSecret) {
      throw new HttpError(
        500,
        'voice_live_ticket_secret_missing',
        'Voice live ticket signing secret is not configured',
      )
    }

    const nowMs = Date.now()
    this.pruneExpiredJtis(nowMs)
    const activeCount = this.activeBySubject.get(input.subject)?.size ?? 0
    if (activeCount >= this.maxActivePerSubject) {
      throw new HttpError(
        429,
        'voice_live_concurrency_limit',
        `当前账号已达实时语音并发上限（最多 ${this.maxActivePerSubject} 路）`,
      )
    }

    const sessionId = `vl_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const jti = randomUUID().replace(/-/g, '')
    const expiresAtMs = nowMs + this.ticketTtlMs
    const safeTitle = input.projectTitle.slice(0, MAX_TITLE_IN_TICKET_CHARS)

    const payload: VoiceLiveTicketPayload = {
      typ: VOICE_LIVE_TICKET_TYP,
      jti,
      sid: sessionId,
      pid: input.projectId,
      sub: input.subject,
      ttl: safeTitle,
      mdl: input.model,
      prv: input.provider,
      sri: input.sampleRateIn,
      sro: input.sampleRateOut,
      iat: Math.floor(nowMs / 1000),
      exp: Math.ceil(expiresAtMs / 1000),
      expMs: expiresAtMs,
    }
    const sessionToken = signToken(payload, deriveVoiceLiveTicketKey(signingSecret))

    return {
      sessionId,
      sessionToken,
      projectId: input.projectId,
      projectTitle: safeTitle,
      subject: input.subject,
      model: input.model,
      provider: input.provider,
      sampleRateIn: input.sampleRateIn,
      sampleRateOut: input.sampleRateOut,
      expiresAtMs,
    }
  }

  /**
   * Cryptographically verifies a stateless HMAC-signed ticket and marks its `jti` as consumed
   * in memory. Succeeds across pods sharing the same `secret`, while rejecting tampered, expired,
   * cross-project, cross-session, non-ticket (`ar_session`), or replayed tokens.
   */
  consumeTicket(
    sessionId: string,
    projectId: string,
    providedToken: string,
    secret?: string,
  ): PendingVoiceLiveTicket | null {
    const signingSecret = this.resolveSecret(secret)
    if (!signingSecret || !providedToken) return null

    const nowMs = Date.now()
    this.pruneExpiredJtis(nowMs)

    const payload = verifyToken<VoiceLiveTicketPayload>(
      providedToken,
      deriveVoiceLiveTicketKey(signingSecret),
    )
    if (!payload || typeof payload !== 'object') return null
    if (payload.typ !== VOICE_LIVE_TICKET_TYP) return null
    if (typeof payload.jti !== 'string' || payload.jti.length === 0) return null
    if (payload.sid !== sessionId || payload.pid !== projectId) return null
    if (typeof payload.sub !== 'string' || payload.sub.length === 0) return null
    if (typeof payload.mdl !== 'string' || payload.mdl.length === 0) return null
    if (payload.prv !== 'gemini' && payload.prv !== 'moss_live') return null
    if (
      typeof payload.sri !== 'number' ||
      !Number.isFinite(payload.sri) ||
      payload.sri <= 0 ||
      typeof payload.sro !== 'number' ||
      !Number.isFinite(payload.sro) ||
      payload.sro <= 0
    ) {
      return null
    }
    if (typeof payload.expMs !== 'number' || !Number.isFinite(payload.expMs) || payload.expMs <= nowMs) {
      return null
    }
    if (this.consumedJtis.has(payload.jti)) {
      return null
    }

    this.consumedJtis.set(payload.jti, payload.expMs)
    return {
      sessionId: payload.sid,
      sessionToken: providedToken,
      projectId: payload.pid,
      projectTitle: typeof payload.ttl === 'string' ? payload.ttl : '',
      subject: payload.sub,
      model: payload.mdl,
      provider: payload.prv,
      sampleRateIn: payload.sri,
      sampleRateOut: payload.sro,
      expiresAtMs: payload.expMs,
    }
  }

  registerActive(sessionId: string, subject: string, cleanup: (reason?: string) => void): boolean {
    const set = this.activeBySubject.get(subject) ?? new Set<string>()
    if (set.size >= this.maxActivePerSubject) {
      return false
    }
    set.add(sessionId)
    this.activeBySubject.set(subject, set)
    this.activeCleanups.set(sessionId, cleanup)
    return true
  }

  unregisterActive(sessionId: string, subject: string): void {
    this.activeCleanups.delete(sessionId)
    const set = this.activeBySubject.get(subject)
    if (!set) return
    set.delete(sessionId)
    if (set.size === 0) {
      this.activeBySubject.delete(subject)
    }
  }

  closeAll(reason = 'server_restarting'): void {
    this.consumedJtis.clear()
    for (const cleanup of [...this.activeCleanups.values()]) {
      try {
        cleanup(reason)
      } catch {
        // ignore
      }
    }
    this.activeCleanups.clear()
    this.activeBySubject.clear()
  }
}
