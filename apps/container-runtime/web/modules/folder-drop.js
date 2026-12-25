// Reusable recursive Folder Drag-and-Drop, <input webkitdirectory>, junk-file filtering,
// duplicate-basename disambiguation, and chunked batch upload helper.
// Works identically in modern browsers (Chrome/Edge/Safari/Firefox) and Node Vitest unit tests.

export const DEFAULT_MAX_DEPTH = 24
export const DEFAULT_MAX_FILES = 10_000
export const DEFAULT_UPLOAD_BATCH_SIZE = 8
export const DEFAULT_UPLOAD_CONCURRENCY = 4
export const DEFAULT_MAX_BATCH_BYTES = 40 * 1024 * 1024
export const DEFAULT_MAX_FILE_BYTES = 104_857_600 // 100 MB (server may allow up to 200 MB via MAX_UPLOAD_BYTES)
export const DEFAULT_MAX_PROJECT_STORAGE_BYTES = 20 * 1024 * 1024 * 1024 // 20 GB per project
export const DEFAULT_LARGE_FILE_THRESHOLD_BYTES = 20 * 1024 * 1024 // 20 MB: upload >20 MB files sequentially to stay OOM-safe
export const DEFAULT_UPLOAD_MAX_RETRIES = 2
export const DEFAULT_UPLOAD_RETRY_DELAYS_MS = [600, 1800]
export const DEFAULT_SCAN_PROGRESS_INTERVAL_MS = 150
export const MAX_SAFE_RELATIVE_PATH_LENGTH = 256
const MAX_SEGMENT_LENGTH = 120
const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 502, 503, 504])
const NON_RETRYABLE_ERROR_CODES = new Set([
  'file_too_large',
  'payload_too_large',
  'project_storage_quota_exceeded',
  'upload_locked',
  'project_purged',
  'project_closed',
  'validation_error',
])

const WINDOWS_RESERVED_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
])

const JUNK_EXACT_FILENAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini'])
const JUNK_DIR_NAMES = new Set(['.git', '__macosx'])

export function isJunkDirectoryName(name) {
  const clean = String(name || '').trim().toLowerCase()
  return Boolean(clean && JUNK_DIR_NAMES.has(clean))
}

export function isJunkFileName(name) {
  const trimmed = String(name || '').trim()
  if (!trimmed) return false
  const lower = trimmed.toLowerCase()
  if (JUNK_EXACT_FILENAMES.has(lower)) return true
  if (trimmed.startsWith('~$')) return true
  if (trimmed.startsWith('._')) return true
  return false
}

export function isJunkPath(rawPath) {
  const normalized = String(rawPath || '').replace(/\\/g, '/').trim()
  if (!normalized) return false
  const segments = normalized.split('/').filter(Boolean)
  if (segments.length === 0) return false
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]
    if (isJunkDirectoryName(seg)) return true
  }
  return isJunkFileName(segments[segments.length - 1])
}

function splitFileExtension(filename) {
  const str = String(filename || '')
  const dotIdx = str.lastIndexOf('.')
  if (dotIdx <= 0 || dotIdx === str.length - 1) {
    return { stem: str, ext: '' }
  }
  const ext = str.slice(dotIdx)
  if (ext.length > 20) {
    return { stem: str, ext: '' }
  }
  return { stem: str.slice(0, dotIdx), ext }
}

function hasLikelyFileExtension(name) {
  const trimmed = String(name || '').trim()
  const dotIdx = trimmed.lastIndexOf('.')
  if (dotIdx <= 0 || dotIdx === trimmed.length - 1) return false
  const ext = trimmed.slice(dotIdx + 1)
  return ext.length >= 1 && ext.length <= 15 && !/\s/.test(ext)
}

function isLikelyDirectoryStub(file) {
  if (!file) return true
  const size = Number(file.size)
  const mime = String(file.type || '').trim()
  return size === 0 && !mime && !hasLikelyFileExtension(file.name)
}

