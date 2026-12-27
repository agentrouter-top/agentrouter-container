// Non-blocking Async Office Document Render & Visual Verify Worker (PR #107).
// - `FOR UPDATE SKIP LOCKED` bounded-concurrency worker (default max 2 concurrent conversions)
// - Reuses existing `convertOfficeFileToPdf` Gotenberg client & `.preview-cache/<sha256>.pdf` cache
// - Runs O(N) `inspectPdfMetrics` and emits ONE server-authoritative `AgentEvents` mesh signal
//   (`fromUri: 'system://office_verify'`, `wakeupPolicy: 'when_idle'`, ZERO raw document prose!)
// - Clean `SIGTERM` stop hook draining in-flight jobs BEFORE `pool.end()`
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { Pool } from 'pg'
import {
  OfficeVerifyMetricsSchema,
  formatEndpointUri,
  type OfficeVerifyMetrics,
} from '@agentrouter-top/container-protocol'
import type { RuntimeConfig } from '../../config.ts'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import type { SandboxStorage } from '../../storage.ts'
import type { ContainerStore } from '../../store.ts'
import { convertOfficeFileToPdf } from '../preview/office-preview-service.ts'
import { sendMeshMessage } from '../signals/agent-mesh-repo.ts'
import { ensureOfficeVerifySchema } from './office-verify-schema.ts'
import { inspectPdfMetrics } from './pdf-metrics.ts'

const STALE_LOCK_SECONDS = 180
const MAX_STALE_RECLAIM_ATTEMPTS = 3
const SYSTEM_FROM_URI = 'system://office_verify'

export interface OfficeVerifyWorkerOptions {
  pool: Pool
  storage: SandboxStorage
  store: ContainerStore
  config: RuntimeConfig
  pollIntervalMs?: number
  autoNudge?: boolean
  concurrency?: number
  staleLockSeconds?: number
  fetchImpl?: typeof fetch
}

export interface OfficeVerifyWorkerTickResult {
  reclaimedStale: number
  processedJobs: number
  completedJobs: number
  failedJobs: number
}

export interface OfficeVerifyWorker {
  nudge: () => void
  runOnce: () => Promise<OfficeVerifyWorkerTickResult>
  stop: () => Promise<void>
}

function sanitizeSafeErrorCode(err: unknown): string {
  const raw =
    err instanceof HttpError && err.code
      ? err.code
      : err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
        ? err.code
        : 'office_verify_failed'
  return raw.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 64) || 'office_verify_failed'
}

function sanitizeSafeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'Office verification failed')
  return (
    raw
      .replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted-url]')
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .trim()
      .slice(0, 300) || 'Office verification failed'
  )
}

