// XuZhang V5 Canvas Performance Engine (`web/features/v5-canvas/cache.js`):
//   1. Shared Byte / Text / Parsed-Workbook LRU Cache (max 48MB, 16 entries, safe ArrayBuffer cloning)
//   2. Keep-Alive LRU Mounted Viewer Pool (6 slots in `#v5-canvas-viewport-mount`, preserves scrollTop & zoom)
//   3. Instant Solid-Porcelain Loading Skeleton (<16ms visual feedback on cache miss, solid surface)
//   4. Idle-Only Hover-Intent Prefetch Coordinator (max 1 in-flight, adoptable by real click)
// Strictly safe DOM builders only — ZERO raw HTML strings, ZERO translucent blur.

import { el, findBestMatchingFile } from './dom-utils.js'

export const DEFAULT_DATA_CACHE_MAX_BYTES = 48 * 1024 * 1024
export const DEFAULT_DATA_CACHE_MAX_ENTRIES = 16
export const DEFAULT_KEEP_ALIVE_SLOTS = 6
export const PREFETCH_MAX_FILE_BYTES = 2 * 1024 * 1024

const SCROLLABLE_SELECTORS = [
  '.v5-a4-desk',
  '.v5-pdf-desk',
  '.v5-sheet-scroll',
  '.v5-editorial-desk',
  '.v5-reader-desk',
  '.v5-img-desk',
  '.v5-ver-diff-scroll',
]

export function isAbortError(err) {
  return Boolean(err && (err.name === 'AbortError' || err.code === 20 || err.code === 'ABORT_ERR'))
}

export function buildFileVersionToken(file) {
  if (!file || typeof file !== 'object') return ''
  return String(file.sha256 || file.updatedAt || file.version || file.bytes || '')
}

export function buildSlotKey({ space = 'repo', projectId = '', file = null, view = 'file', versionHint = '' } = {}) {
  const s = space === 'external_ref' || file?.isExternalRef ? 'external_ref' : space === 'personal' ? 'personal' : 'repo'
  const pid = s === 'personal' ? '' : String(projectId || '')
  if (view === 'brief') return `brief:${pid}:${String(versionHint || '')}`
  const fid = s === 'external_ref' ? `${file?.refId || ''}:${file?.sourceFileId || file?.id || ''}` : String(file?.id || file?.fileId || 'primary')
  const ver = String(versionHint || buildFileVersionToken(file))
  return `${s}:${pid}:${fid}:${ver}`
}

export function buildDataCacheKey({ space = 'repo', projectId = '', file = null, kind = 'buffer' } = {}) {
  const s = space === 'external_ref' || file?.isExternalRef ? 'external_ref' : space === 'personal' ? 'personal' : 'repo'
  const pid = s === 'personal' ? '' : String(projectId || '')
  const fid = s === 'external_ref' ? `${file?.refId || ''}:${file?.sourceFileId || file?.id || ''}` : String(file?.id || file?.fileId || '')
  const ver = buildFileVersionToken(file)
  return `${s}:${pid}:${fid}:${kind}:${ver}`
}

function estimateEntryByteLength(value, explicitBytes) {
  if (Number.isFinite(Number(explicitBytes)) && Number(explicitBytes) > 0) {
    return Math.round(Number(explicitBytes))
  }
  if (value instanceof ArrayBuffer) return value.byteLength
  if (ArrayBuffer.isView(value)) return value.byteLength
  if (typeof value === 'string') return value.length * 2
  if (Array.isArray(value)) {
    let est = 1024
    for (const sh of value) {
      const rows = Array.isArray(sh?.rows) ? sh.rows.length : 0
      const cols = Math.max(1, Number(sh?.totalCols) || 8)
      est += rows * cols * 24
    }
    return est
  }
  return 4096
}

function cloneBufferSafely(value) {
  if (value instanceof ArrayBuffer) {
    if (value.byteLength === 0) return new ArrayBuffer(0)
    return value.slice(0)
  }
  if (ArrayBuffer.isView(value)) {
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
  }
  return value
}

