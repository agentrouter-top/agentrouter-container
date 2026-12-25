// Decoupled Frontdesk Consultant status + non-blocking Background Studio progress strip
// + Dual-Layer Spaces Drawer (`项目空间` | `共享空间`).

import { buildFileDownloadUrl, sharedFileContentUrl } from './api.js'
import { createFileSpaceTree } from '../kit/elements/file-space-tree.js'
import {
  deriveStageDisplayLabel,
  deriveStageList,
  formatBytes,
  getStudioStatus,
  isManualReleaseProject,
  isPaygContainer,
  isProjectClosed,
  isUploadLocked,
  isZeroCostContainer,
} from './state.js'
import {
  buildSpaceTreeSections,
  countVisibleProjectFiles,
  getFileKindBadge,
  isCanvasPreviewableFile,
  isInternalAgentFile,
} from './workspace-canvas.js'

const activeDrawerTreeByContainer = new WeakMap()

const DRAWER_FOLDER_PAGE_SIZE = 60
const DRAWER_MAX_PENDING_UPLOAD_ROWS = 20
const drawerFolderVisibleLimits = new Map()

function formatDrawerLimitMb(bytes) {
  const safe = Number(bytes)
  const effective = Number.isFinite(safe) && safe > 0 ? safe : 104_857_600
  return `${Math.max(1, Math.round(effective / (1024 * 1024)))} MB`
}

function appendPaginatedDrawerFiles(stack, { pageKey, files, renderRow }) {
  const total = files.length
  if (total === 0) return

  let visibleLimit = DRAWER_FOLDER_PAGE_SIZE
  if (total > DRAWER_FOLDER_PAGE_SIZE) {
    const saved = drawerFolderVisibleLimits.get(pageKey)
    if (Number.isFinite(saved) && saved >= DRAWER_FOLDER_PAGE_SIZE) {
      visibleLimit = Math.min(saved, total)
    } else {
      drawerFolderVisibleLimits.delete(pageKey)
    }
  } else {
    drawerFolderVisibleLimits.delete(pageKey)
    visibleLimit = total
  }

  let renderedCount = 0
  const appendSlice = (start, end) => {
    const stop = Math.min(end, total)
    for (let i = start; i < stop; i += 1) {
      stack.appendChild(renderRow(files[i]))
    }
    renderedCount = stop
  }

  appendSlice(0, visibleLimit)

  if (renderedCount < total) {
    const loadMoreBtn = document.createElement('button')
    loadMoreBtn.type = 'button'
    loadMoreBtn.className = 'drawer-finder-load-more'
    const syncBtnLabel = () => {
      const remaining = total - renderedCount
      loadMoreBtn.textContent = `加载更多（剩余 ${remaining} 份）`
    }
    syncBtnLabel()
    loadMoreBtn.addEventListener('click', () => {
      const nextEnd = Math.min(renderedCount + DRAWER_FOLDER_PAGE_SIZE, total)
      drawerFolderVisibleLimits.set(pageKey, nextEnd)
      // Remove button before appending new rows, then re-append if more remain
      loadMoreBtn.remove()
      appendSlice(renderedCount, nextEnd)
      if (renderedCount < total) {
        syncBtnLabel()
        stack.appendChild(loadMoreBtn)
      }
    })
    stack.appendChild(loadMoreBtn)
  }
}

function appendCappedPendingUploads(stack, uploads) {
  const list = Array.isArray(uploads) ? uploads : []
  if (list.length === 0) return
  const visible = list.slice(0, DRAWER_MAX_PENDING_UPLOAD_ROWS)
  for (const u of visible) {
    stack.appendChild(buildPendingUploadRow(u))
  }
  if (list.length > visible.length) {
    const more = document.createElement('div')
    more.className = 'drawer-finder-meta'
    more.textContent = `另有 ${list.length - visible.length} 份资料正在队列中…`
    stack.appendChild(more)
  }
}

function createDrawerSvg(pathD) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 20 20')
  svg.setAttribute('aria-hidden', 'true')
  svg.classList.add('ui-icon')
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', pathD)
  path.setAttribute('fill', 'none')
  path.setAttribute('stroke', 'currentColor')
  path.setAttribute('stroke-width', '1.55')
  path.setAttribute('stroke-linecap', 'round')
  path.setAttribute('stroke-linejoin', 'round')
  svg.appendChild(path)
  return svg
}

