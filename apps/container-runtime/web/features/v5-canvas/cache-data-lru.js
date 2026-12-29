// Shared Byte / Text / Parsed-Workbook LRU Cache + Idle-Only Hover-Intent Prefetch Coordinator.
// Preserves exact ArrayBuffer vs TypedArray view types across cache hits via isolated cloning.

export const DEFAULT_DATA_CACHE_MAX_BYTES = 48 * 1024 * 1024
export const DEFAULT_DATA_CACHE_MAX_ENTRIES = 16
export const PREFETCH_MAX_FILE_BYTES = 2 * 1024 * 1024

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

export function cloneBufferSafely(value) {
  if (value instanceof ArrayBuffer) {
    return value.byteLength === 0 ? new ArrayBuffer(0) : value.slice(0)
  }
  if (ArrayBuffer.isView(value)) {
    const clonedBuf = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
    if (value instanceof DataView) return new DataView(clonedBuf)
    const Ctor = value.constructor
    if (typeof Ctor === 'function') return new Ctor(clonedBuf)
    return new Uint8Array(clonedBuf)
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

export function createHoverPrefetchCoordinator({ dataCache, isBusy = () => false } = {}) {
  let inFlight = null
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
