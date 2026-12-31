import { randomUUID } from 'node:crypto'
import type { DeliverableVersionMode, SandboxArea } from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../../db.ts'
import { HttpError } from '../../../errors.ts'
import {
  createUserMemoryReadOnlyError,
  isUserMemoryPath,
} from '../../personal-space/preferences-service.ts'
import { mapSandboxFile } from '../../shared/mappers.ts'
import type { ProjectAccessContext, StoreDomainContext } from '../../shared/types.ts'
import { resolveBareDirectoryUploadPath, type LifecycleBucket } from '../tree-crud-schemas.ts'
import { isPinnedReadmeFile } from '../tree-taxonomy.ts'
import {
  commitUploadedProjectFileTx,
  isDeliverableInPlaceCandidate,
  safelyDeleteUnreferencedBlob,
  type UploadedSandboxFileResult,
} from '../deliverable-versioning.ts'
import { createProjectStorageQuotaError, runUploadPreCheck } from './quota-and-precheck.ts'

export interface UploadProjectFileInput {
  projectId: string
  expectedSubject?: string | ProjectAccessContext
  area: SandboxArea
  relativePath: string
  filename: string
  mimeType: string
  version?: string
  versionMode?: DeliverableVersionMode
  emitFileUpdatedEvent?: boolean
  lifecycleBucket?: LifecycleBucket | null
  uploadedBy: 'customer' | 'agent'
  agentId?: string
  data: Uint8Array
  expectedSha256?: string
  allowLockedConsultUpload?: boolean
  maxProjectStorageBytes?: number
}

export interface UploadProjectFileStreamInput {
  projectId: string
  expectedSubject?: string | ProjectAccessContext
  area: SandboxArea
  relativePath: string
  filename: string
  mimeType: string
  version?: string
  versionMode?: DeliverableVersionMode
  emitFileUpdatedEvent?: boolean
  lifecycleBucket?: LifecycleBucket | null
  uploadedBy: 'customer' | 'agent'
  agentId?: string
  stream: AsyncIterable<Buffer | Uint8Array | string>
  maxFileBytes: number
  maxProjectStorageBytes?: number
  declaredBytes?: number
  expectedSha256?: string
  allowLockedConsultUpload?: boolean
}

