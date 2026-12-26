import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'

import {
  REGION_CAPTURE_COLORS,
  REGION_CAPTURE_TOOLS,
  createRegionCaptureController,
  formatScreenshotFilename,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-stream/region-capture.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '../web')
const JS_PATH = path.join(WEB_DIR, 'features/v5-stream/region-capture.js')
const CSS_PATH = path.join(WEB_DIR, 'styles/features/v5-stream/region-capture.css')

const TEST_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const TEST_PNG_DATA_URL = `data:image/png;base64,${TEST_PNG_B64}`

interface CanvasOp {
  op: string
  args: unknown[]
  strokeStyle?: string
  fillStyle?: string
  composite?: string
  lineWidth?: number
}

class MockCanvasContext2D {
  ops: CanvasOp[] = []
  fillStyle = '#000000'
  strokeStyle = '#000000'
  lineWidth = 1
  lineCap = 'butt'
  lineJoin = 'miter'
  font = '12px sans-serif'
  textBaseline = 'alphabetic'
  globalCompositeOperation = 'source-over'

  save() { this.ops.push({ op: 'save', args: [] }) }
  restore() {
    this.globalCompositeOperation = 'source-over'
    this.ops.push({ op: 'restore', args: [] })
  }
  scale(x: number, y: number) { this.ops.push({ op: 'scale', args: [x, y] }) }
  fillRect(x: number, y: number, w: number, h: number) {
    this.ops.push({ op: 'fillRect', args: [x, y, w, h], fillStyle: this.fillStyle })
  }
  drawImage(...args: unknown[]) { this.ops.push({ op: 'drawImage', args }) }
  beginPath() { this.ops.push({ op: 'beginPath', args: [] }) }
  closePath() { this.ops.push({ op: 'closePath', args: [] }) }
  moveTo(x: number, y: number) { this.ops.push({ op: 'moveTo', args: [x, y] }) }
  lineTo(x: number, y: number) { this.ops.push({ op: 'lineTo', args: [x, y] }) }
  quadraticCurveTo(...args: number[]) { this.ops.push({ op: 'quadraticCurveTo', args }) }
  roundRect(...args: number[]) { this.ops.push({ op: 'roundRect', args }) }
  stroke() {
    this.ops.push({
      op: 'stroke',
      args: [],
      strokeStyle: this.strokeStyle,
      composite: this.globalCompositeOperation,
      lineWidth: this.lineWidth,
    })
  }
  fill() { this.ops.push({ op: 'fill', args: [], fillStyle: this.fillStyle }) }
  fillText(text: string, x: number, y: number, maxWidth?: number) {
    this.ops.push({ op: 'fillText', args: [text, x, y, maxWidth], fillStyle: this.fillStyle })
  }
}

class MiniTextNode {
  nodeType = 3
  textContent: string
  parentNode: MiniElement | null = null
  constructor(text: string) {
    this.textContent = String(text)
  }
}

class MiniClassList {
  private set = new Set<string>()
  syncFromString(str: string) {
    this.set = new Set(String(str || '').split(/\s+/).filter(Boolean))
  }
  add(...tokens: string[]) {
    for (const t of tokens) if (t) this.set.add(t)
  }
  remove(...tokens: string[]) {
    for (const t of tokens) this.set.delete(t)
  }
  toggle(token: string, force?: boolean) {
    const next = force !== undefined ? Boolean(force) : !this.set.has(token)
    if (next) this.set.add(token)
    else this.set.delete(token)
    return next
  }
  contains(token: string) {
    return this.set.has(token)
  }
  toString() {
    return Array.from(this.set).join(' ')
  }
}

class MiniElement {
  nodeType = 1
  tagName: string
  id = ''
  type = ''
  title = ''
  disabled = false
  width = 0
  height = 0
  offsetWidth = 0
  offsetHeight = 0
  clientWidth = 0
  clientHeight = 0
  muted = false
  srcObject: unknown = null
  videoWidth = 0
  videoHeight = 0
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  childNodes: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  classList = new MiniClassList()
  mockRect: { left: number; top: number; right: number; bottom: number; width: number; height: number } | null = null
  ctx2d: MockCanvasContext2D | null = null
  private listeners = new Map<string, Array<(e: unknown) => void>>()
  private _text = ''

  constructor(tagName = 'DIV') {
    this.tagName = tagName.toUpperCase()
    if (this.tagName === 'CANVAS') {
      this.ctx2d = new MockCanvasContext2D()
    }
  }

  get children(): MiniElement[] {
    return this.childNodes.filter((c): c is MiniElement => c instanceof MiniElement)
  }
  get className() {
    return this.classList.toString()
  }
  set className(val: string) {
    this.classList.syncFromString(val)
  }
  get textContent(): string {
    if (this.childNodes.length === 0) return this._text
    return this.childNodes.map((c) => c.textContent).join('')
  }
  set textContent(val: string) {
    this._text = String(val ?? '')
    this.childNodes = []
  }

