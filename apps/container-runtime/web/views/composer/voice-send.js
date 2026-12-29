// Hold-to-talk voice send & recorder initialization with collaborationMode, optimistic receipt & abort support.

import * as api from '../../modules/api.js'
import {
  getChatProjectId,
  isProjectClosed,
  isProjectQuotaBlocked,
  state,
} from '../../modules/state.js'
import { createVoiceRecorder } from '../../modules/voice-recorder.js'
import { el } from '../shell-ui.js'
import { handleRecoverableSendError, isUserAbortError } from './error-recovery.js'
import {
  abortIfStopped,
  buildComposerPreviewContext,
  clearPendingFrontdeskWait,
  completeDeliverySync,
  finalizeSendCycle,
  formatBodyWithQuote,
  resolveActiveCollaborationMode,
  setOptimisticFrontdeskWaiting,
  uploadVoiceAttachment,
} from './send-payload.js'

export function createVoiceHandlers(ctx, { beginSendAbort, endSendAbort }) {
  async function handleSendVoice({ blob, mimeType, durationMs }) {
    if (ctx.sendingMessage) return
    const accessOk = await ctx.ensureAiAccessBeforeAction()
    if (!accessOk) return

    const sendAbort = beginSendAbort()
    ctx.sendingMessage = true
    ctx.updateComposerLockAndDisabled()
    ctx.refreshFrontdeskIndicator()
    ctx.v5Stream?.syncFromState?.()

    const sec = Math.max(1, Math.round(durationMs / 1000))
    const activeQuote = state.activeQuote ? { ...state.activeQuote } : null
    const idempotencyKey = api.generateIdempotencyKey('voice')
    const localId = idempotencyKey
    const voiceBody = activeQuote
      ? formatBodyWithQuote(`[语音修改意见 ${sec}"]`, activeQuote, { isVoice: true })
      : `[语音消息 ${sec}"]`
    const format = activeQuote ? 'markdown' : 'plain'
    const activeCollaborationMode = resolveActiveCollaborationMode(ctx)

    let targetProjectId = getChatProjectId()
    let isNewlyCreated = false
    const uploadedAttachments = []
    const sendStartedAt = state.coordinatorReceiptState?.startedAt || new Date().toISOString()
    const previewContext = buildComposerPreviewContext(activeQuote, targetProjectId)

    setOptimisticFrontdeskWaiting(ctx, targetProjectId, sendStartedAt)

    try {
      let res = null
      try {
        const createdOrExisting = await ctx.createOrGetConsultProject('语音咨询需求')
        const project = createdOrExisting.project
        targetProjectId = project.id
        isNewlyCreated = createdOrExisting.isNewlyCreated
        if (abortIfStopped(sendAbort)) return

        uploadedAttachments.push(
          await uploadVoiceAttachment(project.id, blob, mimeType, durationMs, sendAbort?.signal),
        )
        if (abortIfStopped(sendAbort)) return

        ctx.clearComposerQuote()

        res = await api.postProjectMessage(project.id, {
          body: voiceBody,
          format,
          quote: activeQuote || undefined,
          previewContext,
          attachments: uploadedAttachments,
          collaborationMode: activeCollaborationMode,
          idempotencyKey,
          signal: sendAbort?.signal,
        })
      } catch (sendErr) {
        clearPendingFrontdeskWait()
        if (isUserAbortError(sendErr, sendAbort)) return

        const handled = await handleRecoverableSendError(ctx, sendErr, {
          activeQuote,
          targetProjectId,
          isNewlyCreated,
          isVoice: true,
        })
        if (handled) return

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
          collaborationMode: activeCollaborationMode,
          idempotencyKey,
          isVoice: true,
          errorMessage: sendErr?.message || '语音发送失败，请重试',
          retrying: false,
        })
        ctx.showToast(sendErr?.message || '语音发送失败，请重试', 'warn')
        return
      }

      await completeDeliverySync(ctx, {
        targetProjectId,
        isNewlyCreated,
        res,
        sendStartedAt,
        syncFallbackToast: '语音已送达，正在同步最新状态…',
      })
    } finally {
      finalizeSendCycle(ctx, endSendAbort, sendAbort)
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

  return { handleSendVoice, initVoiceRecorder }
}