const TASK_LABELS = {
  analyze: '资料分析与需求拆解',
  draft: '全稿编制与排版制作',
  revise: '按修改意见修订成稿',
  deliver: '整理封装交付成稿包',
}

const TASK_CUSTOMER_SUMMARIES = {
  analyze: '正在深度梳理您上传的材料与需求要点（本轮处理完成后可继续补充）',
  draft: '正在为您撰写与完善交付初稿（本轮制作完成后即可继续补充修改意见）',
  revise: '正在按您的新反馈进行专项优化与修订（完成后即可继续沟通）',
  deliver: '正在整理封装正式交付成稿，请稍候',
  default: '工作室正在加紧制作中，本轮完成后即可继续沟通补充',
}

function formatStudioSummary(studio) {
  const waveSummary = String(studio?.activeWave?.summary || '').trim()
  const raw = waveSummary || String(studio?.summary || '').trim()
  const looksInternalOrEnglish =
    !raw ||
    /^[A-Za-z]/.test(raw) ||
    /\bprj_[a-z0-9_-]+|\b(returning_quick_upload|New project intake|New returning-customer|Customer approved|Customer uploaded|extract key)\b/i.test(
      raw,
    ) ||
    !/[\u4e00-\u9fff]/.test(raw)

  if (looksInternalOrEnglish) {
    return TASK_CUSTOMER_SUMMARIES[studio?.taskType] || TASK_CUSTOMER_SUMMARIES.default
  }
  return raw.replace(/\s*\(?\bprj_[a-zA-Z0-9_-]+\)?/gi, '').trim()
}

export function renderFrontdeskStatus(
  pillEl,
  { awaitingFrontdesk = false, project = null, defaultManualMode = false } = {},
) {
  if (!pillEl) return
  pillEl.textContent = ''
  const closed = isProjectClosed(project)

  const dot = document.createElement('span')
  dot.className = `frontdesk-dot${awaitingFrontdesk ? ' is-thinking' : closed ? ' is-idle' : ' is-online'}`
  dot.setAttribute('aria-hidden', 'true')

  const label = document.createElement('span')
  label.className = 'frontdesk-label'
  if (project?.purgedAt) {
    label.textContent = '项目文件已清理'
  } else if (project?.status === 'completed') {
    label.textContent = '项目已验收归档 · 顾问在线'
  } else if (isManualReleaseProject(project)) {
    label.textContent = '专属交付团队已受理 · 随时可补充材料与留言'
  } else if (!project && defaultManualMode) {
    label.textContent = '专属交付团队 · 人工把关'
  } else if (awaitingFrontdesk) {
    label.textContent = '顾问正在聆听并准备回复…'
  } else {
    label.textContent = '顾问在线 · 即时响应'
  }

  pillEl.append(dot, label)
}

