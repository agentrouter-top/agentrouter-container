// Personal Material Space Memo, Global Solid #F5F3FA Drag-and-Drop Veil,
// Partial-Batch Failure Retry Strip (`edge-02a-upload-retry-popover.png`),
// Anchored 246px Porcelain Delete Confirmation Popover & Calm Zero-Match Search Canvas (`edge-02b-empty-search.png`).
// Pure solid porcelain surfaces, anchored micro-popovers, safe DOM builders only, zero hardcoded demo strings.

import * as api from '../../modules/api.js'
import { extractFilesFromDataTransfer } from '../../modules/folder-drop.js'
import { formatBytes, getPreviewProjectId, state } from '../../modules/state.js'
import {
  clearEl,
  createFolderDropGlyphSvg,
  createSearchSvg,
  createTrashMiniSvg,
  createTreeChevronSvg,
  createTreeFileSvg,
  createTreeFolderSvg,
  formatRelativeTimeZh,
  h,
  resolveDoc,
  resolveWin,
} from './dom-utils.js'
import { renderEmptyWorkspaceSheet } from './empty-workspace-view.js'
import { buildPersonalFolderTreeNodes, filterPersonalSpaceData, normalizeSearchQuery } from './space-filter.js'
import { compareFilesLatestFirst } from './tree-taxonomy.js'

