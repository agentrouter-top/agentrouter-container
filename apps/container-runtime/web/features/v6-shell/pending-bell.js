// Pending-Decision Bell State Resolver, Popover Builder & Card Jump Controller (`v6-shell/pending-bell.js`).
// Strictly tracks ONLY explicit open human decisions (interactive cards). Ordinary text, receipts,
// materials_landed, and running background tasks NEVER enter this bell.

import { listPendingDecisions } from '../../modules/api/projects-chat.js'
import { getChatProjectId, state } from '../../modules/state.js'
import { h, resolveDoc, resolveWin } from '../v5-shell/dom-utils.js'
import { hasUnfinishedQaDraft } from '../v5-stream/qa-draft-store.js'
import { v6Btn } from './icons.js'

const REFRESH_THROTTLE_MS = 4000

function deriveOpenCardsFromActiveEvents(s) {
  const events = Array.isArray(s?.events) ? s.events : []
  if (events.length === 0) return { openItems: [], closedCardIds: new Set() }

  const closedCardIds = new Set()
  for (const evt of events) {
    const p = evt?.payload && typeof evt.payload === 'object' ? evt.payload : evt
    if (!p) continue
    if (p.kind === 'card_response' && p.cardId) {
      closedCardIds.add(String(p.cardId))
    } else if (p.kind === 'card' && p.cardId && String(p.status || 'open') !== 'open') {
      closedCardIds.add(String(p.cardId))
    }
  }

  const projectId = getChatProjectId(s) || s?.activeProjectId || ''
  const projectTitle =
    String(s?.activeProject?.title || s?.chatProject?.title || '').trim() || '当前空间'
  const openItems = []
  const seen = new Set()
  for (const evt of events) {
    const p = evt?.payload && typeof evt.payload === 'object' ? evt.payload : evt
    if (!p || p.kind !== 'card' || !p.cardId) continue
    const cardId = String(p.cardId)
    if (closedCardIds.has(cardId) || seen.has(cardId)) continue
    seen.add(cardId)
    const card = p.card && typeof p.card === 'object' ? p.card : {}
    openItems.push({
      cardId,
      projectId: String(evt.projectId || projectId),
      projectTitle,
      cardType: String(card.type || '').trim(),
      title: String(card.title || '').trim() || '待确认事项',
      summary: String(card.summary || card.description || '').trim(),
      seq: Number(evt.seq) || 0,
      createdAt: String(evt.createdAt || ''),
    })
  }
  return { openItems, closedCardIds }
}

/**
 * Returns ONLY open interactive decision cards across spaces.
 * Uses `state.pendingDecisions` when populated, reconciled against locally responded/open cards in `state.events`.
 */
export function resolvePendingDecisions(s = state) {
  const { openItems: activeOpen, closedCardIds } = deriveOpenCardsFromActiveEvents(s)
  const serverList = Array.isArray(s?.pendingDecisions) ? s.pendingDecisions : null
  const activePid = getChatProjectId(s) || s?.activeProjectId || ''
  const merged = []
  const seen = new Set()

  if (serverList) {
    for (const item of serverList) {
      if (!item || !item.cardId) continue
      const cid = String(item.cardId)
      if (seen.has(cid)) continue
      if (activePid && String(item.projectId || '') === activePid && closedCardIds.has(cid)) {
        continue
      }
      seen.add(cid)
      merged.push(item)
    }
  }

  for (const localItem of activeOpen) {
    if (seen.has(localItem.cardId)) continue
    seen.add(localItem.cardId)
    merged.push(localItem)
  }
  return merged
}

function findCardNodeInDocument(doc, cardId) {
  const cid = String(cardId || '').trim()
  if (!doc || !cid) return null
  const host = doc.getElementById?.('v5-s2d-stream-mount') || doc.body || null
  if (!host || typeof host.querySelector !== 'function') return null
  const direct = host.querySelector(`[data-card-id="${cid}"]`)
  if (direct) return direct
  const all = typeof host.querySelectorAll === 'function' ? host.querySelectorAll('[data-card-id]') : []
  return all.find((el) => el?.dataset?.cardId === cid || el?.getAttribute?.('data-card-id') === cid) || null
}

export function focusDecisionCardInStream(doc, cardId) {
  const cardEl = findCardNodeInDocument(doc, cardId)
  if (!cardEl) return false
  if (typeof cardEl.scrollIntoView === 'function') {
    try {
      cardEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
    } catch {
      cardEl.scrollIntoView()
    }
  }
  cardEl.classList?.remove?.('is-pending-focus-flash')
  void cardEl.offsetHeight
  cardEl.classList?.add?.('is-pending-focus-flash')
  const focusable = cardEl.querySelector?.('button, input, textarea') || null
  if (focusable && !focusable.disabled && typeof focusable.focus === 'function') {
    focusable.focus()
  }
  return true
}

