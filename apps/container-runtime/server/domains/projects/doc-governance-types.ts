// Runtime API Contracts for XuZhang Studio Document Governance & CI.
// Shared Layer 1–4 Document Engineering schemas & constants live in `@agentrouter-top/container-protocol`.
import { z } from 'zod'
import {
  AUDIENCE_PERSONA_JSON_REL_PATH,
  AUDIENCE_PERSONA_MD_REL_PATH,
  AudiencePersonaCardSchema,
  DOC_CI_LEGACY_FILENAME,
  DOC_CI_PRIMARY_FILENAME,
  DOC_PROJECT_FILENAME,
  DocCiFileConfigSchema,
  DocCiRuleConfigSchema,
  DocCiRuleSeveritySchema,
  DocCiRuleTypeSchema,
  DocProjectFileSchema,
  DocSourceEntrySchema,
  SafeDocRelPathSchema,
  VAULT_AUDIENCE_PERSONA_CATEGORY,
  VAULT_AUDIENCE_PERSONA_TAG,
  VAULT_LINKS_FILENAME,
  VaultAuthoritySchema,
  VaultLinkEntrySchema,
  VaultLinksFileSchema,
  buildDefaultDocCiConfig,
  type AudiencePersonaCard,
  type DocCiFileConfig,
  type DocCiRuleConfig,
  type DocCiRuleSeverity,
  type DocCiRuleType,
  type DocProjectFile,
  type DocSourceEntry,
  type VaultAuthority,
  type VaultLinkEntry,
  type VaultLinksFile,
} from '@agentrouter-top/container-protocol'

export {
  AUDIENCE_PERSONA_JSON_REL_PATH,
  AUDIENCE_PERSONA_MD_REL_PATH,
  AudiencePersonaCardSchema,
  DOC_CI_LEGACY_FILENAME,
  DOC_CI_PRIMARY_FILENAME,
  DOC_PROJECT_FILENAME,
  DocCiFileConfigSchema,
  DocCiRuleConfigSchema,
  DocCiRuleSeveritySchema,
  DocCiRuleTypeSchema,
  DocProjectFileSchema,
  DocSourceEntrySchema,
  SafeDocRelPathSchema as SafeGovernanceRelPathSchema,
  VAULT_AUDIENCE_PERSONA_CATEGORY,
  VAULT_AUDIENCE_PERSONA_TAG,
  VAULT_LINKS_FILENAME,
  VaultAuthoritySchema,
  VaultLinkEntrySchema,
  VaultLinksFileSchema,
  buildDefaultDocCiConfig,
  type AudiencePersonaCard,
  type DocCiFileConfig,
  type DocCiRuleConfig,
  type DocCiRuleSeverity,
  type DocCiRuleType,
  type DocProjectFile,
  type DocSourceEntry,
  type VaultAuthority,
  type VaultLinkEntry,
  type VaultLinksFile,
}

// ---- Runtime HTTP API Request & Response Contracts ------------------------------------------------------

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
  paths: z.array(SafeDocRelPathSchema).max(100).optional(),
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
