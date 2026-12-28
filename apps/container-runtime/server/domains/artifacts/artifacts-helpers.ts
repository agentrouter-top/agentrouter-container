// Shared query builders, row mappers, revision byte resolution, and ZIP pack assembly
// for `project_artifacts` (`ArtifactsDomain`).
import type { Pool, PoolClient } from 'pg'
import {
  classifyArtifactPreviewKind,
  type ArtifactCounts,
  type ArtifactCreator,
  type ArtifactFileState,
  type ArtifactKind,
  type ArtifactPinMode,
  type ArtifactStatus,
  type ArtifactSubstrateConfig,
  type ProjectArtifactView,
  type SandboxArea,
} from '@agentrouter-top/container-protocol'
import { HttpError } from '../../errors.ts'
import { toIso } from '../shared/mappers.ts'
import {
  shouldHideWorkingArea,
  type ProjectAccessContext,
  type StoreDomainContext,
} from '../shared/types.ts'
import { resolveEffectiveBucket } from '../spaces/tree-taxonomy.ts'
import {
  buildPackDownloadFilename,
  resolveEffectivePackMaxBytes,
  type ZipPackPolicyLimits,
  type ZipPackSourceEntry,
} from './zip-pack.ts'

export interface ResolvedArtifactRevision {
  fileId: string
  area: SandboxArea
  filename: string
  mimeType: string
  bytes: Uint8Array
  byteLength: number
  sha256: string
  versionNum: number
  versionLabel: string
  updatedAt: string
}

export interface PublishedDeliverableArtifactInput {
  fileId: string
  role?: string
  description?: string
  artifactKind?: ArtifactKind
  artifactTitle?: string
  artifactSummary?: string
  includeInPack?: boolean
}

export const ARTIFACT_VIEW_SELECT_SQL = `
  SELECT
    pa.*,
    sf.filename AS file_filename,
    sf.path AS file_path,
    sf.area AS file_area,
    sf.lifecycle_bucket AS file_lifecycle_bucket,
    sf.mime_type AS file_mime_type,
    sf.bytes AS file_bytes,
    sf.sha256 AS file_sha256,
    sf.version AS file_version,
    sf.version_num AS file_version_num,
    sf.deleted_at AS file_deleted_at,
    sf.purged_at AS file_purged_at,
    sfv.version_label AS pinned_version_label,
    sfv.bytes AS pinned_bytes,
    sfv.sha256 AS pinned_sha256,
    (SELECT COUNT(*)::int FROM sandbox_file_versions v WHERE v.file_id = pa.file_id) AS archived_version_count,
    (
      SELECT COUNT(*)::int
      FROM artifact_share_links s
      WHERE s.artifact_id = pa.id
        AND s.scope = 'single_artifact'
        AND s.revoked_at IS NULL
        AND (s.expires_at IS NULL OR s.expires_at > NOW())
    ) AS active_share_count
  FROM project_artifacts pa
  INNER JOIN sandbox_files sf
    ON sf.id = pa.file_id AND sf.project_id = pa.project_id
  LEFT JOIN sandbox_file_versions sfv
    ON sfv.file_id = pa.file_id
   AND sfv.project_id = pa.project_id
   AND pa.pin_mode = 'pinned_version'
   AND sfv.version_num = pa.pinned_version_num
`

export function normalizeMetadata(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  return {}
}

export function compareArtifactViews(a: ProjectArtifactView, b: ProjectArtifactView): number {
  return (
    a.displayOrder - b.displayOrder ||
    Date.parse(b.updatedAt) - Date.parse(a.updatedAt) ||
    Date.parse(a.createdAt) - Date.parse(b.createdAt)
  )
}

