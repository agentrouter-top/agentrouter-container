// Decoupled Dual-Space Left Rail (280px, 240px <=1340px, collapsible) & Whisper 38px Subbar.
// - 4-Bucket Lifecycle Taxonomy + Pinned README + T1 Inset Drop Highlight + D1 Zero-Mode Multi-Select
// - Full Inline Rename + Read-Only External Mounts + Footer Trash/Batch/U1 Bar (safe DOM builders only).

import { getPreviewFiles, getPreviewProject, getPreviewProjectId, state } from '../../modules/state.js'
import {
  clearEl, createArchiveMiniSvg, createSearchSvg, createSidebarToggleSvg,
  createTreeActionSvg, createTreeChevronSvg, createTreeFileSvg, createTreeFolderSvg,
  formatRelativeTimeZh, h, resolveDoc, resolveWin,
} from './dom-utils.js'
import { renderExternalRefsSection } from './external-refs-ui.js'
import { renderPersonalRailListBody } from './personal-space-view.js'
import {
  buildPersonalFolderTreeNodes, computeFilesFastSignature, filterPersonalSpaceData,
  filterRepoTreeNodes, getActiveEngineeringRepos, groupRepoFilesForTree,
  groupRepoFilesForTreeCached, normalizeSearchQuery, resolveRailQuotaU1Snapshot,
} from './space-filter.js'
import { createInlineRenameInput } from './tree-context-modals.js'
import { createTreeDndSelectionController } from './tree-dnd-selection.js'
import { computeLatestDeliverableState, createRailLatestBundleBar, isArchivedHistoryFolderName, resolveRepoLeafLatestFlags } from './latest-bundle-helper.js'
import { findAncestorFolderKeysForFile, flattenVisibleSelectableNodeKeys, highlightLocatedTreeLeaf, makeFileNodeKey } from './tree-taxonomy.js'

export {
  buildPersonalFolderTreeNodes, filterPersonalSpaceData, filterRepoTreeNodes,
  groupRepoFilesForTree, resolveRailQuotaU1Snapshot,
}

const TREE_LEAF_PAGE_LIMIT = 250

