import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BID_DELIVERY_RECIPE_V1 } from '@agentrouter-top/container-protocol/recipes'
import { startContainerRuntime } from '../server/index.ts'
import { WEB_DIR } from './helpers/read-web-css.ts'
import {
  SERVER_ALLOWED_SLASH_COMMANDS,
  validateCustomerMessageSlashCommand,
} from '../server/routes/projects.ts'

import {
  computeFrontdeskWaiting,
  isProjectClosed,
  state,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/state.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { selectReturningUserState } from '../web/kit/storefront-engine.js'
import {
  BLOCKED_SLASH_WHISPER_TEXT,
  SLASH_WHITELIST_COMMANDS,
  parseLeadingSlashCommand,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-stream/slash-palette.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createC3Composer, DEFAULT_C3_PLACEHOLDER } from '../web/features/v5-stream/c3-composer.js'
import {
  createV5StreamDock,
  MANUAL_RELEASE_WAIT_TEXT,
  R1_AUTO_COOLDOWN_MS,
  R1_COOLDOWN_STORAGE_KEY,
  resolveDeliveryMilestoneKey,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-stream/index.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createComposerController } from '../web/views/composer-controller.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createComposerUi } from '../web/views/composer-ui.js'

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
    if (force === undefined) {
      if (this.set.has(token)) {
        this.set.delete(token)
        return false
      }
      this.set.add(token)
      return true
    }
    if (force) this.set.add(token)
    else this.set.delete(token)
    return Boolean(force)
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
  src = ''
  alt = ''
  placeholder = ''
  title = ''
  rows = 1
  disabled = false
  hidden = false
  scrollTop = 0
  scrollHeight = 120
  clientHeight = 120
  style: Record<string, string> = {}
  dataset: Record<string, string> = {}
  attrs = new Map<string, string>()
  children: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  listeners = new Map<string, Array<(evt: unknown) => void>>()
  classList = new MiniClassList()
  focused = false

  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
  }

  get className() {
    return this.classList.toString()
  }
  set className(v: string) {
    this.classList.syncFromString(v)
  }
  get firstChild(): MiniElement | MiniTextNode | null {
    return this.children[0] ?? null
  }
  get childNodes(): Array<MiniElement | MiniTextNode> {
    return this.children
  }
  removeChild<T extends MiniElement | MiniTextNode>(node: T): T {
    const idx = this.children.indexOf(node)
    if (idx >= 0) {
      this.children.splice(idx, 1)
      node.parentNode = null
    }
    return node
  }
  get textContent(): string {
    return this.children.map((c) => c.textContent).join('')
  }
  set textContent(v: string) {
    this.children = []
    if (v !== '' && v !== null && v !== undefined) {
      this.appendChild(new MiniTextNode(String(v)))
    }
  }
  appendChild<T extends MiniElement | MiniTextNode>(node: T): T {
    if (node.parentNode) {
      const idx = node.parentNode.children.indexOf(node)
      if (idx >= 0) node.parentNode.children.splice(idx, 1)
    }
    node.parentNode = this
    this.children.push(node)
    return node
  }
  insertBefore<T extends MiniElement | MiniTextNode>(node: T, ref: MiniElement | MiniTextNode | null): T {
    if (node.parentNode) {
      const idx = node.parentNode.children.indexOf(node)
      if (idx >= 0) node.parentNode.children.splice(idx, 1)
    }
    node.parentNode = this
    if (!ref) {
      this.children.push(node)
      return node
    }
    const idx = this.children.indexOf(ref)
    if (idx < 0) this.children.push(node)
    else this.children.splice(idx, 0, node)
    return node
  }
  append(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (const n of nodes) {
      if (typeof n === 'string') this.appendChild(new MiniTextNode(n))
      else if (n) this.appendChild(n)
    }
  }
  replaceChildren(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (const c of this.children) c.parentNode = null
    this.children = []
    this.append(...nodes)
  }
  remove() {
    if (this.parentNode) {
      const idx = this.parentNode.children.indexOf(this)
      if (idx >= 0) this.parentNode.children.splice(idx, 1)
      this.parentNode = null
    }
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v))
    if (k === 'id') this.id = String(v)
    if (k === 'class') this.className = String(v)
  }
  getAttribute(k: string) {
    return this.attrs.get(k) ?? null
  }
  addEventListener(type: string, fn: (evt: unknown) => void) {
    const list = this.listeners.get(type) || []
    list.push(fn)
    this.listeners.set(type, list)
  }
  removeEventListener(type: string, fn: (evt: unknown) => void) {
    const list = this.listeners.get(type)
    if (!list) return
    const idx = list.indexOf(fn)
    if (idx >= 0) list.splice(idx, 1)
  }
  dispatchEvent(evt: Record<string, unknown>) {
    const type = String(evt?.type || '')
    const list = this.listeners.get(type) || []
    const payload = {
      target: this,
      currentTarget: this,
      preventDefault: () => {},
      stopPropagation: () => {},
      ...evt,
    }
    for (const fn of [...list]) fn(payload)
    return true
  }
  click() {
    if (this.disabled) return
    this.dispatchEvent({ type: 'click' })
  }
  focus() {
    this.focused = true
  }
  queryByClass(cls: string): MiniElement[] {
    const out: MiniElement[] = []
    const walk = (node: MiniElement) => {
      for (const c of node.children) {
        if (c instanceof MiniElement) {
          if (c.classList.contains(cls)) out.push(c)
          walk(c)
        }
      }
    }
    walk(this)
    return out
  }
  querySelector(selector: string): MiniElement | null {
    const all = this.querySelectorAll(selector)
    return all[0] ?? null
  }
  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = []
    const walk = (node: MiniElement) => {
      for (const c of node.children) {
        if (c instanceof MiniElement) {
          if (selector.startsWith('.')) {
            const parts = selector.slice(1).split('.')
            if (parts.every((p) => c.classList.contains(p))) out.push(c)
          } else if (selector.startsWith('[')) {
            const m = selector.match(/^\[data-([a-z0-9-]+)(?:="([^"]*)")?\]$/i)
            if (m) {
              const camel = m[1]!.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
              if (m[2] !== undefined ? c.dataset[camel] === m[2] : camel in c.dataset) {
                out.push(c)
              }
            }
          } else if (c.tagName.toLowerCase() === selector.toLowerCase()) {
            out.push(c)
          }
          walk(c)
        }
      }
    }
    walk(this)
    return out
  }
}

