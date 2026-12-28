// Shared types, path validation, XML helpers, and context-window char budget guard
// for zero-Python structured Office & PDF extraction (`container_office_extract`).
import path, { posix as posixPath } from 'node:path'
import {
  getElementText,
  xmlLocalName,
  type XmlElement,
  type ZipEntry,
} from '../ooxml-zip-xml.ts'
import { assertPathSafelyInsideRoot } from '../path-safety.ts'

export type OfficeFormat = 'docx' | 'xlsx' | 'pptx' | 'pdf'

export const DEFAULT_MAX_CHARS = 24_000
export const MIN_MAX_CHARS = 500
export const MAX_ALLOWED_CHARS = 120_000
export const MAX_OFFICE_FILE_BYTES = 64 * 1024 * 1024

export interface OfficeExtractInput {
  sandboxDir: string
  filePath: string
  format?: OfficeFormat
  outlineOnly?: boolean
  maxChars?: number
  // DOCX options
  startIndex?: number
  limit?: number
  maxTableRows?: number
  includeComments?: boolean
  includeHeadersFooters?: boolean
  // XLSX options
  sheets?: string[]
  rowStart?: number
  rowLimit?: number
  maxCols?: number
  includeFormulas?: boolean
  // PPTX options
  slideStart?: number
  slideEnd?: number
  // PDF options
  pageStart?: number
  pageEnd?: number
}

export interface CharBudget {
  readonly maxChars: number
  usedChars: number
  truncated: boolean
  remaining(): number
  canFit(chars: number): boolean
  consume(text: string): { text: string; truncatedHere: boolean }
  account(chars: number): boolean
}

export function clampMaxChars(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_MAX_CHARS
  return Math.max(MIN_MAX_CHARS, Math.min(MAX_ALLOWED_CHARS, Math.floor(raw)))
}

/** Safe Unicode slice that never splits a UTF-16 surrogate pair. */
export function safeSliceUnicode(str: string, maxLen: number): string {
  if (maxLen <= 0) return ''
  if (str.length <= maxLen) return str
  let end = maxLen
  const code = str.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return str.slice(0, end)
}

export function createCharBudget(maxChars?: number): CharBudget {
  const limit = clampMaxChars(maxChars)
  const budget: CharBudget = {
    maxChars: limit,
    usedChars: 0,
    truncated: false,
    remaining() {
      return Math.max(0, limit - budget.usedChars)
    },
    canFit(chars: number) {
      return budget.usedChars + chars <= limit
    },
    consume(text: string) {
      const rem = budget.remaining()
      if (text.length <= rem) {
        budget.usedChars += text.length
        return { text, truncatedHere: false }
      }
      budget.truncated = true
      if (rem <= 0) return { text: '', truncatedHere: true }
      const sliced = safeSliceUnicode(text, rem)
      budget.usedChars += sliced.length
      return { text: sliced, truncatedHere: true }
    },
    account(chars: number) {
      if (chars <= 0) return true
      if (budget.usedChars + chars <= limit) {
        budget.usedChars += chars
        return true
      }
      budget.usedChars = limit
      budget.truncated = true
      return false
    },
  }
  return budget
}

export function detectOfficeFormat(filePath: string, explicit?: OfficeFormat): OfficeFormat {
  if (explicit) return explicit
  const ext = path.extname(filePath).toLowerCase().replace(/^\./, '')
  if (ext === 'docx' || ext === 'xlsx' || ext === 'pptx' || ext === 'pdf') return ext
  throw new Error(
    `Unsupported or unrecognized office file extension for "${filePath}". Expected .docx, .xlsx, .pptx, or .pdf (or pass explicit format).`,
  )
}

export async function resolveSandboxOfficeFile(
  sandboxDir: string,
  filePath: string,
): Promise<{ absPath: string; relPath: string }> {
  const trimmed = String(filePath ?? '').trim()
  if (!trimmed || trimmed.includes('\0')) {
    throw new Error(`Invalid filePath: ${JSON.stringify(filePath)}`)
  }
  const absPath = path.resolve(sandboxDir, trimmed)
  await assertPathSafelyInsideRoot(sandboxDir, absPath)
  const relPath = path.relative(path.resolve(sandboxDir), absPath).replace(/\\/g, '/')
  return { absPath, relPath }
}

export function resolveZipTarget(baseDir: string, target: string): string {
  const cleaned = target.replace(/\\/g, '/')
  if (cleaned.startsWith('/')) return cleaned.replace(/^\/+/, '')
  return posixPath.normalize(posixPath.join(baseDir, cleaned))
}

export function buildEntryMap(entries: readonly ZipEntry[]): Map<string, Buffer> {
  const map = new Map<string, Buffer>()
  for (const e of entries) map.set(e.name, e.data)
  return map
}

export function colToIndex(col: string): number {
  let val = 0
  for (const ch of col.toUpperCase()) {
    const code = ch.charCodeAt(0)
    if (code >= 65 && code <= 90) val = val * 26 + (code - 64)
  }
  return val
}

export function indexToCol(idx: number): string {
  const chars: string[] = []
  let n = idx
  while (n > 0) {
    const rem = (n - 1) % 26
    n = Math.floor((n - 1) / 26)
    chars.push(String.fromCharCode(65 + rem))
  }
  return chars.reverse().join('')
}

/** Extract WordprocessingML / DrawingML inline text from a paragraph-like element. */
export function extractParagraphXmlText(
  el: XmlElement,
  opts?: { skipDeleted?: boolean },
): string {
  const skipDeleted = opts?.skipDeleted ?? true
  const parts: string[] = []

  const visit = (node: XmlElement): void => {
    const local = xmlLocalName(node.name)
    if (skipDeleted && (local === 'del' || local === 'delText')) return
    if (local === 't') {
      parts.push(getElementText(node))
      return
    }
    if (local === 'tab') {
      parts.push('\t')
      return
    }
    if (local === 'br' || local === 'cr') {
      parts.push('\n')
      return
    }
    for (const ch of node.children) {
      if (ch.kind === 'element') visit(ch)
    }
  }

  visit(el)
  return parts.join('')
}

export function countWords(text: string): number {
  const trimmed = text.trim()
  if (!trimmed) return 0
  // Count CJK characters individually and Latin/number tokens as words.
  const cjk = (trimmed.match(/[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g) ?? []).length
  const nonCjk = trimmed
    .replace(/[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g, ' ')
    .split(/\s+/)
    .filter(Boolean).length
  return cjk + nonCjk
}
