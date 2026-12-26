// XuZhang (序章) V5 Standalone `/changelog` Page Controller (`CP-A` Minimal 2-Column Date Axis).
// Self-contained zero-dependency browser ES module: pure DOM `createElement` / `createElementNS`,
// ZERO raw HTML sinks, ZERO fake hardcoded releases once API returns, live `GET /api/changelog`.

const SVG_NS = 'http://www.w3.org/2000/svg'

export const CHANGELOG_CATEGORIES = Object.freeze([
  { id: 'all', label: '全部' },
  { id: 'feature', label: '新功能', cls: 'is-feature' },
  { id: 'improvement', label: '体验优化', cls: 'is-improvement' },
  { id: 'fix', label: '问题修复', cls: 'is-fix' },
])

export const CATEGORY_META = Object.freeze({
  feature: { label: '新功能', shortLabel: '新功能', cls: 'is-feature' },
  improvement: { label: '体验优化', shortLabel: '优化', cls: 'is-improvement' },
  fix: { label: '问题修复', shortLabel: '修复', cls: 'is-fix' },
})

function resolveDoc(docOverride = null) {
  if (docOverride) return docOverride
  return typeof document !== 'undefined' ? document : null
}

function resolveWin(winOverride = null) {
  if (winOverride) return winOverride
  return typeof window !== 'undefined' ? window : null
}

function clearEl(node) {
  if (!node) return
  if (typeof node.replaceChildren === 'function') {
    node.replaceChildren()
    return
  }
  while (node.firstChild) node.removeChild(node.firstChild)
}

function h(tag, attrs = {}, children = [], docOverride = null) {
  const d = resolveDoc(docOverride)
  if (!d) return null
  const el = d.createElement(tag)
  if (attrs && typeof attrs === 'object') {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue
      if (k === 'class' || k === 'className') el.className = String(v)
      else if (k === 'text') el.textContent = String(v)
      else if (k === 'disabled') el.disabled = Boolean(v)
      else if (k === 'dataset' && typeof v === 'object') {
        for (const [dk, dv] of Object.entries(v)) {
          if (dv !== undefined && dv !== null) el.dataset[dk] = String(dv)
        }
      } else if (k === 'on' && typeof v === 'object') {
        for (const [ev, fn] of Object.entries(v)) {
          if (typeof fn === 'function') el.addEventListener(ev, fn)
        }
      } else if (v === true) {
        el.setAttribute(k, '')
      } else {
        el.setAttribute(k, String(v))
      }
    }
  }
  const list = Array.isArray(children) ? children : [children]
  for (const child of list) {
    if (child === null || child === undefined || child === false) continue
    if (typeof child === 'string' || typeof child === 'number') {
      el.appendChild(d.createTextNode(String(child)))
    } else {
      el.appendChild(child)
    }
  }
  return el
}

function svgEl(tag, attrs = {}, children = [], docOverride = null) {
  const d = resolveDoc(docOverride)
  if (!d) return null
  const el = typeof d.createElementNS === 'function' ? d.createElementNS(SVG_NS, tag) : d.createElement(tag)
  if (attrs && typeof attrs === 'object') {
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined && v !== null && v !== false) el.setAttribute(k, String(v))
    }
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child) el.appendChild(child)
  }
  return el
}

function createBrandSvg(d) {
  return svgEl('svg', { class: 'v5cl-brand-svg', viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' }, [
    svgEl('rect', { x: '2', y: '2', width: '20', height: '20', rx: '6', fill: '#181725' }, [], d),
    svgEl('path', { d: 'M7.5 8.2h9M12 8.2v8.2M8.2 12.2h7.6', stroke: '#FFFFFF', 'stroke-width': '1.7', 'stroke-linecap': 'round' }, [], d),
  ], d)
}

// ---- Pure Data Normalization, Formatting & Filtering Helpers --------------------------------------------

