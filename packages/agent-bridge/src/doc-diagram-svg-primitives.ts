// Shared SVG Primitives & Editorial Frame Helpers for `doc_diagram`.
// Explicit baseline positioning (no fragile dominant-baseline reliance) ensures pixel-accurate
// CJK rendering across Chrome, Safari, LibreOffice, librsvg, and Gotenberg HTML-to-PDF.
import {
  CJK_FONT_STACK,
  DIAGRAM_ENGINE_VERSION,
  escapeXml,
  measureTextPx,
  wrapText,
  type DiagramPalette,
  type DiagramTone,
  type ToneStyle,
} from './doc-diagram-types.ts'

export const CANVAS_PAD_X = 36
export const CANVAS_PAD_Y = 28

export interface InternalRenderResult {
  svg: string
  mermaid: string
  width: number
  height: number
  nodeCount: number
  edgeCount: number
  warnings: string[]
}

export interface HeaderLayout {
  height: number
  titleLines: string[]
  subtitleLines: string[]
}

export function measureHeaderLayout(
  title: string,
  subtitle: string | undefined,
  canvasWidth: number,
): HeaderLayout {
  const usableWidth = Math.max(320, canvasWidth - CANVAS_PAD_X * 2)
  const titleWrap = wrapText(title, usableWidth, 22, true)
  const subtitleWrap = subtitle ? wrapText(subtitle, usableWidth, 13, false) : { lines: [] as string[] }
  const titleH = titleWrap.lines.length * 30
  const subH = subtitleWrap.lines.length > 0 ? 6 + subtitleWrap.lines.length * 20 : 0
  return {
    height: titleH + subH + 22, // includes bottom divider spacing
    titleLines: titleWrap.lines,
    subtitleLines: subtitleWrap.lines,
  }
}

export function renderHeaderSvg(
  header: HeaderLayout,
  canvasWidth: number,
  palette: DiagramPalette,
): string {
  const parts: string[] = []
  let y = CANVAS_PAD_Y
  parts.push(
    renderTextBlock({
      lines: header.titleLines,
      x: CANVAS_PAD_X,
      y,
      fontSize: 22,
      lineHeight: 30,
      fill: palette.titleText,
      fontWeight: 700,
      anchor: 'start',
    }),
  )
  y += header.titleLines.length * 30
  if (header.subtitleLines.length > 0) {
    y += 6
    parts.push(
      renderTextBlock({
        lines: header.subtitleLines,
        x: CANVAS_PAD_X,
        y,
        fontSize: 13,
        lineHeight: 20,
        fill: palette.subtitleText,
        fontWeight: 400,
        anchor: 'start',
      }),
    )
    y += header.subtitleLines.length * 20
  }
  const dividerY = CANVAS_PAD_Y + header.height - 10
  parts.push(
    `<line x1="${CANVAS_PAD_X}" y1="${dividerY}" x2="${canvasWidth - CANVAS_PAD_X}" y2="${dividerY}" stroke="${palette.border}" stroke-width="1"/>`,
  )
  return parts.join('\n')
}

export interface FooterLayout {
  height: number
  lines: string[]
}

export function measureFooterLayout(footer: string | undefined, canvasWidth: number): FooterLayout {
  if (!footer) return { height: 0, lines: [] }
  const usableWidth = Math.max(320, canvasWidth - CANVAS_PAD_X * 2)
  const wrapped = wrapText(footer, usableWidth, 11.5, false)
  return {
    height: 16 + wrapped.lines.length * 17,
    lines: wrapped.lines,
  }
}

export function renderFooterSvg(
  footer: FooterLayout,
  yTop: number,
  canvasWidth: number,
  palette: DiagramPalette,
): string {
  if (footer.lines.length === 0) return ''
  const parts: string[] = [
    `<line x1="${CANVAS_PAD_X}" y1="${yTop}" x2="${canvasWidth - CANVAS_PAD_X}" y2="${yTop}" stroke="${palette.gridLine}" stroke-width="1"/>`,
    renderTextBlock({
      lines: footer.lines,
      x: CANVAS_PAD_X,
      y: yTop + 10,
      fontSize: 11.5,
      lineHeight: 17,
      fill: palette.mutedText,
      fontWeight: 400,
      anchor: 'start',
    }),
  ]
  return parts.join('\n')
}

