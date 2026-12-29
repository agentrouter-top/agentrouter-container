// Pod-local HTTP 5xx ring buffer, gate-block in-memory telemetry ring, coalesced PG persistence,
// and bounded retention/overflow pruning for `access_gate_events`.
import type { Pool } from 'pg'
import type {
  GateBlockedEventFields,
  GateEventPersistenceOptions,
  RecentGateMemoryStats,
} from './types.ts'

const MAX_GATE_COALESCE_KEYS = 4_000
const GATE_PRUNE_INTERVAL_MS = 15 * 60_000
const GATE_PRUNE_LAZY_EVERY = 500
const GATE_PRUNE_CHUNK_LIMIT = 2_000
const MAX_RING_MINUTES = 1_440

interface GateMinuteBucket {
  minuteKey: number
  total429: number
  total403: number
  total402: number
  total503: number
  skipped429: number
  skipped403: number
  skipped402: number
  skipped503: number
  totalByCode: Map<string, number>
  skippedByCode: Map<string, number>
}

/** Fixed-memory 1-minute bucketed ring buffer for pod-local HTTP 5xx counts (up to 24h). */
export class HttpErrorRingBuffer {
  private readonly buckets = new Map<number, number>()

  record(nowMs = Date.now()): void {
    const minuteKey = Math.floor(nowMs / 60_000)
    this.buckets.set(minuteKey, (this.buckets.get(minuteKey) ?? 0) + 1)
    if (this.buckets.size > MAX_RING_MINUTES + 16) {
      this.prune(minuteKey)
    }
  }

  count(windowMinutes: number, nowMs = Date.now()): number {
    const clamped = Math.max(1, Math.min(MAX_RING_MINUTES, Math.floor(windowMinutes)))
    const nowMinute = Math.floor(nowMs / 60_000)
    const minMinute = nowMinute - clamped + 1
    let sum = 0
    for (const [key, val] of this.buckets) {
      if (key >= minMinute && key <= nowMinute) {
        sum += val
      } else if (key < nowMinute - MAX_RING_MINUTES) {
        this.buckets.delete(key)
      }
    }
    return sum
  }

  private prune(nowMinute: number): void {
    const cutoff = nowMinute - MAX_RING_MINUTES
    for (const key of this.buckets.keys()) {
      if (key < cutoff) this.buckets.delete(key)
    }
  }
}

export class GateEventAuditTracker {
  private readonly pool: Pool
  private readonly containerId: string
  private readonly gateCoalesceMap = new Map<string, number>()
  private readonly gateMinuteBuckets = new Map<number, GateMinuteBucket>()
  private readonly http5xxRing = new HttpErrorRingBuffer()
  private readonly pendingGateWrites = new Set<Promise<void>>()
  private readonly gateRetentionDays: number
  private readonly gateMaxRows: number
  private readonly gateCoalesceMs: number
  private persistedGateEventsSincePrune = 0
  private pruneTimer: ReturnType<typeof setInterval> | null = null

  constructor(
    pool: Pool,
    containerId: string,
    persistenceOptions: GateEventPersistenceOptions = {},
  ) {
    this.pool = pool
    this.containerId = containerId
    this.gateRetentionDays = Math.max(1, Math.min(30, Math.floor(persistenceOptions.retentionDays ?? 7)))
    this.gateMaxRows = Math.max(1000, Math.min(500_000, Math.floor(persistenceOptions.maxRows ?? 50_000)))
    this.gateCoalesceMs = Math.max(0, Math.min(60_000, Math.floor(persistenceOptions.coalesceMs ?? 5_000)))
    if (persistenceOptions.enablePruneTimer !== false) {
      this.pruneTimer = setInterval(() => {
        void this.pruneAccessGateEvents().catch(() => {})
      }, GATE_PRUNE_INTERVAL_MS)
      this.pruneTimer.unref?.()
    }
  }

