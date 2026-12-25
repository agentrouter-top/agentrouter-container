// Reusable recursive Folder Drag-and-Drop, <input webkitdirectory>, junk-file filtering,
// path normalization, and duplicate-basename disambiguation.
// Streaming concurrent upload, instant resume, and SHA-256 dedup live in ./resumable-uploader.js
// (re-exported below for 100% backward compatibility).

export const DEFAULT_MAX_DEPTH = 24
export const DEFAULT_MAX_FILES = 10_000
export const DEFAULT_SCAN_PROGRESS_INTERVAL_MS = 150
export const MAX_SAFE_RELATIVE_PATH_LENGTH = 256
const MAX_SEGMENT_LENGTH = 120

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

// Re-export upload, adaptive concurrency, instant resume & SHA-256 dedup primitives
// from ./resumable-uploader.js for 100% backward compatibility with existing callers/tests.
export {
  DEFAULT_GIANT_FILE_CONCURRENCY,
  DEFAULT_GIANT_FILE_THRESHOLD_BYTES,
  DEFAULT_HASH_MAX_BYTES,
  DEFAULT_HASH_MIN_BYTES,
  DEFAULT_INSTANT_CHECK_BATCH_SIZE,
  DEFAULT_LARGE_FILE_THRESHOLD_BYTES,
  DEFAULT_MAX_BATCH_BYTES,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_PROJECT_STORAGE_BYTES,
  DEFAULT_RESUME_WINDOW_MS,
  DEFAULT_UPLOAD_BATCH_SIZE,
  DEFAULT_UPLOAD_CONCURRENCY,
  DEFAULT_UPLOAD_MAX_RETRIES,
  DEFAULT_UPLOAD_RETRY_DELAYS_MS,
  computeFileSha256,
  findResumableDropProject,
  formatUploadCompletionSummary,
  formatUploadFailureSummary,
  formatUploadProgressText,
  isRetryableUploadError,
  normalizeUploadErrorMessage,
  partitionUploadBatches,
  resolveProjectUploadMeta,
  selectResumableDropProjectCandidates,
  uploadFilesInBatches,
} from './resumable-uploader.js'
