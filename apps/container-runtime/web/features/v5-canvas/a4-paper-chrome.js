// Responsive A4 Scale Layout Math, Margin-Note Mapping & Column Renderer, Sticky Zoom Bar,
// and Non-Clipping DOCX Preview Page Mounting helpers for `a4-paper-viewer.js`.

import { A4_HEIGHT_PX, A4_MIN_SCALE, A4_WIDTH_PX, computeA4FitScale, state } from '../../modules/state.js'
import { el, extractSectionCode, normalizeTextForMatch } from './dom-utils.js'
import {
  A4_COMPACT_BREAKPOINT_PX,
  A4_COMPACT_DESK_PAD_PX,
  A4_COMPACT_MARGIN_RESERVE_PX,
} from './a4-pagination.js'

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

export function createA4ZoomBar({
  filename,
  versionLabel,
  onOpenVersions,
  initialPageLabel,
  zoomMode,
  zoomScale,
  onToggleNotes,
}) {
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

  const pageIndEl = el('span', { className: 'v5-a4-page-ind', text: initialPageLabel })
  const notesToggleBtn = el('button', {
    type: 'button',
    className: 'v5-a4-notes-toggle is-hidden',
    text: '边注 · 0',
    on: { click: () => onToggleNotes() },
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
    btnMinus, pctLabel, btnPlus, el('span', { className: 'v5-z-sep', 'aria-hidden': 'true' }), btnFit, btn100,
  )
  const zoomBar = el('div', { className: 'v5-a4-zoom-bar' }, zbLeft, el('div', { className: 'v5-a4-zb-r' }, pageIndEl, notesToggleBtn, zoomCtrl))
  return { zoomBar, pageIndEl, notesToggleBtn, btnMinus, pctLabel, btnPlus, btnFit, btn100 }
}

export function renderA4MarginCol(colEl, pageNotes, pageRef, isFirstWithNotes, onCardActivate) {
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
          on: { click: () => onCardActivate(pageRef, note) },
        },
        el('div', { className: 'v5-mn-tag', text: note.tag }),
        el('p', { className: 'v5-mn-body', text: note.body }),
        el('div', { className: 'v5-mn-src', text: note.source }),
      ),
    )
  }
}

export async function mountDocxSectionsIntoStack({
  docxArrayBuffer,
  loadDocxPreview,
  stackEl,
  rowRefs,
  getActiveAnnotations,
  isDestroyed,
  onCardActivate,
  onMounted,
}) {
  if (!docxArrayBuffer || typeof loadDocxPreview !== 'function') return
  try {
    const mod = await loadDocxPreview()
    if (isDestroyed() || !mod?.renderAsync) return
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
    if (isDestroyed()) return
    const sections = Array.from(tempHost.querySelectorAll('section.ar-docx'))
    if (sections.length === 0) return

    stackEl.replaceChildren(styleHost)
    rowRefs.length = 0
    const docxTotal = sections.length
    const { notesByPage, totalNotes } = normalizeMarginNotes(
      getActiveAnnotations(),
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
        rowEl, scaleBox, pageEl, contentEl: null, marginCol,
        logicalWidth: naturalW, logicalHeight: naturalH, isDocxPage: true, secEl,
      }
      if (marginCol) {
        const pNotes = notesByPage.get(pgNum) || []
        const showKicker = pNotes.length > 0 && !firstNotesShown
        if (showKicker) firstNotesShown = true
        renderA4MarginCol(marginCol, pNotes, ref, showKicker, onCardActivate)
      }
      rowRefs.push(ref)
    })
    onMounted({ docxTotal, totalNotes })
  } catch {
    // Retain paginated text fallback
  }
}
