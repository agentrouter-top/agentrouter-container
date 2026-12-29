// Provenance-Backed Project Facts Ledger Entry Point (`facts-ledger/index.ts`).
// Unified action dispatcher for `container_facts_ledger`:
//   - `upsert` | `get` | `list` | `delete` | `detect_conflicts` | `export_flat_facts`
import { resolveSafeSandboxFile, writeAtomicUtf8 } from '../doc-assembler-helpers.ts'
import { scanFactsConflicts, type FactConflict } from './conflict-scanner.ts'
import {
  DEFAULT_REQUIREMENTS_LEDGER_PATH,
  deleteRequirementFromLedger,
  loadRequirementsLedger,
  queryRequirementsInLedger,
  renderComplianceMatrixMarkdown,
  saveRequirementsLedger,
  summarizeRequirements,
  upsertRequirementsInLedger,
  type RequirementInput,
  type RequirementRecord,
  type RequirementStatus,
} from './requirements.ts'
import {
  evaluateRequirementCoverage,
  type RequirementCoverageCheckResult,
  type RequirementCoverageGap,
} from './requirements-gate.ts'
import {
  DEFAULT_FACTS_LEDGER_PATH,
  DEFAULT_FLAT_FACTS_PATH,
  deleteFactFromLedger,
  exportFlatFactsFile,
  loadFactsLedger,
  queryFactsInLedger,
  saveFactsLedger,
  upsertFactsInLedger,
  withFactsLedgerLock,
  type ExportFlatFactsResult,
  type FactAuthority,
  type FactHistoryEntry,
  type FactInput,
  type FactRecord,
  type FactSource,
  type FactsLedgerFile,
} from './store.ts'

export {
  DEFAULT_FACTS_LEDGER_PATH,
  DEFAULT_FLAT_FACTS_PATH,
  FactAuthoritySchema,
  FactHistoryEntrySchema,
  FactInputSchema,
  FactRecordSchema,
  FactSourceSchema,
  FactsLedgerFileSchema,
  type ExportFlatFactsResult,
  type FactAuthority,
  type FactHistoryEntry,
  type FactInput,
  type FactRecord,
  type FactSource,
  type FactsLedgerFile,
} from './store.ts'
export type { FactConflict } from './conflict-scanner.ts'
export {
  DEFAULT_REQUIREMENTS_LEDGER_PATH,
  RequirementInputSchema,
  RequirementRecordSchema,
  RequirementsLedgerFileSchema,
  RequirementStatusSchema,
  loadRequirementsLedger,
  renderComplianceMatrixMarkdown,
  summarizeRequirements,
  type RequirementInput,
  type RequirementRecord,
  type RequirementStatus,
} from './requirements.ts'
export {
  evaluateRequirementCoverage,
  type RequirementCoverageCheckResult,
  type RequirementCoverageGap,
} from './requirements-gate.ts'

export type FactsLedgerAction =
  | 'upsert'
  | 'get'
  | 'list'
  | 'delete'
  | 'detect_conflicts'
  | 'export_flat_facts'
  | 'upsert_requirements'
  | 'list_requirements'
  | 'delete_requirement'
  | 'check_requirement_coverage'
  | 'render_compliance_matrix'

export interface FactsLedgerOptions {
  sandboxDir: string
  action: FactsLedgerAction
  ledgerPath?: string
  facts?: readonly FactInput[]
  key?: string
  keys?: readonly string[]
  category?: string
  authority?: FactAuthority
  query?: string
  paths?: readonly string[]
  outputPath?: string
  syncFlatFactsPath?: string
  projectConfigPath?: string
  ensureDocProjectLinked?: boolean
  requirementsPath?: string
  requirements?: readonly RequirementInput[]
  reqId?: string
  reqIds?: readonly string[]
  mandatory?: boolean
  reqStatus?: RequirementStatus
  ownerModule?: string
  failOnNonMandatoryGaps?: boolean
  mandatoryOnly?: boolean
  matrixTitle?: string
  complianceMatrixOutputPath?: string
}

