// XuZhang V5 Left Canvas Orchestrator & Live `container_canvas_focus` SSE Consumer (FE-2).
// Owns `#v5-canvas-root` (`subbar-mount` + `viewport-mount`) and coordinates:
//   - Keep-Alive LRU Mounted Viewer Pool (6 slots, <16ms warm switches preserving scrollTop & zoom)
//   - Shared 48MB Byte/Text/Parsed-Workbook LRU Cache + 120ms Hover-Intent Prefetch + AbortController
//   - Optimistic <16ms Solid-Porcelain Loading Skeleton on cache-miss switches (solid porcelain surface)
//   - Universal README.md, Rigid 794x1123 A4, Non-Word Viewers (PDF/Image/Sheet/Code), Version Diff
//   - Universal Fullscreen Expand (`⛶`), Open in New Tab (`↗`) & `?standalone=preview` Boot

import * as api from '../../modules/api.js'
import { getChatProjectId, getPreviewProjectId, setActiveLeftTab, setActiveSpace, state } from '../../modules/state.js'
import {
  PREFETCH_MAX_FILE_BYTES, attachCanvasExternalRefBanner, attachCanvasReplaceRefreshBanner, buildDataCacheKey, buildFileAccessors, buildNewTabPreviewUrl, buildReturnWorkroomUrl,
  buildSlotKey, createCanvasDataCache, createCanvasSkeletonEl, createHoverPrefetchCoordinator, createKeepAliveViewerPool,
  dispatchSafeWindowEvent, isAbortError, mountCanvasWindowActions, parseStandaloneParams, syncCanvasFullscreenDom,
} from './cache.js'
import {
  buildBinaryFallbackCard, buildEmptyA4Card, detectPreviewKind, el, findBestMatchingFile, getBasename,
  hasPdfMagicBytes, isGotenbergDocxEligible, isNonTextBinaryFile, isOfficePdfConvertible, selectPrimaryRigidA4Doc,
} from './dom-utils.js'
import { mountReadmeBriefing, formatReadmeSubbarMeta } from './readme-briefing.js'
import { mountRigidA4Viewer } from './a4-paper-viewer.js'
import { mountV5CodeMarkdownViewer, mountV5ImageViewer, mountV5PdfViewer, mountV5SpreadsheetViewer } from './non-word-viewers.js'
import { mountHtmlDraftViewer } from './html-draft-viewer.js'
import { buildArtifactHtmlPreviewUrl } from '../v5-artifacts/api-artifacts.js'
import { bindV5CanvasSelectionBridge } from './selection-actions.js'
import { mountVersionHistoryPanel } from './version-history-panel.js'

let docxBundlePromise = null
const lazyLoadDocxPreview = () => (docxBundlePromise ||= import('../../vendor/docx-preview-bundle.min.js'))

