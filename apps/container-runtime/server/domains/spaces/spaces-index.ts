// Route C Runtime-Derived Read-Only `spaces-index.json` Projection for `kind = 'main'`.
// Deterministically derives a compact, tenant-isolated summary index strictly from PostgreSQL
// project metadata (max 30 active spaces, <=3 clean lines per space).
// ZERO raw file bodies, ZERO raw financial numbers, ZERO chat logs, ZERO handoff prose, ZERO LLM calls.
import { createHash } from 'node:crypto'
import type { Pool } from 'pg'
import type {
  SpaceIndexItem,
  SpaceIndexPrimaryDraft,
  SpacesIndexResponse,
} from '@agentrouter-top/container-protocol'
import type { ContainerStore } from '../../store.ts'
import { toIso } from '../shared/mappers.ts'

export const MAX_SPACES_INDEX_ITEMS = 30
export const MAX_SPACES_INDEX_LINES_PER_SPACE = 3

const EXCLUDED_PROJECT_STATUSES = new Set(['cancelled', 'archived', 'deleted', 'purged'])

const STATUS_LABELS: Record<string, string> = {
  draft: '草稿准备中',
  open: '待启动',
  claimed: '已接入处理',
  in_progress: '推进中',
  awaiting_customer: '等待用户确认',
  delivered: '已交付待确认',
  completed: '已完成',
}

export type DefensiveProjectKind = 'main' | 'chat' | 'space'

/**
 * Defensively reads `project.kind` (`'main' | 'chat' | 'space'`), defaulting to `'space'`
 * when the column/field is absent so zero migration coupling is required across branches.
 */
export function resolveProjectKindDefensive(raw: unknown): DefensiveProjectKind {
  if (!raw || typeof raw !== 'object') return 'space'
  const k = (raw as { kind?: unknown }).kind
  if (k === 'main' || k === 'chat' || k === 'space') return k
  return 'space'
}

function sanitizeIndexText(raw: string | null | undefined, maxChars = 80): string {
  const cleaned = String(raw ?? '')
    .replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (!cleaned) return ''
  return cleaned.length > maxChars ? `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…` : cleaned
}

function countRunningBackgroundFromStudioStatus(studioStatusRaw: unknown): number {
  if (!studioStatusRaw || typeof studioStatusRaw !== 'object' || Array.isArray(studioStatusRaw)) {
    return 0
  }
  const st = studioStatusRaw as Record<string, unknown>
  let activeSpecialists = 0
  if (Array.isArray(st.specialists)) {
    for (const s of st.specialists) {
      if (!s || typeof s !== 'object') continue
      const state = String((s as Record<string, unknown>).state ?? '')
      if (state === 'working' || state === 'reviewing' || state === 'revising' || state === 'queued') {
        activeSpecialists += 1
      }
    }
  }
  if (activeSpecialists > 0) return activeSpecialists
  return st.state === 'running' ? 1 : 0
}

