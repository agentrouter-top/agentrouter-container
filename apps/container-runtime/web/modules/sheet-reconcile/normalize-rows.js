// Sheet row normalization (bank, invoice, and generic tabular ledgers).

import { classifySheetKind, mapHeaderColumns } from './headers-and-sheets.js'
import {
  normalizeDateString,
  normalizeInvoiceNo,
  parseTaxRateBps,
  parseYuanToFen,
} from './parse-and-format.js'

export function normalizeSheetRows(source) {
  const rows2d = Array.isArray(source?.rows) ? source.rows : []
  if (rows2d.length < 2) {
    return {
      sheetKind: source?.sheetKindHint ?? classifySheetKind(source?.sheetName, source?.fileName, rows2d[0] ?? []),
      rawHeaders: Array.isArray(rows2d[0]) ? rows2d[0].map((c) => String(c ?? '').trim()) : [],
      rows: [],
    }
  }

  const headerRow = rows2d[0].map((c) => String(c ?? '').trim())
  const { rawHeaders, fieldToIndex } = mapHeaderColumns(headerRow)
  const sheetKind = source?.sheetKindHint ?? classifySheetKind(source?.sheetName, source?.fileName, rawHeaders)
  const sheetId =
    sheetKind === 'bank'
      ? 'bank'
      : sheetKind === 'invoice'
        ? 'invoice'
        : String(source?.fileId || source?.sheetName || 'generic')
  const sheetName =
    String(source?.sheetName || '').trim() ||
    (sheetKind === 'bank'
      ? '银行流水明细'
      : sheetKind === 'invoice'
        ? '报销与发票台账'
        : '数据明细')
  const sourceFileId = String(source?.fileId ?? '')
  const sourceSpaceScope = source?.spaceScope ?? 'project'

  const fallbackPrefix =
    source?.rowIdPrefix ||
    (sheetKind === 'bank'
      ? 'BNK'
      : sheetKind === 'invoice'
        ? 'INV'
        : Number.isInteger(source?.sheetIndex) && source.sheetIndex > 1
          ? `S${source.sheetIndex}`
          : 'ROW')

  const getCell = (row, field) => {
    const idx = fieldToIndex[field]
    return idx === undefined ? '' : String(row[idx] ?? '').trim()
  }

  const normalized = []
  for (let i = 1; i < rows2d.length; i++) {
    const row = Array.isArray(rows2d[i]) ? rows2d[i] : []
    const isBlankRow = row.every((c) => String(c ?? '').trim() === '')
    if (isBlankRow) continue

    const rowIndex = normalized.length + 1
    const rawRowId = getCell(row, 'rowId')
    const rowId = rawRowId || `${fallbackPrefix}-${String(rowIndex).padStart(3, '0')}`
    const date = normalizeDateString(getCell(row, 'date'))
    const counterparty = getCell(row, 'counterparty')
    const summary = getCell(row, 'summary')
    const category = getCell(row, 'category')

    const outflowFen = parseYuanToFen(getCell(row, 'outflow'))
    const inflowFen = parseYuanToFen(getCell(row, 'inflow'))

    let direction = 'outflow'
    let amountFen = 0
    if (outflowFen !== null && outflowFen !== 0) {
      direction = outflowFen < 0 ? 'inflow' : 'outflow'
      amountFen = Math.abs(outflowFen)
    } else if (inflowFen !== null && inflowFen !== 0) {
      direction = inflowFen < 0 ? 'outflow' : 'inflow'
      amountFen = Math.abs(inflowFen)
    } else if (outflowFen !== null) {
      amountFen = outflowFen
    }

    const exclTaxFen = parseYuanToFen(getCell(row, 'exclTaxFen'))
    const taxFen = parseYuanToFen(getCell(row, 'taxFen'))
    const taxRateBps = parseTaxRateBps(getCell(row, 'taxRateBps'))
    const rawInvoiceCell = getCell(row, 'invoiceNo')
    const hasInvoiceCol = 'invoiceNo' in fieldToIndex
    const invoiceNo = normalizeInvoiceNo(rawInvoiceCell)
    const matchedRef = getCell(row, 'matchedRef') || null

    const rawCells = {}
    for (let c = 0; c < rawHeaders.length; c++) {
      const h = rawHeaders[c]
      if (!h) continue
      rawCells[h] = String(row[c] ?? '').trim()
    }

    normalized.push({
      // Unique across multi-file / multi-sheet uploads: fallback ids (BNK-001...) restart in every file.
      rowKey: `${sheetId}:${sourceFileId}:${sheetName}:${rowIndex}`,
      sourceFileId,
      sourceSpaceScope,
      sheetId,
      sheetName,
      rowIndex,
      rowId,
      date,
      counterparty,
      summary,
      category,
      direction,
      amountFen,
      exclTaxFen,
      taxFen,
      taxRateBps,
      invoiceNo,
      hasInvoiceColumn: hasInvoiceCol,
      matchedRef,
      rawCells,
      reconcileStatus: 'unreconciled',
      matchedPartnerId: null,
      varianceFen: 0,
      anomalies: [],
    })
  }

  return { sheetKind, rawHeaders, rows: normalized }
}
