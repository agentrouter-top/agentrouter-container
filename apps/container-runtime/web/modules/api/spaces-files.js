// Unified Workspace Tree, Shared Spaces & V5 Personal Material Space HTTP API helpers.

import { normalizeRelativePath, sanitizePathSegment } from '../folder-drop.js'
import {
  DEFAULT_MAX_BATCH_BYTES,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_UPLOAD_BATCH_SIZE,
  DEFAULT_UPLOAD_CONCURRENCY,
  isRetryableUploadError,
  uploadFilesInBatches,
} from '../resumable-uploader.js'
import {
  apiFetch,
  apiFetchWithRetry,
  buildApiError,
  createAbortError,
  generateIdempotencyKey,
  pickRetryOpts,
} from './http-core.js'

// ---- Unified Workspace File Space Tree & Shared Spaces API ----

export async function getWorkspaceTree({ includeArchived = false } = {}) {
  const qs = includeArchived ? '?includeArchived=1' : ''
  return apiFetch(`/api/container/v1/workspace/tree${qs}`)
}

export async function getSharedSpaces() {
  return apiFetch('/api/container/v1/spaces/shared')
}

export async function uploadSharedFile(file, opts = {}) {
  const safeName = sanitizePathSegment(
    opts.filename || file?.uploadName || file?.name || 'shared-file.bin',
    'shared-file.bin',
  )
  const safePrefix = opts.prefix
    ? String(opts.prefix).replace(/^[/\\]+|[/\\]+$/g, '').replace(/\.\.+/g, '_')
    : ''
  const rawRelPath =
    opts.path ||
    file?.uploadRelativePath ||
    file?.relativePath ||
    (safePrefix ? `${safePrefix}/${safeName}` : safeName)
  const relPath = normalizeRelativePath(rawRelPath, safeName)
  const headers = {
    'Content-Type': 'application/octet-stream',
    'X-Space-Path': encodeURIComponent(relPath),
    'X-Space-Filename': encodeURIComponent(safeName),
    'X-Space-Mime-Type': file.type || 'application/octet-stream',
  }
  if (opts.description) {
    headers['X-Space-Description'] = encodeURIComponent(String(opts.description))
  }
  if (Array.isArray(opts.tags) && opts.tags.length > 0) {
    headers['X-Space-Tags'] = encodeURIComponent(opts.tags.join(','))
  }
  return apiFetch('/api/container/v1/spaces/shared/files', {
    method: 'POST',
    headers,
    body: file,
  })
}

export async function uploadSharedFiles(
  files,
  {
    prefix = null,
    batchSize = DEFAULT_UPLOAD_BATCH_SIZE,
    concurrency = DEFAULT_UPLOAD_CONCURRENCY,
    maxBatchBytes = DEFAULT_MAX_BATCH_BYTES,
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    onFileStatus,
    onProgress,
  } = {},
) {
  return uploadFilesInBatches(
    files,
    (file) => uploadSharedFile(file, { prefix }),
    {
      batchSize,
      concurrency,
      maxBatchBytes,
      maxFileBytes,
      generateLocalId: () => generateIdempotencyKey('shup'),
      onFileStatus,
      onProgress,
    },
  )
}

export async function deleteSharedFile(fileId) {
  return apiFetch(`/api/container/v1/spaces/shared/files/${encodeURIComponent(fileId)}`, {
    method: 'DELETE',
  })
}