export function renderStudioStrip(stripEl, { project, definition, studioStatus, onOpenProgress }) {
  if (!stripEl) return
  stripEl.textContent = ''

  if (!project) {
    stripEl.classList.add('hidden')
    return
  }

  const resolvedStudio = studioStatus || getStudioStatus(project)
  const isRunning = resolvedStudio?.state === 'running'
  const stageLabel = deriveStageDisplayLabel(definition, project)
  const locked = isUploadLocked(project)
  const zeroCost = isZeroCostContainer(definition)

  stripEl.classList.remove('hidden')
  stripEl.classList.toggle('is-running', isRunning)

  const inner = document.createElement('div')
  inner.className = 'studio-strip-inner'

  const left = document.createElement('div')
  left.className = 'studio-strip-main'

  const indicator = document.createElement('span')
  indicator.className = `studio-indicator${isRunning ? ' running' : ''}`
  indicator.setAttribute('aria-hidden', 'true')

  const textWrap = document.createElement('div')
  textWrap.className = 'studio-strip-text'

  const primaryLine = document.createElement('div')
  primaryLine.className = 'studio-strip-title'
  const activeSpecCount = Array.isArray(resolvedStudio?.specialists)
    ? resolvedStudio.specialists.filter((s) =>
        ['queued', 'working', 'reviewing', 'rejected', 'revising'].includes(s?.state),
      ).length
    : 0
  if (isRunning) {
    const taskTitle = TASK_LABELS[resolvedStudio.taskType] || '多专才协同制作中'
    primaryLine.textContent =
      activeSpecCount > 0
        ? `后台工作室制作中 · ${taskTitle}（${activeSpecCount} 位专才协同）`
        : `后台工作室制作中 · ${taskTitle}`
  } else if (project.purgedAt) {
    primaryLine.textContent = '项目文件已销毁清理'
  } else if (project.status === 'completed') {
    primaryLine.textContent = '全部交付阶段已完成'
  } else if (isManualReleaseProject(project)) {
    primaryLine.textContent = `当前阶段：${stageLabel}`
  } else if (locked) {
    primaryLine.textContent = zeroCost
      ? `当前阶段：${stageLabel}（确认方案后解锁上传）`
      : `当前阶段：${stageLabel}（确认方案并付款后解锁上传）`
  } else {
    primaryLine.textContent = `当前阶段：${stageLabel}`
  }
  textWrap.appendChild(primaryLine)

  if (isRunning) {
    const sub = document.createElement('div')
    sub.className = 'studio-strip-summary'
    sub.textContent = formatStudioSummary(resolvedStudio)
    textWrap.appendChild(sub)
  }

  left.append(indicator, textWrap)

  const actionBtn = document.createElement('button')
  actionBtn.id = 'btn-open-studio-drawer'
  actionBtn.type = 'button'
  actionBtn.className = 'studio-strip-btn'
  actionBtn.textContent = '文件空间'
  actionBtn.addEventListener('click', () => {
    onOpenProgress?.()
  })

  inner.append(left, actionBtn)
  stripEl.appendChild(inner)
}

export function renderStudioDrawerTabs(
  tabsEl,
  {
    activeTab = 'project',
    projectFilesCount = 0,
    sharedFilesCount = 0,
    onSelectTab,
  },
) {
  if (!tabsEl) return
  tabsEl.textContent = ''

  const seg = document.createElement('div')
  seg.className = 'segmented-tabs space-drawer-tabs'
  seg.setAttribute('role', 'tablist')
  seg.setAttribute('aria-label', '切换项目空间与共享空间')

  const tabs = [
    { id: 'project', label: '项目空间', count: projectFilesCount },
    { id: 'shared', label: '共享空间', count: sharedFilesCount },
  ]

  for (const t of tabs) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.id = `btn-space-tab-${t.id}`
    btn.className = `segmented-tab space-drawer-tab${activeTab === t.id ? ' active' : ''}`
    btn.setAttribute('role', 'tab')
    btn.setAttribute('aria-selected', String(activeTab === t.id))
    btn.dataset.spaceTab = t.id

    const lbl = document.createElement('span')
    lbl.textContent = t.label
    btn.appendChild(lbl)

    if (Number(t.count) > 0) {
      const countBadge = document.createElement('span')
      countBadge.className = 'space-tab-count'
      countBadge.textContent = String(t.count)
      btn.appendChild(countBadge)
    }

    btn.addEventListener('click', () => {
      if (activeTab !== t.id) {
        onSelectTab?.(t.id)
      }
    })
    seg.appendChild(btn)
  }

  tabsEl.appendChild(seg)
}

