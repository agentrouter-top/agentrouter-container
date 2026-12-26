import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { buildXlsxWorkbookBuffer } from '../web/modules/sheet-ooxml.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { state, syncChatAndPreviewProject } from '../web/modules/state.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { mountV5SpreadsheetViewer } from '../web/features/v5-canvas/sheet-code-viewers.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { SHEET_COL_AUTOFIT_MAX_PX, SHEET_COL_AUTOFIT_MIN_PX, SHEET_COL_MAX_PX, SHEET_COL_MIN_PX, SHEET_ROW_MAX_PX, SHEET_ROW_MIN_PX } from '../web/features/v5-canvas/sheet-interactions.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV5CanvasController } from '../web/features/v5-canvas/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..', 'web')

// ---- Lightweight Pure-Node DOM Harness (zero jsdom dependency) ----

class MiniTextNode {
  nodeType = 3
  textContent: string
  parentNode: MiniElement | null = null
  constructor(text: string) { this.textContent = String(text) }
}

class MiniClassList {
  private set = new Set<string>()
  syncFromString(str: string) { this.set = new Set(String(str || '').split(/\s+/).filter(Boolean)) }
  add(...tokens: string[]) { for (const t of tokens) if (t) this.set.add(t) }
  remove(...tokens: string[]) { for (const t of tokens) this.set.delete(t) }
  toggle(token: string, force?: boolean) {
    const next = force !== undefined ? Boolean(force) : !this.set.has(token)
    if (next) this.set.add(token); else this.set.delete(token)
    return next
  }
  contains(token: string) { return this.set.has(token) }
  toString() { return Array.from(this.set).join(' ') }
}

class MiniFragment {
  nodeType = 11
  childNodes: Array<MiniElement | MiniTextNode> = []
  appendChild<T extends MiniElement | MiniTextNode>(node: T): T { this.childNodes.push(node); return node }
  append(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (const n of nodes) this.appendChild(typeof n === 'string' ? new MiniTextNode(n) : n)
  }
}

class MiniStyle {
  [key: string]: unknown
  private props = new Map<string, string>()
  setProperty(name: string, value: string) {
    this.props.set(name, String(value))
    this[name] = String(value)
  }
  getPropertyValue(name: string) {
    return this.props.get(name) ?? String(this[name] ?? '')
  }
}

class MiniElement {
  nodeType = 1
  tagName: string
  id = ''; type = ''; src = ''; alt = ''; href = ''; target = ''; rel = ''; title = ''; value = ''
  disabled = false
  scrollTop = 0; scrollLeft = 0; clientWidth = 720; offsetWidth = 100; offsetHeight = 34
  width = 0; height = 0; naturalWidth = 0; naturalHeight = 0
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: MiniStyle = new MiniStyle()
  childNodes: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  classList = new MiniClassList()
  private listeners = new Map<string, Array<(e: unknown) => void>>()
  private _text = ''

