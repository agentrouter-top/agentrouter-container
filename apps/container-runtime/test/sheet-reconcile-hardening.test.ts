import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import * as reconcileFacade from '../web/modules/sheet-reconcile.js'
import {
  buildReconciliationModel,
  formatFenToYuan,
  parseYuanToFen,
} from '../web/modules/sheet-reconcile.js'
// @ts-expect-error -- internal JS submodule tested directly for strict Gregorian validation
import { daysBetweenIsoDates, parseIsoDateUtcMs } from '../web/modules/sheet-reconcile/parse-and-format.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const APP_ROOT = path.resolve(__dirname, '..')
const MODULES_DIR = path.join(APP_ROOT, 'web', 'modules')

const EXPECTED_EXPORTS = [
  'SKIP_INGESTION_SHEET_NAMES',
  'buildReconciliationModel',
  'classifySheetKind',
  'computeReconciliationKpis',
  'filterLedgerRows',
  'formatFenToYuan',
  'formatTaxRateBps',
  'mapHeaderColumns',
  'normalizeDateString',
  'normalizeSheetRows',
  'parseTaxRateBps',
  'parseYuanToFen',
  'reconcileLedgers',
  'shouldSkipSheetName',
  'sortLedgerRows',
]

describe('sheet-reconcile hardening (Chinese CSV fullwidth negatives, strict Gregorian dates, Docker COPY & split)', () => {
  it('1. parses Chinese bank CSV fullwidth accounting parentheses & Unicode minus signs with exact integer-fen precision', () => {
    expect(parseYuanToFen('（1,280.00）')).toBe(-128_000)
    expect(parseYuanToFen('（¥1,280.00）')).toBe(-128_000)
    expect(parseYuanToFen('¥（1,280.00）')).toBe(-128_000)
    expect(parseYuanToFen('（1，280．50）')).toBe(-128_050)
    expect(parseYuanToFen('－1,280.00')).toBe(-128_000) // U+FF0D fullwidth minus
    expect(parseYuanToFen('−1,280.50')).toBe(-128_050) // U+2212 math minus
    expect(parseYuanToFen('–500.05')).toBe(-50_005) // U+2013 en-dash
    expect(parseYuanToFen('￥－3,456.78')).toBe(-345_678)
    expect(parseYuanToFen('(1,280.00)')).toBe(-128_000)
    expect(parseYuanToFen('-1,280.00')).toBe(-128_000)

    // Zero normalization: never emit -0
    for (const zeroLike of ['－0.00', '−0', '（0.00）', '(0)', '-0.00']) {
      const fen = parseYuanToFen(zeroLike)
      expect(Object.is(fen, 0), `${zeroLike} must parse to +0`).toBe(true)
    }

    // Exact integer-fen half-up rounding without IEEE-754 drift
    expect(parseYuanToFen('19.995')).toBe(2000)
    expect(parseYuanToFen('－19.995')).toBe(-2000)
    expect(formatFenToYuan(parseYuanToFen('（1,280.00）')!)).toBe('-¥1,280.00')
  })

  it('2. strictly validates Gregorian calendar dates and prevents impossible dates from triggering false cutoff anomalies', () => {
    expect(parseIsoDateUtcMs('2026-02-28')).not.toBeNull()
    expect(parseIsoDateUtcMs('2024-02-29')).not.toBeNull() // leap year valid
    expect(parseIsoDateUtcMs('2026-02-29')).toBeNull() // non-leap year rejected
    expect(parseIsoDateUtcMs('2026-02-30')).toBeNull()
    expect(parseIsoDateUtcMs('2026-04-31')).toBeNull()
    expect(parseIsoDateUtcMs('2026-13-45')).toBeNull()
    expect(parseIsoDateUtcMs('2026-00-10')).toBeNull()
    expect(daysBetweenIsoDates('2026-02-30', '2026-03-02')).toBeNull()
    expect(daysBetweenIsoDates('2026-12-01', '2026-12-06')).toBe(5)

    // Impossible date on a matched pair must NOT roll forward into March/future year or trigger false cutoff anomaly
    const model = buildReconciliationModel([
      {
        fileName: 'bank.csv',
        sheetName: '银行流水明细',
        sheetKindHint: 'bank',
        rows: [
          ['流水号', '交易日期', '对方户名', '摘要', '支出金额'],
          ['BNK-1', '2026-12-02', '阿里云', '正常流水1', '1000.00'],
          ['BNK-2', '2026-12-04', '腾讯科技', '正常流水2', '2000.00'],
          ['BNK-3', '2026-02-30', '异常日期商户', '非法日期不应误报跨期', '500.00'],
        ],
      },
      {
        fileName: 'inv.csv',
        sheetName: '报销与发票台账',
        sheetKindHint: 'invoice',
        rows: [
          ['报销单号', '报销日期', '收款方', '费用说明', '含税金额', '发票号码'],
          ['INV-1', '2026-12-02', '阿里云', '正常流水1', '1000.00', 'FP-1001'],
          ['INV-2', '2026-12-04', '腾讯科技', '正常流水2', '2000.00', 'FP-1002'],
          ['INV-3', '2026-13-45', '异常日期商户', '非法日期不应误报跨期', '500.00', 'FP-1003'],
        ],
      },
    ])
    const cutoffAnomalies = model.discrepancies.filter((d) => d.type === 'cutoff_or_threshold')
    expect(cutoffAnomalies).toHaveLength(0)
  })

  it('3. preserves 15/15 exact export parity, Dockerfile COPY coverage, <60L barrel, <340L submodules & 0 cycles', async () => {
    expect(Object.keys(reconcileFacade).sort()).toEqual(EXPECTED_EXPORTS)

    const dockerfile = await readFile(path.join(APP_ROOT, 'Dockerfile'), 'utf8')
    expect(dockerfile).toContain('apps/container-runtime/web/modules/sheet-reconcile')

    const barrelSrc = await readFile(path.join(MODULES_DIR, 'sheet-reconcile.js'), 'utf8')
    expect(barrelSrc.split('\n').length).toBeLessThan(60)

    const subDir = path.join(MODULES_DIR, 'sheet-reconcile')
    const jsFiles = (await readdir(subDir)).filter((f) => f.endsWith('.js')).sort()
    expect(jsFiles.length).toBeGreaterThanOrEqual(4)

    const graph = new Map<string, string[]>()
    for (const file of jsFiles) {
      const src = await readFile(path.join(subDir, file), 'utf8')
      expect(src.split('\n').length, `${file} must be <340L`).toBeLessThan(340)
      expect(src).not.toMatch(/\.innerHTML\s*=|insertAdjacentHTML|outerHTML\s*=/i)
      graph.set(file, [...src.matchAll(/from\s+['"]\.\/([^'"]+\.js)['"]/g)].map((m) => m[1]!))
    }

    const visiting = new Set<string>()
    const visited = new Set<string>()
    const dfs = (node: string) => {
      if (visited.has(node)) return
      expect(visiting.has(node), `Import cycle at ${node}`).toBe(false)
      visiting.add(node)
      for (const dep of graph.get(node) ?? []) dfs(dep)
      visiting.delete(node)
      visited.add(node)
    }
    for (const file of jsFiles) dfs(file)
  })
})
