// Structured Markdown / Plain-Text Cross-Version Diff (`markdown-diff.ts`).
// Parses heading tree (#..######), aligns sections by path/title similarity, computes
// bounded line hunks, diffs Markdown pipe tables at cell granularity, and extracts
// critical numeric/monetary/date/percentage deltas.
import { extractNumericDeltasFromPair, type NumericDelta } from './numeric-deltas.ts'

export interface MarkdownLineHunk {
  beforeLine: number
  afterLine: number
  removed: string[]
  added: string[]
}

export interface MarkdownTableCellDiff {
  tableIndex: number
  sectionPath: string
  row: number
  col: number
  header?: string
  rowLabel?: string
  before: string
  after: string
}

export interface MarkdownSectionDiff {
  headingPath: string
  beforeHeadingPath?: string
  status: 'added' | 'removed' | 'modified'
  hunks: MarkdownLineHunk[]
  truncatedHunks?: number
  summary: string
}

export interface MarkdownDiffResult {
  sectionsAdded: MarkdownSectionDiff[]
  sectionsRemoved: MarkdownSectionDiff[]
  sectionsModified: MarkdownSectionDiff[]
  tableCellDiffs: MarkdownTableCellDiff[]
  totalTableCellDiffs: number
  numericDeltas: NumericDelta[]
}

interface ParsedSection {
  headingPath: string
  title: string
  normalizedTitle: string
  startLine: number
  lines: string[]
}

interface ParsedTable {
  rows: string[][]
}

