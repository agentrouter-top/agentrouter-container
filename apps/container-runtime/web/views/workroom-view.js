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
  isManualReleaseProject,
  isProjectClosed,
  state,
} from '../modules/state.js'
import { appendGfmInlineTokens, lexGfmBlocks } from '../kit/markdown-gfm.js'
import { renderProjectPreviewStrip } from '../kit/preview-switcher-kit.js'
import { renderStudioStrip } from '../modules/studio-status.js'
import {
  deriveTeamState,
  renderLiveOpsFeed,
  renderLiveTeamBar,
} from '../modules/team-ops.js'
import { isVoiceAttachment } from '../modules/voice-bubble.js'
import { countVisibleProjectFiles } from '../modules/workspace-canvas.js'
import { el, getAnnotationList } from './shell-ui.js'

/**
 * Decide whether the topbar workroom phase pill (`#workroom-phase-text`) should be visible.
 * Hides confusing idle internal stages like `• 文件接收` / `• 空白就绪` in normal workrooms,
 * surfacing a clean subtle status only when actively working/generating or in meaningful states.
 */
export function shouldDisplayWorkroomPhase({
  definition = null,
  project = null,
  studioStatus = null,
  awaitingFrontdesk = false,
} = {}) {
  if (!project) return false
  const isActivelyWorking = studioStatus?.state === 'running' || Boolean(awaitingFrontdesk)
  if (isActivelyWorking) return true
  if (project.purgedAt || project.status === 'completed' || project.status === 'delivered') {
    return true
  }
  if (!isBillingEnabled(definition) || definition?.canvasPluginId === 'sheet') {
    return true
  }
  if (isManualReleaseProject(project)) {
    return true
  }
  return false
}