export function startOfficeVerifyWorker(options: OfficeVerifyWorkerOptions): OfficeVerifyWorker {
  const { pool, storage, store, config } = options
  const workerId = `ovw_${process.pid}_${randomUUID().slice(0, 8)}`
  const concurrency = Math.max(1, Math.min(4, Math.floor(options.concurrency ?? 2)))
  const pollIntervalMs =
    options.pollIntervalMs !== undefined ? Math.max(0, Math.floor(options.pollIntervalMs)) : 1_000
  const autoNudge = options.autoNudge ?? pollIntervalMs > 0
  const staleLockSeconds = Math.max(10, Math.floor(options.staleLockSeconds ?? STALE_LOCK_SECONDS))

  let stopped = false
  let tickRunning = false
  let nudgePending = false
  let inFlightTick: Promise<OfficeVerifyWorkerTickResult> | null = null
  const activeJobPromises = new Set<Promise<void>>()

  async function reclaimStaleLocks(): Promise<number> {
    const cutoffIso = new Date(Date.now() - staleLockSeconds * 1000).toISOString()
    const { rows } = await pool.query(
      `SELECT id, attempts FROM office_verify_jobs
       WHERE status = 'running' AND locked_at IS NOT NULL AND locked_at < $1::timestamptz
       LIMIT 50`,
      [cutoffIso],
    )
    for (const row of rows) {
      if (Number(row.attempts ?? 0) >= MAX_STALE_RECLAIM_ATTEMPTS) {
        await pool.query(
          `UPDATE office_verify_jobs
           SET status = 'failed', locked_by = NULL, locked_at = NULL,
               error_code = 'worker_timeout', error_message = 'Office verification worker timed out',
               completed_at = date_trunc('milliseconds', NOW()), updated_at = date_trunc('milliseconds', NOW())
           WHERE id = $1 AND status = 'running'`,
          [row.id],
        )
      } else {
        await pool.query(
          `UPDATE office_verify_jobs
           SET status = 'queued', locked_by = NULL, locked_at = NULL,
               updated_at = date_trunc('milliseconds', NOW())
           WHERE id = $1 AND status = 'running'`,
          [row.id],
        )
      }
    }
    return rows.length
  }

  async function claimQueuedJobs(limit: number): Promise<Array<Record<string, unknown>>> {
    if (limit <= 0) return []
    return withTransaction(pool, async (client) => {
      const { rows } = await client.query(
        `SELECT id FROM office_verify_jobs
         WHERE status = 'queued'
         ORDER BY created_at ASC, id ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED`,
        [limit],
      )
      if (rows.length === 0) return []
      const ids = rows.map((r) => String(r.id))
      const claimed = await client.query(
        `UPDATE office_verify_jobs
         SET status = 'running', attempts = attempts + 1, locked_by = $2,
             locked_at = date_trunc('milliseconds', NOW()), updated_at = date_trunc('milliseconds', NOW())
         WHERE id = ANY($1::text[])
         RETURNING *`,
        [ids, workerId],
      )
      return claimed.rows
    })
  }

  async function emitVerificationMeshNotice(params: {
    jobId: string
    projectId: string
    fileId: string
    fileExt: string
    status: 'completed' | 'failed'
    metrics?: OfficeVerifyMetrics
    errorCode?: string
  }): Promise<string | null> {
    const toUri = formatEndpointUri({ kind: 'project_agent', projectId: params.projectId, role: 'frontdesk' })
    const safeExt = params.fileExt.replace(/[^a-z0-9.]/gi, '').slice(0, 12) || 'office'
    const m = params.metrics
    const hasIssues =
      params.status === 'failed' ||
      (m?.emptyPageCount ?? 0) > 0 ||
      (m?.suspectedOverflowPages.length ?? 0) > 0 ||
      (m?.warnings.length ?? 0) > 0
    const title =
      params.status === 'completed'
        ? `Office render verification completed (${safeExt})`
        : `Office render verification failed (${safeExt})`
    const summary =
      params.status === 'completed' && m
        ? `jobId=${params.jobId} fileId=${params.fileId} status=completed pageCount=${m.pageCount} emptyPageCount=${m.emptyPageCount} suspectedOverflowPages=[${m.suspectedOverflowPages.join(',')}] pdfBytes=${m.pdfBytes} sourceBytes=${m.sourceBytes} conversionMs=${m.conversionMs} warnings=[${m.warnings.join(',')}]`
        : `jobId=${params.jobId} fileId=${params.fileId} status=failed errorCode=${params.errorCode ?? 'office_verify_failed'}`
    const payload: Record<string, unknown> =
      params.status === 'completed' && m
        ? { kind: 'office_verify_result', jobId: params.jobId, fileId: params.fileId, status: 'completed', metrics: m }
        : { kind: 'office_verify_result', jobId: params.jobId, fileId: params.fileId, status: 'failed', errorCode: params.errorCode ?? 'office_verify_failed' }

    try {
      const sent = await sendMeshMessage(
        pool,
        {
          fromUri: SYSTEM_FROM_URI,
          toUri,
          topic: 'agent.mesh_message',
          severity: params.status === 'failed' ? 'high' : hasIssues ? 'medium' : 'low',
          title,
          summary,
          payload,
          expectReply: false,
          wakeupPolicy: 'when_idle',
          idempotencyKey: `office_verify_done:${params.jobId}`,
        },
        {
          caller: { kind: 'internal', actorId: SYSTEM_FROM_URI },
          eventsBus: store.eventsBus,
          sameTenantPolicy: config.meshSameTenantPolicy,
          pairRateLimitPerMin: config.meshRateLimitPairPerMin,
          bypassRateLimit: true,
        },
      )
      return sent.signal.id
    } catch {
      return null
    }
  }

  async function processSingleJob(jobRow: Record<string, unknown>): Promise<'completed' | 'failed'> {
    const jobId = String(jobRow.id)
    const projectId = String(jobRow.project_id)
    const fileId = String(jobRow.file_id)
    const filePath = String(jobRow.file_path)
    const notifyOnComplete = Boolean(jobRow.notify_on_complete)
    const fileExt = path.posix.extname(filePath).toLowerCase()

    try {
      const fileRes = await pool.query(
        `SELECT id, filename, mime_type, bytes, sha256, storage_rel_path
         FROM sandbox_files
         WHERE id = $1 AND project_id = $2 AND purged_at IS NULL AND deleted_at IS NULL
         LIMIT 1`,
        [fileId, projectId],
      )
      const fileRow = fileRes.rows[0]
      if (!fileRow) {
        throw new HttpError(404, 'file_not_found', 'Source file was deleted before verification started')
      }

      const filename = String(fileRow.filename)
      const mimeType = String(fileRow.mime_type)
      const sha256 = String(fileRow.sha256).toLowerCase()
      const sourceBytesData = await storage.readStoredFile(String(fileRow.storage_rel_path), sha256)
      const startedAt = Date.now()
      const extLower = path.posix.extname(filename).toLowerCase()
      const converted = await convertOfficeFileToPdf({
        fileBytes: sourceBytesData,
        filename,
        mimeType: extLower === '.pdf' ? mimeType : null,
        sha256,
        cacheDir: config.storageDir,
        gotenbergUrl: config.officePreviewGotenbergUrl,
        timeoutMs: config.officePreviewTimeoutMs,
        maxBytes: config.officePreviewMaxBytes,
        fetchImpl: options.fetchImpl,
      })
      const conversionMs = Math.max(0, Date.now() - startedAt)
      const previewPdfUrl = `/api/container/v1/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/preview-pdf`
      const metrics = OfficeVerifyMetricsSchema.parse(
        inspectPdfMetrics(converted.pdfBytes, {
          sourceBytes: sourceBytesData.byteLength,
          conversionMs,
          filename,
          mimeType,
          previewPdfUrl,
          cacheHit: converted.cacheStatus === 'HIT',
        }),
      )

      const meshSignalId = notifyOnComplete
        ? await emitVerificationMeshNotice({
            jobId,
            projectId,
            fileId,
            fileExt: path.posix.extname(filename).toLowerCase() || fileExt,
            status: 'completed',
            metrics,
          })
        : null

      await pool.query(
        `UPDATE office_verify_jobs
         SET status = 'completed', locked_by = NULL, locked_at = NULL,
             metrics_json = $2::jsonb, error_code = NULL, error_message = NULL,
             mesh_signal_id = COALESCE($3, mesh_signal_id),
             completed_at = date_trunc('milliseconds', NOW()), updated_at = date_trunc('milliseconds', NOW())
         WHERE id = $1`,
        [jobId, JSON.stringify(metrics), meshSignalId],
      )
      return 'completed'
    } catch (err) {
      const errorCode = sanitizeSafeErrorCode(err)
      const errorMessage = sanitizeSafeErrorMessage(err)
      const meshSignalId = notifyOnComplete
        ? await emitVerificationMeshNotice({ jobId, projectId, fileId, fileExt, status: 'failed', errorCode })
        : null
      await pool
        .query(
          `UPDATE office_verify_jobs
           SET status = 'failed', locked_by = NULL, locked_at = NULL,
               error_code = $2, error_message = $3,
               mesh_signal_id = COALESCE($4, mesh_signal_id),
               completed_at = date_trunc('milliseconds', NOW()), updated_at = date_trunc('milliseconds', NOW())
           WHERE id = $1`,
          [jobId, errorCode, errorMessage, meshSignalId],
        )
        .catch(() => {})
      return 'failed'
    }
  }

  async function runOnce(): Promise<OfficeVerifyWorkerTickResult> {
    if (stopped) return { reclaimedStale: 0, processedJobs: 0, completedJobs: 0, failedJobs: 0 }
    if (tickRunning && inFlightTick) {
      nudgePending = true
      return inFlightTick
    }
    tickRunning = true
    const promise = (async (): Promise<OfficeVerifyWorkerTickResult> => {
      try {
        await ensureOfficeVerifySchema(pool)
        const reclaimedStale = await reclaimStaleLocks()
        const claimed = await claimQueuedJobs(Math.max(0, concurrency - activeJobPromises.size))
        let completedJobs = 0
        let failedJobs = 0
        if (claimed.length > 0) {
          const tasks = claimed.map((row) => {
            const p = processSingleJob(row).then((outcome) => {
              if (outcome === 'completed') completedJobs += 1
              else failedJobs += 1
            })
            activeJobPromises.add(p)
            void p.finally(() => activeJobPromises.delete(p))
            return p
          })
          await Promise.all(tasks)
          if (autoNudge && !stopped) nudgePending = true
        }
        return { reclaimedStale, processedJobs: claimed.length, completedJobs, failedJobs }
      } finally {
        tickRunning = false
        inFlightTick = null
        if (nudgePending && autoNudge && !stopped) {
          nudgePending = false
          queueMicrotask(() => { if (!stopped) void runOnce().catch(() => {}) })
        }
      }
    })()
    inFlightTick = promise
    return promise
  }

  let pollTimer: ReturnType<typeof setInterval> | null = null
  if (pollIntervalMs > 0) {
    pollTimer = setInterval(() => {
      if (!stopped) {
        void runOnce().catch((err) => {
          process.stderr.write(`[container-runtime] office-verify worker tick error: ${err instanceof Error ? err.message : String(err)}\n`)
        })
      }
    }, pollIntervalMs)
    pollTimer.unref?.()
  }

  const nudge = () => {
    if (stopped || !autoNudge) return
    if (tickRunning) { nudgePending = true; return }
    queueMicrotask(() => { if (!stopped) void runOnce().catch(() => {}) })
  }

  return {
    nudge,
    runOnce,
    stop: async () => {
      stopped = true
      nudgePending = false
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
      if (inFlightTick) await inFlightTick.catch(() => {})
      if (activeJobPromises.size > 0) await Promise.allSettled([...activeJobPromises])
    },
  }
}
