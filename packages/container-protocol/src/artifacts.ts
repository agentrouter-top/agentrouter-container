// Multi-App Declarative Artifact Substrate (`制品底座`) Protocol Contracts.
// Domain-agnostic: zero hardcoded vertical logic; any Business Container App can customize
// categories, ZIP packaging rules, public share policies, and HTML sandbox limits via
// `ContainerDefinition.artifactSubstrate`.
import path from 'node:path'
import { z } from 'zod'

// Local literal-union schemas (100% identical to SandboxArea / LifecycleBucket) keep
// `artifacts.ts` dependency-free so `catalog.ts` can import it with ZERO ESM cycles.
const ArtifactSandboxAreaSchema = z.enum(['inputs', 'working', 'deliverables'])
type ArtifactSandboxArea = z.infer<typeof ArtifactSandboxAreaSchema>
const ArtifactLifecycleBucketSchema = z.enum(['input', 'process', 'output', 'final'])
type ArtifactLifecycleBucket = z.infer<typeof ArtifactLifecycleBucketSchema>

// ---- 1. Extensible Slugs & Core Enums --------------------------------------------------------------------

/** Extensible lowercase category slug — NEVER a closed vertical enum. */
export const ARTIFACT_KIND_SLUG_REGEX = /^[a-z][a-z0-9_-]{0,47}$/
export const ArtifactKindSchema = z.string().regex(
  ARTIFACT_KIND_SLUG_REGEX,
  'Artifact kind must be a lowercase slug (1..48 chars: a-z, 0-9, _, -)',
)
export type ArtifactKind = z.infer<typeof ArtifactKindSchema>

export const DEFAULT_ARTIFACT_KINDS = ['design_draft', 'official', 'companion'] as const
export type DefaultArtifactKind = (typeof DEFAULT_ARTIFACT_KINDS)[number]

export const ARTIFACT_STATUSES = ['active', 'superseded', 'archived'] as const
export const ArtifactStatusSchema = z.enum(ARTIFACT_STATUSES)
export type ArtifactStatus = z.infer<typeof ArtifactStatusSchema>

export const ARTIFACT_PIN_MODES = ['live_head', 'pinned_version'] as const
export const ArtifactPinModeSchema = z.enum(ARTIFACT_PIN_MODES)
export type ArtifactPinMode = z.infer<typeof ArtifactPinModeSchema>

export const ARTIFACT_CREATORS = ['agent', 'customer', 'system'] as const
export const ArtifactCreatorSchema = z.enum(ARTIFACT_CREATORS)
export type ArtifactCreator = z.infer<typeof ArtifactCreatorSchema>

export const ARTIFACT_SHARE_SCOPES = ['single_artifact', 'pack'] as const
export const ArtifactShareScopeSchema = z.enum(ARTIFACT_SHARE_SCOPES)
export type ArtifactShareScope = z.infer<typeof ArtifactShareScopeSchema>

export const ARTIFACT_SHARE_VERSION_MODES = ['live_head', 'locked_snapshot'] as const
export const ArtifactShareVersionModeSchema = z.enum(ARTIFACT_SHARE_VERSION_MODES)
export type ArtifactShareVersionMode = z.infer<typeof ArtifactShareVersionModeSchema>

export const ARTIFACT_SHARE_STATUSES = ['active', 'expired', 'revoked'] as const
export const ArtifactShareStatusSchema = z.enum(ARTIFACT_SHARE_STATUSES)
export type ArtifactShareStatus = z.infer<typeof ArtifactShareStatusSchema>

export const ARTIFACT_FILE_STATES = ['available', 'trashed', 'purged', 'hidden'] as const
export const ArtifactFileStateSchema = z.enum(ARTIFACT_FILE_STATES)
export type ArtifactFileState = z.infer<typeof ArtifactFileStateSchema>

export const ARTIFACT_PREVIEW_KINDS = [
  'html_draft',
  'a4_doc',
  'pdf',
  'spreadsheet',
  'image',
  'audio',
  'markdown',
  'code',
  'binary',
] as const
export const ArtifactPreviewKindSchema = z.enum(ARTIFACT_PREVIEW_KINDS)
export type ArtifactPreviewKind = z.infer<typeof ArtifactPreviewKindSchema>

