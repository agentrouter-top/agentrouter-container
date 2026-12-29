// Keep-Alive LRU Mounted Viewer Pool + Solid-Porcelain Loading Skeleton (safe DOM builders only).

import { el } from './dom-utils.js'

export const DEFAULT_KEEP_ALIVE_SLOTS = 6

const SCROLLABLE_SELECTORS = [
  '.v5-a4-desk', '.v5-pdf-desk', '.v5-sheet-scroll',
  '.v5-editorial-desk', '.v5-reader-desk', '.v5-img-desk', '.v5-ver-diff-scroll',
]

export function captureSlotScroll(slotEl) {
  const positions = []
  if (!slotEl || typeof slotEl.querySelectorAll !== 'function') return positions
  for (const sel of SCROLLABLE_SELECTORS) {
    const node = slotEl.querySelector?.(sel)
    if (node) positions.push({ sel, top: Number(node.scrollTop || 0), left: Number(node.scrollLeft || 0) })
  }
  return positions
}

export function restoreSlotScroll(slotEl, positions = []) {
  if (!slotEl || !Array.isArray(positions) || positions.length === 0) return
  for (const pos of positions) {
    const node = slotEl.querySelector?.(pos.sel)
    if (!node) continue
    if (typeof node.scrollTop === 'number' || 'scrollTop' in node) node.scrollTop = pos.top
    if (typeof node.scrollLeft === 'number' || 'scrollLeft' in node) node.scrollLeft = pos.left
  }
}

function promoteChildFirst(parent, child) {
  if (!parent || !child || parent.childNodes?.[0] === child) return
  if (typeof parent.prepend === 'function') parent.prepend(child)
  else if (typeof parent.insertBefore === 'function') parent.insertBefore(child, parent.firstChild || null)
  else if (typeof parent.replaceChildren === 'function') {
    parent.replaceChildren(child, ...Array.from(parent.childNodes || []).filter((n) => n !== child))
  } else parent.appendChild?.(child)
}

