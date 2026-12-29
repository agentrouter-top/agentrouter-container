// Decoupled Frontdesk Consultant status + non-blocking Background Studio progress strip
// + Unified File Space Drawer (`项目空间` | `共享空间`).

import { buildFileDownloadUrl, sharedFileContentUrl } from './api.js'
import { createFileSpaceTree } from '../kit/elements/file-space-tree.js'
import {
  deriveStageDisplayLabel,
  deriveStageList,
  getStudioStatus,
  isManualReleaseProject,
  isPaygContainer,
  isProjectClosed,
  isUploadLocked,
  isZeroCostContainer,
} from './state.js'
import { isCanvasPreviewableFile, isInternalAgentFile } from './workspace-canvas.js'

const activeDrawerTreeByContainer = new WeakMap()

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

const LEGACY_RED_ROLE_RE = /\u7ea2\u961f\u62c6\u53f0\u7834\u574f\u5b98|\u7ea2\u961f\u7834\u574f\u5b98|\u62c6\u53f0\u7834\u574f\u5b98|\bred_team_saboteur\b/gi
const LEGACY_BLUE_ROLE_RE = /\u84dd\u961f\u6587\u6863\u4fee\u6539\u5b98|\u84dd\u961f\u4fee\u6539\u5b98|\bblue_team_fixer\b/gi

function mk(tag, className = '', text = null) {
  const el = document.createElement(tag)
  if (className) el.className = className
  if (text !== null) el.textContent = text
  return el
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
  return raw
    .replace(LEGACY_RED_ROLE_RE, '质量复核专员')
    .replace(LEGACY_BLUE_ROLE_RE, '文档精修专员')
    .replace(/\s*\(?\bprj_[a-zA-Z0-9_-]+\)?/gi, '')
    .trim()
}

export function renderFrontdeskStatus(
  pillEl,
  { awaitingFrontdesk = false, project = null, defaultManualMode = false } = {},
) {
  if (!pillEl) return
  pillEl.textContent = ''
  const closed = isProjectClosed(project)

  const dot = mk('span', `frontdesk-dot${awaitingFrontdesk ? ' is-thinking' : closed ? ' is-idle' : ' is-online'}`)
  dot.setAttribute('aria-hidden', 'true')

  let text = '顾问在线 · 即时响应'
  if (project?.purgedAt) text = '项目文件已清理'
  else if (project?.status === 'completed') text = '项目已验收归档 · 顾问在线'
  else if (isManualReleaseProject(project)) text = '专属交付团队已受理 · 随时可补充材料与留言'
  else if (!project && defaultManualMode) text = '专属交付团队 · 人工把关'
  else if (awaitingFrontdesk) text = '顾问正在聆听并准备回复…'

  pillEl.append(dot, mk('span', 'frontdesk-label', text))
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
  const zeroCost = isZeroCostContainer(definition) && !isPaygContainer(definition)

  stripEl.classList.remove('hidden')
  stripEl.classList.toggle('is-running', isRunning)

  const inner = mk('div', 'studio-strip-inner')
  const left = mk('div', 'studio-strip-main')
  const indicator = mk('span', `studio-indicator${isRunning ? ' running' : ''}`)
  indicator.setAttribute('aria-hidden', 'true')
  const textWrap = mk('div', 'studio-strip-text')

  const activeSpecCount = Array.isArray(resolvedStudio?.specialists)
    ? resolvedStudio.specialists.filter((s) =>
        ['queued', 'working', 'reviewing', 'rejected', 'revising'].includes(s?.state),
      ).length
    : 0
  let titleText = `当前阶段：${stageLabel}`
  if (isRunning) {
    const taskTitle = TASK_LABELS[resolvedStudio.taskType] || '多专才协同制作中'
    titleText =
      activeSpecCount > 0
        ? `后台工作室制作中 · ${taskTitle}（${activeSpecCount} 位专才协同）`
        : `后台工作室制作中 · ${taskTitle}`
  } else if (project.purgedAt) {
    titleText = '项目文件已销毁清理'
  } else if (project.status === 'completed') {
    titleText = '全部交付阶段已完成'
  } else if (!isManualReleaseProject(project) && locked) {
    titleText = zeroCost
      ? `当前阶段：${stageLabel}（确认方案后解锁上传）`
      : `当前阶段：${stageLabel}（确认方案并付款后解锁上传）`
  }
  textWrap.appendChild(mk('div', 'studio-strip-title', titleText))
  if (isRunning) {
    textWrap.appendChild(mk('div', 'studio-strip-summary', formatStudioSummary(resolvedStudio)))
  }
  left.append(indicator, textWrap)

  const actionBtn = mk('button', 'studio-strip-btn', '文件空间')
  actionBtn.id = 'btn-open-studio-drawer'
  actionBtn.type = 'button'
  actionBtn.addEventListener('click', () => {
    onOpenProgress?.()
  })

  inner.append(left, actionBtn)
  stripEl.appendChild(inner)
}

