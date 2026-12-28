// Pure TypeScript OOXML Lossless Untouched-Sheet Preserver & Verifier for Excel (.xlsx).
// Uses ONLY Node built-ins (`node:zlib` via `ooxml-zip-xml.ts`, `node:fs/promises`, `node:crypto`).
//
// Solves `openpyxl`'s `.save()` corruption on untouched template sheets (dropping `s=` on non-master
// `<mergeCells>` cells, losing fills/borders, stripping `<sheetProtection>`, drawings, or layouts):
//   - Starts from `original.xlsx` as the base ZIP package so untouched sheet XMLs, `_rels`, drawings,
//     original `styles.xml` indices (0..K-1), and original `sharedStrings.xml` indices (0..M-1)
//     remain 100% byte-for-byte identical.
//   - Splices ONLY modified sheets (plus any brand-new sheets) from `edited.xlsx`, tail-appending
//     and remapping their `sharedStrings.xml` `<si>` entries and `styles.xml` (`numFmts`, `fonts`,
//     `fills`, `borders`, `cellXfs`) entries at non-colliding tail indices.
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path, { posix as posixPath } from 'node:path'
import { loadProjectDocCiConfig } from './doc-linter.ts'
import {
  canonicalXmlSignature,
  childElements,
  cloneXmlElement,
  firstChildElement,
  getAttr,
  getElementText,
  parseXmlDocument,
  readZipEntries,
  serializeXmlDocument,
  setAttr,
  setElementText,
  walkElements,
  writeZipEntries,
  xmlLocalName,
  type XmlElement,
  type ZipEntry,
} from './ooxml-zip-xml.ts'
import { assertPathSafelyInsideRoot } from './path-safety.ts'

export { readZipEntries, writeZipEntries, type ZipEntry } from './ooxml-zip-xml.ts'

const REL_TYPE_WORKSHEET = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet'
const REL_TYPE_SHARED_STRINGS =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings'
const REL_TYPE_CALC_CHAIN = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/calcChain'
const CT_WORKSHEET = 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml'
const CT_SHARED_STRINGS = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml'
const CELL_REF_RE = /^([A-Za-z]+)(\d+)$/

interface SheetInfo {
  name: string
  sheetId: string
  rId: string
  targetPath: string
}

function colToIdx(col: string): number {
  let val = 0
  for (const ch of col.toUpperCase()) val = val * 26 + (ch.charCodeAt(0) - 64)
  return val
}

function idxToCol(idx: number): string {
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

function resolveZipTarget(baseDir: string, target: string): string {
  return target.startsWith('/')
    ? target.replace(/^\/+/, '')
    : posixPath.normalize(posixPath.join(baseDir, target))
}

function parseWorkbookSheets(entryMap: ReadonlyMap<string, Buffer>): SheetInfo[] {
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

function extractSiText(siEl: XmlElement): string {
  const directT = firstChildElement(siEl, 't')
  if (directT) return getElementText(directT)
  const parts: string[] = []
  for (const rEl of childElements(siEl, 'r')) {
    const tEl = firstChildElement(rEl, 't')
    if (tEl) parts.push(getElementText(tEl))
  }
  if (parts.length > 0) return parts.join('')
  walkElements(siEl, (node) => {
    if (xmlLocalName(node.name) === 't') parts.push(getElementText(node))
  })
  return parts.join('')
}

class SharedStringsMerger {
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
      const key = canonicalXmlSignature(si)
      if (!this.indexByKey.has(key)) this.indexByKey.set(key, idx)
    })
  }

  appendSi(siEl: XmlElement): number {
    const key = canonicalXmlSignature(siEl)
    const existing = this.indexByKey.get(key)
    if (existing !== undefined) return existing
    const newIdx = this.items.length
    const copied = cloneXmlElement(siEl)
    this.root.children.push(copied)
    this.items.push(copied)
    this.indexByKey.set(key, newIdx)
    this.dirty = true
    return newIdx
  }

  toBuffer(): Buffer {
    const total = this.items.length
    const oldCount = parseInt(getAttr(this.root, 'count') ?? '0', 10) || 0
    setAttr(this.root, 'uniqueCount', String(total))
    setAttr(this.root, 'count', String(Math.max(oldCount, total)))
    return serializeXmlDocument(this.root)
  }
}

function ensureChildSection(parent: XmlElement, name: string): XmlElement {
  let sec = firstChildElement(parent, name)
  if (!sec) {
    sec = { kind: 'element', name, attrs: [['count', '0']], children: [] }
    parent.children.push(sec)
  }
  return sec
}

