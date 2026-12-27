// Workroom event timeline renderer: text messages, starter template launch cards, voice bubbles,
// annotations/batches/resolutions, external signals, interactive cards, L1 receipt & failed retries.

import * as api from '../modules/api.js'
import { renderInteractiveCard } from '../modules/cards.js'
import {
  DEFAULT_WATERFALL_VARIANT,
  applyWaterfallProgressiveReveal,
  applyWaterfallVariant,
  buildWaterfallSpeakerKey,
  coalesceInlineActionBeats,
  createWaterfallActionGroup,
  createWaterfallMessageContainer,
  createWaterfallMetaHeader,
  createWaterfallOptionStrip,
  extractInlineActionBeat,
  isInlineActionEventKind,
  normalizeWaterfallVariant,
} from '../kit/elements/waterfall-feed.js'
import {
  formatBytes,
  formatTime,
  formatYuanShort,
  isBillingEnabled,
  isBlankProject,
  isManualReleaseProject,
  isNonChatEventKind,
  isPaygContainer,
  isProjectClosed,
  isZeroCostContainer,
  state,
} from '../modules/state.js'
import {
  renderCoordinatorReceiptCard,
  resolveSpecialistDirectory,
  sanitizeCustomerText,
} from '../modules/team-ops.js'
import { isInlineAudioAttachment, renderInlineAudioBar } from '../modules/inline-audio-bar.js'
import { isVoiceAttachment, renderVoiceBubble } from '../modules/voice-bubble.js'
import { isCanvasPreviewableFile } from '../modules/workspace-canvas.js'
import {
  TIMELINE_ANNOTATION_STATUS_LABELS,
  el,
  getAnnotationList,
  resolveAnnotationPresetTone,
} from './shell-ui.js'
import { isAutoVoicePlaceholderBody, renderFormattedText } from './workroom-view.js'
import { mountV5StreamDock } from '../features/v5-stream/index.js'

