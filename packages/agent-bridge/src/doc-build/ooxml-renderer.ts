// Deterministic AST -> `word/document.xml` OOXML Renderer.
// Orchestrates cover page, TOC, H1..H4 headings, rich paragraphs, tables, multi-level lists,
// blockquotes, shaded monospace code blocks, page breaks, and embedded SVG/PNG/JPEG drawings.
import { buildInlineImageDrawingXml, type SupportedImageFormat } from './media-embed.ts'
import {
  renderCoverPageXml,
  renderInlineRunsXml,
  renderPageBreakXml,
  renderTableXml,
  renderTocXml,
  textTagXml,
} from './ooxml-blocks.ts'
import { XML_HEADER, escapeXml, escapeXmlAttr, getPresetStyleTokens } from './presets.ts'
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
    bodyParts.push(...renderCoverPageXml(opts.cover, tokens))
    stats.pageBreaks += 1
  }
  if (opts.includeToc) {
    const headings = opts.blocks.filter((b): b is MarkdownHeadingBlock => b.kind === 'heading')
    bodyParts.push(...renderTocXml(headings, opts.tocTitle ?? '目录'))
    stats.pageBreaks += 1
  }

  let docPrCounter = 1
  let diagramCounter = 0

  for (const block of opts.blocks) {
    switch (block.kind) {
      case 'heading': {
        stats.headings += 1
        const runsXml = renderInlineRunsXml(block.runs, tokens, opts.registerHyperlink)
        bodyParts.push(
          `<w:p><w:pPr><w:pStyle w:val="Heading${block.level}"/><w:outlineLvl w:val="${block.level - 1}"/><w:keepNext/></w:pPr>${runsXml}</w:p>`,
        )
        break
      }
      case 'paragraph': {
        stats.paragraphs += 1
        const runsXml = renderInlineRunsXml(block.runs, tokens, opts.registerHyperlink)
        bodyParts.push(`<w:p>${runsXml}</w:p>`)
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
        const numId = block.ordered ? '2' : '1'
        for (const item of block.items) {
          const runsXml = renderInlineRunsXml(item.runs, tokens, opts.registerHyperlink)
          bodyParts.push(
            `<w:p><w:pPr><w:numPr><w:ilvl w:val="${item.level}"/><w:numId w:val="${numId}"/></w:numPr><w:spacing w:after="60"/></w:pPr>${runsXml}</w:p>`,
          )
        }
        break
      }
      case 'blockquote': {
        stats.blockquotes += 1
        for (const paraRuns of block.paragraphs) {
          const runsXml = renderInlineRunsXml(paraRuns, tokens, opts.registerHyperlink)
          bodyParts.push(`<w:p><w:pPr><w:pStyle w:val="Quote"/></w:pPr>${runsXml}</w:p>`)
        }
        break
      }
      case 'code': {
        stats.codeBlocks += 1
        const codeLines = block.code.length > 0 ? block.code.split('\n') : ['']
        for (let idx = 0; idx < codeLines.length; idx += 1) {
          const before = idx === 0 ? '80' : '0'
          const after = idx === codeLines.length - 1 ? '120' : '0'
          bodyParts.push(
            `<w:p><w:pPr><w:pStyle w:val="CodeBlock"/><w:spacing w:before="${before}" w:after="${after}" w:line="240" w:lineRule="auto"/></w:pPr>` +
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
            `<w:p><w:pPr><w:pStyle w:val="Caption"/></w:pPr><w:r>${textTagXml(captionText)}</w:r></w:p>`,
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

  return { documentXml, stats }
}
