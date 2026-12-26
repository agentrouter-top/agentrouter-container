// Pure HTML-Like Linked Master Document Display Model & XSS-Safe DOM Renderer.
// Renders stitched modular Markdown with subtle module-source indicators from `sourceMap`,
// collapsible Section TOC, per-section "在对话中讨论此章节" context tagging, and 1-click Word compile.
// Strictly createElement + textContent ONLY (ZERO innerHTML).

import { appendGfmInlineTokens, lexGfmBlocks } from './markdown-gfm.js'

function makeEl(tag, className, text) {
  const el = document.createElement(tag)
  if (className) el.className = className
  if (text !== undefined && text !== null) el.textContent = String(text)
  return el
}

function makeSvgIcon(pathD, className = 'ui-icon') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 20 20')
  svg.setAttribute('aria-hidden', 'true')
  if (className) svg.setAttribute('class', className)
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', pathD)
  path.setAttribute('fill', 'none')
  path.setAttribute('stroke', 'currentColor')
  path.setAttribute('stroke-width', '1.6')
  path.setAttribute('stroke-linecap', 'round')
  path.setAttribute('stroke-linejoin', 'round')
  svg.appendChild(path)
  return svg
}

export function normalizeHeadingForMatch(value) {
  return String(value || '')
    .replace(/^#+\s*/, '')
    .replace(/^第[一二三四五六七八九十百千万0-9]+[章节部分篇条]\s*/i, '')
    .replace(/^[0-9]+(?:\.[0-9]+)*[\s.、）)]*/, '')
    .replace(/[\s·・:：\-—_]+/g, '')
    .trim()
    .toLowerCase()
}

/**
 * Resolve which module in `masterDoc.sourceMap` owns a given heading/section or line number.
 */
export function resolveMasterDocModuleForHeading({
  sourceMap = [],
  sectionTitle = '',
  lineNumber = null,
} = {}) {
  const list = Array.isArray(sourceMap) ? sourceMap.filter((m) => m && m.moduleId) : []
  if (list.length === 0) return null

  const cleanNeedle = normalizeHeadingForMatch(sectionTitle)
  if (cleanNeedle) {
    const exact = list.find((m) => normalizeHeadingForMatch(m.title) === cleanNeedle)
    if (exact) return exact
    const contains = list.find((m) => {
      const mt = normalizeHeadingForMatch(m.title)
      return mt && (mt.includes(cleanNeedle) || cleanNeedle.includes(mt))
    })
    if (contains) return contains
  }

  const line = Number(lineNumber)
  if (Number.isFinite(line) && line > 0) {
    const byLine = list.find(
      (m) => Number(m.startLine || 0) <= line && line <= Number(m.endLine || Infinity),
    )
    if (byLine) return byLine
  }

  return list.length === 1 ? list[0] : null
}

/**
 * Pure display model builder for `GET /api/container/v1/projects/:id/master-doc`.
 */
