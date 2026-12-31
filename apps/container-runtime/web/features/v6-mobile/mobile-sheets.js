// Pure DOM / SVG icon primitives and slide-up mobile sheets for AgentRouter V6 Mobile WeChat UX.
// Strictly createElement / createElementNS / textContent ONLY (zero HTML string sinks).

const SVG_NS = 'http://www.w3.org/2000/svg'

const ICON_PATHS = {
  search: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0Zm-2.2 5.3L21 21',
  person: 'M16.3 7a4.3 4.3 0 1 1-8.6 0 4.3 4.3 0 0 1 8.6 0ZM4 21v-1a8 6 0 0 1 16 0v1Z',
  package: 'm12 2 9 5v10l-9 5-9-5V7l9-5Zm-9 5 9 5 9-5m-9 5v10M7.5 4.5l9 5V13',
  chart: 'M3 3v17q0 1 1 1h17M8 16v-5m6 5V4m6 12V8',
  notes: 'M5 3h14q1 0 1 1v16q0 1-1 1H5q-1 0-1-1V4q0-1 1-1Zm3 5h8m-8 4h8m-8 4h5',
  camera: 'M4 7h3l2-3h6l2 3h3q2 0 2 2v9q0 2-2 2H4q-2 0-2-2V9q0-2 2-2Zm12 6a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
  speak: 'M21.6 12a9.6 9.6 0 1 1-19.2 0 9.6 9.6 0 0 1 19.2 0ZM8 11v2m3-4a5 5 0 0 1 0 6m3-8a8 8 0 0 1 0 10',
  expand: 'M21.6 12a9.6 9.6 0 1 1-19.2 0 9.6 9.6 0 0 1 19.2 0ZM7 12h10m-5-5v10',
  plus: 'M12 5v14M5 12h14', close: 'M6 6l12 12M18 6 6 18', right: 'm9 6 6 6-6 6',
  back: 'm15 5-7 7 7 7', arrow: 'M4 12h16m-6-6 6 6-6 6',
  chat: 'M21 11.6a8.6 8.6 0 0 1-9 8.4 10 10 0 0 1-4.1-.9l-4.6 1.4 1.5-4.4A8 8 0 0 1 3 11.6C3 6.8 7 3 12 3s9 3.8 9 8.6Z',
  grid: 'M5 3.5h4q1 0 1 1v5q0 1-1 1H5q-1 0-1-1v-5q0-1 1-1ZM15 3.5h4q1 0 1 1v5q0 1-1 1h-4q-1 0-1-1v-5q0-1 1-1ZM5 14h4q1 0 1 1v4.5q0 1-1 1H5q-1 0-1-1V15q0-1 1-1ZM15 14h4q1 0 1 1v4.5q0 1-1 1h-4q-1 0-1-1V15q0-1 1-1Z',
  files: 'M5 3h9l5 5v12a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Zm8 0v6h6M8 13h7m-7 4h5',
  folder: 'M2.5 6a2 2 0 0 1 2-2h5l2.5 2.75h7.5a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2h-15a2 2 0 0 1-2-2ZM3 10h18',
  copy: 'M9 8h10q2 0 2 2v9q0 2-2 2H9q-2 0-2-2v-9q0-2 2-2ZM3 15V5q0-2 2-2h10',
  reply: 'M9 5 3 11l6 6m-6-6h10q7 0 7 7v1',
  shield: 'M12 2c3 2 6 3 8 3v6c0 5-3 9-8 11-5-2-8-6-8-11V5c2 0 5-1 8-3Zm-3.5 9.5 2.5 2.6 4.7-5',
  keyboard: 'M4 5h16q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V7q0-2 2-2Zm2 4h.3m3.7 0h.3m3.7 0h.3m3.7 0h.3M6 12h.3m3.7 0h.3m3.7 0h.3m3.7 0h.3M9 15h6',
  pin: 'm14 3 7 7-3 1-5 5v4l-9-9h4l5-5 1-3ZM9 15l-6 6',
  clock: 'M21 12a9 9 0 1 1-9-9 9 9 0 0 1 9 9Zm-9-5v5l3 2',
  attach: 'm19 11-8.5 8.5a5 5 0 0 1-7-7L13 3a3.5 3.5 0 0 1 5 5l-9 9a2 2 0 0 1-3-3l8-8',
  layers: 'm12 3 10 5-10 5L2 8Zm-10 9 10 5 10-5M2 16l10 5 10-5',
  wallet: 'M3 7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Zm13 5h5',
}

