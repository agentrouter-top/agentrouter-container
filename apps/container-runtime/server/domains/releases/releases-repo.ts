// Single-Source-of-Truth Platform Releases & Signal-to-Release Coalesced Citation Repository.
// Manages `platform_releases`, `signal_release_links`, idempotent Day-1 seeding,
// per-(releaseId, subject) notification coalescing (strictly 1 `platform_agent` message with
// `release_ref` + `action_gate` richBlocks), and live SSOT hydration for thread messages.
import { randomUUID } from 'node:crypto'
import type { EventEmitter } from 'node:events'
import type { Pool, PoolClient } from 'pg'
import type { PlatformSignal, PlatformThreadMessage } from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import {
  parseReleaseNotes,
  sanitizePublicReleaseText,
  sanitizeReleaseItems,
  type ReleaseItem,
} from '../../release-notes-parser.ts'
import { toIso, toIsoOrNull } from '../shared/mappers.ts'
import {
  emitPlatformSignalUpdatedLive,
  ensureSignalBusSchema,
  mapPlatformSignalRow,
} from '../signals/platform-signals-repo.ts'
import {
  CreatePlatformReleaseRequestSchema,
  PatchPlatformReleaseRequestSchema,
  attachPersonalMatchedAnchors,
  buildReleaseNotificationBlocks,
  generateReleaseId,
  hydrateReleaseRefBlocksWithLoader,
  mapReleaseRow,
  mapSignalReleaseLinkRow,
  resolveCitedItemsAndAnchors,
  toPublicRelease,
  type CoalescedNotificationReceipt,
  type PlatformReleaseRecord,
  type PublicChangelogQuery,
  type PublicChangelogRelease,
  type PublicPlatformRelease,
  type ReleaseStatus,
  type SignalReleaseLinkRecord,
} from './releases-helpers.ts'
import { seedDay1ReleasesWithQueryable, seededReleasePools } from './releases-seed.ts'

export {
  CreatePlatformReleaseRequestSchema,
  PatchPlatformReleaseRequestSchema,
  ReleaseStatusSchema,
  mapReleaseRow,
  parsePublicChangelogQuery,
  toPublicRelease,
  type CoalescedNotificationReceipt,
  type PlatformReleaseRecord,
  type PublicChangelogQuery,
  type PublicChangelogRelease,
  type PublicPlatformRelease,
  type ReleaseActionGateRichBlock,
  type ReleaseRefRichBlock,
  type ReleaseStatus,
  type SignalReleaseLinkRecord,
} from './releases-helpers.ts'

// ---- Idempotent Schema Bootstrap & Day-1 Seeding --------------------------------------------------------

export const RELEASES_SCHEMA_STATEMENTS: readonly string[] = [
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
]

const bootstrappedReleasePools = new WeakMap<Pool, Promise<void>>()

export function ensureReleasesSchema(pool: Pool): Promise<void> {
  if (seededReleasePools.has(pool)) {
    return Promise.resolve()
  }
  let promise = bootstrappedReleasePools.get(pool)
  if (!promise) {
    promise = (async () => {
      for (const sql of RELEASES_SCHEMA_STATEMENTS) {
        await pool.query(sql)
      }
      await seedDay1ReleasesWithQueryable(pool)
      seededReleasePools.add(pool)
    })().catch((err) => {
      bootstrappedReleasePools.delete(pool)
      throw err
    })
    bootstrappedReleasePools.set(pool, promise)
  }
  return promise
}

// ---- Read Endpoints (`GET /api/changelog`, `GET /api/bridge/v1/releases*`) ------------------------------

