// Shared mappers, HMAC presign-token verification, billing-lane defense-in-depth,
// cost estimator, and non-PII telemetry helpers for the Meeting Capture domain.
import { createHmac, timingSafeEqual } from 'node:crypto'
import {
  DEFAULT_AUDIO_INGEST_SUBSTRATE_CONFIG,
  creditsToYuan,
  type AudioIngestSubstrateConfig,
  type LaneQuotaPolicy,
  type MeetingAsrPauseReason,
  type MeetingBookmark,
  type MeetingBookmarkTag,
  type MeetingChunkStatus,
  type MeetingChunkSummary,
  type MeetingDiarizationMode,
  type MeetingSegment,
  type MeetingSessionStatus,
  type MeetingSessionSummary,
  type MeetingSourceKind,
  type MeetingSpeakerMap,
  type UsageQuotaPolicy,
} from '@agentrouter-top/container-protocol'
import { HttpError } from '../../errors.ts'
import { sanitizeObjectKey } from '../../storage/s3-sigv4.ts'
import { toIso, toIsoOrNull } from '../shared/mappers.ts'

const MEETING_PRESIGN_DOMAIN_PREFIX = 'ar-meeting-import-v1:'

export interface MeetingImportTokenPayload {
  v: 1
  projectId: string
  subject: string
  sessionId: string
  key: string
  filename: string
  mimeType: string
  ext: string
  expectedBytes: number
  expectedSha256?: string
  durationMs?: number
  exp: number
}

function computeImportTokenMac(encoded: string, secret: string): Buffer {
  return createHmac('sha256', secret)
    .update(MEETING_PRESIGN_DOMAIN_PREFIX, 'utf8')
    .update(encoded, 'utf8')
    .digest()
}

export function signMeetingImportToken(
  payload: MeetingImportTokenPayload,
  secret: string,
): string {
  if (!secret || !secret.trim()) {
    throw new Error('Cannot sign meeting import upload token without session secret')
  }
  const normalized: MeetingImportTokenPayload = {
    ...payload,
    v: 1,
    key: sanitizeObjectKey(payload.key),
  }
  const encoded = Buffer.from(JSON.stringify(normalized), 'utf8').toString('base64url')
  const mac = computeImportTokenMac(encoded, secret).toString('base64url')
  return `${encoded}.${mac}`
}

export function verifyMeetingImportToken(
  token: string,
  secret: string,
  nowMs = Date.now(),
): MeetingImportTokenPayload {
  const parts = String(token || '').split('.')
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new HttpError(400, 'invalid_upload_token', 'Malformed meeting import uploadToken')
  }
  const [encoded, macB64] = parts
  let providedMac: Buffer
  try {
    providedMac = Buffer.from(macB64, 'base64url')
  } catch {
    throw new HttpError(400, 'invalid_upload_token', 'Malformed uploadToken signature')
  }
  const expectedMac = computeImportTokenMac(encoded, secret)
  if (
    providedMac.byteLength !== expectedMac.byteLength ||
    !timingSafeEqual(providedMac, expectedMac)
  ) {
    throw new HttpError(400, 'invalid_upload_token', 'Invalid meeting import uploadToken signature')
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
  } catch {
    throw new HttpError(400, 'invalid_upload_token', 'Malformed uploadToken payload')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'invalid_upload_token', 'Invalid uploadToken payload')
  }
  const obj = parsed as Record<string, unknown>
  if (
    obj.v !== 1 ||
    typeof obj.projectId !== 'string' ||
    typeof obj.subject !== 'string' ||
    typeof obj.sessionId !== 'string' ||
    typeof obj.key !== 'string' ||
    typeof obj.filename !== 'string' ||
    typeof obj.mimeType !== 'string' ||
    typeof obj.ext !== 'string' ||
    typeof obj.expectedBytes !== 'number' ||
    !Number.isInteger(obj.expectedBytes) ||
    obj.expectedBytes <= 0 ||
    typeof obj.exp !== 'number' ||
    !Number.isFinite(obj.exp)
  ) {
    throw new HttpError(400, 'invalid_upload_token', 'Incomplete meeting import uploadToken claims')
  }

  if (obj.exp <= Math.floor(nowMs / 1000)) {
    throw new HttpError(
      410,
      'upload_token_expired',
      'Presigned import upload token has expired; please request a new upload URL',
    )
  }

  return {
    v: 1,
    projectId: obj.projectId,
    subject: obj.subject,
    sessionId: obj.sessionId,
    key: sanitizeObjectKey(obj.key),
    filename: obj.filename,
    mimeType: obj.mimeType,
    ext: obj.ext,
    expectedBytes: obj.expectedBytes,
    ...(typeof obj.expectedSha256 === 'string' && /^[a-f0-9]{64}$/i.test(obj.expectedSha256)
      ? { expectedSha256: obj.expectedSha256.toLowerCase() }
      : {}),
    ...(typeof obj.durationMs === 'number' && Number.isFinite(obj.durationMs) && obj.durationMs >= 0
      ? { durationMs: Math.floor(obj.durationMs) }
      : {}),
    exp: obj.exp,
  }
}

