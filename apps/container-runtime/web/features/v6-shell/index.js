// AgentRouter V6 Desktop Chat-First Shell Orchestrator (`v6-shell/index.js`).
// Composes swappable UI regions (`sidebar`, `sidebar-footer`, `topbar`, `space-view`,
// `preview-drawer`, `popovers`, `vault-view`) with clean public APIs.

import { ensureMainAssistant } from '../../modules/api/projects-chat.js'
import { setActiveSpace, state } from '../../modules/state.js'
import { h, resolveDoc, resolveWin } from '../v5-shell/dom-utils.js'
import { isV6SkinDocument } from './icons.js'
import { createV6PopoversController } from './popovers.js'
import { createV6PreviewDrawerController } from './preview-drawer.js'
import { createV6SidebarController } from './sidebar.js'
import { createV6SpaceViewController, registerSpaceRenderer, unregisterSpaceRenderer } from './space-view.js'
import { createV6StageAddons } from './stage-addons.js'
import { createV6TopbarController } from './topbar.js'
import { renderV6VaultViewInto } from './vault-view.js'

export { isV6SkinDocument, registerSpaceRenderer, unregisterSpaceRenderer }

export function createV6ShellController(ctx = {}, opts = {}) {
  const getDoc = () => resolveDoc(opts.doc)
  const getWin = () => resolveWin(opts.win)
  const getShell = () => ctx.v5Shell || getWin()?.__v5Shell || null
  const getCanvas = () => ctx.workspaceCanvas?.getV5Canvas?.() || getWin()?.__v5Canvas || null
  const getStream = () => ctx.v5Stream || getWin()?.__v5Stream || null
  const getExtras = () => ctx.v5Extras || getWin()?.__v5Extras || null

  let mounted = false, activeView = 'chat', vaultTab = 'files', sidebarCollapsed = false, mainFocus = false
  let mountsEl = null, sidebarMountEl = null, workspaceEl = null, headerMountEl = null
  let stageEl = null, spaceMountEl = null, vaultMountEl = null, vaultPrefsHostEl = null, modalPortalEl = null
  let sidebarCtrl = null, topbarCtrl = null, spaceViewCtrl = null, drawerCtrl = null, popoversCtrl = null, addonsCtrl = null

  const focusInput = () => {
    const el = getDoc()?.getElementById?.('v5-c3-input') || getDoc()?.getElementById?.('chat-input')
    if (el && !el.disabled) el.focus?.()
  }

  async function startNewChat() {
    popoversCtrl?.close?.()
    activeView = 'chat'
    mainFocus = false
    if (!drawerCtrl?.isPinned?.()) drawerCtrl?.closePreviewDrawer?.()
    const sh = getShell()
    if (typeof sh?.startChatProject === 'function') await sh.startChatProject('新对话')
    else await sh?.startZeroFileProject?.('新对话')
    sync()
    focusInput()
  }

  async function selectProject(projectId) {
    if (!projectId) return
    popoversCtrl?.close?.()
    mainFocus = false
    if (activeView === 'vault') activeView = 'chat'
    if (ctx.openProject) await ctx.openProject(projectId)
    else await getShell()?.switchRepoPreview?.(projectId)
    sync()
  }

  async function selectMain() {
    popoversCtrl?.close?.()
    mainFocus = true
    activeView = 'chat'
    if (!drawerCtrl?.isPinned?.()) drawerCtrl?.closePreviewDrawer?.()
    const ensureFn = opts.ensureMainFn || (typeof ctx.openProject === 'function' ? ensureMainAssistant : null)
    if (typeof ensureFn === 'function') {
      try {
        const proj = (await ensureFn())?.project
        if (proj?.id) {
          state.projects = [proj, ...(state.projects || []).filter((p) => p && p.id !== proj.id)]
          if (ctx.openProject) await ctx.openProject(proj.id)
          else await getShell()?.switchRepoPreview?.(proj.id)
          mainFocus = true
        }
      } catch { /* graceful fallback */ }
    }
    sync(); focusInput()
  }

  function openVault(tab = 'files') {
    popoversCtrl?.close?.()
    activeView = 'vault'
    vaultTab = tab === 'preferences' ? 'preferences' : 'files'
    setActiveSpace('personal')
    void getShell()?.refreshReposAndPersonalSpace?.({ skipRepos: true, skipPersonal: false })?.then?.(sync)
    sync()
  }

  function openProfile() {
    popoversCtrl?.close?.()
    const sh = getShell()
    if (!sh) return
    if (sh.topbarPopovers?.isAccountOpen?.()) { sh.closePopovers?.(); return }
    sh.openAccountPopover?.()
    getDoc()?.getElementById?.('v5-acct-popover')?.classList?.add?.('is-v6-sidebar-anchored')
  }

  async function sendFromSpace(text) {
    const clean = String(text || '').trim()
    if (!clean) return
    activeView = 'chat'
    sync()
    const st = getStream()
    if (st?.handleComposerSubmit) await st.handleComposerSubmit(clean)
    else await ctx.handleSendTextMessage?.(clean)
    sync()
  }

  function uploadToSpace() {
    const d = getDoc()
    if (!d) return
    const input = h('input', {
      type: 'file', multiple: true, class: 'v5-sr-only',
      on: {
        change: (e) => {
          const picked = Array.from(e.target?.files || [])
          input.remove?.()
          if (picked.length) void ctx.handleUploadProjectFiles?.(picked)?.then?.(sync)
        },
      },
    }, [], d)
    d.body?.appendChild?.(input)
    input.click?.()
  }

  function ensureLayout() {
    const d = getDoc()
    mountsEl = opts.mountsEl || d?.getElementById?.('v5-workroom-mounts') || null
    if (!d || !mountsEl) return false
    if (workspaceEl?.parentNode === mountsEl) return true

    sidebarMountEl = h('div', { id: 'v6-sidebar-mount' }, [], d)
    headerMountEl = h('div', { id: 'v6-header-mount' }, [], d)
    spaceMountEl = h('div', { id: 'v6-space-view-mount', class: 'v6-space-shell hidden' }, [], d)
    vaultMountEl = h('div', { id: 'v6-vault-view-mount', class: 'v6-vault-shell hidden' }, [], d)
    stageEl = h('div', { id: 'v6-workspace-stage', class: 'v6-stage' }, [spaceMountEl, vaultMountEl], d)
    workspaceEl = h('div', { id: 'v6-workspace-shell', class: 'v6-workspace' }, [headerMountEl, stageEl], d)
    modalPortalEl = h('div', { id: 'v6-modal-portal', class: 'v6-modal-portal hidden' }, [], d)
    mountsEl.append(sidebarMountEl, workspaceEl, modalPortalEl)

    popoversCtrl = createV6PopoversController({
      doc: opts.doc, win: opts.win, storageOverride: opts.storageOverride,
      onMain: selectMain, onProj: selectProject, onNew: startNewChat,
      onFile: (file) => drawerCtrl?.openPreviewDrawer?.({ file, mode: 'read' }),
      onPendingDecision: (item) => addonsCtrl?.jumpToPendingDecision?.(item),
      isPendingLoading: () => Boolean(addonsCtrl?.isPendingDecisionsLoading?.()),
      onSwarm: () => {
        drawerCtrl?.openPreviewDrawer?.({ tab: 'current', mode: 'read', skipCanvasLoad: true })
        const w = getWin()
        w?.dispatchEvent?.(typeof CustomEvent === 'function'
          ? new CustomEvent('xuzhang:canvas-focus', { detail: { view: 'swarm' } })
          : { type: 'xuzhang:canvas-focus', detail: { view: 'swarm' } })
      },
    })

    sidebarCtrl = createV6SidebarController({
      mountEl: sidebarMountEl, doc: opts.doc,
      onHome: () => { if (state.definition?.canvasPolicy?.storefrontEnabled !== false) void ctx.returnToStorefrontLayer?.() },
      onNew: startNewChat, onMain: selectMain, onProj: selectProject,
      onVault: () => openVault('files'), onProfile: openProfile,
    })

    topbarCtrl = createV6TopbarController({
      mountEl: headerMountEl, doc: opts.doc,
      onToggleSide: () => toggleSidebar(),
      onSwitchProj: (a) => popoversCtrl?.open?.('projects', a),
      onView: setActiveView,
      onTasks: (a) => popoversCtrl?.open?.('tasks', a),
      onPending: (a) => { if (popoversCtrl?.getOpenType?.() === 'pending') { popoversCtrl.close(); return } void addonsCtrl?.refreshPendingDecisions?.(); popoversCtrl?.open?.('pending', a) },
      onDrawer: () => (drawerCtrl?.isOpen?.() ? drawerCtrl.closePreviewDrawer() : drawerCtrl?.openPreviewDrawer?.({ mode: 'read' })),
      onReload: () => ctx.reloadPreservingWorkspaceState?.(),
    })

    spaceViewCtrl = createV6SpaceViewController({
      mountEl: spaceMountEl, doc: opts.doc, ctx, devopsFetchFn: opts.devopsFetchFn || null,
      onVault: () => openVault('files'),
      onFile: (file, mode) => drawerCtrl?.openPreviewDrawer?.({
        file, source: 'space', mode: mode === 'compare' ? 'compare' : 'read', tab: mode === 'history' ? 'history' : 'current',
      }),
      onSend: sendFromSpace, onUpload: uploadToSpace,
    })

    drawerCtrl = createV6PreviewDrawerController({
      hostEl: mountsEl, doc: opts.doc, win: opts.win, getCanvas,
      getWsCanvas: () => ctx.workspaceCanvas || null,
      onPicker: (a) => popoversCtrl?.open?.('files', a),
      onChange: () => { sync(); opts.onStateSync?.() },
    })
    drawerCtrl.ensureStructure()
    addonsCtrl = createV6StageAddons({
      mountsEl, stageEl, doc: opts.doc, win: opts.win, ctx, opts,
      getActiveView: () => activeView,
      onSelectProject: selectProject, onSetChatView: () => setActiveView('chat'),
      onSync: () => { sync(); opts.onStateSync?.() },
    })
    addonsCtrl.mount()
    return true
  }

  function reparentMounts() {
    const d = getDoc()
    if (!d || !stageEl) return
    const sr = d.getElementById?.('v5-stream-root')
    if (sr && sr.parentNode !== stageEl) stageEl.insertBefore(sr, spaceMountEl || null)
    const db = drawerCtrl?.getBodyEl?.()
    const vp = d.getElementById?.('v5-shell-main-viewport')
    if (db && vp && vp.parentNode !== db) db.appendChild(vp)

    const em = d.getElementById?.('v5-extras-viewport-mount')
    const ov = getExtras()?.getActiveOverlay?.() || null
    if (!em || !modalPortalEl) return
    if (ov === 'plans') {
      modalPortalEl.classList?.remove?.('hidden')
      if (em.parentNode !== modalPortalEl) modalPortalEl.appendChild(em)
    } else {
      modalPortalEl.classList?.add?.('hidden')
      if (ov === 'preferences' && activeView === 'vault' && vaultPrefsHostEl) {
        if (em.parentNode !== vaultPrefsHostEl) vaultPrefsHostEl.appendChild(em)
      } else if (vp && em.parentNode !== vp) {
        vp.insertBefore(em, d.getElementById?.('v5-shell-toast-host') || null)
      }
    }
  }

  function setActiveView(v) {
    if (!['chat', 'space', 'vault'].includes(v)) return
    activeView = v
    if (v !== 'vault' && state.activeSpace === 'personal') setActiveSpace('repo')
    sync()
    opts.onStateSync?.()
  }

  function toggleSidebar(force = undefined) {
    sidebarCollapsed = force !== undefined ? Boolean(force) : !sidebarCollapsed
    sync()
    return sidebarCollapsed
  }

  function sync() {
    if (!ensureLayout()) return
    const d = getDoc()
    const appEl = d?.getElementById?.('app')
    const active = Boolean(state.layer === 'workroom' && appEl?.classList?.contains?.('v5-shell-active'))
    appEl?.classList?.toggle?.('v6-shell-active', active)
    mountsEl?.classList?.toggle?.('v6-mode', active)
    mountsEl?.classList?.toggle?.('is-sidebar-collapsed', sidebarCollapsed)
    if (!active) return

    reparentMounts()
    d.getElementById?.('v5-stream-root')?.classList?.toggle?.('hidden', activeView !== 'chat')
    spaceMountEl?.classList?.toggle?.('hidden', activeView !== 'space')
    vaultMountEl?.classList?.toggle?.('hidden', activeView !== 'vault')

    sidebarCtrl?.render?.({ activeView, mainFocus })
    topbarCtrl?.render?.({ activeView, sidebarCollapsed, drawerOpen: Boolean(drawerCtrl?.isOpen?.()) })
    popoversCtrl?.refresh?.('pending')
    if (activeView === 'space') spaceViewCtrl?.render?.()
    if (activeView === 'vault') {
      vaultPrefsHostEl = renderV6VaultViewInto(vaultMountEl, d, {
        vaultTab, shell: getShell(), extras: getExtras(),
        onBack: () => setActiveView('chat'),
        onTab: (t) => { vaultTab = t; sync() },
      }).prefsHostEl
    }
    drawerCtrl?.sync?.()
  }

  const onOpenEvt = (e) => drawerCtrl?.openPreviewDrawer?.(e?.detail || {})
  const onKey = (e) => {
    if (e?.key !== 'Escape' || e.defaultPrevented) return
    if (addonsCtrl?.getPersonalizationOpen?.()) { e.preventDefault?.(); addonsCtrl.closePersonalization(); return }
    if (popoversCtrl?.isOpen?.()) { e.preventDefault?.(); popoversCtrl.close(); return }
    if (drawerCtrl?.isOpen?.() && !drawerCtrl?.isPinned?.()) { e.preventDefault?.(); drawerCtrl.closePreviewDrawer() }
  }

  function mount() {
    if (mounted) return controller
    mounted = true
    ensureLayout()
    getWin()?.addEventListener?.('ar:open-preview-drawer', onOpenEvt)
    getDoc()?.addEventListener?.('keydown', onKey)
    sync()
    return controller
  }

  function destroy() {
    if (!mounted) return
    mounted = false
    getWin()?.removeEventListener?.('ar:open-preview-drawer', onOpenEvt)
    getDoc()?.removeEventListener?.('keydown', onKey)
    addonsCtrl?.destroy?.(); popoversCtrl?.destroy?.(); drawerCtrl?.destroy?.(); spaceViewCtrl?.destroy?.(); topbarCtrl?.destroy?.(); sidebarCtrl?.destroy?.()
    addonsCtrl = null
    sidebarMountEl?.remove?.(); workspaceEl?.remove?.(); modalPortalEl?.remove?.()
    mountsEl?.classList?.remove?.('v6-mode', 'is-sidebar-collapsed', 'is-drawer-open', 'is-drawer-pinned')
    getDoc()?.getElementById?.('app')?.classList?.remove?.('v6-shell-active')
  }

  const controller = {
    mount, destroy, sync, setActiveView, toggleSidebar,
    getActiveView: () => activeView,
    isSidebarCollapsed: () => sidebarCollapsed,
    openPreviewDrawer: (o) => drawerCtrl?.openPreviewDrawer?.(o) ?? false,
    closePreviewDrawer: () => drawerCtrl?.closePreviewDrawer?.() ?? false,
    togglePin: (f) => drawerCtrl?.togglePin?.(f) ?? false,
    isDrawerOpen: () => Boolean(drawerCtrl?.isOpen?.()),
    isDrawerPinned: () => Boolean(drawerCtrl?.isPinned?.()),
    getDrawerState: () => drawerCtrl?.getState?.() || { open: false, pinned: false },
    openPersonalization: (e) => addonsCtrl?.openPersonalization?.(e) ?? false,
    closePersonalization: () => addonsCtrl?.closePersonalization?.() ?? false,
    getPersonalizationOpen: () => Boolean(addonsCtrl?.getPersonalizationOpen?.()),
    getChatDropIntake: () => addonsCtrl?.getChatDropIntake?.() || null,
    refreshPendingDecisions: (o) => addonsCtrl?.refreshPendingDecisions?.(o),
    registerSpaceRenderer, unregisterSpaceRenderer, openVault, startNewChat, selectProject,
  }

  if (getWin() && opts.exposeGlobal !== false) getWin().__v6Shell = controller
  return controller
}