const FENCE_RE = /^\s*(```|~~~)/
const HEADING_RE = /^\s*(#{1,6})\s+(.*)$/
const TABLE_SEP_RE = /^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/

function normalizeHeadingTitle(title: string): string {
  return title
    .replace(/^(?:第[一二三四五六七八九十百\d]+[章节条款部分]\s*|\d+(?:\.\d+)*\.?\s*)/, '')
    .replace(/\s+/g, '')
    .toLowerCase()
}

function bigramSimilarity(a: string, b: string): number {
  if (!a || !b) return 0
  if (a === b) return 1
  const makeBigrams = (s: string): Set<string> => {
    const out = new Set<string>()
    if (s.length < 2) {
      out.add(s)
      return out
    }
    for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2))
    return out
  }
  const sa = makeBigrams(a)
  const sb = makeBigrams(b)
  let inter = 0
  for (const g of sa) if (sb.has(g)) inter += 1
  return inter / (sa.size + sb.size - inter)
}

function parseMarkdownSections(content: string): ParsedSection[] {
  const rawLines = content.replace(/\r\n/g, '\n').split('\n')
  const sections: ParsedSection[] = []
  const headingStack: Array<{ level: number; title: string }> = []
  let current: ParsedSection = {
    headingPath: '(文档头部)',
    title: '(文档头部)',
    normalizedTitle: '(文档头部)',
    startLine: 1,
    lines: [],
  }
  let inFence = false

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]!
    if (FENCE_RE.test(line)) {
      inFence = !inFence
      current.lines.push(line)
      continue
    }
    if (!inFence) {
      const m = HEADING_RE.exec(line)
      if (m) {
        if (current.lines.some((l) => l.trim().length > 0) || sections.length > 0) {
          sections.push(current)
        }
        const level = m[1]!.length
        const title = m[2]!.trim()
        while (headingStack.length > 0 && headingStack[headingStack.length - 1]!.level >= level) {
          headingStack.pop()
        }
        headingStack.push({ level, title })
        const headingPath = headingStack.map((h) => h.title).join(' > ')
        current = {
          headingPath,
          title,
          normalizedTitle: normalizeHeadingTitle(title),
          startLine: i + 1,
          lines: [],
        }
        continue
      }
    }
    current.lines.push(line)
  }
  if (current.lines.some((l) => l.trim().length > 0) || sections.length === 0) {
    sections.push(current)
  }
  return sections
}

function splitPipeRow(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1)
  return trimmed.split('|').map((cell) => cell.trim())
}

function parseMarkdownTables(lines: readonly string[]): ParsedTable[] {
  const tables: ParsedTable[] = []
  let inFence = false
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (FENCE_RE.test(line)) {
      inFence = !inFence
      i += 1
      continue
    }
    if (
      !inFence &&
      line.includes('|') &&
      i + 1 < lines.length &&
      TABLE_SEP_RE.test(lines[i + 1]!)
    ) {
      const rows: string[][] = [splitPipeRow(line)]
      i += 2
      while (i < lines.length && lines[i]!.includes('|') && lines[i]!.trim().length > 0) {
        rows.push(splitPipeRow(lines[i]!))
        i += 1
      }
      tables.push({ rows })
      continue
    }
    i += 1
  }
  return tables
}

/** Bounded LCS-based line hunk diff (falls back to single block hunk for very large sections). */
export function computeLineHunks(
  beforeLines: readonly string[],
  afterLines: readonly string[],
  beforeStartLine: number,
  afterStartLine: number,
  maxHunks: number,
): { hunks: MarkdownLineHunk[]; truncatedHunks: number } {
  const trimTrailing = (arr: readonly string[]): string[] => {
    const copy = [...arr]
    while (copy.length > 0 && copy[copy.length - 1]!.trim() === '') copy.pop()
    return copy
  }
  const a = trimTrailing(beforeLines)
  const b = trimTrailing(afterLines)

  // Guard quadratic DP for huge sections (>400 lines)
  if (a.length * b.length > 160_000) {
    if (a.join('\n') === b.join('\n')) return { hunks: [], truncatedHunks: 0 }
    return {
      hunks: [
        {
          beforeLine: beforeStartLine,
          afterLine: afterStartLine,
          removed: a.slice(0, 10),
          added: b.slice(0, 10),
        },
      ],
      truncatedHunks: 0,
    }
  }

  const m = a.length
  const n = b.length
  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1))
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
    }
  }

  const allHunks: MarkdownLineHunk[] = []
  let i = 0
  let j = 0
  let cur: MarkdownLineHunk | null = null

  const flush = () => {
    if (cur && (cur.removed.length > 0 || cur.added.length > 0)) {
      allHunks.push(cur)
    }
    cur = null
  }

  while (i < m || j < n) {
    if (i < m && j < n && a[i] === b[j]) {
      flush()
      i += 1
      j += 1
    } else if (i < m && (j >= n || dp[i + 1]![j]! >= dp[i]![j + 1]!)) {
      if (!cur) cur = { beforeLine: beforeStartLine + i, afterLine: afterStartLine + j, removed: [], added: [] }
      cur.removed.push(a[i]!)
      i += 1
    } else if (j < n) {
      if (!cur) cur = { beforeLine: beforeStartLine + i, afterLine: afterStartLine + j, removed: [], added: [] }
      cur.added.push(b[j]!)
      j += 1
    }
  }
  flush()

  if (allHunks.length <= maxHunks) {
    return { hunks: allHunks, truncatedHunks: 0 }
  }
  return {
    hunks: allHunks.slice(0, maxHunks),
    truncatedHunks: allHunks.length - maxHunks,
  }
}

export function diffMarkdownStrings(
  beforeContent: string,
  afterContent: string,
  options?: { maxHunks?: number; maxCellDiffs?: number },
): MarkdownDiffResult {
  const maxHunks = Math.max(1, options?.maxHunks ?? 20)
  const maxCellDiffs = Math.max(1, options?.maxCellDiffs ?? 200)

  const beforeSections = parseMarkdownSections(beforeContent)
  const afterSections = parseMarkdownSections(afterContent)

  const matchedAfter = new Set<number>()
  const pairs: Array<{ before: ParsedSection; after: ParsedSection }> = []
  const unmatchedBefore: ParsedSection[] = []

  // Pass 1: exact headingPath match
  for (const bs of beforeSections) {
    const idx = afterSections.findIndex(
      (as, j) => !matchedAfter.has(j) && as.headingPath === bs.headingPath,
    )
    if (idx !== -1) {
      matchedAfter.add(idx)
      pairs.push({ before: bs, after: afterSections[idx]! })
    } else {
      unmatchedBefore.push(bs)
    }
  }

  // Pass 2: normalized title or bigram similarity >= 0.55
  const stillRemoved: ParsedSection[] = []
  for (const bs of unmatchedBefore) {
    let bestIdx = -1
    let bestScore = 0
    for (let j = 0; j < afterSections.length; j += 1) {
      if (matchedAfter.has(j)) continue
      const as = afterSections[j]!
      const score =
        bs.normalizedTitle === as.normalizedTitle
          ? 1
          : bigramSimilarity(bs.normalizedTitle, as.normalizedTitle)
      if (score >= 0.55 && score > bestScore) {
        bestScore = score
        bestIdx = j
      }
    }
    if (bestIdx !== -1) {
      matchedAfter.add(bestIdx)
      pairs.push({ before: bs, after: afterSections[bestIdx]! })
    } else {
      stillRemoved.push(bs)
    }
  }

  const sectionsAdded: MarkdownSectionDiff[] = []
  const sectionsRemoved: MarkdownSectionDiff[] = []
  const sectionsModified: MarkdownSectionDiff[] = []
  const tableCellDiffs: MarkdownTableCellDiff[] = []
  let totalTableCellDiffs = 0
  const numericDeltas: NumericDelta[] = []
  let globalTableIdx = 0

  for (const bs of stillRemoved) {
    const text = bs.lines.join('\n').trim()
    sectionsRemoved.push({
      headingPath: bs.headingPath,
      status: 'removed',
      hunks: [],
      summary: `删除章节（原 ${bs.lines.filter((l) => l.trim()).length} 行）`,
    })
    numericDeltas.push(...extractNumericDeltasFromPair(bs.headingPath, text, '', bs.title, 10))
  }

  for (let j = 0; j < afterSections.length; j += 1) {
    if (matchedAfter.has(j)) continue
    const as = afterSections[j]!
    const text = as.lines.join('\n').trim()
    sectionsAdded.push({
      headingPath: as.headingPath,
      status: 'added',
      hunks: [],
      summary: `新增章节（共 ${as.lines.filter((l) => l.trim()).length} 行）`,
    })
    numericDeltas.push(...extractNumericDeltasFromPair(as.headingPath, '', text, as.title, 10))
  }

  for (const { before, after } of pairs) {
    const beforeTables = parseMarkdownTables(before.lines)
    const afterTables = parseMarkdownTables(after.lines)
    const maxTables = Math.max(beforeTables.length, afterTables.length)
    for (let t = 0; t < maxTables; t += 1) {
      globalTableIdx += 1
      const bt = beforeTables[t]?.rows ?? []
      const at = afterTables[t]?.rows ?? []
      const headers = at[0] ?? bt[0] ?? []
      const maxRows = Math.max(bt.length, at.length)
      for (let r = 0; r < maxRows; r += 1) {
        const bRow = bt[r] ?? []
        const aRow = at[r] ?? []
        const rowLabel = aRow[0] ?? bRow[0] ?? ''
        const maxCols = Math.max(bRow.length, aRow.length)
        for (let c = 0; c < maxCols; c += 1) {
          const bVal = bRow[c] ?? ''
          const aVal = aRow[c] ?? ''
          if (bVal === aVal) continue
          totalTableCellDiffs += 1
          const header = headers[c]
          if (tableCellDiffs.length < maxCellDiffs) {
            tableCellDiffs.push({
              tableIndex: globalTableIdx,
              sectionPath: after.headingPath,
              row: r + 1,
              col: c + 1,
              ...(header ? { header } : {}),
              ...(rowLabel && c > 0 ? { rowLabel } : {}),
              before: bVal,
              after: aVal,
            })
          }
          const cellLoc = `${after.headingPath} / Table #${globalTableIdx} [${r + 1}, ${c + 1}]`
          const label = [rowLabel && c > 0 ? rowLabel : '', header ?? ''].filter(Boolean).join('·') || after.title
          numericDeltas.push(...extractNumericDeltasFromPair(cellLoc, bVal, aVal, label, 5))
        }
      }
    }

    const { hunks, truncatedHunks } = computeLineHunks(
      before.lines,
      after.lines,
      before.startLine + 1,
      after.startLine + 1,
      maxHunks,
    )
    const renamed = before.headingPath !== after.headingPath
    if (hunks.length > 0 || renamed) {
      const removedCount = hunks.reduce((sum, h) => sum + h.removed.length, 0)
      const addedCount = hunks.reduce((sum, h) => sum + h.added.length, 0)
      const renameNote = renamed ? `标题由「${before.headingPath}」改为「${after.headingPath}」；` : ''
      sectionsModified.push({
        headingPath: after.headingPath,
        ...(renamed ? { beforeHeadingPath: before.headingPath } : {}),
        status: 'modified',
        hunks,
        ...(truncatedHunks > 0 ? { truncatedHunks } : {}),
        summary: `${renameNote}变更 ${hunks.length} 处（-${removedCount} / +${addedCount} 行）`,
      })

      // Extract numeric deltas from non-table changed hunks to avoid duplicating table cell deltas
      for (const h of hunks) {
        const bNonTable = h.removed.filter((l) => !l.trim().startsWith('|')).join('\n')
        const aNonTable = h.added.filter((l) => !l.trim().startsWith('|')).join('\n')
        if (bNonTable !== aNonTable) {
          numericDeltas.push(
            ...extractNumericDeltasFromPair(
              `${after.headingPath} (L${h.afterLine})`,
              bNonTable,
              aNonTable,
              after.title,
              15,
            ),
          )
        }
      }
    }
  }

  return {
    sectionsAdded,
    sectionsRemoved,
    sectionsModified,
    tableCellDiffs,
    totalTableCellDiffs,
    numericDeltas,
  }
}