export function shouldUpdateExistingPublishedArtifact(input: {
  existing: Record<string, unknown>
  fileRow: Record<string, unknown>
  nextKind: string
  nextTitle: string
  nextSummary: string
  nextIncludeInPack: boolean
  nextTitleCustom: boolean
}): boolean {
  const { existing, fileRow } = input
  const prevMeta = normalizeMetadata(existing.metadata_json)
  const metaChanged =
    input.nextKind !== String(existing.kind) ||
    input.nextTitle !== String(existing.title) ||
    input.nextSummary !== String(existing.summary ?? '') ||
    input.nextIncludeInPack !== Boolean(existing.include_in_pack) ||
    input.nextTitleCustom !== Boolean(prevMeta.titleCustom)
  if (metaChanged) return true
  const toMs = (v: unknown): number =>
    v instanceof Date ? v.getTime() : new Date(String(v ?? '')).getTime()
  const fileTs = toMs(fileRow.updated_at ?? fileRow.created_at)
  const artTs = toMs(existing.updated_at ?? existing.created_at)
  return Number.isFinite(fileTs) && Number.isFinite(artTs) && fileTs > artTs
}

export function buildArtifactViewFromJoinedRow(
  row: Record<string, unknown>,
  hideWorking: boolean,
): ProjectArtifactView {
  const area = String(row.file_area) as SandboxArea
  const isPurged = row.file_purged_at !== null && row.file_purged_at !== undefined
  const isTrashed = !isPurged && row.file_deleted_at !== null && row.file_deleted_at !== undefined
  const isHidden = !isPurged && !isTrashed && hideWorking && area === 'working'
  const fileState: ArtifactFileState = isPurged
    ? 'purged'
    : isTrashed
      ? 'trashed'
      : isHidden
        ? 'hidden'
        : 'available'

  const filename = String(row.file_filename)
  const filePath = String(row.file_path)
  const mimeType = String(row.file_mime_type)
  const currentVersionNum = Math.max(1, Number(row.file_version_num ?? 1))
  const pinMode = String(row.pin_mode) as ArtifactPinMode
  const pinnedVersionNum =
    row.pinned_version_num !== null && row.pinned_version_num !== undefined
      ? Number(row.pinned_version_num)
      : null
  const effectiveVersionNum =
    pinMode === 'pinned_version' && pinnedVersionNum ? pinnedVersionNum : currentVersionNum

  const pinnedVerLabel = row.pinned_version_label ? String(row.pinned_version_label) : null
  const currentVerLabel = row.file_version ? String(row.file_version) : `v${currentVersionNum}`
  const versionLabel =
    pinMode === 'pinned_version' && pinnedVersionNum
      ? pinnedVersionNum === currentVersionNum
        ? currentVerLabel
        : (pinnedVerLabel ?? `v${pinnedVersionNum}`)
      : currentVerLabel

  const usePinnedHist =
    pinMode === 'pinned_version' && pinnedVersionNum !== null && pinnedVersionNum !== currentVersionNum

  const effBytes =
    usePinnedHist && row.pinned_bytes !== null && row.pinned_bytes !== undefined
      ? Number(row.pinned_bytes)
      : Number(row.file_bytes ?? 0)

  const effSha =
    usePinnedHist && row.pinned_sha256 ? String(row.pinned_sha256) : String(row.file_sha256)

  const effBucket = resolveEffectiveBucket({
    area,
    path: filePath,
    filename,
    mimeType,
    lifecycleBucket: row.file_lifecycle_bucket ? String(row.file_lifecycle_bucket) : null,
  })

  const archivedCount = Math.max(0, Number(row.archived_version_count ?? 0))
  const activeShareCount = Math.max(0, Number(row.active_share_count ?? 0))

  return {
    id: String(row.id),
    projectId: String(row.project_id),
    subject: String(row.subject),
    fileId: String(row.file_id),
    kind: String(row.kind),
    title: String(row.title),
    summary: String(row.summary ?? ''),
    status: String(row.status) as ArtifactStatus,
    pinMode,
    pinnedVersionNum,
    includeInPack: Boolean(row.include_in_pack),
    displayOrder: Number(row.display_order ?? 0),
    createdBy: String(row.created_by) as ArtifactCreator,
    metadata: normalizeMetadata(row.metadata_json),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    fileState,
    filename,
    path: filePath,
    area,
    lifecycleBucket: effBucket,
    mimeType,
    bytes: effBytes,
    sha256: effSha,
    previewKind: classifyArtifactPreviewKind(filename, mimeType),
    currentVersionNum,
    effectiveVersionNum,
    versionLabel,
    versionCount: 1 + archivedCount,
    activeShareCount,
    hasActiveShare: activeShareCount > 0,
  }
}