function createMiniDomEnv() {
  const docListeners = new Map<string, Array<(evt: unknown) => void>>()
  const winListeners = new Map<string, Array<(evt: unknown) => void>>()
  const dispatched: Array<{ type: string; detail: unknown }> = []
  const body = new MiniElement('body')
  const byId = new Map<string, MiniElement>()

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
  for (const node of [root, sseMount, streamMount, layer2Mount, composerMount, consoleMount]) {
    byId.set(node.id, node)
  }

  const doc = {
    body,
    createElement: (tag: string) => new MiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (t: string) => new MiniTextNode(t),
    getElementById: (id: string) => byId.get(id) ?? null,
    addEventListener: (type: string, fn: (evt: unknown) => void) => {
      const list = docListeners.get(type) || []
      list.push(fn)
      docListeners.set(type, list)
    },
    removeEventListener: (type: string, fn: (evt: unknown) => void) => {
      const list = docListeners.get(type)
      if (!list) return
      const idx = list.indexOf(fn)
      if (idx >= 0) list.splice(idx, 1)
    },
    dispatchEvent: (evt: Record<string, unknown>) => {
      const list = docListeners.get(String(evt.type || '')) || []
      for (const fn of [...list]) fn({ preventDefault: () => {}, ...evt })
      return true
    },
  }

  const win = {
    addEventListener: (type: string, fn: (evt: unknown) => void) => {
      const list = winListeners.get(type) || []
      list.push(fn)
      winListeners.set(type, list)
    },
    removeEventListener: (type: string, fn: (evt: unknown) => void) => {
      const list = winListeners.get(type)
      if (!list) return
      const idx = list.indexOf(fn)
      if (idx >= 0) list.splice(idx, 1)
    },
    dispatchEvent: (evt: { type?: string; detail?: unknown }) => {
      const type = String(evt?.type || '')
      dispatched.push({ type, detail: evt?.detail })
      const list = winListeners.get(type) || []
      for (const fn of [...list]) fn(evt)
      return true
    },
    location: { reload: vi.fn() },
  }

  const storageMap = new Map<string, string>()
  const storage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storageMap.set(k, String(v))
    },
    removeItem: (k: string) => {
      storageMap.delete(k)
    },
  }

  return { doc, win, body, root, sseMount, streamMount, layer2Mount, composerMount, consoleMount, storage, dispatched }
}

function resetState() {
  state.activeProjectId = null
  state.chatProjectId = null
  state.previewProjectId = null
  state.activeProject = null
  state.projects = []
  state.events = []
  state.annotations = []
  state.activeFiles = []
  state.composerPendingFiles = []
  state.activeQuote = null
  state.queuedMessages = []
  state.failedMessages = []
  state.awaitingFrontdesk = false
  state.coordinatorReceiptState = null
  state.studioStatus = null
  state.s2dProcessRowsById = {}
  state.s2dProcessRowOrder = []
  state.s2dTurnTracesById = {}
  state.backgroundTasks = []
  state.inlineRatingState = { phase: 'hidden', score: null, trigger: null }
  state.viewMode = 'workroom'
}