/**
 * Defense-in-depth billing lane resolution (SPEC §4.4):
 * Guarantees `meeting_asr` NEVER falls into `'unrestricted'` and bypasses Frontdesk Reserve
 * even when an existing deployment overrides `LANE_QUOTA_GATED_LANES=worker` via env.
 */
export function resolveEffectiveMeetingBillingLane(
  configuredLane: string | undefined,
  policy: LaneQuotaPolicy,
): string {
  const candidate = (configuredLane?.trim() || 'meeting_asr').slice(0, 64)
  if (policy.gatedLanes.includes(candidate) || policy.protectedLanes.includes(candidate)) {
    return candidate
  }
  return policy.gatedLanes[0] ?? 'worker'
}

export function computeMeetingEstimatedCredits(params: {
  durationSec: number
  audioIngest: AudioIngestSubstrateConfig
  usageQuotaPolicy: UsageQuotaPolicy | null
}): {
  rateTokensPerMin: number
  estimatedCreditsPerMin: number
  estimatedYuanPerMin: number
  estimatedTotalCredits: number
  estimatedTotalYuan: number
} {
  const rateTokensPerMin = params.audioIngest.billing.estimatedTokensPerMinute
  const unitTokens = params.usageQuotaPolicy?.overageUnitTokens ?? 10_000
  const creditsPerUnit =
    params.usageQuotaPolicy && params.usageQuotaPolicy.overageCreditsPerUnit > 0
      ? params.usageQuotaPolicy.overageCreditsPerUnit
      : 100 // default ¥1.00 / 10k tokens (~¥0.12/min at 1,200 tok/min)

  const estimatedCreditsPerMin = Math.max(
    1,
    Math.round((rateTokensPerMin / Math.max(1, unitTokens)) * creditsPerUnit),
  )
  const mins = Math.max(0, params.durationSec) / 60
  const estimatedTotalCredits =
    mins > 0 ? Math.max(1, Math.ceil(mins * estimatedCreditsPerMin)) : 0

  return {
    rateTokensPerMin,
    estimatedCreditsPerMin,
    estimatedYuanPerMin: Math.round(creditsToYuan(estimatedCreditsPerMin) * 100) / 100,
    estimatedTotalCredits,
    estimatedTotalYuan: Math.round(creditsToYuan(estimatedTotalCredits) * 100) / 100,
  }
}

export function parseSpeakerMap(raw: unknown): MeetingSpeakerMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: MeetingSpeakerMap = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const k = key.trim()
    if (!k) continue
    if (typeof value === 'string' && value.trim()) {
      out[k] = { displayName: value.trim().slice(0, 80) }
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      const rec = value as Record<string, unknown>
      const name = typeof rec.displayName === 'string' ? rec.displayName.trim().slice(0, 80) : ''
      if (!name) continue
      const colorTone =
        typeof rec.colorTone === 'string' && rec.colorTone.trim()
          ? rec.colorTone.trim().slice(0, 32)
          : undefined
      out[k] = { displayName: name, ...(colorTone ? { colorTone } : {}) }
    }
  }
  return out
}

export function mergeSpeakerMapPatch(
  existing: MeetingSpeakerMap,
  patch: Record<string, string | { displayName: string; colorTone?: string }>,
): MeetingSpeakerMap {
  const next: MeetingSpeakerMap = { ...existing }
  for (const [rawKey, val] of Object.entries(patch)) {
    const key = rawKey.trim()
    if (!key) continue
    if (typeof val === 'string') {
      const name = val.trim().slice(0, 80)
      if (!name) continue
      next[key] = {
        ...(next[key] ?? {}),
        displayName: name,
      }
    } else if (val && typeof val === 'object') {
      const name = val.displayName.trim().slice(0, 80)
      if (!name) continue
      next[key] = {
        ...(next[key] ?? {}),
        displayName: name,
        ...(val.colorTone ? { colorTone: val.colorTone.trim().slice(0, 32) } : {}),
      }
    }
  }
  return next
}

