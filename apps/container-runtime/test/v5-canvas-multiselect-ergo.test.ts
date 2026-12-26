import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { buildXlsxWorkbookBuffer } from '../web/modules/sheet-ooxml.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { state, syncChatAndPreviewProject } from '../web/modules/state.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { mountV5CodeMarkdownViewer, mountV5SpreadsheetViewer } from '../web/features/v5-canvas/sheet-code-viewers.js'
import {
  computeRangesStats,
  expandRangeForMerges,
  quoteTsvCell,
  serializeRangeToTsv,
  serializeWholeSheetToTsv,
  // @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-canvas/sheet-selection.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { mountV5ImageViewer, mountV5PdfViewer } from '../web/features/v5-canvas/pdf-image-viewers.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { mountRigidA4Viewer } from '../web/features/v5-canvas/a4-paper-viewer.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { mountReadmeBriefing } from '../web/features/v5-canvas/readme-briefing.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV5CanvasController } from '../web/features/v5-canvas/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..', 'web')

// ---- Pure-Node DOM Harness with Capture/Bubble + Focus + BoundingRect Support ----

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
  setProperty(name: string, value: string) { this.props.set(name, String(value)); this[name] = String(value) }
  getPropertyValue(name: string) { return this.props.get(name) ?? String(this[name] ?? '') }
}