// ---- 2. Recipe-Extensible Declarative Configuration ------------------------------------------------------

export const ArtifactCategoryAccentToneSchema = z.enum([
  'glacier',
  'indigo',
  'pass',
  'neutral',
])
export type ArtifactCategoryAccentTone = z.infer<typeof ArtifactCategoryAccentToneSchema>

export const ArtifactCategoryDefinitionSchema = z.object({
  id: ArtifactKindSchema,
  label: z.string().trim().min(1).max(40),
  shortLabel: z.string().trim().min(1).max(24).optional(),
  description: z.string().trim().max(240).optional(),
  accentTone: ArtifactCategoryAccentToneSchema.default('neutral'),
  defaultIncludeInPack: z.boolean().default(false),
  autoMatchExtensions: z.array(z.string().regex(/^\.[a-z0-9]{1,12}$/)).max(16).default([]),
  autoMatchBuckets: z.array(ArtifactLifecycleBucketSchema).max(4).default([]),
  autoMatchPathPrefixes: z.array(z.string().min(1).max(120)).max(16).default([]),
  displayOrder: z.number().int().min(0).max(1000).default(100),
})
export type ArtifactCategoryDefinition = z.infer<typeof ArtifactCategoryDefinitionSchema>

export const ArtifactPackPolicySchema = z.object({
  defaultKind: z.string().min(1).max(48).default('official'),
  maxFiles: z.number().int().min(1).max(500).default(100),
  maxTotalBytes: z.number().int().min(1_048_576).max(1_073_741_824).default(209_715_200),
  includeCategorySubfoldersWhenAll: z.boolean().default(true),
  filenameTemplate: z.string().min(1).max(160).default('{projectTitle}-正式正件-{date}.zip'),
})
export type ArtifactPackPolicy = z.infer<typeof ArtifactPackPolicySchema>

export const ArtifactSharePolicySchema = z.object({
  enabled: z.boolean().default(true),
  defaultVersionMode: ArtifactShareVersionModeSchema.default('live_head'),
  allowLiveHead: z.boolean().default(true),
  allowLockedSnapshot: z.boolean().default(true),
  defaultAllowDownload: z.boolean().default(true),
  defaultExpiresDays: z.number().int().min(1).max(365).nullable().default(30),
  maxExpiresDays: z.number().int().min(1).max(365).default(365),
  allowNeverExpire: z.boolean().default(true),
  allowPackShare: z.boolean().default(true),
  allowHtmlDraftShare: z.boolean().default(true),
  requirePasscode: z.boolean().default(false),
})
export type ArtifactSharePolicy = z.infer<typeof ArtifactSharePolicySchema>

export const ArtifactHtmlSandboxPolicySchema = z.object({
  enabled: z.boolean().default(true),
  maxHtmlBytes: z.number().int().min(4096).max(10_485_760).default(2_097_152),
  allowSelectionBridge: z.boolean().default(true),
  maxChoicePayloadBytes: z.number().int().min(256).max(8192).default(2048),
})
export type ArtifactHtmlSandboxPolicy = z.infer<typeof ArtifactHtmlSandboxPolicySchema>

export const DEFAULT_ARTIFACT_PACK_POLICY: ArtifactPackPolicy = ArtifactPackPolicySchema.parse({})
export const DEFAULT_ARTIFACT_SHARE_POLICY: ArtifactSharePolicy = ArtifactSharePolicySchema.parse({})
export const DEFAULT_ARTIFACT_HTML_SANDBOX_POLICY: ArtifactHtmlSandboxPolicy =
  ArtifactHtmlSandboxPolicySchema.parse({})