export async function runSandboxFactsLedger(options: FactsLedgerOptions): Promise<Record<string, unknown>> {
  const ledgerRel = options.ledgerPath ?? DEFAULT_FACTS_LEDGER_PATH

  switch (options.action) {
    case 'upsert': {
      const inputs = options.facts ?? []
      if (inputs.length === 0) {
        throw new Error('facts[] must contain at least one fact when action is "upsert"')
      }
      return withFactsLedgerLock(options.sandboxDir, ledgerRel, async () => {
        const loaded = await loadFactsLedger(options.sandboxDir, ledgerRel)
        const res = upsertFactsInLedger(loaded.ledger, inputs)
        const savedPath = await saveFactsLedger(options.sandboxDir, ledgerRel, res.ledger)
        let syncedFlat: ExportFlatFactsResult | null = null
        if (options.syncFlatFactsPath) {
          syncedFlat = await exportFlatFactsFile(
            options.sandboxDir,
            res.ledger,
            options.syncFlatFactsPath,
            {
              projectConfigPath: options.projectConfigPath,
              ensureDocProjectLinked: options.ensureDocProjectLinked,
            },
          )
        }
        return {
          ok: true,
          action: 'upsert',
          ledgerPath: savedPath,
          totalFacts: res.ledger.facts.length,
          added: res.added,
          updated: res.updated,
          unchanged: res.unchanged,
          records: res.records,
          ...(syncedFlat ? { syncedFlatFacts: syncedFlat } : {}),
        }
      })
    }

    case 'get': {
      if (!options.key) {
        throw new Error('key is required when action is "get"')
      }
      const loaded = await loadFactsLedger(options.sandboxDir, ledgerRel)
      const matched = queryFactsInLedger(loaded.ledger, { key: options.key })
      return {
        ok: true,
        action: 'get',
        ledgerPath: loaded.ledgerPath,
        found: matched.length > 0,
        fact: matched[0] ?? null,
      }
    }

    case 'list': {
      const loaded = await loadFactsLedger(options.sandboxDir, ledgerRel)
      const matched = queryFactsInLedger(loaded.ledger, {
        key: options.key,
        keys: options.keys,
        category: options.category,
        authority: options.authority,
        query: options.query,
      })
      return {
        ok: true,
        action: 'list',
        ledgerPath: loaded.ledgerPath,
        exists: loaded.exists,
        totalFacts: loaded.ledger.facts.length,
        matchedCount: matched.length,
        facts: matched,
      }
    }

    case 'delete': {
      if (!options.key) {
        throw new Error('key is required when action is "delete"')
      }
      return withFactsLedgerLock(options.sandboxDir, ledgerRel, async () => {
        const loaded = await loadFactsLedger(options.sandboxDir, ledgerRel)
        const res = deleteFactFromLedger(loaded.ledger, options.key!)
        let savedPath = loaded.ledgerPath
        let syncedFlat: ExportFlatFactsResult | null = null
        if (res.deleted) {
          savedPath = await saveFactsLedger(options.sandboxDir, ledgerRel, res.ledger)
          if (options.syncFlatFactsPath) {
            syncedFlat = await exportFlatFactsFile(
              options.sandboxDir,
              res.ledger,
              options.syncFlatFactsPath,
              {
                projectConfigPath: options.projectConfigPath,
                ensureDocProjectLinked: options.ensureDocProjectLinked,
              },
            )
          }
        }
        return {
          ok: true,
          action: 'delete',
          ledgerPath: savedPath,
          deleted: res.deleted,
          previous: res.previous,
          totalFacts: res.ledger.facts.length,
          ...(syncedFlat ? { syncedFlatFacts: syncedFlat } : {}),
        }
      })
    }

    case 'detect_conflicts': {
      const scanPaths = options.paths ?? []
      if (scanPaths.length === 0) {
        throw new Error('paths[] must contain at least one file when action is "detect_conflicts"')
      }
      const loaded = await loadFactsLedger(options.sandboxDir, ledgerRel)
      const scopedFacts = queryFactsInLedger(loaded.ledger, {
        key: options.key,
        keys: options.keys,
        category: options.category,
        authority: options.authority,
      })
      const scanned = await scanFactsConflicts(options.sandboxDir, scanPaths, scopedFacts)
      const errorCount = scanned.conflicts.filter((c) => c.severity === 'error').length
      const warnCount = scanned.conflicts.filter((c) => c.severity === 'warn').length
      return {
        ok: errorCount === 0,
        action: 'detect_conflicts',
        ledgerPath: loaded.ledgerPath,
        factsChecked: scopedFacts.length,
        filesScanned: scanned.filesScanned,
        summary: {
          errors: errorCount,
          warnings: warnCount,
          total: scanned.conflicts.length,
        },
        conflicts: scanned.conflicts,
      }
    }

    case 'upsert_requirements': {
      const inputs = options.requirements ?? []
      if (inputs.length === 0) {
        throw new Error("requirements[] must contain at least one entry when action is \"upsert_requirements\"")
      }
      const reqRel = options.requirementsPath ?? DEFAULT_REQUIREMENTS_LEDGER_PATH
      return withFactsLedgerLock(options.sandboxDir, reqRel, async () => {
        const loaded = await loadRequirementsLedger(options.sandboxDir, reqRel)
        const res = upsertRequirementsInLedger(loaded.ledger, inputs)
        const savedPath = await saveRequirementsLedger(options.sandboxDir, reqRel, res.ledger)
        return {
          ok: true,
          action: 'upsert_requirements',
          requirementsPath: savedPath,
          summary: summarizeRequirements(res.ledger.requirements),
          added: res.added,
          updated: res.updated,
          unchanged: res.unchanged,
          records: res.records,
        }
      })
    }

    case 'list_requirements': {
      const reqRel = options.requirementsPath ?? DEFAULT_REQUIREMENTS_LEDGER_PATH
      const loaded = await loadRequirementsLedger(options.sandboxDir, reqRel)
      const matched = queryRequirementsInLedger(loaded.ledger, {
        reqId: options.reqId,
        reqIds: options.reqIds,
        mandatory: options.mandatory,
        status: options.reqStatus,
        ownerModule: options.ownerModule,
        category: options.category,
        query: options.query,
      })
      return {
        ok: true,
        action: 'list_requirements',
        requirementsPath: loaded.requirementsPath,
        exists: loaded.exists,
        summary: summarizeRequirements(matched),
        requirements: matched,
      }
    }

    case 'delete_requirement': {
      if (!options.reqId) throw new Error("reqId is required when action is \"delete_requirement\"")
      const reqRel = options.requirementsPath ?? DEFAULT_REQUIREMENTS_LEDGER_PATH
      return withFactsLedgerLock(options.sandboxDir, reqRel, async () => {
        const loaded = await loadRequirementsLedger(options.sandboxDir, reqRel)
        const res = deleteRequirementFromLedger(loaded.ledger, options.reqId!)
        if (res.deleted) await saveRequirementsLedger(options.sandboxDir, reqRel, res.ledger)
        return {
          ok: true,
          action: 'delete_requirement',
          requirementsPath: loaded.requirementsPath,
          reqId: options.reqId,
          deleted: res.deleted,
          summary: summarizeRequirements(res.ledger.requirements),
        }
      })
    }

    case 'check_requirement_coverage': {
      const cov = await evaluateRequirementCoverage({
        sandboxDir: options.sandboxDir,
        requirementsPath: options.requirementsPath ?? DEFAULT_REQUIREMENTS_LEDGER_PATH,
        targetPaths: options.paths,
        failOnNonMandatoryGaps: options.failOnNonMandatoryGaps,
        emitComplianceMatrix: true,
        complianceMatrixOutputPath: options.complianceMatrixOutputPath,
      })
      return { action: 'check_requirement_coverage', ...cov }
    }

    case 'render_compliance_matrix': {
      const reqRel = options.requirementsPath ?? DEFAULT_REQUIREMENTS_LEDGER_PATH
      const loaded = await loadRequirementsLedger(options.sandboxDir, reqRel)
      const markdown = renderComplianceMatrixMarkdown(loaded.ledger.requirements, {
        title: options.matrixTitle,
        mandatoryOnly: options.mandatoryOnly,
        category: options.category,
      })
      let writtenPath: string | null = null
      const outTarget = options.complianceMatrixOutputPath ?? (options.outputPath && options.outputPath !== DEFAULT_FLAT_FACTS_PATH ? options.outputPath : undefined)
      if (outTarget) {
        const { cleanRel, absPath } = await resolveSafeSandboxFile(options.sandboxDir, outTarget)
        await writeAtomicUtf8(absPath, markdown)
        writtenPath = cleanRel
      }
      return {
        ok: true,
        action: 'render_compliance_matrix',
        requirementsPath: loaded.requirementsPath,
        exists: loaded.exists,
        summary: summarizeRequirements(loaded.ledger.requirements),
        ...(writtenPath ? { outputPath: writtenPath } : {}),
        markdown,
      }
    }

    case 'export_flat_facts': {
      return withFactsLedgerLock(options.sandboxDir, ledgerRel, async () => {
        const loaded = await loadFactsLedger(options.sandboxDir, ledgerRel)
        const exported = await exportFlatFactsFile(
          options.sandboxDir,
          loaded.ledger,
          options.outputPath ?? DEFAULT_FLAT_FACTS_PATH,
          {
            projectConfigPath: options.projectConfigPath,
            ensureDocProjectLinked: options.ensureDocProjectLinked,
          },
        )
        return {
          ok: true,
          action: 'export_flat_facts',
          ledgerPath: loaded.ledgerPath,
          ...exported,
        }
      })
    }
  }
}
