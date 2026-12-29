// Recoverable gate error recovery & abort detection for text/voice composer sends.
// Restores BOTH legacy #chat-input and V5 c3Composer draft + activeQuote on every recoverable gate error.

import { isActiveProjectLimitError } from '../../kit/preview-switcher-kit.js'
import { state } from '../../modules/state.js'
import { BLOCKED_SLASH_WHISPER_TEXT } from '../../features/v5-stream/slash-palette.js'
import {
  el,
  isAiGateOrCircuitBreakerError,
  isQuotaGateError,
  rememberActiveProjectId,
  stageUploadedFilesForProject,
} from '../shell-ui.js'

export function isUserAbortError(err, abortController) {
  if (abortController?.signal?.aborted) return true
  const code = String(err?.code || err?.error || '')
  return err?.name === 'AbortError' || code === 'ABORT_ERR'
}

export function clearComposerInputFields(ctx) {
  const input = el('chat-input')
  if (input) {
    input.value = ''
    input.style.height = 'auto'
  }
  ctx.clearLegacyComposerDraft?.()
  ctx.v5Stream?.c3Composer?.setValue?.('')
}

export function restoreComposerDraft(ctx, body, activeQuote) {
  if (body) {
    const input = el('chat-input')
    if (input) input.value = body
    ctx.saveLegacyComposerDraft?.(body)
    ctx.v5Stream?.c3Composer?.setValue?.(body)
  }
  if (activeQuote) ctx.setComposerQuote?.(activeQuote)
}

function preserveUploadedProjectContext(
  ctx,
  { targetProjectId, isNewlyCreated, uploadedAttachments, stageFiles = true, refreshMeta = false },
) {
  if (!targetProjectId) return null
  if (isNewlyCreated && !state.activeProjectId) {
    state.activeProjectId = targetProjectId
    rememberActiveProjectId(targetProjectId)
  }
  if (!stageFiles || !Array.isArray(uploadedAttachments) || uploadedAttachments.length === 0) return null
  stageUploadedFilesForProject(
    targetProjectId,
    uploadedAttachments.map((a) => ({ id: a.fileId, filename: a.filename, bytes: a.bytes, area: 'inputs' })),
  )
  if (refreshMeta) {
    return ctx.refreshActiveProjectMeta?.().catch(() => {}).then(() => ctx.renderComposerStagedBar?.())
  }
  ctx.renderComposerStagedBar?.()
  return null
}

export async function handleRecoverableSendError(
  ctx,
  sendErr,
  {
    body = '',
    activeQuote = null,
    parsedSlash = null,
    pending = [],
    remainingPending = [],
    uploadedAttachments = [],
    targetProjectId = null,
    isNewlyCreated = false,
    isVoice = false,
  } = {},
) {
  const errCode = sendErr?.code || sendErr?.error
  const draftToRestore = isVoice ? '' : body

  if (!isVoice && errCode === 'slash_command_not_allowed') {
    restoreComposerDraft(ctx, body, activeQuote)
    const blockedCmd = sendErr?.details?.command || parsedSlash?.cmd || '/cmd'
    if (ctx.v5Stream?.showBlockedSlashWhisper) ctx.v5Stream.showBlockedSlashWhisper(blockedCmd)
    else ctx.showToast?.(sendErr?.message || BLOCKED_SLASH_WHISPER_TEXT, 'info', 4000)
    return true
  }

  if (errCode === 'entitlement_required') {
    restoreComposerDraft(ctx, draftToRestore, activeQuote)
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
    return true
  }

  if (isActiveProjectLimitError(sendErr)) {
    restoreComposerDraft(ctx, draftToRestore, activeQuote)
    ctx.handleActiveProjectLimitError?.(sendErr)
    return true
  }

  if (isQuotaGateError(sendErr)) {
    restoreComposerDraft(ctx, draftToRestore, activeQuote)
    if (!isVoice && pending.length > 0 && remainingPending.length > 0) {
      state.composerPendingFiles = remainingPending
      ctx.renderComposerAttachments?.()
    }
    preserveUploadedProjectContext(ctx, { targetProjectId, isNewlyCreated, uploadedAttachments, stageFiles: !isVoice })
    ctx.showToast(
      sendErr.message || (isVoice ? '当前额度已受限，暂无法发送语音消息' : '当前额度已受限，暂无法发送新消息'),
      'warn',
      4500,
    )
    if (targetProjectId) {
      await ctx.refreshActiveProjectMeta?.({ syncEvents: true }).catch(() => {})
      if (!isVoice && sendErr?.details?.quotaStatus && state.usageSummary && state.usageSummary.quotaStatus !== sendErr.details.quotaStatus) {
        state.usageSummary = { ...state.usageSummary, quotaStatus: sendErr.details.quotaStatus, blocked: true, blockReason: sendErr.message }
        if (state.activeProject) state.activeProject.usageSummary = state.usageSummary
        ctx.renderWorkroomChrome?.()
      }
    }
    return true
  }

  if (isAiGateOrCircuitBreakerError(sendErr)) {
    restoreComposerDraft(ctx, draftToRestore, activeQuote)
    if (!isVoice && remainingPending.length > 0) {
      state.composerPendingFiles = remainingPending
      ctx.renderComposerAttachments?.()
    }
    await preserveUploadedProjectContext(ctx, { targetProjectId, isNewlyCreated, uploadedAttachments, stageFiles: !isVoice, refreshMeta: true })
    if (sendErr.code === 'AI_ACCESS_REQUIRES_INVITE') ctx.openAiGateModal?.(sendErr.message)
    else ctx.showToast(sendErr.message || '当前暂无法发送，请稍后再试', 'warn', 4500)
    return true
  }

  return false
}
