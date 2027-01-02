// Project lease claim logic with per-project serialization mutex, quota routing gate,
// soft affinity grace window, failover session_epoch increment, and lease acquisition.

import {
  ClaimProjectRequestSchema,
  type Project,
  type ProjectStatus,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../../db.ts'
import { HttpError } from '../../../errors.ts'
import type { StoreDomainContext } from '../../shared/types.ts'

export async function claimProject(
  ctx: StoreDomainContext,
  claimMutexes: Map<string, Promise<void>>,
  projectId: string,
  rawBody: unknown,
): Promise<{
  project: Project
  leaseTtlSeconds: number
  leaseExpiresAt: string
  leaseEpoch: number
  workerId: string
}> {
  const body = ClaimProjectRequestSchema.parse(rawBody)

  // Serialize concurrent claims for the same project within this runtime instance
  // (avoids single-worker PGlite overlapping-BEGIN collisions while PG `FOR UPDATE` enforces cross-pod atomicity).
  const prev = claimMutexes.get(projectId) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const chained = prev.then(() => gate)
  claimMutexes.set(projectId, chained)
  await prev

  let claimedTx: {
    updatedRow: Record<string, unknown>
    leaseTtlSeconds: number
    leaseExpiresAt: string
    leaseEpoch: number
    workerId: string
  }
  try {
    claimedTx = await withTransaction(ctx.pool, async (client) => {
      const { rows } = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = ctx.mapProjectRow(rows[0])
      const now = Date.now()
      const claimingExecutorId = body.workerId?.trim() || body.executorId?.trim() || body.agentId
      const existingLease = ctx.watchLeases
        ? await ctx.watchLeases.getProjectLeaseTx(client, projectId, true)
        : null
      const leaseRowActive = Boolean(
        existingLease &&
          (existingLease.status === 'active' || existingLease.status === 'draining') &&
          existingLease.leaseExpiresAt &&
          Date.parse(existingLease.leaseExpiresAt) > now,
      )

      const isSameOwner =
        project.claimedBy === body.agentId &&
        (!project.preferredExecutorId || project.preferredExecutorId === claimingExecutorId) &&
        (!leaseRowActive ||
          !existingLease?.holderWorkerId ||
          existingLease.holderWorkerId === claimingExecutorId)

      if (
        (project.claimedBy &&
          !isSameOwner &&
          project.leaseExpiresAt &&
          Date.parse(project.leaseExpiresAt) > now) ||
        (leaseRowActive &&
          existingLease?.holderWorkerId &&
          existingLease.holderWorkerId !== claimingExecutorId)
      ) {
        throw new HttpError(
          409,
          'already_claimed',
          `Project ${projectId} is currently leased by ${existingLease?.holderWorkerId ?? project.claimedBy}`,
        )
      }

      const isSelfRenewal =
        isSameOwner &&
        ((Boolean(project.leaseExpiresAt) && Date.parse(project.leaseExpiresAt!) > now) ||
          leaseRowActive)

      if (!isSelfRenewal && ctx.watchLeases) {
        const quotaGate = await ctx.watchLeases.evaluateQuotaRoutingGateTx(
          client,
          claimingExecutorId,
          {
            quotaHeadroomPct: body.quotaHeadroomPct,
            draining: body.draining,
            cooldownUntil: body.cooldownUntil,
          },
        )
        if (!quotaGate.allowed) {
          const retryAfterMs = quotaGate.retryAfterMs ?? 3_000
          const code =
            quotaGate.reason === 'worker_draining' ? 'worker_draining' : 'worker_low_headroom'
          throw new HttpError(
            409,
            code,
            code === 'worker_draining'
              ? `Worker ${claimingExecutorId} is draining and cannot claim new project ${projectId}`
              : `Worker ${claimingExecutorId} has low quota headroom (${quotaGate.callerHeadroomPct}%); yielding to healthier peer ${quotaGate.preferredWorkerId ?? 'unknown'}`,
            {
              workerId: claimingExecutorId,
              preferredWorkerId: quotaGate.preferredWorkerId ?? null,
              callerHeadroomPct: quotaGate.callerHeadroomPct,
              betterWorkerHeadroomPct: quotaGate.betterWorkerHeadroomPct ?? null,
              retryAfterMs,
              retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
            },
          )
        }
      }

      await ctx.recordExecutorPresenceTx(client, {
        executorId: claimingExecutorId,
        activeRuns: body.activeRuns,
        maxConcurrent: body.maxConcurrent,
        status: 'online',
      })
      if (ctx.watchLeases) {
        await ctx.watchLeases.upsertWorkerPresenceTx(client, {
          workerId: claimingExecutorId,
          agentId: body.agentId,
          activeRuns: body.activeRuns,
          maxConcurrent: body.maxConcurrent,
          quotaHeadroomPct: body.quotaHeadroomPct,
          draining: body.draining,
          cooldownUntil: body.cooldownUntil,
        })
      }

      if (!isSelfRenewal) {
        const affinity = await ctx.evaluateSoftAffinityTx(client, project, claimingExecutorId)
        if (!affinity.allowed) {
          const retryAfterMs = affinity.retryAfterMs ?? 500
          throw new HttpError(
            409,
            'affinity_grace_window',
            `Project ${projectId} is reserved in soft affinity grace window for ${affinity.preferredExecutorId}`,
            {
              preferredExecutorId: affinity.preferredExecutorId,
              retryAfterMs,
              retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
            },
          )
        }
      }

      const leaseExpiresAt = new Date(now + body.leaseTtlSeconds * 1000).toISOString()
      const nextStatus: ProjectStatus =
        project.status === 'open' || project.status === 'draft' ? 'claimed' : project.status
      const isExecutorFailover =
        Boolean(project.preferredExecutorId) && project.preferredExecutorId !== claimingExecutorId

      const leaseRow = ctx.watchLeases
        ? await ctx.watchLeases.acquireOrRenewLeaseTx(client, {
            projectId,
            workerId: claimingExecutorId,
            agentId: body.agentId,
            leaseTtlSeconds: body.leaseTtlSeconds,
            leaseExpiresAt,
            isSelfRenewal,
            existingLease,
          })
        : null

      const updated = await client.query(
        `UPDATE projects
         SET claimed_by = $2,
             lease_expires_at = $3,
             status = $4,
             preferred_executor_id = $5,
             last_executor_seen_at = NOW(),
             session_epoch = CASE WHEN $6::boolean THEN COALESCE(session_epoch, 1) + 1 ELSE COALESCE(session_epoch, 1) END,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [projectId, body.agentId, leaseExpiresAt, nextStatus, claimingExecutorId, isExecutorFailover],
      )
      return {
        updatedRow: updated.rows[0]!,
        leaseTtlSeconds: body.leaseTtlSeconds,
        leaseExpiresAt,
        leaseEpoch: leaseRow?.leaseEpoch ?? 1,
        workerId: claimingExecutorId,
      }
    })
  } finally {
    release()
    if (claimMutexes.get(projectId) === chained) {
      claimMutexes.delete(projectId)
    }
  }

  // Enrich strictly AFTER the PG transaction commits and releases the FOR UPDATE row lock
  // and pool connection (avoids holding DB locks/connections across remote Store HTTP calls).
  const [enrichedProject] = await ctx.enrichProjectRows([claimedTx.updatedRow])
  return {
    project: enrichedProject ?? ctx.mapProjectRow(claimedTx.updatedRow),
    leaseTtlSeconds: claimedTx.leaseTtlSeconds,
    leaseExpiresAt: claimedTx.leaseExpiresAt,
    leaseEpoch: claimedTx.leaseEpoch,
    workerId: claimedTx.workerId,
  }
}
