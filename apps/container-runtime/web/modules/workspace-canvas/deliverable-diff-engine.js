// Pure Client-Side Deliverable Diff & Numeric-Change Highlight Helpers.
// Zero DOM mutations, zero side effects; shared by V5 Deliverable Diff Drawer and Doc Canvas Diff.

const CURRENCY_PREFIX_RE = /^(?:¥|￥|RMB\s*|CNY\s*|\$|USD\s*|€|EUR\s*)/i
const AMOUNT_UNIT_SET = new Set([
  '元', '万元', '亿元', '千元', '美元', '万美元', '元/年', '元/月', '元/天', '元/人天',
])
const NUM_TOKEN_RE =
  /(?:¥|￥|RMB\s*|CNY\s*|\$|USD\s*|€)?(?<![A-Za-z0-9_vV])(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?:\s*(?:万元|亿元|千元|万美元|元\/人天|元\/年|元\/月|元\/天|元|美元|%|％|个百分点|工作日|自然日|人天|人月|人年|个月|小时|平方米|万㎡|㎡|天|日|月|年|倍|台|套|项|家|人|个|份|张|次|吨|km|GB|TB|MB))?/g

function isNoiseNumToken(text, matchStart, raw, afterNum) {
  const before = text.slice(0, matchStart)
  const after = text.slice(matchStart + raw.length)
  if (!afterNum && /^\s*(?:[-*]\s*)?$/.test(before) && /^[.)、\s]/.test(after)) return true
  if (!afterNum && (/^\s*#{1,6}\s+$/.test(before) || /\d\.$/.test(before) || /^\.\d/.test(after))) return true
  if (/[vV]$/.test(before)) return true
  if (!afterNum && (/-$/.test(before) || /^-\d{1,2}/.test(after))) return true
  if (afterNum === '年' && /^(19|20)\d{2}$/.test(raw.trim().replace(/年$/, '').trim())) return true
  return false
}

/**
 * Splits a text line into plain text and quantitative numeric/amount spans
 * so changed figures render with tabular-nums accent badges.
 */
export function tokenizeNumericHighlights(text) {
  const input = String(text ?? '')
  if (!input) return []
  const isTableRow = input.trim().startsWith('|') && input.includes('|')
  const out = []
  let lastIdx = 0
  NUM_TOKEN_RE.lastIndex = 0
  let m
  while ((m = NUM_TOKEN_RE.exec(input)) !== null) {
    const raw = m[0]
    const trimmed = raw.trim()
    const numPart = `${m[1]}${m[2] !== undefined ? `.${m[2]}` : ''}`
    const prefixMatch = trimmed.match(CURRENCY_PREFIX_RE)
    const afterNum = trimmed.replace(CURRENCY_PREFIX_RE, '').slice(numPart.length).trim()
    if (isNoiseNumToken(input, m.index, raw, afterNum)) continue
    if (!afterNum && !prefixMatch && !numPart.includes(',') && m[2] === undefined && !isTableRow) continue

    if (m.index > lastIdx) out.push({ type: 'text', value: input.slice(lastIdx, m.index) })
    out.push({ type: 'num', value: raw })
    lastIdx = m.index + raw.length
  }
  if (lastIdx < input.length) out.push({ type: 'text', value: input.slice(lastIdx) })
  return out
}

/**
 * Computes inline prefix/middle/suffix diff segments without splitting inside
 * numbers (`128.50`) or ASCII words.
 */
export function buildInlineWordDiffSegments(oldText, newText) {
  const a = String(oldText ?? '')
  const b = String(newText ?? '')
  if (a === b) return [{ type: 'eq', text: b }]

  let prefix = 0
  const maxPrefix = Math.min(a.length, b.length)
  while (prefix < maxPrefix && a[prefix] === b[prefix]) prefix += 1
  while (prefix > 0 && /[0-9A-Za-z._,]/.test(a[prefix - 1])) prefix -= 1

  let suffix = 0
  const maxSuffix = Math.min(a.length - prefix, b.length - prefix)
  while (suffix < maxSuffix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1
  while (suffix > 0 && /[0-9A-Za-z._,]/.test(a[a.length - suffix])) suffix -= 1

  const segments = []
  if (prefix > 0) segments.push({ type: 'eq', text: a.slice(0, prefix) })
  const delMid = a.slice(prefix, a.length - suffix)
  const addMid = b.slice(prefix, b.length - suffix)
  if (delMid) segments.push({ type: 'del', text: delMid })
  if (addMid) segments.push({ type: 'add', text: addMid })
  if (suffix > 0) segments.push({ type: 'eq', text: a.slice(a.length - suffix) })
  return segments
}

export function formatNumericDelta(item) {
  if (!item) return ''
  if (item.delta === null || item.delta === undefined || !Number.isFinite(Number(item.delta))) {
    return '已调整'
  }
  const deltaNum = Number(item.delta)
  if (deltaNum === 0) return '格式微调'
  const sign = deltaNum > 0 ? '+' : '−'
  const absDelta = Math.abs(deltaNum)
  const formattedAbs = Number.isInteger(absDelta)
    ? absDelta.toLocaleString('en-US')
    : absDelta.toLocaleString('en-US', { maximumFractionDigits: 2 })
  const unitPart = item.unit && !/^[¥￥$€]/.test(item.unit) ? ` ${item.unit}` : ''
  const prefixPart = item.unit && /^[¥￥$€]/.test(item.unit) ? item.unit : ''
  const pct =
    item.deltaPct !== null && item.deltaPct !== undefined && Number.isFinite(Number(item.deltaPct))
      ? ` (${Number(item.deltaPct) > 0 ? '+' : ''}${Number(item.deltaPct)}%)`
      : ''
  return `${sign}${prefixPart}${formattedAbs}${unitPart}${pct}`
}

/**
 * Collapses long stretches of unchanged context lines into expandable chunks
 * and pairs adjacent `del` + `add` rows for crisp inline word/numeric rendering.
 */
export function buildFocusedDiffRows(lines = [], { mode = 'changes', contextLines = 2, expandedRanges = null } = {}) {
  const list = Array.isArray(lines) ? lines : []
  if (list.length === 0) return []

  const visibleMask = new Array(list.length).fill(false)
  if (mode === 'all') {
    visibleMask.fill(true)
  } else if (mode === 'numeric') {
    for (let i = 0; i < list.length; i += 1) {
      if (list[i]?.hasNumericChange) visibleMask[i] = true
    }
  } else {
    for (let i = 0; i < list.length; i += 1) {
      if (list[i]?.type !== 'context') {
        const start = Math.max(0, i - contextLines)
        const end = Math.min(list.length - 1, i + contextLines)
        for (let k = start; k <= end; k += 1) visibleMask[k] = true
      }
    }
  }

  if (expandedRanges instanceof Set) {
    for (const key of expandedRanges) {
      const [sStr, eStr] = String(key).split(':')
      const s = Number(sStr)
      const e = Number(eStr)
      if (Number.isInteger(s) && Number.isInteger(e)) {
        for (let k = Math.max(0, s); k <= Math.min(list.length - 1, e); k += 1) visibleMask[k] = true
      }
    }
  }

  const rows = []
  let i = 0
  while (i < list.length) {
    if (!visibleMask[i]) {
      const startIndex = i
      while (i < list.length && !visibleMask[i]) i += 1
      const endIndex = i - 1
      rows.push({
        kind: 'collapsed',
        rangeKey: `${startIndex}:${endIndex}`,
        startIndex,
        endIndex,
        count: endIndex - startIndex + 1,
      })
      continue
    }

    const cur = list[i]
    const next = list[i + 1]
    if (cur?.type === 'del' && next?.type === 'add' && visibleMask[i + 1]) {
      rows.push({
        kind: 'pair',
        delIndex: i,
        addIndex: i + 1,
        delRow: cur,
        addRow: next,
        section: next.section || cur.section || '正文',
        hasNumericChange: Boolean(cur.hasNumericChange || next.hasNumericChange),
      })
      i += 2
      continue
    }

    rows.push({
      kind: 'line',
      index: i,
      row: cur,
      section: cur?.section || '正文',
      hasNumericChange: Boolean(cur?.hasNumericChange),
    })
    i += 1
  }
  return rows
}

function parseClientNumericTokens(line) {
  const input = String(line ?? '')
  const isTableRow = input.trim().startsWith('|') && input.includes('|')
  const out = []
  NUM_TOKEN_RE.lastIndex = 0
  let m
  while ((m = NUM_TOKEN_RE.exec(input)) !== null) {
    const raw = m[0].trim()
    const numPart = `${m[1]}${m[2] !== undefined ? `.${m[2]}` : ''}`
    const value = Number(numPart.replace(/,/g, ''))
    if (!Number.isFinite(value)) continue
    const prefixMatch = raw.match(CURRENCY_PREFIX_RE)
    const afterNum = raw.replace(CURRENCY_PREFIX_RE, '').slice(numPart.length).trim()
    const unit = afterNum || (prefixMatch ? prefixMatch[0].trim() : '')
    if (isNoiseNumToken(input, m.index, raw, afterNum)) continue
    if (!afterNum && !prefixMatch && !numPart.includes(',') && m[2] === undefined && !isTableRow) continue
    const kind =
      afterNum === '%' || afterNum === '％' || afterNum === '个百分点'
        ? 'percent'
        : prefixMatch || AMOUNT_UNIT_SET.has(afterNum)
          ? 'amount'
          : afterNum
            ? 'quantity'
            : 'number'
    out.push({ raw, value, unit, kind, index: m.index })
  }
  return out
}

function extractClientContextLabel(line, tokenIndex) {
  const trimmed = String(line || '').trim()
  if (trimmed.startsWith('|')) {
    const cells = trimmed.replace(/^\||\|$/g, '').split('|').map((c) => c.replace(/[*`]/g, '').trim()).filter(Boolean)
    const labelCell = cells.find((c) => !/^[¥￥$]?\d[\d.,\s%％万元天月年]*$/.test(c))
    if (labelCell) return labelCell.slice(0, 28)
  }
  const before = String(line || '')
    .slice(Math.max(0, tokenIndex - 30), tokenIndex)
    .replace(/^.*[\n。；，,]/, '')
    .replace(/^[#*>\-\s•]+/, '')
    .replace(/[*`]/g, '')
    .replace(/[:：=\s]+$/, '')
    .trim()
  return (before ? before.slice(-28) : trimmed.replace(/^[#*>\-\s•|]+/, '').slice(0, 28)) || '数值项'
}

/**
 * Extracts numeric/amount changes from `diffLines()` output for sibling-file diff mode
 * in Document Canvas Viewer (`version-diff.js`).
 */
export function extractClientNumericChanges(changes = []) {
  const out = []
  const list = Array.isArray(changes) ? changes : []
  for (let i = 0; i < list.length && out.length < 60; i += 1) {
    const part = list[i]
    const next = list[i + 1]
    if (!part?.removed || !next?.added) continue
    const oldLines = String(part.value || '').replace(/\n$/, '').split('\n').filter((l) => l.trim())
    const newLines = String(next.value || '').replace(/\n$/, '').split('\n').filter((l) => l.trim())
    const pairCount = Math.min(oldLines.length, newLines.length)
    for (let p = 0; p < pairCount && out.length < 60; p += 1) {
      const oldNums = parseClientNumericTokens(oldLines[p])
      const newNums = parseClientNumericTokens(newLines[p])
      const cnt = Math.min(oldNums.length, newNums.length)
      for (let k = 0; k < cnt && out.length < 60; k += 1) {
        const before = oldNums[k]
        const after = newNums[k]
        if (before.raw === after.raw) continue
        const sameUnit = before.unit === after.unit
        const delta = sameUnit ? Number((after.value - before.value).toFixed(4)) : null
        const deltaPct =
          sameUnit && before.value !== 0
            ? Number((((after.value - before.value) / Math.abs(before.value)) * 100).toFixed(1))
            : null
        out.push({
          id: `cnum_${out.length + 1}`,
          contextLabel: extractClientContextLabel(newLines[p], after.index),
          beforeRaw: before.raw,
          afterRaw: after.raw,
          unit: sameUnit ? after.unit : '',
          kind: after.kind !== 'number' ? after.kind : before.kind,
          delta,
          deltaPct,
          direction: delta === null ? 'changed' : delta > 0 ? 'up' : delta < 0 ? 'down' : 'changed',
        })
      }
    }
    i += 1
  }
  return out
}

function isReadmeFile(file) {
  const name = String(file?.filename || file?.path || '').split('/').pop() || ''
  return /^readme\.md$/i.test(name)
}

/**
 * Resolves the active deliverable in the XuZhang Studio Canvas suitable for 1-click diff.
 */
export function resolveActiveDeliverableForDiff({ state, activeFile = null } = {}) {
  if (!state || state.activeSpace !== 'repo') return null
  const proj = state.previewProject || state.activeProject || null
  const projectId = proj?.id || state.previewProjectId || state.activeProjectId || ''
  if (!projectId) return null

  const pool =
    Array.isArray(state.previewFiles) && state.previewFiles.length > 0
      ? state.previewFiles
      : Array.isArray(state.activeFiles)
        ? state.activeFiles
        : []

  const lookupById = (id) => (id ? pool.find((f) => f && f.id === id) || null : null)
  let candidate = null
  if (activeFile?.id) {
    candidate = lookupById(activeFile.id) || activeFile
  } else if (state.activePreviewFile?.id && state.activePreviewFile.space !== 'personal' && !state.activePreviewFile.isExternalRef) {
    candidate = lookupById(state.activePreviewFile.id) || state.activePreviewFile
  }

  if (candidate && (candidate.isExternalRef || isReadmeFile(candidate))) candidate = null

  if (!candidate) {
    const primaryId = proj?.primaryDocFileId || null
    const primary = primaryId ? lookupById(primaryId) : null
    if (primary && !isReadmeFile(primary) && !primary.isExternalRef) {
      candidate = primary
    } else {
      const deliverables = pool.filter(
        (f) => f && !f.isExternalRef && !isReadmeFile(f) && (f.area === 'deliverables' || f.lifecycleBucket === 'deliverable'),
      )
      deliverables.sort((a, b) => {
        const va = Number(a.versionCount || a.versionNum || 1)
        const vb = Number(b.versionCount || b.versionNum || 1)
        if (vb !== va) return vb - va
        return String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || ''))
      })
      candidate = deliverables[0] || null
    }
  }

  if (!candidate?.id) return null
  const versionNum = Number(candidate.versionNum || 1)
  const versionCount = Number(candidate.versionCount || versionNum || 1)
  const hasHistory = versionCount > 1 || versionNum > 1
  const versionLabel =
    typeof candidate.version === 'string' && candidate.version.trim() && !candidate.version.startsWith('draft:')
      ? candidate.version.trim()
      : `v${Math.max(1, versionNum)}`

  return {
    projectId,
    file: candidate,
    hasHistory,
    versionNum: Math.max(1, versionNum),
    versionCount: Math.max(1, versionCount),
    versionLabel,
  }
}
