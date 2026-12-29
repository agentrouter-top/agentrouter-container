// Surgical WordprocessingML (.docx) `<w:tbl>` table patcher:
// - Locates tables by 0-based `tableIndex` (aligned 1-to-1 in pre-order with `office_extract`) or `anchorText`
// - Updates cell text while preserving `<w:tcPr>` (borders/shading/widths), `<w:pPr>`, and first `<w:rPr>`
// - Appends rows preserving full column count even after merged rows (`<w:gridSpan>`) and stripping `<w:vMerge/>`
import {
  childElements,
  cloneXmlElement,
  firstChildElement,
  getAttr,
  setAttr,
  walkElements,
  xmlLocalName,
  type XmlElement,
} from '../ooxml-zip-xml.ts'
import { extractParagraphXmlText } from '../office-extract/shared.ts'

export interface DocxCellUpdate {
  row: number
  col: number
  text: string
}

export interface DocxTablePatch {
  tableIndex?: number
  anchorText?: string
  cellUpdates?: DocxCellUpdate[]
  appendRows?: string[][]
}

export interface DocxTablePatchReport {
  tableIndex: number
  matchedBy: 'tableIndex' | 'anchorText'
  cellUpdatesApplied: number
  rowsAppended: number
  finalRowCount: number
}

function collectAllTables(docRoot: XmlElement): XmlElement[] {
  const bodyEl = firstChildElement(docRoot, 'body') ?? docRoot
  const tables: XmlElement[] = []
  walkElements(bodyEl, (el) => {
    if (xmlLocalName(el.name) === 'tbl') tables.push(el)
  })
  return tables
}

function extractTableFullText(tblEl: XmlElement): string {
  const lines: string[] = []
  walkElements(tblEl, (el) => {
    if (xmlLocalName(el.name) === 'p') {
      const txt = extractParagraphXmlText(el).trim()
      if (txt) lines.push(txt)
    }
  })
  return lines.join('\n')
}

function findFirstRunPr(tcEl: XmlElement): XmlElement | null {
  for (const pEl of childElements(tcEl, 'p')) {
    for (const rEl of childElements(pEl, 'r')) {
      const rPr = firstChildElement(rEl, 'rPr')
      if (rPr) return cloneXmlElement(rPr)
    }
  }
  return null
}

function buildStyledParagraph(
  text: string,
  templatePPr: XmlElement | null,
  templateRPr: XmlElement | null,
): XmlElement {
  const tEl: XmlElement = {
    kind: 'element',
    name: 'w:t',
    attrs: [],
    children: [{ kind: 'text', value: text }],
  }
  if (/^\s|\s$/.test(text)) {
    setAttr(tEl, 'xml:space', 'preserve')
  }
  const rChildren: XmlElement[] = []
  if (templateRPr) rChildren.push(cloneXmlElement(templateRPr))
  rChildren.push(tEl)

  const rEl: XmlElement = {
    kind: 'element',
    name: 'w:r',
    attrs: [],
    children: rChildren,
  }

  const pChildren: XmlElement[] = []
  if (templatePPr) pChildren.push(cloneXmlElement(templatePPr))
  pChildren.push(rEl)

  return {
    kind: 'element',
    name: 'w:p',
    attrs: [],
    children: pChildren,
  }
}

/** Update `<w:tc>` text while preserving `<w:tcPr>`, first `<w:pPr>`, and first `<w:rPr>`. */
export function setTableCellTextPreservingStyle(tcEl: XmlElement, text: string): void {
  const tcPr = firstChildElement(tcEl, 'tcPr')
  const firstP = firstChildElement(tcEl, 'p')
  const pPr = firstP ? firstChildElement(firstP, 'pPr') : undefined
  const clonedPPr = pPr ? cloneXmlElement(pPr) : null
  const clonedRPr = findFirstRunPr(tcEl)

  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n')
  const newParagraphs = lines.map((line) => buildStyledParagraph(line, clonedPPr, clonedRPr))

  const preservedNonPChildren = tcEl.children.filter((ch) => {
    if (ch.kind !== 'element') return false
    const local = xmlLocalName(ch.name)
    return local !== 'p' && local !== 'tcPr'
  })

  tcEl.children = [
    ...(tcPr ? [tcPr] : []),
    ...newParagraphs,
    ...preservedNonPChildren,
  ]
}

function isHeaderRow(trEl: XmlElement): boolean {
  const trPr = firstChildElement(trEl, 'trPr')
  return Boolean(trPr && firstChildElement(trPr, 'tblHeader'))
}

function stripTblHeaderFlag(trEl: XmlElement): void {
  const trPr = firstChildElement(trEl, 'trPr')
  if (!trPr) return
  trPr.children = trPr.children.filter(
    (ch) => !(ch.kind === 'element' && xmlLocalName(ch.name) === 'tblHeader'),
  )
}

function rowHasHorizontalMerge(trEl: XmlElement): boolean {
  for (const tcEl of childElements(trEl, 'tc')) {
    const tcPr = firstChildElement(tcEl, 'tcPr')
    const gridSpan = tcPr ? firstChildElement(tcPr, 'gridSpan') : undefined
    const val = gridSpan ? parseInt(getAttr(gridSpan, 'val') ?? '1', 10) : 1
    if (Number.isFinite(val) && val > 1) return true
  }
  return false
}

function stripCellMergeFlags(tcEl: XmlElement): void {
  const tcPr = firstChildElement(tcEl, 'tcPr')
  if (!tcPr) return
  tcPr.children = tcPr.children.filter((ch) => {
    if (ch.kind !== 'element') return true
    const local = xmlLocalName(ch.name)
    return local !== 'vMerge' && local !== 'gridSpan'
  })
}

