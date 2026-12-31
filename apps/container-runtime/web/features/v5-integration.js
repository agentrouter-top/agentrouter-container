// XuZhang V5 Integration Orchestrator (`web/features/v5-integration.js`).
// Stitches all 5 disjoint Wave 2 UI modules into one cohesive 60% / 40% porcelain workroom:
//   - FE-1 `v5-shell`  (Pure 50px Topbar, Dual-Space Rail, IdentityDialog, Popovers, Empty/Personal/Delivery)
//   - FE-2 `v5-canvas` (Universal README.md, Rigid 794x1123 A4, Non-Word Viewers, Version History & Diff)
//   - FE-3 `v5-swarm`  (Left 60% Hybrid Magazine x Paper-CLI Swarm Board)
//   - FE-4 `v5-stream` (Right 40% Pure-White S2-D Stream, Heartbeat/T1, Q3/R1, C3 Pill, A3-L1 Console)
//   - FE-5 `v5-extras` (Plans & Quotas, Swarm Calm Gate, Quota Guards, Preferences Doc, Share Popover & Guest A4)
// Uses pure DOM element composition only (zero raw HTML string injection or native blocking dialogs).

import {
  getChatProjectId,
  getPreviewProject,
  getPreviewProjectId,
  setActiveLeftTab,
  setActiveSpace,
  state,
} from '../modules/state.js'
import { bootstrapV5Artifacts } from './v5-artifacts/index.js'
import { bootstrapV5EvidenceLedger } from './v5-evidence-ledger/index.js'
import { bootstrapLazyV5DocGovernance, bootstrapLazyV5Meetings } from './v5-lazy-features.js'
import { createV6MobileShell } from './v6-mobile/index.js'
import { createV6ShellController, isV6SkinDocument } from './v6-shell/index.js'

const PORTAL_MOUNT_IDS = [
  'v5-shell-identity-dialog-mount',
  'v5-shell-account-popover-mount',
  'v5-shell-notify-popover-mount',
  'v5-shell-confirm-popover-mount',
]

const TELEMETRY_ONLY_SYNC_KINDS = new Set([
  'turn_trace',
  'process_event',
  'background_tasks',
  'studio_status',
  'coordinator_receipt',
  'text',
  'card',
  'card_response',
  'annotation',
  'annotation_batch',
  'annotation_resolution',
  'reply',
  'event',
])