function buildDrawerFileRow({
  file,
  scope = 'project',
  downloadUrl,
  isActive = false,
  canPreview = false,
  canPromote = false,
  canImport = false,
  canDelete = false,
  deleteTitle = '移除此文件',
  onOpen,
  onPromote,
  onImport,
  onDelete,
}) {
  const row = document.createElement('div')
  row.className = `drawer-finder-row scope-${scope}${isActive ? ' is-active' : ''}${canPreview ? ' is-previewable' : ''}`
  row.dataset.fileId = file.id
  row.dataset.spaceScope = scope

  const mainEl = document.createElement('button')
  mainEl.type = 'button'
  mainEl.className = 'drawer-finder-main'
  mainEl.title = canPreview ? `点击在画布中预览 ${file.filename}` : `点击下载 ${file.filename}`
  mainEl.addEventListener('click', () => {
    if (canPreview && typeof onOpen === 'function') {
      onOpen(file)
    } else if (downloadUrl && typeof window !== 'undefined') {
      window.open(downloadUrl, '_blank', 'noopener')
    }
  })

  const kind = getFileKindBadge(file.filename)
  const typeBadge = document.createElement('span')
  typeBadge.className = `space-file-type-tag tone-${kind.tone}`
  typeBadge.textContent = kind.tag

  const textCol = document.createElement('span')
  textCol.className = 'drawer-finder-text'

  const nameLine = document.createElement('span')
  nameLine.className = 'drawer-finder-name-line'

  const nameEl = document.createElement('span')
  nameEl.className = 'drawer-finder-name'
  nameEl.textContent = file.filename
  nameLine.appendChild(nameEl)

  const verTag =
    file.version && !String(file.version).startsWith('draft:')
      ? file.version
      : String(file.version || '').startsWith('draft:')
        ? '草稿'
        : null
  if (verTag) {
    const tagEl = document.createElement('span')
    tagEl.className = 'space-explorer-file-tag'
    tagEl.textContent = verTag
    nameLine.appendChild(tagEl)
  }

  const sizeBytes = file.bytes ?? file.sizeBytes ?? 0
  const metaParts = [formatBytes(sizeBytes)]
  if (file.description) {
    metaParts.push(file.description)
  } else if (file.path && file.path !== file.filename && scope !== 'project') {
    metaParts.push(file.path)
  }

  const metaEl = document.createElement('span')
  metaEl.className = 'drawer-finder-meta'
  metaEl.textContent = metaParts.join(' · ')

  textCol.append(nameLine, metaEl)
  mainEl.append(typeBadge, textCol)

  const actions = document.createElement('div')
  actions.className = 'drawer-finder-actions'

  const dlLink = document.createElement('a')
  dlLink.className = 'drawer-finder-action is-download'
  dlLink.href = downloadUrl
  dlLink.setAttribute('download', file.filename || '')
  dlLink.target = '_blank'
  dlLink.rel = 'noopener'
  dlLink.title = `下载 ${file.filename}`
  dlLink.setAttribute('aria-label', `下载 ${file.filename}`)
  dlLink.append(
    createDrawerSvg('M10 3.5v9M6.75 9.25L10 12.5l3.25-3.25M4.25 14.5v1a1 1 0 0 0 1 1h9.5a1 1 0 0 0 1-1v-1'),
    document.createTextNode('下载'),
  )
  actions.appendChild(dlLink)

  if (canPromote && typeof onPromote === 'function') {
    const promoteBtn = document.createElement('button')
    promoteBtn.type = 'button'
    promoteBtn.className = 'drawer-finder-action is-promote'
    promoteBtn.textContent = '存入共享'
    promoteBtn.title = '存入共享空间，后续新建项目可直接复用'
    promoteBtn.addEventListener('click', async () => {
      promoteBtn.disabled = true
      const prevText = promoteBtn.textContent
      promoteBtn.textContent = '存入中…'
      try {
        await onPromote(file)
      } finally {
        if (promoteBtn.isConnected) {
          promoteBtn.disabled = false
          promoteBtn.textContent = prevText
        }
      }
    })
    actions.appendChild(promoteBtn)
  }

  if (canImport && typeof onImport === 'function') {
    const importBtn = document.createElement('button')
    importBtn.type = 'button'
    importBtn.className = 'drawer-finder-action is-import'
    importBtn.textContent = '引入项目'
    importBtn.title = '将该共享资料引入当前项目（若未打开项目将自动新建空白项目）'
    importBtn.addEventListener('click', async () => {
      importBtn.disabled = true
      const prevText = importBtn.textContent
      importBtn.textContent = '引入中…'
      try {
        await onImport(file)
      } finally {
        if (importBtn.isConnected) {
          importBtn.disabled = false
          importBtn.textContent = prevText
        }
      }
    })
    actions.appendChild(importBtn)
  }

  if (canDelete && typeof onDelete === 'function') {
    const delBtn = document.createElement('button')
    delBtn.type = 'button'
    delBtn.className = 'drawer-finder-action is-danger'
    delBtn.textContent = '移除'
    delBtn.title = deleteTitle
    delBtn.addEventListener('click', async () => {
      delBtn.disabled = true
      const prevText = delBtn.textContent
      delBtn.textContent = '移除中…'
      try {
        await onDelete(file)
      } finally {
        if (delBtn.isConnected) {
          delBtn.disabled = false
          delBtn.textContent = prevText
        }
      }
    })
    actions.appendChild(delBtn)
  }

  row.append(mainEl, actions)
  return row
}

