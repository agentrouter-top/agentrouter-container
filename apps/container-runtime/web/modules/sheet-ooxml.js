// Pure isomorphic (Node 24 + Browser) PKZIP, OOXML (.xlsx), and CSV parser/exporter.
// Zero third-party or vendor bundle dependencies.

const TEXT_ENCODER = new TextEncoder()
const UTF8_DECODER = new TextDecoder('utf-8')
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true })

let cachedGb18030Decoder = null
function getGb18030Decoder() {
  if (!cachedGb18030Decoder) {
    cachedGb18030Decoder = new TextDecoder('gb18030')
  }
  return cachedGb18030Decoder
}

function isNodeRuntime() {
  return typeof process !== 'undefined' && Boolean(process.versions && process.versions.node)
}

let cachedNodeZlibPromise = null
async function getNodeZlib() {
  if (!cachedNodeZlibPromise) {
    const spec = 'node:' + 'zlib'
    cachedNodeZlibPromise = import(spec)
  }
  return cachedNodeZlibPromise
}

function toUint8Array(input) {
  if (input instanceof Uint8Array) return input
  if (input instanceof ArrayBuffer) return new Uint8Array(input)
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
  }
  if (typeof input === 'string') return TEXT_ENCODER.encode(input)
  throw new TypeError('Expected Uint8Array, ArrayBuffer, ArrayBufferView, or string')
}

// ---- IEEE 802.3 CRC-32 ---------------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

export function crc32(bytes) {
  const data = toUint8Array(bytes)
  let c = 0xffffffff
  for (let i = 0; i < data.length; i++) {
    c = CRC32_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

// ---- Isomorphic deflate-raw / inflate-raw ---------------------------------------------------------------

async function collectReadableStreamBytes(readable, maxBytes = Infinity) {
  const reader = readable.getReader()
  const chunks = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (value && value.byteLength > 0) {
      total += value.byteLength
      if (total > maxBytes) {
        // Abort the (de)compression stream as soon as the cap is exceeded (zip-bomb defence).
        try {
          await reader.cancel()
        } catch {
          // ignore
        }
        throw new ZipLimitError('ZIP entry inflates beyond the allowed size limit')
      }
      chunks.push(value)
    }
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

async function runWebTransformStream(stream, data, maxBytes = Infinity) {
  const writer = stream.writable.getWriter()
  const readPromise = collectReadableStreamBytes(stream.readable, maxBytes)
  // Swallow writer-side rejections caused by the reader aborting; the read promise carries the real error.
  const writePromise = (async () => {
    await writer.write(data)
    await writer.close()
  })().catch(() => {})
  try {
    return await readPromise
  } finally {
    await writePromise
  }
}

async function deflateRaw(bytes) {
  if (isNodeRuntime()) {
    const zlib = await getNodeZlib()
    return new Uint8Array(zlib.deflateRawSync(bytes))
  }
  if (typeof CompressionStream === 'function') {
    try {
      const stream = new CompressionStream('deflate-raw')
      return await runWebTransformStream(stream, bytes)
    } catch {
      return null
    }
  }
  return null
}

async function inflateRaw(bytes, maxOutputLength = Infinity) {
  if (isNodeRuntime()) {
    const zlib = await getNodeZlib()
    try {
      const opts = Number.isFinite(maxOutputLength) ? { maxOutputLength: Math.max(1, maxOutputLength) } : {}
      return new Uint8Array(zlib.inflateRawSync(bytes, opts))
    } catch (err) {
      if (err?.code === 'ERR_BUFFER_TOO_LARGE') {
        throw new ZipLimitError('ZIP entry inflates beyond the allowed size limit')
      }
      throw err
    }
  }
  if (typeof DecompressionStream === 'function') {
    const stream = new DecompressionStream('deflate-raw')
    return await runWebTransformStream(stream, bytes, maxOutputLength)
  }
  throw new Error('DecompressionStream("deflate-raw") is unavailable in this environment')
}

// ---- PKZIP Reader & Writer ------------------------------------------------------------------------------

/** Hard caps protecting viewers from decompression bombs (declared AND actual sizes are enforced). */
export const ZIP_MAX_ENTRY_BYTES = 64 * 1024 * 1024
export const ZIP_MAX_TOTAL_BYTES = 192 * 1024 * 1024
export const ZIP_MAX_ENTRIES = 4096

export class ZipLimitError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ZipLimitError'
    this.code = 'zip_limit_exceeded'
  }
}

export class LegacyXlsFormatError extends Error {
  constructor() {
    super('请先将 .xls 另存为 .xlsx 后上传')
    this.name = 'LegacyXlsFormatError'
    this.code = 'legacy_xls_format'
  }
}

/** Detect the OLE2 compound-document header used by legacy binary `.xls` workbooks. */
export function isLegacyXlsBuffer(input) {
  const b = toUint8Array(input)
  return b.length >= 4 && b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0
}

function readUint16LE(view, offset) {
  return view.getUint16(offset, true)
}

function readUint32LE(view, offset) {
  return view.getUint32(offset, true)
}

function writeUint16LE(view, offset, value) {
  view.setUint16(offset, value & 0xffff, true)
}

function writeUint32LE(view, offset, value) {
  view.setUint32(offset, value >>> 0, true)
}

function findEocdOffset(bytes, view) {
  const minOffset = Math.max(0, bytes.length - 65557)
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      bytes[i + 2] === 0x05 &&
      bytes[i + 3] === 0x06
    ) {
      const commentLen = readUint16LE(view, i + 20)
      if (i + 22 + commentLen === bytes.length) {
        return i
      }
    }
  }
  return -1
}

