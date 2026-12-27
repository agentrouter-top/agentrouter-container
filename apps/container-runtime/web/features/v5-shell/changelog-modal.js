// XuZhang (序章) V5 In-Workspace `CM-3 (TY-3)` Fixed-Geometry Changelog Modal (`600×520px`, ΔW=0, ΔH=0).
// Single-column porcelain reader with `TY-3` 54px borderless left-gutter typography (`新功能`/`优化`/`修复`),
// optional `✦ 你反馈的 N 项改进已上线` personal highlight strip + `✦ 只看我提的`, hover-only `#` copy anchor,
// and `独立页打开 ↗` link to `/changelog`. Pure DOM builders ONLY; ZERO raw HTML sinks, ZERO blur.

import { clearEl, h, resolveDoc, resolveWin, svgEl } from './dom-utils.js'

const CM3_CATEGORIES = Object.freeze([
  { id: 'all', label: '全部' },
  { id: 'feature', label: '新功能' },
  { id: 'improvement', label: '体验优化' },
  { id: 'fix', label: '问题修复' },
])

const TY3_CAT_SHORT = Object.freeze({
  feature: '新功能',
  improvement: '优化',
  fix: '修复',
})

function sanitizeAnchor(raw) {
  return String(raw ?? '').trim().replace(/^#+/, '').replace(/[^a-zA-Z0-9_.:-]/g, '')
}

function normalizeCategory(raw) {
  const c = String(raw ?? '').trim().toLowerCase()
  return c === 'feature' || c === 'fix' ? c : 'improvement'
}

function formatDatePartsZh(iso, versionTag) {
  const ts = iso ? Date.parse(String(iso)) : NaN
  if (Number.isFinite(ts)) {
    const dt = new Date(ts)
    const hh = String(dt.getHours()).padStart(2, '0')
    const mm = String(dt.getMinutes()).padStart(2, '0')
    return { date: `${dt.getMonth() + 1}月${dt.getDate()}日`, time: `${hh}:${mm}` }
  }
  const m = String(versionTag || '').match(/(\d{2}:\d{2})/)
  return { date: String(versionTag || '').slice(0, 11) || '近期', time: m ? m[1] : '更新' }
}

function normalizeReleases(payload) {
  const list = Array.isArray(payload?.releases) ? payload.releases : Array.isArray(payload) ? payload : []
  return list
    .filter((r) => r && typeof r === 'object')
    .map((raw, idx) => {
      const id = sanitizeAnchor(raw.id || `rel-${idx + 1}`) || `rel-${idx + 1}`
      const versionTag = String(raw.versionTag || raw.version || id).trim()
      const matchedSet = new Set(
        (Array.isArray(raw.myMatchedAnchors) ? raw.myMatchedAnchors : []).map(sanitizeAnchor).filter(Boolean),
      )
      const { date, time } = formatDatePartsZh(raw.publishedAt, versionTag)
      const items = (Array.isArray(raw.items) ? raw.items : [])
        .filter((it) => it && typeof it === 'object')
        .map((it, i) => {
          const anchorId = sanitizeAnchor(it.anchorId || it.anchor || `${id}-item-${i + 1}`) || `${id}-item-${i + 1}`
          return {
            anchorId,
            category: normalizeCategory(it.category),
            title: String(it.title ?? '').trim() || '产品更新',
            summary: String(it.summary ?? it.description ?? it.desc ?? '').trim(),
            myFeedback: matchedSet.has(anchorId) || Boolean(it.myFeedback),
          }
        })
      return {
        id,
        versionTag,
        date,
        time,
        title: String(raw.title || raw.headline || versionTag).trim(),
        summary: String(raw.summary || raw.lead || '').trim(),
        items,
      }
    })
}

function iconSparkleSvg(d, size = 10) {
  return svgEl('svg', { width: String(size), height: String(size), viewBox: '0 0 16 16', fill: 'currentColor', 'aria-hidden': 'true' }, [
    svgEl('path', { d: 'M8 1.2L9.75 6.25L14.8 8L9.75 9.75L8 14.8L6.25 9.75L1.2 8L6.25 6.25L8 1.2Z' }, [], d),
  ], d)
}

function iconExternalSvg(d) {
  return svgEl('svg', {
    width: '11', height: '11', viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
    'stroke-width': '1.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  }, [
    svgEl('path', { d: 'M6 3.5h6.5V10' }, [], d),
    svgEl('path', { d: 'M12.5 3.5L4.5 11.5' }, [], d),
  ], d)
}

function iconCloseSvg(d) {
  return svgEl('svg', {
    width: '14', height: '14', viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
    'stroke-width': '1.65', 'stroke-linecap': 'round', 'aria-hidden': 'true',
  }, [svgEl('path', { d: 'M4 4l8 8M12 4l-8 8' }, [], d)], d)
}

async function copyAnchorLink(anchorId, win, doc) {
  const pathUrl = `/changelog#${anchorId}`
  const origin = win?.location?.origin && win.location.origin !== 'null' ? win.location.origin : ''
  const full = origin ? `${origin}${pathUrl}` : pathUrl
  if (win?.navigator?.clipboard?.writeText) {
    try { await win.navigator.clipboard.writeText(full); return full } catch { /* fallback */ }
  }
  if (doc?.body && typeof doc.createElement === 'function') {
    try {
      const ta = doc.createElement('textarea')
      ta.value = full
      ta.setAttribute('readonly', '')
      ta.style.position = 'fixed'
      ta.style.left = '-9999px'
      ta.style.opacity = '0'
      doc.body.appendChild(ta)
      ta.select?.()
      doc.execCommand?.('copy')
      ta.remove?.()
    } catch { /* ignore */ }
  }
  return full
}

export function createChangelogModalController({
  doc = null,
  win = null,
  fetchImpl = null,
  apiUrl = '/api/changelog',
  onShowToast = null,
  getPendingUpdateHash = null,
  onReloadForUpdate = null,
} = {}) {
  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)
  const doFetch = (...args) => {
    if (typeof fetchImpl === 'function') return fetchImpl(...args)
    const w = getWin()
    if (typeof w?.fetch === 'function') return w.fetch(...args)
    return fetch(...args)
  }

  let openState = false
  let loading = false
  let errorMessage = ''
  let releases = []
  let category = 'all'
  let onlyMine = false
  let copiedAnchor = ''
  let pulsedAnchor = ''
  let jumpIdx = 0
  let copyTimer = null

  let overlayEl = null
  let subVerEl = null
  let updateActionHostEl = null
  let navRowEl = null
  let bodyEl = null

  function resolvePendingUpdateHash() {
    if (typeof getPendingUpdateHash !== 'function') return ''
    return String(getPendingUpdateHash() || '').trim()
  }

  function renderPendingUpdateAction() {
    const d = getDoc()
    if (!d || !updateActionHostEl) return
    clearEl(updateActionHostEl)
    const pendingHash = resolvePendingUpdateHash()
    if (!pendingHash) return
    updateActionHostEl.appendChild(
      h('button', {
        id: 'v5-cm3-update-btn',
        type: 'button',
        class: 'v5-cm3-update-btn',
        title: '有新版本就绪，点击无损更新',
        dataset: { latestBuildHash: pendingHash },
        on: {
          click: (e) => {
            e?.stopPropagation?.()
            close()
            if (typeof onReloadForUpdate === 'function') {
              onReloadForUpdate({ latestBuildHash: pendingHash, source: 'cm3_modal' })
            } else {
              getWin()?.location?.reload?.()
            }
          },
        },
      }, [
        h('span', { class: 'v5-cm3-update-dot', 'aria-hidden': 'true' }, [], d),
        h('span', { text: '立即更新' }, [], d),
      ], d),
    )
  }

  function getMatchedItems() {
    const out = []
    for (const rel of releases) {
      for (const it of rel.items) {
        if (it.myFeedback) out.push(it)
      }
    }
    return out
  }

  function handleKeydown(e) {
    if (!openState || e.key !== 'Escape' || e.defaultPrevented) return
    e.preventDefault?.()
    e.stopPropagation?.()
    e.stopImmediatePropagation?.()
    close()
  }

  function ensureMounted() {
    const d = getDoc()
    if (!d?.body) return false
    if (overlayEl && overlayEl.parentNode === d.body) return true

    subVerEl = h('span', { id: 'v5-cm3-sub-ver', class: 'v5-cm3-sub', text: '' }, [], d)
    updateActionHostEl = h('span', { id: 'v5-cm3-update-host', class: 'v5-cm3-update-host' }, [], d)
    navRowEl = h('div', { id: 'v5-cm3-nav-row', class: 'v5-cm3-nav-row' }, [], d)
    bodyEl = h('div', { id: 'v5-cm3-body', class: 'v5-cm3-body' }, [], d)

    const modalEl = h('section', {
      id: 'v5-cm3-modal',
      class: 'v5-cm3-modal',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': '产品更新日志',
      on: { click: (e) => e?.stopPropagation?.() },
    }, [
      h('header', { class: 'v5-cm3-head' }, [
        h('div', { class: 'v5-cm3-head-r1' }, [
          h('div', { class: 'v5-cm3-title-grp' }, [
            h('span', { class: 'v5-cm3-title', text: '更新日志' }, [], d),
            subVerEl,
          ], d),
          h('div', { class: 'v5-cm3-head-actions' }, [
            updateActionHostEl,
            h('a', {
              id: 'v5-cm3-standalone-link',
              class: 'v5-cm3-ext-link',
              href: '/changelog',
              target: '_blank',
              rel: 'noopener noreferrer',
            }, [h('span', { text: '独立页打开' }, [], d), iconExternalSvg(d)], d),
            h('button', {
              id: 'v5-cm3-close-btn',
              type: 'button',
              class: 'v5-cm3-close-btn',
              'aria-label': '关闭更新日志',
              title: '关闭 (Esc)',
              on: { click: () => close() },
            }, [iconCloseSvg(d)], d),
          ], d),
        ], d),
        navRowEl,
      ], d),
      bodyEl,
    ], d)

    overlayEl = h('div', {
      id: 'v5-cm3-overlay',
      class: 'v5-cm3-overlay is-open',
      on: { click: () => close() },
    }, [
      h('div', { class: 'v5-cm3-stage' }, [modalEl], d),
    ], d)

    d.body.appendChild(overlayEl)
    d.addEventListener?.('keydown', handleKeydown, true)
    return true
  }

  function handleCopyAnchor(anchorId, evt) {
    evt?.stopPropagation?.()
    const clean = sanitizeAnchor(anchorId)
    if (!clean) return
    copiedAnchor = clean
    render()
    onShowToast?.(`已复制锚点链接 · #${clean}`, 'ok', 2200)
    if (copyTimer) clearTimeout(copyTimer)
    copyTimer = setTimeout(() => {
      copiedAnchor = ''
      if (openState) render()
    }, 1500)
    void copyAnchorLink(clean, getWin(), getDoc())
  }

  function handleJumpToFeedback() {
    const matched = getMatchedItems()
    if (matched.length === 0) return
    const target = matched[jumpIdx % matched.length]
    jumpIdx = (jumpIdx + 1) % matched.length
    if (category !== 'all') category = 'all'
    pulsedAnchor = target.anchorId
    render()
    const node = bodyEl?.querySelector?.(`[data-cm3-anchor="${target.anchorId}"]`)
    node?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
    onShowToast?.(`已定位你反馈的改进 · #${target.anchorId}`, 'info', 2200)
  }

  function render() {
    const d = getDoc()
    if (!d || !navRowEl || !bodyEl) return

    const matchedItems = getMatchedItems()
    const myCount = matchedItems.length
    const activeOnlyMine = myCount > 0 && onlyMine
    if (subVerEl) {
      subVerEl.textContent = releases[0]?.versionTag ? releases[0].versionTag.split('·')[0].trim() : ''
    }
    renderPendingUpdateAction()

    clearEl(navRowEl)
    navRowEl.appendChild(
      h('div', { class: 'v5-cm3-tabs', role: 'tablist', 'aria-label': '更新分类筛选' }, CM3_CATEGORIES.map((c) =>
        h('button', {
          type: 'button',
          class: `v5-cm3-tab${category === c.id ? ' is-active' : ''}`,
          role: 'tab',
          'aria-selected': String(category === c.id),
          dataset: { cm3Cat: c.id },
          text: c.label,
          on: { click: () => { category = c.id; render() } },
        }, [], d),
      ), d),
    )
    if (myCount > 0) {
      navRowEl.appendChild(
        h('button', {
          id: 'v5-cm3-mine-toggle',
          type: 'button',
          class: `v5-cm3-mine-link${activeOnlyMine ? ' is-active' : ''}`,
          'aria-pressed': String(activeOnlyMine),
          on: { click: () => { onlyMine = !onlyMine; render() } },
        }, [iconSparkleSvg(d, 10), h('span', { text: '只看我提的' }, [], d)], d),
      )
    }

    clearEl(bodyEl)
    if (loading && releases.length === 0) {
      bodyEl.appendChild(h('div', { id: 'v5-cm3-loading', class: 'v5-cm3-empty', text: '正在加载更新日志…' }, [], d))
      return
    }
    if (errorMessage && releases.length === 0) {
      bodyEl.appendChild(h('div', { id: 'v5-cm3-error', class: 'v5-cm3-empty' }, [
        h('div', { class: 'v5-cm3-empty-title', text: '暂无法加载更新日志' }, [], d),
        h('div', { class: 'v5-cm3-empty-sub', text: errorMessage }, [], d),
        h('button', { type: 'button', class: 'v5-cm3-empty-btn', text: '重新加载', on: { click: () => void fetchReleases() } }, [], d),
      ], d))
      return
    }

    if (myCount > 0) {
      bodyEl.appendChild(
        h('div', { id: 'v5-cm3-feedback-strip', class: 'v5-cm3-feedback-strip' }, [
          h('div', { class: 'v5-cm3-strip-l' }, [
            h('span', { class: 'v5-cm3-strip-ico' }, [iconSparkleSvg(d, 10.5)], d),
            h('span', {}, ['你反馈的 ', h('strong', { text: `${myCount} 项改进` }, [], d), ' 已上线'], d),
          ], d),
          h('button', {
            id: 'v5-cm3-jump-feedback',
            type: 'button',
            class: 'v5-cm3-strip-cta',
            text: '点击直达 →',
            on: { click: () => handleJumpToFeedback() },
          }, [], d),
        ], d),
      )
    }

    const sections = []
    for (let idx = 0; idx < releases.length; idx += 1) {
      const rel = releases[idx]
      const filtered = rel.items.filter((it) => {
        if (category !== 'all' && it.category !== category) return false
        if (activeOnlyMine && !it.myFeedback) return false
        return true
      })
      if (filtered.length === 0) continue

      const isLatest = idx === 0
      const listEl = h('div', { class: 'v5-ty3-list' }, filtered.map((it) => {
        const isCopied = copiedAnchor === it.anchorId
        const isPulsed = pulsedAnchor === it.anchorId
        return h('article', {
          class: `v5-ty3-row${it.myFeedback ? ' is-mine' : ''}${isPulsed ? ' is-pulsed' : ''}`,
          dataset: { cm3Anchor: it.anchorId, cm3Category: it.category },
        }, [
          h('span', { class: `v5-ty3-cat is-${it.category}`, text: TY3_CAT_SHORT[it.category] || '优化' }, [], d),
          h('div', { class: 'v5-ty3-main' }, [
            h('div', { class: 'v5-ty3-title-line' }, [
              h('span', { text: it.title }, [], d),
              it.myFeedback
                ? h('span', { class: 'v5-ty3-mine-mark', title: '此更新来自你的反馈' }, [
                    h('span', { class: 'v5-ty3-mine-star', 'aria-hidden': 'true', text: '✦' }, [], d),
                    h('span', { text: '你提的' }, [], d),
                  ], d)
                : null,
            ], d),
            it.summary ? h('p', { class: 'v5-ty3-summary', text: it.summary, title: it.summary }, [], d) : null,
          ], d),
          h('button', {
            type: 'button',
            class: `v5-ty3-hash-btn${isCopied ? ' is-copied' : ''}`,
            title: isCopied ? '已复制锚点' : `复制锚点 #${it.anchorId}`,
            'aria-label': `复制锚点 ${it.anchorId}`,
            dataset: { copyAnchor: it.anchorId },
            text: isCopied ? '✓' : '#',
            on: { click: (e) => handleCopyAnchor(it.anchorId, e) },
          }, [], d),
        ], d)
      }), d)

      sections.push(
        h('section', { class: `v5-ty3-rel${isLatest ? ' is-latest' : ''}`, dataset: { cm3ReleaseId: rel.id } }, [
          h('div', { class: 'v5-ty3-head-grid' }, [
            h('span', { class: 'v5-ty3-head-time', text: rel.time }, [], d),
            h('div', { class: 'v5-ty3-head-main' }, [
              h('h2', { class: 'v5-ty3-theme', text: rel.title }, [], d),
              h('span', { class: 'v5-ty3-head-date' }, [
                isLatest ? h('span', { class: 'v5-ty3-latest', text: '最新' }, [], d) : null,
                h('span', { text: rel.date }, [], d),
              ], d),
            ], d),
          ], d),
          listEl,
        ], d),
      )
    }

    if (sections.length === 0) {
      bodyEl.appendChild(h('div', { id: 'v5-cm3-empty', class: 'v5-cm3-empty' }, [
        h('div', { class: 'v5-cm3-empty-title', text: releases.length === 0 ? '暂无已发布的更新记录' : '当前筛选条件下暂无更新条目' }, [], d),
        releases.length > 0
          ? h('button', { type: 'button', class: 'v5-cm3-empty-btn', text: '恢复全部更新', on: { click: () => { category = 'all'; onlyMine = false; render() } } }, [], d)
          : null,
      ], d))
    } else {
      bodyEl.appendChild(h('div', { class: 'v5-ty3-stream', dataset: { typographySystem: 'TY-3' } }, sections, d))
    }
  }

  async function fetchReleases() {
    loading = true
    errorMessage = ''
    if (openState) render()
    try {
      const res = await doFetch(apiUrl, { headers: { Accept: 'application/json' } })
      if (!res || !res.ok) throw new Error(`服务返回状态 ${res?.status || '未知'}`)
      const data = await res.json()
      releases = normalizeReleases(data)
      loading = false
      errorMessage = ''
    } catch (err) {
      loading = false
      errorMessage = err?.message || '网络连接异常，请稍后重试'
    }
    if (openState) render()
    return releases
  }

  async function open(opts = {}) {
    if (opts.category && CM3_CATEGORIES.some((c) => c.id === opts.category)) category = opts.category
    else if (opts.resetFilters !== false) category = 'all'
    onlyMine = Boolean(opts.onlyMine)
    pulsedAnchor = sanitizeAnchor(opts.anchorId || '')
    openState = true
    ensureMounted()
    render()
    if (opts.skipFetch !== true) {
      await fetchReleases()
    }
    return overlayEl
  }

  function close() {
    if (!openState && !overlayEl) return
    openState = false
    if (copyTimer) { clearTimeout(copyTimer); copyTimer = null }
    getDoc()?.removeEventListener?.('keydown', handleKeydown, true)
    overlayEl?.remove?.()
    overlayEl = subVerEl = updateActionHostEl = navRowEl = bodyEl = null
  }

  return {
    open,
    close,
    isOpen: () => openState,
    refresh: fetchReleases,
    syncPendingUpdate: () => { if (openState) renderPendingUpdateAction() },
    getState: () => ({ open: openState, category, onlyMine, releasesCount: releases.length, matchedCount: getMatchedItems().length, hasPendingUpdate: Boolean(resolvePendingUpdateHash()) }),
    destroy: () => { close(); releases = [] },
  }
}
