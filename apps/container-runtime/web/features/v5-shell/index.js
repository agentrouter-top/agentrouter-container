import { signOutUnifiedSession } from '../../modules/signin-interface.js'
// XuZhang V5 FE-1 Shell Orchestrator (`v5-shell`).
// Composes:
//   1. AgentRouter IdentityDialog (420px porcelain, real auth APIs)
//   2. Pure 50px Topbar + Whisper Bell / 328px Notify Popover / 4s Cross-Project Toast + 288px Account Popover
//   3. Decoupled Dual-Space Left Rail (212px / 196px compact, collapsible) & Whisper 38px Subbar
//   4. Empty Workspace (4-icon file-cluster SVG + zero-file direct start) & Personal Space Drop Veil + Retry Strip
//   5. Calm Porcelain Delivery Close-Out Sheet (fires `xuzhang:trigger-inline-rating`)
//   6. Anchored Porcelain Micro-Confirmation Popover (replaces native confirm dialogs; safe DOM builders only)

import * as api from '../../modules/api.js'
import {
  getChatProjectId,
  getPreviewProject,
  getPreviewProjectId,
  setActiveLeftTab,
  setActiveSpace,
  state,
  syncChatAndPreviewProject,
} from '../../modules/state.js'
import { createConfirmPopoverController } from './confirm-popover.js'
import { createDeliveryCloseoutController } from './delivery-closeout.js'
import { clearEl, h, resolveDoc, resolveWin } from './dom-utils.js'
import { createDualSpaceRailController } from './dual-space-rail.js'
import { createIdentityDialogController } from './identity-dialog.js'
import { createV5LayoutResizersController } from './layout-resizers.js'
import { createPersonalSpaceViewController } from './personal-space-view.js'
import { createRailHoverTooltipController } from './rail-tooltip.js'
import { createTopbarPopoversController } from './topbar-popovers.js'
import { createTreeCrudController } from './tree-crud-controller.js'

const TELEMETRY_ONLY_SYNC_KINDS = new Set([
  'turn_trace', 'process_event', 'background_tasks', 'studio_status', 'coordinator_receipt',
  'text', 'card', 'card_response', 'annotation', 'annotation_batch', 'annotation_resolution', 'reply', 'event',
])

function isV5ShellEligibleRecipe(definition) {
  if (!definition) return true
  if (String(definition.id || '').trim() === 'miniprogram-devops-v1' || String(definition.metadata?.recipeFamily || '').trim() === 'miniprogram_devops') return true
  const pluginId = definition.canvasPluginId
  return pluginId !== 'sheet' && pluginId !== 'ops-canvas'
}

