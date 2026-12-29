// Style merging, edited worksheet remapping (with XML 1.0 sanitization & <dataValidations> guard),
// and workbook/content-type/relationship registration helpers for lossless `.xlsx` preservation.
import {
  childElements,
  cloneXmlElement,
  firstChildElement,
  getAttr,
  getElementText,
  parseXmlDocument,
  serializeXmlDocument,
  setAttr,
  setElementText,
  walkElements,
  xmlLocalName,
  type XmlElement,
} from '../ooxml-zip-xml.ts'
import {
  CT_SHARED_STRINGS,
  CT_WORKSHEET,
  REL_TYPE_CALC_CHAIN,
  REL_TYPE_SHARED_STRINGS,
  REL_TYPE_WORKSHEET,
  sanitizeXml10Text,
  sanitizeXmlElementTree,
  type SharedStringsMerger,
  type SheetInfo,
} from './xml-shared.ts'

const WORKSHEET_POST_DATA_VALIDATIONS_TAGS = new Set([
  'hyperlinks', 'printOptions', 'pageMargins', 'pageSetup', 'headerFooter',
  'rowBreaks', 'colBreaks', 'customProperties', 'cellWatches', 'ignoredErrors',
  'smartTags', 'drawing', 'drawingHF', 'picture', 'oleObjects', 'controls',
  'webPublishItems', 'tableParts', 'extLst',
])

export function ensureChildSection(parent: XmlElement, name: string): XmlElement {
  let sec = firstChildElement(parent, name)
  if (!sec) {
    sec = { kind: 'element', name, attrs: [['count', '0']], children: [] }
    parent.children.push(sec)
  }
  return sec
}

export function mergeStylesForEditedSheets(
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

  sanitizeXmlElementTree(origRoot)
  return { mergedBytes: serializeXmlDocument(origRoot), xfMap }
}

function insertDataValidationsInOrder(sheetRoot: XmlElement, dataValidationsEl: XmlElement): void {
  const cloned = cloneXmlElement(dataValidationsEl)
  const insertIdx = sheetRoot.children.findIndex(
    (ch) => ch.kind === 'element' && WORKSHEET_POST_DATA_VALIDATIONS_TAGS.has(xmlLocalName(ch.name)),
  )
  if (insertIdx === -1) sheetRoot.children.push(cloned)
  else sheetRoot.children.splice(insertIdx, 0, cloned)
}

export function remapEditedSheetXml(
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

  sanitizeXmlElementTree(root)
  return { bytes: serializeXmlDocument(root), restoredDataValidations }
}

export function stripCalcChainRefs(ctBytes: Buffer, wbRelsBytes: Buffer) {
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

export function ensureSharedStringsRegistered(ctBytes: Buffer, wbRelsBytes: Buffer) {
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

export function registerNewSheet(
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
      ['name', sanitizeXml10Text(sheetName)],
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

  sanitizeXmlElementTree(wbRoot)
  return {
    wbBytes: serializeXmlDocument(wbRoot),
    wbRelsBytes: serializeXmlDocument(relsRoot),
    ctBytes: serializeXmlDocument(ctRoot),
    targetPath,
  }
}

export function resolvePreserveAndModifiedSheets(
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
      throw new Error(
        `preserveSheets not found in original workbook: ${missing.join(', ')} (available: ${origNames.join(', ')})`,
      )
    }
    const presSet = new Set(pres)
    return {
      preserved: origNames.filter((n) => presSet.has(n)),
      modified: origNames.filter((n) => !presSet.has(n)),
    }
  }

  const missingMod = mods.filter((n) => !origSet.has(n))
  if (missingMod.length > 0) {
    throw new Error(
      `modifiedSheets not found in original workbook: ${missingMod.join(', ')} (available: ${origNames.join(', ')})`,
    )
  }
  const modSet = new Set(mods)
  return {
    preserved: origNames.filter((n) => !modSet.has(n)),
    modified: origNames.filter((n) => modSet.has(n)),
  }
}
