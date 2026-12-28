// Trash Grouping Helpers, Collision-Safe Restore & 2-Step Permanent Purge (CONTRACT.md §1.5.H).
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { ProjectEvent, SandboxArea } from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { toIso } from '../shared/mappers.ts'
import {
  shouldHideWorkingArea,
  type ProjectAccessContext,
  type StoreDomainContext,
} from '../shared/types.ts'
import { createProjectStorageQuotaError } from './sandbox-files-repo.ts'
import { DEFAULT_TRASH_RETENTION_DAYS } from './trash-reaper.ts'
import {
  LIFECYCLE_BUCKET_LABELS,
  PurgeTrashRequestSchema,
  RestoreTrashRequestSchema,
  bucketToDefaultArea,
  generateUniqueSiblingName,
  joinRelativePath,
  safePurgeSandboxFileIds,
  splitParentAndName,
  type LifecycleBucket,
} from './tree-crud-schemas.ts'
import { normalizePathWithoutAreaPrefix, resolveEffectiveBucket } from './tree-taxonomy.ts'

export interface TrashListEntry {
  entryId: string
  trashBatchId: string
  kind: 'folder' | 'file'
  name: string
  originalBucket: LifecycleBucket
  originalBucketLabel: string
  originalPath: string
  itemCount: number
  bytes: number
  deletedAt: string
  expiresAt: string
  daysLeft: number
}

export interface TrashListResponse {
  retentionDays: number
  totalCount: number
  totalBytes: number
  entries: TrashListEntry[]
}

export function isUnderTrashPath(candidatePath: string, folderPath: string): boolean {
  const normCandidate = candidatePath.toLowerCase()
  const normFolder = folderPath.toLowerCase()
  return normCandidate === normFolder || normCandidate.startsWith(`${normFolder}/`)
}

export function buildTrashEntriesFromRows(
  fileRows: Array<Record<string, unknown>>,
  folderRows: Array<Record<string, unknown>>,
  retentionDays: number,
  nowMs = Date.now(),
): { entries: TrashListEntry[]; totalBytes: number } {
  const retentionMs = retentionDays * 86_400_000
  const totalBytes = fileRows.reduce((sum, r) => sum + Number(r.bytes ?? 0), 0)

  const foldersByBatchBucket = new Map<string, Array<Record<string, unknown>>>()
  for (const row of folderRows) {
    const batch = String(row.trash_batch_id ?? '')
    const bucket = String(row.original_bucket ?? row.lifecycle_bucket ?? 'input') as LifecycleBucket
    const key = `${batch}::${bucket}`
    const list = foldersByBatchBucket.get(key)
    if (list) list.push(row)
    else foldersByBatchBucket.set(key, [row])
  }

  const rootFolders: Array<{
    row: Record<string, unknown>
    batch: string
    bucket: LifecycleBucket
    origPath: string
  }> = []

  for (const [, group] of foldersByBatchBucket) {
    const sorted = [...group].sort((a, b) => {
      const pa = String(a.original_path ?? a.path ?? '')
      const pb = String(b.original_path ?? b.path ?? '')
      return pa.length - pb.length
    })
    const acceptedPaths: string[] = []
    for (const row of sorted) {
      const origPath = String(row.original_path ?? row.path ?? '')
      if (!acceptedPaths.some((p) => isUnderTrashPath(origPath, p))) {
        acceptedPaths.push(origPath)
        rootFolders.push({
          row,
          batch: String(row.trash_batch_id ?? ''),
          bucket: String(row.original_bucket ?? row.lifecycle_bucket ?? 'input') as LifecycleBucket,
          origPath,
        })
      }
    }
  }

  const claimedFileIds = new Set<string>()
  const entries: TrashListEntry[] = []

  for (const rf of rootFolders) {
    let itemCount = 0
    let folderBytes = 0
    for (const fRow of fileRows) {
      const fBatch = String(fRow.trash_batch_id ?? '')
      const fBucket = String(fRow.original_bucket ?? 'input') as LifecycleBucket
      const fPath = String(fRow.original_path ?? fRow.path ?? '')
      if (fBatch === rf.batch && fBucket === rf.bucket && isUnderTrashPath(fPath, rf.origPath)) {
        claimedFileIds.add(String(fRow.id))
        itemCount += 1
        folderBytes += Number(fRow.bytes ?? 0)
      }
    }
    const deletedAtIso = toIso(rf.row.deleted_at)
    const expiresAtMs = new Date(deletedAtIso).getTime() + retentionMs
    const daysLeft = Math.max(0, Math.ceil((expiresAtMs - nowMs) / 86_400_000))
    const { name } = splitParentAndName(rf.origPath)
    entries.push({
      entryId: `folder:${String(rf.row.id)}`,
      trashBatchId: rf.batch,
      kind: 'folder',
      name: name || rf.origPath,
      originalBucket: rf.bucket,
      originalBucketLabel: LIFECYCLE_BUCKET_LABELS[rf.bucket] ?? rf.bucket,
      originalPath: rf.origPath,
      itemCount,
      bytes: folderBytes,
      deletedAt: deletedAtIso,
      expiresAt: new Date(expiresAtMs).toISOString(),
      daysLeft,
    })
  }

  for (const fRow of fileRows) {
    const id = String(fRow.id)
    if (claimedFileIds.has(id)) continue
    const bucket = String(fRow.original_bucket ?? 'input') as LifecycleBucket
    const origPath = String(fRow.original_path ?? fRow.path ?? fRow.filename)
    const deletedAtIso = toIso(fRow.deleted_at)
    const expiresAtMs = new Date(deletedAtIso).getTime() + retentionMs
    const daysLeft = Math.max(0, Math.ceil((expiresAtMs - nowMs) / 86_400_000))
    entries.push({
      entryId: `file:${id}`,
      trashBatchId: String(fRow.trash_batch_id ?? ''),
      kind: 'file',
      name: String(fRow.filename),
      originalBucket: bucket,
      originalBucketLabel: LIFECYCLE_BUCKET_LABELS[bucket] ?? bucket,
      originalPath: origPath,
      itemCount: 1,
      bytes: Number(fRow.bytes ?? 0),
      deletedAt: deletedAtIso,
      expiresAt: new Date(expiresAtMs).toISOString(),
      daysLeft,
    })
  }

  entries.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt) || a.entryId.localeCompare(b.entryId))
  return { entries, totalBytes }
}