export function createCanvasDataCache({
  maxBytes = DEFAULT_DATA_CACHE_MAX_BYTES,
  maxEntries = DEFAULT_DATA_CACHE_MAX_ENTRIES,
} = {}) {
  const map = new Map()
  let totalBytes = 0
  let hits = 0
  let misses = 0
  const maxSingleEntryBytes = Math.max(1024 * 1024, Math.floor(maxBytes * 0.5))

  function evictIfNeeded() {
    while (map.size > maxEntries || totalBytes > maxBytes) {
      const oldestKey = map.keys().next().value
      if (oldestKey === undefined) break
      const old = map.get(oldestKey)
      map.delete(oldestKey)
      if (old) totalBytes = Math.max(0, totalBytes - old.byteLength)
    }
  }

  return {
    makeKey: buildDataCacheKey,
    has(key) {
      return Boolean(key && map.has(key))
    },
    get(key) {
      if (!key || !map.has(key)) {
        misses += 1
        return null
      }
      const entry = map.get(key)
      map.delete(key)
      map.set(key, entry)
      hits += 1
      return entry.isBuffer ? cloneBufferSafely(entry.value) : entry.value
    },
    set(key, value, { fileId = '', projectId = '', byteLength = 0 } = {}) {
      if (!key || value === null || value === undefined) return false
      const isBuffer = value instanceof ArrayBuffer || ArrayBuffer.isView(value)
      const storedValue = isBuffer ? cloneBufferSafely(value) : value
      const size = estimateEntryByteLength(storedValue, byteLength)
      if (size > maxSingleEntryBytes) return false

      if (map.has(key)) {
        const prev = map.get(key)
        map.delete(key)
        if (prev) totalBytes = Math.max(0, totalBytes - prev.byteLength)
      }
      map.set(key, {
        value: storedValue,
        isBuffer,
        fileId: String(fileId || ''),
        projectId: String(projectId || ''),
        byteLength: size,
      })
      totalBytes += size
      evictIfNeeded()
      return true
    },
    invalidateFiles(fileIds = []) {
      const ids = new Set((Array.isArray(fileIds) ? fileIds : [fileIds]).filter(Boolean).map(String))
      if (ids.size === 0) return 0
      let removed = 0
      for (const [key, entry] of [...map.entries()]) {
        if (entry.fileId && ids.has(entry.fileId)) {
          map.delete(key)
          totalBytes = Math.max(0, totalBytes - entry.byteLength)
          removed += 1
        }
      }
      return removed
    },
    invalidateProject(projectId) {
      const pid = String(projectId || '')
      if (!pid) return 0
      let removed = 0
      for (const [key, entry] of [...map.entries()]) {
        if (entry.projectId === pid) {
          map.delete(key)
          totalBytes = Math.max(0, totalBytes - entry.byteLength)
          removed += 1
        }
      }
      return removed
    },
    clear() {
      map.clear()
      totalBytes = 0
    },
    getStats() {
      return { count: map.size, totalBytes, maxBytes, maxEntries, hits, misses }
    },
  }
}

export function captureSlotScroll(slotEl) {
  const positions = []
  if (!slotEl || typeof slotEl.querySelectorAll !== 'function') return positions
  for (const sel of SCROLLABLE_SELECTORS) {
    const node = slotEl.querySelector?.(sel)
    if (node) {
      positions.push({
        sel,
        top: Number(node.scrollTop || 0),
        left: Number(node.scrollLeft || 0),
      })
    }
  }
  return positions
}

export function restoreSlotScroll(slotEl, positions = []) {
  if (!slotEl || !Array.isArray(positions) || positions.length === 0) return
  for (const pos of positions) {
    const node = slotEl.querySelector?.(pos.sel)
    if (node) {
      if (typeof node.scrollTop === 'number' || 'scrollTop' in node) node.scrollTop = pos.top
      if (typeof node.scrollLeft === 'number' || 'scrollLeft' in node) node.scrollLeft = pos.left
    }
  }
}

function promoteChildFirst(parent, child) {
  if (!parent || !child) return
  if (parent.childNodes?.[0] === child) return
  if (typeof parent.prepend === 'function') {
    parent.prepend(child)
  } else if (typeof parent.insertBefore === 'function') {
    parent.insertBefore(child, parent.firstChild || null)
  } else if (typeof parent.replaceChildren === 'function') {
    const rest = Array.from(parent.childNodes || []).filter((n) => n !== child)
    parent.replaceChildren(child, ...rest)
  } else {
    parent.appendChild?.(child)
  }
}

