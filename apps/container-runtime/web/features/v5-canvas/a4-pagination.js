// Deterministic A4 Pagination, Proportional Table Column Sizing, A4 Block DOM Builders,
// Responsive Scale Math & Margin-Note Mapping for XuZhang V5.
// Keeps both `a4-pagination.js` and `a4-paper-viewer.js` cleanly separated and well under 800 lines.

import { A4_HEIGHT_PX, A4_WIDTH_PX } from '../../modules/state.js'
import { appendGfmInlineTokens } from '../../kit/markdown-gfm.js'
import { el, extractSectionCode, isSafeExternalUrl } from './dom-utils.js'
import { parseMarkdownBlocks } from './readme-briefing.js'

export const A4_COMPACT_BREAKPOINT_PX = 1340
export const A4_COMPACT_MARGIN_RESERVE_PX = 176 // 140px margin col + 12px gap + 24px desk pad
export const A4_COMPACT_DESK_PAD_PX = 24
export const A4_PAGE_GAP_PX = 22
export const A4_CONTENT_WIDTH_PX = 662 // 794px - 66px*2 horizontal padding
export const A4_CONTENT_BUDGET_PX = 890 // Safe usable vertical content height inside 1123px A4

const SYNC_PAGE_BUDGET_PX = 864
const EXPLICIT_PAGEBREAK_RE = /(?:<!--\s*pagebreak\s*-->|^[ \t]*---pagebreak---[ \t]*$)/gim

const NARROW_COL_HEADER_RE =
  /^(?:序号|编号|ID|条款号|评分条款编号|自评得分|得分|分值|人数|数量|单位|版本|状态|复核状态|合规状态|优先级|等级|密级|是否|序号\/编号)$/i
const MEDIUM_COL_HEADER_RE =
  /偏离状态|响应时限|到场时限|恢复目标|频次|时间周期|周期|权属|验收阶段|评审维度|章节定位|佐证材料|责任主体|责任归口|整改期限|完成时限|责任人|模块|分类|类别|阶段|时限/
const WIDE_COL_HEADER_RE =
  /招标文件要求|投标文件响应|招标评分细则摘要|我方响应方案要点|偏离说明|核心职责|核心技术规格|验收与观察期|应急处置|核验依据|证据底稿|问题描述|整改措施|整改建议|具体内容|检查项|详细说明|风险描述|补填说明|缺口说明|诊断结论/