function buildDeterministicSpaceLines(input: {
  title: string
  status: string
  stageId: string | null
  primaryDraft: SpaceIndexPrimaryDraft | null
  runningBackgroundCount: number
  unresolvedAnnotationCount: number
}): string[] {
  const safeTitle = sanitizeIndexText(input.title, 80) || '未命名专题空间'
  const statusLabel = STATUS_LABELS[input.status] ?? sanitizeIndexText(input.status, 32) ?? '推进中'
  const cleanStage = input.stageId ? sanitizeIndexText(input.stageId, 40) : ''

  // Line 1: Title
  const line1 = sanitizeIndexText(`**${safeTitle}**`, 120)

  // Line 2: Current stage/status + active primary draft
  const line2Parts: string[] = [`当前：${statusLabel}`]
  if (cleanStage && cleanStage !== input.status) {
    line2Parts.push(`阶段：${cleanStage}`)
  }
  if (input.primaryDraft) {
    const draftTitle = sanitizeIndexText(input.primaryDraft.title, 60)
    const verSuffix = input.primaryDraft.version
      ? `（${sanitizeIndexText(input.primaryDraft.version, 24)}）`
      : ''
    if (draftTitle) {
      line2Parts.push(`主稿：《${draftTitle}》${verSuffix}`)
    }
  }
  const line2 = sanitizeIndexText(line2Parts.join(' · '), 180)

  // Line 3: Deterministic running background count / pending work (only when applicable -> <= 3 lines)
  const line3Parts: string[] = []
  if (input.runningBackgroundCount > 0) {
    line3Parts.push(`${input.runningBackgroundCount} 项后台任务运行中`)
  }
  if (input.unresolvedAnnotationCount > 0) {
    line3Parts.push(`${input.unresolvedAnnotationCount} 条批注待处理`)
  }
  if (line3Parts.length > 0) {
    const prefix = input.runningBackgroundCount > 0 ? '状态：' : '待办：'
    const line3 = sanitizeIndexText(`${prefix}${line3Parts.join(' · ')}`, 180)
    return [line1, line2, line3].slice(0, MAX_SPACES_INDEX_LINES_PER_SPACE)
  }

  if (input.status === 'awaiting_customer' || input.status === 'delivered') {
    return [line1, line2, '待办：等待用户确认下一步']
  }

  return [line1, line2]
}

async function detectOptionalProjectColumns(pool: Pool): Promise<{
  hasKind: boolean
  hasDeletedAt: boolean
}> {
  const { rows } = await pool.query(
    `SELECT column_name
     FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'projects'
       AND column_name IN ('kind', 'deleted_at')`,
  )
  const cols = new Set(rows.map((r) => String(r.column_name)))
  return {
    hasKind: cols.has('kind'),
    hasDeletedAt: cols.has('deleted_at'),
  }
}

async function loadPrimaryDraftsByProject(
  pool: Pool,
  projectIds: string[],
): Promise<Map<string, SpaceIndexPrimaryDraft>> {
  const map = new Map<string, SpaceIndexPrimaryDraft>()
  if (projectIds.length === 0) return map

  // 1. Prefer active registered artifacts (`project_artifacts`), strictly metadata only (zero file bodies)
  try {
    const artRes = await pool.query(
      `SELECT DISTINCT ON (pa.project_id)
              pa.project_id,
              pa.title AS artifact_title,
              sf.filename AS file_filename,
              sf.version AS file_version
       FROM project_artifacts pa
       LEFT JOIN sandbox_files sf
         ON sf.id = pa.file_id AND sf.purged_at IS NULL AND sf.deleted_at IS NULL
       WHERE pa.project_id = ANY($1::text[])
         AND pa.status = 'active'
       ORDER BY pa.project_id, pa.display_order ASC, pa.updated_at DESC, pa.created_at DESC`,
      [projectIds],
    )
    for (const row of artRes.rows) {
      const pid = String(row.project_id)
      const title = sanitizeIndexText(
        String(row.artifact_title || row.file_filename || ''),
        80,
      )
      if (!title) continue
      const version = row.file_version ? sanitizeIndexText(String(row.file_version), 32) : null
      map.set(pid, { title, version: version || null })
    }
  } catch (err) {
    // Gracefully handle isolated test pools where project_artifacts might not exist
    if ((err as { code?: string })?.code !== '42P01') throw err
  }

  // 2. Fallback to latest active deliverable filename for spaces without registered artifacts
  const missingIds = projectIds.filter((id) => !map.has(id))
  if (missingIds.length > 0) {
    const delivRes = await pool.query(
      `SELECT DISTINCT ON (project_id)
              project_id, filename, version
       FROM sandbox_files
       WHERE project_id = ANY($1::text[])
         AND area = 'deliverables'
         AND purged_at IS NULL
         AND deleted_at IS NULL
         AND LOWER(path) <> 'deliverables/readme.md'
         AND LOWER(filename) <> 'readme.md'
       ORDER BY project_id, COALESCE(updated_at, created_at) DESC, created_at DESC`,
      [missingIds],
    )
    for (const row of delivRes.rows) {
      const pid = String(row.project_id)
      const title = sanitizeIndexText(String(row.filename ?? ''), 80)
      if (!title) continue
      const version = row.version ? sanitizeIndexText(String(row.version), 32) : null
      map.set(pid, { title, version: version || null })
    }
  }

  return map
}