export function createKeepAliveViewerPool({
  viewportEl = null,
  maxSlots = DEFAULT_KEEP_ALIVE_SLOTS,
} = {}) {
  const slots = new Map() // key -> slotEntry
  let activeKey = null
  let transientSlot = null // non-cached slot (e.g. skeleton / versions / empty)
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
    // Move to child 0 while still display:none (0 layout cost), then reveal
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
      // Trim distant PDF canvases when parked (keep ±4 around current page for instant return)
      if (typeof entry.handle?.evictDistantPages === 'function') {
        const curPage = Number(entry.handle.getCurrentPage?.() || 1)
        entry.handle.evictDistantPages(curPage, 4)
      }
      hideSlotEl(entry.el)
    }
    activeKey = null
    return entry || null
  }

  function evictOverflow() {
    while (slots.size > maxSlots) {
      let victimKey = null
      for (const k of slots.keys()) {
        if (k !== activeKey) {
          victimKey = k
          break
        }
      }
      if (!victimKey) break
      const victim = slots.get(victimKey)
      slots.delete(victimKey)
      destroyEntry(victim)
      evictions += 1
    }
  }

  function createSlotHost(slotKey, isTransient = false) {
    const slotEl = el('div', {
      className: `v5-canvas-slot is-active${isTransient ? ' is-transient' : ''}`,
      dataset: { slotKey: String(slotKey || '') },
    })
    if (viewportEl) {
      promoteChildFirst(viewportEl, slotEl)
    }
    return slotEl
  }

  return {
    getActiveSlot() {
      if (activeKey && slots.has(activeKey)) return slots.get(activeKey)
      return transientSlot
    },
    getActiveKey() {
      return activeKey
    },
    hasParked(key) {
      return Boolean(key && key !== activeKey && slots.has(key))
    },
    has(key) {
      return Boolean(key && slots.has(key))
    },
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
      if (key && slots.has(key)) {
        const old = slots.get(key)
        slots.delete(key)
        destroyEntry(old)
      }
      const slotEl = createSlotHost(key, false)
      return slotEl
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
      if (ids.size === 0) return 0
      let removed = 0
      for (const [key, entry] of [...slots.entries()]) {
        if (entry.fileId && ids.has(entry.fileId)) {
          slots.delete(key)
          if (activeKey === key) activeKey = null
          destroyEntry(entry)
          removed += 1
        }
      }
      return removed
    },
    invalidateProject(projectId, { keepSpace = 'personal' } = {}) {
      const pid = String(projectId || '')
      if (!pid) return 0
      let removed = 0
      for (const [key, entry] of [...slots.entries()]) {
        if (entry.space === keepSpace) continue
        if (entry.projectId === pid) {
          slots.delete(key)
          if (activeKey === key) activeKey = null
          destroyEntry(entry)
          removed += 1
        }
      }
      return removed
    },
    evictOtherRepoProjects(currentProjectId) {
      const keepPid = String(currentProjectId || '')
      if (!keepPid) return 0
      let removed = 0
      for (const [key, entry] of [...slots.entries()]) {
        if (entry.space === 'personal') continue
        if (entry.projectId && entry.projectId !== keepPid) {
          slots.delete(key)
          if (activeKey === key) activeKey = null
          destroyEntry(entry)
          removed += 1
        }
      }
      return removed
    },
    destroyAll() {
      clearTransient()
      for (const entry of slots.values()) destroyEntry(entry)
      slots.clear()
      activeKey = null
    },
    getStats() {
      return {
        size: slots.size,
        maxSlots,
        activeKey,
        keys: Array.from(slots.keys()),
        warmHits,
        evictions,
      }
    },
  }
}

