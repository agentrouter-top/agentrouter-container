// V5 Canvas viewer openers: README briefing, Rigid A4 paper, universal non-Word viewers & version history.

import { setActiveLeftTab, setActiveSpace, state } from '../../modules/state.js'
import { buildArtifactHtmlPreviewUrl } from '../v5-artifacts/api-artifacts.js'
import { mountRigidA4Viewer } from './a4-paper-viewer.js'
import { buildDataCacheKey, buildFileAccessors, buildSlotKey, createCanvasSkeletonEl, dispatchSafeWindowEvent, isAbortError } from './cache.js'
import { buildBinaryFallbackCard, buildEmptyA4Card, detectPreviewKind, findBestMatchingFile, getBasename, hasPdfMagicBytes, isGotenbergDocxEligible, isNonTextBinaryFile, isOfficePdfConvertible, selectPrimaryRigidA4Doc } from './dom-utils.js'
import { mountHtmlDraftViewer } from './html-draft-viewer.js'
import { mountV5CodeMarkdownViewer, mountV5ImageViewer, mountV5PdfViewer, mountV5SpreadsheetViewer } from './non-word-viewers.js'
import { formatReadmeSubbarMeta, mountReadmeBriefing } from './readme-briefing.js'
import { mountVersionHistoryPanel } from './version-history-panel.js'

let docxBundlePromise = null
const lazyLoadDocxPreview = () => (docxBundlePromise ||= import('../../vendor/docx-preview-bundle.min.js'))

