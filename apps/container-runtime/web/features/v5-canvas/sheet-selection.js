// Multi-Cell Rectangular & Disjoint Range Selection Engine for XuZhang V5 Porcelain Sheet Grid.
//   - Unified grid coordinates spanning promoted <thead> headers AND <tbody> rows
//   - Pointer drag (edge auto-scroll RAF & frozen-Col-1 support), Shift+Click, Ctrl/Cmd+Click,
//     Column-Letter click/drag, Row-Number click/drag, Top-Left Corner Select-All
//   - Merge-aware expansion, keyboard nav (Arrows/Shift+Arrows/Tab/Home/End/PgUp/PgDn/
//     scoped Ctrl+A / Ctrl+C / Esc), RFC-4180 Excel/WPS TSV serializer & deduplicated range stats.
// Strictly safe DOM node construction — solid porcelain styling, zero unsafe HTML sinks.

import { copyTextToClipboard, el } from './dom-utils.js'
import { parseNumericCell } from './sheet-interactions.js'

const EDGE_SCROLL_ZONE_PX = 28
const EDGE_SCROLL_MIN_PX = 6
const EDGE_SCROLL_MAX_PX = 18

export function colIndexToLetter(index) {
  let n = Math.max(0, Number(index) || 0)
  let out = ''
  while (n >= 0) {
    out = String.fromCharCode(65 + (n % 26)) + out
    n = Math.floor(n / 26) - 1
  }
  return out
}

export function normalizeRect(a, b) {
  return { r1: Math.min(a.r, b.r), c1: Math.min(a.c, b.c), r2: Math.max(a.r, b.r), c2: Math.max(a.c, b.c) }
}

export function buildGridMergeIndex(merges, globalToGridRow, visibleCols) {
  const gridMerges = []
  const lookup = new Map()
  for (const m of Array.isArray(merges) ? merges : []) {
    if (!m?.s || !m?.e) continue
    let minGr = Infinity
    let maxGr = -1
    for (let gr = m.s.r; gr <= m.e.r; gr += 1) {
      const mapped = globalToGridRow.get(gr)
      if (mapped !== undefined) { minGr = Math.min(minGr, mapped); maxGr = Math.max(maxGr, mapped) }
    }
    if (minGr === Infinity || maxGr < minGr) continue
    const c1 = Math.max(0, m.s.c)
    const c2 = Math.min(visibleCols - 1, m.e.c)
    if (c2 < c1) continue
    const norm = { r1: minGr, c1, r2: maxGr, c2, masterR: minGr, masterC: c1 }
    gridMerges.push(norm)
    for (let r = minGr; r <= maxGr; r += 1) for (let c = c1; c <= c2; c += 1) lookup.set(`${r},${c}`, norm)
  }
  return { gridMerges, lookup }
}

export function expandRangeForMerges(rect, gridMerges) {
  let r1 = Math.min(rect.r1, rect.r2), c1 = Math.min(rect.c1, rect.c2)
  let r2 = Math.max(rect.r1, rect.r2), c2 = Math.max(rect.c1, rect.c2)
  if (!Array.isArray(gridMerges) || gridMerges.length === 0) return { r1, c1, r2, c2 }
  for (let guard = 0; guard < 100; guard += 1) {
    let changed = false
    for (const m of gridMerges) {
      if (m.r1 <= r2 && m.r2 >= r1 && m.c1 <= c2 && m.c2 >= c1) {
        if (m.r1 < r1) { r1 = m.r1; changed = true }
        if (m.c1 < c1) { c1 = m.c1; changed = true }
        if (m.r2 > r2) { r2 = m.r2; changed = true }
        if (m.c2 > c2) { c2 = m.c2; changed = true }
      }
    }
    if (!changed) break
  }
  return { r1, c1, r2, c2 }
}

