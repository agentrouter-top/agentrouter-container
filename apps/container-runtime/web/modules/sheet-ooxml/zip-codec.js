// Pure isomorphic (Node 24 + Browser) PKZIP Reader & Writer with hard per-entry,
// cumulative inflated-byte, and entry-count decompression-bomb guards.
import {
  LegacyXlsFormatError,
  TEXT_ENCODER,
  UTF8_DECODER,
  ZIP_MAX_ENTRIES,
  ZIP_MAX_ENTRY_BYTES,
  ZIP_MAX_TOTAL_BYTES,
  ZipLimitError,
  crc32,
  deflateRaw,
  inflateRaw,
  isLegacyXlsBuffer,
  toUint8Array,
} from './zip-streams.js'

export {
  LegacyXlsFormatError,
  TEXT_ENCODER,
  UTF8_DECODER,
  UTF8_FATAL_DECODER,
  ZIP_MAX_ENTRIES,
  ZIP_MAX_ENTRY_BYTES,
  ZIP_MAX_TOTAL_BYTES,
  ZipLimitError,
  crc32,
  getGb18030Decoder,
  isLegacyXlsBuffer,
  toUint8Array,
} from './zip-streams.js'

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
      if (i + 22 + commentLen === bytes.length) return i
    }
  }
  return -1
}

/**
 * Unpack a PKZIP archive asynchronously into a Map<entryPath, Uint8Array>.
 * Enforces entry-count, per-entry, and cumulative declared + actual inflated byte budgets.
 */
const ZIP_DEFAULT_MAX_COMPRESSION_RATIO = 100
const ZIP_DEFAULT_RATIO_THRESHOLD_BYTES = 1 * 1024 * 1024

