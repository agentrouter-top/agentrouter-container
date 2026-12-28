// Zero-Python structured .docx extractor built on pure-TypeScript OOXML ZIP/XML helpers.
// Extracts heading outline (English + Chinese + outlineLvl), paginated paragraphs, tables with
// merged-cell flags, review comments, headers/footers, and media inventory under a strict char budget.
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
  buildEntryMap,
  createCharBudget,
  extractParagraphXmlText,
  type OfficeExtractInput,
} from './shared.ts'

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

export interface DocxTableItem {
  tableIndex: number
  rowCount: number
  colCount: number
  headers: string[]
  rows: string[][]
  hasMergedCells: boolean
  rowsTruncated: boolean
}

export interface DocxCommentItem {
  id: string
  author: string
  date: string
  text: string
}

export interface DocxHeaderFooterItem {
  part: string
  text: string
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
  headersFooters: DocxHeaderFooterItem[]
  mediaFiles: DocxMediaFileItem[]
  stats: {
    paragraphCount: number
    tableCount: number
    commentCount: number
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

function parseDocxComments(commentsBuf: Buffer | undefined): DocxCommentItem[] {
  if (!commentsBuf) return []
  const out: DocxCommentItem[] = []
  try {
    const root = parseXmlDocument(commentsBuf.toString('utf8'))
    for (const cEl of childElements(root, 'comment')) {
      const id = getAttr(cEl, 'id') ?? ''
      const author = getAttr(cEl, 'author') ?? ''
      const date = getAttr(cEl, 'date') ?? ''
      const lines: string[] = []
      for (const pEl of childElements(cEl, 'p')) {
        lines.push(extractParagraphXmlText(pEl))
      }
      out.push({ id, author, date, text: lines.join('\n').trim() })
    }
  } catch {
    // Skip malformed comments.xml cleanly.
  }
  return out
}

function parseDocxTable(
  tblEl: XmlElement,
  tableIndex: number,
  maxTableRows: number,
  outlineOnly: boolean,
): { table: DocxTableItem; totalChars: number } {
  const trList = childElements(tblEl, 'tr')
  let colCount = 0
  let hasMergedCells = false
  let totalChars = 0
  const allRows: string[][] = []

  for (const trEl of trList) {
    const rowCells: string[] = []
    for (const tcEl of childElements(trEl, 'tc')) {
      const tcPr = firstChildElement(tcEl, 'tcPr')
      if (tcPr) {
        const gridSpan = firstChildElement(tcPr, 'gridSpan')
        const spanVal = gridSpan ? parseInt(getAttr(gridSpan, 'val') ?? '1', 10) : 1
        if (spanVal > 1) hasMergedCells = true
        if (firstChildElement(tcPr, 'vMerge')) hasMergedCells = true
      }
      const pLines: string[] = []
      for (const pEl of childElements(tcEl, 'p')) {
        pLines.push(extractParagraphXmlText(pEl))
      }
      const cellText = pLines.join('\n').trim()
      totalChars += cellText.length
      rowCells.push(cellText)
    }
    if (rowCells.length > colCount) colCount = rowCells.length
    allRows.push(rowCells)
  }

  const headers = allRows[0] ?? []
  const dataRows = allRows.slice(1)
  const limitedRows = outlineOnly ? [] : dataRows.slice(0, maxTableRows)
  const rowsTruncated = !outlineOnly && dataRows.length > maxTableRows

  return {
    table: {
      tableIndex,
      rowCount: allRows.length,
      colCount,
      headers,
      rows: limitedRows,
      hasMergedCells,
      rowsTruncated,
    },
    totalChars,
  }
}

function collectBodyElements(bodyEl: XmlElement): {
  paragraphs: XmlElement[]
  tables: XmlElement[]
} {
  const paragraphs: XmlElement[] = []
  const tables: XmlElement[] = []

  const scan = (container: XmlElement): void => {
    for (const ch of container.children) {
      if (ch.kind !== 'element') continue
      const local = xmlLocalName(ch.name)
      if (local === 'p') {
        paragraphs.push(ch)
      } else if (local === 'tbl') {
        tables.push(ch)
      } else if (local === 'sdt') {
        const sdtContent = firstChildElement(ch, 'sdtContent')
        if (sdtContent) scan(sdtContent)
      }
    }
  }

  scan(bodyEl)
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

  const headersFooters: DocxHeaderFooterItem[] = []
  if (includeHeadersFooters) {
    const hfEntries = entries
      .filter((e) => /^word\/(?:header|footer)\d*\.xml$/i.test(e.name))
      .sort((a, b) => a.name.localeCompare(b.name))
    for (const hf of hfEntries) {
      if (budget.truncated) break
      try {
        const hfRoot = parseXmlDocument(hf.data.toString('utf8'))
        const lines: string[] = []
        walkElements(hfRoot, (node) => {
          if (xmlLocalName(node.name) === 'p') {
            const line = extractParagraphXmlText(node).trim()
            if (line) lines.push(line)
          }
        })
        const joined = lines.join('\n')
        if (joined) {
          const res = budget.consume(joined)
          headersFooters.push({ part: hf.name, text: res.text })
        }
      } catch {
        // Ignore malformed header/footer parts.
      }
    }
  }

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
    headersFooters,
    mediaFiles,
    stats: {
      paragraphCount: allParagraphs.length,
      tableCount: tblEls.length,
      commentCount: rawComments.length,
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
