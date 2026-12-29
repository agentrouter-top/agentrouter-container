import type { PoolClient } from 'pg'
import type {
  WatchWorkerQuotaSource,
  WatchWorkerStatus,
} from '@agentrouter-top/container-protocol'
import { toIso, toIsoOrNull } from '../../shared/mappers.ts'
import type { StoreDomainContext } from '../../shared/types.ts'
import {
  DEFAULT_AFFINITY_MIN_HEADROOM_PCT,
  DEFAULT_MIN_CLAIM_HEADROOM_PCT,
  DEFAULT_QUOTA_YIELD_DELTA_PCT,
  DEFAULT_WATCH_WORKER_ROUTING_TTL_MS,
  type QuotaRoutingCheckResult,
  type WatchWorkerRoutingCandidate,
} from './types-and-mappers.ts'

function getMinClaimHeadroomPct(ctx: StoreDomainContext): number {
  return ctx.minClaimHeadroomPct ?? DEFAULT_MIN_CLAIM_HEADROOM_PCT
}

function getQuotaYieldDeltaPct(ctx: StoreDomainContext): number {
  return ctx.quotaYieldDeltaPct ?? DEFAULT_QUOTA_YIELD_DELTA_PCT
}

function getAffinityMinHeadroomPct(ctx: StoreDomainContext): number {
  return ctx.affinityMinHeadroomPct ?? DEFAULT_AFFINITY_MIN_HEADROOM_PCT
}

function getRoutingOnlineTtlMs(ctx: StoreDomainContext): number {
  return Math.min(
    ctx.executorOnlineTtlMs,
    ctx.watchWorkerRoutingTtlMs ?? DEFAULT_WATCH_WORKER_ROUTING_TTL_MS,
  )
}

/**
 * Quota-Aware Claim Admission with Anti-Starvation Guard (SPEC §2.2):
 * - Draining workers never claim new projects (returns 409 worker_draining).
 * - If caller is in active cooldown or has `quota_headroom_pct < AR_MIN_CLAIM_HEADROOM_PCT` (default 10),
 *   AND another healthy online worker (not draining, not in cooldown, under concurrency cap,
 *   fresh heartbeat <= routingOnlineTtlMs) has `quota_headroom_pct >= caller + delta` (default +15),
 *   yield with 409 worker_low_headroom (`retryAfterMs: 3000`).
 * - Anti-starvation: if ALL online workers are low or no healthier peer exists, admit anyway!
 */
export async function evaluateQuotaRoutingGateTx(
  ctx: StoreDomainContext,
  client: PoolClient,
  workerId: string,
  overrides?: {
    quotaHeadroomPct?: number
    draining?: boolean
    cooldownUntil?: string | null
  },
): Promise<QuotaRoutingCheckResult> {
  const workerRes = await client.query(
    `SELECT status, draining, quota_headroom_pct, cooldown_until,
            (cooldown_until IS NOT NULL AND cooldown_until > NOW()) AS in_cooldown
     FROM watch_workers
     WHERE worker_id = $1`,
    [workerId],
  )
  const row = workerRes.rows[0]

  const overrideCooldownActive =
    overrides?.cooldownUntil !== undefined && overrides.cooldownUntil !== null
      ? Number.isFinite(Date.parse(overrides.cooldownUntil)) &&
        Date.parse(overrides.cooldownUntil) > Date.now()
      : null

  const isDraining =
    overrides?.draining !== undefined
      ? overrides.draining
      : Boolean(row && (row.draining === true || row.status === 'draining'))

  if (isDraining) {
    return {
      allowed: false,
      reason: 'worker_draining',
      callerHeadroomPct: 0,
      retryAfterMs: 3_000,
    }
  }

  const inCooldown =
    overrideCooldownActive !== null
      ? overrideCooldownActive
      : Boolean(
          row &&
            (row.in_cooldown === true ||
              (row.status === 'cooldown' && row.cooldown_until === null)),
        )

  const callerHeadroomPct = inCooldown
    ? 0
    : overrides?.quotaHeadroomPct !== undefined
      ? Math.max(0, Math.min(100, Math.trunc(overrides.quotaHeadroomPct)))
      : row
        ? Math.max(0, Math.min(100, Number(row.quota_headroom_pct ?? 100)))
        : 100

  const needsRoutingCheck = inCooldown || callerHeadroomPct < getMinClaimHeadroomPct(ctx)
  if (!needsRoutingCheck) {
    return { allowed: true, callerHeadroomPct }
  }

  const yieldDelta = getQuotaYieldDeltaPct(ctx)
  const minBetterHeadroom = inCooldown
    ? Math.max(1, yieldDelta)
    : Math.min(100, callerHeadroomPct + yieldDelta)

  const ttlSec = Math.max(1, Math.ceil(getRoutingOnlineTtlMs(ctx) / 1000))
  const peerRes = await client.query(
    `SELECT worker_id, quota_headroom_pct
     FROM watch_workers
     WHERE worker_id <> $1
       AND status = 'online'
       AND draining = FALSE
       AND (cooldown_until IS NULL OR cooldown_until <= NOW())
       AND active_runs < max_concurrent
       AND last_heartbeat_at >= NOW() - ($2::int * INTERVAL '1 second')
       AND quota_headroom_pct >= $3
     ORDER BY quota_headroom_pct DESC, active_runs ASC, last_heartbeat_at DESC
     LIMIT 1`,
    [workerId, ttlSec, minBetterHeadroom],
  )

  if (peerRes.rows[0]) {
    return {
      allowed: false,
      reason: 'worker_low_headroom',
      preferredWorkerId: String(peerRes.rows[0].worker_id),
      callerHeadroomPct,
      betterWorkerHeadroomPct: Number(peerRes.rows[0].quota_headroom_pct ?? 100),
      retryAfterMs: 3_000,
    }
  }

  // Anti-starvation: no healthier peer available -> admit anyway
  return { allowed: true, callerHeadroomPct }
}

