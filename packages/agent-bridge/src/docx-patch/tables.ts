// Surgical WordprocessingML (.docx) `<w:tbl>` table patcher:
// - Locates tables by 0-based `tableIndex` or `anchorText`
// - Updates cell text while preserving `<w:tcPr>` (borders/shading/widths), `<w:pPr>`, and first `<w:rPr>`
// - Appends rows by deep-cloning the last body `<w:tr>` via `cloneXmlElement` so template styling matches 100%
import {
  childElements,
  cloneXmlElement,
  firstChildElement,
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
  const tables: XmlElement[] = []
  walkElements(docRoot, (el) => {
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

function stripTblHeaderFlag(trEl: XmlElement): void {
  const trPr = firstChildElement(trEl, 'trPr')
  if (!trPr) return
  trPr.children = trPr.children.filter(
    (ch) => !(ch.kind === 'element' && xmlLocalName(ch.name) === 'tblHeader'),
  )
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
      const templateRow = existingRows[existingRows.length - 1]!
      for (const rowValues of patch.appendRows) {
        const clonedRow = cloneXmlElement(templateRow)
        stripTblHeaderFlag(clonedRow)
        const cells = childElements(clonedRow, 'tc')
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
