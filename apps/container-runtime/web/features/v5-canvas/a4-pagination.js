// Deterministic A4 Pagination, Proportional Table Column Sizing, A4 Block DOM Builders,
// Responsive Scale Math & Margin-Note Mapping for XuZhang V5.
// Keeps both `a4-pagination.js` and `a4-paper-viewer.js` cleanly separated and well under 800 lines.

import { A4_HEIGHT_PX, A4_WIDTH_PX } from '../../modules/state.js'
import { appendGfmInlineTokens } from '../../kit/markdown-gfm.js'
import { copyTextToClipboard, el, extractSectionCode, isSafeExternalUrl } from './dom-utils.js'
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

export function createA4CodeBlockEl(lines = [], { isContinuation = false } = {}) {
  const preEl = el('pre', { className: 'v5-a4-code-pre', text: (lines || []).join('\n') })
  const copyBtn = el('button', {
    type: 'button',
    className: 'v5-a4-code-copy-btn',
    text: '复制代码',
    dataset: { a4Action: 'copy-code' },
    on: {
      click: async () => {
        const ok = await copyTextToClipboard(preEl.textContent || '')
        if (!ok) return
        copyBtn.textContent = '已复制'
        setTimeout(() => { copyBtn.textContent = '复制代码' }, 1500)
      },
    },
  })
  return el('div', { className: `v5-a4-code-block${isContinuation ? ' is-continuation' : ''}` }, copyBtn, preEl)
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
    return createA4CodeBlockEl(block.lines || [], { isContinuation: Boolean(block.isContinuation) })
  }
  return null
}

