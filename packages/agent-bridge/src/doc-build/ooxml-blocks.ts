// OOXML Block Helpers: inline run rendering, cover page, native TOC field + preview,
// and CJK-aware styled GFM tables (`tblHeader`, `cantSplit`, zebra shading).
import { runsToPlainText } from './markdown-inline.ts'
import { escapeXml, escapeXmlAttr, rFontsXml, type PresetStyleTokens } from './presets.ts'
import type {
  DocBuildCover,
  InlineRun,
  MarkdownHeadingBlock,
  MarkdownTableBlock,
  TableAlign,
} from './types.ts'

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
  extraRPr = '',
): string {
  const out: string[] = []
  for (const run of runs) {
    if (run.kind === 'link') {
      const rId = registerHyperlink(run.url)
      const flags = [
        '<w:rStyle w:val="Hyperlink"/>',
        run.bold ? '<w:b/>' : '',
        run.italic ? '<w:i/>' : '',
        run.strike ? '<w:strike/>' : '',
        extraRPr,
      ].join('')
      out.push(
        `<w:hyperlink r:id="${escapeXmlAttr(rId)}"><w:r><w:rPr>${flags}</w:rPr>${textTagXml(run.text)}</w:r></w:hyperlink>`,
      )
      continue
    }

    const rPrParts: string[] = []
    if (run.code) {
      rPrParts.push(
        rFontsXml(tokens.codeAscii, tokens.codeEastAsia),
        `<w:shd w:val="clear" w:color="auto" w:fill="${tokens.codeFill}"/>`,
        `<w:color w:val="${tokens.headingColor}"/>`,
        '<w:sz w:val="19"/><w:szCs w:val="19"/>',
      )
    }
    if (run.bold) rPrParts.push('<w:b/><w:bCs/>')
    if (run.italic) rPrParts.push('<w:i/><w:iCs/>')
    if (run.strike) rPrParts.push('<w:strike/>')
    if (extraRPr) rPrParts.push(extraRPr)
    const rPrXml = rPrParts.length > 0 ? `<w:rPr>${rPrParts.join('')}</w:rPr>` : ''
    out.push(`<w:r>${rPrXml}${textTagXml(run.text)}</w:r>`)
  }
  return out.join('')
}

export function renderCoverPageXml(cover: DocBuildCover, tokens: PresetStyleTokens): string[] {
  const parts: string[] = [
    `<w:p><w:pPr><w:pBdr><w:bottom w:val="${tokens.preset === 'gov_formal' ? 'double' : 'single'}" w:sz="18" w:space="6" w:color="${tokens.accentColor}"/></w:pBdr><w:spacing w:before="200" w:after="1400"/></w:pPr></w:p>`,
  ]
  if (cover.documentNo) {
    parts.push(
      `<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:after="240"/></w:pPr>` +
        `<w:r><w:rPr><w:color w:val="${tokens.mutedColor}"/><w:sz w:val="22"/></w:rPr>${textTagXml(cover.documentNo)}</w:r></w:p>`,
    )
  }
  parts.push(
    `<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r>${textTagXml(cover.title ?? '未命名文档')}</w:r></w:p>`,
  )
  if (cover.subtitle) {
    parts.push(
      `<w:p><w:pPr><w:pStyle w:val="Subtitle"/></w:pPr><w:r>${textTagXml(cover.subtitle)}</w:r></w:p>`,
    )
  }
  parts.push('<w:p><w:pPr><w:spacing w:before="1600" w:after="200"/></w:pPr></w:p>')

  const metaRows: Array<[string, string]> = []
  if (cover.organization) metaRows.push(['编制单位', cover.organization])
  if (cover.author) metaRows.push(['编制作者', cover.author])
  if (cover.version) metaRows.push(['文档版本', cover.version])
  if (cover.date) metaRows.push(['编制日期', cover.date])

  for (const [label, value] of metaRows) {
    parts.push(
      `<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="60" w:after="60"/></w:pPr>` +
        `<w:r><w:rPr><w:b/><w:color w:val="${tokens.mutedColor}"/><w:sz w:val="22"/></w:rPr>${textTagXml(`${label}：`)}</w:r>` +
        `<w:r><w:rPr><w:color w:val="${tokens.textColor}"/><w:sz w:val="22"/></w:rPr>${textTagXml(value)}</w:r></w:p>`,
    )
  }

  parts.push(renderPageBreakXml())
  return parts
}