export const ArtifactSubstrateConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    categories: z.array(ArtifactCategoryDefinitionSchema).min(1).max(12),
    packPolicy: ArtifactPackPolicySchema.default(DEFAULT_ARTIFACT_PACK_POLICY),
    sharePolicy: ArtifactSharePolicySchema.default(DEFAULT_ARTIFACT_SHARE_POLICY),
    htmlSandboxPolicy: ArtifactHtmlSandboxPolicySchema.default(DEFAULT_ARTIFACT_HTML_SANDBOX_POLICY),
  })
  .superRefine((val, ctx) => {
    const seen = new Set<string>()
    for (let i = 0; i < val.categories.length; i += 1) {
      const cat = val.categories[i]!
      if (seen.has(cat.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['categories', i, 'id'],
          message: `Duplicate artifact category id: "${cat.id}"`,
        })
      }
      seen.add(cat.id)
    }
  })
export type ArtifactSubstrateConfig = z.infer<typeof ArtifactSubstrateConfigSchema>
export type ArtifactSubstrateConfigInput = z.input<typeof ArtifactSubstrateConfigSchema>

export const DEFAULT_ARTIFACT_SUBSTRATE_CONFIG: ArtifactSubstrateConfig =
  ArtifactSubstrateConfigSchema.parse({
    enabled: true,
    categories: [
      {
        id: 'design_draft',
        label: 'HTML 设计稿',
        shortLabel: '设计稿',
        description: '可交互式页面骨架、版式与方案对比草稿',
        accentTone: 'glacier',
        defaultIncludeInPack: false,
        autoMatchExtensions: ['.html', '.htm'],
        autoMatchBuckets: [],
        autoMatchPathPrefixes: ['设计稿/', 'working/design/', 'design/'],
        displayOrder: 10,
      },
      {
        id: 'official',
        label: '正式正件',
        shortLabel: '正件',
        description: '可直接交付、归档与一键打包的正式成果文档',
        accentTone: 'indigo',
        defaultIncludeInPack: true,
        autoMatchExtensions: [],
        autoMatchBuckets: ['final'],
        autoMatchPathPrefixes: [],
        displayOrder: 20,
      },
      {
        id: 'companion',
        label: '个人辅助',
        shortLabel: '辅助',
        description: '内部演讲词、答辩问答与辅助参考资料（默认不打入正件包）',
        accentTone: 'neutral',
        defaultIncludeInPack: false,
        autoMatchExtensions: [],
        autoMatchBuckets: [],
        autoMatchPathPrefixes: ['辅助参考/', 'companion/', 'aux/'],
        displayOrder: 30,
      },
    ],
    packPolicy: DEFAULT_ARTIFACT_PACK_POLICY,
    sharePolicy: DEFAULT_ARTIFACT_SHARE_POLICY,
    htmlSandboxPolicy: DEFAULT_ARTIFACT_HTML_SANDBOX_POLICY,
  })

/** Resolve effective ArtifactSubstrateConfig from an optional ContainerDefinition override. */
export function resolveArtifactSubstrateConfig(
  configured?: ArtifactSubstrateConfigInput | ArtifactSubstrateConfig | null,
): ArtifactSubstrateConfig {
  if (!configured) return DEFAULT_ARTIFACT_SUBSTRATE_CONFIG
  return ArtifactSubstrateConfigSchema.parse(configured)
}

// ---- 3. Preview & Classification Helpers -----------------------------------------------------------------

const HTML_DRAFT_EXTS = new Set(['.html', '.htm'])
const A4_DOC_EXTS = new Set(['.docx', '.doc', '.rtf', '.odt', '.wps'])
const SPREADSHEET_EXTS = new Set(['.xlsx', '.xls', '.csv', '.tsv', '.ods', '.et'])
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.tif', '.tiff', '.heic', '.avif'])
const AUDIO_EXTS = new Set(['.wav', '.mp3', '.m4a', '.ogg', '.aac', '.flac', '.opus'])
const MARKDOWN_EXTS = new Set(['.md', '.markdown'])
const CODE_EXTS = new Set([
  '.txt', '.json', '.jsonl', '.yaml', '.yml', '.xml', '.sql', '.ts', '.tsx',
  '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.css', '.log', '.toml', '.ini',
])

