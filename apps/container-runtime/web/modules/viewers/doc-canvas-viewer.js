// Pluggable Document Canvas Viewers (Self-Hosted Open-Source Components):
//   1. Tiptap Rich Document Canvas (.md / .markdown / .txt) with GFM Markdown round-trip,
//      TenderPageBreak + cover/control/TOC DOM preservation, working-draft save,
//      1-click domain-agnostic preset marker bar, multi-mark persistent inline decorations,
//      version diff view, Word (.docx) export & clean A4 Print/PDF.
//   2. Read-only native .docx Preview (`docx-preview` + `jszip`) with section marker pins & focusAnchor.
//   3. Read-only native .pdf Preview (`pdfjs-dist`) with page marker pins & focusAnchor.

import {
  DEFAULT_ANNOTATION_PRESETS,
  getFileExtension,
  isSharedSpaceScope,
  showPreExportGuardDialog,
} from '../workspace-canvas.js'
import { imagePreviewViewer } from './image-preview.js'
import { textDataPreviewViewer } from './text-data-preview.js'

let tiptapBundlePromise = null
let docxBundlePromise = null
let pdfjsBundlePromise = null

function loadTiptapBundle() {
  if (!tiptapBundlePromise) {
    tiptapBundlePromise = import('../../vendor/tiptap-doc-bundle.min.js')
  }
  return tiptapBundlePromise
}

function loadDocxPreviewBundle() {
  if (!docxBundlePromise) {
    docxBundlePromise = import('../../vendor/docx-preview-bundle.min.js')
  }
  return docxBundlePromise
}

function loadPdfJsBundle() {
  if (!pdfjsBundlePromise) {
    pdfjsBundlePromise = import('../../vendor/pdfjs/pdf.min.mjs').then((mod) => {
      if (mod?.GlobalWorkerOptions) {
        mod.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs'
      }
      return mod
    })
  }
  return pdfjsBundlePromise
}

// =========================================================================
// PURE HELPERS (Exported for unit testing in Node/Vitest without a DOM)
// =========================================================================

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

const BLOCK_BOUNDARY_NODES = new Set([
  'paragraph',
  'heading',
  'tableCell',
  'tableHeader',
  'listItem',
  'blockquote',
  'codeBlock',
])

export function extractLinearDocIndex(doc) {
  const entries = []
  let currentHeading = ''

  function walk(node, pos) {
    if (!node) return
    const typeName = node.type?.name || ''

    if (typeName === 'heading') {
      currentHeading = (node.textContent || '').replace(/\s+/g, ' ').trim()
    }

    if (node.isText && node.text) {
      for (let i = 0; i < node.text.length; i += 1) {
        entries.push({
          ch: node.text[i],
          pmPos: pos + i,
          sectionTitle: currentHeading,
        })
      }
      return
    }

    if (typeName === 'hardBreak') {
      entries.push({
        ch: ' ',
        pmPos: pos,
        sectionTitle: currentHeading,
      })
      return
    }

    let childPos = pos + (typeName === 'doc' ? 0 : 1)
    const count = node.childCount || 0
    for (let i = 0; i < count; i += 1) {
      const child = node.child(i)
      walk(child, childPos)
      childPos += child.nodeSize
    }

    if (BLOCK_BOUNDARY_NODES.has(typeName)) {
      const last = entries[entries.length - 1]
      if (last && last.pmPos !== -1) {
        entries.push({
          ch: ' ',
          pmPos: -1,
          sectionTitle: currentHeading,
        })
      }
    }
  }

  walk(doc, 0)

  const normChars = []
  const normIndices = []
  let prevWasSpace = true
  for (let i = 0; i < entries.length; i += 1) {
    const ch = entries[i].ch
    if (/\s/.test(ch)) {
      if (!prevWasSpace) {
        normChars.push(' ')
        normIndices.push(i)
        prevWasSpace = true
      }
    } else {
      normChars.push(ch)
      normIndices.push(i)
      prevWasSpace = false
    }
  }

  return {
    entries,
    normStr: normChars.join(''),
    normIndices,
  }
}

function normalizeSearchPhrase(val) {
  return String(val || '').replace(/\s+/g, ' ').trim()
}

export function findAnnotationRangesInDoc(doc, annotations = []) {
  if (!doc || !Array.isArray(annotations) || annotations.length === 0) return []
  const { entries, normStr, normIndices } = extractLinearDocIndex(doc)
  if (!normStr) return []

  const results = []
  for (const annotation of annotations) {
    const locator = annotation?.anchor?.locator || annotation?.locator || null
    const exactRaw = locator?.exact ? normalizeSearchPhrase(locator.exact) : ''
    if (!exactRaw) continue

    // Support truncated `…` suffix when selection exceeded popover preview cap
    const exactCandidates = [exactRaw]
    if (exactRaw.endsWith('…')) {
      exactCandidates.push(exactRaw.slice(0, -1).trim())
    }

    let matchedNormStart = -1
    let matchedNormEnd = -1
    let bestScore = -1

    const targetSection = normalizeSearchPhrase(locator?.sectionTitle || '').toLowerCase()
    const prefixNorm = normalizeSearchPhrase(locator?.prefix || '')
    const suffixNorm = normalizeSearchPhrase(locator?.suffix || '')

    for (const candidate of exactCandidates) {
      if (!candidate) continue
      let searchFrom = 0
      while (searchFrom <= normStr.length - candidate.length) {
        const idx = normStr.indexOf(candidate, searchFrom)
        if (idx === -1) break
        searchFrom = idx + Math.max(1, candidate.length)

        let score = 1
        const startEntry = entries[normIndices[idx]]
        const sec = normalizeSearchPhrase(startEntry?.sectionTitle || '').toLowerCase()
        if (targetSection && sec) {
          if (sec === targetSection) score += 120
          else if (sec.includes(targetSection) || targetSection.includes(sec)) score += 70
        }

        if (prefixNorm) {
          const leftCtx = normStr.slice(Math.max(0, idx - prefixNorm.length - 12), idx).trimEnd()
          if (leftCtx.endsWith(prefixNorm)) score += 80
          else if (prefixNorm.length >= 4 && leftCtx.includes(prefixNorm.slice(-Math.min(12, prefixNorm.length)))) {
            score += 35
          }
        }

        if (suffixNorm) {
          const endIdx = idx + candidate.length
          const rightCtx = normStr.slice(endIdx, endIdx + suffixNorm.length + 12).trimStart()
          if (rightCtx.startsWith(suffixNorm)) score += 80
          else if (suffixNorm.length >= 4 && rightCtx.includes(suffixNorm.slice(0, Math.min(12, suffixNorm.length)))) {
            score += 35
          }
        }

        if (score > bestScore) {
          bestScore = score
          matchedNormStart = idx
          matchedNormEnd = idx + candidate.length
        }
      }
      if (matchedNormStart >= 0) break
    }

    if (matchedNormStart < 0) continue

    let from = -1
    let to = -1
    for (let k = matchedNormStart; k < matchedNormEnd; k += 1) {
      const entry = entries[normIndices[k]]
      if (entry && entry.pmPos >= 0) {
        if (from === -1) from = entry.pmPos
        to = entry.pmPos + 1
      }
    }

    if (from >= 0 && to > from) {
      const startEntry = entries[normIndices[matchedNormStart]]
      results.push({
        annotation,
        from,
        to,
        sectionTitle: startEntry?.sectionTitle || locator?.sectionTitle || '',
      })
    }
  }

  return results
}

// =========================================================================
// DOM & TOOLBAR UI HELPERS
// =========================================================================

function makeToolbarBtn({ id, label, iconPath, title, className = 'canvas-tool-btn', active = false }) {
  const btn = document.createElement('button')
  btn.type = 'button'
  if (id) btn.id = id
  btn.className = `${className}${active ? ' is-active' : ''}`
  if (title) btn.title = title
  if (iconPath) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('viewBox', '0 0 20 20')
    svg.setAttribute('aria-hidden', 'true')
    svg.classList.add('canvas-tool-icon')
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    p.setAttribute('d', iconPath)
    p.setAttribute('fill', 'none')
    p.setAttribute('stroke', 'currentColor')
    p.setAttribute('stroke-width', '1.55')
    p.setAttribute('stroke-linecap', 'round')
    p.setAttribute('stroke-linejoin', 'round')
    svg.appendChild(p)
    btn.appendChild(svg)
  }
  const span = document.createElement('span')
  span.textContent = label
  btn.appendChild(span)
  return btn
}

function makeToolbarLink({ id, label, href, iconPath, title, className = 'canvas-tool-btn', download = false }) {
  const a = document.createElement('a')
  if (id) a.id = id
  a.className = className
  a.href = href
  a.target = '_blank'
  a.rel = 'noopener'
  if (download) a.setAttribute('download', '')
  if (title) a.title = title
  if (iconPath) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('viewBox', '0 0 20 20')
    svg.setAttribute('aria-hidden', 'true')
    svg.classList.add('canvas-tool-icon')
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    p.setAttribute('d', iconPath)
    p.setAttribute('fill', 'none')
    p.setAttribute('stroke', 'currentColor')
    p.setAttribute('stroke-width', '1.55')
    p.setAttribute('stroke-linecap', 'round')
    p.setAttribute('stroke-linejoin', 'round')
    svg.appendChild(p)
    a.appendChild(svg)
  }
  const span = document.createElement('span')
  span.textContent = label
  a.appendChild(span)
  return a
}

function sanitizeHtml(rawHtml) {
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

export function getCleanHeadingText(el) {
  if (!el) return ''
  const parts = []
  const walk = (node) => {
    if (!node) return
    if (node.nodeType === 3) {
      if (node.textContent) parts.push(node.textContent)
      return
    }
    if (node.nodeType === 1) {
      if (
        node.classList?.contains('canvas-heading-agent-badge') ||
        node.classList?.contains('annotation-inline-pin')
      ) {
        return
      }
      for (const child of node.childNodes || []) {
        walk(child)
      }
    }
  }
  walk(el)
  return parts.join('').replace(/\s+/g, ' ').trim()
}

export function buildTocChapterGroups(headings = []) {
  if (!Array.isArray(headings) || headings.length === 0) {
    return { groups: [], chapterLevel: 1, hasCollapsibleGroups: false }
  }
  const levels = headings.map((h) => Number(h?.level) || 2)
  const minLevel = Math.min(...levels)
  const minLevelCount = levels.filter((lv) => lv === minLevel).length
  const hasMultipleL2 = levels.filter((lv) => lv === 2).length >= 2
  const singleTitleH1 = minLevel === 1 && minLevelCount === 1 && hasMultipleL2
  const chapterLevel = singleTitleH1 ? 2 : minLevel

  const groups = []
  let currentGroup = null

  for (const item of headings) {
    const lv = Number(item?.level) || 2
    if (singleTitleH1 && lv === 1) {
      groups.push({
        groupIdx: groups.length,
        root: item,
        children: [],
        isDocTitle: true,
      })
      currentGroup = null
      continue
    }

    if (lv <= chapterLevel || !currentGroup) {
      currentGroup = {
        groupIdx: groups.length,
        root: item,
        children: [],
        isDocTitle: false,
      }
      groups.push(currentGroup)
    } else {
      currentGroup.children.push(item)
    }
  }

  const hasCollapsibleGroups = groups.some((g) => g.children.length > 0)
  return { groups, chapterLevel, hasCollapsibleGroups }
}

export function normalizeHeadingLookupKey(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .replace(/[·•・]+/g, ' ')
    .trim()
    .toLowerCase()
}

function stripHeadingParenthetical(text) {
  return normalizeHeadingLookupKey(
    String(text || '').replace(/\s*[（(][^）)\n]{1,60}[）)]\s*$/g, ''),
  )
}

function extractLeadingSectionCode(text) {
  const s = String(text || '').trim()
  const numMatch = s.match(/^(\d+(?:\.\d+)+)(?=\s|$)/)
  if (numMatch) return numMatch[1]
  const chapMatch = s.match(/^(第\s*[0-9一二三四五六七八九十百]+\s*[章节篇部])/)
  if (chapMatch) return chapMatch[1].replace(/\s+/g, '')
  return ''
}

