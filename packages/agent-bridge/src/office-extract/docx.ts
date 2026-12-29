// Zero-Python structured .docx extractor built on pure-TypeScript OOXML ZIP/XML helpers.
// Extracts heading outline (English + Chinese + outlineLvl), paginated paragraphs, tables (including
// nested tables in exact pre-order aligned 1-to-1 with `docx-patch`), review comments, footnotes/endnotes,
// headers/footers, and media inventory under a strict char budget.
import {
  childElements,
  firstChildElement,
  getAttr,
  parseXmlDocument,
  readZipEntries,
  walkElements,
  xmlLocalName,
  type XmlElement,
} from '../ooxml-zip-xml.ts'
import {
  extractDocxHeadersFooters,
  parseDocxComments,
  parseDocxFootnotes,
  parseDocxTable,
  type DocxCommentItem,
  type DocxFootnoteItem,
  type DocxHeaderFooterItem,
  type DocxTableItem,
} from './docx-parts.ts'
import {
  buildEntryMap,
  createCharBudget,
  extractParagraphXmlText,
  type OfficeExtractInput,
} from './shared.ts'

export type { DocxCommentItem, DocxFootnoteItem, DocxHeaderFooterItem, DocxTableItem } from './docx-parts.ts'

export interface DocxOutlineItem {
  index: number
  level: number
  text: string
  styleId: string | null
}

export interface DocxParagraphItem {
  index: number
  text: string
  styleId: string | null
  headingLevel: number | null
}

export interface DocxMediaFileItem {
  path: string
  sizeBytes: number
}

export interface DocxExtractResult {
  format: 'docx'
  filePath: string
  outlineOnly: boolean
  outline: DocxOutlineItem[]
  paragraphs: DocxParagraphItem[]
  tables: DocxTableItem[]
  comments: DocxCommentItem[]
  footnotes: DocxFootnoteItem[]
  headersFooters: DocxHeaderFooterItem[]
  mediaFiles: DocxMediaFileItem[]
  stats: {
    paragraphCount: number
    tableCount: number
    commentCount: number
    footnoteCount: number
    charCount: number
  }
  pagination: {
    startIndex: number
    limit: number
    returnedParagraphs: number
    hasMore: boolean
  }
  truncated: boolean
  nextCursor: Record<string, number> | null
  hint: string | null
}

interface StyleMeta {
  name: string
  outlineLvl: number | null
  basedOn: string | null
}

const HEADING_NAME_RE = /^(?:heading|标题|h)\s*([1-6])$/i

function parseHeadingLevelFromLabel(label: string): number | null {
  const trimmed = label.trim()
  const m = HEADING_NAME_RE.exec(trimmed)
  if (m) return parseInt(m[1]!, 10)
  if (/^title$/i.test(trimmed) || trimmed === '标题') return 1
  return null
}

function parseStylesMap(stylesBuf: Buffer | undefined): Map<string, StyleMeta> {
  const map = new Map<string, StyleMeta>()
  if (!stylesBuf) return map
  try {
    const root = parseXmlDocument(stylesBuf.toString('utf8'))
    for (const styleEl of childElements(root, 'style')) {
      const styleId = getAttr(styleEl, 'styleId')
      if (!styleId) continue
      const nameEl = firstChildElement(styleEl, 'name')
      const basedOnEl = firstChildElement(styleEl, 'basedOn')
      const pPr = firstChildElement(styleEl, 'pPr')
      const outlineEl = pPr ? firstChildElement(pPr, 'outlineLvl') : undefined
      const rawLvl = outlineEl ? getAttr(outlineEl, 'val') : undefined
      const parsedLvl =
        rawLvl !== undefined && /^\d+$/.test(rawLvl) ? parseInt(rawLvl, 10) : null
      map.set(styleId, {
        name: nameEl ? (getAttr(nameEl, 'val') ?? '') : '',
        outlineLvl: parsedLvl !== null && parsedLvl >= 0 && parsedLvl <= 5 ? parsedLvl + 1 : null,
        basedOn: basedOnEl ? (getAttr(basedOnEl, 'val') ?? null) : null,
      })
    }
  } catch {
    // Graceful degradation when styles.xml is malformed.
  }
  return map
}

