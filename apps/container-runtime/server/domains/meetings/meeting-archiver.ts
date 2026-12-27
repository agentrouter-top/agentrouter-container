// Meeting Finalize Archiver & 7-Day Raw-Chunk Retention Reaper.
// Writes `01-原始资料/会议记录/YYYY-MM-DD_*_会议纪要.md` + hidden Range-playable source audio
// (excluded from official ZIP packs), refreshes 0-token dir-index via sandbox_files insert,
// releases PR #94 soft-lease, triggers optional auto-handoff, and emits `meeting_session_finalized`.
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import type { MeetingSegment } from '@agentrouter-top/container-protocol'
import type { RuntimeConfig } from '../../config.ts'
import { HttpError } from '../../errors.ts'
import type { SandboxStorage } from '../../storage.ts'
import type { ContainerStore } from '../../store.ts'
import {
  generateUniqueSiblingName,
  joinRelativePath,
  splitParentAndName,
} from '../spaces/tree-crud-schemas.ts'
import { normalizePathWithoutAreaPrefix } from '../spaces/tree-taxonomy.ts'
import { sanitizeAsrErrorText } from '../voice/asr-client.ts'
import { createStitchedWavStream, extractWavPcmPayload } from './audio-magic.ts'
import {
  logMeetingTelemetry,
  mapMeetingBookmark,
  mapMeetingSessionSummary,
  parseChunkSegments,
  parseSpeakerMap,
} from './meetings-helpers.ts'
import { ensureMeetingsSchema } from './meetings-schema.ts'
import {
  buildMeetingArchiveFilename,
  renderMeetingTranscriptMarkdown,
} from './transcript-markdown.ts'
import { applySpeakerMapToSegments } from './transcript-stitcher.ts'

const ARCHIVE_CLAIM_TTL_MS = 300_000
const MAX_TRANSIENT_ARCHIVE_ATTEMPTS = 3
const PERMANENT_ARCHIVE_ERROR_CODES = new Set([
  'project_closed',
  'project_purged',
  'project_not_found',
  'project_storage_quota_exceeded',
  'payload_too_large',
])

export interface MeetingArchiverDeps {
  pool: Pool
  storage: SandboxStorage
  store: ContainerStore
  config: RuntimeConfig
}

async function cleanupOrphanedArchiveOutputs(
  deps: MeetingArchiverDeps,
  outputs: { audioArtifactId: string | null; audioFileId: string | null; mdFileId: string | null },
): Promise<void> {
  if (outputs.audioArtifactId) {
    await deps.pool
      .query(`DELETE FROM project_artifacts WHERE id = $1`, [outputs.audioArtifactId])
      .catch(() => {})
  }
  for (const fileId of [outputs.mdFileId, outputs.audioFileId]) {
    if (!fileId) continue
    try {
      const del = await deps.pool.query(
        `DELETE FROM sandbox_files WHERE id = $1 RETURNING storage_rel_path`,
        [fileId],
      )
      const rel = del.rows[0]?.storage_rel_path
      if (rel) {
        await deps.storage.deleteStoredFile(String(rel)).catch(() => {})
      }
    } catch {
      // Best-effort cleanup
    }
  }
}

