// XuZhang V5 Left Canvas Orchestrator & Live `container_canvas_focus` SSE Consumer (FE-2).
// Owns `#v5-canvas-root` (`subbar-mount` + `viewport-mount`) and coordinates:
//   - Universal `README.md` Project Briefing (`项目简报`)
//   - Rigid Fixed-Size A4 Stacked Paper Sheets (`主文档`, 794×1123 locked logical plane + Margin Notes)
//   - Non-Word File Viewers (PDF, Image/Scan, Excel/CSV, Markdown/Code)
//   - Non-Modal Version History, Calm Diff & Safe 1-Click Restore
//   - Live `CustomEvent('xuzhang:canvas-focus')` consumer (NEVER mutates Right 40% stream!)

import * as api from '../../modules/api.js'
import {
  getChatProjectId,
  getPreviewProjectId,
  setActiveLeftTab,
  setActiveSpace,
  state,
} from '../../modules/state.js'
import {
  buildBinaryFallbackCard,
  buildEmptyA4Card,
  detectPreviewKind,
  el,
  findBestMatchingFile,
  getBasename,
  hasPdfMagicBytes,
  isGotenbergDocxEligible,
  isNonTextBinaryFile,
  isOfficePdfConvertible,
  selectPrimaryRigidA4Doc,
} from './dom-utils.js'
import { mountReadmeBriefing, formatReadmeSubbarMeta } from './readme-briefing.js'
import { mountRigidA4Viewer } from './a4-paper-viewer.js'
import {
  mountV5CodeMarkdownViewer,
  mountV5ImageViewer,
  mountV5PdfViewer,
  mountV5SpreadsheetViewer,
} from './non-word-viewers.js'
import { bindV5CanvasSelectionBridge } from './selection-actions.js'
import { mountVersionHistoryPanel } from './version-history-panel.js'

let docxBundlePromise = null
function lazyLoadDocxPreview() {
  if (!docxBundlePromise) {
    docxBundlePromise = import('../../vendor/docx-preview-bundle.min.js')
  }
  return docxBundlePromise
}

function dispatchSafeWindowEvent(eventName, detail) {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return false
  try {
    const evt =
      typeof CustomEvent === 'function'
        ? new CustomEvent(eventName, { detail })
        : { type: eventName, detail }
    return window.dispatchEvent(evt)
  } catch {
    return false
  }
}

