// Plain porcelain blockquotes and GFM alert callout boxes ([!NOTE|TIP|IMPORTANT|WARNING|CAUTION])
// with localized Chinese editorial badges and strict 9026-twip table width compliance.

import type { Token, Tokens } from 'marked'
import {
  BorderStyle,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableLayoutType,
  TableRow,
  TextRun,
  WidthType,
  type IRunOptions,
} from 'docx'
import {
  CALLOUT_THEMES,
  COLORS,
  CONTENT_WIDTH_TWIPS,
  FONT_BODY,
  type CalloutKind,
  type CalloutTheme,
} from './styles.ts'
import { parseInlineRuns } from './inline-runs.ts'
import { buildListParagraphs, type QuoteParagraphBox } from './blocks.ts'

const GFM_CALLOUT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\s+(.*))?$/i

interface ParsedCallout {
  kind: CalloutKind
  theme: CalloutTheme
  customTitle: string
  bodyParagraphs: Paragraph[]
}

function buildQuoteInnerParagraphs(
  tokens: Token[],
  textStyle: Partial<IRunOptions>,
  markerColor: string,
  consumePageBreak?: () => boolean,
  quoteBox?: QuoteParagraphBox,
): Paragraph[] {
  const paragraphs: Paragraph[] = []
  for (const tok of tokens) {
    if (!tok || tok.type === 'space' || tok.type === 'def') continue
    if (tok.type === 'list') {
      paragraphs.push(
        ...buildListParagraphs(tok as Tokens.List, 0, {
          textStyle,
          markerColor,
          compact: true,
          consumePageBreak,
          quoteBox,
        }),
      )
      continue
    }
    const rawText = 'text' in tok && typeof tok.text === 'string' ? tok.text : tok.raw || ''
    const lines = rawText
      .split('\n')
      .map((l) => l.replace(/^>\s?/, '').trim())
      .filter(Boolean)
    if (lines.length === 0) continue
    const runs: TextRun[] = []
    lines.forEach((line, idx) => {
      if (idx > 0) runs.push(new TextRun({ break: 1 }))
      runs.push(...parseInlineRuns(line, textStyle))
    })
    if (runs.length > 0) {
      const pb = consumePageBreak ? consumePageBreak() : false
      paragraphs.push(
        new Paragraph({
          ...(pb ? { pageBreakBefore: true } : {}),
          spacing: { before: 40, after: 60, line: 310 },
          ...(quoteBox
            ? {
                indent: { left: quoteBox.indentLeft, right: quoteBox.indentRight },
                shading: { type: ShadingType.CLEAR, fill: quoteBox.fill },
                border: { left: { style: BorderStyle.SINGLE, size: 18, color: quoteBox.borderColor, space: 10 } },
              }
            : {}),
          children: runs,
        }),
      )
    }
  }
  return paragraphs
}

function parseGfmCallout(bqTok: Tokens.Blockquote): ParsedCallout | null {
  const childTokens = (Array.isArray(bqTok.tokens) ? bqTok.tokens : []).filter((t) => t.type !== 'space')
  if (childTokens.length === 0) return null

  const first = childTokens[0]!
  if (first.type !== 'paragraph' && first.type !== 'text') return null
  const firstText = String(('text' in first ? first.text : first.raw) || '')
  const lines = firstText.split('\n')
  const markerMatch = (lines[0] ?? '').trim().match(GFM_CALLOUT_RE)
  if (!markerMatch?.[1]) return null

  const kind = markerMatch[1].toUpperCase() as CalloutKind
  const theme = CALLOUT_THEMES[kind]
  const trailing = (markerMatch[2] ?? '').trim()
  const remainingFirstLines = lines.slice(1).map((l) => l.trim()).filter(Boolean)
  const restTokens = childTokens.slice(1)
  const hasMoreContent = remainingFirstLines.length > 0 || restTokens.length > 0

  const customTitle = hasMoreContent ? trailing : ''
  const bodyStyle: Partial<IRunOptions> = { size: 20, color: COLORS.plum }
  const bodyParagraphs: Paragraph[] = []

  if (!hasMoreContent && trailing) {
    bodyParagraphs.push(
      new Paragraph({
        spacing: { before: 50, after: 20, line: 310 },
        children: parseInlineRuns(trailing, bodyStyle),
      }),
    )
  } else if (remainingFirstLines.length > 0) {
    const runs: TextRun[] = []
    remainingFirstLines.forEach((line, idx) => {
      if (idx > 0) runs.push(new TextRun({ break: 1 }))
      runs.push(...parseInlineRuns(line, bodyStyle))
    })
    if (runs.length > 0) {
      bodyParagraphs.push(
        new Paragraph({
          spacing: { before: 50, after: restTokens.length > 0 ? 70 : 20, line: 310 },
          children: runs,
        }),
      )
    }
  }

  if (restTokens.length > 0) {
    bodyParagraphs.push(...buildQuoteInnerParagraphs(restTokens, bodyStyle, theme.accent))
  }

  return { kind, theme, customTitle, bodyParagraphs }
}