export function renderTocXml(
  headings: readonly MarkdownHeadingBlock[],
  tocTitle: string,
): string[] {
  const tocEntries = headings.filter((h) => h.level <= 3)
  const out: string[] = [
    `<w:p><w:pPr><w:pStyle w:val="TOCHeading"/></w:pPr><w:r>${textTagXml(tocTitle)}</w:r></w:p>`,
    `<w:p><w:pPr><w:pStyle w:val="TOC1"/></w:pPr>` +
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
    out.push(`<w:p><w:pPr><w:pStyle w:val="${styleId}"/></w:pPr><w:r>${textTagXml(h.text)}</w:r></w:p>`)
  }
  if (tocEntries.length > 0) out.push('<w:p><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>')
  out.push(renderPageBreakXml())
  return out
}

function estimateVisualWidth(text: string): number {
  let width = 0
  for (const ch of text) width += ch.charCodeAt(0) > 0x7f ? 2 : 1
  return Math.max(4, Math.min(48, width))
}

function computeTableColWidthsTwips(table: MarkdownTableBlock, contentWidthTwips: number): number[] {
  const colCount = Math.max(1, table.headers.length)
  const weights = new Array<number>(colCount).fill(6)
  for (let c = 0; c < colCount; c += 1) {
    weights[c] = Math.max(weights[c]!, estimateVisualWidth(runsToPlainText(table.headers[c] ?? [])))
  }
  for (const row of table.rows.slice(0, 40)) {
    for (let c = 0; c < colCount; c += 1) {
      const cellLen = estimateVisualWidth(runsToPlainText(row[c] ?? []))
      weights[c] = Math.max(weights[c]!, Math.round(cellLen * 0.9))
    }
  }
  const sum = weights.reduce((a, b) => a + b, 0) || colCount
  const minW = Math.floor((contentWidthTwips * 0.1) / Math.max(1, colCount > 6 ? 1.5 : 1))
  const widths = weights.map((w) => Math.max(minW, Math.round((w / sum) * contentWidthTwips)))
  const diff = contentWidthTwips - widths.reduce((a, b) => a + b, 0)
  widths[widths.length - 1] = Math.max(minW, widths[widths.length - 1]! + diff)
  return widths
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
  const colWidths = computeTableColWidthsTwips(table, contentWidthTwips)
  const bColor = tokens.tableBorderColor
  const topBotSz = tokens.preset === 'gov_formal' ? '12' : '6'
  const gridCols = colWidths.map((w) => `<w:gridCol w:w="${w}"/>`).join('')
  const headerRPr = `<w:b/><w:bCs/><w:color w:val="${tokens.tableHeaderText}"/>`
  const vBorder = tokens.preset === 'clean_modern' ? 'none' : 'single'

  const renderRow = (cells: readonly InlineRun[][], isHeader: boolean, rowIndex: number): string => {
    const fill = isHeader
      ? tokens.tableHeaderFill
      : rowIndex % 2 === 1
        ? tokens.tableZebraFill
        : 'FFFFFF'
    const trPr = isHeader ? '<w:trPr><w:tblHeader/><w:cantSplit/></w:trPr>' : '<w:trPr><w:cantSplit/></w:trPr>'
    const cellXmls = colWidths.map((w, c) => {
      const jc = alignToJc(table.alignments[c])
      const innerRuns = renderInlineRunsXml(cells[c] ?? [], tokens, registerHyperlink, isHeader ? headerRPr : '')
      return (
        `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/><w:shd w:val="clear" w:color="auto" w:fill="${fill}"/><w:vAlign w:val="center"/></w:tcPr>` +
        `<w:p><w:pPr><w:jc w:val="${jc}"/><w:spacing w:before="40" w:after="40" w:line="240" w:lineRule="auto"/></w:pPr>${innerRuns}</w:p></w:tc>`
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
    `<w:tblCellMar><w:top w:w="90" w:type="dxa"/><w:left w:w="130" w:type="dxa"/><w:bottom w:w="90" w:type="dxa"/><w:right w:w="130" w:type="dxa"/></w:tblCellMar>` +
    `</w:tblPr><w:tblGrid>${gridCols}</w:tblGrid>${rowsXml}</w:tbl>`
  )
}
