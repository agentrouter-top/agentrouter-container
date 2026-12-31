// Block-level OOXML builders: headings, TOC entries, code blocks, horizontal rules,
// and nested lists with GFM task checkbox resolution.

import type { Token, Tokens } from 'marked'
import {
  BorderStyle,
  HeadingLevel,
  Paragraph,
  ShadingType,
  TextRun,
  type IParagraphOptions,
  type IRunOptions,
} from 'docx'
import {
  COLORS,
  FONT_BODY,
  FONT_CODE,
  isTopLevelChapterHeading,
  stripInlineMarkdown,
} from './styles.ts'
import { parseInlineRuns } from './inline-runs.ts'

export function buildHeadingParagraph(
  level: 1 | 2 | 3 | 4,
  rawText: string,
  pageBreakBefore = false,
): Paragraph {
  const cleanText = rawText.replace(/\s+#+\s*$/, '').trim()
  const configMap = {
    1: {
      heading: HeadingLevel.HEADING_1,
      size: 32,
      color: COLORS.ink,
      before: 320,
      after: 160,
      borderBottom: { style: BorderStyle.SINGLE, size: 8, color: COLORS.borderSoft, space: 6 },
    },
    2: {
      heading: HeadingLevel.HEADING_2,
      size: 27,
      color: COLORS.plum,
      before: 260,
      after: 110,
      borderBottom: undefined,
    },
    3: {
      heading: HeadingLevel.HEADING_3,
      size: 23,
      color: COLORS.indigo,
      before: 200,
      after: 80,
      borderBottom: undefined,
    },
    4: {
      heading: HeadingLevel.HEADING_4,
      size: 21,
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
    children: parseInlineRuns(cleanText, { size: cfg.size, bold: true, color: cfg.color }),
  }
  return new Paragraph(opts)
}

export function buildTocEntryParagraph(rawLine: string, pageBreakBefore = false): Paragraph {
  const cleaned = rawLine.trim().replace(/^[-*+]\s+/, '').trim()
  const isChapterOrAppendix = /^(?:\*\*|__)?(?:第\s*[0-9一二三四五六七八九十百]+\s*[章篇]|附表|附件|文档控制)/.test(
    stripInlineMarkdown(cleaned),
  )
  const isSubSub = /^\d+\.\d+\.\d+\s/.test(stripInlineMarkdown(cleaned))
  const indentLeft = isChapterOrAppendix ? 0 : isSubSub ? 640 : 320

  return new Paragraph({
    ...(pageBreakBefore ? { pageBreakBefore: true } : {}),
    spacing: { before: isChapterOrAppendix ? 90 : 30, after: isChapterOrAppendix ? 50 : 30, line: 300 },
    indent: { left: indentLeft },
    children: parseInlineRuns(cleaned, {
      size: isChapterOrAppendix ? 21 : 19,
      bold: isChapterOrAppendix ? true : undefined,
      color: isChapterOrAppendix ? COLORS.ink : COLORS.plum,
    }),
  })
}

export function buildCodeBlockParagraph(codeText: string, pageBreakBefore = false): Paragraph {
  const codeLines = codeText.split('\n')
  const codeRuns: TextRun[] = []
  codeLines.forEach((cl, lineNo) => {
    if (lineNo > 0) codeRuns.push(new TextRun({ break: 1 }))
    codeRuns.push(new TextRun({ text: cl || ' ', font: FONT_CODE, size: 18, color: COLORS.plum }))
  })
  return new Paragraph({
    ...(pageBreakBefore ? { pageBreakBefore: true } : {}),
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
  })
}

export function buildHorizontalRuleParagraph(pageBreakBefore = false): Paragraph {
  return new Paragraph({
    ...(pageBreakBefore ? { pageBreakBefore: true } : {}),
    spacing: { before: 140, after: 140 },
    border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: COLORS.border, space: 1 } },
    children: [],
  })
}

interface TaskResolution {
  isTask: boolean
  checked: boolean
  text: string
}

function findNestedCheckboxChecked(tokens: Token[]): boolean | undefined {
  for (const tok of tokens) {
    if (tok.type === 'checkbox') return Boolean((tok as { checked?: boolean }).checked)
    if ('tokens' in tok && Array.isArray(tok.tokens)) {
      const nested = findNestedCheckboxChecked(tok.tokens)
      if (nested !== undefined) return nested
    }
  }
  return undefined
}

function resolveListItemTask(item: Tokens.ListItem, rawText: string): TaskResolution {
  const leadingMatch = rawText.match(/^\[([ xX])\]\s+(.*)$/)
  if (item.task) {
    const tokenChecked = findNestedCheckboxChecked(Array.isArray(item.tokens) ? item.tokens : [])
    const checked =
      typeof item.checked === 'boolean'
        ? item.checked
        : tokenChecked !== undefined
          ? tokenChecked
          : leadingMatch
            ? leadingMatch[1]!.toLowerCase() === 'x'
            : false
    const cleaned = leadingMatch ? leadingMatch[2]!.trim() : rawText.replace(/^\[[ xX]\]\s*/, '').trim()
    return { isTask: true, checked, text: cleaned }
  }
  if (leadingMatch) {
    return { isTask: true, checked: leadingMatch[1]!.toLowerCase() === 'x', text: leadingMatch[2]!.trim() }
  }
  return { isTask: false, checked: false, text: rawText }
}

