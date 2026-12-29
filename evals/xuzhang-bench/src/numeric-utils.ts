// Scale-normalized Chinese/English numeric parser, equivalence engine, and Markdown table sum verifier.
import { makeSnippet, stripInlineMarkdown } from './text-utils.ts'
import type { ParsedMdTable } from './markdown-utils.ts'

export type QuantityKind = 'currency' | 'duration' | 'percent' | 'storage' | 'bandwidth' | 'date' | 'count'

export interface NormalizedQuantity {
  kind: QuantityKind
  baseValue: number
  baseUnit: string
  raw: string
  numericValue: number
  rawUnit: string
  isoDate?: string
}

export interface TableArithmeticIssue {
  file: string
  line: number
  rowLabel: string
  columnHeader: string
  statedRaw: string
  statedValue: number
  computedSum: number
  unit: string
  snippet: string
}

const DATE_RE = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?$/
const QUANTITY_RE =
  /^[¥￥$]?\s*(-?\d+(?:,\d{3})*(?:\.\d+)?)\s*(亿元|万元|千元|元|亿|万|%|％|工作日|天|日|小时|分钟|分|秒|毫秒|个月|月|年|TB|GB|MB|Gbps|Mbps|ms|min|hr|h|s|个|台|套|项|人|家|次|座)?$/i

const SUMMARY_ROW_RE =
  /^(?:[\u4e00-\u9fffA-Za-z0-9]{0,8}?(?:小计|合计|合計|总计|總計|汇总|總匯|总投资|total)(?:\s*[（(][^）)]*[）)])?)\s*[:：]?$/i
const SUBTOTAL_ROW_RE = /^[\u4e00-\u9fffA-Za-z0-9]{0,6}?小计(?:[（(][^）)]*[）)])?\s*[:：]?$/i
const INDEX_OR_BLANK_CELL_RE = /^(?:|-|—|–|－|\d+\.?|#\d+|序号)$/

export function stripParentheticals(raw: string): string {
  return raw.replace(/[（(][^）)]*[）)]/g, '').trim()
}

export function parseScaleQuantity(rawInput: string, fallbackUnit = ''): NormalizedQuantity | null {
  const cleaned = stripParentheticals(stripInlineMarkdown(rawInput))
    .replace(/^[≤≥<>≈约至达不超过不少于低于高于为是:\s：]+/, '')
    .replace(/[，。；、）)]+$/, '')
    .trim()
  if (!cleaned) return null

  const dm = DATE_RE.exec(cleaned)
  if (dm) {
    const y = dm[1]!
    const m = dm[2]!.padStart(2, '0')
    const d = dm[3]!.padStart(2, '0')
    return {
      kind: 'date',
      baseValue: Date.UTC(Number(y), Number(m) - 1, Number(d)),
      baseUnit: 'date',
      raw: cleaned,
      numericValue: Number(`${y}${m}${d}`),
      rawUnit: 'date',
      isoDate: `${y}-${m}-${d}`,
    }
  }

  const m = QUANTITY_RE.exec(cleaned)
  if (!m) return null
  const num = Number(m[1]!.replace(/,/g, ''))
  if (!Number.isFinite(num)) return null
  const unit = (m[2] ?? fallbackUnit ?? '').trim()
  const lower = unit.toLowerCase()

  if (unit === '亿元' || unit === '亿') return { kind: 'currency', baseValue: num * 1e8, baseUnit: '元', raw: cleaned, numericValue: num, rawUnit: unit }
  if (unit === '万元' || unit === '万') return { kind: 'currency', baseValue: num * 1e4, baseUnit: '元', raw: cleaned, numericValue: num, rawUnit: unit }
  if (unit === '千元') return { kind: 'currency', baseValue: num * 1e3, baseUnit: '元', raw: cleaned, numericValue: num, rawUnit: unit }
  if (unit === '元') return { kind: 'currency', baseValue: num, baseUnit: '元', raw: cleaned, numericValue: num, rawUnit: unit }
  if (unit === '%' || unit === '％') return { kind: 'percent', baseValue: num, baseUnit: '%', raw: cleaned, numericValue: num, rawUnit: '%' }
  if (unit === '年' && num < 100) return { kind: 'duration', baseValue: num * 365 * 1440, baseUnit: '分钟', raw: cleaned, numericValue: num, rawUnit: unit }
  if (unit === '个月' || unit === '月') return { kind: 'duration', baseValue: num * 30 * 1440, baseUnit: '分钟', raw: cleaned, numericValue: num, rawUnit: unit }
  if (unit === '工作日' || unit === '天' || unit === '日') return { kind: 'duration', baseValue: num * 1440, baseUnit: '分钟', raw: cleaned, numericValue: num, rawUnit: unit }
  if (unit === '小时' || lower === 'h' || lower === 'hr') return { kind: 'duration', baseValue: num * 60, baseUnit: '分钟', raw: cleaned, numericValue: num, rawUnit: unit }
  if (unit === '分钟' || unit === '分' || lower === 'min') return { kind: 'duration', baseValue: num, baseUnit: '分钟', raw: cleaned, numericValue: num, rawUnit: unit }
  if (unit === '秒' || lower === 's') return { kind: 'duration', baseValue: num / 60, baseUnit: '分钟', raw: cleaned, numericValue: num, rawUnit: unit }
  if (unit === '毫秒' || lower === 'ms') return { kind: 'duration', baseValue: num / 60000, baseUnit: '分钟', raw: cleaned, numericValue: num, rawUnit: unit }
  if (lower === 'tb') return { kind: 'storage', baseValue: num * 1024 * 1024, baseUnit: 'MB', raw: cleaned, numericValue: num, rawUnit: unit }
  if (lower === 'gb') return { kind: 'storage', baseValue: num * 1024, baseUnit: 'MB', raw: cleaned, numericValue: num, rawUnit: unit }
  if (lower === 'mb') return { kind: 'storage', baseValue: num, baseUnit: 'MB', raw: cleaned, numericValue: num, rawUnit: unit }
  if (lower === 'gbps') return { kind: 'bandwidth', baseValue: num * 1000, baseUnit: 'Mbps', raw: cleaned, numericValue: num, rawUnit: unit }
  if (lower === 'mbps') return { kind: 'bandwidth', baseValue: num, baseUnit: 'Mbps', raw: cleaned, numericValue: num, rawUnit: unit }
  return { kind: 'count', baseValue: num, baseUnit: unit || 'count', raw: cleaned, numericValue: num, rawUnit: unit }
}

