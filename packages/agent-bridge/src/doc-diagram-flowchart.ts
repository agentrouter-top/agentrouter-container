// Deterministic SVG + Mermaid Renderer for `flowchart` (process / architecture / grouped swimlane phases).
import {
  escapeMermaidLabel,
  sanitizeMermaidId,
  wrapText,
  type DiagramPalette,
  type DiagramTone,
  type FlowchartDiagramSpec,
  type FlowchartNode,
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
  roundCoord,
  wrapSvgDocument,
  type InternalRenderResult,
} from './doc-diagram-svg-primitives.ts'

// =========================================================================================================
// 1. FLOWCHART RENDERER
// =========================================================================================================

interface MeasuredFlowNode {
  node: FlowchartNode
  tone: DiagramTone
  labelLines: string[]
  sublabelLines: string[]
  w: number
  h: number
  x: number
  y: number
  laneIdx: number
}

function measureFlowNode(
  node: FlowchartNode,
  tone: DiagramTone,
  boxWidth: number,
  warnings: string[],
): MeasuredFlowNode {
  const isDiamond = node.shape === 'diamond'
  const innerPadX = isDiamond ? 32 : 16
  const usableW = Math.max(88, boxWidth - innerPadX * 2)
  const labelWrap = wrapText(node.label, usableW, 14, true, 4)
  if (labelWrap.truncated) {
    warnings.push(`Flowchart node "${node.id}" label wrapped past 4 lines and was truncated`)
  }
  const subWrap = node.sublabel
    ? wrapText(node.sublabel, usableW, 11.5, false, 4)
    : { lines: [] as string[], maxLineWidth: 0, truncated: false }
  if (subWrap.truncated) {
    warnings.push(`Flowchart node "${node.id}" sublabel wrapped past 4 lines and was truncated`)
  }

  const badgeH = node.badge ? 24 : 0
  const labelH = labelWrap.lines.length * 20
  const subH = subWrap.lines.length > 0 ? 5 + subWrap.lines.length * 16 : 0
  const cylExtra = node.shape === 'cylinder' ? 14 : 0
  const padY = isDiamond ? 22 : 14
  const h = Math.max(isDiamond ? 76 : 56, padY * 2 + badgeH + labelH + subH + cylExtra)

  return {
    node,
    tone,
    labelLines: labelWrap.lines,
    sublabelLines: subWrap.lines,
    w: boxWidth,
    h,
    x: 0,
    y: 0,
    laneIdx: 0,
  }
}

function assignTopologicalLayers(spec: FlowchartDiagramSpec): number[] {
  const idxById = new Map<string, number>()
  spec.nodes.forEach((n, i) => idxById.set(n.id, i))
  const n = spec.nodes.length
  const adj: number[][] = Array.from({ length: n }, () => [])
  const indeg = new Array<number>(n).fill(0)
  for (const e of spec.edges) {
    const u = idxById.get(e.from)
    const v = idxById.get(e.to)
    if (u !== undefined && v !== undefined && u !== v) {
      adj[u]!.push(v)
      indeg[v] = indeg[v]! + 1
    }
  }
  const layer = new Array<number>(n).fill(0)
  const queue: number[] = []
  for (let i = 0; i < n; i += 1) {
    if (indeg[i] === 0) queue.push(i)
  }
  const visited = new Set<number>()
  let head = 0
  while (head < queue.length) {
    const u = queue[head++]!
    visited.add(u)
    for (const v of adj[u]!) {
      if (layer[u]! + 1 > layer[v]!) layer[v] = layer[u]! + 1
      indeg[v] = indeg[v]! - 1
      if (indeg[v] === 0) queue.push(v)
    }
  }
  // Cycle-safe fallback: place any cyclic nodes after predecessors
  for (let i = 0; i < n; i += 1) {
    if (!visited.has(i)) {
      layer[i] = Math.min(n - 1, Math.max(0, layer[i]!))
    }
  }
  if (spec.edges.length === 0) {
    // Wrap every 4 nodes into clean rows/columns when unlinked
    for (let i = 0; i < n; i += 1) layer[i] = i % Math.min(4, n)
  }
  return layer
}

