// Per-session ordered chunk claiming (`FOR UPDATE SKIP LOCKED`), finalization tx, and shutdown/cancel release.
import type { Pool } from 'pg'
import type { MeetingSegment } from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../../db.ts'
import type { ContainerStore } from '../../../store.ts'
import { mapMeetingSessionSummary, type parseSpeakerMap } from '../meetings-helpers.ts'
import { releaseLeaseIfSessionIdle } from './stale-and-lease.ts'

export interface FinalizeChunkTranscriptionParams {
  sessionId: string
  projectId: string
  chunkId: string
  seq: number
  offsetMs: number
  durationMs: number
  isSilent: boolean
  segments: MeetingSegment[]
  rawText: string
  speakerMap: ReturnType<typeof parseSpeakerMap>
  asrModel: string
  asrDurationSec: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
  chargedCredits: number
  billableTokens: number
  billedIdemKey: string | null
}

export async function claimNextChunks(
  pool: Pool,
  workerId: string,
  limit: number,
): Promise<Array<Record<string, unknown>>> {
  return withTransaction(pool, async (client) => {
    const nowIso = new Date().toISOString()
    const { rows } = await client.query(
      `SELECT c.id
       FROM meeting_audio_chunks c
       INNER JOIN meeting_sessions s ON s.id = c.session_id
       WHERE c.status = 'queued'
         AND c.next_attempt_at <= $1::timestamptz
         AND s.status IN ('recording', 'paused', 'uploading', 'finalizing')
         AND s.asr_paused_reason IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM meeting_audio_chunks prev
           WHERE prev.session_id = c.session_id
             AND prev.seq < c.seq
             AND prev.status IN ('uploaded', 'queued', 'transcribing')
         )
         AND NOT EXISTS (
           SELECT 1 FROM meeting_audio_chunks running
           WHERE running.session_id = c.session_id
             AND running.status = 'transcribing'
         )
       ORDER BY c.next_attempt_at ASC, c.seq ASC
       LIMIT $2
       FOR UPDATE OF c SKIP LOCKED`,
      [nowIso, limit],
    )
    if (rows.length === 0) return []
    const ids = rows.map((r) => String(r.id))
    const claimed = await client.query(
      `UPDATE meeting_audio_chunks
       SET status = 'transcribing',
           attempts = attempts + 1,
           locked_by = $2,
           locked_at = NOW(),
           updated_at = NOW()
       WHERE id = ANY($1::text[])
       RETURNING *`,
      [ids, workerId],
    )
    const seenSessions = new Set<string>()
    const accepted: Array<Record<string, unknown>> = []
    const releaseIds: string[] = []
    for (const row of claimed.rows) {
      const sid = String(row.session_id)
      if (seenSessions.has(sid)) {
        releaseIds.push(String(row.id))
      } else {
        seenSessions.add(sid)
        accepted.push(row)
      }
    }
    if (releaseIds.length > 0) {
      await client.query(
        `UPDATE meeting_audio_chunks
         SET status = 'queued', attempts = GREATEST(0, attempts - 1), locked_by = NULL, locked_at = NULL
         WHERE id = ANY($1::text[])`,
        [releaseIds],
      )
    }
    return accepted
  })
}

export async function queueGlobalPassLiveSessions(pool: Pool): Promise<void> {
  const { rows } = await pool.query(
    `SELECT id FROM meeting_sessions
     WHERE status = 'finalizing'
       AND source_kind = 'live_recording'
       AND diarization_mode = 'global_pass'
       AND asr_paused_reason IS NULL
       AND EXISTS (
         SELECT 1 FROM meeting_audio_chunks c
         WHERE c.session_id = meeting_sessions.id AND c.status = 'uploaded'
       )
     LIMIT 3`,
  )
  for (const r of rows) {
    await pool.query(
      `UPDATE meeting_audio_chunks
       SET status = 'queued', next_attempt_at = NOW(), updated_at = NOW()
       WHERE session_id = $1 AND status = 'uploaded'`,
      [r.id],
    )
  }
}

export async function releaseCancelledSessionChunk(
  pool: Pool,
  store: ContainerStore,
  chunkId: string,
  sessionId: string,
): Promise<void> {
  await pool.query(
    `UPDATE meeting_audio_chunks
     SET status = 'uploaded', locked_by = NULL, locked_at = NULL, updated_at = NOW()
     WHERE id = $1 AND status = 'transcribing'`,
    [chunkId],
  )
  await releaseLeaseIfSessionIdle(pool, store, sessionId)
}

export async function requeueChunkOnShutdown(pool: Pool, chunkId: string): Promise<void> {
  await pool.query(
    `UPDATE meeting_audio_chunks
     SET status = 'queued',
         attempts = GREATEST(0, attempts - 1),
         locked_by = NULL,
         locked_at = NULL,
         next_attempt_at = NOW(),
         updated_at = NOW()
     WHERE id = $1 AND status = 'transcribing'`,
    [chunkId],
  )
}

export async function finalizeChunkTranscriptionTx(
  pool: Pool,
  store: ContainerStore,
  params: FinalizeChunkTranscriptionParams,
): Promise<void> {
  const updatedSession = await withTransaction(pool, async (client) => {
    await client.query(
      `UPDATE meeting_audio_chunks
       SET status = 'transcribed',
           is_silent = $2,
           locked_by = NULL,
           locked_at = NULL,
           asr_model = $3,
           asr_duration_sec = $4,
           asr_prompt_tokens = $5,
           asr_completion_tokens = $6,
           asr_total_tokens = $7,
           billed_usage_idem_key = $8,
           segments_json = $9::jsonb,
           raw_text = $10,
           error_code = NULL,
           error_message = NULL,
           updated_at = NOW()
       WHERE id = $1`,
      [
        params.chunkId,
        params.isSilent,
        params.asrModel,
        params.asrDurationSec,
        params.promptTokens,
        params.completionTokens,
        params.totalTokens,
        params.billedIdemKey,
        JSON.stringify(params.segments),
        params.rawText,
      ],
    )

    const sRes = await client.query(
      `UPDATE meeting_sessions
       SET transcribed_chunk_count = (
             SELECT COUNT(*)::int FROM meeting_audio_chunks
             WHERE session_id = $1 AND status = 'transcribed'
           ),
           charged_credits = charged_credits + $2,
           billable_tokens_total = billable_tokens_total + $3,
           actual_audio_seconds = GREATEST(
             actual_audio_seconds,
             COALESCE(
               (SELECT SUM(GREATEST(COALESCE(asr_duration_sec, 0), COALESCE(duration_ms, 0) / 1000.0))
                FROM meeting_audio_chunks
                WHERE session_id = $1),
               0
             )
           ),
           speaker_map_json = $4::jsonb,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        params.sessionId,
        params.chargedCredits,
        params.billableTokens,
        JSON.stringify(params.speakerMap),
      ],
    )
    return mapMeetingSessionSummary(sRes.rows[0]!)
  })

  store.meetings.emitChunkTranscribed({
    projectId: params.projectId,
    sessionId: params.sessionId,
    seq: params.seq,
    offsetMs: params.offsetMs,
    durationMs: params.durationMs,
    isSilent: params.isSilent,
    segments: params.segments,
    transcribedChunkCount: updatedSession.transcribedChunkCount,
    chunkCount: updatedSession.chunkCount,
  })
  store.meetings.emitSessionUpdated(updatedSession)
}
