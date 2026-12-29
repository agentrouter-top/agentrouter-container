// Thin Cloud/S3 Runtime Adapter for the Shared Document CI Core (`@agentrouter-top/container-protocol`).
// Delegates 100% of 8-rule deterministic evaluation to `evaluateDocCi(..., { locale: 'zh' })`,
// preserving exact Studio UI finding shapes (`fileId`, Chinese `message` + `suggestion`, `ranAt`).
import {
  VAULT_REF_URI_RE,
  evaluateDocCi,
  parseMarkdownAudiencePersonaCard,
  synthesizeLegacyDocCiRules,
  type AudiencePersonaCard,
  type DocCiFileConfig,
  type DocCiResolvedPersona,
  type DocCiRuleConfig,
  type DocCiVaultSnapshotInfo,
  type RequirementRecord,
  type VaultLinkEntry,
} from '@agentrouter-top/container-protocol'
import type {
  GovernanceDocCiFinding,
  GovernanceDocCiRunResult,
} from './doc-governance-types.ts'

export { parseMarkdownAudiencePersonaCard, synthesizeLegacyDocCiRules, VAULT_REF_URI_RE }

export interface InMemoryCiDocument {
  fileId: string | null
  label: string
  content: string
  lines: string[]
}

export type InMemorySnapshotInfo = DocCiVaultSnapshotInfo

export interface RunInMemoryDocCiInput {
  configLoaded: boolean
  configPath: string | null
  config: DocCiFileConfig
  rulesOverride?: readonly DocCiRuleConfig[]
  failOnWarn?: boolean
  projectFacts?: Record<string, string | number | boolean>
  audiencePersona?: Partial<AudiencePersonaCard> | null
  audiencePersonaSource?: string | null
  personaByPath?: ReadonlyMap<string, DocCiResolvedPersona>
  vaultLinksLoaded: boolean
  vaultById: ReadonlyMap<string, VaultLinkEntry>
  vaultSnapshotInfo?: ReadonlyMap<string, InMemorySnapshotInfo>
  documents: readonly InMemoryCiDocument[]
  missingTargets?: readonly string[]
  skippedTargets?: ReadonlyArray<{ label: string; bytes: number; maxBytes: number }>
  requirements?: readonly RequirementRecord[]
  requirementsPath?: string
  requirementsParseError?: string
  fileExistsMap?: ReadonlyMap<string, boolean>
  fileContentMap?: ReadonlyMap<string, string>
  failOnNonMandatoryGaps?: boolean
}

export function runInMemoryDocCi(input: RunInMemoryDocCiInput): GovernanceDocCiRunResult {
  const res = evaluateDocCi({
    configLoaded: input.configLoaded,
    configPath: input.configPath,
    config: input.config,
    rulesOverride: input.rulesOverride,
    failOnWarn: input.failOnWarn,
    locale: 'zh',
    includeSuggestions: true,
    projectFacts: input.projectFacts,
    audiencePersona: input.audiencePersona,
    audiencePersonaSource: input.audiencePersonaSource,
    personaByPath: input.personaByPath,
    vaultLinksLoaded: input.vaultLinksLoaded,
    vaultById: input.vaultById,
    vaultSnapshotInfo: input.vaultSnapshotInfo,
    documents: input.documents,
    missingTargets: input.missingTargets,
    skippedTargets: input.skippedTargets,
    requirements: input.requirements,
    requirementsPath: input.requirementsPath,
    requirementsParseError: input.requirementsParseError,
    fileExistsMap: input.fileExistsMap,
    fileContentMap: input.fileContentMap,
    failOnNonMandatoryGaps: input.failOnNonMandatoryGaps,
  })

  const findings: GovernanceDocCiFinding[] = res.findings.map((f) => ({
    ruleId: f.ruleId,
    rule: f.rule,
    severity: f.severity,
    file: f.file,
    fileId: f.fileId ?? null,
    line: f.line,
    message: f.message,
    suggestion: f.suggestion ?? '',
    ...(f.matched !== undefined ? { matched: f.matched } : {}),
    ...(f.relatedFile !== undefined ? { relatedFile: f.relatedFile } : {}),
    ...(f.relatedLine !== undefined ? { relatedLine: f.relatedLine } : {}),
    ...(f.similarity !== undefined ? { similarity: f.similarity } : {}),
    ...(f.snippet !== undefined ? { snippet: f.snippet } : {}),
  }))

  return {
    passed: res.ok,
    ok: res.ok,
    blocked: res.blocked,
    failOnWarn: res.failOnWarn,
    configLoaded: res.configLoaded,
    configPath: res.configPath,
    errorCount: res.summary.errors,
    warnCount: res.summary.warnings,
    summary: res.summary,
    filesChecked: res.filesChecked,
    rulesExecuted: res.rulesExecuted,
    findings,
    durationMs: res.durationMs,
    ranAt: new Date().toISOString(),
  }
}
