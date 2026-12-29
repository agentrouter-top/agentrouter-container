// Auxiliary WordprocessingML part extractors for `.docx` (tables, comments, footnotes/endnotes, headers/footers).
import {
  childElements,
  firstChildElement,
  getAttr,
  parseXmlDocument,
  walkElements,
  xmlLocalName,
  type XmlElement,
  type ZipEntry,
} from '../ooxml-zip-xml.ts'
import { extractParagraphXmlText, type CharBudget } from './shared.ts'

export interface DocxTableItem {
  tableIndex: number
  rowCount: number
  colCount: number
  headers: string[]
  rows: string[][]
  hasMergedCells: boolean
  rowsTruncated: boolean
}

export interface DocxCommentItem {
  id: string
  author: string
  date: string
  text: string
}

export interface DocxFootnoteItem {
  id: string
  kind: 'footnote' | 'endnote'
  text: string
}

export interface DocxHeaderFooterItem {
  part: string
  text: string
}

const IGNORED_NOTE_TYPES = new Set(['separator', 'continuationSeparator', 'continuationNotice'])

function collectCellOwnParagraphs(container: XmlElement, out: XmlElement[]): void {
  for (const ch of container.children) {
    if (ch.kind !== 'element') continue
    const local = xmlLocalName(ch.name)
    if (local === 'p') {
      out.push(ch)
    } else if (local === 'sdt') {
      const sdtContent = firstChildElement(ch, 'sdtContent')
      if (sdtContent) collectCellOwnParagraphs(sdtContent, out)
    }
    // Nested `<w:tbl>` elements are extracted as standalone indexed tables in pre-order.
  }
}

export function parseDocxTable(
  tblEl: XmlElement,
  tableIndex: number,
  maxTableRows: number,
  outlineOnly: boolean,
): { table: DocxTableItem; totalChars: number } {
  const trList = childElements(tblEl, 'tr')
  let colCount = 0
  let hasMergedCells = false
  let totalChars = 0
  const allRows: string[][] = []

  for (const trEl of trList) {
    const rowCells: string[] = []
    for (const tcEl of childElements(trEl, 'tc')) {
      const tcPr = firstChildElement(tcEl, 'tcPr')
      if (tcPr) {
        const gridSpan = firstChildElement(tcPr, 'gridSpan')
        const spanVal = gridSpan ? parseInt(getAttr(gridSpan, 'val') ?? '1', 10) : 1
        if (spanVal > 1) hasMergedCells = true
        if (firstChildElement(tcPr, 'vMerge')) hasMergedCells = true
      }
      const cellParagraphs: XmlElement[] = []
      collectCellOwnParagraphs(tcEl, cellParagraphs)
      const pLines = cellParagraphs.map((pEl) => extractParagraphXmlText(pEl))
      const cellText = pLines.join('\n').trim()
      totalChars += cellText.length
      rowCells.push(cellText)
    }
    if (rowCells.length > colCount) colCount = rowCells.length
    allRows.push(rowCells)
  }

  const headers = allRows[0] ?? []
  const dataRows = allRows.slice(1)
  const limitedRows = outlineOnly ? [] : dataRows.slice(0, maxTableRows)
  const rowsTruncated = !outlineOnly && dataRows.length > maxTableRows

  return {
    table: {
      tableIndex,
      rowCount: allRows.length,
      colCount,
      headers,
      rows: limitedRows,
      hasMergedCells,
      rowsTruncated,
    },
    totalChars,
  }
}

export function parseDocxComments(commentsBuf: Buffer | undefined): DocxCommentItem[] {
  if (!commentsBuf) return []
  const out: DocxCommentItem[] = []
  try {
    const root = parseXmlDocument(commentsBuf.toString('utf8'))
    for (const cEl of childElements(root, 'comment')) {
      const id = getAttr(cEl, 'id') ?? ''
      const author = getAttr(cEl, 'author') ?? ''
      const date = getAttr(cEl, 'date') ?? ''
      const lines: string[] = []
      for (const pEl of childElements(cEl, 'p')) {
        lines.push(extractParagraphXmlText(pEl))
      }
      out.push({ id, author, date, text: lines.join('\n').trim() })
    }
  } catch {
    // Skip malformed comments.xml cleanly.
  }
  return out
}

function parseNotePart(
  buf: Buffer | undefined,
  elementName: 'footnote' | 'endnote',
): DocxFootnoteItem[] {
  if (!buf) return []
  const out: DocxFootnoteItem[] = []
  try {
    const root = parseXmlDocument(buf.toString('utf8'))
    for (const noteEl of childElements(root, elementName)) {
      const noteType = (getAttr(noteEl, 'type') ?? '').trim()
      if (IGNORED_NOTE_TYPES.has(noteType)) continue
      const id = (getAttr(noteEl, 'id') ?? '').trim()
      const numId = Number(id)
      if (id !== '' && Number.isFinite(numId) && numId <= 0) continue

      const lines: string[] = []
      walkElements(noteEl, (node) => {
        if (xmlLocalName(node.name) === 'p') {
          const line = extractParagraphXmlText(node).trim()
          if (line) lines.push(line)
        }
      })
      const text = lines.join('\n').trim()
      if (text) {
        out.push({ id, kind: elementName, text })
      }
    }
  } catch {
    // Skip malformed footnotes.xml / endnotes.xml cleanly.
  }
  return out
}

export function parseDocxFootnotes(
  footnotesBuf: Buffer | undefined,
  endnotesBuf: Buffer | undefined,
): DocxFootnoteItem[] {
  return [
    ...parseNotePart(footnotesBuf, 'footnote'),
    ...parseNotePart(endnotesBuf, 'endnote'),
  ]
}

export function extractDocxHeadersFooters(
  entries: readonly ZipEntry[],
  budget: CharBudget,
): DocxHeaderFooterItem[] {
  const headersFooters: DocxHeaderFooterItem[] = []
  const hfEntries = entries
    .filter((e) => /^word\/(?:header|footer)\d*\.xml$/i.test(e.name))
    .sort((a, b) => a.name.localeCompare(b.name))
  for (const hf of hfEntries) {
    if (budget.truncated) break
    try {
      const hfRoot = parseXmlDocument(hf.data.toString('utf8'))
      const lines: string[] = []
      walkElements(hfRoot, (node) => {
        if (xmlLocalName(node.name) === 'p') {
          const line = extractParagraphXmlText(node).trim()
          if (line) lines.push(line)
        }
      })
      const joined = lines.join('\n')
      if (joined) {
        const res = budget.consume(joined)
        headersFooters.push({ part: hf.name, text: res.text })
      }
    } catch {
      // Ignore malformed header/footer parts.
    }
  }
  return headersFooters
}