export interface QuoteParagraphBox {
  readonly indentLeft: number
  readonly indentRight: number
  readonly fill: string
  readonly borderColor: string
}

const EXPLICIT_LIST_MARKER_RE =
  /^(?:[一二三四五六七八九十百千]+[、.．]|（[一二三四五六七八九十百千0-9]+）|\([一二三四五六七八九十百千0-9]+\)|\d+[、])/

const BULLET_MARKERS = ['•  ', '◦  ', '▪  '] as const

export interface ListRenderOptions {
  inTocSection?: boolean
  consumePageBreak?: () => boolean
  textStyle?: Partial<IRunOptions>
  indentOffset?: number
  markerColor?: string
  compact?: boolean
  quoteBox?: QuoteParagraphBox
  orderedAncestors?: readonly number[]
}

export function buildListParagraphs(
  listToken: Tokens.List,
  depth = 0,
  options: ListRenderOptions = {},
): Paragraph[] {
  const out: Paragraph[] = []
  const level = Math.min(2, Math.max(0, depth))
  const startNum = listToken.ordered ? Math.max(1, Number(listToken.start) || 1) : 1
  const indentOffset = options.indentOffset ?? (options.quoteBox?.indentLeft ?? 0)
  const baseSize = options.textStyle?.size ?? 21
  const parentOrderedNums = options.orderedAncestors ?? []

  listToken.items.forEach((item, itemIdx) => {
    const childTokens = Array.isArray(item.tokens) ? item.tokens : []
    const textParts: string[] = []
    const subLists: Tokens.List[] = []

    for (const ct of childTokens) {
      if (ct.type === 'list') {
        subLists.push(ct as Tokens.List)
      } else if (ct.type === 'space' || ct.type === 'checkbox') {
        continue
      } else if ('text' in ct && typeof ct.text === 'string' && ct.text.trim()) {
        textParts.push(ct.text.replace(/\n+/g, ' ').trim())
      }
    }

    const joined = textParts.join(' ').trim() || String(item.text || '').split('\n')[0]?.trim() || ''
    const resolved = resolveListItemTask(item, joined)
    const itemOrderedPath = listToken.ordered
      ? [...parentOrderedNums, startNum + itemIdx]
      : parentOrderedNums

    if (resolved.text) {
      const pb = options.consumePageBreak ? options.consumePageBreak() : false
      if (options.inTocSection) {
        out.push(buildTocEntryParagraph(resolved.text, pb))
      } else {
        const plainItemText = stripInlineMarkdown(resolved.text).trim()
        const suppressDuplicateMarker =
          Boolean(listToken.ordered && !resolved.isTask && EXPLICIT_LIST_MARKER_RE.test(plainItemText))

        const orderedMarker =
          itemOrderedPath.length <= 1
            ? `${itemOrderedPath[0] ?? startNum + itemIdx}. `
            : `${itemOrderedPath.slice(0, 3).join('.')} `

        const marker = resolved.isTask
          ? resolved.checked
            ? '☑  '
            : '☐  '
          : listToken.ordered
            ? suppressDuplicateMarker
              ? ''
              : orderedMarker
            : BULLET_MARKERS[level] ?? BULLET_MARKERS[0]

        const markerColor = resolved.isTask
          ? resolved.checked
            ? (options.markerColor ?? COLORS.indigo)
            : COLORS.muted
          : (options.markerColor ?? COLORS.indigo)

        const orderedLeft = level === 0 ? 400 : level === 1 ? 740 : 1120
        const orderedHanging = level === 0 ? 260 : level === 1 ? 360 : 460
        const leftIndent = indentOffset + (listToken.ordered ? orderedLeft : 360 + level * 280)
        const hangingIndent = listToken.ordered ? orderedHanging : 220

        const qBox = options.quoteBox
        const childrenRuns: TextRun[] = []
        if (marker) {
          childrenRuns.push(
            new TextRun({ text: marker, font: FONT_BODY, size: baseSize, color: markerColor, bold: true }),
          )
        }
        childrenRuns.push(...parseInlineRuns(resolved.text, options.textStyle))

        out.push(
          new Paragraph({
            ...(pb ? { pageBreakBefore: true } : {}),
            spacing: options.compact
              ? { before: 30, after: 45, line: 300 }
              : { before: 40, after: 70, line: 340 },
            indent: suppressDuplicateMarker
              ? {
                  left: Math.max(0, leftIndent - hangingIndent),
                  ...(qBox ? { right: qBox.indentRight } : {}),
                }
              : {
                  left: leftIndent,
                  hanging: hangingIndent,
                  ...(qBox ? { right: qBox.indentRight } : {}),
                },
            ...(qBox
              ? {
                  shading: { type: ShadingType.CLEAR, fill: qBox.fill },
                  border: { left: { style: BorderStyle.SINGLE, size: 18, color: qBox.borderColor, space: 10 } },
                }
              : {}),
            children: childrenRuns,
          }),
        )
      }
    }

    for (const sub of subLists) {
      out.push(
        ...buildListParagraphs(sub, depth + 1, {
          ...options,
          orderedAncestors: itemOrderedPath,
        }),
      )
    }
  })

  return out
}
