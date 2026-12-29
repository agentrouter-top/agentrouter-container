// Pure-Node OOXML Cross-Version Diff for Excel (.xlsx).
// Reuses `../ooxml-zip-xml.ts` (`readZipEntries` + `parseXmlDocument`) — ZERO external deps.
import {
  childElements,
  firstChildElement,
  getAttr,
  getElementText,
  parseXmlDocument,
  readZipEntries,
  xmlLocalName,
  type XmlElement,
} from '../ooxml-zip-xml.ts'
import { extractNumericDeltasFromPair, type NumericDelta } from './numeric-deltas.ts'

export interface XlsxCellDiff {
  sheet: string
  cellRef: string
  beforeValue: string
  afterValue: string
  beforeFormula?: string
  afterFormula?: string
}

export interface XlsxDiffResult {
  sheetsAdded: string[]
  sheetsRemoved: string[]
  cellDiffs: XlsxCellDiff[]
  totalCellDiffs: number
  numericDeltas: NumericDelta[]
}

export interface ExtractedXlsxCell {
  cellRef: string
  col: string
  row: number
  value: string
  formula?: string
}

export interface ExtractedXlsxSheet {
  name: string
  cells: Map<string, ExtractedXlsxCell>
}

function parseCellRef(ref: string): { col: string; row: number } {
  const m = /^([A-Z]+)(\d+)$/i.exec(ref.trim())
  return m ? { col: m[1]!.toUpperCase(), row: Number(m[2]) } : { col: '', row: 0 }
}

function extractSpreadsheetStringItem(container: XmlElement): string {
  const parts: string[] = []
  for (const child of childElements(container)) {
    const local = xmlLocalName(child.name)
    if (local === 't') {
      parts.push(getElementText(child))
    } else if (local === 'r') {
      for (const tEl of childElements(child, 't')) {
        parts.push(getElementText(tEl))
      }
    }
    // Intentionally ignore <rPh> (CJK IME phonetic ruby) and <phoneticPr>
  }
  return parts.join('')
}

function resolveSheetZipPath(target: string): string {
  const clean = target.replace(/^\/+/, '').replace(/\\/g, '/')
  return clean.startsWith('xl/') ? clean : `xl/${clean}`
}

export function extractXlsxSheets(buf: Buffer): ExtractedXlsxSheet[] {
  const entries = readZipEntries(buf)
  const entryMap = new Map<string, Buffer>()
  for (const e of entries) entryMap.set(e.name.replace(/\\/g, '/'), e.data)

  const sharedStrings: string[] = []
  const sstBuf = entryMap.get('xl/sharedStrings.xml')
  if (sstBuf) {
    const sstRoot = parseXmlDocument(sstBuf.toString('utf8'))
    for (const si of childElements(sstRoot, 'si')) {
      sharedStrings.push(extractSpreadsheetStringItem(si))
    }
  }

  const relTargets = new Map<string, string>()
  const relsBuf = entryMap.get('xl/_rels/workbook.xml.rels')
  if (relsBuf) {
    const relsRoot = parseXmlDocument(relsBuf.toString('utf8'))
    for (const rel of childElements(relsRoot, 'Relationship')) {
      const id = getAttr(rel, 'Id')
      const target = getAttr(rel, 'Target')
      if (id && target) relTargets.set(id, resolveSheetZipPath(target))
    }
  }

  const wbBuf = entryMap.get('xl/workbook.xml')
  if (!wbBuf) {
    throw new Error('Invalid .xlsx archive: missing xl/workbook.xml')
  }
  const wbRoot = parseXmlDocument(wbBuf.toString('utf8'))
  const sheetsEl = firstChildElement(wbRoot, 'sheets')
  const sheetEls = sheetsEl ? childElements(sheetsEl, 'sheet') : []

  const sheets: ExtractedXlsxSheet[] = []
  for (let idx = 0; idx < sheetEls.length; idx += 1) {
    const sEl = sheetEls[idx]!
    const name = getAttr(sEl, 'name') ?? `Sheet${idx + 1}`
    const rId = getAttr(sEl, 'id')
    const sheetPath = (rId && relTargets.get(rId)) || `xl/worksheets/sheet${idx + 1}.xml`
    const sheetBuf = entryMap.get(sheetPath)
    const cells = new Map<string, ExtractedXlsxCell>()

    if (sheetBuf) {
      const wsRoot = parseXmlDocument(sheetBuf.toString('utf8'))
      const sheetData = firstChildElement(wsRoot, 'sheetData')
      if (sheetData) {
        for (const rowEl of childElements(sheetData, 'row')) {
          for (const cEl of childElements(rowEl, 'c')) {
            const cellRef = getAttr(cEl, 'r')
            if (!cellRef) continue
            const cellType = getAttr(cEl, 't') ?? ''
            const fEl = firstChildElement(cEl, 'f')
            const vEl = firstChildElement(cEl, 'v')
            const isEl = firstChildElement(cEl, 'is')
            const formula = fEl ? getElementText(fEl).trim() : undefined

            let value = ''
            if (cellType === 's' && vEl) {
              const sIdx = Number(getElementText(vEl).trim())
              value =
                Number.isInteger(sIdx) && sharedStrings[sIdx] !== undefined
                  ? sharedStrings[sIdx]!
                  : ''
            } else if (cellType === 'inlineStr' && isEl) {
              value = extractSpreadsheetStringItem(isEl)
            } else if (cellType === 'b' && vEl) {
              value = getElementText(vEl).trim() === '1' ? 'TRUE' : 'FALSE'
            } else if (vEl) {
              value = getElementText(vEl).trim()
            }

            const { col, row } = parseCellRef(cellRef)
            cells.set(cellRef.toUpperCase(), {
              cellRef: cellRef.toUpperCase(),
              col,
              row,
              value,
              ...(formula ? { formula } : {}),
            })
          }
        }
      }
    }
    sheets.push({ name, cells })
  }
  return sheets
}

