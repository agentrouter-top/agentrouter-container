// Shared DOM, toolbar, heading/TOC lookup, scroll, selection & print helpers for Document Canvas Viewers.

export function normalizeSearchPhrase(val) {
  return String(val || '').replace(/\s+/g, ' ').trim()
}

export function makeToolbarBtn({ id, label, iconPath, title, className = 'canvas-tool-btn', active = false }) {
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

export function makeToolbarLink({ id, label, href, iconPath, title, className = 'canvas-tool-btn', download = false }) {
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

export function scrollViewportToElement(viewportEl, targetEl, { offsetTop = 24, block = 'start', behavior = 'smooth' } = {}) {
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

export function findNearestHeadingText(startNode, rootEl) {
  if (!startNode || !rootEl) return ''
  const el = startNode.nodeType === Node.ELEMENT_NODE ? startNode : startNode.parentElement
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

export function extractSelectionAffixes(range, rootEl, maxChars = 40) {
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

export function triggerCleanDocumentPrint({ title, versionLabel, contentEl }) {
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

export function pulseElementFocus(el, durationMs = 2000) {
  if (!el || !el.isConnected) return
  el.classList.remove('is-anchor-focus')
  void el.offsetWidth
  el.classList.add('is-anchor-focus')
  setTimeout(() => {
    el.classList.remove('is-anchor-focus')
  }, durationMs)
}

export function createDocPaperShell({ initialRawText, countCharsFn, placeholderRegex, isRealPlaceholder }) {
  const layout = document.createElement('div')
  layout.className = 'doc-canvas-layout'

  const viewport = document.createElement('div')
  viewport.className = 'doc-paper-viewport'

  const paper = document.createElement('article')
  paper.className = 'doc-paper-sheet'

  const paperHeader = document.createElement('header')
  paperHeader.className = 'doc-paper-header is-meta-only'
  const paperMeta = document.createElement('div')
  paperMeta.className = 'doc-paper-meta'
  function updatePaperMeta(mdText) {
    const charCount = countCharsFn(mdText)
    const placeholders = (String(mdText || '').match(placeholderRegex) || []).filter(
      isRealPlaceholder,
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
  updatePaperMeta(initialRawText)
  paperHeader.appendChild(paperMeta)

  const editorHost = document.createElement('div')
  editorHost.className = 'doc-tiptap-host'

  paper.append(paperHeader, editorHost)
  viewport.appendChild(paper)

  const diffHost = document.createElement('div')
  diffHost.className = 'doc-diff-host hidden'
  viewport.appendChild(diffHost)

  return { layout, viewport, paper, editorHost, diffHost, updatePaperMeta }
}