export async function listPublicChangelog(
  pool: Pool,
  query: PublicChangelogQuery = {},
  options: { subject?: string | null } = {},
): Promise<{
  ok: true
  releases: PublicChangelogRelease[]
  myLatestMatchedAnchors: string[]
}> {
  await ensureReleasesSchema(pool)

  const limit = Math.max(1, Math.min(200, Math.floor(query.limit ?? 50)))
  const filterCat = query.category && query.category !== 'all' ? query.category : null
  const sqlLimit = filterCat ? Math.min(500, limit * 4) : limit

  const { rows } = await pool.query(
    `SELECT *
     FROM platform_releases
     WHERE status = 'published'
     ORDER BY published_at DESC, created_at DESC, id DESC
     LIMIT $1`,
    [sqlLimit],
  )

  const mapped = rows.map((row) => toPublicRelease(mapReleaseRow(row)))
  const newestPublished = mapped[0] ?? null

  let selected: PublicPlatformRelease[]
  if (!filterCat) {
    selected = mapped.slice(0, limit)
  } else {
    selected = []
    for (const rel of mapped) {
      const matchingItems = rel.items.filter((it) => it.category === filterCat)
      if (matchingItems.length > 0) {
        selected.push({ ...rel, items: matchingItems })
        if (selected.length >= limit) break
      }
    }
  }

  const { releases, myLatestMatchedAnchors } = await attachPersonalMatchedAnchors(
    pool,
    options.subject ?? null,
    selected,
    newestPublished,
  )

  return {
    ok: true,
    releases,
    myLatestMatchedAnchors,
  }
}

export async function listBridgeReleases(
  pool: Pool,
  options: { status?: ReleaseStatus; limit?: number } = {},
): Promise<{ ok: true; releases: PlatformReleaseRecord[] }> {
  await ensureReleasesSchema(pool)
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)))
  const params: unknown[] = []
  let where = ''
  if (options.status) {
    params.push(options.status)
    where = `WHERE status = $1`
  }
  params.push(limit)
  const { rows } = await pool.query(
    `SELECT *
     FROM platform_releases
     ${where}
     ORDER BY published_at DESC, created_at DESC, id DESC
     LIMIT $${params.length}`,
    params,
  )
  return { ok: true, releases: rows.map(mapReleaseRow) }
}

export async function getBridgeReleaseById(
  pool: Pool,
  releaseId: string,
): Promise<{ ok: true; release: PlatformReleaseRecord; links: SignalReleaseLinkRecord[] }> {
  await ensureReleasesSchema(pool)
  const relRes = await pool.query(`SELECT * FROM platform_releases WHERE id = $1`, [releaseId])
  const row = relRes.rows[0]
  if (!row) {
    throw new HttpError(404, 'release_not_found', `Platform release not found: ${releaseId}`)
  }
  const linkRes = await pool.query(
    `SELECT * FROM signal_release_links WHERE release_id = $1 ORDER BY created_at ASC, id ASC`,
    [releaseId],
  )
  return {
    ok: true,
    release: mapReleaseRow(row),
    links: linkRes.rows.map(mapSignalReleaseLinkRow),
  }
}

// ---- Coalesced Release Notification & Thread Resolution -------------------------------------------------

