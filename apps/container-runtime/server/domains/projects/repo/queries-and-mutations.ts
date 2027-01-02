// Project query & metadata mutation operations for ProjectsDomain.

import {
  CANONICAL_MESH_TOPICS,
  UpdateCollaborationModeInputSchema,
  UpdateProjectInputSchema,
  type CardEventBody,
  type Project,
  type ProjectCollaborationMode,
  type ProjectKind,
  type ProjectStatus,
  type UiComponentEventBody,
  type UiComponentType,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../../db.ts'
import { HttpError } from '../../../errors.ts'
import type { ProjectAccessContext, StoreDomainContext } from '../../shared/types.ts'

const BRIDGE_PENDING_SIGNAL_TOPICS: readonly string[] = [
  'platform.agent_reply',
  ...CANONICAL_MESH_TOPICS,
]

const NON_SUBSTANTIVE_AGENT_EVENT_KINDS_SQL = `'coordinator_receipt', 'team_activity', 'agent_handoff', 'agent_challenge', 'canvas_activity', 'file_updated', 'subagent_tree', 'turn_status'`

export interface ListProjectsForBridgeOptions {
  kinds?: ProjectKind[] | null
  hasPendingWork?: boolean
}

export interface ListProjectsFilterOptions {
  kinds?: ProjectKind[] | null
}

export async function listProjectsBySubject(
  ctx: StoreDomainContext,
  subject: string,
  options: ListProjectsFilterOptions = {},
): Promise<Project[]> {
  const kinds = options.kinds && options.kinds.length > 0 ? options.kinds : null
  const { rows } = kinds
    ? await ctx.pool.query(
        `SELECT * FROM projects
         WHERE subject = $1 AND purged_at IS NULL AND kind = ANY($2::text[])
         ORDER BY updated_at DESC, created_at DESC`,
        [subject, kinds],
      )
    : await ctx.pool.query(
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
  options: ListProjectsFilterOptions = {},
): Promise<Project[]> {
  const kinds = options.kinds && options.kinds.length > 0 ? options.kinds : null
  if (ctx.getWorkspaceAccess() === 'operator_shared') {
    if (!access.isOperator || access.isGuest || access.subject.startsWith('gst_')) {
      throw new HttpError(
        403,
        'operator_auth_required',
        'Authenticated operator account required; anonymous guests cannot access operational workspaces',
      )
    }
    const { rows } = kinds
      ? await ctx.pool.query(
          `SELECT * FROM projects
           WHERE container_id = $1 AND purged_at IS NULL AND kind = ANY($2::text[])
           ORDER BY updated_at DESC`,
          [ctx.container.id, kinds],
        )
      : await ctx.pool.query(
          `SELECT * FROM projects
           WHERE container_id = $1 AND purged_at IS NULL
           ORDER BY updated_at DESC`,
          [ctx.container.id],
        )
    return ctx.enrichProjectRows(rows)
  }
  return listProjectsBySubject(ctx, access.subject, options)
}

export async function listProjectsForBridge(
  ctx: StoreDomainContext,
  statuses: ProjectStatus[] | null,
  limit = 50,
  options: ListProjectsForBridgeOptions = {},
): Promise<Project[]> {
  const boundedLimit = Math.max(1, Math.min(100, limit))
  const params: unknown[] = [BRIDGE_PENDING_SIGNAL_TOPICS]
  const whereClauses: string[] = [
    `p.purged_at IS NULL`,
    `p.archived_at IS NULL`,
    `p.status <> 'purged'`,
  ]

  // Prioritize projects with actionable unhandled customer/system events or pending reverse
  // platform/mesh signals so long-lived `main` assistants and older spaces never starve behind
  // >100 newer idle chats. Terminal, manual_release, and quota-blocked projects never crowd out
  // actionable pending work.
  const pendingWorkSql = `(
    p.status NOT IN ('completed', 'cancelled', 'purged', 'draft')
    AND COALESCE(p.delivery_release_mode, 'auto') <> 'manual_release'
    AND COALESCE(p.quota_status, 'normal') NOT IN ('blocked_insufficient_credits', 'blocked_member_limit', 'blocked_hard_cap')
    AND (
      (
        p.last_event_seq > 0
        AND EXISTS (
          SELECT 1
          FROM project_events pe_in
          WHERE pe_in.project_id = p.id
            AND (
              (pe_in.actor_role = 'customer'
                AND COALESCE(pe_in.payload->>'kind', '') <> 'annotation'
                AND COALESCE((pe_in.payload->'meta'->>'noAutoWake')::boolean, FALSE) = FALSE
                AND NOT (pe_in.payload @> '{"kind":"ui_interaction","action":"dismiss"}'::jsonb))
              OR (pe_in.actor_role = 'system' AND pe_in.payload->>'kind' = 'signal_received')
            )
            AND pe_in.seq > COALESCE((
              SELECT MAX(pe_ag.seq)
              FROM project_events pe_ag
              WHERE pe_ag.project_id = p.id
                AND pe_ag.actor_role = 'agent'
                AND COALESCE(pe_ag.payload->>'kind', '') NOT IN (${NON_SUBSTANTIVE_AGENT_EVENT_KINDS_SQL})
            ), 0)
        )
      )
      OR EXISTS (
        SELECT 1
        FROM platform_signals ps
        WHERE ps.project_id = p.id
          AND ps.status = 'pending'
          AND ps.topic = ANY($1::text[])
      )
    )
  )`

  if (statuses && statuses.length > 0) {
    params.push(statuses)
    whereClauses.push(`p.status = ANY($${params.length}::text[])`)
  }
  if (options.kinds && options.kinds.length > 0) {
    params.push(options.kinds)
    whereClauses.push(`p.kind = ANY($${params.length}::text[])`)
  }
  if (options.hasPendingWork) {
    whereClauses.push(pendingWorkSql)
  }

  params.push(boundedLimit)
  const limitParam = `$${params.length}`

  const { rows } = await ctx.pool.query(
    `SELECT p.* FROM projects p
     WHERE ${whereClauses.join(' AND ')}
     ORDER BY
       (CASE WHEN ${pendingWorkSql} THEN 0 ELSE 1 END) ASC,
       p.updated_at DESC,
       p.created_at DESC
     LIMIT ${limitParam}`,
    params,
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
      `UPDATE projects
       SET title = $2,
           intake_data = COALESCE(intake_data, '{}'::jsonb) - 'autoTitlePending',
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [projectId, body.title],
    )
    return res.rows[0]!
  })
  const enriched = await ctx.enrichProjectRows([updatedRow])
  return { project: enriched[0]! }
}

export interface PendingDecisionItem {
  cardId: string
  componentId: string
  kind: 'card' | 'ui_component'
  projectId: string
  projectTitle: string
  cardType: string
  componentType?: UiComponentType
  title: string
  summary: string
  seq: number
  createdAt: string
}

export async function listCustomerPendingDecisions(
  ctx: StoreDomainContext,
  subject: string,
): Promise<{ count: number; items: PendingDecisionItem[] }> {
  const { rows } = await ctx.pool.query(
    `SELECT
       pe.card_id,
       pe.project_id,
       p.title AS project_title,
       pe.seq,
       pe.created_at,
       pe.payload
     FROM project_events pe
     INNER JOIN projects p ON p.id = pe.project_id
     WHERE p.subject = $1
       AND p.purged_at IS NULL
       AND p.status NOT IN ('cancelled', 'completed')
       AND pe.card_id IS NOT NULL
       AND pe.card_status = 'open'
       AND (
         pe.payload->>'kind' = 'card' OR (
           pe.payload->>'kind' = 'ui_component'
           AND pe.payload->'interactive' = 'true'::jsonb
           AND pe.payload->'requiresBell' IS DISTINCT FROM 'false'::jsonb
         )
       )
     ORDER BY pe.created_at DESC, pe.seq DESC
     LIMIT 50`,
    [subject],
  )
  const items: PendingDecisionItem[] = rows.map((row) => {
    const payload = row.payload as CardEventBody | UiComponentEventBody
    const cardId = String(row.card_id)
    const card = payload.kind === 'card' ? payload.card : payload
    const componentType = payload.kind === 'ui_component' ? payload.componentType : undefined
    const cardType = 'type' in card ? card.type : card.componentType
    const title = card.title?.trim() || '待确认事项'
    const summary = ('type' in card && card.type === 'clarification_form' ? card.description : card.summary)?.trim() ?? ''
    const createdAt =
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at ?? '')
    return {
      cardId,
      componentId: cardId,
      kind: payload.kind,
      projectId: String(row.project_id),
      projectTitle: String(row.project_title ?? '').trim() || '未命名空间',
      cardType,
      ...(componentType ? { componentType } : {}),
      title,
      summary,
      seq: Number(row.seq),
      createdAt,
    }
  })
  return { count: items.length, items }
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
