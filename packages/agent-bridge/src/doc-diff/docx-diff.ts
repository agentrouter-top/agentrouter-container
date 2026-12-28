// Pure-Node OOXML Cross-Version Diff for Word (.docx).
// Reuses `../ooxml-zip-xml.ts` (`readZipEntries` + `parseXmlDocument`) — ZERO external deps.
import {
  childElements,
  firstChildElement,
  getAttr,
  getElementText,
  parseXmlDocument,
  readZipEntries,
  walkElements,
  xmlLocalName,
  type XmlElement,
} from '../ooxml-zip-xml.ts'
import { computeLineHunks, type MarkdownSectionDiff, type MarkdownTableCellDiff } from './markdown-diff.ts'
import { extractNumericDeltasFromPair, type NumericDelta } from './numeric-deltas.ts'

export interface DocxDiffResult {
  sectionsAdded: MarkdownSectionDiff[]
  sectionsRemoved: MarkdownSectionDiff[]
  sectionsModified: MarkdownSectionDiff[]
  tableCellDiffs: MarkdownTableCellDiff[]
  totalTableCellDiffs: number
  numericDeltas: NumericDelta[]
}

export interface ExtractedDocxBlock {
  sectionPath: string
  kind: 'paragraph' | 'table'
  paragraphIndex?: number
  text?: string
  tableIndex?: number
  rows?: string[][]
}

function extractParagraphText(pEl: XmlElement): string {
  const parts: string[] = []
  walkElements(pEl, (node) => {
    const local = xmlLocalName(node.name)
    if (local === 't') parts.push(getElementText(node))
    else if (local === 'tab') parts.push('\t')
    else if (local === 'br') parts.push('\n')
  })
  return parts.join('').trim()
}

function detectDocxHeadingLevel(pEl: XmlElement): number | null {
  const pPr = firstChildElement(pEl, 'pPr')
  if (!pPr) return null
  const pStyle = firstChildElement(pPr, 'pStyle')
  const val = pStyle ? (getAttr(pStyle, 'val') ?? '') : ''
  const styleMatch = val.match(/^(?:Heading|标题|Title)\s*([1-6])$/i) ?? val.match(/^([1-6])$/)
  if (styleMatch) return Number(styleMatch[1])
  if (/^title$/i.test(val)) return 1
  const outlineLvl = firstChildElement(pPr, 'outlineLvl')
  const lvlVal = outlineLvl ? getAttr(outlineLvl, 'val') : undefined
  if (lvlVal !== undefined && /^[0-5]$/.test(lvlVal)) {
    return Number(lvlVal) + 1
  }
  return null
}

function extractDocxTableRows(tblEl: XmlElement): string[][] {
  const rows: string[][] = []
  for (const tr of childElements(tblEl, 'tr')) {
    const rowCells: string[] = []
    for (const tc of childElements(tr, 'tc')) {
      const cellLines = childElements(tc, 'p')
        .map(extractParagraphText)
        .filter((s) => s.length > 0)
      rowCells.push(cellLines.join('\n'))
    }
    rows.push(rowCells)
  }
  return rows
}

export function extractDocxBlocks(buf: Buffer): ExtractedDocxBlock[] {
  const entries = readZipEntries(buf)
  const docEntry = entries.find((e) => e.name.toLowerCase() === 'word/document.xml')
  if (!docEntry) {
    throw new Error('Invalid .docx archive: missing word/document.xml')
  }
  const root = parseXmlDocument(docEntry.data.toString('utf8'))
  const body = firstChildElement(root, 'body') ?? root

  const headingStack: Array<{ level: number; title: string }> = []
  const blocks: ExtractedDocxBlock[] = []
  let pIdx = 0
  let tblIdx = 0

  const currentSectionPath = (): string =>
    headingStack.length > 0 ? headingStack.map((h) => h.title).join(' > ') : '(文档头部)'

  for (const child of childElements(body)) {
    const local = xmlLocalName(child.name)
    if (local === 'p') {
      const text = extractParagraphText(child)
      const level = detectDocxHeadingLevel(child)
      if (level !== null && text.length > 0) {
        while (headingStack.length > 0 && headingStack[headingStack.length - 1]!.level >= level) {
          headingStack.pop()
        }
        headingStack.push({ level, title: text })
        continue
      }
      if (text.length > 0) {
        pIdx += 1
        blocks.push({
          sectionPath: currentSectionPath(),
          kind: 'paragraph',
          paragraphIndex: pIdx,
          text,
        })
      }
    } else if (local === 'tbl') {
      tblIdx += 1
      blocks.push({
        sectionPath: currentSectionPath(),
        kind: 'table',
        tableIndex: tblIdx,
        rows: extractDocxTableRows(child),
      })
    }
  }

  return blocks
}

