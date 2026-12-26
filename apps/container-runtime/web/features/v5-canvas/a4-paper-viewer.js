// Rigid Fixed-Size A4 Stacked Paper Sheets Viewer (`主文档`) for XuZhang V5.
// Every page lives on a locked physical 794px × 1123px (1 : 1.4142) logical coordinate plane,
// scaled strictly as ONE rigid unit via `transform: scale(s)` inside an exact-sized outer wrapper.
// Supports true offscreen DOM-measured pagination, row-by-row splittable tables with cloned
// `<thead>` (`（续表）`), zero-truncation safety expansion, and non-clipping DOCX fallback sizing.

import {
  A4_HEIGHT_PX,
  A4_MAX_SCALE,
  A4_MIN_SCALE,
  A4_WIDTH_PX,
  A4_ZOOM_STEP,
  computeA4FitScale,
  state,
} from '../../modules/state.js'
import { el, extractSectionCode, flashFocusPulse, normalizeTextForMatch } from './dom-utils.js'
import {
  A4_COMPACT_BREAKPOINT_PX,
  A4_COMPACT_DESK_PAD_PX,
  A4_COMPACT_MARGIN_RESERVE_PX,
  A4_PAGE_GAP_PX,
  computeTableColumnPercents,
  paginateMarkdownByDomMeasurement,
  paginateMarkdownToA4Pages,
  renderA4PageBlocks,
} from './a4-pagination.js'

export {
  A4_COMPACT_BREAKPOINT_PX,
  A4_COMPACT_DESK_PAD_PX,
  A4_COMPACT_MARGIN_RESERVE_PX,
  A4_PAGE_GAP_PX,
  computeTableColumnPercents,
  paginateMarkdownByDomMeasurement,
  paginateMarkdownToA4Pages,
}

export function computeResponsiveA4Layout({
  deskWidthPx,
  windowWidthPx = typeof window !== 'undefined' ? window.innerWidth : 1440,
  railCollapsed = Boolean(state.railCollapsed),
  hasMarginNotes = false,
  forceNotesOpenInCompact = false,
} = {}) {
  const winW = Number(windowWidthPx) || 1440
  const isCompact = winW <= A4_COMPACT_BREAKPOINT_PX
  const shouldFoldMargins = Boolean(hasMarginNotes && isCompact && !railCollapsed && !forceNotesOpenInCompact)
  const showMarginSideBySide = Boolean(hasMarginNotes && !shouldFoldMargins)
  const showNotesToggle = Boolean(hasMarginNotes && isCompact && !railCollapsed)

  let fitScale
  if (isCompact) {
    const reserved = showMarginSideBySide ? A4_COMPACT_MARGIN_RESERVE_PX : A4_COMPACT_DESK_PAD_PX
    const avail = Math.max(340, (Number(deskWidthPx) || 572) - reserved)
    fitScale = Math.min(1.0, Math.max(A4_MIN_SCALE, Math.floor((avail / A4_WIDTH_PX) * 100) / 100))
  } else {
    fitScale = computeA4FitScale(Number(deskWidthPx) || 680, showMarginSideBySide)
  }

  return {
    isCompact,
    shouldFoldMargins,
    showMarginSideBySide,
    showNotesToggle,
    fitScale,
    outerWidthPx: Math.round(A4_WIDTH_PX * fitScale),
    outerHeightPx: Math.round(A4_HEIGHT_PX * fitScale),
  }
}

function resolveMarginTone(note) {
  const explicit = String(note?.tone || '').toLowerCase()
  if (explicit === 'amber' || explicit === 'warn' || explicit === 'danger') return 'amber'
  if (explicit === 'sla' || explicit === 'glacier' || explicit === 'success') return 'sla'
  const intent = String(note?.intent || note?.presetId || '').toLowerCase()
  if (intent === 'verify' || intent === 'flag_risk' || intent === 'warn') return 'amber'
  if (intent === 'approve') return 'sla'
  return 'indigo'
}

