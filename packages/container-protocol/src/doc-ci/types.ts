// Shared Pure Schemas, Safe Path Guards & Contracts for the 4-Layer Modular Document Engineering
// & Declarative Document CI Architecture (`@agentrouter-top/container-protocol`):
//   Layer 1: Personal Vault Read-Only Reference Layer (`vault-links.json`, `ref://vault/<id>`)
//   Layer 2: Flexible Modular Source Layer (`doc-project.json`, optional & non-rigid, + Audience Persona)
//   Layer 3: Platform Native Build & Transform Contracts (`doc_assemble`)
//   Layer 4: Declarative Project-Level Document CI (`.docci.json` / `.doc-ci.json`, 8 composable rules)
//
// ZERO Node-FS / Node-only dependencies — runs identically in Container Runtime, Agent Bridge CLI,
// browser environments, and PGlite tests.
import { z } from 'zod'
import { DocDataSourceSchema, type DocAssembleDataSourceRecord, type RequirementRecord } from './data-types.ts'

export const VAULT_LINKS_FILENAME = 'vault-links.json'
export const DOC_PROJECT_FILENAME = 'doc-project.json'
export const DOC_CI_PRIMARY_FILENAME = '.docci.json'
export const DOC_CI_LEGACY_FILENAME = '.doc-ci.json'
export const AUDIENCE_PERSONA_JSON_REL_PATH = '00-facts/audience-persona.json'
export const AUDIENCE_PERSONA_MD_REL_PATH = '00-facts/audience-persona.md'

export const VAULT_AUDIENCE_PERSONA_CATEGORY = 'audience_persona'
export const VAULT_AUDIENCE_PERSONA_TAG = 'audience_persona'

export const VAULT_REF_URI_RE =
  /ref:\/\/vault\/([A-Za-z0-9._-]+)(?:#([A-Za-z0-9._\-\u4e00-\u9fff/]+))?/g

export const CHECKABLE_DOC_EXTENSIONS = new Set(['.md', '.markdown', '.txt'])
export const MAX_DOC_CI_FILES = 200
export const MAX_DOC_CI_FILE_BYTES = 2 * 1024 * 1024

export const SafeDocRelPathSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine(
    (raw) => {
      if (
        !raw ||
        raw.includes('\0') ||
        raw.startsWith('/') ||
        raw.startsWith('\\') ||
        /^[A-Za-z]:/.test(raw)
      ) {
        return false
      }
      if (/[\u0000-\u001f\u007f]/.test(raw)) return false
      const normalized = raw.replace(/\\/g, '/')
      const segs = normalized.split('/')
      if (segs.length === 0) return false
      return !segs.some((seg) => seg === '' || seg === '.' || seg === '..')
    },
    {
      message:
        'Path must be a safe relative path inside the project workspace without traversal segments',
    },
  )

// ---- Layer 1: Personal Vault Read-Only Reference Layer --------------------------------------------------

export const VaultAuthoritySchema = z.enum(['official_issued', 'reference_only', 'internal_draft'])
export type VaultAuthority = z.infer<typeof VaultAuthoritySchema>

export const VaultLinkEntrySchema = z.object({
  id: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(
      /^[A-Za-z0-9._-]+$/,
      'Vault link id must contain only alphanumeric, dot, underscore, or hyphen characters',
    ),
  title: z.string().trim().min(1).max(240),
  vaultScope: z
    .enum(['shared_customer', 'shared_studio', 'vault_item', 'external_ref'])
    .default('shared_customer'),
  vaultFileId: z.string().trim().min(1).max(128).optional(),
  vaultPath: SafeDocRelPathSchema.optional(),
  version: z.string().trim().min(1).max(64).optional(),
  authority: VaultAuthoritySchema.default('official_issued'),
  readOnly: z.boolean().default(true),
  sha256: z
    .string()
    .trim()
    .regex(/^[a-f0-9]{64}$/i, 'sha256 must be a 64-character hex string')
    .transform((s) => s.toLowerCase())
    .optional(),
  localSnapshotPath: SafeDocRelPathSchema.optional(),
  excerpt: z.string().trim().max(2000).optional(),
  notes: z.string().trim().max(1000).optional(),
})
export type VaultLinkEntry = z.infer<typeof VaultLinkEntrySchema>

export const VaultLinksFileSchema = z.object({
  version: z.number().int().positive().default(1),
  links: z.array(VaultLinkEntrySchema).max(500).default([]),
})
export type VaultLinksFile = z.infer<typeof VaultLinksFileSchema>

// ---- Layer 2: Flexible Modular Source Layer & Audience Persona Card -------------------------------------

export const AudiencePersonaCardSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  targetAudience: z.string().trim().min(1).max(500),
  evaluators: z.array(z.string().trim().min(1).max(160)).max(32).default([]),
  tone: z.string().trim().min(1).max(300).optional(),
  structurePreferences: z.array(z.string().trim().min(1).max(240)).max(32).default([]),
  decisionCriteria: z.array(z.string().trim().min(1).max(240)).max(32).default([]),
  redLines: z.array(z.string().trim().min(1).max(240)).max(32).default([]),
  forbiddenTerms: z.array(z.string().trim().min(1).max(120)).max(200).default([]),
  allowedTerms: z.array(z.string().trim().min(1).max(120)).max(200).default([]),
  requiredFocusKeywords: z.array(z.string().trim().min(1).max(120)).max(100).default([]),
})
export type AudiencePersonaCard = z.infer<typeof AudiencePersonaCardSchema>

