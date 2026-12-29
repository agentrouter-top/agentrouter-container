// Lightweight Turn SLA & Executor-Offline Watchdog:
// - Counts live online executors across `watch_workers` and `bridge_executors`.
// - Detects open projects whose latest customer `text`/`voice` message has received NO subsequent
//   agent/assistant/system reply after `stalledThresholdMs` (default 45s) and emits strictly ONE
//   deduplicated `ops.supply_alert` signal (`idempotencyKey: turn_stalled:<projectId>:<customerSeq>`)
//   pushed live over SSE so operators wake immediately without polling.
import type { EventEmitter } from 'node:events'
import type { Pool } from 'pg'
import { withTransaction } from '../../db.ts'
import {
  emitPlatformSignalLive,
  ensureSignalBusSchema,
  insertPlatformSignalTx,
} from './platform-signals-repo.ts'

export const DEFAULT_TURN_SLA_POLL_INTERVAL_MS = 15_000
export const DEFAULT_TURN_SLA_STALLED_MS = 45_000
export const DEFAULT_EXECUTOR_ONLINE_TTL_MS = 90_000

const TERMINAL_OR_BLOCKED_PROJECT_STATUSES = [
  'completed',
  'closed',
  'cancelled',
  'archived',
  'paused',
  'blocked_payment',
  'blocked_quota',
] as const

export interface StalledTurnCandidate {
  projectId: string
  subject: string
  title: string
  status: string
  claimedBy: string | null
  customerSeq: number
  customerAt: Date
  eventKind: string
}

export interface TurnSlaSweepResult {
  executorOnlineCount: number
  stalledCount: number
  emittedCount: number
  deduplicatedCount: number
  emittedSignalIds: string[]
}

export async function countOnlineExecutors(
  pool: Pool,
  onlineTtlMs = DEFAULT_EXECUTOR_ONLINE_TTL_MS,
): Promise<number> {
  const ttlMs = Math.max(5_000, Math.floor(onlineTtlMs))
  try {
    const { rows } = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt
       FROM (
         SELECT worker_id AS id
         FROM watch_workers
         WHERE status = 'online'
           AND draining = FALSE
           AND last_heartbeat_at >= NOW() - ($1::bigint * INTERVAL '1 millisecond')
         UNION
         SELECT executor_id AS id
         FROM bridge_executors
         WHERE status = 'online'
           AND last_seen_at >= NOW() - ($1::bigint * INTERVAL '1 millisecond')
       ) AS online_executors`,
      [ttlMs],
    )
    return Math.max(0, Number(rows[0]?.cnt ?? 0))
  } catch {
    // Fallback for minimal test pools where watch_workers DDL has not been initialized yet
    try {
      const { rows } = await pool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt
         FROM bridge_executors
         WHERE status = 'online'
           AND last_seen_at >= NOW() - ($1::bigint * INTERVAL '1 millisecond')`,
        [ttlMs],
      )
      return Math.max(0, Number(rows[0]?.cnt ?? 0))
    } catch {
      return 0
    }
  }
}

export async function findStalledCustomerTurns(
  pool: Pool,
  options: { now?: Date; stalledThresholdMs?: number; limit?: number } = {},
): Promise<StalledTurnCandidate[]> {
  const now = options.now ?? new Date()
  const thresholdMs = Math.max(1_000, Math.floor(options.stalledThresholdMs ?? DEFAULT_TURN_SLA_STALLED_MS))
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)))

  const { rows } = await pool.query<{
    project_id: string
    subject: string
    title: string
    status: string
    claimed_by: string | null
    customer_seq: string | number
    customer_at: Date | string
    event_kind: string | null
  }>(
    `WITH latest_customer_turn AS (
       SELECT DISTINCT ON (e.project_id)
         e.project_id,
         e.seq AS customer_seq,
         e.created_at AS customer_at,
         COALESCE(e.payload->>'kind', 'text') AS event_kind
       FROM project_events e
       JOIN projects p ON p.id = e.project_id
       WHERE p.archived_at IS NULL
         AND p.purged_at IS NULL
         AND p.status <> ALL($3::text[])
         AND e.actor_role = 'customer'
         AND COALESCE(e.payload->>'kind', 'text') IN ('text', 'voice')
         AND e.created_at >= $1::timestamptz - INTERVAL '24 hours'
       ORDER BY e.project_id, e.seq DESC
     )
     SELECT
       l.project_id,
       p.subject,
       p.title,
       p.status,
       p.claimed_by,
       l.customer_seq,
       l.customer_at,
       l.event_kind
     FROM latest_customer_turn l
     JOIN projects p ON p.id = l.project_id
     WHERE l.customer_at <= $1::timestamptz - ($2::bigint * INTERVAL '1 millisecond')
       AND NOT EXISTS (
         SELECT 1
         FROM project_events r
         WHERE r.project_id = l.project_id
           AND r.seq > l.customer_seq
           AND r.actor_role IN ('agent', 'assistant', 'operator', 'system')
       )
     ORDER BY l.customer_at ASC
     LIMIT $4`,
    [now.toISOString(), thresholdMs, [...TERMINAL_OR_BLOCKED_PROJECT_STATUSES], limit],
  )

  return rows.map((r) => ({
    projectId: String(r.project_id),
    subject: String(r.subject),
    title: String(r.title),
    status: String(r.status),
    claimedBy: r.claimed_by ? String(r.claimed_by) : null,
    customerSeq: Number(r.customer_seq),
    customerAt: r.customer_at instanceof Date ? r.customer_at : new Date(r.customer_at),
    eventKind: String(r.event_kind ?? 'text'),
  }))
}

