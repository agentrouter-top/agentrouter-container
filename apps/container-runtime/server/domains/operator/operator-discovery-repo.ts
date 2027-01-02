// Thin Read-Only Operator Control Plane v1 Discovery Queries:
//   - GET /api/operator/v1/users?q=&limit=
//   - GET /api/operator/v1/projects?subject=&status=&q=&includeArchived=&limit=
// Single batched SQL queries (zero N+1, zero secrets, zero password hashes).
import type { Pool } from 'pg'
import {
  OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
  type DeliveryReleaseMode,
  type OperatorProjectFilterStatus,
  type OperatorProjectsListItem,
  type OperatorProjectsListResponse,
  type OperatorUsersListItem,
  type OperatorUsersListResponse,
  type ProjectKind,
  type ProjectQuotaStatus,
  type ProjectStatus,
} from '@agentrouter-top/container-protocol'
import { toIso, toIsoOrNull } from '../shared/mappers.ts'
import type { OperatorEnvelopeContext } from './operator-control-repo.ts'

export interface OperatorUsersDiscoveryQuery {
  q?: string
  limit?: number
}

export interface OperatorProjectsDiscoveryQuery {
  subject?: string
  statuses?: OperatorProjectFilterStatus[]
  q?: string
  includeArchived?: boolean
  limit?: number
}

function escapeSqlLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

function parseStudioSummary(raw: unknown): {
  studioState: 'idle' | 'running' | null
  coordinatorStage: string | null
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { studioState: null, coordinatorStage: null }
  }
  const obj = raw as Record<string, unknown>
  const state = obj.state === 'idle' || obj.state === 'running' ? obj.state : null
  const stage =
    typeof obj.coordinatorStage === 'string' && obj.coordinatorStage.trim()
      ? obj.coordinatorStage.trim()
      : null
  return { studioState: state, coordinatorStage: stage }
}

export async function listOperatorUsers(
  pool: Pool,
  envCtx: OperatorEnvelopeContext,
  query: OperatorUsersDiscoveryQuery = {},
): Promise<OperatorUsersListResponse> {
  const cleanQ = query.q?.trim().slice(0, 128) || null
  const limit = Math.max(1, Math.min(100, Math.floor(query.limit ?? 30)))
  const likePattern = cleanQ ? `%${escapeSqlLikePattern(cleanQ)}%` : null

  const { rows } = await pool.query<{
    subject: string
    username: string | null
    display_name: string | null
    billing_name: string | null
    balance_credits: string | number | null
    held_credits: string | number | null
    active_project_count: string | number | null
    archived_project_count: string | number | null
    total_project_count: string | number | null
    last_activity_at: Date | string | null
    created_at: Date | string | null
  }>(
    `WITH all_subjects AS (
       SELECT subject FROM customer_accounts
       UNION
       SELECT subject FROM projects WHERE purged_at IS NULL
       UNION
       SELECT subject FROM credit_accounts
     ),
     project_agg AS (
       SELECT
         subject,
         COUNT(*) FILTER (WHERE archived_at IS NULL)::int AS active_project_count,
         COUNT(*) FILTER (WHERE archived_at IS NOT NULL)::int AS archived_project_count,
         COUNT(*)::int AS total_project_count,
         MAX(updated_at) AS last_activity_at
       FROM projects
       WHERE purged_at IS NULL
       GROUP BY subject
     ),
     personal_billing AS (
       SELECT DISTINCT ON (owner_subject)
         owner_subject AS subject,
         name AS billing_name
       FROM billing_accounts
       WHERE type = 'personal'
       ORDER BY owner_subject, updated_at DESC
     )
     SELECT
       s.subject,
       ca.username,
       ca.display_name,
       pb.billing_name,
       COALESCE(cr.balance_credits, 0) AS balance_credits,
       COALESCE(cr.held_credits, 0) AS held_credits,
       COALESCE(pa.active_project_count, 0) AS active_project_count,
       COALESCE(pa.archived_project_count, 0) AS archived_project_count,
       COALESCE(pa.total_project_count, 0) AS total_project_count,
       pa.last_activity_at,
       ca.created_at
     FROM all_subjects s
     LEFT JOIN customer_accounts ca ON ca.subject = s.subject
     LEFT JOIN credit_accounts cr ON cr.subject = s.subject
     LEFT JOIN personal_billing pb ON pb.subject = s.subject
     LEFT JOIN project_agg pa ON pa.subject = s.subject
     WHERE (
       $1::text IS NULL
       OR s.subject ILIKE $1 ESCAPE '\\'
       OR COALESCE(ca.username, '') ILIKE $1 ESCAPE '\\'
       OR COALESCE(ca.display_name, '') ILIKE $1 ESCAPE '\\'
       OR COALESCE(pb.billing_name, '') ILIKE $1 ESCAPE '\\'
     )
     ORDER BY pa.last_activity_at DESC NULLS LAST, ca.created_at DESC NULLS LAST, s.subject ASC
     LIMIT $2`,
    [likePattern, limit + 1],
  )

  const hasMore = rows.length > limit
  const sliced = hasMore ? rows.slice(0, limit) : rows
  const items: OperatorUsersListItem[] = sliced.map((r) => {
    const subject = String(r.subject)
    const username = r.username ? String(r.username) : null
    const displayName = r.display_name ? String(r.display_name) : null
    const billingName = r.billing_name ? String(r.billing_name) : null
    const accountName = displayName || billingName || username || null
    return {
      subject,
      username,
      displayName,
      accountName,
      isGuest: subject.startsWith('gst_'),
      balanceCredits: Math.max(0, Number(r.balance_credits ?? 0)),
      heldCredits: Math.max(0, Number(r.held_credits ?? 0)),
      activeProjectCount: Math.max(0, Number(r.active_project_count ?? 0)),
      archivedProjectCount: Math.max(0, Number(r.archived_project_count ?? 0)),
      totalProjectCount: Math.max(0, Number(r.total_project_count ?? 0)),
      lastActivityAt: toIsoOrNull(r.last_activity_at),
      createdAt: toIsoOrNull(r.created_at),
    }
  })

  return {
    schemaVersion: OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    containerId: envCtx.containerId,
    appId: envCtx.appId,
    filters: { q: cleanQ, limit },
    items,
    pagination: { limit, hasMore },
  }
}

