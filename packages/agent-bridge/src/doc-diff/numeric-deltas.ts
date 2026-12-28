// Critical numeric, monetary, date, duration, and percentage delta extractor
// for Cross-Version Document Diff (`container_doc_diff`).
// Pure deterministic 0-token extractor with zero external dependencies.

export type NumericDeltaKind = 'currency' | 'percent' | 'date' | 'duration' | 'number'

export interface NumericDelta {
  location: string
  contextLabel: string
  before: string | null
  after: string | null
  kind: NumericDeltaKind
}

export interface ExtractedNumericToken {
  raw: string
  normalized: string
  kind: NumericDeltaKind
  contextLabel: string
  start: number
  end: number
}

const TOKEN_PATTERNS: ReadonlyArray<{ kind: NumericDeltaKind; regex: RegExp }> = [
  // Dates first so YYYY-MM-DD / YYYY年M月D日 are never split into plain numbers
  {
    kind: 'date',
    regex:
      /(?:\d{4}年\d{1,2}月(?:\d{1,2}[日号])?|\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b|\b\d{4}[-/.]\d{1,2}\b)/g,
  },
  // Currency (Chinese + Western prefixes/suffixes)
  {
    kind: 'currency',
    regex:
      /(?:(?:RMB|USD|CNY|EUR|HKD|¥|￥|\$)\s*\d+(?:,\d{3})*(?:\.\d+)?(?:\s*(?:万元|亿元|万|亿|元|k|K|M|B))?|\d+(?:,\d{3})*(?:\.\d+)?\s*(?:万元|亿元|人民币元|美元|欧元|港币|元))/g,
  },
  // Percentages
  {
    kind: 'percent',
    regex: /\d+(?:,\d{3})*(?:\.\d+)?\s*%/g,
  },
  // Durations & SLAs
  {
    kind: 'duration',
    regex:
      /(?:\d+\s*[×xX*]\s*\d+\s*(?:小时|h)|(?:\d+(?:,\d{3})*(?:\.\d+)?)\s*(?:个?工作日|自然日|天|个月|月|年|小时|分钟|秒|周|days?|months?|years?|hours?|hrs?|mins?|ms|s))/gi,
  },
  // Quantified numbers (headcount, hardware, capacity, counts)
  {
    kind: 'number',
    regex:
      /\d+(?:,\d{3})*(?:\.\d+)?\s*(?:人次?|名|台|套|个|项|家|座|辆|条|次|份|页|万|亿|GB|TB|MB|KB|Mbps|Gbps|核|vCPU)/g,
  },
]

const UNIT_DURATION_TAIL_RE =
  /^(?:\d+\s*[×xX*]\s*\d+\s*(?:小时|h)|\d+(?:,\d{3})*(?:\.\d+)?\s*(?:个?工作日|自然日|天|个月|月|年|小时|分钟|秒|周|days?|months?|years?|hours?|hrs?|mins?|ms|s))$/i

export function normalizeMetricValue(raw: string): string {
  return raw
    .replace(/￥/g, '¥')
    .replace(/,/g, '')
    .replace(/\s+/g, '')
    .replace(/人民币元/g, '元')
    .trim()
}