export const DocSourceEntrySchema = z.object({
  id: z.string().trim().min(1).max(128).optional(),
  title: z.string().trim().min(1).max(240).optional(),
  path: SafeDocRelPathSchema,
  kind: z.enum(['chapter', 'fragment', 'table', 'diagram', 'appendix']).default('chapter'),
  headingLevel: z.number().int().min(1).max(6).optional(),
  owns: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
  refsOnly: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
  optional: z.boolean().default(false),
})
export type DocSourceEntry = z.infer<typeof DocSourceEntrySchema>

/** Flexible `doc-project.json` schema allowing optional `sources[]` (e.g. persona/facts-only projects). */
export const DocProjectFileSchema = z.object({
  version: z.number().int().positive().default(1),
  title: z.string().trim().min(1).max(240).optional(),
  subtitle: z.string().trim().min(1).max(240).optional(),
  outputPath: SafeDocRelPathSchema.optional(),
  manifestPath: SafeDocRelPathSchema.optional(),
  vaultLinksPath: SafeDocRelPathSchema.optional(),
  personaPath: SafeDocRelPathSchema.optional(),
  facts: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
  factsFiles: z.array(SafeDocRelPathSchema).max(50).default([]),
  requirementsPath: SafeDocRelPathSchema.optional(),
  dataFiles: z.array(SafeDocRelPathSchema).max(50).default([]),
  dataSources: z.array(DocDataSourceSchema).max(30).default([]),
  audiencePersona: AudiencePersonaCardSchema.optional(),
  sources: z.array(DocSourceEntrySchema).max(200).optional(),
})
export type DocProjectFile = z.infer<typeof DocProjectFileSchema>

/** Assembly-ready `doc-project.json` schema requiring at least one source entry. */
export const DocProjectConfigSchema = DocProjectFileSchema.extend({
  sources: z.array(DocSourceEntrySchema).min(1).max(200),
})
export type DocProjectConfig = z.infer<typeof DocProjectConfigSchema>

// ---- Layer 3: Native Assembly Contracts -----------------------------------------------------------------

export const DocCitationStyleSchema = z.enum(['inline', 'footnote', 'preserve'])
export type DocCitationStyle = z.infer<typeof DocCitationStyleSchema>

export interface DocAssembleSourceLineage {
  id: string
  path: string
  title: string | null
  kind: DocSourceEntry['kind']
  sha256: string
  bytes: number
  startLine: number
  endLine: number
  lineCount: number
  owns?: string[]
  refsOnly?: string[]
}

