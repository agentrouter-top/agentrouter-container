// Composer UI surface: mode toggle, lock/disabled state, staged-context bar, quote bar,
// attachment chips, persistent failed-message retry bar & composer input listeners.

import {
  formatBytes,
  getActiveStagedAnnotations,
  getActiveStagedFiles,
  getUsageSummary,
  hasActiveMonthlyPass,
  isPaygContainer,
  isProjectClosed,
  isProjectQuotaBlocked,
  isUploadLocked,
  isZeroCostContainer,
  state,
} from '../modules/state.js'
import { createC3DraftStore } from '../features/v5-stream/c3-draft-store.js'
import { mountV5StreamDock } from '../features/v5-stream/index.js'
import { el } from './shell-ui.js'

export function buildQuotedMessageBody(userText, quote, { isVoice = false } = {}) {
  if (!quote) return userText
  const cleanSnippet = String(quote.selectedText || '').replace(/\s+/g, ' ').trim()
  const hasSectionDiscussion = !cleanSnippet && Boolean(quote.sectionTitle || quote.moduleId)
  if (!cleanSnippet && !hasSectionDiscussion) return userText

  const isCrossProject = Boolean(
    quote.previewProjectId &&
      state.chatProjectId &&
      quote.previewProjectId !== state.chatProjectId,
  )
  const headerParts = []
  if (isCrossProject && quote.previewProjectTitle) {
    headerParts.push(`工程：${quote.previewProjectTitle}`)
  }
  if (quote.filename) {
    headerParts.push(`文件：${quote.filename}`)
  }
  if (quote.sectionTitle) {
    headerParts.push(`章节：${quote.sectionTitle}`)
  }
  if (quote.moduleId) {
    headerParts.push(`模块：${quote.moduleId}`)
  }
  const isSharedQuote = quote.spaceScope === 'shared_customer' || quote.spaceScope === 'shared_studio'
  const quoteTag = hasSectionDiscussion
    ? '【讨论章节】'
    : isSharedQuote
      ? '【引用共享空间】'
      : '【引用修订】'
  const quotePrefix = cleanSnippet
    ? `> ${quoteTag}${headerParts.join('｜')}\n> 原文片段：“${cleanSnippet}”`
    : `> ${quoteTag}${headerParts.join('｜')}`
  if (isVoice) {
    return `${quotePrefix}\n\n${userText}`
  }
  if (hasSectionDiscussion) {
    return userText ? `${quotePrefix}\n\n${userText}` : quotePrefix
  }
  return userText ? `${quotePrefix}\n\n用户修改意见：${userText}` : quotePrefix
}

