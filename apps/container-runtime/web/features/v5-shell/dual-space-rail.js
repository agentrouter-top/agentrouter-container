// Decoupled Dual-Space Left Rail (212px, 196px at <=1340px, collapsible) & Whisper 38px Subbar.
// - Top-of-rail segmented switcher `工程仓库 N | 个人空间 M` + whisper borderless subbar `工程仓库 / 个人空间`
// - Whisper 27px search filter + serene zero-match empty state (`edge-02b-empty-search.png`)
// - Multi-repo list + expanded repo tree (`README.md` + real folders) OR real Personal Space tree/groups
// - Locked U1 1-line ultra-quiet left-rail bottom usage micro-bar clicking directly to centered Billing Modal
// - Anchored porcelain confirm popover on archive (no native confirm dialogs; safe DOM builders only).

import {
  getPreviewFiles,
  getPreviewProject,
  getPreviewProjectId,
  state,
} from '../../modules/state.js'
import {
  clearEl,
  createArchiveMiniSvg,
  createSearchSvg,
  createSidebarToggleSvg,
  createTreeChevronSvg,
  createTreeFileSvg,
  createTreeFolderSvg,
  h,
  resolveDoc,
  resolveWin,
} from './dom-utils.js'
import {
  buildPersonalFolderTreeNodes,
  computeFilesFastSignature,
  filterPersonalSpaceData,
  filterRepoTreeNodes,
  getActiveEngineeringRepos,
  groupRepoFilesForTree,
  groupRepoFilesForTreeCached,
  normalizeSearchQuery,
  resolveRailQuotaU1Snapshot,
} from './space-filter.js'

export { buildPersonalFolderTreeNodes, filterPersonalSpaceData, filterRepoTreeNodes, groupRepoFilesForTree, resolveRailQuotaU1Snapshot }

const TREE_LEAF_PAGE_LIMIT = 250

