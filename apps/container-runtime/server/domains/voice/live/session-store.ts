// Short-lived one-time WebSocket ticket store & active-session limiter for realtime voice live.
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { VoiceLiveProviderKind } from '../../../config/types.ts'
import { HttpError } from '../../../errors.ts'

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

const DEFAULT_TICKET_TTL_MS = 60_000
const DEFAULT_MAX_ACTIVE_PER_SUBJECT = 2

export class VoiceLiveSessionStore {
  private readonly tickets = new Map<string, PendingVoiceLiveTicket>()
  private readonly activeBySubject = new Map<string, Set<string>>()
  private readonly activeCleanups = new Map<string, (reason?: string) => void>()
  private readonly ticketTtlMs: number
  private readonly maxActivePerSubject: number

  constructor(options: { ticketTtlMs?: number; maxActivePerSubject?: number } = {}) {
    this.ticketTtlMs = Math.max(5_000, Math.floor(options.ticketTtlMs ?? DEFAULT_TICKET_TTL_MS))
    this.maxActivePerSubject = Math.max(
      1,
      Math.floor(options.maxActivePerSubject ?? DEFAULT_MAX_ACTIVE_PER_SUBJECT),
    )
  }

  private pruneExpired(nowMs = Date.now()): void {
    for (const [id, ticket] of this.tickets) {
      if (ticket.expiresAtMs <= nowMs) {
        this.tickets.delete(id)
      }
    }
  }

  mintTicket(input: {
    projectId: string
    projectTitle: string
    subject: string
    model: string
    provider: VoiceLiveProviderKind
    sampleRateIn: number
    sampleRateOut: number
  }): PendingVoiceLiveTicket {
    this.pruneExpired()
    const activeCount = this.activeBySubject.get(input.subject)?.size ?? 0
    if (activeCount >= this.maxActivePerSubject) {
      throw new HttpError(
        429,
        'voice_live_concurrency_limit',
        `当前账号已达实时语音并发上限（最多 ${this.maxActivePerSubject} 路）`,
      )
    }
    const sessionId = `vl_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const sessionToken = randomBytes(24).toString('base64url')
    const ticket: PendingVoiceLiveTicket = {
      sessionId,
      sessionToken,
      projectId: input.projectId,
      projectTitle: input.projectTitle,
      subject: input.subject,
      model: input.model,
      provider: input.provider,
      sampleRateIn: input.sampleRateIn,
      sampleRateOut: input.sampleRateOut,
      expiresAtMs: Date.now() + this.ticketTtlMs,
    }
    this.tickets.set(sessionId, ticket)
    return ticket
  }

  /**
   * Validates and atomically consumes a one-time session ticket. Returns `null` if missing,
   * expired, bound to a different project, or token mismatch.
   */
  consumeTicket(
    sessionId: string,
    projectId: string,
    providedToken: string,
  ): PendingVoiceLiveTicket | null {
    this.pruneExpired()
    const ticket = this.tickets.get(sessionId)
    if (!ticket) return null
    if (ticket.projectId !== projectId) return null
    const expectedBuf = Buffer.from(ticket.sessionToken, 'utf8')
    const providedBuf = Buffer.from(providedToken, 'utf8')
    if (expectedBuf.length !== providedBuf.length || !timingSafeEqual(expectedBuf, providedBuf)) {
      return null
    }
    this.tickets.delete(sessionId)
    return ticket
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
    this.tickets.clear()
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