export function createCanvasSkeletonEl({ filename = '正在载入文档…', metaLabel = '正在载入…', kind = 'doc' } = {}) {
  const isSheet = kind === 'spreadsheet'
  const sheetBody = isSheet
    ? el(
        'div',
        { className: 'v5-skel-sheet-card' },
        el('div', { className: 'v5-skel-grid-head' }),
        ...Array.from({ length: 8 }, (_, idx) =>
          el(
            'div',
            { className: 'v5-skel-grid-row' },
            el('span', { className: 'v5-skel-cell is-num' }),
            el('span', { className: `v5-skel-cell ${idx % 2 === 0 ? 'is-lg' : 'is-md'}` }),
            el('span', { className: 'v5-skel-cell is-sm' }),
            el('span', { className: 'v5-skel-cell is-md' }),
          ),
        ),
      )
    : el(
        'div',
        { className: 'v5-skel-page-card' },
        el('div', { className: 'v5-skel-title' }),
        el('div', { className: 'v5-skel-line is-w92' }),
        el('div', { className: 'v5-skel-line is-w84' }),
        el('div', { className: 'v5-skel-line is-w76' }),
        el('div', { className: 'v5-skel-spacer' }),
        el('div', { className: 'v5-skel-subtitle' }),
        el('div', { className: 'v5-skel-line is-w96' }),
        el('div', { className: 'v5-skel-line is-w88' }),
        el('div', { className: 'v5-skel-line is-w64' }),
        el('div', { className: 'v5-skel-block' }),
      )

  return el(
    'div',
    { className: 'v5-viewer-shell v5-canvas-skeleton', role: 'status', 'aria-live': 'polite', dataset: { v5Skeleton: kind } },
    el(
      'div',
      { className: 'v5-viewer-bar' },
      el(
        'div',
        { className: 'v5-vb-left' },
        el('span', { className: 'v5-vb-file', text: filename }),
        el('span', { className: 'v5-vb-meta', text: `· ${metaLabel}` }),
      ),
      el('div', { className: 'v5-vb-right' }, el('span', { className: 'v5-vb-ind', text: '正在载入…' })),
    ),
    el('div', { className: 'v5-skel-desk' }, sheetBody),
  )
}

export function createHoverPrefetchCoordinator({ dataCache, isBusy = () => false } = {}) {
  let inFlight = null // { key, promise, controller, adopted }
  let idleHandle = null

  function cancelIdle() {
    if (idleHandle === null) return
    if (typeof cancelIdleCallback === 'function' && idleHandle.kind === 'idle') {
      cancelIdleCallback(idleHandle.id)
    } else if (idleHandle.kind === 'timeout') {
      clearTimeout(idleHandle.id)
    }
    idleHandle = null
  }

  function cancelUnadopted() {
    cancelIdle()
    if (inFlight && !inFlight.adopted) {
      try { inFlight.controller?.abort?.() } catch { /* ignore */ }
      inFlight = null
    }
  }

  return {
    adopt(key) {
      if (!key || !inFlight || inFlight.key !== key) return null
      inFlight.adopted = true
      return inFlight.promise
    },
    cancelUnadopted,
    schedule({ key, fileId = '', projectId = '', fetcher, validate = null }) {
      if (!key || typeof fetcher !== 'function') return false
      if (dataCache?.has?.(key) || isBusy()) return false
      if (inFlight?.key === key) return true
      // Enforce max 1 in-flight prefetch: abort any previous unadopted prefetch
      if (inFlight) {
        if (inFlight.adopted) return false
        cancelUnadopted()
      }
      cancelIdle()

      const run = () => {
        idleHandle = null
        if (dataCache?.has?.(key) || isBusy()) return
        if (inFlight && inFlight.adopted) return
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        const entry = { key, controller, adopted: false, promise: null }
        const p = Promise.resolve()
          .then(() => fetcher(controller?.signal || null))
          .then((result) => {
            if (result !== null && result !== undefined && (typeof validate !== 'function' || validate(result))) {
              dataCache?.set?.(key, result, { fileId, projectId })
            }
            return result
          })
          .catch(() => null)
          .finally(() => {
            if (inFlight === entry) inFlight = null
          })
        entry.promise = p
        inFlight = entry
      }

      if (typeof requestIdleCallback === 'function') {
        idleHandle = { kind: 'idle', id: requestIdleCallback(run, { timeout: 150 }) }
      } else {
        idleHandle = { kind: 'timeout', id: setTimeout(run, 0) }
      }
      return true
    },
    getInFlightKey: () => inFlight?.key || null,
    destroy() {
      cancelUnadopted()
      inFlight = null
    },
  }
}

// ---- Shared Canvas Helpers (Standalone URL, File Accessors, Fullscreen & Window Actions) ----