export async function unzipEntries(input, limits = {}) {
  const maxEntryBytes = Number.isFinite(limits?.maxEntryBytes) ? limits.maxEntryBytes : ZIP_MAX_ENTRY_BYTES
  const maxTotalBytes = Number.isFinite(limits?.maxTotalBytes) ? limits.maxTotalBytes : ZIP_MAX_TOTAL_BYTES
  const maxEntries = Number.isFinite(limits?.maxEntries) ? limits.maxEntries : ZIP_MAX_ENTRIES
  const maxCompressionRatio = Number.isFinite(limits?.maxCompressionRatio)
    ? limits.maxCompressionRatio
    : ZIP_DEFAULT_MAX_COMPRESSION_RATIO
  const ratioThresholdBytes = Number.isFinite(limits?.ratioThresholdBytes)
    ? limits.ratioThresholdBytes
    : ZIP_DEFAULT_RATIO_THRESHOLD_BYTES
  const bytes = toUint8Array(input)
  if (isLegacyXlsBuffer(bytes)) throw new LegacyXlsFormatError()
  if (bytes.length < 22) throw new Error('Invalid ZIP buffer: too short')

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const eocdOffset = findEocdOffset(bytes, view)
  if (eocdOffset < 0) throw new Error('Invalid ZIP buffer: End of Central Directory not found')

  const totalEntries = readUint16LE(view, eocdOffset + 10)
  const cdSize = readUint32LE(view, eocdOffset + 12)
  const cdOffset = readUint32LE(view, eocdOffset + 16)
  if (cdOffset + cdSize > bytes.length) {
    throw new Error('Invalid ZIP buffer: Central Directory out of bounds')
  }
  if (totalEntries > maxEntries) {
    throw new ZipLimitError(`ZIP contains too many entries (${totalEntries}, limit ${maxEntries})`)
  }

  const records = []
  let cursor = cdOffset
  const cdEnd = cdOffset + cdSize

  for (let idx = 0; idx < totalEntries; idx++) {
    if (cursor + 46 > cdEnd || readUint32LE(view, cursor) !== 0x02014b50) {
      throw new Error(`Invalid ZIP Central Directory header at offset ${cursor}`)
    }
    const flags = readUint16LE(view, cursor + 8)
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

    if (
      localHeaderOffset + 30 > cdOffset ||
      readUint32LE(view, localHeaderOffset) !== 0x04034b50
    ) {
      throw new Error(`Invalid ZIP Local File Header for "${fileName}"`)
    }
    const lhNameLen = readUint16LE(view, localHeaderOffset + 26)
    const lhExtraLen = readUint16LE(view, localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen
    const dataEnd = dataStart + compressedSize
    if (dataStart < localHeaderOffset + 30 || dataEnd > bytes.length || dataEnd > cdOffset) {
      throw new Error(`Invalid ZIP entry data bounds for "${fileName}"`)
    }
    records.push({
      fileName,
      flags,
      method,
      expectedCrc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      dataStart,
      dataEnd,
    })
  }

  // Reject overlapping or duplicate localHeaderOffset spans (ZIP-bomb alias attack)
  const byOffset = [...records].sort((a, b) =>
    a.localHeaderOffset !== b.localHeaderOffset
      ? a.localHeaderOffset - b.localHeaderOffset
      : a.dataEnd - b.dataEnd,
  )
  for (let i = 1; i < byOffset.length; i++) {
    const prev = byOffset[i - 1]
    const curr = byOffset[i]
    if (curr.localHeaderOffset < prev.dataEnd) {
      throw new ZipLimitError(
        `Overlapping or duplicate ZIP local header range: "${prev.fileName}" [${prev.localHeaderOffset}..${prev.dataEnd}) overlaps "${curr.fileName}" [${curr.localHeaderOffset}..${curr.dataEnd})`,
      )
    }
  }

  const entries = new Map()
  let declaredTotal = 0
  let actualTotal = 0

  for (const rec of records) {
    if (rec.fileName.endsWith('/')) continue

    if (rec.uncompressedSize > maxEntryBytes) {
      throw new ZipLimitError(
        `ZIP entry "${rec.fileName}" declares ${rec.uncompressedSize} bytes (limit ${maxEntryBytes})`,
      )
    }
    declaredTotal += rec.uncompressedSize
    if (declaredTotal > maxTotalBytes) {
      throw new ZipLimitError(`ZIP declares more than ${maxTotalBytes} uncompressed bytes in total`)
    }
    if (
      rec.method === 8 &&
      rec.uncompressedSize > ratioThresholdBytes &&
      rec.uncompressedSize / Math.max(1, rec.compressedSize) > maxCompressionRatio
    ) {
      throw new ZipLimitError(
        `ZIP entry "${rec.fileName}" exceeds compression ratio guard (${(rec.uncompressedSize / Math.max(1, rec.compressedSize)).toFixed(1)}x > ${maxCompressionRatio}x)`,
      )
    }

    const remainingBudget = Math.max(0, maxTotalBytes - actualTotal)
    const compressedSlice = bytes.subarray(rec.dataStart, rec.dataEnd)
    let uncompressed
    if (rec.method === 0) {
      uncompressed = compressedSlice.slice()
      if (uncompressed.length > maxEntryBytes || uncompressed.length > remainingBudget) {
        throw new ZipLimitError(`ZIP entry "${rec.fileName}" exceeds uncompressed size limit`)
      }
    } else if (rec.method === 8) {
      const entryInflateCap = Math.min(rec.uncompressedSize, maxEntryBytes, remainingBudget)
      uncompressed = await inflateRaw(compressedSlice, entryInflateCap + 1)
    } else {
      throw new Error(`Unsupported ZIP compression method ${rec.method} for "${rec.fileName}"`)
    }

    actualTotal += uncompressed.length
    if (actualTotal > maxTotalBytes) {
      throw new ZipLimitError(`ZIP inflates beyond ${maxTotalBytes} uncompressed bytes in total`)
    }
    if (
      rec.method === 8 &&
      uncompressed.length > ratioThresholdBytes &&
      uncompressed.length / Math.max(1, rec.compressedSize) > maxCompressionRatio
    ) {
      throw new ZipLimitError(
        `ZIP entry "${rec.fileName}" exceeds compression ratio guard (${(uncompressed.length / Math.max(1, rec.compressedSize)).toFixed(1)}x > ${maxCompressionRatio}x)`,
      )
    }
    if (uncompressed.length !== rec.uncompressedSize) {
      throw new Error(
        `ZIP size mismatch for "${rec.fileName}": expected ${rec.uncompressedSize}, got ${uncompressed.length}`,
      )
    }
    const shouldCheckCrc =
      rec.expectedCrc !== 0 || (uncompressed.length > 0 && (rec.flags & 0x08) === 0)
    if (shouldCheckCrc) {
      const actualCrc = crc32(uncompressed)
      if (actualCrc !== rec.expectedCrc) {
        throw new Error(
          `ZIP CRC-32 mismatch for "${rec.fileName}": expected 0x${rec.expectedCrc.toString(16)}, got 0x${actualCrc.toString(16)}`,
        )
      }
    }

    entries.set(rec.fileName, uncompressed)
  }

  return entries
}

function normalizeZipEntryList(entries) {
  if (entries instanceof Map) {
    return Array.from(entries.entries()).map(([name, data]) => ({ name, data: toUint8Array(data) }))
  }
  if (Array.isArray(entries)) {
    return entries.map((entry) => ({ name: String(entry.name), data: toUint8Array(entry.data) }))
  }
  return Object.entries(entries).map(([name, data]) => ({ name, data: toUint8Array(data) }))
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

    const flags = 0x0800
    const localHeader = new Uint8Array(30 + nameBytes.length)
    const lhView = new DataView(localHeader.buffer)
    writeUint32LE(lhView, 0, 0x04034b50)
    writeUint16LE(lhView, 4, 20)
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
    writeUint16LE(cdView, 4, 20)
    writeUint16LE(cdView, 6, 20)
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

  const out = new Uint8Array(localOffset + centralSize + eocd.length)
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