function mergeStylesForEditedSheets(
  origStylesBytes: Buffer,
  editedStylesBytes: Buffer,
): { mergedBytes: Buffer; xfMap: Map<number, number> } {
  const origRoot = parseXmlDocument(origStylesBytes.toString('utf8'))
  const edRoot = parseXmlDocument(editedStylesBytes.toString('utf8'))

  let origNumFmts = firstChildElement(origRoot, 'numFmts')
  const origCodeToId = new Map<string, number>()
  let maxNumFmtId = 163
  if (origNumFmts) {
    for (const nf of childElements(origNumFmts, 'numFmt')) {
      const nid = parseInt(getAttr(nf, 'numFmtId') ?? '0', 10) || 0
      const code = getAttr(nf, 'formatCode') ?? ''
      if (nid > maxNumFmtId) maxNumFmtId = nid
      if (code) origCodeToId.set(code, nid)
    }
  }
  const numFmtIdMap = new Map<number, number>()
  const edNumFmts = firstChildElement(edRoot, 'numFmts')
  if (edNumFmts) {
    const edItems = childElements(edNumFmts, 'numFmt')
    if (edItems.length > 0) {
      if (!origNumFmts) {
        origNumFmts = { kind: 'element', name: 'numFmts', attrs: [['count', '0']], children: [] }
        origRoot.children.unshift(origNumFmts)
      }
      for (const nf of edItems) {
        const edId = parseInt(getAttr(nf, 'numFmtId') ?? '0', 10) || 0
        const code = getAttr(nf, 'formatCode') ?? ''
        if (edId < 164) {
          numFmtIdMap.set(edId, edId)
        } else if (origCodeToId.has(code)) {
          numFmtIdMap.set(edId, origCodeToId.get(code)!)
        } else {
          maxNumFmtId += 1
          const copied = cloneXmlElement(nf)
          setAttr(copied, 'numFmtId', String(maxNumFmtId))
          origNumFmts.children.push(copied)
          origCodeToId.set(code, maxNumFmtId)
          numFmtIdMap.set(edId, maxNumFmtId)
        }
      }
      setAttr(origNumFmts, 'count', String(childElements(origNumFmts, 'numFmt').length))
    }
  }

  const appendSection = (containerTag: string, itemTag: string): Map<number, number> => {
    const origSec = ensureChildSection(origRoot, containerTag)
    const baseLen = childElements(origSec, itemTag).length
    const mapping = new Map<number, number>()
    const edSec = firstChildElement(edRoot, containerTag)
    if (edSec) {
      childElements(edSec, itemTag).forEach((item, idx) => {
        origSec.children.push(cloneXmlElement(item))
        mapping.set(idx, baseLen + idx)
      })
    }
    setAttr(origSec, 'count', String(childElements(origSec, itemTag).length))
    return mapping
  }

  const fontMap = appendSection('fonts', 'font')
  const fillMap = appendSection('fills', 'fill')
  const borderMap = appendSection('borders', 'border')

  const origStyleXfs = firstChildElement(origRoot, 'cellStyleXfs')
  const origStyleXfCount = origStyleXfs ? childElements(origStyleXfs, 'xf').length : 1
  const origXfsSec = ensureChildSection(origRoot, 'cellXfs')
  const origXfCount = childElements(origXfsSec, 'xf').length
  const xfMap = new Map<number, number>()
  const edXfsSec = firstChildElement(edRoot, 'cellXfs')
  if (edXfsSec) {
    childElements(edXfsSec, 'xf').forEach((xf, idx) => {
      const copied = cloneXmlElement(xf)
      const nfRaw = getAttr(copied, 'numFmtId')
      if (nfRaw && /^\d+$/.test(nfRaw)) {
        const oldNf = parseInt(nfRaw, 10)
        setAttr(copied, 'numFmtId', String(numFmtIdMap.get(oldNf) ?? oldNf))
      }
      for (const [attr, map] of [
        ['fontId', fontMap],
        ['fillId', fillMap],
        ['borderId', borderMap],
      ] as const) {
        const raw = getAttr(copied, attr)
        if (raw && /^\d+$/.test(raw)) {
          const mapped = map.get(parseInt(raw, 10))
          if (mapped !== undefined) setAttr(copied, attr, String(mapped))
        }
      }
      const sidRaw = getAttr(copied, 'xfId')
      if (sidRaw && /^\d+$/.test(sidRaw) && parseInt(sidRaw, 10) >= origStyleXfCount) {
        setAttr(copied, 'xfId', '0')
      }
      origXfsSec.children.push(copied)
      xfMap.set(idx, origXfCount + idx)
    })
  }
  setAttr(origXfsSec, 'count', String(childElements(origXfsSec, 'xf').length))

  return { mergedBytes: serializeXmlDocument(origRoot), xfMap }
}

const MAX_EXCEL_ROW_HEIGHT_PT = 409
const WRAPPED_CELL_WARN_NEWLINES = 25
const WRAPPED_CELL_WARN_CHARS = 1200

const WORKSHEET_POST_DATA_VALIDATIONS_TAGS = new Set([
  'hyperlinks',
  'printOptions',
  'pageMargins',
  'pageSetup',
  'headerFooter',
  'rowBreaks',
  'colBreaks',
  'customProperties',
  'cellWatches',
  'ignoredErrors',
  'smartTags',
  'drawing',
  'drawingHF',
  'picture',
  'oleObjects',
  'controls',
  'webPublishItems',
  'tableParts',
  'extLst',
])

function insertDataValidationsInOrder(sheetRoot: XmlElement, dataValidationsEl: XmlElement): void {
  const cloned = cloneXmlElement(dataValidationsEl)
  const insertIdx = sheetRoot.children.findIndex(
    (ch) => ch.kind === 'element' && WORKSHEET_POST_DATA_VALIDATIONS_TAGS.has(xmlLocalName(ch.name)),
  )
  if (insertIdx === -1) {
    sheetRoot.children.push(cloned)
  } else {
    sheetRoot.children.splice(insertIdx, 0, cloned)
  }
}

