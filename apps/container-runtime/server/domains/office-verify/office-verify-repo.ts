// Repository for Async Office Document Render & Visual Verify jobs (PR #107).
// Enforces project ownership, Office extension allowlist, hidden/deleted file rejection,
// per-project active job concurrency cap (max 5 -> 429), idempotency key dedup, and 10-min sha256 cache hits.
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import type { Pool } from 'pg'
import {
  CreateOfficeVerifyJobRequestSchema,
  OFFICE_VERIFY_CACHE_TTL_MS,
  OFFICE_VERIFY_MAX_ACTIVE_JOBS_PER_PROJECT,
  OFFICE_VERIFY_SUPPORTED_EXTENSIONS,
  OfficeVerifyMetricsSchema,
  type CreateOfficeVerifyJobResponse,
  type GetOfficeVerifyJobResponse,
  type ListOfficeVerifyJobsResponse,
  type OfficeVerifyJobDto,
  type OfficeVerifyJobStatus,
  type OfficeVerifyMetrics,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { toIso, toIsoOrNull } from '../shared/mappers.ts'
import {
  isHiddenProjectFile,
  normalizePathWithoutAreaPrefix,
} from '../spaces/tree-taxonomy.ts'
import { ensureOfficeVerifySchema } from './office-verify-schema.ts'

const SUPPORTED_EXT_SET: ReadonlySet<string> = new Set(OFFICE_VERIFY_SUPPORTED_EXTENSIONS)
const DEFAULT_MAX_FILE_BYTES = 40 * 1024 * 1024

interface ResolvedSandboxOfficeFile {
  id: string
  projectId: string
  ownerSubject: string
  area: string
  path: string
  filename: string
  mimeType: string
  bytes: number
  sha256: string
  storageRelPath: string
}

export interface CreateOfficeVerifyJobOptions {
  maxFileBytes?: number
  maxActiveJobsPerProject?: number
  cacheTtlMs?: number
  nowMs?: number
}

function computeAdvisoryLockKeys(namespace: string, value: string): [number, number] {
  const digest = createHash('sha256').update(`${namespace}\0${value}`).digest()
  return [digest.readInt32BE(0), digest.readInt32BE(4)]
}

function hasHiddenDotSegment(rawPathOrName: string): boolean {
  const normalized = String(rawPathOrName || '').replace(/\\/g, '/').trim()
  if (!normalized) return false
  return normalized.split('/').some((seg) => seg.startsWith('.'))
}

function normalizeVerifyLookupPath(rawPath: string): string {
  const trimmed = String(rawPath ?? '').trim()
  if (
    !trimmed ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /^[A-Za-z]:/.test(trimmed) ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    throw new HttpError(400, 'invalid_path', `Invalid relative file path: "${trimmed}"`)
  }
  const clean = trimmed.replace(/\\/g, '/').replace(/\/+$/, '')
  if (!clean || clean.includes('//')) {
    throw new HttpError(400, 'invalid_path', `Invalid relative file path: "${trimmed}"`)
  }
  const segments = clean.split('/')
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new HttpError(400, 'invalid_path', `Path traversal segment is not allowed: "${seg}"`)
    }
    if (seg.startsWith('.')) {
      throw new HttpError(
        400,
        'hidden_file_rejected',
        'Hidden or internal system files cannot be submitted for office render verification',
      )
    }
  }
  return clean
}

export function isSupportedOfficeVerifyExtension(filename: string, filePath?: string): boolean {
  const ext1 = path.posix.extname(String(filename || '').trim().toLowerCase())
  if (ext1 && SUPPORTED_EXT_SET.has(ext1)) return true
  if (filePath) {
    const ext2 = path.posix.extname(String(filePath).trim().toLowerCase())
    if (ext2 && SUPPORTED_EXT_SET.has(ext2)) return true
  }
  return false
}