export function classifyArtifactPreviewKind(
  filename: string,
  mimeType?: string | null,
): ArtifactPreviewKind {
  const cleanName = String(filename || '').trim().toLowerCase()
  const ext = cleanName ? path.posix.extname(cleanName) : ''
  const baseMime = String(mimeType || '').split(';')[0]?.trim().toLowerCase() ?? ''

  if (ext) {
    if (HTML_DRAFT_EXTS.has(ext)) return 'html_draft'
    if (A4_DOC_EXTS.has(ext)) return 'a4_doc'
    if (ext === '.pdf') return 'pdf'
    if (SPREADSHEET_EXTS.has(ext)) return 'spreadsheet'
    if (IMAGE_EXTS.has(ext)) return 'image'
    if (AUDIO_EXTS.has(ext)) return 'audio'
    if ((ext === '.webm' || ext === '.mp4') && baseMime.startsWith('audio/')) return 'audio'
    if (MARKDOWN_EXTS.has(ext)) return 'markdown'
    if (CODE_EXTS.has(ext)) return 'code'
  }
  if (baseMime) {
    if (baseMime === 'text/html') return 'html_draft'
    if (
      baseMime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
      baseMime === 'application/msword' ||
      baseMime === 'application/rtf' ||
      baseMime === 'text/rtf'
    ) {
      return 'a4_doc'
    }
    if (baseMime === 'application/pdf') return 'pdf'
    if (
      baseMime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
      baseMime === 'application/vnd.ms-excel' ||
      baseMime === 'text/csv'
    ) {
      return 'spreadsheet'
    }
    if (baseMime.startsWith('image/') && baseMime !== 'image/svg+xml') return 'image'
    if (baseMime.startsWith('audio/')) return 'audio'
    if (baseMime === 'text/markdown' || baseMime === 'text/x-markdown') return 'markdown'
    if (baseMime.startsWith('text/') || baseMime === 'application/json') return 'code'
  }
  return 'binary'
}

const COMPANION_ROLE_RE = /(?:companion|aux|auxiliary|internal|speaker|notes|prep|cheat|辅助|演讲|讲稿|答辩)/i

