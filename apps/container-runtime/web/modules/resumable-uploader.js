// Reusable, 100% recipe-agnostic adaptive concurrent streaming uploader,
// two-pass same-project instant resume & SHA-256 dedup engine, retry scheduler,
// and returning-user resumable project selector.
// Works identically in modern browsers (Chrome/Edge/Safari/Firefox) and Node Vitest unit tests.

import { normalizeRelativePath, sanitizePathSegment } from './folder-drop.js'

export const DEFAULT_UPLOAD_BATCH_SIZE = 8
export const DEFAULT_UPLOAD_CONCURRENCY = 4
export const DEFAULT_MAX_BATCH_BYTES = 40 * 1024 * 1024
export const DEFAULT_MAX_FILE_BYTES = 104_857_600 // 100 MB (server may allow up to 200 MB via MAX_UPLOAD_BYTES)
export const DEFAULT_MAX_PROJECT_STORAGE_BYTES = 20 * 1024 * 1024 * 1024 // 20 GB per project
export const DEFAULT_GIANT_FILE_THRESHOLD_BYTES = 100 * 1024 * 1024 // >100 MB clamped to giant concurrency (2)
export const DEFAULT_GIANT_FILE_CONCURRENCY = 2
export const DEFAULT_LARGE_FILE_THRESHOLD_BYTES = DEFAULT_GIANT_FILE_THRESHOLD_BYTES
export const DEFAULT_UPLOAD_MAX_RETRIES = 2
export const DEFAULT_UPLOAD_RETRY_DELAYS_MS = [600, 1800]
export const DEFAULT_INSTANT_CHECK_BATCH_SIZE = 500
export const DEFAULT_HASH_MIN_BYTES = 1 * 1024 * 1024 // 1 MB
export const DEFAULT_HASH_MAX_BYTES = 64 * 1024 * 1024 // 64 MB (keeps browser arrayBuffer RAM bounded)
export const DEFAULT_RESUME_WINDOW_MS = 48 * 60 * 60 * 1000 // 48 hours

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
const FATAL_INSTANT_CHECK_CODES = new Set([
  'upload_locked',
  'project_purged',
  'project_closed',
  'forbidden',
  'project_not_found',
  'unauthorized',
  'operator_auth_required',
])
const RESUMABLE_DROP_STATUSES = new Set([
  'open',
  'draft',
  'claimed',
  'in_progress',
  'awaiting_customer',
])

