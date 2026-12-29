// Pure-Node PDF string literal/hex parsers, UTF-16BE/UTF-8 metadata string decoding,
// and /ToUnicode CMap (`beginbfchar` / `beginbfrange`) decoder for CJK/Unicode PDFs.

export interface PdfToUnicodeMap {
  entries: Map<string, string>
  keyHexLengths: number[]
}

export function skipPdfLiteralString(raw: string, startPos: number): number {
  let i = startPos + 1
  let depth = 1
  while (i < raw.length && depth > 0) {
    const ch = raw[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '(') depth += 1
    else if (ch === ')') depth -= 1
    i += 1
  }
  return i
}

export function parsePdfLiteralString(
  raw: string,
  startPos: number,
): { bytes: Buffer; nextPos: number } {
  const bytes: number[] = []
  let i = startPos + 1
  let depth = 1
  const len = raw.length

  while (i < len && depth > 0) {
    const ch = raw[i]!
    if (ch === '\\') {
      i += 1
      if (i >= len) break
      const esc = raw[i]!
      if (esc === 'n') {
        bytes.push(0x0a)
        i += 1
      } else if (esc === 'r') {
        bytes.push(0x0d)
        i += 1
      } else if (esc === 't') {
        bytes.push(0x09)
        i += 1
      } else if (esc === 'b') {
        bytes.push(0x08)
        i += 1
      } else if (esc === 'f') {
        bytes.push(0x0c)
        i += 1
      } else if (esc === '(' || esc === ')' || esc === '\\') {
        bytes.push(esc.charCodeAt(0))
        i += 1
      } else if (esc === '\r') {
        i += raw[i + 1] === '\n' ? 2 : 1
      } else if (esc === '\n') {
        i += 1
      } else if (esc >= '0' && esc <= '7') {
        let oct = esc
        i += 1
        for (let k = 0; k < 2 && i < len && raw[i]! >= '0' && raw[i]! <= '7'; k += 1) {
          oct += raw[i]!
          i += 1
        }
        bytes.push(parseInt(oct, 8) & 0xff)
      } else {
        bytes.push(esc.charCodeAt(0) & 0xff)
        i += 1
      }
      continue
    }
    if (ch === '(') {
      depth += 1
      bytes.push(0x28)
      i += 1
      continue
    }
    if (ch === ')') {
      depth -= 1
      if (depth > 0) bytes.push(0x29)
      i += 1
      continue
    }
    bytes.push(raw.charCodeAt(i) & 0xff)
    i += 1
  }

  return { bytes: Buffer.from(bytes), nextPos: i }
}

export function parsePdfHexString(
  raw: string,
  startPos: number,
): { bytes: Buffer; nextPos: number } {
  let i = startPos + 1
  let hex = ''
  while (i < raw.length && raw[i] !== '>') {
    const ch = raw[i]!
    if (/[0-9a-fA-F]/.test(ch)) hex += ch
    i += 1
  }
  if (i < raw.length && raw[i] === '>') i += 1
  if (hex.length % 2 === 1) hex += '0'
  return { bytes: Buffer.from(hex, 'hex'), nextPos: i }
}

export function decodeUtf16Be(bytes: Buffer): string {
  const start = bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff ? 2 : 0
  const codes: number[] = []
  for (let i = start; i + 1 < bytes.length; i += 2) {
    codes.push((bytes[i]! << 8) | bytes[i + 1]!)
  }
  return String.fromCharCode(...codes)
}

export function decodePdfMetadataString(bytes: Buffer): string {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return decodeUtf16Be(bytes)
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return bytes.subarray(3).toString('utf8')
  }
  return bytes.toString('latin1')
}

function hexToUtf16String(hexRaw: string): string {
  const clean = hexRaw.replace(/\s+/g, '')
  if (!clean) return ''
  const padded = clean.length % 2 === 1 ? `0${clean}` : clean
  const buf = Buffer.from(padded, 'hex')
  if (buf.length >= 2 && buf.length % 2 === 0) return decodeUtf16Be(buf)
  return buf.toString('latin1')
}