function remapEditedSheetXml(
  editedSheetBytes: Buffer,
  editedSharedStrings: readonly XmlElement[],
  ssMerger: SharedStringsMerger,
  xfMap: ReadonlyMap<number, number>,
  origSheetBytes?: Buffer,
): { bytes: Buffer; restoredDataValidations: boolean } {
  const root = parseXmlDocument(editedSheetBytes.toString('utf8'))
  walkElements(root, (node) => {
    const local = xmlLocalName(node.name)
    const styleAttr = local === 'col' ? 'style' : local === 'row' || local === 'c' ? 's' : null
    if (styleAttr) {
      const st = getAttr(node, styleAttr)
      if (st && /^\d+$/.test(st)) {
        const mapped = xfMap.get(parseInt(st, 10))
        if (mapped !== undefined) setAttr(node, styleAttr, String(mapped))
      }
    }
    if (local === 'c' && getAttr(node, 't') === 's') {
      const vEl = firstChildElement(node, 'v')
      const rawIdx = vEl ? getElementText(vEl).trim() : ''
      if (vEl && /^\d+$/.test(rawIdx)) {
        const edIdx = parseInt(rawIdx, 10)
        if (edIdx >= 0 && edIdx < editedSharedStrings.length) {
          setElementText(vEl, String(ssMerger.appendSi(editedSharedStrings[edIdx]!)))
        }
      }
    }
  })

  // Guard against openpyxl wiping <dataValidations> dropdowns on modified sheets
  let restoredDataValidations = false
  if (origSheetBytes && !firstChildElement(root, 'dataValidations')) {
    const origRoot = parseXmlDocument(origSheetBytes.toString('utf8'))
    const origDvs = firstChildElement(origRoot, 'dataValidations')
    if (origDvs && childElements(origDvs, 'dataValidation').length > 0) {
      insertDataValidationsInOrder(root, origDvs)
      restoredDataValidations = true
    }
  }

  return { bytes: serializeXmlDocument(root), restoredDataValidations }
}

function stripCalcChainRefs(ctBytes: Buffer, wbRelsBytes: Buffer) {
  const ctRoot = parseXmlDocument(ctBytes.toString('utf8'))
  ctRoot.children = ctRoot.children.filter(
    (ch) =>
      ch.kind !== 'element' ||
      xmlLocalName(ch.name) !== 'Override' ||
      (getAttr(ch, 'PartName') ?? '').toLowerCase() !== '/xl/calcchain.xml',
  )
  const relsRoot = parseXmlDocument(wbRelsBytes.toString('utf8'))
  relsRoot.children = relsRoot.children.filter((ch) => {
    if (ch.kind !== 'element' || xmlLocalName(ch.name) !== 'Relationship') return true
    return (
      getAttr(ch, 'Type') !== REL_TYPE_CALC_CHAIN &&
      !(getAttr(ch, 'Target') ?? '').toLowerCase().endsWith('calcchain.xml')
    )
  })
  return { ctBytes: serializeXmlDocument(ctRoot), wbRelsBytes: serializeXmlDocument(relsRoot) }
}

function ensureSharedStringsRegistered(ctBytes: Buffer, wbRelsBytes: Buffer) {
  const ctRoot = parseXmlDocument(ctBytes.toString('utf8'))
  if (
    !childElements(ctRoot, 'Override').some(
      (ov) => (getAttr(ov, 'PartName') ?? '').toLowerCase() === '/xl/sharedstrings.xml',
    )
  ) {
    ctRoot.children.push({
      kind: 'element',
      name: 'Override',
      attrs: [
        ['PartName', '/xl/sharedStrings.xml'],
        ['ContentType', CT_SHARED_STRINGS],
      ],
      children: [],
    })
  }
  const relsRoot = parseXmlDocument(wbRelsBytes.toString('utf8'))
  const ids = new Set(childElements(relsRoot, 'Relationship').map((r) => getAttr(r, 'Id') ?? ''))
  if (!childElements(relsRoot, 'Relationship').some((r) => getAttr(r, 'Type') === REL_TYPE_SHARED_STRINGS)) {
    let n = 1
    while (ids.has(`rId${n}`)) n += 1
    relsRoot.children.push({
      kind: 'element',
      name: 'Relationship',
      attrs: [
        ['Id', `rId${n}`],
        ['Type', REL_TYPE_SHARED_STRINGS],
        ['Target', 'sharedStrings.xml'],
      ],
      children: [],
    })
  }
  return { ctBytes: serializeXmlDocument(ctRoot), wbRelsBytes: serializeXmlDocument(relsRoot) }
}