async function loadRunningWorkerCountsByProject(
  pool: Pool,
  projectIds: string[],
): Promise<Map<string, number>> {
  const map = new Map<string, number>()
  if (projectIds.length === 0) return map
  try {
    const { rows } = await pool.query(
      `SELECT project_id, COUNT(*)::int AS cnt
       FROM worker_dispatch_leases
       WHERE project_id = ANY($1::text[])
         AND status = 'active'
         AND expires_at > NOW()
       GROUP BY project_id`,
      [projectIds],
    )
    for (const row of rows) {
      map.set(String(row.project_id), Math.max(0, Number(row.cnt ?? 0)))
    }
  } catch (err) {
    if ((err as { code?: string })?.code !== '42P01') throw err
  }
  return map
}

async function loadUnresolvedAnnotationCountsByProject(
  pool: Pool,
  projectIds: string[],
): Promise<Map<string, number>> {
  const map = new Map<string, number>()
  if (projectIds.length === 0) return map
  try {
    const { rows } = await pool.query(
      `SELECT project_id, COUNT(*)::int AS cnt
       FROM project_annotations
       WHERE project_id = ANY($1::text[])
         AND status IN ('open', 'triaged', 'in_progress')
       GROUP BY project_id`,
      [projectIds],
    )
    for (const row of rows) {
      map.set(String(row.project_id), Math.max(0, Number(row.cnt ?? 0)))
    }
  } catch (err) {
    if ((err as { code?: string })?.code !== '42P01') throw err
  }
  return map
}

/**
 * Deterministically builds the read-only `spaces-index.json` projection for an owning `subject`.
 * Strictly tenant-isolated, excludes archived/deleted/purged/cancelled projects and `kind='chat'`/`kind='main'`.
 */