function resolveHeadingLevel(
  pEl: XmlElement,
  stylesMap: ReadonlyMap<string, StyleMeta>,
): { styleId: string | null; headingLevel: number | null } {
  const pPr = firstChildElement(pEl, 'pPr')
  if (!pPr) return { styleId: null, headingLevel: null }

  const pStyleEl = firstChildElement(pPr, 'pStyle')
  const styleId = pStyleEl ? (getAttr(pStyleEl, 'val') ?? null) : null

  const outlineEl = firstChildElement(pPr, 'outlineLvl')
  if (outlineEl) {
    const val = getAttr(outlineEl, 'val')
    if (val !== undefined && /^\d+$/.test(val)) {
      const lvl = parseInt(val, 10)
      if (lvl >= 0 && lvl <= 5) return { styleId, headingLevel: lvl + 1 }
    }
  }

  if (styleId) {
    const directFromId = parseHeadingLevelFromLabel(styleId)
    if (directFromId !== null) return { styleId, headingLevel: directFromId }

    const visited = new Set<string>()
    let cur: string | null = styleId
    while (cur && !visited.has(cur)) {
      visited.add(cur)
      const meta = stylesMap.get(cur)
      if (!meta) break
      if (meta.outlineLvl !== null) return { styleId, headingLevel: meta.outlineLvl }
      const fromName = parseHeadingLevelFromLabel(meta.name)
      if (fromName !== null) return { styleId, headingLevel: fromName }
      cur = meta.basedOn
    }
  }

  return { styleId, headingLevel: null }
}

function collectBodyElements(bodyEl: XmlElement): {
  paragraphs: XmlElement[]
  tables: XmlElement[]
} {
  const paragraphs: XmlElement[] = []
  const tables: XmlElement[] = []

  // Collect top-level body paragraphs (including inside `<w:sdt>/<w:sdtContent>`)
  const scanBodyParagraphs = (container: XmlElement): void => {
    for (const ch of container.children) {
      if (ch.kind !== 'element') continue
      const local = xmlLocalName(ch.name)
      if (local === 'p') {
        paragraphs.push(ch)
      } else if (local === 'sdt') {
        const sdtContent = firstChildElement(ch, 'sdtContent')
        if (sdtContent) scanBodyParagraphs(sdtContent)
      }
    }
  }
  scanBodyParagraphs(bodyEl)

  // Collect ALL `<w:tbl>` elements (including nested tables inside `<w:tc>` / `<w:sdt>`) in exact
  // pre-order document order so `tableIndex` aligns 1-to-1 with `docx-patch/tables.ts`.
  walkElements(bodyEl, (el) => {
    if (xmlLocalName(el.name) === 'tbl') tables.push(el)
  })

  return { paragraphs, tables }
}

