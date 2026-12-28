// PDF & Image/Scan Non-Word Viewers for XuZhang V5 (`art-supplemental-file-previews.html`).
//   1. PDF: True page-aspect placeholders + lazy viewport probing + official PDF.js TextLayer
//      (with ctx.measureText scaleX fallback) + ±6 sliding-window canvas virtualization + Margin Notes
//   2. Image / Scan: Elevated #FFFFFF porcelain mat + `- / % / + | 适配 | ↻ 旋转`
// Strictly safe DOM node construction — ZERO unsafe HTML strings, ZERO translucent blur.

import {
  A4_HEIGHT_PX,
  A4_MAX_SCALE,
  A4_MIN_SCALE,
  A4_WIDTH_PX,
  A4_ZOOM_STEP,
  state,
} from '../../modules/state.js'
import { A4_COMPACT_BREAKPOINT_PX, normalizeMarginNotes } from './a4-paper-viewer.js'
import {
  PDF_LANDSCAPE_MAX_WIDTH_PX,
  PDF_VIRTUAL_WINDOW_RADIUS,
  buildSelectablePdfTextLayer,
  computeLogicalPageDimensions,
  el,
  flashFocusPulse,
  formatFileSize,
  normalizeTextForMatch,
} from './dom-utils.js'
export { mountV5ImageViewer } from './image-viewer.js'

export {
  PDF_LANDSCAPE_MAX_WIDTH_PX,
  PDF_VIRTUAL_WINDOW_RADIUS,
  buildSelectablePdfTextLayer,
  computeLogicalPageDimensions,
}

export const PDF_MAX_CONCURRENT_RENDERS = 2

export function buildPdfDocumentOptions(buffer) {
  return {
    data: new Uint8Array(buffer),
    cMapUrl: '/vendor/pdfjs/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: '/vendor/pdfjs/standard_fonts/',
    wasmUrl: '/vendor/pdfjs/wasm/',
    iccUrl: '/vendor/pdfjs/iccs/',
    useSystemFonts: true,
    stopAtErrors: false,
  }
}

export function isPdfRenderCancelledError(err) {
  if (!err || typeof err !== 'object') return false
  const name = String(err.name || '')
  return name === 'RenderingCancelledException' || name === 'AbortException' || name === 'AbortError'
}

export function describePdfRenderError(err) {
  const raw = String(err?.message || '').trim()
  if (/timeout|timed out/i.test(raw)) return '页面渲染超时，可点击重新渲染或直接下载原文件查看'
  if (/memory|oom|canvas|alloc|size/i.test(raw)) return '页面图像分辨率较高导致渲染受限，可重新渲染或下载原件'
  if (/font|cmap|glyph|wasm|jpx|jbig2/i.test(raw)) return '页面包含特殊字体或图像编码，可重新渲染或下载原件查看'
  return '该页包含复杂版式或图形元素，可重新渲染该页或直接下载原文件查看'
}

let pdfJsPromise = null
function defaultLoadPdfJs() {
  if (!pdfJsPromise) {
    pdfJsPromise = import('../../vendor/pdfjs/pdf.min.mjs').then((mod) => {
      if (mod?.GlobalWorkerOptions) {
        mod.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs?v=legacy-6.5.438'
      }
      return mod
    })
  }
  return pdfJsPromise
}