export function normalizeMarginNotes(annotations = [], pages = []) {
  const visible = (Array.isArray(annotations) ? annotations : []).filter((a) => a && a.status !== 'dismissed')
  const notesByPage = new Map()
  for (const ann of visible) {
    const loc = ann.anchor?.locator || {}
    let pageNum = Number(loc.page)
    if (!Number.isInteger(pageNum) || pageNum < 1 || pageNum > Math.max(1, pages.length)) {
      pageNum = 0
      const exactNeedle = normalizeTextForMatch(loc.exact)
      const secNeedle = normalizeTextForMatch(loc.sectionTitle)
      for (const pg of pages) {
        const pageText = (pg.blocks || [])
          .map((b) => b.text || (b.items ? b.items.join(' ') : '') || (b.rows ? b.rows.flat().join(' ') : ''))
          .join(' ')
          .toLowerCase()
        if ((exactNeedle && pageText.includes(exactNeedle)) || (secNeedle && pageText.includes(secNeedle))) {
          pageNum = pg.pageNumber
          break
        }
      }
      if (!pageNum) pageNum = 1
    }
    const noteObj = {
      id: ann.id || `mn_${pageNum}_${notesByPage.get(pageNum)?.length || 0}`,
      page: pageNum,
      tag:
        ann.tag ||
        (loc.sectionTitle
          ? `${extractSectionCode(loc.sectionTitle) || loc.sectionTitle} ${ann.presetLabel || ''}`.trim()
          : ann.presetLabel || '审校边注'),
      body: ann.comment || loc.exact || ann.presetLabel || '已记录修订备注',
      source: ann.source || (ann.status === 'resolved' ? '✓ 已同步解决' : loc.sectionTitle || `第 ${pageNum} 页`),
      tone: resolveMarginTone(ann),
      sectionTitle: loc.sectionTitle || '',
      exact: loc.exact || '',
      raw: ann,
    }
    if (!notesByPage.has(pageNum)) notesByPage.set(pageNum, [])
    notesByPage.get(pageNum).push(noteObj)
  }
  return { notesByPage, totalNotes: visible.length }
}

