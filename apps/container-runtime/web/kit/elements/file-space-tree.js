// Reusable Platform Module: Unified `AgentTeam`-Style File Space Tree (`web/kit/elements/file-space-tree.js`)
// Pure-data, 100% recipe-agnostic, strictly DOM-node constructed (createElement/textContent only).
// Design North Star: Visualization First, Manipulation via Agent — calm collapsible multi-project &
// nested-folder visual structure with proportional count/size cues, click-to-preview, silent drag-drop
// compatibility, zero shared-space tab splits, zero always-on download buttons (hover-only `⋯` overflow).

import {
  buildDirectoryTree,
  buildFileSpaceRoots,
  filterFileSpaceRoots,
  formatSpaceBytes,
  getFileSpaceTypeBadge,
  isHiddenSpaceSystemFile,
} from './file-space-tree-model.js'

export {
  buildDirectoryTree,
  buildFileSpaceRoots,
  filterFileSpaceRoots,
  formatSpaceBytes,
  getFileSpaceTypeBadge,
  isHiddenSpaceSystemFile,
}

const DEFAULT_PAGE_SIZE = 60

const ICONS = {
  folder: 'M2.5 5.5A1.5 1.5 0 0 1 4 4h3.1l1.4 1.5H16A1.5 1.5 0 0 1 17.5 7v7.5A1.5 1.5 0 0 1 16 16H4a1.5 1.5 0 0 1-1.5-1.5v-9z',
  folderOpen: 'M2.5 5.5A1.5 1.5 0 0 1 4 4h3.1l1.4 1.5H15.5A1.5 1.5 0 0 1 17 7v1.2H5.2a1.5 1.5 0 0 0-1.45 1.12L2.5 14.5v-9zm1.25 10.5L5.2 9.8a1 1 0 0 1 .97-.75H17.4a.8.8 0 0 1 .78.98l-1.15 4.8A1.5 1.5 0 0 1 15.57 16H3.75z',
  projectRoot: 'M3 5.5A1.5 1.5 0 0 1 4.5 4h3.2l1.3 1.5H15.5A1.5 1.5 0 0 1 17 7v7.5A1.5 1.5 0 0 1 15.5 16h-11A1.5 1.5 0 0 1 3 14.5v-9z',
  sharedRoot: 'M4 4.5h12a1.5 1.5 0 0 1 1.5 1.5v8a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 14V6A1.5 1.5 0 0 1 4 4.5zm0 3.5h12',
  chevron: 'M7.5 5.5L12.5 10l-5 4.5',
  search: 'M9 3.5a5.5 5.5 0 1 0 3.5 9.75l3.5 3.5',
  more: 'M5 10a1 1 0 1 1 0 .01M10 10a1 1 0 1 1 0 .01M15 10a1 1 0 1 1 0 .01',
  download: 'M10 3.5v8.5M6.75 9L10 12.25 13.25 9M4.25 14.75v.75a1 1 0 0 0 1 1h9.5a1 1 0 0 0 1-1v-.75',
  preview: 'M2.5 10s2.8-4.5 7.5-4.5 7.5 4.5 7.5 4.5-2.8 4.5-7.5 4.5S2.5 10 2.5 10zm7.5 2a2 2 0 1 0 0-4 2 2 0 0 0 0 4z',
  linkChat: 'M4.5 5.5h11a1.5 1.5 0 0 1 1.5 1.5v5.5a1.5 1.5 0 0 1-1.5 1.5H9l-3.5 2.5V14H4.5A1.5 1.5 0 0 1 3 12.5V7a1.5 1.5 0 0 1 1.5-1.5z',
  expandAll: 'M6.5 7.5L10 4l3.5 3.5M6.5 12.5L10 16l3.5-3.5',
  collapseAll: 'M6.5 4.5L10 8l3.5-3.5M6.5 15.5L10 12l3.5 3.5',
}

function el(doc, tag, className = '', text = '') {
  const node = doc.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}

