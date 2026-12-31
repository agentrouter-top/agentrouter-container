// Deterministic AST -> `word/document.xml` OOXML Renderer.
// Orchestrates boardroom cover page, TOC, H1..H4 headings, rich paragraphs, CJK-proportioned
// tables, multi-level lists, blockquotes, executive callout cards, visual section dividers,
// shaded monospace code blocks, page breaks, and embedded SVG/PNG/JPEG drawings.
import { runsToPlainText } from './markdown-inline.ts'
import { buildInlineImageDrawingXml, type SupportedImageFormat } from './media-embed.ts'
import {
  renderInlineRunsXml,
  renderPageBreakXml,
  renderTableXml,
  renderTocXml,
  textTagXml,
} from './ooxml-blocks.ts'
import { renderCalloutXml, renderDividerXml } from './ooxml-callout.ts'
import { renderCoverPageXml } from './ooxml-cover.ts'
import { XML_HEADER, escapeXml, escapeXmlAttr, getPresetStyleTokens, rFontsXml } from './presets.ts'

const EXPLICIT_LIST_MARKER_RE =
  /^(?:[一二三四五六七八九十百千]+[、.．]|（[一二三四五六七八九十百千0-9]+）|\([一二三四五六七八九十百千0-9]+\)|\d+[、])/

const BULLET_MARKERS = ['\u2022  ', '\u25E6  ', '\u25AA  '] as const
import type {
  DocBuildCover,
  DocBuildPreset,
  DocBuildStats,
  MarkdownBlock,
  MarkdownHeadingBlock,
  PageLayoutConfig,
} from './types.ts'

export interface ResolvedImageEmbed {
  format: SupportedImageFormat
  relId: string
  svgFallbackRelId?: string
  archivePath: string
  widthEmu: number
  heightEmu: number
}

export interface RenderDocumentOptions {
  preset: DocBuildPreset
  blocks: readonly MarkdownBlock[]
  layout: PageLayoutConfig
  cover?: DocBuildCover | null
  includeToc?: boolean
  tocTitle?: string
  headerRelId?: string | null
  footerRelId?: string | null
  differentFirstPage?: boolean
  registerHyperlink: (url: string) => string
  resolveImage: (src: string, alt: string, diagramNumber: number) => Promise<ResolvedImageEmbed | null>
}

export interface RenderDocumentOutput {
  documentXml: string
  stats: DocBuildStats
  orderedListCount: number
}

function renderSectPrXml(opts: {
  layout: PageLayoutConfig
  headerRelId?: string | null
  footerRelId?: string | null
  differentFirstPage?: boolean
}): string {
  const { layout } = opts
  const hdr = opts.headerRelId
    ? `<w:headerReference w:type="default" r:id="${escapeXmlAttr(opts.headerRelId)}"/>`
    : ''
  const ftr = opts.footerRelId
    ? `<w:footerReference w:type="default" r:id="${escapeXmlAttr(opts.footerRelId)}"/>`
    : ''
  const orient = layout.orient === 'landscape' ? ' w:orient="landscape"' : ''
  const titlePg = opts.differentFirstPage ? '<w:titlePg/>' : ''
  return (
    `<w:sectPr>${hdr}${ftr}` +
    `<w:pgSz w:w="${layout.widthTwips}" w:h="${layout.heightTwips}"${orient}/>` +
    `<w:pgMar w:top="${layout.topTwips}" w:right="${layout.rightTwips}" w:bottom="${layout.bottomTwips}" w:left="${layout.leftTwips}" w:header="${layout.headerTwips}" w:footer="${layout.footerTwips}" w:gutter="0"/>` +
    `${titlePg}</w:sectPr>`
  )
}

