// Showcase Gallery & Fork/Remix Kernel Protocol Schemas (public curated catalog + safe external preview).
// Security invariants:
// - Public showcase endpoints NEVER expose private user spaces, chat timelines, subjects, or secrets.
// - Playable/interactive `previewUrl` MUST point to an isolated external `https:` preview origin
//   (e.g., `https://dev-app-ad-aoe.agentrouter.art/`), NEVER inline executable HTML or the primary
//   workspace origin (`desk.agentrouter.top` / `dev-app-ad-doc.agentrouter.art`).
import { z } from 'zod'
import {
  ProjectSchema,
  SafeRelativePathSchema,
  SandboxAreaSchema,
  SandboxFileSchema,
} from './domain.ts'
import { ProjectEventSchema } from './events.ts'
import {
  SpaceHtmlPreviewCandidateSchema,
  SpaceWebPreviewItemSchema,
} from './share-comments.ts'

export const SHOWCASE_CATEGORIES = ['game', 'app', 'tool', 'deck'] as const
export const ShowcaseCategorySchema = z.enum(SHOWCASE_CATEGORIES)
export type ShowcaseCategory = z.infer<typeof ShowcaseCategorySchema>

export const SHOWCASE_CATEGORY_LABELS: Readonly<Record<ShowcaseCategory, string>> = Object.freeze({
  game: '小游戏',
  app: '交互应用',
  tool: '效率工具',
  deck: '方案汇报',
})

export const ShowcaseCategoryOptionSchema = z.object({
  id: ShowcaseCategorySchema,
  label: z.string().min(1).max(32),
})
export type ShowcaseCategoryOption = z.infer<typeof ShowcaseCategoryOptionSchema>

export const SHOWCASE_CATEGORY_OPTIONS: readonly ShowcaseCategoryOption[] = SHOWCASE_CATEGORIES.map(
  (id) => ({ id, label: SHOWCASE_CATEGORY_LABELS[id] }),
)

export const SHOWCASE_PREVIEW_MODES = ['iframe_sandbox', 'external', 'markdown'] as const
export const ShowcasePreviewModeSchema = z.enum(SHOWCASE_PREVIEW_MODES)
export type ShowcasePreviewMode = z.infer<typeof ShowcasePreviewModeSchema>

export const ShowcaseSlugSchema = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9-]{1,63}$/, 'Showcase slug must be lowercase alphanumeric with hyphens')

export const DEFAULT_SHOWCASE_FORBIDDEN_PREVIEW_HOSTS: readonly string[] = Object.freeze([
  'desk.agentrouter.top',
  'dev-app-ad-doc.agentrouter.art',
  'localhost',
  '127.0.0.1',
  '::1',
  '0.0.0.0',
])

const ISOLATED_AGENTROUTER_PREVIEW_HOST_RE = /^(?:dev-)?app-ad-[a-z0-9-]+\.agentrouter\.art$/i
const IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/

export interface ShowcasePreviewUrlValidationOptions {
  /** Optional explicit allowlist of isolated HTTPS preview origins (`https://host[:port]`). */
  allowedOrigins?: readonly string[]
  /** Extra hostnames that must NEVER be accepted as showcase preview targets (e.g. runtime self origin). */
  forbiddenHosts?: readonly string[]
}

export type ShowcasePreviewUrlValidationResult =
  | { ok: true; normalizedUrl: string; origin: string; hostname: string }
  | { ok: false; reason: string }

function normalizeHostname(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  if (!hostname) return true
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) return true
  if (hostname.endsWith('.local') || hostname.endsWith('.internal')) return true
  if (IPV4_LITERAL_RE.test(hostname) || hostname.includes(':')) return true
  return false
}

/**
 * Strictly validate the structural security invariants of an external showcase `previewUrl`:
 * `https:` only, zero control chars/whitespace, zero credentials, non-local public hostname,
 * and never a forbidden primary workspace origin (`desk.agentrouter.top`, `dev-app-ad-doc.agentrouter.art`,
 * or runtime self-origin).
 */