/** Deterministically infer an artifact's logical category and default pack membership from config. */
export function inferArtifactKindForFile(
  file: {
    filename: string
    path: string
    mimeType?: string | null
    lifecycleBucket?: ArtifactLifecycleBucket | null
    area?: ArtifactSandboxArea | null
    role?: string | null
    explicitKind?: ArtifactKind | null
    explicitIncludeInPack?: boolean | null
  },
  config: ArtifactSubstrateConfig = DEFAULT_ARTIFACT_SUBSTRATE_CONFIG,
): { kind: ArtifactKind; includeInPack: boolean } {
  const byId = new Map(config.categories.map((c) => [c.id, c]))
  const ordered = [...config.categories].sort((a, b) => a.displayOrder - b.displayOrder)

  if (file.explicitKind) {
    const matchedCat = byId.get(file.explicitKind)
    return {
      kind: file.explicitKind,
      includeInPack: file.explicitIncludeInPack ?? matchedCat?.defaultIncludeInPack ?? false,
    }
  }

  const ext = path.posix.extname(String(file.filename || '').trim().toLowerCase())
  const normPath = String(file.path || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase()
  const baseMime = String(file.mimeType || '').split(';')[0]?.trim().toLowerCase() ?? ''

  // 1. Extension match (e.g. .html/.htm -> design_draft)
  if (ext) {
    for (const cat of ordered) {
      if (cat.autoMatchExtensions.some((e) => e.toLowerCase() === ext)) {
        return {
          kind: cat.id,
          includeInPack: file.explicitIncludeInPack ?? cat.defaultIncludeInPack,
        }
      }
    }
  }
  if (baseMime === 'text/html' && byId.has('design_draft')) {
    const cat = byId.get('design_draft')!
    return {
      kind: cat.id,
      includeInPack: file.explicitIncludeInPack ?? cat.defaultIncludeInPack,
    }
  }

  // 2. Role hint match for companion/aux deliverables
  if (file.role && COMPANION_ROLE_RE.test(file.role) && byId.has('companion')) {
    const cat = byId.get('companion')!
    return {
      kind: cat.id,
      includeInPack: file.explicitIncludeInPack ?? cat.defaultIncludeInPack,
    }
  }

  // 3. Path prefix match (e.g. 设计稿/, 辅助参考/, companion/)
  for (const cat of ordered) {
    if (
      cat.autoMatchPathPrefixes.some((prefix) => {
        const cleanPrefix = prefix.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase()
        return normPath.startsWith(cleanPrefix) || normPath.includes(`/${cleanPrefix}`)
      })
    ) {
      return {
        kind: cat.id,
        includeInPack: file.explicitIncludeInPack ?? cat.defaultIncludeInPack,
      }
    }
  }

  // 4. Lifecycle bucket match (e.g. final -> official)
  if (file.lifecycleBucket) {
    for (const cat of ordered) {
      if (cat.autoMatchBuckets.includes(file.lifecycleBucket)) {
        return {
          kind: cat.id,
          includeInPack: file.explicitIncludeInPack ?? cat.defaultIncludeInPack,
        }
      }
    }
  }

  // 5. Fallback: default pack kind ('official') if present, else first category
  const fallbackCat =
    byId.get(config.packPolicy.defaultKind) ??
    byId.get('official') ??
    ordered[0]!
  return {
    kind: fallbackCat.id,
    includeInPack: file.explicitIncludeInPack ?? fallbackCat.defaultIncludeInPack,
  }
}

// ---- 4. Core Domain & Enriched DTO Schemas ---------------------------------------------------------------

export const ProjectArtifactSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  subject: z.string().min(1),
  fileId: z.string().min(1),
  kind: ArtifactKindSchema,
  title: z.string().trim().min(1).max(200),
  summary: z.string().max(500).default(''),
  status: ArtifactStatusSchema,
  pinMode: ArtifactPinModeSchema,
  pinnedVersionNum: z.number().int().positive().nullable().default(null),
  includeInPack: z.boolean(),
  displayOrder: z.number().int().min(0).max(10_000).default(0),
  createdBy: ArtifactCreatorSchema,
  metadata: z.record(z.string(), z.unknown()).default({}),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type ProjectArtifact = z.infer<typeof ProjectArtifactSchema>

export const ProjectArtifactViewSchema = ProjectArtifactSchema.extend({
  fileState: ArtifactFileStateSchema,
  filename: z.string().min(1),
  path: z.string().min(1),
  area: ArtifactSandboxAreaSchema,
  lifecycleBucket: ArtifactLifecycleBucketSchema.nullable().default(null),
  mimeType: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  previewKind: ArtifactPreviewKindSchema,
  currentVersionNum: z.number().int().positive(),
  effectiveVersionNum: z.number().int().positive(),
  versionLabel: z.string().min(1).max(64),
  versionCount: z.number().int().positive(),
  activeShareCount: z.number().int().nonnegative().default(0),
  hasActiveShare: z.boolean().default(false),
})
export type ProjectArtifactView = z.infer<typeof ProjectArtifactViewSchema>

export const ArtifactCountsSchema = z.object({
  all: z.number().int().nonnegative(),
  byKind: z.record(z.string(), z.number().int().nonnegative()),
  shared: z.number().int().nonnegative(),
})
export type ArtifactCounts = z.infer<typeof ArtifactCountsSchema>

/**
 * Security Invariant: LockedManifestItemSchema NEVER contains `storageRelPath`, `subject`,
 * `projectId`, or raw repository `path`. Storage blobs are resolved server-side from
 * `(project_id, file_id, version_num, sha256)` against `sandbox_files` & `sandbox_file_versions`.
 */
export const LockedManifestItemSchema = z.object({
  artifactId: z.string().min(1),
  fileId: z.string().min(1),
  kind: ArtifactKindSchema,
  title: z.string().min(1).max(200),
  versionNum: z.number().int().positive(),
  versionLabel: z.string().min(1).max(64),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  filename: z.string().min(1).max(260),
  mimeType: z.string().min(1).max(200),
  bytes: z.number().int().nonnegative(),
}).strict()
export type LockedManifestItem = z.infer<typeof LockedManifestItemSchema>

/** Safe owner-facing share summary — NEVER includes plaintext `token` or `tokenHash`. */
export const ArtifactShareLinkSummarySchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  tokenPrefix: z.string().min(1).max(16),
  scope: ArtifactShareScopeSchema,
  artifactId: z.string().min(1).nullable().default(null),
  packKind: z.string().min(1).max(48).nullable().default(null),
  title: z.string().max(200),
  versionMode: ArtifactShareVersionModeSchema,
  allowDownload: z.boolean(),
  hasPasscode: z.boolean(),
  status: ArtifactShareStatusSchema,
  expiresAt: z.string().datetime().nullable().default(null),
  revokedAt: z.string().datetime().nullable().default(null),
  viewCount: z.number().int().nonnegative(),
  lastViewedAt: z.string().datetime().nullable().default(null),
  lockedItemCount: z.number().int().nonnegative().nullable().default(null),
  lockedVersionLabel: z.string().max(64).nullable().default(null),
  createdBy: z.string().min(1),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type ArtifactShareLinkSummary = z.infer<typeof ArtifactShareLinkSummarySchema>

// ---- 5. Request / Response Contracts (Customer, Bridge & Public Share) -----------------------------------

export const UpsertProjectArtifactInputSchema = z
  .object({
    artifactId: z.string().trim().min(1).max(64).optional(),
    fileId: z.string().trim().min(1).max(128).optional(),
    kind: ArtifactKindSchema.optional(),
    title: z.string().trim().min(1).max(200).optional(),
    summary: z.string().trim().max(500).optional(),
    pinMode: ArtifactPinModeSchema.optional(),
    pinnedVersionNum: z.number().int().positive().nullable().optional(),
    includeInPack: z.boolean().optional(),
    displayOrder: z.number().int().min(0).max(10_000).optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .refine((v) => Boolean(v.fileId || v.artifactId), {
    message: 'Either fileId or artifactId is required',
  })
  .superRefine((v, ctx) => {
    if (v.pinMode === 'pinned_version' && !v.pinnedVersionNum) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pinnedVersionNum'],
        message: 'pinnedVersionNum is required when pinMode is "pinned_version"',
      })
    }
    if (v.pinMode === 'live_head' && v.pinnedVersionNum !== undefined && v.pinnedVersionNum !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pinnedVersionNum'],
        message: 'pinnedVersionNum must be omitted or null when pinMode is "live_head"',
      })
    }
    if (v.metadata && Buffer.byteLength(JSON.stringify(v.metadata), 'utf8') > 8192) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['metadata'],
        message: 'metadata exceeds 8 KB limit',
      })
    }
  })
