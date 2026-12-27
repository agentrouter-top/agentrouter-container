// Additive PostgreSQL 15+ & PGlite dual-compatible schema extensions for V5.1 Agent QQ PR-Q2:
// - Cross-user QQ friend-handshake metadata (`peer_owner_subject`, `link_kind`) on `mesh_peer_links`
// - Partial index `idx_mesh_peer_links_friend_pair` for 0ms cross-user ACL lookups
// - Updated `trust_level` CHECK constraints on `platform_signals` & `mesh_deliveries` adding `'peer_friend'`
import type { Pool } from 'pg'

export const AGENT_IM_FRIEND_SCHEMA_STATEMENTS: readonly string[] = [
  // 1. Cross-user QQ friend-handshake link metadata on `mesh_peer_links`
  `ALTER TABLE mesh_peer_links ADD COLUMN IF NOT EXISTS peer_owner_subject TEXT`,
  `ALTER TABLE mesh_peer_links ADD COLUMN IF NOT EXISTS link_kind TEXT NOT NULL DEFAULT 'same_tenant'`,
  `ALTER TABLE mesh_peer_links DROP CONSTRAINT IF EXISTS mesh_peer_links_link_kind_check`,
  `ALTER TABLE mesh_peer_links ADD CONSTRAINT mesh_peer_links_link_kind_check
     CHECK (link_kind IN ('same_tenant', 'friend_handshake'))`,

  `CREATE INDEX IF NOT EXISTS idx_mesh_peer_links_friend_pair
     ON mesh_peer_links (link_kind, enabled, owner_subject, peer_owner_subject)
     WHERE link_kind = 'friend_handshake' AND enabled = TRUE`,

  // 2. Add `'peer_friend'` trust level to `platform_signals` & `mesh_deliveries`
  `ALTER TABLE platform_signals DROP CONSTRAINT IF EXISTS platform_signals_trust_level_check`,
  `ALTER TABLE platform_signals ADD CONSTRAINT platform_signals_trust_level_check
     CHECK (trust_level IN ('trusted_platform', 'trusted_project', 'trusted_system', 'peer_friend', 'untrusted_external'))`,

  `ALTER TABLE mesh_deliveries DROP CONSTRAINT IF EXISTS mesh_deliveries_trust_level_check`,
  `ALTER TABLE mesh_deliveries ADD CONSTRAINT mesh_deliveries_trust_level_check
     CHECK (trust_level IN ('trusted_platform', 'trusted_project', 'trusted_system', 'peer_friend', 'untrusted_external'))`,
]

const bootstrappedFriendPools = new WeakMap<Pool, Promise<void>>()

export function ensureAgentImFriendSchema(pool: Pool): Promise<void> {
  let promise = bootstrappedFriendPools.get(pool)
  if (!promise) {
    promise = (async () => {
      for (const sql of AGENT_IM_FRIEND_SCHEMA_STATEMENTS) {
        await pool.query(sql)
      }
    })().catch((err) => {
      bootstrappedFriendPools.delete(pool)
      throw err
    })
    bootstrappedFriendPools.set(pool, promise)
  }
  return promise
}
