// Regression tests for the PR #32 audit hotfix (H1-H3, M1-M4 and LOW findings).
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  LegacyXlsFormatError,
  ZipLimitError,
  buildXlsxWorkbookBuffer,
  isLegacyXlsBuffer,
  parseCsvBuffer,
  parseXlsxBuffer,
  unzipEntries,
  zipEntries,
} from '../web/modules/sheet-ooxml.js'
import {
  buildReconciliationModel,
  formatTaxRateBps,
  parseTaxRateBps,
} from '../web/modules/sheet-reconcile.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { deriveTeamState } from '../web/modules/team-ops.js'
import {
  SHEET_RENDER_PAGE_SIZE,
  buildAnnotationIndex,
  findAnnotationForRow,
  isSheetAnnotation,
  // @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/sheet-canvas-viewer.js'

const WEB_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web')
const enc = new TextEncoder()

const BANK_HEADER = '交易日期,对方户名,支出金额\n'
const INV_HEADER = '报销日期,收款方,含税金额,发票号码\n'

function source(fileId: string, name: string, csv: string) {
  return { fileId, fileName: `${name}.csv`, sheetName: name, rows: parseCsvBuffer(csv) }
}

describe('H2: rowKey is unique across multi-file uploads', () => {
  it('keeps a missing_voucher anomaly when two bank files share fallback ids', () => {
    const model = buildReconciliationModel([
      source('fa', '银行流水A', `${BANK_HEADER}2026-12-01,甲公司,100.00\n`),
      source('fb', '银行流水B', `${BANK_HEADER}2026-12-02,乙公司,200.00\n`),
      source('fi', '报销台账', `${INV_HEADER}2026-12-01,甲公司,100.00,123\n`),
    ])
    const keys = model.bankRows.map((r: { rowKey: string }) => r.rowKey)
    expect(new Set(keys).size).toBe(keys.length)
    const bankB = model.bankRows.find((r: { counterparty: string }) => r.counterparty === '乙公司')
    expect(bankB!.reconcileStatus).toBe('anomaly')
    expect(
      model.discrepancies.some(
        (d: { type: string; counterparty: string }) => d.type === 'missing_voucher' && d.counterparty === '乙公司',
      ),
    ).toBe(true)
    // discrepancy ids / row keys stay unique even when per-file fallback rowIds collide
    const ids = model.discrepancies.map((d: { id: string }) => d.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('does not let colliding explicit matchedRef ids overwrite each other', () => {
    const bankHeader = '流水号,交易日期,对方户名,支出金额\n'
    const invHeader = '报销单号,报销日期,收款方,含税金额,发票号码,关联流水号\n'
    const model = buildReconciliationModel([
      source('fa', '银行流水A', `${bankHeader}T1,2026-12-01,甲公司,100.00\n`),
      source('fb', '银行流水B', `${bankHeader}T1,2026-12-02,乙公司,250.00\n`),
      source(
        'fi',
        '报销台账',
        `${invHeader}R1,2026-12-01,甲公司,100.00,111,T1\nR2,2026-12-02,乙公司,250.00,222,T1\n`,
      ),
    ])
    expect(model.bankRows.every((r: { reconcileStatus: string }) => r.reconcileStatus === 'reconciled')).toBe(true)
    expect(model.invoiceRows.every((r: { reconcileStatus: string }) => r.reconcileStatus === 'reconciled')).toBe(true)
    expect(model.discrepancies).toHaveLength(0)
  })
})

describe('H3: only outflows match invoices', () => {
  it('keeps refunds out of reconciledFen and flags the real outflow when unmatched', () => {
    const bank = '交易日期,对方户名,借方,贷方\n2026-12-03,丙公司,,500.00\n2026-12-04,丙公司,500.00,\n'
    const inv = `${INV_HEADER}2026-12-03,丙公司,500.00,999\n`
    const model = buildReconciliationModel([source('fc', '银行流水C', bank), source('fi', '报销台账', inv)])
    const inflow = model.bankRows.find((r: { direction: string }) => r.direction === 'inflow')
    const outflow = model.bankRows.find((r: { direction: string }) => r.direction === 'outflow')
    expect(inflow!.reconcileStatus).not.toBe('reconciled')
    expect(inflow!.matchedPartnerId).toBeNull()
    expect(outflow!.reconcileStatus).toBe('reconciled')
    expect(model.kpis.reconciledFen).toBe(50_000)
    expect(model.kpis.reconciledCount).toBe(1)
  })

  it('never reconciles a refund-only statement and flags no phantom voucher for it', () => {
    const bank = '交易日期,对方户名,借方,贷方\n2026-12-03,丁公司,,80.00\n'
    const inv = `${INV_HEADER}2026-12-03,丁公司,80.00,555\n`
    const model = buildReconciliationModel([source('fd', '银行流水D', bank), source('fi', '报销台账', inv)])
    expect(model.kpis.reconciledFen).toBe(0)
    expect(model.bankRows[0]!.reconcileStatus).toBe('unreconciled')
    expect(model.invoiceRows[0]!.reconcileStatus).toBe('unreconciled')
  })
})

describe('M1: ZIP bomb defence', () => {
  it('rejects entries whose declared size exceeds the per-entry cap', async () => {
    const zip = await zipEntries([{ name: 'big.xml', data: new Uint8Array(10_000) }])
    await expect(unzipEntries(zip, { maxEntryBytes: 1_000 })).rejects.toBeInstanceOf(ZipLimitError)
  })

  it('rejects archives whose declared total exceeds the total cap', async () => {
    const zip = await zipEntries([
      { name: 'a.xml', data: new Uint8Array(6_000) },
      { name: 'b.xml', data: new Uint8Array(6_000) },
    ])
    await expect(unzipEntries(zip, { maxEntryBytes: 10_000, maxTotalBytes: 10_000 })).rejects.toBeInstanceOf(
      ZipLimitError,
    )
  })

  it('caps the ACTUAL inflate output when the header lies about the uncompressed size', async () => {
    const zip = await zipEntries([{ name: 'bomb.xml', data: new Uint8Array(2_000_000) }])
    const patched = new Uint8Array(zip)
    const view = new DataView(patched.buffer)
    for (let i = 0; i + 4 < patched.length; i++) {
      if (view.getUint32(i, true) === 0x02014b50) view.setUint32(i + 24, 16, true)
      if (view.getUint32(i, true) === 0x04034b50) view.setUint32(i + 22, 16, true)
    }
    await expect(unzipEntries(patched)).rejects.toThrow()
    await expect(unzipEntries(patched)).rejects.not.toBeInstanceOf(RangeError)
  })

  it('still reads ordinary archives', async () => {
    const zip = await zipEntries([{ name: 'ok.txt', data: enc.encode('hello') }])
    const entries = await unzipEntries(zip)
    expect(new TextDecoder().decode(entries.get('ok.txt'))).toBe('hello')
  })
})

describe('M2: tax rate parsing and formatting', () => {
  it('treats a bare 1 as 1% (100 bps), not 100%', () => {
    expect(parseTaxRateBps('1')).toBe(100)
    expect(parseTaxRateBps('1%')).toBe(100)
    expect(parseTaxRateBps('3')).toBe(300)
    expect(parseTaxRateBps('13')).toBe(1300)
    expect(parseTaxRateBps('0.06')).toBe(600)
    expect(parseTaxRateBps('0.015')).toBe(150)
    expect(parseTaxRateBps('1.5%')).toBe(150)
    expect(parseTaxRateBps('')).toBeNull()
  })

  it('formats fractional rates without rounding them away', () => {
    expect(formatTaxRateBps(150)).toBe('1.5%')
    expect(formatTaxRateBps(600)).toBe('6%')
    expect(formatTaxRateBps(100)).toBe('1%')
    expect(formatTaxRateBps(1300)).toBe('13%')
    expect(formatTaxRateBps(null)).toBe('')
  })

  it('does not flag a correct 1% invoice as tax_mismatch', () => {
    const inv = '报销日期,收款方,含税金额,不含税金额,税额,税率,发票号码\n2026-12-01,小规模公司,101.00,100.00,1.00,1,888\n'
    const model = buildReconciliationModel([source('fi', '报销台账', inv)])
    expect(model.discrepancies.filter((d: { type: string }) => d.type === 'tax_mismatch')).toHaveLength(0)
  })
})

describe('M3: legacy binary .xls', () => {
  it('detects the OLE2 header and raises a friendly Chinese error', async () => {
    const ole = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, ...new Array(64).fill(0)])
    expect(isLegacyXlsBuffer(ole)).toBe(true)
    await expect(parseXlsxBuffer(ole)).rejects.toBeInstanceOf(LegacyXlsFormatError)
    await expect(parseXlsxBuffer(ole)).rejects.toThrow('请先将 .xls 另存为 .xlsx 后上传')
    expect(isLegacyXlsBuffer(enc.encode('PK\u0003\u0004'))).toBe(false)
  })

  it('surfaces load failures in the viewer instead of an unhandled rejection', async () => {
    const viewer = await readFile(path.join(WEB_DIR, 'sheet-canvas-viewer.js'), 'utf8')
    expect(viewer).toContain("viewState.loadError = describeLoadError(err)")
    expect(viewer).toContain("id = 'sheet-load-error'")
    expect(viewer).toMatch(/async function loadAndReconcile\(\)[\s\S]*?try \{[\s\S]*?catch \(err\)/)
  })
})

describe('M4: large ledgers stay responsive', () => {
  it('indexes annotations by rowKey for O(1) lookups across 10k rows', () => {
    const rows = Array.from({ length: 10_000 }, (_, i) => ({
      rowKey: `bank:f1:银行流水:${i + 1}`,
      rowId: `BNK-${String(i + 1).padStart(5, '0')}`,
      sheetId: 'bank',
      sheetName: '银行流水',
      sourceFileId: 'f1',
    }))
    const anns = rows.map((r, i) => ({
      id: `a${i}`,
      status: 'open',
      targetId: 'f1',
      anchor: { targetId: 'f1', locator: { kind: 'cell_range', cellRef: r.rowId, custom: { rowKey: r.rowKey } } },
    }))
    const t0 = performance.now()
    const index = buildAnnotationIndex(anns)
    let hits = 0
    for (const row of rows) if (findAnnotationForRow(row, index, 'f1')) hits += 1
    const elapsed = performance.now() - t0
    expect(hits).toBe(10_000)
    expect(elapsed).toBeLessThan(1_000)
  })

  it('matches legacy rowKey/cellRef marks but never a mark that belongs to another row', () => {
    const rowA = { rowKey: 'bank:fa:流水A:1', rowId: 'BNK-001', sheetId: 'bank', sheetName: '流水A', sourceFileId: 'fa' }
    const rowB = { rowKey: 'bank:fa:流水B:1', rowId: 'BNK-001', sheetId: 'bank', sheetName: '流水B', sourceFileId: 'fa' }
    const mark = (rowKey: string, sectionTitle: string) => ({
      id: rowKey,
      status: 'open',
      targetId: 'fa',
      anchor: { locator: { kind: 'cell_range', cellRef: 'BNK-001', sectionTitle, custom: { rowKey } } },
    })
    expect(findAnnotationForRow(rowA, [mark(rowA.rowKey, '流水A')], 'fa')?.id).toBe(rowA.rowKey)
    expect(findAnnotationForRow(rowB, [mark(rowA.rowKey, '流水A')], 'fa')).toBeNull()
    // legacy mark created before rowKey became file-scoped
    expect(findAnnotationForRow(rowA, [mark('bank:BNK-001', '流水A')], 'fa')).toBeTruthy()
  })

  it('reconciles 10k bank + 10k invoice rows quickly', () => {
    const bank: string[] = [BANK_HEADER.trim()]
    const inv: string[] = [INV_HEADER.trim()]
    for (let i = 0; i < 10_000; i++) {
      const cp = `供应商${i % 400}`
      const day = String((i % 27) + 1).padStart(2, '0')
      bank.push(`2026-12-${day},${cp},${(i + 1.37).toFixed(2)}`)
      inv.push(`2026-12-${day},${cp},${(i + 1.37).toFixed(2)},F${i}`)
    }
    const t0 = performance.now()
    const model = buildReconciliationModel([
      source('fb', '银行流水', `${bank.join('\n')}\n`),
      source('fi', '报销台账', `${inv.join('\n')}\n`),
    ])
    const elapsed = performance.now() - t0
    expect(model.bankRows).toHaveLength(10_000)
    expect(model.kpis.reconciledCount).toBe(10_000)
    expect(elapsed).toBeLessThan(8_000)
  })

  it('debounces search, caps rendered rows and renders paginated tables', async () => {
    const viewer = await readFile(path.join(WEB_DIR, 'sheet-canvas-viewer.js'), 'utf8')
    expect(SHEET_RENDER_PAGE_SIZE).toBeGreaterThan(0)
    expect(SHEET_RENDER_PAGE_SIZE).toBeLessThanOrEqual(1_000)
    expect(viewer).toContain('SEARCH_DEBOUNCE_MS')
    expect(viewer).toContain('setTimeout(applySearch, SEARCH_DEBOUNCE_MS)')
    expect(viewer).toContain("id = 'btn-sheet-show-more'")
    expect(viewer).toContain('buildAnnotationIndex(openAnnotations)')
  })
})

describe('LOW findings', () => {
  it('parses a self-closing <row/> without shifting the next row', async () => {
    const sheetXml =
      '<?xml version="1.0"?><worksheet><sheetData>' +
      '<row r="1"><c r="A1" t="inlineStr"><is><t>H1</t></is></c></row>' +
      '<row r="2" ht="20" customHeight="1"/>' +
      '<row r="3"><c r="A3" t="inlineStr"><is><t>R3</t></is></c></row>' +
      '<row r="4"><c r="A4" t="inlineStr"><is><t>R4</t></is></c></row>' +
      '</sheetData></worksheet>'
    const zip = await zipEntries([
      { name: 'xl/workbook.xml', data: enc.encode('<workbook xmlns:r="x"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>') },
      {
        name: 'xl/_rels/workbook.xml.rels',
        data: enc.encode('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'),
      },
      { name: 'xl/worksheets/sheet1.xml', data: enc.encode(sheetXml) },
    ])
    const parsed = await parseXlsxBuffer(zip)
    expect(parsed.sheets[0]!.rows).toEqual([['H1'], [], ['R3'], ['R4']])
  })

  it('round-trips an exported workbook after the row regex change', async () => {
    const bytes = await buildXlsxWorkbookBuffer([{ name: 'T', rows: [['a', 'b'], ['1', '2']] }])
    const parsed = await parseXlsxBuffer(bytes)
    expect(parsed.sheets[0]!.rows).toEqual([['a', 'b'], ['1', '2']])
  })

  it('counts a customer annotation_batch as a billable turn, but not free single stagings', () => {
    const base = { definition: { agentProfile: {} }, studioStatus: null, awaitingFrontdesk: false }
    const batch = deriveTeamState({
      ...base,
      events: [
        {
          seq: 1,
          actor: { role: 'customer', id: 'u1' },
          createdAt: '2026-12-24T03:00:00.000Z',
          payload: { kind: 'annotation_batch', annotationIds: ['a1'] },
        },
      ],
    })
    expect(batch.coordinatorReceipt).toBeTruthy()
    const staged = deriveTeamState({
      ...base,
      events: [
        {
          seq: 1,
          actor: { role: 'customer', id: 'u1' },
          createdAt: '2026-12-24T03:00:00.000Z',
          payload: { kind: 'annotation', intent: 'verify' },
        },
      ],
    })
    expect(staged.coordinatorReceipt).toBeNull()
  })

  it('only counts sheet annotations as staged sheet marks', () => {
    expect(isSheetAnnotation({ anchor: { locator: { kind: 'cell_range', cellRef: 'BNK-001' } } })).toBe(true)
    expect(isSheetAnnotation({ anchor: { locator: { kind: 'text_range', exact: 'x' } } })).toBe(false)
  })

  it('keeps the col-status class and clean tax formatting in the viewer source', async () => {
    const viewer = await readFile(path.join(WEB_DIR, 'sheet-canvas-viewer.js'), 'utf8')
    expect(viewer).not.toContain("createElement('td', 'col-status')")
    expect(viewer).toContain("makeEl('td', 'col-status')")
    expect(viewer).not.toMatch(/taxRateBps \/ 100\)\.toFixed\(0\)/)
  })
})

describe('H1: composer × is local-only', () => {
  it('never persists a server-side dismiss unless the sheet canvas 「清空」 asks for it', async () => {
    const app = await readFile(path.join(WEB_DIR, 'app.js'), 'utf8')
    expect(app).toContain('async function dismissStagedContextForProject(projectId, opts = {})')
    expect(app).toMatch(/const persist = opts\.persist === true/)
    // the only updateAnnotation(...'dismissed') call lives behind `if (persist)`
    const fnStart = app.indexOf('async function dismissStagedContextForProject')
    const fnEnd = app.indexOf('function renderComposerStagedBar')
    const fnBody = app.slice(fnStart, fnEnd)
    expect(fnBody.indexOf('if (persist)')).toBeGreaterThan(-1)
    expect(fnBody.indexOf('api.updateAnnotation')).toBeGreaterThan(fnBody.indexOf('if (persist)'))
    // composer × => local only
    expect(app).toMatch(/clearBtn\.addEventListener\('click', \(\) => \{\s*void dismissStagedContextForProject\(projectId, \{ persist: false \}\)/)
    // sheet canvas 「清空」 => persisted only for the sheet recipe
    expect(app).toMatch(/persist: state\.definition\?\.canvasPluginId === 'sheet'/)
  })
})

describe('LOW: failed storefront upload cleanup', () => {
  it('purges the empty project it created when nothing was uploaded', async () => {
    const app = await readFile(path.join(WEB_DIR, 'app.js'), 'utf8')
    const start = app.indexOf('async function handleStorefrontFinanceUpload')
    const end = app.indexOf('function openQuickUploadView')
    const body = app.slice(start, end)
    expect(body).toContain('discardEmptyStorefrontProject(createdProjectId)')
    expect(body).toContain('api.purgeProject(projectId)')
    expect(body).toContain('createdProjectId && !hasUploaded')
  })
})