export function createTimelineRenderer(ctx) {
  function resolveWaterfallVariant() {
    return normalizeWaterfallVariant(
      ctx.waterfallVariant ||
        state.timelineVariant ||
        state.definition?.uiPolicy?.timelineVariant ||
        DEFAULT_WATERFALL_VARIANT,
    )
  }

  function triggerWaterfallOption(option) {
    const promptText = String(option?.prompt || option?.label || option?.text || '').trim()
    if (!promptText) return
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

  function renderTextEventBody(row, evt, role, lane, payload, fileNameMap, { isNewRow = false } = {}) {
    const attachments = payload.attachments || []
    const audioBarAtts = attachments.filter(isInlineAudioAttachment)
    const voiceAtts = attachments.filter((a) => isVoiceAttachment(a) && !isInlineAudioAttachment(a))
    const fileAtts = attachments.filter((a) => !isVoiceAttachment(a) && !isInlineAudioAttachment(a))
    const suppressTextBubble = isAutoVoicePlaceholderBody(payload.body, attachments)
    let cleanBody =
      role === 'agent'
        ? sanitizeCustomerText(payload.body, {
            fileMap: fileNameMap,
            stripMdExt: true,
            definition: state.definition,
          })
            .replace(/槽位/g, '待完善项')
            .replace(/1\s*键/g, '一键')
        : payload.body
    if (
      state.definition?.canvasPluginId === 'ops-canvas' &&
      role === 'system' &&
      typeof cleanBody === 'string' &&
      (payload.meta?.callbackStatus || evt.actor?.name === '审批回执')
    ) {
      cleanBody = cleanBody.replace(/^已回执[：:]\s*/, '')
    }

    const rawOptions = Array.isArray(payload.meta?.quickOptions)
      ? payload.meta.quickOptions
      : Array.isArray(payload.meta?.options)
        ? payload.meta.options
        : []

    if (!suppressTextBubble || fileAtts.length > 0 || (role === 'agent' && rawOptions.length > 0)) {
      const { bubbleEl, bodyEl } = createWaterfallMessageContainer({
        role,
        lane,
        timeText: formatTime(evt.createdAt),
      })
      if (!suppressTextBubble && cleanBody) {
        renderFormattedText(bodyEl, cleanBody)
      }
      if (fileAtts.length > 0 && state.activeProjectId) {
        const attWrap = document.createElement('div')
        attWrap.className = 'msg-attachments'
        for (const att of fileAtts) {
          const canPreview = isCanvasPreviewableFile(att)
          const a = document.createElement('a')
          a.className = 'msg-file-link'
          a.href = api.buildFileDownloadUrl(state.activeProjectId, att.fileId)
          a.target = '_blank'
          a.rel = 'noopener'
          a.textContent = canPreview
            ? `${att.filename} (${formatBytes(att.bytes)}) · 在线查看`
            : `${att.filename} (${formatBytes(att.bytes)})`
          if (canPreview) {
            a.addEventListener('click', (e) => {
              e.preventDefault()
              ctx.openFileInWorkspaceCanvas(att)
            })
          }
          attWrap.appendChild(a)
        }
        bodyEl.appendChild(attWrap)
      }
      if (role === 'agent' && rawOptions.length > 0) {
        const optionStrip = createWaterfallOptionStrip({
          items: rawOptions,
          onSelect: triggerWaterfallOption,
        })
        if (optionStrip) bodyEl.appendChild(optionStrip)
      }
      if (role === 'agent' && isNewRow) {
        const reveal = applyWaterfallProgressiveReveal(bodyEl, { isNew: true })
        if (reveal.animatedCount > 0) {
          row.classList.add('wf-has-progressive-reveal')
        }
      }
      row.appendChild(bubbleEl)
    }

    // Proactive Starter Template Quick-Open Card (prominent 1-tap open on mobile; quiet bar on desktop)
    const starterFileId =
      payload.meta?.starterFileId ||
      (evt.actor?.id === 'template_guide'
        ? state.activeProject?.intakeData?.starterTemplateFileId
        : null)
    if (role === 'agent' && starterFileId) {
      const starterFileObj =
        state.activeFiles.find((f) => f.id === starterFileId) ||
        state.activeFiles.find((f) => f.area === 'deliverables') ||
        null
      if (starterFileObj) {
        const verLabel = starterFileObj.version || payload.meta?.versionLabel || 'v0.1'
        const cardBtn = document.createElement('button')
        cardBtn.type = 'button'
        cardBtn.className = 'template-launch-card'
        cardBtn.dataset.starterFileId = starterFileObj.id

        const head = document.createElement('div')
        head.className = 'template-launch-card-head'

        const docIcon = document.createElement('span')
        docIcon.className = 'template-launch-icon'
        docIcon.setAttribute('aria-hidden', 'true')

        const nameWrap = document.createElement('div')
        nameWrap.className = 'template-launch-meta'
        const nameEl = document.createElement('div')
        nameEl.className = 'template-launch-filename'
        nameEl.textContent = starterFileObj.filename.replace(/\.(?:md|markdown)$/i, '')
        const subEl = document.createElement('div')
        subEl.className = 'template-launch-sub'
        const isSheetTimeline = state.definition?.canvasPluginId === 'sheet'
        subEl.textContent = isSheetTimeline
          ? `项目空间 · ${verLabel} 可编辑工作簿`
          : `项目空间 · ${verLabel} 可改范本`
        nameWrap.append(nameEl, subEl)

        head.append(docIcon, nameWrap)

        const actionRow = document.createElement('div')
        actionRow.className = 'template-launch-cta'
        actionRow.textContent = isSheetTimeline
          ? `打开对账工作簿（${verLabel}）→`
          : `打开范本正文（${verLabel}）→`

        cardBtn.append(head, actionRow)
        cardBtn.addEventListener('click', () => {
          ctx.openFileInWorkspaceCanvas(starterFileObj)
        })
        row.appendChild(cardBtn)
      }
    }

    for (const vAtt of voiceAtts) {
      if (state.activeProjectId) {
        row.appendChild(renderVoiceBubble({ projectId: state.activeProjectId, attachment: vAtt, role }))
      }
    }
    for (const aAtt of audioBarAtts) {
      const bar = renderInlineAudioBar({ attachment: aAtt, projectId: state.activeProjectId })
      if (bar) row.appendChild(bar)
    }
  }

  function renderAnnotationEventBody(row, payload, fileNameMap) {
    const liveAnn = getAnnotationList().find((a) => a.id === payload.annotationId) || null
    const status = liveAnn?.status || payload.status || 'open'
    if (state.definition?.canvasPluginId === 'sheet' && (status === 'open' || status === 'dismissed')) {
      return false
    }
    const anchor = liveAnn?.anchor || payload.anchor
    const locator = anchor?.locator || {}
    const tone = resolveAnnotationPresetTone(payload.presetId)

    const card = document.createElement('div')
    card.className = `annotation-timeline-card tone-${tone} status-${status}`
    card.dataset.annotationId = payload.annotationId

    const head = document.createElement('div')
    head.className = 'annotation-tl-head'
    const presetBadge = document.createElement('span')
    presetBadge.className = `annotation-status-chip tone-${tone}`
    presetBadge.textContent = payload.presetLabel || payload.presetId
    const statusPill = document.createElement('span')
    statusPill.className = `annotation-lifecycle-pill status-${status}`
    statusPill.textContent = TIMELINE_ANNOTATION_STATUS_LABELS[status] || status
    head.append(presetBadge, statusPill)

    if (locator.sectionTitle) {
      const secLabel = document.createElement('span')
      secLabel.className = 'annotation-tl-section'
      secLabel.textContent = locator.sectionTitle
      head.appendChild(secLabel)
    }
    card.appendChild(head)

    if (locator.exact) {
      const quoteEl = document.createElement('div')
      quoteEl.className = 'annotation-tl-quote'
      quoteEl.textContent = `“${locator.exact}”`
      card.appendChild(quoteEl)
    }

    const commentText = liveAnn?.comment ?? payload.comment
    if (commentText) {
      const noteEl = document.createElement('div')
      noteEl.className = 'annotation-tl-note'
      noteEl.textContent = commentText
      card.appendChild(noteEl)
    }

    if (liveAnn?.resolutionNote) {
      const resNote = document.createElement('div')
      resNote.className = 'annotation-tl-resolution'
      resNote.textContent = `处理说明：${sanitizeCustomerText(liveAnn.resolutionNote, { fileMap: fileNameMap, definition: state.definition })}`
      card.appendChild(resNote)
    }

    const foot = document.createElement('div')
    foot.className = 'annotation-tl-foot'
    if (anchor?.targetId) {
      const jumpBtn = document.createElement('button')
      jumpBtn.type = 'button'
      jumpBtn.className = 'annotation-tl-jump-btn'
      jumpBtn.textContent = state.definition?.canvasPluginId === 'sheet' ? '定位到该行' : '定位到原文'
      jumpBtn.addEventListener('click', () => {
        void ctx.workspaceCanvas?.openAndFocus(anchor.targetId, {
          ...anchor,
          annotationId: payload.annotationId,
        })
      })
      foot.appendChild(jumpBtn)
    }
    card.appendChild(foot)
    row.appendChild(card)
    return true
  }

  function renderAnnotationBatchEventBody(row, payload, fileNameMap) {
    const card = document.createElement('div')
    card.className = 'annotation-timeline-card is-batch'
    card.dataset.batchId = payload.batchId

    const head = document.createElement('div')
    head.className = 'annotation-tl-head'
    const badge = document.createElement('span')
    badge.className = 'annotation-status-chip tone-accent'
    badge.textContent = `批量批注 · ${payload.annotationIds?.length || 0} 处`
    head.appendChild(badge)
    if (payload.triageDecision) {
      const tri = document.createElement('span')
      tri.className = 'annotation-lifecycle-pill status-triaged'
      tri.textContent = payload.triageDecision
      head.appendChild(tri)
    }
    card.appendChild(head)

    if (payload.summary) {
      const sumEl = document.createElement('div')
      sumEl.className = 'annotation-tl-note'
      sumEl.textContent = sanitizeCustomerText(payload.summary, { fileMap: fileNameMap, definition: state.definition })
      card.appendChild(sumEl)
    }

    const firstAnn = getAnnotationList().find((a) => payload.annotationIds?.includes(a.id)) || null
    if (firstAnn?.anchor?.targetId) {
      const foot = document.createElement('div')
      foot.className = 'annotation-tl-foot'
      const jumpBtn = document.createElement('button')
      jumpBtn.type = 'button'
      jumpBtn.className = 'annotation-tl-jump-btn'
      jumpBtn.textContent = state.definition?.canvasPluginId === 'sheet' ? '定位到该行' : '定位到原文'
      jumpBtn.addEventListener('click', () => {
        void ctx.workspaceCanvas?.openAndFocus(firstAnn.anchor.targetId, {
          ...firstAnn.anchor,
          annotationId: firstAnn.id,
        })
      })
      foot.appendChild(jumpBtn)
      card.appendChild(foot)
    }
    row.appendChild(card)
  }

  function renderAnnotationResolutionEventBody(row, payload, fileNameMap) {
    const status = payload.status || 'resolved'
    const card = document.createElement('div')
    card.className = `annotation-timeline-card is-resolution status-${status}`

    const head = document.createElement('div')
    head.className = 'annotation-tl-head'
    const pill = document.createElement('span')
    pill.className = `annotation-lifecycle-pill status-${status}`
    pill.textContent = TIMELINE_ANNOTATION_STATUS_LABELS[status] || status
    const countLbl = document.createElement('span')
    countLbl.className = 'annotation-tl-section'
    countLbl.textContent = `处理 ${payload.annotationIds?.length || 0} 处批注`
    head.append(pill, countLbl)

    if (payload.specialistRole) {
      const specDir = resolveSpecialistDirectory(state.definition, state.studioStatus, state.events)
      const dirEntry = specDir.get(payload.specialistRole)
      const isCoord = payload.specialistRole === 'delivery_lead' || payload.specialistRole === 'coordinator'
      const resolvedRoleLabel =
        payload.specialistLabel ||
        dirEntry?.label ||
        (isCoord ? state.definition?.agentProfile?.coordinatorLabel || '项目统筹' : '协作专员')
      const roleTag = document.createElement('span')
      roleTag.className = 'annotation-tl-role'
      roleTag.textContent = resolvedRoleLabel
      head.appendChild(roleTag)
    }
    card.appendChild(head)

    if (payload.note) {
      const noteEl = document.createElement('div')
      noteEl.className = 'annotation-tl-resolution'
      noteEl.textContent = sanitizeCustomerText(payload.note, { fileMap: fileNameMap, definition: state.definition })
      card.appendChild(noteEl)
    }

    const firstAnn = getAnnotationList().find((a) => payload.annotationIds?.includes(a.id)) || null
    const jumpAnchor = payload.targetAnchor || firstAnn?.anchor || null
    if (jumpAnchor?.targetId) {
      const foot = document.createElement('div')
      foot.className = 'annotation-tl-foot'
      const jumpBtn = document.createElement('button')
      jumpBtn.type = 'button'
      jumpBtn.className = 'annotation-tl-jump-btn'
      jumpBtn.textContent = state.definition?.canvasPluginId === 'sheet' ? '定位到该行' : '定位到原文'
      jumpBtn.addEventListener('click', () => {
        void ctx.workspaceCanvas?.openAndFocus(jumpAnchor.targetId, {
          ...jumpAnchor,
          ...(firstAnn?.id ? { annotationId: firstAnn.id } : {}),
        })
      })
      foot.appendChild(jumpBtn)
      card.appendChild(foot)
    }
    row.appendChild(card)
  }

  function renderSignalEventBody(row, payload) {
    const sigCard = document.createElement('div')
    const sevKey = String(payload.severity || 'warn').toLowerCase()
    const sevLabels = {
      critical: '严重 · CRITICAL',
      warn: '告警 · WARN',
      info: '提示 · INFO',
    }
    sigCard.className = `signal-timeline-card severity-${sevKey}`
    sigCard.dataset.signalEventId = payload.eventId || ''

    const head = document.createElement('div')
    head.className = 'signal-tl-head'
    const sevBadge = document.createElement('span')
    sevBadge.className = `ops-severity-pill severity-${sevKey}`
    sevBadge.textContent = sevLabels[sevKey] || sevKey.toUpperCase()
    const typeEl = document.createElement('code')
    typeEl.className = 'signal-tl-type'
    typeEl.textContent = payload.eventType || 'signal'
    const coalBadge = document.createElement('span')
    coalBadge.className = `signal-tl-coalesce${payload.coalesced ? ' is-coalesced' : ''}`
    coalBadge.textContent = payload.coalesced ? '合单追加' : '首次建单'
    head.append(sevBadge, typeEl, coalBadge)
    if (payload.coalesced || Number(payload.occurrenceCount || 0) > 1) {
      const countPill = document.createElement('span')
      countPill.className = 'ops-occurrence-pill'
      countPill.textContent = `共 ${payload.occurrenceCount || 1} 次告警`
      head.appendChild(countPill)
    }
    sigCard.appendChild(head)

    const meta = document.createElement('div')
    meta.className = 'signal-tl-meta'
    meta.textContent = `对象：${payload.subject || '-'} · Trace：${payload.traceId || '-'}`
    sigCard.appendChild(meta)

    const foot = document.createElement('div')
    foot.className = 'signal-tl-foot'
    const focusBtn = document.createElement('button')
    focusBtn.type = 'button'
    focusBtn.className = 'signal-tl-open-btn'
    focusBtn.textContent = '在成果画布查看取证'
    focusBtn.addEventListener('click', () => {
      const target = ctx.workspaceCanvas?.getDefaultOpenFile()
      if (target) ctx.openFileInWorkspaceCanvas(target)
    })
    foot.appendChild(focusBtn)
    sigCard.appendChild(foot)

    row.appendChild(sigCard)
  }

  function syncV5StreamSurface() {
    const v5 = ctx.v5Stream || mountV5StreamDock(ctx)
    v5?.syncFromState?.()
  }

  function renderTimeline() {
    const timelineEl = el('timeline')
    ctx.renderComposerRetryBar()
    if (!timelineEl) {
      syncV5StreamSurface()
      return
    }
    const variant = resolveWaterfallVariant()
    applyWaterfallVariant(timelineEl, variant)

    const scrollBox = el('timeline-scroll')
    const wasNearBottom = scrollBox
      ? scrollBox.scrollHeight - scrollBox.scrollTop - scrollBox.clientHeight <= 140
      : true

    const teamState = ctx.renderTeamOpsSurfaces()
    const failedForTimeline = ctx.getFailedMessagesForCurrentView()
    const projectKey = state.activeProjectId || '__none__'
    const isInitialProjectRender = ctx.seenTimelineProjectId !== projectKey
    if (isInitialProjectRender) {
      ctx.seenTimelineProjectId = projectKey
      ctx.seenTimelineEventKeys.clear()
    }

    const fileNameMap = new Map()
    for (const f of state.activeFiles || []) {
      if (f?.id && f?.filename) fileNameMap.set(f.id, f.filename)
    }

    const specialistDir = resolveSpecialistDirectory(state.definition, state.studioStatus, state.events)

    const respondedCardIds = new Set()
    for (const evt of state.events) {
      if (evt.payload?.kind === 'card_response') {
        respondedCardIds.add(evt.payload.cardId)
      }
    }

    const frag = document.createDocumentFragment()
    const isManualProject = isManualReleaseProject(state.activeProject)
    const hasPublishedDeliverable = (state.activeFiles || []).some((f) => f && f.area === 'deliverables')

    if (state.events.length === 0 && !teamState.coordinatorReceipt && failedForTimeline.length === 0) {
      if (isManualProject) {
        frag.appendChild(ctx.buildConciergeReceiptCard())
      } else if (isBlankProject(state.activeProject)) {
        frag.appendChild(ctx.buildBlankProjectEmptyState())
      } else {
        const empty = document.createElement('div')
        empty.className = 'milestone-pill'
        empty.textContent = '已进入专属交付空间，顾问正在为您查看需求…'
        frag.appendChild(empty)
      }
      timelineEl.replaceChildren(frag)
      syncV5StreamSurface()
      return
    }

    // In manual_release mode before official delivery, show the serene receipt card at the top of the timeline
    // even when the customer also included a note or follow-up messages.
    if (isManualProject && !hasPublishedDeliverable && !state.activeProject?.purgedAt) {
      frag.appendChild(ctx.buildConciergeReceiptCard())
    }

    let lastSpeakerKey = null
    let pendingActionBeats = []
    let pendingActionHasNew = false

    const flushPendingActionBeats = ({ trailing = false } = {}) => {
      if (pendingActionBeats.length === 0) return
      let beatsToRender = coalesceInlineActionBeats(pendingActionBeats)
      if (trailing) {
        const traceEl = el('team-activity-trace')
        const hasVisibleBottomTrace = Boolean(
          traceEl && !traceEl.classList.contains('hidden') && traceEl.childNodes.length > 0,
        )
        if (hasVisibleBottomTrace) {
          beatsToRender = beatsToRender.filter((beat) =>
            !((beat.isToolActivity || beat.kind === 'cli_action') && beat.status === 'running') &&
            !(beat.isToolActivity && beat.status === 'warn'),
          )
        }
      }
      if (beatsToRender.length > 0) {
        const groupEl = createWaterfallActionGroup(beatsToRender, {
          isNew: pendingActionHasNew,
          onOpenFile: (fileId) => ctx.openFileInWorkspaceCanvas?.(fileId),
        })
        if (groupEl) frag.appendChild(groupEl)
      }
      pendingActionBeats = []
      pendingActionHasNew = false
    }

    for (const evt of state.events) {
      const role = evt.actor?.role || 'system'
      const payload = evt.payload || evt
      const lane = payload?.lane || (role === 'agent' ? 'frontdesk' : role)

      const evtKey =
        evt.seq != null ? `seq:${evt.seq}` : evt.id ? `id:${evt.id}` : null
      const isNewRow = Boolean(evtKey && !isInitialProjectRender && !ctx.seenTimelineEventKeys.has(evtKey))
      if (evtKey) ctx.seenTimelineEventKeys.add(evtKey)

      if (isInlineActionEventKind(payload?.kind)) {
        const beat = extractInlineActionBeat(evt, {
          sanitizeText: (raw) =>
            sanitizeCustomerText(raw, {
              fileMap: fileNameMap,
              stripMdExt: true,
              definition: state.definition,
            }),
          resolveRoleLabel: (r) => specialistDir.get(r)?.label || null,
          fileNameMap,
        })
        if (beat) {
          pendingActionBeats.push({ ...beat, isNew: isNewRow })
          if (isNewRow) pendingActionHasNew = true
        }
        continue
      }

      if (isNonChatEventKind(payload?.kind)) {
        continue
      }

      if (payload.kind === 'milestone') {
        // Fold routine progress milestones into stage truth / L2 trace instead of cluttering chat;
        // retain only terminal lifecycle milestones.
        if (payload.stageId !== 'project.purged' && payload.stageId !== 'project.completed') {
          continue
        }
        flushPendingActionBeats({ trailing: false })
        lastSpeakerKey = null
        const pill = document.createElement('div')
        pill.className = 'milestone-pill'
        pill.dataset.eventSeq = String(evt.seq)
        const summary = payload.summary ? ` · ${sanitizeCustomerText(payload.summary, { fileMap: fileNameMap })}` : ''
        pill.textContent = `${payload.label}${summary}`
        frag.appendChild(pill)
        continue
      }

      if (payload.kind === 'card_response') {
        flushPendingActionBeats({ trailing: false })
        lastSpeakerKey = null
        const pill = document.createElement('div')
        pill.className = 'card-response-pill'
        pill.dataset.eventSeq = String(evt.seq)
        const billingEnabled = isBillingEnabled(state.definition)
        const zeroCost = isZeroCostContainer(state.definition) && !isPaygContainer(state.definition)
        const actionLabels = {
          approve: !billingEnabled
            ? '已批准执行'
            : zeroCost || !(typeof payload.chargedCredits === 'number' && payload.chargedCredits > 0)
              ? '已确认方案并开始'
              : '已确认方案并完成下单',
          request_revision: billingEnabled ? '已申请调整方案' : '已退回复核',
          reject: !billingEnabled ? '已驳回并维持现状' : '已取消本次委托',
          submit: '已提交补充信息',
          accept: '已确认验收成稿',
          request_changes: '已提交修改意见',
          commit_vault: '已存入企业资料库',
          dismiss: '已跳过资料库保存',
        }
        const isOpsCanvas = state.definition?.canvasPluginId === 'ops-canvas'
        const parts = [actionLabels[payload.action] || `已完成操作 (${payload.action})`]
        if (payload.comment && !isOpsCanvas) parts.push(`说明：${payload.comment}`)
        if (billingEnabled && typeof payload.chargedCredits === 'number' && payload.chargedCredits > 0) {
          parts.push(`托管 ${formatYuanShort(payload.chargedCredits)}`)
        }
        pill.textContent = parts.join(' · ')
        frag.appendChild(pill)
        continue
      }

      const senderLabel =
        role === 'customer'
          ? '我'
          : role === 'agent'
            ? evt.actor?.agentLabel ||
              (evt.actor?.agentRole ? specialistDir.get(evt.actor.agentRole)?.label : null) ||
              (lane === 'worker' ? '协作团队' : '专属顾问')
            : evt.actor?.name ||
              (payload.kind === 'signal_received'
                ? '外部信号接入'
                : payload.meta?.callbackStatus
                  ? '执行回执通知'
                  : '工作室通知')

      const speakerKey = buildWaterfallSpeakerKey({
        role,
        lane,
        actorId: evt.actor?.id,
        senderName: senderLabel,
      })
      const isContinuation = Boolean(speakerKey && speakerKey === lastSpeakerKey)

      const row = document.createElement('div')
      row.className = `event-row role-${role} lane-${lane}${
        isContinuation ? ' wf-beat-continuation' : ''
      }${isNewRow ? ' is-new-event' : ''}`
      row.dataset.eventSeq = String(evt.seq)

      const senderRow = createWaterfallMetaHeader({
        role,
        lane,
        senderName: senderLabel,
        timeText: formatTime(evt.createdAt),
        isContinuation,
      })
      if (senderRow) row.appendChild(senderRow)

      if (payload.kind === 'text') {
        renderTextEventBody(row, evt, role, lane, payload, fileNameMap, { isNewRow })
      } else if (payload.kind === 'annotation') {
        if (!renderAnnotationEventBody(row, payload, fileNameMap)) {
          continue
        }
      } else if (payload.kind === 'annotation_batch') {
        renderAnnotationBatchEventBody(row, payload, fileNameMap)
      } else if (payload.kind === 'annotation_resolution') {
        renderAnnotationResolutionEventBody(row, payload, fileNameMap)
      } else if (payload.kind === 'signal_received') {
        renderSignalEventBody(row, payload)
      } else if (payload.kind === 'card') {
        const isResponded = payload.status !== 'open' || respondedCardIds.has(payload.cardId)
        row.appendChild(
          renderInteractiveCard({
            cardId: payload.cardId,
            card: payload.card,
            isResponded,
            actor: evt.actor || null,
            eventSeq: evt.seq,
            project: state.activeProject,
            definition: state.definition,
            events: state.events,
            credits: state.credits,
            onRespondCard: ctx.handleRespondCard,
            onDevSimulatedCheckout: ctx.handleDevSimulatedCheckout,
            onEpayPayForCard: ctx.handleEpayPayForCard,
            onOpenCredits: ctx.openCreditsModal,
            onUploadFile: api.uploadProjectFile,
            onOpenFileInCanvas: ctx.openFileInWorkspaceCanvas,
            onFocusOpsApproval: async () => {
              const target = ctx.workspaceCanvas?.getDefaultOpenFile()
              if (target) {
                await ctx.workspaceCanvas.openFile(target)
                setTimeout(() => {
                  document.querySelector('#ops-approval-panel')?.scrollIntoView({ behavior: 'smooth', block: 'end' })
                }, 80)
              }
            },
          }),
        )
      }

      flushPendingActionBeats({ trailing: false })
      lastSpeakerKey = speakerKey
      frag.appendChild(row)
    }

    flushPendingActionBeats({ trailing: true })

    if (
      teamState.coordinatorReceipt &&
      !isProjectClosed(state.activeProject) &&
      !isManualReleaseProject(state.activeProject)
    ) {
      const receiptCard = renderCoordinatorReceiptCard({
        receipt: teamState.coordinatorReceipt,
        onJumpToFile: (fileId) => ctx.openFileInWorkspaceCanvas(fileId),
      })
      if (receiptCard) {
        frag.appendChild(receiptCard)
      }
    }

    for (const failed of failedForTimeline) {
      frag.appendChild(ctx.buildFailedMessageCard(failed))
    }

    if (!isInitialProjectRender) {
      const open = new Set(Array.from(timelineEl.querySelectorAll?.('.cli-disclosure[open]') || [],
        (row) => row.dataset.activityKey))
      if (open.size) {
        for (const row of frag.querySelectorAll('.cli-disclosure')) {
          if (open.has(row.dataset.activityKey)) row.open = true
        }
      }
    }
    timelineEl.replaceChildren(frag)

    if (scrollBox) {
      if (state.events.length <= 1 && !teamState.coordinatorReceipt && failedForTimeline.length === 0) {
        scrollBox.scrollTop = 0
      } else if (wasNearBottom || Boolean(teamState.coordinatorReceipt) || failedForTimeline.length > 0) {
        scrollBox.scrollTop = scrollBox.scrollHeight
      }
    }

    syncV5StreamSurface()
  }

  function setWaterfallVariant(nextVariant) {
    const resolved = normalizeWaterfallVariant(nextVariant)
    ctx.waterfallVariant = resolved
    const timelineEl = el('timeline')
    if (timelineEl) applyWaterfallVariant(timelineEl, resolved)
    return resolved
  }

  function getWaterfallVariant() {
    return resolveWaterfallVariant()
  }

  return {
    renderTimeline,
    setWaterfallVariant,
    getWaterfallVariant,
  }
}
