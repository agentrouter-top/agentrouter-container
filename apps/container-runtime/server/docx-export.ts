// Deterministic, zero-dependency-binary Markdown-to-DOCX exporter for Business Container deliverables.
// Generates publication-grade A4 Microsoft Word (.docx) files with Chinese-safe typography,
// isolated formal cover page (titlePage: true), proportional DXA table column widths,
// chapter pagination, styled GFM tables, and running page numbers for Word, WPS, and LibreOffice.

import path from 'node:path'
import { Lexer, marked, type Token, type Tokens } from 'marked'
import {
  AlignmentType,
  BorderStyle,
  Document,
  Footer,
  Header,
  HeadingLevel,
  PageNumber,
  Packer,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableLayoutType,
  TableRow,
  TextRun,
  UnderlineType,
  WidthType,
  type IParagraphOptions,
  type IRunOptions,
} from 'docx'

const FONT_BODY = {
  name: 'Microsoft YaHei',
  eastAsia: 'Microsoft YaHei',
  ascii: 'Calibri',
  hAnsi: 'Calibri',
  cs: 'Calibri',
} as const

const FONT_CODE = {
  name: 'Consolas',
  eastAsia: 'Microsoft YaHei',
  ascii: 'Consolas',
  hAnsi: 'Consolas',
  cs: 'Consolas',
} as const

const COLORS = {
  ink: '151320',
  plum: '2B2542',
  indigo: '5B4D96',
  muted: '746F83',
  faint: '9A96A7',
  border: 'B8B0CE',
  borderSoft: 'D8D2E8',
  tableHeaderBg: 'EFEBF7',
  tableZebraBg: 'FAF9FC',
  quoteBg: 'F6F5F9',
  codeBg: 'F3F0FA',
} as const

// A4 dimensions in twips (1 mm = 56.6929 twips): 210mm x 297mm
const A4_WIDTH_TWIPS = 11906
const A4_HEIGHT_TWIPS = 16838
const PAGE_MARGIN_TWIPS = 1440 // 1 inch (~2.54cm)
export const CONTENT_WIDTH_TWIPS = A4_WIDTH_TWIPS - 2 * PAGE_MARGIN_TWIPS // 9026 twips

export interface MarkdownDocxOptions {
  markdown: string
  title?: string
  version?: string | null
  generatedAt?: Date
  subtitle?: string
}

interface CoverMetadata {
  title?: string
  subtitle?: string
  docType?: string
  copyType?: string
  classification?: string
  fields: Array<{ label: string; value: string }>
  footerFields: Array<{ label: string; value: string }>
}

export function isDocxFile(filename: string, mimeType = ''): boolean {
  const ext = path.extname(filename).toLowerCase()
  if (ext === '.docx') return true
  const mime = mimeType.toLowerCase()
  return (
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    mime.includes('wordprocessingml')
  )
}

export function isMarkdownOrTextFile(filename: string, mimeType = ''): boolean {
  const ext = path.extname(filename).toLowerCase()
  if (ext === '.md' || ext === '.markdown' || ext === '.txt') return true
  const mime = mimeType.toLowerCase().split(';')[0]?.trim() ?? ''
  return mime === 'text/markdown' || mime === 'text/x-markdown' || mime === 'text/plain'
}

export function buildExportDocxFilename(originalFilename: string): string {
  const cleaned = path.posix.basename(originalFilename.replace(/\\/g, '/')).trim() || 'document'
  if (/\.docx$/i.test(cleaned)) return cleaned
  const stripped = cleaned.replace(/\.(md|markdown|txt)$/i, '')
  return `${stripped || 'document'}.docx`
}

