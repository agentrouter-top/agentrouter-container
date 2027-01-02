// Single-SQL lightweight project lookup & access check for high-frequency read-only routes
// (`personalization`, `files`, `events`, SSE) that do not return full billing/quota enrichment.

import {
  StudioStatusSummarySchema,
  type ProjectKind,
  type ProjectStatus,
} from '@agentrouter-top/container-protocol'
import { resolveProjectEffectiveReleaseMode } from '../../../config.ts'
import { HttpError } from '../../../errors.ts'
import { toIsoOrNull } from '../../shared/mappers.ts'
import type {
  ProjectAccessContext,
  ProjectAccessRow,
  StoreDomainContext,
} from '../../shared/types.ts'

export async function getProjectAccessRowOrThrow(
  ctx: StoreDomainContext,
  projectId: string,
  expectedSubject?: string | ProjectAccessContext,
): Promise<ProjectAccessRow> {
  let row: Record<string, unknown> | undefined
  try {
    const { rows } = await ctx.pool.query(
      `SELECT
         p.id,
         p.container_id,
         p.subject,
         p.billing_account_id,
         p.title,
         p.kind,
         p.status,
         p.delivery_release_mode,
         p.studio_status,
         p.intake_data,
         p.last_event_seq,
         p.purged_at,
         ov.auto_release AS override_auto_release
       FROM projects p
       LEFT JOIN tenant_operator_overrides ov ON ov.subject = p.subject
       WHERE p.id = $1`,
      [projectId],
    )
    row = rows[0]
  } catch (err) {
    // Fallback for minimal test pools where tenant_operator_overrides has not been bootstrapped
    const pgCode = (err as { code?: string } | null)?.code
    if (pgCode !== '42P01') throw err
    const { rows } = await ctx.pool.query(
      `SELECT
         id, container_id, subject, billing_account_id, title, kind, status,
         delivery_release_mode, studio_status, intake_data, last_event_seq, purged_at
       FROM projects
       WHERE id = $1`,
      [projectId],
    )
    row = rows[0]
  }
  if (!row) {
    throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
  }
  const subject = String(row.subject)
  ctx.requireProjectAccess({ subject }, expectedSubject)

  const overrideAutoRelease =
    row.override_auto_release !== null && row.override_auto_release !== undefined
      ? Boolean(row.override_auto_release)
      : null
  let effectiveAutoReleaseSubjects: ReadonlySet<string> = ctx.autoReleaseSubjects
  if (overrideAutoRelease !== null) {
    const next = new Set<string>(ctx.autoReleaseSubjects)
    if (overrideAutoRelease) next.add(subject)
    else next.delete(subject)
    effectiveAutoReleaseSubjects = next
  }

  const rawKind = row.kind
  const kind: ProjectKind =
    rawKind === 'main' || rawKind === 'chat' || rawKind === 'space' ? rawKind : 'space'

  return {
    id: String(row.id),
    containerId: String(row.container_id),
    subject,
    billingAccountId: row.billing_account_id ? String(row.billing_account_id) : null,
    title: String(row.title),
    kind,
    status: row.status as ProjectStatus,
    deliveryReleaseMode: resolveProjectEffectiveReleaseMode(
      row.delivery_release_mode as string | null | undefined,
      subject,
      effectiveAutoReleaseSubjects,
    ),
    studioStatus: row.studio_status ? StudioStatusSummarySchema.parse(row.studio_status) : null,
    intakeData: (row.intake_data ?? {}) as Record<string, unknown>,
    lastEventSeq: Number(row.last_event_seq ?? 0),
    purgedAt: toIsoOrNull(row.purged_at),
  }
}