  constructor(tagName: string) { this.tagName = tagName.toUpperCase() }
  get className() { return this.classList.toString() }
  set className(val: string) { this.classList.syncFromString(val) }
  get textContent(): string { return this.childNodes.length === 0 ? this._text : this.childNodes.map((c) => c.textContent).join('') }
  set textContent(val: string) { this._text = String(val ?? ''); this.childNodes = [] }
  setAttribute(name: string, val: string) {
    this.attributes.set(name, String(val))
    if (name === 'id') this.id = String(val)
    if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = String(val)
  }
  getAttribute(name: string) { return this.attributes.get(name) ?? null }
  appendChild<T extends MiniElement | MiniTextNode | MiniFragment>(node: T): T {
    if (node instanceof MiniFragment) {
      for (const ch of node.childNodes) this.appendChild(ch)
      node.childNodes = []
      return node
    }
    if (node instanceof MiniElement || node instanceof MiniTextNode) node.parentNode = this
    this.childNodes.push(node as MiniElement | MiniTextNode)
    return node
  }
  append(...nodes: Array<MiniElement | MiniTextNode | MiniFragment | string>) {
    for (const n of nodes) this.appendChild(typeof n === 'string' ? new MiniTextNode(n) : n)
  }
  removeChild(node: MiniElement | MiniTextNode) {
    const idx = this.childNodes.indexOf(node)
    if (idx >= 0) this.childNodes.splice(idx, 1)
    node.parentNode = null
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this) }
  replaceChildren(...nodes: Array<MiniElement | MiniTextNode | MiniFragment | string>) {
    this.childNodes = []; this._text = ''; this.append(...nodes)
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    const arr = this.listeners.get(type) ?? []; arr.push(fn); this.listeners.set(type, arr)
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    const arr = this.listeners.get(type) ?? []; const i = arr.indexOf(fn); if (i >= 0) arr.splice(i, 1)
  }
  dispatchEvent(evt: { type: string; target?: unknown; [k: string]: unknown }) {
    let stopped = false
    const eventObj = { preventDefault() {}, stopPropagation() { stopped = true }, target: this, ...evt }
    let cur: MiniElement | null = this
    while (cur && !stopped) {
      for (const fn of [...(cur.listeners.get(evt.type) ?? [])]) fn(eventObj)
      if (evt.type !== 'click') break
      cur = cur.parentNode
    }
    return true
  }
  click() { this.dispatchEvent({ type: 'click', target: this }) }
  getBoundingClientRect() { return { top: 0, left: 0, width: this.clientWidth, height: this.offsetHeight } }
  getContext() { return {} }

  private matchesCompoundSelector(sel: string): boolean {
    let rest = sel.trim()
    if (!rest) return false
    const tagMatch = rest.match(/^([a-z0-9_-]+)/i)
    if (tagMatch) {
      if (this.tagName.toLowerCase() !== tagMatch[1]!.toLowerCase()) return false
      rest = rest.slice(tagMatch[0].length)
    }
    const idMatch = rest.match(/#([a-z0-9_-]+)/i)
    if (idMatch) {
      if (this.id !== idMatch[1]) return false
      rest = rest.replace(idMatch[0], '')
    }
    for (const m of rest.matchAll(/\.([a-z0-9_-]+)/gi)) if (!this.classList.contains(m[1]!)) return false
    for (const m of rest.matchAll(/\[([a-z0-9_-]+)(?:="([^"]*)")?\]/gi)) {
      const attrName = m[1] || ''
      const attrVal = m[2]
      const val = attrName.startsWith('data-')
        ? this.dataset[attrName.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())]
        : this.attributes.get(attrName)
      if (val === undefined || (attrVal !== undefined && val !== attrVal)) return false
    }
    return true
  }
  private matchesSimpleSelector(sel: string): boolean {
    const tokens = sel.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0 || !this.matchesCompoundSelector(tokens[tokens.length - 1]!)) return false
    let cur: MiniElement | null = this.parentNode
    for (let i = tokens.length - 2; i >= 0; i -= 1) {
      let matched = false
      while (cur) {
        if (cur.matchesCompoundSelector(tokens[i]!)) { matched = true; cur = cur.parentNode; break }
        cur = cur.parentNode
      }
      if (!matched) return false
    }
    return true
  }
  querySelectorAll(selector: string): MiniElement[] {
    const parts = selector.split(',').map((s) => s.trim()).filter(Boolean)
    const out: MiniElement[] = []
    const walk = (node: MiniElement) => {
      for (const child of node.childNodes) {
        if (child instanceof MiniElement) {
          if (parts.some((p) => child.matchesSimpleSelector(p))) out.push(child)
          walk(child)
        }
      }
    }
    walk(this)
    return out
  }
  querySelector(selector: string): MiniElement | null { return this.querySelectorAll(selector)[0] ?? null }
}

function installTestEnv({ search = '', origin = 'https://studio.agentrouter.top' } = {}) {
  const prevDoc = globalThis.document, prevWin = globalThis.window, prevNav = globalThis.navigator, prevRO = globalThis.ResizeObserver
  const body = new MiniElement('body')
  const docListeners = new Map<string, Array<(e: unknown) => void>>()
  const winListeners = new Map<string, Array<(e: unknown) => void>>()
  const dispatched: Array<{ type: string; detail: unknown }> = []
  const copiedTexts: string[] = []
  const winObj = {
    innerWidth: 1440, innerHeight: 900, devicePixelRatio: 1,
    location: { origin, search, href: `${origin}/${search}`, pathname: '/' },
    getSelection: () => null,
    addEventListener(type: string, fn: (e: unknown) => void) { const a = winListeners.get(type) ?? []; a.push(fn); winListeners.set(type, a) },
    removeEventListener(type: string, fn: (e: unknown) => void) { const a = winListeners.get(type) ?? []; const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1) },
    dispatchEvent(evt: { type: string; detail?: unknown; [k: string]: unknown }) {
      dispatched.push({ type: evt.type, detail: evt.detail })
      for (const fn of [...(winListeners.get(evt.type) ?? [])]) fn(evt)
      return true
    },
  }
  ;(globalThis as unknown as { document: unknown }).document = {
    body,
    createElement: (tag: string) => new MiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (txt: string) => new MiniTextNode(txt),
    createDocumentFragment: () => new MiniFragment(),
    getElementById: (id: string) => body.querySelector(`#${id}`),
    addEventListener(type: string, fn: (e: unknown) => void) { const a = docListeners.get(type) ?? []; a.push(fn); docListeners.set(type, a) },
    removeEventListener(type: string, fn: (e: unknown) => void) { const a = docListeners.get(type) ?? []; const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1) },
    dispatchEvent(evt: { type: string; [k: string]: unknown }) { for (const fn of [...(docListeners.get(evt.type) ?? [])]) fn(evt); return true },
  }
  ;(globalThis as unknown as { window: unknown }).window = winObj
  ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class { observe() {} disconnect() {} }
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText: async (text: string) => { copiedTexts.push(String(text)) } } },
  })
  return {
    win: winObj, body, dispatched, copiedTexts,
    restore() {
      ;(globalThis as unknown as { document: unknown }).document = prevDoc
      ;(globalThis as unknown as { window: unknown }).window = prevWin
      ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = prevRO
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNav })
    },
  }
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

