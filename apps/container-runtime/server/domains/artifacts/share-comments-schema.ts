// Isolated idempotent DDL for Preview/Share Public Feedback Inbox (`share_feedback_comments`
// & `project_preview_feedback_settings`). Zero edits to `server/db.ts`.
// Uses `pg_advisory_xact_lock` + `to_regclass` steady-state DDL skip for cold-boot safety.
import type { Pool } from 'pg'
import { withTransaction } from '../../db.ts'

export const SHARE_COMMENTS_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS share_feedback_comments (
    id TEXT PRIMARY KEY,
    share_id TEXT NOT NULL REFERENCES artifact_share_links(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    artifact_id TEXT REFERENCES project_artifacts(id) ON DELETE SET NULL,
    author_label TEXT NOT NULL,
    body TEXT NOT NULL,
    target_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    status TEXT NOT NULL DEFAULT 'open'
      CHECK (status IN ('open', 'resolved', 'dismissed')),
    signal_id TEXT,
    scrub_applied BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    resolved_at TIMESTAMPTZ
  )`,

  `CREATE INDEX IF NOT EXISTS idx_share_feedback_comments_share_created
     ON share_feedback_comments (share_id, created_at ASC)`,

  `CREATE INDEX IF NOT EXISTS idx_share_feedback_comments_project_status_created
     ON share_feedback_comments (project_id, status, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS project_preview_feedback_settings (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    wakeup_policy TEXT NOT NULL DEFAULT 'passive_index'
      CHECK (wakeup_policy IN ('passive_index', 'when_idle')),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
]

const initializedPools = new WeakMap<Pool, Promise<void>>()

export function ensureShareCommentsSchema(pool: Pool): Promise<void> {
  const existing = initializedPools.get(pool)
  if (existing) return existing

  const promise = withTransaction(pool, async (client) => {
    const check = await client.query(
      `SELECT
         to_regclass('public.share_feedback_comments') AS comments_tbl,
         to_regclass('public.project_preview_feedback_settings') AS settings_tbl`,
    )
    if (check.rows[0]?.comments_tbl && check.rows[0]?.settings_tbl) {
      return
    }
    await client.query(`SELECT pg_advisory_xact_lock($1::int, $2::int)`, [0x61727368, 0x636d7473])
    for (const sql of SHARE_COMMENTS_SCHEMA_STATEMENTS) {
      await client.query(sql)
    }
  }).catch((err) => {
    initializedPools.delete(pool)
    throw err
  })

  initializedPools.set(pool, promise)
  return promise
}
