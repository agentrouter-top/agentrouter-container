// Personal Material Space Memo DOM renderer, Upload Fault Strip & 1-Click Quick-Mount helpers.
// Pure createElement/textContent DOM builders via `h()` — zero raw HTML injection, zero blocking dialogs.

import { formatBytes } from '../../modules/state.js'
import {
  createSearchSvg,
  createTrashMiniSvg,
  formatRelativeTimeZh,
  h,
} from './dom-utils.js'
import { compareFilesLatestFirst } from './tree-taxonomy.js'

export const PERSONAL_MEMO_FILE_PAGE_LIMIT = 150

export function normalizePersonalFolderPath(raw) {
  return String(raw || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim()
}

export function makePersonalMountKey({ targetType, sourceFileId, sourceFolderPath }) {
  if (targetType === 'folder') {
    return `personal_space|folder|${normalizePersonalFolderPath(sourceFolderPath)}`
  }
  return `personal_space|file|${String(sourceFileId || '').trim()}`
}

export function buildMountedPersonalRefKeySet(externalRefs = []) {
  const keys = new Set()
  for (const ref of Array.isArray(externalRefs) ? externalRefs : []) {
    if (!ref || ref.sourceKind !== 'personal_space') continue
    if (ref.targetType === 'folder') {
      const folder = normalizePersonalFolderPath(ref.sourceFolderPath || ref.sourcePath)
      if (folder) keys.add(makePersonalMountKey({ targetType: 'folder', sourceFolderPath: folder }))
    } else if (ref.sourceFileId) {
      keys.add(makePersonalMountKey({ targetType: 'file', sourceFileId: ref.sourceFileId }))
    }
  }
  return keys
}

export function renderUploadFaultStrip(d, {
  uploadErrors = [],
  resolvedBannerVisible = false,
  lastBatchTotal = 0,
  lastBatchSucceeded = 0,
  uploadingInProgress = false,
  onRetryAll,
  onDismissAll,
  onRetryOne,
  onRemoveOne,
}) {
  if (uploadErrors.length === 0) {
    if (!resolvedBannerVisible) return null
    return h('div', { id: 'v5-upload-fault-strip', class: 'v5-upload-fault-strip is-resolved', role: 'status' }, [
      h('div', { class: 'v5-uf-head' }, [
        h('span', { class: 'v5-uf-summary', text: '✓ 上传异常项已全部处理完成' }, [], d),
        h('button', { type: 'button', class: 'v5-uf-dismiss', text: '收起', on: { click: () => onDismissAll?.() } }, [], d),
      ], d),
    ], d)
  }

  const retryableCount = uploadErrors.filter((e) => e && e.retryable !== false && e.file).length
  const totalForBanner = Math.max(lastBatchTotal, lastBatchSucceeded + uploadErrors.length)
  const headActs = []
  if (retryableCount > 0) {
    headActs.push(h('button', {
      id: 'v5-btn-upload-retry-all', type: 'button', class: 'v5-uf-retry-all',
      disabled: uploadingInProgress, text: uploadingInProgress ? '正在重试…' : '全部重试',
      on: { click: () => void onRetryAll?.() },
    }, [], d))
  }
  headActs.push(h('button', {
    id: 'v5-btn-upload-dismiss-all', type: 'button', class: 'v5-uf-dismiss', text: '忽略',
    on: { click: () => onDismissAll?.() },
  }, [], d))

  const rows = uploadErrors.map((errItem) => {
    const canRetry = errItem.retryable !== false && Boolean(errItem.file)
    const reasonText = errItem.code === 'file_too_large'
      ? '超过单文件上限 (50 MB)'
      : errItem.reason || errItem.message || errItem.error?.message || '网络中断'
    const actionBtn = canRetry
      ? h('button', { type: 'button', class: 'v5-uf-link', disabled: uploadingInProgress, text: '重试', on: { click: () => void onRetryOne?.(errItem.id) } }, [], d)
      : h('button', { type: 'button', class: 'v5-uf-link is-muted', text: '移除', on: { click: () => onRemoveOne?.(errItem.id) } }, [], d)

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
        h('span', { text: `${totalForBanner} 份中 ${lastBatchSucceeded} 份已入库 · ${uploadErrors.length} 份失败` }, [], d),
      ], d),
      h('div', { class: 'v5-uf-head-acts' }, headActs, d),
    ], d),
    h('div', { class: 'v5-uf-list' }, rows, d),
  ], d)
}