export function createV5Integration(ctx = {}, opts = {}) {
  const doc = opts.doc || (typeof document !== 'undefined' ? document : null)
  const win = opts.win || (typeof window !== 'undefined' ? window : null)

  let mounted = false
  let syncing = false
  let personalFilePreviewActive = false
  let suspendAutoCanvasLoad = false
  let lastCanvasLoadKey = ''
  let lastRefreshedSubject = null
  let extrasViewportMountEl = null
  let accountPopoverObserver = null
  let shellAnchorsObserver = null
  let extrasOverlayObserver = null
  let syncingAccountPopover = false
  let syncingShellAnchors = false
  let lastObservedExtrasOverlay = null
  let stateSyncRafId = null
  let pendingStateSyncSkipExtras = true
  let lastSyncedRailCollapsed = Boolean(state.railCollapsed)
  let railCollapsedBeforeLastToggle = Boolean(state.railCollapsed)
  let v6Shell = null
  let v6Mobile = null
  let mobileMountEl = null
  let mobileAdapter = null

  function ensureMobileMountSlot() {
    if (mobileMountEl && mobileMountEl.parentNode) return mobileMountEl
    mobileMountEl = getEl('v6-mobile-mount')
    if (!mobileMountEl && doc && typeof doc.createElement === 'function') {
      const mounts = getEl('v5-workroom-mounts')
      if (mounts && typeof mounts.appendChild === 'function') {
        mobileMountEl = doc.createElement('div')
        mobileMountEl.id = 'v6-mobile-mount'
        mobileMountEl.className = 'v6-mobile-mount hidden'
        mobileMountEl.setAttribute?.('data-v6-mobile-slot', 'true')
        mounts.appendChild(mobileMountEl)
      }
    }
    return mobileMountEl
  }

  function isMobileViewport() {
    return Boolean(win && typeof win.innerWidth === 'number' && win.innerWidth > 0 && win.innerWidth < 768)
  }

  function syncMobileViewport() {
    const el = ensureMobileMountSlot()
    const mounts = getEl('v5-workroom-mounts')
    const active = Boolean(mobileAdapter && isMobileViewport() && isV5ShellActive())
    if (mounts) {
      if (active) mounts.setAttribute?.('data-v6-mobile-active', '1')
      else mounts.removeAttribute?.('data-v6-mobile-active')
    }
    setClass(el, 'hidden', !active)
    mobileAdapter?.syncViewport?.({ active, width: win?.innerWidth || 0, mountEl: el, v6Shell })
    return active
  }

  function setClass(el, cls, want) {
    if (!el?.classList) return false
    const has = Boolean(el.classList.contains?.(cls))
    const next = Boolean(want)
    if (has === next) return false
    if (typeof el.classList.toggle === 'function') {
      el.classList.toggle(cls, next)
    } else if (next) {
      el.classList.add?.(cls)
    } else {
      el.classList.remove?.(cls)
    }
    return true
  }

  function getEl(id) {
    return doc?.getElementById?.(id) || null
  }

  function getShell() {
    return ctx.v5Shell || win?.__v5Shell || null
  }

  function getCanvas() {
    return ctx.workspaceCanvas?.getV5Canvas?.() || win?.__v5Canvas || null
  }

  function getSwarm() {
    return ctx.teamBoardKit?.getHybridBoard?.() || win?.__v5Swarm || null
  }

  function getStream() {
    return ctx.v5Stream || win?.__v5Stream || null
  }

  function getExtras() {
    return ctx.v5Extras || win?.__v5Extras || null
  }

  function getArtifacts() {
    return ctx.v5Artifacts || win?.__v5Artifacts || null
  }

  function getMeetings() {
    return ctx.v5Meetings || win?.__v5Meetings || null
  }

  function getDocGovernance() {
    return ctx.v5DocGovernance || win?.__v5DocGovernance || null
  }
  const getEvidenceLedger = () => ctx.v5EvidenceLedger || win?.__v5EvidenceLedger || null

  function isV5ShellActive() {
    const appEl = getEl('app')
    return Boolean(
      state.layer === 'workroom' &&
        appEl &&
        appEl.classList?.contains?.('v5-shell-active'),
    )
  }

  /**
   * 1. Move fixed-position dialog & popover mount anchors directly onto `document.body` so
   *    `IdentityDialog` works seamlessly over `#layer-storefront` (when `#app` is hidden) and
   *    popovers never interfere with the `#v5-workroom-mounts` 60/40 CSS Grid.
   * 2. Move `#v5-canvas-root`, `#v5-swarm-root`, and dedicated `#v5-extras-viewport-mount`
   *    directly inside `#v5-shell-main-viewport` (before `#v5-shell-toast-host`) so Left 60%
   *    cleanly switches between Shell views, Canvas views, Hybrid Swarm Board, and FE-5 overlays.
   */
  function stitchDomSlots() {
    if (!doc) return false
    const body = doc.body
    if (body && typeof body.appendChild === 'function') {
      for (const id of PORTAL_MOUNT_IDS) {
        const node = getEl(id)
        if (node && node.parentNode !== body) {
          node.classList?.add?.('v5-portal-mount')
          body.appendChild(node)
        }
      }
    }

    const mainViewport = getEl('v5-shell-main-viewport')
    if (mainViewport && typeof mainViewport.insertBefore === 'function') {
      const toastHost = getEl('v5-shell-toast-host')
      const canvasRoot = getEl('v5-canvas-root')
      const swarmRoot = getEl('v5-swarm-root')
      if (canvasRoot && canvasRoot.parentNode !== mainViewport) {
        canvasRoot.classList?.add?.('v5-integrated-viewport-pane')
        mainViewport.insertBefore(canvasRoot, toastHost || null)
      }
      if (swarmRoot && swarmRoot.parentNode !== mainViewport) {
        swarmRoot.classList?.add?.('v5-integrated-viewport-pane')
        mainViewport.insertBefore(swarmRoot, toastHost || null)
      }
      if (!extrasViewportMountEl || extrasViewportMountEl.parentNode !== mainViewport) {
        extrasViewportMountEl = getEl('v5-extras-viewport-mount')
        if (!extrasViewportMountEl && typeof doc.createElement === 'function') {
          extrasViewportMountEl = doc.createElement('div')
          extrasViewportMountEl.id = 'v5-extras-viewport-mount'
          extrasViewportMountEl.className = 'v5-mount-slot v5-integrated-viewport-pane hidden'
        }
        if (extrasViewportMountEl && extrasViewportMountEl.parentNode !== mainViewport) {
          extrasViewportMountEl.classList?.add?.('v5-integrated-viewport-pane')
          mainViewport.insertBefore(extrasViewportMountEl, toastHost || null)
        }
      }
    }
    getShell()?.layoutResizers?.sync?.()
    return true
  }

  function ensureCanvasLoadedForActiveTab(projectId, tab) {
    const canvas = getCanvas()
    if (!canvas || !projectId) return
    const currentCanvasState = canvas.getState?.()
    const effectiveFileId =
      tab === 'doc'
        ? state.activePreviewFile?.id || currentCanvasState?.file?.id || ''
        : ''
    const desiredKey = `${projectId}:${tab}:${effectiveFileId}`
    if (lastCanvasLoadKey === desiredKey) return

    if (
      tab === 'brief' &&
      currentCanvasState?.view === 'brief' &&
      lastCanvasLoadKey.startsWith(`${projectId}:brief:`)
    ) {
      lastCanvasLoadKey = desiredKey
      return
    }

    if (
      tab === 'doc' &&
      currentCanvasState?.view === 'doc' &&
      ((!state.activePreviewFile?.id && Boolean(currentCanvasState?.file?.id)) ||
        (Boolean(state.activePreviewFile?.id) &&
          currentCanvasState?.file?.id === state.activePreviewFile.id)) &&
      lastCanvasLoadKey.startsWith(`${projectId}:doc:`)
    ) {
      lastCanvasLoadKey = desiredKey
      return
    }

    if (
      state.activeSpace === 'repo' &&
      currentCanvasState?.view === 'file' &&
      Boolean(currentCanvasState?.file?.id) &&
      currentCanvasState.file.id === state.activePreviewFile?.id &&
      (tab === 'doc' || tab === 'brief')
    ) {
      lastCanvasLoadKey = desiredKey
      return
    }

    lastCanvasLoadKey = desiredKey
    if (tab === 'versions') {
      void canvas.openVersions?.(projectId)
    } else if (tab === 'doc') {
      const targetPreviewFile =
        state.activePreviewFile?.id &&
        (state.previewFiles || []).some((f) => f && f.id === state.activePreviewFile.id)
          ? state.activePreviewFile
          : null
      if (!targetPreviewFile && state.activePreviewFile && state.activeSpace === 'repo' && !state.activePreviewFile.isExternalRef) {
        state.activePreviewFile = null
      }
      void canvas.openRigidA4Doc?.(targetPreviewFile, { projectId })
    } else {
      void canvas.openBrief?.(projectId)
    }
  }

  function syncSurfaceVisibility({
    skipShellSync = false,
    skipExtrasSync = false,
    skipCanvasLoad = false,
    skipStreamSync = false,
  } = {}) {
    if (syncing) return
    syncing = true
    try {
      stitchDomSlots()

      const shell = getShell()
      if (!skipShellSync) {
        shell?.sync?.()
      }

      const extras = getExtras()
      const active = isV5ShellActive()
      const shellViewportHost = getEl('v5-shell-viewport-host')
      const canvasRoot = getEl('v5-canvas-root')
      const swarmRoot = getEl('v5-swarm-root')
      const streamRoot = getEl('v5-stream-root')
      const extrasMount = extrasViewportMountEl || getEl('v5-extras-viewport-mount')

      if (!active) {
        setClass(canvasRoot, 'hidden', true)
        setClass(swarmRoot, 'hidden', true)
        setClass(streamRoot, 'hidden', true)
        setClass(extrasMount, 'hidden', true)
        v6Shell?.sync?.()
        v6Mobile?.sync?.()
        syncMobileViewport()
        return
      }

      if (v6Shell) {
        v6Shell.sync()
      } else {
        // Legacy V5: Right 40% pure-white stream & bottom dock stays continuously alive.
        setClass(streamRoot, 'hidden', false)
      }
      v6Mobile?.sync?.()
      syncMobileViewport()
      if (!skipStreamSync) {
        getStream()?.syncFromState?.()
      }

      // Re-attach FE-5 topbar share anchor, pinned Preferences rail entry, Account Popover plans link,
      // Swarm tab lock & Quota Guard hosts right after shell DOM sync!
      // Whenever `shell.sync()` ran (`!skipShellSync`), always re-sync FE-5 anchors under our `syncing` guard.
      if (!skipExtrasSync) {
        extras?.sync?.()
      }
      if (!skipExtrasSync || !skipShellSync) {
        getArtifacts()?.sync?.()
        getMeetings()?.sync?.()
        getDocGovernance()?.sync?.()
        getEvidenceLedger()?.sync?.()
      }

      const activeExtrasOverlay = extras?.getActiveOverlay?.() || null
      if (activeExtrasOverlay !== 'plans') {
        lastSyncedRailCollapsed = Boolean(state.railCollapsed)
      }
      if (activeExtrasOverlay === 'plans') {
        // Locked U1 Billing Modal floats centered over the untouched workroom!
        // Keep #v5-extras-viewport-mount visible as a fixed modal portal WITHOUT hiding center canvas/swarm/rail!
        setClass(extrasMount, 'is-plans-modal-open', true)
        setClass(extrasMount, 'hidden', false)
        setClass(shellViewportHost, 'is-extras-overlay', false)
        v6Shell?.sync?.()
      } else if (activeExtrasOverlay) {
        // In-canvas FE-5 overlay owns Left Center Desk (`preferences` | `swarm-gate`)
        setClass(extrasMount, 'is-plans-modal-open', false)
        setClass(shellViewportHost, 'is-extras-overlay', true)
        setClass(shellViewportHost, 'is-personal-file-overlay', false)
        setClass(canvasRoot, 'hidden', true)
        setClass(swarmRoot, 'hidden', true)
        setClass(extrasMount, 'hidden', false)
        if (v6Shell && activeExtrasOverlay === 'preferences' && v6Shell.getActiveView?.() !== 'vault') {
          v6Shell.openVault?.('preferences')
        } else {
          v6Shell?.sync?.()
        }
        return
      } else {
        setClass(extrasMount, 'is-plans-modal-open', false)
        setClass(shellViewportHost, 'is-extras-overlay', false)
        setClass(extrasMount, 'hidden', true)
        v6Shell?.sync?.()
      }

      // V6 Desktop Chat-First: Right Document/Diff Drawer stays CLOSED by default until explicitly opened.
      if (v6Shell && !v6Shell.isDrawerOpen?.()) {
        setClass(canvasRoot, 'hidden', true)
        setClass(swarmRoot, 'hidden', true)
        return
      }

      const previewProj = getPreviewProject() || state.activeProject
      const previewProjectId = getPreviewProjectId() || getChatProjectId() || previewProj?.id || null
      const viewportMode = shellViewportHost?.dataset?.v5ViewportMode || ''
      const isShellYielded =
        viewportMode === 'yield' ||
        Boolean(shellViewportHost?.classList?.contains?.('is-yielded'))

      if (
        state.activeSpace === 'personal' &&
        personalFilePreviewActive &&
        viewportMode !== 'veil'
      ) {
        // Show FE-2 non-word/A4 preview for a clicked Personal Space material
        setClass(shellViewportHost, 'is-personal-file-overlay', true)
        setClass(canvasRoot, 'hidden', false)
        setClass(swarmRoot, 'hidden', true)
        return
      }

      setClass(shellViewportHost, 'is-personal-file-overlay', false)

      if (!isShellYielded) {
        // FE-1 shell owns Left Center Desk (Empty Workspace, Personal Space overview, Drop Veil, Delivery Close-Out)
        setClass(canvasRoot, 'hidden', true)
        setClass(swarmRoot, 'hidden', true)
        return
      }

      // Active Engineering Repo — yield cleanly to FE-3 Swarm Board or FE-2 Canvas
      const tab = state.activeLeftTab || 'brief'
      if (tab === 'swarm') {
        setClass(canvasRoot, 'hidden', true)
        setClass(swarmRoot, 'hidden', false)
        getSwarm()?.render?.()
      } else {
        setClass(swarmRoot, 'hidden', true)
        setClass(canvasRoot, 'hidden', false)
        if (!skipCanvasLoad && !suspendAutoCanvasLoad) {
          ensureCanvasLoadedForActiveTab(previewProjectId, tab)
        }
      }
    } finally {
      extrasOverlayObserver?.takeRecords?.()
      shellAnchorsObserver?.takeRecords?.()
      accountPopoverObserver?.takeRecords?.()
      syncing = false
    }
  }

  function closeBlockingExtrasOverlay() {
    const extras = getExtras()
    const active = extras?.getActiveOverlay?.() || null
    if (active === 'plans') {
      extras.closePlans?.()
    } else if (active === 'preferences') {
      extras.closePreferences?.()
    }
  }

  function maybeHydratePersonalSpace() {
    if (!state.me?.authenticated) {
      lastRefreshedSubject = null
      return
    }
    const subj = state.me.subject || '__auth__'
    if (lastRefreshedSubject === subj) return
    lastRefreshedSubject = subj
    const shell = getShell()
    if (typeof shell?.refreshReposAndPersonalSpace === 'function') {
      const now = Date.now()
      const skipRepos = Boolean(
        state.__projectsHydrating ||
          (Number(state.__projectsHydratedAt || 0) > 0 && now - Number(state.__projectsHydratedAt) < 10_000),
      )
      const skipPersonal = Boolean(
        state.__personalSpaceHydrating ||
          (Number(state.__personalSpaceHydratedAt || 0) > 0 && now - Number(state.__personalSpaceHydratedAt) < 10_000),
      )
      if (skipRepos && skipPersonal) return
      void shell.refreshReposAndPersonalSpace({ skipRepos, skipPersonal }).then(() => {
        syncSurfaceVisibility()
      })
    }
  }

  function openV6DrawerFromDetail(detail, overrides = {}) {
    if (!v6Shell) return
    v6Shell.openPreviewDrawer({
      fileId: detail.fileId,
      file: detail.file,
      path: detail.path,
      basename: detail.basename,
      space: overrides.space ?? detail.space ?? 'repo',
      mode: overrides.mode ?? detail.mode ?? 'read',
      tab: overrides.tab ?? detail.tab ?? 'current',
      ...(overrides.source ?? detail.source ? { source: overrides.source ?? detail.source } : {}),
      ...(overrides.presentation ?? detail.presentation ? { presentation: overrides.presentation ?? detail.presentation } : {}),
      projectId: overrides.projectId ?? detail.projectId ?? null,
      section: detail.section || null,
      page: detail.page || null,
      highlight: detail.highlight || null,
      skipCanvasLoad: Boolean(overrides.skipCanvasLoad),
    })
  }

  function handleCanvasFocus(evt) {
    const detail = evt?.detail
    if (!detail || typeof detail !== 'object') return
    closeBlockingExtrasOverlay()
    const view = String(detail.view || '').trim().toLowerCase()
    if (view === 'personal') {
      const hasFileTarget = Boolean(detail.fileId || detail.path || detail.basename)
      personalFilePreviewActive = hasFileTarget
      setActiveSpace('personal')
      if (hasFileTarget) openV6DrawerFromDetail(detail, { space: 'personal', mode: 'read', tab: 'current', skipCanvasLoad: true })
    } else if (view === 'swarm' || view === 'brief' || view === 'doc' || view === 'file') {
      personalFilePreviewActive = false
      setActiveSpace('repo')
      const normalizedTab = view === 'file' ? 'doc' : view
      setActiveLeftTab(normalizedTab)
      const pid = detail.projectId || getPreviewProjectId() || getChatProjectId() || ''
      if (normalizedTab === 'brief' || normalizedTab === 'doc') {
        lastCanvasLoadKey = `${pid}:${normalizedTab}:${normalizedTab === 'doc' ? detail.fileId || state.activePreviewFile?.id || '' : ''}`
      }
      if (view === 'doc' || view === 'file' || view === 'swarm') {
        openV6DrawerFromDetail(detail, {
          projectId: pid || null,
          mode: detail.mode || 'read',
          tab: 'current',
          skipCanvasLoad: true,
        })
      }
    }
    syncSurfaceVisibility({ skipCanvasLoad: true, skipStreamSync: true })
  }

  function handleOpenFile(evt) {
    openV6DrawerFromDetail(evt?.detail || {})
  }

  function handlePreviewSpaceChange(evt) {
    const detail = evt?.detail || {}
    closeBlockingExtrasOverlay()
    if (detail.space === 'personal') {
      setActiveSpace('personal')
      personalFilePreviewActive = false
      state.activePreviewFile = null
    } else if (detail.space === 'repo') {
      setActiveSpace('repo')
      personalFilePreviewActive = false
      lastCanvasLoadKey = ''
    }
    syncSurfaceVisibility({ skipStreamSync: true })
  }

  function handleLeftTabOrVersions(evt) {
    const detail = evt?.detail || {}
    closeBlockingExtrasOverlay()
    personalFilePreviewActive = false
    const pid = detail.projectId || getPreviewProjectId() || getChatProjectId() || ''
    if (evt?.type === 'xuzhang:open-versions') {
      setActiveLeftTab('versions')
      lastCanvasLoadKey = `${pid}:versions:`
      if (v6Shell) {
        v6Shell.openPreviewDrawer({ tab: 'history', projectId: pid || null, skipCanvasLoad: true })
      }
      syncSurfaceVisibility({ skipCanvasLoad: true, skipStreamSync: true })
      return
    }
    if (evt?.type === 'xuzhang:switch-left-tab' && detail.tab) {
      lastCanvasLoadKey = `${pid}:${detail.tab}:${detail.tab === 'doc' ? state.activePreviewFile?.id || '' : ''}`
      syncSurfaceVisibility({ skipCanvasLoad: true, skipStreamSync: true })
      return
    }
    if (detail.tab) {
      lastCanvasLoadKey = ''
    }
    syncSurfaceVisibility({ skipStreamSync: true })
  }

  function handleCanvasTabChange(evt) {
    const detail = evt?.detail || {}
    if (detail.tab === 'file' && state.activeSpace === 'personal') {
      personalFilePreviewActive = true
    } else if (detail.tab === 'file' && state.activeSpace === 'repo') {
      const pid = detail.projectId || getPreviewProjectId() || getChatProjectId() || ''
      const fid = detail.file?.id || ''
      const tab = state.activeLeftTab || 'doc'
      lastCanvasLoadKey = `${pid}:${tab}:${tab === 'doc' ? fid : ''}`
    } else if (detail.tab === 'personal') {
      personalFilePreviewActive = false
    } else if (detail.tab === 'brief' || detail.tab === 'doc' || detail.tab === 'versions') {
      const pid = detail.projectId || getPreviewProjectId() || getChatProjectId() || ''
      const fid = detail.file?.id || ''
      lastCanvasLoadKey = `${pid}:${detail.tab}:${detail.tab === 'doc' ? fid : ''}`
    }
    syncSurfaceVisibility({ skipShellSync: true, skipCanvasLoad: true, skipStreamSync: true })
  }

  function handleVersionRestored() {
    lastCanvasLoadKey = ''
    syncSurfaceVisibility({ skipStreamSync: true })
  }

  function handleStateSync(evt) {
    const kind = evt?.detail?.kind
    const skipExtrasSync = Boolean(kind && TELEMETRY_ONLY_SYNC_KINDS.has(kind))
    // Real `v5-stream` binds its own `xuzhang:v5-state-sync` listener; avoid calling syncFromState() twice per event!
    const stream = getStream()
    const skipStreamSync = Boolean(stream && typeof stream.destroy === 'function' && stream.s2dStream)
    const raf =
      win?.requestAnimationFrame ||
      (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null)
    if (!raf) {
      syncSurfaceVisibility({ skipShellSync: true, skipExtrasSync, skipCanvasLoad: true, skipStreamSync })
      return
    }
    if (!skipExtrasSync) pendingStateSyncSkipExtras = false
    if (stateSyncRafId !== null) return
    stateSyncRafId = raf(() => {
      stateSyncRafId = null
      const skipExtras = pendingStateSyncSkipExtras
      pendingStateSyncSkipExtras = true
      const curStream = getStream()
      const skipStream = Boolean(curStream && typeof curStream.destroy === 'function' && curStream.s2dStream)
      syncSurfaceVisibility({
        skipShellSync: true,
        skipExtrasSync: skipExtras,
        skipCanvasLoad: true,
        skipStreamSync: skipStream,
      })
    })
  }

  function handleRailToggle(evt) {
    railCollapsedBeforeLastToggle = lastSyncedRailCollapsed
    if (evt?.detail && typeof evt.detail.collapsed === 'boolean') {
      state.railCollapsed = evt.detail.collapsed
    }
    lastSyncedRailCollapsed = Boolean(state.railCollapsed)
    setClass(getEl('v5-shell-canvas-body'), 'is-tree-collapsed', Boolean(state.railCollapsed))
    setClass(getEl('v5-space-rail'), 'is-collapsed', Boolean(state.railCollapsed))
    if (!syncing) {
      syncSurfaceVisibility({ skipShellSync: false, skipExtrasSync: false, skipCanvasLoad: true, skipStreamSync: true })
    }
  }

  function handleQuotaStatus(evt) {
    if (evt?.detail && typeof evt.detail === 'object') {
      state.v5QuotaStatus = evt.detail
      getShell()?.dualSpaceRail?.renderRail?.()
    }
  }

  function handleExtrasOverlayTrigger(evt) {
    const nextOverlay = getExtras()?.getActiveOverlay?.() || null
    lastObservedExtrasOverlay = nextOverlay
    if (
      (evt?.type === 'xuzhang:open-plans' || nextOverlay === 'plans') &&
      state.railCollapsed !== railCollapsedBeforeLastToggle
    ) {
      // Independent centered Billing Modal never collapses the left rail!
      state.railCollapsed = railCollapsedBeforeLastToggle
      lastSyncedRailCollapsed = railCollapsedBeforeLastToggle
      setClass(getEl('v5-shell-canvas-body'), 'is-tree-collapsed', Boolean(state.railCollapsed))
      setClass(getEl('v5-space-rail'), 'is-collapsed', Boolean(state.railCollapsed))
    }
    syncSurfaceVisibility({ skipShellSync: false, skipExtrasSync: true, skipCanvasLoad: true, skipStreamSync: true })
  }

  function wrapExtrasOverlayMethods() {
    const extras = getExtras()
    if (!extras || extras.__v5IntegrationWrapped) return
    extras.__v5IntegrationWrapped = true

    if (typeof extras.openPlans === 'function') {
      const origOpenPlans = extras.openPlans.bind(extras)
      extras.openPlans = (...args) => {
        const prevCollapsed = Boolean(state.railCollapsed)
        const out = origOpenPlans(...args)
        if (state.railCollapsed !== prevCollapsed) {
          state.railCollapsed = prevCollapsed
          lastSyncedRailCollapsed = prevCollapsed
          railCollapsedBeforeLastToggle = prevCollapsed
          setClass(getEl('v5-shell-canvas-body'), 'is-tree-collapsed', prevCollapsed)
          setClass(getEl('v5-space-rail'), 'is-collapsed', prevCollapsed)
        }
        syncSurfaceVisibility({ skipShellSync: false, skipExtrasSync: true, skipCanvasLoad: true, skipStreamSync: true })
        return out
      }
    }

    for (const method of ['closePlans', 'closePreferences', 'openSwarmGate']) {
      if (typeof extras[method] === 'function') {
        const orig = extras[method].bind(extras)
        extras[method] = (...args) => {
          const out = orig(...args)
          syncSurfaceVisibility({ skipShellSync: method === 'openSwarmGate', skipExtrasSync: true, skipStreamSync: true })
          return out
        }
      }
    }
    if (typeof extras.openPreferences === 'function') {
      const origOpenPrefs = extras.openPreferences.bind(extras)
      extras.openPreferences = async (...args) => {
        const out = await origOpenPrefs(...args)
        syncSurfaceVisibility({ skipShellSync: false, skipExtrasSync: false, skipCanvasLoad: true, skipStreamSync: true })
        return out
      }
    }
  }

  function bindObservers() {
    if (typeof MutationObserver !== 'function') return

    const accountMount = getEl('v5-shell-account-popover-mount')
    if (accountMount && !accountPopoverObserver) {
      accountPopoverObserver = new MutationObserver(() => {
        if (syncing || syncingAccountPopover) return
        syncingAccountPopover = true
        try {
          getExtras()?.sync?.()
        } finally {
          accountPopoverObserver?.takeRecords?.()
          shellAnchorsObserver?.takeRecords?.()
          syncingAccountPopover = false
        }
      })
      accountPopoverObserver.observe(accountMount, { childList: true, subtree: true })
    }

    // Re-attach FE-5 topbar share anchor, pinned Preferences rail entry & Swarm tab lock
    // whenever v5-shell internally re-renders its topbar, rail, or subbar (childList ONLY -> zero loops!)
    const anchorHosts = [
      getEl('v5-shell-topbar-mount'),
      getEl('v5-shell-rail-host'),
      getEl('v5-shell-subbar-host'),
    ].filter(Boolean)
    if (anchorHosts.length > 0 && !shellAnchorsObserver) {
      shellAnchorsObserver = new MutationObserver(() => {
        if (syncing || syncingShellAnchors) return
        syncingShellAnchors = true
        try {
          getExtras()?.sync?.()
          getArtifacts()?.sync?.()
          getMeetings()?.sync?.()
          getEvidenceLedger()?.sync?.()
        } finally {
          shellAnchorsObserver?.takeRecords?.()
          accountPopoverObserver?.takeRecords?.()
          syncingShellAnchors = false
        }
      })
      for (const host of anchorHosts) {
        shellAnchorsObserver.observe(host, { childList: true })
      }
    }

    const extrasMount = extrasViewportMountEl || getEl('v5-extras-viewport-mount')
    if (extrasMount && !extrasOverlayObserver) {
      extrasOverlayObserver = new MutationObserver((records) => {
        if (syncing) return
        const relevant = Array.isArray(records)
          ? records.some((r) => !(r.target === extrasMount && r.attributeName === 'class'))
          : true
        if (!relevant) return
        const nextOverlay = getExtras()?.getActiveOverlay?.() || null
        const overlayChanged = nextOverlay !== lastObservedExtrasOverlay
        if (!overlayChanged) return
        lastObservedExtrasOverlay = nextOverlay
        syncSurfaceVisibility({
          skipShellSync: false,
          skipExtrasSync: true,
          skipCanvasLoad: true,
          skipStreamSync: true,
        })
      })
      extrasOverlayObserver.observe(extrasMount, {
        childList: true,
        subtree: false,
      })
    }
  }

  function mount() {
    if (mounted) return controller
    mounted = true
    stitchDomSlots()
    if (!ctx.v5Artifacts && !win?.__v5Artifacts) {
      ctx.v5Artifacts = bootstrapV5Artifacts(ctx, { doc, win })
    }
    if (!ctx.v5Meetings && !win?.__v5Meetings) {
      ctx.v5Meetings = bootstrapLazyV5Meetings(ctx, { doc, win })
    }
    if (!ctx.v5DocGovernance && !win?.__v5DocGovernance) {
      ctx.v5DocGovernance = bootstrapLazyV5DocGovernance(ctx, { doc, win })
    }
    if (!ctx.v5EvidenceLedger && !win?.__v5EvidenceLedger) ctx.v5EvidenceLedger = bootstrapV5EvidenceLedger(ctx, { doc, win })
    if (!v6Shell && isV6SkinDocument(doc)) {
      v6Shell = createV6ShellController(ctx, {
        doc,
        win,
        exposeGlobal: opts.exposeGlobal,
        onStateSync: () => {
          if (!syncing) syncSurfaceVisibility({ skipShellSync: true, skipStreamSync: true })
        },
      })
      v6Shell.mount()
      if (!ctx.v6Mobile && !win?.__v6Mobile) {
        const mobileCtx = Object.assign(Object.create(ctx), {
          startBlankProject: () => v6Shell?.startNewChat?.() ?? getShell()?.startZeroFileProject?.('新对话'),
          openAccount: () => getShell()?.openAccountPopover?.(),
          directIntakeFiles: (files) => v6Shell?.getChatDropIntake?.()?.landFileList?.(files),
          onOpenFileDrawer: (detail) => {
            if (detail?.mode !== 'mobile-sheet') v6Shell?.openPreviewDrawer?.(detail || {})
          },
        })
        v6Mobile = createV6MobileShell(mobileCtx, { doc, win })
        ctx.v6Mobile = v6Mobile
        if (win && opts.exposeGlobal !== false) win.__v6Mobile = v6Mobile
        v6Mobile?.mount?.()
      }
    }
    const mobileEl = ensureMobileMountSlot()
    if (win && opts.exposeGlobal !== false) {
      win.__v6MobileMountPoint = mobileEl
      win.__v6MobileBridge = mobileBridge
    }
    wrapExtrasOverlayMethods()
    bindObservers()

    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('xuzhang:canvas-focus', handleCanvasFocus)
      win.addEventListener('xuzhang:open-file', handleOpenFile)
      win.addEventListener('xuzhang:preview-space-change', handlePreviewSpaceChange)
      win.addEventListener('xuzhang:left-tab-change', handleLeftTabOrVersions)
      win.addEventListener('xuzhang:switch-left-tab', handleLeftTabOrVersions)
      win.addEventListener('xuzhang:open-versions', handleLeftTabOrVersions)
      win.addEventListener('xuzhang:canvas-tab-change', handleCanvasTabChange)
      win.addEventListener('xuzhang:version-restored', handleVersionRestored)
      win.addEventListener('xuzhang:v5-state-sync', handleStateSync)
      win.addEventListener('xuzhang:rail-toggle', handleRailToggle)
      win.addEventListener('xuzhang:quota-status', handleQuotaStatus)
      win.addEventListener('xuzhang:open-plans', handleExtrasOverlayTrigger)
      win.addEventListener('xuzhang:open-preferences', handleExtrasOverlayTrigger)
      win.addEventListener('resize', syncMobileViewport)
    }

    // Wrap ctx.openProject & ctx.renderWorkroomChrome non-destructively so project opens
    // immediately hydrate Left 60% README/A4 + Right 40% S2-D stream + FE-5 Topbar Share.
    if (typeof ctx.openProject === 'function' && !ctx.__v5WrappedOpenProject) {
      const origOpenProject = ctx.openProject
      ctx.__v5WrappedOpenProject = true
      ctx.openProject = async (...args) => {
        closeBlockingExtrasOverlay()
        personalFilePreviewActive = false
        lastCanvasLoadKey = ''
        const res = await origOpenProject(...args)
        maybeHydratePersonalSpace()
        syncSurfaceVisibility()
        return res
      }
    }

    if (typeof ctx.renderWorkroomChrome === 'function' && !ctx.__v5WrappedWorkroomChrome) {
      const origRenderWorkroomChrome = ctx.renderWorkroomChrome
      ctx.__v5WrappedWorkroomChrome = true
      ctx.renderWorkroomChrome = (...args) => {
        const res = origRenderWorkroomChrome(...args)
        syncSurfaceVisibility()
        return res
      }
    }

    syncSurfaceVisibility()
    return controller
  }

  function destroy() {
    if (!mounted) return
    mounted = false
    const cancelRaf =
      win?.cancelAnimationFrame ||
      (typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : null)
    if (stateSyncRafId !== null) {
      cancelRaf?.(stateSyncRafId)
      stateSyncRafId = null
    }
    pendingStateSyncSkipExtras = true
    accountPopoverObserver?.disconnect?.()
    accountPopoverObserver = null
    getArtifacts()?.destroy?.()
    getMeetings()?.destroy?.()
    getDocGovernance()?.destroy?.()
    getEvidenceLedger()?.destroy?.()
    v6Shell?.destroy?.()
    v6Shell = null
    v6Mobile?.destroy?.()
    v6Mobile = null
    if (ctx.v6Mobile) ctx.v6Mobile = null
    mobileAdapter?.destroy?.()
    mobileAdapter = null
    shellAnchorsObserver?.disconnect?.()
    shellAnchorsObserver = null
    extrasOverlayObserver?.disconnect?.()
    extrasOverlayObserver = null
    if (win && typeof win.removeEventListener === 'function') {
      win.removeEventListener('xuzhang:canvas-focus', handleCanvasFocus)
      win.removeEventListener('xuzhang:open-file', handleOpenFile)
      win.removeEventListener('xuzhang:preview-space-change', handlePreviewSpaceChange)
      win.removeEventListener('xuzhang:left-tab-change', handleLeftTabOrVersions)
      win.removeEventListener('xuzhang:switch-left-tab', handleLeftTabOrVersions)
      win.removeEventListener('xuzhang:open-versions', handleLeftTabOrVersions)
      win.removeEventListener('xuzhang:canvas-tab-change', handleCanvasTabChange)
      win.removeEventListener('xuzhang:version-restored', handleVersionRestored)
      win.removeEventListener('xuzhang:v5-state-sync', handleStateSync)
      win.removeEventListener('xuzhang:rail-toggle', handleRailToggle)
      win.removeEventListener('xuzhang:quota-status', handleQuotaStatus)
      win.removeEventListener('xuzhang:open-plans', handleExtrasOverlayTrigger)
      win.removeEventListener('xuzhang:open-preferences', handleExtrasOverlayTrigger)
      win.removeEventListener('resize', syncMobileViewport)
    }
  }

  const mobileBridge = {
    get mountEl() {
      return ensureMobileMountSlot()
    },
    isMobileViewport,
    syncViewport: syncMobileViewport,
    getShellApi: () => v6Shell,
    registerMobileShell(adapter) {
      mobileAdapter = adapter || null
      const el = ensureMobileMountSlot()
      if (mobileAdapter && typeof mobileAdapter.mount === 'function') {
        mobileAdapter.mount(el, { v6Shell, integration: controller, ctx })
      }
      syncMobileViewport()
      return el
    },
    unregisterMobileShell() {
      mobileAdapter?.destroy?.()
      mobileAdapter = null
      syncMobileViewport()
    },
  }

  const controller = {
    mount,
    destroy,
    sync: () => {
      maybeHydratePersonalSpace()
      syncSurfaceVisibility()
    },
    stitchDomSlots,
    getExtrasViewportMount: () => extrasViewportMountEl || getEl('v5-extras-viewport-mount'),
    isPersonalFilePreviewActive: () => personalFilePreviewActive,
    setPersonalFilePreviewActive: (active) => {
      personalFilePreviewActive = Boolean(active)
    },
    setSuspendAutoCanvasLoad: (suspended) => {
      suspendAutoCanvasLoad = Boolean(suspended)
    },
    clearPersonalFilePreview: () => {
      personalFilePreviewActive = false
      state.activePreviewFile = null
      syncSurfaceVisibility()
    },
    getModuleHandles: () => ({
      shell: getShell(),
      canvas: getCanvas(),
      swarm: getSwarm(),
      stream: getStream(),
      extras: getExtras(),
      artifacts: getArtifacts(),
      meetings: getMeetings(),
      docGovernance: getDocGovernance(),
      evidenceLedger: getEvidenceLedger(),
      v6Shell,
      v6Mobile,
      mobileBridge,
    }),
  }

  if (win && opts.exposeGlobal !== false) {
    win.__v5Integration = controller
  }

  return controller
}
