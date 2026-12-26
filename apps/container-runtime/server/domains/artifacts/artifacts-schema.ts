// Idempotent PostgreSQL 15+ / PGlite DDL for the Multi-App Artifact Substrate (`制品底座`).
// Tables:
// 1. `project_artifacts` — logical artifact registry with stable `art_...` IDs across in-place versions
// 2. `artifact_share_links` — SHA-256 hashed public read-only single/pack share links (`live_head` | `locked_snapshot`)
import type { Pool } from 'pg'
import { withTransaction } from '../../db.ts'

export const ARTIFACTS_SCHEMA_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS project_artifacts (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    subject TEXT NOT NULL,
    file_id TEXT NOT NULL REFERENCES sandbox_files(id) ON DELETE CASCADE,
    kind TEXT NOT NULL DEFAULT 'official'
      CHECK (kind ~ '^[a-z][a-z0-9_-]{0,47}$'),
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active'
      CHECK (status IN ('active', 'superseded', 'archived')),
    pin_mode TEXT NOT NULL DEFAULT 'live_head'
      CHECK (pin_mode IN ('live_head', 'pinned_version')),
    pinned_version_num INTEGER
      CHECK (pinned_version_num IS NULL OR pinned_version_num >= 1),
    include_in_pack BOOLEAN NOT NULL DEFAULT FALSE,
    display_order INTEGER NOT NULL DEFAULT 0,
    created_by TEXT NOT NULL DEFAULT 'agent'
      CHECK (created_by IN ('agent', 'customer', 'system')),
    metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (
      (pin_mode = 'live_head' AND pinned_version_num IS NULL) OR
      (pin_mode = 'pinned_version' AND pinned_version_num IS NOT NULL)
    )
  )`,

  `CREATE UNIQUE INDEX IF NOT EXISTS idx_project_artifacts_project_file_active
     ON project_artifacts (project_id, file_id)
     WHERE status = 'active'`,

  `CREATE INDEX IF NOT EXISTS idx_project_artifacts_project_status_order
     ON project_artifacts (project_id, status, display_order ASC, updated_at DESC)`,

  `CREATE INDEX IF NOT EXISTS idx_project_artifacts_subject_project
     ON project_artifacts (subject, project_id)`,

  `CREATE INDEX IF NOT EXISTS idx_project_artifacts_file
     ON project_artifacts (file_id)`,

  `CREATE TABLE IF NOT EXISTS artifact_share_links (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    subject TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    token_prefix TEXT NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('single_artifact', 'pack')),
    artifact_id TEXT REFERENCES project_artifacts(id) ON DELETE SET NULL,
    pack_kind TEXT,
    title TEXT NOT NULL DEFAULT '',
    version_mode TEXT NOT NULL DEFAULT 'live_head'
      CHECK (version_mode IN ('live_head', 'locked_snapshot')),
    locked_manifest_json JSONB,
    allow_download BOOLEAN NOT NULL DEFAULT TRUE,
    passcode_hash TEXT,
    expires_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ,
    view_count INTEGER NOT NULL DEFAULT 0 CHECK (view_count >= 0),
    last_viewed_at TIMESTAMPTZ,
    created_by TEXT NOT NULL DEFAULT 'customer',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (
      (scope = 'single_artifact' AND artifact_id IS NOT NULL AND pack_kind IS NULL) OR
      (scope = 'pack' AND artifact_id IS NULL AND pack_kind IS NOT NULL)
    ),
    CHECK (
      version_mode = 'live_head' OR
      (version_mode = 'locked_snapshot' AND locked_manifest_json IS NOT NULL)
    )
  )`,

  `CREATE INDEX IF NOT EXISTS idx_artifact_share_links_project_created
     ON artifact_share_links (project_id, created_at DESC)`,

  `CREATE INDEX IF NOT EXISTS idx_artifact_share_links_artifact
     ON artifact_share_links (artifact_id)
     WHERE artifact_id IS NOT NULL`,

  `CREATE INDEX IF NOT EXISTS idx_artifact_share_links_subject
     ON artifact_share_links (subject, created_at DESC)`,
]

const artifactsSchemaInitCache = new WeakMap<Pool, Promise<void>>()

/** Idempotently ensures Artifact Substrate tables/indexes exist for isolated test pools. */
export function ensureArtifactsSchema(pool: Pool): Promise<void> {
  const existing = artifactsSchemaInitCache.get(pool)
  if (existing) return existing

  const initPromise = withTransaction(pool, async (client) => {
    for (const sql of ARTIFACTS_SCHEMA_STATEMENTS) {
      await client.query(sql)
    }
  }).catch((err) => {
    artifactsSchemaInitCache.delete(pool)
    throw err
  })

  artifactsSchemaInitCache.set(pool, initPromise)
  return initPromise
}