/**
 * Unpack a PKZIP archive asynchronously into a Map<entryPath, Uint8Array>.
 */
export async function unzipEntries(input, limits = {}) {
  const maxEntryBytes = Number.isFinite(limits?.maxEntryBytes) ? limits.maxEntryBytes : ZIP_MAX_ENTRY_BYTES
  const maxTotalBytes = Number.isFinite(limits?.maxTotalBytes) ? limits.maxTotalBytes : ZIP_MAX_TOTAL_BYTES
  const bytes = toUint8Array(input)
  if (isLegacyXlsBuffer(bytes)) throw new LegacyXlsFormatError()
  if (bytes.length < 22) {
    throw new Error('Invalid ZIP buffer: too short')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const eocdOffset = findEocdOffset(bytes, view)
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP buffer: End of Central Directory not found')
  }

  const totalEntries = readUint16LE(view, eocdOffset + 10)
  const cdSize = readUint32LE(view, eocdOffset + 12)
  const cdOffset = readUint32LE(view, eocdOffset + 16)
  if (cdOffset + cdSize > bytes.length) {
    throw new Error('Invalid ZIP buffer: Central Directory out of bounds')
  }

  if (totalEntries > ZIP_MAX_ENTRIES) {
    throw new ZipLimitError(`ZIP contains too many entries (${totalEntries})`)
  }

  const entries = new Map()
  let cursor = cdOffset
  let totalUncompressed = 0
  for (let idx = 0; idx < totalEntries; idx++) {
    if (cursor + 46 > bytes.length || readUint32LE(view, cursor) !== 0x02014b50) {
      throw new Error(`Invalid ZIP Central Directory header at offset ${cursor}`)
    }
    const method = readUint16LE(view, cursor + 10)
    const expectedCrc = readUint32LE(view, cursor + 16)
    const compressedSize = readUint32LE(view, cursor + 20)
    const uncompressedSize = readUint32LE(view, cursor + 24)
    const fileNameLen = readUint16LE(view, cursor + 28)
    const extraLen = readUint16LE(view, cursor + 30)
    const commentLen = readUint16LE(view, cursor + 32)
    const localHeaderOffset = readUint32LE(view, cursor + 42)

    const nameStart = cursor + 46
    const fileName = UTF8_DECODER.decode(bytes.subarray(nameStart, nameStart + fileNameLen))
    cursor = nameStart + fileNameLen + extraLen + commentLen

    if (fileName.endsWith('/')) continue

    if (
      localHeaderOffset + 30 > bytes.length ||
      readUint32LE(view, localHeaderOffset) !== 0x04034b50
    ) {
      throw new Error(`Invalid ZIP Local File Header for "${fileName}"`)
    }
    const lhNameLen = readUint16LE(view, localHeaderOffset + 26)
    const lhExtraLen = readUint16LE(view, localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen
    const dataEnd = dataStart + compressedSize
    if (dataEnd > bytes.length) {
      throw new Error(`Invalid ZIP entry data bounds for "${fileName}"`)
    }

    if (uncompressedSize > maxEntryBytes) {
      throw new ZipLimitError(`ZIP entry "${fileName}" declares ${uncompressedSize} bytes (limit ${maxEntryBytes})`)
    }
    totalUncompressed += uncompressedSize
    if (totalUncompressed > maxTotalBytes) {
      throw new ZipLimitError(`ZIP declares more than ${maxTotalBytes} uncompressed bytes in total`)
    }

    const compressedSlice = bytes.subarray(dataStart, dataEnd)
    let uncompressed
    if (method === 0) {
      uncompressed = compressedSlice.slice()
    } else if (method === 8) {
      // Never trust the declared size: cap the real inflate output at the declared size (+1 byte so a
      // lying header is reported as a size mismatch rather than silently truncated).
      uncompressed = await inflateRaw(compressedSlice, uncompressedSize + 1)
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for "${fileName}"`)
    }

    if (uncompressed.length !== uncompressedSize) {
      throw new Error(
        `ZIP size mismatch for "${fileName}": expected ${uncompressedSize}, got ${uncompressed.length}`,
      )
    }
    if (expectedCrc !== 0) {
      const actualCrc = crc32(uncompressed)
      if (actualCrc !== expectedCrc) {
        throw new Error(
          `ZIP CRC-32 mismatch for "${fileName}": expected 0x${expectedCrc.toString(16)}, got 0x${actualCrc.toString(16)}`,
        )
      }
    }

    entries.set(fileName, uncompressed)
  }

  return entries
}

function normalizeZipEntryList(entries) {
  if (entries instanceof Map) {
    return Array.from(entries.entries()).map(([name, data]) => ({
      name,
      data: toUint8Array(data),
    }))
  }
  if (Array.isArray(entries)) {
    return entries.map((entry) => ({
      name: String(entry.name),
      data: toUint8Array(entry.data),
    }))
  }
  return Object.entries(entries).map(([name, data]) => ({
    name,
    data: toUint8Array(data),
  }))
}

/**
 * Pack entries asynchronously into a standard PKZIP buffer with UTF-8 flag (0x0800),
 * valid IEEE 802.3 CRC-32, and known sizes directly in Local File Headers.
 */
export async function zipEntries(entries) {
  const normalized = normalizeZipEntryList(entries)
  const localParts = []
  const centralParts = []
  let localOffset = 0
  let centralSize = 0

  // Fixed MS-DOS timestamp: 2026-12-25 12:00:00
  const dosTime = 0x6000
  const dosDate = 0x5d99

  for (const entry of normalized) {
    const nameBytes = TEXT_ENCODER.encode(entry.name)
    const rawData = entry.data
    const entryCrc = crc32(rawData)

    let method = 0
    let payload = rawData
    if (rawData.length > 0) {
      const deflated = await deflateRaw(rawData)
      if (deflated && deflated.length < rawData.length) {
        method = 8
        payload = deflated
      }
    }

    const flags = 0x0800 // UTF-8 filename; intentionally NO 0x0008 data-descriptor flag

    const localHeader = new Uint8Array(30 + nameBytes.length)
    const lhView = new DataView(localHeader.buffer)
    writeUint32LE(lhView, 0, 0x04034b50)
    writeUint16LE(lhView, 4, 20) // version needed: 2.0
    writeUint16LE(lhView, 6, flags)
    writeUint16LE(lhView, 8, method)
    writeUint16LE(lhView, 10, dosTime)
    writeUint16LE(lhView, 12, dosDate)
    writeUint32LE(lhView, 14, entryCrc)
    writeUint32LE(lhView, 18, payload.length)
    writeUint32LE(lhView, 22, rawData.length)
    writeUint16LE(lhView, 26, nameBytes.length)
    writeUint16LE(lhView, 28, 0)
    localHeader.set(nameBytes, 30)

    localParts.push(localHeader, payload)

    const cdHeader = new Uint8Array(46 + nameBytes.length)
    const cdView = new DataView(cdHeader.buffer)
    writeUint32LE(cdView, 0, 0x02014b50)
    writeUint16LE(cdView, 4, 20) // version made by
    writeUint16LE(cdView, 6, 20) // version needed
    writeUint16LE(cdView, 8, flags)
    writeUint16LE(cdView, 10, method)
    writeUint16LE(cdView, 12, dosTime)
    writeUint16LE(cdView, 14, dosDate)
    writeUint32LE(cdView, 16, entryCrc)
    writeUint32LE(cdView, 20, payload.length)
    writeUint32LE(cdView, 24, rawData.length)
    writeUint16LE(cdView, 28, nameBytes.length)
    writeUint16LE(cdView, 30, 0)
    writeUint16LE(cdView, 32, 0)
    writeUint16LE(cdView, 34, 0)
    writeUint16LE(cdView, 36, 0)
    writeUint32LE(cdView, 38, 0)
    writeUint32LE(cdView, 42, localOffset)
    cdHeader.set(nameBytes, 46)

    centralParts.push(cdHeader)
    localOffset += localHeader.length + payload.length
    centralSize += cdHeader.length
  }

  const eocd = new Uint8Array(22)
  const eocdView = new DataView(eocd.buffer)
  writeUint32LE(eocdView, 0, 0x06054b50)
  writeUint16LE(eocdView, 4, 0)
  writeUint16LE(eocdView, 6, 0)
  writeUint16LE(eocdView, 8, normalized.length)
  writeUint16LE(eocdView, 10, normalized.length)
  writeUint32LE(eocdView, 12, centralSize)
  writeUint32LE(eocdView, 16, localOffset)
  writeUint16LE(eocdView, 20, 0)

  const totalLength = localOffset + centralSize + eocd.length
  const out = new Uint8Array(totalLength)
  let pos = 0
  for (const part of localParts) {
    out.set(part, pos)
    pos += part.length
  }
  for (const part of centralParts) {
    out.set(part, pos)
    pos += part.length
  }
  out.set(eocd, pos)
  return out
}

// ---- XML Helpers & OOXML Parsing ------------------------------------------------------------------------

export function stripXmlControlChars(value) {
  return String(value ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
}

export function escapeXml(value) {
  return stripXmlControlChars(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

export function decodeXmlEntities(text) {
  return String(text ?? '').replace(
    /&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g,
    (full, entity) => {
      switch (entity) {
        case 'amp':
          return '&'
        case 'lt':
          return '<'
        case 'gt':
          return '>'
        case 'quot':
          return '"'
        case 'apos':
          return "'"
        default: {
          if (entity.startsWith('#x')) {
            const code = Number.parseInt(entity.slice(2), 16)
            return Number.isFinite(code) ? String.fromCodePoint(code) : full
          }
          if (entity.startsWith('#')) {
            const code = Number.parseInt(entity.slice(1), 10)
            return Number.isFinite(code) ? String.fromCodePoint(code) : full
          }
          return full
        }
      }
    },
  )
}

function parseXmlAttributes(attrText) {
  const attrs = {}
  const re = /([A-Za-z_][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  let m
  while ((m = re.exec(attrText)) !== null) {
    const key = m[1]
    const rawVal = m[2] !== undefined ? m[2] : (m[3] ?? '')
    const val = decodeXmlEntities(rawVal)
    attrs[key] = val
    const colonIdx = key.indexOf(':')
    if (colonIdx !== -1) {
      const localName = key.slice(colonIdx + 1)
      if (!(localName in attrs)) {
        attrs[localName] = val
      }
    }
  }
  return attrs
}

function extractTagTextRuns(xmlFragment) {
  const cleaned = xmlFragment.replace(/<(?:[A-Za-z0-9_]+:)?rPh\b[^>]*>[\s\S]*?<\/(?:[A-Za-z0-9_]+:)?rPh>/g, '')
  const parts = []
  const tRegex = /<(?:[A-Za-z0-9_]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?t>/g
  let m
  while ((m = tRegex.exec(cleaned)) !== null) {
    parts.push(decodeXmlEntities(m[1]))
  }
  return parts.join('')
}

function parseSharedStringsXml(xmlText) {
  const strings = []
  const siRegex = /<(?:[A-Za-z0-9_]+:)?si\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?si>/g
  let m
  while ((m = siRegex.exec(xmlText)) !== null) {
    strings.push(extractTagTextRuns(m[1]))
  }
  return strings
}

const BUILTIN_DATE_FMT_IDS = new Set([
  14, 15, 16, 17, 18, 19, 20, 21, 22,
  27, 28, 29, 30, 31, 32, 33, 34, 35, 36,
  45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58,
])

function isExcelDateFormatCode(formatCode) {
  if (!formatCode) return false
  const stripped = formatCode
    .replace(/\[[^\]]*\]/g, '')
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .toLowerCase()
  return /[yd]/.test(stripped) || (/m/.test(stripped) && /[\/\-年月]/.test(stripped))
}

function parseStylesDateFlags(stylesXml) {
  if (!stylesXml) return []
  const customFmts = new Map()
  const numFmtRegex = /<(?:[A-Za-z0-9_]+:)?numFmt\b([^>]*?)\/>/g
  let m
  while ((m = numFmtRegex.exec(stylesXml)) !== null) {
    const attrs = parseXmlAttributes(m[1])
    const id = Number.parseInt(attrs.numFmtId ?? '', 10)
    if (Number.isInteger(id)) {
      customFmts.set(id, attrs.formatCode ?? '')
    }
  }

  const cellXfsMatch = stylesXml.match(
    /<(?:[A-Za-z0-9_]+:)?cellXfs\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?cellXfs>/,
  )
  if (!cellXfsMatch) return []

  const dateFlags = []
  const xfRegex = /<(?:[A-Za-z0-9_]+:)?xf\b([^>]*?)(?:\/>|>[\s\S]*?<\/(?:[A-Za-z0-9_]+:)?xf>)/g
  let xfMatch
  while ((xfMatch = xfRegex.exec(cellXfsMatch[1])) !== null) {
    const attrs = parseXmlAttributes(xfMatch[1])
    const numFmtId = Number.parseInt(attrs.numFmtId ?? '0', 10)
    const fmtCode = customFmts.get(numFmtId)
    const isDate = BUILTIN_DATE_FMT_IDS.has(numFmtId) || isExcelDateFormatCode(fmtCode)
    dateFlags.push(isDate)
  }
  return dateFlags
}

export function excelSerialToIsoDate(serial) {
  if (typeof serial !== 'number' || !Number.isFinite(serial) || serial <= 0) return ''
  const wholeDays = Math.floor(serial)
  // Account for Excel 1900 leap-year bug (serial 60 = bogus 1900-02-29).
  const epochMs = wholeDays >= 60 ? Date.UTC(1899, 11, 30) : Date.UTC(1899, 11, 31)
  const dt = new Date(epochMs + wholeDays * 86_400_000)
  const year = dt.getUTCFullYear()
  const month = String(dt.getUTCMonth() + 1).padStart(2, '0')
  const day = String(dt.getUTCDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function colLettersToIndex(letters) {
  let idx = 0
  for (let i = 0; i < letters.length; i++) {
    const code = letters.charCodeAt(i)
    if (code >= 65 && code <= 90) {
      idx = idx * 26 + (code - 64)
    } else if (code >= 97 && code <= 122) {
      idx = idx * 26 + (code - 96)
    }
  }
  return idx - 1
}

export function indexToColLetters(index) {
  let n = index + 1
  let out = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

function resolveWorkbookSheets(workbookXml, relsXml) {
  const relMap = new Map()
  if (relsXml) {
    const relRegex = /<(?:[A-Za-z0-9_]+:)?Relationship\b([^>]*?)\/>/g
    let m
    while ((m = relRegex.exec(relsXml)) !== null) {
      const attrs = parseXmlAttributes(m[1])
      if (attrs.Id && attrs.Target) {
        let target = attrs.Target.replace(/\\/g, '/')
        if (target.startsWith('/')) {
          target = target.slice(1)
        } else if (!target.startsWith('xl/')) {
          target = `xl/${target.replace(/^\.\//, '')}`
        }
        relMap.set(attrs.Id, target)
      }
    }
  }

  const sheets = []
  const sheetRegex = /<(?:[A-Za-z0-9_]+:)?sheet\b([^>]*?)(?:\/>|>[\s\S]*?<\/(?:[A-Za-z0-9_]+:)?sheet>)/g
  let m
  let fallbackIndex = 1
  while ((m = sheetRegex.exec(workbookXml)) !== null) {
    const attrs = parseXmlAttributes(m[1])
    const name = attrs.name || `Sheet${fallbackIndex}`
    const rId = attrs['r:id'] || attrs.id || ''
    const targetPath = relMap.get(rId) || `xl/worksheets/sheet${fallbackIndex}.xml`
    sheets.push({ name, targetPath })
    fallbackIndex++
  }
  return sheets
}

function parseWorksheetXml(sheetXml, sharedStrings, xfDateFlags) {
  const rowsByIndex = new Map()
  let maxRowSeen = -1

  // Handles both `<row ...>...</row>` and self-closing `<row r="2" ht="20"/>` (Excel emits the latter
  // for formatted-but-empty rows); a greedy `[^>]*` would swallow the `/` and absorb the next row.
  const rowRegex = /<(?:[A-Za-z0-9_]+:)?row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?row>)/g
  let rowMatch
  let sequentialRow = 0
  while ((rowMatch = rowRegex.exec(sheetXml)) !== null) {
    const rowAttrs = parseXmlAttributes(rowMatch[1])
    const rNum = Number.parseInt(rowAttrs.r ?? '', 10)
    const rowIdx = Number.isInteger(rNum) && rNum > 0 ? rNum - 1 : sequentialRow
    sequentialRow = rowIdx + 1
    if (rowIdx > maxRowSeen) maxRowSeen = rowIdx

    const rowValues = rowsByIndex.get(rowIdx) ?? []
    const rowBody = rowMatch[2] ?? ''
    const cellRegex = /<(?:[A-Za-z0-9_]+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?c>)/g
    let cellMatch
    let sequentialCol = 0

    while ((cellMatch = cellRegex.exec(rowBody)) !== null) {
      const cellAttrs = parseXmlAttributes(cellMatch[1])
      const cellRef = cellAttrs.r || ''
      const colMatch = cellRef.match(/^([A-Za-z]+)/)
      const colIdx = colMatch ? colLettersToIndex(colMatch[1]) : sequentialCol
      sequentialCol = colIdx + 1

      const body = cellMatch[2] ?? ''
      const cellType = cellAttrs.t || ''
      let value = ''

      if (cellType === 'inlineStr') {
        const isMatch = body.match(/<(?:[A-Za-z0-9_]+:)?is\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?is>/)
        value = isMatch ? extractTagTextRuns(isMatch[1]) : extractTagTextRuns(body)
      } else {
        const vMatch = body.match(/<(?:[A-Za-z0-9_]+:)?v\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?v>/)
        const rawV = vMatch ? decodeXmlEntities(vMatch[1]) : ''

        if (cellType === 's') {
          const strIdx = Number.parseInt(rawV, 10)
          value = Number.isInteger(strIdx) && strIdx >= 0 ? (sharedStrings[strIdx] ?? '') : ''
        } else if (cellType === 'str' || cellType === 'e') {
          value = rawV
        } else if (cellType === 'b') {
          value = rawV === '1' || rawV.toLowerCase() === 'true' ? 'TRUE' : 'FALSE'
        } else if (rawV !== '') {
          const styleIdx = Number.parseInt(cellAttrs.s ?? '-1', 10)
          const isDateStyle = styleIdx >= 0 && xfDateFlags[styleIdx] === true
          if (isDateStyle) {
            const num = Number(rawV)
            if (Number.isFinite(num) && num > 0 && num < 2_958_466) {
              value = excelSerialToIsoDate(num)
            } else {
              value = rawV
            }
          } else {
            value = rawV
          }
        }
      }

      while (rowValues.length <= colIdx) {
        rowValues.push('')
      }
      rowValues[colIdx] = value
    }

    rowsByIndex.set(rowIdx, rowValues)
  }

  // Trim trailing empty rows and normalize trailing empty cells inside rows
  const result = []
  for (let r = 0; r <= maxRowSeen; r++) {
    const row = rowsByIndex.get(r) ?? []
    let lastNonEmpty = row.length - 1
    while (lastNonEmpty >= 0 && (row[lastNonEmpty] ?? '') === '') {
      lastNonEmpty--
    }
    result.push(lastNonEmpty >= 0 ? row.slice(0, lastNonEmpty + 1) : [])
  }
  while (result.length > 0 && result[result.length - 1].length === 0) {
    result.pop()
  }
  return result
}