export type UpsertProjectArtifactInput = z.input<typeof UpsertProjectArtifactInputSchema>

export const UpsertProjectArtifactResponseSchema = z.object({
  artifact: ProjectArtifactViewSchema,
  created: z.boolean(),
})
export type UpsertProjectArtifactResponse = z.infer<typeof UpsertProjectArtifactResponseSchema>

export const PatchProjectArtifactInputSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    summary: z.string().trim().max(500).optional(),
    kind: ArtifactKindSchema.optional(),
    includeInPack: z.boolean().optional(),
    displayOrder: z.number().int().min(0).max(10_000).optional(),
    pinMode: ArtifactPinModeSchema.optional(),
    pinnedVersionNum: z.number().int().positive().nullable().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.pinMode === 'pinned_version' && !v.pinnedVersionNum) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pinnedVersionNum'],
        message: 'pinnedVersionNum is required when pinMode is "pinned_version"',
      })
    }
    if (v.pinMode === 'live_head' && v.pinnedVersionNum !== undefined && v.pinnedVersionNum !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pinnedVersionNum'],
        message: 'pinnedVersionNum must be null/omitted when pinMode is "live_head"',
      })
    }
  })
export type PatchProjectArtifactInput = z.input<typeof PatchProjectArtifactInputSchema>

