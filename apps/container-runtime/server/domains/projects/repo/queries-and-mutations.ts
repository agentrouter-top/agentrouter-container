// Project query & metadata mutation operations for ProjectsDomain.

import {
  UpdateCollaborationModeInputSchema,
  UpdateProjectInputSchema,
  UpdateWorkModeInputSchema,
  findWorkModeById,
  resolveDefaultWorkMode,
  type Project,
  type ProjectCollaborationMode,
  type ProjectEvent,
  type ProjectStatus,
  type WorkModeManifest,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../../db.ts'
import { HttpError } from '../../../errors.ts'
import type { ProjectAccessContext, StoreDomainContext } from '../../shared/types.ts'

export async function listProjectsBySubject(
  ctx: StoreDomainContext,
  subject: string,
): Promise<Project[]> {
  const { rows } = await ctx.pool.query(
    `SELECT * FROM projects
     WHERE subject = $1 AND purged_at IS NULL
     ORDER BY updated_at DESC, created_at DESC`,
    [subject],
  )
  return ctx.enrichProjectRows(rows)
}

export async function listProjectsForAccess(
  ctx: StoreDomainContext,
  access: ProjectAccessContext,
): Promise<Project[]> {
  if (ctx.getWorkspaceAccess() === 'operator_shared') {
    if (!access.isOperator || access.isGuest || access.subject.startsWith('gst_')) {
      throw new HttpError(
        403,
        'operator_auth_required',
        'Authenticated operator account required; anonymous guests cannot access operational workspaces',
      )
    }
    const { rows } = await ctx.pool.query(
      `SELECT * FROM projects
       WHERE container_id = $1 AND purged_at IS NULL
       ORDER BY updated_at DESC`,
      [ctx.container.id],
    )
    return ctx.enrichProjectRows(rows)
  }
  return listProjectsBySubject(ctx, access.subject)
}

export async function listProjectsForBridge(
  ctx: StoreDomainContext,
  statuses: ProjectStatus[] | null,
  limit = 50,
): Promise<Project[]> {
  const boundedLimit = Math.max(1, Math.min(100, limit))
  if (statuses && statuses.length > 0) {
    const { rows } = await ctx.pool.query(
      `SELECT * FROM projects
       WHERE purged_at IS NULL AND archived_at IS NULL AND status <> 'purged' AND status = ANY($1::text[])
       ORDER BY created_at DESC LIMIT $2`,
      [statuses, boundedLimit],
    )
    return ctx.enrichProjectRows(rows)
  }
  const { rows } = await ctx.pool.query(
    `SELECT * FROM projects
     WHERE purged_at IS NULL AND archived_at IS NULL AND status <> 'purged'
     ORDER BY created_at DESC LIMIT $1`,
    [boundedLimit],
  )
  return ctx.enrichProjectRows(rows)
}

export async function getProjectOrThrow(
  ctx: StoreDomainContext,
  projectId: string,
  expectedSubject?: string | ProjectAccessContext,
): Promise<Project> {
  const { rows } = await ctx.pool.query(`SELECT * FROM projects WHERE id = $1`, [projectId])
  if (!rows[0]) {
    throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
  }
  const enriched = await ctx.enrichProjectRows([rows[0]])
  const project = enriched[0]!
  ctx.requireProjectAccess(project, expectedSubject)
  return project
}

export async function updateProjectTitle(
  ctx: StoreDomainContext,
  projectId: string,
  expectedAccess: string | ProjectAccessContext,
  rawBody: unknown,
): Promise<{ project: Project }> {
  const body = UpdateProjectInputSchema.parse(rawBody)
  const updatedRow = await withTransaction(ctx.pool, async (client) => {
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
    const res = await client.query(
      `UPDATE projects SET title = $2, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [projectId, body.title],
    )
    return res.rows[0]!
  })
  const enriched = await ctx.enrichProjectRows([updatedRow])
  return { project: enriched[0]! }
}

export async function updateProjectCollaborationMode(
  ctx: StoreDomainContext,
  projectId: string,
  expectedAccess: string | ProjectAccessContext,
  rawBody: unknown,
): Promise<{ project: Project; collaborationMode: ProjectCollaborationMode }> {
  const body = UpdateCollaborationModeInputSchema.parse(rawBody)
  const updatedRow = await withTransaction(ctx.pool, async (client) => {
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
    const res = await client.query(
      `UPDATE projects SET collaboration_mode = $2, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [projectId, body.mode],
    )
    return res.rows[0]!
  })
  const enriched = await ctx.enrichProjectRows([updatedRow])
  const project = enriched[0]!
  return {
    project,
    collaborationMode: project.collaborationMode ?? body.mode,
  }
}

export async function updateProjectWorkMode(
  ctx: StoreDomainContext,
  projectId: string,
  expectedAccess: string | ProjectAccessContext,
  rawBody: unknown,
): Promise<{
  project: Project
  activeWorkMode: string
  workMode: WorkModeManifest
  changed: boolean
  event: ProjectEvent | null
}> {
  const body = UpdateWorkModeInputSchema.parse(rawBody)
  const targetMode = findWorkModeById(ctx.container, body.workModeId)
  if (!targetMode) {
    throw new HttpError(
      400,
      'invalid_work_mode',
      `Unknown workModeId "${body.workModeId}" for recipe "${ctx.container.id}"`,
      {
        workModeId: body.workModeId,
        recipeId: ctx.container.id,
        allowedWorkModes: (ctx.container.workModes ?? []).map((m) => m.id),
      },
    )
  }

  const outcome = await withTransaction(ctx.pool, async (client) => {
    const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
      projectId,
    ])
    if (!projRes.rows[0]) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
    }
    const row = projRes.rows[0]
    const existing = ctx.mapProjectRow(row)
    ctx.requireProjectAccess(existing, expectedAccess)
    if (row.purged_at) {
      throw new HttpError(409, 'project_purged', `Project ${existing.id} has been purged`)
    }

    const storedMode = typeof row.active_work_mode === 'string' && row.active_work_mode.trim()
      ? row.active_work_mode.trim()
      : null
    const previousModeId = storedMode ?? resolveDefaultWorkMode(ctx.container)?.id ?? null
    if (previousModeId === targetMode.id) {
      if (storedMode !== targetMode.id) {
        const backfilled = await client.query(
          `UPDATE projects SET active_work_mode = $2 WHERE id = $1 RETURNING *`,
          [projectId, targetMode.id],
        )
        return { row: backfilled.rows[0] ?? row, changed: false, event: null as ProjectEvent | null }
      }
      return { row, changed: false, event: null as ProjectEvent | null }
    }

    await client.query(
      `UPDATE projects SET active_work_mode = $2, updated_at = NOW() WHERE id = $1`,
      [projectId, targetMode.id],
    )
    const previousMode = findWorkModeById(ctx.container, previousModeId)
    const summary =
      previousMode && previousMode.id !== targetMode.id
        ? `工作模式已从「${previousMode.title}」切换为「${targetMode.title}」。`
        : `工作模式已切换为「${targetMode.title}」。`
    const { event } = await ctx.appendEventTx(
      client,
      projectId,
      { role: 'system', id: 'work-mode' },
      {
        kind: 'milestone',
        stageId: 'work_mode.switched',
        label: `已切换工作模式：${targetMode.title}`,
        status: 'completed',
        summary,
        lane: 'system',
        meta: {
          eventType: 'mode_switched',
          workModeId: targetMode.id,
          previousWorkModeId: previousModeId,
          skillName: targetMode.skillName,
          costTier: targetMode.costTier,
          policyHint: targetMode.policyHint ?? 'default',
        },
      },
    )
    const updatedRes = await client.query(`SELECT * FROM projects WHERE id = $1`, [projectId])
    return { row: updatedRes.rows[0]!, changed: true, event }
  })

  if (outcome.event) {
    ctx.notifyProject(projectId, outcome.event)
  }
  const enriched = await ctx.enrichProjectRows([outcome.row])
  const project = enriched[0]!
  return {
    project,
    activeWorkMode: project.activeWorkMode ?? targetMode.id,
    workMode: targetMode,
    changed: outcome.changed,
    event: outcome.event,
  }
}