export async function mountV5PdfViewer(
  container,
  {
    file,
    fetchBuffer,
    downloadUrl = '#',
    loadPdfJs = defaultLoadPdfJs,
    initialPage = 1,
    metaLabel = 'PDF 固定版式',
    loadingLabel = '正在加载 PDF…',
    fallbackHint = '',
    versionLabel = '',
    onOpenVersions = null,
    annotations = [],
    railCollapsed = Boolean(state.railCollapsed),
    notesVisible = true,
    onNoteClick = null,
    onScaleChange = null,
    showDownloadButton = true,
    virtualWindowRadius = PDF_VIRTUAL_WINDOW_RADIUS,
  } = {},
) {
  let destroyed = false
  let fallbackActive = false
  let zoomMode = 'fit'
  let zoomScale = 0.65
  let isRailCollapsed = Boolean(railCollapsed)
  let showNotesPref = Boolean(notesVisible)
  let forceNotesOpenInCompact = false
  let activeAnnotations = Array.isArray(annotations) ? [...annotations] : []
  let loadingTask = null
  let pdfDoc = null
  let pdfJsRef = null
  let focusTimer = null
  let railTimer = null
  let resizeRafId = null
  let lastScaleSignature = ''
  let lastRoWidth = 0
  let prevRoWidth = 0
  let currentPageNum = Math.max(1, Number(initialPage) || 1)
  const evictRadius = Math.max(1, Number(virtualWindowRadius) || PDF_VIRTUAL_WINDOW_RADIUS)
  const renderedPages = new Set()
  const renderingPages = new Set()
  const queuedPages = new Set()
  const renderQueue = []
  const activeRenderTasks = new Map()
  const probingPages = new Set()
  let activeRenderCount = 0

  const shell = el('div', { className: 'v5-viewer-shell', dataset: { v5Viewer: 'pdf' } })
  const indEl = el('span', { className: 'v5-vb-ind', text: loadingLabel })
  const notesToggleBtn = el('button', {
    type: 'button',
    className: 'v5-a4-notes-toggle is-hidden',
    text: '边注 · 0',
    on: { click: () => { forceNotesOpenInCompact = !forceNotesOpenInCompact; applyScale({ force: true }) } },
  })
  const btnMinus = el('button', { type: 'button', className: 'v5-z-btn', text: '−', title: '缩小', dataset: { zoomAction: 'minus' } })
  const pctEl = el('span', { className: 'v5-z-pct', text: '65%' })
  const btnPlus = el('button', { type: 'button', className: 'v5-z-btn', text: '+', title: '放大', dataset: { zoomAction: 'plus' } })
  const btnFit = el('button', { type: 'button', className: 'v5-z-btn is-active', title: '适配宽度', dataset: { zoomAction: 'fit' } }, '适配', el('span', { className: 'v5-btn-ext', text: '宽度' }))
  const btn100 = el('button', { type: 'button', className: 'v5-z-btn', text: '100%', dataset: { zoomAction: '100' } })

  const hasDownloadUrl = Boolean(showDownloadButton && downloadUrl && downloadUrl !== '#')
  const downloadActionEl = hasDownloadUrl
    ? el('a', { className: 'v5-z-btn', href: downloadUrl, target: '_blank', rel: 'noopener noreferrer', download: '', title: '下载原件' }, '下载', el('span', { className: 'v5-btn-ext', text: '原件' }))
    : null

  const barLeftChildren = [el('span', { className: 'v5-vb-file', text: file?.filename || 'PDF 文档' })]
  if (versionLabel && typeof onOpenVersions === 'function') {
    barLeftChildren.push(
      el('button', {
        type: 'button',
        className: 'v5-a4-zb-ver-btn',
        text: `${versionLabel} · 版本`,
        title: '查看版本记录与差异对比',
        on: { click: () => onOpenVersions(versionLabel) },
      }),
    )
  }
  barLeftChildren.push(
    el('span', { className: 'v5-vb-meta', text: `· ${metaLabel}${file?.bytes ? ` · ${formatFileSize(file.bytes)}` : ''}` }),
  )

  const bar = el(
    'div',
    { className: 'v5-viewer-bar' },
    el('div', { className: 'v5-vb-left' }, ...barLeftChildren),
    el(
      'div',
      { className: 'v5-vb-right' },
      indEl,
      notesToggleBtn,
      el(
        'div',
        { className: 'v5-zoom-ctrl', role: 'group', 'aria-label': 'PDF 缩放控制' },
        btnMinus, pctEl, btnPlus, el('span', { className: 'v5-z-sep', 'aria-hidden': 'true' }), btnFit, btn100,
      ),
      downloadActionEl,
    ),
  )

  const desk = el('div', { className: 'v5-pdf-desk', tabindex: '-1' })
  const stack = el(
    'div',
    { className: 'v5-pdf-stack' },
    el(
      'div',
      { className: 'v5-skel-page-card', role: 'status', dataset: { v5PdfLoading: '1' } },
      el('div', { className: 'v5-skel-title' }),
      el('div', { className: 'v5-skel-line is-w92' }),
      el('div', { className: 'v5-skel-line is-w84' }),
      el('div', { className: 'v5-skel-line is-w76' }),
      el('div', { className: 'v5-skel-block' }),
    ),
  )
  desk.appendChild(stack)
  shell.append(bar, desk)
  container.replaceChildren(shell)

  const pageEntries = []

  function resolveLayoutMetrics() {
    const totalNotes = activeAnnotations.filter((a) => a && a.status !== 'dismissed').length
    const winW = typeof window !== 'undefined' && Number(window.innerWidth) > 0 ? window.innerWidth : 1440
    const isCompact = winW <= A4_COMPACT_BREAKPOINT_PX
    const shouldFoldMargins = Boolean(
      totalNotes > 0 && (!showNotesPref || (isCompact && !isRailCollapsed && !forceNotesOpenInCompact)),
    )
    const showMarginSideBySide = Boolean(totalNotes > 0 && !shouldFoldMargins)
    const showNotesToggle = Boolean(totalNotes > 0 && showNotesPref && isCompact && !isRailCollapsed)
    const deskW = desk.clientWidth || 640
    const marginReserve = showMarginSideBySide ? (isCompact ? 152 : 196) : 0
    const avail = Math.max(320, deskW - 96 - marginReserve)
    const baseLogicalW = pageEntries[0]?.logicalWidth || A4_WIDTH_PX
    const rawFit = Math.floor((avail / Math.max(A4_WIDTH_PX, baseLogicalW)) * 100) / 100
    const fitScale = Math.min(1.0, Math.max(A4_MIN_SCALE, rawFit))
    return { totalNotes, shouldFoldMargins, showNotesToggle, avail, baseLogicalW, fitScale }
  }

  function applyScale({ force = false } = {}) {
    if (destroyed) return
    const layout = resolveLayoutMetrics()
    zoomScale = zoomMode === 'fit'
      ? layout.fitScale
      : Math.min(A4_MAX_SCALE, Math.max(A4_MIN_SCALE, zoomScale))

    const scaleSig = `${zoomScale}|${zoomMode}|${layout.avail}|${layout.shouldFoldMargins ? 1 : 0}|${pageEntries.length}|${renderedPages.size}|${layout.totalNotes}`
    if (!force && scaleSig === lastScaleSignature) return
    lastScaleSignature = scaleSig

    for (const entry of pageEntries) {
      const logicalW = entry.logicalWidth || A4_WIDTH_PX
      const logicalH = entry.logicalHeight || A4_HEIGHT_PX
      const entryScale = zoomMode === 'fit' && logicalW > layout.baseLogicalW
        ? Math.min(zoomScale, Math.max(A4_MIN_SCALE, Math.floor((layout.avail / logicalW) * 100) / 100))
        : zoomScale
      entry.scaleBox.style.width = `${Math.round(logicalW * entryScale)}px`
      entry.scaleBox.style.height = `${Math.round(logicalH * entryScale)}px`
      entry.pageEl.style.width = `${logicalW}px`
      entry.pageEl.style.height = `${logicalH}px`
      entry.pageEl.style.transformOrigin = 'top left'
      entry.pageEl.style.transform = `scale(${entryScale})`
      if (entry.marginCol) entry.marginCol.classList.toggle('is-folded', layout.shouldFoldMargins)
    }

    pctEl.textContent = `${Math.round(zoomScale * 100)}%`
    btnFit.classList.toggle('is-active', zoomMode === 'fit')
    btn100.classList.toggle('is-active', zoomMode === 'manual' && Math.abs(zoomScale - 1.0) < 0.005)
    notesToggleBtn.classList.toggle('is-hidden', !layout.showNotesToggle)
    notesToggleBtn.classList.toggle('is-active', !layout.shouldFoldMargins)
    onScaleChange?.({ scale: zoomScale, mode: zoomMode, pageCount: pageEntries.length })
  }

  function renderMarginColForEntry(colEl, pageNotes, isFirstWithNotes) {
    colEl.replaceChildren()
    if (!pageNotes || pageNotes.length === 0) return
    if (isFirstWithNotes) colEl.appendChild(el('div', { className: 'v5-a4-mkicker', text: 'MARGIN NOTES' }))
    for (const note of pageNotes) {
      const toneCls = note.tone === 'amber' ? ' is-amber' : note.tone === 'sla' ? ' is-sla' : ''
      colEl.appendChild(
        el(
          'button',
          {
            type: 'button',
            className: `v5-mn-card${toneCls}`,
            dataset: { noteId: note.id, notePage: String(note.page) },
            on: { click: () => { focusTarget({ page: note.page, highlight: note.exact || note.sectionTitle || null }); onNoteClick?.(note) } },
          },
          el('div', { className: 'v5-mn-tag', text: note.tag }),
          el('p', { className: 'v5-mn-body', text: note.body }),
          el('div', { className: 'v5-mn-src', text: note.source }),
        ),
      )
    }
  }

  function syncMarginNotesDom() {
    if (destroyed || pageEntries.length === 0) return
    const pageModels = pageEntries.map((entry) => ({
      pageNumber: entry.pageNum,
      blocks: [{ text: entry.pageText || entry.pageEl?.textContent || '' }],
    }))
    const { notesByPage, totalNotes } = normalizeMarginNotes(activeAnnotations, pageModels)
    let firstShown = false
    for (const entry of pageEntries) {
      const pNotes = notesByPage.get(entry.pageNum) || []
      if (totalNotes > 0) {
        if (!entry.marginCol) {
          entry.marginCol = el('aside', { className: 'v5-a4-margin-col', 'aria-label': `第 ${entry.pageNum} 页边注` })
          entry.wrapEl.appendChild(entry.marginCol)
        }
        const showKicker = pNotes.length > 0 && !firstShown
        if (showKicker) firstShown = true
        renderMarginColForEntry(entry.marginCol, pNotes, showKicker)
      } else if (entry.marginCol) {
        entry.marginCol.replaceChildren()
        entry.marginCol.remove?.()
        entry.marginCol = null
      }
    }
    notesToggleBtn.textContent = `边注 · ${totalNotes}`
  }

  function evictDistantPages(centerPageNum, radiusOverride = null) {
    const radius = Number.isInteger(Number(radiusOverride)) && Number(radiusOverride) >= 1
      ? Number(radiusOverride)
      : evictRadius
    // Drop queued or in-flight renders outside the active window so scrolling 24+ page decks never thrashes
    for (let i = renderQueue.length - 1; i >= 0; i -= 1) {
      const qEntry = renderQueue[i]
      if (Math.abs(qEntry.pageNum - centerPageNum) > radius) {
        renderQueue.splice(i, 1)
        queuedPages.delete(qEntry.pageNum)
      }
    }
    for (const [pageNum, task] of [...activeRenderTasks.entries()]) {
      if (Math.abs(pageNum - centerPageNum) > radius) {
        activeRenderTasks.delete(pageNum)
        try { task?.cancel?.() } catch { /* ignore */ }
      }
    }
    for (const pageNum of [...renderedPages]) {
      if (Math.abs(pageNum - centerPageNum) <= radius || renderingPages.has(pageNum)) continue
      const entry = pageEntries[pageNum - 1]
      if (!entry) continue
      const canvas = entry.pageEl.querySelector?.('canvas.v5-pdf-canvas')
      if (canvas) { canvas.width = 0; canvas.height = 0 }
      entry.pageEl.replaceChildren(
        el('div', { className: 'v5-pdf-page-placeholder', text: `第 ${pageNum} 页 · 滚动即可加载` }),
      )
      renderedPages.delete(pageNum)
    }
  }

  function applyEntryDimsPreservingScroll(entry, nextW, nextH) {
    if (entry.logicalWidth === nextW && entry.logicalHeight === nextH) return false
    const curScrollTop = Number(desk.scrollTop || 0)
    const oldH = parseFloat(entry.scaleBox.style?.height || '') || Number(entry.scaleBox.offsetHeight || 0)
    let isAboveViewport = false
    if (curScrollTop > 0 && oldH > 0) {
      const deskRect = typeof desk.getBoundingClientRect === 'function' ? desk.getBoundingClientRect() : null
      const wrapRect = typeof entry.wrapEl.getBoundingClientRect === 'function' ? entry.wrapEl.getBoundingClientRect() : null
      if (deskRect && wrapRect && deskRect.height > 0 && (wrapRect.height > 0 || wrapRect.bottom !== wrapRect.top)) {
        isAboveViewport = wrapRect.bottom <= deskRect.top + 40 || wrapRect.top < deskRect.top
      } else {
        isAboveViewport = Number(entry.wrapEl.offsetTop || 0) + oldH <= curScrollTop + 40
      }
    }
    entry.logicalWidth = nextW
    entry.logicalHeight = nextH
    applyScale({ force: true })
    if (isAboveViewport) {
      const newH = parseFloat(entry.scaleBox.style?.height || '') || Number(entry.scaleBox.offsetHeight || 0)
      const delta = newH - oldH
      if (Math.abs(delta) >= 1) desk.scrollTop = Math.max(0, curScrollTop + delta)
    }
    return true
  }

  async function probePageViewport(entry) {
    if (destroyed || !pdfDoc || entry.dimsProbed || probingPages.has(entry.pageNum)) return
    probingPages.add(entry.pageNum)
    try {
      const page = await pdfDoc.getPage(entry.pageNum)
      if (destroyed) return
      const dims = computeLogicalPageDimensions(page.getViewport({ scale: 1 }))
      entry.dimsProbed = true
      applyEntryDimsPreservingScroll(entry, dims.logicalWidth, dims.logicalHeight)
    } catch {
      // keep placeholder dimensions
    } finally {
      probingPages.delete(entry.pageNum)
    }
  }

  function probeNearbyViewports(centerPageNum) {
    const start = Math.max(1, centerPageNum - 3)
    const end = Math.min(pageEntries.length, centerPageNum + 6)
    for (let p = start; p <= end; p += 1) {
      const entry = pageEntries[p - 1]
      if (entry && !entry.dimsProbed) void probePageViewport(entry)
    }
  }

  async function renderCanvasAttempt(page, dims, logicalVp, dpr, pageNum) {
    const canvas = el('canvas', { className: 'v5-pdf-canvas' })
    canvas.width = Math.max(1, Math.round(dims.logicalWidth * dpr))
    canvas.height = Math.max(1, Math.round(dims.logicalHeight * dpr))
    canvas.style.width = `${dims.logicalWidth}px`
    canvas.style.height = `${dims.logicalHeight}px`

    const ctx2d = canvas.getContext?.('2d')
    if (ctx2d) {
      const renderTask = page.render({
        canvasContext: ctx2d,
        viewport: logicalVp,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
      })
      activeRenderTasks.set(pageNum, renderTask)
      try {
        await renderTask.promise
      } finally {
        if (activeRenderTasks.get(pageNum) === renderTask) {
          activeRenderTasks.delete(pageNum)
        }
      }
    }
    return canvas
  }

  async function renderPdfPageNow(entry) {
    if (destroyed || !pdfDoc || renderedPages.has(entry.pageNum) || renderingPages.has(entry.pageNum)) return
    renderingPages.add(entry.pageNum)
    activeRenderCount += 1
    try {
      const page = await pdfDoc.getPage(entry.pageNum)
      if (destroyed) return
      const dims = computeLogicalPageDimensions(page.getViewport({ scale: 1 }))
      const logicalVp = page.getViewport({ scale: dims.logicalScale })
      entry.dimsProbed = true
      applyEntryDimsPreservingScroll(entry, dims.logicalWidth, dims.logicalHeight)

      const rawDpr = Math.min(typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1, 2)
      let canvas = null
      try {
        canvas = await renderCanvasAttempt(page, dims, logicalVp, rawDpr, entry.pageNum)
      } catch (firstErr) {
        if (destroyed || isPdfRenderCancelledError(firstErr)) throw firstErr
        // Automatically downgrade HiDPI canvas (dpr > 1 -> 1) once to recover from GPU/memory pressure on large decks
        if (rawDpr > 1) {
          canvas = await renderCanvasAttempt(page, dims, logicalVp, 1, entry.pageNum)
        } else {
          throw firstErr
        }
      }
      if (destroyed) return
      const textLayer = await buildSelectablePdfTextLayer(page, logicalVp, pdfJsRef)
      if (destroyed) return
      if (textLayer) entry.pageText = String(textLayer.textContent || '').trim()
      entry.pageEl.replaceChildren(...(textLayer ? [canvas, textLayer] : [canvas]))
      renderedPages.add(entry.pageNum)
      applyScale({ force: true })
    } catch (err) {
      if (destroyed || isPdfRenderCancelledError(err)) return
      console.warn('[v5-pdf] page render failed', entry.pageNum, err)
      if (!destroyed) {
        const retryBtn = el('button', {
          type: 'button', className: 'v5-z-btn v5-pdf-fallback-retry', text: '重新渲染该页',
          dataset: { pdfRetryPage: String(entry.pageNum) },
          on: { click: () => {
            renderedPages.delete(entry.pageNum)
            entry.pageEl.replaceChildren(el('div', { className: 'v5-pdf-page-placeholder', text: `第 ${entry.pageNum} 页 · 正在重新渲染…` }))
            enqueuePdfPageRender(entry, { front: true })
          } },
        })
        const dlLink = downloadUrl && downloadUrl !== '#'
          ? el('a', { className: 'v5-z-btn v5-pdf-fallback-dl', href: downloadUrl, target: '_blank', rel: 'noopener noreferrer', download: '', text: '直接下载原文件' })
          : null
        entry.pageEl.replaceChildren(el('div', { className: 'v5-pdf-page-fallback', role: 'alert' },
          el('span', { className: 'v5-pdf-fallback-title', text: `第 ${entry.pageNum} 页渲染失败` }),
          el('span', { className: 'v5-pdf-fallback-hint', text: describePdfRenderError(err) }),
          el('div', { className: 'v5-pdf-fallback-actions' }, retryBtn, dlLink),
        ))
        applyScale({ force: true })
      }
    } finally {
      activeRenderTasks.delete(entry.pageNum)
      renderingPages.delete(entry.pageNum)
      activeRenderCount = Math.max(0, activeRenderCount - 1)
      drainRenderQueue()
    }
  }

  function drainRenderQueue() {
    if (destroyed || !pdfDoc) return
    while (activeRenderCount < PDF_MAX_CONCURRENT_RENDERS && renderQueue.length > 0) {
      renderQueue.sort(
        (a, b) => Math.abs(a.pageNum - currentPageNum) - Math.abs(b.pageNum - currentPageNum),
      )
      const next = renderQueue.shift()
      if (!next) break
      queuedPages.delete(next.pageNum)
      if (renderedPages.has(next.pageNum) || renderingPages.has(next.pageNum)) continue
      void renderPdfPageNow(next)
    }
  }

  function enqueuePdfPageRender(entry, { front = false } = {}) {
    if (destroyed || !pdfDoc || !entry || renderedPages.has(entry.pageNum) || renderingPages.has(entry.pageNum) || queuedPages.has(entry.pageNum)) return
    queuedPages.add(entry.pageNum)
    if (front) renderQueue.unshift(entry)
    else renderQueue.push(entry)
    drainRenderQueue()
  }

  function renderNearbyPages(centerPageNum) {
    currentPageNum = centerPageNum
    evictDistantPages(centerPageNum)
    probeNearbyViewports(centerPageNum)
    const start = Math.max(1, centerPageNum - 1)
    const end = Math.min(pageEntries.length, centerPageNum + 2)
    // Enqueue current page first so user sees active slide immediately on 24-page decks
    const ordered = [centerPageNum]
    for (let p = start; p <= end; p += 1) {
      if (p !== centerPageNum) ordered.push(p)
    }
    for (const p of ordered) {
      const entry = pageEntries[p - 1]
      if (entry) enqueuePdfPageRender(entry)
    }
  }

  function updateCurrentPageOnScroll() {
    if (destroyed || pageEntries.length === 0) return
    const deskTop = desk.getBoundingClientRect ? desk.getBoundingClientRect().top : 0
    let cur = 1
    for (const entry of pageEntries) {
      const top = entry.wrapEl.getBoundingClientRect ? entry.wrapEl.getBoundingClientRect().top : 9999
      if (top - deskTop <= 140) cur = entry.pageNum
    }
    indEl.textContent = `第 ${cur} / ${pageEntries.length} 页`
    for (const entry of pageEntries) entry.gutterEl.classList.toggle('is-cur', entry.pageNum === cur)
    renderNearbyPages(cur)
  }

  function focusTarget({ page = null, section = null, highlight = null } = {}) {
    if (pageEntries.length === 0) return false
    let targetNum = Number.isInteger(Number(page)) && Number(page) >= 1 ? Number(page) : 0
    const hlNeedle = normalizeTextForMatch(highlight)
    const secNeedle = normalizeTextForMatch(section)
    if (!targetNum && (hlNeedle || secNeedle)) {
      const hit = pageEntries.find((e) => {
        const txt = normalizeTextForMatch(e.pageText || e.pageEl?.textContent)
        return (hlNeedle && txt.includes(hlNeedle)) || (secNeedle && txt.includes(secNeedle))
      })
      if (hit) targetNum = hit.pageNum
    }
    targetNum = Math.min(Math.max(1, targetNum || 1), pageEntries.length)
    const entry = pageEntries[targetNum - 1]
    if (!entry) return false
    renderNearbyPages(targetNum)
    entry.wrapEl.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
    indEl.textContent = `第 ${targetNum} / ${pageEntries.length} 页`
    for (const item of pageEntries) item.gutterEl.classList.toggle('is-cur', item.pageNum === targetNum)
    let pulseNode = entry.scaleBox
    if (hlNeedle || secNeedle) {
      const spans = entry.pageEl.querySelectorAll?.('.v5-pdf-text-span') || []
      const matchedSpan = spans.find((sp) => {
        const t = normalizeTextForMatch(sp.textContent)
        return (hlNeedle && t.includes(hlNeedle)) || (secNeedle && t.includes(secNeedle))
      })
      if (matchedSpan) pulseNode = matchedSpan
    }
    if (focusTimer) clearTimeout(focusTimer)
    focusTimer = flashFocusPulse(pulseNode, 1500)
    return true
  }

  function onPdfWheel(e) {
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
  desk.addEventListener('scroll', updateCurrentPageOnScroll, { passive: true })
  desk.addEventListener('wheel', onPdfWheel, { passive: false })

  const ro = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => {
        if (destroyed || zoomMode !== 'fit') return
        const nextW = Number(desk.clientWidth || 0)
        if (nextW > 0 && nextW === prevRoWidth && Math.abs(nextW - lastRoWidth) <= 20) {
          if (nextW > Math.min(nextW, lastRoWidth)) return
        } else if (nextW > 0 && nextW !== lastRoWidth) {
          prevRoWidth = lastRoWidth
          lastRoWidth = nextW
        }
        if (typeof requestAnimationFrame === 'function') {
          if (resizeRafId !== null) return
          resizeRafId = requestAnimationFrame(() => { resizeRafId = null; if (!destroyed && zoomMode === 'fit') applyScale() })
        } else {
          applyScale()
        }
      })
    : null
  ro?.observe(desk)

  async function loadPdfDocumentIntoViewer() {
    fallbackActive = false
    pageEntries.length = 0
    renderedPages.clear()
    renderingPages.clear()
    queuedPages.clear()
    renderQueue.length = 0
    probingPages.clear()
    indEl.textContent = loadingLabel
    try {
      const [pdfjsLib, buffer] = await Promise.all([
        loadPdfJs(),
        typeof fetchBuffer === 'function' ? fetchBuffer() : null,
      ])
      if (destroyed) return
      if (!pdfjsLib || typeof pdfjsLib.getDocument !== 'function' || !buffer) {
        throw new Error('PDF 渲染引擎暂不可用')
      }
      pdfJsRef = pdfjsLib
      loadingTask = pdfjsLib.getDocument(buildPdfDocumentOptions(buffer))
      pdfDoc = await loadingTask.promise
      if (destroyed) {
        void (loadingTask?.destroy?.() ?? pdfDoc?.loadingTask?.destroy?.() ?? pdfDoc?.destroy?.())
        return
      }

      const numPages = Math.max(1, Number(pdfDoc.numPages) || 1)
      let defaultDims = { logicalWidth: A4_WIDTH_PX, logicalHeight: A4_HEIGHT_PX }
      try {
        const firstPage = await pdfDoc.getPage(1)
        if (!destroyed && firstPage && typeof firstPage.getViewport === 'function') {
          defaultDims = computeLogicalPageDimensions(firstPage.getViewport({ scale: 1 }))
        }
      } catch {
        // keep default portrait A4 dimensions
      }
      if (destroyed) {
        void (loadingTask?.destroy?.() ?? pdfDoc?.loadingTask?.destroy?.() ?? pdfDoc?.destroy?.())
        return
      }

      stack.replaceChildren()
      const clampedInit = Math.min(Math.max(1, initialPage), numPages)
      for (let p = 1; p <= numPages; p += 1) {
        const gutterEl = el('div', { className: `v5-pdf-pg-gutter${p === clampedInit ? ' is-cur' : ''}`, text: `P.${p}` })
        const pageEl = el(
          'article',
          { className: 'v5-pdf-page', dataset: { pdfPage: String(p), pageNumber: String(p) } },
          el('div', { className: 'v5-pdf-page-placeholder', text: `第 ${p} 页 · 正在载入…` }),
        )
        const scaleBox = el('div', { className: 'v5-pdf-scale-box' }, pageEl)
        const wrapEl = el('div', { className: 'v5-pdf-page-wrap', dataset: { pdfPage: String(p) } }, gutterEl, scaleBox)
        pageEntries.push({
          pageNum: p,
          logicalWidth: defaultDims.logicalWidth,
          logicalHeight: defaultDims.logicalHeight,
          dimsProbed: p === 1,
          pageText: '',
          gutterEl,
          scaleBox,
          pageEl,
          wrapEl,
          marginCol: null,
        })
        stack.appendChild(wrapEl)
      }

      syncMarginNotesDom()
      indEl.textContent = `第 ${clampedInit} / ${numPages} 页`
      applyScale({ force: true })
      renderNearbyPages(clampedInit)
    } catch (err) {
      if (destroyed || err?.name === 'AbortError' || err?.code === 20) {
        return
      }
      fallbackActive = true
      if (!destroyed) {
        indEl.textContent = '原件下载回退'
        const reloadDocBtn = typeof fetchBuffer === 'function'
          ? el('button', {
              type: 'button', className: 'v5-hairline-btn', dataset: { pdfReloadDoc: '1' }, text: '重新加载预览',
              on: { click: () => {
                stack.replaceChildren(el('div', { className: 'v5-skel-page-card', role: 'status', dataset: { v5PdfLoading: '1' } }, el('div', { className: 'v5-skel-title' }), el('div', { className: 'v5-skel-line is-w92' }), el('div', { className: 'v5-skel-line is-w84' })))
                void loadPdfDocumentIntoViewer()
              } },
            })
          : null
        const dlBtn = downloadUrl && downloadUrl !== '#'
          ? el('a', { className: 'v5-hairline-btn', href: downloadUrl, target: '_blank', rel: 'noopener noreferrer', download: '', text: '直接下载原文件' })
          : null
        stack.replaceChildren(el('div', { className: 'v5-fallback-porcelain' },
          el('h3', { className: 'v5-fallback-title', text: file?.filename || 'PDF 文档' }),
          el('p', { className: 'v5-fallback-sub', text: err?.message || fallbackHint || '当前环境无法直接解析此文档，可重试或直接下载原件查看。' }),
          el('div', { className: 'v5-pdf-fallback-actions' }, reloadDocBtn, dlBtn),
        ))
      }
    }
  }

  await loadPdfDocumentIntoViewer()
  if (destroyed) return { destroy() {} }

  async function getFullTextAsync() {
    if (destroyed || pageEntries.length === 0) return ''
    if (pdfDoc) {
      for (const entry of pageEntries) {
        if (destroyed) break
        if (entry.pageText) continue
        try {
          const page = await pdfDoc.getPage(entry.pageNum)
          if (destroyed || !page || typeof page.getTextContent !== 'function') continue
          const tc = await page.getTextContent()
          const items = Array.isArray(tc?.items) ? tc.items : []
          let buf = ''
          for (const it of items) {
            if (typeof it?.str === 'string') buf += it.str
            if (it?.hasEOL) buf += '\n'
          }
          entry.pageText = buf.trim()
        } catch {
          // skip unreadable page
        }
      }
    }
    if (destroyed) return ''
    return pageEntries.map((e) => e.pageText).filter(Boolean).join('\n\n')
  }

  return {
    el: shell,
    getPageCount: () => pageEntries.length,
    getRenderedPageCount: () => renderedPages.size,
    getCurrentPage: () => currentPageNum,
    getScale: () => zoomScale,
    getZoomMode: () => zoomMode,
    isFallback: () => fallbackActive,
    applyScale: () => applyScale({ force: true }),
    getFullText: () => pageEntries.map((e) => e.pageText).filter(Boolean).join('\n\n'),
    getFullTextAsync,
    focusTarget,
    evictDistantPages,
    setRailCollapsed(collapsed) {
      isRailCollapsed = Boolean(collapsed)
      if (isRailCollapsed) forceNotesOpenInCompact = false
      applyScale({ force: true })
      if (railTimer) clearTimeout(railTimer)
      railTimer = setTimeout(() => applyScale({ force: true }), 220)
    },
    setNotesVisible(visible) { showNotesPref = Boolean(visible); applyScale({ force: true }) },
    addAnnotation(ann) {
      if (!ann || typeof ann !== 'object') return false
      activeAnnotations = ann.id && activeAnnotations.some((e) => e?.id === ann.id)
        ? activeAnnotations.map((e) => (e?.id === ann.id ? ann : e))
        : [...activeAnnotations, ann]
      syncMarginNotesDom()
      applyScale({ force: true })
      return true
    },
    setAnnotations(nextList) { activeAnnotations = Array.isArray(nextList) ? [...nextList] : []; syncMarginNotesDom(); applyScale({ force: true }) },
    destroy() {
      destroyed = true
      renderQueue.length = 0
      queuedPages.clear()
      for (const task of activeRenderTasks.values()) {
        try { task?.cancel?.() } catch { /* ignore */ }
      }
      activeRenderTasks.clear()
      if (focusTimer) clearTimeout(focusTimer)
      if (railTimer) clearTimeout(railTimer)
      if (resizeRafId !== null && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(resizeRafId); resizeRafId = null }
      ro?.disconnect()
      desk.removeEventListener?.('scroll', updateCurrentPageOnScroll)
      desk.removeEventListener?.('wheel', onPdfWheel)
      try { void (loadingTask?.destroy?.() ?? pdfDoc?.loadingTask?.destroy?.() ?? pdfDoc?.destroy?.()) } catch { /* ignore */ }
    },
  }
}
