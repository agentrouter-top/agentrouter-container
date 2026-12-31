// Real Line-Level Source Citation Pills & Single Anchored Quick-Peek Popover (`v5-stream/citation-peek.js`).
// Pure DOM builders only (zero raw HTML string sinks), zero fabricated citations on ordinary text.

import { fetchProjectFileLines } from '../../modules/api/project-files-annotations.js'
import { createEl, getDocument } from './dom-svg.js'

export function formatCitationLocation(startLine, endLine) {
  const s = Math.max(1, Math.floor(Number(startLine) || 1))
  const e = Math.max(s, Math.floor(Number(endLine) || s))
  return s === e ? `第 ${s} 行` : `第 ${s}–${e} 行`
}

export function normalizeValidCitations(rawList) {
  if (!Array.isArray(rawList) || rawList.length === 0) return []
  const valid = []
  const seen = new Set()
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') continue
    const fileId = String(raw.fileId || '').trim()
    const startLine = Number(raw.startLine)
    const endLine = Number(raw.endLine)
    if (
      !fileId ||
      !Number.isInteger(startLine) ||
      startLine < 1 ||
      !Number.isInteger(endLine) ||
      endLine < startLine
    ) {
      continue
    }
    const rawHeader = raw.headerLine !== undefined && raw.headerLine !== null ? Number(raw.headerLine) : undefined
    const headerLine =
      rawHeader !== undefined && Number.isInteger(rawHeader) && rawHeader >= 1 && rawHeader < startLine
        ? rawHeader
        : undefined
    const filename = String(raw.filename || '').trim()
    const label = String(raw.label || '').trim()
    const excerpt = typeof raw.excerpt === 'string' ? raw.excerpt : ''
    const key = `${fileId}:${startLine}:${endLine}:${headerLine ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    valid.push({
      id: raw.id ? String(raw.id).trim() : '',
      fileId,
      filename,
      startLine,
      endLine,
      ...(headerLine !== undefined ? { headerLine } : {}),
      ...(excerpt ? { excerpt } : {}),
      ...(label ? { label } : {}),
    })
  }
  return valid
}

/**
 * RFC-4180-compatible single-line CSV/TSV parser.
 * Returns `null` on unbalanced quotes so malformed tabular rows safely fall back to `<blockquote>`.
 */
export function parseDelimitedLine(line, delimiter = ',') {
  const str = String(line ?? '')
  const cells = []
  let cur = ''
  let inQuotes = false
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i]
    if (inQuotes) {
      if (ch === '"') {
        if (str[i + 1] === '"') {
          cur += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        cur += ch
      }
    } else if (ch === '"' && cur.length === 0) {
      inQuotes = true
    } else if (ch === delimiter) {
      cells.push(cur.trim())
      cur = ''
    } else {
      cur += ch
    }
  }
  if (inQuotes) return null
  cells.push(cur.trim())
  return cells
}

function tryBuildConsistentTableData(filename, headerText, lines) {
  const lower = String(filename || '').trim().toLowerCase()
  const isTsv = lower.endsWith('.tsv')
  const isCsv = lower.endsWith('.csv')
  if (!isCsv && !isTsv) return null
  if (typeof headerText !== 'string' || !headerText.trim()) return null
  if (!Array.isArray(lines) || lines.length === 0) return null

  const delimiter = isTsv ? '\t' : ','
  const headers = parseDelimitedLine(headerText, delimiter)
  if (!headers || headers.length < 2) return null

  const rows = []
  for (const ln of lines) {
    const parsed = parseDelimitedLine(ln, delimiter)
    if (!parsed || parsed.length !== headers.length) return null
    rows.push(parsed)
  }
  return { headers, rows }
}

/**
 * Builds the inline row of clickable citation pills for an Agent `text` message.
 * Returns `null` when there are zero valid citations (ordinary messages stay untouched).
 */
export function buildCitationPillsRow({ doc, citations, projectId = null, onOpenCitation = null }) {
  const valid = normalizeValidCitations(citations)
  if (valid.length === 0) return null
  const d = getDocument(doc)
  if (!d) return null

  const row = createEl(d, 'div', 'v6-cite-row')
  row.dataset.citationRow = 'true'
  for (const cite of valid) {
    const btn = createEl(d, 'button', 'v6-cite-pill')
    btn.type = 'button'
    btn.dataset.citationPill = 'true'
    btn.dataset.citationFileId = cite.fileId
    btn.dataset.citationStartLine = String(cite.startLine)
    btn.dataset.citationEndLine = String(cite.endLine)
    if (cite.headerLine !== undefined) btn.dataset.citationHeaderLine = String(cite.headerLine)
    const loc = formatCitationLocation(cite.startLine, cite.endLine)
    const displayLabel = cite.label || `${cite.filename || cite.fileId} · ${loc}`
    btn.append(
      createEl(d, 'span', 'v6-cite-pill-ico', '¶'),
      createEl(d, 'span', 'v6-cite-pill-label', displayLabel),
    )
    btn.setAttribute('aria-label', `查看来源 ${displayLabel}`)
    btn.addEventListener('click', (e) => {
      e?.stopPropagation?.()
      onOpenCitation?.(cite, btn, projectId)
    })
    row.appendChild(btn)
  }
  return row
}

/**
 * Manages at most ONE anchored light quick-peek popover (`.v6-cite-peek`) across the stream.
 */
export function createCitationPeekController({
  doc = null,
  win = typeof window !== 'undefined' ? window : null,
  fetchLinesFn = fetchProjectFileLines,
  onOpenPreviewDrawer = null,
} = {}) {
  const d = getDocument(doc)
  let backdropEl = null
  let popoverEl = null
  let activeKey = ''
  let activeRequestId = 0

  function close() {
    activeRequestId += 1
    activeKey = ''
    backdropEl?.remove?.()
    popoverEl?.remove?.()
    backdropEl = null
    popoverEl = null
    d?.removeEventListener?.('keydown', onKeyDown)
  }

  function onKeyDown(e) {
    if (e?.key === 'Escape') {
      e.preventDefault?.()
      close()
    }
  }

  function positionPopover(anchorEl) {
    if (!popoverEl) return
    const rect = anchorEl?.getBoundingClientRect?.()
    const vw = Number(win?.innerWidth || 1440)
    const vh = Number(win?.innerHeight || 900)
    if (!rect) {
      popoverEl.style.top = '96px'
      popoverEl.style.left = '80px'
      return
    }
    const maxW = Math.min(540, vw - 24)
    const left = Math.round(Math.max(12, Math.min(rect.left, vw - maxW - 12)))
    popoverEl.style.left = `${left}px`
    if (rect.bottom + 260 > vh && rect.top > 220) {
      popoverEl.style.bottom = `${Math.max(12, Math.round(vh - rect.top + 8))}px`
      popoverEl.style.top = ''
    } else {
      popoverEl.style.top = `${Math.round(rect.bottom + 8)}px`
      popoverEl.style.bottom = ''
    }
  }

  function renderBodyContent(bodyEl, data) {
    const filename = String(data?.filename || '')
    const lines = Array.isArray(data?.lines) ? data.lines : []
    const startLine = Number(data?.startLine) || 1
    const tableData = tryBuildConsistentTableData(filename, data?.headerText, lines)

    if (tableData) {
      const wrap = createEl(d, 'div', 'v6-cite-table-wrap')
      const table = createEl(d, 'table', 'v6-cite-table')
      const thead = createEl(d, 'thead')
      const htr = createEl(d, 'tr')
      htr.appendChild(createEl(d, 'th', 'v6-cite-lnum-col', '行'))
      for (const hCell of tableData.headers) {
        htr.appendChild(createEl(d, 'th', '', hCell))
      }
      thead.appendChild(htr)
      table.appendChild(thead)

      const tbody = createEl(d, 'tbody')
      tableData.rows.forEach((cells, idx) => {
        const tr = createEl(d, 'tr')
        tr.appendChild(createEl(d, 'td', 'v6-cite-lnum-col', String(startLine + idx)))
        for (const cell of cells) {
          tr.appendChild(createEl(d, 'td', '', cell))
        }
        tbody.appendChild(tr)
      })
      table.appendChild(tbody)
      wrap.appendChild(table)
      bodyEl.replaceChildren(wrap)
      return
    }

    const quote = createEl(d, 'blockquote', 'v6-cite-quote')
    lines.forEach((lineText, idx) => {
      const lnRow = createEl(d, 'div', 'v6-cite-quote-line')
      lnRow.append(
        createEl(d, 'span', 'v6-cite-lnum', String(startLine + idx)),
        createEl(d, 'span', 'v6-cite-ltxt', lineText === '' ? ' ' : lineText),
      )
      quote.appendChild(lnRow)
    })
    bodyEl.replaceChildren(quote)
  }

  async function open({ projectId, citation, anchorEl = null }) {
    if (!d?.body || !citation || !citation.fileId) return null
    const nextKey = `${projectId || ''}:${citation.fileId}:${citation.startLine}:${citation.endLine}:${citation.headerLine ?? ''}`
    if (popoverEl && activeKey === nextKey) {
      close()
      return null
    }
    close()
    activeKey = nextKey
    const reqId = activeRequestId

    backdropEl = createEl(d, 'div', 'v6-cite-peek-backdrop')
    backdropEl.addEventListener('click', () => close())

    popoverEl = createEl(d, 'section', 'v6-cite-peek')
    popoverEl.setAttribute('role', 'dialog')
    popoverEl.setAttribute('aria-label', '原文来源速览')
    popoverEl.dataset.citationFileId = citation.fileId

    const locText = formatCitationLocation(citation.startLine, citation.endLine)
    const head = createEl(d, 'div', 'v6-cite-peek-head')
    const headMeta = createEl(d, 'div', 'v6-cite-peek-meta')
    const nameEl = createEl(d, 'span', 'v6-cite-peek-filename', citation.filename || citation.fileId)
    const locEl = createEl(d, 'span', 'v6-cite-peek-loc', locText)
    headMeta.append(nameEl, locEl)
    const closeBtn = createEl(d, 'button', 'v6-cite-peek-close', '×')
    closeBtn.type = 'button'
    closeBtn.setAttribute('aria-label', '关闭原文速览')
    closeBtn.addEventListener('click', () => close())
    head.append(headMeta, closeBtn)

    const bodyEl = createEl(d, 'div', 'v6-cite-peek-body')
    bodyEl.appendChild(createEl(d, 'div', 'v6-cite-peek-loading', '正在读取原文片段…'))

    let resolvedMeta = {
      fileId: citation.fileId,
      filename: citation.filename || citation.fileId,
      path: citation.filename || citation.fileId,
      startLine: citation.startLine,
      endLine: citation.endLine,
    }

    const foot = createEl(d, 'div', 'v6-cite-peek-foot')
    const openBtn = createEl(d, 'button', 'v6-cite-open-btn', '打开原件')
    openBtn.type = 'button'
    openBtn.dataset.action = 'open-citation-source'
    openBtn.addEventListener('click', () => {
      const target = { ...resolvedMeta }
      close()
      onOpenPreviewDrawer?.({
        projectId,
        fileId: target.fileId,
        filename: target.filename,
        path: target.path,
        mode: 'read',
        source: 'chat',
        startLine: target.startLine,
        endLine: target.endLine,
      })
    })
    foot.appendChild(openBtn)

    popoverEl.append(head, bodyEl, foot)
    d.body.append(backdropEl, popoverEl)
    positionPopover(anchorEl)
    d.addEventListener?.('keydown', onKeyDown)

    try {
      const data = await fetchLinesFn(projectId, citation.fileId, {
        startLine: citation.startLine,
        endLine: citation.endLine,
        ...(citation.headerLine !== undefined ? { headerLine: citation.headerLine } : {}),
      })
      if (reqId !== activeRequestId || !popoverEl) return data
      if (data?.filename) {
        nameEl.textContent = data.filename
        resolvedMeta = {
          fileId: data.fileId || citation.fileId,
          filename: data.filename,
          path: data.path || data.filename,
          startLine: data.startLine || citation.startLine,
          endLine: data.endLine || citation.endLine,
        }
      }
      renderBodyContent(bodyEl, data)
      return data
    } catch (err) {
      if (reqId !== activeRequestId || !popoverEl) return null
      bodyEl.replaceChildren(
        createEl(d, 'div', 'v6-cite-peek-error', err?.message || '无法读取该原文片段'),
      )
      return null
    }
  }

  return {
    open,
    close,
    isOpen: () => Boolean(popoverEl),
    getPopoverEl: () => popoverEl,
    destroy: close,
  }
}
