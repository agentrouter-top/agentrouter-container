// Excel-Native Interactive Controls for XuZhang V5 Porcelain Sheet Grid:
//   - Drag Column-Width Resize (52..960px) + Double-Click Auto-Fit (72..480px) backed by <colgroup><col>
//   - Drag Row-Height Resize (28..480px) + Double-Click Reset to auto
//   - Table Zoom Scale Control (- | 100% | + & quick presets 50%/75%/100%/125%) via CSS --v5-sheet-zoom
//   - Freeze First Column (`冻结首列`) toggle
//   - Top Cell Detail / Formula Bar (`.v5-sheet-detail-bar`) with full text inspect/expand + 1-click copy
// Strictly safe DOM node construction — ZERO unsafe HTML strings, ZERO frosted blur.

import { copyTextToClipboard, el } from './dom-utils.js'

export const SHEET_COL_MIN_PX = 52
export const SHEET_COL_MAX_PX = 960
export const SHEET_COL_AUTOFIT_MIN_PX = 72
export const SHEET_COL_AUTOFIT_MAX_PX = 480
export const SHEET_ROW_MIN_PX = 28
export const SHEET_ROW_MAX_PX = 480
export const SHEET_ROW_NUM_WIDTH_PX = 44
export const SHEET_ZOOM_PRESETS = [0.5, 0.75, 1.0, 1.25]
export const SHEET_ZOOM_MIN = 0.5
export const SHEET_ZOOM_MAX = 1.5
export const SHEET_ZOOM_STEP = 0.25

const WIDE_CHAR_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFFEF]/

export function clampNumber(val, min, max) {
  const n = Number(val)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : min
}

export function setSafeCssVar(targetEl, propName, value) {
  if (!targetEl?.style) return
  if (typeof targetEl.style.setProperty === 'function') targetEl.style.setProperty(propName, String(value))
  else targetEl.style[propName] = String(value)
}

export function parseNumericCell(val) {
  const s = String(val ?? '').trim()
  if (!s) return null
  const cleaned = s.replace(/[¥￥$€£,，%\s]/g, '').replace(/−/g, '-')
  if (!/^-?\d+(?:\.\d+)?$/.test(cleaned)) return null
  const num = Number(cleaned)
  return Number.isFinite(num) ? num : null
}

export function fmtCount(n) {
  return Math.max(0, Number(n) || 0).toLocaleString('en-US')
}

export function normalizeSheetModel(s, idx) {
  const rows = Array.isArray(s?.rows) ? s.rows : []
  const merges = Array.isArray(s?.merges) ? s.merges : []
  const maxRowLen = rows.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0)
  return {
    name: s?.name || `工作表 ${idx + 1}`,
    rows,
    merges,
    totalRows: Math.max(Number(s?.totalRows) || 0, rows.length),
    totalCols: Math.max(Number(s?.totalCols) || 0, maxRowLen),
  }
}

export function collectBannerText(rows, startRow, endRow, colCount) {
  const parts = []
  for (let r = startRow; r <= endRow; r += 1) {
    const row = rows[r]
    if (!Array.isArray(row)) continue
    const lim = Math.min(row.length, colCount)
    for (let c = 0; c < lim; c += 1) {
      const txt = String(row[c] ?? '').trim()
      if (txt && !parts.includes(txt)) parts.push(txt)
    }
  }
  return parts.join(' · ')
}

export function measureSheetTextWidthPx(rawText) {
  const str = String(rawText ?? '')
  if (!str) return 0
  let maxLinePx = 0
  for (const line of str.split(/\r?\n/)) {
    let linePx = 0
    for (let i = 0; i < line.length; i += 1) linePx += WIDE_CHAR_RE.test(line[i]) ? 12.6 : 7.1
    if (linePx > maxLinePx) maxLinePx = linePx
  }
  return maxLinePx
}

export function computeAutoFitColumnWidth(colIdx, rawRows, { headerStart = -1, headerEnd = -1, bodyStart = 0 } = {}) {
  const rows = Array.isArray(rawRows) ? rawRows : []
  let maxPx = 24
  if (headerStart >= 0 && headerEnd >= headerStart) {
    for (let r = headerStart; r <= Math.min(headerEnd, rows.length - 1); r += 1) {
      maxPx = Math.max(maxPx, measureSheetTextWidthPx(rows[r]?.[colIdx]) * 1.04)
    }
  }
  const bodyLimit = Math.min(rows.length, Math.max(0, bodyStart) + 400)
  for (let r = Math.max(0, bodyStart); r < bodyLimit; r += 1) {
    maxPx = Math.max(maxPx, measureSheetTextWidthPx(rows[r]?.[colIdx]))
  }
  return Math.round(clampNumber(maxPx + 28, SHEET_COL_AUTOFIT_MIN_PX, SHEET_COL_AUTOFIT_MAX_PX))
}

