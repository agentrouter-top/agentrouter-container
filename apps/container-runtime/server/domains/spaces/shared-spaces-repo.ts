import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import {
  BridgePromoteSpaceFileRequestSchema,
  ImportSharedFileInputSchema,
  PromoteProjectFileRequestSchema,
  SafeRelativePathSchema,
  SharedSpaceScopeSchema,
  type BridgeProjectSpacesResponse,
  type SandboxFile,
  type SharedSpaceScope,
  type SharedSpacesSnapshot,
  type SpaceFile,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import {
  createUserMemoryReadOnlyError,
  isUserMemoryPath,
} from '../personal-space/preferences-service.ts'
import { mapSandboxFile, mapSpaceFile } from '../shared/mappers.ts'
import { buildProjectDirectoryIndex } from './dir-index-builder.ts'
import {
  isVaultAssetConventionPath,
  VAULT_ASSET_SAFE_EXTENSIONS,
} from './master-doc/vault-ref-resolver.ts'
import { createProjectStorageQuotaError } from './sandbox-files-repo.ts'
import {
  DANGEROUS_SPACE_EXTENSIONS,
  DANGEROUS_SPACE_MIMES,
  buildAllowedSpaceExtensionSet,
  inferSpaceMimeType,
  type ProjectAccessContext,
  type StoreDomainContext,
} from '../shared/types.ts'

export class SharedSpacesDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  validateAndNormalizeSpaceUpload(input: {
    relativePath: string
    filename: string
    mimeType?: string
    data: Uint8Array
    maxFileBytes?: number
    scope?: SharedSpaceScope
  }): {
    normalizedPath: string
    filename: string
    mimeType: string
  } {
    const maxBytes = input.maxFileBytes ?? this.ctx.container.bridgePolicy.maxFileBytes
    if (input.data.byteLength > maxBytes) {
      throw new HttpError(
        413,
        'payload_too_large',
        `File exceeds maximum allowed size (${maxBytes} bytes)`,
      )
    }

    const normalizedPath = SafeRelativePathSchema.parse(input.relativePath.trim())
    const rawFilename = (input.filename || '').trim() || path.posix.basename(normalizedPath)
    if (
      !rawFilename ||
      rawFilename === '.' ||
      rawFilename === '..' ||
      rawFilename.includes('/') ||
      rawFilename.includes('\\') ||
      rawFilename.includes('\0')
    ) {
      throw new HttpError(400, 'invalid_filename', 'Filename contains unsafe characters or path separators')
    }

    const ext = path.extname(rawFilename).toLowerCase()
    if (ext && DANGEROUS_SPACE_EXTENSIONS.has(ext)) {
      throw new HttpError(400, 'disallowed_file_type', `File type "${ext}" is not permitted in shared spaces`)
    }

    const effectiveMime = inferSpaceMimeType(rawFilename, input.mimeType)
    const baseMime = effectiveMime.split(';')[0]?.trim().toLowerCase() ?? ''
    if (DANGEROUS_SPACE_MIMES.has(baseMime)) {
      throw new HttpError(400, 'disallowed_file_type', `MIME type "${baseMime}" is not permitted in shared spaces`)
    }

    const allowedExts = buildAllowedSpaceExtensionSet(this.ctx.container.bridgePolicy.allowedFileExtensions)
    const isSafeCustomerVaultAssetExt =
      input.scope === 'shared_customer' &&
      isVaultAssetConventionPath(normalizedPath) &&
      VAULT_ASSET_SAFE_EXTENSIONS.has(ext)
    if (allowedExts && ext && !allowedExts.has(ext) && !isSafeCustomerVaultAssetExt) {
      throw new HttpError(
        400,
        'disallowed_file_type',
        `File extension "${ext}" is not allowed by container policy`,
      )
    }

    return {
      normalizedPath,
      filename: rawFilename,
      mimeType: effectiveMime,
    }
  }

  async listSharedSpaces(subject: string): Promise<SharedSpacesSnapshot> {
    const studioRes = await this.ctx.pool.query(
      `SELECT * FROM space_files
       WHERE scope = 'shared_studio' AND owner_subject IS NULL
       ORDER BY updated_at DESC, created_at DESC`,
    )
    const customerRes = await this.ctx.pool.query(
      `SELECT * FROM space_files
       WHERE scope = 'shared_customer' AND owner_subject = $1
       ORDER BY updated_at DESC, created_at DESC`,
      [subject],
    )
    return {
      studioFiles: studioRes.rows.map(mapSpaceFile),
      customerFiles: customerRes.rows.map(mapSpaceFile),
    }
  }

  async uploadSpaceFile(input: {
    scope: SharedSpaceScope
    ownerSubject: string | null
    relativePath: string
    filename: string
    mimeType?: string
    uploadedBy: 'customer' | 'agent' | 'admin'
    description?: string
    tags?: string[]
    data: Uint8Array
    expectedSha256?: string
    maxFileBytes?: number
  }): Promise<SpaceFile> {
    const scope = SharedSpaceScopeSchema.parse(input.scope)
    const ownerSubject = scope === 'shared_studio' ? null : (input.ownerSubject?.trim() || null)
    if (scope === 'shared_customer' && !ownerSubject) {
      throw new HttpError(400, 'invalid_subject', 'ownerSubject is required for shared_customer files')
    }

    const validated = this.validateAndNormalizeSpaceUpload({
      relativePath: input.relativePath,
      filename: input.filename,
      mimeType: input.mimeType,
      data: input.data,
      maxFileBytes: input.maxFileBytes,
      scope,
    })

    // Hard write-gate: agents/bridge/workers can NEVER create or overwrite USER_MEMORY (`偏好与规范.md`).
    if (
      input.uploadedBy === 'agent' &&
      (isUserMemoryPath(validated.normalizedPath) || isUserMemoryPath(validated.filename))
    ) {
      throw createUserMemoryReadOnlyError()
    }

    const cleanTags = Array.isArray(input.tags)
      ? input.tags.map((t) => t.trim()).filter(Boolean).slice(0, 32)
      : []
    const cleanDesc = input.description?.trim() ? input.description.trim().slice(0, 1000) : null

    const fileId = `spf_${randomUUID().slice(0, 12)}`
    const stored = await this.ctx.storage.writeSpaceFile({
      scope,
      ownerSubject,
      fileId,
      filename: validated.filename,
      data: input.data,
      expectedSha256: input.expectedSha256,
    })

    const { rows } = await this.ctx.pool.query(
      `INSERT INTO space_files (
         id, scope, owner_subject, path, filename, mime_type, size_bytes,
         sha256, storage_rel_path, uploaded_by, description, tags, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, NOW(), NOW())
       RETURNING *`,
      [
        fileId,
        scope,
        ownerSubject,
        validated.normalizedPath,
        validated.filename,
        validated.mimeType,
        stored.bytes,
        stored.sha256,
        stored.storageRelPath,
        input.uploadedBy,
        cleanDesc,
        JSON.stringify(cleanTags),
      ],
    )
    return mapSpaceFile(rows[0]!)
  }

  async getSpaceFileForCustomer(
    subject: string,
    fileId: string,
  ): Promise<{ meta: SpaceFile; bytes: Uint8Array }> {
    const { rows } = await this.ctx.pool.query(`SELECT * FROM space_files WHERE id = $1`, [fileId])
    const row = rows[0]
    if (!row) {
      throw new HttpError(404, 'space_file_not_found', `Shared space file not found: ${fileId}`)
    }
    if (row.scope === 'shared_customer' && String(row.owner_subject) !== subject) {
      throw new HttpError(404, 'space_file_not_found', `Shared space file not found: ${fileId}`)
    }
    const meta = mapSpaceFile(row)
    const bytes = await this.ctx.storage.readStoredFile(String(row.storage_rel_path), meta.sha256)
    return { meta, bytes }
  }

  async getSpaceFileForBridge(
    fileId: string,
    options?: { ownerSubject?: string },
  ): Promise<{ meta: SpaceFile; bytes: Uint8Array }> {
    const { rows } = await this.ctx.pool.query(`SELECT * FROM space_files WHERE id = $1`, [fileId])
    const row = rows[0]
    if (!row) {
      throw new HttpError(404, 'space_file_not_found', `Shared space file not found: ${fileId}`)
    }
    if (
      options?.ownerSubject &&
      row.scope === 'shared_customer' &&
      String(row.owner_subject) !== options.ownerSubject
    ) {
      throw new HttpError(
        403,
        'bridge_space_scope_mismatch',
        `Bridge lease token is not authorized to access shared space file ${fileId}`,
      )
    }
    const meta = mapSpaceFile(row)
    const bytes = await this.ctx.storage.readStoredFile(String(row.storage_rel_path), meta.sha256)
    return { meta, bytes }
  }

  async deleteSpaceFileAsCustomer(
    subject: string,
    fileId: string,
  ): Promise<{ deleted: true; id: string }> {
    const { rows } = await this.ctx.pool.query(`SELECT * FROM space_files WHERE id = $1`, [fileId])
    const row = rows[0]
    if (!row) {
      throw new HttpError(404, 'space_file_not_found', `Shared space file not found: ${fileId}`)
    }
    if (row.scope === 'shared_studio') {
      throw new HttpError(
        403,
        'forbidden',
        'Studio shared files are read-only and cannot be deleted by customers',
      )
    }
    if (String(row.owner_subject) !== subject) {
      throw new HttpError(404, 'space_file_not_found', `Shared space file not found: ${fileId}`)
    }

    await this.ctx.pool.query(`DELETE FROM space_files WHERE id = $1 AND owner_subject = $2`, [
      fileId,
      subject,
    ])
    await this.ctx.storage.deleteStoredFile(String(row.storage_rel_path))
    return { deleted: true, id: fileId }
  }

  async deleteStudioSpaceFile(fileId: string): Promise<{ deleted: true; id: string }> {
    const { rows } = await this.ctx.pool.query(
      `SELECT * FROM space_files WHERE id = $1 AND scope = 'shared_studio'`,
      [fileId],
    )
    const row = rows[0]
    if (!row) {
      throw new HttpError(404, 'space_file_not_found', `Studio shared file not found: ${fileId}`)
    }
    await this.ctx.pool.query(`DELETE FROM space_files WHERE id = $1 AND scope = 'shared_studio'`, [
      fileId,
    ])
    await this.ctx.storage.deleteStoredFile(String(row.storage_rel_path))
    return { deleted: true, id: fileId }
  }

  async promoteProjectFileToSharedSpace(
    expectedAccess: string | ProjectAccessContext | undefined,
    projectId: string,
    fileId: string,
    rawOpts: unknown = {},
    options: {
      uploadedBy?: 'customer' | 'agent' | 'admin'
      targetScope?: SharedSpaceScope
      maxFileBytes?: number
    } = {},
  ): Promise<{ spaceFile: SpaceFile; deduplicated: boolean }> {
    const opts = PromoteProjectFileRequestSchema.parse(rawOpts ?? {})
    const project = await this.ctx.getProjectOrThrow(projectId, expectedAccess)
    const { meta, bytes } = await this.ctx.getFileForDownload(projectId, fileId, expectedAccess)

    const targetScope: SharedSpaceScope = options.targetScope ?? 'shared_customer'
    const actingSubject =
      expectedAccess === undefined
        ? project.subject
        : typeof expectedAccess === 'string'
          ? expectedAccess
          : expectedAccess.subject
    const ownerSubject =
      targetScope === 'shared_studio'
        ? null
        : this.ctx.getWorkspaceAccess() === 'operator_shared'
          ? actingSubject
          : project.subject
    const targetPath = opts.targetPath ?? meta.filename
    const targetFilename = opts.targetPath ? path.posix.basename(opts.targetPath) : meta.filename

    const validated = this.validateAndNormalizeSpaceUpload({
      relativePath: targetPath,
      filename: targetFilename,
      mimeType: meta.mimeType,
      data: bytes,
      maxFileBytes: options.maxFileBytes,
      scope: targetScope,
    })

    // Hard write-gate (evaluated BEFORE deduplication): agents can NEVER promote onto `偏好与规范.md`.
    if (
      options.uploadedBy === 'agent' &&
      (isUserMemoryPath(validated.normalizedPath) || isUserMemoryPath(validated.filename))
    ) {
      throw createUserMemoryReadOnlyError()
    }

    // Clean deduplication: if identical SHA-256 + filename already exists in target shared space, return it
    const existingRes =
      targetScope === 'shared_studio'
        ? await this.ctx.pool.query(
            `SELECT * FROM space_files
             WHERE scope = 'shared_studio' AND owner_subject IS NULL AND sha256 = $1 AND filename = $2
             ORDER BY updated_at DESC LIMIT 1`,
            [meta.sha256, validated.filename],
          )
        : await this.ctx.pool.query(
            `SELECT * FROM space_files
             WHERE scope = 'shared_customer' AND owner_subject = $1 AND sha256 = $2 AND filename = $3
             ORDER BY updated_at DESC LIMIT 1`,
            [ownerSubject, meta.sha256, validated.filename],
          )

    if (existingRes.rows[0]) {
      return { spaceFile: mapSpaceFile(existingRes.rows[0]), deduplicated: true }
    }

    const spaceFile = await this.uploadSpaceFile({
      scope: targetScope,
      ownerSubject,
      relativePath: validated.normalizedPath,
      filename: validated.filename,
      mimeType: validated.mimeType,
      uploadedBy: options.uploadedBy ?? 'customer',
      description: opts.description,
      tags: opts.tags,
      data: bytes,
      expectedSha256: meta.sha256,
      maxFileBytes: options.maxFileBytes,
    })
    return { spaceFile, deduplicated: false }
  }

  async promoteProjectFileFromBridge(
    projectId: string,
    rawBody: unknown,
    maxFileBytes?: number,
  ): Promise<{ spaceFile: SpaceFile; deduplicated: boolean }> {
    const body = BridgePromoteSpaceFileRequestSchema.parse(rawBody)
    if (body.targetPath && isUserMemoryPath(body.targetPath)) {
      throw createUserMemoryReadOnlyError()
    }
    return this.promoteProjectFileToSharedSpace(
      undefined,
      projectId,
      body.fileId,
      {
        targetPath: body.targetPath,
        description: body.description,
        tags: body.tags,
      },
      {
        uploadedBy: 'agent',
        targetScope: body.scope,
        maxFileBytes,
      },
    )
  }

  async importSharedFileToProject(
    expectedAccess: string | ProjectAccessContext,
    projectId: string,
    rawBody: unknown,
    options: { maxFileBytes?: number; maxProjectStorageBytes?: number } = {},
  ): Promise<{ file: SandboxFile; deduplicated: boolean }> {
    const body = ImportSharedFileInputSchema.parse(rawBody)
    const project = await this.ctx.getProjectOrThrow(projectId, expectedAccess)
    const actingSubject =
      typeof expectedAccess === 'string' ? expectedAccess : expectedAccess.subject

    if (project.status === 'cancelled' || project.status === 'completed') {
      throw new HttpError(
        409,
        'project_closed',
        `Project ${project.id} is ${project.status} and can no longer accept file imports`,
      )
    }

    const projPurgedRes = await this.ctx.pool.query(`SELECT purged_at FROM projects WHERE id = $1`, [
      project.id,
    ])
    if (projPurgedRes.rows[0]?.purged_at) {
      throw new HttpError(
        409,
        'project_purged',
        `Project ${project.id} has been purged and can no longer accept file imports`,
      )
    }
    if (project.workflowMode === 'consult' && !project.uploadUnlocked) {
      throw new HttpError(
        403,
        'upload_locked',
        '当前处于咨询阶段，请先确认方案后再引入材料。',
      )
    }

    const { meta: spaceFile, bytes } = await this.getSpaceFileForCustomer(
      actingSubject,
      body.spaceFileId,
    )
    const maxBytes = options.maxFileBytes ?? this.ctx.container.bridgePolicy.maxFileBytes
    if (bytes.byteLength > maxBytes) {
      throw new HttpError(
        413,
        'payload_too_large',
        `Shared file exceeds maximum allowed project file size (${maxBytes} bytes)`,
      )
    }

    const existingRes = await this.ctx.pool.query(
      `SELECT * FROM sandbox_files
       WHERE project_id = $1 AND area = 'inputs' AND purged_at IS NULL AND deleted_at IS NULL
         AND sha256 = $2 AND filename = $3
       ORDER BY created_at DESC LIMIT 1`,
      [project.id, spaceFile.sha256, spaceFile.filename],
    )
    if (existingRes.rows[0]) {
      return { file: mapSandboxFile(existingRes.rows[0]), deduplicated: true }
    }

    const maxProjectStorage = Number(options.maxProjectStorageBytes ?? 0)
    const enforceStorageQuota = Number.isFinite(maxProjectStorage) && maxProjectStorage > 0
    if (enforceStorageQuota) {
      const usageRes = await this.ctx.pool.query(
        `SELECT COALESCE(SUM(bytes), 0)::BIGINT AS total_bytes
         FROM sandbox_files
         WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL`,
        [project.id],
      )
      const usedBytes = Number(usageRes.rows[0]?.total_bytes ?? 0)
      if (usedBytes + bytes.byteLength > maxProjectStorage) {
        throw createProjectStorageQuotaError(usedBytes, maxProjectStorage)
      }
    }

    const relativePath = SafeRelativePathSchema.parse(spaceFile.filename)
    const fileId = `fil_${randomUUID().slice(0, 12)}`
    const stored = await this.ctx.storage.writeProjectFile({
      subject: project.subject,
      projectId: project.id,
      area: 'inputs',
      fileId,
      relativePath,
      data: bytes,
      expectedSha256: spaceFile.sha256,
    })

    try {
      const inserted = await withTransaction(this.ctx.pool, async (client) => {
        await client.query(`SELECT id FROM projects WHERE id = $1 FOR UPDATE`, [project.id])
        if (enforceStorageQuota) {
          const usageRes = await client.query(
            `SELECT COALESCE(SUM(bytes), 0)::BIGINT AS total_bytes
             FROM sandbox_files
             WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL`,
            [project.id],
          )
          const usedBytes = Number(usageRes.rows[0]?.total_bytes ?? 0)
          if (usedBytes + stored.bytes > maxProjectStorage) {
            throw createProjectStorageQuotaError(usedBytes, maxProjectStorage)
          }
        }
        const { rows } = await client.query(
          `INSERT INTO sandbox_files (
             id, project_id, subject, area, path, filename, mime_type,
             bytes, sha256, version, uploaded_by, storage_rel_path, created_at, updated_at
           ) VALUES ($1, $2, $3, 'inputs', $4, $5, $6, $7, $8, NULL, 'customer', $9, NOW(), NOW())
           RETURNING *`,
          [
            fileId,
            project.id,
            project.subject,
            relativePath,
            spaceFile.filename,
            spaceFile.mimeType,
            stored.bytes,
            stored.sha256,
            stored.storageRelPath,
          ],
        )
        await client.query(`UPDATE projects SET updated_at = NOW() WHERE id = $1`, [project.id])
        return mapSandboxFile(rows[0]!)
      })
      return { file: inserted, deduplicated: false }
    } catch (err) {
      await this.ctx.storage.deleteStoredFile(stored.storageRelPath).catch(() => {})
      throw err
    }
  }

  async getProjectSpacesForBridge(projectId: string): Promise<BridgeProjectSpacesResponse> {
    const project = await this.ctx.getProjectOrThrow(projectId)
    const shared = await this.listSharedSpaces(project.subject)
    const projectFiles = await this.ctx.listProjectFiles(projectId)
    const externalRefs = (await this.ctx.listBridgeExternalRefDescriptors?.(project.id)) ?? []
    const directoryIndex = buildProjectDirectoryIndex({
      projectId: project.id,
      files: projectFiles,
      hideWorking: false,
      sharedCounts: {
        sharedCustomer: shared.customerFiles.length,
        sharedStudio: shared.studioFiles.length,
        externalRefs: externalRefs.length,
      },
    })
    return {
      projectId: project.id,
      ownerSubject: project.subject,
      sharedStudio: shared.studioFiles,
      sharedCustomer: shared.customerFiles,
      projectFiles,
      externalRefs,
      directoryIndex,
    }
  }

}