export function areScaleEquivalent(rawA: string, rawB: string, relTolerance = 1e-4): boolean {
  const a = parseScaleQuantity(rawA)
  const b = parseScaleQuantity(rawB)
  if (!a || !b) {
    return stripParentheticals(rawA).replace(/[,\s]/g, '') === stripParentheticals(rawB).replace(/[,\s]/g, '')
  }
  if (a.kind !== b.kind) return false
  if (a.kind === 'date') return a.isoDate === b.isoDate
  if (a.kind === 'count' && a.rawUnit && b.rawUnit && a.rawUnit !== b.rawUnit) return false
  const denom = Math.max(Math.abs(a.baseValue), Math.abs(b.baseValue), 1e-9)
  return Math.abs(a.baseValue - b.baseValue) / denom <= relTolerance
}

function extractHeaderUnit(header: string): string {
  const m = /(亿元|万元|千元|元|%|％|小时|分钟|天|工作日|TB|GB|MB|个|台|套|项|人)/.exec(header)
  return m?.[1] ?? ''
}

function parseTableCellNumber(cell: string, fallbackUnit: string): NormalizedQuantity | null {
  const cleaned = stripInlineMarkdown(cell).replace(/,/g, '').trim()
  if (!cleaned || /^[-—–/]+$/.test(cleaned)) return null
  if (/\d+\s*[~～-]\s*\d+/.test(cleaned)) return null
  const match =
    /^[¥￥$]?\s*(-?\d+(?:\.\d+)?)\s*(亿元|万元|千元|元|%|％|小时|分钟|天|工作日|TB|GB|MB|个|台|套|项|人)?/.exec(cleaned)
  if (!match) return null
  const suffix = cleaned.slice(match[0].length).trim()
  if (suffix && !/^[（(][^）)]*[）)]$/.test(suffix)) return null
  return parseScaleQuantity(`${match[1]}${match[2] ?? ''}`, fallbackUnit)
}

function detectSummaryLabel(cells: readonly string[]): { label: string; labelCol: number } | null {
  const c0 = stripInlineMarkdown(cells[0] ?? '').trim()
  if (SUMMARY_ROW_RE.test(c0)) return { label: c0, labelCol: 0 }
  if (cells.length >= 3 && INDEX_OR_BLANK_CELL_RE.test(c0)) {
    const c1 = stripInlineMarkdown(cells[1] ?? '').trim()
    if (SUMMARY_ROW_RE.test(c1)) return { label: c1, labelCol: 1 }
  }
  return null
}

