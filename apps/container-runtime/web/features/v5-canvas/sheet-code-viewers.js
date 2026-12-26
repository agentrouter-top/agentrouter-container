// Excel/CSV Porcelain Sheet Grid & Markdown/Code Typographic Reader for XuZhang V5.
//   3. Excel / CSV: Hairline porcelain grid, dual sticky headers, Twilight Indigo cell focus, bottom tabs
//   4. Markdown / Code / Plaintext: Elevated porcelain reader + light syntax code block with line numbers
// Strictly safe DOM node construction — ZERO innerHTML XSS, ZERO green Excel clone chrome.

import { isLegacyXlsBuffer, parseCsvBuffer, parseXlsxBuffer } from '../../modules/sheet-ooxml.js'
import {
  copyTextToClipboard,
  el,
  flashFocusPulse,
  getExt,
  normalizeTextForMatch,
} from './dom-utils.js'
import { renderUniversalMarkdown } from './readme-briefing.js'

export function columnIndexToExcelLetter(index) {
  let n = Math.max(0, Number(index) || 0)
  let out = ''
  while (n >= 0) {
    out = String.fromCharCode(65 + (n % 26)) + out
    n = Math.floor(n / 26) - 1
  }
  return out
}

function parseNumericCell(val) {
  const s = String(val ?? '').trim()
  if (!s) return null
  const cleaned = s.replace(/[¥￥$,，%\s]/g, '').replace(/−/g, '-')
  if (!/^-?\d+(?:\.\d+)?$/.test(cleaned)) return null
  const num = Number(cleaned)
  return Number.isFinite(num) ? num : null
}

