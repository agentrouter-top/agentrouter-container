// Single-chunk ASR execution pipeline with silence fast-skip, shutdown abort requeue, and error backoff.
import type { Pool } from 'pg'
import type { RuntimeConfig } from '../../../config.ts'
import type { SandboxStorage } from '../../../storage.ts'
import type { ContainerStore } from '../../../store.ts'
import { sanitizeAsrErrorText } from '../../voice/asr-client.ts'
import { SILENCE_FAST_SKIP_PEAK_RMS, isWavChunkSilent } from '../audio-magic.ts'
import { billMeetingAsrUsage, runMeetingChunkAsr } from '../meeting-asr-runner.ts'
import { logMeetingTelemetry, mapMeetingSessionSummary, parseSpeakerMap } from '../meetings-helpers.ts'
import { checkBudgetAndLeaseBeforeAsr } from './budget-and-entitlement-gate.ts'
import {
  finalizeChunkTranscriptionTx,
  releaseCancelledSessionChunk,
  requeueChunkOnShutdown,
} from './chunk-claim-and-finalize.ts'
import {
  MAX_CHUNK_ATTEMPTS,
  RETRY_BACKOFF_SECONDS,
  releaseLeaseIfSessionIdle,
} from './stale-and-lease.ts'

export interface ProcessSingleChunkInput {
  pool: Pool
  storage: SandboxStorage
  store: ContainerStore
  config: RuntimeConfig
  resolveLane: () => string
  chunkTimeoutMs: number
  longTimeoutMs: number
  fetchImpl?: typeof fetch
  signal?: AbortSignal
  chunkRow: Record<string, unknown>
}

