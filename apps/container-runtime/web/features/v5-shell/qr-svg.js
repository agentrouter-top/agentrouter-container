// Pure zero-dependency ISO/IEC 18004 QR Code SVG generator (Byte mode, ECC Level M, Versions 1-9).
// Renders URLs locally via safe SVG DOM creation (zero external QR CDN calls).

import { resolveDoc, svgEl } from './dom-utils.js'

const UTF8 = new TextEncoder()

// Versions 1-14 at ECC Level M (up to 362 UTF-8 bytes; covers standard & extended WeChat QR URLs).
// [version, size, totalDataCw, eccPerBlock, g1Blocks, g1DataCw, g2Blocks, g2DataCw, alignCoords]
const QR_VERSIONS_M = [
  [1, 21, 16, 10, 1, 16, 0, 0, []],
  [2, 25, 28, 16, 1, 28, 0, 0, [6, 18]],
  [3, 29, 44, 26, 1, 44, 0, 0, [6, 22]],
  [4, 33, 64, 18, 2, 32, 0, 0, [6, 26]],
  [5, 37, 86, 24, 2, 43, 0, 0, [6, 30]],
  [6, 41, 108, 16, 4, 27, 0, 0, [6, 34]],
  [7, 45, 124, 18, 4, 31, 0, 0, [6, 22, 38]],
  [8, 49, 154, 22, 2, 38, 2, 39, [6, 24, 42]],
  [9, 53, 182, 22, 3, 36, 2, 37, [6, 26, 46]],
  [10, 57, 216, 26, 4, 43, 1, 44, [6, 28, 50]],
  [11, 61, 254, 30, 1, 50, 4, 51, [6, 30, 54]],
  [12, 65, 290, 22, 6, 36, 2, 37, [6, 32, 58]],
  [13, 69, 334, 22, 8, 37, 1, 38, [6, 34, 62]],
  [14, 73, 365, 24, 4, 40, 5, 41, [6, 26, 46, 66]],
]

// GF(256) with primitive polynomial 0x11d
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
for (let i = 0, v = 1; i < 255; i += 1) {
  GF_EXP[i] = GF_EXP[i + 255] = v
  GF_LOG[v] = i
  v = (v << 1) ^ (v & 0x80 ? 0x11d : 0)
}
const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]])

function rsComputeEcc(data, eccLen) {
  let gen = new Uint8Array([1])
  for (let i = 0; i < eccLen; i += 1) {
    const next = new Uint8Array(gen.length + 1)
    for (let j = 0; j < gen.length; j += 1) {
      next[j] ^= gen[j]
      next[j + 1] ^= gfMul(gen[j], GF_EXP[i])
    }
    gen = next
  }
  const rem = new Uint8Array(eccLen)
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ rem[0]
    for (let j = 0; j < eccLen - 1; j += 1) rem[j] = rem[j + 1]
    rem[eccLen - 1] = 0
    if (factor !== 0) {
      for (let j = 0; j < eccLen; j += 1) rem[j] ^= gfMul(gen[j + 1], factor)
    }
  }
  return rem
}

function computeFormatBits(maskPattern) {
  const data = maskPattern & 0x07 // ECC Level M = 0b00
  let rem = data << 10
  for (let i = 14; i >= 10; i -= 1) if ((rem >> i) & 1) rem ^= 0x537 << (i - 10)
  return ((data << 10) | rem) ^ 0x5412
}

function computeVersionBits(version) {
  let rem = version << 12
  for (let i = 17; i >= 12; i -= 1) if ((rem >> i) & 1) rem ^= 0x1f25 << (i - 12)
  return (version << 12) | rem
}

function encodeDataCodewords(bytes, version, totalDataCw) {
  const bits = []
  const push = (val, n) => { for (let i = n - 1; i >= 0; i -= 1) bits.push((val >> i) & 1) }
  push(0b0100, 4) // Byte mode
  push(bytes.length, version >= 10 ? 16 : 8) // 8-bit for V1-9, 16-bit for V10-14
  for (let i = 0; i < bytes.length; i += 1) push(bytes[i], 8)
  for (let i = 0, t = Math.min(4, totalDataCw * 8 - bits.length); i < t; i += 1) bits.push(0)
  while (bits.length % 8 !== 0) bits.push(0)

  const out = new Uint8Array(totalDataCw)
  let idx = 0
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0
    for (let j = 0; j < 8; j += 1) b = (b << 1) | bits[i + j]
    out[idx++] = b
  }
  for (let p = 0; idx < totalDataCw; p += 1) out[idx++] = p & 1 ? 0x11 : 0xec
  return out
}