export function extractMarkdownTitle(markdown: string, fallbackFilename: string): string {
  const normalized = markdown.replace(/^\uFEFF/, '')
  const coverMatch = normalized.match(/<!--\s*cover:start\s*-->([\s\S]*?)<!--\s*cover:end\s*-->/i)
  if (coverMatch?.[1]) {
    const cover = parseCoverContent(coverMatch[1])
    const projectField = cover.fields.find((f) => f.label.includes('项目名称'))
    if (cover.title) return cover.title
    if (projectField?.value && !/^\[待替换/.test(projectField.value)) {
      return projectField.value
    }
  }

  const lines = normalized.split(/\r?\n/)
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || /^<!--[\s\S]*?-->$/.test(line)) continue
    const h1 = line.match(/^#\s+(.+?)\s*#*$/)
    if (h1 && h1[1]) {
      return stripInlineMarkdown(h1[1]).trim()
    }
    break
  }
  const base = path.posix.basename(fallbackFilename.replace(/\\/g, '/')).replace(/\.[^.]+$/, '')
  return base || '项目交付文档'
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
    .replace(/(\*\*|__|~~|\*|_)(.*?)\1/g, '$2')
    .replace(/`([^`]+)`/g, '$1')
}

function formatIsoDate(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function pushInlineTokensToRuns(
  tokens: Token[],
  runs: TextRun[],
  baseStyle: Partial<IRunOptions>,
): void {
  const pushPlain = (str: string, styleOverride: Partial<IRunOptions> = {}) => {
    if (!str) return
    runs.push(
      new TextRun({
        text: str,
        font: FONT_BODY,
        size: 21, // 10.5pt
        color: COLORS.plum,
        ...baseStyle,
        ...styleOverride,
      }),
    )
  }

  for (const token of tokens) {
    switch (token.type) {
      case 'codespan': {
        const t = token as Tokens.Codespan
        runs.push(
          new TextRun({
            text: t.text,
            font: FONT_CODE,
            size: 19,
            color: COLORS.indigo,
            shading: {
              type: ShadingType.CLEAR,
              fill: COLORS.codeBg,
            },
            ...baseStyle,
          }),
        )
        break
      }
      case 'link': {
        const t = token as Tokens.Link
        const linkStyle: Partial<IRunOptions> = {
          color: COLORS.indigo,
          underline: { type: UnderlineType.SINGLE, color: COLORS.indigo },
          ...baseStyle,
        }
        if (Array.isArray(t.tokens) && t.tokens.length > 0) {
          pushInlineTokensToRuns(t.tokens, runs, linkStyle)
        } else {
          pushPlain(t.text || t.href, linkStyle)
        }
        break
      }
      case 'strong': {
        const t = token as Tokens.Strong
        const boldStyle: Partial<IRunOptions> = { color: COLORS.ink, ...baseStyle, bold: true }
        if (Array.isArray(t.tokens) && t.tokens.length > 0) {
          pushInlineTokensToRuns(t.tokens, runs, boldStyle)
        } else {
          pushPlain(t.text, boldStyle)
        }
        break
      }
      case 'em': {
        const t = token as Tokens.Em
        const emStyle: Partial<IRunOptions> = { ...baseStyle, italics: true }
        if (Array.isArray(t.tokens) && t.tokens.length > 0) {
          pushInlineTokensToRuns(t.tokens, runs, emStyle)
        } else {
          pushPlain(t.text, emStyle)
        }
        break
      }
      case 'del': {
        const t = token as Tokens.Del
        const delStyle: Partial<IRunOptions> = { color: COLORS.muted, ...baseStyle, strike: true }
        if (Array.isArray(t.tokens) && t.tokens.length > 0) {
          pushInlineTokensToRuns(t.tokens, runs, delStyle)
        } else {
          pushPlain(t.text, delStyle)
        }
        break
      }
      case 'br': {
        runs.push(new TextRun({ break: 1 }))
        break
      }
      case 'escape': {
        const t = token as Tokens.Escape
        pushPlain(t.text)
        break
      }
      case 'image': {
        const t = token as Tokens.Image
        pushPlain(`[${t.text || '图片'}]`)
        break
      }
      case 'html': {
        const t = token as Tokens.HTML
        pushPlain(t.raw || t.text)
        break
      }
      case 'text': {
        const t = token as Tokens.Text
        if (Array.isArray(t.tokens) && t.tokens.length > 0) {
          pushInlineTokensToRuns(t.tokens, runs, baseStyle)
        } else {
          pushPlain(t.text)
        }
        break
      }
      default: {
        const raw = 'raw' in token && typeof token.raw === 'string' ? token.raw : ''
        if (raw) pushPlain(raw)
        break
      }
    }
  }
}

function parseInlineRuns(
  text: string,
  baseStyle: Partial<IRunOptions> = {},
): TextRun[] {
  const runs: TextRun[] = []
  if (!text) return runs
  const inlineTokens = Lexer.lexInline(text, { gfm: true, breaks: false })
  pushInlineTokensToRuns(inlineTokens, runs, baseStyle)
  return runs
}

function mapMarkedAlign(
  align: 'center' | 'left' | 'right' | null,
): (typeof AlignmentType)[keyof typeof AlignmentType] {
  if (align === 'center') return AlignmentType.CENTER
  if (align === 'right') return AlignmentType.RIGHT
  return AlignmentType.LEFT
}

function visualTextLength(raw: string): number {
  const clean = stripInlineMarkdown(raw).trim()
  let len = 0
  for (const ch of clean) {
    len += ch.charCodeAt(0) > 127 ? 1.8 : 1
  }
  return len
}

export function computeProportionalColumnWidths(
  headerCells: string[],
  bodyRows: string[][],
  colCount: number,
  totalWidthTwips = CONTENT_WIDTH_TWIPS,
): number[] {
  if (colCount <= 1) return [totalWidthTwips]

  const sampleRows = bodyRows.slice(0, 14)
  const weights: number[] = []

  for (let c = 0; c < colCount; c += 1) {
    const header = stripInlineMarkdown(headerCells[c] ?? '').trim()
    const cellLens = sampleRows.map((r) => visualTextLength(r[c] ?? ''))
    const avgLen =
      cellLens.length > 0 ? cellLens.reduce((a, b) => a + b, 0) / cellLens.length : visualTextLength(header)
    const maxLen = Math.max(visualTextLength(header), ...cellLens, 4)

    let weight = 1.6
    if (
      /^(序号|编号|条款号|评分条款编号|自评得分|得分|分值|人数|数量|单位|版本|复核状态|密级)$/.test(header) ||
      maxLen <= 10
    ) {
      weight = 1.0
    } else if (
      /偏离状态|响应时限|到场时限|恢复目标|频次|时间周期|周期|权属|验收阶段|评审维度|章节定位|佐证材料|责任主体|责任归口/.test(
        header,
      ) ||
      avgLen <= 18
    ) {
      weight = 1.4
    } else if (
      /招标文件要求|投标文件响应|招标评分细则摘要|我方响应方案要点|偏离说明|核心职责|核心技术规格|验收与观察期|应急处置|核验依据|证据底稿/.test(
        header,
      ) ||
      avgLen >= 34
    ) {
      weight = 2.75
    } else if (avgLen >= 22) {
      weight = 2.1
    }

    weights.push(weight)
  }

  const weightSum = weights.reduce((a, b) => a + b, 0) || colCount
  const minColWidth = Math.min(
    Math.floor(totalWidthTwips / colCount),
    Math.max(780, Math.floor(totalWidthTwips * 0.095)),
  )
  const maxColWidth = Math.floor(totalWidthTwips * 0.44)

  const widths = weights.map((w) =>
    Math.max(minColWidth, Math.min(maxColWidth, Math.round((w / weightSum) * totalWidthTwips))),
  )

  // Re-normalize to hit totalWidthTwips strictly
  let currentSum = widths.reduce((a, b) => a + b, 0)
  if (currentSum !== totalWidthTwips) {
    let diff = totalWidthTwips - currentSum
    // Distribute difference across flexible columns (preferring widest when positive, widest>min when negative)
    const order = widths
      .map((val, idx) => ({ val, idx }))
      .sort((a, b) => b.val - a.val)
    let guard = 0
    while (diff !== 0 && guard < 1000) {
      let changed = false
      for (const item of order) {
        if (diff === 0) break
        if (diff > 0 && widths[item.idx]! < maxColWidth + 400) {
          widths[item.idx] = widths[item.idx]! + 1
          diff -= 1
          changed = true
        } else if (diff < 0 && widths[item.idx]! > minColWidth) {
          widths[item.idx] = widths[item.idx]! - 1
          diff += 1
          changed = true
        }
      }
      if (!changed) {
        widths[order[0]!.idx] = widths[order[0]!.idx]! + diff
        diff = 0
      }
      guard += 1
    }
  }

  return widths
}

function buildDocxTable(
  headerCells: string[],
  bodyRows: string[][],
  alignments: Array<(typeof AlignmentType)[keyof typeof AlignmentType]>,
): Table {
  const colCount = Math.max(
    headerCells.length,
    ...bodyRows.map((r) => r.length),
    1,
  )
  const colWidths = computeProportionalColumnWidths(headerCells, bodyRows, colCount, CONTENT_WIDTH_TWIPS)

  const cellBorders = {
    top: { style: BorderStyle.SINGLE, size: 6, color: COLORS.border },
    bottom: { style: BorderStyle.SINGLE, size: 6, color: COLORS.border },
    left: { style: BorderStyle.SINGLE, size: 4, color: COLORS.borderSoft },
    right: { style: BorderStyle.SINGLE, size: 4, color: COLORS.borderSoft },
  }

  const makeRow = (cells: string[], isHeader: boolean, rowIdx: number): TableRow => {
    const padded: string[] = []
    for (let c = 0; c < colCount; c += 1) {
      padded.push(cells[c] ?? '')
    }

    return new TableRow({
      tableHeader: isHeader,
      cantSplit: true,
      children: padded.map((cellText, colIdx) => {
        const fill = isHeader
          ? COLORS.tableHeaderBg
          : rowIdx % 2 === 1
            ? COLORS.tableZebraBg
            : 'FFFFFF'
        const cellWidth = colWidths[colIdx]!
        return new TableCell({
          width: { size: cellWidth, type: WidthType.DXA },
          borders: cellBorders,
          shading: {
            type: ShadingType.CLEAR,
            fill,
          },
          margins: {
            top: 95,
            bottom: 95,
            left: 120,
            right: 120,
          },
          children: [
            new Paragraph({
              alignment: alignments[colIdx] ?? AlignmentType.LEFT,
              spacing: { before: 0, after: 0, line: 290 },
              children: parseInlineRuns(cellText, {
                size: isHeader ? 19 : 18,
                bold: isHeader ? true : undefined,
                color: isHeader ? COLORS.ink : COLORS.plum,
              }),
            }),
          ],
        })
      }),
    })
  }

  const rows: TableRow[] = [makeRow(headerCells, true, 0)]
  bodyRows.forEach((row, idx) => {
    rows.push(makeRow(row, false, idx))
  })

  return new Table({
    width: { size: CONTENT_WIDTH_TWIPS, type: WidthType.DXA },
    columnWidths: colWidths,
    layout: TableLayoutType.FIXED,
    borders: {
      top: { style: BorderStyle.SINGLE, size: 6, color: COLORS.border },
      bottom: { style: BorderStyle.SINGLE, size: 6, color: COLORS.border },
      left: { style: BorderStyle.SINGLE, size: 4, color: COLORS.borderSoft },
      right: { style: BorderStyle.SINGLE, size: 4, color: COLORS.borderSoft },
      insideHorizontal: { style: BorderStyle.SINGLE, size: 4, color: COLORS.borderSoft },
      insideVertical: { style: BorderStyle.SINGLE, size: 4, color: COLORS.borderSoft },
    },
    rows,
  })
}

function isTopLevelChapterHeading(cleanText: string): boolean {
  return /^第\s*[0-9一二三四五六七八九十百]+\s*[章篇]/.test(cleanText)
}

function isTocHeading(cleanText: string): boolean {
  const compact = cleanText.replace(/\s+/g, '')
  return compact === '目录' || compact === '目录清单'
}

function buildHeadingParagraph(
  level: 1 | 2 | 3 | 4,
  rawText: string,
  pageBreakBefore = false,
): Paragraph {
  const cleanText = rawText.replace(/\s+#+\s*$/, '').trim()
  const configMap = {
    1: {
      heading: HeadingLevel.HEADING_1,
      size: 32, // 16pt
      color: COLORS.ink,
      before: 320,
      after: 160,
      borderBottom: { style: BorderStyle.SINGLE, size: 8, color: COLORS.borderSoft, space: 6 },
    },
    2: {
      heading: HeadingLevel.HEADING_2,
      size: 27, // 13.5pt
      color: COLORS.plum,
      before: 260,
      after: 110,
      borderBottom: undefined,
    },
    3: {
      heading: HeadingLevel.HEADING_3,
      size: 23, // 11.5pt
      color: COLORS.indigo,
      before: 200,
      after: 80,
      borderBottom: undefined,
    },
    4: {
      heading: HeadingLevel.HEADING_4,
      size: 21, // 10.5pt
      color: COLORS.plum,
      before: 160,
      after: 60,
      borderBottom: undefined,
    },
  } as const

  const cfg = configMap[level]
  const shouldBreak = pageBreakBefore || (level === 1 && isTopLevelChapterHeading(stripInlineMarkdown(cleanText)))

  const opts: IParagraphOptions = {
    heading: cfg.heading,
    keepNext: true,
    ...(shouldBreak ? { pageBreakBefore: true } : {}),
    spacing: { before: shouldBreak ? 80 : cfg.before, after: cfg.after, line: 320 },
    ...(cfg.borderBottom ? { border: { bottom: cfg.borderBottom } } : {}),
    children: parseInlineRuns(cleanText, {
      size: cfg.size,
      bold: true,
      color: cfg.color,
    }),
  }
  return new Paragraph(opts)
}

function parseCoverContent(rawCoverBlock: string): CoverMetadata {
  const fields: Array<{ label: string; value: string }> = []
  const footerFields: Array<{ label: string; value: string }> = []
  let title: string | undefined
  let subtitle: string | undefined
  let docType: string | undefined
  let copyType: string | undefined
  let classification: string | undefined

  const pushPair = (rawLabel: string, rawVal: string) => {
    const label = stripInlineMarkdown(rawLabel).replace(/[：:]\s*$/, '').trim()
    const value = stripInlineMarkdown(rawVal).trim()
    if (!label || !value) return
    if (/^(字段|项目|参数|属性)$/i.test(label) && /^(内容|信息|填写值|值|说明)$/i.test(value)) return

    if (/文件类型/.test(label)) {
      docType = value
    } else if (/正本.*副本|正副本/.test(label)) {
      copyType = value
    } else if (/密级/.test(label)) {
      classification = value
    } else if (/投标人全称|编制单位|法定代表人|授权委托人|编制日期/.test(label)) {
      footerFields.push({ label, value })
      return
    }
    fields.push({ label, value })
  }

  const tokens = marked.lexer(rawCoverBlock, { gfm: true, breaks: false })
  const handleKvText = (text: string) => {
    for (const ln of text.split('\n')) {
      const cleaned = ln.trim()
      if (!cleaned) continue
      const kv = cleaned.match(/^(?:[-*+]\s+)?(?:\*\*|__)?([^：:*_\n]{2,32})(?:\*\*|__)?\s*[：:]\s*(.+)$/)
      if (kv?.[1] && kv?.[2]) pushPair(kv[1], kv[2])
    }
  }
  for (const token of tokens) {
    if (token.type === 'heading') {
      const h = token as Tokens.Heading
      if (h.depth === 1) title = stripInlineMarkdown(h.text).trim()
      else if (h.depth === 2) subtitle = stripInlineMarkdown(h.text).trim()
    } else if (token.type === 'table') {
      const t = token as Tokens.Table
      if (t.header.length >= 2) pushPair(t.header[0]?.text ?? '', t.header[1]?.text ?? '')
      for (const row of t.rows) {
        if (row.length >= 2) pushPair(row[0]?.text ?? '', row[1]?.text ?? '')
      }
    } else if (token.type === 'list') {
      for (const item of (token as Tokens.List).items) handleKvText(item.text)
    } else if (token.type === 'paragraph' || token.type === 'text') {
      handleKvText('text' in token && typeof token.text === 'string' ? token.text : '')
    }
  }

  return {
    title,
    subtitle,
    docType,
    copyType,
    classification,
    fields,
    footerFields,
  }
}

function buildFormalCoverBlock(options: {
  cover: CoverMetadata
  fallbackTitle: string
  version?: string | null
  generatedAt: Date
}): Array<Paragraph | Table> {
  const elements: Array<Paragraph | Table> = []
  const displayTitle = options.cover.title || options.fallbackTitle

  // Top badge row (document type + copy status + classification)
  const badgeParts = [
    options.cover.docType || '投标技术与商务响应文件',
    options.cover.copyType || null,
    options.cover.classification ? `密级：${options.cover.classification}` : null,
  ].filter(Boolean)

  elements.push(
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { before: 480, after: 200, line: 320 },
      border: {
        bottom: { style: BorderStyle.SINGLE, size: 12, color: COLORS.indigo, space: 10 },
      },
      children: [
        new TextRun({
          text: badgeParts.join('   ·   '),
          font: FONT_BODY,
          size: 22, // 11pt
          bold: true,
          color: COLORS.indigo,
        }),
      ],
    }),
  )

  // Main 24pt bold title
  elements.push(
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { before: 840, after: 220, line: 440 },
      children: [
        new TextRun({
          text: displayTitle,
          font: FONT_BODY,
          size: 48, // 24pt
          bold: true,
          color: COLORS.ink,
        }),
      ],
    }),
  )

  // Subtitle / version summary
  const subParts = [
    options.cover.subtitle || null,
    options.version ? `文档版本：${options.version}` : null,
    `导出日期：${formatIsoDate(options.generatedAt)}`,
  ].filter(Boolean)

  elements.push(
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { before: 0, after: 720, line: 300 },
      children: [
        new TextRun({
          text: subParts.join('   |   '),
          font: FONT_BODY,
          size: 20,
          color: COLORS.muted,
        }),
      ],
    }),
  )

  // Clean structured cover metadata table
  const metaRows = options.cover.fields.filter(
    (f) => !/^(文件类型|正本.*副本|密级)/.test(f.label),
  )
  const tableRows = metaRows.length > 0 ? metaRows : options.cover.fields
  if (tableRows.length > 0) {
    const coverWidths = [2800, CONTENT_WIDTH_TWIPS - 2800] // 2800 + 6226 = 9026
    const softBorders = {
      top: { style: BorderStyle.SINGLE, size: 4, color: COLORS.borderSoft },
      bottom: { style: BorderStyle.SINGLE, size: 4, color: COLORS.borderSoft },
      left: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
      right: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
    }
    elements.push(
      new Table({
        width: { size: CONTENT_WIDTH_TWIPS, type: WidthType.DXA },
        columnWidths: coverWidths,
        layout: TableLayoutType.FIXED,
        borders: {
          top: { style: BorderStyle.SINGLE, size: 4, color: COLORS.borderSoft },
          bottom: { style: BorderStyle.SINGLE, size: 4, color: COLORS.borderSoft },
          left: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
          right: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
          insideHorizontal: { style: BorderStyle.SINGLE, size: 4, color: COLORS.borderSoft },
          insideVertical: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
        },
        rows: tableRows.map(
          (item, rowIdx) =>
            new TableRow({
              cantSplit: true,
              children: [
                new TableCell({
                  width: { size: coverWidths[0]!, type: WidthType.DXA },
                  borders: softBorders,
                  shading: {
                    type: ShadingType.CLEAR,
                    fill: rowIdx % 2 === 0 ? COLORS.tableZebraBg : 'FFFFFF',
                  },
                  margins: { top: 120, bottom: 120, left: 160, right: 120 },
                  children: [
                    new Paragraph({
                      spacing: { before: 0, after: 0, line: 300 },
                      children: [
                        new TextRun({
                          text: item.label,
                          font: FONT_BODY,
                          size: 21,
                          bold: true,
                          color: COLORS.ink,
                        }),
                      ],
                    }),
                  ],
                }),
                new TableCell({
                  width: { size: coverWidths[1]!, type: WidthType.DXA },
                  borders: softBorders,
                  shading: {
                    type: ShadingType.CLEAR,
                    fill: rowIdx % 2 === 0 ? COLORS.tableZebraBg : 'FFFFFF',
                  },
                  margins: { top: 120, bottom: 120, left: 140, right: 160 },
                  children: [
                    new Paragraph({
                      spacing: { before: 0, after: 0, line: 300 },
                      children: parseInlineRuns(item.value, {
                        size: 21,
                        color: COLORS.plum,
                      }),
                    }),
                  ],
                }),
              ],
            }),
        ),
      }),
    )
  }

  // Bottom bidder / legal rep / date block
  const bottomItems =
    options.cover.footerFields.length > 0
      ? options.cover.footerFields
      : [{ label: '编制日期', value: formatIsoDate(options.generatedAt) }]

  bottomItems.forEach((item, idx) => {
    elements.push(
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: idx === 0 ? 960 : 120, after: 80, line: 320 },
        children: [
          new TextRun({
            text: `${item.label}：`,
            font: FONT_BODY,
            size: 22,
            bold: true,
            color: COLORS.ink,
          }),
          ...parseInlineRuns(item.value, {
            size: 22,
            color: COLORS.plum,
          }),
        ],
      }),
    )
  })

  return elements
}

function buildEditorialHeaderBlock(options: {
  title: string
  version?: string | null
  generatedAt: Date
  subtitle?: string
}): Paragraph[] {
  const metaParts: string[] = []
  if (options.version) {
    metaParts.push(`版本 ${options.version}`)
  }
  metaParts.push(`导出日期 ${formatIsoDate(options.generatedAt)}`)
  if (options.subtitle) {
    metaParts.push(options.subtitle)
  }

  return [
    new Paragraph({
      spacing: { before: 40, after: 100, line: 340 },
      children: [
        new TextRun({
          text: options.title,
          font: FONT_BODY,
          size: 40, // 20pt
          bold: true,
          color: COLORS.ink,
        }),
      ],
    }),
    new Paragraph({
      spacing: { before: 0, after: 280, line: 280 },
      border: {
        bottom: {
          style: BorderStyle.SINGLE,
          size: 10,
          color: COLORS.indigo,
          space: 10,
        },
      },
      children: [
        new TextRun({
          text: metaParts.join('  ·  '),
          font: FONT_BODY,
          size: 19,
          color: COLORS.muted,
        }),
      ],
    }),
  ]
}

function isPageBreakMarker(trimmedLine: string): boolean {
  return (
    /^<!--\s*page-?break\s*-->$/i.test(trimmedLine) ||
    /^(?:---|===)\s*pagebreak\s*(?:---|===)$/i.test(trimmedLine) ||
    /^<hr\b[^>]*class=["'][^"']*page-break[^"']*["'][^>]*\/?>$/i.test(trimmedLine)
  )
}

function buildTocEntryParagraph(rawLine: string, pageBreakBefore = false): Paragraph {
  const cleaned = rawLine.trim().replace(/^[-*+]\s+/, '').trim()
  const isChapterOrAppendix = /^(?:\*\*|__)?(?:第\s*[0-9一二三四五六七八九十百]+\s*[章篇]|附表|附件|文档控制)/.test(
    stripInlineMarkdown(cleaned),
  )
  const isSubSub = /^\d+\.\d+\.\d+\s/.test(stripInlineMarkdown(cleaned))
  const indentLeft = isChapterOrAppendix ? 0 : isSubSub ? 640 : 320

  return new Paragraph({
    ...(pageBreakBefore ? { pageBreakBefore: true } : {}),
    spacing: {
      before: isChapterOrAppendix ? 90 : 30,
      after: isChapterOrAppendix ? 50 : 30,
      line: 300,
    },
    indent: { left: indentLeft },
    children: parseInlineRuns(cleaned, {
      size: isChapterOrAppendix ? 21 : 19,
      bold: isChapterOrAppendix ? true : undefined,
      color: isChapterOrAppendix ? COLORS.ink : COLORS.plum,
    }),
  })
}

export async function markdownToDocxBuffer(options: MarkdownDocxOptions): Promise<Buffer> {
  const normalized = options.markdown.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const title = (options.title?.trim() || extractMarkdownTitle(normalized, '交付文档')).trim()
  const generatedAt = options.generatedAt ?? new Date()

  let bodySource = normalized
  const coverMatch = normalized.match(/<!--\s*cover:start\s*-->([\s\S]*?)<!--\s*cover:end\s*-->/i)
  const children: Array<Paragraph | Table> = []
  let pendingPageBreak = false
  let skippedMatchingTopH1 = false

  if (coverMatch?.[1]) {
    const coverMeta = parseCoverContent(coverMatch[1])
    children.push(
      ...buildFormalCoverBlock({
        cover: coverMeta,
        fallbackTitle: title,
        version: options.version,
        generatedAt,
      }),
    )
    bodySource = `${normalized.slice(0, coverMatch.index ?? 0)}\n${normalized.slice((coverMatch.index ?? 0) + coverMatch[0].length)}`
    pendingPageBreak = true
    skippedMatchingTopH1 = true
  } else {
    children.push(
      ...buildEditorialHeaderBlock({
        title,
        version: options.version,
        generatedAt,
        subtitle: options.subtitle ?? '序章智能交付空间',
      }),
    )
  }

  const consumePageBreak = (): boolean => {
    const pb = pendingPageBreak
    pendingPageBreak = false
    return pb
  }

  // Split body source on explicit pagebreak markers outside code fences, then lex each chunk with `marked.lexer(..., { gfm: true })`.
  const bodyChunks: string[] = []
  {
    const rawLines = bodySource.split('\n')
    let curChunk: string[] = []
    let inFence = false
    let fenceChar = ''
    let fenceLen = 0
    for (const rawLine of rawLines) {
      const trimmed = rawLine.trim()
      if (!inFence) {
        const mOpen = trimmed.match(/^(`{3,}|~{3,})/)
        if (mOpen && !(mOpen[1]![0] === '`' && trimmed.slice(mOpen[1]!.length).includes('`'))) {
          inFence = true
          fenceChar = mOpen[1]![0]!
          fenceLen = mOpen[1]!.length
          curChunk.push(rawLine)
          continue
        }
        if (isPageBreakMarker(trimmed)) {
          bodyChunks.push(curChunk.join('\n'))
          curChunk = []
          continue
        }
      } else if (trimmed.startsWith(fenceChar)) {
        let count = 0
        while (count < trimmed.length && trimmed[count] === fenceChar) count += 1
        if (count >= fenceLen && trimmed.slice(count).trim() === '') {
          inFence = false
          fenceChar = ''
          fenceLen = 0
        }
      }
      curChunk.push(rawLine)
    }
    bodyChunks.push(curChunk.join('\n'))
  }

  let inTocSection = false

  const emitDocxListToken = (listToken: Tokens.List, depth: number): void => {
    const level = Math.min(2, Math.max(0, depth))
    const startNum = listToken.ordered ? Math.max(1, Number(listToken.start) || 1) : 1

    listToken.items.forEach((item, itemIdx) => {
      const childTokens = Array.isArray(item.tokens) ? item.tokens : []
      const textParts: string[] = []
      const subLists: Tokens.List[] = []

      for (const ct of childTokens) {
        if (ct.type === 'list') {
          subLists.push(ct as Tokens.List)
        } else if (ct.type === 'space') {
          continue
        } else if ('text' in ct && typeof ct.text === 'string' && ct.text.trim()) {
          textParts.push(ct.text.replace(/\n+/g, ' ').trim())
        }
      }

      let itemText = textParts.join(' ').trim() || String(item.text || '').split('\n')[0]?.trim() || ''
      if (item.task) {
        itemText = itemText.replace(/^\[[ xX]\]\s+/, '')
      }

      if (itemText) {
        const pb = consumePageBreak()
        if (inTocSection) {
          children.push(buildTocEntryParagraph(itemText, pb))
        } else {
          const marker = listToken.ordered
            ? `${startNum + itemIdx}. `
            : item.task
              ? item.checked
                ? '☑  '
                : '☐  '
              : '•  '
          children.push(
            new Paragraph({
              ...(pb ? { pageBreakBefore: true } : {}),
              spacing: { before: 40, after: 70, line: 340 },
              indent: {
                left: (listToken.ordered ? 400 : 360) + level * 280,
                hanging: listToken.ordered ? 260 : 220,
              },
              children: [
                new TextRun({
                  text: marker,
                  font: FONT_BODY,
                  size: 21,
                  color: COLORS.indigo,
                  bold: true,
                }),
                ...parseInlineRuns(itemText),
              ],
            }),
          )
        }
      }

      for (const sub of subLists) {
        emitDocxListToken(sub, depth + 1)
      }
    })
  }

  for (let chunkIdx = 0; chunkIdx < bodyChunks.length; chunkIdx += 1) {
    if (chunkIdx > 0) {
      pendingPageBreak = true
      inTocSection = false
    }
    const chunkText = bodyChunks[chunkIdx] ?? ''
    if (!chunkText.trim()) continue

    const tokens = marked.lexer(chunkText, { gfm: true, breaks: false })

    for (const token of tokens) {
      if (!token || token.type === 'space' || token.type === 'def') continue

      if (token.type === 'html') {
        const raw = String((token as Tokens.HTML).raw || '').trim()
        if (!raw || raw.startsWith('<!--')) continue
        const pb = consumePageBreak()
        children.push(
          new Paragraph({
            ...(pb ? { pageBreakBefore: true } : {}),
            spacing: { before: 60, after: 140, line: 360 },
            children: parseInlineRuns(raw),
          }),
        )
        continue
      }

      if (token.type === 'code') {
        const codeText = String((token as Tokens.Code).text ?? '')
        const codeLines = codeText ? codeText.split('\n') : []
        if (codeLines.length > 0) {
          const codeRuns: TextRun[] = []
          codeLines.forEach((cl, lineNo) => {
            if (lineNo > 0) codeRuns.push(new TextRun({ break: 1 }))
            codeRuns.push(
              new TextRun({
                text: cl || ' ',
                font: FONT_CODE,
                size: 18,
                color: COLORS.plum,
              }),
            )
          })
          const pb = consumePageBreak()
          children.push(
            new Paragraph({
              ...(pb ? { pageBreakBefore: true } : {}),
              spacing: { before: 120, after: 140, line: 270 },
              indent: { left: 220, right: 220 },
              shading: { type: ShadingType.CLEAR, fill: COLORS.quoteBg },
              border: {
                top: { style: BorderStyle.SINGLE, size: 4, color: COLORS.borderSoft, space: 6 },
                bottom: { style: BorderStyle.SINGLE, size: 4, color: COLORS.borderSoft, space: 6 },
                left: { style: BorderStyle.SINGLE, size: 4, color: COLORS.borderSoft, space: 8 },
                right: { style: BorderStyle.SINGLE, size: 4, color: COLORS.borderSoft, space: 8 },
              },
              children: codeRuns,
            }),
          )
        }
        continue
      }

      if (token.type === 'hr') {
        const pb = consumePageBreak()
        children.push(
          new Paragraph({
            ...(pb ? { pageBreakBefore: true } : {}),
            spacing: { before: 140, after: 140 },
            border: {
              bottom: { style: BorderStyle.SINGLE, size: 6, color: COLORS.border, space: 1 },
            },
            children: [],
          }),
        )
        continue
      }

      if (token.type === 'heading') {
        const hTok = token as Tokens.Heading
        const level = Math.min(4, Math.max(1, hTok.depth || 1)) as 1 | 2 | 3 | 4
        const headingText = String(hTok.text || '').trim()
        const cleanHeading = stripInlineMarkdown(headingText).trim()
        if (level === 1 && !skippedMatchingTopH1 && cleanHeading === title) {
          skippedMatchingTopH1 = true
          continue
        }
        skippedMatchingTopH1 = true

        if (level <= 2 && isTocHeading(cleanHeading)) {
          inTocSection = true
        } else if (level === 1 || (level === 2 && !/附表|附件/.test(cleanHeading))) {
          inTocSection = false
        }

        const pb = consumePageBreak()
        children.push(buildHeadingParagraph(level, headingText, pb))
        continue
      }

      if (token.type === 'table') {
        const tTok = token as Tokens.Table
        if (consumePageBreak()) {
          children.push(new Paragraph({ pageBreakBefore: true, spacing: { before: 0, after: 0 }, children: [] }))
        }
        const headerCells = tTok.header.map((c) => String(c?.text ?? '').trim())
        const alignments = tTok.align.map((a) => mapMarkedAlign(a))
        const bodyRows = tTok.rows.map((row) => row.map((c) => String(c?.text ?? '').trim()))
        children.push(buildDocxTable(headerCells, bodyRows, alignments))
        children.push(new Paragraph({ spacing: { before: 0, after: 120 }, children: [] }))
        continue
      }

      if (token.type === 'blockquote') {
        const bqTok = token as Tokens.Blockquote
        const quoteLines = String(bqTok.text || '')
          .split('\n')
          .map((ql) => ql.replace(/^>\s?/, '').trim())
          .filter(Boolean)
        const runs: TextRun[] = []
        quoteLines.forEach((ql, lineNo) => {
          if (lineNo > 0) runs.push(new TextRun({ break: 1 }))
          runs.push(...parseInlineRuns(ql, { size: 20, color: COLORS.muted }))
        })
        const pb = consumePageBreak()
        children.push(
          new Paragraph({
            ...(pb ? { pageBreakBefore: true } : {}),
            spacing: { before: 100, after: 120, line: 320 },
            indent: { left: 320, right: 180 },
            shading: { type: ShadingType.CLEAR, fill: COLORS.quoteBg },
            border: {
              left: { style: BorderStyle.SINGLE, size: 18, color: COLORS.indigo, space: 10 },
            },
            children: runs,
          }),
        )
        continue
      }

      if (token.type === 'list') {
        emitDocxListToken(token as Tokens.List, 0)
        continue
      }

      if (token.type === 'paragraph' || token.type === 'text') {
        const rawText = String(('text' in token ? token.text : token.raw) || '')
        const pLines = rawText.split('\n').map((l) => l.trim()).filter(Boolean)
        if (pLines.length === 0) continue
        if (inTocSection) {
          for (const tl of pLines) {
            const pb = consumePageBreak()
            children.push(buildTocEntryParagraph(tl, pb))
          }
        } else {
          const pb = consumePageBreak()
          children.push(
            new Paragraph({
              ...(pb ? { pageBreakBefore: true } : {}),
              spacing: { before: 60, after: 140, line: 360 },
              children: parseInlineRuns(pLines.join(' ')),
            }),
          )
        }
      }
    }
  }

  if (pendingPageBreak) {
    children.push(new Paragraph({ pageBreakBefore: true, children: [] }))
  }

  const doc = new Document({
    creator: '序章 · 智能交付空间',
    title,
    description: `${title}${options.version ? ` (${options.version})` : ''}`,
    styles: {
      default: {
        document: {
          run: {
            font: FONT_BODY,
            size: 21,
            color: COLORS.plum,
          },
          paragraph: {
            spacing: { line: 360 },
          },
        },
      },
    },
    sections: [
      {
        properties: {
          titlePage: true,
          page: {
            size: {
              width: A4_WIDTH_TWIPS,
              height: A4_HEIGHT_TWIPS,
            },
            margin: {
              top: PAGE_MARGIN_TWIPS,
              bottom: PAGE_MARGIN_TWIPS,
              left: PAGE_MARGIN_TWIPS,
              right: PAGE_MARGIN_TWIPS,
              header: 720,
              footer: 720,
            },
          },
        },
        headers: {
          first: new Header({ children: [] }),
          default: new Header({
            children: [
              new Paragraph({
                alignment: AlignmentType.RIGHT,
                children: [
                  new TextRun({
                    text: options.version ? `${title} · ${options.version}` : title,
                    font: FONT_BODY,
                    size: 17,
                    color: COLORS.faint,
                  }),
                ],
              }),
            ],
          }),
        },
        footers: {
          first: new Footer({ children: [] }),
          default: new Footer({
            children: [
              new Paragraph({
                alignment: AlignmentType.CENTER,
                children: [
                  new TextRun({
                    text: '第 ',
                    font: FONT_BODY,
                    size: 18,
                    color: COLORS.faint,
                  }),
                  new TextRun({
                    children: [PageNumber.CURRENT],
                    font: FONT_BODY,
                    size: 18,
                    color: COLORS.muted,
                  }),
                  new TextRun({
                    text: ' 页 / 共 ',
                    font: FONT_BODY,
                    size: 18,
                    color: COLORS.faint,
                  }),
                  new TextRun({
                    children: [PageNumber.TOTAL_PAGES],
                    font: FONT_BODY,
                    size: 18,
                    color: COLORS.muted,
                  }),
                  new TextRun({
                    text: ' 页',
                    font: FONT_BODY,
                    size: 18,
                    color: COLORS.faint,
                  }),
                ],
              }),
            ],
          }),
        },
        children,
      },
    ],
  })

  return Buffer.from(await Packer.toBuffer(doc))
}
