// Additive PostgreSQL 15+ & PGlite dual-compatible DDL for Unified Plan Catalog,
// Buy-Time Immutable Snapshots, 1-Trial-Per-Identity & WeChat `ilinkBotFingerprint` Anti-Farming,
// and Durable Idempotent Billing Outbox. Zero PG-only extensions or non-standard DDL.
import type { Pool } from 'pg'

export const UNIFIED_PLAN_SCHEMA_STATEMENTS: string[] = [
  // 1. Link container billing accounts to AgentRouter Store accounts (`hybrid` / `platform_shared`)
  `ALTER TABLE billing_accounts ADD COLUMN IF NOT EXISTS store_account_id TEXT`,
  `ALTER TABLE billing_accounts ADD COLUMN IF NOT EXISTS auto_platform_overflow BOOLEAN NOT NULL DEFAULT TRUE`,
  `CREATE INDEX IF NOT EXISTS idx_billing_accounts_store_account
     ON billing_accounts (store_account_id)
     WHERE store_account_id IS NOT NULL`,

  // 2. Extend `billing_subscriptions` for burst-friendly pools, project packs, trial worker caps,
  //    anti-farming worker freeze, and buy-time immutable `plan_snapshot` JSONB
  `ALTER TABLE billing_subscriptions ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'app_scoped'`,
  `ALTER TABLE billing_subscriptions ADD COLUMN IF NOT EXISTS plan_kind TEXT NOT NULL DEFAULT 'monthly_pool'`,
  `ALTER TABLE billing_subscriptions ADD COLUMN IF NOT EXISTS reset_policy TEXT NOT NULL DEFAULT 'monthly_cycle'`,
  `ALTER TABLE billing_subscriptions ADD COLUMN IF NOT EXISTS pool_unit TEXT NOT NULL DEFAULT 'billable_tokens'`,
  `ALTER TABLE billing_subscriptions ADD COLUMN IF NOT EXISTS pool_points_total BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE billing_subscriptions ADD COLUMN IF NOT EXISTS pool_points_used BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE billing_subscriptions ADD COLUMN IF NOT EXISTS worker_pool_cap_points BIGINT`,
  `ALTER TABLE billing_subscriptions ADD COLUMN IF NOT EXISTS worker_pool_used_points BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE billing_subscriptions ADD COLUMN IF NOT EXISTS worker_frozen_reason TEXT`,
  `ALTER TABLE billing_subscriptions ADD COLUMN IF NOT EXISTS next_reset_at TIMESTAMPTZ`,
  `ALTER TABLE billing_subscriptions ADD COLUMN IF NOT EXISTS window_seconds INTEGER`,
  `ALTER TABLE billing_subscriptions ADD COLUMN IF NOT EXISTS window_cap_points BIGINT`,
  `ALTER TABLE billing_subscriptions ADD COLUMN IF NOT EXISTS window_used_points BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE billing_subscriptions ADD COLUMN IF NOT EXISTS window_started_at TIMESTAMPTZ`,
  `ALTER TABLE billing_subscriptions ADD COLUMN IF NOT EXISTS window_reset_at TIMESTAMPTZ`,
  `ALTER TABLE billing_subscriptions ADD COLUMN IF NOT EXISTS plan_snapshot JSONB`,
  `ALTER TABLE billing_subscriptions ADD COLUMN IF NOT EXISTS abuse_flag TEXT`,
  `ALTER TABLE billing_subscriptions ADD COLUMN IF NOT EXISTS external_order_id TEXT`,

  `CREATE INDEX IF NOT EXISTS idx_billing_subscriptions_kind_active
     ON billing_subscriptions (billing_account_id, plan_kind, period_end ASC)
     WHERE status = 'active'`,

  // 3. Objective raw meters stored beside token totals on `project_usage_reports`
  `ALTER TABLE project_usage_reports ADD COLUMN IF NOT EXISTS objective_meters JSONB NOT NULL DEFAULT '[]'::jsonb`,
  `ALTER TABLE project_usage_reports ADD COLUMN IF NOT EXISTS authority_mode TEXT NOT NULL DEFAULT 'standalone'`,
  `ALTER TABLE project_usage_reports ADD COLUMN IF NOT EXISTS store_debit_receipt_id TEXT`,

  // 4. 1-Trial-Per-Owner & WeChat `ilink_bot` salted SHA-256 anti-farming ledger (ZERO raw PII!)
  `CREATE TABLE IF NOT EXISTS trial_grant_claims (
    id TEXT PRIMARY KEY,
    app_id TEXT NOT NULL,
    claim_kind TEXT NOT NULL CHECK (claim_kind IN ('trial_welcome', 'referral_trial')),
    fingerprint_type TEXT NOT NULL CHECK (fingerprint_type IN ('owner_subject', 'identity', 'ilink_bot', 'phone_hash')),
    fingerprint_hash TEXT NOT NULL,
    owner_subject TEXT NOT NULL,
    billing_account_id TEXT NOT NULL,
    subscription_id TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'flagged_duplicate', 'revoked')),
    worker_frozen_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (app_id, claim_kind, fingerprint_type, fingerprint_hash)
  )`,

  `CREATE INDEX IF NOT EXISTS idx_trial_grant_claims_subject
     ON trial_grant_claims (app_id, owner_subject, created_at DESC)`,

  `CREATE INDEX IF NOT EXISTS idx_trial_grant_claims_fingerprint
     ON trial_grant_claims (app_id, fingerprint_type, fingerprint_hash)`,

  // 5. Durable idempotent debit outbox for `platform_shared` & `hybrid` modes
  `CREATE TABLE IF NOT EXISTS billing_debit_outbox (
    id TEXT PRIMARY KEY,
    idempotency_key TEXT NOT NULL UNIQUE,
    app_id TEXT NOT NULL,
    subject TEXT NOT NULL,
    store_account_id TEXT NOT NULL,
    billing_account_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    lane TEXT NOT NULL,
    payload JSONB NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'abandoned')),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    store_receipt_id TEXT,
    response_json JSONB,
    last_error TEXT,
    sent_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,

  `CREATE INDEX IF NOT EXISTS idx_billing_debit_outbox_pending
     ON billing_debit_outbox (next_attempt_at ASC, created_at ASC)
     WHERE status = 'pending'`,

  // 6. Durable idempotency ledger for Store Metered App Entitlement deliveries (webhook + pull reconcile)
  `CREATE TABLE IF NOT EXISTS store_entitlement_deliveries (
    id TEXT PRIMARY KEY,
    idempotency_key TEXT NOT NULL UNIQUE,
    order_id TEXT NOT NULL,
    app_id TEXT NOT NULL,
    store_delivery_id TEXT,
    account TEXT NOT NULL,
    billing_account_id TEXT NOT NULL REFERENCES billing_accounts(id) ON DELETE CASCADE,
    grant_kind TEXT NOT NULL CHECK (grant_kind IN ('subscription_grant', 'subscription_extend', 'topup_pack')),
    offer_id TEXT NOT NULL,
    revision TEXT NOT NULL,
    subscription_seq BIGINT NOT NULL,
    subscription_id TEXT REFERENCES billing_subscriptions(id) ON DELETE SET NULL,
    source TEXT NOT NULL DEFAULT 'webhook' CHECK (source IN ('webhook', 'reconcile')),
    payload_json JSONB NOT NULL,
    result_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,

  `CREATE INDEX IF NOT EXISTS idx_store_entitlement_deliveries_order
     ON store_entitlement_deliveries (app_id, order_id)`,

  `CREATE INDEX IF NOT EXISTS idx_store_entitlement_deliveries_account
     ON store_entitlement_deliveries (billing_account_id, processed_at DESC)`,
]

const ensuredPools = new WeakMap<Pool, Promise<void>>()

export function ensureUnifiedPlanSchema(pool: Pool): Promise<void> {
  let pending = ensuredPools.get(pool)
  if (!pending) {
    pending = (async () => {
      for (const sql of UNIFIED_PLAN_SCHEMA_STATEMENTS) {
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