describe('V5 S-D Slash Palette, 3-Layer Isolation, C3 3-Tone States, C1 Chips, manual_release Strip & P0 Lifecycle', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.useRealTimers()
    resetState()
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('enforces line-count caps, zero backdrop-filter, and zero innerHTML across all owned frontend modules', async () => {
    const checks: Array<[string, number]> = [
      ['features/v5-stream/slash-palette.js', 450],
      ['features/v5-stream/c3-composer.js', 800],
      ['features/v5-stream/r1-inline-rating.js', 800],
      ['styles/features/v5-stream/index.css', 800],
    ]
    for (const [rel, maxLines] of checks) {
      const src = await readFile(path.join(WEB_DIR, rel), 'utf8')
      const lineCount = src.split('\n').length
      expect(lineCount, `${rel} (${lineCount}) must be <= ${maxLines} lines`).toBeLessThanOrEqual(maxLines)
      if (rel.endsWith('.js')) {
        expect(src, `${rel} must have 0 innerHTML`).not.toMatch(/\.innerHTML\s*=|insertAdjacentHTML/)
      } else {
        expect(src.toLowerCase(), `${rel} must have 0 backdrop-filter`).not.toContain('backdrop-filter')
      }
    }
  })

  it('S-D 280px slash palette: strictly 7 whitelisted commands, keyboard nav, inline /cmd highlight (zero tag bar), blocked whisper, and local /feedback', async () => {
    const env = createMiniDomEnv()
    state.activeProjectId = 'prj_sd'
    state.chatProjectId = 'prj_sd'
    state.activeProject = { id: 'prj_sd', title: '指令测试项目', status: 'in_progress' }

    const sent: Array<{ body: string; opts: Record<string, unknown> }> = []
    const dock = createV5StreamDock({
      doc: env.doc,
      win: env.win,
      storageOverride: env.storage,
      onSendMessage: async (body: string, opts: Record<string, unknown>) => {
        sent.push({ body, opts })
      },
    })!

    expect(SLASH_WHITELIST_COMMANDS.map((c: { cmd: string }) => c.cmd)).toEqual([
      '/swarm',
      '/plan',
      '/review',
      '/brief',
      '/compact',
      '/clear',
      '/feedback',
    ])

    const input = dock.c3Composer!.inputEl
    // Typing `/` opens S-D 280px popover with all 7 commands & exact footer
    input.value = '/'
    input.dispatchEvent({ type: 'input' })
    expect(dock.slashPalette!.isOpen()).toBe(true)
    expect(dock.slashPalette!.popEl.classList.contains('var-SD')).toBe(true)
    expect(dock.slashPalette!.popEl.querySelectorAll('.sd-row')).toHaveLength(7)
    expect(dock.slashPalette!.popEl.textContent).toContain('↑↓ 选择 · Enter 填入 · 系统指令已隔离')

    // ArrowDown -> moves from /swarm (0) to /plan (1), Tab fills `/plan ` with inline highlight!
    input.dispatchEvent({ type: 'keydown', key: 'ArrowDown' })
    expect(dock.slashPalette!.getActiveIndex()).toBe(1)
    input.dispatchEvent({ type: 'keydown', key: 'Tab' })
    expect(dock.slashPalette!.isOpen()).toBe(false)
    expect(input.value).toBe('/plan ')

    // Inline highlight backdrop renders `<mark class="v5-c3-inline-cmd">/plan</mark>` right inside editor (ZERO tag bar!)
    const marks = dock.c3Composer!.backdropEl.queryByClass('v5-c3-inline-cmd')
    expect(marks).toHaveLength(1)
    expect(marks[0]!.textContent).toBe('/plan')
    expect(marks[0]!.classList.contains('is-blocked')).toBe(false)

    // Submitting `/plan 请先梳理第四章目录` sends cleanly with `slashCommand: 'plan'`
    const planRes = await dock.handleComposerSubmit('/plan 请先梳理第四章目录')
    expect(planRes).toMatchObject({ sent: true, slashCommand: 'plan' })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      body: '/plan 请先梳理第四章目录',
      opts: { slashCommand: 'plan' },
    })

    // Non-whitelisted CLI commands trigger calm porcelain inline whisper & block submission!
    for (const badCmd of ['/model', '/settings', '/mcp', '/skills', '/hooks', '/exit', '/login']) {
      input.value = badCmd
      input.dispatchEvent({ type: 'input' })
      expect(dock.slashPalette!.isOpen()).toBe(false)
      expect(dock.slashPalette!.whisperEl.classList.contains('hidden')).toBe(false)
      expect(dock.slashPalette!.whisperEl.textContent).toContain(BLOCKED_SLASH_WHISPER_TEXT)
      const badMark = dock.c3Composer!.backdropEl.queryByClass('v5-c3-inline-cmd')[0]
      expect(badMark?.classList.contains('is-blocked')).toBe(true)

      const blockedSubmit = await dock.handleComposerSubmit(`${badCmd} test`)
      expect(blockedSubmit).toMatchObject({ handled: true, blocked: true, command: badCmd })
    }
    expect(sent).toHaveLength(1)

    // Unix paths like `/usr/local/bin` are NOT falsely flagged as blocked CLI commands!
    expect(parseLeadingSlashCommand('/usr/local/bin/script.sh')).toBeNull()

    // Selecting `/feedback` invokes R1 inline rating locally (NEVER sent to project Agent!)
    input.value = '/feed'
    input.dispatchEvent({ type: 'input' })
    expect(dock.slashPalette!.isOpen()).toBe(true)
    expect(dock.slashPalette!.getFilteredCommands().map((c: { cmd: string }) => c.cmd)).toEqual(['/feedback'])
    input.dispatchEvent({ type: 'keydown', key: 'Enter' })
    expect(dock.r1Rating!.getPhase()).toBe('ask')
    expect(input.value).toBe('')
    expect(sent).toHaveLength(1)

    dock.destroy()
  })

  it('C3Composer 3-tone semantic API (project | feedback | iteration), Esc restore, onCaptureClick slot, and C1 28px chips with zero-blur lightbox', () => {
    const env = createMiniDomEnv()
    const onExitSpy = vi.fn()
    const onCaptureSpy = vi.fn()
    const onRemoveSpy = vi.fn()

    const c3 = createC3Composer({
      mountEl: env.composerMount,
      doc: env.doc,
      onCaptureClick: onCaptureSpy,
      onRemoveFile: onRemoveSpy,
    })!

    expect(c3.getTone()).toBe('project')
    expect(c3.el.dataset.tone).toBe('project')
    expect(c3.captureBtnEl.classList.contains('hidden')).toBe(false)

    // Click capture slot -> triggers @ui-region-screenshot hook
    c3.captureBtnEl.click()
    expect(onCaptureSpy).toHaveBeenCalledTimes(1)

    // Switch to `feedback` tone
    c3.setTone('feedback', {
      placeholder: '输入平台反馈建议…',
      bannerText: '平台联络单反馈通道',
      exitLabel: 'Esc 退出',
      onExit: onExitSpy,
    })
    expect(c3.getTone()).toBe('feedback')
    expect(c3.el.dataset.tone).toBe('feedback')
    expect(c3.el.classList.contains('is-tone-feedback')).toBe(true)
    expect(c3.orbEl.classList.contains('is-tone-feedback')).toBe(true)
    expect(c3.inputEl.placeholder).toBe('输入平台反馈建议…')

    // Esc restores `project` tone & fires onExit!
    c3.inputEl.dispatchEvent({ type: 'keydown', key: 'Escape' })
    expect(c3.getTone()).toBe('project')
    expect(c3.el.dataset.tone).toBe('project')
    expect(onExitSpy).toHaveBeenCalledTimes(1)
    expect(c3.inputEl.placeholder).toBe(DEFAULT_C3_PLACEHOLDER)

    // Switch to `iteration` tone (Owner Comms Modal)
    c3.setTone('iteration', {
      placeholder: '派发创始人产品迭代需求…',
      bannerText: 'Owner 迭代通道',
    })
    expect(c3.getTone()).toBe('iteration')
    expect(c3.el.dataset.tone).toBe('iteration')
    expect(c3.el.classList.contains('is-tone-iteration')).toBe(true)
    expect(c3.orbEl.classList.contains('is-tone-iteration')).toBe(true)

    // Render C1 28px compact screenshot thumbnail chip + non-image file chip
    const shotFile = {
      name: 'screenshot-20261226-185000.png',
      type: 'image/png',
      size: 42_000,
      width: 420,
      height: 260,
      previewUrl: 'data:image/png;base64,iVBORw0KGgo=',
    }
    const pdfFile = { name: '招标书.pdf', type: 'application/pdf', size: 1024 }
    c3.renderAttachments([shotFile, pdfFile])

    const c1Chips = c3.el.queryByClass('v5-shot-chip-c1')
    expect(c1Chips).toHaveLength(1)
    expect(c1Chips[0]!.textContent).toContain('420×260')
    expect(c3.el.queryByClass('v5-c3-att-chip')).toHaveLength(1)

    // Clicking C1 chip opens zero-blur solid-porcelain lightbox; Esc closes cleanly
    c1Chips[0]!.click()
    expect(env.body.queryByClass('v5-shot-lightbox-scrim')).toHaveLength(1)
    env.doc.dispatchEvent({ type: 'keydown', key: 'Escape' })
    expect(env.body.queryByClass('v5-shot-lightbox-scrim')).toHaveLength(0)

    // Clicking remove `×` calls onRemoveFile cleanly
    const rmBtn = c1Chips[0]!.queryByClass('v5-shot-chip-x')[0]!
    rmBtn.click()
    expect(onRemoveSpy).toHaveBeenCalledWith(0, shotFile)

    c3.destroy()
  })

  it('renders honest manual_release waiting strip above C3 with ZERO fake "正在思考…" heartbeat', () => {
    const env = createMiniDomEnv()
    state.activeProjectId = 'prj_mr'
    state.chatProjectId = 'prj_mr'
    state.activeProject = {
      id: 'prj_mr',
      title: '人工托管项目',
      status: 'in_progress',
      deliveryReleaseMode: 'manual_release',
    }
    state.awaitingFrontdesk = true
    state.studioStatus = { state: 'running' }
    state.events = [
      {
        seq: 1,
        createdAt: new Date().toISOString(),
        actor: { role: 'customer', id: 'u1' },
        payload: { kind: 'text', body: '资料已上传，请团队审核', attachments: [] },
      },
    ]

    const dock = createV5StreamDock({
      doc: env.doc,
      win: env.win,
      storageOverride: env.storage,
    })!

    // NEVER spins fake "正在思考…" heartbeat!
    expect(dock.isEngineRunning()).toBe(false)
    expect(dock.heartbeat!.isRunning()).toBe(false)
    expect(dock.c3Composer!.getOrbMode()).toBe('send')

    // Displays honest calm porcelain whisper above C3!
    expect(dock.isManualReleaseWaiting()).toBe(true)
    expect(dock.manualReleaseWhisperEl!.classList.contains('is-collapsed')).toBe(false)
    expect(dock.manualReleaseWhisperEl!.textContent).toBe(MANUAL_RELEASE_WAIT_TEXT)

    // Once team posts an agent reply, waiting strip collapses cleanly
    state.events.push({
      seq: 2,
      createdAt: new Date().toISOString(),
      actor: { role: 'agent', id: 'team' },
      payload: { kind: 'text', body: '已放行并完成核对。', attachments: [] },
    })
    dock.syncFromState()
    expect(dock.isManualReleaseWaiting()).toBe(false)
    expect(dock.manualReleaseWhisperEl!.classList.contains('is-collapsed')).toBe(true)

    dock.destroy()
  })

  it('composer-controller encodes meta.slashCommand on allowed commands and blocks unknown /xxx before POST', async () => {
    const env = createMiniDomEnv()
    const origDocument = globalThis.document
    const origWindow = globalThis.window
    globalThis.document = env.doc as unknown as Document
    globalThis.window = env.win as unknown as Window & typeof globalThis
    cleanups.push(() => {
      globalThis.document = origDocument
      globalThis.window = origWindow
    })
    state.activeProjectId = 'prj_cc'
    state.chatProjectId = 'prj_cc'
    state.activeProject = { id: 'prj_cc', title: '控制器测试', status: 'in_progress' }

    const postedPayloads: Array<Record<string, unknown>> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
        postedPayloads.push(parsed)
        return {
          ok: true,
          status: 201,
          headers: { get: () => 'application/json' },
          json: async () => ({
            event: {
              seq: postedPayloads.length,
              createdAt: new Date().toISOString(),
              actor: { role: 'customer', id: 'u1' },
              payload: { kind: 'text', body: parsed.body, meta: parsed.meta },
            },
          }),
        }
      }),
    )

    const ctx: Record<string, unknown> = {
      sendingMessage: false,
      ensureAiAccessBeforeAction: async () => true,
      createOrGetConsultProject: async () => ({ project: state.activeProject, isNewlyCreated: false }),
      applyIncomingProjectEvent: vi.fn(),
      syncL1InlineStatusInPlace: vi.fn(),
      renderComposerStagedBar: vi.fn(),
      renderComposerAttachments: vi.fn(),
      clearComposerQuote: vi.fn(),
      renderTimeline: vi.fn(),
      refreshActiveProjectMeta: vi.fn(async () => {}),
      refreshFrontdeskIndicator: vi.fn(),
      ensureFallbackPolling: vi.fn(),
      showToast: vi.fn(),
    }
    Object.assign(ctx, createComposerUi(ctx), createComposerController(ctx))

    const dock = createV5StreamDock({
      doc: env.doc,
      win: env.win,
      storageOverride: env.storage,
      onSendMessage: (body: string, opts: Record<string, unknown>) =>
        (ctx.handleSendTextMessage as (b: string, o?: Record<string, unknown>) => Promise<unknown>)(body, opts),
    })!
    ctx.v5Stream = dock

    // Blocked `/settings` -> NEVER reaches fetch!
    const blocked = await (ctx.handleSendTextMessage as (t: string) => Promise<Record<string, unknown>>)(
      '/settings theme=dark',
    )
    expect(blocked).toMatchObject({ handled: true, blocked: true, command: '/settings' })
    expect(postedPayloads).toHaveLength(0)

    // Allowed `/review 核查报价表` -> sends `meta.slashCommand = 'review'`
    await (ctx.handleSendTextMessage as (t: string) => Promise<unknown>)('/review 核查报价表')
    expect(postedPayloads).toHaveLength(1)
    expect(postedPayloads[0]!.slashCommand).toBe('review')
    expect((postedPayloads[0]!.meta as Record<string, unknown>).slashCommand).toBe('review')

    dock.destroy()
  })

  it('P0 #426/#428/#431 guards: R1 localStorage dedupe, placeholder clearing, computeFrontdeskWaiting, and completed repo returning-user retention', () => {
    vi.useFakeTimers()
    const env = createMiniDomEnv()
    state.activeProjectId = 'prj_p0'
    state.chatProjectId = 'prj_p0'
    state.activeProject = { id: 'prj_p0', title: 'P0 回归测试', status: 'delivered' }
    state.lastSeq = 42

    // 1. computeFrontdeskWaiting returns false for `completed` or `card_response: accept`
    expect(
      computeFrontdeskWaiting(
        [{ seq: 10, actor: { role: 'customer' }, payload: { kind: 'text', body: 'hi' } }],
        false,
        { id: 'prj_p0', status: 'completed' },
      ),
    ).toBe(false)
    expect(
      computeFrontdeskWaiting(
        [{ seq: 11, actor: { role: 'customer' }, payload: { kind: 'card_response', action: 'accept' } }],
        false,
        { id: 'prj_p0', status: 'delivered' },
      ),
    ).toBe(false)

    // 2. isProjectClosed only locks cancelled/purged, NOT completed
    expect(isProjectClosed({ id: 'p1', status: 'completed' })).toBe(false)
    expect(isProjectClosed({ id: 'p2', status: 'cancelled' })).toBe(true)
    expect(isProjectClosed({ id: 'p3', status: 'in_progress', purgedAt: '2026-12-26T00:00:00Z' })).toBe(true)

    // 3. selectReturningUserState retains remembered `completed` project instead of evicting to unrelated repo!
    const returning = selectReturningUserState({
      me: { authenticated: true },
      rememberedProjectId: 'prj_1736_files',
      projects: [
        { id: 'prj_1736_files', title: '核心工程', status: 'completed', updatedAt: '2026-12-26T10:00:00Z' },
        { id: 'prj_empty_other', title: '空项目', status: 'open', updatedAt: '2026-12-26T09:00:00Z' },
      ],
    })
    expect(returning.latestProject?.id).toBe('prj_1736_files')

    // 4. R1 milestone_idle persists rated key in localStorage so page reload never re-fires it,
    //    and never triggers when composer is disabled!
    state.studioStatus = { state: 'running' }
    const dock1 = createV5StreamDock({ doc: env.doc, win: env.win, storageOverride: env.storage })!
    state.studioStatus = { state: 'idle' }
    dock1.syncFromState()
    expect(dock1.r1Rating!.getPhase()).toBe('ask')
    dock1.r1Rating!.dismiss()
    expect(dock1.c3Composer!.inputEl.placeholder).toBe(DEFAULT_C3_PLACEHOLDER)
    dock1.destroy()

    // Reload with same storage & same milestone -> must NOT re-fire R1!
    state.studioStatus = { state: 'running' }
    const dock2 = createV5StreamDock({ doc: env.doc, win: env.win, storageOverride: env.storage })!
    state.studioStatus = { state: 'idle' }
    dock2.syncFromState()
    expect(dock2.r1Rating!.getPhase()).toBe('hidden')
    dock2.destroy()
  })

  it('R1 24h global cooldown across projects, delivery-bundle ID dedupe (ignoring volatile lastSeq), manual /feedback bypass & C1 region-capture wiring', async () => {
    const env = createMiniDomEnv()
    let now = 1_760_000_000_000
    const nowFn = () => now
    const sentMessages: string[] = []
    const ratingPayloads: Array<Record<string, unknown>> = []

    // 1. resolveDeliveryMilestoneKey uses stable deliverable_bundle cardId (NOT volatile state.lastSeq!)
    const eventsWithBundle = [
      { seq: 10, payload: { kind: 'card', cardId: 'crd_deliv_v1', card: { type: 'deliverable_bundle' } } },
      { seq: 15, payload: { kind: 'text', body: '后续追问' } },
    ]
    expect(resolveDeliveryMilestoneKey('prj_a', { id: 'prj_a', status: 'delivered' }, eventsWithBundle)).toBe(
      'prj_a:deliverable:crd_deliv_v1',
    )
    expect(resolveDeliveryMilestoneKey('prj_a', { id: 'prj_a', status: 'delivered' }, [])).toBe(
      'prj_a:status:delivered',
    )

    // 2. First delivery bundle settles -> triggers R1; ignoring by typing a normal message records 24h global cooldown!
    state.activeProjectId = 'prj_a'
    state.chatProjectId = 'prj_a'
    state.activeProject = { id: 'prj_a', title: '项目 A', status: 'delivered' }
    state.events = [...eventsWithBundle]
    state.lastSeq = 15
    state.studioStatus = { state: 'running' }

    const dock = createV5StreamDock({
      doc: env.doc,
      win: env.win,
      storageOverride: env.storage,
      nowFn,
      onSendMessage: async (text: string) => {
        sentMessages.push(text)
      },
      submitRating: async (payload: Record<string, unknown>) => {
        ratingPayloads.push(payload)
        return { ok: true, feedback: { id: 'fb_1' } }
      },
    })!

    // C1 region-capture button is wired & visible by default in V5StreamDock!
    expect(dock.regionCapture).toBeTruthy()
    expect(dock.c3Composer!.captureBtnEl.classList.contains('hidden')).toBe(false)
    dock.c3Composer!.captureBtnEl.click()
    expect(dock.regionCapture!.isOpen()).toBe(true)
    dock.regionCapture!.close()
    expect(dock.regionCapture!.isOpen()).toBe(false)

    // Settle into idle -> auto-triggers R1 for crd_deliv_v1
    state.studioStatus = { state: 'idle' }
    dock.syncFromState()
    expect(dock.r1Rating!.getPhase()).toBe('ask')

    // User ignores auto-prompt by sending a normal work message -> R1 vanishes + 24h global cooldown recorded!
    await dock.handleComposerSubmit('把第三章的报价表再润色一版')
    expect(dock.r1Rating!.getPhase()).toBe('hidden')
    expect(sentMessages).toEqual(['把第三章的报价表再润色一版'])
    expect(env.storage.getItem(R1_COOLDOWN_STORAGE_KEY)).toBe(String(now))

    // 3. Even switching to another project (`prj_b`) with a brand new deliverable_bundle within 24h MUST stay quiet!
    now += R1_AUTO_COOLDOWN_MS - 60_000
    state.activeProjectId = 'prj_b'
    state.chatProjectId = 'prj_b'
    state.activeProject = { id: 'prj_b', title: '项目 B', status: 'delivered' }
    state.events = [{ seq: 3, payload: { kind: 'card', cardId: 'crd_deliv_b1', card: { type: 'deliverable_bundle' } } }]
    state.lastSeq = 3
    state.studioStatus = { state: 'running' }
    dock.syncFromState()
    state.studioStatus = { state: 'idle' }
    dock.syncFromState()
    expect(dock.r1Rating!.getPhase()).toBe('hidden')

    // 4. Manual `/feedback` ALWAYS bypasses the 24h auto-prompt cooldown!
    const manualRes = await dock.handleComposerSubmit('/feedback')
    expect(manualRes).toMatchObject({ handled: true, localAction: 'feedback' })
    expect(dock.r1Rating!.getPhase()).toBe('ask')

    // Submitting rating refreshes the 24h global cooldown timestamp
    now += 10_000
    await dock.handleComposerSubmit('5')
    expect(ratingPayloads).toHaveLength(1)
    expect(env.storage.getItem(R1_COOLDOWN_STORAGE_KEY)).toBe(String(now))
    dock.r1Rating!.dismiss()

    // 5. After 24h elapses: same bundle (`prj_a:deliverable:crd_deliv_v1`) even with bumped `state.lastSeq` does NOT re-trigger!
    now += R1_AUTO_COOLDOWN_MS + 1000
    state.activeProjectId = 'prj_a'
    state.chatProjectId = 'prj_a'
    state.activeProject = { id: 'prj_a', title: '项目 A', status: 'delivered' }
    state.events = [...eventsWithBundle, { seq: 99, payload: { kind: 'text', body: '更多对话' } }]
    state.lastSeq = 99
    state.studioStatus = { state: 'running' }
    dock.syncFromState()
    state.studioStatus = { state: 'idle' }
    dock.syncFromState()
    expect(dock.r1Rating!.getPhase()).toBe('hidden')

    // 6. After 24h elapses AND a NEW deliverable_bundle (`crd_deliv_v2`) arrives -> auto-triggers cleanly!
    state.events = [
      ...state.events,
      { seq: 105, payload: { kind: 'card', cardId: 'crd_deliv_v2', card: { type: 'deliverable_bundle' } } },
    ]
    state.lastSeq = 105
    state.studioStatus = { state: 'running' }
    dock.syncFromState()
    state.studioStatus = { state: 'idle' }
    dock.syncFromState()
    expect(dock.r1Rating!.getPhase()).toBe('ask')

    dock.destroy()
  })

  it('Layer 2 server validation (POST /messages & /events), rating-followup endpoint, and completed repo auto-reopen', async () => {
    // Unit-check pure validator first
    expect(SERVER_ALLOWED_SLASH_COMMANDS).toEqual(['swarm', 'plan', 'review', 'brief', 'compact', 'clear'])
    expect(validateCustomerMessageSlashCommand('/model gpt-5').ok).toBe(false)
    expect(validateCustomerMessageSlashCommand('/feedback').ok).toBe(false)
    expect(validateCustomerMessageSlashCommand('/plan 请先给大纲', 'model').ok).toBe(false)
    expect(validateCustomerMessageSlashCommand('/plan 请先给大纲')).toEqual({ ok: true, slashCommand: 'plan' })

    const pglite = new PGlite()
    await pglite.waitReady
    const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
    await socketServer.start()
    const rawConn = socketServer.getServerConn()
    const portMatch = rawConn.match(/:(\d+)$/)
    const databaseUrl = `postgres://postgres@127.0.0.1:${portMatch![1]}/postgres`
    cleanups.push(async () => {
      await socketServer.stop().catch(() => {})
      await pglite.close().catch(() => {})
    })

    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-slash-l2-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const runtime = await startContainerRuntime({
      PORT: '0',
      HOST: '127.0.0.1',
      AUTH_MODE: 'dev_header',
      DATABASE_URL: databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'brg_slash_l2_secret',
      AI_GATE_ENABLED: 'false',
      CONTAINER_DEFINITION_JSON: JSON.stringify(BID_DELIVERY_RECIPE_V1),
    })
    cleanups.push(() => runtime.close())
    const baseUrl = runtime.baseUrl

    const subject = 'cust_slash_l2'
    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Layer 2 Slash Test Project' }),
    })
    expect(createRes.status).toBe(201)
    const { project } = (await createRes.json()) as { project: { id: string } }

    // 1. Disallowed leading commands on BOTH `/messages` and `/events` return HTTP 400 `slash_command_not_allowed`
    for (const bad of ['/model', '/settings', '/mcp', '/skills', '/hooks', '/exit', '/login', '/feedback']) {
      const resMsg = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/messages`, {
        method: 'POST',
        headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: `${bad} arg` }),
      })
      expect(resMsg.status, `${bad} on /messages must be 400`).toBe(400)
      const json = (await resMsg.json()) as { code: string; error: string }
      expect(json.code).toBe('slash_command_not_allowed')
      expect(json.error).toBe('slash_command_not_allowed')
    }

    // Spoofed `meta.slashCommand` rejected with 400
    const spoofRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'hello', meta: { slashCommand: 'mcp' } }),
    })
    expect(spoofRes.status).toBe(400)

    // 2. All 6 server-bound whitelisted commands succeed & persist `meta.slashCommand`
    for (const allowed of ['swarm', 'plan', 'review', 'brief', 'compact', 'clear']) {
      const okRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/messages`, {
        method: 'POST',
        headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: `/${allowed} 测试内容` }),
      })
      expect(okRes.status, `/${allowed} must succeed`).toBe(201)
      const okJson = (await okRes.json()) as { event: { payload: { meta?: { slashCommand?: string } } } }
      expect(okJson.event.payload.meta?.slashCommand).toBe(allowed)
    }

    // 3. Low-rating gentle follow-up endpoint posts once & deduplicates by ratingEventId
    const f1 = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/rating-followup`, {
      method: 'POST',
      headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
      body: JSON.stringify({ rating: 2, ratingEventId: 'r1_evt_1' }),
    })
    expect(f1.status).toBe(201)
    const f1Json = (await f1.json()) as { event: { payload: { body: string } } }
    expect(f1Json.event.payload.body).toContain('看到你刚给了 2/5 分')

    const f2 = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/rating-followup`, {
      method: 'POST',
      headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
      body: JSON.stringify({ rating: 2, ratingEventId: 'r1_evt_1' }),
    })
    expect(f2.status).toBe(200)
    expect(((await f2.json()) as { deduplicated: boolean }).deduplicated).toBe(true)

    // 4. Historical `completed` repo auto-reopens cleanly to `in_progress` on new customer message!
    await runtime.store.pool.query(`UPDATE projects SET status = 'completed' WHERE id = $1`, [project.id])
    const reopenRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: '继续帮我完善第二轮标书' }),
    })
    expect(reopenRes.status).toBe(201)
    const afterReopen = await runtime.store.getProjectOrThrow(project.id)
    expect(afterReopen.status).toBe('in_progress')
  })
})
