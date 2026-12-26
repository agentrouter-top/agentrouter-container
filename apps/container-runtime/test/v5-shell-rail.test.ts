import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BID_DELIVERY_RECIPE_V1 } from '@agentrouter-top/container-protocol'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV5ShellController } from '../web/features/v5-shell/index.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createStorefrontController } from '../web/modules/storefront.js'
import {
  enqueueQueuedMessage,
  pushCrossProjectNotification,
  resetV5TurnTelemetryState,
  state,
  syncChatAndPreviewProject,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/state.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..', 'web')

// ---- Lightweight Zero-Dependency DOM Harness (supports SVG, events, focus, dataset, selectors) ----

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
    const has = this.set.has(token)
    const next = force !== undefined ? Boolean(force) : !has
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
  name = ''
  placeholder = ''
  href = ''
  download = ''
  title = ''
  autocomplete = ''
  disabled = false
  checked = false
  hidden = false
  multiple = false
  focused = false
  scrollTop = 0
  scrollWidth = 0
  clientWidth = 0
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  childNodes: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  classList = new MiniClassList()
  private listeners = new Map<string, Array<{ fn: (e: unknown) => void; capture: boolean }>>()
  private _text = ''
  private ownerDoc: MiniDocument | null

  constructor(tagName = 'DIV', ownerDoc: MiniDocument | null = null) {
    this.tagName = tagName.toUpperCase()
    this.ownerDoc = ownerDoc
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
    const s = String(val)
    this.attributes.set(name, s)
    if (name === 'id') this.id = s
    if (name === 'class') this.classList.syncFromString(s)
    if (name === 'type') this.type = s
    if (name.startsWith('data-')) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
      this.dataset[camel] = s
    }
  }
  getAttribute(name: string) {
    if (name === 'id') return this.id || null
    if (name === 'class') return this.className || null
    return this.attributes.get(name) ?? null
  }
  appendChild<T extends MiniElement | MiniTextNode>(node: T): T {
    if (node.parentNode) {
      const idx = node.parentNode.childNodes.indexOf(node)
      if (idx >= 0) node.parentNode.childNodes.splice(idx, 1)
    }
    node.parentNode = this
    this.childNodes.push(node)
    return node
  }
  insertBefore<T extends MiniElement | MiniTextNode>(node: T, ref: MiniElement | MiniTextNode | null): T {
    if (!ref) return this.appendChild(node)
    const idx = this.childNodes.indexOf(ref)
    if (idx < 0) return this.appendChild(node)
    node.parentNode = this
    this.childNodes.splice(idx, 0, node)
    return node
  }
  append(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (const n of nodes) {
      this.appendChild(typeof n === 'string' ? new MiniTextNode(n) : n)
    }
  }
  replaceChildren(...nodes: Array<MiniElement | MiniTextNode | string>) {
    this.childNodes = []
    this._text = ''
    this.append(...nodes)
  }
  remove() {
    if (!this.parentNode) return
    const idx = this.parentNode.childNodes.indexOf(this)
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1)
    this.parentNode = null
  }
  contains(target: unknown): boolean {
    if (target === this) return true
    for (const c of this.childNodes) {
      if (c === target) return true
      if (c instanceof MiniElement && c.contains(target)) return true
    }
    return false
  }
  closest(sel: string): MiniElement | null {
    let cur: MiniElement | null = this
    while (cur) {
      if (cur.matchesSimpleSelector(sel)) return cur
      cur = cur.parentNode
    }
    return null
  }
  focus() {
    this.focused = true
    if (this.ownerDoc) this.ownerDoc.activeElement = this
  }
  setSelectionRange() {}
  scrollIntoView() {}
  getBoundingClientRect() {
    return { top: 200, bottom: 224, left: 320, right: 360, width: 40, height: 24 }
  }
  addEventListener(type: string, fn: (e: unknown) => void, options?: boolean | { capture?: boolean }) {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
    const arr = this.listeners.get(type) ?? []
    arr.push({ fn, capture })
    this.listeners.set(type, arr)
  }
  removeEventListener(type: string, fn: (e: unknown) => void, options?: boolean | { capture?: boolean }) {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
    const arr = this.listeners.get(type)
    if (!arr) return
    this.listeners.set(type, arr.filter((l) => l.fn !== fn || l.capture !== capture))
  }
  dispatchEvent(evtOrType: string | Record<string, unknown>, payload: Record<string, unknown> = {}) {
    const type = typeof evtOrType === 'string' ? evtOrType : String(evtOrType.type)
    const evt: Record<string, unknown> =
      typeof evtOrType === 'string'
        ? { type, target: this, preventDefault() {}, stopPropagation() {}, ...payload }
        : { preventDefault() {}, stopPropagation() {}, target: this, ...evtOrType }
    for (const entry of (this.listeners.get(type) ?? []).slice()) {
      entry.fn(evt)
    }
    return true
  }
  click() {
    if (this.disabled) return
    this.dispatchEvent('click')
  }
  matchesSimpleSelector(simple: string): boolean {
    const trimmed = simple.trim()
    if (!trimmed) return false
    const attrMatch = trimmed.match(/^\[([^=\]]+)="([^"]*)"\]$/)
    if (attrMatch) {
      const attrName = attrMatch[1]!
      const attrVal = attrMatch[2]!
      if (attrName.startsWith('data-')) {
        const camel = attrName.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
        return this.dataset[camel] === attrVal || this.getAttribute(attrName) === attrVal
      }
      return this.getAttribute(attrName) === attrVal
    }
    const parts = trimmed.match(/([#.][A-Za-z0-9_-]+|\[[^\]]+\]|[A-Za-z][A-Za-z0-9_-]*)/g) ?? []
    if (parts.length === 0) return false
    for (const part of parts) {
      if (part.startsWith('#')) {
        if (this.id !== part.slice(1)) return false
      } else if (part.startsWith('.')) {
        if (!this.classList.contains(part.slice(1))) return false
      } else if (part.startsWith('[')) {
        if (!this.matchesSimpleSelector(part)) return false
      } else {
        if (this.tagName.toLowerCase() !== part.toLowerCase()) return false
      }
    }
    return true
  }
  querySelectorAll(selector: string): MiniElement[] {
    const chain = selector.trim().split(/\s+/).filter(Boolean)
    if (chain.length === 0) return []
    const findAllMatching = (root: MiniElement, simple: string): MiniElement[] => {
      const found: MiniElement[] = []
      const walk = (node: MiniElement) => {
        for (const child of node.childNodes) {
          if (child instanceof MiniElement) {
            if (child.matchesSimpleSelector(simple)) found.push(child)
            walk(child)
          }
        }
      }
      walk(root)
      return found
    }
    let currentRoots: MiniElement[] = [this]
    for (const step of chain) {
      const next = new Set<MiniElement>()
      for (const root of currentRoots) {
        for (const match of findAllMatching(root, step)) next.add(match)
      }
      currentRoots = Array.from(next)
    }
    return currentRoots
  }
  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

interface MiniDocument {
  body: MiniElement
  documentElement: MiniElement
  activeElement: MiniElement | null
  createElement: (tag: string) => MiniElement
  createElementNS: (_ns: string, tag: string) => MiniElement
  createTextNode: (txt: string) => MiniTextNode
  getElementById: (id: string) => MiniElement | null
  querySelector: (sel: string) => MiniElement | null
  querySelectorAll: (sel: string) => MiniElement[]
  addEventListener: (type: string, fn: (e: unknown) => void, opts?: boolean | { capture?: boolean }) => void
  removeEventListener: (type: string, fn: (e: unknown) => void, opts?: boolean | { capture?: boolean }) => void
  dispatchEvent: (evt: Record<string, unknown>) => boolean
}

function createV5TestEnv() {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window

  const docListeners = new Map<string, Array<(e: unknown) => void>>()
  const winListeners = new Map<string, Array<(e: unknown) => void>>()

  const doc: MiniDocument = {
    body: null as unknown as MiniElement,
    documentElement: null as unknown as MiniElement,
    activeElement: null,
    createElement(tag: string) {
      return new MiniElement(tag, doc)
    },
    createElementNS(_ns: string, tag: string) {
      return new MiniElement(tag, doc)
    },
    createTextNode(txt: string) {
      return new MiniTextNode(txt)
    },
    getElementById(id: string) {
      return doc.body.querySelector(`#${id}`)
    },
    querySelector(sel: string) {
      return doc.body.querySelector(sel)
    },
    querySelectorAll(sel: string) {
      return doc.body.querySelectorAll(sel)
    },
    addEventListener(type: string, fn: (e: unknown) => void) {
      const arr = docListeners.get(type) ?? []
      arr.push(fn)
      docListeners.set(type, arr)
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      const arr = docListeners.get(type) ?? []
      docListeners.set(type, arr.filter((x) => x !== fn))
    },
    dispatchEvent(evt: Record<string, unknown>) {
      for (const fn of (docListeners.get(String(evt.type)) ?? []).slice()) fn(evt)
      return true
    },
  }

  doc.body = new MiniElement('body', doc)
  doc.documentElement = new MiniElement('html', doc)

  // Mount full V5 shell DOM anchors matching index.html
  const appEl = doc.createElement('div')
  appEl.id = 'app'
  const mountsEl = doc.createElement('div')
  mountsEl.id = 'v5-workroom-mounts'
  mountsEl.classList.add('hidden')
  const shellRoot = doc.createElement('div')
  shellRoot.id = 'v5-shell-root'
  shellRoot.classList.add('hidden')
  for (const id of [
    'v5-shell-topbar-mount',
    'v5-shell-rail-mount',
    'v5-shell-identity-dialog-mount',
    'v5-shell-account-popover-mount',
    'v5-shell-notify-popover-mount',
    'v5-shell-confirm-popover-mount',
  ]) {
    const anchor = doc.createElement('div')
    anchor.id = id
    shellRoot.appendChild(anchor)
  }
  const c3Dock = doc.createElement('div')
  c3Dock.id = 'v5-c3-composer-mount'
  const c3Input = doc.createElement('input')
  c3Input.id = 'v5-c3-input'
  c3Dock.appendChild(c3Input)

  mountsEl.appendChild(shellRoot)
  appEl.append(mountsEl, c3Dock)
  doc.body.appendChild(appEl)

  const dispatchedEvents: Array<{ type: string; detail: unknown }> = []
  const win: {
    innerWidth: number
    innerHeight: number
    location: { href: string; pathname: string; search: string; hash: string }
    addEventListener: (type: string, fn: (e: unknown) => void) => void
    removeEventListener: (type: string, fn: (e: unknown) => void) => void
    dispatchEvent: (evt: { type: string; detail?: unknown }) => boolean
    open: ReturnType<typeof vi.fn>
    confirm?: ReturnType<typeof vi.fn>
    __switchPreviewSpace?: ReturnType<typeof vi.fn>
    __switchPreviewProject?: ReturnType<typeof vi.fn>
    [key: string]: unknown
  } = {
    innerWidth: 1440,
    innerHeight: 900,
    location: { href: 'http://localhost:3000/', pathname: '/', search: '', hash: '' },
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
      dispatchedEvents.push({ type: evt.type, detail: evt.detail })
      for (const fn of (winListeners.get(evt.type) ?? []).slice()) fn(evt)
      return true
    },
    open: vi.fn(),
  }

  ;(globalThis as unknown as { document: unknown }).document = doc
  ;(globalThis as unknown as { window: unknown }).window = win

  return {
    doc,
    win,
    c3Dock,
    c3Input,
    dispatchedEvents,
    restore() {
      ;(globalThis as unknown as { document: unknown }).document = prevDoc
      ;(globalThis as unknown as { window: unknown }).window = prevWin
    },
  }
}

function resetState() {
  syncChatAndPreviewProject({ project: null, files: [], annotations: [], masterDoc: null })
  resetV5TurnTelemetryState()
  state.definition = BID_DELIVERY_RECIPE_V1
  state.me = {
    authenticated: true,
    isGuest: false,
    subject: 'loc_usr_1',
    username: 'lin@example.com',
    name: 'Lin Chen',
    authMode: 'local_account',
    entitlements: { collaborationModes: ['teamwork', 'swarm'] },
  }
  state.billing = {
    creditsPerYuan: 100,
    activeAccount: {
      type: 'personal',
      name: 'Lin Chen',
      balanceCredits: 24860,
      activeSubscription: {
        planLabel: '专业协同版 · Pro',
        monthlyTokensIncluded: 25000,
        monthlyTokensRemaining: 6580,
        currentPeriodEnd: '2027-01-01T00:00:00Z',
      },
    },
  }
  state.credits = null
  state.projects = []
  state.events = []
  state.queuedMessages = []
  state.activeSpace = 'repo'
  state.activeLeftTab = 'brief'
  state.personalSpaceFiles = []
  state.personalSpaceGroups = []
  state.personalSpaceLooseFiles = []
  state.personalSpaceTotalBytes = 0
  state.personalSpaceUploadErrors = []
  state.railCollapsed = false
  state.railSearchQuery = ''
  state.activeReadme = null
  state.activePreviewFile = null
  state.crossProjectNotifications = []
  state.previewUpdatedProjectIds = {}
  state.studioStatus = { state: 'idle' }
  state.inlineRatingState = 'hidden'
  state.inlineRatingScore = null
  state.inlineRatingTrigger = null
  state.layer = 'workroom'
  state.viewMode = 'workroom'
}

describe('XuZhang V5 FE-1 Shell, IdentityDialog, Dual-Space Rail, Personal Space & Delivery Close-Out', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
    resetState()
  })

  it('1. Landing Page + Authentic AgentRouter IdentityDialog wires login, password eye toggle, live login<->register switch, and real container auth APIs', async () => {
    const env = createV5TestEnv()
    resetState()
    state.layer = 'storefront'
    state.me = { authenticated: false, isGuest: false, authMode: 'local_account' }

    // Add landing nav DOM nodes
    const sfLayer = env.doc.createElement('div')
    sfLayer.id = 'layer-storefront'
    const navLinks = env.doc.createElement('nav')
    navLinks.className = 'sf-nav-links'
    const workroomBtn = env.doc.createElement('button')
    workroomBtn.id = 'btn-nav-workroom'
    workroomBtn.textContent = '进入工作台'
    navLinks.appendChild(workroomBtn)
    sfLayer.appendChild(navLinks)
    env.doc.body.appendChild(sfLayer)

    const loginLocalAccount = vi.fn(async (username: string, password: string) => ({
      authenticated: true,
      subject: 'loc_1',
      username,
      name: 'Alice Wu',
      passwordLen: password.length,
    }))
    const registerLocalAccount = vi.fn(async (payload: Record<string, unknown>) => ({
      authenticated: true,
      subject: 'loc_2',
      ...payload,
    }))
    const refreshSessionData = vi.fn(async () => {
      state.me = { authenticated: true, isGuest: false, subject: 'loc_1', name: 'Alice Wu', authMode: 'local_account' }
    })
    const enterWorkroomSmart = vi.fn(async () => {
      state.layer = 'workroom'
      state.viewMode = 'workroom'
    })

    try {
      const shell = createV5ShellController(
        { refreshSessionData, enterWorkroomSmart },
        {
          doc: env.doc,
          win: env.win,
          api: {
            loginLocalAccount,
            registerLocalAccount,
            listEngineeringRepos: vi.fn(async () => ({ projects: [] })),
            listPersonalSpaceFiles: vi.fn(async () => ({ files: [], groups: [], looseFiles: [], totalBytes: 0 })),
          },
        },
      )
      shell.mount()

      const storefront = createStorefrontController({
        onEnterWorkroom: enterWorkroomSmart,
      })
      const loginBtn = env.doc.getElementById('btn-landing-login')
      expect(loginBtn).toBeTruthy()
      expect(loginBtn?.textContent).toBe('登录')

      // Click `登录` -> opens crisp 420px AgentRouter IdentityDialog
      loginBtn?.click()
      expect(shell.isIdentityDialogOpen()).toBe(true)
      expect(env.doc.getElementById('v5-ar-dialog-title')?.textContent).toBe('登录 AgentRouter')

      // Password eye visibility toggle
      const passInput = env.doc.getElementById('v5-ar-in-pass')!
      expect(passInput.type).toBe('password')
      env.doc.getElementById('v5-ar-toggle-pass')?.click()
      expect(passInput.type).toBe('text')

      // Live toggle: `首次使用？创建账号` <-> `已有账号？直接登录`
      env.doc.getElementById('v5-ar-mode-switch')?.click()
      expect(env.doc.getElementById('v5-ar-dialog-title')?.textContent).toBe('创建 AgentRouter 账号')
      expect(env.doc.getElementById('v5-ar-f-confirm')).toBeTruthy()
      expect(env.doc.getElementById('v5-ar-mode-switch')?.textContent).toBe('已有账号？直接登录')

      // Switch back to login and submit real auth API
      env.doc.getElementById('v5-ar-mode-switch')?.click()
      const userIn = env.doc.getElementById('v5-ar-in-user')!
      userIn.value = 'alice@company.com'
      userIn.dispatchEvent('input')
      const passIn = env.doc.getElementById('v5-ar-in-pass')!
      passIn.value = 'SecurePass2026'
      passIn.dispatchEvent('input')

      env.doc.getElementById('v5-ar-auth-form')?.dispatchEvent('submit')
      await vi.waitFor(() => expect(loginLocalAccount).toHaveBeenCalledWith('alice@company.com', 'SecurePass2026'))
      await vi.waitFor(() => expect(enterWorkroomSmart).toHaveBeenCalledTimes(1))
      expect(shell.isIdentityDialogOpen()).toBe(false)

      // Test register mode API wiring too
      shell.openIdentityDialog('register')
      const regUser = env.doc.getElementById('v5-ar-in-user')!
      regUser.value = 'bob@company.com'
      regUser.dispatchEvent('input')
      const regName = env.doc.getElementById('v5-ar-in-name')!
      regName.value = 'Bob Li'
      regName.dispatchEvent('input')
      const regPass = env.doc.getElementById('v5-ar-in-pass')!
      regPass.value = 'StrongPass123'
      regPass.dispatchEvent('input')
      const regConfirm = env.doc.getElementById('v5-ar-in-confirm')!
      regConfirm.value = 'StrongPass123'
      regConfirm.dispatchEvent('input')
      env.doc.getElementById('v5-ar-auth-form')?.dispatchEvent('submit')
      await vi.waitFor(() =>
        expect(registerLocalAccount).toHaveBeenCalledWith(
          expect.objectContaining({
            username: 'bob@company.com',
            password: 'StrongPass123',
            name: 'Bob Li',
          }),
        ),
      )

      storefront.destroy()
      shell.destroy()
    } finally {
      env.restore()
    }
  })

  it('2. Pure 50px Topbar hides project actions in Empty/Personal Space, shows them in Active Repo, and powers Whisper Bell + 4s Toast + Account Popover', async () => {
    vi.useFakeTimers()
    const env = createV5TestEnv()
    resetState()

    const logoutSpy = vi.fn(async () => ({ authenticated: false }))
    const switchPreviewProjectSpy = vi.fn(async () => true)
    const returnToStorefrontSpy = vi.fn(async () => {})

    try {
      const shell = createV5ShellController(
        {
          switchPreviewProject: switchPreviewProjectSpy,
          returnToStorefrontLayer: returnToStorefrontSpy,
        },
        {
          doc: env.doc,
          win: env.win,
          api: { logout: logoutSpy },
        },
      )
      shell.mount()

      // Empty Workspace: strictly hides `导出` and `交付终稿`, zero topbar rating button
      expect(env.doc.getElementById('v5-btn-export')).toBeNull()
      expect(env.doc.getElementById('v5-btn-deliver')).toBeNull()
      expect(env.doc.getElementById('v5-top-ctx-name')?.textContent).toBe('个人工作台')
      expect(env.doc.getElementById('v5-topbar')?.textContent).not.toContain('评分')

      // Active Engineering Repo: shows `导出` and `交付终稿`
      const repoA = { id: 'prj_alpha', title: '算力规划方案', latestVersion: 'v0.3', status: 'in_progress' }
      state.projects = [repoA]
      syncChatAndPreviewProject({ project: repoA, files: [] })
      shell.sync()
      expect(env.doc.getElementById('v5-btn-export')?.textContent).toBe('导出')
      expect(env.doc.getElementById('v5-btn-deliver')?.textContent).toBe('交付终稿')
      expect(env.doc.getElementById('v5-top-ctx-name')?.textContent).toBe('算力规划方案')
      expect(env.doc.getElementById('v5-top-ctx-ver')?.textContent).toBe('v0.3')

      // Switch to Personal Space: hides `导出` and `交付终稿` cleanly again!
      state.activeSpace = 'personal'
      shell.sync()
      expect(env.doc.getElementById('v5-btn-export')).toBeNull()
      expect(env.doc.getElementById('v5-btn-deliver')).toBeNull()

      // Whisper Cross-Project Notification Bell + 4s auto-dismiss Toast (zero focus steal from C3!)
      env.c3Input.focus()
      expect(env.doc.activeElement).toBe(env.c3Input)
      const notif = pushCrossProjectNotification({
        id: 'cpn_1',
        projectId: 'prj_beta',
        projectTitle: '储能并网方案',
        summary: '《储能并网方案》初稿已生成',
        targetView: 'doc',
      })
      env.win.dispatchEvent({ type: 'xuzhang:cross-project-notify', detail: notif })

      // Focus stays strictly on C3 input!
      expect(env.doc.activeElement).toBe(env.c3Input)
      // Bell shows quiet twilight dot (NOT hidden) and ZERO numeric counter text!
      const dot = env.doc.getElementById('v5-notify-dot')
      expect(dot?.classList.contains('is-hidden')).toBe(false)
      expect(env.doc.getElementById('v5-btn-notify-bell')?.textContent).toBe('')
      // Bottom-left porcelain toast appeared
      expect(env.doc.getElementById('v5-cross-toast')?.textContent).toContain('储能并网方案')

      // Toast auto-dismisses cleanly after 4000ms
      vi.advanceTimersByTime(4050)
      expect(env.doc.getElementById('v5-cross-toast')).toBeNull()

      // Open 328px Notification Popover & click `全部已读`
      env.doc.getElementById('v5-btn-notify-bell')?.click()
      expect(env.doc.getElementById('v5-notify-popover')?.textContent).toContain('跨项目动态')
      env.doc.getElementById('v5-btn-notify-mark-all')?.click()
      expect(env.doc.getElementById('v5-notify-dot')?.classList.contains('is-hidden')).toBe(true)

      // Open 288px Account Popover (`L` monogram) -> real identity, plan/Swarm, quota bar, real Sign Out
      const monogramBtn = env.doc.getElementById('v5-btn-account-monogram')!
      expect(monogramBtn.textContent).toBe('L')
      monogramBtn.click()
      const acctPop = env.doc.getElementById('v5-acct-popover')!
      expect(acctPop.textContent).toContain('Lin Chen')
      expect(acctPop.textContent).toContain('专业协同版 · Pro')
      expect(acctPop.textContent).toContain('专家团协同已开启')
      expect(acctPop.textContent).toContain('1.8万 / 2.5万')

      env.doc.getElementById('v5-acct-btn-signout')?.click()
      await vi.waitFor(() => expect(logoutSpy).toHaveBeenCalledTimes(1))
      expect(state.me.authenticated).toBe(false)

      shell.destroy()
    } finally {
      env.restore()
    }
  })

  it('3. Decoupled Dual-Space Rail & Subbar switch Repo <-> Personal Space cleanly WITHOUT resetting Right 40% SSE/chat, including when collapsed & under zero-match search', async () => {
    const env = createV5TestEnv()
    resetState()

    const repoA = { id: 'prj_a', title: '工程仓库 A', latestVersion: 'v0.2' }
    const repoB = { id: 'prj_b', title: '工程仓库 B', latestVersion: 'v0.1' }
    state.projects = [repoA, repoB]
    syncChatAndPreviewProject({
      project: repoA,
      files: [
        { id: 'f_1', area: 'deliverables', path: '05 交付成稿/方案主稿.docx', filename: '方案主稿.docx' },
        { id: 'f_2', area: 'inputs', path: '01 参考材料/规范书.pdf', filename: '规范书.pdf' },
      ],
    })
    state.events = [{ seq: 1, actor: { role: 'customer' }, payload: { kind: 'text', body: '主对话保持活跃' } }]
    const closeSseSpy = vi.fn()
    state.closeSse = closeSseSpy
    enqueueQueuedMessage({ id: 'q_stay', projectId: 'prj_a', body: '排队消息不丢失' })

    state.personalSpaceFiles = [
      { id: 'spf_1', folder: '公司通用资质', filename: '社保回执.pdf', path: '公司通用资质/社保回执.pdf', bytes: 2048 },
    ]
    state.personalSpaceGroups = [
      { folder: '公司通用资质', fileCount: 1, totalBytes: 2048, files: state.personalSpaceFiles },
    ]

    const switchSpaceSpy = vi.fn(async (sp: string) => {
      state.activeSpace = sp
      return true
    })
    const switchProjectSpy = vi.fn(async (pid: string) => {
      state.activeSpace = 'repo'
      state.previewProjectId = pid
      state.previewProject = state.projects.find((p: { id: string }) => p.id === pid)
      return true
    })
    env.win.__switchPreviewSpace = switchSpaceSpy
    env.win.__switchPreviewProject = switchProjectSpy

    try {
      const shell = createV5ShellController({}, { doc: env.doc, win: env.win })
      shell.mount()

      // Top-of-rail segmented switcher counts
      expect(env.doc.getElementById('v5-rail-tab-repo')?.textContent).toContain('工程仓库2')
      expect(env.doc.getElementById('v5-rail-tab-personal')?.textContent).toContain('个人空间1')

      // Collapse rail -> whisper borderless subbar switcher STILL switches to Personal Space cleanly!
      env.doc.getElementById('v5-btn-toggle-rail')?.click()
      expect(state.railCollapsed).toBe(true)
      expect(env.doc.getElementById('v5-space-rail')?.classList.contains('is-collapsed')).toBe(true)

      env.doc.getElementById('v5-subbar-space-personal')?.click()
      await vi.waitFor(() => expect(switchSpaceSpy).toHaveBeenCalledWith('personal', {}))
      expect(closeSseSpy).not.toHaveBeenCalled()
      expect(state.events).toHaveLength(1)
      expect(state.queuedMessages).toHaveLength(1)

      // Expand rail & test serene zero-match search in Personal Space
      shell.toggleRail(false)
      const searchInput = env.doc.getElementById('v5-rail-search-input')!
      searchInput.value = '不存在的关键词XYZ'
      searchInput.dispatchEvent('input')
      expect(env.doc.getElementById('v5-rail-empty-search')?.textContent).toContain('未找到「不存在的关键词XYZ」')
      expect(env.doc.getElementById('v5-empty-search-canvas')?.textContent).toContain('没有匹配「不存在的关键词XYZ」的原件')

      // Clear search and switch preview to Repo B -> Right 40% SSE STILL untouched!
      env.doc.getElementById('v5-rail-search-clear')?.click()
      expect(state.railSearchQuery).toBe('')
      env.doc.getElementById('v5-rail-tab-repo')?.click()
      await vi.waitFor(() => expect(state.activeSpace).toBe('repo'))
      const repoBBtn = env.doc.querySelector('[data-repo-id="prj_b"]')
      repoBBtn?.click()
      await vi.waitFor(() => expect(switchProjectSpy).toHaveBeenCalledWith('prj_b', {}))
      expect(closeSseSpy).not.toHaveBeenCalled()
      expect(state.chatProjectId).toBe('prj_a')
      expect(state.previewProjectId).toBe('prj_b')

      shell.destroy()
    } finally {
      env.restore()
    }
  })

  it('4. Empty Workspace SVG Motif + Zero-File Direct Start + Solid Drop Veil + Partial Upload Retry + Anchored 246px Delete Popover (ZERO window.confirm)', async () => {
    const env = createV5TestEnv()
    resetState()

    const confirmSpy = vi.fn()
    env.win.confirm = confirmSpy

    const createZeroFileProject = vi.fn(async () => ({
      project: { id: 'prj_zero_1', title: '未命名项目', latestVersion: 'v0.1', status: 'open' },
    }))
    let retryAttempt = 0
    const retryableFile = new File(['ok'], 'audit-scan.pdf', { type: 'application/pdf' })
    const uploadPersonalSpaceFiles = vi.fn(async (files: File[]) => {
      retryAttempt += 1
      if (retryAttempt === 1) {
        return {
          uploaded: [{ id: 'spf_ok_1', filename: 'good.pdf', bytes: 100 }],
          errors: [
            {
              id: 'err_big',
              filename: 'huge.zip',
              bytes: 68_400_000,
              code: 'file_too_large',
              message: '超过单文件上限 (50 MB)',
              retryable: false,
            },
            {
              id: 'err_net',
              filename: 'audit-scan.pdf',
              bytes: 14_200_000,
              code: 'network_error',
              message: '网络中断',
              retryable: true,
              file: retryableFile,
            },
          ],
        }
      }
      return {
        uploaded: files.map((f, i) => ({ id: `spf_retried_${i}`, filename: f.name, bytes: f.size })),
        errors: [],
      }
    })
    const listPersonalSpaceFiles = vi.fn(async () => ({
      totalFiles: 1,
      totalBytes: 1024,
      groups: [],
      looseFiles: [{ id: 'spf_ok_1', filename: 'good.pdf', path: 'good.pdf', bytes: 1024 }],
      files: [{ id: 'spf_ok_1', filename: 'good.pdf', path: 'good.pdf', bytes: 1024 }],
    }))
    const deletePersonalSpaceFile = vi.fn(async (id: string) => ({ deleted: true, id }))

    try {
      const shell = createV5ShellController(
        { showToast: vi.fn() },
        {
          doc: env.doc,
          win: env.win,
          api: {
            createZeroFileProject,
            uploadPersonalSpaceFiles,
            listPersonalSpaceFiles,
            deletePersonalSpaceFile,
          },
        },
      )
      shell.mount()

      // Empty Workspace renders bespoke 4-icon fanning file-cluster SVG motif + 5 hairline format items + zero-file path
      const emptySheet = env.doc.getElementById('v5-empty-workspace-sheet')!
      expect(emptySheet).toBeTruthy()
      expect(emptySheet.querySelector('.v5-cold-motif')).toBeTruthy()
      expect(emptySheet.querySelectorAll('.v5-cold-fmt')).toHaveLength(5)
      expect(emptySheet.textContent).toContain('把个人资料一股脑全拖进来')
      expect(emptySheet.textContent).toContain('手头暂时没有资料？')

      // Solid #F5F3FA Drop Veil + C3 dual hint
      shell.setDragVeilForTest(true, 12)
      expect(env.doc.getElementById('v5-personal-drop-veil')?.textContent).toContain('松手导入至个人资料空间（12 份）')
      expect(env.c3Dock.classList.contains('is-drag-target')).toBe(true)
      shell.setDragVeilForTest(false)
      expect(env.c3Dock.classList.contains('is-drag-target')).toBe(false)

      // Partial-batch upload -> retry strip `[全部重试]` + synchronized rail fail cue
      state.activeSpace = 'personal'
      await shell.uploadFilesToPersonalSpace([
        new File(['a'], 'good.pdf'),
        new File(['b'], 'huge.zip'),
        retryableFile,
      ])
      expect(env.doc.getElementById('v5-upload-fault-strip')?.textContent).toContain('2 份失败')
      expect(env.doc.getElementById('v5-rail-fail-cue')?.textContent).toContain('2 份上传未完成')

      // Click `全部重试` -> retries retryable network failure cleanly while preserving non-retryable huge.zip
      env.doc.getElementById('v5-btn-upload-retry-all')?.click()
      await vi.waitFor(() => {
        expect(uploadPersonalSpaceFiles).toHaveBeenCalledTimes(2)
        expect(state.personalSpaceUploadErrors).toHaveLength(1)
      })
      expect(state.personalSpaceUploadErrors[0]?.filename).toBe('huge.zip')

      // Delete file -> opens anchored 246px porcelain confirm popover (ZERO window.confirm!)
      const delBtn = env.doc.querySelector('[data-delete-personal-file-id="spf_ok_1"]')
      expect(delBtn).toBeTruthy()
      delBtn?.click()
      expect(confirmSpy).not.toHaveBeenCalled()
      const confirmPop = env.doc.getElementById('v5-active-confirm-popover')
      expect(confirmPop?.textContent).toContain('移出个人资料空间？')
      confirmPop?.querySelector('.v5-cp-confirm-danger')?.click()
      await vi.waitFor(() => expect(deletePersonalSpaceFile).toHaveBeenCalledWith('spf_ok_1'))

      // Equal zero-file direct start triggers real `createZeroFileProject` and focuses C3!
      state.activeSpace = 'repo'
      syncChatAndPreviewProject({ project: null, files: [] })
      shell.sync()
      env.doc.getElementById('v5-btn-zero-file-start')?.click()
      await vi.waitFor(() => expect(createZeroFileProject).toHaveBeenCalledTimes(1))
      expect(env.c3Input.focused).toBe(true)

      shell.destroy()
    } finally {
      env.restore()
    }
  })

  it('5. Delivery Close-Out Sheet renders real checklist & export links and fires xuzhang:trigger-inline-rating for FE-4 R1', async () => {
    const env = createV5TestEnv()
    resetState()

    const proj = { id: 'prj_del_1', title: '年度合规报告', latestVersion: 'v1.2', status: 'in_progress' }
    state.projects = [proj]
    syncChatAndPreviewProject({
      project: proj,
      files: [
        { id: 'fil_d1', area: 'deliverables', filename: '合规报告_v1.2.md', bytes: 42_000, version: 'v1.2' },
        { id: 'fil_i1', area: 'inputs', filename: '审计规范.pdf', bytes: 120_000 },
      ],
      annotations: [],
    })
    state.activeReadme = { projectId: 'prj_del_1', version: 'v1.2', markdown: '# 年度合规报告\n' }

    try {
      const shell = createV5ShellController({ showToast: vi.fn() }, { doc: env.doc, win: env.win })
      shell.mount()

      // Click topbar `交付终稿`
      env.doc.getElementById('v5-btn-deliver')?.click()
      const sheet = env.doc.getElementById('v5-delivery-closeout-sheet')!
      expect(sheet).toBeTruthy()
      expect(sheet.textContent).toContain('终稿交付确认单')
      expect(sheet.textContent).toContain('年度合规报告')
      expect(sheet.textContent).toContain('合规报告_v1.2.md')

      // Real export/download hrefs (zero fake stubs)
      const links = sheet.querySelectorAll('a.v5-del-dl-btn')
      expect(links.some((a) => a.href.includes('/export?format=docx'))).toBe(true)
      expect(links.some((a) => a.href.includes('/files/fil_d1/download'))).toBe(true)

      // Fired `xuzhang:trigger-inline-rating` with `trigger: 'delivery_closeout'`
      expect(
        env.dispatchedEvents.some(
          (e) =>
            e.type === 'xuzhang:trigger-inline-rating' &&
            (e.detail as { trigger?: string })?.trigger === 'delivery_closeout',
        ),
      ).toBe(true)

      // Confirm close-out transitions status to `已归档终稿` and fires confirmed trigger
      env.doc.getElementById('v5-del-confirm-btn')?.click()
      await vi.waitFor(() =>
        expect(env.doc.getElementById('v5-delivery-closeout-sheet')?.textContent).toContain('已归档终稿 v1.2'),
      )
      expect(
        env.dispatchedEvents.some(
          (e) =>
            e.type === 'xuzhang:trigger-inline-rating' &&
            (e.detail as { trigger?: string; confirmed?: boolean })?.trigger === 'delivery_closeout' &&
            (e.detail as { confirmed?: boolean })?.confirmed === true,
        ),
      ).toBe(true)

      shell.destroy()
    } finally {
      env.restore()
    }
  })

  it('6. Enforces strict security & design bans across ALL FE-1 source files (0 innerHTML XSS, 0 backdrop-filter, 0 window.confirm, 0 hardcoded demos, 0 forbidden jargon)', async () => {
    const shellDir = path.join(WEB_DIR, 'features', 'v5-shell')
    const shellFiles = (await readdir(shellDir)).map((f) => path.join('features', 'v5-shell', f))
    const ownedJsFiles = [
      ...shellFiles,
      'modules/storefront.js',
      'views/welcome-view.js',
      'views/drop-intake-view.js',
      'views/shell-ui.js',
    ]

    for (const rel of ownedJsFiles) {
      const src = await readFile(path.join(WEB_DIR, rel), 'utf8')
      expect(src, `${rel} must not use innerHTML`).not.toMatch(/\.innerHTML\s*=/)
      expect(src, `${rel} must not use outerHTML`).not.toMatch(/\.outerHTML\s*=/)
      expect(src, `${rel} must not use insertAdjacentHTML`).not.toMatch(/insertAdjacentHTML/)
      expect(src, `${rel} must not use window.confirm/alert/prompt`).not.toMatch(/\bwindow\.(?:confirm|alert|prompt)\s*\(/)
      expect(src, `${rel} must not use backdrop-filter`).not.toMatch(/backdrop-filter/i)
    }

    // FE-1 v5-shell modules must have ZERO hardcoded demo strings
    for (const rel of shellFiles) {
      const src = await readFile(path.join(WEB_DIR, rel), 'utf8')
      for (const demo of ['南网广东', '林致远', '评分覆盖 98.4%', '已核 356 份', '佛山历史业绩']) {
        expect(src, `${rel} must not contain hardcoded demo "${demo}"`).not.toContain(demo)
      }
    }

    const css = await readFile(path.join(WEB_DIR, 'styles', 'features', 'v5-shell', 'index.css'), 'utf8')
    expect(css).not.toMatch(/backdrop-filter/i)
    expect(css).toContain('@media (max-width: 1340px)')

    // Live XSS injection test: malicious payload stays inert literal textContent
    const env = createV5TestEnv()
    resetState()
    const xssTitle = '<img src=x onerror=alert(1)>'
    state.projects = [{ id: 'prj_xss', title: xssTitle, latestVersion: 'v0.1' }]
    syncChatAndPreviewProject({ project: state.projects[0], files: [] })
    try {
      const shell = createV5ShellController({}, { doc: env.doc, win: env.win })
      shell.mount()
      expect(env.doc.getElementById('v5-top-ctx-name')?.textContent).toBe(xssTitle)
      expect(env.doc.querySelectorAll('img')).toHaveLength(0)
      shell.destroy()
    } finally {
      env.restore()
    }
  })

  it('7. Renders unmistakable folder vs leaf file hierarchy with chevron, duotone folder SVG, recursive guide-line containers, scroll-safe toggle, and Personal Space consistency (fbk_dc7e39cf8be5)', async () => {
    const env = createV5TestEnv()
    resetState()

    const openFileSpy = vi.fn()
    const repo = { id: 'prj_tree_1', title: '智算中心投标方案', latestVersion: 'v2.4', status: 'in_progress' }
    state.projects = [repo]
    syncChatAndPreviewProject({
      project: repo,
      files: [
        { id: 'f_readme', area: 'working', path: 'README.md', filename: 'README.md' },
        { id: 'f_deliv_1', area: 'deliverables', path: '正式交付/技术方案总稿_v2.4.docx', filename: '技术方案总稿_v2.4.docx' },
        { id: 'f_draft_1', area: 'working', path: '工作草稿/目录结构与清点/00-项目资料目录全景.md', filename: '00-项目资料目录全景.md' },
        { id: 'f_draft_2', area: 'working', path: '工作草稿/目录结构与清点/01-章节映射表.xlsx', filename: '01-章节映射表.xlsx' },
        { id: 'f_ref_1', area: 'inputs', path: '参考资料/管控指引/规范.pdf', filename: '规范.pdf' },
        { id: 'f_ref_2', area: 'inputs', path: '参考资料/评分细则.xlsx', filename: '评分细则.xlsx' },
      ],
    })
    state.personalSpaceFiles = [
      { id: 'ps_1', folder: '公司通用资质', path: '公司通用资质/2026年/ISO认证.pdf', filename: 'ISO认证.pdf', bytes: 4096 },
      { id: 'ps_2', folder: '公司通用资质', path: '公司通用资质/营业执照.pdf', filename: '营业执照.pdf', bytes: 2048 },
      { id: 'ps_loose', folder: '', path: '报价速查表.xlsx', filename: '报价速查表.xlsx', bytes: 1024 },
    ]
    state.personalSpaceGroups = [
      {
        folder: '公司通用资质',
        fileCount: 2,
        totalBytes: 6144,
        files: [state.personalSpaceFiles[0], state.personalSpaceFiles[1]],
      },
    ]
    state.personalSpaceLooseFiles = [state.personalSpaceFiles[2]]

    try {
      const shell = createV5ShellController(
        { openFileInWorkspaceCanvas: openFileSpy },
        { doc: env.doc, win: env.win },
      )
      shell.mount()

      // 1. Pinned README.md is rendered as a distinct leaf item (file icon, no folder icon/chevron)
      const readmeBtn = env.doc.querySelector('[data-tree-node="readme"]')!
      expect(readmeBtn).toBeTruthy()
      expect(readmeBtn.classList.contains('v5-tree-leaf-btn')).toBe(true)
      expect(readmeBtn.querySelector('.v5-tree-file-ico')).toBeTruthy()
      expect(readmeBtn.querySelector('.v5-tree-folder-ico')).toBeNull()
      expect(readmeBtn.querySelector('.v5-tree-chevron-svg')).toBeNull()

      // 2. Deliverable top-level folder (`正式交付`) defaults expanded with chevron + duotone folder SVG + guide-line children container
      const delivFolderBtn = env.doc.querySelector('[data-folder="正式交付"]')!
      expect(delivFolderBtn).toBeTruthy()
      expect(delivFolderBtn.classList.contains('v5-tree-folder-btn')).toBe(true)
      expect(delivFolderBtn.getAttribute('aria-expanded')).toBe('true')
      expect(delivFolderBtn.querySelector('.v5-tree-chevron-svg')).toBeTruthy()
      expect(delivFolderBtn.querySelector('.v5-tree-folder-ico')).toBeTruthy()
      expect(delivFolderBtn.querySelector('.v5-tree-fnum')?.textContent).toBe('1')
      const delivChildren = env.doc.querySelector('[data-folder-children="正式交付"]')!
      expect(delivChildren).toBeTruthy()
      expect(delivChildren.classList.contains('v5-tree-children')).toBe(true)

      // Deliverable folder CAN be collapsed smoothly by clicking (fixing stuck-open deliverable bug)
      const railBodyBefore = env.doc.getElementById('v5-rail-body')!
      railBodyBefore.scrollTop = 128
      delivFolderBtn.click()
      expect(env.doc.querySelector('[data-folder="正式交付"]')?.getAttribute('aria-expanded')).toBe('false')
      expect(env.doc.querySelector('[data-folder-children="正式交付"]')).toBeNull()
      expect(openFileSpy).not.toHaveBeenCalled()
      expect(env.doc.getElementById('v5-rail-body')?.scrollTop).toBe(128)

      // 3. Multi-level nested folder inside `过程性材料` (collapsed by default -> expand to reveal `工作草稿` -> `目录结构与清点` -> leaf files)
      const processBucketBtn = env.doc.querySelector('[data-folder="过程性材料"]')!
      expect(processBucketBtn).toBeTruthy()
      expect(processBucketBtn.getAttribute('aria-expanded')).toBe('false')
      processBucketBtn.click()
      expect(env.doc.querySelector('[data-folder="过程性材料"]')?.getAttribute('aria-expanded')).toBe('true')
      const draftFolderBtn = env.doc.querySelector('[data-folder="工作草稿"]')!
      expect(draftFolderBtn.getAttribute('aria-expanded')).toBe('false')
      expect(draftFolderBtn.querySelector('.v5-tree-fnum')?.textContent).toBe('2')

      // Expand `工作草稿` -> reveals nested subfolder `目录结构与清点` inside `.v5-tree-children`
      draftFolderBtn.click()
      expect(env.doc.querySelector('[data-folder="工作草稿"]')?.getAttribute('aria-expanded')).toBe('true')
      const draftSubBtn = env.doc.querySelector('[data-folder="工作草稿/目录结构与清点"]')!
      expect(draftSubBtn).toBeTruthy()
      expect(draftSubBtn.classList.contains('v5-tree-folder-btn')).toBe(true)
      expect(draftSubBtn.classList.contains('is-subfolder')).toBe(true)
      expect(draftSubBtn.querySelector('.v5-tree-folder-ico')).toBeTruthy()
      expect(draftSubBtn.querySelector('.v5-tree-chevron-svg')).toBeTruthy()

      // Expand subfolder `目录结构与清点` -> reveals nested `.v5-tree-children` with leaf files
      draftSubBtn.click()
      const nestedChildren = env.doc.querySelector('[data-folder-children="工作草稿/目录结构与清点"]')!
      expect(nestedChildren).toBeTruthy()
      const leafBtn = env.doc.querySelector('[data-file-id="f_draft_1"]')!
      expect(leafBtn).toBeTruthy()
      expect(leafBtn.classList.contains('v5-tree-leaf-btn')).toBe(true)
      expect(leafBtn.querySelector('.v5-tree-file-ico')).toBeTruthy()
      expect(leafBtn.querySelector('.v5-tree-folder-ico')).toBeNull()
      expect(openFileSpy).not.toHaveBeenCalled()

      // Clicking leaf file selects & activates it via V5 canvas-focus (0 phantom V4 double-viewer calls!)
      leafBtn.click()
      expect(openFileSpy).not.toHaveBeenCalled()
      expect(
        env.dispatchedEvents.some(
          (e) => e.type === 'xuzhang:canvas-focus' && (e.detail as { fileId?: string })?.fileId === 'f_draft_1',
        ),
      ).toBe(true)
      expect(env.doc.querySelector('[data-file-id="f_draft_1"]')?.classList.contains('is-active')).toBe(true)

      // 4. Personal Space uses the exact same crisp folder/file hierarchy & nested guide lines
      state.activeSpace = 'personal'
      shell.sync()
      const psFolderBtn = env.doc.querySelector('[data-personal-folder="公司通用资质"]')!
      expect(psFolderBtn).toBeTruthy()
      expect(psFolderBtn.classList.contains('v5-tree-folder-btn')).toBe(true)
      expect(psFolderBtn.querySelector('.v5-tree-chevron-svg')).toBeTruthy()
      expect(psFolderBtn.querySelector('.v5-tree-folder-ico')).toBeTruthy()
      expect(psFolderBtn.getAttribute('aria-expanded')).toBe('false')

      // Expand Personal Space folder -> shows nested subfolder `2026年` + direct leaf `营业执照.pdf` inside `.v5-tree-children`
      psFolderBtn.click()
      expect(env.doc.querySelector('[data-personal-folder="公司通用资质"]')?.getAttribute('aria-expanded')).toBe('true')
      expect(env.doc.querySelector('[data-folder-children="公司通用资质"]')).toBeTruthy()
      expect(env.doc.querySelector('[data-folder="公司通用资质/2026年"]')?.classList.contains('v5-tree-folder-btn')).toBe(true)
      const psLeaf = env.doc.querySelector('[data-personal-file-id="ps_2"]')!
      expect(psLeaf.classList.contains('v5-tree-leaf-btn')).toBe(true)
      expect(psLeaf.querySelector('.v5-tree-file-ico')).toBeTruthy()

      // Loose personal file is rendered as a distinct leaf file
      const psLooseLeaf = env.doc.querySelector('[data-personal-file-id="ps_loose"]')!
      expect(psLooseLeaf.classList.contains('v5-tree-leaf-btn')).toBe(true)
      expect(psLooseLeaf.querySelector('.v5-tree-file-ico')).toBeTruthy()

      shell.destroy()
    } finally {
      env.restore()
    }
  })

  it('8. Fixes left rail full-height layout & 356-file nested tree accessibility without losing lower folders, with full native titles & truncated-only porcelain hover tooltip (fbk_95fbefe61c5b + fbk_067edec7ae93)', async () => {
    const css = await readFile(path.join(WEB_DIR, 'styles', 'features', 'v5-shell', 'index.css'), 'utf8')
    expect(css).toContain('.v5-shell-rail-host {')
    expect(css).toContain('height: 100%;')
    expect(css).toContain('.v5-rail-body { flex: 1 1 0%; min-height: 0; overflow-y: auto;')
    expect(css).toContain('.v5-rail-hover-tip')

    const env = createV5TestEnv()
    resetState()

    const files356: Array<{ id: string; area: string; path: string; filename: string }> = [
      { id: 'f_readme', area: 'working', path: 'README.md', filename: 'README.md' },
      { id: 'f_deliv_1', area: 'deliverables', path: '正式交付/技术方案总稿_v2.4.docx', filename: '技术方案总稿_v2.4.docx' },
    ]
    let seq = 1
    for (let i = 1; i <= 120; i += 1) {
      files356.push({
        id: `f_ctrl_${seq++}`,
        area: 'inputs',
        path: `参考资料/管控指引/附录${i}：南方电网公司网络安全审查工作指引（2025年版第${i}号文）.doc`,
        filename: `附录${i}：南方电网公司网络安全审查工作指引（2025年版第${i}号文）.doc`,
      })
    }
    for (let i = 1; i <= 120; i += 1) {
      files356.push({
        id: `f_perf_${seq++}`,
        area: 'inputs',
        path: `参考资料/业绩材料/典型业绩证明材料_${String(i).padStart(3, '0')}.pdf`,
        filename: `典型业绩证明材料_${String(i).padStart(3, '0')}.pdf`,
      })
    }
    for (let i = 1; i <= 114; i += 1) {
      files356.push({
        id: `f_bid_${seq++}`,
        area: 'inputs',
        path: `招标文件原件/评标办法补充澄清函_${String(i).padStart(3, '0')}.pdf`,
        filename: `评标办法补充澄清函_${String(i).padStart(3, '0')}.pdf`,
      })
    }
    expect(files356).toHaveLength(356)

    const repo = { id: 'prj_356', title: '356份多目录大型工程仓库', latestVersion: 'v2.4', status: 'in_progress' }
    state.projects = [repo]
    syncChatAndPreviewProject({ project: repo, files: files356 })

    try {
      const shell = createV5ShellController({}, { doc: env.doc, win: env.win })
      shell.mount()

      // Expand every folder and subfolder -> all 356 files (README + 355 files) render cleanly with zero 60-item cutoff!
      env.doc.querySelector('[data-folder="参考资料"]')?.click()
      env.doc.querySelector('[data-folder="参考资料/管控指引"]')?.click()
      env.doc.querySelector('[data-folder="参考资料/业绩材料"]')?.click()
      env.doc.querySelector('[data-folder="招标文件原件"]')?.click()

      const leafBtns = env.doc.querySelectorAll('.v5-tree-leaf-btn')
      expect(leafBtns).toHaveLength(356)

      // Very last file in bottom-most folder is rendered with rich full-path native title
      const lastFileBtn = env.doc.querySelector('[data-file-id="f_bid_354"]')!
      expect(lastFileBtn).toBeTruthy()
      expect(lastFileBtn.classList.contains('v5-tree-item-btn')).toBe(true)
      expect(lastFileBtn.getAttribute('title')).toBe('招标文件原件 / 评标办法补充澄清函_114.pdf')

      // Long Chinese filename has rich native title AND triggers porcelain hover tooltip ONLY when truncated
      const longFileBtn = env.doc.querySelector('[data-file-id="f_ctrl_1"]')!
      expect(longFileBtn.getAttribute('title')).toBe(
        '参考资料 / 管控指引 / 附录1：南方电网公司网络安全审查工作指引（2025年版第1号文）.doc',
      )
      const labelSpan = longFileBtn.querySelector('.v5-tree-fname')!

      // Not truncated -> tooltip stays hidden
      labelSpan.scrollWidth = 140
      labelSpan.clientWidth = 140
      expect(shell.railTooltip.showForButton(longFileBtn)).toBe(false)

      // Truncated (scrollWidth > clientWidth) -> solid-porcelain floating tooltip opens with full filename + path!
      labelSpan.scrollWidth = 420
      labelSpan.clientWidth = 148
      expect(shell.railTooltip.showForButton(longFileBtn)).toBe(true)
      const tipEl = env.doc.getElementById('v5-rail-hover-tip')!
      expect(tipEl).toBeTruthy()
      expect(tipEl.classList.contains('is-hidden')).toBe(false)
      expect(tipEl.textContent).toContain('附录1：南方电网公司网络安全审查工作指引（2025年版第1号文）.doc')
      expect(tipEl.textContent).toContain('参考资料 / 管控指引')

      // Hide cleanly on hide()
      shell.railTooltip.hide()
      expect(tipEl.classList.contains('is-hidden')).toBe(true)

      // Overflow cap (> 250 direct files in a single folder) shows explicit inline `+ 显示其余 N 份文件` control
      const hugeFiles = Array.from({ length: 265 }, (_, i) => ({
        id: `fh_${i + 1}`,
        area: 'inputs',
        path: `超大目录/文件_${String(i + 1).padStart(3, '0')}.pdf`,
        filename: `文件_${String(i + 1).padStart(3, '0')}.pdf`,
      }))
      syncChatAndPreviewProject({ project: repo, files: hugeFiles })
      shell.sync()
      env.doc.querySelector('[data-folder="超大目录"]')?.click()
      const moreBtn = env.doc.querySelector('.v5-tree-more-btn')!
      expect(moreBtn).toBeTruthy()
      expect(moreBtn.textContent).toBe('+ 显示其余 15 份文件')
      moreBtn.click()
      expect(env.doc.querySelectorAll('[data-folder-children="超大目录"] .v5-tree-leaf-btn')).toHaveLength(265)

      shell.destroy()
    } finally {
      env.restore()
    }
  })

  it('9. Powers draggable split-pane column resizers with clamping, localStorage persistence, resize events, and double-click reset (fbk_067edec7ae93)', () => {
    const env = createV5TestEnv()
    resetState()

    const storageMap = new Map<string, string>()
    env.win.localStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storageMap.set(k, String(v)) },
      removeItem: (k: string) => { storageMap.delete(k) },
    }
    const mountsEl = env.doc.getElementById('v5-workroom-mounts')!
    mountsEl.getBoundingClientRect = () => ({ top: 0, bottom: 900, left: 0, right: 1440, width: 1440, height: 900 })

    try {
      const shell = createV5ShellController({}, { doc: env.doc, win: env.win })
      shell.mount()

      const canvasBody = env.doc.getElementById('v5-shell-canvas-body')!
      const railResizer = env.doc.getElementById('v5-rail-resizer')!
      const mainResizer = env.doc.getElementById('v5-main-resizer')!
      expect(railResizer).toBeTruthy()
      expect(mainResizer).toBeTruthy()
      expect(railResizer.classList.contains('is-rail-resizer')).toBe(true)
      expect(mainResizer.classList.contains('is-main-resizer')).toBe(true)

      // Drag Resizer 1 (Left Rail <-> Center Canvas): default 280px, clamps cleanly to [168, 420]
      expect(railResizer.getAttribute('aria-valuenow')).toBe('280')
      railResizer.dispatchEvent('pointerdown', { button: 0, pointerId: 1, clientX: 280 })
      railResizer.dispatchEvent('pointermove', { pointerId: 1, clientX: 332 })
      railResizer.dispatchEvent('pointerup', { pointerId: 1, clientX: 332 })
      expect(canvasBody.style['--v5-rail-w']).toBe('332px')
      expect(mountsEl.style['--v5-rail-w']).toBe('332px')

      // Upper clamp at 420px
      railResizer.dispatchEvent('pointerdown', { button: 0, pointerId: 2, clientX: 332 })
      railResizer.dispatchEvent('pointermove', { pointerId: 2, clientX: 900 })
      railResizer.dispatchEvent('pointerup', { pointerId: 2, clientX: 900 })
      expect(canvasBody.style['--v5-rail-w']).toBe('420px')

      // Lower clamp at 168px
      railResizer.dispatchEvent('pointerdown', { button: 0, pointerId: 3, clientX: 420 })
      railResizer.dispatchEvent('pointermove', { pointerId: 3, clientX: 10 })
      railResizer.dispatchEvent('pointerup', { pointerId: 3, clientX: 10 })
      expect(canvasBody.style['--v5-rail-w']).toBe('168px')
      expect(JSON.parse(storageMap.get('xuzhang_v5_layout_widths_v1') || '{}').railWidthPx).toBe(168)

      // Drag Resizer 2 (Left Canvas <-> Right Chat): clamps cleanly to [30%, 56%]
      mainResizer.dispatchEvent('pointerdown', { button: 0, pointerId: 4, clientX: 864 })
      mainResizer.dispatchEvent('pointermove', { pointerId: 4, clientX: 720 })
      mainResizer.dispatchEvent('pointerup', { pointerId: 4, clientX: 720 })
      expect(mountsEl.style['--v5-right-col-pct']).toBe('50%')
      expect(JSON.parse(storageMap.get('xuzhang_v5_layout_widths_v1') || '{}').rightColPct).toBe(50)

      // Upper clamp at 56% & lower clamp at 30%
      mainResizer.dispatchEvent('pointerdown', { button: 0, pointerId: 5, clientX: 720 })
      mainResizer.dispatchEvent('pointermove', { pointerId: 5, clientX: 200 })
      mainResizer.dispatchEvent('pointerup', { pointerId: 5, clientX: 200 })
      expect(mountsEl.style['--v5-right-col-pct']).toBe('56%')

      mainResizer.dispatchEvent('pointerdown', { button: 0, pointerId: 6, clientX: 600 })
      mainResizer.dispatchEvent('pointermove', { pointerId: 6, clientX: 1350 })
      mainResizer.dispatchEvent('pointerup', { pointerId: 6, clientX: 1350 })
      expect(mountsEl.style['--v5-right-col-pct']).toBe('30%')

      // Dispatched window resize events for A4/PDF re-fitting
      expect(env.dispatchedEvents.some((e) => e.type === 'resize')).toBe(true)

      // Fresh mount hydrates persisted widths from localStorage
      shell.destroy()
      const shell2 = createV5ShellController({}, { doc: env.doc, win: env.win })
      shell2.mount()
      expect(mountsEl.style['--v5-rail-w']).toBe('168px')
      expect(mountsEl.style['--v5-right-col-pct']).toBe('30%')

      // Double-click resets both resizers cleanly to default (280px/240px & 60%/40%)
      env.doc.getElementById('v5-rail-resizer')?.dispatchEvent('dblclick')
      env.doc.getElementById('v5-main-resizer')?.dispatchEvent('dblclick')
      expect(mountsEl.style['--v5-rail-w']).toBeUndefined()
      expect(mountsEl.style['--v5-right-col-pct']).toBeUndefined()
      expect(env.doc.getElementById('v5-rail-resizer')?.getAttribute('aria-valuenow')).toBe('280')
      expect(JSON.parse(storageMap.get('xuzhang_v5_layout_widths_v1') || '{}')).toEqual({
        railWidthPx: null,
        rightColPct: null,
      })

      shell2.destroy()
    } finally {
      env.restore()
    }
  })

  it('10. Renders U1-A center topbar update pill inside #v5-topbar-update-slot on xuzhang:app-update-available, triggers reload on 更新, and dismisses cleanly on ×', () => {
    const env = createV5TestEnv()
    resetState()

    const reloadSpy = vi.fn()
    ;(env.win.location as unknown as { reload?: () => void }).reload = reloadSpy

    try {
      const shell = createV5ShellController({}, { doc: env.doc, win: env.win })
      shell.mount()

      // Slot is ALWAYS present in #v5-topbar even when no update is available
      const slot = env.doc.getElementById('v5-topbar-update-slot')!
      expect(slot).toBeTruthy()
      expect(slot.dataset.updateState).toBe('hidden')
      expect(env.doc.getElementById('v5-u1-update-stage')).toBeNull()

      // Dispatching xuzhang:app-update-available renders exact U1-A pill + porcelain hover tooltip
      env.win.dispatchEvent({
        type: 'xuzhang:app-update-available',
        detail: { latestBuildHash: 'hash_v25_alpha' },
      })
      const stage = env.doc.getElementById('v5-u1-update-stage')!
      expect(stage).toBeTruthy()
      expect(stage.dataset.u1Variant).toBe('A')
      expect(stage.dataset.latestBuildHash).toBe('hash_v25_alpha')
      expect(stage.textContent).toContain('发现新版本')
      expect(stage.textContent).toContain('更新')
      expect(stage.textContent).toContain('草稿无损保留')
      expect(stage.textContent).toContain('完整日志')

      // Clicking `更新` triggers window.location.reload()
      env.doc.getElementById('v5-u1-update-btn')?.click()
      expect(reloadSpy).toHaveBeenCalledTimes(1)

      // Clicking `×` dismisses cleanly for this build hash (and stays dismissed across shell.sync)
      env.doc.getElementById('v5-u1-dismiss-btn')?.click()
      expect(env.doc.getElementById('v5-u1-update-stage')).toBeNull()
      expect(env.doc.getElementById('v5-topbar-update-slot')?.dataset.updateState).toBe('hidden')
      shell.sync()
      expect(env.doc.getElementById('v5-u1-update-stage')).toBeNull()

      // A newer build hash re-opens the U1-A pill cleanly
      env.win.dispatchEvent({
        type: 'xuzhang:app-update-available',
        detail: { latestBuildHash: 'hash_v26_beta' },
      })
      expect(env.doc.getElementById('v5-u1-update-stage')?.dataset.latestBuildHash).toBe('hash_v26_beta')

      shell.destroy()
    } finally {
      env.restore()
    }
  })

  it('11. Enforces BP-2 Misty Alabaster backplane containment: Left Rail sits beside Center Porcelain Island, subbar lives strictly inside Center Island, and zero duplicate space switchers appear when rail is expanded (fbk_899b1a4f8752)', async () => {
    const env = createV5TestEnv()
    resetState()

    const repo = { id: 'prj_bp2', title: '华南智算中心投标方案', latestVersion: 'v2.4', status: 'in_progress' }
    state.projects = [repo]
    syncChatAndPreviewProject({ project: repo, files: [] })

    try {
      const shell = createV5ShellController({}, { doc: env.doc, win: env.win })
      shell.mount()

      const canvasBody = env.doc.getElementById('v5-shell-canvas-body')!
      const railHost = env.doc.getElementById('v5-shell-rail-host')!
      const railResizer = env.doc.getElementById('v5-rail-resizer')!
      const centerIsland = env.doc.getElementById('v5-shell-center-island')!
      const subbarHost = env.doc.getElementById('v5-shell-subbar-host')!
      const mainViewport = env.doc.getElementById('v5-shell-main-viewport')!

      // Flaw 2 & 3: Left Directory Rail + Rail Resizer + Center Porcelain Island are siblings in #v5-shell-canvas-body
      expect(railHost.parentNode).toBe(canvasBody)
      expect(railResizer.parentNode).toBe(canvasBody)
      expect(centerIsland.parentNode).toBe(canvasBody)
      expect(canvasBody.childNodes.indexOf(railHost)).toBeLessThan(canvasBody.childNodes.indexOf(railResizer))
      expect(canvasBody.childNodes.indexOf(railResizer)).toBeLessThan(canvasBody.childNodes.indexOf(centerIsland))

      // Subbar lives STRICTLY INSIDE #v5-shell-center-island (never straddling above Left Rail!)
      expect(subbarHost.parentNode).toBe(centerIsland)
      expect(mainViewport.parentNode).toBe(centerIsland)
      expect(centerIsland.childNodes.indexOf(subbarHost)).toBeLessThan(centerIsland.childNodes.indexOf(mainViewport))

      // Flaw 1: Single space switcher when rail is expanded -> NO duplicate #v5-subbar-space-pill!
      expect(env.doc.getElementById('v5-rail-tab-repo')).toBeTruthy()
      expect(env.doc.getElementById('v5-rail-tab-personal')).toBeTruthy()
      expect(env.doc.getElementById('v5-subbar-space-pill')).toBeNull()

      // When rail collapses -> compact subbar space pill appears cleanly inside Center Island header
      shell.toggleRail(true)
      expect(env.doc.getElementById('v5-subbar-space-pill')).toBeTruthy()
      expect(env.doc.getElementById('v5-subbar-space-pill')?.closest('#v5-shell-center-island')).toBe(centerIsland)

      // Expanding rail removes the duplicate subbar space pill again
      shell.toggleRail(false)
      expect(env.doc.getElementById('v5-subbar-space-pill')).toBeNull()

      // Verify BP-2 CSS tokens & floating island architecture (ZERO backdrop-filter)
      const integrationCss = await readFile(path.join(WEB_DIR, 'styles', 'features', 'v5-integration.css'), 'utf8')
      expect(integrationCss).toContain('#EFEFF5')
      expect(integrationCss).toContain('.v5-center-island')
      expect(integrationCss).toContain('--v5-island-radius: 12px')
      expect(integrationCss).toContain('--v5-island-head-h: 40px')
      expect(integrationCss).not.toMatch(/backdrop-filter/i)

      shell.destroy()
    } finally {
      env.restore()
    }
  })

  it('12. Handles 1,711-file Engineering Repo & Personal Space smoothly with zero redundant Left Rail DOM rebuilds on telemetry syncs', () => {
    const env = createV5TestEnv()
    resetState()

    const hugeRepoFiles = Array.from({ length: 1711 }, (_, idx) => ({
      id: `f_1711_${idx}`,
      area: idx === 0 ? 'deliverables' : 'inputs',
      path: idx === 0 ? '交付成稿/主文档.docx' : `原始资料/批次_${idx % 12}/资料_${String(idx).padStart(4, '0')}.pdf`,
      filename: idx === 0 ? '主文档.docx' : `资料_${String(idx).padStart(4, '0')}.pdf`,
      bytes: 4096,
    }))
    const repo = { id: 'prj_1711', title: '超大规模项目（1711份资料）', latestVersion: 'v1.0', status: 'in_progress' }
    state.projects = [repo]
    syncChatAndPreviewProject({ project: repo, files: hugeRepoFiles })

    try {
      const shell = createV5ShellController({}, { doc: env.doc, win: env.win })
      shell.mount()

      const railAsideBefore = env.doc.getElementById('v5-space-rail')
      const topbarBefore = env.doc.getElementById('v5-topbar')
      const subbarBefore = env.doc.getElementById('v5-left-subbar')
      expect(railAsideBefore).toBeTruthy()

      // 30 rapid telemetry xuzhang:v5-state-sync events + direct shell.sync() calls must produce ZERO DOM rebuilds!
      const t0 = Date.now()
      for (let i = 0; i < 30; i += 1) {
        env.win.dispatchEvent({ type: 'xuzhang:v5-state-sync', detail: { kind: 'turn_trace', projectId: 'prj_1711' } })
        env.win.dispatchEvent({ type: 'xuzhang:v5-state-sync', detail: { kind: 'process_event', projectId: 'prj_1711' } })
        shell.sync()
      }
      expect(Date.now() - t0).toBeLessThan(200)

      // Exact same DOM node instances preserved (0 clearEl teardowns!)
      expect(env.doc.getElementById('v5-space-rail')).toBe(railAsideBefore)
      expect(env.doc.getElementById('v5-topbar')).toBe(topbarBefore)
      expect(env.doc.getElementById('v5-left-subbar')).toBe(subbarBefore)

      // Personal space with 400 files in one folder paginates cleanly at 150 items with expand control
      const psFiles = Array.from({ length: 400 }, (_, i) => ({
        id: `ps_${i}`,
        folder: '巨量归档',
        filename: `归档_${i}.pdf`,
        path: `巨量归档/归档_${i}.pdf`,
        bytes: 1024,
      }))
      state.personalSpaceFiles = psFiles
      state.personalSpaceGroups = [{ folder: '巨量归档', fileCount: 400, totalBytes: 409600, files: psFiles }]
      state.activeSpace = 'personal'
      shell.sync()

      expect(env.doc.querySelectorAll('#v5-personal-space-memo .v5-dg-file-item')).toHaveLength(150)
      const expandBtn = env.doc.querySelector('#v5-personal-space-memo .v5-tree-more-btn')
      expect(expandBtn?.textContent).toBe('+ 显示其余 250 份原件')

      shell.destroy()
    } finally {
      env.restore()
    }
  })
})