export function diffDocxBuffers(
  beforeBuf: Buffer,
  afterBuf: Buffer,
  options?: { maxHunks?: number; maxCellDiffs?: number },
): DocxDiffResult {
  const maxHunks = Math.max(1, options?.maxHunks ?? 20)
  const maxCellDiffs = Math.max(1, options?.maxCellDiffs ?? 200)

  const beforeBlocks = extractDocxBlocks(beforeBuf)
  const afterBlocks = extractDocxBlocks(afterBuf)

  const groupBySection = (blocks: readonly ExtractedDocxBlock[]) => {
    const map = new Map<string, { paragraphs: string[]; tables: Array<{ index: number; rows: string[][] }> }>()
    for (const b of blocks) {
      let entry = map.get(b.sectionPath)
      if (!entry) {
        entry = { paragraphs: [], tables: [] }
        map.set(b.sectionPath, entry)
      }
      if (b.kind === 'paragraph' && b.text) entry.paragraphs.push(b.text)
      if (b.kind === 'table' && b.rows) entry.tables.push({ index: b.tableIndex ?? 1, rows: b.rows })
    }
    return map
  }

  const bMap = groupBySection(beforeBlocks)
  const aMap = groupBySection(afterBlocks)
  const allSections = [...new Set([...bMap.keys(), ...aMap.keys()])]

  const sectionsAdded: MarkdownSectionDiff[] = []
  const sectionsRemoved: MarkdownSectionDiff[] = []
  const sectionsModified: MarkdownSectionDiff[] = []
  const tableCellDiffs: MarkdownTableCellDiff[] = []
  let totalTableCellDiffs = 0
  const numericDeltas: NumericDelta[] = []

  for (const sec of allSections) {
    const bSec = bMap.get(sec)
    const aSec = aMap.get(sec)
    const leafTitle = sec.split(' > ').pop() ?? sec

    if (!bSec && aSec) {
      sectionsAdded.push({
        headingPath: sec,
        status: 'added',
        hunks: [],
        summary: `新增章节（${aSec.paragraphs.length} 段，${aSec.tables.length} 个表格）`,
      })
      numericDeltas.push(...extractNumericDeltasFromPair(sec, '', aSec.paragraphs.join('\n'), leafTitle, 10))
      continue
    }
    if (bSec && !aSec) {
      sectionsRemoved.push({
        headingPath: sec,
        status: 'removed',
        hunks: [],
        summary: `删除章节（原 ${bSec.paragraphs.length} 段，${bSec.tables.length} 个表格）`,
      })
      numericDeltas.push(...extractNumericDeltasFromPair(sec, bSec.paragraphs.join('\n'), '', leafTitle, 10))
      continue
    }
    if (!bSec || !aSec) continue

    const { hunks, truncatedHunks } = computeLineHunks(bSec.paragraphs, aSec.paragraphs, 1, 1, maxHunks)
    if (hunks.length > 0) {
      const rem = hunks.reduce((s, h) => s + h.removed.length, 0)
      const add = hunks.reduce((s, h) => s + h.added.length, 0)
      sectionsModified.push({
        headingPath: sec,
        status: 'modified',
        hunks,
        ...(truncatedHunks > 0 ? { truncatedHunks } : {}),
        summary: `段落变更 ${hunks.length} 处（-${rem} / +${add} 段）`,
      })
      for (const h of hunks) {
        numericDeltas.push(
          ...extractNumericDeltasFromPair(
            `${sec} (P${h.afterLine})`,
            h.removed.join('\n'),
            h.added.join('\n'),
            leafTitle,
            15,
          ),
        )
      }
    }

    const maxTables = Math.max(bSec.tables.length, aSec.tables.length)
    for (let t = 0; t < maxTables; t += 1) {
      const bt = bSec.tables[t]?.rows ?? []
      const at = aSec.tables[t]?.rows ?? []
      const tblNum = aSec.tables[t]?.index ?? bSec.tables[t]?.index ?? t + 1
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
              tableIndex: tblNum,
              sectionPath: sec,
              row: r + 1,
              col: c + 1,
              ...(header ? { header } : {}),
              ...(rowLabel && c > 0 ? { rowLabel } : {}),
              before: bVal,
              after: aVal,
            })
          }
          const cellLoc = `${sec} / Table #${tblNum} [${r + 1}, ${c + 1}]`
          const label = [rowLabel && c > 0 ? rowLabel : '', header ?? ''].filter(Boolean).join('·') || leafTitle
          numericDeltas.push(...extractNumericDeltasFromPair(cellLoc, bVal, aVal, label, 5))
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
