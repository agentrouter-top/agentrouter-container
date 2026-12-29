// Zero-Python structured .xlsx extractor built on pure-TypeScript OOXML ZIP/XML helpers.
// Extracts workbook summary (row/col counts, merged ranges, formula & validation counts) and
// paginated sheet rows preserving sharedStrings, inlineStr, numbers, booleans, errors, and formulas.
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
import {
  buildEntryMap,
  colToIndex,
  createCharBudget,
  indexToCol,
  resolveZipTarget,
  type OfficeExtractInput,
} from './shared.ts'

export type XlsxCellPrimitive = string | number | boolean | null

export interface XlsxSheetSummary {
  name: string
  sheetId: string
  rowCount: number
  colCount: number
  nonEmptyCellCount: number
  mergedCellRanges: string[]
  formulaCount: number
  dataValidationCount: number
}

export interface XlsxExtractedRow {
  rowNumber: number
  values: XlsxCellPrimitive[]
}

export interface XlsxExtractedSheet {
  name: string
  sheetId: string
  rowStart: number
  rowEnd: number
  colCount: number
  columns: string[]
  rows: XlsxExtractedRow[]
  formulas: Record<string, string>
  mergedCellRanges: string[]
  hasMoreRows: boolean
  colsTruncated: boolean
}

export interface XlsxExtractResult {
  format: 'xlsx'
  filePath: string
  outlineOnly: boolean
  workbookSummary: XlsxSheetSummary[]
  sheets: XlsxExtractedSheet[]
  missingSheets: string[]
  pagination: {
    rowStart: number
    rowLimit: number
    maxCols: number
  }
  truncated: boolean
  nextCursor: Record<string, number | string> | null
  hint: string | null
}

interface SheetDescriptor {
  name: string
  sheetId: string
  rId: string
  targetPath: string
}

const CELL_REF_RE = /^([A-Za-z]+)(\d+)$/

function extractSpreadsheetRichText(containerEl: XmlElement): string {
  const parts: string[] = []
  for (const ch of containerEl.children) {
    if (ch.kind !== 'element') continue
    const local = xmlLocalName(ch.name)
    if (local === 't') {
      parts.push(getElementText(ch))
    } else if (local === 'r') {
      // Read only visible <r><t> runs, skipping Excel IME <rPh> phonetic ruby & <phoneticPr>.
      for (const rChild of ch.children) {
        if (rChild.kind === 'element' && xmlLocalName(rChild.name) === 't') {
          parts.push(getElementText(rChild))
        }
      }
    }
  }
  return parts.join('')
}

function parseSharedStrings(buf: Buffer | undefined): string[] {
  if (!buf) return []
  const out: string[] = []
  try {
    const root = parseXmlDocument(buf.toString('utf8'))
    for (const siEl of childElements(root, 'si')) {
      out.push(extractSpreadsheetRichText(siEl))
    }
  } catch {
    // Graceful fallback if sharedStrings.xml is unreadable.
  }
  return out
}

function parseWorkbookDescriptors(entryMap: ReadonlyMap<string, Buffer>): SheetDescriptor[] {
  const wbBuf = entryMap.get('xl/workbook.xml')
  const relsBuf = entryMap.get('xl/_rels/workbook.xml.rels')
  if (!wbBuf || !relsBuf) {
    throw new Error('Invalid .xlsx workbook: missing xl/workbook.xml or xl/_rels/workbook.xml.rels')
  }
  const wbRoot = parseXmlDocument(wbBuf.toString('utf8'))
  const relsRoot = parseXmlDocument(relsBuf.toString('utf8'))
  const relMap = new Map<string, string>()
  for (const rel of childElements(relsRoot, 'Relationship')) {
    const id = getAttr(rel, 'Id')
    const target = getAttr(rel, 'Target')
    if (id && target) relMap.set(id, resolveZipTarget('xl', target))
  }
  const sheetsEl = firstChildElement(wbRoot, 'sheets')
  if (!sheetsEl) return []
  const descriptors: SheetDescriptor[] = []
  for (const sh of childElements(sheetsEl, 'sheet')) {
    const name = getAttr(sh, 'name') ?? ''
    const sheetId = getAttr(sh, 'sheetId') ?? ''
    const rId = getAttr(sh, 'r:id') ?? getAttr(sh, 'id') ?? ''
    const targetPath = relMap.get(rId) ?? ''
    if (name && targetPath) descriptors.push({ name, sheetId, rId, targetPath })
  }
  return descriptors
}

