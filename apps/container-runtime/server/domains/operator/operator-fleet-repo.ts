// Operator Control Plane v1 Read-Only Live Fleet Query (`GET /api/operator/v1/fleet/live`).
// Zero PII, zero secrets, DB-clock executor staleness detection, merged DB + pod-memory gate stats.
import {
  OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
  type OperatorFleetExecutorItem,
  type OperatorFleetLiveResponse,
  type ProjectQuotaStatus,
} from '@agentrouter-top/container-protocol'
import type { AiAccessGateService } from '../../access-gate.ts'
import type { RuntimeConfig } from '../../config.ts'
import { toIso, toIsoOrNull } from '../shared/mappers.ts'
import type { StoreDomainContext } from '../shared/types.ts'

export interface FleetLiveQueryOptions {
  activeWindowMinutes?: number
  windowMinutes?: number
}

export class OperatorFleetDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  async getFleetLive(params: {
    config: RuntimeConfig
    accessGate: AiAccessGateService
    buildHash: string
    draining: boolean
    uptimeSeconds: number
    activeSseConnections: number
    checkHealth: () => Promise<{ dbOk: boolean; storageOk: boolean }>
    query: FleetLiveQueryOptions
  }): Promise<OperatorFleetLiveResponse> {
    const activeWindowMinutes = Math.max(
      1,
      Math.min(1440, Math.floor(params.query.activeWindowMinutes ?? 15)),
    )
    const windowMinutes = Math.max(
      5,
      Math.min(1440, Math.floor(params.query.windowMinutes ?? 60)),
    )
    const pool = this.ctx.pool

    let dbOk = true
    let storageOk = true
    try {
      const health = await params.checkHealth()
      dbOk = health.dbOk
      storageOk = health.storageOk
    } catch {
      try {
        await pool.query('SELECT 1')
        dbOk = true
      } catch {
        dbOk = false
      }
      try {
        await this.ctx.storage.checkAccessible()
        storageOk = true
      } catch {
        storageOk = false
      }
    }

    // 1. Active projects & fleet-wide blocked/reserve-only counts
    const activeProjRes = await pool.query(
      `SELECT *
       FROM projects
       WHERE purged_at IS NULL
         AND archived_at IS NULL
         AND status <> 'purged'
         AND (
           updated_at >= NOW() - ($1::int * INTERVAL '1 minute')
           OR (studio_status IS NOT NULL AND studio_status->>'state' = 'running')
           OR (claimed_by IS NOT NULL AND lease_expires_at > NOW())
         )
       ORDER BY updated_at DESC
       LIMIT 100`,
      [activeWindowMinutes],
    )
    const enrichedActive = await this.ctx.enrichProjectRows(activeProjRes.rows)

    const fleetCountsRes = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE studio_status IS NOT NULL AND studio_status->>'state' = 'running')::int AS running_cnt,
         COUNT(*) FILTER (WHERE quota_status IN ('blocked_hard_cap', 'blocked_insufficient_credits', 'blocked_member_limit'))::int AS blocked_cnt,
         COUNT(*) FILTER (WHERE worker_quota_paused_at IS NOT NULL)::int AS reserve_only_cnt
       FROM projects
       WHERE purged_at IS NULL AND archived_at IS NULL AND status <> 'purged'`,
    )
    const activeUsersSet = new Set(enrichedActive.map((p) => p.subject))
    const runningProjectsCount = Number(fleetCountsRes.rows[0]?.running_cnt ?? 0)
    const blockedProjectsCount = Number(fleetCountsRes.rows[0]?.blocked_cnt ?? 0)
    const dbReserveOnlyCount = Number(fleetCountsRes.rows[0]?.reserve_only_cnt ?? 0)
    const activeReserveOnlyCount = enrichedActive.filter(
      (p) => p.usageSummary?.laneQuota?.workerQuotaState === 'reserve_only',
    ).length
    const reserveOnlyProjectsCount = Math.max(dbReserveOnlyCount, activeReserveOnlyCount)

    // 2. Executors health evaluated against DB clock (immune to host clock skew)
    const onlineTtlMs = params.config.executorOnlineTtlMs
    const execRes = await pool.query(
      `SELECT executor_id, status, active_runs, max_concurrent, pid, runner, bridge_version,
              last_seen_at,
              GREATEST(0, EXTRACT(EPOCH FROM (NOW() - last_seen_at)) * 1000)::bigint AS age_ms
       FROM bridge_executors
       ORDER BY last_seen_at DESC
       LIMIT 100`,
    )
    let onlineCount = 0
    let drainingCount = 0
    let offlineCount = 0
    let totalActiveRuns = 0
    let totalMaxConcurrent = 0

    const executorItems: OperatorFleetExecutorItem[] = execRes.rows.map((r) => {
      const reportedStatus = (
        r.status === 'draining' || r.status === 'offline' ? r.status : 'online'
      ) as OperatorFleetExecutorItem['reportedStatus']
      const ageMs = Math.max(0, Number(r.age_ms ?? 0))
      const stale = reportedStatus !== 'offline' && ageMs > onlineTtlMs
      const effectiveStatus: OperatorFleetExecutorItem['status'] = stale
        ? 'offline'
        : reportedStatus
      const activeRuns = Math.max(0, Number(r.active_runs ?? 0))
      const maxConcurrent = Math.max(1, Number(r.max_concurrent ?? 3))

      if (effectiveStatus === 'online') {
        onlineCount += 1
        totalActiveRuns += activeRuns
        totalMaxConcurrent += maxConcurrent
      } else if (effectiveStatus === 'draining') {
        drainingCount += 1
        totalActiveRuns += activeRuns
      } else {
        offlineCount += 1
      }

      return {
        executorId: String(r.executor_id),
        status: effectiveStatus,
        reportedStatus,
        stale,
        activeRuns,
        maxConcurrent,
        pid: r.pid !== null && r.pid !== undefined ? Number(r.pid) : null,
        runner: r.runner ? String(r.runner) : null,
        bridgeVersion: r.bridge_version ? String(r.bridge_version) : null,
        lastHeartbeatAt: toIso(r.last_seen_at),
        heartbeatAgeMs: ageMs,
      }
    })

    // 3. Recent errors (DB access_gate_events merged with pod-memory uncoalesced counters + 5xx ring)
    const gateStatusRes = await pool.query(
      `SELECT http_status, COUNT(*)::int AS cnt
       FROM access_gate_events
       WHERE created_at >= NOW() - ($1::int * INTERVAL '1 minute')
       GROUP BY http_status`,
      [windowMinutes],
    )
    const gateCodeRes = await pool.query(
      `SELECT code, COUNT(*)::int AS cnt
       FROM access_gate_events
       WHERE created_at >= NOW() - ($1::int * INTERVAL '1 minute')
       GROUP BY code`,
      [windowMinutes],
    )

    let db429 = 0
    let db403 = 0
    let db402 = 0
    let db503 = 0
    for (const r of gateStatusRes.rows) {
      const st = Number(r.http_status)
      const cnt = Number(r.cnt ?? 0)
      if (st === 429) db429 = cnt
      else if (st === 403) db403 = cnt
      else if (st === 402) db402 = cnt
      else if (st === 503) db503 = cnt
    }
    const dbByCode: Record<string, number> = {}
    for (const r of gateCodeRes.rows) {
      dbByCode[String(r.code)] = Number(r.cnt ?? 0)
    }

    const memStats = params.accessGate.getRecentGateStats(windowMinutes)
    const byCode: Record<string, number> = {}
    const allCodes = new Set([...Object.keys(dbByCode), ...Object.keys(memStats.totalByCode)])
    for (const code of allCodes) {
      const dbCnt = dbByCode[code] ?? 0
      const memTotal = memStats.totalByCode[code] ?? 0
      const memSkipped = memStats.skippedByCode[code] ?? 0
      byCode[code] = Math.max(memTotal, dbCnt + memSkipped)
    }

    // 4. Signals & open threads summary
    const sigAggRes = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'pending')::int AS pending_cnt,
         COUNT(*) FILTER (WHERE status = 'acked')::int AS acked_cnt,
         COUNT(*) FILTER (WHERE status = 'pending' AND severity = 'critical')::int AS crit_cnt,
         COUNT(*) FILTER (WHERE status = 'pending' AND severity = 'high')::int AS high_cnt,
         MIN(created_at) FILTER (WHERE status = 'pending') AS oldest_pending
       FROM platform_signals`,
    )
    const threadAggRes = await pool.query(
      `SELECT
         COUNT(*)::int AS open_cnt,
         COALESCE(SUM(unread_by_platform_count), 0)::int AS unread_total
       FROM platform_threads
       WHERE status NOT IN ('resolved', 'archived')`,
    )

    return {
      schemaVersion: OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
      generatedAt: new Date().toISOString(),
      containerId: params.config.container.id,
      appId: params.config.containerAppId,
      runtime: {
        recipe: params.config.container.id,
        version: params.config.container.version,
        authMode: params.config.authMode,
        executionMode: params.config.executionMode,
        deliveryReleaseMode: params.config.deliveryReleaseMode,
        aiAccessGateMode: params.config.aiAccessGate.mode,
        buildHash: params.buildHash,
        draining: params.draining,
        uptimeSeconds: Math.max(0, Math.floor(params.uptimeSeconds)),
        activeSseConnections: Math.max(0, Math.floor(params.activeSseConnections)),
        dbOk,
        storageOk,
      },
      activeNow: {
        windowMinutes: activeWindowMinutes,
        activeUsersCount: activeUsersSet.size,
        activeProjectsCount: enrichedActive.length,
        runningProjectsCount,
        blockedProjectsCount,
        reserveOnlyProjectsCount,
        inFlightFrontdeskTurns: params.accessGate.getInFlightTurnCount(),
        activeProjects: enrichedActive.map((p, idx) => {
          const rawRow = activeProjRes.rows[idx]!
          return {
            projectId: p.id,
            subject: p.subject,
            title: p.title,
            status: p.status,
            deliveryReleaseMode: p.deliveryReleaseMode ?? 'auto',
            quotaStatus: (rawRow.quota_status ?? 'normal') as ProjectQuotaStatus,
            claimedBy: p.claimedBy,
            leaseExpiresAt: p.leaseExpiresAt,
            preferredExecutorId: p.preferredExecutorId ?? null,
            studioState: p.studioStatus?.state ?? null,
            coordinatorStage: p.studioStatus?.coordinatorStage ?? null,
            activeWavePhase: p.studioStatus?.activeWave?.phase ?? null,
            lastEventSeq: p.lastEventSeq,
            updatedAt: p.updatedAt,
          }
        }),
      },
      executors: {
        onlineTtlMs,
        summary: {
          online: onlineCount,
          draining: drainingCount,
          offline: offlineCount,
          totalActiveRuns,
          totalMaxConcurrent,
        },
        items: executorItems,
      },
      recentErrors: {
        windowMinutes,
        gate429: Math.max(memStats.total429, db429 + memStats.skipped429),
        gate403: Math.max(memStats.total403, db403 + memStats.skipped403),
        gate402: Math.max(memStats.total402, db402 + memStats.skipped402),
        gate503: Math.max(memStats.total503, db503 + memStats.skipped503),
        http5xx: params.accessGate.getHttp5xxCount(windowMinutes),
        http5xxScope: 'pod_memory',
        byCode,
      },
      signals: {
        pendingCount: Number(sigAggRes.rows[0]?.pending_cnt ?? 0),
        ackedCount: Number(sigAggRes.rows[0]?.acked_cnt ?? 0),
        criticalPendingCount: Number(sigAggRes.rows[0]?.crit_cnt ?? 0),
        highPendingCount: Number(sigAggRes.rows[0]?.high_cnt ?? 0),
        openThreadsCount: Number(threadAggRes.rows[0]?.open_cnt ?? 0),
        unreadByPlatformTotal: Number(threadAggRes.rows[0]?.unread_total ?? 0),
        oldestPendingSignalAt: toIsoOrNull(sigAggRes.rows[0]?.oldest_pending),
      },
    }
  }
}
