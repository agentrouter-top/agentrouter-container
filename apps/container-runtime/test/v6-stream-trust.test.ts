import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BID_DELIVERY_RECIPE_V1 } from '@agentrouter-top/container-protocol'
import { WEB_DIR } from './helpers/read-web-css.ts'
import {
  hydrateV5EventIntoState,
  resetV5TurnTelemetryState,
  state,
  syncChatAndPreviewProject,
  // @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/state.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV5StreamDock, STALL_THRESHOLD_MS } from '../web/features/v5-stream/index.js'
import {
  deriveExecutorOnline,
  deriveLastServerHeartbeatAt,
  deriveTurnHealthState,
  HONEST_WAITING_COPY,
  // @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-stream/stream-turn-health.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { LIVE_ANCHOR_PHASES, LIVE_ANCHOR_STALL_MS } from '../web/features/v5-stream/s2d-stream.js'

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
  scrolledIntoView = false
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
  contains(node: unknown): boolean {
    if (node === this) return true
    for (const ch of this.childNodes) {
      if (ch === node) return true
      if (ch instanceof MiniElement && ch.contains(node)) return true
    }
    return false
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
  insertBefore<T extends MiniElement | MiniTextNode>(node: T, ref: MiniElement | MiniTextNode | null): T {
    if (node.parentNode) node.parentNode.removeChild(node)
    node.parentNode = this
    const idx = ref ? this.childNodes.indexOf(ref) : -1
    if (idx >= 0) this.childNodes.splice(idx, 0, node)
    else this.childNodes.push(node)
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
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(evt)
    return evt
  }
  click() {
    if (this.disabled) return
    this.dispatch('click')
  }
  focus() {
    this.focused = true
  }
  scrollIntoView() {
    this.scrolledIntoView = true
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
      const found = this.findAll((el) => el.id === sel.slice(1))[0]
      return found ? [found] : []
    }
    if (sel.startsWith('.')) return this.queryByClass(sel.slice(1))
    const upper = sel.toUpperCase()
    return this.findAll((el) => el.tagName === upper)
  }
}

function makeEnv() {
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

  const docListeners = new Map<string, Array<(e: unknown) => void>>()
  const winListeners = new Map<string, Array<(e: unknown) => void>>()
  const dispatched: Array<{ type: string; detail: unknown }> = []
  const copiedTexts: string[] = []

  const doc = {
    body,
    createElement: (tag: string) => new MiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (text: string) => new MiniTextNode(text),
    getElementById: (id: string) => body.findAll((el) => el.id === id)[0] ?? null,
    querySelector: (sel: string) => body.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
    addEventListener(type: string, fn: (e: unknown) => void) {
      const arr = docListeners.get(type) ?? []
      arr.push(fn)
      docListeners.set(type, arr)
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      const arr = docListeners.get(type) ?? []
      docListeners.set(type, arr.filter((x) => x !== fn))
    },
    dispatchDoc(type: string, evt: Record<string, unknown> = {}) {
      for (const fn of [...(docListeners.get(type) ?? [])]) fn({ type, ...evt })
    },
  }

  const win = {
    innerWidth: 1440,
    innerHeight: 900,
    navigator: {
      clipboard: {
        writeText: async (txt: string) => {
          copiedTexts.push(txt)
        },
      },
    },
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
      for (const fn of [...(winListeners.get(evt.type) ?? [])]) fn(evt)
      return true
    },
    matchMedia: () => ({ matches: false }),
  }

  const storeMap = new Map<string, string>()
  const storage = {
    getItem: (k: string) => (storeMap.has(k) ? storeMap.get(k)! : null),
    setItem: (k: string, v: string) => storeMap.set(k, String(v)),
    removeItem: (k: string) => storeMap.delete(k),
  }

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
    copiedTexts,
  }
}

function resetState() {
  syncChatAndPreviewProject({ project: null, files: [], annotations: [], masterDoc: null })
  resetV5TurnTelemetryState()
  state.definition = BID_DELIVERY_RECIPE_V1
  state.me = { authenticated: true, isGuest: false, subject: 'usr_v6', name: '罗宜超' }
  state.events = []
  state.lastSeq = 0
  state.studioStatus = null
  state.awaitingFrontdesk = false
  state.coordinatorReceiptState = null
  state.composerPendingFiles = []
  state.failedMessages = []
  state.activeQuote = null
  state.queuedMessages = []
  state.backgroundTasks = []
  delete (state as Record<string, unknown>).executorOnline
  delete (state as Record<string, unknown>).lastTurnProgressAt
}

