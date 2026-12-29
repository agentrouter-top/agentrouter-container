// Pure-DOM V6 Chat Stream Widgets (`v5-stream`):
// Hover-only Quote/Copy actions, clickable Quote-Reply reference, compact Artifact Card
// (`ar:open-preview-drawer`), whisper-quiet Trust Receipt, and real file-receipt extractor.
// Strictly createElement / createElementNS / textContent ONLY (ZERO HTML string sinks).

import { formatBytes } from '../../modules/state.js'
import { isInlineAudioAttachment } from '../../modules/inline-audio-bar.js'
import { isVoiceAttachment } from '../../modules/voice-bubble.js'
import { createEl } from './dom-svg.js'
import {
  createAssistantBadge,
  createChevronDownSvg,
  createChevronRightSvg,
  createClockIconSvg,
  createCopySvg,
  createFileGlyphSvg,
  createReplyArrowSvg,
  createShieldCheckSvg,
  createWaveformSignalEl,
} from './v6-stream-icons.js'

export {
  createAssistantBadge,
  createChevronDownSvg,
  createClockIconSvg,
  createWaveformSignalEl,
}

export function truncateExcerpt(raw, maxChars = 72) {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  const chars = Array.from(clean)
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join('').trimEnd()}…` : clean
}

function inferDocBadgeLabel(filename = '') {
  const ext = String(filename || '').trim().toLowerCase().split('.').pop() || ''
  if (ext === 'docx' || ext === 'doc') return 'DOC'
  if (ext === 'xlsx' || ext === 'xls' || ext === 'csv') return 'XLS'
  if (ext === 'pdf') return 'PDF'
  if (ext === 'pptx' || ext === 'ppt') return 'PPT'
  if (ext === 'md' || ext === 'markdown') return 'MD'
  if (ext === 'json' || ext === 'yaml' || ext === 'yml') return 'CFG'
  if (ext === 'png' || ext === 'jpg' || ext === 'jpeg' || ext === 'webp') return 'IMG'
  return 'DOC'
}

/**
 * Hover-only floating action pill (`引用` | `复制`) — completely invisible at rest.
 */
export function buildHoverActionsBar({
  doc,
  seq = null,
  role = 'agent',
  senderLabel = '主助理',
  getCopyText = () => '',
  onQuoteMessage = null,
  onCopyMessage = null,
}) {
  const bar = createEl(doc, 'div', 'v6-msg-actions')
  bar.dataset.hoverActions = 'true'

  const quoteBtn = createEl(doc, 'button', 'v6-msg-action-btn')
  quoteBtn.type = 'button'
  quoteBtn.dataset.action = 'quote-message'
  if (seq != null) quoteBtn.dataset.seq = String(seq)
  quoteBtn.setAttribute('aria-label', '引用此条消息')
  quoteBtn.append(createReplyArrowSvg(doc, 13), createEl(doc, 'span', '', '引用'))
  quoteBtn.addEventListener('click', (e) => {
    e.stopPropagation?.()
    const fullText = String(getCopyText?.() || '').replace(/\s+/g, ' ').trim()
    const excerpt = truncateExcerpt(fullText, 240)
    onQuoteMessage?.({
      replyToSeq:
        seq != null && Number.isFinite(Number(seq)) && Number(seq) > 0 ? Number(seq) : null,
      replyToExcerpt: excerpt,
      role,
      senderLabel,
    })
  })

  const copyBtn = createEl(doc, 'button', 'v6-msg-action-btn')
  copyBtn.type = 'button'
  copyBtn.dataset.action = 'copy-message'
  copyBtn.setAttribute('aria-label', '复制消息内容')
  copyBtn.append(createCopySvg(doc, 13), createEl(doc, 'span', '', '复制'))
  copyBtn.addEventListener('click', (e) => {
    e.stopPropagation?.()
    onCopyMessage?.(String(getCopyText?.() || '').trim())
  })

  bar.append(quoteBtn, copyBtn)
  return bar
}

/**
 * Clickable quote-reply reference (`↩ <excerpt>`) rendered ABOVE Agent replies or inside User bubbles.
 */
export function buildQuoteReferenceBar({
  doc,
  replyToSeq = null,
  replyToExcerpt = '',
  variant = 'agent',
  onJumpToSeq = null,
}) {
  const cleanSeq =
    replyToSeq != null && Number.isFinite(Number(replyToSeq)) && Number(replyToSeq) > 0
      ? Number(replyToSeq)
      : null
  const excerpt = truncateExcerpt(replyToExcerpt, variant === 'user' ? 64 : 88)
  if (!cleanSeq && !excerpt) return null

  const btn = createEl(doc, 'button', variant === 'user' ? 'v6-bubble-quote' : 'v6-reply-ref')
  btn.type = 'button'
  if (cleanSeq !== null) btn.dataset.replyToSeq = String(cleanSeq)
  btn.setAttribute('aria-label', excerpt ? `跳转至引用消息：${excerpt}` : '跳转至引用消息')

  const arrow = createEl(doc, 'span', 'v6-reply-ref-mark', '↩')
  arrow.setAttribute('aria-hidden', 'true')
  const txt = createEl(doc, 'span', 'v6-reply-ref-txt', excerpt || `引用第 #${cleanSeq} 条消息`)
  btn.append(arrow, txt)

  if (cleanSeq !== null && typeof onJumpToSeq === 'function') {
    btn.addEventListener('click', (e) => {
      e.stopPropagation?.()
      onJumpToSeq(cleanSeq)
    })
  }
  return btn
}

