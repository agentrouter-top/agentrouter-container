import type { Project, ProjectEvent, ProjectUsageSummary } from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../../db.ts'
import { HttpError } from '../../../errors.ts'
import type { ProjectAccessContext, StoreDomainContext } from '../../shared/types.ts'

function formatStorageQuotaLabel(bytes: number): string {
  const n = Math.max(0, Number(bytes || 0))
  if (n >= 1024 * 1024 * 1024) {
    const gb = n / (1024 * 1024 * 1024)
    return Number.isInteger(gb) ? `${gb} GB` : `${gb.toFixed(2)} GB`
  }
  if (n >= 1024 * 1024) {
    const mb = n / (1024 * 1024)
    return Number.isInteger(mb) ? `${mb} MB` : `${mb.toFixed(1)} MB`
  }
  if (n >= 1024) {
    return `${(n / 1024).toFixed(1)} KB`
  }
  return `${n} B`
}

export function createProjectStorageQuotaError(
  usedBytes: number,
  maxProjectStorageBytes: number,
): HttpError {
  return new HttpError(
    413,
    'project_storage_quota_exceeded',
    `项目存储空间已达到上限（当前已用 ${formatStorageQuotaLabel(usedBytes)} / 额度 ${formatStorageQuotaLabel(maxProjectStorageBytes)}），请清理不需要的文件后重试`,
    { usedBytes, maxProjectStorageBytes },
  )
}

export async function getProjectStorageUsedBytes(
  queryable: {
    query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>
  },
  projectId: string,
): Promise<number> {
  const res = await queryable.query(
    `SELECT COALESCE(SUM(bytes), 0)::BIGINT AS total_bytes
     FROM sandbox_files
     WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL`,
    [projectId],
  )
  return Number(res.rows[0]?.total_bytes ?? 0)
}

