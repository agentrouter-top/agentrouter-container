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
import {
  alignDocxTableRows,
  detectDocxHeadingLevel,
  detectReorderedSections,
  parseDocxStyleHeadingLevels,
} from './docx-diff-helpers.ts'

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

function extractTableWithNested(tblEl: XmlElement): { rows: string[][]; nestedTables: XmlElement[] } {
  const rows: string[][] = []
  const nestedTables: XmlElement[] = []

  const collectCellChildren = (container: XmlElement, cellLines: string[]): void => {
    for (const child of childElements(container)) {
      const local = xmlLocalName(child.name)
      if (local === 'p') {
        const text = extractParagraphText(child)
        if (text.length > 0) cellLines.push(text)
      } else if (local === 'tbl') {
        nestedTables.push(child)
      } else if (local === 'sdt') {
        const sdtContent = firstChildElement(child, 'sdtContent')
        if (sdtContent) collectCellChildren(sdtContent, cellLines)
      }
    }
  }

  for (const tr of childElements(tblEl, 'tr')) {
    const rowCells: string[] = []
    for (const tc of childElements(tr, 'tc')) {
      const cellLines: string[] = []
      collectCellChildren(tc, cellLines)
      rowCells.push(cellLines.join('\n'))
    }
    rows.push(rowCells)
  }
  return { rows, nestedTables }
}

export function extractDocxBlocks(buf: Buffer): ExtractedDocxBlock[] {
  const entries = readZipEntries(buf)
  const byLowerName = new Map<string, Buffer>()
  for (const e of entries) byLowerName.set(e.name.replace(/\\/g, '/').toLowerCase(), e.data)

  const docBuf = byLowerName.get('word/document.xml')
  if (!docBuf) {
    throw new Error('Invalid .docx archive: missing word/document.xml')
  }
  const stylesXml = byLowerName.get('word/styles.xml')?.toString('utf8')
  const styleHeadingLevels = parseDocxStyleHeadingLevels(stylesXml)

  const root = parseXmlDocument(docBuf.toString('utf8'))
  const body = firstChildElement(root, 'body') ?? root

  const headingStack: Array<{ level: number; title: string }> = []
  const blocks: ExtractedDocxBlock[] = []
  let pIdx = 0
  let tblIdx = 0

  const currentSectionPath = (): string =>
    headingStack.length > 0 ? headingStack.map((h) => h.title).join(' > ') : '(文档头部)'

  const pushTableRecursive = (tblEl: XmlElement, sectionPath: string): void => {
    const { rows, nestedTables } = extractTableWithNested(tblEl)
    tblIdx += 1
    blocks.push({ sectionPath, kind: 'table', tableIndex: tblIdx, rows })
    for (const nested of nestedTables) {
      pushTableRecursive(nested, sectionPath)
    }
  }

  const walkBodyContainer = (container: XmlElement): void => {
    for (const child of childElements(container)) {
      const local = xmlLocalName(child.name)
      if (local === 'p') {
        const text = extractParagraphText(child)
        const level = detectDocxHeadingLevel(child, styleHeadingLevels)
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
        pushTableRecursive(child, currentSectionPath())
      } else if (local === 'sdt') {
        const sdtContent = firstChildElement(child, 'sdtContent')
        if (sdtContent) walkBodyContainer(sdtContent)
      }
    }
  }

  walkBodyContainer(body)

  // Extract footnotes from word/footnotes.xml when present (skipping Word separator entries)
  const footnotesBuf = byLowerName.get('word/footnotes.xml')
  if (footnotesBuf) {
    const fnRoot = parseXmlDocument(footnotesBuf.toString('utf8'))
    for (const fnEl of childElements(fnRoot, 'footnote')) {
      const fnType = (getAttr(fnEl, 'type') ?? '').toLowerCase()
      const fnId = (getAttr(fnEl, 'id') ?? '').trim()
      if (fnType === 'separator' || fnType === 'continuationseparator' || fnId === '-1' || fnId === '0') {
        continue
      }
      const fnLines: string[] = []
      for (const child of childElements(fnEl)) {
        const local = xmlLocalName(child.name)
        if (local === 'p') {
          const text = extractParagraphText(child)
          if (text.length > 0) fnLines.push(text)
        } else if (local === 'tbl') {
          pushTableRecursive(child, '(脚注)')
        }
      }
      if (fnLines.length > 0) {
        pIdx += 1
        blocks.push({
          sectionPath: '(脚注)',
          kind: 'paragraph',
          paragraphIndex: pIdx,
          text: fnId ? `[^${fnId}] ${fnLines.join(' ')}` : fnLines.join(' '),
        })
      }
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
  const beforeOrder = [...bMap.keys()]
  const afterOrder = [...aMap.keys()]
  const allSections = [...new Set([...beforeOrder, ...afterOrder])]

  const sectionsAdded: MarkdownSectionDiff[] = []
  const sectionsRemoved: MarkdownSectionDiff[] = []
  const sectionsModified: MarkdownSectionDiff[] = []
  const modifiedByPath = new Map<string, MarkdownSectionDiff>()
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
      const modEntry: MarkdownSectionDiff = {
        headingPath: sec,
        status: 'modified',
        hunks,
        ...(truncatedHunks > 0 ? { truncatedHunks } : {}),
        summary: `段落变更 ${hunks.length} 处（-${rem} / +${add} 段）`,
      }
      sectionsModified.push(modEntry)
      modifiedByPath.set(sec, modEntry)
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
      const alignedRows = alignDocxTableRows(bt, at)

      for (const pair of alignedRows) {
        const bRow = pair.beforeRow ?? []
        const aRow = pair.afterRow ?? []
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
              row: pair.displayRowIndex,
              col: c + 1,
              ...(header ? { header } : {}),
              ...(rowLabel && c > 0 ? { rowLabel } : {}),
              before: bVal,
              after: aVal,
            })
          }
          const cellLoc = `${sec} / Table #${tblNum} [${pair.displayRowIndex}, ${c + 1}]`
          const label = [rowLabel && c > 0 ? rowLabel : '', header ?? ''].filter(Boolean).join('·') || leafTitle
          numericDeltas.push(...extractNumericDeltasFromPair(cellLoc, bVal, aVal, label, 5))
        }
      }
    }
  }

  // Flag sections whose relative order shifted so swapped sections always report hasChanges=true
  for (const reordered of detectReorderedSections(beforeOrder, afterOrder)) {
    const note = `章节顺序调整（原第 ${reordered.beforePosition + 1} 位 → 现第 ${reordered.afterPosition + 1} 位）`
    const existing = modifiedByPath.get(reordered.headingPath)
    if (existing) {
      existing.summary = `${existing.summary}；${note}`
    } else {
      const entry: MarkdownSectionDiff = {
        headingPath: reordered.headingPath,
        status: 'modified',
        hunks: [],
        summary: note,
      }
      sectionsModified.push(entry)
      modifiedByPath.set(reordered.headingPath, entry)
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
