// Excel/CSV Porcelain Sheet Grid & Markdown/Code Typographic Reader for XuZhang V5.
//   3. Excel / CSV: Hairline porcelain grid, <mergeCells> rowspan/colspan, smart title banner,
//      progressive row/col loading (zero silent loss), wrap/compact toggle, bottom sheet tabs
//   4. Markdown / Code / Plaintext: Elevated porcelain reader + light syntax code block with line numbers
// Strictly safe DOM node construction — ZERO innerHTML XSS, ZERO green Excel clone chrome.

import {
  buildSectionMergeMap,
  detectSheetStructure,
  isLegacyXlsBuffer,
  parseCsvBufferAsync,
  parseXlsxBuffer,
} from '../../modules/sheet-ooxml.js'
import {
  copyTextToClipboard,
  el,
  flashFocusPulse,
  getExt,
  normalizeTextForMatch,
} from './dom-utils.js'
import {
  SHEET_COL_MAX_PX,
  SHEET_COL_MIN_PX,
  SHEET_ROW_MAX_PX,
  SHEET_ROW_MIN_PX,
  SHEET_ZOOM_MAX,
  SHEET_ZOOM_MIN,
  attachColumnResizeHandle,
  attachRowResizeHandle,
  buildSheetColgroup,
  clampNumber,
  collectBannerText,
  computeAutoFitColumnWidth,
  computeInitialColumnWidths,
  computeSheetFitZoom,
  createCellDetailBar,
  createSheetToolbarControls,
  fmtCount,
  normalizeSheetModel,
  parseNumericCell,
  setSafeCssVar,
} from './sheet-interactions.js'
import { createSheetSelectionController, serializeWholeSheetToTsv } from './sheet-selection.js'
import { renderUniversalMarkdown } from './readme-briefing.js'

export { buildSectionMergeMap, detectSheetStructure }
export const DEFAULT_VISIBLE_COLS = 100
export const SHEET_ROW_CHUNK_SIZE = 1000

export function columnIndexToExcelLetter(index) {
  let n = Math.max(0, Number(index) || 0)
  let out = ''
  while (n >= 0) {
    out = String.fromCharCode(65 + (n % 26)) + out
    n = Math.floor(n / 26) - 1
  }
  return out
}