export function parseChunkSegments(raw: unknown): MeetingSegment[] {
  if (!Array.isArray(raw)) return []
  const out: MeetingSegment[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : ''
    const speaker = typeof rec.speaker === 'string' && rec.speaker.trim() ? rec.speaker.trim() : 'S01'
    const speakerLabel =
      typeof rec.speakerLabel === 'string' && rec.speakerLabel.trim()
        ? rec.speakerLabel.trim()
        : speaker
    const text = typeof rec.text === 'string' ? rec.text : ''
    if (!id || !text) continue
    const startSec =
      typeof rec.startSec === 'number' && Number.isFinite(rec.startSec)
        ? Math.max(0, rec.startSec)
        : 0
    const endSec =
      typeof rec.endSec === 'number' && Number.isFinite(rec.endSec)
        ? Math.max(startSec, rec.endSec)
        : startSec
    const chunkSeq =
      typeof rec.chunkSeq === 'number' && Number.isInteger(rec.chunkSeq) && rec.chunkSeq >= 0
        ? rec.chunkSeq
        : 0
    out.push({ id, chunkSeq, startSec, endSec, speaker, speakerLabel, text })
  }
  return out
}

export function mapMeetingSessionSummary(
  row: Record<string, unknown>,
  transcriptPath?: string | null,
): MeetingSessionSummary {
  const resolvedPath =
    transcriptPath !== undefined
      ? transcriptPath
      : typeof row.transcript_path === 'string'
        ? row.transcript_path
        : null
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    sourceKind: String(row.source_kind) as MeetingSourceKind,
    title: String(row.title),
    status: String(row.status) as MeetingSessionStatus,
    diarizationMode: String(row.diarization_mode || 'rolling_overlap') as MeetingDiarizationMode,
    asrPausedReason: row.asr_paused_reason
      ? (String(row.asr_paused_reason) as MeetingAsrPauseReason)
      : null,
    sourceFilename: row.source_filename ? String(row.source_filename) : null,
    sourceMimeType: row.source_mime_type ? String(row.source_mime_type) : null,
    targetDeliverableFileId: row.target_deliverable_file_id
      ? String(row.target_deliverable_file_id)
      : null,
    expectedDurationSec: Number(row.expected_duration_sec ?? 0),
    actualAudioSeconds: Number(row.actual_audio_seconds ?? 0),
    chunkCount: Number(row.chunk_count ?? 0),
    transcribedChunkCount: Number(row.transcribed_chunk_count ?? 0),
    failedChunkCount: Number(row.failed_chunk_count ?? 0),
    speakerMap: parseSpeakerMap(row.speaker_map_json),
    budgetCeilingCredits: Number(
      row.budget_ceiling_credits ??
        DEFAULT_AUDIO_INGEST_SUBSTRATE_CONFIG.billing.defaultSessionBudgetCredits,
    ),
    estimatedCredits: Number(row.estimated_credits ?? 0),
    chargedCredits: Number(row.charged_credits ?? 0),
    billableTokensTotal: Number(row.billable_tokens_total ?? 0),
    transcriptFileId: row.transcript_file_id ? String(row.transcript_file_id) : null,
    transcriptPath: resolvedPath,
    audioFileId: row.audio_file_id ? String(row.audio_file_id) : null,
    audioArtifactId: row.audio_artifact_id ? String(row.audio_artifact_id) : null,
    handoffEventSeq:
      row.handoff_event_seq !== null && row.handoff_event_seq !== undefined
        ? Number(row.handoff_event_seq)
        : null,
    autoHandoffOnFinalize: Boolean(row.auto_handoff_on_finalize),
    errorCode: row.error_code ? String(row.error_code) : null,
    errorMessage: row.error_message ? String(row.error_message) : null,
    startedAt: toIso(row.started_at),
    endedAt: toIsoOrNull(row.ended_at),
    finalizedAt: toIsoOrNull(row.finalized_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

export function mapMeetingChunkSummary(row: Record<string, unknown>): MeetingChunkSummary {
  return {
    id: String(row.id),
    seq: Number(row.seq ?? 0),
    status: String(row.status) as MeetingChunkStatus,
    bytes: Number(row.bytes ?? 0),
    durationMs: Number(row.duration_ms ?? 0),
    offsetMs: Number(row.offset_ms ?? 0),
    isSilent: Boolean(row.is_silent),
    errorCode: row.error_code ? String(row.error_code) : null,
  }
}

export function mapMeetingBookmark(row: Record<string, unknown>): MeetingBookmark {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    offsetMs: Number(row.offset_ms ?? 0),
    tag: String(row.tag || 'highlight') as MeetingBookmarkTag,
    note: String(row.note ?? ''),
    createdBy: String(row.created_by || 'customer'),
    createdAt: toIso(row.created_at),
  }
}

/**
 * Computes total active project storage usage including active `sandbox_files` AND
 * unpurged non-cancelled `meeting_audio_chunks` so raw audio chunks cannot bypass
 * `maxProjectStorageBytes`.
 */
export async function getProjectTotalUsedBytes(
  queryable: {
    query: (
      sql: string,
      params?: unknown[],
    ) => Promise<{ rows: Array<Record<string, unknown>> }>
  },
  projectId: string,
): Promise<number> {
  const res = await queryable.query(
    `SELECT
       COALESCE(
         (SELECT SUM(bytes) FROM sandbox_files
          WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL),
         0
       )::bigint
       +
       COALESCE(
         (SELECT SUM(c.bytes)
          FROM meeting_audio_chunks c
          INNER JOIN meeting_sessions s ON s.id = c.session_id
          WHERE c.project_id = $1
            AND s.status <> 'cancelled'
            AND s.raw_chunks_purged_at IS NULL),
         0
       )::bigint AS total_bytes`,
    [projectId],
  )
  return Number(res.rows[0]?.total_bytes ?? 0)
}

/**
 * Validates that a caller-supplied `targetDeliverableFileId` exists and belongs strictly
 * to the caller's `projectId` (zero cross-tenant existence oracle, zero PG FK 500).
 */
export async function assertValidTargetDeliverableFileId(
  queryable: {
    query: (
      sql: string,
      params?: unknown[],
    ) => Promise<{ rows: Array<Record<string, unknown>> }>
  },
  projectId: string,
  fileId: string | null | undefined,
): Promise<string | null> {
  if (!fileId) return null
  const res = await queryable.query(
    `SELECT id FROM sandbox_files
     WHERE id = $1 AND project_id = $2 AND purged_at IS NULL AND deleted_at IS NULL`,
    [fileId, projectId],
  )
  if (!res.rows[0]) {
    throw new HttpError(404, 'file_not_found', `Target deliverable file not found: ${fileId}`)
  }
  return String(res.rows[0].id)
}

/**
 * Authoritative cumulative audio duration (seconds) across all recorded/transcribed chunks of a session.
 */
export async function querySessionCumulativeAudioSecondsTx(
  queryable: {
    query: (
      sql: string,
      params?: unknown[],
    ) => Promise<{ rows: Array<Record<string, unknown>> }>
  },
  sessionId: string,
  recordedActualSec: unknown,
): Promise<number> {
  const sumRes = await queryable.query(
    `SELECT COALESCE(SUM(GREATEST(COALESCE(asr_duration_sec, 0), COALESCE(duration_ms, 0) / 1000.0)), 0)::float8 AS sum_sec
     FROM meeting_audio_chunks
     WHERE session_id = $1`,
    [sessionId],
  )
  return Math.max(Number(recordedActualSec ?? 0), Number(sumRes.rows[0]?.sum_sec ?? 0))
}

/**
 * Atomically marks a meeting session paused for `entitlement_duration_cap` inside an active transaction,
 * returning the updated row and any worker lease dispatchId to release post-commit.
 */
export async function pauseSessionForEntitlementCapTx(
  queryable: {
    query: (
      sql: string,
      params?: unknown[],
    ) => Promise<{ rows: Array<Record<string, unknown>> }>
  },
  sessionId: string,
  actualSec: number,
): Promise<{ row: Record<string, unknown> | null; releaseLeaseDispatchId: string | null }> {
  const prev = await queryable.query(
    `SELECT lane_lease_dispatch_id FROM meeting_sessions WHERE id = $1`,
    [sessionId],
  )
  const releaseLeaseDispatchId = prev.rows[0]?.lane_lease_dispatch_id
    ? String(prev.rows[0].lane_lease_dispatch_id)
    : null
  const upd = await queryable.query(
    `UPDATE meeting_sessions
     SET asr_paused_reason = 'entitlement_duration_cap',
         status = CASE WHEN status = 'recording' THEN 'paused' ELSE status END,
         actual_audio_seconds = GREATEST(actual_audio_seconds, $2),
         lane_lease_dispatch_id = NULL,
         updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [sessionId, actualSec],
  )
  return { row: upd.rows[0] ?? null, releaseLeaseDispatchId }
}

export function buildMeetingDurationCapError(
  maxMinutes: number,
  actualAudioSeconds: number,
  attemptedDurationSec: number,
): HttpError {
  return new HttpError(
    403,
    'entitlement_required',
    `单场会议录音与转写时长已达当前套餐上限（${maxMinutes} 分钟）`,
    {
      featureKey: 'meetingCaptureMaxMinutes',
      maxMinutes,
      actualAudioSeconds,
      attemptedDurationSec,
      asrPausedReason: 'entitlement_duration_cap',
    },
  )
}

/**
 * Strictly non-PII operational telemetry logger: emits ONLY safe scalar metrics/IDs.
 * NEVER logs transcript prose, bookmark notes, filenames, API keys, or upstream URLs.
 */
export function logMeetingTelemetry(
  eventName: string,
  fields: Record<string, string | number | boolean | null | undefined>,
): void {
  const parts: string[] = [eventName]
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null) continue
    const safeVal = String(v).replace(/[\r\n\t\s]+/g, '_')
    parts.push(`${k}=${safeVal}`)
  }
  console.info(parts.join(' '))
}