function buildQuickMountControl(d, { activeProjectId, mountKey, mountedKeySet, mountingKeySet, kind, refAttr, label, onMount }) {
  if (!activeProjectId) return null
  if (mountedKeySet.has(mountKey)) {
    return h('span', {
      class: 'v5-tree-old-pill',
      'aria-disabled': 'true',
      title: `「${label}」已只读引用至当前工程`,
      dataset: { testid: `ps-mounted-pill-${kind}`, ...refAttr },
      text: '已引用',
    }, [], d)
  }
  const busy = mountingKeySet.has(mountKey)
  return h('button', {
    type: 'button',
    class: 'v5-whisper-act',
    disabled: busy,
    title: `将「${label}」以只读方式引用至当前工程`,
    'aria-label': `引用 ${label} 到当前工程`,
    dataset: { testid: `ps-quick-mount-${kind}`, ...refAttr },
    text: busy ? '引用中…' : '引用到当前工程',
    on: {
      click: (e) => {
        e?.stopPropagation?.()
        if (!busy) void onMount?.()
      },
    },
  }, [], d)
}

function buildDeleteButton(d, file, { onOpenConfirmPopover, onDeleteFile }) {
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
          onConfirm: () => onDeleteFile?.(file),
        })
      },
    },
  }, [createTrashMiniSvg(d), h('span', { text: '删除' }, [], d)], d)
  return btn
}

