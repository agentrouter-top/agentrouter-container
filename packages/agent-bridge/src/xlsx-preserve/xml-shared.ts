// Shared OOXML spreadsheet primitives, XML 1.0 sanitization, <rPh>-safe string extraction,
// and deduplicating `SharedStringsMerger` for lossless `.xlsx` sheet preservation.
import { posix as posixPath } from 'node:path'
import {
  canonicalXmlSignature,
  childElements,
  cloneXmlElement,
  firstChildElement,
  getAttr,
  getElementText,
  parseXmlDocument,
  serializeXmlDocument,
  setAttr,
  xmlLocalName,
  type XmlElement,
} from '../ooxml-zip-xml.ts'

export const REL_TYPE_WORKSHEET =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet'
export const REL_TYPE_SHARED_STRINGS =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings'
export const REL_TYPE_CALC_CHAIN =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/calcChain'
export const CT_WORKSHEET =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml'
export const CT_SHARED_STRINGS =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml'
export const CELL_REF_RE = /^([A-Za-z]+)(\d+)$/
export const MAX_EXCEL_ROW_HEIGHT_PT = 409
export const WRAPPED_CELL_WARN_NEWLINES = 25
export const WRAPPED_CELL_WARN_CHARS = 1200

const XML10_ILLEGAL_CTRL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g

export interface SheetInfo {
  name: string
  sheetId: string
  rId: string
  targetPath: string
}

/**
 * Strips XML 1.0 illegal control characters and unpaired UTF-16 surrogates while preserving
 * valid whitespace (`\t`, `\n`, `\r`) and valid surrogate pairs (CJK Ext-B, emoji).
 */
export function sanitizeXml10Text(text: string): string {
  if (!text) return text
  let out = ''
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text[i]! + text[i + 1]!
        i += 1
      }
      continue
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue
    out += text[i]!
  }
  return out.replace(XML10_ILLEGAL_CTRL_RE, '')
}

/** Recursively sanitizes all attribute values and text nodes in an XML subtree in-place. */
export function sanitizeXmlElementTree(el: XmlElement): void {
  for (const attr of el.attrs) {
    const cleaned = sanitizeXml10Text(attr[1])
    if (cleaned !== attr[1]) attr[1] = cleaned
  }
  for (const child of el.children) {
    if (child.kind === 'text') {
      const cleaned = sanitizeXml10Text(child.value)
      if (cleaned !== child.value) child.value = cleaned
    } else {
      sanitizeXmlElementTree(child)
    }
  }
}

export function colToIdx(col: string): number {
  let val = 0
  for (const ch of col.toUpperCase()) val = val * 26 + (ch.charCodeAt(0) - 64)
  return val
}

export function idxToCol(idx: number): string {
  const chars: string[] = []
  let n = idx
  while (n > 0) {
    const rem = (n - 1) % 26
    n = Math.floor((n - 1) / 26)
    chars.push(String.fromCharCode(65 + rem))
  }
  return chars.reverse().join('')
}

export function expandCellRange(rangeRef: string): string[] {
  const parts = rangeRef.split(':')
  if (parts.length === 1) return [parts[0]!.trim().toUpperCase()]
  const m1 = CELL_REF_RE.exec(parts[0]!.trim())
  const m2 = CELL_REF_RE.exec(parts[1]!.trim())
  if (!m1 || !m2) return [parts[0]!.trim().toUpperCase()]
  const c1 = colToIdx(m1[1]!)
  const r1 = parseInt(m1[2]!, 10)
  const c2 = colToIdx(m2[1]!)
  const r2 = parseInt(m2[2]!, 10)
  const out: string[] = []
  for (let r = Math.min(r1, r2); r <= Math.max(r1, r2); r += 1) {
    for (let c = Math.min(c1, c2); c <= Math.max(c1, c2); c += 1) {
      out.push(`${idxToCol(c)}${r}`)
    }
  }
  return out
}

export function resolveZipTarget(baseDir: string, target: string): string {
  return target.startsWith('/')
    ? target.replace(/^\/+/, '')
    : posixPath.normalize(posixPath.join(baseDir, target))
}

