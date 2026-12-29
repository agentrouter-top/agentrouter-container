// Safe DOM A4 Block & Inline Builders (real `<br>` breaks, porcelain GFM Alert Callouts,
// `☑`/`☐` task lists, proportional tables, and copyable code blocks — pure createElement/createTextNode DOM).

import { appendGfmInlineTokens } from '../../kit/markdown-gfm.js'
import { copyTextToClipboard, el, extractSectionCode, isSafeExternalUrl } from './dom-utils.js'
import {
  A4_COMPACT_BREAKPOINT_PX,
  A4_COMPACT_DESK_PAD_PX,
  A4_COMPACT_MARGIN_RESERVE_PX,
  A4_CONTENT_BUDGET_PX,
  A4_CONTENT_WIDTH_PX,
  A4_PAGE_GAP_PX,
  GFM_ALERT_META,
  computeTableColumnPercents,
  parseGfmAlertCallout,
  splitExplicitMarkdownChunks,
  splitOutsideInlineCode,
  stripInlineMarkdownForMeasure,
  visualTextLength,
} from './a4-markdown-preprocess.js'

export {
  A4_COMPACT_BREAKPOINT_PX,
  A4_COMPACT_DESK_PAD_PX,
  A4_COMPACT_MARGIN_RESERVE_PX,
  A4_CONTENT_BUDGET_PX,
  A4_CONTENT_WIDTH_PX,
  A4_PAGE_GAP_PX,
  GFM_ALERT_META,
  computeTableColumnPercents,
  parseGfmAlertCallout,
  splitExplicitMarkdownChunks,
  stripInlineMarkdownForMeasure,
  visualTextLength,
}

const HTML_BR_RE = /<br\s*\/?>/gi
const TASK_PREFIX_RE = /^(?:(☑|☐)|\[([ xX])\])\s+([\s\S]*)$/

const INLINE_GFM_OPTS = {
  codeClass: 'v5-a4-code-inline',
  delClass: 'v5-a4-del',
  linkClass: 'v5-a4-link',
  renderLink({ href, text: label }) {
    if (isSafeExternalUrl(href)) {
      return el('a', { className: 'v5-a4-link', href, target: '_blank', rel: 'noopener noreferrer', text: label })
    }
    return el('span', { className: 'v5-a4-link-ref', text: label })
  },
}

/**
 * Safe DOM inline renderer: renders `<br>`/`<br/>` outside code spans as real `<br>` elements,
 * strips stray inline HTML comments, and delegates all GFM inline tokens cleanly (pure DOM).
 */
export function appendInlineA4Text(parent, text) {
  const doc = parent?.ownerDocument || (typeof document !== 'undefined' ? document : null)
  const raw = String(text ?? '')
  if (!raw) return

  const segments = ['']
  for (const part of splitOutsideInlineCode(raw)) {
    if (part.isCode) {
      segments[segments.length - 1] += part.text
      continue
    }
    const cleanPart = part.text.replace(/<!--[\s\S]*?-->/g, '')
    const pieces = cleanPart.split(HTML_BR_RE)
    segments[segments.length - 1] += pieces[0]
    for (let k = 1; k < pieces.length; k += 1) {
      segments.push(pieces[k])
    }
  }

  for (let i = 0; i < segments.length; i += 1) {
    if (i > 0 && doc) parent.appendChild(doc.createElement('br'))
    if (segments[i]) appendGfmInlineTokens(parent, segments[i], INLINE_GFM_OPTS)
  }
}

export function createA4TableShell(block, colPercents, isContinuation = false) {
  const headers = Array.isArray(block.headers) ? block.headers : []
  const aligns = Array.isArray(block.aligns) ? block.aligns : []
  const colCount = Math.max(1, colPercents.length || headers.length)
  const tbl = el('table', {
    className: `v5-a4-table${isContinuation ? ' is-continuation' : ''}`,
    dataset: isContinuation ? { tableContinuation: '1' } : null,
  })
  const colgroup = el('colgroup')
  for (let c = 0; c < colCount; c += 1) {
    const pct = colPercents[c] || Math.round((100 / colCount) * 10) / 10
    colgroup.appendChild(el('col', { style: { width: `${pct}%` } }))
  }
  tbl.appendChild(colgroup)

  const thead = el('thead')
  if (isContinuation) {
    thead.appendChild(
      el('tr', { className: 'v5-a4-cont-row' }, el('th', { colspan: String(colCount) }, el('span', { className: 'v5-a4-cont-badge', text: '（续表）' }))),
    )
  }
  const hTr = el('tr')
  for (let c = 0; c < colCount; c += 1) {
    const align = aligns[c]
    const th = el('th', { style: align && align !== 'left' ? { textAlign: align } : null })
    appendInlineA4Text(th, headers[c] ?? '')
    hTr.appendChild(th)
  }
  thead.appendChild(hTr)
  tbl.appendChild(thead)
  const tbody = el('tbody')
  tbl.appendChild(tbody)
  return { tbl, tbody, colCount, aligns }
}

export function createA4TableBodyRow(row, colCount, aligns = []) {
  const tr = el('tr')
  for (let c = 0; c < colCount; c += 1) {
    const align = aligns[c]
    const td = el('td', { style: align && align !== 'left' ? { textAlign: align } : null })
    appendInlineA4Text(td, Array.isArray(row) ? (row[c] ?? '') : '')
    tr.appendChild(td)
  }
  return tr
}

