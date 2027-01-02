// Showcase Gallery & Fork/Remix Repository.
// Enforces defense-in-depth preview origin isolation on every read and atomic starter seeding + fork_count on fork.
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { Pool } from 'pg'
import {
  MaterialsLandedEventBodySchema,
  SHOWCASE_CATEGORY_OPTIONS,
  SafeRelativePathSchema,
  ShowcaseCategorySchema,
  ShowcaseDetailResponseSchema,
  ShowcaseForkRequestSchema,
  ShowcaseForkResponseSchema,
  ShowcaseItemSchema,
  ShowcaseListResponseSchema,
  ShowcasePreviewModeSchema,
  ShowcaseSlugSchema,
  validateShowcaseCoverImageUrl,
  validateShowcasePreviewUrl,
  type ProjectEvent,
  type SandboxArea,
  type SandboxFile,
  type ShowcaseCategory,
  type ShowcaseDetail,
  type ShowcaseDetailResponse,
  type ShowcaseForkResponse,
  type ShowcaseItem,
  type ShowcaseListResponse,
  type ShowcasePreviewMode,
  type ShowcasePreviewUrlValidationOptions,
  type ShowcaseStarterFileMeta,
} from '@agentrouter-top/container-protocol'
import type { RuntimeConfig } from '../../config.ts'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import type { ContainerStore } from '../../store.ts'
import { enrichProjectsForList } from '../personal-space/index.ts'
import { mapProjectEvent, mapSandboxFile, toIso } from '../shared/mappers.ts'
import type { ProjectAccessContext } from '../shared/types.ts'
import { ensureShowcaseSchema } from './showcase-schema.ts'

interface StoredStarterFileEntry {
  path: string
  area: SandboxArea
  mimeType: string
  summary: string
  content: string
}

export function resolveShowcasePreviewPolicy(
  config: Pick<RuntimeConfig, 'publicBaseUrl'>,
  env: Record<string, string | undefined> = process.env,
): ShowcasePreviewUrlValidationOptions {
  const forbiddenHosts: string[] = []
  if (config.publicBaseUrl) {
    try {
      const host = new URL(config.publicBaseUrl).hostname.trim().toLowerCase()
      if (host) forbiddenHosts.push(host)
    } catch {
      // ignore invalid publicBaseUrl
    }
  }
  const allowedOrigins = (env.SHOWCASE_ALLOWED_PREVIEW_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return {
    ...(allowedOrigins.length > 0 ? { allowedOrigins } : {}),
    ...(forbiddenHosts.length > 0 ? { forbiddenHosts } : {}),
  }
}

function parseTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim().slice(0, 40))
    .slice(0, 12)
}

function parseStoredStarterFiles(raw: unknown): StoredStarterFileEntry[] {
  if (!Array.isArray(raw)) return []
  const result: StoredStarterFileEntry[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const parsedPath = SafeRelativePathSchema.safeParse(rec.path)
    if (!parsedPath.success) continue
    // Always land showcase starter files in customer-visible `inputs/` (never `working/`,
    // which is hidden in `manual_release` mode via `shouldHideWorkingArea`).
    const area: SandboxArea = rec.area === 'deliverables' ? 'deliverables' : 'inputs'
    const mimeType =
      typeof rec.mimeType === 'string' && rec.mimeType.trim()
        ? rec.mimeType.trim().slice(0, 160)
        : 'text/plain; charset=utf-8'
    const summary =
      typeof rec.summary === 'string' && rec.summary.trim()
        ? rec.summary.trim().slice(0, 240)
        : path.posix.basename(parsedPath.data)
    const content = typeof rec.content === 'string' ? rec.content : ''
    result.push({
      path: parsedPath.data,
      area,
      mimeType,
      summary,
      content,
    })
  }
  return result
}

function toStarterFileMeta(entry: StoredStarterFileEntry): ShowcaseStarterFileMeta {
  return {
    path: entry.path,
    area: entry.area,
    mimeType: entry.mimeType,
    bytes: Buffer.byteLength(entry.content, 'utf8'),
    summary: entry.summary,
  }
}

