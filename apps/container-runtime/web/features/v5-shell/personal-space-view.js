// Personal Material Space Controller (`personal-space-view.js`, decomposed <290L facade).
// Coordinates upload/retry, global drag-and-drop veil, 1-click read-only mount to active project,
// personal file deletion, and re-exports `renderPersonalRailListBody`.
// Pure solid porcelain surfaces, safe DOM builders only, zero hardcoded demo strings.

import * as api from '../../modules/api.js'
import { getPreviewProjectId, state } from '../../modules/state.js'
import { clearEl, h, resolveDoc, resolveWin } from './dom-utils.js'
import { resolveDefaultWorkModeId, resolveRecipeWorkModes } from '../../modules/work-modes/model.js'
import { renderEmptyWorkspaceSheet } from './empty-workspace-view.js'
import { createPersonalDragVeilController } from './personal-space-drag-veil.js'
import {
  buildMountedPersonalRefKeySet,
  buildPersonalMemoChildren,
  makePersonalMountKey,
  normalizePersonalFolderPath,
  renderUploadFaultStrip,
} from './personal-space-memo.js'
import { filterPersonalSpaceData } from './space-filter.js'

export { renderPersonalRailListBody } from './personal-space-rail-list.js'

export function createPersonalSpaceViewController({
  viewportMountEl = null,
  doc = null,
  win = null,
  personalApi = api,
  onStartZeroFile = null,
  onSelectFile = null,
  onSwitchSpace = null,
  onSearchChange = null,
  onOpenConfirmPopover = null,
  onDataChanged = null,
  onShowToast = null,
  getMaxFileBytes = null,
} = {}) {
  let uploadingInProgress = false
  let lastBatchTotal = 0
  let lastBatchSucceeded = 0
  let resolvedBannerVisible = false
  let resolvedTimer = null
  let activeFolderFilter = null
  const expandedMemoGroups = new Set()
  const mountingKeys = new Set()
  let expandedLooseFiles = false

  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)

  async function refreshPersonalSpaceFromApi() {
    try {
      const res = await personalApi.listPersonalSpaceFiles()
      state.personalSpaceFiles = Array.isArray(res?.files) ? res.files : []
      state.personalSpaceGroups = Array.isArray(res?.groups) ? res.groups : []
      state.personalSpaceLooseFiles = Array.isArray(res?.looseFiles) ? res.looseFiles : []
      state.personalSpaceTotalBytes = Math.max(0, Number(res?.totalBytes || 0) || 0)
      return res
    } catch {
      return null
    }
  }

  function showResolvedBanner() {
    resolvedBannerVisible = true
    if (resolvedTimer) clearTimeout(resolvedTimer)
    resolvedTimer = setTimeout(() => {
      resolvedBannerVisible = false
      onDataChanged?.()
    }, 3200)
  }

  async function uploadFiles(rawFiles, { isRetry = false, preserveErrors = null } = {}) {
    const list = Array.from(rawFiles || []).filter(Boolean)
    if (list.length === 0) return { uploaded: [], errors: [] }

    uploadingInProgress = true
    resolvedBannerVisible = false
    if (!isRetry) { lastBatchTotal = list.length; lastBatchSucceeded = 0 }
    onDataChanged?.()

    try {
      const maxFileBytes = typeof getMaxFileBytes === 'function' ? getMaxFileBytes() : undefined
      const result = await personalApi.uploadPersonalSpaceFiles(list, {
        ...(maxFileBytes ? { maxFileBytes } : {}),
        maxRetries: 1,
      })
      const uploadedCount = Array.isArray(result?.uploaded) ? result.uploaded.length : 0
      const newErrors = Array.isArray(result?.errors) ? result.errors : []

      if (isRetry) {
        lastBatchSucceeded += uploadedCount
        const preserved = Array.isArray(preserveErrors) ? preserveErrors : []
        state.personalSpaceUploadErrors = [...newErrors, ...preserved]
      } else {
        lastBatchTotal = list.length
        lastBatchSucceeded = uploadedCount
        const existing = Array.isArray(state.personalSpaceUploadErrors) ? state.personalSpaceUploadErrors : []
        state.personalSpaceUploadErrors = [...newErrors, ...existing].slice(0, 50)
      }

      if (state.personalSpaceUploadErrors.length === 0 && uploadedCount > 0 && isRetry) showResolvedBanner()
      await refreshPersonalSpaceFromApi()

      if (newErrors.length > 0) {
        onShowToast?.(
          uploadedCount > 0
            ? `${list.length} 份中 ${uploadedCount} 份已入库，${newErrors.length} 份上传失败`
            : `${newErrors.length} 份文件上传失败，可点击重试`,
          'warn',
          4200,
        )
      } else if (uploadedCount > 0) {
        onShowToast?.(`已将 ${uploadedCount} 份原件放入个人资料空间`, 'ok', 3200)
      }
      return result
    } catch (err) {
      onShowToast?.(err?.message || '上传至个人资料空间失败，请重试', 'warn', 4200)
      return { uploaded: [], errors: [] }
    } finally {
      uploadingInProgress = false
      onDataChanged?.()
    }
  }

  async function retryUploadError(errorId = null) {
    const errors = Array.isArray(state.personalSpaceUploadErrors) ? state.personalSpaceUploadErrors : []
    const targets = errorId
      ? errors.filter((e) => e && e.id === errorId && e.retryable !== false && e.file)
      : errors.filter((e) => e && e.retryable !== false && e.file)

    if (targets.length === 0) {
      onShowToast?.('没有可自动重试的文件，请移除超限项后重新选取', 'info', 2800)
      return { uploaded: [], errors }
    }
    const targetIds = new Set(targets.map((t) => t.id))
    const untouched = errors.filter((e) => e && !targetIds.has(e.id))
    return uploadFiles(targets.map((t) => t.file), { isRetry: true, preserveErrors: untouched })
  }

  function removeUploadError(errorId = null) {
    if (!errorId) {
      state.personalSpaceUploadErrors = []
      resolvedBannerVisible = false
    } else {
      state.personalSpaceUploadErrors = (state.personalSpaceUploadErrors || []).filter((e) => e && e.id !== errorId)
      if (state.personalSpaceUploadErrors.length === 0) showResolvedBanner()
    }
    onDataChanged?.()
  }

  async function handleDeletePersonalFile(file) {
    if (!file?.id) return
    await personalApi.deletePersonalSpaceFile(file.id)
    state.personalSpaceFiles = (state.personalSpaceFiles || []).filter((f) => f && f.id !== file.id)
    await refreshPersonalSpaceFromApi()
    onShowToast?.(`已将「${file.filename || '文件'}」移出个人资料空间`, 'ok', 2800)
    onDataChanged?.()
  }

  async function quickMountToActiveProject({ targetType, sourceFileId = null, sourceFolderPath = null, label = '' }) {
    const projectId = String(getPreviewProjectId() || '').trim()
    if (!projectId) return false
    const cleanFolder = targetType === 'folder' ? normalizePersonalFolderPath(sourceFolderPath) : null
    if (targetType === 'folder' && !cleanFolder) return false
    if (targetType === 'file' && !sourceFileId) return false

    const mountKey = makePersonalMountKey({ targetType, sourceFileId, sourceFolderPath: cleanFolder })
    const mountedSet = buildMountedPersonalRefKeySet(state.previewExternalRefs)
    if (mountedSet.has(mountKey) || mountingKeys.has(mountKey)) return false

    mountingKeys.add(mountKey)
    onDataChanged?.()
    if (viewportMountEl) renderPersonalSpace(viewportMountEl)

    try {
      const payload = {
        sourceKind: 'personal_space',
        targetType,
        ...(targetType === 'folder'
          ? { sourceFolderPath: cleanFolder, displayName: cleanFolder }
          : { sourceFileId: String(sourceFileId), displayName: label || String(sourceFileId) }),
      }
      const res = await personalApi.mountProjectExternalRef(projectId, payload)
      let refreshed = false
      if (typeof personalApi.listProjectExternalRefs === 'function') {
        try {
          const listRes = await personalApi.listProjectExternalRefs(projectId)
          const refs = Array.isArray(listRes?.externalRefs) ? listRes.externalRefs : Array.isArray(listRes?.refs) ? listRes.refs : Array.isArray(listRes) ? listRes : null
          if (refs) { state.previewExternalRefs = refs; refreshed = true }
        } catch { /* fall back to local append */ }
      }
      if (!refreshed) {
        const current = Array.isArray(state.previewExternalRefs) ? state.previewExternalRefs : []
        const created = res?.externalRef || res?.ref || {
          id: res?.id || `ref_${Date.now()}`,
          sourceKind: 'personal_space',
          targetType,
          ...(targetType === 'folder' ? { sourceFolderPath: cleanFolder } : { sourceFileId: String(sourceFileId) }),
          displayName: label || cleanFolder || String(sourceFileId),
        }
        state.previewExternalRefs = [...current, created]
      }
      onShowToast?.(`已将「${label || cleanFolder || '资料'}」只读引用至当前工程`, 'ok', 2800)
      return true
    } catch (err) {
      onShowToast?.(err?.message || '引用至当前工程失败，请稍后重试', 'warn', 3400)
      return false
    } finally {
      mountingKeys.delete(mountKey)
      onDataChanged?.()
      if (viewportMountEl) renderPersonalSpace(viewportMountEl)
    }
  }

  function triggerFilePicker({ directory = false } = {}) {
    const d = getDoc()
    if (!d) return
    const input = h('input', {
      type: 'file', multiple: true, class: 'v5-sr-only',
      ...(directory ? { webkitdirectory: '', directory: '' } : {}),
      on: {
        change: (e) => {
          const picked = Array.from(e.target?.files || [])
          input.remove?.()
          if (picked.length > 0) void uploadFiles(picked)
        },
      },
    }, [], d)
    d.body?.appendChild?.(input)
    input.click?.()
  }

  const dragVeil = createPersonalDragVeilController({
    getDoc, getWin, onSwitchSpace, onUploadFiles: uploadFiles, onDataChanged,
  })

  function renderEmptyWorkspace(targetEl = viewportMountEl) {
    if (dragVeil.isActive()) {
      dragVeil.renderDropVeil(targetEl)
      return
    }
    const workModes = resolveRecipeWorkModes(state.definition, state.me)
    const selectedWorkModeId =
      (workModes.some((m) => m.id === state.selectedWorkModeId) ? state.selectedWorkModeId : null) ||
      resolveDefaultWorkModeId(workModes, state.me)
    renderEmptyWorkspaceSheet(targetEl, {
      doc: getDoc(),
      uploading: uploadingInProgress,
      onPickFiles: () => triggerFilePicker({ directory: false }),
      onPickFolder: () => triggerFilePicker({ directory: true }),
      onStartZeroFile,
      workModes,
      selectedWorkModeId,
      onSelectWorkMode: (mode) => {
        state.selectedWorkModeId = mode.id
        renderEmptyWorkspace(targetEl)
      },
    })
  }

  function renderPersonalSpace(targetEl = viewportMountEl) {
    const d = getDoc()
    if (!d || !targetEl) return
    clearEl(targetEl)
    if (dragVeil.isActive()) { dragVeil.renderDropVeil(targetEl); return }

    const rawQuery = String(state.railSearchQuery || '').trim()
    const filtered = filterPersonalSpaceData(rawQuery)
    const uploadErrors = Array.isArray(state.personalSpaceUploadErrors) ? state.personalSpaceUploadErrors : []
    if (filtered.totalCount === 0 && uploadErrors.length === 0 && !rawQuery) {
      renderEmptyWorkspace(targetEl)
      return
    }

    const faultStrip = renderUploadFaultStrip(d, {
      uploadErrors, resolvedBannerVisible, lastBatchTotal, lastBatchSucceeded, uploadingInProgress,
      onRetryAll: () => retryUploadError(null),
      onDismissAll: () => removeUploadError(null),
      onRetryOne: (id) => retryUploadError(id),
      onRemoveOne: (id) => removeUploadError(id),
    })

    const activeProjectId = String(getPreviewProjectId() || '').trim()
    const mountedKeySet = buildMountedPersonalRefKeySet(state.previewExternalRefs)
    const memoChildren = buildPersonalMemoChildren(d, {
      rawQuery, filtered, totalBytes: state.personalSpaceTotalBytes, uploadErrors, faultStrip,
      activeFolderFilter, activeProjectId, mountedKeySet, mountingKeySet: mountingKeys,
      expandedMemoGroups, expandedLooseFiles, uploadingInProgress,
      onSearchChange, onSwitchSpace, onTriggerFilePicker: triggerFilePicker, onSelectFile,
      onQuickMountFile: (file) => quickMountToActiveProject({ targetType: 'file', sourceFileId: file.id, label: file.filename || file.path || file.id }),
      onQuickMountFolder: (folder) => quickMountToActiveProject({ targetType: 'folder', sourceFolderPath: folder, label: `${folder}/` }),
      onOpenConfirmPopover, onDeleteFile: handleDeletePersonalFile,
      onExpandMemoGroup: (folder) => { expandedMemoGroups.add(folder); renderPersonalSpace(targetEl) },
      onExpandLooseFiles: () => { expandedLooseFiles = true; renderPersonalSpace(targetEl) },
    })

    targetEl.appendChild(h('div', { class: 'v5-editorial-desk' }, [
      h('article', { id: 'v5-personal-space-memo', class: 'v5-porcelain-memo' }, memoChildren, d),
    ], d))
  }

  return {
    bindDropVeil: dragVeil.bind,
    unbindDropVeil: () => { dragVeil.unbind(); if (resolvedTimer) clearTimeout(resolvedTimer) },
    refreshPersonalSpaceFromApi, uploadFiles, retryUploadError, removeUploadError, triggerFilePicker,
    renderEmptyWorkspace, renderPersonalSpace,
    renderDropVeil: (targetEl = viewportMountEl) => dragVeil.renderDropVeil(targetEl),
    quickMountFile: (file) => quickMountToActiveProject({ targetType: 'file', sourceFileId: file?.id, label: file?.filename || file?.path || file?.id }),
    quickMountFolder: (folder) => quickMountToActiveProject({ targetType: 'folder', sourceFolderPath: folder, label: `${normalizePersonalFolderPath(folder)}/` }),
    setActiveFolderFilter: (folder) => { activeFolderFilter = folder || null },
    isDragVeilActive: dragVeil.isActive,
    setDragVeilForTest: dragVeil.setForTest,
    destroy: () => { dragVeil.unbind(); if (resolvedTimer) clearTimeout(resolvedTimer) },
  }
}
