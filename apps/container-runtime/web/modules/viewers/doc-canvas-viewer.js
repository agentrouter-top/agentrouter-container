// Pluggable Document Canvas Viewers (Option A — Mature Self-Hosted Open-Source Components):
//   1. Tiptap Rich Document Canvas (.md / .markdown / .txt) with collapsible TOC, floating
//      selection-to-chat quote popover, version diff view, real Word (.docx) export & Print/PDF.
//   2. Native .docx Preview powered by self-hosted `docx-preview` + `jszip`.
//   3. Native .pdf Preview powered by self-hosted `pdfjs-dist` with high-DPI canvas + selectable TextLayer.
// All vendor bundles are lazy-loaded dynamically on first use — zero initial page-load overhead & zero CDN.

import { getFileExtension } from '../workspace-canvas.js'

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

// Strict DOM sanitizer before mounting Markdown HTML into Tiptap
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
      } else if ((name === 'href' || name === 'src') && (val.startsWith('javascript:') || val.startsWith('data:text/html'))) {
        el.removeAttribute(attr.name)
      }
    }
  }
  return doc.body.innerHTML
}

function findNearestHeadingText(startNode, rootEl) {
  if (!startNode || !rootEl) return ''
  let el = startNode.nodeType === Node.ELEMENT_NODE ? startNode : startNode.parentElement
  if (!el || !rootEl.contains(el)) return ''

  const headingSelector = 'h1, h2, h3, h4'
  const directHeading = el.closest(headingSelector)
  if (directHeading && rootEl.contains(directHeading)) {
    return (directHeading.textContent || '').trim()
  }

  // Collect headings in document order and find the last one preceding startNode
  const headings = Array.from(rootEl.querySelectorAll(headingSelector))
  let nearest = ''
  for (const h of headings) {
    const pos = h.compareDocumentPosition(startNode)
    if (pos & Node.DOCUMENT_POSITION_FOLLOWING) {
      nearest = (h.textContent || '').trim()
    } else if (pos & Node.DOCUMENT_POSITION_CONTAINS) {
      nearest = (h.textContent || '').trim()
      break
    } else {
      break
    }
  }
  return nearest
}

