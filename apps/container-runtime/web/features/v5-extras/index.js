// XuZhang V5 FE-5 Bootstrap & Orchestrator (`web/features/v5-extras/index.js`).
// Clean 2-line mount for `integrator-v5`:
//   import { bootstrapV5Extras } from './features/v5-extras/index.js'
//   window.__v5Extras = bootstrapV5Extras(ctx)
//
// Owns:
//   1. Modular Plans, Monthly Tiers & Entitlements (`plans-view.js`, `swarm-gate.js`, `quota-guard.js`)
//   2. #3 Personal Long-Term Preferences Doc (`preferences-editor.js`)
//   3. #4 Read-Only Share Popover (`share-popover.js`) & Standalone `/share/:token` Viewer (`share-guest-view.js`)
// Zero blur filters, zero native dialogs, pure DOM builders only.

import {
  getPreviewFiles,
  getPreviewProject,
  getPreviewProjectId,
  setActiveLeftTab,
  setActiveSpace,
  state,
} from '../../modules/state.js'
import * as extrasApi from './api-extras.js'
import {
  COMMS_BLOCK_PRIMITIVES,
  deriveBlockRenderState,
  isSafeRichImageUrl,
  renderCommsLightbox,
  renderCommsRichBlock,
} from './comms-blocks.js'
import { createCommsModalController } from './comms-modal.js'
import { clearEl, dispatchWindowEvent, h, resolveDoc, resolveWin } from './dom-utils.js'
import {
  DEFAULT_ENTITLEMENT_CONFIG,
  createPlansViewController,
  hydrateEntitlementConfigFromApi,
} from './plans-view.js'
import {
  buildBillingSnapshotPoolsNode,
  buildEntitlementsMatrixNode,
  deriveEntitlementMatrixRows,
  normalizeBillingSnapshotFromApi,
} from './entitlements-matrix.js'
import {
  PREFERENCES_STARTER_TEMPLATES,
  createPreferencesEditorController,
  renderPinnedPreferencesEntry,
} from './preferences-editor.js'
import { createQuotaGuardController, deriveQuotaGuardStatus } from './quota-guard.js'
import {
  createShareGuestViewController,
  extractShareTokenFromLocation,
  isShareRoute,
} from './share-guest-view.js'
import { createSharePopoverController } from './share-popover.js'
import {
  createSwarmGateController,
  decorateSwarmTabLock,
  isSwarmEntitled,
} from './swarm-gate.js'

export {
  COMMS_BLOCK_PRIMITIVES,
  DEFAULT_ENTITLEMENT_CONFIG,
  PREFERENCES_STARTER_TEMPLATES,
  buildBillingSnapshotPoolsNode,
  buildEntitlementsMatrixNode,
  createCommsModalController,
  createPlansViewController,
  createPreferencesEditorController,
  createQuotaGuardController,
  createShareGuestViewController,
  createSharePopoverController,
  createSwarmGateController,
  decorateSwarmTabLock,
  deriveBlockRenderState,
  deriveEntitlementMatrixRows,
  deriveQuotaGuardStatus,
  extrasApi,
  extractShareTokenFromLocation,
  hydrateEntitlementConfigFromApi,
  isSafeRichImageUrl,
  isShareRoute,
  isSwarmEntitled,
  normalizeBillingSnapshotFromApi,
  renderCommsLightbox,
  renderCommsRichBlock,
  renderPinnedPreferencesEntry,
}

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