  setAttribute(name: string, val: string) {
    this.attributes.set(name, String(val))
    if (name === 'id') this.id = String(val)
    if (name === 'class') this.classList.syncFromString(String(val))
    if (name.startsWith('data-')) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
      this.dataset[camel] = String(val)
    }
  }
  getAttribute(name: string) {
    if (name === 'class') return this.className
    return this.attributes.get(name) ?? null
  }
  appendChild<T extends MiniElement | MiniTextNode>(node: T): T {
    node.parentNode = this
    this.childNodes.push(node)
    return node
  }
  removeChild<T extends MiniElement | MiniTextNode>(node: T): T {
    const idx = this.childNodes.indexOf(node)
    if (idx >= 0) {
      this.childNodes.splice(idx, 1)
      node.parentNode = null
    }
    return node
  }
  append(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (const n of nodes) {
      if (typeof n === 'string') this.appendChild(new MiniTextNode(n))
      else if (n) this.appendChild(n)
    }
  }
  replaceChildren(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (const ch of this.childNodes) ch.parentNode = null
    this.childNodes = []
    this._text = ''
    this.append(...nodes)
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    const list = this.listeners.get(type) ?? []
    this.listeners.set(type, list.filter((x) => x !== fn))
  }
  dispatch(type: string, extra: Record<string, unknown> = {}) {
    const evt = {
      type,
      target: this,
      currentTarget: this,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      ...extra,
    }
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(evt)
    return evt
  }
  click() {
    if (this.disabled) return
    this.dispatch('click')
  }
  matches(sel: string): boolean {
    if (sel.startsWith('.')) return this.classList.contains(sel.slice(1))
    if (sel.startsWith('#')) return this.id === sel.slice(1)
    return this.tagName === sel.toUpperCase()
  }
  closest(sel: string): MiniElement | null {
    let cur: MiniElement | null = this
    while (cur) {
      if (cur.matches(sel)) return cur
      cur = cur.parentNode
    }
    return null
  }
  cloneNode(deep = false): MiniElement {
    const copy = new MiniElement(this.tagName)
    copy.id = this.id
    copy.className = this.className
    copy.style = { ...this.style }
    for (const [k, v] of this.attributes.entries()) copy.setAttribute(k, v)
    if (deep) {
      for (const ch of this.childNodes) {
        if (ch instanceof MiniElement) copy.appendChild(ch.cloneNode(true))
        else copy.appendChild(new MiniTextNode(ch.textContent))
      }
    }
    return copy
  }
  getBoundingClientRect() {
    return this.mockRect ?? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }
  }
  getContext(kind: string) {
    return kind === '2d' ? this.ctx2d : null
  }
  toDataURL(mime = 'image/png') {
    return mime === 'image/png' ? TEST_PNG_DATA_URL : ''
  }
  toBlob(cb: (blob: Blob | null) => void, mime = 'image/png') {
    const bytes = new Uint8Array(Buffer.from(TEST_PNG_B64, 'base64'))
    cb(new Blob([bytes], { type: mime }))
  }
  async play() {
    return undefined
  }
  findAll(predicate: (el: MiniElement) => boolean): MiniElement[] {
    const out: MiniElement[] = []
    const walk = (node: MiniElement) => {
      if (predicate(node)) out.push(node)
      for (const ch of node.childNodes) {
        if (ch instanceof MiniElement) walk(ch)
      }
    }
    walk(this)
    return out
  }
  querySelectorAll(selector: string): MiniElement[] {
    const parts = selector.split(',').map((s) => s.trim()).filter(Boolean)
    const seen = new Set<MiniElement>()
    const out: MiniElement[] = []
    for (const sel of parts) {
      let matches: MiniElement[] = []
      const attrEq = sel.match(/^\[([a-z0-9_-]+)=["']([^"']+)["']\]$/i)
      if (attrEq) {
        const attr = attrEq[1]!
        const val = attrEq[2]!
        const camel = attr.startsWith('data-')
          ? attr.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
          : null
        matches = this.findAll(
          (el) => el.getAttribute(attr) === val || (camel !== null && el.dataset[camel] === val),
        )
      } else if (sel.startsWith('.')) {
        matches = this.findAll((el) => el.classList.contains(sel.slice(1)))
      } else if (sel.startsWith('#')) {
        matches = this.findAll((el) => el.id === sel.slice(1))
      } else {
        const upper = sel.toUpperCase()
        matches = this.findAll((el) => el.tagName === upper)
      }
      for (const m of matches) {
        if (!seen.has(m)) {
          seen.add(m)
          out.push(m)
        }
      }
    }
    return out
  }
  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

