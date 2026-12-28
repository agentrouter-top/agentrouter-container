// Pure-Node PDF 1.x/2.x indirect object parser, balanced dictionary extractor,
// FlateDecode/ASCIIHex stream decompression (`node:zlib`), and PDF 1.5 ObjStm unpacker.
import { inflateRawSync, inflateSync } from 'node:zlib'
import { skipPdfLiteralString } from './pdf-cmap.ts'

const MAX_INFLATED_STREAM_BYTES = 32 * 1024 * 1024

export interface PdfIndirectObject {
  objNum: number
  genNum: number
  dict: string
  rawBody: string
  stream?: Buffer
}

export interface ParsedPdfDocument {
  version: string
  encrypted: boolean
  rootObjNum: number | null
  objects: Map<number, PdfIndirectObject>
  warnings: string[]
}

export function extractBalancedDict(
  raw: string,
  startAt: number,
): { dict: string; endPos: number } | null {
  if (raw[startAt] !== '<' || raw[startAt + 1] !== '<') return null
  let depth = 0
  let i = startAt
  const len = raw.length
  while (i < len) {
    const ch = raw[i]
    if (ch === '(') {
      i = skipPdfLiteralString(raw, i)
      continue
    }
    if (ch === '<' && raw[i + 1] === '<') {
      depth += 1
      i += 2
      continue
    }
    if (ch === '>' && raw[i + 1] === '>') {
      depth -= 1
      i += 2
      if (depth === 0) return { dict: raw.slice(startAt, i), endPos: i }
      continue
    }
    i += 1
  }
  return null
}

export function extractIndirectRef(dict: string, key: string): number | null {
  const re = new RegExp(`\\/${key}\\b\\s+(\\d+)\\s+\\d+\\s+R\\b`)
  const m = re.exec(dict)
  return m ? parseInt(m[1]!, 10) : null
}

export function extractIndirectRefs(dict: string, key: string): number[] {
  const single = extractIndirectRef(dict, key)
  if (single !== null) return [single]
  const arrRe = new RegExp(`\\/${key}\\b\\s*\\[([\\s\\S]*?)\\]`)
  const m = arrRe.exec(dict)
  if (!m) return []
  const refs: number[] = []
  const itemRe = /(\d+)\s+\d+\s+R\b/g
  let item: RegExpExecArray | null
  while ((item = itemRe.exec(m[1]!)) !== null) refs.push(parseInt(item[1]!, 10))
  return refs
}

export function extractSubDict(
  dict: string,
  key: string,
  objects: ReadonlyMap<number, PdfIndirectObject>,
): string | null {
  const ref = extractIndirectRef(dict, key)
  if (ref !== null) return objects.get(ref)?.dict ?? null
  const keyRe = new RegExp(`\\/${key}\\b\\s*<<`)
  const m = keyRe.exec(dict)
  if (!m) return null
  return extractBalancedDict(dict, m.index + m[0].length - 2)?.dict ?? null
}

function decodeAsciiHex(buf: Buffer): Buffer {
  const hex = buf.toString('latin1').replace(/[^0-9a-fA-F]/g, '')
  return Buffer.from(hex.length % 2 === 1 ? `${hex}0` : hex, 'hex')
}

export function decodePdfStream(obj: PdfIndirectObject | undefined): Buffer | null {
  if (!obj?.stream) return null
  let data = obj.stream
  const filterMatch = /\/Filter\b\s*(\[[^\]]*\]|\/[A-Za-z0-9]+)/.exec(obj.dict)
  if (!filterMatch) return data
  const filters = filterMatch[1]!.match(/\/[A-Za-z0-9]+/g) ?? []
  for (const filter of filters) {
    if (filter === '/FlateDecode' || filter === '/Fl') {
      try {
        data = inflateSync(data, { maxOutputLength: MAX_INFLATED_STREAM_BYTES })
      } catch {
        try {
          data = inflateRawSync(data, { maxOutputLength: MAX_INFLATED_STREAM_BYTES })
        } catch {
          return null
        }
      }
    } else if (filter === '/ASCIIHexDecode' || filter === '/AHx') {
      data = decodeAsciiHex(data)
    } else {
      return null
    }
  }
  return data
}

function unpackObjectStreams(objects: Map<number, PdfIndirectObject>): void {
  const objStms = [...objects.values()].filter((o) => /\/Type\s*\/ObjStm\b/.test(o.dict))
  for (const stmObj of objStms) {
    const nMatch = /\/N\s+(\d+)/.exec(stmObj.dict)
    const firstMatch = /\/First\s+(\d+)/.exec(stmObj.dict)
    if (!nMatch || !firstMatch) continue
    const decoded = decodePdfStream(stmObj)
    if (!decoded) continue
    const count = parseInt(nMatch[1]!, 10)
    const first = parseInt(firstMatch[1]!, 10)
    const header = decoded.subarray(0, first).toString('latin1').trim().split(/\s+/)
    const pairs: Array<{ num: number; off: number }> = []
    for (let i = 0; i < count && i * 2 + 1 < header.length; i += 1) {
      const num = parseInt(header[i * 2]!, 10)
      const off = parseInt(header[i * 2 + 1]!, 10)
      if (Number.isFinite(num) && Number.isFinite(off)) pairs.push({ num, off })
    }
    const bodyStr = decoded.subarray(first).toString('latin1')
    for (let i = 0; i < pairs.length; i += 1) {
      const cur = pairs[i]!
      const nextOff = i + 1 < pairs.length ? pairs[i + 1]!.off : bodyStr.length
      const rawBody = bodyStr.slice(cur.off, nextOff).trim()
      if (!objects.has(cur.num)) {
        const dictStart = rawBody.indexOf('<<')
        const dict = dictStart >= 0 ? (extractBalancedDict(rawBody, dictStart)?.dict ?? '') : ''
        objects.set(cur.num, { objNum: cur.num, genNum: 0, dict, rawBody })
      }
    }
  }
}