function renderFlowNodeShape(m: MeasuredFlowNode, palette: DiagramPalette): string {
  const style = palette.tones[m.tone]
  const x = roundCoord(m.x)
  const y = roundCoord(m.y)
  const w = roundCoord(m.w)
  const h = roundCoord(m.h)
  const parts: string[] = []

  if (m.node.shape === 'diamond') {
    const cx = roundCoord(m.x + m.w / 2)
    const cy = roundCoord(m.y + m.h / 2)
    parts.push(
      `<polygon points="${cx},${y} ${roundCoord(m.x + m.w)},${cy} ${cx},${roundCoord(m.y + m.h)} ${x},${cy}" fill="${style.fill}" stroke="${style.stroke}" stroke-width="1.6" filter="url(#ar-card-shadow)"/>`,
    )
  } else if (m.node.shape === 'cylinder') {
    const ry = 8
    const cx = roundCoord(m.x + m.w / 2)
    const rx = roundCoord(m.w / 2)
    parts.push(
      `<path d="M ${x} ${roundCoord(m.y + ry)} L ${x} ${roundCoord(m.y + m.h - ry)} A ${rx} ${ry} 0 0 0 ${roundCoord(m.x + m.w)} ${roundCoord(m.y + m.h - ry)} L ${roundCoord(m.x + m.w)} ${roundCoord(m.y + ry)} Z" fill="${style.fill}" stroke="${style.stroke}" stroke-width="1.6" filter="url(#ar-card-shadow)"/>`,
      `<ellipse cx="${cx}" cy="${roundCoord(m.y + ry)}" rx="${rx}" ry="${ry}" fill="${style.badgeBg}" stroke="${style.stroke}" stroke-width="1.6"/>`,
    )
  } else {
    const rx = m.node.shape === 'box' ? 4 : m.node.shape === 'stadium' ? Math.min(28, h / 2) : 10
    parts.push(
      `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="${style.fill}" stroke="${style.stroke}" stroke-width="1.6" filter="url(#ar-card-shadow)"/>`,
    )
    if (m.node.shape === 'rounded' || m.node.shape === 'box') {
      parts.push(
        `<rect x="${x}" y="${y}" width="4" height="${h}" rx="2" fill="${style.stroke}"/>`,
      )
    }
  }

  const badgeH = m.node.badge ? 24 : 0
  const labelH = m.labelLines.length * 20
  const subH = m.sublabelLines.length > 0 ? 5 + m.sublabelLines.length * 16 : 0
  const cylOffset = m.node.shape === 'cylinder' ? 7 : 0
  const contentH = badgeH + labelH + subH
  let curY = m.y + cylOffset + (m.h - cylOffset - contentH) / 2
  const centerX = m.x + m.w / 2

  if (m.node.badge) {
    const pill = renderBadgePill({
      text: m.node.badge,
      x: centerX,
      y: curY,
      bg: style.badgeBg,
      fg: style.badgeText,
      fontSize: 10.5,
      align: 'center',
    })
    parts.push(pill.svg)
    curY += badgeH
  }

  parts.push(
    renderTextBlock({
      lines: m.labelLines,
      x: centerX,
      y: curY,
      fontSize: 14,
      lineHeight: 20,
      fill: style.text,
      fontWeight: 600,
      anchor: 'middle',
    }),
  )
  curY += labelH

  if (m.sublabelLines.length > 0) {
    curY += 5
    parts.push(
      renderTextBlock({
        lines: m.sublabelLines,
        x: centerX,
        y: curY,
        fontSize: 11.5,
        lineHeight: 16,
        fill: style.subtext,
        fontWeight: 400,
        anchor: 'middle',
      }),
    )
  }

  return parts.join('\n')
}

