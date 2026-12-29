// Deep OOXML verification engine for preserved Excel sheets (cell values/formulas, mergeCells,
// non-master merged cell style attributes, dataValidations, sheetProtection, and 409pt truncation checks).
import {
  canonicalXmlSignature,
  childElements,
  firstChildElement,
  getAttr,
  getElementText,
  parseXmlDocument,
  readZipEntries,
  walkElements,
  xmlLocalName,
} from '../ooxml-zip-xml.ts'
import { resolvePreserveAndModifiedSheets } from './styles-and-workbook.ts'
import {
  MAX_EXCEL_ROW_HEIGHT_PT,
  WRAPPED_CELL_WARN_CHARS,
  WRAPPED_CELL_WARN_NEWLINES,
  expandCellRange,
  extractSiText,
  loadSharedStringTexts,
  parseWorkbookSheets,
} from './xml-shared.ts'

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

interface ResolvedXfSignature {
  numFmt: string
  font: string
  fill: string
  border: string
  alignment: string
  protection: string
  wrapText: boolean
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
        errors.push(
          `Cell ${ref} value/formula mismatch: original=${JSON.stringify(ov ?? null)} vs candidate=${JSON.stringify(cv ?? null)}`,
        )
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
      errors.push(
        `sheetProtection mismatch: original=${JSON.stringify(oSnap.protection)} vs candidate=${JSON.stringify(cSnap.protection)}`,
      )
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