/**
 * Extracts real artifacts (written/updated files) and system receipts from an Agent message
 * plus any real turn-scoped `file_updated` events. ZERO fabricated entries!
 */
export function extractTurnArtifactsAndReceipts(evt, turnFileEvents = []) {
  const payload = evt?.payload && typeof evt.payload === 'object' ? evt.payload : evt || {}
  const receipts = []
  const seenReceiptKey = new Set()

  const pushReceipt = (item) => {
    if (!item || typeof item !== 'object') return
    const filename = String(item.filename || item.name || item.path || '').trim()
    if (!filename) return
    const rawAction = String(item.action || 'write').trim().toLowerCase()
    const action = rawAction === 'read' || rawAction === 'archive' ? rawAction : 'write'
    const fileId = item.fileId ? String(item.fileId).trim() : null
    const section = item.section ? String(item.section).trim() : ''
    const dedupe = `${action}|${fileId || filename.toLowerCase()}|${section}`
    if (seenReceiptKey.has(dedupe)) return
    seenReceiptKey.add(dedupe)
    receipts.push({
      action,
      filename,
      fileId,
      section,
      path: item.path ? String(item.path).trim() : filename,
      summary: String(item.summary || item.diffSummary || '').trim(),
      bytes: Number.isFinite(Number(item.bytes)) && Number(item.bytes) > 0 ? Number(item.bytes) : null,
      changes: Array.isArray(item.changes) ? item.changes : null,
    })
  }

  if (Array.isArray(payload.fileReceipts)) {
    for (const r of payload.fileReceipts) pushReceipt(r)
  }

  const rawArtifacts = Array.isArray(payload.artifacts)
    ? payload.artifacts
    : Array.isArray(payload.meta?.artifacts)
      ? payload.meta.artifacts
      : []
  for (const a of rawArtifacts) pushReceipt({ ...a, action: a?.action || 'write' })

  if (Array.isArray(payload.attachments)) {
    for (const att of payload.attachments) {
      if (!att || isVoiceAttachment(att) || isInlineAudioAttachment(att)) continue
      if (att.filename || att.name) {
        pushReceipt({
          action: 'write',
          fileId: att.fileId || att.id || null,
          filename: att.filename || att.name,
          bytes: att.bytes,
        })
      }
    }
  }

  for (const fe of Array.isArray(turnFileEvents) ? turnFileEvents : []) {
    const fp = fe?.payload && typeof fe.payload === 'object' ? fe.payload : fe
    if (!fp || (!fp.filename && !fp.path)) continue
    pushReceipt({
      action: fp.operation === 'archive' ? 'archive' : 'write',
      fileId: fp.fileId || null,
      filename: fp.filename || String(fp.path || '').split('/').pop(),
      path: fp.path || fp.filename,
      section: fp.section || '',
      summary: fp.summary || fp.changeSummary || (fp.version ? `v${fp.version}` : ''),
      bytes: fp.bytes,
    })
  }

  const artifacts = []
  const seenArtKey = new Set()
  for (const r of receipts) {
    if (r.action !== 'write') continue
    const key = r.fileId || r.filename.toLowerCase()
    if (seenArtKey.has(key)) continue
    seenArtKey.add(key)
    artifacts.push(r)
    if (artifacts.length >= 3) break
  }
  return { artifacts, receipts }
}

/**
 * Compact V6 Artifact Card (`max-width: 440px`, monochrome DOC/XLS/PDF glyph, cobalt `查看变更 >`).
 */