export function createV5CanvasController({
  rootEl = null,
  subbarEl = null,
  viewportEl = null,
  toastEl = null,
  apiClient = api,
  loadPdfJs = null,
  onShowToast = null,
  onTabChange = null,
  onDelegateSwarmView = null,
  onDelegatePersonalView = null,
} = {}) {
  let destroyed = false
  let activeHandle = null
  let activeView = 'brief' // 'brief' | 'doc' | 'file' | 'versions' | 'swarm' | 'personal'
  let activeFile = null
  let activeDownloadUrl = ''
  let lastSubbarMeta = 'README.md · 自动维护 · v0.1'
  let openSeq = 0
  let toastTimer = null

  const selectionActions = bindV5CanvasSelectionBridge(viewportEl, {
    apiClient,
    dispatchEvent: dispatchSafeWindowEvent,
    onShowToast: emitToast,
    getContext: () => ({
      projectId: resolveProjectId(),
      file: activeFile,
      space: state.activeSpace,
      view: activeView,
      downloadUrl: activeDownloadUrl,
      activeHandle,
    }),
  })

  function resolveProjectId(overrideId = null) {
    return overrideId || getPreviewProjectId(state) || getChatProjectId(state) || null
  }

  function resolveProjectObj(projectId = null) {
    const pid = resolveProjectId(projectId)
    if (state.previewProject?.id === pid) return state.previewProject
    if (state.activeProject?.id === pid) return state.activeProject
    return (state.projects || []).find((p) => p?.id === pid) || state.previewProject || state.activeProject || null
  }

  function resolveRepoFiles() {
    if (Array.isArray(state.previewFiles) && state.previewFiles.length > 0) return state.previewFiles
    if (Array.isArray(state.activeFiles) && state.activeFiles.length > 0) return state.activeFiles
    return []
  }

  function resolvePersonalFiles() {
    return Array.isArray(state.personalSpaceFiles) ? state.personalSpaceFiles : []
  }

  function resolveAnnotationsForFile(file) {
    const all = Array.isArray(state.previewAnnotations) && state.previewAnnotations.length > 0
      ? state.previewAnnotations
      : Array.isArray(state.annotations)
        ? state.annotations
        : []
    if (!file?.id) return all
    const matched = all.filter((a) => !a?.anchor?.targetId || a.anchor.targetId === file.id)
    return matched.length > 0 ? matched : all
  }

  function emitToast(msg, tone = 'info') {
    if (!msg) return
    if (typeof onShowToast === 'function') {
      onShowToast(msg, tone)
      return
    }
    if (!toastEl) return
    toastEl.replaceChildren(el('div', { className: `v5-canvas-toast-pill is-${tone}`, text: String(msg) }))
    toastEl.classList.remove('hidden')
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = setTimeout(() => {
      toastEl.classList.add('hidden')
    }, 2800)
  }

  function unmountActive() {
    selectionActions?.dismiss?.()
    activeDownloadUrl = ''
    if (activeHandle && typeof activeHandle.destroy === 'function') {
      try {
        activeHandle.destroy()
      } catch {
        // ignore cleanup errors
      }
    }
    activeHandle = null
  }

  function renderSubbarMeta(metaText, { showVersionsBtn = false, versionLabel = '' } = {}) {
    lastSubbarMeta = String(metaText || '')
    if (!subbarEl) return
    const items = [el('span', { className: 'v5-subbar-whisper-meta', text: lastSubbarMeta })]
    if (showVersionsBtn) {
      items.push(
        el('button', {
          type: 'button',
          className: `v5-subbar-ver-chip${activeView === 'versions' ? ' is-active' : ''}`,
          text: `${versionLabel || 'v0.1'} · 版本记录`,
          on: { click: () => void openVersions() },
        }),
      )
    }
    subbarEl.replaceChildren(...items)
  }

  function notifyTabChange() {
    const payload = {
      tab: activeView,
      space: state.activeSpace,
      projectId: resolveProjectId(),
      file: activeFile,
      subbarMeta: lastSubbarMeta,
    }
    onTabChange?.(payload)
    dispatchSafeWindowEvent('xuzhang:canvas-tab-change', payload)
  }

  function resolvePrimaryDocFile(files = resolveRepoFiles()) {
    const proj = resolveProjectObj()
    return selectPrimaryRigidA4Doc(files, proj?.primaryDocFileId || null)
  }

  function buildFileAccessors(file, space = 'repo', projectId = resolveProjectId()) {
    const isPersonal = space === 'personal' || file?.spaceScope === 'shared_customer' || file?.scope === 'shared_customer'
    const previewFn = isPersonal ? apiClient.fetchPersonalSpacePreviewPdfArrayBuffer : apiClient.fetchFilePreviewPdfArrayBuffer
    return {
      fetchBuffer: () => (isPersonal ? apiClient.fetchPersonalSpaceFileArrayBuffer(file.id) : apiClient.fetchFileArrayBuffer(projectId, file.id)),
      fetchPreviewPdfBuffer: typeof previewFn === 'function' ? () => (isPersonal ? previewFn(file.id) : previewFn(projectId, file.id)) : null,
      fetchText: () => (isPersonal ? apiClient.fetchPersonalSpaceFileText(file.id) : apiClient.fetchFileText(projectId, file.id)),
      downloadUrl: isPersonal ? apiClient.buildPersonalSpaceContentUrl(file.id, { download: true }) : apiClient.buildFileDownloadUrl(projectId, file.id),
      spaceLabel: isPersonal ? '个人空间' : (file?.area === 'deliverables' ? '交付成稿' : '工程仓库'),
    }
  }

  // ---- 1. Universal `README.md` Project Briefing (`项目简报`) ----
  async function openBrief(projectIdOverride = null, { section = null } = {}) {
    if (destroyed || !viewportEl) return null
    const seq = ++openSeq
    const pid = resolveProjectId(projectIdOverride)
    const proj = resolveProjectObj(pid)
    unmountActive()

    activeView = 'brief'
    activeFile = null
    setActiveSpace('repo')
    setActiveLeftTab('brief')

    const initialReadme =
      state.activeReadme && (!pid || state.activeReadme.projectId === pid)
        ? state.activeReadme
        : null

    renderSubbarMeta(formatReadmeSubbarMeta(initialReadme), {
      showVersionsBtn: Boolean(pid),
      versionLabel: initialReadme?.version || proj?.latestVersion || 'v0.1',
    })

    const handle = mountReadmeBriefing(viewportEl, {
      projectId: pid,
      projectTitle: proj?.title || '',
      files: resolveRepoFiles(),
      initialReadme,
      fetchReadme: (id, opts) => apiClient.getProjectReadme(id, opts),
      onLoaded: (readmeData, subbarMeta) => {
        if (destroyed || seq !== openSeq) return
        state.activeReadme = readmeData
        renderSubbarMeta(subbarMeta, {
          showVersionsBtn: Boolean(pid),
          versionLabel: readmeData?.version || proj?.latestVersion || 'v0.1',
        })
        if (section) {
          handle.focusSection(section)
        }
      },
      onOpenInternalLink: (linkInfo) => {
        const focusDetail = {
          focusId: `readme_${Date.now()}`,
          projectId: pid,
          view: 'doc',
          fileId: linkInfo.fileId || null,
          path: linkInfo.path || null,
          basename: linkInfo.basename || linkInfo.label || null,
          section: linkInfo.section || null,
          issuedAt: new Date().toISOString(),
        }
        dispatchSafeWindowEvent('xuzhang:canvas-focus', focusDetail)
      },
      onOpenVersions: (verCode) => {
        void openVersions(pid, { initialVersionCode: verCode })
      },
      onShowToast: emitToast,
    })

    activeHandle = handle
    if (section && initialReadme) {
      handle.focusSection(section)
    }
    notifyTabChange()
    return handle
  }

  // ---- 2. Rigid Fixed-Size A4 Stacked Paper Sheets (`主文档` / Personal Space `.docx`) ----
  async function openRigidA4Doc(
    fileOrId = null,
    { space = 'repo', projectId = null, page = null, section = null, highlight = null, markdownOverride = null } = {},
  ) {
    if (destroyed || !viewportEl) return null
    const seq = ++openSeq
    const resolvedSpace = space === 'personal' ? 'personal' : 'repo'
    const pid = resolvedSpace === 'repo' ? resolveProjectId(projectId) : null
    const proj = resolvedSpace === 'repo' ? resolveProjectObj(pid) : null
    const pool = resolvedSpace === 'personal' ? resolvePersonalFiles() : resolveRepoFiles()

    let targetFile = null
    if (fileOrId && typeof fileOrId === 'object') {
      targetFile = fileOrId
    } else if (typeof fileOrId === 'string') {
      targetFile = findBestMatchingFile(pool, { fileId: fileOrId, path: fileOrId, basename: fileOrId })
    } else if (resolvedSpace === 'repo') {
      targetFile = resolvePrimaryDocFile(pool)
    }

    // Binary safety guard: NEVER fetchText() or render binary/spreadsheet/PDF/image files onto A4 sheets
    if (markdownOverride === null && targetFile && isNonTextBinaryFile(targetFile)) {
      return openFile(targetFile, { space: resolvedSpace, projectId: pid, page, section, highlight })
    }

    unmountActive()
    activeView = resolvedSpace === 'personal' ? 'file' : 'doc'
    activeFile = targetFile
    setActiveSpace(resolvedSpace)
    if (resolvedSpace === 'repo') setActiveLeftTab('doc')

    const versionLabel = resolvedSpace === 'repo'
      ? targetFile?.version || proj?.latestVersion || state.activeReadme?.version || 'v0.1'
      : ''
    const showVersionsBtn = Boolean(pid && resolvedSpace === 'repo')
    const pdfLoaderOpt = typeof loadPdfJs === 'function' ? { loadPdfJs } : {}
    let markdown = markdownOverride !== null ? String(markdownOverride) : ''
    let docxBuffer = null

    if (targetFile?.id && (resolvedSpace === 'personal' || pid)) {
      const kind = detectPreviewKind(targetFile)
      const access = buildFileAccessors(targetFile, resolvedSpace, pid)
      activeDownloadUrl = access.downloadUrl || ''
      if (!markdown && isGotenbergDocxEligible(targetFile)) {
        if (typeof access.fetchPreviewPdfBuffer === 'function') {
          renderSubbarMeta(`${access.spaceLabel} · 正在生成精准版式预览…`, { showVersionsBtn, versionLabel })
          viewportEl.replaceChildren(el('div', { className: 'v5-canvas-loading', text: '正在生成精准版式预览…' }))
          try {
            const pdfBuf = await access.fetchPreviewPdfBuffer()
            if (destroyed || seq !== openSeq) return null
            if (hasPdfMagicBytes(pdfBuf)) {
              const pdfHandle = await mountV5PdfViewer(viewportEl, {
                file: targetFile, fetchBuffer: async () => pdfBuf, downloadUrl: access.downloadUrl, ...pdfLoaderOpt,
                initialPage: Number(page) || 1,
                metaLabel: resolvedSpace === 'personal' ? '个人空间 · 精准版式预览' : '精准版式预览',
                loadingLabel: '正在生成精准版式预览…', versionLabel,
                onOpenVersions: resolvedSpace === 'repo' ? (ver) => void openVersions(pid, { initialVersionCode: ver }) : null,
                annotations: resolvedSpace === 'repo' ? resolveAnnotationsForFile(targetFile) : [],
                railCollapsed: Boolean(state.railCollapsed),
              })
              if (destroyed || seq !== openSeq) { pdfHandle?.destroy?.(); return null }
              if (pdfHandle && pdfHandle.getPageCount() > 0 && !pdfHandle.isFallback?.()) {
                activeHandle = pdfHandle
                const pgCount = pdfHandle.getPageCount()
                renderSubbarMeta(
                  resolvedSpace === 'personal' ? `个人空间 · 精准版式预览 · 共 ${pgCount} 页` : `精准版式预览 · 共 ${pgCount} 页`,
                  { showVersionsBtn, versionLabel },
                )
                if (page || section || highlight) pdfHandle.focusTarget({ page, section, highlight })
                notifyTabChange()
                return pdfHandle
              }
              pdfHandle?.destroy?.()
            }
          } catch {
            if (destroyed || seq !== openSeq) return null
          }
        }
        try { docxBuffer = await access.fetchBuffer() } catch { docxBuffer = null }
        if (destroyed || seq !== openSeq) return null
      } else if (!markdown && (kind === 'markdown' || kind === 'code')) {
        try { markdown = await access.fetchText() } catch { markdown = '' }
        if (destroyed || seq !== openSeq) return null
      }
    }

    if (!markdown && !docxBuffer) {
      if (state.previewMasterDoc?.markdown) {
        markdown = String(state.previewMasterDoc.markdown)
      } else if (!targetFile) {
        const emptyCard = buildEmptyA4Card(() => void openBrief(pid))
        viewportEl.replaceChildren(emptyCard)
        activeHandle = { el: emptyCard, destroy() {} }
        renderSubbarMeta('主文档 · 待起草', { showVersionsBtn: Boolean(pid), versionLabel: proj?.latestVersion || state.activeReadme?.version || 'v0.1' })
        notifyTabChange()
        return activeHandle
      } else {
        markdown = `# ${proj?.title || '主文档'}\n\n暂无可预览的主文档内容，可向右侧主对话发送需求启动起草。`
      }
    }

    const handle = mountRigidA4Viewer(viewportEl, {
      filename: targetFile?.filename || proj?.primaryDocFilename || `${proj?.title || '主文档'}.docx`,
      docTitle: proj?.title || targetFile?.filename || '',
      versionLabel, markdown, docxArrayBuffer: docxBuffer, loadDocxPreview: lazyLoadDocxPreview,
      annotations: resolvedSpace === 'repo' ? resolveAnnotationsForFile(targetFile) : [],
      railCollapsed: Boolean(state.railCollapsed),
      onOpenVersions: resolvedSpace === 'repo' ? (ver) => void openVersions(pid, { initialVersionCode: ver }) : null,
      onScaleChange: ({ pageCount } = {}) => {
        const count = Number(pageCount) || 1
        renderSubbarMeta(
          resolvedSpace === 'personal' ? `个人空间 · A4 固定版式 · 共 ${count} 页` : `标准 A4 版式 · 共 ${count} 页`,
          { showVersionsBtn, versionLabel },
        )
      },
    })

    if (destroyed || seq !== openSeq) { handle.destroy(); return null }
    activeHandle = handle
    renderSubbarMeta(
      resolvedSpace === 'personal' ? `个人空间 · A4 固定版式 · 共 ${handle.getPageCount()} 页` : `标准 A4 版式 · 共 ${handle.getPageCount()} 页`,
      { showVersionsBtn, versionLabel },
    )
    if (page || section || highlight) handle.focusTarget({ page, section, highlight })
    notifyTabChange()
    return handle
  }

  // ---- 3. Universal File Opener (Routes A4 / PDF / Image / Sheet / Markdown / Code) ----
  async function openFile(fileOrRef, { space = null, projectId = null, page = null, section = null, highlight = null } = {}) {
    if (destroyed || !viewportEl) return null
    const resolvedSpace = space || (state.activeSpace === 'personal' ? 'personal' : 'repo')
    const pid = resolveProjectId(projectId)
    const pool = resolvedSpace === 'personal' ? resolvePersonalFiles() : resolveRepoFiles()

    let targetFile = null
    if (fileOrRef && typeof fileOrRef === 'object' && (fileOrRef.id || fileOrRef.filename)) {
      targetFile = fileOrRef
    } else if (typeof fileOrRef === 'string') {
      targetFile = findBestMatchingFile(pool, { fileId: fileOrRef, path: fileOrRef, basename: fileOrRef })
    }

    if (!targetFile) {
      emitToast('未在当前空间找到目标文件', 'warn')
      return null
    }

    const kind = detectPreviewKind(targetFile)
    const isReadme = /^readme\.md$/i.test(String(targetFile.filename || getBasename(targetFile.path)))
    if (resolvedSpace === 'repo' && isReadme) {
      return openBrief(pid, { section })
    }
    if (isGotenbergDocxEligible(targetFile)) {
      return openRigidA4Doc(targetFile, { space: resolvedSpace, projectId: pid, page, section, highlight })
    }

    const seq = ++openSeq
    unmountActive()
    activeView = 'file'
    activeFile = targetFile
    state.activePreviewFile = {
      id: targetFile.id,
      path: targetFile.path || targetFile.filename,
      filename: targetFile.filename,
      previewKind: kind,
      space: resolvedSpace,
    }
    if (resolvedSpace === 'repo') {
      setActiveSpace('repo')
      setActiveLeftTab('file')
    } else {
      setActiveSpace('personal')
    }

    const access = buildFileAccessors(targetFile, resolvedSpace, pid)
    const pdfLoaderOpt = typeof loadPdfJs === 'function' ? { loadPdfJs } : {}
    activeDownloadUrl = access.downloadUrl || ''
    let handle = null

    if (isOfficePdfConvertible(targetFile)) {
      renderSubbarMeta(`${access.spaceLabel} · 正在转换排版预览…`)
      handle = await mountV5PdfViewer(viewportEl, {
        file: targetFile,
        fetchBuffer: access.fetchPreviewPdfBuffer,
        downloadUrl: access.downloadUrl,
        ...pdfLoaderOpt,
        initialPage: Number(page) || 1,
        metaLabel: `${access.spaceLabel} · 在线版式预览`,
        loadingLabel: '正在转换排版预览…',
        fallbackHint: '文档在线转换服务暂未启用，请下载原件查看。',
      })
      const pgCount = handle.getPageCount()
      renderSubbarMeta(pgCount > 0 ? `在线版式预览 · 共 ${pgCount} 页` : `${access.spaceLabel} · 原件下载`)
    } else if (kind === 'pdf') {
      handle = await mountV5PdfViewer(viewportEl, {
        file: targetFile,
        fetchBuffer: access.fetchBuffer,
        downloadUrl: access.downloadUrl,
        ...pdfLoaderOpt,
        initialPage: Number(page) || 1,
        metaLabel: access.spaceLabel,
      })
      renderSubbarMeta(`PDF 固定版式 · 共 ${Math.max(1, handle.getPageCount())} 页`)
    } else if (kind === 'image') {
      handle = await mountV5ImageViewer(viewportEl, {
        file: targetFile,
        fetchBuffer: access.fetchBuffer,
        spaceLabel: access.spaceLabel,
      })
      renderSubbarMeta(`${access.spaceLabel} · 图像原件 · 只读`)
    } else if (kind === 'spreadsheet') {
      handle = await mountV5SpreadsheetViewer(viewportEl, {
        file: targetFile,
        fetchBuffer: access.fetchBuffer,
        fetchText: access.fetchText,
        downloadUrl: access.downloadUrl,
      })
      renderSubbarMeta(`表格预览 · ${Math.max(1, handle.getSheetCount())} 张工作表`)
    } else if (kind === 'markdown' || kind === 'code') {
      handle = await mountV5CodeMarkdownViewer(viewportEl, {
        file: targetFile,
        fetchText: access.fetchText,
        files: pool,
        onOpenInternalLink: (linkInfo) => {
          dispatchSafeWindowEvent('xuzhang:canvas-focus', {
            focusId: `md_${Date.now()}`,
            projectId: pid,
            view: 'doc',
            fileId: linkInfo.fileId || null,
            path: linkInfo.path || null,
            basename: linkInfo.basename || linkInfo.label || null,
            section: linkInfo.section || null,
            issuedAt: new Date().toISOString(),
          })
        },
        onOpenVersions: (verCode) => void openVersions(pid, { initialVersionCode: verCode }),
        onShowToast: emitToast,
      })
      renderSubbarMeta(kind === 'markdown' ? 'Markdown · 排版阅读' : '源码预览 · 只读')
    } else {
      const card = buildBinaryFallbackCard(targetFile, access.downloadUrl)
      viewportEl.replaceChildren(card)
      handle = { el: card, destroy() {} }
      renderSubbarMeta(`${access.spaceLabel} · 原件下载`)
    }

    if (destroyed || seq !== openSeq) {
      handle?.destroy?.()
      return null
    }

    activeHandle = handle
    if (page || section || highlight) {
      handle?.focusTarget?.({ page, section, highlight })
    }
    notifyTabChange()
    return handle
  }

  // ---- 4. Non-Modal Version History, Diff & Safe 1-Click Restore ----
  async function openVersions(projectIdOverride = null, { initialVersionCode = null } = {}) {
    if (destroyed || !viewportEl) return null
    const seq = ++openSeq
    const pid = resolveProjectId(projectIdOverride)
    const proj = resolveProjectObj(pid)
    unmountActive()

    activeView = 'versions'
    setActiveSpace('repo')
    setActiveLeftTab('versions')
    renderSubbarMeta(`版本记录 · ${proj?.latestVersion || state.activeReadme?.version || 'v0.1'}`, {
      showVersionsBtn: true,
      versionLabel: proj?.latestVersion || state.activeReadme?.version || 'v0.1',
    })

    const handle = mountVersionHistoryPanel(viewportEl, {
      projectId: pid,
      initialVersionCode,
      fetchVersions: (id, opts) => apiClient.getProjectVersions(id, opts),
      fetchVersionDiff: (id, vid, cmp) => apiClient.getProjectVersionDiff(id, vid, cmp),
      restoreVersion: (id, vid) => apiClient.restoreProjectVersion(id, vid),
      onBack: () => void openBrief(pid),
      onRestored: (res) => {
        if (destroyed || seq !== openSeq) return
        state.activeVersionDiff = null
        dispatchSafeWindowEvent('xuzhang:version-restored', {
          projectId: pid,
          ...res,
        })
      },
      onShowToast: emitToast,
    })

    activeHandle = handle
    notifyTabChange()
    return handle
  }

  // ---- 5. Live `container_canvas_focus` SSE Consumer ----
  async function handleCanvasFocus(focusPayload) {
    if (destroyed || !focusPayload || typeof focusPayload !== 'object') return false
    const view = String(focusPayload.view || '').trim().toLowerCase() || (focusPayload.fileId || focusPayload.path ? 'doc' : 'brief')
    const pid = resolveProjectId(focusPayload.projectId)

    state.lastCanvasFocus = focusPayload

    if (view === 'swarm') {
      unmountActive()
      activeView = 'swarm'
      setActiveSpace('repo')
      setActiveLeftTab('swarm')
      renderSubbarMeta('专家白板 · 实时协同')
      onDelegateSwarmView?.(focusPayload)
      notifyTabChange()
      return true
    }

    if (view === 'personal') {
      setActiveSpace('personal')
      const personalMatch = findBestMatchingFile(resolvePersonalFiles(), {
        fileId: focusPayload.fileId,
        path: focusPayload.path,
        basename: focusPayload.basename,
      })
      if (personalMatch) {
        await openFile(personalMatch, {
          space: 'personal',
          page: focusPayload.page,
          section: focusPayload.section,
          highlight: focusPayload.highlight,
        })
        return true
      }
      unmountActive()
      activeView = 'personal'
      renderSubbarMeta(`${resolvePersonalFiles().length} 份原件 · 跨项目通用`)
      onDelegatePersonalView?.(focusPayload)
      notifyTabChange()
      return true
    }

    if (view === 'brief') {
      await openBrief(pid, { section: focusPayload.section })
      return true
    }

    // Default / 'doc' view: resolve file in repo files, route by previewKind
    const repoFiles = resolveRepoFiles()
    const matched = findBestMatchingFile(repoFiles, {
      fileId: focusPayload.fileId,
      path: focusPayload.path,
      basename: focusPayload.basename,
    })

    if (matched) {
      const kind = detectPreviewKind(matched)
      if (isGotenbergDocxEligible(matched) || (kind === 'markdown' && !/^readme\.md$/i.test(matched.filename))) {
        await openRigidA4Doc(matched, {
          projectId: pid,
          page: focusPayload.page,
          section: focusPayload.section,
          highlight: focusPayload.highlight,
        })
      } else {
        await openFile(matched, {
          space: 'repo',
          projectId: pid,
          page: focusPayload.page,
          section: focusPayload.section,
          highlight: focusPayload.highlight,
        })
      }
      return true
    }

    // No explicit file match -> open primary doc in Rigid A4 and focus requested page/section/highlight
    await openRigidA4Doc(null, {
      projectId: pid,
      page: focusPayload.page,
      section: focusPayload.section,
      highlight: focusPayload.highlight,
    })
    return true
  }

  // ---- Window Event Listeners (Decoupled from Right 40% Stream!) ----
  const winBindings = [
    ['xuzhang:canvas-focus', (e) => { void handleCanvasFocus(e?.detail) }],
    [
      'xuzhang:preview-space-change',
      (e) => {
        const detail = e?.detail || {}
        if (detail.space === 'personal') {
          setActiveSpace('personal')
          if (activeView !== 'file') {
            activeView = 'personal'
            renderSubbarMeta(`${resolvePersonalFiles().length} 份原件 · 跨项目通用`)
          }
          return
        }
        if (detail.space === 'repo') {
          if (activeView === 'brief') void openBrief(detail.projectId)
          else if (activeView === 'versions') void openVersions(detail.projectId)
          else if (activeView === 'doc') void openRigidA4Doc(null, { projectId: detail.projectId })
        }
      },
    ],
    [
      'xuzhang:rail-toggle',
      (e) => {
        const collapsed = Boolean(e?.detail?.collapsed ?? state.railCollapsed)
        state.railCollapsed = collapsed
        activeHandle?.setRailCollapsed?.(collapsed)
      },
    ],
    [
      'xuzhang:open-versions',
      (e) => {
        void openVersions(e?.detail?.projectId || null, {
          initialVersionCode: e?.detail?.versionCode || e?.detail?.version || null,
        })
      },
    ],
    [
      'xuzhang:open-file',
      (e) => {
        const d = e?.detail || {}
        void openFile(d.file || d.fileId || d.path, {
          space: d.space || null,
          projectId: d.projectId || null,
          page: d.page || null,
          section: d.section || null,
          highlight: d.highlight || null,
        })
      },
    ],
    [
      'xuzhang:switch-left-tab',
      (e) => {
        const tab = String(e?.detail?.tab || '').trim().toLowerCase()
        const pid = e?.detail?.projectId || null
        if (tab === 'brief') void openBrief(pid)
        else if (tab === 'doc') void openRigidA4Doc(null, { projectId: pid })
        else if (tab === 'versions') void openVersions(pid)
        else if (tab === 'swarm') void handleCanvasFocus({ view: 'swarm', projectId: pid })
      },
    ],
  ]

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    for (const [evtName, fn] of winBindings) window.addEventListener(evtName, fn)
  }

  return {
    openBrief,
    openDoc: openRigidA4Doc,
    openRigidA4Doc,
    openFile,
    openVersions,
    handleCanvasFocus,
    setRailCollapsed(collapsed) {
      state.railCollapsed = Boolean(collapsed)
      activeHandle?.setRailCollapsed?.(Boolean(collapsed))
    },
    getState() {
      return { view: activeView, file: activeFile, subbarMeta: lastSubbarMeta, activeHandle, rootEl }
    },
    destroy() {
      destroyed = true
      if (toastTimer) clearTimeout(toastTimer)
      selectionActions?.destroy?.()
      unmountActive()
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        for (const [evtName, fn] of winBindings) window.removeEventListener(evtName, fn)
      }
    },
  }
}

let singletonV5Canvas = null

export function initV5CanvasRuntime(opts = {}) {
  if (typeof document === 'undefined') return null
  if (singletonV5Canvas && !opts.forceRecreate) return singletonV5Canvas
  singletonV5Canvas?.destroy?.()

  const rootEl = opts.rootEl || document.getElementById('v5-canvas-root')
  const subbarEl = opts.subbarEl || document.getElementById('v5-canvas-subbar-mount')
  const viewportEl = opts.viewportEl || document.getElementById('v5-canvas-viewport-mount')
  const toastEl = opts.toastEl || document.getElementById('v5-canvas-toast-mount')

  singletonV5Canvas = createV5CanvasController({
    rootEl,
    subbarEl,
    viewportEl,
    toastEl,
    onShowToast: opts.onShowToast || null,
  })

  if (typeof window !== 'undefined') {
    window.__v5Canvas = singletonV5Canvas
  }
  return singletonV5Canvas
}

export {
  formatReadmeSubbarMeta,
  mountReadmeBriefing,
  mountRigidA4Viewer,
  mountV5PdfViewer,
  mountV5ImageViewer,
  mountV5SpreadsheetViewer,
  mountV5CodeMarkdownViewer,
  mountVersionHistoryPanel,
}