  stop(): void {
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer)
      this.pruneTimer = null
    }
  }

  recordHttp5xx(nowMs = Date.now()): void {
    this.http5xxRing.record(nowMs)
  }

  getHttp5xxCount(windowMinutes: number, nowMs = Date.now()): number {
    return this.http5xxRing.count(windowMinutes, nowMs)
  }

  async flushPendingGateWrites(): Promise<void> {
    if (this.pendingGateWrites.size === 0) return
    await Promise.allSettled([...this.pendingGateWrites])
  }

  async pruneAccessGateEvents(): Promise<{ deletedExpired: number; deletedOverflow: number }> {
    let deletedExpired = 0
    let deletedOverflow = 0
    const expRes = await this.pool.query(
      `DELETE FROM access_gate_events
       WHERE id IN (
         SELECT id FROM access_gate_events
         WHERE created_at < NOW() - ($1::int * INTERVAL '1 day')
         ORDER BY id ASC
         LIMIT $2
       )`,
      [this.gateRetentionDays, GATE_PRUNE_CHUNK_LIMIT],
    )
    deletedExpired = expRes.rowCount ?? 0

    const countRes = await this.pool.query(`SELECT COUNT(*)::bigint AS cnt FROM access_gate_events`)
    const totalRows = Number(countRes.rows[0]?.cnt ?? 0)
    if (totalRows > this.gateMaxRows) {
      const toDelete = Math.min(totalRows - this.gateMaxRows, GATE_PRUNE_CHUNK_LIMIT)
      const overRes = await this.pool.query(
        `DELETE FROM access_gate_events
         WHERE id IN (
           SELECT id FROM access_gate_events
           ORDER BY id ASC
           LIMIT $1
         )`,
        [toDelete],
      )
      deletedOverflow = overRes.rowCount ?? 0
    }
    return { deletedExpired, deletedOverflow }
  }

  getRecentGateStats(windowMinutes: number, nowMs = Date.now()): RecentGateMemoryStats {
    const clamped = Math.max(1, Math.min(MAX_RING_MINUTES, Math.floor(windowMinutes)))
    const nowMinute = Math.floor(nowMs / 60_000)
    const minMinute = nowMinute - clamped + 1
    const totalByCode: Record<string, number> = {}
    const skippedByCode: Record<string, number> = {}
    let total429 = 0
    let total403 = 0
    let total402 = 0
    let total503 = 0
    let skipped429 = 0
    let skipped403 = 0
    let skipped402 = 0
    let skipped503 = 0

    for (const [mKey, bucket] of this.gateMinuteBuckets) {
      if (mKey < nowMinute - MAX_RING_MINUTES) {
        this.gateMinuteBuckets.delete(mKey)
        continue
      }
      if (mKey < minMinute || mKey > nowMinute) continue
      total429 += bucket.total429
      total403 += bucket.total403
      total402 += bucket.total402
      total503 += bucket.total503
      skipped429 += bucket.skipped429
      skipped403 += bucket.skipped403
      skipped402 += bucket.skipped402
      skipped503 += bucket.skipped503
      for (const [code, cnt] of bucket.totalByCode) {
        totalByCode[code] = (totalByCode[code] ?? 0) + cnt
      }
      for (const [code, cnt] of bucket.skippedByCode) {
        skippedByCode[code] = (skippedByCode[code] ?? 0) + cnt
      }
    }
    return {
      total429,
      total403,
      total402,
      total503,
      skipped429,
      skipped403,
      skipped402,
      skipped503,
      totalByCode,
      skippedByCode,
    }
  }

  logGateBlocked(fields: GateBlockedEventFields): Promise<void> {
    const nowMs = Date.now()
    const payload: Record<string, unknown> = {
      event: 'access_gate_blocked',
      code: fields.code,
      status: fields.status,
      subjectId: fields.subjectId,
      ...(fields.projectId !== undefined ? { projectId: fields.projectId } : {}),
      ...(fields.scope !== undefined ? { scope: fields.scope } : {}),
      ...(fields.current !== undefined ? { current: fields.current } : {}),
      ...(fields.limit !== undefined ? { limit: fields.limit } : {}),
      ...(fields.reason !== undefined ? { reason: fields.reason } : {}),
      timestamp: new Date(nowMs).toISOString(),
    }
    console.warn(JSON.stringify(payload))

    // Only persist valid gate HTTP statuses (402/403/429/503) — ZERO PII / ZERO client IP
    if (fields.status !== 402 && fields.status !== 403 && fields.status !== 429 && fields.status !== 503) {
      return Promise.resolve()
    }

    const minuteKey = Math.floor(nowMs / 60_000)
    let bucket = this.gateMinuteBuckets.get(minuteKey)
    if (!bucket) {
      bucket = {
        minuteKey,
        total429: 0,
        total403: 0,
        total402: 0,
        total503: 0,
        skipped429: 0,
        skipped403: 0,
        skipped402: 0,
        skipped503: 0,
        totalByCode: new Map(),
        skippedByCode: new Map(),
      }
      this.gateMinuteBuckets.set(minuteKey, bucket)
      if (this.gateMinuteBuckets.size > MAX_RING_MINUTES + 16) {
        const cutoff = minuteKey - MAX_RING_MINUTES
        for (const k of this.gateMinuteBuckets.keys()) {
          if (k < cutoff) this.gateMinuteBuckets.delete(k)
        }
      }
    }

    if (fields.status === 429) bucket.total429 += 1
    else if (fields.status === 403) bucket.total403 += 1
    else if (fields.status === 402) bucket.total402 += 1
    else if (fields.status === 503) bucket.total503 += 1
    bucket.totalByCode.set(fields.code, (bucket.totalByCode.get(fields.code) ?? 0) + 1)

    const coalesceKey = `${fields.subjectId}:${fields.code}:${fields.scope ?? ''}`
    const lastPersisted = this.gateCoalesceMap.get(coalesceKey)
    if (
      this.gateCoalesceMs > 0 &&
      lastPersisted !== undefined &&
      nowMs - lastPersisted < this.gateCoalesceMs
    ) {
      if (fields.status === 429) bucket.skipped429 += 1
      else if (fields.status === 403) bucket.skipped403 += 1
      else if (fields.status === 402) bucket.skipped402 += 1
      else if (fields.status === 503) bucket.skipped503 += 1
      bucket.skippedByCode.set(fields.code, (bucket.skippedByCode.get(fields.code) ?? 0) + 1)
      return Promise.resolve()
    }

    if (!this.gateCoalesceMap.has(coalesceKey) && this.gateCoalesceMap.size >= MAX_GATE_COALESCE_KEYS) {
      const oldestKey = this.gateCoalesceMap.keys().next().value
      if (oldestKey !== undefined) this.gateCoalesceMap.delete(oldestKey)
    }
    this.gateCoalesceMap.set(coalesceKey, nowMs)
    this.persistedGateEventsSincePrune += 1
    const shouldLazyPrune = this.persistedGateEventsSincePrune >= GATE_PRUNE_LAZY_EVERY
    if (shouldLazyPrune) {
      this.persistedGateEventsSincePrune = 0
    }

    const writePromise = this.pool
      .query(
        `INSERT INTO access_gate_events (
           container_id, subject, project_id, code, http_status,
           scope, current_value, limit_value, reason, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())`,
        [
          this.containerId,
          fields.subjectId.slice(0, 256),
          fields.projectId ? fields.projectId.slice(0, 128) : null,
          fields.code.slice(0, 96),
          fields.status,
          fields.scope ? fields.scope.slice(0, 64) : null,
          fields.current !== undefined && Number.isFinite(fields.current)
            ? Math.max(0, Math.floor(fields.current))
            : null,
          fields.limit !== undefined && Number.isFinite(fields.limit)
            ? Math.max(0, Math.floor(fields.limit))
            : null,
          fields.reason ? fields.reason.slice(0, 128) : null,
        ],
      )
      .then(() => {
        if (shouldLazyPrune) {
          return this.pruneAccessGateEvents().then(() => undefined)
        }
        return undefined
      })
      .catch(() => {})
      .finally(() => {
        this.pendingGateWrites.delete(writePromise)
      })
    this.pendingGateWrites.add(writePromise)

    // Bounded fail-open wait (max 250ms) so healthy PG/PGlite writes finish cleanly
    // before HTTP error response returns while DB stalls NEVER delay/mask 429/403/503.
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 250)
      timer.unref?.()
      void writePromise.finally(() => {
        clearTimeout(timer)
        resolve()
      })
    })
  }
}
