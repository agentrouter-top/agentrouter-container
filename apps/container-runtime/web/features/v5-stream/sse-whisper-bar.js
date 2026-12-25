// Component #1: Whisper Top-of-Right-Column SSE Reconnect Bar (`edge-01-resilience-reconnect-stop.png`).
// Listens to `xuzhang:sse-status`: 30px `#FCF9F2` strip (`SSE 连接中断 · 正在重连 (Xs)… | 立即重连`)
// -> `#F2FAF6` recovered whisper -> smoothly collapses to `0px`.

import { createEl, getDocument } from './dom-svg.js'

export const SSE_RECOVERED_COLLAPSE_MS = 2600

export function createSseWhisperBar({
  mountEl,
  doc,
  win = typeof window !== 'undefined' ? window : null,
  onReconnectNow = null,
  recoveredCollapseMs = SSE_RECOVERED_COLLAPSE_MS,
} = {}) {
  const d = getDocument(doc)
  if (!d || !mountEl) return null

  mountEl.classList.add('v5-sse-whisper-host')

  const bar = createEl(d, 'div', 'v5-sse-whisper is-collapsed')
  bar.setAttribute('role', 'status')
  bar.setAttribute('aria-live', 'polite')
  bar.dataset.sseState = 'connected'

  const left = createEl(d, 'span', 'v5-sse-left')
  const pulse = createEl(d, 'span', 'v5-sse-pulse')
  pulse.setAttribute('aria-hidden', 'true')
  const msgEl = createEl(d, 'span', 'v5-sse-msg')
  left.append(pulse, msgEl)

  const retryBtn = createEl(d, 'button', 'v5-sse-retry-btn', '立即重连')
  retryBtn.type = 'button'

  bar.append(left, retryBtn)
  mountEl.replaceChildren(bar)

  let lastReconnectFn = null
  let collapseTimer = null
  let currentState = 'connected'

  function clearCollapseTimer() {
    if (collapseTimer) {
      clearTimeout(collapseTimer)
      collapseTimer = null
    }
  }

  function setMessageParts(prefixText, seconds = null, suffixText = '') {
    msgEl.replaceChildren()
    msgEl.appendChild(d.createTextNode(prefixText))
    if (seconds !== null && seconds !== undefined) {
      const secSpan = createEl(d, 'span', 'v5-sse-sec', `${Math.max(0, Math.round(seconds))}s`)
      msgEl.appendChild(secSpan)
    }
    if (suffixText) {
      msgEl.appendChild(d.createTextNode(suffixText))
    }
  }

  function update(detail = {}) {
    if (!detail || typeof detail !== 'object') return
    if (typeof detail.reconnectNow === 'function') {
      lastReconnectFn = detail.reconnectNow
    }

    const rawState = String(detail.state || detail.status || 'connected').toLowerCase()
    const isRecovered = Boolean(detail.recovered === true || detail.status === 'recovered')

    if (rawState === 'reconnecting') {
      clearCollapseTimer()
      currentState = 'reconnecting'
      bar.dataset.sseState = 'reconnecting'
      bar.classList.remove('is-collapsed', 'is-recovered')
      const rem =
        detail.remainingSeconds !== null &&
        detail.remainingSeconds !== undefined &&
        Number.isFinite(Number(detail.remainingSeconds))
          ? Number(detail.remainingSeconds)
          : detail.delayMs && Number.isFinite(Number(detail.delayMs))
            ? Math.max(1, Math.ceil(Number(detail.delayMs) / 1000))
            : null
      if (rem !== null) {
        setMessageParts('SSE 连接中断 · 正在重连 (', rem, ')…')
      } else {
        setMessageParts('SSE 连接中断 · 正在重连…')
      }
      return
    }

    if (rawState === 'offline') {
      clearCollapseTimer()
      currentState = 'offline'
      bar.dataset.sseState = 'offline'
      bar.classList.remove('is-collapsed', 'is-recovered')
      setMessageParts('网络已断开 · 恢复后将自动重连…')
      return
    }

    if (isRecovered) {
      clearCollapseTimer()
      currentState = 'recovered'
      bar.dataset.sseState = 'recovered'
      bar.classList.remove('is-collapsed')
      bar.classList.add('is-recovered')
      setMessageParts('连接已恢复 · 已自动补齐断点事件流')
      collapseTimer = setTimeout(() => {
        collapseTimer = null
        currentState = 'connected'
        bar.dataset.sseState = 'connected'
        bar.classList.add('is-collapsed')
        bar.classList.remove('is-recovered')
      }, Math.max(0, Number(recoveredCollapseMs) || SSE_RECOVERED_COLLAPSE_MS))
      return
    }

    // Normal connected state -> collapsed 0px
    clearCollapseTimer()
    currentState = 'connected'
    bar.dataset.sseState = 'connected'
    bar.classList.add('is-collapsed')
    bar.classList.remove('is-recovered')
  }

  retryBtn.addEventListener('click', () => {
    if (typeof lastReconnectFn === 'function') {
      lastReconnectFn()
    } else if (typeof onReconnectNow === 'function') {
      onReconnectNow()
    }
  })

  const handleWindowEvent = (evt) => {
    update(evt?.detail || {})
  }
  win?.addEventListener?.('xuzhang:sse-status', handleWindowEvent)

  function destroy() {
    clearCollapseTimer()
    win?.removeEventListener?.('xuzhang:sse-status', handleWindowEvent)
  }

  return {
    el: bar,
    update,
    getState: () => currentState,
    destroy,
  }
}
