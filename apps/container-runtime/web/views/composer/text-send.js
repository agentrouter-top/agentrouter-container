// Text message dispatch: slash allowlist, Q3 raw-body enqueue, staged attachments, abort & recovery.

import * as api from '../../modules/api.js'
import {
  enqueueQueuedMessage,
  getActiveStagedAnnotations,
  getActiveStagedFiles,
  getChatProjectId,
  state,
} from '../../modules/state.js'
import {
  BLOCKED_SLASH_WHISPER_TEXT,
  parseLeadingSlashCommand,
} from '../../features/v5-stream/slash-palette.js'
import { clearStagedFilesForProject, el } from '../shell-ui.js'
import {
  clearComposerInputFields,
  handleRecoverableSendError,
  isUserAbortError,
} from './error-recovery.js'
import {
  abortIfStopped,
  buildComposerPreviewContext,
  clearPendingFrontdeskWait,
  completeDeliverySync,
  finalizeSendCycle,
  formatBodyWithQuote,
  hasPreWrappedQuotePrefix,
  resolveActiveCollaborationMode,
  setOptimisticFrontdeskWaiting,
} from './send-payload.js'

export function createTextSendHandler(
  ctx,
  { isEngineRunningForQueue, uploadComposerFileAttachments, beginSendAbort, endSendAbort },
) {
  return async function handleSendTextMessage(
    rawText,
    {
      forceStagedDispatch = false,
      prioritySteer = false,
      fromQueue = false,
      quoteOverride = null,
      slashCommand = null,
    } = {},
  ) {
    if (!fromQueue && !prioritySteer && !forceStagedDispatch && ctx.v5Stream?.interceptComposerSubmit) {
      const r1 = await ctx.v5Stream.interceptComposerSubmit(rawText)
      if (r1?.handled) return r1
    }

    const body = String(rawText || '').trim()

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
      clearComposerInputFields(ctx)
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

    // Q3 persistent enqueue when engine is actively running — store unwrapped body (never pre-wrap quote!)
    if (
      !prioritySteer &&
      !fromQueue &&
      !forceStagedDispatch &&
      body &&
      state.composerPendingFiles.length === 0 &&
      state.activeProjectId &&
      isEngineRunningForQueue()
    ) {
      const entry = enqueueQueuedMessage(
        { projectId: getChatProjectId(), body, quote: activeQuote },
        undefined,
        state,
      )
      clearComposerInputFields(ctx)
      ctx.clearComposerQuote?.()
      ctx.v5Stream?.syncFromState?.()
      return { queued: true, entry }
    }

    if (ctx.sendingMessage && !prioritySteer) return

    ctx.v5Stream?.clearStoppedLatch?.()

    const accessOk = await ctx.ensureAiAccessBeforeAction()
    if (!accessOk) return

    const sendAbort = beginSendAbort()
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
    const finalBody = formatBodyWithQuote(baseBody, activeQuote)
    const format = activeQuote || hasPreWrappedQuotePrefix(baseBody) ? 'markdown' : 'plain'

    let targetProjectId = getChatProjectId()
    let isNewlyCreated = false
    const uploadedAttachments = []
    let remainingPending = [...pending]
    const sendStartedAt = state.coordinatorReceiptState?.startedAt || new Date().toISOString()
    const previewContext = buildComposerPreviewContext(activeQuote, targetProjectId)
    const activeCollaborationMode = resolveActiveCollaborationMode(ctx)

    setOptimisticFrontdeskWaiting(ctx, targetProjectId, sendStartedAt)

    try {
      let res = null
      try {
        const createdOrExisting = await ctx.createOrGetConsultProject(body || pending[0]?.name)
        const project = createdOrExisting.project
        targetProjectId = project.id
        isNewlyCreated = createdOrExisting.isNewlyCreated
        if (abortIfStopped(sendAbort)) return

        if (pending.length > 0) {
          const uploadOutcome = await uploadComposerFileAttachments(project.id, pending)
          uploadedAttachments.push(...uploadOutcome.uploadedAttachments)
          remainingPending = uploadOutcome.remainingFiles
          if (uploadOutcome.firstError) {
            throw uploadOutcome.firstError
          }
        }
        if (abortIfStopped(sendAbort)) return

        clearComposerInputFields(ctx)
        state.composerPendingFiles = []
        ctx.renderComposerAttachments()
        ctx.clearComposerQuote()

        res = await api.postProjectMessage(project.id, {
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
          signal: sendAbort?.signal,
        })
        clearStagedFilesForProject(project.id)
        state.stagedPreviewOpen = false
      } catch (sendErr) {
        clearPendingFrontdeskWait()
        if (isUserAbortError(sendErr, sendAbort)) return

        const handled = await handleRecoverableSendError(ctx, sendErr, {
          body,
          activeQuote,
          parsedSlash,
          pending,
          remainingPending,
          uploadedAttachments,
          targetProjectId,
          isNewlyCreated,
          isVoice: false,
        })
        if (handled) return

        clearComposerInputFields(ctx)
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
          collaborationMode: activeCollaborationMode,
          idempotencyKey,
          isVoice: false,
          errorMessage: sendErr?.message || '发送失败，请重试',
          retrying: false,
        })
        ctx.showToast(sendErr?.message || '发送失败，请点击重新发送', 'warn')
        return
      }

      await completeDeliverySync(ctx, {
        targetProjectId,
        isNewlyCreated,
        res,
        sendStartedAt,
        syncFallbackToast: '消息已送达，正在同步最新状态…',
      })
    } finally {
      finalizeSendCycle(ctx, endSendAbort, sendAbort)
    }
  }
}