class MiniElement {
  nodeType = 1
  tagName: string
  id = ''; type = ''; src = ''; alt = ''; href = ''; target = ''; rel = ''; title = ''; value = ''
  disabled = false; hidden = false; tabIndex = -1
  scrollTop = 0; scrollLeft = 0; clientWidth = 640; clientHeight = 420
  offsetWidth = 100; offsetHeight = 34; offsetTop = 0; width = 0; height = 0; naturalWidth = 0; naturalHeight = 0
  customRect: { left: number; top: number; right: number; bottom: number; width: number; height: number } | null = null
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: MiniStyle = new MiniStyle()
  childNodes: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  classList = new MiniClassList()
  private listeners = new Map<string, Array<{ fn: (e: unknown) => void; capture: boolean }>>()
  private _text = ''
  private envRef: { activeElement: MiniElement | null } | null = null
  constructor(tagName: string, envRef: { activeElement: MiniElement | null } | null = null) { this.tagName = tagName.toUpperCase(); this.envRef = envRef }
  get className() { return this.classList.toString() }
  set className(val: string) { this.classList.syncFromString(val) }
  get textContent(): string { return this.childNodes.length === 0 ? this._text : this.childNodes.map((c) => c.textContent).join('') }
  set textContent(val: string) { this._text = String(val ?? ''); this.childNodes = [] }
  setAttribute(name: string, val: string) {
    this.attributes.set(name, String(val))
    if (name === 'id') this.id = String(val)
    if (name === 'tabindex') this.tabIndex = Number(val)
    if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = String(val)
  }
  getAttribute(name: string) { return this.attributes.get(name) ?? null }
  focus() { if (this.envRef) this.envRef.activeElement = this }
  blur() { if (this.envRef && this.envRef.activeElement === this) this.envRef.activeElement = null }
  scrollIntoView() {}
  appendChild<T extends MiniElement | MiniTextNode | MiniFragment>(node: T): T {
    if (node instanceof MiniFragment) { for (const ch of node.childNodes) this.appendChild(ch); node.childNodes = []; return node }
    if (node instanceof MiniElement || node instanceof MiniTextNode) node.parentNode = this
    this.childNodes.push(node as MiniElement | MiniTextNode)
    return node
  }
  append(...nodes: Array<MiniElement | MiniTextNode | MiniFragment | string>) { for (const n of nodes) this.appendChild(typeof n === 'string' ? new MiniTextNode(n) : n) }
  prepend(...nodes: Array<MiniElement | MiniTextNode>) {
    for (let i = nodes.length - 1; i >= 0; i -= 1) { const n = nodes[i]!; if (n.parentNode) n.parentNode.removeChild(n); n.parentNode = this; this.childNodes.unshift(n) }
  }
  removeChild(node: MiniElement | MiniTextNode) { const idx = this.childNodes.indexOf(node); if (idx >= 0) this.childNodes.splice(idx, 1); node.parentNode = null }
  remove() { if (this.parentNode) this.parentNode.removeChild(this) }
  replaceChildren(...nodes: Array<MiniElement | MiniTextNode | MiniFragment | string>) { this.childNodes = []; this._text = ''; this.append(...nodes) }
  addEventListener(type: string, fn: (e: unknown) => void, opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
    const arr = this.listeners.get(type) ?? []; arr.push({ fn, capture }); this.listeners.set(type, arr)
  }
  removeEventListener(type: string, fn: (e: unknown) => void, opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
    const arr = this.listeners.get(type) ?? []; const idx = arr.findIndex((x) => x.fn === fn && x.capture === capture)
    if (idx >= 0) arr.splice(idx, 1)
  }
  dispatchEvent(evt: { type: string; target?: unknown; [k: string]: unknown }) {
    let stopped = false, immStopped = false
    const eventObj = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true }, stopPropagation() { stopped = true }, stopImmediatePropagation() { stopped = true; immStopped = true }, target: this, ...evt }
    const chain: MiniElement[] = []
    for (let cur: MiniElement | null = this; cur; cur = cur.parentNode) chain.push(cur)
    const bubbleTypes = new Set(['click', 'pointerdown', 'contextmenu', 'mouseup', 'keyup', 'keydown', 'mousedown', 'copy'])
    for (const cur of chain) {
      for (const rec of [...(cur.listeners.get(evt.type) ?? [])]) { if (immStopped) break; rec.fn(eventObj) }
      if (stopped || !bubbleTypes.has(evt.type)) break
    }
    return !eventObj.defaultPrevented
  }
  click() { this.dispatchEvent({ type: 'click', target: this }) }
  getBoundingClientRect() {
    if (this.customRect) return this.customRect
    const h = parseFloat(String(this.style.height || '')) || this.offsetHeight
    const w = parseFloat(String(this.style.width || '')) || this.offsetWidth || this.clientWidth
    return { top: this.offsetTop, left: 0, right: w, bottom: this.offsetTop + h, width: w, height: h }
  }
  getContext() { return {} }
  private matchesCompoundSelector(sel: string): boolean {
    let rest = sel.trim()
    if (!rest) return false
    const tagMatch = rest.match(/^([a-z0-9_-]+)/i)
    if (tagMatch) { if (this.tagName.toLowerCase() !== tagMatch[1]!.toLowerCase()) return false; rest = rest.slice(tagMatch[0].length) }
    const idMatch = rest.match(/#([a-z0-9_-]+)/i)
    if (idMatch) { if (this.id !== idMatch[1]) return false; rest = rest.replace(idMatch[0], '') }
    for (const m of rest.matchAll(/\.([a-z0-9_-]+)/gi)) if (!this.classList.contains(m[1]!)) return false
    for (const m of rest.matchAll(/\[([a-z0-9_-]+)(?:="([^"]*)")?\]/gi)) {
      const attrName = m[1] || '', attrVal = m[2]
      const val = attrName.startsWith('data-') ? this.dataset[attrName.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] : this.attributes.get(attrName)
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
      while (cur) { if (cur.matchesCompoundSelector(tokens[i]!)) { matched = true; cur = cur.parentNode; break }; cur = cur.parentNode }
      if (!matched) return false
    }
    return true
  }
  querySelectorAll(selector: string): MiniElement[] {
    const parts = selector.split(',').map((s) => s.trim()).filter(Boolean), out: MiniElement[] = []
    const walk = (node: MiniElement) => { for (const ch of node.childNodes) if (ch instanceof MiniElement) { if (parts.some((p) => ch.matchesSimpleSelector(p))) out.push(ch); walk(ch) } }
    walk(this); return out
  }
  querySelector(selector: string): MiniElement | null { return this.querySelectorAll(selector)[0] ?? null }
}

function installEnv({ width = 1280, height = 800 } = {}) {
  const prevDoc = globalThis.document, prevWin = globalThis.window, prevNav = globalThis.navigator, prevRO = globalThis.ResizeObserver
  const envRef: { activeElement: MiniElement | null } = { activeElement: null }
  const body = new MiniElement('body', envRef)
  const docListeners = new Map<string, Array<{ fn: (e: unknown) => void; capture: boolean }>>()
  const winListeners = new Map<string, Array<{ fn: (e: unknown) => void; capture: boolean }>>()
  const copiedTexts: string[] = []
  const dispatched: Array<{ type: string; detail: unknown }> = []
  let mockSel: unknown = null

  const createEvt = (evt: { type: string; [k: string]: unknown }) => {
    let stopped = false
    let immStopped = false
    const e = {
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true },
      stopPropagation() { stopped = true },
      stopImmediatePropagation() { stopped = true; immStopped = true },
      ...evt,
    }
    return { e, isStopped: () => stopped, isImmStopped: () => immStopped }
  }

  const winObj = {
    innerWidth: width, innerHeight: height, devicePixelRatio: 1,
    location: { origin: 'https://studio.agentrouter.top', search: '', href: 'https://studio.agentrouter.top/', pathname: '/' },
    getSelection: () => mockSel,
    setMockSelection: (s: unknown) => { mockSel = s },
    addEventListener(type: string, fn: (e: unknown) => void, opts?: boolean | { capture?: boolean }) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
      const a = winListeners.get(type) ?? []; a.push({ fn, capture }); winListeners.set(type, a)
    },
    removeEventListener(type: string, fn: (e: unknown) => void, opts?: boolean | { capture?: boolean }) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
      const a = winListeners.get(type) ?? []
      const i = a.findIndex((x) => x.fn === fn && x.capture === capture)
      if (i >= 0) a.splice(i, 1)
    },
    dispatchEvent(evt: { type: string; detail?: unknown; [k: string]: unknown }) {
      dispatched.push({ type: evt.type, detail: evt.detail })
      const { e, isImmStopped } = createEvt(evt)
      for (const rec of [...(winListeners.get(evt.type) ?? [])]) {
        if (isImmStopped()) break
        rec.fn(e)
      }
      return !e.defaultPrevented
    },
  }

  const docObj = {
    body,
    get activeElement() { return envRef.activeElement || body },
    createElement: (tag: string) => new MiniElement(tag, envRef),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag, envRef),
    createTextNode: (txt: string) => new MiniTextNode(txt),
    createDocumentFragment: () => new MiniFragment(),
    getElementById: (id: string) => body.querySelector(`#${id}`),
    addEventListener(type: string, fn: (e: unknown) => void, opts?: boolean | { capture?: boolean }) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
      const a = docListeners.get(type) ?? []; a.push({ fn, capture }); docListeners.set(type, a)
    },
    removeEventListener(type: string, fn: (e: unknown) => void, opts?: boolean | { capture?: boolean }) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
      const a = docListeners.get(type) ?? []
      const i = a.findIndex((x) => x.fn === fn && x.capture === capture)
      if (i >= 0) a.splice(i, 1)
    },
    /** Simulates real DOM keydown dispatch: document capture -> target bubble -> document bubble -> window bubble */
    dispatchKeyDown(key: string, extra: Record<string, unknown> = {}, target: MiniElement | null = null) {
      const { e, isStopped, isImmStopped } = createEvt({ type: 'keydown', key, target: target || envRef.activeElement || body, ...extra })
      const dList = [...(docListeners.get('keydown') ?? [])]
      for (const rec of dList.filter((r) => r.capture)) { if (isImmStopped()) break; rec.fn(e) }
      if (!isStopped() && target) {
        const prev = target.dispatchEvent(e)
        if (!prev) e.defaultPrevented = true
      }
      if (!isStopped()) {
        for (const rec of dList.filter((r) => !r.capture)) { if (isImmStopped()) break; rec.fn(e) }
      }
      if (!isStopped()) {
        for (const rec of [...(winListeners.get('keydown') ?? [])]) { if (isImmStopped()) break; rec.fn(e) }
      }
      return e
    },
  }

  ;(globalThis as unknown as { document: unknown }).document = docObj
  ;(globalThis as unknown as { window: unknown }).window = winObj
  ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class { observe() {} disconnect() {} }
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText: async (txt: string) => { copiedTexts.push(String(txt)) } } },
  })

  return {
    doc: docObj, win: winObj, body, envRef, copiedTexts, dispatched,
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

describe('PR #92 · XuZhang V5 Spreadsheet Multi-Cell Selection & Cross-Viewer Canvas Ergonomics (13 Fixes)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    syncChatAndPreviewProject({ project: null, files: [], annotations: [], masterDoc: null })
    state.activeReadme = null
    state.activeSpace = 'repo'
    state.activeLeftTab = 'brief'
    state.railCollapsed = false
    state.definition = null
  })

  it('1. [P0-1, P1-2] Spreadsheet Multi-Cell Engine: Drag, Shift+Click, Ctrl+Click, Col/Row/Corner, Merge Expansion, Deduplicated Range Stats & Unified Header Selection', async () => {
    const env = installEnv()
    try {
      // Pure helper assertions: merge expansion, RFC-4180 quoting & merge-safe TSV
      expect(quoteTsvCell('普通文本')).toBe('普通文本')
      expect(quoteTsvCell('分布式对象存储\n支持多副本冗余')).toBe('"分布式对象存储\n支持多副本冗余"')
      expect(quoteTsvCell('带"引号"与\t制表符')).toBe('"带""引号""与\t制表符"')

      const expanded = expandRangeForMerges(
        { r1: 1, c1: 0, r2: 1, c2: 2 },
        [{ r1: 1, c1: 0, r2: 2, c2: 0, masterR: 1, masterC: 0 }],
      )
      expect(expanded).toEqual({ r1: 1, c1: 0, r2: 2, c2: 2 })

      const mergeRows = [
        ['阶段', '条目', '金额'],
        ['准备期', '需求调研', '50,000'],
        ['', '方案设计', '80,000'],
      ]
      const gridRowsMeta = [
        { gridRow: 0, globalRow: 0 },
        { gridRow: 1, globalRow: 1 },
        { gridRow: 2, globalRow: 2 },
      ]
      const mergeLookup = new Map([
        ['1,0', { r1: 1, c1: 0, r2: 2, c2: 0, masterR: 1, masterC: 0 }],
        ['2,0', { r1: 1, c1: 0, r2: 2, c2: 0, masterR: 1, masterC: 0 }],
      ])
      expect(serializeRangeToTsv({ r1: 1, c1: 0, r2: 2, c2: 2 }, { gridRows: gridRowsMeta, rawRows: mergeRows, mergeLookup }))
        .toBe('准备期\t需求调研\t50,000\n\t方案设计\t80,000')
      const mStats = computeRangesStats([{ r1: 1, c1: 0, r2: 2, c2: 2 }], { gridRows: gridRowsMeta, rawRows: mergeRows, mergeLookup })
      // 6 visual cells but A2:A3 merged -> 5 unique cells, 5 non-empty, 2 numeric (50k + 80k = 130k, avg 65k)
      expect(mStats).toEqual({ cellCount: 5, nonEmptyCount: 5, numericCount: 2, sum: 130000, avg: 65000 })

      expect(serializeWholeSheetToTsv(mergeRows, 3, [{ s: { r: 1, c: 0 }, e: { r: 2, c: 0 } }]))
        .toBe('阶段\t条目\t金额\n准备期\t需求调研\t50,000\n\t方案设计\t80,000')

      // Live mounted spreadsheet DOM interaction
      const rows = [
        ['2027年采购报价明细'],
        ['序号', '模块', '规格说明', '单价'],
        ['1', '调度引擎', '双活部署', '120,000'],
        ['2', '存储底座', '分布式对象存储\n支持多副本冗余', '85,000'],
        ['3', '安全网关', '零信任接入', '64,000'],
        ['总计', '年度汇总', '', '269,000'],
      ]
      const xlsx = await buildXlsxWorkbookBuffer([{ name: '报价表', rows, merges: ['A1:D1'] }])
      const host = new MiniElement('div', env.envRef)
      env.body.appendChild(host)
      const r1Toasts: string[] = []
      const handle = await mountV5SpreadsheetViewer(host, {
        file: { id: 'f_sheet', filename: '报价表.xlsx' },
        fetchBuffer: async () => toArrayBuffer(xlsx),
        onShowToast: (m: string) => r1Toasts.push(m),
      })

      // Pointer drag B3 -> D5
      const b3 = host.querySelector('td[data-cell-row="0"][data-cell-col="1"]')!
      const d5 = host.querySelector('td[data-cell-row="2"][data-cell-col="3"]')!
      b3.dispatchEvent({ type: 'pointerdown', button: 0, clientX: 120, clientY: 120 })
      env.win.dispatchEvent({ type: 'pointermove', target: d5, clientX: 300, clientY: 220 })
      env.win.dispatchEvent({ type: 'pointerup' })

      expect(host.querySelectorAll('.v5-sheet-table .is-range-sel')).toHaveLength(9)
      expect(host.querySelector('.v5-sheet-detail-ref')?.textContent).toBe('B3:D5')
      expect(host.querySelector('.v5-sheet-detail-copy')?.textContent).toBe('复制区域')
      const summary = host.querySelector('.v5-sheet-tabs-r')?.textContent || ''
      expect(summary).toContain('已选 B3:D5 (3×3)')
      expect(summary).toContain('计数 9')
      expect(summary).toContain('求和 269,000')
      expect(summary).toContain('均值 89,666.67')
      // Single cell D5 does NOT double-count bottom subtotal row (no 538,000!)
      await new Promise((r) => setTimeout(r, 5))
      d5.click()
      const singleText = host.querySelector('.v5-sheet-tabs-r')?.textContent || ''
      expect(singleText).toBe('已选 D5 · 64,000')
      expect(singleText).not.toContain('538,000')

      // Unified Header click clears body .is-cell-sel (0 split-brain!) & Shift+Click spans header+body
      const headerC2 = host.querySelector('thead th[data-header-col="2"]')!
      headerC2.click()
      expect(headerC2.classList.contains('is-cell-sel')).toBe(true)
      expect(host.querySelectorAll('tbody td.is-cell-sel')).toHaveLength(0)
      expect(handle.getDetailBarState().cellRef).toBe('C2')
      d5.dispatchEvent({ type: 'click', shiftKey: true })
      expect(handle.getDetailBarState().cellRef).toBe('C2:D5')

      // Ctrl/Cmd+Click disjoint multi-range + copy toast reports exact total cell count (not last-range dims)
      b3.click()
      d5.dispatchEvent({ type: 'click', ctrlKey: true })
      expect(handle.getDetailBarState().cellRef).toBe('B3, D5')
      const scrollWrapEl = host.querySelector('.v5-sheet-scroll')!
      scrollWrapEl.dispatchEvent({ type: 'keydown', key: 'c', ctrlKey: true })
      await new Promise((r) => setTimeout(r, 15))
      expect(env.copiedTexts[env.copiedTexts.length - 1]).toBe('调度引擎\n64,000')
      expect(r1Toasts[r1Toasts.length - 1]).toContain('共 2 个单元格')

      // Column-letter click, Row-number click, Corner select-all
      host.querySelector('.v5-sheet-col-letters th[data-col-idx="2"]')?.click()
      expect(handle.getDetailBarState().cellRef).toBe('C2:C6')
      host.querySelector('tbody tr[data-sheet-row="1"] td.v5-row-num')?.click()
      expect(handle.getDetailBarState().cellRef).toBe('A4:D4')
      host.querySelector('.v5-sheet-col-letters th.v5-row-corner')?.click()
      expect(host.querySelector('.v5-sheet-table')?.classList.contains('is-all-sel')).toBe(true)
      expect(handle.getDetailBarState().cellRef).toBe('A2:D6')

      // Resizer interaction MUST NOT alter selection
      b3.click()
      host.querySelector('[data-col-resizer="1"]')?.dispatchEvent({ type: 'pointerdown', clientX: 200, pointerId: 1 })
      env.win.dispatchEvent({ type: 'pointerup' })
      expect(handle.getDetailBarState().cellRef).toBe('B3')

      handle.destroy()
    } finally {
      env.restore()
    }
  })

  it('2. [P0-2] Spreadsheet Keyboard Navigation (Arrows, Shift+Arrows, Tab, Home/End, PgDn, Scoped Ctrl+A, Ctrl+C RFC-4180 TSV & Esc collapse)', async () => {
    const env = installEnv()
    try {
      const rows = [
        ['序号', '模块', '规格说明', '单价'],
        ['1', '调度引擎', '双活部署', '120,000'],
        ['2', '存储底座', '分布式对象存储\n支持多副本冗余', '85,000'],
        ['3', '安全网关', '零信任接入', '64,000'],
      ]
      const host = new MiniElement('div', env.envRef)
      env.body.appendChild(host)
      const toasts: string[] = []
      const handle = await mountV5SpreadsheetViewer(host, {
        file: { id: 'f_kbd', filename: '键盘导航.xlsx' },
        sheets: [{ name: 'Sheet1', rows, merges: [] }],
        onShowToast: (m: string) => toasts.push(m),
      })

      const scrollWrap = host.querySelector('.v5-sheet-scroll')!
      expect(scrollWrap.getAttribute('tabindex')).toBe('0')

      const b2 = host.querySelector('td[data-cell-row="0"][data-cell-col="1"]')!
      b2.click()
      expect(env.doc.activeElement).toBe(scrollWrap)
      expect(handle.getDetailBarState().cellRef).toBe('B2')

      // ArrowDown -> B3; Shift+ArrowRight -> B3:C3; Shift+ArrowDown -> B3:C4
      scrollWrap.dispatchEvent({ type: 'keydown', key: 'ArrowDown' })
      expect(handle.getDetailBarState().cellRef).toBe('B3')
      scrollWrap.dispatchEvent({ type: 'keydown', key: 'ArrowRight', shiftKey: true })
      expect(handle.getDetailBarState().cellRef).toBe('B3:C3')
      scrollWrap.dispatchEvent({ type: 'keydown', key: 'ArrowDown', shiftKey: true })
      expect(handle.getDetailBarState().cellRef).toBe('B3:C4')

      // Ctrl+C copies RFC-4180 TSV quoting embedded newline
      scrollWrap.dispatchEvent({ type: 'keydown', key: 'c', ctrlKey: true })
      await new Promise((r) => setTimeout(r, 15))
      expect(env.copiedTexts[env.copiedTexts.length - 1]).toBe(
        '存储底座\t"分布式对象存储\n支持多副本冗余"\n安全网关\t零信任接入',
      )
      expect(toasts.some((t) => t.includes('B3:C4'))).toBe(true)

      // Tab inside range advances active anchor cell without collapsing range
      scrollWrap.dispatchEvent({ type: 'keydown', key: 'Tab' })
      expect(handle.getDetailBarState().cellRef).toBe('B3:C4')
      expect(handle.getSelectedCell()).toEqual({ row: 1, col: 2 })

      // Escape collapses B3:C4 back to single cell anchor
      scrollWrap.dispatchEvent({ type: 'keydown', key: 'Escape' })
      expect(handle.getDetailBarState().cellRef).toBe('C3')

      // Home / End / Ctrl+Home / Ctrl+End / PageDown / Scoped Ctrl+A
      scrollWrap.dispatchEvent({ type: 'keydown', key: 'Home' })
      expect(handle.getDetailBarState().cellRef).toBe('A3')
      scrollWrap.dispatchEvent({ type: 'keydown', key: 'End' })
      expect(handle.getDetailBarState().cellRef).toBe('D3')
      scrollWrap.dispatchEvent({ type: 'keydown', key: 'Home', ctrlKey: true })
      expect(handle.getDetailBarState().cellRef).toBe('A1')
      scrollWrap.dispatchEvent({ type: 'keydown', key: 'End', ctrlKey: true })
      expect(handle.getDetailBarState().cellRef).toBe('D4')
      scrollWrap.dispatchEvent({ type: 'keydown', key: 'PageUp' })
      expect(handle.getDetailBarState().cellRef).toBe('D1')
      scrollWrap.dispatchEvent({ type: 'keydown', key: 'a', ctrlKey: true })
      expect(handle.getDetailBarState().cellRef).toBe('A1:D4')

      handle.destroy()
    } finally {
      env.restore()
    }
  })

  it('3. [P0-3, P0-4, P1-3, P1-4] Spreadsheet Right-Click Menu, Esc Priority Chain in Fullscreen, Focus Hygiene (Space), & Post-Mount 6-Preset Popover Clamping', async () => {
    const env = installEnv({ width: 1280, height: 800 })
    try {
      const rootEl = new MiniElement('div', env.envRef); rootEl.setAttribute('id', 'v5-canvas-root')
      const subbarEl = new MiniElement('div', env.envRef)
      const viewportEl = new MiniElement('div', env.envRef)
      const toastEl = new MiniElement('div', env.envRef)
      env.body.append(rootEl)
      rootEl.append(subbarEl, viewportEl, toastEl)

      state.definition = {
        annotationPresets: [
          { id: 'revise', label: '需修订', intent: 'revise', tone: 'accent' },
          { id: 'verify', label: '待核实', intent: 'verify', tone: 'warn' },
          { id: 'flag_risk', label: '风险标记', intent: 'flag_risk', tone: 'danger' },
          { id: 'approve', label: '已确认', intent: 'approve', tone: 'success' },
          { id: 'p5', label: '缺佐证', intent: 'verify', tone: 'warn' },
          { id: 'p6', label: '核价复核', intent: 'revise', tone: 'accent' },
        ],
      }
      syncChatAndPreviewProject({
        project: { id: 'prj_ergo', title: '操控测试', latestVersion: 'v1.0' },
        files: [
          { id: 'f_xlsx', area: 'inputs', filename: '采购表.xlsx' },
          { id: 'f_a4', area: 'deliverables', filename: '方案.md' },
        ],
        annotations: [],
      })

      const xlsx = await buildXlsxWorkbookBuffer([
        { name: '报价', rows: [['品目', '单价', '数量'], ['GPU', '120000', '2'], ['存储', '85000', '3']] },
      ])

      const ctrl = createV5CanvasController({
        rootEl, subbarEl, viewportEl, toastEl,
        apiClient: {
          fetchFileArrayBuffer: async () => toArrayBuffer(xlsx),
          fetchFileText: async () => '# 方案\n\n第一段核心条款描述。\n',
          buildFileDownloadUrl: (_p: string, f: string) => `/dl/${f}`,
          createAnnotation: async (_p: string, body: unknown) => ({ annotation: { id: 'ann_1', ...(body as object) } }),
        },
      })

      await ctrl.openFile('f_xlsx', { projectId: 'prj_ergo' })
      const a2 = viewportEl.querySelector('td[data-cell-row="0"][data-cell-col="0"]')!
      const c3 = viewportEl.querySelector('td[data-cell-row="1"][data-cell-col="2"]')!
      a2.click()
      c3.dispatchEvent({ type: 'click', shiftKey: true })

      // Right-click inside selected range preserves range & renders full spreadsheet menu
      const b2 = viewportEl.querySelector('td[data-cell-row="0"][data-cell-col="1"]')!
      b2.dispatchEvent({ type: 'contextmenu', clientX: 300, clientY: 260 })
      const ctxMenu = env.body.querySelector('.v5-ctx-menu')!
      expect(ctxMenu).toBeTruthy()
      expect(ctxMenu.querySelectorAll('.v5-ctx-item').map((b) => b.textContent)).toEqual([
        '复制选中区域 (A2:C3)',
        '引用选中区域到对话',
        '添加标记',
        '复制整表 (TSV)',
        '复制文件名',
        '下载原文件',
      ])
      expect(viewportEl.querySelectorAll('.v5-sheet-table .is-range-sel')).toHaveLength(6)

      // Enter Fullscreen via toggle button -> dismisses open overlay AND transfers focus away from toggle button to viewer desk!
      const fsBtn = viewportEl.querySelector('[data-canvas-action="toggle-fullscreen"]')!
      fsBtn.focus()
      fsBtn.click()
      expect(ctrl.isFullscreen()).toBe(true)
      expect(env.body.querySelector('.v5-ctx-menu')).toBeNull()
      expect(env.doc.activeElement).toBe(viewportEl.querySelector('.v5-sheet-scroll'))

      // Esc priority chain in Fullscreen:
      // Layer 1: open ctxMenu -> 1st Esc closes ctxMenu ONLY (range intact, fullscreen stays true!)
      b2.dispatchEvent({ type: 'contextmenu', clientX: 300, clientY: 260 })
      expect(env.body.querySelector('.v5-ctx-menu')).toBeTruthy()
      env.doc.dispatchKeyDown('Escape', {}, viewportEl.querySelector('.v5-sheet-scroll'))
      expect(env.body.querySelector('.v5-ctx-menu')).toBeNull()
      expect(viewportEl.querySelectorAll('.v5-sheet-table .is-range-sel')).toHaveLength(6)
      expect(ctrl.isFullscreen()).toBe(true)

      // Layer 2: 2nd Esc collapses multi-cell range back to anchor (fullscreen STILL stays true!)
      env.doc.dispatchKeyDown('Escape', {}, viewportEl.querySelector('.v5-sheet-scroll'))
      expect(viewportEl.querySelector('.v5-sheet-detail-ref')?.textContent).toBe('A2')
      expect(ctrl.isFullscreen()).toBe(true)

      // Layer 3: 3rd Esc exits Fullscreen!
      env.doc.dispatchKeyDown('Escape', {}, viewportEl.querySelector('.v5-sheet-scroll'))
      expect(ctrl.isFullscreen()).toBe(false)

      // Test 6-preset Annotation Popover post-mount bottom clamping at y=750 on 1280x800 viewport!
      ctrl.setFullscreen(true)
      const origCreate = env.doc.createElement
      env.doc.createElement = (tag: string) => {
        const node = origCreate(tag)
        const origGetRect = node.getBoundingClientRect.bind(node)
        node.getBoundingClientRect = () => {
          if (node.classList.contains('v5-sel-annot-popover')) {
            return { left: 0, top: 0, right: 316, bottom: 251, width: 316, height: 251 }
          }
          return origGetRect()
        }
        return node
      }
      b2.dispatchEvent({ type: 'contextmenu', clientX: 300, clientY: 750 })
      env.body.querySelector('[data-ctx-action="annotate-selection"]')?.click()
      const pop = env.body.querySelector('.v5-sel-annot-popover')!
      expect(pop).toBeTruthy()
      const topPx = parseInt(String(pop.style.top || '9999'), 10)
      expect(topPx + 251).toBeLessThanOrEqual(800 - 10)
      expect(topPx).toBeGreaterThanOrEqual(10)

      // Pressing Escape while focused inside .v5-sel-annot-input closes ONLY popover, keeps Fullscreen!
      const annotInput = pop.querySelector('.v5-sel-annot-input')!
      annotInput.focus()
      env.doc.dispatchKeyDown('Escape', {}, annotInput)
      expect(env.body.querySelector('.v5-sel-annot-popover')).toBeNull()
      expect(ctrl.isFullscreen()).toBe(true)

      ctrl.destroy()
    } finally {
      env.restore()
    }
  })

  it('4. [P0-6, P1-1, P1-7] Clean Code/Markdown/README getFullText(), A4 Code Copy Button & Markdown Table 1-Click TSV Copy', async () => {
    const env = installEnv()
    try {
      const rawCode = 'const a = 1\nconst b = 2\nexport const sum = a + b'
      const codeHost = new MiniElement('div', env.envRef)
      const codeHandle = await mountV5CodeMarkdownViewer(codeHost, {
        file: { id: 'f_js', filename: 'calc.js' },
        rawText: rawCode,
      })
      expect(codeHandle.getFullText()).toBe(rawCode)
      codeHandle.destroy()

      const rawMd = '# 标题\n\n| 指标 | 值 |\n| --- | --- |\n| 可用性 | 99.99% |\n| 延迟 | 120ms |\n\n```js\nconst x = 1\n```\n'
      const mdHost = new MiniElement('div', env.envRef)
      const mdHandle = await mountV5CodeMarkdownViewer(mdHost, {
        file: { id: 'f_md', filename: 'doc.md' },
        rawText: rawMd,
      })
      expect(mdHandle.getFullText()).toBe(rawMd)
      const copyTblBtn = mdHost.querySelector('[data-md-action="copy-table"]')!
      expect(copyTblBtn).toBeTruthy()
      copyTblBtn.click()
      await new Promise((r) => setTimeout(r, 15))
      expect(env.copiedTexts[env.copiedTexts.length - 1]).toBe('指标\t值\n可用性\t99.99%\n延迟\t120ms')
      mdHandle.destroy()

      const readmeHost = new MiniElement('div', env.envRef)
      const readmeHandle = mountReadmeBriefing(readmeHost, {
        projectId: 'p1',
        initialReadme: { projectId: 'p1', markdown: rawMd, version: 'v0.2' },
      })
      expect(readmeHandle.getFullText()).toBe(rawMd)
      readmeHandle.destroy()

      const a4Host = new MiniElement('div', env.envRef)
      const a4Handle = mountRigidA4Viewer(a4Host, {
        filename: 'a4.md',
        markdown: '# 主文档\n\n```ts\nconst ok = true\n```\n',
      })
      const a4CopyBtn = a4Host.querySelector('.v5-a4-code-block [data-a4-action="copy-code"]')!
      expect(a4CopyBtn).toBeTruthy()
      a4CopyBtn.click()
      await new Promise((r) => setTimeout(r, 15))
      expect(env.copiedTexts[env.copiedTexts.length - 1]).toBe('const ok = true')
      expect(a4Handle.getFullText()).not.toContain('复制代码')
      a4Handle.destroy()
    } finally {
      env.restore()
    }
  })

  it('5. [P1-5, P1-6] PDF Mixed-Orientation Scroll Compensation (0px jump), Full-Doc getFullTextAsync() & Ctrl+Wheel Zoom Across PDF/A4/Image/Sheet', async () => {
    const env = installEnv()
    try {
      const pdfHost = new MiniElement('div', env.envRef)
      const pdfHandle = await mountV5PdfViewer(pdfHost, {
        file: { id: 'f_pdf', filename: 'mixed15.pdf' },
        fetchBuffer: async () => new Uint8Array([37, 80, 68, 70]).buffer,
        loadPdfJs: async () => ({
          getDocument: () => ({
            promise: Promise.resolve({
              numPages: 15,
              getPage: async (num: number) => ({
                getViewport: ({ scale }: { scale: number }) =>
                  num === 9 ? { width: 842 * scale, height: 595 * scale } : { width: 595 * scale, height: 842 * scale },
                render: () => ({ promise: Promise.resolve() }),
                getTextContent: async () => ({ items: [{ str: `PAGE_${num}_BODY`, hasEOL: true }] }),
              }),
              destroy: () => Promise.resolve(),
            }),
          }),
        }),
      })
      await new Promise((r) => setTimeout(r, 40))

      // Simulate scrolling down to Page 10 when Page 9 (above viewport) gets probed from portrait -> landscape!
      const pdfDesk = pdfHost.querySelector('.v5-pdf-desk')!
      const allWraps = pdfHost.querySelectorAll('.v5-pdf-page-wrap')
      const p9Wrap = allWraps[8]!
      const p9Box = p9Wrap.querySelector('.v5-pdf-scale-box')!
      const p9HeightBefore = parseFloat(String(p9Box.style.height))
      pdfDesk.scrollTop = 5500
      pdfDesk.customRect = { top: 0, left: 0, right: 640, bottom: 500, width: 640, height: 500 }
      allWraps.forEach((w, idx) => {
        const pg = idx + 1
        w.offsetTop = idx * (p9HeightBefore + 22)
        const relTop = (pg - 10) * (p9HeightBefore + 22) + 40
        w.customRect = { top: relTop, left: 0, right: 500, bottom: relTop + p9HeightBefore, width: 500, height: p9HeightBefore }
      })
      pdfDesk.dispatchEvent({ type: 'scroll' })
      await new Promise((r) => setTimeout(r, 40))
      const p9HeightAfter = parseFloat(String(p9Box.style.height))
      expect(p9HeightAfter).toBeLessThan(p9HeightBefore)
      expect(Math.abs(pdfDesk.scrollTop - (5500 + (p9HeightAfter - p9HeightBefore)))).toBeLessThanOrEqual(2)

      // Full-doc async extraction returns ALL 15 pages!
      const allText = await pdfHandle.getFullTextAsync()
      for (let p = 1; p <= 15; p += 1) expect(allText).toContain(`PAGE_${p}_BODY`)

      // Ctrl+Wheel zoom on PDF & destroy mid-getFullTextAsync returns ''
      const pdfBefore = pdfHandle.getScale()
      pdfDesk.dispatchEvent({ type: 'wheel', ctrlKey: true, deltaY: -120 })
      expect(pdfHandle.getScale()).toBeGreaterThan(pdfBefore)
      pdfHandle.destroy()
      expect(await pdfHandle.getFullTextAsync()).toBe('')

      // Ctrl+Wheel zoom on A4
      const a4Host = new MiniElement('div', env.envRef)
      const a4Handle = mountRigidA4Viewer(a4Host, { filename: 'a.md', markdown: '# Title\n\nBody.' })
      const a4Before = a4Handle.getScale()
      a4Host.querySelector('.v5-a4-desk')!.dispatchEvent({ type: 'wheel', ctrlKey: true, deltaY: -120 })
      expect(a4Handle.getScale()).toBeGreaterThan(a4Before)
      a4Handle.destroy()

      // Ctrl+Wheel zoom on Image
      const imgHost = new MiniElement('div', env.envRef)
      const imgHandle = await mountV5ImageViewer(imgHost, { file: { filename: 'pic.png' }, srcUrl: 'blob:img' })
      const imgBefore = imgHandle.getState().scale
      imgHost.querySelector('.v5-img-desk')!.dispatchEvent({ type: 'wheel', ctrlKey: true, deltaY: -120 })
      expect(imgHandle.getState().scale).toBeGreaterThan(imgBefore)
      imgHandle.destroy()

      // Ctrl+Wheel zoom on Sheet
      const sheetHost = new MiniElement('div', env.envRef)
      const sheetHandle = await mountV5SpreadsheetViewer(sheetHost, {
        file: { filename: 's.xlsx' },
        sheets: [{ name: 'S1', rows: [['A', 'B'], ['1', '2']], merges: [] }],
      })
      const sheetBefore = sheetHandle.getZoom()
      sheetHost.querySelector('.v5-sheet-scroll')!.dispatchEvent({ type: 'wheel', ctrlKey: true, deltaY: -120 })
      expect(sheetHandle.getZoom()).toBeGreaterThan(sheetBefore)
      sheetHandle.destroy()
    } finally {
      env.restore()
    }
  })

  it('6. Enforces hard quality gates across ALL modified/new v5-canvas files (<= 800 lines, CSS <= 750, 0 backdrop-filter, 0 innerHTML, 0 window.confirm)', async () => {
    const checks: Array<[string, number]> = [
      ['features/v5-canvas/sheet-selection.js', 800],
      ['features/v5-canvas/sheet-code-viewers.js', 800],
      ['features/v5-canvas/sheet-interactions.js', 450],
      ['features/v5-canvas/selection-actions.js', 800],
      ['features/v5-canvas/index.js', 800],
      ['features/v5-canvas/pdf-image-viewers.js', 800],
      ['features/v5-canvas/a4-paper-viewer.js', 800],
      ['features/v5-canvas/a4-pagination.js', 800],
      ['features/v5-canvas/readme-briefing.js', 800],
      ['features/v5-canvas/cache.js', 800],
      ['features/v5-canvas/version-history-panel.js', 800],
      ['styles/features/v5-canvas/index.css', 750],
    ]
    for (const [rel, cap] of checks) {
      const src = await readFile(path.join(WEB_DIR, rel), 'utf8')
      expect(src.split('\n').length, `${rel} exceeded ${cap} lines`).toBeLessThanOrEqual(cap)
      expect(src.toLowerCase(), `${rel} must have 0 backdrop-filter`).not.toContain('backdrop-filter')
      expect(src, `${rel} must have 0 innerHTML assignments`).not.toMatch(/\.innerHTML\s*=/)
      expect(src, `${rel} must have 0 window.confirm`).not.toContain('window.confirm')
    }
    const css = await readFile(path.join(WEB_DIR, 'styles/features/v5-canvas/index.css'), 'utf8')
    expect(css).toContain('#F4F1FC')
    expect(css).toContain('#4A429A')
    expect(css).toContain('.is-range-sel')
    expect(css).toContain('.is-freeze-col1 tbody td[data-cell-col="0"].is-range-sel')
    expect(css).toMatch(/\.v5-code-card-head\s*\{[^}]*user-select:\s*none/)
    expect(css).toMatch(/\.v5-code-copy-btn\s*\{[^}]*user-select:\s*none/)
    expect(css).toContain('.v5-a4-code-copy-btn')
    expect(css).toContain('.v5-md-table-copy-btn')
  })
})