export function diffXlsxBuffers(
  beforeBuf: Buffer,
  afterBuf: Buffer,
  options?: { maxCellDiffs?: number },
): XlsxDiffResult {
  const maxCellDiffs = Math.max(1, options?.maxCellDiffs ?? 200)
  const beforeSheets = extractXlsxSheets(beforeBuf)
  const afterSheets = extractXlsxSheets(afterBuf)

  const bMap = new Map(beforeSheets.map((s) => [s.name, s]))
  const aMap = new Map(afterSheets.map((s) => [s.name, s]))

  const sheetsAdded = afterSheets.filter((s) => !bMap.has(s.name)).map((s) => s.name)
  const sheetsRemoved = beforeSheets.filter((s) => !aMap.has(s.name)).map((s) => s.name)
  const cellDiffs: XlsxCellDiff[] = []
  let totalCellDiffs = 0
  const numericDeltas: NumericDelta[] = []

  for (const aSheet of afterSheets) {
    const bSheet = bMap.get(aSheet.name)
    if (!bSheet) continue
    const allRefs = [...new Set([...bSheet.cells.keys(), ...aSheet.cells.keys()])].sort((r1, r2) => {
      const p1 = parseCellRef(r1)
      const p2 = parseCellRef(r2)
      return p1.row !== p2.row ? p1.row - p2.row : p1.col.localeCompare(p2.col)
    })

    for (const ref of allRefs) {
      const bc = bSheet.cells.get(ref)
      const ac = aSheet.cells.get(ref)
      const bVal = bc?.value ?? ''
      const aVal = ac?.value ?? ''
      const bForm = bc?.formula
      const aForm = ac?.formula
      if (bVal === aVal && bForm === aForm) continue

      totalCellDiffs += 1
      if (cellDiffs.length < maxCellDiffs) {
        cellDiffs.push({
          sheet: aSheet.name,
          cellRef: ref,
          beforeValue: bVal,
          afterValue: aVal,
          ...(bForm ? { beforeFormula: bForm } : {}),
          ...(aForm ? { afterFormula: aForm } : {}),
        })
      }

      if (bVal !== aVal && numericDeltas.length < 100) {
        const { col, row } = parseCellRef(ref)
        const colHeader = aSheet.cells.get(`${col}1`)?.value ?? bSheet.cells.get(`${col}1`)?.value ?? ''
        const rowHeader = aSheet.cells.get(`A${row}`)?.value ?? bSheet.cells.get(`A${row}`)?.value ?? ''
        const ctxLabel =
          [rowHeader && col !== 'A' ? rowHeader : '', colHeader && row !== 1 ? colHeader : '']
            .filter(Boolean)
            .join('·') || ref
        numericDeltas.push(
          ...extractNumericDeltasFromPair(`${aSheet.name}!${ref}`, bVal, aVal, ctxLabel, 3),
        )
      }
    }
  }

  return {
    sheetsAdded,
    sheetsRemoved,
    cellDiffs,
    totalCellDiffs,
    numericDeltas,
  }
}
