// Buffer-level lossless `.xlsx` sheet splice & restore orchestrator.
import {
  childElements,
  parseXmlDocument,
  readZipEntries,
  writeZipEntries,
  type ZipEntry,
} from '../ooxml-zip-xml.ts'
import {
  ensureSharedStringsRegistered,
  mergeStylesForEditedSheets,
  registerNewSheet,
  remapEditedSheetXml,
  resolvePreserveAndModifiedSheets,
  stripCalcChainRefs,
} from './styles-and-workbook.ts'
import { SharedStringsMerger, parseWorkbookSheets } from './xml-shared.ts'
import type { XlsxVerifyResult } from './verify.ts'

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