export function computeInitialColumnWidths(visibleCols, rawRows, struct, savedColWidths) {
  const rows = Array.isArray(rawRows) ? rawRows : []
  const bodyStart = Math.max(0, Number(struct?.bodyStart) || 0)
  const sampleEnd = Math.min(rows.length, bodyStart + 40)
  const widths = []
  for (let c = 0; c < visibleCols; c += 1) {
    const saved = savedColWidths?.get(c)
    if (Number.isFinite(saved) && saved >= SHEET_COL_MIN_PX) {
      widths.push(Math.round(clampNumber(saved, SHEET_COL_MIN_PX, SHEET_COL_MAX_PX)))
      continue
    }
    let maxPx = 44
    if (struct?.headerStart >= 0 && struct?.headerEnd >= struct.headerStart) {
      for (let r = struct.headerStart; r <= Math.min(struct.headerEnd, rows.length - 1); r += 1) {
        maxPx = Math.max(maxPx, measureSheetTextWidthPx(rows[r]?.[c]))
      }
    }
    for (let r = bodyStart; r < sampleEnd; r += 1) {
      maxPx = Math.max(maxPx, measureSheetTextWidthPx(rows[r]?.[c]))
    }
    widths.push(Math.round(clampNumber(maxPx + 26, 76, 260)))
  }
  return widths
}

export function computeSheetFitZoom(viewportWidth, colWidths, rowNumWidth = SHEET_ROW_NUM_WIDTH_PX) {
  const availW = Math.max(240, Number(viewportWidth) || 0)
  const widths = Array.isArray(colWidths) ? colWidths : []
  if (widths.length === 0) return 1.0
  let totalBaseW = Number(rowNumWidth) || SHEET_ROW_NUM_WIDTH_PX
  for (const w of widths) totalBaseW += clampNumber(w || 110, SHEET_COL_MIN_PX, SHEET_COL_MAX_PX)
  if (totalBaseW <= availW) return 1.0
  return Math.round(clampNumber((availW - 4) / totalBaseW, SHEET_ZOOM_MIN, 1.0) * 100) / 100
}

export function buildSheetColgroup({ visibleCols, colWidths, zoom = 1 }) {
  const colgroupEl = el('colgroup')
  colgroupEl.appendChild(el('col', { className: 'v5-sheet-col-rownum', style: { width: `${SHEET_ROW_NUM_WIDTH_PX}px` } }))
  const colEls = []
  for (let c = 0; c < visibleCols; c += 1) {
    const baseW = clampNumber(colWidths[c] || 110, SHEET_COL_MIN_PX, SHEET_COL_MAX_PX)
    const colEl = el('col', { dataset: { colIdx: String(c) }, style: { width: `${Math.max(26, Math.round(baseW * zoom))}px` } })
    colEls.push(colEl)
    colgroupEl.appendChild(colEl)
  }

  function applyWidths(tableEl, nextZoom = zoom) {
    const z = clampNumber(nextZoom, SHEET_ZOOM_MIN, SHEET_ZOOM_MAX)
    let totalW = SHEET_ROW_NUM_WIDTH_PX
    for (let c = 0; c < colEls.length; c += 1) {
      const scaledW = Math.max(26, Math.round(clampNumber(colWidths[c] || 110, SHEET_COL_MIN_PX, SHEET_COL_MAX_PX) * z))
      colEls[c].style.width = `${scaledW}px`
      totalW += scaledW
    }
    if (tableEl?.style) {
      tableEl.style.width = `${totalW}px`
      setSafeCssVar(tableEl, '--v5-sheet-zoom', z)
    }
    return totalW
  }

  return { colgroupEl, colEls, applyWidths }
}

function getPointerHost() {
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') return window
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') return document
  return null
}

