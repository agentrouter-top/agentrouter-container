// Shared constants, config normalization, and pure low-level utilities
// for the Drop & Resumable Upload UI Kit.

import {
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_FILES,
  DEFAULT_SCAN_PROGRESS_INTERVAL_MS,
} from '../../modules/folder-drop.js'
import {
  DEFAULT_GIANT_FILE_CONCURRENCY,
  DEFAULT_GIANT_FILE_THRESHOLD_BYTES,
  DEFAULT_HASH_MAX_BYTES,
  DEFAULT_HASH_MIN_BYTES,
  DEFAULT_INSTANT_CHECK_BATCH_SIZE,
  DEFAULT_MAX_BATCH_BYTES,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_PROJECT_STORAGE_BYTES,
  DEFAULT_UPLOAD_BATCH_SIZE,
  DEFAULT_UPLOAD_CONCURRENCY,
  DEFAULT_UPLOAD_MAX_RETRIES,
  DEFAULT_UPLOAD_RETRY_DELAYS_MS,
} from '../../modules/resumable-uploader.js'

export const DEFAULT_PROGRESS_THROTTLE_MS = 120
export const DEFAULT_PREVIEW_LIMIT = 50
export const DEFAULT_INTAKE_NOTIFY_ENTRY = 'concierge_drop'

export const VALID_INTAKE_ENTRIES = new Set(['concierge_drop', 'drop', 'workspace'])
const SAFE_BATCH_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

export function resolveNumericOption(valueOrFn, fallback) {
  const raw = typeof valueOrFn === 'function' ? valueOrFn() : valueOrFn
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

export function defaultGenerateBatchId(prefix = 'intake') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
}

export function normalizeBatchId(raw, generator = defaultGenerateBatchId) {
  const candidate = String(raw || '').trim()
  if (candidate && SAFE_BATCH_ID_RE.test(candidate)) {
    return candidate
  }
  const generated = String(
    typeof generator === 'function' ? generator() : defaultGenerateBatchId(),
  ).trim()
  if (generated && SAFE_BATCH_ID_RE.test(generated)) {
    return generated
  }
  return defaultGenerateBatchId('intake')
}

export function defaultFormatBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0)
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export function isDirectUploadNotConfiguredError(err) {
  if (!err) return false
  if (Number(err.status) === 501) return true
  const code = String(err.code || '')
  return code === 'direct_upload_not_configured' || code === 'not_implemented'
}

export function normalizeControllerConfig(options = {}) {
  return {
    uploadFile: options.uploadFile ?? null,
    instantCheck: options.instantCheck ?? null,
    presignFile: options.presignFile ?? null,
    completePresignedFile: options.completePresignedFile ?? null,
    presignTransport: options.presignTransport ?? null,
    uploadMode: options.uploadMode ?? 'stream',
    fetchImpl: options.fetchImpl,
    notifyIntake: options.notifyIntake ?? null,
    intakeNotifyEnabled: options.intakeNotifyEnabled ?? false,
    intakeNotifyEntry: options.intakeNotifyEntry ?? DEFAULT_INTAKE_NOTIFY_ENTRY,
    generateBatchId: options.generateBatchId ?? defaultGenerateBatchId,
    prefix: options.prefix ?? null,
    batchSize: options.batchSize ?? DEFAULT_UPLOAD_BATCH_SIZE,
    concurrency: options.concurrency ?? DEFAULT_UPLOAD_CONCURRENCY,
    maxBatchBytes: options.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES,
    maxFileBytes: options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
    maxProjectStorageBytes: options.maxProjectStorageBytes ?? DEFAULT_MAX_PROJECT_STORAGE_BYTES,
    giantFileThresholdBytes: options.giantFileThresholdBytes ?? DEFAULT_GIANT_FILE_THRESHOLD_BYTES,
    giantFileConcurrency: options.giantFileConcurrency ?? DEFAULT_GIANT_FILE_CONCURRENCY,
    maxRetries: options.maxRetries ?? DEFAULT_UPLOAD_MAX_RETRIES,
    retryDelaysMs: options.retryDelaysMs ?? DEFAULT_UPLOAD_RETRY_DELAYS_MS,
    sleepFn: options.sleepFn,
    hashMinBytes: options.hashMinBytes ?? DEFAULT_HASH_MIN_BYTES,
    hashMaxBytes: options.hashMaxBytes ?? DEFAULT_HASH_MAX_BYTES,
    instantCheckBatchSize: options.instantCheckBatchSize ?? DEFAULT_INSTANT_CHECK_BATCH_SIZE,
    cryptoSubtle: options.cryptoSubtle,
    progressThrottleMs: options.progressThrottleMs ?? DEFAULT_PROGRESS_THROTTLE_MS,
    fileStatusThrottleMs: options.fileStatusThrottleMs ?? 0,
    maxDepth: options.maxDepth ?? DEFAULT_MAX_DEPTH,
    maxFiles: options.maxFiles ?? DEFAULT_MAX_FILES,
    scanProgressIntervalMs: options.scanProgressIntervalMs ?? DEFAULT_SCAN_PROGRESS_INTERVAL_MS,
    nowFn: options.nowFn ?? (() => Date.now()),
    onStateChange: options.onStateChange ?? null,
    onScanProgress: options.onScanProgress ?? null,
    onProgress: options.onProgress ?? null,
    onFileStatus: options.onFileStatus ?? null,
    onWarnings: options.onWarnings ?? null,
    onComplete: options.onComplete ?? null,
    onIntakeNotified: options.onIntakeNotified ?? null,
    onPresignFallback: options.onPresignFallback ?? null,
  }
}