export async function computeArtifactCountsQuery(
  queryable: Pool | PoolClient,
  config: ArtifactSubstrateConfig,
  projectId: string,
  hideWorking: boolean,
): Promise<ArtifactCounts> {
  const byKind: Record<string, number> = {}
  for (const cat of config.categories) {
    byKind[cat.id] = 0
  }

  const { rows } = await queryable.query(
    `SELECT pa.kind,
            EXISTS (
              SELECT 1 FROM artifact_share_links s
              WHERE s.artifact_id = pa.id
                AND s.scope = 'single_artifact'
                AND s.revoked_at IS NULL
                AND (s.expires_at IS NULL OR s.expires_at > NOW())
            ) AS has_share
     FROM project_artifacts pa
     INNER JOIN sandbox_files sf ON sf.id = pa.file_id AND sf.project_id = pa.project_id
     WHERE pa.project_id = $1
       AND pa.status = 'active'
       AND sf.deleted_at IS NULL
       AND sf.purged_at IS NULL
       ${hideWorking ? `AND sf.area <> 'working'` : ''}`,
    [projectId],
  )

  let all = 0
  let shared = 0
  for (const r of rows) {
    const k = String(r.kind)
    all += 1
    byKind[k] = (byKind[k] ?? 0) + 1
    if (r.has_share) shared += 1
  }
  return { all, byKind, shared }
}

export async function resolveArtifactRevisionBytesQuery(
  ctx: StoreDomainContext,
  input: {
    projectId: string
    fileId: string
    requestedVersionNum: number | null
    expectedSha256?: string | null
    forPublicShare?: boolean
    hideWorking?: boolean
    manualReleaseActive?: boolean
  },
): Promise<ResolvedArtifactRevision> {
  const fileRes = await ctx.pool.query(
    `SELECT * FROM sandbox_files WHERE id = $1 AND project_id = $2`,
    [input.fileId, input.projectId],
  )
  const row = fileRes.rows[0]
  const notFoundCode = input.forPublicShare ? 'share_content_unavailable' : 'file_not_found'
  const notFoundMsg = input.forPublicShare
    ? '分享内容已下线或暂不可访问'
    : `Sandbox file not found: ${input.fileId}`

  if (!row || row.purged_at || row.deleted_at) {
    throw new HttpError(404, notFoundCode, notFoundMsg)
  }

  const area = String(row.area) as SandboxArea
  if (input.forPublicShare) {
    if (area === 'inputs' || (input.manualReleaseActive && area === 'working')) {
      throw new HttpError(404, 'share_content_unavailable', '分享内容暂不可访问')
    }
  } else if (input.hideWorking && area === 'working') {
    throw new HttpError(404, 'file_not_found', `Sandbox file not found: ${input.fileId}`)
  }

  const currentVersionNum = Math.max(1, Number(row.version_num ?? 1))
  const wantNum = input.requestedVersionNum

  if (wantNum === null || wantNum === currentVersionNum) {
    const sha256 = String(row.sha256)
    if (input.expectedSha256 && sha256.toLowerCase() !== input.expectedSha256.toLowerCase()) {
      throw new HttpError(409, 'revision_sha_mismatch', '锁定版本内容校验不一致')
    }
    const bytes = await ctx.storage.readStoredFile(String(row.storage_rel_path), sha256)
    return {
      fileId: String(row.id),
      area,
      filename: String(row.filename),
      mimeType: String(row.mime_type),
      bytes,
      byteLength: bytes.byteLength,
      sha256,
      versionNum: currentVersionNum,
      versionLabel: row.version ? String(row.version) : `v${currentVersionNum}`,
      updatedAt: toIso(row.updated_at ?? row.created_at),
    }
  }

  const verRes = await ctx.pool.query(
    `SELECT * FROM sandbox_file_versions
     WHERE project_id = $1 AND file_id = $2 AND version_num = $3
     LIMIT 1`,
    [input.projectId, input.fileId, wantNum],
  )
  const verRow = verRes.rows[0]
  if (!verRow) {
    throw new HttpError(404, notFoundCode, notFoundMsg)
  }

  const sha256 = String(verRow.sha256)
  if (input.expectedSha256 && sha256.toLowerCase() !== input.expectedSha256.toLowerCase()) {
    throw new HttpError(409, 'revision_sha_mismatch', '锁定版本内容校验不一致')
  }
  const bytes = await ctx.storage.readStoredFile(String(verRow.storage_rel_path), sha256)
  return {
    fileId: String(row.id),
    area,
    filename: String(verRow.filename),
    mimeType: String(verRow.mime_type),
    bytes,
    byteLength: bytes.byteLength,
    sha256,
    versionNum: Number(verRow.version_num),
    versionLabel: String(verRow.version_label ?? `v${Number(verRow.version_num)}`),
    updatedAt: toIso(verRow.created_at),
  }
}

