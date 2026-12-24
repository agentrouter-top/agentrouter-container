// Decoupled Frontdesk Consultant status + non-blocking Background Studio progress strip
// + Dual-Layer Spaces Drawer (`项目空间` | `共享空间`).

import { buildFileDownloadUrl, sharedFileContentUrl } from './api.js'
import {
  deriveStageDisplayLabel,
  deriveStageList,
  formatBytes,
  getStudioStatus,
  isPaygContainer,
  isProjectClosed,
  isUploadLocked,
  isZeroCostContainer,
} from './state.js'
import { isCanvasPreviewableFile, isInternalAgentFile } from './workspace-canvas.js'

const TASK_LABELS = {
  analyze: '资料分析与需求拆解',
  draft: '全稿编制与排版制作',
  revise: '按修改意见修订成稿',
  deliver: '整理封装交付成稿包',
}

const TASK_CUSTOMER_SUMMARIES = {
  analyze: '正在深度梳理您上传的材料与需求要点（后台异步推进，可随时继续对话）',
  draft: '正在为您撰写与完善交付初稿（后台异步制作中，可随时留言）',
  revise: '正在按您的新反馈进行专项优化与修订',
  deliver: '正在整理封装正式交付成稿，请稍候',
  default: '工作室正在后台加紧制作中，您可随时在下方继续沟通',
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

export function renderFrontdeskStatus(pillEl, { awaitingFrontdesk = false, project = null } = {}) {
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
  actionBtn.textContent = '项目空间 · 共享空间'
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
  isAudio = false,
  canPreview = false,
  canPromote = false,
  canDelete = false,
  onOpen,
  onPromote,
  onDelete,
}) {
  const row = document.createElement('div')
  row.className = `space-file-row scope-${scope}${canPreview ? ' is-previewable' : ''}`
  row.dataset.fileId = file.id

  const head = document.createElement('div')
  head.className = 'space-file-head'

  const titleBtn = document.createElement(canPreview ? 'button' : 'div')
  if (canPreview) {
    titleBtn.type = 'button'
    titleBtn.className = 'space-file-title-btn'
    titleBtn.title = `在线审阅 ${file.filename}`
    titleBtn.addEventListener('click', () => onOpen?.(file))
  } else {
    titleBtn.className = 'space-file-title-static'
  }

  const nameEl = document.createElement('div')
  nameEl.className = 'drawer-file-name'
  nameEl.textContent = isAudio ? `语音文件 · ${file.filename}` : file.filename

  const sizeBytes = file.bytes ?? file.sizeBytes ?? 0
  const metaParts = [formatBytes(sizeBytes)]
  if (file.description) {
    metaParts.push(file.description)
  } else if (file.path && file.path !== file.filename && scope !== 'project') {
    metaParts.push(file.path)
  }

  const metaEl = document.createElement('div')
  metaEl.className = 'drawer-file-meta'
  metaEl.textContent = metaParts.join(' · ')

  titleBtn.append(nameEl, metaEl)
  head.appendChild(titleBtn)

  const actions = document.createElement('div')
  actions.className = 'space-file-actions'

  if (canPreview && typeof onOpen === 'function') {
    const previewBtn = document.createElement('button')
    previewBtn.type = 'button'
    previewBtn.className = 'space-action-btn is-review'
    previewBtn.textContent = '在线审阅'
    previewBtn.addEventListener('click', () => onOpen(file))
    actions.appendChild(previewBtn)
  }

  if (canPromote && typeof onPromote === 'function') {
    const promoteBtn = document.createElement('button')
    promoteBtn.type = 'button'
    promoteBtn.className = 'space-action-btn is-promote'
    promoteBtn.textContent = '存入共享'
    promoteBtn.title = '一键存入共享空间，后续新建项目可直接复用'
    promoteBtn.addEventListener('click', async () => {
      promoteBtn.disabled = true
      const prevText = promoteBtn.textContent
      promoteBtn.textContent = '存入中…'
      try {
        await onPromote(file)
      } finally {
        promoteBtn.disabled = false
        promoteBtn.textContent = prevText
      }
    })
    actions.appendChild(promoteBtn)
  }

  const dlLink = document.createElement('a')
  dlLink.className = 'space-action-btn is-download'
  dlLink.href = downloadUrl
  dlLink.target = '_blank'
  dlLink.rel = 'noopener'
  dlLink.title = '下载原文件'
  dlLink.textContent = '下载原文件'
  actions.appendChild(dlLink)

  if (canDelete && typeof onDelete === 'function') {
    const delBtn = document.createElement('button')
    delBtn.type = 'button'
    delBtn.className = 'space-action-btn is-danger'
    delBtn.textContent = '移除'
    delBtn.title = '从我的共享空间移除此文件'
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

  row.append(head, actions)
  return row
}

function renderSharedSpacesPanel(
  containerEl,
  {
    sharedSpaces = { studioFiles: [], customerFiles: [] },
    onUploadSharedFiles,
    onDeleteSharedFile,
    onOpenFileInCanvas,
  },
) {
  const studioFiles = Array.isArray(sharedSpaces?.studioFiles) ? sharedSpaces.studioFiles : []
  const customerFiles = Array.isArray(sharedSpaces?.customerFiles) ? sharedSpaces.customerFiles : []

  // Section 1: Customer Cross-Project Shared Space
  const customerSection = document.createElement('section')
  customerSection.className = 'drawer-section is-first-section'

  const custHead = document.createElement('div')
  custHead.className = 'space-section-head'
  const custTitle = document.createElement('h4')
  custTitle.textContent =
    customerFiles.length > 0 ? `我的共享资料 (${customerFiles.length})` : '我的共享资料'
  const custPill = document.createElement('span')
  custPill.className = 'space-scope-pill is-customer'
  custPill.textContent = '跨项目复用'
  custHead.append(custTitle, custPill)
  customerSection.appendChild(custHead)

  const helper = document.createElement('p')
  helper.className = 'space-helper-copy'
  helper.textContent = '支持 PDF、Word、Markdown、Excel、图片等，单文件不超过 50 MB；仅您本人跨项目可见'
  customerSection.appendChild(helper)

  // Primary multi-file upload action + drag-drop zone
  const uploadWrap = document.createElement('div')
  uploadWrap.className = 'space-upload-row space-drop-target'
  uploadWrap.dataset.dropScope = 'shared_customer'

  const fileInput = document.createElement('input')
  fileInput.type = 'file'
  fileInput.multiple = true
  fileInput.id = 'shared-space-file-input'
  fileInput.className = 'hidden'

  const uploadBtn = document.createElement('button')
  uploadBtn.type = 'button'
  uploadBtn.id = 'btn-upload-shared-space'
  uploadBtn.className = 'btn btn-primary btn-touch full-width space-upload-btn'
  uploadBtn.textContent = '+ 上传到共享空间'
  uploadBtn.addEventListener('click', () => {
    fileInput.click()
  })

  fileInput.addEventListener('change', async (e) => {
    const picked = Array.from(e.target.files || [])
    e.target.value = ''
    if (picked.length === 0 || typeof onUploadSharedFiles !== 'function') return
    uploadBtn.disabled = true
    const prevLabel = uploadBtn.textContent
    uploadBtn.textContent = `正在上传 (${picked.length} 个文件)…`
    try {
      await onUploadSharedFiles(picked)
    } finally {
      if (uploadBtn.isConnected) {
        uploadBtn.disabled = false
        uploadBtn.textContent = prevLabel
      }
    }
  })

  uploadWrap.append(uploadBtn, fileInput)
  customerSection.appendChild(uploadWrap)

  if (customerFiles.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'space-empty-card'
    const emptyTitle = document.createElement('div')
    emptyTitle.className = 'space-empty-title'
    emptyTitle.textContent = '共享空间暂未存入资料'
    const emptySub = document.createElement('p')
    emptySub.className = 'space-empty-desc'
    emptySub.textContent = '支持 PDF、Word、Markdown、Excel、图片等，单文件不超过 50 MB；仅您本人跨项目可见，新建项目时协作团队会自动读取。'
    empty.append(emptyTitle, emptySub)
    customerSection.appendChild(empty)
  } else {
    const list = document.createElement('div')
    list.className = 'drawer-file-list space-file-list'
    for (const f of customerFiles) {
      const canPreview = typeof onOpenFileInCanvas === 'function' && isCanvasPreviewableFile(f)
      list.appendChild(
        buildDrawerFileRow({
          file: { ...f, spaceScope: 'shared_customer' },
          scope: 'shared_customer',
          downloadUrl: sharedFileContentUrl(f.id, false),
          canPreview,
          canPromote: false,
          canDelete: true,
          onOpen: (target) => onOpenFileInCanvas?.({ ...target, spaceScope: 'shared_customer' }),
          onDelete: onDeleteSharedFile,
        }),
      )
    }
    customerSection.appendChild(list)
  }

  containerEl.appendChild(customerSection)

  // Section 2: Studio Public Reference Space (Read-only; shown whenever studioFiles.length > 0)
  if (studioFiles.length > 0) {
    const studioSection = document.createElement('section')
    studioSection.className = 'drawer-section'

    const studioHead = document.createElement('div')
    studioHead.className = 'space-section-head'
    const studioTitle = document.createElement('h4')
    studioTitle.textContent = `工作室公共参考 (${studioFiles.length})`
    const studioPill = document.createElement('span')
    studioPill.className = 'space-scope-pill is-studio'
    studioPill.textContent = '只读'
    studioHead.append(studioTitle, studioPill)
    studioSection.appendChild(studioHead)

    const studioList = document.createElement('div')
    studioList.className = 'drawer-file-list space-file-list'
    for (const f of studioFiles) {
      const canPreview = typeof onOpenFileInCanvas === 'function' && isCanvasPreviewableFile(f)
      studioList.appendChild(
        buildDrawerFileRow({
          file: { ...f, spaceScope: 'shared_studio' },
          scope: 'shared_studio',
          downloadUrl: sharedFileContentUrl(f.id, false),
          canPreview,
          canPromote: false,
          canDelete: false,
          onOpen: (target) => onOpenFileInCanvas?.({ ...target, spaceScope: 'shared_studio' }),
        }),
      )
    }
    studioSection.appendChild(studioList)
    containerEl.appendChild(studioSection)
  }
}

export function renderStudioProgressDrawer(
  containerEl,
  {
    tabsEl = null,
    quotaSectionEl = null,
    activeTab = 'project',
    project,
    definition,
    files = [],
    uploadingFiles = [],
    sharedSpaces = { studioFiles: [], customerFiles: [] },
    studioStatus,
    onSelectTab,
    onPurge,
    onOpenFileInCanvas,
    onPromoteProjectFile,
    onUploadProjectFiles,
    onUploadSharedFiles,
    onDeleteSharedFile,
  },
) {
  const visibleProjectFiles = (Array.isArray(files) ? files : []).filter((f) => !isInternalAgentFile(f))
  const studioCount = Array.isArray(sharedSpaces?.studioFiles) ? sharedSpaces.studioFiles.length : 0
  const customerCount = Array.isArray(sharedSpaces?.customerFiles)
    ? sharedSpaces.customerFiles.length
    : 0
  const sharedTotal = studioCount + customerCount

  renderStudioDrawerTabs(tabsEl, {
    activeTab,
    projectFilesCount: visibleProjectFiles.length,
    sharedFilesCount: sharedTotal,
    onSelectTab,
  })

  if (quotaSectionEl) {
    quotaSectionEl.classList.toggle('hidden', activeTab !== 'project')
  }

  if (!containerEl) return
  containerEl.textContent = ''

  if (activeTab === 'shared') {
    renderSharedSpacesPanel(containerEl, {
      sharedSpaces,
      onUploadSharedFiles,
      onDeleteSharedFile,
      onOpenFileInCanvas,
    })
    return
  }

  if (!project) {
    const emptyWrap = document.createElement('div')
    emptyWrap.className = 'space-empty-card'
    const t = document.createElement('div')
    t.className = 'space-empty-title'
    t.textContent = '当前尚未进入具体项目'
    const p = document.createElement('p')
    p.className = 'space-empty-desc'
    p.textContent = '发送消息或直接拖拽文件进来，即可创建「项目空间」；也可以先切换到「共享空间」预先上传通用资料。'
    emptyWrap.append(t, p)
    containerEl.appendChild(emptyWrap)
    return
  }

  const resolvedStudio = studioStatus || getStudioStatus(project)
  const isRunning = resolvedStudio?.state === 'running'
  const zeroCost = isZeroCostContainer(definition) && !isPaygContainer(definition)
  const uploadLocked = isUploadLocked(project)

  // 1. Project Space Files FIRST at the very top (0 billing/7-step stage clutter pushing files off-screen!)
  const filesSection = document.createElement('section')
  filesSection.className = 'drawer-section is-first-section space-drop-target'
  filesSection.dataset.dropScope = 'project'

  const filesHead = document.createElement('div')
  filesHead.className = 'space-section-head'
  const filesTitle = document.createElement('h4')
  filesTitle.textContent =
    visibleProjectFiles.length > 0 ? `项目空间文件 (${visibleProjectFiles.length})` : '项目空间文件'
  filesHead.appendChild(filesTitle)

  if (!project.purgedAt && !isProjectClosed(project) && typeof onUploadProjectFiles === 'function') {
    const projFileInput = document.createElement('input')
    projFileInput.type = 'file'
    projFileInput.multiple = true
    projFileInput.id = 'project-space-file-input'
    projFileInput.className = 'hidden'

    const projUploadBtn = document.createElement('button')
    projUploadBtn.type = 'button'
    projUploadBtn.id = 'btn-upload-project-space'
    projUploadBtn.className = 'btn btn-primary space-drawer-upload-mini'
    projUploadBtn.textContent = '+ 上传到项目空间'
    projUploadBtn.disabled = uploadLocked
    projUploadBtn.addEventListener('click', () => projFileInput.click())

    projFileInput.addEventListener('change', async (e) => {
      const picked = Array.from(e.target.files || [])
      e.target.value = ''
      if (picked.length === 0) return
      await onUploadProjectFiles(picked)
    })

    filesHead.append(projUploadBtn, projFileInput)
  }

  filesSection.appendChild(filesHead)

  const dropHint = document.createElement('p')
  dropHint.className = 'space-helper-copy'
  dropHint.textContent = uploadLocked
    ? '当前处于咨询沟通阶段，确认方案后即可上传或拖拽文件到「项目空间」。'
    : '支持直接拖拽文件放入「项目空间」，协作团队会自动读取并处理；点击文件即可在线预览。'
  filesSection.appendChild(dropHint)

  const persistedNames = new Set(
    visibleProjectFiles.map((f) => String(f?.filename || '').trim().toLowerCase()).filter(Boolean),
  )
  const pendingUploads = (Array.isArray(uploadingFiles) ? uploadingFiles : []).filter((u) => {
    if (!u || u.area === 'shared_customer') return false
    if (u.status === 'done' && persistedNames.has(String(u.name || '').trim().toLowerCase())) {
      return false
    }
    return true
  })
  if (pendingUploads.length > 0) {
    const upList = document.createElement('div')
    upList.className = 'drawer-file-list space-file-list'
    for (const u of pendingUploads) {
      const row = document.createElement('div')
      row.className = `space-file-row is-uploading status-${u.status || 'uploading'}`
      const head = document.createElement('div')
      head.className = 'space-file-head'
      const nameEl = document.createElement('div')
      nameEl.className = 'drawer-file-name'
      nameEl.textContent = u.name
      const metaEl = document.createElement('div')
      metaEl.className = 'drawer-file-meta'
      metaEl.textContent =
        u.status === 'error'
          ? u.errorMessage || '上传失败'
          : u.status === 'done'
            ? '已同步'
            : '上传中…'
      head.append(nameEl, metaEl)
      row.appendChild(head)
      upList.appendChild(row)
    }
    filesSection.appendChild(upList)
  }

  const areas = [
    { key: 'deliverables', title: '交付成稿/' },
    { key: 'inputs', title: '上传资料/' },
    { key: 'working', title: '工作草稿/' },
  ]

  let hasAnyFile = false
  for (const area of areas) {
    const areaFiles = visibleProjectFiles.filter((f) => f.area === area.key)
    if (areaFiles.length === 0) continue
    hasAnyFile = true

    const groupLabel = document.createElement('div')
    groupLabel.className = 'drawer-file-group-label'
    groupLabel.textContent = area.title
    filesSection.appendChild(groupLabel)

    const stack = document.createElement('div')
    stack.className = 'drawer-file-list space-file-list'
    for (const f of areaFiles) {
      const isAudio = typeof f.mimeType === 'string' && f.mimeType.startsWith('audio/')
      const canPreview = !isAudio && typeof onOpenFileInCanvas === 'function' && isCanvasPreviewableFile(f)
      const canPromote = !isAudio && typeof onPromoteProjectFile === 'function' && !project.purgedAt

      stack.appendChild(
        buildDrawerFileRow({
          file: { ...f, spaceScope: 'project' },
          scope: 'project',
          downloadUrl: buildFileDownloadUrl(project.id, f.id, { inline: isAudio }),
          isAudio,
          canPreview,
          canPromote,
          canDelete: false,
          onOpen: (target) => onOpenFileInCanvas?.({ ...target, spaceScope: 'project' }),
          onPromote: onPromoteProjectFile,
        }),
      )
    }
    filesSection.appendChild(stack)
  }

  if (!hasAnyFile && pendingUploads.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'space-empty-card'
    const emptyTitle = document.createElement('div')
    emptyTitle.className = 'space-empty-title'
    emptyTitle.textContent = '暂无项目文件'
    const emptyDesc = document.createElement('p')
    emptyDesc.className = 'space-empty-desc'
    emptyDesc.textContent = uploadLocked
      ? '确认方案后，可在此上传或拖拽项目材料。'
      : '点击右上角「+ 上传到项目空间」或直接拖拽文件到此处。'
    empty.append(emptyTitle, emptyDesc)
    filesSection.appendChild(empty)
  }
  containerEl.appendChild(filesSection)

  // 2. Collapsible Stage Progress & Studio Status below files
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
    statusDesc.textContent = '专属顾问即时响应您的消息；需要编制或修订文稿时，协作团队会自动接力推进。'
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