function resolveTargetTrashRows(
  trashedFiles: Array<Record<string, unknown>>,
  trashedFolders: Array<Record<string, unknown>>,
  selector: { trashBatchId?: string; entryIds?: string[]; selectAll?: boolean },
): {
  targetFiles: Array<Record<string, unknown>>
  targetFolders: Array<Record<string, unknown>>
} {
  if (selector.selectAll) {
    return { targetFiles: trashedFiles, targetFolders: trashedFolders }
  }
  if (selector.trashBatchId) {
    return {
      targetFiles: trashedFiles.filter((r) => String(r.trash_batch_id ?? '') === selector.trashBatchId),
      targetFolders: trashedFolders.filter(
        (r) => String(r.trash_batch_id ?? '') === selector.trashBatchId,
      ),
    }
  }

  const fileMap = new Map<string, Record<string, unknown>>()
  const folderMap = new Map<string, Record<string, unknown>>()
  const filesById = new Map(trashedFiles.map((r) => [String(r.id), r]))
  const foldersById = new Map(trashedFolders.map((r) => [String(r.id), r]))

  for (const entryId of selector.entryIds ?? []) {
    if (entryId.startsWith('file:')) {
      const fid = entryId.slice('file:'.length)
      const fRow = filesById.get(fid)
      if (fRow) fileMap.set(fid, fRow)
    } else if (entryId.startsWith('folder:')) {
      const fldId = entryId.slice('folder:'.length)
      const rootFolder = foldersById.get(fldId)
      if (!rootFolder) continue
      const batch = String(rootFolder.trash_batch_id ?? '')
      const bucket = String(rootFolder.original_bucket ?? rootFolder.lifecycle_bucket ?? 'input')
      const origPath = String(rootFolder.original_path ?? rootFolder.path ?? '')
      for (const fld of trashedFolders) {
        const fb = String(fld.trash_batch_id ?? '')
        const fBucket = String(fld.original_bucket ?? fld.lifecycle_bucket ?? 'input')
        const fp = String(fld.original_path ?? fld.path ?? '')
        if (fb === batch && fBucket === bucket && isUnderTrashPath(fp, origPath)) {
          folderMap.set(String(fld.id), fld)
        }
      }
      for (const fRow of trashedFiles) {
        const fb = String(fRow.trash_batch_id ?? '')
        const fBucket = String(fRow.original_bucket ?? 'input')
        const fp = String(fRow.original_path ?? fRow.path ?? '')
        if (fb === batch && fBucket === bucket && isUnderTrashPath(fp, origPath)) {
          fileMap.set(String(fRow.id), fRow)
        }
      }
    } else if (entryId.startsWith('batch:')) {
      const batch = entryId.slice('batch:'.length)
      for (const fld of trashedFolders) {
        if (String(fld.trash_batch_id ?? '') === batch) folderMap.set(String(fld.id), fld)
      }
      for (const fRow of trashedFiles) {
        if (String(fRow.trash_batch_id ?? '') === batch) fileMap.set(String(fRow.id), fRow)
      }
    }
  }

  return {
    targetFiles: [...fileMap.values()],
    targetFolders: [...folderMap.values()],
  }
}

