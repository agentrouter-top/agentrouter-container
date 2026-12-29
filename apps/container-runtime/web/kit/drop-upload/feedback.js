// Pure headless file selection summarization and Chinese scan/upload feedback formatters.

import {
  DEFAULT_MAX_FILE_BYTES,
  formatUploadCompletionSummary,
  formatUploadFailureSummary,
  formatUploadProgressText,
} from '../../modules/resumable-uploader.js'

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
