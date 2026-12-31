// Deterministic Zero-Dep Markdown Block AST Parser for Enterprise `.docx` Compilation.
// Handles H1..H4 headings, GFM pipe tables with alignments, nested bullet/ordered lists
// (level 0..2), blockquotes, executive callout cards (`[!NOTE|IMPORTANT|SUMMARY|TIP|WARNING|CAUTION]`),
// visual section dividers, fenced code blocks, explicit page breaks, and image references.
import { extractFrontmatter, parseInlineRuns, runsToPlainText } from './markdown-inline.ts'
import type {
  CalloutKind,
  InlineRun,
  MarkdownBlock,
  MarkdownListItem,
  ParsedMarkdownDoc,
  TableAlign,
} from './types.ts'

export { extractFrontmatter, parseInlineRuns, runsToPlainText } from './markdown-inline.ts'

const FENCE_OPEN_RE = /^\s*(```+|~~~+)\s*([A-Za-z0-9_+#.-]*)\s*$/
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/
const IMAGE_LINE_RE = /^\s*!\[((?:\\.|[^\]\\])*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)\s*$/
const PAGEBREAK_RE = /^\s*(?:<!--\s*page-?break\s*-->|\\{1,2}pagebreak)\s*$/i
const HR_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/
const TABLE_SEP_RE = /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)+\|?\s*$|^\s*\|\s*:?-{1,}:?\s*\|\s*$/
const HTML_COMMENT_OPEN_RE = /^\s*<!--/
const BULLET_RE = /^([ \t]*)[-*+]\s+(.*)$/
const ORDERED_RE = /^([ \t]*)(\d+)[.)]\s+(.*)$/
const TASK_PREFIX_RE = /^\[([ xX])\]\s+(.*)$/
const QUOTE_RE = /^\s*>\s?(.*)$/
const CALLOUT_MARKER_RE = /^\[!(NOTE|IMPORTANT|SUMMARY|TIP|WARNING|CAUTION)\](?:[ \t]+(.*))?$/i
const QUOTE_BULLET_LINE_RE = /^[-*+]\s+(.*)$/
const QUOTE_ORDERED_LINE_RE = /^\d+[.)]\s+(.*)$/
const CJK_BOUNDARY_RE = /[\u3000-\u9fff\uff00-\uffef]$/

function splitTableRow(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1)
  const cells: string[] = []
  let current = ''
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === '\\' && trimmed[i + 1] === '|') {
      current += '|'
      i += 1
      continue
    }
    if (trimmed[i] === '|') {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += trimmed[i]!
  }
  cells.push(current.trim())
  return cells
}

function parseTableAlignments(sepLine: string, colCount: number): TableAlign[] {
  const rawCols = splitTableRow(sepLine)
  const aligns: TableAlign[] = []
  for (let i = 0; i < colCount; i += 1) {
    const cell = (rawCols[i] ?? '').trim()
    const leftColon = cell.startsWith(':')
    const rightColon = cell.endsWith(':')
    if (leftColon && rightColon) aligns.push('center')
    else if (rightColon) aligns.push('right')
    else aligns.push('left')
  }
  return aligns
}

function computeIndentLevel(indent: string): 0 | 1 | 2 {
  let spaces = 0
  for (const ch of indent) spaces += ch === '\t' ? 2 : 1
  if (spaces >= 4) return 2
  if (spaces >= 2) return 1
  return 0
}

function joinParagraphLines(lines: readonly string[]): string {
  let out = ''
  for (const raw of lines) {
    const part = raw.trim()
    if (!part) continue
    if (!out) out = part
    else if (CJK_BOUNDARY_RE.test(out) && CJK_BOUNDARY_RE.test(part[0] ?? '')) out += part
    else out += ` ${part}`
  }
  return out
}

function parseQuoteBodyParagraphs(rawLines: readonly string[], splitListItems: boolean): InlineRun[][] {
  const paragraphs: InlineRun[][] = []
  let buf: string[] = []
  const flush = (): void => {
    if (buf.length === 0) return
    const joined = joinParagraphLines(buf)
    if (joined) paragraphs.push(parseInlineRuns(joined))
    buf = []
  }

  for (const raw of rawLines) {
    const inner = raw.trim()
    if (!inner) {
      flush()
      continue
    }
    if (splitListItems) {
      const bulletMatch = QUOTE_BULLET_LINE_RE.exec(inner)
      if (bulletMatch) {
        flush()
        paragraphs.push(parseInlineRuns(`\u2022 ${bulletMatch[1]!.trim()}`))
        continue
      }
      if (QUOTE_ORDERED_LINE_RE.test(inner)) {
        flush()
        paragraphs.push(parseInlineRuns(inner))
        continue
      }
    }
    buf.push(inner)
  }
  flush()
  return paragraphs
}

function isBlockStarter(lines: readonly string[], idx: number): boolean {
  const line = lines[idx]!
  if (!line.trim()) return true
  if (FENCE_OPEN_RE.test(line) || HEADING_RE.test(line)) return true
  if (PAGEBREAK_RE.test(line) || HTML_COMMENT_OPEN_RE.test(line) || HR_RE.test(line) || IMAGE_LINE_RE.test(line)) return true
  if (QUOTE_RE.test(line) || BULLET_RE.test(line) || ORDERED_RE.test(line)) return true
  if (line.includes('|') && idx + 1 < lines.length && TABLE_SEP_RE.test(lines[idx + 1]!)) {
    return true
  }
  return false
}

export function parseMarkdownToAst(
  rawMarkdown: string,
  options?: { hrAsPageBreak?: boolean },
): ParsedMarkdownDoc {
  const hrAsPageBreak = Boolean(options?.hrAsPageBreak)
  const { frontmatter, body } = extractFrontmatter(rawMarkdown)
  const lines = body.split('\n')
  const blocks: MarkdownBlock[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]!
    if (!line.trim()) {
      i += 1
      continue
    }

    if (PAGEBREAK_RE.test(line)) {
      blocks.push({ kind: 'pagebreak' })
      i += 1
      continue
    }

    if (HTML_COMMENT_OPEN_RE.test(line)) {
      while (i < lines.length && !lines[i]!.includes('-->')) i += 1
      if (i < lines.length) i += 1
      continue
    }

    if (HR_RE.test(line)) {
      blocks.push(hrAsPageBreak ? { kind: 'pagebreak' } : { kind: 'divider' })
      i += 1
      continue
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line)
    if (fenceMatch) {
      const markerChar = fenceMatch[1]![0]!
      const markerLen = fenceMatch[1]!.length
      const language = fenceMatch[2] ?? ''
      const codeLines: string[] = []
      i += 1
      while (i < lines.length) {
        const cur = lines[i]!
        const trimmed = cur.trim()
        if (trimmed.length >= markerLen && trimmed.split('').every((ch) => ch === markerChar)) {
          i += 1
          break
        }
        codeLines.push(cur)
        i += 1
      }
      blocks.push({ kind: 'code', language, code: codeLines.join('\n') })
      continue
    }

    const headingMatch = HEADING_RE.exec(line)
    if (headingMatch) {
      const level = Math.min(4, headingMatch[1]!.length) as 1 | 2 | 3 | 4
      const runs = parseInlineRuns(headingMatch[2]!.trim())
      blocks.push({ kind: 'heading', level, text: runsToPlainText(runs), runs })
      i += 1
      continue
    }

    const imgMatch = IMAGE_LINE_RE.exec(line)
    if (imgMatch) {
      blocks.push({ kind: 'image', alt: imgMatch[1]!.replace(/\\([\\[\]])/g, '$1').trim(), src: imgMatch[2]!.trim() })
      i += 1
      continue
    }

    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1]!)) {
      const headerCells = splitTableRow(line)
      const colCount = Math.max(1, headerCells.length)
      const alignments = parseTableAlignments(lines[i + 1]!, colCount)
      const headers = headerCells.map((c) => parseInlineRuns(c))
      const rows: InlineRun[][][] = []
      i += 2
      while (i < lines.length && lines[i]!.trim() && lines[i]!.includes('|')) {
        const rawCells = splitTableRow(lines[i]!)
        const normalized: InlineRun[][] = []
        for (let c = 0; c < colCount; c += 1) normalized.push(parseInlineRuns(rawCells[c] ?? ''))
        rows.push(normalized)
        i += 1
      }
      blocks.push({ kind: 'table', alignments, headers, rows })
      continue
    }

    if (QUOTE_RE.test(line)) {
      const rawQuoteLines: string[] = []
      while (i < lines.length && QUOTE_RE.test(lines[i]!)) {
        rawQuoteLines.push(QUOTE_RE.exec(lines[i]!)![1]!.trim())
        i += 1
      }
      const firstNonEmptyIdx = rawQuoteLines.findIndex((l) => l.length > 0)
      if (firstNonEmptyIdx !== -1) {
        const calloutMatch = CALLOUT_MARKER_RE.exec(rawQuoteLines[firstNonEmptyIdx]!)
        if (calloutMatch) {
          const calloutType = calloutMatch[1]!.toLowerCase() as CalloutKind
          const customTitleRaw = (calloutMatch[2] ?? '').trim()
          const titleRuns = customTitleRaw ? parseInlineRuns(customTitleRaw) : undefined
          const title = titleRuns ? runsToPlainText(titleRuns) : undefined
          const bodyParagraphs = parseQuoteBodyParagraphs(
            rawQuoteLines.slice(firstNonEmptyIdx + 1),
            true,
          )
          blocks.push({
            kind: 'callout',
            calloutType,
            ...(title ? { title, titleRuns } : {}),
            paragraphs: bodyParagraphs,
          })
          continue
        }
        const quoteParagraphs = parseQuoteBodyParagraphs(rawQuoteLines, false)
        if (quoteParagraphs.length > 0) {
          blocks.push({ kind: 'blockquote', paragraphs: quoteParagraphs })
        }
      }
      continue
    }

    const bulletStart = BULLET_RE.exec(line)
    const orderedStart = !bulletStart ? ORDERED_RE.exec(line) : null
    if (bulletStart || orderedStart) {
      const rootOrdered = Boolean(orderedStart)
      const rootLevel = computeIndentLevel((bulletStart ?? orderedStart)![1]!)
      const start =
        orderedStart && rootLevel === 0
          ? Math.max(1, parseInt(orderedStart[2]!, 10) || 1)
          : undefined
      const items: MarkdownListItem[] = []
      while (i < lines.length) {
        const curLine = lines[i]!
        const bMatch = BULLET_RE.exec(curLine)
        const oMatch = !bMatch ? ORDERED_RE.exec(curLine) : null
        if (!bMatch && !oMatch) break
        const itemOrdered = Boolean(oMatch)
        const level = computeIndentLevel((bMatch ?? oMatch)![1]!)
        if (items.length > 0 && level === 0 && itemOrdered !== rootOrdered) break
        const rawItemText = (bMatch ? bMatch[2]! : oMatch![3]!).trim()
        let task: { checked: boolean } | undefined
        let bodyText = rawItemText
        if (!itemOrdered) {
          const taskMatch = TASK_PREFIX_RE.exec(rawItemText)
          if (taskMatch) {
            task = { checked: taskMatch[1]!.toLowerCase() === 'x' }
            bodyText = taskMatch[2]!.trim()
          }
        }
        items.push({
          level,
          ordered: itemOrdered,
          ...(task ? { task } : {}),
          runs: parseInlineRuns(bodyText),
        })
        i += 1
      }
      blocks.push({
        kind: 'list',
        ordered: rootOrdered,
        ...(start !== undefined ? { start } : {}),
        items,
      })
      continue
    }

    const paraLines: string[] = [line]
    i += 1
    while (i < lines.length && !isBlockStarter(lines, i)) {
      paraLines.push(lines[i]!)
      i += 1
    }
    const joined = joinParagraphLines(paraLines)
    if (joined) blocks.push({ kind: 'paragraph', runs: parseInlineRuns(joined) })
  }

  return { frontmatter, blocks }
}