export function parsePdfDocument(buf: Buffer): ParsedPdfDocument {
  const warnings: string[] = []
  const head = buf.subarray(0, Math.min(buf.length, 1024)).toString('latin1')
  const verMatch = /%PDF-(\d+\.\d+)/.exec(head)
  if (!verMatch) throw new Error('Invalid PDF file: %PDF- header signature not found')

  const raw = buf.toString('latin1')
  const objects = new Map<number, PdfIndirectObject>()
  const objHeaderRe = /(?:^|[\r\n\s])(\d+)\s+(\d+)\s+obj(?:\s|<<|\[|\(|\/|%)/g
  let match: RegExpExecArray | null

  while ((match = objHeaderRe.exec(raw)) !== null) {
    const objNum = parseInt(match[1]!, 10)
    const genNum = parseInt(match[2]!, 10)
    const tailLen = match[0].endsWith('<<') ? 2 : /[\[\(\/%]$/.test(match[0]) ? 1 : 0
    const headerEnd = match.index + match[0].length - tailLen
    const leadingWs = raw.slice(headerEnd, headerEnd + 2048).match(/^\s*/)?.[0].length ?? 0
    const bodyStart = headerEnd + leadingWs

    let dict = ''
    let afterDict = bodyStart
    if (raw[bodyStart] === '<' && raw[bodyStart + 1] === '<') {
      const parsedDict = extractBalancedDict(raw, bodyStart)
      if (parsedDict) {
        dict = parsedDict.dict
        afterDict = parsedDict.endPos
      }
    }

    const streamKw = /^\s*stream\r?\n/.exec(raw.slice(afterDict, afterDict + 32))
    let stream: Buffer | undefined
    let endObjPos = -1

    if (streamKw) {
      const streamDataStart = afterDict + streamKw[0].length
      const directLenMatch = /\/Length\b\s+(\d+)(?!\s+\d+\s+R\b)/.exec(dict)
      let streamDataEnd = -1
      if (directLenMatch) {
        const candidateEnd = streamDataStart + parseInt(directLenMatch[1]!, 10)
        if (
          candidateEnd <= buf.length &&
          /^\r?\n?\s*endstream\b/.test(raw.slice(candidateEnd, candidateEnd + 24))
        ) {
          streamDataEnd = candidateEnd
        }
      }
      if (streamDataEnd === -1) {
        const endStreamIdx = raw.indexOf('endstream', streamDataStart)
        if (endStreamIdx !== -1) {
          streamDataEnd = endStreamIdx
          if (streamDataEnd > streamDataStart && raw[streamDataEnd - 1] === '\n') streamDataEnd -= 1
          if (streamDataEnd > streamDataStart && raw[streamDataEnd - 1] === '\r') streamDataEnd -= 1
        }
      }
      if (streamDataEnd >= streamDataStart) {
        stream = buf.subarray(streamDataStart, streamDataEnd)
        endObjPos = raw.indexOf('endobj', streamDataEnd)
      }
    } else {
      endObjPos = raw.indexOf('endobj', afterDict)
    }

    const rawBody = endObjPos !== -1 ? raw.slice(bodyStart, endObjPos).trim() : dict
    objects.set(objNum, { objNum, genNum, dict, rawBody, stream })
    if (endObjPos !== -1) objHeaderRe.lastIndex = endObjPos + 6
  }

  unpackObjectStreams(objects)

  let rootObjNum: number | null = null
  let encrypted = false
  const trailerRe = /trailer\s*<<[\s\S]*?>>/g
  let tr: RegExpExecArray | null
  while ((tr = trailerRe.exec(raw)) !== null) {
    const r = extractIndirectRef(tr[0], 'Root')
    if (r !== null) rootObjNum = r
    if (/\/Encrypt\b/.test(tr[0])) encrypted = true
  }
  for (const obj of objects.values()) {
    if (/\/Type\s*\/XRef\b/.test(obj.dict)) {
      const r = extractIndirectRef(obj.dict, 'Root')
      if (r !== null && rootObjNum === null) rootObjNum = r
      if (/\/Encrypt\b/.test(obj.dict)) encrypted = true
    }
    if (rootObjNum === null && /\/Type\s*\/Catalog\b/.test(obj.dict)) rootObjNum = obj.objNum
  }

  return { version: verMatch[1]!, encrypted, rootObjNum, objects, warnings }
}
