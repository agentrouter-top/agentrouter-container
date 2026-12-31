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

export async function listPendingDecisions() {
  return apiFetch('/api/container/v1/pending-decisions')
}

export async function ensureMainAssistant() {
  return apiFetch('/api/container/v1/spaces/main', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
}

export async function createProject({
  title,
  kind,
  initReadme,
  workflowMode = 'direct',
  intakeData = {},
  mountedVaultProfileId,
  starterTemplate,
}) {
  return apiFetch('/api/container/v1/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...(title !== undefined ? { title } : {}),
      ...(kind ? { kind } : {}),
      ...(initReadme !== undefined ? { initReadme: Boolean(initReadme) } : {}),
      workflowMode,
      intakeData,
      mountedVaultProfileId: mountedVaultProfileId || undefined,
      ...(starterTemplate ? { starterTemplate } : {}),
    }),
  })
}

export async function promoteProjectToSpace(projectId, { title, description } = {}) {
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/promote`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...(title ? { title } : {}),
      ...(description !== undefined ? { description } : {}),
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

export async function uploadVoiceBlob(projectId, blob, mimeType, { signal } = {}) {
  const normalizedMime = (mimeType || blob.type || 'audio/webm').split(';')[0].trim() || 'audio/webm'
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/voice`, {
    method: 'POST',
    ...(signal ? { signal } : {}),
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
    slashCommand = undefined,
    idempotencyKey,
    signal = undefined,
  },
) {
  const cleanAnns = Array.isArray(stagedAnnotationIds) ? stagedAnnotationIds.filter(Boolean) : []
  const cleanFiles = Array.isArray(stagedFileIds) ? stagedFileIds.filter(Boolean) : []
  const qFile = String(quote?.fileId || '').trim()
  const qName = String(quote?.filename || '').trim()
  const qText = String(quote?.selectedText || '').trim()
  const qSec = String(quote?.sectionTitle || '').trim()
  const validQuote = qFile && qName && qText
    ? { fileId: qFile, filename: qName, selectedText: qText, ...(qSec ? { sectionTitle: qSec } : {}), ...(quote.spaceScope ? { spaceScope: quote.spaceScope } : {}) }
    : undefined
  const ctxMeta = {}
  if (previewContext && typeof previewContext === 'object') {
    for (const k of ['previewProjectId', 'moduleId', 'modulePath', 'sectionTitle']) {
      const v = String(previewContext[k] || '').trim()
      if (v) ctxMeta[k] = v
    }
  }
  const cleanCollabMode =
    typeof collaborationMode === 'string' && collaborationMode.trim()
      ? collaborationMode.trim()
      : undefined
  if (cleanCollabMode) {
    ctxMeta.collaborationMode = cleanCollabMode
  }
  const cleanSlash = typeof slashCommand === 'string' && slashCommand.trim() ? slashCommand.trim().toLowerCase() : undefined
  if (cleanSlash) {
    ctxMeta.slashCommand = cleanSlash
  }
  const hasCtxMeta = Object.keys(ctxMeta).length > 0
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/events`, {
    method: 'POST',
    ...(signal ? { signal } : {}),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      body,
      format,
      attachments,
      ...(validQuote ? { quote: validQuote } : {}),
      ...(cleanCollabMode ? { collaborationMode: cleanCollabMode } : {}),
      ...(cleanSlash ? { slashCommand: cleanSlash } : {}),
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
