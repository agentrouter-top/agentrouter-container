// Layer 4 Document CI runner orchestration: target resolution, rule dispatch, and result summary.
import { lstat, readFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  DocCiFinding,
  DocCiResult,
  DocCiRuleConfig,
} from '../doc-engineering-types.ts'
import {
  loadDocProjectConfig,
  loadVaultLinks,
  resolveSafeSandboxFile,
} from '../doc-assembler.ts'
import { collectFilesInDir, loadDocCiConfig } from './config.ts'
import {
  runNoDuplicateBlocks,
  runNoPlaceholderTokens,
  runRequiredSections,
  runTerminologyConsistency,
} from './rules-content.ts'
import {
  runAudiencePersonaCheck,
  runCustomRegex,
  runNumericConsistency,
  runVaultRefIntegrity,
} from './rules-integrity.ts'
import { MAX_CI_FILE_BYTES, type LoadedTargetFile } from './shared.ts'

export interface ExternalCiTextTarget {
  label: string
  content: string
}

export interface DocCiRunOptions {
  sandboxDir: string
  configPath?: string
  paths?: readonly string[]
  externalTargets?: readonly ExternalCiTextTarget[]
  rulesOverride?: readonly DocCiRuleConfig[]
  failOnWarn?: boolean
}

export async function runSandboxDocCi(options: DocCiRunOptions): Promise<DocCiResult> {
  const startedAt = Date.now()
  const sandboxRoot = path.resolve(options.sandboxDir)
  const loadedCfg = await loadDocCiConfig(sandboxRoot, options.configPath)

  const projectConfigPath = loadedCfg?.config.projectConfigPath
  const loadedProject = await loadDocProjectConfig(sandboxRoot, projectConfigPath).catch(() => null)
  const vaultLinksPath =
    loadedCfg?.config.vaultLinksPath ?? loadedProject?.config.vaultLinksPath
  const loadedVault = await loadVaultLinks(sandboxRoot, vaultLinksPath).catch(() => null)

  const effectiveRules: DocCiRuleConfig[] =
    options.rulesOverride && options.rulesOverride.length > 0
      ? [...options.rulesOverride]
      : loadedCfg?.effectiveRules ?? []

  const findings: DocCiFinding[] = []
  const targetFiles: LoadedTargetFile[] = []
  const seenAbs = new Set<string>()

  const relPathsToCheck: string[] =
    options.paths && options.paths.length > 0
      ? [...options.paths]
      : loadedCfg?.config.targets && loadedCfg.config.targets.length > 0
        ? [...loadedCfg.config.targets]
        : loadedProject?.config.outputPath
          ? [loadedProject.config.outputPath]
          : []

  const collectedAbs: string[] = []
  for (const rel of relPathsToCheck) {
    const { cleanRel, absPath } = await resolveSafeSandboxFile(sandboxRoot, rel)
    let st
    try {
      st = await lstat(absPath)
    } catch {
      findings.push({
        ruleId: 'target-resolution',
        rule: 'file-not-found',
        severity: 'error',
        file: cleanRel,
        line: 1,
        message: `Target path does not exist: ${cleanRel}`,
      })
      continue
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Symlink target is not allowed: ${cleanRel}`)
    }
    if (st.isDirectory()) {
      await collectFilesInDir(sandboxRoot, absPath, collectedAbs, seenAbs)
    } else if (st.isFile() && !seenAbs.has(absPath)) {
      seenAbs.add(absPath)
      collectedAbs.push(absPath)
    }
  }

  for (const absFile of collectedAbs) {
    const label = path.relative(sandboxRoot, absFile).replace(/\\/g, '/')
    const st = await lstat(absFile)
    if (st.size > MAX_CI_FILE_BYTES) {
      findings.push({
        ruleId: 'target-resolution',
        rule: 'file-skipped',
        severity: 'warn',
        file: label,
        line: 1,
        message: `Skipped oversized file (${st.size} bytes > ${MAX_CI_FILE_BYTES} bytes)`,
      })
      continue
    }
    const content = await readFile(absFile, 'utf8')
    targetFiles.push({
      label,
      content,
      lines: content.replace(/\r\n/g, '\n').split('\n'),
    })
  }

  for (const ext of options.externalTargets ?? []) {
    if (Buffer.byteLength(ext.content, 'utf8') > MAX_CI_FILE_BYTES) {
      findings.push({
        ruleId: 'target-resolution',
        rule: 'file-skipped',
        severity: 'warn',
        file: ext.label,
        line: 1,
        message: `Skipped oversized publish target (${ext.label})`,
      })
      continue
    }
    targetFiles.push({
      label: ext.label,
      content: ext.content,
      lines: ext.content.replace(/\r\n/g, '\n').split('\n'),
    })
  }

  const rulesExecuted: string[] = []
  for (let idx = 0; idx < effectiveRules.length; idx += 1) {
    const rule = effectiveRules[idx]!
    if (!rule.enabled || rule.severity === 'off') continue
    const ruleId = rule.id ?? `${rule.type}#${idx + 1}`
    rulesExecuted.push(ruleId)
    const sev: 'error' | 'warn' = rule.severity === 'warn' ? 'warn' : 'error'

    switch (rule.type) {
      case 'no_duplicate_blocks':
        runNoDuplicateBlocks(ruleId, sev, rule.options, targetFiles, findings)
        break
      case 'required_sections':
        runRequiredSections(ruleId, sev, rule.options, targetFiles, findings)
        break
      case 'terminology_consistency':
        runTerminologyConsistency(ruleId, sev, rule.options, targetFiles, findings)
        break
      case 'numeric_consistency':
        runNumericConsistency(
          ruleId,
          sev,
          rule.options,
          loadedProject?.config.facts ?? {},
          targetFiles,
          findings,
        )
        break
      case 'no_placeholder_tokens':
        runNoPlaceholderTokens(ruleId, sev, rule.options, targetFiles, findings)
        break
      case 'vault_ref_integrity':
        await runVaultRefIntegrity(
          ruleId,
          sev,
          rule.options,
          sandboxRoot,
          loadedVault?.byId ?? new Map(),
          loadedVault !== null,
          targetFiles,
          findings,
        )
        break
      case 'audience_persona_check':
        await runAudiencePersonaCheck(
          ruleId,
          sev,
          rule.options,
          sandboxRoot,
          loadedProject?.config.audiencePersona,
          loadedProject?.config.personaPath,
          loadedCfg?.config.personaPath,
          targetFiles,
          findings,
        )
        break
      case 'custom_regex':
        runCustomRegex(ruleId, sev, rule.options, targetFiles, findings)
        break
    }
  }

  const errors = findings.filter((f) => f.severity === 'error').length
  const warnings = findings.filter((f) => f.severity === 'warn').length
  const failOnWarn = Boolean(options.failOnWarn)

  return {
    ok: errors === 0 && (!failOnWarn || warnings === 0),
    blocked: errors > 0,
    failOnWarn,
    configLoaded: loadedCfg !== null,
    configPath: loadedCfg?.configPath ?? null,
    filesChecked: targetFiles.map((f) => f.label),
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
