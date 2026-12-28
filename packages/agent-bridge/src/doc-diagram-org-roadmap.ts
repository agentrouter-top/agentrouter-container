// Deterministic SVG + Mermaid Renderer for `org_roadmap` (hierarchical WBS/org tree & phased strategic roadmap).
import {
  escapeMermaidLabel,
  measureTextPx,
  sanitizeMermaidId,
  wrapText,
  type DiagramPalette,
  type DiagramTone,
  type OrgRoadmapDiagramSpec,
  type OrgTreeNode,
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
// 2. ORG / ROADMAP RENDERER
// =========================================================================================================

interface LayoutTreeNode {
  id: string
  node: OrgTreeNode
  depth: number
  tone: DiagramTone
  labelLines: string[]
  sublabelLines: string[]
  w: number
  h: number
  subtreeW: number
  x: number
  y: number
  children: LayoutTreeNode[]
}

function renderOrgTreeDiagram(
  spec: OrgRoadmapDiagramSpec,
  palette: DiagramPalette,
  specSha256: string,
): InternalRenderResult {
  const warnings: string[] = []
  const rootRaw = spec.root!
  let seq = 0
  let edgeCount = 0

  const buildLayoutNode = (
    raw: OrgTreeNode,
    depth: number,
    branchIdx: number,
  ): LayoutTreeNode => {
    seq += 1
    const id = raw.id ?? `org_${seq}`
    const tone: DiagramTone =
      raw.tone ??
      (depth === 0
        ? 'primary'
        : palette.phaseCycle[(branchIdx + 1) % palette.phaseCycle.length]!)
    const cardW = depth === 0 ? 236 : depth === 1 ? 204 : 184
    const usableW = cardW - 26
    const lblWrap = wrapText(raw.label, usableW, depth === 0 ? 15 : 13.5, true, 3)
    if (lblWrap.truncated) warnings.push(`Org tree node "${id}" label truncated at 3 lines`)
    const subWrap = raw.sublabel
      ? wrapText(raw.sublabel, usableW, 11.5, false, 3)
      : { lines: [] as string[], maxLineWidth: 0, truncated: false }
    if (subWrap.truncated) warnings.push(`Org tree node "${id}" sublabel truncated at 3 lines`)

    const badgeH = raw.badge ? 22 : 0
    const lblH = lblWrap.lines.length * (depth === 0 ? 21 : 19)
    const subH = subWrap.lines.length > 0 ? 4 + subWrap.lines.length * 16 : 0
    const h = Math.max(58, 22 + badgeH + lblH + subH)

    const children = (raw.children ?? []).map((ch, idx) =>
      buildLayoutNode(ch, depth + 1, depth === 0 ? idx : branchIdx),
    )
    edgeCount += children.length
    const gapX = 24
    const childrenTotalW =
      children.length > 0
        ? children.reduce((acc, c) => acc + c.subtreeW, 0) + (children.length - 1) * gapX
        : 0
    return {
      id,
      node: raw,
      depth,
      tone,
      labelLines: lblWrap.lines,
      sublabelLines: subWrap.lines,
      w: cardW,
      h,
      subtreeW: Math.max(cardW, childrenTotalW),
      x: 0,
      y: 0,
      children,
    }
  }

  const root = buildLayoutNode(rootRaw, 0, 0)

  // Compute max height per depth level so sibling levels align cleanly
  const levelMaxH: number[] = []
  const collectLevelH = (n: LayoutTreeNode) => {
    levelMaxH[n.depth] = Math.max(levelMaxH[n.depth] ?? 0, n.h)
    n.children.forEach(collectLevelH)
  }
  collectLevelH(root)

  const levelGapY = 44
  const levelY: number[] = []
  let accY = 0
  for (let d = 0; d < levelMaxH.length; d += 1) {
    levelY[d] = accY
    accY += levelMaxH[d]! + levelGapY
  }
  const contentH = Math.max(100, accY - levelGapY)
  const contentW = root.subtreeW

  const assignCoords = (n: LayoutTreeNode, leftX: number) => {
    n.x = leftX + (n.subtreeW - n.w) / 2
    n.y = levelY[n.depth]!
    let childLeft = leftX
    const gapX = 24
    const totalChildW =
      n.children.reduce((acc, c) => acc + c.subtreeW, 0) + Math.max(0, n.children.length - 1) * gapX
    if (totalChildW < n.subtreeW) {
      childLeft += (n.subtreeW - totalChildW) / 2
    }
    for (const ch of n.children) {
      assignCoords(ch, childLeft)
      childLeft += ch.subtreeW + gapX
    }
  }
  assignCoords(root, 0)

  const naturalWidth = Math.max(760, contentW + CANVAS_PAD_X * 2)
  const canvasWidth = Math.max(spec.width ?? 0, naturalWidth)
  const offsetX = CANVAS_PAD_X + Math.max(0, (canvasWidth - CANVAS_PAD_X * 2 - contentW) / 2)
  const header = measureHeaderLayout(spec.title, spec.subtitle, canvasWidth)
  const footer = measureFooterLayout(spec.footer, canvasWidth)
  const contentTopY = CANVAS_PAD_Y + header.height + 12
  const totalHeight = contentTopY + contentH + 24 + footer.height + CANVAS_PAD_Y

  const connectorParts: string[] = []
  const cardParts: string[] = []
  const mermaidLines: string[] = ['flowchart TD']

  const walkRender = (n: LayoutTreeNode) => {
    const mid = sanitizeMermaidId(n.id, 'org')
    const mLabel = n.node.sublabel
      ? `${escapeMermaidLabel(n.node.label)}<br/>${escapeMermaidLabel(n.node.sublabel)}`
      : escapeMermaidLabel(n.node.label)
    mermaidLines.push(`  ${mid}["${mLabel}"]`)

    const style = palette.tones[n.tone]
    const isRoot = n.depth === 0
    const fill = isRoot ? style.headerBg : style.fill
    const textFill = isRoot ? style.headerText : style.text
    const subFill = isRoot ? style.badgeBg : style.subtext

    cardParts.push(
      `<rect x="${roundCoord(n.x)}" y="${roundCoord(n.y)}" width="${n.w}" height="${n.h}" rx="10" fill="${fill}" stroke="${style.stroke}" stroke-width="${isRoot ? 2 : 1.5}" filter="url(#ar-card-shadow)"/>`,
    )
    if (!isRoot) {
      cardParts.push(
        `<rect x="${roundCoord(n.x)}" y="${roundCoord(n.y)}" width="${n.w}" height="4" rx="2" fill="${style.stroke}"/>`,
      )
    }

    const badgeH = n.node.badge ? 22 : 0
    const lblSize = isRoot ? 15 : 13.5
    const lblLH = isRoot ? 21 : 19
    const lblH = n.labelLines.length * lblLH
    const subH = n.sublabelLines.length > 0 ? 4 + n.sublabelLines.length * 16 : 0
    let curY = n.y + (n.h - (badgeH + lblH + subH)) / 2
    const cx = n.x + n.w / 2

    if (n.node.badge) {
      const pill = renderBadgePill({
        text: n.node.badge,
        x: cx,
        y: curY,
        bg: isRoot ? '#FFFFFF' : style.badgeBg,
        fg: style.badgeText,
        fontSize: 10,
        align: 'center',
      })
      cardParts.push(pill.svg)
      curY += badgeH
    }
    cardParts.push(
      renderTextBlock({
        lines: n.labelLines,
        x: cx,
        y: curY,
        fontSize: lblSize,
        lineHeight: lblLH,
        fill: textFill,
        fontWeight: 700,
        anchor: 'middle',
      }),
    )
    curY += lblH
    if (n.sublabelLines.length > 0) {
      curY += 4
      cardParts.push(
        renderTextBlock({
          lines: n.sublabelLines,
          x: cx,
          y: curY,
          fontSize: 11.5,
          lineHeight: 16,
          fill: subFill,
          fontWeight: 400,
          anchor: 'middle',
        }),
      )
    }

    for (const ch of n.children) {
      const chMid = sanitizeMermaidId(ch.id, 'org')
      mermaidLines.push(`  ${mid} --> ${chMid}`)
      const pBottomX = n.x + n.w / 2
      const pBottomY = n.y + n.h
      const cTopX = ch.x + ch.w / 2
      const cTopY = ch.y
      const elbowY = pBottomY + (cTopY - pBottomY) / 2
      connectorParts.push(
        `<path d="M ${roundCoord(pBottomX)} ${roundCoord(pBottomY)} V ${roundCoord(elbowY)} H ${roundCoord(cTopX)} V ${roundCoord(cTopY - 2)}" fill="none" stroke="${palette.arrowStroke}" stroke-width="1.5"/>`,
        `<circle cx="${roundCoord(cTopX)}" cy="${roundCoord(cTopY)}" r="3" fill="${palette.arrowStroke}"/>`,
      )
      walkRender(ch)
    }
  }
  walkRender(root)

  const body = [
    renderHeaderSvg(header, canvasWidth, palette),
    `<g transform="translate(${roundCoord(offsetX)}, ${roundCoord(contentTopY)})">`,
    ...connectorParts,
    ...cardParts,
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
    mermaid: `${mermaidLines.join('\n')}\n`,
    width: Math.ceil(canvasWidth),
    height: Math.ceil(totalHeight),
    nodeCount: seq,
    edgeCount,
    warnings,
  }
}

function renderPhasedRoadmapDiagram(
  spec: OrgRoadmapDiagramSpec,
  palette: DiagramPalette,
  specSha256: string,
): InternalRenderResult {
  const warnings: string[] = []
  const phases = spec.phases!
  const colGap = 24
  const colW = Math.max(210, Math.min(280, Math.floor((Math.max(spec.width ?? 1080, 960) - CANVAS_PAD_X * 2 - colGap * (phases.length - 1)) / phases.length)))
  const contentW = phases.length * colW + Math.max(0, phases.length - 1) * colGap

  const measuredPhases = phases.map((phase, pIdx) => {
    const tone = phase.tone ?? palette.phaseCycle[pIdx % palette.phaseCycle.length]!
    const titleWrap = wrapText(phase.title, colW - 28, 15, true, 2)
    if (titleWrap.truncated) warnings.push(`Roadmap phase "${phase.title}" title truncated at 2 lines`)
    const summaryWrap = phase.summary
      ? wrapText(phase.summary, colW - 28, 11.5, false, 3)
      : { lines: [] as string[], maxLineWidth: 0, truncated: false }
    const headerH = 38 + titleWrap.lines.length * 21 + (summaryWrap.lines.length > 0 ? 4 + summaryWrap.lines.length * 16 : 0) + 14

    const milestones = phase.milestones.map((ms) => {
      const tagW = ms.tag ? Math.ceil(measureTextPx(ms.tag, 10, true) + 18) : 0
      const labelW = Math.max(100, colW - 32 - (tagW > 0 ? tagW + 8 : 0))
      const lblWrap = wrapText(ms.label, labelW, 13, true, 3)
      const detWrap = ms.detail
        ? wrapText(ms.detail, colW - 32, 11.5, false, 4)
        : { lines: [] as string[], maxLineWidth: 0, truncated: false }
      const h = 22 + lblWrap.lines.length * 18 + (detWrap.lines.length > 0 ? 5 + detWrap.lines.length * 16 : 0)
      return { ms, lblLines: lblWrap.lines, detLines: detWrap.lines, h }
    })

    return { phase, tone, titleLines: titleWrap.lines, summaryLines: summaryWrap.lines, headerH, milestones }
  })

  const maxHeaderH = Math.max(...measuredPhases.map((p) => p.headerH), 88)
  const msGap = 12
  const maxBodyH = Math.max(
    ...measuredPhases.map(
      (p) => p.milestones.reduce((acc, m) => acc + m.h, 0) + Math.max(0, p.milestones.length - 1) * msGap,
    ),
    80,
  )
  const trackH = 40
  const contentH = trackH + 14 + maxHeaderH + 16 + maxBodyH

  const naturalWidth = Math.max(760, contentW + CANVAS_PAD_X * 2)
  const canvasWidth = Math.max(spec.width ?? 0, naturalWidth)
  const offsetX = CANVAS_PAD_X + Math.max(0, (canvasWidth - CANVAS_PAD_X * 2 - contentW) / 2)
  const header = measureHeaderLayout(spec.title, spec.subtitle, canvasWidth)
  const footer = measureFooterLayout(spec.footer, canvasWidth)
  const contentTopY = CANVAS_PAD_Y + header.height + 12
  const totalHeight = contentTopY + contentH + 24 + footer.height + CANVAS_PAD_Y

  const svgParts: string[] = []
  const mermaidLines: string[] = ['flowchart LR']
  let totalNodes = 0
  let totalEdges = 0

  // Horizontal timeline spine behind phase circles
  if (measuredPhases.length > 1) {
    const xStart = colW / 2
    const xEnd = (measuredPhases.length - 1) * (colW + colGap) + colW / 2
    svgParts.push(
      `<line x1="${roundCoord(xStart)}" y1="20" x2="${roundCoord(xEnd)}" y2="20" stroke="${palette.border}" stroke-width="3"/>`,
    )
  }

  measuredPhases.forEach((mp, pIdx) => {
    const x = pIdx * (colW + colGap)
    const cx = x + colW / 2
    const style = palette.tones[mp.tone]
    const pid = sanitizeMermaidId(mp.phase.id ?? `phase_${pIdx + 1}`, `phase_${pIdx + 1}`)
    mermaidLines.push(`  subgraph ${pid}["${escapeMermaidLabel(`${mp.phase.period} ${mp.phase.title}`)}"]`)

    // Numbered badge circle on top timeline track
    svgParts.push(
      `<circle cx="${roundCoord(cx)}" cy="20" r="16" fill="${style.headerBg}" stroke="${palette.canvasBg}" stroke-width="3"/>`,
      renderTextBlock({
        lines: [String(pIdx + 1).padStart(2, '0')],
        x: cx,
        y: 12.5,
        fontSize: 12,
        lineHeight: 15,
        fill: style.headerText,
        fontWeight: 700,
        anchor: 'middle',
      }),
    )

    // Progression arrow between phase headers
    if (pIdx < measuredPhases.length - 1) {
      const ax1 = x + colW + 4
      const ax2 = x + colW + colGap - 4
      const ay = trackH + 14 + maxHeaderH / 2
      svgParts.push(
        `<line x1="${roundCoord(ax1)}" y1="${roundCoord(ay)}" x2="${roundCoord(ax2)}" y2="${roundCoord(ay)}" stroke="${palette.arrowStroke}" stroke-width="1.8" marker-end="url(#ar-arrow)"/>`,
      )
    }

    // Phase header banner card
    const hdrY = trackH + 14
    svgParts.push(
      `<rect x="${roundCoord(x)}" y="${roundCoord(hdrY)}" width="${colW}" height="${maxHeaderH}" rx="10" fill="${style.headerBg}" filter="url(#ar-card-shadow)"/>`,
    )
    const periodPill = renderBadgePill({
      text: mp.phase.period,
      x: x + 14,
      y: hdrY + 12,
      bg: style.badgeBg,
      fg: style.badgeText,
      fontSize: 10.5,
      align: 'left',
    })
    svgParts.push(periodPill.svg)
    svgParts.push(
      renderTextBlock({
        lines: mp.titleLines,
        x: x + 14,
        y: hdrY + 38,
        fontSize: 15,
        lineHeight: 21,
        fill: style.headerText,
        fontWeight: 700,
        anchor: 'start',
      }),
    )
    if (mp.summaryLines.length > 0) {
      svgParts.push(
        renderTextBlock({
          lines: mp.summaryLines,
          x: x + 14,
          y: hdrY + 42 + mp.titleLines.length * 21,
          fontSize: 11.5,
          lineHeight: 16,
          fill: style.badgeBg,
          fontWeight: 400,
          anchor: 'start',
        }),
      )
    }

    // Vertical milestone cards below phase header
    let curY = hdrY + maxHeaderH + 16
    mp.milestones.forEach((m, mIdx) => {
      totalNodes += 1
      const mid = `${pid}_m${mIdx + 1}`
      mermaidLines.push(`    ${mid}["${escapeMermaidLabel(m.ms.label)}"]`)
      if (mIdx > 0) {
        mermaidLines.push(`    ${pid}_m${mIdx} --> ${mid}`)
        totalEdges += 1
      }

      svgParts.push(
        `<rect x="${roundCoord(x)}" y="${roundCoord(curY)}" width="${colW}" height="${m.h}" rx="8" fill="${style.fill}" stroke="${style.stroke}" stroke-width="1.2" filter="url(#ar-card-shadow)"/>`,
        `<rect x="${roundCoord(x)}" y="${roundCoord(curY)}" width="4" height="${m.h}" rx="2" fill="${style.bar}"/>`,
      )
      if (m.ms.tag) {
        const tagPill = renderBadgePill({
          text: m.ms.tag,
          x: x + colW - 10,
          y: curY + 10,
          bg: style.badgeBg,
          fg: style.badgeText,
          fontSize: 10,
          align: 'right',
        })
        svgParts.push(tagPill.svg)
      }
      svgParts.push(
        renderTextBlock({
          lines: m.lblLines,
          x: x + 14,
          y: curY + 11,
          fontSize: 13,
          lineHeight: 18,
          fill: style.text,
          fontWeight: 600,
          anchor: 'start',
        }),
      )
      if (m.detLines.length > 0) {
        svgParts.push(
          renderTextBlock({
            lines: m.detLines,
            x: x + 14,
            y: curY + 15 + m.lblLines.length * 18,
            fontSize: 11.5,
            lineHeight: 16,
            fill: palette.bodyText,
            fontWeight: 400,
            anchor: 'start',
          }),
        )
      }
      curY += m.h + msGap
    })
    mermaidLines.push('  end')
    if (pIdx > 0) {
      const prevPid = sanitizeMermaidId(phases[pIdx - 1]!.id ?? `phase_${pIdx}`, `phase_${pIdx}`)
      mermaidLines.push(`  ${prevPid} --> ${pid}`)
      totalEdges += 1
    }
  })

  const body = [
    renderHeaderSvg(header, canvasWidth, palette),
    `<g transform="translate(${roundCoord(offsetX)}, ${roundCoord(contentTopY)})">`,
    ...svgParts,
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
    mermaid: `${mermaidLines.join('\n')}\n`,
    width: Math.ceil(canvasWidth),
    height: Math.ceil(totalHeight),
    nodeCount: totalNodes + phases.length,
    edgeCount: totalEdges,
    warnings,
  }
}

export function renderOrgRoadmapDiagram(
  spec: OrgRoadmapDiagramSpec,
  palette: DiagramPalette,
  specSha256: string,
): InternalRenderResult {
  const variant = spec.variant ?? (spec.phases && spec.phases.length > 0 ? 'roadmap' : 'tree')
  return variant === 'tree'
    ? renderOrgTreeDiagram(spec, palette, specSha256)
    : renderPhasedRoadmapDiagram(spec, palette, specSha256)
}

