// Project lease heartbeat renewal and release/handoff transactions for ProjectsDomain.

import {
  HeartbeatRequestSchema,
  ReleaseProjectRequestSchema,
  type Project,
  type ProjectStatus,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../../db.ts'
import { HttpError } from '../../../errors.ts'
import type { StoreDomainContext } from '../../shared/types.ts'

export async function heartbeatProject(
  ctx: StoreDomainContext,
  projectId: string,
  rawBody: unknown,
): Promise<{
  projectId: string
  agentId: string
  leaseExpiresAt: string
  leaseEpoch: number
  workerId: string
}> {
  const body = HeartbeatRequestSchema.parse(rawBody)

  return withTransaction(ctx.pool, async (client) => {
    const { rows } = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
      projectId,
    ])
    if (!rows[0]) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
    }
    const project = ctx.mapProjectRow(rows[0])
    const executorId = body.workerId?.trim() || body.executorId?.trim() || body.agentId
    const isSameOwner =
      project.claimedBy === body.agentId &&
      (!project.preferredExecutorId || project.preferredExecutorId === executorId)
    if (project.claimedBy && !isSameOwner) {
      if (body.leaseEpoch !== undefined) {
        throw new HttpError(
          409,
          'stale_lease_epoch',
          `Project ${projectId} lease is owned by ${project.claimedBy}; epoch ${body.leaseEpoch} is stale`,
          {
            providedLeaseEpoch: body.leaseEpoch,
            holderWorkerId: project.preferredExecutorId ?? project.claimedBy,
          },
        )
      }
      throw new HttpError(409, 'lease_owned_by_other', `Project leased by ${project.claimedBy}`)
    }

    await ctx.recordExecutorPresenceTx(client, {
      executorId,
      activeRuns: body.activeRuns,
      maxConcurrent: body.maxConcurrent,
      status: body.draining ? 'draining' : 'online',
    })
    if (ctx.watchLeases) {
      await ctx.watchLeases.upsertWorkerPresenceTx(client, {
        workerId: executorId,
        agentId: body.agentId,
        activeRuns: body.activeRuns,
        maxConcurrent: body.maxConcurrent,
        quotaHeadroomPct: body.quotaHeadroomPct,
        draining: body.draining,
        cooldownUntil: body.cooldownUntil,
      })
    }
    const leaseExpiresAt = new Date(Date.now() + body.leaseTtlSeconds * 1000).toISOString()
    const renewedLease = ctx.watchLeases
      ? await ctx.watchLeases.renewLeaseHeartbeatTx(client, {
          projectId,
          workerId: executorId,
          agentId: body.agentId,
          leaseTtlSeconds: body.leaseTtlSeconds,
          leaseExpiresAt,
          providedLeaseEpoch: body.leaseEpoch,
        })
      : null
    await client.query(
      `UPDATE projects
       SET claimed_by = $2,
           lease_expires_at = $3,
           preferred_executor_id = $4,
           last_executor_seen_at = NOW(),
           updated_at = NOW()
       WHERE id = $1`,
      [projectId, body.agentId, leaseExpiresAt, executorId],
    )
    return {
      projectId: project.id,
      agentId: body.agentId,
      leaseExpiresAt,
      leaseEpoch: renewedLease?.leaseEpoch ?? body.leaseEpoch ?? 1,
      workerId: executorId,
    }
  })
}

export async function releaseProject(
  ctx: StoreDomainContext,
  projectId: string,
  rawBody: unknown,
): Promise<{
  project: Project
  releasedBy: string
  leaseEpoch: number
}> {
  const body = ReleaseProjectRequestSchema.parse(rawBody)

  const result = await withTransaction(ctx.pool, async (client) => {
    const { rows } = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
      projectId,
    ])
    if (!rows[0]) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
    }
    const project = ctx.mapProjectRow(rows[0])
    const releasingExecutorId = body.workerId?.trim() || body.executorId?.trim() || body.agentId

    if (body.leaseEpoch !== undefined && ctx.watchLeases) {
      const existingLease = await ctx.watchLeases.getProjectLeaseTx(client, projectId, true)
      if (existingLease && body.leaseEpoch < existingLease.leaseEpoch) {
        throw new HttpError(
          409,
          'stale_lease_epoch',
          `Stale lease epoch ${body.leaseEpoch} (current: ${existingLease.leaseEpoch}) for project ${projectId}`,
          {
            currentLeaseEpoch: existingLease.leaseEpoch,
            providedLeaseEpoch: body.leaseEpoch,
            holderWorkerId: existingLease.holderWorkerId,
          },
        )
      }
    }

    const isSameOwner =
      project.claimedBy === body.agentId &&
      (!project.preferredExecutorId || project.preferredExecutorId === releasingExecutorId)
    if (!isSameOwner) {
      throw new HttpError(
        409,
        'lease_owned_by_other',
        project.claimedBy
          ? `Project leased by ${project.claimedBy}`
          : `Project ${projectId} is not currently claimed by ${body.agentId}`,
      )
    }

    const leaseEpoch = ctx.watchLeases
      ? await ctx.watchLeases.releaseLeaseTx(client, {
          projectId,
          providedLeaseEpoch: body.leaseEpoch,
          handoverTargetWorkerId: body.handoverTargetWorkerId ?? null,
        })
      : 0

    const isSilentRelease = body.silent || !body.clearAffinity
    const nextStatus: ProjectStatus = isSilentRelease
      ? project.status
      : project.status === 'claimed'
        ? 'open'
        : project.status
    const updated = await client.query(
      `UPDATE projects
       SET claimed_by = NULL,
           lease_expires_at = NULL,
           status = $2,
           preferred_executor_id = CASE WHEN $3::boolean THEN NULL ELSE preferred_executor_id END,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [projectId, nextStatus, body.clearAffinity],
    )

    const appended = isSilentRelease
      ? null
      : await ctx.appendEventTx(
          client,
          project.id,
          { role: 'agent', id: body.agentId },
          {
            kind: 'milestone',
            stageId: project.currentStageId ?? 'handoff',
            label: 'Agent lease released',
            status: 'in_progress',
            summary: body.reason?.trim() || `Lease released by ${body.agentId} for handoff.`,
          },
        )

    return {
      project: ctx.mapProjectRow(updated.rows[0]!),
      releasedBy: body.agentId,
      leaseEpoch,
      event: appended?.event ?? null,
    }
  })

  if (result.event) {
    ctx.notifyProject(projectId, result.event)
  }
  return {
    project: result.project,
    releasedBy: result.releasedBy,
    leaseEpoch: result.leaseEpoch,
  }
}