export function extractDirectListItemLabel(liEl) {
  if (!liEl) return ''
  const children = Array.from(liEl.childNodes || [])
  for (const child of children) {
    if (child && child.nodeType === 1 && child.tagName === 'P') {
      const txt = getCleanHeadingText(child)
      if (txt) return txt
    }
  }
  const parts = []
  for (const child of children) {
    if (!child) continue
    if (child.nodeType === 3) {
      if (child.textContent) parts.push(child.textContent)
    } else if (child.nodeType === 1 && child.tagName !== 'UL' && child.tagName !== 'OL') {
      const txt = getCleanHeadingText(child)
      if (txt) parts.push(txt)
    }
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

export function matchInDocTocLabelToHeadingIndex(labelText, headings = []) {
  const rawKey = normalizeHeadingLookupKey(labelText)
  if (!rawKey || !Array.isArray(headings) || headings.length === 0) return -1

  const strippedKey = stripHeadingParenthetical(labelText)
  const labelCode = extractLeadingSectionCode(labelText)

  let bestIdx = -1
  let bestScore = 0

  for (let i = 0; i < headings.length; i += 1) {
    const h = headings[i]
    if (!h || h.inTocBlock) continue
    const hText = typeof h === 'string' ? h : h.text || ''
    const hKey = normalizeHeadingLookupKey(hText)
    if (!hKey) continue
    const hStripped = stripHeadingParenthetical(hText)
    const hCode = extractLeadingSectionCode(hText)

    let score = 0
    if (hKey === rawKey) {
      score = 100
    } else if (strippedKey && hStripped && hStripped === strippedKey) {
      score = 94
    } else if (labelCode && hCode && labelCode === hCode) {
      score = 88
    } else if (
      labelCode &&
      new RegExp(`(?:^|[\\s&与和、/])${labelCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=\\s|$)`).test(
        hText,
      )
    ) {
      score = 84
    } else if (
      strippedKey.length >= 4 &&
      hStripped.length >= 4 &&
      (hStripped.includes(strippedKey) || strippedKey.includes(hStripped))
    ) {
      const ratio =
        Math.min(strippedKey.length, hStripped.length) /
        Math.max(strippedKey.length, hStripped.length)
      score = 65 + Math.round(ratio * 20)
    }

    if (score > bestScore) {
      bestScore = score
      bestIdx = typeof h === 'object' && typeof h.idx === 'number' ? h.idx : i
    }
  }

  return bestScore >= 65 ? bestIdx : -1
}

export function computeViewportScrollTarget({
  viewportScrollTop = 0,
  viewportClientHeight = 0,
  viewportScrollHeight = 0,
  viewportRectTop = 0,
  targetRectTop = 0,
  targetRectHeight = 0,
  offsetTop = 24,
  block = 'start',
}) {
  const maxScroll = Math.max(0, viewportScrollHeight - viewportClientHeight)
  const relTop = targetRectTop - viewportRectTop
  let desired
  if (block === 'center') {
    desired = viewportScrollTop + relTop - Math.max(0, (viewportClientHeight - targetRectHeight) / 2)
  } else {
    desired = viewportScrollTop + relTop - offsetTop
  }
  return Math.max(0, Math.min(maxScroll, Math.round(desired)))
}

function scrollViewportToElement(viewportEl, targetEl, { offsetTop = 24, block = 'start', behavior = 'smooth' } = {}) {
  if (!viewportEl || !targetEl || !targetEl.isConnected) return null
  const vpRect = viewportEl.getBoundingClientRect()
  const targetRect = targetEl.getBoundingClientRect()
  const top = computeViewportScrollTarget({
    viewportScrollTop: viewportEl.scrollTop,
    viewportClientHeight: viewportEl.clientHeight,
    viewportScrollHeight: viewportEl.scrollHeight,
    viewportRectTop: vpRect.top,
    targetRectTop: targetRect.top,
    targetRectHeight: targetRect.height,
    offsetTop,
    block,
  })
  if (typeof viewportEl.scrollTo === 'function') {
    viewportEl.scrollTo({ top, behavior })
  } else {
    viewportEl.scrollTop = top
  }
  return top
}

function findNearestHeadingText(startNode, rootEl) {
  if (!startNode || !rootEl) return ''
  let el = startNode.nodeType === Node.ELEMENT_NODE ? startNode : startNode.parentElement
  if (!el || !rootEl.contains(el)) return ''

  const headingSelector = 'h1, h2, h3, h4'
  const directHeading = el.closest(headingSelector)
  if (directHeading && rootEl.contains(directHeading)) {
    return getCleanHeadingText(directHeading)
  }

  const headings = Array.from(rootEl.querySelectorAll(headingSelector))
  let nearest = ''
  for (const h of headings) {
    const pos = h.compareDocumentPosition(startNode)
    if (pos & Node.DOCUMENT_POSITION_FOLLOWING) {
      nearest = getCleanHeadingText(h)
    } else if (pos & Node.DOCUMENT_POSITION_CONTAINS) {
      nearest = getCleanHeadingText(h)
      break
    } else {
      break
    }
  }
  return nearest
}

function extractSelectionAffixes(range, rootEl, maxChars = 40) {
  try {
    const preRange = document.createRange()
    preRange.selectNodeContents(rootEl)
    preRange.setEnd(range.startContainer, range.startOffset)
    const before = preRange.toString().replace(/\s+/g, ' ')
    const prefix = before.slice(Math.max(0, before.length - maxChars)).trimStart()

    const postRange = document.createRange()
    postRange.selectNodeContents(rootEl)
    postRange.setStart(range.endContainer, range.endOffset)
    const after = postRange.toString().replace(/\s+/g, ' ')
    const suffix = after.slice(0, maxChars).trimEnd()

    return { prefix, suffix }
  } catch {
    return { prefix: '', suffix: '' }
  }
}

const ANNOTATION_STATUS_LABELS = {
  open: '待处理',
  triaged: '已受理',
  in_progress: '修订中',
  resolved: '已解决',
  dismissed: '已忽略',
}

const CANVAS_ACTIVITY_ACTION_LABELS = {
  reading: '查阅中',
  editing: '正在修订',
  reviewing: '质检复核中',
  diff_ready: '新版可对比',
  idle: '已就绪',
}

function renderCanvasActivityStrip(stripEl, activities = []) {
  if (!stripEl) return
  stripEl.textContent = ''
  const active = (Array.isArray(activities) ? activities : []).filter(
    (a) => a && a.action && a.action !== 'idle',
  )
  if (active.length === 0) {
    stripEl.classList.add('hidden')
    return
  }
  stripEl.classList.remove('hidden')
  for (const act of active) {
    const pill = document.createElement('span')
    pill.className = `canvas-activity-pill tone-${act.tone || 'neutral'} action-${act.action}`
    pill.dataset.agentRole = act.agentRole || ''

    const dot = document.createElement('span')
    dot.className = 'canvas-activity-dot'
    dot.setAttribute('aria-hidden', 'true')

    const text = document.createElement('span')
    const actionLabel = CANVAS_ACTIVITY_ACTION_LABELS[act.action] || '协同处理中'
    const targetPart = act.sectionTitle ? ` ${act.sectionTitle}` : ''
    text.textContent = `${act.agentLabel || act.agentRole || '专才'} ${actionLabel}${targetPart}`

    pill.append(dot, text)
    stripEl.appendChild(pill)
  }
}

function resolvePresetTone(presetId, presets = DEFAULT_ANNOTATION_PRESETS) {
  const matched = presets.find((p) => p.id === presetId)
  return matched?.tone || 'accent'
}

// =========================================================================
// REUSABLE FLOATING PRESET MARKER CHIP BAR (`attachAnnotationPopover`)
// 1-click preset submission (zero forced typing) + optional `+ 备注` + `✦ 引用到对话`
// =========================================================================

export function attachAnnotationPopover({
  viewportEl,
  getContentRoot,
  getSectionTitle,
  getPageNumber,
  locatorKind = 'text_quote',
  presets = DEFAULT_ANNOTATION_PRESETS,
  canAnnotate = () => true,
  onAnnotate,
  onQuote,
  onError,
}) {
  const resolvedPresets =
    Array.isArray(presets) && presets.length > 0 ? presets : DEFAULT_ANNOTATION_PRESETS

  const popover = document.createElement('div')
  popover.className = 'annotation-chip-bar hidden'
  popover.id = 'annotation-chip-bar'
  popover.setAttribute('role', 'toolbar')
  popover.setAttribute('aria-label', '划词批注与引用工具栏')

  const chipsRow = document.createElement('div')
  chipsRow.className = 'annotation-chips-row'

  const chipButtons = []
  for (const preset of resolvedPresets) {
    const chip = document.createElement('button')
    chip.type = 'button'
    chip.className = `annotation-preset-chip tone-${preset.tone || 'accent'}`
    chip.dataset.presetId = preset.id
    chip.title = preset.description || `一键标记：${preset.label}`
    const dot = document.createElement('span')
    dot.className = 'annotation-chip-dot'
    dot.setAttribute('aria-hidden', 'true')
    const lbl = document.createElement('span')
    lbl.textContent = preset.label
    chip.append(dot, lbl)
    chipButtons.push({ chip, preset })
    chipsRow.appendChild(chip)
  }

  const noteToggleBtn = document.createElement('button')
  noteToggleBtn.type = 'button'
  noteToggleBtn.className = 'annotation-note-toggle'
  noteToggleBtn.textContent = '+ 备注'
  noteToggleBtn.title = '附带可选文字说明'

  const quoteBtn = document.createElement('button')
  quoteBtn.type = 'button'
  quoteBtn.className = 'annotation-quote-fallback'
  quoteBtn.innerHTML = '<span class="doc-quote-spark" aria-hidden="true">✦</span><span>引用到对话</span>'
  quoteBtn.title = '将选区引用到左侧对话输入框'

  chipsRow.append(noteToggleBtn, quoteBtn)

  const noteRow = document.createElement('div')
  noteRow.className = 'annotation-note-row hidden'
  const noteInput = document.createElement('input')
  noteInput.type = 'text'
  noteInput.className = 'annotation-note-input'
  noteInput.maxLength = 600
  noteInput.placeholder = '输入可选备注后，点击上方标签立即提交…'
  noteRow.appendChild(noteInput)

  popover.append(chipsRow, noteRow)
  viewportEl.appendChild(popover)

  let pendingSelection = null
  let timer = null
  let scrollHideTimer = null
  let noteExpanded = false
  let armedPresetId = null
  let submitting = false
  let interactingInside = false

  function resetNoteRow() {
    noteExpanded = false
    armedPresetId = null
    noteInput.value = ''
    noteInput.placeholder = '输入可选备注后，点击上方标签立即提交…'
    noteRow.classList.add('hidden')
    noteToggleBtn.classList.remove('is-active')
  }

  function hidePopover() {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    if (scrollHideTimer) {
      clearTimeout(scrollHideTimer)
      scrollHideTimer = null
    }
    pendingSelection = null
    interactingInside = false
    popover.classList.add('hidden')
    resetNoteRow()
  }

  function positionPopover(range, rect, vpRect) {
    const wasHidden = popover.classList.contains('hidden')
    popover.style.maxWidth = `${Math.max(240, viewportEl.clientWidth - 24)}px`
    popover.classList.remove('hidden')
    const popWidth = popover.offsetWidth || 340
    const popHeight = popover.offsetHeight || 44
    const GAP = 12
    const EDGE = 8

    const lineRects = Array.from(range.getClientRects()).filter((r) => r.width > 1 && r.height > 1)
    const firstLine = lineRects.find((r) => r.bottom >= vpRect.top + EDGE) || lineRects[0] || rect
    const lastLine = lineRects.length ? lineRects[lineRects.length - 1] : rect

    const toRelX = (clientX) => clientX - vpRect.left + viewportEl.scrollLeft
    const toRelY = (clientY) => clientY - vpRect.top + viewportEl.scrollTop
    const visibleTop = viewportEl.scrollTop + EDGE
    const visibleBottom = viewportEl.scrollTop + viewportEl.clientHeight - EDGE

    const topClearance = firstLine.top - vpRect.top
    const topCandidate = toRelY(firstLine.top) - popHeight - GAP
    const bottomCandidate = toRelY(lastLine.bottom) + GAP
    let placement = 'top'
    let top = topCandidate
    if (topCandidate < visibleTop || topClearance < Math.max(76, popHeight + GAP + EDGE)) {
      if (bottomCandidate + popHeight <= visibleBottom) {
        placement = 'bottom'
        top = bottomCandidate
      } else if (topCandidate < visibleTop) {
        placement = 'top'
        top = visibleTop
      }
    }

    const anchorLine = placement === 'top' ? firstLine : lastLine
    const anchorX = toRelX(anchorLine.left + anchorLine.width / 2)
    const minLeft = viewportEl.scrollLeft + 12
    const maxLeft = Math.max(minLeft, viewportEl.scrollLeft + viewportEl.clientWidth - popWidth - 12)
    const left = Math.max(minLeft, Math.min(maxLeft, anchorX - popWidth / 2))
    const caretX = Math.max(18, Math.min(popWidth - 18, anchorX - left))

    if (popover.dataset.placement !== placement && !wasHidden) {
      popover.style.animation = 'none'
      void popover.offsetWidth
      popover.style.animation = ''
    }
    popover.dataset.placement = placement
    popover.style.setProperty('--caret-x', `${Math.round(caretX)}px`)
    popover.style.left = `${Math.round(left)}px`
    popover.style.top = `${Math.round(top)}px`
  }

  function updatePopover() {
    if (interactingInside || submitting) return
    const rootEl = typeof getContentRoot === 'function' ? getContentRoot() : null
    if (!rootEl || !rootEl.isConnected) {
      hidePopover()
      return
    }
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      // Keep popover open while user is typing optional comment inside noteInput
      if (document.activeElement === noteInput && pendingSelection) return
      hidePopover()
      return
    }
    const anchorIn = rootEl.contains(sel.anchorNode)
    const focusIn = rootEl.contains(sel.focusNode)
    if (!anchorIn || !focusIn) {
      hidePopover()
      return
    }

    const rawExact = sel.toString().trim()
    const rawText = rawExact.replace(/\s+/g, ' ').trim()
    if (rawText.length < 2) {
      hidePopover()
      return
    }

    const range = sel.getRangeAt(0)
    const rect = range.getBoundingClientRect()
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      hidePopover()
      return
    }

    const vpRect = viewportEl.getBoundingClientRect()
    if (rect.bottom < vpRect.top || rect.top > vpRect.bottom) {
      popover.classList.add('hidden')
      return
    }

    const sectionTitle =
      typeof getSectionTitle === 'function'
        ? getSectionTitle(range.startContainer, rootEl)
        : findNearestHeadingText(range.startContainer, rootEl)
    const pageNum =
      typeof getPageNumber === 'function' ? getPageNumber(range.startContainer, rootEl) : null
    const { prefix, suffix } = extractSelectionAffixes(range, rootEl)

    pendingSelection = {
      selectedText: rawText.length > 600 ? `${rawText.slice(0, 600)}…` : rawText,
      exact: rawText.length > 1800 ? rawText.slice(0, 1800) : rawText,
      prefix,
      suffix,
      sectionTitle: sectionTitle || '',
      page: pageNum || undefined,
      kind: pageNum ? 'page_region' : locatorKind,
    }

    const annotateAllowed = Boolean(canAnnotate())
    for (const { chip } of chipButtons) {
      chip.classList.toggle('is-disabled', !annotateAllowed)
    }
    noteToggleBtn.classList.toggle('hidden', !annotateAllowed)

    positionPopover(range, rect, vpRect)
  }

  function scheduleUpdate() {
    if (timer) clearTimeout(timer)
    timer = setTimeout(updatePopover, 30)
  }

  popover.addEventListener('mousedown', (e) => {
    // Allow clicking into noteInput cleanly while keeping selection preserved for buttons
    if (e.target !== noteInput) {
      e.preventDefault()
    } else {
      interactingInside = true
    }
  })

  noteInput.addEventListener('focus', () => {
    interactingInside = true
  })

  noteInput.addEventListener('blur', () => {
    setTimeout(() => {
      interactingInside = false
      const sel = window.getSelection()
      if (!sel || sel.isCollapsed) {
        hidePopover()
      }
    }, 120)
  })

  noteInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      hidePopover()
      return
    }
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault()
      const targetPreset =
        chipButtons.find(({ preset }) => preset.id === armedPresetId) || chipButtons[0]
      targetPreset?.chip?.click()
    }
  })

  noteToggleBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    noteExpanded = !noteExpanded
    noteRow.classList.toggle('hidden', !noteExpanded)
    noteToggleBtn.classList.toggle('is-active', noteExpanded)
    if (noteExpanded) {
      interactingInside = true
      noteInput.focus()
    }
  })

  async function submitPresetAnnotation(chip, preset) {
    if (!pendingSelection || submitting) return
    if (!canAnnotate()) {
      onError?.('当前暂未进入项目上下文，请点击「引用到对话」发送给顾问')
      return
    }
    const comment = noteInput.value.trim() || null
    if (preset.requiresComment && !comment) {
      if (!noteExpanded) {
        noteExpanded = true
        noteRow.classList.remove('hidden')
        noteToggleBtn.classList.add('is-active')
      }
      noteInput.focus()
      onError?.(`「${preset.label}」需要补充简短说明后再提交`)
      return
    }

    // For revise/rewrite presets when comment is empty: 1st click opens/focuses optional inline note;
    // 2nd click or Enter submits immediately (preserving requiresComment === false).
    const isRevisePreset =
      preset.intent === 'revise' || preset.id === 'revise' || preset.id === 'rewrite'
    if (isRevisePreset && !comment && !noteExpanded && armedPresetId !== preset.id) {
      armedPresetId = preset.id
      noteExpanded = true
      noteRow.classList.remove('hidden')
      noteToggleBtn.classList.add('is-active')
      noteInput.placeholder = `可选：补充${preset.label}要求（再点「${preset.label}」或按 Enter 直接提交）`
      interactingInside = true
      noteInput.focus()
      return
    }

    submitting = true
    chip.classList.add('is-submitting')
    const snapshot = { ...pendingSelection }
    try {
      await onAnnotate?.({
        preset,
        comment,
        selection: snapshot,
      })
      try {
        window.getSelection()?.removeAllRanges()
      } catch {
        // ignore
      }
      hidePopover()
    } catch (err) {
      onError?.(err?.message || '批注提交失败，请重试')
    } finally {
      submitting = false
      chip.classList.remove('is-submitting')
    }
  }

  for (const { chip, preset } of chipButtons) {
    chip.addEventListener('click', async (e) => {
      e.preventDefault()
      e.stopPropagation()
      await submitPresetAnnotation(chip, preset)
    })
  }

  quoteBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    if (!pendingSelection) return
    const payload = {
      selectedText: pendingSelection.selectedText,
      sectionTitle: pendingSelection.sectionTitle,
    }
    try {
      window.getSelection()?.removeAllRanges()
    } catch {
      // ignore
    }
    hidePopover()
    onQuote?.(payload)
  })

  const onDocMouseUp = () => scheduleUpdate()
  const onDocTouchEnd = () => scheduleUpdate()
  const onDocKeyUp = () => scheduleUpdate()
  const onSelectionChange = () => scheduleUpdate()
  const onViewportScroll = () => {
    if (scrollHideTimer) clearTimeout(scrollHideTimer)
    scrollHideTimer = setTimeout(() => {
      scrollHideTimer = null
      // Reposition floating bar if selection stays inside viewport; auto-hides if scrolled offscreen
      updatePopover()
    }, 60)
  }

  document.addEventListener('mouseup', onDocMouseUp)
  viewportEl.addEventListener('touchend', onDocTouchEnd, { passive: true })
  document.addEventListener('keyup', onDocKeyUp)
  document.addEventListener('selectionchange', onSelectionChange)
  viewportEl.addEventListener('scroll', onViewportScroll, { passive: true })

  return {
    hide: hidePopover,
    destroy() {
      if (timer) clearTimeout(timer)
      if (scrollHideTimer) clearTimeout(scrollHideTimer)
      document.removeEventListener('mouseup', onDocMouseUp)
      viewportEl.removeEventListener('touchend', onDocTouchEnd)
      document.removeEventListener('keyup', onDocKeyUp)
      document.removeEventListener('selectionchange', onSelectionChange)
      viewportEl.removeEventListener('scroll', onViewportScroll)
      popover.remove()
    },
  }
}