export function buildPendingPopoverNodes({
  doc,
  items = [],
  loading = false,
  storageOverride = undefined,
  onSelectDecision = null,
}) {
  const d = resolveDoc(doc)
  if (!d) return []
  const list = Array.isArray(items) ? items : []
  const isInitialLoading = Boolean(loading) && list.length === 0
  const nodes = [
    h('div', { class: 'v6-popover-head' }, [
      h('h3', { class: 'v6-popover-title', text: '待你确认' }, [], d),
      h('p', {
        class: 'v6-popover-sub',
        text: isInitialLoading
          ? '正在获取待确认事项…'
          : list.length
            ? `共 ${list.length} 项待确认决策`
            : '当前没有待你拍板的事项',
      }, [], d),
    ], d),
  ]

  if (list.length === 0) {
    nodes.push(
      h('div', {
        class: 'v6-pending-empty',
        ...(isInitialLoading ? { dataset: { pendingLoading: 'true' } } : {}),
        text: isInitialLoading
          ? '正在同步跨空间待确认决策…'
          : '一切已就绪，需要你确认时会在这里提醒。',
      }, [], d),
    )
    return nodes
  }

  for (const item of list) {
    const hasDraft = hasUnfinishedQaDraft(item.projectId, item.cardId, storageOverride)
    const topKids = [
      h('span', { class: 'v6-pending-space', text: item.projectTitle || '当前空间' }, [], d),
    ]
    if (hasDraft) {
      topKids.push(h('span', { class: 'v6-pending-draft-badge', text: '草稿未提交' }, [], d))
    }
    const cardKids = [
      h('div', { class: 'v6-pending-top' }, topKids, d),
      h('div', { class: 'v6-pending-title', text: item.title || '待确认事项' }, [], d),
    ]
    if (item.summary) {
      const cleanSum = String(item.summary).replace(/\s+/g, ' ').trim()
      const shortSum = cleanSum.length > 72 ? `${cleanSum.slice(0, 71)}…` : cleanSum
      cardKids.push(h('div', { class: 'v6-pending-summary', text: shortSum }, [], d))
    }
    nodes.push(
      v6Btn({
        class: 'v6-popover-item v6-pending-item',
        dataset: { pendingCardId: item.cardId, pendingProjectId: item.projectId || '' },
        on: { click: () => onSelectDecision?.(item) },
      }, [h('div', { class: 'v6-pending-body' }, cardKids, d)], d),
    )
  }
  return nodes
}

export function createPendingBellController({
  doc = null,
  win = null,
  fetchPendingFn = null,
  allowDefaultFetch = typeof window !== 'undefined' && typeof fetch === 'function',
  onSelectProject = null,
  onSetChatView = null,
  onSync = null,
  autoFetch = false,
} = {}) {
  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)
  let lastFetchedAt = 0
  let inflight = null

  async function refresh({ force = false } = {}) {
    const fn = fetchPendingFn || (allowDefaultFetch && typeof fetch === 'function' ? listPendingDecisions : null)
    if (typeof fn !== 'function') return null
    const now = Date.now()
    if (!force && inflight) return inflight
    if (!force && state.pendingDecisions !== null && now - lastFetchedAt < REFRESH_THROTTLE_MS) return null
    lastFetchedAt = now
    let req = null
    req = new Promise((resolve) => resolve(fn()))
      .then((res) => {
        if (res && Array.isArray(res.items)) {
          state.pendingDecisions = res.items
        }
        return res
      })
      .catch(() => null)
      .finally(() => {
        if (inflight === req) inflight = null
        onSync?.()
      })
    inflight = req
    return req
  }

  async function jumpToDecision(item) {
    if (!item || !item.cardId) return false
    onSetChatView?.()
    const currentPid = getChatProjectId(state) || state.activeProjectId || ''
    if (item.projectId && item.projectId !== currentPid && typeof onSelectProject === 'function') {
      await onSelectProject(item.projectId)
    }
    const d = getDoc()
    if (focusDecisionCardInStream(d, item.cardId)) return true
    await Promise.resolve()
    return focusDecisionCardInStream(d, item.cardId)
  }

  const onDraftChange = () => onSync?.()
  function mount() {
    getWin()?.addEventListener?.('ar:qa-draft-change', onDraftChange)
    if (autoFetch) void refresh({ force: true })
  }

  function destroy() {
    getWin()?.removeEventListener?.('ar:qa-draft-change', onDraftChange)
  }

  return { mount, destroy, refresh, jumpToDecision, isLoading: () => Boolean(inflight) }
}