const DIRECT_PROPS = new Set(['type', 'value', 'placeholder', 'id', 'title', 'accept'])
const BOOL_PROPS = new Set(['hidden', 'disabled', 'multiple', 'checked'])

export function h(doc, tag, attrs = null, children = []) {
  const el = doc.createElement(tag)
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue
      if (k === 'className' || k === 'class') el.className = String(v)
      else if (k === 'text') el.textContent = String(v)
      else if (k === 'dataset') Object.entries(v).forEach(([dk, dv]) => { if (dv != null) el.dataset[dk] = String(dv) })
      else if (k === 'style') Object.entries(v).forEach(([sk, sv]) => { if (sv != null) el.style[sk] = String(sv) })
      else if (k === 'on') Object.entries(v).forEach(([e, fn]) => { if (typeof fn === 'function') el.addEventListener(e, fn) })
      else if (BOOL_PROPS.has(k)) { el[k] = Boolean(v); if (v) el.setAttribute(k, '') }
      else if (DIRECT_PROPS.has(k)) { el[k] = String(v); el.setAttribute(k, String(v)) }
      else el.setAttribute(k, v === true ? '' : String(v))
    }
  }
  const list = Array.isArray(children) ? children : [children]
  for (const c of list) {
    if (c === null || c === undefined || c === false) continue
    el.appendChild(typeof c === 'string' || typeof c === 'number' ? doc.createTextNode(String(c)) : c)
  }
  return el
}

export function svgIcon(doc, name, size = 18, extra = '') {
  const svg = doc.createElementNS(SVG_NS, 'svg')
  const attrs = {
    class: `v6m-icon v6m-icon-${name}${extra ? ` ${extra}` : ''}`,
    width: String(size), height: String(size), viewBox: '0 0 24 24', fill: 'none',
    stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  }
  Object.entries(attrs).forEach(([k, v]) => svg.setAttribute(k, v))
  const path = doc.createElementNS(SVG_NS, 'path')
  path.setAttribute('d', ICON_PATHS[name] || ICON_PATHS.files)
  svg.appendChild(path)
  return svg
}

export function createAssistantBadge(doc, className = 'v6m-assistant-badge') {
  const svg = doc.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('class', 'v6m-brand-mark')
  svg.setAttribute('viewBox', '0 0 32 28')
  svg.setAttribute('fill', 'currentColor')
  svg.setAttribute('aria-hidden', 'true')
  const p = doc.createElementNS(SVG_NS, 'path')
  p.setAttribute('d', 'M0 27 13 1h7.5l-13 26Zm17.6-15 3.8-7.6L32 27h-8ZM11 27l5-10 5 10Z')
  svg.appendChild(p)
  return h(doc, 'span', { className, 'aria-hidden': 'true' }, svg)
}

export function resolveDocBadgeLabel(filename = '') {
  const ext = String(filename || '').split('.').pop().toLowerCase()
  if (/^(docx?|md|txt)$/.test(ext)) return 'DOC'
  if (/^(xlsx?|csv)$/.test(ext)) return 'XLS'
  if (ext === 'pdf') return 'PDF'
  if (/^pptx?$/.test(ext)) return 'PPT'
  if (/^(png|jpe?g|webp|gif|svg)$/.test(ext)) return 'IMG'
  return 'FILE'
}

export function createMiniDoc(doc, filename = '') {
  const label = resolveDocBadgeLabel(filename)
  return h(doc, 'span', { className: `v6m-mini-doc is-${label.toLowerCase()}`, 'aria-hidden': 'true' }, [
    svgIcon(doc, 'files', 20), h(doc, 'b', { text: label }),
  ])
}

export function formatBytes(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n <= 0) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