export const PatchProjectArtifactResponseSchema = z.object({
  artifact: ProjectArtifactViewSchema,
})
export type PatchProjectArtifactResponse = z.infer<typeof PatchProjectArtifactResponseSchema>

export const ListProjectArtifactsQuerySchema = z.object({
  kind: ArtifactKindSchema.optional(),
  status: z.enum(['active', 'superseded', 'archived', 'all']).default('active'),
  includeStale: z.boolean().default(false),
})
export type ListProjectArtifactsQuery = z.input<typeof ListProjectArtifactsQuerySchema>

export const ListProjectArtifactsResponseSchema = z.object({
  projectId: z.string().min(1),
  config: ArtifactSubstrateConfigSchema.optional(),
  artifacts: z.array(ProjectArtifactViewSchema),
  counts: ArtifactCountsSchema,
})
export type ListProjectArtifactsResponse = z.infer<typeof ListProjectArtifactsResponseSchema>

export const ArchiveProjectArtifactInputSchema = z.object({
  status: z.enum(['archived', 'superseded']).default('archived'),
  reason: z.string().trim().max(300).optional(),
})
export type ArchiveProjectArtifactInput = z.input<typeof ArchiveProjectArtifactInputSchema>

export const ArchiveProjectArtifactResponseSchema = z.object({
  artifact: ProjectArtifactViewSchema,
  archived: z.literal(true),
})
export type ArchiveProjectArtifactResponse = z.infer<typeof ArchiveProjectArtifactResponseSchema>

const PasscodeFieldSchema = z
  .string()
  .trim()
  .refine(
    (v) => v.length === 0 || (v.length >= 4 && v.length <= 32 && !/[\u0000-\u001f\u007f]/.test(v)),
    '访问密码长度需为 4 至 32 位可见字符',
  )
  .nullable()
  .optional()

export const CreateArtifactShareRequestSchema = z
  .object({
    scope: ArtifactShareScopeSchema,
    artifactId: z.string().trim().min(1).max(64).optional(),
    packKind: z.string().trim().min(1).max(48).optional(),
    title: z.string().trim().min(1).max(200).optional(),
    versionMode: ArtifactShareVersionModeSchema.optional(),
    allowDownload: z.boolean().optional(),
    expiresInDays: z.number().int().min(1).max(365).nullable().optional(),
    passcode: PasscodeFieldSchema,
  })
  .superRefine((v, ctx) => {
    if (v.scope === 'single_artifact' && !v.artifactId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['artifactId'],
        message: 'artifactId is required when scope is "single_artifact"',
      })
    }
    if (v.scope === 'pack' && v.artifactId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['artifactId'],
        message: 'artifactId must not be set when scope is "pack"',
      })
    }
  })
export type CreateArtifactShareRequest = z.input<typeof CreateArtifactShareRequestSchema>

export const CreateArtifactShareResponseSchema = z.object({
  share: ArtifactShareLinkSummarySchema,
  token: z.string().min(1),
  shareUrl: z.string().min(1),
})
export type CreateArtifactShareResponse = z.infer<typeof CreateArtifactShareResponseSchema>

export const ListArtifactSharesQuerySchema = z.object({
  artifactId: z.string().trim().min(1).max(64).optional(),
  scope: ArtifactShareScopeSchema.optional(),
  includeRevoked: z.boolean().default(false),
})
export type ListArtifactSharesQuery = z.input<typeof ListArtifactSharesQuerySchema>

export const ListArtifactSharesResponseSchema = z.object({
  projectId: z.string().min(1),
  shares: z.array(ArtifactShareLinkSummarySchema),
})
export type ListArtifactSharesResponse = z.infer<typeof ListArtifactSharesResponseSchema>

export const UpdateArtifactShareRequestSchema = z.object({
  versionMode: ArtifactShareVersionModeSchema.optional(),
  refreshSnapshot: z.boolean().optional(),
  allowDownload: z.boolean().optional(),
  expiresInDays: z.number().int().min(1).max(365).nullable().optional(),
  title: z.string().trim().min(1).max(200).optional(),
})
export type UpdateArtifactShareRequest = z.input<typeof UpdateArtifactShareRequestSchema>

