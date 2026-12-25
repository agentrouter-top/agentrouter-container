import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BID_DELIVERY_RECIPE_V1 } from '@agentrouter-top/container-protocol'
import { readResolvedWebCss, WEB_DIR } from './helpers/read-web-css.ts'
import {
  V5_QUEUED_MESSAGES_STORAGE_KEY,
  hydrateV5EventIntoState,
  resetV5TurnTelemetryState,
  state,
  syncChatAndPreviewProject,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/state.js'
import {
  V5_PROCESS_KINDS,
  V5_PROCESS_STATUSES,
  decodeV5ProcessEvent,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/kit/elements/cli-activity-stream.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV5StreamDock, mountV5StreamDock } from '../web/features/v5-stream/index.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { BRAILLE_FRAMES, DEFAULT_WORKFLOW_TIPS } from '../web/features/v5-stream/heartbeat-tips.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createComposerController } from '../web/views/composer-controller.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createComposerUi } from '../web/views/composer-ui.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createTimelineRenderer } from '../web/views/timeline-renderer.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FE4_JS_FILES = [
  'features/v5-stream/dom-svg.js',
  'features/v5-stream/sse-whisper-bar.js',
  'features/v5-stream/s2d-stream.js',
  'features/v5-stream/heartbeat-tips.js',
  'features/v5-stream/q3-queue.js',
  'features/v5-stream/r1-inline-rating.js',
  'features/v5-stream/c3-composer.js',
  'features/v5-stream/a3-console.js',
  'features/v5-stream/index.js',
  'kit/elements/cli-activity-stream.js',
  'views/timeline-renderer.js',
  'views/composer-ui.js',
  'views/composer-controller.js',
]
const FE4_CSS_FILES = [
  'styles/features/v5-stream/index.css',
]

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
  value = ''
  placeholder = ''
  title = ''
  href = ''
  target = ''
  rel = ''
  rows = 1
  autocomplete = ''
  multiple = false
  hidden = false
  disabled = false
  focused = false
  scrollTop = 0
  scrollHeight = 0
  clientHeight = 0
  offsetHeight = 18
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  childNodes: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  classList = new MiniClassList()
  private listeners = new Map<string, Array<(e: unknown) => void>>()
  private _text = ''

  constructor(tagName = 'DIV') {
    this.tagName = tagName.toUpperCase()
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
      const camel = name
        .slice(5)
        .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
      this.dataset[camel] = String(val)
    }
  }
  getAttribute(name: string) {
    if (name === 'class') return this.className
    return this.attributes.get(name) ?? null
  }
  appendChild<T extends MiniElement | MiniTextNode>(node: T): T {
    if (node instanceof MiniElement && node.tagName === 'FRAGMENT') {
      for (const ch of [...node.childNodes]) this.appendChild(ch)
      node.childNodes = []
      return node
    }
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
    const arr = this.listeners.get(type) ?? []
    arr.push(fn)
    this.listeners.set(type, arr)
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    const arr = this.listeners.get(type) ?? []
    this.listeners.set(type, arr.filter((x) => x !== fn))
  }
  dispatch(type: string, eventObj: Record<string, unknown> = {}) {
    const evt = {
      type,
      target: this,
      currentTarget: this,
      preventDefault() {},
      stopPropagation() {},
      ...eventObj,
    }
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn(evt)
    }
    return evt
  }
  click() {
    if (this.disabled) return
    this.dispatch('click')
  }
  focus() {
    this.focused = true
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
  queryById(id: string): MiniElement | null {
    return this.findAll((el) => el.id === id)[0] ?? null
  }
  queryByClass(cls: string): MiniElement[] {
    return this.findAll((el) => el.classList.contains(cls))
  }
  querySelector(sel: string): MiniElement | null {
    return this.querySelectorAll(sel)[0] ?? null
  }
  querySelectorAll(sel: string): MiniElement[] {
    const attrEq = sel.match(/^\[([a-z0-9_-]+)=["']([^"']+)["']\]$/i)
    if (attrEq) {
      const attr = attrEq[1]!
      const expected = attrEq[2]!
      const camel = attr.startsWith('data-')
        ? attr.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
        : null
      return this.findAll(
        (el) => el.getAttribute(attr) === expected || (camel !== null && el.dataset[camel] === expected),
      )
    }
    const attrHas = sel.match(/^\[([a-z0-9_-]+)\]$/i)
    if (attrHas) {
      const attr = attrHas[1]!
      const camel = attr.startsWith('data-')
        ? attr.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
        : null
      return this.findAll(
        (el) => el.getAttribute(attr) !== null || (camel !== null && el.dataset[camel] !== undefined),
      )
    }
    if (sel.startsWith('#')) {
      const found = this.queryById(sel.slice(1))
      return found ? [found] : []
    }
    if (sel.startsWith('.')) {
      return this.queryByClass(sel.slice(1))
    }
    const upper = sel.toUpperCase()
    return this.findAll((el) => el.tagName === upper)
  }
}

function makeMemoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => {
      map.set(k, String(v))
    },
    removeItem: (k: string) => {
      map.delete(k)
    },
    clear: () => map.clear(),
  }
}

