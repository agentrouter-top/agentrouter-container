// Safe DOM builders, inline SVG motifs, clipboard & pure-DOM Markdown renderer for XuZhang V5 Extras.
// STRICT SECURITY INVARIANT: Pure DOM element/text-node builders ONLY; zero raw HTML injection.

const SVG_NS = 'http://www.w3.org/2000/svg'

export function resolveDoc(docOverride = null) {
  if (docOverride) return docOverride
  return typeof document !== 'undefined' ? document : null
}

export function resolveWin(winOverride = null) {
  if (winOverride) return winOverride
  return typeof window !== 'undefined' ? window : null
}

export function clearEl(node) {
  if (!node) return
  if (typeof node.replaceChildren === 'function') {
    node.replaceChildren()
    return
  }
  while (node.firstChild) {
    node.removeChild(node.firstChild)
  }
}

export function h(tag, attrs = {}, children = [], docOverride = null) {
  const d = resolveDoc(docOverride)
  if (!d) return null
  const el = d.createElement(tag)
  if (attrs && typeof attrs === 'object') {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue
      if (k === 'class' || k === 'className') {
        el.className = String(v)
      } else if (k === 'text') {
        el.textContent = String(v)
      } else if (k === 'value') {
        el.value = String(v)
      } else if (k === 'checked') {
        el.checked = Boolean(v)
      } else if (k === 'disabled') {
        el.disabled = Boolean(v)
      } else if (k === 'dataset' && typeof v === 'object') {
        for (const [dk, dv] of Object.entries(v)) {
          if (dv !== undefined && dv !== null) el.dataset[dk] = String(dv)
        }
      } else if (k === 'style' && typeof v === 'object') {
        for (const [sk, sv] of Object.entries(v)) {
          if (sv !== undefined && sv !== null) el.style[sk] = String(sv)
        }
      } else if (k === 'on' && typeof v === 'object') {
        for (const [ev, fn] of Object.entries(v)) {
          if (typeof fn === 'function') el.addEventListener(ev, fn)
        }
      } else if (v === true) {
        el.setAttribute(k, '')
      } else {
        el.setAttribute(k, String(v))
      }
    }
  }

  const list = Array.isArray(children) ? children : [children]
  for (const child of list) {
    if (child === null || child === undefined || child === false) continue
    if (typeof child === 'string' || typeof child === 'number') {
      el.appendChild(d.createTextNode(String(child)))
    } else {
      el.appendChild(child)
    }
  }
  return el
}

export function svgEl(tag, attrs = {}, children = [], docOverride = null) {
  const d = resolveDoc(docOverride)
  if (!d) return null
  const el =
    typeof d.createElementNS === 'function'
      ? d.createElementNS(SVG_NS, tag)
      : d.createElement(tag)
  if (attrs && typeof attrs === 'object') {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue
      el.setAttribute(k, String(v))
    }
  }
  const list = Array.isArray(children) ? children : [children]
  for (const child of list) {
    if (child) el.appendChild(child)
  }
  return el
}

export function dispatchWindowEvent(name, detail, winOverride = null) {
  const w = resolveWin(winOverride)
  if (!w || typeof w.dispatchEvent !== 'function') return false
  try {
    const evt =
      typeof CustomEvent === 'function'
        ? new CustomEvent(name, { detail })
        : { type: name, detail }
    return w.dispatchEvent(evt)
  } catch {
    return false
  }
}

export function computeUtf8Bytes(text) {
  const str = String(text ?? '')
  if (typeof TextEncoder === 'function') {
    return new TextEncoder().encode(str).byteLength
  }
  return unescape(encodeURIComponent(str)).length
}

export function formatKbReadout(bytes) {
  const n = Math.max(0, Number(bytes) || 0)
  const kb = n / 1024
  return kb < 10 ? `${kb.toFixed(1)} KB` : `${Math.round(kb)} KB`
}