export async function mountV5SpreadsheetViewer(
  container,
  { file, fetchBuffer, fetchText, sheets: preloadedSheets = null, onSheetsParsed = null, downloadUrl = '#', onShowToast = null, onQuoteSelection = null } = {},
) {
  let destroyed = false
  let sheets = Array.isArray(preloadedSheets)
    ? preloadedSheets.map((s, idx) => normalizeSheetModel(s, idx))
    : null
  let activeSheetIdx = 0
  let selectedCell = { row: 0, col: 0 }
  let selectedGridRow = null
  let parseError = ''
  let wrapMode = 'wrap' // 'wrap' (default) | 'compact'
  let sheetZoom = 1.0, sheetZoomMode = 'manual', freezeCol1 = false
  let visibleBodyLimit = SHEET_ROW_CHUNK_SIZE, showAllCols = false
  let currentTableEl = null, currentColgroup = null, currentColWidths = []
  let currentStats = { totalRows: 0, totalCols: 0, visibleRows: 0, visibleCols: 0 }
  const colWidthsBySheet = new Map(), rowHeightsBySheet = new Map(), activeInteractionCleanups = []
  let syncStickyHeadersFn = null, activeSelectionCtrl = null

  function clearInteractionCleanups() {
    while (activeInteractionCleanups.length > 0) {
      try { activeInteractionCleanups.pop()?.() } catch { /* ignore */ }
    }
  }
  function getSheetColWidthMap(idx) {
    if (!colWidthsBySheet.has(idx)) colWidthsBySheet.set(idx, new Map())
    return colWidthsBySheet.get(idx)
  }
  function getSheetRowHeightMap(idx) {
    if (!rowHeightsBySheet.has(idx)) rowHeightsBySheet.set(idx, new Map())
    return rowHeightsBySheet.get(idx)
  }

  if (!sheets) {
    const ext = getExt(file?.filename || file?.path)
    try {
      if (ext === '.xlsx' || ext === '.xls') {
        const buf = await fetchBuffer()
        if (isLegacyXlsBuffer(buf)) {
          throw new Error('旧版二进制 .xls 格式暂不支持在线解析，请下载或转为 .xlsx 查看。')
        }
        const wb = await parseXlsxBuffer(buf, { formatNumbers: true })
        sheets = (wb?.sheets || []).map((s, idx) => normalizeSheetModel(s, idx))
        if (sheets.length > 0) onSheetsParsed?.(sheets)
      } else {
        const rawInput = typeof fetchBuffer === 'function'
          ? await fetchBuffer()
          : new TextEncoder().encode(String((await fetchText?.()) || ''))
        const raw = await parseCsvBufferAsync(rawInput, { delimiter: ext === '.tsv' ? '\t' : ',' })
        const baseName = String(file?.filename || '数据表').replace(/\.[^.]+$/, '')
        sheets = [normalizeSheetModel({ name: baseName || '数据表', rows: raw, merges: [] }, 0)]
        if (sheets.length > 0) onSheetsParsed?.(sheets)
      }
    } catch (err) {
      parseError = err?.message || '表格解析失败'
      sheets = []
    }
  }

  if (destroyed) return { destroy() {} }
  if (!Array.isArray(sheets)) sheets = []

  const shell = el('div', { className: 'v5-viewer-shell', dataset: { v5Viewer: 'spreadsheet' } })
  const indEl = el('span', { className: 'v5-vb-ind' })

  function setWrapMode(nextMode) {
    wrapMode = nextMode === 'compact' ? 'compact' : 'wrap'
    toolbarCtrls.syncWrapMode(wrapMode)
    if (currentTableEl) { currentTableEl.classList.toggle('is-compact', wrapMode === 'compact'); syncStickyHeadersFn?.() }
  }
  function applySheetZoom(nextZoom, mode = 'manual') {
    sheetZoomMode = mode === 'fit' ? 'fit' : 'manual'
    sheetZoom = Math.round(clampNumber(nextZoom, SHEET_ZOOM_MIN, SHEET_ZOOM_MAX) * 100) / 100
    toolbarCtrls.syncZoom(sheetZoom, sheetZoomMode)
    if (currentTableEl) { setSafeCssVar(currentTableEl, '--v5-sheet-zoom', sheetZoom); currentColgroup?.applyWidths(currentTableEl, sheetZoom); syncStickyHeadersFn?.() }
  }
  const fitSheetToViewport = () => applySheetZoom(computeSheetFitZoom(scrollWrap.clientWidth || 720, currentColWidths), 'fit')
  function applyFreezeCol1(nextFreeze) {
    freezeCol1 = Boolean(nextFreeze)
    toolbarCtrls.syncFreeze(freezeCol1)
    if (currentTableEl) currentTableEl.classList.toggle('is-freeze-col1', freezeCol1)
  }

  const toolbarCtrls = createSheetToolbarControls({
    initialZoom: sheetZoom, initialZoomMode: sheetZoomMode, initialFreeze: freezeCol1, initialWrapMode: wrapMode,
    onZoomChange: (z) => applySheetZoom(z, 'manual'), onZoomFit: fitSheetToViewport,
    onToggleFreeze: applyFreezeCol1, onWrapModeChange: setWrapMode,
  })
  const detailBar = createCellDetailBar({
    onShowToast,
    onCopySelection: () => activeSelectionCtrl?.copySelection?.(),
    onQuoteSelection: typeof onQuoteSelection === 'function'
      ? () => {
          const payload = activeSelectionCtrl?.getSelectionPayload?.()
          if (!payload) return
          onQuoteSelection({
            fileId: String(file?.id || 'sheet'),
            filename: String(file?.filename || '电子表格'),
            sectionTitle: payload.sheetName ? `${payload.sheetName} · ${payload.rangeRef}` : payload.rangeRef,
            selectedText: payload.quoteText || payload.text,
          })
        }
      : null,
  })

  const bar = el('div', { className: 'v5-viewer-bar v5-sheet-viewer-bar' },
    el('div', { className: 'v5-vb-left' },
      el('span', { className: 'v5-vb-file', text: file?.filename || '电子表格' }),
      el('span', { className: 'v5-vb-meta', text: `· ${Math.max(1, sheets.length)} 张工作表 · 只读预览` }),
    ),
    el('div', { className: 'v5-vb-right' }, indEl, toolbarCtrls.freezeBtn, toolbarCtrls.zoomCtrl, toolbarCtrls.wrapToggle),
  )

  const truncBannerHost = el('div', { className: 'v5-sheet-trunc-host' })
  const scrollWrap = el('div', { className: 'v5-sheet-scroll', tabindex: '0', 'aria-label': '电子表格网格区域' })
  const onSheetWheel = (e) => {
    if (!e) return
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault?.()
      applySheetZoom(sheetZoom + (Number(e.deltaY) < 0 ? 0.1 : -0.1), 'manual')
    } else if (e.shiftKey && Math.abs(Number(e.deltaY) || 0) > Math.abs(Number(e.deltaX) || 0)) {
      e.preventDefault?.()
      scrollWrap.scrollLeft = Math.max(0, Number(scrollWrap.scrollLeft || 0) + Number(e.deltaY || 0))
    }
  }
  scrollWrap.addEventListener('wheel', onSheetWheel, { passive: false })
  const sheetRo = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => { if (!destroyed && sheetZoomMode === 'fit') fitSheetToViewport() })
    : null
  sheetRo?.observe(scrollWrap)
  const tabsLeft = el('div', { className: 'v5-sheet-tabs-l', role: 'tablist', 'aria-label': '工作表标签' })
  const tabsRight = el('div', { className: 'v5-sheet-tabs-r' })
  const card = el('div', { className: 'v5-sheet-card' }, truncBannerHost, scrollWrap, el('div', { className: 'v5-sheet-foot-tabs' }, tabsLeft, tabsRight))
  shell.append(bar, detailBar.el, el('div', { className: 'v5-sheet-desk' }, card))
  container.replaceChildren(shell)

  let activeBodyRows = []

  function renderActiveSheet() {
    if (destroyed) return
    clearInteractionCleanups()
    syncStickyHeadersFn = null
    activeSelectionCtrl = null
    if (parseError || sheets.length === 0) {
      indEl.textContent = '无法预览'
      truncBannerHost.replaceChildren()
      tabsLeft.replaceChildren()
      tabsRight.replaceChildren()
      detailBar.update({ cellRef: '—', text: '' })
      currentTableEl = null
      currentColgroup = null
      currentColWidths = []
      scrollWrap.replaceChildren(
        el(
          'div',
          { className: 'v5-fallback-porcelain' },
          el('h3', { className: 'v5-fallback-title', text: file?.filename || '电子表格' }),
          el('p', { className: 'v5-fallback-sub', text: parseError || '工作表内容为空。' }),
          el('a', { className: 'v5-hairline-btn', href: downloadUrl, target: '_blank', rel: 'noopener noreferrer', download: '', text: '下载原文件' }),
        ),
      )
      return
    }

    const prevScrollTop = typeof scrollWrap.scrollTop === 'number' ? scrollWrap.scrollTop : 0
    const prevScrollLeft = typeof scrollWrap.scrollLeft === 'number' ? scrollWrap.scrollLeft : 0

    const sh = sheets[activeSheetIdx] || sheets[0]
    const rawRows = Array.isArray(sh.rows) ? sh.rows : []
    const merges = Array.isArray(sh.merges) ? sh.merges : []
    const totalRows = Math.max(sh.totalRows || 0, rawRows.length)
    const totalCols = Math.max(1, sh.totalCols || 0, rawRows.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0))
    const visibleCols = showAllCols ? totalCols : Math.min(totalCols, DEFAULT_VISIBLE_COLS)

    const struct = detectSheetStructure(rawRows, merges, totalCols)
    const allBodyRows = rawRows.slice(struct.bodyStart)
    activeBodyRows = allBodyRows

    const shownBodyCount = Math.min(allBodyRows.length, visibleBodyLimit)
    const shownBodyRows = allBodyRows.slice(0, shownBodyCount)
    const isRowTruncated = shownBodyCount < allBodyRows.length
    const isColTruncated = !showAllCols && totalCols > DEFAULT_VISIBLE_COLS
    const shownTotalRows = Math.min(totalRows, struct.bodyStart + shownBodyCount)
    currentStats = { totalRows, totalCols, visibleRows: shownTotalRows, visibleCols }

    indEl.textContent = isRowTruncated && isColTruncated
      ? `已显示 ${fmtCount(shownTotalRows)} / ${fmtCount(totalRows)} 行 × ${fmtCount(visibleCols)} / ${fmtCount(totalCols)} 列`
      : isRowTruncated
        ? `已显示 ${fmtCount(shownTotalRows)} / ${fmtCount(totalRows)} 行 × ${fmtCount(totalCols)} 列`
        : isColTruncated
          ? `共 ${fmtCount(totalRows)} 行 × 已显示 ${fmtCount(visibleCols)} / ${fmtCount(totalCols)} 列`
          : `共 ${fmtCount(totalRows)} 行 × ${fmtCount(totalCols)} 列`

    if (isColTruncated || isRowTruncated) {
      const notices = []
      if (isColTruncated) notices.push(`当前默认展示前 ${fmtCount(visibleCols)} 列（共 ${fmtCount(totalCols)} 列）`)
      if (isRowTruncated) notices.push(`当前已加载前 ${fmtCount(shownTotalRows)} / ${fmtCount(totalRows)} 行，可在表尾继续加载`)
      const expandColsBtn = isColTruncated
        ? el('button', {
            type: 'button', className: 'v5-hairline-btn', text: `展开全部列 (${fmtCount(totalCols)})`,
            dataset: { sheetAction: 'expand-cols' },
            on: { click: () => { showAllCols = true; renderActiveSheet() } },
          })
        : null
      truncBannerHost.replaceChildren(el('div', { className: 'v5-sheet-trunc-banner', role: 'status' }, el('span', { text: notices.join(' · ') }), expandColsBtn))
    } else {
      truncBannerHost.replaceChildren()
    }

    const numericCols = new Set()
    const sampleLimit = Math.min(allBodyRows.length, 400)
    for (let c = 0; c < visibleCols; c += 1) {
      let numHits = 0
      let nonEmpty = 0
      for (let r = 0; r < sampleLimit; r += 1) {
        const val = allBodyRows[r]?.[c]
        if (val !== undefined && val !== null && String(val).trim() !== '') {
          nonEmpty += 1
          if (parseNumericCell(val) !== null) numHits += 1
        }
      }
      if (nonEmpty > 0 && numHits >= Math.ceil(nonEmpty * 0.6)) numericCols.add(c)
    }

    const savedColMap = getSheetColWidthMap(activeSheetIdx)
    const savedRowMap = getSheetRowHeightMap(activeSheetIdx)
    currentColWidths = computeInitialColumnWidths(visibleCols, rawRows, struct, savedColMap)

    const tableCls = ['v5-sheet-table', 'has-col-widths']
    if (wrapMode === 'compact') tableCls.push('is-compact')
    if (freezeCol1) tableCls.push('is-freeze-col1')
    const table = el('table', { className: tableCls.join(' ') })
    currentTableEl = table

    if (sheetZoomMode === 'fit') {
      sheetZoom = computeSheetFitZoom(scrollWrap.clientWidth || 720, currentColWidths)
      toolbarCtrls.syncZoom(sheetZoom, 'fit')
    }
    const colgroup = buildSheetColgroup({ visibleCols, colWidths: currentColWidths, zoom: sheetZoom })
    currentColgroup = colgroup
    colgroup.applyWidths(table, sheetZoom)
    table.appendChild(colgroup.colgroupEl)

    const setColWidth = (colIdx, nextW) => {
      const clamped = Math.round(clampNumber(nextW, SHEET_COL_MIN_PX, SHEET_COL_MAX_PX))
      currentColWidths[colIdx] = clamped
      savedColMap.set(colIdx, clamped)
      colgroup.applyWidths(table, sheetZoom)
      syncStickyHeadersFn?.()
    }
    const autoFitCol = (colIdx) => {
      const fitW = computeAutoFitColumnWidth(colIdx, rawRows, struct)
      setColWidth(colIdx, fitW)
    }

    const thead = el('thead')
    const letterTr = el(
      'tr',
      { className: 'v5-sheet-col-letters' },
      el('th', { className: 'v5-row-corner', text: '', title: '全选工作表 (Ctrl+A)', dataset: { sheetSelectAll: '1' } }),
    )
    const letterThs = []
    for (let c = 0; c < visibleCols; c += 1) {
      const colLetter = columnIndexToExcelLetter(c)
      const th = el('th', { dataset: { colIdx: String(c) } }, colLetter)
      attachColumnResizeHandle({
        th,
        colIdx: c,
        colLetter,
        getColWidth: (idx) => currentColWidths[idx] || 110,
        setColWidth,
        getZoom: () => sheetZoom,
        onAutoFit: autoFitCol,
        registerCleanup: (fn) => activeInteractionCleanups.push(fn),
      })
      letterThs.push(th)
      letterTr.appendChild(th)
    }
    thead.appendChild(letterTr)

    // Render detected merged/sparse title banner row(s) cleanly without fake B..AN headers
    for (const entry of struct.bannerEntries) {
      const rowLabel = entry.startRow === entry.endRow
        ? String(entry.startRow + 1)
        : `${entry.startRow + 1}-${entry.endRow + 1}`
      const bannerText = collectBannerText(rawRows, entry.startRow, entry.endRow, totalCols)
      thead.appendChild(
        el(
          'tr',
          { className: 'v5-sheet-banner-row', dataset: { bannerRow: String(entry.startRow) } },
          el('th', { className: 'v5-row-corner', style: { position: 'static' }, text: rowLabel }),
          el('td', {
            className: 'v5-sheet-banner-cell',
            colspan: visibleCols > 1 ? String(visibleCols) : undefined,
            text: bannerText,
            title: bannerText,
          }),
        ),
      )
    }

    const gridRows = []
    const cellElMap = new Map()

    // Render real single-row or multi-row merged column header(s) in <thead>
    const headerRowEls = []
    if (struct.headerStart >= 0 && struct.headerEnd >= struct.headerStart) {
      const headMerge = buildSectionMergeMap(merges, struct.headerStart, struct.headerEnd, visibleCols)
      for (let r = struct.headerStart; r <= struct.headerEnd; r += 1) {
        const gridRow = gridRows.length
        const headerTr = el(
          'tr',
          { className: 'v5-sheet-col-headers', dataset: { headerRow: String(r), gridRow: String(gridRow) } },
          el('th', { className: 'v5-row-corner', text: String(r + 1), dataset: { rowHeader: String(gridRow) } }),
        )
        const rowArr = rawRows[r] || []
        for (let c = 0; c < visibleCols; c += 1) {
          const key = `${r},${c}`
          if (headMerge.covered.has(key)) continue
          const span = headMerge.masters.get(key)
          const title = String(rowArr[c] ?? '')
          const attrs = {
            className: numericCols.has(c) && (!span || span.colspan === 1) ? 'is-num' : '',
            text: title,
            title,
            dataset: {
              headerCol: String(c),
              headerRow: String(r),
              gridRow: String(gridRow),
              gridCol: String(c),
              gridRowspan: String(span?.rowspan || 1),
              gridColspan: String(span?.colspan || 1),
            },
          }
          if (span && span.rowspan > 1) attrs.rowspan = String(span.rowspan)
          if (span && span.colspan > 1) attrs.colspan = String(span.colspan)
          const thEl = el('th', attrs)
          cellElMap.set(`${gridRow},${c}`, thEl)
          headerTr.appendChild(thEl)
        }
        gridRows.push({ gridRow, globalRow: r, kind: 'header', bodyRowIdx: null, trEl: headerTr })
        headerRowEls.push(headerTr)
        thead.appendChild(headerTr)
      }
    }

    table.appendChild(thead)

    const tbody = el('tbody')
    const bodyEndGlobalRow = struct.bodyStart + shownBodyRows.length - 1
    const bodyMerge = buildSectionMergeMap(merges, struct.bodyStart, bodyEndGlobalRow, visibleCols)
    const setRowHeight = (rIdx, nextH, trNode) => {
      const clamped = Math.round(clampNumber(nextH, SHEET_ROW_MIN_PX, SHEET_ROW_MAX_PX))
      savedRowMap.set(rIdx, clamped)
      if (trNode) { trNode.style.height = `${clamped}px`; trNode.classList.add('has-custom-height') }
    }
    const resetRowHeight = (rIdx, trNode) => {
      savedRowMap.delete(rIdx)
      if (trNode) { trNode.style.height = 'auto'; trNode.classList.remove('has-custom-height') }
    }

    const firstBodyGridRow = gridRows.length
    const bodyFrag = document.createDocumentFragment()
    for (let rIdx = 0; rIdx < shownBodyRows.length; rIdx += 1) {
      const globalRow = struct.bodyStart + rIdx
      const gridRow = gridRows.length
      const row = shownBodyRows[rIdx]
      const savedH = savedRowMap.get(rIdx)
      const tr = el('tr', {
        className: savedH ? 'has-custom-height' : '',
        dataset: { sheetRow: String(rIdx), gridRow: String(gridRow) },
        ...(savedH ? { style: { height: `${savedH}px` } } : {}),
      })
      const rowNumTd = el('td', { className: 'v5-row-num', dataset: { rowHeader: String(gridRow) } }, String(globalRow + 1))
      attachRowResizeHandle({
        rowNumTd,
        tr,
        rowIdx: rIdx,
        excelRow: globalRow + 1,
        getRowHeight: (idx) => savedRowMap.get(idx) || 0,
        setRowHeight,
        resetRowHeight,
        registerCleanup: (fn) => activeInteractionCleanups.push(fn),
      })
      tr.appendChild(rowNumTd)
      for (let c = 0; c < visibleCols; c += 1) {
        const key = `${globalRow},${c}`
        if (bodyMerge.covered.has(key)) continue
        const span = bodyMerge.masters.get(key)
        const textVal = String(row?.[c] ?? '')
        const cls = []
        if (numericCols.has(c) && (!span || span.colspan === 1)) cls.push('is-num')
        const attrs = {
          className: cls.join(' '),
          text: textVal,
          title: textVal,
          dataset: {
            cellRow: String(rIdx),
            cellCol: String(c),
            gridRow: String(gridRow),
            gridCol: String(c),
            gridRowspan: String(span?.rowspan || 1),
            gridColspan: String(span?.colspan || 1),
          },
        }
        if (span && span.rowspan > 1) attrs.rowspan = String(span.rowspan)
        if (span && span.colspan > 1) attrs.colspan = String(span.colspan)
        const td = el('td', attrs)
        cellElMap.set(`${gridRow},${c}`, td)
        tr.appendChild(td)
      }
      gridRows.push({ gridRow, globalRow, kind: 'body', bodyRowIdx: rIdx, trEl: tr })
      bodyFrag.appendChild(tr)
    }

    tbody.appendChild(bodyFrag)
    table.appendChild(tbody)

    const moreBar = isRowTruncated
      ? el(
          'div',
          { className: 'v5-sheet-more-bar' },
          el('span', { text: `已显示 ${fmtCount(shownTotalRows)} / ${fmtCount(totalRows)} 行（剩余 ${fmtCount(allBodyRows.length - shownBodyCount)} 行）` }),
          el('button', {
            type: 'button',
            className: 'v5-hairline-btn',
            text: `+ 加载更多行 (+${fmtCount(Math.min(SHEET_ROW_CHUNK_SIZE, allBodyRows.length - shownBodyCount))})`,
            dataset: { sheetAction: 'load-more-rows' },
            on: { click: () => { visibleBodyLimit += SHEET_ROW_CHUNK_SIZE; renderActiveSheet() } },
          }),
        )
      : null

    if (moreBar) scrollWrap.replaceChildren(table, moreBar)
    else scrollWrap.replaceChildren(table)

    if (typeof scrollWrap.scrollTop === 'number') scrollWrap.scrollTop = prevScrollTop
    if (typeof scrollWrap.scrollLeft === 'number') scrollWrap.scrollLeft = prevScrollLeft

    // Compute exact dynamic sticky top offsets for multi-row / wrapped <thead> headers in real browsers
    syncStickyHeadersFn = () => {
      if (headerRowEls.length === 0 || typeof requestAnimationFrame !== 'function') return
      requestAnimationFrame(() => {
        if (destroyed || !letterTr.offsetHeight) return
        let offsetTop = letterTr.offsetHeight
        for (const hTr of headerRowEls) {
          for (const th of Array.from(hTr.querySelectorAll('th'))) th.style.top = `${offsetTop}px`
          offsetTop += hTr.offsetHeight || 34
        }
      })
    }
    syncStickyHeadersFn()

    tabsLeft.replaceChildren()
    sheets.forEach((sheetItem, idx) => {
      tabsLeft.appendChild(
        el('button', {
          type: 'button', role: 'tab', 'aria-selected': idx === activeSheetIdx ? 'true' : 'false',
          className: `v5-sheet-tab-btn${idx === activeSheetIdx ? ' is-active' : ''}`,
          text: sheetItem.name, dataset: { sheetIdx: String(idx) },
          on: { click: () => { activeSheetIdx = idx; selectedCell = { row: 0, col: 0 }; selectedGridRow = null; visibleBodyLimit = SHEET_ROW_CHUNK_SIZE; showAllCols = false; renderActiveSheet() } },
        }),
      )
    })

    if (gridRows.length > 0) {
      const defaultGridRow = selectedGridRow !== null
        ? Math.min(selectedGridRow, gridRows.length - 1)
        : Math.min(firstBodyGridRow + selectedCell.row, gridRows.length - 1)
      activeSelectionCtrl = createSheetSelectionController({
        table,
        scrollWrap,
        letterThs,
        gridRows,
        cellElMap,
        rawRows,
        merges,
        visibleCols,
        sheetName: sh.name || '',
        initialAnchor: { r: Math.max(0, defaultGridRow), c: Math.min(selectedCell.col, visibleCols - 1) },
        detailBar,
        tabsRight,
        onShowToast,
        onSelectionChange: (sel, gridPos) => { selectedCell = sel; selectedGridRow = gridPos?.r ?? null },
      })
      activeInteractionCleanups.push(() => activeSelectionCtrl?.destroy?.())
    } else {
      detailBar.update({ cellRef: '—', text: '', isRange: false })
      tabsRight.replaceChildren(el('span', { text: '计数 0' }))
    }
  }

  renderActiveSheet()

  return {
    el: shell,
    getSheetCount: () => sheets.length,
    getActiveSheetIndex: () => activeSheetIdx,
    getSelectedCell: () => activeSelectionCtrl?.getSelectedCell?.() || { ...selectedCell },
    getSelectionRanges: () => activeSelectionCtrl?.getRanges?.() || [],
    getSelectionPayload: () => activeSelectionCtrl?.getSelectionPayload?.() || null,
    getFullText: () => {
      const sh = sheets[activeSheetIdx] || sheets[0]
      if (!sh) return ''
      return serializeWholeSheetToTsv(sh.rows, sh.totalCols, sh.merges)
    },
    handleEscape: () => Boolean(activeSelectionCtrl?.handleEscape?.()),
    copySelection: () => activeSelectionCtrl?.copySelection?.(),
    getWrapMode: () => wrapMode,
    getZoom: () => sheetZoom,
    getZoomMode: () => sheetZoomMode,
    setZoom: (z) => applySheetZoom(z, 'manual'),
    fitToWidth: fitSheetToViewport,
    applyScale: () => { if (sheetZoomMode === 'fit') fitSheetToViewport() },
    isFreezeCol1: () => freezeCol1,
    setFreezeCol1: (next) => applyFreezeCol1(next),
    getColumnWidth: (colIdx) => currentColWidths[colIdx] ?? null,
    getRowHeight: (rowIdx) => getSheetRowHeightMap(activeSheetIdx).get(rowIdx) ?? null,
    getDetailBarState: () => detailBar.getCurrent(),
    getStats: () => ({ ...currentStats }),
    focusTarget({ section = null, highlight = null } = {}) {
      const needle = normalizeTextForMatch(highlight || section)
      if (!needle) {
        flashFocusPulse(card, 1500)
        return true
      }
      let tds = Array.from(scrollWrap.querySelectorAll('td[data-cell-col]'))
      let hit = tds.find((td) => normalizeTextForMatch(td.textContent).includes(needle))
      if (!hit && activeBodyRows.length > visibleBodyLimit) {
        const matchRowIdx = activeBodyRows.findIndex(
          (r) => Array.isArray(r) && r.some((cell) => normalizeTextForMatch(cell).includes(needle)),
        )
        if (matchRowIdx >= visibleBodyLimit) {
          visibleBodyLimit = Math.ceil((matchRowIdx + 1) / SHEET_ROW_CHUNK_SIZE) * SHEET_ROW_CHUNK_SIZE
          renderActiveSheet()
          tds = Array.from(scrollWrap.querySelectorAll('td[data-cell-col]'))
          hit = tds.find((td) => normalizeTextForMatch(td.textContent).includes(needle))
        }
      }
      if (hit) {
        activeSelectionCtrl?.selectCellByBodyRow?.(Number(hit.dataset.cellRow), Number(hit.dataset.cellCol))
        hit.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
        flashFocusPulse(hit, 1500)
        return true
      }
      flashFocusPulse(card, 1500)
      return true
    },
    destroy() {
      destroyed = true
      sheetRo?.disconnect()
      scrollWrap.removeEventListener?.('wheel', onSheetWheel)
      clearInteractionCleanups()
      detailBar.destroy()
    },
  }
}