function findZipEntryText(entryMap, targetPath) {
  const normalized = targetPath.replace(/^\/+/, '')
  const direct = entryMap.get(normalized)
  if (direct) return UTF8_DECODER.decode(direct)
  const lower = normalized.toLowerCase()
  for (const [key, data] of entryMap.entries()) {
    if (key.replace(/^\/+/, '').toLowerCase() === lower) {
      return UTF8_DECODER.decode(data)
    }
  }
  return null
}

/**
 * Parse an `.xlsx` workbook buffer asynchronously into `{ sheets: [{ name, rows }] }`.
 */
export async function parseXlsxBuffer(input) {
  if (isLegacyXlsBuffer(input)) throw new LegacyXlsFormatError()
  const entryMap = await unzipEntries(input)
  const workbookXml = findZipEntryText(entryMap, 'xl/workbook.xml')
  if (!workbookXml) {
    throw new Error('Invalid XLSX workbook: missing xl/workbook.xml')
  }
  const relsXml = findZipEntryText(entryMap, 'xl/_rels/workbook.xml.rels')
  const sharedStringsXml = findZipEntryText(entryMap, 'xl/sharedStrings.xml')
  const stylesXml = findZipEntryText(entryMap, 'xl/styles.xml')

  const sharedStrings = sharedStringsXml ? parseSharedStringsXml(sharedStringsXml) : []
  const xfDateFlags = stylesXml ? parseStylesDateFlags(stylesXml) : []
  const sheetDefs = resolveWorkbookSheets(workbookXml, relsXml)

  const sheets = []
  for (const def of sheetDefs) {
    const sheetXml = findZipEntryText(entryMap, def.targetPath)
    if (!sheetXml) continue
    const rows = parseWorksheetXml(sheetXml, sharedStrings, xfDateFlags)
    sheets.push({ name: def.name, rows })
  }
  return { sheets }
}

