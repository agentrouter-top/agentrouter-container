// A4 Stacked Page DOM Builder, Zero-Truncation Height Guard, Live Margin-Note Sync,
// and Section/Highlight Focus Navigation helpers for `a4-paper-viewer.js`.

import { A4_HEIGHT_PX, A4_WIDTH_PX } from '../../modules/state.js'
import { el, flashFocusPulse, normalizeTextForMatch } from './dom-utils.js'
import { renderA4PageBlocks } from './a4-pagination.js'
import { formatA4PageIndicator, normalizeMarginNotes, renderA4MarginCol } from './a4-paper-chrome.js'

/** Zero-Truncation Safety Invariant: batched read-then-write (1 single Layout, 0 read/write thrash!). */
export function enforceA4ZeroTruncationHeight(rowRefs) {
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

export function buildA4PagesDom({
  pages,
  docTitle,
  filename,
  activeAnnotations,
  rowRefs,
  stackEl,
  notesToggleBtn,
  onCardActivate,
}) {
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
      page: pg, rowEl, scaleBox, pageEl, contentEl, marginCol,
      logicalWidth: A4_WIDTH_PX, logicalHeight: A4_HEIGHT_PX, isDocxPage: false, secEl: null,
    }
    if (marginCol) {
      const showKicker = pageNotes.length > 0 && !firstNotesShown
      if (showKicker) firstNotesShown = true
      renderA4MarginCol(marginCol, pageNotes, ref, showKicker, onCardActivate)
    }
    rowRefs.push(ref)
    if (frag) frag.appendChild(rowEl)
    else stackEl.appendChild(rowEl)
  }

  if (frag) stackEl.replaceChildren(frag)
  notesToggleBtn.textContent = `边注 · ${totalNotes}`
  enforceA4ZeroTruncationHeight(rowRefs)
}

export function syncA4MarginNotesDom({ activeAnnotations, rowRefs, notesToggleBtn, onCardActivate }) {
  if (rowRefs.length === 0) return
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
      renderA4MarginCol(ref.marginCol, pageNotes, ref, showKicker, onCardActivate)
    } else if (ref.marginCol) {
      ref.marginCol.replaceChildren()
      if (ref.marginCol.parentNode === ref.rowEl) ref.marginCol.parentNode.removeChild?.(ref.marginCol)
      ref.marginCol = null
    }
  }
  notesToggleBtn.textContent = `边注 · ${totalNotes}`
}

export function scrollAndPulseA4Note(pageRef, note, onTimer) {
  if (!pageRef?.pageEl) return false
  const exactNeedle = normalizeTextForMatch(note?.exact)
  const secNeedle = normalizeTextForMatch(note?.sectionTitle)
  const candidates = Array.from(pageRef.pageEl.querySelectorAll('p, h1, h2, h3, h4, .v5-a4-callout, tr, li'))
  let targetEl = null
  if (exactNeedle) targetEl = candidates.find((n) => normalizeTextForMatch(n.textContent).includes(exactNeedle)) || null
  if (!targetEl && secNeedle) targetEl = candidates.find((n) => normalizeTextForMatch(n.textContent).includes(secNeedle)) || null
  if (!targetEl) targetEl = pageRef.pageEl.querySelector('h2, h1, p') || pageRef.rowEl

  targetEl.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
  onTimer(flashFocusPulse(targetEl, 1500))
  return true
}

export function focusA4Target(rowRefs, pageIndEl, { page = null, section = null, highlight = null } = {}, onTimer) {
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
  onTimer(flashFocusPulse(targetNode, 1500))
  if (targetRef.rowEl.dataset.a4Page) pageIndEl.textContent = targetRef.rowEl.dataset.a4Page
  return true
}