export function sanitizeAnchorId(raw) {
  const cleaned = String(raw ?? '').trim().replace(/^#+/, '')
  return cleaned.replace(/[^a-zA-Z0-9_.:-]/g, '')
}

export function normalizeCategory(raw) {
  const cat = String(raw ?? '').trim().toLowerCase()
  if (cat === 'feature' || cat === 'improvement' || cat === 'fix') return cat
  return 'improvement'
}

export function formatPublishedDateZh(iso) {
  if (!iso) return '近期发布'
  const ts = Date.parse(String(iso))
  if (!Number.isFinite(ts)) return String(iso).slice(0, 10)
  const d = new Date(ts)
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`
}

export function normalizeRelease(raw, index = 0) {
  if (!raw || typeof raw !== 'object') return null
  const id = sanitizeAnchorId(raw.id || `release-${index + 1}`) || `release-${index + 1}`
  const matchedSet = new Set(
    (Array.isArray(raw.myMatchedAnchors) ? raw.myMatchedAnchors : []).map(sanitizeAnchorId).filter(Boolean),
  )
  const items = (Array.isArray(raw.items) ? raw.items : [])
    .filter((it) => it && typeof it === 'object')
    .map((it, itemIdx) => {
      const anchorId = sanitizeAnchorId(it.anchorId || it.anchor || `${id}-item-${itemIdx + 1}`) || `${id}-item-${itemIdx + 1}`
      return {
        anchorId,
        category: normalizeCategory(it.category),
        title: String(it.title ?? '').trim() || '产品更新',
        summary: String(it.summary ?? it.description ?? it.desc ?? '').trim(),
        myFeedback: matchedSet.has(anchorId) || Boolean(it.myFeedback),
      }
    })
  const catSet = new Set(items.map((it) => CATEGORY_META[it.category]?.label).filter(Boolean))
  return {
    id,
    versionTag: String(raw.versionTag ?? raw.version ?? id).trim(),
    publishedAt: raw.publishedAt ? String(raw.publishedAt) : '',
    dateLabel: formatPublishedDateZh(raw.publishedAt),
    title: String(raw.title ?? raw.headline ?? raw.versionTag ?? '版本更新').trim(),
    summary: String(raw.summary ?? raw.lead ?? '').trim(),
    prNumber: Number.isInteger(Number(raw.prNumber)) && Number(raw.prNumber) > 0 ? Number(raw.prNumber) : null,
    buildHash: raw.buildHash ? String(raw.buildHash).trim() : null,
    myMatchedAnchors: Array.from(matchedSet),
    summaryTags: Array.from(catSet),
    items,
  }
}

export function normalizeReleasesPayload(payload) {
  const rawList = Array.isArray(payload?.releases) ? payload.releases : Array.isArray(payload) ? payload : []
  return rawList.map((r, i) => normalizeRelease(r, i)).filter(Boolean)
}

export function countItemsByCategory(releases) {
  const counts = { all: 0, feature: 0, improvement: 0, fix: 0 }
  for (const rel of Array.isArray(releases) ? releases : []) {
    for (const item of Array.isArray(rel?.items) ? rel.items : []) {
      counts.all += 1
      if (Object.prototype.hasOwnProperty.call(counts, item.category)) {
        counts[item.category] += 1
      }
    }
  }
  return counts
}

export function filterReleasesByCategory(releases, category = 'all', { onlyMine = false } = {}) {
  const list = Array.isArray(releases) ? releases : []
  if ((!category || category === 'all') && !onlyMine) return list
  return list
    .map((rel) => ({
      ...rel,
      items: (Array.isArray(rel.items) ? rel.items : []).filter((it) => {
        if (category && category !== 'all' && it.category !== category) return false
        if (onlyMine && !it.myFeedback) return false
        return true
      }),
    }))
    .filter((rel) => rel.items.length > 0)
}

export function parseChangelogLocation(loc = null) {
  const search = String(loc?.search || '')
  const rawHash = String(loc?.hash || '').replace(/^#/, '')
  let decodedHash = rawHash
  try {
    decodedHash = decodeURIComponent(rawHash)
  } catch {
    decodedHash = rawHash
  }
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search)
  return {
    fromComms: params.get('from') === 'comms',
    anchorId: sanitizeAnchorId(decodedHash),
  }
}

async function copyAnchorUrl(anchorId, win, doc) {
  const hashPath = `/changelog#${anchorId}`
  const origin = win?.location?.origin && win.location.origin !== 'null' ? win.location.origin : ''
  const fullUrl = origin ? `${origin}${hashPath}` : hashPath
  if (win?.navigator?.clipboard?.writeText) {
    try {
      await win.navigator.clipboard.writeText(fullUrl)
      return fullUrl
    } catch {
      // fall through to textarea fallback
    }
  }
  if (doc?.body && typeof doc.createElement === 'function') {
    try {
      const ta = doc.createElement('textarea')
      ta.value = fullUrl
      ta.setAttribute('readonly', '')
      ta.style.position = 'fixed'
      ta.style.left = '-9999px'
      ta.style.opacity = '0'
      doc.body.appendChild(ta)
      ta.select?.()
      doc.execCommand?.('copy')
      ta.remove?.()
    } catch {
      // ignore clipboard fallback failure in non-DOM test env
    }
  }
  return fullUrl
}

// ---- Standalone `/changelog` Page Controller ------------------------------------------------------------

export function createChangelogPageController({
  mountEl = null,
  doc = null,
  win = null,
  fetchImpl = null,
  apiUrl = '/api/changelog',
} = {}) {
  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)
  const doFetch = (...args) => {
    if (typeof fetchImpl === 'function') return fetchImpl(...args)
    const w = getWin()
    if (typeof w?.fetch === 'function') return w.fetch(...args)
    return fetch(...args)
  }

  let mounted = false
  let loading = true
  let errorMessage = ''
  let releases = []
  let categoryFilter = 'all'
  let onlyMine = false
  let highlightedAnchor = ''
  let copiedAnchor = ''
  let feedbackJumpIdx = 0
  let arrivalVisible = false
  let arrivalAnchor = ''
  let toastMessage = ''
  let toastTimer = null
  let copiedTimer = null
  let toastEl = null

  function getHost() {
    return mountEl || getDoc()?.getElementById?.('v5cl-root') || null
  }

  function showToast(msg) {
    toastMessage = String(msg || '')
    if (toastEl) {
      toastEl.classList?.toggle?.('is-hidden', !toastMessage)
      const txtEl = toastEl.querySelector?.('.v5cl-toast-txt')
      if (txtEl) txtEl.textContent = toastMessage
    }
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = setTimeout(() => {
      toastMessage = ''
      toastEl?.classList?.add?.('is-hidden')
    }, 2600)
  }

  function handleBackToWorkspace(e) {
    const w = getWin()
    if (arrivalVisible && w?.opener && !w.opener.closed && typeof w.close === 'function') {
      e?.preventDefault?.()
      try { w.opener.focus?.() } catch { /* ignore cross-origin opener focus */ }
      w.close()
      return
    }
    if (w?.history && w.history.length > 1 && w.document?.referrer) {
      try {
        const refUrl = new URL(w.document.referrer)
        if (refUrl.origin === w.location?.origin && refUrl.pathname !== '/changelog') {
          e?.preventDefault?.()
          w.history.back()
          return
        }
      } catch {
        // default to normal <a href="/"> navigation
      }
    }
  }

  function scrollToHighlightedAnchor() {
    if (!highlightedAnchor) return false
    const host = getHost()
    if (!host) return false
    const target =
      host.querySelector?.(`[data-anchor-id="${highlightedAnchor}"]`) ||
      host.querySelector?.(`[data-release-id="${highlightedAnchor}"]`) ||
      getDoc()?.getElementById?.(highlightedAnchor)
    if (!target) return false
    target.classList?.remove?.('is-anchor-target')
    void target.offsetWidth
    target.classList?.add?.('is-anchor-target')
    target.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
    return true
  }

  function applyHashTarget(rawAnchor, { shouldScroll = true } = {}) {
    const clean = sanitizeAnchorId(rawAnchor)
    if (!clean) return false
    // Ensure filtered-out target becomes visible immediately when navigated via hash
    if (categoryFilter !== 'all' || onlyMine) {
      const visibleNow = filterReleasesByCategory(releases, categoryFilter, { onlyMine })
      const inFiltered = visibleNow.some(
        (rel) => rel.id === clean || rel.items.some((it) => it.anchorId === clean),
      )
      if (!inFiltered) {
        categoryFilter = 'all'
        onlyMine = false
      }
    }
    highlightedAnchor = clean
    if (arrivalVisible) arrivalAnchor = clean
    render()
    if (shouldScroll) scrollToHighlightedAnchor()
    return true
  }

  async function handleCopyAnchor(anchorId) {
    const clean = sanitizeAnchorId(anchorId)
    if (!clean) return
    const w = getWin()
    const d = getDoc()
    try {
      w?.history?.replaceState?.(null, '', `#${clean}`)
    } catch {
      // ignore restricted history environments
    }
    highlightedAnchor = clean
    copiedAnchor = clean
    toastMessage = `已复制永久锚点链接 /changelog#${clean}`
    render()
    showToast(toastMessage)
    if (copiedTimer) clearTimeout(copiedTimer)
    copiedTimer = setTimeout(() => {
      copiedAnchor = ''
      if (mounted) render()
    }, 1800)
    await copyAnchorUrl(clean, w, d)
  }

  function handleHashChange() {
    const parsed = parseChangelogLocation(getWin()?.location)
    if (parsed.anchorId) applyHashTarget(parsed.anchorId, { shouldScroll: true })
  }

  function renderTopbar(d, counts) {
    const filterButtons = CHANGELOG_CATEGORIES.map((cat) =>
      h('button', {
        type: 'button',
        class: `v5cl-fpill${categoryFilter === cat.id ? ' is-active' : ''}`,
        role: 'tab',
        'aria-selected': String(categoryFilter === cat.id),
        dataset: { clCat: cat.id },
        on: {
          click: () => {
            if (categoryFilter === cat.id) return
            categoryFilter = cat.id
            render()
          },
        },
      }, [
        h('span', { text: cat.label }, [], d),
        h('span', { class: 'v5cl-fpill-cnt', text: String(counts[cat.id] ?? 0) }, [], d),
      ], d),
    )

    return h('header', { id: 'v5cl-topbar', class: 'v5cl-topbar', role: 'banner' }, [
      h('div', { class: 'v5cl-tb-left' }, [
        h('a', { class: 'v5cl-brand', href: '/', 'aria-label': '返回序章工作台' }, [
          createBrandSvg(d),
          h('span', { class: 'v5cl-brand-name', text: '序章' }, [], d),
          h('span', { class: 'v5cl-brand-dot', text: '·' }, [], d),
          h('span', { class: 'v5cl-brand-sub', text: '更新日志' }, [], d),
        ], d),
        h('span', { class: 'v5cl-route-chip', text: '/changelog' }, [], d),
      ], d),
      h('nav', { class: 'v5cl-filter-pills', role: 'tablist', 'aria-label': '更新类别筛选' }, filterButtons, d),
      h('div', { class: 'v5cl-tb-right' }, [
        h('a', {
          id: 'v5cl-back-workroom',
          class: 'v5cl-back-link',
          href: '/',
          text: '← 返回工作台',
          on: { click: handleBackToWorkspace },
        }, [], d),
      ], d),
    ], d)
  }

  function renderArrivalBanner(d) {
    if (!arrivalVisible) return null
    const leftNodes = [
      h('span', { class: 'v5cl-arrival-dot', 'aria-hidden': 'true' }, [], d),
      h('span', { text: '已定位至对应更新条目' }, [], d),
    ]
    if (arrivalAnchor) {
      leftNodes.push(h('code', { class: 'v5cl-arrival-code', text: `#${arrivalAnchor}` }, [], d))
    }
    return h('div', { id: 'v5cl-arrival-banner', class: 'v5cl-arrival-banner', role: 'status' }, [
      h('div', { class: 'v5cl-arrival-inner' }, [
        h('span', { class: 'v5cl-arrival-l' }, leftNodes, d),
        h('span', { class: 'v5cl-arrival-actions' }, [
          h('a', {
            id: 'v5cl-arrival-back',
            class: 'v5cl-arrival-btn',
            href: '/',
            text: '← 返回工作台',
            on: { click: handleBackToWorkspace },
          }, [], d),
          h('button', {
            id: 'v5cl-arrival-dismiss',
            type: 'button',
            class: 'v5cl-arrival-close',
            'aria-label': '关闭提示',
            title: '关闭提示',
            text: '×',
            on: {
              click: () => {
                arrivalVisible = false
                render()
              },
            },
          }, [], d),
        ], d),
      ], d),
    ], d)
  }

  function renderMasthead(d, counts) {
    return h('section', { class: 'v5cl-masthead', 'aria-label': '更新日志概览' }, [
      h('div', { class: 'v5cl-mh-inner' }, [
        h('div', { class: 'v5cl-mh-copy' }, [
          h('div', { class: 'v5cl-mh-kicker-row' }, [
            h('span', { class: 'v5cl-mh-kicker', text: 'PUBLIC CHANGELOG · XUZHANG V5' }, [], d),
            h('span', { class: 'v5cl-seal' }, [
              h('span', { class: 'v5cl-seal-dot', 'aria-hidden': 'true' }, [], d),
              h('span', { text: '公开只读 · 永久锚点' }, [], d),
            ], d),
          ], d),
          h('h1', { class: 'v5cl-mh-h1', text: '序章 · 产品更新日志' }, [], d),
          h('p', {
            class: 'v5cl-mh-sub',
            text: '公开记录每一次可见的功能上新、体验优化与问题修复。每条更新均提供永久锚点链接，支持从平台联络单精准定位查阅。',
          }, [], d),
        ], d),
        h('div', { class: 'v5cl-mh-meta' }, [
          h('div', { class: 'v5cl-mh-stat-row' }, [
            h('span', { class: 'v5cl-mh-stat' }, ['累计发布 ', h('strong', { text: String(releases.length) }, [], d), ' 版'], d),
            h('span', { text: '·' }, [], d),
            h('span', { class: 'v5cl-mh-stat' }, ['共 ', h('strong', { text: String(counts.all) }, [], d), ' 项变更'], d),
          ], d),
        ], d),
      ], d),
    ], d)
  }

  function renderLoadingSkeleton(d) {
    const makeRow = () =>
      h('div', { class: 'v5cl-skel-row' }, [
        h('div', { class: 'v5cl-skel-col' }, [
          h('div', { class: 'v5cl-skel-bar is-sm' }, [], d),
          h('div', { class: 'v5cl-skel-bar is-md' }, [], d),
        ], d),
        h('div', { class: 'v5cl-skel-col' }, [
          h('div', { class: 'v5cl-skel-bar is-h2' }, [], d),
          h('div', { class: 'v5cl-skel-bar is-lg' }, [], d),
          h('div', { class: 'v5cl-skel-bar is-md' }, [], d),
        ], d),
      ], d)
    return h('div', { id: 'v5cl-loading', class: 'v5cl-skel-wrap', role: 'status', 'aria-label': '正在加载更新日志' }, [
      makeRow(),
      makeRow(),
    ], d)
  }

  function renderReleaseArticle(rel, idx, d) {
    const isLatest = idx === 0 && categoryFilter === 'all'
    const isReleaseTarget = highlightedAnchor === rel.id
    const isReleaseCopied = copiedAnchor === rel.id

    const asideChildren = [
      h('div', { class: 'v5cl-time-row' }, [
        h('span', { class: 'v5cl-node', 'aria-hidden': 'true' }, [], d),
        h('span', { class: 'v5cl-date-label', text: rel.dateLabel }, [], d),
      ], d),
      h('div', { class: 'v5cl-ver-code', text: rel.versionTag }, [], d),
    ]
    if (isLatest) asideChildren.push(h('span', { class: 'v5cl-latest-tag', text: '最新版本 · LIVE' }, [], d))
    if (rel.summaryTags.length > 0) {
      asideChildren.push(
        h('div', { class: 'v5cl-aside-tags' }, rel.summaryTags.map((t) => h('span', { class: 'v5cl-aside-tag', text: t }, [], d)), d),
      )
    }
    asideChildren.push(
      h('button', {
        type: 'button',
        class: 'v5cl-aside-anchor',
        dataset: { copyAnchor: rel.id },
        title: `复制版本锚点 /changelog#${rel.id}`,
        text: isReleaseCopied ? `#${rel.id} ✓` : `#${rel.id}`,
        on: { click: () => void handleCopyAnchor(rel.id) },
      }, [], d),
    )

    const itemNodes = rel.items.map((item) => {
      const cat = CATEGORY_META[item.category] || CATEGORY_META.improvement
      const isTarget = highlightedAnchor === item.anchorId
      const isCopied = copiedAnchor === item.anchorId
      return h('div', {
        id: item.anchorId,
        class: `v5cl-item${item.myFeedback ? ' is-mine' : ''}${isTarget ? ' is-anchor-target' : ''}`,
        dataset: { anchorId: item.anchorId, category: item.category },
      }, [
        h('span', { class: `v5cl-ty3-cat ${cat.cls}`, text: cat.shortLabel || cat.label }, [], d),
        h('div', { class: 'v5cl-item-main' }, [
          h('div', { class: 'v5cl-item-title-line' }, [
            h('span', { class: 'v5cl-item-title', text: item.title }, [], d),
            item.myFeedback
              ? h('span', { class: 'v5cl-mine-mark', title: '此更新来自你的反馈' }, [
                  h('span', { class: 'v5cl-mine-star', 'aria-hidden': 'true', text: '✦' }, [], d),
                  h('span', { text: '你提的' }, [], d),
                ], d)
              : null,
          ], d),
          item.summary ? h('p', { class: 'v5cl-item-desc', text: item.summary }, [], d) : null,
        ], d),
        h('button', {
          type: 'button',
          class: `v5cl-hash-btn${isCopied ? ' is-copied' : ''}`,
          dataset: { copyAnchor: item.anchorId },
          title: isCopied ? '已复制锚点' : `点击复制永久锚点 /changelog#${item.anchorId}`,
          'aria-label': `复制锚点 ${item.anchorId}`,
          text: isCopied ? '✓' : '#',
          on: { click: () => void handleCopyAnchor(item.anchorId) },
        }, [], d),
      ], d)
    })

    return h('article', {
      id: rel.id,
      class: `v5cl-release${isLatest ? ' is-latest' : ''}${isReleaseTarget ? ' is-anchor-target' : ''}`,
      dataset: { releaseId: rel.id },
    }, [
      h('aside', { class: 'v5cl-aside' }, asideChildren, d),
      h('div', { class: 'v5cl-content' }, [
        h('header', { class: 'v5cl-rel-head' }, [
          h('h2', { class: 'v5cl-rel-title', text: rel.title }, [], d),
          rel.summary ? h('p', { class: 'v5cl-rel-lead', text: rel.summary }, [], d) : null,
        ], d),
        h('div', { class: 'v5cl-items' }, itemNodes, d),
      ], d),
    ], d)
  }

  function renderMainContent(d) {
    if (loading) return renderLoadingSkeleton(d)
    if (errorMessage) {
      return h('div', { id: 'v5cl-error', class: 'v5cl-state-card is-error', role: 'alert' }, [
        h('h2', { class: 'v5cl-state-title', text: '暂无法加载更新日志' }, [], d),
        h('p', { class: 'v5cl-state-sub', text: errorMessage }, [], d),
        h('button', {
          id: 'v5cl-retry-btn',
          type: 'button',
          class: 'v5cl-retry-btn',
          text: '重新加载',
          on: { click: () => void load() },
        }, [], d),
      ], d)
    }

    const filtered = filterReleasesByCategory(releases, categoryFilter, { onlyMine })
    const matchedItems = []
    for (const rel of releases) {
      for (const it of rel.items) if (it.myFeedback) matchedItems.push(it)
    }

    if (releases.length === 0) {
      return h('div', { id: 'v5cl-empty', class: 'v5cl-state-card' }, [
        h('h2', { class: 'v5cl-state-title', text: '暂无已发布的更新记录' }, [], d),
        h('p', { class: 'v5cl-state-sub', text: '产品新版本上线后，公开更新日志与永久锚点将自动呈现在此页面。' }, [], d),
      ], d)
    }
    if (filtered.length === 0) {
      return h('div', { id: 'v5cl-empty-filter', class: 'v5cl-state-card' }, [
        h('h2', { class: 'v5cl-state-title', text: '当前分类下暂无更新条目' }, [], d),
        h('p', { class: 'v5cl-state-sub', text: '点击下方按钮切换回「全部」查看所有版本发布记录。' }, [], d),
        h('button', {
          type: 'button',
          class: 'v5cl-retry-btn',
          text: '查看全部更新',
          on: { click: () => { categoryFilter = 'all'; onlyMine = false; render() } },
        }, [], d),
      ], d)
    }

    const streamChildren = []
    if (matchedItems.length > 0) {
      streamChildren.push(
        h('div', { id: 'v5cl-feedback-strip', class: 'v5cl-feedback-strip' }, [
          h('span', { class: 'v5cl-fb-strip-l' }, [
            h('span', { class: 'v5cl-mine-star', 'aria-hidden': 'true', text: '✦' }, [], d),
            h('span', {}, ['你反馈的 ', h('strong', { text: `${matchedItems.length} 项改进` }, [], d), ' 已上线'], d),
          ], d),
          h('div', { class: 'v5cl-fb-strip-actions' }, [
            h('button', {
              id: 'v5cl-mine-toggle',
              type: 'button',
              class: `v5cl-fb-strip-btn${onlyMine ? ' is-active' : ''}`,
              text: onlyMine ? '显示全部' : '✦ 只看我提的',
              on: { click: () => { onlyMine = !onlyMine; render() } },
            }, [], d),
            h('button', {
              id: 'v5cl-jump-feedback',
              type: 'button',
              class: 'v5cl-fb-strip-btn',
              text: '点击直达 →',
              on: {
                click: () => {
                  const target = matchedItems[feedbackJumpIdx % matchedItems.length]
                  feedbackJumpIdx = (feedbackJumpIdx + 1) % matchedItems.length
                  applyHashTarget(target.anchorId, { shouldScroll: true })
                },
              },
            }, [], d),
          ], d),
        ], d),
      )
    }
    for (let i = 0; i < filtered.length; i += 1) {
      streamChildren.push(renderReleaseArticle(filtered[i], i, d))
    }

    return h('div', { id: 'v5cl-stream', class: 'v5cl-stream', dataset: { typographySystem: 'TY-3' } }, streamChildren, d)
  }

  function render() {
    const d = getDoc()
    const host = getHost()
    if (!d || !host) return null

    host.classList?.toggle?.('has-arrival', arrivalVisible)
    clearEl(host)

    const counts = countItemsByCategory(releases)
    host.appendChild(renderTopbar(d, counts))
    const arrival = renderArrivalBanner(d)
    if (arrival) host.appendChild(arrival)
    host.appendChild(renderMasthead(d, counts))
    host.appendChild(h('main', { class: 'v5cl-main' }, [renderMainContent(d)], d))
    host.appendChild(h('footer', { class: 'v5cl-footer' }, [
      h('span', { text: '序章 V5 · /changelog（公开只读更新日志 · 零客户隐私）' }, [], d),
      h('span', { class: 'v5cl-mono', text: `${releases.length} Releases · ${counts.all} Items` }, [], d),
    ], d))

    toastEl = h('div', {
      id: 'v5cl-toast',
      class: `v5cl-toast${toastMessage ? '' : ' is-hidden'}`,
      role: 'status',
      'aria-live': 'polite',
    }, [
      h('span', { class: 'v5cl-toast-dot', 'aria-hidden': 'true' }, [], d),
      h('span', { class: 'v5cl-toast-txt', text: toastMessage }, [], d),
    ], d)
    host.appendChild(toastEl)
    return host
  }

  async function load() {
    loading = true
    errorMessage = ''
    render()
    try {
      const res = await doFetch(apiUrl, { headers: { Accept: 'application/json' } })
      if (!res || !res.ok) {
        throw new Error(`服务返回状态 ${res?.status || '未知'}，请稍后重试。`)
      }
      const data = await res.json()
      releases = normalizeReleasesPayload(data)
      loading = false
      errorMessage = ''
      render()
      if (highlightedAnchor) {
        applyHashTarget(highlightedAnchor, { shouldScroll: true })
      }
      return releases
    } catch (err) {
      loading = false
      releases = []
      errorMessage = err?.message || '网络连接异常，请稍后重试。'
      render()
      return []
    }
  }

  async function mount() {
    if (mounted) return controller
    mounted = true
    const w = getWin()
    const loc = parseChangelogLocation(w?.location)
    arrivalVisible = loc.fromComms
    arrivalAnchor = loc.anchorId
    highlightedAnchor = loc.anchorId
    w?.addEventListener?.('hashchange', handleHashChange)
    await load()
    return controller
  }

  function destroy() {
    if (!mounted) return
    mounted = false
    getWin()?.removeEventListener?.('hashchange', handleHashChange)
    if (toastTimer) clearTimeout(toastTimer)
    if (copiedTimer) clearTimeout(copiedTimer)
    toastTimer = copiedTimer = null
  }

  const controller = {
    mount,
    destroy,
    load,
    render,
    setCategory: (cat) => {
      categoryFilter = CATEGORY_META[cat] ? cat : 'all'
      render()
    },
    focusAnchor: (anchorId) => applyHashTarget(anchorId, { shouldScroll: true }),
    getState: () => ({
      loading,
      errorMessage,
      categoryFilter,
      highlightedAnchor,
      copiedAnchor,
      arrivalVisible,
      arrivalAnchor,
      releasesCount: releases.length,
    }),
  }

  return controller
}

// Auto-bootstrap cleanly when loaded in browser `/changelog` page
if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  const autoMount = () => {
    const root = document.getElementById('v5cl-root')
    if (!root || root.dataset.v5clBooted === '1') return
    root.dataset.v5clBooted = '1'
    const ctrl = createChangelogPageController({ mountEl: root })
    window.__v5Changelog = ctrl
    void ctrl.mount()
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', autoMount, { once: true })
  } else {
    autoMount()
  }
}
