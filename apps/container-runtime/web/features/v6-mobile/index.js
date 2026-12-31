// AgentRouter V6 Native-Feel Mobile WeChat Shell Orchestrator (`web/features/v6-mobile/index.js`).
// Self-contained mobile (<768px) 2-pane WeChat UX consuming unified `shellApi` (or runtime `ctx`):
//   import { createV6MobileShell } from './v6-mobile/index.js'
//   ctx.v6Mobile = createV6MobileShell(ctx, { doc, win })
//   ctx.v6Mobile?.mount()  // sync() on state changes, destroy() on teardown
// Zero desktop (>=768px) CSS/DOM interference; 100% XSS-safe pure DOM composition.

import { clearPreviewProjectUpdated, getChatProjectId, getPreviewFiles, state as runtimeState } from '../../modules/state.js'
import { createMobileChatView } from './mobile-chat.js'
import { createMobileListView } from './mobile-list.js'
import { createMobilePersonalizationPage } from './mobile-personalization.js'
import { createMobileSheetsController, h } from './mobile-sheets.js'

export const MOBILE_BREAKPOINT_PX = 767

function isMobileViewport(win, forceMobile) {
  if (typeof forceMobile === 'boolean') return forceMobile
  if (!win) return false
  if (typeof win.matchMedia === 'function') {
    try { return Boolean(win.matchMedia(`(max-width: ${MOBILE_BREAKPOINT_PX}px)`).matches) } catch { /* fallback */ }
  }
  return Number(win.innerWidth || 0) > 0 && Number(win.innerWidth) <= MOBILE_BREAKPOINT_PX
}

function collectRunningTasks(s) {
  const bg = Array.isArray(s.backgroundTasks)
    ? s.backgroundTasks.filter((t) => t && (t.state === 'running' || t.state === 'waiting' || t.state === 'queued'))
    : []
  if (bg.length > 0) return bg
  return (Array.isArray(s.studioStatus?.specialists) ? s.studioStatus.specialists : [])
    .filter((sp) => sp && (sp.state === 'running' || sp.state === 'working'))
    .map((sp, i) => ({ taskId: String(sp.role || `spec-${i}`), name: String(sp.label || sp.role || '后台任务'), actionVerb: String(sp.summary || '处理中'), progress: sp.progress, state: 'running' }))
}

function collectBalanceSummary(s) {
  const bal = s.credits?.balance ?? s.billing?.balance
  if (bal != null && Number.isFinite(Number(bal))) return `可用额度 ${Number(bal).toFixed(2)}`
  return s.billing?.planName ? `当前方案：${s.billing.planName}` : ''
}

function emitWinEvent(win, name) {
  win?.dispatchEvent?.(typeof CustomEvent === 'function' ? new CustomEvent(name) : { type: name })
}

