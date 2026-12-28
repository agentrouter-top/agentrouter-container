// Zero-Python structured .pptx extractor built on pure-TypeScript OOXML ZIP/XML helpers.
// Extracts presentation-ordered slides, titles, text blocks, tables, linked speaker notes,
// word/char counts, and slide overflowRisk (>900 chars or >12 bullets) under a strict char budget.
import { posix as posixPath } from 'node:path'
import {
  childElements,
  firstChildElement,
  getAttr,
  parseXmlDocument,
  readZipEntries,
  walkElements,
  xmlLocalName,
  type XmlElement,
  type ZipEntry,
} from '../ooxml-zip-xml.ts'
import {
  buildEntryMap,
  countWords,
  createCharBudget,
  extractParagraphXmlText,
  resolveZipTarget,
  type OfficeExtractInput,
} from './shared.ts'

export interface PptxOutlineItem {
  slideNumber: number
  title: string
  wordCount: number
  charCount: number
  tableCount: number
  hasSpeakerNotes: boolean
  overflowRisk: boolean
}

export interface PptxTableItem {
  tableIndex: number
  rowCount: number
  colCount: number
  headers: string[]
  rows: string[][]
}

export interface PptxSlideItem {
  slideNumber: number
  title: string
  textBlocks: string[]
  tables: PptxTableItem[]
  speakerNotes: string
  wordCount: number
  charCount: number
  bulletCount: number
  overflowRisk: boolean
}

export interface PptxExtractResult {
  format: 'pptx'
  filePath: string
  outlineOnly: boolean
  slideCount: number
  outline: PptxOutlineItem[]
  slides: PptxSlideItem[]
  pagination: {
    slideStart: number
    slideEnd: number
    returnedSlides: number
    hasMore: boolean
  }
  truncated: boolean
  nextCursor: Record<string, number> | null
  hint: string | null
}

const SLIDE_OVERFLOW_CHAR_THRESHOLD = 900
const SLIDE_OVERFLOW_BULLET_THRESHOLD = 12

function resolveSlidePathsInOrder(
  entries: readonly ZipEntry[],
  entryMap: ReadonlyMap<string, Buffer>,
): string[] {
  const presBuf = entryMap.get('ppt/presentation.xml')
  const relsBuf = entryMap.get('ppt/_rels/presentation.xml.rels')

  if (presBuf && relsBuf) {
    try {
      const presRoot = parseXmlDocument(presBuf.toString('utf8'))
      const relsRoot = parseXmlDocument(relsBuf.toString('utf8'))
      const relMap = new Map<string, string>()
      for (const rel of childElements(relsRoot, 'Relationship')) {
        const id = getAttr(rel, 'Id')
        const target = getAttr(rel, 'Target')
        if (id && target) relMap.set(id, resolveZipTarget('ppt', target))
      }
      const sldIdLst = firstChildElement(presRoot, 'sldIdLst')
      if (sldIdLst) {
        const ordered: string[] = []
        for (const sldId of childElements(sldIdLst, 'sldId')) {
          const rId = getAttr(sldId, 'r:id') ?? getAttr(sldId, 'id')
          const target = rId ? relMap.get(rId) : undefined
          if (target && entryMap.has(target)) ordered.push(target)
        }
        if (ordered.length > 0) return ordered
      }
    } catch {
      // Fall back to natural slide filename order below.
    }
  }

  return entries
    .map((e) => e.name)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((a, b) => {
      const na = parseInt(a.match(/(\d+)\.xml$/i)?.[1] ?? '0', 10)
      const nb = parseInt(b.match(/(\d+)\.xml$/i)?.[1] ?? '0', 10)
      return na - nb
    })
}

function findNotesPathForSlide(
  slidePath: string,
  entryMap: ReadonlyMap<string, Buffer>,
): string | null {
  const dir = posixPath.dirname(slidePath)
  const base = posixPath.basename(slidePath)
  const relsPath = posixPath.join(dir, '_rels', `${base}.rels`)
  const relsBuf = entryMap.get(relsPath)
  if (!relsBuf) return null
  try {
    const relsRoot = parseXmlDocument(relsBuf.toString('utf8'))
    for (const rel of childElements(relsRoot, 'Relationship')) {
      const type = getAttr(rel, 'Type') ?? ''
      const target = getAttr(rel, 'Target') ?? ''
      if (type.toLowerCase().includes('notesslide') || target.toLowerCase().includes('notesslide')) {
        const resolved = resolveZipTarget(dir, target)
        if (entryMap.has(resolved)) return resolved
      }
    }
  } catch {
    // Ignore unreadable slide rels.
  }
  return null
}

