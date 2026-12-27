// XuZhang (序章) V5 Topbar `U1-A` Centered Floating Notification Pill + Persistent `• 有新版本` Micro-Capsule
// + Shared Locked `F4` Summary Bubble (dynamically viewport-clamped).
// - Before dismiss: exact `30px` centered porcelain `v5-u1-pill-a`: `[ • 发现新版本 (✦ 含你提的 N 项) (更新) × ]`.
// - After dismiss (`×`): collapses into whisper-light `24px` solid-porcelain micro-capsule `#v5-u1-micro-pill`
//   (`• 有新版本` + optional `✦` accent) until an even-newer `buildHash` arrives to re-expand full `U1-A`.
// - Hover (`mouseenter` / `focusin`) drops down the shared locked `F4` summary bubble clamped inside viewport
//   (`>= 10px` left/right margin), with 180ms `mouseleave` grace & capture-phase `Escape` close (never exits fullscreen).
// - Pure DOM builders ONLY; ZERO raw HTML sinks, ZERO blur.

import { clearEl, h, resolveDoc, resolveWin } from './dom-utils.js'

const DEFAULT_CLOSE_GRACE_MS = 180
const DEFAULT_POPOVER_WIDTH_PX = 256
const VIEWPORT_EDGE_MARGIN_PX = 10
const CARET_SAFE_INSET_PX = 16

