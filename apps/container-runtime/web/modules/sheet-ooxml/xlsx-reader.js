// OOXML `.xlsx` parser delegating to the lazy `@borgar/xlsx-convert` + `numfmt` vendor bundle
// after enforcing hard PKZIP decompression & CRC-32 guards via `zip-codec.js`.
import { loadSheetEngine } from './engine-loader.js'
import { excelSerialToIsoDate, parseCellRef, parseMergeRange } from './xml-utils.js'
import {
  LegacyXlsFormatError,
  TEXT_ENCODER,
  UTF8_DECODER,
  isLegacyXlsBuffer,
  toUint8Array,
  unzipEntries,
  zipEntries,
} from './zip-codec.js'

const EXPLICIT_CURRENCY_FMT_RE = /[¥￥$€£]|\[\$(?:RMB|CNY|USD|EUR|GBP)/i

function hasZipEntry(entryMap, targetPath) {
  const lower = targetPath.replace(/^\/+/, '').toLowerCase()
  for (const key of entryMap.keys()) {
    if (key.replace(/^\/+/, '').toLowerCase() === lower) return true
  }
  return false
}

function toExactArrayBuffer(bytes) {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
}

async function prepareConvertibleXlsxBuffer(rawBytes, entryMap) {
  if (hasZipEntry(entryMap, '_rels/.rels')) {
    return toExactArrayBuffer(rawBytes)
  }
  if (!hasZipEntry(entryMap, 'xl/workbook.xml')) {
    throw new Error('Invalid XLSX workbook: missing xl/workbook.xml')
  }
  // Minimal synthetic ZIPs (e.g. unit fixtures without root `_rels/.rels`) get standard OOXML rels injected.
  const patched = new Map(entryMap)
  patched.set(
    '_rels/.rels',
    TEXT_ENCODER.encode(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
        '</Relationships>',
    ),
  )
  const wbRelsBytes = patched.get('xl/_rels/workbook.xml.rels')
  if (wbRelsBytes) {
    const fixedRels = UTF8_DECODER.decode(wbRelsBytes).replace(
      /<Relationship\b((?:(?!Type=)[^>])*?)Target="([^"]*)"([^>]*?)\/>/g,
      (_m, pre, target, post) => {
        const relType = target.includes('styles')
          ? 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles'
          : target.includes('sharedStrings')
            ? 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings'
            : 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet'
        return `<Relationship${pre}Type="${relType}" Target="${target}"${post}/>`
      },
    )
    patched.set('xl/_rels/workbook.xml.rels', TEXT_ENCODER.encode(fixedRels))
  }
  const repacked = await zipEntries(patched)
  return toExactArrayBuffer(repacked)
}

function formatJsfCellValue(cell, styles, engine, options) {
  if (!cell || typeof cell !== 'object') return ''
  const rawVal = cell.v

  if (rawVal === undefined || rawVal === null || rawVal === '') {
    const formula = typeof cell.f === 'string' ? cell.f.trim() : ''
    if (formula) return formula.startsWith('=') ? formula : `=${formula}`
    return ''
  }
  if (typeof rawVal === 'boolean') return rawVal ? 'TRUE' : 'FALSE'

  if (typeof rawVal === 'string') {
    if (cell.t === 'd') {
      const isoMatch = rawVal.match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}))?/)
      if (isoMatch) {
        return isoMatch[2] && isoMatch[2] !== '00:00' ? `${isoMatch[1]} ${isoMatch[2]}` : isoMatch[1]
      }
    }
    return rawVal
  }

  if (typeof rawVal === 'number' && Number.isFinite(rawVal)) {
    const style = typeof cell.s === 'number' ? styles?.[cell.s] : null
    const fmt = typeof style?.numberFormat === 'string' ? style.numberFormat.trim() : ''

    if (fmt && !/^general$/i.test(fmt)) {
      if (engine.isDateFormat(fmt)) {
        if (rawVal > 0 && rawVal < 2_958_466) return excelSerialToIsoDate(rawVal)
        if (rawVal === 0) {
          const info = engine.getFormatInfo(fmt)
          if (info?.type === 'time') return '00:00'
        }
        return String(rawVal)
      }
      if (engine.isPercentFormat(fmt)) {
        try {
          return engine.formatNumfmt(fmt, rawVal)
        } catch {
          return String(rawVal)
        }
      }
      const info = engine.getFormatInfo(fmt)
      const isCurrency = info?.type === 'currency' || EXPLICIT_CURRENCY_FMT_RE.test(fmt)
      if (isCurrency || options?.formatNumbers === true) {
        try {
          return engine.formatNumfmt(fmt, rawVal)
        } catch {
          return String(rawVal)
        }
      }
    }
    return String(rawVal)
  }

  return String(rawVal)
}

