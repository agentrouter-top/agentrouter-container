// Project archive & unarchive lifecycle transitions with transactional active-quota enforcement.

import type { Project, ProjectQuotaSummary } from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../../db.ts'
import { HttpError } from '../../../errors.ts'
import type { EntitlementsService } from '../../billing/entitlements-service.ts'
import type { ProjectAccessContext, StoreDomainContext } from '../../shared/types.ts'
import {
  computeAdvisoryLockKeys,
  computeSubjectProjectQuota,
  computeSubjectProjectQuotaWithEntitlement,
  throwActiveProjectLimitError,
} from './quota-and-locks.ts'

export async function archiveProject(
  ctx: StoreDomainContext,
  entitlementsService: EntitlementsService,
  projectId: string,
  expectedAccess: string | ProjectAccessContext,
): Promise<{ project: Project; projectQuota: ProjectQuotaSummary }> {
  const isExplicitOp =
    typeof expectedAccess === 'object' && Boolean(expectedAccess.isExplicitOperator)
  const { updatedRow, projectQuota } = await withTransaction(ctx.pool, async (client) => {
    const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
      projectId,
    ])
    if (!projRes.rows[0]) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
    }
    const existing = ctx.mapProjectRow(projRes.rows[0])
    ctx.requireProjectAccess(existing, expectedAccess)
    if (existing.kind === 'main') {
      throw new HttpError(400, 'main_assistant_protected', 'Main assistant cannot be archived')
    }
    if (projRes.rows[0].purged_at) {
      throw new HttpError(409, 'project_purged', `Project ${existing.id} has been purged`)
    }
    const res = await client.query(
      `UPDATE projects
       SET archived_at = COALESCE(archived_at, NOW()), updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [projectId],
    )
    const quota = await computeSubjectProjectQuota(
      ctx,
      entitlementsService,
      client,
      existing.subject,
      isExplicitOp,
    )
    return { updatedRow: res.rows[0]!, projectQuota: quota }
  })
  const enriched = await ctx.enrichProjectRows([updatedRow])
  return { project: enriched[0]!, projectQuota }
}

export async function unarchiveProject(
  ctx: StoreDomainContext,
  entitlementsService: EntitlementsService,
  projectId: string,
  expectedAccess: string | ProjectAccessContext,
): Promise<{ project: Project; projectQuota: ProjectQuotaSummary }> {
  const isExplicitOp =
    typeof expectedAccess === 'object' && Boolean(expectedAccess.isExplicitOperator)
  const { updatedRow, projectQuota } = await withTransaction(ctx.pool, async (client) => {
    const subjectLookup = await client.query(`SELECT subject FROM projects WHERE id = $1`, [
      projectId,
    ])
    if (!subjectLookup.rows[0]) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
    }
    const [lk1, lk2] = computeAdvisoryLockKeys(
      'subject_active_projects',
      String(subjectLookup.rows[0].subject),
    )
    await client.query(`SELECT pg_advisory_xact_lock($1::int, $2::int)`, [lk1, lk2])

    const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
      projectId,
    ])
    if (!projRes.rows[0]) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
    }
    const existing = ctx.mapProjectRow(projRes.rows[0])
    ctx.requireProjectAccess(existing, expectedAccess)
    if (projRes.rows[0].purged_at) {
      throw new HttpError(409, 'project_purged', `Project ${existing.id} has been purged`)
    }

    if (
      existing.kind === 'space' &&
      projRes.rows[0].archived_at !== null &&
      projRes.rows[0].archived_at !== undefined
    ) {
      const personalAcc = await ctx.ensurePersonalBillingAccountTx(
        client,
        existing.subject,
        null,
        { grantStarter: false },
      )
      await client.query(`SELECT id FROM billing_accounts WHERE id = $1 FOR UPDATE`, [
        personalAcc.id,
      ])
      const quotaEval = await computeSubjectProjectQuotaWithEntitlement(
        ctx,
        entitlementsService,
        client,
        existing.subject,
        isExplicitOp,
      )
      if (!quotaEval.allowed) {
        throwActiveProjectLimitError({
          action: 'unarchive',
          subject: existing.subject,
          projectId,
          quotaEval,
        })
      }
    }

    const res = await client.query(
      `UPDATE projects
       SET archived_at = NULL, updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [projectId],
    )
    const quotaAfter = await computeSubjectProjectQuota(
      ctx,
      entitlementsService,
      client,
      existing.subject,
      isExplicitOp,
    )
    return { updatedRow: res.rows[0]!, projectQuota: quotaAfter }
  })
  const enriched = await ctx.enrichProjectRows([updatedRow])
  return { project: enriched[0]!, projectQuota }
}