export interface DocAssembleVaultRefRecord {
  uri: string
  id: string
  anchor?: string
  title: string
  vaultScope: VaultLinkEntry['vaultScope']
  vaultFileId?: string
  version?: string
  authority: VaultAuthority
  sha256?: string
  citedIn: string[]
}

export interface DocAssembleDiagramRecord {
  specPath: string
  svgPath: string
  mermaidPath: string | null
  type: 'flowchart' | 'gantt' | 'matrix' | 'org_roadmap'
  title: string
  specSha256: string
  svgSha256: string
  width: number
  height: number
  rendered: boolean
  cacheHit: boolean
  citedIn: string[]
}

export interface DocAssembleManifest {
  version: 1
  assembledAt: string
  title: string | null
  projectConfigPath: string | null
  vaultLinksPath: string | null
  outputPath: string
  outputSha256: string
  bytes: number
  totalLines: number
  citationStyle: DocCitationStyle
  sources: DocAssembleSourceLineage[]
  vaultRefs: {
    resolved: DocAssembleVaultRefRecord[]
    missing: Array<{ uri: string; id: string; file: string; line: number }>
    draftAuthorityWarnings: Array<{
      uri: string
      id: string
      title: string
      file: string
      line: number
    }>
  }
  diagrams?: DocAssembleDiagramRecord[]
  missingDiagrams?: Array<{
    token: string
    path: string
    file: string
    line: number
    error: string
  }>
  unresolvedFacts: Array<{ key: string; file: string; line: number }>
  dataSources?: DocAssembleDataSourceRecord[]
  unresolvedDataRefs?: Array<{ token: string; file: string; line: number }>
  complianceMatrixEmbedded?: boolean
  audiencePersona?: {
    name?: string
    targetAudience: string
    evaluators: string[]
    redLinesCount: number
  }
}

export interface DocAssembleResult {
  ok: boolean
  outputPath: string
  manifestPath: string | null
  outputSha256: string
  bytes: number
  totalLines: number
  manifest: DocAssembleManifest
  warnings: string[]
  errors: string[]
}

// ---- Layer 4: Declarative Project-Level Document CI Contracts -------------------------------------------

export const DocCiRuleSeveritySchema = z.enum(['error', 'warn', 'off'])
export type DocCiRuleSeverity = z.infer<typeof DocCiRuleSeveritySchema>

export const DocCiRuleTypeSchema = z.enum([
  'no_duplicate_blocks',
  'required_sections',
  'terminology_consistency',
  'numeric_consistency',
  'no_placeholder_tokens',
  'vault_ref_integrity',
  'audience_persona_check',
  'custom_regex',
  'requirement_coverage',
  'data_link_integrity',
])
export type DocCiRuleType = z.infer<typeof DocCiRuleTypeSchema>

export const DocCiRuleConfigSchema = z.object({
  id: z.string().trim().min(1).max(128).optional(),
  type: DocCiRuleTypeSchema,
  severity: DocCiRuleSeveritySchema.default('error'),
  enabled: z.boolean().default(true),
  options: z.record(z.string(), z.unknown()).default({}),
})
export type DocCiRuleConfig = z.infer<typeof DocCiRuleConfigSchema>

