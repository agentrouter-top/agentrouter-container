import type {
  WatchWorkerAuthMode,
  WatchWorkerQuotaSource,
  WatchWorkerStatus,
} from '@agentrouter-top/container-protocol'
import { HttpError } from '../../../errors.ts'
import { toIso, toIsoOrNull } from '../../shared/mappers.ts'

export const DEFAULT_MIN_CLAIM_HEADROOM_PCT = 10
export const DEFAULT_QUOTA_YIELD_DELTA_PCT = 15
export const DEFAULT_AFFINITY_MIN_HEADROOM_PCT = 15
export const DEFAULT_WATCH_WORKER_ROUTING_TTL_MS = 45_000
export const MIN_LEASE_TTL_SECONDS = 15
export const MAX_LEASE_TTL_SECONDS = 3_600
export const DEFAULT_LEASE_TTL_SECONDS = 90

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

export function clampLeaseTtlSeconds(
  raw: number | undefined,
  fallback = DEFAULT_LEASE_TTL_SECONDS,
): number {
  if (raw === undefined || !Number.isFinite(raw)) return fallback
  return Math.min(MAX_LEASE_TTL_SECONDS, Math.max(MIN_LEASE_TTL_SECONDS, Math.trunc(raw)))
}

export function assertValidLeaseEpoch(epoch: number, projectId: string): number {
  if (!Number.isFinite(epoch) || !Number.isInteger(epoch) || epoch < 0) {
    throw new HttpError(
      400,
      'invalid_lease_epoch',
      `Invalid lease epoch (${String(epoch)}) for project ${projectId}: must be a non-negative integer`,
      { providedLeaseEpoch: Number.isFinite(epoch) ? epoch : null },
    )
  }
  return epoch
}

export function mapWatchLeaseRow(row: Record<string, unknown>): ProjectWatchLeaseRow {
  const rawEpoch = Number(row.lease_epoch ?? 0)
  const leaseEpoch = Number.isFinite(rawEpoch) && rawEpoch >= 0 ? Math.trunc(rawEpoch) : 0
  return {
    projectId: String(row.project_id),
    workerId: row.worker_id
      ? String(row.worker_id)
      : row.holder_worker_id
        ? String(row.holder_worker_id)
        : null,
    holderWorkerId: row.holder_worker_id
      ? String(row.holder_worker_id)
      : row.worker_id
        ? String(row.worker_id)
        : null,
    holderAgentId: row.holder_agent_id ? String(row.holder_agent_id) : null,
    leaseEpoch,
    status: row.status === 'active' || row.status === 'draining' ? row.status : 'released',
    leaseTtlSeconds: clampLeaseTtlSeconds(Number(row.lease_ttl_seconds ?? DEFAULT_LEASE_TTL_SECONDS)),
    acquiredAt: toIsoOrNull(row.acquired_at),
    renewedAt: toIsoOrNull(row.renewed_at ?? row.heartbeat_at),
    heartbeatAt: toIsoOrNull(row.heartbeat_at ?? row.renewed_at),
    expiresAt: toIsoOrNull(row.expires_at ?? row.lease_expires_at),
    leaseExpiresAt: toIsoOrNull(row.lease_expires_at ?? row.expires_at),
    handoverTargetWorkerId: row.handover_target_worker_id
      ? String(row.handover_target_worker_id)
      : null,
    updatedAt: toIso(row.updated_at),
  }
}

export function mapWorkerStatusForBridgeExecutors(
  status: WatchWorkerStatus,
): 'online' | 'draining' | 'offline' {
  if (status === 'offline') return 'offline'
  if (status === 'draining' || status === 'cooldown') return 'draining'
  return 'online'
}

export function mapWorkerHeartbeatResponse(
  r: Record<string, unknown>,
): import('@agentrouter-top/container-protocol').WatchWorkerHeartbeatResponse {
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
}