function getShapePlaceholderType(spEl: XmlElement): string {
  const nvSpPr = firstChildElement(spEl, 'nvSpPr')
  const nvPr = nvSpPr ? firstChildElement(nvSpPr, 'nvPr') : undefined
  const ph = nvPr ? firstChildElement(nvPr, 'ph') : undefined
  return (ph ? getAttr(ph, 'type') : undefined)?.toLowerCase() ?? ''
}

function extractDrawingTable(tblEl: XmlElement, tableIndex: number): PptxTableItem {
  const rows: string[][] = []
  let colCount = 0
  for (const trEl of childElements(tblEl, 'tr')) {
    const rowCells: string[] = []
    for (const tcEl of childElements(trEl, 'tc')) {
      const txBody = firstChildElement(tcEl, 'txBody')
      const lines: string[] = []
      if (txBody) {
        for (const pEl of childElements(txBody, 'p')) {
          const line = extractParagraphXmlText(pEl).trim()
          if (line) lines.push(line)
        }
      }
      rowCells.push(lines.join('\n'))
    }
    if (rowCells.length > colCount) colCount = rowCells.length
    rows.push(rowCells)
  }
  return {
    tableIndex,
    rowCount: rows.length,
    colCount,
    headers: rows[0] ?? [],
    rows: rows.slice(1),
  }
}

function extractSpeakerNotes(notesBuf: Buffer | undefined): string {
  if (!notesBuf) return ''
  try {
    const root = parseXmlDocument(notesBuf.toString('utf8'))
    const blocks: string[] = []
    walkElements(root, (node) => {
      if (xmlLocalName(node.name) !== 'sp') return
      const phType = getShapePlaceholderType(node)
      if (phType === 'sldnum' || phType === 'sldimg') return
      const txBody = firstChildElement(node, 'txBody')
      if (!txBody) return
      const lines: string[] = []
      for (const pEl of childElements(txBody, 'p')) {
        const text = extractParagraphXmlText(pEl).trim()
        if (text) lines.push(text)
      }
      if (lines.length > 0) blocks.push(lines.join('\n'))
    })
    return blocks.join('\n\n')
  } catch {
    return ''
  }
}

function parseSlide(
  slideNumber: number,
  slideBuf: Buffer,
  notesBuf: Buffer | undefined,
): PptxSlideItem {
  const root = parseXmlDocument(slideBuf.toString('utf8'))
  let title = ''
  const textBlocks: string[] = []
  const tables: PptxTableItem[] = []
  let bulletCount = 0

  walkElements(root, (node) => {
    const local = xmlLocalName(node.name)
    if (local === 'sp') {
      const txBody = firstChildElement(node, 'txBody')
      if (!txBody) return
      const phType = getShapePlaceholderType(node)
      if (phType === 'sldnum' || phType === 'ftr' || phType === 'dt') return
      const lines: string[] = []
      for (const pEl of childElements(txBody, 'p')) {
        const line = extractParagraphXmlText(pEl).trim()
        if (line) {
          lines.push(line)
          if (phType !== 'title' && phType !== 'ctrtitle') bulletCount += 1
        }
      }
      if (lines.length === 0) return
      const blockText = lines.join('\n')
      if (!title && (phType === 'title' || phType === 'ctrtitle')) {
        title = lines.join(' ')
      } else {
        textBlocks.push(blockText)
      }
    } else if (local === 'tbl') {
      tables.push(extractDrawingTable(node, tables.length))
    }
  })

  if (!title && textBlocks.length > 0) {
    const firstLine = textBlocks[0]!.split('\n')[0] ?? ''
    title = firstLine.slice(0, 120)
  }

  const speakerNotes = extractSpeakerNotes(notesBuf)
  const tableText = tables
    .flatMap((t) => [...t.headers, ...t.rows.flat()])
    .join(' ')
  const combinedBody = [title, ...textBlocks, tableText].filter(Boolean).join('\n')
  const charCount = combinedBody.length
  const wordCount = countWords(combinedBody)
  const overflowRisk =
    charCount > SLIDE_OVERFLOW_CHAR_THRESHOLD || bulletCount > SLIDE_OVERFLOW_BULLET_THRESHOLD

  return {
    slideNumber,
    title,
    textBlocks,
    tables,
    speakerNotes,
    wordCount,
    charCount,
    bulletCount,
    overflowRisk,
  }
}