function bindPointerDrag(handle, { bodyClass, onStart, onMove, onDoubleClick, registerCleanup }) {
  let activeCleanup = null
  const stopDrag = () => { if (activeCleanup) { activeCleanup(); activeCleanup = null } }

  handle.addEventListener('click', (e) => { e?.stopPropagation?.() })
  handle.addEventListener('dblclick', (e) => {
    e?.preventDefault?.()
    e?.stopPropagation?.()
    stopDrag()
    onDoubleClick?.()
  })
  handle.addEventListener('pointerdown', (e) => {
    e?.preventDefault?.()
    e?.stopPropagation?.()
    stopDrag()
    const ctx = onStart(e)
    const host = getPointerHost()
    handle.classList.add('is-resizing')
    if (typeof document !== 'undefined') document.body?.classList?.add(bodyClass)
    if (typeof handle.setPointerCapture === 'function' && e?.pointerId !== undefined) {
      try { handle.setPointerCapture(e.pointerId) } catch { /* ignore */ }
    }
    const moveHandler = (moveEvt) => onMove(moveEvt, ctx)
    const upHandler = () => stopDrag()
    host?.addEventListener('pointermove', moveHandler)
    host?.addEventListener('pointerup', upHandler)
    host?.addEventListener('pointercancel', upHandler)
    activeCleanup = () => {
      handle.classList.remove('is-resizing')
      if (typeof document !== 'undefined') document.body?.classList?.remove(bodyClass)
      host?.removeEventListener('pointermove', moveHandler)
      host?.removeEventListener('pointerup', upHandler)
      host?.removeEventListener('pointercancel', upHandler)
      if (typeof handle.releasePointerCapture === 'function' && e?.pointerId !== undefined) {
        try { handle.releasePointerCapture(e.pointerId) } catch { /* ignore */ }
      }
    }
  })
  registerCleanup?.(stopDrag)
}

export function attachColumnResizeHandle({ th, colIdx, colLetter, getColWidth, setColWidth, getZoom, onAutoFit, registerCleanup }) {
  const handle = el('span', {
    className: 'v5-sheet-col-resizer',
    role: 'separator',
    'aria-orientation': 'vertical',
    'aria-label': `调整第 ${colLetter} 列宽`,
    title: '拖动调整列宽，双击自动适配',
    dataset: { colResizer: String(colIdx) },
  })
  bindPointerDrag(handle, {
    bodyClass: 'v5-sheet-col-resizing',
    onStart: (e) => ({
      startX: Number(e?.clientX) || 0,
      startW: clampNumber(getColWidth(colIdx), SHEET_COL_MIN_PX, SHEET_COL_MAX_PX),
      zoom: clampNumber(getZoom?.() || 1, SHEET_ZOOM_MIN, SHEET_ZOOM_MAX),
    }),
    onMove: (e, { startX, startW, zoom }) => {
      const nextW = Math.round(clampNumber(startW + ((Number(e?.clientX) || 0) - startX) / zoom, SHEET_COL_MIN_PX, SHEET_COL_MAX_PX))
      setColWidth(colIdx, nextW)
    },
    onDoubleClick: () => onAutoFit?.(colIdx),
    registerCleanup,
  })
  th.appendChild(handle)
  return handle
}

export function attachRowResizeHandle({ rowNumTd, tr, rowIdx, excelRow, getRowHeight, setRowHeight, resetRowHeight, registerCleanup }) {
  const handle = el('span', {
    className: 'v5-sheet-row-resizer',
    role: 'separator',
    'aria-orientation': 'horizontal',
    'aria-label': `调整第 ${excelRow} 行高`,
    title: '拖动调整行高，双击恢复自动行高',
    dataset: { rowResizer: String(rowIdx), excelRow: String(excelRow) },
  })
  bindPointerDrag(handle, {
    bodyClass: 'v5-sheet-row-resizing',
    onStart: (e) => ({
      startY: Number(e?.clientY) || 0,
      startH: clampNumber(Number(getRowHeight(rowIdx)) || Number(tr.offsetHeight) || Number(tr.getBoundingClientRect?.()?.height) || 34, SHEET_ROW_MIN_PX, SHEET_ROW_MAX_PX),
    }),
    onMove: (e, { startY, startH }) => {
      const nextH = Math.round(clampNumber(startH + ((Number(e?.clientY) || 0) - startY), SHEET_ROW_MIN_PX, SHEET_ROW_MAX_PX))
      setRowHeight(rowIdx, nextH, tr)
    },
    onDoubleClick: () => resetRowHeight?.(rowIdx, tr),
    registerCleanup,
  })
  rowNumTd.appendChild(handle)
  return handle
}

