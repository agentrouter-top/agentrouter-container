// Non-Blocking Async Meeting Transcription Worker (`FOR UPDATE SKIP LOCKED`).
// - Claims chunks strictly per-session in ascending `seq` order + reclaims stale locks
// - Delegates MOSS diarized ASR, 5s overlap & PR #94 billing to `meeting-asr-runner.ts`
// - Delegates finalize archival & 7-day raw-chunk reaping to `meeting-archiver.ts`
// - Clean `SIGTERM` drain awaiting any in-flight tick before `pool.end()`
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import type { MeetingAsrPauseReason, MeetingSegment } from '@agentrouter-top/container-protocol'
import type { RuntimeConfig } from '../../config.ts'
import { withTransaction } from '../../db.ts'
import type { SandboxStorage } from '../../storage.ts'
import type { ContainerStore } from '../../store.ts'
import { sanitizeAsrErrorText } from '../voice/asr-client.ts'
import { SILENCE_FAST_SKIP_PEAK_RMS, isWavChunkSilent } from './audio-magic.ts'
import {
  finalizeReadyMeetingSessions,
  reapExpiredMeetingChunks,
  type MeetingArchiverDeps,
} from './meeting-archiver.ts'
import { billMeetingAsrUsage, runMeetingChunkAsr } from './meeting-asr-runner.ts'
import {
  logMeetingTelemetry,
  mapMeetingSessionSummary,
  parseSpeakerMap,
  resolveEffectiveMeetingBillingLane,
} from './meetings-helpers.ts'
import { ensureMeetingsSchema } from './meetings-schema.ts'

const STALE_LOCK_SECONDS = 360
const MAX_CHUNK_ATTEMPTS = 5
const RETRY_BACKOFF_SECONDS = [5, 15, 45, 120, 120] as const

export interface MeetingWorkerOptions {
  pool: Pool
  storage: SandboxStorage
  store: ContainerStore
  config: RuntimeConfig
  pollIntervalMs?: number
  autoNudge?: boolean
  reaperIntervalMs?: number
  concurrency?: number
  fetchImpl?: typeof fetch
}

export interface MeetingWorkerTickResult {
  reclaimedStale: number
  processedChunks: number
  finalizedSessions: number
  reapedSessions: number
}

export interface MeetingWorker {
  nudge: () => void
  runOnce: () => Promise<MeetingWorkerTickResult>
  reapOnce: () => Promise<number>
  stop: () => Promise<void>
}

