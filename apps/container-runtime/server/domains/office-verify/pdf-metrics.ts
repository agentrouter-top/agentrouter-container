// Pure-Node zero-native-dep PDF structural inspector for Gotenberg LibreOffice output.
// Strictly O(N) linear scan with bounded object/inflate caps — ZERO ReDoS, ZERO document prose returned!
import path from 'node:path'
import { inflateSync } from 'node:zlib'
import type { OfficeVerifyMetrics, OfficeVerifyOrientationSummary } from '@agentrouter-top/container-protocol'
import { hasPdfMagicHeader } from '../preview/office-preview-service.ts'

const MAX_SCAN_BYTES = 32 * 1024 * 1024, MAX_OBJECTS = 20_000, MAX_DICT_BYTES = 32_768
const MAX_STREAM_INSPECT_BYTES = 262_144, MAX_TOTAL_INFLATE_BYTES = 4 * 1024 * 1024
const MAX_TOTAL_ANALYZE_BYTES = 8 * 1024 * 1024, MAX_REFS_PER_PAGE = 256
const PRESENTATION_EXTS = new Set(['.pptx', '.ppt', '.odp']), SPREADSHEET_EXTS = new Set(['.xlsx', '.xls', '.ods'])
const GRAPHIC_OPS = new Set(['Do', 're', 'f', 'F', 'S', 'B', 'BI', 'sh'])

interface PdfObjectMeta { objNum: number; dict: string; streamStart: number; streamEnd: number; isFlate: boolean }

export interface InspectPdfMetricsOptions {
  sourceBytes: number; conversionMs: number; filename: string
  mimeType?: string | null; previewPdfUrl?: string; cacheHit?: boolean
}

const isWs = (b: number): boolean => b === 32 || b === 9 || b === 10 || b === 13 || b === 12 || b === 0
const isDigit = (c: number): boolean => c >= 48 && c <= 57
const isDelim = (c: number): boolean =>
  isWs(c) || c === 47 || c === 60 || c === 62 || c === 91 || c === 93 || c === 40 || c === 41 || c === 123 || c === 125 || c === 37
const skipWs = (s: string, i: number): number => { while (i < s.length && isWs(s.charCodeAt(i))) i += 1; return i }
const scanDigits = (s: string, i: number): number => { while (i < s.length && isDigit(s.charCodeAt(i))) i += 1; return i }

function findTokenPos(str: string, token: string, from = 0): number {
  for (let idx = str.indexOf(token, from); idx !== -1; idx = str.indexOf(token, idx + 1)) {
    const after = idx + token.length
    if (after >= str.length || isDelim(str.charCodeAt(after))) return idx
  }
  return -1
}

function hasPdfType(dict: string, expectedType: string): boolean {
  const target = `/${expectedType}`
  for (let pos = findTokenPos(dict, '/Type', 0); pos !== -1; pos = findTokenPos(dict, '/Type', pos + 5)) {
    const i = skipWs(dict, pos + 5)
    if (dict.startsWith(target, i) && (i + target.length >= dict.length || isDelim(dict.charCodeAt(i + target.length)))) return true
  }
  return false
}

function parseDirectInt(dict: string, token: string): number | null {
  const pos = findTokenPos(dict, token, 0)
  if (pos === -1) return null
  let i = skipWs(dict, pos + token.length)
  const sign = dict.charCodeAt(i) === 45 ? -1 : 1
  if (dict.charCodeAt(i) === 45 || dict.charCodeAt(i) === 43) i += 1
  const end = scanDigits(dict, i)
  if (end === i) return null
  const gStart = skipWs(dict, end), gEnd = scanDigits(dict, gStart)
  if (gEnd > gStart && dict.charCodeAt(skipWs(dict, gEnd)) === 82) return null
  return sign * Number(dict.slice(i, end))
}

