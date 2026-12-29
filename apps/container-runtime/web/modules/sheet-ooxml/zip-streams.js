// Low-level binary/text codecs, IEEE 802.3 CRC-32, isomorphic deflate-raw/inflate-raw streams,
// and hard PKZIP security limits/error types shared across `sheet-ooxml/*`.

export const TEXT_ENCODER = new TextEncoder()
export const UTF8_DECODER = new TextDecoder('utf-8')
export const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true })

let cachedGb18030Decoder = null
export function getGb18030Decoder() {
  if (!cachedGb18030Decoder) cachedGb18030Decoder = new TextDecoder('gb18030')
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

export function toUint8Array(input) {
  if (input instanceof Uint8Array) return input
  if (input instanceof ArrayBuffer) return new Uint8Array(input)
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
  }
  if (typeof input === 'string') return TEXT_ENCODER.encode(input)
  throw new TypeError('Expected Uint8Array, ArrayBuffer, ArrayBufferView, or string')
}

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

export async function deflateRaw(bytes) {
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

export async function inflateRaw(bytes, maxOutputLength = Infinity) {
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