function decodeCellValue(
  cEl: XmlElement,
  sharedStrings: readonly string[],
): { value: XlsxCellPrimitive; formula: string | null } {
  const cellType = getAttr(cEl, 't') ?? ''
  const fEl = firstChildElement(cEl, 'f')
  const rawFormula = fEl ? getElementText(fEl).trim() : ''
  const formula = rawFormula
    ? rawFormula.startsWith('=')
      ? rawFormula
      : `=${rawFormula}`
    : null

  if (cellType === 'inlineStr') {
    const isEl = firstChildElement(cEl, 'is')
    if (!isEl) return { value: null, formula }
    return { value: extractSpreadsheetRichText(isEl), formula }
  }

  const vEl = firstChildElement(cEl, 'v')
  if (!vEl) return { value: null, formula }
  const rawVal = getElementText(vEl)

  if (cellType === 's') {
    const idx = parseInt(rawVal, 10)
    return {
      value: Number.isFinite(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx]! : rawVal,
      formula,
    }
  }
  if (cellType === 'b') {
    return { value: rawVal === '1' || rawVal.toLowerCase() === 'true', formula }
  }
  if (cellType === 'e' || cellType === 'str') {
    return { value: rawVal, formula }
  }

  if (rawVal.trim() === '') return { value: null, formula }
  const num = Number(rawVal)
  return { value: Number.isFinite(num) ? num : rawVal, formula }
}

interface ParsedWorksheet {
  summary: XlsxSheetSummary
  rowsByNum: Map<number, Map<number, XlsxCellPrimitive>>
  formulasByCell: Map<string, { row: number; col: number; formula: string }>
}

function parseWorksheet(desc: SheetDescriptor, sheetBuf: Buffer, sharedStrings: readonly string[]): ParsedWorksheet {
  const root = parseXmlDocument(sheetBuf.toString('utf8'))
  const rowsByNum = new Map<number, Map<number, XlsxCellPrimitive>>()
  const formulasByCell = new Map<string, { row: number; col: number; formula: string }>()
  let maxRow = 0
  let maxCol = 0
  let nonEmptyCellCount = 0
  let formulaCount = 0

  const sheetData = firstChildElement(root, 'sheetData')
  if (sheetData) {
    let implicitRow = 0
    for (const rowEl of childElements(sheetData, 'row')) {
      const rAttr = getAttr(rowEl, 'r')
      const rowNum = rAttr && /^\d+$/.test(rAttr) ? parseInt(rAttr, 10) : implicitRow + 1
      implicitRow = rowNum
      let implicitCol = 0

      for (const cEl of childElements(rowEl, 'c')) {
        const ref = getAttr(cEl, 'r')
        let colIdx = implicitCol + 1
        let actualRow = rowNum
        if (ref) {
          const m = CELL_REF_RE.exec(ref)
          if (m) {
            colIdx = colToIndex(m[1]!)
            actualRow = parseInt(m[2]!, 10)
          }
        }
        implicitCol = colIdx
        const { value, formula } = decodeCellValue(cEl, sharedStrings)
        if (formula !== null) {
          formulaCount += 1
          const cellRef = ref ?? `${indexToCol(colIdx)}${actualRow}`
          formulasByCell.set(cellRef, { row: actualRow, col: colIdx, formula })
        }
        if (value !== null || formula !== null) {
          nonEmptyCellCount += 1
          if (actualRow > maxRow) maxRow = actualRow
          if (colIdx > maxCol) maxCol = colIdx
          let rowMap = rowsByNum.get(actualRow)
          if (!rowMap) {
            rowMap = new Map<number, XlsxCellPrimitive>()
            rowsByNum.set(actualRow, rowMap)
          }
          rowMap.set(colIdx, value)
        }
      }
    }
  }

  const mergedCellRanges: string[] = []
  const mergeCellsEl = firstChildElement(root, 'mergeCells')
  if (mergeCellsEl) {
    for (const mc of childElements(mergeCellsEl, 'mergeCell')) {
      const ref = getAttr(mc, 'ref')
      if (ref) mergedCellRanges.push(ref)
    }
  }

  let dataValidationCount = 0
  walkElements(root, (node) => {
    if (xmlLocalName(node.name) === 'dataValidation') dataValidationCount += 1
  })

  return {
    summary: {
      name: desc.name,
      sheetId: desc.sheetId,
      rowCount: maxRow,
      colCount: maxCol,
      nonEmptyCellCount,
      mergedCellRanges,
      formulaCount,
      dataValidationCount,
    },
    rowsByNum,
    formulasByCell,
  }
}