export interface TextBlockOptions {
  lines: string[]
  x: number
  y: number
  fontSize: number
  lineHeight: number
  fill: string
  fontWeight?: number
  anchor?: 'start' | 'middle' | 'end'
  letterSpacing?: number
}

/**
 * Render multi-line text using explicit baseline offsets (`y + fontSize * 0.85`)
 * so vertical alignment stays consistent across browsers, librsvg, Cairo, and Word.
 */
export function renderTextBlock(opts: TextBlockOptions): string {
  if (opts.lines.length === 0) return ''
  const anchor = opts.anchor ?? 'start'
  const weight = opts.fontWeight ?? 400
  const baseline0 = roundCoord(opts.y + opts.fontSize * 0.85)
  const x = roundCoord(opts.x)
  const ls = opts.letterSpacing ? ` letter-spacing="${opts.letterSpacing}"` : ''
  const tspans = opts.lines
    .map((line, idx) => {
      const dy = idx === 0 ? 0 : roundCoord(opts.lineHeight)
      const content = line.length > 0 ? escapeXml(line) : '&#160;'
      return `<tspan x="${x}" dy="${dy}">${content}</tspan>`
    })
    .join('')
  return `<text x="${x}" y="${baseline0}" font-family="${escapeXml(CJK_FONT_STACK)}" font-size="${opts.fontSize}" font-weight="${weight}" fill="${opts.fill}" text-anchor="${anchor}"${ls}>${tspans}</text>`
}

export function renderBadgePill(opts: {
  text: string
  x: number
  y: number
  bg: string
  fg: string
  fontSize?: number
  align?: 'left' | 'right' | 'center'
}): { svg: string; width: number; height: number } {
  const fontSize = opts.fontSize ?? 11
  const padX = 8
  const height = Math.round(fontSize + 9)
  const textW = measureTextPx(opts.text, fontSize, true)
  const width = Math.ceil(textW + padX * 2)
  let rectX = opts.x
  if (opts.align === 'right') rectX = opts.x - width
  else if (opts.align === 'center') rectX = opts.x - width / 2
  const textX = rectX + width / 2
  const textY = opts.y + (height - fontSize * 1.15) / 2
  const svg = [
    `<rect x="${roundCoord(rectX)}" y="${roundCoord(opts.y)}" width="${roundCoord(width)}" height="${height}" rx="${Math.round(height / 2)}" fill="${opts.bg}"/>`,
    renderTextBlock({
      lines: [opts.text],
      x: textX,
      y: textY,
      fontSize,
      lineHeight: fontSize + 2,
      fill: opts.fg,
      fontWeight: 600,
      anchor: 'middle',
    }),
  ].join('\n')
  return { svg, width, height }
}

export function resolveTone(
  palette: DiagramPalette,
  tone: DiagramTone | undefined,
  fallbackIndex = 0,
): ToneStyle {
  const key = tone ?? palette.phaseCycle[fallbackIndex % palette.phaseCycle.length]!
  return palette.tones[key]
}

export function wrapSvgDocument(opts: {
  width: number
  height: number
  title: string
  specSha256: string
  palette: DiagramPalette
  body: string
  extraDefs?: string
}): string {
  const w = Math.ceil(opts.width)
  const h = Math.ceil(opts.height)
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!-- agentrouter-doc-diagram specSha256="${opts.specSha256}" engine="${DIAGRAM_ENGINE_VERSION}" -->`,
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${escapeXml(opts.title)}">`,
    `<title>${escapeXml(opts.title)}</title>`,
    `<defs>`,
    `  <filter id="ar-card-shadow" x="-6%" y="-6%" width="112%" height="118%">`,
    `    <feDropShadow dx="0" dy="2" stdDeviation="3" flood-color="#0F172A" flood-opacity="0.06"/>`,
    `  </filter>`,
    `  <marker id="ar-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">`,
    `    <path d="M 0 1.2 L 9.5 5 L 0 8.8 z" fill="${opts.palette.arrowStroke}"/>`,
    `  </marker>`,
    ...(opts.extraDefs ? [opts.extraDefs] : []),
    `</defs>`,
    `<rect x="0" y="0" width="${w}" height="${h}" rx="12" fill="${opts.palette.canvasBg}" stroke="${opts.palette.border}" stroke-width="1"/>`,
    opts.body,
    `</svg>`,
    '',
  ].join('\n')
}

export function roundCoord(n: number): number {
  return Math.round(n * 10) / 10
}
