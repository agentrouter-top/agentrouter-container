// Shared composer payload builders, quote deduplication guard, optimistic receipt & post-delivery sync.

import * as api from '../../modules/api.js'
import { buildPreviewContextPayload } from '../../kit/preview-switcher-kit.js'
import {
  computeFrontdeskWaiting,
  getPreviewProject,
  getPreviewProjectId,
  isManualReleaseProject,
  isPreviewDetachedFromChat,
  state,
} from '../../modules/state.js'
import { deriveTeamState } from '../../modules/team-ops.js'
import { buildQuotedMessageBody } from '../composer-ui.js'

const PRE_WRAPPED_QUOTE_RE = /^>\s*【(?:引用修订|引用共享空间|讨论章节)】/

export function resolveActiveCollaborationMode(ctx) {
  return ctx.teamBoardKit?.getCollaborationMode?.() || state.collaborationMode || 'teamwork'
}

export function hasPreWrappedQuotePrefix(text) {
  return PRE_WRAPPED_QUOTE_RE.test(String(text || '').trimStart())
}

export function formatBodyWithQuote(baseBody, activeQuote, opts = {}) {
  if (!activeQuote) return baseBody
  if (hasPreWrappedQuotePrefix(baseBody)) return baseBody
  return buildQuotedMessageBody(baseBody, activeQuote, opts)
}

export function buildComposerPreviewContext(activeQuote, targetProjectId) {
  if (
    !activeQuote?.previewProjectId &&
    !activeQuote?.moduleId &&
    !activeQuote?.sectionTitle &&
    !isPreviewDetachedFromChat()
  ) {
    return undefined
  }
  return buildPreviewContextPayload({
    previewProjectId: activeQuote?.previewProjectId || getPreviewProjectId(),
    previewProjectTitle: activeQuote?.previewProjectTitle || getPreviewProject()?.title || '',
    moduleId: activeQuote?.moduleId || null,
    modulePath: activeQuote?.modulePath || '',
    sectionTitle: activeQuote?.sectionTitle || '',
    fileId: activeQuote?.fileId || null,
    filename: activeQuote?.filename || '',
    chatProjectId: targetProjectId,
  })
}

export function clearPendingFrontdeskWait() {
  state.awaitingFrontdesk = false
  state.coordinatorReceiptState = null
}

export function abortIfStopped(sendAbort) {
  if (!sendAbort?.signal?.aborted) return false
  clearPendingFrontdeskWait()
  return true
}

export function setOptimisticFrontdeskWaiting(ctx, targetProjectId, sendStartedAt) {
  if (!targetProjectId || isManualReleaseProject(state.activeProject)) return
  state.awaitingFrontdesk = true
  state.coordinatorReceiptState = { stage: 'received', active: true, inFlight: true, startedAt: sendStartedAt }
  ctx.syncL1InlineStatusInPlace?.(
    deriveTeamState({
      definition: state.definition,
      studioStatus: state.studioStatus,
      events: state.events,
      awaitingFrontdesk: true,
      coordinatorReceiptState: state.coordinatorReceiptState,
    }),
  )
}

export function finalizeSendCycle(ctx, endSendAbort, sendAbort) {
  endSendAbort(sendAbort)
  ctx.sendingMessage = false
  ctx.renderComposerStagedBar()
  ctx.updateComposerLockAndDisabled()
  ctx.refreshFrontdeskIndicator()
  ctx.ensureFallbackPolling()
  ctx.v5Stream?.syncFromState?.()
}

export async function uploadVoiceAttachment(projectId, blob, mimeType, durationMs, signal) {
  const up = await api.uploadVoiceBlob(projectId, blob, mimeType, { signal })
  return { fileId: up.file.id, filename: up.file.filename, mimeType: up.file.mimeType, bytes: up.file.bytes, kind: 'voice', durationMs }
}

export async function completeDeliverySync(
  ctx,
  { targetProjectId, isNewlyCreated, openOnDifferentProject = false, res, sendStartedAt, successToast = '', syncFallbackToast },
) {
  try {
    if (isNewlyCreated || (openOnDifferentProject && state.activeProjectId !== targetProjectId)) {
      await ctx.openProject(targetProjectId)
      await ctx.refreshSessionData()
    } else {
      if (res?.event) ctx.applyIncomingProjectEvent(res.event)
      const stillWaiting = computeFrontdeskWaiting(state.events, false, state.activeProject)
      state.awaitingFrontdesk = stillWaiting
      state.coordinatorReceiptState = stillWaiting
        ? { stage: state.coordinatorReceiptState?.stage || 'received', active: true, inFlight: false, startedAt: sendStartedAt }
        : null
      ctx.renderTimeline()
      await ctx.refreshActiveProjectMeta({ syncEvents: true })
    }
    if (successToast) ctx.showToast(successToast)
  } catch {
    ctx.showToast(syncFallbackToast)
  }
}
