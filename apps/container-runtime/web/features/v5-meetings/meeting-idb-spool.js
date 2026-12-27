// IndexedDB Local Spool-Before-Upload & Resilience Store (`xuzhang_meeting_spool_v1`).
// Commits sessions, audio chunks, and bookmarks locally before upload, pumps concurrency-2
// uploads with exponential backoff (1s->2s->5s->10s->30s) + instant `online` flush, frees
// local blobs on server ACK, and concatenates local PCM WAV rescue backups on demand.

export const MEETING_SPOOL_DB_NAME = 'xuzhang_meeting_spool_v1'
export const MEETING_SPOOL_DB_VERSION = 1
export const UPLOAD_BACKOFF_MS = Object.freeze([1000, 2000, 5000, 10_000, 30_000])
const MAX_UPLOAD_CONCURRENCY = 2

function createMemoryDriver() {
  const stores = { sessions: new Map(), chunks: new Map(), bookmarks: new Map() }
  return {
    isMemory: true,
    async put(s, k, v) { stores[s].set(k, { ...v }) },
    async get(s, k) { const v = stores[s].get(k); return v ? { ...v } : null },
    async del(s, k) { stores[s].delete(k) },
    async getAll(s) { return Array.from(stores[s].values()).map((v) => ({ ...v })) },
    async close() {},
  }
}

function openIndexedDbDriver(idbFactory) {
  if (!idbFactory || typeof idbFactory.open !== 'function') return Promise.resolve(createMemoryDriver())
  return new Promise((resolve) => {
    try {
      const req = idbFactory.open(MEETING_SPOOL_DB_NAME, MEETING_SPOOL_DB_VERSION)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains('sessions')) db.createObjectStore('sessions', { keyPath: 'sessionId' }).createIndex('byProject', 'projectId', { unique: false })
        if (!db.objectStoreNames.contains('chunks')) db.createObjectStore('chunks', { keyPath: 'chunkKey' }).createIndex('bySession', 'sessionId', { unique: false })
        if (!db.objectStoreNames.contains('bookmarks')) db.createObjectStore('bookmarks', { keyPath: 'bookmarkKey' }).createIndex('bySession', 'sessionId', { unique: false })
      }
      req.onsuccess = () => {
        const db = req.result
        const runTx = (storeName, mode, fn) => new Promise((res, rej) => {
          try {
            const tx = db.transaction(storeName, mode)
            const out = fn(tx.objectStore(storeName))
            tx.oncomplete = () => res(out?.result ?? out)
            tx.onerror = () => rej(tx.error || new Error('IndexedDB error'))
            tx.onabort = () => rej(tx.error || new Error('IndexedDB aborted'))
          } catch (err) { rej(err) }
        })
        resolve({
          isMemory: false,
          put: (s, _k, v) => runTx(s, 'readwrite', (st) => st.put(v)),
          get: (s, k) => runTx(s, 'readonly', (st) => st.get(k)).then((v) => v || null),
          del: (s, k) => runTx(s, 'readwrite', (st) => st.delete(k)),
          getAll: (s) => runTx(s, 'readonly', (st) => st.getAll()).then((a) => (Array.isArray(a) ? a : [])),
          close: () => { try { db.close() } catch { /* ignore */ } },
        })
      }
      req.onerror = () => resolve(createMemoryDriver())
      req.onblocked = () => resolve(createMemoryDriver())
    } catch { resolve(createMemoryDriver()) }
  })
}

const chunkKeyOf = (sid, seq) => `${sid}::${String(seq).padStart(6, '0')}`
const bmKeyOf = (sid, idem) => `${sid}::${idem}`

function writeAscii(view, offset, text) {
  for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i))
}

function extractPcmDataSlice(bytes) {
  if (!bytes || bytes.byteLength <= 44) return null
  if (String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== 'RIFF') return null
  if (String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]) !== 'WAVE') return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 12
  let sampleRate = 16_000
  let channels = 1
  while (offset + 8 <= bytes.byteLength) {
    const id = String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3])
    const size = view.getUint32(offset + 4, true)
    const bodyStart = offset + 8
    const bodyEnd = Math.min(bytes.byteLength, bodyStart + size)
    if (id === 'fmt ' && bodyEnd - bodyStart >= 16) {
      channels = view.getUint16(bodyStart + 2, true) || 1
      sampleRate = view.getUint32(bodyStart + 4, true) || 16_000
    } else if (id === 'data') {
      return { pcm: bytes.subarray(bodyStart, bodyEnd), sampleRate, channels }
    }
    offset = bodyStart + size + (size % 2)
  }
  return null
}