export function formatTimeLabel(isoOrMs, nowMs = Date.now()) {
  if (!isoOrMs) return ''
  const dt = new Date(isoOrMs)
  if (Number.isNaN(dt.getTime())) return String(isoOrMs)
  const now = new Date(nowMs)
  const hhmm = `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`
  if (dt.toDateString() === now.toDateString()) return hhmm
  const days = Math.floor((new Date(now).setHours(0, 0, 0, 0) - new Date(dt).setHours(0, 0, 0, 0)) / 86_400_000)
  if (days === 1) return '昨天'
  if (days > 1 && days < 7) return ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][dt.getDay()]
  return `${dt.getMonth() + 1}/${dt.getDate()}`
}

export function createSignalBars(doc) {
  return h(doc, 'span', { className: 'v6m-signal', 'aria-hidden': 'true' }, [h(doc, 'i'), h(doc, 'i'), h(doc, 'i'), h(doc, 'i')])
}

export function createMobileSheetsController({ doc, hostEl, onClose, onOpenFile, onQuoteText, onSelectAsset, onLoadFilePreview }) {
  let docTab = 'current'
  let compareMode = true
  let loadedFileId = ''
  let loadedPreview = null
  let reqSeq = 0

  const layerEl = h(doc, 'div', { className: 'v6m-sheet-layer', hidden: true })
  hostEl.appendChild(layerEl)

  const makeRow = (leading, title, sub, trailing, onClick, dataset = {}) => h(doc, 'button', {
    type: 'button', className: 'v6m-sheet-row', dataset, on: { click: onClick },
  }, [
    leading,
    h(doc, 'span', { className: 'v6m-sheet-row-text' }, [h(doc, 'strong', { text: title }), h(doc, 'small', { text: sub })]),
    trailing,
  ])

  function buildDocSheet(sheet, snap) {
    const file = sheet.file || {}
    const filename = String(file.filename || file.name || '未命名文档')
    const archived = Array.isArray(snap.archivedFiles) ? snap.archivedFiles : []
    const preview = loadedFileId === String(file.id || filename) ? loadedPreview : null

    const backBtn = h(doc, 'button', {
      type: 'button', className: 'v6m-doc-return', dataset: { action: 'close-sheet' }, 'aria-label': '返回',
      on: { click: () => onClose?.() },
    }, [svgIcon(doc, 'back', 18), h(doc, 'span', { text: '返回' })])

    const tabBtn = (key, label) => h(doc, 'button', {
      type: 'button', className: `v6m-sheet-tab${docTab === key ? ' is-selected' : ''}`, text: label,
      on: { click: () => { docTab = key; render(sheet, snap) } },
    })

    const head = h(doc, 'div', { className: 'v6m-doc-head' }, [
      backBtn,
      h(doc, 'div', { className: 'v6m-sheet-tabs' }, [
        tabBtn('current', '当前主稿'),
        tabBtn('history', archived.length > 0 ? `历史归档 (${archived.length})` : '历史归档'),
      ]),
    ])

    let bodyNode
    if (docTab === 'history') {
      const rows = archived.length > 0
        ? archived.map((item) => makeRow(
          createMiniDoc(doc, item.filename || item.name),
          String(item.filename || item.name || '归档文件'),
          formatBytes(item.bytes) || '历史归档 · 已隔离',
          svgIcon(doc, 'right', 16),
          () => { docTab = 'current'; onOpenFile?.(item) },
        ))
        : [h(doc, 'p', { className: 'v6m-sheet-empty', text: '当前空间暂无历史归档文件，旧版本将自动隔离保护。' })]
      bodyNode = h(doc, 'div', { className: 'v6m-sheet-scroll' }, [
        h(doc, 'p', { className: 'v6m-sheet-note', text: '历史旧档已自动隔离，不会混入当前正式材料。' }), ...rows,
      ])
    } else {
      const segBtn = (isCompare, label) => h(doc, 'button', {
        type: 'button', 'aria-pressed': String(compareMode === isCompare), text: label,
        on: { click: () => { compareMode = isCompare; render(sheet, snap) } },
      })
      const tools = h(doc, 'div', { className: 'v6m-doc-tools' }, [
        h(doc, 'span', { className: 'v6m-doc-filename' }, [svgIcon(doc, 'files', 16), filename]),
        h(doc, 'div', { className: 'v6m-seg' }, [segBtn(false, '阅读'), segBtn(true, '变更对比')]),
      ])
      const rawText = typeof preview?.text === 'string' && preview.text.trim() ? preview.text : file.previewText
      const paragraphs = Array.isArray(preview?.paragraphs) && preview.paragraphs.length > 0
        ? preview.paragraphs
        : typeof rawText === 'string' && rawText.trim()
          ? rawText.trim().split(/\n{2,}/).slice(0, 12)
          : [`${filename}${formatBytes(file.bytes) ? ` · ${formatBytes(file.bytes)}` : ''}`, '文件已同步至当前项目空间，可随时引用条目并在对话中下达修改指令。']
      const diffItems = Array.isArray(preview?.diffs) ? preview.diffs : Array.isArray(file.diffs) ? file.diffs : []
      const paperChildren = [
        h(doc, 'div', { className: 'v6m-paper-head' }, [
          h(doc, 'span', { text: String(snap.spaceTitle || '当前空间') }),
          h(doc, 'span', { text: compareMode && diffItems.length ? '变更对比' : '当前主稿' }),
        ]),
        h(doc, 'h2', { className: 'v6m-paper-title', text: filename }),
      ]
      if (compareMode) {
        for (const d of diffItems) {
          paperChildren.push(h(doc, 'div', { className: 'v6m-diff-line' }, [
            h(doc, 'span', { className: 'v6m-diff-label', text: String(d.label || '变更') }),
            h(doc, 'del', { text: String(d.before || '') }), svgIcon(doc, 'arrow', 13), h(doc, 'ins', { text: String(d.after || '') }),
          ]))
        }
      }
      for (const text of paragraphs) {
        const clean = String(text || '').trim()
        if (!clean) continue
        paperChildren.push(h(doc, 'div', { className: 'v6m-paper-para' }, [
          h(doc, 'p', { text: clean }),
          h(doc, 'button', {
            type: 'button', className: 'v6m-cite-btn',
            on: { click: () => { onQuoteText?.({ text: clean.slice(0, 120), filename, fileId: file.id || '' }); onClose?.() } },
          }, [svgIcon(doc, 'reply', 13), '引用此段修改']),
        ]))
      }
      bodyNode = h(doc, 'div', { className: 'v6m-doc-body' }, [
        tools, h(doc, 'div', { className: 'v6m-paper-scroll' }, h(doc, 'article', { className: 'v6m-paper' }, paperChildren)),
      ])
    }
    return h(doc, 'aside', { className: 'v6m-doc-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': `文档预览 ${filename}` }, [head, bodyNode])
  }

  function buildBottomSheet(sheet, snap) {
    const titleMap = { space: `${snap.spaceTitle || '空间'} · 数据与文件`, tasks: '后台任务进度', vault: '共享记忆与资产库' }
    const list = h(doc, 'div', { className: 'v6m-sheet-scroll' })

    if (sheet.type === 'space') {
      const files = Array.isArray(snap.files) ? snap.files : []
      const archived = Array.isArray(snap.archivedFiles) ? snap.archivedFiles : []
      const stat = (val, lbl) => h(doc, 'div', {}, [h(doc, 'strong', { text: String(val) }), h(doc, 'span', { text: lbl })])
      list.appendChild(h(doc, 'div', { className: 'v6m-space-stats' }, [
        stat(files.length, '空间文件'), stat((snap.runningTasks || []).length, '后台运行'), stat(archived.length, '已隔离旧档'),
      ]))
      if (files.length === 0) list.appendChild(h(doc, 'p', { className: 'v6m-sheet-empty', text: '当前空间暂无文件，可通过下方「+」上传材料。' }))
      for (const f of files) {
        const fname = String(f.filename || f.name || '未命名文件')
        const sub = [formatBytes(f.bytes), f.area === 'deliverables' ? '交付主稿' : '项目资料'].filter(Boolean).join(' · ')
        list.appendChild(makeRow(createMiniDoc(doc, fname), fname, sub, svgIcon(doc, 'right', 16), () => onOpenFile?.(f), { fileId: String(f.id || fname) }))
      }
    } else if (sheet.type === 'tasks') {
      const tasks = Array.isArray(snap.runningTasks) ? snap.runningTasks : []
      if (tasks.length === 0) list.appendChild(h(doc, 'p', { className: 'v6m-sheet-empty', text: '当前没有运行中的后台任务。' }))
      for (const t of tasks) {
        const pct = Number.isFinite(Number(t.progress)) ? Math.max(5, Math.min(100, Number(t.progress))) : 45
        list.appendChild(h(doc, 'div', { className: 'v6m-task-item' }, [
          h(doc, 'div', { className: 'v6m-task-top' }, [
            h(doc, 'strong', { text: String(t.name || '后台任务') }),
            h(doc, 'em', { text: Number.isFinite(Number(t.progress)) ? `${pct}%` : String(t.actionVerb || '运行中') }),
          ]),
          h(doc, 'div', { className: 'v6m-task-bar' }, h(doc, 'i', { style: { width: `${pct}%` } })),
          h(doc, 'small', { text: String(t.actionVerb || '正在处理中…') }),
        ]))
      }
    } else if (sheet.type === 'vault') {
      const memories = Array.isArray(snap.vaultItems) ? snap.vaultItems : []
      const assets = Array.isArray(snap.personalFiles) ? snap.personalFiles : []
      if (!memories.length && !assets.length) list.appendChild(h(doc, 'p', { className: 'v6m-sheet-empty', text: '主助理与所有空间共享的记忆与资料会展示在这里。' }))
      for (const m of memories) {
        const label = String(m.title || m.summary || '项目记忆')
        list.appendChild(makeRow(svgIcon(doc, 'pin', 18), label, String(m.summary || '点击引用到对话'), svgIcon(doc, 'reply', 16), () => { onQuoteText?.({ text: label, filename: '共享记忆' }); onClose?.() }))
      }
      for (const a of assets) {
        const name = String(a.filename || a.name || '资产文件')
        list.appendChild(makeRow(createMiniDoc(doc, name), name, formatBytes(a.bytes) || '共享资产', svgIcon(doc, 'plus', 16), () => { onSelectAsset?.(a); onClose?.() }))
      }
    }

    return h(doc, 'section', { className: 'v6m-bottom-sheet', role: 'dialog', 'aria-modal': 'true', dataset: { sheetType: sheet.type } }, [
      h(doc, 'div', { className: 'v6m-sheet-handle', 'aria-hidden': 'true' }),
      h(doc, 'div', { className: 'v6m-bottom-head' }, [
        h(doc, 'h3', { text: titleMap[sheet.type] || '详情' }),
        h(doc, 'button', { type: 'button', className: 'v6m-icon-btn', 'aria-label': '关闭', on: { click: () => onClose?.() } }, svgIcon(doc, 'close', 18)),
      ]),
      list,
    ])
  }

  function render(sheet, snap = {}) {
    if (!sheet) { layerEl.hidden = true; layerEl.replaceChildren(); return }
    if (sheet.type === 'doc') {
      const key = String(sheet.file?.id || sheet.file?.filename || '')
      if (key && key !== loadedFileId && typeof onLoadFilePreview === 'function') {
        loadedFileId = key
        loadedPreview = null
        const token = ++reqSeq
        void Promise.resolve(onLoadFilePreview(sheet.file)).then((res) => {
          if (token === reqSeq) { loadedPreview = res || null; render(sheet, snap) }
        }).catch(() => {})
      }
    }
    layerEl.hidden = false
    const scrim = h(doc, 'div', { className: 'v6m-scrim', dataset: { action: 'close-sheet' }, on: { click: () => onClose?.() } })
    layerEl.replaceChildren(scrim, sheet.type === 'doc' ? buildDocSheet(sheet, snap) : buildBottomSheet(sheet, snap))
  }

  return { render, resetDocTab: () => { docTab = 'current'; compareMode = true }, el: layerEl, destroy: () => layerEl.remove() }
}
