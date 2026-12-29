// Fence-aware A4 Markdown Preprocessing (UTF-8 BOM & HTML Comment Stripping, Explicit Pagebreaks),
// GFM Alert Callout Detection, Inline Code-Span Splitting, and Proportional Table Column Sizing.

export const A4_COMPACT_BREAKPOINT_PX = 1340
export const A4_COMPACT_MARGIN_RESERVE_PX = 176 // 140px margin col + 12px gap + 24px desk pad
export const A4_COMPACT_DESK_PAD_PX = 24
export const A4_PAGE_GAP_PX = 22
export const A4_CONTENT_WIDTH_PX = 662 // 794px - 66px*2 horizontal padding
export const A4_CONTENT_BUDGET_PX = 890 // Safe usable vertical content height inside 1123px A4

const EXPLICIT_PAGEBREAK_LINE_RE = /^[ \t]*(?:<!--\s*pagebreak\s*-->|---pagebreak---)[ \t]*$/i
const EXPLICIT_PAGEBREAK_INLINE_RE = /<!--\s*pagebreak\s*-->/gi
const HTML_BR_RE = /<br\s*\/?>/gi
const GFM_ALERT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\s+([\s\S]*))?$/i

export const GFM_ALERT_META = Object.freeze({
  NOTE: Object.freeze({ tone: 'note', badge: '提示', accent: '#2563EB', bg: '#F1F5FD' }),
  TIP: Object.freeze({ tone: 'tip', badge: '建议', accent: '#0F766E', bg: '#F0FAF7' }),
  IMPORTANT: Object.freeze({ tone: 'important', badge: '重要', accent: '#4F46E5', bg: '#F4F3FE' }),
  WARNING: Object.freeze({ tone: 'warning', badge: '注意', accent: '#B45309', bg: '#FEF9EC' }),
  CAUTION: Object.freeze({ tone: 'caution', badge: '警示', accent: '#B91C1C', bg: '#FEF2F2' }),
})

const NARROW_COL_HEADER_RE =
  /^(?:序号|编号|ID|条款号|评分条款编号|自评得分|得分|分值|人数|数量|单位|版本|状态|复核状态|合规状态|优先级|等级|密级|是否|序号\/编号)$/i
const MEDIUM_COL_HEADER_RE =
  /偏离状态|响应时限|到场时限|恢复目标|频次|时间周期|周期|权属|验收阶段|评审维度|章节定位|佐证材料|责任主体|责任归口|整改期限|完成时限|责任人|模块|分类|类别|阶段|时限/
const WIDE_COL_HEADER_RE =
  /招标文件要求|投标文件响应|招标评分细则摘要|我方响应方案要点|偏离说明|核心职责|核心技术规格|验收与观察期|应急处置|核验依据|证据底稿|问题描述|整改措施|整改建议|具体内容|检查项|详细说明|风险描述|补填说明|缺口说明|诊断结论/

/**
 * Splits text by inline backtick code spans so regex transforms (HTML comments, `<br>`)
 * NEVER touch literal code inside `` `...` `` spans.
 */
export function splitOutsideInlineCode(text) {
  const src = String(text || '')
  const parts = []
  let i = 0
  let plainStart = 0
  while (i < src.length) {
    if (src[i] === '`') {
      let tickLen = 1
      while (i + tickLen < src.length && src[i + tickLen] === '`') tickLen += 1
      const delim = '`'.repeat(tickLen)
      const closeIdx = src.indexOf(delim, i + tickLen)
      if (closeIdx !== -1) {
        if (i > plainStart) parts.push({ isCode: false, text: src.slice(plainStart, i) })
        parts.push({ isCode: true, text: src.slice(i, closeIdx + tickLen) })
        i = closeIdx + tickLen
        plainStart = i
        continue
      }
      i += tickLen
      continue
    }
    i += 1
  }
  if (plainStart < src.length) parts.push({ isCode: false, text: src.slice(plainStart) })
  return parts
}

function stripInlineHtmlComments(line) {
  if (!line.includes('<!--')) return line
  return splitOutsideInlineCode(line)
    .map((seg) => (seg.isCode ? seg.text : seg.text.replace(/<!--[\s\S]*?-->/g, '')))
    .join('')
}

/**
 * Fence-aware A4 markdown splitter:
 *   - Strips UTF-8 BOM and stray `<!-- ... -->` HTML comments outside fenced code blocks
 *   - Preserves intentional `<!-- pagebreak -->` / `---pagebreak---` page splits
 *   - Never alters or splits inside CommonMark backtick/tilde fenced code blocks
 */
