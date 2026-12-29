// Provenance-Backed Project Facts Ledger Entry Point (`facts-ledger/index.ts`).
// Unified action dispatcher for `container_facts_ledger`:
//   - `upsert` | `get` | `list` | `delete` | `detect_conflicts` | `export_flat_facts`
import { scanFactsConflicts, type FactConflict } from './conflict-scanner.ts'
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

export type FactsLedgerAction =
  | 'upsert'
  | 'get'
  | 'list'
  | 'delete'
  | 'detect_conflicts'
  | 'export_flat_facts'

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