export function dispatchSafeWindowEvent(eventName, detail) {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return false
  try {
    const evt = typeof CustomEvent === 'function' ? new CustomEvent(eventName, { detail }) : { type: eventName, detail }
    return window.dispatchEvent(evt)
  } catch {
    return false
  }
}

export function getSafeOrigin() {
  if (typeof window === 'undefined' || !window.location) return ''
  const origin = String(window.location.origin || '')
  return origin && origin !== 'null' ? origin : ''
}

export function parseStandaloneParams() {
  if (typeof window === 'undefined' || !window.location || typeof window.location.search !== 'string') {
    return { active: false, fileId: '', space: 'repo', projectId: '' }
  }
  try {
    const sp = new URLSearchParams(window.location.search)
    return {
      active: sp.get('standalone') === 'preview',
      fileId: String(sp.get('file') || '').trim(),
      space: sp.get('space') === 'personal' ? 'personal' : 'repo',
      projectId: String(sp.get('project') || '').trim(),
    }
  } catch {
    return { active: false, fileId: '', space: 'repo', projectId: '' }
  }
}

export function buildFileAccessors(apiClient, file, space = 'repo', projectId = null) {
  const isExternalRef = space === 'external_ref' || Boolean(file?.isExternalRef)
  const callOpt = (signal) => (signal ? { signal } : undefined)
  if (isExternalRef) {
    const refId = file?.refId || file?.externalRef?.id || ''
    const childId = file?.sourceFileId || file?.id || null
    return {
      fetchBuffer: (signal = null) => apiClient.fetchExternalRefArrayBuffer(projectId, refId, childId, callOpt(signal)),
      fetchPreviewPdfBuffer: null,
      fetchText: (signal = null) => apiClient.fetchExternalRefText(projectId, refId, childId, callOpt(signal)),
      downloadUrl: typeof apiClient.buildExternalRefDownloadUrl === 'function' ? apiClient.buildExternalRefDownloadUrl(projectId, refId, childId) : '',
      spaceLabel: '外部引用 · 只读',
    }
  }
  const isPersonal = space === 'personal' || file?.spaceScope === 'shared_customer' || file?.scope === 'shared_customer'
  const previewFn = isPersonal ? apiClient.fetchPersonalSpacePreviewPdfArrayBuffer : apiClient.fetchFilePreviewPdfArrayBuffer
  return {
    fetchBuffer: (signal = null) => {
      const o = callOpt(signal)
      return isPersonal
        ? (o ? apiClient.fetchPersonalSpaceFileArrayBuffer(file.id, o) : apiClient.fetchPersonalSpaceFileArrayBuffer(file.id))
        : (o ? apiClient.fetchFileArrayBuffer(projectId, file.id, o) : apiClient.fetchFileArrayBuffer(projectId, file.id))
    },
    fetchPreviewPdfBuffer: typeof previewFn === 'function'
      ? (signal = null) => {
          const o = callOpt(signal)
          return isPersonal
            ? (o ? previewFn(file.id, o) : previewFn(file.id))
            : (o ? previewFn(projectId, file.id, o) : previewFn(projectId, file.id))
        }
      : null,
    fetchText: (signal = null) => {
      const o = callOpt(signal)
      return isPersonal
        ? (o ? apiClient.fetchPersonalSpaceFileText(file.id, o) : apiClient.fetchPersonalSpaceFileText(file.id))
        : (o ? apiClient.fetchFileText(projectId, file.id, o) : apiClient.fetchFileText(projectId, file.id))
    },
    downloadUrl: isPersonal
      ? apiClient.buildPersonalSpaceContentUrl(file.id, { download: true })
      : apiClient.buildFileDownloadUrl(projectId, file.id),
    spaceLabel: isPersonal ? '个人空间' : (file?.area === 'deliverables' ? '交付成稿' : '工程仓库'),
  }
}

export function buildNewTabPreviewUrl({ space, projectId, activeFile, activeView, repoFiles }) {
  const origin = getSafeOrigin()
  const isPersonal = space === 'personal' || activeFile?.spaceScope === 'shared_customer' || activeFile?.scope === 'shared_customer'
  const fid = activeFile?.id || (activeView === 'brief' ? findBestMatchingFile(repoFiles, { basename: 'README.md' })?.id || '' : '')
  if (isPersonal && fid) {
    return projectId
      ? `${origin}/?project=${encodeURIComponent(projectId)}&space=personal&file=${encodeURIComponent(fid)}&standalone=preview`
      : `${origin}/?view=workroom&space=personal&file=${encodeURIComponent(fid)}&standalone=preview`
  }
  if (projectId && fid) return `${origin}/?project=${encodeURIComponent(projectId)}&file=${encodeURIComponent(fid)}&standalone=preview`
  return projectId ? `${origin}/?project=${encodeURIComponent(projectId)}&standalone=preview` : ''
}