function createIconSvg(doc, pathD, extraClass = '') {
  if (typeof doc.createElementNS !== 'function') {
    return el(doc, 'span', `ui-icon fst-icon${extraClass ? ` ${extraClass}` : ''}`)
  }
  const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 20 20')
  svg.setAttribute('aria-hidden', 'true')
  svg.classList.add('ui-icon', 'fst-icon')
  if (extraClass) svg.classList.add(extraClass)
  const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path')
  for (const [k, v] of [['d', pathD], ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '1.55'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round']]) {
    path.setAttribute(k, v)
  }
  svg.appendChild(path)
  return svg
}

function appendProportionMeter(doc, parent, sharePct, extraClass = '') {
  const meter = el(doc, 'span', `fst-proportion-track${extraClass ? ` ${extraClass}` : ''}`)
  meter.setAttribute('aria-hidden', 'true')
  const fill = el(doc, 'span', 'fst-proportion-fill')
  fill.style.width = `${sharePct}%`
  meter.appendChild(fill)
  parent.appendChild(meter)
}

/**
 * Create the reusable Unified Modular File Space Tree element (`AgentTeam`-style root + multi-level folders).
 */
export function createFileSpaceTree({
  title = '文件空间',
  showTitle = true,
  workspaceTree = null,
  projects = [],
  activeProject = null,
  files = [],
  sharedSpaces = { studioFiles: [], customerFiles: [] },
  uploadingFiles = [],
  activeFileId = null,
  initialQuery = '',
  pageSize = DEFAULT_PAGE_SIZE,
  maxProjectStorageBytes = 0,
  isPreviewable = null,
  getDownloadUrl = null,
  onSelectFile = null,
  onSelectRoot = null,
  onAskAgentForDownload = null,
  doc = typeof document !== 'undefined' ? document : null,
} = {}) {
  if (!doc) return null

  let currentOpts = {
    title,
    workspaceTree,
    projects,
    activeProject,
    files,
    sharedSpaces,
    uploadingFiles,
    activeFileId,
    pageSize: Math.max(10, Number(pageSize) || DEFAULT_PAGE_SIZE),
    maxProjectStorageBytes: Number(maxProjectStorageBytes) || 0,
    isPreviewable,
    getDownloadUrl,
    onSelectFile,
    onSelectRoot,
    onAskAgentForDownload,
  }

  let searchQuery = String(initialQuery || '')
  let roots = []
  const expandedKeys = new Set()
  const folderPageLimits = new Map()
  let openOverflowMenu = null
  let destroyed = false

  function closeOverflowMenu() {
    if (!openOverflowMenu) return
    openOverflowMenu.menuEl.classList.add('hidden')
    openOverflowMenu.menuEl.setAttribute('aria-hidden', 'true')
    openOverflowMenu.triggerEl.setAttribute('aria-expanded', 'false')
    openOverflowMenu.rowEl.classList.remove('is-menu-open')
    openOverflowMenu = null
  }

  const onDocClick = (e) => {
    if (!openOverflowMenu) return
    const target = e?.target
    if (
      target &&
      (openOverflowMenu.menuEl.contains?.(target) || openOverflowMenu.triggerEl.contains?.(target))
    ) {
      return
    }
    closeOverflowMenu()
  }

  const onDocKeyDown = (e) => {
    if (e?.key === 'Escape' && openOverflowMenu) {
      closeOverflowMenu()
    }
  }

  doc.addEventListener?.('click', onDocClick)
  doc.addEventListener?.('keydown', onDocKeyDown)

  // Root shell
  const container = el(doc, 'section', 'fst-root space-drop-target')
  container.dataset.dropScope = 'project'
  container.setAttribute('aria-label', title)

  // 1. Compact Header (`文件空间` + summary pill + quiet expand/collapse toggle)
  const header = el(doc, 'header', `fst-header${showTitle ? '' : ' is-compact-header'}`)
  const titleGroup = el(doc, 'div', 'fst-title-group')
  const heading = el(doc, 'h4', `fst-title${showTitle ? '' : ' hidden'}`, title)
  const summaryPill = el(doc, 'span', 'fst-summary-pill')
  titleGroup.append(heading, summaryPill)

  const headerActions = el(doc, 'div', 'fst-header-actions')
  const toggleAllBtn = el(doc, 'button', 'fst-icon-btn fst-toggle-all-btn')
  toggleAllBtn.type = 'button'
  toggleAllBtn.setAttribute('aria-label', '展开或收起全部目录')
  toggleAllBtn.title = '展开全部目录'
  toggleAllBtn.appendChild(createIconSvg(doc, ICONS.expandAll))
  headerActions.appendChild(toggleAllBtn)
  header.append(titleGroup, headerActions)

  // 2. Clean Search Bar (`快速过滤文件名或目录…`)
  const searchWrap = el(doc, 'div', 'fst-search-wrap')
  const searchIcon = createIconSvg(doc, ICONS.search, 'fst-search-icon')
  const searchInput = el(doc, 'input', 'fst-search-input')
  searchInput.type = 'search'
  searchInput.placeholder = '快速过滤文件名或目录…'
  searchInput.setAttribute('aria-label', '快速过滤文件名或目录')
  searchInput.value = searchQuery

  const clearSearchBtn = el(doc, 'button', `fst-search-clear${searchQuery ? '' : ' hidden'}`, '×')
  clearSearchBtn.type = 'button'
  clearSearchBtn.setAttribute('aria-label', '清空搜索')
  clearSearchBtn.addEventListener('click', () => {
    searchQuery = ''
    searchInput.value = ''
    clearSearchBtn.classList.add('hidden')
    renderTreeBody()
    searchInput.focus?.()
  })

  searchInput.addEventListener('input', () => {
    searchQuery = String(searchInput.value || '')
    clearSearchBtn.classList.toggle('hidden', !searchQuery)
    renderTreeBody()
  })
  searchWrap.append(searchIcon, searchInput, clearSearchBtn)

  // 3. Subtle drag-drop & Agent-first hint
  const hintBar = el(doc, 'div', 'fst-hint-bar')
  const hintText = el(
    doc,
    'span',
    'fst-hint-text',
    '拖入文件或文件夹即可自由收件 · 顾问会自动归类到项目文件夹',
  )
  const storagePill = el(doc, 'span', 'fst-storage-pill space-storage-usage hidden')
  hintBar.append(hintText, storagePill)

  // 4. Tree Body
  const treeBody = el(doc, 'div', 'fst-tree')
  treeBody.setAttribute('role', 'tree')
  treeBody.setAttribute('aria-label', '统一文件空间目录树')

  container.append(header, searchWrap, hintBar, treeBody)

  function seedDefaultExpansion(rootList) {
    const activeRoot = rootList.find((r) => r.isActive) || rootList[0]
    if (activeRoot) {
      expandedKeys.add(activeRoot.id)
      // Auto-expand top-level folders only if there are <= 2 folders and small file count;
      // for dense 356-file projects with 4+ folders, keep top-level folders collapsed cleanly so structure shines!
      const topFolders = activeRoot.tree?.folders || []
      if (topFolders.length === 1 && activeRoot.fileCount <= 40) {
        expandedKeys.add(topFolders[0].key)
      }
    }
  }

  function resolveDownloadHref(file, root) {
    if (typeof currentOpts.getDownloadUrl === 'function') {
      const url = currentOpts.getDownloadUrl(file, root)
      if (url) return url
    }
    if (file.downloadUrl) return file.downloadUrl
    if (file.spaceScope === 'shared_customer' || file.spaceScope === 'shared_studio') {
      return `/api/container/v1/spaces/shared/files/${encodeURIComponent(file.id)}/content`
    }
    const pid = file.projectId || root?.projectId || currentOpts.activeProject?.id
    if (pid && file.id) {
      return `/api/container/v1/projects/${encodeURIComponent(pid)}/files/${encodeURIComponent(file.id)}/download`
    }
    return '#'
  }

  function collectAllFolderKeys(rootList) {
    const keys = []
    const walk = (folder) => {
      if (folder.relPath) keys.push(folder.key)
      for (const sub of folder.folders) walk(sub)
    }
    for (const r of rootList) {
      keys.push(r.id)
      walk(r.tree)
    }
    return keys
  }

  function syncToggleAllButton() {
    const allKeys = collectAllFolderKeys(roots)
    const allExpanded = allKeys.length > 0 && allKeys.every((k) => expandedKeys.has(k))
    toggleAllBtn.title = allExpanded ? '收起全部目录' : '展开全部目录'
    toggleAllBtn.setAttribute('aria-pressed', String(allExpanded))
    toggleAllBtn.replaceChildren(
      createIconSvg(doc, allExpanded ? ICONS.collapseAll : ICONS.expandAll),
    )
  }

  toggleAllBtn.addEventListener('click', () => {
    const allKeys = collectAllFolderKeys(roots)
    const allExpanded = allKeys.length > 0 && allKeys.every((k) => expandedKeys.has(k))
    if (allExpanded) {
      collapseAll()
    } else {
      expandAll()
    }
  })

  function buildFileRow(file, root, depth) {
    const canPreview =
      typeof currentOpts.isPreviewable === 'function' ? Boolean(currentOpts.isPreviewable(file)) : true
    const isActive = Boolean(currentOpts.activeFileId && currentOpts.activeFileId === file.id)
    const downloadUrl = resolveDownloadHref(file, root)
    const badge = getFileSpaceTypeBadge(file.filename)

    const row = doc.createElement('div')
    row.className = `fst-file-row${isActive ? ' is-active' : ''}${canPreview ? ' is-previewable' : ''}`
    row.setAttribute('role', 'treeitem')
    row.setAttribute('aria-selected', String(isActive))
    row.dataset.fileId = file.id || ''
    row.dataset.projectId = root.projectId || ''
    row.dataset.spaceScope = file.spaceScope || (root.kind === 'shared' ? 'shared_customer' : 'project')
    row.style.setProperty('--fst-depth', String(depth))

    const mainBtn = el(doc, 'button', 'fst-file-main')
    mainBtn.type = 'button'
    mainBtn.title = file.path && file.path !== file.filename
      ? `${file.path} · ${formatSpaceBytes(file.bytes)}`
      : `${file.filename} · ${formatSpaceBytes(file.bytes)}`
    mainBtn.addEventListener('click', () => {
      closeOverflowMenu()
      currentOpts.onSelectFile?.(file, root)
    })

    const typeTag = el(doc, 'span', `space-file-type-tag fst-type-tag tone-${badge.tone}`, badge.tag)
    const nameEl = el(doc, 'span', 'fst-file-name', file.filename || file.path || '未命名文件')
    mainBtn.append(typeTag, nameEl)

    const verTag =
      file.version && !String(file.version).startsWith('draft:')
        ? file.version
        : String(file.version || '').startsWith('draft:')
          ? '草稿'
          : null
    if (verTag) mainBtn.appendChild(el(doc, 'span', 'fst-file-ver', verTag))
    mainBtn.appendChild(el(doc, 'span', 'fst-file-size', formatSpaceBytes(file.bytes)))

    // Hover-only subtle `⋯` overflow menu (ZERO always-on download buttons on rows!)
    const overflowWrap = el(doc, 'div', 'fst-overflow-wrap')
    const overflowBtn = el(doc, 'button', 'fst-overflow-trigger')
    overflowBtn.type = 'button'
    overflowBtn.setAttribute('aria-label', `更多操作：${file.filename}`)
    overflowBtn.setAttribute('aria-haspopup', 'menu')
    overflowBtn.setAttribute('aria-expanded', 'false')
    overflowBtn.title = '更多操作'
    overflowBtn.appendChild(createIconSvg(doc, ICONS.more))

    const menu = el(doc, 'div', 'fst-overflow-menu hidden')
    menu.setAttribute('role', 'menu')
    menu.setAttribute('aria-hidden', 'true')

    const addMenuButton = (cls, icon, label, handler) => {
      const btn = el(doc, 'button', `fst-overflow-item ${cls}`)
      btn.type = 'button'
      btn.setAttribute('role', 'menuitem')
      btn.append(createIconSvg(doc, icon), doc.createTextNode(label))
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        closeOverflowMenu()
        handler()
      })
      menu.appendChild(btn)
    }

    if (canPreview && typeof currentOpts.onSelectFile === 'function') {
      addMenuButton('is-preview', ICONS.preview, '在画布中预览', () => currentOpts.onSelectFile(file, root))
    }

    const dlItem = el(doc, 'a', 'fst-overflow-item is-download')
    dlItem.setAttribute('role', 'menuitem')
    dlItem.href = downloadUrl
    dlItem.setAttribute('download', file.filename || '')
    dlItem.target = '_blank'
    dlItem.rel = 'noopener'
    dlItem.append(createIconSvg(doc, ICONS.download), doc.createTextNode('下载原文件'))
    dlItem.addEventListener('click', (e) => {
      e.stopPropagation()
      closeOverflowMenu()
    })
    menu.appendChild(dlItem)

    if (typeof currentOpts.onAskAgentForDownload === 'function') {
      addMenuButton('is-ask-agent', ICONS.linkChat, '让顾问发送下载链接', () =>
        currentOpts.onAskAgentForDownload(file, root),
      )
    }

    overflowBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      const alreadyOpen = openOverflowMenu?.menuEl === menu
      closeOverflowMenu()
      if (!alreadyOpen) {
        menu.classList.remove('hidden')
        menu.setAttribute('aria-hidden', 'false')
        overflowBtn.setAttribute('aria-expanded', 'true')
        row.classList.add('is-menu-open')
        openOverflowMenu = { menuEl: menu, triggerEl: overflowBtn, rowEl: row }
      }
    })

    overflowWrap.append(overflowBtn, menu)
    row.append(mainBtn, overflowWrap)
    return row
  }

  function buildUploadRow(up, depth) {
    const row = el(doc, 'div', `fst-file-row is-uploading status-${up.status || 'uploading'}`)
    row.style.setProperty('--fst-depth', String(depth))
    const badge = getFileSpaceTypeBadge(up.name)
    row.append(
      el(doc, 'span', `space-file-type-tag fst-type-tag tone-${badge.tone}`, badge.tag),
      el(doc, 'span', 'fst-file-name', up.name || '上传中…'),
      el(
        doc,
        'span',
        'fst-upload-status',
        up.status === 'error' ? up.errorMessage || '上传失败' : up.status === 'done' ? '已同步' : '同步中…',
      ),
    )
    return row
  }

  function appendPaginatedFiles(parentEl, { pageKey, fileList, root, depth }) {
    const total = fileList.length
    if (total === 0) return

    const limit = Math.min(total, folderPageLimits.get(pageKey) || currentOpts.pageSize)
    let rendered = 0

    const renderSlice = (start, end) => {
      const stop = Math.min(end, total)
      for (let i = start; i < stop; i += 1) {
        parentEl.appendChild(buildFileRow(fileList[i], root, depth))
      }
      rendered = stop
    }

    renderSlice(0, limit)

    if (rendered < total) {
      const moreBtn = doc.createElement('button')
      moreBtn.type = 'button'
      moreBtn.className = 'fst-load-more'
      moreBtn.style.setProperty('--fst-depth', String(depth))
      const syncLabel = () => {
        moreBtn.textContent = `展开其余 ${total - rendered} 份文件`
      }
      syncLabel()
      moreBtn.addEventListener('click', () => {
        const nextEnd = Math.min(rendered + currentOpts.pageSize, total)
        folderPageLimits.set(pageKey, nextEnd)
        moreBtn.remove()
        renderSlice(rendered, nextEnd)
        if (rendered < total) {
          syncLabel()
          parentEl.appendChild(moreBtn)
        }
      })
      parentEl.appendChild(moreBtn)
    }
  }

  function buildFolderBranch(folder, root, depth, maxSiblingCount, autoExpandedKeys) {
    const isExpanded = expandedKeys.has(folder.key) || autoExpandedKeys.has(folder.key)
    const sharePct =
      maxSiblingCount > 0
        ? Math.max(6, Math.min(100, Math.round((folder.fileCount / maxSiblingCount) * 100)))
        : 0

    const branch = doc.createElement('div')
    branch.className = `fst-branch${isExpanded ? ' is-expanded' : ''}`
    branch.dataset.folderKey = folder.key
    branch.dataset.folderPath = folder.relPath

    const rowBtn = doc.createElement('button')
    rowBtn.type = 'button'
    rowBtn.className = `fst-folder-row${isExpanded ? ' is-expanded' : ''}`
    rowBtn.setAttribute('role', 'treeitem')
    rowBtn.setAttribute('aria-expanded', String(isExpanded))
    rowBtn.style.setProperty('--fst-depth', String(depth))

    const chevron = createIconSvg(doc, ICONS.chevron, 'fst-chevron')
    const glyph = createIconSvg(doc, isExpanded ? ICONS.folderOpen : ICONS.folder, 'fst-folder-glyph')
    const labelEl = el(doc, 'span', 'fst-folder-name', folder.name)
    labelEl.title = folder.relPath || folder.name

    const statsWrap = el(doc, 'span', 'fst-folder-stats')
    if (folder.fileCount > 0 && maxSiblingCount > 1) {
      appendProportionMeter(doc, statsWrap, sharePct)
    }
    statsWrap.appendChild(
      el(doc, 'span', 'fst-stat-pill', `${folder.fileCount} 份 · ${formatSpaceBytes(folder.totalBytes)}`),
    )

    rowBtn.append(chevron, glyph, labelEl, statsWrap)
    rowBtn.addEventListener('click', () => {
      closeOverflowMenu()
      if (expandedKeys.has(folder.key)) expandedKeys.delete(folder.key)
      else expandedKeys.add(folder.key)
      renderTreeBody()
    })

    branch.appendChild(rowBtn)

    if (isExpanded) {
      const childrenWrap = doc.createElement('div')
      childrenWrap.className = 'fst-children'
      childrenWrap.setAttribute('role', 'group')

      const childMaxCount = Math.max(1, ...folder.folders.map((sub) => sub.fileCount))
      for (const sub of folder.folders) {
        childrenWrap.appendChild(
          buildFolderBranch(sub, root, depth + 1, childMaxCount, autoExpandedKeys),
        )
      }
      appendPaginatedFiles(childrenWrap, {
        pageKey: folder.key,
        fileList: folder.files,
        root,
        depth: depth + 1,
      })

      branch.appendChild(childrenWrap)
    }

    return branch
  }

  function buildRootBranch(root, maxRootCount, autoExpandedKeys) {
    const isExpanded = expandedKeys.has(root.id) || autoExpandedKeys.has(root.id)
    const isShared = root.kind === 'shared'
    const sharePct =
      maxRootCount > 0 && root.fileCount > 0
        ? Math.max(8, Math.min(100, Math.round((root.fileCount / maxRootCount) * 100)))
        : 0

    const group = doc.createElement('div')
    group.className = `fst-root-node kind-${root.kind}${root.isActive ? ' is-active-project' : ''}${isExpanded ? ' is-expanded' : ''}`
    group.dataset.rootId = root.id
    group.dataset.rootKind = root.kind
    if (root.slug) group.dataset.rootSlug = root.slug

    const rootBtn = doc.createElement('button')
    rootBtn.type = 'button'
    rootBtn.className = `fst-root-row${isExpanded ? ' is-expanded' : ''}`
    rootBtn.setAttribute('role', 'treeitem')
    rootBtn.setAttribute('aria-expanded', String(isExpanded))

    const chevron = createIconSvg(doc, ICONS.chevron, 'fst-chevron')
    const glyph = createIconSvg(doc, isShared ? ICONS.sharedRoot : ICONS.projectRoot, 'fst-root-glyph')
    const nameWrap = el(doc, 'span', 'fst-root-label-wrap')

    if (root.isActive) {
      const dot = el(doc, 'span', 'fst-active-dot')
      dot.setAttribute('aria-hidden', 'true')
      nameWrap.appendChild(dot)
    }

    const nameEl = el(doc, 'span', 'fst-root-name', root.name)
    nameEl.title = root.name
    nameWrap.appendChild(nameEl)

    const statsWrap = el(doc, 'span', 'fst-folder-stats')
    if (sharePct > 0 && roots.length > 1) {
      appendProportionMeter(doc, statsWrap, sharePct, 'is-root-track')
    }
    statsWrap.appendChild(
      el(
        doc,
        'span',
        'fst-stat-pill is-root-pill',
        root.fileCount > 0 ? `${root.fileCount} 份 · ${formatSpaceBytes(root.totalBytes)}` : '空目录',
      ),
    )

    rootBtn.append(chevron, glyph, nameWrap, statsWrap)
    rootBtn.addEventListener('click', () => {
      closeOverflowMenu()
      if (expandedKeys.has(root.id)) expandedKeys.delete(root.id)
      else expandedKeys.add(root.id)
      currentOpts.onSelectRoot?.(root)
      renderTreeBody()
    })

    group.appendChild(rootBtn)

    if (isExpanded) {
      const body = doc.createElement('div')
      body.className = 'fst-root-children'
      body.setAttribute('role', 'group')

      const uploads = Array.isArray(root.uploads) ? root.uploads.slice(0, 20) : []
      for (const up of uploads) {
        body.appendChild(buildUploadRow(up, 1))
      }
      if (Array.isArray(root.uploads) && root.uploads.length > uploads.length) {
        const moreUp = doc.createElement('div')
        moreUp.className = 'fst-empty-inline'
        moreUp.textContent = `另有 ${root.uploads.length - uploads.length} 份资料正在同步…`
        body.appendChild(moreUp)
      }

      const subFolders = root.tree?.folders || []
      const rootFiles = root.tree?.files || []
      if (subFolders.length === 0 && rootFiles.length === 0 && uploads.length === 0) {
        const emptyInline = doc.createElement('div')
        emptyInline.className = 'fst-empty-inline'
        emptyInline.textContent = isShared
          ? '暂无通用资料'
          : '拖入文件或整个文件夹到这里，顾问会自动帮你归类整理'
        body.appendChild(emptyInline)
      } else {
        const maxFolderCount = Math.max(1, ...subFolders.map((f) => f.fileCount))
        const mixed = root.kind === 'project' && subFolders.length && rootFiles.length
        if (mixed) body.appendChild(el(doc, 'div', 'fst-bucket-title', '项目文件夹'))
        for (const folder of subFolders) {
          body.appendChild(buildFolderBranch(folder, root, 1, maxFolderCount, autoExpandedKeys))
        }
        if (mixed) body.appendChild(el(doc, 'div', 'fst-bucket-title is-inbox', '待整理来件 · 自由拖入'))
        appendPaginatedFiles(body, {
          pageKey: `${root.id}::root`,
          fileList: rootFiles,
          root,
          depth: 1,
        })
      }

      group.appendChild(body)
    }

    return group
  }

  function renderHeaderMeta() {
    const projectRoots = roots.filter((r) => r.kind === 'project')
    const totalFiles = roots.reduce((s, r) => s + r.fileCount, 0)
    const totalBytes = roots.reduce((s, r) => s + r.totalBytes, 0)

    const parts = []
    if (projectRoots.length > 0) parts.push(`${projectRoots.length} 个项目`)
    if (totalFiles > 0) parts.push(`${totalFiles} 份`)
    if (totalBytes > 0) parts.push(formatSpaceBytes(totalBytes))
    summaryPill.textContent = parts.length > 0 ? parts.join(' · ') : '准备就绪'

    const activeRoot = roots.find((r) => r.isActive)
    if (currentOpts.maxProjectStorageBytes > 0 && activeRoot && activeRoot.totalBytes > 0) {
      storagePill.textContent = `${formatSpaceBytes(activeRoot.totalBytes)} / ${formatSpaceBytes(currentOpts.maxProjectStorageBytes)}`
      storagePill.classList.remove('hidden')
    } else {
      storagePill.textContent = ''
      storagePill.classList.add('hidden')
    }

    syncToggleAllButton()
  }

  function renderTreeBody() {
    if (destroyed) return
    closeOverflowMenu()

    const { roots: displayRoots, query, matchedFilesCount, autoExpandedKeys } =
      filterFileSpaceRoots(roots, searchQuery)

    treeBody.replaceChildren()
    renderHeaderMeta()

    if (query) {
      const searchMeta = doc.createElement('div')
      searchMeta.className = 'fst-search-status'
      searchMeta.textContent =
        matchedFilesCount > 0
          ? `找到 ${matchedFilesCount} 份匹配文件`
          : `未找到包含「${searchQuery.trim()}」的文件或目录`
      treeBody.appendChild(searchMeta)
    }

    if (displayRoots.length === 0) {
      const emptyCard = doc.createElement('div')
      emptyCard.className = 'fst-empty-card'
      const emptyTitle = doc.createElement('div')
      emptyTitle.className = 'fst-empty-title'
      emptyTitle.textContent = query ? '没有匹配的文件或目录' : '统一文件空间已就绪'
      const emptyDesc = doc.createElement('p')
      emptyDesc.className = 'fst-empty-desc'
      emptyDesc.textContent = query
        ? '尝试更短的关键词，或清空搜索查看全部项目目录。'
        : '直接拖入项目资料或整个文件夹到页面任意处，顾问会自动整理目录结构。'
      emptyCard.append(emptyTitle, emptyDesc)
      treeBody.appendChild(emptyCard)
      return
    }

    const maxRootCount = Math.max(1, ...displayRoots.map((r) => r.fileCount))
    for (const root of displayRoots) {
      treeBody.appendChild(buildRootBranch(root, maxRootCount, autoExpandedKeys))
    }
  }

  function rebuildRoots(seedExpansion = false) {
    roots = buildFileSpaceRoots(currentOpts)
    if (seedExpansion) {
      seedDefaultExpansion(roots)
    } else if (currentOpts.activeProject?.id && !expandedKeys.size) {
      expandedKeys.add(currentOpts.activeProject.id)
    }
    renderTreeBody()
  }

  function expandAll() {
    for (const k of collectAllFolderKeys(roots)) {
      expandedKeys.add(k)
    }
    renderTreeBody()
  }

  function collapseAll() {
    expandedKeys.clear()
    renderTreeBody()
  }

  function toggleNode(key) {
    if (!key) return false
    if (expandedKeys.has(key)) expandedKeys.delete(key)
    else expandedKeys.add(key)
    renderTreeBody()
    return expandedKeys.has(key)
  }

  function setQuery(nextQuery) {
    searchQuery = String(nextQuery || '')
    searchInput.value = searchQuery
    clearSearchBtn.classList.toggle('hidden', !searchQuery)
    renderTreeBody()
  }

  function update(nextOpts = {}) {
    const prevActiveId = currentOpts.activeProject?.id || null
    currentOpts = { ...currentOpts, ...nextOpts }
    if (nextOpts.title) heading.textContent = nextOpts.title
    const nextActiveId = currentOpts.activeProject?.id || null
    if (nextActiveId && nextActiveId !== prevActiveId) {
      expandedKeys.add(nextActiveId)
    }
    rebuildRoots(false)
  }

  function getState() {
    return {
      query: searchQuery,
      roots,
      expandedKeys: Array.from(expandedKeys),
      totalFiles: roots.reduce((s, r) => s + r.fileCount, 0),
      totalBytes: roots.reduce((s, r) => s + r.totalBytes, 0),
    }
  }

  function destroy() {
    destroyed = true
    closeOverflowMenu()
    doc.removeEventListener?.('click', onDocClick)
    doc.removeEventListener?.('keydown', onDocKeyDown)
  }

  rebuildRoots(true)

  return {
    el: container,
    update,
    setQuery,
    expandAll,
    collapseAll,
    toggleNode,
    getState,
    destroy,
  }
}
