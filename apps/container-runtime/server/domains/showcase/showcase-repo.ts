// Showcase Gallery, Real Snapshot Publish Primitive & Fork/Remix Repository.
// Security invariants:
// - Defense-in-depth external preview origin isolation on every write and read.
// - Publish strictly excludes private `inputs/`, chat logs, `.git/`, `node_modules/`, `.env`/secret files.
// - Fork clones real filesystem snapshots (or built-in runnable HTML seeds) and emits ONE compact
//   `ui_component` (`componentType: 'remix_welcome'`) event (< 4 KB, zero filename array dump).
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { Pool } from 'pg'
import {
  RemixWelcomeComponentPropsSchema,
  SHOWCASE_CATEGORY_OPTIONS,
  SafeRelativePathSchema,
  ShowcaseCategorySchema,
  ShowcaseDetailResponseSchema,
  ShowcaseForkRequestSchema,
  ShowcaseForkResponseSchema,
  ShowcaseItemSchema,
  ShowcaseListResponseSchema,
  ShowcasePreviewModeSchema,
  ShowcasePublishRequestSchema,
  ShowcasePublishResponseSchema,
  ShowcaseSlugSchema,
  UiComponentEventBodySchema,
  isHiddenProjectFile,
  normalizePathWithoutAreaPrefix,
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
  type ShowcasePublishResponse,
  type ShowcaseStarterFileMeta,
} from '@agentrouter-top/container-protocol'
import type { RuntimeConfig } from '../../config.ts'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import type { ContainerStore } from '../../store.ts'
import { isHtmlDraftFilename } from '../artifacts/html-sandbox.ts'
import { resolveSpacePreviewSurface } from '../artifacts/space-preview-surface.ts'
import { enrichProjectsForList } from '../personal-space/index.ts'
import { mapProjectEvent, mapSandboxFile, toIso } from '../shared/mappers.ts'
import { shouldHideWorkingArea, type ProjectAccessContext } from '../shared/types.ts'
import { ensureShowcaseSchema } from './showcase-schema.ts'
import { OFFICIAL_SHOWCASE_SLUGS } from './showcase-seed.ts'
import {
  buildShowcaseCategorySummary,
  cloneShowcaseSnapshotToProject,
  inferShowcaseMimeType,
  isShowcaseExcludedPath,
  loadShowcaseSnapshot,
  writeShowcaseSnapshotAtomically,
  type LoadedShowcaseSnapshot,
  type SnapshotWriteSourceEntry,
  type StagedClonedSnapshotFile,
} from './showcase-snapshots.ts'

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

function parseQuickPrompts(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim().slice(0, 300))
    .slice(0, 5)
}

function deriveDefaultQuickPrompts(
  title: string,
  category: ShowcaseCategory,
  starterPrompt: string,
): string[] {
  const shortStarter = starterPrompt.trim().slice(0, 120)
  switch (category) {
    case 'game':
      return [
        shortStarter,
        `调整「${title.slice(0, 24)}」的数值平衡与核心玩法节奏`,
        '新增一个新关卡或特色单位，并同步更新说明与预览',
      ]
    case 'app':
      return [
        shortStarter,
        `把「${title.slice(0, 24)}」的品牌配色与文案替换成我的产品`,
        '补充移动端交互细节并新增一个核心功能模块',
      ]
    case 'tool':
      return [
        shortStarter,
        `扩展「${title.slice(0, 24)}」的字段校验规则与指标计算公式`,
        '新增可视化对比视图并支持一键导出汇总报告',
      ]
    case 'deck':
      return [
        shortStarter,
        `基于「${title.slice(0, 24)}」替换成我司最新季度经营指标`,
        '新增一页竞品对比与风险应对预案，并附演讲要点',
      ]
  }
}