function renderFlowEdge(
  from: MeasuredFlowNode,
  to: MeasuredFlowNode,
  label: string | undefined,
  style: 'solid' | 'dashed',
  direction: 'LR' | 'TB',
  palette: DiagramPalette,
): string {
  const dashAttr = style === 'dashed' ? ' stroke-dasharray="6,4"' : ''
  const fCx = from.x + from.w / 2
  const fCy = from.y + from.h / 2
  const tCx = to.x + to.w / 2
  const tCy = to.y + to.h / 2

  let x1: number
  let y1: number
  let x2: number
  let y2: number
  let pathD: string
  let midX: number
  let midY: number

  const horizontalPrimary =
    direction === 'LR'
      ? Math.abs(tCx - fCx) >= Math.abs(tCy - fCy) * 0.45
      : Math.abs(tCx - fCx) > Math.abs(tCy - fCy) * 1.4

  if (horizontalPrimary) {
    if (tCx >= fCx) {
      x1 = from.x + from.w
      y1 = fCy
      x2 = to.x - 3
      y2 = tCy
      const dx = Math.max(24, Math.abs(x2 - x1) * 0.45)
      pathD = `M ${roundCoord(x1)} ${roundCoord(y1)} C ${roundCoord(x1 + dx)} ${roundCoord(y1)}, ${roundCoord(x2 - dx)} ${roundCoord(y2)}, ${roundCoord(x2)} ${roundCoord(y2)}`
      midX = (x1 + x2) / 2
      midY = (y1 + y2) / 2
    } else {
      // Feedback loop arching smoothly above both nodes
      x1 = fCx
      y1 = from.y
      x2 = tCx
      y2 = to.y - 3
      const arcY = Math.min(from.y, to.y) - 34
      pathD = `M ${roundCoord(x1)} ${roundCoord(y1)} C ${roundCoord(x1)} ${roundCoord(arcY)}, ${roundCoord(x2)} ${roundCoord(arcY)}, ${roundCoord(x2)} ${roundCoord(y2)}`
      midX = (x1 + x2) / 2
      midY = arcY + 10
    }
  } else if (tCy >= fCy) {
    x1 = fCx
    y1 = from.y + from.h
    x2 = tCx
    y2 = to.y - 3
    const dy = Math.max(20, Math.abs(y2 - y1) * 0.45)
    pathD = `M ${roundCoord(x1)} ${roundCoord(y1)} C ${roundCoord(x1)} ${roundCoord(y1 + dy)}, ${roundCoord(x2)} ${roundCoord(y2 - dy)}, ${roundCoord(x2)} ${roundCoord(y2)}`
    midX = (x1 + x2) / 2
    midY = (y1 + y2) / 2
  } else {
    // Upward return edge arching to the right
    x1 = from.x + from.w
    y1 = fCy
    x2 = to.x + to.w + 3
    y2 = tCy
    const arcX = Math.max(from.x + from.w, to.x + to.w) + 36
    pathD = `M ${roundCoord(x1)} ${roundCoord(y1)} C ${roundCoord(arcX)} ${roundCoord(y1)}, ${roundCoord(arcX)} ${roundCoord(y2)}, ${roundCoord(x2)} ${roundCoord(y2)}`
    midX = arcX - 8
    midY = (y1 + y2) / 2
  }

  const parts = [
    `<path d="${pathD}" fill="none" stroke="${palette.arrowStroke}" stroke-width="1.6"${dashAttr} marker-end="url(#ar-arrow)"/>`,
  ]
  if (label) {
    const wrapped = wrapText(label, 128, 11, false, 2)
    const boxW = Math.ceil(wrapped.maxLineWidth + 14)
    const boxH = wrapped.lines.length * 15 + 6
    parts.push(
      `<rect x="${roundCoord(midX - boxW / 2)}" y="${roundCoord(midY - boxH / 2)}" width="${boxW}" height="${boxH}" rx="6" fill="${palette.arrowLabelBg}" stroke="${palette.border}" stroke-width="1"/>`,
      renderTextBlock({
        lines: wrapped.lines,
        x: midX,
        y: midY - boxH / 2 + 3,
        fontSize: 11,
        lineHeight: 15,
        fill: palette.bodyText,
        fontWeight: 500,
        anchor: 'middle',
      }),
    )
  }
  return parts.join('\n')
}

