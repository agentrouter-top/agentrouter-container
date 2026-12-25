// Product 2 V1 Storefront & Private Atelier Workroom — Thin Shell & Wiring Entrypoint.
// Composes Layer 1 Storefront (Hero TeamWork Motion + Cosmos Gallery) with Layer 2 Container Workroom
// over /api/container/v1/* HTTP & SSE via focused view modules under ./views/*.

import * as api from './modules/api.js'
import { extractFilesFromDataTransfer } from './modules/folder-drop.js'
import { createFinanceStorefrontAdapter } from './modules/finance-storefront.js'
import {
  computeFrontdeskWaiting,
  getActiveStagedAnnotations,
  getChatProjectId,
  getPreviewProjectId,
  hydrateQueuedMessages,
  isBillingEnabled,
  isProjectClosed,
  isProjectQuotaBlocked,
  isSubstantiveAgentReply,
  state,
} from './modules/state.js'
import { isActiveProjectLimitError } from './kit/preview-switcher-kit.js'
import { createTeamBoardKit } from './kit/team-board-kit.js'
import { createStorefrontController, selectReturningUserState } from './modules/storefront.js'
import { renderStudioStrip } from './modules/studio-status.js'
import { renderLiveOpsFeed, renderLiveTeamBar } from './modules/team-ops.js'
import { stopActiveVoicePlayback } from './modules/voice-bubble.js'
import {
  attachGlobalSpaceDropController,
  createWorkspaceCanvasController,
  getFileExtension,
} from './modules/workspace-canvas.js'
import { createCanvasRegistry, mountDefaultCanvasPlugins } from './kit/canvas-registry.js'
import { createCommerceKit, registerCommerceAdapters } from './kit/commerce-kit.js'
import { bootstrapV5Extras } from './features/v5-extras/index.js'
import { createV5Integration } from './features/v5-integration.js'

import { createAccountBillingView } from './views/account-billing-view.js'
import { createComposerController } from './views/composer-controller.js'
import { createComposerUi } from './views/composer-ui.js'
import { createDropIntakeView } from './views/drop-intake-view.js'
import { createOperatorInbox } from './views/operator-inbox.js'
import { createProjectActions, getMaxUploadFileBytes } from './views/project-actions.js'
import { createProjectSession } from './views/project-session.js'
import {
  clearStagedFilesForProject,
  createShellUi,
  el,
  hydrateStagedFilesFromSession,
  loadRememberedProjectId,
  stripInviteQueryParam,
  upsertProjectAnnotation,
} from './views/shell-ui.js'
import { createTimelineRenderer } from './views/timeline-renderer.js'
import { createWelcomeView, isDocStudioBlankProjectSupported } from './views/welcome-view.js'
import { createWorkroomView } from './views/workroom-view.js'
import { createQuickUploadView } from './views/quick-upload-view.js'

// Shared mutable runtime context wired across view modules (zero circular imports)
const ctx = {
  voiceRecorder: null,
  storefront: null,
  financeStorefront: null,
  canvasRegistry: null,
  commerceKit: null,
  teamBoardKit: null,
  workspaceCanvas: null,
  globalDropController: null,
  v5Integration: null,
  v5Extras: null,
  sendingMessage: false,
  inlineRenaming: false,
  pendingInviteCode: '',
  seenTimelineProjectId: null,
  seenTimelineEventKeys: new Set(),
  retryLabels: { retry: '重新发送', discard: '放弃' },
  isSubstantiveAgentReply,
}

// ---- Staged Context Dismissal & Bar Wrapper --------------------------------------------------------------

/**
 * Hide the staged-context chip row for this project.
 *
 * The composer `×` is LOCAL-ONLY ("收起待处理提示（不删除文件或标记）"): it must never touch the user's
 * annotations on the server. Only the explicit sheet-canvas 「清空」 passes `{ persist: true }`, which also
 * marks those row-flags `dismissed` server-side.
 */
