// Left Rail Personal Space Tree & Mini-List renderer (`personal-space-rail-list.js`).
// Extracted cleanly from `personal-space-view.js`; pure createElement/textContent DOM builders only.

import { state } from '../../modules/state.js'
import {
  createTreeChevronSvg,
  createTreeFileSvg,
  createTreeFolderSvg,
  formatRelativeTimeZh,
  h,
} from './dom-utils.js'
import { buildPersonalFolderTreeNodes, filterPersonalSpaceData, normalizeSearchQuery } from './space-filter.js'
import { compareFilesLatestFirst } from './tree-taxonomy.js'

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