function registerNewSheet(
  wbBytes: Buffer,
  wbRelsBytes: Buffer,
  ctBytes: Buffer,
  sheetName: string,
  existingPaths: ReadonlySet<string>,
) {
  let idx = 1
  while (existingPaths.has(`xl/worksheets/sheet${idx}.xml`)) idx += 1
  const targetPath = `xl/worksheets/sheet${idx}.xml`

  const relsRoot = parseXmlDocument(wbRelsBytes.toString('utf8'))
  const ids = new Set(childElements(relsRoot, 'Relationship').map((r) => getAttr(r, 'Id') ?? ''))
  let rn = 1
  while (ids.has(`rId${rn}`)) rn += 1
  const newRid = `rId${rn}`
  relsRoot.children.push({
    kind: 'element',
    name: 'Relationship',
    attrs: [
      ['Id', newRid],
      ['Type', REL_TYPE_WORKSHEET],
      ['Target', `worksheets/sheet${idx}.xml`],
    ],
    children: [],
  })

  const wbRoot = parseXmlDocument(wbBytes.toString('utf8'))
  const sheetsEl = ensureChildSection(wbRoot, 'sheets')
  const maxSid = childElements(sheetsEl, 'sheet').reduce(
    (m, sh) => Math.max(m, parseInt(getAttr(sh, 'sheetId') ?? '0', 10) || 0),
    0,
  )
  sheetsEl.children.push({
    kind: 'element',
    name: 'sheet',
    attrs: [
      ['name', sheetName],
      ['sheetId', String(maxSid + 1)],
      ['r:id', newRid],
    ],
    children: [],
  })

  const ctRoot = parseXmlDocument(ctBytes.toString('utf8'))
  ctRoot.children.push({
    kind: 'element',
    name: 'Override',
    attrs: [
      ['PartName', `/${targetPath}`],
      ['ContentType', CT_WORKSHEET],
    ],
    children: [],
  })

  return {
    wbBytes: serializeXmlDocument(wbRoot),
    wbRelsBytes: serializeXmlDocument(relsRoot),
    ctBytes: serializeXmlDocument(ctRoot),
    targetPath,
  }
}

function resolvePreserveAndModifiedSheets(
  origSheets: readonly SheetInfo[],
  preserveSheets?: readonly string[],
  modifiedSheets?: readonly string[],
): { preserved: string[]; modified: string[] } {
  const origNames = origSheets.map((s) => s.name)
  const origSet = new Set(origNames)
  const pres = (preserveSheets ?? []).map((s) => s.trim()).filter(Boolean)
  const mods = (modifiedSheets ?? []).map((s) => s.trim()).filter(Boolean)

  if (pres.length > 0 && mods.length > 0) {
    throw new Error('Specify either preserveSheets OR modifiedSheets, not both.')
  }
  if (pres.length === 0 && mods.length === 0) {
    throw new Error('Specify preserveSheets or modifiedSheets (or configure preserveXlsxSheets in .doc-ci.json).')
  }

  if (pres.length > 0) {
    const missing = pres.filter((n) => !origSet.has(n))
    if (missing.length > 0) {
      throw new Error(`preserveSheets not found in original workbook: ${missing.join(', ')} (available: ${origNames.join(', ')})`)
    }
    const presSet = new Set(pres)
    return { preserved: origNames.filter((n) => presSet.has(n)), modified: origNames.filter((n) => !presSet.has(n)) }
  }

  const missingMod = mods.filter((n) => !origSet.has(n))
  if (missingMod.length > 0) {
    throw new Error(`modifiedSheets not found in original workbook: ${missingMod.join(', ')} (available: ${origNames.join(', ')})`)
  }
  const modSet = new Set(mods)
  return { preserved: origNames.filter((n) => !modSet.has(n)), modified: origNames.filter((n) => modSet.has(n)) }
}

export interface XlsxSheetVerifyReport {
  sheet: string
  ok: boolean
  checkedCells: number
  mergeRanges: number
  nonMasterMergedCells: number
  dataValidations: number
  hasSheetProtection: boolean
  errors: string[]
  warnings: string[]
}

export interface XlsxVerifyResult {
  ok: boolean
  mode: 'verify'
  sheets: XlsxSheetVerifyReport[]
  editedSheetWarnings?: Array<{ sheet: string; warnings: string[] }>
}

export interface XlsxRestoreResult {
  ok: boolean
  mode: 'restore'
  preservedSheets: string[]
  modifiedSheets: string[]
  addedSheets: string[]
  restoredDataValidationsOnModifiedSheets?: string[]
  outputPath?: string
  verification?: XlsxVerifyResult
}