/**
 * Check whether a preferred worker should still keep soft-affinity grace protection.
 * Per SPEC §2.2 step 3: yield immediately (0ms) if draining, in active cooldown, offline/stale,
 * at capacity, or `quota_headroom_pct < AR_AFFINITY_MIN_HEADROOM_PCT` (default 15).
 * Expired cooldown (`status = 'cooldown'` with `cooldown_until <= NOW()`) is NOT sticky.
 */
export async function isPreferredWorkerHealthyForAffinityTx(
  ctx: StoreDomainContext,
  client: PoolClient,
  workerId: string,
): Promise<{ exists: boolean; healthy: boolean; reason?: string }> {
  const res = await client.query(
    `SELECT status, draining, active_runs, max_concurrent, quota_headroom_pct, cooldown_until,
            (cooldown_until IS NOT NULL AND cooldown_until > NOW()) AS in_cooldown,
            EXTRACT(EPOCH FROM (NOW() - last_heartbeat_at)) * 1000 AS age_ms
     FROM watch_workers
     WHERE worker_id = $1`,
    [workerId],
  )
  const row = res.rows[0]
  if (!row) return { exists: false, healthy: true }

  const status = String(row.status ?? 'offline')
  const draining = Boolean(row.draining) || status === 'draining'
  const cooldownExpired =
    status === 'cooldown' && row.cooldown_until !== null && row.in_cooldown !== true
  const inCooldown =
    row.in_cooldown === true || (status === 'cooldown' && row.cooldown_until === null)
  const effectivelyOnline = status === 'online' || cooldownExpired
  const ageMs = Number(row.age_ms ?? Number.POSITIVE_INFINITY)
  const activeRuns = Number(row.active_runs ?? 0)
  const maxConcurrent = Number(row.max_concurrent ?? 3)
  const headroom = Number(row.quota_headroom_pct ?? 100)

  if (draining) return { exists: true, healthy: false, reason: 'preferred_draining' }
  if (inCooldown) return { exists: true, healthy: false, reason: 'preferred_in_cooldown' }
  if (!effectivelyOnline || !Number.isFinite(ageMs) || ageMs > ctx.executorOnlineTtlMs) {
    return { exists: true, healthy: false, reason: 'preferred_offline_or_stale' }
  }
  if (maxConcurrent > 0 && activeRuns >= maxConcurrent) {
    return { exists: true, healthy: false, reason: 'preferred_at_capacity' }
  }
  if (headroom < getAffinityMinHeadroomPct(ctx)) {
    return { exists: true, healthy: false, reason: 'preferred_low_headroom' }
  }
  return { exists: true, healthy: true }
}

/**
 * Rank healthy online watch workers for quota-aware routing (highest headroom first, then
 * lowest active runs, then freshest heartbeat).
 */
export async function listRoutingCandidates(
  ctx: StoreDomainContext,
  options?: {
    includeCoolingOrDraining?: boolean
    maxAgeMs?: number
  },
): Promise<WatchWorkerRoutingCandidate[]> {
  const ttlMs = options?.maxAgeMs ?? getRoutingOnlineTtlMs(ctx)
  const ttlSec = Math.max(1, Math.ceil(ttlMs / 1000))
  const filterSql = options?.includeCoolingOrDraining
    ? ''
    : `WHERE status = 'online'
         AND draining = FALSE
         AND (cooldown_until IS NULL OR cooldown_until <= NOW())
         AND active_runs < max_concurrent
         AND last_heartbeat_at >= NOW() - ($1::int * INTERVAL '1 second')`
  const params = options?.includeCoolingOrDraining ? [] : [ttlSec]
  const { rows } = await ctx.pool.query(
    `SELECT worker_id, agent_id, status, draining, active_runs, max_concurrent,
            quota_headroom_pct, quota_source, cooldown_until, last_heartbeat_at,
            GREATEST(0, EXTRACT(EPOCH FROM (NOW() - last_heartbeat_at)) * 1000)::bigint AS age_ms
     FROM watch_workers
     ${filterSql}
     ORDER BY
       CASE WHEN status = 'online' AND draining = FALSE AND (cooldown_until IS NULL OR cooldown_until <= NOW()) THEN 0 ELSE 1 END ASC,
       quota_headroom_pct DESC,
       active_runs ASC,
       last_heartbeat_at DESC
     LIMIT 100`,
    params,
  )
  return rows.map((r) => ({
    workerId: String(r.worker_id),
    agentId: String(r.agent_id ?? ''),
    status: (r.status ?? 'online') as WatchWorkerStatus,
    draining: Boolean(r.draining),
    activeRuns: Number(r.active_runs ?? 0),
    maxConcurrent: Math.max(1, Number(r.max_concurrent ?? 3)),
    quotaHeadroomPct: Number(r.quota_headroom_pct ?? 100),
    quotaSource: (r.quota_source ?? 'unknown') as WatchWorkerQuotaSource,
    cooldownUntil: toIsoOrNull(r.cooldown_until),
    lastHeartbeatAt: toIso(r.last_heartbeat_at),
    heartbeatAgeMs: Math.max(0, Number(r.age_ms ?? 0)),
  }))
}

export async function selectPreferredWorker(
  ctx: StoreDomainContext,
): Promise<WatchWorkerRoutingCandidate | null> {
  const candidates = await listRoutingCandidates(ctx)
  return candidates[0] ?? null
}
