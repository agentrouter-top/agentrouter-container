// Additive zero-downtime DDL for Configurable Multi-Lane Quota Substrate & Dual-Pool Frontdesk Reserve.
// Every statement is idempotent metadata-only DDL (PostgreSQL 11+ & PGlite compatible).

export const DUAL_POOL_SCHEMA_STATEMENTS: string[] = [
  // Tier 1 extensible account/org lane quota policy override (nullable; zero overhead when NULL)
  `ALTER TABLE billing_accounts ADD COLUMN IF NOT EXISTS lane_quota_override JSONB`,

  // Per-lane usage attribution & worker overrun isolation on projects
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS usage_frontdesk_billable_tokens BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS usage_worker_billable_tokens BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS usage_frontdesk_credits_charged BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS usage_worker_credits_charged BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS usage_by_lane JSONB NOT NULL DEFAULT '{}'::jsonb`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS worker_arrears_credits BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS worker_quota_paused_at TIMESTAMPTZ`,

  `CREATE INDEX IF NOT EXISTS idx_projects_billing_account_worker_reconcile
     ON projects (billing_account_id, updated_at DESC)
     WHERE worker_arrears_credits > 0 OR worker_quota_paused_at IS NOT NULL`,

  // Atomic in-flight gated-lane soft-leases (zero mutation to credit_accounts or credit_ledger!)
  `CREATE TABLE IF NOT EXISTS worker_dispatch_leases (
    id TEXT PRIMARY KEY,
    wallet_subject TEXT NOT NULL,
    billing_account_id TEXT NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    dispatch_id TEXT NOT NULL,
    lane TEXT NOT NULL DEFAULT 'worker',
    wave_id TEXT,
    specialist_role TEXT,
    pool_source TEXT NOT NULL DEFAULT 'wallet'
      CHECK (pool_source IN ('monthly_pass', 'project_included', 'wallet', 'free_pilot')),
    reserved_credits BIGINT NOT NULL DEFAULT 0 CHECK (reserved_credits >= 0),
    reserved_tokens BIGINT NOT NULL DEFAULT 0 CHECK (reserved_tokens >= 0),
    status TEXT NOT NULL DEFAULT 'active'
      CHECK (status IN ('active', 'settled', 'released', 'expired')),
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (project_id, dispatch_id)
  )`,

  `CREATE INDEX IF NOT EXISTS idx_worker_dispatch_leases_wallet_active
     ON worker_dispatch_leases (wallet_subject, expires_at)
     WHERE status = 'active'`,

  `CREATE INDEX IF NOT EXISTS idx_worker_dispatch_leases_project_active
     ON worker_dispatch_leases (project_id, expires_at)
     WHERE status = 'active'`,
]