export function createV6MobileShell(shellApi = {}, opts = {}) {
  const doc = opts.doc || (typeof document !== 'undefined' ? document : null)
  const win = opts.win || (typeof window !== 'undefined' ? window : null)
  const getStore = () => opts.state || shellApi.getState?.() || runtimeState
  if (!doc) return null

  let mounted = false, active = false, view = opts.initialView === 'chat' ? 'chat' : 'list', homeTab = 'messages'
  let activeThreadId = getChatProjectId(getStore()) || '__chief__'
  let activeSheet = null, activeQuote = null, pendingFiles = [], toastTimer = null, mediaQuery = null
  const clearedUnreadIds = new Set()

  const shellEl = h(doc, 'section', {
    id: 'v6-mobile-shell',
    className: `v6m-shell${opts.forceMobile ? ' v6m-force-mobile' : ''}`,
    'aria-label': 'AgentRouter 移动工作台',
    hidden: true,
  })
  const toastEl = h(doc, 'div', { className: 'v6m-toast', role: 'status', 'aria-live': 'polite', hidden: true })

  function showToast(msg) {
    const text = String(msg || '').trim()
    if (!text) return
    toastEl.textContent = text
    toastEl.hidden = false
    toastEl.classList.add('is-visible')
    shellApi.showToast?.(text, 'info')
    if (toastTimer) win?.clearTimeout?.(toastTimer)
    toastTimer = win?.setTimeout?.(() => { toastEl.classList.remove('is-visible'); toastEl.hidden = true }, 2200)
  }

  function buildSnapshot() {
    const s = getStore()
    const projects = Array.isArray(s.projects) ? s.projects : []
    const activeProj = projects.find((p) => p && p.id === activeThreadId) || s.activeProject || null
    const files = getPreviewFiles(s)
    const activeFiles = files.filter((f) => f && !f.archivedAt && f.area !== 'archive')
    const archivedFiles = files.filter((f) => f && (f.archivedAt || f.area === 'archive'))
    const unreadProjectIds = new Set()
    for (const pid of Object.keys(s.previewUpdatedProjectIds || {})) if (pid && !clearedUnreadIds.has(pid)) unreadProjectIds.add(pid)
    for (const p of projects) if (p?.id && !clearedUnreadIds.has(p.id) && (p.unreadCount > 0 || p.hasUnread)) unreadProjectIds.add(p.id)
    return {
      brandName: s.definition?.displayName || 'AgentRouter',
      homeTab,
      threadId: activeThreadId,
      activeProjectId: getChatProjectId(s) || activeProj?.id || null,
      spaceTitle: activeThreadId === '__chief__' ? '主助理' : (activeProj?.title || '新对话'),
      projects,
      events: Array.isArray(s.events) ? s.events : [],
      files: activeFiles,
      archivedFiles,
      archivedCount: Math.max(archivedFiles.length, Number(s.previewTrashCount || 0)),
      runningTasks: collectRunningTasks(s),
      executorOnline: activeProj?.executorOnline ?? s.studioStatus?.executorOnline ?? true,
      unreadProjectIds,
      me: s.me || null,
      vaultItems: Array.isArray(s.vaultItems) ? s.vaultItems : [],
      personalFiles: Array.isArray(s.personalSpaceFiles) ? s.personalSpaceFiles : [],
      balanceSummary: collectBalanceSummary(s),
      quote: activeQuote,
      pendingFiles,
      chiefUpdatedAt: s.events?.at?.(-1)?.createdAt || projects[0]?.updatedAt || null,
      chiefPreview: '随时聊 · 跨空间统筹',
    }
  }

  const openFileSheet = (file) => {
    sheets.resetDocTab()
    activeSheet = { type: 'doc', file }
    shellApi.onOpenFileDrawer?.({ fileId: file?.id || '', mode: 'mobile-sheet', file })
    render()
  }

  const sheets = createMobileSheetsController({
    doc, hostEl: shellEl,
    onClose: () => { activeSheet = null; render() },
    onOpenFile: openFileSheet,
    onQuoteText: (q) => {
      const s = getStore()
      activeQuote = { text: q.text, excerpt: q.text, author: q.filename || '引用', fileId: q.fileId || '', filename: q.filename || '' }
      s.activeQuote = { selectedText: q.text, filename: q.filename || '', fileId: q.fileId || '' }
      view = 'chat'
      render()
    },
    onSelectAsset: (asset) => { pendingFiles = [...pendingFiles, asset]; view = 'chat'; render() },
    onLoadFilePreview: opts.onLoadFilePreview || shellApi.loadFilePreview || ((file) => shellApi.workspaceCanvas?.loadFileContent?.(file)),
  })

  const listView = createMobileListView({
    doc,
    onSelectThread: (threadId) => openChat(threadId),
    onSelectSpace: (project) => { openChat(project?.id || '__chief__'); activeSheet = { type: 'space' }; render() },
    onNewChat: () => {
      activeThreadId = '__new__'; activeQuote = null; pendingFiles = []; view = 'chat'
      chatView.resetForThread()
      const newFn = shellApi.startBlankProject || shellApi.openNewChat
      if (typeof newFn === 'function') void newFn()
      render()
    },
    onChangeTab: (tab) => { homeTab = tab; render() },
    onOpenVault: () => { activeSheet = { type: 'vault' }; render() },
    onOpenBilling: () => (shellApi.openBilling?.() ?? shellApi.v5Extras?.openPlans?.({ source: 'v6-mobile' }) ?? shellApi.openCreditsModal?.() ?? emitWinEvent(win, 'xuzhang:open-plans')),
    onOpenWechatBind: () => (shellApi.openWechatBind?.() ?? emitWinEvent(win, 'xuzhang:open-wechat-bind')),
    onOpenAccount: () => (shellApi.openAccount?.() ?? shellApi.openAccountDrawer?.() ?? shellApi.identityDialog?.open?.() ?? showToast('请在账户设置中管理身份信息')),
  })

  const personalization = createMobilePersonalizationPage({
    doc, hostEl: shellEl,
    ...(opts.fetchPersonalizationFn ? { fetchPersonalizationFn: opts.fetchPersonalizationFn } : {}),
    ...(opts.saveGlobalFn ? { saveGlobalFn: opts.saveGlobalFn } : {}),
    ...(opts.saveProjectFn ? { saveProjectFn: opts.saveProjectFn } : {}),
    onClose: () => render(),
    onSaved: (v) => { getStore().activePersonalization = v; render() },
    onNotice: (msg) => showToast(msg),
  })

  function openPersonalization() {
    const snap = buildSnapshot()
    const proj = snap.projects.find((p) => p?.id === activeThreadId) || getStore().activeProject || null
    const isMain = activeThreadId === '__chief__' || proj?.kind === 'main' || !snap.activeProjectId
    return personalization.open({ isMain, projectId: isMain ? null : snap.activeProjectId, title: snap.spaceTitle })
  }

  const chatView = createMobileChatView({
    doc, win, voiceRecorderFactory: opts.voiceRecorderFactory,
    onBack: () => openList(),
    onOpenSpace: () => { activeSheet = { type: 'space' }; render() },
    onOpenTasks: () => { activeSheet = { type: 'tasks' }; render() },
    onOpenVault: () => { activeSheet = { type: 'vault' }; render() },
    onOpenFile: openFileSheet,
    onOpenPersonalization: () => { void openPersonalization() },
    onSendText: (text) => {
      const s = getStore()
      const q = activeQuote
      const files = [...pendingFiles]
      const quoteOverride = q ? { selectedText: q.text, filename: q.filename || q.author || '' } : null
      if (files.length > 0) s.composerPendingFiles = files
      activeQuote = null; pendingFiles = []; s.activeQuote = null
      if (typeof shellApi.sendMessage === 'function') {
        void shellApi.sendMessage({ text, replyToSeq: q?.seq ?? null, replyToExcerpt: q?.excerpt || q?.text || '', quote: quoteOverride, files })
      } else {
        const sendFn = opts.onSendText || shellApi.handleSendTextMessage || shellApi.composerController?.handleSendTextMessage
        if (typeof sendFn === 'function') void sendFn(text, { quoteOverride, replyToSeq: q?.seq ?? null, replyToExcerpt: q?.excerpt || q?.text || '' })
      }
      render()
    },
    onSendVoice: (payload) => {
      const voiceFn = opts.onSendVoice || shellApi.sendVoice || shellApi.handleSendVoice || shellApi.composerController?.handleSendVoice
      if (typeof voiceFn === 'function') void voiceFn(payload)
      else showToast('语音已录制')
    },
    onFilesPicked: (files) => {
      const directFn = opts.directIntakeFiles || shellApi.directIntakeFiles
      if (typeof directFn === 'function') { void Promise.resolve(directFn(files)).then(() => render()); return }
      pendingFiles = [...pendingFiles, ...files]; render()
    },
    onRemovePendingFile: (idx) => { pendingFiles = pendingFiles.filter((_, i) => i !== idx); render() },
    onQuoteMessage: (q) => {
      const s = getStore()
      activeQuote = q
      s.activeQuote = { selectedText: q.text, filename: q.author || '' }
      shellApi.onQuoteMessage?.({ seq: q.seq ?? null, excerpt: q.excerpt || q.text })
      render()
    },
    onClearQuote: () => { activeQuote = null; getStore().activeQuote = null; render() },
    onCopyText: async (text) => {
      try { await win?.navigator?.clipboard?.writeText?.(text); showToast('已复制') }
      catch { showToast('已选中文本') }
    },
    onNotice: (msg) => showToast(msg),
    canRecord: () => !shellApi.sendingMessage,
  })

  shellEl.append(listView.el, chatView.el, personalization.el, sheets.el, toastEl)

  function syncViewportHeight() {
    const vh = win?.visualViewport?.height || win?.innerHeight || 0
    if (vh > 0) shellEl.style.setProperty?.('--v6m-vh', `${Math.round(vh)}px`)
  }

  function render() {
    if (!active) return
    const snap = buildSnapshot()
    listView.setVisible(view === 'list')
    chatView.setVisible(view === 'chat')
    if (view === 'list') listView.render(snap)
    else chatView.render(snap)
    sheets.render(activeSheet, snap)
  }

  function syncActivation() {
    const s = getStore()
    const inWorkroom = opts.alwaysActiveInWorkroom === false ? true : (s.layer === 'workroom' || Boolean(opts.forceMobile))
    active = mounted && inWorkroom && isMobileViewport(win, opts.forceMobile)
    shellEl.hidden = !active
    doc.getElementById?.('app')?.classList?.toggle?.('v6m-active', active)
    doc.body?.classList?.toggle?.('v6m-active', active)
    if (active) { syncViewportHeight(); render() }
    else { activeSheet = null; personalization.close(); sheets.render(null); chatView.setVisible(false) }
  }

  function openList(tab) {
    if (tab) homeTab = tab
    view = 'list'; activeSheet = null; personalization.close(); listView.closeSearch(); render()
  }

  function openChat(threadId) {
    if (threadId) {
      activeThreadId = threadId
      clearedUnreadIds.add(threadId)
      if (threadId !== '__chief__' && threadId !== '__new__') {
        clearPreviewProjectUpdated(threadId)
        if (typeof shellApi.openProject === 'function' && getChatProjectId(getStore()) !== threadId) void shellApi.openProject(threadId)
      }
    }
    view = 'chat'; activeSheet = null; personalization.close(); chatView.resetForThread(); render()
  }

  const onViewportChange = () => { syncViewportHeight(); syncActivation() }
  const onStateSync = () => { if (active) render() }
  const onKeyDown = (evt) => {
    if (!active || evt.key !== 'Escape') return
    if (personalization.isOpen()) { personalization.close(); return }
    if (activeSheet) { activeSheet = null; render() }
    else if (activeQuote) { activeQuote = null; render() }
  }

  function mount() {
    if (mounted) return controller
    mounted = true
    const host = opts.mountEl || doc.getElementById?.('app') || doc.body
    if (host && shellEl.parentNode !== host) host.appendChild(shellEl)
    if (typeof win?.matchMedia === 'function') {
      mediaQuery = win.matchMedia(`(max-width: ${MOBILE_BREAKPOINT_PX}px)`)
      mediaQuery?.addEventListener?.('change', onViewportChange)
    }
    win?.addEventListener?.('resize', onViewportChange)
    win?.visualViewport?.addEventListener?.('resize', syncViewportHeight)
    win?.addEventListener?.('xuzhang:v5-state-sync', onStateSync)
    doc.addEventListener?.('keydown', onKeyDown)
    syncActivation()
    return controller
  }

  function destroy() {
    if (!mounted) return
    mounted = false; active = false
    if (toastTimer) win?.clearTimeout?.(toastTimer)
    mediaQuery?.removeEventListener?.('change', onViewportChange)
    win?.removeEventListener?.('resize', onViewportChange)
    win?.visualViewport?.removeEventListener?.('resize', syncViewportHeight)
    win?.removeEventListener?.('xuzhang:v5-state-sync', onStateSync)
    doc.removeEventListener?.('keydown', onKeyDown)
    doc.getElementById?.('app')?.classList?.remove?.('v6m-active')
    doc.body?.classList?.remove?.('v6m-active')
    listView.destroy(); chatView.destroy(); personalization.destroy(); sheets.destroy(); shellEl.remove()
  }

  const controller = {
    mount, destroy, sync: syncActivation, isActive: () => active,
    openList, openChat, openPersonalization, closePersonalization: () => personalization.close(),
    isPersonalizationOpen: () => personalization.isOpen(),
    setTab: (tab) => { homeTab = tab; render() },
    openSheet: (type, payload = {}) => { activeSheet = { type, ...payload }; render() },
    closeSheet: () => { activeSheet = null; render() },
    setQuote: (q) => { activeQuote = q; render() },
    toggleVoiceMode: (force) => chatView.setVoiceMode(force ?? !chatView.getState().voiceMode),
    toggleToolGrid: (force) => chatView.setToolGrid(force ?? !chatView.getState().toolGridOpen),
    getRootEl: () => shellEl,
    getState: () => ({ active, view, homeTab, activeThreadId, activeSheet, activeQuote, pendingFiles, personalizationOpen: personalization.isOpen(), chat: chatView.getState() }),
  }
  return controller
}
