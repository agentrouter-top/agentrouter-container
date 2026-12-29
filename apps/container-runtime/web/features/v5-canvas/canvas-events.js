// V5 Canvas event bridge: standalone boot (repo/personal/external_ref), prefetch, SSE focus & Esc exit.

import { setActiveLeftTab, setActiveSpace, state } from '../../modules/state.js'
import { buildDataCacheKey, buildFileAccessors, buildSlotKey, PREFETCH_MAX_FILE_BYTES } from './cache.js'
import { detectPreviewKind, findBestMatchingFile, hasPdfMagicBytes, isGotenbergDocxEligible } from './dom-utils.js'

export function createCanvasEventBridge(shared) {
  const {
    apiClient, dataCache, keepAlivePool, prefetchCoord, standaloneCfg, isStandaloneMode,
    isDestroyed, isOpenInFlight, getActiveHandle, getActiveView, setActiveView, getActiveFile,
    getIsFullscreen, setFullscreen, getStandaloneAutoOpened, setStandaloneAutoOpened, hasStandaloneTarget,
    resolveProjectId, resolveRepoFiles, resolvePersonalFiles, resolveExternalRefs,
    abortInFlightOpen, parkActiveSlot, renderSubbarMeta, notifyTabChange, showReplaceRefreshBanner,
    onDelegateSwarmView, onDelegatePersonalView, openers,
  } = shared

  let standaloneFetchingPersonal = false
  let standaloneFetchingExternalRefs = false
  let lastHandledKeyEvt = null
  const recentlyRefreshedByFileId = new Map()

  const isRecentlyRefreshed = (fileId, incomingVer = 0) => {
    const rec = recentlyRefreshedByFileId.get(String(fileId || ''))
    return Boolean(rec && Date.now() - rec.atMs <= 6000 && (!incomingVer || Number(rec.versionNum || 0) >= Number(incomingVer)))
  }

  async function resolveExternalRefFileDescriptor(ref, pid) {
    let childFile = null
    const isFolder = ref.targetType === 'folder' || ref.refKind === 'folder' || ref.kind === 'folder'
    if (isFolder && standaloneCfg.fileId && pid && typeof apiClient.listExternalRefFiles === 'function') {
      try {
        const res = await apiClient.listExternalRefFiles(pid, ref.id)
        const files = Array.isArray(res?.files) ? res.files : []
        childFile = findBestMatchingFile(files, { fileId: standaloneCfg.fileId, path: standaloneCfg.fileId, basename: standaloneCfg.fileId })
      } catch { /* fallback to ref metadata */ }
    }
    const resolvedId = childFile?.id || standaloneCfg.fileId || ref.sourceFileId || ref.id
    const srcLabel = ref.sourceKind === 'personal_space' ? '个人空间' : (ref.sourceProjectTitle || '其他工程')
    const relPath = childFile?.path || ref.sourcePath || ref.displayName || ''
    return {
      id: resolvedId, refId: ref.id, sourceFileId: childFile?.id || standaloneCfg.fileId || ref.sourceFileId || null,
      filename: childFile?.filename || ref.displayName || resolvedId, path: relPath,
      mimeType: childFile?.mimeType || ref.mimeType || 'application/octet-stream', bytes: childFile?.bytes ?? ref.bytes ?? 0,
      isExternalRef: true, readOnly: true, stale: Boolean(ref.stale), sourceLabel: srcLabel,
      sourcePath: relPath ? `${srcLabel} / ${relPath}` : srcLabel, externalRef: ref,
    }
  }

  async function tryOpenStandaloneTarget() {
    if (isDestroyed() || !isStandaloneMode || getStandaloneAutoOpened() || !hasStandaloneTarget()) return false
    const pid = standaloneCfg.projectId || resolveProjectId()

    if (standaloneCfg.space === 'external_ref' && standaloneCfg.refId) {
      let refs = resolveExternalRefs()
      let refHit = refs.find((r) => r && r.id === standaloneCfg.refId) || null
      if (!refHit && !standaloneFetchingExternalRefs && pid && typeof apiClient.listProjectExternalRefs === 'function') {
        standaloneFetchingExternalRefs = true
        try {
          const res = await apiClient.listProjectExternalRefs(pid)
          const fetched = Array.isArray(res?.externalRefs) ? res.externalRefs : Array.isArray(res?.refs) ? res.refs : Array.isArray(res) ? res : null
          if (!isDestroyed() && fetched) {
            state.previewExternalRefs = fetched; refs = fetched
            refHit = refs.find((r) => r && r.id === standaloneCfg.refId) || null
          }
        } catch { /* wait for next hydration sync */ }
      }
      if (refHit && !getStandaloneAutoOpened()) {
        const extFile = await resolveExternalRefFileDescriptor(refHit, pid)
        if (!isDestroyed() && !getStandaloneAutoOpened()) {
          setStandaloneAutoOpened(true)
          await openers.openFile(extFile, { space: 'external_ref', projectId: pid })
          return true
        }
      }
      return false
    }

    const matchOpts = { fileId: standaloneCfg.fileId, path: standaloneCfg.fileId, basename: standaloneCfg.fileId }
    const pools = standaloneCfg.space === 'personal'
      ? [{ space: 'personal', list: resolvePersonalFiles() }, { space: 'repo', list: resolveRepoFiles() }]
      : [{ space: 'repo', list: resolveRepoFiles() }, { space: 'personal', list: resolvePersonalFiles() }]
    for (const pool of pools) {
      const hit = findBestMatchingFile(pool.list, matchOpts)
      if (hit) { setStandaloneAutoOpened(true); await openers.openFile(hit, { space: pool.space, projectId: pid }); return true }
    }
    if (standaloneCfg.space === 'personal' && !standaloneFetchingPersonal && typeof apiClient.listPersonalSpaceFiles === 'function') {
      standaloneFetchingPersonal = true
      try {
        const res = await apiClient.listPersonalSpaceFiles()
        if (!isDestroyed() && Array.isArray(res?.files)) {
          state.personalSpaceFiles = res.files
          const hit = findBestMatchingFile(res.files, matchOpts)
          if (hit && !getStandaloneAutoOpened()) { setStandaloneAutoOpened(true); await openers.openFile(hit, { space: 'personal', projectId: pid }); return true }
        }
      } catch { /* wait for next hydration sync */ }
    }
    return false
  }

  function prefetchFile(file, { space = 'repo', projectId = null } = {}) {
    if (isDestroyed() || !file?.id || isOpenInFlight()) return false
    if (Number(file.bytes ?? file.sizeBytes ?? 0) > PREFETCH_MAX_FILE_BYTES) return false
    const resolvedSpace = space === 'personal' ? 'personal' : 'repo'
    const pid = resolvedSpace === 'repo' ? resolveProjectId(projectId) : null
    if (resolvedSpace === 'repo' && !pid) return false

    const isDocx = isGotenbergDocxEligible(file), kind = detectPreviewKind(file)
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

  function reopenActiveFileInPlace(fileId, { projectId = null, versionNum = 0, filename = '', showBanner = false, fileObj = null } = {}) {
    const activeFile = getActiveFile()
    if (isDestroyed() || !fileId || activeFile?.id !== fileId) return
    const wasView = getActiveView(), pid = projectId || resolveProjectId()
    const refreshed = fileObj || resolveRepoFiles().find((f) => f && f.id === fileId) || { ...activeFile, ...(versionNum ? { versionNum } : {}) }
    const nextVer = Number(versionNum || refreshed?.versionNum || 2)
    recentlyRefreshedByFileId.set(String(fileId), { versionNum: nextVer, atMs: Date.now() })
    keepAlivePool.invalidateFiles([fileId]); dataCache.invalidateFiles([fileId])
    const p = wasView === 'doc' ? openers.openRigidA4Doc(refreshed, { space: 'repo', projectId: pid }) : openers.openFile(refreshed, { space: 'repo', projectId: pid, versionNum: nextVer || null })
    void p.then(() => { if (!isDestroyed() && showBanner && getActiveFile()?.id === fileId) showReplaceRefreshBanner(fileId, nextVer, filename || refreshed?.filename || '') })
  }

  const invalidateFiles = (fileIds = [], { forceDestroyActive = false } = {}) => {
    const ids = (Array.isArray(fileIds) ? fileIds : [fileIds]).filter(Boolean).map(String)
    if (ids.length === 0) return 0
    const activeFid = String(keepAlivePool.getActiveSlot()?.fileId || '')
    let removed = 0; const evictIds = []
    for (const id of ids) {
      if (!forceDestroyActive && isRecentlyRefreshed(id)) continue
      if (!forceDestroyActive && id === activeFid && getActiveFile()?.id === id) {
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

  async function handleCanvasFocus(focusPayload) {
    if (isDestroyed() || !focusPayload || typeof focusPayload !== 'object') return false
    const view = String(focusPayload.view || '').trim().toLowerCase() || (focusPayload.fileId || focusPayload.path ? 'doc' : 'brief')
    const pid = resolveProjectId(focusPayload.projectId)
    state.lastCanvasFocus = focusPayload

    if (view === 'swarm') {
      abortInFlightOpen(); parkActiveSlot(); setActiveView('swarm')
      setActiveSpace('repo'); setActiveLeftTab('swarm'); renderSubbarMeta('专家白板 · 实时协同')
      onDelegateSwarmView?.(focusPayload); notifyTabChange()
      return true
    }

    if (view === 'personal') {
      setActiveSpace('personal')
      const personalMatch = findBestMatchingFile(resolvePersonalFiles(), { fileId: focusPayload.fileId, path: focusPayload.path, basename: focusPayload.basename })
      if (personalMatch) {
        if (getActiveFile()?.id === personalMatch.id && getActiveHandle() && keepAlivePool.getActiveSlot()?.fileId === personalMatch.id) {
          if (focusPayload.page || focusPayload.section || focusPayload.highlight) getActiveHandle().focusTarget?.({ page: focusPayload.page, section: focusPayload.section, highlight: focusPayload.highlight })
          return true
        }
        await openers.openFile(personalMatch, { space: 'personal', page: focusPayload.page, section: focusPayload.section, highlight: focusPayload.highlight })
        return true
      }
      abortInFlightOpen(); parkActiveSlot(); setActiveView('personal')
      renderSubbarMeta(`${resolvePersonalFiles().length} 份原件 · 跨项目通用`)
      onDelegatePersonalView?.(focusPayload); notifyTabChange()
      return true
    }

    if (view === 'brief') { await openers.openBrief(pid, { section: focusPayload.section }); return true }

    const matched = findBestMatchingFile(resolveRepoFiles(), { fileId: focusPayload.fileId, path: focusPayload.path, basename: focusPayload.basename })
    if (matched) {
      const mArt = (state.previewArtifacts || []).find((a) => a && ((focusPayload.artifactId && a.id === focusPayload.artifactId) || a.fileId === matched.id)) || null
      const inVer = Number(focusPayload.versionNum || mArt?.effectiveVersionNum || 0) || 0
      const curVer = Number(state.activePreviewFile?.versionNum || getActiveFile()?.versionNum || 0) || 0
      const verChanged = inVer > 0 && inVer !== curVer
      if (!verChanged && getActiveFile()?.id === matched.id && getActiveHandle() && keepAlivePool.getActiveSlot()?.fileId === matched.id && (getActiveView() === 'doc' || getActiveView() === 'file')) {
        if (focusPayload.page || focusPayload.section || focusPayload.highlight) getActiveHandle().focusTarget?.({ page: focusPayload.page, section: focusPayload.section, highlight: focusPayload.highlight })
        return true
      }
      if (verChanged) keepAlivePool.invalidateFiles([matched.id])
      const kind = detectPreviewKind(matched)
      if (isGotenbergDocxEligible(matched) || (kind === 'markdown' && !/^readme\.md$/i.test(matched.filename))) {
        await openers.openRigidA4Doc(matched, { projectId: pid, page: focusPayload.page, section: focusPayload.section, highlight: focusPayload.highlight })
      } else {
        await openers.openFile(matched, { space: 'repo', projectId: pid, page: focusPayload.page, section: focusPayload.section, highlight: focusPayload.highlight, artifactId: focusPayload.artifactId || mArt?.id || null, versionNum: inVer || null })
      }
      return true
    }
    if (focusPayload.previewKind === 'html_draft' && focusPayload.artifactId) {
      return Boolean(await openers.openFile({ id: focusPayload.fileId || focusPayload.artifactId, artifactId: focusPayload.artifactId, filename: focusPayload.basename || '设计稿.html', path: focusPayload.path || '', previewKind: 'html_draft', versionNum: focusPayload.versionNum || null }, { space: 'repo', projectId: pid, artifactId: focusPayload.artifactId }))
    }
    await openers.openRigidA4Doc(null, { projectId: pid, page: focusPayload.page, section: focusPayload.section, highlight: focusPayload.highlight })
    return true
  }

  const onEscapeKeyDown = (e) => {
    if (!e || e === lastHandledKeyEvt || e.key !== 'Escape' || e.defaultPrevented) return
    if (typeof document !== 'undefined' && document.body?.querySelector?.('.v5-art-share-scrim:not(.hidden), .v5-a3-popover:not(.hidden), .v5-sel-annot-popover, .v5-ctx-menu, .v5-sel-toolbar')) return
    if (getActiveHandle()?.handleEscape?.()) { lastHandledKeyEvt = e; e.preventDefault?.(); return }
    if (!getIsFullscreen() || isStandaloneMode) return
    lastHandledKeyEvt = e; e.preventDefault?.()
    setFullscreen(false, { returnFocusToTrigger: true })
  }

  const winBindings = [
    ['xuzhang:canvas-focus', (e) => { void handleCanvasFocus(e?.detail) }],
    ['xuzhang:canvas-prefetch', (e) => { if (e?.detail?.file) prefetchFile(e.detail.file, { space: e.detail.space || 'repo', projectId: e.detail.projectId || null }) }],
    ['xuzhang:v5-file-replaced', (e) => {
      const d = e?.detail || {}; if (!d.fileId) return
      const activeFile = getActiveFile()
      if (activeFile?.id === d.fileId) reopenActiveFileInPlace(d.fileId, { projectId: d.projectId || resolveProjectId(), versionNum: Number(d.versionNum || d.file?.versionNum || 2), filename: d.filename || d.file?.filename || activeFile.filename, showBanner: true, fileObj: d.file || null })
      else invalidateFiles([d.fileId], { forceDestroyActive: true })
    }],
    ['xuzhang:v5-state-sync', (e) => {
      const d = e?.detail || {}, activeFile = getActiveFile()
      if (d.kind === 'file_updated') {
        const ids = [d.fileId, d.previousFileId].filter(Boolean).map(String), targetId = d.fileId ? String(d.fileId) : '', incomingVer = Number(d.versionNum || 0)
        const unrefreshed = ids.filter((id) => !isRecentlyRefreshed(id, id === targetId ? incomingVer : 0))
        if (targetId && activeFile?.id === targetId && (d.operation === 'replaced' || d.operation === 'rolled_back')) {
          const otherIds = unrefreshed.filter((id) => id !== targetId)
          if (otherIds.length > 0) invalidateFiles(otherIds)
          if (unrefreshed.includes(targetId)) reopenActiveFileInPlace(targetId, { projectId: d.projectId || resolveProjectId(), versionNum: incomingVer || 2, filename: d.filename || activeFile.filename, showBanner: true })
          else showReplaceRefreshBanner(targetId, incomingVer || 2, d.filename || activeFile.filename)
        } else if (unrefreshed.length > 0) invalidateFiles(unrefreshed)
        else if (ids.length === 0 && d.projectId) invalidateProject(d.projectId)
      }
      if (isStandaloneMode && !getStandaloneAutoOpened()) void tryOpenStandaloneTarget()
    }],
    ['xuzhang:version-restored', (e) => { invalidateProject(e?.detail?.projectId || null) }],
    ['xuzhang:artifact-upserted', (e) => {
      const art = e?.detail?.artifact; if (!art?.fileId) return
      const activeFile = getActiveFile(), inVer = Number(art.effectiveVersionNum || art.currentVersionNum || 0)
      if (activeFile?.id === art.fileId && inVer > (Number(state.activePreviewFile?.versionNum || activeFile?.versionNum || 0) || 0)) reopenActiveFileInPlace(art.fileId, { projectId: e?.detail?.projectId || resolveProjectId(), versionNum: inVer, filename: art.filename || activeFile.filename, showBanner: true })
      else if (inVer > 0) keepAlivePool.invalidateFiles([art.fileId])
    }],
    ['keydown', onEscapeKeyDown],
    ['xuzhang:preview-space-change', (e) => {
      const d = e?.detail || {}
      if (d.space === 'personal') { setActiveSpace('personal'); if (getActiveView() !== 'file') { setActiveView('personal'); renderSubbarMeta(`${resolvePersonalFiles().length} 份原件 · 跨项目通用`) }; return }
      if (d.space === 'repo') { if (d.projectId) keepAlivePool.evictOtherRepoProjects(d.projectId); if (getActiveView() === 'brief') void openers.openBrief(d.projectId); else if (getActiveView() === 'versions') void openers.openVersions(d.projectId); else if (getActiveView() === 'doc') void openers.openRigidA4Doc(null, { projectId: d.projectId }) }
    }],
    ['xuzhang:rail-toggle', (e) => { const c = Boolean(e?.detail?.collapsed ?? state.railCollapsed); state.railCollapsed = c; const s = keepAlivePool.getActiveSlot(); if (s) s.lastRailCollapsed = c; getActiveHandle()?.setRailCollapsed?.(c) }],
    ['xuzhang:open-versions', (e) => { void openers.openVersions(e?.detail?.projectId || null, { initialVersionCode: e?.detail?.versionCode || e?.detail?.version || null }) }],
    ['xuzhang:open-file', (e) => { const d = e?.detail || {}; void openers.openFile(d.file || d.fileId || d.path, { space: d.space || null, projectId: d.projectId || null, page: d.page || null, section: d.section || null, highlight: d.highlight || null }) }],
    ['xuzhang:switch-left-tab', (e) => { const tab = String(e?.detail?.tab || '').trim().toLowerCase(), pid = e?.detail?.projectId || null; if (tab === 'brief') void openers.openBrief(pid); else if (tab === 'doc') void openers.openRigidA4Doc(null, { projectId: pid }); else if (tab === 'versions') void openers.openVersions(pid); else if (tab === 'swarm') void handleCanvasFocus({ view: 'swarm', projectId: pid }) }],
  ]

  function bindEvents() {
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') for (const [n, fn] of winBindings) window.addEventListener(n, fn)
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') document.addEventListener('keydown', onEscapeKeyDown)
  }
  function unbindEvents() {
    if (typeof document !== 'undefined') document.removeEventListener?.('keydown', onEscapeKeyDown)
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') for (const [n, fn] of winBindings) window.removeEventListener(n, fn)
  }

  return { tryOpenStandaloneTarget, prefetchFile, reopenActiveFileInPlace, invalidateFiles, invalidateProject, handleCanvasFocus, bindEvents, unbindEvents }
}
