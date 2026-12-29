// Rigid Fixed-Size A4 Stacked Paper Sheets Viewer (`主文档`) for XuZhang V5.
// Every page lives on a locked physical 794px × 1123px (1 : 1.4142) logical coordinate plane,
// scaled strictly as ONE rigid unit via `transform: scale(s)` inside an exact-sized outer wrapper.
// Delegates pagination to `./a4-pagination.js`, chrome/DOCX to `./a4-paper-chrome.js`, and
// page-DOM/focus helpers to `./a4-paper-pages.js`.

import {
  A4_HEIGHT_PX,
  A4_MAX_SCALE,
  A4_MIN_SCALE,
  A4_WIDTH_PX,
  A4_ZOOM_STEP,
  state,
} from '../../modules/state.js'
import { el } from './dom-utils.js'
import {
  A4_COMPACT_BREAKPOINT_PX,
  A4_COMPACT_DESK_PAD_PX,
  A4_COMPACT_MARGIN_RESERVE_PX,
  A4_PAGE_GAP_PX,
  computeTableColumnPercents,
  paginateMarkdownByDomMeasurement,
  paginateMarkdownToA4Pages,
} from './a4-pagination.js'
import {
  computeResponsiveA4Layout,
  createA4ZoomBar,
  formatA4PageIndicator,
  mountDocxSectionsIntoStack,
  normalizeMarginNotes,
} from './a4-paper-chrome.js'
import {
  buildA4PagesDom,
  enforceA4ZeroTruncationHeight,
  focusA4Target,
  scrollAndPulseA4Note,
  syncA4MarginNotesDom,
} from './a4-paper-pages.js'

export {
  A4_COMPACT_BREAKPOINT_PX,
  A4_COMPACT_DESK_PAD_PX,
  A4_COMPACT_MARGIN_RESERVE_PX,
  A4_PAGE_GAP_PX,
  computeResponsiveA4Layout,
  computeTableColumnPercents,
  formatA4PageIndicator,
  normalizeMarginNotes,
  paginateMarkdownByDomMeasurement,
  paginateMarkdownToA4Pages,
}

