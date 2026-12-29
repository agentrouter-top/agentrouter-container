// Project lifecycle, master-doc compile, operator release, chat messages, voice & vault API helpers.

import {
  apiFetch,
  buildApiError,
  generateIdempotencyKey,
  parseContentDispositionFilename,
} from './http-core.js'

export async function listProjects() {
  return apiFetch('/api/container/v1/projects')
}

export async function createProject({
  title,
  workflowMode = 'direct',
  intakeData = {},
  mountedVaultProfileId,
  starterTemplate,
}) {
  return apiFetch('/api/container/v1/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title,
      workflowMode,
      intakeData,
      mountedVaultProfileId: mountedVaultProfileId || undefined,
      ...(starterTemplate ? { starterTemplate } : {}),
    }),
  })
}

export async function getProjectDetail(projectId) {
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}`)
}

export async function renameProject(projectId, title) {
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title }),
  })
}

export async function archiveProject(projectId) {
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/archive`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
}

export async function unarchiveProject(projectId) {
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/unarchive`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
}

export async function getProjectMasterDoc(projectId, { manifestPath } = {}) {
  const qs = manifestPath ? `?manifestPath=${encodeURIComponent(manifestPath)}` : ''
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/master-doc${qs}`)
}

export async function compileProjectMasterDoc(
  projectId,
  { manifestPath, saveToDeliverables = false } = {},
) {
  const payload = {
    ...(manifestPath ? { manifestPath } : {}),
    saveToDeliverables: Boolean(saveToDeliverables),
  }
  const res = await fetch(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/master-doc/compile`,
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
  )
  const contentType = res.headers?.get?.('content-type') || ''
  const isJson = contentType.includes('application/json')
  if (!res.ok) {
    const errData = isJson ? await res.json().catch(() => null) : await res.text().catch(() => '')
    throw buildApiError(res.status, isJson, errData)
  }
  const disposition = res.headers?.get?.('content-disposition') || ''
  const filename = parseContentDispositionFilename(disposition, 'master-doc.docx')
  const blob =
    typeof res.blob === 'function'
      ? await res.blob()
      : new Blob([await res.arrayBuffer()], {
          type:
            contentType ||
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        })
  return {
    blob,
    filename,
    contentType:
      contentType ||
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    size: Number(blob?.size || 0),
  }
}

export async function listOperatorProjects(limit = 100) {
  return apiFetch(`/api/container/v1/operator/projects?limit=${encodeURIComponent(limit)}`)
}

export async function updateProjectReleaseMode(projectId, deliveryReleaseMode) {
  return apiFetch(
    `/api/container/v1/operator/projects/${encodeURIComponent(projectId)}/release-mode`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deliveryReleaseMode }),
    },
  )
}

export async function updateProjectCollaborationMode(projectId, mode) {
  return apiFetch(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/collaboration-mode`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
    },
  )
}

export async function publishOperatorRelease(projectId, payload) {
  return apiFetch(
    `/api/container/v1/operator/projects/${encodeURIComponent(projectId)}/publish-release`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
  )
}

export async function getProjectUsage(projectId) {
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/usage`)
}

export async function uploadVoiceBlob(projectId, blob, mimeType) {
  const normalizedMime = (mimeType || blob.type || 'audio/webm').split(';')[0].trim() || 'audio/webm'
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/voice`, {
    method: 'POST',
    headers: {
      'Content-Type': normalizedMime,
      'X-Sandbox-Mime-Type': normalizedMime,
    },
    body: blob,
  })
}