function buildPendingUploadRow(up) {
  const row = document.createElement('div')
  row.className = `drawer-finder-row is-uploading status-${up.status || 'uploading'}`

  const mainEl = document.createElement('div')
  mainEl.className = 'drawer-finder-main is-static'

  const kind = getFileKindBadge(up.name)
  const badge = document.createElement('span')
  badge.className = `space-file-type-tag tone-${kind.tone}`
  badge.textContent = kind.tag

  const textCol = document.createElement('span')
  textCol.className = 'drawer-finder-text'

  const nameEl = document.createElement('span')
  nameEl.className = 'drawer-finder-name'
  nameEl.textContent = up.name

  const metaEl = document.createElement('span')
  metaEl.className = 'drawer-finder-meta'
  metaEl.textContent =
    up.status === 'error'
      ? up.errorMessage || '上传失败'
      : up.status === 'done'
        ? '已同步'
        : '正在上传…'

  textCol.append(nameEl, metaEl)
  mainEl.append(badge, textCol)
  row.appendChild(mainEl)
  return row
}

function buildFinderFolderBlock(folder, { count = 0 } = {}) {
  const group = document.createElement('div')
  group.className = 'drawer-folder-group'
  group.dataset.folderId = folder.id

  const head = document.createElement('div')
  head.className = 'drawer-folder-head'
  const icon = createDrawerSvg(
    'M2.5 5.5A1.5 1.5 0 0 1 4 4h3.2l1.3 1.5H16A1.5 1.5 0 0 1 17.5 7v7.5A1.5 1.5 0 0 1 16 16H4a1.5 1.5 0 0 1-1.5-1.5v-9z',
  )
  const lbl = document.createElement('span')
  lbl.className = 'drawer-folder-label'
  lbl.textContent = folder.label
  head.append(icon, lbl)

  if (count > 0) {
    const countEl = document.createElement('span')
    countEl.className = 'drawer-folder-count'
    countEl.textContent = String(count)
    head.appendChild(countEl)
  }

  group.appendChild(head)
  return group
}

