import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  BridgeSpaceOrganizeRequestSchema,
  SafeRelativePathSchema,
  SaveDraftFileRequestSchema,
  type BridgeExternalRefFileDescriptor,
  type BridgeSpaceOrganizeResponse,
  type BridgeSpaceOrganizeResultItem,
  type DirectoryIndex,
  type ProjectEvent,
  type ProjectUsageSummary,
  type SandboxArea,
  type SandboxFile,
  type SandboxFileDescriptor,
  type SharedSpacesSnapshot,
  type VaultItem,
  type VaultProfile,
  type Project,
  type WorkspaceTreeFileItem,
  type WorkspaceTreeResponse,
  type WorkspaceTreeRootNode,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { signPresignUploadToken, verifyPresignUploadToken } from '../../storage/presign-token.ts'
import { mapSandboxFile, mapVaultItem, mapVaultProfile, toIso } from '../shared/mappers.ts'
import {
  shouldHideWorkingArea,
  type ProjectAccessContext,
  type StoreDomainContext,
} from '../shared/types.ts'
import {
  LifecycleBucketSchema,
  bucketToDefaultArea,
  generateUniqueSiblingName,
  joinRelativePath,
  resolveBareDirectoryUploadPath,
  splitParentAndName,
  type LifecycleBucket,
} from './tree-crud-schemas.ts'
import {
  isPinnedReadmeFile,
  normalizePathWithoutAreaPrefix,
  resolveEffectiveBucket,
} from './tree-taxonomy.ts'
import { buildProjectDirectoryIndex } from './dir-index-builder.ts'
import {
  commitUploadedProjectFileTx,
  isDeliverableInPlaceCandidate,
  isSha256Equal,
  type UploadedSandboxFileResult,
} from './deliverable-versioning.ts'

