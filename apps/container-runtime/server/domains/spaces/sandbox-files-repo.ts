import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  SafeRelativePathSchema,
  SaveDraftFileRequestSchema,
  type ProjectEvent,
  type ProjectUsageSummary,
  type SandboxArea,
  type SandboxFile,
  type SandboxFileDescriptor,
  type VaultItem,
  type VaultProfile,
  type Project,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { signPresignUploadToken, verifyPresignUploadToken } from '../../storage/presign-token.ts'
import { mapSandboxFile, mapVaultItem, mapVaultProfile } from '../shared/mappers.ts'
import {
  shouldHideWorkingArea,
  type ProjectAccessContext,
  type StoreDomainContext,
} from '../shared/types.ts'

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
  area: z.enum(['inputs', 'working']).optional(),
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
       WHERE project_id = $1 AND purged_at IS NULL`,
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
  }): Promise<{ project: Project; usedBytes: number }> {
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
      return { project, usedBytes }
    }

    const projRes = await this.ctx.pool.query(`SELECT * FROM projects WHERE id = $1`, [input.projectId])
    if (!projRes.rows[0]) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${input.projectId}`)
    }
    const project = this.ctx.mapProjectRow(projRes.rows[0])
    this.ctx.requireProjectAccess(project, input.expectedSubject)
    let usedBytes = 0
    if (enforceStorageQuota) {
      usedBytes = await this.getProjectStorageUsedBytes(this.ctx.pool, project.id)
      const incoming = input.incomingBytes !== undefined ? Math.max(0, input.incomingBytes) : 0
      if (usedBytes >= maxStorage || (input.incomingBytes !== undefined && usedBytes + incoming > maxStorage)) {
        throw createProjectStorageQuotaError(usedBytes, maxStorage)
      }
    }
    return { project, usedBytes }
  }

  async uploadFile(input: {
    projectId: string
    expectedSubject?: string | ProjectAccessContext
    area: SandboxArea
    relativePath: string
    filename: string
    mimeType: string
    version?: string
    uploadedBy: 'customer' | 'agent'
    data: Uint8Array
    expectedSha256?: string
    allowLockedConsultUpload?: boolean
    maxProjectStorageBytes?: number
  }): Promise<SandboxFile> {
    const { project } = await this.runUploadPreCheck({
      projectId: input.projectId,
      expectedSubject: input.expectedSubject,
      uploadedBy: input.uploadedBy,
      allowLockedConsultUpload: input.allowLockedConsultUpload,
      maxProjectStorageBytes: input.maxProjectStorageBytes,
      incomingBytes: input.data.byteLength,
    })

    const fileId = `fil_${randomUUID().slice(0, 12)}`
    const stored = await this.ctx.storage.writeProjectFile({
      subject: project.subject,
      projectId: project.id,
      area: input.area,
      fileId,
      relativePath: input.relativePath,
      data: input.data,
      expectedSha256: input.expectedSha256,
    })

    const maxStorage = Number(input.maxProjectStorageBytes ?? 0)
    const enforceStorageQuota = Number.isFinite(maxStorage) && maxStorage > 0

    try {
      if (enforceStorageQuota) {
        return await withTransaction(this.ctx.pool, async (client) => {
          await client.query(`SELECT id FROM projects WHERE id = $1 FOR UPDATE`, [project.id])
          const usedBytes = await this.getProjectStorageUsedBytes(client, project.id)
          if (usedBytes + stored.bytes > maxStorage) {
            throw createProjectStorageQuotaError(usedBytes, maxStorage)
          }
          const { rows } = await client.query(
            `INSERT INTO sandbox_files (
               id, project_id, subject, area, path, filename, mime_type,
               bytes, sha256, version, uploaded_by, storage_rel_path, created_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW())
             RETURNING *`,
            [
              fileId,
              project.id,
              project.subject,
              input.area,
              input.relativePath,
              input.filename,
              input.mimeType,
              stored.bytes,
              stored.sha256,
              input.version ?? null,
              input.uploadedBy,
              stored.storageRelPath,
            ],
          )
          return mapSandboxFile(rows[0]!)
        })
      }

      const { rows } = await this.ctx.pool.query(
        `INSERT INTO sandbox_files (
           id, project_id, subject, area, path, filename, mime_type,
           bytes, sha256, version, uploaded_by, storage_rel_path, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW())
         RETURNING *`,
        [
          fileId,
          project.id,
          project.subject,
          input.area,
          input.relativePath,
          input.filename,
          input.mimeType,
          stored.bytes,
          stored.sha256,
          input.version ?? null,
          input.uploadedBy,
          stored.storageRelPath,
        ],
      )
      return mapSandboxFile(rows[0]!)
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
    uploadedBy: 'customer' | 'agent'
    stream: AsyncIterable<Buffer | Uint8Array | string>
    maxFileBytes: number
    maxProjectStorageBytes?: number
    declaredBytes?: number
    expectedSha256?: string
    allowLockedConsultUpload?: boolean
  }): Promise<SandboxFile> {
    if (input.declaredBytes !== undefined && input.declaredBytes > input.maxFileBytes) {
      throw new HttpError(
        413,
        'payload_too_large',
        `Request body exceeds maximum size (${input.maxFileBytes} bytes)`,
      )
    }

    const maxStorage = Number(input.maxProjectStorageBytes ?? 0)
    const enforceStorageQuota = Number.isFinite(maxStorage) && maxStorage > 0

    const { project, usedBytes } = await this.runUploadPreCheck({
      projectId: input.projectId,
      expectedSubject: input.expectedSubject,
      uploadedBy: input.uploadedBy,
      allowLockedConsultUpload: input.allowLockedConsultUpload,
      maxProjectStorageBytes: enforceStorageQuota ? maxStorage : 0,
      incomingBytes: input.declaredBytes,
    })

    const fileId = `fil_${randomUUID().slice(0, 12)}`
    const remainingBytes = enforceStorageQuota ? Math.max(0, maxStorage - usedBytes) : undefined
    const stored = await this.ctx.storage.writeProjectFileFromStream({
      subject: project.subject,
      projectId: project.id,
      area: input.area,
      fileId,
      relativePath: input.relativePath,
      stream: input.stream,
      maxBytes: input.maxFileBytes,
      maxRemainingProjectBytes: remainingBytes,
      createQuotaError: enforceStorageQuota
        ? () => createProjectStorageQuotaError(usedBytes, maxStorage)
        : undefined,
      expectedSha256: input.expectedSha256,
    })

    try {
      if (enforceStorageQuota) {
        return await withTransaction(this.ctx.pool, async (client) => {
          await client.query(`SELECT id FROM projects WHERE id = $1 FOR UPDATE`, [project.id])
          const currentUsed = await this.getProjectStorageUsedBytes(client, project.id)
          if (currentUsed + stored.bytes > maxStorage) {
            throw createProjectStorageQuotaError(currentUsed, maxStorage)
          }
          const { rows } = await client.query(
            `INSERT INTO sandbox_files (
               id, project_id, subject, area, path, filename, mime_type,
               bytes, sha256, version, uploaded_by, storage_rel_path, created_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW())
             RETURNING *`,
            [
              fileId,
              project.id,
              project.subject,
              input.area,
              input.relativePath,
              input.filename,
              input.mimeType,
              stored.bytes,
              stored.sha256,
              input.version ?? null,
              input.uploadedBy,
              stored.storageRelPath,
            ],
          )
          return mapSandboxFile(rows[0]!)
        })
      }

      const { rows } = await this.ctx.pool.query(
        `INSERT INTO sandbox_files (
           id, project_id, subject, area, path, filename, mime_type,
           bytes, sha256, version, uploaded_by, storage_rel_path, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW())
         RETURNING *`,
        [
          fileId,
          project.id,
          project.subject,
          input.area,
          input.relativePath,
          input.filename,
          input.mimeType,
          stored.bytes,
          stored.sha256,
          input.version ?? null,
          input.uploadedBy,
          stored.storageRelPath,
        ],
      )
      return mapSandboxFile(rows[0]!)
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
       WHERE project_id = $1 AND area = 'inputs' AND purged_at IS NULL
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
                 WHERE project_id = $1 AND area = 'inputs' AND purged_at IS NULL AND bytes = $2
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
           WHERE project_id = $1 AND purged_at IS NULL AND area <> 'working'
           ORDER BY created_at ASC`
        : `SELECT * FROM sandbox_files
           WHERE project_id = $1 AND purged_at IS NULL
           ORDER BY created_at ASC`,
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
      `SELECT * FROM sandbox_files WHERE id = $1 AND project_id = $2 AND purged_at IS NULL`,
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
        `SELECT * FROM sandbox_files WHERE id = $1 AND project_id = $2 AND purged_at IS NULL FOR UPDATE`,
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
  ): Promise<{ file: SandboxFile; forkedFromArea: SandboxArea | null }> {
    const body = SaveDraftFileRequestSchema.parse(rawBody)
    const data = Buffer.from(body.content, 'utf8')
    if (data.byteLength > maxFileBytes) {
      throw new HttpError(
        413,
        'payload_too_large',
        `Content exceeds maximum allowed size (${maxFileBytes} bytes)`,
      )
    }

    const writtenPaths: string[] = []
    let result: {
      file: SandboxFile
      forkedFromArea: SandboxArea | null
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
          `SELECT * FROM sandbox_files WHERE id = $1 AND project_id = $2 AND purged_at IS NULL FOR UPDATE`,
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
             WHERE project_id = $1 AND area = 'working' AND path = $2 AND purged_at IS NULL
             ORDER BY created_at DESC
             LIMIT 1
             FOR UPDATE`,
            [project.id, draftPath],
          )

          if (existingDraftRes.rows[0]) {
            const existingDraft = existingDraftRes.rows[0]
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
                   updated_at = NOW()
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
              oldStorageRelPath,
              newStorageRelPath: stored.storageRelPath,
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
            oldStorageRelPath: null,
            newStorageRelPath: stored.storageRelPath,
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
               updated_at = NOW()
           WHERE id = $1 AND project_id = $2
           RETURNING *`,
          [workingId, project.id, stored.bytes, stored.sha256, stored.storageRelPath],
        )

        return {
          file: mapSandboxFile(updatedRes.rows[0]!),
          forkedFromArea: null,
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
    }
  }


  async getSandboxManifest(projectId: string): Promise<{
    project: Project
    files: SandboxFileDescriptor[]
    vault: { profile: VaultProfile; items: VaultItem[] } | null
  }> {
    const project = await this.ctx.getProjectOrThrow(projectId)
    const files = (await this.listProjectFiles(projectId)).map((meta) => ({
      ...meta,
      downloadPath: `/api/bridge/v1/projects/${encodeURIComponent(project.id)}/sandbox/files/${encodeURIComponent(meta.id)}/content`,
    }))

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

    return { project, files, vault }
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
    const relativePath = SafeRelativePathSchema.parse(body.relativePath ?? body.filename)
    const mimeType = body.mimeType || 'application/octet-stream'
    const area: SandboxArea =
      input.isExplicitOperator && body.area === 'working' ? 'working' : 'inputs'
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

    const fileId = `fil_${randomUUID().slice(0, 12)}`
    const presigned = await this.ctx.storage.createPresignedProjectPutUrl({
      subject: project.subject,
      projectId: project.id,
      area,
      fileId,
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
        filename: body.filename,
        mimeType,
        key: presigned.key,
        expectedBytes: body.bytes,
        ...(body.sha256 ? { expectedSha256: body.sha256 } : {}),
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
  }): Promise<{ file: SandboxFile; deduplicated: boolean }> {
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
    try {
      return await withTransaction(this.ctx.pool, async (client) => {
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

        if (enforceStorageQuota) {
          const usedBytes = await this.getProjectStorageUsedBytes(client, project.id)
          if (usedBytes + head.bytes > maxStorage) {
            throw createProjectStorageQuotaError(usedBytes, maxStorage)
          }
        }

        const { rows } = await client.query(
          `INSERT INTO sandbox_files (
             id, project_id, subject, area, path, filename, mime_type,
             bytes, sha256, version, uploaded_by, storage_rel_path, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NULL, $10, $11, NOW(), NOW())
           RETURNING *`,
          [
            token.fileId,
            project.id,
            project.subject,
            token.area,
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
    } catch (err) {
      if (shouldCleanupObjectOnFailure) {
        await this.ctx.storage.deleteStoredFile(token.key).catch(() => {})
      }
      throw err
    }
  }

}