function renderSharedSpacesPanel(
  containerEl,
  {
    sharedSection,
    activeFileId = null,
    maxUploadBytes = 104_857_600,
    onUploadSharedFiles,
    onDeleteSharedFile,
    onImportSharedFile,
    onOpenFileInCanvas,
  },
) {
  const folders = sharedSection?.folders || []
  const customerFolder = folders.find((f) => f.id === 'shared_customer') || {
    id: 'shared_customer',
    label: '我的共享资料',
    files: [],
    uploads: [],
  }
  const studioFolder = folders.find((f) => f.id === 'shared_studio') || {
    id: 'shared_studio',
    label: '工作室参考',
    files: [],
    uploads: [],
  }

  // Section 1: Customer Cross-Project Shared Space
  const customerSection = document.createElement('section')
  customerSection.className = 'drawer-section is-first-section space-drop-target'
  customerSection.dataset.dropScope = 'shared_customer'

  const custHead = document.createElement('div')
  custHead.className = 'space-section-head'

  const custTitleWrap = document.createElement('div')
  custTitleWrap.className = 'space-section-title-group'
  const custTitle = document.createElement('h4')
  custTitle.textContent = customerFolder.label
  const custPill = document.createElement('span')
  custPill.className = 'space-scope-pill is-customer'
  custPill.textContent = '跨项目复用'
  custTitleWrap.append(custTitle, custPill)
  custHead.appendChild(custTitleWrap)

  if (typeof onUploadSharedFiles === 'function') {
    const fileInput = document.createElement('input')
    fileInput.type = 'file'
    fileInput.multiple = true
    fileInput.id = 'shared-space-file-input'
    fileInput.className = 'hidden'

    const uploadBtn = document.createElement('button')
    uploadBtn.type = 'button'
    uploadBtn.id = 'btn-upload-shared-space'
    uploadBtn.className = 'drawer-quiet-upload-btn'
    uploadBtn.textContent = '+ 上传'
    uploadBtn.title = '上传文件到我的共享空间'
    uploadBtn.addEventListener('click', () => {
      fileInput.click()
    })

    fileInput.addEventListener('change', async (e) => {
      const picked = Array.from(e.target.files || [])
      e.target.value = ''
      if (picked.length === 0) return
      uploadBtn.disabled = true
      const prevLabel = uploadBtn.textContent
      uploadBtn.textContent = '上传中…'
      try {
        await onUploadSharedFiles(picked)
      } finally {
        if (uploadBtn.isConnected) {
          uploadBtn.disabled = false
          uploadBtn.textContent = prevLabel
        }
      }
    })

    custHead.append(uploadBtn, fileInput)
  }

  customerSection.appendChild(custHead)

  const helper = document.createElement('p')
  helper.className = 'space-helper-copy'
  helper.textContent = `支持拖拽到此处或点击「+ 上传」（单文件 ≤ ${formatDrawerLimitMb(maxUploadBytes)}）；仅您本人跨项目可见，协作团队自动读取。`
  customerSection.appendChild(helper)

  if (customerFolder.files.length === 0 && customerFolder.uploads.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'space-empty-card'
    const emptyTitle = document.createElement('div')
    emptyTitle.className = 'space-empty-title'
    emptyTitle.textContent = '共享空间暂未存入资料'
    const emptySub = document.createElement('p')
    emptySub.className = 'space-empty-desc'
    emptySub.textContent = '可将企业资质、品牌手册或通用模板存入此处，新建项目时协作团队会自动查阅。'
    empty.append(emptyTitle, emptySub)
    customerSection.appendChild(empty)
  } else {
    const folderBox = buildFinderFolderBlock(customerFolder, {
      count: customerFolder.files.length + customerFolder.uploads.length,
    })
    const list = document.createElement('div')
    list.className = 'drawer-finder-list'
    appendCappedPendingUploads(list, customerFolder.uploads)
    appendPaginatedDrawerFiles(list, {
      pageKey: 'shared:shared_customer',
      files: customerFolder.files,
      renderRow: (f) => {
        const canPreview = typeof onOpenFileInCanvas === 'function' && isCanvasPreviewableFile(f)
        return buildDrawerFileRow({
          file: { ...f, spaceScope: 'shared_customer' },
          scope: 'shared_customer',
          downloadUrl: sharedFileContentUrl(f.id, false),
          isActive: Boolean(activeFileId && activeFileId === f.id),
          canPreview,
          canPromote: false,
          canImport: typeof onImportSharedFile === 'function',
          canDelete: true,
          deleteTitle: '从我的共享空间移除此文件',
          onOpen: (target) => onOpenFileInCanvas?.({ ...target, spaceScope: 'shared_customer' }),
          onImport: onImportSharedFile,
          onDelete: onDeleteSharedFile,
        })
      },
    })
    folderBox.appendChild(list)
    customerSection.appendChild(folderBox)
  }

  containerEl.appendChild(customerSection)

  // Section 2: Studio Public Reference Space (Read-only; shown whenever studioFiles.length > 0)
  if (studioFolder.files.length > 0) {
    const studioSection = document.createElement('section')
    studioSection.className = 'drawer-section'

    const studioHead = document.createElement('div')
    studioHead.className = 'space-section-head'
    const studioTitleWrap = document.createElement('div')
    studioTitleWrap.className = 'space-section-title-group'
    const studioTitle = document.createElement('h4')
    studioTitle.textContent = studioFolder.label
    const studioPill = document.createElement('span')
    studioPill.className = 'space-scope-pill is-studio'
    studioPill.textContent = '只读'
    studioTitleWrap.append(studioTitle, studioPill)
    studioHead.appendChild(studioTitleWrap)
    studioSection.appendChild(studioHead)

    const folderBox = buildFinderFolderBlock(studioFolder, { count: studioFolder.files.length })
    const studioList = document.createElement('div')
    studioList.className = 'drawer-finder-list'
    appendPaginatedDrawerFiles(studioList, {
      pageKey: 'shared:shared_studio',
      files: studioFolder.files,
      renderRow: (f) => {
        const canPreview = typeof onOpenFileInCanvas === 'function' && isCanvasPreviewableFile(f)
        return buildDrawerFileRow({
          file: { ...f, spaceScope: 'shared_studio' },
          scope: 'shared_studio',
          downloadUrl: sharedFileContentUrl(f.id, false),
          isActive: Boolean(activeFileId && activeFileId === f.id),
          canPreview,
          canPromote: false,
          canImport: typeof onImportSharedFile === 'function',
          canDelete: false,
          onOpen: (target) => onOpenFileInCanvas?.({ ...target, spaceScope: 'shared_studio' }),
          onImport: onImportSharedFile,
        })
      },
    })
    folderBox.appendChild(studioList)
    studioSection.appendChild(folderBox)
    containerEl.appendChild(studioSection)
  }
}