export function startMeetingWorker(options: MeetingWorkerOptions): MeetingWorker {
  const { pool, storage, store, config } = options
  const archiverDeps: MeetingArchiverDeps = { pool, storage, store, config }
  const workerId = `mwk_${process.pid}_${randomUUID().slice(0, 8)}`
  const concurrency = Math.max(
    1,
    Math.min(16, Math.floor(options.concurrency ?? config.meetingWorkerConcurrency ?? 3)),
  )
  const pollIntervalMs =
    options.pollIntervalMs !== undefined ? options.pollIntervalMs : config.meetingWorkerPollMs ?? 1500
  const autoNudge = options.autoNudge ?? pollIntervalMs > 0
  const reaperIntervalMs = options.reaperIntervalMs ?? 3_600_000
  const chunkTimeoutMs = config.meetingAsrChunkTimeoutMs ?? 60_000
  const longTimeoutMs = config.meetingAsrLongTimeoutMs ?? 300_000

  let stopped = false
  let tickRunning = false
  let nudgePending = false
  let inFlightTick: Promise<MeetingWorkerTickResult> | null = null
  let lastReapAtMs = 0

  const resolveLane = (): string =>
    resolveEffectiveMeetingBillingLane(
      store.meetings.getConfig().billing.lane,
      store.resolveLaneQuotaPolicy().policy,
    )

  async function reclaimStaleLocks(): Promise<number> {
    const cutoffIso = new Date(Date.now() - STALE_LOCK_SECONDS * 1000).toISOString()
    const { rows } = await pool.query(
      `SELECT id, session_id, attempts FROM meeting_audio_chunks
       WHERE status = 'transcribing' AND locked_at IS NOT NULL AND locked_at < $1::timestamptz
       LIMIT 50`,
      [cutoffIso],
    )
    let reclaimed = 0
    for (const r of rows) {
      const attempts = Number(r.attempts ?? 0)
      if (attempts >= MAX_CHUNK_ATTEMPTS) {
        await pool.query(
          `UPDATE meeting_audio_chunks
           SET status = 'failed', locked_by = NULL, locked_at = NULL,
               error_code = 'asr_worker_timeout', error_message = '音频转写超时，请重试', updated_at = NOW()
           WHERE id = $1 AND status = 'transcribing'`,
          [r.id],
        )
        await pool.query(
          `UPDATE meeting_sessions
           SET failed_chunk_count = (
                 SELECT COUNT(*)::int FROM meeting_audio_chunks
                 WHERE session_id = $1 AND status = 'failed'
               ),
               updated_at = NOW()
           WHERE id = $1`,
          [r.session_id],
        )
        await releaseLeaseIfSessionIdle(String(r.session_id))
      } else {
        const delaySec =
          RETRY_BACKOFF_SECONDS[Math.min(attempts, RETRY_BACKOFF_SECONDS.length - 1)] ?? 30
        await pool.query(
          `UPDATE meeting_audio_chunks
           SET status = 'queued', locked_by = NULL, locked_at = NULL,
               next_attempt_at = $2::timestamptz, updated_at = NOW()
           WHERE id = $1 AND status = 'transcribing'`,
          [r.id, new Date(Date.now() + delaySec * 1000).toISOString()],
        )
      }
      reclaimed += 1
    }
    return reclaimed
  }

  async function releaseLeaseIfSessionIdle(sessionId: string): Promise<void> {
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

  async function pauseSessionAsr(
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
    const dispatchId =
      existingRes.rows[0]?.lane_lease_dispatch_id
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

  async function checkBudgetAndLeaseBeforeAsr(
    sessionRow: Record<string, unknown>,
    chunkRow: Record<string, unknown>,
  ): Promise<{ allowed: boolean; effectiveLane: string }> {
    const chunkId = String(chunkRow.id)
    const sessionId = String(sessionRow.id)
    const projectId = String(sessionRow.project_id)
    const charged = Number(sessionRow.charged_credits ?? 0)
    const ceiling = Number(sessionRow.budget_ceiling_credits ?? 1500)
    const effectiveLane = resolveLane()
    const dispatchId = sessionRow.lane_lease_dispatch_id
      ? String(sessionRow.lane_lease_dispatch_id)
      : `mtg:${sessionId}`

    const subject = String(sessionRow.subject ?? '')
    if (subject && typeof store.evaluateAccountEntitlement === 'function') {
      const isGuest =
        subject.startsWith('gst_') &&
        (typeof store.hasCustomerAccount !== 'function' ||
          !(await store.hasCustomerAccount(subject)))
      const isExplicitOperator =
        !isGuest &&
        !subject.startsWith('gst_') &&
        Array.isArray(store.operatorSubjects) &&
        store.operatorSubjects.includes(subject)
      const { resolved, decision } = await store.evaluateAccountEntitlement({
        subject,
        isGuest,
        isExplicitOperator,
        key: 'meetingCaptureEnabled',
      })
      if (!decision.allowed) {
        await pauseSessionAsr(sessionId, projectId, chunkId, 'entitlement_duration_cap', dispatchId)
        logMeetingTelemetry('meeting_asr_paused', {
          projectId,
          sessionId,
          reason: 'entitlement_duration_cap',
          entitlementKey: 'meetingCaptureEnabled',
        })
        return { allowed: false, effectiveLane }
      }
      const capMinRaw = resolved.values.meetingCaptureMaxMinutes
      const capMin =
        !isExplicitOperator &&
        typeof capMinRaw === 'number' &&
        Number.isFinite(capMinRaw) &&
        capMinRaw > 0
          ? Math.floor(capMinRaw)
          : 0
      if (capMin > 0) {
        const capSec = capMin * 60
        const priorRes = await pool.query(
          `SELECT COALESCE(SUM(
             CASE WHEN id = $2 THEN 0
                  ELSE GREATEST(COALESCE(asr_duration_sec, 0), COALESCE(duration_ms, 0) / 1000.0)
             END
           ), 0)::float8 AS prior_sec
           FROM meeting_audio_chunks
           WHERE session_id = $1 AND status = 'transcribed'`,
          [sessionId, chunkId],
        )
        const transcribedPriorSec = Number(priorRes.rows[0]?.prior_sec ?? 0)
        const chunkKnownSec = Number(chunkRow.duration_ms ?? 0) / 1000
        if (transcribedPriorSec >= capSec || transcribedPriorSec + chunkKnownSec > capSec) {
          await pauseSessionAsr(sessionId, projectId, chunkId, 'entitlement_duration_cap', dispatchId)
          logMeetingTelemetry('meeting_asr_paused', {
            projectId,
            sessionId,
            reason: 'entitlement_duration_cap',
            transcribedPriorSec,
            capSec,
          })
          return { allowed: false, effectiveLane }
        }
      }
    }

    if (charged >= ceiling) {
      await pauseSessionAsr(sessionId, projectId, chunkId, 'budget_ceiling', dispatchId)
      logMeetingTelemetry('meeting_asr_paused', {
        projectId,
        sessionId,
        reason: 'budget_ceiling',
        chargedCredits: charged,
        budgetCeilingCredits: ceiling,
      })
      return { allowed: false, effectiveLane }
    }

    const lease = await store.acquireWorkerDispatchLease(projectId, {
      dispatchId,
      lane: effectiveLane,
      estimatedCredits: Math.min(Math.max(1, ceiling - charged), 200),
      estimatedTokens: 30_000,
      leaseTtlSeconds: 900,
    })
    const leaseDenied =
      lease.reason !== 'manual_release_mode' &&
      (!lease.admitted || lease.decision?.allowed === false)
    if (leaseDenied) {
      const pauseReason: MeetingAsrPauseReason =
        lease.workerQuotaState === 'exhausted' || lease.decision?.state === 'exhausted'
          ? 'quota_exhausted'
          : 'reserve_only'
      await pauseSessionAsr(sessionId, projectId, chunkId, pauseReason, dispatchId)
      logMeetingTelemetry('meeting_asr_paused', {
        projectId,
        sessionId,
        reason: pauseReason,
        workerQuotaState: lease.workerQuotaState,
      })
      return { allowed: false, effectiveLane }
    }
    if (lease.admitted && !sessionRow.lane_lease_dispatch_id) {
      await pool.query(
        `UPDATE meeting_sessions SET lane_lease_dispatch_id = $2, updated_at = NOW() WHERE id = $1`,
        [sessionId, dispatchId],
      )
    }
    return { allowed: true, effectiveLane }
  }

  async function claimNextChunks(limit: number): Promise<Array<Record<string, unknown>>> {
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

  async function finalizeChunkTranscriptionTx(params: {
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
  }): Promise<void> {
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

  async function processSingleChunk(chunkRow: Record<string, unknown>): Promise<void> {
    const chunkId = String(chunkRow.id)
    const sessionId = String(chunkRow.session_id)
    const projectId = String(chunkRow.project_id)
    const seq = Number(chunkRow.seq ?? 0)
    const cfg = store.meetings.getConfig()

    const sRes = await pool.query(`SELECT * FROM meeting_sessions WHERE id = $1`, [sessionId])
    const sessionRow = sRes.rows[0]
    if (!sessionRow || String(sessionRow.status) === 'cancelled') return

    const gate = await checkBudgetAndLeaseBeforeAsr(sessionRow, chunkRow)
    if (!gate.allowed) return

    const startedAtMs = Date.now()
    try {
      const currBytes = await storage.readStoredFile(String(chunkRow.storage_rel_path))
      const mimeType = String(chunkRow.mime_type)

      // Pure-silence fast-skip (¥0 / 0 MOSS calls)
      if (mimeType === 'audio/wav' && isWavChunkSilent(currBytes, SILENCE_FAST_SKIP_PEAK_RMS).silent) {
        await finalizeChunkTranscriptionTx({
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
        fetchImpl: options.fetchImpl,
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

      await finalizeChunkTranscriptionTx({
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
        await releaseLeaseIfSessionIdle(sessionId)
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

  async function queueGlobalPassLiveSessions(): Promise<void> {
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

  async function runOnce(): Promise<MeetingWorkerTickResult> {
    if (stopped) {
      return { reclaimedStale: 0, processedChunks: 0, finalizedSessions: 0, reapedSessions: 0 }
    }
    if (tickRunning && inFlightTick) {
      nudgePending = true
      return inFlightTick
    }
    tickRunning = true
    const promise = (async (): Promise<MeetingWorkerTickResult> => {
      try {
        await ensureMeetingsSchema(pool)
        const reclaimedStale = await reclaimStaleLocks()
        await queueGlobalPassLiveSessions()

        let processedChunks = 0
        if (config.asrEnabled && config.asrBaseUrl && config.asrApiKey) {
          const claimed = await claimNextChunks(concurrency)
          if (claimed.length > 0) {
            await Promise.all(claimed.map((c) => processSingleChunk(c)))
            processedChunks = claimed.length
            if (autoNudge && !stopped) nudgePending = true
          }
        }

        const finalizedSessions = await finalizeReadyMeetingSessions(archiverDeps)

        let reapedSessions = 0
        if (Date.now() - lastReapAtMs >= reaperIntervalMs) {
          lastReapAtMs = Date.now()
          reapedSessions = await reapExpiredMeetingChunks(archiverDeps)
        }

        return { reclaimedStale, processedChunks, finalizedSessions, reapedSessions }
      } finally {
        tickRunning = false
        inFlightTick = null
        if (nudgePending && autoNudge && !stopped) {
          nudgePending = false
          queueMicrotask(() => {
            if (!stopped) void runOnce().catch(() => {})
          })
        }
      }
    })()
    inFlightTick = promise
    return promise
  }

  let pollTimer: ReturnType<typeof setInterval> | null = null
  if (pollIntervalMs > 0) {
    pollTimer = setInterval(() => {
      if (stopped) return
      void runOnce().catch((err) => {
        process.stderr.write(
          `[container-runtime] meeting worker tick error: ${err instanceof Error ? err.message : String(err)}\n`,
        )
      })
    }, pollIntervalMs)
    pollTimer.unref?.()
  }

  const nudge = () => {
    if (stopped || !autoNudge) return
    if (tickRunning) {
      nudgePending = true
      return
    }
    void runOnce().catch(() => {})
  }

  store.meetings.setWorkerNudge(nudge)

  return {
    nudge,
    runOnce,
    reapOnce: () => reapExpiredMeetingChunks(archiverDeps),
    stop: async () => {
      stopped = true
      nudgePending = false
      store.meetings.setWorkerNudge(null)
      if (pollTimer) {
        clearInterval(pollTimer)
        pollTimer = null
      }
      if (inFlightTick) {
        await inFlightTick.catch(() => {})
      }
    },
  }
}