export function parseWorkbookSheets(entryMap: ReadonlyMap<string, Buffer>): SheetInfo[] {
  const wbBuf = entryMap.get('xl/workbook.xml')
  const relsBuf = entryMap.get('xl/_rels/workbook.xml.rels')
  if (!wbBuf || !relsBuf) {
    throw new Error('Invalid .xlsx workbook: missing xl/workbook.xml or xl/_rels/workbook.xml.rels')
  }
  const wbRoot = parseXmlDocument(wbBuf.toString('utf8'))
  const relsRoot = parseXmlDocument(relsBuf.toString('utf8'))
  const relMap = new Map<string, string>()
  for (const rel of childElements(relsRoot, 'Relationship')) {
    const id = getAttr(rel, 'Id')
    const target = getAttr(rel, 'Target')
    if (id && target) relMap.set(id, resolveZipTarget('xl', target))
  }
  const sheetsEl = firstChildElement(wbRoot, 'sheets')
  if (!sheetsEl) return []
  const sheets: SheetInfo[] = []
  for (const sh of childElements(sheetsEl, 'sheet')) {
    const name = getAttr(sh, 'name') ?? ''
    const sheetId = getAttr(sh, 'sheetId') ?? ''
    const rId = getAttr(sh, 'r:id') ?? getAttr(sh, 'id') ?? ''
    const targetPath = relMap.get(rId) ?? ''
    if (name && targetPath) sheets.push({ name, sheetId, rId, targetPath })
  }
  return sheets
}

/**
 * Extracts visible text from an `<si>` (shared string) or `<is>` (inline string) element while
 * strictly ignoring Excel CJK IME `<rPh>` phonetic ruby runs and `<phoneticPr>` metadata.
 */
export function extractSiText(siEl: XmlElement): string {
  const parts: string[] = []
  for (const child of childElements(siEl)) {
    const local = xmlLocalName(child.name)
    if (local === 't') {
      parts.push(getElementText(child))
    } else if (local === 'r') {
      for (const tEl of childElements(child, 't')) {
        parts.push(getElementText(tEl))
      }
    }
    // Intentionally ignore <rPh> (phonetic ruby) and <phoneticPr>
  }
  return parts.join('')
}

/**
 * Computes a canonical signature for `<si>` deduplication ignoring `<rPh>` / `<phoneticPr>` and
 * normalizing XML 1.0 illegal control chars so IME phonetic metadata never blocks reuse of
 * existing shared string entries.
 */
function canonicalSiDedupKey(siEl: XmlElement): string {
  const normalized = cloneXmlElement(siEl)
  normalized.children = normalized.children.filter((ch) => {
    if (ch.kind !== 'element') return true
    const local = xmlLocalName(ch.name)
    return local !== 'rPh' && local !== 'phoneticPr'
  })
  sanitizeXmlElementTree(normalized)
  return canonicalXmlSignature(normalized)
}

export class SharedStringsMerger {
  readonly createdNew: boolean
  readonly root: XmlElement
  readonly items: XmlElement[]
  private readonly indexByKey = new Map<string, number>()
  dirty = false

  constructor(origBytes: Buffer | undefined) {
    this.createdNew = !origBytes
    if (origBytes) {
      this.root = parseXmlDocument(origBytes.toString('utf8'))
      this.items = childElements(this.root, 'si')
    } else {
      this.root = {
        kind: 'element',
        name: 'sst',
        attrs: [
          ['xmlns', 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'],
          ['count', '0'],
          ['uniqueCount', '0'],
        ],
        children: [],
      }
      this.items = []
    }
    this.items.forEach((si, idx) => {
      const key = canonicalSiDedupKey(si)
      if (!this.indexByKey.has(key)) this.indexByKey.set(key, idx)
    })
  }

  appendSi(siEl: XmlElement): number {
    const key = canonicalSiDedupKey(siEl)
    const existing = this.indexByKey.get(key)
    if (existing !== undefined) return existing
    const newIdx = this.items.length
    const copied = cloneXmlElement(siEl)
    sanitizeXmlElementTree(copied)
    this.root.children.push(copied)
    this.items.push(copied)
    this.indexByKey.set(key, newIdx)
    this.dirty = true
    return newIdx
  }

  toBuffer(): Buffer {
    sanitizeXmlElementTree(this.root)
    const total = this.items.length
    const oldCount = parseInt(getAttr(this.root, 'count') ?? '0', 10) || 0
    setAttr(this.root, 'uniqueCount', String(total))
    setAttr(this.root, 'count', String(Math.max(oldCount, total)))
    return serializeXmlDocument(this.root)
  }
}

export function loadSharedStringTexts(entryMap: ReadonlyMap<string, Buffer>): string[] {
  const ssBuf = entryMap.get('xl/sharedStrings.xml')
  return ssBuf ? childElements(parseXmlDocument(ssBuf.toString('utf8')), 'si').map(extractSiText) : []
}