export function splitExplicitMarkdownChunks(markdown) {
  const lines = String(markdown || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n')
  const chunks = []
  let current = []
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0
  let inHtmlComment = false

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]
    const trimmedStart = raw.trimStart()
    const leadingSpaces = raw.length - trimmedStart.length

    if (!inHtmlComment && leadingSpaces <= 3) {
      if (!inFence) {
        const mOpen = /^(`{3,}|~{3,})(.*)$/.exec(trimmedStart)
        if (mOpen && !(mOpen[1][0] === '`' && (mOpen[2] || '').includes('`'))) {
          inFence = true
          fenceChar = mOpen[1][0]
          fenceLen = mOpen[1].length
          current.push(raw)
          continue
        }
      } else {
        const closeRe = fenceChar === '`' ? /^(`{3,})\s*$/ : /^(~{3,})\s*$/
        const mClose = closeRe.exec(trimmedStart)
        if (mClose && mClose[1].length >= fenceLen) {
          inFence = false
          fenceChar = ''
          fenceLen = 0
        }
        current.push(raw)
        continue
      }
    }

    if (inFence) {
      current.push(raw)
      continue
    }

    if (inHtmlComment) {
      const endIdx = raw.indexOf('-->')
      if (endIdx === -1) continue
      inHtmlComment = false
      const after = stripInlineHtmlComments(raw.slice(endIdx + 3))
      if (after.trim()) current.push(after)
      continue
    }

    if (EXPLICIT_PAGEBREAK_LINE_RE.test(raw)) {
      chunks.push(current.join('\n'))
      current = []
      continue
    }

    if (EXPLICIT_PAGEBREAK_INLINE_RE.test(raw)) {
      EXPLICIT_PAGEBREAK_INLINE_RE.lastIndex = 0
      const segs = raw.split(EXPLICIT_PAGEBREAK_INLINE_RE)
      for (let s = 0; s < segs.length; s += 1) {
        const cleanedSeg = stripInlineHtmlComments(segs[s])
        if (cleanedSeg.trim()) current.push(cleanedSeg)
        if (s + 1 < segs.length) {
          chunks.push(current.join('\n'))
          current = []
        }
      }
      continue
    }

    const strippedSameLine = stripInlineHtmlComments(raw)
    const unclosedIdx = (() => {
      let idx = 0
      for (const seg of splitOutsideInlineCode(strippedSameLine)) {
        if (!seg.isCode) {
          const found = seg.text.indexOf('<!--')
          if (found !== -1) return idx + found
        }
        idx += seg.text.length
      }
      return -1
    })()

    if (unclosedIdx !== -1) {
      const before = strippedSameLine.slice(0, unclosedIdx)
      if (before.trim()) current.push(before)
      inHtmlComment = true
      continue
    }

    if (raw.includes('<!--') && strippedSameLine.trim() === '') continue
    current.push(strippedSameLine)
  }

  chunks.push(current.join('\n'))
  return chunks
}

export function parseGfmAlertCallout(text) {
  const m = GFM_ALERT_RE.exec(String(text || '').trim())
  if (!m) return null
  const kind = m[1].toUpperCase()
  const meta = GFM_ALERT_META[kind]
  if (!meta) return null
  return { kind, ...meta, body: String(m[2] || '').trim() }
}

export function stripInlineMarkdownForMeasure(raw) {
  return String(raw || '')
    .replace(HTML_BR_RE, ' ')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i, '')
    .replace(/\[([^\]\n]+)\]\([^)\n]+\)/g, '$1')
    .replace(/~~([^~\n]+)~~/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .trim()
}

export function visualTextLength(raw) {
  const clean = stripInlineMarkdownForMeasure(raw)
  let len = 0
  for (const ch of clean) len += ch.charCodeAt(0) > 127 ? 1.8 : 1
  return len
}

/**
 * Compute proportional `<colgroup>` column width percentages (summing to 100%)
 * using the same visual-length & semantic weighting proven in `server/docx-export.ts`.
 */
export function computeTableColumnPercents(headers = [], rows = []) {
  const safeHeaders = Array.isArray(headers) ? headers : []
  const safeRows = Array.isArray(rows) ? rows : []
  const colCount = Math.max(
    safeHeaders.length,
    safeRows.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0),
  )
  if (colCount <= 0) return []
  if (colCount === 1) return [100]

  const sampleRows = safeRows.slice(0, 20)
  const weights = []
  for (let c = 0; c < colCount; c += 1) {
    const header = stripInlineMarkdownForMeasure(safeHeaders[c] ?? '')
    const cellLens = sampleRows.map((r) => visualTextLength(Array.isArray(r) ? (r[c] ?? '') : ''))
    const avgLen = cellLens.length > 0 ? cellLens.reduce((a, b) => a + b, 0) / cellLens.length : visualTextLength(header)
    const maxLen = Math.max(visualTextLength(header), ...cellLens, 4)
    let weight = 1.6
    if (NARROW_COL_HEADER_RE.test(header) || maxLen <= 10) {
      weight = colCount >= 6 && maxLen <= 7 ? 0.8 : 1.0
    } else if (MEDIUM_COL_HEADER_RE.test(header) || avgLen <= 18) {
      weight = 1.45
    } else if (WIDE_COL_HEADER_RE.test(header) || avgLen >= 34) {
      weight = 2.85
    } else if (avgLen >= 22) {
      weight = 2.15
    }
    weights.push(weight)
  }

  const weightSum = weights.reduce((a, b) => a + b, 0) || colCount
  const minPct = Math.min(Math.floor(90 / colCount), colCount >= 7 ? 6 : colCount >= 5 ? 8 : 10)
  const maxPct = colCount <= 2 ? 68 : colCount === 3 ? 52 : 45
  const rawPcts = weights.map((w) =>
    Math.max(minPct, Math.min(maxPct, Math.round(((w / weightSum) * 100) * 10) / 10)),
  )

  let diffTenths = Math.round((100 - rawPcts.reduce((a, b) => a + b, 0)) * 10)
  const order = rawPcts.map((val, idx) => ({ val, idx })).sort((a, b) => b.val - a.val)
  let guard = 0
  while (diffTenths !== 0 && guard < 2000) {
    let changed = false
    for (const item of order) {
      if (diffTenths === 0) break
      const cur = rawPcts[item.idx]
      if (diffTenths > 0 && cur < maxPct) {
        rawPcts[item.idx] = Math.round((cur + 0.1) * 10) / 10
        diffTenths -= 1
        changed = true
      } else if (diffTenths < 0 && cur > minPct) {
        rawPcts[item.idx] = Math.round((cur - 0.1) * 10) / 10
        diffTenths += 1
        changed = true
      }
    }
    if (!changed) break
    guard += 1
  }
  if (diffTenths !== 0 && order.length > 0) {
    rawPcts[order[0].idx] = Math.round((rawPcts[order[0].idx] + diffTenths / 10) * 10) / 10
  }
  return rawPcts
}
