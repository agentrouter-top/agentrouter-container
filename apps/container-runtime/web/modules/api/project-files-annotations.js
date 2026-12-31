// Project file upload/download/preview, intake notifications, annotations & draft save API helpers.

import {
  DEFAULT_MAX_BATCH_BYTES,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_UPLOAD_BATCH_SIZE,
  DEFAULT_UPLOAD_CONCURRENCY,
  resolveProjectUploadMeta,
  uploadFilesInBatches,
} from '../resumable-uploader.js'
import { apiFetch, buildApiError, generateIdempotencyKey } from './http-core.js'

export async function deleteProjectFile(projectId, fileId) {
  return apiFetch(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}`,
    { method: 'DELETE' },
  )
}

export async function importSharedFileToProject(projectId, spaceFileId) {
  return apiFetch(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/files/import-shared`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ spaceFileId }),
    },
  )
}

export async function listProjectFiles(projectId) {
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/files`)
}

export async function instantCheckProjectFiles(projectId, items) {
  return apiFetch(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/files/instant-check`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: Array.isArray(items) ? items : [] }),
    },
  )
}

export async function presignProjectFile(projectId, fileOrMeta, prefix = null, options = {}) {
  const isPlainMeta =
    Boolean(fileOrMeta) &&
    typeof fileOrMeta === 'object' &&
    !('size' in fileOrMeta) &&
    ('filename' in fileOrMeta || 'bytes' in fileOrMeta)
  const mergedOptions = isPlainMeta
    ? {
        filename: fileOrMeta.filename,
        relativePath: fileOrMeta.relativePath,
        sha256: fileOrMeta.sha256,
        area: fileOrMeta.area,
        ...options,
      }
    : options
  const meta = resolveProjectUploadMeta(
    isPlainMeta
      ? {
          name: mergedOptions.filename,
          size: fileOrMeta.bytes,
          type: fileOrMeta.mimeType,
        }
      : fileOrMeta,
    prefix,
    mergedOptions,
  )
  const payload = {
    filename: meta.filename,
    relativePath: meta.relativePath,
    mimeType: meta.mimeType,
    bytes: meta.bytes,
    ...(mergedOptions.sha256 ? { sha256: String(mergedOptions.sha256).toLowerCase() } : {}),
    ...(mergedOptions.area ? { area: String(mergedOptions.area) } : {}),
    ...(mergedOptions.lifecycleBucket || mergedOptions.bucket
      ? { lifecycleBucket: String(mergedOptions.lifecycleBucket || mergedOptions.bucket) }
      : {}),
    ...(mergedOptions.collisionMode || mergedOptions.collision
      ? { collisionMode: String(mergedOptions.collisionMode || mergedOptions.collision) }
      : {}),
    ...(mergedOptions.replaceFileId ? { replaceFileId: String(mergedOptions.replaceFileId) } : {}),
  }
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/files/presign`, {
    method: 'POST',
    ...(mergedOptions.signal ? { signal: mergedOptions.signal } : {}),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
}

export async function completePresignedProjectFile(
  projectId,
  { uploadToken, sha256 } = {},
  options = {},
) {
  return apiFetch(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/files/presign/complete`,
    {
      method: 'POST',
      ...(options.signal ? { signal: options.signal } : {}),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        uploadToken: String(uploadToken || ''),
        ...(sha256 ? { sha256: String(sha256).toLowerCase() } : {}),
      }),
    },
  )
}

const VALID_INTAKE_NOTIFY_ENTRIES = new Set(['concierge_drop', 'drop', 'workspace'])

export async function notifyProjectIntake(
  projectId,
  { batchId, fileCount = 0, totalBytes = 0, entry = 'concierge_drop' } = {},
) {
  const safeBatchId = String(batchId || '').trim() || generateIdempotencyKey('intake')
  const safeFileCount = Math.max(0, Math.min(100_000, Math.floor(Number(fileCount) || 0)))
  const safeTotalBytes = Math.max(0, Math.floor(Number(totalBytes) || 0))
  const safeEntry = VALID_INTAKE_NOTIFY_ENTRIES.has(entry) ? entry : 'concierge_drop'
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/intake-notify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      batchId: safeBatchId,
      fileCount: safeFileCount,
      totalBytes: safeTotalBytes,
      entry: safeEntry,
    }),
  })
}

export async function notifyMaterialsLanded(
  projectId,
  { batchId, destination = 'project', destinationLabel = '', files = [], folderNames = [] } = {},
) {
  const safeBatchId = String(batchId || '').trim() || generateIdempotencyKey('drop')
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/intake-landed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      batchId: safeBatchId,
      destination: destination === 'personal_space' ? 'personal_space' : 'project',
      ...(destinationLabel ? { destinationLabel: String(destinationLabel).slice(0, 120) } : {}),
      files: Array.isArray(files) ? files : [],
      folderNames: Array.isArray(folderNames) ? folderNames : [],
    }),
  })
}

