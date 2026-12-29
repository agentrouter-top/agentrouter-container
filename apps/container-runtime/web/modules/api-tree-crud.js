// REST API client helpers for Left-Sidebar File-Tree CRUD Overhaul (PR #89 / CONTRACT.md §1.5).
// Covers: folders, unified rename, batch move + undo, in-place replace & versions/rollback,
// 7-day soft-delete trash + restore + 2-step purge, read-only external mounts, and folder reuse.

import { apiFetch } from './api.js'
import { sanitizePathSegment } from './folder-drop.js'

const enc = (v) => encodeURIComponent(String(v ?? ''))

// ---- C. Folder Creation ----

export async function createProjectFolder(projectId, { bucket, parentPath = '', name } = {}) {
  return apiFetch(`/api/container/v1/projects/${enc(projectId)}/folders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      bucket: String(bucket || 'input'),
      parentPath: String(parentPath || ''),
      name: String(name || '').trim(),
    }),
  })
}

// ---- D. Unified Inline Rename (File OR Folder) ----

export async function renameProjectNode(projectId, payload = {}) {
  const body =
    payload.kind === 'folder'
      ? {
          kind: 'folder',
          bucket: String(payload.bucket || 'input'),
          folderPath: String(payload.folderPath || ''),
          newName: String(payload.newName || '').trim(),
        }
      : {
          kind: 'file',
          fileId: String(payload.fileId || ''),
          newName: String(payload.newName || '').trim(),
        }
  return apiFetch(`/api/container/v1/projects/${enc(projectId)}/nodes/rename`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

// ---- E. Batch Intra-Project Move & 5s Undo ----

export async function moveProjectNodes(
  projectId,
  { items = [], targetBucket, targetFolderPath = '', collisionStrategy = 'copy' } = {},
) {
  return apiFetch(`/api/container/v1/projects/${enc(projectId)}/nodes/move`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      items: Array.isArray(items) ? items : [],
      targetBucket: String(targetBucket || 'input'),
      targetFolderPath: String(targetFolderPath || ''),
      collisionStrategy: collisionStrategy === 'reject' ? 'reject' : 'copy',
    }),
  })
}

export async function undoProjectNodesMove(projectId, undoSnapshot = []) {
  return apiFetch(`/api/container/v1/projects/${enc(projectId)}/nodes/move/undo`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      undoSnapshot: Array.isArray(undoSnapshot) ? undoSnapshot : [],
    }),
  })
}

// ---- G. In-Place Replace & File Version History / Rollback ----

export async function replaceProjectFile(
  projectId,
  fileId,
  file,
  { filename, mimeType, sha256, versionNote, signal } = {},
) {
  const safeName = sanitizePathSegment(
    filename || file?.uploadName || file?.name || 'replacement.bin',
    'replacement.bin',
  )
  const resolvedMime = String(mimeType || file?.type || 'application/octet-stream').trim() || 'application/octet-stream'
  const headers = {
    'Content-Type': 'application/octet-stream',
    'X-Sandbox-Filename': encodeURIComponent(safeName),
    'X-Sandbox-Mime-Type': resolvedMime,
  }
  if (sha256) headers['X-Sandbox-Sha256'] = String(sha256)
  if (versionNote) headers['X-Sandbox-Version-Note'] = encodeURIComponent(String(versionNote))

  return apiFetch(`/api/container/v1/projects/${enc(projectId)}/files/${enc(fileId)}/replace`, {
    method: 'POST',
    ...(signal ? { signal } : {}),
    headers,
    body: file,
  })
}

export async function listFileVersions(projectId, fileId) {
  return apiFetch(`/api/container/v1/projects/${enc(projectId)}/files/${enc(fileId)}/versions`)
}

export async function getFileVersionDiff(projectId, fileId, { from = null, to = null } = {}, opts = {}) {
  const qs = new URLSearchParams()
  if (from) qs.set('from', String(from))
  if (to) qs.set('to', String(to))
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  return apiFetch(
    `/api/container/v1/projects/${enc(projectId)}/files/${enc(fileId)}/versions/diff${suffix}`,
    opts?.signal ? { signal: opts.signal } : {},
  )
}

export async function rollbackFileVersion(projectId, fileId, versionId) {
  return apiFetch(
    `/api/container/v1/projects/${enc(projectId)}/files/${enc(fileId)}/versions/${enc(versionId)}/rollback`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    },
  )
}

// ---- H. 7-Day Soft-Delete Trash, Restore & 2-Step Permanent Purge ----

export async function softDeleteProjectNodes(projectId, items = []) {
  return apiFetch(`/api/container/v1/projects/${enc(projectId)}/trash`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      items: Array.isArray(items) ? items : [],
    }),
  })
}

export async function listProjectTrash(projectId) {
  return apiFetch(`/api/container/v1/projects/${enc(projectId)}/trash`)
}

export async function restoreProjectTrash(projectId, payload = {}) {
  const body = {}
  if (payload.trashBatchId) body.trashBatchId = String(payload.trashBatchId)
  else if (payload.restoreAll) body.restoreAll = true
  else if (Array.isArray(payload.entryIds)) body.entryIds = payload.entryIds.map(String)
  return apiFetch(`/api/container/v1/projects/${enc(projectId)}/trash/restore`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

export async function purgeProjectTrash(projectId, { entryIds, emptyAll = false } = {}) {
  const body = { confirmPermanent: true }
  if (emptyAll) body.emptyAll = true
  else if (Array.isArray(entryIds)) body.entryIds = entryIds.map(String)
  return apiFetch(`/api/container/v1/projects/${enc(projectId)}/trash`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

// ---- I. Read-Only External Mounts (`外部引用`) ----

export async function listProjectExternalRefs(projectId) {
  return apiFetch(`/api/container/v1/projects/${enc(projectId)}/external-refs`)
}

export async function getProjectExternalRefCatalog(projectId) {
  return apiFetch(`/api/container/v1/projects/${enc(projectId)}/external-refs/catalog`)
}

export async function mountProjectExternalRef(projectId, payload = {}) {
  return apiFetch(`/api/container/v1/projects/${enc(projectId)}/external-refs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sourceKind: payload.sourceKind === 'project' ? 'project' : 'personal_space',
      ...(payload.sourceProjectId ? { sourceProjectId: String(payload.sourceProjectId) } : {}),
      targetType: payload.targetType === 'folder' ? 'folder' : 'file',
      ...(payload.sourceFileId ? { sourceFileId: String(payload.sourceFileId) } : {}),
      ...(payload.sourceFolderPath ? { sourceFolderPath: String(payload.sourceFolderPath) } : {}),
      ...(payload.displayName ? { displayName: String(payload.displayName) } : {}),
    }),
  })
}

