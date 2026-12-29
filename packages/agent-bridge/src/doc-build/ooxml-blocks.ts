// OOXML Block Helpers: inline run rendering (with real `<w:br/>` breaks), native TOC field +
// preview, and CJK-proportioned styled GFM tables (`tblHeader`, `cantSplit`, zebra shading).
import { escapeXml, escapeXmlAttr, rFontsXml, type PresetStyleTokens } from './presets.ts'
import { computeTableColWidthsTwips, getTableCellMarginHorizontalTwips } from './table-layout.ts'
import type { InlineRun, MarkdownHeadingBlock, MarkdownTableBlock, TableAlign } from './types.ts'

export interface InlineRunRenderOverride {
  bold?: boolean
  italic?: boolean
  color?: string
  sizeHalfPt?: number
  fontAscii?: string
  fontEastAsia?: string
}

export function textTagXml(text: string): string {
  const needsPreserve = /^\s|\s$|\s{2,}/.test(text)
  const attr = needsPreserve ? ' xml:space="preserve"' : ''
  return `<w:t${attr}>${escapeXml(text)}</w:t>`
}

export function renderPageBreakXml(): string {
  return '<w:p><w:r><w:br w:type="page"/></w:r></w:p>'
}

export function renderInlineRunsXml(
  runs: readonly InlineRun[],
  tokens: PresetStyleTokens,
  registerHyperlink: (url: string) => string,
  override?: InlineRunRenderOverride | string,
): string {
  const rawExtra = typeof override === 'string' ? override : ''
  const ov: InlineRunRenderOverride | undefined = typeof override === 'object' ? override : undefined
  const out: string[] = []

  for (const run of runs) {
    if (run.kind === 'break') {
      out.push('<w:r><w:br/></w:r>')
      continue
    }

    if (run.kind === 'link') {
      const rPrParts: string[] = ['<w:rStyle w:val="Hyperlink"/>']
      if (ov?.fontAscii && ov?.fontEastAsia) rPrParts.push(rFontsXml(ov.fontAscii, ov.fontEastAsia))
      if (run.bold || ov?.bold) rPrParts.push('<w:b/><w:bCs/>')
      if (run.italic || ov?.italic) rPrParts.push('<w:i/><w:iCs/>')
      if (run.strike) rPrParts.push('<w:strike/>')
      if (ov?.sizeHalfPt) rPrParts.push(`<w:sz w:val="${ov.sizeHalfPt}"/><w:szCs w:val="${ov.sizeHalfPt}"/>`)
      if (rawExtra) rPrParts.push(rawExtra)
      const linkAttr = run.url.startsWith('#')
        ? `w:anchor="${escapeXmlAttr(run.url.slice(1))}"`
        : `r:id="${escapeXmlAttr(registerHyperlink(run.url))}"`
      out.push(
        `<w:hyperlink ${linkAttr}><w:r><w:rPr>${rPrParts.join('')}</w:rPr>${textTagXml(run.text)}</w:r></w:hyperlink>`,
      )
      continue
    }

    // Strict ECMA-376 CT_RPr element order: rFonts -> b/bCs -> i/iCs -> strike -> color -> sz/szCs -> shd
    const rPrParts: string[] = []
    if (run.code) {
      rPrParts.push(rFontsXml(tokens.codeAscii, tokens.codeEastAsia))
    } else if (ov?.fontAscii && ov?.fontEastAsia) {
      rPrParts.push(rFontsXml(ov.fontAscii, ov.fontEastAsia))
    }
    if (run.bold || ov?.bold) rPrParts.push('<w:b/><w:bCs/>')
    if (run.italic || ov?.italic) rPrParts.push('<w:i/><w:iCs/>')
    if (run.strike) rPrParts.push('<w:strike/>')
    if (run.code) {
      rPrParts.push(`<w:color w:val="${tokens.headingColor}"/>`)
    } else if (ov?.color) {
      rPrParts.push(`<w:color w:val="${ov.color}"/>`)
    }
    if (run.code) {
      rPrParts.push('<w:sz w:val="19"/><w:szCs w:val="19"/>')
    } else if (ov?.sizeHalfPt) {
      rPrParts.push(`<w:sz w:val="${ov.sizeHalfPt}"/><w:szCs w:val="${ov.sizeHalfPt}"/>`)
    }
    if (run.code) {
      rPrParts.push(`<w:shd w:val="clear" w:color="auto" w:fill="${tokens.codeFill}"/>`)
    }
    if (rawExtra) rPrParts.push(rawExtra)

    const rPrXml = rPrParts.length > 0 ? `<w:rPr>${rPrParts.join('')}</w:rPr>` : ''
    out.push(`<w:r>${rPrXml}${textTagXml(run.text)}</w:r>`)
  }
  return out.join('')
}