describe('AgentRouter V6 — Chat Stream, Trust & Transparency (v6-stream-trust)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
    resetState()
  })

  it('1. eliminates fake 4.5s thinking carousel and transitions cleanly at >=45s silence or offline executor to an honest minimalist notice while keeping composer unlocked', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-30T06:00:00.000Z'))
    const env = makeEnv()

    expect(STALL_THRESHOLD_MS).toBe(45_000)
    expect(LIVE_ANCHOR_STALL_MS).toBe(45_000)
    expect(LIVE_ANCHOR_PHASES).toEqual([HONEST_WAITING_COPY])

    state.activeProjectId = 'prj_v6_stall'
    state.chatProjectId = 'prj_v6_stall'
    state.activeProject = { id: 'prj_v6_stall', title: '南网供应链寻源', status: 'in_progress' }
    state.awaitingFrontdesk = true
    state.events = [
      {
        seq: 1,
        createdAt: '2026-12-30T06:00:00.000Z',
        actor: { role: 'customer' },
        payload: { kind: 'text', body: '核对商务报价汇总表并重算总价' },
      },
    ]

    const sentViaOnSend: Array<Record<string, unknown>> = []
    const dock = createV5StreamDock({
      doc: env.doc,
      win: env.win,
      storageOverride: env.storage,
      onSend: async (payload: Record<string, unknown>) => {
        sentViaOnSend.push(payload)
      },
    })!

    const anchor = dock.s2dStream!.getLiveAnchorElement()!
    expect(anchor.dataset.stallState).toBe('fresh')
    expect(anchor.textContent).toContain(HONEST_WAITING_COPY)

    // Advance through 4.5s, 9s, 13.5s, 40s — ZERO rotating fake phrases!
    for (const stepMs of [4600, 4600, 4600, 26_200]) {
      vi.advanceTimersByTime(stepMs)
      expect(anchor.dataset.stallState).toBe('fresh')
      expect(anchor.textContent).toContain(HONEST_WAITING_COPY)
      expect(anchor.textContent).not.toContain('正在组织思路')
      expect(anchor.textContent).not.toContain('正在准备回复')
    }

    // Advance past 45s without real backend progress -> honest minimalist stall notice (NO action buttons!)
    vi.advanceTimersByTime(5500)
    expect(anchor.dataset.stallState).toBe('stalled')
    expect(anchor.classList.contains('is-stalled')).toBe(true)
    expect(anchor.querySelector('.v5-spin-svg')?.classList.contains('hidden')).toBe(true)
    expect(anchor.querySelector('.v6-stall-clock')?.classList.contains('hidden')).toBe(false)
    expect(anchor.textContent).toContain('已超过 45 秒未收到进展')
    expect(anchor.textContent).toContain('已自动通知平台排查')
    // Strictly ZERO over-engineered self-rescue buttons per #1770
    expect(anchor.querySelectorAll('button')).toHaveLength(0)
    expect(anchor.textContent).not.toContain('重新发送')
    expect(anchor.textContent).not.toContain('停止任务')

    // Composer stays 100% unlocked & dispatches directly (not trapped in Q3 behind a stalled turn!)
    expect(dock.c3Composer!.inputEl.disabled).toBe(false)
    expect(dock.isTurnStalled()).toBe(true)
    await dock.handleComposerSubmit('我先补充一下附件清单')
    expect(sentViaOnSend).toHaveLength(1)
    expect(sentViaOnSend[0]).toMatchObject({ text: '我先补充一下附件清单' })

    // Real backend progress arrives -> immediately recovers IN-PLACE back to fresh active state!
    const freshTrace = {
      seq: 2,
      createdAt: '2026-12-30T06:00:46.000Z',
      actor: { role: 'agent' },
      payload: {
        kind: 'team_activity',
        taskType: 'turn_trace',
        dispatchId: 'trace_v6_rec',
        status: 'working',
        summary: JSON.stringify({
          v: 1,
          rows: [
            {
              id: 'wr_1',
              kind: 'write',
              status: 'running',
              verb: '正在写入分项总价',
              summary: '商务报价汇总表.xlsx',
              startedAt: '2026-12-30T06:00:45.800Z',
              updatedAt: '2026-12-30T06:00:46.000Z',
            },
          ],
        }),
      },
    }
    vi.setSystemTime(new Date('2026-12-30T06:00:46.500Z'))
    state.events.push(freshTrace)
    hydrateV5EventIntoState(freshTrace)
    dock.syncFromState()

    expect(deriveLastServerHeartbeatAt(state)).toBe(Date.parse('2026-12-30T06:00:46.000Z'))
    expect(anchor.dataset.stallState).toBe('fresh')
    expect(anchor.classList.contains('is-stalled')).toBe(false)
    expect(anchor.textContent).toContain('正在写入分项总价')

    // Executor goes offline while awaiting -> immediately displays honest offline notice!
    state.studioStatus = { state: 'running', executorOnline: false }
    dock.syncFromState()
    expect(deriveExecutorOnline(state)).toBe(false)
    expect(deriveTurnHealthState(state, { nowMs: Date.now() }).isOffline).toBe(true)
    expect(anchor.dataset.stallState).toBe('offline')
    expect(anchor.textContent).toContain('执行端暂时离线')
    expect(dock.heartbeat!.isStalled()).toBe(true)
    expect(dock.c3Composer!.inputEl.disabled).toBe(false)

    dock.destroy()
  })

  it('2. renders full quote-reply (replyToSeq auto-lookup + click jump/flash), hover-only Quote/Copy actions, ar:quote-message event, and outgoing replyToSeq payload', async () => {
    vi.useFakeTimers()
    const env = makeEnv()

    state.activeProjectId = 'prj_v6_quote'
    state.chatProjectId = 'prj_v6_quote'
    state.activeProject = { id: 'prj_v6_quote', title: '南网供应链寻源', status: 'in_progress' }
    state.events = [
      {
        seq: 10,
        createdAt: '2026-12-30T06:32:00.000Z',
        actor: { role: 'customer', name: '罗宜超' },
        payload: {
          kind: 'text',
          body: '把总预算从 620 万调到 540 万，第三章实施周期同步改成 60 天。',
        },
      },
      {
        seq: 11,
        createdAt: '2026-12-30T06:32:12.000Z',
        actor: { role: 'agent', name: '主助理' },
        payload: {
          kind: 'text',
          replyToSeq: 10,
          // Omit replyToExcerpt intentionally to verify seq auto-lookup!
          body: '已将总预算调整为 **540 万**，第三章实施周期同步改为 **60 天**。',
        },
      },
    ]

    const quotedCallbacks: Array<Record<string, unknown>> = []
    const onSendCalls: Array<Record<string, unknown>> = []
    const onSendMsgCalls: Array<{ body: string; opts: Record<string, unknown> }> = []
    const toasts: string[] = []

    const dock = createV5StreamDock({
      doc: env.doc,
      win: env.win,
      storageOverride: env.storage,
      onQuoteMessage: (detail: Record<string, unknown>) => quotedCallbacks.push(detail),
      onSend: async (payload: Record<string, unknown>) => onSendCalls.push(payload),
      onSendMessage: async (body: string, opts: Record<string, unknown>) =>
        onSendMsgCalls.push({ body, opts }),
      onShowToast: (msg: string) => toasts.push(msg),
    })!

    // 1) Incoming replyToSeq renders clickable `↩ <excerpt>` ABOVE Agent reply
    const refBtns = env.streamMount.queryByClass('v6-reply-ref')
    expect(refBtns).toHaveLength(1)
    expect(refBtns[0]!.dataset.replyToSeq).toBe('10')
    expect(refBtns[0]!.textContent).toContain('↩')
    expect(refBtns[0]!.textContent).toContain('把总预算从 620 万调到 540 万')

    // 2) Clicking reference smooth-scrolls & flashes referenced customer bubble (clears after 1450ms)
    const userBubbleRow = env.streamMount.querySelector('[data-event-seq="10"]')!
    expect(userBubbleRow.scrolledIntoView).toBe(false)
    refBtns[0]!.click()
    expect(userBubbleRow.scrolledIntoView).toBe(true)
    expect(userBubbleRow.classList.contains('is-quote-flash')).toBe(true)
    vi.advanceTimersByTime(1500)
    expect(userBubbleRow.classList.contains('is-quote-flash')).toBe(false)

    // 3) Hover-only actions (`引用` | `复制`) exist on BOTH user & agent messages (zero permanent 引用回复)
    const actionBars = env.streamMount.queryByClass('v6-msg-actions')
    expect(actionBars).toHaveLength(2)
    expect(env.streamMount.textContent).not.toContain('引用回复')

    // 4) Clicking `复制` copies message text and shows toast
    const copyBtns = env.streamMount.querySelectorAll('[data-action="copy-message"]')
    copyBtns[0]!.click()
    await Promise.resolve()
    expect(env.copiedTexts[0]).toContain('把总预算从 620 万调到 540 万')
    expect(toasts).toContain('已复制')

    // 5) Clicking `引用` populates composer quote bar, fires `ar:quote-message` & `onQuoteMessage`, and sends replyToSeq + replyToExcerpt!
    const quoteBtns = env.streamMount.querySelectorAll('[data-action="quote-message"]')
    quoteBtns[1]!.click()
    expect(quotedCallbacks).toHaveLength(1)
    expect(quotedCallbacks[0]).toMatchObject({ seq: 11, replyToSeq: 11 })
    expect(env.dispatched.some((d) => d.type === 'ar:quote-message')).toBe(true)
    const chip = env.composerMount.queryByClass('v5-c3-quote-chip')[0]!
    expect(chip.dataset.replyToSeq).toBe('11')
    expect(chip.textContent).toContain('↩')
    expect(chip.textContent).toContain('已将总预算调整为')

    await dock.handleComposerSubmit('请把商务报价汇总表同步核对一遍')
    expect(onSendCalls).toHaveLength(1)
    expect(onSendCalls[0]).toMatchObject({
      text: '请把商务报价汇总表同步核对一遍',
      replyToSeq: 11,
    })
    expect(String(onSendCalls[0]!.replyToExcerpt)).toContain('已将总预算调整为')
    expect(onSendMsgCalls[0]!.opts).toMatchObject({ replyToSeq: 11 })
    expect(state.activeQuote).toBeNull()

    dock.destroy()
  })

  it('3. renders compact V6 Artifact Card + whisper-quiet Trust Receipt from real fileReceipts/file_updated (zero fabricated cards), firing ar:open-preview-drawer & XSS-safe DOM', () => {
    const env = makeEnv()

    state.activeProjectId = 'prj_v6_art'
    state.chatProjectId = 'prj_v6_art'
    state.activeProject = { id: 'prj_v6_art', title: '南网供应链寻源', status: 'in_progress' }
    state.events = [
      {
        seq: 1,
        createdAt: '2026-12-30T06:32:00.000Z',
        actor: { role: 'customer' },
        payload: { kind: 'text', body: '更新技术方案并核验资质' },
      },
      {
        seq: 2,
        createdAt: '2026-12-30T06:32:05.000Z',
        actor: { role: 'agent', name: '主助理' },
        payload: {
          kind: 'text',
          body: '已更新技术方案主稿。',
          fileReceipts: [
            {
              action: 'write',
              fileId: 'fil_tech_v3',
              filename: '技术方案 v3.docx',
              section: '第三章',
            },
            {
              action: 'read',
              fileId: 'fil_cert_2026',
              filename: '2026有效资质.pdf',
            },
            {
              action: 'archive',
              fileId: 'fil_old_2025',
              filename: '2025旧版资质.pdf',
            },
          ],
        },
      },
      {
        seq: 3,
        createdAt: '2026-12-30T06:33:00.000Z',
        actor: { role: 'customer' },
        payload: { kind: 'text', body: '收到，还有别的问题吗？' },
      },
      {
        seq: 4,
        createdAt: '2026-12-30T06:33:05.000Z',
        actor: { role: 'agent', name: '主助理' },
        payload: {
          kind: 'text',
          body: '目前没有其他阻塞项 <img src=x onerror=alert(1)>。',
        },
      },
    ]

    const drawerCalls: Array<Record<string, unknown>> = []
    const dock = createV5StreamDock({
      doc: env.doc,
      win: env.win,
      storageOverride: env.storage,
      onOpenFileDrawer: (detail: Record<string, unknown>) => drawerCalls.push(detail),
    })!

    // Turn 1 has 1 compact Artifact Card (for write) + 1 whisper-quiet Trust Receipt; Turn 2 has ZERO fake cards!
    const cards = env.streamMount.queryByClass('v6-artifact-card')
    expect(cards).toHaveLength(1)
    expect(cards[0]!.dataset.fileId).toBe('fil_tech_v3')
    expect(cards[0]!.textContent).toContain('DOC')
    expect(cards[0]!.textContent).toContain('技术方案 v3.docx')
    expect(cards[0]!.textContent).toContain('查看变更')

    const receipts = env.streamMount.queryByClass('v6-trust-receipt')
    expect(receipts).toHaveLength(1)
    expect(receipts[0]!.textContent).toContain('已同步至「南网供应链寻源」')
    expect(receipts[0]!.textContent).toContain('修改 技术方案 v3.docx（第三章）')
    expect(receipts[0]!.textContent).toContain('读取 2026有效资质.pdf')
    expect(receipts[0]!.textContent).toContain('已归档 1 份旧档')

    // Clicking Artifact Card fires `ar:open-preview-drawer` + `onOpenFileDrawer`
    cards[0]!.click()
    expect(drawerCalls).toHaveLength(1)
    expect(drawerCalls[0]).toMatchObject({
      projectId: 'prj_v6_art',
      fileId: 'fil_tech_v3',
      filename: '技术方案 v3.docx',
      section: '第三章',
      mode: 'diff',
      source: 'artifact-card',
    })
    expect(env.dispatched.some((d) => d.type === 'ar:open-preview-drawer')).toBe(true)

    // Clicking Trust Receipt also opens drawer cleanly
    receipts[0]!.click()
    expect(drawerCalls).toHaveLength(2)
    expect(drawerCalls[1]).toMatchObject({ source: 'trust-receipt' })

    // XSS guard: zero injected <img> or <script> tags
    expect(env.streamMount.querySelectorAll('img')).toHaveLength(0)
    expect(env.streamMount.querySelectorAll('script')).toHaveLength(0)

    dock.destroy()
  })

  it('4. renders single slim collapsible Background Task Capsule above composer (popover collapsed by default, toggles on click & Esc)', () => {
    const env = makeEnv()
    state.activeProjectId = 'prj_v6_cap'
    state.chatProjectId = 'prj_v6_cap'
    const nowIso = new Date().toISOString()
    state.backgroundTasks = [
      {
        taskId: 'wk_quote',
        primitive: 'agent',
        name: '核对商务报价表',
        actionVerb: '重算公式中',
        state: 'running',
        startedAt: nowIso,
      },
      {
        taskId: 'wk_review',
        primitive: 'agent',
        name: '全本交叉复核',
        actionVerb: '比对中',
        state: 'running',
        startedAt: nowIso,
      },
    ]

    const dock = createV5StreamDock({ doc: env.doc, win: env.win, storageOverride: env.storage })!
    const a3 = dock.a3Console!

    // Single slim capsule button present, popover CLOSED at rest
    expect(env.consoleMount.queryByClass('v6-task-capsule')).toHaveLength(1)
    expect(a3.capsuleBtnEl.getAttribute('aria-expanded')).toBe('false')
    expect(a3.capsuleBtnEl.textContent).toContain('后台任务进度')
    expect(a3.capsuleBtnEl.textContent).toContain('核对商务报价表')
    expect(a3.popoverEl.classList.contains('is-closed')).toBe(true)

    // Click capsule -> expands floating task popover
    a3.capsuleBtnEl.click()
    expect(a3.isExpanded()).toBe(true)
    expect(a3.capsuleBtnEl.getAttribute('aria-expanded')).toBe('true')
    expect(a3.popoverEl.classList.contains('is-open')).toBe(true)
    expect(a3.popoverEl.classList.contains('is-closed')).toBe(false)

    // Escape closes popover cleanly
    env.doc.dispatchDoc('keydown', { key: 'Escape' })
    expect(a3.isExpanded()).toBe(false)
    expect(a3.popoverEl.classList.contains('is-closed')).toBe(true)

    dock.destroy()
  })

  it('5. enforces V6 modularity (<320L per new helper), CSS hover-only action visibility, flex-order capsule above composer, and strict security hygiene', async () => {
    const newHelpers = [
      'features/v5-stream/stream-turn-health.js',
      'features/v5-stream/v6-stream-icons.js',
      'features/v5-stream/v6-message-widgets.js',
    ]
    for (const rel of newHelpers) {
      const src = await readFile(path.join(WEB_DIR, rel), 'utf8')
      const lineCount = src.split(/\r?\n/).length
      expect(lineCount, `${rel} (${lineCount}L) must be < 320L`).toBeLessThan(320)
      expect(src).not.toMatch(/\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML|document\.write/)
      expect(src).not.toMatch(/\bwindow\.(?:confirm|alert|prompt)\s*\(/)
    }

    const css = await readFile(path.join(WEB_DIR, 'styles/features/v5-stream/index.css'), 'utf8')
    expect(css.split('\n').length).toBeLessThanOrEqual(800)
    // Hover-only actions completely hidden at rest
    expect(css).toMatch(/\.v6-msg-actions\s*\{[^}]*opacity:\s*0;[^}]*visibility:\s*hidden;/s)
    // Background task capsule ordered above floating pill composer
    expect(css).toContain('.v5-a3-console-host { order: 4; }')
    expect(css).toContain('.v5-c3-composer-host { order: 5; }')
  })
})
