// Additive PostgreSQL 15+ & PGlite dual-compatible DDL for the Meeting Capture & Audio Ingest Substrate.
import type { Pool } from 'pg'

export const MEETINGS_SCHEMA_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS meeting_sessions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    subject TEXT NOT NULL,
    source_kind TEXT NOT NULL
      CHECK (source_kind IN ('live_recording', 'file_import', 'external_drop')),
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'recording'
      CHECK (status IN ('recording', 'paused', 'uploading', 'finalizing', 'completed', 'handed_off', 'failed', 'cancelled')),
    diarization_mode TEXT NOT NULL DEFAULT 'rolling_overlap'
      CHECK (diarization_mode IN ('rolling_overlap', 'global_pass')),
    asr_paused_reason TEXT
      CHECK (asr_paused_reason IS NULL OR asr_paused_reason IN ('budget_ceiling', 'reserve_only', 'quota_exhausted', 'upstream_backoff', 'entitlement_duration_cap')),
    source_filename TEXT,
    source_mime_type TEXT,
    target_deliverable_file_id TEXT REFERENCES sandbox_files(id) ON DELETE SET NULL,
    expected_duration_sec DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (expected_duration_sec >= 0),
    actual_audio_seconds DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (actual_audio_seconds >= 0),
    chunk_count INTEGER NOT NULL DEFAULT 0 CHECK (chunk_count >= 0),
    transcribed_chunk_count INTEGER NOT NULL DEFAULT 0 CHECK (transcribed_chunk_count >= 0),
    failed_chunk_count INTEGER NOT NULL DEFAULT 0 CHECK (failed_chunk_count >= 0),
    speaker_map_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    budget_ceiling_credits BIGINT NOT NULL DEFAULT 1500 CHECK (budget_ceiling_credits > 0),
    estimated_credits BIGINT NOT NULL DEFAULT 0 CHECK (estimated_credits >= 0),
    charged_credits BIGINT NOT NULL DEFAULT 0 CHECK (charged_credits >= 0),
    billable_tokens_total BIGINT NOT NULL DEFAULT 0 CHECK (billable_tokens_total >= 0),
    lane_lease_dispatch_id TEXT,
    transcript_file_id TEXT REFERENCES sandbox_files(id) ON DELETE SET NULL,
    audio_file_id TEXT REFERENCES sandbox_files(id) ON DELETE SET NULL,
    audio_artifact_id TEXT REFERENCES project_artifacts(id) ON DELETE SET NULL,
    handoff_event_seq BIGINT,
    auto_handoff_on_finalize BOOLEAN NOT NULL DEFAULT FALSE,
    raw_chunks_purged_at TIMESTAMPTZ,
    error_code TEXT,
    error_message TEXT,
    metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ended_at TIMESTAMPTZ,
    finalized_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,

  `CREATE UNIQUE INDEX IF NOT EXISTS idx_meeting_sessions_one_active_live
     ON meeting_sessions (project_id)
     WHERE source_kind = 'live_recording' AND status IN ('recording', 'paused')`,

  `CREATE INDEX IF NOT EXISTS idx_meeting_sessions_project_created
     ON meeting_sessions (project_id, created_at DESC)`,

  `CREATE INDEX IF NOT EXISTS idx_meeting_sessions_status_updated
     ON meeting_sessions (status, updated_at ASC)
     WHERE status IN ('finalizing', 'recording', 'paused', 'uploading')`,

  `CREATE INDEX IF NOT EXISTS idx_meeting_sessions_chunk_reap
     ON meeting_sessions (finalized_at ASC)
     WHERE raw_chunks_purged_at IS NULL AND finalized_at IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS meeting_audio_chunks (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES meeting_sessions(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL CHECK (seq >= 0),
    idempotency_key TEXT NOT NULL,
    storage_rel_path TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    bytes BIGINT NOT NULL CHECK (bytes > 0),
    sha256 TEXT NOT NULL,
    duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
    offset_ms BIGINT NOT NULL DEFAULT 0 CHECK (offset_ms >= 0),
    sample_rate INTEGER,
    channels INTEGER,
    peak_rms DOUBLE PRECISION,
    is_silent BOOLEAN NOT NULL DEFAULT FALSE,
    status TEXT NOT NULL DEFAULT 'queued'
      CHECK (status IN ('uploaded', 'queued', 'transcribing', 'transcribed', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    locked_by TEXT,
    locked_at TIMESTAMPTZ,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    asr_model TEXT,
    asr_duration_sec DOUBLE PRECISION,
    asr_prompt_tokens INTEGER NOT NULL DEFAULT 0,
    asr_completion_tokens INTEGER NOT NULL DEFAULT 0,
    asr_total_tokens INTEGER NOT NULL DEFAULT 0,
    billed_usage_idem_key TEXT,
    segments_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    raw_text TEXT NOT NULL DEFAULT '',
    error_code TEXT,
    error_message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (session_id, seq),
    UNIQUE (session_id, idempotency_key)
  )`,

  `CREATE INDEX IF NOT EXISTS idx_meeting_chunks_worker_queue
     ON meeting_audio_chunks (status, next_attempt_at ASC, session_id, seq ASC)
     WHERE status IN ('queued', 'transcribing')`,

  `CREATE INDEX IF NOT EXISTS idx_meeting_chunks_session_seq
     ON meeting_audio_chunks (session_id, seq ASC)`,

  `CREATE TABLE IF NOT EXISTS meeting_bookmarks (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES meeting_sessions(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    idempotency_key TEXT NOT NULL,
    offset_ms BIGINT NOT NULL CHECK (offset_ms >= 0),
    tag TEXT NOT NULL DEFAULT 'highlight'
      CHECK (tag IN ('highlight', 'added', 'modified', 'removed', 'excluded', 'open_question')),
    note TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL DEFAULT 'customer',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (session_id, idempotency_key)
  )`,

  `CREATE INDEX IF NOT EXISTS idx_meeting_bookmarks_session_offset
     ON meeting_bookmarks (session_id, offset_ms ASC, created_at ASC)`,

  `ALTER TABLE meeting_sessions DROP CONSTRAINT IF EXISTS meeting_sessions_asr_paused_reason_check`,
  `ALTER TABLE meeting_sessions
     ADD CONSTRAINT meeting_sessions_asr_paused_reason_check
     CHECK (asr_paused_reason IS NULL OR asr_paused_reason IN ('budget_ceiling', 'reserve_only', 'quota_exhausted', 'upstream_backoff', 'entitlement_duration_cap'))`,
]

const ensuredPools = new WeakMap<Pool, Promise<void>>()

export function ensureMeetingsSchema(pool: Pool): Promise<void> {
  let pending = ensuredPools.get(pool)
  if (!pending) {
    pending = (async () => {
      for (const sql of MEETINGS_SCHEMA_STATEMENTS) {
        await pool.query(sql)
      }
    })().catch((err) => {
      ensuredPools.delete(pool)
      throw err
    })
    ensuredPools.set(pool, pending)
  }
  return pending
}
