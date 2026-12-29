// Proportional DXA column-width solver (strictly summing to CONTENT_WIDTH_TWIPS = 9026)
// and styled GFM table builder for publication-grade Word exports.

import {
  AlignmentType,
  BorderStyle,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableLayoutType,
  TableRow,
  WidthType,
} from 'docx'
import { COLORS, CONTENT_WIDTH_TWIPS, stripInlineMarkdown } from './styles.ts'
import { parseInlineRuns } from './inline-runs.ts'

export function mapMarkedAlign(
  align: 'center' | 'left' | 'right' | null,
): (typeof AlignmentType)[keyof typeof AlignmentType] {
  if (align === 'center') return AlignmentType.CENTER
  if (align === 'right') return AlignmentType.RIGHT
  return AlignmentType.LEFT
}

function measurePlainVisualLength(clean: string): number {
  let len = 0
  for (const ch of clean) {
    len += ch.charCodeAt(0) > 127 ? 1.8 : 1
  }
  return len
}

function visualTextLength(raw: string): number {
  if (/<br\b[^>]*\/?>/i.test(raw)) {
    const parts = raw.split(/<br\b[^>]*\/?>/i)
    let maxLine = 0
    for (const part of parts) {
      const len = measurePlainVisualLength(stripInlineMarkdown(part).trim())
      if (len > maxLine) maxLine = len
    }
    return maxLine
  }
  return measurePlainVisualLength(stripInlineMarkdown(raw).trim())
}

export function computeProportionalColumnWidths(
  headerCells: string[],
  bodyRows: string[][],
  colCount: number,
  totalWidthTwips = CONTENT_WIDTH_TWIPS,
): number[] {
  if (colCount <= 1) return [totalWidthTwips]

  const sampleRows = bodyRows.slice(0, 14)
  const weights: number[] = []

  for (let c = 0; c < colCount; c += 1) {
    const header = stripInlineMarkdown(headerCells[c] ?? '').trim()
    const cellLens = sampleRows.map((r) => visualTextLength(r[c] ?? ''))
    const avgLen =
      cellLens.length > 0 ? cellLens.reduce((a, b) => a + b, 0) / cellLens.length : visualTextLength(header)
    const maxLen = Math.max(visualTextLength(header), ...cellLens, 4)

    let weight = 1.6
    if (
      /^(序号|编号|条款号|评分条款编号|自评得分|得分|分值|人数|数量|单位|版本|复核状态|密级)$/.test(header) ||
      maxLen <= 10
    ) {
      weight = 1.0
    } else if (
      /偏离状态|响应时限|到场时限|恢复目标|频次|时间周期|周期|权属|验收阶段|评审维度|章节定位|佐证材料|责任主体|责任归口/.test(
        header,
      ) ||
      avgLen <= 18
    ) {
      weight = 1.4
    } else if (
      /招标文件要求|投标文件响应|招标评分细则摘要|我方响应方案要点|偏离说明|核心职责|核心技术规格|验收与观察期|应急处置|核验依据|证据底稿/.test(
        header,
      ) ||
      avgLen >= 34
    ) {
      weight = 2.75
    } else if (avgLen >= 22) {
      weight = 2.1
    }

    weights.push(weight)
  }

  const weightSum = weights.reduce((a, b) => a + b, 0) || colCount
  const minColWidth = Math.min(
    Math.floor(totalWidthTwips / colCount),
    Math.max(780, Math.floor(totalWidthTwips * 0.095)),
  )
  const maxColWidth = Math.floor(totalWidthTwips * 0.44)

  const widths = weights.map((w) =>
    Math.max(minColWidth, Math.min(maxColWidth, Math.round((w / weightSum) * totalWidthTwips))),
  )

  const currentSum = widths.reduce((a, b) => a + b, 0)
  if (currentSum !== totalWidthTwips) {
    let diff = totalWidthTwips - currentSum
    const order = widths
      .map((val, idx) => ({ val, idx }))
      .sort((a, b) => b.val - a.val)
    let guard = 0
    while (diff !== 0 && guard < 1000) {
      let changed = false
      for (const item of order) {
        if (diff === 0) break
        if (diff > 0 && widths[item.idx]! < maxColWidth + 400) {
          widths[item.idx] = widths[item.idx]! + 1
          diff -= 1
          changed = true
        } else if (diff < 0 && widths[item.idx]! > minColWidth) {
          widths[item.idx] = widths[item.idx]! - 1
          diff += 1
          changed = true
        }
      }
      if (!changed) {
        widths[order[0]!.idx] = widths[order[0]!.idx]! + diff
        diff = 0
      }
      guard += 1
    }
  }

  return widths
}

export function buildDocxTable(
  headerCells: string[],
  bodyRows: string[][],
  alignments: Array<(typeof AlignmentType)[keyof typeof AlignmentType]>,
): Table {
  const colCount = Math.max(headerCells.length, ...bodyRows.map((r) => r.length), 1)
  const colWidths = computeProportionalColumnWidths(headerCells, bodyRows, colCount, CONTENT_WIDTH_TWIPS)

  const cellBorders = {
    top: { style: BorderStyle.SINGLE, size: 6, color: COLORS.border },
    bottom: { style: BorderStyle.SINGLE, size: 6, color: COLORS.border },
    left: { style: BorderStyle.SINGLE, size: 4, color: COLORS.borderSoft },
    right: { style: BorderStyle.SINGLE, size: 4, color: COLORS.borderSoft },
  }

  const makeRow = (cells: string[], isHeader: boolean, rowIdx: number): TableRow => {
    const padded: string[] = []
    for (let c = 0; c < colCount; c += 1) padded.push(cells[c] ?? '')

    return new TableRow({
      tableHeader: isHeader,
      cantSplit: true,
      children: padded.map((cellText, colIdx) => {
        const fill = isHeader
          ? COLORS.tableHeaderBg
          : rowIdx % 2 === 1
            ? COLORS.tableZebraBg
            : 'FFFFFF'
        const cellWidth = colWidths[colIdx]!
        return new TableCell({
          width: { size: cellWidth, type: WidthType.DXA },
          borders: cellBorders,
          shading: { type: ShadingType.CLEAR, fill },
          margins: { top: 95, bottom: 95, left: 120, right: 120 },
          children: [
            new Paragraph({
              alignment: alignments[colIdx] ?? AlignmentType.LEFT,
              spacing: { before: 0, after: 0, line: 290 },
              children: parseInlineRuns(cellText, {
                size: isHeader ? 19 : 18,
                bold: isHeader ? true : undefined,
                color: isHeader ? COLORS.ink : COLORS.plum,
              }),
            }),
          ],
        })
      }),
    })
  }

  const rows: TableRow[] = [makeRow(headerCells, true, 0)]
  bodyRows.forEach((row, idx) => rows.push(makeRow(row, false, idx)))

  return new Table({
    width: { size: CONTENT_WIDTH_TWIPS, type: WidthType.DXA },
    columnWidths: colWidths,
    layout: TableLayoutType.FIXED,
    borders: {
      top: { style: BorderStyle.SINGLE, size: 6, color: COLORS.border },
      bottom: { style: BorderStyle.SINGLE, size: 6, color: COLORS.border },
      left: { style: BorderStyle.SINGLE, size: 4, color: COLORS.borderSoft },
      right: { style: BorderStyle.SINGLE, size: 4, color: COLORS.borderSoft },
      insideHorizontal: { style: BorderStyle.SINGLE, size: 4, color: COLORS.borderSoft },
      insideVertical: { style: BorderStyle.SINGLE, size: 4, color: COLORS.borderSoft },
    },
    rows,
  })
}
