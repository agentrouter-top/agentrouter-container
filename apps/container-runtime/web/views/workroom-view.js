// Workroom chrome, team-ops surfaces, rich text formatting, blank-project empty state & concierge receipt card.

import {
  deriveStageDisplayLabel,
  formatBytes,
  getChatProject,
  getChatProjectId,
  getPreviewAnnotations,
  getPreviewFiles,
  getPreviewProject,
  getPreviewProjectId,
  isBillingEnabled,
  isProjectClosed,
  state,
} from '../modules/state.js'
import { renderProjectPreviewStrip } from '../kit/preview-switcher-kit.js'
import { renderStudioStrip } from '../modules/studio-status.js'
import {
  deriveTeamState,
  renderLiveOpsFeed,
  renderLiveTeamBar,
} from '../modules/team-ops.js'
import { isVoiceAttachment } from '../modules/voice-bubble.js'
import { el, getAnnotationList } from './shell-ui.js'

export function appendInlineFormattedTokens(targetEl, line) {
  const tokenRegex = /(\*\*[^*\n]+\*\*|`[^`\n]+`)/g
  let lastIndex = 0
  let match
  tokenRegex.lastIndex = 0
  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      targetEl.appendChild(document.createTextNode(line.slice(lastIndex, match.index)))
    }
    const token = match[0]
    if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
      const strong = document.createElement('strong')
      strong.textContent = token.slice(2, -2)
      targetEl.appendChild(strong)
    } else if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
      const code = document.createElement('code')
      code.textContent = token.slice(1, -1)
      targetEl.appendChild(code)
    } else {
      targetEl.appendChild(document.createTextNode(token))
    }
    lastIndex = match.index + token.length
  }
  if (lastIndex < line.length) {
    targetEl.appendChild(document.createTextNode(line.slice(lastIndex)))
  }
}

export function renderFormattedText(containerEl, text) {
  if (!containerEl || !text) return
  const lines = String(text).split(/\r?\n/)
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    if (/^>\s?/.test(line)) {
      const quoteBlock = document.createElement('div')
      quoteBlock.className = 'msg-quote-block'
      let qIdx = 0
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        const qLine = lines[i].replace(/^>\s?/, '')
        const p = document.createElement('div')
        p.className =
          qIdx === 0 && (qLine.includes('【引用修订】') || qLine.includes('【引用共享空间】'))
            ? 'msg-quote-head'
            : 'msg-quote-line'
        appendInlineFormattedTokens(p, qLine)
        quoteBlock.appendChild(p)
        qIdx += 1
        i += 1
      }
      containerEl.appendChild(quoteBlock)
      if (i < lines.length && lines[i].trim() === '') {
        i += 1
      }
      continue
    }

    if (/^\s*[-•]\s+/.test(line)) {
      const ul = document.createElement('ul')
      ul.className = 'msg-list'
      while (i < lines.length && /^\s*[-•]\s+/.test(lines[i])) {
        const li = document.createElement('li')
        appendInlineFormattedTokens(li, lines[i].replace(/^\s*[-•]\s+/, ''))
        ul.appendChild(li)
        i += 1
      }
      containerEl.appendChild(ul)
      if (i < lines.length && lines[i].trim() === '') i += 1
      continue
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = document.createElement('ol')
      ol.className = 'msg-list is-ordered'
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const li = document.createElement('li')
        appendInlineFormattedTokens(li, lines[i].replace(/^\s*\d+\.\s+/, ''))
        ol.appendChild(li)
        i += 1
      }
      containerEl.appendChild(ol)
      if (i < lines.length && lines[i].trim() === '') i += 1
      continue
    }

    if (line.trim() === '') {
      i += 1
      continue
    }

    const para = document.createElement('div')
    para.className = 'msg-para'
    let firstInPara = true
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^>\s?/.test(lines[i]) &&
      !/^\s*[-•]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      if (!firstInPara) {
        para.appendChild(document.createElement('br'))
      }
      appendInlineFormattedTokens(para, lines[i])
      firstInPara = false
      i += 1
    }
    containerEl.appendChild(para)
  }
}

export function isAutoVoicePlaceholderBody(body, attachments) {
  if (!attachments?.some(isVoiceAttachment)) return false
  const trimmed = String(body || '').trim()
  return /^\[语音消息(?:\s+\d+["”']?)?\]$/.test(trimmed) || trimmed === ''
}

export function createWorkroomView(ctx) {
  function renderTeamOpsSurfaces() {
    if (!state.activeProject || state.viewMode !== 'workroom') {
      renderLiveTeamBar(el('live-team-bar'), { specialists: [] })
      renderLiveOpsFeed(el('live-ops-feed'), { opsFeed: [], subagentTree: null })
      return {
        specialists: [],
        activeSpecialists: [],
        coordinatorReceipt: null,
        opsFeed: [],
        canvasActivities: [],
      }
    }

    const teamState = deriveTeamState({
      definition: state.definition,
      studioStatus: state.studioStatus,
      events: state.events,
      awaitingFrontdesk: isProjectClosed(state.activeProject) ? false : state.awaitingFrontdesk,
      coordinatorReceiptState: isProjectClosed(state.activeProject) ? null : state.coordinatorReceiptState,
    })
    state.canvasActivities = teamState.canvasActivities

    const handleJump = (fileOrId, item, opts = {}) => {
      if (!fileOrId) return
      if (item?.targetSection || (Array.isArray(item?.annotationIds) && item.annotationIds.length > 0)) {
        const firstAnnId = item.annotationIds?.[0] || null
        const matchedAnn = firstAnnId
          ? getAnnotationList().find((a) => a.id === firstAnnId)
          : null
        if (matchedAnn?.anchor) {
          void ctx.workspaceCanvas?.openAndFocus(fileOrId, { ...matchedAnn.anchor, annotationId: matchedAnn.id })
          return
        }
        if (item?.targetSection && !opts.diff) {
          void ctx.workspaceCanvas?.openAndFocus(fileOrId, {
            targetKind: 'file',
            targetId: fileOrId,
            locator: { kind: 'section', sectionTitle: item.targetSection },
          })
          return
        }
      }
      ctx.openFileInWorkspaceCanvas(fileOrId, opts)
    }

    renderLiveTeamBar(el('live-team-bar'), {
      specialists: teamState.specialists,
      studioStatus: state.studioStatus,
      opsFeed: teamState.opsFeed,
      subagentTree: teamState.subagentTree,
      sseStatus: state.sseStatus,
      opsCount: teamState.opsFeed.length,
      opsExpanded: state.liveOpsExpanded,
      onToggleOps: () => {
        state.liveOpsExpanded = !state.liveOpsExpanded
        renderTeamOpsSurfaces()
      },
      onJumpToFile: handleJump,
    })

    renderLiveOpsFeed(el('live-ops-feed'), {
      opsFeed: teamState.opsFeed,
      subagentTree: teamState.subagentTree,
      expanded: state.liveOpsExpanded,
      onToggleExpand: () => {
        state.liveOpsExpanded = !state.liveOpsExpanded
        renderTeamOpsSurfaces()
      },
      onJumpToFile: handleJump,
    })

    ctx.workspaceCanvas?.setCanvasActivity?.(teamState.canvasActivities)

    return teamState
  }

  function renderCanvasProjectTabs() {
    const stripEl = el('canvas-project-tabs')
    if (!stripEl) return null
    const canUpgradePlan = Boolean(
      ctx.commerceKit?.getCapabilities?.()?.billingEnabled ?? isBillingEnabled(state.definition),
    )
    return renderProjectPreviewStrip(stripEl, {
      projects: state.projects,
      projectQuota: state.projectQuota,
      previewProjectId: getPreviewProjectId(),
      chatProjectId: getChatProjectId(),
      showArchived: state.previewShowArchived,
      updatedProjectIds: state.previewUpdatedProjectIds,
      limitError: state.previewLimitError,
      canUpgradePlan,
      visible: state.viewMode === 'workroom',
      onSelectPreviewProject: (projectId) => {
        void ctx.switchPreviewProject?.(projectId)
      },
      onNewProject: (model) => {
        if (model?.quota?.isAtLimit) {
          ctx.handleActiveProjectLimitError?.({
            code: 'active_project_limit_reached',
            status: 403,
            activeCount: model.quota.activeCount,
            archivedCount: model.quota.archivedCount,
            maxActiveProjects: model.quota.maxActiveProjects,
          })
          return
        }
        void ctx.startNewPreviewProjectFromStrip?.()
      },
      onArchiveProject: (projectId, projObj) => {
        void ctx.handleArchiveProject?.(projectId, projObj)
      },
      onUnarchiveProject: (projectId, projObj) => {
        void ctx.handleUnarchiveProject?.(projectId, projObj)
      },
      onToggleShowArchived: (nextShow) => {
        state.previewShowArchived = Boolean(nextShow)
        renderCanvasProjectTabs()
      },
      onUpgradePlan: () => {
        state.previewLimitError = null
        renderCanvasProjectTabs()
        void ctx.openCreditsModal?.('wallet')
      },
      onDismissLimitError: () => {
        state.previewLimitError = null
        renderCanvasProjectTabs()
      },
    })
  }

  function renderWorkroomChrome() {
    const proj = getChatProject() || state.activeProject
    if (!proj) return

    const titleEl = el('workroom-title')
    if (titleEl && !ctx.inlineRenaming) titleEl.textContent = proj.title
    const renameBtn = el('btn-rename-project')
    if (renameBtn && !ctx.inlineRenaming) {
      renameBtn.classList.toggle('hidden', Boolean(proj.purgedAt))
    }

    const phaseEl = el('workroom-phase-text')
    if (phaseEl) phaseEl.textContent = deriveStageDisplayLabel(state.definition, proj, state.activeFiles)

    if (proj.purgedAt) {
      ctx.showBanner('此项目已清理，云端文件已删除。', 'info')
    } else if (proj.status === 'completed') {
      const isOpsCanvas = state.definition?.canvasPluginId === 'ops-canvas'
      const hasOpsDecidedTimeline =
        isOpsCanvas &&
        (state.events || []).some(
          (e) =>
            e?.payload?.meta?.callbackStatus === 'sent' ||
            e?.payload?.kind === 'card_response',
        )
      if (proj.intakeData?.signalCase?.status === 'recovered_upstream') {
        ctx.showBanner('上游渠道探针已恢复正常，本工单关联门禁已自动失效归档。', 'ok')
      } else if (hasOpsDecidedTimeline) {
        ctx.showBanner('')
      } else if (!isBillingEnabled(state.definition)) {
        ctx.showBanner('此工单已完成审批并已回执。', 'ok')
      } else {
        ctx.showBanner('此项目已完成验收归档，感谢您的信任。', 'ok')
      }
    }

    ctx.renderOperatorControlBar()
    ctx.renderConciergeManualBanner()
    ctx.refreshFrontdeskIndicator()
    ctx.renderQuotaSurfaces()
    ctx.updateComposerLockAndDisabled()

    const previewProj = getPreviewProject() || proj
    const previewFiles = getPreviewFiles()
    const previewAnns = getPreviewAnnotations()
    const isDetached = Boolean(
      getPreviewProjectId() && getChatProjectId() && getPreviewProjectId() !== getChatProjectId(),
    )

    ctx.workspaceCanvas?.setProjectContext({
      definition: state.definition,
      project: previewProj,
      chatProjectId: getChatProjectId(),
      isExplicitOperator: Boolean(state.me?.isExplicitOperator),
      files: previewFiles,
      events: isDetached ? [] : state.events,
      sharedSpaces: state.sharedSpaces,
      annotations: previewAnns,
      annotationPresets: state.definition?.annotationPresets,
      masterDoc: state.previewMasterDoc !== undefined ? state.previewMasterDoc : undefined,
      preserveOpenOnSwitch: isDetached,
    })
    renderCanvasProjectTabs()
    ctx.updateOpenCanvasButton()
    ctx.updateSpaceTriggerBadges()

    renderStudioStrip(el('studio-status-strip'), {
      project: proj,
      definition: state.definition,
      studioStatus: state.studioStatus,
      onOpenProgress: () => ctx.openStudioProgressDrawer('project'),
    })
    ctx.financeStorefront?.adaptWorkroomChrome({
      project: proj,
      studioStatus: state.studioStatus,
    })

    const teamState = renderTeamOpsSurfaces()
    ctx.renderCurrentStudioDrawer()
    ctx.ensureFallbackPolling()
    return teamState
  }

  function buildBlankProjectEmptyState() {
    const wrap = document.createElement('section')
    wrap.id = 'blank-workroom-empty'
    wrap.className = 'blank-workroom-empty'
    wrap.setAttribute('aria-label', '空白项目已就绪')

    const badge = document.createElement('div')
    badge.className = 'blank-workroom-badge'
    const dot = document.createElement('span')
    dot.className = 'blank-workroom-badge-dot'
    dot.setAttribute('aria-hidden', 'true')
    const badgeText = document.createElement('span')
    badgeText.textContent = '空白项目已就绪'
    badge.append(dot, badgeText)

    const title = document.createElement('h3')
    title.className = 'blank-workroom-title'
    title.textContent = '直接开始您的专属项目'

    const desc = document.createElement('p')
    desc.className = 'blank-workroom-desc'
    desc.textContent =
      '未加载范本，也不会自动发起对话。将参考资料拖入页面任意位置放入「项目空间」，或直接在下方打字与发语音启动协作。'

    wrap.append(badge, title, desc)

    const fileCount = Array.isArray(state.activeFiles) ? state.activeFiles.length : 0
    if (fileCount > 0) {
      const statusNote = document.createElement('div')
      statusNote.className = 'blank-workroom-file-status'
      statusNote.textContent = `项目空间已存入 ${fileCount} 份材料 · 发消息或点击下方「一并交给团队」即可启动处理`
      wrap.appendChild(statusNote)
    }

    const actions = document.createElement('div')
    actions.className = 'blank-workroom-actions'

    const makeTile = ({ id, tag, heading, sub, onClick }) => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.id = id
      btn.className = 'blank-workroom-tile'
      btn.addEventListener('click', onClick)

      const tagEl = document.createElement('span')
      tagEl.className = 'blank-workroom-tile-tag'
      tagEl.textContent = tag

      const headEl = document.createElement('span')
      headEl.className = 'blank-workroom-tile-head'
      headEl.textContent = heading

      const subEl = document.createElement('span')
      subEl.className = 'blank-workroom-tile-sub'
      subEl.textContent = sub

      btn.append(tagEl, headEl, subEl)
      return btn
    }

    const spaceFileInput = document.createElement('input')
    spaceFileInput.type = 'file'
    spaceFileInput.id = 'blank-space-file-input'
    spaceFileInput.multiple = true
    spaceFileInput.hidden = true
    spaceFileInput.addEventListener('change', (e) => {
      const picked = Array.from(e.target.files || [])
      e.target.value = ''
      if (picked.length > 0) {
        void ctx.handleUploadProjectFiles(picked)
      }
    })
    wrap.appendChild(spaceFileInput)

    actions.append(
      makeTile({
        id: 'btn-blank-empty-upload',
        tag: '项目空间',
        heading: '拖入或上传材料',
        sub: '支持 PDF、Word、Excel、图片等，静默暂存不消耗对话',
        onClick: () => {
          spaceFileInput.click()
        },
      }),
      makeTile({
        id: 'btn-blank-empty-shared',
        tag: '共享空间',
        heading: '复用已有资料',
        sub: '从企业通用资料与历史沉淀中一键引用或查阅',
        onClick: () => {
          ctx.openStudioProgressDrawer('shared')
        },
      }),
      makeTile({
        id: 'btn-blank-empty-chat',
        tag: '随时开聊',
        heading: '输入需求或发语音',
        sub: '发消息后专属顾问与交付团队将立即接手推进',
        onClick: () => {
          ctx.setComposerMode('text')
          const input = el('chat-input')
          if (input && !input.disabled) input.focus()
        },
      }),
    )

    wrap.appendChild(actions)
    return wrap
  }

  function buildConciergeReceiptCard() {
    const card = document.createElement('section')
    card.id = 'concierge-receipt-card'
    card.className = 'concierge-receipt-card'
    card.setAttribute('aria-label', '项目资料已受理')

    const inputFiles = (state.activeFiles || []).filter(
      (f) => f && f.area === 'inputs' && !String(f.mimeType || '').startsWith('audio/'),
    )

    const badge = document.createElement('div')
    badge.className = 'concierge-receipt-badge'
    const dot = document.createElement('span')
    dot.className = 'blank-workroom-badge-dot'
    dot.setAttribute('aria-hidden', 'true')
    const badgeText = document.createElement('span')
    badgeText.textContent = '人工把关 · 专属团队已受理'
    badge.append(dot, badgeText)

    const title = document.createElement('h3')
    title.className = 'concierge-receipt-title'
    title.textContent =
      inputFiles.length > 0
        ? `已收到全部 ${inputFiles.length} 份资料 · 专属团队正在为您整理打磨`
        : '项目已受理 · 专属交付团队已就位'

    const desc = document.createElement('p')
    desc.className = 'concierge-receipt-desc'
    desc.textContent =
      '您无需等待自动回复，可随时继续拖入补充文件或在下方留言。成稿经专属团队人工把关审核定稿后，将第一时间推送至右侧画布供您查收与导出 Word。'

    card.append(badge, title, desc)

    if (inputFiles.length > 0) {
      const list = document.createElement('div')
      list.className = 'concierge-receipt-files'
      for (const f of inputFiles) {
        const row = document.createElement('div')
        row.className = 'concierge-receipt-file-item'
        const name = document.createElement('span')
        name.className = 'concierge-receipt-file-name'
        name.textContent = f.filename
        const size = document.createElement('span')
        size.className = 'concierge-receipt-file-size'
        size.textContent = formatBytes(f.bytes)
        row.append(name, size)
        list.appendChild(row)
      }
      card.appendChild(list)
    }

    const actions = document.createElement('div')
    actions.className = 'concierge-receipt-actions'

    const extraInput = document.createElement('input')
    extraInput.type = 'file'
    extraInput.multiple = true
    extraInput.hidden = true
    extraInput.addEventListener('change', (e) => {
      const picked = Array.from(e.target.files || [])
      e.target.value = ''
      if (picked.length > 0) void ctx.handleUploadProjectFiles(picked)
    })
    card.appendChild(extraInput)

    const addFileBtn = document.createElement('button')
    addFileBtn.type = 'button'
    addFileBtn.className = 'btn btn-secondary btn-touch'
    addFileBtn.textContent = '+ 继续补充材料'
    addFileBtn.addEventListener('click', () => extraInput.click())

    const focusChatBtn = document.createElement('button')
    focusChatBtn.type = 'button'
    focusChatBtn.className = 'btn btn-ghost btn-touch'
    focusChatBtn.textContent = '给团队补充留言'
    focusChatBtn.addEventListener('click', () => {
      ctx.setComposerMode('text')
      const input = el('chat-input')
      if (input && !input.disabled) input.focus()
    })

    actions.append(addFileBtn, focusChatBtn)
    card.appendChild(actions)
    return card
  }

  return {
    renderCanvasProjectTabs,
    renderTeamOpsSurfaces,
    renderWorkroomChrome,
    buildBlankProjectEmptyState,
    buildConciergeReceiptCard,
  }
}
