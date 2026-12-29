// Pure TypeScript 0-token Document Linter for Modular Document Engineering.
// Platform defaults are strictly DOMAIN-NEUTRAL structural checks (ZERO hardcoded opinionated word bans):
//   1. Unresolved placeholders (`TODO`, `TBD`, `FIXME`, `{{...}}`, `[待替换：...]`, `【待补充】`, `XX万元`, etc.)
//   2. Adjacent-entry character N-gram Jaccard semantic duplication
//   3. Adjacent-entry proper-noun / system-name list repetition (>=3 shared entities)
// Optional project/persona word bans (`forbiddenTerms`, `allowedTerms` exemptions, glossary
// `forbiddenVariants`) are enforced ONLY when supplied via `<sandboxDir>/.doc-ci.json`,
// Persona/Vault presets, or explicit tool arguments.
import { lstat, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { extractEntities, lintMarkdownText, type DocLintIssue } from './doc-linter-checks.ts'
import {
  DOC_CI_ALT_CONFIG_FILENAME,
  DOC_CI_CONFIG_FILENAME,
  loadProjectDocCiConfig,
  parseGlossaryFileContent,
  type GlossaryTermEntry,
  type ProjectDocCiConfig,
} from './doc-linter-config.ts'
import { scanUnresolvedDataLinks } from './doc-data-sources.ts'
import { scanFactsConflicts } from './facts-ledger/conflict-scanner.ts'
import {
  evaluateRequirementCoverage,
  type RequirementCoverageCheckResult,
} from './facts-ledger/requirements-gate.ts'
import { DEFAULT_FACTS_LEDGER_PATH, loadFactsLedger } from './facts-ledger/store.ts'
import { assertPathSafelyInsideRoot, isPathSafelyInsideRoot } from './path-safety.ts'

export {
  DOC_CI_ALT_CONFIG_FILENAME,
  DOC_CI_CONFIG_FILENAME,
  extractEntities,
  lintMarkdownText,
  loadProjectDocCiConfig,
  type DocLintIssue,
  type GlossaryTermEntry,
  type ProjectDocCiConfig,
}

/** Platform default forbidden terms is intentionally EMPTY (domain-neutral; no hardcoded word bans). */
export const DEFAULT_FORBIDDEN_TERMS: readonly string[] = [] as const

const LINTABLE_EXTENSIONS = new Set(['.md', '.markdown', '.txt'])
const MAX_LINT_FILES = 200
const MAX_LINT_FILE_BYTES = 2 * 1024 * 1024

export interface DocLintOptions {
  sandboxDir: string
  paths: readonly string[]
  glossaryTerms?: readonly GlossaryTermEntry[]
  glossaryPath?: string
  forbiddenTerms?: readonly string[]
  allowedTerms?: readonly string[]
  ngramSize?: number
  ngramThreshold?: number
  entityOverlapMin?: number
  checkPlaceholders?: boolean
  strict?: boolean
  checkRequirements?: boolean
  requirementsPath?: string
  failOnNonMandatoryGaps?: boolean
  checkFactsConflicts?: boolean
  ledgerPath?: string
  emitComplianceMatrix?: boolean
  complianceMatrixOutputPath?: string
}

export interface DocLintResult {
  ok: boolean
  strict: boolean
  configLoaded: boolean
  filesChecked: string[]
  summary: { errors: number; warnings: number; total: number }
  issues: DocLintIssue[]
  requirementCoverage?: RequirementCoverageCheckResult
}

function assertCleanRelativePath(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes('\0') || /^[a-zA-Z]:/.test(trimmed) || path.isAbsolute(trimmed)) {
    throw new Error(`Path must be relative inside project sandbox: ${JSON.stringify(raw)}`)
  }
  const segments = trimmed.split(/[\\/]+/).filter(Boolean)
  if (segments.length === 0 || segments.some((s) => s === '..')) {
    throw new Error(`Path traversal is not allowed: ${JSON.stringify(raw)}`)
  }
  return trimmed
}

