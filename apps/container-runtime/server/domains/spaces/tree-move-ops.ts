// Batch Intra-Project Move & Atomic Undo Operations (CONTRACT.md §1.5.E).
import { randomUUID } from 'node:crypto'
import type { ProjectEvent, SandboxArea } from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import {
  shouldHideWorkingArea,
  type ProjectAccessContext,
  type StoreDomainContext,
} from '../shared/types.ts'
import {
  MoveNodesRequestSchema,
  UndoMoveNodesRequestSchema,
  bucketToDefaultArea,
  generateUniqueSiblingName,
  joinRelativePath,
  normalizeFolderPath,
  splitParentAndName,
  type LifecycleBucket,
  type MoveUndoEntry,
} from './tree-crud-schemas.ts'
import {
  isPinnedReadmeFile,
  normalizePathWithoutAreaPrefix,
  resolveEffectiveBucket,
} from './tree-taxonomy.ts'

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

export async function moveProjectNodes(
  ctx: StoreDomainContext,
  projectId: string,
  expectedAccess: string | ProjectAccessContext,
  rawBody: unknown,
): Promise<{
  movedFiles: number
  movedFolders: number
  undoSnapshot: MoveUndoEntry[]
}> {
  const body = MoveNodesRequestSchema.parse(rawBody)
  const targetDir = normalizeFolderPath(body.targetFolderPath, true)

  const txRes = await withTransaction(ctx.pool, async (client) => {
    const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
      projectId,
    ])
    if (!projRes.rows[0]) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
    }
    const project = ctx.mapProjectRow(projRes.rows[0])
    const actingSubject = ctx.requireProjectAccess(project, expectedAccess)
    if (projRes.rows[0].purged_at) {
      throw new HttpError(409, 'project_purged', `Project ${project.id} has been purged`)
    }
    if (project.status === 'cancelled' || project.status === 'completed') {
      throw new HttpError(409, 'project_closed', `Project ${project.id} is ${project.status}`)
    }
    const hideWorking = shouldHideWorkingArea(project, expectedAccess)
    if (hideWorking && body.targetBucket === 'process') {
      throw new HttpError(403, 'forbidden_bucket', '当前项目模式下不可移入过程性材料目录')
    }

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

    const filesById = new Map(activeFilesRes.rows.map((r) => [String(r.id), r]))

    const rawFolders: Array<{ bucket: LifecycleBucket; folderPath: string }> = []
    const rawFiles: Array<{
      row: Record<string, unknown>
      bucket: LifecycleBucket
      normPath: string
    }> = []

    for (const item of body.items) {
      if (item.kind === 'folder') {
        if (hideWorking && item.bucket === 'process') {
          throw new HttpError(403, 'forbidden_bucket', '当前项目模式下不可移动过程性材料目录')
        }
        const fp = normalizeFolderPath(item.folderPath, false)
        if (item.bucket === body.targetBucket && targetDir.toLowerCase() === fp.toLowerCase()) {
          throw new HttpError(400, 'invalid_move_self', '不可移入自身目录')
        }
        if (
          item.bucket === body.targetBucket &&
          targetDir.toLowerCase().startsWith(`${fp.toLowerCase()}/`)
        ) {
          throw new HttpError(400, 'invalid_move_descendant', '不可移入子目录')
        }
        rawFolders.push({ bucket: item.bucket, folderPath: fp })
      } else {
        const row = filesById.get(item.fileId)
        if (!row || (hideWorking && String(row.area) === 'working')) {
          throw new HttpError(404, 'file_not_found', `Sandbox file not found: ${item.fileId}`)
        }
        if (isPinnedReadmeFile({ filename: String(row.filename), path: String(row.path) })) {
          throw new HttpError(400, 'cannot_move_readme', '项目简报 README.md 固定置顶，不可移动')
        }
        const effBucket = rowEffectiveBucket(row) ?? 'input'
        rawFiles.push({
          row,
          bucket: effBucket,
          normPath: normalizePathWithoutAreaPrefix(String(row.path)),
        })
      }
    }

    // Deduplicate redundant items covered by selected ancestor folders
    const dedupFolders: Array<{ bucket: LifecycleBucket; folderPath: string }> = []
    rawFolders.sort((a, b) => a.folderPath.length - b.folderPath.length)
    for (const rf of rawFolders) {
      const covered = dedupFolders.some(
        (df) => df.bucket === rf.bucket && isUnderFolderPath(rf.folderPath, df.folderPath),
      )
      if (!covered) dedupFolders.push(rf)
    }
    const dedupFiles = rawFiles.filter(
      (rf) =>
        !dedupFolders.some(
          (df) => df.bucket === rf.bucket && isUnderFolderPath(rf.normPath, df.folderPath),
        ),
    )

    const allAlreadyInTarget =
      dedupFolders.every((df) => {
        const { parentDir } = splitParentAndName(df.folderPath)
        return (
          df.bucket === body.targetBucket && parentDir.toLowerCase() === targetDir.toLowerCase()
        )
      }) &&
      dedupFiles.every((rf) => {
        const { parentDir } = splitParentAndName(rf.normPath)
        return (
          rf.bucket === body.targetBucket && parentDir.toLowerCase() === targetDir.toLowerCase()
        )
      })
    if (allAlreadyInTarget) {
      throw new HttpError(400, 'already_in_target', '所选项目已在当前目标目录中')
    }

    const movingFolderRowsByTop = new Map<string, Array<Record<string, unknown>>>()
    const movingFileRowsByTop = new Map<string, Array<Record<string, unknown>>>()
    const allMovingFolderIds = new Set<string>()
    const allMovingFileIds = new Set<string>()

    for (const df of dedupFolders) {
      const key = `${df.bucket}::${df.folderPath}`
      const mFolders = activeFoldersRes.rows.filter(
        (fld) =>
          !(hideWorking && String(fld.area) === 'working') &&
          String(fld.lifecycle_bucket) === df.bucket &&
          isUnderFolderPath(String(fld.path), df.folderPath),
      )
      const mFiles = activeFilesRes.rows.filter((fRow) => {
        if (hideWorking && String(fRow.area) === 'working') return false
        if (isPinnedReadmeFile({ filename: String(fRow.filename), path: String(fRow.path) })) {
          return false
        }
        return (
          rowEffectiveBucket(fRow) === df.bucket &&
          isUnderFolderPath(normalizePathWithoutAreaPrefix(String(fRow.path)), df.folderPath)
        )
      })
      if (mFolders.length === 0 && mFiles.length === 0) {
        throw new HttpError(404, 'folder_not_found', `Folder not found: ${df.folderPath}`)
      }
      movingFolderRowsByTop.set(key, mFolders)
      movingFileRowsByTop.set(key, mFiles)
      for (const f of mFolders) allMovingFolderIds.add(String(f.id))
      for (const f of mFiles) allMovingFileIds.add(String(f.id))
    }
    for (const rf of dedupFiles) {
      allMovingFileIds.add(String(rf.row.id))
    }

    const targetSiblingNames = new Set<string>()
    for (const fld of activeFoldersRes.rows) {
      if (allMovingFolderIds.has(String(fld.id))) continue
      if (String(fld.lifecycle_bucket) !== body.targetBucket) continue
      const { parentDir, name } = splitParentAndName(String(fld.path))
      if (parentDir.toLowerCase() === targetDir.toLowerCase()) {
        targetSiblingNames.add(name.toLowerCase())
      }
    }
    for (const fRow of activeFilesRes.rows) {
      if (allMovingFileIds.has(String(fRow.id))) continue
      if (rowEffectiveBucket(fRow) !== body.targetBucket) continue
      const normP = normalizePathWithoutAreaPrefix(String(fRow.path))
      const { parentDir, name } = splitParentAndName(normP)
      if (parentDir.toLowerCase() === targetDir.toLowerCase()) {
        targetSiblingNames.add(name.toLowerCase())
      }
    }

    const tmpPrefix = `__mov_${randomUUID().slice(0, 8)}_`
    for (const fid of allMovingFolderIds) {
      await client.query(
        `UPDATE project_folders SET path = $3, updated_at = NOW() WHERE id = $1 AND project_id = $2`,
        [fid, project.id, `${tmpPrefix}${fid}`],
      )
    }

    const undoSnapshot: MoveUndoEntry[] = []
    const affectedFileIds: string[] = []
    let movedFiles = 0
    let movedFolders = 0
    let firstMovedFile: Record<string, unknown> | null = null

    if (targetDir) {
      const segs = targetDir.split('/').filter(Boolean)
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
            bucketToDefaultArea(body.targetBucket),
            body.targetBucket,
            accum,
          ],
        )
      }
    }

    for (const df of dedupFolders) {
      const key = `${df.bucket}::${df.folderPath}`
      const mFolders = movingFolderRowsByTop.get(key) ?? []
      const mFiles = movingFileRowsByTop.get(key) ?? []
      const { name: baseFolderName } = splitParentAndName(df.folderPath)

      if (
        targetSiblingNames.has(baseFolderName.toLowerCase()) &&
        body.collisionStrategy === 'reject'
      ) {
        throw new HttpError(409, 'name_conflict', `目标目录已存在同名文件夹 "${baseFolderName}"`)
      }
      const finalFolderName = generateUniqueSiblingName(
        baseFolderName,
        targetSiblingNames,
        'copy',
        true,
      )
      targetSiblingNames.add(finalFolderName.toLowerCase())
      const nextRootPath = joinRelativePath(targetDir, finalFolderName)

      let hasRootFolderRow = false
      for (const fld of mFolders) {
        const prevPath = String(fld.path)
        const nextPath = nextRootPath + prevPath.slice(df.folderPath.length)
        if (prevPath.toLowerCase() === df.folderPath.toLowerCase()) hasRootFolderRow = true
        await client.query(
          `UPDATE project_folders
           SET lifecycle_bucket = $3, path = $4, updated_at = NOW()
           WHERE id = $1 AND project_id = $2`,
          [String(fld.id), project.id, body.targetBucket, nextPath],
        )
        undoSnapshot.push({
          kind: 'folder',
          id: String(fld.id),
          prevBucket: df.bucket,
          prevPath,
          nextBucket: body.targetBucket,
          nextPath,
        })
        movedFolders += 1
      }
      if (!hasRootFolderRow) {
        const newFldId = `fld_${randomUUID().slice(0, 12)}`
        await client.query(
          `INSERT INTO project_folders (
             id, project_id, subject, area, lifecycle_bucket, path, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())`,
          [
            newFldId,
            project.id,
            project.subject,
            bucketToDefaultArea(body.targetBucket),
            body.targetBucket,
            nextRootPath,
          ],
        )
        undoSnapshot.push({
          kind: 'folder',
          id: newFldId,
          prevBucket: df.bucket,
          prevPath: df.folderPath,
          nextBucket: body.targetBucket,
          nextPath: nextRootPath,
        })
        movedFolders += 1
      }

      for (const fRow of mFiles) {
        const prevPath = normalizePathWithoutAreaPrefix(String(fRow.path))
        const nextPath = nextRootPath + prevPath.slice(df.folderPath.length)
        await client.query(
          `UPDATE sandbox_files
           SET lifecycle_bucket = $3,
               path = $4,
               original_relative_path = COALESCE(original_relative_path, $5),
               updated_at = GREATEST(clock_timestamp(), COALESCE(updated_at, created_at) + INTERVAL '1 millisecond')
           WHERE id = $1 AND project_id = $2`,
          [String(fRow.id), project.id, body.targetBucket, nextPath, String(fRow.path)],
        )
        undoSnapshot.push({
          kind: 'file',
          id: String(fRow.id),
          prevBucket: df.bucket,
          prevPath,
          nextBucket: body.targetBucket,
          nextPath,
        })
        affectedFileIds.push(String(fRow.id))
        if (!firstMovedFile) firstMovedFile = fRow
        movedFiles += 1
      }
    }

    for (const rf of dedupFiles) {
      const baseName = String(rf.row.filename)
      if (isPinnedReadmeFile({ filename: baseName, path: joinRelativePath(targetDir, baseName) })) {
        throw new HttpError(409, 'name_conflict', '根目录 README.md 为固定工程主简报，不可占用或覆盖')
      }
      if (targetSiblingNames.has(baseName.toLowerCase()) && body.collisionStrategy === 'reject') {
        throw new HttpError(409, 'name_conflict', `目标目录已存在同名文件 "${baseName}"`)
      }
      const finalName = generateUniqueSiblingName(baseName, targetSiblingNames, 'copy', false)
      targetSiblingNames.add(finalName.toLowerCase())
      const nextPath = joinRelativePath(targetDir, finalName)
      if (isPinnedReadmeFile({ filename: finalName, path: nextPath })) {
        throw new HttpError(409, 'name_conflict', '根目录 README.md 为固定工程主简报，不可占用或覆盖')
      }

      await client.query(
        `UPDATE sandbox_files
         SET lifecycle_bucket = $3,
             path = $4,
             filename = $5,
             original_relative_path = COALESCE(original_relative_path, $6),
             updated_at = GREATEST(clock_timestamp(), COALESCE(updated_at, created_at) + INTERVAL '1 millisecond')
         WHERE id = $1 AND project_id = $2`,
        [String(rf.row.id), project.id, body.targetBucket, nextPath, finalName, String(rf.row.path)],
      )
      undoSnapshot.push({
        kind: 'file',
        id: String(rf.row.id),
        prevBucket: rf.bucket,
        prevPath: rf.normPath,
        nextBucket: body.targetBucket,
        nextPath,
      })
      affectedFileIds.push(String(rf.row.id))
      if (!firstMovedFile) firstMovedFile = { ...rf.row, filename: finalName }
      movedFiles += 1
    }

    await client.query(`UPDATE projects SET updated_at = NOW() WHERE id = $1`, [project.id])
    const touchedArtifactFileIds =
      affectedFileIds.length > 0
        ? ((await ctx.syncArtifactsOnFilesRenamedOrMovedTx?.(
            client,
            project.id,
            undoSnapshot
              .filter((e) => e.kind === 'file')
              .map((e) => ({
                fileId: e.id,
                ...(e.nextPath ? { newFilename: splitParentAndName(e.nextPath).name } : {}),
              })),
          )) ?? [])
        : []

    let event: ProjectEvent | null = null
    if (firstMovedFile) {
      const appended = await ctx.appendEventTx(
        client,
        project.id,
        { role: 'customer', id: actingSubject },
        {
          kind: 'file_updated',
          fileId: String(firstMovedFile.id),
          filename: String(firstMovedFile.filename),
          area: String(firstMovedFile.area) as SandboxArea,
          summary: `已移动 ${movedFiles} 份文件`,
          operation: 'moved',
          lifecycleBucket: body.targetBucket,
          affectedFileIds: affectedFileIds.slice(0, 200),
        } as unknown as ProjectEvent['payload'],
      )
      event = appended.event
    }

    return { movedFiles, movedFolders, undoSnapshot, event, touchedArtifactFileIds }
  })

  if (txRes.event) {
    ctx.notifyProject(projectId, txRes.event)
  }
  if (txRes.touchedArtifactFileIds.length > 0) {
    await ctx.notifyArtifactsForFiles?.(projectId, txRes.touchedArtifactFileIds, 'updated')
  }
  return {
    movedFiles: txRes.movedFiles,
    movedFolders: txRes.movedFolders,
    undoSnapshot: txRes.undoSnapshot,
  }
}