export async function unmountProjectExternalRef(projectId, refId) {
  return apiFetch(`/api/container/v1/projects/${enc(projectId)}/external-refs/${enc(refId)}`, {
    method: 'DELETE',
  })
}

export async function listExternalRefFiles(projectId, refId) {
  return apiFetch(`/api/container/v1/projects/${enc(projectId)}/external-refs/${enc(refId)}/files`)
}

export function buildExternalRefDownloadUrl(projectId, refId, fileId = null) {
  const base = `/api/container/v1/projects/${enc(projectId)}/external-refs/${enc(refId)}/download`
  return fileId ? `${base}?fileId=${enc(fileId)}` : base
}

export async function fetchExternalRefArrayBuffer(projectId, refId, fileId = null, opts = {}) {
  const res = await fetch(buildExternalRefDownloadUrl(projectId, refId, fileId), {
    credentials: 'same-origin',
    ...(opts?.signal ? { signal: opts.signal } : {}),
  })
  if (!res.ok) {
    const err = new Error(res.status === 410 ? '外部引用源文件已被移除或清理' : `加载外部引用失败 (${res.status})`)
    err.status = res.status
    err.code = res.status === 410 ? 'external_ref_stale' : 'external_ref_fetch_failed'
    throw err
  }
  return res.arrayBuffer()
}

export async function fetchExternalRefText(projectId, refId, fileId = null, opts = {}) {
  const buf = await fetchExternalRefArrayBuffer(projectId, refId, fileId, opts)
  return new TextDecoder('utf-8').decode(buf)
}

// ---- J. Software-Engineering Folder Reuse ----

export async function extractFolderToProject(
  projectId,
  { bucket, folderPath, newProjectTitle, mode = 'copy' } = {},
) {
  return apiFetch(`/api/container/v1/projects/${enc(projectId)}/folders/extract-to-project`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      bucket: String(bucket || 'input'),
      folderPath: String(folderPath || ''),
      newProjectTitle: String(newProjectTitle || '').trim(),
      mode: mode === 'migrate' ? 'migrate' : 'copy',
    }),
  })
}

export async function promoteFolderToPersonalSpace(
  projectId,
  { bucket, folderPath, targetPersonalFolder, convertToMount = false } = {},
) {
  return apiFetch(`/api/container/v1/projects/${enc(projectId)}/folders/promote-to-personal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      bucket: String(bucket || 'input'),
      folderPath: String(folderPath || ''),
      ...(targetPersonalFolder ? { targetPersonalFolder: String(targetPersonalFolder).trim() } : {}),
      convertToMount: Boolean(convertToMount),
    }),
  })
}