function sanitizeAndMapShowcaseRow(
  row: Record<string, unknown>,
  previewPolicy: ShowcasePreviewUrlValidationOptions,
): {
  summary: ShowcaseItem
  detail: ShowcaseDetail
  starterFiles: StoredStarterFileEntry[]
} | null {
  const slugParsed = ShowcaseSlugSchema.safeParse(row.slug)
  const categoryParsed = ShowcaseCategorySchema.safeParse(row.category)
  const modeParsed = ShowcasePreviewModeSchema.safeParse(row.preview_mode)
  if (!slugParsed.success || !categoryParsed.success || !modeParsed.success) {
    return null
  }

  const previewMode: ShowcasePreviewMode = modeParsed.data
  const rawPreviewUrl = typeof row.preview_url === 'string' ? row.preview_url.trim() : null
  let safePreviewUrl: string | null = null

  if (previewMode === 'markdown') {
    if (rawPreviewUrl) {
      return null
    }
  } else {
    if (!rawPreviewUrl) return null
    const urlCheck = validateShowcasePreviewUrl(rawPreviewUrl, previewPolicy)
    if (!urlCheck.ok) {
      return null
    }
    safePreviewUrl = urlCheck.normalizedUrl
  }

  const rawCoverUrl = typeof row.cover_image_url === 'string' ? row.cover_image_url.trim() : null
  const safeCoverUrl =
    rawCoverUrl && validateShowcaseCoverImageUrl(rawCoverUrl) ? rawCoverUrl : null

  const starterFiles = parseStoredStarterFiles(row.starter_files_json)
  const baseFields = {
    slug: slugParsed.data,
    title: String(row.title ?? '').trim(),
    tagline: String(row.tagline ?? '').trim(),
    description: String(row.description ?? '').trim(),
    category: categoryParsed.data,
    tags: parseTags(row.tags_json),
    coverImageUrl: safeCoverUrl,
    previewUrl: safePreviewUrl,
    previewMode,
    starterPrompt: String(row.starter_prompt ?? '').trim(),
    authorLabel: String(row.author_label ?? '').trim() || '官方精选',
    featured: Boolean(row.featured),
    forkCount: Math.max(0, Number(row.fork_count ?? 0)),
    updatedAt: toIso(row.updated_at ?? row.created_at),
  }

  const summaryParsed = ShowcaseItemSchema.safeParse(baseFields)
  if (!summaryParsed.success) {
    return null
  }

  const detail: ShowcaseDetail = {
    ...summaryParsed.data,
    previewMarkdown:
      typeof row.preview_markdown === 'string' && row.preview_markdown.trim()
        ? row.preview_markdown
        : null,
    starterFiles: starterFiles.map(toStarterFileMeta),
  }

  return {
    summary: summaryParsed.data,
    detail,
    starterFiles,
  }
}

export async function listPublishedShowcaseItems(
  pool: Pool,
  options: {
    category?: ShowcaseCategory | 'all' | null
    previewPolicy?: ShowcasePreviewUrlValidationOptions
  } = {},
): Promise<ShowcaseListResponse> {
  await ensureShowcaseSchema(pool)
  const categoryFilter =
    options.category && options.category !== 'all' ? options.category : null
  const { rows } = categoryFilter
    ? await pool.query(
        `SELECT *
         FROM showcase_items
         WHERE published = TRUE AND category = $1
         ORDER BY featured DESC, sort_order ASC, updated_at DESC`,
        [categoryFilter],
      )
    : await pool.query(
        `SELECT *
         FROM showcase_items
         WHERE published = TRUE
         ORDER BY featured DESC, sort_order ASC, updated_at DESC`,
      )

  const policy = options.previewPolicy ?? {}
  const items: ShowcaseItem[] = []
  for (const row of rows) {
    const mapped = sanitizeAndMapShowcaseRow(row, policy)
    if (mapped) {
      items.push(mapped.summary)
    }
  }

  return ShowcaseListResponseSchema.parse({
    items,
    categories: [...SHOWCASE_CATEGORY_OPTIONS],
  })
}

