// Idempotent PostgreSQL 15+ / PGlite DDL for Persona Registry & Comms Bindings (SPEC.md §3.1, §4.1).
// Mirrors `agentrouter-store/core/personas/schema.sql` in the container runtime's default schema so
// local PG parity matches Dev/Prod Store 1:1.
import type { Pool } from 'pg'

export const PERSONAS_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS persona_profiles (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9_-]{1,63}$'),
    scope TEXT NOT NULL CHECK (scope IN ('platform', 'account', 'project')),
    subject TEXT,
    project_id TEXT,
    vertical TEXT NOT NULL DEFAULT 'general'
      CHECK (vertical IN ('doc', 'finance', 'legal', 'general')),
    display_name TEXT NOT NULL CHECK (length(btrim(display_name)) BETWEEN 1 AND 120),
    summary TEXT NOT NULL DEFAULT '' CHECK (length(summary) <= 400),
    tags TEXT[] NOT NULL DEFAULT '{}'::text[],
    parent_persona_id TEXT REFERENCES persona_profiles(id) ON DELETE SET NULL,
    parent_version INTEGER CHECK (parent_version IS NULL OR parent_version >= 1),
    active_version INTEGER NOT NULL DEFAULT 1 CHECK (active_version >= 1),
    latest_version INTEGER NOT NULL DEFAULT 1 CHECK (latest_version >= 1),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    created_by TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT date_trunc('milliseconds', NOW()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT date_trunc('milliseconds', NOW()),
    CHECK (
      (scope = 'platform' AND subject IS NULL AND project_id IS NULL) OR
      (scope = 'account'  AND subject IS NOT NULL AND project_id IS NULL) OR
      (scope = 'project'  AND subject IS NOT NULL AND project_id IS NOT NULL)
    ),
    CHECK (active_version <= latest_version)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_persona_profiles_unique_slug
     ON persona_profiles (scope, COALESCE(subject, ''), COALESCE(project_id, ''), slug)`,
  `CREATE INDEX IF NOT EXISTS idx_persona_profiles_scope_vertical
     ON persona_profiles (scope, vertical, status, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_persona_profiles_subject_updated
     ON persona_profiles (subject, status, updated_at DESC) WHERE subject IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_persona_profiles_tags_gin
     ON persona_profiles USING GIN (tags)`,

  `CREATE TABLE IF NOT EXISTS persona_versions (
    id TEXT PRIMARY KEY,
    persona_id TEXT NOT NULL REFERENCES persona_profiles(id) ON DELETE CASCADE,
    version INTEGER NOT NULL CHECK (version >= 1),
    body_md TEXT NOT NULL CHECK (length(body_md) BETWEEN 1 AND 32000),
    sha256 TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    change_summary TEXT NOT NULL DEFAULT '' CHECK (length(change_summary) <= 400),
    provenance_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    scrub_applied BOOLEAN NOT NULL DEFAULT FALSE,
    created_by TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT date_trunc('milliseconds', NOW()),
    UNIQUE (persona_id, version)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_persona_versions_persona_ver
     ON persona_versions (persona_id, version DESC)`,

  `CREATE TABLE IF NOT EXISTS persona_proposals (
    id TEXT PRIMARY KEY,
    persona_id TEXT NOT NULL REFERENCES persona_profiles(id) ON DELETE CASCADE,
    base_version INTEGER NOT NULL CHECK (base_version >= 1),
    proposed_body_md TEXT NOT NULL CHECK (length(proposed_body_md) BETWEEN 1 AND 32000),
    sha256 TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    change_summary TEXT NOT NULL CHECK (length(btrim(change_summary)) BETWEEN 1 AND 400),
    provenance_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    submitted_by_role TEXT NOT NULL CHECK (submitted_by_role IN ('customer', 'agent', 'operator', 'platform_agent')),
    submitted_by_id TEXT NOT NULL,
    submitted_subject TEXT,
    reviewed_by TEXT,
    review_note TEXT CHECK (review_note IS NULL OR length(review_note) <= 500),
    promoted_version INTEGER CHECK (promoted_version IS NULL OR promoted_version >= 1),
    scrub_applied BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT date_trunc('milliseconds', NOW()),
    reviewed_at TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS idx_persona_proposals_status_created
     ON persona_proposals (status, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_persona_proposals_persona_status
     ON persona_proposals (persona_id, status, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS persona_bindings (
    id TEXT PRIMARY KEY,
    subject TEXT NOT NULL,
    target_type TEXT NOT NULL CHECK (target_type IN ('account', 'contact', 'thread', 'project')),
    target_id TEXT NOT NULL CHECK (length(btrim(target_id)) BETWEEN 1 AND 256),
    relation TEXT NOT NULL DEFAULT 'primary_reviewer'
      CHECK (relation IN ('primary_reviewer', 'secondary_reviewer', 'audience', 'challenger', 'counterparty', 'owner_pref')),
    persona_id TEXT NOT NULL REFERENCES persona_profiles(id) ON DELETE CASCADE,
    pinned_version INTEGER CHECK (pinned_version IS NULL OR pinned_version >= 1),
    note TEXT CHECK (note IS NULL OR length(note) <= 300),
    created_by TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT date_trunc('milliseconds', NOW()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT date_trunc('milliseconds', NOW()),
    UNIQUE (subject, target_type, target_id, relation, persona_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_persona_bindings_target
     ON persona_bindings (subject, target_type, target_id, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_persona_bindings_persona
     ON persona_bindings (persona_id, subject)`,
]

const bootstrappedPersonaPools = new WeakMap<Pool, Promise<void>>()

export function ensurePersonasSchema(pool: Pool): Promise<void> {
  let promise = bootstrappedPersonaPools.get(pool)
  if (!promise) {
    promise = (async () => {
      for (const sql of PERSONAS_SCHEMA_STATEMENTS) {
        await pool.query(sql)
      }
    })().catch((err) => {
      bootstrappedPersonaPools.delete(pool)
      throw err
    })
    bootstrappedPersonaPools.set(pool, promise)
  }
  return promise
}