describe('V5 Canvas Ergonomics: Excel-Native Controls, Universal Fullscreen & Standalone New-Tab Preview', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    syncChatAndPreviewProject({ project: null, files: [], annotations: [], masterDoc: null })
    state.activeReadme = null
    state.activeSpace = 'repo'
    state.activeLeftTab = 'brief'
    state.railCollapsed = false
    state.personalSpaceFiles = []
  })

  it('1. Excel drag column-width resize (52..960px), double-click auto-fit (72..480px) & <colgroup><col> backing', async () => {
    const env = installTestEnv()
    try {
      const longParagraph = '南方电网公司数字电网研究院2027年核心业务系统信创适配与高可用容灾架构详细技术规格说明，涵盖双活机房切换时延指标、数据一致性校验策略与全链路安全审计细则。'.repeat(2)
      const xlsxBytes = await buildXlsxWorkbookBuffer([
        {
          name: '技术规格明细',
          rows: [
            ['序号', '项目名称', '详细技术要求', '预算'],
            ['1', '算力调度平台一期', longParagraph, '1280000'],
            ['2', '数据治理中台', '短说明', '640000'],
          ],
        },
      ])

      const host = new MiniElement('div')
      const handle = await mountV5SpreadsheetViewer(host, {
        file: { id: 'f_ergo', filename: '技术规格明细.xlsx' },
        fetchBuffer: async () => toArrayBuffer(xlsxBytes),
      })

      // <colgroup> contains fixed 44px row-number col + 4 data <col> elements
      const cols = host.querySelectorAll('colgroup col')
      expect(cols).toHaveLength(5)
      expect(cols[0]?.style.width).toBe('44px')

      // Every column letter <th> has a .v5-sheet-col-resizer handle AND preserves letter text
      const letterThs = host.querySelectorAll('.v5-sheet-col-letters th')
      expect(letterThs.map((t) => t.textContent)).toEqual(['', 'A', 'B', 'C', 'D'])
      const resizers = host.querySelectorAll('.v5-sheet-col-resizer')
      expect(resizers).toHaveLength(4)

      // Drag column B (index 1) +140px
      const colBResizer = host.querySelector('[data-col-resizer="1"]')!
      const colBEl = host.querySelector('colgroup col[data-col-idx="1"]')!
      const initialB = handle.getColumnWidth(1) as number
      colBResizer.dispatchEvent({ type: 'pointerdown', clientX: 200, pointerId: 1 })
      expect(colBResizer.classList.contains('is-resizing')).toBe(true)
      expect(env.body.classList.contains('v5-sheet-col-resizing')).toBe(true)

      env.win.dispatchEvent({ type: 'pointermove', clientX: 340 })
      expect(handle.getColumnWidth(1)).toBe(initialB + 140)
      expect(colBEl.style.width).toBe(`${initialB + 140}px`)

      // Clamp to max (960px) and min (52px)
      env.win.dispatchEvent({ type: 'pointermove', clientX: 2500 })
      expect(handle.getColumnWidth(1)).toBe(SHEET_COL_MAX_PX)
      expect(colBEl.style.width).toBe('960px')

      env.win.dispatchEvent({ type: 'pointermove', clientX: -1000 })
      expect(handle.getColumnWidth(1)).toBe(SHEET_COL_MIN_PX)
      expect(colBEl.style.width).toBe('52px')

      env.win.dispatchEvent({ type: 'pointerup' })
      expect(colBResizer.classList.contains('is-resizing')).toBe(false)
      expect(env.body.classList.contains('v5-sheet-col-resizing')).toBe(false)

      // Double-click auto-fit on short col A -> clamped to min 72px
      host.querySelector('[data-col-resizer="0"]')?.dispatchEvent({ type: 'dblclick' })
      expect(handle.getColumnWidth(0)).toBe(SHEET_COL_AUTOFIT_MIN_PX)
      expect(host.querySelector('colgroup col[data-col-idx="0"]')?.style.width).toBe('72px')

      // Double-click auto-fit on ultra-long col C -> clamped to max 480px
      host.querySelector('[data-col-resizer="2"]')?.dispatchEvent({ type: 'dblclick' })
      expect(handle.getColumnWidth(2)).toBe(SHEET_COL_AUTOFIT_MAX_PX)
      expect(host.querySelector('colgroup col[data-col-idx="2"]')?.style.width).toBe('480px')

      // Custom column widths persist across wrap/compact toggle
      host.querySelector('[data-sheet-wrap-mode="compact"]')?.click()
      expect(handle.getColumnWidth(2)).toBe(480)
      expect(host.querySelector('colgroup col[data-col-idx="2"]')?.style.width).toBe('480px')

      handle.destroy()
    } finally {
      env.restore()
    }
  })

  it('2. Excel drag row-height resize (28..480px) & double-click reset to auto', async () => {
    const env = installTestEnv()
    try {
      const host = new MiniElement('div')
      const handle = await mountV5SpreadsheetViewer(host, {
        file: { id: 'f_rows', filename: '行高测试.xlsx' },
        sheets: [{ name: 'Sheet1', rows: [['条目', '内容'], ['A', '第一行'], ['B', '第二行']], merges: [] }],
      })

      const rowNumTds = host.querySelectorAll('tbody td.v5-row-num')
      expect(rowNumTds.map((td) => td.textContent)).toEqual(['2', '3'])
      const rowResizers = host.querySelectorAll('.v5-sheet-row-resizer')
      expect(rowResizers).toHaveLength(2)

      const firstRowTr = host.querySelector('tbody tr[data-sheet-row="0"]')!
      const firstRowHandle = host.querySelector('[data-row-resizer="0"]')!

      // Drag row 0 taller (+90px from 34px baseline -> 124px)
      firstRowHandle.dispatchEvent({ type: 'pointerdown', clientY: 100, pointerId: 2 })
      expect(env.body.classList.contains('v5-sheet-row-resizing')).toBe(true)

      env.win.dispatchEvent({ type: 'pointermove', clientY: 190 })
      expect(firstRowTr.style.height).toBe('124px')
      expect(firstRowTr.classList.contains('has-custom-height')).toBe(true)
      expect(handle.getRowHeight(0)).toBe(124)

      // Clamp to min 28px and max 480px
      env.win.dispatchEvent({ type: 'pointermove', clientY: -200 })
      expect(firstRowTr.style.height).toBe(`${SHEET_ROW_MIN_PX}px`)
      env.win.dispatchEvent({ type: 'pointermove', clientY: 1200 })
      expect(firstRowTr.style.height).toBe(`${SHEET_ROW_MAX_PX}px`)
      env.win.dispatchEvent({ type: 'pointerup' })
      expect(env.body.classList.contains('v5-sheet-row-resizing')).toBe(false)

      // Double-click resets row height cleanly to auto
      firstRowHandle.dispatchEvent({ type: 'dblclick' })
      expect(firstRowTr.style.height).toBe('auto')
      expect(firstRowTr.classList.contains('has-custom-height')).toBe(false)
      expect(handle.getRowHeight(0)).toBeNull()

      handle.destroy()
    } finally {
      env.restore()
    }
  })

  it('3. Excel table zoom controls (50%/75%/100%/125% + −/+), Freeze First Column (`冻结首列`) & Top Cell Detail Bar inspect/expand/copy', async () => {
    const env = installTestEnv()
    try {
      const toasts: Array<{ msg: string; tone: string }> = []
      const multiLineCell = '第一段：核心网节点双活部署要求\n第二段：RPO=0，RTO <= 30 秒，并提供第三方权威机构压测报告作为验收依据。'
      const host = new MiniElement('div')
      const handle = await mountV5SpreadsheetViewer(host, {
        file: { id: 'f_full', filename: '综合台账.xlsx' },
        sheets: [
          {
            name: '预算与规格',
            rows: [
              ['编号', '模块', '规格详述', '金额'],
              ['01', '核心底座', '常规说明', '120000'],
              ['02', '灾备架构', multiLineCell, '240000'],
            ],
            merges: [],
          },
        ],
        onShowToast: (msg: string, tone: string) => toasts.push({ msg, tone }),
      })

      const table = host.querySelector('.v5-sheet-table')!

      // (a) Zoom scale controls (`−` | `100%` | `+` + presets `50%/75%/100%/125%`)
      const colB = host.querySelector('colgroup col[data-col-idx="1"]')!
      const baseColB = handle.getColumnWidth(1) as number
      expect(handle.getZoom()).toBe(1)
      expect(host.querySelector('.v5-sheet-zoom-ctrl .v5-z-pct')?.textContent).toBe('100%')

      host.querySelector('[data-sheet-zoom-preset="50"]')?.click()
      expect(handle.getZoom()).toBe(0.5)
      expect(host.querySelector('.v5-sheet-zoom-ctrl .v5-z-pct')?.textContent).toBe('50%')
      expect(table.style.getPropertyValue('--v5-sheet-zoom')).toBe('0.5')
      expect(colB.style.width).toBe(`${Math.max(26, Math.round(baseColB * 0.5))}px`)
      // Zero CSS transform on table so sticky headers & frozen columns stay unbroken
      expect(table.style.transform).toBeUndefined()

      host.querySelector('[data-sheet-zoom-action="plus"]')?.click()
      expect(handle.getZoom()).toBe(0.75)
      expect(host.querySelector('[data-sheet-zoom-preset="75"]')?.classList.contains('is-active')).toBe(true)

      host.querySelector('[data-sheet-zoom-preset="125"]')?.click()
      expect(handle.getZoom()).toBe(1.25)
      expect(table.style.getPropertyValue('--v5-sheet-zoom')).toBe('1.25')

      host.querySelector('[data-sheet-zoom-action="minus"]')?.click()
      expect(handle.getZoom()).toBe(1)

      // (b) Freeze First Column (`冻结首列`) toggle
      const freezeBtn = host.querySelector('[data-sheet-action="freeze-col1"]')!
      expect(freezeBtn.textContent).toBe('冻结首列')
      expect(table.classList.contains('is-freeze-col1')).toBe(false)

      freezeBtn.click()
      expect(handle.isFreezeCol1()).toBe(true)
      expect(table.classList.contains('is-freeze-col1')).toBe(true)
      expect(freezeBtn.classList.contains('is-active')).toBe(true)
      expect(freezeBtn.getAttribute('aria-pressed')).toBe('true')

      freezeBtn.click()
      expect(handle.isFreezeCol1()).toBe(false)
      expect(table.classList.contains('is-freeze-col1')).toBe(false)

      // (c) Top Cell Detail / Formula Bar right under `.v5-viewer-bar`
      const detailBar = host.querySelector('.v5-sheet-detail-bar')!
      expect(detailBar).toBeTruthy()
      const shellChildren = host.querySelector('.v5-viewer-shell')!.childNodes as MiniElement[]
      expect(shellChildren[0]?.classList.contains('v5-viewer-bar')).toBe(true)
      expect(shellChildren[1]?.classList.contains('v5-sheet-detail-bar')).toBe(true)

      // Click cell C3 (row 1, col 2 -> Excel C3) with long multiline text
      const cellC3 = host.querySelector('td[data-cell-row="1"][data-cell-col="2"]')!
      cellC3.click()
      expect(cellC3.classList.contains('is-cell-sel')).toBe(true)
      expect(detailBar.querySelector('.v5-sheet-detail-ref')?.textContent).toBe('C3')
      expect(detailBar.querySelector('.v5-sheet-detail-value')?.textContent).toBe(multiLineCell)
      expect(handle.getDetailBarState()).toEqual({ cellRef: 'C3', text: multiLineCell })

      // Expand/collapse long cell detail text
      const expandBtn = detailBar.querySelector('[data-sheet-action="expand-detail"]')!
      expect(expandBtn.classList.contains('is-hidden')).toBe(false)
      expandBtn.click()
      expect(detailBar.classList.contains('is-expanded')).toBe(true)
      expect(expandBtn.textContent).toBe('收起')
      expandBtn.click()
      expect(detailBar.classList.contains('is-expanded')).toBe(false)

      // 1-click Copy copies exact untruncated text & shows toast
      const copyBtn = detailBar.querySelector('[data-sheet-action="copy-cell"]')!
      copyBtn.click()
      await new Promise((r) => setTimeout(r, 10))
      expect(env.copiedTexts).toEqual([multiLineCell])
      expect(copyBtn.textContent).toBe('已复制')
      expect(toasts.some((t) => t.msg.includes('C3'))).toBe(true)

      handle.destroy()
    } finally {
      env.restore()
    }
  })

  it('4. mounts Universal Fullscreen (`⛶ 全屏展开` / `Esc` exit) & Open in New Tab (`↗`) across ALL viewers (.xlsx, .docx, .pdf, .pptx, .md, code, image, README & personal space)', async () => {
    const env = installTestEnv({ origin: 'https://studio.agentrouter.top' })
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview-img')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    try {
      const rootEl = new MiniElement('div')
      rootEl.setAttribute('id', 'v5-canvas-root')
      const subbarEl = new MiniElement('div')
      const viewportEl = new MiniElement('div')
      const toastEl = new MiniElement('div')
      env.body.append(rootEl)
      rootEl.append(subbarEl, viewportEl, toastEl)

      const xlsxBytes = await buildXlsxWorkbookBuffer([{ name: '报价', rows: [['项', '值'], ['A', '100']] }])
      const xlsxAb = toArrayBuffer(xlsxBytes)

      syncChatAndPreviewProject({
        project: { id: 'prj_uni', title: '全域全屏验证项目', latestVersion: 'v1.0' },
        files: [
          { id: 'fil_readme', area: 'deliverables', filename: 'README.md' },
          { id: 'fil_xlsx', area: 'inputs', filename: '台账.xlsx' },
          { id: 'fil_docx', area: 'deliverables', filename: '方案.docx' },
          { id: 'fil_pdf', area: 'inputs', filename: '规范.pdf' },
          { id: 'fil_pptx', area: 'inputs', filename: '汇报.pptx' },
          { id: 'fil_md', area: 'working', filename: '设计说明.md' },
          { id: 'fil_json', area: 'working', filename: 'config.json' },
          { id: 'fil_img', area: 'inputs', filename: '架构图.png', mimeType: 'image/png' },
        ],
        annotations: [],
      })
      state.personalSpaceFiles = [{ id: 'psf_sheet', filename: '个人参考表.xlsx' }]

      const ctrl = createV5CanvasController({
        rootEl,
        subbarEl,
        viewportEl,
        toastEl,
        loadPdfJs: async () => ({
          getDocument: () => ({
            promise: Promise.resolve({
              numPages: 1,
              getPage: async () => ({
                getViewport: ({ scale }: { scale: number }) => ({ width: 595 * scale, height: 842 * scale }),
                render: () => ({ promise: Promise.resolve() }),
              }),
              destroy: () => Promise.resolve(),
            }),
          }),
        }),
        apiClient: {
          getProjectReadme: async () => ({ projectId: 'prj_uni', title: '全域全屏验证项目', markdown: '# 简报\n\n正文。', version: 'v1.0' }),
          fetchFileArrayBuffer: async (_pid: string, fid: string) =>
            fid === 'fil_xlsx' ? xlsxAb : fid === 'fil_pdf' ? new Uint8Array([37, 80, 68, 70]).buffer : new Uint8Array([137, 80, 78, 71]).buffer,
          fetchFilePreviewPdfArrayBuffer: async () => { throw Object.assign(new Error('503'), { status: 503 }) },
          fetchFileText: async (_pid: string, fid: string) => (fid === 'fil_json' ? '{"ok":true}' : '# 设计说明\n\n详细内容。'),
          buildFileDownloadUrl: (_pid: string, fid: string) => `/dl/${fid}`,
          fetchPersonalSpaceFileArrayBuffer: async () => xlsxAb,
          fetchPersonalSpaceFileText: async () => '',
          buildPersonalSpaceContentUrl: (fid: string) => `/ps/${fid}`,
        },
      })

      const cases: Array<{ open: () => Promise<unknown>; expectedHref: string }> = [
        {
          open: () => ctrl.openFile('fil_xlsx', { projectId: 'prj_uni' }),
          expectedHref: 'https://studio.agentrouter.top/?project=prj_uni&file=fil_xlsx&standalone=preview',
        },
        {
          open: () => ctrl.openRigidA4Doc('fil_docx', { projectId: 'prj_uni', markdownOverride: '# 方案正文\n\n内容。' }),
          expectedHref: 'https://studio.agentrouter.top/?project=prj_uni&file=fil_docx&standalone=preview',
        },
        {
          open: () => ctrl.openFile('fil_pdf', { projectId: 'prj_uni' }),
          expectedHref: 'https://studio.agentrouter.top/?project=prj_uni&file=fil_pdf&standalone=preview',
        },
        {
          open: () => ctrl.openFile('fil_pptx', { projectId: 'prj_uni' }),
          expectedHref: 'https://studio.agentrouter.top/?project=prj_uni&file=fil_pptx&standalone=preview',
        },
        {
          open: () => ctrl.openFile('fil_md', { projectId: 'prj_uni' }),
          expectedHref: 'https://studio.agentrouter.top/?project=prj_uni&file=fil_md&standalone=preview',
        },
        {
          open: () => ctrl.openFile('fil_json', { projectId: 'prj_uni' }),
          expectedHref: 'https://studio.agentrouter.top/?project=prj_uni&file=fil_json&standalone=preview',
        },
        {
          open: () => ctrl.openFile('fil_img', { projectId: 'prj_uni' }),
          expectedHref: 'https://studio.agentrouter.top/?project=prj_uni&file=fil_img&standalone=preview',
        },
        {
          open: () => ctrl.openBrief('prj_uni'),
          expectedHref: 'https://studio.agentrouter.top/?project=prj_uni&file=fil_readme&standalone=preview',
        },
        {
          open: () => ctrl.openFile('psf_sheet', { space: 'personal' }),
          expectedHref: 'https://studio.agentrouter.top/?project=prj_uni&space=personal&file=psf_sheet&standalone=preview',
        },
      ]

      for (const c of cases) {
        await c.open()
        const fsBtn = viewportEl.querySelector('[data-canvas-action="toggle-fullscreen"]')
        const tabLink = viewportEl.querySelector('[data-canvas-action="open-new-tab"]')
        expect(fsBtn, `fullscreen button missing for ${c.expectedHref}`).toBeTruthy()
        expect(fsBtn?.textContent).toContain('全屏展开')
        expect(tabLink, `new-tab link missing for ${c.expectedHref}`).toBeTruthy()
        expect(tabLink?.href).toBe(c.expectedHref)
        expect(tabLink?.target).toBe('_blank')
        expect(tabLink?.rel).toBe('noopener noreferrer')
      }

      // Toggle Fullscreen ON -> classes added on rootEl & document.body
      const fsBtn = viewportEl.querySelector('[data-canvas-action="toggle-fullscreen"]')!
      fsBtn.click()
      expect(ctrl.isFullscreen()).toBe(true)
      expect(rootEl.classList.contains('is-canvas-fullscreen')).toBe(true)
      expect(env.body.classList.contains('v5-canvas-fullscreen-mode')).toBe(true)
      expect(fsBtn.textContent).toContain('退出全屏')
      expect(fsBtn.getAttribute('aria-pressed')).toBe('true')
      expect(env.dispatched.some((e) => e.type === 'xuzhang:canvas-fullscreen-change')).toBe(true)

      // Escape while an annotation popover is open should NOT exit fullscreen first
      const mockPopover = new MiniElement('div')
      mockPopover.className = 'v5-sel-annot-popover'
      env.body.appendChild(mockPopover)
      env.win.dispatchEvent({ type: 'keydown', key: 'Escape' })
      expect(ctrl.isFullscreen()).toBe(true)
      mockPopover.remove()

      // Escape with no popover exits fullscreen cleanly
      env.win.dispatchEvent({ type: 'keydown', key: 'Escape' })
      expect(ctrl.isFullscreen()).toBe(false)
      expect(rootEl.classList.contains('is-canvas-fullscreen')).toBe(false)
      expect(env.body.classList.contains('v5-canvas-fullscreen-mode')).toBe(false)
      expect(fsBtn.textContent).toContain('全屏展开')

      ctrl.destroy()
    } finally {
      env.restore()
    }
  })

  it('5. boots cleanly in ?standalone=preview mode: activates fullscreen, auto-opens ?file=<id> upon hydration, guards against default openBrief overwrite & exposes 返回完整工作台', async () => {
    const env = installTestEnv({
      origin: 'https://studio.agentrouter.top',
      search: '?project=prj_luo&file=fil_wide_xlsx&standalone=preview',
    })
    try {
      const rootEl = new MiniElement('div')
      rootEl.setAttribute('id', 'v5-canvas-root')
      rootEl.className = 'hidden'
      const subbarEl = new MiniElement('div')
      const viewportEl = new MiniElement('div')
      const toastEl = new MiniElement('div')
      env.body.append(rootEl)
      rootEl.append(subbarEl, viewportEl, toastEl)

      const xlsxBytes = await buildXlsxWorkbookBuffer([
        { name: '宽表清单', rows: [['项目编号', '方案概述'], ['P-01', '全屏独立预览正常加载']] },
      ])

      const ctrl = createV5CanvasController({
        rootEl,
        subbarEl,
        viewportEl,
        toastEl,
        apiClient: {
          getProjectReadme: async () => ({ projectId: 'prj_luo', title: '罗的项目', markdown: '# README', version: 'v0.1' }),
          fetchFileArrayBuffer: async () => toArrayBuffer(xlsxBytes),
          fetchFileText: async () => '',
          buildFileDownloadUrl: (_pid: string, fid: string) => `/dl/${fid}`,
        },
      })

      // Immediately activates fullscreen mode even before state.activeFiles hydrates
      expect(ctrl.isStandaloneMode()).toBe(true)
      expect(ctrl.isFullscreen()).toBe(true)
      expect(rootEl.classList.contains('is-canvas-fullscreen')).toBe(true)
      expect(rootEl.classList.contains('hidden')).toBe(false)
      expect(env.body.classList.contains('v5-canvas-fullscreen-mode')).toBe(true)

      // Hydrate project files later (simulating async api.getProject() completion)
      syncChatAndPreviewProject({
        project: { id: 'prj_luo', title: '罗的项目', latestVersion: 'v0.1' },
        files: [{ id: 'fil_wide_xlsx', area: 'inputs', filename: '宽表清单.xlsx' }],
        annotations: [],
      })
      env.win.dispatchEvent({ type: 'xuzhang:v5-state-sync', detail: { kind: 'project' } })
      await new Promise((r) => setTimeout(r, 20))

      // Automatically opened target Excel file!
      expect(ctrl.getState().file?.id).toBe('fil_wide_xlsx')
      expect(viewportEl.querySelector('.v5-sheet-table')).toBeTruthy()
      expect(viewportEl.textContent).toContain('全屏独立预览正常加载')

      // Subsequent default openBrief('prj_luo') from integration shell MUST NOT overwrite standalone target!
      await ctrl.openBrief('prj_luo')
      expect(ctrl.getState().file?.id).toBe('fil_wide_xlsx')
      expect(viewportEl.querySelector('.v5-sheet-table')).toBeTruthy()

      // Exposes clean "返回完整工作台" button pointing to /?project=prj_luo (without standalone=preview)
      const returnBtn = viewportEl.querySelector('[data-canvas-action="return-workroom"]')
      expect(returnBtn).toBeTruthy()
      expect(returnBtn?.textContent).toContain('返回完整工作台')
      expect(returnBtn?.href).toBe('https://studio.agentrouter.top/?project=prj_luo')
      expect(returnBtn?.href).not.toContain('standalone=preview')
      expect(viewportEl.querySelector('[data-canvas-action="toggle-fullscreen"]')).toBeNull()

      ctrl.destroy()
      expect(env.body.classList.contains('v5-canvas-fullscreen-mode')).toBe(false)
    } finally {
      env.restore()
    }
  })

  it('6. boots standalone preview for personal space (?space=personal&file=<id>&standalone=preview) via lazy listPersonalSpaceFiles fallback', async () => {
    const env = installTestEnv({
      origin: 'https://studio.agentrouter.top',
      search: '?space=personal&file=psf_csv&standalone=preview',
    })
    try {
      const rootEl = new MiniElement('div')
      const subbarEl = new MiniElement('div')
      const viewportEl = new MiniElement('div')
      const toastEl = new MiniElement('div')
      env.body.append(rootEl)

      const listPersonalSpy = vi.fn(async () => ({
        files: [{ id: 'psf_csv', filename: '客户核对表.csv' }],
      }))

      const ctrl = createV5CanvasController({
        rootEl,
        subbarEl,
        viewportEl,
        toastEl,
        apiClient: {
          listPersonalSpaceFiles: listPersonalSpy,
          fetchPersonalSpaceFileArrayBuffer: async () => new TextEncoder().encode('科目,金额\n算力服务,98000\n').buffer,
          fetchPersonalSpaceFileText: async () => '科目,金额\n算力服务,98000\n',
          buildPersonalSpaceContentUrl: (fid: string) => `/ps/${fid}`,
        },
      })

      await new Promise((r) => setTimeout(r, 25))
      expect(listPersonalSpy).toHaveBeenCalledTimes(1)
      expect(ctrl.getState().file?.id).toBe('psf_csv')
      expect(viewportEl.textContent).toContain('算力服务')
      const returnBtn = viewportEl.querySelector('[data-canvas-action="return-workroom"]')
      expect(returnBtn?.href).toBe('https://studio.agentrouter.top/?view=workroom')

      ctrl.destroy()
    } finally {
      env.restore()
    }
  })

  it('7. enforces strict file line budgets, 0 backdrop-filter, 0 innerHTML & required solid-porcelain CSS contracts', async () => {
    const interactionsSrc = await readFile(path.join(WEB_DIR, 'features', 'v5-canvas', 'sheet-interactions.js'), 'utf8')
    const sheetSrc = await readFile(path.join(WEB_DIR, 'features', 'v5-canvas', 'sheet-code-viewers.js'), 'utf8')
    const indexSrc = await readFile(path.join(WEB_DIR, 'features', 'v5-canvas', 'index.js'), 'utf8')
    const cssSrc = await readFile(path.join(WEB_DIR, 'styles', 'features', 'v5-canvas', 'index.css'), 'utf8')

    expect(interactionsSrc.split('\n').length).toBeLessThanOrEqual(450)
    expect(sheetSrc.split('\n').length).toBeLessThanOrEqual(800)
    expect(indexSrc.split('\n').length).toBeLessThanOrEqual(800)
    expect(cssSrc.split('\n').length).toBeLessThanOrEqual(750)

    for (const [label, src] of [
      ['sheet-interactions.js', interactionsSrc],
      ['sheet-code-viewers.js', sheetSrc],
      ['v5-canvas/index.js', indexSrc],
      ['v5-canvas/index.css', cssSrc],
    ] as const) {
      expect(src.toLowerCase(), `${label} must not contain backdrop-filter`).not.toContain('backdrop-filter')
      expect(src, `${label} must not assign innerHTML`).not.toMatch(/\.innerHTML\s*=/)
    }

    // Verify key CSS contracts
    expect(cssSrc).toContain('.v5-sheet-col-resizer')
    expect(cssSrc).toContain('cursor: col-resize')
    expect(cssSrc).toContain('.v5-sheet-row-resizer')
    expect(cssSrc).toContain('cursor: row-resize')
    expect(cssSrc).toContain('.is-freeze-col1')
    expect(cssSrc).toContain('left: 44px')
    expect(cssSrc).toContain('#DCDCE8')
    expect(cssSrc).toContain('#4A429A')
    expect(cssSrc).toContain('.v5-sheet-detail-bar')
    expect(cssSrc).toContain('#v5-canvas-root.is-canvas-fullscreen')
    expect(cssSrc).toContain('body.v5-canvas-fullscreen-mode')
    expect(cssSrc).toContain('z-index: 950')
  })
})
