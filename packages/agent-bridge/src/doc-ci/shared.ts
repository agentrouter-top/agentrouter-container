// Shared constants, internal target representation, and text normalization helpers
// for the Layer 4 Document CI Engine (`doc-ci/`).

export const FENCE_RE = /^\s*(```|~~~)/
export const HEADING_RE = /^\s*(#{1,6})\s+(.*)$/
export const DEFAULT_PLACEHOLDER_RE =
  /(?:\{\{[^}\r\n]{1,80}\}\}|(?<![A-Za-z0-9_])(?:TODO|TBD|FIXME|XXX)(?![A-Za-z0-9_])|\[待补充\]|【待补充】|\[TBD\])/g
export const NORM_KEEP_RE = /[\u4e00-\u9fffA-Za-z0-9]+/g
export const MD_LINK_RE = /\[([^\]]+)\]\([^)]+\)/g
export const NUMERIC_ASSERTION_RE =
  /([\u4e00-\u9fffA-Za-z][A-Za-z0-9_\-\u4e00-\u9fff]{1,24})\s*[:：=为是]\s*(\d+(?:,\d{3})*(?:\.\d+)?\s*(?:万元|亿元|元|%|个|台|套|项|天|小时|ms|s|GB|TB|MB|Mbps|Gbps|年|月|人)?)/g

export const CHECKABLE_EXTENSIONS = new Set(['.md', '.markdown', '.txt'])
export const MAX_CI_FILES = 200
export const MAX_CI_FILE_BYTES = 2 * 1024 * 1024

export interface LoadedTargetFile {
  label: string
  content: string
  lines: string[]
}

export function makeSnippet(text: string, maxLen = 96): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length <= maxLen ? compact : `${compact.slice(0, maxLen - 1)}…`
}

export function normalizeBlockText(text: string): string {
  const matches = text.replace(MD_LINK_RE, '$1').match(NORM_KEEP_RE)
  return matches ? matches.join('').toLowerCase() : ''
}

export function charNgrams(norm: string, n: number): Set<string> {
  const out = new Set<string>()
  for (let i = 0; i <= norm.length - n; i += 1) {
    out.add(norm.slice(i, i + n))
  }
  return out
}

export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let inter = 0
  for (const item of a) if (b.has(item)) inter += 1
  return inter / (a.size + b.size - inter)
}

export function normalizeNumericValue(raw: string): string {
  return raw.replace(/,/g, '').replace(/\s+/g, '').trim()
}
