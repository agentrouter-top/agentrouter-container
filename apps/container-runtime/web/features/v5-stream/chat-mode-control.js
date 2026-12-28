// Chat-First (95% Alignment Mode) Composer Control:
// - Compact segmented pill toggle (`自主推进` vs `先聊清楚`) beside the C3 chat composer
// - Calm, unobtrusive above-composer alignment banner when `先聊清楚` is active
// - One-click `确认对齐，开始执行` button to switch back to `自主推进` and optionally send confirmation cue
// Pure safe DOM (`createEl` / `document.createElement`), zero raw HTML injection, zero forbidden jargon.

import { createEl, getDocument } from './dom-svg.js'

export const COLLABORATION_MODE_AUTONOMOUS = 'autonomous'
export const COLLABORATION_MODE_CHAT_FIRST = 'chat_first'

export const AUTONOMOUS_MODE_LABEL = '自主推进'
export const CHAT_FIRST_MODE_LABEL = '先聊清楚'

export const AUTONOMOUS_MODE_TOOLTIP = '自主推进：明确指令后自动分派制作并更新项目成果'
export const CHAT_FIRST_MODE_TOOLTIP =
  '聊天模式：先通过对话把需求对齐到 95% 以上，每轮给出 3 个方案并标注推荐，确认后再执行'

export const CHAT_FIRST_BANNER_TEXT = '当前为先聊清楚模式 · 仅对话对齐，不改动文件'
export const CHAT_FIRST_CONFIRM_LABEL = '确认对齐，开始执行'
export const CHAT_FIRST_CONFIRM_CUE = '已确认以上需求对齐，请按确认方案开始执行。'
export const CHAT_FIRST_HINT_TEXT = '95% 对齐 · 每轮 3 方案推荐'
export const CHAT_FIRST_COMPOSER_PLACEHOLDER = '先聊清楚需求与目标，确认后再开始执行…'

export function normalizeCollaborationMode(raw) {
  return String(raw || '').trim().toLowerCase() === COLLABORATION_MODE_CHAT_FIRST
    ? COLLABORATION_MODE_CHAT_FIRST
    : COLLABORATION_MODE_AUTONOMOUS
}

