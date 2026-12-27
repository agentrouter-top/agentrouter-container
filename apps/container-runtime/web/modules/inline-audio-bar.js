// Native Porcelain Inline Audio Playback Bar for Web Stream & Timeline (`kind: 'audio'` / `audio/*`).
// Strictly validates audio URLs (relative `/api/...` or same-origin `http:`/`https:` ONLY),
// refusing `javascript:`, `data:`, `blob:`, protocol-relative, and cross-origin URLs.
// Safe DOM builders only, zero engineering jargon.

import { buildFileDownloadUrl } from './api.js'

const SVG_NS = 'http://www.w3.org/2000/svg'
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f\\]/
const SAFE_FILE_ID_RE = /^[A-Za-z0-9._-]+$/

export function isInlineAudioAttachment(att) {
  if (!att || typeof att !== 'object') return false
  if (att.kind === 'audio') return true
  if (att.kind === 'voice') return false
  return typeof att.mimeType === 'string' && att.mimeType.toLowerCase().startsWith('audio/')
}

export function isAudioAttachment(att) {
  if (!att || typeof att !== 'object') return false
  if (att.kind === 'audio' || att.kind === 'voice') return true
  return typeof att.mimeType === 'string' && att.mimeType.toLowerCase().startsWith('audio/')
}

export function formatAudioDuration(durationMs) {
  const ms = Number(durationMs)
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const totalSec = Math.max(1, Math.round(ms / 1000))
  const mins = Math.floor(totalSec / 60)
  const secs = String(totalSec % 60).padStart(2, '0')
  return `${mins}:${secs}`
}

export function resolveSafeAudioUrl(attachment, { projectId = null, origin = null, win = null } = {}) {
  if (!attachment || typeof attachment !== 'object') return null

  const hasExplicitUrl = attachment.url !== undefined && attachment.url !== null && String(attachment.url).trim() !== ''
  if (hasExplicitUrl) {
    const raw = String(attachment.url).trim()
    if (!raw || CONTROL_CHAR_RE.test(raw)) return null
    if (raw.startsWith('//')) return null
    if (raw.startsWith('/')) {
      return raw.startsWith('/api/') ? raw : null
    }
    try {
      const parsed = new URL(raw)
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
      const expectedOrigin =
        String(
          origin ||
            win?.location?.origin ||
            (typeof window !== 'undefined' ? window.location?.origin : '') ||
            '',
        ).trim()
      if (!expectedOrigin || parsed.origin !== expectedOrigin) return null
      return parsed.href
    } catch {
      return null
    }
  }

  const fileId = String(attachment.fileId || '').trim()
  const pid = String(projectId || '').trim()
  if (fileId && pid && SAFE_FILE_ID_RE.test(fileId) && !fileId.includes('..')) {
    return buildFileDownloadUrl(pid, fileId, { inline: true })
  }
  return null
}

function createAudioIconSvg(doc) {
  const mk = (tag, attrs) => {
    const node =
      typeof doc.createElementNS === 'function'
        ? doc.createElementNS(SVG_NS, tag)
        : doc.createElement(tag)
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v)
    return node
  }
  const svg = mk('svg', {
    class: 'v5-audio-bar-ico',
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.45',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  })
  svg.appendChild(mk('path', { d: 'M2.5 6.3h2.4l3.1-2.6v8.6L4.9 9.7H2.5z' }))
  svg.appendChild(mk('path', { d: 'M10.4 5.7a3.2 3.2 0 0 1 0 4.6' }))
  svg.appendChild(mk('path', { d: 'M12.3 3.9a5.7 5.7 0 0 1 0 8.2' }))
  return svg
}

export function renderInlineAudioBar({
  attachment,
  projectId = null,
  doc = null,
  win = null,
  origin = null,
} = {}) {
  const d = doc || (typeof document !== 'undefined' ? document : null)
  if (!d || !attachment) return null
  const safeUrl = resolveSafeAudioUrl(attachment, { projectId, origin, win })
  if (!safeUrl) return null

  const wrap = d.createElement('div')
  wrap.className = 'v5-audio-bar'
  wrap.dataset.audioAttachment = '1'

  const head = d.createElement('div')
  head.className = 'v5-audio-bar-head'

  const left = d.createElement('span')
  left.className = 'v5-audio-bar-meta'
  left.appendChild(createAudioIconSvg(d))

  const titleEl = d.createElement('span')
  titleEl.className = 'v5-audio-bar-title'
  const rawName = String(attachment.filename || attachment.name || '').trim()
  titleEl.textContent = rawName || '语音回复'
  left.appendChild(titleEl)
  head.appendChild(left)

  const durText = formatAudioDuration(attachment.durationMs)
  if (durText) {
    const durEl = d.createElement('span')
    durEl.className = 'v5-audio-bar-dur'
    durEl.textContent = durText
    head.appendChild(durEl)
  }

  const audio = d.createElement('audio')
  audio.className = 'v5-audio-player'
  audio.controls = true
  audio.preload = 'metadata'
  audio.src = safeUrl
  audio.setAttribute('controls', '')
  audio.setAttribute('preload', 'metadata')
  audio.setAttribute('src', safeUrl)
  audio.setAttribute('aria-label', rawName ? `播放语音：${rawName}` : '播放语音回复')

  wrap.appendChild(head)
  wrap.appendChild(audio)
  return wrap
}

export function appendInlineAudioBars(containerEl, attachments, opts = {}) {
  if (!containerEl || !Array.isArray(attachments) || attachments.length === 0) return 0
  const d = opts.doc || (typeof document !== 'undefined' ? document : null)
  if (!d) return 0
  const audioAtts = attachments.filter(isInlineAudioAttachment)
  if (audioAtts.length === 0) return 0

  const listEl = d.createElement('div')
  listEl.className = 'v5-audio-bar-list'
  let count = 0
  for (const att of audioAtts) {
    const bar = renderInlineAudioBar({ ...opts, attachment: att, doc: d })
    if (bar) {
      listEl.appendChild(bar)
      count += 1
    }
  }
  if (count > 0) {
    containerEl.appendChild(listEl)
  }
  return count
}