// ---- OOXML (.xlsx) Multi-Sheet Exporter -----------------------------------------------------------------

export function sanitizeExcelSheetName(rawName, usedNames = new Set()) {
  let cleaned = stripXmlControlChars(rawName ?? '')
    .replace(/[:\\/?*\[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^'+|'+$/g, '')
  if (!cleaned) cleaned = 'Sheet'
  let base = cleaned.slice(0, 31)
  if (!usedNames.has(base.toLowerCase())) {
    usedNames.add(base.toLowerCase())
    return base
  }
  for (let n = 2; n < 1000; n++) {
    const suffix = `_${n}`
    const candidate = `${base.slice(0, 31 - suffix.length)}${suffix}`
    if (!usedNames.has(candidate.toLowerCase())) {
      usedNames.add(candidate.toLowerCase())
      return candidate
    }
  }
  const fallback = `Sheet_${Date.now().toString().slice(-6)}`.slice(0, 31)
  usedNames.add(fallback.toLowerCase())
  return fallback
}

function estimateDisplayWidth(text) {
  const str = String(text ?? '')
  let w = 0
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i)
    w += code > 0xff ? 2 : 1
  }
  return w
}

function buildStylesXml() {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
    '<numFmts count="1">',
    '<numFmt numFmtId="164" formatCode="#,##0.00;-#,##0.00;&quot;0.00&quot;"/>',
    '</numFmts>',
    '<fonts count="3">',
    '<font><sz val="10"/><name val="Calibri"/></font>',
    '<font><b/><sz val="10"/><color rgb="FF0F172A"/><name val="Calibri"/></font>',
    '<font><b/><sz val="11"/><color rgb="FF0F766E"/><name val="Calibri"/></font>',
    '</fonts>',
    '<fills count="3">',
    '<fill><patternFill patternType="none"/></fill>',
    '<fill><patternFill patternType="gray125"/></fill>',
    '<fill><patternFill patternType="solid"><fgColor rgb="FFF1F5F9"/></patternFill></fill>',
    '</fills>',
    '<borders count="2">',
    '<border><left/><right/><top/><bottom/><diagonal/></border>',
    '<border><left/><right/><top/><bottom style="thin"><color rgb="FFCBD5E1"/></bottom><diagonal/></border>',
    '</borders>',
    '<cellStyleXfs count="1">',
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>',
    '</cellStyleXfs>',
    '<cellXfs count="4">',
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>',
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>',
    '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>',
    '<xf numFmtId="3" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>',
    '</cellXfs>',
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>',
    '</styleSheet>',
  ].join('')
}