export function restoreXlsxBuffers(params: {
  originalBytes: Buffer
  editedBytes: Buffer
  preserveSheets?: readonly string[]
  modifiedSheets?: readonly string[]
}): {
  outputBytes: Buffer
  preservedSheets: string[]
  modifiedSheets: string[]
  addedSheets: string[]
  restoredDataValidationsOnModifiedSheets: string[]
} {
  const origEntries = readZipEntries(params.originalBytes)
  const edEntries = readZipEntries(params.editedBytes)
  const origMap = new Map<string, Buffer>(origEntries.map((e) => [e.name, e.data]))
  const edMap = new Map<string, Buffer>(edEntries.map((e) => [e.name, e.data]))

  const origSheets = parseWorkbookSheets(origMap)
  const edSheets = parseWorkbookSheets(edMap)
  const origByName = new Map(origSheets.map((s) => [s.name, s]))
  const edByName = new Map(edSheets.map((s) => [s.name, s]))

  const { preserved, modified } = resolvePreserveAndModifiedSheets(
    origSheets,
    params.preserveSheets,
    params.modifiedSheets,
  )

  const outMap = new Map<string, Buffer>()
  const entryOrder: string[] = []
  for (const entry of origEntries) {
    if (entry.name.toLowerCase() === 'xl/calcchain.xml') continue
    outMap.set(entry.name, entry.data)
    entryOrder.push(entry.name)
  }

  const stripped = stripCalcChainRefs(outMap.get('[Content_Types].xml')!, outMap.get('xl/_rels/workbook.xml.rels')!)
  outMap.set('[Content_Types].xml', stripped.ctBytes)
  outMap.set('xl/_rels/workbook.xml.rels', stripped.wbRelsBytes)

  const ssMerger = new SharedStringsMerger(outMap.get('xl/sharedStrings.xml'))
  const edSsBuf = edMap.get('xl/sharedStrings.xml')
  const edSharedStrings = edSsBuf ? childElements(parseXmlDocument(edSsBuf.toString('utf8')), 'si') : []

  let xfMap = new Map<number, number>()
  const origStylesBuf = outMap.get('xl/styles.xml')
  const edStylesBuf = edMap.get('xl/styles.xml')
  if (origStylesBuf && edStylesBuf) {
    const merged = mergeStylesForEditedSheets(origStylesBuf, edStylesBuf)
    outMap.set('xl/styles.xml', merged.mergedBytes)
    xfMap = merged.xfMap
  }

  const splicedModified: string[] = []
  const restoredDataValidationsOnModifiedSheets: string[] = []
  for (const name of modified) {
    const edInfo = edByName.get(name)
    const origInfo = origByName.get(name)
    const edSheetBuf = edInfo ? edMap.get(edInfo.targetPath) : undefined
    if (!origInfo || !edSheetBuf) continue
    const remapped = remapEditedSheetXml(
      edSheetBuf,
      edSharedStrings,
      ssMerger,
      xfMap,
      origMap.get(origInfo.targetPath),
    )
    outMap.set(origInfo.targetPath, remapped.bytes)
    if (remapped.restoredDataValidations) restoredDataValidationsOnModifiedSheets.push(name)
    splicedModified.push(name)
  }

  const addedSheets: string[] = []
  for (const edInfo of edSheets) {
    if (origByName.has(edInfo.name)) continue
    const edSheetBuf = edMap.get(edInfo.targetPath)
    if (!edSheetBuf) continue
    const reg = registerNewSheet(
      outMap.get('xl/workbook.xml')!,
      outMap.get('xl/_rels/workbook.xml.rels')!,
      outMap.get('[Content_Types].xml')!,
      edInfo.name,
      new Set(outMap.keys()),
    )
    outMap.set('xl/workbook.xml', reg.wbBytes)
    outMap.set('xl/_rels/workbook.xml.rels', reg.wbRelsBytes)
    outMap.set('[Content_Types].xml', reg.ctBytes)
    outMap.set(reg.targetPath, remapEditedSheetXml(edSheetBuf, edSharedStrings, ssMerger, xfMap).bytes)
    entryOrder.push(reg.targetPath)
    addedSheets.push(edInfo.name)
  }

  if (ssMerger.dirty) {
    outMap.set('xl/sharedStrings.xml', ssMerger.toBuffer())
    if (!entryOrder.includes('xl/sharedStrings.xml')) entryOrder.push('xl/sharedStrings.xml')
    if (ssMerger.createdNew) {
      const regSs = ensureSharedStringsRegistered(
        outMap.get('[Content_Types].xml')!,
        outMap.get('xl/_rels/workbook.xml.rels')!,
      )
      outMap.set('[Content_Types].xml', regSs.ctBytes)
      outMap.set('xl/_rels/workbook.xml.rels', regSs.wbRelsBytes)
    }
  }

  const finalEntries: ZipEntry[] = []
  for (const name of entryOrder) {
    const data = outMap.get(name)
    if (data) finalEntries.push({ name, data })
  }

  return {
    outputBytes: writeZipEntries(finalEntries),
    preservedSheets: preserved,
    modifiedSheets: splicedModified,
    addedSheets,
    restoredDataValidationsOnModifiedSheets,
  }
}

interface ResolvedXfSignature {
  numFmt: string
  font: string
  fill: string
  border: string
  alignment: string
  protection: string
  wrapText: boolean
}

function loadSharedStringTexts(entryMap: ReadonlyMap<string, Buffer>): string[] {
  const ssBuf = entryMap.get('xl/sharedStrings.xml')
  return ssBuf ? childElements(parseXmlDocument(ssBuf.toString('utf8')), 'si').map(extractSiText) : []
}

