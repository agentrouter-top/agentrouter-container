// Atomic multi-replica stale-lock reclamation, session lease release, and ASR pause helpers.
import type { Pool } from 'pg'
import type { MeetingAsrPauseReason, MeetingSessionSummary } from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../../db.ts'
import type { ContainerStore } from '../../../store.ts'
import { mapMeetingSessionSummary } from '../meetings-helpers.ts'

export const STALE_LOCK_SECONDS = 360
export const MAX_CHUNK_ATTEMPTS = 5
export const RETRY_BACKOFF_SECONDS = [5, 15, 45, 120, 120] as const

export async function releaseLeaseIfSessionIdle(
  pool: Pool,
  store: ContainerStore,
  sessionId: string,
): Promise<void> {
  const activeRes = await pool.query(
    `SELECT 1 FROM meeting_audio_chunks
     WHERE session_id = $1 AND status IN ('queued', 'transcribing')
     LIMIT 1`,
    [sessionId],
  )
  if (activeRes.rows.length > 0) return
  const existingRes = await pool.query(
    `SELECT project_id, lane_lease_dispatch_id
     FROM meeting_sessions
     WHERE id = $1 AND lane_lease_dispatch_id IS NOT NULL`,
    [sessionId],
  )
  const row = existingRes.rows[0]
  if (!row?.lane_lease_dispatch_id) return
  await pool.query(
    `UPDATE meeting_sessions
     SET lane_lease_dispatch_id = NULL, updated_at = NOW()
     WHERE id = $1`,
    [sessionId],
  )
  await store
    .releaseWorkerDispatchLease(String(row.project_id), String(row.lane_lease_dispatch_id))
    .catch(() => {})
}

export async function pauseSessionAsr(
  pool: Pool,
  store: ContainerStore,
  sessionId: string,
  projectId: string,
  chunkId: string,
  reason: MeetingAsrPauseReason,
  dispatchIdHint?: string | null,
): Promise<void> {
  await pool.query(
    `UPDATE meeting_audio_chunks
     SET status = 'uploaded', locked_by = NULL, locked_at = NULL, updated_at = NOW()
     WHERE session_id = $1 AND (id = $2 OR status = 'queued')`,
    [sessionId, chunkId],
  )
  const existingRes = await pool.query(
    `SELECT lane_lease_dispatch_id FROM meeting_sessions WHERE id = $1`,
    [sessionId],
  )
  const dispatchId = existingRes.rows[0]?.lane_lease_dispatch_id
    ? String(existingRes.rows[0].lane_lease_dispatch_id)
    : dispatchIdHint || `mtg:${sessionId}`
  const sRes = await pool.query(
    `UPDATE meeting_sessions
     SET asr_paused_reason = $2,
         lane_lease_dispatch_id = NULL,
         updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [sessionId, reason],
  )
  await store.releaseWorkerDispatchLease(projectId, dispatchId).catch(() => {})
  if (sRes.rows[0]) {
    store.meetings.emitSessionUpdated(mapMeetingSessionSummary(sRes.rows[0]))
  }
}

export async function reclaimStaleLocks(pool: Pool, store: ContainerStore): Promise<number> {
  const cutoffIso = new Date(Date.now() - STALE_LOCK_SECONDS * 1000).toISOString()
  const { reclaimed, failedSessions } = await withTransaction(pool, async (client) => {
    const { rows } = await client.query(
      `SELECT id, session_id, attempts
       FROM meeting_audio_chunks
       WHERE status = 'transcribing' AND locked_at IS NOT NULL AND locked_at < $1::timestamptz
       ORDER BY locked_at ASC, id ASC
       LIMIT 50
       FOR UPDATE SKIP LOCKED`,
      [cutoffIso],
    )
    let count = 0
    const updatedFailed = new Map<string, MeetingSessionSummary>()

    for (const r of rows) {
      const attempts = Number(r.attempts ?? 0)
      const sessionId = String(r.session_id)
      if (attempts >= MAX_CHUNK_ATTEMPTS) {
        const upd = await client.query(
          `UPDATE meeting_audio_chunks
           SET status = 'failed', locked_by = NULL, locked_at = NULL,
               error_code = 'asr_worker_timeout', error_message = '音频转写超时，请重试', updated_at = NOW()
           WHERE id = $1 AND status = 'transcribing'`,
          [r.id],
        )
        if ((upd.rowCount ?? 0) === 0) continue
        const sUpd = await client.query(
          `UPDATE meeting_sessions
           SET failed_chunk_count = (
                 SELECT COUNT(*)::int FROM meeting_audio_chunks
                 WHERE session_id = $1 AND status = 'failed'
               ),
               error_code = 'asr_worker_timeout',
               error_message = '音频转写超时，请重试',
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [sessionId],
        )
        if (sUpd.rows[0]) {
          updatedFailed.set(sessionId, mapMeetingSessionSummary(sUpd.rows[0]))
        }
      } else {
        const delaySec =
          RETRY_BACKOFF_SECONDS[Math.min(attempts, RETRY_BACKOFF_SECONDS.length - 1)] ?? 30
        const upd = await client.query(
          `UPDATE meeting_audio_chunks
           SET status = 'queued', locked_by = NULL, locked_at = NULL,
               next_attempt_at = $2::timestamptz, updated_at = NOW()
           WHERE id = $1 AND status = 'transcribing'`,
          [r.id, new Date(Date.now() + delaySec * 1000).toISOString()],
        )
        if ((upd.rowCount ?? 0) === 0) continue
      }
      count += 1
    }

    return { reclaimed: count, failedSessions: Array.from(updatedFailed.entries()) }
  })

  for (const [sessionId, summary] of failedSessions) {
    await releaseLeaseIfSessionIdle(pool, store, sessionId)
    store.meetings.emitSessionUpdated(summary)
  }

  return reclaimed
}
