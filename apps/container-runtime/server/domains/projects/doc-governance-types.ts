// Shared Schemas, Safe Path Guards & Starter Presets for XuZhang Studio Document Governance & CI.
// Strictly mirrors PR #135 (`packages/agent-bridge/src/doc-engineering-types.ts`) schemas for:
//   - `.docci.json` (backward-compatible with `.doc-ci.json`)
//   - `doc-project.json` (including `audiencePersona`, flexible optional `sources[]`)
//   - `vault-links.json` (Layer 1 read-only Personal Vault links)
//   - Reusable Personal Vault Audience & Evaluator Persona cards (`vault_items`)
import { z } from 'zod'

export const VAULT_LINKS_FILENAME = 'vault-links.json'
export const DOC_PROJECT_FILENAME = 'doc-project.json'
export const DOC_CI_PRIMARY_FILENAME = '.docci.json'
export const DOC_CI_LEGACY_FILENAME = '.doc-ci.json'
export const AUDIENCE_PERSONA_JSON_REL_PATH = '00-facts/audience-persona.json'
export const AUDIENCE_PERSONA_MD_REL_PATH = '00-facts/audience-persona.md'

export const VAULT_AUDIENCE_PERSONA_CATEGORY = 'audience_persona'
export const VAULT_AUDIENCE_PERSONA_TAG = 'audience_persona'

export const SafeGovernanceRelPathSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine(
    (raw) => {
      if (!raw || raw.includes('\0') || raw.startsWith('/') || raw.startsWith('\\') || /^[A-Za-z]:/.test(raw)) {
        return false
      }
      if (/[\u0000-\u001f\u007f]/.test(raw)) return false
      const normalized = raw.replace(/\\/g, '/')
      const segs = normalized.split('/')
      if (segs.length === 0) return false
      return !segs.some((seg) => seg === '' || seg === '.' || seg === '..')
    },
    { message: 'Path must be a safe relative path inside the project workspace without traversal segments' },
  )
  .transform((raw) => raw.replace(/\\/g, '/'))

// ---- Layer 1: Personal Vault Read-Only Reference Layer (`vault-links.json`) ------------------------------

export const VaultAuthoritySchema = z.enum(['official_issued', 'reference_only', 'internal_draft'])
export type VaultAuthority = z.infer<typeof VaultAuthoritySchema>

export const VaultLinkEntrySchema = z.object({
  id: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9._-]+$/, 'Vault link id must contain only alphanumeric, dot, underscore, or hyphen characters'),
  title: z.string().trim().min(1).max(240),
  vaultScope: z.enum(['shared_customer', 'shared_studio', 'vault_item', 'external_ref']).default('shared_customer'),
  vaultFileId: z.string().trim().min(1).max(128).optional(),
  vaultPath: SafeGovernanceRelPathSchema.optional(),
  version: z.string().trim().min(1).max(64).optional(),
  authority: VaultAuthoritySchema.default('official_issued'),
  readOnly: z.boolean().default(true),
  sha256: z
    .string()
    .trim()
    .regex(/^[a-f0-9]{64}$/i, 'sha256 must be a 64-character hex string')
    .transform((s) => s.toLowerCase())
    .optional(),
  localSnapshotPath: SafeGovernanceRelPathSchema.optional(),
  excerpt: z.string().trim().max(2000).optional(),
  notes: z.string().trim().max(1000).optional(),
})
export type VaultLinkEntry = z.infer<typeof VaultLinkEntrySchema>

export const VaultLinksFileSchema = z.object({
  version: z.number().int().positive().default(1),
  links: z.array(VaultLinkEntrySchema).max(500).default([]),
})
export type VaultLinksFile = z.infer<typeof VaultLinksFileSchema>

// ---- Layer 2: Audience & Evaluator Persona Card + Optional `doc-project.json` ----------------------------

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
  path: SafeGovernanceRelPathSchema,
  kind: z.enum(['chapter', 'fragment', 'table', 'diagram', 'appendix']).default('chapter'),
  headingLevel: z.number().int().min(1).max(6).optional(),
  owns: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
  refsOnly: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
  optional: z.boolean().default(false),
})
export type DocSourceEntry = z.infer<typeof DocSourceEntrySchema>

export const DocProjectFileSchema = z.object({
  version: z.number().int().positive().default(1),
  title: z.string().trim().min(1).max(240).optional(),
  subtitle: z.string().trim().min(1).max(240).optional(),
  outputPath: SafeGovernanceRelPathSchema.optional(),
  manifestPath: SafeGovernanceRelPathSchema.optional(),
  vaultLinksPath: SafeGovernanceRelPathSchema.optional(),
  personaPath: SafeGovernanceRelPathSchema.optional(),
  facts: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
  factsFiles: z.array(SafeGovernanceRelPathSchema).max(50).default([]),
  audiencePersona: AudiencePersonaCardSchema.optional(),
  sources: z.array(DocSourceEntrySchema).max(200).optional(),
})
export type DocProjectFile = z.infer<typeof DocProjectFileSchema>

