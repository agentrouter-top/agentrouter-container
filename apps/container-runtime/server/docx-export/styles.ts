// Typography tokens, porcelain print palette, A4 geometry & pure filename/text helpers for DOCX export.

import path from 'node:path'

export const FONT_BODY = {
  name: 'Microsoft YaHei',
  eastAsia: 'Microsoft YaHei',
  ascii: 'Calibri',
  hAnsi: 'Calibri',
  cs: 'Calibri',
} as const

export const FONT_CODE = {
  name: 'Consolas',
  eastAsia: 'Microsoft YaHei',
  ascii: 'Consolas',
  hAnsi: 'Consolas',
  cs: 'Consolas',
} as const

export const COLORS = {
  ink: '151320',
  plum: '2B2542',
  indigo: '5B4D96',
  muted: '746F83',
  faint: '9A96A7',
  border: 'B8B0CE',
  borderSoft: 'D8D2E8',
  tableHeaderBg: 'EFEBF7',
  tableZebraBg: 'FAF9FC',
  quoteBg: 'F6F5F9',
  codeBg: 'F3F0FA',
} as const

export type CalloutKind = 'NOTE' | 'TIP' | 'IMPORTANT' | 'WARNING' | 'CAUTION'

export interface CalloutTheme {
  readonly label: string
  readonly accent: string
  readonly bgFill: string
  readonly borderSoft: string
  readonly titleColor: string
}

export const CALLOUT_THEMES: Record<CalloutKind, CalloutTheme> = {
  NOTE: {
    label: '提示',
    accent: '4B6B9A',
    bgFill: 'F3F6FA',
    borderSoft: 'D4DFEE',
    titleColor: '2E4A73',
  },
  TIP: {
    label: '建议',
    accent: '3D7A68',
    bgFill: 'F2F8F5',
    borderSoft: 'CEE3DA',
    titleColor: '27594A',
  },
  IMPORTANT: {
    label: '重要',
    accent: '5B4D96',
    bgFill: 'F4F2FA',
    borderSoft: 'D8D2E8',
    titleColor: '3F3370',
  },
  WARNING: {
    label: '注意',
    accent: 'B47B2B',
    bgFill: 'FBF7EE',
    borderSoft: 'EADAC0',
    titleColor: '85571A',
  },
  CAUTION: {
    label: '警示',
    accent: 'B04A4A',
    bgFill: 'FBF3F3',
    borderSoft: 'EBD0D0',
    titleColor: '843030',
  },
}

// A4 dimensions in twips (1 mm = 56.6929 twips): 210mm x 297mm
export const A4_WIDTH_TWIPS = 11906
export const A4_HEIGHT_TWIPS = 16838
export const PAGE_MARGIN_TWIPS = 1440 // 1 inch (~2.54cm)
export const CONTENT_WIDTH_TWIPS = A4_WIDTH_TWIPS - 2 * PAGE_MARGIN_TWIPS // 9026 twips

export interface MarkdownDocxOptions {
  markdown: string
  title?: string
  version?: string | null
  generatedAt?: Date
  subtitle?: string
}

export interface CoverMetadata {
  title?: string
  subtitle?: string
  docType?: string
  copyType?: string
  classification?: string
  fields: Array<{ label: string; value: string }>
  footerFields: Array<{ label: string; value: string }>
}

export function isDocxFile(filename: string, mimeType = ''): boolean {
  const ext = path.extname(filename).toLowerCase()
  if (ext === '.docx') return true
  const mime = mimeType.toLowerCase()
  return (
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    mime.includes('wordprocessingml')
  )
}

export function isMarkdownOrTextFile(filename: string, mimeType = ''): boolean {
  const ext = path.extname(filename).toLowerCase()
  if (ext === '.md' || ext === '.markdown' || ext === '.txt') return true
  const mime = mimeType.toLowerCase().split(';')[0]?.trim() ?? ''
  return mime === 'text/markdown' || mime === 'text/x-markdown' || mime === 'text/plain'
}

export function buildExportDocxFilename(originalFilename: string): string {
  const cleaned = path.posix.basename(originalFilename.replace(/\\/g, '/')).trim() || 'document'
  if (/\.docx$/i.test(cleaned)) return cleaned
  const stripped = cleaned.replace(/\.(md|markdown|txt)$/i, '')
  return `${stripped || 'document'}.docx`
}

export function stripHtmlComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, '')
}

export function stripInlineMarkdown(text: string): string {
  return stripHtmlComments(text)
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\b[^>]*\/?>/gi, ' ')
    .replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[^<>]*)?\/?>/g, '')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
    .replace(/(\*\*|__|~~|\*|_)(.*?)\1/g, '$2')
    .replace(/`([^`]+)`/g, '$1')
}

export function formatIsoDate(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function isTopLevelChapterHeading(cleanText: string): boolean {
  return /^第\s*[0-9一二三四五六七八九十百]+\s*[章篇]/.test(cleanText)
}

export function isTocHeading(cleanText: string): boolean {
  const compact = cleanText.replace(/\s+/g, '')
  return compact === '目录' || compact === '目录清单'
}

export function isPageBreakMarker(trimmedLine: string): boolean {
  return (
    /^<!--\s*page-?break\s*-->$/i.test(trimmedLine) ||
    /^(?:---|===)\s*pagebreak\s*(?:---|===)$/i.test(trimmedLine) ||
    /^<hr\b[^>]*class=["'][^"']*page-break[^"']*["'][^>]*\/?>$/i.test(trimmedLine)
  )
}
