// Single-Pass Batched Offscreen DOM-Measured A4 Pagination + Facade Re-Exports for XuZhang V5.
// Delegates block/inline WYSIWYG DOM builders to `./a4-markdown-blocks.js` and sync pagination
// to `./a4-page-splitter.js` (keeping every file well under 350 lines).

import { A4_HEIGHT_PX, A4_WIDTH_PX } from '../../modules/state.js'
import { el, extractSectionCode } from './dom-utils.js'
import { parseMarkdownBlocks } from './readme-briefing.js'
import {
  A4_COMPACT_BREAKPOINT_PX,
  A4_COMPACT_DESK_PAD_PX,
  A4_COMPACT_MARGIN_RESERVE_PX,
  A4_CONTENT_BUDGET_PX,
  A4_CONTENT_WIDTH_PX,
  A4_PAGE_GAP_PX,
  GFM_ALERT_META,
  appendInlineA4Text,
  computeTableColumnPercents,
  createA4CodeBlockEl,
  createA4ListItemEl,
  createA4TableBodyRow,
  createA4TableShell,
  parseGfmAlertCallout,
  renderA4BlockEl,
  renderA4PageBlocks,
  splitExplicitMarkdownChunks,
  stripInlineMarkdownForMeasure,
  visualTextLength,
} from './a4-markdown-blocks.js'
import {
  estimateBlockHeightPx,
  estimateCodeLineHeightPx,
  paginateMarkdownToA4Pages,
} from './a4-page-splitter.js'

export {
  A4_COMPACT_BREAKPOINT_PX,
  A4_COMPACT_DESK_PAD_PX,
  A4_COMPACT_MARGIN_RESERVE_PX,
  A4_CONTENT_BUDGET_PX,
  A4_CONTENT_WIDTH_PX,
  A4_PAGE_GAP_PX,
  GFM_ALERT_META,
  appendInlineA4Text,
  computeTableColumnPercents,
  createA4CodeBlockEl,
  createA4ListItemEl,
  createA4TableBodyRow,
  createA4TableShell,
  estimateBlockHeightPx,
  paginateMarkdownToA4Pages,
  parseGfmAlertCallout,
  renderA4BlockEl,
  renderA4PageBlocks,
  splitExplicitMarkdownChunks,
  stripInlineMarkdownForMeasure,
  visualTextLength,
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