async function resolveSafeTargetPath(sandboxDir: string, relPath: string): Promise<string> {
  const resolved = path.resolve(sandboxDir, assertCleanRelativePath(relPath))
  await assertPathSafelyInsideRoot(sandboxDir, resolved)
  return resolved
}

async function collectFilesUnderDir(
  sandboxDir: string,
  dirPath: string,
  out: string[],
  seen: Set<string>,
): Promise<void> {
  if (out.length >= MAX_LINT_FILES) return
  const entries = (await readdir(dirPath, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  )
  for (const entry of entries) {
    if (out.length >= MAX_LINT_FILES) break
    if (entry.name.startsWith('.')) continue
    const full = path.join(dirPath, entry.name)
    if (!(await isPathSafelyInsideRoot(sandboxDir, full))) continue
    if (entry.isDirectory()) {
      await collectFilesUnderDir(sandboxDir, full, out, seen)
    } else if (entry.isFile() && LINTABLE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      if (!seen.has(full)) {
        seen.add(full)
        out.push(full)
      }
    }
  }
}

export async function runSandboxDocLint(options: DocLintOptions): Promise<DocLintResult> {
  const sandboxRoot = path.resolve(options.sandboxDir)
  const projectConfig = await loadProjectDocCiConfig(sandboxRoot)
  const ngramSize = Math.max(2, options.ngramSize ?? 3)
  const ngramThreshold = options.ngramThreshold ?? projectConfig?.maxAdjacentOverlap ?? 0.45
  const entityOverlapMin = Math.max(2, options.entityOverlapMin ?? projectConfig?.minRepeatedEntities ?? 3)
  const checkPlaceholders = options.checkPlaceholders !== false
  const strict = Boolean(options.strict)

  const configGlossaryTerms: GlossaryTermEntry[] = (projectConfig?.glossary ?? []).map((item) =>
    typeof item === 'string' ? { canonical: item } : item,
  )
  const allGlossaryTerms: GlossaryTermEntry[] = [...configGlossaryTerms, ...(options.glossaryTerms ?? [])]
  const glossaryForbiddenTerms: string[] = []

  if (options.glossaryPath) {
    const absGlossary = await resolveSafeTargetPath(sandboxRoot, options.glossaryPath)
    const parsed = parseGlossaryFileContent(await readFile(absGlossary, 'utf8'))
    allGlossaryTerms.push(...parsed.terms)
    glossaryForbiddenTerms.push(...parsed.forbiddenTerms)
  }

  const glossaryAliasMap = new Map<string, string>()
  const forbiddenVariants: Array<[string, string]> = []
  for (const entry of allGlossaryTerms) {
    const canonical = entry.canonical.trim()
    if (!canonical) continue
    glossaryAliasMap.set(canonical, canonical)
    for (const alias of entry.aliases ?? []) if (alias.trim()) glossaryAliasMap.set(alias.trim(), canonical)
    for (const fv of entry.forbiddenVariants ?? []) if (fv.trim()) forbiddenVariants.push([fv.trim(), canonical])
  }

  const allowedSet = new Set(
    [...(projectConfig?.allowedTerms ?? []), ...(options.allowedTerms ?? [])].map((s) => s.trim()).filter(Boolean),
  )
  const mergedForbidden = [
    ...DEFAULT_FORBIDDEN_TERMS,
    ...(projectConfig?.forbiddenTerms ?? []),
    ...glossaryForbiddenTerms,
    ...(options.forbiddenTerms ?? []).map((s) => s.trim()).filter(Boolean),
  ].filter((term) => term && !allowedSet.has(term))
  const forbiddenTerms = [...new Set(mergedForbidden)]

  const issues: DocLintIssue[] = []
  const targetFiles: string[] = []
  const seen = new Set<string>()

  for (const rel of options.paths) {
    const abs = await resolveSafeTargetPath(sandboxRoot, rel)
    let st
    try {
      st = await lstat(abs)
    } catch {
      issues.push({
        file: rel.replace(/\\/g, '/'),
        line: 1,
        rule: 'file-not-found',
        severity: 'error',
        message: `Target path does not exist: ${rel}`,
      })
      continue
    }
    if (st.isSymbolicLink()) throw new Error(`Symlink target is not allowed: ${rel}`)
    if (st.isDirectory()) await collectFilesUnderDir(sandboxRoot, abs, targetFiles, seen)
    else if (st.isFile() && !seen.has(abs)) {
      seen.add(abs)
      targetFiles.push(abs)
    }
  }

  const filesChecked: string[] = []
  const checkedDocs: Array<{ label: string; content: string }> = []
  for (const absFile of targetFiles) {
    const relLabel = path.relative(sandboxRoot, absFile).replace(/\\/g, '/')
    const st = await lstat(absFile)
    if (st.size > MAX_LINT_FILE_BYTES) {
      issues.push({
        file: relLabel,
        line: 1,
        rule: 'file-skipped',
        severity: 'warning',
        message: `Skipped oversized file (${st.size} bytes > ${MAX_LINT_FILE_BYTES} bytes)`,
      })
      continue
    }
    filesChecked.push(relLabel)
    const content = await readFile(absFile, 'utf8')
    checkedDocs.push({ label: relLabel, content })
    for (const hit of scanUnresolvedDataLinks(content)) {
      issues.push({
        file: relLabel,
        line: hit.line,
        rule: 'unresolved-data-link',
        severity: 'error',
        matched: hit.token,
        message: `Unresolved ${hit.kind} link "${hit.token}" — refresh working/data/* or facts ledger and re-run container_doc_assemble.`,
      })
    }
    issues.push(
      ...lintMarkdownText({
        fileLabel: relLabel,
        content,
        forbiddenTerms,
        glossaryAliasMap,
        forbiddenVariants,
        ngramSize,
        ngramThreshold,
        entityOverlapMin,
        checkPlaceholders,
      }),
    )
  }

  let requirementCoverage: RequirementCoverageCheckResult | undefined
  if (options.checkRequirements !== false) {
    const reqRes = await evaluateRequirementCoverage({
      sandboxDir: sandboxRoot,
      requirementsPath: options.requirementsPath,
      documents: checkedDocs,
      targetPaths: filesChecked,
      failOnNonMandatoryGaps: options.failOnNonMandatoryGaps,
      emitComplianceMatrix: options.emitComplianceMatrix,
      complianceMatrixOutputPath: options.complianceMatrixOutputPath,
    })
    if (reqRes.exists || options.checkRequirements === true) {
      requirementCoverage = reqRes
      for (const g of reqRes.gaps) {
        issues.push({
          file: g.ownerModule ?? reqRes.requirementsPath,
          line: 1,
          rule: 'requirement-coverage-gap',
          severity: g.severity === 'warn' ? 'warning' : 'error',
          matched: g.reqId,
          message: g.message,
        })
      }
    }
  }
  if (options.checkFactsConflicts !== false && filesChecked.length > 0) {
    const loadedLedger = await loadFactsLedger(
      sandboxRoot,
      options.ledgerPath ?? DEFAULT_FACTS_LEDGER_PATH,
    ).catch(() => null)
    if (loadedLedger?.exists && loadedLedger.ledger.facts.length > 0) {
      const conflictRes = await scanFactsConflicts(sandboxRoot, filesChecked, loadedLedger.ledger.facts).catch(() => null)
      for (const c of conflictRes?.conflicts ?? []) {
        issues.push({
          file: c.path,
          line: Number(c.locator.match(/^L(\d+)/)?.[1] ?? 1),
          rule: 'fact-contradiction',
          severity: c.severity === 'warn' ? 'warning' : 'error',
          matched: c.foundValue,
          snippet: c.snippet,
          message: `Fact contradiction for "${c.matchedName}" (${c.key}): found "${c.foundValue}" vs canonical "${c.canonicalValue}" [${c.authority}].`,
        })
      }
    }
  }

  const errors = issues.filter((i) => i.severity === 'error').length
  const warnings = issues.filter((i) => i.severity === 'warning').length
  return {
    ok: errors === 0 && (!strict || warnings === 0),
    strict,
    configLoaded: projectConfig !== null,
    filesChecked,
    summary: { errors, warnings, total: issues.length },
    issues,
    ...(requirementCoverage ? { requirementCoverage } : {}),
  }
}
