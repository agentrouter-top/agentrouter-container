// Read-Only External Mounts Repository (`project_external_refs`, CONTRACT.md §1.5.I & §3.2).
// Zero blob duplication: resolves live pointers to same-tenant Personal Space or sibling Projects.
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import {
  SafeRelativePathSchema,
  type Project,
  type ProjectEvent,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { toIso } from '../shared/mappers.ts'
import {
  shouldHideWorkingArea,
  type ProjectAccessContext,
  type StoreDomainContext,
} from '../shared/types.ts'
import {
  attachSourceProjectFilesOp,
  type AttachSourceProjectFilesResult,
} from './external-refs-attach.ts'
import {
  queryExternalRefCatalog,
  type ExternalRefCatalogResponse,
} from './external-refs-catalog.ts'
import {
  CreateExternalRefRequestSchema,
  normalizeFolderPath,
  splitParentAndName,
  type BridgeExternalRefFileDescriptor,
  type ProjectExternalRef,
} from './tree-crud-schemas.ts'
import { isHiddenProjectFile, normalizePathWithoutAreaPrefix } from './tree-taxonomy.ts'

export type { AttachSourceProjectFilesResult, ExternalRefCatalogResponse }

export interface ResolvedExternalRefFileMeta {
  id: string
  filename: string
  path: string
  relPathInMount: string
  mimeType: string
  bytes: number
  sha256: string
  storageRelPath: string
  sourceKind: 'personal_space' | 'project'
  sourceProjectId: string | null
  updatedAt: string
}

function isUnderPath(candidate: string, folder: string): boolean {
  const c = candidate.toLowerCase()
  const f = folder.toLowerCase()
  return c === f || c.startsWith(`${f}/`)
}

function relativeSubpath(fullPath: string, folderPrefix: string): string {
  const cleanFull = fullPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  const cleanPrefix = folderPrefix.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (cleanFull.toLowerCase().startsWith(`${cleanPrefix.toLowerCase()}/`)) {
    return cleanFull.slice(cleanPrefix.length + 1)
  }
  return path.posix.basename(cleanFull) || cleanFull
}

export class ExternalRefsDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  private async resolveRefFilesInternal(
    refRow: Record<string, unknown>,
    options: { hideWorkingForCustomer?: boolean; expectedAccess?: string | ProjectAccessContext } = {},
  ): Promise<{
    stale: boolean
    sourceProjectTitle: string | null
    sourcePath: string | null
    mimeType: string | null
    bytes: number
    files: ResolvedExternalRefFileMeta[]
  }> {
    const ownerSubject = String(refRow.owner_subject)
    const sourceKind = String(refRow.source_kind) as 'personal_space' | 'project'
    const targetType = String(refRow.target_type) as 'file' | 'folder'
    const sourceProjectId = refRow.source_project_id ? String(refRow.source_project_id) : null
    const sourceFileId = refRow.source_file_id ? String(refRow.source_file_id) : null
    const sourceFolderPath = refRow.source_folder_path ? String(refRow.source_folder_path) : null

    if (sourceKind === 'personal_space') {
      if (targetType === 'file') {
        if (!sourceFileId) {
          return { stale: true, sourceProjectTitle: null, sourcePath: null, mimeType: null, bytes: 0, files: [] }
        }
        const { rows } = await this.ctx.pool.query(
          `SELECT * FROM space_files
           WHERE id = $1 AND scope = 'shared_customer' AND owner_subject = $2`,
          [sourceFileId, ownerSubject],
        )
        const r = rows[0]
        if (!r) {
          return { stale: true, sourceProjectTitle: null, sourcePath: null, mimeType: null, bytes: 0, files: [] }
        }
        const item: ResolvedExternalRefFileMeta = {
          id: String(r.id),
          filename: String(r.filename),
          path: String(r.path),
          relPathInMount: String(r.filename),
          mimeType: String(r.mime_type),
          bytes: Number(r.size_bytes ?? 0),
          sha256: String(r.sha256),
          storageRelPath: String(r.storage_rel_path),
          sourceKind: 'personal_space',
          sourceProjectId: null,
          updatedAt: toIso(r.updated_at ?? r.created_at),
        }
        return {
          stale: false,
          sourceProjectTitle: null,
          sourcePath: item.path,
          mimeType: item.mimeType,
          bytes: item.bytes,
          files: [item],
        }
      }

      if (!sourceFolderPath) {
        return { stale: true, sourceProjectTitle: null, sourcePath: null, mimeType: null, bytes: 0, files: [] }
      }
      const { rows } = await this.ctx.pool.query(
        `SELECT * FROM space_files
         WHERE scope = 'shared_customer' AND owner_subject = $1
         ORDER BY path ASC, created_at ASC`,
        [ownerSubject],
      )
      const files: ResolvedExternalRefFileMeta[] = []
      let totalBytes = 0
      for (const r of rows) {
        const p = String(r.path ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
        if (!isUnderPath(p, sourceFolderPath)) continue
        const bytes = Number(r.size_bytes ?? 0)
        totalBytes += bytes
        files.push({
          id: String(r.id),
          filename: String(r.filename),
          path: p,
          relPathInMount: relativeSubpath(p, sourceFolderPath),
          mimeType: String(r.mime_type),
          bytes,
          sha256: String(r.sha256),
          storageRelPath: String(r.storage_rel_path),
          sourceKind: 'personal_space',
          sourceProjectId: null,
          updatedAt: toIso(r.updated_at ?? r.created_at),
        })
      }
      return {
        stale: files.length === 0,
        sourceProjectTitle: null,
        sourcePath: sourceFolderPath,
        mimeType: null,
        bytes: totalBytes,
        files,
      }
    }

    if (!sourceProjectId) {
      return { stale: true, sourceProjectTitle: null, sourcePath: null, mimeType: null, bytes: 0, files: [] }
    }
    const projRes = await this.ctx.pool.query(
      `SELECT * FROM projects WHERE id = $1 AND subject = $2 AND purged_at IS NULL`,
      [sourceProjectId, ownerSubject],
    )
    const srcProjRow = projRes.rows[0]
    if (!srcProjRow) {
      return { stale: true, sourceProjectTitle: null, sourcePath: null, mimeType: null, bytes: 0, files: [] }
    }
    const srcProj = this.ctx.mapProjectRow(srcProjRow)
    const hideSrcWorking =
      Boolean(options.hideWorkingForCustomer) &&
      shouldHideWorkingArea(srcProj, options.expectedAccess)

    if (targetType === 'file') {
      if (!sourceFileId) {
        return { stale: true, sourceProjectTitle: srcProj.title, sourcePath: null, mimeType: null, bytes: 0, files: [] }
      }
      const fRes = await this.ctx.pool.query(
        `SELECT * FROM sandbox_files
         WHERE id = $1 AND project_id = $2 AND purged_at IS NULL AND deleted_at IS NULL`,
        [sourceFileId, sourceProjectId],
      )
      const r = fRes.rows[0]
      if (!r || (hideSrcWorking && String(r.area) === 'working')) {
        return { stale: true, sourceProjectTitle: srcProj.title, sourcePath: null, mimeType: null, bytes: 0, files: [] }
      }
      const item: ResolvedExternalRefFileMeta = {
        id: String(r.id),
        filename: String(r.filename),
        path: String(r.path),
        relPathInMount: String(r.filename),
        mimeType: String(r.mime_type),
        bytes: Number(r.bytes ?? 0),
        sha256: String(r.sha256),
        storageRelPath: String(r.storage_rel_path),
        sourceKind: 'project',
        sourceProjectId,
        updatedAt: toIso(r.updated_at ?? r.created_at),
      }
      return {
        stale: false,
        sourceProjectTitle: srcProj.title,
        sourcePath: item.path,
        mimeType: item.mimeType,
        bytes: item.bytes,
        files: [item],
      }
    }

    if (!sourceFolderPath) {
      return { stale: true, sourceProjectTitle: srcProj.title, sourcePath: null, mimeType: null, bytes: 0, files: [] }
    }
    const fRes = await this.ctx.pool.query(
      hideSrcWorking
        ? `SELECT * FROM sandbox_files
           WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL AND area <> 'working'
           ORDER BY path ASC, created_at ASC`
        : `SELECT * FROM sandbox_files
           WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL
           ORDER BY path ASC, created_at ASC`,
      [sourceProjectId],
    )
    const fldRes = await this.ctx.pool.query(
      hideSrcWorking
        ? `SELECT id FROM project_folders
           WHERE project_id = $1 AND deleted_at IS NULL AND purged_at IS NULL
             AND area <> 'working' AND LOWER(path) = LOWER($2)
           LIMIT 1`
        : `SELECT id FROM project_folders
           WHERE project_id = $1 AND deleted_at IS NULL AND purged_at IS NULL
             AND LOWER(path) = LOWER($2)
           LIMIT 1`,
      [sourceProjectId, sourceFolderPath],
    )

    const files: ResolvedExternalRefFileMeta[] = []
    let totalBytes = 0
    for (const r of fRes.rows) {
      if (
        isHiddenProjectFile({
          filename: String(r.filename),
          path: String(r.path),
          mimeType: String(r.mime_type),
        })
      ) {
        continue
      }
      const normP = normalizePathWithoutAreaPrefix(String(r.path))
      if (!isUnderPath(normP, sourceFolderPath)) continue
      const bytes = Number(r.bytes ?? 0)
      totalBytes += bytes
      files.push({
        id: String(r.id),
        filename: String(r.filename),
        path: normP,
        relPathInMount: relativeSubpath(normP, sourceFolderPath),
        mimeType: String(r.mime_type),
        bytes,
        sha256: String(r.sha256),
        storageRelPath: String(r.storage_rel_path),
        sourceKind: 'project',
        sourceProjectId,
        updatedAt: toIso(r.updated_at ?? r.created_at),
      })
    }

    return {
      stale: !(files.length > 0 || fldRes.rows.length > 0),
      sourceProjectTitle: srcProj.title,
      sourcePath: sourceFolderPath,
      mimeType: null,
      bytes: totalBytes,
      files,
    }
  }

  private toExternalRefDto(
    refRow: Record<string, unknown>,
    resolved: Awaited<ReturnType<ExternalRefsDomain['resolveRefFilesInternal']>>,
  ): ProjectExternalRef {
    return {
      id: String(refRow.id),
      projectId: String(refRow.project_id),
      sourceKind: String(refRow.source_kind) as 'personal_space' | 'project',
      sourceProjectId: refRow.source_project_id ? String(refRow.source_project_id) : null,
      sourceProjectTitle: resolved.sourceProjectTitle,
      sourceFileId: refRow.source_file_id ? String(refRow.source_file_id) : null,
      sourceFolderPath: refRow.source_folder_path ? String(refRow.source_folder_path) : null,
      targetType: String(refRow.target_type) as 'file' | 'folder',
      displayName: String(refRow.display_name),
      sourcePath: resolved.sourcePath,
      mimeType: resolved.mimeType,
      bytes: resolved.bytes,
      fileCount: resolved.files.length,
      stale: resolved.stale,
      createdAt: toIso(refRow.created_at),
    }
  }

  async listExternalRefs(
    projectId: string,
    expectedAccess?: string | ProjectAccessContext,
    preloadedProject?: Pick<Project, 'id' | 'subject'>,
  ): Promise<ProjectExternalRef[]> {
    const project =
      preloadedProject ?? (await this.ctx.getProjectAccessRowOrThrow(projectId, expectedAccess))
    const { rows } = await this.ctx.pool.query(
      `SELECT * FROM project_external_refs
       WHERE project_id = $1 AND owner_subject = $2
       ORDER BY created_at ASC`,
      [project.id, project.subject],
    )
    const results: ProjectExternalRef[] = []
    for (const row of rows) {
      const resolved = await this.resolveRefFilesInternal(row, {
        hideWorkingForCustomer: expectedAccess !== undefined,
        expectedAccess,
      })
      results.push(this.toExternalRefDto(row, resolved))
    }
    return results
  }

  getExternalRefCatalog(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
  ): Promise<ExternalRefCatalogResponse> {
    return queryExternalRefCatalog(this.ctx, projectId, expectedAccess)
  }

  async createExternalRef(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
  ): Promise<{ ref: ProjectExternalRef; deduplicated: boolean }> {
    const body = CreateExternalRefRequestSchema.parse(rawBody)
    const project = await this.ctx.getProjectOrThrow(projectId, expectedAccess)
    const actingSubject = this.ctx.requireProjectAccess(project, expectedAccess)
    if (project.status === 'cancelled' || project.status === 'completed') {
      throw new HttpError(409, 'project_closed', `Project ${project.id} is ${project.status}`)
    }

    let sourceProjectId: string | null = null
    let sourceFileId: string | null = null
    let sourceFolderPath: string | null = null
    let inferredDisplayName = ''

    if (body.sourceKind === 'personal_space') {
      if (body.targetType === 'file') {
        const fid = body.sourceFileId!
        const res = await this.ctx.pool.query(
          `SELECT * FROM space_files
           WHERE id = $1 AND scope = 'shared_customer' AND owner_subject = $2`,
          [fid, project.subject],
        )
        if (!res.rows[0]) {
          throw new HttpError(404, 'source_not_found', `Personal space file not found: ${fid}`)
        }
        sourceFileId = fid
        inferredDisplayName = String(res.rows[0].filename)
      } else {
        const normFolder = normalizeFolderPath(body.sourceFolderPath!, false)
        const res = await this.ctx.pool.query(
          `SELECT path FROM space_files
           WHERE scope = 'shared_customer' AND owner_subject = $1`,
          [project.subject],
        )
        const hasMatch = res.rows.some((r) =>
          isUnderPath(String(r.path ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''), normFolder),
        )
        if (!hasMatch) {
          throw new HttpError(404, 'source_folder_not_found', `Personal space folder not found: ${normFolder}`)
        }
        sourceFolderPath = normFolder
        inferredDisplayName = splitParentAndName(normFolder).name
      }
    } else {
      const srcProjId = body.sourceProjectId!
      if (srcProjId === project.id) {
        throw new HttpError(400, 'cannot_mount_self', '不可将当前工程挂载为自身的外部引用')
      }
      const srcProjRes = await this.ctx.pool.query(
        `SELECT * FROM projects WHERE id = $1 AND purged_at IS NULL`,
        [srcProjId],
      )
      const srcProjRow = srcProjRes.rows[0]
      if (!srcProjRow) {
        throw new HttpError(404, 'source_project_not_found', `Source project not found: ${srcProjId}`)
      }
      if (String(srcProjRow.subject) !== project.subject) {
        throw new HttpError(403, 'forbidden', '跨账户工程资料禁止挂载')
      }
      const srcProj = this.ctx.mapProjectRow(srcProjRow)
      const hideSrcWorking = shouldHideWorkingArea(srcProj, expectedAccess)
      sourceProjectId = srcProj.id

      if (body.targetType === 'file') {
        const fid = body.sourceFileId!
        const fRes = await this.ctx.pool.query(
          `SELECT * FROM sandbox_files
           WHERE id = $1 AND project_id = $2 AND purged_at IS NULL AND deleted_at IS NULL`,
          [fid, srcProj.id],
        )
        const row = fRes.rows[0]
        if (!row || (hideSrcWorking && String(row.area) === 'working')) {
          throw new HttpError(404, 'source_not_found', `Source project file not found: ${fid}`)
        }
        sourceFileId = fid
        inferredDisplayName = String(row.filename)
      } else {
        const normFolder = normalizeFolderPath(body.sourceFolderPath!, false)
        const fRes = await this.ctx.pool.query(
          hideSrcWorking
            ? `SELECT path FROM sandbox_files
               WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL AND area <> 'working'`
            : `SELECT path FROM sandbox_files
               WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL`,
          [srcProj.id],
        )
        const flRes = await this.ctx.pool.query(
          hideSrcWorking
            ? `SELECT id FROM project_folders
               WHERE project_id = $1 AND deleted_at IS NULL AND purged_at IS NULL
                 AND area <> 'working' AND LOWER(path) = LOWER($2)
               LIMIT 1`
            : `SELECT id FROM project_folders
               WHERE project_id = $1 AND deleted_at IS NULL AND purged_at IS NULL
                 AND LOWER(path) = LOWER($2)
               LIMIT 1`,
          [srcProj.id, normFolder],
        )
        const hasMatch =
          flRes.rows.length > 0 ||
          fRes.rows.some((r) => isUnderPath(normalizePathWithoutAreaPrefix(String(r.path)), normFolder))
        if (!hasMatch) {
          throw new HttpError(404, 'source_folder_not_found', `Source folder not found: ${normFolder}`)
        }
        sourceFolderPath = normFolder
        inferredDisplayName = splitParentAndName(normFolder).name
      }
    }

    const displayName = (body.displayName?.trim() || inferredDisplayName).slice(0, 200)

    const txRes = await withTransaction(this.ctx.pool, async (client) => {
      const existingRes =
        body.targetType === 'file'
          ? await client.query(
              `SELECT * FROM project_external_refs
               WHERE project_id = $1 AND source_kind = $2
                 AND COALESCE(source_project_id, '') = COALESCE($3, '')
                 AND target_type = 'file' AND source_file_id = $4
               LIMIT 1`,
              [project.id, body.sourceKind, sourceProjectId, sourceFileId],
            )
          : await client.query(
              `SELECT * FROM project_external_refs
               WHERE project_id = $1 AND source_kind = $2
                 AND COALESCE(source_project_id, '') = COALESCE($3, '')
                 AND target_type = 'folder' AND source_folder_path = $4
               LIMIT 1`,
              [project.id, body.sourceKind, sourceProjectId, sourceFolderPath],
            )

      if (existingRes.rows[0]) {
        return { row: existingRes.rows[0], deduplicated: true, event: null as ProjectEvent | null }
      }

      const id = `xref_${randomUUID().slice(0, 12)}`
      const insRes = await client.query(
        `INSERT INTO project_external_refs (
           id, project_id, owner_subject, source_kind, source_project_id,
           source_file_id, source_folder_path, target_type, display_name, created_by, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW())
         RETURNING *`,
        [
          id,
          project.id,
          project.subject,
          body.sourceKind,
          sourceProjectId,
          sourceFileId,
          sourceFolderPath,
          body.targetType,
          displayName,
          actingSubject,
        ],
      )

      const appended = await this.ctx.appendEventTx(
        client,
        project.id,
        { role: 'customer', id: actingSubject },
        {
          kind: 'file_updated',
          fileId: id,
          filename: displayName,
          summary: `已挂载只读外部引用：${displayName}`,
          operation: 'external_mounted',
        } as unknown as ProjectEvent['payload'],
      )
      return { row: insRes.rows[0]!, deduplicated: false, event: appended.event }
    })

    if (txRes.event) {
      this.ctx.notifyProject(project.id, txRes.event)
    }
    const resolved = await this.resolveRefFilesInternal(txRes.row, {
      hideWorkingForCustomer: true,
      expectedAccess,
    })
    return {
      ref: this.toExternalRefDto(txRes.row, resolved),
      deduplicated: txRes.deduplicated,
    }
  }

  async attachSourceProjectFiles(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
  ): Promise<AttachSourceProjectFilesResult> {
    return attachSourceProjectFilesOp(
      this.ctx,
      async (row, access) => {
        const resolved = await this.resolveRefFilesInternal(row, {
          hideWorkingForCustomer: true,
          expectedAccess: access,
        })
        return this.toExternalRefDto(row, resolved)
      },
      projectId,
      expectedAccess,
      rawBody,
    )
  }

  async removeExternalRef(
    projectId: string,
    refId: string,
    expectedAccess: string | ProjectAccessContext,
  ): Promise<{ removed: true; ref: ProjectExternalRef }> {
    const project = await this.ctx.getProjectOrThrow(projectId, expectedAccess)
    const actingSubject = this.ctx.requireProjectAccess(project, expectedAccess)

    const { rows } = await this.ctx.pool.query(
      `SELECT * FROM project_external_refs
       WHERE id = $1 AND project_id = $2 AND owner_subject = $3`,
      [refId, project.id, project.subject],
    )
    const row = rows[0]
    if (!row) {
      throw new HttpError(404, 'external_ref_not_found', `External reference not found: ${refId}`)
    }

    const resolved = await this.resolveRefFilesInternal(row, {
      hideWorkingForCustomer: true,
      expectedAccess,
    })
    const refDto = this.toExternalRefDto(row, resolved)

    const event = await withTransaction(this.ctx.pool, async (client) => {
      await client.query(
        `DELETE FROM project_external_refs WHERE id = $1 AND project_id = $2 AND owner_subject = $3`,
        [refId, project.id, project.subject],
      )
      const appended = await this.ctx.appendEventTx(
        client,
        project.id,
        { role: 'customer', id: actingSubject },
        {
          kind: 'file_updated',
          fileId: refId,
          filename: refDto.displayName,
          summary: `已移除外部引用：${refDto.displayName}`,
          operation: 'external_unmounted',
        } as unknown as ProjectEvent['payload'],
      )
      return appended.event
    })
    this.ctx.notifyProject(project.id, event)
    return { removed: true, ref: refDto }
  }

  async listExternalRefFiles(
    projectId: string,
    refId: string,
    expectedAccess: string | ProjectAccessContext,
  ): Promise<{
    ref: ProjectExternalRef
    stale: boolean
    files: Array<{
      id: string
      filename: string
      path: string
      relPathInMount: string
      mimeType: string
      bytes: number
      sha256: string
      updatedAt: string
      readOnly: true
    }>
  }> {
    const project = await this.ctx.getProjectOrThrow(projectId, expectedAccess)
    const { rows } = await this.ctx.pool.query(
      `SELECT * FROM project_external_refs
       WHERE id = $1 AND project_id = $2 AND owner_subject = $3`,
      [refId, project.id, project.subject],
    )
    const row = rows[0]
    if (!row) {
      throw new HttpError(404, 'external_ref_not_found', `External reference not found: ${refId}`)
    }
    const resolved = await this.resolveRefFilesInternal(row, {
      hideWorkingForCustomer: true,
      expectedAccess,
    })
    return {
      ref: this.toExternalRefDto(row, resolved),
      stale: resolved.stale,
      files: resolved.files.map((f) => ({
        id: f.id,
        filename: f.filename,
        path: f.path,
        relPathInMount: f.relPathInMount,
        mimeType: f.mimeType,
        bytes: f.bytes,
        sha256: f.sha256,
        updatedAt: f.updatedAt,
        readOnly: true as const,
      })),
    }
  }

  async getExternalRefDownload(
    projectId: string,
    refId: string,
    fileIdParam: string | null,
    expectedAccess?: string | ProjectAccessContext,
  ): Promise<{ meta: ResolvedExternalRefFileMeta; bytes: Uint8Array }> {
    const project = await this.ctx.getProjectOrThrow(projectId, expectedAccess)
    const { rows } = await this.ctx.pool.query(
      `SELECT * FROM project_external_refs
       WHERE id = $1 AND project_id = $2 AND owner_subject = $3`,
      [refId, project.id, project.subject],
    )
    const row = rows[0]
    if (!row) {
      throw new HttpError(404, 'external_ref_not_found', `External reference not found: ${refId}`)
    }
    const resolved = await this.resolveRefFilesInternal(row, {
      hideWorkingForCustomer: expectedAccess !== undefined,
      expectedAccess,
    })
    if (resolved.stale) {
      throw new HttpError(410, 'external_ref_stale', '外部引用源文件或目录已被移除，无法读取')
    }

    let target: ResolvedExternalRefFileMeta | undefined
    if (String(row.target_type) === 'file') {
      target = resolved.files[0]
      if (fileIdParam && target && target.id !== fileIdParam) {
        throw new HttpError(404, 'file_not_found', `File ${fileIdParam} does not match mounted external ref`)
      }
    } else {
      if (!fileIdParam) {
        throw new HttpError(400, 'file_id_required', 'fileId query parameter is required for folder mount downloads')
      }
      target = resolved.files.find((f) => f.id === fileIdParam)
      if (!target) {
        throw new HttpError(410, 'external_ref_stale', `File ${fileIdParam} is no longer available in mounted folder`)
      }
    }

    if (!target) {
      throw new HttpError(410, 'external_ref_stale', '外部引用源文件已不可用')
    }
    const bytes = await this.ctx.storage.readStoredFile(target.storageRelPath, target.sha256)
    return { meta: target, bytes }
  }

  async listBridgeExternalRefDescriptors(projectId: string): Promise<BridgeExternalRefFileDescriptor[]> {
    const project = await this.ctx.getProjectOrThrow(projectId)
    const { rows } = await this.ctx.pool.query(
      `SELECT * FROM project_external_refs
       WHERE project_id = $1 AND owner_subject = $2
       ORDER BY created_at ASC`,
      [project.id, project.subject],
    )
    const descriptors: BridgeExternalRefFileDescriptor[] = []
    for (const row of rows) {
      try {
        const resolved = await this.resolveRefFilesInternal(row, { hideWorkingForCustomer: false })
        if (resolved.stale) continue
        const refId = String(row.id)
        const mountName = String(row.display_name)
        const sourceKind = String(row.source_kind) as 'personal_space' | 'project'
        const sourceProjectId = row.source_project_id ? String(row.source_project_id) : null

        for (const f of resolved.files) {
          const parsedRel = SafeRelativePathSchema.safeParse(f.relPathInMount)
          if (!parsedRel.success) continue
          descriptors.push({
            refId,
            sourceKind,
            sourceProjectId,
            sourceFileId: f.id,
            mountName,
            mountRelPath: parsedRel.data,
            filename: f.filename,
            mimeType: f.mimeType,
            bytes: f.bytes,
            sha256: f.sha256,
            readOnly: true,
            downloadPath: `/api/bridge/v1/projects/${encodeURIComponent(project.id)}/external-refs/${encodeURIComponent(refId)}/files/${encodeURIComponent(f.id)}/content`,
          })
        }
      } catch {
        // Safely omit broken/stale mounts without breaking bridge sync
      }
    }
    return descriptors
  }

  async findMountedExternalRefFileById(
    projectId: string,
    fileId: string,
  ): Promise<{ refId: string; mountName: string; file: ResolvedExternalRefFileMeta } | null> {
    const project = await this.ctx.getProjectOrThrow(projectId)
    const { rows } = await this.ctx.pool.query(
      `SELECT * FROM project_external_refs
       WHERE project_id = $1 AND owner_subject = $2
       ORDER BY created_at ASC`,
      [project.id, project.subject],
    )
    for (const row of rows) {
      const resolved = await this.resolveRefFilesInternal(row, { hideWorkingForCustomer: false })
      if (resolved.stale) continue
      const match = resolved.files.find((f) => f.id === fileId)
      if (match) {
        return {
          refId: String(row.id),
          mountName: String(row.display_name),
          file: match,
        }
      }
    }
    return null
  }
}
