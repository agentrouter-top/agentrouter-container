// Lightweight Read-Only CSV & JSON Data Preview Viewer (.csv / .json)

import { formatBytes } from '../state.js'
import { getFileExtension } from '../workspace-canvas.js'

const MAX_CSV_ROWS = 400

export function parseCsvRows(text, maxRows = MAX_CSV_ROWS) {
  const input = String(text || '').replace(/^\uFEFF/, '')
  const rows = []
  let row = []
  let cell = ''
  let inQuotes = false

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        cell += ch
      }
      continue
    }

    if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(cell)
      cell = ''
    } else if (ch === '\r') {
      if (input[i + 1] === '\n') i += 1
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
      if (rows.length >= maxRows) break
    } else if (ch === '\n') {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
      if (rows.length >= maxRows) break
    } else {
      cell += ch
    }
  }

  if (rows.length < maxRows && (cell.length > 0 || row.length > 0)) {
    row.push(cell)
    rows.push(row)
  }

  return rows.filter((r) => r.some((c) => c !== '') || r.length > 1)
}

export const textDataPreviewViewer = {
  id: 'text-data-preview',
  label: '表格与结构化数据预览',
  priority: 82,
  match(file) {
    const ext = getFileExtension(file?.filename)
    const mime = String(file?.mimeType || '').toLowerCase()
    return (
      ext === '.csv' ||
      ext === '.json' ||
      mime === 'text/csv' ||
      mime === 'application/json' ||
      mime === 'text/json'
    )
  },
  async mount(container, ctx) {
    const rawText = await ctx.fetchFileText(ctx.file.id)
    const ext = getFileExtension(ctx.file.filename)
    const isJson = ext === '.json' || String(ctx.file.mimeType || '').toLowerCase().includes('json')

    const viewport = document.createElement('div')
    viewport.className = 'doc-paper-viewport is-data-viewport'

    const sheet = document.createElement('div')
    sheet.className = 'doc-paper-sheet is-data-sheet'

    const meta = document.createElement('div')
    meta.className = 'doc-paper-meta'

    if (isJson) {
      let formatted = rawText
      let parseOk = false
      try {
        const parsed = JSON.parse(rawText)
        formatted = JSON.stringify(parsed, null, 2)
        parseOk = true
      } catch {
        formatted = rawText
      }
      meta.textContent = `JSON 数据文件 · ${formatBytes(ctx.file.bytes)}${parseOk ? '' : '（纯文本视图）'}`
      const pre = document.createElement('pre')
      pre.className = 'data-json-pre'
      pre.textContent = formatted
      sheet.append(meta, pre)
    } else {
      const rows = parseCsvRows(rawText, MAX_CSV_ROWS)
      const colCount = rows.reduce((max, r) => Math.max(max, r.length), 0)
      meta.textContent = `CSV 表格 · ${rows.length} 行 × ${colCount} 列 · ${formatBytes(ctx.file.bytes)}`
      sheet.appendChild(meta)

      if (rows.length === 0) {
        const empty = document.createElement('p')
        empty.className = 'muted small'
        empty.textContent = '表格内容为空'
        sheet.appendChild(empty)
      } else {
        const tableWrap = document.createElement('div')
        tableWrap.className = 'data-csv-table-wrap'
        const table = document.createElement('table')
        table.className = 'data-csv-table'

        const thead = document.createElement('thead')
        const headTr = document.createElement('tr')
        const headerRow = rows[0] || []
        for (let c = 0; c < colCount; c += 1) {
          const th = document.createElement('th')
          th.textContent = headerRow[c] ?? ''
          headTr.appendChild(th)
        }
        thead.appendChild(headTr)
        table.appendChild(thead)

        const tbody = document.createElement('tbody')
        for (let r = 1; r < rows.length; r += 1) {
          const tr = document.createElement('tr')
          const row = rows[r]
          for (let c = 0; c < colCount; c += 1) {
            const td = document.createElement('td')
            td.textContent = row[c] ?? ''
            tr.appendChild(td)
          }
          tbody.appendChild(tr)
        }
        table.appendChild(tbody)
        tableWrap.appendChild(table)
        sheet.appendChild(tableWrap)
      }
    }

    viewport.appendChild(sheet)
    container.replaceChildren(viewport)

    const actionsEl = ctx.toolbarActionsEl
    if (actionsEl) {
      actionsEl.replaceChildren()
      const dlLink = document.createElement('a')
      dlLink.id = 'btn-canvas-download'
      dlLink.className = 'canvas-tool-btn is-primary-tool'
      dlLink.href = ctx.getDownloadUrl(ctx.file.id)
      dlLink.target = '_blank'
      dlLink.rel = 'noopener'
      dlLink.setAttribute('download', '')
      dlLink.textContent = '下载原文件'
      actionsEl.appendChild(dlLink)
    }

    return { destroy() {} }
  },
}
