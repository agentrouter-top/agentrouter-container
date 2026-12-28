// Deterministic SVG + Mermaid Renderer for `gantt` (project schedule, phase colors, duration bars & milestones).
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
  CANVAS_PAD_Y,
  measureFooterLayout,
  measureHeaderLayout,
  renderFooterSvg,
  renderHeaderSvg,
  renderTextBlock,
  roundCoord,
  wrapSvgDocument,
  type InternalRenderResult,
} from './doc-diagram-svg-primitives.ts'

// =========================================================================================================
// 3. GANTT RENDERER
// =========================================================================================================

const MS_PER_DAY = 86_400_000

function parseIsoDateDays(raw: string): number {
  const [y, m, d] = raw.split('-').map(Number)
  return Math.floor(Date.UTC(y!, m! - 1, d!) / MS_PER_DAY)
}

function formatIsoDaysShort(days: number): string {
  const dt = new Date(days * MS_PER_DAY)
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(dt.getUTCDate()).padStart(2, '0')
  return `${mm}-${dd}`
}

function formatIsoDaysFull(days: number): string {
  const dt = new Date(days * MS_PER_DAY)
  const yyyy = dt.getUTCFullYear()
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(dt.getUTCDate()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd}`
}

interface NormalizedGanttTask {
  task: GanttTask
  phase: string
  tone: DiagramTone
  startVal: number
  endVal: number
  labelLines: string[]
  rowHeight: number
}

function unitTickLabel(unit: GanttDiagramSpec['unit'], idx: number): string {
  if (unit === 'day') return `D${idx}`
  if (unit === 'week') return `W${idx}`
  if (unit === 'month') return `M${idx}`
  return `P${idx}`
}

export function renderGanttDiagram(
  spec: GanttDiagramSpec,
  palette: DiagramPalette,
  specSha256: string,
): InternalRenderResult {
  const warnings: string[] = []
  const isDateMode = typeof spec.tasks[0]!.start === 'string'

  // Assign consistent tones per phase
  const phaseToneMap = new Map<string, DiagramTone>()
  for (const t of spec.tasks) {
    const pName = t.phase ?? '主线计划'
    if (!phaseToneMap.has(pName)) {
      const tone = t.tone ?? palette.phaseCycle[phaseToneMap.size % palette.phaseCycle.length]!
      phaseToneMap.set(pName, tone)
    }
  }

  // Determine optimal left label column width from longest Chinese/ASCII task label (clamped to 220..320)
  const maxRawLabelW = Math.max(
    ...spec.tasks.map((t) => measureTextPx(t.label, 12.5, true)),
    120,
  )
  const labelColW = Math.max(220, Math.min(320, Math.ceil(maxRawLabelW + 40)))

  const normalized: NormalizedGanttTask[] = spec.tasks.map((task) => {
    const phase = task.phase ?? '主线计划'
    const tone = task.tone ?? phaseToneMap.get(phase)!
    const startVal = isDateMode
      ? parseIsoDateDays(task.start as string)
      : (task.start as number)
    let endVal: number
    if (task.milestone) {
      endVal = startVal
    } else if (task.end !== undefined) {
      endVal = isDateMode ? parseIsoDateDays(task.end as string) : (task.end as number)
    } else {
      endVal = startVal + (task.duration ?? 1)
    }
    if (!task.milestone && endVal <= startVal) {
      warnings.push(`Gantt task "${task.label}" end <= start; clamped to duration=1`)
      endVal = startVal + 1
    }
    const labelWrap = wrapText(task.label, labelColW - 28, 12.5, true, 2)
    if (labelWrap.truncated) {
      warnings.push(`Gantt task "${task.label}" label truncated at 2 lines`)
    }
    const ownerH = task.owner ? 15 : 0
    const rowHeight = Math.max(44, 18 + labelWrap.lines.length * 17 + ownerH)
    return {
      task,
      phase,
      tone,
      startVal,
      endVal,
      labelLines: labelWrap.lines,
      rowHeight,
    }
  })

  const minVal = Math.min(...normalized.map((n) => n.startVal))
  const rawMaxVal = Math.max(...normalized.map((n) => Math.max(n.startVal, n.endVal)))
  const span = Math.max(1, rawMaxVal - minVal)
  const maxVal = rawMaxVal === minVal ? minVal + 1 : rawMaxVal

  // Build clean axis ticks
  let tickCount: number
  let tickLabels: string[]
  if (spec.axisLabels && spec.axisLabels.length > 0) {
    tickCount = spec.axisLabels.length
    tickLabels = spec.axisLabels
  } else if (isDateMode) {
    tickCount = Math.min(10, Math.max(4, Math.ceil(span / Math.max(1, Math.ceil(span / 8)))))
    tickLabels = Array.from({ length: tickCount + 1 }, (_, i) =>
      formatIsoDaysShort(Math.round(minVal + (span * i) / tickCount)),
    )
  } else {
    const intSpan = Math.ceil(maxVal - minVal)
    if (intSpan <= 16) {
      tickCount = intSpan
      tickLabels = Array.from({ length: tickCount }, (_, i) =>
        unitTickLabel(spec.unit, Math.round(minVal + i)),
      )
    } else {
      tickCount = 10
      tickLabels = Array.from({ length: tickCount + 1 }, (_, i) =>
        unitTickLabel(spec.unit, Math.round(minVal + (span * i) / tickCount)),
      )
    }
  }

  const canvasWidth = Math.max(spec.width ?? 1040, labelColW + 640 + CANVAS_PAD_X * 2)
  const chartW = canvasWidth - CANVAS_PAD_X * 2 - labelColW - 24
  const header = measureHeaderLayout(spec.title, spec.subtitle, canvasWidth)
  const footer = measureFooterLayout(spec.footer, canvasWidth)

  // Phase legend height
  const phaseEntries = [...phaseToneMap.entries()]
  const legendH = phaseEntries.length > 1 ? 34 : 0
  const axisHeaderH = 34
  const rowsTotalH = normalized.reduce((acc, r) => acc + r.rowHeight, 0)
  const contentTopY = CANVAS_PAD_Y + header.height + 10
  const gridTopY = contentTopY + legendH + axisHeaderH
  const totalHeight = gridTopY + rowsTotalH + 22 + footer.height + CANVAS_PAD_Y

  const mapX = (val: number): number => {
    const ratio = (val - minVal) / Math.max(1, maxVal - minVal)
    return CANVAS_PAD_X + labelColW + ratio * chartW
  }

  const svgParts: string[] = []

  // Phase legend pills
  if (phaseEntries.length > 1) {
    let lx = CANVAS_PAD_X
    const ly = contentTopY + 4
    for (const [phaseName, tone] of phaseEntries) {
      const st = palette.tones[tone]
      const textW = measureTextPx(phaseName, 11.5, true)
      svgParts.push(
        `<rect x="${roundCoord(lx)}" y="${roundCoord(ly + 3)}" width="12" height="12" rx="3" fill="${st.bar}"/>`,
        renderTextBlock({
          lines: [phaseName],
          x: lx + 17,
          y: ly + 1,
          fontSize: 11.5,
          lineHeight: 16,
          fill: palette.bodyText,
          fontWeight: 600,
          anchor: 'start',
        }),
      )
      lx += 17 + textW + 18
    }
  }

  // Table outer container + header bar
  const tableX = CANVAS_PAD_X
  const tableW = canvasWidth - CANVAS_PAD_X * 2
  const headerBarY = contentTopY + legendH
  svgParts.push(
    `<rect x="${tableX}" y="${headerBarY}" width="${tableW}" height="${axisHeaderH + rowsTotalH}" rx="8" fill="${palette.canvasBg}" stroke="${palette.border}" stroke-width="1.2"/>`,
    `<rect x="${tableX}" y="${headerBarY}" width="${tableW}" height="${axisHeaderH}" rx="8" fill="${palette.surfaceAltBg}"/>`,
    `<rect x="${tableX}" y="${headerBarY + axisHeaderH - 8}" width="${tableW}" height="8" fill="${palette.surfaceAltBg}"/>`,
    `<line x1="${tableX}" y1="${gridTopY}" x2="${tableX + tableW}" y2="${gridTopY}" stroke="${palette.border}" stroke-width="1"/>`,
    `<line x1="${tableX + labelColW}" y1="${headerBarY}" x2="${tableX + labelColW}" y2="${gridTopY + rowsTotalH}" stroke="${palette.border}" stroke-width="1"/>`,
    renderTextBlock({
      lines: ['任务 / 里程碑'],
      x: tableX + 14,
      y: headerBarY + 9,
      fontSize: 12.5,
      lineHeight: 16,
      fill: palette.titleText,
      fontWeight: 700,
      anchor: 'start',
    }),
  )

  // Vertical gridlines & axis tick labels
  const useIntervalCells = tickLabels.length === tickCount
  for (let i = 0; i < tickLabels.length; i += 1) {
    const frac = useIntervalCells ? i / tickCount : i / Math.max(1, tickLabels.length - 1)
    const gx = tableX + labelColW + frac * chartW
    const lblX = useIntervalCells ? gx + chartW / tickCount / 2 : gx
    if (i > 0) {
      svgParts.push(
        `<line x1="${roundCoord(gx)}" y1="${headerBarY}" x2="${roundCoord(gx)}" y2="${gridTopY + rowsTotalH}" stroke="${palette.gridLine}" stroke-width="1"/>`,
      )
    }
    svgParts.push(
      renderTextBlock({
        lines: [tickLabels[i]!],
        x: lblX,
        y: headerBarY + 10,
        fontSize: 11,
        lineHeight: 14,
        fill: palette.mutedText,
        fontWeight: 600,
        anchor: 'middle',
      }),
    )
  }

  // Render rows
  let curY = gridTopY
  normalized.forEach((row, idx) => {
    const st = palette.tones[row.tone]
    if (idx % 2 === 1) {
      svgParts.push(
        `<rect x="${tableX + 1}" y="${roundCoord(curY)}" width="${tableW - 2}" height="${row.rowHeight}" fill="${palette.surfaceBg}"/>`,
      )
    }
    if (idx > 0) {
      svgParts.push(
        `<line x1="${tableX}" y1="${roundCoord(curY)}" x2="${tableX + tableW}" y2="${roundCoord(curY)}" stroke="${palette.gridLine}" stroke-width="1"/>`,
      )
    }
    // Left color indicator strip
    svgParts.push(
      `<rect x="${tableX + 4}" y="${roundCoord(curY + 6)}" width="3.5" height="${row.rowHeight - 12}" rx="1.75" fill="${st.bar}"/>`,
    )

    // Task label + optional owner subtitle
    const lblH = row.labelLines.length * 17 + (row.task.owner ? 15 : 0)
    const lblY = curY + (row.rowHeight - lblH) / 2
    svgParts.push(
      renderTextBlock({
        lines: row.labelLines,
        x: tableX + 14,
        y: lblY,
        fontSize: 12.5,
        lineHeight: 17,
        fill: palette.titleText,
        fontWeight: 600,
        anchor: 'start',
      }),
    )
    if (row.task.owner) {
      svgParts.push(
        renderTextBlock({
          lines: [row.task.owner],
          x: tableX + 14,
          y: lblY + row.labelLines.length * 17 + 1,
          fontSize: 10.5,
          lineHeight: 14,
          fill: palette.mutedText,
          fontWeight: 400,
          anchor: 'start',
        }),
      )
    }

    // Bar or Milestone diamond
    const cy = curY + row.rowHeight / 2
    if (row.task.milestone) {
      const mx = mapX(row.startVal)
      const r = 9
      svgParts.push(
        `<polygon points="${roundCoord(mx)},${roundCoord(cy - r)} ${roundCoord(mx + r)},${roundCoord(cy)} ${roundCoord(mx)},${roundCoord(cy + r)} ${roundCoord(mx - r)},${roundCoord(cy)}" fill="${st.bar}" stroke="${palette.canvasBg}" stroke-width="2"/>`,
      )
      const noteText = row.task.note ?? (isDateMode ? String(row.task.start) : unitTickLabel(spec.unit, row.startVal))
      const noteW = measureTextPx(noteText, 11, true)
      const placeLeft = mx + r + 8 + noteW > tableX + tableW - 8
      svgParts.push(
        renderTextBlock({
          lines: [noteText],
          x: placeLeft ? mx - r - 8 : mx + r + 8,
          y: cy - 7,
          fontSize: 11,
          lineHeight: 14,
          fill: st.text,
          fontWeight: 600,
          anchor: placeLeft ? 'end' : 'start',
        }),
      )
    } else {
      const bx1 = mapX(row.startVal)
      const bx2 = mapX(row.endVal)
      const barW = Math.max(12, bx2 - bx1)
      const barH = 22
      const barY = cy - barH / 2
      svgParts.push(
        `<rect x="${roundCoord(bx1)}" y="${roundCoord(barY)}" width="${roundCoord(barW)}" height="${barH}" rx="6" fill="${st.bar}" opacity="0.9"/>`,
      )
      if (row.task.progress !== undefined && row.task.progress > 0) {
        const pw = Math.max(4, (barW * Math.min(100, row.task.progress)) / 100)
        svgParts.push(
          `<rect x="${roundCoord(bx1)}" y="${roundCoord(barY)}" width="${roundCoord(pw)}" height="${barH}" rx="6" fill="${st.barProgress}"/>`,
        )
      }
      const annotation =
        row.task.note ??
        (row.task.progress !== undefined ? `${Math.round(row.task.progress)}%` : undefined)
      if (annotation) {
        const annW = measureTextPx(annotation, 10.5, true)
        if (barW >= annW + 16) {
          svgParts.push(
            renderTextBlock({
              lines: [annotation],
              x: bx1 + barW / 2,
              y: cy - 6.5,
              fontSize: 10.5,
              lineHeight: 14,
              fill: '#FFFFFF',
              fontWeight: 600,
              anchor: 'middle',
            }),
          )
        } else {
          const placeLeft = bx1 + barW + 8 + annW > tableX + tableW - 8
          svgParts.push(
            renderTextBlock({
              lines: [annotation],
              x: placeLeft ? bx1 - 8 : bx1 + barW + 8,
              y: cy - 6.5,
              fontSize: 10.5,
              lineHeight: 14,
              fill: palette.bodyText,
              fontWeight: 600,
              anchor: placeLeft ? 'end' : 'start',
            }),
          )
        }
      }
    }

    curY += row.rowHeight
  })

  // Optional vertical today marker
  if (spec.showTodayMarker !== undefined) {
    const markerVal =
      typeof spec.showTodayMarker === 'string'
        ? parseIsoDateDays(spec.showTodayMarker)
        : spec.showTodayMarker
    if (markerVal >= minVal && markerVal <= maxVal) {
      const tx = mapX(markerVal)
      svgParts.push(
        `<line x1="${roundCoord(tx)}" y1="${headerBarY}" x2="${roundCoord(tx)}" y2="${gridTopY + rowsTotalH}" stroke="${palette.tones.warning.bar}" stroke-width="2" stroke-dasharray="5,3"/>`,
      )
    }
  }

  // Mermaid gantt companion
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

  const body = [
    renderHeaderSvg(header, canvasWidth, palette),
    ...svgParts,
    renderFooterSvg(footer, totalHeight - CANVAS_PAD_Y - footer.height, canvasWidth, palette),
  ]
    .filter(Boolean)
    .join('\n')

  return {
    svg: wrapSvgDocument({
      width: canvasWidth,
      height: totalHeight,
      title: spec.title,
      specSha256,
      palette,
      body,
    }),
    mermaid: `${mermaidLines.join('\n')}\n`,
    width: Math.ceil(canvasWidth),
    height: Math.ceil(totalHeight),
    nodeCount: spec.tasks.length,
    edgeCount: 0,
    warnings,
  }
}

