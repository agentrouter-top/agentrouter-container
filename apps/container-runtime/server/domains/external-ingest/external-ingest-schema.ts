// Additive PostgreSQL 15+ & PGlite dual-compatible DDL for the Universal External Ingest Substrate.
// Tables:
// 1. `external_endpoints` — registered external sources + AES-256-GCM credential envelope + single-active lease
// 2. `external_ingest_batches` — 5s sliding / 90s capped debounce batches
// 3. `external_ingest_items` — deduplicated individual ingested items (external_msg_id + sha256)
import type { Pool } from 'pg'
import { withTransaction } from '../../db.ts'

export const EXTERNAL_INGEST_SCHEMA_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS external_endpoints (
    id TEXT PRIMARY KEY,
    owner_subject TEXT NOT NULL,
    kind TEXT NOT NULL
      CHECK (kind IN ('url_ingest', 'wechat_ilink', 'meeting_asr', 'wecom_app', 'email_drop', 'webhook')),
    display_name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending_bind'
      CHECK (status IN ('pending_bind', 'active', 'paused', 'reauth_required', 'error', 'revoked')),
    encrypted_credentials_json TEXT,
    config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    default_target_uri TEXT,
    default_project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    wakeup_policy TEXT NOT NULL DEFAULT 'passive_index'
      CHECK (wakeup_policy IN ('passive_index', 'when_idle', 'urgent')),
    debounce_window_ms INTEGER NOT NULL DEFAULT 5000
      CHECK (debounce_window_ms >= 0 AND debounce_window_ms <= 300000),
    lease_owner TEXT,
    lease_expires_at TIMESTAMPTZ,
    lease_fencing_token BIGINT NOT NULL DEFAULT 0 CHECK (lease_fencing_token >= 0),
    cursor_state_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    last_heartbeat_at TIMESTAMPTZ,
    last_error_code TEXT,
    last_error_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,

  `ALTER TABLE external_endpoints
     ADD COLUMN IF NOT EXISTS lease_fencing_token BIGINT NOT NULL DEFAULT 0`,

  `ALTER TABLE external_endpoints
     ALTER COLUMN debounce_window_ms SET DEFAULT 5000`,

  `UPDATE external_endpoints
     SET debounce_window_ms = 5000,
         config_json = jsonb_set(config_json, '{debounceDefaultV2}', 'true'::jsonb, true)
     WHERE kind = 'wechat_ilink'
       AND debounce_window_ms = 20000
       AND COALESCE(config_json->>'debounceDefaultV2', '') <> 'true'`,

  `CREATE INDEX IF NOT EXISTS idx_external_endpoints_owner_kind
     ON external_endpoints (owner_subject, kind, updated_at DESC)`,

  `CREATE INDEX IF NOT EXISTS idx_external_endpoints_active_lease
     ON external_endpoints (status, kind, lease_expires_at ASC)
     WHERE status = 'active'`,

  `CREATE UNIQUE INDEX IF NOT EXISTS idx_external_endpoints_one_builtin_url
     ON external_endpoints (owner_subject, kind)
     WHERE kind = 'url_ingest' AND status <> 'revoked'`,

  `CREATE TABLE IF NOT EXISTS external_ingest_batches (
    id TEXT PRIMARY KEY,
    endpoint_id TEXT NOT NULL REFERENCES external_endpoints(id) ON DELETE CASCADE,
    owner_subject TEXT NOT NULL,
    target_project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    batch_key TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'collecting'
      CHECK (status IN ('collecting', 'flushing', 'completed', 'failed')),
    item_count INTEGER NOT NULL DEFAULT 0 CHECK (item_count >= 0),
    flush_after_at TIMESTAMPTZ NOT NULL,
    archived_paths_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    mesh_signal_id TEXT,
    receipt_sent_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,

  `CREATE UNIQUE INDEX IF NOT EXISTS idx_external_ingest_batches_collecting_key
     ON external_ingest_batches (endpoint_id, batch_key)
     WHERE status = 'collecting'`,

  `CREATE INDEX IF NOT EXISTS idx_external_ingest_batches_due
     ON external_ingest_batches (status, flush_after_at ASC)
     WHERE status = 'collecting'`,

  `CREATE INDEX IF NOT EXISTS idx_external_ingest_batches_flushing_stale
     ON external_ingest_batches (status, updated_at ASC)
     WHERE status = 'flushing'`,

  `CREATE INDEX IF NOT EXISTS idx_external_ingest_batches_owner
     ON external_ingest_batches (owner_subject, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS external_ingest_items (
    id TEXT PRIMARY KEY,
    batch_id TEXT REFERENCES external_ingest_batches(id) ON DELETE CASCADE,
    endpoint_id TEXT NOT NULL REFERENCES external_endpoints(id) ON DELETE CASCADE,
    owner_subject TEXT NOT NULL,
    external_msg_id TEXT NOT NULL,
    content_kind TEXT NOT NULL
      CHECK (content_kind IN ('text', 'image', 'voice', 'file', 'video', 'url_article', 'meeting_transcript')),
    sha256 TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    bytes BIGINT NOT NULL DEFAULT 0 CHECK (bytes >= 0),
    storage_rel_path TEXT,
    archived_file_id TEXT,
    raw_meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    status TEXT NOT NULL DEFAULT 'staged'
      CHECK (status IN ('staged', 'archived', 'deduped', 'failed')),
    error_code TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,

  `ALTER TABLE external_ingest_items
     DROP CONSTRAINT IF EXISTS external_ingest_items_endpoint_id_external_msg_id_key`,

  `CREATE UNIQUE INDEX IF NOT EXISTS idx_external_ingest_items_active_msg_id
     ON external_ingest_items (endpoint_id, external_msg_id)
     WHERE status <> 'failed'`,

  `CREATE INDEX IF NOT EXISTS idx_external_ingest_items_batch
     ON external_ingest_items (batch_id, created_at ASC)`,

  `CREATE INDEX IF NOT EXISTS idx_external_ingest_items_dedupe_sha
     ON external_ingest_items (endpoint_id, owner_subject, sha256)`,
]

const externalIngestSchemaInitCache = new WeakMap<Pool, Promise<void>>()

/** Idempotently ensures External Ingest Substrate tables & indexes exist (safe for isolated PGlite pools). */
export function ensureExternalIngestSchema(pool: Pool): Promise<void> {
  const existing = externalIngestSchemaInitCache.get(pool)
  if (existing) return existing

  const initPromise = (async () => {
    const probe = await pool
      .query(
        `SELECT column_default FROM information_schema.columns
         WHERE table_schema = current_schema()
           AND table_name = 'external_endpoints'
           AND column_name = 'debounce_window_ms'
         LIMIT 1`,
      )
      .catch(() => null)
    const def = probe?.rows[0]?.column_default
    if (typeof def === 'string' && def.includes('5000')) {
      return
    }
    await withTransaction(pool, async (client) => {
      for (const sql of EXTERNAL_INGEST_SCHEMA_STATEMENTS) {
        await client.query(sql)
      }
    })
  })().catch((err) => {
    externalIngestSchemaInitCache.delete(pool)
    throw err
  })

  externalIngestSchemaInitCache.set(pool, initPromise)
  return initPromise
}