// ---- Layer 4: Declarative Project-Level Document CI Config (`.docci.json`) -------------------------------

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
  projectConfigPath: SafeGovernanceRelPathSchema.optional(),
  vaultLinksPath: SafeGovernanceRelPathSchema.optional(),
  personaPath: SafeGovernanceRelPathSchema.optional(),
  targets: z.array(SafeGovernanceRelPathSchema).max(100).optional(),
  rules: z.array(DocCiRuleConfigSchema).max(100).optional(),
  // Legacy `.doc-ci.json` compatibility fields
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

// ---- API Request & Response Contracts --------------------------------------------------------------------

export const PutDocGovernanceBodySchema = z
  .object({
    docCi: DocCiFileConfigSchema.optional(),
    audiencePersona: AudiencePersonaCardSchema.nullable().optional(),
    docProject: DocProjectFileSchema.partial().optional(),
    vaultLinks: VaultLinksFileSchema.optional(),
  })
  .refine(
    (body) =>
      body.docCi !== undefined ||
      body.audiencePersona !== undefined ||
      body.docProject !== undefined ||
      body.vaultLinks !== undefined,
    { message: 'At least one of docCi, audiencePersona, docProject, or vaultLinks must be provided' },
  )
export type PutDocGovernanceBody = z.infer<typeof PutDocGovernanceBodySchema>

export const RunDocCiBodySchema = z.object({
  paths: z.array(SafeGovernanceRelPathSchema).max(100).optional(),
  rulesOverride: z.array(DocCiRuleConfigSchema).max(100).optional(),
  failOnWarn: z.boolean().optional(),
})
export type RunDocCiBody = z.infer<typeof RunDocCiBodySchema>

export const CreateVaultAudiencePersonaBodySchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  summary: z.string().trim().max(500).optional(),
  tags: z.array(z.string().trim().min(1).max(64)).max(24).default([]),
  persona: AudiencePersonaCardSchema,
})
export type CreateVaultAudiencePersonaBody = z.infer<typeof CreateVaultAudiencePersonaBodySchema>

export interface GovernanceDocCiFinding {
  ruleId: string
  rule: DocCiRuleType | 'config-error' | 'file-not-found' | 'file-skipped'
  severity: 'error' | 'warn'
  file: string
  fileId: string | null
  line: number
  message: string
  suggestion: string
  matched?: string
  relatedFile?: string
  relatedLine?: number
  similarity?: number
  snippet?: string
}

export interface GovernanceDocCiRunResult {
  passed: boolean
  ok: boolean
  blocked: boolean
  failOnWarn: boolean
  configLoaded: boolean
  configPath: string | null
  errorCount: number
  warnCount: number
  summary: {
    errors: number
    warnings: number
    total: number
  }
  filesChecked: string[]
  rulesExecuted: string[]
  findings: GovernanceDocCiFinding[]
  durationMs: number
  ranAt: string
}

export interface VaultLinkStatusView {
  id: string
  title: string
  vaultScope: VaultLinkEntry['vaultScope']
  vaultFileId?: string
  vaultPath?: string
  version?: string
  authority: VaultAuthority
  readOnly: boolean
  sha256?: string
  localSnapshotPath?: string
  snapshotExists: boolean
  snapshotShaMatches: boolean | null
  excerpt?: string
  notes?: string
}

export interface ProjectDocGovernanceSnapshot {
  projectId: string
  configured: {
    docCi: boolean
    docProject: boolean
    audiencePersona: boolean
    vaultLinks: boolean
  }
  paths: {
    docCi: string | null
    docProject: string | null
    audiencePersona: string | null
    vaultLinks: string | null
  }
  docCi: DocCiFileConfig
  docProject: DocProjectFile | null
  audiencePersona: AudiencePersonaCard | null
  vaultLinks: {
    version: number
    links: VaultLinkStatusView[]
  }
  availableDocuments: Array<{
    fileId: string
    area: string
    path: string
    filename: string
    bytes: number
    updatedAt: string
  }>
  lastCiRun: GovernanceDocCiRunResult | null
}

export interface VaultAudiencePersonaTemplate {
  id: string
  profileId: string
  title: string
  summary: string | null
  tags: string[]
  persona: AudiencePersonaCard
  createdAt: string
  updatedAt: string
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
