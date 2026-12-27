// Boot-time manifest sync for XuZhang V5 standalone `/changelog` (`platform_releases`).
// Loads curated, strictly public-safe releases from `./releases-manifest.json` and idempotently
// upserts them on startup without deleting or altering non-manifest operator rows or `signal_release_links`.
import { readFileSync } from 'node:fs'
import type { Pool, PoolClient } from 'pg'
import type { ReleaseItem, ReleaseItemCategory } from '../../release-notes-parser.ts'

export interface SeedPlatformRelease {
  id: string
  versionTag: string
  publishedAt: string
  title: string
  summary: string
  prNumber: number | null
  buildHash: string | null
  status: 'published'
  items: readonly ReleaseItem[]
}

const VALID_CATEGORIES = new Set<ReleaseItemCategory>(['feature', 'improvement', 'fix'])

function parseManifestRelease(raw: unknown, idx: number): SeedPlatformRelease {
  if (!raw || typeof raw !== 'object') {
    throw new Error(`releases-manifest.json entry [${idx}] must be an object`)
  }
  const obj = raw as Record<string, unknown>
  const id = typeof obj.id === 'string' ? obj.id.trim() : ''
  const versionTag = typeof obj.versionTag === 'string' ? obj.versionTag.trim() : ''
  const publishedAt = typeof obj.publishedAt === 'string' ? obj.publishedAt.trim() : ''
  const title = typeof obj.title === 'string' ? obj.title.trim() : ''
  const summary = typeof obj.summary === 'string' ? obj.summary.trim() : ''
  const prNumber =
    typeof obj.prNumber === 'number' && Number.isInteger(obj.prNumber) && obj.prNumber > 0
      ? obj.prNumber
      : null
  const buildHash =
    typeof obj.buildHash === 'string' && obj.buildHash.trim().length > 0 ? obj.buildHash.trim() : null

  if (!id || !versionTag || !publishedAt || !title) {
    throw new Error(`releases-manifest.json entry [${idx}] missing required fields (id/versionTag/publishedAt/title)`)
  }
  if (obj.status !== 'published') {
    throw new Error(`releases-manifest.json entry "${id}" must have status "published"`)
  }
  if (!Array.isArray(obj.items) || obj.items.length === 0) {
    throw new Error(`releases-manifest.json entry "${id}" must contain at least one item`)
  }

  const items: ReleaseItem[] = obj.items.map((rawItem, itemIdx) => {
    if (!rawItem || typeof rawItem !== 'object') {
      throw new Error(`releases-manifest.json entry "${id}" item [${itemIdx}] must be an object`)
    }
    const item = rawItem as Record<string, unknown>
    const anchorId = typeof item.anchorId === 'string' ? item.anchorId.trim() : ''
    const rawCat = typeof item.category === 'string' ? item.category : ''
    const itemTitle = typeof item.title === 'string' ? item.title.trim() : ''
    const itemSummary = typeof item.summary === 'string' ? item.summary.trim() : ''
    if (!anchorId || !itemTitle || !VALID_CATEGORIES.has(rawCat as ReleaseItemCategory)) {
      throw new Error(`releases-manifest.json entry "${id}" item [${itemIdx}] has invalid anchorId/category/title`)
    }
    return {
      anchorId,
      category: rawCat as ReleaseItemCategory,
      title: itemTitle,
      summary: itemSummary,
    }
  })

  return {
    id,
    versionTag,
    publishedAt,
    title,
    summary,
    prNumber,
    buildHash,
    status: 'published',
    items,
  }
}

export function loadReleasesManifest(): readonly SeedPlatformRelease[] {
  const rawJson = readFileSync(new URL('./releases-manifest.json', import.meta.url), 'utf8')
  const parsed = JSON.parse(rawJson) as unknown
  const entries = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { releases?: unknown }).releases)
      ? (parsed as { releases: unknown[] }).releases
      : null
  if (!entries) {
    throw new Error('releases-manifest.json must be an array or an object with a "releases" array')
  }
  return entries.map((entry, idx) => parseManifestRelease(entry, idx))
}

export const MANIFEST_RELEASES: readonly SeedPlatformRelease[] = loadReleasesManifest()

/** Backwards-compatible alias referencing the boot-synced public release manifest. */
export const DAY1_SEED_RELEASES: readonly SeedPlatformRelease[] = MANIFEST_RELEASES

export const seededReleasePools = new WeakSet<Pool>()

/**
 * Idempotently syncs the curated public release manifest into `platform_releases`.
 * - Inserts missing manifest releases.
 * - Updates existing published manifest rows ONLY when copy/metadata actually changed.
 * - Preserves operator-archived/draft status overrides, non-manifest rows, and `signal_release_links`.
 * - 100% PostgreSQL 15+ and PGlite dual-compatible.
 */
export async function seedDay1ReleasesWithQueryable(
  queryable: Pool | PoolClient,
  releases: readonly SeedPlatformRelease[] = MANIFEST_RELEASES,
): Promise<void> {
  if (releases.length === 0) return

  const valuesClauses: string[] = []
  const params: unknown[] = []
  for (let i = 0; i < releases.length; i += 1) {
    const rel = releases[i]!
    const b = i * 9
    valuesClauses.push(
      `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}::timestamptz, $${b + 6}::integer, $${b + 7}, $${b + 8}::jsonb, $${b + 9}, $${b + 5}::timestamptz, $${b + 5}::timestamptz)`,
    )
    params.push(
      rel.id,
      rel.versionTag,
      rel.title,
      rel.summary,
      rel.publishedAt,
      rel.prNumber,
      rel.buildHash,
      JSON.stringify(rel.items),
      rel.status,
    )
  }

  await queryable.query(
    `INSERT INTO platform_releases (
       id, version_tag, title, summary, published_at, pr_number, build_hash,
       items_json, status, created_at, updated_at
     ) VALUES ${valuesClauses.join(', ')}
     ON CONFLICT (id) DO UPDATE SET
       version_tag = EXCLUDED.version_tag,
       title = EXCLUDED.title,
       summary = EXCLUDED.summary,
       published_at = EXCLUDED.published_at,
       pr_number = COALESCE(EXCLUDED.pr_number, platform_releases.pr_number),
       build_hash = COALESCE(EXCLUDED.build_hash, platform_releases.build_hash),
       items_json = EXCLUDED.items_json,
       updated_at = NOW()
     WHERE platform_releases.status = 'published'
       AND (
         platform_releases.version_tag IS DISTINCT FROM EXCLUDED.version_tag
         OR platform_releases.published_at IS DISTINCT FROM EXCLUDED.published_at
         OR platform_releases.pr_number IS DISTINCT FROM COALESCE(EXCLUDED.pr_number, platform_releases.pr_number)
         OR platform_releases.build_hash IS DISTINCT FROM COALESCE(EXCLUDED.build_hash, platform_releases.build_hash)
         OR platform_releases.title IS DISTINCT FROM EXCLUDED.title
         OR platform_releases.summary IS DISTINCT FROM EXCLUDED.summary
         OR platform_releases.items_json IS DISTINCT FROM EXCLUDED.items_json
       )`,
    params,
  )
}