// Compact Status Card for clicking inline marker pins/badges
function createAnnotationStatusCard(viewportEl, { presets, onJumpTimeline, onDismiss }) {
  const card = document.createElement('div')
  card.className = 'annotation-focus-card hidden'
  card.setAttribute('role', 'dialog')
  card.setAttribute('aria-label', '批注详情')
  viewportEl.appendChild(card)

  let activeAnnotation = null

  function hide() {
    activeAnnotation = null
    card.classList.add('hidden')
  }

  const onOutsidePointerDown = (e) => {
    if (card.classList.contains('hidden')) return
    if (card.contains(e.target)) return
    if (e.target?.closest?.('.annotation-inline-pin, .annotation-highlight[data-annotation-id]')) {
      return
    }
    hide()
  }

  const onEscapeKey = (e) => {
    if (e.key === 'Escape' && !card.classList.contains('hidden')) {
      e.preventDefault()
      e.stopPropagation()
      hide()
    }
  }

  document.addEventListener('pointerdown', onOutsidePointerDown)
  document.addEventListener('keydown', onEscapeKey)

  function show(annotation, anchorEl) {
    if (!annotation) return
    activeAnnotation = annotation
    const tone = resolvePresetTone(annotation.presetId, presets)
    const statusLabel = ANNOTATION_STATUS_LABELS[annotation.status] || annotation.status || '待处理'

    card.replaceChildren()

    const head = document.createElement('div')
    head.className = 'annotation-focus-card-head'
    const presetBadge = document.createElement('span')
    presetBadge.className = `annotation-status-chip tone-${tone}`
    presetBadge.textContent = annotation.presetLabel || annotation.presetId
    const statusPill = document.createElement('span')
    statusPill.className = `annotation-lifecycle-pill status-${annotation.status || 'open'}`
    statusPill.textContent = statusLabel
    const closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.className = 'annotation-focus-card-close'
    closeBtn.setAttribute('aria-label', '关闭批注详情')
    closeBtn.textContent = '×'
    closeBtn.addEventListener('click', hide)
    head.append(presetBadge, statusPill, closeBtn)
    card.appendChild(head)

    if (annotation.comment) {
      const commentEl = document.createElement('div')
      commentEl.className = 'annotation-focus-card-note'
      commentEl.textContent = annotation.comment
      card.appendChild(commentEl)
    }

    if (annotation.resolutionNote) {
      const resEl = document.createElement('div')
      resEl.className = 'annotation-focus-card-resolution'
      resEl.textContent = `处理说明：${annotation.resolutionNote}`
      card.appendChild(resEl)
    }

    const actions = document.createElement('div')
    actions.className = 'annotation-focus-card-actions'

    const jumpBtn = document.createElement('button')
    jumpBtn.type = 'button'
    jumpBtn.className = 'annotation-focus-jump-btn'
    jumpBtn.textContent = '查看关联对话'
    jumpBtn.addEventListener('click', () => {
      onJumpTimeline?.(annotation)
      hide()
    })
    actions.appendChild(jumpBtn)

    if (annotation.status === 'open' && typeof onDismiss === 'function') {
      const dismissBtn = document.createElement('button')
      dismissBtn.type = 'button'
      dismissBtn.className = 'annotation-focus-dismiss-btn'
      dismissBtn.textContent = '撤回'
      dismissBtn.addEventListener('click', async () => {
        dismissBtn.disabled = true
        try {
          await onDismiss(annotation)
          hide()
        } finally {
          dismissBtn.disabled = false
        }
      })
      actions.appendChild(dismissBtn)
    }

    card.appendChild(actions)
    card.classList.remove('hidden')

    if (anchorEl && viewportEl) {
      const vpRect = viewportEl.getBoundingClientRect()
      const aRect = anchorEl.getBoundingClientRect()
      const cardW = card.offsetWidth || 260
      const cardH = card.offsetHeight || 130
      const belowTop = aRect.bottom - vpRect.top + viewportEl.scrollTop + 8
      const aboveTop = aRect.top - vpRect.top + viewportEl.scrollTop - cardH - 8
      const visibleBottom = viewportEl.scrollTop + viewportEl.clientHeight - 10
      const visibleTop = viewportEl.scrollTop + 10
      const top =
        belowTop + cardH > visibleBottom && aboveTop >= visibleTop
          ? aboveTop
          : Math.max(visibleTop, belowTop)
      const left = Math.max(
        viewportEl.scrollLeft + 12,
        Math.min(
          viewportEl.scrollLeft + viewportEl.clientWidth - cardW - 12,
          aRect.left - vpRect.left + viewportEl.scrollLeft - cardW / 2,
        ),
      )
      card.style.top = `${Math.round(top)}px`
      card.style.left = `${Math.round(left)}px`
    }
  }

  return {
    show,
    hide,
    getActiveId: () => activeAnnotation?.id || null,
    destroy() {
      document.removeEventListener('pointerdown', onOutsidePointerDown)
      document.removeEventListener('keydown', onEscapeKey)
      card.remove()
    },
  }
}

function triggerCleanDocumentPrint({ title, versionLabel, contentEl }) {
  const printRoot = document.getElementById('print-canvas-root')
  if (!printRoot || !contentEl) {
    window.print()
    return
  }

  printRoot.replaceChildren()
  const header = document.createElement('div')
  header.className = 'print-doc-header'
  const h1 = document.createElement('h1')
  h1.textContent = title || '项目交付文档'
  const meta = document.createElement('p')
  const today = new Date().toISOString().slice(0, 10)
  meta.textContent = [versionLabel ? `版本 ${versionLabel}` : null, `打印日期 ${today}`, '序章 · 智能交付空间']
    .filter(Boolean)
    .join(' · ')
  header.append(h1, meta)

  const bodyClone = contentEl.cloneNode(true)
  bodyClone
    .querySelectorAll(
      '.doc-quote-popover, .annotation-chip-bar, .annotation-inline-pin, .annotation-focus-card, .readonly-marker-strip',
    )
    .forEach((n) => n.remove())

  const hasCoverBlock = Boolean(bodyClone.querySelector('.tender-cover-block'))
  if (hasCoverBlock) {
    // Formal tender cover already serves as Page 1; keep print header hidden or compact after cover
    printRoot.append(bodyClone)
  } else {
    printRoot.append(header, bodyClone)
  }

  document.body.classList.add('is-printing-canvas')
  const cleanup = () => {
    document.body.classList.remove('is-printing-canvas')
    printRoot.replaceChildren()
    window.removeEventListener('afterprint', cleanup)
  }
  window.addEventListener('afterprint', cleanup)
  setTimeout(() => {
    window.print()
    setTimeout(cleanup, 1500)
  }, 40)
}

function countChars(text) {
  return String(text || '').replace(/\s+/g, '').length
}

function pulseElementFocus(el, durationMs = 2000) {
  if (!el || !el.isConnected) return
  el.classList.remove('is-anchor-focus')
  void el.offsetWidth
  el.classList.add('is-anchor-focus')
  setTimeout(() => {
    el.classList.remove('is-anchor-focus')
  }, durationMs)
}

// =========================================================================
// VIEWER A: Tiptap Rich Document Canvas (.md / .markdown / .txt)
// =========================================================================

function buildInlineWordDiffFragment(oldStr, newStr, diffWordsFn) {
  const parts = diffWordsFn(oldStr, newStr)
  const delFrag = document.createDocumentFragment()
  const addFrag = document.createDocumentFragment()

  for (const part of parts) {
    if (part.removed) {
      const mark = document.createElement('del')
      mark.className = 'diff-inline-del'
      mark.textContent = part.value
      delFrag.appendChild(mark)
    } else if (part.added) {
      const mark = document.createElement('ins')
      mark.className = 'diff-inline-add'
      mark.textContent = part.value
      addFrag.appendChild(mark)
    } else {
      delFrag.appendChild(document.createTextNode(part.value))
      addFrag.appendChild(document.createTextNode(part.value))
    }
  }
  return { delFrag, addFrag }
}

export function normalizeMarkdownForDiff(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^(\s*(?:#{1,6}\s+)?\d+)\\\./, '$1.'))
    .join('\n')
}

function stripDiffBoilerplateComments(text) {
  return normalizeMarkdownForDiff(text)
    .replace(/<!--\s*(?:cover:start|cover:end|pagebreak)\s*-->/gi, '')
    .replace(/^[ \t]*---pagebreak---[ \t]*$/gim, '')
    .replace(/^\n+|\n+$/g, '')
    .replace(/\n{3,}/g, '\n\n')
}

function appendFormattedDiffTokens(targetEl, text) {
  const tokenRe = /(\*\*[^*\n]+\*\*|`[^`\n]+`)/g
  let lastIndex = 0
  let match
  tokenRe.lastIndex = 0
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      targetEl.appendChild(document.createTextNode(text.slice(lastIndex, match.index)))
    }
    const tok = match[0]
    if (tok.startsWith('**') && tok.endsWith('**') && tok.length > 4) {
      const strong = document.createElement('strong')
      strong.textContent = tok.slice(2, -2)
      targetEl.appendChild(strong)
    } else if (tok.startsWith('`') && tok.endsWith('`') && tok.length > 2) {
      const code = document.createElement('code')
      code.textContent = tok.slice(1, -1)
      targetEl.appendChild(code)
    } else {
      targetEl.appendChild(document.createTextNode(tok))
    }
    lastIndex = match.index + tok.length
  }
  if (lastIndex < text.length) {
    targetEl.appendChild(document.createTextNode(text.slice(lastIndex)))
  }
}

function renderFormattedDiffLineContent(container, rawLine, isRemoved) {
  const headingMatch = rawLine.match(/^(#{1,6})\s+(.*)$/)
  const bulletMatch = !headingMatch ? rawLine.match(/^\s*[-*]\s+(.*)$/) : null
  const cleanText = headingMatch
    ? headingMatch[2]
    : bulletMatch
      ? `• ${bulletMatch[1]}`
      : rawLine

  if (isRemoved) {
    const del = document.createElement('del')
    appendFormattedDiffTokens(del, cleanText)
    container.appendChild(del)
    return { isHeading: Boolean(headingMatch), headingLevel: headingMatch ? headingMatch[1].length : 0 }
  }

  appendFormattedDiffTokens(container, cleanText)
  return { isHeading: Boolean(headingMatch), headingLevel: headingMatch ? headingMatch[1].length : 0 }
}

function renderVersionDiffSurface({
  olderText,
  newerText,
  olderLabel,
  newerLabel,
  diffLines,
  diffWords,
  onExitDiff,
}) {
  const normOlderText = stripDiffBoilerplateComments(olderText)
  const normNewerText = stripDiffBoilerplateComments(newerText)
  const rawChanges = diffLines(normOlderText, normNewerText)

  // Suppress blank-only leading/trailing diff noise
  const changes = rawChanges.filter((part, idx) => {
    if ((part.added || part.removed) && !part.value.trim()) {
      if (idx === 0 || idx === rawChanges.length - 1) return false
    }
    return true
  })

  let addedLines = 0
  let removedLines = 0

  for (const part of changes) {
    const lineCount = part.value.replace(/\n$/, '').split('\n').filter((l) => l.trim().length > 0).length
    if (part.added) addedLines += lineCount
    else if (part.removed) removedLines += lineCount
  }

  const wrap = document.createElement('div')
  wrap.className = 'doc-diff-sheet'

  const header = document.createElement('div')
  header.className = 'doc-diff-header'

  const headLeft = document.createElement('div')
  headLeft.className = 'doc-diff-title-wrap'
  const title = document.createElement('div')
  title.className = 'doc-diff-title'
  title.textContent = `版本改动对比 · ${olderLabel} → ${newerLabel}`
  const stats = document.createElement('div')
  stats.className = 'doc-diff-stats'
  const addBadge = document.createElement('span')
  addBadge.className = 'diff-stat-pill is-add'
  addBadge.textContent = `+${addedLines} 处新增`
  const delBadge = document.createElement('span')
  delBadge.className = 'diff-stat-pill is-del'
  delBadge.textContent = `-${removedLines} 处删改`
  stats.append(addBadge, delBadge)
  headLeft.append(title, stats)

  const exitBtn = document.createElement('button')
  exitBtn.type = 'button'
  exitBtn.className = 'btn btn-ghost canvas-diff-back-btn'
  exitBtn.textContent = '退出对比'
  exitBtn.addEventListener('click', () => onExitDiff?.())

  header.append(headLeft, exitBtn)
  wrap.appendChild(header)

  const body = document.createElement('div')
  body.className = 'doc-diff-body'

  for (let i = 0; i < changes.length; i += 1) {
    const part = changes[i]
    const next = changes[i + 1]

    if (part.removed && next && next.added) {
      const oldLines = part.value.replace(/\n$/, '').split('\n').filter((l) => l.trim().length > 0)
      const newLines = next.value.replace(/\n$/, '').split('\n').filter((l) => l.trim().length > 0)
      const paired = oldLines.length === 1 && newLines.length === 1

      if (paired) {
        const isBullet = /^\s*[-*]\s+/.test(oldLines[0]) || /^\s*[-*]\s+/.test(newLines[0])
        const cleanDiffRaw = (str) =>
          str
            .replace(/^#{1,6}\s+/, '')
            .replace(/^\s*[-*]\s+/, '')
            .replace(/\*\*/g, '')
            .replace(/`([^`\n]+)`/g, '$1')
        const cleanOld = (isBullet ? '• ' : '') + cleanDiffRaw(oldLines[0])
        const cleanNew = (isBullet ? '• ' : '') + cleanDiffRaw(newLines[0])
        const { delFrag, addFrag } = buildInlineWordDiffFragment(cleanOld, cleanNew, diffWords)

        const delRow = document.createElement('div')
        delRow.className = 'diff-line is-removed'
        const delSign = document.createElement('span')
        delSign.className = 'diff-gutter'
        delSign.textContent = '−'
        const delContent = document.createElement('span')
        delContent.className = 'diff-text'
        delContent.appendChild(delFrag)
        delRow.append(delSign, delContent)

        const addRow = document.createElement('div')
        addRow.className = 'diff-line is-added'
        const addSign = document.createElement('span')
        addSign.className = 'diff-gutter'
        addSign.textContent = '+'
        const addContent = document.createElement('span')
        addContent.className = 'diff-text'
        addContent.appendChild(addFrag)
        addRow.append(addSign, addContent)

        body.append(delRow, addRow)
        i += 1
        continue
      }
    }

    const lines = part.value.replace(/\n$/, '').split('\n')
    for (const line of lines) {
      if (!line.trim()) {
        if (!part.added && !part.removed) {
          const spacer = document.createElement('div')
          spacer.className = 'diff-spacer'
          body.appendChild(spacer)
        }
        continue
      }
      const row = document.createElement('div')
      row.className = `diff-line${part.added ? ' is-added' : part.removed ? ' is-removed' : ' is-context'}`

      const gutter = document.createElement('span')
      gutter.className = 'diff-gutter'
      gutter.textContent = part.added ? '+' : part.removed ? '−' : '·'

      const content = document.createElement('span')
      content.className = 'diff-text'
      const fmt = renderFormattedDiffLineContent(content, line, Boolean(part.removed))
      if (fmt.isHeading) {
        row.classList.add('is-heading', `heading-lv-${fmt.headingLevel}`)
      }

      row.append(gutter, content)
      body.appendChild(row)
    }
  }

  wrap.appendChild(body)
  return wrap
}