export function verifyTableArithmetic(tables: readonly ParsedMdTable[]): {
  issues: TableArithmeticIssue[]
  checkedSummaryCells: number
} {
  const issues: TableArithmeticIssue[] = []
  let checkedSummaryCells = 0

  for (const table of tables) {
    if (table.rows.length < 2 || table.headers.length < 2) continue
    const summaryIndices: Array<{ idx: number; isSubtotal: boolean; label: string; labelCol: number }> = []
    for (let r = 0; r < table.rows.length; r += 1) {
      const hit = detectSummaryLabel(table.rows[r]!.cells)
      if (hit) {
        summaryIndices.push({ idx: r, isSubtotal: SUBTOTAL_ROW_RE.test(hit.label), label: hit.label, labelCol: hit.labelCol })
      }
    }
    if (summaryIndices.length === 0) continue

    const summarySet = new Set(summaryIndices.map((s) => s.idx))
    const subtotalIndices = summaryIndices.filter((s) => s.isSubtotal).map((s) => s.idx)

    for (let c = 1; c < table.headers.length; c += 1) {
      const header = table.headers[c] ?? `Col${c + 1}`
      if (/(?:单价|编号|序号|年份|日期|周期|工期|版本|指标|同比|环比)/.test(header)) continue
      const headerUnit = extractHeaderUnit(header)

      let lastSubtotalIdx = -1
      for (const sInfo of summaryIndices) {
        if (c <= sInfo.labelCol) continue
        const sumRow = table.rows[sInfo.idx]!
        const statedCell = sumRow.cells[c] ?? ''
        const statedQty = parseTableCellNumber(statedCell, headerUnit)
        if (!statedQty || statedQty.kind === 'date') continue

        let constituentIdxs: number[] = []
        if (sInfo.isSubtotal) {
          for (let r = lastSubtotalIdx + 1; r < sInfo.idx; r += 1) {
            if (!summarySet.has(r)) constituentIdxs.push(r)
          }
          lastSubtotalIdx = sInfo.idx
        } else if (subtotalIndices.length > 0 && subtotalIndices.every((si) => si < sInfo.idx)) {
          constituentIdxs = subtotalIndices
        } else {
          for (let r = 0; r < sInfo.idx; r += 1) {
            if (!summarySet.has(r)) constituentIdxs.push(r)
          }
        }

        const parsedConstituents: NormalizedQuantity[] = []
        for (const rIdx of constituentIdxs) {
          const qty = parseTableCellNumber(table.rows[rIdx]!.cells[c] ?? '', headerUnit)
          if (qty && qty.kind === statedQty.kind) parsedConstituents.push(qty)
        }
        if (parsedConstituents.length < 2) continue
        checkedSummaryCells += 1

        const computedBase = parsedConstituents.reduce((acc, q) => acc + q.baseValue, 0)
        const diff = Math.abs(computedBase - statedQty.baseValue)
        const scaleFactor = statedQty.numericValue !== 0 ? statedQty.baseValue / statedQty.numericValue : 1
        const computedInStatedUnit = scaleFactor !== 0 ? Math.round((computedBase / scaleFactor) * 10000) / 10000 : computedBase
        const relDiff = diff / Math.max(Math.abs(statedQty.baseValue), Math.abs(computedBase), 1)
        const absInStated = Math.abs(computedInStatedUnit - statedQty.numericValue)
        const allIntegers =
          Number.isInteger(statedQty.numericValue) &&
          parsedConstituents.every((q) => Number.isInteger(q.numericValue))

        if ((relDiff > 0.001 && absInStated > 0.02) || (allIntegers && absInStated >= 1)) {
          issues.push({
            file: table.file,
            line: sumRow.line,
            rowLabel: sInfo.label,
            columnHeader: header,
            statedRaw: statedCell.trim(),
            statedValue: statedQty.numericValue,
            computedSum: computedInStatedUnit,
            unit: statedQty.rawUnit || headerUnit || statedQty.baseUnit,
            snippet: makeSnippet(sumRow.cells.join(' | ')),
          })
        }
      }
    }
  }
  return { issues, checkedSummaryCells }
}
