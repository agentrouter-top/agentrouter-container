// Decoupled Dual-Space Left Rail (280px, 240px <=1340px, collapsible) & Whisper 38px Subbar.
// - 4-Bucket Lifecycle Taxonomy + Pinned README + T1 Inset Drop Highlight + D1 Zero-Mode Multi-Select
// - Full Inline Rename + Keyboard Navigation + Read-Only External Mounts + Footer Trash/Batch/U1 Bar.

import { getPreviewFiles, getPreviewProject, getPreviewProjectId, state } from '../../modules/state.js'
import {
  clearEl, createSearchSvg, createTreeActionSvg, h, resolveDoc, resolveWin,
} from './dom-utils.js'
import {
  buildDualSpaceSubbarSignature, renderDualSpaceSubbarDom,
  renderRailFooterParts, renderZeroMatchRail,
} from './dual-space-rail-subbar.js'
import {
  createRepoTreeRenderer, formatTooltipPath, subtreeContainsFile, TREE_LEAF_PAGE_LIMIT,
} from './dual-space-rail-tree.js'
import { isArchivedHistoryFolderName } from './latest-bundle-helper.js'
import { readRailLatestBundleCollapsed, writeRailLatestBundleCollapsed } from './latest-bundle-rail-bar.js'
import { renderPersonalRailListBody } from './personal-space-view.js'
import {
  buildPersonalFolderTreeNodes, computeFilesFastSignature, filterPersonalSpaceData,
  filterRepoTreeNodes, getActiveEngineeringRepos, groupRepoFilesForTree,
  groupRepoFilesForTreeCached, normalizeSearchQuery, resolveRailQuotaU1Snapshot,
} from './space-filter.js'
import { createTreeDndSelectionController } from './tree-dnd-selection.js'
import { findAncestorFolderKeysForFile, flattenVisibleSelectableNodeKeys, highlightLocatedTreeLeaf } from './tree-taxonomy.js'

export {
  buildPersonalFolderTreeNodes, filterPersonalSpaceData, filterRepoTreeNodes,
  groupRepoFilesForTree, resolveRailQuotaU1Snapshot,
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
  let railLatestBundleCollapsed = readRailLatestBundleCollapsed(getWin())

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

  function collapseAllSubfolders(repoId = getPreviewProjectId() || '') {
    if (!repoId) return
    const collapseSub = (nodes) => {
      for (const n of nodes || []) {
        if (!n.isBucket) repoFolderToggleState.set(`${repoId}::${n.nodeKey}`, false)
        collapseSub(n.folders)
      }
    }
    collapseSub(lastRenderedBuckets)
    railInteractRev += 1
    renderRail({ force: true })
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
    onAutoExpandFolder: (targetKey) => { repoTree.expandFolderBranchInPlace(targetKey); dndSelection.syncDragVisuals() },
    onDropInternalNodes: (payload) => treeCrud?.moveSelectedKeys?.(payload),
    onDropExternalFiles: (payload) => treeCrud?.uploadFilesToTarget?.(payload),
    onRequestSoftDelete: (keys) => treeCrud?.requestSoftDelete?.(keys),
  })
  dndSelection.bind()

  const renderZeroMatch = (d, rawQuery, inPersonal) => renderZeroMatchRail(d, rawQuery, inPersonal, { onSwitchSpace, onSearchChange })

  const repoTree = createRepoTreeRenderer({
    getDoc, getWin, getRailMountEl: () => railMountEl, repoFolderToggleState, expandedOverflowFolders,
    isNodeExpandedForRepo, setFolderKeyExpanded, collapseAllSubfolders,
    getLastRenderedBuckets: () => lastRenderedBuckets,
    setLastRenderedBuckets: (next) => { lastRenderedBuckets = next },
    getDownloadingLatestBundle: () => downloadingLatestBundle,
    setDownloadingLatestBundle: (busy) => { downloadingLatestBundle = busy },
    getLatestBundleCollapsed: () => railLatestBundleCollapsed,
    setLatestBundleCollapsed: (next) => { railLatestBundleCollapsed = Boolean(next); writeRailLatestBundleCollapsed(railLatestBundleCollapsed, getWin()) },
    bumpInteractRev: () => { railInteractRev += 1 },
    renderRail, renderZeroMatch, dndSelection, treeCrud,
    onSelectRepo, onSelectLeftTab, onSelectFile, onArchiveRepo, onStartZeroFile,
    onOpenConfirmPopover, onShowToast, fetchImpl,
  })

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
    const meta = buildDualSpaceSubbarSignature({ state, previewProj: getPreviewProject() })
    if (!force && meta.sig === lastSubbarSig && subbarMountEl.childNodes?.length > 0) return
    lastSubbarSig = meta.sig
    renderDualSpaceSubbarDom({ doc: d, subbarMountEl, state, meta, onToggleRail, onSwitchSpace, onSelectLeftTab })
  }

  function renderPersonalListBody(d, rawQuery) {
    return renderPersonalRailListBody(d, {
      rawQuery, activePersonalFolder, personalFolderToggleState, expandedOverflowFolders, leafPageLimit: TREE_LEAF_PAGE_LIMIT,
      formatTooltipPath, subtreeContainsFile, renderZeroMatchRail: renderZeroMatch, onFocusUploadErrors, onTriggerPersonalUpload, onSelectFile,
      onSelectPersonalFolder: (nextFolder, notifyParent) => { activePersonalFolder = nextFolder || null; railInteractRev += 1; renderRail({ force: true }); if (notifyParent) onSelectPersonalFolder?.(activePersonalFolder) },
      onRedraw: () => { railInteractRev += 1; renderRail({ force: true }) },
    })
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
    const nextRailSig = `${isPersonal ? 1 : 0}|${state.railCollapsed ? 1 : 0}|${rawQuery}|${activePreviewId}|${reposSig}|${updatedSig}|${filesSig}|${artSig}|${downloadingLatestBundle ? 1 : 0}:${railLatestBundleCollapsed ? 1 : 0}|${activePersonalFolder || ''}|${u1.valText}:${u1.fillPct}:${u1.tone}|${selSig}|${editingKey}|${extExpSig}|${railInteractRev}`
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
        on: { click: () => collapseAllSubfolders(activePreviewId) },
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

    const railBodyEl = h('div', { id: 'v5-rail-body', class: 'v5-rail-body' }, isPersonal ? renderPersonalListBody(d, rawQuery) : repoTree.renderRepoListBody(d, repos, rawQuery), d)
    const { crudFooterEl, quotaMicroBarEl } = renderRailFooterParts(d, { state, u1, isPersonal, hasActiveRepo, dndSelection, treeCrud, onOpenBillingModal: openBillingModalFromRail })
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
    collapseAllSubfolders,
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