function formatTooltipPath(rawPath, fallbackName = '') {
  const clean = String(rawPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/^(?:inputs|deliverables|working)\//i, '')
    .trim()
  const parts = clean.split('/').filter(Boolean)
  return parts.length > 0 ? parts.join(' / ') : String(fallbackName || '').trim()
}

function subtreeContainsFile(folderNode, targetFileId) {
  if (!targetFileId || !folderNode) return false
  if ((folderNode.files || []).some((f) => f && f.id === targetFileId)) return true
  return (folderNode.folders || []).some((sub) => subtreeContainsFile(sub, targetFileId))
}

export function createDualSpaceRailController({
  subbarMountEl = null,
  railMountEl = null,
  doc = null,
  win = null,
  onToggleRail = null,
  onSwitchSpace = null,
  onSelectRepo = null,
  onSelectLeftTab = null,
  onSelectFile = null,
  onSelectPersonalFolder = null,
  onArchiveRepo = null,
  onStartZeroFile = null,
  onTriggerPersonalUpload = null,
  onFocusUploadErrors = null,
  onSearchChange = null,
  onOpenConfirmPopover = null,
  onOpenPlans = null,
  onHoverPrefetch = null,
} = {}) {
  const repoFolderToggleState = new Map()
  const personalFolderToggleState = new Map()
  const expandedOverflowFolders = new Set()
  let activePersonalFolder = null
  let railInteractRev = 0
  let lastSubbarSig = ''
  let lastRailSig = ''
  let activeItemEl = null
  let hoverTimer = null
  let hoverFileId = ''
  let hoverBound = false

  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win) || getDoc()?.defaultView || null

  function openBillingModalFromRail() {
    if (typeof onOpenPlans === 'function') onOpenPlans({ source: 'rail-u1' })
    const w = getWin()
    if (w && typeof w.dispatchEvent === 'function') {
      try {
        const evt =
          typeof CustomEvent === 'function'
            ? new CustomEvent('xuzhang:open-plans', { detail: { source: 'rail-u1' } })
            : { type: 'xuzhang:open-plans', detail: { source: 'rail-u1' } }
        w.dispatchEvent(evt)
      } catch {
        // non-fatal
      }
    }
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
      ? (state.activeReadme?.projectId === previewProj.id && state.activeReadme?.version) ||
        previewProj.latestVersion ||
        'v0.1'
      : ''
    const personalCount = Array.isArray(state.personalSpaceFiles) ? state.personalSpaceFiles.length : 0
    const errCount = Array.isArray(state.personalSpaceUploadErrors) ? state.personalSpaceUploadErrors.length : 0
    const nextSubbarSig = `${isPersonal ? 1 : 0}|${previewProj?.id || ''}|${isCollapsed ? 1 : 0}|${state.activeLeftTab || ''}|${swarmPosts}|${verLabel}|${isPersonal ? String(state.railSearchQuery || '') : ''}|${personalCount}|${errCount}`
    if (!force && nextSubbarSig === lastSubbarSig && subbarMountEl.childNodes?.length > 0) return
    lastSubbarSig = nextSubbarSig
    clearEl(subbarMountEl)

    const toggleBtn = h('button', {
      id: 'v5-btn-toggle-rail',
      type: 'button',
      class: `v5-tree-toggle${isCollapsed ? ' is-collapsed' : ''}`,
      'aria-expanded': String(!isCollapsed),
      on: { click: () => onToggleRail?.(!state.railCollapsed) },
    }, [
      createSidebarToggleSvg(d),
      h('span', { id: 'v5-rail-toggle-label', text: isCollapsed ? '展开导航栏' : '收起导航栏' }, [], d),
    ], d)

    const spacePill = isCollapsed
      ? h('div', {
          id: 'v5-subbar-space-pill',
          class: 'v5-subbar-space-pill',
          role: 'tablist',
          'aria-label': '工程仓库与个人空间切换',
        }, [
          h('button', {
            id: 'v5-subbar-space-repo', type: 'button', role: 'tab',
            class: `v5-subbar-sp-btn${!isPersonal ? ' is-active' : ''}`,
            'aria-selected': String(!isPersonal), dataset: { spaceMode: 'repo' }, text: '工程仓库',
            on: { click: () => onSwitchSpace?.('repo') },
          }, [], d),
          h('span', { class: 'v5-subbar-sp-slash', 'aria-hidden': 'true', text: '/' }, [], d),
          h('button', {
            id: 'v5-subbar-space-personal', type: 'button', role: 'tab',
            class: `v5-subbar-sp-btn${isPersonal ? ' is-active' : ''}`,
            'aria-selected': String(isPersonal), dataset: { spaceMode: 'personal' }, text: '个人空间',
            on: { click: () => onSwitchSpace?.('personal') },
          }, [], d),
        ], d)
      : null

    let viewSlot
    let rightSlotContent = []

    if (isPersonal) {
      viewSlot = h('span', { class: 'v5-ribbon-view-label', text: '个人资料空间' }, [], d)
      const q = normalizeSearchQuery(state.railSearchQuery)
      const filtered = filterPersonalSpaceData(q)
      const infoText = q
        ? `命中 ${filtered.matchedCount} / ${filtered.totalCount} 份`
        : errCount > 0
          ? `${filtered.totalCount} 已入库 · ${errCount} 失败`
          : `${filtered.totalCount} 份原件 · 跨项目通用`
      rightSlotContent = [h('span', { text: infoText }, [], d)]
    } else if (!hasRepoActive) {
      viewSlot = h('span', { class: 'v5-ribbon-view-label', text: '个人工作台' }, [], d)
    } else {
      const tab = state.activeLeftTab || 'brief'
      const makeTabBtn = (key, label, countBadge = null) =>
        h('button', {
          type: 'button', role: 'tab',
          class: `v5-canvas-tab${tab === key ? ' is-active' : ''}`,
          'aria-selected': String(tab === key), dataset: { leftTab: key },
          on: { click: () => onSelectLeftTab?.(key) },
        }, [
          h('span', { text: label }, [], d),
          countBadge ? h('span', { class: 'v5-canvas-tab-cnt', text: String(countBadge) }, [], d) : null,
        ], d)

      viewSlot = h('div', { class: 'v5-canvas-tabs', role: 'tablist', 'aria-label': '工程画布视图' }, [
        makeTabBtn('brief', '项目简报'),
        makeTabBtn('doc', '主文档'),
        makeTabBtn('swarm', '专家白板', swarmPosts > 0 ? swarmPosts : null),
      ], d)

      rightSlotContent = [
        h('button', {
          id: 'v5-subbar-ver-chip', type: 'button',
          class: `v5-subbar-ver-chip${tab === 'versions' ? ' is-active' : ''}`,
          text: `${verLabel} · 版本记录`,
          on: { click: () => onSelectLeftTab?.('versions') },
        }, [], d),
      ]
    }

    subbarMountEl.appendChild(
      h('div', { id: 'v5-left-subbar', class: 'v5-pane-ribbon' }, [
        h('div', { class: 'v5-canvas-ribbon-left' }, [
          toggleBtn,
          spacePill,
          h('span', { class: 'v5-rib-sep', 'aria-hidden': 'true' }, [], d),
          viewSlot,
        ], d),
        h('div', { class: 'v5-canvas-ribbon-right' }, rightSlotContent, d),
      ], d),
    )
  }

  function renderZeroMatchRail(d, rawQuery, inPersonal) {
    return h('div', { class: 'v5-rail-empty-search', id: 'v5-rail-empty-search' }, [
      createSearchSvg('v5-rail-empty-ico', d),
      h('p', { class: 'v5-rail-empty-title', text: `未找到「${rawQuery}」` }, [], d),
      h('p', { class: 'v5-rail-empty-sub', text: inPersonal ? '当前在「个人空间」中检索' : '当前在「工程仓库」中检索' }, [], d),
      h('div', { class: 'v5-rail-empty-links' }, [
        h('button', {
          type: 'button', class: 'v5-rail-empty-link',
          text: inPersonal ? '在工程仓库中检索 →' : '在个人空间中检索 →',
          on: { click: () => onSwitchSpace?.(inPersonal ? 'repo' : 'personal') },
        }, [], d),
        h('button', {
          type: 'button', class: 'v5-rail-empty-link is-muted', text: '清空筛选条件',
          on: { click: () => onSearchChange?.('') },
        }, [], d),
      ], d),
    ], d)
  }

  function renderRepoListBody(d, repos, rawQuery) {
    const q = normalizeSearchQuery(rawQuery)
    const activePreviewId = getPreviewProjectId()
    const previewFiles = getPreviewFiles()
    const activeFileId = state.activePreviewFile?.id || state.activeCanvasFileId || null

    if (repos.length === 0) {
      return [
        h('div', { class: 'v5-rail-empty-caption', text: '尚无工程仓库。可以直接向右侧交代目标立刻立项，无需先上传资料。' }, [], d),
        h('button', {
          id: 'v5-rail-zero-file-btn', type: 'button', class: 'v5-rail-empty-hint',
          text: '无资料直接开始项目 →',
          on: { click: () => onStartZeroFile?.() },
        }, [], d),
      ]
    }

    const matchedRepos = q
      ? repos.filter((p) => {
          if (String(p.title || '').toLowerCase().includes(q)) return true
          if (p.id === activePreviewId) {
            return previewFiles.some((f) => `${f?.filename || ''} ${f?.path || ''}`.toLowerCase().includes(q))
          }
          return false
        })
      : repos

    if (q && matchedRepos.length === 0) return [renderZeroMatchRail(d, rawQuery, false)]

    return matchedRepos.map((repo) => {
      const isActive = repo.id === activePreviewId
      const hasUpdateDot = Boolean(state.previewUpdatedProjectIds?.[repo.id])
      const repoTitleText = repo.title || '未命名工程'

      const repoBtn = h('button', {
        type: 'button', class: 'v5-repo-btn',
        dataset: { repoId: repo.id, fullTooltip: repoTitleText }, title: repoTitleText,
        on: { click: () => onSelectRepo?.(repo.id) },
      }, [
        h('span', { class: `v5-repo-dot ${isActive ? 'is-filled' : hasUpdateDot ? 'is-updated' : 'is-hollow'}`, 'aria-hidden': 'true' }, [], d),
        h('span', { class: 'v5-repo-name', text: repoTitleText }, [], d),
      ], d)

      const archiveBtn = h('button', {
        type: 'button', class: 'v5-repo-act-btn',
        'aria-label': `归档工程 ${repo.title || ''}`, title: '归档此工程',
        on: {
          click: (e) => {
            e.stopPropagation?.()
            onOpenConfirmPopover?.({
              anchorEl: archiveBtn,
              title: `归档《${repo.title || '此工程'}》？`,
              description: '归档后将释放活跃工程名额，历史文件与版本快照均完整保留，可随时恢复。',
              confirmLabel: '确认归档', cancelLabel: '取消', tone: 'safe', align: 'left', compact: true,
              onConfirm: () => onArchiveRepo?.(repo.id, repo),
            })
          },
        },
      }, [createArchiveMiniSvg(d)], d)

      const wrapChildren = [h('div', { class: `v5-repo-row-box${isActive ? ' is-active' : ''}` }, [repoBtn, archiveBtn], d)]

      if (isActive) {
        const treeChildren = [
          h('button', {
            type: 'button', role: 'treeitem',
            class: `v5-tree-item-btn v5-tree-leaf-btn is-readme${state.activeLeftTab === 'brief' ? ' is-active' : ''}`,
            dataset: { treeNode: 'readme', fullTooltip: '项目简报 · README.md' }, title: '项目简报 · README.md',
            on: { click: () => onSelectLeftTab?.('brief') },
          }, [
            h('span', { class: 'v5-tree-item-l' }, [
              h('span', { class: 'v5-tree-leaf-spacer', 'aria-hidden': 'true' }, [], d),
              createTreeFileSvg('README.md', d),
              h('span', { class: 'v5-tree-fname mono', text: 'README.md' }, [], d),
            ], d),
          ], d),
        ]

        const repoKeyPrefix = `${repo.id}::`
        const rawTreeGroups = groupRepoFilesForTreeCached(previewFiles)
        const visibleGroups = q ? filterRepoTreeNodes(rawTreeGroups, q) : rawTreeGroups

        const isRepoFolderExpanded = (folderNode) => {
          if (q) return true
          const stateKey = `${repoKeyPrefix}${folderNode.path}`
          if (repoFolderToggleState.has(stateKey)) return Boolean(repoFolderToggleState.get(stateKey))
          if (folderNode.isDeliverable) return true
          if (activeFileId && subtreeContainsFile(folderNode, activeFileId)) return true
          return false
        }

        const renderRepoFolderBranch = (folderNode, depth = 0) => {
          const stateKey = `${repoKeyPrefix}${folderNode.path}`
          const isExpanded = isRepoFolderExpanded(folderNode)
          const folderTooltip = formatTooltipPath(folderNode.path, folderNode.name)
          const folderBtn = h('button', {
            type: 'button',
            class: `v5-tree-item-btn v5-tree-folder-btn${depth > 0 ? ' is-subfolder' : ''}${isExpanded ? ' is-expanded' : ''}`,
            'aria-expanded': String(isExpanded),
            dataset: { folder: folderNode.path, folderName: folderNode.name, depth: String(depth), fullTooltip: folderTooltip },
            title: folderTooltip,
            on: {
              click: (e) => {
                e.stopPropagation?.()
                repoFolderToggleState.set(stateKey, !isExpanded)
                railInteractRev += 1
                renderRail({ force: true })
              },
            },
          }, [
            h('span', { class: 'v5-tree-item-l' }, [
              h('span', { class: `v5-tree-caret${isExpanded ? ' is-open' : ''}`, 'aria-hidden': 'true' }, [createTreeChevronSvg(d)], d),
              createTreeFolderSvg(isExpanded, d),
              h('span', { class: 'v5-tree-fname v5-tree-folder-name', text: folderNode.name }, [], d),
            ], d),
            h('span', { class: 'v5-tree-fnum', text: String(folderNode.totalFileCount) }, [], d),
          ], d)

          const branchChildren = [folderBtn]
          if (isExpanded) {
            const nestedEls = []
            for (const subFolder of folderNode.folders || []) nestedEls.push(renderRepoFolderBranch(subFolder, depth + 1))

            const files = folderNode.files || []
            const showAll = expandedOverflowFolders.has(stateKey)
            const visibleFiles = showAll ? files : files.slice(0, TREE_LEAF_PAGE_LIMIT)

            for (const f of visibleFiles) {
              const displayName = f.filename || String(f.path || '').split('/').pop() || f.id
              const fileTooltip = formatTooltipPath(f.path || `${folderNode.path}/${displayName}`, displayName)
              const isFileActive = (state.activeLeftTab === 'doc' || state.activeLeftTab === 'file') && activeFileId && activeFileId === f.id
              nestedEls.push(
                h('button', {
                  type: 'button', role: 'treeitem',
                  class: `v5-tree-item-btn v5-tree-leaf-btn v5-tree-sub-file${isFileActive ? ' is-active' : ''}`,
                  dataset: { fileId: f.id, depth: String(depth + 1), fullTooltip: fileTooltip }, title: fileTooltip,
                  on: { click: (e) => { e.stopPropagation?.(); onSelectFile?.(f, 'repo') } },
                }, [
                  h('span', { class: 'v5-tree-item-l' }, [
                    createTreeFileSvg(displayName, d),
                    h('span', { class: 'v5-tree-fname', text: displayName }, [], d),
                  ], d),
                ], d),
              )
            }

            if (!showAll && files.length > TREE_LEAF_PAGE_LIMIT) {
              const remain = files.length - TREE_LEAF_PAGE_LIMIT
              nestedEls.push(
                h('button', {
                  type: 'button', class: 'v5-tree-more-btn', text: `+ 显示其余 ${remain} 份文件`,
                  on: {
                    click: (e) => {
                      e.stopPropagation?.()
                      expandedOverflowFolders.add(stateKey)
                      railInteractRev += 1
                      renderRail({ force: true })
                    },
                  },
                }, [], d),
              )
            }

            branchChildren.push(
              h('div', {
                class: 'v5-tree-children', role: 'group',
                dataset: { folderChildren: folderNode.path, depth: String(depth + 1) },
              }, nestedEls, d),
            )
          }

          return h('div', {
            class: `v5-tree-branch${isExpanded ? ' is-expanded' : ''}`, role: 'treeitem',
            'aria-expanded': String(isExpanded), dataset: { folderBranch: folderNode.path, depth: String(depth) },
          }, branchChildren, d)
        }

        for (const grp of visibleGroups) treeChildren.push(renderRepoFolderBranch(grp, 0))
        wrapChildren.push(h('div', { class: 'v5-repo-tree', role: 'tree', 'aria-label': '工程仓库目录树' }, treeChildren, d))
      }

      return h('div', { class: 'v5-repo-item-wrap' }, wrapChildren, d)
    })
  }

  function renderPersonalListBody(d, rawQuery) {
    const q = normalizeSearchQuery(rawQuery)
    const filtered = filterPersonalSpaceData(q)
    const uploadErrors = Array.isArray(state.personalSpaceUploadErrors) ? state.personalSpaceUploadErrors : []
    const children = []

    if (uploadErrors.length > 0) {
      children.push(
        h('button', {
          id: 'v5-rail-fail-cue', type: 'button', class: 'v5-rail-fail-cue',
          on: { click: () => onFocusUploadErrors?.() },
        }, [
          h('span', { class: 'v5-rail-fail-l' }, [
            h('span', { class: 'v5-rail-fail-x', 'aria-hidden': 'true', text: '✕' }, [], d),
            h('span', { text: `${uploadErrors.length} 份上传未完成` }, [], d),
          ], d),
          h('span', { class: 'v5-rail-fail-act', text: '处理' }, [], d),
        ], d),
      )
    }

    if (filtered.totalCount === 0) {
      children.push(
        h('div', { class: 'v5-rail-empty-caption', text: '个人资料空间尚无原件。随时把散乱文件、扫描件或公司通用资料拖入右侧画布，跨项目共享复用。' }, [], d),
        h('button', {
          id: 'v5-rail-upload-personal-btn', type: 'button', class: 'v5-rail-empty-hint',
          text: '选取原件放入个人空间 →',
          on: { click: () => onTriggerPersonalUpload?.() },
        }, [], d),
      )
      return children
    }

    if (q && filtered.matchedCount === 0) {
      children.push(renderZeroMatchRail(d, rawQuery, true))
      return children
    }

    const activePersonalFileId =
      state.activePreviewFile?.space === 'personal' ? state.activePreviewFile?.id || null : null

    const listItems = [
      h('button', {
        type: 'button', class: `v5-personal-mini-item${activePersonalFolder === null ? ' is-top' : ''}`,
        on: { click: () => { activePersonalFolder = null; railInteractRev += 1; renderRail({ force: true }); onSelectPersonalFolder?.(null) } },
      }, [
        h('span', { class: 'v5-personal-mini-name', text: '全部原始资料' }, [], d),
        h('span', { class: 'v5-personal-mini-cnt', text: String(filtered.matchedCount) }, [], d),
      ], d),
    ]

    const personalTreeRoots = buildPersonalFolderTreeNodes(filtered.groups)

    const isPersonalFolderExpanded = (folderNode, depth = 0) => {
      if (q) return true
      if (personalFolderToggleState.has(folderNode.path)) return Boolean(personalFolderToggleState.get(folderNode.path))
      if (depth === 0 && activePersonalFolder && folderNode.folderKey === activePersonalFolder) return true
      if (activePersonalFileId && subtreeContainsFile(folderNode, activePersonalFileId)) return true
      return false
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
        dataset: {
          ...(depth === 0 ? { personalFolder: folderNode.folderKey } : {}),
          folder: folderNode.path, folderName: folderNode.name, depth: String(depth), fullTooltip: folderTooltip,
        },
        title: folderTooltip,
        on: {
          click: (e) => {
            e.stopPropagation?.()
            const nextExpanded = !isExpanded
            personalFolderToggleState.set(folderNode.path, nextExpanded)
            railInteractRev += 1
            if (depth === 0) {
              activePersonalFolder = nextExpanded ? folderNode.folderKey : null
              renderRail({ force: true })
              onSelectPersonalFolder?.(activePersonalFolder)
            } else {
              renderRail({ force: true })
            }
          },
        },
      }, [
        h('span', { class: 'v5-tree-item-l' }, [
          h('span', { class: `v5-tree-caret${isExpanded ? ' is-open' : ''}`, 'aria-hidden': 'true' }, [createTreeChevronSvg(d)], d),
          createTreeFolderSvg(isExpanded, d),
          h('span', { class: 'v5-tree-fname v5-tree-folder-name', text: folderNode.name }, [], d),
        ], d),
        h('span', { class: 'v5-tree-fnum', text: String(folderNode.totalFileCount) }, [], d),
      ], d)

      const branchChildren = [folderBtn]
      if (isExpanded && ((folderNode.folders?.length || 0) > 0 || (folderNode.files?.length || 0) > 0)) {
        const nestedEls = []
        for (const sub of folderNode.folders || []) nestedEls.push(renderPersonalFolderBranch(sub, depth + 1))
        const files = folderNode.files || []
        const showAll = expandedOverflowFolders.has(personalOverflowKey)
        const visibleFiles = showAll ? files : files.slice(0, TREE_LEAF_PAGE_LIMIT)
        for (const file of visibleFiles) {
          const displayName = file.filename || String(file.path || '').split('/').pop() || file.id
          const fileTooltip = formatTooltipPath(file.path || `${folderNode.path}/${displayName}`, displayName)
          const isFileActive = Boolean(activePersonalFileId && activePersonalFileId === file.id)
          nestedEls.push(
            h('button', {
              type: 'button', role: 'treeitem',
              class: `v5-tree-item-btn v5-tree-leaf-btn v5-tree-sub-file${isFileActive ? ' is-active' : ''}`,
              dataset: { personalFileId: file.id, fileId: file.id, depth: String(depth + 1), fullTooltip: fileTooltip },
              title: fileTooltip,
              on: { click: (e) => { e.stopPropagation?.(); onSelectFile?.(file, 'personal') } },
            }, [
              h('span', { class: 'v5-tree-item-l' }, [
                createTreeFileSvg(displayName, d),
                h('span', { class: 'v5-tree-fname', text: displayName }, [], d),
              ], d),
            ], d),
          )
        }
        if (!showAll && files.length > TREE_LEAF_PAGE_LIMIT) {
          const remain = files.length - TREE_LEAF_PAGE_LIMIT
          nestedEls.push(
            h('button', {
              type: 'button', class: 'v5-tree-more-btn', text: `+ 显示其余 ${remain} 份文件`,
              on: {
                click: (e) => {
                  e.stopPropagation?.()
                  expandedOverflowFolders.add(personalOverflowKey)
                  railInteractRev += 1
                  renderRail({ force: true })
                },
              },
            }, [], d),
          )
        }

        branchChildren.push(
          h('div', {
            class: 'v5-tree-children', role: 'group',
            dataset: { folderChildren: folderNode.path, depth: String(depth + 1) },
          }, nestedEls, d),
        )
      }

      return h('div', {
        class: `v5-tree-branch${isExpanded ? ' is-expanded' : ''}`, role: 'treeitem',
        'aria-expanded': String(isExpanded), dataset: { folderBranch: folderNode.path, depth: String(depth) },
      }, branchChildren, d)
    }

    if (personalTreeRoots.length > 0) {
      listItems.push(
        h('div', { class: 'v5-personal-tree', role: 'tree', 'aria-label': '个人空间目录树' },
          personalTreeRoots.map((rootNode) => renderPersonalFolderBranch(rootNode, 0)),
          d,
        ),
      )
    }

    if (filtered.looseFiles.length > 0) {
      const looseEls = filtered.looseFiles.map((file) => {
        const displayName = file.filename || String(file.path || '').split('/').pop() || file.id
        const fileTooltip = formatTooltipPath(file.path || displayName, displayName)
        const isFileActive = Boolean(activePersonalFileId && activePersonalFileId === file.id)
        return h('button', {
          type: 'button', role: 'treeitem',
          class: `v5-tree-item-btn v5-tree-leaf-btn v5-tree-sub-file${isFileActive ? ' is-active' : ''}`,
          dataset: { personalFileId: file.id, fileId: file.id, fullTooltip: fileTooltip }, title: fileTooltip,
          on: { click: (e) => { e.stopPropagation?.(); onSelectFile?.(file, 'personal') } },
        }, [
          h('span', { class: 'v5-tree-item-l' }, [
            createTreeFileSvg(displayName, d),
            h('span', { class: 'v5-tree-fname', text: displayName }, [], d),
          ], d),
        ], d)
      })
      listItems.push(h('div', { class: 'v5-personal-loose-section' }, looseEls, d))
    }

    children.push(h('div', { class: 'v5-personal-mini-list' }, listItems, d))
    return children
  }

  function renderQuotaMicroBarU1(d, u1) {
    const toneClass = u1.tone === 'zero' ? ' is-zero' : u1.tone === 'low' ? ' is-low' : ''
    return h('button', {
      id: 'v5-rail-quota-u1',
      type: 'button',
      class: 'v5-rail-quota-u1',
      dataset: { quotaTone: u1.tone },
      title: '点击打开套餐与透明用量弹窗',
      'aria-label': `${u1.label} ${u1.valText}，点击查看套餐与透明用量`,
      on: { click: openBillingModalFromRail },
    }, [
      h('div', { class: 'v5-rq-top' }, [
        h('span', { class: 'v5-rq-lbl', text: u1.label }, [], d),
        h('span', { id: 'v5-rail-u1-val', class: `v5-rq-val${toneClass}`, text: u1.valText }, [], d),
      ], d),
      h('div', { class: 'v5-rq-track', 'aria-hidden': 'true' }, [
        h('div', {
          id: 'v5-rail-u1-fill',
          class: `v5-rq-fill${toneClass}`,
          style: { width: `${Math.max(0, Math.min(100, u1.fillPct))}%` },
        }, [], d),
      ], d),
    ], d)
  }

  function renderRail({ force = false } = {}) {
    const d = getDoc()
    if (!d || !railMountEl) return

    const repos = getActiveEngineeringRepos()
    const personalCount = Array.isArray(state.personalSpaceFiles) ? state.personalSpaceFiles.length : 0
    const isPersonal = state.activeSpace === 'personal'
    const rawQuery = String(state.railSearchQuery || '')
    const u1 = resolveRailQuotaU1Snapshot()
    const reposSig = repos.map((p) => `${p.id}:${p.title || ''}`).join('|')
    const updatedSig = Object.keys(state.previewUpdatedProjectIds || {}).sort().join(',')
    const filesSig = isPersonal
      ? `${personalCount}:${computeFilesFastSignature(state.personalSpaceFiles)}:${state.personalSpaceGroups?.length || 0}:${state.personalSpaceLooseFiles?.length || 0}:${state.personalSpaceUploadErrors?.length || 0}`
      : computeFilesFastSignature(getPreviewFiles())
    const u1Sig = `${u1.valText}:${u1.fillPct}:${u1.tone}`
    const nextRailSig = `${isPersonal ? 1 : 0}|${state.railCollapsed ? 1 : 0}|${rawQuery}|${getPreviewProjectId() || ''}|${reposSig}|${updatedSig}|${filesSig}|${activePersonalFolder || ''}|${u1Sig}|${railInteractRev}`
    if (!force && nextRailSig === lastRailSig && railMountEl.childNodes?.length > 0) return false
    lastRailSig = nextRailSig

    const prevInput = d.getElementById?.('v5-rail-search-input')
    const hadFocus = Boolean(prevInput && d.activeElement && d.activeElement === prevInput)
    const prevRailBody = d.getElementById?.('v5-rail-body')
    const prevScrollTop = typeof prevRailBody?.scrollTop === 'number' ? prevRailBody.scrollTop : 0
    clearEl(railMountEl)

    const segSwitcher = h('div', { class: 'v5-rail-space-seg', role: 'tablist', 'aria-label': '切换工程仓库与个人空间' }, [
      h('button', {
        id: 'v5-rail-tab-repo', type: 'button', role: 'tab',
        class: `v5-rail-sp-tab${!isPersonal ? ' is-active' : ''}`,
        'aria-selected': String(!isPersonal), dataset: { spaceMode: 'repo' },
        on: { click: () => onSwitchSpace?.('repo') },
      }, [h('span', { text: '工程仓库' }, [], d), h('span', { class: 'v5-rail-sp-cnt', text: String(repos.length) }, [], d)], d),
      h('button', {
        id: 'v5-rail-tab-personal', type: 'button', role: 'tab',
        class: `v5-rail-sp-tab${isPersonal ? ' is-active' : ''}`,
        'aria-selected': String(isPersonal), dataset: { spaceMode: 'personal' },
        on: { click: () => onSwitchSpace?.('personal') },
      }, [h('span', { text: '个人空间' }, [], d), h('span', { id: 'v5-rail-personal-cnt', class: 'v5-rail-sp-cnt', text: String(personalCount) }, [], d)], d),
    ], d)

    const searchInput = h('input', {
      id: 'v5-rail-search-input', type: 'text', class: 'v5-rail-search-input',
      placeholder: '检索文件或目录…', 'aria-label': '检索文件或目录', value: rawQuery,
      on: { input: (e) => onSearchChange?.(e.target.value) },
    }, [], d)

    const switcherWrap = h('div', { class: 'v5-rail-switcher-wrap' }, [
      segSwitcher,
      h('div', { class: 'v5-rail-search-wrap' }, [
        createSearchSvg('v5-search-ico', d),
        searchInput,
        h('button', {
          id: 'v5-rail-search-clear', type: 'button',
          class: `v5-rail-search-clear${rawQuery ? '' : ' is-hidden'}`,
          'aria-label': '清空检索', text: '×',
          on: { click: () => onSearchChange?.('') },
        }, [], d),
      ], d),
    ], d)

    const bodyChildren = isPersonal
      ? renderPersonalListBody(d, rawQuery)
      : renderRepoListBody(d, repos, rawQuery)

    const railBodyEl = h('div', { id: 'v5-rail-body', class: 'v5-rail-body' }, bodyChildren, d)
    const quotaMicroBarEl = renderQuotaMicroBarU1(d, u1)
    railMountEl.appendChild(h('aside', {
      id: 'v5-space-rail',
      class: `v5-space-rail${state.railCollapsed ? ' is-collapsed' : ''}`,
      'aria-label': '双空间目录树',
    }, [switcherWrap, railBodyEl, quotaMicroBarEl], d))

    if (prevScrollTop > 0 && railBodyEl) railBodyEl.scrollTop = prevScrollTop
    if (hadFocus && typeof searchInput.focus === 'function') {
      searchInput.focus()
      if (typeof searchInput.setSelectionRange === 'function') searchInput.setSelectionRange(rawQuery.length, rawQuery.length)
    }
    activeItemEl = railMountEl.querySelector?.('.v5-tree-leaf-btn.is-active') || null
    return true
  }

  function findLeafTarget(tab, fileId, space) {
    if (!railMountEl) return null
    if (space === 'personal') return fileId ? (railMountEl.querySelector?.(`[data-personal-file-id="${fileId}"]`) || railMountEl.querySelector?.(`[data-file-id="${fileId}"]`) || null) : null
    if (tab === 'brief') return railMountEl.querySelector?.('[data-tree-node="readme"]') || null
    if ((tab === 'doc' || tab === 'file') && fileId) return railMountEl.querySelector?.(`[data-file-id="${fileId}"]`) || null
    return null
  }

  function setActiveItem({
    tab = state.activeLeftTab || 'brief',
    fileId = state.activePreviewFile?.id || state.activeCanvasFileId || null,
    space = state.activeSpace || 'repo',
  } = {}) {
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

  return {
    sync: () => { renderSubbar(); if (!renderRail()) setActiveItem() },
    renderSubbar, renderRail, setActiveItem,
    getActivePersonalFolder: () => activePersonalFolder,
    setActivePersonalFolder: (folder) => { activePersonalFolder = folder || null; railInteractRev += 1; renderRail({ force: true }) },
    destroy: () => {
      cancelHoverPrefetch()
      if (hoverBound && railMountEl && typeof railMountEl.removeEventListener === 'function') {
        railMountEl.removeEventListener('mouseover', onRailMouseOver)
        railMountEl.removeEventListener('mouseout', onRailMouseOut)
        railMountEl.removeEventListener('mouseleave', cancelHoverPrefetch)
      }
      hoverBound = false
    },
  }
}