export async function resolvePackEntriesForCustomerQuery(
  ctx: StoreDomainContext,
  config: ArtifactSubstrateConfig,
  projectId: string,
  rawKind: string | null | undefined,
  expectedAccess: string | ProjectAccessContext,
): Promise<{
  downloadFilename: string
  entries: ZipPackSourceEntry[]
  limits: ZipPackPolicyLimits
}> {
  const project = await ctx.getProjectOrThrow(projectId, expectedAccess)
  const hideWorking = shouldHideWorkingArea(project, expectedAccess)
  const kind = (rawKind?.trim() || config.packPolicy.defaultKind || 'official').toLowerCase()

  const params: unknown[] = [project.id]
  const clauses: string[] = [
    `pa.project_id = $1`,
    `pa.status = 'active'`,
    `sf.deleted_at IS NULL`,
    `sf.purged_at IS NULL`,
    `sf.area <> 'inputs'`,
  ]
  if (hideWorking) clauses.push(`sf.area <> 'working'`)
  if (kind === 'official') {
    clauses.push(`pa.include_in_pack = TRUE`)
  } else if (kind !== 'all') {
    params.push(kind)
    clauses.push(`pa.kind = $${params.length}`)
  }

  const { rows } = await ctx.pool.query(
    `SELECT pa.id, pa.file_id, pa.kind, pa.pin_mode, pa.pinned_version_num,
            sf.filename, sf.bytes, sf.version_num, sf.updated_at, sf.created_at,
            sfv.filename AS pinned_filename, sfv.bytes AS pinned_bytes, sfv.created_at AS pinned_created_at
     FROM project_artifacts pa
     INNER JOIN sandbox_files sf ON sf.id = pa.file_id AND sf.project_id = pa.project_id
     LEFT JOIN sandbox_file_versions sfv
       ON sfv.file_id = pa.file_id
      AND sfv.project_id = pa.project_id
      AND pa.pin_mode = 'pinned_version'
      AND sfv.version_num = pa.pinned_version_num
     WHERE ${clauses.join(' AND ')}
     ORDER BY pa.display_order ASC, pa.created_at ASC`,
    params,
  )

  const catLabelById = new Map(config.categories.map((c) => [c.id, c.label]))
  const useSubfolders = kind === 'all' && config.packPolicy.includeCategorySubfoldersWhenAll

  const entries: ZipPackSourceEntry[] = rows.map((r) => {
    const fileId = String(r.file_id)
    const isPinned =
      String(r.pin_mode) === 'pinned_version' &&
      r.pinned_version_num !== null &&
      r.pinned_version_num !== undefined
    const pinnedVersionNum = isPinned ? Number(r.pinned_version_num) : null
    const curVerNum = Number(r.version_num ?? 1)
    const useHistMeta = isPinned && pinnedVersionNum !== null && pinnedVersionNum !== curVerNum

    const entryFilename =
      useHistMeta && r.pinned_filename ? String(r.pinned_filename) : String(r.filename)
    const declaredBytes =
      useHistMeta && r.pinned_bytes !== null && r.pinned_bytes !== undefined
        ? Number(r.pinned_bytes)
        : Number(r.bytes ?? 0)
    const modifiedAt =
      useHistMeta && r.pinned_created_at
        ? toIso(r.pinned_created_at)
        : toIso(r.updated_at ?? r.created_at)
    const artKind = String(r.kind)

    return {
      filename: entryFilename,
      folder: useSubfolders ? (catLabelById.get(artKind) ?? artKind) : undefined,
      declaredBytes,
      modifiedAt,
      readBytes: async () => {
        const rev = await resolveArtifactRevisionBytesQuery(ctx, {
          projectId: project.id,
          fileId,
          requestedVersionNum: pinnedVersionNum,
          forPublicShare: false,
          hideWorking,
        })
        return rev.bytes
      },
    }
  })

  const kindLabel =
    kind === 'all' ? '全部制品' : (catLabelById.get(kind) ?? (kind === 'official' ? '正式正件' : kind))
  const downloadFilename = buildPackDownloadFilename(
    config.packPolicy.filenameTemplate,
    project.title,
    kindLabel,
  )
  const limits: ZipPackPolicyLimits = {
    maxFiles: config.packPolicy.maxFiles,
    maxTotalBytes: resolveEffectivePackMaxBytes(config.packPolicy.maxTotalBytes),
  }

  return { downloadFilename, entries, limits }
}

