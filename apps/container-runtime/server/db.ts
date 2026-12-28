import { Pool, type PoolClient } from 'pg'
import { seedDay1ReleasesWithQueryable, seededReleasePools } from './domains/releases/releases-seed.ts'
import { DUAL_POOL_SCHEMA_STATEMENTS } from './domains/billing/dual-pool-schemas.ts'
import { UNIFIED_PLAN_SCHEMA_STATEMENTS } from './domains/billing/unified-plan-schemas.ts'
import { ARTIFACTS_SCHEMA_STATEMENTS } from './domains/artifacts/artifacts-schema.ts'
import { EXTERNAL_INGEST_SCHEMA_STATEMENTS } from './domains/external-ingest/external-ingest-schema.ts'
import { AGENT_IM_FRIEND_SCHEMA_STATEMENTS } from './domains/im/im-friend-schema.ts'
import { AGENT_IM_SCHEMA_STATEMENTS } from './domains/im/im-schema.ts'
import { MEETINGS_SCHEMA_STATEMENTS } from './domains/meetings/meetings-schema.ts'
import { OFFICE_VERIFY_SCHEMA_STATEMENTS } from './domains/office-verify/office-verify-schema.ts'
import { OPERATOR_CONTROL_PLANE_SCHEMA_STATEMENTS } from './domains/operator/operator-schemas.ts'
import { PERSONAS_SCHEMA_STATEMENTS } from './domains/personas/personas-schema.ts'
import { seedPlatformPersonasWithQueryable } from './domains/personas/personas-seed.ts'
import { AGENT_PULSE_SCHEMA_STATEMENTS } from './domains/pulse/pulse-schema.ts'
import { AGENT_MESH_SCHEMA_STATEMENTS } from './domains/signals/agent-mesh-schema.ts'
import { TREE_CRUD_SCHEMA_STATEMENTS } from './domains/spaces/tree-crud-schemas.ts'
import { WATCH_LEASES_SCHEMA_STATEMENTS } from './domains/handoff/watch-leases-schema.ts'

export function createDatabasePool(databaseUrl: string): Pool {
  const envMax = Number(process.env.PG_POOL_MAX)
  const max = Number.isInteger(envMax) && envMax > 0 ? envMax : 16
  return new Pool({
    connectionString: databaseUrl,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  })
}

