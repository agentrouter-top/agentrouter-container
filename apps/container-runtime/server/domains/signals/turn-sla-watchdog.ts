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
export const DEFAULT_TURN_SLA_ACTIVE_RUN_STALLED_MS = 300_000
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
  activelyClaimed: boolean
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

export interface ExecutorLivenessSnapshot {
  executorOnlineCount: number
  executorOnline: boolean
  lastExecutorHeartbeatAt: string | null
}

export interface ProjectFreshnessSnapshot extends ExecutorLivenessSnapshot {
  lastTurnProgressAt: string | null
}

function toIsoTimestampOrNull(val: unknown): string | null {
  if (val === null || val === undefined) return null
  if (val instanceof Date) return Number.isFinite(val.getTime()) ? val.toISOString() : null
  if (typeof val === 'string' && val.trim()) {
    const parsed = Date.parse(val)
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null
  }
  return null
}

function pickLatestIsoTimestamp(a: string | null, b: string | null): string | null {
  if (!a) return b
  if (!b) return a
  return Date.parse(b) > Date.parse(a) ? b : a
}

export async function getExecutorLivenessSnapshot(
  pool: Pool,
  onlineTtlMs = DEFAULT_EXECUTOR_ONLINE_TTL_MS,
): Promise<ExecutorLivenessSnapshot> {
  const ttlMs = Math.max(5_000, Math.floor(onlineTtlMs))
  try {
    const { rows } = await pool.query<{
      online_cnt: number
      last_heartbeat_at: Date | string | null
    }>(
      `SELECT
         COUNT(DISTINCT CASE WHEN is_online THEN id END)::int AS online_cnt,
         MAX(seen_at) AS last_heartbeat_at
       FROM (
         SELECT
           worker_id AS id,
           last_heartbeat_at AS seen_at,
           (status = 'online'
             AND draining = FALSE
             AND last_heartbeat_at >= NOW() - ($1::bigint * INTERVAL '1 millisecond')) AS is_online
         FROM watch_workers
         UNION ALL
         SELECT
           executor_id AS id,
           last_seen_at AS seen_at,
           (status = 'online'
             AND last_seen_at >= NOW() - ($1::bigint * INTERVAL '1 millisecond')) AS is_online
         FROM bridge_executors
       ) AS combined_executors`,
      [ttlMs],
    )
    const count = Math.max(0, Number(rows[0]?.online_cnt ?? 0))
    return {
      executorOnlineCount: count,
      executorOnline: count > 0,
      lastExecutorHeartbeatAt: toIsoTimestampOrNull(rows[0]?.last_heartbeat_at),
    }
  } catch {
    // Fallback for minimal test pools where watch_workers DDL has not been initialized yet
    try {
      const { rows } = await pool.query<{
        online_cnt: number
        last_heartbeat_at: Date | string | null
      }>(
        `SELECT
           COUNT(DISTINCT CASE WHEN status = 'online' AND last_seen_at >= NOW() - ($1::bigint * INTERVAL '1 millisecond') THEN executor_id END)::int AS online_cnt,
           MAX(last_seen_at) AS last_heartbeat_at
         FROM bridge_executors`,
        [ttlMs],
      )
      const count = Math.max(0, Number(rows[0]?.online_cnt ?? 0))
      return {
        executorOnlineCount: count,
        executorOnline: count > 0,
        lastExecutorHeartbeatAt: toIsoTimestampOrNull(rows[0]?.last_heartbeat_at),
      }
    } catch {
      return {
        executorOnlineCount: 0,
        executorOnline: false,
        lastExecutorHeartbeatAt: null,
      }
    }
  }
}

export async function countOnlineExecutors(
  pool: Pool,
  onlineTtlMs = DEFAULT_EXECUTOR_ONLINE_TTL_MS,
): Promise<number> {
  const snapshot = await getExecutorLivenessSnapshot(pool, onlineTtlMs)
  return snapshot.executorOnlineCount
}