export async function listOperatorProjects(
  pool: Pool,
  envCtx: OperatorEnvelopeContext,
  query: OperatorProjectsDiscoveryQuery = {},
): Promise<OperatorProjectsListResponse> {
  const cleanSubject = query.subject?.trim().slice(0, 128) || null
  const cleanStatuses = query.statuses && query.statuses.length > 0 ? query.statuses : null
  const cleanQ = query.q?.trim().slice(0, 128) || null
  const limit = Math.max(1, Math.min(200, Math.floor(query.limit ?? 50)))
  const wantsArchivedStatus = Boolean(cleanStatuses?.includes('archived'))
  const concreteStatuses = cleanStatuses
    ? cleanStatuses.filter((s): s is ProjectStatus => s !== 'archived')
    : []
  const includeArchived = wantsArchivedStatus ? true : query.includeArchived !== false

  const whereClauses: string[] = ['p.purged_at IS NULL']
  const params: unknown[] = []

  if (cleanSubject) {
    params.push(cleanSubject)
    whereClauses.push(`p.subject = $${params.length}`)
  }
  if (wantsArchivedStatus && concreteStatuses.length > 0) {
    params.push(concreteStatuses)
    whereClauses.push(`(p.archived_at IS NOT NULL OR p.status = ANY($${params.length}::text[]))`)
  } else if (wantsArchivedStatus) {
    whereClauses.push(`p.archived_at IS NOT NULL`)
  } else if (concreteStatuses.length > 0) {
    params.push(concreteStatuses)
    whereClauses.push(`p.status = ANY($${params.length}::text[])`)
  }
  if (!includeArchived) {
    whereClauses.push(`p.archived_at IS NULL`)
  }
  if (cleanQ) {
    params.push(`%${escapeSqlLikePattern(cleanQ)}%`)
    whereClauses.push(
      `(p.id ILIKE $${params.length} ESCAPE '\\' OR p.title ILIKE $${params.length} ESCAPE '\\' OR p.subject ILIKE $${params.length} ESCAPE '\\')`,
    )
  }

  params.push(limit + 1)
  const limitParam = `$${params.length}`

  const { rows } = await pool.query<{
    id: string
    subject: string
    display_name: string | null
    username: string | null
    title: string
    kind: string | null
    status: string
    delivery_release_mode: string | null
    quota_status: string | null
    archived_at: Date | string | null
    claimed_by: string | null
    lease_expires_at: Date | string | null
    preferred_executor_id: string | null
    studio_status: unknown
    last_event_seq: string | number | null
    created_at: Date | string
    updated_at: Date | string
  }>(
    `SELECT
       p.id,
       p.subject,
       ca.display_name,
       ca.username,
       p.title,
       p.kind,
       p.status,
       p.delivery_release_mode,
       p.quota_status,
       p.archived_at,
       p.claimed_by,
       p.lease_expires_at,
       p.preferred_executor_id,
       p.studio_status,
       p.last_event_seq,
       p.created_at,
       p.updated_at
     FROM projects p
     LEFT JOIN customer_accounts ca ON ca.subject = p.subject
     WHERE ${whereClauses.join(' AND ')}
     ORDER BY p.updated_at DESC, p.id ASC
     LIMIT ${limitParam}`,
    params,
  )

  const hasMore = rows.length > limit
  const sliced = hasMore ? rows.slice(0, limit) : rows
  const items: OperatorProjectsListItem[] = sliced.map((r) => {
    const archivedAt = toIsoOrNull(r.archived_at)
    const status = String(r.status) as ProjectStatus
    const kind = (r.kind ? String(r.kind) : 'space') as ProjectKind
    const deliveryReleaseMode = (
      r.delivery_release_mode === 'manual_release' ? 'manual_release' : 'auto'
    ) as DeliveryReleaseMode
    const quotaStatus = (r.quota_status ? String(r.quota_status) : 'normal') as ProjectQuotaStatus
    const { studioState, coordinatorStage } = parseStudioSummary(r.studio_status)
    const accountName =
      (r.display_name ? String(r.display_name) : null) ||
      (r.username ? String(r.username) : null) ||
      null
    return {
      projectId: String(r.id),
      subject: String(r.subject),
      accountName,
      title: String(r.title),
      kind,
      status,
      deliveryReleaseMode,
      quotaStatus,
      archived: Boolean(archivedAt),
      archivedAt,
      claimedBy: r.claimed_by ? String(r.claimed_by) : null,
      leaseExpiresAt: toIsoOrNull(r.lease_expires_at),
      preferredExecutorId: r.preferred_executor_id ? String(r.preferred_executor_id) : null,
      studioState,
      coordinatorStage,
      lastEventSeq: Math.max(0, Number(r.last_event_seq ?? 0)),
      createdAt: toIso(r.created_at),
      updatedAt: toIso(r.updated_at),
    }
  })

  return {
    schemaVersion: OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    containerId: envCtx.containerId,
    appId: envCtx.appId,
    filters: {
      subject: cleanSubject,
      statuses: cleanStatuses,
      q: cleanQ,
      includeArchived,
      limit,
    },
    items,
    pagination: { limit, hasMore },
  }
}
