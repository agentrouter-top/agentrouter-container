// Chunk Ingest (idempotent + magic-byte validation + silence fast-skip),
// Presigned Direct Audio Imports, and Timestamped Bookmarks CRUD for Meeting Capture.
import { createHash, randomUUID } from 'node:crypto'
import {
  CreateMeetingBookmarkRequestSchema,
  ImportCompleteMeetingRequestSchema,
  ImportPresignMeetingRequestSchema,
  type AudioIngestSubstrateConfig,
  type MeetingBookmark,
  type MeetingChunkSummary,
  type MeetingSessionDetail,
  type MeetingSessionSummary,
  type MeetingSseChunkTranscribedPayload,
  type Project,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import type { ProjectAccessContext, StoreDomainContext } from '../shared/types.ts'
import {
  SILENCE_FAST_SKIP_PEAK_RMS,
  isWavChunkSilent,
  validateAudioMagicBytes,
} from './audio-magic.ts'
import {
  buildMeetingDurationCapError,
  getProjectTotalUsedBytes,
  logMeetingTelemetry,
  mapMeetingBookmark,
  mapMeetingChunkSummary,
  mapMeetingSessionSummary,
  pauseSessionForEntitlementCapTx,
  querySessionCumulativeAudioSecondsTx,
  signMeetingImportToken,
  verifyMeetingImportToken,
} from './meetings-helpers.ts'
import { ensureMeetingsSchema } from './meetings-schema.ts'

const SAFE_IDEM_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/

export interface MeetingIngestHost {
  readonly ctx: StoreDomainContext
  getConfig(): AudioIngestSubstrateConfig
  assertProjectActive(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
  ): Promise<Project>
  loadSessionDetail(projectId: string, sessionId: string): Promise<MeetingSessionDetail | null>
  emitSessionUpdated(session: MeetingSessionSummary): void
  emitChunkTranscribed(payload: MeetingSseChunkTranscribedPayload): void
  releaseWorkerDispatchLease(projectId: string, dispatchId: string): Promise<void>
  nudgeWorker(): void
}

export async function ingestMeetingChunk(
  host: MeetingIngestHost,
  projectId: string,
  sessionId: string,
  seq: number,
  expectedAccess: string | ProjectAccessContext,
  input: {
    idempotencyKey: string
    bytes: Uint8Array
    expectedSha256?: string
    durationMs?: number
    offsetMs?: number
    peakRms?: number
    sampleRate?: number
    channels?: number
    filename?: string
    mimeType?: string
    maxProjectStorageBytes?: number
    entitlementMaxMinutes?: number
  },
): Promise<{
  chunk: MeetingChunkSummary
  session: MeetingSessionSummary
  deduplicated: boolean
}> {
  const { ctx } = host
  await ensureMeetingsSchema(ctx.pool)
  if (!Number.isInteger(seq) || seq < 0 || seq > 10_000) {
    throw new HttpError(400, 'invalid_chunk_seq', 'Chunk seq must be a non-negative integer')
  }
  const idemKey = input.idempotencyKey.trim()
  if (!idemKey || !SAFE_IDEM_KEY_RE.test(idemKey)) {
    throw new HttpError(400, 'missing_idempotency_key', 'Valid X-Idempotency-Key header is required for chunk upload')
  }
  if (!input.bytes || input.bytes.byteLength === 0) throw new HttpError(400, 'empty_audio', 'Audio chunk cannot be empty')

  const project = await host.assertProjectActive(projectId, expectedAccess)
  const cfg = host.getConfig()

  const preSessionRes = await ctx.pool.query(
    `SELECT * FROM meeting_sessions WHERE id = $1 AND project_id = $2`,
    [sessionId, project.id],
  )
  const preSession = preSessionRes.rows[0]
  if (!preSession) throw new HttpError(404, 'meeting_not_found', `Meeting session not found: ${sessionId}`)
  const sourceKind = String(preSession.source_kind)
  const preStatus = String(preSession.status)
  if (preStatus === 'cancelled' || preStatus === 'completed' || preStatus === 'handed_off') {
    throw new HttpError(409, 'meeting_closed', `Meeting session ${sessionId} is ${preStatus} and no longer accepts audio chunks`)
  }

  const maxBytes = sourceKind === 'live_recording' ? cfg.liveCapture.maxChunkBytes : cfg.fileImport.maxFileBytes
  if (input.bytes.byteLength > maxBytes) {
    throw new HttpError(413, 'payload_too_large', `Audio payload exceeds maximum allowed size (${maxBytes} bytes)`, { maxBytes })
  }

  const actualSha256 = createHash('sha256').update(input.bytes).digest('hex')
  if (input.expectedSha256 && input.expectedSha256.trim().toLowerCase() !== actualSha256) {
    throw new HttpError(400, 'sha256_mismatch', 'Uploaded audio chunk SHA-256 does not match X-Chunk-Sha256 header')
  }

  // Fast idempotency / conflict check before storage write
  const existingRes = await ctx.pool.query(
    `SELECT * FROM meeting_audio_chunks
     WHERE session_id = $1 AND (seq = $2 OR idempotency_key = $3)
     LIMIT 2`,
    [sessionId, seq, idemKey],
  )
  if (existingRes.rows.length > 0) {
    const matched = existingRes.rows.find(
      (r) => Number(r.seq) === seq && String(r.idempotency_key) === idemKey,
    )
    if (matched && String(matched.sha256).toLowerCase() === actualSha256) {
      return {
        chunk: mapMeetingChunkSummary(matched),
        session: mapMeetingSessionSummary(preSession),
        deduplicated: true,
      }
    }
    throw new HttpError(
      409,
      'chunk_conflict',
      `Chunk seq=${seq} already exists with different payload or idempotency key`,
      { seq },
    )
  }

  // Strict binary magic-byte validation BEFORE storage write or MOSS upstream call!
  const magic = validateAudioMagicBytes(input.bytes)

  const resolvedDurationMs =
    magic.wavInfo?.durationMs && magic.wavInfo.durationMs > 0
      ? magic.wavInfo.durationMs
      : Math.max(0, Math.round(input.durationMs ?? 0))

  if (
    sourceKind !== 'live_recording' &&
    magic.format !== 'wav' &&
    resolvedDurationMs > cfg.fileImport.maxDurationSecWithoutFfmpeg * 1000
  ) {
    throw new HttpError(
      400,
      'audio_duration_exceeded',
      `单次导入压缩音频最长 ${Math.round(cfg.fileImport.maxDurationSecWithoutFfmpeg / 60)} 分钟，超长录音请拆分为两段导入`,
      { maxDurationSec: cfg.fileImport.maxDurationSecWithoutFfmpeg },
    )
  }

  const silenceCheck =
    magic.format === 'wav'
      ? isWavChunkSilent(input.bytes, SILENCE_FAST_SKIP_PEAK_RMS, magic.wavInfo)
      : { silent: false, peakRms: input.peakRms ?? null }
  const isSilentLiveChunk = sourceKind === 'live_recording' && silenceCheck.silent
  const effectivePeakRms = silenceCheck.peakRms ?? input.peakRms ?? null
  const effectiveSampleRate = magic.wavInfo?.sampleRate ?? input.sampleRate ?? null
  const effectiveChannels = magic.wavInfo?.channels ?? input.channels ?? null

  const maxStorage = Number(input.maxProjectStorageBytes ?? 0)
  if (Number.isFinite(maxStorage) && maxStorage > 0) {
    const usedBytes = await getProjectTotalUsedBytes(ctx.pool, project.id)
    if (usedBytes + input.bytes.byteLength > maxStorage) {
      throw new HttpError(413, 'project_storage_quota_exceeded', '项目存储空间已达到上限')
    }
  }

  const chunkId = `mck_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const stored = await ctx.storage.writeMeetingChunk({
    subject: project.subject,
    projectId: project.id,
    sessionId,
    seq,
    ext: magic.ext,
    chunkId,
    data: input.bytes,
    expectedSha256: actualSha256,
    contentType: magic.mimeType,
  })

  let txOutcome: {
    chunk: MeetingChunkSummary | null
    session: MeetingSessionSummary
    deduplicated: boolean
    shouldNudge: boolean
    releaseLeaseDispatchId: string | null
    capExceeded?: { maxMinutes: number; actualAudioSeconds: number; attemptedSec: number }
  }

  try {
    txOutcome = await withTransaction(ctx.pool, async (client) => {
      if (Number.isFinite(maxStorage) && maxStorage > 0) {
        await client.query(`SELECT id FROM projects WHERE id = $1 FOR UPDATE`, [project.id])
      }
      const sRes = await client.query(
        `SELECT * FROM meeting_sessions WHERE id = $1 AND project_id = $2 FOR UPDATE`,
        [sessionId, project.id],
      )
      const sRow = sRes.rows[0]
      if (!sRow) throw new HttpError(404, 'meeting_not_found', `Meeting session not found: ${sessionId}`)
      const lockedStatus = String(sRow.status)
      if (lockedStatus === 'cancelled' || lockedStatus === 'completed' || lockedStatus === 'handed_off') {
        throw new HttpError(409, 'meeting_closed', `Meeting session ${sessionId} is ${lockedStatus} and no longer accepts audio chunks`)
      }

      const dupRes = await client.query(
        `SELECT * FROM meeting_audio_chunks WHERE session_id = $1 AND (seq = $2 OR idempotency_key = $3) LIMIT 2`,
        [sessionId, seq, idemKey],
      )
      if (dupRes.rows.length > 0) {
        const matched = dupRes.rows.find((r) => Number(r.seq) === seq && String(r.idempotency_key) === idemKey)
        if (matched && String(matched.sha256).toLowerCase() === actualSha256) {
          return { chunk: mapMeetingChunkSummary(matched), session: mapMeetingSessionSummary(sRow), deduplicated: true, shouldNudge: false, releaseLeaseDispatchId: null }
        }
        throw new HttpError(409, 'chunk_conflict', `Chunk seq=${seq} already exists with different payload or idempotency key`)
      }

      if (Number.isFinite(maxStorage) && maxStorage > 0) {
        const usedInsideTx = await getProjectTotalUsedBytes(client, project.id)
        if (usedInsideTx + stored.bytes > maxStorage) {
          throw new HttpError(413, 'project_storage_quota_exceeded', '项目存储空间已达到上限')
        }
      }

      const prevDurSec = await querySessionCumulativeAudioSecondsTx(client, sessionId, sRow.actual_audio_seconds)
      const chunkDurSec = resolvedDurationMs / 1000
      const capMin = input.entitlementMaxMinutes && input.entitlementMaxMinutes > 0 ? Math.floor(input.entitlementMaxMinutes) : 0
      if (capMin > 0 && (prevDurSec >= capMin * 60 || (chunkDurSec > 0 && prevDurSec + chunkDurSec > capMin * 60))) {
        const paused = await pauseSessionForEntitlementCapTx(client, sessionId, prevDurSec)
        return {
          chunk: null,
          session: paused.row ? mapMeetingSessionSummary(paused.row) : mapMeetingSessionSummary(sRow),
          deduplicated: false,
          shouldNudge: false,
          releaseLeaseDispatchId: paused.releaseLeaseDispatchId,
          capExceeded: { maxMinutes: capMin, actualAudioSeconds: prevDurSec, attemptedSec: prevDurSec + chunkDurSec },
        }
      }
      if (prevDurSec + chunkDurSec > cfg.liveCapture.maxSessionDurationSec + 60) {
        throw new HttpError(
          400,
          'session_duration_limit_exceeded',
          `单场会议录音最长 ${Math.round(cfg.liveCapture.maxSessionDurationSec / 60)} 分钟`,
          { maxSessionDurationSec: cfg.liveCapture.maxSessionDurationSec },
        )
      }

      const effectiveOffsetMs =
        input.offsetMs !== undefined && Number.isFinite(input.offsetMs) && input.offsetMs >= 0
          ? Math.floor(input.offsetMs)
          : Math.round(prevDurSec * 1000)

      const budgetExhausted =
        Number(sRow.charged_credits ?? 0) >= Number(sRow.budget_ceiling_credits ?? 1500)
      const asrPaused = Boolean(sRow.asr_paused_reason) || budgetExhausted
      const isQuietGlobalLive =
        String(sRow.source_kind) === 'live_recording' &&
        String(sRow.diarization_mode) === 'global_pass'

      const chunkStatus: 'uploaded' | 'queued' | 'transcribed' = isSilentLiveChunk
        ? 'transcribed'
        : isQuietGlobalLive || asrPaused
          ? 'uploaded'
          : 'queued'

      const insChunk = await client.query(
        `INSERT INTO meeting_audio_chunks (
           id, session_id, project_id, seq, idempotency_key, storage_rel_path,
           mime_type, bytes, sha256, duration_ms, offset_ms, sample_rate, channels,
           peak_rms, is_silent, status, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, $9, $10, $11, $12, $13,
           $14, $15, $16, NOW(), NOW()
         ) RETURNING *`,
        [
          chunkId,
          sessionId,
          project.id,
          seq,
          idemKey,
          stored.storageRelPath,
          magic.mimeType,
          stored.bytes,
          stored.sha256,
          resolvedDurationMs,
          effectiveOffsetMs,
          effectiveSampleRate,
          effectiveChannels,
          effectivePeakRms,
          isSilentLiveChunk,
          chunkStatus,
        ],
      )

      const newlyPausedForBudget = !sRow.asr_paused_reason && budgetExhausted
      const nextPausedReason = newlyPausedForBudget
        ? 'budget_ceiling'
        : (sRow.asr_paused_reason ?? null)
      const releaseLeaseDispatchId =
        newlyPausedForBudget && sRow.lane_lease_dispatch_id
          ? String(sRow.lane_lease_dispatch_id)
          : null

      const updSession = await client.query(
        `UPDATE meeting_sessions
         SET chunk_count = chunk_count + 1,
             transcribed_chunk_count = transcribed_chunk_count + $2,
             actual_audio_seconds = actual_audio_seconds + $3,
             asr_paused_reason = $4,
             lane_lease_dispatch_id = CASE WHEN $6 THEN NULL ELSE lane_lease_dispatch_id END,
             source_mime_type = COALESCE(source_mime_type, $5),
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          sessionId,
          isSilentLiveChunk ? 1 : 0,
          resolvedDurationMs / 1000,
          nextPausedReason,
          magic.mimeType,
          newlyPausedForBudget,
        ],
      )

      return {
        chunk: mapMeetingChunkSummary(insChunk.rows[0]!),
        session: mapMeetingSessionSummary(updSession.rows[0]!),
        deduplicated: false,
        shouldNudge: chunkStatus === 'queued',
        releaseLeaseDispatchId,
      }
    })
  } catch (err) {
    await ctx.storage.deleteStoredFile(stored.storageRelPath).catch(() => {})
    throw err
  }

  if (txOutcome.releaseLeaseDispatchId) {
    await host
      .releaseWorkerDispatchLease(project.id, txOutcome.releaseLeaseDispatchId)
      .catch(() => {})
  }

  if (txOutcome.capExceeded) {
    await ctx.storage.deleteStoredFile(stored.storageRelPath).catch(() => {})
    host.emitSessionUpdated(txOutcome.session)
    throw buildMeetingDurationCapError(
      txOutcome.capExceeded.maxMinutes,
      txOutcome.capExceeded.actualAudioSeconds,
      txOutcome.capExceeded.attemptedSec,
    )
  }

  if (txOutcome.deduplicated) {
    // Delete our speculative duplicate blob while keeping the committed chunk intact
    await ctx.storage.deleteStoredFile(stored.storageRelPath).catch(() => {})
  } else {
    host.emitSessionUpdated(txOutcome.session)
    if (txOutcome.chunk!.isSilent) {
      host.emitChunkTranscribed({
        projectId: project.id,
        sessionId,
        seq,
        offsetMs: txOutcome.chunk!.offsetMs,
        durationMs: txOutcome.chunk!.durationMs,
        isSilent: true,
        segments: [],
        transcribedChunkCount: txOutcome.session.transcribedChunkCount,
        chunkCount: txOutcome.session.chunkCount,
      })
    }
    logMeetingTelemetry('meeting_chunk_ingested', {
      projectId: project.id,
      sessionId,
      seq,
      format: magic.format,
      bytes: stored.bytes,
      durationMs: resolvedDurationMs,
      isSilent: isSilentLiveChunk,
      status: txOutcome.chunk!.status,
    })
    if (txOutcome.shouldNudge) host.nudgeWorker()
  }

  return {
    chunk: txOutcome.chunk!,
    session: txOutcome.session,
    deduplicated: txOutcome.deduplicated,
  }
}