function parseIndirectRef(dict: string, token: string): number | null {
  const pos = findTokenPos(dict, token, 0)
  if (pos === -1) return null
  const nStart = skipWs(dict, pos + token.length), nEnd = scanDigits(dict, nStart)
  const gStart = skipWs(dict, nEnd), gEnd = scanDigits(dict, gStart)
  return nEnd > nStart && gEnd > gStart && dict.charCodeAt(skipWs(dict, gEnd)) === 82 ? Number(dict.slice(nStart, nEnd)) : null
}

function parseBox(dict: string, token: string): { widthPt: number; heightPt: number } | null {
  const pos = findTokenPos(dict, token, 0)
  if (pos === -1) return null
  const open = dict.indexOf('[', pos + token.length)
  const close = open === -1 || open - pos > 32 ? -1 : dict.indexOf(']', open + 1)
  if (close === -1 || close - open > 128) return null
  const parts = dict.slice(open + 1, close).trim().split(/\s+/).map(Number)
  return parts.length >= 4 && !parts.some((n) => !Number.isFinite(n))
    ? { widthPt: Math.abs(parts[2]! - parts[0]!), heightPt: Math.abs(parts[3]! - parts[1]!) }
    : null
}

function parseContentsRefs(dict: string): number[] {
  const pos = findTokenPos(dict, '/Contents', 0)
  if (pos === -1) return []
  const i = skipWs(dict, pos + 9)
  if (dict.charCodeAt(i) === 91) {
    const close = dict.indexOf(']', i + 1)
    if (close === -1 || close - i > 4096) return []
    const tokens = dict.slice(i + 1, close).trim().split(/\s+/), refs: number[] = []
    for (let t = 0; t + 2 < tokens.length; t += 1) if (tokens[t + 2] === 'R') { const n = Number(tokens[t]); if (Number.isInteger(n) && n > 0) refs.push(n); t += 2 }
    return refs
  }
  const single = parseIndirectRef(dict, '/Contents')
  return single !== null && single > 0 ? [single] : []
}

function parseObjHeaderBackwards(buf: Buffer, objTokenPos: number): number | null {
  let i = objTokenPos - 1
  const minPos = Math.max(0, objTokenPos - 32)
  while (i >= minPos && isWs(buf[i]!)) i -= 1
  const genEnd = i + 1
  while (i >= minPos && isDigit(buf[i]!)) i -= 1
  if (i + 1 === genEnd) return null
  while (i >= minPos && isWs(buf[i]!)) i -= 1
  const numEnd = i + 1
  while (i >= minPos && isDigit(buf[i]!)) i -= 1
  if (i + 1 === numEnd || (i >= 0 && !isWs(buf[i]!) && buf[i] !== 37)) return null
  const num = Number(buf.toString('latin1', i + 1, numEnd))
  return Number.isInteger(num) && num > 0 ? num : null
}

