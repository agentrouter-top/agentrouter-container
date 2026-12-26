// Component #1: Whisper Top-of-Right-Column SSE Reconnect Bar (`edge-01-resilience-reconnect-stop.png`)
// + Non-Intrusive Porcelain Version-Update Whisper (`xuzhang:app-update-available`).
// Listens to `xuzhang:sse-status`: 30px `#FCF9F2` strip (`SSE 连接中断 · 正在重连 (Xs)… | 立即重连`)
// -> `#F2FAF6` recovered whisper -> smoothly collapses to `0px`.
// Listens to `xuzhang:app-update-available`: 30px `#F6F4FB` Twilight Indigo whisper strip
// (`发现新版本 · 刷新即可无损切换 | 立即更新 | 稍后`), never auto-reloads, yields priority to active SSE alerts.

import { createEl, getDocument } from './dom-svg.js'

export const SSE_RECOVERED_COLLAPSE_MS = 2600

export function createSseWhisperBar({
  mountEl,
  doc,
  win = typeof window !== 'undefined' ? window : null,
  onReconnectNow = null,
  onReloadForUpdate = null,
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

  // Non-intrusive solid porcelain version update whisper strip (sibling in `.v5-sse-whisper-host`)
  const updateBar = createEl(d, 'div', 'v5-update-whisper is-collapsed')
  updateBar.setAttribute('role', 'status')
  updateBar.setAttribute('aria-live', 'polite')
  updateBar.dataset.updateState = 'hidden'

  const updateLeft = createEl(d, 'span', 'v5-update-left')
  const updateDot = createEl(d, 'span', 'v5-update-dot')
  updateDot.setAttribute('aria-hidden', 'true')
  const updateMsg = createEl(d, 'span', 'v5-update-msg', '发现新版本 · 刷新即可无损切换')
  updateLeft.append(updateDot, updateMsg)

  const updateActions = createEl(d, 'span', 'v5-update-actions')
  const reloadBtn = createEl(d, 'button', 'v5-update-reload-btn', '立即更新')
  reloadBtn.type = 'button'
  const dismissBtn = createEl(d, 'button', 'v5-update-dismiss-btn', '稍后')
  dismissBtn.type = 'button'
  updateActions.append(reloadBtn, dismissBtn)

  updateBar.append(updateLeft, updateActions)

  mountEl.replaceChildren(bar, updateBar)

  let lastReconnectFn = null
  let collapseTimer = null
  let currentState = 'connected'
  let availableBuildHash = null
  let dismissedBuildHash = null

  function clearCollapseTimer() {
    if (collapseTimer) {
      clearTimeout(collapseTimer)
      collapseTimer = null
    }
  }

  function syncUpdateWhisperVisibility() {
    const sseActive = currentState !== 'connected'
    const hasActiveUpdate = Boolean(
      availableBuildHash && availableBuildHash !== dismissedBuildHash,
    )
    const shouldShow = hasActiveUpdate && !sseActive
    updateBar.classList.toggle('is-collapsed', !shouldShow)
    updateBar.dataset.updateState = shouldShow
      ? 'available'
      : hasActiveUpdate
        ? 'deferred'
        : 'hidden'
    if (availableBuildHash) {
      updateBar.dataset.latestBuildHash = availableBuildHash
    } else {
      delete updateBar.dataset.latestBuildHash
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
      syncUpdateWhisperVisibility()
      return
    }

    if (rawState === 'offline') {
      clearCollapseTimer()
      currentState = 'offline'
      bar.dataset.sseState = 'offline'
      bar.classList.remove('is-collapsed', 'is-recovered')
      setMessageParts('网络已断开 · 恢复后将自动重连…')
      syncUpdateWhisperVisibility()
      return
    }

    if (isRecovered) {
      clearCollapseTimer()
      currentState = 'recovered'
      bar.dataset.sseState = 'recovered'
      bar.classList.remove('is-collapsed')
      bar.classList.add('is-recovered')
      setMessageParts('连接已恢复 · 已自动补齐断点事件流')
      syncUpdateWhisperVisibility()
      collapseTimer = setTimeout(() => {
        collapseTimer = null
        currentState = 'connected'
        bar.dataset.sseState = 'connected'
        bar.classList.add('is-collapsed')
        bar.classList.remove('is-recovered')
        syncUpdateWhisperVisibility()
      }, Math.max(0, Number(recoveredCollapseMs) || SSE_RECOVERED_COLLAPSE_MS))
      return
    }

    // Normal connected state -> collapsed 0px
    clearCollapseTimer()
    currentState = 'connected'
    bar.dataset.sseState = 'connected'
    bar.classList.add('is-collapsed')
    bar.classList.remove('is-recovered')
    syncUpdateWhisperVisibility()
  }

  function showUpdateAvailable(detail = {}) {
    if (d?.getElementById?.('v5-topbar-update-slot')) return
    if (!detail || typeof detail !== 'object') return
    const latestHash =
      typeof detail.latestBuildHash === 'string' && detail.latestBuildHash.trim()
        ? detail.latestBuildHash.trim()
        : typeof detail.buildHash === 'string' && detail.buildHash.trim()
          ? detail.buildHash.trim()
          : ''
    if (!latestHash) return
    availableBuildHash = latestHash
    syncUpdateWhisperVisibility()
  }

  function dismissUpdate() {
    if (availableBuildHash) {
      dismissedBuildHash = availableBuildHash
    }
    syncUpdateWhisperVisibility()
  }

  retryBtn.addEventListener('click', () => {
    if (typeof lastReconnectFn === 'function') {
      lastReconnectFn()
    } else if (typeof onReconnectNow === 'function') {
      onReconnectNow()
    }
  })

  reloadBtn.addEventListener('click', () => {
    if (typeof onReloadForUpdate === 'function') {
      onReloadForUpdate({ latestBuildHash: availableBuildHash })
    } else if (typeof win?.__reloadPreservingWorkspaceState === 'function') {
      win.__reloadPreservingWorkspaceState({ latestBuildHash: availableBuildHash })
    } else {
      win?.location?.reload?.()
    }
  })

  dismissBtn.addEventListener('click', () => {
    dismissUpdate()
  })

  const handleWindowEvent = (evt) => {
    update(evt?.detail || {})
  }
  const handleUpdateEvent = (evt) => {
    showUpdateAvailable(evt?.detail || {})
  }
  win?.addEventListener?.('xuzhang:sse-status', handleWindowEvent)
  win?.addEventListener?.('xuzhang:app-update-available', handleUpdateEvent)

  function destroy() {
    clearCollapseTimer()
    win?.removeEventListener?.('xuzhang:sse-status', handleWindowEvent)
    win?.removeEventListener?.('xuzhang:app-update-available', handleUpdateEvent)
  }

  return {
    el: bar,
    updateEl: updateBar,
    update,
    showUpdateAvailable,
    dismissUpdate,
    getState: () => currentState,
    getUpdateState: () => ({
      visible: !updateBar.classList.contains('is-collapsed'),
      latestBuildHash: availableBuildHash,
      dismissedBuildHash,
    }),
    destroy,
  }
}