function interleaveBlocks(dataCw, spec) {
  const [, , , eccLen, g1Count, g1Data, g2Count, g2Data] = spec
  const dataBlocks = []; const eccBlocks = []; let offset = 0
  const addGroup = (count, len) => {
    for (let i = 0; i < count; i += 1) {
      const slice = dataCw.subarray(offset, offset + len); offset += len
      dataBlocks.push(slice); eccBlocks.push(rsComputeEcc(slice, eccLen))
    }
  }
  addGroup(g1Count, g1Data); addGroup(g2Count, g2Data)
  const maxData = Math.max(g1Data, g2Data)
  const out = new Uint8Array(dataCw.length + (g1Count + g2Count) * eccLen)
  let ptr = 0
  for (let col = 0; col < maxData; col += 1) {
    for (let b = 0; b < dataBlocks.length; b += 1) if (col < dataBlocks[b].length) out[ptr++] = dataBlocks[b][col]
  }
  for (let col = 0; col < eccLen; col += 1) {
    for (let b = 0; b < eccBlocks.length; b += 1) out[ptr++] = eccBlocks[b][col]
  }
  return out
}

function placeFunctionPatterns(spec) {
  const [version, size, , , , , , , alignCoords] = spec
  const modules = Array.from({ length: size }, () => new Uint8Array(size))
  const isFn = Array.from({ length: size }, () => new Uint8Array(size))
  const setFn = (r, c, dark) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return
    modules[r][c] = dark ? 1 : 0
    isFn[r][c] = 1
  }

  for (const [top, left] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const inBox = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
        const dark = inBox && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4))
        setFn(top + dr, left + dc, dark)
      }
    }
  }
  for (let i = 8; i < size - 8; i += 1) {
    if (!isFn[6][i]) setFn(6, i, (i & 1) === 0)
    if (!isFn[i][6]) setFn(i, 6, (i & 1) === 0)
  }
  for (const cr of alignCoords) {
    for (const cc of alignCoords) {
      if (isFn[cr][cc]) continue
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) setFn(cr + dr, cc + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1)
      }
    }
  }
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      if (!isFn[8][i]) setFn(8, i, false)
      if (!isFn[i][8]) setFn(i, 8, false)
    }
  }
  for (let i = size - 8; i < size; i += 1) {
    if (!isFn[8][i]) setFn(8, i, false)
    if (!isFn[i][8]) setFn(i, 8, false)
  }
  setFn(4 * version + 9, 8, true)

  if (version >= 7) {
    const vBits = computeVersionBits(version)
    for (let i = 0; i < 18; i += 1) {
      const dark = ((vBits >> i) & 1) === 1
      const a = Math.floor(i / 3)
      const b = i % 3
      setFn(size - 11 + b, a, dark)
      setFn(a, size - 11 + b, dark)
    }
  }
  return { modules, isFn }
}

function writeFormatInfo(modules, size, maskPattern) {
  const bits = computeFormatBits(maskPattern)
  const bitAt = (pos) => (bits >> pos) & 1
  const rowCols = [0, 1, 2, 3, 4, 5, 7, 8]
  const colRows = [7, 5, 4, 3, 2, 1, 0]
  for (let i = 0; i < 8; i += 1) modules[8][rowCols[i]] = bitAt(14 - i)
  for (let i = 0; i < 7; i += 1) modules[colRows[i]][8] = bitAt(6 - i)
  for (let i = 0; i < 7; i += 1) modules[size - 1 - i][8] = bitAt(14 - i)
  for (let i = 0; i < 8; i += 1) modules[8][size - 8 + i] = bitAt(7 - i)
}

function placeCodewords(modules, isFn, size, codewords) {
  let bitIdx = 0
  const totalBits = codewords.length * 8
  let upward = true
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step
      for (let dx = 0; dx < 2; dx += 1) {
        const c = right - dx
        if (isFn[r][c]) continue
        modules[r][c] = bitIdx < totalBits ? (codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1 : 0
        bitIdx += 1
      }
    }
    upward = !upward
  }
}