export function buildPersonalMemoChildren(d, {
  rawQuery,
  filtered,
  totalBytes,
  uploadErrors,
  faultStrip,
  activeFolderFilter,
  activeProjectId,
  mountedKeySet,
  mountingKeySet,
  expandedMemoGroups,
  expandedLooseFiles,
  uploadingInProgress,
  onSearchChange,
  onSwitchSpace,
  onTriggerFilePicker,
  onSelectFile,
  onQuickMountFile,
  onQuickMountFolder,
  onOpenConfirmPopover,
  onDeleteFile,
  onExpandMemoGroup,
  onExpandLooseFiles,
}) {
  const metaParts = [`${filtered.totalCount} 份原始资料`]
  if (totalBytes > 0) metaParts.push(formatBytes(totalBytes))
  if (uploadErrors.length > 0) metaParts.push(`${uploadErrors.length} 份待处理`)
  metaParts.push(rawQuery ? `当前命中 ${filtered.matchedCount} 项` : '跨项目通用')

  const memoChildren = [
    h('div', { class: 'v5-pool-head-row' }, [
      h('h1', { class: 'v5-memo-h1', text: '个人资料空间' }, [], d),
      h('button', {
        id: 'v5-btn-personal-add-more', type: 'button', class: 'v5-whisper-act',
        text: uploadingInProgress ? '正在导入…' : '+ 拖入更多原件',
        on: { click: () => onTriggerFilePicker?.({ directory: false }) },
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
  if (faultStrip) memoChildren.push(faultStrip)

  if (rawQuery && filtered.matchedCount === 0) {
    memoChildren.push(h('div', { id: 'v5-empty-search-canvas', class: 'v5-empty-search-canvas' }, [
      createSearchSvg('v5-es-glyph', d),
      h('h2', { class: 'v5-es-title', text: `没有匹配「${rawQuery}」的原件` }, [], d),
      h('p', { class: 'v5-es-sub', text: `个人空间当前收录 ${filtered.totalCount} 份原件，均未包含该关键词。可以尝试更简短的词根、切换到工程仓库检索，或直接拖入新文件。` }, [], d),
      h('div', { class: 'v5-es-actions' }, [
        h('button', { type: 'button', class: 'v5-es-link', text: '清空关键词', on: { click: () => onSearchChange?.('') } }, [], d),
        h('span', { class: 'v5-es-dot', 'aria-hidden': 'true', text: '·' }, [], d),
        h('button', { type: 'button', class: 'v5-es-link', text: '在工程仓库中检索 →', on: { click: () => onSwitchSpace?.('repo') } }, [], d),
        h('span', { class: 'v5-es-dot', 'aria-hidden': 'true', text: '·' }, [], d),
        h('button', { type: 'button', class: 'v5-es-link is-muted', text: '拖入相关原件', on: { click: () => onTriggerFilePicker?.({ directory: false }) } }, [], d),
      ], d),
    ], d))
    return memoChildren
  }

  const visibleGroups = activeFolderFilter
    ? filtered.groups.filter((g) => g.folder === activeFolderFilter)
    : filtered.groups
  const visibleLoose = activeFolderFilter ? [] : filtered.looseFiles
  const rowEls = []

  for (const grp of visibleGroups) {
    const files = Array.isArray(grp.files) ? [...grp.files].sort(compareFilesLatestFirst) : []
    const showAllGrp = expandedMemoGroups.has(grp.folder)
    const visibleFiles = showAllGrp ? files : files.slice(0, PERSONAL_MEMO_FILE_PAGE_LIMIT)
    const fileItemEls = visibleFiles.map((file) => {
      const fKey = makePersonalMountKey({ targetType: 'file', sourceFileId: file.id })
      return h('div', { class: 'v5-dg-file-item', dataset: { fileId: file.id } }, [
        h('button', { type: 'button', class: 'v5-dg-file-link', text: file.filename || file.path || file.id, on: { click: () => onSelectFile?.(file, 'personal') } }, [], d),
        h('div', { class: 'v5-dg-right' }, [
          file.bytes ? h('span', { class: 'v5-dg-meta', text: formatBytes(file.bytes) }, [], d) : null,
          buildQuickMountControl(d, {
            activeProjectId, mountKey: fKey, mountedKeySet, mountingKeySet,
            kind: 'file', refAttr: { mountFileId: file.id }, label: file.filename || file.path || file.id,
            onMount: () => onQuickMountFile?.(file),
          }),
          buildDeleteButton(d, file, { onOpenConfirmPopover, onDeleteFile }),
        ], d),
      ], d)
    })
    if (!showAllGrp && files.length > PERSONAL_MEMO_FILE_PAGE_LIMIT) {
      fileItemEls.push(h('button', {
        type: 'button', class: 'v5-tree-more-btn', text: `+ 显示其余 ${files.length - PERSONAL_MEMO_FILE_PAGE_LIMIT} 份原件`,
        on: { click: () => onExpandMemoGroup?.(grp.folder) },
      }, [], d))
    }

    const folderNorm = normalizePersonalFolderPath(grp.folder)
    const grpKey = makePersonalMountKey({ targetType: 'folder', sourceFolderPath: folderNorm })
    rowEls.push(h('div', { class: 'v5-drop-group-row', dataset: { folderGroup: grp.folder } }, [
      h('div', { class: 'v5-dg-top' }, [
        h('span', { class: 'v5-dg-name', text: `${grp.folder}/` }, [], d),
        h('div', { class: 'v5-dg-right' }, [
          h('span', { class: 'v5-dg-meta', text: [`${grp.fileCount || files.length} 份`, grp.totalBytes ? formatBytes(grp.totalBytes) : '', formatRelativeTimeZh(grp.latestAt)].filter(Boolean).join(' · ') }, [], d),
          buildQuickMountControl(d, {
            activeProjectId, mountKey: grpKey, mountedKeySet, mountingKeySet,
            kind: 'folder', refAttr: { mountFolder: folderNorm }, label: `${folderNorm}/`,
            onMount: () => onQuickMountFolder?.(folderNorm),
          }),
        ], d),
      ], d),
      h('div', { class: 'v5-dg-files' }, fileItemEls, d),
    ], d))
  }

  const sortedLoose = [...visibleLoose].sort(compareFilesLatestFirst)
  const shownLoose = expandedLooseFiles ? sortedLoose : sortedLoose.slice(0, PERSONAL_MEMO_FILE_PAGE_LIMIT)
  for (const file of shownLoose) {
    const fKey = makePersonalMountKey({ targetType: 'file', sourceFileId: file.id })
    rowEls.push(h('div', { class: 'v5-drop-group-row', dataset: { fileId: file.id } }, [
      h('div', { class: 'v5-dg-top' }, [
        h('button', { type: 'button', class: 'v5-dg-name-btn', text: file.filename || file.path || file.id, on: { click: () => onSelectFile?.(file, 'personal') } }, [], d),
        h('div', { class: 'v5-dg-right' }, [
          h('span', { class: 'v5-dg-meta', text: [file.bytes ? formatBytes(file.bytes) : '', formatRelativeTimeZh(file.updatedAt || file.createdAt)].filter(Boolean).join(' · ') }, [], d),
          buildQuickMountControl(d, {
            activeProjectId, mountKey: fKey, mountedKeySet, mountingKeySet,
            kind: 'file', refAttr: { mountFileId: file.id }, label: file.filename || file.path || file.id,
            onMount: () => onQuickMountFile?.(file),
          }),
          buildDeleteButton(d, file, { onOpenConfirmPopover, onDeleteFile }),
        ], d),
      ], d),
      file.description ? h('p', { class: 'v5-dg-desc', text: file.description }, [], d) : null,
    ], d))
  }
  if (!expandedLooseFiles && visibleLoose.length > PERSONAL_MEMO_FILE_PAGE_LIMIT) {
    rowEls.push(h('button', {
      type: 'button', class: 'v5-tree-more-btn', text: `+ 显示其余 ${visibleLoose.length - PERSONAL_MEMO_FILE_PAGE_LIMIT} 份未分组原件`,
      on: { click: () => onExpandLooseFiles?.() },
    }, [], d))
  }

  if (rowEls.length > 0) memoChildren.push(h('div', { class: 'v5-drop-groups' }, rowEls, d))
  memoChildren.push(h('p', { class: 'v5-pool-footnote', text: '原始资料长驻个人空间；向右侧交代项目目标时，Agent 会自动按需引用并建立独立工程仓库。' }, [], d))
  return memoChildren
}