function installV5DomEnv() {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevStorage = globalThis.localStorage

  const body = new MiniElement('body')
  const root = new MiniElement('div')
  root.id = 'v5-stream-root'
  const sseMount = new MiniElement('div')
  sseMount.id = 'v5-sse-whisper-mount'
  const streamMount = new MiniElement('div')
  streamMount.id = 'v5-s2d-stream-mount'
  const layer2Mount = new MiniElement('div')
  layer2Mount.id = 'v5-dock-layer2-mount'
  const composerMount = new MiniElement('div')
  composerMount.id = 'v5-c3-composer-mount'
  const consoleMount = new MiniElement('div')
  consoleMount.id = 'v5-a3-console-mount'
  root.append(sseMount, streamMount, layer2Mount, composerMount, consoleMount)
  body.appendChild(root)

  const winListeners = new Map<string, Array<(e: unknown) => void>>()
  const dispatched: Array<{ type: string; detail: unknown }> = []

  const doc = {
    body,
    createElement: (tag: string) => new MiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (text: string) => new MiniTextNode(text),
    createDocumentFragment: () => new MiniElement('fragment'),
    getElementById: (id: string) => body.queryById(id),
    querySelector: (sel: string) => body.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
  }

  const win = {
    innerWidth: 1440,
    innerHeight: 900,
    addEventListener(type: string, fn: (e: unknown) => void) {
      const arr = winListeners.get(type) ?? []
      arr.push(fn)
      winListeners.set(type, arr)
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      const arr = winListeners.get(type) ?? []
      winListeners.set(type, arr.filter((x) => x !== fn))
    },
    dispatchEvent(evt: { type: string; detail?: unknown }) {
      dispatched.push({ type: evt.type, detail: evt.detail })
      for (const fn of [...(winListeners.get(evt.type) ?? [])]) {
        fn(evt)
      }
      return true
    },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  }

  const storage = makeMemoryStorage()

  ;(globalThis as unknown as { document: unknown }).document = doc
  ;(globalThis as unknown as { window: unknown }).window = win
  ;(globalThis as unknown as { localStorage: unknown }).localStorage = storage

  return {
    doc,
    win,
    body,
    root,
    sseMount,
    streamMount,
    layer2Mount,
    composerMount,
    consoleMount,
    storage,
    dispatched,
    restore() {
      ;(globalThis as unknown as { document: unknown }).document = prevDoc
      ;(globalThis as unknown as { window: unknown }).window = prevWin
      ;(globalThis as unknown as { localStorage: unknown }).localStorage = prevStorage
    },
  }
}

function resetState() {
  syncChatAndPreviewProject({ project: null, files: [], annotations: [], masterDoc: null })
  resetV5TurnTelemetryState()
  state.definition = BID_DELIVERY_RECIPE_V1
  state.me = { authenticated: true, isGuest: false, subject: 'usr_v5', name: 'Test User' }
  state.events = []
  state.lastSeq = 0
  state.studioStatus = null
  state.awaitingFrontdesk = false
  state.coordinatorReceiptState = null
  state.composerPendingFiles = []
  state.failedMessages = []
  state.activeQuote = null
  state.queuedMessages = []
  state.inlineRatingState = 'hidden'
  state.inlineRatingScore = null
  state.inlineRatingTrigger = null
  state.activeSpace = 'repo'
  state.activeLeftTab = 'brief'
  state.backgroundTasks = []
  state.swarmBoardState = null
  state.viewMode = 'workroom'
  state.layer = 'workroom'
}