export function buildBlockquoteOrCalloutElements(
  bqTok: Tokens.Blockquote,
  consumePageBreak: () => boolean,
): Array<Paragraph | Table> {
  const callout = parseGfmCallout(bqTok)
  if (callout) {
    const out: Array<Paragraph | Table> = []
    if (consumePageBreak()) {
      out.push(new Paragraph({ pageBreakBefore: true, spacing: { before: 0, after: 0 }, children: [] }))
    }

    const headerRuns: TextRun[] = [
      new TextRun({
        text: callout.theme.label,
        font: FONT_BODY,
        size: 20,
        bold: true,
        color: callout.theme.titleColor,
      }),
    ]
    if (callout.customTitle) {
      headerRuns.push(
        new TextRun({ text: ' · ', font: FONT_BODY, size: 20, bold: true, color: callout.theme.accent }),
        ...parseInlineRuns(callout.customTitle, { size: 20, bold: true, color: callout.theme.titleColor }),
      )
    }

    const cellChildren: Paragraph[] = [
      new Paragraph({
        spacing: { before: 0, after: callout.bodyParagraphs.length > 0 ? 50 : 0, line: 300 },
        children: headerRuns,
      }),
      ...callout.bodyParagraphs,
    ]

    const boxBorders = {
      top: { style: BorderStyle.SINGLE, size: 4, color: callout.theme.borderSoft },
      bottom: { style: BorderStyle.SINGLE, size: 4, color: callout.theme.borderSoft },
      right: { style: BorderStyle.SINGLE, size: 4, color: callout.theme.borderSoft },
      left: { style: BorderStyle.SINGLE, size: 24, color: callout.theme.accent },
    }

    out.push(
      new Table({
        width: { size: CONTENT_WIDTH_TWIPS, type: WidthType.DXA },
        columnWidths: [CONTENT_WIDTH_TWIPS],
        layout: TableLayoutType.FIXED,
        borders: {
          ...boxBorders,
          insideHorizontal: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
          insideVertical: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
        },
        rows: [
          new TableRow({
            cantSplit: true,
            children: [
              new TableCell({
                width: { size: CONTENT_WIDTH_TWIPS, type: WidthType.DXA },
                borders: boxBorders,
                shading: { type: ShadingType.CLEAR, fill: callout.theme.bgFill },
                margins: { top: 120, bottom: 120, left: 190, right: 170 },
                children: cellChildren,
              }),
            ],
          }),
        ],
      }),
    )
    out.push(new Paragraph({ spacing: { before: 0, after: 100 }, children: [] }))
    return out
  }

  const childTokens = (Array.isArray(bqTok.tokens) ? bqTok.tokens : []).filter((t) => t.type !== 'space')
  if (childTokens.some((t) => t.type === 'list')) {
    return buildQuoteInnerParagraphs(
      childTokens,
      { size: 20, color: COLORS.muted },
      COLORS.indigo,
      consumePageBreak,
      { indentLeft: 320, indentRight: 180, fill: COLORS.quoteBg, borderColor: COLORS.indigo },
    )
  }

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
  return [
    new Paragraph({
      ...(pb ? { pageBreakBefore: true } : {}),
      spacing: { before: 100, after: 120, line: 320 },
      indent: { left: 320, right: 180 },
      shading: { type: ShadingType.CLEAR, fill: COLORS.quoteBg },
      border: { left: { style: BorderStyle.SINGLE, size: 18, color: COLORS.indigo, space: 10 } },
      children: runs,
    }),
  ]
}
