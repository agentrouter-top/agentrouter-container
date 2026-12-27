// Meeting Capture & Audio Ingest HTTP API transport (`web/features/v5-meetings/api-meetings.js`).
// Maps 1:1 to `/api/container/v1/projects/:id/meetings*` per SPEC.md §2.3 & #751/#752.

import { apiFetch, generateIdempotencyKey } from '../../modules/api.js'

const BASE_PREFIX = '/api/container/v1/projects'
const base = (pid) => `${BASE_PREFIX}/${encodeURIComponent(String(pid || ''))}/meetings`

async function req(url, options = {}, fetchImpl = null) {
  if (typeof fetchImpl !== 'function') return apiFetch(url, options)
  const res = await fetchImpl(url, { credentials: 'same-origin', cache: 'no-store', ...options })
  const ct = res.headers?.get?.('content-type') || ''
  const isJson = ct.includes('application/json')
  const data = isJson ? await res.json() : await res.text()
  if (!res.ok) {
    const rawErr = isJson && data ? data.error : null
    const errObj = rawErr && typeof rawErr === 'object' ? rawErr : null
    const code = errObj?.code || (typeof rawErr === 'string' && rawErr) || 'http_error'
    const msg = errObj?.message || (isJson && typeof data?.message === 'string' && data.message) || `请求失败 (${res.status})`
    const err = new Error(msg)
    err.status = res.status
    err.code = code
    err.error = code
    err.details = errObj?.details || (isJson && data && typeof data === 'object' ? data : undefined)
    throw err
  }
  return data
}

const jsonOpts = (method, body, signal) => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
  ...(signal ? { signal } : {}),
})

export function estimateMeetingCost(pid, { durationSec = 1800, bytes = 0, signal } = {}, { fetchImpl = null } = {}) {
  const qs = new URLSearchParams()
  if (Number(durationSec) > 0) qs.set('durationSec', String(Math.ceil(Number(durationSec))))
  if (Number(bytes) > 0) qs.set('bytes', String(Math.floor(Number(bytes))))
  return req(`${base(pid)}/estimate${qs.toString() ? `?${qs}` : ''}`, signal ? { signal } : {}, fetchImpl)
}

export function listProjectMeetings(pid, { status = 'all', signal } = {}, { fetchImpl = null } = {}) {
  const qs = status ? `?status=${encodeURIComponent(String(status))}` : ''
  return req(`${base(pid)}${qs}`, signal ? { signal } : {}, fetchImpl)
}

export function createMeetingSession(pid, payload = {}, { signal, fetchImpl = null } = {}) {
  const body = { sourceKind: payload.sourceKind || 'live_recording' }
  if (payload.title) body.title = String(payload.title)
  if (payload.diarizationMode) body.diarizationMode = String(payload.diarizationMode)
  if (payload.sourceFilename) body.sourceFilename = String(payload.sourceFilename)
  if (payload.sourceMimeType) body.sourceMimeType = String(payload.sourceMimeType)
  if (Number.isFinite(Number(payload.expectedDurationSec))) body.expectedDurationSec = Math.max(0, Number(payload.expectedDurationSec))
  if (Number.isFinite(Number(payload.budgetCeilingCredits))) body.budgetCeilingCredits = Math.max(100, Math.round(Number(payload.budgetCeilingCredits)))
  if (payload.autoHandoffOnFinalize !== undefined) body.autoHandoffOnFinalize = Boolean(payload.autoHandoffOnFinalize)
  if (payload.targetDeliverableFileId) body.targetDeliverableFileId = String(payload.targetDeliverableFileId)
  return req(base(pid), jsonOpts('POST', body, signal), fetchImpl)
}

export function getMeetingSession(pid, sid, { signal, fetchImpl = null } = {}) {
  return req(`${base(pid)}/${encodeURIComponent(String(sid || ''))}`, signal ? { signal } : {}, fetchImpl)
}

export function patchMeetingSession(pid, sid, patch = {}, { signal, fetchImpl = null } = {}) {
  return req(`${base(pid)}/${encodeURIComponent(String(sid || ''))}`, jsonOpts('PATCH', patch, signal), fetchImpl)
}

export function uploadMeetingChunk(
  pid,
  sid,
  seq,
  blobOrBytes,
  { mimeType = 'audio/wav', idempotencyKey, sha256, durationMs = 0, offsetMs = 0, peakRms = 0, sampleRate = 16_000, channels = 1, filename, signal, fetchImpl = null } = {},
) {
  const cleanMime = String(mimeType || blobOrBytes?.type || 'audio/wav').split(';')[0].trim().toLowerCase() || 'audio/wav'
  const headers = {
    'Content-Type': cleanMime,
    'X-Idempotency-Key': String(idempotencyKey || generateIdempotencyKey('mck')),
    'X-Chunk-Duration-Ms': String(Math.max(0, Math.round(Number(durationMs) || 0))),
    'X-Chunk-Offset-Ms': String(Math.max(0, Math.round(Number(offsetMs) || 0))),
    'X-Sandbox-Mime-Type': cleanMime,
  }
  if (sha256) headers['X-Chunk-Sha256'] = String(sha256).toLowerCase()
  if (Number.isFinite(Number(peakRms))) headers['X-Chunk-Peak-Rms'] = String(Number(peakRms))
  if (Number(sampleRate) > 0) headers['X-Chunk-Sample-Rate'] = String(Math.round(Number(sampleRate)))
  if (Number(channels) > 0) headers['X-Chunk-Channels'] = String(Math.round(Number(channels)))
  if (filename) {
    const enc = encodeURIComponent(String(filename))
    headers['X-Sandbox-Filename'] = enc
    headers['X-Chunk-Filename'] = enc
  }
  return req(
    `${base(pid)}/${encodeURIComponent(String(sid || ''))}/chunks/${encodeURIComponent(String(seq))}`,
    { method: 'PUT', headers, body: blobOrBytes, ...(signal ? { signal } : {}) },
    fetchImpl,
  )
}

