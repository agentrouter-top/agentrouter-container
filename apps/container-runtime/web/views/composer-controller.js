// Composer send & retry controller: text messages, staged-context dispatch, hold-to-talk voice & persistent retry.

import * as api from '../modules/api.js'
import { createDropUploadController } from '../kit/drop-upload-kit.js'
import {
  buildPreviewContextPayload,
  isActiveProjectLimitError,
} from '../kit/preview-switcher-kit.js'
import {
  computeFrontdeskWaiting,
  enqueueQueuedMessage,
  getActiveStagedAnnotations,
  getActiveStagedFiles,
  getChatProjectId,
  getPreviewProject,
  getPreviewProjectId,
  getQueuedMessagesForProject,
  isManualReleaseProject,
  isPreviewDetachedFromChat,
  isProjectClosed,
  isProjectQuotaBlocked,
  removeQueuedMessage,
  state,
} from '../modules/state.js'
import { deriveTeamState } from '../modules/team-ops.js'
import { createVoiceRecorder } from '../modules/voice-recorder.js'
import {
  BLOCKED_SLASH_WHISPER_TEXT,
  parseLeadingSlashCommand,
} from '../features/v5-stream/slash-palette.js'
import { buildQuotedMessageBody } from './composer-ui.js'
import { getMaxProjectStorageBytes, getMaxUploadFileBytes } from './project-actions.js'
import {
  clearStagedFilesForProject,
  el,
  isAiGateOrCircuitBreakerError,
  isQuotaGateError,
  rememberActiveProjectId,
  stageUploadedFilesForProject,
} from './shell-ui.js'

function resolveDirectUploadMode() {
  return state.me?.directUploadEnabled || state.definition?.limits?.directUploadEnabled
    ? 'auto'
    : 'stream'
}

