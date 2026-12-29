// UTF-8 / GB18030 CSV decoder, sync + async RFC 4180 parsers, and formula-injection-safe CSV exporter.
import { getCachedPapa, loadSheetEngine } from './engine-loader.js'
import { TEXT_ENCODER, UTF8_FATAL_DECODER, getGb18030Decoder, toUint8Array } from './zip-codec.js'

/**
 * Decode CSV bytes: strip UTF-8 BOM, try UTF-8 fatal decode, fall back to GB18030/GBK.
 */
export function decodeCsvBuffer(input) {
  if (typeof input === 'string') {
    return {
      text: input.charCodeAt(0) === 0xfeff ? input.slice(1) : input,
      encoding: 'utf-8',
    }
  }
  let bytes = toUint8Array(input)
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    bytes = bytes.subarray(3)
  }
  try {
    return { text: UTF8_FATAL_DECODER.decode(bytes), encoding: 'utf-8' }
  } catch {
    return { text: getGb18030Decoder().decode(bytes), encoding: 'gb18030' }
  }
}

function normalizePapaRows(data) {
  const rows = Array.isArray(data)
    ? data.map((r) => (Array.isArray(r) ? r.map((v) => (v === null || v === undefined ? '' : String(v))) : []))
    : []
  while (
    rows.length > 0 &&
    (rows[rows.length - 1].length === 0 ||
      (rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === ''))
  ) {
    rows.pop()
  }
  return rows
}

/**
 * Parse CSV/TSV asynchronously via the self-hosted `papaparse` engine with UTF-8 BOM
 * stripping and automatic UTF-8 / GB18030 decoding.
 */
export async function parseCsvBufferAsync(input, options = {}) {
  const { text } = decodeCsvBuffer(input)
  if (!text) return []
  const engine = await loadSheetEngine()
  const delimiter = typeof options?.delimiter === 'string' ? options.delimiter : ','
  const parsed = engine.Papa.parse(text, { delimiter, skipEmptyLines: false })
  return normalizePapaRows(parsed?.data)
}

/**
 * Synchronous RFC 4180 CSV parser supporting UTF-8 BOM, UTF-8/GB18030 auto-fallback,
 * quoted fields, escaped quotes (""), embedded newlines, and CRLF/LF.
 * Delegates to `papaparse` once the lazy spreadsheet engine is loaded.
 */
export function parseCsvBuffer(input) {
  const { text } = decodeCsvBuffer(input)
  if (!text) return []
  const cachedPapa = getCachedPapa()
  if (cachedPapa) {
    const parsed = cachedPapa.parse(text, { delimiter: ',', skipEmptyLines: false })
    return normalizePapaRows(parsed?.data)
  }

  const rows = []
  let row = []
  let cell = ''
  let inQuotes = false

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        cell += ch
      }
      continue
    }

    if (ch === '"' && cell.length === 0) {
      inQuotes = true
    } else if (ch === ',') {
      row.push(cell)
      cell = ''
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else if (ch === '\n') {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else {
      cell += ch
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell)
    rows.push(row)
  }

  while (rows.length > 0 && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === '') {
    rows.pop()
  }

  return rows
}

/**
 * Neutralize potential CSV formula-injection payloads (`=`, `+`, `-`, `@`, `\t`, `\r`)
 * by prefixing `'` on non-numeric string values. Pure finite numeric cells stay clean.
 */
export function neutralizeCsvCell(value, isNumeric = false) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : ''
  }
  const str = String(value)
  if (isNumeric) {
    const trimmed = str.trim()
    if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed) && Number.isFinite(Number(trimmed))) {
      return trimmed
    }
  }
  const leading = str.trimStart()
  if (/^[=+\-@\t\r]/.test(str) || /^[=+\-@\t\r]/.test(leading)) {
    return `'${str}`
  }
  return str
}

function quoteCsvField(text) {
  if (/[,"\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`
  }
  return text
}

/**
 * Export rows (and optional header row) to UTF-8 BOM + RFC 4180 CSV bytes
 * with automatic CSV formula-injection neutralization.
 */
export function exportRowsToCsvBytes(rows, headers) {
  const allRows = []
  if (Array.isArray(headers) && headers.length > 0) allRows.push(headers)
  if (Array.isArray(rows)) {
    for (const row of rows) {
      if (Array.isArray(row)) allRows.push(row)
    }
  }

  const lines = allRows.map((row) =>
    row
      .map((cell) => {
        if (cell !== null && typeof cell === 'object' && 'value' in cell) {
          return quoteCsvField(neutralizeCsvCell(cell.value, Boolean(cell.numeric)))
        }
        if (typeof cell === 'number') {
          return quoteCsvField(neutralizeCsvCell(cell, true))
        }
        return quoteCsvField(neutralizeCsvCell(cell, false))
      })
      .join(','),
  )

  return TEXT_ENCODER.encode('\uFEFF' + lines.join('\r\n'))
}
