// Composer send & retry orchestrator: delegates text/voice send, Q3 queue & recovery to focused submodules.

import * as api from '../modules/api.js'
import { createDropUploadController } from '../kit/drop-upload-kit.js'
import { state } from '../modules/state.js'
import { getMaxProjectStorageBytes, getMaxUploadFileBytes } from './project-actions.js'
import { createQueueAndRetryHandlers } from './composer/queue-and-retry.js'
import { createTextSendHandler } from './composer/text-send.js'
import { createVoiceHandlers } from './composer/voice-send.js'

function resolveDirectUploadMode() {
  return state.me?.directUploadEnabled || state.definition?.limits?.directUploadEnabled
    ? 'auto'
    : 'stream'
}

export function createComposerController(ctx) {
  let activeSendAbortController = null

  function beginSendAbort() {
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    activeSendAbortController = controller
    return controller
  }

  function endSendAbort(controller) {
    if (!controller || activeSendAbortController === controller) {
      activeSendAbortController = null
    }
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

  let handleSendTextMessage = null
  const queueAndRetry = createQueueAndRetryHandlers(ctx, {
    getHandleSendText: () => handleSendTextMessage,
    uploadComposerFileAttachments,
    beginSendAbort,
    endSendAbort,
  })
  handleSendTextMessage = createTextSendHandler(ctx, {
    isEngineRunningForQueue: queueAndRetry.isEngineRunningForQueue,
    uploadComposerFileAttachments,
    beginSendAbort,
    endSendAbort,
  })
  const voiceHandlers = createVoiceHandlers(ctx, { beginSendAbort, endSendAbort })

  return {
    retryFailedMessage: queueAndRetry.retryFailedMessage,
    handleSendTextMessage,
    handleSendVoice: voiceHandlers.handleSendVoice,
    initVoiceRecorder: voiceHandlers.initVoiceRecorder,
    stopCurrentGeneration,
    steerQueuedMessage: queueAndRetry.steerQueuedMessage,
    drainNextQueuedMessage: queueAndRetry.drainNextQueuedMessage,
    retryLastInterruptedTurn: queueAndRetry.retryLastInterruptedTurn,
  }
}