function parseStoredStarterFiles(raw: unknown): StoredStarterFileEntry[] {
  if (!Array.isArray(raw)) return []
  const result: StoredStarterFileEntry[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const parsedPath = SafeRelativePathSchema.safeParse(rec.path)
    if (!parsedPath.success) continue
    // Built-in starter files land in customer-visible `deliverables/` (e.g. `preview.html`) or `inputs/`.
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

function enrichDetailWithSnapshot(
  detail: ShowcaseDetail,
  snapshot: LoadedShowcaseSnapshot | null,
): ShowcaseDetail {
  if (!snapshot) {
    return detail
  }
  const cappedFiles: ShowcaseStarterFileMeta[] = snapshot.manifest.files.slice(0, 50).map((f) => ({
    path: f.path,
    area: f.area,
    mimeType: f.mimeType,
    bytes: f.bytes,
    summary: f.summary?.trim() || path.posix.basename(f.path),
  }))
  const categorySummary =
    snapshot.manifest.categorySummary.length > 0
      ? snapshot.manifest.categorySummary
      : buildShowcaseCategorySummary(snapshot.manifest.files)
  const quickPrompts =
    detail.quickPrompts && detail.quickPrompts.length > 0
      ? detail.quickPrompts
      : snapshot.manifest.quickPrompts
  return {
    ...detail,
    starterFiles: cappedFiles,
    snapshotFileCount: snapshot.manifest.fileCount,
    categorySummary,
    ...(quickPrompts && quickPrompts.length > 0 ? { quickPrompts } : {}),
  }
}

function sanitizeAndMapShowcaseRow(
  row: Record<string, unknown>,
  previewPolicy: ShowcasePreviewUrlValidationOptions,
): {
  summary: ShowcaseItem
  detail: ShowcaseDetail
  starterFiles: StoredStarterFileEntry[]
  quickPrompts: string[]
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
  const quickPrompts = parseQuickPrompts(row.quick_prompts_json)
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
    starterFiles: starterFiles.slice(0, 50).map(toStarterFileMeta),
    ...(starterFiles.length > 0
      ? {
          snapshotFileCount: starterFiles.length,
          categorySummary: buildShowcaseCategorySummary(starterFiles),
        }
      : {}),
    ...(quickPrompts.length > 0 ? { quickPrompts } : {}),
  }

  return {
    summary: summaryParsed.data,
    detail,
    starterFiles,
    quickPrompts,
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
  options: {
    previewPolicy?: ShowcasePreviewUrlValidationOptions
    sandboxRoot?: string
  } = {},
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

  const snapshot = options.sandboxRoot
    ? await loadShowcaseSnapshot(options.sandboxRoot, slugParsed.data)
    : null
  const enrichedDetail = enrichDetailWithSnapshot(mapped.detail, snapshot)

  return ShowcaseDetailResponseSchema.parse({ item: enrichedDetail })
}

/**
 * Authenticated Space Owner / Operator publish primitive:
 * Packages a Space's real allowed `deliverables/` & `working/` files into a sanitized
 * read-only snapshot under `<sandboxRoot>/showcase-snapshots/<slug>/` while strictly
 * excluding private `inputs/`, chat logs, `.git/`, `node_modules/`, `.env`/secret files.
 */
export async function publishProjectToShowcase(
  store: ContainerStore,
  access: ProjectAccessContext,
  identityName: string | null | undefined,
  projectId: string,
  rawBody: unknown,
  options: { previewPolicy?: ShowcasePreviewUrlValidationOptions } = {},
): Promise<ShowcasePublishResponse> {
  if (access.isGuest) {
    throw new HttpError(403, 'guest_forbidden', 'Guest sessions cannot publish showcase snapshots')
  }

  const project = await store.getProjectOrThrow(projectId, access)
  const body = ShowcasePublishRequestSchema.parse(
    rawBody && typeof rawBody === 'object' ? rawBody : {},
  )

  const previewPolicy = options.previewPolicy ?? {}
  const rawPreviewUrl = typeof body.previewUrl === 'string' && body.previewUrl.trim() ? body.previewUrl.trim() : null
  let safePreviewUrl: string | null = null
  let previewMode: ShowcasePreviewMode

  if (rawPreviewUrl) {
    const check = validateShowcasePreviewUrl(rawPreviewUrl, previewPolicy)
    if (!check.ok) {
      throw new HttpError(400, 'invalid_showcase_preview_url', check.reason)
    }
    safePreviewUrl = check.normalizedUrl
    if (body.previewMode === 'markdown') {
      throw new HttpError(
        400,
        'invalid_showcase_preview_mode',
        'previewMode cannot be "markdown" when previewUrl is set',
      )
    }
    previewMode = body.previewMode ?? 'iframe_sandbox'
  } else {
    if (body.previewMode && body.previewMode !== 'markdown') {
      throw new HttpError(
        400,
        'invalid_showcase_preview_mode',
        `previewUrl is required when previewMode is "${body.previewMode}"`,
      )
    }
    previewMode = 'markdown'
  }

  await ensureShowcaseSchema(store.pool)

  const existingRes = await store.pool.query<{ owner_subject: string | null }>(
    `SELECT owner_subject FROM showcase_items WHERE slug = $1 LIMIT 1`,
    [body.slug],
  )
  const existingRow = existingRes.rows[0]
  const isOfficial = OFFICIAL_SHOWCASE_SLUGS.has(body.slug)
  if ((existingRow || isOfficial) && !access.isOperator) {
    const existingOwner = existingRow?.owner_subject ?? null
    if (isOfficial || !existingOwner || existingOwner !== access.subject) {
      throw new HttpError(
        403,
        'showcase_slug_forbidden',
        `Showcase slug "${body.slug}" is owned by another publisher`,
      )
    }
  }

  // Load real active project files directly from DB (never chat events, vault, or private inputs)
  const filesRes = await store.pool.query<{
    id: string
    area: string
    path: string
    filename: string
    mime_type: string
    bytes: string
    sha256: string
    storage_rel_path: string
  }>(
    `SELECT id, area, path, filename, mime_type, bytes, sha256, storage_rel_path
     FROM sandbox_files
     WHERE project_id = $1 AND deleted_at IS NULL AND purged_at IS NULL
     ORDER BY area ASC, path ASC`,
    [project.id],
  )

  const allowedEntries: SnapshotWriteSourceEntry[] = []
  let excludedCount = 0
  const seenAreaPath = new Set<string>()

  for (const row of filesRes.rows) {
    const area = row.area as SandboxArea
    if (area !== 'deliverables' && area !== 'working') {
      // Strictly exclude private `inputs/` and any unknown area
      excludedCount += 1
      continue
    }
    if (area === 'working' && body.includeWorking === false) {
      excludedCount += 1
      continue
    }

    const cleanedPath = normalizePathWithoutAreaPrefix(String(row.path ?? ''))
    const parsedPath = SafeRelativePathSchema.safeParse(cleanedPath)
    if (
      !parsedPath.success ||
      isShowcaseExcludedPath(parsedPath.data, {
        mimeType: row.mime_type,
        area,
        allowInputsArea: false,
      })
    ) {
      excludedCount += 1
      continue
    }

    const dedupeKey = `${area}:${parsedPath.data}`
    if (seenAreaPath.has(dedupeKey)) {
      excludedCount += 1
      continue
    }
    seenAreaPath.add(dedupeKey)

    const storageRelPath = String(row.storage_rel_path ?? '')
    const expectedSha = String(row.sha256 ?? '')
    allowedEntries.push({
      path: parsedPath.data,
      area,
      mimeType: inferShowcaseMimeType(parsedPath.data, row.mime_type),
      bytes: Math.max(0, Number(row.bytes ?? 0)),
      sha256: expectedSha,
      readBytes: () => store.storage.readStoredFile(storageRelPath, expectedSha),
    })
  }

  const title = body.title?.trim() || project.title.trim().slice(0, 120)
  const quickPrompts =
    body.quickPrompts && body.quickPrompts.length > 0
      ? body.quickPrompts.slice(0, 5)
      : deriveDefaultQuickPrompts(title, body.category, body.starterPrompt)

  const manifest = await writeShowcaseSnapshotAtomically({
    sandboxRoot: store.storage.baseDir,
    slug: body.slug,
    sourceProjectId: project.id,
    quickPrompts,
    entries: allowedEntries,
  })

  const authorLabel =
    body.authorLabel?.trim() ||
    (access.isOperator ? '官方精选' : identityName?.trim()?.slice(0, 80) || '社区创作者')
  const featured = access.isOperator ? Boolean(body.featured ?? false) : false
  const sortOrder = access.isOperator ? (body.sortOrder ?? 100) : 100
  const ownerSubject = existingRow?.owner_subject ?? (access.isOperator && isOfficial ? null : access.subject)

  const upsertRes = await store.pool.query(
    `INSERT INTO showcase_items (
       slug, title, tagline, description, category, tags_json,
       cover_image_url, preview_url, preview_mode, preview_markdown,
       starter_prompt, starter_files_json, quick_prompts_json, owner_subject,
       author_label, featured, sort_order, published, fork_count, created_at, updated_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6::jsonb,
       $7, $8, $9, $10,
       $11, '[]'::jsonb, $12::jsonb, $13,
       $14, $15, $16, TRUE, 0, NOW(), NOW()
     )
     ON CONFLICT (slug) DO UPDATE SET
       title = EXCLUDED.title,
       tagline = EXCLUDED.tagline,
       description = EXCLUDED.description,
       category = EXCLUDED.category,
       tags_json = EXCLUDED.tags_json,
       cover_image_url = EXCLUDED.cover_image_url,
       preview_url = EXCLUDED.preview_url,
       preview_mode = EXCLUDED.preview_mode,
       preview_markdown = EXCLUDED.preview_markdown,
       starter_prompt = EXCLUDED.starter_prompt,
       quick_prompts_json = EXCLUDED.quick_prompts_json,
       author_label = EXCLUDED.author_label,
       featured = EXCLUDED.featured,
       sort_order = EXCLUDED.sort_order,
       published = TRUE,
       updated_at = NOW()
     RETURNING *`,
    [
      body.slug,
      title,
      body.tagline,
      body.description,
      body.category,
      JSON.stringify(body.tags),
      body.coverImageUrl ?? null,
      safePreviewUrl,
      previewMode,
      body.previewMarkdown ?? null,
      body.starterPrompt,
      JSON.stringify(quickPrompts),
      ownerSubject,
      authorLabel,
      featured,
      sortOrder,
    ],
  )

  const mapped = sanitizeAndMapShowcaseRow(upsertRes.rows[0]!, previewPolicy)
  if (!mapped) {
    throw new HttpError(500, 'showcase_publish_failed', 'Published showcase item failed validation')
  }

  const snapshotLoaded = await loadShowcaseSnapshot(store.storage.baseDir, body.slug)
  const item = enrichDetailWithSnapshot(mapped.detail, snapshotLoaded)

  return ShowcasePublishResponseSchema.parse({
    item,
    snapshot: {
      slug: manifest.slug,
      fileCount: manifest.fileCount,
      totalBytes: manifest.totalBytes,
      excludedCount,
      categorySummary: manifest.categorySummary,
    },
  })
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
  const previewPolicy = options.previewPolicy ?? {}
  const mapped = sanitizeAndMapShowcaseRow(row, previewPolicy)
  if (!mapped) {
    throw new HttpError(
      403,
      'showcase_preview_blocked',
      `Showcase item "${slugParsed.data}" failed external preview origin safety validation`,
    )
  }

  const snapshot = await loadShowcaseSnapshot(store.storage.baseDir, mapped.summary.slug)
  const projectTitle = body.title?.trim() || mapped.summary.title
  const nowIso = new Date().toISOString()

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
        ...(mapped.summary.previewUrl
          ? {
              showcasePreviewUrl: mapped.summary.previewUrl,
              webPreviews: [
                {
                  id: `showcase:${mapped.summary.slug}`,
                  label: mapped.summary.title.slice(0, 160),
                  url: mapped.summary.previewUrl,
                  source: 'showcase_fork',
                  version: 'remix',
                  status: 'ready',
                  updatedAt: nowIso,
                },
              ],
            }
          : {}),
      },
    },
    identityName,
  )

  let stagedFiles: StagedClonedSnapshotFile[] = []

  try {
    if (snapshot && snapshot.manifest.files.length > 0) {
      stagedFiles = await cloneShowcaseSnapshotToProject({
        storage: store.storage,
        snapshot,
        subject: created.project.subject,
        projectId: created.project.id,
      })
    } else {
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
    }

    const hideWorking = shouldHideWorkingArea(created.project, access)
    const hasHtmlPreview = stagedFiles.some((f) => {
      if (hideWorking && f.area === 'working') return false
      if (isHiddenProjectFile({ filename: f.filename, path: f.relativePath, mimeType: f.mimeType })) {
        return false
      }
      return isHtmlDraftFilename(f.filename)
    })
    const hasPreview = Boolean(mapped.summary.previewUrl) || hasHtmlPreview

    const categorySummary =
      snapshot && snapshot.manifest.categorySummary.length > 0
        ? snapshot.manifest.categorySummary.slice(0, 5)
        : buildShowcaseCategorySummary(
            stagedFiles.map((f) => ({ path: f.relativePath, area: f.area, mimeType: f.mimeType })),
          )

    const quickPrompts =
      mapped.quickPrompts.length > 0
        ? mapped.quickPrompts.slice(0, 3)
        : snapshot?.manifest.quickPrompts && snapshot.manifest.quickPrompts.length > 0
          ? snapshot.manifest.quickPrompts.slice(0, 3)
          : deriveDefaultQuickPrompts(
              mapped.summary.title,
              mapped.summary.category,
              mapped.summary.starterPrompt,
            ).slice(0, 3)

    const remixProps = RemixWelcomeComponentPropsSchema.parse({
      slug: mapped.summary.slug,
      title: mapped.summary.title,
      tagline: mapped.summary.tagline,
      category: mapped.summary.category,
      coverImageUrl: mapped.summary.coverImageUrl,
      previewUrl: mapped.summary.previewUrl,
      hasPreview,
      fileCount: stagedFiles.length,
      categorySummary,
      quickPrompts,
      starterPrompt: mapped.summary.starterPrompt,
    })

    const summaryLine =
      categorySummary.length > 0
        ? `共克隆 ${stagedFiles.length} 个项目文件（${categorySummary.join(' · ')}）`
        : `共克隆 ${stagedFiles.length} 个项目文件`

    const { seededFiles, forkCount, welcomeEvent } = await withTransaction(
      store.pool,
      async (client) => {
        let files: SandboxFile[] = []
        if (stagedFiles.length > 0) {
          const rowsInput = stagedFiles.map((s) => ({
            id: s.fileId,
            area: s.area,
            path: s.relativePath,
            filename: s.filename,
            mime_type: s.mimeType,
            bytes: s.stored.bytes,
            sha256: s.stored.sha256,
            storage_rel_path: s.stored.storageRelPath,
          }))
          const fileRes = await client.query(
            `INSERT INTO sandbox_files (
               id, project_id, subject, area, path, filename, mime_type,
               bytes, sha256, version, uploaded_by, storage_rel_path, created_at, updated_at
             )
             SELECT
               r.id, $1, $2, r.area, r.path, r.filename, r.mime_type,
               r.bytes, r.sha256, 'v0.1', 'agent', r.storage_rel_path, NOW(), NOW()
             FROM jsonb_to_recordset($3::jsonb) AS r(
               id text,
               area text,
               path text,
               filename text,
               mime_type text,
               bytes bigint,
               sha256 text,
               storage_rel_path text
             )
             RETURNING *`,
            [created.project.id, created.project.subject, JSON.stringify(rowsInput)],
          )
          files = fileRes.rows.map((r) => mapSandboxFile(r))
        }

        const componentId = `uic_remix_${mapped.summary.slug.slice(0, 32)}_${randomUUID().slice(0, 8)}`
        const eventId = `evt_${randomUUID().slice(0, 12)}`
        const welcomePayload = UiComponentEventBodySchema.parse({
          kind: 'ui_component',
          componentId,
          componentType: 'remix_welcome',
          title: `已基于《${mapped.summary.title}》创建你的空间`.slice(0, 300),
          summary: summaryLine.slice(0, 4000),
          interactive: false,
          requiresBell: false,
          status: 'open',
          props: remixProps,
        })

        const evtRes = await client.query(
          `INSERT INTO project_events (
             id, project_id, actor_role, actor_id, actor_name, actor_meta,
             payload, card_id, card_status, idempotency_key, created_at
           ) VALUES ($1, $2, 'system', 'showcase_fork', '发现广场', '{}'::jsonb, $3::jsonb, NULL, NULL, $4, NOW())
           RETURNING *`,
          [eventId, created.project.id, JSON.stringify(welcomePayload), `showcase_fork:${componentId}`],
        )
        const emittedEvent: ProjectEvent = mapProjectEvent(evtRes.rows[0]!)

        await client.query(
          `UPDATE projects
           SET last_event_seq = GREATEST(last_event_seq, $2), updated_at = NOW()
           WHERE id = $1`,
          [created.project.id, emittedEvent.seq],
        )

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

        return { seededFiles: files, forkCount: nextForkCount, welcomeEvent: emittedEvent }
      },
    )

    store.eventsBus.emit(`project:${created.project.id}`, welcomeEvent)

    const updatedBaseProject = {
      ...created.project,
      lastEventSeq: Math.max(created.project.lastEventSeq, welcomeEvent.seq),
    }

    const [enrichedList, previewSurface] = await Promise.all([
      enrichProjectsForList(store, [updatedBaseProject], access),
      resolveSpacePreviewSurface({
        pool: store.pool,
        storage: store.storage,
        projectId: created.project.id,
        files: seededFiles,
        artifacts: [],
        hideWorking,
        intakeData: updatedBaseProject.intakeData,
        projectUpdatedAt: updatedBaseProject.updatedAt,
        previewPolicy,
      }),
    ])

    const enrichedProject = enrichedList[0] ?? updatedBaseProject

    return ShowcaseForkResponseSchema.parse({
      project: enrichedProject,
      starterPrompt: mapped.summary.starterPrompt,
      forkedFromSlug: mapped.summary.slug,
      seededFiles,
      forkCount,
      welcomeEvent,
      webPreviews: previewSurface.webPreviews,
      latestHtmlPreview: previewSurface.latestHtmlPreview,
      htmlPreviewCandidates: previewSurface.htmlPreviewCandidates,
    })
  } catch (err) {
    await store.storage.deleteProjectFiles(created.project.subject, created.project.id).catch(() => {})
    await store.pool.query(`DELETE FROM projects WHERE id = $1`, [created.project.id]).catch(() => {})
    throw err
  }
}