const SCHEMA_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS container_config (
    id TEXT PRIMARY KEY,
    version TEXT NOT NULL,
    definition JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,

  `CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    container_id TEXT NOT NULL,
    subject TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    current_stage_id TEXT,
    intake_data JSONB NOT NULL DEFAULT '{}'::jsonb,
    mounted_vault_profile_id TEXT,
    claimed_by TEXT,
    lease_expires_at TIMESTAMPTZ,
    active_hold_id TEXT,
    last_event_seq BIGINT NOT NULL DEFAULT 0,
    archived_at TIMESTAMPTZ,
    purged_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_projects_subject_created ON projects (subject, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_projects_status_created ON projects (status, created_at DESC)`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ`,
  `CREATE INDEX IF NOT EXISTS idx_projects_subject_active_unarchived ON projects (subject, updated_at DESC) WHERE purged_at IS NULL AND archived_at IS NULL`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS workflow_mode TEXT NOT NULL DEFAULT 'direct'`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS collaboration_mode TEXT NOT NULL DEFAULT 'autonomous'`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS delivery_release_mode TEXT NOT NULL DEFAULT 'auto'`,
  `CREATE INDEX IF NOT EXISTS idx_projects_subject_updated_active ON projects (subject, updated_at DESC) WHERE purged_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_projects_updated_active ON projects (updated_at DESC) WHERE purged_at IS NULL`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'unpaid'`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS upload_unlocked BOOLEAN NOT NULL DEFAULT TRUE`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS studio_status JSONB`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS quota_status TEXT NOT NULL DEFAULT 'normal'`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS usage_input_tokens BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS usage_cache_read_tokens BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS usage_output_tokens BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS usage_billable_tokens BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS usage_turn_count INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS bonus_tokens BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS overage_units_billed INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS overage_credits_charged BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS usage_warned_at TIMESTAMPTZ`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS usage_overage_started_at TIMESTAMPTZ`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS usage_blocked_at TIMESTAMPTZ`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS usage_updated_at TIMESTAMPTZ`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS billing_account_id TEXT`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS usage_monthly_pass_tokens BIGINT NOT NULL DEFAULT 0`,
  `CREATE INDEX IF NOT EXISTS idx_projects_subject_quota_blocked
     ON projects (subject, updated_at DESC)
     WHERE quota_status = 'blocked_insufficient_credits'`,
  `CREATE INDEX IF NOT EXISTS idx_projects_billing_account_blocked
     ON projects (billing_account_id, updated_at DESC)
     WHERE quota_status IN ('blocked_insufficient_credits', 'blocked_member_limit')`,

  `CREATE TABLE IF NOT EXISTS project_usage_conversations (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    conversation_id TEXT NOT NULL,
    lane TEXT,
    last_step_index INTEGER NOT NULL DEFAULT -1,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (project_id, conversation_id)
  )`,

  `CREATE TABLE IF NOT EXISTS project_usage_reports (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    subject TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    lane TEXT,
    runner TEXT,
    model TEXT,
    conversation_id TEXT,
    step_from INTEGER,
    step_to INTEGER,
    applied_steps INTEGER NOT NULL DEFAULT 0,
    input_tokens BIGINT NOT NULL DEFAULT 0,
    cache_read_tokens BIGINT NOT NULL DEFAULT 0,
    output_tokens BIGINT NOT NULL DEFAULT 0,
    billable_tokens BIGINT NOT NULL DEFAULT 0,
    turn_count INTEGER NOT NULL DEFAULT 0,
    charged_credits BIGINT NOT NULL DEFAULT 0,
    ledger_entry_id TEXT,
    quota_status_after TEXT NOT NULL,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (project_id, idempotency_key)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_project_usage_reports_project_created
     ON project_usage_reports (project_id, created_at DESC)`,
  `ALTER TABLE project_usage_reports ADD COLUMN IF NOT EXISTS billing_account_id TEXT`,
  `ALTER TABLE project_usage_reports ADD COLUMN IF NOT EXISTS actor_subject TEXT`,
  `ALTER TABLE project_usage_reports ADD COLUMN IF NOT EXISTS monthly_pass_tokens_delta BIGINT NOT NULL DEFAULT 0`,
  `CREATE INDEX IF NOT EXISTS idx_project_usage_reports_billing_actor
     ON project_usage_reports (billing_account_id, actor_subject, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS project_events (
    seq BIGSERIAL PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    actor_role TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    actor_name TEXT,
    actor_meta JSONB NOT NULL DEFAULT '{}'::jsonb,
    payload JSONB NOT NULL,
    card_id TEXT,
    card_status TEXT,
    idempotency_key TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE project_events ADD COLUMN IF NOT EXISTS actor_meta JSONB NOT NULL DEFAULT '{}'::jsonb`,
  `CREATE INDEX IF NOT EXISTS idx_project_events_project_seq ON project_events (project_id, seq ASC)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_project_events_idempotency
     ON project_events (project_id, idempotency_key)
     WHERE idempotency_key IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_project_events_card
     ON project_events (project_id, card_id)
     WHERE card_id IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS sandbox_files (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    subject TEXT NOT NULL,
    area TEXT NOT NULL,
    path TEXT NOT NULL,
    filename TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    bytes BIGINT NOT NULL,
    sha256 TEXT NOT NULL,
    version TEXT,
    uploaded_by TEXT NOT NULL,
    storage_rel_path TEXT NOT NULL,
    purged_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE sandbox_files ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`,
  `ALTER TABLE sandbox_files ADD COLUMN IF NOT EXISTS original_relative_path TEXT`,
  `CREATE INDEX IF NOT EXISTS idx_sandbox_files_project ON sandbox_files (project_id, created_at ASC)`,
  ...TREE_CRUD_SCHEMA_STATEMENTS,
  ...ARTIFACTS_SCHEMA_STATEMENTS,

  `CREATE TABLE IF NOT EXISTS project_annotations (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    target_kind TEXT NOT NULL CHECK (target_kind IN ('file', 'space_file', 'timeline_event')),
    target_id TEXT NOT NULL,
    anchor_json JSONB NOT NULL,
    preset_id TEXT NOT NULL,
    preset_label TEXT NOT NULL,
    intent TEXT NOT NULL,
    comment TEXT,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'triaged', 'in_progress', 'resolved', 'dismissed')),
    batch_id TEXT,
    triage_decision TEXT CHECK (triage_decision IN ('clarify', 'batch', 'parallel_dispatch', 'auto_ack')),
    specialist_role TEXT,
    created_by_role TEXT NOT NULL,
    created_by_id TEXT NOT NULL,
    created_by_name TEXT,
    event_seq BIGINT NOT NULL DEFAULT 0,
    resolution_seq BIGINT,
    resolution_note TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_project_annotations_project_status
     ON project_annotations (project_id, status, created_at ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_project_annotations_target
     ON project_annotations (project_id, target_kind, target_id, created_at ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_project_annotations_batch
     ON project_annotations (project_id, batch_id) WHERE batch_id IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS space_files (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL CHECK (scope IN ('shared_studio', 'shared_customer')),
    owner_subject TEXT,
    path TEXT NOT NULL,
    filename TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0),
    sha256 TEXT NOT NULL,
    storage_rel_path TEXT NOT NULL,
    uploaded_by TEXT NOT NULL CHECK (uploaded_by IN ('customer', 'agent', 'admin')),
    description TEXT,
    tags JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (
      (scope = 'shared_studio' AND owner_subject IS NULL) OR
      (scope = 'shared_customer' AND owner_subject IS NOT NULL)
    )
  )`,
  `CREATE INDEX IF NOT EXISTS idx_space_files_scope_owner_updated
     ON space_files (scope, owner_subject, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_space_files_dedup
     ON space_files (scope, owner_subject, sha256, filename)`,

  `CREATE TABLE IF NOT EXISTS vault_profiles (
    id TEXT PRIMARY KEY,
    subject TEXT NOT NULL,
    container_id TEXT,
    profile_type TEXT NOT NULL DEFAULT 'default',
    name TEXT NOT NULL,
    description TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_vault_profiles_subject ON vault_profiles (subject, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS vault_items (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL REFERENCES vault_profiles(id) ON DELETE CASCADE,
    subject TEXT NOT NULL,
    category TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT,
    content JSONB NOT NULL DEFAULT '{}'::jsonb,
    file_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
    tags JSONB NOT NULL DEFAULT '[]'::jsonb,
    verified BOOLEAN NOT NULL DEFAULT TRUE,
    expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_vault_items_profile ON vault_items (profile_id, created_at ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_vault_items_subject ON vault_items (subject, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS credit_accounts (
    subject TEXT PRIMARY KEY,
    balance_credits BIGINT NOT NULL DEFAULT 0 CHECK (balance_credits >= 0),
    held_credits BIGINT NOT NULL DEFAULT 0 CHECK (held_credits >= 0),
    currency TEXT NOT NULL DEFAULT 'CNY',
    credits_per_yuan INTEGER NOT NULL DEFAULT 100,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,

  `CREATE TABLE IF NOT EXISTS credit_holds (
    id TEXT PRIMARY KEY,
    subject TEXT NOT NULL REFERENCES credit_accounts(subject),
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    card_id TEXT,
    amount_credits BIGINT NOT NULL CHECK (amount_credits > 0),
    status TEXT NOT NULL CHECK (status IN ('held', 'settled', 'released')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    resolved_at TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS idx_credit_holds_subject ON credit_holds (subject, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_credit_holds_project ON credit_holds (project_id, status)`,

  `CREATE TABLE IF NOT EXISTS credit_ledger (
    id TEXT PRIMARY KEY,
    subject TEXT NOT NULL REFERENCES credit_accounts(subject),
    type TEXT NOT NULL CHECK (type IN ('grant', 'topup', 'hold', 'settle', 'release', 'charge', 'subscription')),
    amount_credits BIGINT NOT NULL CHECK (amount_credits > 0),
    balance_after BIGINT NOT NULL CHECK (balance_after >= 0),
    held_after BIGINT NOT NULL CHECK (held_after >= 0),
    project_id TEXT,
    hold_id TEXT,
    idempotency_key TEXT NOT NULL,
    reason TEXT NOT NULL,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (subject, idempotency_key)
  )`,
  `ALTER TABLE credit_ledger DROP CONSTRAINT IF EXISTS credit_ledger_type_check`,
  `ALTER TABLE credit_ledger
     ADD CONSTRAINT credit_ledger_type_check
     CHECK (type IN ('grant', 'topup', 'hold', 'settle', 'release', 'charge', 'subscription'))`,
  `ALTER TABLE credit_ledger DROP CONSTRAINT IF EXISTS credit_ledger_idempotency_key_key`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_credit_ledger_subject_idempotency
     ON credit_ledger (subject, idempotency_key)`,
  `CREATE INDEX IF NOT EXISTS idx_credit_ledger_subject ON credit_ledger (subject, created_at ASC)`,

  `CREATE TABLE IF NOT EXISTS billing_accounts (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL CHECK (type IN ('personal', 'organization')),
    name TEXT NOT NULL,
    owner_subject TEXT NOT NULL,
    wallet_subject TEXT NOT NULL UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_billing_accounts_owner ON billing_accounts (owner_subject, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS billing_account_members (
    billing_account_id TEXT NOT NULL REFERENCES billing_accounts(id) ON DELETE CASCADE,
    subject TEXT NOT NULL,
    display_name TEXT,
    role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
    monthly_token_limit BIGINT CHECK (monthly_token_limit IS NULL OR monthly_token_limit >= 0),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (billing_account_id, subject)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_billing_account_members_subject
     ON billing_account_members (subject, status)`,

  `CREATE TABLE IF NOT EXISTS user_billing_context (
    subject TEXT PRIMARY KEY,
    active_billing_account_id TEXT NOT NULL REFERENCES billing_accounts(id) ON DELETE CASCADE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,

  `CREATE TABLE IF NOT EXISTS billing_subscriptions (
    id TEXT PRIMARY KEY,
    billing_account_id TEXT NOT NULL REFERENCES billing_accounts(id) ON DELETE CASCADE,
    plan_id TEXT NOT NULL,
    plan_label TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'expired', 'cancelled')),
    monthly_tokens_total BIGINT NOT NULL CHECK (monthly_tokens_total > 0),
    monthly_tokens_used BIGINT NOT NULL DEFAULT 0 CHECK (monthly_tokens_used >= 0),
    price_credits BIGINT NOT NULL DEFAULT 0 CHECK (price_credits >= 0),
    period_start TIMESTAMPTZ NOT NULL,
    period_end TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_billing_subscriptions_account_active
     ON billing_subscriptions (billing_account_id, status, period_end DESC)`,

  `CREATE TABLE IF NOT EXISTS billing_member_period_usage (
    billing_account_id TEXT NOT NULL REFERENCES billing_accounts(id) ON DELETE CASCADE,
    subject TEXT NOT NULL,
    period_key TEXT NOT NULL,
    billable_tokens BIGINT NOT NULL DEFAULT 0 CHECK (billable_tokens >= 0),
    overage_credits_charged BIGINT NOT NULL DEFAULT 0 CHECK (overage_credits_charged >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (billing_account_id, subject, period_key)
  )`,

  `CREATE TABLE IF NOT EXISTS customer_accounts (
    subject TEXT PRIMARY KEY,
    username TEXT UNIQUE NOT NULL,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_customer_accounts_subject ON customer_accounts (subject)`,

  `CREATE TABLE IF NOT EXISTS topup_orders (
    id TEXT PRIMARY KEY,
    subject TEXT NOT NULL,
    out_trade_no TEXT UNIQUE NOT NULL,
    amount_credits BIGINT NOT NULL CHECK (amount_credits > 0),
    amount_fen BIGINT NOT NULL CHECK (amount_fen > 0),
    status TEXT NOT NULL CHECK (status IN ('pending', 'paid', 'failed')),
    desk_url TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    paid_at TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS idx_topup_orders_subject ON topup_orders (subject, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS telemetry_outbox (
    id BIGSERIAL PRIMARY KEY,
    idempotency_key TEXT NOT NULL UNIQUE,
    occurred_at TIMESTAMPTZ NOT NULL,
    event_type TEXT NOT NULL,
    external_order_id TEXT,
    payload JSONB NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    sent_at TIMESTAMPTZ,
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS telemetry_outbox_pending_idx
     ON telemetry_outbox (next_attempt_at, id) WHERE sent_at IS NULL`,

  `CREATE TABLE IF NOT EXISTS signal_deliveries (
    event_id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    source TEXT NOT NULL,
    severity TEXT NOT NULL,
    subject TEXT NOT NULL,
    dedupe_key TEXT NOT NULL,
    trace_id TEXT NOT NULL,
    occurred_at TIMESTAMPTZ NOT NULL,
    payload JSONB NOT NULL,
    case_id TEXT,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    outcome TEXT NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_signal_deliveries_dedupe ON signal_deliveries (dedupe_key, received_at DESC)`,

  `CREATE TABLE IF NOT EXISTS signal_cases (
    id TEXT PRIMARY KEY,
    container_id TEXT NOT NULL,
    dedupe_key TEXT NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    subject TEXT NOT NULL,
    source TEXT NOT NULL,
    latest_event_type TEXT NOT NULL,
    severity TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'mitigated', 'recovered_upstream', 'resolved', 'closed')),
    occurrence_count INTEGER NOT NULL DEFAULT 1 CHECK (occurrence_count >= 1),
    first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    cooldown_until TIMESTAMPTZ,
    latest_event_id TEXT NOT NULL,
    latest_trace_id TEXT NOT NULL,
    latest_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    timeline JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_signal_cases_active_dedupe
     ON signal_cases (container_id, dedupe_key)
     WHERE status IN ('open', 'mitigated')`,
  `CREATE INDEX IF NOT EXISTS idx_signal_cases_project ON signal_cases (project_id)`,

  `CREATE TABLE IF NOT EXISTS approval_callbacks (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    card_id TEXT NOT NULL,
    case_id TEXT,
    decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
    callback_mode TEXT NOT NULL CHECK (callback_mode IN ('none', 'webhook', 'store_operator')),
    callback_url TEXT,
    request_id TEXT NOT NULL,
    payload JSONB NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('skipped', 'pending', 'sent', 'failed', 'abandoned')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    http_status INTEGER,
    last_error TEXT,
    sent_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (project_id, card_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_approval_callbacks_pending
     ON approval_callbacks (next_attempt_at, id)
     WHERE status IN ('pending', 'failed')`,

  `CREATE TABLE IF NOT EXISTS ai_invite_codes (
    code TEXT PRIMARY KEY,
    max_uses INTEGER NOT NULL DEFAULT 100 CHECK (max_uses > 0),
    used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
    label TEXT,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,

  `CREATE TABLE IF NOT EXISTS ai_invite_redemptions (
    subject TEXT PRIMARY KEY,
    code TEXT NOT NULL REFERENCES ai_invite_codes(code) ON DELETE RESTRICT,
    redeemed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,

  `CREATE TABLE IF NOT EXISTS business_sync_state (
    id TEXT PRIMARY KEY,
    source_seq BIGINT NOT NULL DEFAULT 0,
    source_epoch TEXT NOT NULL,
    last_checksum TEXT,
    last_synced_at TIMESTAMPTZ,
    last_status INTEGER,
    last_error TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,

  `CREATE INDEX IF NOT EXISTS idx_project_usage_reports_created_subject
     ON project_usage_reports (created_at DESC, subject)`,

  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS traffic_bytes_in BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS traffic_bytes_out BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS usage_subagent_runs_count INTEGER NOT NULL DEFAULT 0`,

  `ALTER TABLE project_usage_conversations ADD COLUMN IF NOT EXISTS is_subagent BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE project_usage_conversations ADD COLUMN IF NOT EXISTS parent_conversation_id TEXT`,
  `ALTER TABLE project_usage_conversations ADD COLUMN IF NOT EXISTS role TEXT`,
  `ALTER TABLE project_usage_conversations ADD COLUMN IF NOT EXISTS type_name TEXT`,

  `ALTER TABLE project_usage_reports ADD COLUMN IF NOT EXISTS subagent_runs_count INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE project_usage_reports ADD COLUMN IF NOT EXISTS by_model JSONB NOT NULL DEFAULT '{}'::jsonb`,

  `CREATE TABLE IF NOT EXISTS project_traffic_daily (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    day_utc TEXT NOT NULL,
    subject TEXT NOT NULL,
    billing_account_id TEXT,
    bridge_events_bytes_in BIGINT NOT NULL DEFAULT 0 CHECK (bridge_events_bytes_in >= 0),
    bridge_events_bytes_out BIGINT NOT NULL DEFAULT 0 CHECK (bridge_events_bytes_out >= 0),
    file_bytes_in BIGINT NOT NULL DEFAULT 0 CHECK (file_bytes_in >= 0),
    file_bytes_out BIGINT NOT NULL DEFAULT 0 CHECK (file_bytes_out >= 0),
    traffic_bytes_in BIGINT NOT NULL DEFAULT 0 CHECK (traffic_bytes_in >= 0),
    traffic_bytes_out BIGINT NOT NULL DEFAULT 0 CHECK (traffic_bytes_out >= 0),
    subagent_runs_count INTEGER NOT NULL DEFAULT 0 CHECK (subagent_runs_count >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (project_id, day_utc)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_project_traffic_daily_day_project
     ON project_traffic_daily (day_utc DESC, project_id)`,
  `CREATE INDEX IF NOT EXISTS idx_project_traffic_daily_subject_day
     ON project_traffic_daily (subject, day_utc DESC)`,

  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS preferred_executor_id TEXT`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS last_executor_seen_at TIMESTAMPTZ`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS handoff_summary TEXT`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS handoff_summary_seq BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS session_epoch INTEGER NOT NULL DEFAULT 1`,

  `CREATE TABLE IF NOT EXISTS bridge_executors (
    executor_id TEXT PRIMARY KEY,
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    active_runs INTEGER NOT NULL DEFAULT 0 CHECK (active_runs >= 0),
    max_concurrent INTEGER NOT NULL DEFAULT 3 CHECK (max_concurrent >= 0),
    status TEXT NOT NULL DEFAULT 'online' CHECK (status IN ('online', 'draining', 'offline')),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_bridge_executors_last_seen
     ON bridge_executors (last_seen_at DESC)`,

  `CREATE TABLE IF NOT EXISTS platform_signals (
    seq BIGSERIAL PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    topic TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'medium'
      CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info')),
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'acked', 'resolved')),
    source TEXT NOT NULL,
    project_id TEXT,
    thread_id TEXT,
    subject TEXT,
    actor_role TEXT NOT NULL DEFAULT 'system'
      CHECK (actor_role IN ('customer', 'agent', 'operator', 'platform_agent', 'system')),
    actor_id TEXT,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    untrusted_telemetry BOOLEAN NOT NULL DEFAULT TRUE CHECK (untrusted_telemetry = TRUE),
    scrub_applied BOOLEAN NOT NULL DEFAULT FALSE,
    idempotency_key TEXT,
    acked_by TEXT,
    acked_at TIMESTAMPTZ,
    resolved_by TEXT,
    resolved_at TIMESTAMPTZ,
    ack_note TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_platform_signals_status_seq
     ON platform_signals (status, seq ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_platform_signals_topic_seq
     ON platform_signals (topic, seq ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_platform_signals_project_seq
     ON platform_signals (project_id, seq DESC) WHERE project_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_platform_signals_thread_seq
     ON platform_signals (thread_id, seq DESC) WHERE thread_id IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_signals_idem
     ON platform_signals (idempotency_key) WHERE idempotency_key IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS platform_threads (
    id TEXT PRIMARY KEY,
    subject TEXT NOT NULL,
    project_id TEXT,
    kind TEXT NOT NULL
      CHECK (kind IN ('feedback', 'rating', 'design_cocreate', 'support', 'iteration_request', 'outreach')),
    status TEXT NOT NULL DEFAULT 'open'
      CHECK (status IN ('open', 'awaiting_user', 'awaiting_platform', 'resolved', 'archived')),
    title TEXT NOT NULL,
    priority TEXT NOT NULL DEFAULT 'medium'
      CHECK (priority IN ('critical', 'high', 'medium', 'low')),
    unread_by_user_count INTEGER NOT NULL DEFAULT 0 CHECK (unread_by_user_count >= 0),
    unread_by_platform_count INTEGER NOT NULL DEFAULT 0 CHECK (unread_by_platform_count >= 0),
    last_message_seq BIGINT NOT NULL DEFAULT 0,
    last_message_at TIMESTAMPTZ,
    metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    untrusted_telemetry BOOLEAN NOT NULL DEFAULT TRUE CHECK (untrusted_telemetry = TRUE),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_platform_threads_subject_updated
     ON platform_threads (subject, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_platform_threads_status_updated
     ON platform_threads (status, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_platform_threads_project_updated
     ON platform_threads (project_id, updated_at DESC) WHERE project_id IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS platform_thread_messages (
    seq BIGSERIAL PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    thread_id TEXT NOT NULL REFERENCES platform_threads(id) ON DELETE CASCADE,
    author_role TEXT NOT NULL
      CHECK (author_role IN ('user', 'platform_agent', 'operator', 'system')),
    author_id TEXT NOT NULL,
    author_name TEXT,
    body TEXT NOT NULL,
    rich_blocks_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    signal_id TEXT,
    untrusted_telemetry BOOLEAN NOT NULL DEFAULT TRUE CHECK (untrusted_telemetry = TRUE),
    scrub_applied BOOLEAN NOT NULL DEFAULT FALSE,
    idempotency_key TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_platform_thread_messages_thread_seq
     ON platform_thread_messages (thread_id, seq ASC)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_thread_messages_idem
     ON platform_thread_messages (thread_id, idempotency_key) WHERE idempotency_key IS NOT NULL`,
  `ALTER TABLE platform_thread_messages
     DROP CONSTRAINT IF EXISTS platform_thread_messages_author_role_check`,
  `ALTER TABLE platform_thread_messages
     ADD CONSTRAINT platform_thread_messages_author_role_check
     CHECK (author_role IN ('user', 'project_agent', 'platform_agent', 'operator', 'system'))`,
  `ALTER TABLE platform_thread_messages
     ADD COLUMN IF NOT EXISTS audience TEXT NOT NULL DEFAULT 'all'`,
  `ALTER TABLE platform_thread_messages
     DROP CONSTRAINT IF EXISTS platform_thread_messages_audience_check`,
  `ALTER TABLE platform_thread_messages
     ADD CONSTRAINT platform_thread_messages_audience_check
     CHECK (audience IN ('all', 'user_visible', 'agent_only'))`,
  `ALTER TABLE platform_thread_messages
     ADD COLUMN IF NOT EXISTS metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb`,
  `CREATE INDEX IF NOT EXISTS idx_platform_thread_messages_thread_audience_seq
     ON platform_thread_messages (thread_id, audience, seq ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_platform_threads_feedback_id
     ON platform_threads ((metadata_json->>'feedbackId'))
     WHERE (metadata_json->>'feedbackId') IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_platform_threads_source_signal_id
     ON platform_threads ((metadata_json->>'sourceSignalId'))
     WHERE (metadata_json->>'sourceSignalId') IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS platform_releases (
    id TEXT PRIMARY KEY,
    version_tag TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    published_at TIMESTAMPTZ NOT NULL,
    pr_number INTEGER,
    build_hash TEXT,
    items_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    status TEXT NOT NULL DEFAULT 'published'
      CHECK (status IN ('draft', 'published', 'archived')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_platform_releases_status_published
     ON platform_releases (status, published_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_platform_releases_pr
     ON platform_releases (pr_number) WHERE pr_number IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS signal_release_links (
    id TEXT PRIMARY KEY,
    release_id TEXT NOT NULL REFERENCES platform_releases(id) ON DELETE CASCADE,
    anchor_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    signal_id TEXT NOT NULL,
    thread_id TEXT,
    feedback_id TEXT,
    subject TEXT NOT NULL,
    notified_message_id TEXT,
    notified_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (release_id, signal_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_signal_release_links_release_subject
     ON signal_release_links (release_id, subject)`,
  `CREATE INDEX IF NOT EXISTS idx_signal_release_links_signal
     ON signal_release_links (signal_id)`,
  `CREATE INDEX IF NOT EXISTS idx_signal_release_links_thread
     ON signal_release_links (thread_id) WHERE thread_id IS NOT NULL`,
  ...DUAL_POOL_SCHEMA_STATEMENTS,
  ...UNIFIED_PLAN_SCHEMA_STATEMENTS,
  ...OPERATOR_CONTROL_PLANE_SCHEMA_STATEMENTS,
  ...ARTIFACTS_SCHEMA_STATEMENTS,
]

export async function bootstrapSchema(pool: Pool): Promise<void> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const statements = [
      ...SCHEMA_STATEMENTS,
      ...AGENT_MESH_SCHEMA_STATEMENTS,
      ...EXTERNAL_INGEST_SCHEMA_STATEMENTS,
      ...MEETINGS_SCHEMA_STATEMENTS,
      ...OFFICE_VERIFY_SCHEMA_STATEMENTS,
      ...AGENT_PULSE_SCHEMA_STATEMENTS,
      ...AGENT_IM_SCHEMA_STATEMENTS,
      ...AGENT_IM_FRIEND_SCHEMA_STATEMENTS,
      ...PERSONAS_SCHEMA_STATEMENTS,
      ...WATCH_LEASES_SCHEMA_STATEMENTS,
    ]
    for (const sql of statements) {
      await client.query(sql)
    }
    await seedDay1ReleasesWithQueryable(client)
    await seedPlatformPersonasWithQueryable(client)
    await client.query('COMMIT')
    seededReleasePools.add(pool)
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
}

export async function withTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // ignore rollback error when connection already broken
    }
    throw err
  } finally {
    client.release()
  }
}
