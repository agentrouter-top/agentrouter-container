// Additive PostgreSQL 15+ & PGlite dual-compatible schema for V5.1 `AgentEvents v2` ("Agent QQ").
// Adds `agent_contacts` (Agent-owned contact & alias notebook) plus nullable `conversation_id` and
// `sender_uri` columns on `platform_signals` & `mesh_deliveries`.
import type { Pool } from 'pg'
import { ensureAgentMeshSchema } from '../signals/agent-mesh-schema.ts'
import { AGENT_IM_FRIEND_SCHEMA_STATEMENTS } from './im-friend-schema.ts'

export const AGENT_IM_SCHEMA_STATEMENTS: readonly string[] = [
  // 1. Additive conversation window & authentic sender columns on existing AgentEvents tables
  `ALTER TABLE platform_signals ADD COLUMN IF NOT EXISTS conversation_id TEXT`,
  `ALTER TABLE platform_signals ADD COLUMN IF NOT EXISTS sender_uri TEXT`,
  `CREATE INDEX IF NOT EXISTS idx_platform_signals_conv_seq
     ON platform_signals (conversation_id, seq DESC)
     WHERE conversation_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_platform_signals_subject_conv_seq
     ON platform_signals (subject, conversation_id, seq DESC)
     WHERE conversation_id IS NOT NULL`,

  `ALTER TABLE mesh_deliveries ADD COLUMN IF NOT EXISTS conversation_id TEXT`,
  `ALTER TABLE mesh_deliveries ADD COLUMN IF NOT EXISTS sender_uri TEXT`,
  `CREATE INDEX IF NOT EXISTS idx_mesh_deliveries_conv_seq
     ON mesh_deliveries (conversation_id, signal_seq DESC)
     WHERE conversation_id IS NOT NULL`,

  // 2. Single Lean Additive Table: Agent-Owned Contact & Alias Notebook (`agent_contacts`)
  `CREATE TABLE IF NOT EXISTS agent_contacts (
    id TEXT PRIMARY KEY,
    owner_subject TEXT NOT NULL,
    contact_uri TEXT NOT NULL,
    contact_kind TEXT NOT NULL DEFAULT 'human'
      CHECK (contact_kind IN ('human', 'peer_agent', 'platform_agent')),
    display_name TEXT,
    avatar_file_id TEXT,
    alias TEXT,
    relationship_label TEXT,
    vibe_notes TEXT,
    is_owner_self BOOLEAN NOT NULL DEFAULT FALSE,
    is_agent_self BOOLEAN NOT NULL DEFAULT FALSE,
    muted BOOLEAN NOT NULL DEFAULT FALSE,
    blocked BOOLEAN NOT NULL DEFAULT FALSE,
    friendship_status TEXT NOT NULL DEFAULT 'none'
      CHECK (friendship_status IN ('none', 'pending_outbound', 'pending_inbound', 'accepted', 'rejected', 'blocked')),
    friend_request_note TEXT,
    peer_link_id TEXT REFERENCES mesh_peer_links(id) ON DELETE SET NULL,
    peer_subject TEXT,
    peer_app_id TEXT,
    transport_endpoint_id TEXT,
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
    updated_by TEXT NOT NULL DEFAULT 'agent'
      CHECK (updated_by IN ('agent', 'owner', 'system')),
    last_interaction_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (owner_subject, contact_uri)
  )`,

  `CREATE INDEX IF NOT EXISTS idx_agent_contacts_owner_updated
     ON agent_contacts (owner_subject, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_agent_contacts_owner_self
     ON agent_contacts (owner_subject, is_owner_self)
     WHERE is_owner_self = TRUE`,
  `CREATE INDEX IF NOT EXISTS idx_agent_contacts_owner_friendship
     ON agent_contacts (owner_subject, friendship_status)
     WHERE friendship_status <> 'none'`,
  `CREATE INDEX IF NOT EXISTS idx_agent_contacts_peer_link
     ON agent_contacts (peer_link_id)
     WHERE peer_link_id IS NOT NULL`,
]

const bootstrappedImPools = new WeakMap<Pool, Promise<void>>()

export function ensureAgentImSchema(pool: Pool): Promise<void> {
  let promise = bootstrappedImPools.get(pool)
  if (!promise) {
    promise = (async () => {
      await ensureAgentMeshSchema(pool)
      for (const sql of [...AGENT_IM_SCHEMA_STATEMENTS, ...AGENT_IM_FRIEND_SCHEMA_STATEMENTS]) {
        await pool.query(sql)
      }
    })().catch((err) => {
      bootstrappedImPools.delete(pool)
      throw err
    })
    bootstrappedImPools.set(pool, promise)
  }
  return promise
}