function loadResolvedXfSignatures(entryMap: ReadonlyMap<string, Buffer>): ResolvedXfSignature[] {
  const stBuf = entryMap.get('xl/styles.xml')
  if (!stBuf) return []
  const root = parseXmlDocument(stBuf.toString('utf8'))
  const numFmts = new Map<string, string>()
  const nfSec = firstChildElement(root, 'numFmts')
  if (nfSec) {
    for (const nf of childElements(nfSec, 'numFmt')) {
      numFmts.set(getAttr(nf, 'numFmtId') ?? '', getAttr(nf, 'formatCode') ?? '')
    }
  }
  const collect = (secTag: string, itemTag: string): string[] => {
    const sec = firstChildElement(root, secTag)
    return sec ? childElements(sec, itemTag).map((el) => canonicalXmlSignature(el)) : []
  }
  const fonts = collect('fonts', 'font')
  const fills = collect('fills', 'fill')
  const borders = collect('borders', 'border')
  const xfsSec = firstChildElement(root, 'cellXfs')
  if (!xfsSec) return []
  return childElements(xfsSec, 'xf').map((xf) => {
    const nfId = getAttr(xf, 'numFmtId') ?? '0'
    const fontId = parseInt(getAttr(xf, 'fontId') ?? '0', 10) || 0
    const fillId = parseInt(getAttr(xf, 'fillId') ?? '0', 10) || 0
    const borderId = parseInt(getAttr(xf, 'borderId') ?? '0', 10) || 0
    const alignEl = firstChildElement(xf, 'alignment')
    const wrapAttr = alignEl ? getAttr(alignEl, 'wrapText') : undefined
    return {
      numFmt: numFmts.get(nfId) ?? `builtin:${nfId}`,
      font: fonts[fontId] ?? `<missing-font:${fontId}>`,
      fill: fills[fillId] ?? `<missing-fill:${fillId}>`,
      border: borders[borderId] ?? `<missing-border:${borderId}>`,
      alignment: canonicalXmlSignature(alignEl),
      protection: canonicalXmlSignature(firstChildElement(xf, 'protection')),
      wrapText: wrapAttr === '1' || wrapAttr === 'true',
    }
  })
}

function parseSheetSnapshot(
  sheetBytes: Buffer,
  ssTexts: readonly string[],
  xfSigs: readonly ResolvedXfSignature[],
) {
  const root = parseXmlDocument(sheetBytes.toString('utf8'))
  const cellsVal = new Map<string, { val: string | null; formula: string | null }>()
  const cellsStyleIdx = new Map<string, number | null>()
  const cellsStyleSig = new Map<string, ResolvedXfSignature | null>()
  const layoutWarnings: string[] = []

  walkElements(root, (node) => {
    const local = xmlLocalName(node.name)
    if (local === 'row') {
      const htRaw = getAttr(node, 'ht')
      const rNum = getAttr(node, 'r') ?? '?'
      if (htRaw !== undefined) {
        const ht = Number(htRaw)
        if (Number.isFinite(ht) && ht > MAX_EXCEL_ROW_HEIGHT_PT) {
          layoutWarnings.push(
            `Row ${rNum} has explicit ht=${ht}pt > ${MAX_EXCEL_ROW_HEIGHT_PT}pt (exceeds Excel hard 409pt row-height truncation limit)`,
          )
        }
      }
      return
    }
    if (local !== 'c') return
    const ref = (getAttr(node, 'r') ?? '').toUpperCase()
    if (!ref) return
    const fEl = firstChildElement(node, 'f')
    const formula = fEl ? getElementText(fEl).trim() : null
    const ctype = getAttr(node, 't') ?? ''
    let val: string | null = null
    if (ctype === 's') {
      const vEl = firstChildElement(node, 'v')
      const rawIdx = vEl ? getElementText(vEl).trim() : ''
      if (/^\d+$/.test(rawIdx)) {
        const idx = parseInt(rawIdx, 10)
        val = idx >= 0 && idx < ssTexts.length ? ssTexts[idx]! : `<invalid-sharedString-index:${idx}>`
      }
    } else if (ctype === 'inlineStr') {
      const isEl = firstChildElement(node, 'is')
      val = isEl ? extractSiText(isEl) : ''
    } else {
      const vEl = firstChildElement(node, 'v')
      val = vEl ? getElementText(vEl) : null
    }
    if (val !== null || formula !== null) cellsVal.set(ref, { val, formula })

    const sRaw = getAttr(node, 's')
    let resolvedSig: ResolvedXfSignature | null = null
    if (sRaw && /^\d+$/.test(sRaw)) {
      const sIdx = parseInt(sRaw, 10)
      cellsStyleIdx.set(ref, sIdx)
      resolvedSig = sIdx >= 0 && sIdx < xfSigs.length ? xfSigs[sIdx]! : null
      cellsStyleSig.set(ref, resolvedSig)
    } else {
      cellsStyleIdx.set(ref, null)
      cellsStyleSig.set(ref, null)
    }

    if (resolvedSig?.wrapText && typeof val === 'string' && val.length > 0) {
      const lineBreaks = (val.match(/\r?\n/g) ?? []).length + 1
      if (lineBreaks >= WRAPPED_CELL_WARN_NEWLINES || val.length >= WRAPPED_CELL_WARN_CHARS) {
        layoutWarnings.push(
          `Wrapped cell ${ref} has ${lineBreaks} lines / ${val.length} chars (risks Excel 409pt row-height truncation)`,
        )
      }
    }
  })

  const mcEl = firstChildElement(root, 'mergeCells')
  const merges = mcEl
    ? childElements(mcEl, 'mergeCell')
        .map((mc) => (getAttr(mc, 'ref') ?? '').toUpperCase())
        .filter(Boolean)
        .sort()
    : []
  const dvEl = firstChildElement(root, 'dataValidations')
  const dataValidations = dvEl
    ? childElements(dvEl, 'dataValidation')
        .map((dv) => canonicalXmlSignature(dv))
        .sort()
    : []
  const protEl = firstChildElement(root, 'sheetProtection')
  const protection = protEl
    ? Object.fromEntries([...protEl.attrs].sort((a, b) => a[0].localeCompare(b[0])))
    : null

  return { cellsVal, cellsStyleIdx, cellsStyleSig, merges, dataValidations, protection, layoutWarnings }
}