function createMockEnv({ innerWidth = 1280, innerHeight = 800, devicePixelRatio = 2 } = {}) {
  const createdCanvases: MiniElement[] = []
  const docListeners = new Map<string, Array<(e: unknown) => void>>()
  const winListeners = new Map<string, Array<(e: unknown) => void>>()

  const body = new MiniElement('body')
  const documentElement = new MiniElement('html')
  documentElement.clientWidth = innerWidth
  documentElement.clientHeight = innerHeight

  const doc = {
    body,
    documentElement,
    styleSheets: [] as unknown[],
    createElement(tag: string) {
      const el = new MiniElement(tag)
      if (tag.toLowerCase() === 'canvas') createdCanvases.push(el)
      return el
    },
    createElementNS(_ns: string, tag: string) {
      return new MiniElement(tag)
    },
    querySelector(sel: string) {
      return body.querySelector(sel)
    },
    querySelectorAll(sel: string) {
      return body.querySelectorAll(sel)
    },
    addEventListener(type: string, fn: (e: unknown) => void) {
      const list = docListeners.get(type) ?? []
      list.push(fn)
      docListeners.set(type, list)
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      const list = docListeners.get(type) ?? []
      docListeners.set(type, list.filter((x) => x !== fn))
    },
    dispatchKeyDown(extra: Record<string, unknown>) {
      const evt = {
        type: 'keydown',
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        ...extra,
      }
      for (const fn of [...(docListeners.get('keydown') ?? [])]) fn(evt)
      return evt
    },
    listenerCount(type: string) {
      return (docListeners.get(type) ?? []).length
    },
  }

  const win = {
    innerWidth,
    innerHeight,
    devicePixelRatio,
    scrollX: 0,
    scrollY: 0,
    Blob,
    File,
    navigator: {} as Record<string, unknown>,
    getComputedStyle: () => ({ fontSize: '14px', fontWeight: '600', color: '#181725' }),
    addEventListener(type: string, fn: (e: unknown) => void) {
      const list = winListeners.get(type) ?? []
      list.push(fn)
      winListeners.set(type, list)
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      const list = winListeners.get(type) ?? []
      winListeners.set(type, list.filter((x) => x !== fn))
    },
    dispatch(type: string, extra: Record<string, unknown> = {}) {
      const evt = { type, preventDefault: vi.fn(), stopPropagation: vi.fn(), ...extra }
      for (const fn of [...(winListeners.get(type) ?? [])]) fn(evt)
      return evt
    },
    listenerCount(type: string) {
      return (winListeners.get(type) ?? []).length
    },
  }

  return { doc, win, body, createdCanvases }
}

function dragSelect(
  overlay: MiniElement,
  win: ReturnType<typeof createMockEnv>['win'],
  x1: number,
  y1: number,
  x2: number,
  y2: number,
) {
  overlay.dispatch('mousedown', { button: 0, clientX: x1, clientY: y1, target: overlay })
  win.dispatch('mousemove', { clientX: x2, clientY: y2 })
  win.dispatch('mouseup', { clientX: x2, clientY: y2 })
}

function braceBalance(css: string): number {
  const bare = css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, '""')
  let depth = 0
  for (const ch of bare) {
    if (ch === '{') depth += 1
    else if (ch === '}') depth -= 1
    if (depth < 0) return -1
  }
  return depth
}