function formatStorageQuotaLabel(bytes: number): string {
  const n = Math.max(0, Number(bytes || 0))
  if (n >= 1024 * 1024 * 1024) {
    const gb = n / (1024 * 1024 * 1024)
    return Number.isInteger(gb) ? `${gb} GB` : `${gb.toFixed(2)} GB`
  }
  if (n >= 1024 * 1024) {
    const mb = n / (1024 * 1024)
    return Number.isInteger(mb) ? `${mb} MB` : `${mb.toFixed(1)} MB`
  }
  if (n >= 1024) {
    return `${(n / 1024).toFixed(1)} KB`
  }
  return `${n} B`
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i

export const InstantCheckFileItemSchema = z.object({
  clientKey: z.string().trim().min(1).max(200),
  filename: z.string().trim().min(1).max(260),
  relativePath: SafeRelativePathSchema.optional(),
  bytes: z.number().int().nonnegative(),
  sha256: z
    .string()
    .trim()
    .regex(SHA256_HEX_RE, 'sha256 must be a 64-character hex string')
    .transform((s) => s.toLowerCase())
    .optional(),
  mimeType: z.string().trim().min(1).max(200).optional(),
})

export const InstantCheckFilesRequestSchema = z.object({
  items: z.array(InstantCheckFileItemSchema).max(500),
})

const PresignProjectUploadRequestSchema = z.object({
  filename: z
    .string()
    .trim()
    .min(1)
    .max(260)
    .refine(
      (v) => v !== '.' && v !== '..' && !/[\u0000-\u001f\u007f/\\]/.test(v),
      'filename must not contain path separators or control characters',
    ),
  relativePath: z.string().trim().min(1).max(1024).optional(),
  mimeType: z.string().trim().min(1).max(200).optional(),
  bytes: z.number().int().nonnegative(),
  sha256: z
    .string()
    .trim()
    .regex(/^[a-f0-9]{64}$/i, 'sha256 must be a 64-character hex string')
    .transform((v) => v.toLowerCase())
    .optional(),
  area: z.enum(['inputs', 'working', 'deliverables']).optional(),
  lifecycleBucket: LifecycleBucketSchema.optional(),
  collisionMode: z.enum(['ask', 'replace', 'copy']).optional(),
  replaceFileId: z.string().trim().min(1).max(128).optional(),
})

const CompletePresignedUploadRequestSchema = z.object({
  uploadToken: z.string().trim().min(1).max(8192),
  sha256: z
    .string()
    .trim()
    .regex(/^[a-f0-9]{64}$/i, 'sha256 must be a 64-character hex string')
    .transform((v) => v.toLowerCase())
    .optional(),
})

export interface PresignedProjectUploadResponse {
  uploadToken: string
  fileId: string
  key: string
  uploadUrl: string
  method: 'PUT'
  headers: Record<string, string>
  expiresAt: string
  expiresInSeconds: number
}

export type InstantCheckFileResult =
  | { clientKey: string; status: 'already_exists'; file: SandboxFile }
  | { clientKey: string; status: 'instant_deduped'; file: SandboxFile }
  | { clientKey: string; status: 'quota_exceeded'; error: string }
  | { clientKey: string; status: 'upload_required' }

function normalizeLookupPath(raw: string): string {
  return String(raw || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .trim()
}

function findAlreadyExistsRow(
  rows: Array<Record<string, unknown>>,
  item: { filename: string; relativePath?: string; bytes: number; sha256?: string },
): Record<string, unknown> | null {
  const normFilename = normalizeLookupPath(item.filename)
  const normRelPath = item.relativePath ? normalizeLookupPath(item.relativePath) : null
  for (const row of rows) {
    if (Number(row.bytes) !== item.bytes) continue
    if (item.sha256 && String(row.sha256 || '').toLowerCase() !== item.sha256) continue
    const rowPath = normalizeLookupPath(String(row.path ?? ''))
    const rowFilename = normalizeLookupPath(String(row.filename ?? ''))
    if (normRelPath !== null) {
      if (rowPath === normRelPath) return row
      if (rowFilename === normFilename && (!rowPath.includes('/') || !normRelPath.includes('/'))) {
        return row
      }
    } else if (rowFilename === normFilename || rowPath === normFilename) {
      return row
    }
  }
  return null
}

function isControlOrUnsafeName(value: string): boolean {
  return /[\u0000-\u001f\u007f\\]/.test(value)
}

function isHiddenInternalSpaceFile(filename: string, relPath: string, mimeType: string): boolean {
  const cleanName = String(filename || '').trim()
  const cleanPath = String(relPath || '').replace(/\\/g, '/').trim()
  const mime = String(mimeType || '').toLowerCase()
  if (mime.startsWith('audio/')) return true
  if (cleanName.startsWith('.ar-') || cleanPath.startsWith('.ar-') || cleanPath.includes('/.ar-')) {
    return true
  }
  if (cleanPath.startsWith('working/specialists/') || cleanPath.startsWith('specialists/')) {
    return true
  }
  return false
}

function normalizeOrganizeTargetPath(input: {
  targetFolder: string
  targetFilename?: string
  currentFilename: string
}): { cleanFolder: string; finalFilename: string; newPath: string } {
  const rawFolder = String(input.targetFolder ?? '').trim()
  if (
    isControlOrUnsafeName(rawFolder) ||
    rawFolder.startsWith('/') ||
    /^[A-Za-z]:/.test(rawFolder) ||
    rawFolder.includes('//')
  ) {
    throw new HttpError(
      400,
      'invalid_target_path',
      `Invalid targetFolder "${rawFolder}": must be a clean relative POSIX path without traversal or leading slashes`,
    )
  }

  const cleanFolder = rawFolder.replace(/\/+$/, '')
  if (cleanFolder.length > 0) {
    const segments = cleanFolder.split('/')
    for (const seg of segments) {
      if (!seg || seg === '.' || seg === '..' || seg.startsWith('.ar-')) {
        throw new HttpError(
          400,
          'invalid_target_path',
          `Invalid folder segment "${seg}" in targetFolder "${rawFolder}"`,
        )
      }
    }
  }

  const finalFilename =
    input.targetFilename !== undefined
      ? String(input.targetFilename).trim()
      : String(input.currentFilename || '').trim()
  if (
    !finalFilename ||
    finalFilename.length > 200 ||
    finalFilename === '.' ||
    finalFilename === '..' ||
    finalFilename.includes('/') ||
    isControlOrUnsafeName(finalFilename) ||
    finalFilename.startsWith('.ar-')
  ) {
    throw new HttpError(
      400,
      'invalid_target_path',
      `Invalid targetFilename "${finalFilename}": must be a plain filename without path separators`,
    )
  }

  const newPath = cleanFolder ? `${cleanFolder}/${finalFilename}` : finalFilename
  if (
    newPath.startsWith('working/specialists/') ||
    newPath.startsWith('specialists/') ||
    newPath.startsWith('.ar-') ||
    newPath.includes('/.ar-')
  ) {
    throw new HttpError(
      400,
      'invalid_target_path',
      `Target path "${newPath}" uses a reserved internal directory prefix`,
    )
  }

  const parsed = SafeRelativePathSchema.safeParse(newPath)
  if (!parsed.success) {
    throw new HttpError(
      400,
      'invalid_target_path',
      `Target path "${newPath}" failed relative path validation: ${parsed.error.issues[0]?.message ?? 'invalid path'}`,
    )
  }

  return { cleanFolder, finalFilename, newPath: parsed.data }
}

export function createProjectStorageQuotaError(usedBytes: number, maxProjectStorageBytes: number): HttpError {
  return new HttpError(
    413,
    'project_storage_quota_exceeded',
    `项目存储空间已达到上限（当前已用 ${formatStorageQuotaLabel(usedBytes)} / 额度 ${formatStorageQuotaLabel(maxProjectStorageBytes)}），请清理不需要的文件后重试`,
    { usedBytes, maxProjectStorageBytes },
  )
}

export class SandboxFilesDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  private async getProjectStorageUsedBytes(
    queryable: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> },
    projectId: string,
  ): Promise<number> {
    const res = await queryable.query(
      `SELECT COALESCE(SUM(bytes), 0)::BIGINT AS total_bytes
       FROM sandbox_files
       WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL`,
      [projectId],
    )
    return Number(res.rows[0]?.total_bytes ?? 0)
  }

  private async runUploadPreCheck(input: {
    projectId: string
    expectedSubject?: string | ProjectAccessContext
    uploadedBy: 'customer' | 'agent'
    allowLockedConsultUpload?: boolean
    maxProjectStorageBytes?: number
    incomingBytes?: number
    replaceableDeliverablePath?: string
  }): Promise<{ project: Project; usedBytes: number; replaceableBytes: number }> {
    const maxStorage = Number(input.maxProjectStorageBytes ?? 0)
    const enforceStorageQuota = Number.isFinite(maxStorage) && maxStorage > 0

    if (input.uploadedBy === 'customer') {
      let project: Project
      let usedBytes = 0
      let quotaUnblockedEvents: ProjectEvent[] = []
      let quotaUpdatedSummary: ProjectUsageSummary | null = null

      try {
        const preCheck = await withTransaction(this.ctx.pool, async (client) => {
          const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
            input.projectId,
          ])
          if (!projRes.rows[0]) {
            throw new HttpError(404, 'project_not_found', `Project not found: ${input.projectId}`)
          }
          const proj = this.ctx.mapProjectRow(projRes.rows[0])
          this.ctx.requireProjectAccess(proj, input.expectedSubject)
          if (projRes.rows[0].purged_at) {
            throw new HttpError(
              409,
              'project_purged',
              `Project ${proj.id} has been purged and can no longer accept file uploads`,
            )
          }
          if (proj.status === 'cancelled' || proj.status === 'completed') {
            throw new HttpError(
              409,
              'project_closed',
              `Project ${proj.id} is ${proj.status} and can no longer accept file uploads`,
            )
          }
          if (
            !input.allowLockedConsultUpload &&
            proj.workflowMode === 'consult' &&
            !proj.uploadUnlocked
          ) {
            const isZeroCost =
              this.ctx.container.pricingPolicy?.outcomeFees?.initialDraftCredits === 0 &&
              !this.ctx.container.pricingPolicy?.holdOnApprovalGate
            throw new HttpError(
              403,
              'upload_locked',
              isZeroCost
                ? '当前处于需求沟通阶段，请先确认方案后再上传材料。'
                : '当前处于咨询阶段，请先确认方案并完成付款后再上传材料。',
            )
          }
          const quotaCheck = await this.ctx.assertProjectQuotaAllowsExecutionTx(
            client,
            projRes.rows[0],
            proj.subject,
          )
          let currentUsedBytes = 0
          if (enforceStorageQuota) {
            currentUsedBytes = await this.getProjectStorageUsedBytes(client, proj.id)
            const incoming = input.incomingBytes !== undefined ? Math.max(0, input.incomingBytes) : 0
            if (currentUsedBytes >= maxStorage || (input.incomingBytes !== undefined && currentUsedBytes + incoming > maxStorage)) {
              throw createProjectStorageQuotaError(currentUsedBytes, maxStorage)
            }
          }
          return {
            project: proj,
            usedBytes: currentUsedBytes,
            unblockedEvents: quotaCheck.unblockedEvents,
            updatedUsageSummary: quotaCheck.updatedUsageSummary,
          }
        })
        project = preCheck.project
        usedBytes = preCheck.usedBytes
        quotaUnblockedEvents = preCheck.unblockedEvents
        quotaUpdatedSummary = preCheck.updatedUsageSummary
      } catch (err) {
        if (err instanceof HttpError && err.details?.syncBlocked) {
          await this.ctx.markProjectBlockedInsufficientCredits(input.projectId)
        } else if (err instanceof HttpError && err.details?.syncMemberBlocked) {
          await this.ctx.markProjectBlockedMemberLimit(input.projectId)
        }
        throw err
      }
      for (const evt of quotaUnblockedEvents) {
        this.ctx.notifyProject(project.id, evt)
      }
      if (quotaUpdatedSummary) {
        this.ctx.notifyUsageStatus(project.id, quotaUpdatedSummary)
      }
      return { project, usedBytes, replaceableBytes: 0 }
    }

    const projRes = await this.ctx.pool.query(`SELECT * FROM projects WHERE id = $1`, [input.projectId])
    if (!projRes.rows[0]) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${input.projectId}`)
    }
    const project = this.ctx.mapProjectRow(projRes.rows[0])
    this.ctx.requireProjectAccess(project, input.expectedSubject)
    if (projRes.rows[0].purged_at) {
      throw new HttpError(
        409,
        'project_purged',
        `Project ${project.id} has been purged and can no longer accept file uploads`,
      )
    }
    if (project.status === 'cancelled' || project.status === 'completed') {
      throw new HttpError(
        409,
        'project_closed',
        `Project ${project.id} is ${project.status} and can no longer accept file uploads`,
      )
    }
    let usedBytes = 0
    let replaceableBytes = 0
    if (enforceStorageQuota) {
      usedBytes = await this.getProjectStorageUsedBytes(this.ctx.pool, project.id)
      if (input.replaceableDeliverablePath) {
        const curRes = await this.ctx.pool.query(
          `SELECT bytes FROM sandbox_files
           WHERE project_id = $1 AND area = 'deliverables' AND path = $2
             AND purged_at IS NULL AND deleted_at IS NULL
           ORDER BY created_at DESC LIMIT 1`,
          [project.id, input.replaceableDeliverablePath],
        )
        replaceableBytes = Number(curRes.rows[0]?.bytes ?? 0)
      }
      const effectiveUsed = Math.max(0, usedBytes - replaceableBytes)
      const incoming = input.incomingBytes !== undefined ? Math.max(0, input.incomingBytes) : 0
      if (
        (input.incomingBytes === undefined && effectiveUsed >= maxStorage) ||
        (input.incomingBytes !== undefined && effectiveUsed + incoming > maxStorage)
      ) {
        throw createProjectStorageQuotaError(usedBytes, maxStorage)
      }
    }
    return { project, usedBytes, replaceableBytes }
  }

  async uploadFile(input: {
    projectId: string
    expectedSubject?: string | ProjectAccessContext
    area: SandboxArea
    relativePath: string
    filename: string
    mimeType: string
    version?: string
    lifecycleBucket?: LifecycleBucket | null
    uploadedBy: 'customer' | 'agent'
    agentId?: string
    data: Uint8Array
    expectedSha256?: string
    allowLockedConsultUpload?: boolean
    maxProjectStorageBytes?: number
  }): Promise<UploadedSandboxFileResult> {
    const effectiveRelativePath =
      input.area === 'deliverables'
        ? resolveBareDirectoryUploadPath(input.relativePath, input.filename)
        : input.relativePath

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

    const { project } = await this.runUploadPreCheck({
      projectId: input.projectId,
      expectedSubject: input.expectedSubject,
      uploadedBy: input.uploadedBy,
      allowLockedConsultUpload: input.allowLockedConsultUpload,
      maxProjectStorageBytes: input.maxProjectStorageBytes,
      incomingBytes: input.data.byteLength,
      replaceableDeliverablePath: canInPlaceDeliverable ? effectiveRelativePath : undefined,
    })

    const fileId = `fil_${randomUUID().slice(0, 12)}`
    const stored = await this.ctx.storage.writeProjectFile({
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
        const txOutcome = await withTransaction(this.ctx.pool, (client) =>
          commitUploadedProjectFileTx(this.ctx, client, {
            project,
            fileId,
            area: input.area,
            relativePath: effectiveRelativePath,
            filename: input.filename,
            mimeType: input.mimeType,
            version: input.version,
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
          await this.ctx.storage.deleteStoredFile(stored.storageRelPath).catch(() => {})
        }
        if (txOutcome.event) {
          this.ctx.notifyProject(project.id, txOutcome.event)
        }
        if (txOutcome.artifactTouched) {
          await this.ctx.notifyArtifactsForFiles?.(project.id, [txOutcome.file.id], 'version_bumped')
        }
        return {
          ...txOutcome.file,
          ...(txOutcome.unchanged ? { unchanged: true } : {}),
          created: txOutcome.created,
        }
      }

      const { rows } = await this.ctx.pool.query(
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
      await this.ctx.storage.deleteStoredFile(stored.storageRelPath).catch(() => {})
      throw err
    }
  }

  async uploadFileStream(input: {
    projectId: string
    expectedSubject?: string | ProjectAccessContext
    area: SandboxArea
    relativePath: string
    filename: string
    mimeType: string
    version?: string
    lifecycleBucket?: LifecycleBucket | null
    uploadedBy: 'customer' | 'agent'
    agentId?: string
    stream: AsyncIterable<Buffer | Uint8Array | string>
    maxFileBytes: number
    maxProjectStorageBytes?: number
    declaredBytes?: number
    expectedSha256?: string
    allowLockedConsultUpload?: boolean
  }): Promise<UploadedSandboxFileResult> {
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

    const { project, usedBytes, replaceableBytes } = await this.runUploadPreCheck({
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
    const stored = await this.ctx.storage.writeProjectFileFromStream({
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
        const txOutcome = await withTransaction(this.ctx.pool, (client) =>
          commitUploadedProjectFileTx(this.ctx, client, {
            project,
            fileId,
            area: input.area,
            relativePath: effectiveRelativePath,
            filename: input.filename,
            mimeType: input.mimeType,
            version: input.version,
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
          await this.ctx.storage.deleteStoredFile(stored.storageRelPath).catch(() => {})
        }
        if (txOutcome.event) {
          this.ctx.notifyProject(project.id, txOutcome.event)
        }
        if (txOutcome.artifactTouched) {
          await this.ctx.notifyArtifactsForFiles?.(project.id, [txOutcome.file.id], 'version_bumped')
        }
        return {
          ...txOutcome.file,
          ...(txOutcome.unchanged ? { unchanged: true } : {}),
          created: txOutcome.created,
        }
      }

      const { rows } = await this.ctx.pool.query(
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
      await this.ctx.storage.deleteStoredFile(stored.storageRelPath).catch(() => {})
      throw err
    }
  }

  async instantCheckProjectFiles(input: {
    projectId: string
    expectedSubject?: string | ProjectAccessContext
    rawBody: unknown
    maxProjectStorageBytes?: number
    maxFileBytes?: number
  }): Promise<{ results: InstantCheckFileResult[] }> {
    const body = InstantCheckFilesRequestSchema.parse(input.rawBody)
    const normalizedItems = body.items.map((item) => ({
      ...item,
      effectiveRelativePath: SafeRelativePathSchema.parse(item.relativePath ?? item.filename),
    }))

    // Enforce identical access, purged, closed, uploadUnlocked, and manual_release / quota guards as POST /files.
    // Pass maxProjectStorageBytes: 0 here so already_exists skips never fail even when project is near quota;
    // instant_deduped enforces MAX_PROJECT_STORAGE_BYTES atomically per item below.
    const { project } = await this.runUploadPreCheck({
      projectId: input.projectId,
      expectedSubject: input.expectedSubject,
      uploadedBy: 'customer',
      maxProjectStorageBytes: 0,
    })

    if (normalizedItems.length === 0) {
      return { results: [] }
    }

    // Strictly scoped to THIS SAME project_id + active non-purged inputs ONLY (zero cross-project/cross-tenant oracle,
    // and never exposes hidden manual_release working/ files).
    const activeRes = await this.ctx.pool.query(
      `SELECT *
       FROM sandbox_files
       WHERE project_id = $1 AND area = 'inputs' AND purged_at IS NULL AND deleted_at IS NULL
       ORDER BY created_at ASC`,
      [project.id],
    )
    const activeRows: Array<Record<string, unknown>> = []
    const rowsByPath = new Map<string, Array<Record<string, unknown>>>()
    const rowsByFilename = new Map<string, Array<Record<string, unknown>>>()
    const rowsByHashBytes = new Map<string, Array<Record<string, unknown>>>()

    const indexActiveRow = (row: Record<string, unknown>) => {
      activeRows.push(row)
      const pKey = normalizeLookupPath(String(row.path ?? ''))
      const fKey = normalizeLookupPath(String(row.filename ?? ''))
      const sha = String(row.sha256 || '').toLowerCase()
      const bytes = Number(row.bytes)
      if (pKey) {
        const list = rowsByPath.get(pKey)
        if (list) list.push(row)
        else rowsByPath.set(pKey, [row])
      }
      if (fKey) {
        const list = rowsByFilename.get(fKey)
        if (list) list.push(row)
        else rowsByFilename.set(fKey, [row])
      }
      if (sha && Number.isFinite(bytes)) {
        const hbKey = `${sha}:${bytes}`
        const list = rowsByHashBytes.get(hbKey)
        if (list) list.push(row)
        else rowsByHashBytes.set(hbKey, [row])
      }
    }

    for (const row of activeRes.rows) {
      indexActiveRow(row)
    }

    const findExistingIndexed = (item: {
      filename: string
      relativePath?: string
      bytes: number
      sha256?: string
    }): Record<string, unknown> | null => {
      const normFilename = normalizeLookupPath(item.filename)
      const normRelPath = item.relativePath ? normalizeLookupPath(item.relativePath) : null
      if (normRelPath !== null) {
        const byPath = rowsByPath.get(normRelPath)
        if (byPath) {
          const hit = findAlreadyExistsRow(byPath, item)
          if (hit) return hit
        }
        const byFilename = rowsByFilename.get(normFilename)
        if (byFilename) {
          const hit = findAlreadyExistsRow(byFilename, item)
          if (hit) return hit
        }
        return null
      }
      const byFilename = rowsByFilename.get(normFilename)
      if (byFilename) {
        const hit = findAlreadyExistsRow(byFilename, item)
        if (hit) return hit
      }
      const byPath = rowsByPath.get(normFilename)
      if (byPath) {
        const hit = findAlreadyExistsRow(byPath, item)
        if (hit) return hit
      }
      return null
    }

    const maxStorage = Number(input.maxProjectStorageBytes ?? 0)
    const enforceStorageQuota = Number.isFinite(maxStorage) && maxStorage > 0
    const maxFileBytes = Number(input.maxFileBytes ?? 0)
    const enforceMaxFileBytes = Number.isFinite(maxFileBytes) && maxFileBytes > 0
    let cachedUsedBytes: number | null = null

    const results: InstantCheckFileResult[] = []

    for (const item of normalizedItems) {
      // Case A: Exact resume skip (same normalized path/filename + exact bytes + matching sha256 if provided)
      const existingRow = findExistingIndexed(item)
      if (existingRow) {
        results.push({
          clientKey: item.clientKey,
          status: 'already_exists',
          file: mapSandboxFile(existingRow),
        })
        continue
      }

      // Case B: Same-project SHA-256 instant dedup (copies an independent blob on disk + atomic quota check)
      if (item.sha256 && (!enforceMaxFileBytes || item.bytes <= maxFileBytes)) {
        const hashCandidates = (rowsByHashBytes.get(`${item.sha256}:${item.bytes}`) ?? []).filter(
          (row) => Boolean(String(row.storage_rel_path || '').trim()),
        )

        if (hashCandidates.length > 0) {
          if (enforceStorageQuota) {
            if (cachedUsedBytes === null) {
              cachedUsedBytes = await this.getProjectStorageUsedBytes(this.ctx.pool, project.id)
            }
            if (cachedUsedBytes + item.bytes > maxStorage) {
              results.push({
                clientKey: item.clientKey,
                status: 'quota_exceeded',
                error: createProjectStorageQuotaError(cachedUsedBytes, maxStorage).message,
              })
              continue
            }
          }

          const fileId = `fil_${randomUUID().slice(0, 12)}`
          let copied: { storageRelPath: string; bytes: number; sha256: string } | null = null
          let matchedSourceRow: Record<string, unknown> | null = null

          for (const candidate of hashCandidates) {
            const candidateCopied = await this.ctx.storage.copyProjectFileBlob({
              sourceStorageRelPath: String(candidate.storage_rel_path || ''),
              expectedSourceSha256: item.sha256,
              expectedBytes: item.bytes,
              subject: project.subject,
              projectId: project.id,
              area: 'inputs',
              fileId,
              relativePath: item.effectiveRelativePath,
            })
            if (candidateCopied) {
              copied = candidateCopied
              matchedSourceRow = candidate
              break
            }
          }

          if (!copied || !matchedSourceRow) {
            results.push({ clientKey: item.clientKey, status: 'upload_required' })
            continue
          }

          const mimeType =
            item.mimeType || String(matchedSourceRow.mime_type || 'application/octet-stream')
          try {
            const txOutcome = await withTransaction(this.ctx.pool, async (client) => {
              await client.query(`SELECT id FROM projects WHERE id = $1 FOR UPDATE`, [project.id])

              // Re-check concurrent race for already_exists inside the project lock
              const raceRes = await client.query(
                `SELECT *
                 FROM sandbox_files
                 WHERE project_id = $1 AND area = 'inputs' AND purged_at IS NULL AND deleted_at IS NULL AND bytes = $2
                   AND (path = $3 OR filename = $4)`,
                [project.id, item.bytes, item.effectiveRelativePath, item.filename],
              )
              const concurrentExisting = findAlreadyExistsRow(raceRes.rows, item)
              if (concurrentExisting) {
                return { kind: 'already_exists' as const, row: concurrentExisting }
              }

              let currentUsed = 0
              if (enforceStorageQuota) {
                currentUsed = await this.getProjectStorageUsedBytes(client, project.id)
                if (currentUsed + copied!.bytes > maxStorage) {
                  return { kind: 'quota_exceeded' as const, usedBytes: currentUsed }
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
                  item.effectiveRelativePath,
                  item.filename,
                  mimeType,
                  copied!.bytes,
                  copied!.sha256,
                  copied!.storageRelPath,
                ],
              )
              await client.query(`UPDATE projects SET updated_at = NOW() WHERE id = $1`, [
                project.id,
              ])
              return {
                kind: 'instant_deduped' as const,
                row: rows[0]!,
                usedBytesAfter: currentUsed + copied!.bytes,
              }
            })

            if (txOutcome.kind === 'already_exists') {
              await this.ctx.storage.deleteStoredFile(copied.storageRelPath).catch(() => {})
              indexActiveRow(txOutcome.row)
              results.push({
                clientKey: item.clientKey,
                status: 'already_exists',
                file: mapSandboxFile(txOutcome.row),
              })
              continue
            }

            if (txOutcome.kind === 'quota_exceeded') {
              await this.ctx.storage.deleteStoredFile(copied.storageRelPath).catch(() => {})
              cachedUsedBytes = txOutcome.usedBytes
              results.push({
                clientKey: item.clientKey,
                status: 'quota_exceeded',
                error: createProjectStorageQuotaError(txOutcome.usedBytes, maxStorage).message,
              })
              continue
            }

            if (enforceStorageQuota) {
              cachedUsedBytes = txOutcome.usedBytesAfter
            }
            indexActiveRow(txOutcome.row)
            results.push({
              clientKey: item.clientKey,
              status: 'instant_deduped',
              file: mapSandboxFile(txOutcome.row),
            })
            continue
          } catch (err) {
            await this.ctx.storage.deleteStoredFile(copied.storageRelPath).catch(() => {})
            throw err
          }
        }
      }

      // Case C: Full streaming upload required
      results.push({ clientKey: item.clientKey, status: 'upload_required' })
    }

    return { results }
  }

  async listProjectFiles(
    projectId: string,
    expectedSubject?: string | ProjectAccessContext,
  ): Promise<SandboxFile[]> {
    const project = await this.ctx.getProjectOrThrow(projectId, expectedSubject)
    const hideWorking = shouldHideWorkingArea(project, expectedSubject)
    const { rows } = await this.ctx.pool.query(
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

  async getFileForDownload(
    projectId: string,
    fileId: string,
    expectedSubject?: string | ProjectAccessContext,
  ): Promise<{ meta: SandboxFile; bytes: Uint8Array }> {
    const project = await this.ctx.getProjectOrThrow(projectId, expectedSubject)
    const hideWorking = shouldHideWorkingArea(project, expectedSubject)
    const { rows } = await this.ctx.pool.query(
      `SELECT * FROM sandbox_files WHERE id = $1 AND project_id = $2 AND purged_at IS NULL AND deleted_at IS NULL`,
      [fileId, projectId],
    )
    if (!rows[0] || (hideWorking && String(rows[0].area) === 'working')) {
      throw new HttpError(404, 'file_not_found', `Sandbox file not found: ${fileId}`)
    }
    const meta = mapSandboxFile(rows[0])
    const bytes = await this.ctx.storage.readStoredFile(rows[0].storage_rel_path as string, meta.sha256)
    return { meta, bytes }
  }

  async deleteProjectFile(
    projectId: string,
    fileId: string,
    expectedAccess: string | ProjectAccessContext,
  ): Promise<{ deleted: true; id: string; area: SandboxArea; filename: string }> {
    const txRes = await withTransaction(this.ctx.pool, async (client) => {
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
      await this.ctx.storage.deleteStoredFile(txRes.storageRelPath).catch(() => {})
    }
    return {
      deleted: true,
      id: txRes.id,
      area: txRes.area,
      filename: txRes.filename,
    }
  }

  async saveWorkingDraftFile(
    projectId: string,
    fileId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
    maxFileBytes: number = this.ctx.container.bridgePolicy.maxFileBytes,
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
      result = await withTransaction(this.ctx.pool, async (client) => {
        const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
          projectId,
        ])
        if (!projRes.rows[0]) {
          throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
        }
        const project = this.ctx.mapProjectRow(projRes.rows[0])
        this.ctx.requireProjectAccess(project, expectedAccess)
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
        const quotaCheck = await this.ctx.assertProjectQuotaAllowsExecutionTx(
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
            const stored = await this.ctx.storage.writeProjectFile({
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
          const stored = await this.ctx.storage.writeProjectFile({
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
        const stored = await this.ctx.storage.writeProjectFile({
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
        await this.ctx.storage.deleteStoredFile(relPath).catch(() => {})
      }
      if (err instanceof HttpError && err.details?.syncBlocked) {
        await this.ctx.markProjectBlockedInsufficientCredits(projectId)
      } else if (err instanceof HttpError && err.details?.syncMemberBlocked) {
        await this.ctx.markProjectBlockedMemberLimit(projectId)
      }
      throw err
    }

    if (
      result.oldStorageRelPath &&
      result.oldStorageRelPath !== result.newStorageRelPath
    ) {
      await this.ctx.storage.deleteStoredFile(result.oldStorageRelPath).catch(() => {})
    }
    for (const evt of result.unblockedEvents) {
      this.ctx.notifyProject(projectId, evt)
    }
    if (result.updatedUsageSummary) {
      this.ctx.notifyUsageStatus(projectId, result.updatedUsageSummary)
    }

    return {
      file: result.file,
      forkedFromArea: result.forkedFromArea,
      ...(result.unchanged ? { unchanged: true } : {}),
    }
  }


  async getSandboxManifest(projectId: string): Promise<{
    project: Project
    files: SandboxFileDescriptor[]
    vault: { profile: VaultProfile; items: VaultItem[] } | null
    externalRefs?: BridgeExternalRefFileDescriptor[]
    directoryIndex?: DirectoryIndex
  }> {
    const project = await this.ctx.getProjectOrThrow(projectId)
    const projectFiles = await this.listProjectFiles(projectId)
    const files = projectFiles.map((meta) => ({
      ...meta,
      downloadPath: `/api/bridge/v1/projects/${encodeURIComponent(project.id)}/sandbox/files/${encodeURIComponent(meta.id)}/content`,
    }))
    const externalRefs = (await this.ctx.listBridgeExternalRefDescriptors?.(project.id)) ?? []
    const directoryIndex = buildProjectDirectoryIndex({
      projectId: project.id,
      files: projectFiles,
      hideWorking: false,
    })

    let vault: { profile: VaultProfile; items: VaultItem[] } | null = null
    if (project.mountedVaultProfileId) {
      const profRes = await this.ctx.pool.query(
        `SELECT * FROM vault_profiles WHERE id = $1 AND subject = $2`,
        [project.mountedVaultProfileId, project.subject],
      )
      if (profRes.rows[0]) {
        const profile = mapVaultProfile(profRes.rows[0])
        const itemsRes = await this.ctx.pool.query(
          `SELECT * FROM vault_items WHERE profile_id = $1 ORDER BY created_at ASC`,
          [profile.id],
        )
        vault = { profile, items: itemsRes.rows.map(mapVaultItem) }
      }
    }

    return { project, files, vault, externalRefs, directoryIndex }
  }

  async createPresignedProjectUpload(input: {
    projectId: string
    expectedSubject?: string | ProjectAccessContext
    rawBody: unknown
    sessionSecret: string
    isExplicitOperator?: boolean
    maxFileBytes: number
    maxProjectStorageBytes?: number
    presignExpiresSeconds?: number
  }): Promise<PresignedProjectUploadResponse> {
    // Always verify project access before disclosing direct-upload capability
    await this.ctx.getProjectOrThrow(input.projectId, input.expectedSubject)
    if (!this.ctx.storage.supportsPresignedDirectUpload) {
      throw new HttpError(
        501,
        'direct_upload_not_configured',
        'Presigned direct object upload is not enabled when STORAGE_PROVIDER=local',
      )
    }

    const body = PresignProjectUploadRequestSchema.parse(input.rawBody)
    let relativePath = SafeRelativePathSchema.parse(body.relativePath ?? body.filename)
    let effectiveFilename = body.filename
    const mimeType = body.mimeType || 'application/octet-stream'
    const lifecycleBucket = body.lifecycleBucket
    const area: SandboxArea = lifecycleBucket
      ? bucketToDefaultArea(lifecycleBucket)
      : input.isExplicitOperator && body.area === 'working'
        ? 'working'
        : 'inputs'
    const uploadedBy: 'customer' | 'agent' =
      input.isExplicitOperator && area === 'working' ? 'agent' : 'customer'

    if (body.bytes > input.maxFileBytes) {
      throw new HttpError(
        413,
        'payload_too_large',
        `Request body exceeds maximum size (${input.maxFileBytes} bytes)`,
      )
    }

    const { project } = await this.runUploadPreCheck({
      projectId: input.projectId,
      expectedSubject: input.expectedSubject,
      uploadedBy,
      maxProjectStorageBytes: input.maxProjectStorageBytes,
      incomingBytes: body.bytes,
    })

    const hideWorking = shouldHideWorkingArea(project, input.expectedSubject)
    if (hideWorking && lifecycleBucket === 'process') {
      throw new HttpError(403, 'forbidden_bucket', '当前项目模式下不可上传至过程性材料目录')
    }
    if (isPinnedReadmeFile({ filename: effectiveFilename, path: relativePath })) {
      throw new HttpError(
        400,
        'cannot_replace_readme',
        '工程主简报 README.md 受保护，请使用简报编辑入口更新',
      )
    }

    let replaceFileId = body.replaceFileId
    if (body.collisionMode || replaceFileId) {
      const effBucket =
        lifecycleBucket ??
        resolveEffectiveBucket({ area, path: relativePath, filename: effectiveFilename, mimeType })
      const normTarget = normalizePathWithoutAreaPrefix(relativePath)
      const activeRes = await this.ctx.pool.query(
        hideWorking
          ? `SELECT * FROM sandbox_files
             WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL AND area <> 'working'
             ORDER BY created_at DESC`
          : `SELECT * FROM sandbox_files
             WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL
             ORDER BY created_at DESC`,
        [project.id],
      )
      if (replaceFileId) {
        const targetRow = activeRes.rows.find((r) => String(r.id) === replaceFileId)
        if (!targetRow) {
          throw new HttpError(404, 'file_not_found', `Sandbox file not found: ${replaceFileId}`)
        }
        if (isPinnedReadmeFile({ filename: String(targetRow.filename), path: String(targetRow.path) })) {
          throw new HttpError(
            400,
            'cannot_replace_readme',
            '工程主简报 README.md 受保护，请使用简报编辑入口更新',
          )
        }
      }
      const colliding = activeRes.rows.find((r) => {
        const rb = resolveEffectiveBucket({
          area: String(r.area),
          path: String(r.path),
          filename: String(r.filename),
          mimeType: String(r.mime_type),
          lifecycleBucket: r.lifecycle_bucket ? String(r.lifecycle_bucket) : null,
        })
        return (!effBucket || rb === effBucket) && normalizePathWithoutAreaPrefix(String(r.path)).toLowerCase() === normTarget.toLowerCase()
      })
      if (colliding && isPinnedReadmeFile({ filename: String(colliding.filename), path: String(colliding.path) })) {
        throw new HttpError(
          400,
          'cannot_replace_readme',
          '工程主简报 README.md 受保护，请使用简报编辑入口更新',
        )
      }
      if (colliding && body.collisionMode === 'ask') {
        throw new HttpError(409, 'filename_collision', '目标目录已存在同名文件', {
          existingFile: {
            id: String(colliding.id),
            filename: String(colliding.filename),
            version: colliding.version ? String(colliding.version) : `v${Number(colliding.version_num ?? 1)}`,
            versionNum: Number(colliding.version_num ?? 1),
            bytes: Number(colliding.bytes ?? 0),
            updatedAt: toIso(colliding.updated_at ?? colliding.created_at),
          },
        })
      }
      if (colliding && body.collisionMode === 'replace' && !replaceFileId) {
        replaceFileId = String(colliding.id)
      }
      if (colliding && body.collisionMode === 'copy') {
        const { parentDir, name } = splitParentAndName(normTarget)
        const sibs = new Set<string>()
        for (const r of activeRes.rows) {
          const rb = resolveEffectiveBucket({
            area: String(r.area),
            path: String(r.path),
            filename: String(r.filename),
            mimeType: String(r.mime_type),
            lifecycleBucket: r.lifecycle_bucket ? String(r.lifecycle_bucket) : null,
          })
          if (effBucket && rb !== effBucket) continue
          const p = splitParentAndName(normalizePathWithoutAreaPrefix(String(r.path)))
          if (p.parentDir.toLowerCase() === parentDir.toLowerCase()) sibs.add(p.name.toLowerCase())
        }
        effectiveFilename = generateUniqueSiblingName(name, sibs, 'copy', false)
        relativePath = joinRelativePath(parentDir, effectiveFilename)
      }
    }

    const fileId = `fil_${randomUUID().slice(0, 12)}`
    const presigned = await this.ctx.storage.createPresignedProjectPutUrl({
      subject: project.subject,
      projectId: project.id,
      area,
      fileId: replaceFileId ? `${replaceFileId}_presign_${randomUUID().slice(0, 8)}` : fileId,
      relativePath,
      contentType: mimeType,
      contentLength: body.bytes,
      expiresInSeconds: input.presignExpiresSeconds,
    })

    const tokenTtlSeconds = presigned.expiresInSeconds + 300
    const uploadToken = signPresignUploadToken(
      {
        v: 1,
        projectId: project.id,
        subject: project.subject,
        fileId,
        area,
        relativePath,
        filename: effectiveFilename,
        mimeType,
        key: presigned.key,
        expectedBytes: body.bytes,
        ...(body.sha256 ? { expectedSha256: body.sha256 } : {}),
        ...(lifecycleBucket ? { lifecycleBucket } : {}),
        ...(replaceFileId ? { replaceFileId } : {}),
        uploadedBy,
        exp: Math.floor(Date.now() / 1000) + tokenTtlSeconds,
      },
      input.sessionSecret,
    )

    return {
      uploadToken,
      fileId,
      key: presigned.key,
      uploadUrl: presigned.url,
      method: 'PUT',
      headers: presigned.headers,
      expiresAt: presigned.expiresAt,
      expiresInSeconds: presigned.expiresInSeconds,
    }
  }

  async completePresignedProjectUpload(input: {
    projectId: string
    expectedSubject?: string | ProjectAccessContext
    rawBody: unknown
    sessionSecret: string
    maxFileBytes: number
    maxProjectStorageBytes?: number
  }): Promise<{ file: SandboxFile; deduplicated: boolean; unchanged?: boolean }> {
    await this.ctx.getProjectOrThrow(input.projectId, input.expectedSubject)
    if (!this.ctx.storage.supportsPresignedDirectUpload) {
      throw new HttpError(
        501,
        'direct_upload_not_configured',
        'Presigned direct object upload is not enabled when STORAGE_PROVIDER=local',
      )
    }

    const body = CompletePresignedUploadRequestSchema.parse(input.rawBody)
    const token = verifyPresignUploadToken(body.uploadToken, input.sessionSecret)
    if (token.projectId !== input.projectId) {
      throw new HttpError(
        403,
        'token_project_mismatch',
        'Upload token does not match the target project',
      )
    }

    const { project } = await this.runUploadPreCheck({
      projectId: input.projectId,
      expectedSubject: input.expectedSubject,
      uploadedBy: token.uploadedBy,
      maxProjectStorageBytes: 0,
    })
    if (token.subject !== project.subject) {
      throw new HttpError(
        403,
        'token_project_mismatch',
        'Upload token subject does not match the target project owner',
      )
    }

    // Idempotent fast-check before hitting object storage if this token was already finalized
    const preExisting = await this.ctx.pool.query(
      `SELECT * FROM sandbox_files WHERE id = $1 AND project_id = $2`,
      [token.fileId, project.id],
    )
    if (preExisting.rows[0]) {
      if (preExisting.rows[0].purged_at) {
        throw new HttpError(
          409,
          'upload_token_already_used',
          'Upload token refers to a file that was already deleted',
        )
      }
      return { file: mapSandboxFile(preExisting.rows[0]), deduplicated: true }
    }

    const head = await this.ctx.storage.headStoredFile(token.key)
    if (!head) {
      throw new HttpError(
        404,
        'uploaded_object_not_found',
        'Uploaded object was not found in object storage; please upload the file before completing',
      )
    }

    if (head.bytes > input.maxFileBytes) {
      await this.ctx.storage.deleteStoredFile(token.key).catch(() => {})
      throw new HttpError(
        413,
        'payload_too_large',
        `Uploaded object exceeds maximum size (${input.maxFileBytes} bytes)`,
      )
    }

    if (head.bytes !== token.expectedBytes) {
      await this.ctx.storage.deleteStoredFile(token.key).catch(() => {})
      throw new HttpError(
        409,
        'uploaded_size_mismatch',
        `Uploaded object size (${head.bytes} bytes) does not match signed size (${token.expectedBytes} bytes)`,
      )
    }

    if (token.expectedSha256 && body.sha256 && token.expectedSha256 !== body.sha256) {
      await this.ctx.storage.deleteStoredFile(token.key).catch(() => {})
      throw new HttpError(
        400,
        'sha256_mismatch',
        'Provided SHA-256 does not match the SHA-256 bound to the presigned upload token',
      )
    }

    const providedSha256 = body.sha256 ?? token.expectedSha256
    const headSha256 =
      head.sha256 && /^[a-f0-9]{64}$/i.test(head.sha256) ? head.sha256.toLowerCase() : undefined
    if (providedSha256 && headSha256 && providedSha256 !== headSha256) {
      await this.ctx.storage.deleteStoredFile(token.key).catch(() => {})
      throw new HttpError(
        400,
        'sha256_mismatch',
        'Uploaded object SHA-256 metadata does not match expected SHA-256',
      )
    }

    let finalSha256 = providedSha256 ?? headSha256
    if (!finalSha256) {
      const computed = await this.ctx.storage.computeStoredFileSha256(token.key)
      if (computed.bytes !== head.bytes) {
        await this.ctx.storage.deleteStoredFile(token.key).catch(() => {})
        throw new HttpError(
          409,
          'uploaded_size_mismatch',
          'Uploaded object changed while verifying integrity',
        )
      }
      finalSha256 = computed.sha256
    }

    const maxStorage = Number(input.maxProjectStorageBytes ?? 0)
    const enforceStorageQuota = Number.isFinite(maxStorage) && maxStorage > 0

    let shouldCleanupObjectOnFailure = true
    let cleanupRedundantObject = false
    try {
      const txRes = await withTransaction(this.ctx.pool, async (client) => {
        await client.query(`SELECT id FROM projects WHERE id = $1 FOR UPDATE`, [project.id])

        const existingRes = await client.query(
          `SELECT * FROM sandbox_files WHERE id = $1 AND project_id = $2`,
          [token.fileId, project.id],
        )
        if (existingRes.rows[0]) {
          shouldCleanupObjectOnFailure = false
          if (existingRes.rows[0].purged_at) {
            throw new HttpError(
              409,
              'upload_token_already_used',
              'Upload token refers to a file that was already deleted',
            )
          }
          return { file: mapSandboxFile(existingRes.rows[0]), deduplicated: true }
        }

        if (token.replaceFileId) {
          const hideWorkingComplete = shouldHideWorkingArea(project, input.expectedSubject)
          const curRes = await client.query(
            `SELECT * FROM sandbox_files
             WHERE id = $1 AND project_id = $2 AND purged_at IS NULL AND deleted_at IS NULL
             FOR UPDATE`,
            [token.replaceFileId, project.id],
          )
          const cur = curRes.rows[0]
          if (!cur || (hideWorkingComplete && String(cur.area) === 'working')) {
            throw new HttpError(404, 'file_not_found', `Sandbox file not found: ${token.replaceFileId}`)
          }
          if (isPinnedReadmeFile({ filename: String(cur.filename), path: String(cur.path) })) {
            throw new HttpError(
              400,
              'cannot_replace_readme',
              '工程主简报 README.md 受保护，请使用简报编辑入口更新',
            )
          }
          if (isSha256Equal(finalSha256, String(cur.sha256))) {
            cleanupRedundantObject = true
            return { file: mapSandboxFile(cur), deduplicated: true, unchanged: true }
          }
          if (enforceStorageQuota) {
            const usedBytes = await this.getProjectStorageUsedBytes(client, project.id)
            const projectedBytes = Math.max(0, usedBytes - Number(cur.bytes ?? 0)) + head.bytes
            if (projectedBytes > maxStorage) {
              throw createProjectStorageQuotaError(usedBytes, maxStorage)
            }
          }
          const curVerNum = Number(cur.version_num ?? 1)
          const nextVerNum = curVerNum + 1
          await client.query(
            `INSERT INTO sandbox_file_versions (
               id, file_id, project_id, version_num, version_label,
               filename, path, mime_type, bytes, sha256, storage_rel_path,
               created_by, created_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
             ON CONFLICT (file_id, version_num) DO NOTHING`,
            [
              `sfv_${randomUUID().slice(0, 12)}`,
              String(cur.id),
              project.id,
              curVerNum,
              cur.version ? String(cur.version) : `v${curVerNum}`,
              String(cur.filename),
              String(cur.path),
              String(cur.mime_type),
              Number(cur.bytes ?? 0),
              String(cur.sha256),
              String(cur.storage_rel_path),
              String(cur.uploaded_by ?? 'customer'),
              cur.updated_at ?? cur.created_at ?? new Date(),
            ],
          )
          const updRes = await client.query(
            `UPDATE sandbox_files
             SET mime_type = $3, bytes = $4, sha256 = $5, storage_rel_path = $6,
                 version = $7, version_num = $8,
                 updated_at = GREATEST(clock_timestamp(), COALESCE(updated_at, created_at) + INTERVAL '1 millisecond')
             WHERE id = $1 AND project_id = $2
             RETURNING *`,
            [token.replaceFileId, project.id, token.mimeType, head.bytes, finalSha256, token.key, `v${nextVerNum}`, nextVerNum],
          )
          await client.query(`UPDATE projects SET updated_at = NOW() WHERE id = $1`, [project.id])
          const artifactTouched =
            (await this.ctx.touchArtifactsForFileVersionTx?.(client, project.id, token.replaceFileId)) ?? false
          return { file: mapSandboxFile(updRes.rows[0]!), deduplicated: false, artifactTouched }
        }

        if (enforceStorageQuota) {
          const usedBytes = await this.getProjectStorageUsedBytes(client, project.id)
          if (usedBytes + head.bytes > maxStorage) {
            throw createProjectStorageQuotaError(usedBytes, maxStorage)
          }
        }

        const { rows } = await client.query(
          `INSERT INTO sandbox_files (
             id, project_id, subject, area, lifecycle_bucket, path, filename, mime_type,
             bytes, sha256, version, uploaded_by, storage_rel_path, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL, $11, $12, NOW(), NOW())
           RETURNING *`,
          [
            token.fileId,
            project.id,
            project.subject,
            token.area,
            token.lifecycleBucket ?? null,
            token.relativePath,
            token.filename,
            token.mimeType,
            head.bytes,
            finalSha256,
            token.uploadedBy,
            token.key,
          ],
        )
        await client.query(`UPDATE projects SET updated_at = NOW() WHERE id = $1`, [project.id])
        return { file: mapSandboxFile(rows[0]!), deduplicated: false }
      })
      if (cleanupRedundantObject) {
        await this.ctx.storage.deleteStoredFile(token.key).catch(() => {})
      }
      if ('artifactTouched' in txRes && txRes.artifactTouched && token.replaceFileId) {
        await this.ctx.notifyArtifactsForFiles?.(project.id, [token.replaceFileId], 'version_bumped')
      }
      return { file: txRes.file, deduplicated: txRes.deduplicated, ...(txRes.unchanged ? { unchanged: true } : {}) }
    } catch (err) {
      if (shouldCleanupObjectOnFailure) {
        await this.ctx.storage.deleteStoredFile(token.key).catch(() => {})
      }
      throw err
    }
  }

  async organizeProjectFiles(
    projectId: string,
    agentIdHeader: string | undefined,
    rawBody: unknown,
  ): Promise<BridgeSpaceOrganizeResponse> {
    const body = BridgeSpaceOrganizeRequestSchema.parse(rawBody)

    const seenOpIds = new Set<string>()
    for (const op of body.operations) {
      if (seenOpIds.has(op.fileId)) {
        throw new HttpError(
          400,
          'duplicate_file_id',
          `Duplicate fileId "${op.fileId}" in organize batch`,
        )
      }
      seenOpIds.add(op.fileId)
    }

    const txResult = await withTransaction(this.ctx.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.ctx.mapProjectRow(projRes.rows[0])
      if (projRes.rows[0].purged_at) {
        throw new HttpError(
          409,
          'project_purged',
          `Project ${project.id} has been purged and files can no longer be organized`,
        )
      }
      if (project.status === 'cancelled' || project.status === 'completed') {
        throw new HttpError(
          409,
          'project_closed',
          `Project ${project.id} is ${project.status} and files can no longer be organized`,
        )
      }

      const activeRes = await client.query(
        `SELECT * FROM sandbox_files
         WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL
         FOR UPDATE`,
        [project.id],
      )
      const activeById = new Map<string, Record<string, unknown>>()
      for (const row of activeRes.rows) {
        activeById.set(String(row.id), row)
      }

      interface PlannedMove {
        row: Record<string, unknown>
        fileId: string
        area: SandboxArea
        previousPath: string
        previousFilename: string
        newPath: string
        newFilename: string
        changed: boolean
        preservedOriginalPath: string | null
      }

      const plannedMoves: PlannedMove[] = []
      const movingIds = new Set<string>()

      for (const op of body.operations) {
        const row = activeById.get(op.fileId)
        if (!row) {
          throw new HttpError(
            404,
            'file_not_found',
            `Sandbox file not found in project ${project.id}: ${op.fileId}`,
            { missingFileId: op.fileId },
          )
        }
        const area = String(row.area) as SandboxArea
        const previousPath = String(row.path)
        const previousFilename = String(row.filename)
        const normalized = normalizeOrganizeTargetPath({
          targetFolder: op.targetFolder,
          targetFilename: op.targetFilename,
          currentFilename: previousFilename,
        })
        const changed =
          normalized.newPath !== previousPath || normalized.finalFilename !== previousFilename
        const existingOriginal = row.original_relative_path
          ? String(row.original_relative_path)
          : null
        const preservedOriginalPath = changed
          ? (existingOriginal ?? previousPath)
          : existingOriginal

        movingIds.add(op.fileId)
        plannedMoves.push({
          row,
          fileId: op.fileId,
          area,
          previousPath,
          previousFilename,
          newPath: normalized.newPath,
          newFilename: normalized.finalFilename,
          changed,
          preservedOriginalPath,
        })
      }

      const occupiedPaths = new Map<string, string>()
      for (const row of activeRes.rows) {
        const id = String(row.id)
        if (movingIds.has(id)) continue
        const key = `${String(row.area)}:${String(row.path).toLowerCase()}`
        occupiedPaths.set(key, id)
      }
      for (const move of plannedMoves) {
        const key = `${move.area}:${move.newPath.toLowerCase()}`
        const conflictingId = occupiedPaths.get(key)
        if (conflictingId && conflictingId !== move.fileId) {
          throw new HttpError(
            409,
            'path_collision',
            `Target path "${move.newPath}" in area "${move.area}" collides with existing file ${conflictingId}`,
            { fileId: move.fileId, conflictingFileId: conflictingId, area: move.area, targetPath: move.newPath },
          )
        }
        occupiedPaths.set(key, move.fileId)
      }

      const results: BridgeSpaceOrganizeResultItem[] = []
      let movedCount = 0
      let unchangedCount = 0

      for (const move of plannedMoves) {
        if (!move.changed) {
          unchangedCount += 1
          results.push({
            fileId: move.fileId,
            area: move.area,
            previousPath: move.previousPath,
            newPath: move.newPath,
            originalRelativePath: move.preservedOriginalPath,
            previousFilename: move.previousFilename,
            newFilename: move.newFilename,
            changed: false,
            file: mapSandboxFile(move.row),
          })
          continue
        }

        const updatedRes = await client.query(
          `UPDATE sandbox_files
           SET path = $3,
               filename = $4,
               original_relative_path = $5,
               updated_at = GREATEST(clock_timestamp(), COALESCE(updated_at, created_at) + INTERVAL '1 millisecond')
           WHERE id = $1 AND project_id = $2
           RETURNING *`,
          [
            move.fileId,
            project.id,
            move.newPath,
            move.newFilename,
            move.preservedOriginalPath,
          ],
        )
        const updatedFile = mapSandboxFile(updatedRes.rows[0]!)
        movedCount += 1
        results.push({
          fileId: move.fileId,
          area: move.area,
          previousPath: move.previousPath,
          newPath: move.newPath,
          originalRelativePath: updatedFile.originalRelativePath ?? move.preservedOriginalPath,
          previousFilename: move.previousFilename,
          newFilename: move.newFilename,
          changed: true,
          file: updatedFile,
        })
      }

      let emittedEvent: ProjectEvent | null = null
      const summaryText =
        body.summary?.trim() ||
        (movedCount > 0 ? `已整理 ${movedCount} 份项目文件至结构化目录` : null)

      let touchedArtifactFileIds: string[] = []
      if (movedCount > 0) {
        const changedChanges = results
          .filter((r) => r.changed)
          .map((r) => ({
            fileId: r.fileId,
            ...(r.newFilename !== r.previousFilename ? { newFilename: r.newFilename } : {}),
          }))
        touchedArtifactFileIds =
          (await this.ctx.syncArtifactsOnFilesRenamedOrMovedTx?.(
            client,
            project.id,
            changedChanges,
          )) ?? []
        await client.query(`UPDATE projects SET updated_at = NOW() WHERE id = $1`, [project.id])
        if (body.emitEvent !== false) {
          const firstMoved = results.find((r) => r.changed)
          if (firstMoved) {
            const agentId = agentIdHeader ?? project.claimedBy ?? 'agent'
            const appended = await this.ctx.appendEventTx(
              client,
              project.id,
              {
                role: 'agent',
                id: agentId,
                ...(body.agentRole ? { agentRole: body.agentRole } : {}),
                ...(body.agentLabel ? { agentLabel: body.agentLabel } : {}),
                ...(body.waveId ? { waveId: body.waveId } : {}),
              },
              {
                kind: 'file_updated',
                fileId: firstMoved.fileId,
                filename: firstMoved.newFilename,
                area: firstMoved.area,
                ...(body.agentRole ? { agentRole: body.agentRole } : {}),
                ...(body.agentLabel ? { agentLabel: body.agentLabel } : {}),
                ...(summaryText ? { summary: summaryText } : {}),
                ...(body.waveId ? { waveId: body.waveId } : {}),
              },
            )
            emittedEvent = appended.event
          }
        }
      }

      return {
        projectId: project.id,
        movedCount,
        unchangedCount,
        results,
        summary: summaryText,
        event: emittedEvent,
        touchedArtifactFileIds,
      }
    }).catch(async (err: unknown) => {
      if (
        err instanceof HttpError &&
        err.code === 'file_not_found' &&
        typeof err.details?.missingFileId === 'string'
      ) {
        const mounted = await this.ctx.findMountedExternalRefFileById?.(
          projectId,
          err.details.missingFileId,
        )
        if (mounted) {
          throw new HttpError(
            403,
            'readonly_external_ref',
            '外部引用文件为只读挂载，禁止修改源文件；如需改动请先复制到当前工程内',
          )
        }
      }
      throw err
    })

    if (txResult.event) {
      this.ctx.notifyProject(projectId, txResult.event)
    }
    if (txResult.touchedArtifactFileIds.length > 0) {
      await this.ctx.notifyArtifactsForFiles?.(projectId, txResult.touchedArtifactFileIds, 'updated')
    }

    const { touchedArtifactFileIds: _touched, ...responsePayload } = txResult
    return responsePayload
  }

  async buildUnifiedWorkspaceTree(input: {
    projects: Project[]
    sharedSpaces: SharedSpacesSnapshot
    expectedAccess: string | ProjectAccessContext
    includeArchived?: boolean
  }): Promise<WorkspaceTreeResponse> {
    const includeArchived = Boolean(input.includeArchived)
    const eligibleProjects = input.projects.filter((p) => {
      if (!p) return false
      if (!includeArchived && p.archivedAt) return false
      return true
    })

    const projectIds = eligibleProjects.map((p) => p.id)
    const filesByProject = new Map<string, WorkspaceTreeFileItem[]>()
    for (const pid of projectIds) {
      filesByProject.set(pid, [])
    }

    if (projectIds.length > 0) {
      const projectById = new Map(eligibleProjects.map((p) => [p.id, p]))
      const { rows } = await this.ctx.pool.query(
        `SELECT * FROM sandbox_files
         WHERE project_id = ANY($1::text[]) AND purged_at IS NULL AND deleted_at IS NULL
         ORDER BY COALESCE(updated_at, created_at) DESC, created_at DESC, path ASC`,
        [projectIds],
      )
      for (const row of rows) {
        const pid = String(row.project_id)
        const proj = projectById.get(pid)
        if (!proj) continue
        if (String(row.area) === 'working' && shouldHideWorkingArea(proj, input.expectedAccess)) {
          continue
        }
        const filename = String(row.filename)
        const relPath = String(row.path)
        const mimeType = String(row.mime_type)
        if (isHiddenInternalSpaceFile(filename, relPath, mimeType)) {
          continue
        }
        const id = String(row.id)
        const list = filesByProject.get(pid)
        if (!list) continue
        list.push({
          id,
          projectId: pid,
          spaceScope: 'project',
          area: row.area as SandboxArea,
          path: relPath,
          ...(row.original_relative_path
            ? { originalRelativePath: String(row.original_relative_path) }
            : {}),
          filename,
          mimeType,
          bytes: Number(row.bytes ?? 0),
          sha256: String(row.sha256),
          ...(row.version ? { version: String(row.version) } : {}),
          uploadedBy: String(row.uploaded_by),
          createdAt: toIso(row.created_at),
          updatedAt: toIso(row.updated_at ?? row.created_at),
          downloadUrl: `/api/container/v1/projects/${encodeURIComponent(pid)}/files/${encodeURIComponent(id)}/download`,
        })
      }
    }

    const roots: WorkspaceTreeRootNode[] = []
    let totalFiles = 0
    let totalBytes = 0

    for (const proj of eligibleProjects) {
      const projFiles = filesByProject.get(proj.id) ?? []
      const projBytes = projFiles.reduce((sum, f) => sum + f.bytes, 0)
      totalFiles += projFiles.length
      totalBytes += projBytes
      roots.push({
        id: proj.id,
        kind: 'project',
        name: proj.title,
        projectId: proj.id,
        status: proj.status,
        archivedAt: proj.archivedAt ?? null,
        fileCount: projFiles.length,
        totalBytes: projBytes,
        updatedAt: proj.updatedAt,
        files: projFiles,
      })
    }

    const sharedItems: WorkspaceTreeFileItem[] = []
    const customerShared = Array.isArray(input.sharedSpaces?.customerFiles)
      ? input.sharedSpaces.customerFiles
      : []
    const studioShared = Array.isArray(input.sharedSpaces?.studioFiles)
      ? input.sharedSpaces.studioFiles
      : []

    for (const sf of customerShared) {
      if (isHiddenInternalSpaceFile(sf.filename, sf.path, sf.mimeType)) continue
      sharedItems.push({
        id: sf.id,
        projectId: null,
        spaceScope: 'shared_customer',
        area: 'shared_customer',
        path: sf.path,
        filename: sf.filename,
        mimeType: sf.mimeType,
        bytes: Number(sf.sizeBytes ?? 0),
        sha256: sf.sha256,
        uploadedBy: sf.uploadedBy,
        createdAt: sf.createdAt,
        updatedAt: sf.updatedAt,
        downloadUrl: `/api/container/v1/spaces/shared/files/${encodeURIComponent(sf.id)}/content`,
      })
    }
    for (const sf of studioShared) {
      if (isHiddenInternalSpaceFile(sf.filename, sf.path, sf.mimeType)) continue
      sharedItems.push({
        id: sf.id,
        projectId: null,
        spaceScope: 'shared_studio',
        area: 'shared_studio',
        path: sf.path,
        filename: sf.filename,
        mimeType: sf.mimeType,
        bytes: Number(sf.sizeBytes ?? 0),
        sha256: sf.sha256,
        uploadedBy: sf.uploadedBy,
        createdAt: sf.createdAt,
        updatedAt: sf.updatedAt,
        downloadUrl: `/api/container/v1/spaces/shared/files/${encodeURIComponent(sf.id)}/content`,
      })
    }

    if (sharedItems.length > 0) {
      const sharedBytes = sharedItems.reduce((sum, f) => sum + f.bytes, 0)
      totalFiles += sharedItems.length
      totalBytes += sharedBytes
      const latestSharedUpdated =
        sharedItems
          .map((f) => f.updatedAt ?? f.createdAt)
          .sort()
          .pop() ?? new Date().toISOString()

      roots.push({
        id: '__shared_common__',
        kind: 'shared',
        name: '通用资料与模板',
        slug: '_通用资料',
        projectId: null,
        fileCount: sharedItems.length,
        totalBytes: sharedBytes,
        updatedAt: latestSharedUpdated,
        files: sharedItems,
      })
    }

    return {
      rootName: this.ctx.container.branding?.title || '文件空间',
      totalProjects: eligibleProjects.length,
      totalFiles,
      totalBytes,
      roots,
    }
  }

}