export async function buildSpacesIndexForSubject(
  pool: Pool,
  ownerSubject: string,
  options?: {
    forProjectId?: string | null
    excludeProjectId?: string | null
    limit?: number
  },
): Promise<SpacesIndexResponse> {
  const subject = ownerSubject.trim()
  const maxItems = Math.min(
    MAX_SPACES_INDEX_ITEMS,
    Math.max(1, Math.floor(options?.limit ?? MAX_SPACES_INDEX_ITEMS)),
  )

  const { hasKind, hasDeletedAt } = await detectOptionalProjectColumns(pool)
  const params: unknown[] = [subject]
  const whereClauses: string[] = [
    `subject = $1`,
    `purged_at IS NULL`,
    `archived_at IS NULL`,
    `status NOT IN ('cancelled', 'archived', 'deleted', 'purged')`,
  ]
  if (hasDeletedAt) {
    whereClauses.push(`deleted_at IS NULL`)
  }
  if (hasKind) {
    whereClauses.push(`COALESCE(kind, 'space') = 'space'`)
  }
  if (options?.excludeProjectId) {
    params.push(options.excludeProjectId)
    whereClauses.push(`id <> $${params.length}`)
  }

  const selectCols = hasKind
    ? `id, title, status, current_stage_id, studio_status, last_event_seq, updated_at, created_at, kind`
    : `id, title, status, current_stage_id, studio_status, last_event_seq, updated_at, created_at`

  const whereSql = whereClauses.join(' AND ')
  const countRes = await pool.query(`SELECT COUNT(*)::int AS cnt FROM projects WHERE ${whereSql}`, params)
  const totalActiveSpaces = Math.max(0, Number(countRes.rows[0]?.cnt ?? 0))

  const rowsRes = await pool.query(
    `SELECT ${selectCols}
     FROM projects
     WHERE ${whereSql}
     ORDER BY updated_at DESC, created_at DESC, id ASC
     LIMIT $${params.length + 1}`,
    [...params, maxItems],
  )

  const eligibleRows = rowsRes.rows.filter((row) => {
    const status = String(row.status ?? '').toLowerCase()
    if (EXCLUDED_PROJECT_STATUSES.has(status)) return false
    return resolveProjectKindDefensive(row) === 'space'
  })

  const projectIds = eligibleRows.map((r) => String(r.id))
  // Sequential queries for single-worker PGlite & pg Pool cleanliness
  const primaryDrafts = await loadPrimaryDraftsByProject(pool, projectIds)
  const leaseRunningCounts = await loadRunningWorkerCountsByProject(pool, projectIds)
  const unresolvedAnnCounts = await loadUnresolvedAnnotationCountsByProject(pool, projectIds)

  const spaces: SpaceIndexItem[] = eligibleRows.map((row) => {
    const projectId = String(row.id)
    const title = sanitizeIndexText(String(row.title ?? ''), 80) || '未命名专题空间'
    const status = String(row.status ?? 'open')
    const stageId = row.current_stage_id ? sanitizeIndexText(String(row.current_stage_id), 64) : null
    const updatedAt = toIso(row.updated_at ?? row.created_at)
    const lastEventSeq = Math.max(0, Number(row.last_event_seq ?? 0))
    const primaryDraft = primaryDrafts.get(projectId) ?? null
    const leaseCount = leaseRunningCounts.get(projectId) ?? 0
    const studioCount = countRunningBackgroundFromStudioStatus(row.studio_status)
    const runningBackgroundCount = Math.max(leaseCount, studioCount)
    const unresolvedAnnotationCount = unresolvedAnnCounts.get(projectId) ?? 0

    const lines = buildDeterministicSpaceLines({
      title,
      status,
      stageId,
      primaryDraft,
      runningBackgroundCount,
      unresolvedAnnotationCount,
    })

    return {
      projectId,
      title,
      status,
      stageId: stageId || null,
      versionTag: `seq:${lastEventSeq}:${updatedAt}`,
      primaryDraft,
      runningBackgroundCount,
      unresolvedAnnotationCount,
      updatedAt,
      lines,
    }
  })

  const versionHash = createHash('sha256')
    .update(
      JSON.stringify({
        ownerSubject: subject,
        totalActiveSpaces,
        spaces: spaces.map((s) => ({
          projectId: s.projectId,
          versionTag: s.versionTag,
          lines: s.lines,
        })),
      }),
      'utf8',
    )
    .digest('hex')
    .slice(0, 16)

  return {
    schemaVersion: 1,
    readOnly: true,
    source: 'runtime_derived',
    ownerSubject: subject,
    forProjectId: options?.forProjectId ?? null,
    version: versionHash,
    generatedAt: new Date().toISOString(),
    totalActiveSpaces,
    truncated: totalActiveSpaces > spaces.length,
    spaces,
  }
}

/**
 * Derives the read-only `spaces-index.json` projection scoped strictly to the owning `subject`
 * of `projectId`. Excludes `projectId` itself when `projectId` is a `main` desk (and always excludes
 * `kind='main'` / `kind='chat'` / archived / deleted / purged projects).
 */
export async function buildSpacesIndexForProject(
  store: Pick<ContainerStore, 'pool' | 'getProjectOrThrow'>,
  projectId: string,
  options?: { limit?: number },
): Promise<SpacesIndexResponse> {
  const project = await store.getProjectOrThrow(projectId)
  const kind = resolveProjectKindDefensive(project)
  return buildSpacesIndexForSubject(store.pool, project.subject, {
    forProjectId: project.id,
    excludeProjectId: kind === 'main' ? project.id : null,
    limit: options?.limit,
  })
}