async function resolveTargetThreadForSubjectTx(
  client: PoolClient,
  options: {
    release: PlatformReleaseRecord
    subject: string
    candidateThreadIds: string[]
    projectId: string | null
    coalescedSignalCount: number
  },
): Promise<{ threadId: string; threadCreated: boolean }> {
  const { release, subject, candidateThreadIds, projectId, coalescedSignalCount } = options

  for (const tid of candidateThreadIds) {
    const res = await client.query(`SELECT id FROM platform_threads WHERE id = $1`, [tid])
    if (res.rows[0]) {
      return { threadId: String(res.rows[0].id), threadCreated: false }
    }
  }

  const existingOpen = await client.query(
    `SELECT id
     FROM platform_threads
     WHERE subject = $1
       AND status IN ('open', 'awaiting_platform', 'awaiting_user')
       AND kind IN ('feedback', 'support', 'design_cocreate')
     ORDER BY updated_at DESC, id DESC
     LIMIT 1`,
    [subject],
  )
  if (existingOpen.rows[0]) {
    return { threadId: String(existingOpen.rows[0].id), threadCreated: false }
  }

  const newThreadId = `thr_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const safeTitle =
    sanitizePublicReleaseText(`${release.title}（更新已上线）`, { maxChars: 200 }).text || '产品更新已上线'
  await client.query(
    `INSERT INTO platform_threads (
       id, subject, project_id, kind, status, title, priority,
       unread_by_user_count, unread_by_platform_count, last_message_seq, last_message_at,
       metadata_json, untrusted_telemetry, created_at, updated_at
     ) VALUES (
       $1, $2, $3, 'feedback', 'awaiting_user', $4, 'medium',
       0, 0, 0, NULL,
       $5::jsonb, TRUE, date_trunc('milliseconds', NOW()), date_trunc('milliseconds', NOW())
     )`,
    [
      newThreadId,
      subject,
      projectId,
      safeTitle,
      JSON.stringify({ releaseId: release.id, coalescedSignalCount }),
    ],
  )
  return { threadId: newThreadId, threadCreated: true }
}

// ---- Create / Publish Release + Coalesced Signal Linking (`POST /api/bridge/v1/releases`) ---------------

export async function createPlatformRelease(
  pool: Pool,
  rawBody: unknown,
  options: { eventsBus?: EventEmitter; defaultActorId?: string } = {},
): Promise<{
  ok: true
  created: boolean
  release: PlatformReleaseRecord
  links: SignalReleaseLinkRecord[]
  notifications: CoalescedNotificationReceipt[]
  resolvedSignals: PlatformSignal[]
  scrubApplied: boolean
  redactions: string[]
}> {
  const parsed = CreatePlatformReleaseRequestSchema.parse(rawBody)

  await ensureSignalBusSchema(pool)
  await ensureReleasesSchema(pool)

  const redactionSet = new Set<string>()
  const versionRes = sanitizePublicReleaseText(parsed.versionTag, {
    maxChars: 120,
    strict: parsed.strictPublicCopy,
    fieldName: 'versionTag',
  })
  const titleRes = sanitizePublicReleaseText(parsed.title, {
    maxChars: 200,
    strict: parsed.strictPublicCopy,
    fieldName: 'title',
  })
  const summaryRes = sanitizePublicReleaseText(parsed.summary, {
    maxChars: 1600,
    strict: parsed.strictPublicCopy,
    fieldName: 'summary',
  })
  for (const r of [...versionRes.redactions, ...titleRes.redactions, ...summaryRes.redactions]) {
    redactionSet.add(r)
  }
  if (!versionRes.text || !titleRes.text) {
    throw new HttpError(
      400,
      'invalid_release_copy',
      'Release versionTag and title cannot be empty after public-safety redaction',
    )
  }

  let items: ReleaseItem[]
  if (parsed.items && parsed.items.length > 0) {
    const sanitized = sanitizeReleaseItems(parsed.items, { strict: parsed.strictPublicCopy })
    items = sanitized.items
    for (const r of sanitized.redactions) redactionSet.add(r)
  } else if (parsed.prBody !== undefined) {
    const parsedNotes = parseReleaseNotes(parsed.prBody, {
      prNumber: parsed.prNumber ?? null,
      strict: parsed.strictPublicCopy,
    })
    for (const r of parsedNotes.redactions) redactionSet.add(r)
    if (parsedNotes.items.length === 0) {
      throw new HttpError(
        400,
        'empty_release_notes',
        'No valid public-safe release note items could be parsed from prBody',
        { rejectedItems: parsedNotes.rejectedItems, warnings: parsedNotes.warnings },
      )
    }
    items = parsedNotes.items
  } else if (parsed.items) {
    items = []
  } else {
    throw new HttpError(
      400,
      'items_required',
      'Either structured "items" or markdown "prBody" with a Release-Notes: block is required',
    )
  }

  const publishedAtIso = parsed.publishedAt
    ? new Date(parsed.publishedAt).toISOString()
    : new Date().toISOString()
  const prNumber = parsed.prNumber ?? null
  const buildHash = parsed.buildHash ?? null
  const releaseId = parsed.id ?? generateReleaseId(publishedAtIso, prNumber)
  const authorId = parsed.authorId ?? options.defaultActorId ?? 'platform_release_bot'
  const authorName = parsed.authorName ?? '序章平台发版联动'

  const txResult = await withTransaction(pool, async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`release_pub:${releaseId}`])

    const existingRelRes = await client.query(
      `SELECT id FROM platform_releases WHERE id = $1 FOR UPDATE`,
      [releaseId],
    )
    const existed = Boolean(existingRelRes.rows[0])

    const releaseSql = existed
      ? `UPDATE platform_releases
         SET version_tag = $2, title = $3, summary = $4, published_at = $5::timestamptz,
             pr_number = COALESCE($6, pr_number), build_hash = COALESCE($7, build_hash),
             items_json = $8::jsonb, status = $9, updated_at = date_trunc('milliseconds', NOW())
         WHERE id = $1 RETURNING *`
      : `INSERT INTO platform_releases (
           id, version_tag, title, summary, published_at, pr_number, build_hash,
           items_json, status, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5::timestamptz, $6, $7,
           $8::jsonb, $9, date_trunc('milliseconds', NOW()), date_trunc('milliseconds', NOW())
         ) RETURNING *`

    const releaseRow = (
      await client.query(releaseSql, [
        releaseId,
        versionRes.text,
        titleRes.text,
        summaryRes.text,
        publishedAtIso,
        prNumber,
        buildHash,
        JSON.stringify(items),
        parsed.status,
      ])
    ).rows[0]!

    const release = mapReleaseRow(releaseRow)
    const notifications: CoalescedNotificationReceipt[] = []
    const resolvedSignals: PlatformSignal[] = []

    if (parsed.linkedSignals.length > 0) {
      const uniqueSignalIds = [...new Set(parsed.linkedSignals.map((s) => s.signalId))]
      const sigLookupRes = await client.query(
        `SELECT id, thread_id, project_id FROM platform_signals WHERE id = ANY($1::text[])`,
        [uniqueSignalIds],
      )
      const sigMetaMap = new Map<string, { threadId: string | null; projectId: string | null }>()
      for (const row of sigLookupRes.rows) {
        sigMetaMap.set(String(row.id), {
          threadId: row.thread_id ? String(row.thread_id) : null,
          projectId: row.project_id ? String(row.project_id) : null,
        })
      }

      const groupsBySubject = new Map<
        string,
        {
          subject: string
          signals: Array<{
            signalId: string
            feedbackId: string | null
            threadId: string | null
            projectId: string | null
            anchorIds: string[]
          }>
        }
      >()

      for (const rawSig of parsed.linkedSignals) {
        const dbSig = sigMetaMap.get(rawSig.signalId)
        const subject = rawSig.subject.trim()
        const effectiveThreadId = rawSig.threadId?.trim() || dbSig?.threadId || null
        const effectiveProjectId = dbSig?.projectId ?? null
        let grp = groupsBySubject.get(subject)
        if (!grp) {
          grp = { subject, signals: [] }
          groupsBySubject.set(subject, grp)
        }
        const existingEntry = grp.signals.find((s) => s.signalId === rawSig.signalId)
        if (existingEntry) {
          for (const a of rawSig.anchorIds) {
            if (!existingEntry.anchorIds.includes(a)) existingEntry.anchorIds.push(a)
          }
          if (!existingEntry.threadId && effectiveThreadId) existingEntry.threadId = effectiveThreadId
          if (!existingEntry.feedbackId && rawSig.feedbackId) existingEntry.feedbackId = rawSig.feedbackId
        } else {
          grp.signals.push({
            signalId: rawSig.signalId,
            feedbackId: rawSig.feedbackId ?? null,
            threadId: effectiveThreadId,
            projectId: effectiveProjectId,
            anchorIds: [...new Set(rawSig.anchorIds)],
          })
        }
      }

      for (const group of groupsBySubject.values()) {
        const { anchorIds: mergedAnchors, items: citedItems } = resolveCitedItemsAndAnchors(
          release,
          group.signals.flatMap((s) => s.anchorIds),
        )
        const notifyIdemKey = `rel_notify:${release.id}:${group.subject}`

        const prevNotifiedLinkRes = await client.query(
          `SELECT thread_id, notified_message_id, notified_at
           FROM signal_release_links
           WHERE release_id = $1 AND subject = $2 AND notified_message_id IS NOT NULL
           ORDER BY notified_at ASC NULLS LAST, created_at ASC
           LIMIT 1`,
          [release.id, group.subject],
        )

        let existingMessageId: string | null = prevNotifiedLinkRes.rows[0]?.notified_message_id
          ? String(prevNotifiedLinkRes.rows[0].notified_message_id)
          : null
        let existingThreadId: string | null = prevNotifiedLinkRes.rows[0]?.thread_id
          ? String(prevNotifiedLinkRes.rows[0].thread_id)
          : null
        let existingNotifiedAt: string | null = toIsoOrNull(prevNotifiedLinkRes.rows[0]?.notified_at)

        if (!existingMessageId) {
          const prevMsgRes = await client.query(
            `SELECT id, thread_id, created_at FROM platform_thread_messages WHERE idempotency_key = $1 LIMIT 1`,
            [notifyIdemKey],
          )
          if (prevMsgRes.rows[0]) {
            existingMessageId = String(prevMsgRes.rows[0].id)
            existingThreadId = String(prevMsgRes.rows[0].thread_id)
            existingNotifiedAt = toIso(prevMsgRes.rows[0].created_at)
          }
        }

        let targetThreadId: string
        let targetMessageId: string
        let targetNotifiedAt: string
        let notificationCreated = false
        let threadCreated = false

        if (existingMessageId && existingThreadId) {
          targetThreadId = existingThreadId
          targetMessageId = existingMessageId
          targetNotifiedAt = existingNotifiedAt ?? new Date().toISOString()
        } else {
          const candidateThreads = [
            ...new Set(group.signals.map((s) => s.threadId).filter((v): v is string => Boolean(v))),
          ]
          const firstProjectId = group.signals.find((s) => s.projectId)?.projectId ?? null
          const resolvedThread = await resolveTargetThreadForSubjectTx(client, {
            release,
            subject: group.subject,
            candidateThreadIds: candidateThreads,
            projectId: firstProjectId,
            coalescedSignalCount: group.signals.length,
          })
          targetThreadId = resolvedThread.threadId
          threadCreated = resolvedThread.threadCreated

          const [releaseRefBlock, actionGateBlock] = buildReleaseNotificationBlocks(
            release,
            mergedAnchors,
            citedItems,
          )
          const messageId = `tmg_${randomUUID().replace(/-/g, '').slice(0, 12)}`
          const msgBody = `你反馈的 ${citedItems.length} 项改进已随 ${release.versionTag} 正式上线，点击下方更新日志条目即可查看详情并验收。`

          const msgIns = await client.query(
            `INSERT INTO platform_thread_messages (
               id, thread_id, author_role, author_id, author_name, body,
               rich_blocks_json, signal_id, untrusted_telemetry, scrub_applied, idempotency_key, created_at
             ) VALUES (
               $1, $2, 'platform_agent', $3, $4, $5,
               $6::jsonb, $7, TRUE, FALSE, $8, date_trunc('milliseconds', NOW())
             )
             ON CONFLICT (thread_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
             RETURNING id, seq, created_at`,
            [
              messageId,
              targetThreadId,
              authorId,
              authorName,
              msgBody,
              JSON.stringify([releaseRefBlock, actionGateBlock]),
              group.signals[0]?.signalId ?? null,
              notifyIdemKey,
            ],
          )

          if (msgIns.rows[0]) {
            targetMessageId = String(msgIns.rows[0].id)
            const msgSeq = Number(msgIns.rows[0].seq)
            targetNotifiedAt = toIso(msgIns.rows[0].created_at)
            notificationCreated = true

            await client.query(
              `UPDATE platform_threads
               SET status = 'awaiting_user',
                   unread_by_user_count = unread_by_user_count + 1,
                   last_message_seq = $2,
                   last_message_at = $3::timestamptz,
                   updated_at = date_trunc('milliseconds', NOW())
               WHERE id = $1`,
              [targetThreadId, msgSeq, targetNotifiedAt],
            )
          } else {
            const fallbackMsg = await client.query(
              `SELECT id, created_at FROM platform_thread_messages WHERE thread_id = $1 AND idempotency_key = $2`,
              [targetThreadId, notifyIdemKey],
            )
            targetMessageId = String(fallbackMsg.rows[0]!.id)
            targetNotifiedAt = toIso(fallbackMsg.rows[0]!.created_at)
          }
        }

        for (const sig of group.signals) {
          const linkId = `srl_${randomUUID().replace(/-/g, '').slice(0, 12)}`
          const sigAnchors = sig.anchorIds.length > 0 ? sig.anchorIds : mergedAnchors
          await client.query(
            `INSERT INTO signal_release_links (
               id, release_id, anchor_ids_json, signal_id, thread_id, feedback_id,
               subject, notified_message_id, notified_at, created_at
             ) VALUES (
               $1, $2, $3::jsonb, $4, $5, $6,
               $7, $8, $9::timestamptz, date_trunc('milliseconds', NOW())
             )
             ON CONFLICT (release_id, signal_id) DO NOTHING`,
            [
              linkId,
              release.id,
              JSON.stringify(sigAnchors),
              sig.signalId,
              targetThreadId,
              sig.feedbackId,
              group.subject,
              targetMessageId,
              targetNotifiedAt,
            ],
          )
        }

        notifications.push({
          subject: group.subject,
          threadId: targetThreadId,
          messageId: targetMessageId,
          anchorIds: mergedAnchors,
          signalIds: group.signals.map((s) => s.signalId),
          created: notificationCreated,
          threadCreated,
        })
      }

      if (parsed.resolveSignals) {
        const resolveNote = `Released in ${release.versionTag} (${release.id})`
        for (const sigId of uniqueSignalIds) {
          const updSig = await client.query(
            `UPDATE platform_signals
             SET status = 'resolved',
                 acked_by = COALESCE(acked_by, $2),
                 acked_at = COALESCE(acked_at, date_trunc('milliseconds', NOW())),
                 resolved_by = $2,
                 resolved_at = date_trunc('milliseconds', NOW()),
                 ack_note = COALESCE($3, ack_note),
                 updated_at = date_trunc('milliseconds', NOW())
             WHERE id = $1 AND status <> 'resolved'
             RETURNING *`,
            [sigId, authorId, resolveNote],
          )
          if (updSig.rows[0]) {
            resolvedSignals.push(mapPlatformSignalRow(updSig.rows[0]))
          }
        }
      }
    }

    const linksRes = await client.query(
      `SELECT * FROM signal_release_links WHERE release_id = $1 ORDER BY created_at ASC, id ASC`,
      [release.id],
    )

    return {
      created: !existed,
      release,
      links: linksRes.rows.map(mapSignalReleaseLinkRow),
      notifications,
      resolvedSignals,
    }
  })

  for (const sig of txResult.resolvedSignals) {
    emitPlatformSignalUpdatedLive(pool, sig, options.eventsBus)
  }

  const redactions = [...redactionSet]
  return {
    ok: true,
    created: txResult.created,
    release: txResult.release,
    links: txResult.links,
    notifications: txResult.notifications,
    resolvedSignals: txResult.resolvedSignals,
    scrubApplied: redactions.length > 0,
    redactions,
  }
}

// ---- Patch Release (`PATCH /api/bridge/v1/releases/:id`) ------------------------------------------------

export async function patchPlatformRelease(
  pool: Pool,
  releaseId: string,
  rawBody: unknown,
): Promise<{
  ok: true
  release: PlatformReleaseRecord
  scrubApplied: boolean
  redactions: string[]
}> {
  const parsed = PatchPlatformReleaseRequestSchema.parse(rawBody)
  await ensureReleasesSchema(pool)

  const redactionSet = new Set<string>()
  const updated = await withTransaction(pool, async (client) => {
    const existingRes = await client.query(
      `SELECT * FROM platform_releases WHERE id = $1 FOR UPDATE`,
      [releaseId],
    )
    const row = existingRes.rows[0]
    if (!row) {
      throw new HttpError(404, 'release_not_found', `Platform release not found: ${releaseId}`)
    }
    const current = mapReleaseRow(row)

    const sanitizeField = (
      val: string | undefined,
      fallback: string,
      maxChars: number,
      fieldName: string,
      required: boolean,
    ): string => {
      if (val === undefined) return fallback
      const r = sanitizePublicReleaseText(val, { maxChars, strict: parsed.strictPublicCopy, fieldName })
      for (const tag of r.redactions) redactionSet.add(tag)
      if (required && !r.text) {
        throw new HttpError(400, 'invalid_release_copy', `${fieldName} cannot be empty after redaction`)
      }
      return r.text
    }

    const nextVersionTag = sanitizeField(parsed.versionTag, current.versionTag, 120, 'versionTag', true)
    const nextTitle = sanitizeField(parsed.title, current.title, 200, 'title', true)
    const nextSummary = sanitizeField(parsed.summary, current.summary, 1600, 'summary', false)
    const nextPublishedAt = parsed.publishedAt
      ? new Date(parsed.publishedAt).toISOString()
      : current.publishedAt
    const nextPrNumber = parsed.prNumber !== undefined ? parsed.prNumber : current.prNumber
    const nextBuildHash = parsed.buildHash !== undefined ? parsed.buildHash : current.buildHash
    const nextStatus = parsed.status ?? current.status

    let nextItems = [...current.items]
    if (parsed.items !== undefined) {
      const s = sanitizeReleaseItems(parsed.items, { strict: parsed.strictPublicCopy })
      nextItems = s.items
      for (const tag of s.redactions) redactionSet.add(tag)
    } else if (parsed.prBody !== undefined) {
      const notes = parseReleaseNotes(parsed.prBody, {
        prNumber: nextPrNumber,
        strict: parsed.strictPublicCopy,
      })
      for (const tag of notes.redactions) redactionSet.add(tag)
      if (notes.items.length === 0) {
        throw new HttpError(
          400,
          'empty_release_notes',
          'No valid public-safe release note items could be parsed from prBody',
        )
      }
      nextItems = notes.items
    }

    if (parsed.itemPatches && parsed.itemPatches.length > 0) {
      for (const patch of parsed.itemPatches) {
        const cleanAnchor = patch.anchorId.trim().replace(/^#/, '')
        const idx = nextItems.findIndex((it) => it.anchorId === cleanAnchor)
        if (idx < 0) {
          throw new HttpError(
            404,
            'release_item_not_found',
            `Release item anchor "${cleanAnchor}" not found in release ${releaseId}`,
          )
        }
        const existingItem = nextItems[idx]!
        nextItems[idx] = {
          anchorId: existingItem.anchorId,
          category: patch.category ?? existingItem.category,
          title: sanitizeField(patch.title, existingItem.title, 200, `itemPatches[${cleanAnchor}].title`, true),
          summary: sanitizeField(
            patch.summary,
            existingItem.summary,
            800,
            `itemPatches[${cleanAnchor}].summary`,
            false,
          ),
        }
      }
    }

    const upd = await client.query(
      `UPDATE platform_releases
       SET version_tag = $2, title = $3, summary = $4, published_at = $5::timestamptz,
           pr_number = $6, build_hash = $7, items_json = $8::jsonb, status = $9,
           updated_at = date_trunc('milliseconds', NOW())
       WHERE id = $1 RETURNING *`,
      [
        releaseId,
        nextVersionTag,
        nextTitle,
        nextSummary,
        nextPublishedAt,
        nextPrNumber,
        nextBuildHash,
        JSON.stringify(nextItems),
        nextStatus,
      ],
    )
    return mapReleaseRow(upd.rows[0]!)
  })

  const redactions = [...redactionSet]
  return {
    ok: true,
    release: updated,
    scrubApplied: redactions.length > 0,
    redactions,
  }
}

export function hydrateReleaseRefBlocks(
  pool: Pool,
  messages: PlatformThreadMessage[],
): Promise<PlatformThreadMessage[]> {
  return hydrateReleaseRefBlocksWithLoader(pool, ensureReleasesSchema, messages)
}