async function dismissStagedContextForProject(projectId, opts = {}) {
  if (!projectId) return
  const persist = opts.persist === true
  clearStagedFilesForProject(projectId)
  const activeAnns = getActiveStagedAnnotations(projectId)
  if (activeAnns.length > 0) {
    const prev = Array.isArray(state.dismissedStagedAnnotationIdsByProject[projectId])
      ? state.dismissedStagedAnnotationIdsByProject[projectId]
      : []
    state.dismissedStagedAnnotationIdsByProject[projectId] = Array.from(
      new Set([...prev, ...activeAnns.map((a) => a.id)]),
    )
    if (persist) {
      for (const ann of activeAnns) {
        ann.status = 'dismissed'
      }
      ctx.workspaceCanvas?.setAnnotations(state.annotations)
      await Promise.allSettled(
        activeAnns.map((ann) => api.updateAnnotation(projectId, ann.id, { status: 'dismissed' })),
      )
    }
  }
  state.stagedPreviewOpen = false
  renderComposerStagedBar()
  if (state.viewMode === 'workroom') {
    ctx.renderTimeline()
  }
}

function renderComposerStagedBar() {
  ctx.renderComposerStagedBarContent({
    createClearButton: (projectId) => {
      const clearBtn = document.createElement('button')
      clearBtn.type = 'button'
      clearBtn.id = 'btn-staged-clear'
      clearBtn.className = 'composer-staged-clear-btn'
      clearBtn.setAttribute('aria-label', '暂不附带这些待处理项')
      clearBtn.title = '收起待处理提示（不删除文件或标记）'
      clearBtn.textContent = '×'
      clearBtn.addEventListener('click', () => {
        void dismissStagedContextForProject(projectId, { persist: false })
      })
      return clearBtn
    },
  })
}

// ---- Shell Layer, URL Sync & Storefront Navigation -------------------------------------------------------

