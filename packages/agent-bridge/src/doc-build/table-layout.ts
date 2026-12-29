// CJK-Aware Executive Table Column-Width Engine for Enterprise `.docx` Output.
// Measures true CJK double-width vs ASCII/digit/narrow-punctuation visual width, protects
// atomic ID/date/metric columns from awkward wrapping without bloating narrow ID columns,
// allocates uncapped proportional width to wide Chinese prose columns, and distributes
// rounding remainders proportionally across wide columns (never dumping diff into last col).
import { runsToPlainText } from './markdown-inline.ts'
import type { InlineRun, MarkdownTableBlock } from './types.ts'

export function getTableCellMarginHorizontalTwips(colCount: number): number {
  return colCount >= 7 ? 80 : 130
}
const ID_HEADER_RE = /^(?:id|no\.?|#|序号|编号|行号|项次|序)$/i
const ATOMIC_VALUE_RE =
  /^(?:[+-]?[#vV]?\d[\d.,:%/\-_+~]*(?:\s*[a-zA-Z%万亿元天周月年秒分时]{1,4})?|[<>]=?\s*\d[\d.,]*\s*[a-zA-Z%万亿元天周月年秒分时]*|\d{4}[-/.年]\d{1,2}(?:[-/.月]\d{1,2}日?)?|\d{4}[-/\s]?Q[1-4]|[¥$€£]\s*\d[\d.,]*[万亿kKmMbB]?|[A-Za-z]{1,4}[-_]?\d{1,5}|P[0-4]|T[0-9]|S[0-9]|OK|N\/A|TBD|PASS|FAIL|高|中|低|是|否|已完成|进行中|待启动)$/i

function isCjkOrFullWidthCodePoint(cp: number): boolean {
  return (
    (cp >= 0x2e80 && cp <= 0x303f) ||
    (cp >= 0x3040 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    cp >= 0x20000
  )
}

export function measureVisualCharUnits(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0x20
  if (isCjkOrFullWidthCodePoint(cp)) return 2.0
  if (cp <= 0x7e) {
    if ('ilI|!.,:;\'`'.includes(ch)) return 0.55
    if ('-()[]/\\ tfrj'.includes(ch)) return 0.72
    if (ch === '%') return 1.15
    if ((cp >= 0x30 && cp <= 0x39) || '$+=<>'.includes(ch)) return 1.05
    if ('WMQGOHDNU'.includes(ch)) return 1.2
    if (cp >= 0x41 && cp <= 0x5a) return 1.08
    if (ch === 'w' || ch === 'm') return 1.12
    return 0.94
  }
  if (ch === '—' || ch === '…') return 1.8
  if (ch === '·' || ch === '–') return 0.8
  return 1.45
}

export function measureVisualLineUnits(line: string): number {
  let total = 0
  for (const ch of line) total += measureVisualCharUnits(ch)
  return total
}

export function measureCellVisualUnits(runs: readonly InlineRun[], boldMultiplier = 1): number {
  const plain = runsToPlainText(runs)
  if (!plain.trim()) return 0
  let maxLine = 0
  for (const seg of plain.split('\n')) {
    const trimmed = seg.trim()
    if (!trimmed) continue
    const u = measureVisualLineUnits(trimmed)
    if (u > maxLine) maxLine = u
  }
  return maxLine * boldMultiplier
}

interface ColumnMetrics {
  headerUnits: number
  maxCellUnits: number
  p85CellUnits: number
  effectiveUnits: number
  isCompactId: boolean
  isAtomic: boolean
  minTwips: number
  naturalTwips: number
}

function percentile(sortedAsc: readonly number[], p: number): number {
  if (sortedAsc.length === 0) return 0
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.floor((sortedAsc.length - 1) * p)))
  return sortedAsc[idx]!
}

function analyzeColumn(
  headerRuns: readonly InlineRun[],
  colCells: readonly (readonly InlineRun[])[],
  contentWidthTwips: number,
  halfEmTwips: number,
  cellPadTwips: number,
): ColumnMetrics {
  const headerText = runsToPlainText(headerRuns).trim()
  const headerUnits = Math.max(2.0, measureCellVisualUnits(headerRuns, 1.08))
  const cellWidths: number[] = []
  let atomicCount = 0
  let nonEmptyCount = 0

  for (const cell of colCells) {
    const text = runsToPlainText(cell).trim()
    if (!text) continue
    nonEmptyCount += 1
    const hasCode = cell.some((r) => r.kind === 'text' && r.code)
    const hasBold = cell.some((r) => r.kind !== 'break' && r.bold)
    const u = measureCellVisualUnits(cell, hasCode ? 1.12 : hasBold ? 1.08 : 1.0)
    cellWidths.push(u)
    const lines = text.split('\n').map((s) => s.trim()).filter(Boolean)
    if (lines.every((l) => l.length <= 16 && (ATOMIC_VALUE_RE.test(l) || measureVisualLineUnits(l) <= 10.5))) {
      atomicCount += 1
    }
  }

  cellWidths.sort((a, b) => a - b)
  const maxCellUnits = cellWidths.length > 0 ? cellWidths[cellWidths.length - 1]! : 0
  const p85CellUnits = percentile(cellWidths, 0.85)
  const peakUnits = Math.max(headerUnits, maxCellUnits)
  const effectiveUnits = Math.max(headerUnits, p85CellUnits, maxCellUnits * 0.92)

  const isCompactId =
    (ID_HEADER_RE.test(headerText) && maxCellUnits <= 7.5) ||
    (peakUnits <= 5.2 && nonEmptyCount > 0 && atomicCount === nonEmptyCount)

  const isAtomic =
    !isCompactId &&
    nonEmptyCount > 0 &&
    atomicCount >= Math.ceil(nonEmptyCount * 0.85) &&
    peakUnits <= 16 &&
    headerUnits <= 14

  const headerNoWrap = Math.ceil(cellPadTwips + headerUnits * halfEmTwips)
  const maxDataNoWrap = Math.ceil(cellPadTwips + maxCellUnits * halfEmTwips)
  const naturalTwips = Math.ceil(cellPadTwips + effectiveUnits * halfEmTwips)

  let minTwips: number
  if (isCompactId) {
    minTwips = Math.max(520, Math.min(920, Math.max(headerNoWrap, maxDataNoWrap)))
  } else if (isAtomic) {
    minTwips = Math.min(
      Math.floor(contentWidthTwips * 0.28),
      Math.max(640, headerNoWrap + 40, maxDataNoWrap + 40),
    )
  } else {
    minTwips = Math.min(
      Math.floor(contentWidthTwips * 0.22),
      Math.max(760, Math.min(headerNoWrap, 1680)),
    )
  }

  return {
    headerUnits,
    maxCellUnits,
    p85CellUnits,
    effectiveUnits,
    isCompactId,
    isAtomic,
    minTwips,
    naturalTwips: Math.max(minTwips, naturalTwips),
  }
}

function finalizeExactWidths(
  rawWidths: readonly number[],
  minWidths: readonly number[],
  contentWidthTwips: number,
  flexibleFlags: readonly boolean[],
): number[] {
  const colCount = rawWidths.length
  const widths = rawWidths.map((w) => Math.floor(w))
  let diff = contentWidthTwips - widths.reduce((a, b) => a + b, 0)

  if (diff > 0) {
    // Hamilton Largest-Remainder distribution; ties go to widest flexible columns (never last col)
    const order = rawWidths
      .map((raw, idx) => ({
        idx,
        frac: raw - widths[idx]!,
        flex: flexibleFlags[idx] ? 1 : 0,
        width: widths[idx]!,
      }))
      .sort((a, b) => b.frac - a.frac || b.flex - a.flex || b.width - a.width || a.idx - b.idx)

    let cursor = 0
    while (diff > 0) {
      const target = order[cursor % colCount]!
      widths[target.idx] = widths[target.idx]! + 1
      diff -= 1
      cursor += 1
    }
  } else if (diff < 0) {
    const order = widths
      .map((w, idx) => ({ idx, slack: Math.max(0, w - minWidths[idx]!), width: w }))
      .sort((a, b) => b.slack - a.slack || b.width - a.width || a.idx - b.idx)
    let guard = colCount * 4 + Math.abs(diff)
    while (diff < 0 && guard > 0) {
      let reduced = false
      for (const item of order) {
        if (diff === 0) break
        if (widths[item.idx]! > minWidths[item.idx]!) {
          widths[item.idx] = widths[item.idx]! - 1
          diff += 1
          reduced = true
        }
      }
      if (!reduced) {
        const widestIdx = widths.reduce((best, w, idx) => (w > widths[best]! ? idx : best), 0)
        const absMin = Math.min(240, Math.max(1, Math.floor(contentWidthTwips / colCount)))
        widths[widestIdx] = Math.max(absMin, widths[widestIdx]! - 1)
        diff += 1
      }
      guard -= 1
    }
  }

  return widths
}

export function computeTableColWidthsTwips(
  table: MarkdownTableBlock,
  contentWidthTwips: number,
  bodySizeHalfPt = 21,
): number[] {
  const colCount = Math.max(1, table.headers.length)
  if (colCount === 1) return [contentWidthTwips]

  const halfEmTwips = Math.max(96, bodySizeHalfPt * 5.45)
  const cellPadTwips = getTableCellMarginHorizontalTwips(colCount) * 2 + 30
  const sampleRows = table.rows.slice(0, 60)
  const metrics: ColumnMetrics[] = []
  for (let c = 0; c < colCount; c += 1) {
    const colCells = sampleRows.map((row) => row[c] ?? [])
    metrics.push(analyzeColumn(table.headers[c] ?? [], colCells, contentWidthTwips, halfEmTwips, cellPadTwips))
  }

  let minWidths = metrics.map((m) => m.minTwips)
  const sumMin = minWidths.reduce((a, b) => a + b, 0)
  const flexibleFlags = metrics.map((m) => !m.isCompactId)
  let rawWidths: number[]

  if (sumMin > contentWidthTwips) {
    // Dense multi-column table (e.g. 7-12 cols): scale minimums while preserving prose-column nudge
    const hardFloor = Math.min(300, Math.max(1, Math.floor(contentWidthTwips / colCount)))
    const distributable = Math.max(0, contentWidthTwips - hardFloor * colCount)
    const overload = Math.min(1, (sumMin - contentWidthTwips) / Math.max(1, contentWidthTwips))
    const weights = metrics.map((m) => {
      const proseExcess = Math.max(0, m.naturalTwips - m.minTwips)
      const proseNudge = m.isCompactId || m.isAtomic ? 0 : proseExcess * 0.28 * (0.45 + 0.55 * overload)
      return Math.max(1, m.minTwips - hardFloor + proseNudge)
    })
    const weightSum = weights.reduce((a, b) => a + b, 0) || colCount
    rawWidths = weights.map((w) => hardFloor + (distributable * w) / weightSum)
    minWidths = metrics.map(() => hardFloor)
    return finalizeExactWidths(rawWidths, minWidths, contentWidthTwips, flexibleFlags)
  }

  const naturalWidths = metrics.map((m, idx) => Math.max(minWidths[idx]!, m.naturalTwips))
  const sumNatural = naturalWidths.reduce((a, b) => a + b, 0)

  if (sumNatural <= contentWidthTwips) {
    const slack = contentWidthTwips - sumNatural
    const hasProse = metrics.some((m) => !m.isCompactId && !m.isAtomic)
    const slackWeights = metrics.map((m) => {
      const u = Math.max(1.0, m.effectiveUnits)
      if (!hasProse) return Math.pow(u, 0.75)
      return m.isCompactId || m.isAtomic ? Math.pow(u, 0.75) : Math.pow(u, 1.25)
    })
    const totalWeight = slackWeights.reduce((a, b) => a + b, 0) || colCount
    rawWidths = naturalWidths.map((nat, idx) => nat + (slack * slackWeights[idx]!) / totalWeight)
  } else {
    const remaining = Math.max(0, contentWidthTwips - minWidths.reduce((a, b) => a + b, 0))
    const extraDemands = metrics.map((m, idx) => {
      const rawExtra = Math.max(0, naturalWidths[idx]! - minWidths[idx]!)
      if (m.isCompactId) return rawExtra * 0.1
      if (m.isAtomic) return rawExtra * 0.35
      return rawExtra
    })
    const sumExtra = extraDemands.reduce((a, b) => a + b, 0)
    if (sumExtra > 0) {
      rawWidths = minWidths.map((minW, idx) => minW + (remaining * extraDemands[idx]!) / sumExtra)
    } else {
      const weights = metrics.map((m) => (m.isCompactId ? 0.2 : m.effectiveUnits))
      const totalWeight = weights.reduce((a, b) => a + b, 0) || colCount
      rawWidths = minWidths.map((minW, idx) => minW + (remaining * weights[idx]!) / totalWeight)
    }
  }

  return finalizeExactWidths(rawWidths, minWidths, contentWidthTwips, flexibleFlags)
}