export function renderTocXml(
  headings: readonly MarkdownHeadingBlock[],
  tocTitle: string,
): string[] {
  const tocEntries = headings.filter((h) => h.level <= 3)
  const out: string[] = [
    `<w:p><w:pPr><w:pStyle w:val="TOCHeading"/><w:keepNext/><w:keepLines/><w:widowControl/></w:pPr><w:r>${textTagXml(tocTitle)}</w:r></w:p>`,
    `<w:p><w:pPr><w:pStyle w:val="TOC1"/><w:keepLines/><w:widowControl/></w:pPr>` +
      `<w:r><w:fldChar w:fldCharType="begin"/></w:r>` +
      `<w:r><w:instrText xml:space="preserve"> TOC \\o "1-3" \\h \\z \\u </w:instrText></w:r>` +
      `<w:r><w:fldChar w:fldCharType="separate"/></w:r>` +
      (tocEntries.length === 0
        ? `<w:r><w:t>（更新域后生成目录）</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`
        : `<w:r>${textTagXml(tocEntries[0]!.text)}</w:r></w:p>`),
  ]

  for (let i = 1; i < tocEntries.length; i += 1) {
    const h = tocEntries[i]!
    const styleId = h.level === 1 ? 'TOC1' : h.level === 2 ? 'TOC2' : 'TOC3'
    out.push(
      `<w:p><w:pPr><w:pStyle w:val="${styleId}"/><w:keepLines/><w:widowControl/></w:pPr><w:r>${textTagXml(h.text)}</w:r></w:p>`,
    )
  }
  if (tocEntries.length > 0) out.push('<w:p><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>')
  out.push(renderPageBreakXml())
  return out
}

function alignToJc(align: TableAlign | undefined): string {
  if (align === 'center') return 'center'
  if (align === 'right') return 'right'
  return 'left'
}

export function renderTableXml(
  table: MarkdownTableBlock,
  tokens: PresetStyleTokens,
  contentWidthTwips: number,
  registerHyperlink: (url: string) => string,
): string {
  const tableFontHalfPt = tokens.preset === 'gov_formal' ? 21 : 20
  const colWidths = computeTableColWidthsTwips(table, contentWidthTwips, tableFontHalfPt)
  const cellMarginH = getTableCellMarginHorizontalTwips(colWidths.length)
  const bColor = tokens.tableBorderColor
  const topBotSz = tokens.preset === 'gov_formal' ? '12' : '6'
  const gridCols = colWidths.map((w) => `<w:gridCol w:w="${w}"/>`).join('')
  const headerOverride: InlineRunRenderOverride = {
    bold: true,
    color: tokens.tableHeaderText,
    sizeHalfPt: tableFontHalfPt,
    fontAscii: tokens.headingAscii,
    fontEastAsia: tokens.headingEastAsia,
  }
  const bodyOverride: InlineRunRenderOverride = { sizeHalfPt: tableFontHalfPt }
  const vBorder = tokens.preset === 'clean_modern' ? 'none' : 'single'
  const headerBottomSz = tokens.preset === 'gov_formal' ? '8' : '10'

  const renderRow = (cells: readonly InlineRun[][], isHeader: boolean, rowIndex: number): string => {
    const fill = isHeader
      ? tokens.tableHeaderFill
      : rowIndex % 2 === 1
        ? tokens.tableZebraFill
        : 'FFFFFF'
    const trPr = isHeader
      ? '<w:trPr><w:tblHeader/><w:cantSplit/></w:trPr>'
      : '<w:trPr><w:cantSplit/></w:trPr>'
    const cellXmls = colWidths.map((w, c) => {
      const jc = alignToJc(table.alignments[c])
      const innerRuns = renderInlineRunsXml(
        cells[c] ?? [],
        tokens,
        registerHyperlink,
        isHeader ? headerOverride : bodyOverride,
      )
      const tcBorders = isHeader
        ? `<w:tcBorders><w:bottom w:val="single" w:sz="${headerBottomSz}" w:space="0" w:color="${tokens.tableHeaderBottomBorder}"/></w:tcBorders>`
        : ''
      const keepLines = isHeader ? '<w:keepLines/>' : ''
      return (
        `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/>${tcBorders}<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/><w:vAlign w:val="center"/></w:tcPr>` +
        `<w:p><w:pPr>${keepLines}<w:widowControl/><w:spacing w:before="45" w:after="45" w:line="240" w:lineRule="auto"/><w:jc w:val="${jc}"/></w:pPr>${innerRuns}</w:p></w:tc>`
      )
    })
    return `<w:tr>${trPr}${cellXmls.join('')}</w:tr>`
  }

  const rowsXml = [
    renderRow(table.headers, true, 0),
    ...table.rows.map((r, idx) => renderRow(r, false, idx)),
  ].join('')

  return (
    `<w:tbl><w:tblPr><w:tblW w:w="${contentWidthTwips}" w:type="dxa"/><w:tblLayout w:type="fixed"/>` +
    `<w:tblBorders>` +
    `<w:top w:val="single" w:sz="${topBotSz}" w:space="0" w:color="${bColor}"/>` +
    `<w:left w:val="${vBorder}" w:sz="4" w:space="0" w:color="${bColor}"/>` +
    `<w:bottom w:val="single" w:sz="${topBotSz}" w:space="0" w:color="${bColor}"/>` +
    `<w:right w:val="${vBorder}" w:sz="4" w:space="0" w:color="${bColor}"/>` +
    `<w:insideH w:val="single" w:sz="4" w:space="0" w:color="${bColor}"/>` +
    `<w:insideV w:val="${vBorder}" w:sz="4" w:space="0" w:color="${bColor}"/>` +
    `</w:tblBorders>` +
    `<w:tblCellMar><w:top w:w="100" w:type="dxa"/><w:left w:w="${cellMarginH}" w:type="dxa"/><w:bottom w:w="100" w:type="dxa"/><w:right w:w="${cellMarginH}" w:type="dxa"/></w:tblCellMar>` +
    `</w:tblPr><w:tblGrid>${gridCols}</w:tblGrid>${rowsXml}</w:tbl>`
  )
}
