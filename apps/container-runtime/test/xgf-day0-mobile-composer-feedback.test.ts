import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MINIPROGRAM_DEVOPS_RECIPE_V1 } from '@agentrouter-top/container-protocol'
// @ts-expect-error Browser ESM module tested in Node
import { renderProjectSwitcher } from '../web/modules/account-drawer/project-switcher.js'
// @ts-expect-error Browser ESM module tested in Node
import { state, syncChatAndPreviewProject } from '../web/modules/state.js'
// @ts-expect-error Browser ESM module tested in Node
import { renderMiniprogramHeaderBar } from '../web/modules/viewers/ops-canvas/miniprogram-ops-panel.js'
// @ts-expect-error Browser ESM module tested in Node
import { clearComposerInputFields, restoreComposerDraft } from '../web/views/composer/error-recovery.js'
// @ts-expect-error Browser ESM module tested in Node
import { createComposerUi } from '../web/views/composer-ui.js'
// @ts-expect-error Browser ESM module tested in Node
import { createWelcomeView } from '../web/views/welcome-view.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '../web')

class FakeClassList {
  private set = new Set<string>()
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
  sync(raw: string) {
    this.set = new Set(String(raw || '').split(/\s+/).filter(Boolean))
  }
  toString() {
    return [...this.set].join(' ')
  }
}

class FakeEl {
  tagName: string
  id = ''
  type = ''
  value = ''
  placeholder = ''
  disabled = false
  scrollHeight = 44
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  classList = new FakeClassList()
  childNodes: FakeEl[] = []
  parentNode: FakeEl | null = null
  attrs = new Map<string, string>()
  listeners = new Map<string, Array<(e?: unknown) => void>>()
  private _text = ''

  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
  }
  get className() {
    return this.classList.toString()
  }
  set className(v: string) {
    this.classList.sync(v)
  }
  get firstChild(): FakeEl | null {
    return this.childNodes[0] ?? null
  }
  get textContent(): string {
    return this.childNodes.length ? this.childNodes.map((c) => c.textContent).join('') : this._text
  }
  set textContent(v: string) {
    this._text = String(v ?? '')
    this.childNodes = []
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v))
    if (k === 'id') this.id = String(v)
  }
  getAttribute(k: string) {
    return this.attrs.get(k) ?? null
  }
  appendChild(node: FakeEl) {
    node.parentNode = this
    this.childNodes.push(node)
    return node
  }
  insertBefore(node: FakeEl, ref: FakeEl | null) {
    node.parentNode = this
    const idx = ref ? this.childNodes.indexOf(ref) : -1
    if (idx >= 0) this.childNodes.splice(idx, 0, node)
    else this.childNodes.push(node)
    return node
  }
  append(...nodes: FakeEl[]) {
    for (const n of nodes) this.appendChild(n)
  }
  addEventListener(type: string, fn: (e?: unknown) => void) {
    const arr = this.listeners.get(type) ?? []
    arr.push(fn)
    this.listeners.set(type, arr)
  }
  dispatch(type: string, event: unknown = {}) {
    for (const fn of this.listeners.get(type) ?? []) fn(event)
  }
  focus() {}
  querySelector(sel: string): FakeEl | null {
    const cls = sel.startsWith('.') ? sel.slice(1) : ''
    const byId = sel.startsWith('#') ? sel.slice(1) : ''
    for (const c of this.childNodes) {
      if ((cls && c.classList.contains(cls)) || (byId && c.id === byId)) return c
      const nested = c.querySelector(sel)
      if (nested) return nested
    }
    return null
  }
  findById(id: string): FakeEl | null {
    if (this.id === id) return this
    for (const c of this.childNodes) {
      const hit = c.findById(id)
      if (hit) return hit
    }
    return null
  }
}

