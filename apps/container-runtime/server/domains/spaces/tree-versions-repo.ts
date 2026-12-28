// Collision Resolution, In-Place Binary/Text Replace, Version History & Non-Destructive Rollback (CONTRACT.md §1.5.F & §1.5.G).
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { ProjectEvent, SandboxArea } from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { mapSandboxFile, toIso } from '../shared/mappers.ts'
import {
  shouldHideWorkingArea,
  type ProjectAccessContext,
  type StoreDomainContext,
} from '../shared/types.ts'
import { isSha256Equal } from './deliverable-versioning.ts'
import { createProjectStorageQuotaError } from './sandbox-files-repo.ts'
import {
  generateUniqueSiblingName,
  joinRelativePath,
  mapSandboxFileVersion,
  splitParentAndName,
  type LifecycleBucket,
  type SandboxFileVersion,
  type SandboxFileWithTreeMeta,
} from './tree-crud-schemas.ts'
import {
  isPinnedReadmeFile,
  normalizePathWithoutAreaPrefix,
  resolveEffectiveBucket,
} from './tree-taxonomy.ts'

function rowEffectiveBucket(row: Record<string, unknown>): LifecycleBucket | null {
  return resolveEffectiveBucket({
    area: String(row.area),
    path: String(row.path),
    filename: String(row.filename),
    mimeType: String(row.mime_type),
    lifecycleBucket: row.lifecycle_bucket ? String(row.lifecycle_bucket) : null,
  })
}

async function getActiveStorageUsedBytes(client: PoolClient, projectId: string): Promise<number> {
  const res = await client.query(
    `SELECT COALESCE(SUM(bytes), 0)::BIGINT AS total_bytes
     FROM sandbox_files
     WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL`,
    [projectId],
  )
  return Number(res.rows[0]?.total_bytes ?? 0)
}

export async function resolveProjectUploadCollision(
  ctx: StoreDomainContext,
  input: {
    projectId: string
    expectedAccess: string | ProjectAccessContext
    relativePath: string
    filename: string
    mimeType: string
    area: SandboxArea
    explicitBucket?: LifecycleBucket
    collisionMode: 'ask' | 'replace' | 'copy'
  },
): Promise<
  | {
      action: 'create'
      relativePath: string
      filename: string
      lifecycleBucket: LifecycleBucket | null
    }
  | { action: 'replace'; existingFileId: string; lifecycleBucket: LifecycleBucket | null }