describe('V5 C1 Single-Path Region Screenshot & Vector Markup (region-capture)', () => {
  it('enforces strict file budgets, zero innerHTML, zero backdrop-filter, balanced CSS, and zero feedback fork', async () => {
    const [jsSrc, cssSrc] = await Promise.all([readFile(JS_PATH, 'utf8'), readFile(CSS_PATH, 'utf8')])

    const jsLines = jsSrc.trimEnd().split('\n').length
    const cssLines = cssSrc.trimEnd().split('\n').length
    expect(jsLines, 'region-capture.js must be <= 600 lines').toBeLessThanOrEqual(600)
    expect(cssLines, 'region-capture.css must be <= 300 lines').toBeLessThanOrEqual(300)
    expect(jsSrc.endsWith('\n')).toBe(true)
    expect(cssSrc.endsWith('\n')).toBe(true)
    expect(braceBalance(cssSrc)).toBe(0)

    expect(jsSrc).not.toMatch(/\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML|document\.write/)
    expect(jsSrc.toLowerCase()).not.toContain('backdrop-filter')
    expect(jsSrc).not.toContain('backdropFilter')
    expect(cssSrc.toLowerCase()).not.toContain('backdrop-filter')

    expect(cssSrc).toContain('rgba(24, 23, 37, 0.28)')
    expect(jsSrc).not.toContain('附带到反馈')
    expect(jsSrc).not.toContain('发送到对话')
    expect(REGION_CAPTURE_TOOLS).toEqual(['rect', 'arrow', 'highlight'])
    expect(REGION_CAPTURE_COLORS).toEqual({ indigo: '#4A429A', crimson: '#D94848' })
  })

  it('formats screenshot filenames deterministically as screenshot-YYYYMMDD-HHmmss.png', () => {
    const d = new Date(2026, 11, 26, 9, 4, 7)
    expect(formatScreenshotFilename(d)).toBe('screenshot-20261226-090407.png')
  })

  it('mounts 4 crisp solid-alpha scrim panes around dragged region with exact geometry and live dimension pill', () => {
    const { doc, win, body } = createMockEnv({ innerWidth: 1280, innerHeight: 800 })
    const ctrl = createRegionCaptureController({ doc, win })

    expect(ctrl.isOpen()).toBe(false)
    expect(ctrl.open()).toBe(true)
    expect(ctrl.isOpen()).toBe(true)

    // Re-opening while open does not mount a duplicate overlay
    ctrl.open()
    expect(body.querySelectorAll('.v5-rc-overlay')).toHaveLength(1)

    const overlay = body.querySelector('.v5-rc-overlay')!
    const scrimTop = overlay.querySelector('[data-scrim="top"]')!
    const scrimBot = overlay.querySelector('[data-scrim="bottom"]')!
    const scrimLeft = overlay.querySelector('[data-scrim="left"]')!
    const scrimRight = overlay.querySelector('[data-scrim="right"]')!

    // Idle state: top scrim spans full viewport, other 3 hidden
    expect(scrimTop.style.width).toBe('1280px')
    expect(scrimTop.style.height).toBe('800px')
    expect(scrimTop.style.background).toBe('rgba(24, 23, 37, 0.28)')
    expect(scrimBot.style.display).toBe('none')
    expect(scrimLeft.style.display).toBe('none')
    expect(scrimRight.style.display).toBe('none')

    // Drag selection: (200, 140) -> (620, 400) => 420 x 260 px
    dragSelect(overlay, win, 200, 140, 620, 400)

    const box = overlay.querySelector('.v5-rc-box')!
    expect(box.classList.contains('hidden')).toBe(false)
    expect(box.style.left).toBe('200px')
    expect(box.style.top).toBe('140px')
    expect(box.style.width).toBe('420px')
    expect(box.style.height).toBe('260px')

    // Exact 4-pane zero-blur scrim layout surrounding (200, 140, 420, 260)
    expect(scrimTop.style).toMatchObject({ left: '0px', top: '0px', width: '1280px', height: '140px', background: 'rgba(24, 23, 37, 0.28)' })
    expect(scrimBot.style).toMatchObject({ left: '0px', top: '400px', width: '1280px', height: '400px', background: 'rgba(24, 23, 37, 0.28)' })
    expect(scrimLeft.style).toMatchObject({ left: '0px', top: '140px', width: '200px', height: '260px', background: 'rgba(24, 23, 37, 0.28)' })
    expect(scrimRight.style).toMatchObject({ left: '620px', top: '140px', width: '660px', height: '260px', background: 'rgba(24, 23, 37, 0.28)' })
    for (const pane of [scrimTop, scrimBot, scrimLeft, scrimRight]) {
      expect(pane.style.backdropFilter).toBeUndefined()
    }

    // Live dimension badge & top guide readout
    expect(overlay.querySelector('.v5-rc-dim-badge')!.textContent).toBe('420 × 260 px')
    expect(overlay.querySelector('.v5-rc-guide-dim')!.textContent).toBe('420 × 260 px')

    // Toolbar positioned cleanly below selection
    const toolbarWrap = overlay.querySelector('.v5-rc-toolbar-wrap')!
    expect(toolbarWrap.classList.contains('hidden')).toBe(false)
    expect(toolbarWrap.dataset.placement).toBe('below')
    expect(toolbarWrap.style.top).toBe('410px')

    // Reverse drag near bottom edge flips toolbar ABOVE selection
    dragSelect(overlay, win, 900, 760, 500, 620)
    expect(box.style.left).toBe('500px')
    expect(box.style.top).toBe('620px')
    expect(box.style.width).toBe('400px')
    expect(box.style.height).toBe('140px')
    expect(toolbarWrap.dataset.placement).toBe('above')

    // Tiny accidental click (< 16px) returns cleanly to idle without toolbar
    dragSelect(overlay, win, 100, 100, 105, 106)
    expect(box.classList.contains('hidden')).toBe(true)
    expect(toolbarWrap.classList.contains('hidden')).toBe(true)

    ctrl.destroy()
  })

  it('supports rect, arrow, highlight multiply stroke, color toggle, undo stack, reselect, and single unified submit CTA', () => {
    const { doc, win, body } = createMockEnv()
    const ctrl = createRegionCaptureController({ doc, win })
    ctrl.open()

    const overlay = body.querySelector('.v5-rc-overlay')!
    dragSelect(overlay, win, 100, 100, 520, 360)

    // Single unified primary CTA only — ZERO feedback fork!
    const primaryBtns = overlay.querySelectorAll('.v5-rc-primary')
    expect(primaryBtns).toHaveLength(1)
    expect(primaryBtns[0]!.textContent).toBe('放入对话')
    expect(overlay.querySelector('.v5-rc-toolbar-hint')!.textContent).toBe(
      '放入对话后，可直接让 Agent 处理或代提反馈',
    )
    expect(overlay.textContent).not.toContain('附带到反馈')

    const undoBtn = overlay.querySelector('[data-action="undo"]')!
    expect(undoBtn.disabled).toBe(true)

    // 1. Default tool is rect with #4A429A
    dragSelect(overlay, win, 140, 140, 280, 220)
    const svg = overlay.querySelector('.v5-rc-annot-svg')!
    expect(svg.querySelectorAll('[data-annot-tool="rect"]')).toHaveLength(1)
    expect(svg.querySelector('[data-annot-tool="rect"]')!.getAttribute('stroke')).toBe('#4A429A')
    expect(undoBtn.disabled).toBe(false)

    // 2. Toggle color to #D94848 and switch to arrow
    overlay.querySelector('[data-color="#D94848"]')!.click()
    overlay.querySelector('[data-tool="arrow"]')!.click()
    dragSelect(overlay, win, 360, 260, 290, 190)
    const arrowEl = svg.querySelector('[data-annot-tool="arrow"]')!
    expect(arrowEl).not.toBeNull()
    expect(arrowEl.getAttribute('stroke')).toBe('#D94848')
    expect(arrowEl.getAttribute('marker-end')).toBe('url(#v5-rc-ah-crimson)')

    // 3. Switch to highlight and drag multi-point stroke
    overlay.querySelector('[data-tool="highlight"]')!.click()
    overlay.dispatch('mousedown', { button: 0, clientX: 130, clientY: 280, target: overlay })
    win.dispatch('mousemove', { clientX: 240, clientY: 282 })
    win.dispatch('mousemove', { clientX: 350, clientY: 280 })
    win.dispatch('mouseup', { clientX: 350, clientY: 280 })
    const hlEl = svg.querySelector('[data-annot-tool="highlight"]')!
    expect(hlEl).not.toBeNull()
    expect(hlEl.style.mixBlendMode).toBe('multiply')
    expect(hlEl.getAttribute('points')!.split(' ').length).toBeGreaterThanOrEqual(3)

    // 4. Undo pops highlight -> arrow (via Ctrl+Z) -> rect (via button), then disables
    undoBtn.click()
    expect(svg.querySelectorAll('[data-annot-tool="highlight"]')).toHaveLength(0)
    expect(svg.querySelectorAll('[data-annot-tool="arrow"]')).toHaveLength(1)

    doc.dispatchKeyDown({ key: 'z', ctrlKey: true })
    expect(svg.querySelectorAll('[data-annot-tool="arrow"]')).toHaveLength(0)
    expect(svg.querySelectorAll('[data-annot-tool="rect"]')).toHaveLength(1)

    undoBtn.click()
    expect(svg.querySelectorAll('[data-annot-tool="rect"]')).toHaveLength(0)
    expect(undoBtn.disabled).toBe(true)

    // 5. Reselect clears selection and returns to idle scrim
    dragSelect(overlay, win, 150, 150, 250, 220)
    expect(svg.querySelectorAll('[data-annot-tool="highlight"]')).toHaveLength(1)
    overlay.querySelector('[data-action="reselect"]')!.click()
    expect(overlay.querySelector('.v5-rc-box')!.classList.contains('hidden')).toBe(true)
    expect(overlay.querySelector('.v5-rc-toolbar-wrap')!.classList.contains('hidden')).toBe(true)
    expect(undoBtn.disabled).toBe(true)

    ctrl.destroy()
  })

  it('captures cropped viewport + composites vector annotations and emits crisp PNG File via 放入对话', async () => {
    const { doc, win, body, createdCanvases } = createMockEnv({ innerWidth: 1280, innerHeight: 800, devicePixelRatio: 2 })
    const fakeViewportCanvas = new MiniElement('canvas')
    fakeViewportCanvas.width = 2560
    fakeViewportCanvas.height = 1600

    const captureViewportCanvas = vi.fn(async () => fakeViewportCanvas)
    const onCapturedFile = vi.fn()

    const ctrl = createRegionCaptureController({
      doc,
      win,
      captureViewportCanvas,
      onCapturedFile,
    })

    ctrl.open()
    const overlay = body.querySelector('.v5-rc-overlay')!
    dragSelect(overlay, win, 200, 140, 620, 400) // 420 x 260

    // Draw one rect (#4A429A), one arrow (#D94848), and one highlight
    dragSelect(overlay, win, 230, 170, 360, 240)
    overlay.querySelector('[data-color="#D94848"]')!.click()
    overlay.querySelector('[data-tool="arrow"]')!.click()
    dragSelect(overlay, win, 420, 300, 365, 245)
    overlay.querySelector('[data-tool="highlight"]')!.click()
    dragSelect(overlay, win, 220, 320, 500, 320)

    // Click single primary CTA: 放入对话
    overlay.querySelector('[data-action="confirm"]')!.click()
    await vi.waitFor(() => {
      expect(onCapturedFile).toHaveBeenCalledTimes(1)
    })

    // Overlay cleanly torn down & global listeners detached
    expect(ctrl.isOpen()).toBe(false)
    expect(body.querySelector('.v5-rc-overlay')).toBeNull()
    expect(win.listenerCount('mousemove')).toBe(0)
    expect(win.listenerCount('mouseup')).toBe(0)
    expect(doc.listenerCount('keydown')).toBe(0)

    // Viewport capture called with exact cropped region geometry
    expect(captureViewportCanvas).toHaveBeenCalledWith(
      { x: 200, y: 140, width: 420, height: 260 },
      { viewport: { width: 1280, height: 800 }, dpr: 2 },
    )

    // Output canvas cropped from 2x viewport (400, 280, 840, 520) -> (0, 0, 420, 260) and rendered all 3 annotations
    const outCanvas = createdCanvases[createdCanvases.length - 1]!
    expect(outCanvas.width).toBe(840)
    expect(outCanvas.height).toBe(520)
    const ops = outCanvas.ctx2d!.ops
    const viewportDraw = ops.find((o) => o.op === 'drawImage' && o.args[0] === fakeViewportCanvas)
    expect(viewportDraw?.args).toEqual([fakeViewportCanvas, 400, 280, 840, 520, 0, 0, 420, 260])
    expect(ops.some((o) => o.op === 'stroke' && o.strokeStyle === '#4A429A')).toBe(true)
    expect(ops.some((o) => o.op === 'fill' && o.fillStyle === '#D94848')).toBe(true)
    expect(ops.some((o) => o.op === 'stroke' && o.composite === 'multiply')).toBe(true)

    // Verify emitted File + metadata contract
    const [file, meta] = onCapturedFile.mock.calls[0]!
    expect(file).toBeInstanceOf(File)
    expect(file.name).toMatch(/^screenshot-\d{8}-\d{6}\.png$/)
    expect(file.type).toBe('image/png')
    expect(file.size).toBeGreaterThan(0)
    const header = new Uint8Array(await file.arrayBuffer()).slice(0, 8)
    expect(Array.from(header)).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    expect(meta).toEqual({
      previewUrl: TEST_PNG_DATA_URL,
      width: 420,
      height: 260,
    })

    ctrl.destroy()
  })

  it('Tier 1 gracefully composites visible PDF.js canvases + DOM text when captureViewportCanvas rejects or is omitted', async () => {
    const { doc, win, body, createdCanvases } = createMockEnv({ innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1 })

    // Simulate a rendered PDF.js page canvas & a heading inside the selection region
    const pdfCanvas = new MiniElement('canvas')
    pdfCanvas.width = 1000
    pdfCanvas.height = 1200
    pdfCanvas.mockRect = { left: 150, top: 100, right: 650, bottom: 700, width: 500, height: 600 }
    body.appendChild(pdfCanvas)

    const heading = new MiniElement('h2')
    heading.textContent = '4.2 运维 SLA 指标承诺'
    heading.mockRect = { left: 210, top: 160, right: 480, bottom: 186, width: 270, height: 26 }
    body.appendChild(heading)

    const onCapturedFile = vi.fn()
    const ctrl = createRegionCaptureController({
      doc,
      win,
      captureViewportCanvas: async () => {
        throw new Error('simulated upstream capture error')
      },
      onCapturedFile,
    })

    ctrl.open()
    const overlay = body.querySelector('.v5-rc-overlay')!
    dragSelect(overlay, win, 200, 140, 500, 340) // 300 x 200
    overlay.querySelector('[data-action="confirm"]')!.click()

    await vi.waitFor(() => {
      expect(onCapturedFile).toHaveBeenCalledTimes(1)
    })

    const outCanvas = createdCanvases[createdCanvases.length - 1]!
    const ops = outCanvas.ctx2d!.ops
    // PDF.js canvas intersection (200..500, 140..340) mapped at 2x native canvas scale -> sx=100, sy=80, sw=600, sh=400
    const pdfDraw = ops.find((o) => o.op === 'drawImage' && o.args[0] === pdfCanvas)
    expect(pdfDraw?.args).toEqual([pdfCanvas, 100, 80, 600, 400, 0, 0, 300, 200])
    expect(ops.some((o) => o.op === 'fillText' && o.args[0] === '4.2 运维 SLA 指标承诺')).toBe(true)

    const [file, meta] = onCapturedFile.mock.calls[0]!
    expect(file).toBeInstanceOf(File)
    expect(meta.width).toBe(300)
    expect(meta.height).toBe(200)
  })

  it('handles optional getDisplayMedia permission denial cleanly without unhandled rejections and stops tracks', async () => {
    const { doc, win, body } = createMockEnv()
    const stopTrack = vi.fn()
    const getDisplayMedia = vi
      .fn()
      .mockRejectedValueOnce(new Error('NotAllowedError'))
      .mockResolvedValueOnce({ getTracks: () => [{ stop: stopTrack }] })
    win.navigator = { mediaDevices: { getDisplayMedia } }

    const onCapturedFile = vi.fn()
    const ctrl = createRegionCaptureController({
      doc,
      win,
      allowDisplayMedia: true,
      onCapturedFile,
    })

    // First attempt: getDisplayMedia rejects -> gracefully falls back to Tier 1 PNG emission
    ctrl.open()
    dragSelect(body.querySelector('.v5-rc-overlay')!, win, 100, 100, 320, 260)
    body.querySelector('[data-action="confirm"]')!.click()
    await vi.waitFor(() => expect(onCapturedFile).toHaveBeenCalledTimes(1))
    expect(getDisplayMedia).toHaveBeenCalledWith({
      video: { preferCurrentTab: true },
      audio: false,
      preferCurrentTab: true,
    })

    // Second attempt: stream returned -> tracks always stopped in finally
    ctrl.open()
    dragSelect(body.querySelector('.v5-rc-overlay')!, win, 120, 120, 340, 280)
    body.querySelector('[data-action="confirm"]')!.click()
    await vi.waitFor(() => expect(onCapturedFile).toHaveBeenCalledTimes(2))
    expect(stopTrack).toHaveBeenCalledTimes(1)
  })

  it('cancels cleanly on Esc, 取消, and top 退出 with complete DOM & listener teardown and safe destroy()', () => {
    const { doc, win, body } = createMockEnv()
    const onCancel = vi.fn()
    const ctrl = createRegionCaptureController({ doc, win, onCancel })

    // 1. Escape cancel
    ctrl.open()
    expect(win.listenerCount('mousemove')).toBe(1)
    expect(doc.listenerCount('keydown')).toBe(1)
    const escEvt = doc.dispatchKeyDown({ key: 'Escape' })
    expect(escEvt.preventDefault).toHaveBeenCalled()
    expect(ctrl.isOpen()).toBe(false)
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(body.querySelector('.v5-rc-overlay')).toBeNull()
    expect(win.listenerCount('mousemove')).toBe(0)
    expect(win.listenerCount('mouseup')).toBe(0)
    expect(win.listenerCount('resize')).toBe(0)
    expect(doc.listenerCount('keydown')).toBe(0)

    // 2. Toolbar 取消 button
    ctrl.open()
    dragSelect(body.querySelector('.v5-rc-overlay')!, win, 120, 120, 400, 300)
    body.querySelector('[data-action="cancel"]')!.click()
    expect(ctrl.isOpen()).toBe(false)
    expect(onCancel).toHaveBeenCalledTimes(2)
    expect(body.querySelector('.v5-rc-overlay')).toBeNull()

    // 3. Top guide 退出 button
    ctrl.open()
    body.querySelector('[data-action="cancel-top"]')!.click()
    expect(ctrl.isOpen()).toBe(false)
    expect(onCancel).toHaveBeenCalledTimes(3)

    // 4. destroy() tears down active overlay and prevents future open()
    ctrl.open()
    expect(ctrl.isOpen()).toBe(true)
    ctrl.destroy()
    expect(ctrl.isOpen()).toBe(false)
    expect(body.querySelector('.v5-rc-overlay')).toBeNull()
    expect(ctrl.open()).toBe(false)
    expect(ctrl.isOpen()).toBe(false)
  })

  it('Tier 1 renders SVG foreignObject snapshot while stripping overlay/scripts and falls back cleanly on cross-origin taint', async () => {
    const { doc, win, body, createdCanvases } = createMockEnv({ innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1 })
    const scriptNode = new MiniElement('script')
    scriptNode.textContent = 'alert(1)'
    const para = new MiniElement('p')
    para.textContent = '投标保证金条款核查通过'
    para.mockRect = { left: 120, top: 120, right: 360, bottom: 144, width: 240, height: 24 }
    body.append(scriptNode, para)

    // Mix one readable stylesheet and one cross-origin stylesheet throwing SecurityError
    doc.styleSheets = [
      { cssRules: [{ cssText: '.v5-a4-sheet { color: #181725; }' }] },
      {
        get cssRules() {
          throw new Error('SecurityError: cross-origin stylesheet')
        },
      },
    ]

    let lastSerializedSvg: MiniElement | null = null
    class FakeXMLSerializer {
      serializeToString(node: MiniElement) {
        lastSerializedSvg = node
        return '<svg xmlns="http://www.w3.org/2000/svg"></svg>'
      }
    }
    class FakeImage {
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(_val: string) {
        queueMicrotask(() => this.onload?.())
      }
    }
    Object.assign(win, { XMLSerializer: FakeXMLSerializer, Image: FakeImage })

    const onCapturedFile = vi.fn()
    const ctrl = createRegionCaptureController({ doc, win, onCapturedFile })
    ctrl.open()
    dragSelect(body.querySelector('.v5-rc-overlay')!, win, 100, 100, 400, 300)
    body.querySelector('[data-action="confirm"]')!.click()
    await vi.waitFor(() => expect(onCapturedFile).toHaveBeenCalledTimes(1))

    // Serialized foreignObject stripped .v5-rc-overlay and <script> and kept safe CSS
    expect(lastSerializedSvg).not.toBeNull()
    expect(lastSerializedSvg!.querySelectorAll('.v5-rc-overlay')).toHaveLength(0)
    expect(lastSerializedSvg!.querySelectorAll('script')).toHaveLength(0)
    expect(lastSerializedSvg!.querySelector('style')?.textContent).toContain('.v5-a4-sheet')

    // Output canvas drew the probe foreignObject canvas directly (not fallback fillText)
    const outCanvas1 = createdCanvases[0]!
    expect(outCanvas1.ctx2d!.ops.some((o) => o.op === 'drawImage')).toBe(true)
    expect(outCanvas1.ctx2d!.ops.some((o) => o.op === 'fillText')).toBe(false)

    // Now simulate cross-origin taint on the probe canvas -> falls back cleanly to DOM text snapshot
    const origCreateElement = doc.createElement.bind(doc)
    let canvasIndex = 0
    doc.createElement = (tag: string) => {
      const el = origCreateElement(tag)
      if (tag.toLowerCase() === 'canvas') {
        canvasIndex += 1
        if (canvasIndex === 2) {
          el.toDataURL = () => {
            throw new Error('SecurityError: tainted canvas')
          }
        }
      }
      return el
    }

    ctrl.open()
    dragSelect(body.querySelector('.v5-rc-overlay')!, win, 100, 100, 400, 300)
    body.querySelector('[data-action="confirm"]')!.click()
    await vi.waitFor(() => expect(onCapturedFile).toHaveBeenCalledTimes(2))

    const outCanvas2 = createdCanvases[createdCanvases.length - 2]!
    expect(outCanvas2.ctx2d!.ops.some((o) => o.op === 'fillText' && o.args[0] === '投标保证金条款核查通过')).toBe(true)
    ctrl.destroy()
  })

  it('guards toolbar clicks from restarting selection, flips top-edge badge inside, and clamps on viewport resize', () => {
    const { doc, win, body } = createMockEnv({ innerWidth: 1280, innerHeight: 800 })
    const ctrl = createRegionCaptureController({ doc, win })
    ctrl.open()

    const overlay = body.querySelector('.v5-rc-overlay')!
    // Selection near top edge (y = 12 < 32) places dimension badge inside box
    dragSelect(overlay, win, 100, 12, 520, 212)
    const box = overlay.querySelector('.v5-rc-box')!
    const badge = overlay.querySelector('.v5-rc-dim-badge')!
    expect(badge.classList.contains('is-inside')).toBe(true)
    expect(badge.textContent).toBe('420 × 200 px')

    // Mousedown on a button inside toolbar must NOT clear selection box
    const arrowBtn = overlay.querySelector('[data-tool="arrow"]')!
    overlay.dispatch('mousedown', { button: 0, clientX: 250, clientY: 240, target: arrowBtn })
    expect(box.style.width).toBe('420px')
    expect(box.style.height).toBe('200px')

    // Shrinking viewport clamps selection width/position cleanly
    win.innerWidth = 360
    win.innerHeight = 300
    win.dispatch('resize')
    expect(Number.parseInt(box.style.width!, 10)).toBeLessThanOrEqual(360)
    expect(Number.parseInt(box.style.left!, 10)).toBeLessThanOrEqual(344)

    ctrl.destroy()
  })
})
