// AgentRouter V6 Desktop Chat-First Shell Orchestrator (`v6-shell/index.js`).
// Composes swappable UI regions (`sidebar`, `sidebar-footer`, `topbar`, `space-view`,
// `preview-drawer`, `popovers`, `vault-view`, `nav-actions`) with clean public APIs.

import { setActiveSpace, state } from '../../modules/state.js'
import { h, resolveDoc, resolveWin } from '../v5-shell/dom-utils.js'
import { isV6SkinDocument } from './icons.js'
import { createV6NavActions } from './nav-actions.js'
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

  let mounted = false, activeView = 'chat', vaultTab = 'files', sidebarCollapsed = false, mainFocus = false, busyAction = ''
  let mountsEl = null, sidebarMountEl = null, workspaceEl = null, headerMountEl = null
  let stageEl = null, spaceMountEl = null, vaultMountEl = null, vaultPrefsHostEl = null, modalPortalEl = null
  let sidebarCtrl = null, topbarCtrl = null, spaceViewCtrl = null, drawerCtrl = null, popoversCtrl = null, addonsCtrl = null

  const navActions = createV6NavActions({
    ctx,
    opts,
    getDoc,
    getShell,
    getStream,
    getDrawer: () => drawerCtrl,
    getPopovers: () => popoversCtrl,
    getViewState: () => ({ activeView, vaultTab, mainFocus, busyAction }),
    setViewState: (patch) => {
      if (patch.activeView !== undefined) activeView = patch.activeView
      if (patch.vaultTab !== undefined) vaultTab = patch.vaultTab
      if (patch.mainFocus !== undefined) mainFocus = patch.mainFocus
      if (patch.busyAction !== undefined) busyAction = patch.busyAction
    },
    onSync: () => sync(),
  })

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
      onFile: (file) => drawerCtrl?.openPreviewDrawer?.({ file, mode: 'read' }),
      onPendingDecision: (item) => addonsCtrl?.jumpToPendingDecision?.(item),
      isPendingLoading: () => Boolean(addonsCtrl?.isPendingDecisionsLoading?.()),
    })

    sidebarCtrl = createV6SidebarController({
      mountEl: sidebarMountEl, doc: opts.doc,
      onHome: navActions.onHome,
      onNew: navActions.startNewChat,
      onNewSpace: navActions.startNewSpace,
      onMain: navActions.selectMain,
      onProj: navActions.selectProject,
      onProfile: navActions.openProfile,
    })

    topbarCtrl = createV6TopbarController({
      mountEl: headerMountEl, doc: opts.doc,
      onToggleSide: () => toggleSidebar(),
      onView: setActiveView,
      onPending: (a) => {
        if (popoversCtrl?.getOpenType?.() === 'pending') { popoversCtrl.close(); return }
        void addonsCtrl?.refreshPendingDecisions?.()
        popoversCtrl?.open?.('pending', a)
      },
      onReload: () => ctx.reloadPreservingWorkspaceState?.(),
    })

    spaceViewCtrl = createV6SpaceViewController({
      mountEl: spaceMountEl, doc: opts.doc, ctx, devopsFetchFn: opts.devopsFetchFn || null,
      onVault: () => navActions.openVault('files'),
      onFile: (file, mode) => drawerCtrl?.openPreviewDrawer?.({
        file, source: 'space', mode: mode === 'compare' ? 'compare' : 'read', tab: mode === 'history' ? 'history' : 'current',
      }),
      onSend: navActions.sendFromSpace, onUpload: navActions.uploadToSpace,
    })

    drawerCtrl = createV6PreviewDrawerController({
      hostEl: mountsEl, doc: opts.doc, win: opts.win, getCanvas,
      fetchFileDiff: opts.fetchFileDiff,
      onPicker: (a) => popoversCtrl?.open?.('files', a),
      onChange: () => { sync(); opts.onStateSync?.() },
    })
    drawerCtrl.ensureStructure()
    addonsCtrl = createV6StageAddons({
      mountsEl, stageEl, doc: opts.doc, win: opts.win, ctx, opts,
      getActiveView: () => activeView,
      onSelectProject: navActions.selectProject, onSetChatView: () => setActiveView('chat'),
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

    sidebarCtrl?.render?.({ activeView, mainFocus, busyAction })
    topbarCtrl?.render?.({ activeView, mainFocus, sidebarCollapsed, drawerOpen: Boolean(drawerCtrl?.isOpen?.()) })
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
    registerSpaceRenderer, unregisterSpaceRenderer,
    openVault: navActions.openVault,
    startNewChat: navActions.startNewChat,
    startNewSpace: navActions.startNewSpace,
    selectProject: navActions.selectProject,
    selectMain: navActions.selectMain,
  }

  if (getWin() && opts.exposeGlobal !== false) getWin().__v6Shell = controller
  return controller
}