export function mapOfficeVerifyJobRow(row: Record<string, unknown>): OfficeVerifyJobDto {
  let metrics: OfficeVerifyMetrics | null = null
  if (row.metrics_json && typeof row.metrics_json === 'object' && !Array.isArray(row.metrics_json)) {
    const parsed = OfficeVerifyMetricsSchema.safeParse(row.metrics_json)
    if (parsed.success) metrics = parsed.data
  }
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    ownerSubject: String(row.owner_subject),
    fileId: String(row.file_id),
    filePath: String(row.file_path),
    fileSha256: String(row.file_sha256),
    mimeType: String(row.mime_type),
    status: String(row.status) as OfficeVerifyJobStatus,
    notifyOnComplete: Boolean(row.notify_on_complete),
    idempotencyKey:
      row.idempotency_key !== null && row.idempotency_key !== undefined
        ? String(row.idempotency_key)
        : null,
    attempts: Number(row.attempts ?? 0),
    metrics,
    errorCode:
      row.error_code !== null && row.error_code !== undefined ? String(row.error_code) : null,
    errorMessage:
      row.error_message !== null && row.error_message !== undefined
        ? String(row.error_message)
        : null,
    meshSignalId:
      row.mesh_signal_id !== null && row.mesh_signal_id !== undefined
        ? String(row.mesh_signal_id)
        : null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    completedAt: toIsoOrNull(row.completed_at),
  }
}

async function resolveProjectOfficeFile(
  pool: Pool,
  projectId: string,
  input: { fileId?: string; path?: string },
  maxFileBytes: number,
): Promise<ResolvedSandboxOfficeFile> {
  const projRes = await pool.query(
    `SELECT id, subject FROM projects WHERE id = $1 AND purged_at IS NULL LIMIT 1`,
    [projectId],
  )
  const projRow = projRes.rows[0]
  if (!projRow) {
    throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
  }

  let fileRow: Record<string, unknown> | undefined
  if (input.fileId) {
    const res = await pool.query(
      `SELECT id, project_id, subject, area, path, filename, mime_type, bytes, sha256,
              storage_rel_path, deleted_at, purged_at
       FROM sandbox_files
       WHERE id = $1
       LIMIT 1`,
      [input.fileId],
    )
    const candidate = res.rows[0]
    if (!candidate || candidate.deleted_at || candidate.purged_at) {
      throw new HttpError(404, 'file_not_found', `File not found: ${input.fileId}`)
    }
    if (String(candidate.project_id) !== projectId) {
      throw new HttpError(
        403,
        'forbidden',
        `File ${input.fileId} does not belong to project ${projectId}`,
      )
    }
    if (input.path) {
      const cleanReqPath = normalizeVerifyLookupPath(input.path)
      const rowPath = String(candidate.path)
      const rowAreaPath = `${String(candidate.area)}/${rowPath}`
      const strippedReq = normalizePathWithoutAreaPrefix(cleanReqPath)
      if (cleanReqPath !== rowPath && cleanReqPath !== rowAreaPath && strippedReq !== rowPath) {
        throw new HttpError(
          400,
          'file_path_mismatch',
          `Provided path "${cleanReqPath}" does not match fileId ${input.fileId}`,
        )
      }
    }
    fileRow = candidate
  } else if (input.path) {
    const cleanPath = normalizeVerifyLookupPath(input.path)
    const strippedPath = normalizePathWithoutAreaPrefix(cleanPath)
    const res = await pool.query(
      `SELECT id, project_id, subject, area, path, filename, mime_type, bytes, sha256,
              storage_rel_path, deleted_at, purged_at
       FROM sandbox_files
       WHERE project_id = $1
         AND purged_at IS NULL
         AND deleted_at IS NULL
         AND (path = $2 OR (area || '/' || path) = $2 OR path = $3)
       ORDER BY updated_at DESC, created_at DESC
       LIMIT 1`,
      [projectId, cleanPath, strippedPath],
    )
    fileRow = res.rows[0]
    if (!fileRow) {
      throw new HttpError(404, 'file_not_found', `File not found at path: ${cleanPath}`)
    }
  }

  if (!fileRow) {
    throw new HttpError(404, 'file_not_found', 'Target file not found')
  }

  const filename = String(fileRow.filename ?? '')
  const filePath = String(fileRow.path ?? '')
  const mimeType = String(fileRow.mime_type ?? 'application/octet-stream')

  if (
    isHiddenProjectFile({ filename, path: filePath, mimeType }) ||
    hasHiddenDotSegment(filename) ||
    hasHiddenDotSegment(filePath)
  ) {
    throw new HttpError(
      400,
      'hidden_file_rejected',
      'Hidden or internal files cannot be submitted for office render verification',
    )
  }

  if (!isSupportedOfficeVerifyExtension(filename, filePath)) {
    throw new HttpError(
      400,
      'unsupported_office_format',
      `Unsupported format for office verification: "${filename}". Supported: ${OFFICE_VERIFY_SUPPORTED_EXTENSIONS.join(', ')}`,
    )
  }

  const bytes = Number(fileRow.bytes ?? 0)
  if (bytes > maxFileBytes) {
    throw new HttpError(
      413,
      'preview_file_too_large',
      `File size (${bytes} bytes) exceeds office verification cap (${maxFileBytes} bytes)`,
    )
  }

  return {
    id: String(fileRow.id),
    projectId,
    ownerSubject: String(projRow.subject),
    area: String(fileRow.area),
    path: filePath,
    filename,
    mimeType,
    bytes,
    sha256: String(fileRow.sha256).toLowerCase(),
    storageRelPath: String(fileRow.storage_rel_path ?? ''),
  }
}