function clampSegmentLength(segment, maxLen = MAX_SEGMENT_LENGTH) {
  if (segment.length <= maxLen) return segment
  const { stem, ext } = splitFileExtension(segment)
  if (ext && ext.length < maxLen - 4) {
    return `${stem.slice(0, maxLen - ext.length)}${ext}`
  }
  return segment.slice(0, maxLen)
}

export function sanitizePathSegment(raw, fallback = 'file') {
  let cleaned = String(raw || '')
    .replace(/[\u0000-\u001f\u007f]/g, '_')
    .replace(/[<>:"/\\|?*]/g, '_')
    .trim()
    .replace(/[. ]+$/g, '')

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    cleaned = fallback
  }

  const dotIdx = cleaned.indexOf('.')
  const baseName = (dotIdx === -1 ? cleaned : cleaned.slice(0, dotIdx)).toUpperCase()
  if (WINDOWS_RESERVED_NAMES.has(baseName)) {
    cleaned = `_${cleaned}`
  }

  return clampSegmentLength(cleaned, MAX_SEGMENT_LENGTH)
}

export function normalizeRelativePath(rawPath, fallbackName = 'file.bin') {
  const stripped = String(rawPath || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\\/g, '/')
    .replace(/^[a-zA-Z]:/, '')
    .replace(/^\/+/, '')

  const rawSegments = stripped.split('/')
  const safeSegments = []
  for (const seg of rawSegments) {
    const trimmed = seg.trim()
    if (!trimmed || trimmed === '.' || trimmed === '..') continue
    safeSegments.push(sanitizePathSegment(trimmed, 'item'))
  }

  if (safeSegments.length === 0) {
    safeSegments.push(sanitizePathSegment(fallbackName, 'file.bin'))
  }

  while (safeSegments.length > 1 && safeSegments.join('/').length > MAX_SAFE_RELATIVE_PATH_LENGTH) {
    safeSegments.shift()
  }

  let joined = safeSegments.join('/')
  if (joined.length > MAX_SAFE_RELATIVE_PATH_LENGTH) {
    joined = clampSegmentLength(safeSegments[safeSegments.length - 1], MAX_SAFE_RELATIVE_PATH_LENGTH)
  }
  return joined
}

function appendNumericSuffix(filename, num) {
  const { stem, ext } = splitFileExtension(filename)
  const suffix = `_${num}`
  const maxStemLen = Math.max(1, MAX_SEGMENT_LENGTH - ext.length - suffix.length)
  return `${stem.slice(0, maxStemLen)}${suffix}${ext}`
}

function attachUploadMetadata(file, { uploadName, relativePath, displayPath }) {
  const originalName = String(file?.name || uploadName || 'file.bin')
  let prepared = file

  if (typeof Blob !== 'undefined' && file instanceof Blob) {
    if (uploadName && uploadName !== file.name && typeof File !== 'undefined') {
      prepared = new File([file], uploadName, {
        type: file.type || '',
        lastModified: Number.isFinite(file.lastModified) ? file.lastModified : Date.now(),
      })
    }
    try {
      Object.defineProperties(prepared, {
        uploadName: { value: uploadName, configurable: true, writable: true },
        uploadRelativePath: { value: relativePath, configurable: true, writable: true },
        relativePath: { value: relativePath, configurable: true, writable: true },
        displayPath: { value: displayPath, configurable: true, writable: true },
        originalName: { value: originalName, configurable: true, writable: true },
      })
    } catch {
      // Ignore if environment freezes File instances
    }
    return prepared
  }

  return {
    ...file,
    name: uploadName,
    uploadName,
    uploadRelativePath: relativePath,
    relativePath,
    displayPath,
    originalName,
  }
}

export function disambiguateFiles(rawItems, { existingNames = [] } = {}) {
  const normalizedItems = (Array.isArray(rawItems) ? rawItems : [])
    .filter((item) => item && item.file)
    .map((item) => {
      const fallback = String(item.file.name || 'file.bin')
      const relPath = normalizeRelativePath(item.relativePath || item.file.webkitRelativePath || fallback, fallback)
      const segments = relPath.split('/')
      const baseName = segments[segments.length - 1] || sanitizePathSegment(fallback, 'file.bin')
      const parentDirs = segments.slice(0, -1)
      return {
        file: item.file,
        relativePath: relPath,
        displayPath: relPath,
        baseName,
        parentDirs,
      }
    })

  const baseCounts = new Map()
  const existingSet = new Set()
  for (const name of existingNames || []) {
    const key = String(name || '').trim().toLowerCase()
    if (!key) continue
    existingSet.add(key)
    baseCounts.set(key, (baseCounts.get(key) || 0) + 1)
  }
  for (const item of normalizedItems) {
    const key = item.baseName.toLowerCase()
    baseCounts.set(key, (baseCounts.get(key) || 0) + 1)
  }

  // Group colliding basenames so we can choose the minimal unambiguous ancestor prefix
  // (e.g. 商务部分/报价.xlsx -> 商务部分__报价.xlsx, expanding ancestors if nested folders share names).
  const candidateNames = normalizedItems.map((item) => item.baseName)
  const collisionGroups = new Map()
  normalizedItems.forEach((item, idx) => {
    const key = item.baseName.toLowerCase()
    if ((baseCounts.get(key) || 0) > 1) {
      if (!collisionGroups.has(key)) collisionGroups.set(key, [])
      collisionGroups.get(key).push(idx)
    }
  })

  for (const indices of collisionGroups.values()) {
    const maxAncestors = Math.max(0, ...indices.map((idx) => normalizedItems[idx].parentDirs.length))
    for (let depth = 1; depth <= maxAncestors; depth += 1) {
      const countsAtDepth = new Map()
      const proposals = new Map()
      for (const idx of indices) {
        const item = normalizedItems[idx]
        const prefixSegs = item.parentDirs.slice(-depth)
        const proposal =
          prefixSegs.length > 0
            ? sanitizePathSegment(`${prefixSegs.join('__')}__${item.baseName}`, item.baseName)
            : item.baseName
        proposals.set(idx, proposal)
        const k = proposal.toLowerCase()
        countsAtDepth.set(k, (countsAtDepth.get(k) || 0) + 1)
      }
      for (const idx of indices) {
        const proposal = proposals.get(idx)
        candidateNames[idx] = proposal
      }
      const allDistinct = Array.from(countsAtDepth.values()).every((c) => c === 1)
      if (allDistinct) break
    }
  }

  const usedNames = new Set(existingSet)
  const usedPaths = new Set()

  return normalizedItems.map((item, idx) => {
    let uploadName = sanitizePathSegment(candidateNames[idx], item.baseName)
    if (usedNames.has(uploadName.toLowerCase())) {
      let suffix = 2
      while (usedNames.has(appendNumericSuffix(uploadName, suffix).toLowerCase())) {
        suffix += 1
      }
      uploadName = appendNumericSuffix(uploadName, suffix)
    }
    usedNames.add(uploadName.toLowerCase())

    let uploadRelPath = item.relativePath
    if (usedPaths.has(uploadRelPath.toLowerCase())) {
      const parentPrefix = item.parentDirs.join('/')
      uploadRelPath = normalizeRelativePath(
        parentPrefix ? `${parentPrefix}/${uploadName}` : uploadName,
        uploadName,
      )
      if (usedPaths.has(uploadRelPath.toLowerCase())) {
        uploadRelPath = normalizeRelativePath(uploadName, uploadName)
      }
    }
    usedPaths.add(uploadRelPath.toLowerCase())

    return attachUploadMetadata(item.file, {
      uploadName,
      relativePath: uploadRelPath,
      displayPath: item.displayPath,
    })
  })
}

async function readAllDirectoryEntries(dirEntry) {
  const reader = dirEntry.createReader()
  const entries = []
  while (true) {
    const batch = await new Promise((resolve, reject) => {
      try {
        reader.readEntries(resolve, reject)
      } catch (err) {
        reject(err)
      }
    })
    if (!batch || batch.length === 0) break
    for (let i = 0; i < batch.length; i += 1) {
      if (batch[i]) entries.push(batch[i])
    }
  }
  entries.sort((a, b) => String(a?.name || '').localeCompare(String(b?.name || ''), 'zh-CN'))
  return entries
}

function readFileEntry(fileEntry) {
  return new Promise((resolve, reject) => {
    try {
      fileEntry.file(resolve, reject)
    } catch (err) {
      reject(err)
    }
  })
}

function snapshotDataTransfer(dataTransfer) {
  const entries = []
  const itemFiles = []
  let hasItems = false
  let hasAnyEntry = false

  const rawItems = dataTransfer?.items
  if (rawItems && typeof rawItems.length === 'number' && rawItems.length > 0) {
    hasItems = true
    for (let i = 0; i < rawItems.length; i += 1) {
      const item = rawItems[i]
      if (!item) continue
      if (item.kind && item.kind !== 'file') continue

      let entry = null
      try {
        if (typeof item.webkitGetAsEntry === 'function') {
          entry = item.webkitGetAsEntry()
        } else if (typeof item.getAsEntry === 'function') {
          entry = item.getAsEntry()
        }
      } catch {
        entry = null
      }

      if (entry) {
        hasAnyEntry = true
        entries.push(entry)
        continue
      }

      if (typeof item.getAsFile === 'function') {
        try {
          const f = item.getAsFile()
          if (f) itemFiles.push(f)
        } catch {
          // ignore unreadable item
        }
      }
    }
  }

  const fallbackFiles = Array.from(dataTransfer?.files || []).filter(Boolean)
  return { entries, itemFiles, fallbackFiles, hasItems, hasAnyEntry }
}

function resolveMaxFiles(rawMaxFiles) {
  if (rawMaxFiles === undefined || rawMaxFiles === null || rawMaxFiles === '') {
    return DEFAULT_MAX_FILES
  }
  if (rawMaxFiles === Infinity) {
    return Infinity
  }
  const n = Number(rawMaxFiles)
  if (n === 0 || n === Infinity) {
    return Infinity
  }
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_MAX_FILES
}

function createScanProgressEmitter(callback, intervalMs = DEFAULT_SCAN_PROGRESS_INTERVAL_MS) {
  if (typeof callback !== 'function') {
    return { emit() {}, flush() {} }
  }
  const safeInterval =
    Number.isFinite(Number(intervalMs)) && Number(intervalMs) >= 0
      ? Number(intervalMs)
      : DEFAULT_SCAN_PROGRESS_INTERVAL_MS
  let lastEmitAt = 0
  let lastFound = -1
  let lastSkipped = -1

  const dispatch = (foundCount, skippedJunkCount, folderCount) => {
    lastEmitAt = Date.now()
    lastFound = foundCount
    lastSkipped = skippedJunkCount
    try {
      callback({ foundCount, skippedJunkCount, folderCount })
    } catch {
      // Never abort folder scanning on UI callback errors
    }
  }

  return {
    emit(foundCount, skippedJunkCount, folderCount) {
      const now = Date.now()
      if (lastEmitAt === 0 || now - lastEmitAt >= safeInterval) {
        dispatch(foundCount, skippedJunkCount, folderCount)
      }
    },
    flush(foundCount, skippedJunkCount, folderCount) {
      if (
        (foundCount > 0 || skippedJunkCount > 0) &&
        (foundCount !== lastFound || skippedJunkCount !== lastSkipped)
      ) {
        dispatch(foundCount, skippedJunkCount, folderCount)
      }
    },
  }
}

function buildWarnings({ truncated, maxFiles, depthTruncated, maxDepth, skippedErrorCount }) {
  const warnings = []
  if (truncated && Number.isFinite(maxFiles)) {
    warnings.push(`文件数量超过单次上限（${maxFiles} 份），已自动保留前 ${maxFiles} 份，其余资料请分批拖入`)
  }
  if (depthTruncated) {
    warnings.push(`部分子目录层级超过 ${maxDepth} 层，已自动跳过更深层目录`)
  }
  if (skippedErrorCount > 0) {
    warnings.push(`有 ${skippedErrorCount} 个文件因权限或读取受限已跳过`)
  }
  return warnings
}

export async function extractFilesFromDataTransfer(dataTransfer, options = {}) {
  const maxDepth = Math.max(1, Number(options.maxDepth) || DEFAULT_MAX_DEPTH)
  const maxFiles = resolveMaxFiles(options.maxFiles)
  const existingNames = Array.isArray(options.existingNames) ? options.existingNames : []
  const progressCb =
    typeof options.onProgress === 'function'
      ? options.onProgress
      : typeof options.onScanProgress === 'function'
        ? options.onScanProgress
        : null
  const progress = createScanProgressEmitter(progressCb, options.progressIntervalMs)

  // CRITICAL: Synchronously snapshot DataTransfer items/entries/files BEFORE any await,
  // because browsers clear DataTransfer once the drop event handler returns.
  const snapshot = snapshotDataTransfer(dataTransfer)

  const collected = []
  let skippedJunkCount = 0
  let skippedErrorCount = 0
  let truncated = false
  let depthTruncated = false
  let folderCount = 0

  const addCandidate = (file, rawRelPath) => {
    if (!file) return
    const relPath = rawRelPath || file.webkitRelativePath || file.name || ''
    if (isJunkPath(relPath) || isJunkFileName(file.name)) {
      skippedJunkCount += 1
      progress.emit(collected.length, skippedJunkCount, folderCount)
      return
    }
    if (collected.length >= maxFiles) {
      truncated = true
      return
    }
    collected.push({ file, relativePath: relPath })
    progress.emit(collected.length, skippedJunkCount, folderCount)
  }

  async function walkEntry(entry, parentPath, depth) {
    if (!entry) return
    if (collected.length >= maxFiles) {
      truncated = true
      return
    }

    const entryName = String(entry.name || '').trim()
    const nextPath = parentPath ? `${parentPath}/${entryName}` : entryName

    if (entry.isDirectory) {
      if (isJunkDirectoryName(entryName) || isJunkPath(nextPath)) {
        skippedJunkCount += 1
        progress.emit(collected.length, skippedJunkCount, folderCount)
        return
      }
      if (depth > maxDepth) {
        depthTruncated = true
        return
      }
      folderCount += 1
      let children = []
      try {
        children = await readAllDirectoryEntries(entry)
      } catch {
        skippedErrorCount += 1
        return
      }
      for (const child of children) {
        if (collected.length >= maxFiles) {
          truncated = true
          break
        }
        await walkEntry(child, nextPath, depth + 1)
      }
      return
    }

    if (entry.isFile) {
      if (isJunkFileName(entryName) || isJunkPath(nextPath)) {
        skippedJunkCount += 1
        progress.emit(collected.length, skippedJunkCount, folderCount)
        return
      }
      if (collected.length >= maxFiles) {
        truncated = true
        return
      }
      try {
        const file = await readFileEntry(entry)
        addCandidate(file, nextPath || file?.name)
      } catch {
        skippedErrorCount += 1
      }
    }
  }

  if (snapshot.hasAnyEntry) {
    for (const entry of snapshot.entries) {
      if (collected.length >= maxFiles) {
        truncated = true
        break
      }
      await walkEntry(entry, '', 0)
    }
    for (const file of snapshot.itemFiles) {
      if (isLikelyDirectoryStub(file)) continue
      addCandidate(file, file.webkitRelativePath || file.name)
    }
  } else {
    const sourceFiles = snapshot.itemFiles.length > 0 ? snapshot.itemFiles : snapshot.fallbackFiles
    for (const file of sourceFiles) {
      if (snapshot.hasItems && isLikelyDirectoryStub(file)) {
        continue
      }
      addCandidate(file, file.webkitRelativePath || file.name)
    }
  }

  progress.flush(collected.length, skippedJunkCount, folderCount)

  const files = disambiguateFiles(collected, { existingNames })
  const warnings = buildWarnings({ truncated, maxFiles, depthTruncated, maxDepth, skippedErrorCount })

  return {
    files,
    skippedJunkCount,
    skippedErrorCount,
    truncated,
    depthTruncated,
    maxFiles,
    maxDepth,
    folderCount,
    warnings,
  }
}

export function extractFilesFromInputFileList(fileList, options = {}) {
  const maxDepth = Math.max(1, Number(options.maxDepth) || DEFAULT_MAX_DEPTH)
  const maxFiles = resolveMaxFiles(options.maxFiles)
  const existingNames = Array.isArray(options.existingNames) ? options.existingNames : []
  const progressCb =
    typeof options.onProgress === 'function'
      ? options.onProgress
      : typeof options.onScanProgress === 'function'
        ? options.onScanProgress
        : null
  const progress = createScanProgressEmitter(progressCb, options.progressIntervalMs)

  const rawFiles = Array.from(fileList || []).filter(Boolean)
  const collected = []
  const folderRoots = new Set()
  let skippedJunkCount = 0
  let truncated = false
  let depthTruncated = false

  for (const file of rawFiles) {
    const rawRelPath = String(file.webkitRelativePath || file.relativePath || file.name || '').replace(/\\/g, '/')
    if (isJunkPath(rawRelPath) || isJunkFileName(file.name)) {
      skippedJunkCount += 1
      progress.emit(collected.length, skippedJunkCount, folderRoots.size)
      continue
    }
    const segments = rawRelPath.split('/').filter((s) => s && s !== '.' && s !== '..')
    if (segments.length > 1) {
      folderRoots.add(segments[0])
    }
    const dirDepth = Math.max(0, segments.length - 1)
    if (dirDepth > maxDepth) {
      depthTruncated = true
      continue
    }
    if (collected.length >= maxFiles) {
      truncated = true
      continue
    }
    collected.push({ file, relativePath: rawRelPath })
    progress.emit(collected.length, skippedJunkCount, folderRoots.size)
  }

  progress.flush(collected.length, skippedJunkCount, folderRoots.size)

  const files = disambiguateFiles(collected, { existingNames })
  const warnings = buildWarnings({
    truncated,
    maxFiles,
    depthTruncated,
    maxDepth,
    skippedErrorCount: 0,
  })

  return {
    files,
    skippedJunkCount,
    skippedErrorCount: 0,
    truncated,
    depthTruncated,
    maxFiles,
    maxDepth,
    folderCount: folderRoots.size,
    warnings,
  }
}

export function partitionUploadBatches(
  files,
  { batchSize = DEFAULT_UPLOAD_BATCH_SIZE, maxBatchBytes = DEFAULT_MAX_BATCH_BYTES } = {},
) {
  const list = Array.from(files || []).filter(Boolean)
  const safeBatchSize = Math.max(1, Number(batchSize) || DEFAULT_UPLOAD_BATCH_SIZE)
  const safeMaxBatchBytes = Math.max(1, Number(maxBatchBytes) || DEFAULT_MAX_BATCH_BYTES)
  const batches = []
  let current = []
  let currentBytes = 0

  for (let index = 0; index < list.length; index += 1) {
    const file = list[index]
    const fileBytes = Math.max(0, Number(file.size) || 0)
    const exceedsCount = current.length >= safeBatchSize
    const exceedsBytes = current.length > 0 && currentBytes + fileBytes > safeMaxBatchBytes

    if (exceedsCount || exceedsBytes) {
      batches.push(current)
      current = []
      currentBytes = 0
    }
    current.push({ file, index })
    currentBytes += fileBytes
  }
  if (current.length > 0) {
    batches.push(current)
  }
  return batches
}

function formatLimitMb(bytes) {
  const mb = Math.max(1, Math.round(bytes / (1024 * 1024)))
  return `${mb} MB`
}

export function isRetryableUploadError(error) {
  if (!error) return false
  if (error.name === 'AbortError') return false
  if (error.code && NON_RETRYABLE_ERROR_CODES.has(String(error.code))) return false
  const status = Number(error.status)
  if (Number.isFinite(status) && status > 0) {
    return RETRYABLE_HTTP_STATUSES.has(status)
  }
  // Network / connection drops without an HTTP status code are transient and safe to retry
  return true
}

export function normalizeUploadErrorMessage(error, maxFileBytes = DEFAULT_MAX_FILE_BYTES) {
  if (!error) return '上传失败'
  if (error.code === 'project_storage_quota_exceeded') {
    return String(error.message || '').trim() || '项目存储空间已达到额度上限，请清理部分文件后重试'
  }
  if (error.code === 'file_too_large' || error.status === 413 || error.code === 'payload_too_large') {
    return `单文件超过上限（最大 ${formatLimitMb(maxFileBytes)}）`
  }
  const msg = String(error.message || '').trim()
  if (!msg) return '上传失败'
  if (/exceeds maximum size|payload too large/i.test(msg)) {
    return `单文件超过上限（最大 ${formatLimitMb(maxFileBytes)}）`
  }
  if (/failed to fetch|networkerror|network request failed|load failed/i.test(msg)) {
    return '网络连接中断，自动重试后仍失败'
  }
  return msg
}

export function formatUploadFailureSummary(uploaded = [], errors = [], maxFileBytes = DEFAULT_MAX_FILE_BYTES) {
  const okCount = Array.isArray(uploaded) ? uploaded.length : 0
  const errList = Array.isArray(errors) ? errors : []
  if (errList.length === 0) return ''

  const samples = errList.slice(0, 3).map((item) => {
    const name = item?.file?.uploadName || item?.file?.name || '未知文件'
    const reason = item?.message || normalizeUploadErrorMessage(item?.error, maxFileBytes)
    return `${name}（${reason}）`
  })
  const tail = errList.length > 3 ? ` 等 ${errList.length} 份` : ''

  if (okCount === 0) {
    return `上传失败（${errList.length} 份资料未能上传）：${samples.join('、')}${tail}`
  }
  return `已成功上传 ${okCount} / ${okCount + errList.length} 份资料，${errList.length} 份失败：${samples.join('、')}${tail}`
}

export async function uploadFilesInBatches(
  files,
  uploadOneFn,
  {
    batchSize = DEFAULT_UPLOAD_BATCH_SIZE,
    concurrency = DEFAULT_UPLOAD_CONCURRENCY,
    maxBatchBytes = DEFAULT_MAX_BATCH_BYTES,
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    largeFileThresholdBytes = DEFAULT_LARGE_FILE_THRESHOLD_BYTES,
    maxRetries = DEFAULT_UPLOAD_MAX_RETRIES,
    retryDelaysMs = DEFAULT_UPLOAD_RETRY_DELAYS_MS,
    sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    generateLocalId,
    onFileStatus,
    onProgress,
  } = {},
) {
  const list = Array.from(files || []).filter(Boolean)
  const total = list.length
  const batches = partitionUploadBatches(list, { batchSize, maxBatchBytes })
  const safeConcurrency = Math.max(1, Math.min(Number(concurrency) || DEFAULT_UPLOAD_CONCURRENCY, 8))
  const safeMaxRetries = Math.max(0, Math.min(Number(maxRetries ?? DEFAULT_UPLOAD_MAX_RETRIES) || 0, 5))
  const safeLargeThreshold =
    Number.isFinite(Number(largeFileThresholdBytes)) && Number(largeFileThresholdBytes) > 0
      ? Number(largeFileThresholdBytes)
      : DEFAULT_LARGE_FILE_THRESHOLD_BYTES
  const delays =
    Array.isArray(retryDelaysMs) && retryDelaysMs.length > 0
      ? retryDelaysMs
      : DEFAULT_UPLOAD_RETRY_DELAYS_MS
  const uploadedSlots = new Array(total).fill(null)
  const errorSlots = new Array(total).fill(null)
  let completed = 0
  let uploadedCount = 0
  let failedCount = 0

  const makeId = (index) =>
    typeof generateLocalId === 'function'
      ? generateLocalId(index)
      : `up_${Date.now()}_${index}_${Math.random().toString(36).slice(2, 7)}`

  const emitProgress = (batchIndex, currentFile) => {
    const percent = total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 100
    onProgress?.({
      completed,
      total,
      percent,
      uploaded: uploadedCount,
      uploadedCount,
      failed: failedCount,
      failedCount,
      batchIndex,
      batchCount: batches.length,
      currentFile,
    })
  }

  const uploadSingleEntry = async (entry, batchIndex) => {
    const { file, index } = entry
    const localId = makeId(index)

    onFileStatus?.({
      localId,
      file,
      index,
      total,
      batchIndex,
      batchCount: batches.length,
      status: 'uploading',
    })

    try {
      if (maxFileBytes > 0 && Number(file.size) > maxFileBytes) {
        const sizeErr = new Error(`单文件超过上限（最大 ${formatLimitMb(maxFileBytes)}）`)
        sizeErr.status = 413
        sizeErr.code = 'file_too_large'
        throw sizeErr
      }

      let attempt = 0
      let res
      while (true) {
        try {
          res = await uploadOneFn(file, {
            index,
            total,
            batchIndex,
            batchCount: batches.length,
            attempt,
          })
          break
        } catch (err) {
          if (attempt >= safeMaxRetries || !isRetryableUploadError(err)) {
            throw err
          }
          const delayMs = Number(delays[Math.min(attempt, delays.length - 1)]) || 600
          attempt += 1
          if (delayMs > 0) {
            await sleepFn(delayMs)
          }
        }
      }

      const uploadedFile = res && typeof res === 'object' && 'file' in res ? res.file : res
      uploadedSlots[index] = uploadedFile
      uploadedCount += 1
      completed += 1

      onFileStatus?.({
        localId,
        file,
        index,
        total,
        batchIndex,
        batchCount: batches.length,
        status: 'done',
        uploadedFile,
      })
      emitProgress(batchIndex, file)
    } catch (err) {
      const message = normalizeUploadErrorMessage(err, maxFileBytes)
      errorSlots[index] = { file, index, error: err, message }
      failedCount += 1
      completed += 1

      onFileStatus?.({
        localId,
        file,
        index,
        total,
        batchIndex,
        batchCount: batches.length,
        status: 'error',
        error: err,
        message,
      })
      emitProgress(batchIndex, file)
    }
  }

  for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
    const batch = batches[batchIndex]
    const smallEntries = []
    const largeEntries = []
    for (const entry of batch) {
      const fileBytes = Math.max(0, Number(entry.file?.size) || 0)
      if (fileBytes > safeLargeThreshold) {
        largeEntries.push(entry)
      } else {
        smallEntries.push(entry)
      }
    }

    if (smallEntries.length > 0) {
      let cursor = 0
      const runWorker = async () => {
        while (cursor < smallEntries.length) {
          const entry = smallEntries[cursor]
          cursor += 1
          await uploadSingleEntry(entry, batchIndex)
        }
      }
      const workerCount = Math.min(safeConcurrency, smallEntries.length)
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
    }

    // Anti-OOM safeguard: upload large files (>20 MB) strictly sequentially (concurrency = 1)
    for (const entry of largeEntries) {
      await uploadSingleEntry(entry, batchIndex)
    }
  }

  const uploaded = uploadedSlots.filter((item) => item !== null)
  const errors = errorSlots.filter((item) => item !== null)
  return {
    uploaded,
    errors,
    batches: batches.length,
    total,
    summary: formatUploadFailureSummary(uploaded, errors, maxFileBytes),
  }
}