export function extractPptxFromBuffer(
  buf: Buffer,
  filePath: string,
  opts: Partial<OfficeExtractInput> = {},
): PptxExtractResult {
  const entries = readZipEntries(buf)
  const entryMap = buildEntryMap(entries)
  const slidePaths = resolveSlidePathsInOrder(entries, entryMap)
  if (slidePaths.length === 0) {
    throw new Error('Invalid .pptx archive: no slide XML files found')
  }

  const outlineOnly = opts.outlineOnly ?? false
  const slideStart = Math.max(1, Math.min(slidePaths.length, Math.floor(opts.slideStart ?? 1)))
  const slideEnd = Math.max(
    slideStart,
    Math.min(slidePaths.length, Math.floor(opts.slideEnd ?? slidePaths.length)),
  )
  const budget = createCharBudget(opts.maxChars)

  const parsedSlides: PptxSlideItem[] = []
  for (let i = 0; i < slidePaths.length; i += 1) {
    const slidePath = slidePaths[i]!
    const slideBuf = entryMap.get(slidePath)!
    const notesPath = findNotesPathForSlide(slidePath, entryMap)
    const notesBuf = notesPath ? entryMap.get(notesPath) : undefined
    parsedSlides.push(parseSlide(i + 1, slideBuf, notesBuf))
  }

  const outline: PptxOutlineItem[] = []
  for (const s of parsedSlides) {
    const titleRes = budget.consume(s.title)
    outline.push({
      slideNumber: s.slideNumber,
      title: titleRes.text,
      wordCount: s.wordCount,
      charCount: s.charCount,
      tableCount: s.tables.length,
      hasSpeakerNotes: s.speakerNotes.length > 0,
      overflowRisk: s.overflowRisk,
    })
    if (budget.truncated) break
  }

  const slides: PptxSlideItem[] = []
  let lastReturnedSlide = slideStart - 1

  if (!outlineOnly) {
    for (let num = slideStart; num <= slideEnd; num += 1) {
      if (budget.truncated) break
      const s = parsedSlides[num - 1]!
      const keptBlocks: string[] = []
      for (const blk of s.textBlocks) {
        const res = budget.consume(blk)
        if (res.text.length > 0 || !res.truncatedHere) keptBlocks.push(res.text)
        if (budget.truncated) break
      }
      const notesRes = budget.truncated ? { text: '', truncatedHere: true } : budget.consume(s.speakerNotes)
      const keptTables: PptxTableItem[] = []
      for (const tbl of s.tables) {
        if (budget.truncated) break
        const chars = [...tbl.headers, ...tbl.rows.flat()].reduce((sum, c) => sum + c.length, 0)
        budget.account(chars)
        keptTables.push(tbl)
      }
      slides.push({
        ...s,
        textBlocks: keptBlocks,
        tables: keptTables,
        speakerNotes: notesRes.text,
      })
      lastReturnedSlide = num
    }
  }

  const hasMore = !outlineOnly && lastReturnedSlide < slidePaths.length
  const nextSlide = lastReturnedSlide + 1
  const nextCursor = hasMore ? { slideStart: nextSlide, slideEnd: Math.min(slidePaths.length, nextSlide + (slideEnd - slideStart)) } : null
  const hint = budget.truncated
    ? `Output truncated at maxChars=${budget.maxChars}. Continue with slideStart=${nextSlide} or set outlineOnly=true.`
    : hasMore
      ? `More slides available (${slidePaths.length - lastReturnedSlide} remaining). Continue with slideStart=${nextSlide}.`
      : null

  return {
    format: 'pptx',
    filePath,
    outlineOnly,
    slideCount: slidePaths.length,
    outline,
    slides,
    pagination: {
      slideStart,
      slideEnd,
      returnedSlides: slides.length,
      hasMore,
    },
    truncated: budget.truncated,
    nextCursor,
    hint,
  }
}