export async function runUploadPreCheck(
  ctx: StoreDomainContext,
  input: {
    projectId: string
    expectedSubject?: string | ProjectAccessContext
    uploadedBy: 'customer' | 'agent'
    allowLockedConsultUpload?: boolean
    maxProjectStorageBytes?: number
    incomingBytes?: number
    replaceableDeliverablePath?: string
  },
): Promise<{ project: Project; usedBytes: number; replaceableBytes: number }> {
  const maxStorage = Number(input.maxProjectStorageBytes ?? 0)
  const enforceStorageQuota = Number.isFinite(maxStorage) && maxStorage > 0

  if (input.uploadedBy === 'customer') {
    let project: Project
    let usedBytes = 0
    let quotaUnblockedEvents: ProjectEvent[] = []
    let quotaUpdatedSummary: ProjectUsageSummary | null = null

    try {
      const preCheck = await withTransaction(ctx.pool, async (client) => {
        const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
          input.projectId,
        ])
        if (!projRes.rows[0]) {
          throw new HttpError(404, 'project_not_found', `Project not found: ${input.projectId}`)
        }
        const proj = ctx.mapProjectRow(projRes.rows[0])
        ctx.requireProjectAccess(proj, input.expectedSubject)
        if (projRes.rows[0].purged_at) {
          throw new HttpError(
            409,
            'project_purged',
            `Project ${proj.id} has been purged and can no longer accept file uploads`,
          )
        }
        if (proj.status === 'cancelled' || proj.status === 'completed') {
          throw new HttpError(
            409,
            'project_closed',
            `Project ${proj.id} is ${proj.status} and can no longer accept file uploads`,
          )
        }
        if (
          !input.allowLockedConsultUpload &&
          proj.workflowMode === 'consult' &&
          !proj.uploadUnlocked
        ) {
          const isZeroCost =
            ctx.container.pricingPolicy?.outcomeFees?.initialDraftCredits === 0 &&
            !ctx.container.pricingPolicy?.holdOnApprovalGate
          throw new HttpError(
            403,
            'upload_locked',
            isZeroCost
              ? '当前处于需求沟通阶段，请先确认方案后再上传材料。'
              : '当前处于咨询阶段，请先确认方案并完成付款后再上传材料。',
          )
        }
        const quotaCheck = await ctx.assertProjectQuotaAllowsExecutionTx(
          client,
          projRes.rows[0],
          proj.subject,
        )
        let currentUsedBytes = 0
        if (enforceStorageQuota) {
          currentUsedBytes = await getProjectStorageUsedBytes(client, proj.id)
          const incoming = input.incomingBytes !== undefined ? Math.max(0, input.incomingBytes) : 0
          if (
            currentUsedBytes >= maxStorage ||
            (input.incomingBytes !== undefined && currentUsedBytes + incoming > maxStorage)
          ) {
            throw createProjectStorageQuotaError(currentUsedBytes, maxStorage)
          }
        }
        return {
          project: proj,
          usedBytes: currentUsedBytes,
          unblockedEvents: quotaCheck.unblockedEvents,
          updatedUsageSummary: quotaCheck.updatedUsageSummary,
        }
      })
      project = preCheck.project
      usedBytes = preCheck.usedBytes
      quotaUnblockedEvents = preCheck.unblockedEvents
      quotaUpdatedSummary = preCheck.updatedUsageSummary
    } catch (err) {
      if (err instanceof HttpError && err.details?.syncBlocked) {
        await ctx.markProjectBlockedInsufficientCredits(input.projectId)
      } else if (err instanceof HttpError && err.details?.syncMemberBlocked) {
        await ctx.markProjectBlockedMemberLimit(input.projectId)
      }
      throw err
    }
    for (const evt of quotaUnblockedEvents) {
      ctx.notifyProject(project.id, evt)
    }
    if (quotaUpdatedSummary) {
      ctx.notifyUsageStatus(project.id, quotaUpdatedSummary)
    }
    return { project, usedBytes, replaceableBytes: 0 }
  }

  const projRes = await ctx.pool.query(`SELECT * FROM projects WHERE id = $1`, [input.projectId])
  if (!projRes.rows[0]) {
    throw new HttpError(404, 'project_not_found', `Project not found: ${input.projectId}`)
  }
  const project = ctx.mapProjectRow(projRes.rows[0])
  ctx.requireProjectAccess(project, input.expectedSubject)
  if (projRes.rows[0].purged_at) {
    throw new HttpError(
      409,
      'project_purged',
      `Project ${project.id} has been purged and can no longer accept file uploads`,
    )
  }
  if (project.status === 'cancelled' || project.status === 'completed') {
    throw new HttpError(
      409,
      'project_closed',
      `Project ${project.id} is ${project.status} and can no longer accept file uploads`,
    )
  }
  let usedBytes = 0
  let replaceableBytes = 0
  if (enforceStorageQuota) {
    usedBytes = await getProjectStorageUsedBytes(ctx.pool, project.id)
    if (input.replaceableDeliverablePath) {
      const curRes = await ctx.pool.query(
        `SELECT bytes FROM sandbox_files
         WHERE project_id = $1 AND area = 'deliverables' AND path = $2
           AND purged_at IS NULL AND deleted_at IS NULL
         ORDER BY created_at DESC LIMIT 1`,
        [project.id, input.replaceableDeliverablePath],
      )
      replaceableBytes = Number(curRes.rows[0]?.bytes ?? 0)
    }
    const effectiveUsed = Math.max(0, usedBytes - replaceableBytes)
    const incoming = input.incomingBytes !== undefined ? Math.max(0, input.incomingBytes) : 0
    if (
      (input.incomingBytes === undefined && effectiveUsed >= maxStorage) ||
      (input.incomingBytes !== undefined && effectiveUsed + incoming > maxStorage)
    ) {
      throw createProjectStorageQuotaError(usedBytes, maxStorage)
    }
  }
  return { project, usedBytes, replaceableBytes }
}