export async function transcribeProjectVoice(
  projectId,
  audioBlob,
  { mimeType, filename, durationSec, signal } = {},
) {
  const rawMime = mimeType || audioBlob?.type || 'audio/webm'
  const normalizedMime = String(rawMime).split(';')[0].trim().toLowerCase() || 'audio/webm'
  const headers = {
    'Content-Type': normalizedMime,
    'X-Sandbox-Mime-Type': normalizedMime,
  }
  if (filename) {
    headers['X-Sandbox-Filename'] = encodeURIComponent(String(filename))
  }
  if (Number.isFinite(Number(durationSec)) && Number(durationSec) > 0) {
    headers['X-Voice-Duration-Sec'] = String(Math.ceil(Number(durationSec)))
  }
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/voice/transcribe`, {
    method: 'POST',
    ...(signal ? { signal } : {}),
    headers,
    body: audioBlob,
  })
}

export async function postProjectMessage(
  projectId,
  {
    body,
    format = 'plain',
    attachments = [],
    quote = undefined,
    previewContext = undefined,
    stagedAnnotationIds = undefined,
    stagedFileIds = undefined,
    collaborationMode = undefined,
    idempotencyKey,
  },
) {
  const cleanAnns = Array.isArray(stagedAnnotationIds) ? stagedAnnotationIds.filter(Boolean) : []
  const cleanFiles = Array.isArray(stagedFileIds) ? stagedFileIds.filter(Boolean) : []
  const validQuote =
    quote &&
    String(quote.fileId || '').trim() &&
    String(quote.filename || '').trim() &&
    String(quote.selectedText || '').trim()
      ? {
          fileId: String(quote.fileId).trim(),
          filename: String(quote.filename).trim(),
          selectedText: String(quote.selectedText).trim(),
          ...(String(quote.sectionTitle || '').trim()
            ? { sectionTitle: String(quote.sectionTitle).trim() }
            : {}),
          ...(quote.spaceScope ? { spaceScope: quote.spaceScope } : {}),
        }
      : undefined
  const ctxMeta = {}
  const ctxSource = previewContext && typeof previewContext === 'object' ? previewContext : null
  if (ctxSource) {
    if (String(ctxSource.previewProjectId || '').trim()) {
      ctxMeta.previewProjectId = String(ctxSource.previewProjectId).trim()
    }
    if (String(ctxSource.moduleId || '').trim()) {
      ctxMeta.moduleId = String(ctxSource.moduleId).trim()
    }
    if (String(ctxSource.modulePath || '').trim()) {
      ctxMeta.modulePath = String(ctxSource.modulePath).trim()
    }
    if (String(ctxSource.sectionTitle || '').trim()) {
      ctxMeta.sectionTitle = String(ctxSource.sectionTitle).trim()
    }
  }
  const cleanCollabMode =
    typeof collaborationMode === 'string' && collaborationMode.trim()
      ? collaborationMode.trim()
      : undefined
  if (cleanCollabMode) {
    ctxMeta.collaborationMode = cleanCollabMode
  }
  const hasCtxMeta = Object.keys(ctxMeta).length > 0
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      body,
      format,
      attachments,
      ...(validQuote ? { quote: validQuote } : {}),
      ...(cleanCollabMode ? { collaborationMode: cleanCollabMode } : {}),
      ...(hasCtxMeta ? { ...ctxMeta, meta: ctxMeta } : {}),
      ...(cleanAnns.length > 0 ? { stagedAnnotationIds: cleanAnns } : {}),
      ...(cleanFiles.length > 0 ? { stagedFileIds: cleanFiles } : {}),
      idempotencyKey: idempotencyKey || generateIdempotencyKey('msg'),
    }),
  })
}

export async function respondToCard(projectId, cardId, payload) {
  return apiFetch(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/cards/${encodeURIComponent(cardId)}/respond`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
  )
}

export async function purgeProject(projectId) {
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/purge`, {
    method: 'DELETE',
  })
}

export async function listVaultProfiles() {
  return apiFetch('/api/container/v1/vault/profiles')
}

export async function createVaultProfile({ name, profileType = 'default' }) {
  return apiFetch('/api/container/v1/vault/profiles', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, profileType }),
  })
}

export async function listVaultItems(profileId) {
  return apiFetch(`/api/container/v1/vault/items?profileId=${encodeURIComponent(profileId)}`)
}

export async function createVaultItem({ profileId, category, title, summary, content }) {
  return apiFetch('/api/container/v1/vault/items', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      profileId: profileId || undefined,
      category,
      title,
      summary: summary || undefined,
      content,
    }),
  })
}
