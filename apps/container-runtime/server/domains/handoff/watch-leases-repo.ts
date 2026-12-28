// Bucket 4 PR 1: Multi-Host Watch Workers (`watch_workers`), Monotonic Fencing Leases
// (`project_watch_leases`), `X-Lease-Epoch` Fencing Validation & Quota-Aware Routing.
import type { PoolClient } from 'pg'
import {
  WatchWorkerHeartbeatRequestSchema,
  type WatchWorkerAuthMode,
  type WatchWorkerHeartbeatResponse,
  type WatchWorkerQuotaSource,
  type WatchWorkerStatus,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { toIso, toIsoOrNull } from '../shared/mappers.ts'
import type { StoreDomainContext } from '../shared/types.ts'

export const DEFAULT_MIN_CLAIM_HEADROOM_PCT = 10
export const DEFAULT_QUOTA_YIELD_DELTA_PCT = 15
export const DEFAULT_AFFINITY_MIN_HEADROOM_PCT = 15
export const DEFAULT_WATCH_WORKER_ROUTING_TTL_MS = 45_000

export interface WatchWorkerPresenceTxInput {
  workerId: string
  agentId?: string
  hostOs?: string
  authMode?: WatchWorkerAuthMode
  accountFingerprint?: string | null
  status?: WatchWorkerStatus
  draining?: boolean
  activeRuns?: number
  maxConcurrent?: number
  quotaHeadroomPct?: number
  quota5hUsedPct?: number | null
  quotaSource?: WatchWorkerQuotaSource
  quotaResetAt?: string | null
  cooldownUntil?: string | null
  capabilities?: Record<string, unknown>
  metadata?: Record<string, unknown>
  pid?: number
  runner?: string
  bridgeVersion?: string
}

export interface ProjectWatchLeaseRow {
  projectId: string
  workerId: string | null
  holderWorkerId: string | null
  holderAgentId: string | null
  leaseEpoch: number
  status: 'active' | 'draining' | 'released'
  leaseTtlSeconds: number
  acquiredAt: string | null
  renewedAt: string | null
  heartbeatAt: string | null
  expiresAt: string | null
  leaseExpiresAt: string | null
  handoverTargetWorkerId: string | null
  updatedAt: string
}

export interface WatchWorkerRoutingCandidate {
  workerId: string
  agentId: string
  status: WatchWorkerStatus
  draining: boolean
  activeRuns: number
  maxConcurrent: number
  quotaHeadroomPct: number
  quotaSource: WatchWorkerQuotaSource
  cooldownUntil: string | null
  lastHeartbeatAt: string
  heartbeatAgeMs: number
}

export interface QuotaRoutingCheckResult {
  allowed: boolean
  reason?: 'worker_draining' | 'worker_low_headroom'
  preferredWorkerId?: string | null
  callerHeadroomPct: number
  betterWorkerHeadroomPct?: number
  retryAfterMs?: number
}

function mapWatchLeaseRow(row: Record<string, unknown>): ProjectWatchLeaseRow {
  return {
    projectId: String(row.project_id),
    workerId: row.worker_id ? String(row.worker_id) : row.holder_worker_id ? String(row.holder_worker_id) : null,
    holderWorkerId: row.holder_worker_id ? String(row.holder_worker_id) : row.worker_id ? String(row.worker_id) : null,
    holderAgentId: row.holder_agent_id ? String(row.holder_agent_id) : null,
    leaseEpoch: Number(row.lease_epoch ?? 0),
    status: (row.status === 'active' || row.status === 'draining' ? row.status : 'released'),
    leaseTtlSeconds: Math.max(15, Number(row.lease_ttl_seconds ?? 90)),
    acquiredAt: toIsoOrNull(row.acquired_at),
    renewedAt: toIsoOrNull(row.renewed_at ?? row.heartbeat_at),
    heartbeatAt: toIsoOrNull(row.heartbeat_at ?? row.renewed_at),
    expiresAt: toIsoOrNull(row.expires_at ?? row.lease_expires_at),
    leaseExpiresAt: toIsoOrNull(row.lease_expires_at ?? row.expires_at),
    handoverTargetWorkerId: row.handover_target_worker_id ? String(row.handover_target_worker_id) : null,
    updatedAt: toIso(row.updated_at),
  }
}

function mapWorkerStatusForBridgeExecutors(status: WatchWorkerStatus): 'online' | 'draining' | 'offline' {
  if (status === 'offline') return 'offline'
  if (status === 'draining' || status === 'cooldown') return 'draining'
  return 'online'
}

export class WatchLeasesDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  private get minClaimHeadroomPct(): number {
    return this.ctx.minClaimHeadroomPct ?? DEFAULT_MIN_CLAIM_HEADROOM_PCT
  }

  private get quotaYieldDeltaPct(): number {
    return this.ctx.quotaYieldDeltaPct ?? DEFAULT_QUOTA_YIELD_DELTA_PCT
  }

  private get affinityMinHeadroomPct(): number {
    return this.ctx.affinityMinHeadroomPct ?? DEFAULT_AFFINITY_MIN_HEADROOM_PCT
  }

  private get routingOnlineTtlMs(): number {
    return Math.min(
      this.ctx.executorOnlineTtlMs,
      this.ctx.watchWorkerRoutingTtlMs ?? DEFAULT_WATCH_WORKER_ROUTING_TTL_MS,
    )
  }

  async recordWorkerHeartbeat(
    rawBody: unknown,
    fallbackAgentId?: string,
  ): Promise<WatchWorkerHeartbeatResponse> {
    const body = WatchWorkerHeartbeatRequestSchema.parse(rawBody)
    const nowMs = Date.now()
    const cooldownMs = body.cooldownUntil ? Date.parse(body.cooldownUntil) : NaN
    const inActiveCooldown = Number.isFinite(cooldownMs) && cooldownMs > nowMs

    let effectiveStatus: WatchWorkerStatus = body.status
    if (body.draining === true && effectiveStatus !== 'offline') {
      effectiveStatus = 'draining'
    } else if (inActiveCooldown && effectiveStatus === 'online') {
      effectiveStatus = 'cooldown'
    }
    const draining = effectiveStatus === 'draining'
    const effectiveHeadroom =
      effectiveStatus === 'cooldown' || inActiveCooldown
        ? 0
        : Math.max(0, Math.min(100, Math.trunc(body.quotaHeadroomPct)))
    const activeRuns = Math.max(0, Math.trunc(body.activeRuns ?? body.activeProjects ?? 0))
    const maxConcurrent = Math.max(1, Math.trunc(body.maxConcurrent ?? body.maxConcurrency ?? 3))
    const agentId = body.agentId?.trim() || fallbackAgentId?.trim() || body.workerId
    const mergedCapabilities: Record<string, unknown> = {
      ...body.capabilities,
      ...(body.runner ? { runner: body.runner } : {}),
      ...(body.bridgeVersion ? { bridgeVersion: body.bridgeVersion } : {}),
      ...(body.pid ? { pid: body.pid } : {}),
    }
    const mergedMetadata: Record<string, unknown> = {
      ...body.metadata,
      ...mergedCapabilities,
    }

    return withTransaction(this.ctx.pool, async (client) => {
      const { rows } = await client.query(
        `INSERT INTO watch_workers (
           worker_id, agent_id, host_os, auth_mode, account_fingerprint,
           status, draining, active_projects, active_runs, max_concurrency, max_concurrent,
           quota_headroom_pct, quota_5h_used_pct, quota_source, quota_reset_at, cooldown_until,
           capabilities, metadata_json, last_heartbeat_at, updated_at
         ) VALUES (
           $1, $2, COALESCE($3, 'unknown'), COALESCE($4, 'keyring'), $5,
           $6, $7, $8, $8, $9, $9,
           $10, $11, $12, $13, $14,
           $15::jsonb, $16::jsonb, NOW(), NOW()
         )
         ON CONFLICT (worker_id) DO UPDATE SET
           agent_id = CASE WHEN EXCLUDED.agent_id <> '' THEN EXCLUDED.agent_id ELSE watch_workers.agent_id END,
           host_os = COALESCE($3, watch_workers.host_os),
           auth_mode = COALESCE($4, watch_workers.auth_mode),
           account_fingerprint = COALESCE(EXCLUDED.account_fingerprint, watch_workers.account_fingerprint),
           status = EXCLUDED.status,
           draining = EXCLUDED.draining,
           active_projects = EXCLUDED.active_projects,
           active_runs = EXCLUDED.active_runs,
           max_concurrency = EXCLUDED.max_concurrency,
           max_concurrent = EXCLUDED.max_concurrent,
           quota_headroom_pct = EXCLUDED.quota_headroom_pct,
           quota_5h_used_pct = COALESCE(EXCLUDED.quota_5h_used_pct, watch_workers.quota_5h_used_pct),
           quota_source = EXCLUDED.quota_source,
           quota_reset_at = COALESCE(EXCLUDED.quota_reset_at, watch_workers.quota_reset_at),
           cooldown_until = EXCLUDED.cooldown_until,
           capabilities = watch_workers.capabilities || EXCLUDED.capabilities,
           metadata_json = watch_workers.metadata_json || EXCLUDED.metadata_json,
           last_heartbeat_at = NOW(),
           updated_at = NOW()
         RETURNING *`,
        [
          body.workerId,
          agentId,
          body.hostOs ?? null,
          body.authMode ?? null,
          body.accountFingerprint ?? null,
          effectiveStatus,
          draining,
          activeRuns,
          maxConcurrent,
          effectiveHeadroom,
          body.quota5hUsedPct ?? null,
          effectiveStatus === 'cooldown' && body.quotaSource === 'unknown'
            ? 'rate_limit_429'
            : body.quotaSource,
          body.quotaResetAt ?? null,
          body.cooldownUntil ?? null,
          JSON.stringify(mergedCapabilities),
          JSON.stringify(mergedMetadata),
        ],
      )

      // Dual-write bridge_executors for 100% backward compatibility with operator-fleet & legacy affinity
      await client.query(
        `INSERT INTO bridge_executors (
           executor_id, last_seen_at, active_runs, max_concurrent, status,
           pid, runner, bridge_version, updated_at
         ) VALUES ($1, NOW(), $2, $3, $4, $5, $6, $7, NOW())
         ON CONFLICT (executor_id) DO UPDATE SET
           last_seen_at = NOW(),
           active_runs = EXCLUDED.active_runs,
           max_concurrent = EXCLUDED.max_concurrent,
           status = EXCLUDED.status,
           pid = COALESCE(EXCLUDED.pid, bridge_executors.pid),
           runner = COALESCE(EXCLUDED.runner, bridge_executors.runner),
           bridge_version = COALESCE(EXCLUDED.bridge_version, bridge_executors.bridge_version),
           updated_at = NOW()`,
        [
          body.workerId,
          activeRuns,
          maxConcurrent,
          mapWorkerStatusForBridgeExecutors(effectiveStatus),
          body.pid ?? null,
          body.runner ?? null,
          body.bridgeVersion ?? null,
        ],
      )

      // Per SPEC §2.3: when a worker transitions to draining, flag its in-flight project leases as draining
      if (draining) {
        await client.query(
          `UPDATE project_watch_leases
           SET status = 'draining', updated_at = NOW()
           WHERE holder_worker_id = $1 AND status = 'active'`,
          [body.workerId],
        )
      }

      const r = rows[0]!
      return {
        workerId: String(r.worker_id),
        agentId: String(r.agent_id ?? ''),
        hostOs: String(r.host_os ?? 'unknown'),
        authMode: (r.auth_mode ?? 'keyring') as WatchWorkerAuthMode,
        accountFingerprint: r.account_fingerprint ? String(r.account_fingerprint) : null,
        status: (r.status ?? 'online') as WatchWorkerStatus,
        draining: Boolean(r.draining),
        activeRuns: Number(r.active_runs ?? 0),
        activeProjects: Number(r.active_projects ?? r.active_runs ?? 0),
        maxConcurrent: Math.max(1, Number(r.max_concurrent ?? 3)),
        maxConcurrency: Math.max(1, Number(r.max_concurrency ?? r.max_concurrent ?? 3)),
        quotaHeadroomPct: Number(r.quota_headroom_pct ?? 100),
        quota5hUsedPct:
          r.quota_5h_used_pct !== null && r.quota_5h_used_pct !== undefined
            ? Number(r.quota_5h_used_pct)
            : null,
        quotaSource: (r.quota_source ?? 'unknown') as WatchWorkerQuotaSource,
        quotaResetAt: toIsoOrNull(r.quota_reset_at),
        cooldownUntil: toIsoOrNull(r.cooldown_until),
        capabilities:
          r.capabilities && typeof r.capabilities === 'object'
            ? (r.capabilities as Record<string, unknown>)
            : {},
        lastHeartbeatAt: toIso(r.last_heartbeat_at),
      }
    })
  }

  /**
   * Ensure a worker row exists inside an active transaction while preserving previously reported
   * quota / cooldown / draining state unless explicitly provided in `input`.
   */
  async upsertWorkerPresenceTx(
    client: PoolClient,
    input: WatchWorkerPresenceTxInput,
  ): Promise<void> {
    const workerId = input.workerId.trim().slice(0, 128)
    if (!workerId) return

    const cooldownMs = input.cooldownUntil ? Date.parse(input.cooldownUntil) : NaN
    const inExplicitCooldown = Number.isFinite(cooldownMs) && cooldownMs > Date.now()
    let explicitStatus: WatchWorkerStatus | null = input.status ?? null
    if (input.draining === true) {
      explicitStatus = 'draining'
    } else if (inExplicitCooldown) {
      explicitStatus = 'cooldown'
    }
    const explicitDraining: boolean | null =
      input.draining !== undefined
        ? input.draining
        : explicitStatus !== null
          ? explicitStatus === 'draining'
          : null
    const explicitHeadroom: number | null =
      inExplicitCooldown
        ? 0
        : input.quotaHeadroomPct !== undefined
          ? Math.max(0, Math.min(100, Math.trunc(input.quotaHeadroomPct)))
          : null

    const activeRuns =
      input.activeRuns !== undefined ? Math.max(0, Math.trunc(input.activeRuns)) : null
    const maxConcurrent =
      input.maxConcurrent !== undefined ? Math.max(1, Math.trunc(input.maxConcurrent)) : null
    const agentId = input.agentId?.trim() || workerId
    const hasCooldownArg = input.cooldownUntil !== undefined
    const capabilitiesJson = input.capabilities ? JSON.stringify(input.capabilities) : null
    const metadataJson = input.metadata ? JSON.stringify(input.metadata) : null

    await client.query(
      `INSERT INTO watch_workers (
         worker_id, agent_id, host_os, auth_mode, account_fingerprint,
         status, draining, active_projects, active_runs, max_concurrency, max_concurrent,
         quota_headroom_pct, quota_5h_used_pct, quota_source, quota_reset_at, cooldown_until,
         capabilities, metadata_json, last_heartbeat_at, updated_at
       ) VALUES (
         $1, $2, COALESCE($3, 'unknown'), COALESCE($4, 'keyring'), $5,
         COALESCE($6, 'online'), COALESCE($7, FALSE), COALESCE($8, 0), COALESCE($8, 0), COALESCE($9, 3), COALESCE($9, 3),
         COALESCE($10, 100), $11, COALESCE($12, 'unknown'), $13, $14,
         COALESCE($15::jsonb, '{}'::jsonb), COALESCE($16::jsonb, '{}'::jsonb), NOW(), NOW()
       )
       ON CONFLICT (worker_id) DO UPDATE SET
         agent_id = CASE WHEN $2 <> '' THEN $2 ELSE watch_workers.agent_id END,
         host_os = COALESCE($3, watch_workers.host_os),
         auth_mode = COALESCE($4, watch_workers.auth_mode),
         account_fingerprint = COALESCE($5, watch_workers.account_fingerprint),
         status = COALESCE(
           $6,
           CASE
             WHEN watch_workers.status = 'offline' THEN 'online'
             WHEN watch_workers.status = 'cooldown' AND (watch_workers.cooldown_until IS NULL OR watch_workers.cooldown_until <= NOW()) THEN 'online'
             ELSE watch_workers.status
           END
         ),
         draining = COALESCE($7, watch_workers.draining),
         active_projects = COALESCE($8, watch_workers.active_projects),
         active_runs = COALESCE($8, watch_workers.active_runs),
         max_concurrency = COALESCE($9, watch_workers.max_concurrency),
         max_concurrent = COALESCE($9, watch_workers.max_concurrent),
         quota_headroom_pct = COALESCE($10, watch_workers.quota_headroom_pct),
         quota_5h_used_pct = COALESCE($11, watch_workers.quota_5h_used_pct),
         quota_source = COALESCE($12, watch_workers.quota_source),
         quota_reset_at = COALESCE($13, watch_workers.quota_reset_at),
         cooldown_until = CASE WHEN $17::boolean THEN $14 ELSE watch_workers.cooldown_until END,
         capabilities = CASE WHEN $15::jsonb IS NOT NULL THEN watch_workers.capabilities || $15::jsonb ELSE watch_workers.capabilities END,
         metadata_json = CASE WHEN $16::jsonb IS NOT NULL THEN watch_workers.metadata_json || $16::jsonb ELSE watch_workers.metadata_json END,
         last_heartbeat_at = NOW(),
         updated_at = NOW()`,
      [
        workerId,
        agentId,
        input.hostOs ?? null,
        input.authMode ?? null,
        input.accountFingerprint ?? null,
        explicitStatus,
        explicitDraining,
        activeRuns,
        maxConcurrent,
        explicitHeadroom,
        input.quota5hUsedPct ?? null,
        input.quotaSource ?? null,
        input.quotaResetAt ?? null,
        input.cooldownUntil ?? null,
        capabilitiesJson,
        metadataJson,
        hasCooldownArg,
      ],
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
  async evaluateQuotaRoutingGateTx(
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
        : Boolean(row && (row.in_cooldown === true || (row.status === 'cooldown' && row.cooldown_until === null)))

    const callerHeadroomPct = inCooldown
      ? 0
      : overrides?.quotaHeadroomPct !== undefined
        ? Math.max(0, Math.min(100, Math.trunc(overrides.quotaHeadroomPct)))
        : row
          ? Math.max(0, Math.min(100, Number(row.quota_headroom_pct ?? 100)))
          : 100

    const needsRoutingCheck = inCooldown || callerHeadroomPct < this.minClaimHeadroomPct
    if (!needsRoutingCheck) {
      return { allowed: true, callerHeadroomPct }
    }

    const minBetterHeadroom = inCooldown
      ? Math.max(1, this.quotaYieldDeltaPct)
      : Math.min(100, callerHeadroomPct + this.quotaYieldDeltaPct)

    const ttlSec = Math.max(1, Math.ceil(this.routingOnlineTtlMs / 1000))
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
   * Per SPEC §2.2 step 3: yield immediately (0ms) if draining, in cooldown, offline/stale,
   * at capacity, or `quota_headroom_pct < AR_AFFINITY_MIN_HEADROOM_PCT` (default 15).
   */
  async isPreferredWorkerHealthyForAffinityTx(
    client: PoolClient,
    workerId: string,
  ): Promise<{ exists: boolean; healthy: boolean; reason?: string }> {
    const res = await client.query(
      `SELECT status, draining, active_runs, max_concurrent, quota_headroom_pct,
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
    const inCooldown = Boolean(row.in_cooldown) || status === 'cooldown'
    const ageMs = Number(row.age_ms ?? Number.POSITIVE_INFINITY)
    const activeRuns = Number(row.active_runs ?? 0)
    const maxConcurrent = Number(row.max_concurrent ?? 3)
    const headroom = Number(row.quota_headroom_pct ?? 100)

    if (draining) return { exists: true, healthy: false, reason: 'preferred_draining' }
    if (inCooldown) return { exists: true, healthy: false, reason: 'preferred_in_cooldown' }
    if (status !== 'online' || !Number.isFinite(ageMs) || ageMs > this.ctx.executorOnlineTtlMs) {
      return { exists: true, healthy: false, reason: 'preferred_offline_or_stale' }
    }
    if (maxConcurrent > 0 && activeRuns >= maxConcurrent) {
      return { exists: true, healthy: false, reason: 'preferred_at_capacity' }
    }
    if (headroom < this.affinityMinHeadroomPct) {
      return { exists: true, healthy: false, reason: 'preferred_low_headroom' }
    }
    return { exists: true, healthy: true }
  }

  /**
   * Rank healthy online watch workers for quota-aware routing (highest headroom first, then
   * lowest active runs, then freshest heartbeat).
   */
  async listRoutingCandidates(options?: {
    includeCoolingOrDraining?: boolean
    maxAgeMs?: number
  }): Promise<WatchWorkerRoutingCandidate[]> {
    const ttlMs = options?.maxAgeMs ?? this.routingOnlineTtlMs
    const ttlSec = Math.max(1, Math.ceil(ttlMs / 1000))
    const filterSql = options?.includeCoolingOrDraining
      ? ''
      : `WHERE status = 'online'
           AND draining = FALSE
           AND (cooldown_until IS NULL OR cooldown_until <= NOW())
           AND active_runs < max_concurrent
           AND last_heartbeat_at >= NOW() - ($1::int * INTERVAL '1 second')`
    const params = options?.includeCoolingOrDraining ? [] : [ttlSec]
    const { rows } = await this.ctx.pool.query(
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

  async selectPreferredWorker(): Promise<WatchWorkerRoutingCandidate | null> {
    const candidates = await this.listRoutingCandidates()
    return candidates[0] ?? null
  }

  async getProjectLeaseTx(
    client: PoolClient,
    projectId: string,
    forUpdate = false,
  ): Promise<ProjectWatchLeaseRow | null> {
    const { rows } = await client.query(
      `SELECT * FROM project_watch_leases WHERE project_id = $1${forUpdate ? ' FOR UPDATE' : ''}`,
      [projectId],
    )
    return rows[0] ? mapWatchLeaseRow(rows[0]) : null
  }

  async getProjectLease(projectId: string): Promise<ProjectWatchLeaseRow | null> {
    const { rows } = await this.ctx.pool.query(
      `SELECT * FROM project_watch_leases WHERE project_id = $1`,
      [projectId],
    )
    return rows[0] ? mapWatchLeaseRow(rows[0]) : null
  }

  /**
   * Acquire or renew a project lease inside an existing transaction (`projects` already locked `FOR UPDATE`).
   * Increments `lease_epoch` monotonically on any new acquisition or holder change!
   */
  async acquireOrRenewLeaseTx(
    client: PoolClient,
    params: {
      projectId: string
      workerId: string
      agentId: string
      leaseTtlSeconds: number
      leaseExpiresAt: string
      isSelfRenewal: boolean
      existingLease: ProjectWatchLeaseRow | null
    },
  ): Promise<ProjectWatchLeaseRow> {
    const prevEpoch = params.existingLease?.leaseEpoch ?? 0
    const nextEpoch =
      params.isSelfRenewal && prevEpoch > 0 ? prevEpoch : prevEpoch + 1
    const isFreshAcquisition = !params.isSelfRenewal || prevEpoch === 0

    const { rows } = await client.query(
      `INSERT INTO project_watch_leases (
         project_id, worker_id, holder_worker_id, holder_agent_id,
         lease_epoch, status, lease_ttl_seconds,
         acquired_at, renewed_at, heartbeat_at, expires_at, lease_expires_at,
         handover_target_worker_id, updated_at
       ) VALUES (
         $1, $2, $2, $3,
         $4, 'active', $5,
         NOW(), NOW(), NOW(), $6, $6,
         NULL, NOW()
       )
       ON CONFLICT (project_id) DO UPDATE SET
         worker_id = EXCLUDED.worker_id,
         holder_worker_id = EXCLUDED.holder_worker_id,
         holder_agent_id = EXCLUDED.holder_agent_id,
         lease_epoch = EXCLUDED.lease_epoch,
         status = 'active',
         lease_ttl_seconds = EXCLUDED.lease_ttl_seconds,
         acquired_at = CASE WHEN $7::boolean THEN NOW() ELSE COALESCE(project_watch_leases.acquired_at, NOW()) END,
         renewed_at = NOW(),
         heartbeat_at = NOW(),
         expires_at = EXCLUDED.expires_at,
         lease_expires_at = EXCLUDED.lease_expires_at,
         handover_target_worker_id = NULL,
         updated_at = NOW()
       RETURNING *`,
      [
        params.projectId,
        params.workerId,
        params.agentId,
        nextEpoch,
        params.leaseTtlSeconds,
        params.leaseExpiresAt,
        isFreshAcquisition,
      ],
    )
    return mapWatchLeaseRow(rows[0]!)
  }

  async renewLeaseHeartbeatTx(
    client: PoolClient,
    params: {
      projectId: string
      workerId: string
      agentId: string
      leaseTtlSeconds: number
      leaseExpiresAt: string
      providedLeaseEpoch?: number
    },
  ): Promise<ProjectWatchLeaseRow> {
    const existing = await this.getProjectLeaseTx(client, params.projectId, true)
    if (existing) {
      if (
        params.providedLeaseEpoch !== undefined &&
        params.providedLeaseEpoch !== existing.leaseEpoch
      ) {
        throw new HttpError(
          409,
          'stale_lease_epoch',
          `Stale lease epoch ${params.providedLeaseEpoch} (current: ${existing.leaseEpoch}) for project ${params.projectId}`,
          {
            currentLeaseEpoch: existing.leaseEpoch,
            providedLeaseEpoch: params.providedLeaseEpoch,
            holderWorkerId: existing.holderWorkerId,
          },
        )
      }
      if (
        existing.status === 'active' &&
        existing.holderWorkerId &&
        existing.holderWorkerId !== params.workerId &&
        existing.leaseExpiresAt &&
        Date.parse(existing.leaseExpiresAt) > Date.now()
      ) {
        throw new HttpError(
          409,
          'stale_lease_epoch',
          `Project ${params.projectId} lease is held by ${existing.holderWorkerId} (epoch ${existing.leaseEpoch})`,
          {
            currentLeaseEpoch: existing.leaseEpoch,
            providedLeaseEpoch: params.providedLeaseEpoch ?? null,
            holderWorkerId: existing.holderWorkerId,
          },
        )
      }
    }

    const nextEpoch = existing ? Math.max(1, existing.leaseEpoch) : 1
    const { rows } = await client.query(
      `INSERT INTO project_watch_leases (
         project_id, worker_id, holder_worker_id, holder_agent_id,
         lease_epoch, status, lease_ttl_seconds,
         acquired_at, renewed_at, heartbeat_at, expires_at, lease_expires_at,
         updated_at
       ) VALUES (
         $1, $2, $2, $3,
         $4, 'active', $5,
         NOW(), NOW(), NOW(), $6, $6,
         NOW()
       )
       ON CONFLICT (project_id) DO UPDATE SET
         worker_id = EXCLUDED.worker_id,
         holder_worker_id = EXCLUDED.holder_worker_id,
         holder_agent_id = EXCLUDED.holder_agent_id,
         lease_epoch = GREATEST(project_watch_leases.lease_epoch, EXCLUDED.lease_epoch),
         status = CASE WHEN project_watch_leases.status = 'draining' THEN 'draining' ELSE 'active' END,
         lease_ttl_seconds = EXCLUDED.lease_ttl_seconds,
         renewed_at = NOW(),
         heartbeat_at = NOW(),
         expires_at = EXCLUDED.expires_at,
         lease_expires_at = EXCLUDED.lease_expires_at,
         updated_at = NOW()
       RETURNING *`,
      [
        params.projectId,
        params.workerId,
        params.agentId,
        nextEpoch,
        params.leaseTtlSeconds,
        params.leaseExpiresAt,
      ],
    )
    return mapWatchLeaseRow(rows[0]!)
  }

  async releaseLeaseTx(
    client: PoolClient,
    params: {
      projectId: string
      providedLeaseEpoch?: number
      handoverTargetWorkerId?: string | null
    },
  ): Promise<number> {
    const existing = await this.getProjectLeaseTx(client, params.projectId, true)
    if (!existing) return 0

    if (
      params.providedLeaseEpoch !== undefined &&
      params.providedLeaseEpoch < existing.leaseEpoch
    ) {
      throw new HttpError(
        409,
        'stale_lease_epoch',
        `Stale lease epoch ${params.providedLeaseEpoch} (current: ${existing.leaseEpoch}) for project ${params.projectId}`,
        {
          currentLeaseEpoch: existing.leaseEpoch,
          providedLeaseEpoch: params.providedLeaseEpoch,
          holderWorkerId: existing.holderWorkerId,
        },
      )
    }

    let validTarget: string | null = null
    if (params.handoverTargetWorkerId?.trim()) {
      const targetRes = await client.query(
        `SELECT worker_id FROM watch_workers WHERE worker_id = $1`,
        [params.handoverTargetWorkerId.trim()],
      )
      if (targetRes.rows[0]) {
        validTarget = String(targetRes.rows[0].worker_id)
      }
    }

    await client.query(
      `UPDATE project_watch_leases
       SET worker_id = NULL,
           holder_worker_id = NULL,
           holder_agent_id = NULL,
           status = 'released',
           expires_at = NULL,
           lease_expires_at = NULL,
           handover_target_worker_id = $2,
           updated_at = NOW()
       WHERE project_id = $1`,
      [params.projectId, validTarget],
    )
    return existing.leaseEpoch
  }

  /**
   * Enforce `X-Lease-Epoch` fencing validation on bridge project mutations:
   * - If `providedLeaseEpoch` is present: ALWAYS reject with `409 stale_lease_epoch` if
   *   `providedLeaseEpoch < project_watch_leases.lease_epoch` (or if an active lease belongs to
   *   a newer epoch).
   * - If `providedLeaseEpoch` is absent:
   *   - When `AR_STRICT_LEASE_FENCING=true` AND project has an active non-expired lease (`lease_epoch > 0`),
   *     reject with `409 stale_lease_epoch`.
   *   - When `AR_STRICT_LEASE_FENCING=false` (default), allow for 100% single-PC / legacy compatibility!
   */
  async assertLeaseEpochForMutation(
    projectId: string,
    providedLeaseEpoch: number | undefined,
    options?: { strictOverride?: boolean },
  ): Promise<void> {
    const strict = options?.strictOverride ?? Boolean(this.ctx.strictLeaseFencing)
    if (providedLeaseEpoch === undefined && !strict) {
      return
    }

    const lease = await this.getProjectLease(projectId)
    if (!lease || lease.leaseEpoch <= 0) {
      return
    }

    const leaseActive =
      (lease.status === 'active' || lease.status === 'draining') &&
      Boolean(lease.leaseExpiresAt) &&
      Date.parse(lease.leaseExpiresAt!) > Date.now()

    if (providedLeaseEpoch === undefined) {
      if (strict && leaseActive) {
        throw new HttpError(
          409,
          'stale_lease_epoch',
          `Missing X-Lease-Epoch header for active leased project ${projectId} (current epoch: ${lease.leaseEpoch})`,
          {
            currentLeaseEpoch: lease.leaseEpoch,
            providedLeaseEpoch: null,
            holderWorkerId: lease.holderWorkerId,
          },
        )
      }
      return
    }

    if (providedLeaseEpoch < lease.leaseEpoch) {
      throw new HttpError(
        409,
        'stale_lease_epoch',
        `Stale lease epoch ${providedLeaseEpoch} rejected for project ${projectId} (current epoch: ${lease.leaseEpoch})`,
        {
          currentLeaseEpoch: lease.leaseEpoch,
          providedLeaseEpoch,
          holderWorkerId: lease.holderWorkerId,
        },
      )
    }
  }
}
