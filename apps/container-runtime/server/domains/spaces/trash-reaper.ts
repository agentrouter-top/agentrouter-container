// 7-Day Trash Retention Reaper Worker (CONTRACT.md §1.4).
// Periodically purges soft-deleted `sandbox_files` & `project_folders` past retention window
// and safely garbage-collects their physical blobs + `sandbox_file_versions` blobs.
import type { Pool } from 'pg'
import type { SandboxStorage } from '../../storage.ts'
import { safePurgeSandboxFileIds } from './tree-crud-schemas.ts'

export const DEFAULT_TRASH_RETENTION_DAYS = 7
export const DEFAULT_TRASH_REAPER_INTERVAL_MS = 3_600_000
const MAX_PURGE_BATCH_SIZE = 200

export interface TrashReaperConfig {
  retentionDays?: number
  intervalMs?: number
}

export interface TrashReaperRunResult {
  purgedFiles: number
  purgedFolders: number
  reclaimedBytes: number
}

export interface TrashReaperWorker {
  stop: () => void
  runOnce: () => Promise<TrashReaperRunResult>
  readonly retentionDays: number
  readonly intervalMs: number
}

export function resolveTrashRetentionDays(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.TRASH_RETENTION_DAYS?.trim()
  if (!raw) return DEFAULT_TRASH_RETENTION_DAYS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return DEFAULT_TRASH_RETENTION_DAYS
  return Math.max(1, Math.min(90, Math.floor(parsed)))
}

export function resolveTrashReaperIntervalMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.TRASH_REAPER_INTERVAL_MS?.trim()
  if (!raw) return DEFAULT_TRASH_REAPER_INTERVAL_MS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return DEFAULT_TRASH_REAPER_INTERVAL_MS
  return Math.floor(parsed)
}

export function startTrashReaperWorker(
  pool: Pool,
  storage: SandboxStorage,
  configOrEnv: TrashReaperConfig | Record<string, string | undefined> = process.env,
): TrashReaperWorker {
  const isConfigObj =
    'retentionDays' in configOrEnv || 'intervalMs' in configOrEnv
  const retentionDays = isConfigObj
    ? Math.max(
        1,
        Math.min(
          90,
          Math.floor((configOrEnv as TrashReaperConfig).retentionDays ?? DEFAULT_TRASH_RETENTION_DAYS),
        ),
      )
    : resolveTrashRetentionDays(configOrEnv as Record<string, string | undefined>)
  const intervalMs = isConfigObj
    ? Math.floor((configOrEnv as TrashReaperConfig).intervalMs ?? DEFAULT_TRASH_REAPER_INTERVAL_MS)
    : resolveTrashReaperIntervalMs(configOrEnv as Record<string, string | undefined>)

  let stopped = false
  let running = false

  async function runOnce(): Promise<TrashReaperRunResult> {
    if (running) {
      return { purgedFiles: 0, purgedFolders: 0, reclaimedBytes: 0 }
    }
    running = true
    try {
      // Compute cutoff timestamp in JS for 100% PG 15+ & PGlite compatibility
      const cutoffIso = new Date(Date.now() - retentionDays * 86_400_000).toISOString()

      const expiredFilesRes = await pool.query(
        `SELECT id
         FROM sandbox_files
         WHERE deleted_at IS NOT NULL
           AND purged_at IS NULL
           AND deleted_at < $1::timestamptz
         ORDER BY deleted_at ASC
         LIMIT $2`,
        [cutoffIso, MAX_PURGE_BATCH_SIZE],
      )
      const expiredFileIds = expiredFilesRes.rows.map((r) => String(r.id))
      const filePurge =
        expiredFileIds.length > 0
          ? await safePurgeSandboxFileIds(pool, storage, expiredFileIds)
          : { purgedFilesCount: 0, reclaimedBytes: 0, deletedBlobCount: 0 }

      const expiredFoldersRes = await pool.query(
        `SELECT id
         FROM project_folders
         WHERE deleted_at IS NOT NULL
           AND purged_at IS NULL
           AND deleted_at < $1::timestamptz
         ORDER BY deleted_at ASC
         LIMIT $2`,
        [cutoffIso, MAX_PURGE_BATCH_SIZE],
      )
      let purgedFolders = 0
      if (expiredFoldersRes.rows.length > 0) {
        const folderIds = expiredFoldersRes.rows.map((r) => String(r.id))
        const upd = await pool.query(
          `UPDATE project_folders
           SET purged_at = NOW(), updated_at = NOW()
           WHERE id = ANY($1::text[]) AND purged_at IS NULL`,
          [folderIds],
        )
        purgedFolders = upd.rowCount ?? folderIds.length
      }

      return {
        purgedFiles: filePurge.purgedFilesCount,
        purgedFolders,
        reclaimedBytes: filePurge.reclaimedBytes,
      }
    } finally {
      running = false
    }
  }

  let timer: ReturnType<typeof setInterval> | null = null
  if (intervalMs > 0) {
    timer = setInterval(() => {
      if (stopped) return
      void runOnce().catch((err) => {
        process.stderr.write(
          `[container-runtime] trash reaper tick error: ${err instanceof Error ? err.message : String(err)}\n`,
        )
      })
    }, intervalMs)
    timer.unref?.()
  }

  return {
    retentionDays,
    intervalMs,
    runOnce,
    stop: () => {
      stopped = true
      if (timer) {
        clearInterval(timer)
        timer = null
      }
    },
  }
}
