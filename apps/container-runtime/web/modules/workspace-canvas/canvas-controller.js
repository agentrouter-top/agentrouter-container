// Workspace Canvas Controller: composes split resizer, header chrome, file session,
// project context sync, project-level views, and the V5 canvas runtime bridge.

import { initV5CanvasRuntime } from '../../features/v5-canvas/index.js'
import { DEFAULT_ANNOTATION_PRESETS } from './canvas-registry-core.js'
import { createSplitResizer } from './canvas-split-resizer.js'
import {
  buildVirtualMasterDocFile,
  invalidateBufferCache as invalidateStateBufferCache,
  isMasterDocAvailable,
} from './canvas-file-resolver.js'
import {
  getDefaultOpenFileForState,
  isFilePreviewableForState,
  listMergedViewers,
  registerLocalViewer,
  unregisterLocalViewer,
} from './canvas-viewer-resolver.js'
import { createCanvasHeaderManager } from './canvas-header-shell.js'
import { createCanvasFileSession } from './canvas-file-session.js'
import { createCanvasProjectContextSync } from './canvas-project-context.js'
import { createCanvasProjectViews } from './canvas-project-views.js'
import { createDeliverableDiffController } from './deliverable-diff-controller.js'

function createInitialCanvasState() {
  return {
    definition: null,
    project: null,
    chatProjectId: null,
    files: [],
    events: [],
    annotations: [],
    annotationPresets: [...DEFAULT_ANNOTATION_PRESETS],
    sharedSpaces: { studioFiles: [], customerFiles: [] },
    activeMasterDoc: null,
    masterDocProbeToken: 0,
    activeCanvasRegistry: null,
    localViewers: [],
    catalog: {
      groups: [],
      fileIdToGroup: new Map(),
      bundleMap: new Map(),
      visibleFiles: [],
      projectVisible: [],
    },
    isOpen: false,
    activeFile: null,
    openFileIds: [],
    activeMountCleanup: null,
    activeOverflowCleanup: null,
    activeViewerHandle: null,
    activeCtx: null,
    isExplicitOperator: false,
    activeHeaderEl: null,
    activeUpdateBannerEl: null,
    activeBodyHost: null,
    spaceDrawerOpen: false,
    spaceBadgePulseTimer: null,
    isDiffModeActive: false,
    canvasActivities: [],
    openToken: 0,
    lastPanoramaSig: '',
    lastProjectContextSig: '',
    bufferCache: new Map(),
  }
}