// ---- Lifecycle Sync Queries (PR #96 Versioning & PR #91 Rename/Move/Rollback/Trash/Restore/Purge) ------

export async function touchArtifactsForFileVersionQuery(
  client: PoolClient,
  projectId: string,
  fileId: string,
): Promise<boolean> {
  const res = await client.query(
    `UPDATE project_artifacts
     SET updated_at = GREATEST(clock_timestamp(), COALESCE(updated_at, created_at) + INTERVAL '1 millisecond')
     WHERE project_id = $1 AND file_id = $2 AND status = 'active'
     RETURNING id`,
    [projectId, fileId],
  )
  return res.rows.length > 0
}

export async function syncArtifactsOnFilesRenamedOrMovedQuery(
  client: PoolClient,
  projectId: string,
  changes: ReadonlyArray<{ fileId: string; newFilename?: string }>,
): Promise<string[]> {
  const touchedFileIds: string[] = []
  for (const ch of changes) {
    if (!ch.fileId) continue
    const res = ch.newFilename
      ? await client.query(
          `UPDATE project_artifacts
           SET title = CASE
                 WHEN COALESCE(metadata_json->>'titleCustom', 'false') <> 'true' THEN $3
                 ELSE title
               END,
               updated_at = NOW()
           WHERE project_id = $1 AND file_id = $2 AND status = 'active'
           RETURNING file_id`,
          [projectId, ch.fileId, ch.newFilename],
        )
      : await client.query(
          `UPDATE project_artifacts SET updated_at = NOW()
           WHERE project_id = $1 AND file_id = $2 AND status = 'active'
           RETURNING file_id`,
          [projectId, ch.fileId],
        )
    if (res.rows.length > 0) touchedFileIds.push(ch.fileId)
  }
  return touchedFileIds
}

