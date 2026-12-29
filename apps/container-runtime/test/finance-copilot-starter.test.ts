import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import {
  assertStarterDatasetAccountingInvariants,
  assertStarterReconciliationInvariants,
  buildFinanceStarterArtifacts,
  FINANCE_AGENT_INSTRUCTIONS_MD,
  FINANCE_STARTER_DATASET,
  prepareFinanceStarterFiles,
  seedFinanceStarterProjectFiles,
  STARTER_WORKBOOK_COL_WIDTHS,
  type BuiltFinanceStarterArtifacts,
} from '../server/recipes/finance-copilot.ts'
import { createMemoizedStarterArtifactsBuilder } from '../server/recipes/finance-copilot/starter-artifacts.ts'
import type { SandboxStorage } from '../server/storage.ts'
import {
  parseCsvBuffer,
  parseXlsxBuffer,
  unzipEntries,
} from '../web/modules/sheet-ooxml.js'
import { buildReconciliationModel } from '../web/modules/sheet-reconcile.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const RECIPES_DIR = path.resolve(__dirname, '..', 'server', 'recipes')

describe('Finance Copilot Starter Craft, Accounting Invariants, Memoization & Decomposition', () => {
  it('1. enforces exact integer-fen accounting invariants across every starter bank & invoice row', () => {
    expect(() => assertStarterDatasetAccountingInvariants()).not.toThrow()
    expect(FINANCE_STARTER_DATASET.bankItems).toHaveLength(FINANCE_STARTER_DATASET.expectedKpis.bankCount)
    expect(FINANCE_STARTER_DATASET.invoiceItems).toHaveLength(FINANCE_STARTER_DATASET.expectedKpis.invoiceCount)

    let bankSumFen = 0
    for (const row of FINANCE_STARTER_DATASET.bankItems) {
      expect(Number.isSafeInteger(row.amountFen)).toBe(true)
      expect(row.amountFen).toBeGreaterThan(0)
      bankSumFen += row.amountFen
    }
    expect(bankSumFen).toBe(FINANCE_STARTER_DATASET.expectedKpis.bankOutflowFen)

    let invoiceSumFen = 0
    for (const row of FINANCE_STARTER_DATASET.invoiceItems) {
      expect(Number.isSafeInteger(row.amountFen)).toBe(true)
      expect(Number.isSafeInteger(row.exclTaxFen)).toBe(true)
      expect(Number.isSafeInteger(row.taxFen)).toBe(true)
      expect(row.exclTaxFen + row.taxFen, `${row.rowId}: exclTaxFen + taxFen === amountFen`).toBe(row.amountFen)
      invoiceSumFen += row.amountFen
    }
    expect(invoiceSumFen).toBe(FINANCE_STARTER_DATASET.expectedKpis.invoiceTotalFen)
    expect(bankSumFen - invoiceSumFen).toBe(FINANCE_STARTER_DATASET.expectedKpis.netVarianceFen)
    expect(FINANCE_AGENT_INSTRUCTIONS_MD).toContain('finance-copilot-v1')
  })

  it('2. memoizes starter artifacts across concurrent/repeat calls, isolates returned buffers/model, and never caches failures', async () => {
    const [first, second] = await Promise.all([
      buildFinanceStarterArtifacts(),
      buildFinanceStarterArtifacts(),
    ])
    expect(Buffer.from(first.workbookBytes).equals(Buffer.from(second.workbookBytes))).toBe(true)
    expect(Buffer.from(first.bankCsvBytes).equals(Buffer.from(second.bankCsvBytes))).toBe(true)
    expect(Buffer.from(first.invoiceCsvBytes).equals(Buffer.from(second.invoiceCsvBytes))).toBe(true)
    expect(first.workbookBytes).not.toBe(second.workbookBytes)
    expect(first.bankCsvBytes).not.toBe(second.bankCsvBytes)
    expect(first.invoiceCsvBytes).not.toBe(second.invoiceCsvBytes)
    expect(first.model).not.toBe(second.model)

    // Mutate returned buffers & model aggressively -> subsequent calls must stay pristine
    const origWb0 = first.workbookBytes[0]!
    const origBank0 = first.bankCsvBytes[0]!
    first.workbookBytes[0] = origWb0 ^ 0xff
    first.bankCsvBytes[0] = origBank0 ^ 0xff
    first.model.kpis.bankCount = 999

    const third = await buildFinanceStarterArtifacts()
    expect(third.workbookBytes[0]).toBe(origWb0)
    expect(third.bankCsvBytes[0]).toBe(origBank0)
    expect(third.model.kpis.bankCount).toBe(FINANCE_STARTER_DATASET.expectedKpis.bankCount)

    // Verify single-flight dedup & rejected-promise recovery on createMemoizedStarterArtifactsBuilder
    let calls = 0
    const sample = third
    const memo = createMemoizedStarterArtifactsBuilder(async (): Promise<BuiltFinanceStarterArtifacts> => {
      calls += 1
      if (calls === 1) throw new Error('transient_compression_error')
      return sample
    })
    await expect(memo.build()).rejects.toThrow('transient_compression_error')
    const [r1, r2, r3] = await Promise.all([memo.build(), memo.build(), memo.build()])
    expect(calls).toBe(2)
    expect(r1.workbookBytes).not.toBe(r2.workbookBytes)
    expect(Buffer.from(r1.workbookBytes).equals(Buffer.from(r3.workbookBytes))).toBe(true)
  })

  it('3. builds 4-sheet OOXML workbook with explicit CJK-safe colWidths and exact parse/reconcile round-trip parity', async () => {
    const built = await buildFinanceStarterArtifacts()
    expect(() => assertStarterReconciliationInvariants(built.model)).not.toThrow()

    const parsedWb = await parseXlsxBuffer(built.workbookBytes)
    expect(parsedWb.sheets.map((s) => s.name)).toEqual([
      '对账汇总',
      '银行流水明细',
      '报销与发票台账',
      '对账差异清单',
    ])
    expect(parsedWb.sheets[0]!.rows).toHaveLength(10)
    expect(parsedWb.sheets[1]!.rows).toHaveLength(FINANCE_STARTER_DATASET.bankItems.length + 1)
    expect(parsedWb.sheets[2]!.rows).toHaveLength(FINANCE_STARTER_DATASET.invoiceItems.length + 1)
    expect(parsedWb.sheets[3]!.rows).toHaveLength(built.model.discrepancies.length + 1)

    // Verify explicit <cols> CJK-safe width definitions on all 4 worksheet XML parts
    const entries = await unzipEntries(built.workbookBytes)
    const expectedWidths = [
      STARTER_WORKBOOK_COL_WIDTHS.summary,
      STARTER_WORKBOOK_COL_WIDTHS.bank,
      STARTER_WORKBOOK_COL_WIDTHS.invoice,
      STARTER_WORKBOOK_COL_WIDTHS.discrepancy,
    ]
    for (let i = 0; i < expectedWidths.length; i += 1) {
      const sheetXml = Buffer.from(entries.get(`xl/worksheets/sheet${i + 1}.xml`)!).toString('utf8')
      const widths = [...sheetXml.matchAll(/<col\b[^>]*width="([^"]+)"/g)].map((m) => Number(m[1]))
      expect(widths, `sheet${i + 1}.xml colWidths`).toEqual(expectedWidths[i])
    }

    // Round-trip CSVs + parsed XLSX sheets through buildReconciliationModel
    expect(parseCsvBuffer(built.bankCsvBytes)).toHaveLength(FINANCE_STARTER_DATASET.bankItems.length + 1)
    expect(parseCsvBuffer(built.invoiceCsvBytes)).toHaveLength(FINANCE_STARTER_DATASET.invoiceItems.length + 1)
    const roundTripped = buildReconciliationModel([
      { fileName: FINANCE_STARTER_DATASET.workbookFilename, sheetName: '银行流水明细', rows: parsedWb.sheets[1]!.rows, sheetKindHint: 'bank' },
      { fileName: FINANCE_STARTER_DATASET.workbookFilename, sheetName: '报销与发票台账', rows: parsedWb.sheets[2]!.rows, sheetKindHint: 'invoice' },
    ])
    expect(() => assertStarterReconciliationInvariants(roundTripped)).not.toThrow()
  })

  it('4. cleans up previously stored blobs on prepareFinanceStarterFiles failure and seeds DB rows + opening event cleanly', async () => {
    const written: string[] = []
    const deleted: string[] = []
    const failingStorage = {
      writeProjectFile: vi.fn(async (opts: { relativePath: string }) => {
        if (written.length === 2) throw new Error('disk_full_simulated')
        const rel = `blobs/${written.length}_${opts.relativePath}`
        written.push(rel)
        return { bytes: 128, sha256: 'a'.repeat(64), storageRelPath: rel }
      }),
      deleteStoredFile: vi.fn(async (rel: string) => { deleted.push(rel) }),
    } as unknown as SandboxStorage

    await expect(prepareFinanceStarterFiles(failingStorage, 'sub_1', 'prj_fail')).rejects.toThrow('disk_full_simulated')
    expect(written).toHaveLength(2)
    expect(deleted).toEqual(written)

    // Happy-path seedFinanceStarterProjectFiles inserts 3 rows and emits reconciliation_lead opening event
    const okStorage = {
      writeProjectFile: vi.fn(async (opts: { relativePath: string; data: Uint8Array }) => ({
        bytes: opts.data.byteLength,
        sha256: 'b'.repeat(64),
        storageRelPath: `blobs/${opts.relativePath}`,
      })),
      deleteStoredFile: vi.fn(async () => {}),
    } as unknown as SandboxStorage
    const queryCalls: unknown[][] = []
    const fakeClient = {
      query: vi.fn(async (_sql: string, params: unknown[]) => {
        queryCalls.push(params)
        return {
          rows: [{
            id: params[0], project_id: params[1], subject: params[2], area: params[3],
            path: params[4], filename: params[5], mime_type: params[6], bytes: params[7],
            sha256: params[8], version: params[9], uploaded_by: 'agent', created_at: new Date('2026-12-29T00:00:00Z'),
          }],
        }
      }),
    }
    const appendEvent = vi.fn(async (_c, projectId, actor, payload) => ({
      event: { id: 'evt_1', projectId, seq: 1, actor, payload, createdAt: '2026-12-29T00:00:00Z' },
    }))
    const seeded = await seedFinanceStarterProjectFiles({
      client: fakeClient as never,
      storage: okStorage,
      projectId: 'prj_seed_1',
      subject: 'sub_seed',
      appendEvent: appendEvent as never,
    })
    expect(seeded.files).toHaveLength(3)
    expect(seeded.primaryFile.filename).toBe(FINANCE_STARTER_DATASET.workbookFilename)
    expect(seeded.primaryFile.area).toBe('deliverables')
    expect(queryCalls).toHaveLength(3)
    expect(appendEvent).toHaveBeenCalledTimes(1)
    expect(seeded.openingEvent.actor.id).toBe('reconciliation_lead')
  })

  it('5. decomposition craft gate: facade <120L, submodules <340L, zero circular imports', async () => {
    const facadeSrc = await readFile(path.join(RECIPES_DIR, 'finance-copilot.ts'), 'utf8')
    expect(facadeSrc.split('\n').length).toBeLessThan(120)

    const subDir = path.join(RECIPES_DIR, 'finance-copilot')
    const tsFiles = (await readdir(subDir)).filter((f) => f.endsWith('.ts')).sort()
    expect(tsFiles.length).toBeGreaterThanOrEqual(4)

    const graph = new Map<string, string[]>()
    for (const file of tsFiles) {
      const src = await readFile(path.join(subDir, file), 'utf8')
      expect(src.split('\n').length, `${file} must be <340L`).toBeLessThan(340)
      graph.set(file, [...src.matchAll(/from\s+['"]\.\/([^'"]+\.ts)['"]/g)].map((m) => m[1]!))
    }

    const visiting = new Set<string>()
    const visited = new Set<string>()
    const dfs = (node: string) => {
      if (visited.has(node)) return
      expect(visiting.has(node), `Circular import at ${node}`).toBe(false)
      visiting.add(node)
      for (const dep of graph.get(node) ?? []) dfs(dep)
      visiting.delete(node)
      visited.add(node)
    }
    for (const file of tsFiles) dfs(file)
  })
})
