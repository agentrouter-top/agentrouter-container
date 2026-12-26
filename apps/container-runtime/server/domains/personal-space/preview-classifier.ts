// Canonical file preview classification for Personal Material Space & Engineering Repositories.
import path from 'node:path'

export const PREVIEW_KINDS = [
  'a4_doc',
  'pdf',
  'image',
  'spreadsheet',
  'markdown',
  'code',
  'binary',
] as const

export type PreviewKind = (typeof PREVIEW_KINDS)[number]

const A4_DOC_EXTENSIONS = new Set(['.docx', '.doc', '.rtf', '.odt', '.wps'])
const IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
  '.tif',
  '.tiff',
  '.heic',
  '.avif',
])
const SPREADSHEET_EXTENSIONS = new Set(['.xlsx', '.xls', '.csv', '.tsv', '.ods', '.et'])
const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown'])
export const GOTENBERG_CONVERTIBLE_EXTENSIONS = new Set([
  '.doc',
  '.docx',
  '.docm',
  '.rtf',
  '.odt',
  '.wps',
  '.ppt',
  '.pptx',
  '.pptm',
  '.odp',
  '.dps',
  '.xls',
  '.xlsx',
  '.xlsm',
  '.ods',
  '.et',
])

const GOTENBERG_CONVERTIBLE_MIMES = new Set([
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-word.document.macroenabled.12',
  'application/rtf',
  'text/rtf',
  'application/vnd.oasis.opendocument.text',
  'application/kswps',
  'application/vnd.ms-works',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.ms-powerpoint.presentation.macroenabled.12',
  'application/vnd.oasis.opendocument.presentation',
  'application/ksdps',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel.sheet.macroenabled.12',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/kset',
])
const CODE_EXTENSIONS = new Set([
  '.txt',
  '.json',
  '.jsonl',
  '.yaml',
  '.yml',
  '.xml',
  '.sql',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
  '.rs',
  '.css',
  '.log',
  '.toml',
  '.ini',
])

const A4_DOC_MIMES = new Set([
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/msword',
  'application/rtf',
  'text/rtf',
  'application/vnd.oasis.opendocument.text',
])

const SPREADSHEET_MIMES = new Set([
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel',
  'text/csv',
  'text/tab-separated-values',
  'application/vnd.oasis.opendocument.spreadsheet',
])

const CODE_MIMES = new Set([
  'text/plain',
  'application/json',
  'application/ld+json',
  'application/xml',
  'text/xml',
  'application/yaml',
  'text/yaml',
  'application/x-yaml',
  'text/css',
  'application/sql',
  'application/javascript',
  'text/javascript',
  'application/typescript',
])

export function classifyPreviewKind(filename: string, mimeType?: string | null): PreviewKind {
  const cleanName = String(filename || '').trim().toLowerCase()
  const ext = cleanName ? path.posix.extname(cleanName) : ''
  const baseMime = String(mimeType || '')
    .split(';')[0]
    ?.trim()
    .toLowerCase() ?? ''

  if (ext) {
    if (A4_DOC_EXTENSIONS.has(ext)) return 'a4_doc'
    if (ext === '.pdf') return 'pdf'
    if (IMAGE_EXTENSIONS.has(ext)) return 'image'
    if (SPREADSHEET_EXTENSIONS.has(ext)) return 'spreadsheet'
    if (MARKDOWN_EXTENSIONS.has(ext)) return 'markdown'
    if (CODE_EXTENSIONS.has(ext)) return 'code'
  }

  if (baseMime) {
    if (A4_DOC_MIMES.has(baseMime)) return 'a4_doc'
    if (baseMime === 'application/pdf') return 'pdf'
    if (baseMime.startsWith('image/') && baseMime !== 'image/svg+xml') return 'image'
    if (SPREADSHEET_MIMES.has(baseMime)) return 'spreadsheet'
    if (baseMime === 'text/markdown' || baseMime === 'text/x-markdown') return 'markdown'
    if (CODE_MIMES.has(baseMime)) return 'code'
  }

  return 'binary'
}

export function isGotenbergConvertibleFile(filename: string, mimeType?: string | null): boolean {
  const cleanName = String(filename || '').trim().toLowerCase()
  const ext = cleanName ? path.posix.extname(cleanName) : ''
  if (ext && GOTENBERG_CONVERTIBLE_EXTENSIONS.has(ext)) {
    return true
  }
  const baseMime =
    String(mimeType || '')
      .split(';')[0]
      ?.trim()
      .toLowerCase() ?? ''
  return Boolean(baseMime && GOTENBERG_CONVERTIBLE_MIMES.has(baseMime))
}

export function withPreviewKind<T extends { filename: string; mimeType: string }>(
  file: T,
): T & { previewKind: PreviewKind; previewConvertible: boolean } {
  return {
    ...file,
    previewKind: classifyPreviewKind(file.filename, file.mimeType),
    previewConvertible: isGotenbergConvertibleFile(file.filename, file.mimeType),
  }
}
