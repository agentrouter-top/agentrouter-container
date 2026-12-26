// Software-Engineering Folder Reuse Operations (CONTRACT.md §1.5.J):
// 1. Extract folder into a brand-new Project (`copy` vs `migrate` with 7-day trash) via zero-reupload blob copy.
// 2. Promote folder into Personal Space (`keep` vs `convertToMount` read-only mount + 7-day trash) via zero-reupload copyProjectBlobToSpace.
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { SafeRelativePathSchema, type Project, type SandboxArea } from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import type { ContainerStore } from '../../store.ts'
import { writeProjectReadme } from '../personal-space/index.ts'
import {
  DANGEROUS_SPACE_EXTENSIONS,
  DANGEROUS_SPACE_MIMES,
  inferSpaceMimeType,
  shouldHideWorkingArea,
  type ProjectAccessContext,
} from '../shared/types.ts'
import {
  ExtractFolderToProjectRequestSchema,
  PromoteFolderToPersonalRequestSchema,
  bucketToDefaultArea,
  joinRelativePath,
  normalizeFolderPath,
  splitParentAndName,
  type LifecycleBucket,
  type ProjectExternalRef,
} from './tree-crud-schemas.ts'
import {
  isHiddenProjectFile,
  isPinnedReadmeFile,
  normalizePathWithoutAreaPrefix,
  resolveEffectiveBucket,
} from './tree-taxonomy.ts'

function isUnderPath(candidate: string, folder: string): boolean {
  const c = candidate.toLowerCase()
  const f = folder.toLowerCase()
  return c === f || c.startsWith(`${f}/`)
}

function stripFolderPrefix(normPath: string, folderPath: string): string {
  if (normPath.toLowerCase().startsWith(`${folderPath.toLowerCase()}/`)) {
    return normPath.slice(folderPath.length + 1)
  }
  return path.posix.basename(normPath) || normPath
}

