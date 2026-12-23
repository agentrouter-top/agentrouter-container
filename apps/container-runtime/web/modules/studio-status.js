// Decoupled Frontdesk Consultant status + non-blocking Background Studio progress strip & drawer.

import { buildFileDownloadUrl } from './api.js'
import {
  deriveStageDisplayLabel,
  deriveStageList,
  formatBytes,
  getStudioStatus,
  isProjectClosed,
  isUploadLocked,
  isZeroCostContainer,
} from './state.js'
import { isCanvasPreviewableFile } from './workspace-canvas.js'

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
  const raw = String(studio?.summary || '').trim()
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
  if (isRunning) {
    const taskTitle = TASK_LABELS[resolvedStudio.taskType] || '后台工作室正在异步制作中'
    primaryLine.textContent = `后台工作室制作中 · ${taskTitle}`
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
  actionBtn.textContent = '查看进度 · 文件'
  actionBtn.addEventListener('click', () => {
    onOpenProgress?.()
  })

  inner.append(left, actionBtn)
  stripEl.appendChild(inner)
}

export function renderStudioProgressDrawer(
  containerEl,
  { project, definition, files = [], studioStatus, onPurge, onOpenFileInCanvas },
) {
  if (!containerEl) return
  containerEl.textContent = ''

  if (!project) {
    const p = document.createElement('p')
    p.className = 'muted'
    p.textContent = '开始咨询或选择委托项目后，可在此查看各阶段进度与文件。'
    containerEl.appendChild(p)
    return
  }

  const resolvedStudio = studioStatus || getStudioStatus(project)
  const isRunning = resolvedStudio?.state === 'running'
  const zeroCost = isZeroCostContainer(definition)

  // 1. Background Studio live status card
  const statusCard = document.createElement('div')
  statusCard.className = `drawer-studio-card${isRunning ? ' is-running' : ''}`

  const statusHead = document.createElement('div')
  statusHead.className = 'drawer-studio-head'
  statusHead.textContent = isRunning ? '后台工作室正在异步制作中' : '后台工作室当前待命'
  statusCard.appendChild(statusHead)

  const statusDesc = document.createElement('p')
  statusDesc.className = 'drawer-studio-desc'
  if (isRunning) {
    statusDesc.textContent = formatStudioSummary(resolvedStudio)
  } else if (isUploadLocked(project)) {
    statusDesc.textContent = zeroCost
      ? '当前处于需求沟通阶段，确认方案后即可上传材料并启动制作（内测期 ¥0）。'
      : '当前处于方案沟通阶段，确认订单并付款后即可上传材料并启动制作。'
  } else {
    statusDesc.textContent = '前台顾问即时响应您的消息；需要耗时编制或修改时，后台工作室会自动接力制作。'
  }
  statusCard.appendChild(statusDesc)
  containerEl.appendChild(statusCard)

  // 2. Stage Progress List (handles 'consult' stage cleanly before stages[0])
  const stagesSection = document.createElement('section')
  stagesSection.className = 'drawer-section'
  const stagesTitle = document.createElement('h4')
  stagesTitle.textContent = '服务阶段进度'
  stagesSection.appendChild(stagesTitle)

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
  stagesSection.appendChild(list)
  containerEl.appendChild(stagesSection)

  // 3. Project Files (clean card list, no dense OA table)
  const filesSection = document.createElement('section')
  filesSection.className = 'drawer-section'
  const filesTitle = document.createElement('h4')
  filesTitle.textContent = `项目材料与成稿 (${files.length})`
  filesSection.appendChild(filesTitle)

  const areas = [
    { key: 'deliverables', title: '正式交付成稿' },
    { key: 'inputs', title: '已上传材料与语音' },
    { key: 'working', title: '工作室过程稿' },
  ]

  let hasAnyFile = false
  for (const area of areas) {
    const areaFiles = files.filter((f) => f.area === area.key)
    if (areaFiles.length === 0) continue
    hasAnyFile = true

    const groupLabel = document.createElement('div')
    groupLabel.className = 'drawer-file-group-label'
    groupLabel.textContent = area.title
    filesSection.appendChild(groupLabel)

    const stack = document.createElement('div')
    stack.className = 'drawer-file-list'
    for (const f of areaFiles) {
      const isAudio = typeof f.mimeType === 'string' && f.mimeType.startsWith('audio/')
      const canPreview = !isAudio && typeof onOpenFileInCanvas === 'function' && isCanvasPreviewableFile(f)

      if (canPreview) {
        const row = document.createElement('div')
        row.className = 'drawer-file-card is-previewable'

        const openBtn = document.createElement('button')
        openBtn.type = 'button'
        openBtn.className = 'drawer-file-open-btn'
        openBtn.addEventListener('click', () => onOpenFileInCanvas(f))

        const nameEl = document.createElement('div')
        nameEl.className = 'drawer-file-name'
        nameEl.textContent = f.filename

        const metaEl = document.createElement('div')
        metaEl.className = 'drawer-file-meta'
        metaEl.textContent = `${formatBytes(f.bytes)} · 在画布中审阅`

        openBtn.append(nameEl, metaEl)

        const dlLink = document.createElement('a')
        dlLink.className = 'drawer-file-dl-mini'
        dlLink.href = buildFileDownloadUrl(project.id, f.id)
        dlLink.target = '_blank'
        dlLink.rel = 'noopener'
        dlLink.title = '下载原件'
        dlLink.textContent = '下载'

        row.append(openBtn, dlLink)
        stack.appendChild(row)
      } else {
        const link = document.createElement('a')
        link.className = 'drawer-file-card'
        link.href = buildFileDownloadUrl(project.id, f.id, { inline: isAudio })
        link.target = '_blank'
        link.rel = 'noopener'

        const nameEl = document.createElement('div')
        nameEl.className = 'drawer-file-name'
        nameEl.textContent = isAudio ? `语音文件 · ${f.filename}` : f.filename

        const metaEl = document.createElement('div')
        metaEl.className = 'drawer-file-meta'
        metaEl.textContent = `${formatBytes(f.bytes)} · 点击下载/查看`

        link.append(nameEl, metaEl)
        stack.appendChild(link)
      }
    }
    filesSection.appendChild(stack)
  }

  if (!hasAnyFile) {
    const empty = document.createElement('p')
    empty.className = 'muted small'
    empty.textContent = isUploadLocked(project)
      ? zeroCost
        ? '确认方案后，可在此上传与管理项目材料。'
        : '确认报价并付款后，可在此上传与管理招标材料。'
      : '暂无上传或生成的文档文件。'
    filesSection.appendChild(empty)
  }
  containerEl.appendChild(filesSection)

  // 4. Project Cleanup Action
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