export async function uploadProjectFile(projectId, file, prefix = null, options = {}) {
  const { filename: safeName, relativePath: relPath, mimeType } = resolveProjectUploadMeta(
    file,
    prefix,
    options,
  )
  const headers = {
    'Content-Type': 'application/octet-stream',
    'X-Sandbox-Path': encodeURIComponent(relPath),
    'X-Sandbox-Filename': encodeURIComponent(safeName),
    'X-Sandbox-Mime-Type': mimeType,
  }
  if (options.area) {
    headers['X-Sandbox-Area'] = String(options.area)
  }
  if (options.lifecycleBucket || options.bucket) {
    headers['X-Sandbox-Bucket'] = String(options.lifecycleBucket || options.bucket)
  }
  if (options.collisionMode || options.collision) {
    headers['X-Sandbox-Collision'] = String(options.collisionMode || options.collision)
  }
  if (options.sha256) {
    headers['X-Sandbox-Sha256'] = String(options.sha256)
  }
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/files`, {
    method: 'POST',
    ...(options.signal ? { signal: options.signal } : {}),
    headers,
    body: file,
  })
}

export async function uploadProjectFiles(
  projectId,
  files,
  {
    prefix = null,
    area = undefined,
    batchSize = DEFAULT_UPLOAD_BATCH_SIZE,
    concurrency = DEFAULT_UPLOAD_CONCURRENCY,
    maxBatchBytes = DEFAULT_MAX_BATCH_BYTES,
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    enableInstantCheck = true,
    onFileStatus,
    onProgress,
  } = {},
) {
  return uploadFilesInBatches(
    files,
    (file, ctx) =>
      uploadProjectFile(projectId, file, prefix, {
        ...(area ? { area } : {}),
        ...(ctx?.sha256 ? { sha256: ctx.sha256 } : {}),
      }),
    {
      batchSize,
      concurrency,
      maxBatchBytes,
      maxFileBytes,
      generateLocalId: () => generateIdempotencyKey('up'),
      resolveFileMetaFn: (file) => resolveProjectUploadMeta(file, prefix),
      instantCheckFn: enableInstantCheck ? (items) => instantCheckProjectFiles(projectId, items) : null,
      onFileStatus,
      onProgress,
    },
  )
}

export function buildFileDownloadUrl(projectId, fileId, { inline = false } = {}) {
  const base = `/api/container/v1/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/download`
  return inline ? `${base}?inline=1` : base
}

export function buildFilePreviewPdfUrl(projectId, fileId) {
  return `/api/container/v1/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/preview-pdf`
}

export function buildFileExportUrl(projectId, fileId, format = 'docx') {
  const base = `/api/container/v1/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/export`
  return `${base}?format=${encodeURIComponent(format)}`
}

export async function fetchFileArrayBuffer(projectId, fileId, opts = {}) {
  const res = await fetch(buildFileDownloadUrl(projectId, fileId), {
    credentials: 'same-origin',
    cache: 'no-cache',
    ...(opts?.signal ? { signal: opts.signal } : {}),
  })
  if (!res.ok) {
    throw new Error(`加载文件失败 (${res.status})`)
  }
  return res.arrayBuffer()
}

export async function fetchFilePreviewPdfArrayBuffer(projectId, fileId, opts = {}) {
  const res = await fetch(buildFilePreviewPdfUrl(projectId, fileId), {
    credentials: 'same-origin',
    cache: 'no-cache',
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

export async function fetchFileText(projectId, fileId, opts = {}) {
  const buf = await fetchFileArrayBuffer(projectId, fileId, opts)
  return new TextDecoder('utf-8').decode(buf)
}

export async function fetchProjectFileLines(
  projectId,
  fileId,
  { startLine, endLine, headerLine } = {},
) {
  const qs = new URLSearchParams()
  if (startLine !== undefined && startLine !== null) qs.set('startLine', String(startLine))
  if (endLine !== undefined && endLine !== null) qs.set('endLine', String(endLine))
  if (headerLine !== undefined && headerLine !== null) qs.set('headerLine', String(headerLine))
  return apiFetch(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/lines?${qs.toString()}`,
  )
}

// ---- Project Annotations & Working-Draft Persistence ----

export async function listAnnotations(projectId, { targetId, status, batchId } = {}) {
  const qs = new URLSearchParams()
  if (targetId) qs.set('targetId', targetId)
  if (status) qs.set('status', status)
  if (batchId) qs.set('batchId', batchId)
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/annotations${suffix}`)
}

export async function createAnnotation(projectId, { anchor, presetId, comment, metadata }) {
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/annotations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      anchor,
      presetId,
      ...(comment !== undefined ? { comment } : {}),
      ...(metadata ? { metadata } : {}),
    }),
  })
}

export async function createAnnotationBatch(projectId, { items, summary }) {
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/annotations/batch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      items,
      ...(summary ? { summary } : {}),
    }),
  })
}

export async function updateAnnotation(projectId, annotationId, patch) {
  return apiFetch(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/annotations/${encodeURIComponent(annotationId)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    },
  )
}

export async function saveDraftFile(
  projectId,
  fileId,
  { content, expectedSha256, createWorkingCopy = true },
) {
  return apiFetch(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content,
        ...(expectedSha256 ? { expectedSha256 } : {}),
        createWorkingCopy: Boolean(createWorkingCopy),
      }),
    },
  )
}