const tiptapMarkdownViewer = {
  id: 'tiptap-markdown',
  label: '富文档画布',
  priority: 100,
  match(file) {
    const ext = getFileExtension(file?.filename)
    const mime = String(file?.mimeType || '').toLowerCase()
    return (
      ext === '.md' ||
      ext === '.markdown' ||
      ext === '.txt' ||
      mime === 'text/markdown' ||
      mime === 'text/x-markdown' ||
      mime === 'text/plain'
    )
  },
  async mount(container, ctx) {
    const [bundle, loadedRawText] = await Promise.all([
      loadTiptapBundle(),
      ctx.fetchFileText(ctx.file.id),
    ])

    const {
      Editor,
      Extension,
      Node: TiptapNode,
      mergeAttributes,
      Plugin,
      PluginKey,
      Decoration,
      DecorationSet,
      StarterKit,
      Table,
      TableRow,
      TableCell,
      TableHeader,
      marked,
      diffLines,
      diffWords,
    } = bundle

    let rawText = loadedRawText
    let currentFileSha256 = ctx.file.sha256 || ''
    const isPlainText = getFileExtension(ctx.file.filename) === '.txt' && !/^#\s+/m.test(rawText)
    const preparedHtml = prepareMarkdownForEditorHtml(rawText, marked, { isPlainText })
    const safeHtml = sanitizeHtml(preparedHtml)

    const presets =
      Array.isArray(ctx.annotationPresets) && ctx.annotationPresets.length > 0
        ? ctx.annotationPresets
        : DEFAULT_ANNOTATION_PRESETS
    let currentAnnotations = Array.isArray(ctx.annotations) ? [...ctx.annotations] : []
    let currentCanvasActivities = Array.isArray(ctx.canvasActivities) ? [...ctx.canvasActivities] : []

    const PLACEHOLDER_REGEX = /\[(?:待替换|待确认)[：:][^\]\n]{1,120}\]/g
    const isRealPlaceholderToken = (token) => {
      const inner = token.replace(/^\[(?:待替换|待确认)[：:]/, '').replace(/\]$/, '').trim()
      return inner.length > 0 && !/^[.…]+$/.test(inner)
    }
    const initialPlaceholderCount = (rawText.match(PLACEHOLDER_REGEX) || []).filter(
      isRealPlaceholderToken,
    ).length

    // Custom Tiptap Nodes preserving formal tender pagination & cover/control/TOC structures
    const customNodes = []
    if (TiptapNode && mergeAttributes) {
      const TenderPageBreak = TiptapNode.create({
        name: 'tenderPageBreak',
        priority: 1000,
        group: 'block',
        atom: true,
        selectable: true,
        parseHTML() {
          return [
            { tag: 'hr[data-pagebreak="true"]', priority: 1000 },
            { tag: 'hr.page-break', priority: 1000 },
          ]
        },
        renderHTML({ HTMLAttributes }) {
          return [
            'hr',
            mergeAttributes(HTMLAttributes, {
              class: 'page-break',
              'data-pagebreak': 'true',
            }),
          ]
        },
      })

      const TenderBlock = TiptapNode.create({
        name: 'tenderBlock',
        priority: 1000,
        group: 'block',
        content: 'block+',
        defining: true,
        addAttributes() {
          return {
            blockKind: {
              default: 'cover',
              parseHTML: (element) => {
                const attr = element.getAttribute('data-tender-block')
                if (attr) return attr
                if (element.classList.contains('tender-control-block')) return 'control'
                if (element.classList.contains('tender-toc-block')) return 'toc'
                return 'cover'
              },
              renderHTML: (attributes) => ({
                'data-tender-block': attributes.blockKind,
              }),
            },
          }
        },
        parseHTML() {
          return [
            { tag: 'div[data-tender-block]', priority: 1000 },
            { tag: 'div.tender-cover-block', priority: 1000 },
            { tag: 'div.tender-control-block', priority: 1000 },
            { tag: 'div.tender-toc-block', priority: 1000 },
          ]
        },
        renderHTML({ node, HTMLAttributes }) {
          const kind = node.attrs.blockKind || 'cover'
          return [
            'div',
            mergeAttributes(HTMLAttributes, {
              class: `tender-${kind}-block`,
              'data-tender-block': kind,
            }),
            0,
          ]
        },
      })

      customNodes.push(TenderPageBreak, TenderBlock)
    }

    // ProseMirror Plugin 1: `[待替换：...]` slot highlights
    const pluginExtensions = []
    let placeholderKey = null
    if (Extension && Plugin && PluginKey && Decoration && DecorationSet) {
      placeholderKey = new PluginKey('arPlaceholderHighlight')
      const buildPlaceholderDecorations = (doc, selectedKey = null) => {
        const decos = []
        doc.descendants((node, pos) => {
          if (!node.isText || !node.text) return
          if (node.marks && node.marks.some((m) => m.type?.name === 'code')) return
          const re = /\[(?:待替换|待确认)[：:][^\]\n]{1,120}\]/g
          let match
          while ((match = re.exec(node.text)) !== null) {
            if (!isRealPlaceholderToken(match[0])) continue
            const from = pos + match.index
            const to = from + match[0].length
            const slotKey = `${from}:${to}`
            const isSelected = selectedKey === slotKey
            decos.push(
              Decoration.inline(from, to, {
                class: `doc-placeholder-pill${isSelected ? ' is-selected-slot' : ''}`,
                'data-placeholder-token': match[0],
                'data-slot-key': slotKey,
                title: '点击直接引用到左侧，让顾问帮你替换为真实信息',
                role: 'button',
                tabindex: '0',
              }),
            )
          }
        })
        return DecorationSet.create(doc, decos)
      }

      pluginExtensions.push(
        Extension.create({
          name: 'arPlaceholderHighlight',
          addProseMirrorPlugins() {
            return [
              new Plugin({
                key: placeholderKey,
                state: {
                  init(_, { doc }) {
                    return { selectedKey: null, deco: buildPlaceholderDecorations(doc, null) }
                  },
                  apply(tr, prev) {
                    const meta = tr.getMeta(placeholderKey)
                    const nextKey = meta && 'selectedKey' in meta ? meta.selectedKey : prev.selectedKey
                    if (tr.docChanged || nextKey !== prev.selectedKey) {
                      return { selectedKey: nextKey, deco: buildPlaceholderDecorations(tr.doc, nextKey) }
                    }
                    return prev
                  },
                },
                props: {
                  decorations(state) {
                    return this.getState(state)?.deco ?? DecorationSet.empty
                  },
                },
              }),
            ]
          },
        }),
      )
    }

    // ProseMirror Plugin 2: Persistent Multi-Mark Annotation Highlights & Clickable Marker Pins
    let annotationKey = null
    let statusCardCtrl = null
    if (Extension && Plugin && PluginKey && Decoration && DecorationSet) {
      annotationKey = new PluginKey('arAnnotationHighlight')
      const buildAnnotationDecorations = (doc, list, focusState = null) => {
        const decos = []
        const activeList = (list || []).filter((a) => a.status !== 'dismissed')
        const matched = findAnnotationRangesInDoc(doc, activeList)

        for (const item of matched) {
          const { annotation, from, to } = item
          const tone = resolvePresetTone(annotation.presetId, presets)
          const isFocused = focusState?.annotationId === annotation.id
          const status = annotation.status || 'open'

          decos.push(
            Decoration.inline(from, to, {
              class: `annotation-highlight tone-${tone} status-${status}${isFocused ? ' is-anchor-focus' : ''}`,
              'data-annotation-id': annotation.id,
              'data-annotation-status': status,
              title: `${annotation.presetLabel}${annotation.comment ? `：${annotation.comment}` : ''}`,
            }),
          )

          // Anchor inline pin at the enclosing textblock end so pins NEVER split Chinese words or break table/list DOM
          let pinPos = to
          try {
            const resolved = doc.resolve(Math.min(to, doc.content.size))
            for (let d = resolved.depth; d > 0; d -= 1) {
              if (resolved.node(d).isTextblock) {
                pinPos = resolved.end(d)
                break
              }
            }
          } catch {
            pinPos = to
          }

          decos.push(
            Decoration.widget(
              pinPos,
              () => {
                const pin = document.createElement('button')
                pin.type = 'button'
                pin.className = `annotation-inline-pin tone-${tone} status-${status}${isFocused ? ' is-anchor-focus' : ''}`
                pin.dataset.annotationId = annotation.id
                pin.dataset.annotationStatus = status
                pin.title = `${annotation.presetLabel}（${ANNOTATION_STATUS_LABELS[status] || status}）· 点击查看或定位`

                const dot = document.createElement('span')
                dot.className = 'annotation-inline-pin-dot'
                dot.setAttribute('aria-hidden', 'true')
                const label = document.createElement('span')
                label.textContent =
                  status === 'resolved'
                    ? '✓ 已解决'
                    : annotation.presetLabel || annotation.presetId
                pin.append(dot, label)

                pin.addEventListener('click', (e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  statusCardCtrl?.show(annotation, pin)
                  if (typeof window !== 'undefined' && window.innerWidth >= 1024) {
                    ctx.onAnnotationClick?.(annotation)
                  }
                })
                return pin
              },
              { side: 1, key: `pin_${annotation.id}_${status}` },
            ),
          )
        }

        if (focusState?.range && !focusState.annotationId) {
          const { from, to } = focusState.range
          if (from >= 0 && to > from && to <= doc.content.size) {
            decos.push(
              Decoration.inline(from, to, {
                class: 'annotation-highlight tone-accent is-anchor-focus',
              }),
            )
          }
        }

        return DecorationSet.create(doc, decos)
      }

      pluginExtensions.push(
        Extension.create({
          name: 'arAnnotationHighlight',
          addProseMirrorPlugins() {
            return [
              new Plugin({
                key: annotationKey,
                state: {
                  init(_, { doc }) {
                    return {
                      annotations: currentAnnotations,
                      focusState: null,
                      deco: buildAnnotationDecorations(doc, currentAnnotations, null),
                    }
                  },
                  apply(tr, prev) {
                    const meta = tr.getMeta(annotationKey)
                    const nextAnnotations =
                      meta && 'annotations' in meta ? meta.annotations : prev.annotations
                    const nextFocus =
                      meta && 'focusState' in meta ? meta.focusState : prev.focusState
                    if (
                      tr.docChanged ||
                      nextAnnotations !== prev.annotations ||
                      nextFocus !== prev.focusState
                    ) {
                      return {
                        annotations: nextAnnotations,
                        focusState: nextFocus,
                        deco: buildAnnotationDecorations(tr.doc, nextAnnotations, nextFocus),
                      }
                    }
                    return prev
                  },
                },
                props: {
                  decorations(state) {
                    return this.getState(state)?.deco ?? DecorationSet.empty
                  },
                },
              }),
            ]
          },
        }),
      )
    }

    // ProseMirror Plugin 3: Live Specialist Revision Linkage Badges on Matching Section Headings
    let canvasActivityKey = null
    if (Extension && Plugin && PluginKey && Decoration && DecorationSet) {
      canvasActivityKey = new PluginKey('arCanvasActivityHighlight')
      const buildActivityDecorations = (doc, activities = []) => {
        const active = (Array.isArray(activities) ? activities : []).filter(
          (a) => a && a.action && a.action !== 'idle' && a.sectionTitle,
        )
        if (active.length === 0) return DecorationSet.empty
        const decos = []
        doc.descendants((node, pos) => {
          if (node.type?.name !== 'heading') return
          const headingNorm = normalizeSearchPhrase(node.textContent).toLowerCase()
          if (!headingNorm) return
          const matching = active.filter((act) => {
            const needle = normalizeSearchPhrase(act.sectionTitle).toLowerCase()
            return needle && (headingNorm === needle || headingNorm.includes(needle) || needle.includes(headingNorm))
          })
          if (matching.length === 0) return
          decos.push(
            Decoration.node(pos, pos + node.nodeSize, {
              class: 'has-live-agent-activity',
            }),
          )
          const endPos = pos + node.nodeSize - 1
          for (const act of matching) {
            decos.push(
              Decoration.widget(
                endPos,
                () => {
                  const badge = document.createElement('span')
                  badge.className = `canvas-heading-agent-badge tone-${act.tone || 'neutral'} action-${act.action}`
                  badge.dataset.agentRole = act.agentRole || ''
                  badge.setAttribute('contenteditable', 'false')
                  const actionLbl = CANVAS_ACTIVITY_ACTION_LABELS[act.action] || '协同中'
                  badge.textContent = `${act.agentLabel || act.agentRole} · ${actionLbl}`
                  return badge
                },
                { side: 1, key: `act_${act.agentRole}_${pos}_${act.action}` },
              ),
            )
          }
        })
        return DecorationSet.create(doc, decos)
      }

      pluginExtensions.push(
        Extension.create({
          name: 'arCanvasActivityHighlight',
          addProseMirrorPlugins() {
            return [
              new Plugin({
                key: canvasActivityKey,
                state: {
                  init(_, { doc }) {
                    return {
                      activities: currentCanvasActivities,
                      deco: buildActivityDecorations(doc, currentCanvasActivities),
                    }
                  },
                  apply(tr, prev) {
                    const meta = tr.getMeta(canvasActivityKey)
                    const nextActivities =
                      meta && 'activities' in meta ? meta.activities : prev.activities
                    if (tr.docChanged || nextActivities !== prev.activities) {
                      return {
                        activities: nextActivities,
                        deco: buildActivityDecorations(tr.doc, nextActivities),
                      }
                    }
                    return prev
                  },
                },
                props: {
                  decorations(state) {
                    return this.getState(state)?.deco ?? DecorationSet.empty
                  },
                },
              }),
            ]
          },
        }),
      )
    }

    // ProseMirror Plugin 4: Native Heading Focus Pulse (zero direct DOM mutation on ProseMirror nodes)
    let headingFocusKey = null
    if (Extension && Plugin && PluginKey && Decoration && DecorationSet) {
      headingFocusKey = new PluginKey('arHeadingFocusPulse')
      const buildHeadingFocusDecos = (doc, focusHeadingIdx) => {
        if (typeof focusHeadingIdx !== 'number' || focusHeadingIdx < 0) return DecorationSet.empty
        let seen = 0
        let targetPos = -1
        let targetSize = 0
        doc.descendants((node, pos) => {
          if (targetPos >= 0) return false
          if (node.type?.name === 'heading' && (node.attrs?.level || 2) <= 3) {
            if (seen === focusHeadingIdx) {
              targetPos = pos
              targetSize = node.nodeSize
              return false
            }
            seen += 1
          }
          return true
        })
        if (targetPos < 0 || targetSize <= 0) return DecorationSet.empty
        return DecorationSet.create(doc, [
          Decoration.node(targetPos, targetPos + targetSize, { class: 'is-anchor-focus' }),
        ])
      }

      pluginExtensions.push(
        Extension.create({
          name: 'arHeadingFocusPulse',
          addProseMirrorPlugins() {
            return [
              new Plugin({
                key: headingFocusKey,
                state: {
                  init() {
                    return { focusHeadingIdx: -1, deco: DecorationSet.empty }
                  },
                  apply(tr, prev) {
                    const meta = tr.getMeta(headingFocusKey)
                    const nextIdx =
                      meta && 'focusHeadingIdx' in meta ? meta.focusHeadingIdx : prev.focusHeadingIdx
                    if (tr.docChanged || nextIdx !== prev.focusHeadingIdx) {
                      return {
                        focusHeadingIdx: nextIdx,
                        deco: buildHeadingFocusDecos(tr.doc, nextIdx),
                      }
                    }
                    return prev
                  },
                },
                props: {
                  decorations(state) {
                    return this.getState(state)?.deco ?? DecorationSet.empty
                  },
                },
              }),
            ]
          },
        }),
      )
    }

    // Layout: collapsible TOC rail + porcelain paper viewport
    const layout = document.createElement('div')
    layout.className = 'doc-canvas-layout'

    const tocRail = document.createElement('aside')
    tocRail.className = 'doc-toc-rail'
    tocRail.setAttribute('aria-label', '章节目录')
    const tocHead = document.createElement('div')
    tocHead.className = 'doc-toc-head'
    const tocHeadTitle = document.createElement('div')
    tocHeadTitle.className = 'doc-toc-head-title'
    const tocHeadLabel = document.createElement('span')
    tocHeadLabel.textContent = '章节目录'
    tocHeadTitle.append(tocHeadLabel)

    const tocHeadActions = document.createElement('div')
    tocHeadActions.className = 'doc-toc-head-actions'
    const tocExpandBtn = document.createElement('button')
    tocExpandBtn.type = 'button'
    tocExpandBtn.className = 'doc-toc-expand-btn hidden'
    tocExpandBtn.setAttribute('aria-pressed', 'false')
    tocExpandBtn.textContent = '展开全部'
    tocExpandBtn.title = '展开全部子章节'

    const tocCloseBtn = document.createElement('button')
    tocCloseBtn.type = 'button'
    tocCloseBtn.className = 'doc-toc-close-btn'
    tocCloseBtn.setAttribute('aria-label', '收起章节目录')
    tocCloseBtn.title = '收起目录'
    tocCloseBtn.innerHTML =
      '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>'

    tocHeadActions.append(tocExpandBtn, tocCloseBtn)
    tocHead.append(tocHeadTitle, tocHeadActions)

    const tocList = document.createElement('nav')
    tocList.className = 'doc-toc-list'
    tocRail.append(tocHead, tocList)

    const viewport = document.createElement('div')
    viewport.className = 'doc-paper-viewport'

    const paper = document.createElement('article')
    paper.className = 'doc-paper-sheet'

    const paperHeader = document.createElement('header')
    paperHeader.className = 'doc-paper-header is-meta-only'
    const paperMeta = document.createElement('div')
    paperMeta.className = 'doc-paper-meta'
    function updatePaperMeta(mdText) {
      const charCount = countChars(mdText)
      const placeholders = (String(mdText || '').match(PLACEHOLDER_REGEX) || []).filter(
        isRealPlaceholderToken,
      ).length
      paperMeta.textContent = [
        `约 ${charCount.toLocaleString('zh-CN')} 字`,
        placeholders > 0
          ? `还有 ${placeholders} 处待完善项 · 划词即可一键批注或改稿`
          : '划词即可一键批注或改稿',
      ]
        .filter(Boolean)
        .join(' · ')
    }
    updatePaperMeta(rawText)
    paperHeader.appendChild(paperMeta)

    const editorHost = document.createElement('div')
    editorHost.className = 'doc-tiptap-host'

    paper.append(paperHeader, editorHost)
    viewport.appendChild(paper)

    const diffHost = document.createElement('div')
    diffHost.className = 'doc-diff-host hidden'
    viewport.appendChild(diffHost)

    const tocScrim = document.createElement('div')
    tocScrim.className = 'doc-toc-scrim'
    tocScrim.setAttribute('aria-hidden', 'true')

    layout.append(tocRail, tocScrim, viewport)
    container.replaceChildren(layout)

    statusCardCtrl = createAnnotationStatusCard(viewport, {
      presets,
      onJumpTimeline: (annotation) => ctx.onAnnotationClick?.(annotation),
      onDismiss:
        typeof ctx.updateAnnotation === 'function'
          ? async (annotation) => {
              await ctx.updateAnnotation(annotation.id, { status: 'dismissed' })
              ctx.showToast?.('已撤回该批注')
            }
          : null,
    })

    const isSharedReadOnly = isSharedSpaceScope(ctx.spaceScope)
    const isReadOnly =
      isSharedReadOnly ||
      Boolean(ctx.project?.deliveryReleaseMode === 'manual_release' && !ctx.isExplicitOperator)
    const editor = new Editor({
      element: editorHost,
      extensions: [
        StarterKit.configure({
          heading: { levels: [1, 2, 3, 4] },
        }),
        Table.configure({ resizable: false }),
        TableRow,
        TableHeader,
        TableCell,
        ...customNodes,
        ...pluginExtensions,
      ],
      content: safeHtml,
      editable: !isReadOnly,
    })

    let baselineMarkdown = serializeEditorHtmlToGfm(editor.getHTML(), bundle)
    let hasUnsavedChanges = false
    let savingDraft = false
    let autoSaveTimer = null
    let saveInFlightPromise = null
    let destroyed = false
    const AUTO_SAVE_DEBOUNCE_MS = 1500

    function setSelectedPlaceholderSlot(slotKey) {
      if (!placeholderKey || !editor?.view) return
      try {
        editor.view.dispatch(editor.view.state.tr.setMeta(placeholderKey, { selectedKey: slotKey }))
      } catch {
        // ignore if editor is already destroyed
      }
    }

    const onQuoteCleared = () => setSelectedPlaceholderSlot(null)
    window.addEventListener('ar:quote-cleared', onQuoteCleared)

    function activatePlaceholderPill(pillEl) {
      if (!pillEl) return
      const token = (pillEl.dataset.placeholderToken || pillEl.textContent || '').trim()
      if (!token) return
      const sectionTitle = findNearestHeadingText(pillEl, editorHost)
      const slotKey = pillEl.dataset.slotKey || null
      setSelectedPlaceholderSlot(slotKey)
      popoverCtrl.hide()
      ctx.quoteToChat({
        fileId: ctx.file.id,
        filename: ctx.file.filename,
        sectionTitle,
        selectedText: token,
      })
    }

    const onEditorClick = (e) => {
      const pinEl = e.target?.closest?.('.annotation-inline-pin')
      if (pinEl) return

      const hlEl = e.target?.closest?.('.annotation-highlight[data-annotation-id]')
      if (hlEl && editorHost.contains(hlEl)) {
        const sel = window.getSelection()
        if (sel && !sel.isCollapsed) return
        const annId = hlEl.dataset.annotationId
        const ann = currentAnnotations.find((a) => a.id === annId)
        if (ann) {
          statusCardCtrl.show(ann, hlEl)
          return
        }
      }

      const pill = e.target?.closest?.('.doc-placeholder-pill')
      if (pill && editorHost.contains(pill)) {
        const sel = window.getSelection()
        if (sel && !sel.isCollapsed && sel.toString().trim().length > (pill.textContent || '').trim().length) {
          return
        }
        e.preventDefault()
        e.stopPropagation()
        try {
          window.getSelection()?.removeAllRanges()
        } catch {
          // ignore
        }
        activatePlaceholderPill(pill)
        return
      }

      // In-document printed TOC (`.tender-toc-block li`) -> jump smoothly to matching chapter heading
      const tocLi = e.target?.closest?.('.tender-toc-block li')
      if (tocLi && editorHost.contains(tocLi)) {
        const sel = window.getSelection()
        if (sel && !sel.isCollapsed && sel.toString().trim().length >= 2) return
        const directP = Array.from(tocLi.children || []).find((c) => c.tagName === 'P')
        if (directP && e.target !== tocLi && !directP.contains(e.target)) return
        const labelText = extractDirectListItemLabel(tocLi)
        const liveHeadings = getLiveHeadingMetadata()
        const targetIdx = matchInDocTocLabelToHeadingIndex(labelText, liveHeadings)
        if (targetIdx >= 0) {
          e.preventDefault()
          e.stopPropagation()
          jumpToHeadingIndex(targetIdx)
        }
      }
    }

    const onEditorKeyDown = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's' && !isReadOnly) {
        e.preventDefault()
        void handleSaveDraft()
        return
      }
      if (e.key !== 'Enter' && e.key !== ' ') return
      const pill = e.target?.closest?.('.doc-placeholder-pill')
      if (!pill || !editorHost.contains(pill)) return
      e.preventDefault()
      e.stopPropagation()
      activatePlaceholderPill(pill)
    }

    editorHost.addEventListener('click', onEditorClick)
    editorHost.addEventListener('keydown', onEditorKeyDown)

    // Interactive TOC: NEVER mutate ProseMirror-owned heading DOM attributes directly,
    // and NEVER retain stale DOM node references across ProseMirror DOM reconciliation.
    let headingEntries = []
    let tocGroupNodes = []
    let currentActiveTocIdx = 0
    let tocInitialized = false
    let tocExpandAll = false
    const manualExpandedGroups = new Set()
    const manualCollapsedGroups = new Set()
    let manualTocLockUntil = 0
    let pendingTocTargetTop = null
    let headingPulseTimer = null

    function pulseHeadingByIndex(idx, durationMs = 1800) {
      if (!headingFocusKey || !editor?.view) return
      try {
        editor.view.dispatch(
          editor.view.state.tr.setMeta(headingFocusKey, { focusHeadingIdx: -1 }),
        )
        editor.view.dispatch(
          editor.view.state.tr.setMeta(headingFocusKey, { focusHeadingIdx: idx }),
        )
        if (headingPulseTimer) clearTimeout(headingPulseTimer)
        headingPulseTimer = setTimeout(() => {
          headingPulseTimer = null
          try {
            editor.view.dispatch(
              editor.view.state.tr.setMeta(headingFocusKey, { focusHeadingIdx: -1 }),
            )
          } catch {
            // ignore
          }
        }, durationMs)
      } catch {
        // ignore
      }
    }

    function getLiveHeadings() {
      return Array.from(editorHost.querySelectorAll('h1, h2, h3'))
    }

    function getLiveHeadingMetadata() {
      return getLiveHeadings().map((el, idx) => ({
        idx,
        el,
        level: Number(el.tagName.slice(1)) || 2,
        text: getCleanHeadingText(el) || `第 ${idx + 1} 节`,
        inTocBlock: Boolean(el.closest?.('.tender-toc-block')),
      }))
    }

    function findGroupIdxForHeading(headingIdx) {
      const entry = headingEntries.find((item) => item.idx === headingIdx)
      return entry ? entry.groupIdx : -1
    }

    function isGroupExpanded(groupNode, activeGroupIdx) {
      if (!groupNode || !groupNode.hasChildren) return false
      const gIdx = groupNode.groupIdx
      if (manualCollapsedGroups.has(gIdx)) return false
      if (tocExpandAll || manualExpandedGroups.has(gIdx)) return true
      return gIdx === activeGroupIdx
    }

    function syncTocExpansionState() {
      const activeGroupIdx = findGroupIdxForHeading(currentActiveTocIdx)
      let collapsibleCount = 0
      let expandedCount = 0

      for (const g of tocGroupNodes) {
        const hasActiveChild =
          g.hasChildren &&
          g.childIndices.includes(currentActiveTocIdx)
        if (!g.hasChildren) {
          g.groupEl.classList.remove('is-expanded', 'has-active-descendant')
          continue
        }
        collapsibleCount += 1
        const expanded = isGroupExpanded(g, activeGroupIdx)
        if (expanded) expandedCount += 1
        g.groupEl.classList.toggle('is-expanded', expanded)
        g.groupEl.classList.toggle('has-active-descendant', !expanded && hasActiveChild)
        if (g.chevronBtn) {
          g.chevronBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false')
        }
      }

      if (collapsibleCount > 0) {
        const allOpen = tocExpandAll || expandedCount === collapsibleCount
        tocExpandBtn.classList.remove('hidden')
        tocExpandBtn.textContent = allOpen ? '收起子节' : '展开全部'
        tocExpandBtn.title = allOpen ? '仅保留当前章节展开' : '展开全部子章节'
        tocExpandBtn.setAttribute('aria-pressed', allOpen ? 'true' : 'false')
        tocExpandBtn.classList.toggle('is-expanded-all', allOpen)
      } else {
        tocExpandBtn.classList.add('hidden')
      }
    }

    tocExpandBtn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      const collapsibleCount = tocGroupNodes.filter((g) => g.hasChildren).length
      const expandedCount = tocGroupNodes.filter(
        (g) => g.hasChildren && g.groupEl.classList.contains('is-expanded'),
      ).length
      const nextAll = !(tocExpandAll || (collapsibleCount > 0 && expandedCount === collapsibleCount))
      tocExpandAll = nextAll
      manualExpandedGroups.clear()
      manualCollapsedGroups.clear()
      syncTocExpansionState()
    })

    function setActiveTocIdx(activeIdx, { scrollRail = false, revealActiveGroup = true } = {}) {
      const prevGroupIdx = findGroupIdxForHeading(currentActiveTocIdx)
      currentActiveTocIdx = activeIdx
      const nextGroupIdx = findGroupIdxForHeading(activeIdx)
      if (revealActiveGroup && nextGroupIdx >= 0 && nextGroupIdx !== prevGroupIdx) {
        manualCollapsedGroups.delete(nextGroupIdx)
      }
      syncTocExpansionState()

      let activeBtn = null
      for (const entry of headingEntries) {
        const isAct = entry.idx === activeIdx
        entry.btn.classList.toggle('is-active', isAct)
        entry.btn.setAttribute('aria-current', isAct ? 'location' : 'false')
        if (entry.rowEl) {
          entry.rowEl.classList.toggle('is-active-row', isAct)
        }
        if (isAct) activeBtn = entry.btn
      }
      if (scrollRail && activeBtn && tocList && !tocRail.classList.contains('hidden')) {
        const listRect = tocList.getBoundingClientRect()
        const btnRect = activeBtn.getBoundingClientRect()
        if (
          btnRect.height > 0 &&
          (btnRect.top < listRect.top + 8 || btnRect.bottom > listRect.bottom - 8)
        ) {
          activeBtn.scrollIntoView({ behavior: 'auto', block: 'nearest' })
        }
      }
    }

    function jumpToHeadingIndex(targetIdx, fallbackText = '') {
      // Close mobile TOC overlay BEFORE measuring heading coordinates so layout never shifts mid-scroll
      if (typeof window !== 'undefined' && window.innerWidth < 1024 && tocOpen) {
        tocOpen = false
        syncTocVisibility()
      }
      const liveHeadings = getLiveHeadings()
      let targetEl = liveHeadings[targetIdx] || null
      if (!targetEl && fallbackText) {
        const meta = getLiveHeadingMetadata()
        const matchedIdx = matchInDocTocLabelToHeadingIndex(fallbackText, meta)
        if (matchedIdx >= 0) {
          targetIdx = matchedIdx
          targetEl = liveHeadings[matchedIdx] || null
        }
      }
      if (!targetEl) return false
      const targetTop = scrollViewportToElement(viewport, targetEl, {
        offsetTop: 24,
        block: 'start',
        behavior: 'smooth',
      })
      pendingTocTargetTop = targetTop
      manualTocLockUntil = Date.now() + 2000
      const targetGroupIdx = findGroupIdxForHeading(targetIdx)
      if (targetGroupIdx >= 0) {
        manualCollapsedGroups.delete(targetGroupIdx)
      }
      setActiveTocIdx(targetIdx, { scrollRail: true, revealActiveGroup: true })
      pulseHeadingByIndex(targetIdx, 1800)
      return true
    }

    function makeTocButton(item, { isChapter = false, isDocTitle = false, groupIdx = 0 } = {}) {
      const btn = document.createElement('button')
      btn.type = 'button'
      const extraClasses = [
        isChapter ? 'is-chapter' : 'is-subitem',
        isDocTitle ? 'is-doc-title' : '',
        item.idx === currentActiveTocIdx ? 'is-active' : '',
      ]
        .filter(Boolean)
        .join(' ')
      btn.className = `doc-toc-item level-${item.level}${extraClasses ? ` ${extraClasses}` : ''}`
      btn.dataset.headingIdx = String(item.idx)
      btn.setAttribute('aria-current', item.idx === currentActiveTocIdx ? 'location' : 'false')
      const label = document.createElement('span')
      label.className = 'doc-toc-label'
      label.textContent = item.text
      btn.title = item.text
      btn.appendChild(label)
      btn.addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation()
        jumpToHeadingIndex(item.idx, item.text)
      })
      return { btn, groupIdx }
    }

    function rebuildToc() {
      tocList.replaceChildren()
      const meta = getLiveHeadingMetadata()
      const clampedActive = meta.length > 0 ? Math.min(currentActiveTocIdx, meta.length - 1) : 0
      currentActiveTocIdx = clampedActive

      const { groups, hasCollapsibleGroups } = buildTocChapterGroups(meta)
      if (!tocInitialized) {
        tocExpandAll = !hasCollapsibleGroups || meta.length <= 16
        tocInitialized = true
      }

      tocRail.classList.toggle('has-collapsible-groups', hasCollapsibleGroups)

      headingEntries = []
      tocGroupNodes = []

      for (const group of groups) {
        const groupEl = document.createElement('div')
        groupEl.className = `doc-toc-group${group.children.length > 0 ? ' has-children' : ''}${group.isDocTitle ? ' is-doc-title-group' : ''}`
        groupEl.dataset.groupIdx = String(group.groupIdx)

        const rowEl = document.createElement('div')
        rowEl.className = `doc-toc-row is-chapter-row${group.root.idx === clampedActive ? ' is-active-row' : ''}`

        let chevronBtn = null
        if (hasCollapsibleGroups) {
          if (group.children.length > 0) {
            chevronBtn = document.createElement('button')
            chevronBtn.type = 'button'
            chevronBtn.className = 'doc-toc-chevron'
            chevronBtn.setAttribute('aria-label', `展开或收起 ${group.root.text}`)
            chevronBtn.setAttribute('aria-expanded', 'false')
            chevronBtn.innerHTML =
              '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M4.25 2.75L7.75 6L4.25 9.25" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>'
            chevronBtn.addEventListener('click', (e) => {
              e.preventDefault()
              e.stopPropagation()
              const currentlyExpanded = groupEl.classList.contains('is-expanded')
              if (currentlyExpanded) {
                manualExpandedGroups.delete(group.groupIdx)
                manualCollapsedGroups.add(group.groupIdx)
              } else {
                manualCollapsedGroups.delete(group.groupIdx)
                manualExpandedGroups.add(group.groupIdx)
              }
              syncTocExpansionState()
            })
            rowEl.appendChild(chevronBtn)
          } else {
            const spacer = document.createElement('span')
            spacer.className = 'doc-toc-chevron-spacer'
            spacer.setAttribute('aria-hidden', 'true')
            rowEl.appendChild(spacer)
          }
        }

        const rootMade = makeTocButton(group.root, {
          isChapter: true,
          isDocTitle: group.isDocTitle,
          groupIdx: group.groupIdx,
        })
        rowEl.appendChild(rootMade.btn)
        groupEl.appendChild(rowEl)
        headingEntries.push({
          idx: group.root.idx,
          text: group.root.text,
          btn: rootMade.btn,
          rowEl,
          groupIdx: group.groupIdx,
        })

        const childIndices = []
        if (group.children.length > 0) {
          const childrenEl = document.createElement('div')
          childrenEl.className = 'doc-toc-children'
          for (const child of group.children) {
            const childMade = makeTocButton(child, {
              isChapter: false,
              groupIdx: group.groupIdx,
            })
            childrenEl.appendChild(childMade.btn)
            childIndices.push(child.idx)
            headingEntries.push({
              idx: child.idx,
              text: child.text,
              btn: childMade.btn,
              rowEl: null,
              groupIdx: group.groupIdx,
            })
          }
          groupEl.appendChild(childrenEl)
        }

        tocGroupNodes.push({
          groupIdx: group.groupIdx,
          groupEl,
          chevronBtn,
          hasChildren: group.children.length > 0,
          childIndices,
        })
        tocList.appendChild(groupEl)
      }

      if (headingEntries.length === 0) {
        const empty = document.createElement('div')
        empty.className = 'doc-toc-empty'
        empty.textContent = '本文档无多级标题'
        tocList.appendChild(empty)
      }

      syncTocExpansionState()
    }

    let rafScroll = 0
    const releaseTocLockOnUserScroll = () => {
      pendingTocTargetTop = null
      manualTocLockUntil = 0
    }
    const onViewportScroll = () => {
      if (rafScroll || diffMode || headingEntries.length === 0) return
      if (pendingTocTargetTop !== null) {
        if (Math.abs(viewport.scrollTop - pendingTocTargetTop) <= 8) {
          pendingTocTargetTop = null
          manualTocLockUntil = 0
          return
        }
        if (Date.now() < manualTocLockUntil) return
        pendingTocTargetTop = null
        manualTocLockUntil = 0
      } else if (Date.now() < manualTocLockUntil) {
        return
      }
      rafScroll = requestAnimationFrame(() => {
        rafScroll = 0
        if (pendingTocTargetTop !== null && Date.now() < manualTocLockUntil) return
        const liveHeadings = getLiveHeadings()
        if (liveHeadings.length === 0) return
        const vpTop = viewport.getBoundingClientRect().top
        let activeIdx = 0
        for (let i = 0; i < liveHeadings.length; i += 1) {
          const top = liveHeadings[i].getBoundingClientRect().top - vpTop
          if (top <= 44) {
            activeIdx = i
          } else {
            break
          }
        }
        setActiveTocIdx(activeIdx, { scrollRail: true })
      })
    }
    viewport.addEventListener('scroll', onViewportScroll, { passive: true })
    viewport.addEventListener('wheel', releaseTocLockOnUserScroll, { passive: true })
    viewport.addEventListener('touchstart', releaseTocLockOnUserScroll, { passive: true })

    // Dismiss mobile TOC overlay when tapping paper viewport or pressing Escape
    const onViewportPointerDown = () => {
      if (typeof window !== 'undefined' && window.innerWidth < 1024 && tocOpen) {
        tocOpen = false
        syncTocVisibility()
      }
    }
    viewport.addEventListener('pointerdown', onViewportPointerDown)

    const onDocEscapeForToc = (e) => {
      if (e.key === 'Escape' && typeof window !== 'undefined' && window.innerWidth < 1024 && tocOpen) {
        e.preventDefault()
        e.stopPropagation()
        tocOpen = false
        syncTocVisibility()
      }
    }
    document.addEventListener('keydown', onDocEscapeForToc)

    rebuildToc()

    // Toolbar contextual actions
    const actionsEl = ctx.toolbarActionsEl
    actionsEl.replaceChildren()

    const spaceSidebarVisible = Boolean(ctx.isSpaceSidebarVisible?.())
    const wideDesktop = typeof window !== 'undefined' && window.innerWidth >= 1600
    let tocOpen =
      headingEntries.length >= 2 &&
      typeof window !== 'undefined' &&
      window.innerWidth >= 1024 &&
      (!spaceSidebarVisible || wideDesktop) &&
      (container.clientWidth >= 560 || container.clientWidth === 0)
    const syncTocVisibility = () => {
      tocRail.classList.toggle('hidden', !tocOpen || diffMode)
      tocBtn.classList.toggle('is-active', tocOpen && !diffMode)
      layout.classList.toggle('has-toc-open', tocOpen && !diffMode)
    }

    tocCloseBtn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      tocOpen = false
      syncTocVisibility()
    })

    const tocBtn = makeToolbarBtn({
      id: 'btn-canvas-toc',
      label: '目录',
      iconPath: 'M4 5.5h12M4 10h9M4 14.5h11',
      title: '展开或收起章节目录',
      active: tocOpen,
    })
    tocBtn.addEventListener('click', () => {
      if (diffMode) void setDiffMode(false)
      tocOpen = !tocOpen
      syncTocVisibility()
    })
    actionsEl.appendChild(tocBtn)

    // Draft Save bar (status pill shown ONLY when dirty or saving; button enabled when dirty)
    let draftStatusBadge = null
    let saveDraftBtn = null
    function syncDraftSaveUi() {
      if (!draftStatusBadge || !saveDraftBtn) return
      if (savingDraft) {
        draftStatusBadge.textContent = '保存中…'
        draftStatusBadge.className = 'canvas-draft-status is-saving'
        draftStatusBadge.classList.remove('hidden')
        saveDraftBtn.disabled = true
      } else if (hasUnsavedChanges) {
        draftStatusBadge.textContent = '未保存修改'
        draftStatusBadge.className = 'canvas-draft-status is-dirty'
        draftStatusBadge.classList.remove('hidden')
        saveDraftBtn.disabled = false
        saveDraftBtn.classList.add('is-dirty')
      } else {
        draftStatusBadge.textContent = ''
        draftStatusBadge.className = 'canvas-draft-status is-saved hidden'
        saveDraftBtn.disabled = true
        saveDraftBtn.classList.remove('is-dirty')
      }
    }

    async function handleSaveDraft({ silent = false } = {}) {
      if (isReadOnly || typeof ctx.saveDraftFile !== 'function') {
        return { ok: true, skipped: true }
      }
      if (autoSaveTimer) {
        clearTimeout(autoSaveTimer)
        autoSaveTimer = null
      }
      if (saveInFlightPromise) {
        return saveInFlightPromise
      }
      const serializedMd = serializeEditorHtmlToGfm(editor.getHTML(), bundle)
      if (!hasUnsavedChanges && serializedMd === baselineMarkdown) {
        return { ok: true, skipped: true }
      }
      savingDraft = true
      syncDraftSaveUi()
      const runSave = (async () => {
        try {
          const res = await ctx.saveDraftFile({
            fileId: ctx.file.id,
            content: serializedMd,
            expectedSha256: currentFileSha256 || undefined,
          })
          rawText = serializedMd
          baselineMarkdown = serializedMd
          currentFileSha256 = res.file.sha256 || ''
          const latestMd = destroyed ? serializedMd : serializeEditorHtmlToGfm(editor.getHTML(), bundle)
          hasUnsavedChanges = latestMd !== baselineMarkdown
          updatePaperMeta(latestMd)
          if (exportWordLink) {
            exportWordLink.href = ctx.getDocxExportUrl(ctx.file.id)
          }
          if (downloadLink) {
            downloadLink.href = ctx.getDownloadUrl(ctx.file.id)
          }
          ensureDiffButton()
          if (diffBtn && ctx.previousVersionLabel) {
            diffBtn.querySelector('span').textContent = diffMode
              ? '退出对比'
              : `对比 ${ctx.previousVersionLabel}`
          }
          if (!silent) {
            ctx.showToast?.(
              res.forkedFromArea ? '已保存为工作草稿（保留原版本用于对比）' : '草稿已保存',
            )
          }
          return { ok: true, file: res.file }
        } catch (err) {
          ctx.showToast?.(err?.message || '保存草稿失败，请重试', 'warn')
          return { ok: false, error: err }
        } finally {
          savingDraft = false
          saveInFlightPromise = null
          syncDraftSaveUi()
          if (!destroyed && hasUnsavedChanges && !autoSaveTimer) {
            autoSaveTimer = setTimeout(() => {
              autoSaveTimer = null
              if (!destroyed && hasUnsavedChanges) {
                void handleSaveDraft({ silent: true })
              }
            }, AUTO_SAVE_DEBOUNCE_MS)
          }
        }
      })()
      saveInFlightPromise = runSave
      return runSave
    }

    async function flushPendingDraft() {
      if (isReadOnly || typeof ctx.saveDraftFile !== 'function') return true
      if (autoSaveTimer) {
        clearTimeout(autoSaveTimer)
        autoSaveTimer = null
      }
      if (saveInFlightPromise) {
        const first = await saveInFlightPromise
        if (!first?.ok) return false
      }
      const liveMd = destroyed ? rawText : serializeEditorHtmlToGfm(editor.getHTML(), bundle)
      hasUnsavedChanges = liveMd !== baselineMarkdown
      if (!hasUnsavedChanges) return true
      const res = await handleSaveDraft({ silent: true })
      if (!res?.ok) return false
      if (hasUnsavedChanges && !destroyed) {
        const second = await handleSaveDraft({ silent: true })
        return Boolean(second?.ok)
      }
      return true
    }

    if (!isReadOnly && typeof ctx.saveDraftFile === 'function') {
      draftStatusBadge = document.createElement('span')
      draftStatusBadge.id = 'canvas-draft-status'
      draftStatusBadge.className = 'canvas-draft-status is-saved'

      saveDraftBtn = makeToolbarBtn({
        id: 'btn-canvas-save-draft',
        label: '保存草稿',
        iconPath: 'M5 3.5h8.5L16.5 6.5v10h-13v-13zM7 3.5v4h5.5v-4M7 13h6',
        title: '保存为项目工作草稿 (Ctrl/Cmd + S)',
        className: 'canvas-tool-btn canvas-save-draft-btn',
      })
      saveDraftBtn.addEventListener('click', () => void handleSaveDraft())
      actionsEl.append(draftStatusBadge, saveDraftBtn)
      syncDraftSaveUi()
    }

    editor.on('update', () => {
      rebuildToc()
      if (!isReadOnly) {
        const nextMd = serializeEditorHtmlToGfm(editor.getHTML(), bundle)
        hasUnsavedChanges = nextMd !== baselineMarkdown
        updatePaperMeta(nextMd)
        syncDraftSaveUi()
        if (hasUnsavedChanges && typeof ctx.saveDraftFile === 'function') {
          if (autoSaveTimer) clearTimeout(autoSaveTimer)
          autoSaveTimer = setTimeout(() => {
            autoSaveTimer = null
            if (!destroyed && hasUnsavedChanges) {
              void handleSaveDraft({ silent: true })
            }
          }, AUTO_SAVE_DEBOUNCE_MS)
        }
      }
    })

    // Version Diff toggle (supports both initial versions and newly forked `v0.1 -> 草稿`)
    let diffMode = false
    let diffBtn = null

    function getCompareInfo() {
      const compareTarget = ctx.previousVersionFile || ctx.nextVersionFile || null
      const compareIsOlder = Boolean(ctx.previousVersionFile)
      const compareLabel = ctx.previousVersionLabel || ctx.nextVersionLabel || '另一版本'
      return { compareTarget, compareIsOlder, compareLabel }
    }

    async function setDiffMode(nextMode) {
      const { compareTarget, compareIsOlder, compareLabel } = getCompareInfo()
      if (!compareTarget) return
      diffMode = Boolean(nextMode)
      if (diffBtn) {
        diffBtn.classList.toggle('is-active', diffMode)
        const spanEl = diffBtn.querySelector('span')
        if (spanEl) spanEl.textContent = diffMode ? '退出对比' : `对比 ${compareLabel}`
      }
      ctx.onDiffModeChange?.(diffMode)
      popoverCtrl.hide()
      statusCardCtrl.hide()

      if (!diffMode) {
        diffHost.classList.add('hidden')
        paper.classList.remove('hidden')
        syncTocVisibility()
        return
      }

      paper.classList.add('hidden')
      diffHost.classList.remove('hidden')
      diffHost.innerHTML =
        '<div class="canvas-loading-state"><span class="canvas-spinner"></span><span>正在计算版本差异…</span></div>'
      syncTocVisibility()

      try {
        const currentDocText = isSharedReadOnly
          ? rawText
          : serializeEditorHtmlToGfm(editor.getHTML(), bundle)
        const otherText = await ctx.fetchFileText(compareTarget.id)
        const olderText = compareIsOlder ? otherText : currentDocText
        const newerText = compareIsOlder ? currentDocText : otherText
        const olderLbl = compareIsOlder ? compareLabel : (ctx.currentVersionLabel || '当前版本')
        const newerLbl = compareIsOlder ? (ctx.currentVersionLabel || '当前版本') : compareLabel

        const diffNode = renderVersionDiffSurface({
          olderText,
          newerText,
          olderLabel: olderLbl,
          newerLabel: newerLbl,
          diffLines,
          diffWords,
          onExitDiff: () => void setDiffMode(false),
        })
        diffHost.replaceChildren(diffNode)
      } catch (err) {
        const errCard = document.createElement('div')
        errCard.className = 'canvas-fallback-card is-error'
        const errMeta = document.createElement('p')
        errMeta.className = 'canvas-fallback-meta'
        errMeta.textContent = `无法加载对比版本：${err?.message || '请求失败'}`
        const backBtn = document.createElement('button')
        backBtn.type = 'button'
        backBtn.className = 'btn btn-secondary btn-touch canvas-diff-back-btn'
        backBtn.textContent = '退出对比'
        backBtn.addEventListener('click', () => void setDiffMode(false))
        errCard.append(errMeta, backBtn)
        diffHost.replaceChildren(errCard)
      }
    }

    function ensureDiffButton() {
      const { compareTarget, compareIsOlder, compareLabel } = getCompareInfo()
      if (!compareTarget || diffBtn) return
      diffBtn = makeToolbarBtn({
        id: 'btn-canvas-diff',
        label: compareIsOlder ? `对比 ${compareLabel}` : `对比 ${compareLabel}`,
        iconPath: 'M6 4.5v11M3.5 7L6 4.5 8.5 7M14 15.5v-11M11.5 13L14 15.5 16.5 13',
        title: `对比 ${compareLabel} 与当前版本改动`,
      })
      diffBtn.addEventListener('click', () => void setDiffMode(!diffMode))
      if (saveDraftBtn && saveDraftBtn.nextSibling) {
        actionsEl.insertBefore(diffBtn, saveDraftBtn.nextSibling)
      } else if (tocBtn.nextSibling) {
        actionsEl.insertBefore(diffBtn, tocBtn.nextSibling)
      } else {
        actionsEl.appendChild(diffBtn)
      }
    }

    ensureDiffButton()

    // Export Word (.docx)
    const exportWordLink = makeToolbarLink({
      id: 'btn-canvas-export-docx',
      label: '导出 Word',
      href: ctx.getDocxExportUrl(ctx.file.id),
      iconPath: 'M5 3h6.5L15 6.5V17H5zM11.5 3v3.5H15M7.5 11l1.2 3.2L10 11.4l1.3 2.8L12.5 11',
      title: '导出标准排版 Microsoft Word (.docx)',
      className: 'canvas-tool-btn is-primary-tool',
      download: true,
    })
    exportWordLink.addEventListener('click', (e) => {
      popoverCtrl.hide()
      statusCardCtrl.hide()
      const liveMd = isReadOnly ? rawText : serializeEditorHtmlToGfm(editor.getHTML(), bundle)
      const livePlaceholders = (liveMd.match(PLACEHOLDER_REGEX) || []).filter(isRealPlaceholderToken).length
      const needsFlush = !isReadOnly && (hasUnsavedChanges || savingDraft)
      if (!needsFlush && livePlaceholders === 0) {
        return
      }
      e.preventDefault()
      const triggerExportDownload = async () => {
        if (!isReadOnly && (hasUnsavedChanges || savingDraft)) {
          const ok = await flushPendingDraft()
          if (!ok) {
            ctx.showToast?.('保存最新修改失败，暂未导出 Word，请重试', 'warn')
            return
          }
        }
        const nextUrl = ctx.getDocxExportUrl(ctx.file.id)
        exportWordLink.href = nextUrl
        const a = document.createElement('a')
        a.href = nextUrl
        a.download = ''
        a.style.display = 'none'
        document.body.appendChild(a)
        a.click()
        a.remove()
      }
      if (livePlaceholders > 0) {
        showPreExportGuardDialog({
          placeholderCount: livePlaceholders,
          filename: ctx.file.filename,
          onConfirm: () => {
            void triggerExportDownload()
          },
        })
      } else {
        void triggerExportDownload()
      }
    })
    actionsEl.appendChild(exportWordLink)

    // Print / PDF
    const printBtn = makeToolbarBtn({
      id: 'btn-canvas-print',
      label: '打印 / PDF',
      iconPath: 'M6 7V3.5h8V7M5 13H3.5V8.5h13V13H15M6 11.5h8v5H6z',
      title: '打印或另存为 A4 PDF',
    })
    printBtn.addEventListener('click', () => {
      popoverCtrl.hide()
      statusCardCtrl.hide()
      triggerCleanDocumentPrint({
        title: ctx.file.filename.replace(/\.[^.]+$/, ''),
        versionLabel: ctx.currentVersionLabel,
        contentEl: diffMode ? diffHost : editorHost,
      })
    })
    actionsEl.appendChild(printBtn)

    // Download original
    const downloadLink = makeToolbarLink({
      id: 'btn-canvas-download',
      label: '下载原文件',
      href: ctx.getDownloadUrl(ctx.file.id),
      iconPath: 'M10 4v8.5M6.5 9.5L10 13l3.5-3.5M4.5 15.5h11',
      title: '下载原始文件',
      download: true,
    })
    downloadLink.addEventListener('click', (e) => {
      popoverCtrl.hide()
      statusCardCtrl.hide()
      if (!isReadOnly && (hasUnsavedChanges || savingDraft)) {
        e.preventDefault()
        void (async () => {
          const ok = await flushPendingDraft()
          if (!ok) {
            ctx.showToast?.('保存最新修改失败，暂未下载，请重试', 'warn')
            return
          }
          const nextUrl = ctx.getDownloadUrl(ctx.file.id)
          downloadLink.href = nextUrl
          const a = document.createElement('a')
          a.href = nextUrl
          a.download = ''
          a.style.display = 'none'
          document.body.appendChild(a)
          a.click()
          a.remove()
        })()
      }
    })
    actionsEl.appendChild(downloadLink)

    // Reusable 1-click Floating Preset Marker Bar + optional note + Quote-to-Chat fallback
    const popoverCtrl = attachAnnotationPopover({
      viewportEl: viewport,
      getContentRoot: () => (diffMode ? diffHost : editorHost),
      getSectionTitle: (startNode, rootEl) => {
        if (diffMode) return `${ctx.currentVersionLabel || '最新版本'} 版本改动`
        return findNearestHeadingText(startNode, rootEl)
      },
      locatorKind: 'text_quote',
      presets,
      canAnnotate: () => Boolean(ctx.project) && typeof ctx.createAnnotation === 'function' && !diffMode,
      onAnnotate: async ({ preset, comment, selection }) => {
        const targetKind = isSharedReadOnly ? 'space_file' : 'file'
        const res = await ctx.createAnnotation({
          anchor: {
            targetKind,
            targetId: ctx.file.id,
            ...(ctx.currentVersionLabel ? { version: ctx.currentVersionLabel } : {}),
            locator: {
              kind: 'text_quote',
              exact: selection.exact,
              ...(selection.prefix ? { prefix: selection.prefix } : {}),
              ...(selection.suffix ? { suffix: selection.suffix } : {}),
              ...(selection.sectionTitle ? { sectionTitle: selection.sectionTitle } : {}),
            },
          },
          presetId: preset.id,
          ...(comment ? { comment } : {}),
        })
        ctx.showToast?.(`已标记「${preset.label}」并同步给专属顾问`)
        return res
      },
      onQuote: ({ sectionTitle, selectedText }) => {
        ctx.quoteToChat({
          fileId: ctx.file.id,
          filename: ctx.file.filename,
          sectionTitle,
          selectedText,
        })
      },
      onError: (msg) => ctx.showToast?.(msg, 'warn'),
    })

    let focusPulseTimer = null
    async function focusAnchor(anchor) {
      if (!anchor) return
      if (diffMode) {
        await setDiffMode(false)
      }
      statusCardCtrl.hide()
      const locator = anchor.locator || {}
      const targetAnn =
        currentAnnotations.find(
          (a) =>
            (anchor.annotationId && a.id === anchor.annotationId) ||
            (locator.exact && a.anchor?.locator?.exact === locator.exact),
        ) || null

      const matches = findAnnotationRangesInDoc(editor.state.doc, [
        { id: targetAnn?.id || '__focus__', anchor },
      ])

      if (annotationKey && editor?.view) {
        if (matches.length > 0) {
          const { from, to } = matches[0]
          const focusState = targetAnn
            ? { annotationId: targetAnn.id, range: { from, to } }
            : { annotationId: null, range: { from, to } }
          editor.view.dispatch(editor.view.state.tr.setMeta(annotationKey, { focusState }))

          if (focusPulseTimer) clearTimeout(focusPulseTimer)
          focusPulseTimer = setTimeout(() => {
            try {
              editor.view.dispatch(editor.view.state.tr.setMeta(annotationKey, { focusState: null }))
            } catch {
              // ignore
            }
          }, 2000)

          requestAnimationFrame(() => {
            const hlEl =
              (targetAnn &&
                editorHost.querySelector(
                  `[data-annotation-id="${CSS.escape(targetAnn.id)}"]`,
                )) ||
              editorHost.querySelector('.is-anchor-focus')
            if (hlEl) {
              scrollViewportToElement(viewport, hlEl, { block: 'center', behavior: 'smooth' })
            } else {
              try {
                const domInfo = editor.view.domAtPos(from)
                const node =
                  domInfo.node.nodeType === Node.ELEMENT_NODE
                    ? domInfo.node
                    : domInfo.node.parentElement
                if (node) {
                  scrollViewportToElement(viewport, node, { block: 'center', behavior: 'smooth' })
                }
              } catch {
                // ignore
              }
            }
          })
          return
        }
      }

      // Fallback: match nearest heading by sectionTitle
      if (locator.sectionTitle) {
        const meta = getLiveHeadingMetadata()
        const matchedIdx = matchInDocTocLabelToHeadingIndex(locator.sectionTitle, meta)
        if (matchedIdx >= 0) {
          jumpToHeadingIndex(matchedIdx, locator.sectionTitle)
          return
        }
        const needle = normalizeSearchPhrase(locator.sectionTitle).toLowerCase()
        const headings = Array.from(editorHost.querySelectorAll('h1, h2, h3, h4'))
        const hit = headings.find((h) => {
          const txt = normalizeSearchPhrase(getCleanHeadingText(h)).toLowerCase()
          return txt === needle || txt.includes(needle) || needle.includes(txt)
        })
        if (hit) {
          scrollViewportToElement(viewport, hit, { offsetTop: 24, block: 'start', behavior: 'smooth' })
          pulseElementFocus(hit, 2000)
        }
      }
    }

    function setAnnotations(nextList) {
      currentAnnotations = Array.isArray(nextList) ? [...nextList] : []
      if (annotationKey && editor?.view) {
        try {
          editor.view.dispatch(
            editor.view.state.tr.setMeta(annotationKey, { annotations: currentAnnotations }),
          )
        } catch {
          // ignore
        }
      }
    }

    function setCanvasActivity(activities) {
      currentCanvasActivities = Array.isArray(activities) ? [...activities] : []
      if (canvasActivityKey && editor?.view) {
        try {
          editor.view.dispatch(
            editor.view.state.tr.setMeta(canvasActivityKey, { activities: currentCanvasActivities }),
          )
        } catch {
          // ignore
        }
      }
    }

    syncTocVisibility()
    if (ctx.initialDiffMode) {
      void setDiffMode(true)
    }

    return {
      focusAnchor,
      setAnnotations,
      setCanvasActivity,
      setDiffMode,
      hasUnsavedChanges: () => hasUnsavedChanges || savingDraft,
      flushPendingDraft,
      destroy() {
        destroyed = true
        if (autoSaveTimer) {
          clearTimeout(autoSaveTimer)
          autoSaveTimer = null
        }
        if (rafScroll) cancelAnimationFrame(rafScroll)
        if (focusPulseTimer) clearTimeout(focusPulseTimer)
        if (headingPulseTimer) clearTimeout(headingPulseTimer)
        viewport.removeEventListener('scroll', onViewportScroll)
        viewport.removeEventListener('wheel', releaseTocLockOnUserScroll)
        viewport.removeEventListener('touchstart', releaseTocLockOnUserScroll)
        viewport.removeEventListener('pointerdown', onViewportPointerDown)
        document.removeEventListener('keydown', onDocEscapeForToc)
        editorHost.removeEventListener('click', onEditorClick)
        editorHost.removeEventListener('keydown', onEditorKeyDown)
        window.removeEventListener('ar:quote-cleared', onQuoteCleared)
        popoverCtrl.destroy()
        statusCardCtrl.destroy()
        try {
          editor.destroy()
        } catch {
          // ignore
        }
      },
    }
  },
}

