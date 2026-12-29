// Batch upload execution, transport resolution, and non-blocking customer intake notification
// extracted from `createDropUploadController` with leak-free timer & progress-emitter teardown.

import {
  resolveProjectUploadMeta,
  uploadFilesInBatches,
} from '../../modules/resumable-uploader.js'
import {
  DEFAULT_INTAKE_NOTIFY_ENTRY,
  VALID_INTAKE_ENTRIES,
  defaultGenerateBatchId,
  normalizeBatchId,
} from './constants.js'
import { formatFileBatchLabel, formatUploadBatchFeedback } from './feedback.js'
import { createThrottledProgressEmitter } from './progress-emitter.js'

export function triggerIntakeNotifyHelper(
  { notifyIntake, intakeNotifyEntry, generateBatchId, onIntakeNotified },
  { projectId, batchId, fileCount = 0, totalBytes = 0, entry = intakeNotifyEntry } = {},
) {
  if (!projectId || typeof notifyIntake !== 'function') {
    return Promise.resolve({ skipped: true, reason: 'not_configured' })
  }
  const safeBatchId = normalizeBatchId(batchId, generateBatchId)
  const safeFileCount = Math.max(0, Math.min(100_000, Math.floor(Number(fileCount) || 0)))
  const safeTotalBytes = Math.max(0, Math.floor(Number(totalBytes) || 0))
  const safeEntry = VALID_INTAKE_ENTRIES.has(entry) ? entry : DEFAULT_INTAKE_NOTIFY_ENTRY
  const payload = {
    batchId: safeBatchId,
    fileCount: safeFileCount,
    totalBytes: safeTotalBytes,
    entry: safeEntry,
  }

  return Promise.resolve()
    .then(() => notifyIntake(projectId, payload))
    .then((response) => {
      try {
        onIntakeNotified?.({ ok: true, projectId, payload, response })
      } catch {
        // ignore observer errors
      }
      return { ok: true, payload, response }
    })
    .catch((error) => {
      try {
        onIntakeNotified?.({ ok: false, projectId, payload, error })
      } catch {
        // ignore observer errors
      }
      return { ok: false, payload, error }
    })
}

export function resolveEffectiveUploadFn(
  { getResolvedUploadMode, ownedPresignAdapter, uploadFile },
  projectId,
  effectivePrefix,
  runOpts = {},
) {
  const mode = getResolvedUploadMode(runOpts.uploadMode)
  const customTransport = runOpts.presignTransport || ownedPresignAdapter
  const baseUploadFn = runOpts.uploadFile || uploadFile

  if ((mode === 'auto' || mode === 'presign') && customTransport) {
    return (file, ctx) =>
      customTransport.uploadFile(projectId, file, effectivePrefix, {
        ...(ctx?.sha256 ? { sha256: ctx.sha256 } : {}),
        ...(runOpts.area ? { area: runOpts.area } : {}),
        ...(runOpts.signal ? { signal: runOpts.signal } : {}),
      })
  }

  if (typeof baseUploadFn !== 'function') {
    throw new Error('drop-upload-kit: uploadFile transport is required')
  }

  return (file, ctx) =>
    baseUploadFn(projectId, file, effectivePrefix, {
      ...(ctx?.sha256 ? { sha256: ctx.sha256 } : {}),
      ...(runOpts.area ? { area: runOpts.area } : {}),
      ...(runOpts.signal ? { signal: runOpts.signal } : {}),
    })
}

