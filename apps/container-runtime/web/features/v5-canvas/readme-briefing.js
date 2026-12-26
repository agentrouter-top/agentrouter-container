// Universal `README.md` Project Briefing (`项目简报`) Renderer for XuZhang V5.
// Loads real repo README.md via `getProjectReadme(projectId)` and builds 100% safe DOM nodes
// (ZERO innerHTML XSS, ZERO hardcoded bidding metrics or domain-specific KPI strips).

import { getProjectReadme } from '../../modules/api.js'
import {
  copyTextToClipboard,
  el,
  findBestMatchingFile,
  formatRelativeTimeZh,
  isSafeExternalUrl,
  isSafeRelativeRepoPath,
  normalizeRelPath,
} from './dom-utils.js'

const VERSION_CODE_RE = /^(v\d+(?:\.\d+){1,2})\b\s*(?:[-—–:：]\s*)?(.*)$/i
const INLINE_TOKEN_RE = /(\[[^\]\n]+\]\([^)\n]+\)|\*\*[^*\n]+\*\*|\*[^*\n]+\*|`[^`\n]+`)/g
const KNOWN_FILE_EXT_RE = /\.(?:docx?|pdf|xlsx?|csv|md|markdown|txt|json|png|jpe?g|webp|gif)$/i
const INDIGO_QUOTE_LEAD_RE = /^(?:资料来源|零参考件|说明|提示|备注|note|info|source)\s*[：:]/i

export function formatReadmeSubbarMeta(readme) {
  const ver = typeof readme?.version === 'string' && readme.version.trim()
    ? readme.version.trim()
    : 'v0.1'
  return `README.md · 自动维护 · ${ver}`
}

function formatReadmeSyncLabel(readme) {
  if (!readme) return '正在读取 README.md…'
  if (readme.source === 'generated' && !readme.updatedAt) {
    return '刚刚由 Agent 初始化'
  }
  if (!readme.updatedAt) return '自动维护中'
  const ts = Date.parse(String(readme.updatedAt))
  if (Number.isFinite(ts) && Math.abs(Date.now() - ts) < 60_000 && readme.source === 'generated') {
    return '刚刚由 Agent 初始化'
  }
  return `自动同步于 ${formatRelativeTimeZh(readme.updatedAt)}`
}

function splitTargetAndSection(rawHref) {
  const clean = String(rawHref || '').trim()
  const hashIdx = clean.indexOf('#')
  if (hashIdx < 0) return { targetPath: clean, section: null }
  const targetPath = clean.slice(0, hashIdx).trim()
  const rawHash = clean.slice(hashIdx + 1).trim()
  let section = rawHash
  try {
    section = decodeURIComponent(rawHash)
  } catch {
    section = rawHash
  }
  return { targetPath, section: section || null }
}

function resolveInternalRepoLink(rawHref, labelText, files = []) {
  const { targetPath, section } = splitTargetAndSection(rawHref)
  const cleanPath = targetPath.replace(/^\.\//, '')
  if (cleanPath && !isSafeRelativeRepoPath(cleanPath)) return null

  const matchedFile = findBestMatchingFile(files, {
    path: cleanPath || labelText,
    basename: cleanPath ? cleanPath.split('/').pop() : labelText,
  })
  const looksLikeRepoDoc =
    Boolean(matchedFile) ||
    KNOWN_FILE_EXT_RE.test(cleanPath) ||
    KNOWN_FILE_EXT_RE.test(labelText) ||
    Boolean(section && !cleanPath)

  if (!looksLikeRepoDoc && !cleanPath) return null
  return {
    file: matchedFile,
    fileId: matchedFile?.id || null,
    path: matchedFile?.path || normalizeRelPath(cleanPath) || null,
    basename: matchedFile?.filename || (cleanPath ? cleanPath.split('/').pop() : labelText),
    section,
    label: labelText,
  }
}

function appendInlineMarkdown(parent, text, { files = [], onOpenInternalLink = null } = {}) {
  const input = String(text || '')
  let lastIdx = 0
  INLINE_TOKEN_RE.lastIndex = 0
  let match

  while ((match = INLINE_TOKEN_RE.exec(input)) !== null) {
    if (match[0].length === 0) {
      INLINE_TOKEN_RE.lastIndex += 1
      continue
    }
    if (match.index > lastIdx) {
      parent.appendChild(document.createTextNode(input.slice(lastIdx, match.index)))
    }
    const token = match[0]
    if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
      parent.appendChild(el('strong', { text: token.slice(2, -2) }))
    } else if (token.startsWith('*') && token.endsWith('*') && token.length > 2) {
      parent.appendChild(el('em', { text: token.slice(1, -1) }))
    } else if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
      parent.appendChild(el('code', { className: 'v5-md-inline-code', text: token.slice(1, -1) }))
    } else if (token.startsWith('[')) {
      const mLink = token.match(/^\[([^\]\n]+)\]\(([^)\n]+)\)$/)
      if (mLink) {
        const label = mLink[1]
        const rawHref = mLink[2].trim()
        if (isSafeExternalUrl(rawHref)) {
          parent.appendChild(
            el('a', {
              className: 'v5-md-ext-link',
              href: rawHref,
              target: '_blank',
              rel: 'noopener noreferrer',
              text: label,
            }),
          )
        } else {
          const internal = resolveInternalRepoLink(rawHref, label, files)
          if (internal) {
            const btn = el('button', {
              type: 'button',
              className: 'v5-md-link',
              text: label,
              dataset: {
                repoLinkPath: internal.path || internal.basename || '',
                ...(internal.section ? { repoLinkSection: internal.section } : {}),
                ...(internal.fileId ? { repoLinkFileId: internal.fileId } : {}),
              },
              on: {
                click: () => onOpenInternalLink?.(internal),
              },
            })
            parent.appendChild(btn)
          } else {
            parent.appendChild(document.createTextNode(label))
          }
        }
      } else {
        parent.appendChild(document.createTextNode(token))
      }
    } else {
      parent.appendChild(document.createTextNode(token))
    }
    lastIdx = match.index + token.length
  }

  if (lastIdx < input.length) {
    parent.appendChild(document.createTextNode(input.slice(lastIdx)))
  }
}

function parseTableCells(line) {
  const trimmed = String(line || '').trim().replace(/^\|/, '').replace(/\|$/, '')
  const cells = []
  let cur = ''
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]
    if (ch === '\\' && trimmed[i + 1] === '|') {
      cur += '|'
      i += 1
    } else if (ch === '|') {
      cells.push(cur.trim())
      cur = ''
    } else {
      cur += ch
    }
  }
  cells.push(cur.trim())
  return cells
}

function isTableSeparatorLine(line) {
  const trimmed = String(line || '').trim()
  if (!trimmed.includes('-')) return false
  const cells = parseTableCells(trimmed)
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c))
}

function parseTableAlignments(line) {
  return parseTableCells(line).map((c) => {
    const left = c.startsWith(':')
    const right = c.endsWith(':')
    if (left && right) return 'center'
    if (right) return 'right'
    return 'left'
  })
}

const BACKTICK_FENCE_OPEN_RE = /^(`{3,})([^`\n]*)$/
const TILDE_FENCE_OPEN_RE = /^(~{3,})([^\n]*)$/
const ATX_HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*$/
const HR_LINE_RE = /^(?:---+|\*\*\*+|___+)$/
const UL_ITEM_RE = /^[-*•·]\s+/
const OL_ITEM_RE = /^\d+\.\s+/

function matchCodeFenceOpen(trimmed) {
  const m = trimmed.match(BACKTICK_FENCE_OPEN_RE) || trimmed.match(TILDE_FENCE_OPEN_RE)
  if (!m) return null
  const fenceChar = m[1][0]
  const fenceLen = m[1].length
  const info = String(m[2] || '').trim()
  const lang = info ? info.split(/\s+/)[0] : 'text'
  return { fenceChar, fenceLen, lang }
}

function isCodeFenceClose(trimmed, fenceChar, fenceLen) {
  if (!trimmed || trimmed[0] !== fenceChar) return false
  let count = 0
  while (count < trimmed.length && trimmed[count] === fenceChar) count += 1
  return count >= fenceLen && trimmed.slice(count).trim() === ''
}

function isMarkdownBlockStart(lines, idx) {
  const cur = String(lines[idx] || '').trim()
  if (!cur) return true
  if (cur.startsWith('<!--')) return true
  if (matchCodeFenceOpen(cur)) return true
  if (ATX_HEADING_RE.test(cur)) return true
  if (cur.startsWith('>')) return true
  if (UL_ITEM_RE.test(cur) || OL_ITEM_RE.test(cur)) return true
  if (HR_LINE_RE.test(cur)) return true
  if (cur.includes('|') && idx + 1 < lines.length && isTableSeparatorLine(lines[idx + 1])) return true
  return false
}

export function parseMarkdownBlocks(markdown) {
  const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n')
  const blocks = []
  let i = 0

  while (i < lines.length) {
    const prevI = i
    const line = lines[i]
    const trimmed = line.trim()

    if (!trimmed) {
      i += 1
      continue
    }

    // Ignore single-line or multi-line raw HTML comment markers like <!-- pagebreak --> or <!-- cover:start -->
    if (trimmed.startsWith('<!--')) {
      if (trimmed.includes('-->')) {
        i += 1
        continue
      }
      i += 1
      while (i < lines.length && !lines[i].includes('-->')) {
        i += 1
      }
      if (i < lines.length) i += 1
      continue
    }

    // Fenced code block (CommonMark-compliant backtick/tilde fences with arbitrary info strings)
    const fenceOpen = matchCodeFenceOpen(trimmed)
    if (fenceOpen) {
      const codeLines = []
      i += 1
      while (i < lines.length && !isCodeFenceClose(lines[i].trim(), fenceOpen.fenceChar, fenceOpen.fenceLen)) {
        codeLines.push(lines[i])
        i += 1
      }
      if (i < lines.length) i += 1
      blocks.push({ type: 'code', lang: fenceOpen.lang || 'text', lines: codeLines })
      continue
    }

    // Horizontal rule
    if (HR_LINE_RE.test(trimmed)) {
      blocks.push({ type: 'hr' })
      i += 1
      continue
    }

    // ATX Heading (supports H1–H6, rendered safely within H1–H4)
    const headMatch = trimmed.match(ATX_HEADING_RE)
    if (headMatch) {
      blocks.push({ type: 'heading', level: Math.min(4, headMatch[1].length), text: headMatch[2].trim() })
      i += 1
      continue
    }

    // GFM Table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
      const headers = parseTableCells(trimmed)
      const aligns = parseTableAlignments(lines[i + 1])
      const rows = []
      i += 2
      while (i < lines.length) {
        const rowLine = lines[i].trim()
        if (!rowLine || !rowLine.includes('|')) break
        rows.push(parseTableCells(rowLine))
        i += 1
      }
      blocks.push({ type: 'table', headers, aligns, rows })
      continue
    }

    // Blockquote (`> ...`)
    if (trimmed.startsWith('>')) {
      const qLines = []
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ''))
        i += 1
      }
      blocks.push({ type: 'blockquote', text: qLines.join(' ').trim() })
      continue
    }

    // Unordered or ordered list
    const isUl = UL_ITEM_RE.test(trimmed)
    const isOl = OL_ITEM_RE.test(trimmed)
    if (isUl || isOl) {
      const items = []
      while (i < lines.length) {
        const cur = lines[i].trim()
        const mItem = isUl ? cur.match(/^[-*•·]\s+(.*)$/) : cur.match(/^\d+\.\s+(.*)$/)
        if (!mItem) break
        items.push(mItem[1].trim())
        i += 1
      }
      blocks.push({ type: 'list', ordered: isOl, items })
      continue
    }

    // Paragraph (join consecutive plain text lines; strictly guaranteed to consume >= 1 line)
    const paraLines = []
    while (i < lines.length) {
      if (paraLines.length > 0 && isMarkdownBlockStart(lines, i)) {
        break
      }
      const cur = lines[i].trim()
      if (!cur) break
      paraLines.push(cur)
      i += 1
    }
    if (paraLines.length > 0) {
      blocks.push({ type: 'paragraph', text: paraLines.join(' ') })
    }

    // Hard progress invariant: impossible to ever hang on any malformed markdown input
    if (i === prevI) {
      blocks.push({ type: 'paragraph', text: trimmed })
      i += 1
    }
  }

  return blocks
}

export function renderUniversalMarkdown(
  hostEl,
  markdown,
  { files = [], onOpenInternalLink = null, onOpenVersions = null, onCopyCode = null } = {},
) {
  const frag = document.createDocumentFragment()
  const blocks = parseMarkdownBlocks(markdown)

  for (const block of blocks) {
    if (block.type === 'heading') {
      const tag = `h${Math.min(4, Math.max(1, block.level))}`
      const headingEl = el(tag, {
        className: `v5-md-h${block.level}`,
        dataset: { headingText: block.text },
      })
      appendInlineMarkdown(headingEl, block.text, { files, onOpenInternalLink })
      frag.appendChild(headingEl)
      continue
    }

    if (block.type === 'paragraph') {
      const pEl = el('p', { className: 'v5-md-p' })
      appendInlineMarkdown(pEl, block.text, { files, onOpenInternalLink })
      frag.appendChild(pEl)
      continue
    }

    if (block.type === 'blockquote') {
      const plainLead = block.text.replace(/\*\*/g, '').trim()
      const isIndigo = INDIGO_QUOTE_LEAD_RE.test(plainLead)
      const bqEl = el('blockquote', {
        className: `v5-md-quote${isIndigo ? ' is-indigo' : ' is-amber'}`,
      })
      appendInlineMarkdown(bqEl, block.text, { files, onOpenInternalLink })
      frag.appendChild(bqEl)
      continue
    }

    if (block.type === 'table') {
      const tableWrap = el('div', { className: 'v5-md-table-wrap' })
      const table = el('table', { className: 'v5-md-table' })
      const thead = el('thead')
      const headTr = el('tr')
      block.headers.forEach((hText, idx) => {
        const align = block.aligns[idx] || 'left'
        const th = el('th', { style: align !== 'left' ? { textAlign: align } : null })
        appendInlineMarkdown(th, hText, { files, onOpenInternalLink })
        headTr.appendChild(th)
      })
      thead.appendChild(headTr)
      table.appendChild(thead)

      const tbody = el('tbody')
      for (const row of block.rows) {
        const tr = el('tr')
        block.headers.forEach((_, idx) => {
          const align = block.aligns[idx] || 'left'
          const td = el('td', { style: align !== 'left' ? { textAlign: align } : null })
          appendInlineMarkdown(td, row[idx] ?? '', { files, onOpenInternalLink })
          tr.appendChild(td)
        })
        tbody.appendChild(tr)
      }
      table.appendChild(tbody)
      tableWrap.appendChild(table)
      frag.appendChild(tableWrap)
      continue
    }

    if (block.type === 'list') {
      const listEl = el(block.ordered ? 'ol' : 'ul', {
        className: block.ordered ? 'v5-md-ol' : 'v5-md-list',
      })
      for (const rawItem of block.items) {
        const li = el('li', { className: 'v5-md-li' })
        const verMatch = !block.ordered ? rawItem.match(VERSION_CODE_RE) : null

        if (verMatch) {
          const verCode = verMatch[1]
          const verDesc = verMatch[2] || ''
          const verBtn = el('button', {
            type: 'button',
            className: 'v5-md-ver-link',
            text: verCode,
            title: `查看 ${verCode} 版本记录`,
            dataset: { versionCode: verCode },
            on: {
              click: () => onOpenVersions?.(verCode),
            },
          })
          const descSpan = el('span', { className: 'v5-md-ver-desc' })
          appendInlineMarkdown(descSpan, verDesc, { files, onOpenInternalLink })
          li.classList.add('is-version-row')
          li.append(verBtn, descSpan)
        } else {
          if (!block.ordered) {
            li.appendChild(el('span', { className: 'v5-md-bullet', text: '·', 'aria-hidden': 'true' }))
          }
          const itemSpan = el('span', { className: 'v5-md-li-body' })
          // Recognize bare leading filename followed by " — note"
          const bareDocMatch =
            !rawItem.includes('](') &&
            rawItem.match(/^([^\s—–]+\.(?:docx?|pdf|xlsx?|csv|md|markdown|txt|json|png|jpe?g|webp))(?:\s*[—–-]\s*(.*))?$/i)
          if (bareDocMatch) {
            const targetName = bareDocMatch[1]
            const note = bareDocMatch[2] || ''
            const resolved = resolveInternalRepoLink(targetName, targetName, files)
            if (resolved) {
              itemSpan.appendChild(
                el('button', {
                  type: 'button',
                  className: 'v5-md-link',
                  text: targetName,
                  dataset: {
                    repoLinkPath: resolved.path || resolved.basename || targetName,
                    ...(resolved.fileId ? { repoLinkFileId: resolved.fileId } : {}),
                  },
                  on: { click: () => onOpenInternalLink?.(resolved) },
                }),
              )
              if (note) {
                itemSpan.appendChild(el('span', { className: 'v5-md-list-note', text: ` — ${note}` }))
              }
            } else {
              appendInlineMarkdown(itemSpan, rawItem, { files, onOpenInternalLink })
            }
          } else {
            appendInlineMarkdown(itemSpan, rawItem, { files, onOpenInternalLink })
          }
          li.appendChild(itemSpan)
        }
        listEl.appendChild(li)
      }
      frag.appendChild(listEl)
      continue
    }

    if (block.type === 'code') {
      const codeText = block.lines.join('\n')
      const card = el('div', { className: 'v5-code-card' })
      const copyBtn = el('button', {
        type: 'button',
        className: 'v5-code-copy-btn',
        text: '复制代码',
        on: {
          click: async () => {
            const ok = await copyTextToClipboard(codeText)
            copyBtn.textContent = ok ? '已复制' : '复制代码'
            onCopyCode?.(codeText, ok)
            if (ok) {
              setTimeout(() => {
                copyBtn.textContent = '复制代码'
              }, 1600)
            }
          },
        },
      })
      const head = el('div', { className: 'v5-code-card-head' }, el('span', { text: block.lang || 'text' }), copyBtn)
      const pre = el('pre', { className: 'v5-code-pre' })
      block.lines.forEach((lineStr, idx) => {
        pre.appendChild(
          el(
            'div',
            { className: 'v5-code-line' },
            el('span', { className: 'v5-code-ln', text: String(idx + 1) }),
            el('span', { className: 'v5-code-txt', text: lineStr || ' ' }),
          ),
        )
      })
      card.append(head, pre)
      frag.appendChild(card)
      continue
    }

    if (block.type === 'hr') {
      frag.appendChild(el('hr', { className: 'v5-md-hr' }))
    }
  }

  hostEl.replaceChildren(frag)
  return blocks
}

export function mountReadmeBriefing(
  container,
  {
    projectId = null,
    projectTitle = '',
    files = [],
    initialReadme = null,
    fetchReadme = getProjectReadme,
    onLoaded = null,
    onOpenInternalLink = null,
    onOpenVersions = null,
    onShowToast = null,
  } = {},
) {
  let destroyed = false
  let abortCtrl = null
  let currentReadme = initialReadme && typeof initialReadme.markdown === 'string' ? initialReadme : null
  let currentFiles = Array.isArray(files) ? [...files] : []

  const desk = el('div', { className: 'v5-editorial-desk', dataset: { v5View: 'brief' } })
  const sheet = el('article', { className: 'v5-md-sheet', 'aria-label': '项目简报 README.md' })

  const crumbLeft = el('span', null, el('strong', { text: 'README.md' }))
  const crumbRight = el('span', { className: 'v5-md-sync-meta', text: formatReadmeSyncLabel(currentReadme) })
  const crumb = el('div', { className: 'v5-md-crumb' }, crumbLeft, crumbRight)

  const body = el('div', { className: 'v5-md-body' })
  sheet.append(crumb, body)
  desk.appendChild(sheet)
  container.replaceChildren(desk)

  function renderLoading() {
    crumbRight.textContent = '正在读取 README.md…'
    body.replaceChildren(
      el('div', { className: 'v5-canvas-loading', role: 'status' }, el('span', { text: '正在加载项目简报…' })),
    )
  }

  function renderError(errMsg) {
    crumbRight.textContent = '加载未完成'
    const retryBtn = el('button', {
      type: 'button',
      className: 'v5-whisper-btn',
      text: '重新加载',
      on: { click: () => void load(projectId) },
    })
    body.replaceChildren(
      el(
        'div',
        { className: 'v5-canvas-empty' },
        el('p', { className: 'v5-canvas-empty-title', text: '暂时无法读取 README.md' }),
        el('p', { className: 'v5-canvas-empty-sub', text: errMsg || '请检查网络连接后重试。' }),
        retryBtn,
      ),
    )
  }

  function renderReadmeData(readmeData) {
    currentReadme = readmeData
    crumbRight.textContent = formatReadmeSyncLabel(readmeData)
    const md = String(readmeData?.markdown || '').trim()
    if (!md) {
      const fallbackMd = `# ${projectTitle || readmeData?.title || '未命名工程'}\n\n> **资料来源：**零参考件起草（可随时切换至「个人空间」补充参考资料）。\n`
      renderUniversalMarkdown(body, fallbackMd, {
        files: currentFiles,
        onOpenInternalLink,
        onOpenVersions,
        onCopyCode: (_txt, ok) => {
          if (ok) onShowToast?.('已复制代码片段')
        },
      })
    } else {
      renderUniversalMarkdown(body, md, {
        files: currentFiles,
        onOpenInternalLink,
        onOpenVersions,
        onCopyCode: (_txt, ok) => {
          if (ok) onShowToast?.('已复制代码片段')
        },
      })
    }
    onLoaded?.(readmeData, formatReadmeSubbarMeta(readmeData))
  }

  async function load(targetProjectId = projectId) {
    if (!targetProjectId) {
      renderReadmeData(
        currentReadme || {
          projectId: null,
          title: projectTitle || '工程项目',
          markdown: `# ${projectTitle || '工程项目'}\n\n暂无项目简报内容。`,
          source: 'generated',
          version: 'v0.1',
        },
      )
      return currentReadme
    }
    if (abortCtrl) abortCtrl.abort()
    abortCtrl = typeof AbortController === 'function' ? new AbortController() : null

    if (currentReadme && currentReadme.projectId === targetProjectId) {
      renderReadmeData(currentReadme)
    } else {
      renderLoading()
    }

    try {
      const res = await fetchReadme(targetProjectId, {
        ...(abortCtrl ? { signal: abortCtrl.signal } : {}),
        retries: 1,
      })
      if (destroyed) return null
      if (res && typeof res.markdown === 'string') {
        renderReadmeData(res)
        return res
      }
      renderReadmeData({
        projectId: targetProjectId,
        title: projectTitle || '工程项目',
        markdown: `# ${projectTitle || '工程项目'}\n\n> **资料来源：**项目仓库尚未生成 README.md。`,
        source: 'generated',
        version: 'v0.1',
      })
      return currentReadme
    } catch (err) {
      if (destroyed || err?.name === 'AbortError') return null
      if (!currentReadme) {
        renderError(err?.message || '读取项目简报失败')
      }
      return null
    }
  }

  if (currentReadme) {
    renderReadmeData(currentReadme)
  } else if (projectId) {
    void load(projectId)
  } else {
    renderReadmeData({
      projectId: null,
      title: projectTitle || '工程项目',
      markdown: `# ${projectTitle || '工程项目'}\n\n暂无项目简报内容。`,
      source: 'generated',
      version: 'v0.1',
    })
  }

  return {
    el: desk,
    reload: (pid) => load(pid || projectId),
    setFiles(nextFiles) {
      currentFiles = Array.isArray(nextFiles) ? [...nextFiles] : []
      if (currentReadme) renderReadmeData(currentReadme)
    },
    getReadme: () => currentReadme,
    getSubbarMeta: () => formatReadmeSubbarMeta(currentReadme),
    focusSection(sectionQuery) {
      if (!sectionQuery) return false
      const needle = String(sectionQuery).replace(/^[§#]+\s*/, '').trim().toLowerCase()
      const headings = Array.from(body.querySelectorAll('h1, h2, h3, h4'))
      const hit = headings.find((h) => String(h.textContent || '').toLowerCase().includes(needle))
      if (!hit) return false
      hit.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
      hit.classList.add('is-v5-focus-pulse')
      setTimeout(() => hit.classList.remove('is-v5-focus-pulse'), 1500)
      return true
    },
    destroy() {
      destroyed = true
      if (abortCtrl) abortCtrl.abort()
    },
  }
}
