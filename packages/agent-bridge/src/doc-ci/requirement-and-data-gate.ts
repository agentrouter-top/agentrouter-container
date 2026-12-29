// Post-evaluation Requirement Coverage ("0 漏指标"), Facts-Ledger Conflict, and Data-Link Integrity
// augmentation for `runSandboxDocCi` (keeps `doc-ci/runner.ts` strictly < 420L).
import { scanFactsConflicts } from '../facts-ledger/conflict-scanner.ts'
import {
  evaluateRequirementCoverage,
  type RequirementCoverageCheckResult,
} from '../facts-ledger/requirements-gate.ts'
import { DEFAULT_FACTS_LEDGER_PATH, loadFactsLedger } from '../facts-ledger/store.ts'
import { scanUnresolvedDataLinks } from '../doc-data-sources.ts'
import type { DocCiDocument, DocCiFinding, DocCiResult, DocCiRuleConfig } from '../doc-engineering-types.ts'

export interface AugmentDocCiOptions {
  sandboxRoot: string
  result: DocCiResult
  activeRules: readonly DocCiRuleConfig[]
  documents: readonly DocCiDocument[]
  targetRelPaths: readonly string[]
  requirementsPath?: string
  ledgerPath?: string
  failOnNonMandatoryGaps?: boolean
  emitComplianceMatrix?: boolean
  complianceMatrixOutputPath?: string
  failOnWarn?: boolean
  prePublishGate?: boolean
}

export interface AugmentedDocCiResult extends DocCiResult {
  requirementCoverage?: RequirementCoverageCheckResult
}

export async function augmentDocCiWithRequirementsAndData(
  opts: AugmentDocCiOptions,
): Promise<AugmentedDocCiResult> {
  const findings: DocCiFinding[] = [...opts.result.findings]
  const rulesExecuted = [...opts.result.rulesExecuted]

  const reqRule = opts.activeRules.find((r) => r.type === 'requirement_coverage')
  const dataLinkRule = opts.activeRules.find((r) => r.type === 'data_link_integrity')
  const reqPathOpt =
    opts.requirementsPath ??
    (typeof reqRule?.options.requirementsPath === 'string'
      ? reqRule.options.requirementsPath
      : undefined)

  // 1. Requirement Coverage Gate ("0 漏指标") — runs automatically whenever working/data/requirements.json exists or explicitly requested
  let requirementCoverage: RequirementCoverageCheckResult | undefined
  if (!reqRule || reqRule.enabled !== false) {
    const reqCheck = await evaluateRequirementCoverage({
      sandboxDir: opts.sandboxRoot,
      requirementsPath: reqPathOpt,
      documents: opts.documents.map((d) => ({ label: d.label, content: d.content })),
      targetPaths: opts.targetRelPaths,
      failOnNonMandatoryGaps:
        opts.failOnNonMandatoryGaps ?? Boolean(reqRule?.options.failOnNonMandatoryGaps),
      emitComplianceMatrix: opts.emitComplianceMatrix ?? true,
      complianceMatrixOutputPath: opts.complianceMatrixOutputPath,
    })
    if (reqCheck.exists || reqRule) {
      requirementCoverage = reqCheck
      const ruleId = reqRule?.id ?? 'requirement-coverage'
      if (!rulesExecuted.includes(ruleId)) rulesExecuted.push(ruleId)
      if (reqRule && !reqCheck.exists) {
        findings.push({
          ruleId,
          rule: 'requirement_coverage',
          severity: reqRule.severity === 'warn' ? 'warn' : 'error',
          file: reqCheck.requirementsPath,
          line: 1,
          message: `Requirements ledger not found: ${reqCheck.requirementsPath}`,
        })
      }
      for (const gap of reqCheck.gaps) {
        const sev: 'error' | 'warn' =
          reqRule?.severity === 'warn' && !gap.mandatory ? 'warn' : gap.severity
        findings.push({
          ruleId,
          rule: 'requirement_coverage',
          severity: sev,
          file: gap.ownerModule ?? reqCheck.requirementsPath,
          line: 1,
          matched: gap.reqId,
          message: gap.message,
        })
      }
    }
  }

  // 2. Unresolved {{data.*}} / {{fact.*}} / {{data_table:*}} / {{compliance_matrix*}} links
  // Skip if evaluateDocCi already executed an explicit data_link_integrity rule (prevents duplicate findings!)
  const dataLinkRuleId = dataLinkRule?.id ?? 'data-link-integrity'
  const alreadyRanDataLink = Boolean(dataLinkRule && opts.result.rulesExecuted.includes(dataLinkRuleId))
  if (!alreadyRanDataLink && (!dataLinkRule || dataLinkRule.enabled !== false)) {
    const unresolvedHits: Array<{ file: string; line: number; token: string; kind: string }> = []
    for (const doc of opts.documents) {
      for (const hit of scanUnresolvedDataLinks(doc.content)) {
        unresolvedHits.push({ file: doc.label, line: hit.line, token: hit.token, kind: hit.kind })
      }
    }
    if (unresolvedHits.length > 0 || dataLinkRule) {
      const ruleId = dataLinkRule?.id ?? 'data-link-integrity'
      if (!rulesExecuted.includes(ruleId)) rulesExecuted.push(ruleId)
      const sev: 'error' | 'warn' = dataLinkRule?.severity === 'warn' ? 'warn' : 'error'
      for (const h of unresolvedHits) {
        findings.push({
          ruleId,
          rule: 'data_link_integrity',
          severity: sev,
          file: h.file,
          line: h.line,
          matched: h.token,
          message: `Unresolved ${h.kind} link "${h.token}" — update working/data/* or facts ledger and re-run container_doc_assemble.`,
        })
      }
    }
  }

  // 3. Cross-module Facts Ledger contradiction scan (when working/facts-ledger.json exists & files exist on disk)
  if (opts.targetRelPaths.length > 0) {
    const loadedLedger = await loadFactsLedger(
      opts.sandboxRoot,
      opts.ledgerPath ?? DEFAULT_FACTS_LEDGER_PATH,
    ).catch(() => null)
    if (loadedLedger?.exists && loadedLedger.ledger.facts.length > 0) {
      const scanRes = await scanFactsConflicts(
        opts.sandboxRoot,
        opts.targetRelPaths,
        loadedLedger.ledger.facts,
      ).catch(() => null)
      if (scanRes && scanRes.conflicts.length > 0) {
        const ruleId = 'facts-ledger-consistency'
        if (!rulesExecuted.includes(ruleId)) rulesExecuted.push(ruleId)
        for (const c of scanRes.conflicts) {
          findings.push({
            ruleId,
            rule: 'numeric_consistency',
            severity: c.severity,
            file: c.path,
            line: Number(c.locator.match(/^L(\d+)/)?.[1] ?? 1),
            matched: c.foundValue,
            snippet: c.snippet,
            message: `Fact contradiction for "${c.matchedName}" (${c.key}): found "${c.foundValue}" vs canonical "${c.canonicalValue}" [${c.authority}].`,
          })
        }
      }
    }
  }

  const errors = findings.filter((f) => f.severity === 'error').length
  const warnings = findings.filter((f) => f.severity === 'warn').length
  const failed = errors > 0 || (Boolean(opts.failOnWarn) && warnings > 0)
  const blocked = (opts.prePublishGate ?? true) && failed

  return {
    ...opts.result,
    ok: !failed,
    blocked,
    rulesExecuted,
    findings,
    summary: { errors, warnings, total: findings.length },
    ...(requirementCoverage ? { requirementCoverage } : {}),
  }
}
