// Pure schemas, row mappers, query parser, richBlock builders & live SSOT hydration
// for XuZhang V5 Platform Releases (`platform_releases` / `signal_release_links`).
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { PlatformThreadMessage, ThreadRichBlock } from '@agentrouter-top/container-protocol'
import { HttpError } from '../../errors.ts'
import {
  RELEASE_ITEM_CATEGORIES,
  type ReleaseItem,
  type ReleaseItemCategory,
} from '../../release-notes-parser.ts'
import { toIso, toIsoOrNull } from '../shared/mappers.ts'

// ---- Types & Zod Schemas --------------------------------------------------------------------------------

export const ReleaseStatusSchema = z.enum(['draft', 'published', 'archived'])
export type ReleaseStatus = z.infer<typeof ReleaseStatusSchema>

export const ReleaseItemCategorySchema = z.enum(RELEASE_ITEM_CATEGORIES)

export const ReleaseItemInputSchema = z.object({
  anchorId: z.string().trim().min(1).max(64),
  category: ReleaseItemCategorySchema,
  title: z.string().trim().min(1).max(240),
  summary: z.string().trim().max(1000).default(''),
})

export const LinkedSignalInputSchema = z.object({
  signalId: z.string().trim().min(1).max(128),
  feedbackId: z.string().trim().min(1).max(128).nullable().optional(),
  threadId: z.string().trim().min(1).max(64).nullable().optional(),
  subject: z.string().trim().min(1).max(256),
  anchorIds: z.array(z.string().trim().min(1).max(64)).max(50).default([]),
})
export type LinkedSignalInput = z.infer<typeof LinkedSignalInputSchema>

export const CreatePlatformReleaseRequestSchema = z.object({
  id: z
    .string()
    .trim()
    .min(1)
    .max(96)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/, 'id must be alphanumeric/slug')
    .optional(),
  versionTag: z.string().trim().min(1).max(120),
  title: z.string().trim().min(1).max(240),
  summary: z.string().trim().max(2000).default(''),
  publishedAt: z.string().datetime({ offset: true }).optional(),
  prNumber: z.number().int().positive().nullable().optional(),
  buildHash: z.string().trim().min(1).max(64).nullable().optional(),
  status: ReleaseStatusSchema.default('published'),
  items: z.array(ReleaseItemInputSchema).max(100).optional(),
  prBody: z.string().max(40_000).optional(),
  strictPublicCopy: z.boolean().default(false),
  linkedSignals: z.array(LinkedSignalInputSchema).max(500).default([]),
  resolveSignals: z.boolean().default(false),
  authorId: z.string().trim().min(1).max(128).optional(),
  authorName: z.string().trim().min(1).max(128).optional(),
})
export type CreatePlatformReleaseRequest = z.input<typeof CreatePlatformReleaseRequestSchema>

export const PatchPlatformReleaseRequestSchema = z
  .object({
    versionTag: z.string().trim().min(1).max(120).optional(),
    title: z.string().trim().min(1).max(240).optional(),
    summary: z.string().trim().max(2000).optional(),
    publishedAt: z.string().datetime({ offset: true }).optional(),
    prNumber: z.number().int().positive().nullable().optional(),
    buildHash: z.string().trim().min(1).max(64).nullable().optional(),
    status: ReleaseStatusSchema.optional(),
    items: z.array(ReleaseItemInputSchema).max(100).optional(),
    prBody: z.string().max(40_000).optional(),
    itemPatches: z
      .array(
        z.object({
          anchorId: z.string().trim().min(1).max(64),
          category: ReleaseItemCategorySchema.optional(),
          title: z.string().trim().min(1).max(240).optional(),
          summary: z.string().trim().max(1000).optional(),
        }),
      )
      .max(100)
      .optional(),
    strictPublicCopy: z.boolean().default(false),
  })
  .refine(
    (d) =>
      d.versionTag !== undefined ||
      d.title !== undefined ||
      d.summary !== undefined ||
      d.publishedAt !== undefined ||
      d.prNumber !== undefined ||
      d.buildHash !== undefined ||
      d.status !== undefined ||
      d.items !== undefined ||
      d.prBody !== undefined ||
      (d.itemPatches !== undefined && d.itemPatches.length > 0),
    { message: 'At least one field must be provided to patch a release' },
  )
export type PatchPlatformReleaseRequest = z.input<typeof PatchPlatformReleaseRequestSchema>

export interface PublicPlatformRelease {
  id: string
  versionTag: string
  publishedAt: string
  title: string
  summary: string
  prNumber: number | null
  buildHash: string | null
  items: ReleaseItem[]
}

export interface PublicChangelogRelease extends PublicPlatformRelease {
  myMatchedAnchors: string[]
}

