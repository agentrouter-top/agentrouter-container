// Decoupled Dual-Space Left Rail (212px, 196px at <=1340px, collapsible) & Whisper 38px Subbar.
// - Top-of-rail segmented switcher `工程仓库 N | 个人空间 M` + whisper borderless subbar `工程仓库 / 个人空间`
// - Whisper 27px search filter + serene zero-match empty state (`edge-02b-empty-search.png`)
// - Multi-repo list + expanded repo tree (`README.md` + real folders) OR real Personal Space tree/groups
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
  createDocMiniSvg,
  createSearchSvg,
  createSidebarToggleSvg,
  h,
  resolveDoc,
} from './dom-utils.js'
import {
  filterPersonalSpaceData,
  getActiveEngineeringRepos,
  groupRepoFilesForTree,
  normalizeSearchQuery,
} from './space-filter.js'

export { filterPersonalSpaceData, groupRepoFilesForTree }

export function createDualSpaceRailController({
  subbarMountEl = null,
  railMountEl = null,
  doc = null,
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
} = {}) {
  const expandedFolders = new Set(['交付成稿'])
  let activePersonalFolder = null

  const getDoc = () => resolveDoc(doc)

  function renderSubbar() {
    const d = getDoc()
    if (!d || !subbarMountEl) return
    clearEl(subbarMountEl)

    const isPersonal = state.activeSpace === 'personal'
    const previewProj = getPreviewProject()
    const hasRepoActive = !isPersonal && Boolean(previewProj && previewProj.id)
    const isCollapsed = Boolean(state.railCollapsed)
    const swarmPosts = Number(state.swarmBoardState?.postCount || 0) || 0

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

    const spacePill = h('div', {
      id: 'v5-subbar-space-pill',
      class: 'v5-subbar-space-pill',
      role: 'tablist',
      'aria-label': '工程仓库与个人空间切换',
    }, [
      h('button', {
        id: 'v5-subbar-space-repo',
        type: 'button',
        class: `v5-subbar-sp-btn${!isPersonal ? ' is-active' : ''}`,
        role: 'tab',
        'aria-selected': String(!isPersonal),
        dataset: { spaceMode: 'repo' },
        text: '工程仓库',
        on: { click: () => onSwitchSpace?.('repo') },
      }, [], d),
      h('span', { class: 'v5-subbar-sp-slash', 'aria-hidden': 'true', text: '/' }, [], d),
      h('button', {
        id: 'v5-subbar-space-personal',
        type: 'button',
        class: `v5-subbar-sp-btn${isPersonal ? ' is-active' : ''}`,
        role: 'tab',
        'aria-selected': String(isPersonal),
        dataset: { spaceMode: 'personal' },
        text: '个人空间',
        on: { click: () => onSwitchSpace?.('personal') },
      }, [], d),
    ], d)

    let viewSlot
    let rightSlotContent = []

    if (isPersonal) {
      viewSlot = h('span', { class: 'v5-ribbon-view-label', text: '个人资料空间' }, [], d)
      const q = normalizeSearchQuery(state.railSearchQuery)
      const filtered = filterPersonalSpaceData(q)
      const errCount = Array.isArray(state.personalSpaceUploadErrors)
        ? state.personalSpaceUploadErrors.length
        : 0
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
          type: 'button',
          class: `v5-canvas-tab${tab === key ? ' is-active' : ''}`,
          role: 'tab',
          'aria-selected': String(tab === key),
          dataset: { leftTab: key },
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

      const verLabel =
        (state.activeReadme?.projectId === previewProj.id && state.activeReadme?.version) ||
        previewProj.latestVersion ||
        'v0.1'
      rightSlotContent = [
        h('button', {
          id: 'v5-subbar-ver-chip',
          type: 'button',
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
          type: 'button',
          class: 'v5-rail-empty-link',
          text: inPersonal ? '在工程仓库中检索 →' : '在个人空间中检索 →',
          on: { click: () => onSwitchSpace?.(inPersonal ? 'repo' : 'personal') },
        }, [], d),
        h('button', {
          type: 'button',
          class: 'v5-rail-empty-link is-muted',
          text: '清空筛选条件',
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
          id: 'v5-rail-zero-file-btn',
          type: 'button',
          class: 'v5-rail-empty-hint',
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

      const repoBtn = h('button', {
        type: 'button',
        class: 'v5-repo-btn',
        dataset: { repoId: repo.id },
        title: repo.title || '未命名工程',
        on: { click: () => onSelectRepo?.(repo.id) },
      }, [
        h('span', { class: `v5-repo-dot ${isActive ? 'is-filled' : hasUpdateDot ? 'is-updated' : 'is-hollow'}`, 'aria-hidden': 'true' }, [], d),
        h('span', { class: 'v5-repo-name', text: repo.title || '未命名工程' }, [], d),
      ], d)

      const archiveBtn = h('button', {
        type: 'button',
        class: 'v5-repo-act-btn',
        'aria-label': `归档工程 ${repo.title || ''}`,
        title: '归档此工程',
        on: {
          click: (e) => {
            e.stopPropagation?.()
            onOpenConfirmPopover?.({
              anchorEl: archiveBtn,
              title: `归档《${repo.title || '此工程'}》？`,
              description: '归档后将释放活跃工程名额，历史文件与版本快照均完整保留，可随时恢复。',
              confirmLabel: '确认归档',
              cancelLabel: '取消',
              tone: 'safe',
              align: 'left',
              compact: true,
              onConfirm: () => onArchiveRepo?.(repo.id, repo),
            })
          },
        },
      }, [createArchiveMiniSvg(d)], d)

      const wrapChildren = [
        h('div', { class: `v5-repo-row-box${isActive ? ' is-active' : ''}` }, [repoBtn, archiveBtn], d),
      ]

      if (isActive) {
        const treeChildren = [
          h('button', {
            type: 'button',
            class: `v5-tree-item-btn${state.activeLeftTab === 'brief' ? ' is-active' : ''}`,
            dataset: { treeNode: 'readme' },
            on: { click: () => onSelectLeftTab?.('brief') },
          }, [
            h('span', { class: 'v5-tree-item-l' }, [
              createDocMiniSvg(d),
              h('span', { class: 'v5-tree-fname mono', text: 'README.md' }, [], d),
            ], d),
          ], d),
        ]

        for (const grp of groupRepoFilesForTree(previewFiles)) {
          const matchingFiles = q
            ? grp.files.filter((f) => `${f.filename || ''} ${f.path || ''}`.toLowerCase().includes(q) || grp.name.toLowerCase().includes(q))
            : grp.files
          if (q && matchingFiles.length === 0) continue

          const isExpanded = Boolean(q) || expandedFolders.has(grp.name) || grp.isDeliverable
          treeChildren.push(
            h('button', {
              type: 'button',
              class: 'v5-tree-item-btn',
              dataset: { folder: grp.name },
              on: {
                click: () => {
                  if (expandedFolders.has(grp.name)) expandedFolders.delete(grp.name)
                  else expandedFolders.add(grp.name)
                  renderRail()
                },
              },
            }, [
              h('span', { class: 'v5-tree-item-l' }, [
                h('span', { class: `v5-tree-caret${isExpanded ? ' is-open' : ''}`, 'aria-hidden': 'true', text: isExpanded ? '▾' : '▸' }, [], d),
                h('span', { class: 'v5-tree-fname', text: grp.name }, [], d),
              ], d),
              h('span', { class: 'v5-tree-fnum', text: String(matchingFiles.length) }, [], d),
            ], d),
          )

          if (isExpanded) {
            for (const f of matchingFiles.slice(0, 30)) {
              const isFileActive = state.activeLeftTab === 'doc' && activeFileId && activeFileId === f.id
              treeChildren.push(
                h('button', {
                  type: 'button',
                  class: `v5-tree-sub-file${isFileActive ? ' is-active' : ''}`,
                  dataset: { fileId: f.id },
                  title: f.filename || f.path || '',
                  text: f.filename || f.path || f.id,
                  on: { click: () => onSelectFile?.(f, 'repo') },
                }, [], d),
              )
            }
          }
        }
        wrapChildren.push(h('div', { class: 'v5-repo-tree' }, treeChildren, d))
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
          id: 'v5-rail-fail-cue',
          type: 'button',
          class: 'v5-rail-fail-cue',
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
          id: 'v5-rail-upload-personal-btn',
          type: 'button',
          class: 'v5-rail-empty-hint',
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

    const listItems = [
      h('button', {
        type: 'button',
        class: `v5-personal-mini-item${activePersonalFolder === null ? ' is-top' : ''}`,
        on: { click: () => { activePersonalFolder = null; renderRail(); onSelectPersonalFolder?.(null) } },
      }, [
        h('span', { class: 'v5-personal-mini-name', text: '全部原始资料' }, [], d),
        h('span', { class: 'v5-personal-mini-cnt', text: String(filtered.matchedCount) }, [], d),
      ], d),
    ]

    for (const grp of filtered.groups) {
      const isSelected = activePersonalFolder === grp.folder
      listItems.push(
        h('button', {
          type: 'button',
          class: `v5-personal-mini-item${isSelected ? ' is-top' : ''}`,
          dataset: { personalFolder: grp.folder },
          on: {
            click: () => {
              activePersonalFolder = isSelected ? null : grp.folder
              renderRail()
              onSelectPersonalFolder?.(activePersonalFolder)
            },
          },
        }, [
          h('span', { class: 'v5-personal-mini-name', text: `${grp.folder}/` }, [], d),
          h('span', { class: 'v5-personal-mini-cnt', text: String(grp.fileCount || grp.files?.length || 0) }, [], d),
        ], d),
      )
    }

    for (const file of filtered.looseFiles) {
      listItems.push(
        h('button', {
          type: 'button',
          class: 'v5-personal-mini-item',
          dataset: { personalFileId: file.id },
          on: { click: () => onSelectFile?.(file, 'personal') },
        }, [
          h('span', { class: 'v5-personal-mini-name', text: file.filename || file.path || file.id }, [], d),
          h('span', { class: 'v5-personal-mini-cnt', text: '1' }, [], d),
        ], d),
      )
    }

    children.push(h('div', { class: 'v5-personal-mini-list' }, listItems, d))
    return children
  }

  function renderRail() {
    const d = getDoc()
    if (!d || !railMountEl) return
    const prevInput = d.getElementById?.('v5-rail-search-input')
    const hadFocus = Boolean(prevInput && d.activeElement && d.activeElement === prevInput)
    clearEl(railMountEl)

    const repos = getActiveEngineeringRepos()
    const personalCount = Array.isArray(state.personalSpaceFiles) ? state.personalSpaceFiles.length : 0
    const isPersonal = state.activeSpace === 'personal'
    const rawQuery = String(state.railSearchQuery || '')

    const segSwitcher = h('div', { class: 'v5-rail-space-seg', role: 'tablist', 'aria-label': '切换工程仓库与个人空间' }, [
      h('button', {
        id: 'v5-rail-tab-repo',
        type: 'button',
        class: `v5-rail-sp-tab${!isPersonal ? ' is-active' : ''}`,
        role: 'tab',
        'aria-selected': String(!isPersonal),
        dataset: { spaceMode: 'repo' },
        on: { click: () => onSwitchSpace?.('repo') },
      }, [h('span', { text: '工程仓库' }, [], d), h('span', { class: 'v5-rail-sp-cnt', text: String(repos.length) }, [], d)], d),
      h('button', {
        id: 'v5-rail-tab-personal',
        type: 'button',
        class: `v5-rail-sp-tab${isPersonal ? ' is-active' : ''}`,
        role: 'tab',
        'aria-selected': String(isPersonal),
        dataset: { spaceMode: 'personal' },
        on: { click: () => onSwitchSpace?.('personal') },
      }, [h('span', { text: '个人空间' }, [], d), h('span', { id: 'v5-rail-personal-cnt', class: 'v5-rail-sp-cnt', text: String(personalCount) }, [], d)], d),
    ], d)

    const searchInput = h('input', {
      id: 'v5-rail-search-input',
      type: 'text',
      class: 'v5-rail-search-input',
      placeholder: '检索文件或目录…',
      'aria-label': '检索文件或目录',
      value: rawQuery,
      on: { input: (e) => onSearchChange?.(e.target.value) },
    }, [], d)

    const switcherWrap = h('div', { class: 'v5-rail-switcher-wrap' }, [
      segSwitcher,
      h('div', { class: 'v5-rail-search-wrap' }, [
        createSearchSvg('v5-search-ico', d),
        searchInput,
        h('button', {
          id: 'v5-rail-search-clear',
          type: 'button',
          class: `v5-rail-search-clear${rawQuery ? '' : ' is-hidden'}`,
          'aria-label': '清空检索',
          text: '×',
          on: { click: () => onSearchChange?.('') },
        }, [], d),
      ], d),
    ], d)

    const bodyChildren = isPersonal
      ? renderPersonalListBody(d, rawQuery)
      : renderRepoListBody(d, repos, rawQuery)

    const footBtn = h('button', {
      id: 'v5-rail-foot-switch',
      type: 'button',
      class: 'v5-rail-foot-btn',
      on: { click: () => onSwitchSpace?.(isPersonal ? 'repo' : 'personal') },
    }, [
      h('span', { text: isPersonal ? `返回工程仓库 (${repos.length})` : `前往个人空间 (${personalCount})` }, [], d),
      h('span', { class: 'v5-rail-foot-arrow', 'aria-hidden': 'true', text: '→' }, [], d),
    ], d)

    railMountEl.appendChild(h('aside', {
      id: 'v5-space-rail',
      class: `v5-space-rail${state.railCollapsed ? ' is-collapsed' : ''}`,
      'aria-label': '双空间目录树',
    }, [
      switcherWrap,
      h('div', { id: 'v5-rail-body', class: 'v5-rail-body' }, bodyChildren, d),
      h('div', { class: 'v5-rail-foot-switch' }, [footBtn], d),
    ], d))

    if (hadFocus && typeof searchInput.focus === 'function') {
      searchInput.focus()
      if (typeof searchInput.setSelectionRange === 'function') {
        searchInput.setSelectionRange(rawQuery.length, rawQuery.length)
      }
    }
  }

  return {
    sync: () => { renderSubbar(); renderRail() },
    renderSubbar,
    renderRail,
    getActivePersonalFolder: () => activePersonalFolder,
    setActivePersonalFolder: (folder) => { activePersonalFolder = folder || null; renderRail() },
  }
}