export function validateShowcasePreviewUrlStructure(
  rawUrl: string,
  options: Pick<ShowcasePreviewUrlValidationOptions, 'forbiddenHosts'> = {},
): ShowcasePreviewUrlValidationResult {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : ''
  if (!trimmed) {
    return { ok: false, reason: 'Preview URL must be a non-empty string' }
  }
  if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) {
    return { ok: false, reason: 'Preview URL must not contain control characters or whitespace' }
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, reason: 'Preview URL is not a valid absolute URL' }
  }

  if (parsed.protocol !== 'https:') {
    return {
      ok: false,
      reason: `Preview URL protocol "${parsed.protocol}" is forbidden (https: only)`,
    }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'Preview URL must not embed credentials' }
  }

  const hostname = normalizeHostname(parsed.hostname)
  if (isPrivateOrLocalHostname(hostname)) {
    return { ok: false, reason: `Preview URL host "${hostname}" is not a public external origin` }
  }

  const forbidden = new Set<string>(DEFAULT_SHOWCASE_FORBIDDEN_PREVIEW_HOSTS)
  for (const extra of options.forbiddenHosts ?? []) {
    const norm = normalizeHostname(extra)
    if (norm) forbidden.add(norm)
  }
  if (forbidden.has(hostname)) {
    return {
      ok: false,
      reason: `Preview URL host "${hostname}" is forbidden (must use an isolated external sandbox origin)`,
    }
  }

  return {
    ok: true,
    normalizedUrl: parsed.toString(),
    origin: parsed.origin,
    hostname,
  }
}

/**
 * Strictly validate an external showcase `previewUrl` against both structural security invariants
 * and the isolated external preview origin allowlist (`*.agentrouter.art` sandbox hosts or explicit
 * `allowedOrigins` configured via `SHOWCASE_ALLOWED_PREVIEW_ORIGINS`).
 */
export function validateShowcasePreviewUrl(
  rawUrl: string,
  options: ShowcasePreviewUrlValidationOptions = {},
): ShowcasePreviewUrlValidationResult {
  const structural = validateShowcasePreviewUrlStructure(rawUrl, options)
  if (!structural.ok) return structural

  const forbidden = new Set<string>(DEFAULT_SHOWCASE_FORBIDDEN_PREVIEW_HOSTS)
  for (const extra of options.forbiddenHosts ?? []) {
    const norm = normalizeHostname(extra)
    if (norm) forbidden.add(norm)
  }

  const explicitOrigins = (options.allowedOrigins ?? [])
    .map((o) => {
      try {
        const u = new URL(o.trim())
        return u.protocol === 'https:' && !forbidden.has(normalizeHostname(u.hostname))
          ? u.origin.toLowerCase()
          : null
      } catch {
        return null
      }
    })
    .filter((o): o is string => Boolean(o))

  const originLower = structural.origin.toLowerCase()
  const isDefaultIsolatedHost =
    ISOLATED_AGENTROUTER_PREVIEW_HOST_RE.test(structural.hostname) &&
    !forbidden.has(structural.hostname)
  const isExplicitlyAllowed = explicitOrigins.includes(originLower)

  if (!isDefaultIsolatedHost && !isExplicitlyAllowed) {
    return {
      ok: false,
      reason: `Preview URL origin "${structural.origin}" is not in the isolated external preview allowlist`,
    }
  }

  return structural
}

export function validateShowcaseCoverImageUrl(rawUrl: string): boolean {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : ''
  if (!trimmed || /[\u0000-\u001f\u007f\s]/.test(trimmed)) return false
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:') return false
    if (parsed.username || parsed.password) return false
    return !isPrivateOrLocalHostname(normalizeHostname(parsed.hostname))
  } catch {
    return false
  }
}

export const ShowcaseStarterFileMetaSchema = z.object({
  path: SafeRelativePathSchema,
  area: SandboxAreaSchema.default('inputs'),
  mimeType: z.string().min(1).max(160),
  bytes: z.number().int().nonnegative(),
  summary: z.string().min(1).max(240),
})
export type ShowcaseStarterFileMeta = z.infer<typeof ShowcaseStarterFileMetaSchema>