export function createCanvasViewerOpeners(shared) {
  const {
    viewportEl, apiClient, loadPdfJs, dataCache, keepAlivePool, standaloneCfg, isStandaloneMode,
    isDestroyed, getOpenSeq, getActiveHandle, setActiveHandle, getActiveView, setActiveView,
    getActiveFile, setActiveFile, setActiveDownloadUrl, getStandaloneAutoOpened, hasStandaloneTarget,
    resolveProjectId, resolveRepoFiles, resolvePersonalFiles, resolveProjectObj, resolveAnnotationsForFile,
    emitToast, beginOpenTransition, finishOpenTransition, renderSubbarMeta, notifyTabChange,
    fetchWithDataCache, mountUniversalWindowActions, commitMountedSlot, restoreParkedSlot,
    getTryOpenStandaloneTarget, getInvalidateProject,
  } = shared

  const isStaleOpen = (seq, signal = null) => isDestroyed() || seq !== getOpenSeq() || Boolean(signal?.aborted)
  const matchesStandaloneFile = (file) => Boolean(file && (file.id === standaloneCfg.fileId || (standaloneCfg.space === 'external_ref' && file.refId === standaloneCfg.refId)))
  const emitInternalLinkFocus = (prefix, pid, linkInfo) => dispatchSafeWindowEvent('xuzhang:canvas-focus', {
    focusId: `${prefix}_${Date.now()}`, projectId: pid, view: 'doc', fileId: linkInfo.fileId || null,
    path: linkInfo.path || null, basename: linkInfo.basename || linkInfo.label || null, section: linkInfo.section || null, issuedAt: new Date().toISOString(),
  })

  async function maybeRedirectStandalone() {
    if (!isStandaloneMode || !hasStandaloneTarget()) return null
    if (!getStandaloneAutoOpened() && (await getTryOpenStandaloneTarget()())) return getActiveHandle()
    return getStandaloneAutoOpened() && matchesStandaloneFile(getActiveFile()) ? getActiveHandle() : null
  }

  async function openBrief(projectIdOverride = null, { section = null, force = false } = {}) {
    if (isDestroyed() || !viewportEl) return null
    if (!force) { const handled = await maybeRedirectStandalone(); if (handled) return handled }
    const pid = resolveProjectId(projectIdOverride)
    if (pid) keepAlivePool.evictOtherRepoProjects(pid)
    const proj = resolveProjectObj(pid)
    const initialReadme = state.activeReadme && (!pid || state.activeReadme.projectId === pid) ? state.activeReadme : null
    const slotKey = buildSlotKey({ space: 'repo', projectId: pid, view: 'brief', versionHint: initialReadme?.updatedAt || initialReadme?.version || '' })
    if (!force) {
      const restored = restoreParkedSlot(slotKey, { section })
      if (restored) return restored
      if (keepAlivePool.getActiveKey() === slotKey && getActiveView() === 'brief' && getActiveHandle()) {
        if (section) getActiveHandle().focusSection?.(section)
        return getActiveHandle()
      }
    }

    const { seq } = beginOpenTransition()
    const slotEl = keepAlivePool.allocateFreshSlot(slotKey)
    setActiveView('brief'); setActiveFile(null); setActiveDownloadUrl(''); setActiveSpace('repo'); setActiveLeftTab('brief')
    const verLabel = initialReadme?.version || proj?.latestVersion || 'v0.1'
    let slotEntryRef = null
    const handle = mountReadmeBriefing(slotEl, {
      projectId: pid, projectTitle: proj?.title || '', files: resolveRepoFiles(), initialReadme,
      fetchReadme: (id, opts) => apiClient.getProjectReadme(id, opts),
      onLoaded: (readmeData, subbarMeta) => {
        if (isDestroyed()) return
        state.activeReadme = readmeData
        const nextVer = readmeData?.version || proj?.latestVersion || 'v0.1'
        if (slotEntryRef) { slotEntryRef.subbarMeta = subbarMeta; slotEntryRef.versionLabel = nextVer }
        if (seq !== getOpenSeq()) return
        renderSubbarMeta(subbarMeta, { showVersionsBtn: Boolean(pid), versionLabel: nextVer })
        if (section) handle.focusSection(section)
      },
      onOpenInternalLink: (linkInfo) => emitInternalLinkFocus('readme', pid, linkInfo),
      onOpenVersions: (verCode) => { void openVersions(pid, { initialVersionCode: verCode }) },
      onShowToast: emitToast,
    })

    slotEntryRef = commitMountedSlot({
      slotKey, slotEl, handle, view: 'brief', leftTab: 'brief', pid, space: 'repo',
      metaStr: formatReadmeSubbarMeta(initialReadme), showVersionsBtn: Boolean(pid), versionLabel: verLabel, fallbackTitle: 'README.md', seq,
    })
    if (section && initialReadme) handle.focusSection(section)
    return handle
  }

  async function openRigidA4Doc(fileOrId = null, { space = 'repo', projectId = null, page = null, section = null, highlight = null, markdownOverride = null } = {}) {
    if (isDestroyed() || !viewportEl) return null
    if (!fileOrId) { const handled = await maybeRedirectStandalone(); if (handled) return handled }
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
    setActiveView(resolvedSpace === 'personal' ? 'file' : 'doc'); setActiveFile(targetFile); setActiveDownloadUrl(''); setActiveSpace(resolvedSpace)
    if (resolvedSpace === 'repo') setActiveLeftTab('doc')

    const versionLabel = resolvedSpace === 'repo' ? targetFile?.version || proj?.latestVersion || state.activeReadme?.version || 'v0.1' : ''
    const showVersionsBtn = Boolean(pid && resolvedSpace === 'repo')
    const pdfLoaderOpt = typeof loadPdfJs === 'function' ? { loadPdfJs } : {}
    let markdown = markdownOverride !== null ? String(markdownOverride) : '', docxBuffer = null

    if (targetFile?.id && (resolvedSpace === 'personal' || pid)) {
      const kind = detectPreviewKind(targetFile)
      const access = buildFileAccessors(apiClient, targetFile, resolvedSpace, pid)
      setActiveDownloadUrl(access.downloadUrl || '')
      if (!markdown && isGotenbergDocxEligible(targetFile)) {
        const pdfKey = buildDataCacheKey({ space: resolvedSpace, projectId: pid, file: targetFile, kind: 'preview-pdf' })
        if (typeof access.fetchPreviewPdfBuffer === 'function') {
          if (bypassCache || !dataCache.has(pdfKey)) {
            renderSubbarMeta(`${access.spaceLabel} · 正在生成精准版式预览…`, { showVersionsBtn, versionLabel })
            keepAlivePool.mountTransient(createCanvasSkeletonEl({ filename: targetFile.filename || '主文档', metaLabel: '精准版式预览', kind: 'doc' }))
          }
          try {
            const pdfBuf = await fetchWithDataCache({ space: resolvedSpace, projectId: pid, file: targetFile, kind: 'preview-pdf', signal, fetcher: access.fetchPreviewPdfBuffer, validate: hasPdfMagicBytes, bypassCache })
            if (isStaleOpen(seq, signal)) return null
            if (hasPdfMagicBytes(pdfBuf)) {
              const slotEl = keepAlivePool.allocateFreshSlot(slotKey)
              const pdfHandle = await mountV5PdfViewer(slotEl, {
                file: targetFile, fetchBuffer: async () => pdfBuf, downloadUrl: access.downloadUrl, ...pdfLoaderOpt,
                initialPage: Number(page) || 1, metaLabel: resolvedSpace === 'personal' ? '个人空间 · 精准版式预览' : '精准版式预览',
                loadingLabel: '正在生成精准版式预览…', versionLabel, railCollapsed: Boolean(state.railCollapsed),
                onOpenVersions: resolvedSpace === 'repo' ? (ver) => void openVersions(pid, { initialVersionCode: ver }) : null,
                annotations: resolvedSpace === 'repo' ? resolveAnnotationsForFile(targetFile) : [],
              })
              if (isStaleOpen(seq, signal)) { pdfHandle?.destroy?.(); keepAlivePool.discardSlotEl(slotEl); return null }
              if (pdfHandle && pdfHandle.getPageCount() > 0 && !pdfHandle.isFallback?.()) {
                const pgCount = pdfHandle.getPageCount()
                const metaStr = resolvedSpace === 'personal' ? `个人空间 · 精准版式预览 · 共 ${pgCount} 页` : `精准版式预览 · 共 ${pgCount} 页`
                commitMountedSlot({ slotKey, slotEl, handle: pdfHandle, view: getActiveView(), leftTab: resolvedSpace === 'repo' ? 'doc' : null, file: targetFile, pid, space: resolvedSpace, metaStr, showVersionsBtn, versionLabel, fallbackTitle: targetFile?.filename || '主文档', page, section, highlight, seq })
                return pdfHandle
              }
              pdfHandle?.destroy?.(); keepAlivePool.discardSlotEl(slotEl)
            }
          } catch (err) { if (isStaleOpen(seq, signal) || isAbortError(err)) return null }
        }
        try { docxBuffer = await fetchWithDataCache({ space: resolvedSpace, projectId: pid, file: targetFile, kind: 'buffer', signal, fetcher: access.fetchBuffer, bypassCache }) }
        catch (err) { if (isStaleOpen(seq, signal) || isAbortError(err)) return null; docxBuffer = null }
        if (isStaleOpen(seq, signal)) return null
      } else if (!markdown && (kind === 'markdown' || kind === 'code')) {
        const textKey = buildDataCacheKey({ space: resolvedSpace, projectId: pid, file: targetFile, kind: 'text' })
        if (bypassCache || !dataCache.has(textKey)) {
          renderSubbarMeta(`${access.spaceLabel} · 正在载入文档…`, { showVersionsBtn, versionLabel })
          keepAlivePool.mountTransient(createCanvasSkeletonEl({ filename: targetFile.filename || '文档', metaLabel: '正在载入 A4 排版', kind: 'doc' }))
        }
        try { markdown = String((await fetchWithDataCache({ space: resolvedSpace, projectId: pid, file: targetFile, kind: 'text', signal, fetcher: access.fetchText, bypassCache })) || '') }
        catch (err) { if (isStaleOpen(seq, signal) || isAbortError(err)) return null; markdown = '' }
        if (isStaleOpen(seq, signal)) return null
      }
    }

    if (!markdown && !docxBuffer) {
      if (state.previewMasterDoc?.markdown) markdown = String(state.previewMasterDoc.markdown)
      else if (!targetFile) {
        const emptyCard = buildEmptyA4Card(() => void openBrief(pid))
        const emptySlot = keepAlivePool.mountTransient(emptyCard, { handle: { el: emptyCard, destroy() {} }, key: '__empty_a4__' })
        setActiveHandle(emptySlot.handle)
        renderSubbarMeta('主文档 · 待起草', { showVersionsBtn: Boolean(pid), versionLabel: proj?.latestVersion || state.activeReadme?.version || 'v0.1' })
        mountUniversalWindowActions(emptySlot.el, { fallbackTitle: '主文档' })
        finishOpenTransition(seq); notifyTabChange()
        return getActiveHandle()
      } else markdown = `# ${proj?.title || '主文档'}\n\n暂无可预览的主文档内容，可向右侧主对话发送需求启动起草。`
    }

    const slotEl = keepAlivePool.allocateFreshSlot(slotKey)
    const fmtA4Meta = (n) => (resolvedSpace === 'personal' ? `个人空间 · A4 固定版式 · 共 ${n} 页` : `标准 A4 版式 · 共 ${n} 页`)
    const handle = mountRigidA4Viewer(slotEl, {
      filename: targetFile?.filename || proj?.primaryDocFilename || `${proj?.title || '主文档'}.docx`,
      docTitle: proj?.title || targetFile?.filename || '', versionLabel, markdown, docxArrayBuffer: docxBuffer,
      loadDocxPreview: lazyLoadDocxPreview, annotations: resolvedSpace === 'repo' ? resolveAnnotationsForFile(targetFile) : [],
      railCollapsed: Boolean(state.railCollapsed),
      onOpenVersions: resolvedSpace === 'repo' ? (ver) => void openVersions(pid, { initialVersionCode: ver }) : null,
      onScaleChange: ({ pageCount } = {}) => renderSubbarMeta(fmtA4Meta(Number(pageCount) || 1), { showVersionsBtn, versionLabel }),
    })

    if (isStaleOpen(seq, signal)) { handle.destroy(); keepAlivePool.discardSlotEl(slotEl); return null }
    commitMountedSlot({ slotKey, slotEl, handle, view: getActiveView(), leftTab: resolvedSpace === 'repo' ? 'doc' : null, file: targetFile, pid, space: resolvedSpace, metaStr: fmtA4Meta(handle.getPageCount()), showVersionsBtn, versionLabel, fallbackTitle: targetFile?.filename || proj?.title || '主文档', page, section, highlight, seq })
    return handle
  }

  async function openFile(fileOrRef, { space = null, projectId = null, page = null, section = null, highlight = null, artifactId = null, versionNum = null } = {}) {
    if (isDestroyed() || !viewportEl) return null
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
    const nextFile = effHtmlVer ? { ...targetFile, versionNum: effHtmlVer } : targetFile
    setActiveView('file'); setActiveFile(nextFile)
    state.activePreviewFile = { id: targetFile.id, path: targetFile.path || targetFile.filename, filename: targetFile.filename, previewKind: kind, space: resolvedSpace, ...(effHtmlVer ? { versionNum: effHtmlVer } : {}), ...(targetFile.isExternalRef ? { isExternalRef: true, refId: targetFile.refId } : {}) }
    if (resolvedSpace === 'repo' || resolvedSpace === 'external_ref') { setActiveSpace('repo'); setActiveLeftTab('file') } else setActiveSpace('personal')

    const access = buildFileAccessors(apiClient, targetFile, resolvedSpace, pid)
    const pdfLoaderOpt = typeof loadPdfJs === 'function' ? { loadPdfJs } : {}
    setActiveDownloadUrl(access.downloadUrl || '')

    const cacheKind = isOfficePdfConvertible(targetFile) ? 'preview-pdf' : kind === 'spreadsheet' ? 'sheets' : (kind === 'markdown' || kind === 'code') ? 'text' : 'buffer'
    const primaryCacheKey = buildDataCacheKey({ space: resolvedSpace, projectId: pid, file: targetFile, kind: cacheKind })
    const isWarmData = !bypassCache && (dataCache.has(primaryCacheKey) || (kind === 'spreadsheet' && dataCache.has(buildDataCacheKey({ space: resolvedSpace, projectId: pid, file: targetFile, kind: 'buffer' }))))

    const slotEl = keepAlivePool.allocateFreshSlot(slotKey)
    if (!isWarmData && kind !== 'binary') {
      renderSubbarMeta(`${access.spaceLabel} · 正在载入…`)
      slotEl.replaceChildren(createCanvasSkeletonEl({ filename: targetFile.filename || '文件预览', metaLabel: isOfficePdfConvertible(targetFile) ? '正在转换排版预览' : '正在载入', kind }))
    }

    const fetchCached = (k, fetcher, validate = null) => fetchWithDataCache({ space: resolvedSpace, projectId: pid, file: targetFile, kind: k, signal, fetcher, validate, bypassCache })
    const cachedFetchBuffer = () => fetchCached('buffer', access.fetchBuffer)
    const cachedFetchPreviewPdf = access.fetchPreviewPdfBuffer ? () => fetchCached('preview-pdf', access.fetchPreviewPdfBuffer, hasPdfMagicBytes) : null
    const cachedFetchText = () => fetchCached('text', access.fetchText)

    let handle = null, metaStr = `${access.spaceLabel} · 原件下载`
    try {
      const htmlAid = kind === 'html_draft' ? String(artifactId || targetFile.artifactId || matchedArt?.id || '') : ''
      if (kind === 'html_draft' && pid && htmlAid) {
        const resolveHtmlUrl = () => {
          const cur = (state.previewArtifacts || []).find((a) => a && (a.id === htmlAid || a.fileId === targetFile.id))
          return buildArtifactHtmlPreviewUrl(pid, htmlAid, { versionNum: Number(cur?.effectiveVersionNum || cur?.currentVersionNum || effHtmlVer || 0) || null, bridge: true })
        }
        handle = mountHtmlDraftViewer(slotEl, { file: nextFile, artifact: matchedArt, artifactId: htmlAid, projectId: pid, versionLabel: effHtmlVer ? `v${effHtmlVer}` : '', previewUrl: buildArtifactHtmlPreviewUrl(pid, htmlAid, { versionNum: effHtmlVer, bridge: true }), resolvePreviewUrl: resolveHtmlUrl, downloadUrl: access.downloadUrl, onShowToast: emitToast })
        metaStr = 'HTML 交互设计稿 · 安全隔离预览'
      } else if (kind === 'html_draft') {
        handle = await mountV5CodeMarkdownViewer(slotEl, { file: targetFile, fetchText: cachedFetchText, files: pool, spaceLabel: access.spaceLabel })
        metaStr = `${access.spaceLabel} · HTML 源码`
      } else if (isOfficePdfConvertible(targetFile)) {
        renderSubbarMeta(`${access.spaceLabel} · 正在转换排版预览…`)
        handle = await mountV5PdfViewer(slotEl, { file: targetFile, fetchBuffer: cachedFetchPreviewPdf, downloadUrl: access.downloadUrl, ...pdfLoaderOpt, initialPage: Number(page) || 1, metaLabel: `${access.spaceLabel} · 在线版式预览`, loadingLabel: '正在转换排版预览…', fallbackHint: '文档在线转换服务暂未启用，请下载原件查看。' })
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
          file: targetFile, fetchBuffer: cachedFetchBuffer, fetchText: cachedFetchText, sheets: Array.isArray(preloadedSheets) ? preloadedSheets : null,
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
          file: targetFile, fetchText: cachedFetchText, files: pool, onShowToast: emitToast,
          onOpenInternalLink: (linkInfo) => emitInternalLinkFocus('md', pid, linkInfo),
          onOpenVersions: (verCode) => void openVersions(pid, { initialVersionCode: verCode }),
        })
        metaStr = kind === 'markdown' ? 'Markdown · 排版阅读' : '源码预览 · 只读'
      } else {
        const card = buildBinaryFallbackCard(targetFile, access.downloadUrl)
        slotEl.replaceChildren(card); handle = { el: card, destroy() {} }
      }
    } catch (err) {
      keepAlivePool.discardSlotEl(slotEl)
      if (isStaleOpen(seq, signal) || isAbortError(err)) return null
      throw err
    }

    if (isStaleOpen(seq, signal)) { handle?.destroy?.(); keepAlivePool.discardSlotEl(slotEl); return null }
    commitMountedSlot({ slotKey, slotEl, handle, view: 'file', leftTab: resolvedSpace === 'repo' ? 'file' : null, file: targetFile, pid, space: resolvedSpace, previewKind: kind, metaStr, fallbackTitle: targetFile?.filename || '文件预览', page, section, highlight, seq })
    return handle
  }

  async function openVersions(projectIdOverride = null, { initialVersionCode = null } = {}) {
    if (isDestroyed() || !viewportEl) return null
    const { seq } = beginOpenTransition()
    const pid = resolveProjectId(projectIdOverride), proj = resolveProjectObj(pid)
    const verSlot = keepAlivePool.mountTransient(null, { key: '__versions__' })
    setActiveView('versions'); setActiveDownloadUrl(''); setActiveSpace('repo'); setActiveLeftTab('versions')
    const verLabel = proj?.latestVersion || state.activeReadme?.version || 'v0.1'
    renderSubbarMeta(`版本记录 · ${verLabel}`, { showVersionsBtn: true, versionLabel: verLabel })

    const handle = mountVersionHistoryPanel(verSlot.el, {
      projectId: pid, initialVersionCode,
      fetchVersions: (id, opts) => apiClient.getProjectVersions(id, opts),
      fetchVersionDiff: (id, vid, cmp) => apiClient.getProjectVersionDiff(id, vid, cmp),
      restoreVersion: (id, vid) => apiClient.restoreProjectVersion(id, vid),
      onBack: () => void openBrief(pid),
      onRestored: (res) => {
        if (isDestroyed() || seq !== getOpenSeq()) return
        state.activeVersionDiff = null; getInvalidateProject()(pid)
        dispatchSafeWindowEvent('xuzhang:version-restored', { projectId: pid, ...res })
      },
      onShowToast: emitToast,
    })
    verSlot.handle = handle; setActiveHandle(handle)
    mountUniversalWindowActions(verSlot.el, { fallbackTitle: '版本记录' })
    finishOpenTransition(seq); notifyTabChange()
    return handle
  }

  return { openBrief, openRigidA4Doc, openFile, openVersions }
}