const PERSONAL_MEMO_FILE_PAGE_LIMIT = 150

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
  let dragVeilActive = false
  let dragDepth = 0
  let draggedHintCount = 0
  let uploadingInProgress = false
  let lastBatchTotal = 0
  let lastBatchSucceeded = 0
  let resolvedBannerVisible = false
  let resolvedTimer = null
  let activeFolderFilter = null
  const expandedMemoGroups = new Set()
  let expandedLooseFiles = false

  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)

  function setC3DragHint(active) {
    const d = getDoc()
    const dock = d?.getElementById?.('v5-c3-composer-mount') || d?.getElementById?.('composer-dock')
    dock?.classList?.toggle?.('is-drag-target', Boolean(active))
  }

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
    if (!isRetry) {
      lastBatchTotal = list.length
      lastBatchSucceeded = 0
    }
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
    const res = await uploadFiles(targets.map((t) => t.file), {
      isRetry: true,
      preserveErrors: untouched,
    })
    return res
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

  function triggerFilePicker({ directory = false } = {}) {
    const d = getDoc()
    if (!d) return
    const input = h('input', {
      type: 'file',
      multiple: true,
      class: 'v5-sr-only',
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

  function renderDropVeil(targetEl = viewportMountEl) {
    const d = getDoc()
    if (!d || !targetEl) return
    clearEl(targetEl)
    const countSuffix = draggedHintCount > 0 ? `（${draggedHintCount} 份）` : ''
    targetEl.appendChild(
      h('div', { id: 'v5-personal-drop-veil', class: 'v5-drop-veil', role: 'region', 'aria-label': '拖拽导入至个人资料空间' }, [
        h('div', { class: 'v5-drop-frame' }, [
          createFolderDropGlyphSvg('v5-drop-veil-glyph', d),
          h('h1', { class: 'v5-drop-title', text: `松手导入至个人资料空间${countSuffix}` }, [], d),
          h('p', {
            class: 'v5-drop-sub',
            text: '跨项目永久保存 · 无需先建项目；如需作为当前轮附件，可直接拖放至右侧主对话输入框',
          }, [], d),
        ], d),
      ], d),
    )
  }

  function renderEmptyWorkspace(targetEl = viewportMountEl) {
    if (dragVeilActive) {
      renderDropVeil(targetEl)
      return
    }
    renderEmptyWorkspaceSheet(targetEl, {
      doc,
      uploading: uploadingInProgress,
      onPickFiles: () => triggerFilePicker({ directory: false }),
      onPickFolder: () => triggerFilePicker({ directory: true }),
      onStartZeroFile,
    })
  }

  function renderUploadFaultStrip(d) {
    const errors = Array.isArray(state.personalSpaceUploadErrors) ? state.personalSpaceUploadErrors : []
    if (errors.length === 0 && !resolvedBannerVisible) return null

    if (errors.length === 0 && resolvedBannerVisible) {
      return h('div', { id: 'v5-upload-fault-strip', class: 'v5-upload-fault-strip is-resolved', role: 'status' }, [
        h('div', { class: 'v5-uf-head' }, [
          h('span', { class: 'v5-uf-summary', text: '✓ 上传异常项已全部处理完成' }, [], d),
          h('button', { type: 'button', class: 'v5-uf-dismiss', text: '收起', on: { click: () => removeUploadError(null) } }, [], d),
        ], d),
      ], d)
    }

    const totalForBanner = Math.max(lastBatchTotal, lastBatchSucceeded + errors.length)
    const retryableCount = errors.filter((e) => e && e.retryable !== false && e.file).length
    const headActs = []
    if (retryableCount > 0) {
      headActs.push(h('button', {
        id: 'v5-btn-upload-retry-all',
        type: 'button',
        class: 'v5-uf-retry-all',
        disabled: uploadingInProgress,
        text: uploadingInProgress ? '正在重试…' : '全部重试',
        on: { click: () => void retryUploadError(null) },
      }, [], d))
    }
    headActs.push(h('button', {
      id: 'v5-btn-upload-dismiss-all',
      type: 'button',
      class: 'v5-uf-dismiss',
      text: '忽略',
      on: { click: () => removeUploadError(null) },
    }, [], d))

    const rows = errors.map((errItem) => {
      const canRetry = errItem.retryable !== false && Boolean(errItem.file)
      const reasonText = errItem.code === 'file_too_large'
        ? '超过单文件上限 (50 MB)'
        : errItem.message || errItem.error?.message || '网络中断'
      const actionBtn = canRetry
        ? h('button', { type: 'button', class: 'v5-uf-link', disabled: uploadingInProgress, text: '重试', on: { click: () => void retryUploadError(errItem.id) } }, [], d)
        : h('button', { type: 'button', class: 'v5-uf-link is-muted', text: '移除', on: { click: () => removeUploadError(errItem.id) } }, [], d)

      return h('div', { class: 'v5-uf-row', dataset: { errorId: errItem.id } }, [
        h('div', { class: 'v5-uf-file-l' }, [
          h('span', { class: 'v5-uf-fname', text: errItem.filename || errItem.path || '未命名文件' }, [], d),
          errItem.bytes > 0 ? h('span', { class: 'v5-uf-size', text: formatBytes(errItem.bytes) }, [], d) : null,
        ], d),
        h('div', { class: 'v5-uf-file-r' }, [
          h('span', { class: 'v5-uf-reason', text: reasonText }, [], d),
          actionBtn,
        ], d),
      ], d)
    })

    return h('div', { id: 'v5-upload-fault-strip', class: 'v5-upload-fault-strip', role: 'alert' }, [
      h('div', { class: 'v5-uf-head' }, [
        h('span', { class: 'v5-uf-summary' }, [
          h('span', { class: 'v5-uf-cross', 'aria-hidden': 'true', text: '✕' }, [], d),
          h('span', { text: `${totalForBanner} 份中 ${lastBatchSucceeded} 份已入库 · ${errors.length} 份失败` }, [], d),
        ], d),
        h('div', { class: 'v5-uf-head-acts' }, headActs, d),
      ], d),
      h('div', { class: 'v5-uf-list' }, rows, d),
    ], d)
  }

  function makeDeleteButton(d, file) {
    const btn = h('button', {
      type: 'button',
      class: 'v5-dg-del-btn',
      dataset: { deletePersonalFileId: file.id },
      'aria-label': `删除 ${file.filename || '文件'}`,
      on: {
        click: (e) => {
          e.stopPropagation?.()
          onOpenConfirmPopover?.({
            anchorEl: btn,
            title: '移出个人资料空间？',
            description: `仅删除「${file.filename || '该文件'}」原件副本；已引用到工程仓库的快照与溯源记录不受影响。`,
            confirmLabel: '确认删除',
            cancelLabel: '取消',
            tone: 'danger',
            align: 'right',
            onConfirm: () => handleDeletePersonalFile(file),
          })
        },
      },
    }, [createTrashMiniSvg(d), h('span', { text: '删除' }, [], d)], d)
    return btn
  }

  function renderPersonalSpace(targetEl = viewportMountEl) {
    const d = getDoc()
    if (!d || !targetEl) return
    clearEl(targetEl)
    if (dragVeilActive) {
      renderDropVeil(targetEl)
      return
    }

    const rawQuery = String(state.railSearchQuery || '').trim()
    const filtered = filterPersonalSpaceData(rawQuery)
    const uploadErrors = Array.isArray(state.personalSpaceUploadErrors) ? state.personalSpaceUploadErrors : []

    if (filtered.totalCount === 0 && uploadErrors.length === 0 && !rawQuery) {
      renderEmptyWorkspace(targetEl)
      return
    }

    const metaParts = [`${filtered.totalCount} 份原始资料`]
    if (state.personalSpaceTotalBytes > 0) metaParts.push(formatBytes(state.personalSpaceTotalBytes))
    if (uploadErrors.length > 0) metaParts.push(`${uploadErrors.length} 份待处理`)
    metaParts.push(rawQuery ? `当前命中 ${filtered.matchedCount} 项` : '跨项目通用')

    const memoChildren = [
      h('div', { class: 'v5-pool-head-row' }, [
        h('h1', { class: 'v5-memo-h1', text: '个人资料空间' }, [], d),
        h('button', {
          id: 'v5-btn-personal-add-more',
          type: 'button',
          class: 'v5-whisper-act',
          text: uploadingInProgress ? '正在导入…' : '+ 拖入更多原件',
          on: { click: () => triggerFilePicker({ directory: false }) },
        }, [], d),
      ], d),
      h('p', { class: 'v5-memo-meta', text: metaParts.join(' · ') }, [], d),
    ]

    if (rawQuery) {
      memoChildren.push(h('div', { class: 'v5-search-chip-row' }, [
        h('span', { class: 'v5-search-filter-pill' }, [
          h('span', { text: `检索：${rawQuery}` }, [], d),
          h('button', { type: 'button', class: 'v5-search-filter-x', 'aria-label': '清空关键词', text: '×', on: { click: () => onSearchChange?.('') } }, [], d),
        ], d),
      ], d))
    }

    const faultStrip = renderUploadFaultStrip(d)
    if (faultStrip) memoChildren.push(faultStrip)

    if (rawQuery && filtered.matchedCount === 0) {
      memoChildren.push(h('div', { id: 'v5-empty-search-canvas', class: 'v5-empty-search-canvas' }, [
        createSearchSvg('v5-es-glyph', d),
        h('h2', { class: 'v5-es-title', text: `没有匹配「${rawQuery}」的原件` }, [], d),
        h('p', {
          class: 'v5-es-sub',
          text: `个人空间当前收录 ${filtered.totalCount} 份原件，均未包含该关键词。可以尝试更简短的词根、切换到工程仓库检索，或直接拖入新文件。`,
        }, [], d),
        h('div', { class: 'v5-es-actions' }, [
          h('button', { type: 'button', class: 'v5-es-link', text: '清空关键词', on: { click: () => onSearchChange?.('') } }, [], d),
          h('span', { class: 'v5-es-dot', 'aria-hidden': 'true', text: '·' }, [], d),
          h('button', { type: 'button', class: 'v5-es-link', text: '在工程仓库中检索 →', on: { click: () => onSwitchSpace?.('repo') } }, [], d),
          h('span', { class: 'v5-es-dot', 'aria-hidden': 'true', text: '·' }, [], d),
          h('button', { type: 'button', class: 'v5-es-link is-muted', text: '拖入相关原件', on: { click: () => triggerFilePicker({ directory: false }) } }, [], d),
        ], d),
      ], d))
    } else {
      const visibleGroups = activeFolderFilter
        ? filtered.groups.filter((g) => g.folder === activeFolderFilter)
        : filtered.groups
      const visibleLoose = activeFolderFilter ? [] : filtered.looseFiles
      const rowEls = []

      for (const grp of visibleGroups) {
        const files = Array.isArray(grp.files) ? [...grp.files].sort(compareFilesLatestFirst) : []
        const showAllGrp = expandedMemoGroups.has(grp.folder)
        const visibleFiles = showAllGrp ? files : files.slice(0, PERSONAL_MEMO_FILE_PAGE_LIMIT)
        const fileItemEls = visibleFiles.map((file) => h('div', { class: 'v5-dg-file-item', dataset: { fileId: file.id } }, [
          h('button', { type: 'button', class: 'v5-dg-file-link', text: file.filename || file.path || file.id, on: { click: () => onSelectFile?.(file, 'personal') } }, [], d),
          h('div', { class: 'v5-dg-right' }, [
            file.bytes ? h('span', { class: 'v5-dg-meta', text: formatBytes(file.bytes) }, [], d) : null,
            makeDeleteButton(d, file),
          ], d),
        ], d))
        if (!showAllGrp && files.length > PERSONAL_MEMO_FILE_PAGE_LIMIT) {
          const remain = files.length - PERSONAL_MEMO_FILE_PAGE_LIMIT
          fileItemEls.push(h('button', {
            type: 'button',
            class: 'v5-tree-more-btn',
            text: `+ 显示其余 ${remain} 份原件`,
            on: {
              click: () => {
                expandedMemoGroups.add(grp.folder)
                renderPersonalSpace(targetEl)
              },
            },
          }, [], d))
        }
        rowEls.push(h('div', { class: 'v5-drop-group-row', dataset: { folderGroup: grp.folder } }, [
          h('div', { class: 'v5-dg-top' }, [
            h('span', { class: 'v5-dg-name', text: `${grp.folder}/` }, [], d),
            h('div', { class: 'v5-dg-right' }, [
              h('span', {
                class: 'v5-dg-meta',
                text: [`${grp.fileCount || files.length} 份`, grp.totalBytes ? formatBytes(grp.totalBytes) : '', formatRelativeTimeZh(grp.latestAt)].filter(Boolean).join(' · '),
              }, [], d),
            ], d),
          ], d),
          h('div', { class: 'v5-dg-files' }, fileItemEls, d),
        ], d))
      }

      const sortedLoose = [...visibleLoose].sort(compareFilesLatestFirst)
      const shownLoose = expandedLooseFiles ? sortedLoose : sortedLoose.slice(0, PERSONAL_MEMO_FILE_PAGE_LIMIT)
      for (const file of shownLoose) {
        rowEls.push(h('div', { class: 'v5-drop-group-row', dataset: { fileId: file.id } }, [
          h('div', { class: 'v5-dg-top' }, [
            h('button', { type: 'button', class: 'v5-dg-name-btn', text: file.filename || file.path || file.id, on: { click: () => onSelectFile?.(file, 'personal') } }, [], d),
            h('div', { class: 'v5-dg-right' }, [
              h('span', { class: 'v5-dg-meta', text: [file.bytes ? formatBytes(file.bytes) : '', formatRelativeTimeZh(file.updatedAt || file.createdAt)].filter(Boolean).join(' · ') }, [], d),
              makeDeleteButton(d, file),
            ], d),
          ], d),
          file.description ? h('p', { class: 'v5-dg-desc', text: file.description }, [], d) : null,
        ], d))
      }
      if (!expandedLooseFiles && visibleLoose.length > PERSONAL_MEMO_FILE_PAGE_LIMIT) {
        const remainLoose = visibleLoose.length - PERSONAL_MEMO_FILE_PAGE_LIMIT
        rowEls.push(h('button', {
          type: 'button',
          class: 'v5-tree-more-btn',
          text: `+ 显示其余 ${remainLoose} 份未分组原件`,
          on: {
            click: () => {
              expandedLooseFiles = true
              renderPersonalSpace(targetEl)
            },
          },
        }, [], d))
      }

      if (rowEls.length > 0) memoChildren.push(h('div', { class: 'v5-drop-groups' }, rowEls, d))
      memoChildren.push(h('p', { class: 'v5-pool-footnote', text: '原始资料长驻个人空间；向右侧交代项目目标时，Agent 会自动按需引用并建立独立工程仓库。' }, [], d))
    }

    targetEl.appendChild(h('div', { class: 'v5-editorial-desk' }, [
      h('article', { id: 'v5-personal-space-memo', class: 'v5-porcelain-memo' }, memoChildren, d),
    ], d))
  }

  // ---- Global Solid #F5F3FA Drag-and-Drop Veil ----
  const hasFileTransfer = (e) => Boolean(e?.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files'))
  const isDropTargetingRightComposer = (target) =>
    Boolean(target?.closest?.('#composer-dock') || target?.closest?.('#v5-c3-composer-mount') || target?.closest?.('.v5-c3-pill'))
  const isDropTargetingActiveRepoRail = (target) =>
    state.activeSpace === 'repo' &&
    Boolean(getPreviewProjectId()) &&
    Boolean(target?.closest?.('#v5-shell-rail-host') || target?.closest?.('#v5-space-rail'))

  function clearDragVeil() {
    if (!dragVeilActive && dragDepth === 0) return
    dragDepth = 0
    dragVeilActive = false
    draggedHintCount = 0
    setC3DragHint(false)
    onDataChanged?.()
  }

  function handleDragEnter(e) {
    if (isDropTargetingRightComposer(e.target) || isDropTargetingActiveRepoRail(e.target)) {
      clearDragVeil()
      return
    }
    if (state.layer !== 'workroom' || !hasFileTransfer(e)) return
    e.preventDefault?.()
    dragDepth += 1
    draggedHintCount = Number(e.dataTransfer?.items?.length || e.dataTransfer?.files?.length || 0)
    if (!dragVeilActive) {
      dragVeilActive = true
      setC3DragHint(true)
      onDataChanged?.()
    }
  }

  function handleDragOver(e) {
    if (isDropTargetingRightComposer(e.target) || isDropTargetingActiveRepoRail(e.target)) {
      clearDragVeil()
      return
    }
    if (!dragVeilActive) return
    e.preventDefault?.()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
  }

  function handleCaptureDragOrDrop(e) {
    if (!dragVeilActive) return
    if (isDropTargetingActiveRepoRail(e.target) || isDropTargetingRightComposer(e.target)) {
      clearDragVeil()
    }
  }

  function handleDragLeave(e) {
    if (!dragVeilActive) return
    dragDepth = Math.max(0, dragDepth - 1)
    if (dragDepth === 0 || e.relatedTarget === null) {
      clearDragVeil()
    }
  }

  async function handleDrop(e) {
    if (!dragVeilActive) return
    dragDepth = 0
    dragVeilActive = false
    draggedHintCount = 0
    setC3DragHint(false)
    if (isDropTargetingRightComposer(e.target) || isDropTargetingActiveRepoRail(e.target)) {
      onDataChanged?.()
      return
    }
    e.preventDefault?.()
    e.stopPropagation?.()
    try {
      const extracted = await extractFilesFromDataTransfer(e.dataTransfer)
      const files = Array.isArray(extracted?.files) ? extracted.files : Array.from(e.dataTransfer?.files || [])
      if (files.length > 0) {
        onSwitchSpace?.('personal', { skipFetch: true })
        await uploadFiles(files)
      } else {
        onDataChanged?.()
      }
    } catch {
      onDataChanged?.()
    }
  }

  function bindDropVeil() {
    const w = getWin()
    w?.addEventListener?.('dragenter', handleDragEnter)
    w?.addEventListener?.('dragover', handleCaptureDragOrDrop, true)
    w?.addEventListener?.('dragover', handleDragOver)
    w?.addEventListener?.('dragleave', handleDragLeave)
    w?.addEventListener?.('drop', handleCaptureDragOrDrop, true)
    w?.addEventListener?.('drop', handleDrop)
    w?.addEventListener?.('dragend', clearDragVeil)
  }

  function unbindDropVeil() {
    const w = getWin()
    w?.removeEventListener?.('dragenter', handleDragEnter)
    w?.removeEventListener?.('dragover', handleCaptureDragOrDrop, true)
    w?.removeEventListener?.('dragover', handleDragOver)
    w?.removeEventListener?.('dragleave', handleDragLeave)
    w?.removeEventListener?.('drop', handleCaptureDragOrDrop, true)
    w?.removeEventListener?.('drop', handleDrop)
    w?.removeEventListener?.('dragend', clearDragVeil)
    if (resolvedTimer) clearTimeout(resolvedTimer)
    setC3DragHint(false)
  }

  return {
    bindDropVeil,
    unbindDropVeil,
    refreshPersonalSpaceFromApi,
    uploadFiles,
    retryUploadError,
    removeUploadError,
    triggerFilePicker,
    renderEmptyWorkspace,
    renderPersonalSpace,
    renderDropVeil,
    setActiveFolderFilter: (folder) => { activeFolderFilter = folder || null },
    isDragVeilActive: () => dragVeilActive,
    setDragVeilForTest: (active, count = 0) => {
      dragVeilActive = Boolean(active)
      draggedHintCount = count
      setC3DragHint(dragVeilActive)
      onDataChanged?.()
    },
    destroy: () => unbindDropVeil(),
  }
}

export function renderPersonalRailListBody(
  d,
  {
    rawQuery = '',
    activePersonalFolder = null,
    personalFolderToggleState = new Map(),
    expandedOverflowFolders = new Set(),
    leafPageLimit = 250,
    formatTooltipPath = (p, fb) => p || fb || '',
    subtreeContainsFile = () => false,
    renderZeroMatchRail = null,
    onFocusUploadErrors = null,
    onTriggerPersonalUpload = null,
    onSelectPersonalFolder = null,
    onSelectFile = null,
    onRedraw = null,
  } = {},
) {
  const q = normalizeSearchQuery(rawQuery)
  const filtered = filterPersonalSpaceData(q)
  const uploadErrors = Array.isArray(state.personalSpaceUploadErrors) ? state.personalSpaceUploadErrors : []
  const children = []

  if (uploadErrors.length > 0) {
    children.push(h('button', { id: 'v5-rail-fail-cue', type: 'button', class: 'v5-rail-fail-cue', on: { click: () => onFocusUploadErrors?.() } }, [
      h('span', { class: 'v5-rail-fail-l' }, [h('span', { class: 'v5-rail-fail-x', 'aria-hidden': 'true', text: '✕' }, [], d), h('span', { text: `${uploadErrors.length} 份上传未完成` }, [], d)], d),
      h('span', { class: 'v5-rail-fail-act', text: '处理' }, [], d),
    ], d))
  }
  if (filtered.totalCount === 0) {
    children.push(
      h('div', { class: 'v5-rail-empty-caption', text: '个人资料空间尚无原件。随时把散乱文件、扫描件或公司通用资料拖入右侧画布，跨项目共享复用。' }, [], d),
      h('button', { id: 'v5-rail-upload-personal-btn', type: 'button', class: 'v5-rail-empty-hint', text: '选取原件放入个人空间 →', on: { click: () => onTriggerPersonalUpload?.() } }, [], d),
    )
    return children
  }
  if (q && filtered.matchedCount === 0) {
    if (renderZeroMatchRail) children.push(renderZeroMatchRail(d, rawQuery, true))
    return children
  }

  const activePersonalFileId = state.activePreviewFile?.space === 'personal' ? state.activePreviewFile?.id || null : null
  const listItems = [h('button', {
    type: 'button', class: `v5-personal-mini-item${activePersonalFolder === null ? ' is-top' : ''}`,
    on: { click: () => { onSelectPersonalFolder?.(null, true) } },
  }, [h('span', { class: 'v5-personal-mini-name', text: '全部原始资料' }, [], d), h('span', { class: 'v5-personal-mini-cnt', text: String(filtered.matchedCount) }, [], d)], d)]

  const personalTreeRoots = buildPersonalFolderTreeNodes(filtered.groups)
  const isPersonalFolderExpanded = (folderNode, depth = 0) => {
    if (q) return true
    if (personalFolderToggleState.has(folderNode.path)) return Boolean(personalFolderToggleState.get(folderNode.path))
    if (depth === 0 && activePersonalFolder && folderNode.folderKey === activePersonalFolder) return true
    return Boolean(activePersonalFileId && subtreeContainsFile(folderNode, activePersonalFileId))
  }

  const renderPersonalLeaf = (file, depth = 0, parentPath = '') => {
    const displayName = file.filename || String(file.path || '').split('/').pop() || file.id
    const fileTooltip = formatTooltipPath(file.path || (parentPath ? `${parentPath}/${displayName}` : displayName), displayName)
    const updatedIso = file.updatedAt || file.createdAt || ''
    const updatedLabel = updatedIso ? formatRelativeTimeZh(updatedIso) : ''
    const fileTitle = updatedLabel ? `${fileTooltip} · 更新于 ${updatedLabel}` : fileTooltip
    const isFileActive = Boolean(activePersonalFileId && activePersonalFileId === file.id)
    return h('button', {
      type: 'button', role: 'treeitem', class: `v5-tree-item-btn v5-tree-leaf-btn v5-tree-sub-file${isFileActive ? ' is-active' : ''}`,
      dataset: { personalFileId: file.id, fileId: file.id, ...(depth ? { depth: String(depth) } : {}), fullTooltip: fileTooltip, ...(updatedIso ? { updatedAt: updatedIso, updatedLabel } : {}) }, title: fileTitle,
      on: { click: (e) => { e.stopPropagation?.(); onSelectFile?.(file, 'personal') } },
    }, [h('span', { class: 'v5-tree-item-l' }, [createTreeFileSvg(displayName, d), h('span', { class: 'v5-tree-fname', text: displayName }, [], d)], d)], d)
  }

  const renderPersonalFolderBranch = (folderNode, depth = 0) => {
    const isExpanded = isPersonalFolderExpanded(folderNode, depth)
    const isSelected = depth === 0 && activePersonalFolder === folderNode.folderKey
    const folderTooltip = formatTooltipPath(folderNode.path, folderNode.name)
    const personalOverflowKey = `personal::${folderNode.path}`

    const folderBtn = h('button', {
      type: 'button',
      class: `v5-tree-item-btn v5-tree-folder-btn${depth > 0 ? ' is-subfolder' : ''}${isExpanded ? ' is-expanded' : ''}${isSelected ? ' is-selected' : ''}`,
      'aria-expanded': String(isExpanded),
      dataset: { ...(depth === 0 ? { personalFolder: folderNode.folderKey } : {}), folder: folderNode.path, folderName: folderNode.name, depth: String(depth), fullTooltip: folderTooltip },
      title: folderTooltip,
      on: {
        click: (e) => {
          e.stopPropagation?.()
          const nextExpanded = !isExpanded
          personalFolderToggleState.set(folderNode.path, nextExpanded)
          if (depth === 0) onSelectPersonalFolder?.(nextExpanded ? folderNode.folderKey : null, true)
          else onRedraw?.()
        },
      },
    }, [
      h('span', { class: 'v5-tree-item-l' }, [h('span', { class: `v5-tree-caret${isExpanded ? ' is-open' : ''}`, 'aria-hidden': 'true' }, [createTreeChevronSvg(d)], d), createTreeFolderSvg(isExpanded, d), h('span', { class: 'v5-tree-fname v5-tree-folder-name', text: folderNode.name }, [], d)], d),
      h('span', { class: 'v5-tree-fnum', text: String(folderNode.totalFileCount) }, [], d),
    ], d)

    const branchChildren = [folderBtn]
    if (isExpanded && ((folderNode.folders?.length || 0) > 0 || (folderNode.files?.length || 0) > 0)) {
      const nestedEls = (folderNode.folders || []).map((sub) => renderPersonalFolderBranch(sub, depth + 1))
      const files = folderNode.files || []
      const showAll = expandedOverflowFolders.has(personalOverflowKey)
      for (const file of showAll ? files : files.slice(0, leafPageLimit)) nestedEls.push(renderPersonalLeaf(file, depth + 1, folderNode.path))
      if (!showAll && files.length > leafPageLimit) {
        nestedEls.push(h('button', {
          type: 'button', class: 'v5-tree-more-btn', text: `+ 显示其余 ${files.length - leafPageLimit} 份文件`,
          on: { click: (e) => { e.stopPropagation?.(); expandedOverflowFolders.add(personalOverflowKey); onRedraw?.() } },
        }, [], d))
      }
      branchChildren.push(h('div', { class: 'v5-tree-children', role: 'group', dataset: { folderChildren: folderNode.path, depth: String(depth + 1) } }, nestedEls, d))
    }
    return h('div', { class: `v5-tree-branch${isExpanded ? ' is-expanded' : ''}`, role: 'treeitem', 'aria-expanded': String(isExpanded), dataset: { folderBranch: folderNode.path, depth: String(depth) } }, branchChildren, d)
  }

  if (personalTreeRoots.length > 0) {
    listItems.push(h('div', { class: 'v5-personal-tree', role: 'tree', 'aria-label': '个人空间目录树' }, personalTreeRoots.map((rootNode) => renderPersonalFolderBranch(rootNode, 0)), d))
  }
  if (filtered.looseFiles.length > 0) {
    const sortedLoose = [...filtered.looseFiles].sort(compareFilesLatestFirst)
    listItems.push(h('div', { class: 'v5-personal-loose-section' }, sortedLoose.map((file) => renderPersonalLeaf(file)), d))
  }
  children.push(h('div', { class: 'v5-personal-mini-list' }, listItems, d))
  return children
}
