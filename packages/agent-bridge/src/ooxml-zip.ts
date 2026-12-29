// Pure-Node hardened ZIP archive reader & writer for OOXML (.xlsx/.docx/.pptx) manipulation.
// Uses Node built-ins `node:zlib` (`crc32`, `deflateRawSync`, `inflateRawSync`), zero external deps.
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib'

export const MAX_ZIP_ENTRIES = 2_048
export const MAX_ZIP_ENTRY_BYTES = 128 * 1024 * 1024
export const MAX_TOTAL_ZIP_BYTES = 128 * 1024 * 1024
const MAX_ZIP_RATIO_THRESHOLD_BYTES = 10 * 1024 * 1024
const MAX_ZIP_COMPRESSION_RATIO = 100

export interface ZipEntry {
  name: string
  data: Buffer
}

interface ParsedCdRecord {
  name: string
  method: number
  expectedCrc: number
  compressedSize: number
  uncompressedSize: number
  localHeaderOffset: number
  dataStart: number
  dataEnd: number
}

export function readZipEntries(buf: Buffer): ZipEntry[] {
  const minOffset = Math.max(0, buf.length - 22 - 65_535)
  let eocdOffset = -1
  for (let pos = buf.length - 22; pos >= minOffset; pos -= 1) {
    if (buf.readUInt32LE(pos) === 0x06054b50) {
      eocdOffset = pos
      break
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid .xlsx/.zip archive: End of Central Directory record not found')
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10)
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(
      `ZIP archive exceeds maximum safe entry count (${totalEntries} > ${MAX_ZIP_ENTRIES})`,
    )
  }

  const cdOffset = buf.readUInt32LE(eocdOffset + 16)
  if (cdOffset > eocdOffset) {
    throw new Error(`Invalid ZIP Central Directory offset ${cdOffset} (EOCD at ${eocdOffset})`)
  }

  const records: ParsedCdRecord[] = []
  let cursor = cdOffset
  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > eocdOffset || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`Invalid ZIP Central Directory header at offset ${cursor}`)
    }
    const method = buf.readUInt16LE(cursor + 10)
    const expectedCrc = buf.readUInt32LE(cursor + 16)
    const compressedSize = buf.readUInt32LE(cursor + 20)
    const uncompressedSize = buf.readUInt32LE(cursor + 24)
    const nameLen = buf.readUInt16LE(cursor + 28)
    const extraLen = buf.readUInt16LE(cursor + 30)
    const commentLen = buf.readUInt16LE(cursor + 32)
    const localHeaderOffset = buf.readUInt32LE(cursor + 42)
    if (cursor + 46 + nameLen + extraLen + commentLen > eocdOffset) {
      throw new Error(`Truncated ZIP Central Directory entry at offset ${cursor}`)
    }
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8')
    cursor += 46 + nameLen + extraLen + commentLen

    if (localHeaderOffset + 30 > cdOffset || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP Local File Header for '${name}' at offset ${localHeaderOffset}`)
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compressedSize
    if (dataStart < 0 || dataStart < localHeaderOffset + 30 || dataEnd > cdOffset) {
      throw new Error(
        `Invalid ZIP entry data bounds for '${name}' (${dataStart}..${dataEnd} > CD ${cdOffset})`,
      )
    }

    records.push({
      name,
      method,
      expectedCrc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      dataStart,
      dataEnd,
    })
  }

  // Reject overlapping or duplicate localHeaderOffset ranges (zip-bomb alias attack)
  const byOffset = [...records].sort((a, b) =>
    a.localHeaderOffset !== b.localHeaderOffset
      ? a.localHeaderOffset - b.localHeaderOffset
      : a.dataEnd - b.dataEnd,
  )
  for (let i = 1; i < byOffset.length; i += 1) {
    const prev = byOffset[i - 1]!
    const curr = byOffset[i]!
    if (curr.localHeaderOffset < prev.dataEnd) {
      throw new Error(
        `Overlapping or duplicate ZIP local header range: '${prev.name}' [${prev.localHeaderOffset}..${prev.dataEnd}) overlaps '${curr.name}' [${curr.localHeaderOffset}..${curr.dataEnd})`,
      )
    }
  }

  const entries: ZipEntry[] = []
  let totalInflatedBytes = 0

  for (const rec of records) {
    if (rec.name.endsWith('/')) continue
    if (rec.uncompressedSize > MAX_ZIP_ENTRY_BYTES) {
      throw new Error(
        `ZIP entry '${rec.name}' exceeds maximum safe size (${rec.uncompressedSize} bytes)`,
      )
    }
    const remainingBudget = MAX_TOTAL_ZIP_BYTES - totalInflatedBytes
    if (rec.uncompressedSize > remainingBudget) {
      throw new Error(
        `ZIP archive exceeds maximum total uncompressed size (${MAX_TOTAL_ZIP_BYTES} bytes) at '${rec.name}'`,
      )
    }

    const compressedSlice = buf.subarray(rec.dataStart, rec.dataEnd)
    let data: Buffer
    if (rec.method === 0) {
      if (rec.compressedSize > remainingBudget) {
        throw new Error(
          `ZIP archive exceeds maximum total uncompressed size (${MAX_TOTAL_ZIP_BYTES} bytes) at '${rec.name}'`,
        )
      }
      data = Buffer.from(compressedSlice)
    } else if (rec.method === 8) {
      const maxOut = Math.min(MAX_ZIP_ENTRY_BYTES, remainingBudget)
      try {
        data = inflateRawSync(compressedSlice, { maxOutputLength: Math.max(1, maxOut) })
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code
        if (code === 'ERR_BUFFER_TOO_LARGE') {
          throw new Error(
            `ZIP entry '${rec.name}' exceeds safe inflated budget (${maxOut} bytes remaining; possible zip-bomb)`,
          )
        }
        throw err
      }
    } else {
      throw new Error(`Unsupported ZIP compression method ${rec.method} for '${rec.name}'`)
    }

    if (totalInflatedBytes + data.length > MAX_TOTAL_ZIP_BYTES) {
      throw new Error(
        `ZIP archive exceeds maximum total uncompressed size (${MAX_TOTAL_ZIP_BYTES} bytes) at '${rec.name}'`,
      )
    }
    const ratio = data.length / Math.max(1, rec.compressedSize)
    if (data.length > MAX_ZIP_RATIO_THRESHOLD_BYTES && ratio > MAX_ZIP_COMPRESSION_RATIO) {
      throw new Error(
        `ZIP entry '${rec.name}' rejected by compression-ratio guard (${data.length} bytes from ${rec.compressedSize} bytes, ${ratio.toFixed(1)}x > ${MAX_ZIP_COMPRESSION_RATIO}x)`,
      )
    }
    if (data.length !== rec.uncompressedSize) {
      throw new Error(
        `ZIP entry '${rec.name}' size mismatch: declared ${rec.uncompressedSize} bytes, actual ${data.length} bytes`,
      )
    }
    const actualCrc = crc32(data) >>> 0
    if (actualCrc !== rec.expectedCrc) {
      throw new Error(
        `ZIP CRC-32 mismatch for '${rec.name}': expected 0x${rec.expectedCrc.toString(16)}, got 0x${actualCrc.toString(16)}`,
      )
    }

    totalInflatedBytes += data.length
    entries.push({ name: rec.name, data })
  }

  return entries
}

export function writeZipEntries(entries: readonly ZipEntry[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const raw = entry.data
    const checksum = crc32(raw) >>> 0
    const lower = entry.name.toLowerCase()
    const skipCompress =
      raw.length === 0 || lower.endsWith('.png') || lower.endsWith('.jpg') || lower.endsWith('.jpeg')
    const method = skipCompress ? 0 : 8
    const payload = skipCompress ? raw : deflateRawSync(raw, { level: 6 })

    const localHdr = Buffer.alloc(30)
    localHdr.writeUInt32LE(0x04034b50, 0)
    localHdr.writeUInt16LE(20, 4)
    localHdr.writeUInt16LE(0x0800, 6)
    localHdr.writeUInt16LE(method, 8)
    localHdr.writeUInt32LE(checksum, 14)
    localHdr.writeUInt32LE(payload.length, 18)
    localHdr.writeUInt32LE(raw.length, 22)
    localHdr.writeUInt16LE(nameBuf.length, 26)
    localParts.push(localHdr, nameBuf, payload)

    const cdHdr = Buffer.alloc(46)
    cdHdr.writeUInt32LE(0x02014b50, 0)
    cdHdr.writeUInt16LE(20, 4)
    cdHdr.writeUInt16LE(20, 6)
    cdHdr.writeUInt16LE(0x0800, 8)
    cdHdr.writeUInt16LE(method, 10)
    cdHdr.writeUInt32LE(checksum, 16)
    cdHdr.writeUInt32LE(payload.length, 20)
    cdHdr.writeUInt32LE(raw.length, 24)
    cdHdr.writeUInt16LE(nameBuf.length, 28)
    cdHdr.writeUInt32LE(offset, 42)
    centralParts.push(cdHdr, nameBuf)

    offset += localHdr.length + nameBuf.length + payload.length
  }

  const cdBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)

  return Buffer.concat([...localParts, cdBuf, eocd])
}