export async function extractFolderToProject(
  store: ContainerStore,
  projectId: string,
  expectedAccess: string | ProjectAccessContext,
  actorName: string | undefined,
  rawBody: unknown,
  options: { maxProjectStorageBytes?: number } = {},
): Promise<{
  newProject: Project
  copiedFilesCount: number
  copiedFoldersCount: number
  mode: 'copy' | 'migrate'
  sourceTrashBatchId: string | null
}> {
  const body = ExtractFolderToProjectRequestSchema.parse(rawBody)
  const normFolder = normalizeFolderPath(body.folderPath, false)
  const sourceProject = await store.getProjectOrThrow(projectId, expectedAccess)

  const hideWorking = shouldHideWorkingArea(sourceProject, expectedAccess)
  if (hideWorking && body.bucket === 'process') {
    throw new HttpError(403, 'forbidden_bucket', '当前项目模式下不可拆分过程性材料目录')
  }

  const activeFilesRes = await store.pool.query(
    hideWorking
      ? `SELECT * FROM sandbox_files
         WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL AND area <> 'working'
         ORDER BY created_at ASC`
      : `SELECT * FROM sandbox_files
         WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL
         ORDER BY created_at ASC`,
    [sourceProject.id],
  )
  const activeFoldersRes = await store.pool.query(
    hideWorking
      ? `SELECT * FROM project_folders
         WHERE project_id = $1 AND deleted_at IS NULL AND purged_at IS NULL AND area <> 'working'
         ORDER BY path ASC`
      : `SELECT * FROM project_folders
         WHERE project_id = $1 AND deleted_at IS NULL AND purged_at IS NULL
         ORDER BY path ASC`,
    [sourceProject.id],
  )

  const matchingFiles = activeFilesRes.rows.filter((r) => {
    if (isHiddenProjectFile({ filename: String(r.filename), path: String(r.path), mimeType: String(r.mime_type) })) {
      return false
    }
    if (isPinnedReadmeFile({ filename: String(r.filename), path: String(r.path) })) {
      return false
    }
    const eff = resolveEffectiveBucket({
      area: String(r.area),
      path: String(r.path),
      filename: String(r.filename),
      mimeType: String(r.mime_type),
      lifecycleBucket: r.lifecycle_bucket ? String(r.lifecycle_bucket) : null,
    })
    return eff === body.bucket && isUnderPath(normalizePathWithoutAreaPrefix(String(r.path)), normFolder)
  })

  const matchingSubfolders = activeFoldersRes.rows.filter(
    (r) =>
      String(r.lifecycle_bucket) === body.bucket &&
      isUnderPath(String(r.path), normFolder),
  )

  if (matchingFiles.length === 0 && matchingSubfolders.length === 0) {
    throw new HttpError(404, 'folder_not_found', `Folder not found: ${normFolder}`)
  }

  // 1. Create new project via standard createProject (enforces maxActiveProjectsPerAccount!)
  const created = await store.createProject(
    expectedAccess,
    {
      title: body.newProjectTitle,
      workflowMode: 'direct',
      intakeData: {
        extractedFromProjectId: sourceProject.id,
        extractedFromProjectTitle: sourceProject.title,
        extractedFromFolder: normFolder,
        extractedMode: body.mode,
      },
    },
    actorName,
  )
  const newProject = created.project
  const copiedBlobKeys: string[] = []

  try {
    // 2. Zero-reupload server-side blob copy for every active file under (bucket, normFolder)
    const stagedFiles: Array<{
      id: string
      area: SandboxArea
      bucket: LifecycleBucket
      path: string
      filename: string
      mimeType: string
      bytes: number
      sha256: string
      version: string | null
      versionNum: number
      uploadedBy: 'customer' | 'agent'
      storageRelPath: string
    }> = []

    for (const row of matchingFiles) {
      const newFileId = `fil_${randomUUID().slice(0, 12)}`
      const normSrcPath = normalizePathWithoutAreaPrefix(String(row.path))
      const relPath = SafeRelativePathSchema.parse(stripFolderPrefix(normSrcPath, normFolder))
      const area = String(row.area) as SandboxArea
      const copied = await store.storage.copyProjectFileBlob({
        sourceSubject: sourceProject.subject,
        sourceProjectId: sourceProject.id,
        sourceStorageRelPath: String(row.storage_rel_path),
        expectedSourceSha256: String(row.sha256),
        expectedBytes: Number(row.bytes ?? 0),
        subject: newProject.subject,
        projectId: newProject.id,
        area,
        fileId: newFileId,
        relativePath: relPath,
      })
      if (!copied) {
        throw new HttpError(
          500,
          'blob_copy_failed',
          `Failed to copy source file "${String(row.filename)}" to new project`,
        )
      }
      copiedBlobKeys.push(copied.storageRelPath)
      stagedFiles.push({
        id: newFileId,
        area,
        bucket: body.bucket,
        path: relPath,
        filename: String(row.filename),
        mimeType: String(row.mime_type),
        bytes: copied.bytes,
        sha256: copied.sha256,
        version: row.version ? String(row.version) : null,
        versionNum: 1,
        uploadedBy: row.uploaded_by === 'agent' ? 'agent' : 'customer',
        storageRelPath: copied.storageRelPath,
      })
    }

    // Collect distinct relative subfolders to recreate in new project
    const relativeSubfolderSet = new Set<string>()
    for (const fl of matchingSubfolders) {
      const p = String(fl.path)
      if (p.toLowerCase() === normFolder.toLowerCase()) continue
      const sub = stripFolderPrefix(p, normFolder)
      if (sub) relativeSubfolderSet.add(sub)
    }
    for (const sf of stagedFiles) {
      const { parentDir } = splitParentAndName(sf.path)
      if (parentDir) {
        const segs = parentDir.split('/').filter(Boolean)
        let accum = ''
        for (const seg of segs) {
          accum = accum ? `${accum}/${seg}` : seg
          relativeSubfolderSet.add(accum)
        }
      }
    }

    await withTransaction(store.pool, async (client) => {
      for (const sf of stagedFiles) {
        await client.query(
          `INSERT INTO sandbox_files (
             id, project_id, subject, area, lifecycle_bucket, path, filename, mime_type,
             bytes, sha256, version, version_num, uploaded_by, storage_rel_path, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NOW(), NOW())`,
          [
            sf.id,
            newProject.id,
            newProject.subject,
            sf.area,
            sf.bucket,
            sf.path,
            sf.filename,
            sf.mimeType,
            sf.bytes,
            sf.sha256,
            sf.version,
            sf.versionNum,
            sf.uploadedBy,
            sf.storageRelPath,
          ],
        )
      }
      for (const subPath of relativeSubfolderSet) {
        await client.query(
          `INSERT INTO project_folders (
             id, project_id, subject, area, lifecycle_bucket, path, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())
           ON CONFLICT DO NOTHING`,
          [
            `fld_${randomUUID().slice(0, 12)}`,
            newProject.id,
            newProject.subject,
            bucketToDefaultArea(body.bucket),
            body.bucket,
            subPath,
          ],
        )
      }
      await client.query(`UPDATE projects SET updated_at = NOW() WHERE id = $1`, [newProject.id])
    })

    // 3. Seed starter README.md with provenance link to source project
    const provenanceMd = [
      `# ${newProject.title}`,
      '',
      '> 本工程由已有工程目录拆分创建（零重传服务端复制）。',
      '',
      `- **来源工程**：${sourceProject.title} (\`${sourceProject.id}\`)`,
      `- **来源目录**：\`${normFolder}\``,
      `- **拆分方式**：${body.mode === 'migrate' ? '迁移拆分（原目录已移入来源工程 7 天回收站）' : '保留副本拆分'}`,
      `- **包含文件数**：${stagedFiles.length}`,
      '',
    ].join('\n')

    await writeProjectReadme(store, {
      projectId: newProject.id,
      expectedAccess,
      rawBody: {
        markdown: provenanceMd,
        version: 'v0.1',
        summary: `基于目录「${normFolder}」拆分初始化工程简报`,
        createSnapshot: true,
      },
      createdBy: 'system',
    })

    // 4. If migrate mode, soft-delete original folder in source project under one trashBatchId
    let sourceTrashBatchId: string | null = null
    if (body.mode === 'migrate') {
      const trashed = await store.treeTrash.softDeleteNodes(
        sourceProject.id,
        expectedAccess,
        { items: [{ kind: 'folder', bucket: body.bucket, folderPath: normFolder }] },
        { maxProjectStorageBytes: options.maxProjectStorageBytes },
      )
      sourceTrashBatchId = trashed.trashBatchId
    }

    return {
      newProject,
      copiedFilesCount: stagedFiles.length,
      copiedFoldersCount: relativeSubfolderSet.size,
      mode: body.mode,
      sourceTrashBatchId,
    }
  } catch (err) {
    for (const key of copiedBlobKeys) {
      await store.storage.deleteStoredFile(key).catch(() => {})
    }
    await store.storage.deleteProjectFiles(newProject.subject, newProject.id).catch(() => {})
    await store.pool.query(`DELETE FROM projects WHERE id = $1`, [newProject.id]).catch(() => {})
    throw err
  }
}