function scanPdfObjects(buf: Buffer): { objects: Map<number, PdfObjectMeta>; order: PdfObjectMeta[]; truncated: boolean } {
  const objects = new Map<number, PdfObjectMeta>()
  const order: PdfObjectMeta[] = []
  const scanLimit = Math.min(buf.length, MAX_SCAN_BYTES)
  const scanBuf = buf.length > scanLimit ? buf.subarray(0, scanLimit) : buf
  let noEndstreamFound = false
  let cachedEndstreamPos = -2
  for (let cursor = 0; cursor < scanLimit && order.length < MAX_OBJECTS; ) {
    const objPos = scanBuf.indexOf('obj', cursor)
    if (objPos === -1 || objPos >= scanLimit) break
    cursor = objPos + 3
    if (objPos === 0 || !isWs(scanBuf[objPos - 1]!) || (cursor < scanLimit && !isDelim(scanBuf[cursor]!))) continue
    const objNum = parseObjHeaderBackwards(scanBuf, objPos)
    if (objNum === null) continue
    const endObjPos = scanBuf.indexOf('endobj', cursor)
    if (endObjPos === -1) break
    const streamPos = scanBuf.subarray(cursor, Math.min(endObjPos, cursor + MAX_DICT_BYTES)).indexOf('stream')
    let dict = '', streamStart = -1, streamEnd = -1, nextCursor = endObjPos + 6
    if (streamPos !== -1) {
      const afterStream = cursor + streamPos + 6, nextByte = scanBuf[afterStream]
      if (nextByte === 10 || nextByte === 13) {
        dict = scanBuf.toString('latin1', cursor, Math.min(cursor + streamPos, cursor + MAX_DICT_BYTES))
        streamStart = nextByte === 13 && scanBuf[afterStream + 1] === 10 ? afterStream + 2 : afterStream + 1
        const declaredLen = parseDirectInt(dict, '/Length')
        let endStreamPos = -1
        if (!noEndstreamFound && declaredLen !== null && declaredLen >= 0 && streamStart + declaredLen <= scanLimit) {
          const probeStart = streamStart + declaredLen
          const probeEnd = Math.min(scanLimit, probeStart + 17)
          const relProbe = scanBuf.subarray(probeStart, probeEnd).indexOf('endstream')
          if (relProbe !== -1 && relProbe <= 8) { endStreamPos = probeStart + relProbe; streamEnd = probeStart }
        }
        if (endStreamPos === -1 && !noEndstreamFound) {
          if (cachedEndstreamPos === -2 || cachedEndstreamPos < streamStart) {
            cachedEndstreamPos = scanBuf.indexOf('endstream', streamStart)
          }
          if (cachedEndstreamPos === -1) {
            noEndstreamFound = true
          } else {
            endStreamPos = cachedEndstreamPos
            streamEnd = endStreamPos
          }
        }
        if (endStreamPos !== -1) {
          const realEndObj = scanBuf.indexOf('endobj', endStreamPos + 9)
          nextCursor = realEndObj !== -1 ? realEndObj + 6 : endStreamPos + 9
        }
      }
    }
    if (!dict) dict = scanBuf.toString('latin1', cursor, Math.min(endObjPos, cursor + MAX_DICT_BYTES))
    const meta: PdfObjectMeta = { objNum, dict, streamStart, streamEnd, isFlate: findTokenPos(dict, '/FlateDecode', 0) !== -1 }
    objects.set(objNum, meta)
    order.push(meta)
    cursor = nextCursor
  }
  return { objects, order, truncated: buf.length > MAX_SCAN_BYTES || order.length >= MAX_OBJECTS }
}

function analyzeContentStream(text: string): { hasText: boolean; hasGraphics: boolean } {
  let hasText = false, hasGraphics = false, inString = 0, tokenStart = -1
  const len = Math.min(text.length, MAX_STREAM_INSPECT_BYTES)
  for (let i = 0; i <= len; i += 1) {
    const ch = i < len ? text.charCodeAt(i) : 32
    if (inString > 0) { if (ch === 92) i += 1; else if (ch === 40) inString += 1; else if (ch === 41) inString -= 1; continue }
    if (ch === 40) { inString = 1; tokenStart = -1; continue }
    if (!isDelim(ch)) { if (tokenStart === -1) tokenStart = i }
    else if (tokenStart !== -1) {
      const tok = text.slice(tokenStart, i); tokenStart = -1
      if (tok === 'Tj' || tok === 'TJ' || tok === "'" || tok === '"') hasText = true
      else if (GRAPHIC_OPS.has(tok)) hasGraphics = true
      if (hasText && hasGraphics) break
    }
  }
  return { hasText, hasGraphics }
}

