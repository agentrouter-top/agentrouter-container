// Pure Markdown / HTML / GFM round-trip & sanitization helpers for Document Canvas Viewers.
// Safe to import in Node/Vitest without a DOM (except sanitizeHtml which uses DOMParser).

export const PLACEHOLDER_REGEX = /\[(?:待替换|待确认)[：:][^\]\n]{1,120}\]/g

export function isRealPlaceholderToken(token) {
  const inner = String(token || '')
    .replace(/^\[(?:待替换|待确认)[：:]/, '')
    .replace(/\]$/, '')
    .trim()
  return inner.length > 0 && !/^[.…]+$/.test(inner)
}

export function countChars(text) {
  return String(text || '').replace(/\s+/g, '').length
}

function getElementChildren(node) {
  if (!node || !node.childNodes) return []
  return Array.from(node.childNodes).filter((c) => c && c.nodeType === 1)
}

function isTiptapHeadingRow(tr) {
  if (!tr || !tr.parentNode) return false
  const parent = tr.parentNode
  if (parent.nodeName === 'THEAD') return true
  const cells = getElementChildren(tr)
  if (cells.length === 0 || !cells.every((c) => c.nodeName === 'TH')) return false
  if (parent.nodeName === 'TABLE') {
    const firstRow = getElementChildren(parent).find((c) => c.nodeName === 'TR')
    return firstRow === tr
  }
  if (parent.nodeName === 'TBODY') {
    const table = parent.parentNode
    const nonColSibs = getElementChildren(table).filter(
      (c) =>
        c.nodeName !== 'COLGROUP' &&
        c.nodeName !== 'CAPTION' &&
        !(c.nodeName === 'THEAD' && !String(c.textContent || '').trim()),
    )
    if (nonColSibs[0] !== parent) return false
    const firstTr = getElementChildren(parent).find((c) => c.nodeName === 'TR')
    return firstTr === tr
  }
  return false
}

function formatGfmTableCell(content, node) {
  const rowCells = getElementChildren(node.parentNode)
  const idx = rowCells.indexOf(node)
  const cleaned = String(content || '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .replace(/\|/g, '\\|')
  return `${idx === 0 ? '| ' : ' '}${cleaned} |`
}

export function createGfmTurndownService(TurndownService, gfm) {
  const service = new TurndownService({
    headingStyle: 'atx',
    hr: '---',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
    emDelimiter: '*',
    strongDelimiter: '**',
  })
  if (typeof gfm === 'function') {
    service.use(gfm)
  }

  service.addRule('tenderPageBreak', {
    filter(node) {
      if (node.nodeName !== 'HR') return false
      const cls = node.getAttribute?.('class') || ''
      return (
        node.getAttribute?.('data-pagebreak') === 'true' ||
        /(?:^|\s)page-break(?:\s|$)/.test(cls)
      )
    },
    replacement() {
      return '\n\n<!-- pagebreak -->\n\n'
    },
  })

  service.addRule('tenderCoverBlock', {
    filter(node) {
      if (node.nodeName !== 'DIV') return false
      const kind = node.getAttribute?.('data-tender-block') || ''
      const cls = node.getAttribute?.('class') || ''
      return kind === 'cover' || /(?:^|\s)tender-cover-block(?:\s|$)/.test(cls)
    },
    replacement(content) {
      const trimmed = String(content || '').trim()
      return trimmed ? `\n\n<!-- cover:start -->\n${trimmed}\n<!-- cover:end -->\n\n` : ''
    },
  })

  service.addRule('tenderStructureBlock', {
    filter(node) {
      if (node.nodeName !== 'DIV') return false
      const kind = node.getAttribute?.('data-tender-block') || ''
      const cls = node.getAttribute?.('class') || ''
      return (
        kind === 'control' ||
        kind === 'toc' ||
        /(?:^|\s)tender-(?:control|toc)-block(?:\s|$)/.test(cls)
      )
    },
    replacement(content) {
      const trimmed = String(content || '').trim()
      return trimmed ? `\n\n${trimmed}\n\n` : ''
    },
  })

  service.addRule('tableColgroup', {
    filter: ['colgroup', 'col'],
    replacement() {
      return ''
    },
  })

  service.addRule('tiptapTableCell', {
    filter: ['th', 'td'],
    replacement(content, node) {
      return formatGfmTableCell(content, node)
    },
  })

  service.addRule('tiptapTableRow', {
    filter: 'tr',
    replacement(content, node) {
      let borderCells = ''
      const alignMap = { left: ':---', right: '---:', center: ':---:' }
      if (isTiptapHeadingRow(node)) {
        const cells = getElementChildren(node)
        for (let i = 0; i < cells.length; i += 1) {
          const cell = cells[i]
          const alignAttr = (cell.getAttribute?.('align') || '').toLowerCase()
          const styleAttr = cell.getAttribute?.('style') || ''
          const styleMatch = styleAttr.match(/text-align:\s*(left|center|right)/i)
          const align = alignAttr || (styleMatch ? styleMatch[1].toLowerCase() : '')
          const border = alignMap[align] || '---'
          borderCells += formatGfmTableCell(border, cell)
        }
      }
      return `\n${content}${borderCells ? `\n${borderCells}` : ''}`
    },
  })

  service.addRule('tiptapTable', {
    filter(node) {
      if (node.nodeName !== 'TABLE') return false
      const rows = node.querySelectorAll
        ? Array.from(node.querySelectorAll('tr'))
        : Array.from(node.rows || [])
      return rows.length > 0 && isTiptapHeadingRow(rows[0])
    },
    replacement(content) {
      const cleaned = String(content || '').replace(/\n\n+/g, '\n').trim()
      return cleaned ? `\n\n${cleaned}\n\n` : ''
    },
  })

  service.addRule('tiptapListItem', {
    filter: 'li',
    replacement(content, node, options) {
      const cleaned = String(content || '')
        .replace(/^\n+/, '')
        .replace(/\n+$/, '')
        .replace(/\n/gm, '\n  ')
        .replace(/^(\[[ xX]\])\s+/, '$1 ')
      const parent = node.parentNode
      let prefix = `${options.bulletListMarker} `
      if (parent && parent.nodeName === 'OL') {
        const start = parent.getAttribute?.('start')
        const items = getElementChildren(parent).filter((c) => c.nodeName === 'LI')
        const idx = items.indexOf(node)
        prefix = `${start ? Number(start) + idx : idx + 1}. `
      }
      const nextEl = node.nextSibling
      return prefix + cleaned + (nextEl && !/\n$/.test(cleaned) ? '\n' : '')
    },
  })

  return service
}

export function serializeEditorHtmlToGfm(html, deps = {}) {
  if (deps.TurndownService) {
    const service = createGfmTurndownService(deps.TurndownService, deps.gfm)
    const md = service
      .turndown(String(html || ''))
      .replace(/\\\[((?:待替换|待确认)[：:][^\]\\\n]{1,120})\\\]/g, '[$1]')
    return md.replace(/\n{3,}/g, '\n\n').trim() + (md.trim() ? '\n' : '')
  }
  if (typeof deps.htmlToGfmMarkdown === 'function') {
    return deps.htmlToGfmMarkdown(html)
  }
  throw new Error('TurndownService or htmlToGfmMarkdown is required to serialize GFM Markdown')
}