function convertJsfSheetToParsed(jsfSheet, styles, engine, options) {
  const rowsByIndex = new Map()
  let maxRowSeen = -1
  const cells = jsfSheet?.cells && typeof jsfSheet.cells === 'object' ? jsfSheet.cells : {}

  for (const [ref, cell] of Object.entries(cells)) {
    const pos = parseCellRef(ref)
    if (!pos) continue
    const formatted = formatJsfCellValue(cell, styles, engine, options)
    if (formatted === '') continue
    if (pos.r > maxRowSeen) maxRowSeen = pos.r
    let rowArr = rowsByIndex.get(pos.r)
    if (!rowArr) {
      rowArr = []
      rowsByIndex.set(pos.r, rowArr)
    }
    while (rowArr.length <= pos.c) rowArr.push('')
    rowArr[pos.c] = formatted
  }

  const rows = []
  for (let r = 0; r <= maxRowSeen; r++) {
    const row = rowsByIndex.get(r) ?? []
    let lastNonEmpty = row.length - 1
    while (lastNonEmpty >= 0 && (row[lastNonEmpty] ?? '') === '') lastNonEmpty--
    rows.push(lastNonEmpty >= 0 ? row.slice(0, lastNonEmpty + 1) : [])
  }
  while (rows.length > 0 && rows[rows.length - 1].length === 0) rows.pop()

  const rawMerges = Array.isArray(jsfSheet?.merges) ? jsfSheet.merges : []
  const allMerges = []
  const seenMerges = new Set()
  for (const ref of rawMerges) {
    const parsed = parseMergeRange(ref)
    if (!parsed) continue
    const key = `${parsed.s.r},${parsed.s.c}:${parsed.e.r},${parsed.e.c}`
    if (seenMerges.has(key)) continue
    seenMerges.add(key)
    allMerges.push(parsed)
  }

  // Extend rows only for bounded vertical merges starting within populated data (guards against template tail merges)
  const lastDataRow = rows.length - 1
  if (lastDataRow >= 0) {
    let extendedLastRow = lastDataRow
    for (const mg of allMerges) {
      if (mg.s.r <= lastDataRow && mg.e.r > extendedLastRow && mg.e.r - mg.s.r <= 100 && mg.e.r <= lastDataRow + 50) {
        extendedLastRow = mg.e.r
      }
    }
    while (rows.length <= extendedLastRow) rows.push([])
  }

  const totalRows = rows.length
  let maxDataCol = 0
  for (const row of rows) {
    if (row.length > maxDataCol) maxDataCol = row.length
  }

  const merges = []
  let totalCols = maxDataCol
  const colGuardLimit = Math.max(maxDataCol + 50, 200)
  for (const mg of allMerges) {
    if (totalRows > 0 && mg.s.r >= totalRows) continue
    merges.push(mg)
    if (mg.e.c < colGuardLimit && mg.e.c + 1 > totalCols) totalCols = mg.e.c + 1
  }

  return {
    name: String(jsfSheet?.name || 'Sheet1'),
    rows,
    merges,
    totalRows,
    totalCols,
  }
}

/**
 * Parse an `.xlsx` workbook buffer asynchronously via the self-hosted `@borgar/xlsx-convert` + `numfmt` engine
 * into `{ sheets: [{ name, rows, merges, totalRows, totalCols }] }`.
 */
export async function parseXlsxBuffer(input, options = {}) {
  const rawBytes = toUint8Array(input)
  if (isLegacyXlsBuffer(rawBytes)) throw new LegacyXlsFormatError()

  // Enforce ZIP-bomb & CRC-32 limits before handing bytes to the OOXML engine.
  const entryMap = await unzipEntries(rawBytes, options?.zipLimits)
  const arrayBuffer = await prepareConvertibleXlsxBuffer(rawBytes, entryMap)
  const engine = await loadSheetEngine()
  const wb = await engine.convertBinary(arrayBuffer, 'workbook.xlsx', {
    cellFormulas: true,
    skipMerged: true,
    skipStyledEmptyCells: true,
    reportUnsupported: false,
  })

  const styles = Array.isArray(wb?.styles) ? wb.styles : []
  const jsfSheets = Array.isArray(wb?.sheets) ? wb.sheets : []
  const sheets = jsfSheets.map((sh) => convertJsfSheetToParsed(sh, styles, engine, options))
  return { sheets }
}