async function ensureAncestorFoldersTx(
  client: PoolClient,
  project: { id: string; subject: string },
  bucket: LifecycleBucket,
  relPath: string,
  activeFolderLowerPaths: Set<string>,
): Promise<void> {
  const { parentDir } = splitParentAndName(relPath)
  if (!parentDir) return
  const segments = parentDir.split('/').filter(Boolean)
  let accum = ''
  for (const seg of segments) {
    accum = accum ? `${accum}/${seg}` : seg
    const key = `${bucket}::${accum.toLowerCase()}`
    if (activeFolderLowerPaths.has(key)) continue
    await client.query(
      `INSERT INTO project_folders (
         id, project_id, subject, area, lifecycle_bucket, path, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())
       ON CONFLICT DO NOTHING`,
      [
        `fld_${randomUUID().slice(0, 12)}`,
        project.id,
        project.subject,
        bucketToDefaultArea(bucket),
        bucket,
        accum,
      ],
    )
    activeFolderLowerPaths.add(key)
  }
}

export async function restoreProjectTrash(
  ctx: StoreDomainContext,
  getTrashCount: (projectId: string, hideWorking: boolean, retentionDays: number) => Promise<number>,
  projectId: string,
  expectedAccess: string | ProjectAccessContext,
  rawBody: unknown,
  options: { maxProjectStorageBytes?: number; retentionDays?: number } = {},
): Promise<{
  restoredFilesCount: number
  restoredFoldersCount: number
  trashCount: number
  renamedItems: Array<{ from: string; to: string }>
}> {
  const body = RestoreTrashRequestSchema.parse(rawBody)
  const retentionDays = options.retentionDays ?? DEFAULT_TRASH_RETENTION_DAYS
  const maxStorage = Number(options.maxProjectStorageBytes ?? 0)
  const enforceStorageQuota = Number.isFinite(maxStorage) && maxStorage > 0

  let hideWorkingForCount = false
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
    const hideWorking = shouldHideWorkingArea(project, expectedAccess)
    hideWorkingForCount = hideWorking

    const trashedFilesRes = await client.query(
      hideWorking
        ? `SELECT * FROM sandbox_files
           WHERE project_id = $1 AND deleted_at IS NOT NULL AND purged_at IS NULL AND area <> 'working'
           FOR UPDATE`
        : `SELECT * FROM sandbox_files
           WHERE project_id = $1 AND deleted_at IS NOT NULL AND purged_at IS NULL
           FOR UPDATE`,
      [project.id],
    )
    const trashedFoldersRes = await client.query(
      hideWorking
        ? `SELECT * FROM project_folders
           WHERE project_id = $1 AND deleted_at IS NOT NULL AND purged_at IS NULL AND area <> 'working'
           FOR UPDATE`
        : `SELECT * FROM project_folders
           WHERE project_id = $1 AND deleted_at IS NOT NULL AND purged_at IS NULL
           FOR UPDATE`,
      [project.id],
    )

    const { targetFiles, targetFolders } = resolveTargetTrashRows(
      trashedFilesRes.rows,
      trashedFoldersRes.rows,
      {
        trashBatchId: body.trashBatchId,
        entryIds: body.entryIds,
        selectAll: body.restoreAll === true,
      },
    )

    if (targetFiles.length === 0 && targetFolders.length === 0) {
      return {
        restoredFilesCount: 0,
        restoredFoldersCount: 0,
        renamedItems: [] as Array<{ from: string; to: string }>,
        event: null as ProjectEvent | null,
        restoredFileIds: [] as string[],
      }
    }

    if (enforceStorageQuota && targetFiles.length > 0) {
      const activeBytesRes = await client.query(
        `SELECT COALESCE(SUM(bytes), 0)::BIGINT AS total_bytes
         FROM sandbox_files
         WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL`,
        [project.id],
      )
      const activeUsedBytes = Number(activeBytesRes.rows[0]?.total_bytes ?? 0)
      const restoringBytes = targetFiles.reduce((sum, r) => sum + Number(r.bytes ?? 0), 0)
      if (activeUsedBytes + restoringBytes > maxStorage) {
        throw createProjectStorageQuotaError(activeUsedBytes, maxStorage)
      }
    }

    const activeFilesRes = await client.query(
      `SELECT area, path, filename, mime_type, lifecycle_bucket
       FROM sandbox_files
       WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL`,
      [project.id],
    )
    const activeFoldersRes = await client.query(
      `SELECT lifecycle_bucket, path
       FROM project_folders
       WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL`,
      [project.id],
    )

    const activeSiblingNames = new Map<string, Set<string>>()
    const activeAreaFileNames = new Map<string, Set<string>>()
    const activeFolderLowerPaths = new Set<string>()
    const recordOccupied = (bucket: LifecycleBucket, relPath: string) => {
      const { parentDir, name } = splitParentAndName(relPath)
      const key = `${bucket}::${parentDir.toLowerCase()}`
      let set = activeSiblingNames.get(key)
      if (!set) {
        set = new Set<string>()
        activeSiblingNames.set(key, set)
      }
      set.add(name.toLowerCase())
    }
    const recordAreaFileOccupied = (area: string, relPath: string) => {
      const { parentDir, name } = splitParentAndName(relPath)
      const key = `${area.toLowerCase()}::${parentDir.toLowerCase()}`
      let set = activeAreaFileNames.get(key)
      if (!set) {
        set = new Set<string>()
        activeAreaFileNames.set(key, set)
      }
      set.add(name.toLowerCase())
    }

    for (const r of activeFoldersRes.rows) {
      const b = String(r.lifecycle_bucket) as LifecycleBucket
      const p = String(r.path)
      activeFolderLowerPaths.add(`${b}::${p.toLowerCase()}`)
      recordOccupied(b, p)
    }
    for (const r of activeFilesRes.rows) {
      const rawPath = String(r.path)
      const normPath = normalizePathWithoutAreaPrefix(rawPath)
      recordAreaFileOccupied(String(r.area), rawPath)
      if (normPath !== rawPath) {
        recordAreaFileOccupied(String(r.area), normPath)
      }
      const b = resolveEffectiveBucket({
        area: String(r.area),
        path: rawPath,
        filename: String(r.filename),
        mimeType: String(r.mime_type),
        lifecycleBucket: r.lifecycle_bucket ? String(r.lifecycle_bucket) : null,
      })
      if (!b) continue
      recordOccupied(b, normPath)
    }

    const renamedItems: Array<{ from: string; to: string }> = []
    const folderPrefixRewrites: Array<{
      trashBatchId: string
      bucket: LifecycleBucket
      from: string
      to: string
    }> = []

    const sortedFolders = [...targetFolders].sort((a, b) => {
      const pa = String(a.original_path ?? a.path ?? '')
      const pb = String(b.original_path ?? b.path ?? '')
      return pa.length - pb.length
    })

    for (const fld of sortedFolders) {
      const fldBatch = String(fld.trash_batch_id ?? '')
      const bucket = String(fld.original_bucket ?? fld.lifecycle_bucket ?? 'input') as LifecycleBucket
      const origPath = String(fld.original_path ?? fld.path ?? '')
      let desiredPath = origPath
      for (const rw of folderPrefixRewrites) {
        if (rw.trashBatchId === fldBatch && rw.bucket === bucket && isUnderTrashPath(desiredPath, rw.from)) {
          desiredPath = rw.to + desiredPath.slice(rw.from.length)
          break
        }
      }

      const { parentDir, name } = splitParentAndName(desiredPath)
      const siblings = activeSiblingNames.get(`${bucket}::${parentDir.toLowerCase()}`) ?? new Set<string>()
      const resolvedName = generateUniqueSiblingName(name, siblings, 'restore', true)
      const finalPath = joinRelativePath(parentDir, resolvedName)

      if (finalPath !== desiredPath) {
        renamedItems.push({ from: desiredPath, to: finalPath })
        folderPrefixRewrites.push({ trashBatchId: fldBatch, bucket, from: origPath, to: finalPath })
      }

      await ensureAncestorFoldersTx(client, project, bucket, finalPath, activeFolderLowerPaths)
      await client.query(
        `UPDATE project_folders
         SET lifecycle_bucket = $3,
             path = $4,
             deleted_at = NULL,
             deleted_by = NULL,
             trash_batch_id = NULL,
             original_bucket = NULL,
             original_path = NULL,
             updated_at = NOW()
         WHERE id = $1 AND project_id = $2`,
        [String(fld.id), project.id, bucket, finalPath],
      )
      activeFolderLowerPaths.add(`${bucket}::${finalPath.toLowerCase()}`)
      recordOccupied(bucket, finalPath)
    }

    const restoredFileIds: string[] = []
    let firstFileForEvent: Record<string, unknown> | null = null

    for (const fRow of targetFiles) {
      const fileBatch = String(fRow.trash_batch_id ?? '')
      const bucket = String(fRow.original_bucket ?? 'input') as LifecycleBucket
      const origPath = String(fRow.original_path ?? fRow.path ?? fRow.filename)
      let desiredPath = origPath
      for (const rw of folderPrefixRewrites) {
        if (rw.trashBatchId === fileBatch && rw.bucket === bucket && isUnderTrashPath(desiredPath, rw.from)) {
          desiredPath = rw.to + desiredPath.slice(rw.from.length)
          break
        }
      }

      const fileArea = String(fRow.area)
      const { parentDir, name } = splitParentAndName(desiredPath)
      const bucketSiblings = activeSiblingNames.get(`${bucket}::${parentDir.toLowerCase()}`)
      const areaSiblings = activeAreaFileNames.get(`${fileArea.toLowerCase()}::${parentDir.toLowerCase()}`)
      const siblings = new Set<string>()
      if (bucketSiblings) for (const s of bucketSiblings) siblings.add(s)
      if (areaSiblings) for (const s of areaSiblings) siblings.add(s)
      const resolvedName = generateUniqueSiblingName(name, siblings, 'restore', false)
      const finalPath = joinRelativePath(parentDir, resolvedName)

      if (finalPath !== desiredPath) {
        renamedItems.push({ from: desiredPath, to: finalPath })
      }

      await ensureAncestorFoldersTx(client, project, bucket, finalPath, activeFolderLowerPaths)
      await client.query(
        `UPDATE sandbox_files
         SET lifecycle_bucket = $3,
             path = $4,
             filename = $5,
             deleted_at = NULL,
             deleted_by = NULL,
             trash_batch_id = NULL,
             original_bucket = NULL,
             original_path = NULL,
             updated_at = GREATEST(clock_timestamp(), COALESCE(updated_at, created_at) + INTERVAL '1 millisecond')
         WHERE id = $1 AND project_id = $2`,
        [String(fRow.id), project.id, bucket, finalPath, resolvedName],
      )
      recordOccupied(bucket, finalPath)
      recordAreaFileOccupied(fileArea, finalPath)
      restoredFileIds.push(String(fRow.id))
      if (!firstFileForEvent) firstFileForEvent = { ...fRow, filename: resolvedName }
    }

    await client.query(`UPDATE projects SET updated_at = NOW() WHERE id = $1`, [project.id])

    let event: ProjectEvent | null = null
    if (firstFileForEvent) {
      const appended = await ctx.appendEventTx(
        client,
        project.id,
        { role: 'customer', id: actingSubject },
        {
          kind: 'file_updated',
          fileId: String(firstFileForEvent.id),
          filename: String(firstFileForEvent.filename),
          area: String(firstFileForEvent.area) as SandboxArea,
          summary: `已从最近删除还原 ${restoredFileIds.length} 项文件`,
          operation: 'restored',
          affectedFileIds: restoredFileIds.slice(0, 200),
        } as unknown as ProjectEvent['payload'],
      )
      event = appended.event
    }

    return {
      restoredFilesCount: restoredFileIds.length,
      restoredFoldersCount: sortedFolders.length,
      renamedItems,
      event,
      restoredFileIds,
    }
  })

  if (txRes.event) {
    ctx.notifyProject(projectId, txRes.event)
  }
  if (txRes.restoredFileIds.length > 0) {
    await ctx.notifyArtifactsForFiles?.(projectId, txRes.restoredFileIds, 'restored')
  }

  const trashCount = await getTrashCount(projectId, hideWorkingForCount, retentionDays)
  return {
    restoredFilesCount: txRes.restoredFilesCount,
    restoredFoldersCount: txRes.restoredFoldersCount,
    trashCount,
    renamedItems: txRes.renamedItems,
  }
}