export async function processSingleChunk(input: ProcessSingleChunkInput): Promise<void> {
  const { pool, storage, store, config, resolveLane, chunkTimeoutMs, longTimeoutMs, fetchImpl, signal, chunkRow } = input
  const chunkId = String(chunkRow.id)
  const sessionId = String(chunkRow.session_id)
  const projectId = String(chunkRow.project_id)
  const seq = Number(chunkRow.seq ?? 0)
  const cfg = store.meetings.getConfig()

  const sRes = await pool.query(`SELECT * FROM meeting_sessions WHERE id = $1`, [sessionId])
  const sessionRow = sRes.rows[0]
  if (!sessionRow || String(sessionRow.status) === 'cancelled') {
    await releaseCancelledSessionChunk(pool, store, chunkId, sessionId)
    return
  }

  if (signal?.aborted) {
    await requeueChunkOnShutdown(pool, chunkId)
    return
  }

  const gate = await checkBudgetAndLeaseBeforeAsr({ pool, store, resolveLane, sessionRow, chunkRow })
  if (!gate.allowed) return

  const startedAtMs = Date.now()
  try {
    const currBytes = await storage.readStoredFile(String(chunkRow.storage_rel_path))
    if (signal?.aborted) {
      await requeueChunkOnShutdown(pool, chunkId)
      return
    }
    const mimeType = String(chunkRow.mime_type)

    // Pure-silence fast-skip (¥0 / 0 MOSS calls)
    if (mimeType === 'audio/wav' && isWavChunkSilent(currBytes, SILENCE_FAST_SKIP_PEAK_RMS).silent) {
      await finalizeChunkTranscriptionTx(pool, store, {
        sessionId,
        projectId,
        chunkId,
        seq,
        offsetMs: Number(chunkRow.offset_ms ?? 0),
        durationMs: Number(chunkRow.duration_ms ?? 0),
        isSilent: true,
        segments: [],
        rawText: '',
        speakerMap: parseSpeakerMap(sessionRow.speaker_map_json),
        asrModel: config.asrModel,
        asrDurationSec: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        chargedCredits: 0,
        billableTokens: 0,
        billedIdemKey: null,
      })
      return
    }

    const asrRun = await runMeetingChunkAsr({
      pool,
      storage,
      config,
      audioIngest: cfg,
      sessionId,
      sourceKind: String(sessionRow.source_kind),
      diarizationMode: String(sessionRow.diarization_mode),
      seq,
      offsetMs: Number(chunkRow.offset_ms ?? 0),
      durationMs: Number(chunkRow.duration_ms ?? 0),
      mimeType,
      currBytes,
      speakerMap: parseSpeakerMap(sessionRow.speaker_map_json),
      chunkTimeoutMs,
      longTimeoutMs,
      signal,
      fetchImpl,
    })

    const billed = await billMeetingAsrUsage({
      store,
      projectId,
      sessionId,
      chunkId,
      chunkSeq: seq,
      effectiveLane: gate.effectiveLane,
      model: asrRun.model,
      promptTokens: asrRun.promptTokens,
      completionTokens: asrRun.completionTokens,
      durationSeconds: asrRun.durationSeconds,
    })

    await finalizeChunkTranscriptionTx(pool, store, {
      sessionId,
      projectId,
      chunkId,
      seq,
      offsetMs: Number(chunkRow.offset_ms ?? 0),
      durationMs: Number(chunkRow.duration_ms ?? 0),
      isSilent: false,
      segments: asrRun.segments,
      rawText: asrRun.rawText,
      speakerMap: asrRun.speakerMap,
      asrModel: asrRun.model,
      asrDurationSec: asrRun.durationSeconds,
      promptTokens: asrRun.promptTokens,
      completionTokens: asrRun.completionTokens,
      totalTokens: asrRun.totalTokens,
      chargedCredits: billed.chargedCredits,
      billableTokens: billed.billableTokens,
      billedIdemKey: billed.idemKey,
    })

    logMeetingTelemetry('meeting_chunk_asr_ok', {
      projectId,
      sessionId,
      seq,
      bytes: currBytes.byteLength,
      durationSec: asrRun.durationSeconds,
      promptTokens: asrRun.promptTokens,
      completionTokens: asrRun.completionTokens,
      creditsCharged: billed.chargedCredits,
      latencyMs: Math.max(0, Date.now() - startedAtMs),
      segmentCount: asrRun.segments.length,
    })
  } catch (err) {
    if (signal?.aborted) {
      await requeueChunkOnShutdown(pool, chunkId)
      return
    }
    const attempts = Number(chunkRow.attempts ?? 1)
    const safeErr = sanitizeAsrErrorText(
      err instanceof Error ? err.message : String(err),
      [config.asrApiKey, config.asrBaseUrl],
    )
    const errCode =
      err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
        ? err.code
        : 'asr_chunk_failed'
    if (attempts >= MAX_CHUNK_ATTEMPTS) {
      await pool.query(
        `UPDATE meeting_audio_chunks
         SET status = 'failed', locked_by = NULL, locked_at = NULL,
             error_code = $2, error_message = $3, updated_at = NOW()
         WHERE id = $1`,
        [chunkId, errCode, safeErr],
      )
      const sUpd = await pool.query(
        `UPDATE meeting_sessions
         SET failed_chunk_count = (
               SELECT COUNT(*)::int FROM meeting_audio_chunks
               WHERE session_id = $1 AND status = 'failed'
             ),
             error_code = $2,
             error_message = $3,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [sessionId, errCode, safeErr],
      )
      if (sUpd.rows[0]) {
        store.meetings.emitSessionUpdated(mapMeetingSessionSummary(sUpd.rows[0]))
      }
      await releaseLeaseIfSessionIdle(pool, store, sessionId)
    } else {
      const delaySec =
        RETRY_BACKOFF_SECONDS[Math.min(attempts - 1, RETRY_BACKOFF_SECONDS.length - 1)] ?? 30
      await pool.query(
        `UPDATE meeting_audio_chunks
         SET status = 'queued', locked_by = NULL, locked_at = NULL,
             next_attempt_at = $2::timestamptz, error_code = $3, error_message = $4, updated_at = NOW()
         WHERE id = $1`,
        [chunkId, new Date(Date.now() + delaySec * 1000).toISOString(), errCode, safeErr],
      )
    }
    logMeetingTelemetry('meeting_chunk_asr_err', {
      projectId,
      sessionId,
      seq,
      attempts,
      errorCode: errCode,
    })
  }
}