// =========================================================================
// VIEWER B: Strictly Read-Only Native .docx Preview (`docx-preview` + `jszip`)
// =========================================================================

const docxPreviewViewer = {
  id: 'docx-preview',
  label: 'Word 原件预览',
  priority: 95,
  match(file) {
    const ext = getFileExtension(file?.filename)
    const mime = String(file?.mimeType || '').toLowerCase()
    return ext === '.docx' || mime.includes('wordprocessingml')
  },
  async mount(container, ctx) {
    const [{ renderAsync }, arrayBuffer] = await Promise.all([
      loadDocxPreviewBundle(),
      ctx.fetchFileBuffer(ctx.file.id),
    ])

    const viewport = document.createElement('div')
    viewport.className = 'doc-paper-viewport is-docx-viewport'

    const stage = document.createElement('div')
    stage.className = 'docx-preview-stage'

    const styleHost = document.createElement('div')
    styleHost.className = 'docx-preview-styles'
    const bodyHost = document.createElement('div')
    bodyHost.className = 'docx-preview-body'

    stage.append(styleHost, bodyHost)
    viewport.appendChild(stage)
    container.replaceChildren(viewport)

    await renderAsync(arrayBuffer, bodyHost, styleHost, {
      className: 'ar-docx',
      inWrapper: true,
      ignoreWidth: false,
      ignoreHeight: false,
      ignoreFonts: false,
      breakPages: true,
      useBase64URL: true,
    })

    const presets =
      Array.isArray(ctx.annotationPresets) && ctx.annotationPresets.length > 0
        ? ctx.annotationPresets
        : DEFAULT_ANNOTATION_PRESETS
    let currentAnnotations = Array.isArray(ctx.annotations) ? [...ctx.annotations] : []
    const isSharedReadOnly = isSharedSpaceScope(ctx.spaceScope)

    const statusCardCtrl = createAnnotationStatusCard(viewport, {
      presets,
      onJumpTimeline: (annotation) => ctx.onAnnotationClick?.(annotation),
      onDismiss:
        typeof ctx.updateAnnotation === 'function'
          ? async (annotation) => {
              await ctx.updateAnnotation(annotation.id, { status: 'dismissed' })
              ctx.showToast?.('已撤回该批注')
            }
          : null,
    })

    function renderDocxSectionBadges() {
      bodyHost.querySelectorAll('.readonly-marker-strip').forEach((n) => n.remove())
      const sections = Array.from(bodyHost.querySelectorAll('section.ar-docx'))
      if (sections.length === 0) return

      const visibleAnns = currentAnnotations.filter((a) => a.status !== 'dismissed')
      if (visibleAnns.length === 0) return

      const bucketBySection = new Map()
      for (const ann of visibleAnns) {
        const loc = ann.anchor?.locator || {}
        let targetIdx = -1
        if (typeof loc.page === 'number' && loc.page >= 1 && loc.page <= sections.length) {
          targetIdx = loc.page - 1
        } else if (loc.exact) {
          const needle = normalizeSearchPhrase(loc.exact)
          targetIdx = sections.findIndex((sec) =>
            normalizeSearchPhrase(sec.textContent).includes(needle),
          )
        }
        if (targetIdx < 0 && loc.sectionTitle) {
          const titleNeedle = normalizeSearchPhrase(loc.sectionTitle)
          targetIdx = sections.findIndex((sec) =>
            normalizeSearchPhrase(sec.textContent).includes(titleNeedle),
          )
        }
        if (targetIdx < 0) targetIdx = 0
        if (!bucketBySection.has(targetIdx)) bucketBySection.set(targetIdx, [])
        bucketBySection.get(targetIdx).push(ann)
      }

      for (const [idx, list] of bucketBySection.entries()) {
        const sec = sections[idx]
        if (!sec) continue
        const strip = document.createElement('div')
        strip.className = 'readonly-marker-strip'
        for (const ann of list) {
          const tone = resolvePresetTone(ann.presetId, presets)
          const badge = document.createElement('button')
          badge.type = 'button'
          const status = ann.status || 'open'
          badge.className = `annotation-inline-pin tone-${tone} status-${status}`
          badge.dataset.annotationId = ann.id
          badge.dataset.annotationStatus = status
          const snippet = ann.anchor?.locator?.exact
            ? ann.anchor.locator.exact.slice(0, 14)
            : ''
          const baseLbl = status === 'resolved' ? '✓ 已解决' : ann.presetLabel
          badge.textContent = snippet ? `${baseLbl} · ${snippet}` : baseLbl
          badge.title = `${ann.presetLabel}${ann.comment ? `：${ann.comment}` : ''}`
          badge.addEventListener('click', (e) => {
            e.preventDefault()
            e.stopPropagation()
            statusCardCtrl.show(ann, badge)
            if (typeof window !== 'undefined' && window.innerWidth >= 1024) {
              ctx.onAnnotationClick?.(ann)
            }
          })
          strip.appendChild(badge)
        }
        sec.prepend(strip)
      }
    }

    function fitDocxScale() {
      const sections = bodyHost.querySelectorAll('section.ar-docx')
      const availWidth = Math.max(280, viewport.clientWidth - 40)
      sections.forEach((sec) => {
        sec.style.transform = ''
        sec.style.marginBottom = ''
        const naturalW = sec.offsetWidth
        if (naturalW > availWidth && naturalW > 0) {
          const scale = availWidth / naturalW
          sec.style.transformOrigin = 'top center'
          sec.style.transform = `scale(${scale.toFixed(4)})`
          const naturalH = sec.offsetHeight
          const collapse = Math.max(0, naturalH * (1 - scale))
          sec.style.marginBottom = `${Math.round(18 - collapse)}px`
        }
      })
    }

    renderDocxSectionBadges()
    fitDocxScale()
    const ro = new ResizeObserver(() => fitDocxScale())
    ro.observe(viewport)

    const actionsEl = ctx.toolbarActionsEl
    actionsEl.replaceChildren()

    const dlWord = makeToolbarLink({
      id: 'btn-canvas-download-docx',
      label: '下载 Word',
      href: ctx.getDocxExportUrl(ctx.file.id),
      iconPath: 'M10 4v8.5M6.5 9.5L10 13l3.5-3.5M4.5 15.5h11',
      title: '下载 Word (.docx) 原件',
      className: 'canvas-tool-btn is-primary-tool',
      download: true,
    })

    const printBtn = makeToolbarBtn({
      id: 'btn-canvas-print-docx',
      label: '打印 / PDF',
      iconPath: 'M6 7V3.5h8V7M5 13H3.5V8.5h13V13H15M6 11.5h8v5H6z',
      title: '打印文档',
    })
    printBtn.addEventListener('click', () => {
      triggerCleanDocumentPrint({
        title: ctx.file.filename.replace(/\.[^.]+$/, ''),
        versionLabel: ctx.currentVersionLabel,
        contentEl: bodyHost,
      })
    })
    actionsEl.append(dlWord, printBtn)

    function getDocxPageNumber(startNode, rootEl) {
      const el = startNode.nodeType === Node.ELEMENT_NODE ? startNode : startNode.parentElement
      const sec = el?.closest('section.ar-docx')
      if (!sec) return null
      const idx = Array.from(rootEl.querySelectorAll('section.ar-docx')).indexOf(sec)
      return idx >= 0 ? idx + 1 : null
    }

    const popoverCtrl = attachAnnotationPopover({
      viewportEl: viewport,
      getContentRoot: () => bodyHost,
      getSectionTitle: (startNode, rootEl) => {
        const heading = findNearestHeadingText(startNode, rootEl)
        if (heading) return heading
        const page = getDocxPageNumber(startNode, rootEl)
        return page ? `第 ${page} 页` : ''
      },
      getPageNumber: getDocxPageNumber,
      locatorKind: 'block',
      presets,
      canAnnotate: () => Boolean(ctx.project) && typeof ctx.createAnnotation === 'function',
      onAnnotate: async ({ preset, comment, selection }) => {
        const targetKind = isSharedReadOnly ? 'space_file' : 'file'
        const res = await ctx.createAnnotation({
          anchor: {
            targetKind,
            targetId: ctx.file.id,
            ...(ctx.currentVersionLabel ? { version: ctx.currentVersionLabel } : {}),
            locator: {
              kind: selection.page ? 'page_region' : 'block',
              exact: selection.exact,
              ...(selection.prefix ? { prefix: selection.prefix } : {}),
              ...(selection.suffix ? { suffix: selection.suffix } : {}),
              ...(selection.sectionTitle ? { sectionTitle: selection.sectionTitle } : {}),
              ...(selection.page ? { page: selection.page } : {}),
            },
          },
          presetId: preset.id,
          ...(comment ? { comment } : {}),
        })
        ctx.showToast?.(`已标记「${preset.label}」并同步给专属顾问`)
        return res
      },
      onQuote: ({ sectionTitle, selectedText }) => {
        ctx.quoteToChat({
          fileId: ctx.file.id,
          filename: ctx.file.filename,
          sectionTitle,
          selectedText,
        })
      },
      onError: (msg) => ctx.showToast?.(msg, 'warn'),
    })

    async function focusAnchor(anchor) {
      if (!anchor) return
      statusCardCtrl.hide()
      const loc = anchor.locator || {}
      const sections = Array.from(bodyHost.querySelectorAll('section.ar-docx'))
      let targetEl = null

      if (loc.exact) {
        const needle = normalizeSearchPhrase(loc.exact)
        const candidates = Array.from(bodyHost.querySelectorAll('p, li, td, th, h1, h2, h3, h4, span'))
        targetEl =
          candidates.find((el) => normalizeSearchPhrase(el.textContent).includes(needle)) || null
      }
      if (!targetEl && typeof loc.page === 'number' && sections[loc.page - 1]) {
        targetEl = sections[loc.page - 1]
      }
      if (!targetEl && loc.sectionTitle) {
        const secNeedle = normalizeSearchPhrase(loc.sectionTitle)
        targetEl =
          sections.find((sec) => normalizeSearchPhrase(sec.textContent).includes(secNeedle)) || null
      }
      if (targetEl) {
        targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
        pulseElementFocus(targetEl, 2000)
      }
    }

    return {
      focusAnchor,
      setAnnotations(nextList) {
        currentAnnotations = Array.isArray(nextList) ? [...nextList] : []
        renderDocxSectionBadges()
      },
      setCanvasActivity() {},
      destroy() {
        ro.disconnect()
        popoverCtrl.destroy()
        statusCardCtrl.destroy()
      },
    }
  },
}