export function renderStudioProgressDrawer(
  containerEl,
  {
    tabsEl = null,
    quotaSectionEl = null,
    activeFileId = null,
    project,
    projects = [],
    workspaceTree = null,
    definition,
    files = [],
    uploadingFiles = [],
    sharedSpaces = { studioFiles: [], customerFiles: [] },
    studioStatus,
    maxProjectStorageBytes = null,
    onPurge,
    onOpenFileInCanvas,
    onAskAgentForDownload,
  },
) {
  // Unified AgentTeam-style File Space: zero shared-space tab split!
  if (tabsEl) {
    tabsEl.textContent = ''
    tabsEl.classList.add('hidden')
  }
  if (quotaSectionEl) {
    quotaSectionEl.classList.toggle('hidden', !project)
  }

  if (typeof document !== 'undefined') {
    const drawerTitleEl = document.querySelector?.('#drawer-studio .studio-drawer-head h3')
    if (drawerTitleEl) {
      drawerTitleEl.textContent = '文件空间'
    }
  }

  if (!containerEl) return
  const prevTree = activeDrawerTreeByContainer.get(containerEl)
  if (prevTree) {
    try {
      prevTree.destroy()
    } catch {
      // ignore cleanup errors
    }
    activeDrawerTreeByContainer.delete(containerEl)
  }
  containerEl.textContent = ''

  const resolvedMaxProjectStorageBytes =
    maxProjectStorageBytes !== null && maxProjectStorageBytes !== undefined
      ? Number(maxProjectStorageBytes)
      : Number(definition?.limits?.maxProjectStorageBytes || 0)

  const treeSection = document.createElement('section')
  treeSection.className = 'drawer-section is-first-section'

  const treeHandle = createFileSpaceTree({
    title: '文件空间',
    showTitle: false,
    workspaceTree,
    projects,
    activeProject: project,
    files,
    sharedSpaces,
    uploadingFiles,
    activeFileId,
    maxProjectStorageBytes: resolvedMaxProjectStorageBytes,
    isPreviewable: (f) =>
      typeof onOpenFileInCanvas === 'function' && isCanvasPreviewableFile(f),
    getDownloadUrl: (f, root) => {
      const scope = f?.spaceScope || f?.scope || (root?.kind === 'shared' ? 'shared_customer' : 'project')
      if (scope === 'shared_customer' || scope === 'shared_studio') {
        return sharedFileContentUrl(f.id, false)
      }
      const pid = f?.projectId || root?.projectId || project?.id
      return pid ? buildFileDownloadUrl(pid, f.id) : '#'
    },
    onSelectFile: (file, root) => {
      const scope =
        file?.spaceScope ||
        file?.scope ||
        (root?.kind === 'shared' ? 'shared_customer' : 'project')
      const canPreview = typeof onOpenFileInCanvas === 'function' && isCanvasPreviewableFile(file)
      if (canPreview) {
        onOpenFileInCanvas({ ...file, spaceScope: scope }, root)
      } else if (typeof onAskAgentForDownload === 'function') {
        onAskAgentForDownload(file, root)
      }
    },
    onAskAgentForDownload:
      typeof onAskAgentForDownload === 'function'
        ? (file, root) => onAskAgentForDownload(file, root)
        : null,
  })

  if (treeHandle?.el) {
    activeDrawerTreeByContainer.set(containerEl, treeHandle)
    treeSection.appendChild(treeHandle.el)
  }
  containerEl.appendChild(treeSection)

  if (!project) {
    return
  }

  const resolvedStudio = studioStatus || getStudioStatus(project)
  const isRunning = resolvedStudio?.state === 'running'
  const zeroCost = isZeroCostContainer(definition) && !isPaygContainer(definition)
  const uploadLocked = isUploadLocked(project)
  const visibleProjectFiles = (Array.isArray(files) ? files : []).filter((f) => !isInternalAgentFile(f))

  // 2. Collapsible Stage Progress & Studio Status below unified File Space tree
  const stageDetails = document.createElement('details')
  stageDetails.className = 'drawer-stage-details drawer-section'
  const stageSummary = document.createElement('summary')
  stageSummary.className = 'drawer-stage-summary'
  const curStageLabel = deriveStageDisplayLabel(definition, project, visibleProjectFiles)
  stageSummary.textContent = isRunning
    ? `服务阶段与进展 · ${curStageLabel}（制作中）`
    : `服务阶段与进展 · ${curStageLabel}`
  stageDetails.appendChild(stageSummary)

  const statusCard = document.createElement('div')
  statusCard.className = `drawer-studio-card${isRunning ? ' is-running' : ''}`
  const statusHead = document.createElement('div')
  statusHead.className = 'drawer-studio-head'
  statusHead.textContent = isRunning ? '协作团队正在处理中' : '协作团队当前待命'
  statusCard.appendChild(statusHead)

  const statusDesc = document.createElement('p')
  statusDesc.className = 'drawer-studio-desc'
  if (isRunning) {
    statusDesc.textContent = formatStudioSummary(resolvedStudio)
  } else if (uploadLocked) {
    statusDesc.textContent = zeroCost
      ? '当前处于需求沟通阶段，确认方案后即可上传材料并启动制作。'
      : '当前处于方案沟通阶段，确认订单并付款后即可上传材料并启动制作。'
  } else {
    statusDesc.textContent = '专属顾问即时响应您的消息；需要整理目录、编制文稿或获取下载链接时直接留言即可。'
  }
  statusCard.appendChild(statusDesc)
  stageDetails.appendChild(statusCard)

  const stages = deriveStageList(definition, project)
  const currentIdx = stages.findIndex((s) => s.id === project.currentStageId)
  const list = document.createElement('ol')
  list.className = 'stage-progress-list'

  stages.forEach((stage, idx) => {
    const li = document.createElement('li')
    const isDone = project.status === 'completed' || (currentIdx > -1 && idx < currentIdx)
    const isCurrent = project.status !== 'completed' && stage.id === project.currentStageId
    li.className = `stage-progress-item${isCurrent ? ' is-current' : isDone ? ' is-done' : ''}`

    const badge = document.createElement('span')
    badge.className = 'stage-progress-dot'
    badge.textContent = isDone ? '✓' : stage.id === 'consult' ? '聊' : String(idx + (stages[0]?.id === 'consult' ? 0 : 1))

    const body = document.createElement('div')
    body.className = 'stage-progress-body'
    const name = document.createElement('div')
    name.className = 'stage-progress-name'
    name.textContent = stage.label
    body.appendChild(name)
    if (stage.description) {
      const desc = document.createElement('div')
      desc.className = 'stage-progress-desc'
      desc.textContent = stage.description
      body.appendChild(desc)
    }

    li.append(badge, body)
    list.appendChild(li)
  })
  stageDetails.appendChild(list)
  containerEl.appendChild(stageDetails)

  // 3. Project Cleanup Action
  if (!project.purgedAt && typeof onPurge === 'function') {
    const dangerSection = document.createElement('section')
    dangerSection.className = 'drawer-section'
    const hint = document.createElement('p')
    hint.className = 'muted small'
    hint.textContent = zeroCost
      ? '如需终止本项目并清理云端文件，可删除本项目记录与全部已上传文件。'
      : '如需终止委托并清理云端文件，可销毁本项目及云端文件；未结算的托管金额将自动退回。'
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'btn btn-soft-danger full-width'
    btn.textContent = '删除项目并清理文件'
    btn.addEventListener('click', () => {
      void onPurge()
    })
    dangerSection.append(hint, btn)
    containerEl.appendChild(dangerSection)
  }
}