export function mountRigidA4Viewer(
  container,
  {
    filename = '主文档.docx',
    docTitle = '',
    versionLabel = '',
    markdown = '',
    pages: customPages = null,
    docxArrayBuffer = null,
    loadDocxPreview = null,
    annotations = [],
    railCollapsed = Boolean(state.railCollapsed),
    onOpenVersions = null,
    onNoteClick = null,
    onScaleChange = null,
  } = {},
) {
  let destroyed = false
  let zoomMode = state.a4ZoomMode === 'manual' ? 'manual' : 'fit'
  let zoomScale = Number.isFinite(Number(state.a4ZoomScale)) && Number(state.a4ZoomScale) >= A4_MIN_SCALE
    ? Number(state.a4ZoomScale)
    : 0.72
  let isRailCollapsed = Boolean(railCollapsed)
  let forceNotesOpenInCompact = false
  let activeAnnotations = Array.isArray(annotations) ? [...annotations] : []
  let activeFocusTimer = null
  let railTimer = null
  let resizeRafId = null
  let lastScaleSignature = ''
  let lastRoWidth = 0
  let prevRoWidth = 0
  let latchedNarrowWidth = 0

  const setFocusTimer = (nextTimer) => {
    if (activeFocusTimer) clearTimeout(activeFocusTimer)
    activeFocusTimer = nextTimer
  }

  const pages = Array.isArray(customPages) && customPages.length > 0
    ? customPages.map((p, idx) => ({ ...p, pageNumber: p.pageNumber || idx + 1, totalPages: customPages.length }))
    : (paginateMarkdownByDomMeasurement(markdown, { docTitle, filename }) ||
       paginateMarkdownToA4Pages(markdown, { docTitle, filename }))

  const totalPages = pages.length
  const shell = el('div', {
    className: 'v5-a4-shell',
    dataset: { v5View: 'doc', a4Width: String(A4_WIDTH_PX), a4Height: String(A4_HEIGHT_PX) },
  })

  const { zoomBar, pageIndEl, notesToggleBtn, btnMinus, pctLabel, btnPlus, btnFit, btn100 } = createA4ZoomBar({
    filename,
    versionLabel,
    onOpenVersions,
    initialPageLabel: formatA4PageIndicator(1, totalPages, pages[0]?.sectionCode || ''),
    zoomMode,
    zoomScale,
    onToggleNotes: () => {
      forceNotesOpenInCompact = !forceNotesOpenInCompact
      applyScale()
    },
  })

  const deskEl = el('div', { className: 'v5-a4-desk', tabindex: '-1' })
  const stackEl = el('div', { className: 'v5-a4-stack' })
  deskEl.appendChild(stackEl)
  shell.append(zoomBar, deskEl)
  container.replaceChildren(shell)

  const rowRefs = []
  const handleCardActivate = (pageRef, note) => {
    scrollAndPulseA4Note(pageRef, note, setFocusTimer)
    onNoteClick?.(note)
  }

  function applyScale() {
    if (destroyed) return
    const totalNotes = activeAnnotations.filter((a) => a && a.status !== 'dismissed').length
    const measuredClientW = Number(deskEl.clientWidth || 0)
    const measuredOffsetW = Number(deskEl.offsetWidth || 0)
    const scrollbarReserve =
      measuredOffsetW > 0 && measuredClientW > 0 && measuredOffsetW - measuredClientW < 4 && deskEl.scrollHeight > deskEl.clientHeight ? 16 : 0
    const deskW =
      measuredClientW > 0
        ? Math.max(360, measuredClientW - scrollbarReserve)
        : typeof window !== 'undefined'
          ? Math.round(window.innerWidth * 0.6) - (isRailCollapsed ? 0 : 212)
          : 652
    const layout = computeResponsiveA4Layout({
      deskWidthPx: deskW,
      windowWidthPx: typeof window !== 'undefined' ? window.innerWidth : 1440,
      railCollapsed: isRailCollapsed,
      hasMarginNotes: totalNotes > 0,
      forceNotesOpenInCompact,
    })

    zoomScale = zoomMode === 'fit' ? layout.fitScale : Math.min(A4_MAX_SCALE, Math.max(A4_MIN_SCALE, zoomScale))
    state.a4ZoomMode = zoomMode
    state.a4ZoomScale = zoomScale
    state.marginNotesVisible = !layout.shouldFoldMargins

    const dimSig = rowRefs.map((r) => `${r.logicalWidth}x${r.logicalHeight}`).join(',')
    const scaleSig = `${zoomScale}|${zoomMode}|${layout.shouldFoldMargins ? 1 : 0}|${layout.showNotesToggle ? 1 : 0}|${rowRefs.length}|${totalNotes}|${dimSig}`
    if (scaleSig === lastScaleSignature) return
    lastScaleSignature = scaleSig

    for (const ref of rowRefs) {
      const lw = Math.max(A4_WIDTH_PX, Number(ref.logicalWidth) || A4_WIDTH_PX)
      const lh = Math.max(A4_HEIGHT_PX, Number(ref.logicalHeight) || A4_HEIGHT_PX)
      const effectiveScale = (A4_WIDTH_PX / lw) * zoomScale
      ref.scaleBox.style.width = `${Math.round(lw * effectiveScale)}px`
      ref.scaleBox.style.height = `${Math.round(lh * effectiveScale)}px`
      ref.pageEl.style.width = `${lw}px`
      ref.pageEl.style.height = `${lh}px`
      ref.pageEl.style.transformOrigin = 'top left'
      ref.pageEl.style.transform = `scale(${effectiveScale})`
      if (ref.marginCol) ref.marginCol.classList.toggle('is-folded', layout.shouldFoldMargins)
    }

    pctLabel.textContent = `${Math.round(zoomScale * 100)}%`
    btnFit.classList.toggle('is-active', zoomMode === 'fit')
    btn100.classList.toggle('is-active', zoomMode === 'manual' && Math.abs(zoomScale - 1.0) < 0.005)
    notesToggleBtn.classList.toggle('is-hidden', !layout.showNotesToggle)
    notesToggleBtn.classList.toggle('is-active', !layout.shouldFoldMargins)
    onScaleChange?.({ scale: zoomScale, mode: zoomMode, foldedMargins: layout.shouldFoldMargins, pageCount: rowRefs.length })
  }

  function updateScrollPageIndicator() {
    if (destroyed || rowRefs.length === 0) return
    const deskRect = deskEl.getBoundingClientRect ? deskEl.getBoundingClientRect() : { top: 0 }
    let activeLabel = rowRefs[0].rowEl.dataset.a4Page || formatA4PageIndicator(1, totalPages)
    for (const ref of rowRefs) {
      const rect = ref.rowEl.getBoundingClientRect ? ref.rowEl.getBoundingClientRect() : { top: 9999 }
      if (rect.top - deskRect.top <= 140) activeLabel = ref.rowEl.dataset.a4Page || activeLabel
    }
    pageIndEl.textContent = activeLabel
  }

  function onA4Wheel(e) {
    if (destroyed || !e || !(e.ctrlKey || e.metaKey)) return
    e.preventDefault?.()
    zoomMode = 'manual'
    const delta = Number(e.deltaY) < 0 ? 0.1 : -0.1
    zoomScale = Math.min(A4_MAX_SCALE, Math.max(A4_MIN_SCALE, Math.round((zoomScale + delta) * 100) / 100))
    applyScale()
  }

  btnMinus.addEventListener('click', () => { zoomMode = 'manual'; zoomScale = Math.max(A4_MIN_SCALE, Math.round((zoomScale - A4_ZOOM_STEP) * 100) / 100); applyScale() })
  btnPlus.addEventListener('click', () => { zoomMode = 'manual'; zoomScale = Math.min(A4_MAX_SCALE, Math.round((zoomScale + A4_ZOOM_STEP) * 100) / 100); applyScale() })
  btnFit.addEventListener('click', () => { zoomMode = 'fit'; applyScale() })
  btn100.addEventListener('click', () => { zoomMode = 'manual'; zoomScale = 1.0; applyScale() })
  deskEl.addEventListener('scroll', updateScrollPageIndicator, { passive: true })
  deskEl.addEventListener('wheel', onA4Wheel, { passive: false })

  lastScaleSignature = ''
  buildA4PagesDom({ pages, docTitle, filename, activeAnnotations, rowRefs, stackEl, notesToggleBtn, onCardActivate: handleCardActivate })
  applyScale()
  if (docxArrayBuffer) {
    void mountDocxSectionsIntoStack({
      docxArrayBuffer,
      loadDocxPreview,
      stackEl,
      rowRefs,
      getActiveAnnotations: () => activeAnnotations,
      isDestroyed: () => destroyed,
      onCardActivate: handleCardActivate,
      onMounted: ({ docxTotal, totalNotes }) => {
        lastScaleSignature = ''
        pageIndEl.textContent = rowRefs[0]?.rowEl.dataset.a4Page || formatA4PageIndicator(1, docxTotal)
        notesToggleBtn.textContent = `边注 · ${totalNotes}`
        applyScale()
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => { if (!destroyed && enforceA4ZeroTruncationHeight(rowRefs)) applyScale() })
        }
      },
    })
  }

  const scheduleResizeScale = (observedWidth = 0) => {
    if (destroyed || zoomMode !== 'fit') return
    const nextW = observedWidth > 0 ? Math.round(observedWidth) : Number(deskEl.clientWidth || 0)
    if (nextW > 0 && nextW === prevRoWidth && Math.abs(nextW - lastRoWidth) <= 20) {
      latchedNarrowWidth = Math.min(nextW, lastRoWidth)
      if (nextW > latchedNarrowWidth) return
    } else if (nextW > 0 && nextW !== lastRoWidth) {
      prevRoWidth = lastRoWidth
      lastRoWidth = nextW
      latchedNarrowWidth = 0
    }
    if (typeof requestAnimationFrame === 'function') {
      if (resizeRafId !== null) return
      resizeRafId = requestAnimationFrame(() => { resizeRafId = null; if (!destroyed && zoomMode === 'fit') applyScale() })
    } else {
      applyScale()
    }
  }

  const resizeObserver = typeof ResizeObserver === 'function'
    ? new ResizeObserver((entries) => scheduleResizeScale(Number(entries?.[0]?.contentRect?.width || 0)))
    : null
  resizeObserver?.observe(deskEl)
  const onWindowResize = () => scheduleResizeScale()
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') window.addEventListener('resize', onWindowResize)
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => { if (!destroyed && zoomMode === 'fit') applyScale() })
  }

  return {
    el: shell,
    getScale: () => zoomScale,
    getZoomMode: () => zoomMode,
    getPageCount: () => rowRefs.length,
    getPageIndicator: () => pageIndEl.textContent,
    getFullText: () => {
      if (String(markdown || '').trim()) return String(markdown)
      return rowRefs
        .map((r) => String(r.pageEl?.querySelector?.('.v5-a4-content')?.textContent || r.pageEl?.textContent || '').trim())
        .filter(Boolean)
        .join('\n\n')
    },
    applyScale,
    setRailCollapsed(collapsed) {
      isRailCollapsed = Boolean(collapsed)
      if (isRailCollapsed) forceNotesOpenInCompact = false
      applyScale()
      if (railTimer) clearTimeout(railTimer)
      railTimer = setTimeout(() => applyScale(), 220)
    },
    addAnnotation(ann) {
      if (!ann || typeof ann !== 'object') return false
      activeAnnotations =
        ann.id && activeAnnotations.some((existing) => existing?.id === ann.id)
          ? activeAnnotations.map((existing) => (existing?.id === ann.id ? ann : existing))
          : [...activeAnnotations, ann]
      if (!destroyed) syncA4MarginNotesDom({ activeAnnotations, rowRefs, notesToggleBtn, onCardActivate: handleCardActivate })
      applyScale()
      return true
    },
    setAnnotations(nextList) {
      activeAnnotations = Array.isArray(nextList) ? [...nextList] : []
      if (!destroyed) syncA4MarginNotesDom({ activeAnnotations, rowRefs, notesToggleBtn, onCardActivate: handleCardActivate })
      applyScale()
    },
    focusTarget: (opts) => focusA4Target(rowRefs, pageIndEl, opts, setFocusTimer),
    destroy() {
      destroyed = true
      if (activeFocusTimer) clearTimeout(activeFocusTimer)
      if (railTimer) clearTimeout(railTimer)
      if (resizeRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(resizeRafId)
        resizeRafId = null
      }
      resizeObserver?.disconnect()
      deskEl.removeEventListener?.('scroll', updateScrollPageIndicator)
      deskEl.removeEventListener?.('wheel', onA4Wheel)
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') window.removeEventListener('resize', onWindowResize)
    },
  }
}
