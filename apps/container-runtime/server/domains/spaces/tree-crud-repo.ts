// Tree CRUD Domain Facade: listing with 4-bucket metadata, explicit folder creation,
// unified file/folder inline rename, plus delegates to `tree-move-ops.ts` & `tree-versions-repo.ts`.
import { randomUUID } from 'node:crypto'
import type { Project, ProjectEvent, SandboxArea } from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { mapSandboxFile, toIso } from '../shared/mappers.ts'
import {
  shouldHideWorkingArea,
  type ProjectAccessContext,
  type StoreDomainContext,
} from '../shared/types.ts'
import {
  CreateFolderRequestSchema,
  RenameNodeRequestSchema,
  bucketToDefaultArea,
  joinRelativePath,
  mapProjectFolder,
  normalizeFolderPath,
  splitParentAndName,
  validateSafeNodeName,
  type LifecycleBucket,
  type ProjectFolder,
  type SandboxFileWithTreeMeta,
} from './tree-crud-schemas.ts'
import { moveProjectNodes, undoMoveProjectNodes } from './tree-move-ops.ts'
import {
  isPinnedReadmeFile,
  normalizePathWithoutAreaPrefix,
  resolveEffectiveBucket,
} from './tree-taxonomy.ts'
import {
  listProjectFileVersions,
  replaceProjectFileStream,
  resolveProjectUploadCollision,
  rollbackProjectFileVersion,
} from './tree-versions-repo.ts'

function isUnderFolderPath(candidatePath: string, folderPath: string): boolean {
  const c = candidatePath.toLowerCase()
  const f = folderPath.toLowerCase()
  return c === f || c.startsWith(`${f}/`)
}

function rowEffectiveBucket(row: Record<string, unknown>): LifecycleBucket | null {
  return resolveEffectiveBucket({
    area: String(row.area),
    path: String(row.path),
    filename: String(row.filename),
    mimeType: String(row.mime_type),
    lifecycleBucket: row.lifecycle_bucket ? String(row.lifecycle_bucket) : null,
  })
}

