// XuZhang (序章) V5 Topbar `U1-A` Update Notice Pill + Hover-to-Open Preview Popover.
// - Primary button strictly says `更新` (NEVER switches to `收起`) and directly triggers reload/update.
// - Hovering (`mouseenter` / `focusin`) opens the solid-porcelain release summary preview popover
//   with a `完整更新日志 ↗` link to `/changelog` (lazy-fetching `GET /api/changelog?limit=1`).
// - Moving away (`mouseleave` / `focusout`) collapses smoothly after a 180ms anti-flicker grace timer;
//   `Escape` collapses immediately. Pure DOM builders only; ZERO raw HTML sinks, ZERO blur.

import { clearEl, h, resolveDoc, resolveWin } from './dom-utils.js'

const DEFAULT_CLOSE_GRACE_MS = 180

function sanitizeAnchor(raw) {
  return String(raw ?? '').trim().replace(/^#+/, '').replace(/[^a-zA-Z0-9_.:-]/g, '')
}

function normalizeLatestRelease(payload) {
  const list = Array.isArray(payload?.releases) ? payload.releases : Array.isArray(payload) ? payload : []
  const latest = list.find((r) => r && typeof r === 'object') || null
  if (!latest) return null
  const items = (Array.isArray(latest.items) ? latest.items : [])
    .filter((it) => it && typeof it === 'object')
    .slice(0, 3)
    .map((it) => ({
      anchorId: sanitizeAnchor(it.anchorId || it.anchor || ''),
      category: it.category === 'feature' || it.category === 'fix' ? it.category : 'improvement',
      title: String(it.title ?? '').trim() || '产品更新',
    }))
  return {
    id: String(latest.id || ''),
    versionTag: String(latest.versionTag || latest.version || '').trim(),
    title: String(latest.title || latest.headline || '').trim(),
    summary: String(latest.summary || latest.lead || '').trim(),
    items,
  }
}

export function createUpdatePillController({
  doc = null,
  win = null,
  fetchImpl = null,
  closeGraceMs = DEFAULT_CLOSE_GRACE_MS,
  onReloadForUpdate = null,
  onDismiss = null,
} = {}) {
  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)

  let previewOpen = false
  let closeTimer = null
  let stageEl = null
  let popoverEl = null
  let popContentHostEl = null
  let activeHash = ''
  let lastAnimatedHash = null
  let fetchedForHash = null
  let fetchLoading = false
  let cachedRelease = null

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

  function renderPreviewContent() {
    const d = getDoc()
    if (!d || !popContentHostEl) return
    clearEl(popContentHostEl)

    const headVer = cachedRelease?.versionTag || '新版本已就绪'
    popContentHostEl.appendChild(
      h('div', { class: 'v5-u1-pop-head' }, [
        h('span', { class: 'v5-u1-pop-ver' }, [
          h('span', { class: 'v5-u1-pop-ver-dot', 'aria-hidden': 'true' }, [], d),
          h('span', { text: headVer }, [], d),
        ], d),
        h('a', {
          id: 'v5-u1-pop-changelog-link',
          class: 'v5-u1-pop-link',
          href: '/changelog',
          target: '_blank',
          rel: 'noopener noreferrer',
          text: '完整更新日志 ↗',
          on: { click: (e) => e?.stopPropagation?.() },
        }, [], d),
      ], d),
    )

    const bodyNodes = []
    if (fetchLoading && !cachedRelease) {
      bodyNodes.push(h('p', { class: 'v5-u1-pop-sub', text: '正在加载最新版本摘要…' }, [], d))
    } else if (cachedRelease) {
      if (cachedRelease.title) {
        bodyNodes.push(h('div', { class: 'v5-u1-pop-title', text: cachedRelease.title }, [], d))
      }
      if (cachedRelease.summary) {
        bodyNodes.push(h('p', { class: 'v5-u1-pop-sub', text: cachedRelease.summary }, [], d))
      }
      if (cachedRelease.items.length > 0) {
        bodyNodes.push(
          h('ul', { class: 'v5-u1-pop-items' }, cachedRelease.items.map((it) => {
            const href = it.anchorId ? `/changelog#${it.anchorId}` : '/changelog'
            return h('li', { class: 'v5-u1-pop-item' }, [
              h('span', { class: `v5-u1-pop-cat-dot is-${it.category}`, 'aria-hidden': 'true' }, [], d),
              h('a', {
                class: 'v5-u1-pop-item-link',
                href,
                target: '_blank',
                rel: 'noopener noreferrer',
                text: it.title,
                on: { click: (e) => e?.stopPropagation?.() },
              }, [], d),
            ], d)
          }), d),
        )
      }
    } else {
      bodyNodes.push(
        h('p', {
          class: 'v5-u1-pop-sub',
          text: '新版本已就绪，点击「更新」立即刷新体验，或查看完整更新日志了解变动。',
        }, [], d),
      )
    }

    popContentHostEl.appendChild(h('div', { class: 'v5-u1-pop-body' }, bodyNodes, d))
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
    renderPreviewContent()
    try {
      const res = await doFetch('/api/changelog?limit=1', { headers: { Accept: 'application/json' } })
      if (res && res.ok) {
        const data = await res.json()
        if (activeHash === hash) {
          cachedRelease = normalizeLatestRelease(data)
        }
      }
    } catch {
      // Graceful silent fallback: keep lossless switch assurance + /changelog link
    } finally {
      fetchLoading = false
      if (activeHash === hash) renderPreviewContent()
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
      stageEl = null
      popoverEl = null
      popContentHostEl = null
      slotEl.dataset.updateState = 'hidden'
      delete slotEl.dataset.latestBuildHash
      return null
    }

    if (activeHash !== hash) {
      activeHash = hash
      fetchedForHash = null
      cachedRelease = null
      fetchLoading = false
    }

    const shouldAnimate = lastAnimatedHash !== hash
    lastAnimatedHash = hash
    slotEl.dataset.updateState = 'available'
    slotEl.dataset.latestBuildHash = hash

    popContentHostEl = h('div', { class: 'v5-u1-pop-content' }, [], d)
    renderPreviewContent()

    popoverEl = h(
      'div',
      {
        id: 'v5-u1-update-popover',
        class: `v5-u1-tooltip v5-u1-preview-pop${previewOpen ? ' is-open' : ''}`,
        role: 'region',
        'aria-label': '版本更新预览',
        'aria-hidden': previewOpen ? 'false' : 'true',
      },
      [
        popContentHostEl,
        h('div', { class: 'v5-u1-pop-foot' }, [
          h('span', { class: 'v5-u1-tooltip-dot', 'aria-hidden': 'true' }, [], d),
          h('span', { text: '草稿与排队消息均完整保留' }, [], d),
          h('span', { class: 'v5-u1-tooltip-muted', text: '· 0.2 秒无损切换' }, [], d),
        ], d),
      ],
      d,
    )

    stageEl = h(
      'div',
      {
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
      },
      [
        h('div', { class: 'v5-u1-pill-a', dataset: { u1Body: 'A' } }, [
          h('span', { class: 'v5-u1-a-dot', 'aria-hidden': 'true' }, [], d),
          h('span', { class: 'v5-u1-a-label', text: '发现新版本' }, [], d),
          h('span', { class: 'v5-u1-a-sep', 'aria-hidden': 'true' }, [], d),
          h('a', {
            id: 'v5-u1-changelog-link',
            class: 'v5-u1-a-link',
            href: '/changelog',
            target: '_blank',
            rel: 'noopener noreferrer',
            text: '更新内容 ↗',
            on: { click: (e) => e?.stopPropagation?.() },
          }, [], d),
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
        ], d),
        popoverEl,
      ],
      d,
    )

    slotEl.appendChild(stageEl)
    return stageEl
  }

  return {
    renderInto,
    openPreview,
    closePreviewImmediate,
    scheduleClosePreview,
    isPreviewOpen: () => previewOpen,
    destroy: () => {
      clearCloseTimer()
      previewOpen = false
      stageEl = null
      popoverEl = null
      popContentHostEl = null
    },
  }
}
