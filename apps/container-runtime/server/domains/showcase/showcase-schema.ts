// Isolated PostgreSQL 15+ / PGlite schema & one-shot boot-seed for Showcase Gallery (`showcase_items`).
// Intentionally self-contained (zero edits to `server/db.ts`) using per-pool WeakMap memoization.
import type { Pool } from 'pg'
import { seedOfficialShowcaseItemsWithQueryable } from './showcase-seed.ts'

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
    author_label TEXT NOT NULL DEFAULT '官方精选',
    featured BOOLEAN NOT NULL DEFAULT FALSE,
    sort_order INTEGER NOT NULL DEFAULT 100,
    published BOOLEAN NOT NULL DEFAULT TRUE,
    fork_count BIGINT NOT NULL DEFAULT 0 CHECK (fork_count >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_showcase_items_published_order
     ON showcase_items (published, featured DESC, sort_order ASC, updated_at DESC)`,
]

const bootstrappedShowcasePools = new WeakMap<Pool, Promise<void>>()

export function ensureShowcaseSchema(pool: Pool): Promise<void> {
  let promise = bootstrappedShowcasePools.get(pool)
  if (!promise) {
    promise = (async () => {
      for (const sql of SHOWCASE_SCHEMA_STATEMENTS) {
        await pool.query(sql)
      }
      await seedOfficialShowcaseItemsWithQueryable(pool)
    })().catch((err) => {
      bootstrappedShowcasePools.delete(pool)
      throw err
    })
    bootstrappedShowcasePools.set(pool, promise)
  }
  return promise
}
