// Structured Markdown heading, pipe-table, broken-table, and heading-scoped section parsers.
import type { CandidateDocument } from './types.ts'
import {
  FENCE_LINE_RE,
  HEADING_LINE_RE,
  isPipeLikeRow,
  makeSnippet,
  splitLines,
} from './text-utils.ts'

export interface ParsedHeading {
  file: string
  line: number
  level: number
  text: string
}

export interface ParsedMdTable {
  file: string
  startLine: number
  endLine: number
  headers: string[]
  rows: Array<{ line: number; cells: string[] }>
}

export interface BrokenTableIssue {
  file: string
  line: number
  reason: string
  snippet: string
}

export interface SectionBlock {
  file: string
  line: number
  kind: 'paragraph' | 'list' | 'table_row'
  text: string
}

export interface HeadingSection {
  file: string
  heading: string
  level: number
  startLine: number
  blocks: SectionBlock[]
}

export function splitPipeCells(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1)
  const cells: string[] = []
  let buf = ''
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!
    if (ch === '\\' && trimmed[i + 1] === '|') {
      buf += '|'
      i += 1
      continue
    }
    if (ch === '|') {
      cells.push(buf.trim())
      buf = ''
    } else {
      buf += ch
    }
  }
  cells.push(buf.trim())
  return cells
}

export function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false
  const cells = splitPipeCells(trimmed)
  if (cells.length === 0) return false
  return cells.every((c) => /^:?-{3,}:?$/.test(c.replace(/\s+/g, '')))
}

export function parseMarkdownHeadings(docs: readonly CandidateDocument[]): ParsedHeading[] {
  const out: ParsedHeading[] = []
  for (const doc of docs) {
    const lines = splitLines(doc.content)
    let inFence = false
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!
      if (FENCE_LINE_RE.test(line)) {
        inFence = !inFence
        continue
      }
      if (inFence) continue
      const m = HEADING_LINE_RE.exec(line)
      if (m) {
        out.push({
          file: doc.label,
          line: i + 1,
          level: m[1]!.length,
          text: m[2]!.replace(/\*\*/g, '').replace(/`/g, '').trim(),
        })
      }
    }
  }
  return out
}

export function parseMarkdownTablesAndIssues(docs: readonly CandidateDocument[]): {
  tables: ParsedMdTable[]
  broken: BrokenTableIssue[]
} {
  const tables: ParsedMdTable[] = []
  const broken: BrokenTableIssue[] = []

  for (const doc of docs) {
    const lines = splitLines(doc.content)
    let inFence = false
    let i = 0
    while (i < lines.length) {
      const line = lines[i]!
      if (FENCE_LINE_RE.test(line)) {
        inFence = !inFence
        i += 1
        continue
      }
      if (inFence || !isPipeLikeRow(line)) {
        i += 1
        continue
      }

      const start = i
      const block: Array<{ lineNo: number; raw: string }> = []
      while (i < lines.length && isPipeLikeRow(lines[i]!)) {
        block.push({ lineNo: i + 1, raw: lines[i]! })
        i += 1
      }

      if (block.length === 1) {
        if (block[0]!.raw.trim().startsWith('|')) {
          broken.push({
            file: doc.label,
            line: block[0]!.lineNo,
            reason: '孤立的 Markdown 表格行，缺少表头分隔线与数据行',
            snippet: makeSnippet(block[0]!.raw),
          })
        }
        continue
      }

      const sepIdx = block.findIndex((b) => isTableSeparatorLine(b.raw))
      if (sepIdx !== 1) {
        broken.push({
          file: doc.label,
          line: block[0]!.lineNo,
          reason: 'Markdown 表格缺少标准第2行分隔符（| --- |）',
          snippet: makeSnippet(block[0]!.raw),
        })
        continue
      }

      const headers = splitPipeCells(block[0]!.raw)
      const sepCols = splitPipeCells(block[1]!.raw).length
      let mismatchFound = false
      if (headers.length !== sepCols) {
        broken.push({
          file: doc.label,
          line: block[1]!.lineNo,
          reason: `表头列数(${headers.length})与分隔行列数(${sepCols})不一致`,
          snippet: makeSnippet(block[1]!.raw),
        })
        mismatchFound = true
      }

      const rows: Array<{ line: number; cells: string[] }> = []
      for (let r = 2; r < block.length; r += 1) {
        const cells = splitPipeCells(block[r]!.raw)
        if (cells.length !== headers.length && !mismatchFound) {
          broken.push({
            file: doc.label,
            line: block[r]!.lineNo,
            reason: `表格第${r - 1}行数据列数(${cells.length})与表头列数(${headers.length})不一致`,
            snippet: makeSnippet(block[r]!.raw),
          })
          mismatchFound = true
        }
        rows.push({ line: block[r]!.lineNo, cells })
      }

      tables.push({
        file: doc.label,
        startLine: start + 1,
        endLine: block[block.length - 1]!.lineNo,
        headers,
        rows,
      })
    }
  }

  return { tables, broken }
}

export function extractHeadingSections(docs: readonly CandidateDocument[]): HeadingSection[] {
  const sections: HeadingSection[] = []
  for (const doc of docs) {
    const lines = splitLines(doc.content)
    let inFence = false
    let current: HeadingSection = {
      file: doc.label,
      heading: '(preamble)',
      level: 0,
      startLine: 1,
      blocks: [],
    }
    let paraBuf: Array<{ line: number; text: string }> = []

    const flushPara = (): void => {
      if (paraBuf.length === 0) return
      current.blocks.push({
        file: doc.label,
        line: paraBuf[0]!.line,
        kind: 'paragraph',
        text: paraBuf.map((p) => p.text).join(' ').trim(),
      })
      paraBuf = []
    }

    for (let i = 0; i < lines.length; i += 1) {
      const raw = lines[i]!
      if (FENCE_LINE_RE.test(raw)) {
        flushPara()
        inFence = !inFence
        continue
      }
      if (inFence) continue
      const hm = HEADING_LINE_RE.exec(raw)
      if (hm) {
        flushPara()
        if (current.blocks.length > 0 || current.level > 0) sections.push(current)
        current = {
          file: doc.label,
          heading: hm[2]!.trim(),
          level: hm[1]!.length,
          startLine: i + 1,
          blocks: [],
        }
        continue
      }
      const trimmed = raw.trim()
      if (!trimmed || /^[-*_]{3,}\s*$/.test(trimmed) || isTableSeparatorLine(raw)) {
        flushPara()
        continue
      }
      if (isPipeLikeRow(raw)) {
        flushPara()
        current.blocks.push({
          file: doc.label,
          line: i + 1,
          kind: 'table_row',
          text: splitPipeCells(raw).join(' '),
        })
        continue
      }
      if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(raw)) {
        flushPara()
        current.blocks.push({
          file: doc.label,
          line: i + 1,
          kind: 'list',
          text: trimmed,
        })
        continue
      }
      paraBuf.push({ line: i + 1, text: trimmed })
    }
    flushPara()
    if (current.blocks.length > 0 || current.level > 0) sections.push(current)
  }
  return sections
}