function formatTooltipPath(rawPath, fallbackName = '') {
  const clean = String(rawPath || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/^(?:inputs|deliverables|working)\//i, '').trim()
  const parts = clean.split('/').filter(Boolean)
  return parts.length > 0 ? parts.join(' / ') : String(fallbackName || '').trim()
}

function subtreeContainsFile(folderNode, targetFileId) {
  if (!targetFileId || !folderNode) return false
  if ((folderNode.files || []).some((f) => f && f.id === targetFileId)) return true
  return (folderNode.folders || []).some((sub) => subtreeContainsFile(sub, targetFileId))
}

export function createDualSpaceRailController({
  subbarMountEl = null, railMountEl = null, doc = null, win = null, treeCrud = null,
  onToggleRail = null, onSwitchSpace = null, onSelectRepo = null, onSelectLeftTab = null,
  onSelectFile = null, onSelectPersonalFolder = null, onArchiveRepo = null, onStartZeroFile = null,
  onTriggerPersonalUpload = null, onFocusUploadErrors = null, onSearchChange = null,
  onOpenConfirmPopover = null, onOpenPlans = null, onHoverPrefetch = null,
  onShowToast = null, fetchImpl = null,
} = {}) {
  const repoFolderToggleState = new Map()
  const personalFolderToggleState = new Map()
  const expandedOverflowFolders = new Set()
  let activePersonalFolder = null
  let railInteractRev = 0
  let downloadingLatestBundle = false
  let lastSubbarSig = ''
  let lastRailSig = ''
  let lastRenderedEditingKey = ''
  let activeItemEl = null
  let hoverTimer = null
  let hoverFileId = ''
  let hoverBound = false
  let lastRenderedBuckets = []
  let locatedTimer = null

  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win) || getDoc()?.defaultView || null

  function isNodeExpandedForRepo(repoId, folderNode, q, activeFileId) {
    if (q) return true
    const stateKey = `${repoId}::${folderNode.nodeKey}`
    if (repoFolderToggleState.has(stateKey)) return Boolean(repoFolderToggleState.get(stateKey))
    if (folderNode.isBucket) return Boolean(folderNode.defaultExpanded)
    if (isArchivedHistoryFolderName(folderNode.rawName || folderNode.name, folderNode.rawPath)) return Boolean(activeFileId && subtreeContainsFile(folderNode, activeFileId))
    if (folderNode.bucket === 'final' && folderNode.rawPath === '正式交付') return true
    if (activeFileId && subtreeContainsFile(folderNode, activeFileId)) return true
    return false
  }

  function setFolderKeyExpanded(nodeKey, expanded = true) {
    const pid = getPreviewProjectId()
    if (!pid || !nodeKey) return
    repoFolderToggleState.set(`${pid}::${nodeKey}`, Boolean(expanded))
    railInteractRev += 1
  }

  const dndSelection = createTreeDndSelectionController({
    doc, win,
    getRailEl: () => getDoc()?.getElementById?.('v5-space-rail') || railMountEl,
    getBuckets: () => lastRenderedBuckets,
    getVisibleSelectableKeys: () => {
      const pid = getPreviewProjectId() || ''
      const q = normalizeSearchQuery(state.railSearchQuery)
      const activeFileId = state.activePreviewFile?.id || state.activeCanvasFileId || null
      return flattenVisibleSelectableNodeKeys(lastRenderedBuckets, (node) => isNodeExpandedForRepo(pid, node, q, activeFileId))
    },
    isFolderKeyExpanded: (targetKey) => {
      const pid = getPreviewProjectId() || ''
      const q = normalizeSearchQuery(state.railSearchQuery)
      const activeFileId = state.activePreviewFile?.id || state.activeCanvasFileId || null
      const findNode = (nodes) => {
        for (const n of nodes || []) {
          if (n.nodeKey === targetKey) return n
          const hit = findNode(n.folders)
          if (hit) return hit
        }
        return null
      }
      const target = findNode(lastRenderedBuckets)
      return target ? isNodeExpandedForRepo(pid, target, q, activeFileId) : true
    },
    onSelectionChange: () => { railInteractRev += 1; renderRail({ force: true }) },
    onAutoExpandFolder: (targetKey) => { expandFolderBranchInPlace(targetKey); dndSelection.syncDragVisuals() },
    onDropInternalNodes: (payload) => treeCrud?.moveSelectedKeys?.(payload),
    onDropExternalFiles: (payload) => treeCrud?.uploadFilesToTarget?.(payload),
    onRequestSoftDelete: (keys) => treeCrud?.requestSoftDelete?.(keys),
  })
  dndSelection.bind()

  function openBillingModalFromRail() {
    if (typeof onOpenPlans === 'function') onOpenPlans({ source: 'rail-u1' })
    const w = getWin()
    if (!w?.dispatchEvent) return
    try {
      w.dispatchEvent(typeof CustomEvent === 'function'
        ? new CustomEvent('xuzhang:open-plans', { detail: { source: 'rail-u1' } })
        : { type: 'xuzhang:open-plans', detail: { source: 'rail-u1' } })
    } catch { /* non-fatal */ }
  }

  function renderSubbar({ force = false } = {}) {
    const d = getDoc()
    if (!d || !subbarMountEl) return
    const isPersonal = state.activeSpace === 'personal'
    const previewProj = getPreviewProject()
    const hasRepoActive = !isPersonal && Boolean(previewProj && previewProj.id)
    const isCollapsed = Boolean(state.railCollapsed)
    const swarmPosts = Number(state.swarmBoardState?.postCount || 0) || 0
    const verLabel = hasRepoActive
      ? (state.activeReadme?.projectId === previewProj.id && state.activeReadme?.version) || previewProj.latestVersion || 'v0.1'
      : ''
    const personalCount = Array.isArray(state.personalSpaceFiles) ? state.personalSpaceFiles.length : 0
    const errCount = Array.isArray(state.personalSpaceUploadErrors) ? state.personalSpaceUploadErrors.length : 0
    const nextSubbarSig = `${isPersonal ? 1 : 0}|${previewProj?.id || ''}|${isCollapsed ? 1 : 0}|${state.activeLeftTab || ''}|${swarmPosts}|${verLabel}|${isPersonal ? String(state.railSearchQuery || '') : ''}|${personalCount}|${errCount}`
    if (!force && nextSubbarSig === lastSubbarSig && subbarMountEl.childNodes?.length > 0) return
    lastSubbarSig = nextSubbarSig
    clearEl(subbarMountEl)

    const toggleBtn = h('button', {
      id: 'v5-btn-toggle-rail', type: 'button', class: `v5-tree-toggle${isCollapsed ? ' is-collapsed' : ''}`,
      'aria-expanded': String(!isCollapsed), on: { click: () => onToggleRail?.(!state.railCollapsed) },
    }, [createSidebarToggleSvg(d), h('span', { id: 'v5-rail-toggle-label', text: isCollapsed ? '展开导航栏' : '收起导航栏' }, [], d)], d)

    const spacePill = isCollapsed ? h('div', { id: 'v5-subbar-space-pill', class: 'v5-subbar-space-pill', role: 'tablist', 'aria-label': '工程仓库与个人空间切换' }, [
      h('button', { id: 'v5-subbar-space-repo', type: 'button', role: 'tab', class: `v5-subbar-sp-btn${!isPersonal ? ' is-active' : ''}`, 'aria-selected': String(!isPersonal), dataset: { spaceMode: 'repo' }, text: '工程仓库', on: { click: () => onSwitchSpace?.('repo') } }, [], d),
      h('span', { class: 'v5-subbar-sp-slash', 'aria-hidden': 'true', text: '/' }, [], d),
      h('button', { id: 'v5-subbar-space-personal', type: 'button', role: 'tab', class: `v5-subbar-sp-btn${isPersonal ? ' is-active' : ''}`, 'aria-selected': String(isPersonal), dataset: { spaceMode: 'personal' }, text: '个人空间', on: { click: () => onSwitchSpace?.('personal') } }, [], d),
    ], d) : null

    let viewSlot
    let rightSlotContent = []
    if (isPersonal) {
      viewSlot = h('span', { class: 'v5-ribbon-view-label', text: '个人资料空间' }, [], d)
      const q = normalizeSearchQuery(state.railSearchQuery)
      const filtered = filterPersonalSpaceData(q)
      const infoText = q ? `命中 ${filtered.matchedCount} / ${filtered.totalCount} 份` : errCount > 0 ? `${filtered.totalCount} 已入库 · ${errCount} 失败` : `${filtered.totalCount} 份原件 · 跨项目通用`
      rightSlotContent = [h('span', { text: infoText }, [], d)]
    } else if (!hasRepoActive) {
      viewSlot = h('span', { class: 'v5-ribbon-view-label', text: '个人工作台' }, [], d)
    } else {
      const tab = state.activeLeftTab || 'brief'
      const makeTabBtn = (key, label, countBadge = null) => h('button', {
        type: 'button', role: 'tab', class: `v5-canvas-tab${tab === key ? ' is-active' : ''}`,
        'aria-selected': String(tab === key), dataset: { leftTab: key }, on: { click: () => onSelectLeftTab?.(key) },
      }, [h('span', { text: label }, [], d), countBadge ? h('span', { class: 'v5-canvas-tab-cnt', text: String(countBadge) }, [], d) : null], d)
      viewSlot = h('div', { class: 'v5-canvas-tabs', role: 'tablist', 'aria-label': '工程画布视图' }, [
        makeTabBtn('brief', '项目简报'), makeTabBtn('doc', '主文档'), makeTabBtn('swarm', '专家白板', swarmPosts > 0 ? swarmPosts : null),
      ], d)
      rightSlotContent = [h('button', {
        id: 'v5-subbar-ver-chip', type: 'button', class: `v5-subbar-ver-chip${tab === 'versions' ? ' is-active' : ''}`,
        text: `${verLabel} · 版本记录`, on: { click: () => onSelectLeftTab?.('versions') },
      }, [], d)]
    }

    subbarMountEl.appendChild(h('div', { id: 'v5-left-subbar', class: 'v5-pane-ribbon' }, [
      h('div', { class: 'v5-canvas-ribbon-left' }, [toggleBtn, spacePill, h('span', { class: 'v5-rib-sep', 'aria-hidden': 'true' }, [], d), viewSlot], d),
      h('div', { class: 'v5-canvas-ribbon-right' }, rightSlotContent, d),
    ], d))
  }

  function renderZeroMatchRail(d, rawQuery, inPersonal) {
    return h('div', { class: 'v5-rail-empty-search', id: 'v5-rail-empty-search' }, [
      createSearchSvg('v5-rail-empty-ico', d),
      h('p', { class: 'v5-rail-empty-title', text: `未找到「${rawQuery}」` }, [], d),
      h('p', { class: 'v5-rail-empty-sub', text: inPersonal ? '当前在「个人空间」中检索' : '当前在「工程仓库」中检索' }, [], d),
      h('div', { class: 'v5-rail-empty-links' }, [
        h('button', { type: 'button', class: 'v5-rail-empty-link', text: inPersonal ? '在工程仓库中检索 →' : '在个人空间中检索 →', on: { click: () => onSwitchSpace?.(inPersonal ? 'repo' : 'personal') } }, [], d),
        h('button', { type: 'button', class: 'v5-rail-empty-link is-muted', text: '清空筛选条件', on: { click: () => onSearchChange?.('') } }, [], d),
      ], d),
    ], d)
  }

  function renderRepoFileLeaf(d, f, folderNode, depth, activeFileId, selectedSet, latestState = null, insideArchived = false) {
    const fileKey = makeFileNodeKey(f.id)
    const displayName = f.filename || String(f.path || '').split('/').pop() || f.id
    const fileTooltip = formatTooltipPath(f.path || `${folderNode.rawPath}/${displayName}`, displayName)
    const updatedIso = f.updatedAt || f.createdAt || ''
    const updatedLabel = updatedIso ? formatRelativeTimeZh(updatedIso) : ''
    const fileTitle = updatedLabel ? `${fileTooltip} · 更新于 ${updatedLabel}` : fileTooltip
    const isFileActive = (state.activeLeftTab === 'doc' || state.activeLeftTab === 'file') && activeFileId && activeFileId === f.id
    const isFileSelected = selectedSet.has(fileKey)
    const isFileRenaming = state.treeEditingNodeKey === fileKey
    const verNum = Number(f.versionNum || 1) || 1
    const { isLatestOfficial, isSupersededHistory } = resolveRepoLeafLatestFlags(f.id, latestState, insideArchived)

    const labelEl = isFileRenaming
      ? createInlineRenameInput({ doc: d, initialValue: displayName, isFile: true, testId: `rename-input-${f.id}`, onCommit: (val) => treeCrud?.commitNodeRename?.(fileKey, val), onCancel: () => treeCrud?.cancelInlineRename?.() })
      : h('span', { class: 'v5-tree-fname', text: displayName }, [], d)

    const moreBtn = treeCrud ? h('button', {
      type: 'button', class: 'v5-tree-row-more-btn', 'aria-label': `${displayName} 更多操作`, dataset: { testid: `more-file-${f.id}` },
      on: {
        click: (e) => {
          e.stopPropagation?.()
          const rect = e.currentTarget?.getBoundingClientRect?.() || { right: 260, bottom: 200 }
          treeCrud.openFileContextMenu(rect.right - 180, rect.bottom + 4, f, fileKey, { isSelected: isFileSelected, onToggleSelect: () => dndSelection.toggleSelectKey(fileKey) })
        },
      },
    }, [createTreeActionSvg('more', 13, d)], d) : null

    const tailNodes = [
      isLatestOfficial ? h('span', { class: 'v5-tree-latest-pill', dataset: { testid: `latest-badge-${f.id}` }, text: '最新定稿' }, [], d) : null,
      isSupersededHistory ? h('span', { class: 'v5-tree-old-pill', text: '旧版' }, [], d) : null,
      verNum >= 2 ? h('span', { class: 'v5-tree-ver-badge', dataset: { testid: `ver-badge-${f.id}` }, text: `v${verNum}` }, [], d) : null,
      moreBtn,
    ]
    return h('div', {
      role: 'treeitem', tabindex: '0', draggable: isFileRenaming ? undefined : 'true',
      class: `v5-tree-item-btn v5-tree-leaf-btn v5-tree-sub-file${isFileActive ? ' is-active' : ''}${isFileSelected ? ' is-multi-selected' : ''}${isLatestOfficial ? ' is-latest-official' : ''}${isSupersededHistory ? ' is-superseded-history' : ''}`,
      dataset: { fileId: f.id, nodeKey: fileKey, dropKey: folderNode.nodeKey, bucket: folderNode.bucket, depth: String(depth + 1), fullTooltip: fileTooltip, ...(updatedIso ? { updatedAt: updatedIso, updatedLabel } : {}), ...(isLatestOfficial ? { latestOfficial: 'true' } : {}), ...(isSupersededHistory ? { supersededHistory: 'true' } : {}) },
      title: isLatestOfficial ? `${fileTitle} · 最新定稿` : isSupersededHistory ? `${fileTitle} · 历史版本` : fileTitle,
      on: {
        mousedown: (e) => { if (!isFileRenaming && e.shiftKey) e.preventDefault?.() },
        dragstart: (e) => { if (isFileRenaming) { e.preventDefault?.(); return } dndSelection.startInternalDrag(fileKey, displayName, e) },
        dragend: () => dndSelection.resetDragState(),
        click: (e) => { e.stopPropagation?.(); if (!isFileRenaming) dndSelection.handleRowClick(fileKey, e, () => onSelectFile?.(f, 'repo')) },
        dblclick: (e) => { if (!treeCrud) return; e.stopPropagation?.(); treeCrud.startInlineRename(fileKey) },
        contextmenu: (e) => { if (!treeCrud) return; e.preventDefault?.(); e.stopPropagation?.(); treeCrud.openFileContextMenu(e.clientX || 120, e.clientY || 120, f, fileKey, { isSelected: isFileSelected, onToggleSelect: () => dndSelection.toggleSelectKey(fileKey) }) },
      },
    }, [h('span', { class: 'v5-tree-item-l' }, [createTreeFileSvg(displayName, d), labelEl], d), h('span', { class: 'v5-tree-tail' }, tailNodes, d)], d)
  }

  function buildRepoFolderChildrenEl(d, repoId, folderNode, depth, q, activeFileId, selectedSet, latestState = null, insideArchived = false) {
    const stateKey = `${repoId}::${folderNode.nodeKey}`
    const nestedEls = (folderNode.folders || []).map((sub) => renderRepoFolderBranch(d, repoId, sub, depth + 1, q, activeFileId, selectedSet, latestState, insideArchived))
    const files = folderNode.files || []
    const showAll = expandedOverflowFolders.has(stateKey)
    for (const f of showAll ? files : files.slice(0, TREE_LEAF_PAGE_LIMIT)) nestedEls.push(renderRepoFileLeaf(d, f, folderNode, depth, activeFileId, selectedSet, latestState, insideArchived))
    if (!showAll && files.length > TREE_LEAF_PAGE_LIMIT) {
      nestedEls.push(h('button', {
        type: 'button', class: 'v5-tree-more-btn', text: `+ 显示其余 ${files.length - TREE_LEAF_PAGE_LIMIT} 份文件`,
        on: { click: (e) => { e.stopPropagation?.(); expandedOverflowFolders.add(stateKey); railInteractRev += 1; renderRail({ force: true }) } },
      }, [], d))
    }
    return nestedEls.length > 0
      ? h('div', { class: 'v5-tree-children', role: 'group', dataset: { folderChildren: folderNode.isBucket ? folderNode.name : folderNode.rawPath, depth: String(depth + 1) } }, nestedEls, d)
      : null
  }

  function renderRepoFolderBranch(d, repoId, folderNode, depth, q, activeFileId, selectedSet, latestState = null, parentArchived = false) {
    const stateKey = `${repoId}::${folderNode.nodeKey}`
    const isExpanded = isNodeExpandedForRepo(repoId, folderNode, q, activeFileId)
    const isMultiSelected = !folderNode.isBucket && selectedSet.has(folderNode.nodeKey)
    const isRenaming = !folderNode.isBucket && state.treeEditingNodeKey === folderNode.nodeKey
    const isArchivedFolder = Boolean(parentArchived || (!folderNode.isBucket && isArchivedHistoryFolderName(folderNode.rawName || folderNode.name, folderNode.rawPath)))
    const folderTooltip = folderNode.isBucket ? folderNode.name : formatTooltipPath(folderNode.rawPath, folderNode.name)
    const openMenu = (x, y) => folderNode.isBucket
      ? treeCrud.openBucketContextMenu(x, y, folderNode)
      : treeCrud.openFolderContextMenu(x, y, folderNode, { isSelected: isMultiSelected, onToggleSelect: () => dndSelection.toggleSelectKey(folderNode.nodeKey) })

    const moreBtn = treeCrud ? h('button', {
      type: 'button', class: 'v5-tree-row-more-btn', 'aria-label': `${folderNode.name} 更多操作`, dataset: { testid: `more-${folderNode.nodeKey}` },
      on: { click: (e) => { e.stopPropagation?.(); const r = e.currentTarget?.getBoundingClientRect?.() || { right: 260, bottom: 200 }; openMenu(r.right - 180, r.bottom + 4) } },
    }, [createTreeActionSvg('more', 13, d)], d) : null

    const labelEl = isRenaming
      ? createInlineRenameInput({ doc: d, initialValue: folderNode.rawName || folderNode.name, isFile: false, testId: `rename-input-${folderNode.nodeKey}`, onCommit: (val) => treeCrud?.commitNodeRename?.(folderNode.nodeKey, val), onCancel: () => treeCrud?.cancelInlineRename?.() })
      : h('span', { class: 'v5-tree-fname v5-tree-folder-name', text: folderNode.name }, [], d)

    const folderRow = h('div', {
      role: 'button', tabindex: '0', draggable: !folderNode.isBucket && !isRenaming ? 'true' : undefined,
      class: `v5-tree-item-btn v5-tree-folder-btn${folderNode.isBucket ? ' is-bucket-head' : ''}${depth > 0 ? ' is-subfolder' : ''}${isExpanded ? ' is-expanded' : ''}${isMultiSelected ? ' is-multi-selected' : ''}${isArchivedFolder ? ' is-archived-folder' : ''}`,
      'aria-expanded': String(isExpanded), title: isArchivedFolder ? `${folderTooltip} · 历史归档目录` : folderTooltip,
      dataset: { bucket: folderNode.bucket, folder: folderNode.isBucket ? folderNode.name : folderNode.rawPath, folderName: folderNode.name, rawPath: folderNode.rawPath || '', nodeKey: folderNode.nodeKey, dropKey: folderNode.nodeKey, dropTargetSelf: '1', depth: String(depth), fullTooltip: folderTooltip, ...(isArchivedFolder ? { archivedFolder: 'true' } : {}) },
      on: {
        mousedown: (e) => { if (!folderNode.isBucket && !isRenaming && e.shiftKey) e.preventDefault?.() },
        dragstart: (e) => { if (folderNode.isBucket || isRenaming) { e.preventDefault?.(); return } dndSelection.startInternalDrag(folderNode.nodeKey, folderNode.name, e) },
        dragend: () => dndSelection.resetDragState(),
        click: (e) => {
          e.stopPropagation?.(); if (isRenaming) return
          const toggleOpen = () => { repoFolderToggleState.set(stateKey, !isExpanded); railInteractRev += 1; renderRail({ force: true }) }
          if (folderNode.isBucket) toggleOpen(); else dndSelection.handleRowClick(folderNode.nodeKey, e, toggleOpen)
        },
        dblclick: (e) => { if (!folderNode.isBucket && treeCrud) { e.stopPropagation?.(); treeCrud.startInlineRename(folderNode.nodeKey) } },
        contextmenu: (e) => { if (!treeCrud) return; e.preventDefault?.(); e.stopPropagation?.(); openMenu(e.clientX || 120, e.clientY || 120) },
      },
    }, [
      h('span', { class: 'v5-tree-item-l' }, [h('span', { class: `v5-tree-caret${isExpanded ? ' is-open' : ''}`, 'aria-hidden': 'true' }, [createTreeChevronSvg(d)], d), createTreeFolderSvg(isExpanded, d), labelEl], d),
      h('span', { class: 'v5-tree-tail' }, [isArchivedFolder ? h('span', { class: 'v5-tree-old-pill', text: '历史' }, [], d) : null, h('span', { class: 'v5-tree-fnum', text: String(folderNode.totalFileCount) }, [], d), moreBtn], d),
    ], d)

    const childrenEl = isExpanded ? buildRepoFolderChildrenEl(d, repoId, folderNode, depth, q, activeFileId, selectedSet, latestState, isArchivedFolder) : null
    return h('div', {
      class: `v5-tree-branch${isExpanded ? ' is-expanded' : ''}${isArchivedFolder ? ' is-archived-branch' : ''}`, role: 'treeitem', 'aria-expanded': String(isExpanded),
      dataset: { folderBranch: folderNode.isBucket ? folderNode.name : folderNode.rawPath, bucket: folderNode.bucket, depth: String(depth), ...(isArchivedFolder ? { archivedFolder: 'true' } : {}) },
    }, childrenEl ? [folderRow, childrenEl] : [folderRow], d)
  }

  function expandFolderBranchInPlace(targetKey) {
    setFolderKeyExpanded(targetKey, true)
    const d = getDoc(), pid = getPreviewProjectId() || ''
    if (!d || !railMountEl || !pid) return
    const findWithDepth = (nodes, depth = 0) => {
      for (const n of nodes || []) {
        if (n.nodeKey === targetKey) return { node: n, depth }
        const hit = findWithDepth(n.folders, depth + 1)
        if (hit) return hit
      }
      return null
    }
    const found = findWithDepth(lastRenderedBuckets, 0)
    const rowEl = Array.from(railMountEl.querySelectorAll?.('[data-node-key]') || []).find((el) => el?.dataset?.nodeKey === targetKey) || null
    const branchEl = rowEl?.closest?.('.v5-tree-branch') || rowEl?.parentNode
    if (!found || !rowEl || !branchEl) { renderRail({ force: true }); return }
    rowEl.classList?.add?.('is-expanded'); rowEl.setAttribute?.('aria-expanded', 'true')
    rowEl.querySelector?.('.v5-tree-caret')?.classList?.add?.('is-open')
    branchEl.classList?.add?.('is-expanded'); branchEl.setAttribute?.('aria-expanded', 'true')
    if (!Array.from(branchEl.children || []).some((c) => c?.classList?.contains?.('v5-tree-children'))) {
      const selectedSet = state.treeSelectedIds instanceof Set ? state.treeSelectedIds : new Set()
      const latestState = computeLatestDeliverableState(getPreviewFiles(), state.previewArtifacts)
      const isArch = !found.node.isBucket && isArchivedHistoryFolderName(found.node.rawName || found.node.name, found.node.rawPath)
      const childrenEl = buildRepoFolderChildrenEl(d, pid, found.node, found.depth, normalizeSearchQuery(state.railSearchQuery), state.activePreviewFile?.id || state.activeCanvasFileId || null, selectedSet, latestState, isArch)
      if (childrenEl) branchEl.appendChild(childrenEl)
    }
  }

  function renderRepoListBody(d, repos, rawQuery) {
    const q = normalizeSearchQuery(rawQuery)
    const activePreviewId = getPreviewProjectId()
    const previewFiles = getPreviewFiles()
    const activeFileId = state.activePreviewFile?.id || state.activeCanvasFileId || null
    const selectedSet = state.treeSelectedIds instanceof Set ? state.treeSelectedIds : new Set()

    if (repos.length === 0) {
      lastRenderedBuckets = []
      return [
        h('div', { class: 'v5-rail-empty-caption', text: '尚无工程仓库。可以直接向右侧交代目标立刻立项，无需先上传资料。' }, [], d),
        h('button', { id: 'v5-rail-zero-file-btn', type: 'button', class: 'v5-rail-empty-hint', text: '无资料直接开始项目 →', on: { click: () => onStartZeroFile?.() } }, [], d),
      ]
    }

    const matchedRepos = q ? repos.filter((p) => {
      if (String(p.title || '').toLowerCase().includes(q)) return true
      if (p.id === activePreviewId) {
        return previewFiles.some((f) => `${f?.filename || ''} ${f?.path || ''}`.toLowerCase().includes(q)) ||
          (state.previewExternalRefs || []).some((r) => String(r?.displayName || '').toLowerCase().includes(q))
      }
      return false
    }) : repos

    if (q && matchedRepos.length === 0) { lastRenderedBuckets = []; return [renderZeroMatchRail(d, rawQuery, false)] }

    return matchedRepos.map((repo) => {
      const isActive = repo.id === activePreviewId
      const hasUpdateDot = Boolean(state.previewUpdatedProjectIds?.[repo.id])
      const repoTitleText = repo.title || '未命名工程'
      const isRenamingRepo = isActive && state.treeEditingNodeKey === `project:${repo.id}`

      const repoLeftContent = isRenamingRepo
        ? createInlineRenameInput({ doc: d, initialValue: repoTitleText, isFile: false, testId: 'rename-project-input', onCommit: (val) => treeCrud?.commitProjectRename?.(repo.id, val), onCancel: () => treeCrud?.cancelInlineRename?.() })
        : h('button', {
            type: 'button', class: 'v5-repo-btn', dataset: { repoId: repo.id, fullTooltip: repoTitleText }, title: repoTitleText,
            on: {
              click: () => { if (!isActive) onSelectRepo?.(repo.id) },
              dblclick: (e) => { if (isActive && treeCrud) { e.stopPropagation?.(); treeCrud.startInlineRename(`project:${repo.id}`) } },
            },
          }, [
            h('span', { class: `v5-repo-dot ${isActive ? 'is-filled' : hasUpdateDot ? 'is-updated' : 'is-hollow'}`, 'aria-hidden': 'true' }, [], d),
            h('span', { class: 'v5-repo-name', text: repoTitleText }, [], d),
          ], d)

      const renameRepoBtn = isActive && !isRenamingRepo && treeCrud ? h('button', {
        type: 'button', class: 'v5-repo-act-btn', 'aria-label': `重命名工程 ${repoTitleText}`, title: '重命名工程名称（或双击标题）',
        dataset: { testid: 'btn-rename-project' },
        on: { click: (e) => { e.stopPropagation?.(); treeCrud.startInlineRename(`project:${repo.id}`) } },
      }, [createTreeActionSvg('edit', 11, d)], d) : null

      const archiveBtn = h('button', {
        type: 'button', class: 'v5-repo-act-btn', 'aria-label': `归档工程 ${repo.title || ''}`, title: '归档此工程',
        on: {
          click: (e) => {
            e.stopPropagation?.()
            onOpenConfirmPopover?.({
              anchorEl: archiveBtn, title: `归档《${repo.title || '此工程'}》？`,
              description: '归档后将释放活跃工程名额，历史文件与版本快照均完整保留，可随时恢复。',
              confirmLabel: '确认归档', cancelLabel: '取消', tone: 'safe', align: 'left', compact: true,
              onConfirm: () => onArchiveRepo?.(repo.id, repo),
            })
          },
        },
      }, [createArchiveMiniSvg(d)], d)

      const wrapChildren = [h('div', {
        class: `v5-repo-row-box${isActive ? ' is-active' : ''}`,
        on: { contextmenu: (e) => { if (isActive && treeCrud) { e.preventDefault?.(); treeCrud.openProjectContextMenu(e.clientX || 120, e.clientY || 120, repo) } } },
      }, [repoLeftContent, renameRepoBtn, archiveBtn], d)]

      if (isActive) {
        const treeChildren = [h('button', {
          type: 'button', role: 'treeitem',
          class: `v5-tree-item-btn v5-tree-leaf-btn is-readme${state.activeLeftTab === 'brief' ? ' is-active' : ''}`,
          dataset: { treeNode: 'readme', fullTooltip: '项目简报 · README.md' }, title: '项目简报 · README.md',
          on: { click: () => onSelectLeftTab?.('brief') },
        }, [h('span', { class: 'v5-tree-item-l' }, [
          h('span', { class: 'v5-tree-leaf-spacer', 'aria-hidden': 'true' }, [], d),
          createTreeFileSvg('README.md', d),
          h('span', { class: 'v5-tree-fname mono', text: 'README.md' }, [], d),
        ], d)], d)]

        const rawBuckets = groupRepoFilesForTreeCached(previewFiles, state.previewFolders)
        const visibleBuckets = q ? filterRepoTreeNodes(rawBuckets, q) : rawBuckets
        lastRenderedBuckets = visibleBuckets
        const latestState = computeLatestDeliverableState(previewFiles, state.previewArtifacts)

        let insertedBundleBar = false
        for (const bucketNode of visibleBuckets) {
          if (!insertedBundleBar && !q && latestState.latestFiles.length > 0 && (bucketNode.bucket === 'output' || bucketNode.bucket === 'final')) {
            insertedBundleBar = true
            treeChildren.push(createRailLatestBundleBar({ doc: d, h, repoId: repo.id, repoTitle: repoTitleText, latestCount: latestState.latestFiles.length, isBusy: downloadingLatestBundle, fetchImpl, win: getWin(), onShowToast, onSetBusy: (busy) => { downloadingLatestBundle = busy; railInteractRev += 1; renderRail({ force: true }) } }))
          }
          treeChildren.push(renderRepoFolderBranch(d, repo.id, bucketNode, 0, q, activeFileId, selectedSet, latestState, false))
        }
        const extSection = renderExternalRefsSection(d, {
          refs: state.previewExternalRefs, query: rawQuery, activeRefId: state.activePreviewFile?.refId || null,
          activeRefFileId: state.activePreviewFile?.isExternalRef ? state.activePreviewFile?.id || null : null,
          expandedRefIds: treeCrud?.expandedRefIds || new Set(), refFolderFilesMap: treeCrud?.refFolderFilesMap || new Map(),
          onOpenMountModal: () => treeCrud?.openMountRefModal?.(), onSelectRef: (ref) => treeCrud?.openExternalRefInCanvas?.(ref, null),
          onToggleRefFolder: (ref) => void treeCrud?.toggleExternalRefFolder?.(ref), onSelectRefChildFile: (ref, cf) => treeCrud?.openExternalRefInCanvas?.(ref, cf),
          onContextMenuRef: (x, y, ref) => treeCrud?.openExternalRefContextMenu?.(x, y, ref),
        })

        wrapChildren.push(h('div', {
          class: 'v5-repo-tree', role: 'tree', 'aria-label': '工程仓库目录树',
          on: { dragover: (e) => dndSelection.handleTreeDragOver(e), dragleave: (e) => dndSelection.handleTreeDragLeave(e), drop: (e) => void dndSelection.handleTreeDrop(e) },
        }, [...treeChildren, extSection], d))
      }

      return h('div', { class: 'v5-repo-item-wrap' }, wrapChildren, d)
    })
  }

  function renderPersonalListBody(d, rawQuery) {
    return renderPersonalRailListBody(d, {
      rawQuery, activePersonalFolder, personalFolderToggleState, expandedOverflowFolders, leafPageLimit: TREE_LEAF_PAGE_LIMIT,
      formatTooltipPath, subtreeContainsFile, renderZeroMatchRail, onFocusUploadErrors, onTriggerPersonalUpload, onSelectFile,
      onSelectPersonalFolder: (nextFolder, notifyParent) => { activePersonalFolder = nextFolder || null; railInteractRev += 1; renderRail({ force: true }); if (notifyParent) onSelectPersonalFolder?.(activePersonalFolder) },
      onRedraw: () => { railInteractRev += 1; renderRail({ force: true }) },
    })
  }

  function renderRailFooterParts(d, u1, isPersonal, hasActiveRepo) {
    const selectedSet = state.treeSelectedIds instanceof Set ? state.treeSelectedIds : new Set()
    const selCount = !isPersonal && hasActiveRepo ? selectedSet.size : 0
    const trashCount = Math.max(0, Number(state.previewTrashCount || 0) || 0)
    const toneClass = u1.tone === 'zero' ? ' is-zero' : u1.tone === 'low' ? ' is-low' : ''

    const quotaMicroBarEl = h('button', {
      id: 'v5-rail-quota-u1', type: 'button', class: 'v5-rail-quota-u1', dataset: { quotaTone: u1.tone },
      title: '点击打开套餐与透明用量弹窗', 'aria-label': `${u1.label} ${u1.valText}，点击查看套餐与透明用量`,
      on: { click: openBillingModalFromRail },
    }, [
      h('div', { class: 'v5-rq-top' }, [h('span', { class: 'v5-rq-lbl', text: u1.label }, [], d), h('span', { id: 'v5-rail-u1-val', class: `v5-rq-val${toneClass}`, text: u1.valText }, [], d)], d),
      h('div', { class: 'v5-rq-track', 'aria-hidden': 'true' }, [h('div', { id: 'v5-rail-u1-fill', class: `v5-rq-fill${toneClass}`, style: { width: `${Math.max(0, Math.min(100, u1.fillPct))}%` } }, [], d)], d),
    ], d)

    let crudFooterRow = null
    if (!isPersonal && hasActiveRepo) {
      crudFooterRow = selCount > 0
        ? h('div', { id: 'v5-rail-batch-bar', class: 'v5-batch-bar', dataset: { testid: 'batch-action-bar' } }, [
            h('div', { class: 'v5-batch-bar-top' }, [
              h('span', { class: 'v5-batch-count', dataset: { testid: 'batch-selected-count' }, text: `已选 ${selCount} 项` }, [], d),
              h('button', { type: 'button', class: 'v5-batch-select-all', text: '全选可见', on: { click: () => dndSelection.selectAllVisible() } }, [], d),
            ], d),
            h('div', { class: 'v5-batch-actions' }, [
              h('button', { type: 'button', class: 'v5-batch-btn', dataset: { testid: 'batch-move-btn' }, on: { click: () => treeCrud?.openMoveDialogForKeys?.(Array.from(selectedSet)) } }, [createTreeActionSvg('move', 12, d), h('span', { text: '移动' }, [], d)], d),
              h('button', { type: 'button', class: 'v5-batch-btn is-danger', dataset: { testid: 'batch-delete-btn' }, on: { click: () => treeCrud?.requestSoftDelete?.(Array.from(selectedSet)) } }, [createTreeActionSvg('trash', 12, d), h('span', { text: '移至回收站' }, [], d)], d),
              h('button', { type: 'button', class: 'v5-batch-btn', dataset: { testid: 'batch-cancel-btn' }, text: '取消', on: { click: () => dndSelection.clearSelection() } }, [], d),
            ], d),
          ], d)
        : h('button', {
            id: 'v5-rail-trash-trigger', type: 'button', class: `v5-trash-trigger${trashCount > 0 ? ' has-items' : ''}`,
            dataset: { testid: 'trash-trigger' }, on: { click: () => treeCrud?.openTrashModal?.() },
          }, [
            h('span', { class: 'v5-trash-trigger-left' }, [createTreeActionSvg('trash', 13, d), h('span', { text: '最近删除' }, [], d)], d),
            h('span', { class: 'v5-trash-badge', dataset: { testid: 'trash-count' }, text: String(trashCount) }, [], d),
          ], d)
    }

    const crudFooterEl = crudFooterRow ? h('div', { id: 'v5-rail-footer', class: 'v5-rail-footer' }, [h('div', { dataset: { role: 'rail-drag-stack-slot' } }, [], d), crudFooterRow], d) : null
    return { crudFooterEl, quotaMicroBarEl }
  }

  function renderRail({ force = false } = {}) {
    const d = getDoc()
    if (!d || !railMountEl) return false
    const repos = getActiveEngineeringRepos()
    const personalCount = Array.isArray(state.personalSpaceFiles) ? state.personalSpaceFiles.length : 0
    const isPersonal = state.activeSpace === 'personal'
    const rawQuery = String(state.railSearchQuery || '')
    const u1 = resolveRailQuotaU1Snapshot()
    const activePreviewId = getPreviewProjectId() || ''
    const hasActiveRepo = Boolean(activePreviewId && repos.some((r) => r.id === activePreviewId))
    const selectedSet = state.treeSelectedIds instanceof Set ? state.treeSelectedIds : new Set()
    const selSig = selectedSet.size > 0 ? `${selectedSet.size}:${Array.from(selectedSet).join(',')}` : '0'
    const reposSig = repos.map((p) => `${p.id}:${p.title || ''}`).join('|')
    const updatedSig = Object.keys(state.previewUpdatedProjectIds || {}).sort().join(',')
    const filesSig = isPersonal
      ? `${personalCount}:${computeFilesFastSignature(state.personalSpaceFiles)}:${state.personalSpaceGroups?.length || 0}:${state.personalSpaceLooseFiles?.length || 0}:${state.personalSpaceUploadErrors?.length || 0}`
      : computeFilesFastSignature(getPreviewFiles(), state.previewFolders, state.previewExternalRefs, state.previewTrashCount)
    const editingKey = String(state.treeEditingNodeKey || '')
    if (editingKey && editingKey === lastRenderedEditingKey) {
      const liveRenameInp = railMountEl.querySelector?.('.v5-tree-rename-input')
      if (liveRenameInp && liveRenameInp.isConnected !== false) return false
    }
    if (!force && dndSelection.dragState.isDragging && railMountEl.childNodes?.length > 0) return false

    const extExpSig = treeCrud?.expandedRefIds?.size
      ? Array.from(treeCrud.expandedRefIds).sort().map((id) => {
          const list = treeCrud.refFolderFilesMap?.get?.(id)
          return `${id}:${Array.isArray(list) ? list.map((c) => c?.id || c?.path || '').join('~') : 'L'}`
        }).join(',')
      : ''
    const artSig = Array.isArray(state.previewArtifacts) ? `${state.previewArtifacts.length}:${state.previewArtifacts.map((a) => `${a?.id || ''}:${a?.status || ''}:${a?.includeInPack ? 1 : 0}`).join(',')}` : '0'
    const nextRailSig = `${isPersonal ? 1 : 0}|${state.railCollapsed ? 1 : 0}|${rawQuery}|${activePreviewId}|${reposSig}|${updatedSig}|${filesSig}|${artSig}|${downloadingLatestBundle ? 1 : 0}|${activePersonalFolder || ''}|${u1.valText}:${u1.fillPct}:${u1.tone}|${selSig}|${editingKey}|${extExpSig}|${railInteractRev}`
    if (!force && nextRailSig === lastRailSig && railMountEl.childNodes?.length > 0) return false
    lastRailSig = nextRailSig
    lastRenderedEditingKey = editingKey

    const prevInput = d.getElementById?.('v5-rail-search-input')
    const hadFocus = Boolean(prevInput && d.activeElement && d.activeElement === prevInput)
    const prevRailBody = d.getElementById?.('v5-rail-body')
    const prevScrollTop = typeof prevRailBody?.scrollTop === 'number' ? prevRailBody.scrollTop : 0
    clearEl(railMountEl)

    const segSwitcher = h('div', { class: 'v5-rail-space-seg', role: 'tablist', 'aria-label': '切换工程仓库与个人空间' }, [
      h('button', { id: 'v5-rail-tab-repo', type: 'button', role: 'tab', class: `v5-rail-sp-tab${!isPersonal ? ' is-active' : ''}`, 'aria-selected': String(!isPersonal), dataset: { spaceMode: 'repo' }, on: { click: () => onSwitchSpace?.('repo') } }, [h('span', { text: '工程仓库' }, [], d), h('span', { class: 'v5-rail-sp-cnt', text: String(repos.length) }, [], d)], d),
      h('button', { id: 'v5-rail-tab-personal', type: 'button', role: 'tab', class: `v5-rail-sp-tab${isPersonal ? ' is-active' : ''}`, 'aria-selected': String(isPersonal), dataset: { spaceMode: 'personal' }, on: { click: () => onSwitchSpace?.('personal') } }, [h('span', { text: '个人空间' }, [], d), h('span', { id: 'v5-rail-personal-cnt', class: 'v5-rail-sp-cnt', text: String(personalCount) }, [], d)], d),
    ], d)

    const quickTools = !isPersonal && hasActiveRepo && treeCrud ? h('div', { class: 'v5-rail-quick-tools' }, [
      h('button', { type: 'button', class: 'v5-rail-icon-btn', title: '上传文件至输入材料', 'aria-label': '上传文件至输入材料', dataset: { testid: 'btn-rail-upload' }, on: { click: () => treeCrud.triggerUploadToBucket('input', '') } }, [createTreeActionSvg('upload', 13, d)], d),
      h('button', { type: 'button', class: 'v5-rail-icon-btn', title: '新建文件夹', 'aria-label': '新建文件夹', dataset: { testid: 'btn-rail-new-folder' }, on: { click: () => treeCrud.openNewFolderDialog('input', '') } }, [createTreeActionSvg('folder-plus', 13, d)], d),
      h('button', {
        type: 'button', class: 'v5-rail-icon-btn', title: '折叠所有子目录', 'aria-label': '折叠所有子目录', dataset: { testid: 'btn-rail-collapse-all' },
        on: {
          click: () => {
            const collapseSub = (nodes) => { for (const n of nodes || []) { if (!n.isBucket) repoFolderToggleState.set(`${activePreviewId}::${n.nodeKey}`, false); collapseSub(n.folders) } }
            collapseSub(lastRenderedBuckets); railInteractRev += 1; renderRail({ force: true })
          },
        },
      }, [createTreeActionSvg('collapse-all', 13, d)], d),
    ], d) : null

    const searchInput = h('input', {
      id: 'v5-rail-search-input', type: 'text', class: 'v5-rail-search-input', placeholder: '检索文件或目录…',
      'aria-label': '检索文件或目录', value: rawQuery, on: { input: (e) => onSearchChange?.(e.target.value) },
    }, [], d)

    const switcherWrap = h('div', { class: 'v5-rail-switcher-wrap' }, [
      segSwitcher,
      h('div', { class: 'v5-rail-search-row' }, [
        h('div', { class: 'v5-rail-search-wrap' }, [
          createSearchSvg('v5-search-ico', d), searchInput,
          h('button', { id: 'v5-rail-search-clear', type: 'button', class: `v5-rail-search-clear${rawQuery ? '' : ' is-hidden'}`, 'aria-label': '清空检索', text: '×', on: { click: () => onSearchChange?.('') } }, [], d),
        ], d),
        quickTools,
      ], d),
    ], d)

    const railBodyEl = h('div', { id: 'v5-rail-body', class: 'v5-rail-body' }, isPersonal ? renderPersonalListBody(d, rawQuery) : renderRepoListBody(d, repos, rawQuery), d)
    const { crudFooterEl, quotaMicroBarEl } = renderRailFooterParts(d, u1, isPersonal, hasActiveRepo)
    railMountEl.appendChild(h('aside', { id: 'v5-space-rail', class: `v5-space-rail${state.railCollapsed ? ' is-collapsed' : ''}`, 'aria-label': '双空间目录树' }, [switcherWrap, railBodyEl, crudFooterEl, quotaMicroBarEl], d))

    if (prevScrollTop > 0 && railBodyEl) railBodyEl.scrollTop = prevScrollTop
    if (hadFocus && typeof searchInput.focus === 'function') {
      searchInput.focus()
      if (typeof searchInput.setSelectionRange === 'function') searchInput.setSelectionRange(rawQuery.length, rawQuery.length)
    }
    activeItemEl = railMountEl.querySelector?.('.v5-tree-leaf-btn.is-active') || null
    if (dndSelection.dragState.isDragging) dndSelection.syncDragVisuals()
    return true
  }

  function findLeafTarget(tab, fileId, space) {
    if (!railMountEl) return null
    if (space === 'personal') return fileId ? (railMountEl.querySelector?.(`[data-personal-file-id="${fileId}"]`) || railMountEl.querySelector?.(`[data-file-id="${fileId}"]`) || null) : null
    if (tab === 'brief') return railMountEl.querySelector?.('[data-tree-node="readme"]') || null
    if ((tab === 'doc' || tab === 'file') && fileId) return railMountEl.querySelector?.(`[data-file-id="${fileId}"]`) || null
    return null
  }

  function setActiveItem({ tab = state.activeLeftTab || 'brief', fileId = state.activePreviewFile?.id || state.activeCanvasFileId || null, space = state.activeSpace || 'repo' } = {}) {
    if (!railMountEl || !railMountEl.childNodes?.length) return false
    const nextEl = findLeafTarget(tab, fileId, space)
    const curEl = activeItemEl && activeItemEl.parentNode ? activeItemEl : (railMountEl.querySelector?.('.v5-tree-leaf-btn.is-active') || null)
    if (curEl && curEl !== nextEl) curEl.classList?.remove?.('is-active')
    if (nextEl) nextEl.classList?.add?.('is-active')
    activeItemEl = nextEl
    return true
  }

  const findLeafBtnFromTarget = (target) => {
    for (let cur = target; cur && cur !== railMountEl; cur = cur.parentNode || null) {
      if (cur.classList?.contains?.('v5-tree-leaf-btn') && (cur.dataset?.fileId || cur.dataset?.personalFileId)) return cur
    }
    return null
  }
  const cancelHoverPrefetch = () => { if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null }; hoverFileId = '' }

  function onRailMouseOver(e) {
    if (typeof onHoverPrefetch !== 'function') return
    const btn = findLeafBtnFromTarget(e?.target)
    if (!btn) { cancelHoverPrefetch(); return }
    const fid = btn.dataset?.personalFileId || btn.dataset?.fileId || ''
    if (!fid || fid === hoverFileId || fid === state.activePreviewFile?.id) return
    cancelHoverPrefetch(); hoverFileId = fid
    const isPersonalBtn = Boolean(btn.dataset?.personalFileId) || state.activeSpace === 'personal'
    hoverTimer = setTimeout(() => {
      hoverTimer = null
      const file = (isPersonalBtn ? (state.personalSpaceFiles || []) : getPreviewFiles()).find((f) => f && f.id === fid)
      if (file) onHoverPrefetch(file, isPersonalBtn ? 'personal' : 'repo')
    }, 120)
  }

  function onRailMouseOut(e) {
    if (!hoverFileId) return
    const nextBtn = findLeafBtnFromTarget(e?.relatedTarget)
    if ((nextBtn?.dataset?.personalFileId || nextBtn?.dataset?.fileId || '') !== hoverFileId) cancelHoverPrefetch()
  }

  if (railMountEl && !hoverBound && typeof railMountEl.addEventListener === 'function') {
    hoverBound = true
    railMountEl.addEventListener('mouseover', onRailMouseOver)
    railMountEl.addEventListener('mouseout', onRailMouseOut)
    railMountEl.addEventListener('mouseleave', cancelHoverPrefetch)
  }

  function locateFile(fileId) {
    const targetId = String(fileId || '').trim(), d = getDoc()
    if (!targetId || !d) return false
    if (state.activeSpace !== 'repo') { state.activeSpace = 'repo'; onSwitchSpace?.('repo') }
    if (state.railCollapsed) { state.railCollapsed = false; onToggleRail?.(false) }
    const buckets = lastRenderedBuckets.length > 0 ? lastRenderedBuckets : groupRepoFilesForTreeCached(getPreviewFiles(), state.previewFolders)
    for (const key of findAncestorFolderKeysForFile(buckets, targetId) || []) setFolderKeyExpanded(key, true)
    renderRail({ force: true })
    locatedTimer?.(); locatedTimer = highlightLocatedTreeLeaf(railMountEl, targetId, d, h)
    return Boolean(locatedTimer)
  }

  return {
    sync: () => { renderSubbar(); if (!renderRail()) setActiveItem() },
    renderSubbar, renderRail, setActiveItem, locateFile,
    expandFolderKey: (nodeKey) => { setFolderKeyExpanded(nodeKey, true); renderRail({ force: true }) },
    dndSelection,
    getActivePersonalFolder: () => activePersonalFolder,
    setActivePersonalFolder: (folder) => { activePersonalFolder = folder || null; railInteractRev += 1; renderRail({ force: true }) },
    destroy: () => {
      locatedTimer?.(); locatedTimer = null
      cancelHoverPrefetch(); dndSelection.destroy()
      if (hoverBound && railMountEl?.removeEventListener) {
        railMountEl.removeEventListener('mouseover', onRailMouseOver)
        railMountEl.removeEventListener('mouseout', onRailMouseOut)
        railMountEl.removeEventListener('mouseleave', cancelHoverPrefetch)
      }
      hoverBound = false
    },
  }
}