export interface PlatformReleaseRecord extends PublicPlatformRelease {
  status: ReleaseStatus
  createdAt: string
  updatedAt: string
}

export interface SignalReleaseLinkRecord {
  id: string
  releaseId: string
  anchorIds: string[]
  signalId: string
  threadId: string | null
  feedbackId: string | null
  subject: string
  notifiedMessageId: string | null
  notifiedAt: string | null
  createdAt: string
}

export interface CoalescedNotificationReceipt {
  subject: string
  threadId: string
  messageId: string
  anchorIds: string[]
  signalIds: string[]
  created: boolean
  threadCreated: boolean
}

export interface ReleaseRefRichBlock {
  type: 'release_ref'
  releaseId: string
  versionTag: string
  releaseTitle: string
  anchorIds: string[]
  url: string
  items: ReleaseItem[]
}

export interface ActionGateActionItem {
  id: string
  label: string
  style: 'primary' | 'secondary' | 'ghost'
}

export interface ReleaseActionGateRichBlock {
  type: 'action_gate'
  id: string
  title: string
  releaseRef: string
  verdict: 'pending' | 'accepted' | 'changes_requested'
  prompt: string
  actions: ActionGateActionItem[]
  items: Array<{ id: string; label: string; checked: boolean }>
}

export interface PublicChangelogQuery {
  category?: ReleaseItemCategory | 'all'
  limit?: number
}

// ---- Row Mappers & Query Parsing ------------------------------------------------------------------------

export function normalizeStoredReleaseItems(raw: unknown): ReleaseItem[] {
  if (!Array.isArray(raw)) return []
  const items: ReleaseItem[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const obj = entry as Record<string, unknown>
    const anchorId = typeof obj.anchorId === 'string' ? obj.anchorId.trim() : ''
    const title = typeof obj.title === 'string' ? obj.title : ''
    const summary = typeof obj.summary === 'string' ? obj.summary : ''
    const rawCat = typeof obj.category === 'string' ? obj.category : 'improvement'
    const category: ReleaseItemCategory =
      rawCat === 'feature' || rawCat === 'improvement' || rawCat === 'fix' ? rawCat : 'improvement'
    if (anchorId && title) {
      items.push({ anchorId, category, title, summary })
    }
  }
  return items
}