export function buildMasterDocDisplayModel(masterDoc) {
  if (!masterDoc || masterDoc.available !== true) {
    return {
      available: false,
      manifestPath: null,
      docId: null,
      title: '',
      version: '',
      markdown: '',
      sourceMap: [],
      sections: [],
      factsCount: 0,
      unresolvedRefs: [],
    }
  }

  const markdown = typeof masterDoc.markdown === 'string' ? masterDoc.markdown : ''
  const lines = markdown.split(/\r?\n/)
  const rawMap = Array.isArray(masterDoc.sourceMap) ? masterDoc.sourceMap : []
  const sourceMap = rawMap
    .filter((entry) => entry && typeof entry === 'object')
    .map((entry, idx) => ({
      moduleId: String(entry.moduleId || `mod_${idx + 1}`),
      path: String(entry.path || ''),
      title: String(entry.title || entry.moduleId || `模块 ${idx + 1}`),
      startLine: Math.max(1, Number(entry.startLine) || 1),
      endLine: Math.max(1, Number(entry.endLine) || lines.length),
      factsUsed: Array.isArray(entry.factsUsed) ? entry.factsUsed.map(String) : [],
    }))
    .sort((a, b) => a.startLine - b.startLine)

  const sections = []
  if (sourceMap.length > 0 && lines.length > 0) {
    let cursor = 1
    for (const entry of sourceMap) {
      const start = Math.max(1, Math.min(lines.length, entry.startLine))
      const end = Math.max(start, Math.min(lines.length, entry.endLine))
      if (start > cursor) {
        const preambleText = lines.slice(cursor - 1, start - 1).join('\n').trim()
        if (preambleText) {
          sections.push({
            moduleId: null,
            path: '',
            title: masterDoc.title || '文档概览',
            startLine: cursor,
            endLine: start - 1,
            factsUsed: [],
            markdown: preambleText,
            isPreamble: true,
          })
        }
      }
      const sliceText = lines.slice(start - 1, end).join('\n').trim()
      sections.push({
        moduleId: entry.moduleId,
        path: entry.path,
        title: entry.title,
        startLine: start,
        endLine: end,
        factsUsed: entry.factsUsed,
        markdown: sliceText,
        isPreamble: false,
      })
      cursor = Math.max(cursor, end + 1)
    }
    if (cursor <= lines.length) {
      const tailText = lines.slice(cursor - 1).join('\n').trim()
      if (tailText) {
        sections.push({
          moduleId: null,
          path: '',
          title: '附录与补充',
          startLine: cursor,
          endLine: lines.length,
          factsUsed: [],
          markdown: tailText,
          isPreamble: false,
        })
      }
    }
  } else if (markdown.trim()) {
    sections.push({
      moduleId: masterDoc.docId || 'master',
      path: masterDoc.manifestPath || '',
      title: String(masterDoc.title || '主文档总稿'),
      startLine: 1,
      endLine: lines.length,
      factsUsed: [],
      markdown: markdown.trim(),
      isPreamble: false,
    })
  }

  return {
    available: true,
    manifestPath: masterDoc.manifestPath ? String(masterDoc.manifestPath) : null,
    docId: masterDoc.docId ? String(masterDoc.docId) : null,
    title: String(masterDoc.title || '主文档总稿'),
    version: masterDoc.version ? String(masterDoc.version) : '',
    markdown,
    sourceMap,
    sections,
    factsCount: Math.max(0, Number(masterDoc.factsCount) || 0),
    unresolvedRefs: Array.isArray(masterDoc.unresolvedRefs)
      ? masterDoc.unresolvedRefs.map((r) => String(r))
      : [],
  }
}

/**
 * Strictly XSS-safe inline Markdown renderer powered by `marked` GFM Lexer (ZERO innerHTML).
 */
export function appendSafeInlineMarkdown(targetEl, text) {
  appendGfmInlineTokens(targetEl, text, { codeClass: 'master-doc-inline-code' })
}

/**
 * Strictly XSS-safe block Markdown-to-DOM renderer powered by `marked.lexer` (ZERO innerHTML).
 */
export function renderSafeMarkdownBlocks(containerEl, markdownText) {
  const blocks = lexGfmBlocks(markdownText, { preserveLines: true })

  for (const block of blocks) {
    if (block.type === 'code') {
      const pre = makeEl('pre', 'master-doc-code-block')
      pre.appendChild(makeEl('code', '', (block.lines || []).join('\n')))
      containerEl.appendChild(pre)
      continue
    }

    if (block.type === 'hr') {
      containerEl.appendChild(makeEl('hr', 'master-doc-hr'))
      continue
    }

    if (block.type === 'heading') {
      const level = Math.min(4, Math.max(1, block.level || 1))
      const h = makeEl(`h${level}`, `master-doc-h${level}`)
      appendSafeInlineMarkdown(h, block.text)
      containerEl.appendChild(h)
      continue
    }

    if (block.type === 'table') {
      const tableWrap = makeEl('div', 'master-doc-table-wrap')
      const table = makeEl('table', 'master-doc-table')
      const colCount = Math.max(
        block.headers.length,
        ...(block.rows || []).map((r) => r.length),
      )
      const thead = makeEl('thead')
      const headerTr = makeEl('tr')
      for (let c = 0; c < colCount; c += 1) {
        const th = makeEl('th')
        if (block.aligns?.[c] && block.aligns[c] !== 'left') th.style.textAlign = block.aligns[c]
        appendSafeInlineMarkdown(th, block.headers[c] ?? '')
        headerTr.appendChild(th)
      }
      thead.appendChild(headerTr)
      table.appendChild(thead)

      const tbody = makeEl('tbody')
      for (const row of block.rows || []) {
        const tr = makeEl('tr')
        for (let c = 0; c < colCount; c += 1) {
          const td = makeEl('td')
          if (block.aligns?.[c] && block.aligns[c] !== 'left') td.style.textAlign = block.aligns[c]
          appendSafeInlineMarkdown(td, row[c] ?? '')
          tr.appendChild(td)
        }
        tbody.appendChild(tr)
      }
      table.appendChild(tbody)
      tableWrap.appendChild(table)
      containerEl.appendChild(tableWrap)
      continue
    }

    if (block.type === 'blockquote') {
      const bq = makeEl('blockquote', 'master-doc-blockquote')
      const qLines = Array.isArray(block.lines) && block.lines.length > 0 ? block.lines : [block.text]
      for (const ql of qLines) {
        const p = makeEl('p')
        appendSafeInlineMarkdown(p, ql)
        bq.appendChild(p)
      }
      containerEl.appendChild(bq)
      continue
    }

    if (block.type === 'list') {
      const listEl = makeEl(block.ordered ? 'ol' : 'ul', block.ordered ? 'master-doc-list is-ordered' : 'master-doc-list')
      if (block.ordered && Number(block.start) > 1) listEl.setAttribute('start', String(block.start))
      ;(block.items || []).forEach((item, idx) => {
        const li = makeEl('li')
        const depth = Math.max(0, Number(block.depths?.[idx]) || 0)
        if (depth > 0) li.style.marginLeft = `${depth * 18}px`
        appendSafeInlineMarkdown(li, item)
        listEl.appendChild(li)
      })
      containerEl.appendChild(listEl)
      continue
    }

    if (block.type === 'paragraph') {
      const para = makeEl('p', 'master-doc-p')
      const pLines = Array.isArray(block.lines) && block.lines.length > 0 ? block.lines : [block.text]
      pLines.forEach((ln, idx) => {
        if (idx > 0) para.appendChild(document.createElement('br'))
        appendSafeInlineMarkdown(para, ln)
      })
      containerEl.appendChild(para)
    }
  }
}

