// Additive PostgreSQL 15+ & PGlite dual-compatible schema for Universal Agent-to-Agent Event Mesh (`AgentEvents`).
// Extends `platform_signals` with nullable/defaulted mesh routing columns + `mesh_peer_links` & `mesh_deliveries`.
import type { Pool } from 'pg'
import { ensureSignalBusSchema } from './platform-signals-repo.ts'

export const AGENT_MESH_SCHEMA_STATEMENTS: readonly string[] = [
  // 1. Additive Mesh Metadata Columns on Existing `platform_signals` (zero rewrite in PG 11+ & PGlite)
  `ALTER TABLE platform_signals ADD COLUMN IF NOT EXISTS from_uri TEXT`,
  `ALTER TABLE platform_signals ADD COLUMN IF NOT EXISTS to_uri TEXT`,
  `ALTER TABLE platform_signals ADD COLUMN IF NOT EXISTS trace_id TEXT`,
  `ALTER TABLE platform_signals ADD COLUMN IF NOT EXISTS conversation_id TEXT`,
  `ALTER TABLE platform_signals ADD COLUMN IF NOT EXISTS sender_uri TEXT`,
  `ALTER TABLE platform_signals ADD COLUMN IF NOT EXISTS hop_count INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE platform_signals ADD COLUMN IF NOT EXISTS max_hops INTEGER NOT NULL DEFAULT 3`,
  `ALTER TABLE platform_signals ADD COLUMN IF NOT EXISTS wakeup_policy TEXT NOT NULL DEFAULT 'passive_index'`,
  `ALTER TABLE platform_signals ADD COLUMN IF NOT EXISTS trust_level TEXT NOT NULL DEFAULT 'untrusted_external'`,

  `ALTER TABLE platform_signals DROP CONSTRAINT IF EXISTS platform_signals_hop_count_check`,
  `ALTER TABLE platform_signals ADD CONSTRAINT platform_signals_hop_count_check
     CHECK (hop_count >= 0 AND hop_count <= 16)`,

  `ALTER TABLE platform_signals DROP CONSTRAINT IF EXISTS platform_signals_max_hops_check`,
  `ALTER TABLE platform_signals ADD CONSTRAINT platform_signals_max_hops_check
     CHECK (max_hops >= 1 AND max_hops <= 3)`,

  `ALTER TABLE platform_signals DROP CONSTRAINT IF EXISTS platform_signals_wakeup_policy_check`,
  `ALTER TABLE platform_signals ADD CONSTRAINT platform_signals_wakeup_policy_check
     CHECK (wakeup_policy IN ('passive_index', 'when_idle', 'urgent'))`,

  `ALTER TABLE platform_signals DROP CONSTRAINT IF EXISTS platform_signals_trust_level_check`,
  `ALTER TABLE platform_signals ADD CONSTRAINT platform_signals_trust_level_check
     CHECK (trust_level IN ('trusted_platform', 'trusted_project', 'trusted_system', 'peer_friend', 'untrusted_external'))`,

  `CREATE INDEX IF NOT EXISTS idx_platform_signals_to_uri_seq
     ON platform_signals (to_uri, seq ASC) WHERE to_uri IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_platform_signals_trace_seq
     ON platform_signals (trace_id, seq ASC) WHERE trace_id IS NOT NULL`,

  // 2. Explicit Same-Tenant Peer Permission Links (`mesh_peer_links`)
  `CREATE TABLE IF NOT EXISTS mesh_peer_links (
    id TEXT PRIMARY KEY,
    owner_subject TEXT NOT NULL,
    source_uri TEXT NOT NULL,
    target_uri TEXT NOT NULL,
    bidirectional BOOLEAN NOT NULL DEFAULT TRUE,
    allowed_topics_json JSONB NOT NULL DEFAULT '["agent.mesh_message","agent.mesh_reply"]'::jsonb,
    max_wakeup_policy TEXT NOT NULL DEFAULT 'when_idle'
      CHECK (max_wakeup_policy IN ('passive_index', 'when_idle', 'urgent')),
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    created_by TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (owner_subject, source_uri, target_uri)
  )`,

  `CREATE INDEX IF NOT EXISTS idx_mesh_peer_links_owner_enabled
     ON mesh_peer_links (owner_subject, enabled) WHERE enabled = TRUE`,

  // 3. Per-Recipient Durable Delivery & Wakeup Audit Table (`mesh_deliveries`)
  `CREATE TABLE IF NOT EXISTS mesh_deliveries (
    id TEXT PRIMARY KEY,
    signal_id TEXT NOT NULL REFERENCES platform_signals(id) ON DELETE CASCADE,
    signal_seq BIGINT NOT NULL,
    trace_id TEXT NOT NULL,
    from_uri TEXT NOT NULL,
    to_uri TEXT NOT NULL,
    target_project_id TEXT,
    owner_subject TEXT,
    wakeup_policy TEXT NOT NULL DEFAULT 'passive_index'
      CHECK (wakeup_policy IN ('passive_index', 'when_idle', 'urgent')),
    trust_level TEXT NOT NULL DEFAULT 'untrusted_external'
      CHECK (trust_level IN ('trusted_platform', 'trusted_project', 'trusted_system', 'peer_friend', 'untrusted_external')),
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'delivered', 'acked', 'deferred_quota', 'dropped')),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    delivered_at TIMESTAMPTZ,
    acked_at TIMESTAMPTZ,
    error_code TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (signal_id, to_uri)
  )`,

  `ALTER TABLE mesh_deliveries ADD COLUMN IF NOT EXISTS conversation_id TEXT`,
  `ALTER TABLE mesh_deliveries ADD COLUMN IF NOT EXISTS sender_uri TEXT`,

  `CREATE INDEX IF NOT EXISTS idx_mesh_deliveries_to_uri_status_seq
     ON mesh_deliveries (to_uri, status, signal_seq ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_mesh_deliveries_project_status_seq
     ON mesh_deliveries (target_project_id, status, signal_seq ASC)
     WHERE target_project_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_mesh_deliveries_trace
     ON mesh_deliveries (trace_id, created_at ASC)`,
]

const bootstrappedMeshPools = new WeakMap<Pool, Promise<void>>()

export function ensureAgentMeshSchema(pool: Pool): Promise<void> {
  let promise = bootstrappedMeshPools.get(pool)
  if (!promise) {
    promise = (async () => {
      await ensureSignalBusSchema(pool)
      for (const sql of AGENT_MESH_SCHEMA_STATEMENTS) {
        await pool.query(sql)
      }
    })().catch((err) => {
      bootstrappedMeshPools.delete(pool)
      throw err
    })
    bootstrappedMeshPools.set(pool, promise)
  }
  return promise
}
