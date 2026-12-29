// Zero-Loss Per-Project C3 Composer Draft Auto-Save Store (`web/features/v5-stream/c3-draft-store.js`).
// Silent 300ms debounced localStorage persistence, 32 KB UTF-8 cap per project, 20-project LRU,
// try/catch safe under blocked/full storage, and a calm porcelain whisper cue on restore.

import { createEl } from './dom-svg.js'

export const C3_DRAFT_STORAGE_KEY = 'xuzhang.v5.composerDrafts.v1'
export const C3_DRAFT_DEBOUNCE_MS = 300
export const C3_DRAFT_MAX_BYTES = 32 * 1024
export const C3_DRAFT_MAX_PROJECTS = 20
export const C3_DRAFT_RESTORED_CUE = '已恢复未发送草稿'
export const C3_DRAFT_WHISPER_MS = 2600

const textEncoder = typeof TextEncoder === 'function' ? new TextEncoder() : null

function utf8ByteLength(str) {
  if (textEncoder) return textEncoder.encode(str).byteLength
  let bytes = 0
  for (let i = 0; i < str.length; i += 1) {
    const c = str.charCodeAt(i)
    if (c < 0x80) bytes += 1
    else if (c < 0x800) bytes += 2
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) { bytes += 4; i += 1 }
    else bytes += 3
  }
  return bytes
}

export function truncateUtf8Bytes(raw, maxBytes = C3_DRAFT_MAX_BYTES) {
  const str = String(raw ?? '')
  if (maxBytes <= 0 || !str || utf8ByteLength(str) <= maxBytes) return maxBytes > 0 ? str : ''
  let lo = 0
  let hi = str.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (utf8ByteLength(str.slice(0, mid)) <= maxBytes) lo = mid
    else hi = mid - 1
  }
  if (lo > 0 && str.charCodeAt(lo - 1) >= 0xd800 && str.charCodeAt(lo - 1) <= 0xdbff) lo -= 1
  return str.slice(0, lo)
}

export function normalizeDraftKey(projectId, tone = 'project') {
  const pid = String(projectId || '').trim()
  if (!pid) return ''
  const t = String(tone || 'project').trim().toLowerCase()
  if (t === 'feedback') return ''
  return t === 'iteration' ? `${pid}:iteration` : pid
}

function readEnvelope(store) {
  if (!store || typeof store.getItem !== 'function') return {}
  try {
    const raw = store.getItem(C3_DRAFT_STORAGE_KEY)
    const src = raw ? JSON.parse(raw)?.entries : null
    if (!src || typeof src !== 'object') return {}
    const out = {}
    for (const [k, v] of Object.entries(src)) {
      if (k && typeof v?.text === 'string' && v.text.trim()) {
        out[k] = { text: v.text, updatedAt: Number.isFinite(Number(v.updatedAt)) ? Number(v.updatedAt) : 0 }
      }
    }
    return out
  } catch { return {} }
}

function writeEnvelope(store, entries, protectedKey = '') {
  if (!store || typeof store.setItem !== 'function') return false
  const sorted = Object.keys(entries).sort((a, b) => (entries[b]?.updatedAt || 0) - (entries[a]?.updatedAt || 0))
  const pruned = {}
  for (let i = 0; i < Math.min(sorted.length, C3_DRAFT_MAX_PROJECTS); i += 1) {
    pruned[sorted[i]] = entries[sorted[i]]
  }
  if (Object.keys(pruned).length === 0) {
    try {
      if (typeof store.removeItem === 'function') store.removeItem(C3_DRAFT_STORAGE_KEY)
      else store.setItem(C3_DRAFT_STORAGE_KEY, JSON.stringify({ v: 1, entries: {} }))
      return true
    } catch { return false }
  }
  const evictOrder = Object.keys(pruned).reverse()
  while (true) {
    try {
      store.setItem(C3_DRAFT_STORAGE_KEY, JSON.stringify({ v: 1, entries: pruned }))
      return true
    } catch {
      const victim = evictOrder.find((k) => k !== protectedKey && k in pruned)
      if (!victim) return false
      delete pruned[victim]
    }
  }
}

