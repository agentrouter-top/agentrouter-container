// Zero-Python pure-Node PDF 1.x/2.x extractor:
// - Walks /Pages tree for exact page ordering and /Outlines for bookmark titles
// - Decodes FlateDecode streams & /ToUnicode CMap (CJK/Unicode) via pdf-objects/pdf-cmap/pdf-stream
// - Flags image-only scanned pages (`scannedSuspectedPages`) with actionable OCR warnings
// - Gracefully handles encrypted or corrupt PDFs without crashing
import {
  decodePdfMetadataString,
  parsePdfHexString,
  parsePdfLiteralString,
  parseToUnicodeCMap,
  type PdfToUnicodeMap,
} from './pdf-cmap.ts'
import {
  decodePdfStream,
  extractIndirectRef,
  extractIndirectRefs,
  extractSubDict,
  parsePdfDocument,
  type ParsedPdfDocument,
  type PdfIndirectObject,
} from './pdf-objects.ts'
import { extractTextFromPdfContentStream } from './pdf-stream.ts'
import { createCharBudget, type OfficeExtractInput } from './shared.ts'

export interface PdfOutlineItem {
  level: number
  title: string
}

export interface PdfPageItem {
  pageNumber: number
  text: string
  charCount: number
  hasImages: boolean
  scannedSuspected: boolean
}

export interface PdfExtractResult {
  format: 'pdf'
  filePath: string
  outlineOnly: boolean
  pdfVersion: string | null
  pageCount: number
  encrypted: boolean
  outlines: PdfOutlineItem[]
  pages: PdfPageItem[]
  scannedSuspectedPages: number[]
  warnings: string[]
  error: string | null
  pagination: {
    pageStart: number
    pageEnd: number
    returnedPages: number
    hasMore: boolean
  }
  truncated: boolean
  nextCursor: Record<string, number> | null
  hint: string | null
}

interface PageNode {
  obj: PdfIndirectObject
  inheritedResources: string | null
}

function collectPagesInOrder(doc: ParsedPdfDocument): PageNode[] {
  const pages: PageNode[] = []
  const visited = new Set<number>()

  const walkTree = (objNum: number, inheritedResources: string | null): void => {
    if (visited.has(objNum)) return
    visited.add(objNum)
    const obj = doc.objects.get(objNum)
    if (!obj) return
    const ownResources = extractSubDict(obj.dict, 'Resources', doc.objects) ?? inheritedResources
    if (/\/Type\s*\/Pages\b/.test(obj.dict)) {
      for (const kid of extractIndirectRefs(obj.dict, 'Kids')) walkTree(kid, ownResources)
      return
    }
    if (/\/Type\s*\/Page\b/.test(obj.dict) && !/\/Type\s*\/Pages\b/.test(obj.dict)) {
      pages.push({ obj, inheritedResources: ownResources })
    }
  }

  if (doc.rootObjNum !== null) {
    const catalog = doc.objects.get(doc.rootObjNum)
    const pagesRef = catalog ? extractIndirectRef(catalog.dict, 'Pages') : null
    if (pagesRef !== null) walkTree(pagesRef, null)
  }

  if (pages.length === 0) {
    for (const obj of [...doc.objects.values()].sort((a, b) => a.objNum - b.objNum)) {
      if (/\/Type\s*\/Page\b/.test(obj.dict) && !/\/Type\s*\/Pages\b/.test(obj.dict)) {
        pages.push({
          obj,
          inheritedResources: extractSubDict(obj.dict, 'Resources', doc.objects),
        })
      }
    }
  }

  return pages
}

function extractOutlineTitle(dict: string): string {
  const m = /\/Title\b\s*/.exec(dict)
  if (!m) return ''
  const pos = m.index + m[0].length
  if (dict[pos] === '(') return decodePdfMetadataString(parsePdfLiteralString(dict, pos).bytes).trim()
  if (dict[pos] === '<' && dict[pos + 1] !== '<') {
    return decodePdfMetadataString(parsePdfHexString(dict, pos).bytes).trim()
  }
  return ''
}

function extractOutlines(doc: ParsedPdfDocument): PdfOutlineItem[] {
  if (doc.rootObjNum === null) return []
  const catalog = doc.objects.get(doc.rootObjNum)
  const outlinesRef = catalog ? extractIndirectRef(catalog.dict, 'Outlines') : null
  if (outlinesRef === null) return []
  const outlinesObj = doc.objects.get(outlinesRef)
  const firstRef = outlinesObj ? extractIndirectRef(outlinesObj.dict, 'First') : null
  if (firstRef === null) return []

  const items: PdfOutlineItem[] = []
  const visited = new Set<number>()

  const walkSibling = (objNum: number | null, level: number): void => {
    let cur = objNum
    while (cur !== null && !visited.has(cur) && items.length < 500) {
      visited.add(cur)
      const obj = doc.objects.get(cur)
      if (!obj) break
      const title = extractOutlineTitle(obj.dict)
      if (title) items.push({ level, title })
      if (level < 6) {
        const childFirst = extractIndirectRef(obj.dict, 'First')
        if (childFirst !== null) walkSibling(childFirst, level + 1)
      }
      cur = extractIndirectRef(obj.dict, 'Next')
    }
  }

  walkSibling(firstRef, 1)
  return items
}

