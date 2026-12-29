// Sleek Solid-Porcelain Floating Hover Tooltip for Truncated Left-Rail Filenames & Folders.
// Delegates events on `#v5-shell-rail-host` (zero per-item listeners on large 356+ file trees),
// shows ONLY when the hovered label is actually truncated (`scrollWidth > clientWidth`),
// uses solid `#FFFFFF` porcelain surface (zero blur filters), and never blocks pointer events.

import { clearEl, h, resolveDoc, resolveWin } from './dom-utils.js'
import { createSpaceHygieneController } from './space-hygiene-controller.js'

const ITEM_SELECTOR = '.v5-tree-item-btn, .v5-tree-leaf-btn, .v5-repo-btn'
const LABEL_SELECTOR = '.v5-tree-fname, .v5-repo-name'

export function createRailHoverTooltipController({
  railHostEl = null,
  doc = null,
  win = null,
  onShowToast = null,
  spaceHygieneOpts = null,
} = {}) {
  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)
  const getHost = () => railHostEl || getDoc()?.getElementById?.('v5-shell-rail-host') || null

  let bound = false
  let tipEl = null
  let activeBtn = null
  const spaceHygiene = createSpaceHygieneController({
    railHostEl,
    doc,
    win,
    onShowToast,
    ...(spaceHygieneOpts || {}),
  })

  function ensureTipEl() {
    const d = getDoc()
    if (!d || !d.body) return null
    if (!tipEl || tipEl.parentNode !== d.body) {
      tipEl = d.getElementById?.('v5-rail-hover-tip') || null
      if (!tipEl) {
        tipEl = h(
          'div',
          {
            id: 'v5-rail-hover-tip',
            class: 'v5-rail-hover-tip is-hidden',
            role: 'tooltip',
            'aria-hidden': 'true',
          },
          [],
          d,
        )
        d.body.appendChild(tipEl)
      }
    }
    return tipEl
  }

  function hide() {
    activeBtn = null
    if (!tipEl) return
    tipEl.classList?.add?.('is-hidden')
    tipEl.setAttribute?.('aria-hidden', 'true')
  }

  function findItemButton(target) {
    if (!target || typeof target.closest !== 'function') return null
    for (const sel of ITEM_SELECTOR.split(',')) {
      const hit = target.closest(sel.trim())
      if (hit) return hit
    }
    return null
  }

  function findLabelEl(btn) {
    if (!btn || typeof btn.querySelector !== 'function') return null
    for (const sel of LABEL_SELECTOR.split(',')) {
      const hit = btn.querySelector(sel.trim())
      if (hit) return hit
    }
    return null
  }

  function isLabelTruncated(labelEl) {
    if (!labelEl) return false
    const sw = Number(labelEl.scrollWidth || 0)
    const cw = Number(labelEl.clientWidth || 0)
    return sw > 0 && cw > 0 && sw > cw + 1
  }

  function showForButton(btn) {
    const d = getDoc()
    const w = getWin()
    if (!d || !btn) {
      hide()
      return false
    }
    const labelEl = findLabelEl(btn)
    if (!isLabelTruncated(labelEl)) {
      hide()
      return false
    }

    const fullPath = String(btn.dataset?.fullTooltip || btn.getAttribute?.('title') || labelEl?.textContent || '').trim()
    if (!fullPath) {
      hide()
      return false
    }

    const tip = ensureTipEl()
    if (!tip) return false

    const parts = fullPath.split(' / ').filter(Boolean)
    const primaryName = parts.length > 1 ? parts[parts.length - 1] : fullPath
    const parentTrail = parts.length > 1 ? parts.slice(0, -1).join(' / ') : ''

    clearEl(tip)
    tip.appendChild(h('div', { class: 'v5-rail-tip-name', text: primaryName }, [], d))
    if (parentTrail) {
      tip.appendChild(h('div', { class: 'v5-rail-tip-path', text: parentTrail }, [], d))
    }
    const updatedLabel = String(btn.dataset?.updatedLabel || '').trim()
    if (updatedLabel) {
      tip.appendChild(h('div', { class: 'v5-rail-tip-path', text: `更新于 ${updatedLabel}` }, [], d))
    }

    tip.classList?.remove?.('is-hidden')
    tip.setAttribute?.('aria-hidden', 'false')

    const rect = btn.getBoundingClientRect?.() || { top: 120, bottom: 146, left: 8, right: 212, height: 26 }
    const vw = Number(w?.innerWidth || 1440)
    const vh = Number(w?.innerHeight || 900)
    const tipRect = tip.getBoundingClientRect?.() || { width: 260, height: 42 }
    const tipW = Math.min(380, Math.max(120, Number(tipRect.width || 260)))
    const tipH = Math.max(28, Number(tipRect.height || 42))

    const left = Math.max(12, Math.min(Math.round(rect.right + 10), Math.round(vw - tipW - 12)))
    const centeredTop = Math.round(rect.top + (rect.height - tipH) / 2)
    const top = Math.max(12, Math.min(centeredTop, Math.round(vh - tipH - 12)))

    tip.style.left = `${left}px`
    tip.style.top = `${top}px`
    activeBtn = btn
    return true
  }

  function handleMouseOver(e) {
    const btn = findItemButton(e?.target)
    if (!btn) {
      hide()
      return
    }
    if (btn === activeBtn && tipEl && !tipEl.classList?.contains?.('is-hidden')) return
    showForButton(btn)
  }

  function handleMouseOut(e) {
    if (!activeBtn) return
    const related = e?.relatedTarget
    if (related && typeof activeBtn.contains === 'function' && activeBtn.contains(related)) return
    const nextBtn = findItemButton(related)
    if (nextBtn && nextBtn === activeBtn) return
    hide()
  }

  function handleFocusIn(e) {
    const btn = findItemButton(e?.target)
    if (btn) showForButton(btn)
  }

  function handleScrollOrDown() {
    hide()
  }

  function bind() {
    if (bound) return controller
    const host = getHost()
    if (!host) return controller
    bound = true
    host.addEventListener('mouseover', handleMouseOver)
    host.addEventListener('mouseout', handleMouseOut)
    host.addEventListener('mouseleave', hide)
    host.addEventListener('focusin', handleFocusIn)
    host.addEventListener('focusout', hide)
    host.addEventListener('pointerdown', handleScrollOrDown)
    host.addEventListener('scroll', handleScrollOrDown, true)
    spaceHygiene.mount()
    return controller
  }

  function destroy() {
    const host = getHost()
    if (bound && host) {
      host.removeEventListener('mouseover', handleMouseOver)
      host.removeEventListener('mouseout', handleMouseOut)
      host.removeEventListener('mouseleave', hide)
      host.removeEventListener('focusin', handleFocusIn)
      host.removeEventListener('focusout', hide)
      host.removeEventListener('pointerdown', handleScrollOrDown)
      host.removeEventListener('scroll', handleScrollOrDown, true)
    }
    bound = false
    hide()
    tipEl?.remove?.()
    tipEl = null
    spaceHygiene.destroy()
  }

  const controller = {
    bind,
    destroy,
    hide,
    showForButton,
    getTipEl: () => tipEl,
    spaceHygiene,
  }

  return controller
}
