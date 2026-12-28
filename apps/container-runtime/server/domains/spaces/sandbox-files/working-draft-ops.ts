import { createHash, randomUUID } from 'node:crypto'
import {
  SafeRelativePathSchema,
  SaveDraftFileRequestSchema,
  type ProjectEvent,
  type ProjectUsageSummary,
  type SandboxArea,
  type SandboxFile,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../../db.ts'
import { HttpError } from '../../../errors.ts'
import { mapSandboxFile } from '../../shared/mappers.ts'
import {
  shouldHideWorkingArea,
  type ProjectAccessContext,
  type StoreDomainContext,
} from '../../shared/types.ts'
import { isSha256Equal } from '../deliverable-versioning.ts'

export async function listProjectFiles(
  ctx: StoreDomainContext,
  projectId: string,
  expectedSubject?: string | ProjectAccessContext,
): Promise<SandboxFile[]> {
  const project = await ctx.getProjectOrThrow(projectId, expectedSubject)
  const hideWorking = shouldHideWorkingArea(project, expectedSubject)
  const { rows } = await ctx.pool.query(
    hideWorking
      ? `SELECT * FROM sandbox_files
         WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL AND area <> 'working'
         ORDER BY COALESCE(updated_at, created_at) DESC, created_at DESC, id ASC`
      : `SELECT * FROM sandbox_files
         WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL
         ORDER BY COALESCE(updated_at, created_at) DESC, created_at DESC, id ASC`,
    [projectId],
  )
  return rows.map(mapSandboxFile)
}

export async function getFileForDownload(
  ctx: StoreDomainContext,
  projectId: string,
  fileId: string,
  expectedSubject?: string | ProjectAccessContext,
): Promise<{ meta: SandboxFile; bytes: Uint8Array }> {
  const project = await ctx.getProjectOrThrow(projectId, expectedSubject)
  const hideWorking = shouldHideWorkingArea(project, expectedSubject)
  const { rows } = await ctx.pool.query(
    `SELECT * FROM sandbox_files WHERE id = $1 AND project_id = $2 AND purged_at IS NULL AND deleted_at IS NULL`,
    [fileId, projectId],
  )
  if (!rows[0] || (hideWorking && String(rows[0].area) === 'working')) {
    throw new HttpError(404, 'file_not_found', `Sandbox file not found: ${fileId}`)
  }
  const meta = mapSandboxFile(rows[0])
  const bytes = await ctx.storage.readStoredFile(rows[0].storage_rel_path as string, meta.sha256)
  return { meta, bytes }
}

export async function deleteProjectFile(
  ctx: StoreDomainContext,
  projectId: string,
  fileId: string,
  expectedAccess: string | ProjectAccessContext,
): Promise<{ deleted: true; id: string; area: SandboxArea; filename: string }> {
  const txRes = await withTransaction(ctx.pool, async (client) => {
    const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
      projectId,
    ])
    if (!projRes.rows[0]) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
    }
    const project = ctx.mapProjectRow(projRes.rows[0])
    ctx.requireProjectAccess(project, expectedAccess)
    if (projRes.rows[0].purged_at) {
      throw new HttpError(409, 'project_purged', `Project ${project.id} has been purged`)
    }
    if (project.status === 'cancelled' || project.status === 'completed') {
      throw new HttpError(
        409,
        'project_closed',
        `Project ${project.id} is ${project.status} and files can no longer be removed`,
      )
    }

    const fileRes = await client.query(
      `SELECT * FROM sandbox_files WHERE id = $1 AND project_id = $2 AND purged_at IS NULL AND deleted_at IS NULL FOR UPDATE`,
      [fileId, project.id],
    )
    const row = fileRes.rows[0]
    const hideWorking = shouldHideWorkingArea(project, expectedAccess)
    if (!row || (hideWorking && String(row.area) === 'working')) {
      throw new HttpError(404, 'file_not_found', `Sandbox file not found: ${fileId}`)
    }

    const area = String(row.area) as SandboxArea
    if (area !== 'inputs' && area !== 'working') {
      throw new HttpError(
        403,
        'immutable_area',
        `Files in "${area}" are official deliverables and cannot be individually removed`,
      )
    }

    await client.query(
      `UPDATE sandbox_files
       SET purged_at = NOW(), storage_rel_path = '', updated_at = NOW()
       WHERE id = $1 AND project_id = $2`,
      [fileId, project.id],
    )
    await client.query(`UPDATE projects SET updated_at = NOW() WHERE id = $1`, [project.id])

    return {
      id: String(row.id),
      area,
      filename: String(row.filename),
      storageRelPath: String(row.storage_rel_path || ''),
    }
  })

  if (txRes.storageRelPath) {
    await ctx.storage.deleteStoredFile(txRes.storageRelPath).catch(() => {})
  }
  return {
    deleted: true,
    id: txRes.id,
    area: txRes.area,
    filename: txRes.filename,
  }
}

