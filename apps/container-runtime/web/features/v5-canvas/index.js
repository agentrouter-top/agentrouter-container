// XuZhang V5 Left Canvas Orchestrator & Live `container_canvas_focus` SSE Consumer (FE-2).
// Thin orchestrator delegating viewer mounting (`open-viewers.js`) and event/standalone boot (`canvas-events.js`).

import * as api from '../../modules/api.js'
import { getChatProjectId, getPreviewProjectId, setActiveLeftTab, setActiveSpace, state } from '../../modules/state.js'
import { mountRigidA4Viewer } from './a4-paper-viewer.js'
import {
  attachCanvasExternalRefBanner, attachCanvasReplaceRefreshBanner, buildDataCacheKey, buildNewTabPreviewUrl,
  buildReturnWorkroomUrl, createCanvasDataCache, createHoverPrefetchCoordinator, createKeepAliveViewerPool,
  dispatchSafeWindowEvent, mountCanvasWindowActions, parseStandaloneParams, syncCanvasFullscreenDom,
} from './cache.js'
import { createCanvasEventBridge } from './canvas-events.js'
import { detectPreviewKind, el } from './dom-utils.js'
import { mountHtmlDraftViewer } from './html-draft-viewer.js'
import { mountV5CodeMarkdownViewer, mountV5ImageViewer, mountV5PdfViewer, mountV5SpreadsheetViewer } from './non-word-viewers.js'
import { createCanvasViewerOpeners } from './open-viewers.js'
import { formatReadmeSubbarMeta, mountReadmeBriefing } from './readme-briefing.js'
import { bindV5CanvasSelectionBridge } from './selection-actions.js'
import { mountVersionHistoryPanel } from './version-history-panel.js'

const DESK_FOCUS_SELECTOR = '.v5-sheet-scroll, .v5-pdf-desk, .v5-a4-desk, .v5-reader-desk, .v5-editorial-desk, .v5-img-desk, .v5-ver-diff-scroll'
const pickArr = (a, b) => (Array.isArray(a) && a.length > 0 ? a : Array.isArray(b) ? b : [])