function extractBalancedDictAt(
  src: string,
  start: number,
): { dict: string; nextPos: number } | null {
  if (src[start] !== '<' || src[start + 1] !== '<') return null
  let depth = 0
  let i = start
  while (i < src.length) {
    const ch = src[i]!
    if (ch === '(') {
      i += 1
      let pDepth = 1
      while (i < src.length && pDepth > 0) {
        if (src[i] === '\\') {
          i += 2
          continue
        }
        if (src[i] === '(') pDepth += 1
        else if (src[i] === ')') pDepth -= 1
        i += 1
      }
      continue
    }
    if (ch === '<' && src[i + 1] === '<') {
      depth += 1
      i += 2
      continue
    }
    if (ch === '>' && src[i + 1] === '>') {
      depth -= 1
      i += 2
      if (depth === 0) return { dict: src.slice(start, i), nextPos: i }
      continue
    }
    i += 1
  }
  return null
}

function parseTopLevelFontDicts(
  fontSub: string,
  objects: ReadonlyMap<number, PdfIndirectObject>,
): Array<{ fontName: string; fontDict: string }> {
  const trimmed = fontSub.trim()
  const inner =
    trimmed.startsWith('<<') && trimmed.endsWith('>>')
      ? trimmed.slice(2, -2)
      : trimmed
  const results: Array<{ fontName: string; fontDict: string }> = []
  let i = 0
  while (i < inner.length) {
    while (i < inner.length && /\s/.test(inner[i]!)) i += 1
    if (i >= inner.length) break
    if (inner[i] !== '/') {
      i += 1
      continue
    }
    const nameMatch = /^\/([A-Za-z0-9_.-]+)\s*/.exec(inner.slice(i))
    if (!nameMatch) {
      i += 1
      continue
    }
    const fontName = nameMatch[1]!
    i += nameMatch[0].length
    if (inner[i] === '<' && inner[i + 1] === '<') {
      const inline = extractBalancedDictAt(inner, i)
      if (!inline) break
      results.push({ fontName, fontDict: inline.dict })
      i = inline.nextPos
      continue
    }
    const refMatch = /^(\d+)\s+\d+\s+R\b/.exec(inner.slice(i))
    if (refMatch) {
      const fontObj = objects.get(parseInt(refMatch[1]!, 10))
      if (fontObj) results.push({ fontName, fontDict: fontObj.dict })
      i += refMatch[0].length
    }
  }
  return results
}

function loadPageFonts(
  resourcesDict: string | null,
  objects: ReadonlyMap<number, PdfIndirectObject>,
  cmapCache: Map<number, PdfToUnicodeMap>,
): Map<string, PdfToUnicodeMap> {
  const fontMap = new Map<string, PdfToUnicodeMap>()
  if (!resourcesDict) return fontMap
  const fontSub = extractSubDict(resourcesDict, 'Font', objects)
  if (!fontSub) return fontMap

  for (const { fontName, fontDict } of parseTopLevelFontDicts(fontSub, objects)) {
    const toUniRef = extractIndirectRef(fontDict, 'ToUnicode')
    if (toUniRef === null) continue
    let cmap = cmapCache.get(toUniRef)
    if (!cmap) {
      const toUniBuf = decodePdfStream(objects.get(toUniRef))
      if (toUniBuf) {
        cmap = parseToUnicodeCMap(toUniBuf.toString('latin1'))
        cmapCache.set(toUniRef, cmap)
      }
    }
    if (cmap) fontMap.set(fontName, cmap)
  }
  return fontMap
}

function pageHasImageXObject(
  resourcesDict: string | null,
  objects: ReadonlyMap<number, PdfIndirectObject>,
): boolean {
  if (!resourcesDict) return false
  const xObjSub = extractSubDict(resourcesDict, 'XObject', objects)
  if (!xObjSub) return false
  const refRe = /\/[A-Za-z0-9_.-]+\s+(\d+)\s+\d+\s+R\b/g
  let m: RegExpExecArray | null
  while ((m = refRe.exec(xObjSub)) !== null) {
    const xObj = objects.get(parseInt(m[1]!, 10))
    if (xObj && /\/Subtype\s*\/Image\b/.test(xObj.dict)) return true
  }
  return false
}