export async function getPublishedShowcaseItem(
  pool: Pool,
  rawSlug: string,
  options: { previewPolicy?: ShowcasePreviewUrlValidationOptions } = {},
): Promise<ShowcaseDetailResponse> {
  const slugParsed = ShowcaseSlugSchema.safeParse(rawSlug)
  if (!slugParsed.success) {
    throw new HttpError(404, 'showcase_not_found', `Showcase item not found: ${rawSlug}`)
  }
  await ensureShowcaseSchema(pool)

  const { rows } = await pool.query(
    `SELECT * FROM showcase_items WHERE slug = $1 AND published = TRUE LIMIT 1`,
    [slugParsed.data],
  )
  const row = rows[0]
  if (!row) {
    throw new HttpError(404, 'showcase_not_found', `Showcase item not found: ${slugParsed.data}`)
  }
  const mapped = sanitizeAndMapShowcaseRow(row, options.previewPolicy ?? {})
  if (!mapped) {
    throw new HttpError(
      403,
      'showcase_preview_blocked',
      `Showcase item "${slugParsed.data}" failed external preview origin safety validation`,
    )
  }

  return ShowcaseDetailResponseSchema.parse({ item: mapped.detail })
}

export async function forkShowcaseItem(
  store: ContainerStore,
  access: ProjectAccessContext,
  identityName: string | null | undefined,
  rawSlug: string,
  rawBody: unknown,
  options: { previewPolicy?: ShowcasePreviewUrlValidationOptions } = {},
): Promise<ShowcaseForkResponse> {
  const slugParsed = ShowcaseSlugSchema.safeParse(rawSlug)
  if (!slugParsed.success) {
    throw new HttpError(404, 'showcase_not_found', `Showcase item not found: ${rawSlug}`)
  }
  const body = ShowcaseForkRequestSchema.parse(
    rawBody && typeof rawBody === 'object' ? rawBody : {},
  )

  await ensureShowcaseSchema(store.pool)
  const { rows } = await store.pool.query(
    `SELECT * FROM showcase_items WHERE slug = $1 AND published = TRUE LIMIT 1`,
    [slugParsed.data],
  )
  const row = rows[0]
  if (!row) {
    throw new HttpError(404, 'showcase_not_found', `Showcase item not found: ${slugParsed.data}`)
  }
  const mapped = sanitizeAndMapShowcaseRow(row, options.previewPolicy ?? {})
  if (!mapped) {
    throw new HttpError(
      403,
      'showcase_preview_blocked',
      `Showcase item "${slugParsed.data}" failed external preview origin safety validation`,
    )
  }

  const projectTitle = body.title?.trim() || mapped.summary.title
  const created = await store.createProject(
    access,
    {
      title: projectTitle,
      kind: 'space',
      workflowMode: 'direct',
      intakeData: {
        entry: 'showcase_fork',
        forkedFromSlug: mapped.summary.slug,
        showcaseTitle: mapped.summary.title,
        showcaseCategory: mapped.summary.category,
        starterPrompt: mapped.summary.starterPrompt,
        ...(mapped.summary.previewUrl ? { showcasePreviewUrl: mapped.summary.previewUrl } : {}),
      },
    },
    identityName,
  )

  const stagedFiles: Array<{
    fileId: string
    area: SandboxArea
    relativePath: string
    filename: string
    mimeType: string
    stored: { storageRelPath: string; bytes: number; sha256: string }
  }> = []

  try {
    for (const file of mapped.starterFiles) {
      const fileId = `fil_${randomUUID().slice(0, 12)}`
      const filename = path.posix.basename(file.path)
      const stored = await store.storage.writeProjectFile({
        subject: created.project.subject,
        projectId: created.project.id,
        area: file.area,
        fileId,
        relativePath: file.path,
        data: Buffer.from(file.content, 'utf8'),
        contentType: file.mimeType,
      })
      stagedFiles.push({
        fileId,
        area: file.area,
        relativePath: file.path,
        filename,
        mimeType: file.mimeType,
        stored,
      })
    }

    const { seededFiles, forkCount, materialsEvent } = await withTransaction(
      store.pool,
      async (client) => {
        const files: SandboxFile[] = []
        for (const staged of stagedFiles) {
          const fileRes = await client.query(
            `INSERT INTO sandbox_files (
               id, project_id, subject, area, path, filename, mime_type,
               bytes, sha256, version, uploaded_by, storage_rel_path, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'v0.1', 'agent', $10, NOW(), NOW())
             RETURNING *`,
            [
              staged.fileId,
              created.project.id,
              created.project.subject,
              staged.area,
              staged.relativePath,
              staged.filename,
              staged.mimeType,
              staged.stored.bytes,
              staged.stored.sha256,
              staged.stored.storageRelPath,
            ],
          )
          files.push(mapSandboxFile(fileRes.rows[0]!))
        }

        let emittedEvent: ProjectEvent | null = null
        if (files.length > 0) {
          const folderNames = [
            ...new Set(
              files
                .map((f) => {
                  const slashIdx = f.path.indexOf('/')
                  return slashIdx > 0 ? f.path.slice(0, slashIdx) : null
                })
                .filter((v): v is string => Boolean(v)),
            ),
          ].slice(0, 32)
          const batchId = `showcase_${mapped.summary.slug}_${randomUUID().slice(0, 8)}`
          const eventId = `evt_${randomUUID().slice(0, 12)}`
          const materialsPayload = MaterialsLandedEventBodySchema.parse({
            kind: 'materials_landed',
            batchId,
            destination: 'project',
            destinationLabel: projectTitle.slice(0, 120),
            fileCount: files.length,
            ...(folderNames.length > 0 ? { folderNames } : {}),
            files: files.map((f) => ({
              fileId: f.id,
              filename: f.filename,
              relativePath: f.path,
              bytes: f.bytes,
              mimeType: f.mimeType,
              area: f.area,
            })),
          })
          const evtRes = await client.query(
            `INSERT INTO project_events (
               id, project_id, actor_role, actor_id, actor_name, actor_meta,
               payload, card_id, card_status, idempotency_key, created_at
             ) VALUES ($1, $2, 'system', 'showcase_fork', '发现广场', '{}'::jsonb, $3::jsonb, NULL, NULL, $4, NOW())
             RETURNING *`,
            [eventId, created.project.id, JSON.stringify(materialsPayload), `showcase_fork:${batchId}`],
          )
          emittedEvent = mapProjectEvent(evtRes.rows[0]!)
          await client.query(
            `UPDATE projects
             SET last_event_seq = GREATEST(last_event_seq, $2), updated_at = NOW()
             WHERE id = $1`,
            [created.project.id, emittedEvent.seq],
          )
        }

        const forkRes = await client.query(
          `UPDATE showcase_items
           SET fork_count = fork_count + 1, updated_at = NOW()
           WHERE slug = $1 AND published = TRUE
           RETURNING fork_count`,
          [mapped.summary.slug],
        )
        const nextForkCount = forkRes.rows[0]
          ? Math.max(0, Number(forkRes.rows[0].fork_count ?? 0))
          : mapped.summary.forkCount + 1

        return { seededFiles: files, forkCount: nextForkCount, materialsEvent: emittedEvent }
      },
    )

    if (materialsEvent) {
      store.eventsBus.emit(`project:${created.project.id}`, materialsEvent)
    }

    const updatedBaseProject = materialsEvent
      ? { ...created.project, lastEventSeq: Math.max(created.project.lastEventSeq, materialsEvent.seq) }
      : created.project
    const enrichedProject =
      (await enrichProjectsForList(store, [updatedBaseProject], access))[0] ?? updatedBaseProject

    return ShowcaseForkResponseSchema.parse({
      project: enrichedProject,
      starterPrompt: mapped.summary.starterPrompt,
      forkedFromSlug: mapped.summary.slug,
      seededFiles,
      forkCount,
    })
  } catch (err) {
    for (const staged of stagedFiles) {
      await store.storage.deleteStoredFile(staged.stored.storageRelPath).catch(() => {})
    }
    await store.pool.query(`DELETE FROM projects WHERE id = $1`, [created.project.id]).catch(() => {})
    throw err
  }
}
