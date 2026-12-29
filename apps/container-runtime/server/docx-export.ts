// Deterministic, zero-dependency-binary Markdown-to-DOCX exporter for Business Container deliverables.
// Thin backward-compatible facade composing cohesive submodules under `./docx-export/*`.
// Generates publication-grade A4 Microsoft Word (.docx) files with Chinese-safe typography,
// isolated formal cover page (titlePage: true), proportional DXA table column widths,
// chapter pagination, porcelain GFM alert callouts, styled tables, and running page numbers.

export {
  CONTENT_WIDTH_TWIPS,
  buildExportDocxFilename,
  isDocxFile,
  isMarkdownOrTextFile,
  type MarkdownDocxOptions,
} from './docx-export/styles.ts'

export { computeProportionalColumnWidths } from './docx-export/tables.ts'
export { extractMarkdownTitle } from './docx-export/cover.ts'
export { markdownToDocxBuffer } from './docx-export/document-builder.ts'