export function presignMeetingImport(pid, sid, { filename, mimeType, bytes, sha256, durationMs } = {}, { signal, fetchImpl = null } = {}) {
  const body = {
    filename: String(filename || 'recording.m4a'),
    mimeType: String(mimeType || 'audio/mp4'),
    bytes: Math.max(0, Math.floor(Number(bytes) || 0)),
    ...(sha256 ? { sha256: String(sha256).toLowerCase() } : {}),
    ...(Number(durationMs) > 0 ? { durationMs: Math.round(Number(durationMs)) } : {}),
  }
  return req(`${base(pid)}/${encodeURIComponent(String(sid || ''))}/import-presign`, jsonOpts('POST', body, signal), fetchImpl)
}

export function completeMeetingImport(pid, sid, { uploadToken, sha256, durationMs, idempotencyKey, autoHandoff } = {}, { signal, fetchImpl = null } = {}) {
  const body = {
    uploadToken: String(uploadToken || ''),
    ...(sha256 ? { sha256: String(sha256).toLowerCase() } : {}),
    ...(Number(durationMs) > 0 ? { durationMs: Math.round(Number(durationMs)) } : {}),
    ...(idempotencyKey ? { idempotencyKey: String(idempotencyKey) } : {}),
    ...(autoHandoff !== undefined ? { autoHandoff: Boolean(autoHandoff) } : {}),
  }
  return req(`${base(pid)}/${encodeURIComponent(String(sid || ''))}/import-complete`, jsonOpts('POST', body, signal), fetchImpl)
}

export function addMeetingBookmark(pid, sid, { offsetMs = 0, tag = 'highlight', note = '', idempotencyKey } = {}, { signal, fetchImpl = null } = {}) {
  const body = {
    offsetMs: Math.max(0, Math.round(Number(offsetMs) || 0)),
    tag: String(tag || 'highlight'),
    note: String(note || ''),
    idempotencyKey: String(idempotencyKey || generateIdempotencyKey('mbk')),
  }
  return req(`${base(pid)}/${encodeURIComponent(String(sid || ''))}/bookmarks`, jsonOpts('POST', body, signal), fetchImpl)
}

export function deleteMeetingBookmark(pid, sid, bid, { signal, fetchImpl = null } = {}) {
  return req(
    `${base(pid)}/${encodeURIComponent(String(sid || ''))}/bookmarks/${encodeURIComponent(String(bid || ''))}`,
    { method: 'DELETE', ...(signal ? { signal } : {}) },
    fetchImpl,
  )
}

export function finalizeMeetingSession(pid, sid, { expectedChunkCount = 0, autoHandoff = false, targetDeliverableFileId, title } = {}, { signal, fetchImpl = null } = {}) {
  const body = {
    expectedChunkCount: Math.max(0, Math.floor(Number(expectedChunkCount) || 0)),
    autoHandoff: Boolean(autoHandoff),
    ...(targetDeliverableFileId ? { targetDeliverableFileId: String(targetDeliverableFileId) } : {}),
    ...(title ? { title: String(title) } : {}),
  }
  return req(`${base(pid)}/${encodeURIComponent(String(sid || ''))}/finalize`, jsonOpts('POST', body, signal), fetchImpl)
}

export function handoffMeetingSession(pid, sid, { targetDeliverableFileId, selectedBookmarkIds, userInstruction } = {}, { signal, fetchImpl = null } = {}) {
  const body = {
    ...(targetDeliverableFileId ? { targetDeliverableFileId: String(targetDeliverableFileId) } : {}),
    ...(Array.isArray(selectedBookmarkIds) && selectedBookmarkIds.length > 0 ? { selectedBookmarkIds } : {}),
    ...(userInstruction ? { userInstruction: String(userInstruction) } : {}),
  }
  return req(`${base(pid)}/${encodeURIComponent(String(sid || ''))}/handoff`, jsonOpts('POST', body, signal), fetchImpl)
}

export function retryMeetingSession(pid, sid, { budgetCeilingCredits, signal, fetchImpl = null } = {}) {
  const body = Number.isFinite(Number(budgetCeilingCredits)) ? { budgetCeilingCredits: Math.round(Number(budgetCeilingCredits)) } : {}
  return req(`${base(pid)}/${encodeURIComponent(String(sid || ''))}/retry`, jsonOpts('POST', body, signal), fetchImpl)
}

export function deleteMeetingSession(pid, sid, { signal, fetchImpl = null } = {}) {
  return req(`${base(pid)}/${encodeURIComponent(String(sid || ''))}`, { method: 'DELETE', ...(signal ? { signal } : {}) }, fetchImpl)
}