export function verifyXlsxBuffers(params: {
  originalBytes: Buffer
  candidateBytes: Buffer
  preserveSheets?: readonly string[]
  modifiedSheets?: readonly string[]
}): XlsxVerifyResult {
  const origMap = new Map(readZipEntries(params.originalBytes).map((e) => [e.name, e.data]))
  const candMap = new Map(readZipEntries(params.candidateBytes).map((e) => [e.name, e.data]))
  const origSheets = parseWorkbookSheets(origMap)
  const candSheets = parseWorkbookSheets(candMap)
  const origByName = new Map(origSheets.map((s) => [s.name, s]))
  const candByName = new Map(candSheets.map((s) => [s.name, s]))

  const hasFilter = (params.preserveSheets?.length ?? 0) > 0 || (params.modifiedSheets?.length ?? 0) > 0
  const targetNames = hasFilter
    ? resolvePreserveAndModifiedSheets(origSheets, params.preserveSheets, params.modifiedSheets).preserved
    : origSheets.filter((s) => candByName.has(s.name)).map((s) => s.name)

  const origSs = loadSharedStringTexts(origMap)
  const candSs = loadSharedStringTexts(candMap)
  const origXfs = loadResolvedXfSignatures(origMap)
  const candXfs = loadResolvedXfSignatures(candMap)

  const reports: XlsxSheetVerifyReport[] = []
  let allOk = true

  for (const name of targetNames) {
    const errors: string[] = []
    const oInfo = origByName.get(name)!
    const cInfo = candByName.get(name)
    if (!cInfo || !candMap.has(cInfo.targetPath)) {
      reports.push({
        sheet: name,
        ok: false,
        checkedCells: 0,
        mergeRanges: 0,
        nonMasterMergedCells: 0,
        dataValidations: 0,
        hasSheetProtection: false,
        errors: [`Preserved sheet '${name}' is missing in candidate workbook.`],
        warnings: [],
      })
      allOk = false
      continue
    }

    const oSnap = parseSheetSnapshot(origMap.get(oInfo.targetPath)!, origSs, origXfs)
    const cSnap = parseSheetSnapshot(candMap.get(cInfo.targetPath)!, candSs, candXfs)

    const allValRefs = [...new Set([...oSnap.cellsVal.keys(), ...cSnap.cellsVal.keys()])].sort()
    for (const ref of allValRefs) {
      const ov = oSnap.cellsVal.get(ref)
      const cv = cSnap.cellsVal.get(ref)
      if ((ov?.val ?? null) !== (cv?.val ?? null) || (ov?.formula ?? null) !== (cv?.formula ?? null)) {
        errors.push(`Cell ${ref} value/formula mismatch: original=${JSON.stringify(ov ?? null)} vs candidate=${JSON.stringify(cv ?? null)}`)
      }
    }

    if (JSON.stringify(oSnap.merges) !== JSON.stringify(cSnap.merges)) {
      errors.push(`mergeCells mismatch: original=${JSON.stringify(oSnap.merges)} vs candidate=${JSON.stringify(cSnap.merges)}`)
    }

    if (JSON.stringify(oSnap.dataValidations) !== JSON.stringify(cSnap.dataValidations)) {
      errors.push(
        `dataValidations mismatch: original has ${oSnap.dataValidations.length} validation(s) vs candidate ${cSnap.dataValidations.length}`,
      )
    }

    const nonMasterMerged = new Set<string>()
    for (const mref of oSnap.merges) {
      const expanded = expandCellRange(mref)
      for (let i = 1; i < expanded.length; i += 1) nonMasterMerged.add(expanded[i]!)
    }

    for (const ref of [...oSnap.cellsStyleIdx.keys()].sort()) {
      const oIdx = oSnap.cellsStyleIdx.get(ref)
      if (oIdx === null || oIdx === undefined) continue
      const label = nonMasterMerged.has(ref) ? `non-master merged cell ${ref}` : `cell ${ref}`
      const cIdx = cSnap.cellsStyleIdx.get(ref)
      if (cIdx === null || cIdx === undefined) {
        errors.push(`Missing style attribute \`s=\` on ${label} (original s=${oIdx})`)
        continue
      }
      const oSig = oSnap.cellsStyleSig.get(ref)
      const cSig = cSnap.cellsStyleSig.get(ref)
      if (!cSig) {
        errors.push(`Out-of-bounds style index s=${cIdx} on ${label}`)
        continue
      }
      const keys: Array<keyof ResolvedXfSignature> = ['fill', 'border', 'font', 'numFmt', 'alignment', 'protection']
      const diffs = keys.filter((k) => (oSig?.[k] ?? '') !== cSig[k])
      if (diffs.length > 0) errors.push(`Style mismatch on ${label} (${diffs.join(', ')})`)
    }

    if (JSON.stringify(oSnap.protection) !== JSON.stringify(cSnap.protection)) {
      errors.push(`sheetProtection mismatch: original=${JSON.stringify(oSnap.protection)} vs candidate=${JSON.stringify(cSnap.protection)}`)
    }

    const sheetOk = errors.length === 0
    if (!sheetOk) allOk = false
    reports.push({
      sheet: name,
      ok: sheetOk,
      checkedCells: allValRefs.length,
      mergeRanges: oSnap.merges.length,
      nonMasterMergedCells: nonMasterMerged.size,
      dataValidations: oSnap.dataValidations.length,
      hasSheetProtection: oSnap.protection !== null,
      errors,
      warnings: cSnap.layoutWarnings,
    })
  }

  // Also run lightweight 409pt row-height / wrapped-text truncation warning check on non-preserved (edited) sheets
  const preservedSet = new Set(targetNames)
  const editedSheetWarnings: Array<{ sheet: string; warnings: string[] }> = []
  for (const cInfo of candSheets) {
    if (preservedSet.has(cInfo.name) || !candMap.has(cInfo.targetPath)) continue
    const snap = parseSheetSnapshot(candMap.get(cInfo.targetPath)!, candSs, candXfs)
    if (snap.layoutWarnings.length > 0) {
      editedSheetWarnings.push({ sheet: cInfo.name, warnings: snap.layoutWarnings })
    }
  }

  return {
    ok: allOk,
    mode: 'verify',
    sheets: reports,
    ...(editedSheetWarnings.length > 0 ? { editedSheetWarnings } : {}),
  }
}