export function formatFileSizeShort(bytes) {
  const n = Math.max(0, Number(bytes) || 0)
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(2)} MB`
}

export function formatExpiryRemainingZh(expiresAtIso, nowMs = Date.now()) {
  if (!expiresAtIso) return '有效期内'
  const ts = Date.parse(expiresAtIso)
  if (!Number.isFinite(ts)) return '有效期内'
  const diffMs = ts - nowMs
  if (diffMs <= 0) return '已过期'
  const hours = Math.ceil(diffMs / 3_600_000)
  if (hours <= 24) return `${hours} 小时内有效`
  const days = Math.ceil(diffMs / 86_400_000)
  return `${days} 天内有效`
}

export function formatExpiryDateShort(expiresAtIso) {
  if (!expiresAtIso) return ''
  const d = new Date(expiresAtIso)
  if (Number.isNaN(d.getTime())) return ''
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${mi}`
}

export async function copyTextToClipboard(text, winOverride = null, docOverride = null) {
  const value = String(text ?? '')
  const w = resolveWin(winOverride)
  const d = resolveDoc(docOverride)
  if (w?.navigator?.clipboard?.writeText) {
    try {
      await w.navigator.clipboard.writeText(value)
      return true
    } catch {
      // fall through to textarea copy fallback
    }
  }
  if (!d?.body || typeof d.createElement !== 'function') return false
  try {
    const ta = d.createElement('textarea')
    ta.value = value
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.left = '-9999px'
    ta.style.opacity = '0'
    d.body.appendChild(ta)
    ta.select?.()
    const ok = typeof d.execCommand === 'function' ? d.execCommand('copy') : false
    ta.remove?.()
    return Boolean(ok)
  } catch {
    return false
  }
}

// ---- Reusable Hairline SVG Icons (Zero external assets, zero innerHTML) ----------------------------------

export function createBrandMarkSvg(className = 'v5x-brand-mark', docOverride = null) {
  return svgEl(
    'svg',
    { class: className, viewBox: '0 0 28 28', 'aria-hidden': 'true' },
    [
      svgEl('rect', { width: '28', height: '28', rx: '7', fill: '#151320' }, [], docOverride),
      svgEl(
        'path',
        {
          d: 'M9 7.5h7.6l3.4 3.4v9.6H9z',
          fill: 'none',
          stroke: '#C4BCEA',
          'stroke-width': '1.35',
          'stroke-linejoin': 'round',
        },
        [],
        docOverride,
      ),
      svgEl(
        'path',
        {
          d: 'M16.6 7.5v3.4H20',
          fill: 'none',
          stroke: '#C4BCEA',
          'stroke-width': '1.35',
          'stroke-linejoin': 'round',
        },
        [],
        docOverride,
      ),
      svgEl(
        'path',
        {
          d: 'M11.6 14.4h5.8M11.6 17.2h3.9',
          stroke: '#F5F3FA',
          'stroke-width': '1.35',
          'stroke-linecap': 'round',
        },
        [],
        docOverride,
      ),
    ],
    docOverride,
  )
}

export function createShareLinkSvg(className = 'v5x-ico-share', docOverride = null) {
  return svgEl(
    'svg',
    {
      class: className,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.5',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    [
      svgEl('path', { d: 'M6.7 9.3l2.6-2.6' }, [], docOverride),
      svgEl(
        'path',
        { d: 'M5.5 11.8l-1.2 1.2a2.5 2.5 0 0 1-3.5-3.5l2-2a2.5 2.5 0 0 1 3.5 0' },
        [],
        docOverride,
      ),
      svgEl(
        'path',
        { d: 'M10.5 4.2l1.2-1.2a2.5 2.5 0 0 1 3.5 3.5l-2 2a2.5 2.5 0 0 1-3.5 0' },
        [],
        docOverride,
      ),
    ],
    docOverride,
  )
}

export function createCopySvg(className = 'v5x-ico-copy', docOverride = null) {
  return svgEl(
    'svg',
    {
      class: className,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.6',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    [
      svgEl('rect', { x: '5.2', y: '5.2', width: '8.3', height: '8.3', rx: '1.6' }, [], docOverride),
      svgEl(
        'path',
        { d: 'M10.8 5.2V3.6A1.6 1.6 0 0 0 9.2 2H3.6A1.6 1.6 0 0 0 2 3.6v5.6a1.6 1.6 0 0 0 1.6 1.6h1.6' },
        [],
        docOverride,
      ),
    ],
    docOverride,
  )
}

