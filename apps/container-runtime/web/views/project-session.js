// Project session lifecycle: opening projects, SSE live stream, fallback polling, meta sync,
// interactive card responses & payment checkout triggers.

import * as api from '../modules/api.js'
import {
  extractProjectLimitInfo,
  isActiveProjectLimitError,
} from '../kit/preview-switcher-kit.js'
import {
  clearPreviewProjectUpdated,
  computeFrontdeskWaiting,
  deriveConsultTitleFromText,
  deriveStageDisplayLabel,
  getChatProjectId,
  getPreviewProjectId,
  isNonChatEventKind,
  isPreviewDetachedFromChat,
  isProjectClosed,
  isProjectQuotaBlocked,
  isSubstantiveAgentReply,
  isUploadLocked,
  state,
  syncChatAndPreviewProject,
} from '../modules/state.js'
import { renderStudioStrip } from '../modules/studio-status.js'
import { renderCoordinatorReceiptCard } from '../modules/team-ops.js'
import { stopActiveVoicePlayback } from '../modules/voice-bubble.js'
import { countVisibleProjectFiles } from '../modules/workspace-canvas.js'
import { el, rememberActiveProjectId, upsertProjectAnnotation } from './shell-ui.js'

export function createProjectSession(ctx) {
  let fallbackPollTimer = null
  let fallbackPollInFlight = false
  let previewSwitchSeq = 0

  async function safeFetchMasterDoc(projectId) {
    if (!projectId) return { available: false }
    try {
      const doc = await api.getProjectMasterDoc(projectId)
      return doc && doc.available === true ? doc : { available: false }
    } catch {
      return { available: false }
    }
  }

  function handleActiveProjectLimitError(err) {
    if (!isActiveProjectLimitError(err)) return false
    const info = extractProjectLimitInfo(err, state.projectQuota)
    state.projectQuota = {
      ...(state.projectQuota || {}),
      activeCount: info.activeCount,
      archivedCount: info.archivedCount,
      maxActiveProjects: info.maxActiveProjects,
      exempt: false,
    }
    state.previewLimitError = info
    if (state.viewMode === 'workroom') {
      if (!ctx.workspaceCanvas?.isOpen?.() && typeof window !== 'undefined' && window.innerWidth >= 1024) {
        const defaultTarget = ctx.workspaceCanvas?.getDefaultOpenFile?.()
        if (defaultTarget) {
          void ctx.workspaceCanvas.openFile(defaultTarget)
        } else {
          ctx.workspaceCanvas?.openEmptyProjectPreview?.(state.previewProject || state.activeProject)
        }
      }
      ctx.renderCanvasProjectTabs?.()
    }
    const summaryText =
      info.maxActiveProjects > 0
        ? `活跃工程已达上限（${info.activeCount}/${info.maxActiveProjects}），请归档已完成工程释放名额或升级套餐`
        : info.message || '活跃工程已达上限，请归档已完成工程释放名额或升级套餐'
    ctx.showToast(summaryText, 'warn', 5200)
    return true
  }

  async function switchPreviewProject(projectId) {
    if (!projectId) return false
    const seq = ++previewSwitchSeq
    if (ctx.workspaceCanvas?.hasUnsavedChanges?.()) {
      await ctx.workspaceCanvas.flushUnsavedDraft()
    }

    const [detail, masterDoc] = await Promise.all([
      api.getProjectDetail(projectId),
      safeFetchMasterDoc(projectId),
    ])
    if (seq !== previewSwitchSeq) return false

    const nextProj = detail.project
    const nextFiles = Array.isArray(detail.files) ? detail.files : []
    const nextAnns = Array.isArray(detail.annotations) ? detail.annotations : []

    // Update ONLY preview state — NEVER touch chatProjectId, chatProject, events, lastSeq, SSE, or composer draft!
    state.previewProjectId = nextProj.id
    state.previewProject = nextProj
    state.previewFiles = nextFiles
    state.previewAnnotations = nextAnns
    state.previewMasterDoc = masterDoc?.available ? masterDoc : null
    clearPreviewProjectUpdated(nextProj.id)

    // Keep activeFiles / annotations synced ONLY when preview matches the chat project
    if (nextProj.id === getChatProjectId()) {
      state.activeFiles = nextFiles
      state.annotations = nextAnns
    }

    await ctx.workspaceCanvas?.switchPreviewProject?.(nextProj, {
      files: nextFiles,
      events: Array.isArray(detail.events) ? detail.events : [],
      annotations: nextAnns,
      masterDoc: masterDoc?.available ? masterDoc : { available: false },
      chatProjectId: getChatProjectId(),
    })

    ctx.renderCanvasProjectTabs?.()
    ctx.updateOpenCanvasButton()
    ctx.updateSpaceTriggerBadges()
    ctx.renderCurrentStudioDrawer()
    return true
  }

  async function handleArchiveProject(projectId, projObj = null) {
    if (!projectId) return false
    try {
      await api.archiveProject(projectId)
      state.previewLimitError = null
      await ctx.refreshProjectsOnly()
      const archivedTitle =
        projObj?.title ||
        state.projects.find((p) => p?.id === projectId)?.title ||
        '该工程'
      ctx.showToast(`已归档「${archivedTitle}」，已释放 1 个活跃工程名额`, 'ok', 3600)

      if (getPreviewProjectId() === projectId) {
        const nextActive = (state.projects || []).find(
          (p) => p && !p.purgedAt && !p.archivedAt && p.id !== projectId,
        )
        if (nextActive) {
          await switchPreviewProject(nextActive.id)
        } else {
          const updatedProj = (state.projects || []).find((p) => p?.id === projectId) || projObj
          if (updatedProj) {
            state.previewProject = updatedProj
          }
          ctx.renderCanvasProjectTabs?.()
        }
      } else {
        ctx.renderCanvasProjectTabs?.()
      }
      return true
    } catch (err) {
      ctx.showToast(err?.message || '归档工程失败，请重试', 'warn')
      return false
    }
  }

  async function handleUnarchiveProject(projectId, projObj = null) {
    if (!projectId) return false
    try {
      await api.unarchiveProject(projectId)
      state.previewLimitError = null
      await ctx.refreshProjectsOnly()
      const restoredTitle =
        projObj?.title ||
        state.projects.find((p) => p?.id === projectId)?.title ||
        '该工程'
      ctx.showToast(`已恢复「${restoredTitle}」为活跃工程`, 'ok', 3400)
      await switchPreviewProject(projectId)
      return true
    } catch (err) {
      if (handleActiveProjectLimitError(err)) return false
      ctx.showToast(err?.message || '恢复工程失败，请重试', 'warn')
      return false
    }
  }

  async function startNewPreviewProjectFromStrip() {
    try {
      await ctx.ensureGuestAuthenticated()
      const created = await api.createProject({
        title: '未命名工程',
        workflowMode: 'direct',
        intakeData: { entry: 'blank_project' },
      })
      state.previewLimitError = null
      await ctx.refreshProjectsOnly()
      await switchPreviewProject(created.project.id)
      ctx.showToast('已创建新工程并切换右侧预览（左侧主对话保持不变）', 'ok', 3400)
      return created.project
    } catch (err) {
      if (handleActiveProjectLimitError(err)) return null
      ctx.showToast(err?.message || '新建工程失败，请重试', 'warn')
      return null
    }
  }

  async function createOrGetConsultProject(seedText, entry = 'atelier_consult') {
    await ctx.ensureGuestAuthenticated()
    const existingId = getChatProjectId()
    if (existingId && state.activeProject) {
      return { project: state.activeProject, isNewlyCreated: false }
    }

    const title = deriveConsultTitleFromText(seedText)
    const intakeData = { entry }
    const created = await api.createProject({
      title,
      workflowMode: 'direct',
      intakeData,
    })
    return { project: created.project, isNewlyCreated: true }
  }

  function stopFallbackPolling() {
    if (fallbackPollTimer) {
      clearInterval(fallbackPollTimer)
      fallbackPollTimer = null
    }
    fallbackPollInFlight = false
  }

  function syncL1InlineStatusInPlace(teamState) {
    const tl = el('timeline')
    if (!tl) return
    const existing = el('coordinator-receipt-card')
    if (!teamState?.coordinatorReceipt) {
      if (existing) existing.remove()
      return
    }
    const nextEl = renderCoordinatorReceiptCard({
      receipt: teamState.coordinatorReceipt,
      onJumpToFile: (fileId) => ctx.openFileInWorkspaceCanvas(fileId),
    })
    if (!nextEl) {
      if (existing) existing.remove()
      return
    }
    if (existing) {
      existing.replaceWith(nextEl)
    } else {
      tl.appendChild(nextEl)
    }
  }

  function shouldPollFallback() {
    if (!state.activeProjectId || state.viewMode !== 'workroom') return false
    if (isProjectClosed(state.activeProject)) return false
    return Boolean(
      state.awaitingFrontdesk ||
        state.studioStatus?.state === 'running' ||
        state.sseStatus === 'reconnecting',
    )
  }

  async function runFallbackEventsPoll() {
    if (fallbackPollInFlight || !state.activeProjectId || state.viewMode !== 'workroom') return
    fallbackPollInFlight = true
    try {
      const res = await api.getProjectEvents(state.activeProjectId, state.lastSeq)
      const incoming = Array.isArray(res?.events) ? res.events : []
      if (incoming.length > 0) {
        let anyChatChange = false
        let anyFileUpdated = false
        for (const evt of incoming) {
          const resApply = applyIncomingProjectEvent(evt)
          if (resApply.added) {
            if (resApply.isFileUpdated) anyFileUpdated = true
            anyChatChange = true
          }
        }
        if (anyChatChange) {
          ctx.renderTeamOpsSurfaces()
          ctx.renderTimeline()
          ctx.refreshFrontdeskIndicator()
          if (!anyFileUpdated) {
            void refreshActiveProjectMeta()
          }
        }
      }
      ensureFallbackPolling()
    } catch {
      // Non-fatal; next interval or SSE will recover
    } finally {
      fallbackPollInFlight = false
    }
  }

  function ensureFallbackPolling() {
    if (!shouldPollFallback()) {
      stopFallbackPolling()
      return
    }
    if (!fallbackPollTimer) {
      fallbackPollTimer = setInterval(() => {
        void runFallbackEventsPoll()
      }, 2500)
    }
  }

  function applyIncomingProjectEvent(evt) {
    if (!evt || typeof evt.seq !== 'number') return { added: false }
    if (state.events.some((existing) => existing.seq === evt.seq)) {
      return { added: false }
    }
    state.events.push(evt)
    state.events.sort((a, b) => a.seq - b.seq)
    state.lastSeq = Math.max(state.lastSeq, evt.seq)
    state.closeSse?.updateCursor?.(state.lastSeq)

    const kind = evt.payload?.kind
    if (
      isSubstantiveAgentReply(evt) ||
      (evt.actor?.role === 'system' && evt.payload?.meta?.callbackStatus === 'sent')
    ) {
      state.awaitingFrontdesk = false
      state.coordinatorReceiptState = null
    } else if (kind === 'coordinator_receipt') {
      state.coordinatorReceiptState = {
        ...evt.payload,
        active: true,
        startedAt: state.coordinatorReceiptState?.startedAt || evt.createdAt,
      }
    } else if (kind === 'file_updated' && evt.payload?.fileId) {
      ctx.workspaceCanvas?.invalidateBufferCache?.([evt.payload.fileId, evt.payload.previousFileId])
      void refreshActiveProjectMeta({ syncEvents: true }).then(() => {
        ctx.workspaceCanvas?.notifyFileUpdated?.(evt.payload)
      })
    }

    return {
      added: true,
      isFileUpdated: kind === 'file_updated',
      isNonChat: isNonChatEventKind(kind),
    }
  }

  function connectWorkroomSse(projectId) {
    state.closeSse?.()
    state.sseStatus = 'connecting'
    state.closeSse = api.connectProjectSse(projectId, state.lastSeq, {
      onStatusChange: (nextStatus) => {
        state.sseStatus = nextStatus
        ctx.renderTeamOpsSurfaces()
        ensureFallbackPolling()
      },
      onError: () => {
        ensureFallbackPolling()
      },
      onEvent: (evt) => {
        const applied = applyIncomingProjectEvent(evt)
        if (!applied.added) return
        ctx.renderTeamOpsSurfaces()
        ctx.renderTimeline()
        ctx.refreshFrontdeskIndicator()
        ensureFallbackPolling()
        if (!applied.isFileUpdated) {
          void refreshActiveProjectMeta({ syncEvents: evt.payload?.kind === 'annotation_resolution' })
        }
      },
      onAnnotationEvent: (data) => {
        if (data && data.projectId === state.activeProjectId && data.annotation) {
          upsertProjectAnnotation(data.annotation)
          ctx.workspaceCanvas?.upsertAnnotation(data.annotation)
          ctx.renderComposerStagedBar()
          ctx.renderTimeline()
        }
      },
      onStudioStatus: (data) => {
        if (data && data.projectId === state.activeProjectId) {
          state.studioStatus = data.studioStatus || null
          if (state.activeProject) {
            state.activeProject.studioStatus = state.studioStatus
          }
          if (data.studioStatus?.coordinatorStage && state.awaitingFrontdesk) {
            state.coordinatorReceiptState = {
              ...(state.coordinatorReceiptState || {}),
              stage: data.studioStatus.coordinatorStage,
              active: true,
              startedAt: state.coordinatorReceiptState?.startedAt || new Date().toISOString(),
            }
          }
          if (typeof ctx.syncWorkroomPhaseBadge === 'function') {
            ctx.syncWorkroomPhaseBadge(state.activeProject)
          } else {
            const phaseEl = el('workroom-phase-text')
            if (phaseEl && state.activeProject) {
              phaseEl.textContent = deriveStageDisplayLabel(state.definition, state.activeProject, state.activeFiles)
            }
          }
          renderStudioStrip(el('studio-status-strip'), {
            project: state.activeProject,
            definition: state.definition,
            studioStatus: state.studioStatus,
            onOpenProgress: () => ctx.openStudioProgressDrawer('project'),
          })
          ctx.financeStorefront?.adaptWorkroomChrome({
            project: state.activeProject,
            studioStatus: state.studioStatus,
          })
          const teamState = ctx.renderTeamOpsSurfaces()
          syncL1InlineStatusInPlace(teamState)
          ctx.renderCurrentStudioDrawer()
          ensureFallbackPolling()
        }
      },
      onUsageStatus: (data) => {
        if (data && data.projectId === state.activeProjectId && data.usageSummary) {
          const wasBlocked = isProjectQuotaBlocked(state.activeProject)
          state.usageSummary = data.usageSummary
          if (state.activeProject) {
            state.activeProject.usageSummary = data.usageSummary
          }
          const nowBlocked = isProjectQuotaBlocked(state.activeProject)
          ctx.renderWorkroomChrome()
          if (wasBlocked !== nowBlocked) {
            ctx.renderTimeline()
          }
        }
      },
    })
    ensureFallbackPolling()
  }

  async function openProject(projectId) {
    if (ctx.workspaceCanvas?.hasUnsavedChanges?.()) {
      await ctx.workspaceCanvas.flushUnsavedDraft()
    }
    ctx.cancelInlineProjectRename()
    state.closeSse?.()
    state.closeSse = null
    stopActiveVoicePlayback()

    state.activeProjectId = projectId
    state.chatProjectId = projectId
    state.previewProjectId = projectId
    state.previewLimitError = null
    ctx.seenTimelineProjectId = null
    ctx.seenTimelineEventKeys.clear()
    rememberActiveProjectId(projectId)
    state.composerPendingFiles = []
    ctx.clearComposerQuote()
    ctx.renderComposerAttachments()
    ctx.showBanner('')

    const [detail, masterDoc] = await Promise.all([
      api.getProjectDetail(projectId),
      safeFetchMasterDoc(projectId),
    ])
    syncChatAndPreviewProject({
      project: detail.project,
      files: detail.files || [],
      annotations: Array.isArray(detail.annotations) ? detail.annotations : [],
      masterDoc: masterDoc?.available ? masterDoc : null,
    })
    state.events = detail.events || []
    state.lastSeq = state.events.reduce((max, e) => Math.max(max, e.seq), 0)
    state.studioStatus = detail.project?.studioStatus || null
    state.usageSummary = detail.project?.usageSummary || null
    state.awaitingFrontdesk = computeFrontdeskWaiting(state.events, false, state.activeProject)
    state.coordinatorReceiptState = null
    state.liveOpsExpanded = false
    ctx.teamBoardKit?.reset?.()

    ctx.workspaceCanvas?.setProjectContext({
      definition: state.definition,
      project: state.previewProject,
      chatProjectId: state.chatProjectId,
      isExplicitOperator: Boolean(state.me?.isExplicitOperator),
      files: state.previewFiles,
      events: state.events,
      sharedSpaces: state.sharedSpaces,
      annotations: state.previewAnnotations,
      annotationPresets: state.definition?.annotationPresets,
      masterDoc: state.previewMasterDoc || { available: false },
    })

    ctx.enterWorkroomLayer()
    ctx.setViewMode('workroom')
    ctx.syncBrowserUrl({ layer: 'workroom', viewMode: 'workroom', projectId })
    ctx.renderWorkroomChrome()
    ctx.renderComposerStagedBar()
    ctx.renderTimeline()
    ctx.refreshAccountAndProjectDrawers()
    connectWorkroomSse(projectId)

    // On desktop, auto-open linked Master Doc (when available) or latest deliverable / starter template / primary plugin canvas
    if (window.innerWidth >= 1024 && !ctx.workspaceCanvas?.isOpen()) {
      const starterFileId = detail.project?.intakeData?.starterTemplateFileId
      const defaultTarget =
        ctx.workspaceCanvas?.getDefaultOpenFile() ||
        (starterFileId ? state.activeFiles.find((f) => f.id === starterFileId) : null)
      const primaryFilenames = state.definition?.canvasPolicy?.primaryArtifactFilenames || []
      const autoOpenPlugin =
        Boolean(state.definition?.canvasPolicy?.autoOpenOnDesktop) &&
        Boolean(state.definition?.canvasPluginId) &&
        state.definition?.canvasPluginId !== 'doc-canvas'
      if (
        defaultTarget &&
        (defaultTarget.isVirtualMasterDoc ||
          starterFileId ||
          defaultTarget.area === 'deliverables' ||
          primaryFilenames.includes(defaultTarget.filename) ||
          (autoOpenPlugin && (defaultTarget.area === 'inputs' || defaultTarget.isVirtualOpsCanvas)))
      ) {
        void ctx.openFileInWorkspaceCanvas(defaultTarget)
      } else if (
        state.definition?.canvasPluginId !== 'ops-canvas' &&
        countVisibleProjectFiles(state.activeFiles) > 0
      ) {
        // Project already has input files but no deliverable/master-doc yet -> open the Zero-Compute Visual Overview Dashboard
        ctx.workspaceCanvas?.openEmptyProjectPreview?.(state.previewProject || state.activeProject)
        ctx.renderCanvasProjectTabs?.()
      }
    }
  }

  async function refreshActiveProjectMeta({ syncEvents = false } = {}) {
    const chatPid = getChatProjectId()
    if (!chatPid) return
    const prevUnlocked = Boolean(state.activeProject?.uploadUnlocked)
    const prevBlocked = isProjectQuotaBlocked(state.activeProject)
    const wasConsult = state.activeProject?.workflowMode === 'consult'

    const detail = await api.getProjectDetail(chatPid)
    state.chatProject = detail.project
    state.activeProject = detail.project
    state.activeFiles = detail.files || []
    if (Array.isArray(detail.annotations)) {
      state.annotations = detail.annotations
    }
    if (!isPreviewDetachedFromChat()) {
      state.previewProject = detail.project
      state.previewFiles = state.activeFiles
      state.previewAnnotations = state.annotations
    }
    if (detail.project?.studioStatus) {
      state.studioStatus = detail.project.studioStatus
    }
    state.usageSummary = detail.project?.usageSummary || null
    const nowBlocked = isProjectQuotaBlocked(state.activeProject)

    const updatedFilePayloads = []
    if (syncEvents && Array.isArray(detail.events)) {
      let added = false
      for (const evt of detail.events) {
        if (!state.events.some((existing) => existing.seq === evt.seq)) {
          state.events.push(evt)
          added = true
          if (evt.payload?.kind === 'coordinator_receipt') {
            state.coordinatorReceiptState = {
              ...evt.payload,
              active: true,
              startedAt: state.coordinatorReceiptState?.startedAt || evt.createdAt,
            }
          } else if (evt.payload?.kind === 'file_updated' && evt.payload?.fileId) {
            ctx.workspaceCanvas?.invalidateBufferCache?.([
              evt.payload.fileId,
              evt.payload.previousFileId,
            ])
            updatedFilePayloads.push(evt.payload)
          }
        }
      }
      if (added) {
        state.events.sort((a, b) => a.seq - b.seq)
        state.lastSeq = state.events.reduce((max, e) => Math.max(max, e.seq), state.lastSeq)
        state.closeSse?.updateCursor?.(state.lastSeq)
        ctx.renderTimeline()
      }
      state.awaitingFrontdesk = computeFrontdeskWaiting(state.events, ctx.sendingMessage, state.activeProject)
      if (!state.awaitingFrontdesk) {
        state.coordinatorReceiptState = null
      }
    }
    if (
      state.activeProject?.status === 'completed' ||
      state.activeProject?.status === 'cancelled'
    ) {
      state.awaitingFrontdesk = false
      state.coordinatorReceiptState = null
    }

    if (wasConsult && !prevUnlocked && detail.project?.uploadUnlocked) {
      ctx.showBanner('上传通道已开启，您现在可以随时上传项目文件或补充材料。', 'ok')
    }

    ctx.renderWorkroomChrome()
    for (const fp of updatedFilePayloads) {
      ctx.workspaceCanvas?.notifyFileUpdated?.(fp)
    }
    if (prevBlocked !== nowBlocked) {
      ctx.renderTimeline()
    }
    await Promise.all([ctx.refreshCreditsAndSync(), ctx.refreshProjectsOnly()])
  }

  async function handleRespondCard(cardId, payload) {
    const res = await api.respondToCard(state.activeProjectId, cardId, payload)
    if (res.event && !state.events.some((e) => e.seq === res.event.seq)) {
      state.events.push(res.event)
      state.events.sort((a, b) => a.seq - b.seq)
      state.lastSeq = Math.max(state.lastSeq, res.event.seq)
    }
    if (payload.action === 'approve' || payload.action === 'submit' || payload.action === 'request_changes') {
      state.awaitingFrontdesk = true
    }
    ctx.renderTimeline()
    await refreshActiveProjectMeta()
    if (
      state.activeProject?.status === 'completed' ||
      state.activeProject?.status === 'cancelled'
    ) {
      state.awaitingFrontdesk = false
      state.coordinatorReceiptState = null
      ctx.renderTimeline()
    }
    ctx.refreshFrontdeskIndicator()
    ensureFallbackPolling()
    if (payload.action === 'commit_vault') {
      const vaultRes = await api.listVaultProfiles()
      state.vaultProfiles = vaultRes.profiles || []
      ctx.refreshAccountAndProjectDrawers()
    }
    return res
  }

  async function handleDevSimulatedCheckout({ projectId, cardId, paymentMethod }) {
    const res = await api.devSimulatedCheckout({ projectId, cardId, paymentMethod })
    if (res.project) {
      const wasLocked = isUploadLocked(state.activeProject)
      state.activeProject = res.project
      if (wasLocked && res.project.uploadUnlocked) {
        ctx.showBanner('付款已确认，文件上传通道现已解锁。', 'ok')
      }
    }
    if (res.event && !state.events.some((e) => e.seq === res.event.seq)) {
      state.events.push(res.event)
      state.events.sort((a, b) => a.seq - b.seq)
      state.lastSeq = Math.max(state.lastSeq, res.event.seq)
    }
    state.awaitingFrontdesk = true
    ctx.renderTimeline()
    await refreshActiveProjectMeta()
    ctx.showToast('付款确认成功，上传通道已为您开启')
    return res
  }

  async function handleEpayPayForCard({ projectId, cardId, amountYuan, paymentType }) {
    const res = await api.createTopUpOrder({ amountYuan, paymentType })
    if (!api.isSafeRedirectUrl(res.checkoutUrl)) {
      throw new Error('支付网关返回了无效的跳转地址')
    }
    try {
      sessionStorage.setItem(
        'ar_pending_card_approve',
        JSON.stringify({ projectId, cardId, createdAt: Date.now() }),
      )
    } catch {
      // ignore storage errors
    }
    window.location.assign(res.checkoutUrl)
  }

  return {
    createOrGetConsultProject,
    handleActiveProjectLimitError,
    switchPreviewProject,
    handleArchiveProject,
    handleUnarchiveProject,
    startNewPreviewProjectFromStrip,
    stopFallbackPolling,
    syncL1InlineStatusInPlace,
    ensureFallbackPolling,
    applyIncomingProjectEvent,
    connectWorkroomSse,
    openProject,
    refreshActiveProjectMeta,
    handleRespondCard,
    handleDevSimulatedCheckout,
    handleEpayPayForCard,
  }
}