export function mapReleaseRow(row: Record<string, unknown>): PlatformReleaseRecord {
  const rawPr = row.pr_number
  return {
    id: String(row.id),
    versionTag: String(row.version_tag),
    publishedAt: toIso(row.published_at),
    title: String(row.title),
    summary: String(row.summary ?? ''),
    prNumber: rawPr !== null && rawPr !== undefined ? Number(rawPr) : null,
    buildHash: row.build_hash !== null && row.build_hash !== undefined ? String(row.build_hash) : null,
    items: normalizeStoredReleaseItems(row.items_json),
    status: (row.status as ReleaseStatus) || 'published',
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

export function toPublicRelease(record: PlatformReleaseRecord): PublicPlatformRelease {
  return {
    id: record.id,
    versionTag: record.versionTag,
    publishedAt: record.publishedAt,
    title: record.title,
    summary: record.summary,
    prNumber: record.prNumber,
    buildHash: record.buildHash,
    items: record.items,
  }
}

export function mapSignalReleaseLinkRow(row: Record<string, unknown>): SignalReleaseLinkRecord {
  const anchorIds = Array.isArray(row.anchor_ids_json)
    ? row.anchor_ids_json.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : []
  return {
    id: String(row.id),
    releaseId: String(row.release_id),
    anchorIds,
    signalId: String(row.signal_id),
    threadId: row.thread_id ? String(row.thread_id) : null,
    feedbackId: row.feedback_id ? String(row.feedback_id) : null,
    subject: String(row.subject),
    notifiedMessageId: row.notified_message_id ? String(row.notified_message_id) : null,
    notifiedAt: toIsoOrNull(row.notified_at),
    createdAt: toIso(row.created_at),
  }
}

export function parsePublicChangelogQuery(url: URL): PublicChangelogQuery {
  const query: PublicChangelogQuery = {}
  const rawCategory = url.searchParams.get('category')?.trim().toLowerCase()
  if (rawCategory) {
    if (
      rawCategory !== 'all' &&
      rawCategory !== 'feature' &&
      rawCategory !== 'improvement' &&
      rawCategory !== 'fix'
    ) {
      throw new HttpError(
        400,
        'invalid_query',
        `category must be one of feature, improvement, fix, all (got: ${rawCategory})`,
      )
    }
    query.category = rawCategory
  }

  const rawLimit = url.searchParams.get('limit')?.trim()
  if (rawLimit !== undefined && rawLimit !== '') {
    const n = Number(rawLimit)
    if (!Number.isInteger(n) || n < 1 || n > 200) {
      throw new HttpError(400, 'invalid_query', 'limit must be an integer between 1 and 200')
    }
    query.limit = n
  }
  return query
}

// ---- Block Builders & Live Single-Source-of-Truth Hydration ---------------------------------------------

export function generateReleaseId(publishedAtIso: string, prNumber: number | null): string {
  const datePart = publishedAtIso.slice(0, 10).replace(/-/g, '')
  if (prNumber && Number.isInteger(prNumber) && prNumber > 0) {
    return `rel_${datePart}_pr${prNumber}`
  }
  return `rel_${datePart}_${randomUUID().replace(/-/g, '').slice(0, 10)}`
}

export function resolveCitedItemsAndAnchors(
  release: PlatformReleaseRecord,
  requestedAnchorIds: readonly string[],
): { anchorIds: string[]; items: ReleaseItem[] } {
  const requestedSet = new Set(
    requestedAnchorIds.map((a) => a.trim().replace(/^#/, '')).filter(Boolean),
  )

  if (requestedSet.size === 0) {
    return {
      anchorIds: release.items.map((it) => it.anchorId),
      items: [...release.items],
    }
  }

  const matched: ReleaseItem[] = []
  for (const item of release.items) {
    if (requestedSet.has(item.anchorId)) {
      matched.push(item)
    }
  }

  if (matched.length > 0) {
    return {
      anchorIds: matched.map((it) => it.anchorId),
      items: matched,
    }
  }

  return {
    anchorIds: release.items.length > 0 ? release.items.map((it) => it.anchorId) : [...requestedSet],
    items: [...release.items],
  }
}

export function buildReleaseNotificationBlocks(
  release: PlatformReleaseRecord,
  anchorIds: string[],
  items: ReleaseItem[],
): [ReleaseRefRichBlock, ReleaseActionGateRichBlock] {
  const firstAnchor = anchorIds[0] ?? items[0]?.anchorId ?? ''
  const releaseRefBlock: ReleaseRefRichBlock = {
    type: 'release_ref',
    releaseId: release.id,
    versionTag: release.versionTag,
    releaseTitle: release.title,
    anchorIds,
    url: firstAnchor ? `/changelog#${firstAnchor}` : '/changelog',
    items: items.map((it) => ({
      anchorId: it.anchorId,
      category: it.category,
      title: it.title,
      summary: it.summary,
    })),
  }

  const actionGateBlock: ReleaseActionGateRichBlock = {
    type: 'action_gate',
    id: `gate_${release.id}`,
    title: '此更新已上线，刷新页面即可体验',
    releaseRef: release.versionTag,
    verdict: 'pending',
    prompt: '此更新已上线，刷新页面即可体验',
    actions: [
      { id: 'refresh_now', label: '刷新立即体验', style: 'primary' },
      { id: 'confirm_resolved', label: '确认已解决', style: 'secondary' },
      { id: 'follow_up', label: '仍有问题继续补充', style: 'ghost' },
    ],
    items: items.map((it, idx) => ({
      id: `ck_${idx + 1}_${it.anchorId}`,
      label: it.title,
      checked: false,
    })),
  }

  return [releaseRefBlock, actionGateBlock]
}

function isReleaseRefBlock(block: unknown): block is ReleaseRefRichBlock & Record<string, unknown> {
  return (
    Boolean(block) &&
    typeof block === 'object' &&
    (block as { type?: unknown }).type === 'release_ref' &&
    typeof (block as { releaseId?: unknown }).releaseId === 'string' &&
    String((block as { releaseId?: unknown }).releaseId).trim().length > 0
  )
}

/**
 * Dynamically hydrates any `richBlocks` item with `type === 'release_ref'` from live
 * `platform_releases` rows. When a referenced release has been deleted, falls back
 * gracefully to the stored snapshot. Executes zero DB queries when no `release_ref` exists.
 */
export async function hydrateReleaseRefBlocksWithLoader(
  pool: Pool,
  ensureSchema: (pool: Pool) => Promise<void>,
  messages: PlatformThreadMessage[],
): Promise<PlatformThreadMessage[]> {
  const releaseIds = new Set<string>()
  for (const msg of messages) {
    if (!Array.isArray(msg.richBlocks)) continue
    for (const blk of msg.richBlocks as unknown[]) {
      if (isReleaseRefBlock(blk)) {
        releaseIds.add(blk.releaseId.trim())
      }
    }
  }

  if (releaseIds.size === 0) {
    return messages
  }

  await ensureSchema(pool)

  const { rows } = await pool.query(
    `SELECT * FROM platform_releases WHERE id = ANY($1::text[])`,
    [[...releaseIds]],
  )
  const liveById = new Map<string, PlatformReleaseRecord>()
  for (const row of rows) {
    const mapped = mapReleaseRow(row)
    liveById.set(mapped.id, mapped)
  }

  return messages.map((msg) => {
    if (!Array.isArray(msg.richBlocks) || msg.richBlocks.length === 0) {
      return msg
    }
    let changed = false
    const nextBlocks = (msg.richBlocks as unknown[]).map((blk) => {
      if (!isReleaseRefBlock(blk)) return blk
      const live = liveById.get(blk.releaseId.trim())
      if (!live) {
        return blk
      }
      changed = true
      const storedAnchors = Array.isArray(blk.anchorIds)
        ? blk.anchorIds.filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
        : []
      const storedItems = normalizeStoredReleaseItems(blk.items)
      const storedItemByAnchor = new Map(storedItems.map((it) => [it.anchorId, it]))
      const liveItemByAnchor = new Map(live.items.map((it) => [it.anchorId, it]))

      let hydratedItems: ReleaseItem[]
      if (storedAnchors.length > 0) {
        hydratedItems = []
        for (const anchorId of storedAnchors) {
          const liveItem = liveItemByAnchor.get(anchorId)
          if (liveItem) {
            hydratedItems.push({ ...liveItem })
          } else {
            const fallbackItem = storedItemByAnchor.get(anchorId)
            if (fallbackItem) hydratedItems.push({ ...fallbackItem })
          }
        }
      } else {
        hydratedItems = live.items.map((it) => ({ ...it }))
      }

      const effectiveAnchors =
        storedAnchors.length > 0 ? storedAnchors : hydratedItems.map((it) => it.anchorId)
      const firstAnchor = effectiveAnchors[0] ?? hydratedItems[0]?.anchorId ?? ''

      const hydratedBlock: ReleaseRefRichBlock = {
        ...blk,
        type: 'release_ref',
        releaseId: live.id,
        versionTag: live.versionTag,
        releaseTitle: live.title,
        anchorIds: effectiveAnchors,
        url: firstAnchor ? `/changelog#${firstAnchor}` : '/changelog',
        items: hydratedItems,
      }
      return hydratedBlock
    })

    if (!changed) return msg
    return {
      ...msg,
      richBlocks: nextBlocks as ThreadRichBlock[],
    }
  })
}

/**
 * Privately queries `signal_release_links` strictly for a single authenticated `subject`
 * and returns deduplicated matched `anchorId`s per release in canonical item order.
 * Never returns subject, signalId, feedbackId, or threadId metadata.
 */
export async function attachPersonalMatchedAnchors(
  pool: Pool,
  subject: string | null,
  selected: readonly PublicPlatformRelease[],
  newestPublished: PublicPlatformRelease | null,
): Promise<{ releases: PublicChangelogRelease[]; myLatestMatchedAnchors: string[] }> {
  const cleanSubject = typeof subject === 'string' && subject.trim() ? subject.trim() : null
  if (!cleanSubject) {
    return {
      releases: selected.map((rel) => ({ ...rel, myMatchedAnchors: [] })),
      myLatestMatchedAnchors: [],
    }
  }

  const releaseIdsToCheck = new Set<string>(selected.map((rel) => rel.id))
  if (newestPublished) releaseIdsToCheck.add(newestPublished.id)

  const matchedByRelease = new Map<string, Set<string>>()
  if (releaseIdsToCheck.size > 0) {
    const linkRes = await pool.query(
      `SELECT release_id, anchor_ids_json
       FROM signal_release_links
       WHERE subject = $1
         AND release_id = ANY($2::text[])`,
      [cleanSubject, [...releaseIdsToCheck]],
    )
    for (const row of linkRes.rows) {
      const relId = String(row.release_id)
      const rawAnchors = Array.isArray(row.anchor_ids_json) ? row.anchor_ids_json : []
      let set = matchedByRelease.get(relId)
      if (!set) {
        set = new Set<string>()
        matchedByRelease.set(relId, set)
      }
      for (const a of rawAnchors) {
        if (typeof a === 'string' && a.trim()) {
          set.add(a.trim().replace(/^#/, ''))
        }
      }
    }
  }

  const orderMatches = (rel: PublicPlatformRelease): string[] => {
    const matchedSet = matchedByRelease.get(rel.id)
    if (!matchedSet || matchedSet.size === 0) return []
    return rel.items.filter((it) => matchedSet.has(it.anchorId)).map((it) => it.anchorId)
  }

  return {
    releases: selected.map((rel) => ({ ...rel, myMatchedAnchors: orderMatches(rel) })),
    myLatestMatchedAnchors: newestPublished ? orderMatches(newestPublished) : [],
  }
}
