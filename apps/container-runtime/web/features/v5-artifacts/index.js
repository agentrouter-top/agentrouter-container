// XuZhang V5 Artifact Substrate Orchestrator (`web/features/v5-artifacts/index.js`).
// Coordinates:
//   - Locked A3-3 Floating Popover (`580x440px Δ0px`) & Topbar trigger (`#v5-btn-artifacts-entry`)
//   - Misty-Alabaster 360px Share Modal (`share-modal.js`)
//   - Real-time SSE (`xuzhang:artifact-upserted`, `xuzhang:artifact-archived`) & project hydration
//   - Cross-module dispatch to V5 Canvas (`html-draft-viewer` / native viewers) & Left Rail (`locateFile`)

import { getPreviewProject, getPreviewProjectId, state } from '../../modules/state.js'
import { dispatchWindowEvent, resolveDoc, resolveWin } from '../v5-extras/dom-utils.js'
import { createA3PopoverController, computeArtifactCategoryCounts } from './a3-popover.js'
import {
  listProjectArtifacts,
  resolveArtifactSubstrateConfig,
} from './api-artifacts.js'
import { createArtifactShareModalController } from './share-modal.js'

export { createA3PopoverController, computeArtifactCategoryCounts } from './a3-popover.js'
export { createArtifactShareModalController } from './share-modal.js'
export { createArtifactGuestShareViewController } from './share-guest-artifact-view.js'
export * as artifactsApi from './api-artifacts.js'