const CODE_TOKEN_RE = /(\/\/[^\n]*|#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b(?:const|let|var|function|return|export|import|from|async|await|if|else|for|while|class|interface|type|true|false|null|undefined|def|SELECT|FROM|WHERE)\b|\b\d+(?:\.\d+)?\b)/g

function appendSafeCodeLineTokens(parent, lineText, isJson = false) {
  const input = String(lineText || '')
  if (!input) {
    parent.appendChild(document.createTextNode(' '))
    return
  }

  if (isJson) {
    const km = input.match(/^(\s*)("(?:\\.|[^"\\])*")(\s*:)(.*)$/)
    if (km) {
      if (km[1]) parent.appendChild(document.createTextNode(km[1]))
      parent.appendChild(el('span', { className: 'v5-tok-k', text: km[2] }))
      parent.appendChild(el('span', { className: 'v5-tok-p', text: km[3] }))
      appendSafeCodeLineTokens(parent, km[4], false)
      return
    }
  }

  let lastIdx = 0
  CODE_TOKEN_RE.lastIndex = 0
  let m
  while ((m = CODE_TOKEN_RE.exec(input)) !== null) {
    if (m[0].length === 0) {
      CODE_TOKEN_RE.lastIndex += 1
      continue
    }
    if (m.index > lastIdx) parent.appendChild(document.createTextNode(input.slice(lastIdx, m.index)))
    const tok = m[0]
    let cls = 'v5-tok-k'
    if (tok.startsWith('//') || tok.startsWith('#')) cls = 'v5-tok-c'
    else if (tok.startsWith('"') || tok.startsWith("'")) cls = 'v5-tok-s'
    else if (/^\d/.test(tok)) cls = 'v5-tok-n'
    parent.appendChild(el('span', { className: cls, text: tok }))
    lastIdx = m.index + tok.length
  }
  if (lastIdx < input.length) parent.appendChild(document.createTextNode(input.slice(lastIdx)))
}

export async function mountV5CodeMarkdownViewer(
  container,
  { file, fetchText, rawText: preloadedText = null, files = [], onOpenInternalLink = null, onOpenVersions = null, onShowToast = null } = {},
) {
  const ext = getExt(file?.filename || file?.path)
  const isMarkdown = ext === '.md' || ext === '.markdown' || String(file?.mimeType || '').includes('markdown')
  const isJson = ext === '.json' || String(file?.mimeType || '').includes('json')

  const rawText = preloadedText !== null && preloadedText !== undefined ? String(preloadedText) : String((await fetchText?.()) || '')
  let displayText = rawText
  if (isJson) {
    try {
      displayText = JSON.stringify(JSON.parse(rawText), null, 2)
    } catch {
      displayText = rawText
    }
  }

  let mode = isMarkdown ? 'prose' : 'code'
  const lines = displayText.replace(/\r\n?/g, '\n').split('\n')

  const shell = el('div', { className: 'v5-viewer-shell', dataset: { v5Viewer: isMarkdown ? 'markdown' : 'code' } })
  const modeSwitch = isMarkdown
    ? el(
        'div',
        { className: 'v5-zoom-ctrl', role: 'tablist', 'aria-label': '阅读与源码切换' },
        el('button', { type: 'button', className: 'v5-z-btn is-active', text: '排版阅读', dataset: { readerMode: 'prose' }, on: { click: () => { mode = 'prose'; renderBody() } } }),
        el('button', { type: 'button', className: 'v5-z-btn', text: '源码', dataset: { readerMode: 'code' }, on: { click: () => { mode = 'code'; renderBody() } } }),
      )
    : null

  const bar = el(
    'div',
    { className: 'v5-viewer-bar' },
    el(
      'div',
      { className: 'v5-vb-left' },
      el('span', { className: 'v5-vb-file', text: file?.filename || '文本文件' }),
      el('span', { className: 'v5-vb-meta', text: `· ${isMarkdown ? 'Markdown 排版阅读' : (ext.replace('.', '').toUpperCase() || 'TEXT')} · ${lines.length} 行` }),
    ),
    el('div', { className: 'v5-vb-right' }, modeSwitch),
  )

  const desk = el('div', { className: 'v5-reader-desk', tabindex: '-1' })
  shell.append(bar, desk)
  container.replaceChildren(shell)

  function renderBody() {
    if (modeSwitch) {
      Array.from(modeSwitch.querySelectorAll('[data-reader-mode]')).forEach((b) => {
        b.classList.toggle('is-active', b.dataset.readerMode === mode)
      })
    }

    if (mode === 'prose') {
      const sheet = el('article', { className: 'v5-md-porcelain' })
      const topMeta = el(
        'div',
        { className: 'v5-md-top-meta' },
        el('span', null, el('strong', { text: file?.path || file?.filename || 'Markdown' })),
        el('span', { text: `UTF-8 · ${rawText.replace(/\s+/g, '').length} 字` }),
      )
      const prose = el('div', { className: 'v5-md-body' })
      renderUniversalMarkdown(prose, rawText, {
        files,
        onOpenInternalLink,
        onOpenVersions,
        onCopyCode: (_t, ok) => {
          if (ok) onShowToast?.('已复制代码片段')
        },
        onCopyTable: (_t, ok) => {
          if (ok) onShowToast?.('已复制表格 (TSV)', 'ok')
        },
      })
      sheet.append(topMeta, prose)
      desk.replaceChildren(sheet)
      return
    }

    const codeSheet = el('div', { className: 'v5-code-full-sheet' })
    const copyBtn = el('button', {
      type: 'button',
      className: 'v5-code-copy-btn',
      text: '复制全文',
      on: {
        click: async () => {
          const ok = await copyTextToClipboard(displayText)
          copyBtn.textContent = ok ? '已复制' : '复制全文'
          if (ok) {
            onShowToast?.('已复制全文内容')
            setTimeout(() => { copyBtn.textContent = '复制全文' }, 1600)
          }
        },
      },
    })
    const head = el('div', { className: 'v5-code-card-head is-full' }, el('span', null, el('strong', { text: file?.filename || '源码' }), ' · 只读预览'), copyBtn)
    const pre = el('pre', { className: 'v5-code-pre is-full' })
    lines.forEach((ln, idx) => {
      const codeSpan = el('span', { className: 'v5-code-txt' })
      appendSafeCodeLineTokens(codeSpan, ln, isJson)
      pre.appendChild(el('div', { className: 'v5-code-line', dataset: { lineNumber: String(idx + 1) } }, el('span', { className: 'v5-code-ln', text: String(idx + 1) }), codeSpan))
    })
    codeSheet.append(head, pre)
    desk.replaceChildren(codeSheet)
  }

  renderBody()

  return {
    el: shell,
    getMode: () => mode,
    getFullText: () => (mode === 'prose' ? rawText : displayText),
    focusTarget({ section = null, highlight = null, page = null } = {}) {
      const needle = normalizeTextForMatch(highlight || section)
      let target = null
      if (needle) {
        const candidates = Array.from(desk.querySelectorAll('h1, h2, h3, h4, p, .v5-code-line'))
        target = candidates.find((n) => normalizeTextForMatch(n.textContent).includes(needle)) || null
      }
      if (!target && Number.isInteger(Number(page)) && Number(page) >= 1) {
        target = desk.querySelector(`[data-line-number="${Number(page)}"]`)
      }
      if (target) {
        target.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
        flashFocusPulse(target, 1500)
        return true
      }
      return false
    },
    destroy() {},
  }
}