export function quoteTsvCell(val) {
  const s = String(val ?? '')
  return /[\t\n\r"]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function serializeRangeToTsv(rect, { gridRows, rawRows, mergeLookup }) {
  const lines = []
  for (let r = rect.r1; r <= rect.r2; r += 1) {
    const rowArr = gridRows[r] ? rawRows[gridRows[r].globalRow] : null
    const cols = []
    for (let c = rect.c1; c <= rect.c2; c += 1) {
      const m = mergeLookup?.get(`${r},${c}`)
      let cellVal = ''
      if (m) {
        const isMaster = m.masterR === r && m.masterC === c
        const masterIn = m.masterR >= rect.r1 && m.masterR <= rect.r2 && m.masterC >= rect.c1 && m.masterC <= rect.c2
        if (isMaster || (!masterIn && r === Math.max(rect.r1, m.r1) && c === Math.max(rect.c1, m.c1))) {
          cellVal = String((gridRows[m.masterR] ? rawRows[gridRows[m.masterR].globalRow]?.[m.masterC] : '') ?? '')
        }
      } else {
        cellVal = String(rowArr?.[c] ?? '')
      }
      cols.push(quoteTsvCell(cellVal))
    }
    lines.push(cols.join('\t'))
  }
  return lines.join('\n')
}

export function serializeRangesToTsv(ranges, ctx) {
  return Array.isArray(ranges) && ranges.length > 0 ? ranges.map((rect) => serializeRangeToTsv(rect, ctx)).join('\n') : ''
}

export function serializeWholeSheetToTsv(rawRows, totalCols, merges = []) {
  const rows = Array.isArray(rawRows) ? rawRows : []
  if (rows.length === 0) return ''
  const colLimit = Math.max(1, Number(totalCols) || rows.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0))
  const covered = new Set()
  for (const m of Array.isArray(merges) ? merges : []) {
    if (!m?.s || !m?.e) continue
    for (let r = m.s.r; r <= m.e.r; r += 1) {
      for (let c = m.s.c; c <= m.e.c; c += 1) if (r !== m.s.r || c !== m.s.c) covered.add(`${r},${c}`)
    }
  }
  return rows.map((rowArr, r) => {
    const arr = Array.isArray(rowArr) ? rowArr : []
    const cols = []
    for (let c = 0; c < colLimit; c += 1) cols.push(covered.has(`${r},${c}`) ? '' : quoteTsvCell(arr[c] ?? ''))
    return cols.join('\t')
  }).join('\n')
}

function formatSingleRangeRef(rect, gridRows) {
  const r1 = (gridRows[rect.r1]?.globalRow ?? rect.r1) + 1
  const r2 = (gridRows[rect.r2]?.globalRow ?? rect.r2) + 1
  const startRef = `${colIndexToLetter(rect.c1)}${r1}`
  return rect.r1 === rect.r2 && rect.c1 === rect.c2 ? startRef : `${startRef}:${colIndexToLetter(rect.c2)}${r2}`
}

export function formatRangesRef(ranges, gridRows) {
  if (!Array.isArray(ranges) || ranges.length === 0) return '—'
  if (ranges.length === 1) return formatSingleRangeRef(ranges[0], gridRows)
  const parts = ranges.map((r) => formatSingleRangeRef(r, gridRows))
  return parts.length <= 3 ? parts.join(', ') : `${parts.slice(0, 2).join(', ')} 等${parts.length}区`
}

function formatLocaleNum(val) {
  const clean = Math.round(val * 1e6) / 1e6
  return Number.isInteger(clean)
    ? clean.toLocaleString('zh-CN')
    : clean.toLocaleString('zh-CN', { minimumFractionDigits: 0, maximumFractionDigits: 2 })
}

export function computeRangesStats(ranges, { gridRows, rawRows, mergeLookup }) {
  const seen = new Set()
  let cellCount = 0, nonEmptyCount = 0, numericCount = 0, sum = 0
  for (const rect of ranges) {
    for (let r = rect.r1; r <= rect.r2; r += 1) {
      for (let c = rect.c1; c <= rect.c2; c += 1) {
        const m = mergeLookup?.get(`${r},${c}`)
        const mr = m ? m.masterR : r, mc = m ? m.masterC : c
        const key = `${mr},${mc}`
        if (seen.has(key)) continue
        seen.add(key)
        cellCount += 1
        const trimmed = String((gridRows[mr] ? rawRows[gridRows[mr].globalRow]?.[mc] : '') ?? '').trim()
        if (trimmed !== '') {
          nonEmptyCount += 1
          const num = parseNumericCell(trimmed)
          if (num !== null) { numericCount += 1; sum += num }
        }
      }
    }
  }
  return { cellCount, nonEmptyCount, numericCount, sum, avg: numericCount > 0 ? sum / numericCount : 0 }
}

export function formatRangeQuoteText(sheetName, rangeRef, tsv, maxLen = 2000) {
  const full = `${sheetName ? `【${sheetName} · ${rangeRef}】\n` : `【${rangeRef}】\n`}${tsv}`
  return full.length > maxLen ? `${full.slice(0, maxLen - 1)}…` : full
}

function closestAttrNode(start, predicate) {
  for (let cur = start || null; cur; cur = cur.parentNode || null) {
    if (cur.nodeType === 1 && predicate(cur)) return cur
  }
  return null
}

function isResizerTarget(target) {
  return Boolean(closestAttrNode(target, (n) => n.classList?.contains('v5-sheet-col-resizer') || n.classList?.contains('v5-sheet-row-resizer')))
}

function isPointInRanges(r, c, ranges) {
  return ranges.some((rect) => r >= rect.r1 && r <= rect.r2 && c >= rect.c1 && c <= rect.c2)
}

function hitKey(hit) {
  if (!hit) return ''
  if (hit.kind === 'cell') return `c:${hit.r},${hit.c}`
  if (hit.kind === 'col') return `col:${hit.c}`
  if (hit.kind === 'row') return `row:${hit.r}`
  return hit.kind
}