export async function undoMoveProjectNodes(
  ctx: StoreDomainContext,
  projectId: string,
  expectedAccess: string | ProjectAccessContext,
  rawBody: unknown,
): Promise<{ restoredCount: number }> {
  const body = UndoMoveNodesRequestSchema.parse(rawBody)

  const txRes = await withTransaction(ctx.pool, async (client) => {
    const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
      projectId,
    ])
    if (!projRes.rows[0]) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
    }
    const project = ctx.mapProjectRow(projRes.rows[0])
    const actingSubject = ctx.requireProjectAccess(project, expectedAccess)
    if (projRes.rows[0].purged_at) {
      throw new HttpError(409, 'project_purged', `Project ${project.id} has been purged`)
    }
    if (project.status === 'cancelled' || project.status === 'completed') {
      throw new HttpError(409, 'project_closed', `Project ${project.id} is ${project.status}`)
    }
    const hideWorking = shouldHideWorkingArea(project, expectedAccess)

    const folderEntries = body.undoSnapshot.filter((e) => e.kind === 'folder')
    const fileEntries = body.undoSnapshot.filter((e) => e.kind === 'file')

    const folderEntryIds = new Set(folderEntries.map((e) => e.id))
    const fileEntryIds = new Set(fileEntries.map((e) => e.id))

    const activeFoldersRes = await client.query(
      `SELECT * FROM project_folders
       WHERE project_id = $1 AND deleted_at IS NULL AND purged_at IS NULL
       FOR UPDATE`,
      [project.id],
    )
    const activeFilesRes = await client.query(
      `SELECT * FROM sandbox_files
       WHERE project_id = $1 AND deleted_at IS NULL AND purged_at IS NULL
       FOR UPDATE`,
      [project.id],
    )
    const foldersById = new Map(activeFoldersRes.rows.map((r) => [String(r.id), r]))
    const filesById = new Map(activeFilesRes.rows.map((r) => [String(r.id), r]))

    const occupiedFolderKeys = new Set<string>()
    for (const r of activeFoldersRes.rows) {
      if (folderEntryIds.has(String(r.id))) continue
      occupiedFolderKeys.add(`${String(r.lifecycle_bucket)}::${String(r.path).toLowerCase()}`)
    }
    const occupiedFileKeys = new Set<string>()
    for (const r of activeFilesRes.rows) {
      if (fileEntryIds.has(String(r.id))) continue
      const b = rowEffectiveBucket(r)
      if (!b) continue
      occupiedFileKeys.add(`${b}::${normalizePathWithoutAreaPrefix(String(r.path)).toLowerCase()}`)
    }

    const validatedFolders: Array<{ id: string; prevBucket: LifecycleBucket; cleanPrev: string }> = []
    for (const fe of folderEntries) {
      if (hideWorking && fe.prevBucket === 'process') {
        throw new HttpError(403, 'forbidden_bucket', '当前项目模式下不可恢复至过程性材料目录')
      }
      const cleanPrev = normalizeFolderPath(fe.prevPath, false)
      const existing = foldersById.get(fe.id)
      if (!existing) continue
      if (
        hideWorking &&
        (String(existing.area) === 'working' || String(existing.lifecycle_bucket) === 'process')
      ) {
        throw new HttpError(404, 'folder_not_found', `Folder not found: ${fe.id}`)
      }
      const key = `${fe.prevBucket}::${cleanPrev.toLowerCase()}`
      if (occupiedFolderKeys.has(key)) {
        throw new HttpError(409, 'name_conflict', `原目录位置 "${cleanPrev}" 已被占用，无法撤销`)
      }
      occupiedFolderKeys.add(key)
      validatedFolders.push({ id: fe.id, prevBucket: fe.prevBucket, cleanPrev })
    }

    const validatedFiles: Array<{
      id: string
      prevBucket: LifecycleBucket
      cleanPrev: string
      name: string
    }> = []
    for (const fe of fileEntries) {
      if (hideWorking && fe.prevBucket === 'process') {
        throw new HttpError(403, 'forbidden_bucket', '当前项目模式下不可恢复至过程性材料目录')
      }
      const cleanPrev = normalizeFolderPath(fe.prevPath, false)
      const { name } = splitParentAndName(cleanPrev)
      if (isPinnedReadmeFile({ filename: name, path: cleanPrev })) {
        throw new HttpError(409, 'name_conflict', '根目录 README.md 为固定工程主简报，不可占用或覆盖')
      }
      const existing = filesById.get(fe.id)
      if (!existing) continue
      if (hideWorking && String(existing.area) === 'working') {
        throw new HttpError(404, 'file_not_found', `Sandbox file not found: ${fe.id}`)
      }
      if (isPinnedReadmeFile({ filename: String(existing.filename), path: String(existing.path) })) {
        throw new HttpError(400, 'cannot_move_readme', '工程主简报 README.md 固定置顶，不可移动')
      }
      const key = `${fe.prevBucket}::${cleanPrev.toLowerCase()}`
      if (occupiedFileKeys.has(key)) {
        throw new HttpError(409, 'name_conflict', `原文件路径 "${cleanPrev}" 已被占用，无法撤销`)
      }
      occupiedFileKeys.add(key)
      validatedFiles.push({ id: fe.id, prevBucket: fe.prevBucket, cleanPrev, name })
    }

    const tmpPrefix = `__undo_${randomUUID().slice(0, 8)}_`
    for (const fe of validatedFolders) {
      await client.query(
        `UPDATE project_folders
         SET path = $3, updated_at = NOW()
         WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL AND purged_at IS NULL`,
        [fe.id, project.id, `${tmpPrefix}${fe.id}`],
      )
    }

    let restoredCount = 0
    for (const fe of validatedFolders) {
      const upd = await client.query(
        `UPDATE project_folders
         SET lifecycle_bucket = $3, path = $4, updated_at = NOW()
         WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL AND purged_at IS NULL`,
        [fe.id, project.id, fe.prevBucket, fe.cleanPrev],
      )
      restoredCount += upd.rowCount ?? 0
    }

    const restoredFileIds: string[] = []
    let firstRestored: Record<string, unknown> | null = null
    for (const fe of validatedFiles) {
      const upd = await client.query(
        `UPDATE sandbox_files
         SET lifecycle_bucket = $3, path = $4, filename = $5,
             updated_at = GREATEST(clock_timestamp(), COALESCE(updated_at, created_at) + INTERVAL '1 millisecond')
         WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL AND purged_at IS NULL
         RETURNING *`,
        [fe.id, project.id, fe.prevBucket, fe.cleanPrev, fe.name],
      )
      if (upd.rows[0]) {
        restoredCount += 1
        restoredFileIds.push(fe.id)
        if (!firstRestored) firstRestored = upd.rows[0]
      }
    }

    await client.query(`UPDATE projects SET updated_at = NOW() WHERE id = $1`, [project.id])
    const touchedArtifactFileIds =
      restoredFileIds.length > 0
        ? ((await ctx.syncArtifactsOnFilesRenamedOrMovedTx?.(
            client,
            project.id,
            validatedFiles.map((fe) => ({ fileId: fe.id, newFilename: fe.name })),
          )) ?? [])
        : []

    let event: ProjectEvent | null = null
    if (firstRestored) {
      const appended = await ctx.appendEventTx(
        client,
        project.id,
        { role: 'customer', id: actingSubject },
        {
          kind: 'file_updated',
          fileId: String(firstRestored.id),
          filename: String(firstRestored.filename),
          area: String(firstRestored.area) as SandboxArea,
          summary: `已撤销移动（恢复 ${restoredCount} 项）`,
          operation: 'moved',
          affectedFileIds: restoredFileIds.slice(0, 200),
        } as unknown as ProjectEvent['payload'],
      )
      event = appended.event
    }
    return { restoredCount, event, touchedArtifactFileIds }
  })

  if (txRes.event) {
    ctx.notifyProject(projectId, txRes.event)
  }
  if (txRes.touchedArtifactFileIds.length > 0) {
    await ctx.notifyArtifactsForFiles?.(projectId, txRes.touchedArtifactFileIds, 'updated')
  }
  return { restoredCount: txRes.restoredCount }
}
