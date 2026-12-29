// Pure semantic chunker & natural human pacing helper for outbound WeChat iLink replies (#1707).
// Splits long replies at natural boundaries (paragraph > line/list > sentence > clause > safe codepoint)
// while strictly protecting URLs, numbers, and multi-codepoint emoji clusters from mid-token slicing.

export const DEFAULT_WECHAT_CHUNK_SHORT_MAX = 240
export const DEFAULT_WECHAT_CHUNK_TARGET_MIN = 140
export const DEFAULT_WECHAT_CHUNK_TARGET_MAX = 240
export const DEFAULT_WECHAT_CHUNK_SOFT_MAX = 280
export const DEFAULT_WECHAT_CHUNK_MAX_BUBBLES = 6
export const DEFAULT_WECHAT_CHUNK_DELAY_MIN_MS = 700
export const DEFAULT_WECHAT_CHUNK_DELAY_MAX_MS = 1_100
export const MAX_WECHAT_CHUNK_DELAY_MS = 5_000

export interface WechatTextChunkOptions {
  enabled?: boolean
  shortPassThroughMaxChars?: number
  targetMinChars?: number
  targetMaxChars?: number
  softMaxChars?: number
  maxBubbles?: number
}

interface Span { start: number; end: number }

const URL_RE = /https?:\/\/[^\s<>"'）)】》]+/gi
const NUMBER_RE = /\d+(?:[.,:/-]\d+)*(?:%|万|亿|元|天|小时|分钟)?/g
const SENTENCE_END_CHARS = new Set(['。', '！', '？', '!', '?', '；', ';'])
const CLOSING_PUNCT = new Set(['”', '’', '」', '』', '）', ')', '】', '》', '"', "'"])
const CLAUSE_CHARS = new Set(['，', ',', '、', '：', ':'])
const COMBINING_MARK_RE = /\p{M}/u

function isEmojiClusterJoiner(ch: string): boolean {
  const cp = ch.codePointAt(0) ?? 0
  return cp === 0x200d || cp === 0xfe0f || cp === 0xfe0e || (cp >= 0x1f3fb && cp <= 0x1f3ff) || COMBINING_MARK_RE.test(ch)
}

function buildCodepointIndex(text: string): { cps: string[]; u16ToCp: Map<number, number> } {
  const cps = Array.from(text)
  const u16ToCp = new Map<number, number>()
  let u16 = 0
  for (let i = 0; i < cps.length; i += 1) {
    u16ToCp.set(u16, i)
    u16 += cps[i]!.length
  }
  u16ToCp.set(u16, cps.length)
  return { cps, u16ToCp }
}

function findProtectedSpans(text: string, u16ToCp: Map<number, number>): Span[] {
  const spans: Span[] = []
  for (const re of [URL_RE, NUMBER_RE]) {
    re.lastIndex = 0
    for (const m of text.matchAll(re)) {
      if (m.index === undefined || m[0].length === 0) continue
      const start = u16ToCp.get(m.index)
      const end = u16ToCp.get(m.index + m[0].length)
      if (start !== undefined && end !== undefined && end > start) spans.push({ start, end })
    }
  }
  return spans
}

function isCutAllowed(cut: number, cps: readonly string[], spans: readonly Span[]): boolean {
  if (cut <= 0 || cut >= cps.length) return false
  for (const s of spans) if (s.start < cut && cut < s.end) return false
  return cps[cut - 1] !== '\u200d' && !isEmojiClusterJoiner(cps[cut]!)
}

function advanceClosingPunct(idx: number, cps: readonly string[], maxIdx: number): number {
  let cur = idx
  while (cur < cps.length && cur <= maxIdx && CLOSING_PUNCT.has(cps[cur]!)) cur += 1
  return cur
}

function findBestCutInRange(cps: readonly string[], spans: readonly Span[], minCut: number, maxCut: number, hardCeiling: number): number | null {
  const hi = Math.min(maxCut, cps.length - 1)
  const lo = Math.max(1, minCut)
  if (hi < lo) return null
  // Priority 1: Single newline / list item boundary
  for (let i = hi; i >= lo; i -= 1) if (cps[i - 1] === '\n' && isCutAllowed(i, cps, spans)) return i
  // Priority 2: Sentence end (`。！？!?;；` or ASCII `.` followed by whitespace)
  for (let i = hi; i >= lo; i -= 1) {
    const ch = cps[i - 1]!
    if (SENTENCE_END_CHARS.has(ch) || (ch === '.' && (cps[i] === ' ' || cps[i] === '\n' || cps[i] === '\t'))) {
      const cut = advanceClosingPunct(i, cps, hardCeiling)
      if (cut < cps.length && isCutAllowed(cut, cps, spans)) return cut
    }
  }
  // Priority 3: Clause separator (`，,、：:`)
  for (let i = hi; i >= lo; i -= 1) if (CLAUSE_CHARS.has(cps[i - 1]!) && isCutAllowed(i, cps, spans)) return i
  // Priority 4: Whitespace
  for (let i = hi; i >= lo; i -= 1) if ((cps[i - 1] === ' ' || cps[i - 1] === '\t') && isCutAllowed(i, cps, spans)) return i
  return null
}

function splitSingleParagraph(paragraph: string, targetMin: number, targetMax: number, softMax: number): string[] {
  const out: string[] = []
  let rest = paragraph.trim()
  while (rest.length > 0) {
    const { cps, u16ToCp } = buildCodepointIndex(rest)
    if (cps.length <= softMax) { out.push(rest); break }
    const spans = findProtectedSpans(rest, u16ToCp)
    const minPreferred = Math.max(40, Math.min(targetMin, Math.floor(targetMax * 0.55)))
    let cut =
      findBestCutInRange(cps, spans, minPreferred, targetMax, softMax) ??
      findBestCutInRange(cps, spans, minPreferred, softMax, softMax) ??
      findBestCutInRange(cps, spans, 1, softMax, softMax)
    if (cut === null) {
      for (let i = Math.min(softMax, cps.length - 1); i >= 1; i -= 1) {
        if (isCutAllowed(i, cps, spans)) { cut = i; break }
      }
    }
    if (cut === null) {
      const crossing = spans.find((s) => s.start < softMax && s.end >= softMax)
      cut = crossing && crossing.end < cps.length ? crossing.end : cps.length
    }
    const head = cps.slice(0, cut).join('').trim()
    const tail = cps.slice(cut).join('').trim()
    if (head) out.push(head)
    if (!tail || tail === rest) { if (tail && !head) out.push(tail); break }
    rest = tail
  }
  return out
}

function isLinkBlock(bubble: string): boolean {
  return bubble.startsWith('相关成果链接') || /^https?:\/\/\S+$/i.test(bubble.trim())
}

function capBubblesGracefully(bubbles: string[], maxBubbles: number): string[] {
  if (bubbles.length <= maxBubbles) return bubbles
  const result = [...bubbles]
  while (result.length > maxBubbles) {
    const preserveLast = result.length > 2 && isLinkBlock(result[result.length - 1]!)
    const maxPairIdx = preserveLast ? result.length - 3 : result.length - 2
    let bestIdx = 0
    let bestScore = Number.POSITIVE_INFINITY
    for (let i = 0; i <= maxPairIdx; i += 1) {
      const score = Array.from(result[i]!).length + Array.from(result[i + 1]!).length
      if (score < bestScore) { bestScore = score; bestIdx = i }
    }
    result.splice(bestIdx, 2, `${result[bestIdx]!}\n\n${result[bestIdx + 1]!}`)
  }
  return result
}

export function splitWechatOutboundText(rawText: string, options: WechatTextChunkOptions = {}): string[] {
  const normalized = rawText.replace(/\r\n?/g, '\n').trim()
  if (!normalized) return []
  if (options.enabled === false) return [normalized]

  const shortMax = Math.max(40, Math.floor(options.shortPassThroughMaxChars ?? DEFAULT_WECHAT_CHUNK_SHORT_MAX))
  const targetMax = Math.max(60, Math.floor(options.targetMaxChars ?? DEFAULT_WECHAT_CHUNK_TARGET_MAX))
  const targetMin = Math.max(40, Math.min(targetMax, Math.floor(options.targetMinChars ?? DEFAULT_WECHAT_CHUNK_TARGET_MIN)))
  const softMax = Math.max(targetMax, Math.floor(options.softMaxChars ?? DEFAULT_WECHAT_CHUNK_SOFT_MAX))
  const maxBubbles = Math.max(1, Math.floor(options.maxBubbles ?? DEFAULT_WECHAT_CHUNK_MAX_BUBBLES))
  if (Array.from(normalized).length <= shortMax || maxBubbles === 1) return [normalized]

  const paragraphs = normalized.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean)
  const units: string[] = []
  for (const para of paragraphs) units.push(...splitSingleParagraph(para, targetMin, targetMax, softMax))

  const packed: string[] = []
  const orphanIntroThreshold = Math.min(100, targetMin)
  for (const unit of units) {
    const prev = packed[packed.length - 1]
    if (!prev) { packed.push(unit); continue }
    const prevLen = Array.from(prev).length
    const mergedLen = prevLen + 2 + Array.from(unit).length
    if (mergedLen <= targetMax || (prevLen < orphanIntroThreshold && mergedLen <= softMax)) {
      packed[packed.length - 1] = `${prev}\n\n${unit}`
    } else {
      packed.push(unit)
    }
  }
  return capBubblesGracefully(packed, maxBubbles)
}