const ShowcaseItemCoreShape = {
  slug: ShowcaseSlugSchema,
  title: z.string().trim().min(1).max(120),
  tagline: z.string().trim().min(1).max(240),
  description: z.string().trim().min(1).max(2000),
  category: ShowcaseCategorySchema,
  tags: z.array(z.string().trim().min(1).max(40)).max(12).default([]),
  coverImageUrl: z
    .string()
    .trim()
    .refine(validateShowcaseCoverImageUrl, 'coverImageUrl must be a valid public https:// URL')
    .nullable()
    .default(null),
  previewUrl: z.string().trim().nullable().default(null),
  previewMode: ShowcasePreviewModeSchema,
  starterPrompt: z.string().trim().min(1).max(2000),
  authorLabel: z.string().trim().min(1).max(80).default('官方精选'),
  featured: z.boolean().default(false),
  forkCount: z.number().int().nonnegative().default(0),
  updatedAt: z.string().datetime(),
}

function refineShowcasePreviewInvariants(
  val: { previewMode: ShowcasePreviewMode; previewUrl: string | null },
  ctx: z.RefinementCtx,
): void {
  if (val.previewMode === 'markdown') {
    if (val.previewUrl !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['previewUrl'],
        message: 'previewUrl must be null when previewMode is "markdown"',
      })
    }
    return
  }
  if (!val.previewUrl) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['previewUrl'],
      message: `previewUrl is required when previewMode is "${val.previewMode}"`,
    })
    return
  }
  const check = validateShowcasePreviewUrlStructure(val.previewUrl)
  if (!check.ok) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['previewUrl'],
      message: check.reason,
    })
  }
}

export const ShowcaseItemSchema = z
  .object(ShowcaseItemCoreShape)
  .superRefine(refineShowcasePreviewInvariants)
export type ShowcaseItem = z.infer<typeof ShowcaseItemSchema>

export const ShowcaseDetailSchema = z
  .object({
    ...ShowcaseItemCoreShape,
    previewMarkdown: z.string().max(40_000).nullable().default(null),
    starterFiles: z.array(ShowcaseStarterFileMetaSchema).max(50).default([]),
    snapshotFileCount: z.number().int().nonnegative().optional(),
    categorySummary: z.array(z.string().trim().min(1).max(40)).max(8).optional(),
    quickPrompts: z.array(z.string().trim().min(1).max(300)).max(5).optional(),
  })
  .superRefine(refineShowcasePreviewInvariants)
export type ShowcaseDetail = z.infer<typeof ShowcaseDetailSchema>

export const RemixWelcomeComponentPropsSchema = z.object({
  slug: ShowcaseSlugSchema,
  title: z.string().trim().min(1).max(120),
  tagline: z.string().trim().min(1).max(240),
  category: ShowcaseCategorySchema,
  coverImageUrl: z
    .string()
    .trim()
    .refine(validateShowcaseCoverImageUrl, 'coverImageUrl must be a valid public https:// URL')
    .nullable()
    .default(null),
  previewUrl: z.string().trim().nullable().default(null),
  hasPreview: z.boolean(),
  fileCount: z.number().int().nonnegative(),
  categorySummary: z.array(z.string().trim().min(1).max(40)).max(8).default([]),
  quickPrompts: z.array(z.string().trim().min(1).max(300)).max(5).default([]),
  starterPrompt: z.string().trim().min(1).max(2000),
})
export type RemixWelcomeComponentProps = z.infer<typeof RemixWelcomeComponentPropsSchema>

export const ShowcaseSnapshotManifestFileSchema = z.object({
  path: SafeRelativePathSchema,
  area: SandboxAreaSchema,
  mimeType: z.string().min(1).max(160),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  summary: z.string().max(240).optional(),
})
export type ShowcaseSnapshotManifestFile = z.infer<typeof ShowcaseSnapshotManifestFileSchema>

export const ShowcaseSnapshotManifestSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  slug: ShowcaseSlugSchema,
  sourceCommit: z.string().trim().max(64).optional(),
  sourceProjectId: z.string().trim().max(128).optional(),
  packedAt: z.string().datetime(),
  fileCount: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  categorySummary: z.array(z.string().trim().min(1).max(40)).max(8).default([]),
  quickPrompts: z.array(z.string().trim().min(1).max(300)).max(5).optional(),
  files: z.array(ShowcaseSnapshotManifestFileSchema).max(2000),
})
export type ShowcaseSnapshotManifest = z.infer<typeof ShowcaseSnapshotManifestSchema>

export const ShowcasePublishRequestSchema = z.object({
  slug: ShowcaseSlugSchema,
  title: z.string().trim().min(1).max(120).optional(),
  tagline: z.string().trim().min(1).max(240),
  description: z.string().trim().min(1).max(2000),
  category: ShowcaseCategorySchema,
  tags: z.array(z.string().trim().min(1).max(40)).max(12).default([]),
  coverImageUrl: z
    .string()
    .trim()
    .refine(validateShowcaseCoverImageUrl, 'coverImageUrl must be a valid public https:// URL')
    .nullable()
    .optional(),
  previewUrl: z.string().trim().nullable().optional(),
  previewMode: ShowcasePreviewModeSchema.optional(),
  previewMarkdown: z.string().max(40_000).nullable().optional(),
  starterPrompt: z.string().trim().min(1).max(2000),
  quickPrompts: z.array(z.string().trim().min(1).max(300)).max(5).optional(),
  authorLabel: z.string().trim().min(1).max(80).optional(),
  featured: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(10_000).optional(),
  includeWorking: z.boolean().default(true),
})
export type ShowcasePublishRequest = z.input<typeof ShowcasePublishRequestSchema>

export const ShowcasePublishResponseSchema = z.object({
  item: ShowcaseDetailSchema,
  snapshot: z.object({
    slug: ShowcaseSlugSchema,
    fileCount: z.number().int().nonnegative(),
    totalBytes: z.number().int().nonnegative(),
    excludedCount: z.number().int().nonnegative(),
    categorySummary: z.array(z.string()),
  }),
})
export type ShowcasePublishResponse = z.infer<typeof ShowcasePublishResponseSchema>

export const ShowcaseListQuerySchema = z.object({
  category: z.union([ShowcaseCategorySchema, z.literal('all')]).optional(),
})
export type ShowcaseListQuery = z.infer<typeof ShowcaseListQuerySchema>

export const ShowcaseListResponseSchema = z.object({
  items: z.array(ShowcaseItemSchema),
  categories: z.array(ShowcaseCategoryOptionSchema),
})
export type ShowcaseListResponse = z.infer<typeof ShowcaseListResponseSchema>

export const ShowcaseDetailResponseSchema = z.object({
  item: ShowcaseDetailSchema,
})
export type ShowcaseDetailResponse = z.infer<typeof ShowcaseDetailResponseSchema>

export const ShowcaseForkRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
  })
  .default({})
export type ShowcaseForkRequest = z.infer<typeof ShowcaseForkRequestSchema>

export const ShowcaseForkResponseSchema = z.object({
  project: ProjectSchema,
  starterPrompt: z.string().min(1),
  forkedFromSlug: ShowcaseSlugSchema,
  seededFiles: z.array(SandboxFileSchema).default([]),
  forkCount: z.number().int().nonnegative(),
  welcomeEvent: ProjectEventSchema.nullable().optional(),
  webPreviews: z.array(SpaceWebPreviewItemSchema).default([]),
  latestHtmlPreview: SpaceHtmlPreviewCandidateSchema.nullable().default(null),
  htmlPreviewCandidates: z.array(SpaceHtmlPreviewCandidateSchema).default([]),
})
export type ShowcaseForkResponse = z.infer<typeof ShowcaseForkResponseSchema>