export function renderA4PageBlocks(contentHost, page) {
  for (const block of page.blocks || []) {
    const cached = block?._domNode || null
    if (block && '_domNode' in block) block._domNode = null
    const node = cached || renderA4BlockEl(block)
    if (node) contentHost.appendChild(node)
  }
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

function getA4BlockCssMargins(block, useRectMeasure) {
  if (!useRectMeasure || !block) return { mt: 0, mb: 0 }
  if (block.type === 'heading') return block.level === 1 ? { mt: 0, mb: 18 } : block.level === 2 ? { mt: 18, mb: 10 } : { mt: 14, mb: 8 }
  if (block.type === 'paragraph' || block.type === 'list') return { mt: 0, mb: 13 }
  if (block.type === 'table' || block.type === 'blockquote') return { mt: 14, mb: 14 }
  if (block.type === 'code') return { mt: 12, mb: 12 }
  if (block.type === 'hr') return { mt: 16, mb: 16 }
  return { mt: 0, mb: 12 }
}

/**
 * Single-Pass Batched Offscreen DOM-Measured Pagination for real browser layout engines.
 * Builds every block, table `<tr>`, and list `<li>` ONCE inside a detached 662px mirror,
 * performs ONE single batched layout read across all nodes (ZERO append->scrollHeight thrash),
 * packs pages in O(N) JS arithmetic (preserving `<thead>（续表）`, `<ol start>`, code splits,
 * orphan heading keep-with-next), and moves the already-built DOM nodes onto `.v5-a4-page`.
 */
export function paginateMarkdownByDomMeasurement(
  markdown,
  { docTitle = '', filename = '', budgetPx = null, hostParent = null } = {},
) {
  if (typeof document === 'undefined' || !document.body) return null
  const chunks = splitExplicitMarkdownChunks(markdown).map((c) => parseMarkdownBlocks(c)).filter((b) => b.length > 0)

  const mirror = el('article', { className: 'v5-a4-page v5-a4-measure-mirror' })
  Object.assign(mirror.style, {
    position: 'fixed', visibility: 'hidden', pointerEvents: 'none', left: '-99999px', top: '0',
    width: `${A4_WIDTH_PX}px`, height: 'auto', minHeight: '0', overflow: 'visible', zIndex: '-1',
  })
  const dh = el('div', { className: 'v5-a4-running-head' }, el('span', { text: '标' }))
  const df = el('div', { className: 'v5-a4-running-foot' }, el('span', { text: '页' }))
  const mc = el('div', { className: 'v5-a4-content' })
  Object.assign(mc.style, { overflow: 'visible', flex: 'none', width: `${A4_CONTENT_WIDTH_PX}px` })

  // PASS 1: Detached DOM Build ONLY (0 Layouts, 1x inline token lexing)
  const probeP = el('p', { className: 'v5-a4-p', text: '测' })
  const contProbeRow = el('tr', { className: 'v5-a4-cont-row' }, el('th', null, el('span', { className: 'v5-a4-cont-badge', text: '（续表）' })))
  mc.append(probeP, el('table', { className: 'v5-a4-table' }, el('thead', null, contProbeRow)))

  const chunkDescs = chunks.map((blocks) =>
    blocks.map((block) => {
      if (!block) return null
      if (block.type === 'table') {
        const cp = computeTableColumnPercents(block.headers, block.rows)
        const rows = Array.isArray(block.rows) ? block.rows : []
        const { tbl, tbody, colCount, aligns } = createA4TableShell(block, cp, false)
        const trs = rows.map((row) => { const tr = createA4TableBodyRow(row, colCount, aligns); tbody.appendChild(tr); return tr })
        mc.appendChild(tbl)
        return { type: 'table', block, cp, tbl, thead: tbl.querySelector?.('thead') || null, tbody, trs, rows, theadH: 0, rowHs: [], rowSum: 0, extraH: 0 }
      }
      if (block.type === 'list') {
        const items = Array.isArray(block.items) ? block.items : []
        const depths = Array.isArray(block.depths) ? block.depths : []
        if (items.length === 0) return null
        const baseStart = block.ordered ? Math.max(1, Number(block.start) || 1) : 1
        const listEl = el(block.ordered ? 'ol' : 'ul', { className: 'v5-a4-list', ...(block.ordered && baseStart > 1 ? { start: String(baseStart) } : {}) })
        const lis = items.map((it, idx) => { const li = createA4ListItemEl(it, depths[idx] || 0); listEl.appendChild(li); return li })
        mc.appendChild(listEl)
        return { type: 'list', block, items, depths, baseStart, listEl, lis, itemHs: [], itemSum: 0, extraH: 0 }
      }
      const node = renderA4BlockEl(block)
      if (!node) return null
      mc.appendChild(node)
      return { type: block.type, block, node, boxH: 0 }
    }).filter(Boolean),
  )

  mirror.append(dh, mc, df)
  ;(hostParent || document.body).appendChild(mirror)

  const useRectMeasure = typeof getComputedStyle === 'function'
  const readH = (node) => {
    if (!node) return 0
    if (useRectMeasure && typeof node.getBoundingClientRect === 'function') {
      const h = Number(node.getBoundingClientRect().height || 0)
      if (h > 0) return h
    }
    return Number(node.offsetHeight || node.scrollHeight || 0)
  }

  let budget = Number(budgetPx) > 0 ? Math.max(200, Number(budgetPx)) : A4_CONTENT_BUDGET_PX
  let contBadgeH = 22

  try {
    // PASS 2: ONE Single Batched Read-Only Sweep (triggers <= 1 Browser Layout!)
    if (!(readH(probeP) > 0)) return null
    if (!(Number(budgetPx) > 0)) {
      const headH = readH(dh); const footH = readH(df)
      if (headH > 0 && footH > 0) budget = Math.max(760, Math.min(920, A4_HEIGHT_PX - 112 - headH - footH - 42))
    }
    contBadgeH = Math.ceil(readH(contProbeRow)) || 22

    for (const descs of chunkDescs) {
      for (const d of descs) {
        if (d.type === 'table') {
          const tblH = readH(d.tbl)
          d.theadH = Math.ceil(readH(d.thead))
          d.rowHs = d.trs.map((tr) => Math.ceil(readH(tr)))
          d.rowSum = d.rowHs.reduce((s, h) => s + h, 0)
          d.extraH = Math.max(0, Math.ceil(tblH - d.theadH - d.rowSum))
        } else if (d.type === 'list') {
          const listH = readH(d.listEl)
          if (useRectMeasure && d.lis.length > 0 && typeof d.lis[0].getBoundingClientRect === 'function') {
            const rects = d.lis.map((li) => li.getBoundingClientRect())
            d.itemHs = rects.map((r, idx) => Math.ceil(idx + 1 < rects.length ? Math.max(r.height, rects[idx + 1].top - r.top) : r.height))
          } else {
            d.itemHs = d.lis.map((li) => Math.ceil(readH(li)))
          }
          d.itemSum = d.itemHs.reduce((s, h) => s + h, 0)
          d.extraH = Math.max(0, Math.ceil(listH - d.itemSum))
        } else {
          d.boxH = Math.ceil(readH(d.node))
        }
      }
    }
  } finally {
    mirror.remove?.()
  }

  // PASS 3: Pure O(N) JS Arithmetic Packing + Direct DOM Node Reuse (0 Layouts!)
  const pages = []
  let activeChapter = ''

  const minStartMetrics = (d) => {
    const m = getA4BlockCssMargins(d.block, useRectMeasure)
    if (d.type === 'table') return { mt: m.mt, h: d.extraH + d.theadH + (d.rowHs[0] || 0), mb: m.mb }
    if (d.type === 'list') return { mt: m.mt, h: d.extraH + (d.itemHs[0] || 0), mb: m.mb }
    if (d.type === 'code') {
      const nLines = Math.max(1, d.block.lines?.length || 1)
      return { mt: m.mt, h: Math.min(d.boxH, Math.max(36, Math.ceil(((d.boxH - 26) / nLines) * Math.min(3, nLines)) + 26)), mb: m.mb }
    }
    return { mt: m.mt, h: d.boxH, mb: m.mb }
  }

  for (const descs of chunkDescs) {
    let curBlocks = []; let secCode = ''; let secTitle = ''; let usedPx = 0; let lastMb = 0
    const projected = (mt, h, mb) => (curBlocks.length === 0 ? mt + h + mb : usedPx - lastMb + Math.max(lastMb, mt) + h + mb)
    const commitH = (mt, h, mb) => { usedPx = projected(mt, h, mb); lastMb = mb }
    const flush = () => {
      if (curBlocks.length === 0) return
      pages.push({ pageNumber: pages.length + 1, chapterHeader: activeChapter || docTitle || filename || '正文文档', sectionCode: secCode, sectionTitle: secTitle, blocks: curBlocks })
      curBlocks = []; secCode = ''; secTitle = ''; usedPx = 0; lastMb = 0
    }

    for (let bi = 0; bi < descs.length; bi += 1) {
      const d = descs[bi]; const { block } = d; const m = getA4BlockCssMargins(block, useRectMeasure)

      if (d.type === 'heading') {
        let simUsed = projected(m.mt, d.boxH, m.mb); let simMb = m.mb
        if (curBlocks.length > 0 && simUsed <= budget && bi + 1 < descs.length) {
          for (let k = bi + 1; k < Math.min(descs.length, bi + 4); k += 1) {
            const nm = minStartMetrics(descs[k])
            simUsed = simUsed - simMb + Math.max(simMb, nm.mt) + nm.h + nm.mb
            simMb = nm.mb
            if (descs[k].type !== 'heading') break
          }
        }
        if (curBlocks.length > 0 && simUsed > budget) flush()
        if (block.level === 1) activeChapter = block.text
        const c = extractSectionCode(block.text)
        if (c && (!secCode || (!secCode.startsWith('§') && c.startsWith('§')))) secCode = c
        if (!secTitle) secTitle = block.text
        curBlocks.push({ ...block, _domNode: d.node }); commitH(m.mt, d.boxH, m.mb)
        continue
      }

      if (d.type === 'table') {
        const totalH = d.extraH + d.theadH + d.rowSum
        if (d.rows.length === 0 || projected(m.mt, totalH, m.mb) <= budget) {
          if (curBlocks.length > 0 && projected(m.mt, totalH, m.mb) > budget) flush()
          curBlocks.push({ ...block, colPercents: d.cp, isContinuation: false, _domNode: d.tbl }); commitH(m.mt, totalH, m.mb)
          continue
        }
        const firstTwoH = d.extraH + d.theadH + (d.rowHs[0] || 0) + (d.rowHs[1] || 0)
        if (curBlocks.length > 0 && projected(m.mt, firstTwoH, m.mb) > budget) flush()
        let rc = 0
        while (rc < d.rows.length) {
          const isCont = rc > 0; const startIdx = rc; let sliceH = d.extraH + d.theadH + (isCont ? contBadgeH : 0)
          while (rc < d.rows.length) {
            const rh = d.rowHs[rc]
            if (rc > startIdx && projected(m.mt, sliceH + rh, m.mb) > budget) break
            sliceH += rh; rc += 1
            if (projected(m.mt, sliceH, m.mb) >= budget) break
          }
          const sliceTrs = d.trs.slice(startIdx, rc)
          let sliceDom
          if (!isCont) { d.tbody.replaceChildren(...sliceTrs); sliceDom = d.tbl }
          else { const cs = createA4TableShell(block, d.cp, true); cs.tbody.append(...sliceTrs); sliceDom = cs.tbl }
          curBlocks.push({ type: 'table', headers: block.headers, aligns: block.aligns || [], colPercents: d.cp, rows: d.rows.slice(startIdx, rc), isContinuation: isCont, _domNode: sliceDom })
          commitH(m.mt, sliceH, m.mb)
          if (rc < d.rows.length) flush()
        }
        continue
      }

      if (d.type === 'list') {
        const totalH = d.extraH + d.itemSum
        if (projected(m.mt, totalH, m.mb) <= budget) { curBlocks.push({ ...block, _domNode: d.listEl }); commitH(m.mt, totalH, m.mb); continue }
        if (curBlocks.length > 0 && projected(m.mt, d.extraH + (d.itemHs[0] || 0), m.mb) > budget) flush()
        let cIdx = 0
        while (cIdx < d.items.length) {
          const startIdx = cIdx; let sliceH = d.extraH
          while (cIdx < d.items.length) {
            const ih = d.itemHs[cIdx]
            if (cIdx > startIdx && projected(m.mt, sliceH + ih, m.mb) > budget) break
            sliceH += ih; cIdx += 1
            if (projected(m.mt, sliceH, m.mb) >= budget) break
          }
          const sliceLis = d.lis.slice(startIdx, cIdx)
          let sliceDom
          if (startIdx === 0) { d.listEl.replaceChildren(...sliceLis); sliceDom = d.listEl }
          else {
            sliceDom = el(block.ordered ? 'ol' : 'ul', { className: 'v5-a4-list', ...(block.ordered && d.baseStart + startIdx > 1 ? { start: String(d.baseStart + startIdx) } : {}) })
            sliceDom.append(...sliceLis)
          }
          curBlocks.push({ type: 'list', ordered: Boolean(block.ordered), ...(block.ordered ? { start: d.baseStart + startIdx } : {}), items: d.items.slice(startIdx, cIdx), depths: d.depths.slice(startIdx, cIdx), _domNode: sliceDom })
          commitH(m.mt, sliceH, m.mb)
          if (cIdx < d.items.length) flush()
        }
        continue
      }

      if (d.type === 'code') {
        const lines = Array.isArray(block.lines) && block.lines.length > 0 ? block.lines : ['']
        if (projected(m.mt, d.boxH, m.mb) <= budget) { curBlocks.push({ ...block, _domNode: d.node }); commitH(m.mt, d.boxH, m.mb); continue }
        const padH = 36
        const estWeights = lines.map((ln) => estimateCodeLineHeightPx(ln))
        const scale = Math.max(0.5, Math.max(20, d.boxH - padH) / (estWeights.reduce((s, w) => s + w, 0) || lines.length * 20))
        const lineHs = estWeights.map((w) => w * scale)
        if (curBlocks.length > 0 && projected(m.mt, padH + lineHs.slice(0, Math.min(3, lineHs.length)).reduce((s, h) => s + h, 0), m.mb) > budget) flush()
        let lc = 0
        while (lc < lines.length) {
          const isCont = lc > 0; const startIdx = lc; let sliceH = padH
          while (lc < lines.length) {
            const lh = lineHs[lc]
            if (lc > startIdx && projected(m.mt, sliceH + lh, m.mb) > budget) break
            sliceH += lh; lc += 1
            if (projected(m.mt, sliceH, m.mb) >= budget) break
          }
          const cLines = lines.slice(startIdx, lc)
          const sliceDom = !isCont
            ? ((d.node.querySelector?.('.v5-a4-code-pre') || d.node).textContent = cLines.join('\n'), d.node)
            : createA4CodeBlockEl(cLines, { isContinuation: true })
          curBlocks.push({ type: 'code', lang: block.lang || 'text', lines: cLines, isContinuation: isCont, _domNode: sliceDom })
          commitH(m.mt, sliceH, m.mb)
          if (lc < lines.length) flush()
        }
        continue
      }

      if (curBlocks.length > 0 && projected(m.mt, d.boxH, m.mb) > budget) flush()
      curBlocks.push({ ...block, _domNode: d.node }); commitH(m.mt, d.boxH, m.mb)
    }
    flush()
  }

  if (pages.length === 0) {
    pages.push({ pageNumber: 1, chapterHeader: docTitle || filename || '正文文档', sectionCode: '', sectionTitle: '', blocks: [{ type: 'paragraph', text: '文档暂无正文内容。' }] })
  }
  const totalPages = pages.length
  return pages.map((p) => ({ ...p, totalPages }))
}