export function createV5CanvasController({
  rootEl = null, subbarEl = null, viewportEl = null, toastEl = null,
  apiClient = api, loadPdfJs = null, onShowToast = null, onTabChange = null,
  onDelegateSwarmView = null, onDelegatePersonalView = null, maxKeepAliveSlots = 6, skipAutoStandalone = false,
} = {}) {
  const standaloneCfg = parseStandaloneParams(), isStandaloneMode = standaloneCfg.active
  let destroyed = false, activeHandle = null, activeView = 'brief', activeFile = null
  let activeDownloadUrl = '', lastSubbarMeta = 'README.md · 自动维护 · v0.1'
  let openSeq = 0, openInFlight = false, activeAbortController = null, toastTimer = null
  let isFullscreen = isStandaloneMode, standaloneAutoOpened = false, openers = null, eventBridge = null

  const dataCache = createCanvasDataCache()
  const keepAlivePool = createKeepAliveViewerPool({ viewportEl, maxSlots: maxKeepAliveSlots })
  const prefetchCoord = createHoverPrefetchCoordinator({ dataCache, isBusy: () => destroyed || openInFlight })

  const resolveProjectId = (id = null) => id || getPreviewProjectId(state) || getChatProjectId(state) || null
  const resolveRepoFiles = () => pickArr(state.previewFiles, state.activeFiles)
  const resolvePersonalFiles = () => (Array.isArray(state.personalSpaceFiles) ? state.personalSpaceFiles : [])
  const resolveExternalRefs = () => pickArr(state.previewExternalRefs, state.externalRefs)
  const resolveProjectObj = (projectId = null) => {
    const pid = resolveProjectId(projectId)
    if (state.previewProject?.id === pid) return state.previewProject
    if (state.activeProject?.id === pid) return state.activeProject
    return (state.projects || []).find((p) => p?.id === pid) || state.previewProject || state.activeProject || null
  }
  const resolveAnnotationsForFile = (file) => {
    const all = pickArr(state.previewAnnotations, state.annotations)
    if (!file?.id) return all
    const matched = all.filter((a) => !a?.anchor?.targetId || a.anchor.targetId === file.id)
    return matched.length > 0 ? matched : all
  }
  const hasStandaloneTarget = () => Boolean(standaloneCfg.fileId || (standaloneCfg.space === 'external_ref' && standaloneCfg.refId))

  function emitToast(msg, tone = 'info') {
    if (!msg) return
    if (typeof onShowToast === 'function') { onShowToast(msg, tone); return }
    if (!toastEl) return
    toastEl.replaceChildren(el('div', { className: `v5-canvas-toast-pill is-${tone}`, text: String(msg) }))
    toastEl.classList.remove('hidden')
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = setTimeout(() => toastEl.classList.add('hidden'), 2800)
  }

  const selectionActions = bindV5CanvasSelectionBridge(viewportEl, {
    apiClient, dispatchEvent: dispatchSafeWindowEvent, onShowToast: emitToast,
    getContext: () => ({ projectId: resolveProjectId(), file: activeFile, space: state.activeSpace, view: activeView, downloadUrl: activeDownloadUrl, activeHandle }),
  })

  function abortInFlightOpen() {
    if (activeAbortController) { try { activeAbortController.abort() } catch { /* ignore */ }; activeAbortController = null }
    openInFlight = false
  }
  function beginOpenTransition() {
    abortInFlightOpen(); selectionActions?.dismiss?.()
    const seq = ++openSeq
    activeAbortController = typeof AbortController === 'function' ? new AbortController() : null
    openInFlight = true
    return { seq, signal: activeAbortController?.signal || null }
  }
  const finishOpenTransition = (seq) => { if (seq === openSeq) { openInFlight = false; activeAbortController = null } }
  const parkActiveSlot = () => { selectionActions?.dismiss?.(); activeDownloadUrl = ''; keepAlivePool.parkActive(); activeHandle = null }

  function renderSubbarMeta(metaText, { showVersionsBtn = false, versionLabel = '' } = {}) {
    lastSubbarMeta = String(metaText || '')
    if (!subbarEl) return
    const items = [el('span', { className: 'v5-subbar-whisper-meta', text: lastSubbarMeta })]
    if (showVersionsBtn) {
      items.push(el('button', { type: 'button', className: `v5-subbar-ver-chip${activeView === 'versions' ? ' is-active' : ''}`, text: `${versionLabel || 'v0.1'} · 版本记录`, on: { click: () => void openers?.openVersions?.() } }))
    }
    subbarEl.replaceChildren(...items)
  }

  function notifyTabChange() {
    const payload = { tab: activeView, space: state.activeSpace, projectId: resolveProjectId(), file: activeFile, subbarMeta: lastSubbarMeta }
    onTabChange?.(payload); dispatchSafeWindowEvent('xuzhang:canvas-tab-change', payload)
  }

  async function fetchWithDataCache({ space, projectId, file, kind, signal, fetcher, validate = null, bypassCache = false }) {
    const key = buildDataCacheKey({ space, projectId, file, kind })
    if (!bypassCache && dataCache.has(key)) return dataCache.get(key)
    if (!bypassCache) {
      const adopted = prefetchCoord.adopt(key)
      if (adopted) { await adopted; if (signal?.aborted || destroyed) return null; if (dataCache.has(key)) return dataCache.get(key) }
    }
    prefetchCoord.cancelUnadopted()
    const val = await fetcher(signal)
    if (signal?.aborted || destroyed) return null
    if (val !== null && val !== undefined && (typeof validate !== 'function' || validate(val))) dataCache.set(key, val, { fileId: file?.id || '', projectId: projectId || '' })
    return val
  }

  const syncFullscreenDom = (scopeEl = null) => syncCanvasFullscreenDom({ rootEl, scopeEl: scopeEl || keepAlivePool.getActiveSlot()?.el || viewportEl, isFullscreen, isStandaloneMode })

  function focusActiveViewerDesk(scopeEl) {
    const scope = scopeEl || keepAlivePool.getActiveSlot()?.el || viewportEl
    scope?.querySelector?.('[data-canvas-action="toggle-fullscreen"]')?.blur?.()
    if (typeof document !== 'undefined' && document.activeElement?.dataset?.canvasAction === 'toggle-fullscreen') document.activeElement.blur?.()
    const desk = scope?.querySelector?.(DESK_FOCUS_SELECTOR)
    if (desk) { if (desk.getAttribute?.('tabindex') === null) desk.setAttribute?.('tabindex', '-1'); desk.focus?.({ preventScroll: true }) }
  }

  function setFullscreen(next, { returnFocusToTrigger = false } = {}) {
    const target = Boolean(next), changed = isFullscreen !== target
    selectionActions?.dismiss?.(); isFullscreen = target; syncFullscreenDom()
    const curSlot = keepAlivePool.getActiveSlot(); if (curSlot) curSlot.lastFullscreen = isFullscreen
    if (changed) {
      const scope = curSlot?.el || viewportEl
      const fsTrigger = !isFullscreen && returnFocusToTrigger ? scope?.querySelector?.('[data-canvas-action="toggle-fullscreen"]') : null
      if (fsTrigger && typeof fsTrigger.focus === 'function') fsTrigger.focus({ preventScroll: true })
      else focusActiveViewerDesk(curSlot?.el)
      activeHandle?.applyScale?.()
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => { if (!destroyed) activeHandle?.applyScale?.() })
      dispatchSafeWindowEvent('xuzhang:canvas-fullscreen-change', { fullscreen: isFullscreen, standalone: isStandaloneMode })
    }
    return isFullscreen
  }

  const mountUniversalWindowActions = (slotHostEl, { fallbackTitle = '' } = {}) => mountCanvasWindowActions({
    scope: slotHostEl || viewportEl, rootEl, isFullscreen, isStandaloneMode, onToggleFullscreen: () => setFullscreen(!isFullscreen),
    newTabUrl: buildNewTabPreviewUrl({ space: activeFile?.isExternalRef ? 'external_ref' : state.activeSpace, projectId: resolveProjectId(), activeFile, activeView, repoFiles: resolveRepoFiles() }),
    returnUrl: buildReturnWorkroomUrl(resolveProjectId(), standaloneCfg.projectId),
    fallbackTitle: fallbackTitle || activeFile?.filename || 'README.md', activeView,
  })

  const showReplaceRefreshBanner = (fileId, versionNum = 2, filename = '') => {
    const slot = keepAlivePool.getActiveSlot()
    if (slot?.el && fileId && activeFile?.id === fileId) attachCanvasReplaceRefreshBanner(slot.el, { fileId, versionNum, filename: filename || activeFile?.filename || '' })
  }

  function commitMountedSlot({
    slotKey, slotEl, handle, view, leftTab = null, file = null, pid = '', space = 'repo', previewKind = '',
    metaStr, showVersionsBtn = false, versionLabel = '', fallbackTitle = '', page = null, section = null, highlight = null, seq,
  }) {
    if (isStandaloneMode && (file?.id === standaloneCfg.fileId || (standaloneCfg.space === 'external_ref' && file?.refId === standaloneCfg.refId))) standaloneAutoOpened = true
    activeHandle = handle
    renderSubbarMeta(metaStr, { showVersionsBtn, versionLabel })
    mountUniversalWindowActions(slotEl, { fallbackTitle: fallbackTitle || file?.filename || '文档预览' })
    if (file?.isExternalRef) attachCanvasExternalRefBanner(slotEl, file)
    const entry = {
      key: slotKey, el: slotEl, handle, view, leftTab, file, fileId: file?.id || '', projectId: pid || '', space, previewKind,
      downloadUrl: activeDownloadUrl, subbarMeta: metaStr, showVersionsBtn, versionLabel,
      lastRailCollapsed: Boolean(state.railCollapsed), lastFullscreen: isFullscreen, scrollPositions: [],
    }
    keepAlivePool.commitSlot(slotKey, entry)
    if (page || section || highlight) handle?.focusTarget?.({ page, section, highlight })
    finishOpenTransition(seq); notifyTabChange()
    return entry
  }

  function restoreParkedSlot(slotKey, { page = null, section = null, highlight = null } = {}) {
    if (!keepAlivePool.hasParked(slotKey)) return null
    abortInFlightOpen(); ++openSeq; selectionActions?.dismiss?.()
    const entry = keepAlivePool.activateParked(slotKey)
    if (!entry) return null
    activeHandle = entry.handle; activeView = entry.view; activeFile = entry.file || null; activeDownloadUrl = entry.downloadUrl || ''
    if (entry.file && entry.view === 'file') {
      state.activePreviewFile = { id: entry.file.id, path: entry.file.path || entry.file.filename, filename: entry.file.filename, previewKind: entry.previewKind || detectPreviewKind(entry.file), space: entry.space }
    }
    setActiveSpace(entry.space === 'external_ref' ? 'repo' : entry.space)
    if ((entry.space === 'repo' || entry.space === 'external_ref') && entry.leftTab) setActiveLeftTab(entry.leftTab)
    renderSubbarMeta(entry.subbarMeta, { showVersionsBtn: entry.showVersionsBtn, versionLabel: entry.versionLabel })
    syncFullscreenDom(entry.el)
    const curCollapsed = Boolean(state.railCollapsed)
    if (entry.lastRailCollapsed !== curCollapsed) { entry.lastRailCollapsed = curCollapsed; entry.handle?.setRailCollapsed?.(curCollapsed) }
    else if (entry.lastFullscreen !== isFullscreen) { entry.lastFullscreen = isFullscreen; entry.handle?.applyScale?.() }
    if (section && entry.view === 'brief') entry.handle?.focusSection?.(section)
    else if (page || section || highlight) entry.handle?.focusTarget?.({ page, section, highlight })
    notifyTabChange()
    return entry.handle
  }

  const shared = {
    viewportEl, apiClient, loadPdfJs, dataCache, keepAlivePool, prefetchCoord, standaloneCfg, isStandaloneMode,
    isDestroyed: () => destroyed, isOpenInFlight: () => openInFlight, getOpenSeq: () => openSeq,
    getActiveHandle: () => activeHandle, setActiveHandle: (h) => { activeHandle = h }, getActiveView: () => activeView, setActiveView: (v) => { activeView = v },
    getActiveFile: () => activeFile, setActiveFile: (f) => { activeFile = f }, setActiveDownloadUrl: (u) => { activeDownloadUrl = u },
    getIsFullscreen: () => isFullscreen, setFullscreen, getStandaloneAutoOpened: () => standaloneAutoOpened, setStandaloneAutoOpened: (v) => { standaloneAutoOpened = Boolean(v) }, hasStandaloneTarget,
    resolveProjectId, resolveRepoFiles, resolvePersonalFiles, resolveExternalRefs, resolveProjectObj, resolveAnnotationsForFile,
    emitToast, abortInFlightOpen, beginOpenTransition, finishOpenTransition, parkActiveSlot, renderSubbarMeta, notifyTabChange,
    fetchWithDataCache, mountUniversalWindowActions, showReplaceRefreshBanner, commitMountedSlot, restoreParkedSlot, onDelegateSwarmView, onDelegatePersonalView,
    getTryOpenStandaloneTarget: () => eventBridge.tryOpenStandaloneTarget, getInvalidateProject: () => eventBridge.invalidateProject,
  }
  openers = createCanvasViewerOpeners(shared); eventBridge = createCanvasEventBridge({ ...shared, openers }); eventBridge.bindEvents()
  if (isStandaloneMode) { syncFullscreenDom(); if (!skipAutoStandalone) void eventBridge.tryOpenStandaloneTarget() }

  return {
    openBrief: openers.openBrief, openDoc: openers.openRigidA4Doc, openRigidA4Doc: openers.openRigidA4Doc, openFile: openers.openFile, openVersions: openers.openVersions,
    handleCanvasFocus: eventBridge.handleCanvasFocus, prefetchFile: eventBridge.prefetchFile, invalidateFiles: eventBridge.invalidateFiles, invalidateProject: eventBridge.invalidateProject,
    getCacheStats: () => ({ pool: keepAlivePool.getStats(), data: dataCache.getStats() }),
    isFullscreen: () => isFullscreen, isStandaloneMode: () => isStandaloneMode, setFullscreen, toggleFullscreen: () => setFullscreen(!isFullscreen),
    setRailCollapsed(collapsed) { const next = Boolean(collapsed); state.railCollapsed = next; const s = keepAlivePool.getActiveSlot(); if (s) s.lastRailCollapsed = next; activeHandle?.setRailCollapsed?.(next) },
    getState: () => ({ view: activeView, file: activeFile, subbarMeta: lastSubbarMeta, activeHandle, rootEl, fullscreen: isFullscreen, standalone: isStandaloneMode }),
    destroy() {
      destroyed = true; abortInFlightOpen(); prefetchCoord.destroy(); if (toastTimer) clearTimeout(toastTimer)
      selectionActions?.destroy?.(); keepAlivePool.destroyAll(); dataCache.clear(); activeHandle = null; rootEl?.classList?.remove?.('is-canvas-fullscreen')
      if (typeof document !== 'undefined') document.body?.classList?.remove?.('v5-canvas-fullscreen-mode', 'v5-canvas-standalone-mode')
      eventBridge.unbindEvents()
    },
  }
}

let singletonV5Canvas = null
export function initV5CanvasRuntime(opts = {}) {
  if (typeof document === 'undefined') return null
  if (singletonV5Canvas && !opts.forceRecreate) return singletonV5Canvas
  singletonV5Canvas?.destroy?.()
  singletonV5Canvas = createV5CanvasController({ rootEl: opts.rootEl || document.getElementById('v5-canvas-root'), subbarEl: opts.subbarEl || document.getElementById('v5-canvas-subbar-mount'), viewportEl: opts.viewportEl || document.getElementById('v5-canvas-viewport-mount'), toastEl: opts.toastEl || document.getElementById('v5-canvas-toast-mount'), ...(opts.apiClient ? { apiClient: opts.apiClient } : {}), skipAutoStandalone: Boolean(opts.skipAutoStandalone), onShowToast: opts.onShowToast || null })
  if (typeof window !== 'undefined') window.__v5Canvas = singletonV5Canvas
  return singletonV5Canvas
}

export { formatReadmeSubbarMeta, mountReadmeBriefing, mountRigidA4Viewer, mountV5PdfViewer, mountV5ImageViewer, mountV5SpreadsheetViewer, mountV5CodeMarkdownViewer, mountVersionHistoryPanel, mountHtmlDraftViewer }
