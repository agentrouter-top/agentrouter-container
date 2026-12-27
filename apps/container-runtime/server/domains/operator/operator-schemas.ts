// Additive, idempotent DDL for Substrate Operator Control Plane v1:
//   - operator_audit_logs (strictly append-only immutable audit ledger)
//   - tenant_operator_overrides (hot-tunable per-subject overrides)
//   - billing_accounts.lane_quota_override (shared SSOT column with PR #94)
//   - access_gate_events (bounded, zero-PII 402/403/429/503 rejection telemetry)
//   - bridge_executors.{pid, runner, bridge_version} (additive heartbeat metadata)
//   - idx_project_events_project_role_seq (O(1) lastCustomerAt/lastAgentAt lookup)

export const OPERATOR_CONTROL_PLANE_SCHEMA_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS operator_audit_logs (
    seq BIGSERIAL PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    schema_version TEXT NOT NULL DEFAULT 'v1',
    container_id TEXT NOT NULL,
    actor TEXT NOT NULL,
    actor_kind TEXT NOT NULL CHECK (actor_kind IN ('operator_token', 'operator_session', 'legacy_concierge')),
    action TEXT NOT NULL CHECK (action IN (
      'credits.grant',
      'credits.adjust',
      'user.overrides.patch',
      'project.control',
      'pulse.control'
    )),
    target_type TEXT NOT NULL CHECK (target_type IN ('user', 'billing_account', 'project', 'pulse')),
    target_id TEXT NOT NULL,
    before_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    after_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    reason TEXT NOT NULL CHECK (length(trim(reason)) > 0 AND length(reason) <= 500),
    idempotency_key TEXT,
    request_hash TEXT,
    response_json JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,

  `CREATE INDEX IF NOT EXISTS idx_operator_audit_logs_target_seq
     ON operator_audit_logs (target_type, target_id, seq DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_operator_audit_logs_action_seq
     ON operator_audit_logs (action, seq DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_operator_audit_logs_actor_seq
     ON operator_audit_logs (actor, seq DESC)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_operator_audit_logs_idem
     ON operator_audit_logs (action, target_type, target_id, idempotency_key)
     WHERE idempotency_key IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_operator_audit_logs_credit_idem
     ON operator_audit_logs (target_type, target_id, idempotency_key)
     WHERE idempotency_key IS NOT NULL AND action IN ('credits.grant', 'credits.adjust')`,

  `CREATE TABLE IF NOT EXISTS tenant_operator_overrides (
    subject TEXT PRIMARY KEY,
    max_active_projects INTEGER CHECK (max_active_projects IS NULL OR max_active_projects >= 0),
    daily_token_cap_exempt BOOLEAN,
    auto_release BOOLEAN,
    updated_by TEXT NOT NULL,
    updated_reason TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,

  `ALTER TABLE billing_accounts ADD COLUMN IF NOT EXISTS lane_quota_override JSONB`,

  `CREATE TABLE IF NOT EXISTS access_gate_events (
    id BIGSERIAL PRIMARY KEY,
    container_id TEXT NOT NULL,
    subject TEXT NOT NULL,
    project_id TEXT,
    code TEXT NOT NULL,
    http_status SMALLINT NOT NULL CHECK (http_status IN (402, 403, 429, 503)),
    scope TEXT,
    current_value BIGINT,
    limit_value BIGINT,
    reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,

  `CREATE INDEX IF NOT EXISTS idx_access_gate_events_subject_created
     ON access_gate_events (subject, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_access_gate_events_created_status
     ON access_gate_events (created_at DESC, http_status)`,

  `ALTER TABLE bridge_executors ADD COLUMN IF NOT EXISTS pid INTEGER CHECK (pid IS NULL OR pid > 0)`,
  `ALTER TABLE bridge_executors ADD COLUMN IF NOT EXISTS runner TEXT`,
  `ALTER TABLE bridge_executors ADD COLUMN IF NOT EXISTS bridge_version TEXT`,

  `CREATE INDEX IF NOT EXISTS idx_project_events_project_role_seq
     ON project_events (project_id, actor_role, seq DESC)`,

  `ALTER TABLE operator_audit_logs DROP CONSTRAINT IF EXISTS operator_audit_logs_action_check`,
  `ALTER TABLE operator_audit_logs ADD CONSTRAINT operator_audit_logs_action_check
     CHECK (action IN ('credits.grant', 'credits.adjust', 'user.overrides.patch', 'project.control', 'pulse.control'))`,
  `ALTER TABLE operator_audit_logs DROP CONSTRAINT IF EXISTS operator_audit_logs_target_type_check`,
  `ALTER TABLE operator_audit_logs ADD CONSTRAINT operator_audit_logs_target_type_check
     CHECK (target_type IN ('user', 'billing_account', 'project', 'pulse'))`,
]