function assertCleanSandboxRelPath(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes('\0') || /^[a-zA-Z]:/.test(trimmed) || path.isAbsolute(trimmed)) {
    throw new Error(`Path must be relative inside project sandbox: ${JSON.stringify(raw)}`)
  }
  const segments = trimmed.split(/[\\/]+/).filter(Boolean)
  if (segments.length === 0 || segments.some((s) => s === '..')) {
    throw new Error(`Path traversal is not allowed: ${JSON.stringify(raw)}`)
  }
  return trimmed
}

export async function runSandboxXlsxPreserveSheets(params: {
  sandboxDir: string
  mode: 'restore' | 'verify'
  originalPath: string
  editedPath: string
  outputPath?: string
  preserveSheets?: readonly string[]
  modifiedSheets?: readonly string[]
  verifyAfterRestore?: boolean
}): Promise<XlsxRestoreResult | XlsxVerifyResult> {
  const root = path.resolve(params.sandboxDir)
  const absOrig = path.resolve(root, assertCleanSandboxRelPath(params.originalPath))
  const absEdited = path.resolve(root, assertCleanSandboxRelPath(params.editedPath))
  await assertPathSafelyInsideRoot(root, absOrig)
  await assertPathSafelyInsideRoot(root, absEdited)

  let effectivePreserve = params.preserveSheets
  const effectiveModified = params.modifiedSheets
  if (!effectivePreserve?.length && !effectiveModified?.length) {
    const docCi = await loadProjectDocCiConfig(root)
    if (docCi?.preserveXlsxSheets?.length) effectivePreserve = docCi.preserveXlsxSheets
  }

  const [originalBytes, editedBytes] = await Promise.all([readFile(absOrig), readFile(absEdited)])

  if (params.mode === 'verify') {
    return verifyXlsxBuffers({
      originalBytes,
      candidateBytes: editedBytes,
      preserveSheets: effectivePreserve,
      modifiedSheets: effectiveModified,
    })
  }

  if (!params.outputPath?.trim()) throw new Error('outputPath is required when mode is "restore".')
  const cleanOutRel = assertCleanSandboxRelPath(params.outputPath)
  const absOut = path.resolve(root, cleanOutRel)
  await assertPathSafelyInsideRoot(root, absOut)

  const restored = restoreXlsxBuffers({
    originalBytes,
    editedBytes,
    preserveSheets: effectivePreserve,
    modifiedSheets: effectiveModified,
  })

  await mkdir(path.dirname(absOut), { recursive: true })
  await assertPathSafelyInsideRoot(root, absOut)
  const tmpPath = `${absOut}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`
  await writeFile(tmpPath, restored.outputBytes)
  try {
    await rename(tmpPath, absOut)
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {})
    throw err
  }

  const verification =
    params.verifyAfterRestore !== false
      ? verifyXlsxBuffers({
          originalBytes,
          candidateBytes: restored.outputBytes,
          preserveSheets: effectivePreserve,
          modifiedSheets: effectiveModified,
        })
      : undefined

  return {
    ok: verification ? verification.ok : true,
    mode: 'restore',
    preservedSheets: restored.preservedSheets,
    modifiedSheets: restored.modifiedSheets,
    addedSheets: restored.addedSheets,
    ...(restored.restoredDataValidationsOnModifiedSheets.length > 0
      ? { restoredDataValidationsOnModifiedSheets: restored.restoredDataValidationsOnModifiedSheets }
      : {}),
    outputPath: cleanOutRel.replace(/\\/g, '/'),
    ...(verification ? { verification } : {}),
  }
}