export async function purgeProjectTrash(
  ctx: StoreDomainContext,
  getTrashCount: (projectId: string, hideWorking: boolean, retentionDays: number) => Promise<number>,
  projectId: string,
  expectedAccess: string | ProjectAccessContext,
  rawBody: unknown,
  retentionDays = DEFAULT_TRASH_RETENTION_DAYS,
): Promise<{
  purgedFilesCount: number
  purgedFoldersCount: number
  reclaimedBytes: number
  trashCount: number
}> {
  const body = PurgeTrashRequestSchema.parse(rawBody)
  const project = await ctx.getProjectOrThrow(projectId, expectedAccess)
  const hideWorking = shouldHideWorkingArea(project, expectedAccess)

  const trashedFilesRes = await ctx.pool.query(
    hideWorking
      ? `SELECT * FROM sandbox_files
         WHERE project_id = $1 AND deleted_at IS NOT NULL AND purged_at IS NULL AND area <> 'working'`
      : `SELECT * FROM sandbox_files
         WHERE project_id = $1 AND deleted_at IS NOT NULL AND purged_at IS NULL`,
    [project.id],
  )
  const trashedFoldersRes = await ctx.pool.query(
    hideWorking
      ? `SELECT * FROM project_folders
         WHERE project_id = $1 AND deleted_at IS NOT NULL AND purged_at IS NULL AND area <> 'working'`
      : `SELECT * FROM project_folders
         WHERE project_id = $1 AND deleted_at IS NOT NULL AND purged_at IS NULL`,
    [project.id],
  )

  const { targetFiles, targetFolders } = resolveTargetTrashRows(
    trashedFilesRes.rows,
    trashedFoldersRes.rows,
    { entryIds: body.entryIds, selectAll: body.emptyAll === true },
  )

  const fileIds = targetFiles.map((r) => String(r.id))
  const folderIds = targetFolders.map((r) => String(r.id))

  const filePurge = await safePurgeSandboxFileIds(ctx.pool, ctx.storage, fileIds, project.id)
  if (fileIds.length > 0 && filePurge.purgedFilesCount > 0) {
    await ctx.notifyArtifactsArchivedForFiles?.(project.id, fileIds, 'purged')
  }

  let purgedFoldersCount = 0
  if (folderIds.length > 0) {
    const upd = await ctx.pool.query(
      `UPDATE project_folders
       SET purged_at = NOW(), updated_at = NOW()
       WHERE id = ANY($1::text[]) AND project_id = $2 AND purged_at IS NULL`,
      [folderIds, project.id],
    )
    purgedFoldersCount = upd.rowCount ?? folderIds.length
  }

  const trashCount = await getTrashCount(project.id, hideWorking, retentionDays)
  return {
    purgedFilesCount: filePurge.purgedFilesCount,
    purgedFoldersCount,
    reclaimedBytes: filePurge.reclaimedBytes,
    trashCount,
  }
}