export function extractXlsxFromBuffer(
  buf: Buffer,
  filePath: string,
  opts: Partial<OfficeExtractInput> = {},
): XlsxExtractResult {
  const entries = readZipEntries(buf)
  const entryMap = buildEntryMap(entries)
  const descriptors = parseWorkbookDescriptors(entryMap)
  const sharedStrings = parseSharedStrings(entryMap.get('xl/sharedStrings.xml'))

  const outlineOnly = opts.outlineOnly ?? false
  const rowStart = Math.max(1, Math.floor(opts.rowStart ?? 1))
  const rowLimit = Math.max(1, Math.min(500, Math.floor(opts.rowLimit ?? 50)))
  const maxCols = Math.max(1, Math.min(200, Math.floor(opts.maxCols ?? 30)))
  const includeFormulas = opts.includeFormulas ?? true
  const budget = createCharBudget(opts.maxChars)

  const parsedMap = new Map<string, ParsedWorksheet>()
  const workbookSummary: XlsxSheetSummary[] = []
  for (const desc of descriptors) {
    const sheetBuf = entryMap.get(desc.targetPath)
    if (!sheetBuf) continue
    const parsed = parseWorksheet(desc, sheetBuf, sharedStrings)
    parsedMap.set(desc.name, parsed)
    workbookSummary.push(parsed.summary)
    budget.account(desc.name.length + parsed.summary.mergedCellRanges.join(',').length + 32)
  }

  const missingSheets: string[] = []
  let targetDescriptors = descriptors
  if (opts.sheets && opts.sheets.length > 0) {
    const selected: SheetDescriptor[] = []
    for (const wanted of opts.sheets) {
      const exact = descriptors.find((d) => d.name === wanted)
      const ci = exact ?? descriptors.find((d) => d.name.toLowerCase() === wanted.toLowerCase())
      if (ci) {
        if (!selected.includes(ci)) selected.push(ci)
      } else {
        missingSheets.push(wanted)
      }
    }
    targetDescriptors = selected
  }

  const sheets: XlsxExtractedSheet[] = []
  let nextCursor: Record<string, number | string> | null = null

  if (!outlineOnly) {
    const requestedEndRow = rowStart + rowLimit - 1
    for (const desc of targetDescriptors) {
      if (budget.truncated) {
        if (!nextCursor) nextCursor = { sheet: desc.name, rowStart, rowLimit }
        break
      }
      const parsed = parsedMap.get(desc.name)
      if (!parsed) continue

      const effectiveCols = Math.min(parsed.summary.colCount, maxCols)
      const colsTruncated = parsed.summary.colCount > maxCols
      const columns = Array.from({ length: effectiveCols }, (_, i) => indexToCol(i + 1))

      const sortedRowNums = [...parsed.rowsByNum.keys()]
        .filter((r) => r >= rowStart && r <= requestedEndRow)
        .sort((a, b) => a - b)

      const extractedRows: XlsxExtractedRow[] = []
      let lastReturnedRow = rowStart - 1

      for (const rNum of sortedRowNums) {
        const rowMap = parsed.rowsByNum.get(rNum)!
        const values: XlsxCellPrimitive[] = []
        let rowChars = 8
        for (let c = 1; c <= effectiveCols; c += 1) {
          const val = rowMap.has(c) ? rowMap.get(c)! : null
          values.push(val)
          rowChars += val === null ? 4 : String(val).length + 2
        }
        if (!budget.canFit(rowChars) && extractedRows.length > 0) {
          budget.truncated = true
          nextCursor = { sheet: desc.name, rowStart: rNum, rowLimit }
          break
        }
        budget.account(rowChars)
        extractedRows.push({ rowNumber: rNum, values })
        lastReturnedRow = rNum
      }

      const formulas: Record<string, string> = {}
      if (includeFormulas) {
        for (const [cellRef, info] of parsed.formulasByCell.entries()) {
          if (info.row >= rowStart && info.row <= Math.max(lastReturnedRow, requestedEndRow) && info.col <= effectiveCols) {
            if (!budget.canFit(cellRef.length + info.formula.length + 6)) {
              budget.truncated = true
              break
            }
            budget.account(cellRef.length + info.formula.length + 6)
            formulas[cellRef] = info.formula
          }
        }
      }

      const hasMoreRows = parsed.summary.rowCount > Math.max(lastReturnedRow, requestedEndRow) ||
        (sortedRowNums.length > 0 && lastReturnedRow < sortedRowNums[sortedRowNums.length - 1]!)
      if (hasMoreRows && !nextCursor) {
        nextCursor = { sheet: desc.name, rowStart: Math.max(lastReturnedRow + 1, rowStart + rowLimit), rowLimit }
      }

      sheets.push({
        name: desc.name,
        sheetId: desc.sheetId,
        rowStart,
        rowEnd: lastReturnedRow >= rowStart ? lastReturnedRow : rowStart - 1,
        colCount: effectiveCols,
        columns,
        rows: extractedRows,
        formulas,
        mergedCellRanges: parsed.summary.mergedCellRanges,
        hasMoreRows,
        colsTruncated,
      })
    }
  }

  const hint = budget.truncated
    ? `Output truncated at maxChars=${budget.maxChars}. Filter via sheets=[...] or continue with nextCursor=${JSON.stringify(nextCursor)}.`
    : nextCursor
      ? `More rows available. Continue with nextCursor=${JSON.stringify(nextCursor)}.`
      : null

  return {
    format: 'xlsx',
    filePath,
    outlineOnly,
    workbookSummary,
    sheets,
    missingSheets,
    pagination: { rowStart, rowLimit, maxCols },
    truncated: budget.truncated,
    nextCursor,
    hint,
  }
}