export function resolveProjectUploadMeta(file, prefix = null, options = {}) {
  const safeName = sanitizePathSegment(
    options.filename || file?.uploadName || file?.name || 'upload.bin',
    'upload.bin',
  )
  const safePrefix = prefix
    ? String(prefix).replace(/^[/\\]+|[/\\]+$/g, '').replace(/\.\.+/g, '_')
    : ''
  const rawRelPath =
    options.relativePath ||
    file?.uploadRelativePath ||
    file?.relativePath ||
    (safePrefix ? `${safePrefix}/${safeName}` : safeName)
  const relativePath = normalizeRelativePath(
    safePrefix && !rawRelPath.startsWith(`${safePrefix}/`) && !options.relativePath
      ? `${safePrefix}/${rawRelPath}`
      : rawRelPath,
    safeName,
  )
  return {
    filename: safeName,
    relativePath,
    bytes: Math.max(0, Number(file?.size) || 0),
    mimeType: file?.type || 'application/octet-stream',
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

export function formatUploadProgressText(progress, { targetSuffix = '' } = {}) {
  if (!progress) return ''
  const total = Math.max(0, Number(progress.total) || 0)
  const completed = Math.max(0, Number(progress.completed) || 0)
  const skipped = Math.max(0, Number(progress.skippedExistingCount) || 0)
  const deduped = Math.max(0, Number(progress.instantDedupedCount) || 0)
  const uploadedNew = Math.max(0, Number(progress.uploadedNewCount) || 0)
  const failed = Math.max(0, Number(progress.failedCount ?? progress.failed) || 0)
  const phase = progress.phase || 'uploading'
  const percent = Number.isFinite(progress.percent)
    ? progress.percent
    : total > 0
      ? Math.min(100, Math.round((completed / total) * 100))
      : 100

  const prefixParts = []
  if (skipped > 0) prefixParts.push(`已秒跳过 ${skipped} 份已传文件`)
  if (deduped > 0) prefixParts.push(`秒传复用 ${deduped} 份`)

  let actionText = ''
  if (phase === 'checking') {
    actionText = `正在核对已传文件 (${total} 份)…`
  } else if (phase === 'hashing') {
    const hashed = Math.max(0, Number(progress.hashedCount) || 0)
    const hashTotal = Math.max(0, Number(progress.hashTotal) || 0)
    actionText =
      hashTotal > 0
        ? `正在校验剩余文件指纹 (${hashed} / ${hashTotal})…`
        : '正在校验剩余文件指纹…'
  } else if (prefixParts.length > 0) {
    const remainingTotal = Math.max(0, total - skipped - deduped)
    if (remainingTotal === 0 || completed >= total) {
      actionText = `全部 ${total} 份资料已核对完成 (100%)`
    } else {
      const doneOfRemaining = Math.min(remainingTotal, uploadedNew + failed)
      const remainingPct = Math.min(100, Math.round((doneOfRemaining / remainingTotal) * 100))
      actionText = `正在上传剩余 ${remainingTotal} 份 (${remainingPct}%)${targetSuffix}…`
    }
  } else {
    actionText = `正在上传 ${completed} / ${total} 份资料 (${percent}%)${targetSuffix}…`
  }

  return prefixParts.length > 0 ? `${prefixParts.join(' · ')} · ${actionText}` : actionText
}

export function formatUploadCompletionSummary(
  result,
  {
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    allSuccessDefault = null,
    resumed = false,
  } = {},
) {
  const uploaded = Array.isArray(result?.uploaded) ? result.uploaded : []
  const errors = Array.isArray(result?.errors) ? result.errors : []
  const skipped = Math.max(0, Number(result?.skippedExistingCount) || 0)
  const deduped = Math.max(0, Number(result?.instantDedupedCount) || 0)
  const uploadedNew = Math.max(
    0,
    Number(result?.uploadedNewCount ?? Math.max(0, uploaded.length - skipped - deduped)) || 0,
  )

  const breakdownParts = []
  if (uploadedNew > 0) breakdownParts.push(`新上传 ${uploadedNew} 份`)
  if (skipped > 0) breakdownParts.push(`已秒跳过 ${skipped} 份`)
  if (deduped > 0) breakdownParts.push(`秒传复用 ${deduped} 份`)

  if (errors.length > 0) {
    const base = result?.summary || formatUploadFailureSummary(uploaded, errors, maxFileBytes)
    if (skipped > 0 || deduped > 0) {
      const instantParts = []
      if (skipped > 0) instantParts.push(`已秒跳过 ${skipped} 份`)
      if (deduped > 0) instantParts.push(`秒传复用 ${deduped} 份`)
      return `${base}（其中${instantParts.join('、')}）`
    }
    return base
  }

  if (skipped > 0 || deduped > 0) {
    if (uploadedNew === 0) {
      return `全部 ${uploaded.length} 份资料已秒级核对完成（${breakdownParts.join('、')}），无需重复上传`
    }
    const lead = resumed ? `已补传完成全部 ${uploaded.length} 份资料` : `已收到全部 ${uploaded.length} 份资料`
    return `${lead}（${breakdownParts.join('、')}）`
  }

  if (allSuccessDefault) return allSuccessDefault
  if (uploaded.length === 0) return '需求已受理，专属团队正在为您整理打磨'
  return resumed
    ? `已补传全部 ${uploaded.length} 份资料，专属团队将继续为您整理打磨`
    : `已收到全部 ${uploaded.length} 份资料，专属团队正在为您整理打磨`
}

export async function computeFileSha256(file, cryptoSubtle = undefined) {
  const subtle = cryptoSubtle === undefined ? globalThis.crypto?.subtle : cryptoSubtle
  if (!subtle || typeof subtle.digest !== 'function') {
    return null
  }
  if (!file) return null
  try {
    let buffer = null
    if (typeof file.arrayBuffer === 'function') {
      buffer = await file.arrayBuffer()
    } else if (file instanceof ArrayBuffer) {
      buffer = file
    } else if (ArrayBuffer.isView(file)) {
      buffer = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength)
    } else {
      return null
    }
    const digest = await subtle.digest('SHA-256', buffer)
    const bytes = new Uint8Array(digest)
    let hex = ''
    for (let i = 0; i < bytes.length; i += 1) {
      hex += bytes[i].toString(16).padStart(2, '0')
    }
    return hex
  } catch {
    return null
  }
}

function isFatalInstantCheckError(err) {
  if (!err) return false
  const status = Number(err.status)
  if (status === 401 || status === 403 || status === 409) return true
  if (err.code && FATAL_INSTANT_CHECK_CODES.has(String(err.code))) return true
  return false
}

async function runChunkedInstantCheck(instantCheckFn, entries, chunkSize, { includeSha256 = false } = {}) {
  const resultMap = new Map()
  const safeChunk = Math.max(1, Math.min(Number(chunkSize) || DEFAULT_INSTANT_CHECK_BATCH_SIZE, 500))

  for (let offset = 0; offset < entries.length; offset += safeChunk) {
    const slice = entries.slice(offset, offset + safeChunk)
    const items = slice.map((entry) => ({
      clientKey: String(entry.index),
      filename: entry.meta.filename,
      relativePath: entry.meta.relativePath,
      bytes: entry.meta.bytes,
      mimeType: entry.meta.mimeType,
      ...(includeSha256 && entry.sha256 ? { sha256: entry.sha256 } : {}),
    }))

    let res
    try {
      res = await instantCheckFn(items)
    } catch (err) {
      if (isFatalInstantCheckError(err)) {
        throw err
      }
      // Fail-open on 404/405/5xx/network hiccup: let normal streaming upload proceed
      return resultMap
    }

    const list = Array.isArray(res?.results) ? res.results : []
    for (const item of list) {
      if (item && item.clientKey !== undefined) {
        resultMap.set(String(item.clientKey), item)
      }
    }
  }

  return resultMap
}

export async function uploadFilesInBatches(
  files,
  uploadOneFn,
  {
    batchSize = DEFAULT_UPLOAD_BATCH_SIZE,
    concurrency = DEFAULT_UPLOAD_CONCURRENCY,
    maxBatchBytes = DEFAULT_MAX_BATCH_BYTES,
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    giantFileThresholdBytes = undefined,
    largeFileThresholdBytes = undefined,
    giantFileConcurrency = DEFAULT_GIANT_FILE_CONCURRENCY,
    maxRetries = DEFAULT_UPLOAD_MAX_RETRIES,
    retryDelaysMs = DEFAULT_UPLOAD_RETRY_DELAYS_MS,
    sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    generateLocalId,
    instantCheckFn = null,
    instantCheckBatchSize = DEFAULT_INSTANT_CHECK_BATCH_SIZE,
    resolveFileMetaFn = null,
    hashMinBytes = DEFAULT_HASH_MIN_BYTES,
    hashMaxBytes = DEFAULT_HASH_MAX_BYTES,
    cryptoSubtle = undefined,
    onFileStatus,
    onProgress,
  } = {},
) {
  const list = Array.from(files || []).filter(Boolean)
  const total = list.length
  const batches = partitionUploadBatches(list, { batchSize, maxBatchBytes })
  const safeConcurrency = Math.max(1, Math.min(Number(concurrency) || DEFAULT_UPLOAD_CONCURRENCY, 8))
  const safeGiantConcurrency = Math.max(
    1,
    Math.min(Number(giantFileConcurrency) || DEFAULT_GIANT_FILE_CONCURRENCY, safeConcurrency),
  )
  const rawGiantThreshold =
    giantFileThresholdBytes !== undefined ? giantFileThresholdBytes : largeFileThresholdBytes
  const safeGiantThreshold =
    Number.isFinite(Number(rawGiantThreshold)) && Number(rawGiantThreshold) > 0
      ? Number(rawGiantThreshold)
      : DEFAULT_GIANT_FILE_THRESHOLD_BYTES
  const safeMaxRetries = Math.max(0, Math.min(Number(maxRetries ?? DEFAULT_UPLOAD_MAX_RETRIES) || 0, 5))
  const delays =
    Array.isArray(retryDelaysMs) && retryDelaysMs.length > 0
      ? retryDelaysMs
      : DEFAULT_UPLOAD_RETRY_DELAYS_MS
  const safeHashMin = Math.max(0, Number(hashMinBytes ?? DEFAULT_HASH_MIN_BYTES) || 0)
  const safeHashMax = Math.max(safeHashMin, Number(hashMaxBytes ?? DEFAULT_HASH_MAX_BYTES) || DEFAULT_HASH_MAX_BYTES)

  const uploadedSlots = new Array(total).fill(null)
  const errorSlots = new Array(total).fill(null)
  let completed = 0
  let uploadedCount = 0
  let uploadedNewCount = 0
  let skippedExistingCount = 0
  let instantDedupedCount = 0
  let failedCount = 0

  const makeId = (index) =>
    typeof generateLocalId === 'function'
      ? generateLocalId(index)
      : `up_${Date.now()}_${index}_${Math.random().toString(36).slice(2, 7)}`

  const emitProgress = (batchIndex, currentFile, extra = {}) => {
    const percent = total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 100
    onProgress?.({
      phase: 'uploading',
      completed,
      total,
      percent,
      uploaded: uploadedCount,
      uploadedCount,
      uploadedNewCount,
      skippedExistingCount,
      instantDedupedCount,
      failed: failedCount,
      failedCount,
      batchIndex,
      batchCount: batches.length,
      currentFile,
      ...extra,
    })
  }

  const metaResolver =
    typeof resolveFileMetaFn === 'function'
      ? resolveFileMetaFn
      : (file) => resolveProjectUploadMeta(file, null)

  // Flatten partitioned batches while retaining each entry's batchIndex & metadata
  const allEntries = []
  for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
    for (const item of batches[batchIndex]) {
      allEntries.push({
        file: item.file,
        index: item.index,
        batchIndex,
        localId: makeId(item.index),
        meta: metaResolver(item.file, item.index),
        sha256: null,
      })
    }
  }

  const markEntryDone = (entry, uploadedFile, resolution) => {
    uploadedSlots[entry.index] = uploadedFile
    uploadedCount += 1
    if (resolution === 'already_exists') {
      skippedExistingCount += 1
    } else if (resolution === 'instant_deduped') {
      instantDedupedCount += 1
    } else {
      uploadedNewCount += 1
    }
    completed += 1
    onFileStatus?.({
      localId: entry.localId,
      file: entry.file,
      index: entry.index,
      total,
      batchIndex: entry.batchIndex,
      batchCount: batches.length,
      status: 'done',
      resolution,
      uploadedFile,
    })
  }

  const markEntryError = (entry, err) => {
    const message = normalizeUploadErrorMessage(err, maxFileBytes)
    errorSlots[entry.index] = { file: entry.file, index: entry.index, error: err, message }
    failedCount += 1
    completed += 1
    onFileStatus?.({
      localId: entry.localId,
      file: entry.file,
      index: entry.index,
      total,
      batchIndex: entry.batchIndex,
      batchCount: batches.length,
      status: 'error',
      error: err,
      message,
    })
  }

  const applyInstantResult = (entry, res) => {
    if (!res) return false
    if (res.status === 'already_exists' && res.file) {
      markEntryDone(entry, res.file, 'already_exists')
      return true
    }
    if (res.status === 'instant_deduped' && res.file) {
      markEntryDone(entry, res.file, 'instant_deduped')
      return true
    }
    if (res.status === 'quota_exceeded') {
      const quotaErr = new Error(res.error || '项目存储空间已达到上限')
      quotaErr.status = 413
      quotaErr.code = 'project_storage_quota_exceeded'
      markEntryError(entry, quotaErr)
      return true
    }
    return false
  }

  // Separate immediately oversized files when instant-check is enabled so we don't hash or check them
  const useInstantCheck = typeof instantCheckFn === 'function' && allEntries.length > 0
  let pendingEntries = allEntries

  if (useInstantCheck) {
    const checkable = []
    for (const entry of allEntries) {
      if (maxFileBytes > 0 && Number(entry.file?.size) > maxFileBytes) {
        const sizeErr = new Error(`单文件超过上限（最大 ${formatLimitMb(maxFileBytes)}）`)
        sizeErr.status = 413
        sizeErr.code = 'file_too_large'
        markEntryError(entry, sizeErr)
        emitProgress(entry.batchIndex, entry.file)
      } else {
        checkable.push(entry)
      }
    }

    // Pass 1: Zero-CPU (filename, relativePath, bytes) instant resume skip
    if (checkable.length > 0) {
      emitProgress(0, checkable[0].file, { phase: 'checking' })
      const pass1Map = await runChunkedInstantCheck(
        instantCheckFn,
        checkable,
        instantCheckBatchSize,
        { includeSha256: false },
      )
      const afterPass1 = []
      let resolvedInPass1 = 0
      for (const entry of checkable) {
        if (applyInstantResult(entry, pass1Map.get(String(entry.index)))) {
          resolvedInPass1 += 1
        } else {
          afterPass1.push(entry)
        }
      }
      if (resolvedInPass1 > 0) {
        emitProgress(0, afterPass1[0]?.file ?? checkable[checkable.length - 1].file, {
          phase: afterPass1.length > 0 ? 'uploading' : 'done',
        })
      }
      pendingEntries = afterPass1
    } else {
      pendingEntries = []
    }

    // Pass 2: Bounded browser SHA-256 (1 MB..64 MB) for same-project server dedup & in-batch dedup
    if (pendingEntries.length > 0) {
      const subtle = cryptoSubtle === undefined ? globalThis.crypto?.subtle : cryptoSubtle
      if (subtle && typeof subtle.digest === 'function') {
        const hashable = pendingEntries.filter(
          (entry) => entry.meta.bytes >= safeHashMin && entry.meta.bytes <= safeHashMax,
        )
        if (hashable.length > 0) {
          let hashedCount = 0
          let lastHashEmitAt = 0
          const hashedEntries = []
          for (const entry of hashable) {
            const now = Date.now()
            if (hashedCount === 0 || now - lastHashEmitAt >= 120) {
              lastHashEmitAt = now
              emitProgress(entry.batchIndex, entry.file, {
                phase: 'hashing',
                hashedCount,
                hashTotal: hashable.length,
              })
            }
            const digest = await computeFileSha256(entry.file, subtle)
            hashedCount += 1
            if (digest) {
              entry.sha256 = digest
              hashedEntries.push(entry)
            }
          }
          emitProgress(hashable[hashable.length - 1].batchIndex, hashable[hashable.length - 1].file, {
            phase: 'hashing',
            hashedCount,
            hashTotal: hashable.length,
          })

          if (hashedEntries.length > 0) {
            const pass2Map = await runChunkedInstantCheck(
              instantCheckFn,
              hashedEntries,
              instantCheckBatchSize,
              { includeSha256: true },
            )
            const afterPass2 = []
            let resolvedInPass2 = 0
            for (const entry of pendingEntries) {
              if (entry.sha256 && applyInstantResult(entry, pass2Map.get(String(entry.index)))) {
                resolvedInPass2 += 1
              } else {
                afterPass2.push(entry)
              }
            }
            if (resolvedInPass2 > 0) {
              emitProgress(0, afterPass2[0]?.file ?? hashedEntries[hashedEntries.length - 1].file, {
                phase: afterPass2.length > 0 ? 'uploading' : 'done',
              })
            }
            pendingEntries = afterPass2
          }
        }
      }
    }
  }

  // Group identical-SHA256 files within the remaining upload queue:
  // upload the first occurrence (leader), then instant-dedup all duplicate followers in 0 network bytes!
  const followersByHashKey = new Map()
  const primaryEntries = []
  if (useInstantCheck) {
    const seenLeaderKey = new Set()
    for (const entry of pendingEntries) {
      if (entry.sha256) {
        const hashKey = `${entry.sha256}:${entry.meta.bytes}`
        if (seenLeaderKey.has(hashKey)) {
          followersByHashKey.get(hashKey).push(entry)
          continue
        }
        seenLeaderKey.add(hashKey)
        followersByHashKey.set(hashKey, [])
      }
      primaryEntries.push(entry)
    }
  } else {
    primaryEntries.push(...pendingEntries)
  }

  const uploadSingleEntry = async (entry) => {
    const { file, index, batchIndex, localId } = entry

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
            sha256: entry.sha256 || undefined,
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
      markEntryDone(entry, uploadedFile, 'uploaded')
      emitProgress(batchIndex, file)
      return true
    } catch (err) {
      markEntryError(entry, err)
      emitProgress(batchIndex, file)
      return false
    }
  }

  const processEntryWithFollowers = async (entry) => {
    const ok = await uploadSingleEntry(entry)
    if (!useInstantCheck || !entry.sha256) return
    const hashKey = `${entry.sha256}:${entry.meta.bytes}`
    const followers = followersByHashKey.get(hashKey)
    if (!followers || followers.length === 0) return
    followersByHashKey.delete(hashKey)

    if (ok) {
      const dedupMap = await runChunkedInstantCheck(
        instantCheckFn,
        followers,
        instantCheckBatchSize,
        { includeSha256: true },
      )
      for (const follower of followers) {
        if (applyInstantResult(follower, dedupMap.get(String(follower.index)))) {
          emitProgress(follower.batchIndex, follower.file)
        } else {
          // Safe fallback if server requested full upload for any follower
          await uploadSingleEntry(follower)
        }
      }
      return
    }

    // Leader failed: promote next follower as leader so remaining duplicates are never dropped
    const [nextLeader, ...restFollowers] = followers
    if (restFollowers.length > 0) {
      followersByHashKey.set(hashKey, restFollowers)
    }
    await processEntryWithFollowers(nextLeader)
  }

  // Adaptive concurrency pools:
  // - Normal & medium-large files (<= 100 MB): run at concurrency = 4 (streaming backend handles safely)
  // - Giant files (> 100 MB): run at giantFileConcurrency = 2 to protect 1Gi pod RAM
  const normalEntries = []
  const giantEntries = []
  for (const entry of primaryEntries) {
    const fileBytes = Math.max(0, Number(entry.file?.size) || 0)
    if (fileBytes > safeGiantThreshold) {
      giantEntries.push(entry)
    } else {
      normalEntries.push(entry)
    }
  }

  const runPool = async (poolEntries, limit) => {
    if (poolEntries.length === 0) return
    let cursor = 0
    const runWorker = async () => {
      while (cursor < poolEntries.length) {
        const entry = poolEntries[cursor]
        cursor += 1
        await processEntryWithFollowers(entry)
      }
    }
    const workerCount = Math.min(Math.max(1, limit), poolEntries.length)
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
  }

  await runPool(normalEntries, safeConcurrency)
  await runPool(giantEntries, safeGiantConcurrency)

  const uploaded = uploadedSlots.filter((item) => item !== null)
  const errors = errorSlots.filter((item) => item !== null)
  const summary = formatUploadFailureSummary(uploaded, errors, maxFileBytes)
  const completionSummary = formatUploadCompletionSummary(
    { uploaded, errors, total, skippedExistingCount, instantDedupedCount, uploadedNewCount },
    { maxFileBytes },
  )

  return {
    uploaded,
    errors,
    batches: batches.length,
    total,
    skippedExistingCount,
    instantDedupedCount,
    uploadedNewCount,
    summary,
    completionSummary,
  }
}