export async function notifyArtifactsForFilesQuery(
  ctx: StoreDomainContext,
  config: ArtifactSubstrateConfig,
  projectId: string,
  fileIds: ReadonlyArray<string>,
  reason: 'version_bumped' | 'updated' | 'restored',
): Promise<void> {
  const uniqueIds = Array.from(new Set(fileIds.filter(Boolean)))
  if (uniqueIds.length === 0) return

  if (reason === 'restored') {
    await ctx.pool.query(
      `UPDATE project_artifacts SET updated_at = NOW()
       WHERE project_id = $1 AND file_id = ANY($2::text[]) AND status = 'active'`,
      [projectId, uniqueIds],
    )
  }

  const { rows } = await ctx.pool.query(
    `${ARTIFACT_VIEW_SELECT_SQL}
     WHERE pa.project_id = $1 AND pa.file_id = ANY($2::text[]) AND pa.status = 'active'`,
    [projectId, uniqueIds],
  )
  if (rows.length === 0) return
  const counts = await computeArtifactCountsQuery(ctx.pool, config, projectId, false)
  for (const row of rows) {
    ctx.eventsBus.emit(`artifact_upserted:${projectId}`, {
      projectId,
      reason,
      artifact: buildArtifactViewFromJoinedRow(row, false),
      counts,
    })
  }
}

export async function notifyArtifactsArchivedForFilesQuery(
  ctx: StoreDomainContext,
  config: ArtifactSubstrateConfig,
  projectId: string,
  fileIds: ReadonlyArray<string>,
  reason: 'trashed' | 'purged',
): Promise<void> {
  const uniqueIds = Array.from(new Set(fileIds.filter(Boolean)))
  if (uniqueIds.length === 0) return

  const { rows } = await ctx.pool.query(
    `SELECT pa.id, pa.file_id, sf.area AS file_area
     FROM project_artifacts pa
     INNER JOIN sandbox_files sf ON sf.id = pa.file_id AND sf.project_id = pa.project_id
     WHERE pa.project_id = $1
       AND pa.file_id = ANY($2::text[])
       AND ($3 = 'purged' OR pa.status = 'active')`,
    [projectId, uniqueIds, reason],
  )
  if (rows.length === 0) return
  const counts = await computeArtifactCountsQuery(ctx.pool, config, projectId, false)
  for (const row of rows) {
    ctx.eventsBus.emit(`artifact_archived:${projectId}`, {
      projectId,
      reason,
      artifactId: String(row.id),
      fileId: String(row.file_id),
      area: String(row.file_area) as SandboxArea,
      counts,
    })
  }
}

export async function resolveAuthenticatedHtmlPreviewQuery(
  ctx: StoreDomainContext,
  config: ArtifactSubstrateConfig,
  projectId: string,
  artifactId: string,
  expectedAccess: string | ProjectAccessContext,
  options: { versionNum?: number | null } = {},
): Promise<{
  revision: ResolvedArtifactRevision
  config: ArtifactSubstrateConfig
}> {
  const project = await ctx.getProjectOrThrow(projectId, expectedAccess)
  const hideWorking = shouldHideWorkingArea(project, expectedAccess)
  if (!config.htmlSandboxPolicy.enabled) {
    throw new HttpError(403, 'html_sandbox_disabled', '当前应用未启用 HTML 交互稿预览')
  }

  const { rows } = await ctx.pool.query(
    `${ARTIFACT_VIEW_SELECT_SQL}
     WHERE pa.project_id = $1 AND pa.id = $2
     LIMIT 1`,
    [project.id, artifactId],
  )
  const artifact = rows[0] ? buildArtifactViewFromJoinedRow(rows[0], hideWorking) : null
  if (!artifact || artifact.fileState !== 'available') {
    throw new HttpError(404, 'artifact_not_found', `Artifact not found: ${artifactId}`)
  }

  const targetVersionNum =
    options.versionNum ??
    (artifact.pinMode === 'pinned_version' ? artifact.pinnedVersionNum : null)

  const revision = await resolveArtifactRevisionBytesQuery(ctx, {
    projectId: project.id,
    fileId: artifact.fileId,
    requestedVersionNum: targetVersionNum,
    forPublicShare: false,
    hideWorking,
  })
  return { revision, config }
}