export async function getProjectLastTurnProgressAt(
  pool: Pool,
  project: { id: string; studioStatus?: { updatedAt?: string | null } | null },
  options: {
    hideWorking?: boolean
    visibleEvents?: ReadonlyArray<{ actor: { role: string }; payload?: { kind?: string }; createdAt: string }>
  } = {},
): Promise<string | null> {
  if (options.hideWorking) {
    if (options.visibleEvents) {
      let latest: string | null = null
      for (const evt of options.visibleEvents) {
        if (evt.actor.role === 'customer' || evt.payload?.kind === 'turn_status') continue
        latest = pickLatestIsoTimestamp(latest, toIsoTimestampOrNull(evt.createdAt))
      }
      return latest
    }
    try {
      const { rows } = await pool.query<{ created_at: Date | string | null }>(
        `SELECT created_at
         FROM project_events
         WHERE project_id = $1
           AND actor_role <> 'customer'
           AND COALESCE(payload->>'kind', '') IN (
             'text', 'card', 'ui_component', 'system_notice', 'milestone', 'annotation_resolution'
           )
         ORDER BY seq DESC
         LIMIT 1`,
        [project.id],
      )
      return toIsoTimestampOrNull(rows[0]?.created_at)
    } catch {
      return null
    }
  }

  let latestEventAt: string | null = null
  try {
    const { rows } = await pool.query<{ created_at: Date | string | null }>(
      `SELECT created_at
       FROM project_events
       WHERE project_id = $1
         AND actor_role <> 'customer'
         AND COALESCE(payload->>'kind', '') <> 'turn_status'
       ORDER BY seq DESC
       LIMIT 1`,
      [project.id],
    )
    latestEventAt = toIsoTimestampOrNull(rows[0]?.created_at)
  } catch {
    latestEventAt = null
  }
  const studioUpdatedAt = toIsoTimestampOrNull(project.studioStatus?.updatedAt ?? null)
  return pickLatestIsoTimestamp(latestEventAt, studioUpdatedAt)
}

export async function getProjectFreshnessSnapshot(
  pool: Pool,
  project: { id: string; studioStatus?: { updatedAt?: string | null } | null },
  options: {
    onlineTtlMs?: number
    hideWorking?: boolean
    visibleEvents?: ReadonlyArray<{ actor: { role: string }; payload?: { kind?: string }; createdAt: string }>
  } = {},
): Promise<ProjectFreshnessSnapshot> {
  const liveness = await getExecutorLivenessSnapshot(
    pool,
    options.onlineTtlMs ?? DEFAULT_EXECUTOR_ONLINE_TTL_MS,
  )
  const lastTurnProgressAt = await getProjectLastTurnProgressAt(pool, project, {
    hideWorking: options.hideWorking,
    visibleEvents: options.visibleEvents,
  })
  return {
    ...liveness,
    lastTurnProgressAt,
  }
}