export function createV5ExtrasController(ctx = {}, opts = {}) {
  const docOverride = opts.doc || null
  const winOverride = opts.win || null
  const fetchImpl = opts.fetchImpl || null
  const storage = opts.storage || null

  const getDoc = () => resolveDoc(docOverride)
  const getWin = () => resolveWin(winOverride)

  let mounted = false
  let activeLeftOverlay = null // null | 'plans' | 'preferences' | 'swarm-gate'
  let railCollapsedBeforePlans = null
  let guestViewController = null
  let shareAnchorEl = null
  let pinnedPrefsHostEl = null
  let overlayViewportEl = null
  let quotaWhisperHostEl = null
  let quotaPauseHostEl = null
  let quotaResumeHostEl = null

  function emitToast(msg, tone = 'info') {
    if (typeof opts.onShowToast === 'function') {
      opts.onShowToast(msg, tone)
    } else if (typeof ctx?.showToast === 'function') {
      ctx.showToast(msg, tone)
    }
  }

  function resolveLeftViewportHost() {
    const d = getDoc()
    if (!d) return null
    if (opts.viewportHostEl) return opts.viewportHostEl
    return (
      d.getElementById?.('v5-shell-viewport-host') ||
      d.getElementById?.('v5-canvas-viewport-mount') ||
      d.getElementById?.('v5-extras-viewport-mount') ||
      null
    )
  }

  function ensureOverlayContainer() {
    const d = getDoc()
    const host = resolveLeftViewportHost()
    if (!d || !host) return null
    if (!overlayViewportEl || overlayViewportEl.parentNode !== host) {
      overlayViewportEl = d.getElementById?.('v5x-overlay-viewport')
      if (!overlayViewportEl) {
        overlayViewportEl = h('div', { id: 'v5x-overlay-viewport', class: 'v5x-overlay-viewport' }, [], d)
      }
      host.appendChild(overlayViewportEl)
    }
    return overlayViewportEl
  }

  function clearOverlayViewport() {
    if (overlayViewportEl) {
      clearEl(overlayViewportEl)
      overlayViewportEl.classList?.add?.('is-hidden')
    }
  }

  function closeLeftOverlay({ restoreRail = true } = {}) {
    const prev = activeLeftOverlay
    activeLeftOverlay = null
    clearOverlayViewport()
    if (prev === 'plans') {
      if (restoreRail && railCollapsedBeforePlans !== null) {
        state.railCollapsed = railCollapsedBeforePlans
        railCollapsedBeforePlans = null
        dispatchWindowEvent('xuzhang:rail-toggle', { collapsed: state.railCollapsed }, getWin())
      }
      syncSwarmGateAndTabLock()
      dispatchWindowEvent('xuzhang:v5-state-sync', { source: 'v5-extras' }, getWin())
    }
  }

  // ---- 1. Plans & Entitlements Controller ----
  const plansView = createPlansViewController({
    initialConfig: opts.initialEntitlementConfig || DEFAULT_ENTITLEMENT_CONFIG,
    doc: docOverride,
    win: winOverride,
    storage,
    fetchImpl,
    onBack: () => {
      closeLeftOverlay({ restoreRail: true })
    },
    onConfigChange: (cfg) => {
      quotaGuard.setStatus(deriveQuotaGuardStatus(cfg, state.usageSummary || state.activeProject?.usageSummary))
      syncDomAnchors()
    },
    onOpenBillingPortal: (detail) => {
      if (typeof ctx?.openCreditsModal === 'function') {
        void ctx.openCreditsModal(detail?.tab || 'wallet')
      }
      dispatchWindowEvent('xuzhang:open-billing-portal', detail || {}, getWin())
    },
    onOpenUsageDetails: (cfg) => {
      if (typeof ctx?.openCreditsModal === 'function') {
        void ctx.openCreditsModal('pricing')
      }
      dispatchWindowEvent('xuzhang:open-usage-details', { usage: cfg.usage }, getWin())
    },
    onShowToast: emitToast,
  })

  // ---- 2. Calm Swarm Entitlement Gate ----
  const swarmGate = createSwarmGateController({
    getConfig: () => plansView.getConfig(),
    doc: docOverride,
    win: winOverride,
    onContinueSingleAgent: () => {
      closeLeftOverlay({ restoreRail: false })
      setActiveLeftTab('doc')
      dispatchWindowEvent('xuzhang:v5-state-sync', { source: 'v5-extras', tab: 'doc' }, getWin())
    },
    onUpgradeToPro: (tierId, detail) => {
      openPlans({ highlightTierId: tierId, featureKey: 'collaborationModes', ...(detail || {}) })
    },
  })

  // ---- 3. Graceful Quota Low & Exhausted Guard ----
  const quotaGuard = createQuotaGuardController({
    whisperHostEl: opts.quotaWhisperHostEl || null,
    pauseRowHostEl: opts.quotaPauseHostEl || null,
    resumeSlotHostEl: opts.quotaResumeHostEl || null,
    doc: docOverride,
    win: winOverride,
    storage,
    fetchImpl,
    onOpenPlans: () => openPlans(),
    onResumeWithBalance: (qStatus) => {
      plansView.setConfig({ autoBalanceFallback: true })
      if (typeof opts.onResumeWithBalance === 'function') {
        opts.onResumeWithBalance(qStatus)
      }
    },
    onShowToast: emitToast,
  })

  // ---- 4. #3 Personal Long-Term Preferences Doc Editor ----
  const preferencesEditor = createPreferencesEditorController({
    doc: docOverride,
    fetchImpl,
    debounceMs: opts.preferencesDebounceMs ?? 650,
    onSaved: (saved) => {
      dispatchWindowEvent('xuzhang:preferences-saved', saved, getWin())
    },
    onError: (err) => {
      emitToast(err?.message || '保存偏好与规范失败', 'warn')
    },
  })

  // ---- 5. #4A Pure Porcelain 312px Read-Only Share Popover ----
  const sharePopover = createSharePopoverController({
    getProjectContext: () => {
      const previewProj = getPreviewProject(state)
      const files = getPreviewFiles(state)
      const activeFileId = state.activePreviewFile?.id || state.activeCanvasFileId || null
      const activeFile =
        (activeFileId && files.find((f) => f && f.id === activeFileId)) ||
        files.find((f) => f && f.area === 'deliverables') ||
        null
      return {
        inRepo: state.activeSpace === 'repo' && Boolean(previewProj?.id),
        projectId: getPreviewProjectId(state) || previewProj?.id || null,
        projectTitle: previewProj?.title || '',
        fileId: activeFile?.id || null,
        fileTitle: activeFile?.filename || previewProj?.title || '',
      }
    },
    doc: docOverride,
    win: winOverride,
    fetchImpl,
    onShowToast: emitToast,
  })

  // ---- 6. Bidirectional Platform Comms Fixed-Geometry Modal (920x640px) ----
  function syncCommsUnreadBadge(nextUnread) {
    const count = Math.max(0, Number(nextUnread) || 0)
    state.platformCommsUnreadCount = count
    const w = getWin()
    w?.__v5Shell?.topbarPopovers?.setCommsUnreadCount?.(count)
    dispatchWindowEvent('xuzhang:comms-unread-change', { unreadTotal: count }, w)
    const d = getDoc()
    const dotEl = d?.getElementById?.('v5-comms-unread-dot')
    const cntEl = d?.getElementById?.('v5-comms-unread-count')
    if (dotEl) dotEl.classList?.toggle?.('is-hidden', count <= 0)
    if (cntEl) {
      cntEl.classList?.toggle?.('is-hidden', count <= 0)
      cntEl.textContent = count > 99 ? '99+' : count > 0 ? String(count) : ''
    }
  }

  const commsModal = createCommsModalController({
    doc: docOverride,
    win: winOverride,
    fetchImpl,
    getUserContext: () => ({
      authenticated: Boolean(state.me?.authenticated),
      subject: state.me?.subject || '',
      displayName: state.me?.name || state.me?.username || '',
      isExplicitOperator: Boolean(
        state.me?.isExplicitOperator &&
          !state.me?.isGuest &&
          !String(state.me?.subject || '').startsWith('gst_'),
      ),
    }),
    getActiveProjectContext: () => {
      const proj = getPreviewProject(state) || state.activeProject
      return {
        projectId: getPreviewProjectId(state) || proj?.id || null,
        projectTitle: proj?.title || '',
      }
    },
    onUnreadChange: (unreadTotal) => syncCommsUnreadBadge(unreadTotal),
    onShowToast: emitToast,
    onReloadForUpdate: opts.onReloadForUpdate || null,
  })

  async function refreshCommsUnread() {
    if (!state.me?.authenticated) {
      syncCommsUnreadBadge(0)
      return 0
    }
    try {
      const res = await extrasApi.listPlatformThreads({ limit: 1 }, { fetchImpl })
      syncCommsUnreadBadge(res.unreadTotal)
      return res.unreadTotal
    } catch {
      return commsModal.getUnreadTotal()
    }
  }

  async function hydrateFromSession({
    billing = null,
    entitlements = null,
    authenticated = false,
    fetchPlans = false,
  } = {}) {
    const tasks = []
    if (billing && typeof billing === 'object') {
      tasks.push(
        plansView
          .hydrateFromServer({
            cachedBilling: billing,
            cachedEntitlements: entitlements,
            skipPlansFetch: !fetchPlans,
          })
          .catch(() => null),
      )
    } else if (authenticated) {
      tasks.push(plansView.hydrateFromServer({ cachedEntitlements: entitlements }).catch(() => null))
    }
    if (authenticated) {
      tasks.push(refreshCommsUnread().catch(() => 0))
    } else {
      syncCommsUnreadBadge(0)
    }
    await Promise.allSettled(tasks)
  }

  function openCommsModal(openOpts = {}) {
    return commsModal.open(openOpts)
  }

  function closeCommsModal() {
    commsModal.close()
  }

  // ---- Public View Openers ----
  function openPlans(openOpts = null) {
    if (openOpts && typeof openOpts === 'object') {
      plansView.setUnlockContext(openOpts)
    } else {
      plansView.setUnlockContext(null)
    }
    const wasPlans = activeLeftOverlay === 'plans'
    activeLeftOverlay = 'plans'
    if (!wasPlans) {
      railCollapsedBeforePlans = Boolean(state.railCollapsed)
      state.railCollapsed = true
      dispatchWindowEvent('xuzhang:rail-toggle', { collapsed: true }, getWin())
    }
    const container = ensureOverlayContainer()
    if (container) {
      container.classList?.remove?.('is-hidden')
      plansView.render(container)
    }
    void plansView.hydrateFromServer(state.me?.authenticated ? undefined : { skipSummaryFetch: true }).catch(() => {})
    return container
  }

  async function openPreferences() {
    if (state.activeSpace !== 'personal') {
      setActiveSpace('personal')
    }
    activeLeftOverlay = 'preferences'
    const container = ensureOverlayContainer()
    if (container) {
      container.classList?.remove?.('is-hidden')
      preferencesEditor.render(container)
    }
    syncPinnedPrefsEntry()
    await preferencesEditor.load()
    return container
  }

  function openSwarmGate() {
    activeLeftOverlay = 'swarm-gate'
    const container = ensureOverlayContainer()
    if (container) {
      container.classList?.remove?.('is-hidden')
      swarmGate.render(container)
    }
    return container
  }

  // ---- Non-Invasive Anchor Injection into V5 Shell / Stream Mounts ----
  function syncTopbarShareAnchor() {
    const d = getDoc()
    if (!d) return
    const topbarRight =
      opts.shareAnchorParentEl ||
      d.querySelector?.('#v5-topbar .v5-top-right') ||
      null
    if (!topbarRight) return

    if (!shareAnchorEl || shareAnchorEl.parentNode !== topbarRight) {
      shareAnchorEl = d.getElementById?.('v5x-share-anchor')
      if (!shareAnchorEl) {
        shareAnchorEl = h('div', { id: 'v5x-share-anchor', class: 'v5x-share-anchor' }, [], d)
      }
      const exportBtn = topbarRight.querySelector?.('#v5-btn-export')
      if (exportBtn && exportBtn.parentNode === topbarRight) {
        topbarRight.insertBefore(shareAnchorEl, exportBtn)
      } else {
        topbarRight.insertBefore(shareAnchorEl, topbarRight.firstChild)
      }
    }
    sharePopover.render(shareAnchorEl)
  }

  function syncPinnedPrefsEntry() {
    const d = getDoc()
    if (!d) return
    const railBody =
      opts.personalRailBodyEl ||
      (state.activeSpace === 'personal' ? d.querySelector?.('#v5-shell-rail-host .v5-rail-body') : null)
    if (!railBody) return

    if (!pinnedPrefsHostEl || pinnedPrefsHostEl.parentNode !== railBody) {
      pinnedPrefsHostEl = d.getElementById?.('v5x-pinned-prefs-host')
      if (!pinnedPrefsHostEl) {
        pinnedPrefsHostEl = h('div', { id: 'v5x-pinned-prefs-host', class: 'v5x-pinned-prefs-host' }, [], d)
      }
      railBody.insertBefore(pinnedPrefsHostEl, railBody.firstChild)
    }
    renderPinnedPreferencesEntry(pinnedPrefsHostEl, {
      active: activeLeftOverlay === 'preferences',
      doc: d,
      onOpen: () => void openPreferences(),
    })
  }

  function syncAccountPopoverPlansMenuItem() {
    const d = getDoc()
    const menuEl = d?.querySelector?.('#v5-acct-popover .v5-acct-menu')
    if (!d || !menuEl || menuEl.querySelector?.('#v5x-acct-open-plans') || menuEl.querySelector?.('#v5-acct-btn-settings-center')) return
    const btn = h('button', {
      id: 'v5x-acct-open-plans',
      type: 'button',
      class: 'v5-acct-menu-btn',
      on: {
        click: () => {
          getWin()?.__v5Shell?.closePopovers?.()
          openPlans()
        },
      },
    }, [
      h('span', { text: '套餐与额度' }, [], d),
      h('span', { class: 'v5-acct-arrow', text: '→' }, [], d),
    ], d)
    menuEl.insertBefore(btn, menuEl.firstChild)
  }

  function syncSwarmGateAndTabLock() {
    const d = getDoc()
    if (!d) return
    const swarmEnabled = isSwarmEntitled(plansView.getConfig(), state)
    const swarmTabBtn = d.querySelector?.('[data-left-tab="swarm"]')
    if (swarmTabBtn) {
      decorateSwarmTabLock(swarmTabBtn, swarmEnabled, d)
    }
    if (state.activeSpace === 'repo' && state.activeLeftTab === 'swarm' && !swarmEnabled) {
      if (activeLeftOverlay !== 'swarm-gate' && activeLeftOverlay !== 'plans') {
        openSwarmGate()
      }
    } else if (activeLeftOverlay === 'swarm-gate') {
      closeLeftOverlay({ restoreRail: false })
    }
  }

  function syncQuotaGuardHosts() {
    const d = getDoc()
    if (!d) return

    // 1. Top-of-Right-Column Whisper Strip host
    const sseMount = opts.quotaWhisperHostEl || d.getElementById?.('v5-sse-whisper-mount')
    if (sseMount && !opts.quotaWhisperHostEl) {
      if (!quotaWhisperHostEl || !quotaWhisperHostEl.parentNode) {
        quotaWhisperHostEl = d.getElementById?.('v5x-quota-whisper-host')
        if (!quotaWhisperHostEl) {
          quotaWhisperHostEl = h('div', { id: 'v5x-quota-whisper-host', class: 'v5x-quota-whisper-host is-hidden' }, [], d)
        }
        sseMount.parentNode?.insertBefore?.(quotaWhisperHostEl, sseMount.nextSibling)
      }
    } else if (opts.quotaWhisperHostEl) {
      quotaWhisperHostEl = opts.quotaWhisperHostEl
    }

    // 2. S2-D Rail Pause Row host
    const s2dMount = opts.quotaPauseHostEl || d.getElementById?.('v5-s2d-stream-mount')
    if (s2dMount && !opts.quotaPauseHostEl) {
      if (!quotaPauseHostEl || quotaPauseHostEl.parentNode !== s2dMount) {
        quotaPauseHostEl = d.getElementById?.('v5x-quota-pause-host')
        if (!quotaPauseHostEl) {
          quotaPauseHostEl = h('div', { id: 'v5x-quota-pause-host', class: 'v5x-quota-pause-host is-hidden' }, [], d)
        }
        s2dMount.appendChild(quotaPauseHostEl)
      }
    } else if (opts.quotaPauseHostEl) {
      quotaPauseHostEl = opts.quotaPauseHostEl
    }

    // 3. Above-C3 Resume Slot host
    const layer2Mount = opts.quotaResumeHostEl || d.getElementById?.('v5-dock-layer2-mount')
    if (layer2Mount && !opts.quotaResumeHostEl) {
      if (!quotaResumeHostEl || quotaResumeHostEl.parentNode !== layer2Mount) {
        quotaResumeHostEl = d.getElementById?.('v5x-quota-resume-host')
        if (!quotaResumeHostEl) {
          quotaResumeHostEl = h('div', { id: 'v5x-quota-resume-host', class: 'v5x-quota-resume-host is-hidden' }, [], d)
        }
        layer2Mount.appendChild(quotaResumeHostEl)
      }
    } else if (opts.quotaResumeHostEl) {
      quotaResumeHostEl = opts.quotaResumeHostEl
    }

    quotaGuard.setHosts({
      whisperHost: quotaWhisperHostEl,
      pauseRowHost: quotaPauseHostEl,
      resumeSlotHost: quotaResumeHostEl,
    })
  }

  function syncDomAnchors() {
    syncTopbarShareAnchor()
    syncPinnedPrefsEntry()
    syncAccountPopoverPlansMenuItem()
    syncSwarmGateAndTabLock()
    syncQuotaGuardHosts()
  }

  // ---- Window Event Bus Handlers ----
  const onOpenPlansEvt = (e) => openPlans(e?.detail || null)
  const onOpenPreferencesEvt = () => void openPreferences()
  const onOpenSharePopoverEvt = () => void sharePopover.open()
  const onOpenCommsModalEvt = (e) => void openCommsModal(e?.detail || {})
  const onCloseCommsModalEvt = () => closeCommsModal()
  const onQuotaStatusEvt = (e) => {
    if (e?.detail && typeof e.detail === 'object') {
      quotaGuard.setStatus(e.detail)
    }
  }
  const onStateSyncEvt = (evt) => {
    if (activeLeftOverlay === 'preferences' && state.activeSpace !== 'personal') {
      closeLeftOverlay({ restoreRail: false })
    }
    const kind = evt?.detail?.kind
    if (kind && TELEMETRY_ONLY_SYNC_KINDS.has(kind)) {
      return
    }
    syncDomAnchors()
  }

  function mount() {
    if (mounted) return controller
    mounted = true
    const w = getWin()
    const pathname = opts.pathname ?? w?.location?.pathname ?? ''

    // Standalone `/share/:token` Guest Route — bypasses workroom, login modal, chat & file tree!
    if (isShareRoute(pathname)) {
      guestViewController = createShareGuestViewController({
        token: extractShareTokenFromLocation(pathname),
        hostEl: opts.guestHostEl || null,
        doc: docOverride,
        win: winOverride,
        fetchImpl,
      })
      void guestViewController.mount()
      return controller
    }

    w?.addEventListener?.('xuzhang:open-plans', onOpenPlansEvt)
    w?.addEventListener?.('xuzhang:open-preferences', onOpenPreferencesEvt)
    w?.addEventListener?.('xuzhang:open-share-popover', onOpenSharePopoverEvt)
    w?.addEventListener?.('xuzhang:open-comms-modal', onOpenCommsModalEvt)
    w?.addEventListener?.('xuzhang:close-comms-modal', onCloseCommsModalEvt)
    w?.addEventListener?.('xuzhang:quota-status', onQuotaStatusEvt)
    w?.addEventListener?.('xuzhang:v5-state-sync', onStateSyncEvt)
    w?.addEventListener?.('xuzhang:preview-space-change', onStateSyncEvt)
    w?.addEventListener?.('xuzhang:canvas-focus', onStateSyncEvt)

    syncDomAnchors()
    if (opts.autoHydrateBilling !== false && state.me?.authenticated) {
      void plansView.hydrateFromServer().catch(() => {})
    }
    if (opts.autoHydrateComms !== false && state.me?.authenticated) {
      void refreshCommsUnread().catch(() => {})
    }
    return controller
  }

  function destroy() {
    if (!mounted) return
    mounted = false
    const w = getWin()
    w?.removeEventListener?.('xuzhang:open-plans', onOpenPlansEvt)
    w?.removeEventListener?.('xuzhang:open-preferences', onOpenPreferencesEvt)
    w?.removeEventListener?.('xuzhang:open-share-popover', onOpenSharePopoverEvt)
    w?.removeEventListener?.('xuzhang:open-comms-modal', onOpenCommsModalEvt)
    w?.removeEventListener?.('xuzhang:close-comms-modal', onCloseCommsModalEvt)
    w?.removeEventListener?.('xuzhang:quota-status', onQuotaStatusEvt)
    w?.removeEventListener?.('xuzhang:v5-state-sync', onStateSyncEvt)
    w?.removeEventListener?.('xuzhang:preview-space-change', onStateSyncEvt)
    w?.removeEventListener?.('xuzhang:canvas-focus', onStateSyncEvt)

    closeLeftOverlay({ restoreRail: false })
    commsModal.destroy()
    preferencesEditor.destroy()
    sharePopover.destroy()
    guestViewController?.destroy?.()
    guestViewController = null
  }

  const controller = {
    mount,
    destroy,
    sync: syncDomAnchors,
    isGuestShareRoute: () => Boolean(guestViewController),
    getActiveOverlay: () => activeLeftOverlay,
    openPlans,
    closePlans: () => closeLeftOverlay({ restoreRail: true }),
    openPreferences,
    closePreferences: () => closeLeftOverlay({ restoreRail: false }),
    openSwarmGate,
    openSharePopover: () => sharePopover.open(),
    closeSharePopover: () => sharePopover.close(),
    openCommsModal,
    closeCommsModal,
    refreshCommsUnread,
    hydrateFromSession,
    setQuotaStatus: (next) => quotaGuard.setStatus(next),
    getEntitlementConfig: () => plansView.getConfig(),
    setEntitlementConfig: (patch) => plansView.setConfig(patch),
    // Sub-controllers exposed cleanly for integration & verification
    plansView,
    swarmGate,
    quotaGuard,
    preferencesEditor,
    sharePopover,
    commsModal,
    getGuestView: () => guestViewController,
    api: extrasApi,
  }

  const w = getWin()
  if (w && opts.exposeGlobal !== false) {
    w.__v5Extras = controller
  }

  return controller
}

/**
 * Clean 2-line bootstrap export for `integrator-v5`:
 *   import { bootstrapV5Extras } from './features/v5-extras/index.js'
 *   bootstrapV5Extras(ctx)
 */
export function bootstrapV5Extras(ctx = {}, opts = {}) {
  const controller = createV5ExtrasController(ctx, opts)
  controller.mount()
  return controller
}