// Shared Floating Selection Popover: `✦ 引用这段让 AI 改`
function attachSelectionQuotePopover({ viewportEl, getContentRoot, getSectionTitle, onQuote }) {
  const popover = document.createElement('button')
  popover.type = 'button'
  popover.className = 'doc-quote-popover hidden'
  popover.id = 'doc-quote-popover'
  popover.innerHTML = '<span class="doc-quote-spark" aria-hidden="true">✦</span><span>引用这段让 AI 改</span>'
  viewportEl.appendChild(popover)

  let pendingSelection = null
  let timer = null

  function hidePopover() {
    pendingSelection = null
    popover.classList.add('hidden')
  }

  function updatePopover() {
    const rootEl = typeof getContentRoot === 'function' ? getContentRoot() : null
    if (!rootEl || !rootEl.isConnected) {
      hidePopover()
      return
    }
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      hidePopover()
      return
    }
    const anchorIn = rootEl.contains(sel.anchorNode)
    const focusIn = rootEl.contains(sel.focusNode)
    if (!anchorIn || !focusIn) {
      hidePopover()
      return
    }

    const rawText = sel.toString().replace(/\s+/g, ' ').trim()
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
    // Selection scrolled fully out of the visible viewport: hide (re-shown on scroll back)
    if (rect.bottom < vpRect.top || rect.top > vpRect.bottom) {
      popover.classList.add('hidden')
      return
    }
    const sectionTitle =
      typeof getSectionTitle === 'function'
        ? getSectionTitle(range.startContainer, rootEl)
        : findNearestHeadingText(range.startContainer, rootEl)

    pendingSelection = {
      selectedText: rawText.length > 600 ? `${rawText.slice(0, 600)}…` : rawText,
      sectionTitle: sectionTitle || '',
    }

    const wasHidden = popover.classList.contains('hidden')
    popover.classList.remove('hidden')
    const popWidth = popover.offsetWidth || 176
    const popHeight = popover.offsetHeight || 38
    const GAP = 12
    const EDGE = 8

    // Anchor to the first visible line (top placement) or last line (bottom placement) so the
    // pill hugs where the selection starts/ends instead of the full multi-line bounding box.
    const lineRects = Array.from(range.getClientRects()).filter((r) => r.width > 1 && r.height > 1)
    const firstLine = lineRects.find((r) => r.bottom >= vpRect.top + EDGE) || lineRects[0] || rect
    const lastLine = lineRects.length ? lineRects[lineRects.length - 1] : rect

    const toRelX = (clientX) => clientX - vpRect.left + viewportEl.scrollLeft
    const toRelY = (clientY) => clientY - vpRect.top + viewportEl.scrollTop
    const visibleTop = viewportEl.scrollTop + EDGE
    const visibleBottom = viewportEl.scrollTop + viewportEl.clientHeight - EDGE

    // Prefer sitting cleanly ABOVE the selection; fall back below only when there is no room.
    const topCandidate = toRelY(firstLine.top) - popHeight - GAP
    const bottomCandidate = toRelY(lastLine.bottom) + GAP
    let placement = 'top'
    let top = topCandidate
    if (topCandidate < visibleTop) {
      if (bottomCandidate + popHeight <= visibleBottom) {
        placement = 'bottom'
        top = bottomCandidate
      } else {
        // Selection fills the whole viewport: pin just inside the top edge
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
      // Replay entrance motion in the new direction
      popover.style.animation = 'none'
      void popover.offsetWidth
      popover.style.animation = ''
    }
    popover.dataset.placement = placement
    popover.style.setProperty('--caret-x', `${Math.round(caretX)}px`)
    popover.style.left = `${Math.round(left)}px`
    popover.style.top = `${Math.round(top)}px`
  }

  function scheduleUpdate() {
    if (timer) clearTimeout(timer)
    timer = setTimeout(updatePopover, 30)
  }

  popover.addEventListener('mousedown', (e) => {
    // Keep text selection alive until click triggers
    e.preventDefault()
  })

  popover.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    if (!pendingSelection) return
    const payload = { ...pendingSelection }
    try {
      window.getSelection()?.removeAllRanges()
    } catch {
      // ignore
    }
    hidePopover()
    onQuote?.(payload)
  })

  const onDocMouseUp = () => scheduleUpdate()
  const onDocKeyUp = () => scheduleUpdate()
  const onSelectionChange = () => scheduleUpdate()
  const onViewportScroll = () => {
    // Re-evaluate whenever a live selection exists (it may scroll into / out of view)
    const liveSel = window.getSelection()
    if ((liveSel && !liveSel.isCollapsed) || !popover.classList.contains('hidden')) {
      scheduleUpdate()
    }
  }

  document.addEventListener('mouseup', onDocMouseUp)
  document.addEventListener('keyup', onDocKeyUp)
  document.addEventListener('selectionchange', onSelectionChange)
  viewportEl.addEventListener('scroll', onViewportScroll, { passive: true })

  return {
    hide: hidePopover,
    destroy() {
      if (timer) clearTimeout(timer)
      document.removeEventListener('mouseup', onDocMouseUp)
      document.removeEventListener('keyup', onDocKeyUp)
      document.removeEventListener('selectionchange', onSelectionChange)
      viewportEl.removeEventListener('scroll', onViewportScroll)
      popover.remove()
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
  bodyClone.querySelectorAll('.doc-quote-popover').forEach((n) => n.remove())
  printRoot.append(header, bodyClone)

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

function renderVersionDiffSurface({ olderText, newerText, olderLabel, newerLabel, diffLines, diffWords, onExitDiff }) {
  const changes = diffLines(olderText, newerText)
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
  exitBtn.textContent = '返回文档视图'
  exitBtn.addEventListener('click', () => onExitDiff?.())

  header.append(headLeft, exitBtn)
  wrap.appendChild(header)

  const body = document.createElement('div')
  body.className = 'doc-diff-body'

  for (let i = 0; i < changes.length; i += 1) {
    const part = changes[i]
    const next = changes[i + 1]

    // Pair adjacent removed + added blocks to highlight inline word-level modifications
    if (part.removed && next && next.added) {
      const oldLines = part.value.replace(/\n$/, '').split('\n')
      const newLines = next.value.replace(/\n$/, '').split('\n')
      const paired = oldLines.length === 1 && newLines.length === 1

      if (paired) {
        const { delFrag, addFrag } = buildInlineWordDiffFragment(oldLines[0], newLines[0], diffWords)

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
      if (!line && !part.added && !part.removed) {
        const spacer = document.createElement('div')
        spacer.className = 'diff-spacer'
        body.appendChild(spacer)
        continue
      }
      const row = document.createElement('div')
      row.className = `diff-line${part.added ? ' is-added' : part.removed ? ' is-removed' : ' is-context'}`

      const gutter = document.createElement('span')
      gutter.className = 'diff-gutter'
      gutter.textContent = part.added ? '+' : part.removed ? '−' : '·'

      const content = document.createElement('span')
      content.className = 'diff-text'
      const headingMatch = line.match(/^(#{1,6})\s+(.*)$/)
      if (headingMatch) row.classList.add('is-heading')
      if (part.removed) {
        const del = document.createElement('del')
        del.textContent = line
        content.appendChild(del)
      } else if (headingMatch) {
        const mark = document.createElement('span')
        mark.className = 'diff-md-mark'
        mark.textContent = headingMatch[1]
        content.append(mark, document.createTextNode(headingMatch[2]))
      } else {
        content.textContent = line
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
    const [bundle, rawText] = await Promise.all([
      loadTiptapBundle(),
      ctx.fetchFileText(ctx.file.id),
    ])

    const {
      Editor,
      Extension,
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
    const isPlainText = getFileExtension(ctx.file.filename) === '.txt' && !/^#\s+/m.test(rawText)
    const parsedHtml = isPlainText
      ? rawText
          .split(/\r?\n\r?\n+/)
          .map((para) => `<p>${para.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r?\n/g, '<br />')}</p>`)
          .join('')
      : marked.parse(rawText, { gfm: true, breaks: false })
    const safeHtml = sanitizeHtml(parsedHtml)

    const PLACEHOLDER_REGEX = /\[(?:待替换|待确认)[：:][^\]\n]{1,120}\]/g
    const isRealPlaceholderToken = (token) => {
      const inner = token.replace(/^\[(?:待替换|待确认)[：:]/, '').replace(/\]$/, '').trim()
      return inner.length > 0 && !/^[.…]+$/.test(inner)
    }
    const initialPlaceholderCount = (rawText.match(PLACEHOLDER_REGEX) || []).filter(
      isRealPlaceholderToken,
    ).length

    // Native ProseMirror decoration plugin: highlights real `[待替换：...]` & `[待确认：...]` tokens
    // across paragraphs, headings, lists, and table cells (skipping explanatory code spans & `...` legends).
    const placeholderExtensions = []
    let placeholderKey = null
    if (Extension && Plugin && PluginKey && Decoration && DecorationSet) {
      placeholderKey = new PluginKey('arPlaceholderHighlight')
      const buildDecorations = (doc, selectedKey = null) => {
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

      const PlaceholderHighlight = Extension.create({
        name: 'arPlaceholderHighlight',
        addProseMirrorPlugins() {
          return [
            new Plugin({
              key: placeholderKey,
              state: {
                init(_, { doc }) {
                  return { selectedKey: null, deco: buildDecorations(doc, null) }
                },
                apply(tr, prev) {
                  const meta = tr.getMeta(placeholderKey)
                  const nextKey = meta && 'selectedKey' in meta ? meta.selectedKey : prev.selectedKey
                  if (tr.docChanged || nextKey !== prev.selectedKey) {
                    return { selectedKey: nextKey, deco: buildDecorations(tr.doc, nextKey) }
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
      })
      placeholderExtensions.push(PlaceholderHighlight)
    }

    // Layout: collapsible TOC rail + porcelain paper viewport
    const layout = document.createElement('div')
    layout.className = 'doc-canvas-layout'

    const tocRail = document.createElement('aside')
    tocRail.className = 'doc-toc-rail'
    tocRail.setAttribute('aria-label', '章节目录')
    const tocHead = document.createElement('div')
    tocHead.className = 'doc-toc-head'
    tocHead.textContent = '章节目录'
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
    const charCount = countChars(rawText)
    paperMeta.textContent = [
      ctx.currentVersionLabel ? `版本 ${ctx.currentVersionLabel}` : null,
      `约 ${charCount.toLocaleString('zh-CN')} 字`,
      initialPlaceholderCount > 0
        ? `含 ${initialPlaceholderCount} 处待替换项 · 点高亮槽位或划词即可改稿`
        : '划词即可引用修订',
    ]
      .filter(Boolean)
      .join(' · ')
    paperHeader.appendChild(paperMeta)

    const editorHost = document.createElement('div')
    editorHost.className = 'doc-tiptap-host'

    paper.append(paperHeader, editorHost)
    viewport.appendChild(paper)

    const diffHost = document.createElement('div')
    diffHost.className = 'doc-diff-host hidden'
    viewport.appendChild(diffHost)

    layout.append(tocRail, viewport)
    container.replaceChildren(layout)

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
        ...placeholderExtensions,
      ],
      content: safeHtml,
      editable: true,
    })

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
      const pill = e.target?.closest?.('.doc-placeholder-pill')
      if (!pill || !editorHost.contains(pill)) return
      // If user intentionally dragged a broader multi-word selection, let the selection popover handle it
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
    }

    const onEditorKeyDown = (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return
      const pill = e.target?.closest?.('.doc-placeholder-pill')
      if (!pill || !editorHost.contains(pill)) return
      e.preventDefault()
      e.stopPropagation()
      activatePlaceholderPill(pill)
    }

    editorHost.addEventListener('click', onEditorClick)
    editorHost.addEventListener('keydown', onEditorKeyDown)

    // Build interactive TOC from rendered headings
    let headingEntries = []
    function rebuildToc() {
      tocList.replaceChildren()
      const headings = Array.from(editorHost.querySelectorAll('h1, h2, h3'))
      headingEntries = headings.map((h, idx) => {
        const id = `doc-heading-${idx}`
        h.id = id
        const level = Number(h.tagName.slice(1)) || 2
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = `doc-toc-item level-${level}${idx === 0 ? ' is-active' : ''}`
        btn.textContent = (h.textContent || '').trim() || `第 ${idx + 1} 节`
        btn.title = btn.textContent
        btn.addEventListener('click', () => {
          h.scrollIntoView({ behavior: 'smooth', block: 'start' })
          setActiveTocIdx(idx)
        })
        tocList.appendChild(btn)
        return { el: h, btn, idx }
      })

      if (headingEntries.length === 0) {
        const empty = document.createElement('div')
        empty.className = 'doc-toc-empty'
        empty.textContent = '本文档无多级标题'
        tocList.appendChild(empty)
      }
    }

    function setActiveTocIdx(activeIdx) {
      for (const entry of headingEntries) {
        entry.btn.classList.toggle('is-active', entry.idx === activeIdx)
      }
    }

    let rafScroll = 0
    const onViewportScroll = () => {
      if (rafScroll || diffMode || headingEntries.length === 0) return
      rafScroll = requestAnimationFrame(() => {
        rafScroll = 0
        const vpTop = viewport.getBoundingClientRect().top
        let activeIdx = 0
        for (const entry of headingEntries) {
          const top = entry.el.getBoundingClientRect().top - vpTop
          if (top <= 96) {
            activeIdx = entry.idx
          } else {
            break
          }
        }
        setActiveTocIdx(activeIdx)
      })
    }
    viewport.addEventListener('scroll', onViewportScroll, { passive: true })

    rebuildToc()
    editor.on('update', () => rebuildToc())

    // Show TOC by default on desktop canvas (>= 1024px viewport) when >= 2 headings exist
    let tocOpen =
      headingEntries.length >= 2 &&
      (container.clientWidth >= 560 || (container.clientWidth === 0 && window.innerWidth >= 1024))
    const syncTocVisibility = () => {
      tocRail.classList.toggle('hidden', !tocOpen || diffMode)
      tocBtn.classList.toggle('is-active', tocOpen && !diffMode)
      layout.classList.toggle('has-toc-open', tocOpen && !diffMode)
    }

    // Toolbar contextual actions
    const actionsEl = ctx.toolbarActionsEl
    actionsEl.replaceChildren()

    const tocBtn = makeToolbarBtn({
      id: 'btn-canvas-toc',
      label: '目录',
      iconPath: 'M4 5.5h12M4 10h9M4 14.5h11',
      title: '展开或收起章节目录',
      active: tocOpen,
    })
    tocBtn.addEventListener('click', () => {
      if (diffMode) setDiffMode(false)
      tocOpen = !tocOpen
      syncTocVisibility()
    })
    actionsEl.appendChild(tocBtn)

    // Version Diff toggle (when another version exists)
    const compareTarget = ctx.previousVersionFile || ctx.nextVersionFile || null
    const compareIsOlder = Boolean(ctx.previousVersionFile)
    const compareLabel = ctx.previousVersionLabel || ctx.nextVersionLabel || '另一版本'
    let diffMode = false
    let diffBtn = null

    async function setDiffMode(nextMode) {
      if (!compareTarget) return
      diffMode = Boolean(nextMode)
      if (diffBtn) diffBtn.classList.toggle('is-active', diffMode)
      popoverCtrl.hide()

      if (!diffMode) {
        diffHost.classList.add('hidden')
        paper.classList.remove('hidden')
        syncTocVisibility()
        return
      }

      paper.classList.add('hidden')
      diffHost.classList.remove('hidden')
      diffHost.innerHTML = '<div class="canvas-loading-state"><span class="canvas-spinner"></span><span>正在计算版本差异…</span></div>'
      syncTocVisibility()

      try {
        const otherText = await ctx.fetchFileText(compareTarget.id)
        const olderText = compareIsOlder ? otherText : rawText
        const newerText = compareIsOlder ? rawText : otherText
        const olderLbl = compareIsOlder ? compareLabel : (ctx.currentVersionLabel || '当前版本')
        const newerLbl = compareIsOlder ? (ctx.currentVersionLabel || '当前版本') : compareLabel

        const diffNode = renderVersionDiffSurface({
          olderText,
          newerText,
          olderLabel: olderLbl,
          newerLabel: newerLbl,
          diffLines,
          diffWords,
          onExitDiff: () => setDiffMode(false),
        })
        diffHost.replaceChildren(diffNode)
      } catch (err) {
        diffHost.innerHTML = `<div class="canvas-fallback-card is-error"><p class="canvas-fallback-meta">无法加载对比版本：${err?.message || '请求失败'}</p></div>`
      }
    }

    if (compareTarget) {
      diffBtn = makeToolbarBtn({
        id: 'btn-canvas-diff',
        label: compareIsOlder ? '对比改动' : `对比 ${compareLabel}`,
        iconPath: 'M6 4.5v11M3.5 7L6 4.5 8.5 7M14 15.5v-11M11.5 13L14 15.5 16.5 13',
        title: `对比 ${compareLabel} 与当前版本改动`,
      })
      diffBtn.addEventListener('click', () => void setDiffMode(!diffMode))
      actionsEl.appendChild(diffBtn)
    }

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
    actionsEl.appendChild(exportWordLink)

    // Print / PDF
    const printBtn = makeToolbarBtn({
      id: 'btn-canvas-print',
      label: '打印 / PDF',
      iconPath: 'M6 7V3.5h8V7M5 13H3.5V8.5h13V13H15M6 11.5h8v5H6z',
      title: '打印或另存为 A4 PDF',
    })
    printBtn.addEventListener('click', () => {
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
      label: '原件',
      href: ctx.getDownloadUrl(ctx.file.id),
      iconPath: 'M10 4v8.5M6.5 9.5L10 13l3.5-3.5M4.5 15.5h11',
      title: '下载原始文件',
      download: true,
    })
    actionsEl.appendChild(downloadLink)

    // Floating selection quote popover (`✦ 引用这段让 AI 改`)
    const popoverCtrl = attachSelectionQuotePopover({
      viewportEl: viewport,
      getContentRoot: () => (diffMode ? diffHost : editorHost),
      getSectionTitle: (startNode, rootEl) => {
        if (diffMode) return `${ctx.currentVersionLabel || '最新版本'} 版本改动`
        return findNearestHeadingText(startNode, rootEl)
      },
      onQuote: ({ sectionTitle, selectedText }) => {
        ctx.quoteToChat({
          fileId: ctx.file.id,
          filename: ctx.file.filename,
          sectionTitle,
          selectedText,
        })
      },
    })

    syncTocVisibility()
    if (ctx.initialDiffMode && compareTarget) {
      void setDiffMode(true)
    }

    return {
      destroy() {
        if (rafScroll) cancelAnimationFrame(rafScroll)
        viewport.removeEventListener('scroll', onViewportScroll)
        editorHost.removeEventListener('click', onEditorClick)
        editorHost.removeEventListener('keydown', onEditorKeyDown)
        window.removeEventListener('ar:quote-cleared', onQuoteCleared)
        popoverCtrl.destroy()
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
// VIEWER B: Native .docx Preview (`docx-preview` + `jszip`)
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

    // Responsive fit-to-width scaling so A4 Word pages never cause horizontal overflow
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

    fitDocxScale()
    const ro = new ResizeObserver(() => fitDocxScale())
    ro.observe(viewport)

    // Toolbar actions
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

    // Floating selection-to-chat popover
    const popoverCtrl = attachSelectionQuotePopover({
      viewportEl: viewport,
      getContentRoot: () => bodyHost,
      getSectionTitle: (startNode, rootEl) => {
        const heading = findNearestHeadingText(startNode, rootEl)
        if (heading) return heading
        const sec = (startNode.nodeType === Node.ELEMENT_NODE ? startNode : startNode.parentElement)?.closest('section.ar-docx')
        if (sec) {
          const idx = Array.from(rootEl.querySelectorAll('section.ar-docx')).indexOf(sec)
          if (idx >= 0) return `第 ${idx + 1} 页`
        }
        return ''
      },
      onQuote: ({ sectionTitle, selectedText }) => {
        ctx.quoteToChat({
          fileId: ctx.file.id,
          filename: ctx.file.filename,
          sectionTitle,
          selectedText,
        })
      },
    })

    return {
      destroy() {
        ro.disconnect()
        popoverCtrl.destroy()
      },
    }
  },
}

// =========================================================================
// VIEWER C: Native .pdf Preview (`pdfjs-dist` with Canvas + TextLayer)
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

    // Toolbar controls: Page counter + Zoom + Download PDF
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

    const popoverCtrl = attachSelectionQuotePopover({
      viewportEl: viewport,
      getContentRoot: () => pagesWrap,
      getSectionTitle: (startNode) => {
        const el = startNode.nodeType === Node.ELEMENT_NODE ? startNode : startNode.parentElement
        const frame = el?.closest('[data-pdf-page]')
        return frame ? `第 ${frame.dataset.pdfPage} 页` : ''
      },
      onQuote: ({ sectionTitle, selectedText }) => {
        ctx.quoteToChat({
          fileId: ctx.file.id,
          filename: ctx.file.filename,
          sectionTitle,
          selectedText,
        })
      },
    })

    return {
      destroy() {
        destroyed = true
        renderPass += 1
        viewport.removeEventListener('scroll', onScroll)
        popoverCtrl.destroy()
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
}
