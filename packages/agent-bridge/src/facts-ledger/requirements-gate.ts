// Local Sandbox Adapter for the Deterministic Requirement Coverage Gate ("0 漏指标").
// Delegates 100% of pure gap evaluation to `evaluateRequirementCoveragePure` in `@agentrouter-top/container-protocol`.
import { lstat, readFile } from 'node:fs/promises'
import path from 'node:path'
import {
  DEFAULT_REQUIREMENTS_LEDGER_PATH,
  evaluateRequirementCoveragePure,
  isLocalWorkspaceFileRef,
  renderComplianceMatrixMarkdown,
  splitRefFileAndAnchor,
  summarizeRequirements,
  type RequirementCoverageGap,
  type RequirementSummaryStats,
} from '@agentrouter-top/container-protocol'
import { resolveSafeSandboxFile, writeAtomicUtf8 } from '../doc-assembler-helpers.ts'
import { isPathSafelyInsideRoot } from '../path-safety.ts'
import { loadRequirementsLedger } from './requirements.ts'

export type { RequirementCoverageGap }

export interface RequirementCoverageCheckOptions {
  sandboxDir: string
  requirementsPath?: string
  documents?: ReadonlyArray<{ label: string; content: string }>
  targetPaths?: readonly string[]
  failOnNonMandatoryGaps?: boolean
  emitComplianceMatrix?: boolean
  complianceMatrixOutputPath?: string
}

export interface RequirementCoverageCheckResult {
  ok: boolean
  exists: boolean
  requirementsPath: string
  summary: RequirementSummaryStats
  mandatoryGapCount: number
  optionalGapCount: number
  gaps: RequirementCoverageGap[]
  complianceMatrixMarkdown?: string
  complianceMatrixPath?: string
}

async function inspectLocalRef(
  sandboxRoot: string,
  relPath: string,
): Promise<{ exists: boolean; content?: string }> {
  try {
    const { absPath } = await resolveSafeSandboxFile(sandboxRoot, relPath)
    const st = await lstat(absPath)
    if (st.isSymbolicLink() || !(await isPathSafelyInsideRoot(sandboxRoot, absPath)) || !st.isFile()) {
      return { exists: false }
    }
    const ext = path.extname(absPath).toLowerCase()
    if (ext === '.md' || ext === '.markdown' || ext === '.txt' || ext === '.json' || ext === '.csv') {
      return { exists: true, content: await readFile(absPath, 'utf8') }
    }
    return { exists: true }
  } catch {
    return { exists: false }
  }
}

export async function evaluateRequirementCoverage(
  options: RequirementCoverageCheckOptions,
): Promise<RequirementCoverageCheckResult> {
  const sandboxRoot = path.resolve(options.sandboxDir)
  const loaded = await loadRequirementsLedger(
    sandboxRoot,
    options.requirementsPath ?? DEFAULT_REQUIREMENTS_LEDGER_PATH,
  )
  const records = loaded.ledger.requirements

  if (!loaded.exists) {
    return {
      ok: true,
      exists: false,
      requirementsPath: loaded.requirementsPath,
      summary: summarizeRequirements(records),
      mandatoryGapCount: 0,
      optionalGapCount: 0,
      gaps: [],
    }
  }

  const fileExistsMap = new Map<string, boolean>()
  const fileContentMap = new Map<string, string>()
  const docs: Array<{ label: string; content: string }> = [...(options.documents ?? [])]
  for (const d of docs) {
    const norm = d.label.replace(/\\/g, '/')
    fileExistsMap.set(norm, true)
    fileContentMap.set(norm, d.content)
  }

  const pathsToCheck = new Set<string>()
  for (const tp of options.targetPaths ?? []) pathsToCheck.add(tp)
  for (const r of records) {
    if (r.ownerModule && isLocalWorkspaceFileRef(r.ownerModule)) {
      pathsToCheck.add(splitRefFileAndAnchor(r.ownerModule).filePart)
    }
    if (r.evidenceRef && isLocalWorkspaceFileRef(r.evidenceRef)) {
      pathsToCheck.add(splitRefFileAndAnchor(r.evidenceRef).filePart)
    }
  }

  for (const rel of pathsToCheck) {
    const norm = rel.replace(/\\/g, '/')
    if (fileExistsMap.has(norm)) continue
    const inspected = await inspectLocalRef(sandboxRoot, norm)
    fileExistsMap.set(norm, inspected.exists)
    if (inspected.content !== undefined) {
      fileContentMap.set(norm, inspected.content)
      if ((options.targetPaths ?? []).includes(rel)) {
        docs.push({ label: norm, content: inspected.content })
      }
    }
  }

  const pureRes = evaluateRequirementCoveragePure({
    requirements: records,
    documents: docs,
    fileExistsMap,
    fileContentMap,
    failOnNonMandatoryGaps: options.failOnNonMandatoryGaps,
  })

  let complianceMatrixMarkdown: string | undefined
  let complianceMatrixPath: string | undefined
  if (options.emitComplianceMatrix || options.complianceMatrixOutputPath) {
    complianceMatrixMarkdown = renderComplianceMatrixMarkdown(records)
    if (options.complianceMatrixOutputPath) {
      const { cleanRel, absPath } = await resolveSafeSandboxFile(
        sandboxRoot,
        options.complianceMatrixOutputPath,
      )
      await writeAtomicUtf8(absPath, complianceMatrixMarkdown)
      complianceMatrixPath = cleanRel
    }
  }

  return {
    ...pureRes,
    exists: true,
    requirementsPath: loaded.requirementsPath,
    ...(complianceMatrixMarkdown !== undefined ? { complianceMatrixMarkdown } : {}),
    ...(complianceMatrixPath !== undefined ? { complianceMatrixPath } : {}),
  }
}