export function formatA4PageIndicator(pageNum, totalPages, sectionCode = '') {
  const base = `第 ${pageNum} / ${totalPages} 页`
  return sectionCode ? `${base} · ${sectionCode}` : base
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

  const pages = Array.isArray(customPages) && customPages.length > 0
    ? customPages.map((p, idx) => ({ ...p, pageNumber: p.pageNumber || idx + 1, totalPages: customPages.length }))
    : (paginateMarkdownByDomMeasurement(markdown, { docTitle, filename }) ||
       paginateMarkdownToA4Pages(markdown, { docTitle, filename }))

  const totalPages = pages.length
  const shell = el('div', {
    className: 'v5-a4-shell',
    dataset: { v5View: 'doc', a4Width: String(A4_WIDTH_PX), a4Height: String(A4_HEIGHT_PX) },
  })

  // Sticky 36px Zoom Bar
  const zbLeft = el('div', { className: 'v5-a4-zb-l' }, el('span', { className: 'v5-a4-zb-file', text: filename }))
  if (versionLabel && typeof onOpenVersions === 'function') {
    zbLeft.appendChild(
      el('button', {
        type: 'button',
        className: 'v5-a4-zb-ver-btn',
        text: `${versionLabel} · 版本`,
        title: '查看版本记录与差异对比',
        on: { click: () => onOpenVersions(versionLabel) },
      }),
    )
  }
  zbLeft.appendChild(el('span', { className: 'v5-a4-zb-tag', text: '· A4 固定版式' }))

  const pageIndEl = el('span', {
    className: 'v5-a4-page-ind',
    text: formatA4PageIndicator(1, totalPages, pages[0]?.sectionCode || ''),
  })

  const notesToggleBtn = el('button', {
    type: 'button',
    className: 'v5-a4-notes-toggle is-hidden',
    text: '边注 · 0',
    on: {
      click: () => {
        forceNotesOpenInCompact = !forceNotesOpenInCompact
        applyScale()
      },
    },
  })

  const btnMinus = el('button', { type: 'button', className: 'v5-z-btn', text: '−', title: '缩小', dataset: { zoomAction: 'minus' } })
  const pctLabel = el('span', { className: 'v5-z-pct', text: `${Math.round(zoomScale * 100)}%` })
  const btnPlus = el('button', { type: 'button', className: 'v5-z-btn', text: '+', title: '放大', dataset: { zoomAction: 'plus' } })
  const btnFit = el('button', { type: 'button', className: `v5-z-btn${zoomMode === 'fit' ? ' is-active' : ''}`, title: '适配宽度', dataset: { zoomAction: 'fit' } }, '适配', el('span', { className: 'v5-btn-ext', text: '宽度' }))
  const btn100 = el('button', {
    type: 'button',
    className: `v5-z-btn${zoomMode === 'manual' && Math.abs(zoomScale - 1) < 0.01 ? ' is-active' : ''}`,
    text: '100%',
    dataset: { zoomAction: '100' },
  })

  const zoomCtrl = el(
    'div',
    { className: 'v5-a4-zoom-ctrl', role: 'group', 'aria-label': 'A4 页面缩放控制' },
    btnMinus,
    pctLabel,
    btnPlus,
    el('span', { className: 'v5-z-sep', 'aria-hidden': 'true' }),
    btnFit,
    btn100,
  )

  const zoomBar = el('div', { className: 'v5-a4-zoom-bar' }, zbLeft, el('div', { className: 'v5-a4-zb-r' }, pageIndEl, notesToggleBtn, zoomCtrl))
  const deskEl = el('div', { className: 'v5-a4-desk', tabindex: '-1' })
  const stackEl = el('div', { className: 'v5-a4-stack' })
  deskEl.appendChild(stackEl)
  shell.append(zoomBar, deskEl)
  container.replaceChildren(shell)

  const rowRefs = []

  function scrollAndPulseParagraph(pageRef, note) {
    if (!pageRef?.pageEl) return false
    const exactNeedle = normalizeTextForMatch(note?.exact)
    const secNeedle = normalizeTextForMatch(note?.sectionTitle)
    const candidates = Array.from(pageRef.pageEl.querySelectorAll('p, h1, h2, h3, h4, .v5-a4-callout, tr, li'))
    let targetEl = null
    if (exactNeedle) targetEl = candidates.find((n) => normalizeTextForMatch(n.textContent).includes(exactNeedle)) || null
    if (!targetEl && secNeedle) targetEl = candidates.find((n) => normalizeTextForMatch(n.textContent).includes(secNeedle)) || null
    if (!targetEl) targetEl = pageRef.pageEl.querySelector('h2, h1, p') || pageRef.rowEl

    targetEl.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
    if (activeFocusTimer) clearTimeout(activeFocusTimer)
    activeFocusTimer = flashFocusPulse(targetEl, 1500)
    return true
  }

  function renderMarginCol(colEl, pageNotes, pageRef, isFirstWithNotes) {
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
            on: {
              click: () => {
                scrollAndPulseParagraph(pageRef, note)
                onNoteClick?.(note)
              },
            },
          },
          el('div', { className: 'v5-mn-tag', text: note.tag }),
          el('p', { className: 'v5-mn-body', text: note.body }),
          el('div', { className: 'v5-mn-src', text: note.source }),
        ),
      )
    }
  }

  // Zero-Truncation Safety Invariant: batched read-then-write (1 single Layout, 0 read/write thrash!)
  function enforceZeroTruncationHeight() {
    const expansions = []
    for (const ref of rowRefs) {
      if (ref.isDocxPage && ref.secEl) {
        const natW = Math.max(A4_WIDTH_PX, Math.ceil(Number(ref.secEl.scrollWidth || ref.secEl.offsetWidth || A4_WIDTH_PX)))
        const natH = Math.max(A4_HEIGHT_PX, Math.ceil(Number(ref.secEl.scrollHeight || ref.secEl.offsetHeight || A4_HEIGHT_PX)))
        if (natW > ref.logicalWidth || natH > ref.logicalHeight) {
          expansions.push({ ref, nextW: Math.max(ref.logicalWidth, natW), nextH: Math.max(ref.logicalHeight, natH), autoTall: false })
        }
        continue
      }
      if (!ref.contentEl) continue
      const ch = Number(ref.contentEl.clientHeight || 0)
      const sh = Number(ref.contentEl.scrollHeight || 0)
      if (ch > 0 && sh > ch + 2) {
        const nextH = Math.max(A4_HEIGHT_PX, ref.logicalHeight + Math.ceil(sh - ch) + 8)
        if (nextH > ref.logicalHeight) {
          expansions.push({ ref, nextW: ref.logicalWidth, nextH, autoTall: true })
        }
      }
    }
    if (expansions.length === 0) return false
    for (const item of expansions) {
      item.ref.logicalWidth = item.nextW
      item.ref.logicalHeight = item.nextH
      if (item.autoTall) item.ref.pageEl.classList.add('is-auto-tall')
    }
    return true
  }

  function buildPagesDom() {
    lastScaleSignature = ''
    rowRefs.length = 0
    const { notesByPage, totalNotes } = normalizeMarginNotes(activeAnnotations, pages)
    let firstNotesShown = false
    const frag = typeof document?.createDocumentFragment === 'function' ? document.createDocumentFragment() : null

    for (const pg of pages) {
      const pageLabel = formatA4PageIndicator(pg.pageNumber, pg.totalPages, pg.sectionCode)
      const scaleBox = el('div', { className: 'v5-a4-scale-box' })
      const pageEl = el('article', { className: 'v5-a4-page', dataset: { pageNumber: String(pg.pageNumber) } })
      const runningHead = el(
        'div',
        { className: 'v5-a4-running-head' },
        el('span', { text: docTitle || filename }),
        el('span', { className: 'v5-mono', text: pg.sectionCode || pg.chapterHeader }),
      )
      const contentEl = el('div', { className: 'v5-a4-content' })
      renderA4PageBlocks(contentEl, pg)
      const runningFoot = el(
        'div',
        { className: 'v5-a4-running-foot' },
        el('span', { text: filename }),
        el('span', { text: `— 第 ${pg.pageNumber} 页 / 共 ${pg.totalPages} 页 —` }),
      )

      pageEl.append(runningHead, contentEl, runningFoot)
      scaleBox.appendChild(pageEl)
      const rowEl = el('div', { className: 'v5-a4-row', dataset: { a4Page: pageLabel, pageNumber: String(pg.pageNumber) } }, scaleBox)
      const pageNotes = notesByPage.get(pg.pageNumber) || []
      const marginCol = totalNotes > 0 ? el('aside', { className: 'v5-a4-margin-col', 'aria-label': `第 ${pg.pageNumber} 页边注` }) : null
      if (marginCol) rowEl.appendChild(marginCol)

      const ref = {
        page: pg,
        rowEl,
        scaleBox,
        pageEl,
        contentEl,
        marginCol,
        logicalWidth: A4_WIDTH_PX,
        logicalHeight: A4_HEIGHT_PX,
        isDocxPage: false,
        secEl: null,
      }
      if (marginCol) {
        const showKicker = pageNotes.length > 0 && !firstNotesShown
        if (showKicker) firstNotesShown = true
        renderMarginCol(marginCol, pageNotes, ref, showKicker)
      }
      rowRefs.push(ref)
      if (frag) frag.appendChild(rowEl)
      else stackEl.appendChild(rowEl)
    }

    if (frag) stackEl.replaceChildren(frag)
    notesToggleBtn.textContent = `边注 · ${totalNotes}`
    enforceZeroTruncationHeight()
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

  async function mountDocxIntoRigidPages() {
    if (!docxArrayBuffer || typeof loadDocxPreview !== 'function') return
    try {
      const mod = await loadDocxPreview()
      if (destroyed || !mod?.renderAsync) return
      const tempHost = el('div', { className: 'v5-docx-staging' })
      const styleHost = el('div', { className: 'v5-docx-styles' })
      await mod.renderAsync(docxArrayBuffer, tempHost, styleHost, {
        className: 'ar-docx',
        inWrapper: true,
        ignoreWidth: false,
        ignoreHeight: false,
        breakPages: true,
        useBase64URL: true,
      })
      if (destroyed) return
      const sections = Array.from(tempHost.querySelectorAll('section.ar-docx'))
      if (sections.length === 0) return

      stackEl.replaceChildren(styleHost)
      lastScaleSignature = ''
      rowRefs.length = 0
      const docxTotal = sections.length
      const { notesByPage, totalNotes } = normalizeMarginNotes(
        activeAnnotations,
        sections.map((s, idx) => ({ pageNumber: idx + 1, blocks: [{ text: s.textContent || '' }] })),
      )
      let firstNotesShown = false

      sections.forEach((secEl, idx) => {
        const pgNum = idx + 1
        const secCode = extractSectionCode(secEl.querySelector('h1, h2, h3')?.textContent || '')
        const label = formatA4PageIndicator(pgNum, docxTotal, secCode)
        const scaleBox = el('div', { className: 'v5-a4-scale-box' })
        const pageEl = el('article', { className: 'v5-a4-page is-docx-page', dataset: { pageNumber: String(pgNum) } })
        secEl.classList.add('v5-docx-section-inner')
        pageEl.appendChild(secEl)
        scaleBox.appendChild(pageEl)
        const rowEl = el('div', { className: 'v5-a4-row', dataset: { a4Page: label, pageNumber: String(pgNum) } }, scaleBox)
        const marginCol = totalNotes > 0 ? el('aside', { className: 'v5-a4-margin-col', 'aria-label': `第 ${pgNum} 页边注` }) : null
        if (marginCol) rowEl.appendChild(marginCol)

        stackEl.appendChild(rowEl)
        const naturalW = Math.max(A4_WIDTH_PX, Math.ceil(Number(secEl.scrollWidth || secEl.offsetWidth || A4_WIDTH_PX)))
        const naturalH = Math.max(A4_HEIGHT_PX, Math.ceil(Number(secEl.scrollHeight || secEl.offsetHeight || A4_HEIGHT_PX)))

        const ref = {
          page: { pageNumber: pgNum, totalPages: docxTotal, sectionCode: secCode },
          rowEl,
          scaleBox,
          pageEl,
          contentEl: null,
          marginCol,
          logicalWidth: naturalW,
          logicalHeight: naturalH,
          isDocxPage: true,
          secEl,
        }
        if (marginCol) {
          const pNotes = notesByPage.get(pgNum) || []
          const showKicker = pNotes.length > 0 && !firstNotesShown
          if (showKicker) firstNotesShown = true
          renderMarginCol(marginCol, pNotes, ref, showKicker)
        }
        rowRefs.push(ref)
      })
      pageIndEl.textContent = rowRefs[0]?.rowEl.dataset.a4Page || formatA4PageIndicator(1, docxTotal)
      notesToggleBtn.textContent = `边注 · ${totalNotes}`
      applyScale()
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => { if (!destroyed && enforceZeroTruncationHeight()) applyScale() })
      }
    } catch {
      // Retain paginated text fallback
    }
  }

  buildPagesDom()
  applyScale()
  if (docxArrayBuffer) void mountDocxIntoRigidPages()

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
    requestAnimationFrame(() => {
      if (destroyed) return
      if (zoomMode === 'fit') applyScale()
    })
  }

  function focusTarget({ page = null, section = null, highlight = null } = {}) {
    let targetRef = Number.isInteger(Number(page)) && Number(page) >= 1
      ? rowRefs.find((r) => r.page.pageNumber === Number(page)) || null
      : null
    const secNeedle = normalizeTextForMatch(section)
    const hlNeedle = normalizeTextForMatch(highlight)
    if (!targetRef && (secNeedle || hlNeedle)) {
      targetRef =
        rowRefs.find((ref) => {
          const text = normalizeTextForMatch(ref.pageEl.textContent)
          return (hlNeedle && text.includes(hlNeedle)) || (secNeedle && text.includes(secNeedle))
        }) || null
    }
    if (!targetRef) targetRef = rowRefs[0] || null
    if (!targetRef) return false

    const candidates = Array.from(targetRef.pageEl.querySelectorAll('h1, h2, h3, h4, p, .v5-a4-callout, tr, li'))
    let targetNode = hlNeedle ? candidates.find((n) => normalizeTextForMatch(n.textContent).includes(hlNeedle)) || null : null
    if (!targetNode && secNeedle) targetNode = candidates.find((n) => normalizeTextForMatch(n.textContent).includes(secNeedle)) || null
    if (!targetNode) targetNode = targetRef.pageEl

    targetNode.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
    if (activeFocusTimer) clearTimeout(activeFocusTimer)
    activeFocusTimer = flashFocusPulse(targetNode, 1500)
    if (targetRef.rowEl.dataset.a4Page) pageIndEl.textContent = targetRef.rowEl.dataset.a4Page
    return true
  }

  function syncMarginNotesDom() {
    if (destroyed || rowRefs.length === 0) return
    const pageModels = rowRefs.map((ref) => ({
      pageNumber: ref.page.pageNumber,
      blocks: Array.isArray(ref.page.blocks) && ref.page.blocks.length > 0 ? ref.page.blocks : [{ text: ref.pageEl?.textContent || '' }],
    }))
    const { notesByPage, totalNotes } = normalizeMarginNotes(activeAnnotations, pageModels)
    let firstNotesShown = false

    for (const ref of rowRefs) {
      const pageNotes = notesByPage.get(ref.page.pageNumber) || []
      if (totalNotes > 0) {
        if (!ref.marginCol) {
          ref.marginCol = el('aside', { className: 'v5-a4-margin-col', 'aria-label': `第 ${ref.page.pageNumber} 页边注` })
          ref.rowEl.appendChild(ref.marginCol)
        }
        const showKicker = pageNotes.length > 0 && !firstNotesShown
        if (showKicker) firstNotesShown = true
        renderMarginCol(ref.marginCol, pageNotes, ref, showKicker)
      } else if (ref.marginCol) {
        ref.marginCol.replaceChildren()
        if (ref.marginCol.parentNode === ref.rowEl) ref.marginCol.parentNode.removeChild?.(ref.marginCol)
        ref.marginCol = null
      }
    }
    notesToggleBtn.textContent = `边注 · ${totalNotes}`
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
      syncMarginNotesDom()
      applyScale()
      return true
    },
    setAnnotations(nextList) {
      activeAnnotations = Array.isArray(nextList) ? [...nextList] : []
      syncMarginNotesDom()
      applyScale()
    },
    focusTarget,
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