export function renderStudioDrawerTabs(
  tabsEl,
  { activeTab = 'project', projectFilesCount = 0, sharedFilesCount = 0, onSelectTab },
) {
  if (!tabsEl) return
  tabsEl.textContent = ''

  const seg = mk('div', 'segmented-tabs space-drawer-tabs')
  seg.setAttribute('role', 'tablist')
  seg.setAttribute('aria-label', '切换项目空间与共享空间')

  const tabs = [
    { id: 'project', label: '项目空间', count: projectFilesCount },
    { id: 'shared', label: '共享空间', count: sharedFilesCount },
  ]
  for (const t of tabs) {
    const btn = mk('button', `segmented-tab space-drawer-tab${activeTab === t.id ? ' active' : ''}`)
    btn.type = 'button'
    btn.id = `btn-space-tab-${t.id}`
    btn.setAttribute('role', 'tab')
    btn.setAttribute('aria-selected', String(activeTab === t.id))
    btn.dataset.spaceTab = t.id
    btn.appendChild(mk('span', '', t.label))
    if (Number(t.count) > 0) {
      btn.appendChild(mk('span', 'space-tab-count', String(t.count)))
    }
    btn.addEventListener('click', () => {
      if (activeTab !== t.id) onSelectTab?.(t.id)
    })
    seg.appendChild(btn)
  }

  tabsEl.appendChild(seg)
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
  if (tabsEl) {
    tabsEl.textContent = ''
    tabsEl.classList.add('hidden')
  }
  if (quotaSectionEl) {
    quotaSectionEl.classList.toggle('hidden', !project)
  }
  if (typeof document !== 'undefined') {
    const drawerTitleEl = document.querySelector?.('#drawer-studio .studio-drawer-head h3')
    if (drawerTitleEl) drawerTitleEl.textContent = '文件空间'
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

  const treeSection = mk('section', 'drawer-section is-first-section')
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
    isPreviewable: (f) => typeof onOpenFileInCanvas === 'function' && isCanvasPreviewableFile(f),
    getDownloadUrl: (f, root) => {
      const scope = f?.spaceScope || f?.scope || (root?.kind === 'shared' ? 'shared_customer' : 'project')
      if (scope === 'shared_customer' || scope === 'shared_studio') {
        return sharedFileContentUrl(f.id, false)
      }
      const pid = f?.projectId || root?.projectId || project?.id
      return pid ? buildFileDownloadUrl(pid, f.id) : '#'
    },
    onSelectFile: (file, root) => {
      const scope = file?.spaceScope || file?.scope || (root?.kind === 'shared' ? 'shared_customer' : 'project')
      const canPreview = typeof onOpenFileInCanvas === 'function' && isCanvasPreviewableFile(file)
      if (canPreview) onOpenFileInCanvas({ ...file, spaceScope: scope }, root)
      else if (typeof onAskAgentForDownload === 'function') onAskAgentForDownload(file, root)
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

  if (!project) return

  const resolvedStudio = studioStatus || getStudioStatus(project)
  const isRunning = resolvedStudio?.state === 'running'
  const zeroCost = isZeroCostContainer(definition) && !isPaygContainer(definition)
  const uploadLocked = isUploadLocked(project)
  const visibleProjectFiles = (Array.isArray(files) ? files : []).filter((f) => !isInternalAgentFile(f))

  const stageDetails = mk('details', 'drawer-stage-details drawer-section')
  const curStageLabel = deriveStageDisplayLabel(definition, project, visibleProjectFiles)
  stageDetails.appendChild(
    mk(
      'summary',
      'drawer-stage-summary',
      isRunning ? `服务阶段与进展 · ${curStageLabel}（制作中）` : `服务阶段与进展 · ${curStageLabel}`,
    ),
  )

  const statusCard = mk('div', `drawer-studio-card${isRunning ? ' is-running' : ''}`)
  statusCard.appendChild(mk('div', 'drawer-studio-head', isRunning ? '协作团队正在处理中' : '协作团队当前待命'))
  const descText = isRunning
    ? formatStudioSummary(resolvedStudio)
    : uploadLocked
      ? zeroCost
        ? '当前处于需求沟通阶段，确认方案后即可上传材料并启动制作。'
        : '当前处于方案沟通阶段，确认订单并付款后即可上传材料并启动制作。'
      : '专属顾问即时响应您的消息；需要整理目录、编制文稿或获取下载链接时直接留言即可。'
  statusCard.appendChild(mk('p', 'drawer-studio-desc', descText))
  stageDetails.appendChild(statusCard)

  const stages = deriveStageList(definition, project)
  const currentIdx = stages.findIndex((s) => s.id === project.currentStageId)
  const list = mk('ol', 'stage-progress-list')
  stages.forEach((stage, idx) => {
    const isDone = project.status === 'completed' || (currentIdx > -1 && idx < currentIdx)
    const isCurrent = project.status !== 'completed' && stage.id === project.currentStageId
    const li = mk('li', `stage-progress-item${isCurrent ? ' is-current' : isDone ? ' is-done' : ''}`)
    const badgeText = isDone ? '✓' : stage.id === 'consult' ? '聊' : String(idx + (stages[0]?.id === 'consult' ? 0 : 1))
    const body = mk('div', 'stage-progress-body')
    body.appendChild(mk('div', 'stage-progress-name', stage.label))
    if (stage.description) body.appendChild(mk('div', 'stage-progress-desc', stage.description))
    li.append(mk('span', 'stage-progress-dot', badgeText), body)
    list.appendChild(li)
  })
  stageDetails.appendChild(list)
  containerEl.appendChild(stageDetails)

  if (!project.purgedAt && typeof onPurge === 'function') {
    const dangerSection = mk('section', 'drawer-section')
    dangerSection.appendChild(
      mk(
        'p',
        'muted small',
        zeroCost
          ? '如需终止本项目并清理云端文件，可删除本项目记录与全部已上传文件。'
          : '如需终止委托并清理云端文件，可销毁本项目及云端文件；未结算的托管金额将自动退回。',
      ),
    )
    const btn = mk('button', 'btn btn-soft-danger full-width', '删除项目并清理文件')
    btn.type = 'button'
    btn.addEventListener('click', () => {
      void onPurge()
    })
    dangerSection.appendChild(btn)
    containerEl.appendChild(dangerSection)
  }
}