export const UpdateArtifactShareResponseSchema = z.object({
  share: ArtifactShareLinkSummarySchema,
})
export type UpdateArtifactShareResponse = z.infer<typeof UpdateArtifactShareResponseSchema>

export const RevokeArtifactShareResponseSchema = z.object({
  revoked: z.literal(true),
  id: z.string().min(1),
  shareId: z.string().min(1),
  revokedAt: z.string().datetime(),
})
export type RevokeArtifactShareResponse = z.infer<typeof RevokeArtifactShareResponseSchema>

export const UnlockArtifactShareRequestSchema = z.object({
  passcode: z.string().trim().min(1, '请输入访问密码').max(64),
})
export type UnlockArtifactShareRequest = z.input<typeof UnlockArtifactShareRequestSchema>

export const UnlockArtifactShareResponseSchema = z.object({
  ok: z.literal(true),
  unlocked: z.literal(true),
  shareAccessToken: z.string().min(1),
  expiresAt: z.string().datetime().nullable(),
})
export type UnlockArtifactShareResponse = z.infer<typeof UnlockArtifactShareResponseSchema>

/**
 * STRICT PUBLIC ALLOWLIST DTO — ZERO tenant/internal fields!
 * Strictly forbids `projectId`, `subject`, `ownerSubject`, `accountId`, `billingAccountId`,
 * `fileId`, `storageRelPath`, `path`, `events`, `inputs`, or `working`.
 */
export const PublicArtifactShareItemSchema = z
  .object({
    artifactId: z.string().min(1),
    kind: ArtifactKindSchema,
    kindLabel: z.string().min(1).max(40),
    title: z.string().min(1).max(200),
    summary: z.string().max(500),
    filename: z.string().min(1).max(260),
    mimeType: z.string().min(1).max(200),
    previewKind: ArtifactPreviewKindSchema,
    bytes: z.number().int().nonnegative(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    versionNum: z.number().int().positive(),
    versionLabel: z.string().min(1).max(64),
    updatedAt: z.string().datetime(),
    contentUrl: z.string().min(1),
    previewPdfUrl: z.string().min(1).nullable(),
    htmlPreviewUrl: z.string().min(1).nullable(),
  })
  .strict()
export type PublicArtifactShareItem = z.infer<typeof PublicArtifactShareItemSchema>

export const PublicArtifactShareViewSchema = z
  .object({
    shareKind: z.literal('artifact'),
    scope: ArtifactShareScopeSchema,
    title: z.string().max(200),
    versionMode: ArtifactShareVersionModeSchema,
    allowDownload: z.boolean(),
    requiresPasscode: z.boolean(),
    unlocked: z.boolean(),
    expiresAt: z.string().datetime().nullable(),
    packDownloadUrl: z.string().min(1).nullable(),
    artifacts: z.array(PublicArtifactShareItemSchema),
  })
  .strict()
export type PublicArtifactShareView = z.infer<typeof PublicArtifactShareViewSchema>

// ---- 6. SSE Event Payloads -------------------------------------------------------------------------------

export const ArtifactSseUpsertedPayloadSchema = z.object({
  projectId: z.string().min(1),
  reason: z.enum(['created', 'updated', 'version_bumped', 'restored']),
  artifact: ProjectArtifactViewSchema,
  counts: ArtifactCountsSchema,
})
export type ArtifactSseUpsertedPayload = z.infer<typeof ArtifactSseUpsertedPayloadSchema>

export const ArtifactSseArchivedPayloadSchema = z.object({
  projectId: z.string().min(1),
  reason: z.enum(['archived', 'superseded', 'trashed', 'purged']),
  artifactId: z.string().min(1),
  fileId: z.string().min(1),
  area: ArtifactSandboxAreaSchema.optional(),
  counts: ArtifactCountsSchema,
})
export type ArtifactSseArchivedPayload = z.infer<typeof ArtifactSseArchivedPayloadSchema>
