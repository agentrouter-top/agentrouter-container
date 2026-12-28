// Deterministic SVG + Mermaid Renderer for `matrix` (2x2 quadrant matrix, KPI comparison cards & architecture layers).
import {
  CJK_FONT_STACK,
  escapeMermaidLabel,
  escapeXml,
  measureTextPx,
  sanitizeMermaidId,
  wrapText,
  type DiagramPalette,
  type DiagramTone,
  type MatrixCell,
  type MatrixDiagramSpec,
} from './doc-diagram-types.ts'
import {
  CANVAS_PAD_X,
  CANVAS_PAD_Y,
  measureFooterLayout,
  measureHeaderLayout,
  renderBadgePill,
  renderFooterSvg,
  renderHeaderSvg,
  renderTextBlock,
  resolveTone,
  roundCoord,
  wrapSvgDocument,
  type InternalRenderResult,
} from './doc-diagram-svg-primitives.ts'

// =========================================================================================================
// 4. MATRIX / KPI GRID / ARCHITECTURE LAYERS RENDERER
// =========================================================================================================

interface MeasuredMatrixCell {
  cell: MatrixCell
  tone: DiagramTone
  titleLines: string[]
  subtitleLines: string[]
  itemLines: string[][]
  cardHeight: number
}

export function renderMatrixDiagram(
  spec: MatrixDiagramSpec,
  palette: DiagramPalette,
  specSha256: string,
): InternalRenderResult {
  const warnings: string[] = []
  const layout = spec.layout ?? (spec.xAxis || spec.yAxis ? 'quadrant' : 'grid')

  if (layout === 'layers') {
    return renderLayersMatrix(spec, palette, specSha256, warnings)
  }

  const isQuadrant = layout === 'quadrant'
  const cols = isQuadrant ? 2 : spec.columns ?? Math.min(3, Math.max(1, spec.cells.length))
  const axisLeftPad = isQuadrant && spec.yAxis ? 56 : 0
  const axisBottomPad = isQuadrant && spec.xAxis ? 44 : 0
  const cardGap = 18
  const canvasWidth = Math.max(spec.width ?? (cols >= 4 ? 1160 : 980), 760)
  const gridAvailW = canvasWidth - CANVAS_PAD_X * 2 - axisLeftPad
  const cardW = (gridAvailW - (cols - 1) * cardGap) / cols

  const measured: MeasuredMatrixCell[] = spec.cells.map((cell, idx) => {
    const tone = cell.tone ?? palette.phaseCycle[idx % palette.phaseCycle.length]!
    const badgeReserve = cell.badge ? Math.ceil(measureTextPx(cell.badge, 10.5, true) + 24) : 0
    const titleUsableW = Math.max(100, cardW - 32 - badgeReserve)
    const titleWrap = wrapText(cell.title, titleUsableW, 15, true, 3)
    if (titleWrap.truncated) warnings.push(`Matrix cell "${cell.title}" title truncated at 3 lines`)
    const subWrap = cell.subtitle
      ? wrapText(cell.subtitle, cardW - 32, 12, false, 2)
      : { lines: [] as string[], maxLineWidth: 0, truncated: false }
    const itemLines = cell.items.map((item) => wrapText(item, cardW - 44, 12.5, false, 4).lines)

    const titleH = titleWrap.lines.length * 21
    const subH = subWrap.lines.length > 0 ? 4 + subWrap.lines.length * 17 : 0
    const metricH = cell.metric ? 34 : 0
    const itemsH =
      itemLines.length > 0
        ? 10 + itemLines.reduce((acc, lines) => acc + lines.length * 18 + 6, 0)
        : 0
    const cardHeight = Math.max(112, 34 + titleH + subH + metricH + itemsH)

    return {
      cell,
      tone,
      titleLines: titleWrap.lines,
      subtitleLines: subWrap.lines,
      itemLines,
      cardHeight,
    }
  })

  // Group into grid rows
  const rows: MeasuredMatrixCell[][] = []
  for (let i = 0; i < measured.length; i += cols) {
    rows.push(measured.slice(i, i + cols))
  }
  const rowHeights = rows.map((r) => Math.max(...r.map((c) => c.cardHeight)))
  const gridTotalH =
    rowHeights.reduce((a, b) => a + b, 0) + Math.max(0, rows.length - 1) * cardGap

  const header = measureHeaderLayout(spec.title, spec.subtitle, canvasWidth)
  const footer = measureFooterLayout(spec.footer, canvasWidth)
  const contentTopY = CANVAS_PAD_Y + header.height + 12
  const totalHeight = contentTopY + gridTotalH + axisBottomPad + 22 + footer.height + CANVAS_PAD_Y

  const svgParts: string[] = []
  const gridX0 = CANVAS_PAD_X + axisLeftPad

  // Optional Quadrant Y/X Axis framing
  if (isQuadrant && spec.yAxis) {
    const axX = CANVAS_PAD_X + 26
    const midY = roundCoord(contentTopY + gridTotalH / 2)
    svgParts.push(
      `<line x1="${axX}" y1="${roundCoord(contentTopY + gridTotalH)}" x2="${axX}" y2="${roundCoord(contentTopY + 4)}" stroke="${palette.arrowStroke}" stroke-width="2" marker-end="url(#ar-arrow)"/>`,
      `<text x="${axX - 10}" y="${midY}" transform="rotate(-90 ${axX - 10} ${midY})" font-family="${escapeXml(CJK_FONT_STACK)}" fill="${palette.titleText}" font-size="12.5" font-weight="700" text-anchor="middle">${escapeXml(spec.yAxis.label)}</text>`,
    )
    if (spec.yAxis.highLabel) {
      svgParts.push(
        renderTextBlock({
          lines: [spec.yAxis.highLabel],
          x: axX + 6,
          y: contentTopY,
          fontSize: 10.5,
          lineHeight: 14,
          fill: palette.mutedText,
          fontWeight: 600,
          anchor: 'start',
        }),
      )
    }
    if (spec.yAxis.lowLabel) {
      svgParts.push(
        renderTextBlock({
          lines: [spec.yAxis.lowLabel],
          x: axX + 6,
          y: contentTopY + gridTotalH - 14,
          fontSize: 10.5,
          lineHeight: 14,
          fill: palette.mutedText,
          fontWeight: 600,
          anchor: 'start',
        }),
      )
    }
  }

  let curY = contentTopY
  rows.forEach((row, rIdx) => {
    const rh = rowHeights[rIdx]!
    row.forEach((item, cIdx) => {
      const x = gridX0 + cIdx * (cardW + cardGap)
      const st = palette.tones[item.tone]
      svgParts.push(
        `<rect x="${roundCoord(x)}" y="${roundCoord(curY)}" width="${roundCoord(cardW)}" height="${rh}" rx="10" fill="${st.fill}" stroke="${st.stroke}" stroke-width="1.4" filter="url(#ar-card-shadow)"/>`,
        `<rect x="${roundCoord(x)}" y="${roundCoord(curY)}" width="${roundCoord(cardW)}" height="5" rx="2.5" fill="${st.headerBg}"/>`,
      )
      if (item.cell.badge) {
        const pill = renderBadgePill({
          text: item.cell.badge,
          x: x + cardW - 14,
          y: curY + 14,
          bg: st.badgeBg,
          fg: st.badgeText,
          fontSize: 10.5,
          align: 'right',
        })
        svgParts.push(pill.svg)
      }

      let innerY = curY + 16
      svgParts.push(
        renderTextBlock({
          lines: item.titleLines,
          x: x + 16,
          y: innerY,
          fontSize: 15,
          lineHeight: 21,
          fill: st.text,
          fontWeight: 700,
          anchor: 'start',
        }),
      )
      innerY += item.titleLines.length * 21

      if (item.subtitleLines.length > 0) {
        innerY += 4
        svgParts.push(
          renderTextBlock({
            lines: item.subtitleLines,
            x: x + 16,
            y: innerY,
            fontSize: 12,
            lineHeight: 17,
            fill: st.subtext,
            fontWeight: 400,
            anchor: 'start',
          }),
        )
        innerY += item.subtitleLines.length * 17
      }

      if (item.cell.metric) {
        innerY += 6
        svgParts.push(
          renderTextBlock({
            lines: [item.cell.metric],
            x: x + 16,
            y: innerY,
            fontSize: 22,
            lineHeight: 28,
            fill: st.headerBg,
            fontWeight: 800,
            anchor: 'start',
          }),
        )
        innerY += 28
      }

      if (item.itemLines.length > 0) {
        innerY += 10
        svgParts.push(
          `<line x1="${roundCoord(x + 16)}" y1="${roundCoord(innerY - 5)}" x2="${roundCoord(x + cardW - 16)}" y2="${roundCoord(innerY - 5)}" stroke="${palette.border}" stroke-width="1"/>`,
        )
        for (const bulletLines of item.itemLines) {
          svgParts.push(
            `<circle cx="${roundCoord(x + 21)}" cy="${roundCoord(innerY + 8)}" r="2.8" fill="${st.bar}"/>`,
            renderTextBlock({
              lines: bulletLines,
              x: x + 30,
              y: innerY,
              fontSize: 12.5,
              lineHeight: 18,
              fill: palette.bodyText,
              fontWeight: 400,
              anchor: 'start',
            }),
          )
          innerY += bulletLines.length * 18 + 6
        }
      }
    })
    curY += rh + cardGap
  })

  if (isQuadrant && spec.xAxis) {
    const axY = contentTopY + gridTotalH + 22
    svgParts.push(
      `<line x1="${roundCoord(gridX0)}" y1="${roundCoord(axY)}" x2="${roundCoord(gridX0 + gridAvailW - 4)}" y2="${roundCoord(axY)}" stroke="${palette.arrowStroke}" stroke-width="2" marker-end="url(#ar-arrow)"/>`,
      renderTextBlock({
        lines: [spec.xAxis.label],
        x: gridX0 + gridAvailW / 2,
        y: axY + 8,
        fontSize: 12.5,
        lineHeight: 16,
        fill: palette.titleText,
        fontWeight: 700,
        anchor: 'middle',
      }),
    )
    if (spec.xAxis.lowLabel) {
      svgParts.push(
        renderTextBlock({
          lines: [spec.xAxis.lowLabel],
          x: gridX0,
          y: axY + 8,
          fontSize: 10.5,
          lineHeight: 14,
          fill: palette.mutedText,
          fontWeight: 600,
          anchor: 'start',
        }),
      )
    }
    if (spec.xAxis.highLabel) {
      svgParts.push(
        renderTextBlock({
          lines: [spec.xAxis.highLabel],
          x: gridX0 + gridAvailW - 8,
          y: axY + 8,
          fontSize: 10.5,
          lineHeight: 14,
          fill: palette.mutedText,
          fontWeight: 600,
          anchor: 'end',
        }),
      )
    }
  }

  // Mermaid companion (structured flowchart subgraphs preserve all KPI metrics & bullet items cleanly)
  const mermaidLines: string[] = ['flowchart TB']
  spec.cells.forEach((cell, idx) => {
    const cid = sanitizeMermaidId(cell.id ?? `cell_${idx + 1}`, `cell_${idx + 1}`)
    const headerTxt = cell.metric ? `${cell.title} (${cell.metric})` : cell.title
    mermaidLines.push(`  subgraph ${cid}["${escapeMermaidLabel(headerTxt)}"]`)
    if (cell.items.length === 0) {
      mermaidLines.push(`    ${cid}_0["${escapeMermaidLabel(cell.subtitle ?? cell.title)}"]`)
    } else {
      cell.items.forEach((it, j) => {
        mermaidLines.push(`    ${cid}_${j + 1}["${escapeMermaidLabel(it)}"]`)
      })
    }
    mermaidLines.push('  end')
  })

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
    nodeCount: spec.cells.length,
    edgeCount: 0,
    warnings,
  }
}