export function buildReturnWorkroomUrl(projectId, fallbackProjectId = '') {
  const origin = getSafeOrigin()
  const pid = projectId || fallbackProjectId
  return pid ? `${origin}/?project=${encodeURIComponent(pid)}` : `${origin}/?view=workroom`
}

export function syncCanvasFullscreenDom({ rootEl, scopeEl, isFullscreen, isStandaloneMode }) {
  rootEl?.classList?.toggle?.('is-canvas-fullscreen', isFullscreen)
  if (isStandaloneMode && isFullscreen) rootEl?.classList?.remove?.('hidden')
  if (typeof document !== 'undefined' && document.body?.classList) {
    document.body.classList.toggle('v5-canvas-fullscreen-mode', isFullscreen)
    document.body.classList.toggle('v5-canvas-standalone-mode', isStandaloneMode)
  }
  const fsBtn = scopeEl?.querySelector?.('[data-canvas-action="toggle-fullscreen"]')
  if (fsBtn) {
    fsBtn.classList.toggle('is-active', isFullscreen)
    fsBtn.setAttribute('aria-pressed', isFullscreen ? 'true' : 'false')
    fsBtn.title = isFullscreen ? '退出全屏 (Esc)' : '全屏展开'
    fsBtn.replaceChildren(
      isFullscreen ? el('span', { text: '✕ 退出' }) : el('span', { text: '⛶ 全屏' }),
      el('span', { className: 'v5-btn-ext', text: isFullscreen ? '全屏' : '展开' }),
    )
  }
}

export function mountCanvasWindowActions({
  scope,
  rootEl,
  isFullscreen,
  isStandaloneMode,
  onToggleFullscreen,
  newTabUrl,
  returnUrl,
  fallbackTitle,
  activeView,
}) {
  if (!scope) return
  for (const stale of scope.querySelectorAll?.('.v5-canvas-window-actions') || []) stale.remove?.()

  const actionNodes = []
  if (isStandaloneMode) {
    actionNodes.push(el('a', {
      className: 'v5-canvas-action-btn v5-canvas-return-btn',
      href: returnUrl,
      text: '← 返回完整工作台',
      title: '返回完整协作工作台',
      dataset: { canvasAction: 'return-workroom' },
    }))
  } else {
    actionNodes.push(el('button', {
      type: 'button',
      className: `v5-canvas-action-btn v5-canvas-fullscreen-btn${isFullscreen ? ' is-active' : ''}`,
      title: isFullscreen ? '退出全屏 (Esc)' : '全屏展开',
      'aria-pressed': isFullscreen ? 'true' : 'false',
      dataset: { canvasAction: 'toggle-fullscreen' },
      on: { click: () => onToggleFullscreen?.() },
    }, isFullscreen ? el('span', { text: '✕ 退出' }) : el('span', { text: '⛶ 全屏' }), el('span', { className: 'v5-btn-ext', text: isFullscreen ? '全屏' : '展开' })))
    if (newTabUrl) {
      actionNodes.push(el('a', {
        className: 'v5-canvas-action-btn v5-canvas-newtab-btn',
        href: newTabUrl,
        target: '_blank',
        rel: 'noopener noreferrer',
        title: '在新标签页中独立预览此文档',
        dataset: { canvasAction: 'open-new-tab' },
      }, el('span', { text: '↗ 新' }), el('span', { className: 'v5-btn-ext', text: '标签' }), el('span', { text: '页' }), el('span', { className: 'v5-btn-ext', text: '打开' })))
    }
  }

  const actionGroup = el('div', { className: 'v5-canvas-window-actions', role: 'group', 'aria-label': '画布窗口操作' }, ...actionNodes)
  const host = scope.querySelector?.('.v5-vb-right') || scope.querySelector?.('.v5-a4-zb-r') || scope.querySelector?.('.v5-vdb-r')
  if (host) {
    host.appendChild(actionGroup)
  } else {
    for (const staleBar of scope.querySelectorAll?.('.v5-canvas-universal-bar') || []) staleBar.remove?.()
    const universalBar = el(
      'div',
      { className: 'v5-viewer-bar v5-canvas-universal-bar' },
      el('div', { className: 'v5-vb-left' }, el('span', { className: 'v5-vb-file', text: fallbackTitle || 'README.md' }), el('span', { className: 'v5-vb-meta', text: activeView === 'brief' ? '· 项目简报' : '· 预览视图' })),
      el('div', { className: 'v5-vb-right' }, actionGroup),
    )
    scope.replaceChildren(universalBar, ...(scope.childNodes || []))
  }
  syncCanvasFullscreenDom({ rootEl, scopeEl: scope, isFullscreen, isStandaloneMode })
}

