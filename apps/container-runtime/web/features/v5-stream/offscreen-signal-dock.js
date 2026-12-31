// Off-Screen New-Activity Locator Dock (`web/features/v5-stream/offscreen-signal-dock.js`).
// Appears ONLY when the user has scrolled up reading history (`scrollHeight - scrollTop - clientHeight > 96`)
// and a new message/receipt arrives at the bottom. Clicking scrolls smoothly to bottom and dismisses;
// scrolling back to bottom manually also auto-dismisses. Ordinary receipts stay inline and NEVER enter the bell.

import { createEl, getDocument } from './dom-svg.js'

export const OFFSCREEN_SCROLL_THRESHOLD_PX = 96

export function createOffscreenSignalDock({
  hostEl = null,
  scrollEl = null,
  doc = null,
  thresholdPx = OFFSCREEN_SCROLL_THRESHOLD_PX,
} = {}) {
  const d = getDocument(doc)
  if (!d || !scrollEl) return null

  const mountTarget = hostEl || scrollEl.parentNode || scrollEl
  let unreadCount = 0
  let visible = false

  const dockEl = createEl(d, 'div', 'v6-offscreen-dock hidden')
  dockEl.id = 'v6-offscreen-signal-dock'
  dockEl.setAttribute('role', 'status')
  dockEl.setAttribute('aria-live', 'polite')

  const btnEl = createEl(d, 'button', 'v6-offscreen-dock-btn', '新动态 · 查看这条消息 ↓')
  btnEl.type = 'button'
  btnEl.dataset.action = 'locate-latest'
  dockEl.appendChild(btnEl)

  function isScrolledUp() {
    if (!scrollEl || !Number.isFinite(scrollEl.scrollHeight)) return false
    const distance = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight
    return distance > thresholdPx
  }

  function hide() {
    unreadCount = 0
    visible = false
    dockEl.classList.add('hidden')
    dockEl.dataset.visible = 'false'
  }

  function show(label = '') {
    visible = true
    btnEl.textContent =
      label || (unreadCount > 1 ? `新动态（${unreadCount}）· 查看最新消息 ↓` : '新动态 · 查看这条消息 ↓')
    dockEl.classList.remove('hidden')
    dockEl.dataset.visible = 'true'
  }

  function notifyNewActivity({ count = 1, label = '' } = {}) {
    if (!isScrolledUp()) {
      if (visible) hide()
      return false
    }
    unreadCount += Math.max(1, Math.floor(Number(count) || 1))
    show(label)
    return true
  }

  function scrollToLatest() {
    if (scrollEl && Number.isFinite(scrollEl.scrollHeight)) {
      if (typeof scrollEl.scrollTo === 'function') {
        try {
          scrollEl.scrollTo({ top: scrollEl.scrollHeight, behavior: 'smooth' })
        } catch {
          scrollEl.scrollTop = scrollEl.scrollHeight
        }
      }
      scrollEl.scrollTop = scrollEl.scrollHeight
    }
    hide()
  }

  const onScroll = () => {
    if (visible && !isScrolledUp()) {
      hide()
    }
  }

  btnEl.addEventListener('click', () => scrollToLatest())
  scrollEl.addEventListener?.('scroll', onScroll, { passive: true })

  if (mountTarget && typeof mountTarget.appendChild === 'function') {
    mountTarget.appendChild(dockEl)
  }

  function reset() {
    hide()
  }

  function destroy() {
    scrollEl.removeEventListener?.('scroll', onScroll)
    if (typeof dockEl.remove === 'function') dockEl.remove()
    else dockEl.parentNode?.removeChild?.(dockEl)
  }

  return {
    el: dockEl,
    buttonEl: btnEl,
    isScrolledUp,
    isVisible: () => visible,
    notifyNewActivity,
    scrollToLatest,
    hide,
    reset,
    destroy,
  }
}
