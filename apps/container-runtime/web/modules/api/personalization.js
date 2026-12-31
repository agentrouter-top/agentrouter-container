// Frontend API helpers for Unified Layered Personalization (Main Assistant + Per-Space Override).

import { apiFetch } from './http-core.js'

export async function getPersonalization(projectId = null) {
  if (projectId) {
    return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/personalization`)
  }
  return apiFetch('/api/container/v1/personal-space/personalization')
}

export async function saveGlobalPersonalization(payload = {}) {
  return apiFetch('/api/container/v1/personal-space/personalization', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
}

export async function saveProjectPersonalization(projectId, payload = {}) {
  if (!projectId) return saveGlobalPersonalization(payload)
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/personalization`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
}