export function attachCanvasExternalRefBanner(slotEl, file) {
  if (!slotEl || !file?.isExternalRef) return
  for (const stale of slotEl.querySelectorAll?.('.v5-canvas-ro-banner') || []) stale.remove?.()
  const banner = el('div', { className: 'v5-canvas-ro-banner', role: 'status', dataset: { testid: 'canvas-ro-banner' } },
    el('span', {
      className: 'v5-canvas-ro-left',
      text: file.stale
        ? `只读引用源已移除 · 原位置：${file.sourcePath || file.filename}`
        : `只读引用挂载 · 源位置：${file.sourcePath || file.filename}（零副本复制，当前工程不可覆盖源文件）`,
    }),
    el('span', { className: 'v5-canvas-ro-actions' },
      el('button', {
        type: 'button', className: 'v5-canvas-ro-btn', dataset: { testid: 'btn-canvas-ref-source' }, text: '查看源位置',
        on: { click: () => dispatchSafeWindowEvent('xuzhang:external-ref-action', { action: 'source-info', ref: file.externalRef || file }) },
      }),
      el('button', {
        type: 'button', className: 'v5-canvas-ro-btn', dataset: { testid: 'btn-canvas-ref-unmount' }, text: '移除引用',
        on: { click: () => dispatchSafeWindowEvent('xuzhang:external-ref-action', { action: 'unmount', ref: file.externalRef || file }) },
      }),
    ),
  )
  const bar = slotEl.querySelector?.('.v5-viewer-bar, .v5-a4-zoom-bar')
  if (bar && bar.parentNode) bar.after ? bar.after(banner) : bar.parentNode.insertBefore(banner, bar.nextSibling)
  else slotEl.prepend ? slotEl.prepend(banner) : slotEl.insertBefore?.(banner, slotEl.firstChild || null)
}

export function attachCanvasReplaceRefreshBanner(slotEl, { fileId, versionNum = 2, filename = '' } = {}) {
  if (!slotEl || !fileId) return
  for (const stale of slotEl.querySelectorAll?.('.v5-canvas-refresh-toast') || []) stale.remove?.()
  const banner = el('div', { className: 'v5-canvas-refresh-toast', role: 'status', dataset: { testid: 'canvas-refresh-toast' } },
    el('span', { className: 'v5-canvas-refresh-left', text: `✓ 「${filename || '当前文档'}」已更新至 v${versionNum}（历史版本已留存）` }),
    el('span', { className: 'v5-canvas-refresh-actions' },
      el('button', {
        type: 'button', className: 'v5-canvas-refresh-link', dataset: { testid: 'canvas-refresh-history-btn' }, text: '查看历史',
        on: { click: () => dispatchSafeWindowEvent('xuzhang:open-file-versions', { fileId }) },
      }),
      el('button', {
        type: 'button', className: 'v5-canvas-refresh-close', 'aria-label': '关闭提示', text: '×',
        on: { click: () => banner.remove?.() },
      }),
    ),
  )
  const bar = slotEl.querySelector?.('.v5-viewer-bar, .v5-a4-zoom-bar')
  if (bar && bar.parentNode) bar.after ? bar.after(banner) : bar.parentNode.insertBefore(banner, bar.nextSibling)
  else slotEl.prepend ? slotEl.prepend(banner) : slotEl.insertBefore?.(banner, slotEl.firstChild || null)
}