export function extractDocxFromBuffer(
  buf: Buffer,
  filePath: string,
  opts: Partial<OfficeExtractInput> = {},
): DocxExtractResult {
  const entries = readZipEntries(buf)
  const entryMap = buildEntryMap(entries)
  const docBuf = entryMap.get('word/document.xml')
  if (!docBuf) {
    throw new Error('Invalid .docx archive: missing word/document.xml')
  }

  const outlineOnly = opts.outlineOnly ?? false
  const startIndex = Math.max(0, Math.floor(opts.startIndex ?? 0))
  const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100)))
  const maxTableRows = Math.max(1, Math.min(500, Math.floor(opts.maxTableRows ?? 50)))
  const includeComments = opts.includeComments ?? true
  const includeHeadersFooters = opts.includeHeadersFooters ?? true
  const budget = createCharBudget(opts.maxChars)

  const stylesMap = parseStylesMap(entryMap.get('word/styles.xml'))
  const docRoot = parseXmlDocument(docBuf.toString('utf8'))
  const bodyEl = firstChildElement(docRoot, 'body')
  if (!bodyEl) {
    throw new Error('Invalid .docx archive: word/document.xml missing <w:body>')
  }

  const { paragraphs: pEls, tables: tblEls } = collectBodyElements(bodyEl)
  const allParagraphs: DocxParagraphItem[] = []
  const allOutline: DocxOutlineItem[] = []
  let totalCharCount = 0

  for (let i = 0; i < pEls.length; i += 1) {
    const pEl = pEls[i]!
    const text = extractParagraphXmlText(pEl)
    const { styleId, headingLevel } = resolveHeadingLevel(pEl, stylesMap)
    totalCharCount += text.length
    allParagraphs.push({ index: i, text, styleId, headingLevel })
    if (headingLevel !== null && text.trim().length > 0) {
      allOutline.push({ index: i, level: headingLevel, text: text.trim(), styleId })
    }
  }

  const outline: DocxOutlineItem[] = []
  for (const item of allOutline) {
    const res = budget.consume(item.text)
    if (res.text.length > 0 || !res.truncatedHere) {
      outline.push({ ...item, text: res.text })
    }
    if (budget.truncated) break
  }

  const paragraphs: DocxParagraphItem[] = []
  let nextParagraphIndex = startIndex
  if (!outlineOnly) {
    const sliceEnd = Math.min(allParagraphs.length, startIndex + limit)
    for (let i = startIndex; i < sliceEnd; i += 1) {
      if (budget.truncated) break
      const item = allParagraphs[i]!
      const res = budget.consume(item.text)
      if (res.truncatedHere && res.text.length === 0 && paragraphs.length > 0) break
      paragraphs.push({ ...item, text: res.text })
      nextParagraphIndex = i + 1
      if (res.truncatedHere) break
    }
  }

  const tables: DocxTableItem[] = []
  for (let t = 0; t < tblEls.length; t += 1) {
    const { table, totalChars } = parseDocxTable(tblEls[t]!, t, maxTableRows, outlineOnly)
    totalCharCount += totalChars
    if (budget.truncated && !outlineOnly) continue
    const headerChars = table.headers.reduce((s, c) => s + c.length, 0)
    budget.account(headerChars)
    const keptRows: string[][] = []
    let rowsBudgetCut = false
    for (const row of table.rows) {
      const rowChars = row.reduce((s, c) => s + c.length, 0)
      if (!budget.canFit(rowChars) && keptRows.length > 0) {
        budget.truncated = true
        rowsBudgetCut = true
        break
      }
      budget.account(rowChars)
      keptRows.push(row)
    }
    tables.push({
      ...table,
      rows: keptRows,
      rowsTruncated: table.rowsTruncated || rowsBudgetCut,
    })
  }

  const rawComments = includeComments ? parseDocxComments(entryMap.get('word/comments.xml')) : []
  const comments: DocxCommentItem[] = []
  for (const c of rawComments) {
    if (budget.truncated) break
    const res = budget.consume(c.text)
    comments.push({ ...c, text: res.text })
  }

  const rawFootnotes = parseDocxFootnotes(
    entryMap.get('word/footnotes.xml'),
    entryMap.get('word/endnotes.xml'),
  )
  const footnotes: DocxFootnoteItem[] = []
  for (const fn of rawFootnotes) {
    totalCharCount += fn.text.length
    if (budget.truncated) continue
    const res = budget.consume(fn.text)
    if (res.text.length > 0 || !res.truncatedHere) {
      footnotes.push({ ...fn, text: res.text })
    }
  }

  const headersFooters = includeHeadersFooters
    ? extractDocxHeadersFooters(entries, budget)
    : []

  const mediaFiles: DocxMediaFileItem[] = entries
    .filter((e) => e.name.startsWith('word/media/'))
    .map((e) => ({ path: e.name, sizeBytes: e.data.length }))
    .sort((a, b) => a.path.localeCompare(b.path))

  const hasMore = !outlineOnly && nextParagraphIndex < allParagraphs.length
  const nextCursor = hasMore ? { startIndex: nextParagraphIndex, limit } : null
  const hint = budget.truncated
    ? `Output truncated at maxChars=${budget.maxChars}. Continue with startIndex=${nextParagraphIndex}, limit=${limit}, or set outlineOnly=true.`
    : hasMore
      ? `More paragraphs available (${allParagraphs.length - nextParagraphIndex} remaining). Continue with startIndex=${nextParagraphIndex}, limit=${limit}.`
      : null

  return {
    format: 'docx',
    filePath,
    outlineOnly,
    outline,
    paragraphs,
    tables,
    comments,
    footnotes,
    headersFooters,
    mediaFiles,
    stats: {
      paragraphCount: allParagraphs.length,
      tableCount: tblEls.length,
      commentCount: rawComments.length,
      footnoteCount: rawFootnotes.length,
      charCount: totalCharCount,
    },
    pagination: {
      startIndex,
      limit,
      returnedParagraphs: paragraphs.length,
      hasMore,
    },
    truncated: budget.truncated,
    nextCursor,
    hint,
  }
}