export async function mountV5SpreadsheetViewer(
  container,
  { file, fetchBuffer, fetchText, sheets: preloadedSheets = null, downloadUrl = '#' } = {},
) {
  let destroyed = false
  let sheets = Array.isArray(preloadedSheets) ? preloadedSheets : null
  let activeSheetIdx = 0
  let selectedCell = { row: 0, col: 0 }
  let parseError = ''

  if (!sheets) {
    const ext = getExt(file?.filename || file?.path)
    try {
      if (ext === '.xlsx' || ext === '.xls') {
        const buf = await fetchBuffer()
        if (isLegacyXlsBuffer(buf)) {
          throw new Error('旧版二进制 .xls 格式暂不支持在线解析，请下载或转为 .xlsx 查看。')
        }
        const wb = await parseXlsxBuffer(buf)
        sheets = (wb?.sheets || []).map((s, idx) => ({
          name: s.name || `工作表 ${idx + 1}`,
          rows: Array.isArray(s.rows) ? s.rows : [],
        }))
      } else {
        const raw = typeof fetchBuffer === 'function'
          ? parseCsvBuffer(await fetchBuffer())
          : parseCsvBuffer(new TextEncoder().encode(String((await fetchText?.()) || '')))
        const baseName = String(file?.filename || '数据表').replace(/\.[^.]+$/, '')
        sheets = [{ name: baseName || '数据表', rows: raw }]
      }
    } catch (err) {
      parseError = err?.message || '表格解析失败'
      sheets = []
    }
  }

  if (destroyed) return { destroy() {} }
  if (!Array.isArray(sheets)) sheets = []

  const shell = el('div', { className: 'v5-viewer-shell', dataset: { v5Viewer: 'spreadsheet' } })
  const indEl = el('span', { className: 'v5-vb-ind' })
  const bar = el(
    'div',
    { className: 'v5-viewer-bar' },
    el(
      'div',
      { className: 'v5-vb-left' },
      el('span', { className: 'v5-vb-file', text: file?.filename || '电子表格' }),
      el('span', { className: 'v5-vb-meta', text: `· ${Math.max(1, sheets.length)} 张工作表 · 只读预览` }),
    ),
    el('div', { className: 'v5-vb-right' }, indEl),
  )

  const scrollWrap = el('div', { className: 'v5-sheet-scroll' })
  const tabsLeft = el('div', { className: 'v5-sheet-tabs-l', role: 'tablist', 'aria-label': '工作表标签' })
  const tabsRight = el('div', { className: 'v5-sheet-tabs-r' })
  const card = el('div', { className: 'v5-sheet-card' }, scrollWrap, el('div', { className: 'v5-sheet-foot-tabs' }, tabsLeft, tabsRight))
  shell.append(bar, el('div', { className: 'v5-sheet-desk' }, card))
  container.replaceChildren(shell)

  function renderActiveSheet() {
    if (destroyed) return
    if (parseError || sheets.length === 0) {
      indEl.textContent = '无法预览'
      tabsLeft.replaceChildren()
      tabsRight.replaceChildren()
      scrollWrap.replaceChildren(
        el(
          'div',
          { className: 'v5-fallback-porcelain' },
          el('h3', { className: 'v5-fallback-title', text: file?.filename || '电子表格' }),
          el('p', { className: 'v5-fallback-sub', text: parseError || '工作表内容为空。' }),
          el('a', { className: 'v5-hairline-btn', href: downloadUrl, target: '_blank', rel: 'noopener noreferrer', download: '', text: '下载原文件' }),
        ),
      )
      return
    }

    const sh = sheets[activeSheetIdx] || sheets[0]
    const allRows = Array.isArray(sh.rows) ? sh.rows.slice(0, 500) : []
    const headerRow = allRows[0] || []
    const dataRows = allRows.slice(1)
    const colCount = Math.max(1, Math.min(40, allRows.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0)))

    const numericCols = new Set()
    for (let c = 0; c < colCount; c += 1) {
      let numHits = 0
      let nonEmpty = 0
      for (const r of dataRows) {
        const val = r?.[c]
        if (val !== undefined && val !== null && String(val).trim() !== '') {
          nonEmpty += 1
          if (parseNumericCell(val) !== null) numHits += 1
        }
      }
      if (nonEmpty > 0 && numHits >= Math.ceil(nonEmpty * 0.6)) numericCols.add(c)
    }

    indEl.textContent = `${dataRows.length} 行 × ${colCount} 列`

    const table = el('table', { className: 'v5-sheet-table' })
    const thead = el('thead')
    const letterTr = el('tr', { className: 'v5-sheet-col-letters' }, el('th', { className: 'v5-row-corner', text: '' }))
    const letterThs = []
    for (let c = 0; c < colCount; c += 1) {
      const th = el('th', {
        className: c === selectedCell.col ? 'is-col-active' : '',
        text: columnIndexToExcelLetter(c),
        dataset: { colIdx: String(c) },
      })
      letterThs.push(th)
      letterTr.appendChild(th)
    }

    const headerTr = el('tr', { className: 'v5-sheet-col-headers' }, el('th', { className: 'v5-row-corner', text: '1' }))
    for (let c = 0; c < colCount; c += 1) {
      const title = String(headerRow[c] ?? columnIndexToExcelLetter(c))
      headerTr.appendChild(el('th', { className: numericCols.has(c) ? 'is-num' : '', text: title, title }))
    }

    thead.append(letterTr, headerTr)
    table.appendChild(thead)

    const tbody = el('tbody')
    const rowEls = []

    function updateSelectionSummary(rowIdx, colIdx) {
      selectedCell = { row: rowIdx, col: colIdx }
      letterThs.forEach((th, idx) => th.classList.toggle('is-col-active', idx === colIdx))
      rowEls.forEach((tr, rI) => {
        tr.classList.toggle('is-row-sel', rI === rowIdx)
        Array.from(tr.querySelectorAll('td[data-cell-col]')).forEach((td) => {
          td.classList.toggle('is-cell-sel', rI === rowIdx && Number(td.dataset.cellCol) === colIdx)
        })
      })

      const cellRef = `${columnIndexToExcelLetter(colIdx)}${rowIdx + 2}`
      const cellVal = String(dataRows[rowIdx]?.[colIdx] ?? '').trim()
      let colSum = 0
      let colNumCount = 0
      for (const r of dataRows) {
        const n = parseNumericCell(r?.[colIdx])
        if (n !== null) {
          colSum += n
          colNumCount += 1
        }
      }
      const parts = [`已选 ${cellRef}`]
      if (cellVal) parts.push(cellVal.length > 24 ? `${cellVal.slice(0, 24)}…` : cellVal)
      if (colNumCount > 0) {
        const fmtSum = Number.isInteger(colSum)
          ? colSum.toLocaleString('zh-CN')
          : colSum.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
        parts.push(`COUNT ${colNumCount}`, `SUM ${fmtSum}`)
      } else {
        parts.push(`COUNT ${dataRows.length}`)
      }
      tabsRight.replaceChildren(el('span', { text: parts.join(' · ') }))
    }

    dataRows.forEach((row, rIdx) => {
      const tr = el('tr', { className: rIdx === selectedCell.row ? 'is-row-sel' : '', dataset: { sheetRow: String(rIdx) } })
      tr.appendChild(el('td', { className: 'v5-row-num', text: String(rIdx + 2) }))
      for (let c = 0; c < colCount; c += 1) {
        const textVal = String(row?.[c] ?? '')
        const cls = []
        if (numericCols.has(c)) cls.push('is-num')
        if (rIdx === selectedCell.row && c === selectedCell.col) cls.push('is-cell-sel')
        tr.appendChild(
          el('td', {
            className: cls.join(' '),
            text: textVal,
            title: textVal,
            dataset: { cellRow: String(rIdx), cellCol: String(c) },
            on: { click: () => updateSelectionSummary(rIdx, c) },
          }),
        )
      }
      rowEls.push(tr)
      tbody.appendChild(tr)
    })

    table.appendChild(tbody)
    scrollWrap.replaceChildren(table)

    tabsLeft.replaceChildren()
    sheets.forEach((sheetItem, idx) => {
      tabsLeft.appendChild(
        el('button', {
          type: 'button',
          role: 'tab',
          'aria-selected': idx === activeSheetIdx ? 'true' : 'false',
          className: `v5-sheet-tab-btn${idx === activeSheetIdx ? ' is-active' : ''}`,
          text: sheetItem.name,
          dataset: { sheetIdx: String(idx) },
          on: {
            click: () => {
              activeSheetIdx = idx
              selectedCell = { row: 0, col: 0 }
              renderActiveSheet()
            },
          },
        }),
      )
    })

    if (dataRows.length > 0) {
      updateSelectionSummary(Math.min(selectedCell.row, dataRows.length - 1), Math.min(selectedCell.col, colCount - 1))
    } else {
      tabsRight.replaceChildren(el('span', { text: 'COUNT 0' }))
    }
  }

  renderActiveSheet()

  return {
    el: shell,
    getSheetCount: () => sheets.length,
    getActiveSheetIndex: () => activeSheetIdx,
    getSelectedCell: () => ({ ...selectedCell }),
    focusTarget({ section = null, highlight = null } = {}) {
      const needle = normalizeTextForMatch(highlight || section)
      if (!needle) {
        flashFocusPulse(card, 1500)
        return true
      }
      const tds = Array.from(scrollWrap.querySelectorAll('td[data-cell-col]'))
      const hit = tds.find((td) => normalizeTextForMatch(td.textContent).includes(needle))
      if (hit) {
        hit.click()
        hit.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
        flashFocusPulse(hit, 1500)
        return true
      }
      flashFocusPulse(card, 1500)
      return true
    },
    destroy() {
      destroyed = true
    },
  }
}