export async function promoteProjectFileToShared(projectId, fileId, opts = {}) {
  return apiFetch(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/promote`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts),
    },
  )
}

export function sharedFileContentUrl(fileId, inline = false) {
  const base = `/api/container/v1/spaces/shared/files/${encodeURIComponent(fileId)}/content`
  return inline ? `${base}?inline=1` : base
}

export function sharedFileExportUrl(fileId, format = 'docx') {
  const base = `/api/container/v1/spaces/shared/files/${encodeURIComponent(fileId)}/export`
  return `${base}?format=${encodeURIComponent(format)}`
}

export async function fetchSharedFileArrayBuffer(fileId) {
  const res = await fetch(sharedFileContentUrl(fileId, true), {
    credentials: 'same-origin',
  })
  if (!res.ok) {
    throw new Error(`加载共享空间文件失败 (${res.status})`)
  }
  return res.arrayBuffer()
}

export async function fetchSharedFileText(fileId) {
  const buf = await fetchSharedFileArrayBuffer(fileId)
  return new TextDecoder('utf-8').decode(buf)
}

// ---- Personal Material Space (个人资料空间) ----

function resolvePersonalSpaceUploadMeta(file, opts = {}) {
  const safeName = sanitizePathSegment(
    opts.filename || file?.uploadName || file?.name || 'upload.bin',
    'upload.bin',
  )
  const safePrefix = opts.prefix
    ? String(opts.prefix).replace(/^[/\\]+|[/\\]+$/g, '').replace(/\.\.+/g, '_')
    : ''
  const rawRelPath =
    opts.path ||
    opts.relativePath ||
    file?.uploadRelativePath ||
    file?.relativePath ||
    file?.webkitRelativePath ||
    (safePrefix ? `${safePrefix}/${safeName}` : safeName)
  const relativePath = normalizeRelativePath(
    safePrefix && !rawRelPath.startsWith(`${safePrefix}/`) && !opts.path && !opts.relativePath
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

export async function listPersonalSpaceFiles(opts = {}) {
  return apiFetchWithRetry('/api/personal-space/files', pickRetryOpts(opts))
}

export async function uploadPersonalSpaceFile(file, opts = {}) {
  const meta = resolvePersonalSpaceUploadMeta(file, opts)
  const headers = {
    'Content-Type': 'application/octet-stream',
    'X-Space-Path': encodeURIComponent(meta.relativePath),
    'X-Space-Filename': encodeURIComponent(meta.filename),
    'X-Space-Mime-Type': meta.mimeType,
  }
  if (opts.description) {
    headers['X-Space-Description'] = encodeURIComponent(String(opts.description))
  }
  if (Array.isArray(opts.tags) && opts.tags.length > 0) {
    headers['X-Space-Tags'] = encodeURIComponent(opts.tags.join(','))
  }
  return apiFetchWithRetry('/api/personal-space/upload', {
    method: 'POST',
    headers,
    body: file,
    ...pickRetryOpts(opts),
  })
}

export async function uploadPersonalSpaceFiles(
  files,
  {
    prefix = null,
    description = undefined,
    tags = undefined,
    multipart = false,
    batchSize = DEFAULT_UPLOAD_BATCH_SIZE,
    concurrency = DEFAULT_UPLOAD_CONCURRENCY,
    maxBatchBytes = DEFAULT_MAX_BATCH_BYTES,
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    maxRetries = 2,
    retryDelaysMs = undefined,
    sleepFn = undefined,
    signal = undefined,
    onFileStatus,
    onProgress,
  } = {},
) {
  const list = Array.from(files || []).filter(Boolean)
  if (signal?.aborted) {
    throw createAbortError()
  }

  if (multipart && typeof FormData === 'function') {
    const formData = new FormData()
    for (const file of list) {
      const meta = resolvePersonalSpaceUploadMeta(file, { prefix })
      formData.append('files', file, meta.filename)
      formData.append('relativePaths', meta.relativePath)
    }
    if (description) formData.append('description', String(description))
    if (Array.isArray(tags) && tags.length > 0) formData.append('tags', tags.join(','))
    const res = await apiFetchWithRetry('/api/personal-space/upload', {
      method: 'POST',
      body: formData,
      signal,
      retries: maxRetries,
      retryDelaysMs,
      sleepFn,
    })
    const uploaded = Array.isArray(res?.uploaded) ? res.uploaded : res?.file ? [res.file] : []
    const errors = (Array.isArray(res?.errors) ? res.errors : []).map((errItem, idx) => ({
      id: generateIdempotencyKey('ps_err'),
      index: idx,
      path: String(errItem?.path || ''),
      filename: String(errItem?.path || '').split('/').pop() || '未知文件',
      bytes: Number(errItem?.bytes || 0),
      code: String(errItem?.code || 'upload_failed'),
      message: String(errItem?.message || '上传失败'),
      retryable: errItem?.code !== 'file_too_large' && errItem?.code !== 'payload_too_large',
    }))
    return {
      file: uploaded[0] || null,
      uploaded,
      errors,
      total: list.length,
      totalFiles: Number(res?.totalFiles ?? uploaded.length),
      batches: 1,
    }
  }

  const result = await uploadFilesInBatches(
    list,
    (file) => {
      if (signal?.aborted) {
        return Promise.reject(createAbortError())
      }
      return uploadPersonalSpaceFile(file, {
        prefix,
        description,
        tags,
        signal,
      })
    },
    {
      batchSize,
      concurrency,
      maxBatchBytes,
      maxFileBytes,
      maxRetries,
      retryDelaysMs,
      ...(sleepFn ? { sleepFn } : {}),
      generateLocalId: () => generateIdempotencyKey('psup'),
      resolveFileMetaFn: (file) => resolvePersonalSpaceUploadMeta(file, { prefix }),
      onFileStatus,
      onProgress,
    },
  )

  const normalizedErrors = (Array.isArray(result.errors) ? result.errors : []).map((item) => {
    const meta = resolvePersonalSpaceUploadMeta(item.file, { prefix })
    return {
      ...item,
      id: generateIdempotencyKey('ps_err'),
      filename: meta.filename,
      path: meta.relativePath,
      bytes: meta.bytes,
      code: String(item?.error?.code || (item?.error?.status === 413 ? 'file_too_large' : 'upload_failed')),
      retryable: isRetryableUploadError(item?.error),
    }
  })

  return {
    ...result,
    file: result.uploaded[0] || null,
    errors: normalizedErrors,
  }
}

export async function deletePersonalSpaceFile(fileId, opts = {}) {
  return apiFetchWithRetry(`/api/personal-space/files/${encodeURIComponent(fileId)}`, {
    method: 'DELETE',
    ...pickRetryOpts(opts),
  })
}

export function buildPersonalSpaceContentUrl(fileId, { download = false } = {}) {
  const base = `/api/personal-space/files/${encodeURIComponent(fileId)}/content`
  return download ? `${base}?download=1` : base
}

export function buildPersonalSpacePreviewPdfUrl(fileId) {
  return `/api/personal-space/files/${encodeURIComponent(fileId)}/preview-pdf`
}

export async function fetchPersonalSpaceFileArrayBuffer(fileId, opts = {}) {
  const res = await fetch(buildPersonalSpaceContentUrl(fileId), {
    credentials: 'same-origin',
    ...(opts?.signal ? { signal: opts.signal } : {}),
  })
  if (!res.ok) {
    throw buildApiError(res.status, false, `加载个人空间文件失败 (${res.status})`)
  }
  return res.arrayBuffer()
}

export async function fetchPersonalSpacePreviewPdfArrayBuffer(fileId, opts = {}) {
  const res = await fetch(buildPersonalSpacePreviewPdfUrl(fileId), {
    credentials: 'same-origin',
    ...(opts?.signal ? { signal: opts.signal } : {}),
  })
  if (!res.ok) {
    const contentType = res.headers?.get?.('content-type') || ''
    const isJson = contentType.includes('application/json')
    const data = isJson ? await res.json().catch(() => null) : await res.text().catch(() => '')
    throw buildApiError(res.status, isJson, data)
  }
  return res.arrayBuffer()
}

export async function fetchPersonalSpaceFileText(fileId, opts = {}) {
  const buf = await fetchPersonalSpaceFileArrayBuffer(fileId, opts)
  return new TextDecoder('utf-8').decode(buf)
}

export async function linkPersonalSpaceFileToProject(projectId, spaceFileId, opts = {}) {
  return apiFetchWithRetry(`/api/projects/${encodeURIComponent(projectId)}/files/import-shared`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ spaceFileId }),
    ...pickRetryOpts(opts),
  })
}
