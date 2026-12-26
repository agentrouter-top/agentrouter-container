// 7-Day Soft-Delete Trash Domain: soft-delete, single-file compat delete, trash listing,
// and thin delegates to `tree-trash-restore.ts` for restore & 2-step permanent purge.
import { randomUUID } from 'node:crypto'
import type { ProjectEvent, SandboxArea } from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import {
  shouldHideWorkingArea,
  type ProjectAccessContext,
  type StoreDomainContext,
} from '../shared/types.ts'
import { DEFAULT_TRASH_RETENTION_DAYS } from './trash-reaper.ts'
import {
  TrashNodesRequestSchema,
  bucketToDefaultArea,
  normalizeFolderPath,
  type LifecycleBucket,
} from './tree-crud-schemas.ts'
import {
  isPinnedReadmeFile,
  normalizePathWithoutAreaPrefix,
  resolveEffectiveBucket,
} from './tree-taxonomy.ts'
import {
  buildTrashEntriesFromRows,
  isUnderTrashPath,
  purgeProjectTrash,
  restoreProjectTrash,
  type TrashListEntry,
  type TrashListResponse,
} from './tree-trash-restore.ts'

export type { TrashListEntry, TrashListResponse }

export class TreeTrashDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  async getTrashSummaryCounts(
    projectId: string,
    hideWorking: boolean,
    retentionDays = DEFAULT_TRASH_RETENTION_DAYS,
  ): Promise<{ trashCount: number; trashedBytes: number }> {
    const filesRes = await this.ctx.pool.query(
      hideWorking
        ? `SELECT id, filename, path, bytes, deleted_at, trash_batch_id, original_bucket, original_path
           FROM sandbox_files
           WHERE project_id = $1 AND deleted_at IS NOT NULL AND purged_at IS NULL AND area <> 'working'`
        : `SELECT id, filename, path, bytes, deleted_at, trash_batch_id, original_bucket, original_path
           FROM sandbox_files
           WHERE project_id = $1 AND deleted_at IS NOT NULL AND purged_at IS NULL`,
      [projectId],
    )
    const foldersRes = await this.ctx.pool.query(
      hideWorking
        ? `SELECT id, path, lifecycle_bucket, deleted_at, trash_batch_id, original_bucket, original_path
           FROM project_folders
           WHERE project_id = $1 AND deleted_at IS NOT NULL AND purged_at IS NULL AND area <> 'working'`
        : `SELECT id, path, lifecycle_bucket, deleted_at, trash_batch_id, original_bucket, original_path
           FROM project_folders
           WHERE project_id = $1 AND deleted_at IS NOT NULL AND purged_at IS NULL`,
      [projectId],
    )
    const { entries, totalBytes } = buildTrashEntriesFromRows(
      filesRes.rows,
      foldersRes.rows,
      retentionDays,
    )
    return { trashCount: entries.length, trashedBytes: totalBytes }
  }

  async softDeleteNodes(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
    options: { maxProjectStorageBytes?: number; retentionDays?: number } = {},
  ): Promise<{
    trashBatchId: string
    deletedFilesCount: number
    deletedFoldersCount: number
    expiresAt: string
    trashCount: number
  }> {
    const body = TrashNodesRequestSchema.parse(rawBody)
    const retentionDays = options.retentionDays ?? DEFAULT_TRASH_RETENTION_DAYS
    const maxStorage = Number(options.maxProjectStorageBytes ?? 0)
    const enforceTrashCap = Number.isFinite(maxStorage) && maxStorage > 0
    const maxTrashBytes = enforceTrashCap ? maxStorage * 2 : 0

    let hideWorkingForCount = false
    const txRes = await withTransaction(this.ctx.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.ctx.mapProjectRow(projRes.rows[0])
      const actingSubject = this.ctx.requireProjectAccess(project, expectedAccess)
      if (projRes.rows[0].purged_at) {
        throw new HttpError(409, 'project_purged', `Project ${project.id} has been purged`)
      }
      if (project.status === 'cancelled' || project.status === 'completed') {
        throw new HttpError(
          409,
          'project_closed',
          `Project ${project.id} is ${project.status} and files can no longer be deleted`,
        )
      }

      const hideWorking = shouldHideWorkingArea(project, expectedAccess)
      hideWorkingForCount = hideWorking

      const activeFilesRes = await client.query(
        `SELECT * FROM sandbox_files
         WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL
         FOR UPDATE`,
        [project.id],
      )
      const activeFoldersRes = await client.query(
        `SELECT * FROM project_folders
         WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL
         FOR UPDATE`,
        [project.id],
      )

      const activeFilesById = new Map<string, Record<string, unknown>>()
      for (const r of activeFilesRes.rows) activeFilesById.set(String(r.id), r)

      const targetFiles = new Map<
        string,
        { row: Record<string, unknown>; bucket: LifecycleBucket; origPath: string }
      >()
      const targetFolders = new Map<
        string,
        { row: Record<string, unknown>; bucket: LifecycleBucket; origPath: string }
      >()
      const implicitFoldersToMaterialize = new Map<
        string,
        { bucket: LifecycleBucket; folderPath: string }
      >()

      for (const item of body.items) {
        if (item.kind === 'file') {
          const row = activeFilesById.get(item.fileId)
          if (!row || (hideWorking && String(row.area) === 'working')) {
            throw new HttpError(404, 'file_not_found', `Sandbox file not found: ${item.fileId}`)
          }
          if (isPinnedReadmeFile({ filename: String(row.filename), path: String(row.path) })) {
            throw new HttpError(
              400,
              'cannot_delete_readme',
              '项目简报 README.md 为固定置顶文件，不可移入回收站',
            )
          }
          const bucket =
            resolveEffectiveBucket({
              area: String(row.area),
              path: String(row.path),
              filename: String(row.filename),
              mimeType: String(row.mime_type),
              lifecycleBucket: row.lifecycle_bucket ? String(row.lifecycle_bucket) : null,
            }) ?? 'input'
          targetFiles.set(String(row.id), {
            row,
            bucket,
            origPath: normalizePathWithoutAreaPrefix(String(row.path)),
          })
        } else {
          if (hideWorking && item.bucket === 'process') {
            throw new HttpError(403, 'forbidden_bucket', '当前项目模式下不可操作过程性材料目录')
          }
          const normFolder = normalizeFolderPath(item.folderPath, false)
          let matchedAny = false
          let hasExactExplicitFolder = false

          for (const fRow of activeFoldersRes.rows) {
            if (hideWorking && String(fRow.area) === 'working') continue
            const fb = String(fRow.lifecycle_bucket) as LifecycleBucket
            const fp = String(fRow.path)
            if (fb === item.bucket && isUnderTrashPath(fp, normFolder)) {
              matchedAny = true
              if (fp.toLowerCase() === normFolder.toLowerCase()) hasExactExplicitFolder = true
              targetFolders.set(String(fRow.id), { row: fRow, bucket: fb, origPath: fp })
            }
          }

          for (const fileRow of activeFilesRes.rows) {
            if (hideWorking && String(fileRow.area) === 'working') continue
            if (isPinnedReadmeFile({ filename: String(fileRow.filename), path: String(fileRow.path) })) {
              continue
            }
            const effBucket = resolveEffectiveBucket({
              area: String(fileRow.area),
              path: String(fileRow.path),
              filename: String(fileRow.filename),
              mimeType: String(fileRow.mime_type),
              lifecycleBucket: fileRow.lifecycle_bucket ? String(fileRow.lifecycle_bucket) : null,
            })
            if (effBucket !== item.bucket) continue
            const normFilePath = normalizePathWithoutAreaPrefix(String(fileRow.path))
            if (isUnderTrashPath(normFilePath, normFolder)) {
              matchedAny = true
              targetFiles.set(String(fileRow.id), {
                row: fileRow,
                bucket: item.bucket,
                origPath: normFilePath,
              })
            }
          }

          if (!matchedAny) {
            throw new HttpError(404, 'folder_not_found', `Folder not found: ${normFolder}`)
          }
          if (!hasExactExplicitFolder) {
            implicitFoldersToMaterialize.set(`${item.bucket}::${normFolder.toLowerCase()}`, {
              bucket: item.bucket,
              folderPath: normFolder,
            })
          }
        }
      }

      if (enforceTrashCap && targetFiles.size > 0) {
        const trashedRes = await client.query(
          `SELECT COALESCE(SUM(bytes), 0)::BIGINT AS total_bytes
           FROM sandbox_files
           WHERE project_id = $1 AND deleted_at IS NOT NULL AND purged_at IS NULL`,
          [project.id],
        )
        const currentTrashedBytes = Number(trashedRes.rows[0]?.total_bytes ?? 0)
        let addedBytes = 0
        for (const tf of targetFiles.values()) addedBytes += Number(tf.row.bytes ?? 0)
        if (currentTrashedBytes + addedBytes > maxTrashBytes) {
          throw new HttpError(
            413,
            'trash_storage_cap_exceeded',
            '回收站占用空间已达安全上限，请先清空回收站或彻底删除部分旧文件后重试',
            { trashedBytes: currentTrashedBytes, addedBytes, maxTrashBytes },
          )
        }
      }

      const trashBatchId = `tb_${randomUUID().slice(0, 12)}`
      const now = new Date()
      const expiresAt = new Date(now.getTime() + retentionDays * 86_400_000).toISOString()

      const affectedFileIds: string[] = []
      let firstFileForEvent: Record<string, unknown> | null = null

      for (const [fid, tf] of targetFiles) {
        await client.query(
          `UPDATE sandbox_files
           SET deleted_at = $3,
               deleted_by = $4,
               trash_batch_id = $5,
               original_bucket = $6,
               original_path = $7,
               updated_at = NOW()
           WHERE id = $1 AND project_id = $2`,
          [fid, project.id, now, actingSubject, trashBatchId, tf.bucket, tf.origPath],
        )
        affectedFileIds.push(fid)
        if (!firstFileForEvent) firstFileForEvent = tf.row
      }

      let deletedFoldersCount = 0
      for (const [folderId, tf] of targetFolders) {
        await client.query(
          `UPDATE project_folders
           SET deleted_at = $3,
               deleted_by = $4,
               trash_batch_id = $5,
               original_bucket = $6,
               original_path = $7,
               updated_at = NOW()
           WHERE id = $1 AND project_id = $2`,
          [folderId, project.id, now, actingSubject, trashBatchId, tf.bucket, tf.origPath],
        )
        deletedFoldersCount += 1
      }

      for (const imp of implicitFoldersToMaterialize.values()) {
        await client.query(
          `INSERT INTO project_folders (
             id, project_id, subject, area, lifecycle_bucket, path,
             deleted_at, deleted_by, trash_batch_id, original_bucket, original_path,
             created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $5, $6, NOW(), NOW())`,
          [
            `fld_${randomUUID().slice(0, 12)}`,
            project.id,
            project.subject,
            bucketToDefaultArea(imp.bucket),
            imp.bucket,
            imp.folderPath,
            now,
            actingSubject,
            trashBatchId,
          ],
        )
        deletedFoldersCount += 1
      }

      await client.query(`UPDATE projects SET updated_at = NOW() WHERE id = $1`, [project.id])

      let event: ProjectEvent | null = null
      if (firstFileForEvent) {
        const appended = await this.ctx.appendEventTx(
          client,
          project.id,
          { role: 'customer', id: actingSubject },
          {
            kind: 'file_updated',
            fileId: String(firstFileForEvent.id),
            filename: String(firstFileForEvent.filename),
            area: String(firstFileForEvent.area) as SandboxArea,
            summary: `已将 ${affectedFileIds.length} 项文件移入最近删除`,
            operation: 'trashed',
            affectedFileIds: affectedFileIds.slice(0, 200),
          } as unknown as ProjectEvent['payload'],
        )
        event = appended.event
      }

      return {
        trashBatchId,
        deletedFilesCount: affectedFileIds.length,
        deletedFoldersCount,
        expiresAt,
        event,
        affectedFileIds,
      }
    })

    if (txRes.event) {
      this.ctx.notifyProject(projectId, txRes.event)
    }
    if (txRes.affectedFileIds.length > 0) {
      await this.ctx.notifyArtifactsArchivedForFiles?.(projectId, txRes.affectedFileIds, 'trashed')
    }

    const { trashCount } = await this.getTrashSummaryCounts(
      projectId,
      hideWorkingForCount,
      retentionDays,
    )
    return {
      trashBatchId: txRes.trashBatchId,
      deletedFilesCount: txRes.deletedFilesCount,
      deletedFoldersCount: txRes.deletedFoldersCount,
      expiresAt: txRes.expiresAt,
      trashCount,
    }
  }

  async softDeleteSingleFile(
    projectId: string,
    fileId: string,
    expectedAccess: string | ProjectAccessContext,
    options: { maxProjectStorageBytes?: number; retentionDays?: number } = {},
  ): Promise<{
    deleted: true
    softDeleted: true
    trashBatchId: string
    expiresAt: string
    fileId: string
    id: string
    area: SandboxArea
    filename: string
    trashCount: number
  }> {
    const project = await this.ctx.getProjectOrThrow(projectId, expectedAccess)
    const hideWorking = shouldHideWorkingArea(project, expectedAccess)
    const metaRes = await this.ctx.pool.query(
      `SELECT id, area, filename, path
       FROM sandbox_files
       WHERE id = $1 AND project_id = $2 AND purged_at IS NULL AND deleted_at IS NULL`,
      [fileId, project.id],
    )
    const row = metaRes.rows[0]
    if (!row || (hideWorking && String(row.area) === 'working')) {
      throw new HttpError(404, 'file_not_found', `Sandbox file not found: ${fileId}`)
    }

    const res = await this.softDeleteNodes(
      projectId,
      expectedAccess,
      { items: [{ kind: 'file', fileId }] },
      options,
    )
    return {
      deleted: true,
      softDeleted: true,
      trashBatchId: res.trashBatchId,
      expiresAt: res.expiresAt,
      fileId,
      id: fileId,
      area: String(row.area) as SandboxArea,
      filename: String(row.filename),
      trashCount: res.trashCount,
    }
  }

  async listTrash(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    retentionDays = DEFAULT_TRASH_RETENTION_DAYS,
  ): Promise<TrashListResponse> {
    const project = await this.ctx.getProjectOrThrow(projectId, expectedAccess)
    const hideWorking = shouldHideWorkingArea(project, expectedAccess)

    const filesRes = await this.ctx.pool.query(
      hideWorking
        ? `SELECT * FROM sandbox_files
           WHERE project_id = $1 AND deleted_at IS NOT NULL AND purged_at IS NULL AND area <> 'working'
           ORDER BY deleted_at DESC`
        : `SELECT * FROM sandbox_files
           WHERE project_id = $1 AND deleted_at IS NOT NULL AND purged_at IS NULL
           ORDER BY deleted_at DESC`,
      [project.id],
    )
    const foldersRes = await this.ctx.pool.query(
      hideWorking
        ? `SELECT * FROM project_folders
           WHERE project_id = $1 AND deleted_at IS NOT NULL AND purged_at IS NULL AND area <> 'working'
           ORDER BY deleted_at DESC`
        : `SELECT * FROM project_folders
           WHERE project_id = $1 AND deleted_at IS NOT NULL AND purged_at IS NULL
           ORDER BY deleted_at DESC`,
      [project.id],
    )

    const { entries, totalBytes } = buildTrashEntriesFromRows(
      filesRes.rows,
      foldersRes.rows,
      retentionDays,
    )
    return {
      retentionDays,
      totalCount: entries.length,
      totalBytes,
      entries,
    }
  }

  restoreTrash(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
    options: { maxProjectStorageBytes?: number; retentionDays?: number } = {},
  ) {
    return restoreProjectTrash(
      this.ctx,
      async (pid, hideW, retDays) => (await this.getTrashSummaryCounts(pid, hideW, retDays)).trashCount,
      projectId,
      expectedAccess,
      rawBody,
      options,
    )
  }

  purgeTrash(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
    retentionDays = DEFAULT_TRASH_RETENTION_DAYS,
  ) {
    return purgeProjectTrash(
      this.ctx,
      async (pid, hideW, retDays) => (await this.getTrashSummaryCounts(pid, hideW, retDays)).trashCount,
      projectId,
      expectedAccess,
      rawBody,
      retentionDays,
    )
  }
}