export async function renderDocumentXml(opts: RenderDocumentOptions): Promise<RenderDocumentOutput> {
  const tokens = getPresetStyleTokens(opts.preset)
  const contentWidthTwips = Math.max(
    4000,
    opts.layout.widthTwips - opts.layout.leftTwips - opts.layout.rightTwips,
  )
  const stats: DocBuildStats = {
    headings: 0,
    paragraphs: 0,
    tables: 0,
    lists: 0,
    blockquotes: 0,
    codeBlocks: 0,
    diagrams: 0,
    pageBreaks: 0,
  }

  const bodyParts: string[] = []
  if (opts.cover) {
    bodyParts.push(...renderCoverPageXml(opts.cover, tokens, contentWidthTwips))
    stats.pageBreaks += 1
  }
  if (opts.includeToc) {
    const headings = opts.blocks.filter((b): b is MarkdownHeadingBlock => b.kind === 'heading')
    bodyParts.push(...renderTocXml(headings, opts.tocTitle ?? '目录'))
    stats.pageBreaks += 1
  }

  let docPrCounter = 1
  let diagramCounter = 0
  let orderedListCount = 0

  for (let bIdx = 0; bIdx < opts.blocks.length; bIdx += 1) {
    const block = opts.blocks[bIdx]!
    const nextBlock = opts.blocks[bIdx + 1]
    switch (block.kind) {
      case 'heading': {
        stats.headings += 1
        const runsXml = renderInlineRunsXml(block.runs, tokens, opts.registerHyperlink)
        bodyParts.push(
          `<w:p><w:pPr><w:pStyle w:val="Heading${block.level}"/><w:keepNext/><w:keepLines/><w:widowControl/><w:outlineLvl w:val="${block.level - 1}"/></w:pPr>${runsXml}</w:p>`,
        )
        break
      }
      case 'paragraph': {
        stats.paragraphs += 1
        const runsXml = renderInlineRunsXml(block.runs, tokens, opts.registerHyperlink)
        const indXml = tokens.preset === 'gov_formal' ? '<w:ind w:firstLineChars="200"/>' : ''
        bodyParts.push(`<w:p><w:pPr><w:widowControl/>${indXml}</w:pPr>${runsXml}</w:p>`)
        break
      }
      case 'table': {
        stats.tables += 1
        bodyParts.push(renderTableXml(block, tokens, contentWidthTwips, opts.registerHyperlink))
        bodyParts.push('<w:p><w:pPr><w:spacing w:before="0" w:after="100"/></w:pPr></w:p>')
        break
      }
      case 'list': {
        stats.lists += 1
        if (block.ordered) orderedListCount += 1
        const start = block.ordered ? Math.max(1, block.start ?? 1) : 1
        const counters = [0, 0, 0]
        let hasInitializedLevel0 = false

        for (let idx = 0; idx < block.items.length; idx += 1) {
          const item = block.items[idx]!
          const nextItem = block.items[idx + 1]
          const itemOrdered = item.ordered ?? block.ordered
          const plainText = runsToPlainText(item.runs).trim()
          const keepNext = nextItem && nextItem.level > item.level ? '<w:keepNext/>' : ''
          const keepLines = plainText.length <= 120 ? '<w:keepLines/>' : ''

          let marker = ''
          let markerColor = tokens.headingColor
          let suppressedDuplicateMarker = false

          if (item.task) {
            marker = item.task.checked ? '\u2611  ' : '\u2610  '
            markerColor = item.task.checked ? tokens.accentColor : tokens.mutedColor
            for (let k = item.level + 1; k < counters.length; k += 1) counters[k] = 0
          } else if (itemOrdered) {
            if (item.level === 0) {
              counters[0] = hasInitializedLevel0 ? counters[0]! + 1 : start
              hasInitializedLevel0 = true
              counters[1] = 0
              counters[2] = 0
            } else if (item.level === 1) {
              if (counters[0] === 0) {
                counters[0] = 1
                hasInitializedLevel0 = true
              }
              counters[1] = counters[1]! + 1
              counters[2] = 0
            } else {
              if (counters[0] === 0) {
                counters[0] = 1
                hasInitializedLevel0 = true
              }
              if (counters[1] === 0) counters[1] = 1
              counters[2] = counters[2]! + 1
            }

            if (EXPLICIT_LIST_MARKER_RE.test(plainText)) {
              suppressedDuplicateMarker = true
            } else if (item.level === 0) {
              marker = `${counters[0]}. `
            } else if (item.level === 1) {
              marker = `${counters[0]}.${counters[1]} `
            } else {
              marker = `${counters[0]}.${counters[1]}.${counters[2]} `
            }
          } else {
            marker = BULLET_MARKERS[item.level] ?? BULLET_MARKERS[0]
            for (let k = item.level + 1; k < counters.length; k += 1) counters[k] = 0
          }

          const leftTwips = itemOrdered
            ? item.level === 0
              ? 420
              : item.level === 1
                ? 780
                : 1200
            : 420 + item.level * 360
          const hangingTwips = itemOrdered
            ? item.level === 0
              ? 280
              : item.level === 1
                ? 380
                : 480
            : 240
          const indXml = suppressedDuplicateMarker
            ? `<w:ind w:left="${Math.max(0, leftTwips - hangingTwips)}"/>`
            : `<w:ind w:left="${leftTwips}" w:hanging="${hangingTwips}"/>`

          const markerRunXml = marker
            ? `<w:r><w:rPr>${rFontsXml(tokens.bodyAscii, tokens.bodyEastAsia)}<w:b/><w:bCs/><w:color w:val="${markerColor}"/></w:rPr>${textTagXml(marker)}</w:r>`
            : ''
          const runsXml = renderInlineRunsXml(item.runs, tokens, opts.registerHyperlink)
          bodyParts.push(
            `<w:p><w:pPr>${keepNext}${keepLines}<w:widowControl/><w:spacing w:after="60"/>${indXml}</w:pPr>${markerRunXml}${runsXml}</w:p>`,
          )
        }
        break
      }
      case 'blockquote': {
        stats.blockquotes += 1
        for (const paraRuns of block.paragraphs) {
          const runsXml = renderInlineRunsXml(paraRuns, tokens, opts.registerHyperlink)
          bodyParts.push(
            `<w:p><w:pPr><w:pStyle w:val="Quote"/><w:keepLines/><w:widowControl/></w:pPr>${runsXml}</w:p>`,
          )
        }
        break
      }
      case 'callout': {
        stats.blockquotes += 1
        bodyParts.push(...renderCalloutXml(block, tokens, opts.registerHyperlink))
        if (nextBlock && (nextBlock.kind === 'callout' || nextBlock.kind === 'blockquote')) {
          bodyParts.push(
            '<w:p><w:pPr><w:spacing w:before="0" w:after="60" w:line="100" w:lineRule="exact"/><w:rPr><w:sz w:val="4"/><w:szCs w:val="4"/></w:rPr></w:pPr></w:p>',
          )
        }
        break
      }
      case 'divider': {
        bodyParts.push(renderDividerXml(tokens))
        break
      }
      case 'code': {
        stats.codeBlocks += 1
        const codeLines = block.code.length > 0 ? block.code.split('\n') : ['']
        const keepWholeSnippet = codeLines.length <= 12
        for (let idx = 0; idx < codeLines.length; idx += 1) {
          const before = idx === 0 ? '80' : '0'
          const after = idx === codeLines.length - 1 ? '120' : '0'
          const keepNext = keepWholeSnippet && idx < codeLines.length - 1 ? '<w:keepNext/>' : ''
          bodyParts.push(
            `<w:p><w:pPr><w:pStyle w:val="CodeBlock"/>${keepNext}<w:keepLines/><w:widowControl/><w:spacing w:before="${before}" w:after="${after}" w:line="240" w:lineRule="auto"/></w:pPr>` +
              `<w:r><w:t xml:space="preserve">${escapeXml(codeLines[idx]!)}</w:t></w:r></w:p>`,
          )
        }
        break
      }
      case 'pagebreak': {
        stats.pageBreaks += 1
        bodyParts.push(renderPageBreakXml())
        break
      }
      case 'image': {
        diagramCounter += 1
        const resolved = await opts.resolveImage(block.src, block.alt, diagramCounter)
        if (resolved) {
          stats.diagrams += 1
          const captionText = block.alt ? `图 ${diagramCounter}：${block.alt}` : `图 ${diagramCounter}`
          bodyParts.push(
            buildInlineImageDrawingXml({
              docPrId: docPrCounter++,
              name: `Diagram_${diagramCounter}`,
              description: block.alt || captionText,
              format: resolved.format,
              relId: resolved.relId,
              svgFallbackRelId: resolved.svgFallbackRelId,
              widthEmu: resolved.widthEmu,
              heightEmu: resolved.heightEmu,
            }),
          )
          bodyParts.push(
            `<w:p><w:pPr><w:pStyle w:val="Caption"/><w:keepLines/><w:widowControl/></w:pPr><w:r>${textTagXml(captionText)}</w:r></w:p>`,
          )
        } else {
          diagramCounter -= 1
        }
        break
      }
    }
  }

  const sectPr = renderSectPrXml({
    layout: opts.layout,
    headerRelId: opts.headerRelId,
    footerRelId: opts.footerRelId,
    differentFirstPage: opts.differentFirstPage,
  })

  const documentXml =
    `${XML_HEADER}<w:document ` +
    `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
    `xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ` +
    `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
    `xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" ` +
    `xmlns:asvg="http://schemas.microsoft.com/office/drawing/2016/SVG/main">\n` +
    `  <w:body>\n    ${bodyParts.join('\n    ')}\n    ${sectPr}\n  </w:body>\n</w:document>\n`

  return { documentXml, stats, orderedListCount }
}
