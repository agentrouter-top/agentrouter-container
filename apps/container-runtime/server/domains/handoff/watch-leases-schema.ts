// Bucket 4 PR 1: PostgreSQL + PGlite compatible schema for Multi-Host Watch Workers
// (`watch_workers`) and Monotonic Fencing Project Leases (`project_watch_leases`).
// Fully idempotent DDL; existing `bridge_executors` and `projects` columns remain dual-written.

export const WATCH_LEASES_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS watch_workers (
    worker_id            TEXT PRIMARY KEY,
    agent_id             TEXT NOT NULL DEFAULT '',
    host_os              TEXT NOT NULL DEFAULT 'unknown',
    auth_mode            TEXT NOT NULL DEFAULT 'keyring'
                           CHECK (auth_mode IN ('keyring', 'adc_payg', 'api_key')),
    account_fingerprint  TEXT,
    status               TEXT NOT NULL DEFAULT 'online'
                           CHECK (status IN ('online', 'draining', 'cooldown', 'offline')),
    draining             BOOLEAN NOT NULL DEFAULT FALSE,
    active_projects      INTEGER NOT NULL DEFAULT 0 CHECK (active_projects >= 0),
    active_runs          INTEGER NOT NULL DEFAULT 0 CHECK (active_runs >= 0),
    max_concurrency      INTEGER NOT NULL DEFAULT 3 CHECK (max_concurrency >= 1),
    max_concurrent       INTEGER NOT NULL DEFAULT 3 CHECK (max_concurrent >= 1),
    quota_headroom_pct   SMALLINT NOT NULL DEFAULT 100 CHECK (quota_headroom_pct BETWEEN 0 AND 100),
    quota_5h_used_pct    SMALLINT CHECK (quota_5h_used_pct BETWEEN 0 AND 100),
    quota_source         TEXT NOT NULL DEFAULT 'unknown'
                           CHECK (quota_source IN ('agy_usage', 'soft_5h', 'rate_limit_429', 'unknown')),
    quota_reset_at       TIMESTAMPTZ,
    cooldown_until       TIMESTAMPTZ,
    capabilities         JSONB NOT NULL DEFAULT '{}'::jsonb,
    metadata_json        JSONB NOT NULL DEFAULT '{}'::jsonb,
    last_heartbeat_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE watch_workers ADD COLUMN IF NOT EXISTS draining BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE watch_workers ADD COLUMN IF NOT EXISTS active_projects INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE watch_workers ADD COLUMN IF NOT EXISTS max_concurrency INTEGER NOT NULL DEFAULT 3`,
  `ALTER TABLE watch_workers ADD COLUMN IF NOT EXISTS metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb`,
  `CREATE INDEX IF NOT EXISTS idx_watch_workers_routing
     ON watch_workers (status, quota_headroom_pct DESC, last_heartbeat_at DESC)`,

  `CREATE TABLE IF NOT EXISTS project_watch_leases (
    project_id                TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    worker_id                 TEXT REFERENCES watch_workers(worker_id) ON DELETE SET NULL,
    holder_worker_id          TEXT REFERENCES watch_workers(worker_id) ON DELETE SET NULL,
    holder_agent_id           TEXT,
    lease_epoch               BIGINT NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),
    status                    TEXT NOT NULL DEFAULT 'released'
                                CHECK (status IN ('active', 'draining', 'released')),
    lease_ttl_seconds         INTEGER NOT NULL DEFAULT 90 CHECK (lease_ttl_seconds BETWEEN 15 AND 3600),
    acquired_at               TIMESTAMPTZ,
    renewed_at                TIMESTAMPTZ,
    heartbeat_at              TIMESTAMPTZ,
    expires_at                TIMESTAMPTZ,
    lease_expires_at          TIMESTAMPTZ,
    handover_target_worker_id TEXT REFERENCES watch_workers(worker_id) ON DELETE SET NULL,
    metadata_json             JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE project_watch_leases ADD COLUMN IF NOT EXISTS worker_id TEXT REFERENCES watch_workers(worker_id) ON DELETE SET NULL`,
  `ALTER TABLE project_watch_leases ADD COLUMN IF NOT EXISTS renewed_at TIMESTAMPTZ`,
  `ALTER TABLE project_watch_leases ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ`,
  `ALTER TABLE project_watch_leases ADD COLUMN IF NOT EXISTS metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb`,
  `CREATE INDEX IF NOT EXISTS idx_project_watch_leases_expiry
     ON project_watch_leases (status, lease_expires_at) WHERE status = 'active'`,
]