function buildFlowchartMermaid(spec: FlowchartDiagramSpec): string {
  const lines: string[] = [`flowchart ${spec.direction}`]
  const idMap = new Map<string, string>()
  spec.nodes.forEach((n, idx) => idMap.set(n.id, sanitizeMermaidId(n.id, `n${idx + 1}`)))

  const formatNodeDecl = (node: FlowchartNode): string => {
    const mid = idMap.get(node.id)!
    const text = node.sublabel
      ? `${escapeMermaidLabel(node.label)}<br/>${escapeMermaidLabel(node.sublabel)}`
      : escapeMermaidLabel(node.label)
    switch (node.shape) {
      case 'box':
        return `${mid}["${text}"]`
      case 'stadium':
        return `${mid}(["${text}"])`
      case 'diamond':
        return `${mid}{"${text}"}`
      case 'cylinder':
        return `${mid}[("${text}")]`
      default:
        return `${mid}("${text}")`
    }
  }

  if (spec.phases.length > 0) {
    const used = new Set<string>()
    for (let i = 0; i < spec.phases.length; i += 1) {
      const p = spec.phases[i]!
      const pid = sanitizeMermaidId(p.id, `phase_${i + 1}`)
      lines.push(`  subgraph ${pid}["${escapeMermaidLabel(p.label)}"]`)
      for (const n of spec.nodes) {
        if (n.phase === p.id) {
          lines.push(`    ${formatNodeDecl(n)}`)
          used.add(n.id)
        }
      }
      lines.push('  end')
    }
    for (const n of spec.nodes) {
      if (!used.has(n.id)) lines.push(`  ${formatNodeDecl(n)}`)
    }
  } else {
    for (const n of spec.nodes) {
      lines.push(`  ${formatNodeDecl(n)}`)
    }
  }

  for (const e of spec.edges) {
    const fromId = idMap.get(e.from)!
    const toId = idMap.get(e.to)!
    if (e.label) {
      const lbl = escapeMermaidLabel(e.label)
      lines.push(e.style === 'dashed' ? `  ${fromId} -. "${lbl}" .-> ${toId}` : `  ${fromId} -- "${lbl}" --> ${toId}`)
    } else {
      lines.push(e.style === 'dashed' ? `  ${fromId} -.-> ${toId}` : `  ${fromId} --> ${toId}`)
    }
  }
  return `${lines.join('\n')}\n`
}

