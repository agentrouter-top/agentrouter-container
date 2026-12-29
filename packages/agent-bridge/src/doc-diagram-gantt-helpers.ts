// Multi-row Gantt phase legend layout & Mermaid companion emitter.
import {
  measureTextPx,
  sanitizeMermaidId,
  wrapText,
  type DiagramPalette,
  type DiagramTone,
  type GanttDiagramSpec,
  type GanttTask,
} from './doc-diagram-types.ts'
import {
  CANVAS_PAD_X,
  renderTextBlock,
  roundCoord,
} from './doc-diagram-svg-primitives.ts'

export interface NormalizedGanttTask {
  task: GanttTask
  phase: string
  tone: DiagramTone
  startVal: number
  endVal: number
  labelLines: string[]
  rowHeight: number
}

const MS_PER_DAY = 86_400_000
const LEGEND_SWATCH_W = 12
const LEGEND_TEXT_OFFSET = 17
const LEGEND_ITEM_GAP = 18
const LEGEND_ROW_H = 24
const LEGEND_PAD_BOTTOM = 10

export function parseIsoDateDays(raw: string): number {
  const [y, m, d] = raw.split('-').map(Number)
  return Math.floor(Date.UTC(y!, m! - 1, d!) / MS_PER_DAY)
}

export function formatIsoDaysShort(days: number): string {
  const dt = new Date(days * MS_PER_DAY)
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(dt.getUTCDate()).padStart(2, '0')
  return `${mm}-${dd}`
}

export function formatIsoDaysFull(days: number): string {
  const dt = new Date(days * MS_PER_DAY)
  const yyyy = dt.getUTCFullYear()
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(dt.getUTCDate()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd}`
}

export interface GanttLegendLayout {
  height: number
  rowCount: number
  svgParts: string[]
}

export function buildGanttLegendLayout(
  phaseEntries: ReadonlyArray<readonly [string, DiagramTone]>,
  canvasWidth: number,
  contentTopY: number,
  palette: DiagramPalette,
): GanttLegendLayout {
  if (phaseEntries.length <= 1) {
    return { height: 0, rowCount: 0, svgParts: [] }
  }

  const maxRightX = canvasWidth - CANVAS_PAD_X
  const maxItemTextW = Math.max(80, maxRightX - CANVAS_PAD_X - LEGEND_TEXT_OFFSET)
  const svgParts: string[] = []
  let lx = CANVAS_PAD_X
  let rowIdx = 0

  for (const [phaseName, tone] of phaseEntries) {
    const st = palette.tones[tone]
    const rawW = measureTextPx(phaseName, 11.5, true)
    const displayLabel =
      rawW > maxItemTextW
        ? (wrapText(phaseName, maxItemTextW, 11.5, true, 1).lines[0] ?? phaseName)
        : phaseName
    const textW = Math.min(maxItemTextW, measureTextPx(displayLabel, 11.5, true))
    const pillW = LEGEND_TEXT_OFFSET + textW

    if (lx > CANVAS_PAD_X && lx + pillW > maxRightX) {
      rowIdx += 1
      lx = CANVAS_PAD_X
    }

    const ly = contentTopY + 4 + rowIdx * LEGEND_ROW_H
    svgParts.push(
      `<rect x="${roundCoord(lx)}" y="${roundCoord(ly + 3)}" width="${LEGEND_SWATCH_W}" height="${LEGEND_SWATCH_W}" rx="3" fill="${st.bar}"/>`,
      renderTextBlock({
        lines: [displayLabel],
        x: lx + LEGEND_TEXT_OFFSET,
        y: ly + 1,
        fontSize: 11.5,
        lineHeight: 16,
        fill: palette.bodyText,
        fontWeight: 600,
        anchor: 'start',
      }),
    )
    lx += pillW + LEGEND_ITEM_GAP
  }

  const rowCount = rowIdx + 1
  return {
    height: rowCount * LEGEND_ROW_H + LEGEND_PAD_BOTTOM,
    rowCount,
    svgParts,
  }
}

export function buildGanttMermaid(
  spec: GanttDiagramSpec,
  normalized: readonly NormalizedGanttTask[],
  isDateMode: boolean,
  minVal: number,
): string {
  const mermaidLines: string[] = [
    'gantt',
    `  title ${spec.title.replace(/\r?\n/g, ' ')}`,
    '  dateFormat YYYY-MM-DD',
    '  axisFormat %m-%d',
  ]
  const baseEpochDays = parseIsoDateDays('2026-01-01')
  const unitDays = spec.unit === 'month' ? 30 : spec.unit === 'week' ? 7 : 1
  const grouped = new Map<string, NormalizedGanttTask[]>()
  for (const r of normalized) {
    const arr = grouped.get(r.phase) ?? []
    arr.push(r)
    grouped.set(r.phase, arr)
  }
  let taskSeq = 0
  for (const [phase, tasks] of grouped.entries()) {
    mermaidLines.push(`  section ${phase.replace(/[:\r\n]/g, ' ')}`)
    for (const r of tasks) {
      taskSeq += 1
      const tid = sanitizeMermaidId(r.task.id ?? `t${taskSeq}`, `t${taskSeq}`)
      const safeLbl = r.task.label.replace(/[:\r\n]/g, ' ')
      const startDate = isDateMode
        ? formatIsoDaysFull(r.startVal)
        : formatIsoDaysFull(baseEpochDays + Math.round((r.startVal - minVal) * unitDays))
      if (r.task.milestone) {
        mermaidLines.push(`    ${safeLbl} :milestone, ${tid}, ${startDate}, 0d`)
      } else {
        const durDays = isDateMode
          ? Math.max(1, Math.round(r.endVal - r.startVal))
          : Math.max(1, Math.round((r.endVal - r.startVal) * unitDays))
        mermaidLines.push(`    ${safeLbl} :${tid}, ${startDate}, ${durDays}d`)
      }
    }
  }
  return `${mermaidLines.join('\n')}\n`
}