export function createSheetToolbarControls({
  initialZoom = 1.0,
  initialZoomMode = 'manual',
  initialFreeze = false,
  initialWrapMode = 'wrap',
  onZoomChange = null,
  onZoomFit = null,
  onToggleFreeze = null,
  onWrapModeChange = null,
} = {}) {
  let currentZoom = clampNumber(initialZoom, SHEET_ZOOM_MIN, SHEET_ZOOM_MAX)
  let currentZoomMode = initialZoomMode === 'fit' ? 'fit' : 'manual'
  let currentFreeze = Boolean(initialFreeze)
  let currentWrap = initialWrapMode === 'compact' ? 'compact' : 'wrap'

  const freezeBtn = el('button', {
    type: 'button',
    className: `v5-sheet-toggle-btn${currentFreeze ? ' is-active' : ''}`,
    text: '冻结首列',
    'aria-pressed': currentFreeze ? 'true' : 'false',
    title: '水平滚动时固定第一列数据',
    dataset: { sheetAction: 'freeze-col1' },
    on: { click: () => onToggleFreeze?.(!currentFreeze) },
  })
  const wrapBtn = el('button', {
    type: 'button',
    className: `v5-z-btn${currentWrap === 'wrap' ? ' is-active' : ''}`,
    text: '自动换行',
    'aria-pressed': currentWrap === 'wrap' ? 'true' : 'false',
    dataset: { sheetWrapMode: 'wrap' },
    on: { click: () => onWrapModeChange?.('wrap') },
  })
  const compactBtn = el('button', {
    type: 'button',
    className: `v5-z-btn${currentWrap === 'compact' ? ' is-active' : ''}`,
    text: '单行紧凑',
    'aria-pressed': currentWrap === 'compact' ? 'true' : 'false',
    dataset: { sheetWrapMode: 'compact' },
    on: { click: () => onWrapModeChange?.('compact') },
  })
  const wrapToggle = el('div', { className: 'v5-zoom-ctrl', role: 'group', 'aria-label': '单元格显示模式' }, wrapBtn, compactBtn)

  const stepZoom = (delta) => onZoomChange?.(Math.round(clampNumber(currentZoom + delta, SHEET_ZOOM_MIN, SHEET_ZOOM_MAX) * 100) / 100)
  const btnMinus = el('button', { type: 'button', className: 'v5-z-btn', text: '−', title: '缩小表格', dataset: { sheetZoomAction: 'minus' }, on: { click: () => stepZoom(-SHEET_ZOOM_STEP) } })
  const pctEl = el('span', { className: 'v5-z-pct', text: `${Math.round(currentZoom * 100)}%` })
  const btnPlus = el('button', { type: 'button', className: 'v5-z-btn', text: '+', title: '放大表格', dataset: { sheetZoomAction: 'plus' }, on: { click: () => stepZoom(SHEET_ZOOM_STEP) } })
  const presetBtns = SHEET_ZOOM_PRESETS.map((z) => {
    const pct = Math.round(z * 100)
    return el('button', {
      type: 'button',
      className: `v5-z-btn v5-sheet-zoom-preset${currentZoomMode !== 'fit' && Math.abs(currentZoom - z) < 0.01 ? ' is-active' : ''}`,
      text: `${pct}%`,
      dataset: { sheetZoomPreset: String(pct) },
      on: { click: () => onZoomChange?.(z) },
    })
  })
  const fitBtn = el('button', {
    type: 'button',
    className: `v5-z-btn v5-sheet-zoom-fit${currentZoomMode === 'fit' ? ' is-active' : ''}`,
    text: '自适应',
    title: '自动缩放以适配当前可视宽度',
    'aria-pressed': currentZoomMode === 'fit' ? 'true' : 'false',
    dataset: { sheetZoomFit: '1' },
    on: { click: () => onZoomFit?.() },
  })
  const zoomCtrl = el(
    'div',
    { className: 'v5-zoom-ctrl v5-sheet-zoom-ctrl', role: 'group', 'aria-label': '表格缩放比例' },
    btnMinus, pctEl, btnPlus, el('span', { className: 'v5-z-sep', 'aria-hidden': 'true' }), ...presetBtns, fitBtn,
  )

  return {
    freezeBtn,
    zoomCtrl,
    wrapToggle,
    syncZoom(nextZoom, nextMode = 'manual') {
      currentZoom = clampNumber(nextZoom, SHEET_ZOOM_MIN, SHEET_ZOOM_MAX)
      currentZoomMode = nextMode === 'fit' ? 'fit' : 'manual'
      pctEl.textContent = `${Math.round(currentZoom * 100)}%`
      presetBtns.forEach((btn, idx) => btn.classList.toggle('is-active', currentZoomMode !== 'fit' && Math.abs(currentZoom - SHEET_ZOOM_PRESETS[idx]) < 0.01))
      fitBtn.classList.toggle('is-active', currentZoomMode === 'fit')
      fitBtn.setAttribute('aria-pressed', currentZoomMode === 'fit' ? 'true' : 'false')
    },
    syncFreeze(nextFreeze) {
      currentFreeze = Boolean(nextFreeze)
      freezeBtn.classList.toggle('is-active', currentFreeze)
      freezeBtn.setAttribute('aria-pressed', currentFreeze ? 'true' : 'false')
    },
    syncWrapMode(nextMode) {
      currentWrap = nextMode === 'compact' ? 'compact' : 'wrap'
      wrapBtn.classList.toggle('is-active', currentWrap === 'wrap')
      wrapBtn.setAttribute('aria-pressed', currentWrap === 'wrap' ? 'true' : 'false')
      compactBtn.classList.toggle('is-active', currentWrap === 'compact')
      compactBtn.setAttribute('aria-pressed', currentWrap === 'compact' ? 'true' : 'false')
    },
  }
}