export const DocCiFileConfigSchema = z.object({
  version: z.number().int().positive().default(1),
  prePublishGate: z.boolean().optional(),
  projectConfigPath: SafeDocRelPathSchema.optional(),
  vaultLinksPath: SafeDocRelPathSchema.optional(),
  personaPath: SafeDocRelPathSchema.optional(),
  targets: z.array(SafeDocRelPathSchema).max(100).optional(),
  rules: z.array(DocCiRuleConfigSchema).max(100).optional(),
  // Legacy PR #129 `.doc-ci.json` flat fields supported transparently for backward compatibility
  forbiddenTerms: z.array(z.string().trim().min(1).max(120)).max(200).optional(),
  allowedTerms: z.array(z.string().trim().min(1).max(120)).max(200).optional(),
  glossary: z
    .array(
      z.union([
        z.string().trim().min(1).max(120),
        z.object({
          canonical: z.string().trim().min(1).max(120),
          aliases: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
          forbiddenVariants: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
          forbidden_variants: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
        }),
      ]),
    )
    .max(200)
    .optional(),
  maxAdjacentOverlap: z.number().min(0.1).max(0.99).optional(),
  minRepeatedEntities: z.number().int().min(2).max(20).optional(),
  preserveXlsxSheets: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
})
export type DocCiFileConfig = z.infer<typeof DocCiFileConfigSchema>

export type DocCiLocale = 'en' | 'zh'

export interface DocCiDocument {
  label: string
  content: string
  lines?: string[]
  fileId?: string | null
}

export interface DocCiVaultSnapshotInfo {
  exists: boolean
  sha256: string | null
  unsafe?: boolean
}

export interface DocCiResolvedPersona {
  card: Partial<AudiencePersonaCard>
  source: string
}

export interface DocCiFinding {
  ruleId: string
  rule: DocCiRuleType | 'config-error' | 'file-not-found' | 'file-skipped'
  severity: 'error' | 'warn'
  file: string
  fileId?: string | null
  line: number
  message: string
  suggestion?: string
  matched?: string
  relatedFile?: string
  relatedLine?: number
  similarity?: number
  snippet?: string
}

export interface DocCiResult {
  ok: boolean
  blocked: boolean
  failOnWarn: boolean
  configLoaded: boolean
  configPath: string | null
  filesChecked: string[]
  rulesExecuted: string[]
  summary: {
    errors: number
    warnings: number
    total: number
  }
  findings: DocCiFinding[]
  durationMs: number
}

export interface EvaluateDocCiInput {
  configLoaded: boolean
  configPath: string | null
  config?: DocCiFileConfig | null
  rulesOverride?: readonly DocCiRuleConfig[]
  failOnWarn?: boolean
  locale?: DocCiLocale
  includeSuggestions?: boolean
  projectFacts?: Record<string, string | number | boolean>
  audiencePersona?: Partial<AudiencePersonaCard> | null
  audiencePersonaSource?: string | null
  personaByPath?: ReadonlyMap<string, DocCiResolvedPersona>
  vaultLinksLoaded?: boolean
  vaultById?: ReadonlyMap<string, VaultLinkEntry>
  vaultSnapshotInfo?: ReadonlyMap<string, DocCiVaultSnapshotInfo>
  documents: readonly DocCiDocument[]
  missingTargets?: readonly string[]
  skippedTargets?: ReadonlyArray<{ label: string; bytes?: number; maxBytes?: number; detail?: string }>
  requirements?: readonly RequirementRecord[]
  requirementsPath?: string
  requirementsParseError?: string
  fileExistsMap?: ReadonlyMap<string, boolean>
  fileContentMap?: ReadonlyMap<string, string>
  failOnNonMandatoryGaps?: boolean
  startedAtMs?: number
}

export function buildDefaultDocCiConfig(): DocCiFileConfig {
  return {
    version: 1,
    prePublishGate: false,
    targets: [],
    rules: [
      {
        id: 'no-placeholder-tokens',
        type: 'no_placeholder_tokens',
        severity: 'error',
        enabled: true,
        options: {},
      },
      {
        id: 'no-duplicate-blocks',
        type: 'no_duplicate_blocks',
        severity: 'warn',
        enabled: true,
        options: { minChars: 40, similarityThreshold: 0.85, crossFile: true },
      },
      {
        id: 'audience-persona-check',
        type: 'audience_persona_check',
        severity: 'warn',
        enabled: false,
        options: {
          requirePersonaCard: true,
          enforceForbiddenTerms: true,
          enforceRequiredKeywords: true,
        },
      },
    ],
  }
}
