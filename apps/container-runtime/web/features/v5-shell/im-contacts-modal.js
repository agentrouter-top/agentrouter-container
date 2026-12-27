// XuZhang (序章) V5 Minimal 3-Second Anti-Embarrassment Owner Contacts & Alias Drawer.
// Pure solid porcelain modal (480px, max-height 85vh, responsive to 390px with 0px overflow),
// Esc dismissal, safe DOM builders only, inline two-tap confirmations, zero jargon.

import { state } from '../../modules/state.js'
import { clearEl, createCloseSvg, h, resolveDoc, resolveWin } from './dom-utils.js'
import {
  IM_CONTACTS_COPY,
  computePendingInboundCount,
  createContactsGlyphSvg,
  renderCollabSection,
  renderContactRow,
  renderOwnerCardSection,
  renderPendingRequestsSection,
} from './im-contacts-view.js'

const CONTACTS_URL = '/api/container/v1/im/contacts'
const RESET_OWNER_URL = '/api/container/v1/im/reset-owner-defaults'
const MY_CARD_URL = '/api/container/v1/im/my-card'
const FRIEND_REQUESTS_URL = '/api/container/v1/im/friend-requests'

function mapGeneralError(status, code = '') {
  const c = String(code || '').toLowerCase()
  if (status === 403 && c.includes('guest')) return IM_CONTACTS_COPY.guestCardNotice
  if (status === 401 || status === 403) return '请先登录正式账号后再试'
  if (status === 429) return '操作过于频繁，请稍后再试'
  return '暂时无法完成操作，请稍后重试'
}

function mapFriendRequestError(status, code = '') {
  const c = String(code || '').toLowerCase()
  if (status === 403 && c.includes('guest')) return '登录正式账号后即可添加跨助手好友'
  if (status === 403 && (c.includes('limit') || c.includes('entitlement') || c.includes('quota'))) {
    return '已达到当前账号的协作助手连接上限'
  }
  if (status === 403) return '暂时无法向对方发送好友申请'
  if (status === 429) return '发送申请过于频繁，请稍后再试'
  if (status === 409) return '已与对方建立连接或正在等待对方同意'
  if (status === 400) {
    if (c.includes('expired')) return '该名片码已过期，请让对方重新复制最新的名片码'
    if (c.includes('self')) return '不能向自己的助手发送好友申请'
    return '名片码格式无效或已过期，请核对后重试'
  }
  return '暂时无法发送好友申请，请稍后重试'
}

async function copyTextSafely(text, win, doc) {
  const clip = win?.navigator?.clipboard || (typeof navigator !== 'undefined' ? navigator.clipboard : null)
  if (clip && typeof clip.writeText === 'function') {
    try { await clip.writeText(text); return true } catch { /* fallback below */ }
  }
  if (doc?.body && typeof doc.createElement === 'function' && typeof doc.execCommand === 'function') {
    const ta = doc.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'; ta.style.opacity = '0'; ta.style.pointerEvents = 'none'
    doc.body.appendChild(ta)
    try { ta.select?.(); return Boolean(doc.execCommand('copy')) } catch { return false } finally { ta.remove?.() }
  }
  return false
}