export function createComposerController(ctx) {
  let activeSendAbortController = null

  function isEngineRunningForQueue() {
    if (isManualReleaseProject(state.activeProject)) return false
    if (ctx.v5Stream && typeof ctx.v5Stream.isEngineRunning === 'function') {
      return Boolean(ctx.v5Stream.isEngineRunning())
    }
    if (ctx.sendingMessage || state.awaitingFrontdesk || state.studioStatus?.state === 'running') {
      return true
    }
    const rows = state.s2dProcessRowsById
    if (rows && typeof rows === 'object') {
      for (const row of Object.values(rows)) {
        if (row && row.lane !== 'worker' && row.status === 'running') return true
      }
    }
    return false
  }

  function stopCurrentGeneration() {
    if (activeSendAbortController) {
      try {
        activeSendAbortController.abort()
      } catch {
        // ignore abort errors
      }
      activeSendAbortController = null
    }
    ctx.sendingMessage = false
    state.awaitingFrontdesk = false
    state.coordinatorReceiptState = null
    if (state.studioStatus?.state === 'running') {
      state.studioStatus = {
        ...state.studioStatus,
        state: 'idle',
        updatedAt: new Date().toISOString(),
      }
    }
    if (state.s2dProcessRowsById && typeof state.s2dProcessRowsById === 'object') {
      const nowIso = new Date().toISOString()
      for (const row of Object.values(state.s2dProcessRowsById)) {
        if (row && row.status === 'running') {
          row.status = 'failed'
          row.verb = '本轮生成已停止'
          row.summary = '已由用户停止'
          row.updatedAt = nowIso
        }
      }
    }
    ctx.v5Stream?.markStoppedLatch?.()
    ctx.updateComposerLockAndDisabled?.()
    ctx.refreshFrontdeskIndicator?.()
    ctx.v5Stream?.syncFromState?.()
  }

  async function steerQueuedMessage(itemOrId) {
    const item =
      typeof itemOrId === 'string'
        ? getQueuedMessagesForProject(getChatProjectId(), state.queuedMessages).find(
            (q) => q.id === itemOrId,
          )
        : itemOrId
    if (!item || !item.body) return null
    removeQueuedMessage(item.id, undefined, state)
    ctx.v5Stream?.clearStoppedLatch?.()
    ctx.v5Stream?.syncFromState?.()
    return handleSendTextMessage(item.body, {
      prioritySteer: true,
      quoteOverride: item.quote || null,
    })
  }

  async function drainNextQueuedMessage() {
    if (isEngineRunningForQueue()) return false
    const pid = getChatProjectId()
    const items = getQueuedMessagesForProject(pid, state.queuedMessages)
    if (items.length === 0) return false
    const next = items[0]
    removeQueuedMessage(next.id, undefined, state)
    ctx.v5Stream?.syncFromState?.()
    await handleSendTextMessage(next.body, {
      fromQueue: true,
      quoteOverride: next.quote || null,
    })
    return true
  }

  async function retryLastInterruptedTurn() {
    const events = Array.isArray(state.events) ? state.events : []
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const evt = events[i]
      if (evt?.actor?.role === 'customer' && evt?.payload?.kind === 'text' && evt.payload.body) {
        ctx.v5Stream?.clearStoppedLatch?.()
        return handleSendTextMessage(evt.payload.body, { prioritySteer: true })
      }
    }
    return null
  }

  const attachmentUploadController = createDropUploadController({
    uploadFile: (projectId, file, prefix, opts) => api.uploadProjectFile(projectId, file, prefix, opts),
    instantCheck: (projectId, items) => api.instantCheckProjectFiles(projectId, items),
    presignFile: (projectId, file, prefix, opts) => api.presignProjectFile(projectId, file, prefix, opts),
    completePresignedFile: (projectId, payload, opts) =>
      api.completePresignedProjectFile(projectId, payload, opts),
    uploadMode: resolveDirectUploadMode,
    intakeNotifyEnabled: false,
    maxFileBytes: getMaxUploadFileBytes,
    maxProjectStorageBytes: getMaxProjectStorageBytes,
  })

  async function uploadComposerFileAttachments(projectId, files) {
    const list = Array.isArray(files) ? files.filter(Boolean) : []
    if (list.length === 0) {
      return { uploadedAttachments: [], remainingFiles: [], firstError: null }
    }
    const result = await attachmentUploadController.uploadFiles(list, {
      projectId,
      prefix: null,
      maxFileBytes: getMaxUploadFileBytes(),
      notifyIntake: false,
    })
    const uploadedAttachments = result.uploaded.map((file) => ({
      fileId: file.id,
      filename: file.filename,
      mimeType: file.mimeType,
      bytes: file.bytes,
      kind: 'file',
    }))
    const remainingFiles = result.errors.map((item) => item.file).filter(Boolean)
    const firstError =
      result.errors.length > 0
        ? result.errors[0].error || new Error(result.errors[0].message || '上传失败')
        : null
    return { uploadedAttachments, remainingFiles, firstError }
  }
  async function retryFailedMessage(localId) {
    const entry = (state.failedMessages || []).find((m) => m.localId === localId)
    if (!entry || entry.retrying || ctx.sendingMessage) return

    entry.retrying = true
    ctx.renderComposerRetryBar()
    if (state.viewMode === 'workroom') ctx.renderTimeline()

    ctx.sendingMessage = true
    ctx.updateComposerLockAndDisabled()
    ctx.refreshFrontdeskIndicator()
    const sendStartedAt = state.coordinatorReceiptState?.startedAt || new Date().toISOString()

    try {
      let targetProjectId = entry.projectId || state.activeProjectId
      let isNewlyCreated = false
      let res = null

      try {
        if (!targetProjectId) {
          const created = await ctx.createOrGetConsultProject(
            entry.body || entry.pendingFiles?.[0]?.name || (entry.isVoice ? '语音咨询需求' : '新项目委托'),
          )
          targetProjectId = created.project.id
          isNewlyCreated = created.isNewlyCreated
          entry.projectId = targetProjectId
        }

        const attachments = Array.isArray(entry.attachments) ? [...entry.attachments] : []
        if (entry.isVoice && entry.voiceBlob && attachments.length === 0) {
          const up = await api.uploadVoiceBlob(targetProjectId, entry.voiceBlob, entry.voiceMimeType)
          attachments.push({
            fileId: up.file.id,
            filename: up.file.filename,
            mimeType: up.file.mimeType,
            bytes: up.file.bytes,
            kind: 'voice',
            durationMs: entry.durationMs,
          })
          entry.attachments = attachments
        } else if (Array.isArray(entry.pendingFiles) && entry.pendingFiles.length > 0) {
          const uploadOutcome = await uploadComposerFileAttachments(targetProjectId, entry.pendingFiles)
          attachments.push(...uploadOutcome.uploadedAttachments)
          entry.attachments = attachments
          entry.pendingFiles = uploadOutcome.remainingFiles
          if (uploadOutcome.firstError) {
            throw uploadOutcome.firstError
          }
        }

        res = await api.postProjectMessage(targetProjectId, {
          body: entry.body,
          format: entry.format || 'plain',
          attachments,
          quote: entry.quote || undefined,
          previewContext: entry.previewContext || undefined,
          collaborationMode: entry.collaborationMode || state.collaborationMode || 'teamwork',
          idempotencyKey: entry.idempotencyKey,
        })
      } catch (sendErr) {
        entry.retrying = false
        entry.errorMessage = sendErr?.message || '重新发送失败，请稍后再试'
        ctx.renderComposerRetryBar()
        if (state.viewMode === 'workroom') ctx.renderTimeline()
        ctx.showToast(entry.errorMessage, 'warn')
        return
      }

      // Delivery succeeded: permanently clear failed draft before running best-effort UI/meta sync
      state.failedMessages = state.failedMessages.filter((m) => m.localId !== localId)
      ctx.renderComposerRetryBar()

      try {
        if (isNewlyCreated || state.activeProjectId !== targetProjectId) {
          await ctx.openProject(targetProjectId)
          await ctx.refreshSessionData()
        } else {
          if (res?.event) {
            ctx.applyIncomingProjectEvent(res.event)
          }
          const stillWaiting = computeFrontdeskWaiting(state.events, false, state.activeProject)
          state.awaitingFrontdesk = stillWaiting
          state.coordinatorReceiptState = stillWaiting
            ? {
                stage: state.coordinatorReceiptState?.stage || 'received',
                active: true,
                inFlight: false,
                startedAt: sendStartedAt,
              }
            : null
          ctx.renderTimeline()
          await ctx.refreshActiveProjectMeta({ syncEvents: true })
        }
        ctx.showToast('已重新发送')
      } catch {
        ctx.showToast('消息已送达，正在同步最新状态…')
      }
    } finally {
      activeSendAbortController = null
      ctx.sendingMessage = false
      ctx.renderComposerStagedBar()
      ctx.updateComposerLockAndDisabled()
      ctx.refreshFrontdeskIndicator()
      ctx.ensureFallbackPolling()
      ctx.v5Stream?.syncFromState?.()
    }
  }

  async function postProjectMessagePayload(projectId, payload) {
    const slashCommand =
      typeof payload.slashCommand === 'string' && payload.slashCommand.trim()
        ? payload.slashCommand.trim().toLowerCase()
        : null
    if (!slashCommand) {
      return api.postProjectMessage(projectId, payload)
    }

    const cleanAnns = Array.isArray(payload.stagedAnnotationIds)
      ? payload.stagedAnnotationIds.filter(Boolean)
      : []
    const cleanFiles = Array.isArray(payload.stagedFileIds)
      ? payload.stagedFileIds.filter(Boolean)
      : []
    const quote = payload.quote
    const validQuote =
      quote &&
      String(quote.fileId || '').trim() &&
      String(quote.filename || '').trim() &&
      String(quote.selectedText || '').trim()
        ? {
            fileId: String(quote.fileId).trim(),
            filename: String(quote.filename).trim(),
            selectedText: String(quote.selectedText).trim(),
            ...(String(quote.sectionTitle || '').trim()
              ? { sectionTitle: String(quote.sectionTitle).trim() }
              : {}),
            ...(quote.spaceScope ? { spaceScope: quote.spaceScope } : {}),
          }
        : undefined
    const ctxMeta = { slashCommand }
    const ctxSource =
      payload.previewContext && typeof payload.previewContext === 'object'
        ? payload.previewContext
        : null
    if (ctxSource) {
      if (String(ctxSource.previewProjectId || '').trim()) {
        ctxMeta.previewProjectId = String(ctxSource.previewProjectId).trim()
      }
      if (String(ctxSource.moduleId || '').trim()) {
        ctxMeta.moduleId = String(ctxSource.moduleId).trim()
      }
      if (String(ctxSource.modulePath || '').trim()) {
        ctxMeta.modulePath = String(ctxSource.modulePath).trim()
      }
      if (String(ctxSource.sectionTitle || '').trim()) {
        ctxMeta.sectionTitle = String(ctxSource.sectionTitle).trim()
      }
    }
    const cleanCollabMode =
      typeof payload.collaborationMode === 'string' && payload.collaborationMode.trim()
        ? payload.collaborationMode.trim()
        : undefined
    if (cleanCollabMode) {
      ctxMeta.collaborationMode = cleanCollabMode
    }
    return api.apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        body: payload.body,
        format: payload.format || 'plain',
        attachments: payload.attachments || [],
        ...(validQuote ? { quote: validQuote } : {}),
        ...(cleanCollabMode ? { collaborationMode: cleanCollabMode } : {}),
        slashCommand,
        ...ctxMeta,
        meta: ctxMeta,
        ...(cleanAnns.length > 0 ? { stagedAnnotationIds: cleanAnns } : {}),
        ...(cleanFiles.length > 0 ? { stagedFileIds: cleanFiles } : {}),
        idempotencyKey: payload.idempotencyKey || api.generateIdempotencyKey('msg'),
      }),
    })
  }

  async function handleSendTextMessage(
    rawText,
    {
      forceStagedDispatch = false,
      prioritySteer = false,
      fromQueue = false,
      quoteOverride = null,
      slashCommand = null,
    } = {},
  ) {
    // 1. R1 inline 1-5 rating intercept (1-5 enters Step 2 without S2-D pollution; other text vanishes R1 & sends!)
    if (!fromQueue && !prioritySteer && !forceStagedDispatch && ctx.v5Stream?.interceptComposerSubmit) {
      const r1 = await ctx.v5Stream.interceptComposerSubmit(rawText)
      if (r1?.handled) {
        return r1
      }
    }

    const body = String(rawText || '').trim()

    // 1b. Layer 1 frontend slash command allowlist (blocks unknown `/xxx`, routes `/feedback` locally)
    const parsedSlash = parseLeadingSlashCommand(body)
    if (parsedSlash?.kind === 'blocked') {
      if (ctx.v5Stream?.showBlockedSlashWhisper) {
        ctx.v5Stream.showBlockedSlashWhisper(parsedSlash.cmd)
      } else {
        ctx.showToast?.(BLOCKED_SLASH_WHISPER_TEXT, 'info', 4000)
      }
      return { handled: true, blocked: true, command: parsedSlash.cmd }
    }
    if (parsedSlash?.kind === 'allowed' && parsedSlash.localOnly) {
      if (el('chat-input')) {
        el('chat-input').value = ''
        el('chat-input').style.height = 'auto'
      }
      ctx.v5Stream?.c3Composer?.setValue('')
      ctx.v5Stream?.triggerInlineRating?.({ trigger: 'slash_feedback' })
      return { handled: true, localAction: 'feedback' }
    }
    const effectiveSlashCommand =
      slashCommand || (parsedSlash?.kind === 'allowed' && parsedSlash.serverBound ? parsedSlash.id : null)
    const activeStagedAnns = state.activeProjectId
      ? getActiveStagedAnnotations(state.activeProjectId)
      : []
    const activeStagedFiles = state.activeProjectId
      ? getActiveStagedFiles(state.activeProjectId)
      : []
    const hasStaged = activeStagedAnns.length > 0 || activeStagedFiles.length > 0
    if (!body && state.composerPendingFiles.length === 0 && !(forceStagedDispatch && hasStaged)) {
      return
    }

    const activeQuote = quoteOverride
      ? { ...quoteOverride }
      : state.activeQuote
        ? { ...state.activeQuote }
        : null

    // 2. Real Q3 persistent enqueue when engine is actively running (persisted in localStorage via state.js!)
    if (
      !prioritySteer &&
      !fromQueue &&
      !forceStagedDispatch &&
      body &&
      state.composerPendingFiles.length === 0 &&
      state.activeProjectId &&
      isEngineRunningForQueue()
    ) {
      const queuedBody = activeQuote ? buildQuotedMessageBody(body, activeQuote) : body
      const entry = enqueueQueuedMessage(
        {
          projectId: getChatProjectId(),
          body: queuedBody,
          quote: activeQuote,
        },
        undefined,
        state,
      )
      if (el('chat-input')) {
        el('chat-input').value = ''
        el('chat-input').style.height = 'auto'
      }
      ctx.v5Stream?.c3Composer?.setValue('')
      ctx.clearComposerQuote?.()
      ctx.v5Stream?.syncFromState?.()
      return { queued: true, entry }
    }

    if (ctx.sendingMessage && !prioritySteer) return

    ctx.v5Stream?.clearStoppedLatch?.()

    // Pre-check AI access gate BEFORE creating any project or uploading files (prevents orphan seq:0 zombies)
    const accessOk = await ctx.ensureAiAccessBeforeAction()
    if (!accessOk) return

    activeSendAbortController = typeof AbortController === 'function' ? new AbortController() : null
    ctx.sendingMessage = true
    const sendBtn = el('btn-chat-send')
    if (sendBtn) sendBtn.disabled = true
    ctx.renderComposerStagedBar()
    ctx.refreshFrontdeskIndicator()
    ctx.v5Stream?.syncFromState?.()

    const idempotencyKey = api.generateIdempotencyKey('msg')
    const localId = idempotencyKey
    const pending = [...state.composerPendingFiles]
    const stagedAnnotationIds = activeStagedAnns.map((a) => a.id)
    const stagedFileIds = activeStagedFiles.map((f) => f.id)
    let baseBody = body
    if (!baseBody) {
      if (pending.length > 0) {
        baseBody = `已上传 ${pending.length} 个材料文件。`
      } else if (hasStaged) {
        const parts = []
        if (stagedAnnotationIds.length > 0) parts.push(`${stagedAnnotationIds.length} 处文档标记`)
        if (stagedFileIds.length > 0) parts.push(`${stagedFileIds.length} 份新资料`)
        baseBody = `请一并处理已暂存的 ${parts.join('和')}。`
      }
    }
    const finalBody = activeQuote ? buildQuotedMessageBody(baseBody, activeQuote) : baseBody
    const format = activeQuote ? 'markdown' : 'plain'

    let targetProjectId = getChatProjectId()
    let isNewlyCreated = false
    const uploadedAttachments = []
    let remainingPending = [...pending]
    const sendStartedAt = state.coordinatorReceiptState?.startedAt || new Date().toISOString()

    const previewContext =
      activeQuote?.previewProjectId || activeQuote?.moduleId || activeQuote?.sectionTitle || isPreviewDetachedFromChat()
        ? buildPreviewContextPayload({
            previewProjectId: activeQuote?.previewProjectId || getPreviewProjectId(),
            previewProjectTitle: activeQuote?.previewProjectTitle || getPreviewProject()?.title || '',
            moduleId: activeQuote?.moduleId || null,
            modulePath: activeQuote?.modulePath || '',
            sectionTitle: activeQuote?.sectionTitle || '',
            fileId: activeQuote?.fileId || null,
            filename: activeQuote?.filename || '',
            chatProjectId: targetProjectId,
          })
        : undefined

    if (targetProjectId && !isManualReleaseProject(state.activeProject)) {
      state.awaitingFrontdesk = true
      state.coordinatorReceiptState = {
        stage: 'received',
        active: true,
        inFlight: true,
        startedAt: sendStartedAt,
      }
      ctx.syncL1InlineStatusInPlace(
        deriveTeamState({
          definition: state.definition,
          studioStatus: state.studioStatus,
          events: state.events,
          awaitingFrontdesk: true,
          coordinatorReceiptState: state.coordinatorReceiptState,
        }),
      )
    }

    try {
      let res = null
      try {
        const createdOrExisting = await ctx.createOrGetConsultProject(body || pending[0]?.name)
        const project = createdOrExisting.project
        targetProjectId = project.id
        isNewlyCreated = createdOrExisting.isNewlyCreated

        if (pending.length > 0) {
          const uploadOutcome = await uploadComposerFileAttachments(project.id, pending)
          uploadedAttachments.push(...uploadOutcome.uploadedAttachments)
          remainingPending = uploadOutcome.remainingFiles
          if (uploadOutcome.firstError) {
            throw uploadOutcome.firstError
          }
        }

        if (el('chat-input')) {
          el('chat-input').value = ''
          el('chat-input').style.height = 'auto'
        }
        state.composerPendingFiles = []
        ctx.renderComposerAttachments()
        ctx.clearComposerQuote()

        const activeCollaborationMode =
          ctx.teamBoardKit?.getCollaborationMode?.() || state.collaborationMode || 'teamwork'
        res = await postProjectMessagePayload(project.id, {
          body: finalBody,
          format,
          attachments: uploadedAttachments,
          quote: activeQuote || undefined,
          previewContext,
          stagedAnnotationIds,
          stagedFileIds,
          collaborationMode: activeCollaborationMode,
          ...(effectiveSlashCommand ? { slashCommand: effectiveSlashCommand } : {}),
          idempotencyKey,
        })
        clearStagedFilesForProject(project.id)
        state.stagedPreviewOpen = false
      } catch (sendErr) {
        state.awaitingFrontdesk = false
        state.coordinatorReceiptState = null
        if (sendErr?.code === 'slash_command_not_allowed' || sendErr?.error === 'slash_command_not_allowed') {
          const blockedCmd = sendErr?.details?.command || parsedSlash?.cmd || '/cmd'
          if (ctx.v5Stream?.showBlockedSlashWhisper) {
            ctx.v5Stream.showBlockedSlashWhisper(blockedCmd)
          } else {
            ctx.showToast?.(sendErr?.message || BLOCKED_SLASH_WHISPER_TEXT, 'info', 4000)
          }
          return
        }
        if (sendErr?.code === 'entitlement_required' || sendErr?.error === 'entitlement_required') {
          if (el('chat-input') && body) {
            el('chat-input').value = body
          }
          if (activeQuote) {
            ctx.setComposerQuote(activeQuote)
          }
          state.collaborationMode = 'teamwork'
          ctx.teamBoardKit?.setCollaborationMode?.('teamwork')
          const reqPlanId = sendErr?.requiredPlanId || sendErr?.details?.requiredPlanId || null
          const reqPlanName = sendErr?.requiredPlanName || sendErr?.details?.requiredPlanName || null
          ctx.openCreditsModal?.('wallet', {
            highlightPlanId: reqPlanId,
            unlockContext: {
              featureKey: sendErr?.featureKey || 'collaborationModes',
              requestedValue: sendErr?.requestedValue || 'swarm',
              requiredPlanId: reqPlanId,
              requiredPlanName: reqPlanName,
              message: sendErr?.message || '升级套餐后即可解锁专家团作战模式',
            },
          })
          return
        }
        if (isActiveProjectLimitError(sendErr)) {
          if (el('chat-input') && body) {
            el('chat-input').value = body
          }
          if (activeQuote) {
            ctx.setComposerQuote(activeQuote)
          }
          ctx.handleActiveProjectLimitError?.(sendErr)
          return
        }
        if (isQuotaGateError(sendErr)) {
          if (el('chat-input') && body) {
            el('chat-input').value = body
          }
          if (activeQuote) {
            ctx.setComposerQuote(activeQuote)
          }
          if (pending.length > 0 && remainingPending.length > 0) {
            state.composerPendingFiles = remainingPending
            ctx.renderComposerAttachments()
          }
          if (targetProjectId) {
            if (isNewlyCreated && !state.activeProjectId) {
              state.activeProjectId = targetProjectId
              rememberActiveProjectId(targetProjectId)
            }
            if (uploadedAttachments.length > 0) {
              stageUploadedFilesForProject(
                targetProjectId,
                uploadedAttachments.map((a) => ({
                  id: a.fileId,
                  filename: a.filename,
                  bytes: a.bytes,
                  area: 'inputs',
                })),
              )
              ctx.renderComposerStagedBar()
            }
          }
          ctx.showToast(sendErr.message || '当前额度已受限，暂无法发送新消息', 'warn', 4500)
          if (targetProjectId) {
            await ctx.refreshActiveProjectMeta({ syncEvents: true }).catch(() => {})
            if (
              sendErr?.details?.quotaStatus &&
              state.usageSummary &&
              state.usageSummary.quotaStatus !== sendErr.details.quotaStatus
            ) {
              state.usageSummary = {
                ...state.usageSummary,
                quotaStatus: sendErr.details.quotaStatus,
                blocked: true,
                blockReason: sendErr.message,
              }
              if (state.activeProject) {
                state.activeProject.usageSummary = state.usageSummary
              }
              ctx.renderWorkroomChrome()
            }
          }
          return
        }
        if (isAiGateOrCircuitBreakerError(sendErr)) {
          if (el('chat-input') && body) {
            el('chat-input').value = body
          }
          if (activeQuote) {
            ctx.setComposerQuote(activeQuote)
          }
          if (remainingPending.length > 0) {
            state.composerPendingFiles = remainingPending
            ctx.renderComposerAttachments()
          }
          if (targetProjectId) {
            if (isNewlyCreated && !state.activeProjectId) {
              state.activeProjectId = targetProjectId
              rememberActiveProjectId(targetProjectId)
            }
            if (uploadedAttachments.length > 0) {
              stageUploadedFilesForProject(
                targetProjectId,
                uploadedAttachments.map((a) => ({
                  id: a.fileId,
                  filename: a.filename,
                  bytes: a.bytes,
                  area: 'inputs',
                })),
              )
              await ctx.refreshActiveProjectMeta().catch(() => {})
              ctx.renderComposerStagedBar()
            }
          }
          if (sendErr.code === 'AI_ACCESS_REQUIRES_INVITE') {
            ctx.openAiGateModal(sendErr.message)
          } else {
            ctx.showToast(sendErr.message || '当前暂无法发送，请稍后再试', 'warn', 4500)
          }
          return
        }
        if (el('chat-input')) {
          el('chat-input').value = ''
          el('chat-input').style.height = 'auto'
        }
        state.composerPendingFiles = []
        ctx.renderComposerAttachments()
        ctx.clearComposerQuote()
        ctx.recordFailedMessage({
          localId,
          projectId: targetProjectId,
          body: finalBody,
          format,
          attachments: uploadedAttachments,
          pendingFiles: remainingPending,
          quote: activeQuote,
          previewContext,
          collaborationMode: state.collaborationMode || 'teamwork',
          idempotencyKey,
          isVoice: false,
          errorMessage: sendErr?.message || '发送失败，请重试',
          retrying: false,
        })
        ctx.showToast(sendErr?.message || '发送失败，请点击重新发送', 'warn')
        return
      }

      // Delivery succeeded; post-send refresh errors must never record a false failed message
      try {
        if (isNewlyCreated) {
          await ctx.openProject(targetProjectId)
          await ctx.refreshSessionData()
        } else {
          if (res?.event) {
            ctx.applyIncomingProjectEvent(res.event)
          }
          const stillWaiting = computeFrontdeskWaiting(state.events, false, state.activeProject)
          state.awaitingFrontdesk = stillWaiting
          state.coordinatorReceiptState = stillWaiting
            ? {
                stage: state.coordinatorReceiptState?.stage || 'received',
                active: true,
                inFlight: false,
                startedAt: sendStartedAt,
              }
            : null
          ctx.renderTimeline()
          await ctx.refreshActiveProjectMeta({ syncEvents: true })
        }
      } catch {
        ctx.showToast('消息已送达，正在同步最新状态…')
      }
    } finally {
      activeSendAbortController = null
      ctx.sendingMessage = false
      ctx.renderComposerStagedBar()
      ctx.updateComposerLockAndDisabled()
      ctx.refreshFrontdeskIndicator()
      ctx.ensureFallbackPolling()
      ctx.v5Stream?.syncFromState?.()
    }
  }

  async function handleSendVoice({ blob, mimeType, durationMs }) {
    if (ctx.sendingMessage) return
    const accessOk = await ctx.ensureAiAccessBeforeAction()
    if (!accessOk) return
    ctx.sendingMessage = true
    ctx.updateComposerLockAndDisabled()
    ctx.refreshFrontdeskIndicator()

    const sec = Math.max(1, Math.round(durationMs / 1000))
    const activeQuote = state.activeQuote ? { ...state.activeQuote } : null
    const idempotencyKey = api.generateIdempotencyKey('voice')
    const localId = idempotencyKey
    const voiceBody = activeQuote
      ? buildQuotedMessageBody(`[语音修改意见 ${sec}"]`, activeQuote, { isVoice: true })
      : `[语音消息 ${sec}"]`
    const format = activeQuote ? 'markdown' : 'plain'

    let targetProjectId = getChatProjectId()
    let isNewlyCreated = false
    const uploadedAttachments = []
    const sendStartedAt = state.coordinatorReceiptState?.startedAt || new Date().toISOString()
    const previewContext =
      activeQuote?.previewProjectId || activeQuote?.moduleId || activeQuote?.sectionTitle || isPreviewDetachedFromChat()
        ? buildPreviewContextPayload({
            previewProjectId: activeQuote?.previewProjectId || getPreviewProjectId(),
            previewProjectTitle: activeQuote?.previewProjectTitle || getPreviewProject()?.title || '',
            moduleId: activeQuote?.moduleId || null,
            modulePath: activeQuote?.modulePath || '',
            sectionTitle: activeQuote?.sectionTitle || '',
            fileId: activeQuote?.fileId || null,
            filename: activeQuote?.filename || '',
            chatProjectId: targetProjectId,
          })
        : undefined

    try {
      let res = null
      try {
        const createdOrExisting = await ctx.createOrGetConsultProject('语音咨询需求')
        const project = createdOrExisting.project
        targetProjectId = project.id
        isNewlyCreated = createdOrExisting.isNewlyCreated

        const up = await api.uploadVoiceBlob(project.id, blob, mimeType)
        uploadedAttachments.push({
          fileId: up.file.id,
          filename: up.file.filename,
          mimeType: up.file.mimeType,
          bytes: up.file.bytes,
          kind: 'voice',
          durationMs,
        })

        ctx.clearComposerQuote()

        res = await api.postProjectMessage(project.id, {
          body: voiceBody,
          format,
          quote: activeQuote || undefined,
          previewContext,
          attachments: uploadedAttachments,
          idempotencyKey,
        })
      } catch (sendErr) {
        if (isActiveProjectLimitError(sendErr)) {
          if (activeQuote) ctx.setComposerQuote(activeQuote)
          ctx.handleActiveProjectLimitError?.(sendErr)
          return
        }
        if (isQuotaGateError(sendErr)) {
          if (activeQuote) ctx.setComposerQuote(activeQuote)
          if (targetProjectId && isNewlyCreated && !state.activeProjectId) {
            state.activeProjectId = targetProjectId
            rememberActiveProjectId(targetProjectId)
          }
          ctx.showToast(sendErr.message || '当前额度已受限，暂无法发送语音消息', 'warn', 4500)
          if (targetProjectId) {
            await ctx.refreshActiveProjectMeta({ syncEvents: true }).catch(() => {})
          }
          return
        }
        if (isAiGateOrCircuitBreakerError(sendErr)) {
          if (activeQuote) ctx.setComposerQuote(activeQuote)
          if (targetProjectId && isNewlyCreated && !state.activeProjectId) {
            state.activeProjectId = targetProjectId
            rememberActiveProjectId(targetProjectId)
          }
          if (sendErr.code === 'AI_ACCESS_REQUIRES_INVITE') {
            ctx.openAiGateModal(sendErr.message)
          } else {
            ctx.showToast(sendErr.message || '当前暂无法发送，请稍后再试', 'warn', 4500)
          }
          return
        }
        ctx.clearComposerQuote()
        ctx.recordFailedMessage({
          localId,
          projectId: targetProjectId,
          body: voiceBody,
          format,
          attachments: uploadedAttachments,
          voiceBlob: uploadedAttachments.length === 0 ? blob : null,
          voiceMimeType: mimeType,
          durationMs,
          quote: activeQuote,
          previewContext,
          collaborationMode: state.collaborationMode || 'teamwork',
          idempotencyKey,
          isVoice: true,
          errorMessage: sendErr?.message || '语音发送失败，请重试',
          retrying: false,
        })
        ctx.showToast(sendErr?.message || '语音发送失败，请重试', 'warn')
        return
      }

      // Delivery succeeded; post-send refresh errors must never record a false failed message
      try {
        if (isNewlyCreated) {
          await ctx.openProject(targetProjectId)
          await ctx.refreshSessionData()
        } else {
          if (res?.event) {
            ctx.applyIncomingProjectEvent(res.event)
          }
          const stillWaiting = computeFrontdeskWaiting(state.events, false, state.activeProject)
          state.awaitingFrontdesk = stillWaiting
          state.coordinatorReceiptState = stillWaiting
            ? {
                stage: state.coordinatorReceiptState?.stage || 'received',
                active: true,
                inFlight: false,
                startedAt: sendStartedAt,
              }
            : null
          ctx.renderTimeline()
          await ctx.refreshActiveProjectMeta({ syncEvents: true })
        }
      } catch {
        ctx.showToast('语音已送达，正在同步最新状态…')
      }
    } finally {
      activeSendAbortController = null
      ctx.sendingMessage = false
      ctx.renderComposerStagedBar()
      ctx.updateComposerLockAndDisabled()
      ctx.refreshFrontdeskIndicator()
      ctx.ensureFallbackPolling()
      ctx.v5Stream?.syncFromState?.()
    }
  }

  function initVoiceRecorder() {
    ctx.voiceRecorder = createVoiceRecorder({
      holdButton: el('btn-hold-talk'),
      hudElement: el('voice-hud'),
      hudTimerEl: el('voice-hud-timer'),
      hudStatusEl: el('voice-hud-status'),
      hudHintEl: el('voice-hud-hint'),
      hudBarsContainer: el('voice-hud-bars'),
      canRecord: () =>
        !state.activeProject?.purgedAt &&
        !isProjectClosed(state.activeProject) &&
        !isProjectQuotaBlocked(state.activeProject) &&
        !ctx.sendingMessage,
      onSendVoice: handleSendVoice,
      onNotice: (msg, tone) => ctx.showToast(msg, tone || 'warn'),
      onUnsupportedFallback: (msg) => {
        ctx.setComposerMode('text')
        ctx.showToast(msg, 'warn', 4500)
      },
    })
  }

  return {
    retryFailedMessage,
    handleSendTextMessage,
    handleSendVoice,
    initVoiceRecorder,
    stopCurrentGeneration,
    steerQueuedMessage,
    drainNextQueuedMessage,
    retryLastInterruptedTurn,
  }
}
