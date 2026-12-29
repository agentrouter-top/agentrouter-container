// Formal cover parser/builder and editorial document header block for Word exports.

import path from 'node:path'
import { marked, type Tokens } from 'marked'
import {
  AlignmentType,
  BorderStyle,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableLayoutType,
  TableRow,
  TextRun,
  WidthType,
} from 'docx'
import {
  COLORS,
  CONTENT_WIDTH_TWIPS,
  FONT_BODY,
  formatIsoDate,
  stripInlineMarkdown,
  type CoverMetadata,
} from './styles.ts'
import { parseInlineRuns } from './inline-runs.ts'

export function parseCoverContent(rawCoverBlock: string): CoverMetadata {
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

  return { title, subtitle, docType, copyType, classification, fields, footerFields }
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
    if (h1 && h1[1]) return stripInlineMarkdown(h1[1]).trim()
    break
  }
  const base = path.posix.basename(fallbackFilename.replace(/\\/g, '/')).replace(/\.[^.]+$/, '')
  return base || '项目交付文档'
}

export function buildFormalCoverBlock(options: {
  cover: CoverMetadata
  fallbackTitle: string
  version?: string | null
  generatedAt: Date
}): Array<Paragraph | Table> {
  const elements: Array<Paragraph | Table> = []
  const displayTitle = options.cover.title || options.fallbackTitle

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
          size: 22,
          bold: true,
          color: COLORS.indigo,
        }),
      ],
    }),
  )

  elements.push(
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { before: 840, after: 220, line: 440 },
      children: [
        new TextRun({
          text: displayTitle,
          font: FONT_BODY,
          size: 48,
          bold: true,
          color: COLORS.ink,
        }),
      ],
    }),
  )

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

  const metaRows = options.cover.fields.filter(
    (f) => !/^(文件类型|正本.*副本|密级)/.test(f.label),
  )
  const tableRows = metaRows.length > 0 ? metaRows : options.cover.fields
  if (tableRows.length > 0) {
    const coverWidths = [2800, CONTENT_WIDTH_TWIPS - 2800]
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
                      children: parseInlineRuns(item.value, { size: 21, color: COLORS.plum }),
                    }),
                  ],
                }),
              ],
            }),
        ),
      }),
    )
  }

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
          ...parseInlineRuns(item.value, { size: 22, color: COLORS.plum }),
        ],
      }),
    )
  })

  return elements
}

export function buildEditorialHeaderBlock(options: {
  title: string
  version?: string | null
  generatedAt: Date
  subtitle?: string
}): Paragraph[] {
  const metaParts: string[] = []
  if (options.version) metaParts.push(`版本 ${options.version}`)
  metaParts.push(`导出日期 ${formatIsoDate(options.generatedAt)}`)
  if (options.subtitle) metaParts.push(options.subtitle)

  return [
    new Paragraph({
      spacing: { before: 40, after: 100, line: 340 },
      children: [
        new TextRun({
          text: options.title,
          font: FONT_BODY,
          size: 40,
          bold: true,
          color: COLORS.ink,
        }),
      ],
    }),
    new Paragraph({
      spacing: { before: 0, after: 280, line: 280 },
      border: {
        bottom: { style: BorderStyle.SINGLE, size: 10, color: COLORS.indigo, space: 10 },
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