/**
 * Mount HTML-Like Linked Master Document View into Canvas body host.
 */
export function mountLinkedMasterDocView(
  containerEl,
  {
    project = null,
    masterDoc = null,
    toolbarActionsEl = null,
    annotations = [],
    annotationPresets = [],
    onCompileDocx,
    onDiscussSection,
    onAnnotateSection,
    onShowToast,
  } = {},
) {
  const model = buildMasterDocDisplayModel(masterDoc)
  if (!containerEl || !model.available) {
    return { destroy() {} }
  }

  let tocOpen =
    model.sections.length >= 2 &&
    (typeof window === 'undefined' || window.innerWidth >= 1024)
  let compiling = false

  const layout = makeEl('div', `master-doc-layout${tocOpen ? ' has-toc-open' : ''}`)
  layout.id = 'master-doc-layout'
  layout.dataset.docId = model.docId || ''
  layout.dataset.projectId = project?.id || ''

  const tocRail = makeEl('aside', `master-doc-toc${tocOpen ? '' : ' hidden'}`)
  tocRail.id = 'master-doc-toc'
  tocRail.setAttribute('aria-label', '主文档章节目录')

  const tocHead = makeEl('div', 'master-doc-toc-head')
  tocHead.appendChild(makeEl('span', 'master-doc-toc-title', '主文档目录'))
  if (model.sourceMap.length > 0) {
    tocHead.appendChild(makeEl('span', 'master-doc-toc-count', `${model.sourceMap.length} 模块`))
  }
  tocRail.appendChild(tocHead)

  const tocNav = makeEl('nav', 'master-doc-toc-list')
  tocRail.appendChild(tocNav)

  const viewport = makeEl('div', 'master-doc-viewport')
  const paper = makeEl('article', 'master-doc-paper')
  paper.id = 'master-doc-paper'

  const docHeader = makeEl('header', 'master-doc-header')
  const titleEl = makeEl('h1', 'master-doc-title', model.title)
  const metaRow = makeEl('div', 'master-doc-meta-row')
  if (model.version) {
    metaRow.appendChild(makeEl('span', 'master-doc-meta-pill is-version', model.version))
  }
  if (model.sourceMap.length > 0) {
    metaRow.appendChild(makeEl('span', 'master-doc-meta-pill', `${model.sourceMap.length} 个关联模块`))
  }
  if (model.factsCount > 0) {
    metaRow.appendChild(makeEl('span', 'master-doc-meta-pill is-facts', `${model.factsCount} 项同步事实`))
  }
  if (model.unresolvedRefs.length > 0) {
    metaRow.appendChild(makeEl('span', 'master-doc-meta-pill is-warn', `${model.unresolvedRefs.length} 处待核引用`))
  }
  docHeader.append(titleEl, metaRow)
  paper.appendChild(docHeader)

  if (model.unresolvedRefs.length > 0) {
    const unresolvedBar = makeEl('div', 'master-doc-unresolved-bar')
    unresolvedBar.appendChild(
      makeEl('span', 'master-doc-unresolved-label', `待核实事实引用（${model.unresolvedRefs.length}）：`),
    )
    unresolvedBar.appendChild(makeEl('span', 'master-doc-unresolved-list', model.unresolvedRefs.join('、')))
    paper.appendChild(unresolvedBar)
  }

  const sectionElements = []
  const tocButtons = []
  const presetList =
    Array.isArray(annotationPresets) && annotationPresets.length > 0
      ? annotationPresets
      : [{ id: 'revise', label: '需修订', intent: 'revise', tone: 'accent' }]

  model.sections.forEach((sec, idx) => {
    const secEl = makeEl('section', 'master-doc-section')
    secEl.dataset.sectionIndex = String(idx)
    if (sec.moduleId) secEl.dataset.moduleId = sec.moduleId
    if (sec.path) secEl.dataset.modulePath = sec.path
    secEl.dataset.sectionTitle = sec.title

    const modBar = makeEl('div', 'master-doc-module-bar')
    const modInfo = makeEl('div', 'master-doc-module-info')
    const modDot = makeEl('span', 'master-doc-module-dot')
    modDot.setAttribute('aria-hidden', 'true')
    modInfo.append(modDot, makeEl('span', 'master-doc-module-name', sec.title))

    if (sec.moduleId) {
      modInfo.appendChild(makeEl('span', 'master-doc-module-id', sec.moduleId))
    }
    if (sec.path) {
      const cleanRelPath = sec.path.replace(/^(?:working|deliverables|inputs)\//i, '')
      const shortPath = cleanRelPath.split('/').pop() || cleanRelPath
      const pathTag = makeEl('span', 'master-doc-module-path', shortPath)
      pathTag.title = cleanRelPath
      modInfo.appendChild(pathTag)
    }
    if (sec.factsUsed.length > 0) {
      modInfo.appendChild(makeEl('span', 'master-doc-module-facts', `${sec.factsUsed.length} 项事实`))
    }

    const modActions = makeEl('div', 'master-doc-module-actions')
    if (typeof onAnnotateSection === 'function' && presetList[0]) {
      const quickMarkBtn = makeEl('button', 'master-doc-section-btn is-mark', '标记此节')
      quickMarkBtn.type = 'button'
      quickMarkBtn.dataset.moduleId = sec.moduleId || ''
      quickMarkBtn.dataset.sectionTitle = sec.title
      quickMarkBtn.addEventListener('click', () => {
        void onAnnotateSection({
          preset: presetList[0],
          moduleId: sec.moduleId || null,
          sectionTitle: sec.title,
          path: sec.path || '',
          exact: sec.title,
        })
      })
      modActions.appendChild(quickMarkBtn)
    }

    const discussBtn = makeEl('button', 'master-doc-section-btn is-discuss', '在对话中讨论此章节')
    discussBtn.type = 'button'
    discussBtn.dataset.moduleId = sec.moduleId || ''
    discussBtn.dataset.sectionTitle = sec.title
    discussBtn.addEventListener('click', () => {
      onDiscussSection?.({
        previewProjectId: project?.id || null,
        previewProjectTitle: project?.title || '',
        moduleId: sec.moduleId || null,
        sectionTitle: sec.title,
        path: sec.path || '',
        filename: model.title,
      })
    })
    modActions.appendChild(discussBtn)

    modBar.append(modInfo, modActions)
    secEl.appendChild(modBar)

    const bodyEl = makeEl('div', 'master-doc-section-body')
    renderSafeMarkdownBlocks(bodyEl, sec.markdown)
    secEl.appendChild(bodyEl)

    const annStrip = makeEl('div', 'master-doc-section-annotations hidden')
    secEl.appendChild(annStrip)

    paper.appendChild(secEl)
    sectionElements.push({ sec, secEl, annStrip })

    const tocBtn = makeEl('button', `master-doc-toc-item${idx === 0 ? ' is-active' : ''}`)
    tocBtn.type = 'button'
    tocBtn.dataset.sectionIndex = String(idx)
    if (sec.moduleId) tocBtn.dataset.moduleId = sec.moduleId
    tocBtn.title = sec.title
    tocBtn.appendChild(makeEl('span', 'master-doc-toc-item-label', sec.title))
    tocBtn.addEventListener('click', () => {
      for (const b of tocButtons) b.classList.toggle('is-active', b === tocBtn)
      secEl.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
    })
    tocButtons.push(tocBtn)
    tocNav.appendChild(tocBtn)
  })

  function renderSectionAnnotations(nextAnnotations = []) {
    const list = Array.isArray(nextAnnotations) ? nextAnnotations : []
    for (const { sec, annStrip } of sectionElements) {
      if (!annStrip) continue
      const secAnnotations = list.filter((ann) => {
        if (!ann || ann.status === 'dismissed') return false
        const annMod = ann.metadata?.moduleId || ann.anchor?.locator?.custom?.moduleId || ''
        const annSec = ann.anchor?.locator?.sectionTitle || ann.metadata?.sectionTitle || ''
        return (sec.moduleId && annMod === sec.moduleId) || (annSec && annSec === sec.title)
      })
      annStrip.replaceChildren()
      if (secAnnotations.length === 0) {
        annStrip.classList.add('hidden')
        continue
      }
      annStrip.classList.remove('hidden')
      for (const ann of secAnnotations) {
        annStrip.appendChild(
          makeEl(
            'span',
            `master-doc-ann-chip status-${ann.status || 'open'}`,
            `${ann.presetLabel || ann.presetId}${ann.comment ? `：${ann.comment}` : ''}`,
          ),
        )
      }
    }
  }

  renderSectionAnnotations(annotations)

  viewport.appendChild(paper)
  layout.append(tocRail, viewport)
  containerEl.replaceChildren(layout)

  if (toolbarActionsEl) {
    toolbarActionsEl.replaceChildren()

    const tocBtn = makeEl('button', `canvas-tool-btn${tocOpen ? ' is-active' : ''}`)
    tocBtn.type = 'button'
    tocBtn.id = 'btn-master-doc-toc'
    tocBtn.title = '展开或收起主文档章节目录'
    tocBtn.append(
      makeSvgIcon('M4 5.5h12M4 10h9M4 14.5h11', 'canvas-tool-icon'),
      makeEl('span', '', '目录'),
    )
    tocBtn.addEventListener('click', () => {
      tocOpen = !tocOpen
      tocRail.classList.toggle('hidden', !tocOpen)
      layout.classList.toggle('has-toc-open', tocOpen)
      tocBtn.classList.toggle('is-active', tocOpen)
    })
    toolbarActionsEl.appendChild(tocBtn)

    const compileBtn = makeEl('button', 'canvas-tool-btn is-primary-tool')
    compileBtn.type = 'button'
    compileBtn.id = 'btn-compile-master-docx'
    compileBtn.title = '将关联主文档编译并导出为标准 Word (.docx)'
    const compileLabel = makeEl('span', '', '编译导出 Word')
    compileBtn.append(
      makeSvgIcon(
        'M5 3h6.5L15 6.5V17H5zM11.5 3v3.5H15M7.5 11l1.2 3.2L10 11.4l1.3 2.8L12.5 11',
        'canvas-tool-icon',
      ),
      compileLabel,
    )
    compileBtn.addEventListener('click', async () => {
      if (compiling || typeof onCompileDocx !== 'function') return
      compiling = true
      compileBtn.disabled = true
      compileLabel.textContent = '编译导出中…'
      try {
        await onCompileDocx({
          projectId: project?.id,
          manifestPath: model.manifestPath,
          title: model.title,
        })
      } catch (err) {
        onShowToast?.(err?.message || '编译导出 Word 失败，请重试', 'warn')
      } finally {
        compiling = false
        compileBtn.disabled = false
        compileLabel.textContent = '编译导出 Word'
      }
    })
    toolbarActionsEl.appendChild(compileBtn)
  }

  return {
    setAnnotations: renderSectionAnnotations,
    focusSection(sectionTitleOrModuleId) {
      const needle = String(sectionTitleOrModuleId || '').trim()
      if (!needle) return false
      const normNeedle = normalizeHeadingForMatch(needle)
      const hitIdx = sectionElements.findIndex(
        ({ sec }) =>
          sec.moduleId === needle ||
          sec.title === needle ||
          (normNeedle && normalizeHeadingForMatch(sec.title) === normNeedle),
      )
      if (hitIdx < 0) return false
      tocButtons.forEach((b, idx) => b.classList.toggle('is-active', idx === hitIdx))
      sectionElements[hitIdx].secEl.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
      return true
    },
    destroy() {},
  }
}
