// Unified, 100% recipe-agnostic, framework-free Drop & Resumable Upload UI Kit.
// Thin public facade delegating to cohesive submodules under `./drop-upload/`.
//
// Architectural boundary:
//   1. Headless Core (ZERO DOM dependency — directly reusable in Vue/React/Nuxt/Node):
//      - createDropUploadController
//      - createPresignTransportAdapter
//      - createThrottledProgressEmitter
//      - formatUploadBatchFeedback / formatScanFeedback / formatFileBatchLabel
//      - buildFileDedupeKey / summarizeFileSelection
//   2. Mountable DOM Adapters (strictly XSS-safe: textContent / createElement only):
//      - bindDropUploadZone
//      - renderUploadFileList

import { createDropUploadController as createDropUploadControllerImpl } from './drop-upload/controller.js'
import { bindDropUploadZone as bindDropUploadZoneImpl } from './drop-upload/dropzone-binder.js'
import { formatUploadBatchFeedback as formatUploadBatchFeedbackImpl } from './drop-upload/feedback.js'
import { createPresignTransportAdapter as createPresignTransportAdapterImpl } from './drop-upload/presign-transport.js'

export {
  DEFAULT_INTAKE_NOTIFY_ENTRY,
  DEFAULT_PREVIEW_LIMIT,
  DEFAULT_PROGRESS_THROTTLE_MS,
} from './drop-upload/constants.js'
export {
  buildFileDedupeKey,
  formatFileBatchLabel,
  formatScanFeedback,
  summarizeFileSelection,
} from './drop-upload/feedback.js'
export { createThrottledProgressEmitter } from './drop-upload/progress-emitter.js'
export { renderUploadFileList } from './drop-upload/file-list-renderer.js'

export function formatUploadBatchFeedback(input, options = {}) {
  return formatUploadBatchFeedbackImpl(input, options)
}

export function createPresignTransportAdapter(options = {}) {
  return createPresignTransportAdapterImpl(options)
}

export function createDropUploadController(options = {}) {
  return createDropUploadControllerImpl(options)
}

export function bindDropUploadZone(options = {}) {
  return bindDropUploadZoneImpl(options)
}

// Re-export core upload & drop constants/helpers for single-import convenience
export {
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_FILES,
  DEFAULT_SCAN_PROGRESS_INTERVAL_MS,
  disambiguateFiles,
  extractFilesFromDataTransfer,
  extractFilesFromInputFileList,
} from '../modules/folder-drop.js'
export {
  DEFAULT_GIANT_FILE_CONCURRENCY,
  DEFAULT_GIANT_FILE_THRESHOLD_BYTES,
  DEFAULT_HASH_MAX_BYTES,
  DEFAULT_HASH_MIN_BYTES,
  DEFAULT_INSTANT_CHECK_BATCH_SIZE,
  DEFAULT_MAX_BATCH_BYTES,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_PROJECT_STORAGE_BYTES,
  DEFAULT_RESUME_WINDOW_MS,
  DEFAULT_UPLOAD_BATCH_SIZE,
  DEFAULT_UPLOAD_CONCURRENCY,
  DEFAULT_UPLOAD_MAX_RETRIES,
  DEFAULT_UPLOAD_RETRY_DELAYS_MS,
  findResumableDropProject,
  formatUploadCompletionSummary,
  formatUploadFailureSummary,
  formatUploadProgressText,
  resolveProjectUploadMeta,
  selectResumableDropProjectCandidates,
  uploadFilesInBatches,
} from '../modules/resumable-uploader.js'
