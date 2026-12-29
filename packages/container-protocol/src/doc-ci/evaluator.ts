// Pure Deterministic 0-Token Document CI Evaluator (`@agentrouter-top/container-protocol`).
// Single Source of Truth executed identically by:
//   - Local FS Adapter (`packages/agent-bridge/src/doc-ci/`)
//   - Cloud/S3 Runtime Adapter (`apps/container-runtime/server/domains/projects/doc-governance-*`)
//   - Browser / PGlite tests
// ZERO Node-FS / Node-only dependencies.
import type {
  DocCiFinding,
  DocCiResult,
  DocCiRuleConfig,
  DocCiVaultSnapshotInfo,
  EvaluateDocCiInput,
  VaultLinkEntry,
} from './types.ts'
import { DEFAULT_REQUIREMENTS_LEDGER_PATH } from './data-types.ts'
import { docCiMessages as msg } from './messages.ts'
import { scanUnresolvedDataLinks } from './data-table-core.ts'
import { evaluateRequirementCoveragePure } from './requirements-core.ts'
import {
  normalizeDocCiDocument,
  pushDocCiFinding,
  synthesizeLegacyDocCiRules,
  type DocCiRuleContext,
} from './shared.ts'
import {
  runNoDuplicateBlocks,
  runNoPlaceholderTokens,
  runRequiredSections,
  runTerminologyConsistency,
} from './rules-content.ts'
import { runNumericConsistency, runVaultRefIntegrity } from './rules-integrity.ts'
import { runAudiencePersonaCheck, runCustomRegex } from './rules-policy.ts'

export function resolveEffectiveDocCiRules(
  config: EvaluateDocCiInput['config'],
  rulesOverride?: readonly DocCiRuleConfig[],
): DocCiRuleConfig[] {
  if (rulesOverride && rulesOverride.length > 0) return [...rulesOverride]
  if (!config) return []
  const explicit = config.rules ?? []
  return explicit.length > 0 ? [...explicit] : synthesizeLegacyDocCiRules(config)
}

