// Universal `README.md` Project Briefing (`项目简报`) Renderer for XuZhang V5.
// Loads real repo README.md via `getProjectReadme(projectId)` and builds 100% safe DOM nodes
// (ZERO innerHTML XSS, ZERO hardcoded bidding metrics or domain-specific KPI strips).

import { getProjectReadme } from '../../modules/api.js'
import { appendGfmInlineTokens, lexGfmBlocks } from '../../kit/markdown-gfm.js'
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
  appendGfmInlineTokens(parent, text, {
    codeClass: 'v5-md-inline-code',
    delClass: 'v5-md-del',
    renderLink({ href, text: label }) {
      if (isSafeExternalUrl(href)) {
        return el('a', {
          className: 'v5-md-ext-link',
          href,
          target: '_blank',
          rel: 'noopener noreferrer',
          text: label,
        })
      }
      const internal = resolveInternalRepoLink(href, label, files)
      if (internal) {
        return el('button', {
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
      }
      return document.createTextNode(label)
    },
  })
}

export function parseMarkdownBlocks(markdown) {
  return lexGfmBlocks(markdown)
}

function serializeMdTableToTsv(headers = [], rows = []) {
  const quote = (v) => {
    const s = String(v ?? '').replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/`([^`\n]+)`/g, '$1').trim()
    return /[\t\n\r"]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  const allRows = [headers, ...(Array.isArray(rows) ? rows : [])]
  return allRows.map((r) => headers.map((_, i) => quote(r?.[i] ?? '')).join('\t')).join('\n')
}

export function renderUniversalMarkdown(
  hostEl,
  markdown,
  { files = [], onOpenInternalLink = null, onOpenVersions = null, onCopyCode = null, onCopyTable = null } = {},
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
      const tableTsv = serializeMdTableToTsv(block.headers, block.rows)
      const copyTableBtn = el('button', {
        type: 'button',
        className: 'v5-md-table-copy-btn',
        text: '复制表格',
        title: '以制表符分隔格式 (TSV) 复制此表格，可直接粘贴至 Excel / WPS',
        dataset: { mdAction: 'copy-table' },
        on: {
          click: async () => {
            const ok = await copyTextToClipboard(tableTsv)
            copyTableBtn.textContent = ok ? '已复制' : '复制表格'
            onCopyTable?.(tableTsv, ok)
            if (ok) setTimeout(() => { copyTableBtn.textContent = '复制表格' }, 1600)
          },
        },
      })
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
      tableWrap.append(el('div', { className: 'v5-md-table-bar' }, copyTableBtn), table)
      frag.appendChild(tableWrap)
      continue
    }

    if (block.type === 'list') {
      const listEl = el(block.ordered ? 'ol' : 'ul', {
        className: block.ordered ? 'v5-md-ol' : 'v5-md-list',
        ...(block.ordered && Number(block.start) > 1 ? { start: String(block.start) } : {}),
      })
      block.items.forEach((rawItem, idx) => {
        const li = el('li', { className: 'v5-md-li' })
        const depth = Math.max(0, Number(block.depths?.[idx]) || 0)
        if (depth > 0) {
          li.dataset.listDepth = String(depth)
          li.style.marginLeft = `${depth * 18}px`
        }
        const verMatch = !block.ordered && depth === 0 ? rawItem.match(VERSION_CODE_RE) : null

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
            li.appendChild(el('span', { className: 'v5-md-bullet', text: depth > 0 ? '◦' : '·', 'aria-hidden': 'true' }))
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
      })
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

  const desk = el('div', { className: 'v5-editorial-desk', dataset: { v5View: 'brief' }, tabindex: '-1' })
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
    const mdOpts = {
      files: currentFiles,
      onOpenInternalLink,
      onOpenVersions,
      onCopyCode: (_txt, ok) => { if (ok) onShowToast?.('已复制代码片段') },
      onCopyTable: (_txt, ok) => { if (ok) onShowToast?.('已复制表格 (TSV)', 'ok') },
    }
    if (!md) {
      const fallbackMd = `# ${projectTitle || readmeData?.title || '未命名工程'}\n\n> **资料来源：**零参考件起草（可随时切换至「个人空间」补充参考资料）。\n`
      renderUniversalMarkdown(body, fallbackMd, mdOpts)
    } else {
      renderUniversalMarkdown(body, md, mdOpts)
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
    getFullText: () => String(currentReadme?.markdown || ''),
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
