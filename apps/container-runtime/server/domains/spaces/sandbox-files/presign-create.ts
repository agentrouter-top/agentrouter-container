import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { SafeRelativePathSchema, type SandboxArea } from '@agentrouter-top/container-protocol'
import { HttpError } from '../../../errors.ts'
import { signPresignUploadToken } from '../../../storage/presign-token.ts'
import { toIso } from '../../shared/mappers.ts'
import {
  shouldHideWorkingArea,
  type ProjectAccessContext,
  type StoreDomainContext,
} from '../../shared/types.ts'
import {
  LifecycleBucketSchema,
  bucketToDefaultArea,
  generateUniqueSiblingName,
  joinRelativePath,
  splitParentAndName,
} from '../tree-crud-schemas.ts'
import {
  isPinnedReadmeFile,
  normalizePathWithoutAreaPrefix,
  resolveEffectiveBucket,
} from '../tree-taxonomy.ts'
import { runUploadPreCheck } from './quota-and-precheck.ts'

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

export interface CreatePresignedProjectUploadInput {
  projectId: string
  expectedSubject?: string | ProjectAccessContext
  rawBody: unknown
  sessionSecret: string
  isExplicitOperator?: boolean
  maxFileBytes: number
  maxProjectStorageBytes?: number
  presignExpiresSeconds?: number
}

export async function createPresignedProjectUpload(
  ctx: StoreDomainContext,
  input: CreatePresignedProjectUploadInput,
): Promise<PresignedProjectUploadResponse> {
  // Always verify project access before disclosing direct-upload capability
  await ctx.getProjectOrThrow(input.projectId, input.expectedSubject)
  if (!ctx.storage.supportsPresignedDirectUpload) {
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

  const { project } = await runUploadPreCheck(ctx, {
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
    const activeRes = await ctx.pool.query(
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
      return (
        (!effBucket || rb === effBucket) &&
        normalizePathWithoutAreaPrefix(String(r.path)).toLowerCase() === normTarget.toLowerCase()
      )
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
          version: colliding.version
            ? String(colliding.version)
            : `v${Number(colliding.version_num ?? 1)}`,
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
  const presigned = await ctx.storage.createPresignedProjectPutUrl({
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