export function createV5ShellController(ctx = {}, opts = {}) {
  const docOverride = opts.doc || null
  const winOverride = opts.win || null
  const shellApi = opts.api || api

  let mounted = false
  let subbarHostEl = null
  let railHostEl = null
  let viewportHostEl = null
  let toastHostEl = null
  let leftChromeEl = null
  let zeroFileBusy = false

  const getDoc = () => resolveDoc(docOverride)
  const getWin = () => resolveWin(winOverride)

  function dispatchShellEvent(name, detail) {
    const w = getWin()
    if (!w || typeof w.dispatchEvent !== 'function') return false
    try {
      return w.dispatchEvent(typeof CustomEvent === 'function' ? new CustomEvent(name, { detail }) : { type: name, detail })
    } catch { return false }
  }

  function focusComposerInput() {
    const d = getDoc()
    const input = d?.getElementById?.('v5-c3-input') || d?.getElementById?.('chat-input')
    if (input && !input.disabled && typeof input.focus === 'function') { input.focus(); return true }
    return false
  }

  function resolveShellMounts() {
    const d = getDoc()
    return {
      rootEl: opts.rootEl || d?.getElementById?.('v5-shell-root') || null,
      mountsContainerEl: d?.getElementById?.('v5-workroom-mounts') || null,
      topbarMountEl: opts.topbarMountEl || d?.getElementById?.('v5-shell-topbar-mount') || null,
      railMountEl: opts.railMountEl || d?.getElementById?.('v5-shell-rail-mount') || null,
      identityMountEl:
        opts.identityMountEl || d?.getElementById?.('v5-shell-identity-dialog-mount') || null,
      accountMountEl:
        opts.accountMountEl || d?.getElementById?.('v5-shell-account-popover-mount') || null,
      notifyMountEl:
        opts.notifyMountEl || d?.getElementById?.('v5-shell-notify-popover-mount') || null,
      confirmMountEl:
        opts.confirmMountEl || d?.getElementById?.('v5-shell-confirm-popover-mount') || null,
    }
  }

  const mounts = resolveShellMounts()

  // Prepare Recessed Left Rail + Center Floating Porcelain Island (Subbar + Viewport + Toast Host) inside `#v5-shell-rail-mount`
  function ensureLeftChromeStructure() {
    const d = getDoc()
    const railAnchor = mounts.railMountEl
    if (!d || !railAnchor) return false
    if (leftChromeEl && leftChromeEl.parentNode === railAnchor) return true

    clearEl(railAnchor)
    subbarHostEl = h('div', { id: 'v5-shell-subbar-host', class: 'v5-shell-subbar-host' }, [], d)
    railHostEl = h('div', { id: 'v5-shell-rail-host', class: 'v5-shell-rail-host' }, [], d)
    viewportHostEl = h(
      'div',
      { id: 'v5-shell-viewport-host', class: 'v5-shell-viewport-host' },
      [],
      d,
    )
    toastHostEl = h('div', { id: 'v5-shell-toast-host', class: 'v5-shell-toast-host' }, [], d)

    const centerIsland = h(
      'section',
      {
        id: 'v5-shell-center-island',
        class: 'v5-center-island',
        'aria-label': '项目文档与工作画布',
      },
      [
        subbarHostEl,
        h('div', { id: 'v5-shell-main-viewport', class: 'v5-main-viewport' }, [viewportHostEl, toastHostEl], d),
      ],
      d,
    )

    const bodyRow = h(
      'div',
      { id: 'v5-shell-canvas-body', class: 'v5-canvas-body' },
      [railHostEl, centerIsland],
      d,
    )

    leftChromeEl = h(
      'div',
      { id: 'v5-shell-left-chrome', class: 'v5-shell-left-chrome' },
      [bodyRow],
      d,
    )

    railAnchor.appendChild(leftChromeEl)
    return true
  }

  ensureLeftChromeStructure()

  // 1. Anchored Porcelain Confirm Popover
  const confirmPopover = createConfirmPopoverController({
    mountEl: mounts.confirmMountEl,
    doc: docOverride,
    win: winOverride,
  })

  // 2. Authentic AgentRouter IdentityDialog
  const identityDialog = createIdentityDialogController({
    mountEl: mounts.identityMountEl,
    doc: docOverride,
    authApi: shellApi,
    onAuthSuccess: async () => {
      if (typeof ctx.refreshSessionData === 'function') {
        await ctx.refreshSessionData()
      }
      await refreshReposAndPersonalSpace()
      if (typeof ctx.enterWorkroomSmart === 'function') {
        await ctx.enterWorkroomSmart()
      } else {
        state.layer = 'workroom'
        state.viewMode = 'workroom'
      }
      sync()
    },
  })

  // Decoupled Space & Repo Switching (NEVER resets Right 40% SSE or chat!)
  async function switchSpace(nextSpace, switchOpts = {}) {
    if (nextSpace !== 'repo' && nextSpace !== 'personal') return false
    const w = getWin()
    const fn =
      (typeof w?.__switchPreviewSpace === 'function' && w.__switchPreviewSpace) ||
      (typeof ctx.switchPreviewSpace === 'function' && ctx.switchPreviewSpace)

    if (fn) {
      await fn(nextSpace, switchOpts)
    } else {
      setActiveSpace(nextSpace)
      if (nextSpace === 'personal' && switchOpts.skipFetch !== true) {
        await personalSpaceView.refreshPersonalSpaceFromApi()
      }
      dispatchShellEvent('xuzhang:preview-space-change', {
        space: nextSpace,
        projectId: getPreviewProjectId(),
        files: nextSpace === 'personal' ? state.personalSpaceFiles : state.previewFiles,
      })
    }
    sync()
    return true
  }

  async function switchRepoPreview(projectId, switchOpts = {}) {
    if (!projectId) return false
    const w = getWin()
    if (projectId !== getPreviewProjectId()) {
      state.activePreviewFile = null
      state.activeCanvasFileId = null
    }
    // If no chat project is open yet, open as initial project; otherwise strictly decouple Left Preview!
    if (!getChatProjectId() && typeof ctx.openProject === 'function') {
      await ctx.openProject(projectId)
      sync()
      return true
    }
    const fn =
      (typeof w?.__switchPreviewProject === 'function' && w.__switchPreviewProject) ||
      (typeof ctx.switchPreviewProject === 'function' && ctx.switchPreviewProject)

    if (fn) {
      await fn(projectId, switchOpts)
    } else {
      setActiveSpace('repo')
      state.previewProjectId = projectId
      const matched = (state.projects || []).find((p) => p && p.id === projectId)
      if (matched) state.previewProject = matched
      if (switchOpts.tab) setActiveLeftTab(switchOpts.tab)
      dispatchShellEvent('xuzhang:preview-space-change', {
        space: 'repo',
        projectId,
        project: state.previewProject,
      })
    }
    if (switchOpts.fileId) {
      dispatchShellEvent('xuzhang:canvas-focus', {
        view: switchOpts.tab || 'doc',
        projectId,
        fileId: switchOpts.fileId,
      })
    }
    sync()
    return true
  }

  function isV5ShellActiveNow() {
    if (!isV5ShellEligibleRecipe(state.definition)) return false
    const d = getDoc()
    if (d?.getElementById?.('app')?.classList?.contains?.('v5-shell-active')) return true
    return state.layer === 'workroom'
  }

  function selectLeftTab(nextTab) {
    setActiveLeftTab(nextTab)
    const projectId = getPreviewProjectId() || getChatProjectId()
    dualSpaceRail.setActiveItem({
      tab: nextTab,
      fileId: nextTab === 'doc' ? state.activePreviewFile?.id || null : null,
      space: 'repo',
    })
    if (nextTab === 'brief' || nextTab === 'doc' || nextTab === 'swarm') {
      dispatchShellEvent('xuzhang:canvas-focus', { view: nextTab, projectId })
      if (!mounted) sync()
      return
    }
    if (nextTab === 'versions') {
      dispatchShellEvent('xuzhang:open-versions', { projectId })
      sync()
      return
    }
    dispatchShellEvent('xuzhang:left-tab-change', { tab: nextTab, projectId })
    sync()
  }

  function selectFilePreview(file, space = 'repo') {
    if (!file) return
    state.activePreviewFile = {
      ...file,
      space,
    }
    const projectId = getPreviewProjectId() || getChatProjectId()
    if (space === 'repo' || space === 'external_ref') {
      setActiveLeftTab('doc')
    }
    dualSpaceRail.setActiveItem({
      tab: space === 'repo' || space === 'external_ref' ? 'doc' : state.activeLeftTab,
      fileId: file.id || null,
      space,
    })
    if (space === 'external_ref') {
      dispatchShellEvent('xuzhang:open-file', { file, space: 'external_ref', projectId })
      if (!mounted) sync()
      return
    }
    dispatchShellEvent('xuzhang:canvas-focus', {
      view: space === 'personal' ? 'personal' : 'doc',
      projectId,
      fileId: file.id || null,
      path: file.path || null,
      basename: file.filename || null,
      area: file.area || null,
      previewKind: file.previewKind || null,
    })
    if (space === 'repo' && !isV5ShellActiveNow() && typeof ctx.openFileInWorkspaceCanvas === 'function') {
      ctx.openFileInWorkspaceCanvas(file)
    }
    if (!mounted) sync()
  }

  async function startZeroFileProject(customTitle = '', createOpts = null) {
    if (zeroFileBusy) return null
    zeroFileBusy = true
    try {
      if (!state.me?.authenticated) {
        if (state.me?.authMode === 'oidc') {
          identityDialog.open('login')
          return null
        }
        if (typeof ctx.ensureGuestAuthenticated === 'function') {
          await ctx.ensureGuestAuthenticated()
        }
      }
      const isChat = createOpts?.kind === 'chat'
      const cleanTitle = String(customTitle || '').trim() || (isChat ? '新对话' : '未命名项目')
      const created = await shellApi.createZeroFileProject({
        title: cleanTitle,
        ...(isChat ? { kind: 'chat', initReadme: false } : {}),
        workflowMode: 'direct',
        intakeData: { entry: isChat ? 'blank_project' : 'zero_file' },
      })
      const project = created?.project
      if (!project?.id) {
        focusComposerInput()
        return null
      }

      state.projects = [project, ...(state.projects || []).filter((p) => p && p.id !== project.id)]
      if (typeof ctx.openProject === 'function') {
        await ctx.openProject(project.id, {
          prefetched: {
            detail: {
              project,
              files: [],
              events: [],
              annotations: [],
              folders: [],
              lastEventSeq: 0,
              hasOlderEvents: false,
            },
            masterDoc: { available: false },
            readme: null,
          },
        })
      } else {
        syncChatAndPreviewProject({ project, files: [], annotations: [], masterDoc: null })
        setActiveSpace('repo')
        setActiveLeftTab('brief')
      }

      if (typeof ctx.refreshProjectsOnly === 'function') {
        void ctx.refreshProjectsOnly().catch(() => {})
      }
      focusComposerInput()
      ctx.showToast?.(isChat ? '已开启新对话' : '已零资料立项建仓，请直接输入项目需求', 'ok', 3200)
      sync()
      return project
    } catch (err) {
      focusComposerInput()
      ctx.showToast?.(err?.message || '新建项目失败，已为您定位至右侧输入框', 'warn', 3600)
      return null
    } finally {
      zeroFileBusy = false
    }
  }

  async function handleSignOut() {
    try {
      await signOutUnifiedSession({ me: state.me, win: getWin() })
      await shellApi.logout()
    } catch {
      // proceed with client cleanup even if cookie already expired
    }
    state.me = { authenticated: false, isGuest: false, authMode: state.me?.authMode || 'local_account' }
    state.projects = []
    state.personalSpaceFiles = []
    state.personalSpaceGroups = []
    state.personalSpaceLooseFiles = []
    state.personalSpaceTotalBytes = 0
    state.personalSpaceUploadErrors = []
    state.crossProjectNotifications = []
    state.platformCommsUnreadCount = 0
    topbarPopovers.resetForSignOut?.()
    ctx.clearProjectDetailCache?.()
    syncChatAndPreviewProject({ project: null, files: [], annotations: [], masterDoc: null })
    if (typeof ctx.refreshSessionData === 'function') {
      await ctx.refreshSessionData().catch(() => {})
    }
    if (typeof ctx.returnToStorefrontLayer === 'function') {
      await ctx.returnToStorefrontLayer()
    }
    sync()
    ctx.showToast?.('已安全退出登录', 'info', 2600)
  }

  async function refreshReposAndPersonalSpace(refreshOpts = {}) {
    if (!state.me?.authenticated) return
    const skipRepos = Boolean(refreshOpts?.skipRepos)
    const skipPersonal = Boolean(refreshOpts?.skipPersonal)
    if (skipRepos && skipPersonal) return
    try {
      const [reposRes, psRes] = await Promise.all([
        skipRepos ? Promise.resolve(null) : shellApi.listEngineeringRepos().catch(() => null),
        skipPersonal ? Promise.resolve(null) : shellApi.listPersonalSpaceFiles().catch(() => null),
      ])
      if (Array.isArray(reposRes?.projects)) {
        state.projects = reposRes.projects
        state.__projectsHydratedAt = Date.now()
        if ('projectQuota' in reposRes) {
          state.projectQuota = reposRes.projectQuota || null
        }
      }
      if (psRes && Array.isArray(psRes.files)) {
        state.personalSpaceFiles = psRes.files
        state.personalSpaceGroups = Array.isArray(psRes.groups) ? psRes.groups : []
        state.personalSpaceLooseFiles = Array.isArray(psRes.looseFiles) ? psRes.looseFiles : []
        state.personalSpaceTotalBytes = Math.max(0, Number(psRes.totalBytes || 0) || 0)
        state.__personalSpaceHydratedAt = Date.now()
      }
    } catch {
      // Non-fatal
    }
  }

  // 3. Delivery Close-Out Sheet
  const deliveryCloseout = createDeliveryCloseoutController({
    viewportMountEl: viewportHostEl,
    doc: docOverride,
    win: winOverride,
    onBackToBrief: () => selectLeftTab('brief'),
    onConfirmRespondCard: (cardId, payload) => ctx.handleRespondCard?.(cardId, payload),
    onShowToast: (msg, tone, ms) => ctx.showToast?.(msg, tone, ms),
    onStateChange: () => sync(),
  })

  // 4. Empty Workspace + Personal Space Drop Veil & Retry Strip
  const personalSpaceView = createPersonalSpaceViewController({
    viewportMountEl: viewportHostEl,
    doc: docOverride,
    win: winOverride,
    personalApi: shellApi,
    onStartZeroFile: () => startZeroFileProject(),
    onSelectFile: (file, space) => selectFilePreview(file, space),
    onSwitchSpace: (sp, swOpts) => void switchSpace(sp, swOpts),
    onSearchChange: (nextQuery) => {
      state.railSearchQuery = String(nextQuery || '')
      sync()
    },
    onOpenConfirmPopover: (popOpts) => confirmPopover.open(popOpts),
    onDataChanged: () => sync(),
    onShowToast: (msg, tone, ms) => ctx.showToast?.(msg, tone, ms),
    getMaxFileBytes: () => state.me?.maxUploadBytes || state.definition?.limits?.maxUploadBytes,
  })

  // 5. File-Tree CRUD Orchestrator + Dual-Space Left Rail & Subbar
  let dualSpaceRail = null
  const treeCrud = createTreeCrudController({
    doc: docOverride,
    win: winOverride,
    apiClient: shellApi,
    onSync: () => sync(),
    onShowToast: (msg, tone, ms) => ctx.showToast?.(msg, tone, ms),
    onRefreshReposAndPersonal: (rOpts) => refreshReposAndPersonalSpace(rOpts),
    onExpandFolderKey: (nodeKey) => dualSpaceRail?.expandFolderKey?.(nodeKey),
    onOpenExternalRefCanvas: (extFile) => selectFilePreview(extFile, 'external_ref'),
    onInvalidateCanvasFiles: (ids) => {
      const v5Canvas = ctx.workspaceCanvas?.getV5Canvas?.() || getWin()?.__v5Canvas || null
      v5Canvas?.invalidateFiles?.(ids)
    },
    onSwitchRepoPreview: (pid) => switchRepoPreview(pid),
  })

  dualSpaceRail = createDualSpaceRailController({
    subbarMountEl: subbarHostEl,
    railMountEl: railHostEl,
    doc: docOverride,
    win: winOverride,
    treeCrud,
    onToggleRail: (collapsed) => {
      state.railCollapsed = Boolean(collapsed)
      const d = getDoc()
      d?.getElementById?.('v5-shell-canvas-body')?.classList?.toggle?.(
        'is-tree-collapsed',
        state.railCollapsed,
      )
      dispatchShellEvent('xuzhang:rail-toggle', { collapsed: state.railCollapsed })
      sync()
    },
    onSwitchSpace: (nextSpace) => void switchSpace(nextSpace),
    onSelectRepo: (projectId) => void switchRepoPreview(projectId),
    onSelectLeftTab: (tab) => selectLeftTab(tab),
    onSelectFile: (file, space) => selectFilePreview(file, space),
    onSelectPersonalFolder: (folder) => {
      personalSpaceView.setActiveFolderFilter(folder)
      renderLeftViewport()
    },
    onArchiveRepo: async (projectId, repoObj) => {
      if (typeof ctx.handleArchiveProject === 'function') {
        await ctx.handleArchiveProject(projectId, repoObj)
      } else {
        await shellApi.archiveProject(projectId)
        state.projects = (state.projects || []).filter((p) => p && p.id !== projectId)
      }
      sync()
    },
    onStartZeroFile: () => void startZeroFileProject(),
    onTriggerPersonalUpload: () => personalSpaceView.triggerFilePicker({ directory: false }),
    onFocusUploadErrors: () => {
      const strip = getDoc()?.getElementById?.('v5-upload-fault-strip')
      strip?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
    },
    onSearchChange: (nextQuery) => {
      state.railSearchQuery = String(nextQuery || '')
      sync()
    },
    onOpenConfirmPopover: (popOpts) => confirmPopover.open(popOpts),
    onShowToast: (msg, tone, ms) => ctx.showToast?.(msg, tone, ms),
    onHoverPrefetch: (file, space) => {
      if (!file?.id) return
      const projectId = getPreviewProjectId() || getChatProjectId()
      const v5Canvas = ctx.workspaceCanvas?.getV5Canvas?.() || getWin()?.__v5Canvas || null
      if (typeof v5Canvas?.prefetchFile === 'function') {
        v5Canvas.prefetchFile(file, { space, projectId })
      } else {
        dispatchShellEvent('xuzhang:canvas-prefetch', { file, space, projectId })
      }
    },
  })

  // 6. Pure 50px Topbar + Notification Bell/Popover/4s Toast + Account Popover
  const topbarPopovers = createTopbarPopoversController({
    topbarMountEl: mounts.topbarMountEl,
    accountMountEl: mounts.accountMountEl,
    notifyMountEl: mounts.notifyMountEl,
    toastHostEl,
    doc: docOverride,
    win: winOverride,
    commerceKit: ctx.commerceKit,
    onReturnStorefront: () => void ctx.returnToStorefrontLayer?.(),
    onOpenVersions: () => {
      selectLeftTab('versions')
    },
    onToggleDelivery: () => {
      if (state.activeLeftTab === 'delivery') {
        selectLeftTab('brief')
      } else {
        setActiveLeftTab('delivery')
        dispatchShellEvent('xuzhang:left-tab-change', {
          tab: 'delivery',
          projectId: getPreviewProjectId() || getChatProjectId(),
        })
        sync()
        deliveryCloseout.open()
      }
    },
    onSwitchPreviewProject: (projectId, swOpts) => void switchRepoPreview(projectId, swOpts),
    onOpenIdentityDialog: (m) => identityDialog.open(m),
    onOpenBillingModal: (tab) => {
      if (tab === 'plans' && typeof getWin()?.__v5Extras?.openPlans === 'function') { getWin().__v5Extras.openPlans(); return }
      void ctx.openCreditsModal?.(tab || 'wallet')
    },
    onOpenAccountDrawer: () => {
      void ctx.ensureVaultItemsLoaded?.()
      ctx.refreshAccountAndProjectDrawers?.()
      ctx.openDrawer?.('drawer-account')
    },
    onSignOut: handleSignOut,
    onShowToast: (msg, tone, ms) => ctx.showToast?.(msg, tone, ms),
    onReloadForUpdate: opts.onReloadForUpdate || null,
  })

  // 7. Draggable Split-Pane Resizers + Truncated Filename Porcelain Hover Tooltip
  const layoutResizers = createV5LayoutResizersController({
    doc: docOverride,
    win: winOverride,
    mountsContainerEl: mounts.mountsContainerEl,
    railHostEl,
  })
  const railTooltip = createRailHoverTooltipController({
    railHostEl,
    doc: docOverride,
    win: winOverride,
  })

  function shouldRenderShellViewport() {
    if (personalSpaceView.isDragVeilActive()) return 'veil'
    if (state.activeSpace === 'personal') return 'personal'
    const previewProj = getPreviewProject()
    if (!previewProj?.id) return 'empty'
    if (state.activeLeftTab === 'delivery') return 'delivery'
    return 'yield'
  }

  function renderLeftViewport() {
    if (!viewportHostEl) return
    const mode = shouldRenderShellViewport()
    const prevMode = viewportHostEl.dataset.v5ViewportMode
    if (
      mode === 'yield' &&
      prevMode === 'yield' &&
      viewportHostEl.classList?.contains?.('is-yielded') &&
      (!viewportHostEl.childNodes || viewportHostEl.childNodes.length === 0)
    ) {
      return
    }
    viewportHostEl.dataset.v5ViewportMode = mode
    if (mode === 'veil') {
      viewportHostEl.classList?.remove?.('is-yielded')
      personalSpaceView.renderDropVeil(viewportHostEl)
    } else if (mode === 'personal') {
      viewportHostEl.classList?.remove?.('is-yielded')
      personalSpaceView.renderPersonalSpace(viewportHostEl)
    } else if (mode === 'empty') {
      viewportHostEl.classList?.remove?.('is-yielded')
      personalSpaceView.renderEmptyWorkspace(viewportHostEl)
    } else if (mode === 'delivery') {
      viewportHostEl.classList?.remove?.('is-yielded')
      deliveryCloseout.render(viewportHostEl)
    } else {
      // Yield cleanly so FE-2 (`v5-canvas`) & FE-3 (`v5-swarm`) own the active Repo center viewport!
      if (viewportHostEl.childNodes?.length > 0) clearEl(viewportHostEl)
      viewportHostEl.classList?.add?.('is-yielded')
    }
  }

  function sync() {
    const d = getDoc()
    const eligible = isV5ShellEligibleRecipe(state.definition)
    if (mounts.mountsContainerEl && mounts.rootEl) {
      const showShell = eligible && state.layer === 'workroom'
      mounts.mountsContainerEl.classList?.toggle?.('hidden', !showShell)
      mounts.rootEl.classList?.toggle?.('hidden', !showShell)
      d?.getElementById?.('app')?.classList?.toggle?.('v5-shell-active', showShell)
    }

    const canvasBodyEl = d?.getElementById?.('v5-shell-canvas-body')
    canvasBodyEl?.classList?.toggle?.('is-tree-collapsed', Boolean(state.railCollapsed))

    topbarPopovers.sync()
    if (state.activeSpace === 'repo' && getPreviewProjectId()) {
      treeCrud.maybeHydrateProjectTree(getPreviewProjectId())
    }
    dualSpaceRail.sync()
    layoutResizers.sync()
    railTooltip.hide()
    renderLeftViewport()
  }

  function handleWindowSyncEvent(evt) {
    if (evt?.type === 'xuzhang:external-ref-action') {
      const { action, ref } = evt.detail || {}
      if (action === 'source-info' && ref) treeCrud.openSourceInfoModal(ref)
      else if (action === 'unmount' && ref) void treeCrud.unmountExternalRef(ref)
      return
    }
    if (evt?.type === 'xuzhang:open-file-versions') {
      const fid = evt?.detail?.fileId
      const target = (state.previewFiles || []).find((f) => f && f.id === fid)
      if (target) treeCrud.openFileVersions(target)
      return
    }
    if (evt?.type === 'xuzhang:v5-state-sync') {
      const kind = evt?.detail?.kind
      if (kind && TELEMETRY_ONLY_SYNC_KINDS.has(kind)) {
        // Right 40% stream/worker telemetry does not alter Topbar, Left Rail file tree, or Left Viewport!
        return
      }
      if (kind === 'swarm_board') {
        dualSpaceRail.renderSubbar()
        return
      }
      if (kind === 'file_updated') {
        void treeCrud.refreshTreeData(evt?.detail?.projectId || null)
        return
      }
    }
    if (evt?.type === 'xuzhang:preview-space-change' && evt?.detail?.space === 'repo' && evt?.detail?.projectId) {
      treeCrud.maybeHydrateProjectTree(evt.detail.projectId)
    }
    sync()
  }

  function mount() {
    if (mounted) return controller
    mounted = true
    topbarPopovers.bind()
    personalSpaceView.bindDropVeil()
    layoutResizers.mount()
    railTooltip.bind()
    const w = getWin()
    w?.addEventListener?.('xuzhang:preview-space-change', handleWindowSyncEvent)
    w?.addEventListener?.('xuzhang:canvas-focus', handleWindowSyncEvent)
    w?.addEventListener?.('xuzhang:v5-state-sync', handleWindowSyncEvent)
    w?.addEventListener?.('xuzhang:external-ref-action', handleWindowSyncEvent)
    w?.addEventListener?.('xuzhang:open-file-versions', handleWindowSyncEvent)
    sync()
    return controller
  }

  function destroy() {
    if (!mounted) return
    mounted = false
    const w = getWin()
    w?.removeEventListener?.('xuzhang:preview-space-change', handleWindowSyncEvent)
    w?.removeEventListener?.('xuzhang:canvas-focus', handleWindowSyncEvent)
    w?.removeEventListener?.('xuzhang:v5-state-sync', handleWindowSyncEvent)
    w?.removeEventListener?.('xuzhang:external-ref-action', handleWindowSyncEvent)
    w?.removeEventListener?.('xuzhang:open-file-versions', handleWindowSyncEvent)
    topbarPopovers.destroy()
    dualSpaceRail.destroy?.()
    treeCrud.destroy?.()
    personalSpaceView.destroy()
    identityDialog.destroy()
    confirmPopover.destroy()
    layoutResizers.destroy()
    railTooltip.destroy()
  }

  const controller = {
    mount,
    destroy,
    sync,
    refreshReposAndPersonalSpace,
    openIdentityDialog: (m, dialogOpts) => identityDialog.open(m, dialogOpts),
    closeIdentityDialog: () => identityDialog.close(),
    isIdentityDialogOpen: () => identityDialog.isOpen(),
    openConfirmPopover: (popOpts) => confirmPopover.open(popOpts),
    closeConfirmPopover: () => confirmPopover.close(),
    openAccountPopover: () => topbarPopovers.openAccountPopover(),
    openNotifyPopover: () => topbarPopovers.openNotifyPopover(),
    openSettingsCenter: (openOpts) => topbarPopovers.openSettingsCenter(openOpts),
    closePopovers: () => topbarPopovers.closePopovers(),
    showCrossProjectToast: (rec) => topbarPopovers.showCrossProjectToast(rec),
    dismissCrossProjectToast: () => topbarPopovers.dismissCrossToast(),
    switchSpace,
    switchRepoPreview,
    selectLeftTab,
    selectFilePreview,
    startZeroFileProject,
    startChatProject: (customTitle = '新对话') => startZeroFileProject(customTitle, { kind: 'chat' }),
    toggleRail: (force) => {
      state.railCollapsed = force !== undefined ? Boolean(force) : !state.railCollapsed
      dispatchShellEvent('xuzhang:rail-toggle', { collapsed: state.railCollapsed })
      sync()
    },
    setSearchQuery: (q) => {
      state.railSearchQuery = String(q || '')
      sync()
    },
    uploadFilesToPersonalSpace: (files) => personalSpaceView.uploadFiles(files),
    retryPersonalUploadErrors: (errorId) => personalSpaceView.retryUploadError(errorId),
    openDeliveryCloseout: () => {
      setActiveLeftTab('delivery')
      sync()
      deliveryCloseout.open()
    },
    confirmDeliveryCloseout: () => {
      const proj = getPreviewProject() || state.activeProject
      const ver =
        (state.activeReadme?.projectId === proj?.id && state.activeReadme?.version) ||
        proj?.latestVersion ||
        'v0.1'
      return deliveryCloseout.confirmDelivery(proj, ver)
    },
    renderEmptyWorkspaceInto: (targetEl) => personalSpaceView.renderEmptyWorkspace(targetEl),
    renderPersonalSpaceInto: (targetEl) => personalSpaceView.renderPersonalSpace(targetEl),
    setDragVeilForTest: (active, count) => personalSpaceView.setDragVeilForTest(active, count),
    // Sub-controllers exposed for focused testing
    identityDialog,
    confirmPopover,
    topbarPopovers,
    dualSpaceRail,
    treeCrud,
    personalSpaceView,
    deliveryCloseout,
    layoutResizers,
    railTooltip,
  }

  const w = getWin()
  if (w && opts.exposeGlobal !== false) {
    w.__v5Shell = controller
  }

  return controller
}

export {
  createConfirmPopoverController,
  createDeliveryCloseoutController,
  createDualSpaceRailController,
  createIdentityDialogController,
  createPersonalSpaceViewController,
  createTopbarPopoversController,
}
