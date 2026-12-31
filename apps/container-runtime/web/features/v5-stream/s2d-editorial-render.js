// S2-D Editorial Markdown & User/Agent Turn DOM Builders
// Pure #FFFFFF open stream rendering with ZERO raw HTML sinks and ZERO message bubbles.

import { appendGfmInlineTokens, lexGfmBlocks } from '../../kit/markdown-gfm.js'
import { formatBytes, formatTime } from '../../modules/state.js'
import { appendInlineAudioBars, isInlineAudioAttachment } from '../../modules/inline-audio-bar.js'
import { isVoiceAttachment } from '../../modules/voice-bubble.js'
import { buildCitationPillsRow } from './citation-peek.js'
import { createAttachmentIconSvg, createEl, getDocument } from './dom-svg.js'
import {
  buildArtifactCardElement,
  buildHoverActionsBar,
  buildQuoteReferenceBar,
  buildTrustReceiptElement,
  createAssistantBadge,
  extractTurnArtifactsAndReceipts,
} from './v6-message-widgets.js'

function isSafeHref(rawHref) {
  const href = String(rawHref || '').trim()
  if (!href) return false
  if (href.startsWith('/api/container/v1/') || href.startsWith('/api/personal-space/')) return true
  try {
    const parsed = new URL(href)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

function appendInlineMarkdown(doc, targetEl, line) {
  appendGfmInlineTokens(targetEl, line, {
    doc,
    renderLink({ href, text: label, raw }) {
      if (isSafeHref(href)) {
        const a = createEl(doc, 'a', 'v5-ans-link', label)
        a.href = href
        a.target = '_blank'
        a.rel = 'noopener noreferrer'
        return a
      }
      return doc.createTextNode(raw)
    },
  })
}

function isAmberCalloutQuote(quoteLines) {
  const first = String(quoteLines[0] || '').trim()
  return /^(?:\[!WARNING\]|\[!CAUTION\]|\[!IMPORTANT\]|⚠️|⚠|注意[：:]|待确认|待拍板|尚余|风险[：:]|缺口[：:])/i.test(
    first,
  )
}

/**
 * Pure safe editorial Markdown renderer for open #FFFFFF S2-D AI answers.
 * Powered by `marked.lexer(..., { gfm: true })` — ZERO raw HTML sinks, open hairline tables,
 * 2px amber left-bar callouts (NO amber box fill!).
 */
export function renderEditorialMarkdown(containerEl, rawText, doc) {
  const d = getDocument(doc)
  if (!d || !containerEl || !rawText) return
  const blocks = lexGfmBlocks(rawText, { preserveLines: true })

  for (const b of blocks) {
    if (b.type === 'code') {
      const pre = createEl(d, 'pre', 'v5-ans-code')
      pre.appendChild(createEl(d, 'code', '', (b.lines || []).join('\n')))
      containerEl.appendChild(pre)
      continue
    }

    if (b.type === 'table') {
      const aligns = b.aligns || []
      const cols = Math.max(b.headers.length, ...(b.rows || []).map((r) => r.length))
      const wrap = createEl(d, 'div', 'v5-open-table-wrap')
      const table = createEl(d, 'table', 'v5-open-table')
      const thead = createEl(d, 'thead')
      const htr = createEl(d, 'tr')
      for (let c = 0; c < cols; c += 1) {
        const th = createEl(d, 'th')
        if (aligns[c] && aligns[c] !== 'left') th.style.textAlign = aligns[c]
        appendInlineMarkdown(d, th, b.headers[c] ?? '')
        htr.appendChild(th)
      }
      thead.appendChild(htr)
      table.appendChild(thead)

      const tbody = createEl(d, 'tbody')
      for (const r of b.rows || []) {
        const tr = createEl(d, 'tr')
        for (let c = 0; c < cols; c += 1) {
          const td = createEl(d, 'td')
          if (aligns[c] && aligns[c] !== 'left') td.style.textAlign = aligns[c]
          appendInlineMarkdown(d, td, r[c] ?? '')
          tr.appendChild(td)
        }
        tbody.appendChild(tr)
      }
      table.appendChild(tbody)
      wrap.appendChild(table)
      containerEl.appendChild(wrap)
      continue
    }

    if (b.type === 'heading') {
      const h = createEl(d, 'div', 'v5-ans-h')
      appendInlineMarkdown(d, h, b.text)
      containerEl.appendChild(h)
      continue
    }

    if (b.type === 'hr') {
      containerEl.appendChild(createEl(d, 'hr', 'v5-ans-hr'))
      continue
    }

    if (b.type === 'blockquote') {
      const qLines = Array.isArray(b.lines) && b.lines.length > 0 ? b.lines : [b.text]
      const isAmber = isAmberCalloutQuote(qLines)
      const qEl = createEl(d, 'div', isAmber ? 'v5-open-pending' : 'v5-open-quote')
      qLines.forEach((ql, idx) => {
        const cleaned =
          idx === 0
            ? ql.replace(/^\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i, '')
            : ql
        if (!cleaned && idx === 0 && qLines.length > 1) return
        const rowDiv = createEl(d, 'div')
        appendInlineMarkdown(d, rowDiv, cleaned)
        qEl.appendChild(rowDiv)
      })
      containerEl.appendChild(qEl)
      continue
    }

    if (b.type === 'list') {
      const listEl = createEl(d, b.ordered ? 'ol' : 'ul', 'v5-ans-list')
      if (b.ordered && Number(b.start) > 1) listEl.setAttribute('start', String(b.start))
      ;(b.items || []).forEach((item, idx) => {
        const li = createEl(d, 'li')
        const depth = Math.max(0, Number(b.depths?.[idx]) || 0)
        if (depth > 0) li.style.marginLeft = `${depth * 18}px`
        appendInlineMarkdown(d, li, item)
        listEl.appendChild(li)
      })
      containerEl.appendChild(listEl)
      continue
    }

    if (b.type === 'paragraph') {
      const p = createEl(d, 'p', 'v5-ans-p')
      const pLines = Array.isArray(b.lines) && b.lines.length > 0 ? b.lines : [b.text]
      pLines.forEach((ln, idx) => {
        if (idx > 0) p.appendChild(createEl(d, 'br'))
        appendInlineMarkdown(d, p, ln)
      })
      containerEl.appendChild(p)
    }
  }
}

function buildMaterialsLandedElement(evt, payload, { doc, projectId, onOpenPreviewDrawer = null } = {}) {
  const meta = payload.meta || {}
  const destination = meta.destination === 'personal_space' ? 'personal_space' : 'project'
  const label = String(meta.destinationLabel || (destination === 'personal_space' ? '我的资料' : '当前空间'))
  const rawFiles =
    Array.isArray(meta.files) && meta.files.length > 0
      ? meta.files
      : Array.isArray(payload.attachments)
        ? payload.attachments
        : []
  const fileCount = Number(meta.fileCount) > 0 ? Number(meta.fileCount) : rawFiles.length
  const folderNames = Array.isArray(meta.folderNames) ? meta.folderNames.filter(Boolean) : []
  const folderHint = folderNames.length > 0 ? `（含目录：${folderNames.slice(0, 2).join('、')}）` : ''

  const row = createEl(doc, 'div', 'v5-s2d-user v6-msg-item v6-landed-receipt')
  if (evt.seq != null) row.dataset.eventSeq = String(evt.seq)
  row.dataset.eventKind = 'materials_landed'

  const head = createEl(doc, 'div', 'v6-landed-receipt-head')
  head.append(
    createEl(doc, 'span', 'v6-landed-receipt-badge', '已收件'),
    createEl(doc, 'span', 'v6-landed-receipt-summary', `已直接放入「${label}」· ${fileCount || 1} 份资料${folderHint}`),
  )
  const timeText = formatTime(evt.createdAt)
  if (timeText) head.appendChild(createEl(doc, 'span', 'v5-s2d-time', timeText))
  row.appendChild(head)

  if (rawFiles.length > 0) {
    const chips = createEl(doc, 'div', 'v6-landed-receipt-chips')
    rawFiles.slice(0, 8).forEach((f) => {
      const fname = String(f?.filename || f?.name || '').trim()
      if (!fname) return
      const chip = createEl(doc, 'button', 'v6-landed-chip')
      chip.type = 'button'
      if (f.fileId || f.id) chip.dataset.fileId = String(f.fileId || f.id)
      chip.dataset.filename = fname
      chip.append(
        createAttachmentIconSvg(doc, fname, f.mimeType),
        createEl(doc, 'span', 'v6-landed-chip-name', fname),
      )
      if (Number(f.bytes) > 0) {
        chip.appendChild(createEl(doc, 'span', 'v6-landed-chip-size', formatBytes(f.bytes)))
      }
      chip.addEventListener('click', () => {
        onOpenPreviewDrawer?.({
          projectId,
          fileId: f.fileId || f.id || null,
          filename: fname,
          path: f.relativePath || f.path || fname,
          space: destination === 'personal_space' ? 'personal' : 'repo',
          mode: 'read',
          source: 'chat',
        })
      })
      chips.appendChild(chip)
    })
    if (rawFiles.length > 8) {
      chips.appendChild(createEl(doc, 'span', 'v6-landed-more', `+${rawFiles.length - 8} 份`))
    }
    row.appendChild(chips)
  }
  return row
}

export function buildUserTurnElement(
  evt,
  {
    doc,
    projectId,
    replyToSeq = null,
    replyToExcerpt = '',
    onJumpToSeq = null,
    onQuoteMessage = null,
    onCopyMessage = null,
    onOpenPreviewDrawer = null,
    onOpenCitation = null,
  } = {},
) {
  const payload = evt.payload || evt
  if (payload?.meta?.eventKind === 'materials_landed') {
    return buildMaterialsLandedElement(evt, payload, { doc, projectId, onOpenPreviewDrawer })
  }
  const rawBody = String(payload.body || '').trim()
  const row = createEl(doc, 'div', 'v5-s2d-user v6-msg-item v6-user-msg')
  if (evt.seq != null) row.dataset.eventSeq = String(evt.seq)

  const col = createEl(doc, 'div', 'v5-s2d-user-col v6-user-bubble')
  const quoteEl = buildQuoteReferenceBar({
    doc,
    replyToSeq: replyToSeq ?? payload.replyToSeq ?? null,
    replyToExcerpt: replyToExcerpt || payload.replyToExcerpt || '',
    variant: 'user',
    onJumpToSeq,
  })
  if (quoteEl) col.appendChild(quoteEl)

  const txt = createEl(doc, 'p', 'v5-s2d-txt', rawBody)
  col.appendChild(txt)

  // Render `↳` attachment sub-line ONLY when the turn actually has attachments (ZERO workspace file-count noise!)
  const rawAtts = Array.isArray(payload.attachments) ? payload.attachments : []
  const fileAtts = rawAtts.filter(
    (a) => a && !isVoiceAttachment(a) && !isInlineAudioAttachment(a) && (a.filename || a.name),
  )
  if (fileAtts.length > 0) {
    const tree = createEl(doc, 'div', 'v5-s2d-att-tree')
    fileAtts.forEach((att, idx) => {
      const item = createEl(doc, 'span', 'v5-s2d-att-item')
      if (idx === 0) {
        const branch = createEl(doc, 'span', 'v5-s2d-branch', '↳')
        branch.setAttribute('aria-hidden', 'true')
        item.appendChild(branch)
      }
      const fname = String(att.filename || att.name)
      item.append(
        createAttachmentIconSvg(doc, fname, att.mimeType),
        createEl(doc, 'span', 'v5-s2d-att-name', fname),
      )
      if (att.bytes !== undefined && att.bytes !== null && Number(att.bytes) > 0) {
        item.appendChild(createEl(doc, 'span', 'v5-s2d-size', `· ${formatBytes(att.bytes)}`))
      }
      tree.appendChild(item)
    })
    col.appendChild(tree)
  }
  appendInlineAudioBars(col, rawAtts, { projectId, doc })

  const timeText = formatTime(evt.createdAt)
  const timeEl = createEl(doc, 'span', 'v5-s2d-time', timeText)
  const actionsEl = buildHoverActionsBar({
    doc,
    seq: evt.seq ?? null,
    role: 'customer',
    senderLabel: String(evt.actor?.name || '我'),
    getCopyText: () => rawBody,
    onQuoteMessage,
    onCopyMessage,
  })
  row.append(actionsEl, col, timeEl)
  return row
}

function resolveAgentSenderLabel(evt) {
  const raw = String(evt?.actor?.agentLabel || evt?.actor?.name || '').trim()
  if (!raw || raw === 'agent' || raw === 'assistant' || raw === 'frontdesk') return '主助理'
  return raw
}

export function buildAgentAnswerElement(
  evt,
  cleanBody,
  {
    doc,
    projectId,
    projectTitle = '',
    replyToSeq = null,
    replyToExcerpt = '',
    turnFileEvents = [],
    onJumpToSeq = null,
    onQuoteMessage = null,
    onCopyMessage = null,
    onOpenPreviewDrawer = null,
    onOpenCitation = null,
  } = {},
) {
  // Pure #FFFFFF V6 editorial response: charcoal geometric A emblem + crisp byline +
  // optional clickable quote reference + borderless Markdown + compact Artifact Card + quiet receipt.
  const ansEl = createEl(doc, 'div', 'v5-open-ans v6-msg-item v6-agent-msg')
  if (evt.seq != null) ansEl.dataset.eventSeq = String(evt.seq)

  const badgeEl = createAssistantBadge(doc)
  const bodyCol = createEl(doc, 'div', 'v6-reply-body')

  const senderLabel = resolveAgentSenderLabel(evt)
  const byline = createEl(doc, 'div', 'v6-byline')
  const senderEl = createEl(doc, 'span', 'v6-byline-name', senderLabel)
  const timeStr = formatTime(evt.createdAt)
  const actionsEl = buildHoverActionsBar({
    doc,
    seq: evt.seq ?? null,
    role: 'agent',
    senderLabel,
    getCopyText: () => cleanBody || String((evt.payload || evt)?.body || '').trim(),
    onQuoteMessage,
    onCopyMessage,
  })
  byline.appendChild(senderEl)
  if (timeStr) {
    byline.appendChild(createEl(doc, 'span', 'v6-byline-time', timeStr))
  }
  byline.appendChild(actionsEl)
  bodyCol.appendChild(byline)

  const payload = evt.payload || evt
  const quoteEl = buildQuoteReferenceBar({
    doc,
    replyToSeq: replyToSeq ?? payload?.replyToSeq ?? null,
    replyToExcerpt: replyToExcerpt || payload?.replyToExcerpt || '',
    variant: 'agent',
    onJumpToSeq,
  })
  if (quoteEl) bodyCol.appendChild(quoteEl)

  const contentWrap = createEl(doc, 'div', 'v6-ans-content')
  if (cleanBody) renderEditorialMarkdown(contentWrap, cleanBody, doc)
  appendInlineAudioBars(contentWrap, payload?.attachments, { projectId, doc })
  bodyCol.appendChild(contentWrap)

  const citationsRow = buildCitationPillsRow({
    doc,
    citations: payload?.citations,
    projectId,
    onOpenCitation,
  })
  if (citationsRow) bodyCol.appendChild(citationsRow)

  const { artifacts, receipts } = extractTurnArtifactsAndReceipts(evt, turnFileEvents)
  if (artifacts.length > 0) {
    const cardsWrap = createEl(doc, 'div', 'v6-artifact-list')
    for (const art of artifacts) {
      const cardEl = buildArtifactCardElement({
        doc,
        artifact: art,
        projectId,
        onOpenPreviewDrawer,
      })
      if (cardEl) cardsWrap.appendChild(cardEl)
    }
    if (cardsWrap.childNodes.length > 0) bodyCol.appendChild(cardsWrap)
  }

  const receiptEl = buildTrustReceiptElement({
    doc,
    receipts,
    projectId,
    projectTitle,
    onOpenPreviewDrawer,
  })
  if (receiptEl) bodyCol.appendChild(receiptEl)

  ansEl.append(badgeEl, bodyCol)
  return ansEl
}