function installFakeDom(initialIds: string[] = []) {
  const byId = new Map<string, FakeEl>()
  const root = new FakeEl('body')
  const storageMap = new Map<string, string>()
  const winEvents: Array<{ type: string; detail?: unknown }> = []

  const registerTree = (node: FakeEl) => {
    if (node.id) byId.set(node.id, node)
    for (const c of node.childNodes) registerTree(c)
  }
  for (const id of initialIds) {
    const el = new FakeEl(id === 'chat-input' ? 'textarea' : 'div')
    el.id = id
    byId.set(id, el)
    root.appendChild(el)
  }

  const fakeDoc = {
    body: root,
    hidden: false,
    createElement: (tag: string) => new FakeEl(tag),
    getElementById: (id: string) => {
      registerTree(root)
      return byId.get(id) ?? root.findById(id)
    },
    querySelector: (sel: string) => {
      registerTree(root)
      if (sel.startsWith('#')) return byId.get(sel.slice(1)) ?? null
      return root.querySelector(sel)
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  const fakeWin = {
    localStorage: {
      getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
      setItem: (k: string, v: string) => {
        storageMap.set(k, String(v))
      },
      removeItem: (k: string) => {
        storageMap.delete(k)
      },
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: (evt: { type: string; detail?: unknown }) => {
      winEvents.push({ type: evt.type, detail: evt.detail })
      return true
    },
  }

  vi.stubGlobal('document', fakeDoc)
  vi.stubGlobal('window', fakeWin)
  return { root, byId, storageMap, winEvents, fakeDoc, fakeWin }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  state.definition = null
  state.me = null
  state.viewMode = 'welcome'
  state.launchingTemplateId = null
  syncChatAndPreviewProject({ project: null, files: [], annotations: [], masterDoc: null })
})

describe('XGF-1 / XGF-3 / XGF-4: 小工坊 Day-0 CTA, Mobile Composer, Feedback & Draft Persistence', () => {
  it('XGF-1: renders primary 新建项目 CTA on /?view=new & left drawer for miniprogram-devops-v1 without breaking supply-ops-v1', () => {
    const { byId, winEvents } = installFakeDom([
      'welcome-empty-queue',
      'ops-empty-title',
      'ops-empty-copy',
      'ops-empty-actions',
      'btn-ops-open-login',
      'btn-ops-refresh-queue',
    ])
    const badge = new FakeEl('div')
    badge.className = 'ops-empty-badge'
    badge.textContent = '信号接入就绪'
    byId.get('welcome-empty-queue')!.appendChild(badge)
    byId.get('welcome-empty-queue')!.appendChild(byId.get('ops-empty-title')!)
    byId.get('welcome-empty-queue')!.appendChild(byId.get('ops-empty-copy')!)
    byId.get('welcome-empty-queue')!.appendChild(byId.get('ops-empty-actions')!)
    byId.get('ops-empty-actions')!.appendChild(byId.get('btn-ops-refresh-queue')!)

    state.definition = MINIPROGRAM_DEVOPS_RECIPE_V1
    state.me = { authenticated: true, isGuest: false, authMode: 'local' }

    const welcomeView = createWelcomeView({
      ensureGuestAuthenticated: vi.fn(async () => state.me),
      closeAllDrawers: vi.fn(),
      openProject: vi.fn(async () => {}),
      setComposerMode: vi.fn(),
      refreshProjectsOnly: vi.fn(async () => {}),
      refreshCreditsAndSync: vi.fn(async () => {}),
    })
    welcomeView.renderWelcomeTemplateGallery()

    expect(badge.textContent).toBe('研发工作台就绪')
    expect(byId.get('ops-empty-title')!.textContent).not.toContain('等待外部告警信号接入')
    const newProjBtn = byId.get('ops-empty-actions')!.findById('btn-ops-new-project')
    expect(newProjBtn).not.toBeNull()
    expect(newProjBtn!.textContent).toContain('新建项目')
    expect(byId.get('btn-ops-refresh-queue')!.textContent).toBe('刷新项目列表')

    const emptyFbBtn = byId.get('ops-empty-actions')!.findById('btn-ops-empty-feedback')
    expect(emptyFbBtn?.textContent).toBe('平台联络与反馈')
    emptyFbBtn!.dispatch('click')
    expect(winEvents.some((e) => e.type === 'xuzhang:open-comms-modal')).toBe(true)

    // Left drawer renders primary `+ 新建项目` + `平台联络与反馈` and plain-Chinese empty hint
    const drawerHost = new FakeEl('div')
    const onNewBlank = vi.fn()
    renderProjectSwitcher(drawerHost, {
      projects: [],
      operatorProjects: [],
      activeProjectId: null,
      me: state.me,
      definition: MINIPROGRAM_DEVOPS_RECIPE_V1,
      onNewBlankProject: onNewBlank,
      onRefreshProjects: vi.fn(),
    })
    const drawerNewBtn = drawerHost.findById('btn-drawer-new-project')
    expect(drawerNewBtn?.textContent).toBe('+ 新建项目')
    drawerNewBtn!.dispatch('click')
    expect(onNewBlank).toHaveBeenCalledTimes(1)
    expect(drawerHost.textContent).not.toContain('等待外部告警信号接入')
    const drawerFbBtn = drawerHost.findById('btn-drawer-platform-feedback')
    expect(drawerFbBtn?.textContent).toBe('平台联络与反馈')

    // supply-ops-v1 keeps alert-intake queue untouched
    state.definition = {
      id: 'supply-ops-v1',
      canvasPolicy: { storefrontEnabled: false },
      spacePolicy: { workspaceAccess: 'operator_shared' },
      eventCatalog: { intakeEnabled: true },
    }
    welcomeView.renderWelcomeTemplateGallery()
    expect(badge.textContent).toBe('信号接入就绪')
    expect(byId.get('ops-empty-title')!.textContent).toContain('等待外部告警信号接入')
    expect(newProjBtn!.classList.contains('hidden')).toBe(true)
  })

  it('XGF-4(a): renders 平台联络与反馈 trigger in 小工坊 ops-canvas header and dispatches xuzhang:open-comms-modal', () => {
    const { winEvents } = installFakeDom()
    const headerBar = renderMiniprogramHeaderBar({
      miniprogramOps: { title: '小工坊 · 应用研发与运维工作台' },
      security: { delegationLevel: 'approval_always', zeroSecretIsolated: true },
      approval: { isRecoveredUpstream: false, status: 'pending' },
      stateFlow: { current: 'ready', steps: [{ id: 'ready', label: '就绪', status: 'active' }] },
    })
    const fbBtn = headerBar.findById('btn-mp-platform-feedback')
    expect(fbBtn).not.toBeNull()
    expect(fbBtn!.textContent).toBe('平台联络与反馈')
    fbBtn!.dispatch('click')
    expect(winEvents.some((e) => e.type === 'xuzhang:open-comms-modal')).toBe(true)
  })

  it('XGF-4(b): persists #chat-input draft across page reload and clears cleanly on send', () => {
    vi.useFakeTimers()
    const { byId, storageMap } = installFakeDom(['chat-input', 'btn-chat-send'])
    state.definition = MINIPROGRAM_DEVOPS_RECIPE_V1
    state.viewMode = 'workroom'
    syncChatAndPreviewProject({
      project: { id: 'prj_xgf_draft_1', title: '文旅小程序', status: 'open' },
      files: [],
      annotations: [],
      masterDoc: null,
    })

    const ctx1: Record<string, unknown> = { sendingMessage: false }
    const ui1 = createComposerUi(ctx1)
    Object.assign(ctx1, ui1)
    ui1.bindComposerUiListeners()

    const input1 = byId.get('chat-input')!
    input1.value = '帮我生成一个云南大理民宿小程序首页'
    input1.dispatch('input')
    vi.advanceTimersByTime(300)
    expect(storageMap.size).toBeGreaterThan(0)

    // Simulate full page reload with fresh empty textarea & fresh controller sharing localStorage
    input1.value = ''
    const ctx2: Record<string, unknown> = { sendingMessage: false }
    const ui2 = createComposerUi(ctx2)
    Object.assign(ctx2, ui2)
    ui2.updateComposerLockAndDisabled()
    expect(input1.value).toBe('帮我生成一个云南大理民宿小程序首页')

    // Sending clears persisted draft cleanly
    clearComposerInputFields(ctx2)
    expect(input1.value).toBe('')
    expect(ui2.restoreLegacyComposerDraft(true)).toBe(false)

    // Recoverable send error re-persists restored draft
    restoreComposerDraft(ctx2, '重试保留草稿', null)
    vi.advanceTimersByTime(300)
    input1.value = ''
    expect(ui2.restoreLegacyComposerDraft(true)).toBe(true)
    expect(input1.value).toBe('重试保留草稿')
    vi.useRealTimers()
  })

  it('XGF-3: mobile composer CSS loads last in styles.css, wraps #composer-collab-mode-host above #chat-input at <=640px, and keeps porcelain hygiene', () => {
    const manifest = fs.readFileSync(path.join(WEB_DIR, 'styles.css'), 'utf8')
    const css = fs.readFileSync(
      path.join(WEB_DIR, 'styles/viewers/ops-canvas/miniprogram-ops.css'),
      'utf8',
    )
    expect(manifest.trim().endsWith("@import './styles/viewers/ops-canvas/miniprogram-ops.css';")).toBe(true)
    expect(css).toContain('@media (max-width: 640px)')
    expect(css).toContain('flex-wrap: wrap')
    expect(css).toContain('#composer-collab-mode-host')
    expect(css).toContain('order: -1')
    expect(css).toContain('flex: 1 0 100%')
    expect(css).not.toContain('backdrop-filter')
    expect(css).not.toContain('::-webkit-scrollbar')
  })
})
