// Deterministic, zero-dependency-binary Markdown-to-DOCX exporter for Business Container deliverables.
// Generates clean A4 Microsoft Word (.docx) files with Chinese-safe typography, styled GFM tables,
// editorial cover/header block, and running page numbers that open cleanly in Word, WPS, and Pages.

import path from 'node:path'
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
  border: 'D8D2E8',
  borderSoft: 'E6E1F2',
  tableHeaderBg: 'EFEBF7',
  tableZebraBg: 'FAF9FC',
  quoteBg: 'F6F5F9',
  codeBg: 'F3F0FA',
} as const

// A4 dimensions in twips (1 mm = 56.6929 twips): 210mm x 297mm
const A4_WIDTH_TWIPS = 11906
const A4_HEIGHT_TWIPS = 16838
const PAGE_MARGIN_TWIPS = 1440 // 1 inch (~2.54cm)

export interface MarkdownDocxOptions {
  markdown: string
  title?: string
  version?: string | null
  generatedAt?: Date
  subtitle?: string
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
  const lines = markdown.replace(/^\uFEFF/, '').split(/\r?\n/)
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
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
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/(\*\*|__|~~|\*|_)(.*?)\1/g, '$2')
    .replace(/`([^`]+)`/g, '$1')
}

function formatIsoDate(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function parseInlineRuns(
  text: string,
  baseStyle: Partial<IRunOptions> = {},
): TextRun[] {
  const runs: TextRun[] = []
  if (!text) return runs

  // Match inline code, links, bold+italic, bold, italic, strikethrough
  const tokenRe =
    /(`[^`\n]+`)|(\[([^\]\n]+)\]\(([^)\n]+)\))|(\*\*\*[^*\n]+?\*\*\*)|(\*\*[^*\n]+?\*\*)|(__[^_\n]+?__)|(~~[^~\n]+?~~)|(\*[^*\n]+?\*)|(_[^_\n]+?_)/g

  let lastIndex = 0
  let match: RegExpExecArray | null

  const pushPlain = (str: string) => {
    if (!str) return
    runs.push(
      new TextRun({
        text: str,
        font: FONT_BODY,
        size: 21, // 10.5pt
        color: COLORS.plum,
        ...baseStyle,
      }),
    )
  }

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      pushPlain(text.slice(lastIndex, match.index))
    }

    if (match[1]) {
      // `inline code`
      const code = match[1].slice(1, -1)
      runs.push(
        new TextRun({
          text: code,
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
    } else if (match[2]) {
      // [label](url)
      const label = match[3] ?? ''
      runs.push(
        new TextRun({
          text: label,
          font: FONT_BODY,
          size: 21,
          color: COLORS.indigo,
          underline: { type: UnderlineType.SINGLE, color: COLORS.indigo },
          ...baseStyle,
        }),
      )
    } else if (match[5]) {
      // ***bold italic***
      runs.push(
        new TextRun({
          text: match[5].slice(3, -3),
          font: FONT_BODY,
          size: 21,
          color: COLORS.ink,
          bold: true,
          italics: true,
          ...baseStyle,
        }),
      )
    } else if (match[6] || match[7]) {
      // **bold** or __bold__
      const raw = match[6] ?? match[7]!
      runs.push(
        new TextRun({
          text: raw.slice(2, -2),
          font: FONT_BODY,
          size: 21,
          color: COLORS.ink,
          bold: true,
          ...baseStyle,
        }),
      )
    } else if (match[8]) {
      // ~~strike~~
      runs.push(
        new TextRun({
          text: match[8].slice(2, -2),
          font: FONT_BODY,
          size: 21,
          color: COLORS.muted,
          strike: true,
          ...baseStyle,
        }),
      )
    } else if (match[9] || match[10]) {
      // *italic* or _italic_
      const raw = match[9] ?? match[10]!
      runs.push(
        new TextRun({
          text: raw.slice(1, -1),
          font: FONT_BODY,
          size: 21,
          color: COLORS.plum,
          italics: true,
          ...baseStyle,
        }),
      )
    }

    lastIndex = match.index + match[0].length
  }

  if (lastIndex < text.length) {
    pushPlain(text.slice(lastIndex))
  }

  return runs
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1)
  const cells: string[] = []
  let current = ''
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|'
      i += 1
    } else if (ch === '|') {
      cells.push(current.trim())
      current = ''
    } else {
      current += ch
    }
  }
  cells.push(current.trim())
  return cells
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed.includes('-')) return false
  const cells = splitTableRow(trimmed)
  if (cells.length === 0) return false
  return cells.every((c) => /^:?-{2,}:?$/.test(c.trim()))
}

