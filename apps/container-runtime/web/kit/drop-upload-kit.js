// Unified, 100% recipe-agnostic, framework-free Drop & Resumable Upload UI Kit.
// Built on top of ../modules/resumable-uploader.js and ../modules/folder-drop.js.
//
// Architectural boundary:
//   1. Headless Core (ZERO DOM dependency — directly reusable in Vue/React/Nuxt/Node):
//      - createDropUploadController
//      - createPresignTransportAdapter
//      - formatUploadBatchFeedback / formatScanFeedback / formatFileBatchLabel
//      - buildFileDedupeKey / summarizeFileSelection
//   2. Mountable DOM Adapters (strictly XSS-safe: textContent / createElement only, zero raw HTML injection):
//      - bindDropUploadZone
//      - renderUploadFileList

import {
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_FILES,
  DEFAULT_SCAN_PROGRESS_INTERVAL_MS,
  disambiguateFiles,
  extractFilesFromDataTransfer,
  extractFilesFromInputFileList,
} from '../modules/folder-drop.js'
import {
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

export const DEFAULT_PROGRESS_THROTTLE_MS = 120
export const DEFAULT_PREVIEW_LIMIT = 50
export const DEFAULT_INTAKE_NOTIFY_ENTRY = 'concierge_drop'

const VALID_INTAKE_ENTRIES = new Set(['concierge_drop', 'drop', 'workspace'])
const SAFE_BATCH_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

function resolveNumericOption(valueOrFn, fallback) {
  const raw = typeof valueOrFn === 'function' ? valueOrFn() : valueOrFn
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

function defaultGenerateBatchId(prefix = 'intake') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
}

function normalizeBatchId(raw, generator = defaultGenerateBatchId) {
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

function defaultFormatBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0)
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function isDirectUploadNotConfiguredError(err) {
  if (!err) return false
  if (Number(err.status) === 501) return true
  const code = String(err.code || '')
  return code === 'direct_upload_not_configured' || code === 'not_implemented'
}

export function buildFileDedupeKey(file) {
  if (!file) return ''
  const identity =
    file.displayPath || file.relativePath || file.originalName || file.uploadName || file.name || ''
  const size = Math.max(0, Number(file.size) || 0)
  const lastModified = Number.isFinite(Number(file.lastModified)) ? Number(file.lastModified) : 0
  return `${identity}\0${size}\0${lastModified}`
}

export function formatFileBatchLabel(names = []) {
  const clean = Array.from(names || []).filter(Boolean)
  if (clean.length === 0) return ''
  if (clean.length === 1) return String(clean[0])
  return `${clean[0]} 等 ${clean.length} 个文件`
}

export function summarizeFileSelection(files, { maxProjectStorageBytes = 0 } = {}) {
  const list = Array.from(files || []).filter(Boolean)
  let totalBytes = 0
  const folderSet = new Set()

  for (const f of list) {
    totalBytes += Math.max(0, Number(f.size ?? f.bytes ?? 0) || 0)
    const p = f.displayPath || f.relativePath || f.uploadRelativePath || ''
    const slashIdx = p.lastIndexOf('/')
    if (slashIdx > 0) {
      folderSet.add(p.slice(0, slashIdx))
    }
  }

  const quotaLimit = Math.max(0, Number(maxProjectStorageBytes) || 0)
  const overProjectQuota = quotaLimit > 0 && totalBytes > quotaLimit

  return {
    count: list.length,
    totalBytes,
    folderCount: folderSet.size,
    folders: Array.from(folderSet),
    maxProjectStorageBytes: quotaLimit,
    overProjectQuota,
  }
}

export function formatScanFeedback(extracted, { addedCount = null, emptyFolderLabel = '所选文件夹' } = {}) {
  if (!extracted) {
    return { tone: 'info', text: '', warnings: [], hasFiles: false }
  }
  const warnings = Array.isArray(extracted.warnings) ? extracted.warnings.filter(Boolean) : []
  const files = Array.isArray(extracted.files) ? extracted.files : []
  const skippedJunk = Math.max(0, Number(extracted.skippedJunkCount) || 0)
  const folderCount = Math.max(0, Number(extracted.folderCount) || 0)

  if (files.length === 0) {
    if (skippedJunk > 0) {
      return {
        tone: 'warn',
        text: '文件夹中仅包含系统临时文件，未发现可上传资料',
        warnings,
        hasFiles: false,
      }
    }
    if (folderCount > 0) {
      return {
        tone: 'warn',
        text: `${emptyFolderLabel}为空，未发现可上传资料`,
        warnings,
        hasFiles: false,
      }
    }
    if (warnings.length > 0) {
      return {
        tone: 'warn',
        text: warnings[0],
        warnings,
        hasFiles: false,
      }
    }
    return { tone: 'info', text: '', warnings, hasFiles: false }
  }

  const count = addedCount !== null && addedCount !== undefined ? Number(addedCount) : files.length
  if (folderCount > 0 || skippedJunk > 0) {
    const skippedNote =
      skippedJunk > 0 ? `（已自动忽略 ${skippedJunk} 个系统临时文件）` : ''
    return {
      tone: 'ok',
      text: `已读取 ${count} 份资料${skippedNote}`,
      warnings,
      hasFiles: true,
    }
  }

  return { tone: 'ok', text: '', warnings, hasFiles: true }
}

/**
 * Formats either an in-flight upload progress event or a final upload batch result into a
 * consistent Chinese user-facing feedback descriptor.
 */
export function formatUploadBatchFeedback(
  input,
  {
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    resumed = false,
    allSuccessDefault = null,
    targetSuffix = '',
    targetLabel = '',
    batchLabel = '',
  } = {},
) {
  const effectiveSuffix = targetSuffix || (targetLabel ? ` 到「${targetLabel}」` : '')

  if (!input) {
    return {
      kind: 'idle',
      tone: 'info',
      text: '',
      summary: '',
      hasErrors: false,
      allFailed: false,
      hasInstant: false,
      uploadedCount: 0,
      failedCount: 0,
      skippedExistingCount: 0,
      instantDedupedCount: 0,
      uploadedNewCount: 0,
      total: 0,
      totalBytes: 0,
    }
  }

  const isProgressSnapshot =
    typeof input === 'object' &&
    'phase' in input &&
    !Array.isArray(input.uploaded)

  if (isProgressSnapshot) {
    const skippedExistingCount = Math.max(0, Number(input.skippedExistingCount) || 0)
    const instantDedupedCount = Math.max(0, Number(input.instantDedupedCount) || 0)
    const uploadedNewCount = Math.max(0, Number(input.uploadedNewCount) || 0)
    const uploadedCount = Math.max(0, Number(input.uploadedCount ?? input.uploaded) || 0)
    const failedCount = Math.max(0, Number(input.failedCount ?? input.failed) || 0)
    const total = Math.max(0, Number(input.total) || 0)
    const text = formatUploadProgressText(input, { targetSuffix: effectiveSuffix })

    return {
      kind: 'progress',
      tone: 'uploading',
      text,
      summary: text,
      phase: input.phase || 'uploading',
      percent: Number.isFinite(input.percent)
        ? input.percent
        : total > 0
          ? Math.min(100, Math.round((Number(input.completed || 0) / total) * 100))
          : 100,
      hasErrors: failedCount > 0,
      allFailed: false,
      hasInstant: skippedExistingCount > 0 || instantDedupedCount > 0,
      uploadedCount,
      failedCount,
      skippedExistingCount,
      instantDedupedCount,
      uploadedNewCount,
      total,
      totalBytes: 0,
    }
  }

  const uploaded = Array.isArray(input.uploaded) ? input.uploaded : []
  const errors = Array.isArray(input.errors) ? input.errors : []
  const skippedExistingCount = Math.max(0, Number(input.skippedExistingCount) || 0)
  const instantDedupedCount = Math.max(0, Number(input.instantDedupedCount) || 0)
  const uploadedNewCount = Math.max(
    0,
    Number(
      input.uploadedNewCount ??
        Math.max(0, uploaded.length - skippedExistingCount - instantDedupedCount),
    ) || 0,
  )
  const total = Math.max(uploaded.length + errors.length, Number(input.total) || 0)
  const totalBytes = uploaded.reduce(
    (sum, item) => sum + Math.max(0, Number(item?.bytes ?? item?.size ?? 0) || 0),
    0,
  )
  const hasErrors = errors.length > 0
  const allFailed = hasErrors && uploaded.length === 0
  const hasInstant = skippedExistingCount > 0 || instantDedupedCount > 0

  let text = ''
  if (hasErrors) {
    text = formatUploadCompletionSummary(input, { maxFileBytes, resumed })
  } else if (hasInstant) {
    text = formatUploadCompletionSummary(input, { maxFileBytes, resumed })
  } else if (allSuccessDefault) {
    text = allSuccessDefault
  } else if (targetLabel && batchLabel) {
    text = `已放入「${targetLabel}」：${batchLabel}`
  } else {
    text = formatUploadCompletionSummary(input, { maxFileBytes, resumed })
  }

  const summary = hasErrors
    ? input.summary || formatUploadFailureSummary(uploaded, errors, maxFileBytes)
    : text

  return {
    kind: 'result',
    tone: hasErrors ? 'warn' : 'ok',
    text,
    summary,
    hasErrors,
    allFailed,
    hasInstant,
    uploadedCount: uploaded.length,
    failedCount: errors.length,
    skippedExistingCount,
    instantDedupedCount,
    uploadedNewCount,
    total,
    totalBytes,
  }
}

/**
 * Creates a throttled progress dispatcher that coalesces high-frequency progress updates
 * while immediately emitting phase transitions (checking -> hashing -> uploading -> done)
 * and 100% completion frames.
 */
export function createThrottledProgressEmitter(
  callback,
  { intervalMs = DEFAULT_PROGRESS_THROTTLE_MS, nowFn = () => Date.now() } = {},
) {
  if (typeof callback !== 'function') {
    return { emit() {}, flush() {}, cancel() {} }
  }
  const safeInterval = Math.max(0, Number(intervalMs) || 0)
  let lastEmitAt = 0
  let lastPhase = null
  let pendingArgs = null
  let timer = null

  const invoke = (args) => {
    lastEmitAt = nowFn()
    lastPhase = args[0]?.phase ?? null
    pendingArgs = null
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    callback(...args)
  }

  return {
    emit(...args) {
      const progress = args[0]
      const phase = progress?.phase ?? null
      const isComplete =
        progress &&
        Number(progress.total) > 0 &&
        Number(progress.completed) >= Number(progress.total)
      const now = nowFn()
      const phaseChanged = lastPhase !== null && phase !== lastPhase

      if (
        safeInterval === 0 ||
        lastEmitAt === 0 ||
        phaseChanged ||
        isComplete ||
        now - lastEmitAt >= safeInterval
      ) {
        invoke(args)
        return
      }

      pendingArgs = args
      if (!timer) {
        const waitMs = Math.max(1, safeInterval - (now - lastEmitAt))
        timer = setTimeout(() => {
          timer = null
          if (pendingArgs) {
            invoke(pendingArgs)
          }
        }, waitMs)
      }
    },
    flush() {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      if (pendingArgs) {
        invoke(pendingArgs)
      }
    },
    cancel() {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      pendingArgs = null
    },
  }
}

/**
 * Optional Presigned Direct Upload transport adapter (S3 / COS / OSS / R2).
 * Flow: POST /files/presign -> direct PUT to object storage -> POST /files/presign/complete.
 * Gracefully falls back to streaming upload when the backend returns 501 (STORAGE_PROVIDER=local).
 */
export function createPresignTransportAdapter({
  presignFile,
  completePresignedFile,
  fallbackUploadFile = null,
  fetchImpl = undefined,
  fallbackOnNotConfigured = true,
  onFallback = null,
} = {}) {
  let directUploadUnavailable = false

  return {
    isDirectUploadUnavailable() {
      return directUploadUnavailable
    },
    resetAvailability() {
      directUploadUnavailable = false
    },
    async uploadFile(projectId, file, prefix = null, options = {}) {
      if (
        (directUploadUnavailable ||
          typeof presignFile !== 'function' ||
          typeof completePresignedFile !== 'function') &&
        typeof fallbackUploadFile === 'function'
      ) {
        return fallbackUploadFile(projectId, file, prefix, options)
      }

      let presigned
      try {
        presigned = await presignFile(projectId, file, prefix, options)
      } catch (err) {
        if (
          fallbackOnNotConfigured &&
          isDirectUploadNotConfiguredError(err) &&
          typeof fallbackUploadFile === 'function'
        ) {
          directUploadUnavailable = true
          try {
            onFallback?.(err, file)
          } catch {
            // ignore observer errors
          }
          return fallbackUploadFile(projectId, file, prefix, options)
        }
        throw err
      }

      const fetchFn = fetchImpl || globalThis.fetch
      if (typeof fetchFn !== 'function') {
        throw new Error('当前环境不支持直传请求 (fetch unavailable)')
      }

      const putHeaders = { ...(presigned.headers || {}) }
      const putRes = await fetchFn(presigned.uploadUrl, {
        method: presigned.method || 'PUT',
        headers: putHeaders,
        body: file,
        ...(options.signal ? { signal: options.signal } : {}),
      })
      if (!putRes.ok) {
        const putErr = new Error(`对象存储直传失败 (${putRes.status})`)
        putErr.status = putRes.status
        putErr.code = 'direct_upload_put_failed'
        throw putErr
      }

      return completePresignedFile(
        projectId,
        {
          uploadToken: presigned.uploadToken,
          ...(options.sha256 ? { sha256: options.sha256 } : {}),
        },
        options.signal ? { signal: options.signal } : {},
      )
    },
  }
}

/**
 * Headless, framework-free upload & dropqueue controller.
 * Manages selection queue, deduplication, recursive folder extraction, adaptive 4-concurrent
 * streaming / optional presign direct upload, two-pass instant resume & SHA-256 dedup,
 * throttled Chinese progress feedback, and non-blocking customer intake notification.
 */
export function createDropUploadController(options = {}) {
  const {
    uploadFile = null,
    instantCheck = null,
    presignFile = null,
    completePresignedFile = null,
    presignTransport = null,
    uploadMode = 'stream',
    fetchImpl = undefined,
    notifyIntake = null,
    intakeNotifyEnabled = false,
    intakeNotifyEntry = DEFAULT_INTAKE_NOTIFY_ENTRY,
    generateBatchId = defaultGenerateBatchId,
    prefix = null,
    batchSize = DEFAULT_UPLOAD_BATCH_SIZE,
    concurrency = DEFAULT_UPLOAD_CONCURRENCY,
    maxBatchBytes = DEFAULT_MAX_BATCH_BYTES,
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    maxProjectStorageBytes = DEFAULT_MAX_PROJECT_STORAGE_BYTES,
    giantFileThresholdBytes = DEFAULT_GIANT_FILE_THRESHOLD_BYTES,
    giantFileConcurrency = DEFAULT_GIANT_FILE_CONCURRENCY,
    maxRetries = DEFAULT_UPLOAD_MAX_RETRIES,
    retryDelaysMs = DEFAULT_UPLOAD_RETRY_DELAYS_MS,
    sleepFn = undefined,
    hashMinBytes = DEFAULT_HASH_MIN_BYTES,
    hashMaxBytes = DEFAULT_HASH_MAX_BYTES,
    instantCheckBatchSize = DEFAULT_INSTANT_CHECK_BATCH_SIZE,
    cryptoSubtle = undefined,
    progressThrottleMs = DEFAULT_PROGRESS_THROTTLE_MS,
    fileStatusThrottleMs = 0,
    maxDepth = DEFAULT_MAX_DEPTH,
    maxFiles = DEFAULT_MAX_FILES,
    scanProgressIntervalMs = DEFAULT_SCAN_PROGRESS_INTERVAL_MS,
    nowFn = () => Date.now(),
    onStateChange = null,
    onScanProgress = null,
    onProgress = null,
    onFileStatus = null,
    onWarnings = null,
    onComplete = null,
    onIntakeNotified = null,
    onPresignFallback = null,
  } = options

  let queue = []
  let activeScanCount = 0
  let activeUploadCount = 0
  let lastProgress = null
  let lastFeedback = null
  let lastResult = null
  let lastExtraction = null
  const activeFileStatuses = new Map()
  const activeTimers = new Set()
  const subscribers = new Set()
  if (typeof onStateChange === 'function') {
    subscribers.add(onStateChange)
  }

  const ownedPresignAdapter =
    presignTransport ||
    (typeof presignFile === 'function' && typeof completePresignedFile === 'function'
      ? createPresignTransportAdapter({
          presignFile,
          completePresignedFile,
          fallbackUploadFile: uploadFile,
          fetchImpl,
          onFallback: onPresignFallback,
        })
      : null)

  function getResolvedMaxFileBytes(override) {
    if (override !== undefined && override !== null) {
      return resolveNumericOption(override, DEFAULT_MAX_FILE_BYTES)
    }
    return resolveNumericOption(maxFileBytes, DEFAULT_MAX_FILE_BYTES)
  }

  function getResolvedMaxStorageBytes(override) {
    if (override !== undefined && override !== null) {
      return resolveNumericOption(override, DEFAULT_MAX_PROJECT_STORAGE_BYTES)
    }
    return resolveNumericOption(maxProjectStorageBytes, DEFAULT_MAX_PROJECT_STORAGE_BYTES)
  }

  function getResolvedUploadMode(override) {
    const raw = override !== undefined ? override : uploadMode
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
    if (subscribers.size === 0) return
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
    if (typeof listener !== 'function') return () => {}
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
    if (!Array.isArray(warnings) || warnings.length === 0) return
    const cb = typeof overrideCb === 'function' ? overrideCb : onWarnings
    try {
      cb?.(warnings)
    } catch {
      // ignore warning handler errors
    }
  }

  /**
   * Synchronously captures DataTransfer entries/files before any await, then walks nested
   * folders asynchronously, filters junk files, disambiguates duplicate basenames, and
   * optionally appends them to the staged queue.
   */
  function extractFromDataTransfer(dataTransfer, extractOpts = {}) {
    const autoQueue = extractOpts.autoQueue !== false
    const existingNames = Array.isArray(extractOpts.existingNames)
      ? extractOpts.existingNames
      : autoQueue
        ? getExistingNames()
        : []
    const progressCb = extractOpts.onScanProgress || extractOpts.onProgress || onScanProgress

    // CRITICAL: Must call extractFilesFromDataTransfer synchronously before any await
    // so DataTransfer items/entries are snapshotted before the browser clears the event.
    const extractionPromise = extractFilesFromDataTransfer(dataTransfer, {
      maxDepth: extractOpts.maxDepth ?? maxDepth,
      maxFiles: extractOpts.maxFiles ?? maxFiles,
      existingNames,
      progressIntervalMs: extractOpts.progressIntervalMs ?? scanProgressIntervalMs,
      onProgress: (info) => {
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
    const progressCb = extractOpts.onScanProgress || extractOpts.onProgress || onScanProgress

    const extracted = extractFilesFromInputFileList(fileList, {
      maxDepth: extractOpts.maxDepth ?? maxDepth,
      maxFiles: extractOpts.maxFiles ?? maxFiles,
      existingNames,
      progressIntervalMs: extractOpts.progressIntervalMs ?? scanProgressIntervalMs,
      onProgress: (info) => {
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

  /**
   * Non-blocking, error-swallowing customer intake notification trigger.
   * Never throws or blocks upload completion even if the endpoint returns 429 / 503 / network error.
   */
  function triggerIntakeNotify({
    projectId,
    batchId,
    fileCount = 0,
    totalBytes = 0,
    entry = intakeNotifyEntry,
  } = {}) {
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

  function resolveEffectiveUploadFn(projectId, effectivePrefix, runOpts = {}) {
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

  async function uploadQueue(runOpts = {}) {
    const projectId = runOpts.projectId ?? null
    const inputFiles = Array.isArray(runOpts.files) ? runOpts.files.filter(Boolean) : queue.slice()
    const effectivePrefix = runOpts.prefix !== undefined ? runOpts.prefix : prefix
    const effectiveMaxFileBytes = getResolvedMaxFileBytes(runOpts.maxFileBytes)
    const batchId = normalizeBatchId(runOpts.batchId, generateBatchId)
    const resumed = Boolean(runOpts.resumed)
    const targetSuffix = runOpts.targetSuffix || ''
    const targetLabel = runOpts.targetLabel || ''
    const allSuccessDefault = runOpts.allSuccessDefault ?? null
    const batchLabel =
      runOpts.batchLabel ||
      formatFileBatchLabel(inputFiles.map((f) => f?.uploadName || f?.name))

    const progressCallback = (progress, feedback) => {
      lastProgress = progress
      lastFeedback = feedback
      runOpts.onProgress?.(progress, feedback)
      onProgress?.(progress, feedback)
      emitState()
    }

    const throttledProgress = createThrottledProgressEmitter(progressCallback, {
      intervalMs:
        runOpts.progressThrottleMs !== undefined
          ? runOpts.progressThrottleMs
          : progressThrottleMs,
      nowFn,
    })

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
      lastBatchStatusEmitAt = nowFn()
      const snapshot = Array.from(batchStatuses.values())
      statusCb?.(snapshot)
      emitState()
    }

    const scheduleFileStatusBatch = (statusCb) => {
      const interval = Math.max(
        0,
        Number(
          runOpts.fileStatusThrottleMs !== undefined
            ? runOpts.fileStatusThrottleMs
            : fileStatusThrottleMs,
        ) || 0,
      )
      if (interval === 0) {
        flushFileStatusBatch(statusCb)
        return
      }
      const now = nowFn()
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
          : typeof instantCheck === 'function' && projectId
            ? (items) => instantCheck(projectId, items)
            : null

    const uploadOneFn = resolveEffectiveUploadFn(projectId, effectivePrefix, runOpts)

    activeUploadCount += 1
    emitState()

    try {
      const result = await uploadFilesInBatches(inputFiles, uploadOneFn, {
        batchSize: runOpts.batchSize ?? batchSize,
        concurrency: runOpts.concurrency ?? concurrency,
        maxBatchBytes: runOpts.maxBatchBytes ?? maxBatchBytes,
        maxFileBytes: effectiveMaxFileBytes,
        giantFileThresholdBytes: runOpts.giantFileThresholdBytes ?? giantFileThresholdBytes,
        giantFileConcurrency: runOpts.giantFileConcurrency ?? giantFileConcurrency,
        maxRetries: runOpts.maxRetries ?? maxRetries,
        retryDelaysMs: runOpts.retryDelaysMs ?? retryDelaysMs,
        ...(sleepFn ? { sleepFn } : {}),
        ...(runOpts.sleepFn ? { sleepFn: runOpts.sleepFn } : {}),
        generateLocalId:
          runOpts.generateLocalId || (() => normalizeBatchId('', () => defaultGenerateBatchId('up'))),
        resolveFileMetaFn: (file) => resolveProjectUploadMeta(file, effectivePrefix),
        instantCheckFn: effectiveInstantCheck,
        instantCheckBatchSize: runOpts.instantCheckBatchSize ?? instantCheckBatchSize,
        hashMinBytes: runOpts.hashMinBytes ?? hashMinBytes,
        hashMaxBytes: runOpts.hashMaxBytes ?? hashMaxBytes,
        cryptoSubtle: runOpts.cryptoSubtle !== undefined ? runOpts.cryptoSubtle : cryptoSubtle,
        onFileStatus: (evt) => {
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
          onFileStatus?.(evt)
          if (runOpts.onFileStatusesChange) {
            scheduleFileStatusBatch(runOpts.onFileStatusesChange)
          }
        },
        onProgress: (progress) => {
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
        runOpts.notifyIntake !== undefined ? runOpts.notifyIntake : intakeNotifyEnabled
      const shouldNotify =
        typeof shouldNotifySetting === 'function'
          ? Boolean(shouldNotifySetting({ projectId, result, feedback, batchId }))
          : Boolean(shouldNotifySetting)

      let intakeNotifyPromise = null
      if (
        shouldNotify &&
        projectId &&
        typeof notifyIntake === 'function' &&
        (result.uploaded.length > 0 || runOpts.notifyWhenEmpty === true)
      ) {
        intakeNotifyPromise = triggerIntakeNotify({
          projectId,
          batchId,
          fileCount: result.uploaded.length,
          totalBytes: fallbackInputBytes,
          entry: runOpts.intakeEntry || intakeNotifyEntry,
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

      lastResult = enrichedResult
      lastFeedback = enrichedResult.feedback
      runOpts.onComplete?.(enrichedResult)
      onComplete?.(enrichedResult)
      return enrichedResult
    } finally {
      throttledProgress.cancel()
      clearBatchStatusTimer()
      for (const localId of batchStatuses.keys()) {
        activeFileStatuses.delete(localId)
      }
      activeUploadCount = Math.max(0, activeUploadCount - 1)
      emitState()
    }
  }

  function uploadFiles(files, runOpts = {}) {
    return uploadQueue({ ...runOpts, files: Array.from(files || []).filter(Boolean) })
  }

  function destroy() {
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

/**
 * Mountable DOM Dropzone Binder.
 * Connects a dropzone element, optional page-level drop shield, file/folder `<input>` pickers,
 * and picker buttons to a headless `createDropUploadController` instance.
 * Returns `{ destroy(), openFilePicker(), openFolderPicker() }` with full listener cleanup.
 */
export function bindDropUploadZone({
  controller,
  dropZoneEl = null,
  pageDropEl = null,
  fileInputEl = null,
  folderInputEl = null,
  pickFileBtnEl = null,
  pickFolderBtnEl = null,
  dragOverClass = 'is-drag-over',
  isEnabled = () => true,
  autoQueue = true,
  emptyFolderLabel = '所选文件夹',
  onScanStart = null,
  onScanProgress = null,
  onFilesExtracted = null,
  onDropError = null,
  onScanEnd = null,
} = {}) {
  if (!controller) {
    throw new Error('bindDropUploadZone requires a controller instance')
  }

  const cleanups = []
  const addListener = (target, type, handler) => {
    if (!target || typeof target.addEventListener !== 'function') return
    target.addEventListener(type, handler)
    cleanups.push(() => {
      try {
        target.removeEventListener(type, handler)
      } catch {
        // ignore
      }
    })
  }

  const hasDraggedFiles = (evt) => {
    const types = evt?.dataTransfer?.types
    if (!types) return false
    return Array.from(types).includes('Files')
  }

  const handleDataTransfer = (dataTransfer) => {
    if (!isEnabled()) return
    // Synchronously snapshot DataTransfer inside extractFromDataTransfer BEFORE any await
    const extractionPromise = controller.extractFromDataTransfer(dataTransfer, {
      autoQueue,
      emptyFolderLabel,
      onScanProgress,
    })
    try {
      onScanStart?.()
    } catch {
      // ignore
    }
    void extractionPromise
      .then((extracted) => {
        onFilesExtracted?.(extracted)
      })
      .catch((err) => {
        onDropError?.(err)
      })
      .finally(() => {
        onScanEnd?.()
      })
  }

  const openFilePicker = () => {
    if (!isEnabled()) return
    fileInputEl?.click?.()
  }

  const openFolderPicker = () => {
    if (!isEnabled()) return
    folderInputEl?.click?.()
  }

  if (pickFileBtnEl) {
    addListener(pickFileBtnEl, 'click', (e) => {
      e.stopPropagation?.()
      openFilePicker()
    })
  }

  if (pickFolderBtnEl) {
    addListener(pickFolderBtnEl, 'click', (e) => {
      e.stopPropagation?.()
      openFolderPicker()
    })
  }

  if (dropZoneEl) {
    addListener(dropZoneEl, 'click', (e) => {
      if (e.target?.closest?.('button')) return
      openFilePicker()
    })
    addListener(dropZoneEl, 'keydown', (e) => {
      if (e.target?.closest?.('button')) return
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault?.()
        openFilePicker()
      }
    })
    addListener(dropZoneEl, 'dragenter', (e) => {
      if (!isEnabled() || !hasDraggedFiles(e)) return
      e.preventDefault?.()
      dropZoneEl.classList?.add?.(dragOverClass)
    })
    addListener(dropZoneEl, 'dragover', (e) => {
      if (!isEnabled() || !hasDraggedFiles(e)) return
      e.preventDefault?.()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
      dropZoneEl.classList?.add?.(dragOverClass)
    })
    addListener(dropZoneEl, 'dragleave', (e) => {
      if (!dropZoneEl.contains?.(e.relatedTarget)) {
        dropZoneEl.classList?.remove?.(dragOverClass)
      }
    })
    addListener(dropZoneEl, 'drop', (e) => {
      dropZoneEl.classList?.remove?.(dragOverClass)
      if (!isEnabled()) return
      e.preventDefault?.()
      e.stopPropagation?.()
      handleDataTransfer(e.dataTransfer)
    })
  }

  if (pageDropEl && pageDropEl !== dropZoneEl) {
    addListener(pageDropEl, 'dragover', (e) => {
      if (!isEnabled() || !hasDraggedFiles(e)) return
      e.preventDefault?.()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
      dropZoneEl?.classList?.add?.(dragOverClass)
    })
    addListener(pageDropEl, 'dragleave', (e) => {
      if (!pageDropEl.contains?.(e.relatedTarget)) {
        dropZoneEl?.classList?.remove?.(dragOverClass)
      }
    })
    addListener(pageDropEl, 'drop', (e) => {
      if (!isEnabled() || !hasDraggedFiles(e)) return
      dropZoneEl?.classList?.remove?.(dragOverClass)
      e.preventDefault?.()
      e.stopPropagation?.()
      handleDataTransfer(e.dataTransfer)
    })
  }

  const handleInputChange = (e) => {
    if (!isEnabled()) return
    const extracted = controller.extractFromFileList(e.target?.files, {
      autoQueue,
      emptyFolderLabel,
      onScanProgress,
    })
    if (e.target) e.target.value = ''
    onFilesExtracted?.(extracted)
  }

  if (fileInputEl) {
    addListener(fileInputEl, 'change', handleInputChange)
  }
  if (folderInputEl) {
    addListener(folderInputEl, 'change', handleInputChange)
  }

  return {
    openFilePicker,
    openFolderPicker,
    destroy() {
      while (cleanups.length > 0) {
        cleanups.pop()()
      }
    },
  }
}

/**
 * XSS-safe DOM renderer for a staged file selection queue with quota warning and
 * expand/collapse pagination (strictly textContent / createElement, zero raw HTML injection).
 */
export function renderUploadFileList(
  listEl,
  {
    files = [],
    maxProjectStorageBytes = 0,
    previewLimit = DEFAULT_PREVIEW_LIMIT,
    expanded = false,
    formatBytes = defaultFormatBytes,
    onRemove = null,
    onClear = null,
    onToggleExpand = null,
    toggleButtonId = 'btn-drop-intake-toggle-list',
    classNames = {},
  } = {},
) {
  if (!listEl) return { expanded: false, summary: summarizeFileSelection([], { maxProjectStorageBytes }) }

  const cls = {
    hidden: 'hidden',
    head: 'drop-intake-list-head',
    clearBtn: 'link-btn',
    quotaWarn: 'drop-intake-quota-warn',
    row: 'drop-intake-file-row',
    info: 'drop-intake-file-info',
    name: 'drop-intake-file-name',
    path: 'drop-intake-file-path',
    size: 'drop-intake-file-size',
    removeBtn: 'drop-intake-file-remove',
    expandBtn: 'drop-intake-expand-btn',
    ...classNames,
  }

  const list = Array.from(files || []).filter(Boolean)
  const summary = summarizeFileSelection(list, { maxProjectStorageBytes })

  listEl.replaceChildren()
  if (list.length === 0) {
    listEl.classList.add(cls.hidden)
    return { expanded: false, summary }
  }

  listEl.classList.remove(cls.hidden)
  const isExpanded = list.length > previewLimit ? Boolean(expanded) : false

  const head = document.createElement('div')
  head.className = cls.head

  const summarySpan = document.createElement('span')
  const folderPart = summary.folderCount > 0 ? `（${summary.folderCount} 个文件夹）` : ''
  const quotaPart =
    summary.maxProjectStorageBytes > 0
      ? ` / ${formatBytes(summary.maxProjectStorageBytes)} 额度`
      : ''
  summarySpan.textContent = `已选 ${summary.count} 份资料${folderPart} · 共 ${formatBytes(summary.totalBytes)}${quotaPart}`

  const clearBtn = document.createElement('button')
  clearBtn.type = 'button'
  clearBtn.className = cls.clearBtn
  clearBtn.textContent = '清空'
  clearBtn.addEventListener('click', () => {
    onClear?.()
  })
  head.append(summarySpan, clearBtn)
  listEl.appendChild(head)

  if (summary.overProjectQuota) {
    const warnEl = document.createElement('div')
    warnEl.className = cls.quotaWarn
    warnEl.textContent = `当前已选资料总大小（${formatBytes(summary.totalBytes)}）超过单项目 ${formatBytes(summary.maxProjectStorageBytes)} 额度，请移除部分大文件后再提交`
    listEl.appendChild(warnEl)
  }

  const visibleCount = isExpanded ? list.length : Math.min(list.length, previewLimit)
  const frag =
    typeof document.createDocumentFragment === 'function'
      ? document.createDocumentFragment()
      : null
  const rowTarget = frag || listEl

  for (let idx = 0; idx < visibleCount; idx += 1) {
    const f = list[idx]
    const displayName = String(f.uploadName || f.name || '未命名文件')
    const displayPath = String(f.displayPath || f.relativePath || '')
    const folderPrefix = displayPath.includes('/')
      ? displayPath.slice(0, displayPath.lastIndexOf('/'))
      : ''

    const row = document.createElement('div')
    row.className = cls.row

    const info = document.createElement('div')
    info.className = cls.info

    const nameEl = document.createElement('span')
    nameEl.className = cls.name
    nameEl.textContent = displayName
    if (displayPath) nameEl.title = displayPath
    info.appendChild(nameEl)

    if (folderPrefix) {
      const pathEl = document.createElement('span')
      pathEl.className = cls.path
      pathEl.textContent = folderPrefix
      pathEl.title = displayPath
      info.appendChild(pathEl)
    }

    const sizeEl = document.createElement('span')
    sizeEl.className = cls.size
    sizeEl.textContent = formatBytes(f.size)
    info.appendChild(sizeEl)

    const rmBtn = document.createElement('button')
    rmBtn.type = 'button'
    rmBtn.className = cls.removeBtn
    rmBtn.setAttribute('aria-label', `移除 ${displayName}`)
    rmBtn.title = `移除 ${displayName}`
    rmBtn.textContent = '×'
    rmBtn.addEventListener('click', () => {
      onRemove?.(idx, f)
    })

    row.append(info, rmBtn)
    rowTarget.appendChild(row)
  }

  if (frag) {
    listEl.appendChild(frag)
  }

  if (list.length > previewLimit) {
    const remaining = list.length - previewLimit
    const toggleBtn = document.createElement('button')
    toggleBtn.type = 'button'
    if (toggleButtonId) toggleBtn.id = toggleButtonId
    toggleBtn.className = cls.expandBtn
    toggleBtn.textContent = isExpanded ? '收起列表' : `展开查看其余 ${remaining} 份`
    toggleBtn.addEventListener('click', () => {
      onToggleExpand?.(!isExpanded)
    })
    listEl.appendChild(toggleBtn)
  }

  return { expanded: isExpanded, summary }
}

// Re-export core upload & drop constants/helpers for single-import convenience
export {
  DEFAULT_GIANT_FILE_CONCURRENCY,
  DEFAULT_GIANT_FILE_THRESHOLD_BYTES,
  DEFAULT_HASH_MAX_BYTES,
  DEFAULT_HASH_MIN_BYTES,
  DEFAULT_INSTANT_CHECK_BATCH_SIZE,
  DEFAULT_MAX_BATCH_BYTES,
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_FILES,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_PROJECT_STORAGE_BYTES,
  DEFAULT_RESUME_WINDOW_MS,
  DEFAULT_SCAN_PROGRESS_INTERVAL_MS,
  DEFAULT_UPLOAD_BATCH_SIZE,
  DEFAULT_UPLOAD_CONCURRENCY,
  DEFAULT_UPLOAD_MAX_RETRIES,
  DEFAULT_UPLOAD_RETRY_DELAYS_MS,
  disambiguateFiles,
  extractFilesFromDataTransfer,
  extractFilesFromInputFileList,
  findResumableDropProject,
  formatUploadCompletionSummary,
  formatUploadFailureSummary,
  formatUploadProgressText,
  resolveProjectUploadMeta,
  selectResumableDropProjectCandidates,
  uploadFilesInBatches,
}