export function createV5CanvasController({
  rootEl = null, subbarEl = null, viewportEl = null, toastEl = null,
  apiClient = api, loadPdfJs = null, onShowToast = null, onTabChange = null,
  onDelegateSwarmView = null, onDelegatePersonalView = null, maxKeepAliveSlots = 6,
  skipAutoStandalone = false,
} = {}) {
  const standaloneCfg = parseStandaloneParams()
  const isStandaloneMode = standaloneCfg.active
  let destroyed = false, activeHandle = null, activeView = 'brief', activeFile = null
  let activeDownloadUrl = '', lastSubbarMeta = 'README.md · 自动维护 · v0.1'
  let openSeq = 0, openInFlight = false, activeAbortController = null, toastTimer = null
  let isFullscreen = isStandaloneMode, standaloneAutoOpened = false, standaloneFetchingPersonal = false
  let lastHandledKeyEvt = null

  const dataCache = createCanvasDataCache()
  const keepAlivePool = createKeepAliveViewerPool({ viewportEl, maxSlots: maxKeepAliveSlots })
  const prefetchCoord = createHoverPrefetchCoordinator({ dataCache, isBusy: () => destroyed || openInFlight })

  const resolveProjectId = (overrideId = null) => overrideId || getPreviewProjectId(state) || getChatProjectId(state) || null
  const resolveRepoFiles = () => (Array.isArray(state.previewFiles) && state.previewFiles.length > 0 ? state.previewFiles : Array.isArray(state.activeFiles) ? state.activeFiles : [])
  const resolvePersonalFiles = () => (Array.isArray(state.personalSpaceFiles) ? state.personalSpaceFiles : [])
  const resolveProjectObj = (projectId = null) => {
    const pid = resolveProjectId(projectId)
    if (state.previewProject?.id === pid) return state.previewProject
    if (state.activeProject?.id === pid) return state.activeProject
    return (state.projects || []).find((p) => p?.id === pid) || state.previewProject || state.activeProject || null
  }
  const resolveAnnotationsForFile = (file) => {
    const all = Array.isArray(state.previewAnnotations) && state.previewAnnotations.length > 0 ? state.previewAnnotations : Array.isArray(state.annotations) ? state.annotations : []
    if (!file?.id) return all
    const matched = all.filter((a) => !a?.anchor?.targetId || a.anchor.targetId === file.id)
    return matched.length > 0 ? matched : all
  }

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
  function finishOpenTransition(seq) { if (seq === openSeq) { openInFlight = false; activeAbortController = null } }
  function parkActiveSlot() { selectionActions?.dismiss?.(); activeDownloadUrl = ''; keepAlivePool.parkActive(); activeHandle = null }

  function renderSubbarMeta(metaText, { showVersionsBtn = false, versionLabel = '' } = {}) {
    lastSubbarMeta = String(metaText || '')
    if (!subbarEl) return
    const items = [el('span', { className: 'v5-subbar-whisper-meta', text: lastSubbarMeta })]
    if (showVersionsBtn) {
      items.push(el('button', {
        type: 'button', className: `v5-subbar-ver-chip${activeView === 'versions' ? ' is-active' : ''}`,
        text: `${versionLabel || 'v0.1'} · 版本记录`, on: { click: () => void openVersions() },
      }))
    }
    subbarEl.replaceChildren(...items)
  }

  function notifyTabChange() {
    const payload = { tab: activeView, space: state.activeSpace, projectId: resolveProjectId(), file: activeFile, subbarMeta: lastSubbarMeta }
    onTabChange?.(payload)
    dispatchSafeWindowEvent('xuzhang:canvas-tab-change', payload)
  }

  async function fetchWithDataCache({ space, projectId, file, kind, signal, fetcher, validate = null, bypassCache = false }) {
    const key = buildDataCacheKey({ space, projectId, file, kind })
    if (!bypassCache && dataCache.has(key)) return dataCache.get(key)
    if (!bypassCache) {
      const adopted = prefetchCoord.adopt(key)
      if (adopted) {
        await adopted
        if (signal?.aborted || destroyed) return null
        if (dataCache.has(key)) return dataCache.get(key)
      }
    }
    prefetchCoord.cancelUnadopted()
    const val = await fetcher(signal)
    if (signal?.aborted || destroyed) return null
    if (val !== null && val !== undefined && (typeof validate !== 'function' || validate(val))) {
      dataCache.set(key, val, { fileId: file?.id || '', projectId: projectId || '' })
    }
    return val
  }

  const syncFullscreenDom = (scopeEl = null) => syncCanvasFullscreenDom({
    rootEl, scopeEl: scopeEl || keepAlivePool.getActiveSlot()?.el || viewportEl, isFullscreen, isStandaloneMode,
  })

  function focusActiveViewerDesk(scopeEl) {
    const scope = scopeEl || keepAlivePool.getActiveSlot()?.el || viewportEl
    scope?.querySelector?.('[data-canvas-action="toggle-fullscreen"]')?.blur?.()
    if (typeof document !== 'undefined' && document.activeElement?.dataset?.canvasAction === 'toggle-fullscreen') document.activeElement.blur?.()
    const desk = scope?.querySelector?.('.v5-sheet-scroll, .v5-pdf-desk, .v5-a4-desk, .v5-reader-desk, .v5-editorial-desk, .v5-img-desk, .v5-ver-diff-scroll')
    if (desk) { if (desk.getAttribute?.('tabindex') === null) desk.setAttribute?.('tabindex', '-1'); desk.focus?.({ preventScroll: true }) }
  }

  function setFullscreen(next) {
    const target = Boolean(next), changed = isFullscreen !== target
    selectionActions?.dismiss?.(); isFullscreen = target; syncFullscreenDom()
    const curSlot = keepAlivePool.getActiveSlot(); if (curSlot) curSlot.lastFullscreen = isFullscreen
    if (changed) {
      focusActiveViewerDesk(curSlot?.el); activeHandle?.applyScale?.()
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => { if (!destroyed) activeHandle?.applyScale?.() })
      dispatchSafeWindowEvent('xuzhang:canvas-fullscreen-change', { fullscreen: isFullscreen, standalone: isStandaloneMode })
    }
    return isFullscreen
  }

  function mountUniversalWindowActions(slotHostEl, { fallbackTitle = '' } = {}) {
    mountCanvasWindowActions({
      scope: slotHostEl || viewportEl, rootEl, isFullscreen, isStandaloneMode,
      onToggleFullscreen: () => setFullscreen(!isFullscreen),
      newTabUrl: buildNewTabPreviewUrl({ space: state.activeSpace, projectId: resolveProjectId(), activeFile, activeView, repoFiles: resolveRepoFiles() }),
      returnUrl: buildReturnWorkroomUrl(resolveProjectId(), standaloneCfg.projectId),
      fallbackTitle: fallbackTitle || activeFile?.filename || 'README.md', activeView,
    })
  }

  function showReplaceRefreshBanner(fileId, versionNum = 2, filename = '') {
    const slot = keepAlivePool.getActiveSlot()
    if (!slot?.el || !fileId || activeFile?.id !== fileId) return
    attachCanvasReplaceRefreshBanner(slot.el, { fileId, versionNum, filename: filename || activeFile?.filename || '' })
  }

  function commitMountedSlot({
    slotKey, slotEl, handle, view, leftTab = null, file = null, pid = '', space = 'repo', previewKind = '',
    metaStr, showVersionsBtn = false, versionLabel = '', fallbackTitle = '', page = null, section = null, highlight = null, seq,
  }) {
    if (isStandaloneMode && file?.id === standaloneCfg.fileId) standaloneAutoOpened = true
    activeHandle = handle
    renderSubbarMeta(metaStr, { showVersionsBtn, versionLabel })
    mountUniversalWindowActions(slotEl, { fallbackTitle: fallbackTitle || file?.filename || '文档预览' })
    if (file?.isExternalRef) attachCanvasExternalRefBanner(slotEl, file)
    const entry = {
      key: slotKey, el: slotEl, handle, view, leftTab, file, fileId: file?.id || '', projectId: pid || '', space,
      previewKind, downloadUrl: activeDownloadUrl, subbarMeta: metaStr, showVersionsBtn, versionLabel,
      lastRailCollapsed: Boolean(state.railCollapsed), lastFullscreen: isFullscreen, scrollPositions: [],
    }
    keepAlivePool.commitSlot(slotKey, entry)
    if (page || section || highlight) handle?.focusTarget?.({ page, section, highlight })
    finishOpenTransition(seq)
    notifyTabChange()
    return entry
  }

  function restoreParkedSlot(slotKey, { page = null, section = null, highlight = null } = {}) {
    if (!keepAlivePool.hasParked(slotKey)) return null
    abortInFlightOpen(); ++openSeq; selectionActions?.dismiss?.()
    const entry = keepAlivePool.activateParked(slotKey)
    if (!entry) return null

    activeHandle = entry.handle; activeView = entry.view; activeFile = entry.file || null; activeDownloadUrl = entry.downloadUrl || ''
    if (entry.file && entry.view === 'file') {
      state.activePreviewFile = {
        id: entry.file.id, path: entry.file.path || entry.file.filename, filename: entry.file.filename,
        previewKind: entry.previewKind || detectPreviewKind(entry.file), space: entry.space,
      }
    }
    setActiveSpace(entry.space)
    if (entry.space === 'repo' && entry.leftTab) setActiveLeftTab(entry.leftTab)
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

  async function tryOpenStandaloneTarget() {
    if (destroyed || !isStandaloneMode || standaloneAutoOpened || !standaloneCfg.fileId) return false
    const matchOpts = { fileId: standaloneCfg.fileId, path: standaloneCfg.fileId, basename: standaloneCfg.fileId }
    const pools = standaloneCfg.space === 'personal'
      ? [{ space: 'personal', list: resolvePersonalFiles() }, { space: 'repo', list: resolveRepoFiles() }]
      : [{ space: 'repo', list: resolveRepoFiles() }, { space: 'personal', list: resolvePersonalFiles() }]
    for (const pool of pools) {
      const hit = findBestMatchingFile(pool.list, matchOpts)
      if (hit) { standaloneAutoOpened = true; await openFile(hit, { space: pool.space, projectId: standaloneCfg.projectId || resolveProjectId() }); return true }
    }
    if (standaloneCfg.space === 'personal' && !standaloneFetchingPersonal && typeof apiClient.listPersonalSpaceFiles === 'function') {
      standaloneFetchingPersonal = true
      try {
        const res = await apiClient.listPersonalSpaceFiles()
        if (!destroyed && Array.isArray(res?.files)) {
          state.personalSpaceFiles = res.files
          const hit = findBestMatchingFile(res.files, matchOpts)
          if (hit && !standaloneAutoOpened) { standaloneAutoOpened = true; await openFile(hit, { space: 'personal', projectId: standaloneCfg.projectId || resolveProjectId() }); return true }
        }
      } catch { /* wait for next hydration sync */ }
    }
    return false
  }

  // ---- 1. Universal `README.md` Project Briefing (`项目简报`) ----
  async function openBrief(projectIdOverride = null, { section = null, force = false } = {}) {
    if (destroyed || !viewportEl) return null
    if (isStandaloneMode && standaloneCfg.fileId && !force) {
      if (!standaloneAutoOpened && (await tryOpenStandaloneTarget())) return activeHandle
      if (standaloneAutoOpened && activeFile?.id === standaloneCfg.fileId) return activeHandle
    }
    const pid = resolveProjectId(projectIdOverride)
    if (pid) keepAlivePool.evictOtherRepoProjects(pid)
    const proj = resolveProjectObj(pid)
    const initialReadme = state.activeReadme && (!pid || state.activeReadme.projectId === pid) ? state.activeReadme : null
    const slotKey = buildSlotKey({ space: 'repo', projectId: pid, view: 'brief', versionHint: initialReadme?.updatedAt || initialReadme?.version || '' })
    if (!force) {
      const restored = restoreParkedSlot(slotKey, { section })
      if (restored) return restored
      if (keepAlivePool.getActiveKey() === slotKey && activeView === 'brief' && activeHandle) {
        if (section) activeHandle.focusSection?.(section)
        return activeHandle
      }
    }

    const { seq } = beginOpenTransition()
    const slotEl = keepAlivePool.allocateFreshSlot(slotKey)
    activeView = 'brief'; activeFile = null; activeDownloadUrl = ''
    setActiveSpace('repo'); setActiveLeftTab('brief')

    const verLabel = initialReadme?.version || proj?.latestVersion || 'v0.1'
    const metaStr = formatReadmeSubbarMeta(initialReadme)
    let slotEntryRef = null
    const handle = mountReadmeBriefing(slotEl, {
      projectId: pid, projectTitle: proj?.title || '', files: resolveRepoFiles(), initialReadme,
      fetchReadme: (id, opts) => apiClient.getProjectReadme(id, opts),
      onLoaded: (readmeData, subbarMeta) => {
        if (destroyed) return
        state.activeReadme = readmeData
        if (slotEntryRef) { slotEntryRef.subbarMeta = subbarMeta; slotEntryRef.versionLabel = readmeData?.version || proj?.latestVersion || 'v0.1' }
        if (seq !== openSeq) return
        renderSubbarMeta(subbarMeta, { showVersionsBtn: Boolean(pid), versionLabel: readmeData?.version || proj?.latestVersion || 'v0.1' })
        if (section) handle.focusSection(section)
      },
      onOpenInternalLink: (linkInfo) => dispatchSafeWindowEvent('xuzhang:canvas-focus', {
        focusId: `readme_${Date.now()}`, projectId: pid, view: 'doc', fileId: linkInfo.fileId || null,
        path: linkInfo.path || null, basename: linkInfo.basename || linkInfo.label || null, section: linkInfo.section || null, issuedAt: new Date().toISOString(),
      }),
      onOpenVersions: (verCode) => { void openVersions(pid, { initialVersionCode: verCode }) },
      onShowToast: emitToast,
    })

    slotEntryRef = commitMountedSlot({
      slotKey, slotEl, handle, view: 'brief', leftTab: 'brief', pid, space: 'repo',
      metaStr, showVersionsBtn: Boolean(pid), versionLabel: verLabel, fallbackTitle: 'README.md', seq,
    })
    if (section && initialReadme) handle.focusSection(section)
    return handle
  }

  // ---- 2. Rigid Fixed-Size A4 Stacked Paper Sheets (`主文档` / Personal Space `.docx`) ----
  async function openRigidA4Doc(
    fileOrId = null,
    { space = 'repo', projectId = null, page = null, section = null, highlight = null, markdownOverride = null } = {},
  ) {
    if (destroyed || !viewportEl) return null
    if (!fileOrId && isStandaloneMode && standaloneCfg.fileId) {
      if (!standaloneAutoOpened && (await tryOpenStandaloneTarget())) return activeHandle
      if (standaloneAutoOpened && activeFile?.id === standaloneCfg.fileId) return activeHandle
    }
    const resolvedSpace = space === 'personal' ? 'personal' : 'repo'
    const pid = resolvedSpace === 'repo' ? resolveProjectId(projectId) : null
    if (resolvedSpace === 'repo' && pid) keepAlivePool.evictOtherRepoProjects(pid)
    const proj = resolvedSpace === 'repo' ? resolveProjectObj(pid) : null
    const pool = resolvedSpace === 'personal' ? resolvePersonalFiles() : resolveRepoFiles()

    let targetFile = null
    if (fileOrId && typeof fileOrId === 'object') targetFile = fileOrId
    else if (typeof fileOrId === 'string') targetFile = findBestMatchingFile(pool, { fileId: fileOrId, path: fileOrId, basename: fileOrId })
    else if (resolvedSpace === 'repo') targetFile = selectPrimaryRigidA4Doc(pool, proj?.primaryDocFileId || null)

    if (markdownOverride === null && targetFile && isNonTextBinaryFile(targetFile)) {
      return openFile(targetFile, { space: resolvedSpace, projectId: pid, page, section, highlight })
    }

    const overrideHint = markdownOverride !== null ? `ov:${markdownOverride.length}:${markdownOverride.slice(0, 24)}:${markdownOverride.slice(-16)}` : ''
    const slotKey = buildSlotKey({ space: resolvedSpace, projectId: pid, file: targetFile, view: 'doc', versionHint: overrideHint })
    const restored = restoreParkedSlot(slotKey, { page, section, highlight })
    if (restored) return restored

    const bypassCache = keepAlivePool.getActiveKey() === slotKey
    const { seq, signal } = beginOpenTransition()
    activeView = resolvedSpace === 'personal' ? 'file' : 'doc'
    activeFile = targetFile; activeDownloadUrl = ''
    setActiveSpace(resolvedSpace)
    if (resolvedSpace === 'repo') setActiveLeftTab('doc')

    const versionLabel = resolvedSpace === 'repo' ? targetFile?.version || proj?.latestVersion || state.activeReadme?.version || 'v0.1' : ''
    const showVersionsBtn = Boolean(pid && resolvedSpace === 'repo')
    const pdfLoaderOpt = typeof loadPdfJs === 'function' ? { loadPdfJs } : {}
    let markdown = markdownOverride !== null ? String(markdownOverride) : ''
    let docxBuffer = null

    if (targetFile?.id && (resolvedSpace === 'personal' || pid)) {
      const kind = detectPreviewKind(targetFile)
      const access = buildFileAccessors(apiClient, targetFile, resolvedSpace, pid)
      activeDownloadUrl = access.downloadUrl || ''
      if (!markdown && isGotenbergDocxEligible(targetFile)) {
        const pdfKey = buildDataCacheKey({ space: resolvedSpace, projectId: pid, file: targetFile, kind: 'preview-pdf' })
        if (typeof access.fetchPreviewPdfBuffer === 'function') {
          if (bypassCache || !dataCache.has(pdfKey)) {
            renderSubbarMeta(`${access.spaceLabel} · 正在生成精准版式预览…`, { showVersionsBtn, versionLabel })
            keepAlivePool.mountTransient(createCanvasSkeletonEl({ filename: targetFile.filename || '主文档', metaLabel: '精准版式预览', kind: 'doc' }))
          }
          try {
            const pdfBuf = await fetchWithDataCache({ space: resolvedSpace, projectId: pid, file: targetFile, kind: 'preview-pdf', signal, fetcher: access.fetchPreviewPdfBuffer, validate: hasPdfMagicBytes, bypassCache })
            if (destroyed || seq !== openSeq || signal?.aborted) return null
            if (hasPdfMagicBytes(pdfBuf)) {
              const slotEl = keepAlivePool.allocateFreshSlot(slotKey)
              const pdfHandle = await mountV5PdfViewer(slotEl, {
                file: targetFile, fetchBuffer: async () => pdfBuf, downloadUrl: access.downloadUrl, ...pdfLoaderOpt,
                initialPage: Number(page) || 1,
                metaLabel: resolvedSpace === 'personal' ? '个人空间 · 精准版式预览' : '精准版式预览',
                loadingLabel: '正在生成精准版式预览…', versionLabel,
                onOpenVersions: resolvedSpace === 'repo' ? (ver) => void openVersions(pid, { initialVersionCode: ver }) : null,
                annotations: resolvedSpace === 'repo' ? resolveAnnotationsForFile(targetFile) : [],
                railCollapsed: Boolean(state.railCollapsed),
              })
              if (destroyed || seq !== openSeq || signal?.aborted) { pdfHandle?.destroy?.(); keepAlivePool.discardSlotEl(slotEl); return null }
              if (pdfHandle && pdfHandle.getPageCount() > 0 && !pdfHandle.isFallback?.()) {
                const pgCount = pdfHandle.getPageCount()
                const metaStr = resolvedSpace === 'personal' ? `个人空间 · 精准版式预览 · 共 ${pgCount} 页` : `精准版式预览 · 共 ${pgCount} 页`
                commitMountedSlot({
                  slotKey, slotEl, handle: pdfHandle, view: activeView, leftTab: resolvedSpace === 'repo' ? 'doc' : null,
                  file: targetFile, pid, space: resolvedSpace, metaStr, showVersionsBtn, versionLabel, fallbackTitle: targetFile?.filename || '主文档', page, section, highlight, seq,
                })
                return pdfHandle
              }
              pdfHandle?.destroy?.(); keepAlivePool.discardSlotEl(slotEl)
            }
          } catch (err) {
            if (destroyed || seq !== openSeq || signal?.aborted || isAbortError(err)) return null
          }
        }
        try { docxBuffer = await fetchWithDataCache({ space: resolvedSpace, projectId: pid, file: targetFile, kind: 'buffer', signal, fetcher: access.fetchBuffer, bypassCache }) }
        catch (err) { if (destroyed || seq !== openSeq || signal?.aborted || isAbortError(err)) return null; docxBuffer = null }
        if (destroyed || seq !== openSeq || signal?.aborted) return null
      } else if (!markdown && (kind === 'markdown' || kind === 'code')) {
        const textKey = buildDataCacheKey({ space: resolvedSpace, projectId: pid, file: targetFile, kind: 'text' })
        if (bypassCache || !dataCache.has(textKey)) {
          renderSubbarMeta(`${access.spaceLabel} · 正在载入文档…`, { showVersionsBtn, versionLabel })
          keepAlivePool.mountTransient(createCanvasSkeletonEl({ filename: targetFile.filename || '文档', metaLabel: '正在载入 A4 排版', kind: 'doc' }))
        }
        try { markdown = String((await fetchWithDataCache({ space: resolvedSpace, projectId: pid, file: targetFile, kind: 'text', signal, fetcher: access.fetchText, bypassCache })) || '') }
        catch (err) { if (destroyed || seq !== openSeq || signal?.aborted || isAbortError(err)) return null; markdown = '' }
        if (destroyed || seq !== openSeq || signal?.aborted) return null
      }
    }

    if (!markdown && !docxBuffer) {
      if (state.previewMasterDoc?.markdown) {
        markdown = String(state.previewMasterDoc.markdown)
      } else if (!targetFile) {
        const emptyCard = buildEmptyA4Card(() => void openBrief(pid))
        const emptySlot = keepAlivePool.mountTransient(emptyCard, { handle: { el: emptyCard, destroy() {} }, key: '__empty_a4__' })
        activeHandle = emptySlot.handle
        renderSubbarMeta('主文档 · 待起草', { showVersionsBtn: Boolean(pid), versionLabel: proj?.latestVersion || state.activeReadme?.version || 'v0.1' })
        mountUniversalWindowActions(emptySlot.el, { fallbackTitle: '主文档' })
        finishOpenTransition(seq); notifyTabChange()
        return activeHandle
      } else {
        markdown = `# ${proj?.title || '主文档'}\n\n暂无可预览的主文档内容，可向右侧主对话发送需求启动起草。`
      }
    }

    const slotEl = keepAlivePool.allocateFreshSlot(slotKey)
    const handle = mountRigidA4Viewer(slotEl, {
      filename: targetFile?.filename || proj?.primaryDocFilename || `${proj?.title || '主文档'}.docx`,
      docTitle: proj?.title || targetFile?.filename || '', versionLabel, markdown, docxArrayBuffer: docxBuffer,
      loadDocxPreview: lazyLoadDocxPreview, annotations: resolvedSpace === 'repo' ? resolveAnnotationsForFile(targetFile) : [],
      railCollapsed: Boolean(state.railCollapsed),
      onOpenVersions: resolvedSpace === 'repo' ? (ver) => void openVersions(pid, { initialVersionCode: ver }) : null,
      onScaleChange: ({ pageCount } = {}) => renderSubbarMeta(resolvedSpace === 'personal' ? `个人空间 · A4 固定版式 · 共 ${Number(pageCount) || 1} 页` : `标准 A4 版式 · 共 ${Number(pageCount) || 1} 页`, { showVersionsBtn, versionLabel }),
    })

    if (destroyed || seq !== openSeq || signal?.aborted) { handle.destroy(); keepAlivePool.discardSlotEl(slotEl); return null }
    const metaStr = resolvedSpace === 'personal' ? `个人空间 · A4 固定版式 · 共 ${handle.getPageCount()} 页` : `标准 A4 版式 · 共 ${handle.getPageCount()} 页`
    commitMountedSlot({
      slotKey, slotEl, handle, view: activeView, leftTab: resolvedSpace === 'repo' ? 'doc' : null,
      file: targetFile, pid, space: resolvedSpace, metaStr, showVersionsBtn, versionLabel,
      fallbackTitle: targetFile?.filename || proj?.title || '主文档', page, section, highlight, seq,
    })
    return handle
  }

  // ---- 3. Universal File Opener (Routes HTML Draft / A4 / PDF / Image / Sheet / Markdown / Code) ----
  async function openFile(fileOrRef, { space = null, projectId = null, page = null, section = null, highlight = null, artifactId = null, versionNum = null } = {}) {
    if (destroyed || !viewportEl) return null
    const resolvedSpace = fileOrRef?.isExternalRef ? 'external_ref' : (space || (state.activeSpace === 'personal' ? 'personal' : 'repo'))
    const pid = resolveProjectId(projectId)
    if (resolvedSpace === 'repo' && pid) keepAlivePool.evictOtherRepoProjects(pid)
    const pool = resolvedSpace === 'personal' ? resolvePersonalFiles() : resolveRepoFiles()

    let targetFile = null
    if (fileOrRef && typeof fileOrRef === 'object' && (fileOrRef.id || fileOrRef.filename)) targetFile = fileOrRef
    else if (typeof fileOrRef === 'string') targetFile = findBestMatchingFile(pool, { fileId: fileOrRef, path: fileOrRef, basename: fileOrRef })
    if (!targetFile) { emitToast('未在当前空间找到目标文件', 'warn'); return null }

    const kind = detectPreviewKind(targetFile)
    if (resolvedSpace === 'repo' && /^readme\.md$/i.test(String(targetFile.filename || getBasename(targetFile.path)))) return openBrief(pid, { section, force: true })
    if (resolvedSpace !== 'external_ref' && isGotenbergDocxEligible(targetFile)) return openRigidA4Doc(targetFile, { space: resolvedSpace, projectId: pid, page, section, highlight })

    const matchedArt = kind === 'html_draft' ? (state.previewArtifacts || []).find((a) => a && ((artifactId && a.id === artifactId) || a.fileId === targetFile.id)) || null : null
    const effHtmlVer = kind === 'html_draft' ? (Number(versionNum || matchedArt?.effectiveVersionNum || matchedArt?.currentVersionNum || targetFile.versionNum || 0) || null) : null
    const slotKey = buildSlotKey({ space: resolvedSpace, projectId: pid, file: targetFile, view: 'file', versionHint: effHtmlVer ? `art_v${effHtmlVer}` : '' })
    const restored = restoreParkedSlot(slotKey, { page, section, highlight })
    if (restored) return restored

    const bypassCache = keepAlivePool.getActiveKey() === slotKey
    const { seq, signal } = beginOpenTransition()
    activeView = 'file'; activeFile = effHtmlVer ? { ...targetFile, versionNum: effHtmlVer } : targetFile
    state.activePreviewFile = { id: targetFile.id, path: targetFile.path || targetFile.filename, filename: targetFile.filename, previewKind: kind, space: resolvedSpace, ...(effHtmlVer ? { versionNum: effHtmlVer } : {}), ...(targetFile.isExternalRef ? { isExternalRef: true, refId: targetFile.refId } : {}) }
    if (resolvedSpace === 'repo' || resolvedSpace === 'external_ref') { setActiveSpace('repo'); setActiveLeftTab('file') } else setActiveSpace('personal')

    const access = buildFileAccessors(apiClient, targetFile, resolvedSpace, pid)
    const pdfLoaderOpt = typeof loadPdfJs === 'function' ? { loadPdfJs } : {}
    activeDownloadUrl = access.downloadUrl || ''

    const cacheKind = isOfficePdfConvertible(targetFile) ? 'preview-pdf' : kind === 'spreadsheet' ? 'sheets' : (kind === 'markdown' || kind === 'code') ? 'text' : 'buffer'
    const primaryCacheKey = buildDataCacheKey({ space: resolvedSpace, projectId: pid, file: targetFile, kind: cacheKind })
    const isWarmData = !bypassCache && (dataCache.has(primaryCacheKey) || (kind === 'spreadsheet' && dataCache.has(buildDataCacheKey({ space: resolvedSpace, projectId: pid, file: targetFile, kind: 'buffer' }))))

    // Allocate slot immediately & paint crisp <16ms porcelain skeleton inside slotEl BEFORE awaiting HTTP!
    const slotEl = keepAlivePool.allocateFreshSlot(slotKey)
    if (!isWarmData && kind !== 'binary') {
      renderSubbarMeta(`${access.spaceLabel} · 正在载入…`)
      slotEl.replaceChildren(createCanvasSkeletonEl({ filename: targetFile.filename || '文件预览', metaLabel: isOfficePdfConvertible(targetFile) ? '正在转换排版预览' : '正在载入', kind }))
    }

    const cachedFetchBuffer = () => fetchWithDataCache({ space: resolvedSpace, projectId: pid, file: targetFile, kind: 'buffer', signal, fetcher: access.fetchBuffer, bypassCache })
    const cachedFetchPreviewPdf = access.fetchPreviewPdfBuffer
      ? () => fetchWithDataCache({ space: resolvedSpace, projectId: pid, file: targetFile, kind: 'preview-pdf', signal, fetcher: access.fetchPreviewPdfBuffer, validate: hasPdfMagicBytes, bypassCache })
      : null
    const cachedFetchText = () => fetchWithDataCache({ space: resolvedSpace, projectId: pid, file: targetFile, kind: 'text', signal, fetcher: access.fetchText, bypassCache })

    let handle = null, metaStr = `${access.spaceLabel} · 原件下载`
    try {
      const htmlAid = kind === 'html_draft' ? String(artifactId || targetFile.artifactId || matchedArt?.id || '') : ''
      if (kind === 'html_draft' && pid && htmlAid) {
        const resolveHtmlUrl = () => {
          const cur = (state.previewArtifacts || []).find((a) => a && (a.id === htmlAid || a.fileId === targetFile.id))
          return buildArtifactHtmlPreviewUrl(pid, htmlAid, { versionNum: Number(cur?.effectiveVersionNum || cur?.currentVersionNum || effHtmlVer || 0) || null, bridge: true })
        }
        handle = mountHtmlDraftViewer(slotEl, { file: activeFile, artifact: matchedArt, artifactId: htmlAid, projectId: pid, versionLabel: effHtmlVer ? `v${effHtmlVer}` : '', previewUrl: buildArtifactHtmlPreviewUrl(pid, htmlAid, { versionNum: effHtmlVer, bridge: true }), resolvePreviewUrl: resolveHtmlUrl, downloadUrl: access.downloadUrl, onShowToast: emitToast })
        metaStr = 'HTML 交互设计稿 · 安全隔离预览'
      } else if (kind === 'html_draft') {
        handle = await mountV5CodeMarkdownViewer(slotEl, { file: targetFile, fetchText: cachedFetchText, files: pool, spaceLabel: access.spaceLabel })
        metaStr = `${access.spaceLabel} · HTML 源码`
      } else if (isOfficePdfConvertible(targetFile)) {
        renderSubbarMeta(`${access.spaceLabel} · 正在转换排版预览…`)
        handle = await mountV5PdfViewer(slotEl, {
          file: targetFile, fetchBuffer: cachedFetchPreviewPdf, downloadUrl: access.downloadUrl, ...pdfLoaderOpt,
          initialPage: Number(page) || 1, metaLabel: `${access.spaceLabel} · 在线版式预览`,
          loadingLabel: '正在转换排版预览…', fallbackHint: '文档在线转换服务暂未启用，请下载原件查看。',
        })
        metaStr = (handle?.getPageCount?.() || 0) > 0 ? `在线版式预览 · 共 ${handle.getPageCount()} 页` : `${access.spaceLabel} · 原件下载`
      } else if (kind === 'pdf') {
        handle = await mountV5PdfViewer(slotEl, { file: targetFile, fetchBuffer: cachedFetchBuffer, downloadUrl: access.downloadUrl, ...pdfLoaderOpt, initialPage: Number(page) || 1, metaLabel: access.spaceLabel })
        metaStr = `PDF 固定版式 · 共 ${Math.max(1, handle?.getPageCount?.() || 1)} 页`
      } else if (kind === 'image') {
        handle = await mountV5ImageViewer(slotEl, { file: targetFile, fetchBuffer: cachedFetchBuffer, spaceLabel: access.spaceLabel })
        metaStr = `${access.spaceLabel} · 图像原件 · 只读`
      } else if (kind === 'spreadsheet') {
        const preloadedSheets = !bypassCache ? dataCache.get(primaryCacheKey) : null
        handle = await mountV5SpreadsheetViewer(slotEl, {
          file: targetFile, fetchBuffer: cachedFetchBuffer, fetchText: cachedFetchText,
          sheets: Array.isArray(preloadedSheets) ? preloadedSheets : null,
          onSheetsParsed: (parsed) => dataCache.set(primaryCacheKey, parsed, { fileId: targetFile.id, projectId: pid || '' }),
          downloadUrl: access.downloadUrl, onShowToast: emitToast,
          onQuoteSelection: (quote) => {
            const payload = { ...quote, spaceScope: resolvedSpace === 'personal' ? 'shared_customer' : 'project' }
            state.activeQuote = payload; dispatchSafeWindowEvent('xuzhang:quote-to-chat', payload)
            if (typeof document !== 'undefined') (document.getElementById('v5-c3-input') || document.getElementById('chat-input'))?.focus?.()
            emitToast('已引用至对话框', 'ok')
          },
        })
        metaStr = `表格预览 · ${Math.max(1, handle?.getSheetCount?.() || 1)} 张工作表`
      } else if (kind === 'markdown' || kind === 'code') {
        handle = await mountV5CodeMarkdownViewer(slotEl, {
          file: targetFile, fetchText: cachedFetchText, files: pool,
          onOpenInternalLink: (linkInfo) => dispatchSafeWindowEvent('xuzhang:canvas-focus', {
            focusId: `md_${Date.now()}`, projectId: pid, view: 'doc', fileId: linkInfo.fileId || null,
            path: linkInfo.path || null, basename: linkInfo.basename || linkInfo.label || null, section: linkInfo.section || null, issuedAt: new Date().toISOString(),
          }),
          onOpenVersions: (verCode) => void openVersions(pid, { initialVersionCode: verCode }),
          onShowToast: emitToast,
        })
        metaStr = kind === 'markdown' ? 'Markdown · 排版阅读' : '源码预览 · 只读'
      } else {
        const card = buildBinaryFallbackCard(targetFile, access.downloadUrl)
        slotEl.replaceChildren(card); handle = { el: card, destroy() {} }
      }
    } catch (err) {
      keepAlivePool.discardSlotEl(slotEl)
      if (destroyed || seq !== openSeq || signal?.aborted || isAbortError(err)) return null
      throw err
    }

    if (destroyed || seq !== openSeq || signal?.aborted) { handle?.destroy?.(); keepAlivePool.discardSlotEl(slotEl); return null }
    commitMountedSlot({ slotKey, slotEl, handle, view: 'file', leftTab: resolvedSpace === 'repo' ? 'file' : null, file: targetFile, pid, space: resolvedSpace, previewKind: kind, metaStr, fallbackTitle: targetFile?.filename || '文件预览', page, section, highlight, seq })
    return handle
  }

  // ---- 4. Non-Modal Version History, Diff & Safe 1-Click Restore ----
  async function openVersions(projectIdOverride = null, { initialVersionCode = null } = {}) {
    if (destroyed || !viewportEl) return null
    const { seq } = beginOpenTransition()
    const pid = resolveProjectId(projectIdOverride)
    const proj = resolveProjectObj(pid)
    const verSlot = keepAlivePool.mountTransient(null, { key: '__versions__' })

    activeView = 'versions'; activeDownloadUrl = ''
    setActiveSpace('repo'); setActiveLeftTab('versions')
    const verLabel = proj?.latestVersion || state.activeReadme?.version || 'v0.1'
    renderSubbarMeta(`版本记录 · ${verLabel}`, { showVersionsBtn: true, versionLabel: verLabel })

    const handle = mountVersionHistoryPanel(verSlot.el, {
      projectId: pid, initialVersionCode,
      fetchVersions: (id, opts) => apiClient.getProjectVersions(id, opts),
      fetchVersionDiff: (id, vid, cmp) => apiClient.getProjectVersionDiff(id, vid, cmp),
      restoreVersion: (id, vid) => apiClient.restoreProjectVersion(id, vid),
      onBack: () => void openBrief(pid),
      onRestored: (res) => {
        if (destroyed || seq !== openSeq) return
        state.activeVersionDiff = null; invalidateProject(pid)
        dispatchSafeWindowEvent('xuzhang:version-restored', { projectId: pid, ...res })
      },
      onShowToast: emitToast,
    })
    verSlot.handle = handle; activeHandle = handle
    mountUniversalWindowActions(verSlot.el, { fallbackTitle: '版本记录' })
    finishOpenTransition(seq); notifyTabChange()
    return handle
  }

  // ---- 5. Silent Idle-Only Hover-Intent Prefetch & Cache Invalidation ----
  function prefetchFile(file, { space = 'repo', projectId = null } = {}) {
    if (destroyed || !file?.id || openInFlight) return false
    if (Number(file.bytes ?? file.sizeBytes ?? 0) > PREFETCH_MAX_FILE_BYTES) return false
    const resolvedSpace = space === 'personal' ? 'personal' : 'repo'
    const pid = resolvedSpace === 'repo' ? resolveProjectId(projectId) : null
    if (resolvedSpace === 'repo' && !pid) return false

    const isDocx = isGotenbergDocxEligible(file); const kind = detectPreviewKind(file)
    if (keepAlivePool.has(buildSlotKey({ space: resolvedSpace, projectId: pid, file, view: isDocx || kind === 'markdown' ? 'doc' : 'file' }))) return false

    const access = buildFileAccessors(apiClient, file, resolvedSpace, pid)
    if (isDocx && typeof access.fetchPreviewPdfBuffer === 'function') {
      return prefetchCoord.schedule({ key: buildDataCacheKey({ space: resolvedSpace, projectId: pid, file, kind: 'preview-pdf' }), fileId: file.id, projectId: pid || '', fetcher: access.fetchPreviewPdfBuffer, validate: hasPdfMagicBytes })
    }
    if (kind === 'markdown' || kind === 'code') {
      return prefetchCoord.schedule({ key: buildDataCacheKey({ space: resolvedSpace, projectId: pid, file, kind: 'text' }), fileId: file.id, projectId: pid || '', fetcher: access.fetchText })
    }
    if (kind === 'spreadsheet' || kind === 'pdf') {
      return prefetchCoord.schedule({ key: buildDataCacheKey({ space: resolvedSpace, projectId: pid, file, kind: 'buffer' }), fileId: file.id, projectId: pid || '', fetcher: access.fetchBuffer })
    }
    return false
  }

  const recentlyRefreshedByFileId = new Map()
  const isRecentlyRefreshed = (fileId, incomingVer = 0) => {
    const rec = recentlyRefreshedByFileId.get(String(fileId || ''))
    return Boolean(rec && Date.now() - rec.atMs <= 6000 && (!incomingVer || Number(rec.versionNum || 0) >= Number(incomingVer)))
  }

  function reopenActiveFileInPlace(fileId, { projectId = null, versionNum = 0, filename = '', showBanner = false, fileObj = null } = {}) {
    if (destroyed || !fileId || activeFile?.id !== fileId) return
    const wasView = activeView
    const pid = projectId || resolveProjectId()
    const refreshed = fileObj || resolveRepoFiles().find((f) => f && f.id === fileId) || { ...activeFile, ...(versionNum ? { versionNum } : {}) }
    const nextVer = Number(versionNum || refreshed?.versionNum || 2)
    recentlyRefreshedByFileId.set(String(fileId), { versionNum: nextVer, atMs: Date.now() })
    keepAlivePool.invalidateFiles([fileId]); dataCache.invalidateFiles([fileId])
    const p = wasView === 'doc' ? openRigidA4Doc(refreshed, { space: 'repo', projectId: pid }) : openFile(refreshed, { space: 'repo', projectId: pid, versionNum: nextVer || null })
    void p.then(() => { if (!destroyed && showBanner && activeFile?.id === fileId) showReplaceRefreshBanner(fileId, nextVer, filename || refreshed?.filename || '') })
  }

  const invalidateFiles = (fileIds = [], { forceDestroyActive = false } = {}) => {
    const ids = (Array.isArray(fileIds) ? fileIds : [fileIds]).filter(Boolean).map(String)
    if (ids.length === 0) return 0
    const activeFid = String(keepAlivePool.getActiveSlot()?.fileId || '')
    let removed = 0; const evictIds = []
    for (const id of ids) {
      if (!forceDestroyActive && isRecentlyRefreshed(id)) continue
      if (!forceDestroyActive && id === activeFid && activeFile?.id === id) {
        removed += dataCache.invalidateFiles([id]); reopenActiveFileInPlace(id, { projectId: resolveProjectId() }); continue
      }
      evictIds.push(id)
    }
    return evictIds.length > 0 ? removed + keepAlivePool.invalidateFiles(evictIds) + dataCache.invalidateFiles(evictIds) : removed
  }
  const invalidateProject = (projectId = null) => {
    const pid = projectId || resolveProjectId()
    return pid ? keepAlivePool.invalidateProject(pid) + dataCache.invalidateProject(pid) : 0
  }

  // ---- 6. Live `container_canvas_focus` SSE Consumer ----
  async function handleCanvasFocus(focusPayload) {
    if (destroyed || !focusPayload || typeof focusPayload !== 'object') return false
    const view = String(focusPayload.view || '').trim().toLowerCase() || (focusPayload.fileId || focusPayload.path ? 'doc' : 'brief')
    const pid = resolveProjectId(focusPayload.projectId)
    state.lastCanvasFocus = focusPayload

    if (view === 'swarm') {
      abortInFlightOpen(); parkActiveSlot(); activeView = 'swarm'
      setActiveSpace('repo'); setActiveLeftTab('swarm'); renderSubbarMeta('专家白板 · 实时协同')
      onDelegateSwarmView?.(focusPayload); notifyTabChange()
      return true
    }

    if (view === 'personal') {
      setActiveSpace('personal')
      const personalMatch = findBestMatchingFile(resolvePersonalFiles(), { fileId: focusPayload.fileId, path: focusPayload.path, basename: focusPayload.basename })
      if (personalMatch) {
        if (activeFile?.id === personalMatch.id && activeHandle && keepAlivePool.getActiveSlot()?.fileId === personalMatch.id) {
          if (focusPayload.page || focusPayload.section || focusPayload.highlight) activeHandle.focusTarget?.({ page: focusPayload.page, section: focusPayload.section, highlight: focusPayload.highlight })
          return true
        }
        await openFile(personalMatch, { space: 'personal', page: focusPayload.page, section: focusPayload.section, highlight: focusPayload.highlight })
        return true
      }
      abortInFlightOpen(); parkActiveSlot(); activeView = 'personal'
      renderSubbarMeta(`${resolvePersonalFiles().length} 份原件 · 跨项目通用`)
      onDelegatePersonalView?.(focusPayload); notifyTabChange()
      return true
    }

    if (view === 'brief') { await openBrief(pid, { section: focusPayload.section }); return true }

    const matched = findBestMatchingFile(resolveRepoFiles(), { fileId: focusPayload.fileId, path: focusPayload.path, basename: focusPayload.basename })
    if (matched) {
      const mArt = (state.previewArtifacts || []).find((a) => a && ((focusPayload.artifactId && a.id === focusPayload.artifactId) || a.fileId === matched.id)) || null
      const inVer = Number(focusPayload.versionNum || mArt?.effectiveVersionNum || 0) || 0
      const curVer = Number(state.activePreviewFile?.versionNum || activeFile?.versionNum || 0) || 0
      const verChanged = inVer > 0 && inVer !== curVer
      if (!verChanged && activeFile?.id === matched.id && activeHandle && keepAlivePool.getActiveSlot()?.fileId === matched.id && (activeView === 'doc' || activeView === 'file')) {
        if (focusPayload.page || focusPayload.section || focusPayload.highlight) activeHandle.focusTarget?.({ page: focusPayload.page, section: focusPayload.section, highlight: focusPayload.highlight })
        return true
      }
      if (verChanged) keepAlivePool.invalidateFiles([matched.id])
      const kind = detectPreviewKind(matched)
      if (isGotenbergDocxEligible(matched) || (kind === 'markdown' && !/^readme\.md$/i.test(matched.filename))) {
        await openRigidA4Doc(matched, { projectId: pid, page: focusPayload.page, section: focusPayload.section, highlight: focusPayload.highlight })
      } else {
        await openFile(matched, { space: 'repo', projectId: pid, page: focusPayload.page, section: focusPayload.section, highlight: focusPayload.highlight, artifactId: focusPayload.artifactId || mArt?.id || null, versionNum: inVer || null })
      }
      return true
    }
    if (focusPayload.previewKind === 'html_draft' && focusPayload.artifactId) {
      return Boolean(await openFile({ id: focusPayload.fileId || focusPayload.artifactId, artifactId: focusPayload.artifactId, filename: focusPayload.basename || '设计稿.html', path: focusPayload.path || '', previewKind: 'html_draft', versionNum: focusPayload.versionNum || null }, { space: 'repo', projectId: pid, artifactId: focusPayload.artifactId }))
    }
    await openRigidA4Doc(null, { projectId: pid, page: focusPayload.page, section: focusPayload.section, highlight: focusPayload.highlight })
    return true
  }

  const onEscapeKeyDown = (e) => {
    if (!e || e === lastHandledKeyEvt || e.key !== 'Escape' || e.defaultPrevented) return
    if (typeof document !== 'undefined' && document.body?.querySelector?.('.v5-art-share-scrim:not(.hidden), .v5-a3-popover:not(.hidden), .v5-sel-annot-popover, .v5-ctx-menu, .v5-sel-toolbar')) return
    if (activeHandle?.handleEscape?.()) { lastHandledKeyEvt = e; e.preventDefault?.(); return }
    if (!isFullscreen || isStandaloneMode) return
    lastHandledKeyEvt = e; e.preventDefault?.(); setFullscreen(false)
  }

  const winBindings = [
    ['xuzhang:canvas-focus', (e) => { void handleCanvasFocus(e?.detail) }],
    ['xuzhang:canvas-prefetch', (e) => { if (e?.detail?.file) prefetchFile(e.detail.file, { space: e.detail.space || 'repo', projectId: e.detail.projectId || null }) }],
    ['xuzhang:v5-file-replaced', (e) => {
      const d = e?.detail || {}; if (!d.fileId) return
      if (activeFile?.id === d.fileId) {
        reopenActiveFileInPlace(d.fileId, { projectId: d.projectId || resolveProjectId(), versionNum: Number(d.versionNum || d.file?.versionNum || 2), filename: d.filename || d.file?.filename || activeFile.filename, showBanner: true, fileObj: d.file || null })
      } else invalidateFiles([d.fileId], { forceDestroyActive: true })
    }],
    ['xuzhang:v5-state-sync', (e) => {
      const d = e?.detail || {}
      if (d.kind === 'file_updated') {
        const ids = [d.fileId, d.previousFileId].filter(Boolean).map(String)
        const targetId = d.fileId ? String(d.fileId) : ''
        const incomingVer = Number(d.versionNum || 0)
        const unrefreshed = ids.filter((id) => !isRecentlyRefreshed(id, id === targetId ? incomingVer : 0))
        if (targetId && activeFile?.id === targetId && (d.operation === 'replaced' || d.operation === 'rolled_back')) {
          const otherIds = unrefreshed.filter((id) => id !== targetId)
          if (otherIds.length > 0) invalidateFiles(otherIds)
          if (unrefreshed.includes(targetId)) reopenActiveFileInPlace(targetId, { projectId: d.projectId || resolveProjectId(), versionNum: incomingVer || 2, filename: d.filename || activeFile.filename, showBanner: true })
          else showReplaceRefreshBanner(targetId, incomingVer || 2, d.filename || activeFile.filename)
        } else if (unrefreshed.length > 0) invalidateFiles(unrefreshed)
        else if (ids.length === 0 && d.projectId) invalidateProject(d.projectId)
      }
      if (isStandaloneMode && !standaloneAutoOpened) void tryOpenStandaloneTarget()
    }],
    ['xuzhang:version-restored', (e) => { invalidateProject(e?.detail?.projectId || null) }],
    ['xuzhang:artifact-upserted', (e) => {
      const art = e?.detail?.artifact; if (!art?.fileId) return
      const inVer = Number(art.effectiveVersionNum || art.currentVersionNum || 0)
      if (activeFile?.id === art.fileId && inVer > (Number(state.activePreviewFile?.versionNum || activeFile?.versionNum || 0) || 0)) reopenActiveFileInPlace(art.fileId, { projectId: e?.detail?.projectId || resolveProjectId(), versionNum: inVer, filename: art.filename || activeFile.filename, showBanner: true })
      else if (inVer > 0) keepAlivePool.invalidateFiles([art.fileId])
    }],
    ['keydown', onEscapeKeyDown],
    ['xuzhang:preview-space-change', (e) => {
      const detail = e?.detail || {}
      if (detail.space === 'personal') { setActiveSpace('personal'); if (activeView !== 'file') { activeView = 'personal'; renderSubbarMeta(`${resolvePersonalFiles().length} 份原件 · 跨项目通用`) }; return }
      if (detail.space === 'repo') { if (detail.projectId) keepAlivePool.evictOtherRepoProjects(detail.projectId); if (activeView === 'brief') void openBrief(detail.projectId); else if (activeView === 'versions') void openVersions(detail.projectId); else if (activeView === 'doc') void openRigidA4Doc(null, { projectId: detail.projectId }) }
    }],
    ['xuzhang:rail-toggle', (e) => { const c = Boolean(e?.detail?.collapsed ?? state.railCollapsed); state.railCollapsed = c; const s = keepAlivePool.getActiveSlot(); if (s) s.lastRailCollapsed = c; activeHandle?.setRailCollapsed?.(c) }],
    ['xuzhang:open-versions', (e) => { void openVersions(e?.detail?.projectId || null, { initialVersionCode: e?.detail?.versionCode || e?.detail?.version || null }) }],
    ['xuzhang:open-file', (e) => { const d = e?.detail || {}; void openFile(d.file || d.fileId || d.path, { space: d.space || null, projectId: d.projectId || null, page: d.page || null, section: d.section || null, highlight: d.highlight || null }) }],
    ['xuzhang:switch-left-tab', (e) => { const tab = String(e?.detail?.tab || '').trim().toLowerCase(), pid = e?.detail?.projectId || null; if (tab === 'brief') void openBrief(pid); else if (tab === 'doc') void openRigidA4Doc(null, { projectId: pid }); else if (tab === 'versions') void openVersions(pid); else if (tab === 'swarm') void handleCanvasFocus({ view: 'swarm', projectId: pid }) }],
  ]

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') for (const [n, fn] of winBindings) window.addEventListener(n, fn)
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') document.addEventListener('keydown', onEscapeKeyDown)
  if (isStandaloneMode) { syncFullscreenDom(); if (!skipAutoStandalone) void tryOpenStandaloneTarget() }

  return {
    openBrief, openDoc: openRigidA4Doc, openRigidA4Doc, openFile, openVersions, handleCanvasFocus, prefetchFile, invalidateFiles, invalidateProject,
    getCacheStats: () => ({ pool: keepAlivePool.getStats(), data: dataCache.getStats() }),
    isFullscreen: () => isFullscreen, isStandaloneMode: () => isStandaloneMode, setFullscreen, toggleFullscreen: () => setFullscreen(!isFullscreen),
    setRailCollapsed(collapsed) { const next = Boolean(collapsed); state.railCollapsed = next; const s = keepAlivePool.getActiveSlot(); if (s) s.lastRailCollapsed = next; activeHandle?.setRailCollapsed?.(next) },
    getState: () => ({ view: activeView, file: activeFile, subbarMeta: lastSubbarMeta, activeHandle, rootEl, fullscreen: isFullscreen, standalone: isStandaloneMode }),
    destroy() {
      destroyed = true; abortInFlightOpen(); prefetchCoord.destroy(); if (toastTimer) clearTimeout(toastTimer)
      selectionActions?.destroy?.(); keepAlivePool.destroyAll(); dataCache.clear(); activeHandle = null; rootEl?.classList?.remove?.('is-canvas-fullscreen')
      if (typeof document !== 'undefined') { document.body?.classList?.remove?.('v5-canvas-fullscreen-mode', 'v5-canvas-standalone-mode'); document.removeEventListener?.('keydown', onEscapeKeyDown) }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') for (const [n, fn] of winBindings) window.removeEventListener(n, fn)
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
