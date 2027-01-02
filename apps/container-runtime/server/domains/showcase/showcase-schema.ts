// Isolated PostgreSQL 15+ / PGlite schema & one-shot boot-seed for Showcase Gallery (`showcase_items`).
// Intentionally self-contained (zero edits to `server/db.ts`) using per-pool WeakMap memoization
// and a transaction-scoped Postgres advisory lock (`pg_advisory_xact_lock`) so concurrent multi-pod
// cold boots serialize DDL + seed without `pg_type_typname_nsp_index` races or deadlocks.
import type { Pool, PoolClient } from 'pg'
import { withTransaction } from '../../db.ts'
import { seedOfficialShowcaseItemsWithQueryable } from './showcase-seed.ts'

// Stable 2x int32 advisory lock keys ('arsc', 'show') dedicated to showcase schema bootstrap.
const SHOWCASE_BOOTSTRAP_LOCK_KEY_1 = 0x61727363
const SHOWCASE_BOOTSTRAP_LOCK_KEY_2 = 0x73686f77

export const SHOWCASE_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS showcase_items (
    slug TEXT PRIMARY KEY CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,63}$'),
    title TEXT NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 120),
    tagline TEXT NOT NULL CHECK (length(btrim(tagline)) BETWEEN 1 AND 240),
    description TEXT NOT NULL CHECK (length(btrim(description)) BETWEEN 1 AND 2000),
    category TEXT NOT NULL CHECK (category IN ('game', 'app', 'tool', 'deck')),
    tags_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    cover_image_url TEXT,
    preview_url TEXT,
    preview_mode TEXT NOT NULL CHECK (preview_mode IN ('iframe_sandbox', 'external', 'markdown')),
    preview_markdown TEXT,
    starter_prompt TEXT NOT NULL CHECK (length(btrim(starter_prompt)) BETWEEN 1 AND 2000),
    starter_files_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    quick_prompts_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    owner_subject TEXT,
    author_label TEXT NOT NULL DEFAULT '官方精选',
    featured BOOLEAN NOT NULL DEFAULT FALSE,
    sort_order INTEGER NOT NULL DEFAULT 100,
    published BOOLEAN NOT NULL DEFAULT TRUE,
    fork_count BIGINT NOT NULL DEFAULT 0 CHECK (fork_count >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE showcase_items ADD COLUMN IF NOT EXISTS quick_prompts_json JSONB NOT NULL DEFAULT '[]'::jsonb`,
  `ALTER TABLE showcase_items ADD COLUMN IF NOT EXISTS owner_subject TEXT`,
  `CREATE INDEX IF NOT EXISTS idx_showcase_items_published_order
     ON showcase_items (published, featured DESC, sort_order ASC, updated_at DESC)`,
]

async function acquireShowcaseBootstrapXactLock(client: PoolClient): Promise<void> {
  try {
    await client.query(`SELECT pg_advisory_xact_lock($1::int, $2::int)`, [
      SHOWCASE_BOOTSTRAP_LOCK_KEY_1,
      SHOWCASE_BOOTSTRAP_LOCK_KEY_2,
    ])
  } catch (err) {
    const pgCode = (err as { code?: string } | null)?.code
    const msg = err instanceof Error ? err.message : String(err)
    if (pgCode === '42883' || /pg_advisory_xact_lock/i.test(msg)) {
      return
    }
    throw err
  }
}

const bootstrappedShowcasePools = new WeakMap<Pool, Promise<void>>()

export function ensureShowcaseSchema(pool: Pool): Promise<void> {
  let promise = bootstrappedShowcasePools.get(pool)
  if (!promise) {
    promise = withTransaction(pool, async (client) => {
      await acquireShowcaseBootstrapXactLock(client)
      const existsRes = await client.query<{
        tbl: string | null
        idx: string | null
        has_quick_prompts: boolean
        has_owner_subject: boolean
      }>(
        `SELECT to_regclass('showcase_items')::text AS tbl,
                to_regclass('idx_showcase_items_published_order')::text AS idx,
                EXISTS (
                  SELECT 1 FROM information_schema.columns
                  WHERE table_name = 'showcase_items' AND column_name = 'quick_prompts_json'
                ) AS has_quick_prompts,
                EXISTS (
                  SELECT 1 FROM information_schema.columns
                  WHERE table_name = 'showcase_items' AND column_name = 'owner_subject'
                ) AS has_owner_subject`,
      )
      const row = existsRes.rows[0]
      if (!row?.tbl || !row?.idx || !row?.has_quick_prompts || !row?.has_owner_subject) {
        for (const sql of SHOWCASE_SCHEMA_STATEMENTS) {
          await client.query(sql)
        }
      }
      await seedOfficialShowcaseItemsWithQueryable(client)
    }).catch((err) => {
      bootstrappedShowcasePools.delete(pool)
      throw err
    })
    bootstrappedShowcasePools.set(pool, promise)
  }
  return promise
}
