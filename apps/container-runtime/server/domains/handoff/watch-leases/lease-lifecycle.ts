import type { Pool, PoolClient } from 'pg'
import { HttpError } from '../../../errors.ts'
import {
  assertValidLeaseEpoch,
  clampLeaseTtlSeconds,
  mapWatchLeaseRow,
  type ProjectWatchLeaseRow,
} from './types-and-mappers.ts'

export async function getProjectLeaseTx(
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

export async function getProjectLease(
  pool: Pool,
  projectId: string,
): Promise<ProjectWatchLeaseRow | null> {
  const { rows } = await pool.query(
    `SELECT * FROM project_watch_leases WHERE project_id = $1`,
    [projectId],
  )
  return rows[0] ? mapWatchLeaseRow(rows[0]) : null
}

/**
 * Acquire or renew a project lease inside an existing transaction (`projects` already locked `FOR UPDATE`).
 * Increments `lease_epoch` monotonically on any new acquisition or holder change!
 */
export async function acquireOrRenewLeaseTx(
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
  const rawPrev = params.existingLease?.leaseEpoch ?? 0
  const prevEpoch = Number.isInteger(rawPrev) && rawPrev >= 0 ? rawPrev : 0
  const nextEpoch = params.isSelfRenewal && prevEpoch > 0 ? prevEpoch : prevEpoch + 1
  const isFreshAcquisition = !params.isSelfRenewal || prevEpoch === 0
  const leaseTtlSeconds = clampLeaseTtlSeconds(params.leaseTtlSeconds)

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
      leaseTtlSeconds,
      params.leaseExpiresAt,
      isFreshAcquisition,
    ],
  )
  return mapWatchLeaseRow(rows[0]!)
}

/**
 * Renew an existing lease heartbeat without changing holder or epoch.
 * Blocks split-brain takeover: released leases and leases held by a different worker (even if
 * expired or draining) MUST go through `acquireOrRenewLeaseTx` so `lease_epoch` increments!
 */
export async function renewLeaseHeartbeatTx(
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
  const providedEpoch =
    params.providedLeaseEpoch !== undefined
      ? assertValidLeaseEpoch(params.providedLeaseEpoch, params.projectId)
      : undefined
  const existing = await getProjectLeaseTx(client, params.projectId, true)
  if (existing) {
    if (providedEpoch !== undefined && providedEpoch !== existing.leaseEpoch) {
      throw new HttpError(
        409,
        'stale_lease_epoch',
        `Stale lease epoch ${providedEpoch} (current: ${existing.leaseEpoch}) for project ${params.projectId}`,
        {
          currentLeaseEpoch: existing.leaseEpoch,
          providedLeaseEpoch: providedEpoch,
          holderWorkerId: existing.holderWorkerId,
        },
      )
    }
    if (existing.status === 'released') {
      throw new HttpError(
        409,
        'stale_lease_epoch',
        `Project ${params.projectId} lease was released (epoch ${existing.leaseEpoch}); claim required before heartbeat renewal`,
        {
          currentLeaseEpoch: existing.leaseEpoch,
          providedLeaseEpoch: providedEpoch ?? null,
          holderWorkerId: existing.holderWorkerId,
        },
      )
    }
    if (existing.holderWorkerId && existing.holderWorkerId !== params.workerId) {
      throw new HttpError(
        409,
        'stale_lease_epoch',
        `Project ${params.projectId} lease is held by ${existing.holderWorkerId} (epoch ${existing.leaseEpoch})`,
        {
          currentLeaseEpoch: existing.leaseEpoch,
          providedLeaseEpoch: providedEpoch ?? null,
          holderWorkerId: existing.holderWorkerId,
        },
      )
    }
  }

  const nextEpoch = existing ? Math.max(1, existing.leaseEpoch) : 1
  const leaseTtlSeconds = clampLeaseTtlSeconds(params.leaseTtlSeconds)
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
      leaseTtlSeconds,
      params.leaseExpiresAt,
    ],
  )
  return mapWatchLeaseRow(rows[0]!)
}

export async function releaseLeaseTx(
  client: PoolClient,
  params: {
    projectId: string
    providedLeaseEpoch?: number
    handoverTargetWorkerId?: string | null
  },
): Promise<number> {
  const providedEpoch =
    params.providedLeaseEpoch !== undefined
      ? assertValidLeaseEpoch(params.providedLeaseEpoch, params.projectId)
      : undefined
  const existing = await getProjectLeaseTx(client, params.projectId, true)
  if (!existing) return 0

  if (providedEpoch !== undefined && providedEpoch < existing.leaseEpoch) {
    throw new HttpError(
      409,
      'stale_lease_epoch',
      `Stale lease epoch ${providedEpoch} (current: ${existing.leaseEpoch}) for project ${params.projectId}`,
      {
        currentLeaseEpoch: existing.leaseEpoch,
        providedLeaseEpoch: providedEpoch,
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