export async function createMeetingImportPresign(
  host: MeetingIngestHost,
  projectId: string,
  sessionId: string,
  expectedAccess: string | ProjectAccessContext,
  rawBody: unknown,
  options: { sessionSecret: string; expiresInSeconds?: number; maxProjectStorageBytes?: number },
): Promise<{
  uploadToken: string
  uploadUrl: string
  method: 'PUT'
  headers: Record<string, string>
  expiresAt: string
  expiresInSeconds: number
}> {
  const { ctx } = host
  await ensureMeetingsSchema(ctx.pool)
  if (!ctx.storage.supportsPresignedDirectUpload) {
    throw new HttpError(
      501,
      'direct_upload_not_configured',
      'Presigned direct upload is not enabled on local storage; upload via PUT /chunks/0',
    )
  }
  const body = ImportPresignMeetingRequestSchema.parse(rawBody ?? {})
  const project = await host.assertProjectActive(projectId, expectedAccess)
  const cfg = host.getConfig()

  if (body.bytes > cfg.fileImport.maxFileBytes) {
    throw new HttpError(
      413,
      'payload_too_large',
      `Import file exceeds maximum size (${cfg.fileImport.maxFileBytes} bytes)`,
    )
  }
  const maxStorage = Number(options.maxProjectStorageBytes ?? 0)
  if (Number.isFinite(maxStorage) && maxStorage > 0) {
    const usedBytes = await getProjectTotalUsedBytes(ctx.pool, project.id)
    if (usedBytes + body.bytes > maxStorage) {
      throw new HttpError(413, 'project_storage_quota_exceeded', '项目存储空间已达到上限')
    }
  }

  const sRes = await ctx.pool.query(
    `SELECT status FROM meeting_sessions WHERE id = $1 AND project_id = $2`,
    [sessionId, project.id],
  )
  if (!sRes.rows[0]) {
    throw new HttpError(404, 'meeting_not_found', `Meeting session not found: ${sessionId}`)
  }
  if (String(sRes.rows[0].status) !== 'uploading') {
    throw new HttpError(
      409,
      'invalid_meeting_state',
      'Presigned import requires session in "uploading" state',
    )
  }

  const dotIdx = body.filename.lastIndexOf('.')
  const ext = dotIdx >= 0 ? body.filename.slice(dotIdx).toLowerCase() : '.m4a'
  if (!cfg.fileImport.acceptedExtensions.includes(ext)) {
    throw new HttpError(400, 'invalid_audio_type', `Unsupported audio extension: ${ext}`)
  }

  const mimeType = body.mimeType || 'application/octet-stream'
  const presignUploadId = `imp_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const presigned = await ctx.storage.createPresignedMeetingChunkPutUrl({
    subject: project.subject,
    projectId: project.id,
    sessionId,
    seq: 0,
    ext,
    chunkId: presignUploadId,
    contentType: mimeType,
    contentLength: body.bytes,
    expiresInSeconds: options.expiresInSeconds,
  })

  const exp = Math.floor(Date.now() / 1000) + presigned.expiresInSeconds
  const uploadToken = signMeetingImportToken(
    {
      v: 1,
      projectId: project.id,
      subject: project.subject,
      sessionId,
      key: presigned.key,
      filename: body.filename,
      mimeType,
      ext,
      expectedBytes: body.bytes,
      ...(body.sha256 ? { expectedSha256: body.sha256 } : {}),
      ...(body.durationMs !== undefined ? { durationMs: body.durationMs } : {}),
      exp,
    },
    options.sessionSecret,
  )

  return {
    uploadToken,
    uploadUrl: presigned.url,
    method: 'PUT',
    headers: presigned.headers,
    expiresAt: presigned.expiresAt,
    expiresInSeconds: presigned.expiresInSeconds,
  }
}

export async function completeMeetingImportPresign(
  host: MeetingIngestHost,
  projectId: string,
  sessionId: string,
  expectedAccess: string | ProjectAccessContext,
  rawBody: unknown,
  options: { sessionSecret: string; maxProjectStorageBytes?: number; entitlementMaxMinutes?: number },
): Promise<{ chunk: MeetingChunkSummary; session: MeetingSessionDetail }> {
  const { ctx } = host
  await ensureMeetingsSchema(ctx.pool)
  const body = ImportCompleteMeetingRequestSchema.parse(rawBody ?? {})
  const project = await host.assertProjectActive(projectId, expectedAccess)
  const claims = verifyMeetingImportToken(body.uploadToken, options.sessionSecret)
  if (
    claims.projectId !== project.id ||
    claims.sessionId !== sessionId ||
    claims.subject !== project.subject
  ) {
    throw new HttpError(403, 'invalid_upload_token', 'Upload token does not match this meeting session')
  }

  // Fast state pre-check before reading object bytes (also strictly re-verified inside FOR UPDATE)
  const preStatusRes = await ctx.pool.query(
    `SELECT status FROM meeting_sessions WHERE id = $1 AND project_id = $2`,
    [sessionId, project.id],
  )
  if (!preStatusRes.rows[0]) {
    throw new HttpError(404, 'meeting_not_found', `Meeting session not found: ${sessionId}`)
  }
  if (String(preStatusRes.rows[0].status) !== 'uploading') {
    throw new HttpError(
      409,
      'invalid_meeting_state',
      `Meeting session ${sessionId} is ${String(preStatusRes.rows[0].status)} and cannot complete presigned import`,
    )
  }

  const head = await ctx.storage.headStoredFile(claims.key)
  if (!head || head.bytes <= 0) {
    throw new HttpError(404, 'uploaded_object_missing', 'Uploaded audio object not found in storage')
  }
  const cfg = host.getConfig()
  if (head.bytes > cfg.fileImport.maxFileBytes) {
    await ctx.storage.deleteStoredFile(claims.key).catch(() => {})
    throw new HttpError(413, 'payload_too_large', 'Uploaded object exceeds maximum allowed size')
  }
  const maxStorage = Number(options.maxProjectStorageBytes ?? 0)
  if (Number.isFinite(maxStorage) && maxStorage > 0) {
    const usedBytes = await getProjectTotalUsedBytes(ctx.pool, project.id)
    if (usedBytes + head.bytes > maxStorage) {
      await ctx.storage.deleteStoredFile(claims.key).catch(() => {})
      throw new HttpError(413, 'project_storage_quota_exceeded', '项目存储空间已达到上限')
    }
  }

  const fileBytes = await ctx.storage.readStoredFile(claims.key)
  let magic
  try {
    magic = validateAudioMagicBytes(fileBytes)
  } catch (err) {
    await ctx.storage.deleteStoredFile(claims.key).catch(() => {})
    throw err
  }

  const sha256 = createHash('sha256').update(fileBytes).digest('hex')
  if (claims.expectedSha256 && claims.expectedSha256.trim().toLowerCase() !== sha256) {
    await ctx.storage.deleteStoredFile(claims.key).catch(() => {})
    throw new HttpError(
      400,
      'sha256_mismatch',
      'Uploaded file SHA-256 does not match signed presign digest',
    )
  }
  if (body.sha256 && body.sha256.trim().toLowerCase() !== sha256) {
    await ctx.storage.deleteStoredFile(claims.key).catch(() => {})
    throw new HttpError(400, 'sha256_mismatch', 'Uploaded file SHA-256 verification failed')
  }

  const durationMs =
    magic.wavInfo?.durationMs && magic.wavInfo.durationMs > 0
      ? magic.wavInfo.durationMs
      : Math.max(0, body.durationMs ?? claims.durationMs ?? 0)
  if (
    magic.format !== 'wav' &&
    durationMs > cfg.fileImport.maxDurationSecWithoutFfmpeg * 1000
  ) {
    await ctx.storage.deleteStoredFile(claims.key).catch(() => {})
    throw new HttpError(
      400,
      'audio_duration_exceeded',
      `单次导入压缩音频最长 ${Math.round(cfg.fileImport.maxDurationSecWithoutFfmpeg / 60)} 分钟，超长录音请拆分为两段导入`,
      { maxDurationSec: cfg.fileImport.maxDurationSecWithoutFfmpeg },
    )
  }
  if (durationMs / 1000 > cfg.liveCapture.maxSessionDurationSec + 60) {
    await ctx.storage.deleteStoredFile(claims.key).catch(() => {})
    throw new HttpError(
      400,
      'session_duration_limit_exceeded',
      `单场会议录音最长 ${Math.round(cfg.liveCapture.maxSessionDurationSec / 60)} 分钟`,
      { maxSessionDurationSec: cfg.liveCapture.maxSessionDurationSec },
    )
  }

  const idemKey = body.idempotencyKey?.trim() || `import:${sessionId}:0:${sha256.slice(0, 16)}`
  const chunkId = `mck_${randomUUID().replace(/-/g, '').slice(0, 12)}`

  let importTxRes: {
    chunk: MeetingChunkSummary | null
    pausedSession?: MeetingSessionSummary
    releaseLeaseDispatchId?: string | null
    capExceeded?: { maxMinutes: number; actualAudioSeconds: number; attemptedSec: number }
  }
  try {
    importTxRes = await withTransaction(ctx.pool, async (client) => {
      if (Number.isFinite(maxStorage) && maxStorage > 0) {
        await client.query(`SELECT id FROM projects WHERE id = $1 FOR UPDATE`, [project.id])
      }
      const sRes = await client.query(
        `SELECT * FROM meeting_sessions WHERE id = $1 AND project_id = $2 FOR UPDATE`,
        [sessionId, project.id],
      )
      const sRow = sRes.rows[0]
      if (!sRow) throw new HttpError(404, 'meeting_not_found', `Meeting session not found: ${sessionId}`)
      if (String(sRow.status) !== 'uploading') {
        throw new HttpError(409, 'invalid_meeting_state', `Meeting session ${sessionId} is ${String(sRow.status)} and cannot complete presigned import`)
      }
      if (Number.isFinite(maxStorage) && maxStorage > 0) {
        const usedInsideTx = await getProjectTotalUsedBytes(client, project.id)
        if (usedInsideTx + fileBytes.byteLength > maxStorage) {
          throw new HttpError(413, 'project_storage_quota_exceeded', '项目存储空间已达到上限')
        }
      }
      const prevDurSec = await querySessionCumulativeAudioSecondsTx(client, sessionId, sRow.actual_audio_seconds)
      const capMin = options.entitlementMaxMinutes && options.entitlementMaxMinutes > 0 ? Math.floor(options.entitlementMaxMinutes) : 0
      const durSec = durationMs / 1000
      if (capMin > 0 && (prevDurSec >= capMin * 60 || (durSec > 0 && prevDurSec + durSec > capMin * 60))) {
        const paused = await pauseSessionForEntitlementCapTx(client, sessionId, prevDurSec)
        return {
          chunk: null,
          pausedSession: paused.row ? mapMeetingSessionSummary(paused.row) : mapMeetingSessionSummary(sRow),
          releaseLeaseDispatchId: paused.releaseLeaseDispatchId,
          capExceeded: { maxMinutes: capMin, actualAudioSeconds: prevDurSec, attemptedSec: prevDurSec + durSec },
        }
      }
      const asrPaused =
        Boolean(sRow.asr_paused_reason) ||
        Number(sRow.charged_credits ?? 0) >= Number(sRow.budget_ceiling_credits ?? 1500)

      const ins = await client.query(
        `INSERT INTO meeting_audio_chunks (
           id, session_id, project_id, seq, idempotency_key, storage_rel_path,
           mime_type, bytes, sha256, duration_ms, offset_ms, sample_rate, channels,
           status, created_at, updated_at
         ) VALUES ($1, $2, $3, 0, $4, $5, $6, $7, $8, $9, 0, $10, $11, $12, NOW(), NOW())
         ON CONFLICT (session_id, seq) DO UPDATE SET updated_at = NOW()
         RETURNING *`,
        [
          chunkId, sessionId, project.id, idemKey, claims.key, magic.mimeType, fileBytes.byteLength,
          sha256, durationMs, magic.wavInfo?.sampleRate ?? null, magic.wavInfo?.channels ?? null,
          asrPaused ? 'uploaded' : 'queued',
        ],
      )

      await client.query(
        `UPDATE meeting_sessions
         SET status = 'finalizing', source_filename = COALESCE(source_filename, $2),
             source_mime_type = $3, chunk_count = GREATEST(chunk_count, 1),
             actual_audio_seconds = GREATEST(actual_audio_seconds, $4),
             auto_handoff_on_finalize = COALESCE($5, auto_handoff_on_finalize),
             ended_at = COALESCE(ended_at, NOW()), updated_at = NOW()
         WHERE id = $1`,
        [sessionId, claims.filename, magic.mimeType, durSec, body.autoHandoff ?? null],
      )
      return { chunk: mapMeetingChunkSummary(ins.rows[0]!) }
    })
  } catch (err) {
    const refRes = await ctx.pool
      .query(`SELECT 1 FROM meeting_audio_chunks WHERE storage_rel_path = $1 LIMIT 1`, [claims.key])
      .catch(() => ({ rows: [] as Array<Record<string, unknown>> }))
    if (refRes.rows.length === 0) {
      await ctx.storage.deleteStoredFile(claims.key).catch(() => {})
    }
    throw err
  }

  if (importTxRes.releaseLeaseDispatchId) {
    await host.releaseWorkerDispatchLease(project.id, importTxRes.releaseLeaseDispatchId).catch(() => {})
  }
  if (importTxRes.capExceeded) {
    await ctx.storage.deleteStoredFile(claims.key).catch(() => {})
    if (importTxRes.pausedSession) host.emitSessionUpdated(importTxRes.pausedSession)
    throw buildMeetingDurationCapError(
      importTxRes.capExceeded.maxMinutes,
      importTxRes.capExceeded.actualAudioSeconds,
      importTxRes.capExceeded.attemptedSec,
    )
  }

  const chunk = importTxRes.chunk!
  const detail = (await host.loadSessionDetail(project.id, sessionId))!
  host.emitSessionUpdated(detail)
  host.nudgeWorker()
  return { chunk, session: detail }
}

export async function createMeetingBookmark(
  host: MeetingIngestHost,
  projectId: string,
  sessionId: string,
  expectedAccess: string | ProjectAccessContext,
  rawBody: unknown,
): Promise<{ bookmark: MeetingBookmark; deduplicated: boolean }> {
  const { ctx } = host
  await ensureMeetingsSchema(ctx.pool)
  const body = CreateMeetingBookmarkRequestSchema.parse(rawBody ?? {})
  const project = await host.assertProjectActive(projectId, expectedAccess)

  const sRes = await ctx.pool.query(
    `SELECT id FROM meeting_sessions WHERE id = $1 AND project_id = $2`,
    [sessionId, project.id],
  )
  if (!sRes.rows[0]) {
    throw new HttpError(404, 'meeting_not_found', `Meeting session not found: ${sessionId}`)
  }

  const idemKey = body.idempotencyKey?.trim() || `mbk:${randomUUID()}`
  const existingRes = await ctx.pool.query(
    `SELECT * FROM meeting_bookmarks WHERE session_id = $1 AND idempotency_key = $2 LIMIT 1`,
    [sessionId, idemKey],
  )
  if (existingRes.rows[0]) {
    return { bookmark: mapMeetingBookmark(existingRes.rows[0]), deduplicated: true }
  }

  const id = `mbk_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const { rows } = await ctx.pool.query(
    `INSERT INTO meeting_bookmarks (
       id, session_id, project_id, idempotency_key, offset_ms, tag, note, created_by, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'customer', NOW())
     ON CONFLICT (session_id, idempotency_key) DO NOTHING
     RETURNING *`,
    [id, sessionId, project.id, idemKey, body.offsetMs, body.tag, body.note],
  )
  if (!rows[0]) {
    const retryRes = await ctx.pool.query(
      `SELECT * FROM meeting_bookmarks WHERE session_id = $1 AND idempotency_key = $2 LIMIT 1`,
      [sessionId, idemKey],
    )
    return { bookmark: mapMeetingBookmark(retryRes.rows[0]!), deduplicated: true }
  }
  return { bookmark: mapMeetingBookmark(rows[0]!), deduplicated: false }
}

export async function deleteMeetingBookmark(
  host: MeetingIngestHost,
  projectId: string,
  sessionId: string,
  bookmarkId: string,
  expectedAccess: string | ProjectAccessContext,
): Promise<{ deleted: true; bookmarkId: string }> {
  const { ctx } = host
  await ensureMeetingsSchema(ctx.pool)
  const project = await host.assertProjectActive(projectId, expectedAccess)
  const delRes = await ctx.pool.query(
    `DELETE FROM meeting_bookmarks
     WHERE id = $1 AND session_id = $2 AND project_id = $3
     RETURNING id`,
    [bookmarkId, sessionId, project.id],
  )
  if (!delRes.rows[0]) {
    throw new HttpError(404, 'bookmark_not_found', `Bookmark not found: ${bookmarkId}`)
  }
  return { deleted: true, bookmarkId }
}