// =========================================================================
// VIEWER C: Strictly Read-Only Native .pdf Preview (`pdfjs-dist`)
// =========================================================================

const pdfJsViewer = {
  id: 'pdfjs-preview',
  label: 'PDF 原件预览',
  priority: 90,
  match(file) {
    const ext = getFileExtension(file?.filename)
    const mime = String(file?.mimeType || '').toLowerCase()
    return ext === '.pdf' || mime === 'application/pdf'
  },
  async mount(container, ctx) {
    const [pdfjsLib, arrayBuffer] = await Promise.all([
      loadPdfJsBundle(),
      ctx.fetchFileBuffer(ctx.file.id),
    ])

    let destroyed = false
    let zoomFactor = 1.0
    const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer) })
    const pdfDoc = await loadingTask.promise
    if (destroyed) {
      await pdfDoc.destroy()
      return { destroy() {} }
    }

    const totalPages = pdfDoc.numPages

    const viewport = document.createElement('div')
    viewport.className = 'doc-paper-viewport is-pdf-viewport'

    const pagesWrap = document.createElement('div')
    pagesWrap.className = 'pdf-pages-stack'
    viewport.appendChild(pagesWrap)
    container.replaceChildren(viewport)

    const presets =
      Array.isArray(ctx.annotationPresets) && ctx.annotationPresets.length > 0
        ? ctx.annotationPresets
        : DEFAULT_ANNOTATION_PRESETS
    let currentAnnotations = Array.isArray(ctx.annotations) ? [...ctx.annotations] : []
    const isSharedReadOnly = isSharedSpaceScope(ctx.spaceScope)

    const statusCardCtrl = createAnnotationStatusCard(viewport, {
      presets,
      onJumpTimeline: (annotation) => ctx.onAnnotationClick?.(annotation),
      onDismiss:
        typeof ctx.updateAnnotation === 'function'
          ? async (annotation) => {
              await ctx.updateAnnotation(annotation.id, { status: 'dismissed' })
              ctx.showToast?.('已撤回该批注')
            }
          : null,
    })

    const actionsEl = ctx.toolbarActionsEl
    actionsEl.replaceChildren()

    const pageCounter = document.createElement('span')
    pageCounter.className = 'canvas-pdf-counter mono'
    pageCounter.textContent = `1 / ${totalPages} 页`

    const zoomGroup = document.createElement('div')
    zoomGroup.className = 'canvas-zoom-group'
    const zoomOutBtn = makeToolbarBtn({ label: '−', title: '缩小', className: 'canvas-zoom-btn' })
    const zoomLabel = document.createElement('span')
    zoomLabel.className = 'canvas-zoom-label mono'
    zoomLabel.textContent = '100%'
    const zoomInBtn = makeToolbarBtn({ label: '+', title: '放大', className: 'canvas-zoom-btn' })
    zoomGroup.append(zoomOutBtn, zoomLabel, zoomInBtn)

    const dlPdf = makeToolbarLink({
      id: 'btn-canvas-download-pdf',
      label: '下载 PDF',
      href: ctx.getDownloadUrl(ctx.file.id),
      iconPath: 'M10 4v8.5M6.5 9.5L10 13l3.5-3.5M4.5 15.5h11',
      title: '下载 PDF 原件',
      className: 'canvas-tool-btn is-primary-tool',
      download: true,
    })

    actionsEl.append(pageCounter, zoomGroup, dlPdf)

    function renderPdfPageBadges() {
      pagesWrap.querySelectorAll('.readonly-marker-strip').forEach((n) => n.remove())
      const frames = Array.from(pagesWrap.querySelectorAll('[data-pdf-page]'))
      if (frames.length === 0) return

      const visibleAnns = currentAnnotations.filter((a) => a.status !== 'dismissed')
      if (visibleAnns.length === 0) return

      const byPage = new Map()
      for (const ann of visibleAnns) {
        const loc = ann.anchor?.locator || {}
        let page = typeof loc.page === 'number' && loc.page >= 1 ? loc.page : null
        if (!page && loc.sectionTitle) {
          const m = String(loc.sectionTitle).match(/第\s*(\d+)\s*页/)
          if (m) page = Number(m[1])
        }
        if (!page && loc.exact) {
          const needle = normalizeSearchPhrase(loc.exact)
          const matchedFrame = frames.find((f) =>
            normalizeSearchPhrase(f.querySelector('.pdf-text-layer')?.textContent).includes(needle),
          )
          if (matchedFrame) page = Number(matchedFrame.dataset.pdfPage)
        }
        if (!page) page = 1
        if (!byPage.has(page)) byPage.set(page, [])
        byPage.get(page).push(ann)
      }

      for (const [pageNum, list] of byPage.entries()) {
        const frame = pagesWrap.querySelector(`[data-pdf-page="${pageNum}"]`)
        if (!frame) continue
        const strip = document.createElement('div')
        strip.className = 'readonly-marker-strip is-pdf-strip'
        for (const ann of list) {
          const tone = resolvePresetTone(ann.presetId, presets)
          const badge = document.createElement('button')
          badge.type = 'button'
          const status = ann.status || 'open'
          badge.className = `annotation-inline-pin tone-${tone} status-${status}`
          badge.dataset.annotationId = ann.id
          badge.dataset.annotationStatus = status
          const snippet = ann.anchor?.locator?.exact
            ? ann.anchor.locator.exact.slice(0, 14)
            : ''
          const baseLbl = status === 'resolved' ? '✓ 已解决' : ann.presetLabel
          badge.textContent = snippet ? `${baseLbl} · ${snippet}` : baseLbl
          badge.title = `${ann.presetLabel}${ann.comment ? `：${ann.comment}` : ''}`
          badge.addEventListener('click', (e) => {
            e.preventDefault()
            e.stopPropagation()
            statusCardCtrl.show(ann, badge)
            if (typeof window !== 'undefined' && window.innerWidth >= 1024) {
              ctx.onAnnotationClick?.(ann)
            }
          })
          strip.appendChild(badge)
        }
        frame.appendChild(strip)
      }
    }

    let renderPass = 0

    async function renderAllPages() {
      const currentPass = ++renderPass
      pagesWrap.replaceChildren()
      zoomLabel.textContent = `${Math.round(zoomFactor * 100)}%`

      const availWidth = Math.max(280, viewport.clientWidth - 48)
      const dpr = Math.min(window.devicePixelRatio || 1, 2)

      for (let pageNum = 1; pageNum <= totalPages; pageNum += 1) {
        if (destroyed || currentPass !== renderPass) return
        const page = await pdfDoc.getPage(pageNum)
        const baseViewport = page.getViewport({ scale: 1 })
        const fitScale = Math.min(1.5, availWidth / baseViewport.width)
        const cssScale = Math.max(0.5, fitScale * zoomFactor)
        const displayViewport = page.getViewport({ scale: cssScale })

        const pageFrame = document.createElement('div')
        pageFrame.className = 'pdf-page-frame'
        pageFrame.dataset.pdfPage = String(pageNum)
        pageFrame.style.width = `${Math.floor(displayViewport.width)}px`
        pageFrame.style.height = `${Math.floor(displayViewport.height)}px`
        pageFrame.style.setProperty('--scale-factor', String(cssScale))
        pageFrame.style.setProperty('--total-scale-factor', String(cssScale))

        const canvas = document.createElement('canvas')
        canvas.className = 'pdf-page-canvas'
        canvas.width = Math.floor(displayViewport.width * dpr)
        canvas.height = Math.floor(displayViewport.height * dpr)
        canvas.style.width = `${Math.floor(displayViewport.width)}px`
        canvas.style.height = `${Math.floor(displayViewport.height)}px`

        const textLayerDiv = document.createElement('div')
        textLayerDiv.className = 'pdf-text-layer textLayer'
        textLayerDiv.style.setProperty('--scale-factor', String(cssScale))
        textLayerDiv.style.setProperty('--total-scale-factor', String(cssScale))

        pageFrame.append(canvas, textLayerDiv)
        pagesWrap.appendChild(pageFrame)

        const renderCtx = canvas.getContext('2d')
        await page.render({
          canvasContext: renderCtx,
          viewport: displayViewport,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
        }).promise

        if (destroyed || currentPass !== renderPass) return

        try {
          const textContent = await page.getTextContent()
          if (typeof pdfjsLib.TextLayer === 'function') {
            const textLayer = new pdfjsLib.TextLayer({
              textContentSource: textContent,
              container: textLayerDiv,
              viewport: displayViewport,
            })
            await textLayer.render()
          }
        } catch {
          // If text layer extraction fails on scanned image PDF, canvas still renders crisply
        }
      }

      renderPdfPageBadges()
    }

    await renderAllPages()

    zoomOutBtn.addEventListener('click', () => {
      zoomFactor = Math.max(0.6, Math.round((zoomFactor - 0.15) * 100) / 100)
      void renderAllPages()
    })

    zoomInBtn.addEventListener('click', () => {
      zoomFactor = Math.min(2.0, Math.round((zoomFactor + 0.15) * 100) / 100)
      void renderAllPages()
    })

    const onScroll = () => {
      const vpTop = viewport.getBoundingClientRect().top
      const frames = pagesWrap.querySelectorAll('.pdf-page-frame')
      let current = 1
      for (const frame of frames) {
        const rect = frame.getBoundingClientRect()
        if (rect.top - vpTop <= 140) {
          current = Number(frame.dataset.pdfPage) || 1
        }
      }
      pageCounter.textContent = `${current} / ${totalPages} 页`
    }
    viewport.addEventListener('scroll', onScroll, { passive: true })

    function getPdfPageNumber(startNode) {
      const el = startNode.nodeType === Node.ELEMENT_NODE ? startNode : startNode.parentElement
      const frame = el?.closest('[data-pdf-page]')
      return frame ? Number(frame.dataset.pdfPage) || null : null
    }

    const popoverCtrl = attachAnnotationPopover({
      viewportEl: viewport,
      getContentRoot: () => pagesWrap,
      getSectionTitle: (startNode) => {
        const page = getPdfPageNumber(startNode)
        return page ? `第 ${page} 页` : ''
      },
      getPageNumber: getPdfPageNumber,
      locatorKind: 'page_region',
      presets,
      canAnnotate: () => Boolean(ctx.project) && typeof ctx.createAnnotation === 'function',
      onAnnotate: async ({ preset, comment, selection }) => {
        const targetKind = isSharedReadOnly ? 'space_file' : 'file'
        const res = await ctx.createAnnotation({
          anchor: {
            targetKind,
            targetId: ctx.file.id,
            ...(ctx.currentVersionLabel ? { version: ctx.currentVersionLabel } : {}),
            locator: {
              kind: 'page_region',
              exact: selection.exact,
              ...(selection.prefix ? { prefix: selection.prefix } : {}),
              ...(selection.suffix ? { suffix: selection.suffix } : {}),
              ...(selection.sectionTitle ? { sectionTitle: selection.sectionTitle } : {}),
              ...(selection.page ? { page: selection.page } : {}),
            },
          },
          presetId: preset.id,
          ...(comment ? { comment } : {}),
        })
        ctx.showToast?.(`已标记「${preset.label}」并同步给专属顾问`)
        return res
      },
      onQuote: ({ sectionTitle, selectedText }) => {
        ctx.quoteToChat({
          fileId: ctx.file.id,
          filename: ctx.file.filename,
          sectionTitle,
          selectedText,
        })
      },
      onError: (msg) => ctx.showToast?.(msg, 'warn'),
    })

    async function focusAnchor(anchor) {
      if (!anchor) return
      statusCardCtrl.hide()
      const loc = anchor.locator || {}
      let page = typeof loc.page === 'number' && loc.page >= 1 ? loc.page : null
      if (!page && loc.sectionTitle) {
        const m = String(loc.sectionTitle).match(/第\s*(\d+)\s*页/)
        if (m) page = Number(m[1])
      }
      let targetFrame = page ? pagesWrap.querySelector(`[data-pdf-page="${page}"]`) : null
      if (!targetFrame && loc.exact) {
        const needle = normalizeSearchPhrase(loc.exact)
        targetFrame =
          Array.from(pagesWrap.querySelectorAll('[data-pdf-page]')).find((f) =>
            normalizeSearchPhrase(f.querySelector('.pdf-text-layer')?.textContent).includes(needle),
          ) || null
      }
      if (targetFrame) {
        targetFrame.scrollIntoView({ behavior: 'smooth', block: 'center' })
        pulseElementFocus(targetFrame, 2000)
      }
    }

    return {
      focusAnchor,
      setAnnotations(nextList) {
        currentAnnotations = Array.isArray(nextList) ? [...nextList] : []
        renderPdfPageBadges()
      },
      setCanvasActivity() {},
      destroy() {
        destroyed = true
        renderPass += 1
        viewport.removeEventListener('scroll', onScroll)
        popoverCtrl.destroy()
        statusCardCtrl.destroy()
        try {
          void pdfDoc.destroy()
        } catch {
          // ignore
        }
      },
    }
  },
}

export function registerDocumentViewers(registerFn) {
  registerFn(tiptapMarkdownViewer)
  registerFn(docxPreviewViewer)
  registerFn(pdfJsViewer)
  registerFn(imagePreviewViewer)
  registerFn(textDataPreviewViewer)
}