export function resolveWechatChunkDelayMs(options: {
  fixedDelayMs?: number | null
  env?: Record<string, string | undefined>
  randomFn?: () => number
} = {}): number {
  if (typeof options.fixedDelayMs === 'number' && Number.isFinite(options.fixedDelayMs) && options.fixedDelayMs >= 0) {
    return Math.min(MAX_WECHAT_CHUNK_DELAY_MS, Math.floor(options.fixedDelayMs))
  }
  const env = options.env ?? process.env
  const rawEnv = env?.WECHAT_REPLY_CHUNK_DELAY_MS?.trim()
  if (rawEnv !== undefined && rawEnv.length > 0) {
    const parsed = Number(rawEnv)
    if (Number.isFinite(parsed) && parsed >= 0) return Math.min(MAX_WECHAT_CHUNK_DELAY_MS, Math.floor(parsed))
  }
  if (env?.VITEST === 'true' || env?.NODE_ENV === 'test') return 0
  const r = Math.min(0.999999, Math.max(0, (options.randomFn ?? Math.random)()))
  return DEFAULT_WECHAT_CHUNK_DELAY_MIN_MS + Math.floor(r * (DEFAULT_WECHAT_CHUNK_DELAY_MAX_MS - DEFAULT_WECHAT_CHUNK_DELAY_MIN_MS + 1))
}