export function renderFlowchartDiagram(
  spec: FlowchartDiagramSpec,
  palette: DiagramPalette,
  specSha256: string,
): InternalRenderResult {
  const warnings: string[] = []
  if (spec.nodes.length > 1 && spec.edges.length === 0 && spec.phases.length === 0) {
    warnings.push('Flowchart has multiple nodes without edges or phases; laid out in sequential grid')
  }

  const hasPhases = spec.phases.length > 0
  const nodeBoxW = spec.direction === 'LR' ? 210 : 220
  const nodeGapX = 48
  const nodeGapY = 26
  const lanePadX = 18
  const lanePadY = 18
  const laneHeaderH = 38

  const measuredById = new Map<string, MeasuredFlowNode>()
  const phaseToneMap = new Map<string, DiagramTone>()
  spec.phases.forEach((p, idx) => {
    phaseToneMap.set(p.id, p.tone ?? palette.phaseCycle[idx % palette.phaseCycle.length]!)
  })

  const phaseRenderBlocks: string[] = []
  let contentW = 0
  let contentH = 0

  if (hasPhases) {
    const lanes: Array<{
      id: string
      label: string
      description?: string
      tone: DiagramTone
      nodes: MeasuredFlowNode[]
    }> = spec.phases.map((p, idx) => ({
      id: p.id,
      label: p.label,
      description: p.description,
      tone: phaseToneMap.get(p.id) ?? palette.phaseCycle[idx % palette.phaseCycle.length]!,
      nodes: [],
    }))
    const unassigned: MeasuredFlowNode[] = []
    const laneById = new Map(lanes.map((l, idx) => [l.id, { lane: l, idx }]))

    for (let i = 0; i < spec.nodes.length; i += 1) {
      const node = spec.nodes[i]!
      const match = node.phase ? laneById.get(node.phase) : undefined
      const tone = node.tone ?? match?.lane.tone ?? palette.phaseCycle[i % palette.phaseCycle.length]!
      const m = measureFlowNode(node, tone, nodeBoxW, warnings)
      measuredById.set(node.id, m)
      if (match) {
        m.laneIdx = match.idx
        match.lane.nodes.push(m)
      } else {
        m.laneIdx = lanes.length
        unassigned.push(m)
      }
    }
    if (unassigned.length > 0) {
      lanes.push({ id: '_other', label: '其他节点', tone: 'neutral', nodes: unassigned })
    }

    if (spec.direction === 'LR') {
      const laneW = nodeBoxW + lanePadX * 2
      const laneGap = 34
      contentW = lanes.length * laneW + Math.max(0, lanes.length - 1) * laneGap
      const laneHeights = lanes.map((lane) => {
        const descH = lane.description ? 18 : 0
        const nodesH =
          lane.nodes.reduce((acc, m) => acc + m.h, 0) +
          Math.max(0, lane.nodes.length - 1) * nodeGapY
        return laneHeaderH + descH + lanePadY * 2 + Math.max(70, nodesH)
      })
      contentH = Math.max(...laneHeights, 140)

      // Layout coordinates deferred until header height is known (use relative offsets, translate via group)
      lanes.forEach((lane, lIdx) => {
        const lx = lIdx * (laneW + laneGap)
        const toneStyle = palette.tones[lane.tone]
        const descH = lane.description ? 18 : 0
        const hdrTotal = laneHeaderH + descH
        phaseRenderBlocks.push(
          `<rect x="${roundCoord(lx)}" y="0" width="${laneW}" height="${contentH}" rx="10" fill="${palette.surfaceBg}" stroke="${palette.border}" stroke-width="1.2"/>`,
          `<rect x="${roundCoord(lx)}" y="0" width="${laneW}" height="${hdrTotal}" rx="10" fill="${toneStyle.headerBg}"/>`,
          `<rect x="${roundCoord(lx)}" y="${hdrTotal - 10}" width="${laneW}" height="10" fill="${toneStyle.headerBg}"/>`,
          renderTextBlock({
            lines: wrapText(lane.label, laneW - 24, 13.5, true, 1).lines,
            x: lx + laneW / 2,
            y: 10,
            fontSize: 13.5,
            lineHeight: 18,
            fill: toneStyle.headerText,
            fontWeight: 700,
            anchor: 'middle',
          }),
          ...(lane.description
            ? [
                renderTextBlock({
                  lines: wrapText(lane.description, laneW - 24, 10.5, false, 1).lines,
                  x: lx + laneW / 2,
                  y: 31,
                  fontSize: 10.5,
                  lineHeight: 14,
                  fill: toneStyle.badgeBg,
                  fontWeight: 400,
                  anchor: 'middle',
                }),
              ]
            : []),
        )
        let curY = hdrTotal + lanePadY
        for (const m of lane.nodes) {
          m.x = lx + lanePadX
          m.y = curY
          curY += m.h + nodeGapY
        }
      })
    } else {
      // TB horizontal swimlanes
      const maxPerRow = 4
      const laneGap = 24
      const headerBandW = 148
      const maxCols = Math.max(1, ...lanes.map((l) => Math.min(maxPerRow, Math.max(1, l.nodes.length))))
      const innerRowW = maxCols * nodeBoxW + (maxCols - 1) * nodeGapX
      contentW = headerBandW + lanePadX * 2 + innerRowW
      let curLaneY = 0

      lanes.forEach((lane) => {
        const rows: MeasuredFlowNode[][] = []
        for (let i = 0; i < lane.nodes.length; i += maxPerRow) {
          rows.push(lane.nodes.slice(i, i + maxPerRow))
        }
        if (rows.length === 0) rows.push([])
        const rowHeights = rows.map((r) => Math.max(64, ...r.map((m) => m.h)))
        const laneH =
          lanePadY * 2 +
          rowHeights.reduce((a, b) => a + b, 0) +
          Math.max(0, rows.length - 1) * nodeGapY
        const toneStyle = palette.tones[lane.tone]
        phaseRenderBlocks.push(
          `<rect x="0" y="${roundCoord(curLaneY)}" width="${contentW}" height="${laneH}" rx="10" fill="${palette.surfaceBg}" stroke="${palette.border}" stroke-width="1.2"/>`,
          `<rect x="0" y="${roundCoord(curLaneY)}" width="${headerBandW}" height="${laneH}" rx="10" fill="${toneStyle.headerBg}"/>`,
          `<rect x="${headerBandW - 10}" y="${roundCoord(curLaneY)}" width="10" height="${laneH}" fill="${toneStyle.headerBg}"/>`,
        )
        const lblWrap = wrapText(lane.label, headerBandW - 24, 13.5, true, 3)
        const lblH = lblWrap.lines.length * 19
        phaseRenderBlocks.push(
          renderTextBlock({
            lines: lblWrap.lines,
            x: headerBandW / 2,
            y: curLaneY + (laneH - lblH) / 2,
            fontSize: 13.5,
            lineHeight: 19,
            fill: toneStyle.headerText,
            fontWeight: 700,
            anchor: 'middle',
          }),
        )
        let rowY = curLaneY + lanePadY
        rows.forEach((row, rIdx) => {
          const rh = rowHeights[rIdx]!
          row.forEach((m, cIdx) => {
            m.x = headerBandW + lanePadX + cIdx * (nodeBoxW + nodeGapX)
            m.y = rowY + (rh - m.h) / 2
          })
          rowY += rh + nodeGapY
        })
        curLaneY += laneH + laneGap
      })
      contentH = Math.max(120, curLaneY - laneGap)
    }
  } else {
    // Topological layers without explicit phases
    const layers = assignTopologicalLayers(spec)
    const maxLayer = Math.max(0, ...layers)
    const buckets: MeasuredFlowNode[][] = Array.from({ length: maxLayer + 1 }, () => [])
    spec.nodes.forEach((node, idx) => {
      const l = layers[idx]!
      const tone = node.tone ?? palette.phaseCycle[l % palette.phaseCycle.length]!
      const m = measureFlowNode(node, tone, nodeBoxW, warnings)
      m.laneIdx = l
      measuredById.set(node.id, m)
      buckets[l]!.push(m)
    })

    if (spec.direction === 'LR') {
      const colHeights = buckets.map(
        (b) => b.reduce((acc, m) => acc + m.h, 0) + Math.max(0, b.length - 1) * nodeGapY,
      )
      contentH = Math.max(110, ...colHeights)
      contentW = buckets.length * nodeBoxW + Math.max(0, buckets.length - 1) * nodeGapX
      buckets.forEach((bucket, cIdx) => {
        const colH = colHeights[cIdx]!
        let curY = (contentH - colH) / 2
        for (const m of bucket) {
          m.x = cIdx * (nodeBoxW + nodeGapX)
          m.y = curY
          curY += m.h + nodeGapY
        }
      })
    } else {
      const rowWidths = buckets.map(
        (b) => b.length * nodeBoxW + Math.max(0, b.length - 1) * nodeGapX,
      )
      contentW = Math.max(nodeBoxW, ...rowWidths)
      let curY = 0
      buckets.forEach((bucket, rIdx) => {
        const rowH = Math.max(60, ...bucket.map((m) => m.h))
        const rowW = rowWidths[rIdx]!
        let curX = (contentW - rowW) / 2
        for (const m of bucket) {
          m.x = curX
          m.y = curY + (rowH - m.h) / 2
          curX += nodeBoxW + nodeGapX
        }
        curY += rowH + 44
      })
      contentH = Math.max(110, curY - 44)
    }
  }

  // Reserve extra top/right breathing room for feedback loop arcs if any backward edges exist
  const hasBackward = spec.edges.some((e) => {
    const f = measuredById.get(e.from)
    const t = measuredById.get(e.to)
    return Boolean(f && t && (t.x < f.x || t.y < f.y))
  })
  const arcPadTop = hasBackward ? 34 : 8
  const arcPadRight = hasBackward ? 34 : 0

  const naturalWidth = Math.max(760, contentW + CANVAS_PAD_X * 2 + arcPadRight)
  const canvasWidth = Math.max(spec.width ?? 0, naturalWidth)
  const offsetX = CANVAS_PAD_X + Math.max(0, (canvasWidth - CANVAS_PAD_X * 2 - contentW - arcPadRight) / 2)
  const header = measureHeaderLayout(spec.title, spec.subtitle, canvasWidth)
  const footer = measureFooterLayout(spec.footer, canvasWidth)
  const contentTopY = CANVAS_PAD_Y + header.height + arcPadTop
  const totalHeight = contentTopY + contentH + 24 + footer.height + CANVAS_PAD_Y

  const edgeSvgs = spec.edges.map((e) => {
    const from = measuredById.get(e.from)!
    const to = measuredById.get(e.to)!
    return renderFlowEdge(from, to, e.label, e.style, spec.direction, palette)
  })
  const nodeSvgs = [...measuredById.values()].map((m) => renderFlowNodeShape(m, palette))

  const body = [
    renderHeaderSvg(header, canvasWidth, palette),
    `<g transform="translate(${roundCoord(offsetX)}, ${roundCoord(contentTopY)})">`,
    ...phaseRenderBlocks,
    ...edgeSvgs,
    ...nodeSvgs,
    `</g>`,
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
    mermaid: buildFlowchartMermaid(spec),
    width: Math.ceil(canvasWidth),
    height: Math.ceil(totalHeight),
    nodeCount: spec.nodes.length,
    edgeCount: spec.edges.length,
    warnings,
  }
}