export function inspectPdfMetrics(pdfBytes: Uint8Array, options: InspectPdfMetricsOptions): OfficeVerifyMetrics {
  const sourceBytes = Math.max(0, Math.floor(options.sourceBytes)), conversionMs = Math.max(0, Math.floor(options.conversionMs))
  const base = {
    pdfBytes: pdfBytes.byteLength, sourceBytes, conversionMs,
    ...(options.previewPdfUrl ? { previewPdfUrl: options.previewPdfUrl } : {}),
    ...(options.cacheHit !== undefined ? { cacheHit: options.cacheHit } : {}),
  }
  if (!hasPdfMagicHeader(pdfBytes)) {
    return { ...base, pageCount: 0, emptyPageCount: 0, suspectedOverflowPages: [], warnings: ['invalid_pdf_header'], orientationSummary: 'unknown' }
  }
  const buf = Buffer.from(pdfBytes.buffer, pdfBytes.byteOffset, pdfBytes.byteLength)
  const { objects, order, truncated } = scanPdfObjects(buf)
  const warnings = new Set<string>(truncated ? ['pdf_scan_truncated'] : [])
  const pagesNodes = new Map<number, { box: { widthPt: number; heightPt: number } | null; count: number | null }>()
  const pageObjs: PdfObjectMeta[] = []
  for (const obj of order) {
    if (hasPdfType(obj.dict, 'Page')) pageObjs.push(obj)
    else if (hasPdfType(obj.dict, 'Pages')) pagesNodes.set(obj.objNum, { box: parseBox(obj.dict, '/MediaBox') ?? parseBox(obj.dict, '/CropBox'), count: parseDirectInt(obj.dict, '/Count') })
  }
  const fallbackBox = [...pagesNodes.values()].find((p) => p.box)?.box ?? null
  let totalInflated = 0
  let totalAnalyzedBytes = 0
  const streamAnalysisCache = new Map<number, { bytes: number; hasText: boolean; hasGraphics: boolean }>()
  const stats = pageObjs.map((page, idx) => {
    const parentNum = parseIndirectRef(page.dict, '/Parent')
    const box = parseBox(page.dict, '/CropBox') ?? parseBox(page.dict, '/MediaBox') ?? (parentNum ? pagesNodes.get(parentNum)?.box : null) ?? fallbackBox
    const rot = ((parseDirectInt(page.dict, '/Rotate') ?? 0) % 360 + 360) % 360
    const widthPt = box ? (rot === 90 || rot === 270 ? box.heightPt : box.widthPt) : null
    const heightPt = box ? (rot === 90 || rot === 270 ? box.widthPt : box.heightPt) : null
    const orient: 'portrait' | 'landscape' | 'square' | 'unknown' =
      widthPt && heightPt ? (widthPt > heightPt * 1.05 ? 'landscape' : heightPt > widthPt * 1.05 ? 'portrait' : 'square') : 'unknown'
    const uniqueRefs = [...new Set(parseContentsRefs(page.dict))].slice(0, MAX_REFS_PER_PAGE)
    let bytes = 0, hasText = false, hasGraphics = false
    for (const ref of uniqueRefs) {
      const cached = streamAnalysisCache.get(ref)
      if (cached) {
        bytes += cached.bytes
        if (cached.hasText) hasText = true
        if (cached.hasGraphics) hasGraphics = true
        continue
      }
      const s = objects.get(ref)
      if (!s || s.streamStart < 0 || s.streamEnd <= s.streamStart) continue
      const raw = buf.subarray(s.streamStart, Math.min(s.streamEnd, s.streamStart + MAX_STREAM_INSPECT_BYTES))
      const analyzeBudget = MAX_TOTAL_ANALYZE_BYTES - totalAnalyzedBytes
      if (analyzeBudget <= 0) {
        warnings.add('pdf_analysis_budget_exceeded')
        const fallback = { bytes: raw.byteLength, hasText: false, hasGraphics: true }
        streamAnalysisCache.set(ref, fallback)
        bytes += fallback.bytes; hasGraphics = true
        continue
      }
      let decoded = raw
      if (s.isFlate) {
        const inflateBudget = Math.min(MAX_TOTAL_INFLATE_BYTES - totalInflated, analyzeBudget)
        try {
          if (inflateBudget <= 0) throw new Error('budget')
          decoded = inflateSync(raw, { maxOutputLength: Math.min(MAX_STREAM_INSPECT_BYTES, inflateBudget) })
          totalInflated += decoded.byteLength
        } catch {
          const fallback = { bytes: raw.byteLength, hasText: false, hasGraphics: true }
          streamAnalysisCache.set(ref, fallback)
          bytes += fallback.bytes; hasGraphics = true
          continue
        }
      } else if (decoded.byteLength > analyzeBudget) {
        warnings.add('pdf_analysis_budget_exceeded')
        decoded = decoded.subarray(0, analyzeBudget)
      }
      totalAnalyzedBytes += decoded.byteLength
      const a = analyzeContentStream(decoded.toString('latin1'))
      const result = { bytes: decoded.byteLength, hasText: a.hasText, hasGraphics: a.hasGraphics }
      streamAnalysisCache.set(ref, result)
      bytes += result.bytes
      if (result.hasText) hasText = true
      if (result.hasGraphics) hasGraphics = true
    }
    return { pageNum: idx + 1, bytes, empty: uniqueRefs.length === 0 || bytes === 0 || (!hasText && !hasGraphics && bytes < 120), widthPt, heightPt, orient }
  })
  const pageCount = stats.length > 0 ? stats.length : Math.max(0, ...[...pagesNodes.values()].map((p) => p.count ?? 0))
  if (pageCount === 0) warnings.add('zero_pages_detected')
  if (sourceBytes > 0 && pdfBytes.byteLength < 500) warnings.add('suspiciously_small_pdf')
  const emptyPageCount = stats.filter((p) => p.empty).length
  const overflowSet = new Set<number>()
  if (emptyPageCount > 0) { warnings.add('empty_pages_detected'); if (pageCount > 1) for (const p of stats) if (p.empty) overflowSet.add(p.pageNum) }
  const nonEmptyBytes = stats.filter((p) => !p.empty).map((p) => p.bytes).sort((a, b) => a - b)
  const medianBytes = nonEmptyBytes.length > 0 ? nonEmptyBytes[Math.floor(nonEmptyBytes.length / 2)]! : 0
  if (stats.length >= 2 && medianBytes >= 500) for (const p of stats) if (!p.empty && p.bytes < 160 && p.bytes < medianBytes * 0.12) { overflowSet.add(p.pageNum); warnings.add('suspected_sparse_overflow_page') }
  const ext = path.posix.extname(String(options.filename || '').trim().toLowerCase())
  const orientSet = new Set(stats.map((p) => p.orient).filter((o) => o !== 'unknown'))
  const firstDim = stats.find((p) => p.widthPt && p.heightPt)
  for (const p of stats) {
    if (p.widthPt !== null && p.heightPt !== null && (p.widthPt < 72 || p.heightPt < 72 || p.widthPt > 3000 || p.heightPt > 3000)) { warnings.add('anomalous_page_dimensions'); overflowSet.add(p.pageNum) }
    if (PRESENTATION_EXTS.has(ext)) {
      if (p.orient === 'portrait') { warnings.add('pptx_portrait_slide_detected'); overflowSet.add(p.pageNum) }
      if (firstDim?.widthPt && firstDim?.heightPt && p.widthPt && p.heightPt && (Math.abs(p.widthPt - firstDim.widthPt) > firstDim.widthPt * 0.05 || Math.abs(p.heightPt - firstDim.heightPt) > firstDim.heightPt * 0.05)) { warnings.add('slide_dimension_mismatch'); overflowSet.add(p.pageNum) }
    }
  }
  if (orientSet.size > 1) warnings.add('mixed_page_orientations')
  if (SPREADSHEET_EXTS.has(ext) && pageCount > 1 && orientSet.has('portrait')) warnings.add('xlsx_portrait_multipage_check_fit_to_page')
  const orientationSummary: OfficeVerifyOrientationSummary = orientSet.size === 0 ? 'unknown' : orientSet.size > 1 ? 'mixed' : ([...orientSet][0] as OfficeVerifyOrientationSummary)
  return { ...base, pageCount, emptyPageCount, suspectedOverflowPages: [...overflowSet].sort((a, b) => a - b).slice(0, 100), warnings: [...warnings].slice(0, 32), orientationSummary }
}