export async function concatWavBlobsForRescue(blobs) {
  const parts = []
  let totalBytes = 0
  let sampleRate = 16_000
  let channels = 1
  for (const item of blobs || []) {
    if (!item) continue
    const raw = item instanceof Uint8Array ? item : typeof item.arrayBuffer === 'function' ? new Uint8Array(await item.arrayBuffer()) : null
    const parsed = raw ? extractPcmDataSlice(raw) : null
    if (parsed && parsed.pcm.byteLength > 0) {
      sampleRate = parsed.sampleRate; channels = parsed.channels
      parts.push(parsed.pcm); totalBytes += parsed.pcm.byteLength
    }
  }
  if (totalBytes <= 0) return null
  const out = new ArrayBuffer(44 + totalBytes)
  const view = new DataView(out)
  writeAscii(view, 0, 'RIFF'); view.setUint32(4, 36 + totalBytes, true); writeAscii(view, 8, 'WAVE')
  writeAscii(view, 12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true)
  view.setUint16(22, channels, true); view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * channels * 2, true); view.setUint16(32, channels * 2, true)
  view.setUint16(34, 16, true); writeAscii(view, 36, 'data'); view.setUint32(40, totalBytes, true)
  const target = new Uint8Array(out)
  let pos = 44
  for (const part of parts) { target.set(part, pos); pos += part.byteLength }
  return new Blob([out], { type: 'audio/wav' })
}

