// Tier 1a & Tier 1b in-memory Frontdesk concurrency guard and per-account / per-IP sliding-window rate limiter.
import type { AiAccessGateConfig } from '../config.ts'
import type { TurnGateCheckInput } from './types.ts'

const SLIDING_WINDOW_MS = 60_000
// Only pre-reply Lane 1 Frontdesk stages count as an active frontdesk turn.
// `dispatching` and `replying` are post-reply completion stages and MUST NOT block new customer messages.
const ACTIVE_FRONTDESK_COORDINATOR_STAGES = new Set(['received', 'triaging'])
const MAX_TRACKED_CLEARED_TURNS = 2_000

export type RateLimiterConfig = Pick<
  AiAccessGateConfig,
  | 'concurrentTurnLockEnabled'
  | 'inFlightTurnTtlSeconds'
  | 'rateLimitTurnsPerMinute'
  | 'rateLimitIpTurnsPerMinute'
>

export interface SlidingWindowCheckResult {
  ok: boolean
  current: number
  retryAfterSeconds: number
}

export class TurnConcurrencyAndRateLimiter {
  private readonly config: RateLimiterConfig
  private readonly accountTimestamps = new Map<string, number[]>()
  private readonly ipTimestamps = new Map<string, number[]>()
  private readonly inFlightTurns = new Map<string, number>()
  private readonly lastTurnClearedAt = new Map<string, number>()

  constructor(config: RateLimiterConfig) {
    this.config = config
  }

  getInFlightTurnCount(nowMs = Date.now()): number {
    const ttlMs = this.config.inFlightTurnTtlSeconds * 1000
    for (const [pid, startedAt] of this.inFlightTurns) {
      if (nowMs - startedAt >= ttlMs) {
        this.inFlightTurns.delete(pid)
      }
    }
    return this.inFlightTurns.size
  }

  markTurnInFlight(projectId: string, nowMs = Date.now()): void {
    if (!this.config.concurrentTurnLockEnabled) return
    this.lastTurnClearedAt.delete(projectId)
    this.inFlightTurns.set(projectId, nowMs)
  }

  clearTurnInFlight(projectId: string, nowMs = Date.now()): void {
    this.inFlightTurns.delete(projectId)
    if (this.lastTurnClearedAt.size >= MAX_TRACKED_CLEARED_TURNS && !this.lastTurnClearedAt.has(projectId)) {
      const ttlMs = this.config.inFlightTurnTtlSeconds * 1000
      for (const [key, clearedAt] of this.lastTurnClearedAt) {
        if (nowMs - clearedAt >= ttlMs) {
          this.lastTurnClearedAt.delete(key)
        }
        if (this.lastTurnClearedAt.size < MAX_TRACKED_CLEARED_TURNS) break
      }
      if (this.lastTurnClearedAt.size >= MAX_TRACKED_CLEARED_TURNS) {
        const oldestKey = this.lastTurnClearedAt.keys().next().value
        if (oldestKey !== undefined) this.lastTurnClearedAt.delete(oldestKey)
      }
    }
    this.lastTurnClearedAt.set(projectId, nowMs)
  }

  checkProjectTurnInFlight(
    projectId: string,
    studioStatus: TurnGateCheckInput['studioStatus'],
    nowMs: number,
  ): { inFlight: boolean; reason?: string } {
    const ttlMs = this.config.inFlightTurnTtlSeconds * 1000
    const trackedAt = this.inFlightTurns.get(projectId)
    if (trackedAt !== undefined) {
      if (nowMs - trackedAt < ttlMs) {
        return { inFlight: true, reason: 'in_flight_turn' }
      }
      this.inFlightTurns.delete(projectId)
    }

    // IMPORTANT: `studioStatus.state === 'running'` tracks asynchronous Lane 2 background specialist
    // workers (which legitimately run for minutes while Lane 1 Frontdesk accepts new customer turns).
    // Never treat `studioStatus.state === 'running'` as a Frontdesk turn lock; only check genuine
    // pre-reply Frontdesk coordinator stages (`received` / `triaging`) that have not already been
    // superseded by a subsequent Frontdesk reply (`clearTurnInFlight`).
    if (studioStatus) {
      const updatedMs = studioStatus.updatedAt ? Date.parse(studioStatus.updatedAt) : Number.NaN
      const fresh = Number.isFinite(updatedMs) ? nowMs - updatedMs < ttlMs : false
      const clearedAt = this.lastTurnClearedAt.get(projectId)
      const supersededByReply = clearedAt !== undefined && updatedMs <= clearedAt
      if (
        fresh &&
        !supersededByReply &&
        studioStatus.coordinatorStage &&
        ACTIVE_FRONTDESK_COORDINATOR_STAGES.has(studioStatus.coordinatorStage)
      ) {
        return { inFlight: true, reason: `coordinator_stage:${studioStatus.coordinatorStage}` }
      }
    }

    return { inFlight: false }
  }

  checkAccountRateLimit(subject: string, nowMs: number): SlidingWindowCheckResult {
    return this.checkSlidingWindow(
      this.accountTimestamps,
      subject,
      this.config.rateLimitTurnsPerMinute,
      nowMs,
    )
  }

  checkIpRateLimit(clientIp: string, nowMs: number): SlidingWindowCheckResult {
    return this.checkSlidingWindow(
      this.ipTimestamps,
      clientIp,
      this.config.rateLimitIpTurnsPerMinute,
      nowMs,
    )
  }

  private checkSlidingWindow(
    bucketMap: Map<string, number[]>,
    key: string,
    limit: number,
    nowMs: number,
  ): SlidingWindowCheckResult {
    if (limit <= 0) return { ok: true, current: 0, retryAfterSeconds: 0 }
    const cutoff = nowMs - SLIDING_WINDOW_MS
    const existing = (bucketMap.get(key) ?? []).filter((ts) => ts > cutoff)
    if (existing.length >= limit) {
      const oldest = existing[0]!
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + SLIDING_WINDOW_MS - nowMs) / 1000))
      bucketMap.set(key, existing)
      return { ok: false, current: existing.length, retryAfterSeconds }
    }
    existing.push(nowMs)
    bucketMap.set(key, existing)
    return { ok: true, current: existing.length, retryAfterSeconds: 0 }
  }
}