function renderLayersMatrix(
  spec: MatrixDiagramSpec,
  palette: DiagramPalette,
  specSha256: string,
  warnings: string[],
): InternalRenderResult {
  const canvasWidth = Math.max(spec.width ?? 1020, 820)
  const bandW = canvasWidth - CANVAS_PAD_X * 2
  const leftHdrW = 210
  const rightAreaW = bandW - leftHdrW - 28
  const layerGap = 16

  const measuredLayers = spec.cells.map((cell, idx) => {
    const st = resolveTone(palette, cell.tone, idx)
    const titleWrap = wrapText(cell.title, leftHdrW - 24, 14.5, true, 2)
    if (titleWrap.truncated) warnings.push(`Layer "${cell.title}" title truncated at 2 lines`)
    const subWrap = cell.subtitle
      ? wrapText(cell.subtitle, leftHdrW - 24, 11.5, false, 2)
      : { lines: [] as string[], maxLineWidth: 0, truncated: false }
    const chipsPerRow = Math.min(4, Math.max(1, cell.items.length))
    const chipGap = 10
    const chipW = (rightAreaW - (chipsPerRow - 1) * chipGap) / chipsPerRow
    const chipWraps = cell.items.map((it) => wrapText(it, chipW - 18, 12, false, 3).lines)
    const chipRows: string[][][] = []
    for (let i = 0; i < chipWraps.length; i += chipsPerRow) {
      chipRows.push(chipWraps.slice(i, i + chipsPerRow))
    }
    const chipRowHeights = chipRows.map((row) =>
      Math.max(38, ...row.map((lines) => 16 + lines.length * 17)),
    )
    const rightH =
      chipRowHeights.length > 0
        ? 24 + chipRowHeights.reduce((a, b) => a + b, 0) + (chipRowHeights.length - 1) * 10
        : 64
    const leftH = 26 + titleWrap.lines.length * 20 + (subWrap.lines.length > 0 ? 4 + subWrap.lines.length * 16 : 0)
    const bandH = Math.max(72, rightH, leftH)
    return { cell, st, titleLines: titleWrap.lines, subLines: subWrap.lines, chipRows, chipRowHeights, chipW, chipGap, bandH }
  })

  const totalLayersH =
    measuredLayers.reduce((acc, l) => acc + l.bandH, 0) + Math.max(0, measuredLayers.length - 1) * layerGap
  const header = measureHeaderLayout(spec.title, spec.subtitle, canvasWidth)
  const footer = measureFooterLayout(spec.footer, canvasWidth)
  const contentTopY = CANVAS_PAD_Y + header.height + 12
  const totalHeight = contentTopY + totalLayersH + 22 + footer.height + CANVAS_PAD_Y

  const svgParts: string[] = []
  const mermaidLines: string[] = ['flowchart TB']
  let curY = contentTopY

  measuredLayers.forEach((layer, idx) => {
    const x = CANVAS_PAD_X
    const lid = sanitizeMermaidId(layer.cell.id ?? `layer_${idx + 1}`, `layer_${idx + 1}`)
    mermaidLines.push(`  subgraph ${lid}["${escapeMermaidLabel(layer.cell.title)}"]`)

    svgParts.push(
      `<rect x="${x}" y="${roundCoord(curY)}" width="${bandW}" height="${layer.bandH}" rx="10" fill="${layer.st.fill}" stroke="${layer.st.stroke}" stroke-width="1.4" filter="url(#ar-card-shadow)"/>`,
      `<rect x="${x}" y="${roundCoord(curY)}" width="${leftHdrW}" height="${layer.bandH}" rx="10" fill="${layer.st.headerBg}"/>`,
      `<rect x="${x + leftHdrW - 10}" y="${roundCoord(curY)}" width="10" height="${layer.bandH}" fill="${layer.st.headerBg}"/>`,
    )

    const leftTextH = layer.titleLines.length * 20 + (layer.subLines.length > 0 ? 4 + layer.subLines.length * 16 : 0)
    const leftY = curY + (layer.bandH - leftTextH) / 2
    svgParts.push(
      renderTextBlock({
        lines: layer.titleLines,
        x: x + 14,
        y: leftY,
        fontSize: 14.5,
        lineHeight: 20,
        fill: layer.st.headerText,
        fontWeight: 700,
        anchor: 'start',
      }),
    )
    if (layer.subLines.length > 0) {
      svgParts.push(
        renderTextBlock({
          lines: layer.subLines,
          x: x + 14,
          y: leftY + layer.titleLines.length * 20 + 4,
          fontSize: 11.5,
          lineHeight: 16,
          fill: layer.st.badgeBg,
          fontWeight: 400,
          anchor: 'start',
        }),
      )
    }

    let chipY = curY + 12
    let itemIdx = 0
    layer.chipRows.forEach((row, rIdx) => {
      const rh = layer.chipRowHeights[rIdx]!
      row.forEach((lines, cIdx) => {
        itemIdx += 1
        mermaidLines.push(`    ${lid}_${itemIdx}["${escapeMermaidLabel(lines.join(''))}"]`)
        const cx = x + leftHdrW + 14 + cIdx * (layer.chipW + layer.chipGap)
        svgParts.push(
          `<rect x="${roundCoord(cx)}" y="${roundCoord(chipY)}" width="${roundCoord(layer.chipW)}" height="${rh}" rx="7" fill="${palette.canvasBg}" stroke="${layer.st.stroke}" stroke-width="1"/>`,
          renderTextBlock({
            lines,
            x: cx + layer.chipW / 2,
            y: chipY + (rh - lines.length * 17) / 2,
            fontSize: 12,
            lineHeight: 17,
            fill: palette.bodyText,
            fontWeight: 500,
            anchor: 'middle',
          }),
        )
      })
      chipY += rh + 10
    })

    mermaidLines.push('  end')
    curY += layer.bandH + layerGap
  })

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
    nodeCount: spec.cells.length,
    edgeCount: 0,
    warnings,
  }
}