export function parseToUnicodeCMap(cmapText: string): PdfToUnicodeMap {
  const entries = new Map<string, string>()
  const keyLengths = new Set<number>()

  const bfCharRe = /beginbfchar([\s\S]*?)endbfchar/g
  let m: RegExpExecArray | null
  while ((m = bfCharRe.exec(cmapText)) !== null) {
    const pairRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g
    let pair: RegExpExecArray | null
    while ((pair = pairRe.exec(m[1]!)) !== null) {
      const src = pair[1]!.toUpperCase()
      const dst = hexToUtf16String(pair[2]!)
      if (src && dst) {
        entries.set(src, dst)
        keyLengths.add(src.length)
      }
    }
  }

  const bfRangeRe = /beginbfrange([\s\S]*?)endbfrange/g
  while ((m = bfRangeRe.exec(cmapText)) !== null) {
    const lineRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(\[[\s\S]*?\]|<[0-9a-fA-F]+>)/g
    let row: RegExpExecArray | null
    while ((row = lineRe.exec(m[1]!)) !== null) {
      const srcLen = row[1]!.length
      const startCode = parseInt(row[1]!, 16)
      const endCode = parseInt(row[2]!, 16)
      const target = row[3]!
      if (!Number.isFinite(startCode) || !Number.isFinite(endCode) || endCode < startCode) continue
      const span = Math.min(endCode - startCode, 4096)

      if (target.startsWith('[')) {
        const dsts = [...target.matchAll(/<([0-9a-fA-F]+)>/g)].map((x) => hexToUtf16String(x[1]!))
        for (let offset = 0; offset <= span && offset < dsts.length; offset += 1) {
          const srcHex = (startCode + offset).toString(16).toUpperCase().padStart(srcLen, '0')
          entries.set(srcHex, dsts[offset]!)
          keyLengths.add(srcLen)
        }
      } else {
        const dstHex = target.slice(1, -1)
        const dstBase = parseInt(dstHex, 16)
        const dstLen = dstHex.length
        for (let offset = 0; offset <= span; offset += 1) {
          const srcHex = (startCode + offset).toString(16).toUpperCase().padStart(srcLen, '0')
          const nextDstHex = (dstBase + offset).toString(16).toUpperCase().padStart(dstLen, '0')
          entries.set(srcHex, hexToUtf16String(nextDstHex))
          keyLengths.add(srcLen)
        }
      }
    }
  }

  return { entries, keyHexLengths: [...keyLengths].sort((a, b) => b - a) }
}

export function decodeBytesWithCMap(bytes: Buffer, cmap?: PdfToUnicodeMap): string {
  if (cmap && cmap.entries.size > 0 && cmap.keyHexLengths.length > 0) {
    const hex = bytes.toString('hex').toUpperCase()
    // Advance by min(keyHexLengths) on unmapped codes so 2-byte CIDFont CMaps (keyHexLengths=[4])
    // never drift out of phase by 1 byte or emit bogus Latin-1 ASCII from raw CID bytes.
    const minStep = Math.max(2, Math.min(...cmap.keyHexLengths))
    let out = ''
    let pos = 0
    while (pos < hex.length) {
      let matched = false
      for (const kLen of cmap.keyHexLengths) {
        if (pos + kLen <= hex.length) {
          const hit = cmap.entries.get(hex.slice(pos, pos + kLen))
          if (hit !== undefined) {
            out += hit
            pos += kLen
            matched = true
            break
          }
        }
      }
      if (!matched) {
        if (minStep === 2) {
          const byteVal = parseInt(hex.slice(pos, pos + 2), 16)
          if (Number.isFinite(byteVal) && byteVal >= 0x20 && byteVal <= 0x7e) {
            out += String.fromCharCode(byteVal)
          }
        }
        pos += minStep
      }
    }
    return out
  }
  return decodePdfMetadataString(bytes)
}