export async function createOfficeVerifyJob(
  pool: Pool,
  projectId: string,
  rawBody: unknown,
  options: CreateOfficeVerifyJobOptions = {},
): Promise<CreateOfficeVerifyJobResponse> {
  const parsed = CreateOfficeVerifyJobRequestSchema.parse(rawBody ?? {})
  await ensureOfficeVerifySchema(pool)

  const maxFileBytes = Math.max(1024, Math.floor(options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES))
  const maxActive = Math.max(
    1,
    Math.floor(options.maxActiveJobsPerProject ?? OFFICE_VERIFY_MAX_ACTIVE_JOBS_PER_PROJECT),
  )
  const cacheTtlMs = Math.max(0, Math.floor(options.cacheTtlMs ?? OFFICE_VERIFY_CACHE_TTL_MS))
  const nowMs = options.nowMs ?? Date.now()

  const resolvedFile = await resolveProjectOfficeFile(
    pool,
    projectId,
    { fileId: parsed.fileId, path: parsed.path },
    maxFileBytes,
  )

  return withTransaction(pool, async (client) => {
    const [k1, k2] = computeAdvisoryLockKeys('office_verify_project', projectId)
    await client.query(`SELECT pg_advisory_xact_lock($1::int, $2::int)`, [k1, k2])

    // 1. Exact idempotency key deduplication
    if (parsed.idempotencyKey) {
      const existingRes = await client.query(
        `SELECT * FROM office_verify_jobs
         WHERE project_id = $1 AND idempotency_key = $2
         LIMIT 1`,
        [projectId, parsed.idempotencyKey],
      )
      const existing = existingRes.rows[0]
      if (existing) {
        if (String(existing.file_id) !== resolvedFile.id) {
          throw new HttpError(
            409,
            'office_verify_idempotency_conflict',
            `Idempotency key "${parsed.idempotencyKey}" is already bound to a different file`,
          )
        }
        const dto = mapOfficeVerifyJobRow(existing)
        return {
          ok: true,
          job: dto,
          deduplicated: true,
          cached: dto.status === 'completed',
        }
      }
    }

    // 2. Recent identical (project_id, file_sha256) completed job cache hit (< 10 min)
    if (cacheTtlMs > 0) {
      const cutoffIso = new Date(nowMs - cacheTtlMs).toISOString()
      const cachedRes = await client.query(
        `SELECT * FROM office_verify_jobs
         WHERE project_id = $1
           AND file_sha256 = $2
           AND status = 'completed'
           AND completed_at IS NOT NULL
           AND completed_at >= $3::timestamptz
         ORDER BY completed_at DESC, id DESC
         LIMIT 1`,
        [projectId, resolvedFile.sha256, cutoffIso],
      )
      if (cachedRes.rows[0]) {
        return {
          ok: true,
          job: mapOfficeVerifyJobRow(cachedRes.rows[0]),
          deduplicated: true,
          cached: true,
        }
      }
    }

    // 3. Per-project active job cap (max 5 queued/running -> 429)
    const activeRes = await client.query(
      `SELECT COUNT(*)::int AS cnt
       FROM office_verify_jobs
       WHERE project_id = $1 AND status IN ('queued', 'running')`,
      [projectId],
    )
    const activeCount = Number(activeRes.rows[0]?.cnt ?? 0)
    if (activeCount >= maxActive) {
      throw new HttpError(
        429,
        'office_verify_concurrency_limit',
        `Project ${projectId} has reached the active office verification job limit (${maxActive} queued/running)`,
        { limit: maxActive, active: activeCount, retryAfterSeconds: 15 },
      )
    }

    // 4. Insert newly queued async verification job
    const jobId = `ovj_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const insRes = await client.query(
      `INSERT INTO office_verify_jobs (
         id, project_id, owner_subject, file_id, file_path, file_sha256, mime_type,
         status, notify_on_complete, idempotency_key, attempts,
         created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7,
         'queued', $8, $9, 0,
         date_trunc('milliseconds', NOW()), date_trunc('milliseconds', NOW())
       )
       RETURNING *`,
      [
        jobId,
        projectId,
        resolvedFile.ownerSubject,
        resolvedFile.id,
        resolvedFile.path,
        resolvedFile.sha256,
        resolvedFile.mimeType,
        parsed.notifyOnComplete,
        parsed.idempotencyKey ?? null,
      ],
    )
    return {
      ok: true,
      job: mapOfficeVerifyJobRow(insRes.rows[0]!),
      deduplicated: false,
      cached: false,
    }
  })
}

export async function getOfficeVerifyJob(
  pool: Pool,
  projectId: string,
  jobId: string,
): Promise<GetOfficeVerifyJobResponse> {
  await ensureOfficeVerifySchema(pool)
  const res = await pool.query(`SELECT * FROM office_verify_jobs WHERE id = $1 LIMIT 1`, [jobId])
  const row = res.rows[0]
  if (!row) {
    throw new HttpError(404, 'office_verify_job_not_found', `Office verify job not found: ${jobId}`)
  }
  if (String(row.project_id) !== projectId) {
    throw new HttpError(
      403,
      'forbidden',
      `Office verify job ${jobId} does not belong to project ${projectId}`,
    )
  }
  return { ok: true, job: mapOfficeVerifyJobRow(row) }
}

export async function listOfficeVerifyJobs(
  pool: Pool,
  projectId: string,
  options: { limit?: number; status?: OfficeVerifyJobStatus } = {},
): Promise<ListOfficeVerifyJobsResponse> {
  await ensureOfficeVerifySchema(pool)
  const projRes = await pool.query(
    `SELECT id FROM projects WHERE id = $1 AND purged_at IS NULL LIMIT 1`,
    [projectId],
  )
  if (!projRes.rows[0]) {
    throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
  }
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 20)))
  const params: unknown[] = [projectId]
  let whereStatus = ''
  if (options.status) {
    params.push(options.status)
    whereStatus = ` AND status = $${params.length}`
  }
  params.push(limit)
  const res = await pool.query(
    `SELECT * FROM office_verify_jobs
     WHERE project_id = $1${whereStatus}
     ORDER BY created_at DESC, id DESC
     LIMIT $${params.length}`,
    params,
  )
  return {
    ok: true,
    projectId,
    jobs: res.rows.map(mapOfficeVerifyJobRow),
  }
}
