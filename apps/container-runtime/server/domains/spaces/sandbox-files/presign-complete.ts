import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { SandboxFile } from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../../db.ts'
import { HttpError } from '../../../errors.ts'
import { verifyPresignUploadToken } from '../../../storage/presign-token.ts'
import { mapSandboxFile } from '../../shared/mappers.ts'
import {
  shouldHideWorkingArea,
  type ProjectAccessContext,
  type StoreDomainContext,
} from '../../shared/types.ts'
import { isPinnedReadmeFile } from '../tree-taxonomy.ts'
import { isSha256Equal } from '../deliverable-versioning.ts'
import {
  createProjectStorageQuotaError,
  getProjectStorageUsedBytes,
  runUploadPreCheck,
} from './quota-and-precheck.ts'

const CompletePresignedUploadRequestSchema = z.object({
  uploadToken: z.string().trim().min(1).max(8192),
  sha256: z
    .string()
    .trim()
    .regex(/^[a-f0-9]{64}$/i, 'sha256 must be a 64-character hex string')
    .transform((v) => v.toLowerCase())
    .optional(),
})

export interface CompletePresignedProjectUploadInput {
  projectId: string
  expectedSubject?: string | ProjectAccessContext
  rawBody: unknown
  sessionSecret: string
  maxFileBytes: number
  maxProjectStorageBytes?: number
}

export async function completePresignedProjectUpload(
  ctx: StoreDomainContext,
  input: CompletePresignedProjectUploadInput,
): Promise<{ file: SandboxFile; deduplicated: boolean; unchanged?: boolean }> {
  await ctx.getProjectOrThrow(input.projectId, input.expectedSubject)
  if (!ctx.storage.supportsPresignedDirectUpload) {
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

  const { project } = await runUploadPreCheck(ctx, {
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
  const preExisting = await ctx.pool.query(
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

  const head = await ctx.storage.headStoredFile(token.key)
  if (!head) {
    throw new HttpError(
      404,
      'uploaded_object_not_found',
      'Uploaded object was not found in object storage; please upload the file before completing',
    )
  }

  if (head.bytes > input.maxFileBytes) {
    await ctx.storage.deleteStoredFile(token.key).catch(() => {})
    throw new HttpError(
      413,
      'payload_too_large',
      `Uploaded object exceeds maximum size (${input.maxFileBytes} bytes)`,
    )
  }

  if (head.bytes !== token.expectedBytes) {
    await ctx.storage.deleteStoredFile(token.key).catch(() => {})
    throw new HttpError(
      409,
      'uploaded_size_mismatch',
      `Uploaded object size (${head.bytes} bytes) does not match signed size (${token.expectedBytes} bytes)`,
    )
  }

  if (token.expectedSha256 && body.sha256 && token.expectedSha256 !== body.sha256) {
    await ctx.storage.deleteStoredFile(token.key).catch(() => {})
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
    await ctx.storage.deleteStoredFile(token.key).catch(() => {})
    throw new HttpError(
      400,
      'sha256_mismatch',
      'Uploaded object SHA-256 metadata does not match expected SHA-256',
    )
  }

  let finalSha256 = providedSha256 ?? headSha256
  if (!finalSha256) {
    const computed = await ctx.storage.computeStoredFileSha256(token.key)
    if (computed.bytes !== head.bytes) {
      await ctx.storage.deleteStoredFile(token.key).catch(() => {})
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
    const txRes = await withTransaction(ctx.pool, async (client) => {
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
          const usedBytes = await getProjectStorageUsedBytes(client, project.id)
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
          [
            token.replaceFileId,
            project.id,
            token.mimeType,
            head.bytes,
            finalSha256,
            token.key,
            `v${nextVerNum}`,
            nextVerNum,
          ],
        )
        await client.query(`UPDATE projects SET updated_at = NOW() WHERE id = $1`, [project.id])
        const artifactTouched =
          (await ctx.touchArtifactsForFileVersionTx?.(client, project.id, token.replaceFileId)) ??
          false
        return { file: mapSandboxFile(updRes.rows[0]!), deduplicated: false, artifactTouched }
      }

      if (enforceStorageQuota) {
        const usedBytes = await getProjectStorageUsedBytes(client, project.id)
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
      await ctx.storage.deleteStoredFile(token.key).catch(() => {})
    }
    if ('artifactTouched' in txRes && txRes.artifactTouched && token.replaceFileId) {
      await ctx.notifyArtifactsForFiles?.(project.id, [token.replaceFileId], 'version_bumped')
    }
    return {
      file: txRes.file,
      deduplicated: txRes.deduplicated,
      ...(txRes.unchanged ? { unchanged: true } : {}),
    }
  } catch (err) {
    if (shouldCleanupObjectOnFailure) {
      await ctx.storage.deleteStoredFile(token.key).catch(() => {})
    }
    throw err
  }
}