export function createDownloadSvg(className = 'v5x-ico-dl', docOverride = null) {
  return svgEl(
    'svg',
    {
      class: className,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.65',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    [
      svgEl('path', { d: 'M8 2.5v7.8M4.8 7.5L8 10.7l3.2-3.2M3 13h10' }, [], docOverride),
    ],
    docOverride,
  )
}

export function createLockGlyphSvg(className = 'v5x-tab-lock-glyph', docOverride = null) {
  return svgEl(
    'svg',
    {
      class: className,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.5',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    [
      svgEl('rect', { x: '3.5', y: '7', width: '9', height: '6.5', rx: '1.6' }, [], docOverride),
      svgEl('path', { d: 'M5.5 7V5.2a2.5 2.5 0 0 1 5 0V7' }, [], docOverride),
    ],
    docOverride,
  )
}

export function createPasscodeLockSvg(docOverride = null) {
  return svgEl(
    'svg',
    {
      viewBox: '0 0 20 20',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.6',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    [
      svgEl('rect', { x: '4', y: '9', width: '12', height: '8', rx: '2.2' }, [], docOverride),
      svgEl('path', { d: 'M6.8 9V6.5a3.2 3.2 0 0 1 6.4 0V9' }, [], docOverride),
      svgEl('circle', { cx: '10', cy: '13', r: '1', fill: 'currentColor', stroke: 'none' }, [], docOverride),
    ],
    docOverride,
  )
}