export function buildArtifactCardElement({ doc, artifact, projectId = null, onOpenPreviewDrawer = null }) {
  if (!artifact || !artifact.filename) return null
  const btn = createEl(doc, 'button', 'v6-artifact-card')
  btn.type = 'button'
  btn.dataset.artifactCard = 'true'
  if (artifact.fileId) btn.dataset.fileId = artifact.fileId
  btn.dataset.filename = artifact.filename

  const miniDoc = createEl(doc, 'span', 'v6-mini-doc')
  miniDoc.setAttribute('aria-hidden', 'true')
  miniDoc.append(
    createFileGlyphSvg(doc, 22),
    createEl(doc, 'b', 'v6-mini-doc-ext', inferDocBadgeLabel(artifact.filename)),
  )

  const detail = createEl(doc, 'span', 'v6-artifact-detail')
  detail.appendChild(createEl(doc, 'strong', 'v6-artifact-name', artifact.filename))

  const metaEl = createEl(doc, 'span', 'v6-artifact-meta')
  if (Array.isArray(artifact.changes) && artifact.changes.length > 0) {
    artifact.changes.slice(0, 2).forEach((ch, idx) => {
      if (idx > 0) metaEl.appendChild(createEl(doc, 'i', 'v6-artifact-dot'))
      if (ch.from) metaEl.appendChild(createEl(doc, 's', '', String(ch.from)))
      if (ch.from && ch.to) metaEl.appendChild(createEl(doc, 'span', 'v6-artifact-arrow', '→'))
      if (ch.to) metaEl.appendChild(createEl(doc, 'em', '', String(ch.to)))
    })
  } else {
    const parts = []
    if (artifact.section) parts.push(artifact.section)
    if (artifact.summary) parts.push(artifact.summary)
    if (artifact.bytes) parts.push(formatBytes(artifact.bytes))
    metaEl.textContent = parts.length > 0 ? parts.join(' · ') : '已更新 · 可查看变更对比'
  }
  detail.appendChild(metaEl)

  const openCta = createEl(doc, 'span', 'v6-artifact-open')
  openCta.append(createEl(doc, 'span', '', '查看变更'), createChevronRightSvg(doc, 13))

  btn.append(miniDoc, detail, openCta)
  btn.addEventListener('click', () => {
    onOpenPreviewDrawer?.({
      projectId,
      fileId: artifact.fileId || null,
      filename: artifact.filename,
      path: artifact.path || artifact.filename,
      section: artifact.section || null,
      mode: 'diff',
      source: 'artifact-card',
    })
  })
  return btn
}

/**
 * Whisper-quiet single-line system receipt (`✓ 已同步至「...」 · 读取/修改 ...`), clickable to inspect.
 */
export function buildTrustReceiptElement({
  doc,
  receipts = [],
  projectId = null,
  projectTitle = '',
  onOpenPreviewDrawer = null,
}) {
  if (!Array.isArray(receipts) || receipts.length === 0) return null
  const writes = receipts.filter((r) => r.action === 'write')
  const reads = receipts.filter((r) => r.action === 'read')
  const archives = receipts.filter((r) => r.action === 'archive')

  const segs = [`已同步至「${String(projectTitle || '').trim() || '当前空间'}」`]
  const formatNames = (list) => {
    const names = list.map((r) => (r.section ? `${r.filename}（${r.section}）` : r.filename))
    return names.length <= 2 ? names.join('、') : `${names[0]} 等 ${names.length} 份`
  }
  if (writes.length > 0) segs.push(`修改 ${formatNames(writes)}`)
  if (reads.length > 0) segs.push(`读取 ${formatNames(reads)}`)
  if (archives.length > 0) segs.push(`已归档 ${archives.length} 份旧档`)

  const primary = writes[0] || reads[0] || archives[0]
  const btn = createEl(doc, 'button', 'v6-trust-receipt')
  btn.type = 'button'
  btn.dataset.trustReceipt = 'true'
  btn.append(
    createShieldCheckSvg(doc, 14),
    createEl(doc, 'span', 'v6-trust-receipt-txt', segs.join(' · ')),
  )
  btn.addEventListener('click', () => {
    onOpenPreviewDrawer?.({
      projectId,
      fileId: primary?.fileId || null,
      filename: primary?.filename || null,
      path: primary?.path || primary?.filename || null,
      section: primary?.section || null,
      receipts,
      mode: writes.length > 0 ? 'diff' : 'read',
      source: 'trust-receipt',
    })
  })
  return btn
}
