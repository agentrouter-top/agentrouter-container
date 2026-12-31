// Cross-Space Unfinished Q&A Stepper Draft Persistence (`web/features/v5-stream/qa-draft-store.js`).
// Persists in-progress `qa_stepper` state (`currentIdx`, `layoutMode`, `answers`) per `(projectId, cardId)`
// in localStorage (`ar_v6_qa_drafts_v1`), with safe fallback & injectable storage for tests.

export const QA_DRAFT_STORAGE_KEY = 'ar_v6_qa_drafts_v1'
const MAX_STORED_DRAFTS = 60

const memoryFallbackMap = new Map()
const memoryFallbackStorage = {
  getItem: (k) => (memoryFallbackMap.has(k) ? memoryFallbackMap.get(k) : null),
  setItem: (k, v) => {
    memoryFallbackMap.set(k, String(v))
  },
  removeItem: (k) => {
    memoryFallbackMap.delete(k)
  },
}

function resolveStorage(storageOverride) {
  if (storageOverride !== undefined) return storageOverride
  try {
    if (typeof localStorage !== 'undefined' && localStorage) return localStorage
  } catch {
    // ignore restricted storage access
  }
  try {
    if (typeof window !== 'undefined' && window?.localStorage) return window.localStorage
  } catch {
    // ignore restricted storage access
  }
  return memoryFallbackStorage
}

export function makeQaDraftKey(projectId, cardId) {
  const cid = String(cardId || '').trim()
  if (!cid) return ''
  const pid = String(projectId || '_global').trim() || '_global'
  return `${pid}::${cid}`
}

function normalizeAnswersObject(rawAnswers) {
  const out = {}
  if (!rawAnswers) return out
  const entries =
    rawAnswers instanceof Map
      ? Array.from(rawAnswers.entries())
      : typeof rawAnswers === 'object'
        ? Object.entries(rawAnswers)
        : []
  for (const [fieldId, slot] of entries) {
    const id = String(fieldId || '').trim()
    if (!id || !slot || typeof slot !== 'object') continue
    const selectedValues = Array.isArray(slot.selectedValues) ? [...slot.selectedValues] : []
    const customText = typeof slot.customText === 'string' ? slot.customText : ''
    if (selectedValues.length > 0 || customText.length > 0) {
      out[id] = { selectedValues, customText }
    }
  }
  return out
}

function hasMeaningfulDraft(entry) {
  if (!entry || typeof entry !== 'object') return false
  if (Number(entry.currentIdx) > 0) return true
  if (entry.layoutMode === 'all') return true
  const ans = entry.answers && typeof entry.answers === 'object' ? entry.answers : {}
  for (const slot of Object.values(ans)) {
    if (!slot || typeof slot !== 'object') continue
    if (Array.isArray(slot.selectedValues) && slot.selectedValues.length > 0) return true
    if (typeof slot.customText === 'string' && slot.customText.trim().length > 0) return true
  }
  return false
}

function readEnvelope(storageOverride) {
  const store = resolveStorage(storageOverride)
  if (!store || typeof store.getItem !== 'function') return {}
  try {
    const raw = store.getItem(QA_DRAFT_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    const src = parsed && typeof parsed === 'object' ? parsed.entries || parsed : null
    if (!src || typeof src !== 'object') return {}
    const clean = {}
    for (const [k, v] of Object.entries(src)) {
      if (!k || !v || typeof v !== 'object') continue
      const normalized = {
        currentIdx: Math.max(0, Math.floor(Number(v.currentIdx) || 0)),
        layoutMode: v.layoutMode === 'all' ? 'all' : 'step',
        answers: normalizeAnswersObject(v.answers),
        updatedAt: Number.isFinite(Number(v.updatedAt)) ? Number(v.updatedAt) : 0,
      }
      if (hasMeaningfulDraft(normalized)) {
        clean[k] = normalized
      }
    }
    return clean
  } catch {
    return {}
  }
}

function writeEnvelope(entries, storageOverride, protectedKey = '') {
  const store = resolveStorage(storageOverride)
  if (!store || typeof store.setItem !== 'function') return false
  const sortedKeys = Object.keys(entries).sort(
    (a, b) => (entries[b]?.updatedAt || 0) - (entries[a]?.updatedAt || 0),
  )
  const pruned = {}
  for (let i = 0; i < Math.min(sortedKeys.length, MAX_STORED_DRAFTS); i += 1) {
    pruned[sortedKeys[i]] = entries[sortedKeys[i]]
  }
  if (Object.keys(pruned).length === 0) {
    try {
      if (typeof store.removeItem === 'function') store.removeItem(QA_DRAFT_STORAGE_KEY)
      else store.setItem(QA_DRAFT_STORAGE_KEY, JSON.stringify({ v: 1, entries: {} }))
      return true
    } catch {
      return false
    }
  }
  const evictOrder = Object.keys(pruned).reverse()
  while (true) {
    try {
      store.setItem(QA_DRAFT_STORAGE_KEY, JSON.stringify({ v: 1, entries: pruned }))
      return true
    } catch {
      const victim = evictOrder.find((k) => k !== protectedKey && k in pruned)
      if (!victim) return false
      delete pruned[victim]
    }
  }
}

export function loadQaDraft(projectId, cardId, storageOverride) {
  const key = makeQaDraftKey(projectId, cardId)
  if (!key) return null
  const entries = readEnvelope(storageOverride)
  const hit = entries[key]
  if (!hit) return null
  return {
    currentIdx: hit.currentIdx,
    layoutMode: hit.layoutMode,
    answers: normalizeAnswersObject(hit.answers),
    updatedAt: hit.updatedAt,
  }
}

export function saveQaDraft(projectId, cardId, stepState, storageOverride) {
  const key = makeQaDraftKey(projectId, cardId)
  if (!key) return false
  const entries = readEnvelope(storageOverride)
  const nextEntry = {
    currentIdx: Math.max(0, Math.floor(Number(stepState?.currentIdx) || 0)),
    layoutMode: stepState?.layoutMode === 'all' ? 'all' : 'step',
    answers: normalizeAnswersObject(stepState?.answers),
    updatedAt: Date.now(),
  }
  if (!hasMeaningfulDraft(nextEntry)) {
    if (key in entries) {
      delete entries[key]
      return writeEnvelope(entries, storageOverride)
    }
    return true
  }
  entries[key] = nextEntry
  return writeEnvelope(entries, storageOverride, key)
}

export function clearQaDraft(projectId, cardId, storageOverride) {
  const key = makeQaDraftKey(projectId, cardId)
  if (!key) return false
  const entries = readEnvelope(storageOverride)
  if (!(key in entries)) return true
  delete entries[key]
  return writeEnvelope(entries, storageOverride)
}

export function hasUnfinishedQaDraft(projectId, cardId, storageOverride) {
  return loadQaDraft(projectId, cardId, storageOverride) !== null
}

export function listUnfinishedQaDraftKeys(storageOverride) {
  return Object.keys(readEnvelope(storageOverride))
}