export function createEyeSvg(visible = false, docOverride = null) {
  const children = [
    svgEl(
      'path',
      { d: 'M2.2 10s2.8-5 7.8-5 7.8 5 7.8 5-2.8 5-7.8 5-7.8-5-7.8-5z' },
      [],
      docOverride,
    ),
    svgEl('circle', { cx: '10', cy: '10', r: '2.2' }, [], docOverride),
  ]
  if (visible) {
    children.push(svgEl('path', { d: 'M3.5 3.5l13 13' }, [], docOverride))
  }
  return svgEl(
    'svg',
    {
      viewBox: '0 0 20 20',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.5',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    children,
    docOverride,
  )
}

export function createBookmarkSvg(className = 'v5x-rpp-ico', docOverride = null) {
  return svgEl(
    'svg',
    {
      class: className,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.45',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    [
      svgEl('path', { d: 'M4 2.2h8a1 1 0 0 1 1 1v10.6l-5-2.7-5 2.7V3.2a1 1 0 0 1 1-1z' }, [], docOverride),
    ],
    docOverride,
  )
}

export function createSwarmMotifSvg(docOverride = null) {
  return svgEl(
    'svg',
    {
      class: 'v5x-gate-motif',
      viewBox: '0 0 176 56',
      fill: 'none',
      'aria-hidden': 'true',
    },
    [
      svgEl('line', { x1: '88', y1: '16', x2: '36', y2: '40', stroke: '#CFC8E6', 'stroke-width': '1.25', 'stroke-dasharray': '3 3' }, [], docOverride),
      svgEl('line', { x1: '88', y1: '16', x2: '88', y2: '41', stroke: '#CFC8E6', 'stroke-width': '1.25' }, [], docOverride),
      svgEl('line', { x1: '88', y1: '16', x2: '140', y2: '40', stroke: '#CFC8E6', 'stroke-width': '1.25', 'stroke-dasharray': '3 3' }, [], docOverride),
      svgEl('rect', { x: '64', y: '4', width: '48', height: '22', rx: '11', fill: '#F5F3FA', stroke: '#5B4D96', 'stroke-width': '1.4' }, [], docOverride),
      svgEl('circle', { cx: '76', cy: '15', r: '3', fill: '#5B4D96' }, [], docOverride),
      svgEl('line', { x1: '83', y1: '15', x2: '102', y2: '15', stroke: '#5B4D96', 'stroke-width': '1.4', 'stroke-linecap': 'round' }, [], docOverride),
      svgEl('rect', { x: '16', y: '34', width: '40', height: '18', rx: '9', fill: '#FFFFFF', stroke: '#C5BDDD', 'stroke-width': '1.2' }, [], docOverride),
      svgEl('circle', { cx: '27', cy: '43', r: '2.3', fill: '#2E788A' }, [], docOverride),
      svgEl('line', { x1: '33', y1: '43', x2: '47', y2: '43', stroke: '#ABA3C7', 'stroke-width': '1.25', 'stroke-linecap': 'round' }, [], docOverride),
      svgEl('rect', { x: '68', y: '34', width: '40', height: '18', rx: '9', fill: '#FFFFFF', stroke: '#C5BDDD', 'stroke-width': '1.2' }, [], docOverride),
      svgEl('circle', { cx: '79', cy: '43', r: '2.3', fill: '#247A5E' }, [], docOverride),
      svgEl('line', { x1: '85', y1: '43', x2: '99', y2: '43', stroke: '#ABA3C7', 'stroke-width': '1.25', 'stroke-linecap': 'round' }, [], docOverride),
      svgEl('rect', { x: '120', y: '34', width: '40', height: '18', rx: '9', fill: '#FFFFFF', stroke: '#C5BDDD', 'stroke-width': '1.2' }, [], docOverride),
      svgEl('circle', { cx: '131', cy: '43', r: '2.3', fill: '#B47120' }, [], docOverride),
      svgEl('line', { x1: '137', y1: '43', x2: '151', y2: '43', stroke: '#ABA3C7', 'stroke-width': '1.25', 'stroke-linecap': 'round' }, [], docOverride),
    ],
    docOverride,
  )
}

// ---- Pure-DOM Safe Inline Markdown Renderer (ZERO innerHTML) ---------------------------------------------

/**
 * Appends inline formatted nodes (`**bold**` and `` `code` ``) into `parent` using text nodes only.
 */
export function appendInlineMarkdown(parent, rawText, docOverride = null) {
  const d = resolveDoc(docOverride)
  if (!d || !parent) return
  const str = String(rawText ?? '')
  const tokenRe = /(\*\*[^*\n]+\*\*|`[^`\n]+`)/g
  let lastIndex = 0
  let match
  while ((match = tokenRe.exec(str)) !== null) {
    if (match[0].length === 0) {
      tokenRe.lastIndex += 1
      continue
    }
    if (match.index > lastIndex) {
      parent.appendChild(d.createTextNode(str.slice(lastIndex, match.index)))
    }
    const tok = match[0]
    if (tok.startsWith('**') && tok.endsWith('**')) {
      parent.appendChild(h('strong', { text: tok.slice(2, -2) }, [], d))
    } else if (tok.startsWith('`') && tok.endsWith('`')) {
      parent.appendChild(h('code', { class: 'v5x-md-code', text: tok.slice(1, -1) }, [], d))
    } else {
      parent.appendChild(d.createTextNode(tok))
    }
    lastIndex = tokenRe.lastIndex
  }
  if (lastIndex < str.length) {
    parent.appendChild(d.createTextNode(str.slice(lastIndex)))
  }
}

/**
 * Renders structured Markdown into `container` purely with DOM APIs (headings, lists, paragraphs,
 * blockquotes, simple tables, horizontal rules). Zero HTML parsing / zero XSS sinks.
 */
export function renderSafeMarkdownInto(container, markdown, { doc = null, style = 'prefs' } = {}) {
  const d = resolveDoc(doc)
  if (!d || !container) return
  clearEl(container)

  const lines = String(markdown ?? '').replace(/\r\n/g, '\n').split('\n')
  let currentUl = null
  let currentSection = null
  let i = 0

  const flushList = () => {
    currentUl = null
  }
  const targetParent = () => currentSection || container

  while (i < lines.length) {
    const prevI = i
    const rawLine = lines[i]
    const trimmed = rawLine.trim()

    if (!trimmed) {
      flushList()
      i += 1
      continue
    }

    if (/^---+$/.test(trimmed)) {
      flushList()
      targetParent().appendChild(h('hr', { class: 'v5x-md-hr' }, [], d))
      i += 1
      continue
    }

    const headingMatch = trimmed.match(/^(#{1,3})\s+(.+)$/)
    if (headingMatch) {
      flushList()
      const level = headingMatch[1].length
      const headingText = headingMatch[2].trim()
      if (style === 'prefs') {
        currentSection = h('section', { class: 'v5x-md-sec' }, [], d)
        const hTag = level === 1 ? 'h2' : level === 2 ? 'h2' : 'h3'
        const hEl = h(hTag, { class: 'v5x-md-sec-h' }, [
          h('span', { class: 'v5x-md-hash', text: headingMatch[1] }, [], d),
        ], d)
        const titleSpan = h('span', {}, [], d)
        appendInlineMarkdown(titleSpan, headingText, d)
        hEl.appendChild(titleSpan)
        currentSection.appendChild(hEl)
        container.appendChild(currentSection)
      } else {
        currentSection = null
        const hTag = level === 1 ? 'h1' : level === 2 ? 'h2' : 'h3'
        const hEl = h(hTag, { class: `v5x-doc-h${level}` }, [], d)
        appendInlineMarkdown(hEl, headingText, d)
        container.appendChild(hEl)
      }
      i += 1
      continue
    }

    // Pipe table block (valid GFM delimiter cells: /^:?-{1,}:?$/, including single-hyphen `:-:`)
    const parseTableCells = (ln) =>
      String(ln || '')
        .trim()
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .map((c) => c.trim())
    const isValidGfmTableSeparator = (ln) => {
      const s = String(ln || '').trim()
      if (!s || !s.includes('|') || !s.includes('-')) return false
      const cells = parseTableCells(s)
      return cells.length > 0 && cells.every((c) => /^:?-{1,}:?$/.test(c))
    }
    if (trimmed.includes('|') && i + 1 < lines.length && isValidGfmTableSeparator(lines[i + 1])) {
      flushList()
      const headers = parseTableCells(trimmed)
      i += 2
      const rows = []
      while (i < lines.length && lines[i].trim().includes('|') && !isValidGfmTableSeparator(lines[i])) {
        rows.push(parseTableCells(lines[i]))
        i += 1
      }
      const theadRow = h('tr', {}, headers.map((cell) => {
        const th = h('th', {}, [], d)
        appendInlineMarkdown(th, cell, d)
        return th
      }), d)
      const tbodyRows = rows.map((cells) =>
        h('tr', {}, cells.map((cell) => {
          const td = h('td', {}, [], d)
          appendInlineMarkdown(td, cell, d)
          return td
        }), d),
      )
      targetParent().appendChild(
        h('table', { class: 'v5x-md-table' }, [
          h('thead', {}, [theadRow], d),
          h('tbody', {}, tbodyRows, d),
        ], d),
      )
      continue
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      flushList()
      const quoteText = trimmed.replace(/^>\s?/, '')
      const bq = h('blockquote', { class: 'v5x-md-quote' }, [], d)
      appendInlineMarkdown(bq, quoteText, d)
      targetParent().appendChild(bq)
      i += 1
      continue
    }

    // Bullet or ordered list item
    const bulletMatch = trimmed.match(/^(?:[-*+]|\d+\.)\s+(.+)$/)
    if (bulletMatch) {
      if (!currentUl) {
        currentUl = h('ul', { class: 'v5x-md-ul' }, [], d)
        targetParent().appendChild(currentUl)
      }
      const li = h('li', {}, [], d)
      appendInlineMarkdown(li, bulletMatch[1], d)
      currentUl.appendChild(li)
      i += 1
      continue
    }

    // Plain paragraph
    flushList()
    const p = h('p', { class: 'v5x-md-p' }, [], d)
    appendInlineMarkdown(p, trimmed, d)
    targetParent().appendChild(p)
    i += 1
    if (i === prevI) i += 1
  }
}