function deriveContextLabel(text: string, start: number, fallback: string): string {
  const before = text.slice(Math.max(0, start - 32), start)
  // Prefer explicit label before colon/equals/verb
  const explicit = before.match(
    /([\u4e00-\u9fffA-Za-z][\u4e00-\u9fffA-Za-z0-9_/\-（）()]{0,18})\s*[:：=为是达约至共不超过至少]\s*$/,
  )
  if (explicit?.[1]) {
    return explicit[1].trim()
  }
  // Otherwise take trailing phrase after punctuation or pipe
  const tail = before
    .replace(/^.*[,，。;；|｜\n\r、()（）【】[\]]\s*/, '')
    .replace(/[*_`#>-]+/g, '')
    .trim()
  if (tail.length >= 2 && tail.length <= 24) {
    return tail
  }
  if (tail.length > 24) {
    return tail.slice(-20).trim()
  }
  return fallback
}

export function extractNumericTokens(text: string, fallbackLabel = '指标'): ExtractedNumericToken[] {
  const occupied: Array<[number, number]> = []
  const tokens: ExtractedNumericToken[] = []

  const overlaps = (s: number, e: number): boolean =>
    occupied.some(([os, oe]) => s < oe && e > os)

  for (const { kind, regex } of TOKEN_PATTERNS) {
    regex.lastIndex = 0
    for (const m of text.matchAll(regex)) {
      const raw = m[0]?.trim()
      if (!raw || m.index === undefined) continue
      // Guard English duration false positives when embedded inside alphanumeric words
      if (kind === 'duration' && !UNIT_DURATION_TAIL_RE.test(raw)) continue
      const start = m.index
      const end = start + m[0]!.length
      if (kind === 'duration' && /[A-Za-z0-9]/.test(text[end] ?? '')) continue
      if (overlaps(start, end)) continue
      occupied.push([start, end])
      tokens.push({
        raw,
        normalized: normalizeMetricValue(raw),
        kind,
        contextLabel: deriveContextLabel(text, start, fallbackLabel),
        start,
        end,
      })
    }
  }

  tokens.sort((a, b) => a.start - b.start)
  return tokens
}

/** Classify a standalone cell value (e.g. from XLSX or Markdown table). */
export function classifyStandaloneValue(raw: string): NumericDeltaKind | null {
  const trimmed = raw.trim()
  if (!trimmed || !/\d/.test(trimmed)) return null
  const tokens = extractNumericTokens(trimmed)
  if (tokens.length > 0) return tokens[0]!.kind
  if (/^-?\d+(?:,\d{3})*(?:\.\d+)?$/.test(trimmed)) return 'number'
  return null
}

/**
 * Compare numeric/monetary/date/duration/percent tokens between two versions of a text unit
 * (section, paragraph, or table cell) and emit only changed deltas.
 */
export function extractNumericDeltasFromPair(
  location: string,
  beforeText: string,
  afterText: string,
  fallbackLabel = '指标',
  maxDeltas = 50,
): NumericDelta[] {
  if (beforeText === afterText) return []

  const beforeTokens = extractNumericTokens(beforeText, fallbackLabel)
  const afterTokens = extractNumericTokens(afterText, fallbackLabel)
  const deltas: NumericDelta[] = []

  // Fast path: standalone numeric cell (e.g. XLSX raw numbers like "480" -> "520")
  if (beforeTokens.length === 0 && afterTokens.length === 0) {
    const bKind = classifyStandaloneValue(beforeText)
    const aKind = classifyStandaloneValue(afterText)
    const kind = aKind ?? bKind
    if (kind && normalizeMetricValue(beforeText) !== normalizeMetricValue(afterText)) {
      deltas.push({
        location,
        contextLabel: fallbackLabel,
        before: beforeText.trim() || null,
        after: afterText.trim() || null,
        kind,
      })
    }
    return deltas
  }

  const usedAfter = new Set<number>()

  // Pass 1: match by (kind, contextLabel)
  for (const bt of beforeTokens) {
    if (deltas.length >= maxDeltas) break
    let matchedIdx = -1
    for (let j = 0; j < afterTokens.length; j += 1) {
      if (usedAfter.has(j)) continue
      const at = afterTokens[j]!
      if (at.kind === bt.kind && at.contextLabel === bt.contextLabel) {
        matchedIdx = j
        break
      }
    }
    // Pass 2 fallback: same kind in order if contextLabel slightly changed
    if (matchedIdx === -1) {
      for (let j = 0; j < afterTokens.length; j += 1) {
        if (usedAfter.has(j)) continue
        const at = afterTokens[j]!
        if (at.kind === bt.kind) {
          matchedIdx = j
          break
        }
      }
    }

    if (matchedIdx !== -1) {
      usedAfter.add(matchedIdx)
      const at = afterTokens[matchedIdx]!
      if (bt.normalized !== at.normalized) {
        deltas.push({
          location,
          contextLabel: at.contextLabel || bt.contextLabel || fallbackLabel,
          before: bt.raw,
          after: at.raw,
          kind: bt.kind,
        })
      }
    } else {
      deltas.push({
        location,
        contextLabel: bt.contextLabel || fallbackLabel,
        before: bt.raw,
        after: null,
        kind: bt.kind,
      })
    }
  }

  // Remaining unmatched after-tokens are newly introduced metrics
  for (let j = 0; j < afterTokens.length; j += 1) {
    if (deltas.length >= maxDeltas) break
    if (usedAfter.has(j)) continue
    const at = afterTokens[j]!
    deltas.push({
      location,
      contextLabel: at.contextLabel || fallbackLabel,
      before: null,
      after: at.raw,
      kind: at.kind,
    })
  }

  return deltas
}