export class TreeCrudDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  async listProjectFilesWithTreeMeta(
    projectId: string,
    expectedSubject?: string | ProjectAccessContext,
    preloadedProject?: Pick<Project, 'id' | 'deliveryReleaseMode'>,
  ): Promise<SandboxFileWithTreeMeta[]> {
    const project =
      preloadedProject ?? (await this.ctx.getProjectAccessRowOrThrow(projectId, expectedSubject))
    const hideWorking = shouldHideWorkingArea(project, expectedSubject)
    const [{ rows }, verCountsRes] = await Promise.all([
      this.ctx.pool.query(
        hideWorking
          ? `SELECT * FROM sandbox_files
             WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL AND area <> 'working'
             ORDER BY COALESCE(updated_at, created_at) DESC, created_at DESC, id ASC`
          : `SELECT * FROM sandbox_files
             WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL
             ORDER BY COALESCE(updated_at, created_at) DESC, created_at DESC, id ASC`,
        [project.id],
      ),
      this.ctx.pool.query(
        `SELECT file_id, COUNT(*)::int AS cnt
         FROM sandbox_file_versions
         WHERE project_id = $1
         GROUP BY file_id`,
        [project.id],
      ),
    ])
    const archivedByFile = new Map<string, number>()
    for (const vr of verCountsRes.rows) {
      archivedByFile.set(String(vr.file_id), Number(vr.cnt ?? 0))
    }

    return rows.map((row) => {
      const base = mapSandboxFile(row) as SandboxFileWithTreeMeta
      const effBucket = rowEffectiveBucket(row)
      const versionNum = Number(row.version_num ?? 1)
      const versionCount = 1 + (archivedByFile.get(base.id) ?? 0)
      return {
        ...base,
        lifecycleBucket: effBucket,
        versionNum,
        versionCount,
        updatedAt: toIso(row.updated_at ?? row.created_at),
      }
    })
  }

  async listProjectFolders(
    projectId: string,
    expectedSubject?: string | ProjectAccessContext,
    preloadedProject?: Pick<Project, 'id' | 'deliveryReleaseMode'>,
  ): Promise<ProjectFolder[]> {
    const project =
      preloadedProject ?? (await this.ctx.getProjectAccessRowOrThrow(projectId, expectedSubject))
    const hideWorking = shouldHideWorkingArea(project, expectedSubject)
    const { rows } = await this.ctx.pool.query(
      hideWorking
        ? `SELECT * FROM project_folders
           WHERE project_id = $1 AND deleted_at IS NULL AND purged_at IS NULL AND area <> 'working'
           ORDER BY lifecycle_bucket ASC, path ASC`
        : `SELECT * FROM project_folders
           WHERE project_id = $1 AND deleted_at IS NULL AND purged_at IS NULL
           ORDER BY lifecycle_bucket ASC, path ASC`,
      [project.id],
    )
    return rows.map(mapProjectFolder)
  }

  async createFolder(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
  ): Promise<{ folder: ProjectFolder }> {
    const body = CreateFolderRequestSchema.parse(rawBody)
    const cleanName = validateSafeNodeName(body.name, 120)
    const cleanParent = normalizeFolderPath(body.parentPath, true)
    const fullPath = joinRelativePath(cleanParent, cleanName)

    const folder = await withTransaction(this.ctx.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.ctx.mapProjectRow(projRes.rows[0])
      this.ctx.requireProjectAccess(project, expectedAccess)
      if (projRes.rows[0].purged_at) {
        throw new HttpError(409, 'project_purged', `Project ${project.id} has been purged`)
      }
      if (project.status === 'cancelled' || project.status === 'completed') {
        throw new HttpError(409, 'project_closed', `Project ${project.id} is ${project.status}`)
      }
      if (shouldHideWorkingArea(project, expectedAccess) && body.bucket === 'process') {
        throw new HttpError(403, 'forbidden_bucket', '当前项目模式下不可在过程性材料中新建目录')
      }

      const existingFolderRes = await client.query(
        `SELECT id FROM project_folders
         WHERE project_id = $1 AND lifecycle_bucket = $2 AND LOWER(path) = LOWER($3)
           AND deleted_at IS NULL AND purged_at IS NULL
         LIMIT 1`,
        [project.id, body.bucket, fullPath],
      )
      if (existingFolderRes.rows[0]) {
        throw new HttpError(409, 'folder_already_exists', `目录 "${fullPath}" 已存在`)
      }

      const activeFilesRes = await client.query(
        `SELECT area, path, filename, mime_type, lifecycle_bucket
         FROM sandbox_files
         WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL`,
        [project.id],
      )
      for (const fRow of activeFilesRes.rows) {
        if (rowEffectiveBucket(fRow) !== body.bucket) continue
        if (isUnderFolderPath(normalizePathWithoutAreaPrefix(String(fRow.path)), fullPath)) {
          throw new HttpError(
            409,
            'folder_already_exists',
            `目标位置已存在同名文件或目录 "${fullPath}"`,
          )
        }
      }

      if (cleanParent) {
        const segs = cleanParent.split('/').filter(Boolean)
        let accum = ''
        for (const seg of segs) {
          accum = accum ? `${accum}/${seg}` : seg
          await client.query(
            `INSERT INTO project_folders (
               id, project_id, subject, area, lifecycle_bucket, path, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())
             ON CONFLICT DO NOTHING`,
            [
              `fld_${randomUUID().slice(0, 12)}`,
              project.id,
              project.subject,
              bucketToDefaultArea(body.bucket),
              body.bucket,
              accum,
            ],
          )
        }
      }

      const id = `fld_${randomUUID().slice(0, 12)}`
      const { rows } = await client.query(
        `INSERT INTO project_folders (
           id, project_id, subject, area, lifecycle_bucket, path, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())
         RETURNING *`,
        [id, project.id, project.subject, bucketToDefaultArea(body.bucket), body.bucket, fullPath],
      )
      await client.query(`UPDATE projects SET updated_at = NOW() WHERE id = $1`, [project.id])
      return mapProjectFolder(rows[0]!)
    })

    return { folder }
  }

  async renameNode(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
  ): Promise<{
    kind: 'file' | 'folder'
    renamedCount: number
    oldPath: string
    newPath: string
    file?: SandboxFileWithTreeMeta
    folder?: ProjectFolder
  }> {
    const body = RenameNodeRequestSchema.parse(rawBody)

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
        throw new HttpError(409, 'project_closed', `Project ${project.id} is ${project.status}`)
      }
      const hideWorking = shouldHideWorkingArea(project, expectedAccess)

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

      if (body.kind === 'file') {
        const newName = validateSafeNodeName(body.newName, 200)
        const targetRow = activeFilesRes.rows.find((r) => String(r.id) === body.fileId)
        if (!targetRow || (hideWorking && String(targetRow.area) === 'working')) {
          throw new HttpError(404, 'file_not_found', `Sandbox file not found: ${body.fileId}`)
        }
        if (isPinnedReadmeFile({ filename: String(targetRow.filename), path: String(targetRow.path) })) {
          throw new HttpError(400, 'cannot_rename_readme', '项目简报 README.md 不可重命名')
        }
        const effBucket = rowEffectiveBucket(targetRow) ?? 'input'
        const oldPath = normalizePathWithoutAreaPrefix(String(targetRow.path))
        const { parentDir } = splitParentAndName(oldPath)
        const newPath = joinRelativePath(parentDir, newName)

        if (!parentDir && newName.toLowerCase() === 'readme.md') {
          throw new HttpError(409, 'name_conflict', '根目录 README.md 为保留项目简报文件名')
        }
        if (newPath === oldPath && newName === String(targetRow.filename)) {
          return {
            kind: 'file' as const,
            renamedCount: 0,
            oldPath,
            newPath,
            file: {
              ...(mapSandboxFile(targetRow) as SandboxFileWithTreeMeta),
              lifecycleBucket: effBucket,
              versionNum: Number(targetRow.version_num ?? 1),
              updatedAt: toIso(targetRow.updated_at ?? targetRow.created_at),
            },
            event: null as ProjectEvent | null,
          }
        }

        for (const fRow of activeFilesRes.rows) {
          if (String(fRow.id) === body.fileId) continue
          if (rowEffectiveBucket(fRow) !== effBucket) continue
          if (
            normalizePathWithoutAreaPrefix(String(fRow.path)).toLowerCase() ===
            newPath.toLowerCase()
          ) {
            throw new HttpError(409, 'name_conflict', `目标目录已存在同名文件 "${newName}"`)
          }
        }
        for (const fld of activeFoldersRes.rows) {
          if (
            String(fld.lifecycle_bucket) === effBucket &&
            String(fld.path).toLowerCase() === newPath.toLowerCase()
          ) {
            throw new HttpError(409, 'name_conflict', `目标目录已存在同名文件夹 "${newName}"`)
          }
        }

        const updRes = await client.query(
          `UPDATE sandbox_files
           SET filename = $3,
               path = $4,
               lifecycle_bucket = COALESCE(lifecycle_bucket, $5),
               original_relative_path = COALESCE(original_relative_path, $6),
               updated_at = GREATEST(clock_timestamp(), COALESCE(updated_at, created_at) + INTERVAL '1 millisecond')
           WHERE id = $1 AND project_id = $2
           RETURNING *`,
          [body.fileId, project.id, newName, newPath, effBucket, String(targetRow.path)],
        )
        await client.query(`UPDATE projects SET updated_at = NOW() WHERE id = $1`, [project.id])
        const touchedArtifactFileIds =
          (await this.ctx.syncArtifactsOnFilesRenamedOrMovedTx?.(client, project.id, [
            { fileId: body.fileId, newFilename: newName },
          ])) ?? []

        const updatedRow = updRes.rows[0]!
        const appended = await this.ctx.appendEventTx(
          client,
          project.id,
          { role: 'customer', id: actingSubject },
          {
            kind: 'file_updated',
            fileId: body.fileId,
            filename: newName,
            area: String(updatedRow.area) as SandboxArea,
            summary: `文件重命名为 ${newName}`,
            operation: 'renamed',
            lifecycleBucket: effBucket,
            affectedFileIds: [body.fileId],
          } as unknown as ProjectEvent['payload'],
        )
        return {
          kind: 'file' as const,
          renamedCount: 1,
          oldPath,
          newPath,
          file: {
            ...(mapSandboxFile(updatedRow) as SandboxFileWithTreeMeta),
            lifecycleBucket: effBucket,
            versionNum: Number(updatedRow.version_num ?? 1),
            updatedAt: toIso(updatedRow.updated_at ?? updatedRow.created_at),
          },
          event: appended.event,
          touchedArtifactFileIds,
        }
      }

      if (hideWorking && body.bucket === 'process') {
        throw new HttpError(403, 'forbidden_bucket', '当前项目模式下不可重命名过程性材料目录')
      }
      const oldFolderPath = normalizeFolderPath(body.folderPath, false)
      const newName = validateSafeNodeName(body.newName, 120)
      const { parentDir } = splitParentAndName(oldFolderPath)
      const newFolderPath = joinRelativePath(parentDir, newName)

      const matchingFolders = activeFoldersRes.rows.filter(
        (fld) =>
          !(hideWorking && String(fld.area) === 'working') &&
          String(fld.lifecycle_bucket) === body.bucket &&
          isUnderFolderPath(String(fld.path), oldFolderPath),
      )
      const matchingFiles = activeFilesRes.rows.filter((fRow) => {
        if (hideWorking && String(fRow.area) === 'working') return false
        if (isPinnedReadmeFile({ filename: String(fRow.filename), path: String(fRow.path) })) {
          return false
        }
        return (
          rowEffectiveBucket(fRow) === body.bucket &&
          isUnderFolderPath(normalizePathWithoutAreaPrefix(String(fRow.path)), oldFolderPath)
        )
      })

      if (matchingFolders.length === 0 && matchingFiles.length === 0) {
        throw new HttpError(404, 'folder_not_found', `Folder not found: ${oldFolderPath}`)
      }

      const exactFolderRow = matchingFolders.find(
        (f) => String(f.path).toLowerCase() === oldFolderPath.toLowerCase(),
      )
      if (newFolderPath === oldFolderPath) {
        return {
          kind: 'folder' as const,
          renamedCount: 0,
          oldPath: oldFolderPath,
          newPath: newFolderPath,
          folder: exactFolderRow
            ? mapProjectFolder(exactFolderRow)
            : {
                id: 'fld_implicit',
                projectId: project.id,
                area: bucketToDefaultArea(body.bucket),
                lifecycleBucket: body.bucket,
                path: oldFolderPath,
                createdAt: project.createdAt,
                updatedAt: project.updatedAt,
              },
          event: null as ProjectEvent | null,
        }
      }

      const movingFolderIds = new Set(matchingFolders.map((f) => String(f.id)))
      const movingFileIds = new Set(matchingFiles.map((f) => String(f.id)))

      for (const fld of activeFoldersRes.rows) {
        if (movingFolderIds.has(String(fld.id))) continue
        if (
          String(fld.lifecycle_bucket) === body.bucket &&
          isUnderFolderPath(String(fld.path), newFolderPath)
        ) {
          throw new HttpError(409, 'name_conflict', `目标目录已存在同名文件夹 "${newName}"`)
        }
      }
      for (const fRow of activeFilesRes.rows) {
        if (movingFileIds.has(String(fRow.id))) continue
        if (rowEffectiveBucket(fRow) !== body.bucket) continue
        if (isUnderFolderPath(normalizePathWithoutAreaPrefix(String(fRow.path)), newFolderPath)) {
          throw new HttpError(409, 'name_conflict', `目标目录已存在同名文件或目录 "${newName}"`)
        }
      }

      const tmpPrefix = `__ren_${randomUUID().slice(0, 8)}_`
      for (const fld of matchingFolders) {
        await client.query(
          `UPDATE project_folders SET path = $3, updated_at = NOW() WHERE id = $1 AND project_id = $2`,
          [String(fld.id), project.id, `${tmpPrefix}${String(fld.id)}`],
        )
      }

      let rootFolderResult: ProjectFolder | null = null
      for (const fld of matchingFolders) {
        const prevPath = String(fld.path)
        const nextPath = newFolderPath + prevPath.slice(oldFolderPath.length)
        const upd = await client.query(
          `UPDATE project_folders SET path = $3, updated_at = NOW() WHERE id = $1 AND project_id = $2 RETURNING *`,
          [String(fld.id), project.id, nextPath],
        )
        if (prevPath.toLowerCase() === oldFolderPath.toLowerCase()) {
          rootFolderResult = mapProjectFolder(upd.rows[0]!)
        }
      }

      if (!rootFolderResult) {
        const ins = await client.query(
          `INSERT INTO project_folders (
             id, project_id, subject, area, lifecycle_bucket, path, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())
           RETURNING *`,
          [
            `fld_${randomUUID().slice(0, 12)}`,
            project.id,
            project.subject,
            bucketToDefaultArea(body.bucket),
            body.bucket,
            newFolderPath,
          ],
        )
        rootFolderResult = mapProjectFolder(ins.rows[0]!)
      }

      const affectedFileIds: string[] = []
      for (const fRow of matchingFiles) {
        const prevNorm = normalizePathWithoutAreaPrefix(String(fRow.path))
        const nextPath = newFolderPath + prevNorm.slice(oldFolderPath.length)
        await client.query(
          `UPDATE sandbox_files
           SET path = $3,
               lifecycle_bucket = COALESCE(lifecycle_bucket, $4),
               original_relative_path = COALESCE(original_relative_path, $5),
               updated_at = GREATEST(clock_timestamp(), COALESCE(updated_at, created_at) + INTERVAL '1 millisecond')
           WHERE id = $1 AND project_id = $2`,
          [String(fRow.id), project.id, nextPath, body.bucket, String(fRow.path)],
        )
        affectedFileIds.push(String(fRow.id))
      }

      await client.query(`UPDATE projects SET updated_at = NOW() WHERE id = $1`, [project.id])
      const touchedArtifactFileIds =
        affectedFileIds.length > 0
          ? ((await this.ctx.syncArtifactsOnFilesRenamedOrMovedTx?.(
              client,
              project.id,
              affectedFileIds.map((fileId) => ({ fileId })),
            )) ?? [])
          : []

      let event: ProjectEvent | null = null
      if (matchingFiles.length > 0) {
        const first = matchingFiles[0]!
        const appended = await this.ctx.appendEventTx(
          client,
          project.id,
          { role: 'customer', id: actingSubject },
          {
            kind: 'file_updated',
            fileId: String(first.id),
            filename: String(first.filename),
            area: String(first.area) as SandboxArea,
            summary: `目录重命名为 ${newName}（共更新 ${matchingFiles.length} 份文件）`,
            operation: 'renamed',
            lifecycleBucket: body.bucket,
            affectedFileIds: affectedFileIds.slice(0, 200),
          } as unknown as ProjectEvent['payload'],
        )
        event = appended.event
      }

      return {
        kind: 'folder' as const,
        renamedCount: Math.max(1, matchingFolders.length) + matchingFiles.length,
        oldPath: oldFolderPath,
        newPath: newFolderPath,
        folder: rootFolderResult,
        event,
        touchedArtifactFileIds,
      }
    })

    if (txRes.event) {
      this.ctx.notifyProject(projectId, txRes.event)
    }
    if (
      'touchedArtifactFileIds' in txRes &&
      txRes.touchedArtifactFileIds &&
      txRes.touchedArtifactFileIds.length > 0
    ) {
      await this.ctx.notifyArtifactsForFiles?.(projectId, txRes.touchedArtifactFileIds, 'updated')
    }
    return {
      kind: txRes.kind,
      renamedCount: txRes.renamedCount,
      oldPath: txRes.oldPath,
      newPath: txRes.newPath,
      ...(txRes.file ? { file: txRes.file } : {}),
      ...(txRes.folder ? { folder: txRes.folder } : {}),
    }
  }

  moveNodes(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
  ) {
    return moveProjectNodes(this.ctx, projectId, expectedAccess, rawBody)
  }

  undoMoveNodes(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
  ) {
    return undoMoveProjectNodes(this.ctx, projectId, expectedAccess, rawBody)
  }

  resolveUploadCollision(
    input: Parameters<typeof resolveProjectUploadCollision>[1],
  ) {
    return resolveProjectUploadCollision(this.ctx, input)
  }

  replaceFileStream(
    input: Parameters<typeof replaceProjectFileStream>[1],
  ) {
    return replaceProjectFileStream(this.ctx, input)
  }

  listFileVersions(
    projectId: string,
    fileId: string,
    expectedAccess: string | ProjectAccessContext,
  ) {
    return listProjectFileVersions(this.ctx, projectId, fileId, expectedAccess)
  }

  rollbackFileVersion(
    projectId: string,
    fileId: string,
    versionId: string,
    expectedAccess: string | ProjectAccessContext,
    options?: { maxProjectStorageBytes?: number },
  ) {
    return rollbackProjectFileVersion(
      this.ctx,
      projectId,
      fileId,
      versionId,
      expectedAccess,
      options,
    )
  }
}