export async function uploadProjectFile(
  ctx: StoreDomainContext,
  input: UploadProjectFileInput,
): Promise<UploadedSandboxFileResult> {
  const effectiveRelativePath =
    input.area === 'deliverables'
      ? resolveBareDirectoryUploadPath(input.relativePath, input.filename)
      : input.relativePath

  if (
    input.uploadedBy === 'agent' &&
    (isUserMemoryPath(effectiveRelativePath) || isUserMemoryPath(input.filename))
  ) {
    throw createUserMemoryReadOnlyError()
  }

  const canInPlaceDeliverable = isDeliverableInPlaceCandidate({
    uploadedBy: input.uploadedBy,
    area: input.area,
    filename: input.filename,
    relativePath: effectiveRelativePath,
  })
  const isAgentDeliverableReadme =
    input.uploadedBy === 'agent' &&
    input.area === 'deliverables' &&
    isPinnedReadmeFile({ filename: input.filename, path: effectiveRelativePath })

  const { project } = await runUploadPreCheck(ctx, {
    projectId: input.projectId,
    expectedSubject: input.expectedSubject,
    uploadedBy: input.uploadedBy,
    allowLockedConsultUpload: input.allowLockedConsultUpload,
    maxProjectStorageBytes: input.maxProjectStorageBytes,
    incomingBytes: input.data.byteLength,
    replaceableDeliverablePath: canInPlaceDeliverable ? effectiveRelativePath : undefined,
  })

  const fileId = `fil_${randomUUID().slice(0, 12)}`
  const stored = await ctx.storage.writeProjectFile({
    subject: project.subject,
    projectId: project.id,
    area: input.area,
    fileId,
    relativePath: effectiveRelativePath,
    data: input.data,
    expectedSha256: input.expectedSha256,
  })

  const maxStorage = Number(input.maxProjectStorageBytes ?? 0)
  const enforceStorageQuota = Number.isFinite(maxStorage) && maxStorage > 0

  try {
    if (canInPlaceDeliverable || isAgentDeliverableReadme || enforceStorageQuota) {
      const txOutcome = await withTransaction(ctx.pool, (client) =>
        commitUploadedProjectFileTx(ctx, client, {
          project,
          fileId,
          area: input.area,
          relativePath: effectiveRelativePath,
          filename: input.filename,
          mimeType: input.mimeType,
          version: input.version,
          versionMode: input.versionMode,
          emitFileUpdatedEvent: input.emitFileUpdatedEvent,
          lifecycleBucket: input.lifecycleBucket,
          uploadedBy: input.uploadedBy,
          agentId: input.agentId,
          stored,
          canInPlaceDeliverable,
          isAgentDeliverableReadme,
          maxProjectStorageBytes: enforceStorageQuota ? maxStorage : 0,
          createQuotaError: createProjectStorageQuotaError,
        }),
      )

      if (txOutcome.cleanupNewBlob) {
        await ctx.storage.deleteStoredFile(stored.storageRelPath).catch(() => {})
      }
      if (txOutcome.cleanupOldBlobPath) {
        await safelyDeleteUnreferencedBlob(ctx, txOutcome.cleanupOldBlobPath, stored.storageRelPath)
      }
      if (txOutcome.event) {
        ctx.notifyProject(project.id, txOutcome.event)
      }
      if (txOutcome.artifactTouched) {
        await ctx.notifyArtifactsForFiles?.(project.id, [txOutcome.file.id], 'version_bumped')
      }
      return {
        ...txOutcome.file,
        ...(txOutcome.unchanged ? { unchanged: true } : {}),
        created: txOutcome.created,
      }
    }

    const { rows } = await ctx.pool.query(
      `INSERT INTO sandbox_files (
         id, project_id, subject, area, lifecycle_bucket, path, filename, mime_type,
         bytes, sha256, version, uploaded_by, storage_rel_path, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW(), NOW())
       RETURNING *`,
      [
        fileId,
        project.id,
        project.subject,
        input.area,
        input.lifecycleBucket ?? null,
        effectiveRelativePath,
        input.filename,
        input.mimeType,
        stored.bytes,
        stored.sha256,
        input.version ?? null,
        input.uploadedBy,
        stored.storageRelPath,
      ],
    )
    return { ...mapSandboxFile(rows[0]!), created: true }
  } catch (err) {
    await ctx.storage.deleteStoredFile(stored.storageRelPath).catch(() => {})
    throw err
  }
}

