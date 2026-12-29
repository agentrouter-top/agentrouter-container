// V5 localStorage queued-message persistence, dual-space/tab/rating mutators & cross-project notifications.

import { getChatProjectId } from './project-slice.js'
import {
  state,
  V5_QUEUED_MESSAGES_STORAGE_KEY,
  V5_VALID_LEFT_TABS,
  V5_VALID_RATING_STATES,
  V5_VALID_SPACES,
} from './store.js'

function resolveBrowserStorage(storageOverride) {
  if (storageOverride !== undefined) return storageOverride
  try {
    return typeof globalThis !== 'undefined' && globalThis.localStorage
      ? globalThis.localStorage
      : null
  } catch {
    return null
  }
}

function sanitizeQueuedMessageEntry(raw) {
  if (!raw || typeof raw !== 'object') return null
  const body = String(raw.body ?? '').trim()
  if (!body) return null
  const id =
    String(raw.id || '').trim() ||
    `q_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  const projectId = raw.projectId ? String(raw.projectId).trim() : null
  const createdAt =
    typeof raw.createdAt === 'string' && raw.createdAt
      ? raw.createdAt
      : new Date().toISOString()
  const attachments = Array.isArray(raw.attachments)
    ? raw.attachments
        .filter((a) => a && typeof a === 'object')
        .map((a) => ({
          ...(a.id ? { id: String(a.id) } : {}),
          ...(a.filename ? { filename: String(a.filename) } : {}),
          ...(a.bytes !== undefined ? { bytes: Math.max(0, Number(a.bytes) || 0) } : {}),
        }))
    : []
  const quote =
    raw.quote && typeof raw.quote === 'object'
      ? {
          ...(raw.quote.fileId ? { fileId: String(raw.quote.fileId) } : {}),
          ...(raw.quote.filename ? { filename: String(raw.quote.filename) } : {}),
          ...(raw.quote.sectionTitle ? { sectionTitle: String(raw.quote.sectionTitle) } : {}),
          ...(raw.quote.selectedText ? { selectedText: String(raw.quote.selectedText) } : {}),
          ...(raw.quote.spaceScope ? { spaceScope: String(raw.quote.spaceScope) } : {}),
        }
      : null
  return {
    id,
    projectId,
    body,
    attachments,
    quote,
    createdAt,
  }
}

export function loadQueuedMessages(projectId = null, storageOverride = undefined) {
  const storage = resolveBrowserStorage(storageOverride)
  if (!storage || typeof storage.getItem !== 'function') return []
  try {
    const raw = storage.getItem(V5_QUEUED_MESSAGES_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const items = parsed.map(sanitizeQueuedMessageEntry).filter(Boolean).slice(0, 50)
    if (projectId) {
      return items.filter((item) => !item.projectId || item.projectId === projectId)
    }
    return items
  } catch {
    return []
  }
}

export function persistQueuedMessages(messages = state.queuedMessages, storageOverride = undefined) {
  const storage = resolveBrowserStorage(storageOverride)
  const clean = (Array.isArray(messages) ? messages : [])
    .map(sanitizeQueuedMessageEntry)
    .filter(Boolean)
    .slice(0, 50)
  if (!storage || typeof storage.setItem !== 'function') return clean
  try {
    if (clean.length === 0 && typeof storage.removeItem === 'function') {
      storage.removeItem(V5_QUEUED_MESSAGES_STORAGE_KEY)
    } else {
      storage.setItem(V5_QUEUED_MESSAGES_STORAGE_KEY, JSON.stringify(clean))
    }
  } catch {
    // Ignore private-mode / quota errors gracefully
  }
  return clean
}

export function hydrateQueuedMessages(storageOverride = undefined, s = state) {
  const loaded = loadQueuedMessages(null, storageOverride)
  s.queuedMessages = loaded
  return loaded
}

export function getQueuedMessagesForProject(
  projectId = getChatProjectId(state),
  list = state.queuedMessages,
) {
  const items = Array.isArray(list) ? list : []
  if (!projectId) return items
  return items.filter((item) => !item?.projectId || item.projectId === projectId)
}

export function enqueueQueuedMessage(entry, storageOverride = undefined, s = state) {
  const normalized = sanitizeQueuedMessageEntry({
    projectId: getChatProjectId(s),
    ...entry,
  })
  if (!normalized) return null
  const current = Array.isArray(s.queuedMessages) ? s.queuedMessages : []
  const next = [...current.filter((item) => item.id !== normalized.id), normalized].slice(-50)
  s.queuedMessages = persistQueuedMessages(next, storageOverride)
  return normalized
}

export function updateQueuedMessage(id, patch = {}, storageOverride = undefined, s = state) {
  if (!id || !Array.isArray(s.queuedMessages)) return null
  let updated = null
  const next = []
  for (const item of s.queuedMessages) {
    if (item && item.id === id) {
      const candidate = sanitizeQueuedMessageEntry({ ...item, ...patch, id: item.id })
      if (candidate) {
        updated = candidate
        next.push(candidate)
      }
    } else if (item) {
      next.push(item)
    }
  }
  s.queuedMessages = persistQueuedMessages(next, storageOverride)
  return updated
}

export function removeQueuedMessage(id, storageOverride = undefined, s = state) {
  if (!id || !Array.isArray(s.queuedMessages)) return null
  let removed = null
  const next = []
  for (const item of s.queuedMessages) {
    if (item && item.id === id) {
      removed = item
    } else if (item) {
      next.push(item)
    }
  }
  s.queuedMessages = persistQueuedMessages(next, storageOverride)
  return removed
}

export function clearQueuedMessages(projectId = null, storageOverride = undefined, s = state) {
  const current = Array.isArray(s.queuedMessages) ? s.queuedMessages : []
  const next = projectId
    ? current.filter((item) => item && item.projectId && item.projectId !== projectId)
    : []
  s.queuedMessages = persistQueuedMessages(next, storageOverride)
  return s.queuedMessages
}

export function setActiveSpace(space, s = state) {
  if (!V5_VALID_SPACES.has(space)) return s.activeSpace
  s.activeSpace = space
  return s.activeSpace
}

export function setActiveLeftTab(tab, s = state) {
  if (!V5_VALID_LEFT_TABS.has(tab)) return s.activeLeftTab
  s.activeLeftTab = tab
  return s.activeLeftTab
}

export function setInlineRatingState(nextState, { score, trigger } = {}, s = state) {
  if (!V5_VALID_RATING_STATES.has(nextState)) return s.inlineRatingState
  s.inlineRatingState = nextState
  if (score !== undefined) {
    const n = Number(score)
    s.inlineRatingScore = Number.isInteger(n) && n >= 1 && n <= 5 ? n : null
  } else if (nextState === 'hidden' || nextState === 'ask') {
    s.inlineRatingScore = null
  }
  if (trigger !== undefined) {
    s.inlineRatingTrigger = trigger || null
  } else if (nextState === 'hidden') {
    s.inlineRatingTrigger = null
  }
  return s.inlineRatingState
}

export function pushCrossProjectNotification(notif, s = state) {
  if (!notif || typeof notif !== 'object' || !notif.projectId) return null
  if (!Array.isArray(s.crossProjectNotifications)) {
    s.crossProjectNotifications = []
  }
  const item = {
    id:
      String(notif.id || '').trim() ||
      `cpn_${notif.projectId}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    projectId: String(notif.projectId),
    projectTitle: String(notif.projectTitle || '后台工程'),
    summary: String(notif.summary || '后台任务已完成'),
    targetView: notif.targetView ? String(notif.targetView) : 'brief',
    targetFileId: notif.targetFileId ? String(notif.targetFileId) : null,
    kind: notif.kind ? String(notif.kind) : 'completed',
    createdAt:
      typeof notif.createdAt === 'string' && notif.createdAt
        ? notif.createdAt
        : new Date().toISOString(),
    read: Boolean(notif.read),
  }
  const filtered = s.crossProjectNotifications.filter((n) => n && n.id !== item.id)
  s.crossProjectNotifications = [item, ...filtered].slice(0, 40)
  return item
}

export function markCrossProjectNotificationRead(id, s = state) {
  if (!id || !Array.isArray(s.crossProjectNotifications)) return
  for (const item of s.crossProjectNotifications) {
    if (item && item.id === id) item.read = true
  }
}

export function markAllCrossProjectNotificationsRead(s = state) {
  if (!Array.isArray(s.crossProjectNotifications)) return
  for (const item of s.crossProjectNotifications) {
    if (item) item.read = true
  }
}