export function createKeepAliveViewerPool({ viewportEl = null, maxSlots = DEFAULT_KEEP_ALIVE_SLOTS } = {}) {
  const slots = new Map()
  let activeKey = null
  let transientSlot = null
  let warmHits = 0
  let evictions = 0

  function hideSlotEl(slotEl) {
    if (!slotEl) return
    slotEl.hidden = true
    slotEl.classList?.remove?.('is-active')
    slotEl.classList?.add?.('is-parked')
    if (slotEl.style) slotEl.style.display = 'none'
  }

  function showSlotEl(slotEl) {
    if (!slotEl) return
    promoteChildFirst(viewportEl, slotEl)
    slotEl.hidden = false
    slotEl.classList?.remove?.('is-parked')
    slotEl.classList?.add?.('is-active')
    if (slotEl.style) slotEl.style.display = ''
  }

  function destroyEntry(entry) {
    if (!entry) return
    try { entry.handle?.destroy?.() } catch { /* ignore */ }
    try { entry.el?.remove?.() } catch { /* ignore */ }
  }

  function clearTransient() {
    if (!transientSlot) return
    destroyEntry(transientSlot)
    transientSlot = null
  }

  function parkActive() {
    clearTransient()
    if (!activeKey) return null
    const entry = slots.get(activeKey)
    if (entry) {
      entry.scrollPositions = captureSlotScroll(entry.el)
      if (typeof entry.handle?.evictDistantPages === 'function') {
        entry.handle.evictDistantPages(Number(entry.handle.getCurrentPage?.() || 1), 4)
      }
      hideSlotEl(entry.el)
    }
    activeKey = null
    return entry || null
  }

  function evictOverflow() {
    while (slots.size > maxSlots) {
      let victimKey = null
      for (const k of slots.keys()) { if (k !== activeKey) { victimKey = k; break } }
      if (!victimKey) break
      const victim = slots.get(victimKey)
      slots.delete(victimKey)
      destroyEntry(victim)
      evictions += 1
    }
  }

  function evictMatching(predicate) {
    let removed = 0
    for (const [key, entry] of [...slots.entries()]) {
      if (!predicate(entry)) continue
      slots.delete(key)
      if (activeKey === key) activeKey = null
      destroyEntry(entry)
      removed += 1
    }
    return removed
  }

  function createSlotHost(slotKey, isTransient = false) {
    const slotEl = el('div', {
      className: `v5-canvas-slot is-active${isTransient ? ' is-transient' : ''}`,
      dataset: { slotKey: String(slotKey || '') },
    })
    if (viewportEl) promoteChildFirst(viewportEl, slotEl)
    return slotEl
  }

  return {
    getActiveSlot: () => (activeKey && slots.has(activeKey) ? slots.get(activeKey) : transientSlot),
    getActiveKey: () => activeKey,
    hasParked: (key) => Boolean(key && key !== activeKey && slots.has(key)),
    has: (key) => Boolean(key && slots.has(key)),
    parkActive,
    clearTransient,
    activateParked(key) {
      if (!key || key === activeKey || !slots.has(key)) return null
      parkActive()
      const entry = slots.get(key)
      slots.delete(key)
      slots.set(key, entry)
      activeKey = key
      showSlotEl(entry.el)
      restoreSlotScroll(entry.el, entry.scrollPositions)
      warmHits += 1
      return entry
    },
    mountTransient(node, { handle = null, key = '__transient__' } = {}) {
      parkActive()
      const slotEl = createSlotHost(key, true)
      if (node) slotEl.appendChild(node)
      transientSlot = { key, el: slotEl, handle, transient: true }
      return transientSlot
    },
    allocateFreshSlot(key) {
      parkActive()
      if (key && slots.has(key)) { const old = slots.get(key); slots.delete(key); destroyEntry(old) }
      return createSlotHost(key, false)
    },
    commitSlot(key, entry) {
      clearTransient()
      if (!key || !entry?.el) return null
      if (slots.has(key)) {
        const prev = slots.get(key)
        if (prev !== entry) destroyEntry(prev)
        slots.delete(key)
      }
      slots.set(key, entry)
      activeKey = key
      showSlotEl(entry.el)
      evictOverflow()
      return entry
    },
    discardSlotEl(slotEl) {
      if (!slotEl) return
      try { slotEl.remove?.() } catch { /* ignore */ }
    },
    evictKey(key) {
      if (!key || !slots.has(key)) return false
      const entry = slots.get(key)
      slots.delete(key)
      if (activeKey === key) activeKey = null
      destroyEntry(entry)
      evictions += 1
      return true
    },
    invalidateFiles(fileIds = []) {
      const ids = new Set((Array.isArray(fileIds) ? fileIds : [fileIds]).filter(Boolean).map(String))
      return ids.size === 0 ? 0 : evictMatching((e) => Boolean(e.fileId && ids.has(e.fileId)))
    },
    invalidateProject(projectId, { keepSpace = 'personal' } = {}) {
      const pid = String(projectId || '')
      return !pid ? 0 : evictMatching((e) => e.space !== keepSpace && e.projectId === pid)
    },
    evictOtherRepoProjects(currentProjectId) {
      const keepPid = String(currentProjectId || '')
      return !keepPid ? 0 : evictMatching((e) => e.space !== 'personal' && Boolean(e.projectId && e.projectId !== keepPid))
    },
    destroyAll() {
      clearTransient()
      for (const entry of slots.values()) destroyEntry(entry)
      slots.clear()
      activeKey = null
    },
    getStats: () => ({ size: slots.size, maxSlots, activeKey, keys: Array.from(slots.keys()), warmHits, evictions }),
  }
}

export function createCanvasSkeletonEl({ filename = '正在载入文档…', metaLabel = '正在载入…', kind = 'doc' } = {}) {
  const body = kind === 'spreadsheet'
    ? el(
        'div', { className: 'v5-skel-sheet-card' },
        el('div', { className: 'v5-skel-grid-head' }),
        ...Array.from({ length: 8 }, (_, idx) =>
          el('div', { className: 'v5-skel-grid-row' },
            el('span', { className: 'v5-skel-cell is-num' }),
            el('span', { className: `v5-skel-cell ${idx % 2 === 0 ? 'is-lg' : 'is-md'}` }),
            el('span', { className: 'v5-skel-cell is-sm' }),
            el('span', { className: 'v5-skel-cell is-md' }),
          ),
        ),
      )
    : el(
        'div', { className: 'v5-skel-page-card' },
        ...['v5-skel-title', 'v5-skel-line is-w92', 'v5-skel-line is-w84', 'v5-skel-line is-w76',
          'v5-skel-spacer', 'v5-skel-subtitle', 'v5-skel-line is-w96', 'v5-skel-line is-w88',
          'v5-skel-line is-w64', 'v5-skel-block'].map((cls) => el('div', { className: cls })),
      )

  return el(
    'div',
    { className: 'v5-viewer-shell v5-canvas-skeleton', role: 'status', 'aria-live': 'polite', dataset: { v5Skeleton: kind } },
    el('div', { className: 'v5-viewer-bar' },
      el('div', { className: 'v5-vb-left' },
        el('span', { className: 'v5-vb-file', text: filename }),
        el('span', { className: 'v5-vb-meta', text: `· ${metaLabel}` }),
      ),
      el('div', { className: 'v5-vb-right' }, el('span', { className: 'v5-vb-ind', text: '正在载入…' })),
    ),
    el('div', { className: 'v5-skel-desk' }, body),
  )
}