function toEpochMsOrNull(val: unknown): number | null {
  if (val === null || val === undefined) return null
  if (val instanceof Date) return Number.isFinite(val.getTime()) ? val.getTime() : null
  if (typeof val === 'string' && val.trim()) {
    const parsed = Date.parse(val)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

async function queryOptionalLeaseActivity(
  pool: Pool,
  sql: string,
  params: unknown[],
): Promise<Map<string, number>> {
  const map = new Map<string, number>()
  try {
    const { rows } = await pool.query<{ project_id: string; activity_at: Date | string | null }>(
      sql,
      params,
    )
    for (const row of rows) {
      const pid = String(row.project_id ?? '')
      const ms = toEpochMsOrNull(row.activity_at)
      if (pid && ms !== null) {
        const prev = map.get(pid)
        if (prev === undefined || ms > prev) map.set(pid, ms)
      }
    }
  } catch (err) {
    const code = (err as { code?: string } | null)?.code
    const msg = err instanceof Error ? err.message : String(err)
    if (code === '42P01' || code === '42703' || /does not exist/i.test(msg)) {
      return map
    }
    throw err
  }
  return map
}

export async function findStalledCustomerTurns(
  pool: Pool,
  options: {
    now?: Date
    stalledThresholdMs?: number
    activeRunStalledThresholdMs?: number
    executorOnlineCount?: number
    limit?: number
  } = {},
): Promise<StalledTurnCandidate[]> {
  const now = options.now ?? new Date()
  const nowMs = now.getTime()
  const thresholdMs = Math.max(1_000, Math.floor(options.stalledThresholdMs ?? DEFAULT_TURN_SLA_STALLED_MS))
  const activeRunThresholdMs = Math.max(
    thresholdMs,
    Math.floor(options.activeRunStalledThresholdMs ?? DEFAULT_TURN_SLA_ACTIVE_RUN_STALLED_MS),
  )
  const hasOnlineExecutor = options.executorOnlineCount === undefined ? true : options.executorOnlineCount > 0
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)))

  const { rows } = await pool.query<{
    project_id: string
    subject: string
    title: string
    status: string
    claimed_by: string | null
    lease_expires_at: Date | string | null
    last_executor_seen_at: Date | string | null
    studio_status: Record<string, unknown> | null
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
       p.lease_expires_at,
       p.last_executor_seen_at,
       p.studio_status,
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
           AND COALESCE(r.payload->>'kind', '') <> 'turn_status'
       )
     ORDER BY l.customer_at ASC
     LIMIT $4`,
    [now.toISOString(), thresholdMs, [...TERMINAL_OR_BLOCKED_PROJECT_STATUSES], limit],
  )

  if (rows.length === 0) return []

  const candidateIds = rows.map((r) => String(r.project_id))
  const [watchLeaseActivityByProj, workerDispatchActivityByProj] = hasOnlineExecutor
    ? await Promise.all([
        queryOptionalLeaseActivity(
          pool,
          `SELECT project_id,
                  GREATEST(acquired_at, renewed_at, heartbeat_at, updated_at) AS activity_at
           FROM project_watch_leases
           WHERE project_id = ANY($1::text[])
             AND status IN ('active', 'draining')
             AND COALESCE(lease_expires_at, expires_at) > $2::timestamptz`,
          [candidateIds, now.toISOString()],
        ),
        queryOptionalLeaseActivity(
          pool,
          `SELECT project_id, MAX(created_at) AS activity_at
           FROM worker_dispatch_leases
           WHERE project_id = ANY($1::text[])
             AND status = 'active'
             AND expires_at > $2::timestamptz
           GROUP BY project_id`,
          [candidateIds, now.toISOString()],
        ),
      ])
    : [new Map<string, number>(), new Map<string, number>()]

  const out: StalledTurnCandidate[] = []
  for (const r of rows) {
    const projectId = String(r.project_id)
    const customerAt = r.customer_at instanceof Date ? r.customer_at : new Date(r.customer_at)
    const customerAtMs = customerAt.getTime()
    const elapsedMs = Math.max(0, nowMs - customerAtMs)

    const leaseExpiresMs = toEpochMsOrNull(r.lease_expires_at)
    const lastExecutorSeenMs = toEpochMsOrNull(r.last_executor_seen_at)
    const studioStatus =
      r.studio_status && typeof r.studio_status === 'object' && !Array.isArray(r.studio_status)
        ? r.studio_status
        : null
    const studioUpdatedAtMs = toEpochMsOrNull(studioStatus?.updatedAt)

    const projectClaimActive = Boolean(
      r.claimed_by &&
        leaseExpiresMs !== null &&
        leaseExpiresMs > nowMs &&
        lastExecutorSeenMs !== null &&
        lastExecutorSeenMs >= customerAtMs,
    )
    const watchLeaseMs = watchLeaseActivityByProj.get(projectId)
    const watchLeaseActive = watchLeaseMs !== undefined && watchLeaseMs >= customerAtMs
    const workerDispatchMs = workerDispatchActivityByProj.get(projectId)
    const workerDispatchActive = workerDispatchMs !== undefined && workerDispatchMs >= customerAtMs
    const studioRunningActive =
      studioStatus?.state === 'running' &&
      studioUpdatedAtMs !== null &&
      studioUpdatedAtMs >= customerAtMs

    const activelyClaimed =
      hasOnlineExecutor &&
      (projectClaimActive || watchLeaseActive || workerDispatchActive || studioRunningActive)

    if (activelyClaimed && elapsedMs < activeRunThresholdMs) {
      continue
    }

    out.push({
      projectId,
      subject: String(r.subject),
      title: String(r.title),
      status: String(r.status),
      claimedBy: r.claimed_by ? String(r.claimed_by) : null,
      activelyClaimed,
      customerSeq: Number(r.customer_seq),
      customerAt,
      eventKind: String(r.event_kind ?? 'text'),
    })
  }
  return out
}

export async function runTurnSlaSweepOnce(input: {
  pool: Pool
  eventsBus?: EventEmitter
  executorOnlineTtlMs?: number
  stalledThresholdMs?: number
  activeRunStalledThresholdMs?: number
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
    activeRunStalledThresholdMs:
      input.activeRunStalledThresholdMs ?? DEFAULT_TURN_SLA_ACTIVE_RUN_STALLED_MS,
    executorOnlineCount,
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
        : turn.activelyClaimed
          ? `客户消息处理超时：Agent 已认领执行 ${stalledSeconds}s 仍未回复`
          : `客户消息响应超时：已等待 ${stalledSeconds}s 未收到 Agent 回复`
    const summary =
      executorOnlineCount === 0
        ? `项目「${turn.title}」(${turn.projectId}) 的客户 ${turn.eventKind} 消息 (seq=${turn.customerSeq}) 已等待 ${stalledSeconds}s，当前在线 Watch 执行节点数为 0，请立即检查执行端。`
        : turn.activelyClaimed
          ? `项目「${turn.title}」(${turn.projectId}) 的客户 ${turn.eventKind} 消息 (seq=${turn.customerSeq}) 已被 ${turn.claimedBy ?? 'Watch'} 认领执行 ${stalledSeconds}s 仍未产出 Agent 回复（在线执行节点: ${executorOnlineCount}）。`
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
          activelyClaimed: turn.activelyClaimed,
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
  private readonly activeRunStalledThresholdMs: number
  private timer: ReturnType<typeof setInterval> | null = null
  private inFlight: Promise<void> | null = null
  private stopped = false

  constructor(options: {
    pool: Pool
    eventsBus?: EventEmitter
    executorOnlineTtlMs?: number
    pollIntervalMs?: number
    stalledThresholdMs?: number
    activeRunStalledThresholdMs?: number
  }) {
    this.pool = options.pool
    this.eventsBus = options.eventsBus
    this.executorOnlineTtlMs = options.executorOnlineTtlMs ?? DEFAULT_EXECUTOR_ONLINE_TTL_MS
    this.pollIntervalMs = Math.max(1_000, Math.floor(options.pollIntervalMs ?? DEFAULT_TURN_SLA_POLL_INTERVAL_MS))
    this.stalledThresholdMs = Math.max(5_000, Math.floor(options.stalledThresholdMs ?? DEFAULT_TURN_SLA_STALLED_MS))
    this.activeRunStalledThresholdMs = Math.max(
      this.stalledThresholdMs,
      Math.floor(options.activeRunStalledThresholdMs ?? DEFAULT_TURN_SLA_ACTIVE_RUN_STALLED_MS),
    )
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
        activeRunStalledThresholdMs: this.activeRunStalledThresholdMs,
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