export function selectResumableDropProjectCandidates(
  projects,
  {
    nowMs = Date.now(),
    windowMs = DEFAULT_RESUME_WINDOW_MS,
    requireManualRelease = true,
  } = {},
) {
  if (!Array.isArray(projects) || projects.length === 0) return []
  const safeWindow = Math.max(0, Number(windowMs) || DEFAULT_RESUME_WINDOW_MS)
  const cutoffMs = nowMs - safeWindow

  return projects
    .filter((p) => {
      if (!p || !p.id || p.purgedAt) return false
      if (!RESUMABLE_DROP_STATUSES.has(String(p.status || 'open'))) return false
      if (requireManualRelease && p.deliveryReleaseMode !== 'manual_release') return false
      const updatedMs = Date.parse(p.updatedAt || '') || 0
      const createdMs = Date.parse(p.createdAt || '') || 0
      const latestMs = Math.max(updatedMs, createdMs)
      return latestMs >= cutoffMs
    })
    .sort((a, b) => {
      const aMs = Math.max(Date.parse(a.updatedAt || '') || 0, Date.parse(a.createdAt || '') || 0)
      const bMs = Math.max(Date.parse(b.updatedAt || '') || 0, Date.parse(b.createdAt || '') || 0)
      return bMs - aMs
    })
}