export function createCellDetailBar({ onShowToast = null, onCopySelection = null, onQuoteSelection = null } = {}) {
  let currentRef = '—'
  let currentText = ''
  let currentIsRange = false
  let expanded = false
  let copyTimer = null

  const refEl = el('span', { className: 'v5-sheet-detail-ref', text: '—', title: '当前选中单元格或区域位置' })
  const valueEl = el('div', {
    className: 'v5-sheet-detail-value is-empty',
    text: '点击或拖动选择单元格查看完整内容',
    role: 'textbox',
    'aria-readonly': 'true',
    'aria-label': '单元格完整内容',
    on: { click: () => { if (currentText.includes('\n') || currentText.length > 60) setExpanded(!expanded) } },
  })
  const expandBtn = el('button', {
    type: 'button', className: 'v5-sheet-detail-expand is-hidden', text: '展开',
    dataset: { sheetAction: 'expand-detail' }, on: { click: () => setExpanded(!expanded) },
  })
  const copyBtn = el('button', {
    type: 'button', className: 'v5-sheet-detail-copy', text: '复制', dataset: { sheetAction: 'copy-cell' },
    on: {
      click: async () => {
        const ok = currentIsRange && typeof onCopySelection === 'function'
          ? await onCopySelection()
          : await copyTextToClipboard(currentText)
        if (!ok) return
        copyBtn.textContent = '已复制'
        copyBtn.classList.add('is-copied')
        if (!currentIsRange || typeof onCopySelection !== 'function') onShowToast?.(`已复制 ${currentRef} 单元格内容`, 'ok')
        if (copyTimer) clearTimeout(copyTimer)
        copyTimer = setTimeout(() => { copyBtn.textContent = currentIsRange ? '复制区域' : '复制'; copyBtn.classList.remove('is-copied') }, 1500)
      },
    },
  })
  const quoteBtn = typeof onQuoteSelection === 'function'
    ? el('button', {
        type: 'button', className: 'v5-sheet-detail-quote', text: '引用到对话',
        dataset: { sheetAction: 'quote-selection' },
        on: { click: () => onQuoteSelection() },
      })
    : null

  const barEl = el(
    'div',
    { className: 'v5-sheet-detail-bar', role: 'region', 'aria-label': '单元格内容详情栏' },
    refEl, valueEl, el('div', { className: 'v5-sheet-detail-actions' }, expandBtn, copyBtn, quoteBtn),
  )

  function setExpanded(next) {
    expanded = Boolean(next)
    barEl.classList.toggle('is-expanded', expanded)
    expandBtn.textContent = expanded ? '收起' : '展开'
  }

  return {
    el: barEl,
    setExpanded,
    isExpanded: () => expanded,
    getCurrent: () => ({ cellRef: currentRef, text: currentText }),
    update({ cellRef = '—', text = '', isRange = false } = {}) {
      currentRef = String(cellRef || '—')
      currentText = String(text ?? '')
      currentIsRange = Boolean(isRange)
      refEl.textContent = currentRef
      valueEl.textContent = currentText || '（空单元格）'
      valueEl.title = currentText
      valueEl.classList.toggle('is-empty', !currentText)
      if (!copyBtn.classList.contains('is-copied')) copyBtn.textContent = currentIsRange ? '复制区域' : '复制'
      const isLong = currentText.includes('\n') || currentText.length > 60
      expandBtn.classList.toggle('is-hidden', !isLong)
      if (!isLong && expanded) setExpanded(false)
    },
    destroy() { if (copyTimer) clearTimeout(copyTimer) },
  }
}
