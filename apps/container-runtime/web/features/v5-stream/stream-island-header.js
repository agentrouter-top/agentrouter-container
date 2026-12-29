// BP-2 Floating Porcelain Island Header controller for Right-40% Stream (`v5-stream`).

import { createEl } from './dom-svg.js'

function countCustomerTurns(events) {
  if (!Array.isArray(events)) return 0
  let count = 0
  for (const evt of events) {
    if (evt?.payload?.kind === 'text' && evt?.actor?.role === 'customer') {
      count += 1
    }
  }
  return count
}

function hasPendingInteractiveCard(events) {
  if (!Array.isArray(events)) return false
  const respondedIds = new Set()
  for (const evt of events) {
    const p = evt?.payload
    if (p?.kind === 'card_response' && p.cardId) {
      respondedIds.add(p.cardId)
    }
  }
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const p = events[i]?.payload
    if (
      p?.kind === 'card' &&
      (p.status === 'open' || p.status === 'pending') &&
      (!p.cardId || !respondedIds.has(p.cardId))
    ) {
      return true
    }
  }
  return false
}

export function createStreamIslandHeader({ root, doc }) {
  let islandHeadEl = null
  let islandDotEl = null
  let islandMetaEl = null
  let islandPillEl = null
  let ownedIslandHead = false
  let lastHeaderSig = ''

  if (root) {
    islandHeadEl = doc.getElementById?.('v5-stream-island-head') || null
    if (!islandHeadEl) {
      islandHeadEl = createEl(doc, 'header', 'v5-stream-island-head')
      islandHeadEl.id = 'v5-stream-island-head'
      islandHeadEl.setAttribute('aria-label', '项目主对话标题栏')

      const leftGroup = createEl(doc, 'div', 'v5-stream-head-l')
      islandDotEl = createEl(doc, 'span', 'v5-stream-head-dot')
      islandDotEl.setAttribute('aria-hidden', 'true')
      const titleEl = createEl(doc, 'span', 'v5-stream-head-title', '项目主对话')
      const sepEl = createEl(doc, 'span', 'v5-stream-head-sep', '·')
      sepEl.setAttribute('aria-hidden', 'true')
      const subEl = createEl(doc, 'span', 'v5-stream-head-sub', '协同执行')
      leftGroup.append(islandDotEl, titleEl, sepEl, subEl)

      const rightGroup = createEl(doc, 'div', 'v5-stream-head-r')
      islandMetaEl = createEl(doc, 'span', 'v5-stream-head-meta', '新会话')
      islandMetaEl.id = 'v5-stream-head-meta'
      islandPillEl = createEl(doc, 'span', 'v5-stream-head-pill is-hidden', '')
      islandPillEl.id = 'v5-stream-head-pill'
      rightGroup.append(islandMetaEl, islandPillEl)

      islandHeadEl.append(leftGroup, rightGroup)
      if (typeof root.insertBefore === 'function' && root.firstChild) {
        root.insertBefore(islandHeadEl, root.firstChild)
      } else if (typeof root.prepend === 'function') {
        root.prepend(islandHeadEl)
      } else {
        root.appendChild(islandHeadEl)
      }
      ownedIslandHead = true
    } else {
      islandDotEl = islandHeadEl.querySelector?.('.v5-stream-head-dot') || null
      islandMetaEl = islandHeadEl.querySelector?.('.v5-stream-head-meta') || null
      islandPillEl = islandHeadEl.querySelector?.('.v5-stream-head-pill') || null
    }
  }

  function sync({ events, sseConnectionState, running, queuedCount, manualReleaseWaiting = false }) {
    if (!islandHeadEl) return
    const turns = countCustomerTurns(events)
    const reconnecting = sseConnectionState === 'reconnecting'
    const pendingCard = !running && hasPendingInteractiveCard(events)
    const nextSig = `${turns}|${running ? '1' : '0'}|${reconnecting ? '1' : '0'}|${pendingCard ? '1' : '0'}|${queuedCount}|${manualReleaseWaiting ? '1' : '0'}`
    if (nextSig === lastHeaderSig) return
    lastHeaderSig = nextSig

    if (islandDotEl) {
      islandDotEl.classList.toggle('is-running', Boolean(running && !reconnecting))
      islandDotEl.classList.toggle('is-reconnecting', Boolean(reconnecting))
    }
    if (islandMetaEl) {
      const nextMeta = turns > 0 ? `${turns} 轮` : '新会话'
      if (islandMetaEl.textContent !== nextMeta) islandMetaEl.textContent = nextMeta
    }
    if (islandPillEl) {
      let pillText = ''
      let pillTone = ''
      if (reconnecting) {
        pillText = '重连中'
        pillTone = 'is-warn'
      } else if (manualReleaseWaiting) {
        pillText = '待团队放行'
        pillTone = 'is-pending'
      } else if (running) {
        pillText = queuedCount > 0 ? `执行中 · 待发 ${queuedCount}` : '执行中'
        pillTone = 'is-running'
      } else if (pendingCard) {
        pillText = '待确认'
        pillTone = 'is-pending'
      } else if (queuedCount > 0) {
        pillText = `待发 ${queuedCount}`
        pillTone = 'is-running'
      }
      if (islandPillEl.textContent !== pillText) islandPillEl.textContent = pillText
      islandPillEl.classList.toggle('is-hidden', !pillText)
      islandPillEl.classList.toggle('is-running', pillTone === 'is-running')
      islandPillEl.classList.toggle('is-pending', pillTone === 'is-pending')
      islandPillEl.classList.toggle('is-warn', pillTone === 'is-warn')
    }
  }

  function destroy() {
    if (ownedIslandHead && islandHeadEl) {
      if (typeof islandHeadEl.remove === 'function') {
        islandHeadEl.remove()
      } else if (islandHeadEl.parentNode && typeof islandHeadEl.parentNode.removeChild === 'function') {
        islandHeadEl.parentNode.removeChild(islandHeadEl)
      }
      islandHeadEl = null
    }
  }

  return { sync, destroy }
}
