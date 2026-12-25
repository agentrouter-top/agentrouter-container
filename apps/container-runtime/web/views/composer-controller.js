// Composer send & retry controller: text messages, staged-context dispatch, hold-to-talk voice & persistent retry.

import * as api from '../modules/api.js'
import { createDropUploadController } from '../kit/drop-upload-kit.js'
import {
  buildPreviewContextPayload,
  isActiveProjectLimitError,
} from '../kit/preview-switcher-kit.js'
import {
  computeFrontdeskWaiting,
  getActiveStagedAnnotations,
  getActiveStagedFiles,
  getChatProjectId,
  getPreviewProject,
  getPreviewProjectId,
  isManualReleaseProject,
  isPreviewDetachedFromChat,
  isProjectClosed,
  isProjectQuotaBlocked,
  state,
} from '../modules/state.js'
import { deriveTeamState } from '../modules/team-ops.js'
import { createVoiceRecorder } from '../modules/voice-recorder.js'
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
      ctx.sendingMessage = false
      ctx.renderComposerStagedBar()
      ctx.updateComposerLockAndDisabled()
      ctx.refreshFrontdeskIndicator()
      ctx.ensureFallbackPolling()
    }
  }

  async function handleSendTextMessage(rawText, { forceStagedDispatch = false } = {}) {
    const body = String(rawText || '').trim()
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
    if (ctx.sendingMessage) return

    // Pre-check AI access gate BEFORE creating any project or uploading files (prevents orphan seq:0 zombies)
    const accessOk = await ctx.ensureAiAccessBeforeAction()
    if (!accessOk) return

    ctx.sendingMessage = true
    const sendBtn = el('btn-chat-send')
    if (sendBtn) sendBtn.disabled = true
    ctx.renderComposerStagedBar()
    ctx.refreshFrontdeskIndicator()

    const idempotencyKey = api.generateIdempotencyKey('msg')
    const localId = idempotencyKey
    const activeQuote = state.activeQuote ? { ...state.activeQuote } : null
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
        res = await api.postProjectMessage(project.id, {
          body: finalBody,
          format,
          attachments: uploadedAttachments,
          quote: activeQuote || undefined,
          previewContext,
          stagedAnnotationIds,
          stagedFileIds,
          collaborationMode: activeCollaborationMode,
          idempotencyKey,
        })
        clearStagedFilesForProject(project.id)
        state.stagedPreviewOpen = false
      } catch (sendErr) {
        state.awaitingFrontdesk = false
        state.coordinatorReceiptState = null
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
      ctx.sendingMessage = false
      ctx.renderComposerStagedBar()
      ctx.updateComposerLockAndDisabled()
      ctx.refreshFrontdeskIndicator()
      ctx.ensureFallbackPolling()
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
      ctx.sendingMessage = false
      ctx.renderComposerStagedBar()
      ctx.updateComposerLockAndDisabled()
      ctx.refreshFrontdeskIndicator()
      ctx.ensureFallbackPolling()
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
  }
}
