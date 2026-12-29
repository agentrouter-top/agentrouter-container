// MVP Side-Chat Batch Read-Only File Reference Attachment (`POST /external-refs/attach`).
// Allows a side-chat (`kind='chat'`) or sibling space to attach read-only references to specific
// `fileIds` from a source space (`sourceProjectId`) with strict same-subject ownership enforcement
// (zero cross-tenant IDOR, zero physical blob duplication, atomic all-or-nothing validation).
import { randomUUID } from 'node:crypto'
import type { ProjectEvent } from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import {
  shouldHideWorkingArea,
  type ProjectAccessContext,
  type StoreDomainContext,
} from '../shared/types.ts'
import {
  AttachExternalRefFilesRequestSchema,
  type ProjectExternalRef,
} from './tree-crud-schemas.ts'

export interface AttachSourceProjectFilesResult {
  projectId: string
  sourceProjectId: string
  attachedCount: number
  deduplicatedCount: number
  refs: ProjectExternalRef[]
}

export async function attachSourceProjectFilesOp(
  ctx: StoreDomainContext,
  resolveDto: (row: Record<string, unknown>, expectedAccess: string | ProjectAccessContext) => Promise<ProjectExternalRef>,
  projectId: string,
  expectedAccess: string | ProjectAccessContext,
  rawBody: unknown,
): Promise<AttachSourceProjectFilesResult> {
  const body = AttachExternalRefFilesRequestSchema.parse(rawBody)
  const uniqueFileIds = Array.from(new Set(body.fileIds.map((id) => id.trim()).filter(Boolean)))
  if (uniqueFileIds.length === 0) {
    throw new HttpError(400, 'invalid_file_ids', 'At least one valid source fileId is required')
  }

  const project = await ctx.getProjectOrThrow(projectId, expectedAccess)
  const actingSubject = ctx.requireProjectAccess(project, expectedAccess)
  if (project.status === 'cancelled' || project.status === 'completed') {
    throw new HttpError(409, 'project_closed', `Project ${project.id} is ${project.status}`)
  }

  if (body.sourceProjectId === project.id) {
    throw new HttpError(400, 'cannot_mount_self', '不可将当前工程挂载为自身的外部引用')
  }

  const srcProjRes = await ctx.pool.query(
    `SELECT * FROM projects WHERE id = $1 AND purged_at IS NULL`,
    [body.sourceProjectId],
  )
  const srcProjRow = srcProjRes.rows[0]
  if (!srcProjRow) {
    throw new HttpError(404, 'source_project_not_found', `Source project not found: ${body.sourceProjectId}`)
  }

  // Strict same-subject ownership enforcement: zero cross-tenant IDOR!
  if (String(srcProjRow.subject) !== project.subject) {
    throw new HttpError(403, 'forbidden', '跨账户工程资料禁止挂载')
  }

  const srcProj = ctx.mapProjectRow(srcProjRow)
  const hideSrcWorking = shouldHideWorkingArea(srcProj, expectedAccess)

  // Validate ALL requested fileIds belong to `srcProj` AND `project.subject` before inserting any row
  const filesRes = await ctx.pool.query(
    `SELECT id, filename, area
     FROM sandbox_files
     WHERE id = ANY($1::text[])
       AND project_id = $2
       AND subject = $3
       AND purged_at IS NULL
       AND deleted_at IS NULL`,
    [uniqueFileIds, srcProj.id, project.subject],
  )

  const fileById = new Map<string, { id: string; filename: string; area: string }>()
  for (const r of filesRes.rows) {
    if (hideSrcWorking && String(r.area) === 'working') continue
    fileById.set(String(r.id), {
      id: String(r.id),
      filename: String(r.filename),
      area: String(r.area),
    })
  }

  const missingFileIds = uniqueFileIds.filter((fid) => !fileById.has(fid))
  if (missingFileIds.length > 0) {
    throw new HttpError(
      404,
      'source_not_found',
      `Source project file(s) not found or inaccessible: ${missingFileIds.join(', ')}`,
      { missingFileIds },
    )
  }

  const txRes = await withTransaction(ctx.pool, async (client) => {
    const rows: Array<Record<string, unknown>> = []
    let attachedCount = 0
    let deduplicatedCount = 0
    const newlyMountedNames: string[] = []
    let firstNewRefId: string | null = null

    for (const fid of uniqueFileIds) {
      const srcFile = fileById.get(fid)!
      const existingRes = await client.query(
        `SELECT * FROM project_external_refs
         WHERE project_id = $1
           AND source_kind = 'project'
           AND COALESCE(source_project_id, '') = $2
           AND target_type = 'file'
           AND source_file_id = $3
         LIMIT 1`,
        [project.id, srcProj.id, fid],
      )
      if (existingRes.rows[0]) {
        rows.push(existingRes.rows[0])
        deduplicatedCount += 1
        continue
      }

      const id = `xref_${randomUUID().slice(0, 12)}`
      const displayName = srcFile.filename.slice(0, 200)
      const insRes = await client.query(
        `INSERT INTO project_external_refs (
           id, project_id, owner_subject, source_kind, source_project_id,
           source_file_id, source_folder_path, target_type, display_name, created_by, created_at
         ) VALUES ($1, $2, $3, 'project', $4, $5, NULL, 'file', $6, $7, NOW())
         RETURNING *`,
        [id, project.id, project.subject, srcProj.id, fid, displayName, actingSubject],
      )
      rows.push(insRes.rows[0]!)
      attachedCount += 1
      newlyMountedNames.push(displayName)
      if (!firstNewRefId) firstNewRefId = id
    }

    let event: ProjectEvent | null = null
    if (attachedCount > 0 && firstNewRefId) {
      const label =
        newlyMountedNames.length === 1
          ? newlyMountedNames[0]!
          : `${newlyMountedNames[0]!} 等 ${newlyMountedNames.length} 个文件`
      const appended = await ctx.appendEventTx(
        client,
        project.id,
        { role: 'customer', id: actingSubject },
        {
          kind: 'file_updated',
          fileId: firstNewRefId,
          filename: newlyMountedNames[0]!,
          summary: `已挂载只读外部引用：${label}`,
          operation: 'external_mounted',
        } as unknown as ProjectEvent['payload'],
      )
      event = appended.event
    }

    return { rows, attachedCount, deduplicatedCount, event }
  })

  if (txRes.event) {
    ctx.notifyProject(project.id, txRes.event)
  }

  const refs: ProjectExternalRef[] = []
  for (const row of txRes.rows) {
    refs.push(await resolveDto(row, expectedAccess))
  }

  return {
    projectId: project.id,
    sourceProjectId: srcProj.id,
    attachedCount: txRes.attachedCount,
    deduplicatedCount: txRes.deduplicatedCount,
    refs,
  }
}