export function createComposerUi(ctx) {
  const legacyDraftStore = createC3DraftStore({
    resolveStorage: () => {
      try {
        return typeof window !== 'undefined' ? window.localStorage || null : null
      } catch {
        return null
      }
    },
    doc: typeof document !== 'undefined' ? document : null,
    win: typeof window !== 'undefined' ? window : null,
    debounceMs: 200,
  })
  let lastRestoredDraftKey = null
  const getLegacyDraftKey = () => state.chatProjectId || state.activeProjectId || '__new__'

  function saveLegacyComposerDraft(text) {
    const key = getLegacyDraftKey()
    lastRestoredDraftKey = key
    legacyDraftStore.scheduleSave(key, String(text ?? ''), 'project')
  }

  function clearLegacyComposerDraft() {
    const key = getLegacyDraftKey()
    lastRestoredDraftKey = key
    legacyDraftStore.clear(key, 'project')
  }

  function restoreLegacyComposerDraft(force = false) {
    const input = el('chat-input')
    if (!input || input.disabled) return false
    const key = getLegacyDraftKey()
    if (!force && lastRestoredDraftKey === key) return false
    lastRestoredDraftKey = key
    if (String(input.value || '').trim()) return false
    const saved = legacyDraftStore.read(key, 'project')
    if (!saved) return false
    input.value = saved
    input.style.height = 'auto'
    if (input.scrollHeight) input.style.height = `${Math.min(120, input.scrollHeight)}px`
    return true
  }
  function setComposerMode(mode) {
    state.composerMode = mode === 'voice' ? 'voice' : 'text'
    const isVoice = state.composerMode === 'voice'
    el('composer-text-wrap')?.classList.toggle('hidden', isVoice)
    el('composer-voice-wrap')?.classList.toggle('hidden', !isVoice)
    const icon = el('composer-mode-icon')
    if (icon) {
      icon.dataset.mode = isVoice ? 'keyboard' : 'voice'
      icon.textContent = isVoice ? '键' : '语'
    }
    const toggleBtn = el('btn-composer-mode')
    if (toggleBtn) {
      toggleBtn.classList.toggle('is-voice-mode', isVoice)
      toggleBtn.setAttribute('aria-label', isVoice ? '切换为键盘输入' : '切换为语音说话')
      toggleBtn.title = isVoice ? '切换键盘输入' : '切换语音输入'
    }
  }

  function updateComposerLockAndDisabled() {
    const inWorkroom = state.viewMode === 'workroom'
    const inWelcome = state.viewMode === 'welcome'
    const storefrontEnabled = state.definition?.canvasPolicy?.storefrontEnabled !== false
    const isOperatorShared = state.definition?.spacePolicy?.workspaceAccess === 'operator_shared'
    const showComposer = inWorkroom || (inWelcome && storefrontEnabled)
    el('composer-dock')?.classList.toggle('hidden', !showComposer)

    const proj = state.activeProject
    const purged = Boolean(proj?.purgedAt)
    const closed = inWorkroom && isProjectClosed(proj)
    const quotaBlocked = inWorkroom && isProjectQuotaBlocked(proj)
    const operatorBlocked =
      isOperatorShared && (!state.me?.authenticated || Boolean(state.me?.isGuest) || !state.me?.isOperator)
    const composerDisabled = purged || closed || quotaBlocked || operatorBlocked
    const immediateUploadWelcome = isPaygContainer(state.definition) || hasActiveMonthlyPass(state.billing)
    const locked = inWelcome ? !immediateUploadWelcome : isUploadLocked(proj)

    const isOpsCanvas = state.definition?.canvasPluginId === 'ops-canvas'
    const keepOpsAttachVisible = isOpsCanvas && !locked

    el('btn-composer-lock')?.classList.toggle('hidden', !locked || composerDisabled)
    const attachLbl = el('lbl-composer-attach')
    if (attachLbl) {
      attachLbl.classList.toggle('hidden', (locked || composerDisabled) && !keepOpsAttachVisible)
      attachLbl.classList.toggle('is-disabled', composerDisabled)
      attachLbl.setAttribute('aria-disabled', String(composerDisabled))
    }

    if (el('chat-input')) {
      el('chat-input').disabled = composerDisabled
      const qs = getUsageSummary(proj)?.quotaStatus
      el('chat-input').placeholder = quotaBlocked
        ? qs === 'blocked_member_limit'
          ? state.definition?.canvasPluginId === 'sheet'
            ? '个人限额已达上限，仍可导出'
            : '本月个人限额已达上限，暂无法发送新消息（历史与成稿下载不受影响）'
          : qs === 'blocked_insufficient_credits'
            ? '当前账户余额不足，请充值或开通月卡后继续（历史与成稿下载不受影响）'
            : '本项目当前额度已暂停，暂无法发送新消息（历史与成稿下载不受影响）'
        : '输入消息或补充要求…'
    }
    restoreLegacyComposerDraft()
    const hasDraft = Boolean(
      el('chat-input')?.value?.trim() ||
        (Array.isArray(state.composerPendingFiles) && state.composerPendingFiles.length > 0),
    )
    if (el('btn-chat-send')) {
      el('btn-chat-send').disabled = composerDisabled || ctx.sendingMessage || (isOpsCanvas && !hasDraft)
    }
    if (el('btn-composer-mode')) el('btn-composer-mode').disabled = composerDisabled
    if (el('btn-hold-talk')) el('btn-hold-talk').disabled = composerDisabled || ctx.sendingMessage
    if (el('composer-file-input')) el('composer-file-input').disabled = composerDisabled
    ctx.syncTeamBoardKit?.({ disableModePill: composerDisabled })
    ctx.v5Stream?.syncFromState?.()
  }

  function renderComposerStagedBarContent({ createClearButton }) {
    const bar = el('composer-staged-bar')
    if (!bar) return
    const projectId = state.activeProjectId
    if (!projectId || state.viewMode !== 'workroom' || isProjectClosed(state.activeProject)) {
      bar.classList.add('hidden')
      bar.textContent = ''
      return
    }
    const stagedAnns = getActiveStagedAnnotations(projectId)
    const stagedFiles = getActiveStagedFiles(projectId)
    if (stagedAnns.length === 0 && stagedFiles.length === 0) {
      state.stagedPreviewOpen = false
      bar.classList.add('hidden')
      bar.textContent = ''
      return
    }

    bar.classList.remove('hidden')
    bar.textContent = ''

    const row = document.createElement('div')
    row.className = 'composer-staged-row'

    const left = document.createElement('div')
    left.className = 'composer-staged-left'

    const isSheetRecipe = state.definition?.canvasPluginId === 'sheet'

    if (!isSheetRecipe || stagedFiles.length > 0) {
      const label = document.createElement('span')
      label.className = 'composer-staged-label'
      const dot = document.createElement('span')
      dot.className = 'composer-staged-dot'
      dot.setAttribute('aria-hidden', 'true')
      const lblTxt = document.createElement('span')
      lblTxt.textContent = '待处理：'
      label.append(dot, lblTxt)
      left.appendChild(label)
    }

    if (stagedAnns.length > 0) {
      const annChip = document.createElement('button')
      annChip.type = 'button'
      annChip.id = 'btn-staged-annotations-chip'
      annChip.className = `composer-staged-chip${state.stagedPreviewOpen ? ' is-active' : ''}`
      annChip.textContent = isSheetRecipe
        ? `已暂存 ${stagedAnns.length} 条待核流水 · 随消息发送`
        : `${stagedAnns.length} 处文档标记`
      annChip.title = '点击展开或收起待处理标记详情'
      annChip.addEventListener('click', () => {
        state.stagedPreviewOpen = !state.stagedPreviewOpen
        ctx.renderComposerStagedBar()
      })
      left.appendChild(annChip)
    }

    if (stagedFiles.length > 0) {
      const fileChip = document.createElement('button')
      fileChip.type = 'button'
      fileChip.id = 'btn-staged-files-chip'
      fileChip.className = `composer-staged-chip${state.stagedPreviewOpen ? ' is-active' : ''}`
      fileChip.textContent = `${stagedFiles.length} 份新资料`
      fileChip.title = '点击展开或收起已暂存资料列表'
      fileChip.addEventListener('click', () => {
        state.stagedPreviewOpen = !state.stagedPreviewOpen
        ctx.renderComposerStagedBar()
      })
      left.appendChild(fileChip)
    }

    const actions = document.createElement('div')
    actions.className = 'composer-staged-actions'

    if (!isSheetRecipe || stagedFiles.length > 0) {
      const dispatchBtn = document.createElement('button')
      dispatchBtn.type = 'button'
      dispatchBtn.id = 'btn-staged-dispatch'
      dispatchBtn.className = 'composer-staged-dispatch-btn'
      dispatchBtn.textContent = isSheetRecipe ? '提交复核' : '一并交给团队'
      dispatchBtn.disabled = ctx.sendingMessage || isProjectQuotaBlocked(state.activeProject)
      dispatchBtn.addEventListener('click', () => {
        const draftText = el('chat-input')?.value || ''
        void ctx.handleSendTextMessage(draftText, { forceStagedDispatch: true })
      })
      actions.append(dispatchBtn)
    }

    const clearBtn = createClearButton(projectId)
    actions.append(clearBtn)
    row.append(left, actions)
    bar.appendChild(row)

    if (state.stagedPreviewOpen) {
      const preview = document.createElement('div')
      preview.className = 'composer-staged-preview'
      const allItems = [
        ...stagedAnns.map((ann) => ({
          tag: ann.presetLabel || '标记',
          text: (() => {
            const snippet =
              ann.anchor?.locator?.exact ||
              ann.anchor?.locator?.sectionTitle ||
              (isSheetRecipe ? '待核流水' : '文档标记')
            return ann.comment ? `${snippet} — ${ann.comment}` : snippet
          })(),
        })),
        ...stagedFiles.map((f) => ({
          tag: '新资料',
          text: f.bytes ? `${f.filename} (${formatBytes(f.bytes)})` : f.filename,
        })),
      ]
      const maxVisible = 4
      for (const entry of allItems.slice(0, maxVisible)) {
        const item = document.createElement('div')
        item.className = 'composer-staged-preview-item'
        const tag = document.createElement('span')
        tag.className = 'composer-staged-preview-tag'
        tag.textContent = entry.tag
        const txt = document.createElement('span')
        txt.className = 'composer-staged-preview-text'
        txt.textContent = entry.text
        item.append(tag, txt)
        preview.appendChild(item)
      }
      if (allItems.length > maxVisible) {
        const more = document.createElement('div')
        more.className = 'composer-staged-preview-more'
        more.textContent = `另有 ${allItems.length - maxVisible} 项待处理（发送后将一并提交给团队）`
        preview.appendChild(more)
      }
      bar.appendChild(preview)
    }
  }

  function renderComposerQuoteBar() {
    const bar = el('composer-quote-bar')
    if (!bar) return
    bar.replaceChildren()
    const q = state.activeQuote
    if (!q || (!q.selectedText && !q.sectionTitle && !q.moduleId)) {
      bar.classList.add('hidden')
      return
    }

    bar.classList.remove('hidden')

    const body = document.createElement('div')
    body.className = 'composer-quote-content'

    const metaLine = document.createElement('div')
    metaLine.className = 'composer-quote-meta'

    const badge = document.createElement('span')
    const isSharedQuote = q.spaceScope === 'shared_customer' || q.spaceScope === 'shared_studio'
    const isCrossProject = Boolean(
      q.previewProjectId && state.chatProjectId && q.previewProjectId !== state.chatProjectId,
    )
    const isSectionDiscuss = !q.selectedText && Boolean(q.sectionTitle || q.moduleId)
    badge.className = `composer-quote-badge${isSharedQuote ? ' is-shared' : ''}`
    badge.textContent = isSharedQuote
      ? '引用共享空间'
      : isCrossProject
        ? '跨工程讨论'
        : isSectionDiscuss
          ? '讨论章节'
          : '引用修订'

    const source = document.createElement('span')
    source.className = 'composer-quote-source'
    const cleanName = String(q.filename || '').replace(/\.[^.]+$/, '')
    // Collapse "名称 · 名称" when the section title merely repeats the filename stem
    const normalizeQuoteLabel = (value) =>
      String(value || '')
        .replace(/[\s_\-]*v\d+(?:\.\d+)*$/i, '')
        .replace(/[\s_\-·・.]+/g, '')
        .toLowerCase()
    const sectionTitle = String(q.sectionTitle || '').trim()
    const showSection = sectionTitle && normalizeQuoteLabel(sectionTitle) !== normalizeQuoteLabel(cleanName)
    const sourceParts = []
    if (isCrossProject && q.previewProjectTitle) {
      sourceParts.push(q.previewProjectTitle)
    }
    if (showSection) {
      sourceParts.push(cleanName ? `${cleanName} · ${sectionTitle}` : sectionTitle)
    } else if (sectionTitle || q.filename) {
      sourceParts.push(sectionTitle || q.filename)
    }
    if (q.moduleId) {
      sourceParts.push(`#${q.moduleId}`)
    }
    source.textContent = sourceParts.join(' · ')
    source.title = source.textContent
    metaLine.append(badge, source)

    body.append(metaLine)
    if (q.selectedText) {
      const excerpt = document.createElement('div')
      excerpt.className = 'composer-quote-excerpt'
      excerpt.textContent = `“${q.selectedText}”`
      body.appendChild(excerpt)
    }

    const dismissBtn = document.createElement('button')
    dismissBtn.type = 'button'
    dismissBtn.className = 'composer-quote-dismiss'
    dismissBtn.setAttribute('aria-label', '取消引用')
    dismissBtn.title = '取消引用'
    dismissBtn.textContent = '×'
    dismissBtn.addEventListener('click', () => clearComposerQuote())

    bar.append(body, dismissBtn)
  }

  function setComposerQuote(quote) {
    if (!quote || (!quote.selectedText && !quote.sectionTitle && !quote.moduleId)) {
      clearComposerQuote()
      return
    }
    const spaceScope =
      quote.spaceScope === 'shared_customer' || quote.spaceScope === 'shared_studio'
        ? quote.spaceScope
        : 'project'
    state.activeQuote = {
      fileId: quote.fileId || '',
      filename: quote.filename || '交付文档',
      sectionTitle: quote.sectionTitle || '',
      selectedText: String(quote.selectedText || '').replace(/\s+/g, ' ').trim(),
      spaceScope,
      ...(quote.previewProjectId ? { previewProjectId: String(quote.previewProjectId) } : {}),
      ...(quote.previewProjectTitle ? { previewProjectTitle: String(quote.previewProjectTitle) } : {}),
      ...(quote.moduleId ? { moduleId: String(quote.moduleId) } : {}),
      ...(quote.modulePath ? { modulePath: String(quote.modulePath) } : {}),
    }
    renderComposerQuoteBar()
    if (state.composerMode === 'text') {
      const input = el('chat-input')
      if (input && !input.disabled) {
        input.focus()
      }
    }
  }

  function clearComposerQuote() {
    state.activeQuote = null
    window.dispatchEvent(new CustomEvent('ar:quote-cleared'))
    renderComposerQuoteBar()
  }

  function renderComposerAttachments() {
    const strip = el('composer-attachments-strip')
    if (!strip) return
    strip.textContent = ''
    if (state.composerPendingFiles.length === 0) {
      strip.classList.add('hidden')
      return
    }
    strip.classList.remove('hidden')
    state.composerPendingFiles.forEach((file, idx) => {
      const chip = document.createElement('span')
      chip.className = 'attachment-chip'
      chip.textContent = `${file.name} (${formatBytes(file.size)})`
      const rm = document.createElement('button')
      rm.type = 'button'
      rm.textContent = '×'
      rm.setAttribute('aria-label', '移除附件')
      rm.addEventListener('click', () => {
        state.composerPendingFiles.splice(idx, 1)
        renderComposerAttachments()
      })
      chip.appendChild(rm)
      strip.appendChild(chip)
    })
    ctx.v5Stream?.syncFromState?.()
  }

  function getFailedMessagesForCurrentView() {
    const list = Array.isArray(state.failedMessages) ? state.failedMessages : []
    if (state.viewMode === 'workroom' && state.activeProjectId) {
      return list.filter((m) => !m.projectId || m.projectId === state.activeProjectId)
    }
    return list
  }

  function buildFailedMessageCard(entry, { compact = false } = {}) {
    const card = document.createElement('div')
    card.className = `failed-msg-card${compact ? ' is-compact' : ''}`
    card.dataset.failedLocalId = entry.localId

    const textWrap = document.createElement('div')
    textWrap.className = 'failed-msg-copy'

    const head = document.createElement('div')
    head.className = 'failed-msg-head'
    const badge = document.createElement('span')
    badge.className = 'failed-msg-badge'
    badge.textContent = '发送失败'
    const errNote = document.createElement('span')
    errNote.className = 'failed-msg-err'
    errNote.textContent = entry.errorMessage || '网络波动导致未能送达，草稿与附件已为您保留'
    head.append(badge, errNote)

    const preview = document.createElement('div')
    preview.className = 'failed-msg-preview'
    const attNote =
      entry.attachments?.length > 0
        ? `（含 ${entry.attachments.length} 个已上传附件）`
        : entry.pendingFiles?.length > 0
          ? `（含 ${entry.pendingFiles.length} 个待传附件）`
          : ''
    preview.textContent = `${entry.body || ''}${attNote}`.trim()

    textWrap.append(head, preview)

    const actions = document.createElement('div')
    actions.className = 'failed-msg-actions'

    const retryBtn = document.createElement('button')
    retryBtn.type = 'button'
    retryBtn.className = 'btn btn-primary btn-touch failed-retry-btn'
    retryBtn.disabled = Boolean(entry.retrying)
    retryBtn.textContent = entry.retrying ? '正在重发…' : (ctx.retryLabels?.retry || '重新发送')
    retryBtn.addEventListener('click', () => {
      void ctx.retryFailedMessage(entry.localId)
    })

    const discardBtn = document.createElement('button')
    discardBtn.type = 'button'
    discardBtn.className = 'btn btn-ghost btn-touch failed-discard-btn'
    discardBtn.disabled = Boolean(entry.retrying)
    discardBtn.textContent = ctx.retryLabels?.discard || '放弃'
    discardBtn.addEventListener('click', () => {
      discardFailedMessage(entry.localId)
    })

    actions.append(retryBtn, discardBtn)
    card.append(textWrap, actions)
    return card
  }

  function renderComposerRetryBar() {
    const bar = el('composer-retry-bar')
    if (!bar) return
    bar.replaceChildren()
    const items = getFailedMessagesForCurrentView()
    // On welcome view, #timeline is hidden, so #composer-retry-bar is the primary persistent surface;
    // on workroom view, also show in #composer-retry-bar so even if scrolled up, retry stays visible.
    if (items.length === 0 || (state.viewMode !== 'welcome' && state.viewMode !== 'workroom')) {
      bar.classList.add('hidden')
      return
    }
    bar.classList.remove('hidden')
    for (const entry of items) {
      bar.appendChild(buildFailedMessageCard(entry, { compact: true }))
    }
    ctx.v5Stream?.syncFromState?.()
  }

  function recordFailedMessage(entry) {
    if (!Array.isArray(state.failedMessages)) state.failedMessages = []
    const idx = state.failedMessages.findIndex((m) => m.localId === entry.localId)
    if (idx >= 0) {
      state.failedMessages[idx] = entry
    } else {
      state.failedMessages.push(entry)
    }
    renderComposerRetryBar()
    if (state.viewMode === 'workroom') {
      ctx.renderTimeline()
    }
  }

  function discardFailedMessage(localId) {
    if (!Array.isArray(state.failedMessages)) return
    state.failedMessages = state.failedMessages.filter((m) => m.localId !== localId)
    renderComposerRetryBar()
    if (state.viewMode === 'workroom') {
      ctx.renderTimeline()
    }
  }

  function bindComposerUiListeners() {
    el('btn-composer-mode')?.addEventListener('click', () => {
      setComposerMode(state.composerMode === 'voice' ? 'text' : 'voice')
      if (state.composerMode === 'text') {
        el('chat-input')?.focus()
      }
    })

    el('btn-composer-lock')?.addEventListener('click', () => {
      const zeroCost = isZeroCostContainer(state.definition)
      const openGate = document.querySelector('.card-type-approval_gate [data-card-id], .card-type-approval_gate')
      if (openGate && state.viewMode === 'workroom') {
        openGate.scrollIntoView({ behavior: 'smooth', block: 'center' })
        ctx.showToast(
          zeroCost
            ? '当前为沟通阶段，点击下方「确认并开始」后即可上传文件'
            : '当前为沟通阶段，确认下方报价并付款后即可上传文件',
          'info',
          4000,
        )
      } else {
        ctx.showToast(
          zeroCost
            ? '当前处于需求沟通阶段，确认方案后即可上传文档材料（已有材料也可点右上角「快捷上传」）'
            : '当前处于需求沟通阶段，确认方案并付款后即可上传文档材料（老客户可点右上角「快捷上传」）',
          'info',
          4200,
        )
      }
    })

    el('composer-file-input')?.addEventListener('change', (e) => {
      const picked = Array.from(e.target.files || [])
      e.target.value = ''
      if (picked.length > 0) {
        state.composerPendingFiles.push(...picked)
        renderComposerAttachments()
      }
    })

    const chatInput = el('chat-input')
    restoreLegacyComposerDraft()
    chatInput?.addEventListener('input', () => {
      chatInput.style.height = 'auto'
      chatInput.style.height = `${Math.min(120, chatInput.scrollHeight)}px`
      saveLegacyComposerDraft(chatInput.value)
      if (state.definition?.canvasPluginId === 'ops-canvas') {
        updateComposerLockAndDisabled()
      }
    })
    chatInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault()
        void ctx.handleSendTextMessage(chatInput.value)
      }
    })

    el('chat-form')?.addEventListener('submit', (e) => {
      e.preventDefault()
      void ctx.handleSendTextMessage(el('chat-input')?.value || '')
    })

    // Mount FE-4 V5 Right-40% Stream & Bottom Dock hooks when present in DOM
    mountV5StreamDock(ctx)
  }

  return {
    setComposerMode,
    updateComposerLockAndDisabled,
    renderComposerStagedBarContent,
    renderComposerQuoteBar,
    setComposerQuote,
    clearComposerQuote,
    renderComposerAttachments,
    getFailedMessagesForCurrentView,
    buildFailedMessageCard,
    renderComposerRetryBar,
    recordFailedMessage,
    discardFailedMessage,
    saveLegacyComposerDraft,
    clearLegacyComposerDraft,
    restoreLegacyComposerDraft,
    bindComposerUiListeners,
  }
}