function inferTableBaseColumnCount(tblEl: XmlElement, rows: readonly XmlElement[]): number {
  const tblGrid = firstChildElement(tblEl, 'tblGrid')
  const gridCols = tblGrid ? childElements(tblGrid, 'gridCol').length : 0
  let maxPhysicalCells = 0
  for (const row of rows) {
    const count = childElements(row, 'tc').length
    if (count > maxPhysicalCells) maxPhysicalCells = count
  }
  return Math.max(gridCols, maxPhysicalCells)
}

function pickAppendTemplateRow(
  existingRows: readonly XmlElement[],
  requiredCols: number,
): XmlElement {
  // 1. Prefer the last non-header body row with full unmerged columns
  for (let i = existingRows.length - 1; i >= 0; i -= 1) {
    const row = existingRows[i]!
    if (isHeaderRow(row)) continue
    if (childElements(row, 'tc').length >= requiredCols && !rowHasHorizontalMerge(row)) {
      return row
    }
  }
  // 2. Next prefer any row (even header) with full unmerged columns
  for (let i = existingRows.length - 1; i >= 0; i -= 1) {
    const row = existingRows[i]!
    if (childElements(row, 'tc').length >= requiredCols && !rowHasHorizontalMerge(row)) {
      return row
    }
  }
  // 3. Fallback: pick the last body row with the maximum cell count (or overall last max-cell row)
  let bestBody: XmlElement | null = null
  let bestBodyCells = -1
  let bestAny: XmlElement = existingRows[existingRows.length - 1]!
  let bestAnyCells = -1
  for (let i = existingRows.length - 1; i >= 0; i -= 1) {
    const row = existingRows[i]!
    const cellCount = childElements(row, 'tc').length
    if (cellCount > bestAnyCells) {
      bestAny = row
      bestAnyCells = cellCount
    }
    if (!isHeaderRow(row) && cellCount > bestBodyCells) {
      bestBody = row
      bestBodyCells = cellCount
    }
  }
  return bestBody ?? bestAny
}

export function applyDocxTablePatches(
  docRoot: XmlElement,
  patches: readonly DocxTablePatch[],
): DocxTablePatchReport[] {
  if (!patches || patches.length === 0) return []
  const tables = collectAllTables(docRoot)
  const reports: DocxTablePatchReport[] = []

  for (const patch of patches) {
    let targetIdx = -1
    let matchedBy: 'tableIndex' | 'anchorText' = 'tableIndex'

    if (typeof patch.tableIndex === 'number') {
      if (patch.tableIndex < 0 || patch.tableIndex >= tables.length) {
        throw new Error(
          `Table patch tableIndex=${patch.tableIndex} out of bounds (document has ${tables.length} table(s))`,
        )
      }
      targetIdx = patch.tableIndex
      matchedBy = 'tableIndex'
    } else if (patch.anchorText && patch.anchorText.trim().length > 0) {
      const needle = patch.anchorText.trim()
      targetIdx = tables.findIndex((tbl) => extractTableFullText(tbl).includes(needle))
      if (targetIdx === -1) {
        throw new Error(`No table found matching anchorText=${JSON.stringify(needle)}`)
      }
      matchedBy = 'anchorText'
    } else {
      throw new Error('Each tablePatch must specify either tableIndex or anchorText')
    }

    const tblEl = tables[targetIdx]!
    let cellUpdatesApplied = 0
    let rowsAppended = 0

    if (patch.cellUpdates && patch.cellUpdates.length > 0) {
      const rows = childElements(tblEl, 'tr')
      for (const upd of patch.cellUpdates) {
        if (upd.row < 0 || upd.row >= rows.length) {
          throw new Error(
            `cellUpdate row=${upd.row} out of bounds for table #${targetIdx} (${rows.length} row(s))`,
          )
        }
        const cells = childElements(rows[upd.row]!, 'tc')
        if (upd.col < 0 || upd.col >= cells.length) {
          throw new Error(
            `cellUpdate col=${upd.col} out of bounds for table #${targetIdx} row ${upd.row} (${cells.length} col(s))`,
          )
        }
        setTableCellTextPreservingStyle(cells[upd.col]!, upd.text)
        cellUpdatesApplied += 1
      }
    }

    if (patch.appendRows && patch.appendRows.length > 0) {
      const existingRows = childElements(tblEl, 'tr')
      if (existingRows.length === 0) {
        throw new Error(`Cannot appendRows to empty table #${targetIdx} (no template row to clone)`)
      }
      const baseCols = inferTableBaseColumnCount(tblEl, existingRows)
      for (const rowValues of patch.appendRows) {
        const requiredCols = Math.max(baseCols, rowValues.length)
        const templateRow = pickAppendTemplateRow(existingRows, requiredCols)
        const clonedRow = cloneXmlElement(templateRow)
        stripTblHeaderFlag(clonedRow)
        const cells = childElements(clonedRow, 'tc')
        for (const cell of cells) {
          stripCellMergeFlags(cell)
        }
        // Pad cells cleanly when every existing row was horizontally merged (`<w:gridSpan>`)
        while (cells.length < requiredCols && cells.length > 0) {
          const clonedCell = cloneXmlElement(cells[cells.length - 1]!)
          stripCellMergeFlags(clonedCell)
          clonedRow.children.push(clonedCell)
          cells.push(clonedCell)
        }
        for (let c = 0; c < cells.length; c += 1) {
          setTableCellTextPreservingStyle(cells[c]!, rowValues[c] ?? '')
        }
        tblEl.children.push(clonedRow)
        rowsAppended += 1
      }
    }

    reports.push({
      tableIndex: targetIdx,
      matchedBy,
      cellUpdatesApplied,
      rowsAppended,
      finalRowCount: childElements(tblEl, 'tr').length,
    })
  }

  return reports
}
