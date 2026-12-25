// Component #2: S2-D Pure-White Zero-Box Stream + 7×4 In-Place Lifecycle
// (`polish-13-state-lifecycle-and-tips.html`, `art-swarm-hybrid.png`, `edge-01-resilience-reconnect-stop.png`).
// - Pure #FFFFFF ground top to bottom: ZERO boxes/cards/bubbles around turns, process logs, warnings, or answers!
// - ZERO click-to-expand on process rows, ZERO fake `定位/下载` file cards!
// - Every process row is keyed strictly by `eventId` and updated IN-PLACE across 4 states.

import {
  createS2dProcessRow,
  decodeV5ProcessEvent,
  formatProcessTimerTenths,
  patchS2dProcessRow,
  sanitizeActivityText,
} from '../../kit/elements/cli-activity-stream.js'
import { formatBytes, formatTime } from '../../modules/state.js'
import { isVoiceAttachment } from '../../modules/voice-bubble.js'
import { createAttachmentIconSvg, createEl, getDocument } from './dom-svg.js'

const COLD_WELCOME_COPY =
  '你好，可以直接告诉我你想启动什么项目——不需要先传资料；手头有现成文件也可以随时拖进左侧「个人空间」。'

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
  const tokenRe =
    /(\*\*[^*\n]+\*\*|`[^`\n]+`|\[[^\]\n]+\]\((?:\/api\/(?:container\/v1|personal-space)\/[^\s)\n]+|https?:\/\/[^\s)\n]+)\))/g
  let lastIndex = 0
  let match
  while ((match = tokenRe.exec(line)) !== null) {
    if (match.index > lastIndex) {
      targetEl.appendChild(doc.createTextNode(line.slice(lastIndex, match.index)))
    }
    const token = match[0]
    if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
      targetEl.appendChild(createEl(doc, 'strong', '', token.slice(2, -2)))
    } else if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
      targetEl.appendChild(createEl(doc, 'code', '', token.slice(1, -1)))
    } else if (token.startsWith('[') && token.endsWith(')')) {
      const m = token.match(/^\[([^\]\n]+)\]\(([^\s)\n]+)\)$/)
      if (m && isSafeHref(m[2])) {
        const a = createEl(doc, 'a', 'v5-ans-link', m[1])
        a.href = m[2]
        a.target = '_blank'
        a.rel = 'noopener noreferrer'
        targetEl.appendChild(a)
      } else {
        targetEl.appendChild(doc.createTextNode(token))
      }
    } else {
      targetEl.appendChild(doc.createTextNode(token))
    }
    lastIndex = match.index + token.length
  }
  if (lastIndex < line.length) {
    targetEl.appendChild(doc.createTextNode(line.slice(lastIndex)))
  }
}

function splitTableRow(line) {
  return String(line || '')
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim())
}

function isTableSeparator(line) {
  const cells = splitTableRow(line)
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c))
}

function isTableStart(lines, idx) {
  if (idx + 1 >= lines.length) return false
  const head = String(lines[idx] || '').trim()
  const sep = String(lines[idx + 1] || '').trim()
  return head.includes('|') && sep.includes('|') && isTableSeparator(sep)
}

function isAmberCalloutQuote(quoteLines) {
  const first = String(quoteLines[0] || '').trim()
  return /^(?:\[!WARNING\]|\[!CAUTION\]|\[!IMPORTANT\]|⚠️|⚠|注意[：:]|待确认|待拍板|尚余|风险[：:]|缺口[：:])/i.test(
    first,
  )
}

/**
 * Pure safe editorial Markdown renderer for open #FFFFFF S2-D AI answers.
 * Zero innerHTML, open hairline tables, 2px amber left-bar callouts (NO amber box fill!).
 */
export function renderEditorialMarkdown(containerEl, rawText, doc) {
  const d = getDocument(doc)
  if (!d || !containerEl || !rawText) return
  const lines = String(rawText).split(/\r?\n/)
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed) {
      i += 1
      continue
    }

    // Fenced code block
    if (/^```/.test(trimmed)) {
      i += 1
      const codeLines = []
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i])
        i += 1
      }
      if (i < lines.length && lines[i].trim().startsWith('```')) i += 1
      const pre = createEl(d, 'pre', 'v5-ans-code')
      pre.appendChild(createEl(d, 'code', '', codeLines.join('\n')))
      containerEl.appendChild(pre)
      continue
    }

    // Open hairline Markdown table
    if (isTableStart(lines, i)) {
      const headers = splitTableRow(lines[i])
      i += 2
      const rows = []
      while (i < lines.length) {
        const cur = lines[i].trim()
        if (!cur || !cur.includes('|') || cur.startsWith('```')) break
        rows.push(splitTableRow(cur))
        i += 1
      }
      const cols = Math.max(headers.length, ...rows.map((r) => r.length))
      const wrap = createEl(d, 'div', 'v5-open-table-wrap')
      const table = createEl(d, 'table', 'v5-open-table')
      const thead = createEl(d, 'thead')
      const htr = createEl(d, 'tr')
      for (let c = 0; c < cols; c += 1) {
        const th = createEl(d, 'th')
        appendInlineMarkdown(d, th, headers[c] ?? '')
        htr.appendChild(th)
      }
      thead.appendChild(htr)
      table.appendChild(thead)

      const tbody = createEl(d, 'tbody')
      for (const r of rows) {
        const tr = createEl(d, 'tr')
        for (let c = 0; c < cols; c += 1) {
          const td = createEl(d, 'td')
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

    // Heading
    const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/)
    if (hMatch) {
      const h = createEl(d, 'div', 'v5-ans-h')
      appendInlineMarkdown(d, h, hMatch[2].trim())
      containerEl.appendChild(h)
      i += 1
      continue
    }

    // Blockquote / 2px Amber Left-Bar Callout (NO box!)
    if (/^>\s?/.test(line)) {
      const qLines = []
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^>\s?/, ''))
        i += 1
      }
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

    // Bullet list
    if (/^\s*[-•*]\s+/.test(line)) {
      const ul = createEl(d, 'ul', 'v5-ans-list')
      while (i < lines.length && /^\s*[-•*]\s+/.test(lines[i])) {
        const li = createEl(d, 'li')
        appendInlineMarkdown(d, li, lines[i].replace(/^\s*[-•*]\s+/, ''))
        ul.appendChild(li)
        i += 1
      }
      containerEl.appendChild(ul)
      continue
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = createEl(d, 'ol', 'v5-ans-list')
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const li = createEl(d, 'li')
        appendInlineMarkdown(d, li, lines[i].replace(/^\s*\d+\.\s+/, ''))
        ol.appendChild(li)
        i += 1
      }
      containerEl.appendChild(ol)
      continue
    }

    // Paragraph
    const p = createEl(d, 'p', 'v5-ans-p')
    let first = true
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^```/.test(lines[i].trim()) &&
      !/^#{1,4}\s+/.test(lines[i].trim()) &&
      !isTableStart(lines, i) &&
      !/^>\s?/.test(lines[i]) &&
      !/^\s*[-•*]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      if (!first) p.appendChild(createEl(d, 'br'))
      appendInlineMarkdown(d, p, lines[i])
      first = false
      i += 1
    }
    containerEl.appendChild(p)
  }
}

export function createS2dStream({
  mountEl,
  doc,
  onCanvasFocus = null,
  onRetryRow = null,
  onDiscardFailed = null,
  sanitizeAgentText = (raw) => sanitizeActivityText(raw),
  nowFn = () => Date.now(),
} = {}) {
  const d = getDocument(doc)
  if (!d || !mountEl) return null

  mountEl.classList.add('v5-s2d-stream-host')
  const streamEl = createEl(d, 'div', 'v5-s2d-stream')
  mountEl.replaceChildren(streamEl)

  // Strict in-place registries: DOM nodes keyed by eventId / message seq so updates NEVER duplicate rows
  const processNodesById = new Map() // eventId -> HTMLElement (.v5-p-row)
  const renderedKeys = new Set() // seq/id keys of rendered turns & answers
  let activeRailEl = null
  let hasAnyContent = false
  let currentProjectId = null
  let timerInterval = null

  function stopLiveTimer() {
    if (timerInterval) {
      clearInterval(timerInterval)
      timerInterval = null
    }
  }

  function tickRunningTimers() {
    const now = nowFn()
    let anyRunning = false
    for (const rowEl of processNodesById.values()) {
      if (rowEl.dataset?.processStatus !== 'running') continue
      anyRunning = true
      const startedAt = rowEl.dataset?.startedAt
      const durEl = rowEl.querySelector?.('[data-live-timer="true"]')
      if (durEl && startedAt && Number.isFinite(Date.parse(startedAt))) {
        durEl.textContent = formatProcessTimerTenths(Math.max(0, now - Date.parse(startedAt)))
      }
    }
    if (!anyRunning) stopLiveTimer()
  }

  function ensureLiveTimer() {
    let anyRunning = false
    for (const rowEl of processNodesById.values()) {
      if (rowEl.dataset?.processStatus === 'running') {
        anyRunning = true
        break
      }
    }
    if (anyRunning && !timerInterval) {
      timerInterval = setInterval(tickRunningTimers, 100)
    } else if (!anyRunning && timerInterval) {
      stopLiveTimer()
    }
  }

  function scrollToBottomIfNear() {
    const nearBottom =
      mountEl.scrollHeight - mountEl.scrollTop - mountEl.clientHeight <= 140 ||
      mountEl.scrollHeight <= mountEl.clientHeight
    if (nearBottom && Number.isFinite(mountEl.scrollHeight)) {
      mountEl.scrollTop = mountEl.scrollHeight
    }
  }

  function ensureRail() {
    if (activeRailEl && activeRailEl.parentNode === streamEl) {
      return activeRailEl
    }
    const rail = createEl(d, 'div', 'v5-s2d-rail-wrap')
    streamEl.appendChild(rail)
    activeRailEl = rail
    return rail
  }

  function clearColdPlaceholder() {
    const cold = streamEl.querySelector?.('.v5-s2d-cold')
    if (cold && cold.parentNode) {
      cold.parentNode.removeChild(cold)
    }
  }

  function renderColdState() {
    streamEl.replaceChildren(createEl(d, 'div', 'v5-s2d-cold', COLD_WELCOME_COPY))
    activeRailEl = null
    hasAnyContent = false
  }

  function appendUserTurn(evt) {
    clearColdPlaceholder()
    if (hasAnyContent) {
      streamEl.appendChild(createEl(d, 'div', 'v5-s2d-divider'))
    }
    activeRailEl = null
    hasAnyContent = true

    const payload = evt.payload || evt
    const row = createEl(d, 'div', 'v5-s2d-user')
    if (evt.seq != null) row.dataset.eventSeq = String(evt.seq)

    const mark = createEl(d, 'span', 'v5-s2d-mark', '❯')
    mark.setAttribute('aria-hidden', 'true')

    const col = createEl(d, 'div', 'v5-s2d-user-col')
    const txt = createEl(d, 'p', 'v5-s2d-txt', String(payload.body || '').trim())
    col.appendChild(txt)

    // Render `↳` attachment sub-line ONLY when the turn actually has attachments (ZERO workspace file-count noise!)
    const rawAtts = Array.isArray(payload.attachments) ? payload.attachments : []
    const fileAtts = rawAtts.filter((a) => a && !isVoiceAttachment(a) && (a.filename || a.name))
    if (fileAtts.length > 0) {
      const tree = createEl(d, 'div', 'v5-s2d-att-tree')
      fileAtts.forEach((att, idx) => {
        const item = createEl(d, 'span', 'v5-s2d-att-item')
        if (idx === 0) {
          const branch = createEl(d, 'span', 'v5-s2d-branch', '↳')
          branch.setAttribute('aria-hidden', 'true')
          item.appendChild(branch)
        }
        const fname = String(att.filename || att.name)
        item.append(
          createAttachmentIconSvg(d, fname, att.mimeType),
          createEl(d, 'span', 'v5-s2d-att-name', fname),
        )
        if (att.bytes !== undefined && att.bytes !== null && Number(att.bytes) > 0) {
          item.appendChild(createEl(d, 'span', 'v5-s2d-size', `· ${formatBytes(att.bytes)}`))
        }
        tree.appendChild(item)
      })
      col.appendChild(tree)
    }

    const timeText = formatTime(evt.createdAt)
    const timeEl = createEl(d, 'span', 'v5-s2d-time', timeText)
    row.append(mark, col, timeEl)
    streamEl.appendChild(row)
  }

  function appendAgentAnswer(evt) {
    const payload = evt.payload || evt
    const rawBody = String(payload.body || '').trim()
    if (!rawBody) return
    clearColdPlaceholder()
    activeRailEl = null
    hasAnyContent = true

    const cleanBody = sanitizeAgentText(rawBody)
    if (!cleanBody) return

    // Pure #FFFFFF editorial Markdown prose — ZERO bubble/card wrapper, ZERO fake `定位/下载` file cards!
    const ansEl = createEl(d, 'div', 'v5-open-ans')
    if (evt.seq != null) ansEl.dataset.eventSeq = String(evt.seq)
    renderEditorialMarkdown(ansEl, cleanBody, d)
    streamEl.appendChild(ansEl)
  }

  function upsertProcessRow(rawRow) {
    const decoded = decodeV5ProcessEvent(rawRow)
    if (!decoded || !decoded.eventId) return null

    clearColdPlaceholder()
    hasAnyContent = true

    const rowOpts = {
      doc: d,
      nowMs: nowFn(),
      onCanvasFocus,
      onRetry: onRetryRow,
      onDiscard: onDiscardFailed,
    }

    const existing = processNodesById.get(decoded.eventId)
    if (existing) {
      patchS2dProcessRow(existing, decoded, rowOpts)
      ensureLiveTimer()
      return existing
    }

    const rail = ensureRail()
    const created = createS2dProcessRow(decoded, rowOpts)
    if (created) {
      rail.appendChild(created)
      processNodesById.set(decoded.eventId, created)
      ensureLiveTimer()
    }
    return created
  }

  function reset(projectId = null) {
    stopLiveTimer()
    currentProjectId = projectId
    processNodesById.clear()
    renderedKeys.clear()
    activeRailEl = null
    hasAnyContent = false
    renderColdState()
  }

  /**
   * Synchronize the full S2-D stream from project events, normalized `s2dProcessRowsById`,
   * and any failed outbound messages — updating every process row STRICTLY IN-PLACE by `eventId`!
   */
  function sync({
    projectId = null,
    events = [],
    processRowsById = {},
    processRowOrder = [],
    failedMessages = [],
  } = {}) {
    if (projectId !== currentProjectId) {
      reset(projectId)
    }

    const evList = Array.isArray(events) ? events : []
    const seenProcessIds = new Set()

    for (const evt of evList) {
      if (!evt || typeof evt !== 'object') continue
      const payload = evt.payload && typeof evt.payload === 'object' ? evt.payload : evt
      const role = evt.actor?.role || 'system'

      // 1. Process trace event -> strict in-place update by eventId!
      const decodedProc = decodeV5ProcessEvent(evt)
      if (decodedProc) {
        const latestStateRow = processRowsById?.[decodedProc.eventId]
        upsertProcessRow(latestStateRow || decodedProc)
        seenProcessIds.add(decodedProc.eventId)
        continue
      }

      // 2. Skip non-visual telemetry frames (`background_tasks`, `swarm_snapshot`, `swarm_post`, `coordinator_receipt`, `file_updated` fake cards)
      if (
        payload.kind === 'team_activity' ||
        payload.kind === 'tool_activity' ||
        payload.kind === 'coordinator_receipt' ||
        payload.kind === 'file_updated' ||
        payload.kind === 'swarm_board_post' ||
        payload.kind === 'agent_handoff' ||
        payload.kind === 'agent_challenge'
      ) {
        continue
      }

      const key = evt.seq != null ? `seq:${evt.seq}` : evt.id ? `id:${evt.id}` : null
      if (key && renderedKeys.has(key)) continue

      if (payload.kind === 'text') {
        if (role === 'customer') {
          appendUserTurn(evt)
          if (key) renderedKeys.add(key)
        } else if (role === 'agent') {
          appendAgentAnswer(evt)
          if (key) renderedKeys.add(key)
        }
      }
    }

    // 3. Reconcile any process rows present in `state.s2dProcessRowsById` (including live updates & stop-interrupted rows)
    const order = Array.isArray(processRowOrder) && processRowOrder.length > 0
      ? processRowOrder
      : Object.keys(processRowsById || {})
    for (const id of order) {
      const row = processRowsById?.[id]
      if (!row) continue
      upsertProcessRow(row)
      seenProcessIds.add(id)
    }

    // 4. Failed outbound messages -> borderless inline fault row on 1px rail with `点击重试` (ZERO red box!)
    const activeFailedIds = new Set()
    for (const failed of Array.isArray(failedMessages) ? failedMessages : []) {
      if (!failed || !failed.localId) continue
      const fid = `failed_${failed.localId}`
      activeFailedIds.add(fid)
      upsertProcessRow({
        eventId: fid,
        kind: 'thought',
        status: 'failed',
        verb: failed.retrying ? '正在重新发送' : '消息发送失败',
        summary: failed.errorMessage || failed.body || '网络波动，可点击重试',
        resumable: !failed.retrying,
        retryLocalId: failed.localId,
      })
    }

    // Remove resolved failed-message inline rows
    for (const [id, node] of Array.from(processNodesById.entries())) {
      if (id.startsWith('failed_') && !activeFailedIds.has(id)) {
        node.parentNode?.removeChild(node)
        processNodesById.delete(id)
      }
    }

    if (!hasAnyContent && streamEl.childNodes.length === 0) {
      renderColdState()
    }

    ensureLiveTimer()
    scrollToBottomIfNear()
  }

  function destroy() {
    stopLiveTimer()
    processNodesById.clear()
    renderedKeys.clear()
    mountEl.replaceChildren()
  }

  renderColdState()

  return {
    el: streamEl,
    sync,
    upsertProcessRow,
    reset,
    getProcessRowElement: (eventId) => processNodesById.get(eventId) || null,
    getProcessRowCount: () => processNodesById.size,
    destroy,
  }
}