export function evaluateDocCi(input: EvaluateDocCiInput): DocCiResult {
  const startedAt = input.startedAtMs ?? Date.now()
  const locale = input.locale ?? 'en'
  const ctx: DocCiRuleContext = {
    locale,
    includeSuggestions: input.includeSuggestions ?? locale === 'zh',
  }

  const normalizedDocs = input.documents.map(normalizeDocCiDocument)
  const hasFileIds = normalizedDocs.some((d) => d.fileId !== undefined)
  const effectiveRules = resolveEffectiveDocCiRules(input.config, input.rulesOverride)
  const findings: DocCiFinding[] = []

  for (const missing of input.missingTargets ?? []) {
    pushDocCiFinding(findings, ctx, {
      ruleId: 'target-resolution',
      rule: 'file-not-found',
      severity: 'error',
      file: missing,
      fileId: hasFileIds ? null : undefined,
      line: 1,
      ...msg.targetNotFound(locale, missing),
    })
  }

  for (const skipped of input.skippedTargets ?? []) {
    pushDocCiFinding(findings, ctx, {
      ruleId: 'target-resolution',
      rule: 'file-skipped',
      severity: 'warn',
      file: skipped.label,
      fileId: hasFileIds ? null : undefined,
      line: 1,
      ...msg.targetSkipped(locale, skipped.label, skipped.bytes, skipped.maxBytes, skipped.detail),
    })
  }

  const rulesExecuted: string[] = []
  const vaultById: ReadonlyMap<string, VaultLinkEntry> = input.vaultById ?? new Map()
  const vaultLinksLoaded = Boolean(input.vaultLinksLoaded)
  const snapshotMap: ReadonlyMap<string, DocCiVaultSnapshotInfo> =
    input.vaultSnapshotInfo ?? new Map()

  for (let idx = 0; idx < effectiveRules.length; idx += 1) {
    const rule = effectiveRules[idx]!
    if (!rule.enabled || rule.severity === 'off') continue
    const ruleId = rule.id ?? `${rule.type}#${idx + 1}`
    rulesExecuted.push(ruleId)
    const sev: 'error' | 'warn' = rule.severity === 'warn' ? 'warn' : 'error'

    switch (rule.type) {
      case 'no_duplicate_blocks':
        runNoDuplicateBlocks(ruleId, sev, rule.options, normalizedDocs, findings, ctx)
        break
      case 'required_sections':
        runRequiredSections(ruleId, sev, rule.options, normalizedDocs, findings, ctx)
        break
      case 'terminology_consistency':
        runTerminologyConsistency(ruleId, sev, rule.options, normalizedDocs, findings, ctx)
        break
      case 'numeric_consistency':
        runNumericConsistency(
          ruleId,
          sev,
          rule.options,
          input.projectFacts ?? {},
          normalizedDocs,
          findings,
          ctx,
        )
        break
      case 'no_placeholder_tokens':
        runNoPlaceholderTokens(ruleId, sev, rule.options, normalizedDocs, findings, ctx)
        break
      case 'vault_ref_integrity':
        runVaultRefIntegrity(
          ruleId,
          sev,
          rule.options,
          vaultById,
          vaultLinksLoaded,
          snapshotMap,
          normalizedDocs,
          findings,
          ctx,
        )
        break
      case 'audience_persona_check':
        runAudiencePersonaCheck(
          ruleId,
          sev,
          rule.options,
          input.audiencePersona ?? null,
          input.audiencePersonaSource ?? null,
          input.personaByPath,
          normalizedDocs,
          findings,
          ctx,
        )
        break
      case 'custom_regex':
        runCustomRegex(ruleId, sev, rule.options, normalizedDocs, findings, ctx)
        break
      case 'requirement_coverage': {
        if (input.requirementsParseError) {
          pushDocCiFinding(findings, ctx, {
            ruleId,
            rule: 'requirement_coverage',
            severity: 'error',
            file: input.requirementsPath ?? DEFAULT_REQUIREMENTS_LEDGER_PATH,
            line: 1,
            message: `Malformed requirements ledger ("${input.requirementsPath ?? DEFAULT_REQUIREMENTS_LEDGER_PATH}"): ${input.requirementsParseError}`,
            suggestion: '修正 working/data/requirements.json 的 JSON 语法与必填字段后重新执行检查。',
          })
          break
        }
        const reqs = input.requirements ?? []
        if (reqs.length > 0) {
          const cov = evaluateRequirementCoveragePure({
            requirements: reqs,
            documents: normalizedDocs.map((d) => ({ label: d.label, content: d.content })),
            fileExistsMap: input.fileExistsMap,
            fileContentMap: input.fileContentMap,
            failOnNonMandatoryGaps:
              input.failOnNonMandatoryGaps ?? Boolean(rule.options.failOnNonMandatoryGaps),
          })
          for (const g of cov.gaps) {
            pushDocCiFinding(findings, ctx, {
              ruleId,
              rule: 'requirement_coverage',
              severity: sev === 'warn' && !g.mandatory ? 'warn' : g.severity,
              file: g.ownerModule ?? input.requirementsPath ?? DEFAULT_REQUIREMENTS_LEDGER_PATH,
              line: 1,
              matched: g.reqId,
              message: g.message,
              suggestion: '补齐对应章节响应与佐证引用，并更新 working/data/requirements.json 后重新执行检查。',
            })
          }
        }
        break
      }
      case 'data_link_integrity': {
        for (const doc of normalizedDocs) {
          for (const hit of scanUnresolvedDataLinks(doc.content)) {
            pushDocCiFinding(findings, ctx, {
              ruleId,
              rule: 'data_link_integrity',
              severity: sev,
              file: doc.label,
              fileId: doc.fileId,
              line: hit.line,
              matched: hit.token,
              message: `Unresolved ${hit.kind} link "${hit.token}"`,
              suggestion: '核对 working/data/* 或 facts 台账并重新编译主文档。',
            })
          }
        }
        break
      }
    }
  }

  const errors = findings.filter((f) => f.severity === 'error').length
  const warnings = findings.filter((f) => f.severity === 'warn').length
  const failOnWarn = Boolean(input.failOnWarn)

  return {
    ok: errors === 0 && (!failOnWarn || warnings === 0),
    blocked: errors > 0,
    failOnWarn,
    configLoaded: input.configLoaded,
    configPath: input.configPath,
    filesChecked: normalizedDocs.map((d) => d.label),
    rulesExecuted,
    summary: {
      errors,
      warnings,
      total: findings.length,
    },
    findings,
    durationMs: Date.now() - startedAt,
  }
}