function syncBrowserUrl({
  layer = state.layer,
  viewMode = state.viewMode,
  projectId = state.activeProjectId,
} = {}) {
  if (typeof window === 'undefined' || !window.history?.replaceState) return
  try {
    const url = new URL(window.location.href)
    if (layer === 'workroom') {
      if (viewMode === 'workroom' && projectId) {
        url.searchParams.set('project', projectId)
        url.searchParams.delete('view')
        url.searchParams.delete('intake')
      } else if (viewMode === 'drop-intake') {
        url.searchParams.delete('project')
        url.searchParams.delete('view')
        url.searchParams.set('intake', 'drop')
      } else if (viewMode === 'welcome') {
        url.searchParams.delete('project')
        url.searchParams.delete('intake')
        url.searchParams.set('view', 'new')
      } else {
        url.searchParams.delete('project')
        url.searchParams.delete('intake')
        url.searchParams.set('view', 'workroom')
      }
      if (url.hash === '#workroom') url.hash = ''
    } else {
      url.searchParams.delete('project')
      url.searchParams.delete('view')
      url.searchParams.delete('intake')
      if (url.hash === '#workroom') url.hash = ''
    }
    const next = `${url.pathname}${url.search}${url.hash}`
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`
    if (next !== current) {
      window.history.replaceState({}, '', next)
    }
  } catch {
    // ignore history errors in restricted WebViews
  }
}

function renderStorefrontNavCta() {
  if (ctx.storefront?.updateReturningUserView) {
    const info = ctx.storefront.updateReturningUserView({
      me: state.me,
      projects: state.projects,
      rememberedProjectId: loadRememberedProjectId(),
      definition: state.definition,
    })
    ctx.financeStorefront?.syncReturningView(info)
    return
  }
  const btn = el('btn-nav-workroom')
  if (!btn) return
  const info = selectReturningUserState({
    me: state.me,
    projects: state.projects,
    rememberedProjectId: loadRememberedProjectId(),
  })
  btn.textContent = info.isReturningUser ? '进入工作台' : '进入工作间'
}

function setViewMode(mode) {
  state.viewMode = mode
  const isWorkroom = mode === 'workroom'
  el('app')?.classList.toggle('is-workroom-active', isWorkroom)
  el('workroom-head-copy')?.classList.toggle('hidden', !isWorkroom)
  el('btn-studio-drawer')?.classList.toggle('hidden', !isWorkroom)
  el('view-drop-intake')?.classList.toggle('hidden', mode !== 'drop-intake')
  el('view-welcome')?.classList.toggle('hidden', mode !== 'welcome')
  el('view-workroom')?.classList.toggle('hidden', !isWorkroom)
  el('view-quick-upload')?.classList.toggle('hidden', mode !== 'quick-upload')
  el('view-oidc-gate')?.classList.toggle('hidden', mode !== 'oidc-gate')

  if (!isWorkroom) {
    stopActiveVoicePlayback()
    ctx.stopFallbackPolling()
    ctx.globalDropController?.hide?.()
    ctx.workspaceCanvas?.close({ skipFlush: true })
    ctx.clearComposerQuote()
    state.closeSse?.()
    state.closeSse = null
    state.sseStatus = 'idle'
    state.studioStatus = null
    state.usageSummary = null
    state.coordinatorReceiptState = null
    el('operator-control-bar')?.classList.add('hidden')
    el('concierge-manual-banner')?.classList.add('hidden')
    renderStudioStrip(el('studio-status-strip'), {
      project: null,
      definition: state.definition,
      studioStatus: null,
    })
    renderLiveTeamBar(el('live-team-bar'), { specialists: [] })
    renderLiveOpsFeed(el('live-ops-feed'), { opsFeed: [], subagentTree: null })
    ctx.teamBoardKit?.reset?.()
  }
  ctx.renderComposerRetryBar()
  renderComposerStagedBar()
  ctx.renderQuotaSurfaces()
  ctx.updateComposerLockAndDisabled()
  ctx.syncTeamBoardKit?.()
  ctx.updateOpenCanvasButton()
  ctx.updateSpaceTriggerBadges()
  ctx.v5Integration?.sync()
}

function enterWorkroomLayer() {
  state.layer = 'workroom'
  ctx.storefront?.showWorkroom()
  ctx.v5Integration?.sync()
}

async function returnToStorefrontLayer() {
  if (ctx.workspaceCanvas?.hasUnsavedChanges?.()) {
    await ctx.workspaceCanvas.flushUnsavedDraft()
  }
  ctx.closeAllDrawers()
  ctx.globalDropController?.hide?.()
  ctx.workspaceCanvas?.close({ skipFlush: true })
  stopActiveVoicePlayback()
  state.layer = 'storefront'
  syncBrowserUrl({ layer: 'storefront', viewMode: state.viewMode, projectId: null })
  renderStorefrontNavCta()
  ctx.storefront?.showStorefront()
  ctx.v5Integration?.sync()
}

// ---- Storefront Finance Upload & Quick Upload Entry ------------------------------------------------------

async function handleStorefrontFinanceUpload(pickedFiles) {
  const list = Array.from(pickedFiles || []).filter(Boolean)
  if (list.length === 0) return
  let createdProjectId = null
  let hasUploaded = false
  try {
    await ctx.ensureGuestAuthenticated()
    const baseName = String(list[0]?.name || '月度财务对账').replace(/\.[^.]+$/, '')
    const created = await api.createProject({
      title: baseName || '财务对账工作台',
      workflowMode: 'direct',
      intakeData: { entry: 'finance_upload' },
    })
    createdProjectId = created.project.id
    const uploadRes = await api.uploadProjectFiles(created.project.id, list, {
      prefix: null,
      maxFileBytes: getMaxUploadFileBytes(),
    })
    if (!uploadRes?.uploaded?.length) {
      ctx.showToast(uploadRes?.errors?.[0]?.error?.message || '上传财务表格失败，请重试', 'warn')
      await discardEmptyStorefrontProject(createdProjectId)
      return
    }
    hasUploaded = true
    await ctx.openProject(created.project.id)
    const uploadedSheet = (uploadRes?.uploaded || []).find((f) =>
      ['.xlsx', '.xls', '.csv'].includes(getFileExtension(f?.filename)),
    )
    if (
      uploadedSheet &&
      window.innerWidth >= 1024 &&
      ctx.workspaceCanvas?.getActiveFile()?.id !== uploadedSheet.id
    ) {
      void ctx.openFileInWorkspaceCanvas(uploadedSheet)
    }
    void Promise.all([ctx.refreshProjectsOnly(), ctx.refreshCreditsAndSync()]).catch(() => {})
  } catch (err) {
    if (isActiveProjectLimitError(err)) {
      ctx.handleActiveProjectLimitError?.(err)
    } else {
      ctx.showToast(err?.message || '上传财务表格失败，请重试', 'warn')
    }
    if (createdProjectId && !hasUploaded) {
      await discardEmptyStorefrontProject(createdProjectId)
    }
  }
}

/** Best-effort cleanup of a storefront project whose upload failed, so no empty project is left behind. */
async function discardEmptyStorefrontProject(projectId) {
  if (!projectId) return
  try {
    await api.purgeProject(projectId)
  } catch {
    // best effort: the project stays listed rather than failing the toast flow
  }
  void ctx.refreshProjectsOnly().catch(() => {})
}

function openQuickUploadView() {
  ctx.openQuickUploadViewImpl()
}

// ---- Wire All View Modules Into Shared Context -----------------------------------------------------------

Object.assign(
  ctx,
  {
    dismissStagedContextForProject,
    renderComposerStagedBar,
    syncBrowserUrl,
    renderStorefrontNavCta,
    setViewMode,
    enterWorkroomLayer,
    returnToStorefrontLayer,
    openQuickUploadView,
  },
  createShellUi(ctx),
  createWelcomeView(ctx),
  createDropIntakeView(ctx),
  createQuickUploadView(ctx),
  createOperatorInbox(ctx),
  createAccountBillingView(ctx),
  createProjectSession(ctx),
  createProjectActions(ctx),
  createWorkroomView(ctx),
  createTimelineRenderer(ctx),
  createComposerUi(ctx),
  createComposerController(ctx),
)

// ---- Shell Listeners & Boot ------------------------------------------------------------------------------

function bindListeners() {
  el('btn-back-storefront')?.addEventListener('click', () => {
    void returnToStorefrontLayer()
  })

  ctx.bindShellUiListeners()
  ctx.bindProjectRenameListeners()
  ctx.bindOperatorListeners()
  ctx.bindDropIntakeListeners()
  ctx.bindWelcomeListeners()
  ctx.bindQuickUploadListeners()
  ctx.bindComposerUiListeners()
  ctx.initVoiceRecorder()
  ctx.bindAccountBillingListeners()

  // Guard unsaved Tiptap edits on browser refresh / tab close
  window.addEventListener('beforeunload', (e) => {
    if (ctx.workspaceCanvas?.hasUnsavedChanges?.()) {
      void ctx.workspaceCanvas.flushUnsavedDraft()
      e.preventDefault()
      e.returnValue = ''
    }
  })

  // Mobile Safari / WeChat resume & network recovery sync: catch up any events/status missed
  const syncOnForeground = () => {
    if (document.hidden) return
    if (state.layer === 'workroom' && state.viewMode === 'workroom' && state.activeProjectId) {
      if (state.closeSse?.isClosed?.()) {
        ctx.connectWorkroomSse(state.activeProjectId)
      } else if (state.sseStatus === 'reconnecting') {
        state.closeSse?.reconnectNow?.()
      }
      void ctx.refreshActiveProjectMeta({ syncEvents: true })
    }
  }
  document.addEventListener('visibilitychange', syncOnForeground)
  window.addEventListener('online', () => {
    ctx.handleNetworkStatusChange?.(true)
    syncOnForeground()
  })
  window.addEventListener('offline', () => {
    ctx.handleNetworkStatusChange?.(false)
  })
}

async function init() {
  ctx.v5Integration = createV5Integration(ctx)
  ctx.v5Integration.stitchDomSlots()
  ctx.v5Extras = bootstrapV5Extras(ctx, {
    viewportHostEl: ctx.v5Integration.getExtrasViewportMount(),
  })
  if (ctx.v5Extras?.isGuestShareRoute?.()) {
    return
  }

  hydrateStagedFilesFromSession()
  hydrateQueuedMessages()
  ctx.canvasRegistry = createCanvasRegistry()
  ctx.commerceKit = createCommerceKit({
    getState: () => ({
      definition: state.definition,
      me: state.me,
      billing: state.billing,
      credits: state.credits,
      project: state.activeProject,
      usageSummary: state.usageSummary,
      orgUsage: state.orgUsage,
      selectedOrgId: state.selectedOrgId,
      billingModalTab: state.billingModalTab,
      projects: state.projects,
    }),
  })
  const openBillingForEntitlement = ({ tab, highlightPlanId, unlockContext } = {}) => {
    void ctx.openCreditsModal(tab || 'wallet', {
      highlightPlanId: highlightPlanId ?? null,
      unlockContext: unlockContext ?? null,
    })
  }
  registerCommerceAdapters({
    openBillingModal: openBillingForEntitlement,
  })
  ctx.teamBoardKit = createTeamBoardKit({
    tickerEl: el('team-board-ticker'),
    drawerHostEl: el('team-board-drawer-host'),
    activityTraceEl: el('team-activity-trace'),
    modePillEl: el('composer-collab-mode-host'),
    commerceKit: ctx.commerceKit,
    openBillingModal: openBillingForEntitlement,
    onModeChange: (nextMode) => {
      state.collaborationMode = nextMode
    },
  })
  ctx.syncTeamBoardKit = (opts = {}) => {
    if (!ctx.teamBoardKit) return null
    const inWorkroom = state.viewMode === 'workroom' && Boolean(state.activeProject)
    const closed = inWorkroom && (Boolean(state.activeProject?.purgedAt) || isProjectClosed(state.activeProject))
    const swarmAllowed = Boolean(ctx.commerceKit?.hasEntitlement?.('collaborationModes', 'swarm'))
    const billingOn = isBillingEnabled(state.definition)
    const showModePill = inWorkroom && !closed && (swarmAllowed || billingOn)
    return ctx.teamBoardKit.sync({
      events: inWorkroom ? state.events : [],
      studioStatus: inWorkroom ? state.studioStatus : null,
      definition: state.definition,
      state: ctx.commerceKit?.getState?.() || state,
      commerceKit: ctx.commerceKit,
      showModePill,
      disableModePill: Boolean(opts.disableModePill ?? closed),
    })
  }
  ctx.workspaceCanvas = createWorkspaceCanvasController({
    appEl: el('app'),
    splitEl: el('workspace-split'),
    resizerEl: el('workspace-resizer'),
    paneEl: el('workspace-canvas-pane'),
    canvasRegistry: ctx.canvasRegistry,
    fetchMasterDoc: (pid, opts) => api.getProjectMasterDoc(pid, opts),
    compileMasterDoc: (pid, opts) => api.compileProjectMasterDoc(pid, opts),
    autoCheckMasterDoc: true,
    onQuoteToChat: ctx.setComposerQuote,
    onMasterDocLoaded: (pid, doc) => {
      if (getPreviewProjectId() === pid) {
        state.previewMasterDoc = doc && doc.available === true ? doc : null
      }
    },
    onOpenStateChange: (open, file) => {
      state.canvasOpen = open
      state.activeCanvasFileId = file?.id || null
      ctx.updateOpenCanvasButton()
      if (open) {
        ctx.renderCanvasProjectTabs?.()
      }
      if (ctx.isStudioDrawerOpen()) {
        ctx.renderCurrentStudioDrawer()
      }
    },
    onShowToast: ctx.showToast,
    onOpenSpaceDrawer: (tab) => ctx.toggleStudioProgressDrawer(tab || 'project'),
    onRespondCard: ctx.handleRespondCard,
    onUploadProjectFiles: ctx.handleUploadProjectFiles,
    onQuotaBlocked: () => {
      if (state.activeProjectId) {
        void ctx.refreshActiveProjectMeta({ syncEvents: true })
      }
    },
    onSubmitStaged: () => {
      if (ctx.sendingMessage || isProjectQuotaBlocked(state.activeProject)) return
      if (window.innerWidth < 1024 && ctx.workspaceCanvas?.isOpen()) {
        ctx.workspaceCanvas.close()
      }
      const draftText = el('chat-input')?.value || ''
      void ctx.handleSendTextMessage(draftText, { forceStagedDispatch: true })
    },
    onClearStaged: () => {
      if (state.activeProjectId) {
        void dismissStagedContextForProject(state.activeProjectId, {
          persist: state.definition?.canvasPluginId === 'sheet',
        })
      }
    },
    onAnnotationCreated: (res) => {
      const annProjectId = res?.previewContext?.previewProjectId || res?.annotation?.projectId || getPreviewProjectId()
      const isChatProject = !annProjectId || annProjectId === getChatProjectId()
      if (res?.annotation) {
        if (!Array.isArray(state.previewAnnotations)) state.previewAnnotations = []
        const pIdx = state.previewAnnotations.findIndex((a) => a.id === res.annotation.id)
        if (pIdx >= 0) state.previewAnnotations[pIdx] = res.annotation
        else state.previewAnnotations.push(res.annotation)
        if (isChatProject) {
          upsertProjectAnnotation(res.annotation)
        }
      }
      if (isChatProject) {
        if (res?.event && !state.events.some((e) => e.seq === res.event.seq)) {
          state.events.push(res.event)
          state.events.sort((a, b) => a.seq - b.seq)
          state.lastSeq = Math.max(state.lastSeq, res.event.seq)
        }
        const stillWaiting = computeFrontdeskWaiting(state.events, false, state.activeProject)
        state.awaitingFrontdesk = stillWaiting
        if (!stillWaiting) {
          state.coordinatorReceiptState = null
        }
        ctx.refreshFrontdeskIndicator()
        renderComposerStagedBar()
        ctx.renderTimeline()
      }
    },
    onDraftSaved: (res) => {
      if (res?.file) {
        state.previewFiles = (state.previewFiles || []).filter((f) => f.id !== res.file.id)
        state.previewFiles.push(res.file)
        if (!getPreviewProjectId() || getPreviewProjectId() === getChatProjectId()) {
          state.activeFiles = state.activeFiles.filter((f) => f.id !== res.file.id)
          state.activeFiles.push(res.file)
        }
        ctx.updateSpaceTriggerBadges()
        ctx.renderCurrentStudioDrawer()
      }
    },
    onFocusTimelineEvent: (seq) => {
      ctx.timeline.focusEvent(seq)
    },
  })
  mountDefaultCanvasPlugins(ctx.workspaceCanvas, { registry: ctx.canvasRegistry })

  bindListeners()
  ctx.globalDropController = attachGlobalSpaceDropController({
    target: window,
    overlayEl: el('global-space-drop-overlay'),
    titleEl: el('global-drop-title'),
    subEl: el('global-drop-sub'),
    isEnabled: () => {
      if (state.layer !== 'workroom') return false
      if (state.viewMode !== 'workroom' && state.viewMode !== 'welcome') return false
      const creditsModal = el('credits-modal')
      if (creditsModal && !creditsModal.classList.contains('hidden')) return false
      if (document.getElementById('export-guard-dialog')) return false
      return true
    },
    resolveDropScope: (e) => {
      if (
        ctx.isStudioDrawerOpen() &&
        state.studioDrawerTab === 'shared' &&
        (e.target?.closest?.('#drawer-studio') || e.target?.closest?.('[data-drop-scope="shared_customer"]'))
      ) {
        return 'shared_customer'
      }
      return 'project'
    },
    extractFiles: (dt) =>
      extractFilesFromDataTransfer(dt, {
        onProgress: ({ foundCount }) => {
          ctx.showSpaceUploadNotice(
            foundCount > 0 ? `正在读取文件夹内容… 已发现 ${foundCount} 份资料` : '正在读取文件夹内容…',
            { tone: 'uploading', autoHideMs: 0 },
          )
        },
      }),
    onScanStart: () => {
      ctx.showSpaceUploadNotice('正在读取文件夹内容…', { tone: 'uploading', autoHideMs: 0 })
    },
    onDropProjectFiles: ctx.handleUploadProjectFiles,
    onDropSharedFiles: ctx.handleUploadSharedFiles,
  })

  ctx.storefront = createStorefrontController({
    onStartProject: () => {
      void ctx.startFreshConsultationView()
    },
    onEnterWorkroom: () => {
      void ctx.enterWorkroomSmart()
    },
    onResumeProject: (projectId) => {
      if (projectId) {
        void ctx.openProject(projectId).catch(() => ctx.enterWorkroomSmart())
      } else {
        void ctx.enterWorkroomSmart()
      }
    },
    onUseCaseTemplate: (caseItem) => {
      void ctx.startProjectFromTemplate(caseItem)
    },
    onOpenIdentityDialog: (mode) => {
      ctx.openIdentityDialog?.(mode)
    },
  })

  ctx.v5Integration.mount()

  ctx.financeStorefront = createFinanceStorefrontAdapter({
    onLoadStarter: ctx.startFinanceStarterProject,
    onUploadFiles: handleStorefrontFinanceUpload,
    onShowToast: ctx.showToast,
  })

  // Default BOTH mobile and desktop composer to text mode (`setComposerMode('text')`)
  ctx.setComposerMode('text')

  const defRes = await api.getDefinition()
  state.definition = defRes.limits ? { ...defRes.container, limits: defRes.limits } : defRes.container
  ctx.commerceKit.setState({ definition: state.definition })
  ctx.applyBranding(state.definition)
  if (state.definition?.canvasPolicy?.storefrontEnabled === false) {
    enterWorkroomLayer()
  }

  await ctx.refreshSessionData()

  // Expose safe navigation hooks
  window.__openDemoProject = async (projectId) => {
    await ctx.openProject(projectId || state.projects[0]?.id)
  }
  window.__enterWorkroom = () => ctx.enterWorkroomSmart()
  window.__showStorefront = () => returnToStorefrontLayer()
  window.__openFileInCanvas = (fileOrId, opts) => ctx.workspaceCanvas?.openFile(fileOrId, opts)
  window.__openAndFocus = (fileId, anchor) => ctx.workspaceCanvas?.openAndFocus(fileId, anchor)
  window.__focusTimelineEvent = (seq) => ctx.timeline.focusEvent(seq)
  window.__closeCanvas = () => ctx.workspaceCanvas?.close()
  window.__openStudioDrawer = (tab) => ctx.openStudioProgressDrawer(tab)
  window.__refreshSharedSpaces = () => ctx.refreshSharedSpaces()
  window.__openBillingModal = (tab) => ctx.openCreditsModal(tab || 'wallet')
  window.__startFromTemplate = (templateId) => ctx.startProjectFromTemplate(templateId)
  window.__startBlankProject = (title) => ctx.startBlankProject(title)
  window.__openDropIntake = () => ctx.openDropIntakeView()
  window.__switchPreviewProject = (projectId, opts) => ctx.switchPreviewProject(projectId, opts)
  window.__switchPreviewSpace = (space, opts) => ctx.switchPreviewSpace(space, opts)
  window.__archiveProject = (projectId) => ctx.handleArchiveProject(projectId)
  window.__canvasRegistry = ctx.canvasRegistry
  window.__commerceKit = ctx.commerceKit
  window.__teamBoardKit = ctx.teamBoardKit
  window.__v5Integration = ctx.v5Integration
  window.__registerCanvasPlugin = (descriptor) => ctx.canvasRegistry.registerCanvasPlugin(descriptor)

  window.addEventListener('hashchange', () => {
    if (window.location.hash === '#workroom' && state.layer !== 'workroom') {
      void ctx.enterWorkroomSmart()
    }
  })

  const params = new URLSearchParams(window.location.search)
  const urlInvite = params.get('invite')?.trim() || ''
  if (urlInvite) {
    ctx.pendingInviteCode = urlInvite
    if (state.me?.authenticated && state.me?.aiAccess?.allowed === false) {
      try {
        const redeemed = await api.redeemInviteCode(urlInvite)
        if (redeemed?.aiAccess) state.me.aiAccess = redeemed.aiAccess
        ctx.pendingInviteCode = ''
        stripInviteQueryParam()
        ctx.showToast('邀请码已自动生效', 'ok', 3200)
      } catch {
        // Keep pendingInviteCode pre-filled for the user to inspect/retry in modal
      }
    }
  }

  const requestedProjectId = params.get('project')?.trim() || ''
  const requestedIntake = params.get('intake')?.trim() || ''
  const storefrontEnabled = state.definition?.canvasPolicy?.storefrontEnabled !== false
  const isOperatorShared = state.definition?.spacePolicy?.workspaceAccess === 'operator_shared'
  const isManualDropDefault =
    storefrontEnabled &&
    isDocStudioBlankProjectSupported() &&
    state.me?.deliveryReleaseMode === 'manual_release'

  if (!storefrontEnabled) {
    if (isOperatorShared && (!state.me?.authenticated || state.me?.isGuest || !state.me?.isOperator)) {
      await ctx.enterWorkroomSmart()
    } else if (requestedProjectId && state.me?.authenticated) {
      try {
        await ctx.openProject(requestedProjectId)
      } catch {
        await ctx.enterWorkroomSmart()
      }
    } else {
      await ctx.enterWorkroomSmart()
    }
  } else if (requestedIntake === 'drop') {
    await ctx.openDropIntakeView()
  } else if (requestedProjectId) {
    if (!state.me?.authenticated && state.me?.authMode === 'oidc') {
      if (api.isSafeRedirectUrl(state.me.oidcLoginUrl)) {
        el('oidc-login-link')?.setAttribute('href', state.me.oidcLoginUrl)
      }
      enterWorkroomLayer()
      setViewMode('oidc-gate')
    } else if (state.me?.authenticated) {
      try {
        await ctx.openProject(requestedProjectId)
        await ctx.checkReturningTopupOrder()
      } catch {
        await ctx.enterWorkroomSmart()
      }
    } else {
      await ctx.enterWorkroomSmart()
    }
  } else if (params.get('view') === 'new') {
    await ctx.startFreshConsultationView()
  } else if (
    params.get('view') === 'workroom' ||
    params.get('topupOrder') ||
    window.location.hash === '#workroom'
  ) {
    await ctx.enterWorkroomSmart()
    await ctx.checkReturningTopupOrder()
  } else if (isManualDropDefault) {
    await ctx.openDropIntakeView()
  } else {
    state.layer = 'storefront'
    renderStorefrontNavCta()
    ctx.storefront.showStorefront({ preserveScroll: true })
  }
  ctx.v5Integration?.sync()
}

init().catch((err) => {
  const main = document.querySelector('.studio-main')
  if (main) {
    main.textContent = `服务空间初始化失败：${err.message}`
  }
})