export async function uploadProjectFileStream(
  ctx: StoreDomainContext,
  input: UploadProjectFileStreamInput,
): Promise<UploadedSandboxFileResult> {
  if (input.declaredBytes !== undefined && input.declaredBytes > input.maxFileBytes) {
    throw new HttpError(
      413,
      'payload_too_large',
      `Request body exceeds maximum size (${input.maxFileBytes} bytes)`,
    )
  }

  const effectiveRelativePath =
    input.area === 'deliverables'
      ? resolveBareDirectoryUploadPath(input.relativePath, input.filename)
      : input.relativePath

  if (
    input.uploadedBy === 'agent' &&
    (isUserMemoryPath(effectiveRelativePath) || isUserMemoryPath(input.filename))
  ) {
    throw createUserMemoryReadOnlyError()
  }

  const canInPlaceDeliverable = isDeliverableInPlaceCandidate({
    uploadedBy: input.uploadedBy,
    area: input.area,
    filename: input.filename,
    relativePath: effectiveRelativePath,
  })
  const isAgentDeliverableReadme =
    input.uploadedBy === 'agent' &&
    input.area === 'deliverables' &&
    isPinnedReadmeFile({ filename: input.filename, path: effectiveRelativePath })

  const maxStorage = Number(input.maxProjectStorageBytes ?? 0)
  const enforceStorageQuota = Number.isFinite(maxStorage) && maxStorage > 0

  const { project, usedBytes, replaceableBytes } = await runUploadPreCheck(ctx, {
    projectId: input.projectId,
    expectedSubject: input.expectedSubject,
    uploadedBy: input.uploadedBy,
    allowLockedConsultUpload: input.allowLockedConsultUpload,
    maxProjectStorageBytes: enforceStorageQuota ? maxStorage : 0,
    incomingBytes: input.declaredBytes,
    replaceableDeliverablePath: canInPlaceDeliverable ? effectiveRelativePath : undefined,
  })

  const fileId = `fil_${randomUUID().slice(0, 12)}`
  const effectiveUsed = Math.max(0, usedBytes - replaceableBytes)
  const remainingBytes = enforceStorageQuota ? Math.max(0, maxStorage - effectiveUsed) : undefined
  const stored = await ctx.storage.writeProjectFileFromStream({
    subject: project.subject,
    projectId: project.id,
    area: input.area,
    fileId,
    relativePath: effectiveRelativePath,
    stream: input.stream,
    maxBytes: input.maxFileBytes,
    maxRemainingProjectBytes: remainingBytes,
    createQuotaError: enforceStorageQuota
      ? () => createProjectStorageQuotaError(usedBytes, maxStorage)
      : undefined,
    expectedSha256: input.expectedSha256,
  })

  try {
    if (canInPlaceDeliverable || isAgentDeliverableReadme || enforceStorageQuota) {
      const txOutcome = await withTransaction(ctx.pool, (client) =>
        commitUploadedProjectFileTx(ctx, client, {
          project,
          fileId,
          area: input.area,
          relativePath: effectiveRelativePath,
          filename: input.filename,
          mimeType: input.mimeType,
          version: input.version,
          versionMode: input.versionMode,
          emitFileUpdatedEvent: input.emitFileUpdatedEvent,
          lifecycleBucket: input.lifecycleBucket,
          uploadedBy: input.uploadedBy,
          agentId: input.agentId,
          stored,
          canInPlaceDeliverable,
          isAgentDeliverableReadme,
          maxProjectStorageBytes: enforceStorageQuota ? maxStorage : 0,
          createQuotaError: createProjectStorageQuotaError,
        }),
      )

      if (txOutcome.cleanupNewBlob) {
        await ctx.storage.deleteStoredFile(stored.storageRelPath).catch(() => {})
      }
      if (txOutcome.cleanupOldBlobPath) {
        await safelyDeleteUnreferencedBlob(ctx, txOutcome.cleanupOldBlobPath, stored.storageRelPath)
      }
      if (txOutcome.event) {
        ctx.notifyProject(project.id, txOutcome.event)
      }
      if (txOutcome.artifactTouched) {
        await ctx.notifyArtifactsForFiles?.(project.id, [txOutcome.file.id], 'version_bumped')
      }
      return {
        ...txOutcome.file,
        ...(txOutcome.unchanged ? { unchanged: true } : {}),
        created: txOutcome.created,
      }
    }

    const { rows } = await ctx.pool.query(
      `INSERT INTO sandbox_files (
         id, project_id, subject, area, lifecycle_bucket, path, filename, mime_type,
         bytes, sha256, version, uploaded_by, storage_rel_path, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW(), NOW())
       RETURNING *`,
      [
        fileId,
        project.id,
        project.subject,
        input.area,
        input.lifecycleBucket ?? null,
        effectiveRelativePath,
        input.filename,
        input.mimeType,
        stored.bytes,
        stored.sha256,
        input.version ?? null,
        input.uploadedBy,
        stored.storageRelPath,
      ],
    )
    return { ...mapSandboxFile(rows[0]!), created: true }
  } catch (err) {
    await ctx.storage.deleteStoredFile(stored.storageRelPath).catch(() => {})
    throw err
  }
}
