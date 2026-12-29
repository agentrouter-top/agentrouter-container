// Headless, framework-free upload & dropqueue controller.
// Manages selection queue, deduplication, recursive folder extraction, resumable batch upload,
// throttled progress emitters, and leak-free unmount teardown.

import {
  extractFilesFromDataTransfer,
  extractFilesFromInputFileList,
} from '../../modules/folder-drop.js'
import {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_PROJECT_STORAGE_BYTES,
  findResumableDropProject,
} from '../../modules/resumable-uploader.js'
import {
  normalizeControllerConfig,
  resolveNumericOption,
} from './constants.js'
import {
  executeUploadQueueBatch,
  triggerIntakeNotifyHelper,
} from './controller-upload.js'
import {
  buildFileDedupeKey,
  formatScanFeedback,
  summarizeFileSelection,
} from './feedback.js'
import { createPresignTransportAdapter } from './presign-transport.js'

export function createDropUploadController(options = {}) {
  const cfg = normalizeControllerConfig(options)

  let queue = []
  let activeScanCount = 0
  let activeUploadCount = 0
  let lastProgress = null
  let lastFeedback = null
  let lastResult = null
  let lastExtraction = null
  let destroyed = false
  const activeFileStatuses = new Map()
  const activeTimers = new Set()
  const activeProgressEmitters = new Set()
  const subscribers = new Set()
  if (typeof cfg.onStateChange === 'function') {
    subscribers.add(cfg.onStateChange)
  }

  const ownedPresignAdapter =
    cfg.presignTransport ||
    (typeof cfg.presignFile === 'function' && typeof cfg.completePresignedFile === 'function'
      ? createPresignTransportAdapter({
          presignFile: cfg.presignFile,
          completePresignedFile: cfg.completePresignedFile,
          fallbackUploadFile: cfg.uploadFile,
          fetchImpl: cfg.fetchImpl,
          onFallback: cfg.onPresignFallback,
        })
      : null)

  function getResolvedMaxFileBytes(override) {
    if (override !== undefined && override !== null) {
      return resolveNumericOption(override, DEFAULT_MAX_FILE_BYTES)
    }
    return resolveNumericOption(cfg.maxFileBytes, DEFAULT_MAX_FILE_BYTES)
  }

  function getResolvedMaxStorageBytes(override) {
    if (override !== undefined && override !== null) {
      return resolveNumericOption(override, DEFAULT_MAX_PROJECT_STORAGE_BYTES)
    }
    return resolveNumericOption(cfg.maxProjectStorageBytes, DEFAULT_MAX_PROJECT_STORAGE_BYTES)
  }

  function getResolvedUploadMode(override) {
    const raw = override !== undefined ? override : cfg.uploadMode
    return typeof raw === 'function' ? raw() : raw || 'stream'
  }

  function getSelectionSummary(overrideMaxStorage) {
    return summarizeFileSelection(queue, {
      maxProjectStorageBytes: getResolvedMaxStorageBytes(overrideMaxStorage),
    })
  }

  function getState() {
    const summary = getSelectionSummary()
    return {
      files: queue.slice(),
      count: summary.count,
      totalBytes: summary.totalBytes,
      folderCount: summary.folderCount,
      maxProjectStorageBytes: summary.maxProjectStorageBytes,
      overProjectQuota: summary.overProjectQuota,
      scanning: activeScanCount > 0,
      uploading: activeUploadCount > 0,
      progress: lastProgress,
      feedback: lastFeedback,
      lastResult,
      lastExtraction,
      fileStatuses: Array.from(activeFileStatuses.values()),
    }
  }

  function emitState() {
    if (destroyed || subscribers.size === 0) return
    const snapshot = getState()
    for (const listener of subscribers) {
      try {
        listener(snapshot)
      } catch {
        // Never allow UI subscriber failures to break upload state transitions
      }
    }
  }

  function subscribe(listener) {
    if (destroyed || typeof listener !== 'function') return () => {}
    subscribers.add(listener)
    return () => {
      subscribers.delete(listener)
    }
  }

  function getFiles() {
    return queue.slice()
  }

  function getExistingNames() {
    return queue.map((f) => f?.uploadName || f?.name).filter(Boolean)
  }

  function addFiles(fileList) {
    const incoming = Array.from(fileList || []).filter(Boolean)
    if (incoming.length === 0) {
      return { added: 0, files: queue.slice(), summary: getSelectionSummary() }
    }
    const existingKeys = new Set(queue.map((item) => buildFileDedupeKey(item)))
    let added = 0
    for (const f of incoming) {
      const key = buildFileDedupeKey(f)
      if (!existingKeys.has(key)) {
        existingKeys.add(key)
        queue.push(f)
        added += 1
      }
    }
    emitState()
    return { added, files: queue.slice(), summary: getSelectionSummary() }
  }

  function removeFileAt(index) {
    const idx = Number(index)
    if (!Number.isInteger(idx) || idx < 0 || idx >= queue.length) return false
    queue.splice(idx, 1)
    emitState()
    return true
  }

  function clearFiles() {
    if (queue.length === 0) return
    queue = []
    emitState()
  }

  function dispatchWarnings(warnings, overrideCb) {
    if (destroyed || !Array.isArray(warnings) || warnings.length === 0) return
    const cb = typeof overrideCb === 'function' ? overrideCb : cfg.onWarnings
    try {
      cb?.(warnings)
    } catch {
      // ignore warning handler errors
    }
  }

  function extractFromDataTransfer(dataTransfer, extractOpts = {}) {
    const autoQueue = extractOpts.autoQueue !== false
    const existingNames = Array.isArray(extractOpts.existingNames)
      ? extractOpts.existingNames
      : autoQueue
        ? getExistingNames()
        : []
    const progressCb = extractOpts.onScanProgress || extractOpts.onProgress || cfg.onScanProgress

    // CRITICAL: Must call extractFilesFromDataTransfer synchronously before any await
    // so DataTransfer items/entries are snapshotted before the browser clears the event.
    const extractionPromise = extractFilesFromDataTransfer(dataTransfer, {
      maxDepth: extractOpts.maxDepth ?? cfg.maxDepth,
      maxFiles: extractOpts.maxFiles ?? cfg.maxFiles,
      existingNames,
      progressIntervalMs: extractOpts.progressIntervalMs ?? cfg.scanProgressIntervalMs,
      onProgress: (info) => {
        if (destroyed) return
        try {
          progressCb?.(info)
        } catch {
          // ignore UI progress callback errors
        }
      },
    })

    activeScanCount += 1
    emitState()

    return extractionPromise
      .then((extracted) => {
        if (destroyed) {
          return { ...extracted, added: 0, feedback: formatScanFeedback(extracted, { addedCount: 0 }) }
        }
        dispatchWarnings(extracted.warnings, extractOpts.onWarnings)
        let added = extracted.files.length
        if (autoQueue && extracted.files.length > 0) {
          added = addFiles(extracted.files).added
        }
        const feedback = formatScanFeedback(extracted, {
          addedCount: added,
          emptyFolderLabel: extractOpts.emptyFolderLabel || '所选文件夹',
        })
        lastExtraction = { ...extracted, added, feedback }
        return lastExtraction
      })
      .finally(() => {
        activeScanCount = Math.max(0, activeScanCount - 1)
        emitState()
      })
  }

  function extractFromFileList(fileList, extractOpts = {}) {
    const autoQueue = extractOpts.autoQueue !== false
    const existingNames = Array.isArray(extractOpts.existingNames)
      ? extractOpts.existingNames
      : autoQueue
        ? getExistingNames()
        : []
    const progressCb = extractOpts.onScanProgress || extractOpts.onProgress || cfg.onScanProgress

    const extracted = extractFilesFromInputFileList(fileList, {
      maxDepth: extractOpts.maxDepth ?? cfg.maxDepth,
      maxFiles: extractOpts.maxFiles ?? cfg.maxFiles,
      existingNames,
      progressIntervalMs: extractOpts.progressIntervalMs ?? cfg.scanProgressIntervalMs,
      onProgress: (info) => {
        if (destroyed) return
        try {
          progressCb?.(info)
        } catch {
          // ignore UI progress callback errors
        }
      },
    })

    dispatchWarnings(extracted.warnings, extractOpts.onWarnings)
    let added = extracted.files.length
    if (autoQueue && extracted.files.length > 0) {
      added = addFiles(extracted.files).added
    }
    const feedback = formatScanFeedback(extracted, {
      addedCount: added,
      emptyFolderLabel: extractOpts.emptyFolderLabel || '所选文件夹',
    })
    lastExtraction = { ...extracted, added, feedback }
    if (!autoQueue) emitState()
    return lastExtraction
  }

  function triggerIntakeNotify(opts = {}) {
    return triggerIntakeNotifyHelper(
      {
        notifyIntake: cfg.notifyIntake,
        intakeNotifyEntry: cfg.intakeNotifyEntry,
        generateBatchId: cfg.generateBatchId,
        onIntakeNotified: cfg.onIntakeNotified,
      },
      opts,
    )
  }

  function uploadQueue(runOpts = {}) {
    return executeUploadQueueBatch(
      {
        cfg,
        getQueueSnapshot: () => queue.slice(),
        getResolvedMaxFileBytes,
        getResolvedUploadMode,
        ownedPresignAdapter,
        activeFileStatuses,
        activeTimers,
        activeProgressEmitters,
        isDestroyed: () => destroyed,
        incrementUploadCount: () => { activeUploadCount += 1 },
        decrementUploadCount: () => { activeUploadCount = Math.max(0, activeUploadCount - 1) },
        setProgressState: (progress, feedback) => {
          lastProgress = progress
          lastFeedback = feedback
        },
        setCompletedState: (enrichedResult) => {
          lastResult = enrichedResult
          lastFeedback = enrichedResult.feedback
        },
        emitState,
        triggerIntakeNotify,
      },
      runOpts,
    )
  }

  function uploadFiles(files, runOpts = {}) {
    return uploadQueue({ ...runOpts, files: Array.from(files || []).filter(Boolean) })
  }

  function destroy() {
    destroyed = true
    for (const emitter of activeProgressEmitters) {
      try {
        emitter.cancel()
      } catch {
        // ignore
      }
    }
    activeProgressEmitters.clear()
    for (const timer of activeTimers) {
      clearTimeout(timer)
    }
    activeTimers.clear()
    activeFileStatuses.clear()
    subscribers.clear()
  }

  return {
    getState,
    subscribe,
    getFiles,
    getExistingNames,
    getSelectionSummary,
    addFiles,
    removeFileAt,
    clearFiles,
    extractFromDataTransfer,
    extractFromFileList,
    uploadQueue,
    uploadFiles,
    triggerIntakeNotify,
    findResumableProject: (opts) => findResumableDropProject(opts),
    presignTransport: ownedPresignAdapter,
    destroy,
  }
}