const CODE_TOKEN_RE = /(\/\/[^\n]*|#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b(?:const|let|var|function|return|export|import|from|async|await|if|else|for|while|class|interface|type|true|false|null|undefined|def|SELECT|FROM|WHERE)\b|\b\d+(?:\.\d+)?\b)/g

function appendSafeCodeLineTokens(parent, lineText, isJson = false) {
  const input = String(lineText || '')
  if (!input) {
    parent.appendChild(document.createTextNode(' '))
    return
  }

  if (isJson) {
    const km = input.match(/^(\s*)("(?:\\.|[^"\\])*")(\s*:)(.*)$/)
    if (km) {
      if (km[1]) parent.appendChild(document.createTextNode(km[1]))
      parent.appendChild(el('span', { className: 'v5-tok-k', text: km[2] }))
      parent.appendChild(el('span', { className: 'v5-tok-p', text: km[3] }))
      appendSafeCodeLineTokens(parent, km[4], false)
      return
    }
  }

  let lastIdx = 0
  CODE_TOKEN_RE.lastIndex = 0
  let m
  while ((m = CODE_TOKEN_RE.exec(input)) !== null) {
    if (m[0].length === 0) {
      CODE_TOKEN_RE.lastIndex += 1
      continue
    }
    if (m.index > lastIdx) parent.appendChild(document.createTextNode(input.slice(lastIdx, m.index)))
    const tok = m[0]
    let cls = 'v5-tok-k'
    if (tok.startsWith('//') || tok.startsWith('#')) cls = 'v5-tok-c'
    else if (tok.startsWith('"') || tok.startsWith("'")) cls = 'v5-tok-s'
    else if (/^\d/.test(tok)) cls = 'v5-tok-n'
    parent.appendChild(el('span', { className: cls, text: tok }))
    lastIdx = m.index + tok.length
  }
  if (lastIdx < input.length) parent.appendChild(document.createTextNode(input.slice(lastIdx)))
}

export async function mountV5CodeMarkdownViewer(
  container,
  { file, fetchText, rawText: preloadedText = null, files = [], onOpenInternalLink = null, onOpenVersions = null, onShowToast = null } = {},
) {
  const ext = getExt(file?.filename || file?.path)
  const isMarkdown = ext === '.md' || ext === '.markdown' || String(file?.mimeType || '').includes('markdown')
  const isJson = ext === '.json' || String(file?.mimeType || '').includes('json')

  const rawText = preloadedText !== null && preloadedText !== undefined ? String(preloadedText) : String((await fetchText?.()) || '')
  let displayText = rawText
  if (isJson) {
    try {
      displayText = JSON.stringify(JSON.parse(rawText), null, 2)
    } catch {
      displayText = rawText
    }
  }

  let mode = isMarkdown ? 'prose' : 'code'
  const lines = displayText.replace(/\r\n?/g, '\n').split('\n')

  const shell = el('div', { className: 'v5-viewer-shell', dataset: { v5Viewer: isMarkdown ? 'markdown' : 'code' } })
  const modeSwitch = isMarkdown
    ? el(
        'div',
        { className: 'v5-zoom-ctrl', role: 'tablist', 'aria-label': '阅读与源码切换' },
        el('button', {
          type: 'button',
          className: 'v5-z-btn is-active',
          text: '排版阅读',
          dataset: { readerMode: 'prose' },
          on: { click: () => { mode = 'prose'; renderBody() } },
        }),
        el('button', {
          type: 'button',
          className: 'v5-z-btn',
          text: '源码',
          dataset: { readerMode: 'code' },
          on: { click: () => { mode = 'code'; renderBody() } },
        }),
      )
    : null

  const bar = el(
    'div',
    { className: 'v5-viewer-bar' },
    el(
      'div',
      { className: 'v5-vb-left' },
      el('span', { className: 'v5-vb-file', text: file?.filename || '文本文件' }),
      el('span', { className: 'v5-vb-meta', text: `· ${isMarkdown ? 'Markdown 排版阅读' : (ext.replace('.', '').toUpperCase() || 'TEXT')} · ${lines.length} 行` }),
    ),
    el('div', { className: 'v5-vb-right' }, modeSwitch),
  )

  const desk = el('div', { className: 'v5-reader-desk' })
  shell.append(bar, desk)
  container.replaceChildren(shell)

  function renderBody() {
    if (modeSwitch) {
      Array.from(modeSwitch.querySelectorAll('[data-reader-mode]')).forEach((b) => {
        b.classList.toggle('is-active', b.dataset.readerMode === mode)
      })
    }

    if (mode === 'prose') {
      const sheet = el('article', { className: 'v5-md-porcelain' })
      const topMeta = el(
        'div',
        { className: 'v5-md-top-meta' },
        el('span', null, el('strong', { text: file?.path || file?.filename || 'Markdown' })),
        el('span', { text: `UTF-8 · ${rawText.replace(/\s+/g, '').length} 字` }),
      )
      const prose = el('div', { className: 'v5-md-body' })
      renderUniversalMarkdown(prose, rawText, {
        files,
        onOpenInternalLink,
        onOpenVersions,
        onCopyCode: (_t, ok) => {
          if (ok) onShowToast?.('已复制代码片段')
        },
      })
      sheet.append(topMeta, prose)
      desk.replaceChildren(sheet)
      return
    }

    const codeSheet = el('div', { className: 'v5-code-full-sheet' })
    const copyBtn = el('button', {
      type: 'button',
      className: 'v5-code-copy-btn',
      text: '复制全文',
      on: {
        click: async () => {
          const ok = await copyTextToClipboard(displayText)
          copyBtn.textContent = ok ? '已复制' : '复制全文'
          if (ok) {
            onShowToast?.('已复制全文内容')
            setTimeout(() => { copyBtn.textContent = '复制全文' }, 1600)
          }
        },
      },
    })
    const head = el('div', { className: 'v5-code-card-head is-full' }, el('span', null, el('strong', { text: file?.filename || '源码' }), ' · 只读预览'), copyBtn)
    const pre = el('pre', { className: 'v5-code-pre is-full' })
    lines.forEach((ln, idx) => {
      const codeSpan = el('span', { className: 'v5-code-txt' })
      appendSafeCodeLineTokens(codeSpan, ln, isJson)
      pre.appendChild(el('div', { className: 'v5-code-line', dataset: { lineNumber: String(idx + 1) } }, el('span', { className: 'v5-code-ln', text: String(idx + 1) }), codeSpan))
    })
    codeSheet.append(head, pre)
    desk.replaceChildren(codeSheet)
  }

  renderBody()

  return {
    el: shell,
    getMode: () => mode,
    focusTarget({ section = null, highlight = null, page = null } = {}) {
      const needle = normalizeTextForMatch(highlight || section)
      let target = null
      if (needle) {
        const candidates = Array.from(desk.querySelectorAll('h1, h2, h3, h4, p, .v5-code-line'))
        target = candidates.find((n) => normalizeTextForMatch(n.textContent).includes(needle)) || null
      }
      if (!target && Number.isInteger(Number(page)) && Number(page) >= 1) {
        target = desk.querySelector(`[data-line-number="${Number(page)}"]`)
      }
      if (target) {
        target.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
        flashFocusPulse(target, 1500)
        return true
      }
      return false
    },
    destroy() {},
  }
}