export async function runTurnSlaSweepOnce(input: {
  pool: Pool
  eventsBus?: EventEmitter
  executorOnlineTtlMs?: number
  stalledThresholdMs?: number
  now?: Date
}): Promise<TurnSlaSweepResult> {
  const now = input.now ?? new Date()
  await ensureSignalBusSchema(input.pool)
  const executorOnlineCount = await countOnlineExecutors(
    input.pool,
    input.executorOnlineTtlMs ?? DEFAULT_EXECUTOR_ONLINE_TTL_MS,
  )
  const stalled = await findStalledCustomerTurns(input.pool, {
    now,
    stalledThresholdMs: input.stalledThresholdMs ?? DEFAULT_TURN_SLA_STALLED_MS,
  })

  let emittedCount = 0
  let deduplicatedCount = 0
  const emittedSignalIds: string[] = []

  for (const turn of stalled) {
    const stalledSeconds = Math.max(1, Math.floor((now.getTime() - turn.customerAt.getTime()) / 1000))
    const kind = executorOnlineCount === 0 ? 'executor_offline' : 'turn_stalled'
    const severity = executorOnlineCount === 0 ? 'critical' : 'high'
    const idempotencyKey = `turn_stalled:${turn.projectId}:${turn.customerSeq}`
    const title =
      executorOnlineCount === 0
        ? `无在线执行节点：项目消息已等待 ${stalledSeconds}s 未认领`
        : `客户消息响应超时：已等待 ${stalledSeconds}s 未收到 Agent 回复`
    const summary =
      executorOnlineCount === 0
        ? `项目「${turn.title}」(${turn.projectId}) 的客户 ${turn.eventKind} 消息 (seq=${turn.customerSeq}) 已等待 ${stalledSeconds}s，当前在线 Watch 执行节点数为 0，请立即检查执行端。`
        : `项目「${turn.title}」(${turn.projectId}) 的客户 ${turn.eventKind} 消息 (seq=${turn.customerSeq}) 已等待 ${stalledSeconds}s 仍无 Agent 活动（在线执行节点: ${executorOnlineCount}）。`

    const inserted = await withTransaction(input.pool, (client) =>
      insertPlatformSignalTx(client, {
        topic: 'ops.supply_alert',
        severity,
        source: 'system',
        projectId: turn.projectId,
        subject: turn.subject,
        actorRole: 'system',
        actorId: 'turn-sla-watchdog',
        title,
        summary,
        payload: {
          kind,
          projectId: turn.projectId,
          projectTitle: turn.title,
          customerEventSeq: turn.customerSeq,
          eventKind: turn.eventKind,
          stalledSeconds,
          executorOnlineCount,
          claimedBy: turn.claimedBy,
        },
        idempotencyKey,
      }),
    )

    if (inserted.deduplicated) {
      deduplicatedCount += 1
    } else {
      emittedCount += 1
      emittedSignalIds.push(inserted.signal.id)
      emitPlatformSignalLive(input.pool, inserted.signal, input.eventsBus)
    }
  }

  return {
    executorOnlineCount,
    stalledCount: stalled.length,
    emittedCount,
    deduplicatedCount,
    emittedSignalIds,
  }
}

export class TurnSlaWatchdog {
  private readonly pool: Pool
  private readonly eventsBus?: EventEmitter
  private readonly executorOnlineTtlMs: number
  private readonly pollIntervalMs: number
  private readonly stalledThresholdMs: number
  private timer: ReturnType<typeof setInterval> | null = null
  private inFlight: Promise<void> | null = null
  private stopped = false

  constructor(options: {
    pool: Pool
    eventsBus?: EventEmitter
    executorOnlineTtlMs?: number
    pollIntervalMs?: number
    stalledThresholdMs?: number
  }) {
    this.pool = options.pool
    this.eventsBus = options.eventsBus
    this.executorOnlineTtlMs = options.executorOnlineTtlMs ?? DEFAULT_EXECUTOR_ONLINE_TTL_MS
    this.pollIntervalMs = Math.max(1_000, Math.floor(options.pollIntervalMs ?? DEFAULT_TURN_SLA_POLL_INTERVAL_MS))
    this.stalledThresholdMs = Math.max(5_000, Math.floor(options.stalledThresholdMs ?? DEFAULT_TURN_SLA_STALLED_MS))
  }

  start(): void {
    if (this.timer || this.stopped) return
    const tick = () => {
      if (this.stopped || this.inFlight) return
      const run = runTurnSlaSweepOnce({
        pool: this.pool,
        eventsBus: this.eventsBus,
        executorOnlineTtlMs: this.executorOnlineTtlMs,
        stalledThresholdMs: this.stalledThresholdMs,
      })
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => {
          if (this.inFlight === run) this.inFlight = null
        })
      this.inFlight = run
    }
    this.timer = setInterval(tick, this.pollIntervalMs)
    this.timer.unref?.()
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (this.inFlight) {
      await this.inFlight.catch(() => undefined)
    }
  }
}