> {
  const project = await ctx.getProjectOrThrow(input.projectId, input.expectedAccess)
  const hideWorking = shouldHideWorkingArea(project, input.expectedAccess)
  if (hideWorking && input.explicitBucket === 'process') {
    throw new HttpError(403, 'forbidden_bucket', '当前项目模式下不可上传至过程性材料目录')
  }
  if (isPinnedReadmeFile({ filename: input.filename, path: input.relativePath })) {
    throw new HttpError(
      400,
      'cannot_replace_readme',
      '工程主简报 README.md 受保护，请使用简报编辑入口更新',
    )
  }

  const effBucket =
    input.explicitBucket ??
    resolveEffectiveBucket({
      area: input.area,
      path: input.relativePath,
      filename: input.filename,
      mimeType: input.mimeType,
    })

  const normTargetPath = normalizePathWithoutAreaPrefix(input.relativePath)
  const { rows } = await ctx.pool.query(
    hideWorking
      ? `SELECT * FROM sandbox_files
         WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL AND area <> 'working'
         ORDER BY created_at DESC`
      : `SELECT * FROM sandbox_files
         WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL
         ORDER BY created_at DESC`,
    [project.id],
  )

  const colliding = rows.find((r) => {
    if (effBucket && rowEffectiveBucket(r) !== effBucket) return false
    return (
      normalizePathWithoutAreaPrefix(String(r.path)).toLowerCase() === normTargetPath.toLowerCase()
    )
  })

  if (!colliding) {
    return {
      action: 'create',
      relativePath: input.relativePath,
      filename: input.filename,
      lifecycleBucket: input.explicitBucket ?? null,
    }
  }

  if (colliding && isPinnedReadmeFile({ filename: String(colliding.filename), path: String(colliding.path) })) {
    throw new HttpError(
      400,
      'cannot_replace_readme',
      '工程主简报 README.md 受保护，请使用简报编辑入口更新',
    )
  }

  if (input.collisionMode === 'ask') {
    throw new HttpError(409, 'filename_collision', '目标目录已存在同名文件', {
      existingFile: {
        id: String(colliding.id),
        filename: String(colliding.filename),
        version: colliding.version
          ? String(colliding.version)
          : `v${Number(colliding.version_num ?? 1)}`,
        versionNum: Number(colliding.version_num ?? 1),
        bytes: Number(colliding.bytes ?? 0),
        updatedAt: toIso(colliding.updated_at ?? colliding.created_at),
      },
    })
  }

  if (input.collisionMode === 'replace') {
    return {
      action: 'replace',
      existingFileId: String(colliding.id),
      lifecycleBucket: input.explicitBucket ?? null,
    }
  }

  const { parentDir, name } = splitParentAndName(normTargetPath)
  const siblingNames = new Set<string>()
  for (const r of rows) {
    if (effBucket && rowEffectiveBucket(r) !== effBucket) continue
    const parts = splitParentAndName(normalizePathWithoutAreaPrefix(String(r.path)))
    if (parts.parentDir.toLowerCase() === parentDir.toLowerCase()) {
      siblingNames.add(parts.name.toLowerCase())
    }
  }
  const nextFilename = generateUniqueSiblingName(name, siblingNames, 'copy', false)
  const nextRelPath = joinRelativePath(parentDir, nextFilename)
  return {
    action: 'create',
    relativePath: nextRelPath,
    filename: nextFilename,
    lifecycleBucket: input.explicitBucket ?? null,
  }
}