describe('XuZhang V5 FE-4 — Right 40% Pure-White S2-D Stream & Bottom Dock', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
    resetState()
  })

  it('enforces all Design Spec strict bans: zero backdrop-filter, zero innerHTML XSS, zero window.confirm, zero forbidden strings, balanced CSS', async () => {
    for (const rel of FE4_JS_FILES) {
      const src = await readFile(path.join(WEB_DIR, rel), 'utf8')
      expect(src, `${rel} must never use raw HTML sinks`).not.toMatch(
        /\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML|document\.write/,
      )
      expect(src, `${rel} must never call native blocking dialogs`).not.toMatch(
        /\bwindow\.(?:confirm|alert|prompt)\s*\(/,
      )
      for (const banned of ['沙箱', '本单文件', '中控台', '应用项目', '应用存储资源', '查看白板', '排队 1/2']) {
        expect(src, `${rel} must not contain banned string "${banned}"`).not.toContain(banned)
      }
      if (rel.startsWith('features/v5-stream/')) {
        expect(src, `${rel} must not contain fake persona "专属顾问"`).not.toContain('专属顾问')
        expect(src, `${rel} must not use <details> or <summary> expansion`).not.toMatch(/['"]details['"]|['"]summary['"]/)
      }
    }

    for (const rel of FE4_CSS_FILES) {
      const css = await readFile(path.join(WEB_DIR, rel), 'utf8')
      expect(css.toLowerCase(), `${rel} must have ZERO backdrop-filter`).not.toContain('backdrop-filter')
      expect(css.split('\n').length, `${rel} must stay <= 800 lines`).toBeLessThanOrEqual(800)
      expect(css.endsWith('\n'), `${rel} must end with trailing newline`).toBe(true)
      const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '')
      let depth = 0
      for (const ch of stripped) {
        if (ch === '{') depth += 1
        else if (ch === '}') depth -= 1
        expect(depth).toBeGreaterThanOrEqual(0)
      }
      expect(depth, `${rel} must have balanced CSS braces`).toBe(0)
    }

    const stylesCss = await readFile(path.join(WEB_DIR, 'styles.css'), 'utf8')
    expect(stylesCss).toContain("@import './styles/features/v5-stream/index.css';")
    const resolved = await readResolvedWebCss('styles.css')
    expect(resolved).toContain('.v5-sse-whisper')
    expect(resolved).toContain('.v5-s2d-rail-wrap')
    expect(resolved).toContain('.v5-q3-wrap')
    expect(resolved).toContain('.v5-r1-box')
    expect(resolved).toContain('.v5-c3-orb.is-stop')
    expect(resolved).toContain('.v5-fn-more-info')
  })

  it('1. renders Whisper SSE Reconnect Bar (reconnecting -> reconnectNow -> recovered -> smooth 0px collapse)', () => {
    vi.useFakeTimers()
    const env = installV5DomEnv()
    try {
      const dock = createV5StreamDock({ doc: env.doc, win: env.win, storageOverride: env.storage, recoveredCollapseMs: 1200 })!
      const bar = dock.sseBar!.el
      expect(bar.classList.contains('is-collapsed')).toBe(true)

      const reconnectSpy = vi.fn()
      env.win.dispatchEvent({
        type: 'xuzhang:sse-status',
        detail: { state: 'reconnecting', remainingSeconds: 4, reconnectNow: reconnectSpy },
      })
      expect(bar.classList.contains('is-collapsed')).toBe(false)
      expect(bar.classList.contains('is-recovered')).toBe(false)
      expect(bar.textContent).toContain('SSE 连接中断 · 正在重连 (4s)…')
      const retryBtn = bar.queryByClass('v5-sse-retry-btn')[0]!
      retryBtn.click()
      expect(reconnectSpy).toHaveBeenCalledTimes(1)

      env.win.dispatchEvent({
        type: 'xuzhang:sse-status',
        detail: { state: 'connected', recovered: true },
      })
      expect(bar.classList.contains('is-recovered')).toBe(true)
      expect(bar.classList.contains('is-collapsed')).toBe(false)
      expect(bar.textContent).toContain('连接已恢复')

      vi.advanceTimersByTime(1250)
      expect(bar.classList.contains('is-collapsed')).toBe(true)
      dock.destroy()
    } finally {
      env.restore()
    }
  })

  it('2. renders S2-D zero-box stream, all 8x4 in-place lifecycle rows (strict DOM node identity), clickable canvas_focus, conditional attachments, and XSS-safe Markdown', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T14:22:10.000Z'))
    const env = installV5DomEnv()
    try {
      state.activeProjectId = 'prj_s2d'
      state.chatProjectId = 'prj_s2d'
      state.activeProject = { id: 'prj_s2d', title: '测试工程', status: 'in_progress' }

      const retriedRows: unknown[] = []
      const dock = createV5StreamDock({
        doc: env.doc,
        win: env.win,
        storageOverride: env.storage,
        onRetryInterrupted: (r: unknown) => retriedRows.push(r),
      })!

      // Turn 1 WITH attachments + Turn 2 WITHOUT attachments (verifying zero attachment noise!)
      state.events = [
        {
          seq: 1,
          createdAt: '2026-12-26T14:22:00.000Z',
          actor: { role: 'customer' },
          payload: {
            kind: 'text',
            body: '核对全库资料并修订 §4.2',
            attachments: [{ fileId: 'f1', filename: '补遗_P19.pdf', mimeType: 'application/pdf', bytes: 389120 }],
          },
        },
        {
          seq: 2,
          createdAt: '2026-12-26T14:22:02.000Z',
          actor: { role: 'agent' },
          payload: {
            kind: 'team_activity',
            taskType: 'cli_thought',
            dispatchId: 'evt_thought_1',
            status: 'working',
            targetScope: 'thought|running|正在思考|1200',
            targetSection: '交叉核对第 1 号补遗条款',
            summary: '交叉核对第 1 号补遗条款',
          },
        },
      ]
      hydrateV5EventIntoState(state.events[1])
      dock.syncFromState()

      // Verify user turn with `↳` attachment sub-line
      const userTurns = env.streamMount.queryByClass('v5-s2d-user')
      expect(userTurns).toHaveLength(1)
      expect(userTurns[0]!.queryByClass('v5-s2d-att-tree')).toHaveLength(1)
      expect(userTurns[0]!.textContent).toContain('↳')
      expect(userTurns[0]!.textContent).toContain('补遗_P19.pdf')

      // Capture exact DOM element for `evt_thought_1` while running (rotating arc + 0.1s timer + M1 shimmer)
      const thoughtElBefore = dock.s2dStream!.getProcessRowElement('evt_thought_1')!
      expect(thoughtElBefore).toBeTruthy()
      expect(thoughtElBefore.tagName).toBe('DIV')
      expect(thoughtElBefore.classList.contains('st-active')).toBe(true)
      expect(thoughtElBefore.queryByClass('v5-spin-svg')).toHaveLength(1)
      expect(thoughtElBefore.queryByClass('v5-shimmer-sheen')).toHaveLength(1)
      expect(thoughtElBefore.querySelector('[data-live-timer="true"]')?.textContent).toMatch(/^\d+\.\ds$/)

      // Live 0.1s timer ticks smoothly in-place
      vi.advanceTimersByTime(500)
      expect(thoughtElBefore.querySelector('[data-live-timer="true"]')?.textContent).toMatch(/^\d+\.\ds$/)

      // Transition the EXACT SAME eventId to `done` -> MUST patch SAME DOM node in-place!
      const doneFrame = {
        seq: 3,
        createdAt: '2026-12-26T14:22:18.000Z',
        actor: { role: 'agent' },
        payload: {
          kind: 'team_activity',
          taskType: 'cli_thought',
          dispatchId: 'evt_thought_1',
          status: 'done',
          targetScope: 'thought|done|思考了|16000',
          targetSection: '已锁定 2 项硬性偏离',
          summary: '已锁定 2 项硬性偏离',
        },
      }
      state.events.push(doneFrame)
      hydrateV5EventIntoState(doneFrame)
      dock.syncFromState()

      const thoughtElAfter = dock.s2dStream!.getProcessRowElement('evt_thought_1')!
      expect(thoughtElAfter).toBe(thoughtElBefore) // STRICT IN-PLACE IDENTITY!
      expect(thoughtElAfter.classList.contains('st-done')).toBe(true)
      expect(thoughtElAfter.queryByClass('v5-g-ring')).toHaveLength(1)
      expect(thoughtElAfter.queryByClass('v5-shimmer-sheen')).toHaveLength(0)

      // Exercise ALL remaining 7 kinds across waiting/done/failed states
      const matrixRows = [
        { eventId: 'ev_read', kind: 'read', status: 'done', verb: '查阅了 4 份文件', summary: '补遗#1 · 社保台账' },
        { eventId: 'ev_spawn', kind: 'spawn', status: 'done', verb: '派出了 3 位专才', summary: 'norm-auditor · checker' },
        { eventId: 'ev_msg', kind: 'message_subagent', status: 'waiting', verb: '等待专才读取', summary: '指令已入队' },
        { eventId: 'ev_wait', kind: 'wait_subagent', status: 'done', verb: '已收到 2 份回执', summary: '全部核验一致' },
        {
          eventId: 'ev_focus',
          kind: 'canvas_focus',
          status: 'done',
          verb: '已在左侧打开',
          target: '技术方案总稿_v2.4.docx',
          targetFileId: 'fil_doc_24',
          summary: '已在左侧打开 《技术方案总稿_v2.4.docx》 §4.2',
          page: 86,
        },
        { eventId: 'ev_fbk', kind: 'feedback', status: 'done', verb: '已提交改进反馈', summary: '不含项目原文' },
        { eventId: 'ev_cron', kind: 'cron', status: 'failed', verb: '本次巡检已跳过', summary: '工作区锁定', resumable: true },
      ]
      for (const r of matrixRows) {
        state.s2dProcessRowsById[r.eventId] = r
        state.s2dProcessRowOrder.push(r.eventId)
      }

      // Add AI editorial response with hairline table, amber callout, and XSS payload + Turn 2 without attachments
      state.events.push(
        {
          seq: 4,
          createdAt: '2026-12-26T14:22:25.000Z',
          actor: { role: 'agent' },
          payload: {
            kind: 'text',
            body: '已完成核查 <script>alert(1)</script>。\n\n| 项 | 修订后 |\n| --- | --- |\n| 驻场 | **18 人** |\n\n> 待确认：尚余 1 项分仓佐证',
          },
        },
        {
          seq: 5,
          createdAt: '2026-12-26T14:23:00.000Z',
          actor: { role: 'customer' },
          payload: { kind: 'text', body: '好的，帮我继续核对报价表' },
        },
      )
      dock.syncFromState()

      // Verify all 8 kinds rendered, ZERO <details>/<summary>, ZERO fake file cards
      expect(V5_PROCESS_KINDS).toHaveLength(8)
      expect(V5_PROCESS_STATUSES).toHaveLength(4)
      expect(env.streamMount.querySelectorAll('details')).toHaveLength(0)
      expect(env.streamMount.querySelectorAll('summary')).toHaveLength(0)
      expect(env.streamMount.queryByClass('template-launch-card')).toHaveLength(0)
      expect(env.streamMount.queryByClass('v5-g-half')).toHaveLength(1) // waiting ◐
      expect(env.streamMount.queryByClass('v5-g-cross')).toHaveLength(1) // failed ✕

      // Turn 2 has ZERO attachment tree noise
      const turnsAfter = env.streamMount.queryByClass('v5-s2d-user')
      expect(turnsAfter).toHaveLength(2)
      expect(turnsAfter[1]!.queryByClass('v5-s2d-att-tree')).toHaveLength(0)

      // Clicking settled `canvas_focus` row dispatches `xuzhang:canvas-focus` cleanly
      const focusBtn = env.streamMount.queryByClass('v5-p-doc-link')[0]!
      expect(focusBtn.textContent).toBe('《技术方案总稿_v2.4.docx》')
      focusBtn.click()
      const focusEvt = env.dispatched.find((d) => d.type === 'xuzhang:canvas-focus')
      expect(focusEvt?.detail).toMatchObject({
        projectId: 'prj_s2d',
        view: 'doc',
        fileId: 'fil_doc_24',
        basename: '技术方案总稿_v2.4.docx',
        section: '§4.2',
        page: 86,
      })

      // Clicking inline `点击重试` on resumable fault row triggers retry callback
      const retryBtn = env.streamMount.queryByClass('v5-p-retry-link')[0]!
      expect(retryBtn.textContent).toBe('点击重试')
      retryBtn.click()
      expect(retriedRows).toHaveLength(1)

      // Editorial Markdown: open hairline table, 2px amber left-bar callout, ZERO injected <script>
      expect(env.streamMount.queryByClass('v5-open-table')).toHaveLength(1)
      expect(env.streamMount.queryByClass('v5-open-pending')).toHaveLength(1)
      expect(env.streamMount.querySelectorAll('script')).toHaveLength(0)
      expect(decodeV5ProcessEvent(doneFrame)?.durationMs).toBe(16000)

      dock.destroy()
    } finally {
      env.restore()
    }
  })

  it('3. runs 85ms Braille Heartbeat + T1 4.6s GPU vertical-roll across 5 workflow tips while running, and collapses to 0px when settled', () => {
    vi.useFakeTimers()
    const env = installV5DomEnv()
    try {
      state.activeProjectId = 'prj_hb'
      state.chatProjectId = 'prj_hb'
      state.studioStatus = { state: 'running', currentTaskSummary: '正在交叉校核条款…', startedAt: new Date().toISOString() }

      const dock = createV5StreamDock({ doc: env.doc, win: env.win, storageOverride: env.storage })!
      const hb = dock.heartbeat!
      expect(hb.isRunning()).toBe(true)
      expect(hb.el.classList.contains('is-collapsed')).toBe(false)
      expect(hb.getTips()).toHaveLength(5)
      expect(DEFAULT_WORKFLOW_TIPS).toHaveLength(5)

      const brailleEl = hb.el.queryByClass('v5-hb-braille')[0]!
      expect(brailleEl.textContent).toBe(BRAILLE_FRAMES[0])
      vi.advanceTimersByTime(85)
      expect(brailleEl.textContent).toBe(BRAILLE_FRAMES[1])

      // 4.6s T1 vertical roll rotates smoothly to tip 1
      const slideEl = hb.el.queryByClass('v5-tip-slide')[0]!
      vi.advanceTimersByTime(4600)
      expect(slideEl.classList.contains('is-exit')).toBe(true)
      vi.advanceTimersByTime(400)
      expect(hb.getTipIndex()).toBe(1)
      expect(slideEl.textContent).toBe(DEFAULT_WORKFLOW_TIPS[1])

      // Settle to idle -> collapses smoothly to 0px
      state.studioStatus = { state: 'idle' }
      dock.syncFromState()
      expect(hb.isRunning()).toBe(false)
      expect(hb.el.classList.contains('is-collapsed')).toBe(true)
      dock.destroy()
    } finally {
      env.restore()
    }
  })

  it('4. operates real Q3 persistent message queue (enqueue while running, localStorage persistence, 3 micro-icons, edit-in-C3, priority steer, cancel, and FIFO auto-dispatch on settle)', async () => {
    const env = installV5DomEnv()
    try {
      state.activeProjectId = 'prj_q3'
      state.chatProjectId = 'prj_q3'
      state.activeProject = { id: 'prj_q3', title: '排队测试', status: 'in_progress' }
      state.studioStatus = { state: 'running' }

      const dispatchedMsgs: Array<{ body: string; opts: Record<string, unknown> }> = []
      const steeredMsgs: Array<{ body: string }> = []
      const dock = createV5StreamDock({
        doc: env.doc,
        win: env.win,
        storageOverride: env.storage,
        onSendMessage: async (body: string, opts: Record<string, unknown> = {}) => {
          dispatchedMsgs.push({ body, opts })
        },
        onSteerQueued: async (item: { body: string }) => {
          steeredMsgs.push({ body: item.body })
        },
      })!

      // Press Enter in C3 while running -> enqueues cleanly (persisted to localStorage!)
      dock.c3Composer!.setValue('第一条排队消息')
      dock.c3Composer!.inputEl.dispatch('keydown', { key: 'Enter' })
      await Promise.resolve()

      dock.c3Composer!.setValue('第二条排队消息')
      dock.c3Composer!.inputEl.dispatch('keydown', { key: 'Enter' })
      await Promise.resolve()

      dock.c3Composer!.setValue('第三条排队消息')
      dock.c3Composer!.inputEl.dispatch('keydown', { key: 'Enter' })
      await Promise.resolve()

      expect(dispatchedMsgs).toHaveLength(0)
      expect(dock.q3Queue!.getCount()).toBe(3)
      const persisted = JSON.parse(env.storage.getItem(V5_QUEUED_MESSAGES_STORAGE_KEY) || '[]')
      expect(persisted).toHaveLength(3)

      // Strict UI audit: ZERO `排队 1/2`, ZERO `↑` edit icon, strictly 3 controls per row (立即 / Pencil / ×)
      const q3Text = dock.q3Queue!.el.textContent
      expect(q3Text).not.toMatch(/排队\s*\d+\/\d+/)
      expect(q3Text).not.toContain('↑')
      const rows = dock.q3Queue!.el.queryByClass('v5-q3-row')
      expect(rows).toHaveLength(3)
      expect(rows[0]!.querySelectorAll('[data-q3-action="send-now"]')).toHaveLength(1)
      expect(rows[0]!.querySelectorAll('[data-q3-action="edit"]')).toHaveLength(1)
      expect(rows[0]!.querySelectorAll('[data-q3-action="delete"]')).toHaveLength(1)

      // Pencil ✎ pulls second message back into C3 input for editing & removes from queue
      rows[1]!.querySelector('[data-q3-action="edit"]')!.click()
      expect(dock.c3Composer!.getValue()).toBe('第二条排队消息')
      expect(dock.q3Queue!.getCount()).toBe(2)

      // × cancels & removes third message
      const rowsAfterEdit = dock.q3Queue!.el.queryByClass('v5-q3-row')
      rowsAfterEdit[1]!.querySelector('[data-q3-action="delete"]')!.click()
      expect(dock.q3Queue!.getCount()).toBe(1)

      // Re-enqueue another message so we have 2 items, then click Paper-plane `立即` on item 2
      dock.c3Composer!.setValue('插队加急任务')
      dock.c3Composer!.inputEl.dispatch('keydown', { key: 'Enter' })
      await Promise.resolve()
      expect(dock.q3Queue!.getCount()).toBe(2)

      const rowsBeforeSteer = dock.q3Queue!.el.queryByClass('v5-q3-row')
      rowsBeforeSteer[1]!.querySelector('[data-q3-action="send-now"]')!.click()
      expect(steeredMsgs).toEqual([{ body: '插队加急任务' }])
      expect(dock.q3Queue!.getCount()).toBe(1)

      // Turn completes -> remaining queued message auto-dispatches sequentially!
      state.studioStatus = { state: 'idle' }
      dock.syncFromState()
      await Promise.resolve()
      await Promise.resolve()
      expect(dispatchedMsgs).toHaveLength(1)
      expect(dispatchedMsgs[0]).toMatchObject({ body: '第一条排队消息', opts: { fromQueue: true } })
      expect(dock.q3Queue!.getCount()).toBe(0)
      expect(env.storage.getItem(V5_QUEUED_MESSAGES_STORAGE_KEY)).toBeNull()

      dock.destroy()
    } finally {
      env.restore()
    }
  })

  it('5. runs playable R1 inline 1–5 experience rating (zero S2-D pollution, never overlaps Heartbeat, Step 2 comment capture, auto-vanishes to 0px on work text)', async () => {
    vi.useFakeTimers()
    const env = installV5DomEnv()
    try {
      state.activeProjectId = 'prj_r1'
      state.chatProjectId = 'prj_r1'
      state.activeProject = { id: 'prj_r1', title: '评分测试', status: 'delivered' }
      state.studioStatus = { state: 'running' }

      const sentChat: string[] = []
      const submittedRatings: Array<Record<string, unknown>> = []
      const dock = createV5StreamDock({
        doc: env.doc,
        win: env.win,
        storageOverride: env.storage,
        thanksCollapseMs: 2600,
        onSendMessage: async (body: string) => {
          sentChat.push(body)
        },
        submitRating: async (payload: Record<string, unknown>) => {
          submittedRatings.push(payload)
          return { ok: true, feedback: { id: 'fbk_test', ...payload } }
        },
      })!

      // Triggered while running -> NEVER overlaps active Heartbeat!
      env.win.dispatchEvent({
        type: 'xuzhang:trigger-inline-rating',
        detail: { trigger: 'delivery_closeout' },
      })
      expect(dock.r1Rating!.getPhase()).toBe('hidden')
      expect(dock.r1Rating!.el.classList.contains('is-gone')).toBe(true)

      // Settle to idle -> R1 cleanly reveals Phase 1 (`ask`)
      state.studioStatus = { state: 'idle' }
      dock.syncFromState()
      expect(dock.r1Rating!.getPhase()).toBe('ask')
      expect(dock.r1Rating!.el.classList.contains('is-gone')).toBe(false)
      expect(dock.r1Rating!.el.textContent).toContain('本次体验如何？直接输入 1–5 评分')

      // Typing `5` + Enter -> transitions in-place to Step 2 WITHOUT sending a chat turn or polluting S2-D!
      await dock.handleComposerSubmit('5')
      expect(sentChat).toHaveLength(0)
      expect(dock.r1Rating!.getPhase()).toBe('followup')
      expect(dock.c3Composer!.el.classList.contains('is-rating-followup')).toBe(true)
      expect(dock.c3Composer!.inputEl.placeholder).toContain('输入改进建议')

      // Typing comment + Enter -> calls submitExperienceRating({ projectId, rating: 5, comment, trigger })
      await dock.handleComposerSubmit('A4 固定版式和边注定位很顺手')
      expect(sentChat).toHaveLength(0)
      expect(submittedRatings).toHaveLength(1)
      expect(submittedRatings[0]).toEqual({
        projectId: 'prj_r1',
        rating: 5,
        comment: 'A4 固定版式和边注定位很顺手',
        trigger: 'delivery_closeout',
      })
      expect(dock.r1Rating!.getPhase()).toBe('thanks')
      expect(dock.r1Rating!.el.textContent).toContain('感谢反馈')

      // After 2.6s -> collapses cleanly to 0px
      vi.advanceTimersByTime(2650)
      expect(dock.r1Rating!.getPhase()).toBe('hidden')
      expect(dock.r1Rating!.el.classList.contains('is-gone')).toBe(true)

      // Re-trigger -> test empty Enter skip (submits rating only, no comment)
      dock.triggerInlineRating({ trigger: 'manual' })
      dock.r1Rating!.el.querySelector('[data-r1-pick="2"]')!.click()
      expect(dock.r1Rating!.getPhase()).toBe('followup')
      await dock.handleComposerSubmit('')
      expect(submittedRatings).toHaveLength(2)
      expect(submittedRatings[1]).toEqual({
        projectId: 'prj_r1',
        rating: 2,
        trigger: 'manual',
      })
      vi.advanceTimersByTime(2650)

      // Re-trigger -> typing ANYTHING ELSE + Enter instantly vanishes R1 to 0px and sends real work message!
      dock.triggerInlineRating({ trigger: 'milestone_idle' })
      expect(dock.r1Rating!.getPhase()).toBe('ask')
      await dock.handleComposerSubmit('请帮我导出带目录页码的 PDF 版本')
      expect(dock.r1Rating!.getPhase()).toBe('hidden')
      expect(dock.r1Rating!.el.classList.contains('is-gone')).toBe(true)
      expect(sentChat).toEqual(['请帮我导出带目录页码的 PDF 版本'])

      dock.destroy()
    } finally {
      env.restore()
    }
  })

  it('6. morphs C3 32x32 zero-jump orb between calm Stop ■ (running & empty -> real stop) and Send/Queue ↑ (typing >= 1 char), with zero leading +', () => {
    const env = installV5DomEnv()
    try {
      state.activeProjectId = 'prj_c3'
      state.chatProjectId = 'prj_c3'
      state.studioStatus = { state: 'running' }
      state.s2dProcessRowsById = {
        th_live: { eventId: 'th_live', kind: 'thought', status: 'running', verb: '正在思考', summary: '深度核查中' },
      }
      state.s2dProcessRowOrder = ['th_live']

      const stopSpy = vi.fn()
      const dock = createV5StreamDock({
        doc: env.doc,
        win: env.win,
        storageOverride: env.storage,
        onStopGeneration: stopSpy,
      })!

      // Zero leading + button, right ghost paperclip present
      expect(env.composerMount.textContent).not.toContain('+')
      expect(env.composerMount.queryByClass('v5-ghost-clip')).toHaveLength(1)

      // Running + empty -> calm Stop ■
      expect(dock.c3Composer!.getOrbMode()).toBe('stop')
      expect(dock.c3Composer!.orbEl.classList.contains('is-stop')).toBe(true)

      // Typing >= 1 char -> morphs in-place to Send/Queue ↑
      dock.c3Composer!.setValue('顺便核对第六章')
      expect(dock.c3Composer!.getOrbMode()).toBe('send')
      expect(dock.c3Composer!.orbEl.classList.contains('is-stop')).toBe(false)

      // Back to empty -> returns to Stop ■, clicking fires real abort/stop!
      dock.c3Composer!.setValue('')
      expect(dock.c3Composer!.getOrbMode()).toBe('stop')
      dock.c3Composer!.orbEl.click()

      expect(stopSpy).toHaveBeenCalledTimes(1)
      expect(env.dispatched.some((d) => d.type === 'xuzhang:stream-stop')).toBe(true)
      expect(dock.c3Composer!.getOrbMode()).toBe('send')
      expect(dock.heartbeat!.isRunning()).toBe(false)
      // Running process row patched IN-PLACE to crimson interrupted fault with `点击重试`
      const row = dock.s2dStream!.getProcessRowElement('th_live')!
      expect(row.classList.contains('st-fault')).toBe(true)
      expect(row.textContent).toContain('本轮生成已停止')
      expect(row.queryByClass('v5-p-retry-link')).toHaveLength(1)

      dock.destroy()
    } finally {
      env.restore()
    }
  })

  it('7. renders A3-L1 all-left console with Swarm-only whole-row clickability, zero 查看白板, and non-clickable dynamic ↓ N more scroll counter', () => {
    const env = installV5DomEnv()
    try {
      state.activeProjectId = 'prj_a3'
      state.chatProjectId = 'prj_a3'
      state.activeSpace = 'repo'
      state.activeLeftTab = 'doc'
      const nowIso = new Date().toISOString()
      state.backgroundTasks = [
        { taskId: 'sw_1', primitive: 'swarm', name: '标书口径与主文档', model: null, actionVerb: '讨论推进中', state: 'running', startedAt: nowIso, clickable: true, postCount: 283 },
        { taskId: 'tw_1', primitive: 'teamwork', name: '合规审查 · 3人', model: null, actionVerb: '协同核验中…', state: 'running', startedAt: nowIso, clickable: false },
        { taskId: 'ag_1', primitive: 'agent', name: '原件与社保核验', model: 'Astra 6.3', actionVerb: '查阅文件中…', state: 'running', startedAt: nowIso, clickable: false },
        { taskId: 'cr_1', primitive: 'cron', name: '定时巡检 · 15m', model: '21:17:40', actionVerb: '运行中', state: 'running', startedAt: nowIso, clickable: false },
        ...Array.from({ length: 7 }, (_, i) => ({
          taskId: `ag_extra_${i}`,
          primitive: 'agent',
          name: `专项核查 ${i + 1}`,
          model: 'Gemini Neon',
          actionVerb: '思考推演中…',
          state: 'running',
          startedAt: nowIso,
          clickable: false,
        })),
      ]

      const dock = createV5StreamDock({ doc: env.doc, win: env.win, storageOverride: env.storage })!
      const consoleEl = env.consoleMount

      // ZERO `查看白板` button anywhere!
      expect(consoleEl.textContent).not.toContain('查看白板')

      // ONLY Swarm(...) is a clickable <button> with hover-only `↗`
      const clickableRows = consoleEl.queryByClass('v5-fn-row-click')
      const staticRows = consoleEl.queryByClass('v5-fn-row-static')
      expect(clickableRows).toHaveLength(1)
      expect(clickableRows[0]!.tagName).toBe('BUTTON')
      expect(clickableRows[0]!.dataset.primitive).toBe('swarm')
      expect(clickableRows[0]!.queryByClass('v5-fn-hover-arrow')).toHaveLength(1)
      expect(clickableRows[0]!.classList.contains('is-active')).toBe(false)

      expect(staticRows).toHaveLength(10)
      for (const row of staticRows) {
        expect(row.tagName).toBe('DIV')
        expect(row.queryByClass('v5-fn-hover-arrow')).toHaveLength(0)
        expect(row.querySelectorAll('button')).toHaveLength(0)
      }

      // Clicking Swarm(...) switches Left Canvas to `swarm` and activates #F3F0FA highlight
      clickableRows[0]!.click()
      expect(state.activeLeftTab).toBe('swarm')
      expect(clickableRows[0]!.classList.contains('is-active')).toBe(true)
      expect(
        env.dispatched.some((d) => d.type === 'xuzhang:canvas-focus' && (d.detail as { view: string }).view === 'swarm'),
      ).toBe(true)

      // Purely informational non-clickable dynamic `↓ N more` (11 tasks -> 7 more -> scroll -> 4 more -> bottom hidden)
      const moreEl = dock.a3Console!.moreInfoEl
      expect(moreEl.tagName).toBe('DIV')
      expect(moreEl.classList.contains('is-done-scroll')).toBe(false)
      expect(moreEl.textContent).toContain('7 more')

      dock.a3Console!.viewportEl.scrollTop = 75 // 3 rows scrolled
      dock.a3Console!.viewportEl.dispatch('scroll')
      expect(moreEl.textContent).toContain('4 more')
      expect(moreEl.classList.contains('is-done-scroll')).toBe(false)

      dock.a3Console!.viewportEl.scrollTop = 175 // scrolled to bottom (7 rows scrolled)
      dock.a3Console!.viewportEl.dispatch('scroll')
      expect(moreEl.classList.contains('is-done-scroll')).toBe(true)

      dock.destroy()
    } finally {
      env.restore()
    }
  })

  it('8. wires mountV5StreamDock seamlessly with composer-controller, composer-ui, and timeline-renderer', async () => {
    const env = installV5DomEnv()
    try {
      state.activeProjectId = 'prj_int'
      state.chatProjectId = 'prj_int'
      state.activeProject = { id: 'prj_int', title: '集成测试', status: 'in_progress' }
      state.studioStatus = { state: 'running' }

      const postedBodies: string[] = []
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
          if (String(url).endsWith('/events') && init?.method === 'POST') {
            const parsed = JSON.parse(String(init.body || '{}')) as { body?: string }
            postedBodies.push(String(parsed.body || ''))
            return {
              ok: true,
              status: 201,
              headers: { get: () => 'application/json' },
              json: async () => ({
                event: { seq: 9, createdAt: new Date().toISOString(), actor: { role: 'customer' }, payload: { kind: 'text', body: parsed.body } },
              }),
            }
          }
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => ({ project: state.activeProject, files: [], events: state.events, annotations: [] }),
          }
        }),
      )

      const ctx: Record<string, unknown> = {
        sendingMessage: false,
        seenTimelineProjectId: null,
        seenTimelineEventKeys: new Set<string>(),
        ensureAiAccessBeforeAction: async () => true,
        createOrGetConsultProject: async () => ({ project: state.activeProject, isNewlyCreated: false }),
        applyIncomingProjectEvent: vi.fn((evt: unknown) => state.events.push(evt)),
        syncL1InlineStatusInPlace: vi.fn(),
        renderComposerStagedBar: vi.fn(),
        refreshActiveProjectMeta: vi.fn(async () => {}),
        refreshFrontdeskIndicator: vi.fn(),
        ensureFallbackPolling: vi.fn(),
        renderTeamOpsSurfaces: vi.fn(() => ({ specialists: [], activeSpecialists: [], coordinatorReceipt: null, opsFeed: [], canvasActivities: [] })),
        showToast: vi.fn(),
      }
      Object.assign(ctx, createComposerUi(ctx), createComposerController(ctx), createTimelineRenderer(ctx))

      const dock = mountV5StreamDock(ctx, { doc: env.doc, win: env.win, storageOverride: env.storage })!
      expect(dock).toBeTruthy()
      expect((env.win as unknown as { __v5Stream?: unknown }).__v5Stream).toBe(dock)

      // Calling handleSendTextMessage while running enqueues into Q3 instead of posting immediately
      const qRes = await (ctx.handleSendTextMessage as (t: string) => Promise<{ queued?: boolean }>)('运行中追加任务')
      expect(qRes?.queued).toBe(true)
      expect(postedBodies).toHaveLength(0)
      expect(dock.q3Queue!.getCount()).toBe(1)

      // Priority steer sends immediately!
      await (ctx.steerQueuedMessage as (id: string) => Promise<unknown>)(state.queuedMessages[0].id)
      expect(postedBodies).toEqual(['运行中追加任务'])
      expect(dock.q3Queue!.getCount()).toBe(0)

      dock.destroy()
    } finally {
      env.restore()
    }
  })
})