function wrapTenderSectionInHtml(html, headingPattern, blockKind, className) {
  const headingRegex = new RegExp(
    `(<h1[^>]*>\\s*${headingPattern}\\s*<\\/h1>)`,
    'i',
  )
  const match = headingRegex.exec(html)
  if (!match || match.index === undefined) return html
  const startIdx = match.index
  const afterHeading = startIdx + match[0].length

  const rest = html.slice(afterHeading)
  const stopMatch = /(<hr\b[^>]*data-pagebreak="true"[^>]*\/?>|<h1\b)/i.exec(rest)
  const endIdx = stopMatch && stopMatch.index !== undefined
    ? afterHeading + stopMatch.index
    : html.length

  const sectionHtml = html.slice(startIdx, endIdx).trim()
  if (!sectionHtml) return html
  const wrapped = `<div class="${className}" data-tender-block="${blockKind}">${sectionHtml}</div>`
  return `${html.slice(0, startIdx)}${wrapped}${html.slice(endIdx)}`
}

export function prepareMarkdownForEditorHtml(rawText, marked, { isPlainText = false } = {}) {
  const text = String(rawText || '')
  if (isPlainText) {
    return text
      .split(/\r?\n\r?\n+/)
      .map(
        (para) =>
          `<p>${para
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/\r?\n/g, '<br />')}</p>`,
      )
      .join('')
  }

  const coverBlocks = []
  let prepared = text.replace(
    /<!--\s*cover:start\s*-->([\s\S]*?)<!--\s*cover:end\s*-->/gi,
    (_m, inner) => {
      const idx = coverBlocks.length
      const innerHtml = marked.parse(String(inner || '').trim(), { gfm: true, breaks: false })
      coverBlocks.push(
        `<div class="tender-cover-block" data-tender-block="cover">${innerHtml}</div>`,
      )
      return `\n\n<p>@@AR_COVER_BLOCK_${idx}@@</p>\n\n`
    },
  )

  prepared = prepared.replace(
    /(?:<!--\s*pagebreak\s*-->|^[ \t]*---pagebreak---[ \t]*$)/gim,
    '\n\n<hr class="page-break" data-pagebreak="true" />\n\n',
  )

  let html = marked.parse(prepared, { gfm: true, breaks: false })
  html = html.replace(
    /<p>\s*(<hr\b[^>]*data-pagebreak="true"[^>]*\/?>)\s*<\/p>/gi,
    '$1',
  )

  for (let i = 0; i < coverBlocks.length; i += 1) {
    const tokenRe = new RegExp(`<p>\\s*@@AR_COVER_BLOCK_${i}@@\\s*<\\/p>`, 'g')
    html = html.replace(tokenRe, coverBlocks[i])
  }

  html = wrapTenderSectionInHtml(
    html,
    '文档控制与修订记录[^<]*',
    'control',
    'tender-control-block',
  )
  html = wrapTenderSectionInHtml(html, '目录', 'toc', 'tender-toc-block')

  return html
}

export function sanitizeHtml(rawHtml) {
  const doc = new DOMParser().parseFromString(String(rawHtml || ''), 'text/html')
  const blockedTags = doc.body.querySelectorAll('script, iframe, object, embed, style, link, meta, form')
  blockedTags.forEach((node) => node.remove())

  const all = doc.body.querySelectorAll('*')
  for (const el of all) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase()
      const val = String(attr.value || '').trim().toLowerCase()
      if (name.startsWith('on')) {
        el.removeAttribute(attr.name)
      } else if (
        (name === 'href' || name === 'src') &&
        (val.startsWith('javascript:') || val.startsWith('data:text/html'))
      ) {
        el.removeAttribute(attr.name)
      }
    }
  }
  return doc.body.innerHTML
}

export function normalizeMarkdownForDiff(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^(\s*(?:#{1,6}\s+)?\d+)\\\./, '$1.'))
    .join('\n')
}