export function createImContactsModalController({
  doc = null,
  win = null,
  fetchImpl = null,
  onShowToast = null,
  onPendingCountChange = null,
  onStateChange = null,
  onOpenIdentityDialog = null,
  onRequestHostClose = null,
} = {}) {
  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)

  async function requestJson(url, opts = {}) {
    const fn = typeof fetchImpl === 'function' ? fetchImpl
      : typeof getWin()?.fetch === 'function' ? (...a) => getWin().fetch(...a)
      : typeof fetch === 'function' ? (...a) => fetch(...a) : null
    if (!fn) { const e = new Error('网络暂不可用'); e.status = 0; throw e }
    const res = await fn(url, { credentials: 'same-origin', cache: 'no-store', ...opts })
    let data = null
    try { data = await res.json() } catch { data = null }
    if (!res || !res.ok) {
      const code = data?.error?.code || (typeof data?.error === 'string' ? data.error : '')
      const err = new Error(mapGeneralError(res?.status, code))
      err.status = res?.status || 0
      err.code = code
      throw err
    }
    return data
  }

  let openState = false, embeddedMode = false, viewMode = 'loading', contacts = [], ownerSelfContacts = [], agentSelfContact = null
  let pendingInboundCount = 0, loadedSubject = '', busyAction = '', inlineError = '', resetConfirmed = false
  let editingId = '', editDraft = {}, unfriendConfirmId = '', failedAvatarIds = new Set()
  let cachedCard = '', cachedCardSubject = '', cardCopied = false, cardFeedback = '', cardFeedbackTone = '', cardNeedsLogin = false
  let cardInputDraft = '', greetingDraft = '', reqFeedback = '', reqFeedbackTone = ''
  let activeGeneration = 0, resetBadgeTimer = null, copyBadgeTimer = null
  let overlayEl = null, bodyEl = null

  function requestCloseHost() {
    if (embeddedMode && typeof onRequestHostClose === 'function') {
      onRequestHostClose()
      return
    }
    close()
  }

  function getOwnerAliasSummary() {
    let alias = ''
    let vibe = ''
    for (const c of ownerSelfContacts) {
      if (!c) continue
      if (!alias && String(c.alias || '').trim()) alias = String(c.alias).trim()
      if (!vibe && String(c.vibeNotes || '').trim()) vibe = String(c.vibeNotes).trim()
    }
    return { alias, vibe, isCustomized: Boolean(alias || vibe) }
  }

  function clearCachedCard() {
    cachedCard = ''
    cachedCardSubject = ''
  }

  function clearTimers() {
    if (resetBadgeTimer) { clearTimeout(resetBadgeTimer); resetBadgeTimer = null }
    if (copyBadgeTimer) { clearTimeout(copyBadgeTimer); copyBadgeTimer = null }
  }

  function applyContactsPayload(data) {
    const list = Array.isArray(data?.contacts) ? data.contacts.filter(Boolean) : []
    contacts = list
    ownerSelfContacts = Array.isArray(data?.ownerSelfContacts) && data.ownerSelfContacts.length > 0
      ? data.ownerSelfContacts.filter(Boolean)
      : list.filter((c) => c.isOwnerSelf && !c.isAgentSelf)
    agentSelfContact = data?.agentSelfContact || data?.agentSelfProfile || list.find((c) => c.isAgentSelf) || null
    pendingInboundCount = computePendingInboundCount(list, data?.pendingInboundCount)
    onPendingCountChange?.(pendingInboundCount)
    onStateChange?.({
      pendingInboundCount,
      ownerAlias: getOwnerAliasSummary(),
      contactCount: list.length,
    })
  }

  function upsertLocalContact(updated) {
    if (!updated?.id) return
    const next = contacts.slice()
    const idx = next.findIndex((c) => c.id === updated.id)
    if (idx >= 0) next[idx] = updated
    else next.push(updated)
    applyContactsPayload({ contacts: next })
  }

  function handleEscape() {
    if (!openState) return false
    if (editingId) { editingId = ''; editDraft = {}; render(); return true }
    if (unfriendConfirmId) { unfriendConfirmId = ''; render(); return true }
    return false
  }

  function handleKeydownCapture(e) {
    if (!openState || embeddedMode || !e || e.key !== 'Escape' || e.defaultPrevented) return
    e.preventDefault?.(); e.stopPropagation?.(); e.stopImmediatePropagation?.()
    if (handleEscape()) return
    close()
  }

  function ensureMounted() {
    const d = getDoc()
    if (!d?.body) return false
    if (overlayEl && overlayEl.parentNode === d.body) return true
    bodyEl = h('div', { id: 'v5-imc-body', class: 'v5-imc-body' }, [], d)
    const modalEl = h('section', {
      id: 'v5-imc-modal', class: 'v5-imc-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': IM_CONTACTS_COPY.title,
      on: { click: (e) => e?.stopPropagation?.() },
    }, [
      h('header', { class: 'v5-imc-head' }, [
        h('div', { class: 'v5-imc-head-left' }, [
          createContactsGlyphSvg('v5-imc-brand-ico', d),
          h('h2', { class: 'v5-imc-title', text: IM_CONTACTS_COPY.title }, [], d),
        ], d),
        h('button', {
          id: 'v5-imc-close-btn', type: 'button', class: 'v5-imc-close', 'aria-label': '关闭通讯录与称呼备注', title: '关闭 (Esc)',
          on: { click: () => close() },
        }, [createCloseSvg('v5-imc-close-ico', d)], d),
      ], d),
      bodyEl,
      h('footer', { class: 'v5-imc-foot', text: IM_CONTACTS_COPY.footer }, [], d),
    ], d)
    overlayEl = h('div', { id: 'v5-imc-overlay', class: 'v5-imc-overlay', on: { click: () => close() } }, [modalEl], d)
    d.body.appendChild(overlayEl)
    getWin()?.addEventListener?.('keydown', handleKeydownCapture, true)
    d.addEventListener?.('keydown', handleKeydownCapture, true)
    return true
  }

  function collectOrderedRows() {
    const rows = []
    const seen = new Set()
    const pushIfNew = (c) => { if (c?.id && !seen.has(c.id)) { seen.add(c.id); rows.push(c) } }
    pushIfNew(agentSelfContact)
    for (const c of ownerSelfContacts) pushIfNew(c)
    for (const c of contacts) {
      if (c && !(c.friendshipStatus === 'pending_inbound' && !c.blocked) && c.friendshipStatus !== 'rejected') pushIfNew(c)
    }
    return rows
  }

  function render() {
    const d = getDoc()
    if (!d || !bodyEl || !openState) return
    clearEl(bodyEl)
    bodyEl.dataset.imcView = viewMode
    if (viewMode === 'loading') {
      bodyEl.appendChild(h('div', { id: 'v5-imc-loading', class: 'v5-imc-notice' }, [
        h('p', { class: 'v5-imc-notice-sub', text: IM_CONTACTS_COPY.loadingText }, [], d),
      ], d))
      return
    }
    if (viewMode === 'unauthenticated') {
      bodyEl.appendChild(h('div', { id: 'v5-imc-unauth', class: 'v5-imc-notice' }, [
        h('p', { class: 'v5-imc-notice-title', text: IM_CONTACTS_COPY.unauthTitle }, [], d),
        h('p', { class: 'v5-imc-notice-sub', text: IM_CONTACTS_COPY.unauthSub }, [], d),
        typeof onOpenIdentityDialog === 'function'
          ? h('button', {
              id: 'v5-imc-login-btn', type: 'button', class: 'v5-imc-btn-primary', text: '登录账号',
              on: { click: () => { requestCloseHost(); onOpenIdentityDialog('login') } },
            }, [], d)
          : null,
      ], d))
      return
    }

    bodyEl.appendChild(renderOwnerCardSection(d, {
      ownerSelfContacts, busyAction, resetConfirmed, onReset: () => void handleResetOwnerDefaults(),
    }))
    if (inlineError) bodyEl.appendChild(h('p', { id: 'v5-imc-inline-err', class: 'v5-imc-inline-err', text: inlineError }, [], d))

    const pendingInbound = contacts.filter((c) => c && c.friendshipStatus === 'pending_inbound' && !c.blocked)
    const pendingSec = renderPendingRequestsSection(d, {
      pendingInbound, busyAction, onRespond: (contact, action) => void handleFriendRespond(contact, action),
    })
    if (pendingSec) bodyEl.appendChild(pendingSec)

    const orderedRows = collectOrderedRows()
    const rowCtx = {
      editingId, editDraft, unfriendConfirmId, busyAction, failedAvatarIds,
      onAvatarError: (id) => { failedAvatarIds.add(id) },
      onStartEdit: (c) => {
        unfriendConfirmId = ''; inlineError = ''; editingId = c.id
        editDraft = { displayName: c.displayName || '', alias: c.alias || '', relationshipLabel: c.relationshipLabel || '', vibeNotes: c.vibeNotes || '' }
        render()
      },
      onDraftChange: (field, val) => { editDraft[field] = val },
      onCancelEdit: () => { editingId = ''; editDraft = {}; render() },
      onSaveEdit: (c) => void handleSaveEdit(c),
      onToggleMute: (c) => void handlePatchContact(c, { muted: !c.muted }, 'mute'),
      onToggleBlock: (c) => void handlePatchContact(c, { blocked: !c.blocked }, 'block'),
      onAskUnfriend: (c) => { editingId = ''; unfriendConfirmId = c.id; inlineError = ''; render() },
      onCancelUnfriend: () => { unfriendConfirmId = ''; render() },
      onConfirmUnfriend: (c) => void handleFriendRespond(c, 'unfriend'),
    }

    bodyEl.appendChild(h('section', { id: 'v5-imc-contacts-section', class: 'v5-imc-section' }, [
      h('div', { class: 'v5-imc-sec-head' }, [h('h3', { class: 'v5-imc-sec-title', text: IM_CONTACTS_COPY.listTitle }, [], d)], d),
      orderedRows.length === 0
        ? h('p', { class: 'v5-imc-empty', text: IM_CONTACTS_COPY.listEmpty }, [], d)
        : h('div', { id: 'v5-imc-contacts-list', class: 'v5-imc-list' }, orderedRows.map((c) => renderContactRow(d, c, rowCtx)), d),
    ], d))

    bodyEl.appendChild(renderCollabSection(d, {
      busyAction, cardCopied, cardFeedback, cardFeedbackTone, cardNeedsLogin,
      cardInputDraft, greetingDraft, reqFeedback, reqFeedbackTone,
      onCopyMyCard: () => void handleCopyMyCard(),
      onCardInputChange: (v) => { cardInputDraft = v },
      onGreetingChange: (v) => { greetingDraft = v },
      onSendFriendRequest: () => void handleSendFriendRequest(),
      onOpenIdentityDialog: typeof onOpenIdentityDialog === 'function' ? (mode) => { requestCloseHost(); onOpenIdentityDialog(mode) } : null,
    }))
    if (embeddedMode) {
      bodyEl.appendChild(h('p', { class: 'v5-sc-embed-foot', text: IM_CONTACTS_COPY.footer }, [], d))
    }
  }

  async function loadContacts(gen = activeGeneration) {
    const reqSubject = String(state.me?.subject || '')
    const data = await requestJson(CONTACTS_URL)
    if (gen !== activeGeneration) return data
    if (!reqSubject || reqSubject !== String(state.me?.subject || '')) return null
    loadedSubject = reqSubject
    applyContactsPayload(data)
    return data
  }

  async function refreshPendingCount() {
    const reqSubject = String(state.me?.subject || '')
    if (!state.me?.authenticated || state.me?.isGuest || !reqSubject) {
      pendingInboundCount = 0; onPendingCountChange?.(0); return 0
    }
    try {
      const data = await requestJson(CONTACTS_URL)
      if (reqSubject !== String(state.me?.subject || '')) return pendingInboundCount
      loadedSubject = reqSubject
      applyContactsPayload(data)
      return pendingInboundCount
    } catch { return pendingInboundCount }
  }

  async function handleResetOwnerDefaults() {
    if (busyAction) return
    busyAction = 'reset'; inlineError = ''; render()
    try {
      const data = await requestJson(RESET_OWNER_URL, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
      })
      const returnedById = new Map((Array.isArray(data?.contacts) ? data.contacts : []).filter((c) => c?.id).map((c) => [c.id, c]))
      const merged = contacts.map((c) => {
        if (returnedById.has(c.id)) {
          const hit = returnedById.get(c.id)
          returnedById.delete(c.id)
          return hit
        }
        return c.isOwnerSelf && !c.isAgentSelf ? { ...c, alias: null, vibeNotes: null } : c
      })
      for (const extra of returnedById.values()) merged.push(extra)
      applyContactsPayload({ contacts: merged })
      resetConfirmed = true
      if (resetBadgeTimer) clearTimeout(resetBadgeTimer)
      resetBadgeTimer = setTimeout(() => { resetBadgeTimer = null; resetConfirmed = false; if (openState) render() }, 3200)
      onShowToast?.(IM_CONTACTS_COPY.resetToast, 'ok', 3200)
    } catch (err) { inlineError = mapGeneralError(err?.status, err?.code) }
    finally { busyAction = ''; if (openState) render() }
  }

  async function handlePatchContact(contact, patch, key) {
    if (!contact?.id || busyAction) return
    busyAction = `${key}:${contact.id}`; inlineError = ''; render()
    try {
      const data = await requestJson(`${CONTACTS_URL}/${encodeURIComponent(contact.id)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch),
      })
      upsertLocalContact(data?.contact || { ...contact, ...patch })
      if (contact.isAgentSelf && patch.displayName !== undefined) clearCachedCard()
      if (key === 'edit') { editingId = ''; editDraft = {}; onShowToast?.('已保存称呼备注', 'ok', 2200) }
      else if (key === 'mute') onShowToast?.(patch.muted ? '已静音该联系人' : '已取消静音', 'info', 2200)
      else if (key === 'block') onShowToast?.(patch.blocked ? '已屏蔽该联系人' : '已解除屏蔽', 'info', 2200)
    } catch (err) { inlineError = mapGeneralError(err?.status, err?.code) }
    finally { busyAction = ''; if (openState) render() }
  }

  async function handleSaveEdit(contact) {
    if (contact.isAgentSelf) {
      const trimmedName = String(editDraft.displayName || '').trim().slice(0, 40)
      if (!trimmedName) { inlineError = '请输入助手名称'; render(); return }
      await handlePatchContact(contact, { displayName: trimmedName }, 'edit')
      return
    }
    const patch = {
      alias: String(editDraft.alias || '').trim().slice(0, 32) || null,
      vibeNotes: String(editDraft.vibeNotes || '').trim().slice(0, 240) || null,
    }
    if (!contact.isOwnerSelf) patch.relationshipLabel = String(editDraft.relationshipLabel || '').trim().slice(0, 40) || null
    await handlePatchContact(contact, patch, 'edit')
  }

  async function handleFriendRespond(contact, action) {
    if (!contact?.id || busyAction) return
    busyAction = `respond:${contact.id}`; inlineError = ''; render()
    try {
      const data = await requestJson(`${FRIEND_REQUESTS_URL}/${encodeURIComponent(contact.id)}/respond`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }),
      })
      unfriendConfirmId = ''
      if (data?.contact) upsertLocalContact(data.contact)
      else await loadContacts(activeGeneration)
      const toastMap = {
        accept: '已同意好友申请，双方助手现在可以互相协作',
        reject: '已忽略该好友申请',
        unfriend: '已解除与该协作助手的连接',
        block: '已屏蔽该联系人',
      }
      onShowToast?.(toastMap[action] || '操作已完成', action === 'accept' ? 'ok' : 'info', 2800)
    } catch (err) { inlineError = mapGeneralError(err?.status, err?.code) }
    finally { busyAction = ''; if (openState) render() }
  }

  async function handleCopyMyCard() {
    if (busyAction) return
    cardFeedback = ''; cardFeedbackTone = ''; cardNeedsLogin = false; busyAction = 'my_card'; render()
    try {
      const curSubject = String(state.me?.subject || '')
      let cardText = cachedCard && cachedCardSubject && curSubject && cachedCardSubject === curSubject ? cachedCard : ''
      if (!cardText) {
        const data = await requestJson(MY_CARD_URL)
        cardText = String(data?.contactCard || '').trim()
        if (!cardText) throw Object.assign(new Error('empty'), { status: 500 })
        cachedCard = cardText
        cachedCardSubject = curSubject
      }
      const ok = await copyTextSafely(cardText, getWin(), getDoc())
      cardCopied = true
      if (copyBadgeTimer) clearTimeout(copyBadgeTimer)
      copyBadgeTimer = setTimeout(() => { copyBadgeTimer = null; cardCopied = false; if (openState) render() }, 2600)
      cardFeedback = ok ? '名片码已复制到剪贴板，发送给对方粘贴即可建立协作连接。' : '已生成名片码，请手动复制分享。'
      cardFeedbackTone = 'info'
      onShowToast?.(IM_CONTACTS_COPY.copiedCardToast, 'ok', 2800)
    } catch (err) {
      if (err?.status === 403 || err?.status === 401) {
        cardFeedback = IM_CONTACTS_COPY.guestCardNotice; cardFeedbackTone = 'warn'; cardNeedsLogin = true
      } else { cardFeedback = mapGeneralError(err?.status, err?.code); cardFeedbackTone = 'warn' }
    } finally { busyAction = ''; if (openState) render() }
  }

  async function handleSendFriendRequest() {
    if (busyAction) return
    const card = String(cardInputDraft || '').trim()
    const greeting = String(greetingDraft || '').trim().slice(0, 120)
    if (!card) { reqFeedback = '请先粘贴对方的助手名片码'; reqFeedbackTone = 'err'; render(); return }
    busyAction = 'send_req'; reqFeedback = ''; reqFeedbackTone = ''; render()
    try {
      const data = await requestJson(FRIEND_REQUESTS_URL, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contactCard: card, ...(greeting ? { greeting } : {}) }),
      })
      if (data?.contact) upsertLocalContact(data.contact)
      cardInputDraft = ''; greetingDraft = ''
      reqFeedback = IM_CONTACTS_COPY.requestSentMsg; reqFeedbackTone = 'ok'
      onShowToast?.(IM_CONTACTS_COPY.requestSentMsg, 'ok', 2800)
    } catch (err) { reqFeedback = mapFriendRequestError(err?.status, err?.code); reqFeedbackTone = 'err' }
    finally { busyAction = ''; if (openState) render() }
  }

  async function hydrateOpenView(gen) {
    if (!state.me?.authenticated) { viewMode = 'unauthenticated'; render(); return }
    viewMode = 'loading'; render()
    try {
      await loadContacts(gen)
      if (!openState || gen !== activeGeneration) return
      viewMode = 'ready'; render()
    } catch (err) {
      if (!openState || gen !== activeGeneration) return
      if (err?.status === 401) viewMode = 'unauthenticated'
      else { viewMode = 'ready'; inlineError = mapGeneralError(err?.status, err?.code) }
      render()
    }
  }

  function resetOpenSessionState() {
    clearTimers()
    const curSubject = String(state.me?.subject || '')
    if (curSubject !== cachedCardSubject) clearCachedCard()
    if (loadedSubject && loadedSubject !== curSubject) {
      contacts = []; ownerSelfContacts = []; agentSelfContact = null
      pendingInboundCount = 0; loadedSubject = ''
      cardInputDraft = ''; greetingDraft = ''
    }
    activeGeneration += 1
    openState = true; busyAction = ''; inlineError = ''; resetConfirmed = false
    editingId = ''; editDraft = {}; unfriendConfirmId = ''; failedAvatarIds = new Set()
    cardCopied = false; cardFeedback = ''; cardFeedbackTone = ''; cardNeedsLogin = false
    reqFeedback = ''; reqFeedbackTone = ''
    return activeGeneration
  }

  function resetSessionState() {
    close()
    activeGeneration += 1
    contacts = []; ownerSelfContacts = []; agentSelfContact = null
    pendingInboundCount = 0; loadedSubject = ''
    cardInputDraft = ''; greetingDraft = ''
    inlineError = ''; cardCopied = false; cardFeedback = ''; cardFeedbackTone = ''; cardNeedsLogin = false
    reqFeedback = ''; reqFeedbackTone = ''
    clearCachedCard()
    onPendingCountChange?.(0)
  }

  async function mountEmbedded(containerEl) {
    if (!containerEl) return null
    if (overlayEl) { overlayEl.remove?.(); overlayEl = null }
    getWin()?.removeEventListener?.('keydown', handleKeydownCapture, true)
    getDoc()?.removeEventListener?.('keydown', handleKeydownCapture, true)
    embeddedMode = true
    bodyEl = containerEl
    const gen = resetOpenSessionState()
    await hydrateOpenView(gen)
    return containerEl
  }

  function unmountEmbedded({ clearCard = false } = {}) {
    if (!embeddedMode && !openState) { if (clearCard) clearCachedCard(); return }
    openState = false; embeddedMode = false; activeGeneration += 1
    editingId = ''; editDraft = {}; unfriendConfirmId = ''; busyAction = ''
    if (clearCard) clearCachedCard()
    clearTimers()
    if (bodyEl) clearEl(bodyEl)
    bodyEl = null
  }

  async function open() {
    embeddedMode = false
    const gen = resetOpenSessionState()
    ensureMounted()
    await hydrateOpenView(gen)
    return overlayEl
  }

  function close() {
    if (embeddedMode) { unmountEmbedded({ clearCard: true }); return }
    if (!openState && !overlayEl) { clearCachedCard(); return }
    openState = false; activeGeneration += 1; editingId = ''; editDraft = {}; unfriendConfirmId = ''; busyAction = ''
    clearCachedCard()
    clearTimers()
    getWin()?.removeEventListener?.('keydown', handleKeydownCapture, true)
    getDoc()?.removeEventListener?.('keydown', handleKeydownCapture, true)
    overlayEl?.remove?.()
    overlayEl = null; bodyEl = null
  }

  return {
    open, close, mountEmbedded, unmountEmbedded, handleEscape, clearCachedCard, resetSessionState,
    isOpen: () => openState, refreshPendingCount,
    getPendingCount: () => pendingInboundCount,
    getOwnerAliasSummary,
    getContacts: () => contacts.slice(),
    getState: () => ({
      open: openState, embedded: embeddedMode, viewMode, contactCount: contacts.length, pendingInboundCount,
      editingId, unfriendConfirmId, resetConfirmed, cardCopied, cardFeedback, reqFeedback,
    }),
    destroy: () => { resetSessionState() },
  }
}
