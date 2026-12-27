// Additive PostgreSQL 15+ & PGlite dual-compatible DDL for Async Office Document Render & Visual Verify jobs.
import type { Pool } from 'pg'

export const OFFICE_VERIFY_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS office_verify_jobs (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    owner_subject TEXT NOT NULL,
    file_id TEXT NOT NULL,
    file_path TEXT NOT NULL,
    file_sha256 TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued'
      CHECK (status IN ('queued', 'running', 'completed', 'failed')),
    notify_on_complete BOOLEAN NOT NULL DEFAULT TRUE,
    idempotency_key TEXT,
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    locked_by TEXT,
    locked_at TIMESTAMPTZ,
    metrics_json JSONB,
    error_code TEXT,
    error_message TEXT,
    mesh_signal_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ,
    UNIQUE (project_id, idempotency_key)
  )`,

  `CREATE INDEX IF NOT EXISTS idx_office_verify_jobs_worker_queue
     ON office_verify_jobs (status, created_at ASC, id ASC)
     WHERE status IN ('queued', 'running')`,

  `CREATE INDEX IF NOT EXISTS idx_office_verify_jobs_project_created
     ON office_verify_jobs (project_id, created_at DESC, id DESC)`,

  `CREATE INDEX IF NOT EXISTS idx_office_verify_jobs_project_sha_completed
     ON office_verify_jobs (project_id, file_sha256, completed_at DESC)
     WHERE status = 'completed' AND completed_at IS NOT NULL`,
]

const ensuredOfficeVerifyPools = new WeakMap<Pool, Promise<void>>()

export function ensureOfficeVerifySchema(pool: Pool): Promise<void> {
  let pending = ensuredOfficeVerifyPools.get(pool)
  if (!pending) {
    pending = (async () => {
      for (const sql of OFFICE_VERIFY_SCHEMA_STATEMENTS) {
        await pool.query(sql)
      }
    })().catch((err) => {
      ensuredOfficeVerifyPools.delete(pool)
      throw err
    })
    ensuredOfficeVerifyPools.set(pool, pending)
  }
  return pending
}