export function createSheetSelectionController({
  table, scrollWrap, letterThs, gridRows, cellElMap, rawRows, merges, visibleCols,
  sheetName = '', initialAnchor = null, detailBar, tabsRight, onShowToast = null, onSelectionChange = null,
} = {}) {
  const rowCount = gridRows.length
  const colCount = Math.max(1, visibleCols)
  const globalToGridRow = new Map()
  gridRows.forEach((entry, idx) => globalToGridRow.set(entry.globalRow, idx))
  const { gridMerges, lookup: mergeLookup } = buildGridMergeIndex(merges, globalToGridRow, colCount)

  const clampPos = (r, c) => ({
    r: Math.max(0, Math.min(Math.max(0, rowCount - 1), Number(r) || 0)),
    c: Math.max(0, Math.min(colCount - 1, Number(c) || 0)),
  })
  const startPos = rowCount > 0 ? clampPos(initialAnchor?.r ?? 0, initialAnchor?.c ?? 0) : { r: 0, c: 0 }
  let anchor = { ...startPos }, focus = { ...startPos }
  let ranges = rowCount > 0 ? [expandRangeForMerges({ r1: startPos.r, c1: startPos.c, r2: startPos.r, c2: startPos.c }, gridMerges)] : []
  let dragging = false, dragMode = null, dragMoved = false, lastPointerHitKey = '', skipNextClick = false
  let skipClickTimer = null, autoScrollRaf = null, activeDragCleanup = null, lastCopyEventTs = 0
  let lastPointerPos = { x: 0, y: 0 }

  const paintedCells = new Set(), paintedCols = new Set(), paintedRows = new Set()

  function getAnchorRawValue() {
    if (rowCount === 0) return ''
    const m = mergeLookup.get(`${anchor.r},${anchor.c}`)
    const mr = m ? m.masterR : anchor.r, mc = m ? m.masterC : anchor.c
    return gridRows[mr] ? String(rawRows[gridRows[mr].globalRow]?.[mc] ?? '') : ''
  }

  function isSingleLogicalCell() {
    if (ranges.length !== 1) return false
    const r = ranges[0]
    if (r.r1 === r.r2 && r.c1 === r.c2) return true
    const m = mergeLookup.get(`${r.r1},${r.c1}`)
    return Boolean(m && m.r1 === r.r1 && m.c1 === r.c1 && m.r2 === r.r2 && m.c2 === r.c2)
  }

  function isEntireGridSelected() {
    if (rowCount === 0 || ranges.length !== 1) return false
    const r = ranges[0]
    return r.r1 === 0 && r.c1 === 0 && r.r2 === rowCount - 1 && r.c2 === colCount - 1
  }

  function getSelectionPayload() {
    if (rowCount === 0 || ranges.length === 0) return null
    const rangeRef = formatRangesRef(ranges, gridRows)
    const tsv = serializeRangesToTsv(ranges, { gridRows, rawRows, mergeLookup })
    const stats = computeRangesStats(ranges, { gridRows, rawRows, mergeLookup })
    const primary = ranges[ranges.length - 1]
    const anchorEl = cellElMap.get(`${anchor.r},${anchor.c}`) || null
    const rect = anchorEl?.getBoundingClientRect?.() || { left: 260, top: 180, right: 380, bottom: 208, width: 120, height: 28 }
    return {
      text: tsv, quoteText: formatRangeQuoteText(sheetName, rangeRef, tsv), rangeRef, sheetName,
      isMulti: !isSingleLogicalCell(), cellCount: stats.cellCount, nonEmptyCount: stats.nonEmptyCount,
      rowCount: primary.r2 - primary.r1 + 1, colCount: primary.c2 - primary.c1 + 1,
      ranges: ranges.map((x) => ({ ...x })), rect,
    }
  }

  function paintSelection() {
    if (rowCount === 0) {
      detailBar?.update({ cellRef: '—', text: '', isRange: false })
      tabsRight?.replaceChildren(el('span', { text: '计数 0' }))
      return
    }
    const allSel = isEntireGridSelected()
    table.classList.toggle('is-all-sel', allSel)
    const nextCells = new Map(), nextCols = new Set(), nextRows = new Set()
    const singleCell = isSingleLogicalCell()
    const anchorM = mergeLookup.get(`${anchor.r},${anchor.c}`)
    const anchorEl = cellElMap.get(`${anchorM ? anchorM.masterR : anchor.r},${anchorM ? anchorM.masterC : anchor.c}`) || null

    if (allSel) {
      for (let c = 0; c < colCount; c += 1) nextCols.add(c)
      for (let r = 0; r < rowCount; r += 1) nextRows.add(r)
      if (anchorEl) nextCells.set(anchorEl, { isAnchor: true, isRange: false, top: false, bottom: false, left: false, right: false })
    } else {
      for (const rect of ranges) {
        for (let c = rect.c1; c <= rect.c2; c += 1) nextCols.add(c)
        for (let r = rect.r1; r <= rect.r2; r += 1) nextRows.add(r)
        for (let r = rect.r1; r <= rect.r2; r += 1) {
          for (let c = rect.c1; c <= rect.c2; c += 1) {
            const m = mergeLookup.get(`${r},${c}`)
            const cellEl = cellElMap.get(`${m ? m.masterR : r},${m ? m.masterC : c}`)
            if (!cellEl) continue
            const prev = nextCells.get(cellEl) || { isAnchor: false, isRange: !singleCell, top: false, bottom: false, left: false, right: false }
            if (!singleCell) {
              prev.isRange = true
              if ((m ? m.r1 : r) === rect.r1) prev.top = true
              if ((m ? m.r2 : r) === rect.r2) prev.bottom = true
              if ((m ? m.c1 : c) === rect.c1) prev.left = true
              if ((m ? m.c2 : c) === rect.c2) prev.right = true
            }
            nextCells.set(cellEl, prev)
          }
        }
      }
      if (anchorEl) {
        const prev = nextCells.get(anchorEl) || { isAnchor: true, isRange: false, top: false, bottom: false, left: false, right: false }
        prev.isAnchor = true
        nextCells.set(anchorEl, prev)
      }
    }

    for (const oldEl of paintedCells) {
      if (!nextCells.has(oldEl)) {
        oldEl.classList.remove('is-cell-sel', 'is-range-sel', 'is-range-top', 'is-range-bottom', 'is-range-left', 'is-range-right')
        paintedCells.delete(oldEl)
      }
    }
    for (const [cellEl, f] of nextCells) {
      cellEl.classList.toggle('is-cell-sel', f.isAnchor)
      cellEl.classList.toggle('is-range-sel', f.isRange)
      cellEl.classList.toggle('is-range-top', f.top)
      cellEl.classList.toggle('is-range-bottom', f.bottom)
      cellEl.classList.toggle('is-range-left', f.left)
      cellEl.classList.toggle('is-range-right', f.right)
      paintedCells.add(cellEl)
    }
    for (const oldC of paintedCols) if (!nextCols.has(oldC)) { letterThs[oldC]?.classList.remove('is-col-active'); paintedCols.delete(oldC) }
    for (const c of nextCols) { letterThs[c]?.classList.add('is-col-active'); paintedCols.add(c) }
    for (const oldR of paintedRows) if (!nextRows.has(oldR)) { gridRows[oldR]?.trEl?.classList.remove('is-row-sel'); paintedRows.delete(oldR) }
    for (const r of nextRows) { gridRows[r]?.trEl?.classList.add('is-row-sel'); paintedRows.add(r) }

    const rangeRef = formatRangesRef(ranges, gridRows)
    const rawAnchorVal = getAnchorRawValue()
    const stats = computeRangesStats(ranges, { gridRows, rawRows, mergeLookup })
    detailBar?.update({ cellRef: rangeRef, text: rawAnchorVal, isRange: !singleCell, cellCount: stats.cellCount })

    const parts = []
    if (singleCell) {
      const trimmed = rawAnchorVal.trim()
      parts.push(`已选 ${rangeRef}`, trimmed ? (trimmed.length > 24 ? `${trimmed.slice(0, 24)}…` : trimmed) : '空单元格')
    } else {
      const dims = ranges.length === 1 ? `${ranges[0].r2 - ranges[0].r1 + 1}×${ranges[0].c2 - ranges[0].c1 + 1}` : `${stats.cellCount} 格`
      parts.push(`已选 ${rangeRef} (${dims})`, `计数 ${stats.nonEmptyCount}`)
      if (stats.numericCount > 0) parts.push(`求和 ${formatLocaleNum(stats.sum)}`, `均值 ${formatLocaleNum(stats.avg)}`)
    }
    tabsRight?.replaceChildren(el('span', { text: parts.join(' · ') }))
    onSelectionChange?.(getSelectedCell(), { ...anchor })
  }

  function getSelectedCell() {
    const meta = gridRows[anchor.r]
    return { row: meta?.bodyRowIdx ?? 0, col: anchor.c }
  }

  function applyRangeOp(nextAnchor, nextFocus, rect, { extend = false, add = false } = {}) {
    if (rowCount === 0) return
    if (extend && ranges.length > 0) {
      focus = nextFocus
      ranges[ranges.length - 1] = expandRangeForMerges(rect, gridMerges)
    } else if (add && ranges.length > 0) {
      anchor = nextAnchor; focus = nextFocus
      ranges.push(expandRangeForMerges(rect, gridMerges))
    } else {
      anchor = nextAnchor; focus = nextFocus
      ranges = [expandRangeForMerges(rect, gridMerges)]
    }
    paintSelection()
  }

  function selectSingle(r, c, opts = {}) {
    const pos = clampPos(r, c)
    const rect = opts.extend && ranges.length > 0 ? normalizeRect(anchor, pos) : { r1: pos.r, c1: pos.c, r2: pos.r, c2: pos.c }
    applyRangeOp(pos, pos, rect, opts)
  }

  function selectColumn(colIdx, opts = {}) {
    const c = Math.max(0, Math.min(colCount - 1, Number(colIdx) || 0))
    const rect = opts.extend && ranges.length > 0
      ? { r1: 0, c1: Math.min(anchor.c, c), r2: rowCount - 1, c2: Math.max(anchor.c, c) }
      : { r1: 0, c1: c, r2: rowCount - 1, c2: c }
    applyRangeOp({ r: 0, c }, { r: rowCount - 1, c }, rect, opts)
  }

  function selectRow(gridRowIdx, opts = {}) {
    const r = Math.max(0, Math.min(rowCount - 1, Number(gridRowIdx) || 0))
    const rect = opts.extend && ranges.length > 0
      ? { r1: Math.min(anchor.r, r), c1: 0, r2: Math.max(anchor.r, r), c2: colCount - 1 }
      : { r1: r, c1: 0, r2: r, c2: colCount - 1 }
    applyRangeOp({ r, c: 0 }, { r, c: colCount - 1 }, rect, opts)
  }

  function selectAll() {
    if (rowCount === 0) return
    anchor = { r: 0, c: 0 }; focus = { r: rowCount - 1, c: colCount - 1 }
    ranges = [{ r1: 0, c1: 0, r2: rowCount - 1, c2: colCount - 1 }]
    paintSelection()
  }

  function handleEscape() {
    if (rowCount === 0 || isSingleLogicalCell()) return false
    focus = { ...anchor }
    ranges = [expandRangeForMerges({ r1: anchor.r, c1: anchor.c, r2: anchor.r, c2: anchor.c }, gridMerges)]
    paintSelection()
    return true
  }

  function formatCopyToast(payload) {
    if (!payload.isMulti) return `已复制 ${payload.rangeRef} 单元格内容`
    if (payload.ranges.length > 1) return `已复制 ${payload.rangeRef}（共 ${payload.cellCount} 个单元格）`
    return `已复制 ${payload.rangeRef}（${payload.rowCount}×${payload.colCount} 单元格）`
  }

  async function copySelection() {
    const payload = getSelectionPayload()
    if (!payload) return false
    const ok = await copyTextToClipboard(payload.text)
    if (ok) onShowToast?.(formatCopyToast(payload), 'ok')
    return ok
  }

  function resolveHit(targetEl, clientX, clientY) {
    let hit = targetEl
    if (typeof document !== 'undefined' && typeof document.elementFromPoint === 'function' && Number.isFinite(clientX) && Number.isFinite(clientY)) {
      const atPt = document.elementFromPoint(clientX, clientY)
      if (atPt) hit = atPt
    }
    const cellNode = closestAttrNode(hit, (n) => n.dataset?.gridRow !== undefined && n.dataset?.gridCol !== undefined)
    if (cellNode) return { kind: 'cell', r: Number(cellNode.dataset.gridRow), c: Number(cellNode.dataset.gridCol) }
    const colNode = closestAttrNode(hit, (n) => n.tagName === 'TH' && n.dataset?.colIdx !== undefined)
    if (colNode) return { kind: 'col', c: Number(colNode.dataset.colIdx) }
    const rowNode = closestAttrNode(hit, (n) => n.dataset?.rowHeader !== undefined)
    if (rowNode) return { kind: 'row', r: Number(rowNode.dataset.rowHeader) }
    const cornerNode = closestAttrNode(hit, (n) => n.dataset?.sheetSelectAll === '1')
    return cornerNode ? { kind: 'all' } : null
  }

  function resolveClampedDragHit(fallbackTarget, clientX, clientY) {
    if (typeof scrollWrap.getBoundingClientRect !== 'function' || !Number.isFinite(clientX) || !Number.isFinite(clientY)) {
      return resolveHit(fallbackTarget, clientX, clientY)
    }
    const box = scrollWrap.getBoundingClientRect()
    if (!(box.width > 0 && box.height > 0)) return resolveHit(fallbackTarget, clientX, clientY)
    const letterTr = table.querySelector?.('thead tr.v5-sheet-col-letters')
    const letterH = Number(letterTr?.getBoundingClientRect?.().height || letterTr?.offsetHeight || 24)
    const cornerEl = letterTr?.querySelector?.('.v5-row-corner')
    const rowNumW = Number(cornerEl?.getBoundingClientRect?.().width || cornerEl?.offsetWidth || 44)
    const sbRight = Math.max(18, (Number(scrollWrap.offsetWidth) || 0) - (Number(scrollWrap.clientWidth) || 0) + 4)
    const sbBottom = Math.max(18, (Number(scrollWrap.offsetHeight) || 0) - (Number(scrollWrap.clientHeight) || 0) + 4)
    let stickyTopH = letterH
    const curScrollTop = Number(scrollWrap.scrollTop || 0)
    if (curScrollTop > 0) {
      for (const hTr of table.querySelectorAll?.('thead tr.v5-sheet-col-headers') || []) {
        stickyTopH += Number(hTr.getBoundingClientRect?.().height || hTr.offsetHeight || 34)
      }
    } else {
      for (const bTr of table.querySelectorAll?.('thead tr.v5-sheet-banner-row') || []) {
        stickyTopH += Number(bTr.getBoundingClientRect?.().height || bTr.offsetHeight || 0)
      }
    }
    const freezeExtraW = table.classList?.contains('is-freeze-col1') && Number(scrollWrap.scrollLeft || 0) > 0
      ? Number(letterThs[0]?.getBoundingClientRect?.().width || 0)
      : 0
    const clampVal = (v, lo, hi) => (lo <= hi ? Math.max(lo, Math.min(hi, v)) : lo)
    let px = clientX
    let py = clientY
    if (dragMode === 'col') {
      px = clampVal(clientX, box.left + rowNumW + freezeExtraW + 4, box.right - sbRight)
      py = box.top + Math.min(12, Math.max(4, letterH / 2))
    } else if (dragMode === 'row') {
      px = box.left + Math.min(20, Math.max(6, rowNumW / 2))
      py = clampVal(clientY, box.top + stickyTopH + 4, box.bottom - sbBottom)
    } else {
      px = clampVal(clientX, box.left + rowNumW + freezeExtraW + 4, box.right - sbRight)
      py = clampVal(clientY, box.top + stickyTopH + 4, box.bottom - sbBottom)
    }
    return resolveHit(null, px, py) || resolveHit(fallbackTarget, clientX, clientY)
  }

  function extendDragToHit(hit) {
    if (!hit || !dragging) return
    if (dragMode === 'cell' && hit.kind === 'cell' && (focus.r !== hit.r || focus.c !== hit.c)) {
      dragMoved = true; selectSingle(hit.r, hit.c, { extend: true })
    } else if (dragMode === 'col') {
      const col = hit.kind === 'col' || hit.kind === 'cell' ? hit.c : null
      if (col !== null && col !== focus.c) { dragMoved = true; selectColumn(col, { extend: true }) }
    } else if (dragMode === 'row') {
      const row = hit.kind === 'row' || hit.kind === 'cell' ? hit.r : null
      if (row !== null && row !== focus.r) { dragMoved = true; selectRow(row, { extend: true }) }
    }
  }

  function stopEdgeScroll() {
    if (autoScrollRaf !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(autoScrollRaf)
    autoScrollRaf = null
  }

  function stepEdgeAutoScroll() {
    autoScrollRaf = null
    if (!dragging || typeof scrollWrap.getBoundingClientRect !== 'function') return
    const box = scrollWrap.getBoundingClientRect()
    if (!(box.width > 0 && box.height > 0)) return
    const { x, y } = lastPointerPos
    const leftZone = Math.max(EDGE_SCROLL_ZONE_PX, 44)
    const topZone = Math.max(EDGE_SCROLL_ZONE_PX, 36)
    const speed = (d, zone = EDGE_SCROLL_ZONE_PX) => Math.round(EDGE_SCROLL_MIN_PX + (1 - Math.max(0, d) / zone) * (EDGE_SCROLL_MAX_PX - EDGE_SCROLL_MIN_PX))
    const dy = y < box.top + topZone ? -speed(y - box.top, topZone) : y > box.bottom - EDGE_SCROLL_ZONE_PX ? speed(box.bottom - y) : 0
    const dx = x < box.left + leftZone ? -speed(x - box.left, leftZone) : x > box.right - EDGE_SCROLL_ZONE_PX ? speed(box.right - x) : 0
    if (dx !== 0 || dy !== 0) {
      scrollWrap.scrollLeft += dx; scrollWrap.scrollTop += dy
      extendDragToHit(resolveClampedDragHit(null, x, y))
      if (typeof requestAnimationFrame === 'function') autoScrollRaf = requestAnimationFrame(stepEdgeAutoScroll)
    }
  }

  function stopDrag() {
    dragging = false; dragMode = null; stopEdgeScroll()
    if (activeDragCleanup) { activeDragCleanup(); activeDragCleanup = null }
    if (skipClickTimer) clearTimeout(skipClickTimer)
    skipClickTimer = setTimeout(() => { skipNextClick = false }, 0)
  }

  function applyInteraction(hit, e, startDrag) {
    if (!hit) return
    const extend = Boolean(e?.shiftKey), add = Boolean((e?.ctrlKey || e?.metaKey) && !extend)
    if (hit.kind === 'all') { selectAll(); return }
    if (hit.kind === 'col') { selectColumn(hit.c, { extend, add }); if (startDrag) { dragging = true; dragMode = 'col' }; return }
    if (hit.kind === 'row') { selectRow(hit.r, { extend, add }); if (startDrag) { dragging = true; dragMode = 'row' }; return }
    selectSingle(hit.r, hit.c, { extend, add })
    if (startDrag) { dragging = true; dragMode = 'cell' }
  }

  function onPointerDown(e) {
    if (isResizerTarget(e?.target)) return
    const btn = e?.button ?? 0
    const hit = resolveHit(e?.target)
    if (!hit) return
    if (btn === 2) { if (hit.kind === 'cell' && !isPointInRanges(hit.r, hit.c, ranges)) selectSingle(hit.r, hit.c); return }
    if (btn !== 0) return
    e?.preventDefault?.()
    try { typeof window !== 'undefined' && window.getSelection?.()?.removeAllRanges?.() } catch { /* ignore */ }
    scrollWrap.focus?.({ preventScroll: true })
    dragMoved = false; lastPointerHitKey = hitKey(hit); skipNextClick = true
    applyInteraction(hit, e, true)
    if (!dragging) return

    lastPointerPos = { x: Number(e?.clientX) || 0, y: Number(e?.clientY) || 0 }
    const host = (typeof window !== 'undefined' && window.addEventListener) ? window : document
    const onMove = (me) => {
      if (!dragging) return
      lastPointerPos = { x: Number(me?.clientX) || 0, y: Number(me?.clientY) || 0 }
      const rawHit = resolveHit(me?.target, me?.clientX, me?.clientY)
      const hitMatchesMode = rawHit && (
        (dragMode === 'cell' && rawHit.kind === 'cell') ||
        (dragMode === 'col' && (rawHit.kind === 'col' || rawHit.kind === 'cell')) ||
        (dragMode === 'row' && (rawHit.kind === 'row' || rawHit.kind === 'cell'))
      )
      extendDragToHit(hitMatchesMode ? rawHit : resolveClampedDragHit(me?.target, me?.clientX, me?.clientY))
      if (autoScrollRaf === null && typeof requestAnimationFrame === 'function') autoScrollRaf = requestAnimationFrame(stepEdgeAutoScroll)
    }
    const onUp = () => stopDrag()
    host?.addEventListener?.('pointermove', onMove)
    host?.addEventListener?.('pointerup', onUp)
    host?.addEventListener?.('pointercancel', onUp)
    activeDragCleanup = () => {
      host?.removeEventListener?.('pointermove', onMove)
      host?.removeEventListener?.('pointerup', onUp)
      host?.removeEventListener?.('pointercancel', onUp)
    }
  }

  function onClick(e) {
    if (isResizerTarget(e?.target)) return
    const hit = resolveHit(e?.target)
    if (skipNextClick) { skipNextClick = false; if (!hit || dragMoved || hitKey(hit) === lastPointerHitKey) return }
    if (!hit) return
    scrollWrap.focus?.({ preventScroll: true })
    applyInteraction(hit, e, false)
  }

  function onContextMenu(e) {
    const hit = resolveHit(e?.target)
    if (hit?.kind === 'cell' && !isPointInRanges(hit.r, hit.c, ranges)) selectSingle(hit.r, hit.c)
  }

  function stepFocus(dr, dc) {
    const curM = mergeLookup.get(`${focus.r},${focus.c}`)
    const nr = dr > 0 ? (curM ? curM.r2 : focus.r) + 1 : dr < 0 ? (curM ? curM.r1 : focus.r) - 1 : focus.r
    const nc = dc > 0 ? (curM ? curM.c2 : focus.c) + 1 : dc < 0 ? (curM ? curM.c1 : focus.c) - 1 : focus.c
    return clampPos(nr, nc)
  }

  function scrollCellIntoView(pos) {
    const m = mergeLookup.get(`${pos.r},${pos.c}`)
    cellElMap.get(`${m ? m.masterR : pos.r},${m ? m.masterC : pos.c}`)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }

  function lastPopulatedColInRow(r) {
    const rowArr = gridRows[r] ? rawRows[gridRows[r].globalRow] : null
    if (!Array.isArray(rowArr)) return colCount - 1
    for (let c = Math.min(colCount - 1, rowArr.length - 1); c >= 0; c -= 1) if (String(rowArr[c] ?? '').trim() !== '') return c
    return colCount - 1
  }

  function lastPopulatedPos() {
    for (let r = rowCount - 1; r >= 0; r -= 1) {
      const rowArr = gridRows[r] ? rawRows[gridRows[r].globalRow] : null
      if (!Array.isArray(rowArr)) continue
      for (let c = Math.min(colCount - 1, rowArr.length - 1); c >= 0; c -= 1) if (String(rowArr[c] ?? '').trim() !== '') return { r, c }
    }
    return { r: Math.max(0, rowCount - 1), c: colCount - 1 }
  }

  function onKeyDown(e) {
    if (!e || rowCount === 0) return
    const key = String(e.key || ''), mod = Boolean(e.ctrlKey || e.metaKey), lower = key.toLowerCase()
    if (mod && lower === 'a') { e.preventDefault?.(); e.stopPropagation?.(); selectAll(); return }
    if (mod && lower === 'c') { e.preventDefault?.(); e.stopPropagation?.(); void copySelection(); return }
    if (key === 'Escape') {
      if (typeof document !== 'undefined' && document.body?.querySelector?.('.v5-sel-annot-popover, .v5-ctx-menu, .v5-sel-toolbar')) return
      if (handleEscape()) { e.preventDefault?.(); e.stopPropagation?.(); e.stopImmediatePropagation?.() }
      return
    }
    let next = null
    if (key === 'ArrowUp') next = stepFocus(-1, 0)
    else if (key === 'ArrowDown') next = stepFocus(1, 0)
    else if (key === 'ArrowLeft') next = stepFocus(0, -1)
    else if (key === 'ArrowRight') next = stepFocus(0, 1)
    else if (key === 'Home') next = mod ? { r: 0, c: 0 } : { r: focus.r, c: 0 }
    else if (key === 'End') next = mod ? lastPopulatedPos() : { r: focus.r, c: lastPopulatedColInRow(focus.r) }
    else if (key === 'PageUp' || key === 'PageDown') {
      const step = Math.max(5, Math.floor((Number(scrollWrap.clientHeight) || 360) / 34) - 1)
      next = clampPos(focus.r + (key === 'PageDown' ? step : -step), focus.c)
    } else if (key === 'Tab') {
      e.preventDefault?.()
      const dir = e.shiftKey ? -1 : 1
      if (!isSingleLogicalCell() && ranges.length === 1) {
        const b = ranges[0]
        let nr = anchor.r, nc = anchor.c + dir
        if (nc > b.c2) { nc = b.c1; nr = nr + 1 > b.r2 ? b.r1 : nr + 1 }
        else if (nc < b.c1) { nc = b.c2; nr = nr - 1 < b.r1 ? b.r2 : nr - 1 }
        anchor = { r: nr, c: nc }; focus = { r: nr, c: nc }; paintSelection(); scrollCellIntoView(anchor)
      } else {
        let nr = focus.r, nc = focus.c + dir
        if (nc >= colCount) { nc = 0; nr = Math.min(rowCount - 1, nr + 1) }
        else if (nc < 0) { nc = colCount - 1; nr = Math.max(0, nr - 1) }
        selectSingle(nr, nc); scrollCellIntoView(focus)
      }
      return
    }
    if (next) { e.preventDefault?.(); selectSingle(next.r, next.c, { extend: Boolean(e.shiftKey) }); scrollCellIntoView(focus) }
  }

  function onCopyEvent(e) {
    if (rowCount === 0) return
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null
    if (activeEl && activeEl !== scrollWrap && !closestAttrNode(activeEl, (n) => n === scrollWrap)) return
    const payload = getSelectionPayload()
    if (!payload || !e?.clipboardData?.setData) return
    e.preventDefault?.()
    e.clipboardData.setData('text/plain', payload.text)
    const now = Date.now()
    if (now - lastCopyEventTs > 150) {
      lastCopyEventTs = now
      onShowToast?.(formatCopyToast(payload), 'ok')
    }
  }

  const theadEl = table.querySelector?.('thead') || null
  const tbodyEl = table.querySelector?.('tbody') || null
  table.addEventListener?.('pointerdown', onPointerDown)
  if (tbodyEl) tbodyEl.addEventListener?.('click', onClick)
  else table.addEventListener?.('click', onClick)
  if (theadEl) theadEl.addEventListener?.('click', onClick)
  table.addEventListener?.('contextmenu', onContextMenu)
  scrollWrap.addEventListener?.('keydown', onKeyDown)
  scrollWrap.addEventListener?.('copy', onCopyEvent)
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') document.addEventListener('copy', onCopyEvent)

  paintSelection()

  return {
    selectCellByBodyRow(bodyRowIdx, colIdx) {
      const idx = gridRows.findIndex((g) => g.kind === 'body' && g.bodyRowIdx === bodyRowIdx)
      if (idx >= 0) selectSingle(idx, colIdx)
    },
    selectSingle, selectColumn, selectRow, selectAll, handleEscape, copySelection, getSelectedCell,
    getRanges: () => ranges.map((x) => ({ ...x })),
    getSelectionPayload,
    destroy() {
      stopDrag()
      if (skipClickTimer) clearTimeout(skipClickTimer)
      table.removeEventListener?.('pointerdown', onPointerDown)
      if (tbodyEl) tbodyEl.removeEventListener?.('click', onClick)
      else table.removeEventListener?.('click', onClick)
      if (theadEl) theadEl.removeEventListener?.('click', onClick)
      table.removeEventListener?.('contextmenu', onContextMenu)
      scrollWrap.removeEventListener?.('keydown', onKeyDown)
      scrollWrap.removeEventListener?.('copy', onCopyEvent)
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') document.removeEventListener('copy', onCopyEvent)
    },
  }
}
