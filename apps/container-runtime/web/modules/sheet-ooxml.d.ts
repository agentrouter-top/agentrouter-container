export type BinaryInput = Uint8Array | ArrayBuffer | ArrayBufferView | string

export interface ParsedXlsxSheet {
  name: string
  rows: string[][]
}

export interface ParsedXlsxWorkbook {
  sheets: ParsedXlsxSheet[]
}

export interface XlsxCellSpec {
  value: string | number | boolean | null | undefined
  type?: 'string' | 'number' | 'currency' | 'date' | 'header'
}

export type XlsxCellInput = string | number | boolean | null | undefined | XlsxCellSpec

export interface XlsxSheetInput {
  name: string
  rows: XlsxCellInput[][]
  colWidths?: number[]
}

export type ZipEntryInput =
  | Map<string, BinaryInput>
  | Array<{ name: string; data: BinaryInput }>
  | Record<string, BinaryInput>

export interface CsvCellSpec {
  value: string | number | boolean | null | undefined
  numeric?: boolean
}

export type CsvCellInput = string | number | boolean | null | undefined | CsvCellSpec

export function crc32(bytes: BinaryInput): number
export interface UnzipLimits {
  maxEntryBytes?: number
  maxTotalBytes?: number
}
export const ZIP_MAX_ENTRY_BYTES: number
export const ZIP_MAX_TOTAL_BYTES: number
export const ZIP_MAX_ENTRIES: number
export class ZipLimitError extends Error {
  code: 'zip_limit_exceeded'
}
export class LegacyXlsFormatError extends Error {
  code: 'legacy_xls_format'
}
export function isLegacyXlsBuffer(input: BinaryInput): boolean
export function unzipEntries(input: BinaryInput, limits?: UnzipLimits): Promise<Map<string, Uint8Array>>
export function zipEntries(entries: ZipEntryInput): Promise<Uint8Array>
export function stripXmlControlChars(value: unknown): string
export function escapeXml(value: unknown): string
export function decodeXmlEntities(text: string): string
export function excelSerialToIsoDate(serial: number): string
export function indexToColLetters(index: number): string
export function sanitizeExcelSheetName(rawName: string, usedNames?: Set<string>): string
export function parseXlsxBuffer(input: BinaryInput): Promise<ParsedXlsxWorkbook>
export function buildXlsxWorkbookBuffer(sheets: XlsxSheetInput[]): Promise<Uint8Array>
export function decodeCsvBuffer(input: BinaryInput): { text: string; encoding: 'utf-8' | 'gb18030' }
export function parseCsvBuffer(input: BinaryInput): string[][]
export function neutralizeCsvCell(value: unknown, isNumeric?: boolean): string
export function exportRowsToCsvBytes(rows: CsvCellInput[][], headers?: CsvCellInput[]): Uint8Array