export function createA4ListItemEl(itemText, depth = 0) {
  const li = el('li')
  const safeDepth = Math.max(0, Number(depth) || 0)
  if (safeDepth > 0) {
    li.dataset.listDepth = String(safeDepth)
    li.style.marginLeft = `${safeDepth * 20}px`
  }
  const taskMatch = TASK_PREFIX_RE.exec(String(itemText || '').trimStart())
  if (taskMatch) {
    const checked = taskMatch[1] === '☑' || (taskMatch[2] || '').toLowerCase() === 'x'
    li.dataset.taskItem = '1'
    li.style.listStyleType = 'none'
    li.appendChild(
      el('span', {
        className: 'v5-a4-task-box',
        text: checked ? '☑' : '☐',
        dataset: { taskChecked: checked ? 'true' : 'false' },
        style: { marginRight: '6px', fontWeight: '600', color: checked ? '#0F766E' : '#64748B' },
      }),
    )
    appendInlineA4Text(li, taskMatch[3] || '')
    return li
  }
  appendInlineA4Text(li, itemText)
  return li
}

export function createA4CodeBlockEl(lines = [], { isContinuation = false } = {}) {
  const preEl = el('pre', { className: 'v5-a4-code-pre', text: (lines || []).join('\n') })
  const copyBtn = el('button', {
    type: 'button',
    className: 'v5-a4-code-copy-btn',
    text: '复制代码',
    dataset: { a4Action: 'copy-code' },
    on: {
      click: async () => {
        const ok = await copyTextToClipboard(preEl.textContent || '')
        if (!ok) return
        copyBtn.textContent = '已复制'
        setTimeout(() => { copyBtn.textContent = '复制代码' }, 1500)
      },
    },
  })
  return el('div', { className: `v5-a4-code-block${isContinuation ? ' is-continuation' : ''}` }, copyBtn, preEl)
}

export function renderA4BlockEl(block) {
  if (!block) return null
  if (block.type === 'heading') {
    const cls = block.level === 1 ? 'v5-a4-h1' : block.level === 2 ? 'v5-a4-h2' : 'v5-a4-h3'
    const hEl = el(`h${Math.min(4, Math.max(1, block.level))}`, {
      className: cls,
      dataset: { headingText: block.text, sectionCode: extractSectionCode(block.text) || '' },
    })
    appendInlineA4Text(hEl, block.text)
    return hEl
  }
  if (block.type === 'paragraph') {
    const pEl = el('p', { className: 'v5-a4-p' })
    appendInlineA4Text(pEl, block.text)
    return pEl
  }
  if (block.type === 'blockquote') {
    const alert = parseGfmAlertCallout(block.text)
    if (alert) {
      const callout = el('div', {
        className: `v5-a4-callout is-gfm-alert is-alert-${alert.tone}`,
        dataset: { gfmAlert: alert.kind },
        style: { borderLeftColor: alert.accent, backgroundColor: alert.bg },
      })
      callout.appendChild(
        el('div', {
          className: 'v5-a4-callout-badge',
          text: alert.badge,
          style: { fontSize: '12px', fontWeight: '700', color: alert.accent, marginBottom: alert.body ? '4px' : '0' },
        }),
      )
      if (alert.body) {
        const bodyEl = el('div', { className: 'v5-a4-callout-body' })
        appendInlineA4Text(bodyEl, alert.body)
        callout.appendChild(bodyEl)
      }
      return callout
    }
    const callout = el('div', { className: 'v5-a4-callout' })
    appendInlineA4Text(callout, block.text)
    return callout
  }
  if (block.type === 'hr') return el('hr', { className: 'v5-a4-hr' })
  if (block.type === 'table') {
    const colPercents =
      Array.isArray(block.colPercents) && block.colPercents.length > 0
        ? block.colPercents
        : computeTableColumnPercents(block.headers, block.rows)
    const { tbl, tbody, colCount, aligns } = createA4TableShell(block, colPercents, Boolean(block.isContinuation))
    for (const row of block.rows || []) tbody.appendChild(createA4TableBodyRow(row, colCount, aligns))
    return tbl
  }
  if (block.type === 'list') {
    const startNum = block.ordered && Number(block.start) > 1 ? Number(block.start) : 1
    const listEl = el(block.ordered ? 'ol' : 'ul', {
      className: 'v5-a4-list',
      ...(block.ordered && startNum > 1 ? { start: String(startNum) } : {}),
    })
    const items = block.items || []
    for (let i = 0; i < items.length; i += 1) listEl.appendChild(createA4ListItemEl(items[i], block.depths?.[i] || 0))
    return listEl
  }
  if (block.type === 'code') {
    return createA4CodeBlockEl(block.lines || [], { isContinuation: Boolean(block.isContinuation) })
  }
  return null
}

export function renderA4PageBlocks(contentHost, page) {
  for (const block of page.blocks || []) {
    const cached = block?._domNode || null
    if (block && '_domNode' in block) block._domNode = null
    const node = cached || renderA4BlockEl(block)
    if (node) contentHost.appendChild(node)
  }
}