export function stripInlineMarkdownForMeasure(raw) {
  return String(raw || '')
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

export function splitExplicitMarkdownChunks(markdown) {
  return String(markdown || '').replace(/\r\n?/g, '\n').split(EXPLICIT_PAGEBREAK_RE)
}

// ---- Shared Safe A4 Block DOM Builders (used by both DOM-measured pagination & final sheet mount) ----

export function appendInlineA4Text(parent, text) {
  appendGfmInlineTokens(parent, text, {
    codeClass: 'v5-a4-code-inline',
    delClass: 'v5-a4-del',
    linkClass: 'v5-a4-link',
    renderLink({ href, text: label }) {
      if (isSafeExternalUrl(href)) {
        return el('a', { className: 'v5-a4-link', href, target: '_blank', rel: 'noopener noreferrer', text: label })
      }
      return el('span', { className: 'v5-a4-link-ref', text: label })
    },
  })
}

export function createA4TableShell(block, colPercents, isContinuation = false) {
  const headers = Array.isArray(block.headers) ? block.headers : []
  const aligns = Array.isArray(block.aligns) ? block.aligns : []
  const colCount = Math.max(1, colPercents.length || headers.length)
  const tbl = el('table', {
    className: `v5-a4-table${isContinuation ? ' is-continuation' : ''}`,
    dataset: isContinuation ? { tableContinuation: '1' } : null,
  })
  const colgroup = el('colgroup')
  for (let c = 0; c < colCount; c += 1) {
    const pct = colPercents[c] || Math.round((100 / colCount) * 10) / 10
    colgroup.appendChild(el('col', { style: { width: `${pct}%` } }))
  }
  tbl.appendChild(colgroup)

  const thead = el('thead')
  if (isContinuation) {
    thead.appendChild(
      el('tr', { className: 'v5-a4-cont-row' }, el('th', { colspan: String(colCount) }, el('span', { className: 'v5-a4-cont-badge', text: '（续表）' }))),
    )
  }
  const hTr = el('tr')
  for (let c = 0; c < colCount; c += 1) {
    const align = aligns[c]
    const th = el('th', { style: align && align !== 'left' ? { textAlign: align } : null })
    appendInlineA4Text(th, headers[c] ?? '')
    hTr.appendChild(th)
  }
  thead.appendChild(hTr)
  tbl.appendChild(thead)
  const tbody = el('tbody')
  tbl.appendChild(tbody)
  return { tbl, tbody, colCount, aligns }
}

export function createA4TableBodyRow(row, colCount, aligns = []) {
  const tr = el('tr')
  for (let c = 0; c < colCount; c += 1) {
    const align = aligns[c]
    const td = el('td', { style: align && align !== 'left' ? { textAlign: align } : null })
    appendInlineA4Text(td, Array.isArray(row) ? (row[c] ?? '') : '')
    tr.appendChild(td)
  }
  return tr
}

export function createA4ListItemEl(itemText, depth = 0) {
  const li = el('li')
  const safeDepth = Math.max(0, Number(depth) || 0)
  if (safeDepth > 0) {
    li.dataset.listDepth = String(safeDepth)
    li.style.marginLeft = `${safeDepth * 20}px`
  }
  appendInlineA4Text(li, itemText)
  return li
}

export function renderA4BlockEl(block) {
  if (!block) return null
  if (block.type === 'heading') {
    const cls = block.level === 1 ? 'v5-a4-h1' : block.level === 2 ? 'v5-a4-h2' : 'v5-a4-h3'
    const hEl = el(`h${Math.min(4, Math.max(1, block.level))}`, {
      className: cls,
      dataset: { headingText: block.text, sectionCode: extractSectionCode(block.text) || '' },
    })
    appendInlineA4Text(hEl, block.text)
    return hEl
  }
  if (block.type === 'paragraph') {
    const pEl = el('p', { className: 'v5-a4-p' })
    appendInlineA4Text(pEl, block.text)
    return pEl
  }
  if (block.type === 'blockquote') {
    const callout = el('div', { className: 'v5-a4-callout' })
    appendInlineA4Text(callout, block.text)
    return callout
  }
  if (block.type === 'hr') return el('hr', { className: 'v5-a4-hr' })
  if (block.type === 'table') {
    const colPercents =
      Array.isArray(block.colPercents) && block.colPercents.length > 0
        ? block.colPercents
        : computeTableColumnPercents(block.headers, block.rows)
    const { tbl, tbody, colCount, aligns } = createA4TableShell(block, colPercents, Boolean(block.isContinuation))
    for (const row of block.rows || []) tbody.appendChild(createA4TableBodyRow(row, colCount, aligns))
    return tbl
  }
  if (block.type === 'list') {
    const startNum = block.ordered && Number(block.start) > 1 ? Number(block.start) : 1
    const listEl = el(block.ordered ? 'ol' : 'ul', {
      className: 'v5-a4-list',
      ...(block.ordered && startNum > 1 ? { start: String(startNum) } : {}),
    })
    const items = block.items || []
    for (let i = 0; i < items.length; i += 1) listEl.appendChild(createA4ListItemEl(items[i], block.depths?.[i] || 0))
    return listEl
  }
  if (block.type === 'code') {
    return el('pre', {
      className: `v5-a4-code-block${block.isContinuation ? ' is-continuation' : ''}`,
      text: (block.lines || []).join('\n'),
    })
  }
  return null
}

export function renderA4PageBlocks(contentHost, page) {
  for (const block of page.blocks || []) {
    const node = renderA4BlockEl(block)
    if (node) contentHost.appendChild(node)
  }
}

export function createKeepWithNextPreviewEl(block) {
  if (!block) return null
  if (block.type === 'table') {
    const colPercents = computeTableColumnPercents(block.headers, block.rows)
    const { tbl, tbody, colCount, aligns } = createA4TableShell(block, colPercents, false)
    if (block.rows?.length > 0) tbody.appendChild(createA4TableBodyRow(block.rows[0], colCount, aligns))
    return tbl
  }
  if (block.type === 'list') {
    const listEl = el(block.ordered ? 'ol' : 'ul', { className: 'v5-a4-list' })
    if (block.items?.length > 0) listEl.appendChild(createA4ListItemEl(block.items[0], block.depths?.[0] || 0))
    return listEl
  }
  if (block.type === 'code') {
    return el('pre', { className: 'v5-a4-code-block', text: (block.lines || ['']).slice(0, 3).join('\n') })
  }
  return renderA4BlockEl(block)
}

// ---- Synchronous / SSR Multi-Line Height Estimators & Splittable Pagination Fallback ----

function estimateWrappedLines(text, availPx, fontPx) {
  const safeAvail = Math.max(fontPx * 2, Number(availPx) || A4_CONTENT_WIDTH_PX)
  let total = 0
  for (const part of String(text || '').split('\n')) {
    total += Math.max(1, Math.ceil((visualTextLength(part) * (fontPx / 1.8) * 1.04) / safeAvail))
  }
  return Math.max(1, total)
}

function estimateHeadingHeightPx(block) {
  const text = String(block?.text || '')
  if (block?.level === 1) return estimateWrappedLines(text, A4_CONTENT_WIDTH_PX, 23) * 32 + 22
  if (block?.level === 2) return estimateWrappedLines(text, A4_CONTENT_WIDTH_PX, 17.5) * 25 + 36
  return estimateWrappedLines(text, A4_CONTENT_WIDTH_PX, 15.5) * 23 + 24
}

function estimateListItemHeightPx(itemText, depth = 0) {
  const avail = Math.max(180, A4_CONTENT_WIDTH_PX - 26 - Math.max(0, depth) * 20)
  return estimateWrappedLines(itemText, avail, 14.5) * 26 + 6
}

function estimateTableRowHeightPx(cells, colPercents, isHeader = false) {
  const count = Math.max(1, colPercents.length || (Array.isArray(cells) ? cells.length : 1))
  let maxLines = 1
  for (let c = 0; c < count; c += 1) {
    const colPx = Math.max(32, ((colPercents[c] || 100 / count) / 100) * A4_CONTENT_WIDTH_PX - 16)
    const lines = estimateWrappedLines(Array.isArray(cells) ? (cells[c] ?? '') : '', colPx, 12.5)
    if (lines > maxLines) maxLines = lines
  }
  return maxLines * 20 + (isHeader ? 18 : 15)
}

function estimateCodeLineHeightPx(lineText) {
  return estimateWrappedLines(lineText || ' ', A4_CONTENT_WIDTH_PX - 30, 12.5) * 20
}

function estimateMinStartHeightPx(block) {
  if (!block) return 0
  switch (block.type) {
    case 'heading': return estimateHeadingHeightPx(block)
    case 'paragraph': return Math.min(estimateWrappedLines(block.text, A4_CONTENT_WIDTH_PX, 14.5) * 26 + 14, 66)
    case 'blockquote': return Math.min(estimateWrappedLines(block.text, A4_CONTENT_WIDTH_PX - 36, 14) * 24 + 34, 82)
    case 'list': return (block.items?.length ? estimateListItemHeightPx(block.items[0], block.depths?.[0] || 0) : 26) + 16
    case 'table': {
      const cp = computeTableColumnPercents(block.headers, block.rows)
      return estimateTableRowHeightPx(block.headers, cp, true) + 28 + (block.rows?.length ? estimateTableRowHeightPx(block.rows[0], cp, false) : 0)
    }
    case 'code': return (block.lines || []).slice(0, 3).reduce((s, ln) => s + estimateCodeLineHeightPx(ln), 40)
    case 'hr': return 32
    default: return 36
  }
}

export function estimateBlockHeightPx(block) {
  if (!block) return 32
  switch (block.type) {
    case 'heading': return estimateHeadingHeightPx(block)
    case 'paragraph': return estimateWrappedLines(block.text, A4_CONTENT_WIDTH_PX, 14.5) * 26 + 14
    case 'blockquote': return estimateWrappedLines(block.text, A4_CONTENT_WIDTH_PX - 36, 14) * 24 + 34
    case 'list': return (block.items || []).reduce((s, it, i) => s + estimateListItemHeightPx(it, block.depths?.[i] || 0), 14)
    case 'table': {
      const cp = computeTableColumnPercents(block.headers, block.rows)
      return (block.rows || []).reduce(
        (s, r) => s + estimateTableRowHeightPx(r, cp, false),
        estimateTableRowHeightPx(block.headers, cp, true) + 28 + (block.isContinuation ? 22 : 0),
      )
    }
    case 'code': return (block.lines || ['']).reduce((s, ln) => s + estimateCodeLineHeightPx(ln), 40)
    case 'hr': return 32
    default: return 44
  }
}

export function paginateMarkdownToA4Pages(markdown, { docTitle = '', filename = '', budgetPx = SYNC_PAGE_BUDGET_PX } = {}) {
  const budget = Math.max(400, Number(budgetPx) || SYNC_PAGE_BUDGET_PX)
  const pages = []
  let activeChapter = ''

  for (const chunk of splitExplicitMarkdownChunks(markdown)) {
    const blocks = parseMarkdownBlocks(chunk)
    if (blocks.length === 0) continue

    let currentBlocks = []
    let usedPx = 0
    let pageSectionCode = ''
    let pageSectionTitle = ''

    const flushPage = () => {
      if (currentBlocks.length === 0) return
      pages.push({
        pageNumber: pages.length + 1,
        chapterHeader: activeChapter || docTitle || filename || '正文文档',
        sectionCode: pageSectionCode,
        sectionTitle: pageSectionTitle,
        blocks: currentBlocks,
      })
      currentBlocks = []
      usedPx = 0
      pageSectionCode = ''
      pageSectionTitle = ''
    }

    const recordHeadingMeta = (block) => {
      if (block.level === 1) activeChapter = block.text
      const code = extractSectionCode(block.text)
      if (code && (!pageSectionCode || (!pageSectionCode.startsWith('§') && code.startsWith('§')))) pageSectionCode = code
      if (!pageSectionTitle) pageSectionTitle = block.text
    }

    for (let bi = 0; bi < blocks.length; bi += 1) {
      const block = blocks[bi]

      if (block.type === 'heading') {
        const headingH = estimateHeadingHeightPx(block)
        let keepWithH = headingH
        for (let k = bi + 1; k < Math.min(blocks.length, bi + 4); k += 1) {
          keepWithH += estimateMinStartHeightPx(blocks[k])
          if (blocks[k].type !== 'heading') break
        }
        if (currentBlocks.length > 0 && usedPx + keepWithH > budget) flushPage()
        recordHeadingMeta(block)
        currentBlocks.push(block)
        usedPx += headingH
        continue
      }

      if (block.type === 'table') {
        const colPercents = computeTableColumnPercents(block.headers, block.rows)
        const rows = Array.isArray(block.rows) ? block.rows : []
        const headBaseH = estimateTableRowHeightPx(block.headers, colPercents, true) + 28
        const rowHeights = rows.map((r) => estimateTableRowHeightPx(r, colPercents, false))
        if (rows.length === 0) {
          if (currentBlocks.length > 0 && usedPx + headBaseH > budget) flushPage()
          currentBlocks.push({ ...block, colPercents, isContinuation: false })
          usedPx += headBaseH
          continue
        }
        const firstTwoH = rowHeights.slice(0, Math.min(2, rowHeights.length)).reduce((a, b) => a + b, 0)
        if (currentBlocks.length > 0 && usedPx + headBaseH + firstTwoH > budget) flushPage()

        let rowCursor = 0
        while (rowCursor < rows.length) {
          const isContinuation = rowCursor > 0
          const avail = Math.max(0, budget - usedPx)
          let chunkH = headBaseH + (isContinuation ? 22 : 0)
          const chunkRows = []
          while (rowCursor < rows.length) {
            const rh = rowHeights[rowCursor]
            if (chunkRows.length > 0 && chunkH + rh > avail) break
            chunkRows.push(rows[rowCursor])
            chunkH += rh
            rowCursor += 1
            if (chunkH >= avail) break
          }
          currentBlocks.push({ type: 'table', headers: block.headers, aligns: block.aligns || [], colPercents, rows: chunkRows, isContinuation })
          usedPx += chunkH
          if (rowCursor < rows.length) flushPage()
        }
        continue
      }

      if (block.type === 'list') {
        const items = Array.isArray(block.items) ? block.items : []
        const depths = Array.isArray(block.depths) ? block.depths : []
        const baseStart = block.ordered ? Math.max(1, Number(block.start) || 1) : 1
        if (items.length === 0) continue
        const itemHeights = items.map((it, idx) => estimateListItemHeightPx(it, depths[idx] || 0))
        if (currentBlocks.length > 0 && usedPx + 14 + itemHeights[0] > budget) flushPage()

        let cursor = 0
        while (cursor < items.length) {
          const avail = Math.max(0, budget - usedPx)
          let chunkH = 14
          const chunkStart = cursor
          const chunkItems = []
          const chunkDepths = []
          while (cursor < items.length) {
            const ih = itemHeights[cursor]
            if (chunkItems.length > 0 && chunkH + ih > avail) break
            chunkItems.push(items[cursor])
            chunkDepths.push(depths[cursor] || 0)
            chunkH += ih
            cursor += 1
            if (chunkH >= avail) break
          }
          currentBlocks.push({
            type: 'list',
            ordered: Boolean(block.ordered),
            ...(block.ordered ? { start: baseStart + chunkStart } : {}),
            items: chunkItems,
            depths: chunkDepths,
          })
          usedPx += chunkH
          if (cursor < items.length) flushPage()
        }
        continue
      }

      if (block.type === 'code') {
        const lines = Array.isArray(block.lines) && block.lines.length > 0 ? block.lines : ['']
        const lineHeights = lines.map((ln) => estimateCodeLineHeightPx(ln))
        const firstThreeH = lineHeights.slice(0, Math.min(3, lineHeights.length)).reduce((a, b) => a + b, 40)
        if (currentBlocks.length > 0 && usedPx + firstThreeH > budget) flushPage()

        let cursor = 0
        while (cursor < lines.length) {
          const isContinuation = cursor > 0
          const avail = Math.max(0, budget - usedPx)
          let chunkH = 40
          const chunkLines = []
          while (cursor < lines.length) {
            const lh = lineHeights[cursor]
            if (chunkLines.length > 0 && chunkH + lh > avail) break
            chunkLines.push(lines[cursor])
            chunkH += lh
            cursor += 1
            if (chunkH >= avail) break
          }
          currentBlocks.push({ type: 'code', lang: block.lang || 'text', lines: chunkLines, isContinuation })
          usedPx += chunkH
          if (cursor < lines.length) flushPage()
        }
        continue
      }

      const h = estimateBlockHeightPx(block)
      if (currentBlocks.length > 0 && usedPx + h > budget) flushPage()
      currentBlocks.push(block)
      usedPx += h
    }

    flushPage()
  }

  if (pages.length === 0) {
    pages.push({
      pageNumber: 1,
      chapterHeader: docTitle || filename || '正文文档',
      sectionCode: '',
      sectionTitle: '',
      blocks: [{ type: 'paragraph', text: '文档暂无正文内容。' }],
    })
  }

  const totalPages = pages.length
  return pages.map((p) => ({ ...p, totalPages }))
}

/**
 * True Offscreen DOM-Measured Pagination for real browser layout engines.
 * Measures exact rendered heights inside a hidden 662px `.v5-a4-content` mirror, splits
 * overflowing tables row-by-row with auto-cloned `<thead>` (`（续表）`), splits lists item-by-item
 * preserving `start`, splits code blocks line-by-line, and prevents orphan headings.
 * Returns `null` in non-layout Node environments so callers use `paginateMarkdownToA4Pages()`.
 */
export function paginateMarkdownByDomMeasurement(
  markdown,
  { docTitle = '', filename = '', budgetPx = null, hostParent = null } = {},
) {
  if (typeof document === 'undefined' || !document.body) return null
  const mirror = el('article', { className: 'v5-a4-page v5-a4-measure-mirror' })
  Object.assign(mirror.style, {
    position: 'fixed', visibility: 'hidden', pointerEvents: 'none', left: '-99999px', top: '0',
    width: `${A4_WIDTH_PX}px`, height: 'auto', minHeight: '0', overflow: 'visible', zIndex: '-1',
  })
  const mc = el('div', { className: 'v5-a4-content' })
  Object.assign(mc.style, { overflow: 'visible', flex: 'none', width: `${A4_CONTENT_WIDTH_PX}px` })
  mirror.appendChild(mc)
  ;(hostParent || document.body).appendChild(mirror)

  try {
    mc.appendChild(el('p', { className: 'v5-a4-p', text: '测' }))
    const probeH = Number(mc.scrollHeight || mc.offsetHeight || 0)
    mc.replaceChildren()
    if (!(probeH > 0)) return null

    let budget = Number(budgetPx) > 0 ? Math.max(200, Number(budgetPx)) : A4_CONTENT_BUDGET_PX
    if (!(Number(budgetPx) > 0)) {
      const dh = el('div', { className: 'v5-a4-running-head' }, el('span', { text: '标' }))
      const df = el('div', { className: 'v5-a4-running-foot' }, el('span', { text: '页' }))
      mirror.append(dh, df)
      const headH = Number(dh.offsetHeight || 0)
      const footH = Number(df.offsetHeight || 0)
      dh.remove?.()
      df.remove?.()
      if (headH > 0 && footH > 0) budget = Math.max(760, Math.min(920, A4_HEIGHT_PX - 112 - headH - footH - 42))
    }

    const usedH = () => Math.ceil(Number(mc.scrollHeight || mc.offsetHeight || 0))
    const pages = []
    let activeChapter = ''

    for (const chunk of splitExplicitMarkdownChunks(markdown)) {
      const blocks = parseMarkdownBlocks(chunk)
      if (blocks.length === 0) continue
      let curBlocks = []
      let secCode = ''
      let secTitle = ''

      const flush = () => {
        if (curBlocks.length === 0) return
        pages.push({ pageNumber: pages.length + 1, chapterHeader: activeChapter || docTitle || filename || '正文文档', sectionCode: secCode, sectionTitle: secTitle, blocks: curBlocks })
        curBlocks = []; secCode = ''; secTitle = ''; mc.replaceChildren()
      }

      for (let bi = 0; bi < blocks.length; bi += 1) {
        const block = blocks[bi]
        if (block.type === 'heading') {
          const hNode = renderA4BlockEl(block)
          mc.appendChild(hNode)
          let overflow = curBlocks.length > 0 && usedH() > budget
          if (!overflow && curBlocks.length > 0 && bi + 1 < blocks.length) {
            const previews = []
            for (let k = bi + 1; k < Math.min(blocks.length, bi + 4); k += 1) {
              const pNode = createKeepWithNextPreviewEl(blocks[k])
              if (pNode) { mc.appendChild(pNode); previews.push(pNode) }
              if (blocks[k].type !== 'heading') break
            }
            if (usedH() > budget) overflow = true
            for (const pNode of previews) pNode.remove?.()
          }
          if (overflow) { hNode.remove?.(); flush(); mc.appendChild(hNode) }
          if (block.level === 1) activeChapter = block.text
          const c = extractSectionCode(block.text)
          if (c && (!secCode || (!secCode.startsWith('§') && c.startsWith('§')))) secCode = c
          if (!secTitle) secTitle = block.text
          curBlocks.push(block)
          continue
        }

        if (block.type === 'table') {
          const cp = computeTableColumnPercents(block.headers, block.rows)
          const rows = Array.isArray(block.rows) ? block.rows : []
          const fullBlk = { ...block, colPercents: cp, isContinuation: false }
          const fullTbl = renderA4BlockEl(fullBlk)
          mc.appendChild(fullTbl)
          if (usedH() <= budget || rows.length === 0) {
            if (curBlocks.length > 0 && usedH() > budget) { fullTbl.remove?.(); flush(); mc.appendChild(fullTbl) }
            curBlocks.push(fullBlk)
            continue
          }
          fullTbl.remove?.()

          if (curBlocks.length > 0) {
            const { tbl: pTbl, tbody: pBody, colCount, aligns } = createA4TableShell(block, cp, false)
            for (let r = 0; r < Math.min(2, rows.length); r += 1) pBody.appendChild(createA4TableBodyRow(rows[r], colCount, aligns))
            mc.appendChild(pTbl)
            const fits = usedH() <= budget
            pTbl.remove?.()
            if (!fits) flush()
          }

          let rc = 0
          while (rc < rows.length) {
            const isCont = rc > 0
            const { tbl, tbody, colCount, aligns } = createA4TableShell(block, cp, isCont)
            mc.appendChild(tbl)
            const chunkRows = []
            while (rc < rows.length) {
              const tr = createA4TableBodyRow(rows[rc], colCount, aligns)
              tbody.appendChild(tr)
              if (usedH() > budget) {
                if (chunkRows.length > 0) { tr.remove?.(); break }
                chunkRows.push(rows[rc]); rc += 1; break
              }
              chunkRows.push(rows[rc]); rc += 1
            }
            curBlocks.push({ type: 'table', headers: block.headers, aligns: block.aligns || [], colPercents: cp, rows: chunkRows, isContinuation: isCont })
            if (rc < rows.length) flush()
          }
          continue
        }

        if (block.type === 'list') {
          const items = Array.isArray(block.items) ? block.items : []
          const depths = Array.isArray(block.depths) ? block.depths : []
          const baseStart = block.ordered ? Math.max(1, Number(block.start) || 1) : 1
          if (items.length === 0) continue
          const fullList = renderA4BlockEl(block)
          mc.appendChild(fullList)
          if (usedH() <= budget) { curBlocks.push(block); continue }
          fullList.remove?.()

          if (curBlocks.length > 0) {
            const pList = el(block.ordered ? 'ol' : 'ul', { className: 'v5-a4-list' })
            pList.appendChild(createA4ListItemEl(items[0], depths[0] || 0))
            mc.appendChild(pList)
            const fits = usedH() <= budget
            pList.remove?.()
            if (!fits) flush()
          }

          let cIdx = 0
          while (cIdx < items.length) {
            const chunkStart = cIdx
            const listEl = el(block.ordered ? 'ol' : 'ul', {
              className: 'v5-a4-list',
              ...(block.ordered && baseStart + chunkStart > 1 ? { start: String(baseStart + chunkStart) } : {}),
            })
            mc.appendChild(listEl)
            const cItems = []
            const cDepths = []
            while (cIdx < items.length) {
              const li = createA4ListItemEl(items[cIdx], depths[cIdx] || 0)
              listEl.appendChild(li)
              if (usedH() > budget) {
                if (cItems.length > 0) { li.remove?.(); break }
                cItems.push(items[cIdx]); cDepths.push(depths[cIdx] || 0); cIdx += 1; break
              }
              cItems.push(items[cIdx]); cDepths.push(depths[cIdx] || 0); cIdx += 1
            }
            curBlocks.push({
              type: 'list', ordered: Boolean(block.ordered),
              ...(block.ordered ? { start: baseStart + chunkStart } : {}),
              items: cItems, depths: cDepths,
            })
            if (cIdx < items.length) flush()
          }
          continue
        }

        if (block.type === 'code') {
          const lines = Array.isArray(block.lines) && block.lines.length > 0 ? block.lines : ['']
          const fullPre = renderA4BlockEl(block)
          mc.appendChild(fullPre)
          if (usedH() <= budget) { curBlocks.push(block); continue }
          fullPre.remove?.()
          if (curBlocks.length > 0) {
            const pPre = el('pre', { className: 'v5-a4-code-block', text: lines.slice(0, 3).join('\n') })
            mc.appendChild(pPre)
            const fits = usedH() <= budget
            pPre.remove?.()
            if (!fits) flush()
          }
          let lc = 0
          while (lc < lines.length) {
            const isCont = lc > 0
            const pre = el('pre', { className: `v5-a4-code-block${isCont ? ' is-continuation' : ''}` })
            mc.appendChild(pre)
            let lo = 1; let hi = lines.length - lc; let best = 1
            while (lo <= hi) {
              const mid = Math.floor((lo + hi) / 2)
              pre.textContent = lines.slice(lc, lc + mid).join('\n')
              if (usedH() <= budget) { best = mid; lo = mid + 1 } else { hi = mid - 1 }
            }
            const cLines = lines.slice(lc, lc + best)
            pre.textContent = cLines.join('\n')
            curBlocks.push({ type: 'code', lang: block.lang || 'text', lines: cLines, isContinuation: isCont })
            lc += best
            if (lc < lines.length) flush()
          }
          continue
        }

        const node = renderA4BlockEl(block)
        if (!node) continue
        mc.appendChild(node)
        if (curBlocks.length > 0 && usedH() > budget) { node.remove?.(); flush(); mc.appendChild(node) }
        curBlocks.push(block)
      }
      flush()
    }

    if (pages.length === 0) {
      pages.push({ pageNumber: 1, chapterHeader: docTitle || filename || '正文文档', sectionCode: '', sectionTitle: '', blocks: [{ type: 'paragraph', text: '文档暂无正文内容。' }] })
    }
    const totalPages = pages.length
    return pages.map((p) => ({ ...p, totalPages }))
  } finally {
    mirror.remove?.()
  }
}
