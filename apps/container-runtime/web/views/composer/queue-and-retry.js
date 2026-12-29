// Q3 message queue steering/draining, interrupted turn retry, and failed-message retry controller.

import * as api from '../../modules/api.js'
import {
  getChatProjectId,
  getQueuedMessagesForProject,
  isManualReleaseProject,
  removeQueuedMessage,
  state,
} from '../../modules/state.js'
import { isUserAbortError } from './error-recovery.js'
import { completeDeliverySync, finalizeSendCycle, uploadVoiceAttachment } from './send-payload.js'

export function createQueueAndRetryHandlers(
  ctx,
  { getHandleSendText, uploadComposerFileAttachments, beginSendAbort, endSendAbort },
) {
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
    return getHandleSendText()(item.body, {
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
    await getHandleSendText()(next.body, {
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
        return getHandleSendText()(evt.payload.body, { prioritySteer: true })
      }
    }
    return null
  }

  async function retryFailedMessage(localId) {
    const entry = (state.failedMessages || []).find((m) => m.localId === localId)
    if (!entry || entry.retrying || ctx.sendingMessage) return

    entry.retrying = true
    ctx.renderComposerRetryBar()
    if (state.viewMode === 'workroom') ctx.renderTimeline()

    const sendAbort = beginSendAbort()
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
        if (sendAbort?.signal?.aborted) {
          entry.retrying = false
          ctx.renderComposerRetryBar()
          return
        }

        const attachments = Array.isArray(entry.attachments) ? [...entry.attachments] : []
        if (entry.isVoice && entry.voiceBlob && attachments.length === 0) {
          attachments.push(
            await uploadVoiceAttachment(targetProjectId, entry.voiceBlob, entry.voiceMimeType, entry.durationMs, sendAbort?.signal),
          )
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
        if (sendAbort?.signal?.aborted) {
          entry.retrying = false
          ctx.renderComposerRetryBar()
          return
        }

        res = await api.postProjectMessage(targetProjectId, {
          body: entry.body,
          format: entry.format || 'plain',
          attachments,
          quote: entry.quote || undefined,
          previewContext: entry.previewContext || undefined,
          collaborationMode: entry.collaborationMode || state.collaborationMode || 'teamwork',
          idempotencyKey: entry.idempotencyKey,
          signal: sendAbort?.signal,
        })
      } catch (sendErr) {
        entry.retrying = false
        if (isUserAbortError(sendErr, sendAbort)) {
          ctx.renderComposerRetryBar()
          if (state.viewMode === 'workroom') ctx.renderTimeline()
          return
        }
        entry.errorMessage = sendErr?.message || '重新发送失败，请稍后再试'
        ctx.renderComposerRetryBar()
        if (state.viewMode === 'workroom') ctx.renderTimeline()
        ctx.showToast(entry.errorMessage, 'warn')
        return
      }

      // Delivery succeeded: permanently clear failed draft before running best-effort UI/meta sync
      state.failedMessages = state.failedMessages.filter((m) => m.localId !== localId)
      ctx.renderComposerRetryBar()

      await completeDeliverySync(ctx, {
        targetProjectId,
        isNewlyCreated,
        openOnDifferentProject: true,
        res,
        sendStartedAt,
        successToast: '已重新发送',
        syncFallbackToast: '消息已送达，正在同步最新状态…',
      })
    } finally {
      finalizeSendCycle(ctx, endSendAbort, sendAbort)
    }
  }

  return {
    isEngineRunningForQueue,
    steerQueuedMessage,
    drainNextQueuedMessage,
    retryLastInterruptedTurn,
    retryFailedMessage,
  }
}