function maskMatches(mask, r, c) {
  if (mask === 0) return ((r + c) & 1) === 0
  if (mask === 1) return (r & 1) === 0
  if (mask === 2) return c % 3 === 0
  if (mask === 3) return (r + c) % 3 === 0
  if (mask === 4) return (((r >> 1) + Math.floor(c / 3)) & 1) === 0
  if (mask === 5) return ((r * c) % 2) + ((r * c) % 3) === 0
  if (mask === 6) return ((((r * c) % 2) + ((r * c) % 3)) & 1) === 0
  return ((((r + c) & 1) + ((r * c) % 3)) & 1) === 0
}

function scorePenalty(modules, size) {
  let penalty = 0
  let darkCount = 0
  const checkLine = (get) => {
    let runColor = get(0)
    let runLen = 1
    for (let i = 1; i < size; i += 1) {
      const v = get(i)
      if (v === runColor) runLen += 1
      else { if (runLen >= 5) penalty += runLen - 2; runColor = v; runLen = 1 }
    }
    if (runLen >= 5) penalty += runLen - 2
    for (let i = 0; i <= size - 11; i += 1) {
      let pat = 0
      for (let k = 0; k < 11; k += 1) pat = (pat << 1) | get(i + k)
      if (pat === 0b10111010000 || pat === 0b00001011101) penalty += 40
    }
  }
  for (let r = 0; r < size; r += 1) {
    checkLine((c) => modules[r][c])
    for (let c = 0; c < size; c += 1) {
      const v = modules[r][c]
      darkCount += v
      if (r < size - 1 && c < size - 1 && v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        penalty += 3
      }
    }
  }
  for (let c = 0; c < size; c += 1) checkLine((r) => modules[r][c])
  return penalty + Math.floor(Math.abs((darkCount * 100) / (size * size) - 50) / 5) * 10
}

export function generateQrMatrix(text) {
  const raw = String(text ?? '')
  if (!raw) throw new Error('QR content must be non-empty')
  const bytes = UTF8.encode(raw)
  const spec = QR_VERSIONS_M.find((row) => bytes.length <= row[2] - (row[0] >= 10 ? 3 : 2))
  if (!spec) throw new Error(`QR content exceeds 362-byte capacity (${bytes.length})`)
  const [version, size, totalDataCw] = spec
  const codewords = interleaveBlocks(encodeDataCodewords(bytes, version, totalDataCw), spec)
  const { modules: base, isFn } = placeFunctionPatterns(spec)
  placeCodewords(base, isFn, size, codewords)

  let bestMask = 0
  let bestPenalty = Infinity
  let bestGrid = null
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = base.map((row) => new Uint8Array(row))
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        if (!isFn[r][c] && maskMatches(mask, r, c)) candidate[r][c] ^= 1
      }
    }
    writeFormatInfo(candidate, size, mask)
    const p = scorePenalty(candidate, size)
    if (p < bestPenalty) { bestPenalty = p; bestMask = mask; bestGrid = candidate }
  }
  return { version, size, mask: bestMask, eccLevel: 'M', modules: bestGrid }
}

export function buildQrSvgPathData(matrix, quietZone = 4) {
  const { size, modules } = matrix
  const parts = []
  for (let r = 0; r < size; r += 1) {
    const row = modules[r]
    for (let c = 0; c < size;) {
      if (!row[c]) { c += 1; continue }
      const start = c
      while (c < size && row[c]) c += 1
      parts.push(`M${start + quietZone} ${r + quietZone}h${c - start}v1h-${c - start}z`)
    }
  }
  return parts.join('')
}

function createQrSvgElementAttrs(total, className, ariaLabel, matrix) {
  return {
    class: className, viewBox: `0 0 ${total} ${total}`, role: 'img', 'aria-label': ariaLabel,
    'shape-rendering': 'crispEdges', 'data-qr-version': String(matrix.version), 'data-qr-size': String(matrix.size),
  }
}

export function createQrSvgElement(
  text,
  { doc = null, quietZone = 4, darkColor = '#151320', lightColor = '#FFFFFF', className = 'v5-wx-qr-svg', ariaLabel = '微信扫码连接二维码' } = {},
) {
  const d = resolveDoc(doc)
  if (!d) return null
  const matrix = generateQrMatrix(text)
  const total = matrix.size + quietZone * 2
  const pathData = buildQrSvgPathData(matrix, quietZone)
  return svgEl('svg', createQrSvgElementAttrs(total, className, ariaLabel, matrix), [
    svgEl('rect', { width: String(total), height: String(total), fill: lightColor }, [], d),
    svgEl('path', { d: pathData, fill: darkColor }, [], d),
  ], d)
}