export function createMeetingIdbSpool({
  win = null,
  indexedDB = undefined,
  uploadChunkFn = null,
  syncBookmarkFn = null,
  onSyncStateChange = null,
  onQuotaWarning = null,
  maxConcurrency = MAX_UPLOAD_CONCURRENCY,
  backoffMs = UPLOAD_BACKOFF_MS,
} = {}) {
  const w = win || (typeof window !== 'undefined' ? window : null)
  const idbFactory = indexedDB !== undefined ? indexedDB : w?.indexedDB || globalThis.indexedDB || null
  const concurrency = Math.max(1, Math.min(4, Number(maxConcurrency) || MAX_UPLOAD_CONCURRENCY))
  const delays = Array.isArray(backoffMs) && backoffMs.length > 0 ? backoffMs : UPLOAD_BACKOFF_MS

  let driverPromise = null
  let activeUploads = 0
  let retryTimer = null
  let destroyed = false
  let onlineBound = false
  const inFlightKeys = new Set()

  const getDriver = () => (driverPromise ||= openIndexedDbDriver(idbFactory))
  const isOnline = () => { const nav = w?.navigator || globalThis.navigator; return nav ? nav.onLine !== false : true }

  function handleOnline() {
    if (destroyed) return
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
    void emitSyncSummary()
    void pumpUploads(null, { ignoreBackoff: true })
    void syncPendingBookmarks(null)
  }
  function handleOffline() { if (!destroyed) void emitSyncSummary() }

  if (!onlineBound && w && typeof w.addEventListener === 'function') {
    w.addEventListener('online', handleOnline)
    w.addEventListener('offline', handleOffline)
    onlineBound = true
  }

  async function saveSessionMeta(meta) {
    if (!meta?.sessionId) return null
    const drv = await getDriver()
    const existing = await drv.get('sessions', meta.sessionId)
    const next = { ...(existing || {}), ...meta, updatedAt: Date.now() }
    await drv.put('sessions', meta.sessionId, next)
    return next
  }

  async function listSessionChunks(sessionId) {
    const all = await (await getDriver()).getAll('chunks')
    return all.filter((c) => c && c.sessionId === sessionId).sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0))
  }

  async function listSessionBookmarks(sessionId) {
    const all = await (await getDriver()).getAll('bookmarks')
    return all.filter((b) => b && (!sessionId || b.sessionId === sessionId)).sort((a, b) => Number(a.offsetMs || 0) - Number(b.offsetMs || 0))
  }

  async function emitSyncSummary(sessionId = null) {
    const all = await (await getDriver()).getAll('chunks')
    const relevant = sessionId ? all.filter((c) => c && c.sessionId === sessionId) : all.filter(Boolean)
    let pendingCount = 0; let uploadingCount = 0; let ackedCount = 0; let retryingCount = 0
    for (const c of relevant) {
      if (c.state === 'acked') ackedCount += 1
      else if (c.state === 'uploading') uploadingCount += 1
      else { pendingCount += 1; if (Number(c.attempts || 0) > 0) retryingCount += 1 }
    }
    const summary = { sessionId, online: isOnline(), pendingCount, uploadingCount, ackedCount, retryingCount, hasUnsynced: pendingCount > 0 || uploadingCount > 0 }
    onSyncStateChange?.(summary)
    return summary
  }

  async function spoolChunk({ projectId, sessionId, seq, blob, sha256, durationMs, offsetMs, peakRms, sampleRate = 16_000, channels = 1, mimeType = 'audio/wav', idempotencyKey }) {
    const drv = await getDriver()
    const chunkKey = chunkKeyOf(sessionId, seq)
    const record = {
      chunkKey, projectId, sessionId, seq, wavBlob: blob, byteLength: Number(blob?.size || 0), mimeType, sha256,
      durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
      offsetMs: Math.max(0, Math.round(Number(offsetMs) || 0)),
      peakRms: Number(peakRms || 0), sampleRate, channels,
      idempotencyKey: idempotencyKey || `mck_${sessionId}_${seq}_${String(sha256 || '').slice(0, 8)}`,
      state: 'pending', attempts: 0, nextRetryAt: 0, createdAt: Date.now(),
    }
    try { await drv.put('chunks', chunkKey, record) } catch (err) { onQuotaWarning?.(err); throw err }
    const prev = await drv.get('sessions', sessionId)
    await saveSessionMeta({ sessionId, projectId, nextSeq: Math.max(seq + 1, Number(prev?.nextSeq || 0)), totalOffsetMs: record.offsetMs + record.durationMs })
    void emitSyncSummary(sessionId)
    void pumpUploads(sessionId)
    return record
  }

  async function spoolBookmark({ projectId, sessionId, offsetMs, tag = 'highlight', note = '', idempotencyKey }) {
    const drv = await getDriver()
    const idem = idempotencyKey || `mbk_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    const bookmarkKey = bmKeyOf(sessionId, idem)
    const record = { bookmarkKey, projectId, sessionId, idempotencyKey: idem, offsetMs: Math.max(0, Math.round(Number(offsetMs) || 0)), tag, note, synced: false, createdAt: Date.now() }
    await drv.put('bookmarks', bookmarkKey, record)
    void syncPendingBookmarks(sessionId)
    return record
  }

  async function syncPendingBookmarks(sessionId) {
    if (destroyed || typeof syncBookmarkFn !== 'function' || !isOnline()) return 0
    const drv = await getDriver()
    let synced = 0
    for (const bm of await listSessionBookmarks(sessionId)) {
      if (!bm || bm.synced) continue
      try { await syncBookmarkFn(bm); await drv.put('bookmarks', bm.bookmarkKey, { ...bm, synced: true }); synced += 1 } catch { /* retry later */ }
    }
    return synced
  }

  async function uploadOne(record) {
    const drv = await getDriver()
    inFlightKeys.add(record.chunkKey); activeUploads += 1
    try {
      await drv.put('chunks', record.chunkKey, { ...record, state: 'uploading' })
      void emitSyncSummary(record.sessionId)
      await uploadChunkFn(record)
      await drv.put('chunks', record.chunkKey, { ...record, wavBlob: null, state: 'acked', ackedAt: Date.now() })
      void emitSyncSummary(record.sessionId)
    } catch (err) {
      const st = Number(err?.status || 0)
      const permanent4xx = st >= 400 && st < 500 && st !== 408 && st !== 429 && st !== 409
      const nextAttempts = Number(record.attempts || 0) + 1
      const baseDelay = delays[Math.min(nextAttempts - 1, delays.length - 1)]
      const jitter = Math.round(baseDelay * (0.85 + Math.random() * 0.3))
      await drv.put('chunks', record.chunkKey, {
        ...record, state: permanent4xx ? 'failed' : 'pending', attempts: nextAttempts,
        lastError: String(err?.message || '上传失败'), nextRetryAt: permanent4xx ? 0 : Date.now() + jitter,
      })
      void emitSyncSummary(record.sessionId)
    } finally {
      inFlightKeys.delete(record.chunkKey); activeUploads = Math.max(0, activeUploads - 1)
    }
  }

  async function pumpUploads(filterSessionId = null, { ignoreBackoff = false } = {}) {
    if (destroyed || typeof uploadChunkFn !== 'function') return
    if (!isOnline()) { void emitSyncSummary(filterSessionId); return }
    const all = await (await getDriver()).getAll('chunks')
    const now = Date.now()
    const candidates = all
      .filter((c) => c && (!filterSessionId || c.sessionId === filterSessionId) && (c.state === 'pending' || (c.state === 'uploading' && !inFlightKeys.has(c.chunkKey))) && c.wavBlob && !inFlightKeys.has(c.chunkKey))
      .sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0))
    let earliestFuture = Infinity
    for (const chunk of candidates) {
      if (activeUploads >= concurrency) break
      const nextAt = Number(chunk.nextRetryAt || 0)
      if (!ignoreBackoff && nextAt > now) { if (nextAt < earliestFuture) earliestFuture = nextAt; continue }
      void uploadOne(chunk).then(() => { if (!destroyed) void pumpUploads(filterSessionId) })
    }
    if (earliestFuture < Infinity && !destroyed) {
      if (retryTimer) clearTimeout(retryTimer)
      retryTimer = setTimeout(() => { retryTimer = null; void pumpUploads() }, Math.max(250, earliestFuture - Date.now()))
    }
  }

  async function requeueMissingSeqs(sessionId, missingSeqs) {
    const drv = await getDriver()
    const seqSet = new Set((missingSeqs || []).map((n) => Number(n)))
    let requeued = 0
    for (const c of await listSessionChunks(sessionId)) {
      if (c && seqSet.has(Number(c.seq)) && c.wavBlob) {
        await drv.put('chunks', c.chunkKey, { ...c, state: 'pending', nextRetryAt: 0 })
        requeued += 1
      }
    }
    return requeued
  }

  async function flushSession(sessionId, { timeoutMs = 45_000 } = {}) {
    await syncPendingBookmarks(sessionId)
    const drv = await getDriver()
    for (const c of await listSessionChunks(sessionId)) {
      if (c?.state === 'pending' && c.nextRetryAt > 0) await drv.put('chunks', c.chunkKey, { ...c, nextRetryAt: 0 })
    }
    const start = Date.now()
    while (!destroyed && Date.now() - start < timeoutMs) {
      await pumpUploads(sessionId)
      const cur = await listSessionChunks(sessionId)
      const pending = cur.filter((c) => c.state === 'pending' || c.state === 'uploading')
      if (pending.length === 0) {
        const failed = cur.filter((c) => c.state === 'failed')
        return { ok: failed.length === 0, pendingCount: 0, failedCount: failed.length, totalCount: cur.length }
      }
      if (!isOnline()) return { ok: false, offline: true, pendingCount: pending.length, failedCount: 0, totalCount: cur.length }
      await new Promise((r) => setTimeout(r, 120))
    }
    const after = await listSessionChunks(sessionId)
    const remaining = after.filter((c) => c.state === 'pending' || c.state === 'uploading').length
    return { ok: remaining === 0, pendingCount: remaining, failedCount: 0, totalCount: after.length }
  }

  async function listRecoverableSessions(projectId) {
    const drv = await getDriver()
    const [sessions, chunks] = await Promise.all([drv.getAll('sessions'), drv.getAll('chunks')])
    return sessions
      .filter((s) => s && (!projectId || s.projectId === projectId) && !['completed', 'handed_off', 'cancelled'].includes(s.status))
      .map((s) => {
        const sChunks = chunks.filter((c) => c && c.sessionId === s.sessionId)
        return { ...s, chunkCount: sChunks.length, unsyncedCount: sChunks.filter((c) => c.state !== 'acked').length, hasLocalBlobs: sChunks.some((c) => Boolean(c.wavBlob)) }
      })
      .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0))
  }

  async function exportRescueWav(sessionId) {
    const blobs = (await listSessionChunks(sessionId)).map((c) => c?.wavBlob).filter(Boolean)
    return blobs.length > 0 ? concatWavBlobsForRescue(blobs) : null
  }

  async function clearSession(sessionId) {
    if (!sessionId) return
    const drv = await getDriver()
    await drv.del('sessions', sessionId)
    for (const c of await listSessionChunks(sessionId)) await drv.del('chunks', c.chunkKey)
    for (const b of await listSessionBookmarks(sessionId)) await drv.del('bookmarks', b.bookmarkKey)
    void emitSyncSummary(null)
  }

  function destroy() {
    destroyed = true
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
    if (onlineBound && w && typeof w.removeEventListener === 'function') {
      w.removeEventListener('online', handleOnline)
      w.removeEventListener('offline', handleOffline)
      onlineBound = false
    }
  }

  return {
    saveSessionMeta, getSessionMeta: async (sid) => (sid ? (await getDriver()).get('sessions', sid) : null),
    listSessionChunks, listSessionBookmarks, spoolChunk, spoolBookmark, syncPendingBookmarks,
    pumpUploads, requeueMissingSeqs, flushSession, listRecoverableSessions, exportRescueWav, clearSession, emitSyncSummary, destroy,
  }
}