function parseTableAlignments(line: string): Array<(typeof AlignmentType)[keyof typeof AlignmentType]> {
  return splitTableRow(line).map((cell) => {
    const t = cell.trim()
    if (t.startsWith(':') && t.endsWith(':')) return AlignmentType.CENTER
    if (t.endsWith(':')) return AlignmentType.RIGHT
    return AlignmentType.LEFT
  })
}

function buildDocxTable(headerCells: string[], bodyRows: string[][], alignments: Array<(typeof AlignmentType)[keyof typeof AlignmentType]>): Table {
  const colCount = Math.max(
    headerCells.length,
    ...bodyRows.map((r) => r.length),
    1,
  )

  const cellBorders = {
    top: { style: BorderStyle.SINGLE, size: 4, color: COLORS.border },
    bottom: { style: BorderStyle.SINGLE, size: 4, color: COLORS.border },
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
        return new TableCell({
          borders: cellBorders,
          shading: {
            type: ShadingType.CLEAR,
            fill,
          },
          margins: {
            top: 100,
            bottom: 100,
            left: 140,
            right: 140,
          },
          children: [
            new Paragraph({
              alignment: alignments[colIdx] ?? AlignmentType.LEFT,
              spacing: { before: 0, after: 0, line: 300 },
              children: parseInlineRuns(cellText, {
                size: isHeader ? 20 : 19,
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
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows,
  })
}

function buildHeadingParagraph(level: 1 | 2 | 3 | 4, rawText: string): Paragraph {
  const cleanText = rawText.replace(/\s+#+\s*$/, '').trim()
  const configMap = {
    1: {
      heading: HeadingLevel.HEADING_1,
      size: 32, // 16pt
      color: COLORS.ink,
      before: 340,
      after: 160,
      borderBottom: { style: BorderStyle.SINGLE, size: 6, color: COLORS.borderSoft, space: 6 },
    },
    2: {
      heading: HeadingLevel.HEADING_2,
      size: 27, // 13.5pt
      color: COLORS.plum,
      before: 280,
      after: 120,
      borderBottom: undefined,
    },
    3: {
      heading: HeadingLevel.HEADING_3,
      size: 23, // 11.5pt
      color: COLORS.indigo,
      before: 220,
      after: 90,
      borderBottom: undefined,
    },
    4: {
      heading: HeadingLevel.HEADING_4,
      size: 21, // 10.5pt
      color: COLORS.plum,
      before: 180,
      after: 70,
      borderBottom: undefined,
    },
  } as const

  const cfg = configMap[level]
  const opts: IParagraphOptions = {
    heading: cfg.heading,
    keepNext: true,
    spacing: { before: cfg.before, after: cfg.after, line: 320 },
    ...(cfg.borderBottom ? { border: { bottom: cfg.borderBottom } } : {}),
    children: parseInlineRuns(cleanText, {
      size: cfg.size,
      bold: true,
      color: cfg.color,
    }),
  }
  return new Paragraph(opts)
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

export async function markdownToDocxBuffer(options: MarkdownDocxOptions): Promise<Buffer> {
  const normalized = options.markdown.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const title = (options.title?.trim() || extractMarkdownTitle(normalized, '交付文档')).trim()
  const generatedAt = options.generatedAt ?? new Date()

  const children: Array<Paragraph | Table> = [
    ...buildEditorialHeaderBlock({
      title,
      version: options.version,
      generatedAt,
      subtitle: options.subtitle ?? '序章智能交付空间',
    }),
  ]

  const lines = normalized.split('\n')
  let idx = 0
  let skippedMatchingTopH1 = false

  while (idx < lines.length) {
    const line = lines[idx]!
    const trimmed = line.trim()

    // Blank line
    if (!trimmed) {
      idx += 1
      continue
    }

    // Fenced code block ```...```
    if (/^```/.test(trimmed)) {
      const codeLines: string[] = []
      idx += 1
      while (idx < lines.length && !/^```/.test(lines[idx]!.trim())) {
        codeLines.push(lines[idx]!)
        idx += 1
      }
      if (idx < lines.length) idx += 1 // consume closing ```

      if (codeLines.length > 0) {
        const codeRuns: TextRun[] = []
        codeLines.forEach((cl, lineNo) => {
          if (lineNo > 0) {
            codeRuns.push(new TextRun({ break: 1 }))
          }
          codeRuns.push(
            new TextRun({
              text: cl || ' ',
              font: FONT_CODE,
              size: 18,
              color: COLORS.plum,
            }),
          )
        })
        children.push(
          new Paragraph({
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

    // Horizontal rule
    if (/^([-*_])\1{2,}\s*$/.test(trimmed)) {
      children.push(
        new Paragraph({
          spacing: { before: 140, after: 140 },
          border: {
            bottom: { style: BorderStyle.SINGLE, size: 6, color: COLORS.border, space: 1 },
          },
          children: [],
        }),
      )
      idx += 1
      continue
    }

    // Headings (# .. ####)
    const headingMatch = line.match(/^(#{1,4})\s+(.+)$/)
    if (headingMatch) {
      const level = headingMatch[1]!.length as 1 | 2 | 3 | 4
      const headingText = headingMatch[2]!.trim()
      // Avoid duplicating the exact cover title if the very first content block is the same H1
      if (
        level === 1 &&
        !skippedMatchingTopH1 &&
        stripInlineMarkdown(headingText).trim() === title
      ) {
        skippedMatchingTopH1 = true
        idx += 1
        continue
      }
      skippedMatchingTopH1 = true
      children.push(buildHeadingParagraph(level, headingText))
      idx += 1
      continue
    }

    // GFM Table: header row + separator row
    if (
      line.includes('|') &&
      idx + 1 < lines.length &&
      isTableSeparatorLine(lines[idx + 1]!)
    ) {
      const headerCells = splitTableRow(line)
      const alignments = parseTableAlignments(lines[idx + 1]!)
      idx += 2
      const bodyRows: string[][] = []
      while (idx < lines.length) {
        const rowLine = lines[idx]!
        if (!rowLine.trim() || !rowLine.includes('|')) break
        bodyRows.push(splitTableRow(rowLine))
        idx += 1
      }
      children.push(buildDocxTable(headerCells, bodyRows, alignments))
      children.push(new Paragraph({ spacing: { before: 0, after: 120 }, children: [] }))
      continue
    }

    // Blockquote (> ...)
    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = []
      while (idx < lines.length && /^>\s?/.test(lines[idx]!.trim())) {
        quoteLines.push(lines[idx]!.trim().replace(/^>\s?/, ''))
        idx += 1
      }
      const runs: TextRun[] = []
      quoteLines.forEach((ql, lineNo) => {
        if (lineNo > 0) {
          runs.push(new TextRun({ break: 1 }))
        }
        runs.push(
          ...parseInlineRuns(ql, {
            size: 20,
            color: COLORS.muted,
          }),
        )
      })
      children.push(
        new Paragraph({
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

    // Bullet list (- / * / +) including checkboxes
    const bulletMatch = line.match(/^(\s*)[-*+]\s+(.+)$/)
    if (bulletMatch) {
      const indentSpaces = bulletMatch[1]!.length
      const level = Math.min(2, Math.floor(indentSpaces / 2))
      let itemText = bulletMatch[2]!.trim()
      let marker = '•  '
      if (/^\[x\]\s+/i.test(itemText)) {
        marker = '☑  '
        itemText = itemText.replace(/^\[x\]\s+/i, '')
      } else if (/^\[\s\]\s+/.test(itemText)) {
        marker = '☐  '
        itemText = itemText.replace(/^\[\s\]\s+/, '')
      }
      children.push(
        new Paragraph({
          spacing: { before: 40, after: 70, line: 340 },
          indent: { left: 360 + level * 280, hanging: 220 },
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
      idx += 1
      continue
    }

    // Ordered list (1. / 2. / ...)
    const orderedMatch = line.match(/^(\s*)(\d+)[.)]\s+(.+)$/)
    if (orderedMatch) {
      const indentSpaces = orderedMatch[1]!.length
      const level = Math.min(2, Math.floor(indentSpaces / 2))
      const numLabel = `${orderedMatch[2]!}. `
      const itemText = orderedMatch[3]!.trim()
      children.push(
        new Paragraph({
          spacing: { before: 40, after: 70, line: 340 },
          indent: { left: 400 + level * 280, hanging: 260 },
          children: [
            new TextRun({
              text: numLabel,
              font: FONT_BODY,
              size: 21,
              color: COLORS.indigo,
              bold: true,
            }),
            ...parseInlineRuns(itemText),
          ],
        }),
      )
      idx += 1
      continue
    }

    // Regular paragraph (merge consecutive non-special lines)
    const paraLines: string[] = [trimmed]
    idx += 1
    while (idx < lines.length) {
      const next = lines[idx]!
      const nextTrimmed = next.trim()
      if (
        !nextTrimmed ||
        /^#{1,4}\s+/.test(next) ||
        /^```/.test(nextTrimmed) ||
        /^>\s?/.test(nextTrimmed) ||
        /^([-*_])\1{2,}\s*$/.test(nextTrimmed) ||
        /^(\s*)[-*+]\s+/.test(next) ||
        /^(\s*)\d+[.)]\s+/.test(next) ||
        (next.includes('|') && idx + 1 < lines.length && isTableSeparatorLine(lines[idx + 1]!))
      ) {
        break
      }
      paraLines.push(nextTrimmed)
      idx += 1
    }

    children.push(
      new Paragraph({
        spacing: { before: 60, after: 140, line: 360 },
        children: parseInlineRuns(paraLines.join(' ')),
      }),
    )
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