function buildSharedStringsXml(strings) {
  const items = strings
    .map((text) => {
      const safe = stripXmlControlChars(text)
      const needsPreserve = /^\s|\s$|\n/.test(safe)
      const spaceAttr = needsPreserve ? ' xml:space="preserve"' : ''
      return `<si><t${spaceAttr}>${escapeXml(safe)}</t></si>`
    })
    .join('')
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${strings.length}" uniqueCount="${strings.length}">` +
    items +
    '</sst>'
  )
}

function normalizeXlsxCellSpec(cell, isHeaderRow) {
  if (cell !== null && typeof cell === 'object' && !Array.isArray(cell) && 'value' in cell) {
    return {
      value: cell.value,
      type: cell.type ?? (isHeaderRow ? 'header' : typeof cell.value === 'number' ? 'number' : 'string'),
    }
  }
  return {
    value: cell,
    type: isHeaderRow ? 'header' : typeof cell === 'number' ? 'number' : 'string',
  }
}

/**
 * Build a valid multi-sheet `.xlsx` OOXML workbook buffer asynchronously.
 * NOTE: String cells are stored cleanly in `sharedStrings.xml` WITHOUT prepending `'`
 * (formula-injection neutralization applies strictly to CSV export).
 */
export async function buildXlsxWorkbookBuffer(sheets) {
  const inputSheets = Array.isArray(sheets) && sheets.length > 0
    ? sheets
    : [{ name: 'Sheet1', rows: [['']] }]

  const usedSheetNames = new Set()
  const sharedStrings = []
  const sharedStringIndex = new Map()

  const internString = (raw) => {
    const clean = stripXmlControlChars(raw ?? '')
    const existing = sharedStringIndex.get(clean)
    if (existing !== undefined) return existing
    const idx = sharedStrings.length
    sharedStrings.push(clean)
    sharedStringIndex.set(clean, idx)
    return idx
  }

  const builtSheets = []
  for (let i = 0; i < inputSheets.length; i++) {
    const sheet = inputSheets[i]
    const safeName = sanitizeExcelSheetName(sheet?.name ?? `Sheet${i + 1}`, usedSheetNames)
    const rows = Array.isArray(sheet?.rows) ? sheet.rows : []
    const colWidths = []
    const rowXmlParts = []

    for (let rIdx = 0; rIdx < rows.length; rIdx++) {
      const row = Array.isArray(rows[rIdx]) ? rows[rIdx] : []
      const rowNum = rIdx + 1
      const isHeaderRow = rIdx === 0
      const cellXmlParts = []

      for (let cIdx = 0; cIdx < row.length; cIdx++) {
        const spec = normalizeXlsxCellSpec(row[cIdx], isHeaderRow)
        if (spec.value === null || spec.value === undefined || spec.value === '') {
          continue
        }

        const cellRef = `${indexToColLetters(cIdx)}${rowNum}`
        const isCurrency = spec.type === 'currency'
        const isNumericType = spec.type === 'number' || isCurrency

        if (isNumericType && typeof spec.value === 'number' && Number.isFinite(spec.value)) {
          const styleId = isCurrency ? 2 : 3
          cellXmlParts.push(`<c r="${cellRef}" s="${styleId}"><v>${spec.value}</v></c>`)
          const w = Math.min(42, Math.max(10, String(spec.value).length + 4))
          colWidths[cIdx] = Math.max(colWidths[cIdx] ?? 10, w)
        } else if (typeof spec.value === 'boolean') {
          cellXmlParts.push(`<c r="${cellRef}" t="b"><v>${spec.value ? 1 : 0}</v></c>`)
          colWidths[cIdx] = Math.max(colWidths[cIdx] ?? 10, 10)
        } else {
          const strVal = String(spec.value)
          const sIdx = internString(strVal)
          const styleAttr = spec.type === 'header' || isHeaderRow ? ' s="1"' : ''
          cellXmlParts.push(`<c r="${cellRef}"${styleAttr} t="s"><v>${sIdx}</v></c>`)
          const w = Math.min(46, Math.max(10, estimateDisplayWidth(strVal) + 3))
          colWidths[cIdx] = Math.max(colWidths[cIdx] ?? 10, w)
        }
      }

      if (cellXmlParts.length > 0) {
        rowXmlParts.push(`<row r="${rowNum}">${cellXmlParts.join('')}</row>`)
      }
    }

    const explicitWidths = Array.isArray(sheet?.colWidths) ? sheet.colWidths : null
    const maxCols = Math.max(colWidths.length, explicitWidths ? explicitWidths.length : 0)
    let colsXml = ''
    if (maxCols > 0) {
      const colDefs = []
      for (let c = 0; c < maxCols; c++) {
        const w = explicitWidths && Number.isFinite(explicitWidths[c])
          ? explicitWidths[c]
          : (colWidths[c] ?? 14)
        colDefs.push(`<col min="${c + 1}" max="${c + 1}" width="${w}" customWidth="1"/>`)
      }
      colsXml = `<cols>${colDefs.join('')}</cols>`
    }

    const worksheetXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      colsXml +
      `<sheetData>${rowXmlParts.join('')}</sheetData>` +
      '</worksheet>'

    builtSheets.push({
      id: i + 1,
      name: safeName,
      path: `xl/worksheets/sheet${i + 1}.xml`,
      relTarget: `worksheets/sheet${i + 1}.xml`,
      xml: worksheetXml,
    })
  }

  const contentTypesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>' +
    builtSheets
      .map(
        (s) =>
          `<Override PartName="/${s.path}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
      )
      .join('') +
    '</Types>'

  const rootRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>'

  const workbookXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<sheets>' +
    builtSheets
      .map((s) => `<sheet name="${escapeXml(s.name)}" sheetId="${s.id}" r:id="rId${s.id}"/>`)
      .join('') +
    '</sheets>' +
    '</workbook>'

  const workbookRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    builtSheets
      .map(
        (s) =>
          `<Relationship Id="rId${s.id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="${s.relTarget}"/>`,
      )
      .join('') +
    `<Relationship Id="rId${builtSheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    `<Relationship Id="rId${builtSheets.length + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>` +
    '</Relationships>'

  const zipFiles = [
    { name: '[Content_Types].xml', data: TEXT_ENCODER.encode(contentTypesXml) },
    { name: '_rels/.rels', data: TEXT_ENCODER.encode(rootRelsXml) },
    { name: 'xl/workbook.xml', data: TEXT_ENCODER.encode(workbookXml) },
    { name: 'xl/_rels/workbook.xml.rels', data: TEXT_ENCODER.encode(workbookRelsXml) },
    { name: 'xl/styles.xml', data: TEXT_ENCODER.encode(buildStylesXml()) },
    { name: 'xl/sharedStrings.xml', data: TEXT_ENCODER.encode(buildSharedStringsXml(sharedStrings)) },
    ...builtSheets.map((s) => ({ name: s.path, data: TEXT_ENCODER.encode(s.xml) })),
  ]

  return await zipEntries(zipFiles)
}

// ---- CSV Parser & Exporter ------------------------------------------------------------------------------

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

/**
 * RFC 4180 CSV parser supporting UTF-8 BOM, UTF-8/GB18030 auto-fallback,
 * quoted fields, escaped quotes (""), embedded newlines, and CRLF/LF.
 */
export function parseCsvBuffer(input) {
  const { text } = decodeCsvBuffer(input)
  if (!text) return []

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

  // Drop trailing empty lines
  while (
    rows.length > 0 &&
    rows[rows.length - 1].length === 1 &&
    rows[rows.length - 1][0] === ''
  ) {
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
  if (
    /^[=+\-@\t\r]/.test(str) ||
    /^[=+\-@\t\r]/.test(leading)
  ) {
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
  if (Array.isArray(headers) && headers.length > 0) {
    allRows.push(headers)
  }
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

  const content = '\uFEFF' + lines.join('\r\n')
  return TEXT_ENCODER.encode(content)
}