export async function archiveSingleMeetingSession(
  deps: MeetingArchiverDeps,
  sessionId: string,
): Promise<boolean> {
  const { pool, storage, store, config } = deps
  const cfg = store.meetings.getConfig()

  // Atomic multi-replica claim guard (works identically on PG 15+ and PGlite)
  const archiveClaimToken = `arch_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const nowIso = new Date().toISOString()
  const staleClaimBeforeIso = new Date(Date.now() - ARCHIVE_CLAIM_TTL_MS).toISOString()
  const claimRes = await pool.query(
    `UPDATE meeting_sessions
     SET metadata_json = jsonb_set(
           jsonb_set(
             COALESCE(metadata_json, '{}'::jsonb),
             '{archiveClaimToken}',
             to_jsonb($2::text),
             true
           ),
           '{archiveClaimedAt}',
           to_jsonb($3::text),
           true
         ),
         updated_at = NOW()
     WHERE id = $1
       AND status = 'finalizing'
       AND failed_chunk_count = 0
       AND asr_paused_reason IS NULL
       AND (
         metadata_json->>'archiveClaimedAt' IS NULL
         OR (metadata_json->>'archiveClaimedAt')::timestamptz < $4::timestamptz
       )
     RETURNING *`,
    [sessionId, archiveClaimToken, nowIso, staleClaimBeforeIso],
  )
  const sRow = claimRes.rows[0]
  if (!sRow) return false

  const projectId = String(sRow.project_id)
  const subject = String(sRow.subject)
  let audioFileId: string | null = null
  let audioArtifactId: string | null = null
  let mdFileId: string | null = null

  try {
    const chunksRes = await pool.query(
      `SELECT * FROM meeting_audio_chunks WHERE session_id = $1 ORDER BY seq ASC`,
      [sessionId],
    )
    const bookmarksRes = await pool.query(
      `SELECT * FROM meeting_bookmarks WHERE session_id = $1 ORDER BY offset_ms ASC, created_at ASC`,
      [sessionId],
    )
    const existingFilesRes = await pool.query(
      `SELECT path, filename FROM sandbox_files
       WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL`,
      [projectId],
    )

    const speakerMap = parseSpeakerMap(sRow.speaker_map_json)
    const rawSegments: MeetingSegment[] = []
    for (const c of chunksRes.rows) {
      rawSegments.push(...parseChunkSegments(c.segments_json))
    }
    const segments = applySpeakerMapToSegments(rawSegments, speakerMap)
    const bookmarks = bookmarksRes.rows.map(mapMeetingBookmark)

    const archiveFolder = cfg.archiveFolderPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    const baseMdName = buildMeetingArchiveFilename({
      title: String(sRow.title),
      startedAt: new Date(sRow.started_at as string | Date).toISOString(),
      template: cfg.archiveFilenameTemplate,
    })

    const siblingNames = new Set<string>()
    for (const ef of existingFilesRes.rows) {
      const norm = normalizePathWithoutAreaPrefix(String(ef.path))
      const parts = splitParentAndName(norm)
      if (parts.parentDir.toLowerCase() === archiveFolder.toLowerCase()) {
        siblingNames.add(parts.name.toLowerCase())
      }
    }
    const uniqueMdFilename = siblingNames.has(baseMdName.toLowerCase())
      ? generateUniqueSiblingName(baseMdName, siblingNames, 'copy', false)
      : baseMdName
    const mdRelPath = joinRelativePath(archiveFolder, uniqueMdFilename)
    const audioBaseStem = uniqueMdFilename.replace(/\.md$/i, '')

    // 1. Archive source audio under hidden `.ar-audio/` (hidden from doc tree, excluded from official ZIP packs)
    if (cfg.retainSourceAudio && chunksRes.rows.length > 0) {
      try {
        const firstChunk = chunksRes.rows[0]!
        const isLiveWav =
          String(sRow.source_kind) === 'live_recording' &&
          String(firstChunk.mime_type) === 'audio/wav'
        if (isLiveWav) {
          const wavMetas: Array<{
            storageRelPath: string
            pcmBytes: number
            sampleRate: number
            channels: number
            bitsPerSample: number
            audioFormat: number
          }> = []
          for (const c of chunksRes.rows) {
            const bytes = await storage.readStoredFile(String(c.storage_rel_path))
            const extracted = extractWavPcmPayload(bytes)
            if (extracted && extracted.pcm.byteLength > 0) {
              wavMetas.push({
                storageRelPath: String(c.storage_rel_path),
                pcmBytes: extracted.pcm.byteLength,
                sampleRate: extracted.info.sampleRate,
                channels: extracted.info.channels,
                bitsPerSample: extracted.info.bitsPerSample,
                audioFormat: extracted.info.audioFormat,
              })
            }
          }
          if (wavMetas.length > 0) {
            const firstFmt = wavMetas[0]!
            const compatible = wavMetas.filter(
              (m) =>
                m.sampleRate === firstFmt.sampleRate &&
                m.channels === firstFmt.channels &&
                m.bitsPerSample === firstFmt.bitsPerSample,
            )
            const audioFilename = `${audioBaseStem}.wav`
            const audioRelPath = joinRelativePath(
              joinRelativePath(archiveFolder, '.ar-audio'),
              audioFilename,
            )
            const stitchedStream = createStitchedWavStream(
              compatible.map((m) => ({
                pcmBytes: m.pcmBytes,
                loadBytes: () => storage.readStoredFile(m.storageRelPath),
              })),
              firstFmt,
            )
            const uploadedAudio = await store.uploadFileStream({
              projectId,
              area: 'inputs',
              relativePath: audioRelPath,
              filename: audioFilename,
              mimeType: 'audio/wav',
              uploadedBy: 'agent',
              stream: stitchedStream,
              maxFileBytes: Math.max(cfg.fileImport.maxFileBytes, 512 * 1024 * 1024),
              maxProjectStorageBytes: config.maxProjectStorageBytes,
              allowLockedConsultUpload: true,
            })
            audioFileId = uploadedAudio.id
          }
        } else {
          const rawBytes = await storage.readStoredFile(String(firstChunk.storage_rel_path))
          const origRel = String(firstChunk.storage_rel_path)
          const dotIdx = origRel.lastIndexOf('.')
          const ext = dotIdx >= 0 ? origRel.slice(dotIdx) : '.m4a'
          const audioFilename = `${audioBaseStem}${ext}`
          const audioRelPath = joinRelativePath(
            joinRelativePath(archiveFolder, '.ar-audio'),
            audioFilename,
          )
          const uploadedAudio = await store.uploadFile({
            projectId,
            area: 'inputs',
            relativePath: audioRelPath,
            filename: audioFilename,
            mimeType: String(firstChunk.mime_type),
            uploadedBy: 'agent',
            data: rawBytes,
            allowLockedConsultUpload: true,
            maxProjectStorageBytes: config.maxProjectStorageBytes,
          })
          audioFileId = uploadedAudio.id
        }

        if (audioFileId && cfg.registerSourceAudioArtifact) {
          const art = await store.artifacts.upsertArtifact(
            projectId,
            {
              fileId: audioFileId,
              kind: 'companion',
              title: `${String(sRow.title)}（原声录音）`,
              summary: '会议原始音频存档（支持时间戳回听，默认不打入正件包）',
              includeInPack: false,
              metadata: { source: 'meeting_capture', meetingSessionId: sessionId },
            },
            { createdBy: 'system' },
          )
          audioArtifactId = art.artifact.id
        }
      } catch (err) {
        logMeetingTelemetry('meeting_audio_archive_warn', {
          projectId,
          sessionId,
          error: sanitizeAsrErrorText(err instanceof Error ? err.message : String(err)),
        })
      }
    }

    // 2. Render & archive clean zero-jargon Markdown transcript into `01-原始资料/会议记录/`
    const markdown = renderMeetingTranscriptMarkdown({
      title: String(sRow.title),
      sourceKind: String(sRow.source_kind) as 'live_recording' | 'file_import' | 'external_drop',
      startedAt: new Date(sRow.started_at as string | Date).toISOString(),
      durationSeconds: Number(sRow.actual_audio_seconds ?? 0),
      hasSourceAudio: Boolean(audioFileId),
      speakerMap,
      segments,
      bookmarks,
    })

    const uploadedMd = await store.uploadFile({
      projectId,
      area: 'inputs',
      relativePath: mdRelPath,
      filename: uniqueMdFilename,
      mimeType: 'text/markdown; charset=utf-8',
      uploadedBy: 'agent',
      data: Buffer.from(markdown, 'utf8'),
      allowLockedConsultUpload: true,
      maxProjectStorageBytes: config.maxProjectStorageBytes,
    })
    mdFileId = uploadedMd.id

    // 3. Transition session to completed (claim-fenced) & release PR #94 soft-lease
    const completedRes = await pool.query(
      `UPDATE meeting_sessions
       SET status = 'completed',
           transcript_file_id = $2,
           audio_file_id = $3,
           audio_artifact_id = $4,
           lane_lease_dispatch_id = NULL,
           metadata_json = COALESCE(metadata_json, '{}'::jsonb) - 'archiveClaimToken' - 'archiveClaimedAt' - 'archiveAttempts',
           finalized_at = NOW(),
           updated_at = NOW()
       WHERE id = $1
         AND status = 'finalizing'
         AND metadata_json->>'archiveClaimToken' = $5
       RETURNING *`,
      [sessionId, uploadedMd.id, audioFileId, audioArtifactId, archiveClaimToken],
    )
    if (!completedRes.rows[0]) {
      // Session was concurrently cancelled or claim lost -> clean up newly written files
      await cleanupOrphanedArchiveOutputs(deps, { audioArtifactId, audioFileId, mdFileId })
      return false
    }

    if (sRow.lane_lease_dispatch_id) {
      await store
        .releaseWorkerDispatchLease(projectId, String(sRow.lane_lease_dispatch_id))
        .catch(() => {})
    }

    let finalStatus: 'completed' | 'handed_off' = 'completed'
    if (Boolean(sRow.auto_handoff_on_finalize)) {
      try {
        await store.meetings.handoffSession(
          projectId,
          sessionId,
          { subject, isOperator: false, isGuest: false },
          null,
          {},
        )
        finalStatus = 'handed_off'
      } catch {
        // Keep completed state if auto-handoff encounters a transient error
      }
    }

    const latestRes = await pool.query(
      `SELECT ms.*, sf.path AS transcript_path
       FROM meeting_sessions ms
       LEFT JOIN sandbox_files sf ON sf.id = ms.transcript_file_id
       WHERE ms.id = $1`,
      [sessionId],
    )
    if (latestRes.rows[0]) {
      store.meetings.emitSessionUpdated(mapMeetingSessionSummary(latestRes.rows[0]))
    }

    store.meetings.emitSessionFinalized({
      projectId,
      sessionId,
      transcriptFileId: uploadedMd.id,
      transcriptPath: uploadedMd.path,
      audioFileId,
      audioArtifactId,
      durationSeconds: Number(sRow.actual_audio_seconds ?? 0),
      speakerCount: Object.keys(speakerMap).length,
      bookmarkCount: bookmarks.length,
      status: finalStatus,
    })

    logMeetingTelemetry('meeting_session_finalized', {
      projectId,
      sessionId,
      durationSec: Math.round(Number(sRow.actual_audio_seconds ?? 0)),
      speakerCount: Object.keys(speakerMap).length,
      bookmarkCount: bookmarks.length,
      hasAudio: Boolean(audioFileId),
      status: finalStatus,
    })
    return true
  } catch (err) {
    // Clean up any partial archive files written before the failure
    await cleanupOrphanedArchiveOutputs(deps, { audioArtifactId, audioFileId, mdFileId })

    const errCode = err instanceof HttpError ? err.code : 'archive_failed'
    const safeErr = sanitizeAsrErrorText(
      err instanceof Error ? err.message : String(err),
      [config.asrApiKey, config.asrBaseUrl],
    )
    const prevMeta =
      sRow.metadata_json && typeof sRow.metadata_json === 'object'
        ? (sRow.metadata_json as Record<string, unknown>)
        : {}
    const nextAttempts = Number(prevMeta.archiveAttempts ?? 0) + 1
    const isPermanent =
      PERMANENT_ARCHIVE_ERROR_CODES.has(errCode) || nextAttempts >= MAX_TRANSIENT_ARCHIVE_ATTEMPTS

    if (isPermanent) {
      const failRes = await pool
        .query(
          `UPDATE meeting_sessions
           SET status = 'failed',
               error_code = $2,
               error_message = $3,
               lane_lease_dispatch_id = NULL,
               metadata_json = COALESCE(metadata_json, '{}'::jsonb) - 'archiveClaimToken' - 'archiveClaimedAt',
               updated_at = NOW()
           WHERE id = $1 AND status = 'finalizing'
           RETURNING *`,
          [sessionId, errCode, safeErr],
        )
        .catch(() => ({ rows: [] as Array<Record<string, unknown>> }))
      if (sRow.lane_lease_dispatch_id) {
        await store
          .releaseWorkerDispatchLease(projectId, String(sRow.lane_lease_dispatch_id))
          .catch(() => {})
      }
      if (failRes.rows[0]) {
        store.meetings.emitSessionUpdated(mapMeetingSessionSummary(failRes.rows[0]))
      }
    } else {
      await pool
        .query(
          `UPDATE meeting_sessions
           SET metadata_json = jsonb_set(
                 COALESCE(metadata_json, '{}'::jsonb) - 'archiveClaimToken' - 'archiveClaimedAt',
                 '{archiveAttempts}',
                 to_jsonb($2::int),
                 true
               ),
               updated_at = NOW()
           WHERE id = $1 AND status = 'finalizing'`,
          [sessionId, nextAttempts],
        )
        .catch(() => {})
    }

    logMeetingTelemetry('meeting_session_archive_err', {
      projectId,
      sessionId,
      errorCode: errCode,
      attempts: nextAttempts,
      permanent: isPermanent,
    })
    return false
  }
}

export async function finalizeReadyMeetingSessions(deps: MeetingArchiverDeps): Promise<number> {
  const candidates = await deps.pool.query(
    `SELECT ms.id
     FROM meeting_sessions ms
     WHERE ms.status = 'finalizing'
       AND ms.failed_chunk_count = 0
       AND ms.asr_paused_reason IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM meeting_audio_chunks c
         WHERE c.session_id = ms.id AND c.status IN ('uploaded', 'queued', 'transcribing')
       )
     ORDER BY ms.updated_at ASC
     LIMIT 5`,
  )
  let finalizedCount = 0
  for (const row of candidates.rows) {
    try {
      if (await archiveSingleMeetingSession(deps, String(row.id))) {
        finalizedCount += 1
      }
    } catch (err) {
      logMeetingTelemetry('meeting_session_archive_loop_err', {
        sessionId: String(row.id),
        error: sanitizeAsrErrorText(err instanceof Error ? err.message : String(err)),
      })
    }
  }
  return finalizedCount
}

export async function reapExpiredMeetingChunks(deps: MeetingArchiverDeps): Promise<number> {
  const { pool, storage, store } = deps
  await ensureMeetingsSchema(pool)
  const cfg = store.meetings.getConfig()
  const cutoffIso = new Date(Date.now() - cfg.rawChunkRetentionDays * 86_400_000).toISOString()
  const { rows } = await pool.query(
    `SELECT id, project_id, subject FROM meeting_sessions
     WHERE raw_chunks_purged_at IS NULL
       AND finalized_at IS NOT NULL
       AND finalized_at < $1::timestamptz
     ORDER BY finalized_at ASC
     LIMIT 50`,
    [cutoffIso],
  )
  let reaped = 0
  for (const r of rows) {
    await storage
      .deleteMeetingChunksPrefix(String(r.subject), String(r.project_id), String(r.id))
      .catch(() => {})
    await pool.query(
      `UPDATE meeting_sessions SET raw_chunks_purged_at = NOW(), updated_at = NOW() WHERE id = $1`,
      [r.id],
    )
    reaped += 1
  }
  return reaped
}
