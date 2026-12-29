import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BID_DELIVERY_RECIPE_V1, CardResponseInputSchema } from '@agentrouter-top/container-protocol'
import { readResolvedWebCss, WEB_DIR } from './helpers/read-web-css.ts'
import {
  V5_QUEUED_MESSAGES_STORAGE_KEY,
  hydrateStudioSpecialistsIntoV5State,
  hydrateV5EventIntoState,
  hydrateV5EventsBatch,
  resetV5TurnTelemetryState,
  state,
  syncChatAndPreviewProject,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/state.js'
import {
  V5_PROCESS_KINDS,
  V5_PROCESS_STATUSES,
  decodeV5ProcessEvent,
  formatEffortStatsSummary,
  formatProcessDuration,
  formatSettledTurnCompactSummary,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/kit/elements/cli-activity-stream.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV5StreamDock, mountV5StreamDock } from '../web/features/v5-stream/index.js'
import {
  LIVE_ANCHOR_PHASES,
  compactS2dProcessRows,
  renderEditorialMarkdown,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-stream/s2d-stream.js'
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
  'features/v5-stream/qa-stepper.js',
  'features/v5-stream/s2d-stream.js',
  'features/v5-stream/heartbeat-tips.js',
  'features/v5-stream/q3-queue.js',
  'features/v5-stream/r1-inline-rating.js',
  'features/v5-stream/slash-palette.js',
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
      expect(bar.textContent).toContain('实时同步连接中断 · 正在重连 (4s)…')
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

      // Verify all 12 kinds registered, ZERO <details>/<summary>, ZERO fake file cards
      expect(V5_PROCESS_KINDS).toHaveLength(12)
      expect(V5_PROCESS_KINDS).toContain('command')
      expect(V5_PROCESS_KINDS).toContain('search')
      expect(V5_PROCESS_KINDS).toContain('write')
      expect(V5_PROCESS_KINDS).toContain('tool')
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

      // Failed process rows remain serene non-interactive status lines (ZERO `点击重试` / `.v5-p-retry-link` buttons)
      expect(env.streamMount.queryByClass('v5-p-retry-link')).toHaveLength(0)
      expect(env.streamMount.queryByClass('v5-p-discard-link')).toHaveLength(0)
      expect(env.streamMount.textContent).not.toContain('点击重试')
      expect(retriedRows).toHaveLength(0)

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

  it('5. runs 1-step R1 inline 1–5 experience rating (zero C3 hijack, zero S2-D pollution, never overlaps Heartbeat, 1.5s thanks whisper, <=3 gentle follow-up hook, auto-vanishes on work text)', async () => {
    vi.useFakeTimers()
    const env = installV5DomEnv()
    try {
      state.activeProjectId = 'prj_r1'
      state.chatProjectId = 'prj_r1'
      state.activeProject = { id: 'prj_r1', title: '评分测试', status: 'delivered' }
      state.studioStatus = { state: 'running' }

      const sentChat: string[] = []
      const submittedRatings: Array<Record<string, unknown>> = []
      const lowFollowups: Array<Record<string, unknown>> = []
      const dock = createV5StreamDock({
        doc: env.doc,
        win: env.win,
        storageOverride: env.storage,
        thanksCollapseMs: 1500,
        onSendMessage: async (body: string) => {
          sentChat.push(body)
        },
        submitRating: async (payload: Record<string, unknown>) => {
          submittedRatings.push(payload)
          return { ok: true, feedback: { id: `fbk_test_${submittedRatings.length}`, ...payload } }
        },
        onLowRatingSubmitted: (detail: Record<string, unknown>) => {
          lowFollowups.push(detail)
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
      expect(dock.r1Rating!.el.textContent).toContain('本次体验如何')

      // Typing `5` + Enter -> immediately submits 1-step rating WITHOUT hijacking C3 or polluting S2-D!
      await dock.handleComposerSubmit('5')
      expect(sentChat).toHaveLength(0)
      expect(submittedRatings).toHaveLength(1)
      expect(submittedRatings[0]).toEqual({
        projectId: 'prj_r1',
        rating: 5,
        trigger: 'delivery_closeout',
      })
      expect(lowFollowups).toHaveLength(0)
      expect(dock.r1Rating!.getPhase()).toBe('thanks')
      expect(dock.r1Rating!.el.textContent).toContain('感谢你的反馈 (5/5)')
      expect(dock.c3Composer!.getTone()).toBe('project')
      expect(dock.c3Composer!.el.classList.contains('is-rating-followup')).toBe(false)

      // After 1.5s -> collapses cleanly to 0px and restores default placeholder!
      vi.advanceTimersByTime(1550)
      expect(dock.r1Rating!.getPhase()).toBe('hidden')
      expect(dock.r1Rating!.el.classList.contains('is-gone')).toBe(true)
      expect(dock.c3Composer!.inputEl.placeholder).not.toContain('1–5')

      // Re-trigger -> clicking `2` immediately submits low rating and invokes non-intrusive follow-up hook once
      dock.triggerInlineRating({ trigger: 'manual' })
      dock.r1Rating!.el.querySelector('[data-r1-pick="2"]')!.click()
      await Promise.resolve()
      await Promise.resolve()
      expect(submittedRatings).toHaveLength(2)
      expect(submittedRatings[1]).toEqual({
        projectId: 'prj_r1',
        rating: 2,
        trigger: 'manual',
        notifyFrontdeskOnLowRating: true,
      })
      expect(lowFollowups).toHaveLength(1)
      expect(lowFollowups[0]).toMatchObject({ rating: 2, projectId: 'prj_r1', trigger: 'manual' })
      vi.advanceTimersByTime(1550)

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
      // Running process row patched IN-PLACE to crimson stopped fault (ZERO `点击重试` button)
      const row = dock.s2dStream!.getProcessRowElement('th_live')!
      expect(row.classList.contains('st-fault')).toBe(true)
      expect(row.textContent).toContain('本轮生成已停止')
      expect(row.textContent).toContain('已由用户停止')
      expect(row.textContent).not.toContain('点击重试')
      expect(row.queryByClass('v5-p-retry-link')).toHaveLength(0)
      expect(row.queryByClass('v5-p-discard-link')).toHaveLength(0)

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

  it('9. compacts a 64-action Antigravity-style turn to <= 6 crisp single-line rows with 6m 24s thought consolidation and quiet middle elision', () => {
    const env = installV5DomEnv()
    try {
      state.activeProjectId = 'prj_antigravity_64'
      state.chatProjectId = 'prj_antigravity_64'
      state.activeProject = { id: 'prj_antigravity_64', title: '大型技术标核验', status: 'in_progress' }

      const turnKey = 'wave_ag_64'
      const rawRows: Array<Record<string, unknown>> = [
        // 4 scattered thoughts summing to exactly 384_000ms = 6m 24s
        { eventId: 'th_1', turnKey, kind: 'thought', status: 'done', verb: '思考了', summary: '第一步：盘点全库招标文件与补遗', durationMs: 120_000 },
        // Head block 1: 6 consecutive reads (4 unique + repeats)
        { eventId: 'rd_1', turnKey, kind: 'read', status: 'done', verb: '查阅了文件', target: '招标文件总册.pdf', summary: '招标文件总册.pdf' },
        { eventId: 'rd_2', turnKey, kind: 'read', status: 'done', verb: '查阅了文件', target: '第1号补遗.pdf', summary: '第1号补遗.pdf' },
        { eventId: 'rd_3', turnKey, kind: 'read', status: 'done', verb: '查阅了文件', target: '评分细则表.xlsx', summary: '评分细则表.xlsx' },
        { eventId: 'rd_4', turnKey, kind: 'read', status: 'done', verb: '查阅了文件', target: '评分细则表.xlsx', summary: '评分细则表.xlsx' },
        { eventId: 'rd_5', turnKey, kind: 'read', status: 'done', verb: '查阅了文件', target: '社保台账.xlsx', summary: '社保台账.xlsx' },
        { eventId: 'rd_6', turnKey, kind: 'read', status: 'done', verb: '查阅了文件', target: '历史业绩汇总.docx', summary: '历史业绩汇总.docx' },
        // Head block 2: 3 consecutive spawns
        { eventId: 'sp_1', turnKey, kind: 'spawn', status: 'done', verb: '派出了专才', target: 'norm-auditor', summary: 'norm-auditor' },
        { eventId: 'sp_2', turnKey, kind: 'spawn', status: 'done', verb: '派出了专才', target: 'tech-writer', summary: 'tech-writer' },
        { eventId: 'sp_3', turnKey, kind: 'spawn', status: 'done', verb: '派出了专才', target: 'price-checker', summary: 'price-checker' },
        // Scattered thought #2
        { eventId: 'th_2', turnKey, kind: 'thought', status: 'done', verb: '思考了', summary: '交叉比对驻场人数与到场时限条款', durationMs: 96_000 },
      ]

      // Middle: 46 mixed settled actions across reads, writes, tools, message_subagent, wait_subagent
      for (let i = 0; i < 12; i += 1) {
        rawRows.push({
          eventId: `mid_rd_${i}`,
          turnKey,
          kind: 'read',
          status: 'done',
          verb: '查阅了文件',
          target: `参考文稿_${(i % 4) + 1}.docx`,
          summary: `参考文稿_${(i % 4) + 1}.docx`,
        })
      }
      for (let i = 0; i < 10; i += 1) {
        rawRows.push({
          eventId: `mid_wr_${i}`,
          turnKey,
          kind: 'write',
          status: 'done',
          verb: '修订文档',
          target: `第${(i % 3) + 1}章方案.docx`,
          summary: `第${(i % 3) + 1}章方案.docx`,
        })
      }
      rawRows.push({
        eventId: 'th_3',
        turnKey,
        kind: 'thought',
        status: 'done',
        verb: '思考了',
        summary: '校验全部表格页码锚点一致性',
        durationMs: 84_000,
      })
      for (let i = 0; i < 8; i += 1) {
        rawRows.push({
          eventId: `mid_tl_${i}`,
          turnKey,
          kind: 'tool',
          status: 'done',
          verb: '执行校验',
          target: i < 5 ? '交叉校验内容一致性' : '统计与核对表格数据',
          summary: i < 5 ? '交叉校验内容一致性' : '统计与核对表格数据',
        })
      }
      for (let i = 0; i < 6; i += 1) {
        rawRows.push({
          eventId: `mid_msg_${i}`,
          turnKey,
          kind: 'message_subagent',
          status: 'done',
          verb: '已联络专才',
          target: `writer-${(i % 2) + 1}`,
          summary: `writer-${(i % 2) + 1}`,
        })
      }
      for (let i = 0; i < 6; i += 1) {
        rawRows.push({
          eventId: `mid_wt_${i}`,
          turnKey,
          kind: 'wait_subagent',
          status: 'done',
          verb: '已收到回执',
          target: `writer-${(i % 2) + 1}`,
          summary: `writer-${(i % 2) + 1}`,
        })
      }

      // Scattered thought #4 (latest summary kept!)
      rawRows.push({
        eventId: 'th_4',
        turnKey,
        kind: 'thought',
        status: 'done',
        verb: '思考了',
        summary: '全部偏离项已闭环，准备汇总最终回复',
        durationMs: 84_000,
      })

      // Tail block 1: 4 writes + Tail block 2: 5 tools (total rawRows = 64!)
      for (let i = 0; i < 4; i += 1) {
        rawRows.push({
          eventId: `tail_wr_${i}`,
          turnKey,
          kind: 'write',
          status: 'done',
          verb: '修订文档',
          target: '技术方案总稿_v2.5.docx',
          summary: '技术方案总稿_v2.5.docx',
        })
      }
      for (let i = 0; i < 5; i += 1) {
        rawRows.push({
          eventId: `tail_tl_${i}`,
          turnKey,
          kind: 'tool',
          status: 'done',
          verb: '执行校验',
          target: i < 3 ? '导出交付校核' : '生成修订对照清单',
          summary: i < 3 ? '导出交付校核' : '生成修订对照清单',
        })
      }
      expect(rawRows).toHaveLength(64)

      const compacted = compactS2dProcessRows(rawRows)
      expect(compacted.length).toBeLessThanOrEqual(6)
      expect(compacted).toHaveLength(6)

      // Opening consolidated thought: 120s + 96s + 84s + 84s = 384s = 6m 24s
      expect(compacted[0]).toMatchObject({
        kind: 'thought',
        verb: '思考了',
        durationMs: 384_000,
        summary: '全部偏离项已闭环，准备汇总最终回复',
      })
      // Head reads: 6 reads -> 3 unique + , +2 (评分细则表.xlsx ×2)
      expect(compacted[1]).toMatchObject({
        kind: 'read',
        verb: '查阅了 6 份文件',
      })
      expect(compacted[1].summary).toContain('评分细则表.xlsx ×2')
      expect(compacted[1].summary).toContain('+2')
      // Head spawns
      expect(compacted[2]).toMatchObject({
        kind: 'spawn',
        verb: '派出了 3 位专才',
      })
      // Middle elision row: 12 reads + 10 writes + 8 tools + 6 msg + 6 wait = 42 actions
      expect(compacted[3]).toMatchObject({
        elided: true,
        kind: 'elided',
        elidedCount: 42,
      })
      expect(compacted[3].summary).toBe('… 省略中间 42 项操作（查阅 12 份 · 修订 10 处 · 协作 12 项 · 操作 8 项）…')
      // Tail writes & tools
      expect(compacted[4]).toMatchObject({
        kind: 'write',
        verb: '修订了 4 处文稿',
        summary: '技术方案总稿_v2.5.docx ×4',
      })
      expect(compacted[5]).toMatchObject({
        kind: 'tool',
        verb: '执行了 5 项操作',
        summary: '导出交付校核 ×3, 生成修订对照清单 ×2',
      })

      // Render into real S2-D DOM and verify formatting & strict zero-expander invariants
      state.events = [
        {
          seq: 1,
          createdAt: '2026-12-26T04:00:00.000Z',
          actor: { role: 'customer' },
          payload: { kind: 'text', body: '全面核验 64 项标书指标并输出终稿' },
        },
      ]
      for (const r of rawRows) {
        state.s2dProcessRowsById[String(r.eventId)] = r
        state.s2dProcessRowOrder.push(String(r.eventId))
      }

      const dock = createV5StreamDock({ doc: env.doc, win: env.win, storageOverride: env.storage })!
      const renderedRows = env.streamMount.queryByClass('v5-p-row')
      expect(renderedRows).toHaveLength(6)
      expect(env.streamMount.querySelectorAll('details')).toHaveLength(0)
      expect(env.streamMount.querySelectorAll('summary')).toHaveLength(0)
      expect(renderedRows[0]!.textContent).toContain('思考了')
      expect(renderedRows[0]!.textContent).toContain('6m 24s')
      expect(renderedRows[0]!.textContent).not.toContain('384.0s')

      const elidedDom = env.streamMount.queryByClass('st-elided')
      expect(elidedDom).toHaveLength(1)
      expect(elidedDom[0]!.textContent).toBe('… 省略中间 42 项操作（查阅 12 份 · 修订 10 处 · 协作 12 项 · 操作 8 项）…')
      expect(elidedDom[0]!.querySelectorAll('button')).toHaveLength(0)

      dock.destroy()
    } finally {
      env.restore()
    }
  })

  it('10. replays prj_a63fff7d-bd1 (seq=1364..1402) into <= 5 crisp lines ABOVE agent reply with ZERO stray post-reply rail and ZERO 0.0s labels', () => {
    const env = installV5DomEnv()
    try {
      state.activeProjectId = 'prj_a63fff7d-bd1'
      state.chatProjectId = 'prj_a63fff7d-bd1'
      state.activeProject = { id: 'prj_a63fff7d-bd1', title: 'Live Dev 复现工程', status: 'in_progress' }

      const wave = 'turn_1364_live'
      const events: Array<Record<string, unknown>> = [
        {
          seq: 1364,
          createdAt: '2026-12-26T03:40:00.000Z',
          actor: { role: 'customer' },
          payload: { kind: 'text', body: '请核对现场截图并给出修改建议' },
        },
        // Historical 0ms thoughts + multi-paragraph markdown thought
        {
          seq: 1365,
          createdAt: '2026-12-26T03:40:01.000Z',
          actor: { role: 'agent' },
          payload: {
            kind: 'team_activity',
            taskType: 'cli_thought',
            waveId: wave,
            dispatchId: 'th_1365',
            status: 'done',
            targetScope: 'ms:0',
            targetSection: '**第一步**\n1. 盘点全部截图\n2. 核对布局问题',
            summary: '第一段很长的内部推理\n\n第二段不应该完整渲染到单行里',
          },
        },
        // 4 reads of screenshots
        ...['dev-live-02.png', 'dev-live-03.png', 'dev-live-04.png', 'dev-live-05.png'].map((img, i) => ({
          seq: 1366 + i,
          createdAt: '2026-12-26T03:40:05.000Z',
          actor: { role: 'agent' },
          payload: {
            kind: 'team_activity',
            taskType: 'cli_action',
            waveId: wave,
            dispatchId: `rd_img_${i}`,
            status: 'done',
            targetScope: 'read|查阅文件|120',
            targetSection: img,
            summary: `查阅文件 ${img}`,
          },
        })),
        // Another 0ms thought + 4 repeated reads of 参考文稿
        {
          seq: 1370,
          createdAt: '2026-12-26T03:40:08.000Z',
          actor: { role: 'agent' },
          payload: {
            kind: 'team_activity',
            taskType: 'cli_thought',
            waveId: wave,
            dispatchId: 'th_1370',
            status: 'done',
            targetScope: 'ms:0',
            targetSection: '比对文档与截图中的字段一致性',
            summary: '比对文档与截图中的字段一致性',
          },
        },
        ...Array.from({ length: 4 }, (_, i) => ({
          seq: 1371 + i,
          createdAt: '2026-12-26T03:40:10.000Z',
          actor: { role: 'agent' },
          payload: {
            kind: 'team_activity',
            taskType: 'cli_action',
            waveId: wave,
            dispatchId: `rd_ref_${i}`,
            status: 'done',
            targetScope: 'read|查阅文件|80',
            targetSection: '参考文稿',
            summary: '查阅文件 参考文稿',
          },
        })),
        // Mixed tools before reply
        ...Array.from({ length: 4 }, (_, i) => ({
          seq: 1375 + i,
          createdAt: '2026-12-26T03:40:15.000Z',
          actor: { role: 'agent' },
          payload: {
            kind: 'team_activity',
            taskType: 'cli_action',
            waveId: wave,
            dispatchId: `tl_pre_${i}`,
            status: 'done',
            targetScope: 'analyze|专项分析|0',
            targetSection: '推进当前处理步骤',
            summary: '专项分析 推进当前处理步骤',
          },
        })),
        // Agent final reply at seq=1391
        {
          seq: 1391,
          createdAt: '2026-12-26T03:40:25.000Z',
          actor: { role: 'agent' },
          payload: { kind: 'text', body: '已核对完 4 张现场截图，建议收紧右侧过程流折叠密度。' },
        },
        // Post-reply same-turn settled teardown events (seq=1393..1400) with SAME waveId!
        ...Array.from({ length: 6 }, (_, i) => ({
          seq: 1393 + i,
          createdAt: '2026-12-26T03:40:26.000Z',
          actor: { role: 'agent' },
          payload: {
            kind: 'team_activity',
            taskType: 'cli_action',
            waveId: wave,
            dispatchId: `tl_post_${i}`,
            status: 'done',
            targetScope: 'analyze|专项分析|0',
            targetSection: '推进当前处理步骤',
            summary: '专项分析 推进当前处理步骤',
          },
        })),
      ]

      state.events = events
      for (const evt of events) {
        hydrateV5EventIntoState(evt)
      }

      const dock = createV5StreamDock({ doc: env.doc, win: env.win, storageOverride: env.storage })!
      const turnEls = dock.s2dStream!.el.children

      // Strictly ONE F1 turn container whose children are [userTurn, ONE collapsed rail, agentAnswer] -> ZERO stray rail underneath reply!
      expect(turnEls).toHaveLength(1)
      expect(turnEls[0]!.classList.contains('v5-s2d-turn')).toBe(true)
      expect(turnEls[0]!.classList.contains('is-current')).toBe(true)

      const turnChildren = turnEls[0]!.children
      expect(turnChildren).toHaveLength(3)
      expect(turnChildren[0]!.classList.contains('v5-s2d-user')).toBe(true)
      expect(turnChildren[1]!.classList.contains('v5-s2d-rail-wrap')).toBe(true)
      expect(turnChildren[1]!.classList.contains('is-settled-compact')).toBe(true)
      expect(turnChildren[2]!.classList.contains('v5-open-ans')).toBe(true)

      const rails = env.streamMount.queryByClass('v5-s2d-rail-wrap')
      expect(rails).toHaveLength(1)

      // Post-reply teardown events merged into the single pre-reply rail (8 reads + 10 tools = 18 steps), ZERO 0.0s labels!
      expect(rails[0]!.textContent).toContain('完成 18 步')
      expect(rails[0]!.textContent).not.toContain('0.0s')
      expect(env.streamMount.querySelectorAll('details')).toHaveLength(0)

      // Also verify underlying Antigravity compaction directly (<= 5 rows, single-line sanitized thought, concise targets)
      const legacyRows = state.s2dProcessRowOrder.map((id: string) => state.s2dProcessRowsById[id])
      const compacted = compactS2dProcessRows(legacyRows)
      expect(compacted).toHaveLength(3)
      expect(compacted[0]!.summary).not.toContain('\n')
      expect(compacted[0]!.summary).not.toContain('**')
      expect(compacted[0]!.summary).toContain('比对文档与截图中的字段一致性')
      expect(compacted[1]!.verb).toBe('查阅了 8 份文件')
      expect(compacted[1]!.summary).toContain('dev-live-02.png, dev-live-03.png, dev-live-04.png, +2')
      expect(compacted[2]!.verb).toBe('执行了 10 项操作')

      dock.destroy()
    } finally {
      env.restore()
    }
  })

  it('11. preserves running, failed (pure status line, zero 点击重试), and canvas_focus (《...》) rows unelided & in-place mutable by eventId, and formats durations cleanly', () => {
    // Duration formatting matrix
    expect(formatProcessDuration(null, { live: false })).toBe('')
    expect(formatProcessDuration(0, { live: false })).toBe('')
    expect(formatProcessDuration(99, { live: false })).toBe('')
    expect(formatProcessDuration(100, { live: false })).toBe('0.1s')
    expect(formatProcessDuration(32_000, { live: false })).toBe('32.0s')
    expect(formatProcessDuration(384_000, { live: false })).toBe('6m 24s')
    expect(formatProcessDuration(12_340, { live: true })).toBe('12.3s')
    expect(formatProcessDuration(72_000, { live: true })).toBe('1m 12s')

    const env = installV5DomEnv()
    try {
      state.activeProjectId = 'prj_pinned'
      state.chatProjectId = 'prj_pinned'
      state.activeProject = { id: 'prj_pinned', title: '固定行保护测试', status: 'in_progress' }

      const rows: Array<Record<string, unknown>> = [
        { eventId: 'p_th', turnKey: 'tk1', kind: 'thought', status: 'done', verb: '思考了', summary: '启动多阶段核查', durationMs: 12_000 },
        { eventId: 'p_r1', turnKey: 'tk1', kind: 'read', status: 'done', verb: '查阅了文件', target: 'A.pdf', summary: 'A.pdf' },
        { eventId: 'p_w1', turnKey: 'tk1', kind: 'write', status: 'done', verb: '修订文档', target: 'B.docx', summary: 'B.docx' },
        // Middle foldable rows
        { eventId: 'p_t1', turnKey: 'tk1', kind: 'tool', status: 'done', verb: '执行校验', target: '校验1', summary: '校验1' },
        { eventId: 'p_r2', turnKey: 'tk1', kind: 'read', status: 'done', verb: '查阅了文件', target: 'C.pdf', summary: 'C.pdf' },
        // Pinned canvas_focus in middle -> MUST NOT be elided!
        {
          eventId: 'p_foc',
          turnKey: 'tk1',
          kind: 'canvas_focus',
          status: 'done',
          verb: '已在左侧打开',
          target: '技术方案总稿_v2.4.docx',
          summary: '已在左侧打开 《技术方案总稿_v2.4.docx》 §4.2',
        },
        // Pinned failed resumable row in middle -> MUST NOT be elided!
        {
          eventId: 'p_fail',
          turnKey: 'tk1',
          kind: 'tool',
          status: 'failed',
          verb: '执行校验失败',
          summary: '表格解析超时',
          resumable: true,
        },
        // More foldable rows + active running row at end
        { eventId: 'p_w2', turnKey: 'tk1', kind: 'write', status: 'done', verb: '修订文档', target: 'D.docx', summary: 'D.docx' },
        { eventId: 'p_r3', turnKey: 'tk1', kind: 'read', status: 'done', verb: '查阅了文件', target: 'E.pdf', summary: 'E.pdf' },
        {
          eventId: 'p_run',
          turnKey: 'tk1',
          kind: 'thought',
          status: 'running',
          verb: '正在思考',
          summary: '正在校验最终条款',
          startedAt: new Date(Date.now() - 2500).toISOString(),
        },
      ]

      for (const r of rows) {
        state.s2dProcessRowsById[String(r.eventId)] = r
        state.s2dProcessRowOrder.push(String(r.eventId))
      }

      const dock = createV5StreamDock({ doc: env.doc, win: env.win, storageOverride: env.storage })!

      // All 3 pinned rows are present and reachable via getProcessRowElement
      const focEl = dock.s2dStream!.getProcessRowElement('p_foc')!
      const failEl = dock.s2dStream!.getProcessRowElement('p_fail')!
      const runElBefore = dock.s2dStream!.getProcessRowElement('p_run')!
      expect(focEl).toBeTruthy()
      expect(focEl.textContent).toContain('《技术方案总稿_v2.4.docx》')
      expect(failEl).toBeTruthy()
      expect(failEl.classList.contains('st-fault')).toBe(true)
      expect(failEl.textContent).toContain('执行校验失败')
      expect(failEl.textContent).not.toContain('点击重试')
      expect(failEl.queryByClass('v5-p-retry-link')).toHaveLength(0)
      expect(failEl.queryByClass('v5-p-discard-link')).toHaveLength(0)
      expect(runElBefore).toBeTruthy()
      expect(runElBefore.classList.contains('st-active')).toBe(true)

      // Patch `p_run` in-place while still running -> exact same DOM node identity!
      state.s2dProcessRowsById.p_run = {
        ...state.s2dProcessRowsById.p_run,
        summary: '正在输出最终核验结论',
      }
      dock.syncFromState()
      const runElAfter = dock.s2dStream!.getProcessRowElement('p_run')!
      expect(runElAfter).toBe(runElBefore)
      expect(runElAfter.textContent).toContain('正在输出最终核验结论')

      dock.destroy()
    } finally {
      env.restore()
    }
  })

  it('12. renders daemon-folded turn_trace snapshots purely (driving Heartbeat + Stop orb while live, strict in-place DOM identity, clickable canvas_focus, zero stray post-reply rail)', () => {
    const env = installV5DomEnv()
    try {
      state.activeProjectId = 'prj_turn_trace_primary'
      state.chatProjectId = 'prj_turn_trace_primary'
      state.activeProject = { id: 'prj_turn_trace_primary', title: '守护进程折叠主路径测试', status: 'in_progress' }

      const nowIso = new Date().toISOString()
      const liveTraceEvt = {
        seq: 201,
        createdAt: nowIso,
        actor: { role: 'agent' },
        payload: {
          kind: 'team_activity',
          taskType: 'turn_trace',
          dispatchId: 'trace_live_1',
          waveId: 'tk_live_1',
          status: 'working',
          summary: JSON.stringify({
            v: 1,
            turnKey: 'tk_live_1',
            rows: [
              { id: 'th_1', kind: 'thought', status: 'running', verb: '正在思考', summary: '核验驻场人数与到场时限', startedAt: nowIso },
              { id: 'rd_1', kind: 'read', status: 'done', verb: '查阅了 4 份文件', summary: '招标总册.pdf, 补遗#1.pdf, 评分表.xlsx, +1' },
            ],
          }),
        },
      }

      state.events = [
        {
          seq: 200,
          createdAt: nowIso,
          actor: { role: 'customer' },
          payload: { kind: 'text', body: '请核验全部标书条款并定位修订稿' },
        },
        liveTraceEvt,
      ]
      hydrateV5EventIntoState(liveTraceEvt)

      const stopSpy = vi.fn()
      const dock = createV5StreamDock({
        doc: env.doc,
        win: env.win,
        storageOverride: env.storage,
        onStopGeneration: stopSpy,
      })!

      // Live running row inside `turn_trace` drives Braille Heartbeat & Stop orb!
      expect(dock.heartbeat!.isRunning()).toBe(true)
      expect(dock.heartbeat!.el.textContent).toContain('核验驻场人数与到场时限')
      expect(dock.c3Composer!.getOrbMode()).toBe('stop')

      const thElBefore = dock.s2dStream!.getProcessRowElement('th_1')!
      expect(thElBefore).toBeTruthy()
      expect(thElBefore.classList.contains('st-active')).toBe(true)

      // Mid-turn update BEFORE agent reply: th_1 settles in-place while turn is still active -> strict DOM identity!
      const midTraceEvt = {
        seq: 2015,
        createdAt: nowIso,
        actor: { role: 'agent' },
        payload: {
          kind: 'team_activity',
          taskType: 'turn_trace',
          dispatchId: 'trace_live_1',
          waveId: 'tk_live_1',
          status: 'working',
          summary: JSON.stringify({
            v: 1,
            turnKey: 'tk_live_1',
            rows: [
              { id: 'th_1', kind: 'thought', status: 'done', verb: '思考了', summary: '全部偏离项已闭环', durationMs: 384_000 },
              { id: 'rd_1', kind: 'read', status: 'done', verb: '查阅了 6 份文件', summary: '招标总册.pdf, 补遗#1.pdf, 评分表.xlsx ×2, +2' },
              { id: 'wr_live', kind: 'write', status: 'running', verb: '正在修订文稿', summary: '技术方案总稿_v2.5.docx', startedAt: nowIso },
            ],
          }),
        },
      }
      state.events.push(midTraceEvt)
      hydrateV5EventIntoState(midTraceEvt)
      dock.syncFromState()
      expect(dock.s2dStream!.getProcessRowElement('th_1')).toBeTruthy()
      expect(dock.s2dStream!.getProcessRowElement('th_1')!.textContent).toContain('6m 24s')

      // Update SAME `trace_live_1` to final 6-row daemon-folded snapshot + agent reply -> smooth settle-collapse!
      const finalTraceEvt = {
        seq: 203,
        createdAt: nowIso,
        actor: { role: 'agent' },
        payload: {
          kind: 'team_activity',
          taskType: 'turn_trace',
          dispatchId: 'trace_live_1',
          waveId: 'tk_live_1',
          status: 'done',
          summary: JSON.stringify({
            v: 1,
            turnKey: 'tk_live_1',
            rows: [
              { id: 'th_1', kind: 'thought', status: 'done', verb: '思考了', summary: '全部偏离项已闭环', durationMs: 384_000 },
              { id: 'rd_1', kind: 'read', status: 'done', verb: '查阅了 6 份文件', summary: '招标总册.pdf, 补遗#1.pdf, 评分表.xlsx ×2, +2' },
              { id: 'sp_1', kind: 'spawn', status: 'done', verb: '派出了 3 位专才', summary: 'norm-auditor, tech-writer, price-checker' },
              { id: 'elided_1', kind: 'elided', status: 'elided', elided: true, elidedCount: 42, verb: '', summary: '… 省略中间 42 项操作（查阅 12 份 · 修订 10 处 · 协作 12 项 · 操作 8 项）…' },
              { id: 'wr_1', kind: 'write', status: 'done', verb: '修订了 4 处文稿', summary: '技术方案总稿_v2.5.docx ×4' },
              { id: 'foc_1', kind: 'canvas_focus', status: 'done', verb: '已在左侧打开', basename: '技术方案总稿_v2.5.docx', section: '§4.2', page: 86, summary: '已在左侧打开 《技术方案总稿_v2.5.docx》 §4.2' },
            ],
          }),
        },
      }
      state.events.push(
        {
          seq: 202,
          createdAt: nowIso,
          actor: { role: 'agent' },
          payload: { kind: 'text', body: '已完成全库核验并修订 §4.2，左侧已自动定位。' },
        },
        finalTraceEvt,
      )
      hydrateV5EventIntoState(finalTraceEvt)
      dock.syncFromState()

      // Strictly ONE F1 turn with ONE rail BEFORE agent reply (ZERO stray rail underneath reply!)
      const turnEls = dock.s2dStream!.el.children
      expect(turnEls).toHaveLength(1)
      expect(turnEls[0]!.classList.contains('v5-s2d-turn')).toBe(true)
      const turnKids = turnEls[0]!.children
      expect(turnKids).toHaveLength(3)
      expect(turnKids[0]!.classList.contains('v5-s2d-user')).toBe(true)
      expect(turnKids[1]!.classList.contains('v5-s2d-rail-wrap')).toBe(true)
      expect(turnKids[1]!.classList.contains('is-settled-compact')).toBe(true)
      expect(turnKids[1]!.classList.contains('is-collapsing')).toBe(true)
      expect(turnKids[2]!.classList.contains('v5-open-ans')).toBe(true)

      // Compact single-line summary shows consolidated thought duration, total steps, AND clickable 《filename》!
      expect(turnKids[1]!.textContent).toContain('思考 6m 24s')
      expect(turnKids[1]!.textContent).toContain('完成 56 步')
      expect(turnKids[1]!.textContent).toContain('已打开')
      expect(env.streamMount.querySelectorAll('details')).toHaveLength(0)

      // Heartbeat settles to idle
      expect(dock.heartbeat!.isRunning()).toBe(false)

      // Clicking canvas_focus inside settled compact line still dispatches xuzhang:canvas-focus cleanly!
      const docBtn = turnKids[1]!.queryByClass('v5-p-doc-link')[0]!
      expect(docBtn.textContent).toBe('《技术方案总稿_v2.5.docx》')
      docBtn.click()
      expect(
        env.dispatched.some(
          (d) =>
            d.type === 'xuzhang:canvas-focus' &&
            (d.detail as { basename?: string }).basename === '技术方案总稿_v2.5.docx',
        ),
      ).toBe(true)

      // Test Stop button patching a running turn_trace row in-place on a new turn
      const live2User = {
        seq: 209,
        createdAt: nowIso,
        actor: { role: 'customer' },
        payload: { kind: 'text', body: '继续核查第五章' },
      }
      const live2 = {
        seq: 210,
        createdAt: nowIso,
        actor: { role: 'agent' },
        payload: {
          kind: 'team_activity',
          taskType: 'turn_trace',
          dispatchId: 'trace_live_2',
          waveId: 'tk_live_2',
          status: 'working',
          summary: JSON.stringify({
            v: 1,
            turnKey: 'tk_live_2',
            rows: [{ id: 'th_stop', kind: 'thought', status: 'running', verb: '正在思考', summary: '深度推演中', startedAt: nowIso }],
          }),
        },
      }
      state.events.push(live2User, live2)
      hydrateV5EventIntoState(live2)
      dock.syncFromState()
      const stopRowBefore = dock.s2dStream!.getProcessRowElement('th_stop')!
      expect(dock.c3Composer!.getOrbMode()).toBe('stop')
      dock.c3Composer!.orbEl.click()
      expect(stopSpy).toHaveBeenCalledTimes(1)
      expect(dock.s2dStream!.getProcessRowElement('th_stop')).toBe(stopRowBefore)
      expect(stopRowBefore.classList.contains('st-fault')).toBe(true)
      expect(stopRowBefore.textContent).toContain('本轮生成已停止')

      dock.destroy()
    } finally {
      env.restore()
    }
  })

  it('13. renders 0ms honest live anchor (zero fake 4.5s rotating phrases), in-place rising effort stats (1 -> 52 steps) with zero duplicate spinners, and clean disappearance on settle', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T15:00:00.000Z'))
    const env = installV5DomEnv()
    try {
      expect(formatEffortStatsSummary(null)).toBe('')
      expect(formatEffortStatsSummary({ total: 0, read: 0, command: 0, search: 0, write: 0, collab: 0, other: 0 })).toBe('')
      expect(
        formatEffortStatsSummary({ total: 52, read: 20, command: 19, search: 9, write: 4, collab: 0, other: 0 }),
      ).toBe('已完成 52 步（查阅 20 · 命令 19 · 检索 9 · 修订 4）')

      state.activeProjectId = 'prj_live_anchor'
      state.chatProjectId = 'prj_live_anchor'
      state.activeProject = { id: 'prj_live_anchor', title: '零延迟实时进度测试', status: 'in_progress' }
      state.awaitingFrontdesk = true
      state.events = [
        {
          seq: 1,
          createdAt: '2026-12-26T15:00:00.000Z',
          actor: { role: 'customer' },
          payload: { kind: 'text', body: '核对全库 52 项标书条款并执行交叉脚本检验' },
        },
      ]

      const dock = createV5StreamDock({ doc: env.doc, win: env.win, storageOverride: env.storage })!

      // Stage 1 (t = 0ms): ZERO backend turn_trace yet -> honest static waiting copy (ZERO fake rotating phrases!)
      const anchorEl0 = dock.s2dStream!.getLiveAnchorElement()!
      expect(anchorEl0).toBeTruthy()
      expect(anchorEl0.classList.contains('v5-p-row')).toBe(true)
      expect(anchorEl0.classList.contains('st-active')).toBe(true)
      expect(anchorEl0.classList.contains('v5-p-live-anchor')).toBe(true)
      expect(env.streamMount.queryByClass('v5-spin-svg')).toHaveLength(1)
      expect(anchorEl0.textContent).toContain('正在推进')
      expect(anchorEl0.textContent).toContain('等待服务端进展…')
      expect(anchorEl0.querySelector('[data-live-timer="true"]')?.textContent).toBe('0.0s')
      expect(dock.heartbeat!.isRunning()).toBe(true)
      expect(dock.heartbeat!.el.textContent).toContain('等待服务端进展…')
      expect(dock.heartbeat!.el.textContent).not.toContain('正在核对项目资料与脉络')

      // Advance 4.6s during total backend silence -> timer ticks continuously & stays honest (NO fake carousel!)
      vi.advanceTimersByTime(4600)
      expect(anchorEl0.querySelector('[data-live-timer="true"]')?.textContent).toBe('4.6s')
      expect(anchorEl0.textContent).toContain('等待服务端进展…')
      expect(anchorEl0.textContent).not.toContain('正在组织思路…')

      // Stage 2 (t = +1s = 5.6s): backend turn_trace arrives with 1 completed step + running gap
      vi.advanceTimersByTime(1000)
      const traceStep1 = {
        seq: 2,
        createdAt: '2026-12-26T15:00:05.600Z',
        actor: { role: 'agent' },
        payload: {
          kind: 'team_activity',
          taskType: 'turn_trace',
          dispatchId: 'trace_eff_1',
          waveId: 'tk_eff_1',
          status: 'working',
          summary: JSON.stringify({
            v: 1,
            turnKey: 'tk_eff_1',
            stats: { total: 1, read: 1, command: 0, search: 0, write: 0, collab: 0, other: 0 },
            rows: [
              { id: 'rd_1', kind: 'read', status: 'done', verb: '查阅了 1 份文件', summary: '招标总册.pdf' },
              { id: 'gap_t1', kind: 'thought', status: 'running', verb: '正在思考', summary: '正在整合分析结果并规划下一步…', startedAt: '2026-12-26T15:00:05.600Z' },
            ],
          }),
        },
      }
      state.events.push(traceStep1)
      hydrateV5EventIntoState(traceStep1)
      dock.syncFromState()

      // EXACT SAME DOM node, ZERO duplicate spinners, continuous 5.6s timer (NEVER reset to 0.0s!)
      expect(dock.s2dStream!.getLiveAnchorElement()).toBe(anchorEl0)
      expect(env.streamMount.queryByClass('v5-spin-svg')).toHaveLength(1)
      expect(env.streamMount.queryByClass('v5-p-live-anchor')).toHaveLength(1)
      expect(anchorEl0.querySelector('[data-live-timer="true"]')?.textContent).toBe('5.6s')
      expect(anchorEl0.textContent).toContain('已完成 1 步（查阅 1）')
      expect(dock.heartbeat!.el.textContent).toContain('已完成 1 步（查阅 1）')

      // Stage 3 (t = 1m 42s): mid-turn rising stats -> 52 steps with rich command/search/read/write + elision!
      vi.advanceTimersByTime(96_400)
      const traceStep52 = {
        seq: 3,
        createdAt: '2026-12-26T15:01:42.000Z',
        actor: { role: 'agent' },
        payload: {
          kind: 'team_activity',
          taskType: 'turn_trace',
          dispatchId: 'trace_eff_1',
          waveId: 'tk_eff_1',
          status: 'working',
          summary: JSON.stringify({
            v: 1,
            turnKey: 'tk_eff_1',
            stats: { total: 52, read: 20, command: 19, search: 9, write: 4, collab: 0, other: 0 },
            rows: [
              { id: 'th_1', kind: 'thought', status: 'done', verb: '思考了', summary: '盘点全库资料并交叉核查条款', durationMs: 38_000 },
              { id: 'rd_head', kind: 'read', status: 'done', verb: '查阅了 9 份文件', summary: '招标总册.pdf, 补遗#1.pdf, 评分表.xlsx, +4' },
              { id: 'cmd_head', kind: 'command', status: 'done', verb: '执行了 7 条命令', summary: '解析与核验文档结构 ×4, 统计与核对表格数据 ×3' },
              { id: 'elided_30', kind: 'elided', status: 'elided', elided: true, elidedCount: 30, verb: '', summary: '… 省略中间 30 项操作（查阅 11 份 · 命令 12 条 · 检索 5 次 · 修订 2 处）…' },
              { id: 'srch_tail', kind: 'search', status: 'done', verb: '检索了 4 次资料', summary: '评分项 5.1, 评分项 5.2, 评分项 5.3, +1' },
              { id: 'cmd_active', kind: 'command', status: 'running', verb: '正在执行命令', summary: '交叉校验内容一致性', startedAt: '2026-12-26T15:01:41.000Z' },
            ],
          }),
        },
      }
      state.events.push(traceStep52)
      hydrateV5EventIntoState(traceStep52)
      dock.syncFromState()

      expect(dock.s2dStream!.getLiveAnchorElement()).toBe(anchorEl0)
      expect(env.streamMount.queryByClass('v5-spin-svg')).toHaveLength(1)
      expect(anchorEl0.querySelector('[data-live-timer="true"]')?.textContent).toBe('1m 42s')
      expect(anchorEl0.textContent).toContain('正在执行命令')
      expect(anchorEl0.textContent).toContain('已完成 52 步（查阅 20 · 命令 19 · 检索 9 · 修订 4）')
      expect(anchorEl0.textContent).toContain('交叉校验内容一致性')
      expect(dock.heartbeat!.el.textContent).toContain('正在执行命令 · 已完成 52 步（查阅 20 · 命令 19 · 检索 9 · 修订 4）')

      // While running, the expanded rail shows all 5 settled steps + 1 live anchor = 6 rows!
      const liveRail = env.streamMount.queryByClass('v5-s2d-rail-wrap')[0]!
      expect(liveRail.classList.contains('is-expanded')).toBe(true)
      expect(liveRail.queryByClass('v5-p-row')).toHaveLength(6)
      expect(liveRail.textContent).toContain('执行了 7 条命令')
      expect(liveRail.textContent).toContain('检索了 4 次资料')
      expect(liveRail.textContent).toContain('查阅了 9 份文件')
      expect(liveRail.textContent).toContain('… 省略中间 30 项操作（查阅 11 份 · 命令 12 条 · 检索 5 次 · 修订 2 处）…')

      // Stage 4: Settle (`isRunning: false` + Agent text answer) -> live anchor cleanly disappears,
      // and the rail smoothly animates & collapses into 1 ultra-quiet F1 summary line!
      state.awaitingFrontdesk = false
      const settledTrace = {
        seq: 4,
        createdAt: '2026-12-26T15:01:48.000Z',
        actor: { role: 'agent' },
        payload: {
          kind: 'team_activity',
          taskType: 'turn_trace',
          dispatchId: 'trace_eff_1',
          waveId: 'tk_eff_1',
          status: 'done',
          summary: JSON.stringify({
            v: 1,
            turnKey: 'tk_eff_1',
            stats: { total: 52, read: 20, command: 19, search: 9, write: 4, collab: 0, other: 0 },
            rows: [
              { id: 'th_1', kind: 'thought', status: 'done', verb: '思考了', summary: '全部 52 项核验已闭环', durationMs: 42_000 },
              { id: 'rd_head', kind: 'read', status: 'done', verb: '查阅了 9 份文件', summary: '招标总册.pdf, 补遗#1.pdf, 评分表.xlsx, +4' },
              { id: 'cmd_head', kind: 'command', status: 'done', verb: '执行了 7 条命令', summary: '解析与核验文档结构 ×4, 统计与核对表格数据 ×3' },
              { id: 'elided_30', kind: 'elided', status: 'elided', elided: true, elidedCount: 30, verb: '', summary: '… 省略中间 30 项操作（查阅 11 份 · 命令 12 条 · 检索 5 次 · 修订 2 处）…' },
              { id: 'srch_tail', kind: 'search', status: 'done', verb: '检索了 4 次资料', summary: '评分项 5.1, 评分项 5.2, 评分项 5.3, +1' },
              { id: 'wr_tail', kind: 'write', status: 'done', verb: '修订了 2 处文稿', summary: '技术方案总稿_v2.6.docx ×2' },
            ],
          }),
        },
      }
      state.events.push(
        {
          seq: 5,
          createdAt: '2026-12-26T15:01:48.500Z',
          actor: { role: 'agent' },
          payload: { kind: 'text', body: '已完成全部 52 步交叉核验与终稿修订。' },
        },
        settledTrace,
      )
      hydrateV5EventIntoState(settledTrace)
      dock.syncFromState()

      expect(dock.s2dStream!.getLiveAnchorElement()).toBeNull()
      expect(env.streamMount.queryByClass('v5-p-live-anchor')).toHaveLength(0)
      expect(env.streamMount.queryByClass('v5-spin-svg')).toHaveLength(0)
      expect(dock.heartbeat!.isRunning()).toBe(false)
      expect(env.streamMount.queryByClass('v5-p-retry-link')).toHaveLength(0)
      expect(env.streamMount.querySelectorAll('details')).toHaveLength(0)

      const settledRail = env.streamMount.queryByClass('v5-s2d-rail-wrap')[0]!
      expect(settledRail.classList.contains('is-settled-compact')).toBe(true)
      expect(settledRail.classList.contains('is-collapsing')).toBe(true)
      expect(settledRail.queryByClass('v5-p-settled-line')).toHaveLength(1)
      expect(settledRail.textContent).toContain('思考 42s · 完成 52 步')
      // After 280ms animation completes, `.is-collapsing` is cleanly removed!
      vi.advanceTimersByTime(300)
      expect(settledRail.classList.contains('is-collapsing')).toBe(false)
      expect(settledRail.classList.contains('is-settled-compact')).toBe(true)

      dock.destroy()
    } finally {
      env.restore()
    }
  })

  it('14. enforces strict chronological ordering & deduplication: standalone server feedback/canvas_focus always renders ABOVE the single spinning live anchor and never duplicates', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T15:10:00.000Z'))
    const env = installV5DomEnv()
    try {
      state.activeProjectId = 'prj_chrono_feedback'
      state.chatProjectId = 'prj_chrono_feedback'
      state.activeProject = { id: 'prj_chrono_feedback', title: '顺序防乱测试', status: 'in_progress' }
      state.awaitingFrontdesk = true

      const traceRunning = {
        seq: 302,
        createdAt: '2026-12-26T15:10:02.000Z',
        actor: { role: 'agent' },
        payload: {
          kind: 'team_activity',
          taskType: 'turn_trace',
          dispatchId: 'trace_chrono_1',
          waveId: 'tk_chrono_1',
          status: 'working',
          summary: JSON.stringify({
            v: 1,
            turnKey: 'tk_chrono_1',
            stats: { total: 2, read: 2, command: 0, search: 0, write: 0, collab: 0, other: 0 },
            rows: [
              { id: 'rd_c1', kind: 'read', status: 'done', verb: '查阅了 2 份文件', summary: '需求说明.pdf, 补充记录.docx' },
              { id: 'th_running', kind: 'thought', status: 'running', verb: '正在思考', summary: '继续分析后续交付要点', startedAt: '2026-12-26T15:10:02.000Z' },
            ],
          }),
        },
      }
      // Standalone server-emitted `feedback` event arriving while turn_trace still has a running thought!
      const standaloneFeedback = {
        seq: 303,
        createdAt: '2026-12-26T15:10:03.000Z',
        actor: { role: 'agent' },
        payload: {
          kind: 'team_activity',
          taskType: 'feedback',
          dispatchId: 'srv_fbk_303',
          status: 'done',
          targetScope: 'feedback|done|已提交改进反馈|0',
          targetSection: '产品改进反馈',
          summary: '已提交改进反馈 (不含项目原文)',
        },
      }
      // Standalone server-emitted `canvas_focus` event arriving while running
      const standaloneFocus = {
        seq: 304,
        createdAt: '2026-12-26T15:10:04.000Z',
        actor: { role: 'agent' },
        payload: {
          kind: 'team_activity',
          taskType: 'canvas_focus',
          dispatchId: 'srv_foc_304',
          status: 'done',
          targetScope: 'canvas_focus|done|已在左侧打开|p12',
          targetSection: '技术方案总稿.docx',
          summary: '已在左侧打开 《技术方案总稿.docx》 §4.2',
        },
      }

      state.events = [
        {
          seq: 301,
          createdAt: '2026-12-26T15:10:00.000Z',
          actor: { role: 'customer' },
          payload: { kind: 'text', body: '刚才按钮有点不好找，另外帮我核对第 4 章' },
        },
        traceRunning,
        standaloneFeedback,
        standaloneFocus,
      ]
      hydrateV5EventIntoState(traceRunning)
      hydrateV5EventIntoState(standaloneFeedback)
      hydrateV5EventIntoState(standaloneFocus)

      const dock = createV5StreamDock({ doc: env.doc, win: env.win, storageOverride: env.storage })!

      // Strictly ONE unified rail (never a stray second rail below!)
      const rails = env.streamMount.queryByClass('v5-s2d-rail-wrap')
      expect(rails).toHaveLength(1)

      const rows = rails[0]!.queryByClass('v5-p-row')
      expect(rows).toHaveLength(4)

      // Strict Chronological Law: ALL settled `done` rows sit ABOVE the single spinning live anchor!
      expect(rows[0]!.dataset.processStatus).toBe('done')
      expect(rows[0]!.textContent).toContain('查阅了 2 份文件')
      expect(rows[1]!.dataset.processStatus).toBe('done')
      expect(rows[1]!.dataset.processKind).toBe('feedback')
      expect(rows[1]!.textContent).toContain('已提交改进反馈')
      expect(rows[2]!.dataset.processStatus).toBe('done')
      expect(rows[2]!.dataset.processKind).toBe('canvas_focus')
      expect(rows[2]!.textContent).toContain('《技术方案总稿.docx》')
      expect(rows[3]!.classList.contains('v5-p-live-anchor')).toBe(true)
      expect(rows[3]!.dataset.processStatus).toBe('running')

      // ZERO running row appears above any done row, and strictly ONE spinner exists!
      let seenRunning = false
      for (const r of rows) {
        if (r.dataset.processStatus === 'running') seenRunning = true
        else expect(seenRunning).toBe(false)
      }
      expect(env.streamMount.queryByClass('v5-spin-svg')).toHaveLength(1)

      // Now turn_trace updates to ALSO include its own `feedback` + `canvas_focus` rows ->
      // MUST deduplicate so `已提交改进反馈` and `已在左侧打开` NEVER render twice!
      const traceWithMatchingFeedbackAndFocus = {
        seq: 305,
        createdAt: '2026-12-26T15:10:06.000Z',
        actor: { role: 'agent' },
        payload: {
          kind: 'team_activity',
          taskType: 'turn_trace',
          dispatchId: 'trace_chrono_1',
          waveId: 'tk_chrono_1',
          status: 'working',
          summary: JSON.stringify({
            v: 1,
            turnKey: 'tk_chrono_1',
            stats: { total: 4, read: 2, command: 0, search: 0, write: 0, collab: 0, other: 2 },
            rows: [
              { id: 'rd_c1', kind: 'read', status: 'done', verb: '查阅了 2 份文件', summary: '需求说明.pdf, 补充记录.docx' },
              { id: 'tr_fbk_1', kind: 'feedback', status: 'done', verb: '已提交改进反馈', summary: '已提交改进反馈 (不含项目原文)' },
              { id: 'tr_foc_1', kind: 'canvas_focus', status: 'done', verb: '已在左侧打开', basename: '技术方案总稿.docx', section: '§4.2', page: 12, summary: '已在左侧打开 《技术方案总稿.docx》 §4.2' },
              { id: 'gap_chrono', kind: 'thought', status: 'running', verb: '正在思考', summary: '正在整合分析结果并规划下一步…', startedAt: '2026-12-26T15:10:06.000Z' },
            ],
          }),
        },
      }
      state.events.push(traceWithMatchingFeedbackAndFocus)
      hydrateV5EventIntoState(traceWithMatchingFeedbackAndFocus)
      dock.syncFromState()

      const rowsAfterDedup = env.streamMount.queryByClass('v5-p-row')
      expect(rowsAfterDedup).toHaveLength(4)
      expect(rowsAfterDedup.filter((r) => r.dataset.processKind === 'feedback')).toHaveLength(1)
      expect(rowsAfterDedup.filter((r) => r.dataset.processKind === 'canvas_focus')).toHaveLength(1)
      expect(rowsAfterDedup[3]!.classList.contains('v5-p-live-anchor')).toBe(true)

      dock.destroy()
    } finally {
      env.restore()
    }
  })

  it('15. groups multi-turn F1 stream (.is-historical vs .is-current), formats compact settled summaries cleanly, and animates live -> settled collapse with clickable 《filename》', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T14:18:00.000Z'))
    const env = installV5DomEnv()
    try {
      // Pure helper coverage for all compact summary permutations
      expect(
        formatSettledTurnCompactSummary(
          [{ kind: 'thought', status: 'done', durationMs: 38_000 }],
          { total: 52, read: 20, command: 19, search: 9, write: 4, collab: 0, other: 0 },
        ).text,
      ).toBe('思考 38s · 完成 52 步')
      expect(
        formatSettledTurnCompactSummary([
          { kind: 'read', status: 'done', verb: '查阅了 8 份文件' },
        ]).text,
      ).toBe('完成 8 步')
      expect(
        formatSettledTurnCompactSummary([
          { kind: 'thought', status: 'done', durationMs: 12_000 },
        ]).text,
      ).toBe('思考 12s')

      state.activeProjectId = 'prj_f1_turns'
      state.chatProjectId = 'prj_f1_turns'
      state.activeProject = { id: 'prj_f1_turns', title: '华南智算中心投标方案', status: 'in_progress' }

      const histTrace1 = {
        seq: 2,
        createdAt: '2026-12-26T14:06:14.000Z',
        actor: { role: 'agent' },
        payload: {
          kind: 'team_activity',
          taskType: 'turn_trace',
          dispatchId: 'tr_h1',
          waveId: 'tk_h1',
          status: 'done',
          summary: JSON.stringify({
            v: 1,
            turnKey: 'tk_h1',
            stats: { total: 6, read: 4, command: 2, search: 0, write: 0, collab: 0, other: 0 },
            rows: [
              { id: 'h1_th', kind: 'thought', status: 'done', verb: '思考了', durationMs: 14_000 },
              { id: 'h1_rd', kind: 'read', status: 'done', verb: '查阅了 4 份文件', summary: '目录索引' },
            ],
          }),
        },
      }
      const liveTrace2 = {
        seq: 5,
        createdAt: '2026-12-26T14:18:00.000Z',
        actor: { role: 'agent' },
        payload: {
          kind: 'team_activity',
          taskType: 'turn_trace',
          dispatchId: 'tr_cur',
          waveId: 'tk_cur',
          status: 'working',
          summary: JSON.stringify({
            v: 1,
            turnKey: 'tk_cur',
            stats: { total: 52, read: 20, command: 19, search: 9, write: 4, collab: 0, other: 0 },
            rows: [
              { id: 'c_th', kind: 'thought', status: 'done', verb: '思考了', durationMs: 38_000 },
              { id: 'c_rd', kind: 'read', status: 'done', verb: '查阅了 9 份文件', summary: '评分细则.xlsx' },
              { id: 'c_run', kind: 'command', status: 'running', verb: '正在执行命令', summary: '盘点目录树', startedAt: '2026-12-26T14:17:58.000Z' },
            ],
          }),
        },
      }
      state.events = [
        { seq: 1, createdAt: '2026-12-26T14:06:00.000Z', actor: { role: 'customer' }, payload: { kind: 'text', body: '现在做完了吗' } },
        histTrace1,
        { seq: 3, createdAt: '2026-12-26T14:06:15.000Z', actor: { role: 'agent' }, payload: { kind: 'text', body: '还没到终稿阶段。' } },
        { seq: 4, createdAt: '2026-12-26T14:17:20.000Z', actor: { role: 'customer' }, payload: { kind: 'text', body: '我说你手上的目录' } },
        liveTrace2,
      ]
      hydrateV5EventIntoState(histTrace1)
      hydrateV5EventIntoState(liveTrace2)

      const dock = createV5StreamDock({ doc: env.doc, win: env.win, storageOverride: env.storage })!
      const turns = env.streamMount.queryByClass('v5-s2d-turn')
      expect(turns).toHaveLength(2)
      // Turn 1 is historical -> rendered straight in .is-settled-compact with zero collapse flicker!
      expect(turns[0]!.classList.contains('is-historical')).toBe(true)
      const histRail = turns[0]!.queryByClass('v5-s2d-rail-wrap')[0]!
      expect(histRail.classList.contains('is-settled-compact')).toBe(true)
      expect(histRail.classList.contains('is-collapsing')).toBe(false)
      expect(histRail.textContent).toContain('思考 14s · 完成 6 步')

      // Turn 2 is current & running -> expanded rail + single live anchor!
      expect(turns[1]!.classList.contains('is-current')).toBe(true)
      const curRail = turns[1]!.queryByClass('v5-s2d-rail-wrap')[0]!
      expect(curRail.classList.contains('is-expanded')).toBe(true)
      expect(curRail.queryByClass('v5-p-live-anchor')).toHaveLength(1)

      // Agent reply arrives for Turn 2 with canvas_focus -> smoothly triggers 280ms collapse!
      const settledTrace2 = {
        seq: 6,
        createdAt: '2026-12-26T14:18:05.000Z',
        actor: { role: 'agent' },
        payload: {
          kind: 'team_activity',
          taskType: 'turn_trace',
          dispatchId: 'tr_cur',
          waveId: 'tk_cur',
          status: 'done',
          summary: JSON.stringify({
            v: 1,
            turnKey: 'tk_cur',
            stats: { total: 52, read: 20, command: 19, search: 9, write: 4, collab: 0, other: 0 },
            rows: [
              { id: 'c_th', kind: 'thought', status: 'done', verb: '思考了', durationMs: 38_000 },
              { id: 'c_foc', kind: 'canvas_focus', status: 'done', verb: '已在左侧打开', basename: '00-项目资料目录全景.md', summary: '已在左侧打开 《00-项目资料目录全景.md》' },
            ],
          }),
        },
      }
      state.events.push(
        settledTrace2,
        { seq: 7, createdAt: '2026-12-26T14:18:06.000Z', actor: { role: 'agent' }, payload: { kind: 'text', body: '已完成手头 356 份资料盘点。' } },
      )
      hydrateV5EventIntoState(settledTrace2)
      dock.syncFromState()

      expect(curRail.classList.contains('is-settled-compact')).toBe(true)
      expect(curRail.classList.contains('is-collapsing')).toBe(true)
      expect(curRail.textContent).toContain('思考 38s · 完成 52 步')
      expect(curRail.textContent).toContain('已打开')
      const docLink = curRail.queryByClass('v5-p-doc-link')[0]!
      expect(docLink.textContent).toBe('《00-项目资料目录全景.md》')
      docLink.click()
      expect(
        env.dispatched.some(
          (d) => d.type === 'xuzhang:canvas-focus' && (d.detail as { basename?: string }).basename === '00-项目资料目录全景.md',
        ),
      ).toBe(true)

      vi.advanceTimersByTime(300)
      expect(curRail.classList.contains('is-collapsing')).toBe(false)
      expect(env.streamMount.queryByClass('v5-p-retry-link')).toHaveLength(0)
      expect(env.streamMount.querySelectorAll('details')).toHaveLength(0)

      dock.destroy()
    } finally {
      env.restore()
    }
  })

  it('16. renders F1 Porcelain Decision Strip for all real card types & quickOptions, invokes onRespondCard/onSendMessage, and collapses responded cards to ✓ 已确认', async () => {
    const env = installV5DomEnv()
    try {
      state.activeProjectId = 'prj_f1_cards'
      state.chatProjectId = 'prj_f1_cards'
      state.activeProject = { id: 'prj_f1_cards', title: '决策条全形态测试', status: 'in_progress' }

      const cardCalls: Array<{ cardId: string; payload: Record<string, unknown> }> = []
      const sentMsgs: Array<{ body: string; opts: Record<string, unknown> }> = []

      const dock = createV5StreamDock({
        doc: env.doc,
        win: env.win,
        storageOverride: env.storage,
        onRespondCard: async (cardId: string, payload: Record<string, unknown>) => {
          cardCalls.push({ cardId, payload })
        },
        onSendMessage: async (body: string, opts: Record<string, unknown> = {}) => {
          sentMsgs.push({ body, opts })
        },
      })!

      state.events = [
        { seq: 1, createdAt: '2026-12-26T14:10:00.000Z', actor: { role: 'customer' }, payload: { kind: 'text', body: '请先给个推进方案' } },
        // 1) clarification_form (select field options)
        {
          seq: 2,
          createdAt: '2026-12-26T14:10:05.000Z',
          actor: { role: 'agent' },
          payload: {
            kind: 'card',
            cardId: 'crd_clarify_1',
            status: 'open',
            card: {
              type: 'clarification_form',
              title: '下一步建议',
              fields: [
                {
                  id: 'next_step',
                  label: '推进顺序',
                  type: 'select',
                  options: [
                    { value: 'redlines', label: '深度拆解管控规范与合规红线', description: '锁定 14 条否决项' },
                    { value: 'outline', label: '围绕当前目标搭建工程结构与大纲', description: '对齐评分权重' },
                  ],
                },
              ],
            },
          },
        },
        // 2) proposal / approval_gate (already responded via card_response!)
        {
          seq: 3,
          createdAt: '2026-12-26T14:10:10.000Z',
          actor: { role: 'agent' },
          payload: {
            kind: 'card',
            cardId: 'crd_prop_2',
            status: 'open',
            card: {
              type: 'approval_gate',
              title: '目录架构提案',
              summary: '按三层结构归档',
              scopeItems: [{ label: '建立三层工程仓库' }],
              approveLabel: 'Approve & Continue',
              reviseLabel: 'Request Revision',
            },
          },
        },
        {
          seq: 4,
          createdAt: '2026-12-26T14:10:15.000Z',
          actor: { role: 'customer' },
          payload: {
            kind: 'card_response',
            cardId: 'crd_prop_2',
            cardType: 'approval_gate',
            action: 'approve',
            comment: '确认按三层目录结构推进',
          },
        },
        // 3) deliverable_bundle
        {
          seq: 5,
          createdAt: '2026-12-26T14:11:00.000Z',
          actor: { role: 'agent' },
          payload: {
            kind: 'card',
            cardId: 'crd_deliv_3',
            status: 'open',
            card: {
              type: 'deliverable_bundle',
              version: 'v2.4',
              title: '阶段成稿验收',
              summary: '共 2 份正式交付件',
              files: [{ fileId: 'f1', filename: '总稿.docx', path: '总稿.docx', mimeType: 'application/docx', bytes: 1024, sha256: 'a'.repeat(64) }],
            },
          },
        },
        // 4) vault_proposal
        {
          seq: 6,
          createdAt: '2026-12-26T14:11:10.000Z',
          actor: { role: 'agent' },
          payload: {
            kind: 'card',
            cardId: 'crd_vault_4',
            status: 'open',
            card: {
              type: 'vault_proposal',
              title: '沉淀企业资料库',
              summary: '建议入库复用',
              items: [{ proposalItemId: 'vp_1', category: 'policy', title: '安全红线清单', content: {} }],
            },
          },
        },
        // 5) text message with payload.meta.quickOptions
        {
          seq: 7,
          createdAt: '2026-12-26T14:12:00.000Z',
          actor: { role: 'agent' },
          payload: {
            kind: 'text',
            body: '已完成全部资料梳理，请选择下一项：',
            meta: {
              quickOptions: [
                { label: '先清理 356 份资料干扰项并归档', hint: '隔离 29 份重复', prompt: '请帮我先清理并隔离 29 份重复扫描件' },
                { label: '直接生成技术分 60 分映射表', hint: '对齐 9 大评分项' },
              ],
            },
          },
        },
      ]
      dock.syncFromState()

      // Responded card (crd_prop_2) renders collapsed 1-line confirmation!
      const confirmedStrips = env.streamMount.queryByClass('v5-decision-confirmed')
      expect(confirmedStrips).toHaveLength(1)
      expect(confirmedStrips[0]!.textContent).toContain('✓')
      expect(confirmedStrips[0]!.textContent).toContain('已确认：确认按三层目录结构推进')

      // clarification_form renders authentic Antigravity `问题 1 / 1` Q&A stepper (NEVER `下一步建议`!)
      const qaSteppers = env.streamMount.queryByClass('v5-qa-stepper')
      expect(qaSteppers).toHaveLength(1)
      expect(qaSteppers[0]!.textContent).toContain('问题 1 / 1')
      expect(qaSteppers[0]!.textContent).not.toContain('下一步建议')
      expect(qaSteppers[0]!.textContent).toContain('①')
      expect(qaSteppers[0]!.textContent).toContain('锁定 14 条否决项')

      // Open non-question cards (deliverable snapshot, vault) + quickOptions render F1 decision strips with honest semantic headers!
      const openStrips = env.streamMount.queryByClass('v5-decision-strip')
      expect(openStrips).toHaveLength(3)
      expect(openStrips[0]!.textContent).toContain('阶段交付')
      expect(openStrips[0]!.textContent).not.toContain('确认验收成稿')
      expect(openStrips[1]!.textContent).toContain('存入企业资料库')
      expect(openStrips[2]!.textContent).toContain('快捷回复')

      // Clicking 1-question single-select option #1 invokes onRespondCard and collapses in-place!
      qaSteppers[0]!.queryByClass('v5-qa-opt')[0]!.click()
      await Promise.resolve()
      expect(cardCalls[0]).toEqual({
        cardId: 'crd_clarify_1',
        payload: { action: 'submit', values: { next_step: 'redlines' }, comment: '深度拆解管控规范与合规红线' },
      })

      // Deliverable bundle keeps clean follow-up revision only (destructive accept button removed!)
      openStrips[0]!.queryByClass('v5-dec-item')[0]!.click()
      await Promise.resolve()
      expect(cardCalls[1]).toEqual({ cardId: 'crd_deliv_3', payload: { action: 'request_changes' } })

      // Clicking vault commit invokes { action: 'commit_vault', approvedItemIds: ['vp_1'] }
      openStrips[1]!.queryByClass('v5-dec-item')[0]!.click()
      await Promise.resolve()
      expect(cardCalls[2]).toEqual({
        cardId: 'crd_vault_4',
        payload: { action: 'commit_vault', approvedItemIds: ['vp_1'] },
      })

      // Clicking quickOption invokes onSendMessage with promptText and collapses strip!
      openStrips[2]!.queryByClass('v5-dec-item')[0]!.click()
      await Promise.resolve()
      expect(sentMsgs).toHaveLength(1)
      expect(sentMsgs[0]!.body).toBe('请帮我先清理并隔离 29 份重复扫描件')
      expect(env.streamMount.queryByClass('v5-decision-confirmed')).toHaveLength(5)

      dock.destroy()

      // Verify mountV5StreamDock wires ctx.handleRespondCard cleanly!
      const handleRespondCardSpy = vi.fn(async () => ({ ok: true }))
      const ctx: Record<string, unknown> = {
        sendingMessage: false,
        handleRespondCard: handleRespondCardSpy,
        handleSendTextMessage: vi.fn(),
      }
      state.events = [
        {
          seq: 90,
          createdAt: '2026-12-26T14:20:00.000Z',
          actor: { role: 'agent' },
          payload: {
            kind: 'card',
            cardId: 'crd_ctx_90',
            status: 'open',
            card: { type: 'option_list', title: '选择交付格式', options: [{ id: 'docx', label: '导出 Word 总稿' }] },
          },
        },
      ]
      const mounted = mountV5StreamDock(ctx, { doc: env.doc, win: env.win, storageOverride: env.storage })!
      env.streamMount.queryByClass('v5-dec-item')[0]!.click()
      await Promise.resolve()
      expect(handleRespondCardSpy).toHaveBeenCalledWith('crd_ctx_90', {
        action: 'submit',
        values: { selection: 'docx' },
        comment: '导出 Word 总稿',
      })
      mounted.destroy()
    } finally {
      env.restore()
    }
  })

  it('17. handles xuzhang:quote-to-chat chip inside C3 pill, clears on × or submit, and forwards clipboard file paste while keeping plain-text paste native', async () => {
    const env = installV5DomEnv()
    try {
      state.activeProjectId = 'prj_c3_quote'
      state.chatProjectId = 'prj_c3_quote'
      state.activeProject = { id: 'prj_c3_quote', title: '引用与粘贴测试', status: 'in_progress' }

      const sentPayloads: Array<{ body: string; opts: Record<string, unknown> }> = []
      const pickedFiles: unknown[][] = []
      const dock = createV5StreamDock({
        doc: env.doc,
        win: env.win,
        storageOverride: env.storage,
        onSendMessage: async (body: string, opts: Record<string, unknown> = {}) => {
          sentPayloads.push({ body, opts })
        },
        onFilesPicked: (files: unknown[]) => {
          pickedFiles.push(files)
        },
      })!

      // #v5-c3-input exists and quote chip is initially hidden
      const c3Input = env.doc.getElementById('v5-c3-input')!
      expect(c3Input).toBe(dock.c3Composer!.inputEl)
      expect(env.composerMount.queryByClass('v5-c3-quote-chip')).toHaveLength(0)

      // Dispatch `xuzhang:quote-to-chat` -> syncs state.activeQuote, renders chip inside C3 pill, focuses input!
      env.win.dispatchEvent({
        type: 'xuzhang:quote-to-chat',
        detail: {
          fileId: 'fil_pan_00',
          filename: '00-项目资料目录全景.md',
          sectionTitle: '待复核风险',
          selectedText: '包含 14 条一票否决硬约束，建议先确认推进顺序',
        },
      })
      expect(state.activeQuote).toMatchObject({
        fileId: 'fil_pan_00',
        filename: '00-项目资料目录全景.md',
        selectedText: '包含 14 条一票否决硬约束，建议先确认推进顺序',
      })
      expect(c3Input.focused).toBe(true)
      const chips = env.composerMount.queryByClass('v5-c3-quote-chip')
      expect(chips).toHaveLength(1)
      expect(chips[0]!.textContent).toContain('❝')
      expect(chips[0]!.textContent).toContain('《00-项目资料目录全景.md》')
      expect(chips[0]!.textContent).toContain('包含 14 条一票否决硬约束')

      // Clicking × clears state.activeQuote & removes chip
      chips[0]!.queryByClass('v5-c3-quote-rm')[0]!.click()
      expect(state.activeQuote).toBeNull()
      expect(env.composerMount.queryByClass('v5-c3-quote-chip')).toHaveLength(0)

      // Re-quote and submit an idle message -> passes { quote } to onSendMessage & clears activeQuote!
      env.win.dispatchEvent({
        type: 'xuzhang:quote-to-chat',
        detail: { fileId: 'fil_1', filename: '评分细则.xlsx', selectedText: '技术分 60 分权重矩阵' },
      })
      await dock.handleComposerSubmit('请按这条权重重新排序大纲')
      expect(sentPayloads).toHaveLength(1)
      expect(sentPayloads[0]!.body).toBe('请按这条权重重新排序大纲')
      expect(sentPayloads[0]!.opts.quote).toMatchObject({
        fileId: 'fil_1',
        filename: '评分细则.xlsx',
        selectedText: '技术分 60 分权重矩阵',
      })
      expect(state.activeQuote).toBeNull()
      expect(env.composerMount.queryByClass('v5-c3-quote-chip')).toHaveLength(0)

      // Clipboard file/image paste -> calls preventDefault() & forwards files to onFilesPicked!
      const fakeImg = { name: 'screenshot.png', size: 42_000, type: 'image/png' }
      const preventFilePaste = vi.fn()
      c3Input.dispatch('paste', {
        clipboardData: { files: [fakeImg] },
        preventDefault: preventFilePaste,
      })
      expect(preventFilePaste).toHaveBeenCalledTimes(1)
      expect(pickedFiles).toEqual([[fakeImg]])

      // Plain-text paste (empty files) -> stays 100% native (no preventDefault, no onFilesPicked)
      const preventTextPaste = vi.fn()
      c3Input.dispatch('paste', {
        clipboardData: { files: [] },
        preventDefault: preventTextPaste,
      })
      expect(preventTextPaste).not.toHaveBeenCalled()
      expect(pickedFiles).toHaveLength(1)

      dock.destroy()
    } finally {
      env.restore()
    }
  })

  it('18. enforces strict per-turn isolation for feedback/process events (zero cross-turn x3 stacking) and domain-neutral honest live anchor phases (fbk_4876e8fde725)', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T16:00:00.000Z'))
    const env = installV5DomEnv()
    try {
      // Honest static live anchor label: ZERO fake 4.5s rotating phrases & ZERO fabricated file-reading claims!
      expect(LIVE_ANCHOR_PHASES).toEqual(['等待服务端进展…'])
      for (const phrase of LIVE_ANCHOR_PHASES) {
        expect(phrase).not.toContain('正在核对项目资料与脉络')
        expect(phrase).not.toContain('正在推演分析与执行路径')
        expect(phrase).not.toContain('正在组织思路')
      }

      state.activeProjectId = 'prj_fbk_isolation'
      state.chatProjectId = 'prj_fbk_isolation'
      state.activeProject = { id: 'prj_fbk_isolation', title: '跨轮次隔离回归', status: 'in_progress' }
      state.awaitingFrontdesk = true

      const makeTrace = (seq: number, traceId: string, turnKey: string, thoughtId: string) => ({
        seq,
        createdAt: '2026-12-26T16:00:01.000Z',
        actor: { role: 'agent' },
        payload: {
          kind: 'team_activity',
          taskType: 'turn_trace',
          dispatchId: traceId,
          waveId: turnKey,
          status: 'done',
          summary: JSON.stringify({
            v: 1,
            turnKey,
            stats: { total: 1, read: 0, command: 0, search: 0, write: 0, collab: 0, other: 1 },
            rows: [
              { id: thoughtId, kind: 'thought', status: 'done', verb: '思考了', durationMs: 3000 },
            ],
          }),
        },
      })
      const makeFeedback = (seq: number, eventId: string) => ({
        seq,
        createdAt: '2026-12-26T16:00:02.000Z',
        actor: { role: 'agent' },
        payload: {
          kind: 'team_activity',
          taskType: 'feedback',
          dispatchId: eventId,
          status: 'done',
          targetScope: 'feedback|done|已提交改进反馈|0',
          targetSection: '产品改进反馈',
          summary: '已提交改进反馈 (不含项目原文)',
        },
      })

      const tr1 = makeTrace(2, 'tr_iso_1', 'tk_iso_1', 'th_iso_1')
      const fbk1 = makeFeedback(3, 'fbk_turn_1')
      const tr2 = makeTrace(6, 'tr_iso_2', 'tk_iso_2', 'th_iso_2')
      const fbk2 = makeFeedback(7, 'fbk_turn_2')
      const fbk3 = makeFeedback(10, 'fbk_turn_3')
      // Duplicate identical feedback within Turn 3 (same seq/eventId replay)
      const fbk3Dup = makeFeedback(10, 'fbk_turn_3_dup')

      state.events = [
        // Turn 1
        { seq: 1, createdAt: '2026-12-26T15:58:00.000Z', actor: { role: 'customer' }, payload: { kind: 'text', body: '第 1 轮反馈：按钮不好找' } },
        tr1,
        fbk1,
        { seq: 4, createdAt: '2026-12-26T15:58:05.000Z', actor: { role: 'agent' }, payload: { kind: 'text', body: '已记录第 1 条反馈。' } },
        // Turn 2
        { seq: 5, createdAt: '2026-12-26T15:59:00.000Z', actor: { role: 'customer' }, payload: { kind: 'text', body: '第 2 轮反馈：加载文案不真实' } },
        tr2,
        fbk2,
        { seq: 8, createdAt: '2026-12-26T15:59:05.000Z', actor: { role: 'agent' }, payload: { kind: 'text', body: '已记录第 2 条反馈。' } },
        // Turn 3 (currently running & expanded!)
        { seq: 9, createdAt: '2026-12-26T16:00:00.000Z', actor: { role: 'customer' }, payload: { kind: 'text', body: '第 3 轮反馈：卡片没弹窗' } },
        fbk3,
        fbk3Dup,
      ]
      for (const e of [tr1, fbk1, tr2, fbk2, fbk3, fbk3Dup]) {
        hydrateV5EventIntoState(e)
      }
      // Also inject a historical seq-only process row in s2dProcessRowsById belonging to Turn 1 (seq 3)
      // to verify Step 2b routes by seq and NEVER dumps historical entries into Turn 3!
      state.s2dProcessRowsById['hist_only_fbk_t1'] = {
        eventId: 'hist_only_fbk_t1',
        kind: 'feedback',
        status: 'done',
        verb: '已提交改进反馈',
        summary: '已提交改进反馈 (不含项目原文)',
        seq: 3,
      }
      state.s2dProcessRowOrder.push('hist_only_fbk_t1')

      const dock = createV5StreamDock({ doc: env.doc, win: env.win, storageOverride: env.storage })!

      const turns = env.streamMount.queryByClass('v5-s2d-turn')
      expect(turns).toHaveLength(3)

      // Turn 3 is expanded and live -> MUST contain strictly ONE feedback row (ZERO x3 cross-turn stacking!)
      const turn3Rows = turns[2]!.queryByClass('v5-p-row')
      const turn3FeedbackRows = turn3Rows.filter((r) => r.dataset.processKind === 'feedback')
      expect(turn3FeedbackRows).toHaveLength(1)
      expect(turn3FeedbackRows[0]!.dataset.eventId).toBe('fbk_turn_3')

      // Live anchor on Turn 3 uses honest static waiting copy (never fabricated phrases)
      const anchor = dock.s2dStream!.getLiveAnchorElement()!
      expect(anchor.textContent).toContain('等待服务端进展…')
      expect(anchor.textContent).not.toContain('正在核对项目资料与脉络')

      // Verify Turn 1 and Turn 2 each remained isolated (compact summary with 1 step, never leaked into Turn 3)
      expect(turns[0]!.queryByClass('v5-s2d-rail-wrap')).toHaveLength(1)
      expect(turns[1]!.queryByClass('v5-s2d-rail-wrap')).toHaveLength(1)
      expect(turns[2]!.queryByClass('v5-s2d-rail-wrap')).toHaveLength(1)

      dock.destroy()
    } finally {
      env.restore()
    }
  })

  it('19. renders Antigravity-style 问题 1 / N Q&A Stepper for multi-question clarification_form, supports multiple open cards, submits Zod-valid payload, and auto-scrolls on live SSE card arrival (fbk_b10a9c4e805d)', async () => {
    const env = installV5DomEnv()
    try {
      state.activeProjectId = 'prj_qa_stepper'
      state.chatProjectId = 'prj_qa_stepper'
      state.activeProject = { id: 'prj_qa_stepper', title: '互动表单步进器测试', status: 'awaiting_customer' }

      const submittedCards: Array<{ cardId: string; payload: Record<string, unknown> }> = []
      const dock = createV5StreamDock({
        doc: env.doc,
        win: env.win,
        storageOverride: env.storage,
        onRespondCard: async (cardId: string, payload: Record<string, unknown>) => {
          submittedCards.push({ cardId, payload })
        },
      })!

      // Simulate user near bottom of stream BEFORE live SSE cards arrive (cold state has .is-cold)
      expect(dock.s2dStream!.el.classList.contains('is-cold')).toBe(true)
      env.streamMount.clientHeight = 500
      env.streamMount.scrollHeight = 800
      env.streamMount.scrollTop = 300

      // Push TWO open clarification_form cards + one approval_gate + one revision_quote
      state.events = [
        { seq: 1, createdAt: '2026-12-26T16:10:00.000Z', actor: { role: 'customer' }, payload: { kind: 'text', body: '帮我规划华南智算中心投标方案' } },
        {
          seq: 2,
          createdAt: '2026-12-26T16:10:03.000Z',
          actor: { role: 'agent' },
          payload: {
            kind: 'card',
            cardId: 'crd_qa_multi_1',
            status: 'open',
            card: {
              type: 'clarification_form',
              title: '请确认投标方案关键参数',
              description: '回答以下 3 个问题后即可启动大纲生成',
              submitLabel: 'Submit',
              fields: [
                {
                  id: 'priority_dim',
                  label: '本次优先突破哪类评分维度？',
                  type: 'select',
                  required: true,
                  helpText: '单选，可在下方补充特殊要求',
                  options: [
                    { value: 'tech_depth', label: '技术方案深度', description: '占比 60%，重点强化架构与实景案例' },
                    { value: 'commercial_edge', label: '商务报价优势', description: '占比 30%，优化成本结构' },
                  ],
                },
                {
                  id: 'focus_modules',
                  label: '需要重点补强的章节模块有哪些？',
                  type: 'multiselect',
                  required: true,
                  options: [
                    { value: 'liquid_cooling', label: '液冷散热方案', description: 'PUE <= 1.15' },
                    { value: 'sla_ops', label: '驻场运维 SLA', description: '7x24 小时响应' },
                    { value: 'security_audit', label: '等保三级合规' },
                  ],
                },
                {
                  id: 'deadline_note',
                  label: '期望初稿交付时间与特别说明',
                  type: 'text',
                  required: true,
                  placeholder: '例如：本周五 18:00 前输出初稿',
                },
              ],
            },
          },
        },
        {
          seq: 3,
          createdAt: '2026-12-26T16:10:04.000Z',
          actor: { role: 'agent' },
          payload: {
            kind: 'card',
            cardId: 'crd_qa_second_2',
            status: 'open',
            card: {
              type: 'clarification_form',
              title: '下一步建议', // Even if server sends generic title, stepper NEVER displays `下一步建议`!
              fields: [
                {
                  id: 'need_quote_sheet',
                  label: '是否同步生成 Excel 报价测算表？',
                  type: 'boolean',
                  required: false,
                },
              ],
            },
          },
        },
        {
          seq: 4,
          createdAt: '2026-12-26T16:10:05.000Z',
          actor: { role: 'agent' },
          payload: {
            kind: 'card',
            cardId: 'crd_gate_sem',
            status: 'open',
            card: {
              type: 'approval_gate',
              title: '目录架构提案',
              summary: '按三层结构归档',
              scopeItems: [{ label: '建立工程目录' }],
            },
          },
        },
      ]

      // Simulate scrollHeight growing significantly after live SSE cards mount -> auto-scroll must reveal!
      env.streamMount.scrollHeight = 1450
      dock.syncFromState()
      expect(env.streamMount.scrollTop).toBe(1450)

      // BOTH open clarification_form cards render cleanly without hiding or swallowing either!
      const steppers = env.streamMount.queryByClass('v5-qa-stepper')
      expect(steppers).toHaveLength(2)

      const stepper1 = steppers[0]!
      const stepper2 = steppers[1]!

      // Stepper 2 NEVER displays `下一步建议`, falls back to calm title + `问题 1 / 1`
      expect(stepper2.textContent).toContain('问题 1 / 1')
      expect(stepper2.textContent).toContain('Agent 需要确认以下问题')
      expect(stepper2.textContent).not.toContain('下一步建议')

      // Non-question approval_gate displays honest semantic header `方案确认`
      const decisionStrips = env.streamMount.queryByClass('v5-decision-strip')
      expect(decisionStrips).toHaveLength(1)
      expect(decisionStrips[0]!.textContent).toContain('方案确认')

      // Step 1 of 3 (single-select): verify badge, title, question, options, optional other input, no prev btn
      expect(stepper1.queryByClass('v5-qa-badge')[0]!.textContent).toBe('问题 1 / 3')
      expect(stepper1.textContent).toContain('请确认投标方案关键参数')
      expect(stepper1.textContent).toContain('本次优先突破哪类评分维度？')
      expect(stepper1.textContent).not.toContain('下一步建议')
      expect(stepper1.querySelector('[data-qa-action="prev"]')).toBeNull()
      expect(stepper1.querySelector('[data-qa-custom-input="true"]')).toBeTruthy()

      // Select option ① (`tech_depth`) + optional note, then advance via `下一题 →`
      stepper1.queryByClass('v5-qa-opt')[0]!.click()
      expect(stepper1.queryByClass('v5-qa-opt')[0]!.classList.contains('is-selected')).toBe(true)
      const q1Custom = stepper1.querySelector('[data-qa-custom-input="true"]')!
      q1Custom.value = '优先展示液冷案例'
      q1Custom.dispatch('input')
      stepper1.querySelector('[data-qa-action="next"]')!.click()

      // Step 2 of 3 (multi-select): verify `问题 2 / 3`, `[← 上一题]`, multi-select toggles + custom input
      expect(stepper1.queryByClass('v5-qa-badge')[0]!.textContent).toBe('问题 2 / 3')
      expect(stepper1.textContent).toContain('需要重点补强的章节模块有哪些？')
      expect(stepper1.querySelector('[data-qa-action="prev"]')).toBeTruthy()

      // Toggle option ① & ②, plus add custom module in `其他 / 补充说明`
      stepper1.queryByClass('v5-qa-opt')[0]!.click()
      stepper1.queryByClass('v5-qa-opt')[1]!.click()
      const q2Custom = stepper1.querySelector('[data-qa-custom-input="true"]')!
      q2Custom.value = '碳足迹测算附表'
      q2Custom.dispatch('input')

      // Test navigating back via `[← 上一题]` preserves Step 1 selection, then forward to Step 3!
      stepper1.querySelector('[data-qa-action="prev"]')!.click()
      expect(stepper1.queryByClass('v5-qa-badge')[0]!.textContent).toBe('问题 1 / 3')
      expect(stepper1.queryByClass('v5-qa-opt')[0]!.classList.contains('is-selected')).toBe(true)
      stepper1.querySelector('[data-qa-action="next"]')!.click()
      stepper1.querySelector('[data-qa-action="next"]')!.click()

      // Step 3 of 3 (text input + final obsidian `[提交回答]`)
      expect(stepper1.queryByClass('v5-qa-badge')[0]!.textContent).toBe('问题 3 / 3')
      expect(stepper1.textContent).toContain('期望初稿交付时间与特别说明')
      const submitBtn = stepper1.querySelector('[data-qa-action="submit"]')!
      expect(submitBtn.textContent).toBe('提交回答')

      const q3Input = stepper1.querySelector('[data-qa-custom-input="true"]')!
      q3Input.value = '本周五 18:00 前交付'
      q3Input.dispatch('input')
      submitBtn.click()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()

      // Verify exact submission payload AND strict Zod schema validity!
      expect(submittedCards).toHaveLength(1)
      expect(submittedCards[0]!.cardId).toBe('crd_qa_multi_1')
      const parsed = CardResponseInputSchema.parse(submittedCards[0]!.payload)
      expect(parsed).toMatchObject({
        action: 'submit',
        values: {
          priority_dim: 'tech_depth',
          focus_modules: ['liquid_cooling', 'sla_ops', '碳足迹测算附表'],
          deadline_note: '本周五 18:00 前交付',
        },
      })
      expect(parsed.comment).toContain('技术方案深度（补充：优先展示液冷案例）')
      expect(parsed.comment).toContain('液冷散热方案、驻场运维 SLA、碳足迹测算附表')
      expect(parsed.comment).toContain('本周五 18:00 前交付')

      // Card 1 collapses to `✓ 已确认` while Card 2 remains open & interactive!
      expect(env.streamMount.queryByClass('v5-decision-confirmed')).toHaveLength(1)
      expect(env.streamMount.queryByClass('v5-qa-stepper')).toHaveLength(1)

      dock.destroy()
    } finally {
      env.restore()
    }
  })

  it('20. suppresses duplicate right-column .v5-update-whisper when V5 Topbar owns #v5-topbar-update-slot (U1-A), while keeping standalone fallback working', () => {
    const env = installV5DomEnv()
    try {
      // Case A: Standalone (no #v5-topbar-update-slot) -> renders `.v5-update-whisper`
      const dockStandalone = createV5StreamDock({ doc: env.doc, win: env.win, storageOverride: env.storage })!
      env.win.dispatchEvent({
        type: 'xuzhang:app-update-available',
        detail: { currentBuildHash: 'aaa111', latestBuildHash: 'bbb222' },
      })
      expect(dockStandalone.sseBar!.getUpdateState().visible).toBe(true)
      dockStandalone.destroy()

      // Case B: V5 Topbar owns #v5-topbar-update-slot -> suppresses duplicate right-column update bar!
      const topbarSlot = env.doc.createElement('div')
      topbarSlot.id = 'v5-topbar-update-slot'
      env.body.appendChild(topbarSlot)

      const dockWithTopbar = createV5StreamDock({ doc: env.doc, win: env.win, storageOverride: env.storage })!
      env.win.dispatchEvent({
        type: 'xuzhang:app-update-available',
        detail: { currentBuildHash: 'aaa111', latestBuildHash: 'ccc333' },
      })
      expect(dockWithTopbar.sseBar!.getUpdateState().visible).toBe(false)
      dockWithTopbar.destroy()
    } finally {
      env.restore()
    }
  })

  it('21. renders BP-2 aligned 40px Right Conversation Island header (#v5-stream-island-head) with live turn count and status pill', () => {
    const env = installV5DomEnv()
    try {
      state.activeProjectId = 'prj_bp2_stream'
      state.chatProjectId = 'prj_bp2_stream'
      state.activeProject = { id: 'prj_bp2_stream', title: 'BP-2 对话岛测试', status: 'in_progress' }

      const dock = createV5StreamDock({ doc: env.doc, win: env.win, storageOverride: env.storage })!
      const head = env.doc.getElementById('v5-stream-island-head')!
      expect(head).toBeTruthy()
      expect(head.textContent).toContain('项目主对话')
      expect(head.textContent).toContain('协同执行')
      expect(env.doc.getElementById('v5-stream-head-meta')?.textContent).toBe('新会话')
      expect(env.doc.getElementById('v5-stream-head-pill')?.classList.contains('is-hidden')).toBe(true)

      // Add 2 customer turns + pending interactive card -> updates meta & status pill
      state.events = [
        { seq: 1, actor: { role: 'customer' }, payload: { kind: 'text', body: '第一轮问题' } },
        { seq: 2, actor: { role: 'agent' }, payload: { kind: 'text', body: '第一轮答复' } },
        { seq: 3, actor: { role: 'customer' }, payload: { kind: 'text', body: '第二轮问题' } },
        {
          seq: 4,
          actor: { role: 'agent' },
          payload: { kind: 'card', cardId: 'crd_1', status: 'pending', title: '确认口径', questions: [] },
        },
      ]
      dock.syncFromState()
      expect(env.doc.getElementById('v5-stream-head-meta')?.textContent).toBe('2 轮')
      expect(env.doc.getElementById('v5-stream-head-pill')?.textContent).toBe('待确认')
      expect(env.doc.getElementById('v5-stream-head-pill')?.classList.contains('is-hidden')).toBe(false)

      // Card reply settles Frontdesk even if background studioStatus is running -> stays `待确认`
      state.studioStatus = { state: 'running', startedAt: new Date().toISOString() }
      dock.syncFromState()
      expect(head.querySelector('.v5-stream-head-dot')?.classList.contains('is-running')).toBe(false)
      expect(env.doc.getElementById('v5-stream-head-pill')?.textContent).toBe('待确认')

      // Running state while awaiting Frontdesk updates live dot & pill to `执行中`
      state.awaitingFrontdesk = true
      dock.syncFromState()
      expect(head.querySelector('.v5-stream-head-dot')?.classList.contains('is-running')).toBe(true)
      expect(env.doc.getElementById('v5-stream-head-pill')?.textContent).toBe('执行中')

      // Destroy removes injected header cleanly
      dock.destroy()
      expect(env.doc.getElementById('v5-stream-island-head')).toBeNull()
    } finally {
      env.restore()
    }
  })

  it('22. isolates worker turn_trace from Main S2-D, unlocks Frontdesk while workers run in A3-L1, deduplicates/sanitizes specialists, freezes done clocks, and clamps stale 56m timers (real prj_a63fff7d-bd1 replay fixture)', () => {
    vi.useFakeTimers()
    // Simulated wall clock: 08:26:37Z (2m after customer turn at 08:24:37Z, 57m after prior turn at 07:29:21Z)
    vi.setSystemTime(new Date('2026-12-26T08:26:37.000Z'))
    const env = installV5DomEnv()
    try {
      state.activeProjectId = 'prj_real_replay'
      state.chatProjectId = 'prj_real_replay'
      state.activeProject = { id: 'prj_real_replay', title: '供应链寻源项目（356份资料）', status: 'in_progress' }

      const longAnalystBrief =
        '对供应链寻源项目全量 356 份资料执行完整去重与版本链梳理（跳过部署包/压缩包），重点对照《5-初验》22 份模板核查《04初验阶段-第2次提交》54 份材料的齐套性、未更新冻结副本与缺项，输出结构化体检清单至 01-初验与终验齐套体检清单。'
      const longWriterBrief =
        '基于项目最新正式提交基线（设计第5次、出厂测试仿真V1.4、初验第2次、终验第1次），梳理项目统一核心事实口径及终验阶段待补齐材料清单与编制优先级，输出至 03-项目核心口径与终验补齐路线图，为后续正式交付件编制打好底稿。'

      state.events = [
        // Prior turn 56+ minutes earlier (`07:29Z`)
        {
          seq: 1533,
          createdAt: '2026-12-26T07:29:21.000Z',
          actor: { role: 'customer' },
          payload: { kind: 'text', body: '上一轮：核对初验模板' },
        },
        {
          seq: 1542,
          createdAt: '2026-12-26T07:29:49.000Z',
          actor: { role: 'agent' },
          payload: { kind: 'text', body: '上一轮已完成回复。' },
        },
        // Current turn (`08:24:37Z`): "你开一下swarm，我看一下效果"
        {
          seq: 1569,
          createdAt: '2026-12-26T08:24:37.569Z',
          actor: { role: 'customer' },
          payload: { kind: 'text', body: '你开一下swarm，我看一下效果' },
        },
        // Frontdesk dispatches 3 specialists (`tc_frontdesk_*` initially running)
        {
          seq: 1582,
          createdAt: '2026-12-26T08:25:19.798Z',
          actor: { role: 'agent' },
          payload: {
            kind: 'team_activity',
            taskType: 'background_tasks',
            lane: 'frontdesk',
            dispatchId: 'bg_17:1569',
            summary: JSON.stringify({
              tasks: [
                { taskId: 'tc_frontdesk_1569_i1', primitive: 'agent', name: '审标拆解员', model: 'Gemini Neon (High)', actionVerb: '协同核验中…', state: 'running', startedAt: '2026-12-26T08:25:16.901Z', updatedAt: '2026-12-26T08:25:16.901Z', clickable: false },
                { taskId: 'tc_frontdesk_1569_i2', primitive: 'agent', name: '合规质检', model: 'Gemini Neon (High)', actionVerb: '协同核验中…', state: 'running', startedAt: '2026-12-26T08:25:16.902Z', updatedAt: '2026-12-26T08:25:16.902Z', clickable: false },
                { taskId: 'tc_frontdesk_1569_i3', primitive: 'agent', name: '技术主笔', model: 'Gemini Neon (High)', actionVerb: '协同核验中…', state: 'running', startedAt: '2026-12-26T08:25:16.913Z', updatedAt: '2026-12-26T08:25:16.913Z', clickable: false },
              ],
            }),
          },
        },
        // Worker #1 trace arrives BEFORE coordinator answer (previously caused stacked 2nd collapsed line!)
        {
          seq: 1587,
          createdAt: '2026-12-26T08:25:32.300Z',
          actor: { role: 'agent', agentRole: 'tech_writer', agentLabel: '技术主笔' },
          payload: {
            kind: 'team_activity',
            taskType: 'turn_trace',
            lane: 'worker',
            agentRole: 'tech_writer',
            agentLabel: '技术主笔',
            dispatchId: 'trace_wk_dsp_20261226_writer_01_1798273518675',
            waveId: 'wave_20261226_01',
            status: 'working',
            summary: JSON.stringify({
              v: 1,
              turnKey: 'wk_writer_01',
              stats: { total: 36, read: 20, command: 4, search: 6, write: 4, collab: 0, other: 2 },
              rows: [
                { id: 'w_r1', kind: 'read', status: 'done', verb: '查阅了 20 份文件', summary: '参考文稿 ×20' },
                { id: 'w_r2', kind: 'read', status: 'running', verb: '正在查阅文件', summary: '目标项目文档', startedAt: '2026-12-26T08:25:32.000Z' },
              ],
            }),
          },
        },
        // Coordinator's finished Frontdesk reply (`seq=1593`)
        {
          seq: 1593,
          createdAt: '2026-12-26T08:25:33.573Z',
          actor: { role: 'agent' },
          payload: { kind: 'text', body: '已经启动多专才并行协作组，三路同时开工，你可以继续在主对话发消息。' },
        },
        // Final Frontdesk turn_trace (25 steps, done)
        {
          seq: 1597,
          createdAt: '2026-12-26T08:25:34.969Z',
          actor: { role: 'agent', agentRole: 'coordinator', agentLabel: '交付统筹' },
          payload: {
            kind: 'team_activity',
            taskType: 'turn_trace',
            lane: 'frontdesk',
            agentRole: 'coordinator',
            agentLabel: '交付统筹',
            dispatchId: 'trace_frontdesk_1569_1798273478100',
            waveId: '17:1569:1798273478100',
            status: 'done',
            summary: JSON.stringify({
              v: 1,
              turnKey: '17:1569:1798273478100',
              stats: { total: 25, read: 9, command: 0, search: 0, write: 1, collab: 6, other: 9 },
              rows: [
                { id: 'fd_th', kind: 'thought', status: 'done', verb: '思考了', durationMs: 14_000 },
                { id: 'fd_rd', kind: 'read', status: 'done', verb: '查阅了 9 份文件', summary: '总览目录.md' },
                { id: 'fd_msg', kind: 'message_subagent', status: 'done', verb: '已联络 3 位专才', summary: '审标拆解员 · 合规质检 · 技术主笔' },
              ],
            }),
          },
        },
        // Frontdesk dispatch tool calls return (`tc_frontdesk_*` prematurely mark `done` at 08:25:42Z!)
        {
          seq: 1601,
          createdAt: '2026-12-26T08:25:42.961Z',
          actor: { role: 'agent' },
          payload: {
            kind: 'team_activity',
            taskType: 'background_tasks',
            lane: 'frontdesk',
            dispatchId: 'bg_17:1569',
            summary: JSON.stringify({
              tasks: [
                { taskId: 'tc_frontdesk_1569_i1', primitive: 'agent', name: '审标拆解员', model: 'Gemini Neon (High)', actionVerb: '已完成', state: 'done', startedAt: '2026-12-26T08:25:16.901Z', updatedAt: '2026-12-26T08:25:42.094Z', clickable: false },
                { taskId: 'tc_frontdesk_1569_i2', primitive: 'agent', name: '合规质检', model: 'Gemini Neon (High)', actionVerb: '已完成', state: 'done', startedAt: '2026-12-26T08:25:16.902Z', updatedAt: '2026-12-26T08:25:42.094Z', clickable: false },
                { taskId: 'tc_frontdesk_1569_i3', primitive: 'agent', name: '技术主笔', model: 'Gemini Neon (High)', actionVerb: '已完成', state: 'done', startedAt: '2026-12-26T08:25:16.913Z', updatedAt: '2026-12-26T08:25:42.094Z', clickable: false },
              ],
            }),
          },
        },
        // Worker #2 trace arrives AFTER coordinator answer (previously caused giant expanded rail BELOW reply!)
        {
          seq: 1657,
          createdAt: '2026-12-26T08:26:30.000Z',
          actor: { role: 'agent', agentRole: 'bid_analyst', agentLabel: '审标拆解员' },
          payload: {
            kind: 'team_activity',
            taskType: 'turn_trace',
            lane: 'worker',
            agentRole: 'bid_analyst',
            agentLabel: '审标拆解员',
            dispatchId: 'trace_wk_dsp_20261226_analyst_01_1798273518675',
            waveId: 'wave_20261226_01',
            status: 'working',
            summary: JSON.stringify({
              v: 1,
              turnKey: 'wk_analyst_01',
              stats: { total: 44, read: 24, command: 8, search: 2, write: 6, collab: 2, other: 2 },
              rows: [
                { id: 'a_th', kind: 'thought', status: 'done', verb: '思考了', durationMs: 9_000 },
                { id: 'a_wr', kind: 'write', status: 'running', verb: '正在修订文稿', summary: '01-初验与终验齐套体检清单.md', startedAt: '2026-12-26T08:26:28.000Z' },
              ],
            }),
          },
        },
      ]

      state.studioStatus = {
        state: 'running',
        taskType: 'analyze',
        startedAt: '2026-12-26T07:29:30.000Z', // Stale 57m timestamp!
        updatedAt: '2026-12-26T08:25:44.988Z',
        specialists: [
          {
            role: 'bid_analyst',
            label: '审标拆解员',
            state: 'working',
            dispatchId: 'dsp_20261226_analyst_01',
            taskType: 'analyze',
            summary: longAnalystBrief,
            updatedAt: '2026-12-26T08:25:18.675Z',
          },
          { role: 'compliance_qa', label: '合规质检', state: 'idle' },
          {
            role: 'tech_writer',
            label: '技术主笔',
            state: 'working',
            dispatchId: 'dsp_20261226_writer_01',
            taskType: 'draft',
            summary: longWriterBrief,
            updatedAt: '2026-12-26T08:25:18.675Z',
          },
          { role: 'delivery_lead', label: '交付统筹', state: 'idle' },
        ],
      }

      hydrateV5EventsBatch(state.events, state.studioStatus)
      state.awaitingFrontdesk = false

      // 1. Verify lane tagging on s2dTurnTracesById
      expect(state.s2dTurnTracesById['trace_frontdesk_1569_1798273478100']?.lane).toBe('frontdesk')
      expect(state.s2dTurnTracesById['trace_wk_dsp_20261226_writer_01_1798273518675']?.lane).toBe('worker')
      expect(state.s2dTurnTracesById['trace_wk_dsp_20261226_analyst_01_1798273518675']?.lane).toBe('worker')

      const dock = createV5StreamDock({ doc: env.doc, win: env.win, storageOverride: env.storage })!

      // 2. Main S2-D stream on the "你开一下swarm" turn:
      //    ONLY ONE collapsed line (`完成 25 步`) ABOVE the coordinator's answer and ZERO rows below!
      const turns = env.streamMount.queryByClass('v5-s2d-turn')
      expect(turns).toHaveLength(2)
      const latestTurn = turns[1]!
      const railsInLatestTurn = latestTurn.queryByClass('v5-s2d-rail-wrap')
      expect(railsInLatestTurn).toHaveLength(1)
      expect(railsInLatestTurn[0]!.dataset.railState).toBe('settled-compact')
      expect(railsInLatestTurn[0]!.textContent).toContain('完成 25 步')
      expect(railsInLatestTurn[0]!.textContent).not.toContain('36 步')
      expect(railsInLatestTurn[0]!.textContent).not.toContain('44 步')

      // Strictly confirm rail sits BEFORE the answer and nothing follows the answer
      const latestChildren = latestTurn.children
      const railIdx = latestChildren.findIndex((c) => c.classList.contains('v5-s2d-rail-wrap'))
      const ansIdx = latestChildren.findIndex((c) => c.classList.contains('v5-open-ans'))
      expect(railIdx).toBeGreaterThan(0)
      expect(ansIdx).toBeGreaterThan(railIdx)
      expect(latestChildren.slice(ansIdx + 1)).toHaveLength(0)

      // 3. Frontdesk MUST be idle while background workers run in A3-L1!
      expect(dock.isEngineRunning()).toBe(false)
      expect(dock.heartbeat!.isRunning()).toBe(false)
      expect(dock.heartbeat!.el.classList.contains('is-collapsed')).toBe(true)
      expect(dock.c3Composer!.getOrbMode()).toBe('send')

      // 4. A3-L1 Console: deduplicated specialists, short <= 18 char actionVerbs, ZERO 150-char prompts!
      expect(state.backgroundTasks).toHaveLength(3)
      const names = state.backgroundTasks.map((t: { name: string }) => t.name)
      expect(new Set(names).size).toBe(3)
      expect(names).toEqual(['审标拆解员', '合规质检', '技术主笔'])

      const byName = new Map(
        state.backgroundTasks.map((t: { name: string; state: string; actionVerb: string; model: string | null; stepCount?: number }) => [
          t.name,
          t,
        ]),
      )
      expect(byName.get('审标拆解员')).toMatchObject({
        state: 'running',
        model: 'Gemini Neon (High)',
        actionVerb: '撰写修订中…',
        stepCount: 44,
      })
      expect(byName.get('技术主笔')).toMatchObject({
        state: 'running',
        model: 'Gemini Neon (High)',
        actionVerb: '查阅文件中…',
        stepCount: 36,
      })
      expect(byName.get('合规质检')).toMatchObject({
        state: 'done',
        model: 'Gemini Neon (High)',
        actionVerb: '已完成',
      })

      for (const t of state.backgroundTasks as Array<{ actionVerb: string }>) {
        expect(Array.from(t.actionVerb).length).toBeLessThanOrEqual(18)
        expect(t.actionVerb).not.toContain('356')
        expect(t.actionVerb).not.toContain('去重')
      }

      // 5. Finished `done` task clock MUST stay frozen at `updatedAt - startedAt` (`25s`) even 10 minutes later!
      const qaRowBefore = env.consoleMount.queryByClass('v5-fn-row-static').find((r) => r.textContent.includes('合规质检'))!
      expect(qaRowBefore.queryByClass('v5-fn-clk')[0]?.textContent).toBe('25s')
      expect(qaRowBefore.querySelector('[data-clock-start]')).toBeNull()
      vi.advanceTimersByTime(10 * 60_000)
      dock.syncFromState()
      const qaRowAfter10m = env.consoleMount.queryByClass('v5-fn-row-static').find((r) => r.textContent.includes('合规质检'))!
      expect(qaRowAfter10m.queryByClass('v5-fn-clk')[0]?.textContent).toBe('25s')

      // 6. Fresh Frontdesk turn with stale 56m-old coordinatorReceiptState / studioStatus timestamps -> timer starts at 0s (NEVER 56m)!
      const freshTurnNowIso = new Date().toISOString()
      state.events.push({
        seq: 1700,
        createdAt: freshTurnNowIso,
        actor: { role: 'customer' },
        payload: { kind: 'text', body: '顺便帮我看下终验模板缺口' },
      })
      state.awaitingFrontdesk = true
      state.coordinatorReceiptState = {
        stage: 'thinking',
        active: true,
        startedAt: '2026-12-26T07:29:22.000Z', // Stale timestamp from 67 minutes ago!
      }
      dock.syncFromState()

      expect(dock.isEngineRunning()).toBe(true)
      expect(dock.heartbeat!.isRunning()).toBe(true)
      const secText = dock.heartbeat!.el.queryByClass('v5-hb-sec')[0]?.textContent || ''
      expect(secText).toMatch(/^[0-2]s$/)
      expect(secText).not.toContain('m')

      // Re-hydrating studioStatus with 150-char summary again must still never leak prompt text or create duplicates
      hydrateStudioSpecialistsIntoV5State(state.studioStatus)
      expect(state.backgroundTasks).toHaveLength(3)
      for (const t of state.backgroundTasks as Array<{ actionVerb: string }>) {
        expect(Array.from(t.actionVerb).length).toBeLessThanOrEqual(18)
      }

      dock.destroy()
    } finally {
      env.restore()
    }
  })

  it('23. guarantees 0 DOM node replacements & zero CSS animation flicker on settled compact rails (○ 完成 25 步) across repeated syncFromState() calls, worker SSE bursts, and full events array refreshes', async () => {
    const css = await readFile(path.join(WEB_DIR, 'styles/features/v5-stream/index.css'), 'utf8')
    const restingRule = css.match(/^\.v5-p-settled-line\s*\{[^}]*\}/m)?.[0] || ''
    expect(restingRule).toBeTruthy()
    expect(restingRule).not.toContain('animation:')
    expect(css).toContain('.v5-s2d-rail-wrap.is-collapsing .v5-p-settled-line { animation: v5CompactFadeIn 240ms ease; }')

    const env = installV5DomEnv()
    try {
      state.activeProjectId = 'prj_no_flicker'
      state.chatProjectId = 'prj_no_flicker'
      state.activeProject = { id: 'prj_no_flicker', title: '零闪烁回归测试', status: 'in_progress' }

      const settledTrace = {
        seq: 1597,
        createdAt: '2026-12-26T08:25:34.969Z',
        actor: { role: 'agent', agentRole: 'coordinator', agentLabel: '交付统筹' },
        payload: {
          kind: 'team_activity',
          taskType: 'turn_trace',
          lane: 'frontdesk',
          dispatchId: 'trace_frontdesk_1569_stable',
          waveId: '17:1569:stable',
          status: 'done',
          summary: JSON.stringify({
            v: 1,
            turnKey: '17:1569:stable',
            stats: { total: 25, read: 9, command: 0, search: 0, write: 1, collab: 6, other: 9 },
            rows: [
              { id: 'fd_rd', kind: 'read', status: 'done', verb: '查阅了 9 份文件', summary: '总览目录.md' },
              { id: 'fd_msg', kind: 'message_subagent', status: 'done', verb: '已联络 3 位专才', summary: '审标拆解员 · 合规质检 · 技术主笔' },
            ],
          }),
        },
      }

      state.events = [
        { seq: 1569, createdAt: '2026-12-26T08:24:37.569Z', actor: { role: 'customer' }, payload: { kind: 'text', body: '你开一下swarm，我看一下效果' } },
        settledTrace,
        { seq: 1593, createdAt: '2026-12-26T08:25:33.573Z', actor: { role: 'agent' }, payload: { kind: 'text', body: '已经启动多专才并行协作组，三路同时开工。' } },
      ]
      hydrateV5EventsBatch(state.events, null)

      const dock = createV5StreamDock({ doc: env.doc, win: env.win, storageOverride: env.storage })!

      const railEl = env.streamMount.queryByClass('v5-s2d-rail-wrap')[0]!
      const settledLineBefore = railEl.queryByClass('v5-p-settled-line')[0]!
      const ringBefore = settledLineBefore.queryByClass('v5-g-ring')[0]!
      const txtBefore = settledLineBefore.queryByClass('v5-p-settled-txt')[0]!
      expect(railEl.dataset.railState).toBe('settled-compact')
      expect(railEl.classList.contains('is-collapsing')).toBe(false)
      expect(txtBefore.textContent).toBe('完成 25 步')

      // Spy on ALL DOM child mutations on both railEl and settledLineBefore + forced-layout scrollHeight reads
      const railReplaceSpy = vi.spyOn(railEl, 'replaceChildren')
      const railRemoveSpy = vi.spyOn(railEl, 'removeChild')
      const railAppendSpy = vi.spyOn(railEl, 'appendChild')
      const lineReplaceSpy = vi.spyOn(settledLineBefore, 'replaceChildren')
      let scrollHeightReads = 0
      let storedScrollHeight = env.streamMount.scrollHeight
      Object.defineProperty(env.streamMount, 'scrollHeight', {
        configurable: true,
        get() {
          scrollHeightReads += 1
          return storedScrollHeight
        },
        set(v: number) {
          storedScrollHeight = v
        },
      })

      // Burst A: 10 repeated idle syncFromState() calls
      for (let i = 0; i < 10; i += 1) {
        dock.syncFromState()
      }

      // Burst B: 10 live Swarm worker SSE events (worker traces + file_updated + background_tasks)
      for (let i = 0; i < 10; i += 1) {
        const wkEvt = {
          seq: 1600 + i,
          createdAt: '2026-12-26T08:26:00.000Z',
          actor: { role: 'agent', agentRole: 'bid_analyst', agentLabel: '审标拆解员' },
          payload: {
            kind: 'team_activity',
            taskType: 'turn_trace',
            lane: 'worker',
            dispatchId: `trace_wk_burst_${i % 3}`,
            status: 'working',
            summary: JSON.stringify({
              v: 1,
              turnKey: `wk_${i % 3}`,
              stats: { total: 10 + i, read: 5 + i, command: 2, search: 1, write: 2, collab: 0, other: 0 },
              rows: [{ id: `w_${i}`, kind: 'read', status: 'running', verb: '正在查阅文件', summary: `资料_${i}.pdf` }],
            }),
          },
        }
        state.events.push(wkEvt)
        hydrateV5EventIntoState(wkEvt)
        dock.syncFromState()
      }

      // Burst C: 10 full state.events array-ref replacements (simulating refreshActiveProjectMeta)
      for (let i = 0; i < 10; i += 1) {
        state.events = state.events.slice()
        dock.syncFromState()
      }

      // STRICT ASSERTION: 0 DOM node replacements, 0 forced-layout scrollHeight reads & exact same DOM element identity!
      expect(railReplaceSpy).not.toHaveBeenCalled()
      expect(railRemoveSpy).not.toHaveBeenCalled()
      expect(railAppendSpy).not.toHaveBeenCalled()
      expect(lineReplaceSpy).not.toHaveBeenCalled()
      expect(scrollHeightReads).toBe(0)
      expect(railEl.queryByClass('v5-p-settled-line')[0]).toBe(settledLineBefore)
      expect(settledLineBefore.queryByClass('v5-g-ring')[0]).toBe(ringBefore)
      expect(settledLineBefore.queryByClass('v5-p-settled-txt')[0]).toBe(txtBefore)
      expect(railEl.classList.contains('is-collapsing')).toBe(false)

      // Even when settled count updates (25 -> 26) & gains a canvas_focus doc link, lineEl patches IN-PLACE!
      const updatedTrace = {
        ...settledTrace,
        seq: 1650,
        payload: {
          ...settledTrace.payload,
          summary: JSON.stringify({
            v: 1,
            turnKey: '17:1569:stable',
            stats: { total: 26, read: 10, command: 0, search: 0, write: 1, collab: 6, other: 9 },
            rows: [
              { id: 'fd_rd', kind: 'read', status: 'done', verb: '查阅了 10 份文件', summary: '总览目录.md' },
              { id: 'fd_foc', kind: 'canvas_focus', status: 'done', verb: '已在左侧打开', basename: '01-体检清单.md', summary: '已在左侧打开 《01-体检清单.md》' },
            ],
          }),
        },
      }
      state.events.push(updatedTrace)
      hydrateV5EventIntoState(updatedTrace)
      dock.syncFromState()

      expect(railReplaceSpy).not.toHaveBeenCalled()
      expect(railEl.queryByClass('v5-p-settled-line')[0]).toBe(settledLineBefore)
      expect(txtBefore.textContent).toBe('完成 26 步')
      const docBtn = settledLineBefore.queryByClass('v5-p-doc-link')[0]!
      expect(docBtn.textContent).toBe('《01-体检清单.md》')
      docBtn.click()
      expect(
        env.dispatched.some(
          (d) => d.type === 'xuzhang:canvas-focus' && (d.detail as { basename?: string }).basename === '01-体检清单.md',
        ),
      ).toBe(true)

      dock.destroy()
    } finally {
      env.restore()
    }
  })

  it('24. prevents renderEditorialMarkdown infinite loops on Unicode line separators/edge syntax, coalesces burst xuzhang:v5-state-sync via rAF, skips redundant dock DOM rebuilds, and stops all timers when idle', () => {
    vi.useFakeTimers()
    const env = installV5DomEnv()
    try {
      // 1. Adversarial Markdown inputs that previously caused synchronous main-thread infinite loops
      const mdHost = env.doc.createElement('div')
      const trickyMarkdown = [
        '## 一级\u2028含行分隔符标题',
        '### 二级\u2029含段分隔符标题',
        '##### 五级标题',
        '# ',
        '正文包含 **** 空加粗与 `` 空行内代码与 [](https://example.com)',
        '| 列1 | 列2 |',
        '非分隔行继续',
        '```json',
        '{"unclosed": true}',
      ].join('\n')
      renderEditorialMarkdown(mdHost, trickyMarkdown, env.doc)
      expect(mdHost.queryByClass('v5-ans-h').length).toBeGreaterThanOrEqual(3)
      expect(mdHost.queryByClass('v5-ans-code')).toHaveLength(1)
      expect(mdHost.textContent).toContain('含行分隔符标题')

      // 2. rAF coalescing on burst xuzhang:v5-state-sync dispatches
      const rafCallbacks: Array<() => void> = []
      const cancelledIds: number[] = []
      let nextRafId = 1
      const winWithRaf = env.win as unknown as Record<string, unknown>
      winWithRaf.requestAnimationFrame = vi.fn((cb: () => void) => {
        rafCallbacks.push(cb)
        return nextRafId++
      })
      winWithRaf.cancelAnimationFrame = vi.fn((id: number) => {
        cancelledIds.push(id)
      })

      state.activeProjectId = 'prj_raf_timers'
      state.chatProjectId = 'prj_raf_timers'
      state.activeProject = { id: 'prj_raf_timers', title: 'rAF与定时器测试', status: 'in_progress' }
      const nowIso = new Date().toISOString()
      state.backgroundTasks = [
        { taskId: 'ag_1', primitive: 'agent', name: '审标拆解员', model: 'Gemini Neon', actionVerb: '查阅文件中…', state: 'running', startedAt: nowIso, clickable: false },
      ]

      const dock = createV5StreamDock({ doc: env.doc, win: env.win, storageOverride: env.storage })!
      const syncSpy = vi.spyOn(dock.s2dStream!, 'sync')
      const a3ReplaceSpy = vi.spyOn(dock.a3Console!.viewportEl, 'replaceChildren')
      const r1ReplaceSpy = vi.spyOn(dock.r1Rating!.el, 'replaceChildren')

      // Fire 20 rapid xuzhang:v5-state-sync events in the same frame -> strictly 1 rAF scheduled!
      for (let i = 0; i < 20; i += 1) {
        env.win.dispatchEvent({ type: 'xuzhang:v5-state-sync', detail: { seq: i } })
      }
      expect(rafCallbacks).toHaveLength(1)
      expect(syncSpy).not.toHaveBeenCalled()

      // Flush the single animation frame -> runs sync ONCE, and unchanged A3/R1 do 0 replaceChildren!
      rafCallbacks.shift()!()
      expect(syncSpy).toHaveBeenCalledTimes(1)
      expect(a3ReplaceSpy).not.toHaveBeenCalled()
      expect(r1ReplaceSpy).not.toHaveBeenCalled()

      // 3. Running -> idle stops ALL setInterval timers cleanly (0 dangling timers!)
      state.studioStatus = { state: 'running', startedAt: nowIso }
      dock.syncFromState()
      expect(vi.getTimerCount()).toBeGreaterThan(0)

      state.studioStatus = { state: 'idle' }
      state.backgroundTasks = [
        { taskId: 'ag_1', primitive: 'agent', name: '审标拆解员', model: 'Gemini Neon', actionVerb: '已完成', state: 'done', startedAt: nowIso, updatedAt: nowIso, clickable: false },
      ]
      dock.syncFromState()
      expect(vi.getTimerCount()).toBe(0)

      // Pending rAF is cancelled cleanly on destroy()
      env.win.dispatchEvent({ type: 'xuzhang:v5-state-sync', detail: {} })
      expect(rafCallbacks).toHaveLength(1)
      dock.destroy()
      expect(cancelledIds).toHaveLength(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      env.restore()
    }
  })

  it('25. resets A3-L1 worker timers cleanly per dispatchId wave (never 6h morning accumulation), blocks newer done -> older running reversion, and suppresses false running timers while sseCatchingUp is true', () => {
    vi.useFakeTimers()
    // Wall clock: 15:00:35Z (6 hours after 09:00:00Z morning wave)
    vi.setSystemTime(new Date('2026-12-26T15:00:35.000Z'))
    const env = installV5DomEnv()
    try {
      state.activeProjectId = 'prj_a3_wave_reset'
      state.chatProjectId = 'prj_a3_wave_reset'
      state.activeProject = { id: 'prj_a3_wave_reset', title: '跨波次计时器回归', status: 'in_progress' }
      state.sseCatchingUp = false

      // 1. Morning Wave (09:00:00Z -> 09:05:00Z, done) + Evening Wave (15:00:00Z -> running at 15:00:35Z)
      const morningTrace = {
        seq: 120,
        createdAt: '2026-12-26T09:05:00.000Z',
        actor: { role: 'agent', agentRole: 'tech_writer', agentLabel: '技术主笔' },
        payload: {
          kind: 'team_activity',
          taskType: 'turn_trace',
          lane: 'worker',
          agentRole: 'tech_writer',
          agentLabel: '技术主笔',
          dispatchId: 'trace_wk_dsp_morning_01_1798275600000',
          status: 'done',
          summary: JSON.stringify({
            v: 1,
            turnKey: 'wk_morning_01',
            stats: { total: 18, read: 10, write: 8, command: 0, search: 0, collab: 0, other: 0 },
            rows: [
              { id: 'm1', kind: 'read', status: 'done', verb: '查阅了文件', summary: '招标文件.pdf', startedAt: '2026-12-26T09:00:00.000Z' },
              { id: 'm2', kind: 'write', status: 'done', verb: '修订了文稿', summary: '第1章.md', startedAt: '2026-12-26T09:04:00.000Z' },
            ],
          }),
        },
      }
      const eveningRunningTrace = {
        seq: 980,
        createdAt: '2026-12-26T15:00:15.000Z',
        actor: { role: 'agent', agentRole: 'tech_writer', agentLabel: '技术主笔' },
        payload: {
          kind: 'team_activity',
          taskType: 'turn_trace',
          lane: 'worker',
          agentRole: 'tech_writer',
          agentLabel: '技术主笔',
          dispatchId: 'trace_wk_dsp_evening_02_1798297200000',
          status: 'working',
          summary: JSON.stringify({
            v: 1,
            turnKey: 'wk_evening_02',
            stats: { total: 4, read: 3, write: 1, command: 0, search: 0, collab: 0, other: 0 },
            rows: [
              { id: 'e1', kind: 'read', status: 'done', verb: '查阅了文件', summary: '终版修改清单.md', startedAt: '2026-12-26T15:00:00.000Z' },
              { id: 'e2', kind: 'write', status: 'running', verb: '正在修订文稿', summary: '第5章.md', startedAt: '2026-12-26T15:00:10.000Z' },
            ],
          }),
        },
      }

      hydrateV5EventsBatch([morningTrace, eveningRunningTrace], null)
      const dock = createV5StreamDock({ doc: env.doc, win: env.win, storageOverride: env.storage })!

      expect(state.backgroundTasks).toHaveLength(1)
      const eveningTask = state.backgroundTasks[0] as {
        state: string
        startedAt: string
        dispatchId?: string
        stepCount?: number
      }
      expect(eveningTask.state).toBe('running')
      expect(eveningTask.startedAt).toBe('2026-12-26T15:00:00.000Z')
      expect(eveningTask.dispatchId).toBe('trace_wk_dsp_evening_02_1798297200000')
      expect(eveningTask.stepCount).toBe(4)

      const runningRow = env.consoleMount.queryByClass('v5-fn-row-static')[0]!
      const runningClk = runningRow.queryByClass('v5-fn-clk')[0]?.textContent || ''
      expect(runningClk).toBe('35s') // 15:00:35 - 15:00:00, NEVER 360m35s!

      // 2. Evening wave finishes done at 15:02:00Z -> frozen at 2m00s
      vi.setSystemTime(new Date('2026-12-26T15:05:00.000Z'))
      hydrateV5EventIntoState({
        seq: 1010,
        createdAt: '2026-12-26T15:02:00.000Z',
        actor: { role: 'agent', agentRole: 'tech_writer', agentLabel: '技术主笔' },
        payload: {
          kind: 'team_activity',
          taskType: 'turn_trace',
          lane: 'worker',
          agentRole: 'tech_writer',
          agentLabel: '技术主笔',
          dispatchId: 'trace_wk_dsp_evening_02_1798297200000',
          status: 'done',
          summary: JSON.stringify({
            v: 1,
            turnKey: 'wk_evening_02',
            stats: { total: 9, read: 5, write: 4, command: 0, search: 0, collab: 0, other: 0 },
            rows: [
              { id: 'e1', kind: 'read', status: 'done', verb: '查阅了文件', summary: '终版修改清单.md', startedAt: '2026-12-26T15:00:00.000Z' },
              { id: 'e2', kind: 'write', status: 'done', verb: '修订了文稿', summary: '第5章.md', startedAt: '2026-12-26T15:00:10.000Z' },
            ],
          }),
        },
      })
      dock.syncFromState()
      expect(state.backgroundTasks[0]?.state).toBe('done')
      expect(env.consoleMount.queryByClass('v5-fn-clk')[0]?.textContent).toBe('2m00s')

      // 3. Monotonic done guard: replaying an older working worker turn_trace OR older studioStatus MUST NOT revert newer done -> running or drag startedAt back to 09:00!
      hydrateV5EventIntoState({
        seq: 105,
        createdAt: '2026-12-26T09:02:00.000Z',
        actor: { role: 'agent', agentRole: 'tech_writer', agentLabel: '技术主笔' },
        payload: {
          kind: 'team_activity',
          taskType: 'turn_trace',
          lane: 'worker',
          agentRole: 'tech_writer',
          agentLabel: '技术主笔',
          dispatchId: 'trace_wk_dsp_morning_01_1798275600000',
          status: 'working',
          summary: JSON.stringify({
            v: 1,
            turnKey: 'wk_morning_01',
            rows: [{ id: 'm_old', kind: 'write', status: 'running', verb: '正在修订文稿', startedAt: '2026-12-26T09:00:00.000Z' }],
          }),
        },
      })
      hydrateStudioSpecialistsIntoV5State({
        state: 'running',
        updatedAt: '2026-12-26T09:02:30.000Z',
        specialists: [
          {
            role: 'tech_writer',
            label: '技术主笔',
            state: 'working',
            dispatchId: 'dsp_morning_01',
            taskType: 'draft',
            summary: '旧波次任务',
            updatedAt: '2026-12-26T09:02:30.000Z',
          },
        ],
      })
      dock.syncFromState()

      expect(state.backgroundTasks).toHaveLength(1)
      expect(state.backgroundTasks[0]).toMatchObject({
        state: 'done',
        actionVerb: '已完成',
        startedAt: '2026-12-26T15:00:00.000Z',
        updatedAt: '2026-12-26T15:02:00.000Z',
      })
      expect(env.consoleMount.queryByClass('v5-fn-clk')[0]?.textContent).toBe('2m00s')
      expect(env.consoleMount.querySelector('[data-clock-start]')).toBeNull()

      // 4. sseCatchingUp guard: while catching up behind tail, unreplied historical turn + 6h working trace
      // MUST NOT start false 6h running timers in heartbeat OR live `.v5-p-dur[data-live-timer="true"]` inside `.v5-s2d-stream`!
      state.sseCatchingUp = true
      state.events = [
        {
          seq: 200,
          createdAt: '2026-12-26T09:00:00.000Z',
          actor: { role: 'customer' },
          payload: { kind: 'text', body: '6小时前的历史提问' },
        },
        {
          seq: 201,
          createdAt: '2026-12-26T09:00:05.000Z',
          actor: { role: 'agent', agentRole: 'coordinator', agentLabel: '交付统筹' },
          payload: {
            kind: 'team_activity',
            taskType: 'turn_trace',
            lane: 'frontdesk',
            dispatchId: 'trace_frontdesk_6h_catchup',
            status: 'working',
            summary: JSON.stringify({
              v: 1,
              turnKey: 'turn_6h_catchup',
              stats: { total: 1, read: 1, command: 0, search: 0, write: 0, collab: 0, other: 0 },
              rows: [
                {
                  id: 'bl_6h_r1',
                  kind: 'read',
                  status: 'running',
                  verb: '正在查阅文件',
                  summary: '历史招标文件.pdf',
                  startedAt: '2026-12-26T09:00:00.000Z',
                },
              ],
            }),
          },
        },
      ]
      hydrateV5EventIntoState(state.events[1])
      state.awaitingFrontdesk = true
      dock.syncFromState()

      expect(dock.isEngineRunning()).toBe(false)
      expect(dock.heartbeat!.isRunning()).toBe(false)
      expect(dock.heartbeat!.el.classList.contains('is-collapsed')).toBe(true)
      // S2-D stream MUST hold steady during catch-up: ZERO running bl_6h_r1 row or 360m live timer!
      expect(env.streamMount.querySelector('[data-event-id="bl_6h_r1"]')).toBeNull()
      expect(env.streamMount.querySelector('[data-live-timer="true"]')).toBeNull()
      expect(env.streamMount.textContent).not.toContain('360m')

      // Final settled trace & reply arrive during catch-up, then sse_synced clears sseCatchingUp -> renders settled cleanly!
      const settled6hTrace = {
        seq: 204,
        createdAt: '2026-12-26T09:00:40.000Z',
        actor: { role: 'agent', agentRole: 'coordinator', agentLabel: '交付统筹' },
        payload: {
          kind: 'team_activity',
          taskType: 'turn_trace',
          lane: 'frontdesk',
          dispatchId: 'trace_frontdesk_6h_catchup',
          status: 'done',
          summary: JSON.stringify({
            v: 1,
            turnKey: 'turn_6h_catchup',
            stats: { total: 1, read: 1, command: 0, search: 0, write: 0, collab: 0, other: 0 },
            rows: [
              {
                id: 'bl_6h_r1',
                kind: 'read',
                status: 'done',
                verb: '查阅了文件',
                summary: '历史招标文件.pdf',
                startedAt: '2026-12-26T09:00:00.000Z',
              },
            ],
          }),
        },
      }
      state.events.push(settled6hTrace, {
        seq: 205,
        createdAt: '2026-12-26T09:01:00.000Z',
        actor: { role: 'agent' },
        payload: { kind: 'text', body: '早已答复完毕' },
      })
      hydrateV5EventIntoState(settled6hTrace)
      state.awaitingFrontdesk = false
      state.sseCatchingUp = false
      dock.syncFromState()
      expect(dock.isEngineRunning()).toBe(false)
      expect(dock.heartbeat!.isRunning()).toBe(false)
      expect(env.streamMount.querySelector('[data-live-timer="true"]')).toBeNull()
      expect(env.streamMount.textContent).toContain('早已答复完毕')
      expect(env.streamMount.textContent).not.toContain('360m')

      // 5. V8 Date.parse("wave-2" | "dispatch-1" | "task-1") trap: hyphenated semantic dispatchIds MUST NOT
      // be parsed as year-2001 dates (~25.9y / 13,622,376m!) and MUST preserve semantic dispatchId!
      resetV5TurnTelemetryState()
      vi.setSystemTime(new Date('2026-12-26T15:00:45.000Z'))
      hydrateStudioSpecialistsIntoV5State({
        state: 'running',
        updatedAt: '2026-12-26T15:00:00.000Z',
        specialists: [
          {
            role: 'tech_writer',
            label: '技术主笔',
            state: 'working',
            dispatchId: 'wave-2',
            taskType: 'draft',
            summary: '撰写第5章',
            updatedAt: '2026-12-26T15:00:00.000Z',
          },
          {
            role: 'bid_analyst',
            label: '审标拆解员',
            state: 'working',
            dispatchId: 'dispatch-1',
            taskType: 'analyze',
            summary: '拆解标书',
            updatedAt: '2026-12-26T15:00:15.000Z',
          },
          {
            role: 'compliance_qa',
            label: '合规质检',
            state: 'working',
            dispatchId: 'task-1',
            taskType: 'qa',
            summary: '条款复核',
            updatedAt: '2026-12-26T15:00:30.000Z',
          },
        ],
      })
      dock.syncFromState()

      const tasksById = new Map(
        (state.backgroundTasks as Array<{ taskId: string; dispatchId?: string; startedAt: string }>).map(
          (t) => [t.taskId, t],
        ),
      )
      expect(tasksById.get('tech_writer')).toMatchObject({
        dispatchId: 'wave-2',
        startedAt: '2026-12-26T15:00:00.000Z',
      })
      expect(tasksById.get('bid_analyst')).toMatchObject({
        dispatchId: 'dispatch-1',
        startedAt: '2026-12-26T15:00:15.000Z',
      })
      expect(tasksById.get('compliance_qa')).toMatchObject({
        dispatchId: 'task-1',
        startedAt: '2026-12-26T15:00:30.000Z',
      })
      const wave2Clocks = env.consoleMount.queryByClass('v5-fn-clk').map((el) => el.textContent)
      expect(wave2Clocks).toEqual(['45s', '30s', '15s'])

      dock.destroy()
    } finally {
      state.sseCatchingUp = false
      env.restore()
    }
  })

  it('26. clears thinking immediately on reply text/card, isolates zombie historical traces, syncs multi-beat live anchor, reuses promoted live-anchor rail without teleport, animates settle-collapse height, and resets steer/card_response timers', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T16:00:05.000Z'))
    const env = installV5DomEnv()
    try {
      state.activeProjectId = 'prj_ux_micro_fixes'
      state.chatProjectId = 'prj_ux_micro_fixes'
      state.activeProject = { id: 'prj_ux_micro_fixes', title: '流式微动效与思考清除回归测试', status: 'in_progress' }

      const dock = createV5StreamDock({ doc: env.doc, win: env.win, storageOverride: env.storage })!

      // --- Part A: Live-anchor rail DOM promotion reuse (0 reparenting when first turn_trace arrives) ---
      state.events = [
        {
          seq: 100,
          createdAt: '2026-12-26T16:00:00.000Z',
          actor: { role: 'customer' },
          payload: { kind: 'text', body: '请核对这份技术规范的交付要点' },
        },
      ]
      state.awaitingFrontdesk = true
      dock.syncFromState()

      const liveAnchorBefore = dock.s2dStream!.getLiveAnchorElement()!
      expect(liveAnchorBefore).toBeTruthy()
      const railParentBefore = liveAnchorBefore.parentNode!
      expect(railParentBefore).toBeTruthy()

      const workingTrace = {
        seq: 102,
        createdAt: '2026-12-26T16:00:02.000Z',
        actor: { role: 'agent', agentRole: 'coordinator', agentLabel: '交付统筹' },
        payload: {
          kind: 'team_activity',
          taskType: 'turn_trace',
          lane: 'frontdesk',
          dispatchId: 'trace_frontdesk_t1',
          status: 'working',
          summary: JSON.stringify({
            v: 1,
            turnKey: 'tk_t1',
            stats: { total: 1, read: 1, command: 0, search: 0, write: 0, collab: 0, other: 0 },
            rows: [
              { id: 'r_rd_1', kind: 'read', status: 'done', verb: '查阅了 1 份文件', summary: '技术规范.pdf' },
              {
                id: 'gap_t1',
                kind: 'thought',
                status: 'running',
                verb: '正在思考',
                summary: '正在整合分析结果并规划下一步…',
                startedAt: '2026-12-26T16:00:02.000Z',
              },
            ],
          }),
        },
      }
      state.events.push(workingTrace)
      hydrateV5EventIntoState(workingTrace)
      dock.syncFromState()

      const liveAnchorAfterPromote = dock.s2dStream!.getLiveAnchorElement()!
      expect(liveAnchorAfterPromote).toBe(liveAnchorBefore)
      expect(liveAnchorAfterPromote.parentNode).toBe(railParentBefore)

      // Simulate real Chromium layout geometry (121px expanded -> 16px settled compact)
      // and capture exact inline style pinned at forced-reflow (`void railEl.offsetHeight`)!
      const promotedRailEl = railParentBefore as unknown as {
        classList: { contains: (c: string) => boolean }
        dataset: Record<string, string>
        style: Record<string, string>
        getBoundingClientRect?: () => { height: number }
      }
      promotedRailEl.getBoundingClientRect = () => ({
        height: promotedRailEl.classList.contains('is-settled-compact') ? 16 : 121,
      })
      const reflowSnapshots: Array<{ height: string; transition: string }> = []
      Object.defineProperty(promotedRailEl, 'offsetHeight', {
        configurable: true,
        get() {
          reflowSnapshots.push({
            height: promotedRailEl.style.height || '',
            transition: promotedRailEl.style.transition || '',
          })
          return promotedRailEl.classList.contains('is-settled-compact') ? 16 : 121
        },
      })

      // --- Part B: Reply text arrives BEFORE tool_done (gap_ still running at seq 102 <= 105!) ---
      // Thinking MUST clear immediately, rail MUST collapse with inline height transition, ZERO live anchor!
      state.events.push({
        seq: 105,
        createdAt: '2026-12-26T16:00:04.000Z',
        actor: { role: 'agent' },
        payload: { kind: 'text', body: '已核对完毕，核心交付要点共 3 项。' },
      })
      state.awaitingFrontdesk = false
      dock.syncFromState()

      expect(dock.isEngineRunning()).toBe(false)
      expect(dock.s2dStream!.getLiveAnchorElement()).toBeNull()
      expect(dock.heartbeat!.isRunning()).toBe(false)
      expect(dock.heartbeat!.el.classList.contains('is-collapsed')).toBe(true)
      expect(env.streamMount.queryByClass('v5-p-live-anchor')).toHaveLength(0)
      expect(env.streamMount.queryByClass('v5-spin-svg')).toHaveLength(0)

      // Settle-collapse pinned 121px with transition:none at forced reflow, then transitioned to 16px & clears after 290ms!
      expect(promotedRailEl.dataset.railState).toBe('settled-compact')
      expect(promotedRailEl.classList.contains('is-collapsing')).toBe(true)
      expect(reflowSnapshots).toContainEqual({ height: '121px', transition: 'none' })
      expect(promotedRailEl.style.height).toBe('16px')
      expect(promotedRailEl.style.transition).toContain('height 280ms')
      vi.advanceTimersByTime(300)
      expect(promotedRailEl.classList.contains('is-collapsing')).toBe(false)
      expect(promotedRailEl.style.height).toBe('')
      expect(promotedRailEl.style.transition).toBe('')

      // Even if a stale post-reply turn_trace arrives at seq 106 with ONLY gap_ or thought running -> STILL idle!
      const stalePostReplyGap = {
        seq: 106,
        createdAt: '2026-12-26T16:00:04.500Z',
        actor: { role: 'agent', agentRole: 'coordinator', agentLabel: '交付统筹' },
        payload: {
          kind: 'team_activity',
          taskType: 'turn_trace',
          lane: 'frontdesk',
          dispatchId: 'trace_frontdesk_t1',
          status: 'working',
          summary: JSON.stringify({
            v: 1,
            turnKey: 'tk_t1',
            stats: { total: 1, read: 1, command: 0, search: 0, write: 0, collab: 0, other: 0 },
            rows: [
              { id: 'r_rd_1', kind: 'read', status: 'done', verb: '查阅了 1 份文件', summary: '技术规范.pdf' },
              { id: 'th_post', kind: 'thought', status: 'running', verb: '正在思考', summary: '滞后思考' },
              { id: 'gap_t1', kind: 'thought', status: 'running', verb: '正在思考', summary: '滞后间隙' },
            ],
          }),
        },
      }
      state.events.push(stalePostReplyGap)
      hydrateV5EventIntoState(stalePostReplyGap)
      dock.syncFromState()
      expect(dock.isEngineRunning()).toBe(false)
      expect(env.streamMount.queryByClass('v5-spin-svg')).toHaveLength(0)

      // --- Part C: Multi-beat post-reply concrete tool keeps running & syncs liveAnchor === heartbeat ---
      const postReplyConcreteTool = {
        seq: 108,
        createdAt: '2026-12-26T16:00:05.000Z',
        actor: { role: 'agent', agentRole: 'coordinator', agentLabel: '交付统筹' },
        payload: {
          kind: 'team_activity',
          taskType: 'turn_trace',
          lane: 'frontdesk',
          dispatchId: 'trace_frontdesk_t1',
          status: 'working',
          summary: JSON.stringify({
            v: 1,
            turnKey: 'tk_t1',
            stats: { total: 2, read: 1, command: 0, search: 0, write: 1, collab: 0, other: 0 },
            rows: [
              { id: 'r_rd_1', kind: 'read', status: 'done', verb: '查阅了 1 份文件', summary: '技术规范.pdf' },
              {
                id: 'w_post_1',
                kind: 'write',
                status: 'running',
                verb: '正在修订文稿',
                summary: '交付清单.md',
                startedAt: '2026-12-26T16:00:05.000Z',
              },
            ],
          }),
        },
      }
      state.events.push(postReplyConcreteTool)
      hydrateV5EventIntoState(postReplyConcreteTool)
      dock.syncFromState()

      expect(dock.isEngineRunning()).toBe(true)
      expect(dock.heartbeat!.el.textContent).toContain('正在修订文稿')
      const multiBeatAnchor = dock.s2dStream!.getLiveAnchorElement()!
      expect(multiBeatAnchor).toBeTruthy()
      expect(multiBeatAnchor.textContent).toContain('正在修订文稿')
      // Only 1 spinner in the entire stream (the live anchor below Beat 1; pre-Beat-1 rail has 0 spinners!)
      expect(env.streamMount.queryByClass('v5-spin-svg')).toHaveLength(1)

      // --- Part D: Turn 2 card-only reply settles immediately, collapses pre-card rail, and ignores Turn 1 zombie trace ---
      // Note: trace_frontdesk_t1 at seq 108 is STILL left `running` (simulating a dropped final trace on Turn 1!)
      vi.setSystemTime(new Date('2026-12-26T16:00:20.000Z'))
      const t2Trace = {
        seq: 202,
        createdAt: '2026-12-26T16:00:18.000Z',
        actor: { role: 'agent', agentRole: 'coordinator', agentLabel: '交付统筹' },
        payload: {
          kind: 'team_activity',
          taskType: 'turn_trace',
          lane: 'frontdesk',
          dispatchId: 'trace_frontdesk_t2',
          status: 'working',
          summary: JSON.stringify({
            v: 1,
            turnKey: 'tk_t2',
            stats: { total: 1, read: 1, command: 0, search: 0, write: 0, collab: 0, other: 0 },
            rows: [
              { id: 'r_rd_2', kind: 'read', status: 'done', verb: '查阅了 1 份文件', summary: '验收口径.md' },
              { id: 'gap_t2', kind: 'thought', status: 'running', verb: '正在思考', summary: '准备卡片' },
            ],
          }),
        },
      }
      state.events.push(
        {
          seq: 200,
          createdAt: '2026-12-26T16:00:15.000Z',
          actor: { role: 'customer' },
          payload: { kind: 'text', body: '帮我确认第二轮验收口径' },
        },
        t2Trace,
        {
          seq: 205,
          createdAt: '2026-12-26T16:00:19.000Z',
          actor: { role: 'agent' },
          payload: {
            kind: 'card',
            cardId: 'crd_t2',
            status: 'open',
            card: {
              type: 'approval_gate',
              title: '确认验收口径',
              summary: '请确认是否按标准版执行',
              approveLabel: 'Approve & Continue',
              reviseLabel: 'Request Revision',
            },
          },
        },
      )
      hydrateV5EventIntoState(t2Trace)
      state.studioStatus = { state: 'running', startedAt: '2026-12-26T16:00:15.000Z' }
      state.awaitingFrontdesk = false
      dock.syncFromState()

      expect(dock.isEngineRunning()).toBe(false)
      expect(dock.heartbeat!.isRunning()).toBe(false)
      expect(env.streamMount.queryByClass('v5-p-live-anchor')).toHaveLength(0)
      expect(env.streamMount.queryByClass('v5-spin-svg')).toHaveLength(0)
      expect(env.doc.getElementById('v5-stream-head-pill')?.textContent).toBe('待确认')
      // Pre-card rail in Turn 2 MUST be collapsed (`settled-compact`), NOT permanently expanded!
      const allTurns = env.streamMount.queryByClass('v5-s2d-turn')
      const turn2Rail = allTurns[1]!.queryByClass('v5-s2d-rail-wrap')[0]!
      expect(turn2Rail.dataset.railState).toBe('settled-compact')
      expect(turn2Rail.classList.contains('is-settled-compact')).toBe(true)

      // --- Part E: card_response (`action !== 'accept'`) starts a new turn with fresh 0s clock, and back-to-back steer resets heartbeat clock ---
      vi.setSystemTime(new Date('2026-12-26T16:01:00.000Z'))
      state.events.push({
        seq: 210,
        createdAt: '2026-12-26T16:01:00.000Z',
        actor: { role: 'customer' },
        payload: {
          kind: 'card_response',
          cardId: 'crd_t2',
          cardType: 'approval_gate',
          action: 'approve',
          comment: '确认按标准版推进',
        },
      })
      state.awaitingFrontdesk = true
      dock.syncFromState()
      expect(dock.isEngineRunning()).toBe(true)
      expect(dock.heartbeat!.el.queryByClass('v5-hb-sec')[0]?.textContent).toBe('0s')

      // Advance 45s into the turn, then steer with a new customer turn WITHOUT an idle gap!
      vi.advanceTimersByTime(45_000)
      expect(dock.heartbeat!.el.queryByClass('v5-hb-sec')[0]?.textContent).toBe('45s')

      // Back-to-back steer turn at t = 16:01:45Z while engine remains running
      state.events.push({
        seq: 220,
        createdAt: '2026-12-26T16:01:45.000Z',
        actor: { role: 'customer' },
        payload: { kind: 'text', body: '插队补充：顺便核对附件三' },
      })
      state.studioStatus = { state: 'running', startedAt: '2026-12-26T16:01:45.000Z' }
      state.awaitingFrontdesk = true
      dock.syncFromState()

      // Heartbeat timer MUST reset cleanly to 0s in lockstep with S2-D live anchor (never stuck at 45s!)
      expect(dock.heartbeat!.el.queryByClass('v5-hb-sec')[0]?.textContent).toBe('0s')
      const steerAnchorTimer = dock.s2dStream!.getLiveAnchorElement()?.querySelector('[data-live-timer="true"]')?.textContent || ''
      expect(steerAnchorTimer).toMatch(/^0\.[0-5]s$/)

      // --- Part F: Fast Beat-1 reply + late gap-only turn_trace mounts ABOVE reply (0 teleport!) ---
      state.events.push(
        {
          seq: 225,
          createdAt: '2026-12-26T16:01:46.000Z',
          actor: { role: 'agent' },
          payload: { kind: 'text', body: '已补充核对附件三。' },
        },
        {
          seq: 226,
          createdAt: '2026-12-26T16:01:47.000Z',
          actor: { role: 'agent', agentRole: 'coordinator', agentLabel: '交付统筹' },
          payload: {
            kind: 'team_activity',
            taskType: 'turn_trace',
            lane: 'frontdesk',
            dispatchId: 'trace_frontdesk_t3_late',
            status: 'working',
            summary: JSON.stringify({
              v: 1,
              turnKey: 'tk_t3',
              stats: { total: 1, read: 1, command: 0, search: 0, write: 0, collab: 0, other: 0 },
              rows: [
                { id: 'r_rd_3', kind: 'read', status: 'done', verb: '查阅了 1 份文件', summary: '附件三.pdf' },
                { id: 'gap_t3', kind: 'thought', status: 'running', verb: '正在思考', summary: '整理收尾' },
              ],
            }),
          },
        },
      )
      hydrateV5EventIntoState(state.events[state.events.length - 1])
      state.awaitingFrontdesk = false
      dock.syncFromState()

      const turnsFinal = env.streamMount.queryByClass('v5-s2d-turn')
      const turn3Kids = turnsFinal[turnsFinal.length - 1]!.childNodes
      const railIdx = turn3Kids.findIndex(
        (n) => 'classList' in n && n.classList.contains('v5-s2d-rail-wrap'),
      )
      const ansIdx = turn3Kids.findIndex(
        (n) => 'classList' in n && n.classList.contains('v5-open-ans'),
      )
      expect(railIdx).toBeGreaterThan(0)
      expect(ansIdx).toBeGreaterThan(railIdx)

      // --- Part G: annotation_batch acts as a customer turn boundary ---
      vi.setSystemTime(new Date('2026-12-26T16:02:10.000Z'))
      state.events.push({
        seq: 230,
        createdAt: '2026-12-26T16:02:10.000Z',
        actor: { role: 'customer' },
        payload: { kind: 'annotation_batch', batchId: 'bat_1', count: 2 },
      })
      state.studioStatus = { state: 'running', startedAt: '2026-12-26T16:02:10.000Z' }
      state.awaitingFrontdesk = false
      dock.syncFromState()
      expect(dock.isEngineRunning()).toBe(true)
      expect(dock.heartbeat!.el.queryByClass('v5-hb-sec')[0]?.textContent).toBe('0s')

      dock.destroy()
    } finally {
      env.restore()
    }
  })

  it('27. anchors card_response / annotation_batch Turn 2 traces strictly below Turn 1 and prevents below->above teleport on post-Beat-1 concrete tools (Red-Team Round 1 P1-1 & P1-2)', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T17:00:10.000Z'))
    const env = installV5DomEnv()
    try {
      // --- P1-1a (Attack 5b): card_response advances turnBounds in s2d-stream ---
      state.activeProjectId = 'prj_rt_p1_5b'
      state.chatProjectId = 'prj_rt_p1_5b'
      state.activeProject = { id: 'prj_rt_p1_5b', title: 'Red-Team 5b', status: 'in_progress' }
      const trace5b = {
        seq: 14,
        createdAt: '2026-12-26T17:00:08.000Z',
        actor: { role: 'agent', agentRole: 'coordinator', agentLabel: '交付统筹' },
        payload: {
          kind: 'team_activity',
          taskType: 'turn_trace',
          lane: 'frontdesk',
          dispatchId: 'trace_5b_t2',
          status: 'working',
          summary: JSON.stringify({
            v: 1,
            turnKey: 'tk_5b_t2',
            stats: { total: 1, read: 0, command: 0, search: 0, write: 1, collab: 0, other: 0 },
            rows: [
              { id: 'w_5b', kind: 'write', status: 'done', verb: '修订了 1 处文稿', summary: '方案.md' },
              { id: 'gap_5b', kind: 'thought', status: 'running', verb: '正在思考', summary: '规划下一步' },
            ],
          }),
        },
      }
      state.events = [
        { seq: 10, createdAt: '2026-12-26T17:00:00.000Z', actor: { role: 'customer' }, payload: { kind: 'text', body: '请先出两个候选方案' } },
        { seq: 11, createdAt: '2026-12-26T17:00:02.000Z', actor: { role: 'agent' }, payload: { kind: 'text', body: '已整理候选方向，请在下方卡片确认。' } },
        {
          seq: 12,
          createdAt: '2026-12-26T17:00:03.000Z',
          actor: { role: 'agent' },
          payload: {
            kind: 'card',
            cardId: 'card_5b',
            status: 'open',
            card: { type: 'approval_gate', title: '选择方案方向', summary: '请选择', approveLabel: '方案A', reviseLabel: '方案B' },
          },
        },
        {
          seq: 13,
          createdAt: '2026-12-26T17:00:06.000Z',
          actor: { role: 'customer' },
          payload: { kind: 'card_response', cardId: 'card_5b', cardType: 'approval_gate', action: 'select', comment: '选方案A' },
        },
        trace5b,
      ]
      hydrateV5EventIntoState(trace5b)
      state.awaitingFrontdesk = true

      const dock = createV5StreamDock({ doc: env.doc, win: env.win, storageOverride: env.storage })!
      const kids5b = env.streamMount.queryByClass('v5-s2d-turn')[0]!.childNodes
      const ans5bIdx = kids5b.findIndex((n) => 'classList' in n && n.classList.contains('v5-open-ans'))
      const card5bIdx = kids5b.findIndex((n) => 'classList' in n && n.classList.contains('v5-decision-confirmed'))
      const rails5b = kids5b
        .map((n, idx) => ({ n, idx }))
        .filter(({ n }) => 'classList' in n && n.classList.contains('v5-s2d-rail-wrap'))
      expect(rails5b).toHaveLength(1)
      expect(rails5b[0]!.idx).toBeGreaterThan(card5bIdx)
      expect(card5bIdx).toBeGreaterThan(ans5bIdx)
      const rail5bEl = rails5b[0]!.n as unknown as { dataset: Record<string, string>; textContent: string }
      expect(rail5bEl.dataset.railState).toBe('expanded')
      expect(rail5bEl.textContent).toContain('修订了 1 处文稿')

      // --- P1-1b (Attack 5c): annotation_batch advances turnBounds in s2d-stream ---
      resetV5TurnTelemetryState()
      state.activeProjectId = 'prj_rt_p1_5c'
      state.chatProjectId = 'prj_rt_p1_5c'
      const trace5c = {
        seq: 13,
        createdAt: '2026-12-26T17:00:08.000Z',
        actor: { role: 'agent', agentRole: 'coordinator', agentLabel: '交付统筹' },
        payload: {
          kind: 'team_activity',
          taskType: 'turn_trace',
          lane: 'frontdesk',
          dispatchId: 'trace_5c_t2',
          status: 'working',
          summary: JSON.stringify({
            v: 1,
            turnKey: 'tk_5c_t2',
            stats: { total: 1, read: 1, command: 0, search: 0, write: 0, collab: 0, other: 0 },
            rows: [
              { id: 'r_5c', kind: 'read', status: 'done', verb: '查阅了 1 份文件', summary: '批注稿.md' },
              { id: 'gap_5c', kind: 'thought', status: 'running', verb: '正在思考', summary: '消化批注' },
            ],
          }),
        },
      }
      state.events = [
        { seq: 10, createdAt: '2026-12-26T17:00:00.000Z', actor: { role: 'customer' }, payload: { kind: 'text', body: '初稿发我看看' } },
        { seq: 11, createdAt: '2026-12-26T17:00:02.000Z', actor: { role: 'agent' }, payload: { kind: 'text', body: '已上传初稿，请批注。' } },
        { seq: 12, createdAt: '2026-12-26T17:00:06.000Z', actor: { role: 'customer' }, payload: { kind: 'annotation_batch', batchId: 'bat_5c', count: 3 } },
        trace5c,
      ]
      hydrateV5EventIntoState(trace5c)
      state.awaitingFrontdesk = true
      dock.syncFromState()

      const kids5c = env.streamMount.queryByClass('v5-s2d-turn')[0]!.childNodes
      const ans5cIdx = kids5c.findIndex((n) => 'classList' in n && n.classList.contains('v5-open-ans'))
      const rails5c = kids5c
        .map((n, idx) => ({ n, idx }))
        .filter(({ n }) => 'classList' in n && n.classList.contains('v5-s2d-rail-wrap'))
      expect(rails5c).toHaveLength(1)
      expect(rails5c[0]!.idx).toBeGreaterThan(ans5cIdx)
      expect((rails5c[0]!.n as unknown as { dataset: Record<string, string> }).dataset.railState).toBe('expanded')

      // --- P1-2 (Attack 3c): Fast Beat 1 -> concrete post-reply tool running -> done -> Beat 2 NEVER teleports above Beat 1! ---
      resetV5TurnTelemetryState()
      state.activeProjectId = 'prj_rt_p1_3c'
      state.chatProjectId = 'prj_rt_p1_3c'
      const trace3cWorking = {
        seq: 302,
        createdAt: '2026-12-26T17:00:03.000Z',
        actor: { role: 'agent', agentRole: 'coordinator', agentLabel: '交付统筹' },
        payload: {
          kind: 'team_activity',
          taskType: 'turn_trace',
          lane: 'frontdesk',
          dispatchId: 'trace_post_b1_concrete',
          status: 'working',
          summary: JSON.stringify({
            v: 1,
            turnKey: 'tk_3c',
            stats: { total: 1, read: 1, command: 0, search: 0, write: 0, collab: 0, other: 0 },
            rows: [
              {
                id: 'rd_3c',
                kind: 'read',
                status: 'running',
                verb: '正在查阅文件',
                summary: '报价单.xlsx',
                startedAt: '2026-12-26T17:00:03.000Z',
              },
            ],
          }),
        },
      }
      state.events = [
        { seq: 300, createdAt: '2026-12-26T17:00:00.000Z', actor: { role: 'customer' }, payload: { kind: 'text', body: '请核对报价单' } },
        { seq: 301, createdAt: '2026-12-26T17:00:01.000Z', actor: { role: 'agent' }, payload: { kind: 'text', body: '好的，我立刻为您查阅报价单并核对。' } },
        trace3cWorking,
      ]
      hydrateV5EventIntoState(trace3cWorking)
      state.awaitingFrontdesk = false
      dock.syncFromState()

      const kids3cRunning = env.streamMount.queryByClass('v5-s2d-turn')[0]!.childNodes
      expect(kids3cRunning.map((n) => ('classList' in n ? (n.classList.contains('v5-s2d-user') ? 'user' : n.classList.contains('v5-open-ans') ? 'ans' : n.classList.contains('v5-s2d-rail-wrap') ? 'rail' : 'other') : 'txt'))).toEqual([
        'user',
        'ans',
        'rail',
      ])

      const trace3cDone = {
        seq: 303,
        createdAt: '2026-12-26T17:00:05.000Z',
        actor: { role: 'agent', agentRole: 'coordinator', agentLabel: '交付统筹' },
        payload: {
          kind: 'team_activity',
          taskType: 'turn_trace',
          lane: 'frontdesk',
          dispatchId: 'trace_post_b1_concrete',
          status: 'done',
          summary: JSON.stringify({
            v: 1,
            turnKey: 'tk_3c',
            stats: { total: 1, read: 1, command: 0, search: 0, write: 0, collab: 0, other: 0 },
            rows: [
              {
                id: 'rd_3c',
                kind: 'read',
                status: 'done',
                verb: '查阅了 1 份文件',
                summary: '报价单.xlsx',
                startedAt: '2026-12-26T17:00:03.000Z',
              },
            ],
          }),
        },
      }
      state.events.push(trace3cDone, {
        seq: 304,
        createdAt: '2026-12-26T17:00:06.000Z',
        actor: { role: 'agent' },
        payload: { kind: 'text', body: '核对完毕，报价单无计算误差。' },
      })
      hydrateV5EventIntoState(trace3cDone)
      dock.syncFromState()

      const kids3cDone = env.streamMount.queryByClass('v5-s2d-turn')[0]!.childNodes
      expect(kids3cDone.map((n) => ('classList' in n ? (n.classList.contains('v5-s2d-user') ? 'user' : n.classList.contains('v5-open-ans') ? 'ans' : n.classList.contains('v5-s2d-rail-wrap') ? 'rail' : 'other') : 'txt'))).toEqual([
        'user',
        'ans',
        'rail',
        'ans',
      ])

      // Also verify fresh mount (simulating full page reload) preserves user -> Beat 1 -> rail -> Beat 2!
      dock.s2dStream!.reset('prj_rt_p1_3c')
      dock.syncFromState()
      const kids3cReload = env.streamMount.queryByClass('v5-s2d-turn')[0]!.childNodes
      expect(kids3cReload.map((n) => ('classList' in n ? (n.classList.contains('v5-s2d-user') ? 'user' : n.classList.contains('v5-open-ans') ? 'ans' : n.classList.contains('v5-s2d-rail-wrap') ? 'rail' : 'other') : 'txt'))).toEqual([
        'user',
        'ans',
        'rail',
        'ans',
      ])

      dock.destroy()
    } finally {
      env.restore()
    }
  })
})