function sanitizeAnchor(raw) {
  return String(raw ?? '').trim().replace(/^#+/, '').replace(/[^a-zA-Z0-9_.:-]/g, '')
}

function setCssVar(el, prop, value) {
  if (!el?.style) return
  if (typeof el.style.setProperty === 'function') {
    el.style.setProperty(prop, value)
  } else {
    el.style[prop] = value
  }
}

function normalizeLatestSummary(payload) {
  const list = Array.isArray(payload?.releases) ? payload.releases : Array.isArray(payload) ? payload : []
  const latest = list.find((r) => r && typeof r === 'object') || null
  const latestMatched = Array.isArray(payload?.myLatestMatchedAnchors)
    ? payload.myLatestMatchedAnchors.map(sanitizeAnchor).filter(Boolean)
    : Array.isArray(latest?.myMatchedAnchors)
      ? latest.myMatchedAnchors.map(sanitizeAnchor).filter(Boolean)
      : []
  const itemsCount = Array.isArray(latest?.items) ? latest.items.length : 0
  return {
    id: String(latest?.id || ''),
    versionTag: String(latest?.versionTag || latest?.version || '').trim(),
    title: String(latest?.title || latest?.headline || '').trim(),
    itemsCount,
    myMatchedAnchors: Array.from(new Set(latestMatched)),
  }
}

export function createUpdatePillController({
  doc = null,
  win = null,
  fetchImpl = null,
  closeGraceMs = DEFAULT_CLOSE_GRACE_MS,
  onReloadForUpdate = null,
  onOpenChangelogModal = null,
  onDismiss = null,
} = {}) {
  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)

  let previewOpen = false
  let closeTimer = null
  let stageEl = null
  let pillEl = null
  let microPillEl = null
  let fbChipHostEl = null
  let microFbHostEl = null
  let popoverEl = null
  let f4InnerEl = null
  let activeHash = ''
  let activeMode = 'hidden' // 'hidden' | 'full' | 'micro'
  let lastAnimatedFullHash = null
  let lastAnimatedMicroHash = null
  let fetchedForHash = null
  let fetchLoading = false
  let cachedSummary = null
  let globalListenersBound = false

  function clearCloseTimer() {
    if (closeTimer) {
      clearTimeout(closeTimer)
      closeTimer = null
    }
  }

  function clampPopoverPosition() {
    if (!stageEl || !popoverEl) return { shiftX: 0, clampedLeft: 0, popoverWidth: DEFAULT_POPOVER_WIDTH_PX }
    const w = getWin()
    const vpW = Math.max(320, Number(w?.innerWidth) || 1440)
    const stageRect = typeof stageEl.getBoundingClientRect === 'function' ? stageEl.getBoundingClientRect() : null
    if (!stageRect || (!stageRect.width && !stageRect.left && !stageRect.right)) {
      setCssVar(popoverEl, '--v5-f4-shift-x', '0px')
      setCssVar(popoverEl, '--v5-f4-caret-left', '50%')
      popoverEl.dataset.clampedShiftX = '0'
      return { shiftX: 0, clampedLeft: 0, popoverWidth: DEFAULT_POPOVER_WIDTH_PX }
    }

    const measuredPopRect = typeof popoverEl.getBoundingClientRect === 'function' ? popoverEl.getBoundingClientRect() : null
    const rawPopW = Number(popoverEl.offsetWidth) || Number(measuredPopRect?.width) || DEFAULT_POPOVER_WIDTH_PX
    const popoverWidth = Math.min(Math.max(180, rawPopW), Math.max(180, vpW - VIEWPORT_EDGE_MARGIN_PX * 2))
    const anchorCenterX = stageRect.left + stageRect.width / 2
    const idealLeft = anchorCenterX - popoverWidth / 2
    const maxLeft = Math.max(VIEWPORT_EDGE_MARGIN_PX, vpW - VIEWPORT_EDGE_MARGIN_PX - popoverWidth)
    const clampedLeft = Math.max(VIEWPORT_EDGE_MARGIN_PX, Math.min(idealLeft, maxLeft))
    const shiftX = Math.round(clampedLeft - idealLeft)
    const caretLeftPx = Math.round(
      Math.max(CARET_SAFE_INSET_PX, Math.min(popoverWidth - CARET_SAFE_INSET_PX, popoverWidth / 2 - shiftX)),
    )

    setCssVar(popoverEl, '--v5-f4-shift-x', `${shiftX}px`)
    setCssVar(popoverEl, '--v5-f4-caret-left', `${caretLeftPx}px`)
    popoverEl.dataset.clampedShiftX = String(shiftX)
    popoverEl.dataset.clampedLeft = String(Math.round(clampedLeft))
    popoverEl.dataset.clampedRight = String(Math.round(clampedLeft + popoverWidth))
    return { shiftX, clampedLeft: Math.round(clampedLeft), popoverWidth }
  }

  function syncTopbarPreviewClass(isOpen) {
    const topbarEl =
      (typeof stageEl?.closest === 'function' ? stageEl.closest('#v5-topbar') : null) ||
      getDoc()?.getElementById?.('v5-topbar') ||
      null
    topbarEl?.classList?.toggle?.('is-u1-preview-open', Boolean(isOpen))
  }

  function syncPreviewDomState() {
    if (stageEl) {
      stageEl.classList?.toggle?.('is-preview-open', previewOpen)
      stageEl.dataset.previewOpen = previewOpen ? 'true' : 'false'
    }
    if (microPillEl) {
      microPillEl.setAttribute?.('aria-expanded', previewOpen ? 'true' : 'false')
    }
    syncTopbarPreviewClass(previewOpen)
    if (popoverEl) {
      popoverEl.classList?.toggle?.('is-open', previewOpen)
      popoverEl.setAttribute?.('aria-hidden', previewOpen ? 'false' : 'true')
      if (previewOpen) {
        clampPopoverPosition()
        const raf = getWin()?.requestAnimationFrame
        if (typeof raf === 'function') {
          raf(() => {
            if (previewOpen) clampPopoverPosition()
          })
        }
      }
    }
  }

  function handleDocumentKeydownCapture(e) {
    if (!previewOpen || !e || e.key !== 'Escape' || e.defaultPrevented) return
    e.preventDefault?.()
    e.stopPropagation?.()
    e.stopImmediatePropagation?.()
    closePreviewImmediate()
  }

  function handleWindowResize() {
    if (previewOpen) clampPopoverPosition()
  }

  function bindGlobalListeners() {
    if (globalListenersBound) return
    const d = getDoc()
    const w = getWin()
    // Bind on BOTH window capture (fires before document-capture popovers like A3-3) and document capture (unit/fallback)
    w?.addEventListener?.('keydown', handleDocumentKeydownCapture, true)
    d?.addEventListener?.('keydown', handleDocumentKeydownCapture, true)
    w?.addEventListener?.('resize', handleWindowResize)
    globalListenersBound = true
  }

  function unbindGlobalListeners() {
    if (!globalListenersBound) return
    const d = getDoc()
    const w = getWin()
    w?.removeEventListener?.('keydown', handleDocumentKeydownCapture, true)
    d?.removeEventListener?.('keydown', handleDocumentKeydownCapture, true)
    w?.removeEventListener?.('resize', handleWindowResize)
    globalListenersBound = false
  }

  function triggerReloadForUpdate(hash) {
    closePreviewImmediate()
    if (typeof onReloadForUpdate === 'function') {
      onReloadForUpdate({ latestBuildHash: hash })
    } else {
      getWin()?.location?.reload?.()
    }
  }

  function triggerOpenChangelogModal(onlyMine = false) {
    closePreviewImmediate()
    if (typeof onOpenChangelogModal === 'function') {
      onOpenChangelogModal({ source: activeMode === 'micro' ? 'u1_micro_f4' : 'u1a_f4', onlyMine: Boolean(onlyMine) })
      return
    }
    const w = getWin()
    if (w && typeof w.dispatchEvent === 'function') {
      const evt = typeof CustomEvent === 'function'
        ? new CustomEvent('xuzhang:open-changelog-modal', {
            detail: { source: activeMode === 'micro' ? 'u1_micro_f4' : 'u1a_f4', onlyMine: Boolean(onlyMine) },
          })
        : {
            type: 'xuzhang:open-changelog-modal',
            detail: { source: activeMode === 'micro' ? 'u1_micro_f4' : 'u1a_f4', onlyMine: Boolean(onlyMine) },
          }
      w.dispatchEvent(evt)
    }
  }

  function renderFeedbackChipAndF4() {
    const d = getDoc()
    if (!d) return
    const matched = Array.isArray(cachedSummary?.myMatchedAnchors) ? cachedSummary.myMatchedAnchors : []
    const matchedCount = matched.length

    if (fbChipHostEl) {
      clearEl(fbChipHostEl)
      if (matchedCount > 0) {
        fbChipHostEl.appendChild(
          h('button', {
            id: 'v5-u1-fb-chip',
            type: 'button',
            class: 'v5-u1-fb-chip',
            title: '查看包含你反馈的更新日志',
            on: {
              click: (e) => {
                e?.stopPropagation?.()
                triggerOpenChangelogModal(false)
              },
            },
          }, [
            h('span', { class: 'v5-u1-fb-star', 'aria-hidden': 'true', text: '✦' }, [], d),
            h('span', { text: `含你提的 ${matchedCount} 项` }, [], d),
          ], d),
        )
      }
    }
    pillEl?.classList?.toggle?.('is-feedback', matchedCount > 0)

    if (microFbHostEl) {
      clearEl(microFbHostEl)
      if (matchedCount > 0) {
        microFbHostEl.appendChild(
          h('span', {
            id: 'v5-u1-micro-fb-star',
            class: 'v5-u1-micro-star',
            'aria-hidden': 'true',
            title: `含你反馈的 ${matchedCount} 项改进`,
            text: '✦',
          }, [], d),
        )
      }
    }
    microPillEl?.classList?.toggle?.('is-feedback', matchedCount > 0)

    if (!f4InnerEl) return
    clearEl(f4InnerEl)

    const headlineText = cachedSummary?.title || (fetchLoading ? '正在获取更新摘要…' : '新版本已就绪，点击即可更新')
    const itemCount = Number(cachedSummary?.itemsCount || 0)

    if (matchedCount > 0) {
      f4InnerEl.appendChild(
        h('div', { id: 'v5-u1-f4-fb-row', class: 'v5-u1-f4-fb-row' }, [
          h('span', { class: 'v5-u1-f4-fb-pill' }, [
            h('span', { 'aria-hidden': 'true', text: '✦' }, [], d),
            h('span', { text: `含你反馈的 ${matchedCount} 项改进` }, [], d),
          ], d),
        ], d),
      )
    }

    f4InnerEl.appendChild(h('div', { id: 'v5-u1-f4-headline', class: 'v5-u1-f4-headline', text: headlineText }, [], d))

    const metaLeftNodes = [h('span', { class: 'v5-u1-tooltip-dot', 'aria-hidden': 'true' }, [], d)]
    if (matchedCount > 0) {
      metaLeftNodes.push(h('span', { text: '草稿无损保留' }, [], d))
    } else if (itemCount > 0) {
      metaLeftNodes.push(
        h('span', {}, [
          `共 ${itemCount} 项更新`,
          h('span', { class: 'v5-u1-f4-sep', 'aria-hidden': 'true', text: '·' }, [], d),
          '草稿无损保留',
        ], d),
      )
    } else {
      metaLeftNodes.push(h('span', { text: '草稿无损保留' }, [], d))
    }

    f4InnerEl.appendChild(
      h('div', { class: 'v5-u1-f4-meta' }, [
        h('span', { class: 'v5-u1-f4-meta-l' }, metaLeftNodes, d),
        h('button', {
          id: 'v5-u1-pop-changelog-btn',
          type: 'button',
          class: 'v5-u1-f4-log-btn',
          on: {
            click: (e) => {
              e?.stopPropagation?.()
              triggerOpenChangelogModal(false)
            },
          },
        }, [
          h('span', { text: '完整日志' }, [], d),
          h('span', { class: 'v5-u1-f4-arrow', 'aria-hidden': 'true', text: '↗' }, [], d),
        ], d),
      ], d),
    )

    if (previewOpen) clampPopoverPosition()
  }

  async function ensureLatestReleaseSummary(hash) {
    if (!hash || fetchedForHash === hash || fetchLoading) return
    const doFetch =
      typeof fetchImpl === 'function'
        ? fetchImpl
        : typeof getWin()?.fetch === 'function'
          ? (...args) => getWin().fetch(...args)
          : typeof fetch === 'function'
            ? (...args) => fetch(...args)
            : null
    if (!doFetch) return

    fetchedForHash = hash
    fetchLoading = true
    renderFeedbackChipAndF4()
    try {
      const res = await doFetch('/api/changelog?limit=1', { headers: { Accept: 'application/json' } })
      if (res && res.ok) {
        const data = await res.json()
        if (activeHash === hash) {
          cachedSummary = normalizeLatestSummary(data)
        }
      }
    } catch {
      // Graceful silent fallback: keep lossless switch assurance + CM-3 modal trigger
    } finally {
      fetchLoading = false
      if (activeHash === hash) renderFeedbackChipAndF4()
    }
  }

  function openPreview() {
    clearCloseTimer()
    if (!previewOpen) {
      previewOpen = true
      syncPreviewDomState()
    } else {
      clampPopoverPosition()
    }
    if (activeHash) void ensureLatestReleaseSummary(activeHash)
  }

  function closePreviewImmediate() {
    clearCloseTimer()
    if (!previewOpen) return
    previewOpen = false
    syncPreviewDomState()
  }

  function scheduleClosePreview() {
    clearCloseTimer()
    closeTimer = setTimeout(() => {
      closeTimer = null
      previewOpen = false
      syncPreviewDomState()
    }, Math.max(0, Number(closeGraceMs) || 0))
  }

  function resetSlotToHidden(slotEl) {
    if (!slotEl) return
    clearEl(slotEl)
    slotEl.dataset.updateState = 'hidden'
    delete slotEl.dataset.latestBuildHash
  }

  function createSharedStageHandlers() {
    return {
      mouseenter: () => openPreview(),
      mouseleave: () => scheduleClosePreview(),
      focusin: () => openPreview(),
      focusout: (e) => {
        const next = e?.relatedTarget || null
        if (next && stageEl?.contains?.(next)) return
        scheduleClosePreview()
      },
      keydown: (e) => {
        if (e?.key === 'Escape' && previewOpen) {
          e.preventDefault?.()
          e.stopPropagation?.()
          e.stopImmediatePropagation?.()
          closePreviewImmediate()
        }
      },
    }
  }

  function renderSlots({ fullSlotEl = null, microSlotEl = null, hash = null, minimized = false } = {}) {
    const d = getDoc()
    if (!d) return null
    const cleanHash = typeof hash === 'string' ? hash.trim() : ''

    if (!cleanHash) {
      clearCloseTimer()
      previewOpen = false
      syncTopbarPreviewClass(false)
      activeHash = ''
      activeMode = 'hidden'
      stageEl = pillEl = microPillEl = fbChipHostEl = microFbHostEl = popoverEl = f4InnerEl = null
      unbindGlobalListeners()
      resetSlotToHidden(fullSlotEl)
      resetSlotToHidden(microSlotEl)
      return null
    }

    const isSameHash = activeHash === cleanHash
    if (!isSameHash) {
      activeHash = cleanHash
      fetchedForHash = null
      cachedSummary = null
      fetchLoading = false
      previewOpen = false
    }

    const nextMode = minimized && microSlotEl ? 'micro' : 'full'
    const targetSlotEl = nextMode === 'micro' ? microSlotEl : fullSlotEl
    if (isSameHash && activeMode === nextMode && stageEl && targetSlotEl && stageEl.parentNode === targetSlotEl) {
      if (nextMode === 'micro') resetSlotToHidden(fullSlotEl)
      else resetSlotToHidden(microSlotEl)
      return stageEl
    }

    // Rebuilding stage DOM into a fresh/replaced slot: always reset previewOpen so detached hover can never stick open
    clearCloseTimer()
    previewOpen = false
    syncTopbarPreviewClass(false)
    activeMode = nextMode
    bindGlobalListeners()

    f4InnerEl = h('div', { class: 'v5-u1-f4-inner' }, [], d)
    popoverEl = h('div', {
      id: 'v5-u1-update-popover',
      class: `v5-u1-tooltip v5-u1-f4${nextMode === 'micro' ? ' v5-u1-micro-f4' : ''}${previewOpen ? ' is-open' : ''}`,
      role: 'region',
      'aria-label': '版本更新摘要',
      'aria-hidden': previewOpen ? 'false' : 'true',
    }, [f4InnerEl], d)

    if (nextMode === 'micro') {
      resetSlotToHidden(fullSlotEl)
      clearEl(microSlotEl)

      const shouldAnimate = lastAnimatedMicroHash !== cleanHash
      lastAnimatedMicroHash = cleanHash
      microSlotEl.dataset.updateState = 'minimized'
      microSlotEl.dataset.latestBuildHash = cleanHash

      pillEl = null
      fbChipHostEl = null
      microFbHostEl = h('span', { id: 'v5-u1-micro-fb-host', class: 'v5-u1-micro-fb-host' }, [], d)

      microPillEl = h('button', {
        id: 'v5-u1-micro-pill',
        type: 'button',
        class: 'v5-u1-micro-pill',
        'aria-label': '有新版本，点击立即无损更新',
        'aria-expanded': previewOpen ? 'true' : 'false',
        dataset: { latestBuildHash: cleanHash },
        on: {
          click: (e) => {
            e?.stopPropagation?.()
            triggerReloadForUpdate(cleanHash)
          },
        },
      }, [
        h('span', { class: 'v5-u1-micro-dot', 'aria-hidden': 'true' }, [], d),
        h('span', { class: 'v5-u1-micro-label', text: '有新版本' }, [], d),
        microFbHostEl,
      ], d)

      stageEl = h('div', {
        id: 'v5-u1-micro-stage',
        class: `v5-u1-micro-stage${shouldAnimate ? ' is-entering' : ''}${previewOpen ? ' is-preview-open' : ''}`,
        role: 'status',
        'aria-live': 'polite',
        dataset: { u1Variant: 'micro', latestBuildHash: cleanHash, previewOpen: previewOpen ? 'true' : 'false' },
        on: createSharedStageHandlers(),
      }, [microPillEl, popoverEl], d)

      renderFeedbackChipAndF4()
      microSlotEl.appendChild(stageEl)
      void ensureLatestReleaseSummary(cleanHash)
      return stageEl
    }

    // Full centered U1-A pill
    resetSlotToHidden(microSlotEl)
    if (!fullSlotEl) {
      stageEl = pillEl = microPillEl = fbChipHostEl = microFbHostEl = popoverEl = f4InnerEl = null
      return null
    }
    clearEl(fullSlotEl)

    const shouldAnimate = lastAnimatedFullHash !== cleanHash
    lastAnimatedFullHash = cleanHash
    fullSlotEl.dataset.updateState = 'available'
    fullSlotEl.dataset.latestBuildHash = cleanHash

    microPillEl = null
    microFbHostEl = null
    fbChipHostEl = h('span', { class: 'v5-u1-fb-host' }, [], d)

    pillEl = h('div', { class: 'v5-u1-pill-a', dataset: { u1Body: 'A' } }, [
      h('span', { class: 'v5-u1-a-dot', 'aria-hidden': 'true' }, [], d),
      h('span', { class: 'v5-u1-a-label', text: '发现新版本' }, [], d),
      fbChipHostEl,
      h('button', {
        id: 'v5-u1-update-btn',
        type: 'button',
        class: 'v5-u1-a-btn',
        text: '更新',
        on: {
          click: (e) => {
            e?.stopPropagation?.()
            triggerReloadForUpdate(cleanHash)
          },
        },
      }, [], d),
      h('button', {
        id: 'v5-u1-dismiss-btn',
        type: 'button',
        class: 'v5-u1-a-close',
        'aria-label': '稍后提醒',
        title: '收起为角落提示',
        text: '×',
        on: {
          click: (e) => {
            e?.stopPropagation?.()
            closePreviewImmediate()
            onDismiss?.()
          },
        },
      }, [], d),
    ], d)

    stageEl = h('div', {
      id: 'v5-u1-update-stage',
      class: `v5-u1-stage${shouldAnimate ? ' is-entering' : ''}${previewOpen ? ' is-preview-open' : ''}`,
      role: 'status',
      'aria-live': 'polite',
      dataset: { u1Variant: 'A', latestBuildHash: cleanHash, previewOpen: previewOpen ? 'true' : 'false' },
      on: createSharedStageHandlers(),
    }, [pillEl, popoverEl], d)

    renderFeedbackChipAndF4()
    fullSlotEl.appendChild(stageEl)
    void ensureLatestReleaseSummary(cleanHash)
    return stageEl
  }

  function renderInto(slotEl, hash) {
    return renderSlots({ fullSlotEl: slotEl, microSlotEl: null, hash, minimized: false })
  }

  return {
    renderSlots,
    renderInto,
    openPreview,
    closePreviewImmediate,
    scheduleClosePreview,
    clampPopoverPosition,
    isPreviewOpen: () => previewOpen,
    getMode: () => activeMode,
    getSummary: () => cachedSummary,
    destroy: () => {
      clearCloseTimer()
      unbindGlobalListeners()
      previewOpen = false
      syncTopbarPreviewClass(false)
      activeMode = 'hidden'
      stageEl = pillEl = microPillEl = fbChipHostEl = microFbHostEl = popoverEl = f4InnerEl = null
    },
  }
}