export function createWorkspaceCanvasController({
  appEl,
  splitEl,
  resizerEl,
  paneEl,
  canvasRegistry = null,
  fetchMasterDoc = null,
  compileMasterDoc = null,
  autoCheckMasterDoc = false,
  onQuoteToChat,
  onOpenStateChange,
  onShowToast,
  onAnnotationCreated,
  onDraftSaved,
  onFocusTimelineEvent,
  onOpenSpaceDrawer,
  onRespondCard,
  onUploadProjectFiles,
  onQuotaBlocked,
  onSubmitStaged,
  onClearStaged,
  onMasterDocLoaded,
  onQuickPrompt,
} = {}) {
  const state = createInitialCanvasState()
  const callbacks = {
    onQuoteToChat,
    onOpenStateChange,
    onShowToast,
    onAnnotationCreated,
    onDraftSaved,
    onFocusTimelineEvent,
    onOpenSpaceDrawer,
    onRespondCard,
    onUploadProjectFiles,
    onQuotaBlocked,
    onSubmitStaged,
    onClearStaged,
    onMasterDocLoaded,
    onQuickPrompt,
  }

  const v5CanvasRuntime =
    typeof document !== 'undefined' && document.getElementById('v5-canvas-root')
      ? initV5CanvasRuntime({ onShowToast })
      : null

  const deliverableDiffCtrl =
    typeof document !== 'undefined'
      ? createDeliverableDiffController({ onShowToast }).mount()
      : null

  const splitResizer = createSplitResizer({ appEl, splitEl, resizerEl })

  function resolveStageEl() {
    if (!paneEl) return null
    return paneEl.querySelector?.('#workspace-canvas-stage') || paneEl
  }

  function clearUpdateBanner() {
    if (state.activeUpdateBannerEl) {
      state.activeUpdateBannerEl.remove()
      state.activeUpdateBannerEl = null
    }
  }

  function clearOverflowCleanup() {
    if (typeof state.activeOverflowCleanup === 'function') {
      try {
        state.activeOverflowCleanup()
      } catch {
        // ignore cleanup errors
      }
    }
    state.activeOverflowCleanup = null
  }

  function unmountActiveViewer() {
    clearOverflowCleanup()
    if (typeof state.activeMountCleanup === 'function') {
      try {
        state.activeMountCleanup()
      } catch {
        // ignore cleanup errors
      }
    }
    state.activeMountCleanup = null
    state.activeViewerHandle = null
    state.activeCtx = null
  }

  function syncOpenClasses() {
    if (appEl) appEl.classList.toggle('has-canvas-open', state.isOpen)
    if (splitEl) splitEl.classList.toggle('is-canvas-open', state.isOpen)
    if (resizerEl) resizerEl.classList.toggle('hidden', !state.isOpen)
    if (paneEl) paneEl.classList.toggle('hidden', !state.isOpen)
    onOpenStateChange?.(state.isOpen, state.activeFile)
  }

  async function flushUnsavedDraft() {
    if (!state.activeViewerHandle) return true
    if (typeof state.activeViewerHandle.flushPendingDraft === 'function') {
      return Boolean(await state.activeViewerHandle.flushPendingDraft())
    }
    return true
  }

  function hasUnsavedChanges() {
    return Boolean(state.activeViewerHandle?.hasUnsavedChanges?.())
  }

  function invalidateBufferCache(fileIds = []) {
    invalidateStateBufferCache(state, v5CanvasRuntime, fileIds)
  }

  let fileSession = null
  let projectContext = null
  let projectViews = null

  const headerMgr = createCanvasHeaderManager({
    state,
    paneEl,
    resolveStageEl,
    onOpenSpaceDrawer,
    onOpenFile: (file, opts) => fileSession.openFile(file, opts),
    onOpenDeliverableDiff: (file) =>
      void deliverableDiffCtrl?.openForFile(file, { projectId: state.project?.id || null }),
    onClose: () => close(),
  })

  function finishCloseSync() {
    if (!state.isOpen && !state.activeFile) return true
    state.openToken += 1
    unmountActiveViewer()
    clearUpdateBanner()
    headerMgr.cleanup()
    state.isOpen = false
    state.isDiffModeActive = false
    state.activeFile = null
    state.openFileIds = []
    state.activeHeaderEl = null
    state.activeBodyHost = null
    state.lastPanoramaSig = ''
    const stageEl = resolveStageEl()
    if (paneEl) {
      paneEl.classList.remove('is-diff-active')
    }
    if (stageEl) {
      stageEl.replaceChildren()
    }
    syncOpenClasses()
    return true
  }

  function close({ skipFlush = false } = {}) {
    if (!state.isOpen && !state.activeFile) return true
    if (
      !skipFlush &&
      state.activeViewerHandle?.hasUnsavedChanges?.() &&
      typeof state.activeViewerHandle?.flushPendingDraft === 'function'
    ) {
      return flushUnsavedDraft().then((saved) => {
        if (
          !saved &&
          typeof window !== 'undefined' &&
          !window.confirm('自动保存草稿失败，关闭画布将丢失未保存修改，确定继续吗？')
        ) {
          return false
        }
        return finishCloseSync()
      })
    }
    return finishCloseSync()
  }

  fileSession = createCanvasFileSession({
    state,
    paneEl,
    headerMgr,
    resolveStageEl,
    compileMasterDoc,
    callbacks,
    unmountActiveViewer,
    clearOverflowCleanup,
    clearUpdateBanner,
    syncOpenClasses,
    flushUnsavedDraft,
    invalidateBufferCache,
    close,
  })

  projectContext = createCanvasProjectContextSync({
    state,
    splitResizer,
    headerMgr,
    fetchMasterDoc,
    autoCheckMasterDoc,
    openFile: (file, opts) => fileSession.openFile(file, opts),
    close,
    loadMasterDoc: (pid, opts) => projectViews.loadMasterDoc(pid, opts),
  })

  projectViews = createCanvasProjectViews({
    state,
    headerMgr,
    fetchMasterDoc,
    callbacks,
    openFile: (file, opts) => fileSession.openFile(file, opts),
    setProjectContext: (ctx) => projectContext.setProjectContext(ctx),
    unmountActiveViewer,
    clearUpdateBanner,
    syncOpenClasses,
    flushUnsavedDraft,
  })

  const controllerApi = {
    setProjectContext: projectContext.setProjectContext,
    setSharedSpaces: projectContext.setSharedSpaces,
    setUploadingFiles() {
      // Upload status lives cleanly in the Slide-Over Space Drawer and transient notice pill.
    },
    setSpaceDrawerOpen(open) {
      state.spaceDrawerOpen = Boolean(open)
      headerMgr.syncHeaderSpaceTrigger()
    },
    syncSpaceCount: headerMgr.syncHeaderSpaceTrigger,
    pulseSpaceBadge: headerMgr.pulseSpaceBadge,
    setAnnotations: fileSession.setAnnotations,
    upsertAnnotation: fileSession.upsertAnnotation,
    setCanvasActivity: fileSession.setCanvasActivity,
    notifyFileUpdated: fileSession.notifyFileUpdated,
    invalidateBufferCache,
    loadMasterDoc: projectViews.loadMasterDoc,
    getMasterDoc: () => state.activeMasterDoc,
    openMasterDoc: (docOverride) => {
      const doc = docOverride || state.activeMasterDoc
      if (!isMasterDocAvailable(doc)) return Promise.resolve(false)
      if (docOverride) state.activeMasterDoc = docOverride
      return fileSession.openFile(buildVirtualMasterDocFile(state, doc))
    },
    switchPreviewProject: projectViews.switchPreviewProject,
    openEmptyProjectPreview: projectViews.openEmptyProjectPreview,
    registerViewer: (viewerDef) => registerLocalViewer(state, viewerDef),
    unregisterViewer: (viewerId) => unregisterLocalViewer(state, viewerId),
    listViewers: () => listMergedViewers(state),
    setCanvasRegistry(nextRegistry, { skipMount = false } = {}) {
      state.activeCanvasRegistry = nextRegistry || null
      if (state.activeCanvasRegistry && !skipMount) {
        state.activeCanvasRegistry.attachWorkspaceCanvas?.(controllerApi)
      }
      return state.activeCanvasRegistry
    },
    getCanvasRegistry: () => state.activeCanvasRegistry,
    getV5Canvas: () => v5CanvasRuntime,
    openV5Brief: (projectId, opts) => v5CanvasRuntime?.openBrief?.(projectId, opts) ?? null,
    openV5Doc: (fileOrId, opts) => v5CanvasRuntime?.openRigidA4Doc?.(fileOrId, opts) ?? null,
    openV5Versions: (projectId, opts) => v5CanvasRuntime?.openVersions?.(projectId, opts) ?? null,
    openDeliverableDiff: (fileOrRef, opts) => deliverableDiffCtrl?.openForFile(fileOrRef, opts) ?? Promise.resolve(false),
    handleCanvasFocus: (focusPayload) => v5CanvasRuntime?.handleCanvasFocus?.(focusPayload) ?? false,
    openFile: fileSession.openFile,
    openSpaceExplorer: projectViews.openSpaceExplorer,
    openFileSpaceView: projectViews.openFileSpaceView,
    openAndFocus: fileSession.openAndFocus,
    close,
    flushUnsavedDraft,
    hasUnsavedChanges,
    isOpen: () => state.isOpen,
    getActiveFile: () => state.activeFile,
    getPreviewProject: () => state.project,
    getActiveViewerHandle: () => state.activeViewerHandle,
    getPreviewableFiles: () => state.catalog.visibleFiles.filter((f) => isFilePreviewableForState(state, f)),
    getDefaultOpenFile: () => getDefaultOpenFileForState(state),
  }

  if (canvasRegistry) {
    controllerApi.setCanvasRegistry(canvasRegistry)
  }

  return controllerApi
}