export async function promoteFolderToPersonal(
  store: ContainerStore,
  projectId: string,
  expectedAccess: string | ProjectAccessContext,
  rawBody: unknown,
  options: { maxFileBytes?: number; maxProjectStorageBytes?: number } = {},
): Promise<{
  promotedFilesCount: number
  deduplicatedCount: number
  personalFolderPath: string
  externalRef: ProjectExternalRef | null
  sourceTrashBatchId: string | null
}> {
  const body = PromoteFolderToPersonalRequestSchema.parse(rawBody)
  const normFolder = normalizeFolderPath(body.folderPath, false)
  const sourceProject = await store.getProjectOrThrow(projectId, expectedAccess)

  const hideWorking = shouldHideWorkingArea(sourceProject, expectedAccess)
  if (hideWorking && body.bucket === 'process') {
    throw new HttpError(403, 'forbidden_bucket', '当前项目模式下不可沉淀过程性材料目录')
  }

  const activeFilesRes = await store.pool.query(
    hideWorking
      ? `SELECT * FROM sandbox_files
         WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL AND area <> 'working'
         ORDER BY created_at ASC`
      : `SELECT * FROM sandbox_files
         WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL
         ORDER BY created_at ASC`,
    [sourceProject.id],
  )

  const matchingFiles = activeFilesRes.rows.filter((r) => {
    if (isHiddenProjectFile({ filename: String(r.filename), path: String(r.path), mimeType: String(r.mime_type) })) {
      return false
    }
    if (isPinnedReadmeFile({ filename: String(r.filename), path: String(r.path) })) {
      return false
    }
    const eff = resolveEffectiveBucket({
      area: String(r.area),
      path: String(r.path),
      filename: String(r.filename),
      mimeType: String(r.mime_type),
      lifecycleBucket: r.lifecycle_bucket ? String(r.lifecycle_bucket) : null,
    })
    return eff === body.bucket && isUnderPath(normalizePathWithoutAreaPrefix(String(r.path)), normFolder)
  })

  if (matchingFiles.length === 0) {
    throw new HttpError(404, 'folder_not_found', `Folder has no active files to promote: ${normFolder}`)
  }

  const targetPersonalFolder = normalizeFolderPath(
    body.targetPersonalFolder ?? splitParentAndName(normFolder).name,
    false,
  )
  const maxBytes = options.maxFileBytes ?? store.container.bridgePolicy.maxFileBytes
  const ownerSubject = sourceProject.subject

  const existingPsRes = await store.pool.query(
    `SELECT sha256, path, filename FROM space_files
     WHERE scope = 'shared_customer' AND owner_subject = $1`,
    [ownerSubject],
  )
  const existingKeys = new Set(
    existingPsRes.rows.map(
      (r) => `${String(r.sha256).toLowerCase()}::${String(r.path).toLowerCase()}`,
    ),
  )

  const copiedKeys: string[] = []
  let promotedFilesCount = 0
  let deduplicatedCount = 0

  try {
    const rowsToInsert: Array<{
      id: string
      path: string
      filename: string
      mimeType: string
      bytes: number
      sha256: string
      storageRelPath: string
    }> = []

    for (const fRow of matchingFiles) {
      const filename = String(fRow.filename)
      const ext = path.extname(filename).toLowerCase()
      const effectiveMime = inferSpaceMimeType(filename, String(fRow.mime_type))
      const baseMime = effectiveMime.split(';')[0]?.trim().toLowerCase() ?? ''
      if ((ext && DANGEROUS_SPACE_EXTENSIONS.has(ext)) || DANGEROUS_SPACE_MIMES.has(baseMime)) {
        throw new HttpError(
          400,
          'disallowed_file_type',
          `File "${filename}" type is not permitted in Personal Space`,
        )
      }
      const bytes = Number(fRow.bytes ?? 0)
      if (bytes > maxBytes) {
        throw new HttpError(413, 'payload_too_large', `File "${filename}" exceeds maximum allowed size`)
      }

      const normSrcPath = normalizePathWithoutAreaPrefix(String(fRow.path))
      const subRel = stripFolderPrefix(normSrcPath, normFolder)
      const targetPath = joinRelativePath(targetPersonalFolder, subRel)
      const sha = String(fRow.sha256).toLowerCase()
      const dedupKey = `${sha}::${targetPath.toLowerCase()}`

      if (existingKeys.has(dedupKey)) {
        deduplicatedCount += 1
        continue
      }

      const spaceFileId = `spf_${randomUUID().slice(0, 12)}`
      const copied = await store.storage.copyProjectBlobToSpace({
        sourceSubject: sourceProject.subject,
        sourceProjectId: sourceProject.id,
        sourceStorageRelPath: String(fRow.storage_rel_path),
        expectedSourceSha256: sha,
        expectedBytes: bytes,
        scope: 'shared_customer',
        ownerSubject,
        fileId: spaceFileId,
        filename,
      })
      if (!copied) {
        throw new HttpError(500, 'blob_copy_failed', `Failed to copy "${filename}" to Personal Space`)
      }
      copiedKeys.push(copied.storageRelPath)
      existingKeys.add(dedupKey)
      rowsToInsert.push({
        id: spaceFileId,
        path: targetPath,
        filename,
        mimeType: effectiveMime,
        bytes: copied.bytes,
        sha256: copied.sha256,
        storageRelPath: copied.storageRelPath,
      })
      promotedFilesCount += 1
    }

    if (rowsToInsert.length > 0) {
      await withTransaction(store.pool, async (client) => {
        for (const r of rowsToInsert) {
          await client.query(
            `INSERT INTO space_files (
               id, scope, owner_subject, path, filename, mime_type, size_bytes,
               sha256, storage_rel_path, uploaded_by, description, tags, created_at, updated_at
             ) VALUES ($1, 'shared_customer', $2, $3, $4, $5, $6, $7, $8, 'customer', $9, '[]'::jsonb, NOW(), NOW())`,
            [
              r.id,
              ownerSubject,
              r.path,
              r.filename,
              r.mimeType,
              r.bytes,
              r.sha256,
              r.storageRelPath,
              `沉淀自工程「${sourceProject.title}」目录「${normFolder}」`,
            ],
          )
        }
      })
    }

    let externalRef: ProjectExternalRef | null = null
    let sourceTrashBatchId: string | null = null
    if (body.convertToMount) {
      const mounted = await store.externalRefs.createExternalRef(sourceProject.id, expectedAccess, {
        sourceKind: 'personal_space',
        targetType: 'folder',
        sourceFolderPath: targetPersonalFolder,
        displayName: splitParentAndName(targetPersonalFolder).name,
      })
      externalRef = mounted.ref

      const trashed = await store.treeTrash.softDeleteNodes(
        sourceProject.id,
        expectedAccess,
        { items: [{ kind: 'folder', bucket: body.bucket, folderPath: normFolder }] },
        { maxProjectStorageBytes: options.maxProjectStorageBytes },
      )
      sourceTrashBatchId = trashed.trashBatchId
    }

    return {
      promotedFilesCount,
      deduplicatedCount,
      personalFolderPath: targetPersonalFolder,
      externalRef,
      sourceTrashBatchId,
    }
  } catch (err) {
    for (const key of copiedKeys) {
      await store.storage.deleteStoredFile(key).catch(() => {})
    }
    throw err
  }
}