export async function findResumableDropProject({
  projects,
  listFilesFn,
  nowMs = Date.now(),
  windowMs = DEFAULT_RESUME_WINDOW_MS,
  requireManualRelease = true,
  maxProbeCandidates = 3,
} = {}) {
  const candidates = selectResumableDropProjectCandidates(projects, {
    nowMs,
    windowMs,
    requireManualRelease,
  })
  const probeLimit = Math.min(candidates.length, Math.max(1, Number(maxProbeCandidates) || 3))

  for (let i = 0; i < probeLimit; i += 1) {
    const project = candidates[i]
    let files = null
    if (Array.isArray(project.files)) {
      files = project.files
    } else if (typeof listFilesFn === 'function') {
      try {
        const res = await listFilesFn(project.id)
        files = Array.isArray(res) ? res : Array.isArray(res?.files) ? res.files : []
      } catch {
        continue
      }
    }
    if (!Array.isArray(files)) continue
    const inputFiles = files.filter(
      (f) => f && f.area === 'inputs' && !String(f.filename || '').startsWith('.ar-'),
    )
    if (inputFiles.length >= 1) {
      const existingTotalBytes = inputFiles.reduce(
        (sum, f) => sum + Math.max(0, Number(f.bytes ?? f.size ?? 0) || 0),
        0,
      )
      return {
        project,
        existingFileCount: inputFiles.length,
        existingTotalBytes,
      }
    }
  }

  return null
}