export async function saveWorkingDraftFile(
  ctx: StoreDomainContext,
  projectId: string,
  fileId: string,
  expectedAccess: string | ProjectAccessContext,
  rawBody: unknown,
  maxFileBytes: number = ctx.container.bridgePolicy.maxFileBytes,
): Promise<{ file: SandboxFile; forkedFromArea: SandboxArea | null; unchanged?: boolean }> {
  const body = SaveDraftFileRequestSchema.parse(rawBody)
  const data = Buffer.from(body.content, 'utf8')
  if (data.byteLength > maxFileBytes) {
    throw new HttpError(
      413,
      'payload_too_large',
      `Content exceeds maximum allowed size (${maxFileBytes} bytes)`,
    )
  }
  const incomingSha256 = createHash('sha256').update(data).digest('hex')

  const writtenPaths: string[] = []
  let result: {
    file: SandboxFile
    forkedFromArea: SandboxArea | null
    unchanged: boolean
    oldStorageRelPath: string | null
    newStorageRelPath: string
    unblockedEvents: ProjectEvent[]
    updatedUsageSummary: ProjectUsageSummary | null
  }

  try {
    result = await withTransaction(ctx.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = ctx.mapProjectRow(projRes.rows[0])
      ctx.requireProjectAccess(project, expectedAccess)
      const subject = project.subject
      if (projRes.rows[0].purged_at) {
        throw new HttpError(
          409,
          'project_purged',
          `Project ${project.id} has been purged and can no longer accept file edits`,
        )
      }
      if (project.status === 'cancelled' || project.status === 'completed') {
        throw new HttpError(
          409,
          'project_closed',
          `Project ${project.id} is ${project.status} and can no longer accept file edits`,
        )
      }

      // Do NOT gate on uploadUnlocked when forking/editing starter templates or working drafts
      const quotaCheck = await ctx.assertProjectQuotaAllowsExecutionTx(
        client,
        projRes.rows[0],
        subject,
      )

      const fileRes = await client.query(
        `SELECT * FROM sandbox_files WHERE id = $1 AND project_id = $2 AND purged_at IS NULL AND deleted_at IS NULL FOR UPDATE`,
        [fileId, project.id],
      )
      const sourceRow = fileRes.rows[0]
      if (!sourceRow) {
        throw new HttpError(404, 'file_not_found', `Sandbox file not found: ${fileId}`)
      }
      if (shouldHideWorkingArea(project, expectedAccess)) {
        if (String(sourceRow.area) === 'working') {
          throw new HttpError(404, 'file_not_found', `Sandbox file not found: ${fileId}`)
        }
        throw new HttpError(
          403,
          'working_area_hidden',
          '人工把关模式下内部工作草稿仅对交付团队可见，请直接在对话区留言或补充材料。',
        )
      }

      const currentSha256 = String(sourceRow.sha256)
      if (
        body.expectedSha256 &&
        body.expectedSha256.toLowerCase() !== currentSha256.toLowerCase()
      ) {
        throw new HttpError(
          409,
          'conflict',
          'File has been modified concurrently (SHA-256 mismatch)',
          { expectedSha256: body.expectedSha256, actualSha256: currentSha256 },
        )
      }

      const sourceArea = String(sourceRow.area) as SandboxArea

      if (sourceArea === 'deliverables' || sourceArea === 'inputs') {
        if (!body.createWorkingCopy) {
          throw new HttpError(
            403,
            'immutable_area',
            `Files in "${sourceArea}" are immutable; createWorkingCopy=true is required to fork a working draft`,
          )
        }

        const draftPath = SafeRelativePathSchema.parse(
          `working-drafts/${String(sourceRow.filename)}`,
        )
        const draftVersion = `draft:${String(sourceRow.id)}`

        const existingDraftRes = await client.query(
          `SELECT * FROM sandbox_files
           WHERE project_id = $1 AND area = 'working' AND path = $2 AND purged_at IS NULL AND deleted_at IS NULL
           ORDER BY created_at DESC
           LIMIT 1
           FOR UPDATE`,
          [project.id, draftPath],
        )

        if (existingDraftRes.rows[0]) {
          const existingDraft = existingDraftRes.rows[0]
          if (isSha256Equal(incomingSha256, String(existingDraft.sha256))) {
            return {
              file: mapSandboxFile(existingDraft),
              forkedFromArea: sourceArea,
              unchanged: true,
              oldStorageRelPath: null,
              newStorageRelPath: '',
              unblockedEvents: quotaCheck.unblockedEvents,
              updatedUsageSummary: quotaCheck.updatedUsageSummary,
            }
          }
          const draftId = String(existingDraft.id)
          const oldStorageRelPath = String(existingDraft.storage_rel_path)
          const stored = await ctx.storage.writeProjectFile({
            subject: project.subject,
            projectId: project.id,
            area: 'working',
            fileId: `${draftId}_${randomUUID().slice(0, 8)}`,
            relativePath: draftPath,
            data,
          })
          writtenPaths.push(stored.storageRelPath)

          const updatedRes = await client.query(
            `UPDATE sandbox_files
             SET bytes = $3,
                 sha256 = $4,
                 storage_rel_path = $5,
                 version = $6,
                 updated_at = GREATEST(clock_timestamp(), COALESCE(updated_at, created_at) + INTERVAL '1 millisecond')
             WHERE id = $1 AND project_id = $2
             RETURNING *`,
            [
              draftId,
              project.id,
              stored.bytes,
              stored.sha256,
              stored.storageRelPath,
              draftVersion,
            ],
          )
          return {
            file: mapSandboxFile(updatedRes.rows[0]!),
            forkedFromArea: sourceArea,
            unchanged: false,
            oldStorageRelPath,
            newStorageRelPath: stored.storageRelPath,
            unblockedEvents: quotaCheck.unblockedEvents,
            updatedUsageSummary: quotaCheck.updatedUsageSummary,
          }
        }

        if (isSha256Equal(incomingSha256, currentSha256)) {
          return {
            file: mapSandboxFile(sourceRow),
            forkedFromArea: null,
            unchanged: true,
            oldStorageRelPath: null,
            newStorageRelPath: '',
            unblockedEvents: quotaCheck.unblockedEvents,
            updatedUsageSummary: quotaCheck.updatedUsageSummary,
          }
        }

        const draftId = `fil_${randomUUID().slice(0, 12)}`
        const stored = await ctx.storage.writeProjectFile({
          subject: project.subject,
          projectId: project.id,
          area: 'working',
          fileId: draftId,
          relativePath: draftPath,
          data,
        })
        writtenPaths.push(stored.storageRelPath)

        const insertedRes = await client.query(
          `INSERT INTO sandbox_files (
             id, project_id, subject, area, path, filename, mime_type,
             bytes, sha256, version, uploaded_by, storage_rel_path, created_at, updated_at
           ) VALUES (
             $1, $2, $3, 'working', $4, $5, $6,
             $7, $8, $9, 'customer', $10, NOW(), NOW()
           )
           RETURNING *`,
          [
            draftId,
            project.id,
            project.subject,
            draftPath,
            String(sourceRow.filename),
            String(sourceRow.mime_type),
            stored.bytes,
            stored.sha256,
            draftVersion,
            stored.storageRelPath,
          ],
        )
        return {
          file: mapSandboxFile(insertedRes.rows[0]!),
          forkedFromArea: sourceArea,
          unchanged: false,
          oldStorageRelPath: null,
          newStorageRelPath: stored.storageRelPath,
          unblockedEvents: quotaCheck.unblockedEvents,
          updatedUsageSummary: quotaCheck.updatedUsageSummary,
        }
      }

      // Byte-identical no-op on existing working-area file (zero blob write, zero version bump)
      if (isSha256Equal(incomingSha256, currentSha256)) {
        return {
          file: mapSandboxFile(sourceRow),
          forkedFromArea: null,
          unchanged: true,
          oldStorageRelPath: null,
          newStorageRelPath: '',
          unblockedEvents: quotaCheck.unblockedEvents,
          updatedUsageSummary: quotaCheck.updatedUsageSummary,
        }
      }

      // In-place atomic update for existing working-area files
      const workingId = String(sourceRow.id)
      const oldStorageRelPath = String(sourceRow.storage_rel_path)
      const stored = await ctx.storage.writeProjectFile({
        subject: project.subject,
        projectId: project.id,
        area: 'working',
        fileId: `${workingId}_${randomUUID().slice(0, 8)}`,
        relativePath: String(sourceRow.path),
        data,
      })
      writtenPaths.push(stored.storageRelPath)

      const updatedRes = await client.query(
        `UPDATE sandbox_files
         SET bytes = $3,
             sha256 = $4,
             storage_rel_path = $5,
             updated_at = GREATEST(clock_timestamp(), COALESCE(updated_at, created_at) + INTERVAL '1 millisecond')
         WHERE id = $1 AND project_id = $2
         RETURNING *`,
        [workingId, project.id, stored.bytes, stored.sha256, stored.storageRelPath],
      )

      return {
        file: mapSandboxFile(updatedRes.rows[0]!),
        forkedFromArea: null,
        unchanged: false,
        oldStorageRelPath,
        newStorageRelPath: stored.storageRelPath,
        unblockedEvents: quotaCheck.unblockedEvents,
        updatedUsageSummary: quotaCheck.updatedUsageSummary,
      }
    })
  } catch (err) {
    for (const relPath of writtenPaths) {
      await ctx.storage.deleteStoredFile(relPath).catch(() => {})
    }
    if (err instanceof HttpError && err.details?.syncBlocked) {
      await ctx.markProjectBlockedInsufficientCredits(projectId)
    } else if (err instanceof HttpError && err.details?.syncMemberBlocked) {
      await ctx.markProjectBlockedMemberLimit(projectId)
    }
    throw err
  }

  if (result.oldStorageRelPath && result.oldStorageRelPath !== result.newStorageRelPath) {
    await ctx.storage.deleteStoredFile(result.oldStorageRelPath).catch(() => {})
  }
  for (const evt of result.unblockedEvents) {
    ctx.notifyProject(projectId, evt)
  }
  if (result.updatedUsageSummary) {
    ctx.notifyUsageStatus(projectId, result.updatedUsageSummary)
  }

  return {
    file: result.file,
    forkedFromArea: result.forkedFromArea,
    ...(result.unchanged ? { unchanged: true } : {}),
  }
}
