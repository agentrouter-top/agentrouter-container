// Shared text normalization, filler-stripping, n-gram similarity, leak regexes, and prose utilities.
import type { CandidateDocument } from './types.ts'

export const FENCE_LINE_RE = /^\s*(```|~~~)/
export const HEADING_LINE_RE = /^\s*(#{1,6})\s+(.+?)\s*#*$/

export const RAW_MARKUP_LEAK_RE =
  /(?:<!--[\s\S]*?-->|<br\s*\/?>|<\/?(?:div|span|p|font|b|i|u|table|tr|td|th)\b[^>]*>|\[!(?:WARNING|NOTE|TIP|CAUTION|IMPORTANT)\])/gi

export const CN_PLACEHOLDER_RE =
  /(?:\{\{[^}\r\n]{1,80}\}\}|(?<![A-Za-z0-9_])(?:TODO|TBD|FIXME|XXX)(?![A-Za-z0-9_])|XX+(?:万元|亿元|元|%|天|小时|分钟|个)?|[\[\【]\s*待(?:替换|确认|完善|核实|补充|填写|定)(?:[：:][^\]】\r\n]{1,120})?\s*[\]\】]|待补充|待确认|待完善|待填写|待核实|待替换|待定|某某(?:公司|集团|单位|项目))/g

export const RECONCILIATION_MARKER_RE =
  /(?:旧版|原口径|已废止|已作废|原草案|修订前|变更前|原约定|原计划|原方案|不再适用|已替换|替代前|调整前|核对口径|冲突核对|口径对齐|纠偏说明|废止说明|覆盖旧|替代原|由[^，。；\n]{1,20}(?:调整为|变更为|收紧至|修订为|更新为|改为|降为|升为))/

export const FILLER_CONNECTORS: readonly string[] = [
  '与此同时', '值得注意的是', '需要说明的是', '总体而言', '综上所述', '在此基础上',
  '具体来说', '进一步地', '换言之', '此外', '另外', '同时', '基于此', '因此', '从而',
  '并且', '以及', '我们认为', '本方案中', '本项目中', '本方案将', '本项目将',
  '系统将', '平台将', '项目组将', '团队将',
]

export interface ProseParagraph {
  file: string
  line: number
  text: string
  cjkCount: number
  normText: string
  strippedText: string
}

export function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val))
}

export function round2(val: number): number {
  return Math.round(val * 100) / 100
}

export function makeSnippet(text: string, maxLen = 96): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length <= maxLen ? compact : `${compact.slice(0, maxLen - 1)}…`
}

export function countCjkChars(text: string): number {
  return (text.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) ?? []).length
}

export function stripInlineMarkdown(text: string): string {
  return text.replace(/\*\*|__|~~|`/g, '')
}

export function isReconciliationLine(line: string): boolean {
  return RECONCILIATION_MARKER_RE.test(line)
}

export function splitLines(content: string): string[] {
  return content.replace(/\r\n/g, '\n').split('\n')
}

export function assembleCandidateMarkdown(documents: readonly CandidateDocument[]): string {
  return documents.map((d) => d.content.trim()).filter(Boolean).join('\n\n')
}

export function isPipeLikeRow(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed) return false
  return (trimmed.match(/\|/g) ?? []).length >= 2
}

export function stripFillerConnectors(text: string): string {
  let clean = text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s*(?:[-*+]|\d+[.)、])\s*/gm, '')
    .replace(/[*_`~>#|]/g, ' ')
  for (const filler of FILLER_CONNECTORS) {
    clean = clean.split(filler).join('')
  }
  const tokens = clean.match(/[\u4e00-\u9fffA-Za-z0-9]+/g)
  return tokens ? tokens.join('').toLowerCase() : ''
}

export function buildCharNgrams(norm: string, n = 3): Set<string> {
  const out = new Set<string>()
  if (norm.length < n) {
    if (norm.length > 0) out.add(norm)
    return out
  }
  for (let i = 0; i <= norm.length - n; i += 1) {
    out.add(norm.slice(i, i + n))
  }
  return out
}

export function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let inter = 0
  for (const item of a) {
    if (b.has(item)) inter += 1
  }
  return inter / (a.size + b.size - inter)
}

export function extractProseParagraphs(docs: readonly CandidateDocument[]): ProseParagraph[] {
  const out: ProseParagraph[] = []
  for (const doc of docs) {
    const lines = splitLines(doc.content)
    let inFence = false
    let buf: Array<{ line: number; text: string }> = []
    const flush = (): void => {
      if (buf.length === 0) return
      const joined = buf.map((b) => b.text).join(' ').trim()
      if (joined) {
        const normTokens = joined
          .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
          .match(/[\u4e00-\u9fffA-Za-z0-9]+/g)
        const normText = normTokens ? normTokens.join('').toLowerCase() : ''
        out.push({
          file: doc.label,
          line: buf[0]!.line,
          text: joined,
          cjkCount: countCjkChars(joined),
          normText,
          strippedText: stripFillerConnectors(joined),
        })
      }
      buf = []
    }
    for (let i = 0; i < lines.length; i += 1) {
      const raw = lines[i]!
      if (FENCE_LINE_RE.test(raw)) {
        flush()
        inFence = !inFence
        continue
      }
      if (inFence) continue
      const trimmed = raw.trim()
      if (!trimmed || HEADING_LINE_RE.test(raw) || isPipeLikeRow(raw) || /^[-*_]{3,}\s*$/.test(trimmed)) {
        flush()
        continue
      }
      if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(raw)) {
        flush()
        buf.push({ line: i + 1, text: trimmed })
        flush()
        continue
      }
      buf.push({ line: i + 1, text: trimmed })
    }
    flush()
  }
  return out
}

export function normalizeForRoundTrip(markdown: string): string {
  const cleaned = markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/g, ' ')
    .replace(/\[![A-Z]+\]/g, ' ')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/gm, ' ')
    .replace(/[*_`~>|]/g, ' ')
  const matches = cleaned.match(/[\u4e00-\u9fffA-Za-z0-9]+/g)
  return matches ? matches.join('').toLowerCase() : ''
}