export function createV5ArtifactsController(ctx = {}, opts = {}) {
  const docOverride = opts.doc || null
  const winOverride = opts.win || null
  const fetchImpl = opts.fetchImpl || null
  const getDoc = () => resolveDoc(docOverride)
  const getWin = () => resolveWin(winOverride)

  let mounted = false
  let destroyed = false
  let hydratedProjectId = ''
  let hydrateSeq = 0
  const bumpedArtifactIds = new Set()

  function emitToast(msg, tone = 'info') {
    if (typeof opts.onShowToast === 'function') {
      opts.onShowToast(msg, tone)
    } else if (typeof ctx?.showToast === 'function') {
      ctx.showToast(msg, tone)
    }
  }

  function resolveCurrentProjectId() {
    return getPreviewProjectId(state) || getPreviewProject(state)?.id || ''
  }

  function resolveEffectiveConfig() {
    return resolveArtifactSubstrateConfig(
      state.previewArtifactConfig || state.definition?.artifactSubstrate || null,
    )
  }

  function upsertArtifactInState(artifact, counts = null) {
    if (!artifact || !artifact.id) return
    const list = Array.isArray(state.previewArtifacts) ? [...state.previewArtifacts] : []
    const idx = list.findIndex((item) => item && item.id === artifact.id)
    if (
      artifact.status === 'archived' ||
      artifact.status === 'superseded' ||
      artifact.fileState === 'trashed' ||
      artifact.fileState === 'purged' ||
      artifact.fileState === 'hidden'
    ) {
      if (idx >= 0) list.splice(idx, 1)
    } else if (idx >= 0) {
      list[idx] = { ...list[idx], ...artifact }
    } else {
      list.unshift(artifact)
    }
    list.sort((a, b) => {
      const orderDiff = (Number(a?.displayOrder ?? 0) || 0) - (Number(b?.displayOrder ?? 0) || 0)
      if (orderDiff !== 0) return orderDiff
      const updDiff = String(b?.updatedAt || b?.createdAt || '').localeCompare(String(a?.updatedAt || a?.createdAt || ''))
      if (updDiff !== 0) return updDiff
      return String(a?.createdAt || '').localeCompare(String(b?.createdAt || ''))
    })
    state.previewArtifacts = list
    state.previewArtifactCounts = counts || computeArtifactCategoryCounts(list, resolveEffectiveConfig())
  }

  function removeArtifactInState(artifactId, fileId = '', counts = null) {
    const list = Array.isArray(state.previewArtifacts) ? state.previewArtifacts : []
    const next = list.filter((item) => {
      if (!item) return false
      if (artifactId && item.id === artifactId) return false
      if (!artifactId && fileId && item.fileId === fileId) return false
      return true
    })
    state.previewArtifacts = next
    state.previewArtifactCounts = counts || computeArtifactCategoryCounts(next, resolveEffectiveConfig())
  }

  async function refreshArtifacts(projectIdOverride = null, { force = false } = {}) {
    const pid = String(projectIdOverride || resolveCurrentProjectId() || '').trim()
    if (!pid || destroyed) return null
    if (!force && hydratedProjectId === pid) return state.previewArtifacts
    const seq = ++hydrateSeq
    try {
      const res = await listProjectArtifacts(pid, { status: 'active' }, { fetchImpl })
      if (destroyed || seq !== hydrateSeq) return null
      if (resolveCurrentProjectId() !== pid) return null
      hydratedProjectId = pid
      state.previewArtifactConfig = res.config
      state.previewArtifacts = res.artifacts
      state.previewArtifactCounts =
        res.counts || computeArtifactCategoryCounts(res.artifacts, res.config)
      a3Popover.sync()
      return res
    } catch {
      return null
    }
  }

  function openArtifactInCanvas(artifact) {
    if (!artifact) return
    const pid = resolveCurrentProjectId()
    const isHtml =
      artifact.previewKind === 'html_draft' ||
      /\.html?$/i.test(String(artifact.filename || artifact.title || ''))
    const detail = {
      focusId: `art_${Date.now()}`,
      projectId: pid,
      view: 'doc',
      fileId: artifact.fileId || null,
      artifactId: artifact.id || null,
      path: artifact.path || null,
      basename: artifact.filename || artifact.title || null,
      previewKind: isHtml ? 'html_draft' : artifact.previewKind || null,
      versionNum: artifact.effectiveVersionNum || artifact.currentVersionNum || null,
      issuedAt: new Date().toISOString(),
    }
    dispatchWindowEvent('xuzhang:canvas-focus', detail, getWin())
  }

  function locateArtifactInLeftTree(artifact) {
    const fileId = artifact?.fileId
    if (!fileId) return
    const w = getWin()
    const shell = ctx.v5Shell || w?.__v5Shell || null
    if (typeof shell?.dualSpaceRail?.locateFile === 'function') {
      shell.dualSpaceRail.locateFile(fileId)
      emitToast(`已在左侧工程文件树定位：${artifact.title || artifact.filename || fileId}`, 'info')
      return
    }
    const d = getDoc()
    const leaf = d?.querySelector?.(`[data-file-id="${fileId}"]`)
    if (leaf) {
      leaf.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
      leaf.classList?.add?.('is-located')
      setTimeout(() => leaf.classList?.remove?.('is-located'), 1800)
    }
  }

  // IMPORTANT Esc registration order: instantiate Share Modal BEFORE A3-3 Popover so Share Modal's
  // capture-phase Esc handler always fires first!
  const shareModal = createArtifactShareModalController({
    doc: docOverride,
    win: winOverride,
    fetchImpl,
    onSharesChanged: ({ projectId }) => {
      void refreshArtifacts(projectId, { force: true })
    },
    onShowToast: emitToast,
  })

  const a3Popover = createA3PopoverController({
    doc: docOverride,
    win: winOverride,
    fetchImpl,
    getArtifacts: () => state.previewArtifacts || [],
    getConfig: resolveEffectiveConfig,
    getBumpedArtifactIds: () => bumpedArtifactIds,
    isShareModalOpen: () => shareModal.isOpen(),
    onOpenArtifact: openArtifactInCanvas,
    onLocateFile: locateArtifactInLeftTree,
    onOpenShareModal: (shareTarget) => {
      const pid = resolveCurrentProjectId()
      if (!pid) return
      shareModal.open({
        projectId: pid,
        config: resolveEffectiveConfig(),
        target: shareTarget,
      })
    },
    onShowToast: emitToast,
  })

  function onArtifactUpsertedEvt(evt) {
    const data = evt?.detail
    if (!data || typeof data !== 'object') return
    const pid = resolveCurrentProjectId()
    if (data.projectId && pid && data.projectId !== pid) return
    if (data.artifact) {
      upsertArtifactInState(data.artifact, data.counts || null)
      bumpedArtifactIds.add(data.artifact.id)
      if (!a3Popover.isOpen() && !state.sseCatchingUp) {
        state.artifactFreshDot = true
      }
    }
    a3Popover.sync()
  }

  function onArtifactArchivedEvt(evt) {
    const data = evt?.detail
    if (!data || typeof data !== 'object') return
    const pid = resolveCurrentProjectId()
    if (data.projectId && pid && data.projectId !== pid) return
    removeArtifactInState(data.artifactId || '', data.fileId || '', data.counts || null)
    if (data.artifactId) bumpedArtifactIds.delete(data.artifactId)
    a3Popover.sync()
  }

  function onPreviewSpaceOrStateSync(evt) {
    const kind = evt?.detail?.kind
    if (
      kind === 'turn_trace' ||
      kind === 'process_event' ||
      kind === 'background_tasks' ||
      kind === 'studio_status' ||
      kind === 'coordinator_receipt' ||
      kind === 'text'
    ) {
      return
    }
    sync()
  }

  function sync() {
    if (destroyed) return
    const pid = resolveCurrentProjectId()
    const inRepo = state.activeSpace === 'repo' && Boolean(pid)
    if (!inRepo) {
      if (shareModal.isOpen()) shareModal.close()
      a3Popover.sync()
      return
    }
    if (pid !== hydratedProjectId) {
      bumpedArtifactIds.clear()
      state.artifactFreshDot = false
      if (state.a3PopoverOpen) state.a3PopoverOpen = false
      if (shareModal.isOpen()) shareModal.close()
      if (opts.autoHydrate !== false) {
        void refreshArtifacts(pid, { force: true })
      }
    }
    a3Popover.sync()
  }

  function mount() {
    if (mounted) return controller
    mounted = true
    const w = getWin()
    w?.addEventListener?.('xuzhang:artifact-upserted', onArtifactUpsertedEvt)
    w?.addEventListener?.('xuzhang:artifact-archived', onArtifactArchivedEvt)
    w?.addEventListener?.('xuzhang:preview-space-change', onPreviewSpaceOrStateSync)
    w?.addEventListener?.('xuzhang:v5-state-sync', onPreviewSpaceOrStateSync)
    sync()
    return controller
  }

  function destroy() {
    if (destroyed) return
    destroyed = true
    mounted = false
    const w = getWin()
    w?.removeEventListener?.('xuzhang:artifact-upserted', onArtifactUpsertedEvt)
    w?.removeEventListener?.('xuzhang:artifact-archived', onArtifactArchivedEvt)
    w?.removeEventListener?.('xuzhang:preview-space-change', onPreviewSpaceOrStateSync)
    w?.removeEventListener?.('xuzhang:v5-state-sync', onPreviewSpaceOrStateSync)
    shareModal.destroy()
    a3Popover.destroy()
  }

  const controller = {
    mount,
    destroy,
    sync,
    refreshArtifacts,
    openPopover: () => a3Popover.open(),
    closePopover: () => a3Popover.close(),
    togglePopover: () => a3Popover.toggle(),
    isPopoverOpen: () => a3Popover.isOpen(),
    openShareModal: (shareTarget) => {
      const pid = resolveCurrentProjectId()
      if (!pid) return
      shareModal.open({ projectId: pid, config: resolveEffectiveConfig(), target: shareTarget })
    },
    closeShareModal: () => shareModal.close(),
    isShareModalOpen: () => shareModal.isOpen(),
    a3Popover,
    shareModal,
  }

  const w = getWin()
  if (w && opts.exposeGlobal !== false) {
    w.__v5Artifacts = controller
  }

  return controller
}

export function bootstrapV5Artifacts(ctx = {}, opts = {}) {
  const controller = createV5ArtifactsController(ctx, opts)
  controller.mount()
  return controller
}