export async function executeUploadQueueBatch(ctx, runOpts = {}) {
  const {
    cfg,
    getQueueSnapshot,
    getResolvedMaxFileBytes,
    getResolvedUploadMode,
    ownedPresignAdapter,
    activeFileStatuses,
    activeTimers,
    activeProgressEmitters,
    isDestroyed,
    incrementUploadCount,
    decrementUploadCount,
    setProgressState,
    setCompletedState,
    emitState,
    triggerIntakeNotify,
  } = ctx

  const projectId = runOpts.projectId ?? null
  const inputFiles = Array.isArray(runOpts.files) ? runOpts.files.filter(Boolean) : getQueueSnapshot()
  const effectivePrefix = runOpts.prefix !== undefined ? runOpts.prefix : cfg.prefix
  const effectiveMaxFileBytes = getResolvedMaxFileBytes(runOpts.maxFileBytes)
  const batchId = normalizeBatchId(runOpts.batchId, cfg.generateBatchId)
  const resumed = Boolean(runOpts.resumed)
  const targetSuffix = runOpts.targetSuffix || ''
  const targetLabel = runOpts.targetLabel || ''
  const allSuccessDefault = runOpts.allSuccessDefault ?? null
  const batchLabel =
    runOpts.batchLabel ||
    formatFileBatchLabel(inputFiles.map((f) => f?.uploadName || f?.name))

  const progressCallback = (progress, feedback) => {
    if (isDestroyed()) return
    setProgressState(progress, feedback)
    runOpts.onProgress?.(progress, feedback)
    cfg.onProgress?.(progress, feedback)
    emitState()
  }

  const throttledProgress = createThrottledProgressEmitter(progressCallback, {
    intervalMs:
      runOpts.progressThrottleMs !== undefined
        ? runOpts.progressThrottleMs
        : cfg.progressThrottleMs,
    nowFn: cfg.nowFn,
  })
  activeProgressEmitters.add(throttledProgress)

  const batchStatuses = new Map()
  let batchStatusTimer = null
  let lastBatchStatusEmitAt = 0

  const clearBatchStatusTimer = () => {
    if (batchStatusTimer) {
      clearTimeout(batchStatusTimer)
      activeTimers.delete(batchStatusTimer)
      batchStatusTimer = null
    }
  }

  const flushFileStatusBatch = (statusCb) => {
    clearBatchStatusTimer()
    if (isDestroyed()) return
    lastBatchStatusEmitAt = cfg.nowFn()
    const snapshot = Array.from(batchStatuses.values())
    statusCb?.(snapshot)
    emitState()
  }

  const scheduleFileStatusBatch = (statusCb) => {
    if (isDestroyed()) return
    const interval = Math.max(
      0,
      Number(
        runOpts.fileStatusThrottleMs !== undefined
          ? runOpts.fileStatusThrottleMs
          : cfg.fileStatusThrottleMs,
      ) || 0,
    )
    if (interval === 0) {
      flushFileStatusBatch(statusCb)
      return
    }
    const now = cfg.nowFn()
    if (now - lastBatchStatusEmitAt >= interval) {
      flushFileStatusBatch(statusCb)
    } else if (!batchStatusTimer) {
      batchStatusTimer = setTimeout(() => flushFileStatusBatch(statusCb), interval)
      activeTimers.add(batchStatusTimer)
    }
  }

  const effectiveInstantCheck =
    runOpts.enableInstantCheck === false
      ? null
      : typeof runOpts.instantCheck === 'function'
        ? runOpts.instantCheck
        : typeof cfg.instantCheck === 'function' && projectId
          ? (items) => cfg.instantCheck(projectId, items)
          : null

  const uploadOneFn = resolveEffectiveUploadFn(
    { getResolvedUploadMode, ownedPresignAdapter, uploadFile: cfg.uploadFile },
    projectId,
    effectivePrefix,
    runOpts,
  )

  incrementUploadCount()
  emitState()

  try {
    const result = await uploadFilesInBatches(inputFiles, uploadOneFn, {
      batchSize: runOpts.batchSize ?? cfg.batchSize,
      concurrency: runOpts.concurrency ?? cfg.concurrency,
      maxBatchBytes: runOpts.maxBatchBytes ?? cfg.maxBatchBytes,
      maxFileBytes: effectiveMaxFileBytes,
      giantFileThresholdBytes: runOpts.giantFileThresholdBytes ?? cfg.giantFileThresholdBytes,
      giantFileConcurrency: runOpts.giantFileConcurrency ?? cfg.giantFileConcurrency,
      maxRetries: runOpts.maxRetries ?? cfg.maxRetries,
      retryDelaysMs: runOpts.retryDelaysMs ?? cfg.retryDelaysMs,
      ...(cfg.sleepFn ? { sleepFn: cfg.sleepFn } : {}),
      ...(runOpts.sleepFn ? { sleepFn: runOpts.sleepFn } : {}),
      generateLocalId:
        runOpts.generateLocalId || (() => normalizeBatchId('', () => defaultGenerateBatchId('up'))),
      resolveFileMetaFn: (file) => resolveProjectUploadMeta(file, effectivePrefix),
      instantCheckFn: effectiveInstantCheck,
      instantCheckBatchSize: runOpts.instantCheckBatchSize ?? cfg.instantCheckBatchSize,
      hashMinBytes: runOpts.hashMinBytes ?? cfg.hashMinBytes,
      hashMaxBytes: runOpts.hashMaxBytes ?? cfg.hashMaxBytes,
      cryptoSubtle: runOpts.cryptoSubtle !== undefined ? runOpts.cryptoSubtle : cfg.cryptoSubtle,
      onFileStatus: (evt) => {
        if (isDestroyed()) return
        const entry = {
          localId: evt.localId,
          name: evt.file?.uploadName || evt.file?.name || '',
          bytes: Number(evt.file?.size) || 0,
          status: evt.status,
          resolution: evt.resolution || null,
          area: runOpts.area || 'inputs',
          errorMessage: evt.message || evt.error?.message || '',
          file: evt.file,
          uploadedFile: evt.uploadedFile || null,
        }
        batchStatuses.set(evt.localId, entry)
        activeFileStatuses.set(evt.localId, entry)
        runOpts.onFileStatus?.(evt)
        cfg.onFileStatus?.(evt)
        if (runOpts.onFileStatusesChange) {
          scheduleFileStatusBatch(runOpts.onFileStatusesChange)
        }
      },
      onProgress: (progress) => {
        if (isDestroyed()) return
        const feedback = formatUploadBatchFeedback(progress, {
          maxFileBytes: effectiveMaxFileBytes,
          targetSuffix,
          targetLabel,
        })
        throttledProgress.emit(progress, feedback)
      },
    })

    throttledProgress.flush()
    if (runOpts.onFileStatusesChange) {
      flushFileStatusBatch(runOpts.onFileStatusesChange)
    }

    const uploadedLabel = formatFileBatchLabel(
      result.uploaded.map((f) => f?.filename || f?.uploadName || f?.name),
    )
    const feedback = formatUploadBatchFeedback(result, {
      maxFileBytes: effectiveMaxFileBytes,
      resumed,
      allSuccessDefault,
      targetSuffix,
      targetLabel,
      batchLabel: uploadedLabel || batchLabel,
    })

    const fallbackInputBytes =
      feedback.totalBytes > 0
        ? feedback.totalBytes
        : result.uploaded.length > 0 && result.errors.length === 0
          ? inputFiles.reduce((sum, f) => sum + Math.max(0, Number(f?.size) || 0), 0)
          : 0

    const shouldNotifySetting =
      runOpts.notifyIntake !== undefined ? runOpts.notifyIntake : cfg.intakeNotifyEnabled
    const shouldNotify =
      typeof shouldNotifySetting === 'function'
        ? Boolean(shouldNotifySetting({ projectId, result, feedback, batchId }))
        : Boolean(shouldNotifySetting)

    let intakeNotifyPromise = null
    if (
      shouldNotify &&
      projectId &&
      typeof cfg.notifyIntake === 'function' &&
      (result.uploaded.length > 0 || runOpts.notifyWhenEmpty === true)
    ) {
      intakeNotifyPromise = triggerIntakeNotify({
        projectId,
        batchId,
        fileCount: result.uploaded.length,
        totalBytes: fallbackInputBytes,
        entry: runOpts.intakeEntry || cfg.intakeNotifyEntry,
      })
    }

    const enrichedResult = {
      ...result,
      batchId,
      totalBytes: fallbackInputBytes,
      feedback: {
        ...feedback,
        totalBytes: fallbackInputBytes,
      },
      intakeNotifyPromise,
    }

    setCompletedState(enrichedResult)
    if (!isDestroyed()) {
      runOpts.onComplete?.(enrichedResult)
      cfg.onComplete?.(enrichedResult)
    }
    return enrichedResult
  } finally {
    throttledProgress.cancel()
    activeProgressEmitters.delete(throttledProgress)
    clearBatchStatusTimer()
    for (const localId of batchStatuses.keys()) {
      activeFileStatuses.delete(localId)
    }
    decrementUploadCount()
    emitState()
  }
}
