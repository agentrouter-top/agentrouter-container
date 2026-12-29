// Engineering Repo Directory Tree Renderer with Keyboard Accessibility & Quiet Collapse-All.
// Supports Enter/Space open/toggle, ArrowRight/ArrowLeft expand/collapse, and F2 inline rename.

import { getPreviewFiles, getPreviewProjectId, state } from '../../modules/state.js'
import {
  createArchiveMiniSvg, createTreeActionSvg, createTreeChevronSvg,
  createTreeFileSvg, createTreeFolderSvg, formatRelativeTimeZh, h,
} from './dom-utils.js'
import { renderExternalRefsSection } from './external-refs-ui.js'
import {
  computeLatestDeliverableState, createRailLatestBundleBar,
  isArchivedHistoryFolderName, resolveRepoLeafLatestFlags,
} from './latest-bundle-helper.js'
import { filterRepoTreeNodes, groupRepoFilesForTreeCached, normalizeSearchQuery } from './space-filter.js'
import { createInlineRenameInput } from './tree-context-modals.js'
import { makeFileNodeKey } from './tree-taxonomy.js'

export const TREE_LEAF_PAGE_LIMIT = 250

export function formatTooltipPath(rawPath, fallbackName = '') {
  const clean = String(rawPath || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/^(?:inputs|deliverables|working)\//i, '').trim()
  const parts = clean.split('/').filter(Boolean)
  return parts.length > 0 ? parts.join(' / ') : String(fallbackName || '').trim()
}

export function subtreeContainsFile(folderNode, targetFileId) {
  if (!targetFileId || !folderNode) return false
  if ((folderNode.files || []).some((f) => f && f.id === targetFileId)) return true
  return (folderNode.folders || []).some((sub) => subtreeContainsFile(sub, targetFileId))
}

export function isEditableKeyboardTarget(target) {
  if (!target) return false
  const tag = String(target.tagName || '').toUpperCase()
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (target.isContentEditable === true || target.contentEditable === 'true') return true
  if (target.classList?.contains?.('v5-tree-rename-input')) return true
  return false
}

export function hasExpandedRepoSubfolders(buckets, repoId, isNodeExpandedForRepo, q, activeFileId) {
  if (!Array.isArray(buckets) || buckets.length === 0 || q) return false
  const walkSubfolders = (folders) => {
    for (const sub of folders || []) {
      if (!sub) continue
      if (!sub.isBucket && isNodeExpandedForRepo(repoId, sub, q, activeFileId)) return true
      if (isNodeExpandedForRepo(repoId, sub, q, activeFileId) && walkSubfolders(sub.folders)) return true
    }
    return false
  }
  for (const bucket of buckets) {
    if (bucket && isNodeExpandedForRepo(repoId, bucket, q, activeFileId) && walkSubfolders(bucket.folders)) return true
  }
  return false
}

export function createRepoTreeRenderer({
  getDoc, getWin, getRailMountEl, repoFolderToggleState, expandedOverflowFolders,
  isNodeExpandedForRepo, setFolderKeyExpanded, collapseAllSubfolders,
  getLastRenderedBuckets, setLastRenderedBuckets, getDownloadingLatestBundle, setDownloadingLatestBundle, getLatestBundleCollapsed = () => false, setLatestBundleCollapsed = null,
  bumpInteractRev, renderRail, renderZeroMatch, dndSelection, treeCrud = null,
  onSelectRepo = null, onSelectLeftTab = null, onSelectFile = null, onArchiveRepo = null,
  onStartZeroFile = null, onOpenConfirmPopover = null, onShowToast = null, fetchImpl = null,
}) {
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
        keydown: (e) => {
          if (isFileRenaming || e?.isComposing || isEditableKeyboardTarget(e?.target)) return
          if (String(e?.target?.tagName || '').toUpperCase() === 'BUTTON') return
          const key = e?.key || ''
          if (key === 'Enter' || key === ' ' || key === 'Spacebar') {
            e.preventDefault?.(); e.stopPropagation?.()
            dndSelection.handleRowClick(fileKey, e, () => onSelectFile?.(f, 'repo'))
          } else if (key === 'F2' && treeCrud) {
            e.preventDefault?.(); e.stopPropagation?.()
            treeCrud.startInlineRename(fileKey)
          }
        },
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
        on: { click: (e) => { e.stopPropagation?.(); expandedOverflowFolders.add(stateKey); bumpInteractRev(); renderRail({ force: true }) } },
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
    const setBranchOpen = (next) => { repoFolderToggleState.set(stateKey, Boolean(next)); bumpInteractRev(); renderRail({ force: true }) }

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
          const toggleOpen = () => setBranchOpen(!isExpanded)
          if (folderNode.isBucket) toggleOpen(); else dndSelection.handleRowClick(folderNode.nodeKey, e, toggleOpen)
        },
        dblclick: (e) => { if (!folderNode.isBucket && treeCrud) { e.stopPropagation?.(); treeCrud.startInlineRename(folderNode.nodeKey) } },
        keydown: (e) => {
          if (isRenaming || e?.isComposing || isEditableKeyboardTarget(e?.target)) return
          if (String(e?.target?.tagName || '').toUpperCase() === 'BUTTON') return
          const key = e?.key || ''
          if (key === 'Enter' || key === ' ' || key === 'Spacebar') {
            e.preventDefault?.(); e.stopPropagation?.()
            const toggleOpen = () => setBranchOpen(!isExpanded)
            if (folderNode.isBucket) toggleOpen(); else dndSelection.handleRowClick(folderNode.nodeKey, e, toggleOpen)
          } else if (key === 'ArrowRight') {
            e.preventDefault?.(); e.stopPropagation?.()
            if (!isExpanded) setBranchOpen(true)
          } else if (key === 'ArrowLeft') {
            e.preventDefault?.(); e.stopPropagation?.()
            if (isExpanded) setBranchOpen(false)
          } else if (key === 'F2' && !folderNode.isBucket && treeCrud) {
            e.preventDefault?.(); e.stopPropagation?.()
            treeCrud.startInlineRename(folderNode.nodeKey)
          }
        },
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
    const d = getDoc(), railMountEl = getRailMountEl(), pid = getPreviewProjectId() || ''
    if (!d || !railMountEl || !pid) return
    const findWithDepth = (nodes, depth = 0) => {
      for (const n of nodes || []) {
        if (n.nodeKey === targetKey) return { node: n, depth }
        const hit = findWithDepth(n.folders, depth + 1)
        if (hit) return hit
      }
      return null
    }
    const found = findWithDepth(getLastRenderedBuckets(), 0)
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
      setLastRenderedBuckets([])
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

    if (q && matchedRepos.length === 0) { setLastRenderedBuckets([]); return [renderZeroMatch(d, rawQuery, false)] }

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
        setLastRenderedBuckets(visibleBuckets)
        const latestState = computeLatestDeliverableState(previewFiles, state.previewArtifacts)

        if (hasExpandedRepoSubfolders(visibleBuckets, repo.id, isNodeExpandedForRepo, q, activeFileId)) {
          treeChildren.push(h('div', {
            class: 'v5-rail-tree-utility-row',
            style: { display: 'flex', justifyContent: 'flex-end', padding: '0 4px 2px' },
          }, [
            h('button', {
              type: 'button', class: 'v5-rail-collapse-expanded-btn',
              dataset: { testid: 'btn-rail-collapse-expanded' },
              title: '收起全部已展开的子目录', 'aria-label': '收起全部已展开的子目录', text: '收起全部',
              style: { appearance: 'none', border: '0', background: 'transparent', padding: '1px 5px', borderRadius: '4px', fontSize: '10.8px', fontWeight: '500', color: 'var(--v5-ink-muted, #847D9B)', cursor: 'pointer', lineHeight: '1.35' },
              on: { click: (e) => { e.stopPropagation?.(); collapseAllSubfolders(repo.id) } },
            }, [], d),
          ], d))
        }

        let insertedBundleBar = false
        for (const bucketNode of visibleBuckets) {
          if (!insertedBundleBar && !q && latestState.latestFiles.length > 0 && (bucketNode.bucket === 'output' || bucketNode.bucket === 'final')) {
            insertedBundleBar = true
            treeChildren.push(createRailLatestBundleBar({ doc: d, h, repoId: repo.id, repoTitle: repoTitleText, latestCount: latestState.latestFiles.length, isBusy: getDownloadingLatestBundle(), collapsed: Boolean(getLatestBundleCollapsed?.()), fetchImpl, win: getWin(), onShowToast, onSetBusy: (busy) => { setDownloadingLatestBundle(busy); bumpInteractRev(); renderRail({ force: true }) }, onToggleCollapsed: (next) => { setLatestBundleCollapsed?.(next); bumpInteractRev(); renderRail({ force: true }) } }))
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

  return { expandFolderBranchInPlace, renderRepoListBody }
}
