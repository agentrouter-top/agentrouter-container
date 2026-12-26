// XuZhang (序章) V5 Topbar `U1-A` Centered Floating Notification Pill + Locked `F4` Summary Bubble.
// - Exact `30px` centered porcelain `v5-u1-pill-a`: `[ • 发现新版本 (✦ 含你提的 N 项) (更新) × ]`.
// - Primary button strictly says `更新` (NEVER `查看更新` or `收起`) and directly triggers reload/update.
// - Hover (`mouseenter` / `focusin`) drops down the centered `~256px` `F4` 一句话极轻摘要泡
//   with 8px top caret + invisible hover-bridge + 180ms `mouseleave` grace collapse + `Escape` close.
// - Clicking `完整日志 ↗` or `✦ 含你提的 N 项` opens the in-workspace `CM-3(TY-3)` Changelog Modal.
// Pure DOM builders ONLY; ZERO raw HTML sinks, ZERO blur.

import { clearEl, h, resolveDoc, resolveWin } from './dom-utils.js'

const DEFAULT_CLOSE_GRACE_MS = 180

function sanitizeAnchor(raw) {
  return String(raw ?? '').trim().replace(/^#+/, '').replace(/[^a-zA-Z0-9_.:-]/g, '')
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
  let fbChipHostEl = null
  let popoverEl = null
  let f4InnerEl = null
  let activeHash = ''
  let lastAnimatedHash = null
  let fetchedForHash = null
  let fetchLoading = false
  let cachedSummary = null

  function clearCloseTimer() {
    if (closeTimer) {
      clearTimeout(closeTimer)
      closeTimer = null
    }
  }

  function syncPreviewDomState() {
    if (stageEl) {
      stageEl.classList?.toggle?.('is-preview-open', previewOpen)
      stageEl.dataset.previewOpen = previewOpen ? 'true' : 'false'
    }
    if (popoverEl) {
      popoverEl.classList?.toggle?.('is-open', previewOpen)
      popoverEl.setAttribute?.('aria-hidden', previewOpen ? 'false' : 'true')
    }
  }

  function triggerOpenChangelogModal(onlyMine = false) {
    closePreviewImmediate()
    if (typeof onOpenChangelogModal === 'function') {
      onOpenChangelogModal({ source: 'u1a_f4', onlyMine: Boolean(onlyMine) })
      return
    }
    const w = getWin()
    if (w && typeof w.dispatchEvent === 'function') {
      const evt = typeof CustomEvent === 'function'
        ? new CustomEvent('xuzhang:open-changelog-modal', { detail: { source: 'u1a_f4', onlyMine: Boolean(onlyMine) } })
        : { type: 'xuzhang:open-changelog-modal', detail: { source: 'u1a_f4', onlyMine: Boolean(onlyMine) } }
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

  function renderInto(slotEl, hash) {
    const d = getDoc()
    if (!d || !slotEl) return null
    clearEl(slotEl)

    if (!hash) {
      clearCloseTimer()
      previewOpen = false
      activeHash = ''
      stageEl = pillEl = fbChipHostEl = popoverEl = f4InnerEl = null
      slotEl.dataset.updateState = 'hidden'
      delete slotEl.dataset.latestBuildHash
      return null
    }

    if (activeHash !== hash) {
      activeHash = hash
      fetchedForHash = null
      cachedSummary = null
      fetchLoading = false
    }

    const shouldAnimate = lastAnimatedHash !== hash
    lastAnimatedHash = hash
    slotEl.dataset.updateState = 'available'
    slotEl.dataset.latestBuildHash = hash

    fbChipHostEl = h('span', { class: 'v5-u1-fb-host' }, [], d)
    f4InnerEl = h('div', { class: 'v5-u1-f4-inner' }, [], d)

    popoverEl = h('div', {
      id: 'v5-u1-update-popover',
      class: `v5-u1-tooltip v5-u1-f4${previewOpen ? ' is-open' : ''}`,
      role: 'region',
      'aria-label': '版本更新摘要',
      'aria-hidden': previewOpen ? 'false' : 'true',
    }, [f4InnerEl], d)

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
            if (typeof onReloadForUpdate === 'function') {
              onReloadForUpdate({ latestBuildHash: hash })
            } else {
              getWin()?.location?.reload?.()
            }
          },
        },
      }, [], d),
      h('button', {
        id: 'v5-u1-dismiss-btn',
        type: 'button',
        class: 'v5-u1-a-close',
        'aria-label': '稍后提醒',
        title: '稍后提醒',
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
      dataset: { u1Variant: 'A', latestBuildHash: hash, previewOpen: previewOpen ? 'true' : 'false' },
      on: {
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
            closePreviewImmediate()
          }
        },
      },
    }, [pillEl, popoverEl], d)

    renderFeedbackChipAndF4()
    slotEl.appendChild(stageEl)
    void ensureLatestReleaseSummary(hash)
    return stageEl
  }

  return {
    renderInto,
    openPreview,
    closePreviewImmediate,
    scheduleClosePreview,
    isPreviewOpen: () => previewOpen,
    getSummary: () => cachedSummary,
    destroy: () => {
      clearCloseTimer()
      previewOpen = false
      stageEl = pillEl = fbChipHostEl = popoverEl = f4InnerEl = null
    },
  }
}
