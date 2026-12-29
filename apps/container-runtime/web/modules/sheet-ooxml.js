// Pure isomorphic (Node 24 + Browser) PKZIP, OOXML (.xlsx), and CSV parser/exporter.
// Thin public facade delegating to acyclic ES submodules under `./sheet-ooxml/`.
// XLSX/numFmt/CSV parsing delegates to the lazy self-hosted MIT vendor bundle
// (`@borgar/xlsx-convert` + `numfmt` + `papaparse`), adding 0 KB to initial app.bundle.js.

export {
  ZIP_MAX_ENTRIES,
  ZIP_MAX_ENTRY_BYTES,
  ZIP_MAX_TOTAL_BYTES,
  LegacyXlsFormatError,
  ZipLimitError,
  crc32,
  isLegacyXlsBuffer,
  unzipEntries,
  zipEntries,
} from './sheet-ooxml/zip-codec.js'

export {
  decodeXmlEntities,
  escapeXml,
  excelSerialToIsoDate,
  indexToColLetters,
  stripXmlControlChars,
} from './sheet-ooxml/xml-utils.js'

export { parseXlsxBuffer } from './sheet-ooxml/xlsx-reader.js'
export { buildSectionMergeMap, detectSheetStructure } from './sheet-ooxml/sheet-structure.js'
export { buildXlsxWorkbookBuffer, sanitizeExcelSheetName } from './sheet-ooxml/xlsx-writer.js'

export {
  decodeCsvBuffer,
  exportRowsToCsvBytes,
  neutralizeCsvCell,
  parseCsvBuffer,
  parseCsvBufferAsync,
} from './sheet-ooxml/csv-codec.js'