export function createChatModeControl({
  bannerMountEl = null,
  toggleMountEl = null,
  doc,
  mode = COLLABORATION_MODE_AUTONOMOUS,
  disabled = false,
  saving = false,
  visible = true,
  onSelectMode = null,
  onConfirmAlign = null,
} = {}) {
  const d = getDocument(doc)
  if (!d || (!bannerMountEl && !toggleMountEl)) return null

  let currentMode = normalizeCollaborationMode(mode)
  let isDisabled = Boolean(disabled)
  let isSaving = Boolean(saving)
  let isVisible = Boolean(visible)
  let lastSig = ''

  // 1. Calm above-composer alignment banner (shown ONLY when `chat_first` is active)
  let bannerEl = null
  let bannerTextEl = null
  let confirmBtnEl = null
  if (bannerMountEl) {
    bannerEl = createEl(d, 'div', 'v5-chat-mode-banner hidden')
    bannerEl.setAttribute('role', 'status')
    bannerEl.setAttribute('aria-live', 'polite')
    bannerEl.dataset.chatModeBanner = 'true'

    const left = createEl(d, 'span', 'v5-chat-mode-banner-l')
    const dot = createEl(d, 'span', 'v5-chat-mode-dot')
    dot.setAttribute('aria-hidden', 'true')
    bannerTextEl = createEl(d, 'span', 'v5-chat-mode-banner-text', CHAT_FIRST_BANNER_TEXT)
    left.append(dot, bannerTextEl)

    confirmBtnEl = createEl(d, 'button', 'v5-chat-mode-confirm-btn', CHAT_FIRST_CONFIRM_LABEL)
    confirmBtnEl.type = 'button'
    confirmBtnEl.dataset.chatModeConfirm = 'true'
    confirmBtnEl.title = '切换为自主推进模式并开始执行'
    confirmBtnEl.addEventListener('click', () => {
      if (isDisabled || isSaving || currentMode !== COLLABORATION_MODE_CHAT_FIRST) return
      void onConfirmAlign?.()
    })

    bannerEl.append(left, confirmBtnEl)
    bannerMountEl.replaceChildren(bannerEl)
  }

  // 2. Compact segmented pill toggle (`自主推进` | `先聊清楚`) beside the composer
  let barEl = null
  let segEl = null
  let autonomousBtnEl = null
  let chatFirstBtnEl = null
  let hintEl = null

  if (toggleMountEl) {
    barEl = createEl(d, 'div', 'v5-chat-mode-bar')
    barEl.dataset.chatModeBar = 'true'

    segEl = createEl(d, 'div', 'v5-chat-mode-seg')
    segEl.setAttribute('role', 'radiogroup')
    segEl.setAttribute('aria-label', '协作模式')
    segEl.title = CHAT_FIRST_MODE_TOOLTIP

    autonomousBtnEl = createEl(d, 'button', 'v5-chat-mode-opt is-active', AUTONOMOUS_MODE_LABEL)
    autonomousBtnEl.type = 'button'
    autonomousBtnEl.setAttribute('role', 'radio')
    autonomousBtnEl.setAttribute('aria-checked', 'true')
    autonomousBtnEl.dataset.collaborationMode = COLLABORATION_MODE_AUTONOMOUS
    autonomousBtnEl.title = AUTONOMOUS_MODE_TOOLTIP
    autonomousBtnEl.addEventListener('click', () => {
      if (isDisabled || isSaving || currentMode === COLLABORATION_MODE_AUTONOMOUS) return
      void onSelectMode?.(COLLABORATION_MODE_AUTONOMOUS)
    })

    chatFirstBtnEl = createEl(d, 'button', 'v5-chat-mode-opt', CHAT_FIRST_MODE_LABEL)
    chatFirstBtnEl.type = 'button'
    chatFirstBtnEl.setAttribute('role', 'radio')
    chatFirstBtnEl.setAttribute('aria-checked', 'false')
    chatFirstBtnEl.dataset.collaborationMode = COLLABORATION_MODE_CHAT_FIRST
    chatFirstBtnEl.title = CHAT_FIRST_MODE_TOOLTIP
    chatFirstBtnEl.addEventListener('click', () => {
      if (isDisabled || isSaving || currentMode === COLLABORATION_MODE_CHAT_FIRST) return
      void onSelectMode?.(COLLABORATION_MODE_CHAT_FIRST)
    })

    segEl.append(autonomousBtnEl, chatFirstBtnEl)
    hintEl = createEl(d, 'span', 'v5-chat-mode-hint', '')
    barEl.append(segEl, hintEl)
    toggleMountEl.replaceChildren(barEl)
  }

  function syncDom() {
    const isChatFirst = currentMode === COLLABORATION_MODE_CHAT_FIRST
    const controlsDisabled = isDisabled || isSaving
    const nextSig = `${currentMode}|${isDisabled ? '1' : '0'}|${isSaving ? '1' : '0'}|${isVisible ? '1' : '0'}`
    if (nextSig === lastSig) return
    lastSig = nextSig

    if (bannerEl) {
      const showBanner = isVisible && isChatFirst
      bannerEl.classList.toggle('hidden', !showBanner)
      bannerEl.dataset.mode = currentMode
    }
    if (confirmBtnEl) {
      confirmBtnEl.disabled = controlsDisabled
      confirmBtnEl.textContent = isSaving ? '正在切换…' : CHAT_FIRST_CONFIRM_LABEL
    }

    if (barEl) {
      barEl.classList.toggle('hidden', !isVisible)
      barEl.classList.toggle('is-chat-first', isChatFirst)
      barEl.classList.toggle('is-saving', isSaving)
      barEl.dataset.mode = currentMode
    }
    if (autonomousBtnEl) {
      const active = !isChatFirst
      autonomousBtnEl.classList.toggle('is-active', active)
      autonomousBtnEl.setAttribute('aria-checked', active ? 'true' : 'false')
      autonomousBtnEl.disabled = controlsDisabled
    }
    if (chatFirstBtnEl) {
      const active = isChatFirst
      chatFirstBtnEl.classList.toggle('is-active', active)
      chatFirstBtnEl.setAttribute('aria-checked', active ? 'true' : 'false')
      chatFirstBtnEl.disabled = controlsDisabled
    }
    if (hintEl) {
      const nextHint = isChatFirst ? CHAT_FIRST_HINT_TEXT : ''
      if (hintEl.textContent !== nextHint) hintEl.textContent = nextHint
    }
  }

  function update({
    mode: nextMode = currentMode,
    disabled: nextDisabled = isDisabled,
    saving: nextSaving = isSaving,
    visible: nextVisible = isVisible,
  } = {}) {
    currentMode = normalizeCollaborationMode(nextMode)
    isDisabled = Boolean(nextDisabled)
    isSaving = Boolean(nextSaving)
    isVisible = Boolean(nextVisible)
    syncDom()
  }

  function destroy() {
    lastSig = ''
    bannerMountEl?.replaceChildren()
    toggleMountEl?.replaceChildren()
  }

  syncDom()

  return {
    bannerEl,
    bannerTextEl,
    confirmBtnEl,
    barEl,
    segEl,
    autonomousBtnEl,
    chatFirstBtnEl,
    hintEl,
    getMode: () => currentMode,
    update,
    destroy,
  }
}
