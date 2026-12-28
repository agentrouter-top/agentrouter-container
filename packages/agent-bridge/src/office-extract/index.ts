// Unified zero-Python structured Office & PDF extractor (`container_office_extract`).
// Validates sandbox containment via `assertPathSafelyInsideRoot`, enforces file size guard,
// and dispatches to `.docx`, `.xlsx`, `.pptx`, or `.pdf` pure-TypeScript extractors.
import { readFile, stat } from 'node:fs/promises'
import { extractDocxFromBuffer, type DocxExtractResult } from './docx.ts'
import { extractPdfFromBuffer, type PdfExtractResult } from './pdf.ts'
import { extractPptxFromBuffer, type PptxExtractResult } from './pptx.ts'
import {
  detectOfficeFormat,
  MAX_OFFICE_FILE_BYTES,
  resolveSandboxOfficeFile,
  type OfficeExtractInput,
  type OfficeFormat,
} from './shared.ts'
import { extractXlsxFromBuffer, type XlsxExtractResult } from './xlsx.ts'

export * from './shared.ts'
export * from './docx.ts'
export * from './xlsx.ts'
export * from './pptx.ts'
export * from './pdf.ts'

export type OfficeExtractResult =
  | DocxExtractResult
  | XlsxExtractResult
  | PptxExtractResult
  | PdfExtractResult

export function extractOfficeBuffer(
  buf: Buffer,
  filePath: string,
  format: OfficeFormat,
  opts: Partial<OfficeExtractInput> = {},
): OfficeExtractResult {
  switch (format) {
    case 'docx':
      return extractDocxFromBuffer(buf, filePath, opts)
    case 'xlsx':
      return extractXlsxFromBuffer(buf, filePath, opts)
    case 'pptx':
      return extractPptxFromBuffer(buf, filePath, opts)
    case 'pdf':
      return extractPdfFromBuffer(buf, filePath, opts)
  }
}

export async function runSandboxOfficeExtract(
  input: OfficeExtractInput,
): Promise<OfficeExtractResult> {
  const { absPath, relPath } = await resolveSandboxOfficeFile(input.sandboxDir, input.filePath)
  const format = detectOfficeFormat(relPath, input.format)
  const st = await stat(absPath)
  if (!st.isFile()) {
    throw new Error(`Target path is not a regular file: ${relPath}`)
  }
  if (st.size > MAX_OFFICE_FILE_BYTES) {
    throw new Error(
      `Office file "${relPath}" exceeds safe size limit (${st.size} bytes > ${MAX_OFFICE_FILE_BYTES} bytes)`,
    )
  }
  const buf = await readFile(absPath)
  return extractOfficeBuffer(buf, relPath, format, input)
}