export async function replaceProjectFileStream(
  ctx: StoreDomainContext,
  input: {
    projectId: string
    fileId: string
    expectedAccess: string | ProjectAccessContext
    filename?: string
    mimeType?: string
    expectedSha256?: string
    versionNote?: string
    stream: AsyncIterable<Buffer | Uint8Array | string>
    maxFileBytes: number
    maxProjectStorageBytes?: number
    declaredBytes?: number
  },
): Promise<{
  file: SandboxFileWithTreeMeta
  previousVersion: SandboxFileVersion | null
  versionCount: number
  unchanged?: boolean
}> {
  if (input.declaredBytes !== undefined && input.declaredBytes > input.maxFileBytes) {
    throw new HttpError(
      413,
      'payload_too_large',
      `Request body exceeds maximum size (${input.maxFileBytes} bytes)`,
    )
  }

  const project = await ctx.getProjectOrThrow(input.projectId, input.expectedAccess)
  const actingSubject = ctx.requireProjectAccess(project, input.expectedAccess)
  const hideWorking = shouldHideWorkingArea(project, input.expectedAccess)

  const preFileRes = await ctx.pool.query(
    `SELECT * FROM sandbox_files
     WHERE id = $1 AND project_id = $2 AND purged_at IS NULL AND deleted_at IS NULL`,
    [input.fileId, project.id],
  )
  const preRow = preFileRes.rows[0]
  if (!preRow || (hideWorking && String(preRow.area) === 'working')) {
    throw new HttpError(404, 'file_not_found', `Sandbox file not found: ${input.fileId}`)
  }
  if (isPinnedReadmeFile({ filename: String(preRow.filename), path: String(preRow.path) })) {
    throw new HttpError(
      400,
      'cannot_replace_readme',
      '工程主简报 README.md 受保护，请使用简报编辑入口更新',
    )
  }
  if (project.status === 'cancelled' || project.status === 'completed') {
    throw new HttpError(409, 'project_closed', `Project ${project.id} is ${project.status}`)
  }

  const maxStorage = Number(input.maxProjectStorageBytes ?? 0)
  const enforceStorageQuota = Number.isFinite(maxStorage) && maxStorage > 0
  let preUsedBytes = 0
  const preCurBytes = Number(preRow.bytes ?? 0)
  if (enforceStorageQuota) {
    const uRes = await ctx.pool.query(
      `SELECT COALESCE(SUM(bytes), 0)::BIGINT AS total_bytes
       FROM sandbox_files
       WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL`,
      [project.id],
    )
    preUsedBytes = Number(uRes.rows[0]?.total_bytes ?? 0)
    const effectivePreUsed = Math.max(0, preUsedBytes - preCurBytes)
    const incoming = input.declaredBytes !== undefined ? Math.max(0, input.declaredBytes) : 0
    if (
      (input.declaredBytes === undefined && effectivePreUsed >= maxStorage) ||
      (input.declaredBytes !== undefined && effectivePreUsed + incoming > maxStorage)
    ) {
      throw createProjectStorageQuotaError(preUsedBytes, maxStorage)
    }
  }

  const preVersionNum = Number(preRow.version_num ?? 1)
  const area = String(preRow.area) as SandboxArea
  const relPath = String(preRow.path)
  const effectiveMime = input.mimeType?.trim() || String(preRow.mime_type)
  const remainingBytes = enforceStorageQuota
    ? Math.max(0, maxStorage - Math.max(0, preUsedBytes - preCurBytes))
    : undefined

  const stored = await ctx.storage.writeProjectFileFromStream({
    subject: project.subject,
    projectId: project.id,
    area,
    fileId: `${input.fileId}_v${preVersionNum + 1}_${randomUUID().slice(0, 8)}`,
    relativePath: relPath,
    stream: input.stream,
    maxBytes: input.maxFileBytes,
    maxRemainingProjectBytes: remainingBytes,
    createQuotaError: enforceStorageQuota
      ? () => createProjectStorageQuotaError(preUsedBytes, maxStorage)
      : undefined,
    expectedSha256: input.expectedSha256,
    contentType: effectiveMime,
  })

  try {
    const txRes = await withTransaction(ctx.pool, async (client) => {
      const projLock = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        project.id,
      ])
      if (!projLock.rows[0] || projLock.rows[0].purged_at) {
        throw new HttpError(409, 'project_purged', `Project ${project.id} has been purged`)
      }

      const curRes = await client.query(
        `SELECT * FROM sandbox_files
         WHERE id = $1 AND project_id = $2 AND purged_at IS NULL AND deleted_at IS NULL
         FOR UPDATE`,
        [input.fileId, project.id],
      )
      const cur = curRes.rows[0]
      if (!cur) {
        throw new HttpError(404, 'file_not_found', `Sandbox file not found: ${input.fileId}`)
      }

      // Same-sha256 no-op guard (sig_0262b96db149): byte-identical replacement MUST NOT
      // bump version_num, MUST NOT create a duplicate version snapshot, and MUST NOT emit file_updated!
      if (isSha256Equal(stored.sha256, String(cur.sha256))) {
        const cntRes = await client.query(
          `SELECT COUNT(*)::int AS cnt FROM sandbox_file_versions WHERE file_id = $1`,
          [input.fileId],
        )
        const versionCount = 1 + Number(cntRes.rows[0]?.cnt ?? 0)
        const effBucket = rowEffectiveBucket(cur)
        return {
          file: {
            ...(mapSandboxFile(cur) as SandboxFileWithTreeMeta),
            lifecycleBucket: effBucket,
            versionNum: Number(cur.version_num ?? 1),
            versionCount,
            updatedAt: toIso(cur.updated_at ?? cur.created_at),
          },
          previousVersion: null as SandboxFileVersion | null,
          versionCount,
          unchanged: true,
          event: null as ProjectEvent | null,
          cleanupNewBlob: true,
        }
      }

      if (enforceStorageQuota) {
        const used = await getActiveStorageUsedBytes(client, project.id)
        const projected = Math.max(0, used - Number(cur.bytes ?? 0)) + stored.bytes
        if (projected > maxStorage) {
          throw createProjectStorageQuotaError(used, maxStorage)
        }
      }

      const curVerNum = Number(cur.version_num ?? 1)
      const curVerLabel = cur.version ? String(cur.version) : `v${curVerNum}`
      const nextVerNum = curVerNum + 1
      const nextVerLabel = `v${nextVerNum}`

      const verIns = await client.query(
        `INSERT INTO sandbox_file_versions (
           id, file_id, project_id, version_num, version_label,
           filename, path, mime_type, bytes, sha256, storage_rel_path,
           note, created_by, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT (file_id, version_num)
         DO UPDATE SET note = COALESCE(EXCLUDED.note, sandbox_file_versions.note)
         RETURNING *`,
        [
          `sfv_${randomUUID().slice(0, 12)}`,
          String(cur.id),
          project.id,
          curVerNum,
          curVerLabel,
          String(cur.filename),
          String(cur.path),
          String(cur.mime_type),
          Number(cur.bytes ?? 0),
          String(cur.sha256),
          String(cur.storage_rel_path),
          input.versionNote?.trim() || null,
          String(cur.uploaded_by ?? 'customer'),
          cur.updated_at ?? cur.created_at ?? new Date(),
        ],
      )

      const updRes = await client.query(
        `UPDATE sandbox_files
         SET mime_type = $3,
             bytes = $4,
             sha256 = $5,
             storage_rel_path = $6,
             version = $7,
             version_num = $8,
             updated_at = GREATEST(clock_timestamp(), COALESCE(updated_at, created_at) + INTERVAL '1 millisecond')
         WHERE id = $1 AND project_id = $2
         RETURNING *`,
        [
          input.fileId,
          project.id,
          effectiveMime,
          stored.bytes,
          stored.sha256,
          stored.storageRelPath,
          nextVerLabel,
          nextVerNum,
        ],
      )
      await client.query(`UPDATE projects SET updated_at = NOW() WHERE id = $1`, [project.id])
      const artifactTouched =
        (await ctx.touchArtifactsForFileVersionTx?.(client, project.id, input.fileId)) ?? false

      const cntRes = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM sandbox_file_versions WHERE file_id = $1`,
        [input.fileId],
      )
      const versionCount = 1 + Number(cntRes.rows[0]?.cnt ?? 1)
      const updatedRow = updRes.rows[0]!
      const effBucket = rowEffectiveBucket(updatedRow)

      const appended = await ctx.appendEventTx(
        client,
        project.id,
        { role: 'customer', id: actingSubject },
        {
          kind: 'file_updated',
          fileId: input.fileId,
          filename: String(updatedRow.filename),
          area,
          previousVersion: curVerLabel,
          version: nextVerLabel,
          versionNum: nextVerNum,
          operation: 'replaced',
          ...(effBucket ? { lifecycleBucket: effBucket } : {}),
          summary: input.versionNote?.trim() || '客户替换更新文件',
          affectedFileIds: [input.fileId],
        } as unknown as ProjectEvent['payload'],
      )

      return {
        file: {
          ...(mapSandboxFile(updatedRow) as SandboxFileWithTreeMeta),
          lifecycleBucket: effBucket,
          versionNum: nextVerNum,
          versionCount,
          updatedAt: toIso(updatedRow.updated_at ?? updatedRow.created_at),
        },
        previousVersion: mapSandboxFileVersion(verIns.rows[0]!) as SandboxFileVersion | null,
        versionCount,
        unchanged: false,
        event: appended.event as ProjectEvent | null,
        cleanupNewBlob: false,
        artifactTouched,
      }
    })

    if (txRes.cleanupNewBlob) {
      await ctx.storage.deleteStoredFile(stored.storageRelPath).catch(() => {})
    }
    if (txRes.event) {
      ctx.notifyProject(project.id, txRes.event)
    }
    if ('artifactTouched' in txRes && txRes.artifactTouched) {
      await ctx.notifyArtifactsForFiles?.(project.id, [input.fileId], 'version_bumped')
    }
    return {
      file: txRes.file,
      previousVersion: txRes.previousVersion,
      versionCount: txRes.versionCount,
      ...(txRes.unchanged ? { unchanged: true } : {}),
    }
  } catch (err) {
    await ctx.storage.deleteStoredFile(stored.storageRelPath).catch(() => {})
    throw err
  }
}

export async function listProjectFileVersions(
  ctx: StoreDomainContext,
  projectId: string,
  fileId: string,
  expectedAccess: string | ProjectAccessContext,
): Promise<{
  fileId: string
  currentVersionNum: number
  versions: SandboxFileVersion[]
}> {
  const project = await ctx.getProjectOrThrow(projectId, expectedAccess)
  const hideWorking = shouldHideWorkingArea(project, expectedAccess)

  const fileRes = await ctx.pool.query(
    `SELECT * FROM sandbox_files
     WHERE id = $1 AND project_id = $2 AND purged_at IS NULL AND deleted_at IS NULL`,
    [fileId, project.id],
  )
  const row = fileRes.rows[0]
  if (!row || (hideWorking && String(row.area) === 'working')) {
    throw new HttpError(404, 'file_not_found', `Sandbox file not found: ${fileId}`)
  }

  const histRes = await ctx.pool.query(
    `SELECT * FROM sandbox_file_versions
     WHERE file_id = $1 AND project_id = $2
     ORDER BY version_num DESC`,
    [fileId, project.id],
  )

  const currentVersionNum = Number(row.version_num ?? 1)
  const currentEntry: SandboxFileVersion = {
    id: 'current',
    fileId,
    projectId: project.id,
    versionNum: currentVersionNum,
    versionLabel: row.version ? String(row.version) : `v${currentVersionNum}`,
    filename: String(row.filename),
    path: String(row.path),
    mimeType: String(row.mime_type),
    bytes: Number(row.bytes ?? 0),
    sha256: String(row.sha256),
    note: null,
    createdBy: String(row.uploaded_by ?? 'customer'),
    createdAt: toIso(row.updated_at ?? row.created_at),
    isCurrent: true,
  }

  return {
    fileId,
    currentVersionNum,
    versions: [currentEntry, ...histRes.rows.map(mapSandboxFileVersion)],
  }
}

export async function rollbackProjectFileVersion(
  ctx: StoreDomainContext,
  projectId: string,
  fileId: string,
  versionId: string,
  expectedAccess: string | ProjectAccessContext,
  options: { maxProjectStorageBytes?: number } = {},
): Promise<{
  file: SandboxFileWithTreeMeta
  restoredFromVersionNum: number
  newVersionNum: number
  unchanged?: boolean
}> {
  const project = await ctx.getProjectOrThrow(projectId, expectedAccess)
  const actingSubject = ctx.requireProjectAccess(project, expectedAccess)
  const hideWorking = shouldHideWorkingArea(project, expectedAccess)

  if (project.status === 'cancelled' || project.status === 'completed') {
    throw new HttpError(409, 'project_closed', `Project ${project.id} is ${project.status}`)
  }

  const fileRes = await ctx.pool.query(
    `SELECT * FROM sandbox_files
     WHERE id = $1 AND project_id = $2 AND purged_at IS NULL AND deleted_at IS NULL`,
    [fileId, project.id],
  )
  const preFile = fileRes.rows[0]
  if (!preFile || (hideWorking && String(preFile.area) === 'working')) {
    throw new HttpError(404, 'file_not_found', `Sandbox file not found: ${fileId}`)
  }
  if (isPinnedReadmeFile({ filename: String(preFile.filename), path: String(preFile.path) })) {
    throw new HttpError(
      400,
      'cannot_replace_readme',
      '工程主简报 README.md 受保护，请使用简报版本入口管理',
    )
  }

  const verRes = await ctx.pool.query(
    `SELECT * FROM sandbox_file_versions
     WHERE id = $1 AND file_id = $2 AND project_id = $3`,
    [versionId, fileId, project.id],
  )
  const targetVer = verRes.rows[0]
  if (!targetVer) {
    throw new HttpError(404, 'version_not_found', `File version not found: ${versionId}`)
  }

  const maxStorage = Number(options.maxProjectStorageBytes ?? 0)
  const enforceStorageQuota = Number.isFinite(maxStorage) && maxStorage > 0
  if (enforceStorageQuota) {
    const uRes = await ctx.pool.query(
      `SELECT COALESCE(SUM(bytes), 0)::BIGINT AS total_bytes
       FROM sandbox_files
       WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL`,
      [project.id],
    )
    const preUsedBytes = Number(uRes.rows[0]?.total_bytes ?? 0)
    const projectedBytes =
      Math.max(0, preUsedBytes - Number(preFile.bytes ?? 0)) + Number(targetVer.bytes ?? 0)
    if (projectedBytes > maxStorage) {
      throw createProjectStorageQuotaError(preUsedBytes, maxStorage)
    }
  }

  const nextVerHint = Number(preFile.version_num ?? 1) + 1
  const area = String(preFile.area) as SandboxArea
  const copied = await ctx.storage.copyProjectFileBlob({
    sourceStorageRelPath: String(targetVer.storage_rel_path),
    expectedSourceSha256: String(targetVer.sha256),
    expectedBytes: Number(targetVer.bytes ?? 0),
    sourceSubject: project.subject,
    sourceProjectId: project.id,
    subject: project.subject,
    projectId: project.id,
    area,
    fileId: `${fileId}_v${nextVerHint}_${randomUUID().slice(0, 8)}`,
    relativePath: String(preFile.path),
  })
  if (!copied) {
    throw new HttpError(410, 'version_blob_unavailable', '历史版本内容已不可用，无法执行回滚')
  }

  try {
    const txRes = await withTransaction(ctx.pool, async (client) => {
      await client.query(`SELECT id FROM projects WHERE id = $1 FOR UPDATE`, [project.id])
      const curRes = await client.query(
        `SELECT * FROM sandbox_files
         WHERE id = $1 AND project_id = $2 AND purged_at IS NULL AND deleted_at IS NULL
         FOR UPDATE`,
        [fileId, project.id],
      )
      const cur = curRes.rows[0]
      if (!cur) {
        throw new HttpError(404, 'file_not_found', `Sandbox file not found: ${fileId}`)
      }
      const curVerNum = Number(cur.version_num ?? 1)
      if (
        isSha256Equal(copied.sha256, String(cur.sha256)) &&
        String(targetVer.mime_type) === String(cur.mime_type)
      ) {
        const cntRes = await client.query(
          `SELECT COUNT(*)::int AS cnt FROM sandbox_file_versions WHERE file_id = $1`,
          [fileId],
        )
        const versionCount = 1 + Number(cntRes.rows[0]?.cnt ?? 0)
        return {
          file: {
            ...(mapSandboxFile(cur) as SandboxFileWithTreeMeta),
            lifecycleBucket: rowEffectiveBucket(cur),
            versionNum: curVerNum,
            versionCount,
            updatedAt: toIso(cur.updated_at ?? cur.created_at),
          },
          restoredFromVersionNum: Number(targetVer.version_num ?? 1),
          newVersionNum: curVerNum,
          unchanged: true,
          event: null as ProjectEvent | null,
          cleanupNewBlob: true,
        }
      }
      if (enforceStorageQuota) {
        const usedBytes = await getActiveStorageUsedBytes(client, project.id)
        const projectedBytes = Math.max(0, usedBytes - Number(cur.bytes ?? 0)) + copied.bytes
        if (projectedBytes > maxStorage) {
          throw createProjectStorageQuotaError(usedBytes, maxStorage)
        }
      }

      const curVerLabel = cur.version ? String(cur.version) : `v${curVerNum}`
      const newVerNum = curVerNum + 1
      const newVerLabel = `v${newVerNum}`

      await client.query(
        `INSERT INTO sandbox_file_versions (
           id, file_id, project_id, version_num, version_label,
           filename, path, mime_type, bytes, sha256, storage_rel_path,
           note, created_by, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT (file_id, version_num) DO NOTHING`,
        [
          `sfv_${randomUUID().slice(0, 12)}`,
          String(cur.id),
          project.id,
          curVerNum,
          curVerLabel,
          String(cur.filename),
          String(cur.path),
          String(cur.mime_type),
          Number(cur.bytes ?? 0),
          String(cur.sha256),
          String(cur.storage_rel_path),
          null,
          String(cur.uploaded_by ?? 'customer'),
          cur.updated_at ?? cur.created_at ?? new Date(),
        ],
      )

      const updRes = await client.query(
        `UPDATE sandbox_files
         SET mime_type = $3,
             bytes = $4,
             sha256 = $5,
             storage_rel_path = $6,
             version = $7,
             version_num = $8,
             updated_at = GREATEST(clock_timestamp(), COALESCE(updated_at, created_at) + INTERVAL '1 millisecond')
         WHERE id = $1 AND project_id = $2
         RETURNING *`,
        [
          fileId,
          project.id,
          String(targetVer.mime_type),
          copied.bytes,
          copied.sha256,
          copied.storageRelPath,
          newVerLabel,
          newVerNum,
        ],
      )
      await client.query(`UPDATE projects SET updated_at = NOW() WHERE id = $1`, [project.id])
      const artifactTouched =
        (await ctx.touchArtifactsForFileVersionTx?.(client, project.id, fileId)) ?? false

      const cntRes = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM sandbox_file_versions WHERE file_id = $1`,
        [fileId],
      )
      const versionCount = 1 + Number(cntRes.rows[0]?.cnt ?? 1)
      const updatedRow = updRes.rows[0]!
      const effBucket = rowEffectiveBucket(updatedRow)

      const appended = await ctx.appendEventTx(
        client,
        project.id,
        { role: 'customer', id: actingSubject },
        {
          kind: 'file_updated',
          fileId,
          filename: String(updatedRow.filename),
          area,
          previousVersion: curVerLabel,
          version: newVerLabel,
          versionNum: newVerNum,
          operation: 'rolled_back',
          ...(effBucket ? { lifecycleBucket: effBucket } : {}),
          summary: `已回滚至 ${String(targetVer.version_label)}（新版本 ${newVerLabel}）`,
          affectedFileIds: [fileId],
        } as unknown as ProjectEvent['payload'],
      )

      return {
        file: {
          ...(mapSandboxFile(updatedRow) as SandboxFileWithTreeMeta),
          lifecycleBucket: effBucket,
          versionNum: newVerNum,
          versionCount,
          updatedAt: toIso(updatedRow.updated_at ?? updatedRow.created_at),
        },
        restoredFromVersionNum: Number(targetVer.version_num ?? 1),
        newVersionNum: newVerNum,
        unchanged: false,
        event: appended.event as ProjectEvent | null,
        cleanupNewBlob: false,
        artifactTouched,
      }
    })

    if (txRes.cleanupNewBlob) {
      await ctx.storage.deleteStoredFile(copied.storageRelPath).catch(() => {})
    }
    if (txRes.event) {
      ctx.notifyProject(project.id, txRes.event)
    }
    if ('artifactTouched' in txRes && txRes.artifactTouched) {
      await ctx.notifyArtifactsForFiles?.(project.id, [fileId], 'version_bumped')
    }
    return {
      file: txRes.file,
      restoredFromVersionNum: txRes.restoredFromVersionNum,
      newVersionNum: txRes.newVersionNum,
      ...(txRes.unchanged ? { unchanged: true } : {}),
    }
  } catch (err) {
    await ctx.storage.deleteStoredFile(copied.storageRelPath).catch(() => {})
    throw err
  }
}