function isSafeInlineHref(rawHref) {
  const href = String(rawHref || '').trim()
  if (!href) return false
  if (href.startsWith('/api/container/v1/')) return true
  try {
    const parsed = new URL(href)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

export function appendInlineFormattedTokens(targetEl, line) {
  appendGfmInlineTokens(targetEl, line, {
    renderLink({ href, text: label, raw }) {
      if (isSafeInlineHref(href)) {
        const a = document.createElement('a')
        a.className = 'msg-inline-link'
        a.href = href
        a.target = '_blank'
        a.rel = 'noopener noreferrer'
        if (href.startsWith('/api/container/v1/')) {
          a.setAttribute('download', '')
        }
        a.textContent = label
        return a
      }
      return document.createTextNode(raw)
    },
  })
}

function detectCalloutTone(quoteLines) {
  const first = String(quoteLines[0] || '').trim()
  if (/^(?:\[!WARNING\]|\[!CAUTION\]|⚠️|⚠|注意[：:]|风险[：:]|缺口[：:])/i.test(first)) {
    return 'warn'
  }
  if (/^(?:\[!TIP\]|✅|✓|已完成[：:]|通过[：:]|结论[：:])/i.test(first)) {
    return 'pass'
  }
  if (/^(?:\[!IMPORTANT\]|❗|阻断[：:]|高风险[：:]|废标[：:])/i.test(first)) {
    return 'danger'
  }
  return ''
}

export function renderFormattedText(containerEl, text) {
  if (!containerEl || !text) return
  const blocks = lexGfmBlocks(text, { preserveLines: true })

  for (const b of blocks) {
    if (b.type === 'code') {
      const block = document.createElement('div')
      block.className = 'msg-code-block'
      const lang = b.rawLang ? b.lang : ''
      if (lang) {
        const langChip = document.createElement('div')
        langChip.className = 'msg-code-lang'
        langChip.textContent = lang
        block.appendChild(langChip)
      }
      const pre = document.createElement('pre')
      pre.className = 'msg-code-pre'
      const code = document.createElement('code')
      code.textContent = (b.lines || []).join('\n')
      pre.appendChild(code)
      block.appendChild(pre)
      containerEl.appendChild(block)
      continue
    }

    if (b.type === 'table') {
      const alignments = b.aligns || []
      const colCount = Math.max(
        b.headers.length,
        alignments.length,
        ...(b.rows || []).map((r) => r.length),
      )
      const wrap = document.createElement('div')
      wrap.className = 'msg-table-wrap'
      const table = document.createElement('table')
      table.className = 'msg-md-table'

      const thead = document.createElement('thead')
      const headTr = document.createElement('tr')
      for (let c = 0; c < colCount; c += 1) {
        const th = document.createElement('th')
        if (alignments[c] && alignments[c] !== 'left') th.className = `is-align-${alignments[c]}`
        appendInlineFormattedTokens(th, b.headers[c] ?? '')
        headTr.appendChild(th)
      }
      thead.appendChild(headTr)
      table.appendChild(thead)

      const tbody = document.createElement('tbody')
      for (const r of b.rows || []) {
        const tr = document.createElement('tr')
        for (let c = 0; c < colCount; c += 1) {
          const td = document.createElement('td')
          if (alignments[c] && alignments[c] !== 'left') td.className = `is-align-${alignments[c]}`
          appendInlineFormattedTokens(td, r[c] ?? '')
          tr.appendChild(td)
        }
        tbody.appendChild(tr)
      }
      table.appendChild(tbody)
      wrap.appendChild(table)
      containerEl.appendChild(wrap)
      continue
    }

    if (b.type === 'heading') {
      const level = Math.min(4, Math.max(2, (b.depth || b.level || 1) + 1))
      const h = document.createElement('div')
      h.className = `msg-heading msg-h${level}`
      appendInlineFormattedTokens(h, b.text)
      containerEl.appendChild(h)
      continue
    }

    if (b.type === 'hr') {
      const hr = document.createElement('hr')
      hr.className = 'msg-hr'
      containerEl.appendChild(hr)
      continue
    }

    if (b.type === 'blockquote') {
      const rawQuoteLines = Array.isArray(b.lines) && b.lines.length > 0 ? b.lines : [b.text]
      const tone = detectCalloutTone(rawQuoteLines)
      const quoteBlock = document.createElement('div')
      quoteBlock.className = `msg-quote-block${tone ? ` tone-${tone}` : ''}`
      rawQuoteLines.forEach((rawQLine, qIdx) => {
        const cleanQLine =
          qIdx === 0
            ? rawQLine.replace(/^\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i, '')
            : rawQLine
        if (!cleanQLine && qIdx === 0 && rawQuoteLines.length > 1) return
        const p = document.createElement('div')
        p.className =
          qIdx === 0 && (cleanQLine.includes('【引用修订】') || cleanQLine.includes('【引用共享空间】'))
            ? 'msg-quote-head'
            : 'msg-quote-line'
        appendInlineFormattedTokens(p, cleanQLine)
        quoteBlock.appendChild(p)
      })
      containerEl.appendChild(quoteBlock)
      continue
    }

    if (b.type === 'list') {
      const listEl = document.createElement(b.ordered ? 'ol' : 'ul')
      listEl.className = b.ordered ? 'msg-list is-ordered' : 'msg-list'
      if (b.ordered && Number(b.start) > 1) listEl.setAttribute('start', String(b.start))
      ;(b.items || []).forEach((item, idx) => {
        const li = document.createElement('li')
        const depth = Math.max(0, Number(b.depths?.[idx]) || 0)
        if (depth > 0) li.style.marginLeft = `${depth * 18}px`
        appendInlineFormattedTokens(li, item)
        listEl.appendChild(li)
      })
      containerEl.appendChild(listEl)
      continue
    }

    if (b.type === 'paragraph') {
      const para = document.createElement('div')
      para.className = 'msg-para'
      const pLines = Array.isArray(b.lines) && b.lines.length > 0 ? b.lines : [b.text]
      pLines.forEach((ln, idx) => {
        if (idx > 0) para.appendChild(document.createElement('br'))
        appendInlineFormattedTokens(para, ln)
      })
      containerEl.appendChild(para)
    }
  }
}

export function isAutoVoicePlaceholderBody(body, attachments) {
  if (!attachments?.some(isVoiceAttachment)) return false
  const trimmed = String(body || '').trim()
  return /^\[语音消息(?:\s+\d+["”']?)?\]$/.test(trimmed) || trimmed === ''
}

export function createWorkroomView(ctx) {
  let lastCanvasTabsSig = ''
  let lastCanvasContextSig = ''
  let lastStudioDrawerSig = ''
  let lastCanvasTabsResult = null

  function computeFilesFastSignature(list) {
    if (!Array.isArray(list) || list.length === 0) return '0'
    const first = list[0]
    const last = list[list.length - 1]
    const mid = list[list.length >> 1]
    return `${list.length}:${first?.id || ''}:${first?.sha256 || ''}:${first?.path || ''}:${mid?.id || ''}:${mid?.bytes ?? ''}:${last?.id || ''}:${last?.sha256 || ''}:${last?.path || ''}:${last?.version || ''}`
  }

  function computeCanvasTabsSignature(canUpgradePlan) {
    const projs = Array.isArray(state.projects) ? state.projects : []
    const projPart = projs
      .map((p) => `${p?.id || ''}:${p?.title || ''}:${p?.status || ''}:${p?.archivedAt || ''}:${p?.purgedAt || ''}`)
      .join('|')
    const q = state.projectQuota
    const quotaPart = q ? `${q.activeCount}:${q.archivedCount}:${q.maxActiveProjects}:${q.exempt ? 1 : 0}` : ''
    const updatedPart = Object.keys(state.previewUpdatedProjectIds || {}).sort().join(',')
    const errPart = state.previewLimitError
      ? `${state.previewLimitError.activeCount || ''}:${state.previewLimitError.maxActiveProjects || ''}:${state.previewLimitError.message || ''}`
      : ''
    return `${state.viewMode}:${getPreviewProjectId() || ''}:${getChatProjectId() || ''}:${state.previewShowArchived ? 1 : 0}:${canUpgradePlan ? 1 : 0}:${quotaPart}:${updatedPart}:${errPart}:${projPart}`
  }

  function renderTeamOpsSurfaces() {
    if (!state.activeProject || state.viewMode !== 'workroom') {
      renderLiveTeamBar(el('live-team-bar'), { specialists: [] })
      renderLiveOpsFeed(el('live-ops-feed'), { opsFeed: [], subagentTree: null })
      ctx.syncTeamBoardKit?.()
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
    ctx.syncTeamBoardKit?.()

    return teamState
  }

  function renderCanvasProjectTabs({ force = false } = {}) {
    const stripEl = el('canvas-project-tabs')
    if (!stripEl) return null
    const canUpgradePlan = Boolean(
      ctx.commerceKit?.getCapabilities?.()?.billingEnabled ?? isBillingEnabled(state.definition),
    )
    const nextSig = computeCanvasTabsSignature(canUpgradePlan)
    if (!force && nextSig === lastCanvasTabsSig && stripEl.childNodes.length > 0) {
      return lastCanvasTabsResult
    }
    lastCanvasTabsSig = nextSig
    lastCanvasTabsResult = renderProjectPreviewStrip(stripEl, {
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
        renderCanvasProjectTabs({ force: true })
      },
      onUpgradePlan: () => {
        state.previewLimitError = null
        renderCanvasProjectTabs({ force: true })
        void ctx.openCreditsModal?.('wallet')
      },
      onDismissLimitError: () => {
        state.previewLimitError = null
        renderCanvasProjectTabs({ force: true })
      },
    })
    return lastCanvasTabsResult
  }

  function syncWorkroomPhaseBadge(proj = getChatProject() || state.activeProject) {
    const phaseEl = el('workroom-phase-text')
    if (!phaseEl) return
    const isWorking = state.studioStatus?.state === 'running' || Boolean(state.awaitingFrontdesk)
    const showPhase = shouldDisplayWorkroomPhase({
      definition: state.definition,
      project: proj,
      studioStatus: state.studioStatus,
      awaitingFrontdesk: state.awaitingFrontdesk,
    })
    if (!showPhase) {
      phaseEl.textContent = ''
      phaseEl.classList.add('hidden')
      phaseEl.classList.remove('is-working')
      return
    }
    const label = deriveStageDisplayLabel(state.definition, proj, state.activeFiles)
    phaseEl.textContent = isWorking && label === '文件接收' ? '协作处理中' : label
    phaseEl.classList.remove('hidden')
    phaseEl.classList.toggle('is-working', isWorking)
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

    syncWorkroomPhaseBadge(proj)
    ctx.syncWorkroomTopbarVisibility?.()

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

    const canvasCtxSig = [
      state.definition?.id || '',
      previewProj?.id || '',
      previewProj?.updatedAt || '',
      previewProj?.archivedAt || '',
      previewProj?.status || '',
      getChatProjectId() || '',
      isDetached ? 1 : 0,
      state.me?.isExplicitOperator ? 1 : 0,
      computeFilesFastSignature(previewFiles),
      isDetached ? 0 : `${(state.events || []).length}:${state.events?.[state.events.length - 1]?.seq || 0}`,
      `${(previewAnns || []).length}:${previewAnns?.[previewAnns.length - 1]?.status || ''}`,
      `${state.sharedSpaces?.customerFiles?.length || 0}:${state.sharedSpaces?.studioFiles?.length || 0}`,
      state.previewMasterDoc?.docId || (state.previewMasterDoc === null ? 'null' : 'undef'),
      state.previewMasterDoc?.version || '',
    ].join('|')

    if (canvasCtxSig !== lastCanvasContextSig) {
      lastCanvasContextSig = canvasCtxSig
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
    }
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
    const drawerIsOpen =
      typeof ctx.isStudioDrawerOpen === 'function' ? ctx.isStudioDrawerOpen() : true
    if (drawerIsOpen) {
      const drawerSig = [
        previewProj?.id || '',
        previewProj?.status || '',
        computeFilesFastSignature(previewFiles),
        (state.uploadingFiles || []).length,
        state.studioStatus?.state || '',
        state.studioStatus?.updatedAt || '',
        state.activeCanvasFileId || '',
      ].join('|')
      if (drawerSig !== lastStudioDrawerSig) {
        lastStudioDrawerSig = drawerSig
        ctx.renderCurrentStudioDrawer()
      }
    }
    ctx.ensureFallbackPolling()
    return teamState
  }

  function buildBlankProjectEmptyState() {
    const fileCount = countVisibleProjectFiles(state.activeFiles)
    const hasFiles = fileCount > 0

    const wrap = document.createElement('section')
    wrap.id = 'blank-workroom-empty'
    wrap.className = `blank-workroom-empty${hasFiles ? ' has-files' : ''}`
    wrap.setAttribute('aria-label', hasFiles ? '项目材料已就绪' : '直接开始您的专属项目')

    const title = document.createElement('h3')
    title.className = 'blank-workroom-title'
    title.textContent = hasFiles
      ? `已收齐 ${fileCount} 份项目材料，随时开始`
      : '直接开始您的专属项目'

    const desc = document.createElement('p')
    desc.className = 'blank-workroom-desc'
    desc.textContent = hasFiles
      ? '点选下方快捷指令立即启动，或在底部直接输入您的具体要求。'
      : '将项目资料拖入页面任意位置，或点选下方快捷起点开始对话。'

    const prompts = hasFiles
      ? [
          {
            id: 'btn-starter-prompt-1',
            text: '先 30 秒摸排这批材料并给出推进方案',
          },
          {
            id: 'btn-starter-prompt-2',
            text: '帮我梳理材料里的核心规范与缺口',
          },
        ]
      : [
          {
            id: 'btn-starter-prompt-1',
            text: '我有一个新项目，先帮我梳理推进思路和所需材料',
          },
          {
            id: 'btn-starter-prompt-2',
            text: '帮我规划这份方案的核心章节与评分应对重点',
          },
        ]

    const triggerQuickPrompt = (promptText) => {
      ctx.setComposerMode?.('text')
      const input = el('chat-input')
      const canSendImmediately =
        typeof ctx.handleSendTextMessage === 'function' &&
        !ctx.sendingMessage &&
        !(input && input.disabled)
      if (canSendImmediately) {
        if (input) input.value = promptText
        void ctx.handleSendTextMessage(promptText)
        return
      }
      if (input) {
        input.value = promptText
        if (!input.disabled) input.focus()
      }
    }

    const promptsRow = document.createElement('div')
    promptsRow.className = 'blank-starter-prompts'
    promptsRow.setAttribute('role', 'group')
    promptsRow.setAttribute('aria-label', '快捷启动指令')

    for (const item of prompts) {
      const pill = document.createElement('button')
      pill.type = 'button'
      pill.id = item.id
      pill.className = 'blank-prompt-pill'
      pill.dataset.quickPrompt = item.text

      const labelSpan = document.createElement('span')
      labelSpan.className = 'blank-prompt-pill-text'
      labelSpan.textContent = item.text

      const arrowSpan = document.createElement('span')
      arrowSpan.className = 'blank-prompt-pill-arrow'
      arrowSpan.setAttribute('aria-hidden', 'true')
      arrowSpan.textContent = '→'

      pill.append(labelSpan, arrowSpan)
      pill.addEventListener('click', () => triggerQuickPrompt(item.text))
      promptsRow.appendChild(pill)
    }

    wrap.append(title, desc, promptsRow)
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
    syncWorkroomPhaseBadge,
    renderWorkroomChrome,
    buildBlankProjectEmptyState,
    buildConciergeReceiptCard,
  }
}