function emptyErrorResult(
  filePath: string,
  outlineOnly: boolean,
  error: string,
  opts: { pdfVersion?: string | null; encrypted?: boolean; warnings?: string[] } = {},
): PdfExtractResult {
  return {
    format: 'pdf',
    filePath,
    outlineOnly,
    pdfVersion: opts.pdfVersion ?? null,
    pageCount: 0,
    encrypted: opts.encrypted ?? false,
    outlines: [],
    pages: [],
    scannedSuspectedPages: [],
    warnings: opts.warnings ?? [error],
    error,
    pagination: { pageStart: 1, pageEnd: 0, returnedPages: 0, hasMore: false },
    truncated: false,
    nextCursor: null,
    hint: error,
  }
}

export function extractPdfFromBuffer(
  buf: Buffer,
  filePath: string,
  opts: Partial<OfficeExtractInput> = {},
): PdfExtractResult {
  const outlineOnly = opts.outlineOnly ?? false
  let doc: ParsedPdfDocument
  try {
    doc = parsePdfDocument(buf)
  } catch (err) {
    return emptyErrorResult(filePath, outlineOnly, err instanceof Error ? err.message : String(err))
  }

  if (doc.encrypted) {
    const msg =
      'PDF is encrypted (/Encrypt dictionary detected). Decrypt the PDF before extracting text.'
    return emptyErrorResult(filePath, outlineOnly, msg, {
      pdfVersion: doc.version,
      encrypted: true,
      warnings: [msg],
    })
  }

  const pageNodes = collectPagesInOrder(doc)
  const pageCount = pageNodes.length
  const outlines = extractOutlines(doc)
  const warnings = [...doc.warnings]
  if (pageCount === 0) {
    warnings.push(
      'No /Type /Page objects found in PDF; the file may be malformed or use unsupported compression.',
    )
  }

  const pageStart =
    pageCount > 0 ? Math.max(1, Math.min(pageCount, Math.floor(opts.pageStart ?? 1))) : 1
  const pageEnd =
    pageCount > 0
      ? Math.max(pageStart, Math.min(pageCount, Math.floor(opts.pageEnd ?? pageCount)))
      : 0

  const budget = createCharBudget(opts.maxChars)
  for (const item of outlines) budget.account(item.title.length + 8)

  const cmapCache = new Map<number, PdfToUnicodeMap>()
  const pages: PdfPageItem[] = []
  const scannedSuspectedPages: number[] = []
  let lastReturnedPage = pageStart - 1

  if (!outlineOnly && pageCount > 0) {
    for (let pageNum = pageStart; pageNum <= pageEnd; pageNum += 1) {
      const node = pageNodes[pageNum - 1]!
      const contentChunks: string[] = []
      for (const ref of extractIndirectRefs(node.obj.dict, 'Contents')) {
        const decoded = decodePdfStream(doc.objects.get(ref))
        if (decoded) contentChunks.push(decoded.toString('latin1'))
      }
      const fontCmaps = loadPageFonts(node.inheritedResources, doc.objects, cmapCache)
      const hasImages = pageHasImageXObject(node.inheritedResources, doc.objects)
      const fullText = extractTextFromPdfContentStream(contentChunks.join('\n'), fontCmaps)
      const scannedSuspected = hasImages && fullText.trim().length < 20
      if (scannedSuspected) scannedSuspectedPages.push(pageNum)

      if (budget.truncated) break
      const consumed = budget.consume(fullText)
      if (consumed.truncatedHere && consumed.text.length === 0 && pages.length > 0) break
      pages.push({
        pageNumber: pageNum,
        text: consumed.text,
        charCount: fullText.length,
        hasImages,
        scannedSuspected,
      })
      lastReturnedPage = pageNum
      if (consumed.truncatedHere) break
    }
  }

  if (scannedSuspectedPages.length > 0) {
    warnings.push(
      `Scanned/image-only pages suspected at page(s) [${scannedSuspectedPages.join(', ')}] (contains image XObjects with near-zero extractable text). Use OCR or visual page inspection for those pages.`,
    )
  }

  const hasMore = !outlineOnly && pageCount > 0 && lastReturnedPage < pageCount
  const nextPage = lastReturnedPage + 1
  const nextCursor = hasMore
    ? { pageStart: nextPage, pageEnd: Math.min(pageCount, nextPage + Math.max(0, pageEnd - pageStart)) }
    : null
  const hint = budget.truncated
    ? `Output truncated at maxChars=${budget.maxChars}. Continue with pageStart=${nextPage} or set outlineOnly=true.`
    : hasMore
      ? `More pages available (${pageCount - lastReturnedPage} remaining). Continue with pageStart=${nextPage}.`
      : null

  return {
    format: 'pdf',
    filePath,
    outlineOnly,
    pdfVersion: doc.version,
    pageCount,
    encrypted: false,
    outlines,
    pages,
    scannedSuspectedPages,
    warnings,
    error: null,
    pagination: { pageStart, pageEnd, returnedPages: pages.length, hasMore },
    truncated: budget.truncated,
    nextCursor,
    hint,
  }
}
