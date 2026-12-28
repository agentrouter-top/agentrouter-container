// Thin OOXML diff barrel re-exporting cohesive Word (.docx) & Excel (.xlsx) diff modules.
export {
  diffDocxBuffers,
  extractDocxBlocks,
  type DocxDiffResult,
  type ExtractedDocxBlock,
} from './docx-diff.ts'
export {
  diffXlsxBuffers,
  extractXlsxSheets,
  type ExtractedXlsxCell,
  type ExtractedXlsxSheet,
  type XlsxCellDiff,
  type XlsxDiffResult,
} from './xlsx-diff.ts'