export function createC3DraftStore({
  resolveStorage, doc = null, win = null, nowFn = () => Date.now(),
  debounceMs = C3_DRAFT_DEBOUNCE_MS, whisperMs = C3_DRAFT_WHISPER_MS, onShowToast = null,
} = {}) {
  let pending = null
  let saveTimer = null
  let whisperEl = null
  let whisperTimer = null

  const clearSaveTimer = () => { if (saveTimer !== null) { clearTimeout(saveTimer); saveTimer = null } }

  function dismissWhisper() {
    if (whisperTimer !== null) { clearTimeout(whisperTimer); whisperTimer = null }
    if (!whisperEl) return
    whisperEl.classList.add('hidden')
    if (typeof whisperEl.remove === 'function') whisperEl.remove()
    else whisperEl.parentNode?.removeChild?.(whisperEl)
    whisperEl = null
  }

  function showRestoredWhisper(whisperHostEl) {
    dismissWhisper()
    if (!whisperHostEl || !doc) { onShowToast?.(C3_DRAFT_RESTORED_CUE, 'info', 2400); return }
    const toast = createEl(doc, 'div', 'v5-voice-toast is-info')
    toast.setAttribute('role', 'status')
    toast.setAttribute('aria-live', 'polite')
    toast.setAttribute('data-draft-whisper', 'restored')
    const left = createEl(doc, 'span', 'v5-voice-toast-l')
    const dot = createEl(doc, 'span', 'v5-voice-toast-dot')
    dot.setAttribute('aria-hidden', 'true')
    left.append(dot, createEl(doc, 'span', 'v5-voice-toast-msg', C3_DRAFT_RESTORED_CUE))
    const closeBtn = createEl(doc, 'button', 'v5-voice-toast-close', '×')
    closeBtn.type = 'button'
    closeBtn.setAttribute('aria-label', '关闭草稿恢复提示')
    closeBtn.addEventListener('click', () => dismissWhisper())
    toast.append(left, closeBtn)
    whisperHostEl.appendChild(toast)
    whisperEl = toast
    if (whisperMs > 0) whisperTimer = setTimeout(() => dismissWhisper(), whisperMs)
  }

  function commitNow(key, text) {
    const store = resolveStorage?.()
    const entries = readEnvelope(store)
    if (!String(text || '').trim()) {
      if (key in entries) { delete entries[key]; writeEnvelope(store, entries) }
      return
    }
    entries[key] = { text: truncateUtf8Bytes(String(text), C3_DRAFT_MAX_BYTES), updatedAt: Number(nowFn()) || Date.now() }
    writeEnvelope(store, entries, key)
  }

  function flush() {
    clearSaveTimer()
    if (!pending) return
    const { key, text } = pending
    pending = null
    commitNow(key, text)
  }

  function scheduleSave(projectId, text, tone = 'project') {
    const key = normalizeDraftKey(projectId, tone)
    if (!key) return
    dismissWhisper()
    const str = String(text ?? '')
    if (!str.trim()) {
      if (pending?.key === key) { clearSaveTimer(); pending = null }
      commitNow(key, '')
      return
    }
    if (pending && pending.key !== key) flush()
    pending = { key, text: str }
    clearSaveTimer()
    if (debounceMs <= 0) flush()
    else saveTimer = setTimeout(() => flush(), debounceMs)
  }

  function clear(projectId, tone = 'project') {
    const key = normalizeDraftKey(projectId, tone)
    if (!key) return
    dismissWhisper()
    if (pending?.key === key) { clearSaveTimer(); pending = null }
    commitNow(key, '')
  }

  function read(projectId, tone = 'project') {
    const key = normalizeDraftKey(projectId, tone)
    if (!key) return ''
    if (pending?.key === key) return truncateUtf8Bytes(pending.text, C3_DRAFT_MAX_BYTES)
    const text = readEnvelope(resolveStorage?.())[key]?.text
    return typeof text === 'string' && text.trim() ? text : ''
  }

  function matchesSaved(projectId, tone, value) {
    const saved = read(projectId, tone)
    return Boolean(saved && String(value ?? '') === saved)
  }

  function restoreIfEmpty({ projectId, tone = 'project', composer, disabled = false, legacyInputEl = null, onSynced = null }) {
    if (!composer || disabled || String(composer.getValue?.() || '').trim()) return false
    const draft = read(projectId, tone)
    if (!draft) return false
    composer.setValue(draft)
    if (legacyInputEl) legacyInputEl.value = draft
    onSynced?.(draft)
    showRestoredWhisper(composer.whisperHostEl || null)
    return true
  }

  const onVisChange = () => { if (doc?.hidden) flush() }
  const onPageFlush = () => flush()
  win?.addEventListener?.('pagehide', onPageFlush)
  win?.addEventListener?.('beforeunload', onPageFlush)
  doc?.addEventListener?.('visibilitychange', onVisChange)

  function destroy() {
    flush(); dismissWhisper()
    win?.removeEventListener?.('pagehide', onPageFlush)
    win?.removeEventListener?.('beforeunload', onPageFlush)
    doc?.removeEventListener?.('visibilitychange', onVisChange)
  }

  return { scheduleSave, flush, clear, read, matchesSaved, restoreIfEmpty, dismissWhisper, destroy }
}
