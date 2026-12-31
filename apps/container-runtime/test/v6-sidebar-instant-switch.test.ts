import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
// @ts-expect-error Untyped browser ESM module
import { renderAccountPopoverInto } from '../web/features/v5-shell/account-popover.js'
// @ts-expect-error Untyped browser ESM module
import { createV5ShellController } from '../web/features/v5-shell/index.js'
// @ts-expect-error Untyped browser ESM module
import { createV5StreamDock } from '../web/features/v5-stream/index.js'
// @ts-expect-error Untyped browser ESM module
import { createV6ShellController } from '../web/features/v6-shell/index.js'
// @ts-expect-error Untyped browser ESM module
import { createProjectSession } from '../web/views/project-session.js'
// @ts-expect-error Untyped browser ESM module
import { state } from '../web/modules/state.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '../web')

function deferred<T>() {
  let resolve!: (val: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeJsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k: string) => (k.toLowerCase() === 'content-type' ? 'application/json' : null) },
    json: async () => body,
    text: async () => JSON.stringify(body),
  }
}

class FakeText {
  nodeType = 3
  textContent: string
  parentNode: FakeEl | null = null
  constructor(t: string) { this.textContent = String(t) }
}

class FakeClassList {
  private set = new Set<string>()
  sync(s: string) { this.set = new Set(String(s || '').split(/\s+/).filter(Boolean)) }
  add(...ts: string[]) { ts.forEach((x) => x && this.set.add(x)) }
  remove(...ts: string[]) { ts.forEach((x) => x && this.set.delete(x)) }
  toggle(t: string, f?: boolean) {
    const n = f !== undefined ? Boolean(f) : !this.set.has(t)
    if (n) this.set.add(t); else this.set.delete(t)
    return n
  }
  contains(t: string) { return this.set.has(t) }
  toString() { return [...this.set].join(' ') }
}

class FakeEl {
  nodeType = 1
  tagName: string
  id = ''; type = ''; value = ''; placeholder = ''; title = ''; name = ''; href = ''; rows = 1
  hidden = false; disabled = false; focused = false
  scrollTop = 0; scrollHeight = 200; clientHeight = 200; offsetHeight = 20
  style: Record<string, unknown> & { setProperty: (k: string, v: string) => void } = {
    setProperty(k: string, v: string) { (this as Record<string, unknown>)[k] = v },
  }
  dataset: Record<string, string> = {}
  attrs = new Map<string, string>()
  children: Array<FakeEl | FakeText> = []
  parentNode: FakeEl | null = null
  listeners = new Map<string, Array<(e: unknown) => void>>()
  classList = new FakeClassList()
  constructor(tag: string) { this.tagName = tag.toUpperCase() }
  get childNodes() { return this.children }
  get firstChild(): FakeEl | FakeText | null { return this.children[0] ?? null }
  get className() { return this.classList.toString() }
  set className(v: string) { this.classList.sync(v) }
  get textContent(): string { return this.children.map((c) => c.textContent).join('') }
  set textContent(v: string) { this.children = []; if (v != null && v !== '') this.appendChild(new FakeText(String(v))) }
  private detach(n: FakeEl | FakeText) {
    if (n.parentNode) { const i = n.parentNode.children.indexOf(n); if (i >= 0) n.parentNode.children.splice(i, 1) }
  }
  appendChild<T extends FakeEl | FakeText>(n: T): T {
    if (n instanceof FakeEl && n.tagName === '#FRAGMENT') {
      for (const k of [...n.children]) this.appendChild(k)
      return n
    }
    this.detach(n); n.parentNode = this; this.children.push(n); return n
  }
  insertBefore<T extends FakeEl | FakeText>(n: T, ref: FakeEl | FakeText | null): T {
    this.detach(n); n.parentNode = this
    const idx = ref ? this.children.indexOf(ref) : -1
    if (idx >= 0) this.children.splice(idx, 0, n); else this.children.push(n)
    return n
  }
  removeChild<T extends FakeEl | FakeText>(n: T): T { this.detach(n); n.parentNode = null; return n }
  append(...ns: Array<FakeEl | FakeText | string>) { ns.forEach((n) => this.appendChild(typeof n === 'string' ? new FakeText(n) : n)) }
  replaceChildren(...ns: Array<FakeEl | FakeText | string>) {
    this.children.forEach((c) => { c.parentNode = null }); this.children = []; this.append(...ns)
  }
  remove() { this.detach(this); this.parentNode = null }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v))
    if (k === 'id') this.id = String(v)
    if (k === 'class') this.className = String(v)
    if (k.startsWith('data-')) {
      this.dataset[k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())] = String(v)
    }
  }
  getAttribute(k: string) { return this.attrs.get(k) ?? null }
  removeAttribute(k: string) { this.attrs.delete(k) }
  addEventListener(t: string, fn: (e: unknown) => void) { const a = this.listeners.get(t) ?? []; a.push(fn); this.listeners.set(t, a) }
  removeEventListener(t: string, fn: (e: unknown) => void) { this.listeners.set(t, (this.listeners.get(t) ?? []).filter((x) => x !== fn)) }
  dispatchEvent(e: Record<string, unknown>) {
    const p = { target: this, currentTarget: this, preventDefault: () => {}, stopPropagation: () => {}, ...e }
    ;[...(this.listeners.get(String(e.type || '')) ?? [])].forEach((fn) => fn(p))
    return true
  }
  click() { if (!this.disabled) this.dispatchEvent({ type: 'click' }) }
  focus() { this.focused = true }
  contains(node: FakeEl | FakeText | null): boolean {
    if (!node) return false
    if (node === this) return true
    return this.children.some((c) => c === node || (c instanceof FakeEl && c.contains(node)))
  }
  matches(sel: string): boolean {
    if (sel.startsWith('#')) return this.id === sel.slice(1)
    if (sel.startsWith('.')) return this.classList.contains(sel.slice(1))
    const eq = sel.match(/^\[([a-z0-9-]+)="([^"]*)"\]$/i)
    if (eq) {
      const a = eq[1]!
      return a.startsWith('data-')
        ? this.dataset[a.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] === eq[2] || this.attrs.get(a) === eq[2]
        : this.attrs.get(a) === eq[2]
    }
    return this.tagName.toLowerCase() === sel.toLowerCase()
  }
  querySelectorAll(sel: string): FakeEl[] {
    const out: FakeEl[] = []
    const walk = (n: FakeEl) => { for (const c of n.children) if (c instanceof FakeEl) { if (c.matches(sel)) out.push(c); walk(c) } }
    walk(this); return out
  }
  querySelector(sel: string): FakeEl | null { return this.querySelectorAll(sel)[0] ?? null }
}

function createEnv() {
  const storageMap = new Map<string, string>()
  const docL = new Map<string, Array<(e: unknown) => void>>()
  const winL = new Map<string, Array<(e: unknown) => void>>()
  const documentElement = new FakeEl('html'); documentElement.setAttribute('data-skin', 'v6-white')
  const body = new FakeEl('body')
  const app = new FakeEl('div'); app.id = 'app'; app.className = 'v5-shell-active'
  const mounts = new FakeEl('div'); mounts.id = 'v5-workroom-mounts'
  const shellRoot = new FakeEl('div'); shellRoot.id = 'v5-shell-root'
  const topbarMount = new FakeEl('div'); topbarMount.id = 'v5-shell-topbar-mount'
  const railMount = new FakeEl('div'); railMount.id = 'v5-shell-rail-mount'
  const acctMount = new FakeEl('div'); acctMount.id = 'v5-shell-account-popover-mount'
  const notifyMount = new FakeEl('div'); notifyMount.id = 'v5-shell-notify-popover-mount'
  const confirmMount = new FakeEl('div'); confirmMount.id = 'v5-shell-confirm-popover-mount'
  const identityMount = new FakeEl('div'); identityMount.id = 'v5-shell-identity-dialog-mount'
  const mainViewport = new FakeEl('div'); mainViewport.id = 'v5-shell-main-viewport'
  const toastHost = new FakeEl('div'); toastHost.id = 'v5-shell-toast-host'
  mainViewport.appendChild(toastHost)
  shellRoot.append(topbarMount, railMount, mainViewport)

  const streamRoot = new FakeEl('div'); streamRoot.id = 'v5-stream-root'
  const sseMount = new FakeEl('div'); sseMount.id = 'v5-sse-whisper-mount'
  const streamMount = new FakeEl('div'); streamMount.id = 'v5-s2d-stream-mount'
  const layer2Mount = new FakeEl('div'); layer2Mount.id = 'v5-dock-layer2-mount'
  const composerMount = new FakeEl('div'); composerMount.id = 'v5-c3-composer-mount'
  const consoleMount = new FakeEl('div'); consoleMount.id = 'v5-a3-console-mount'
  streamRoot.append(sseMount, streamMount, layer2Mount, composerMount, consoleMount)
  mounts.append(shellRoot, streamRoot)
  app.appendChild(mounts)
  body.append(app, acctMount, notifyMount, confirmMount, identityMount)

  const doc = {
    documentElement, body,
    createElement: (t: string) => new FakeEl(t),
    createElementNS: (_: string, t: string) => new FakeEl(t),
    createDocumentFragment: () => new FakeEl('#fragment'),
    createTextNode: (t: string) => new FakeText(t),
    getElementById: (id: string) => (id === 'app' ? app : body.querySelector(`#${id}`)),
    querySelector: (sel: string) => body.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
    addEventListener: (t: string, fn: (e: unknown) => void) => { const a = docL.get(t) ?? []; a.push(fn); docL.set(t, a) },
    removeEventListener: (t: string, fn: (e: unknown) => void) => { docL.set(t, (docL.get(t) ?? []).filter((x) => x !== fn)) },
    dispatchEvent: (e: Record<string, unknown>) => { (docL.get(String(e.type)) ?? []).forEach((fn) => fn(e)); return true },
  }
  const storage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => { storageMap.set(k, String(v)) },
    removeItem: (k: string) => { storageMap.delete(k) },
    clear: () => storageMap.clear(),
  }
  const win = {
    innerWidth: 1440,
    innerHeight: 900,
    localStorage: storage,
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    addEventListener: (t: string, fn: (e: unknown) => void) => { const a = winL.get(t) ?? []; a.push(fn); winL.set(t, a) },
    removeEventListener: (t: string, fn: (e: unknown) => void) => { winL.set(t, (winL.get(t) ?? []).filter((x) => x !== fn)) },
    dispatchEvent: (e: Record<string, unknown>) => { (winL.get(String(e.type)) ?? []).forEach((fn) => fn(e)); return true },
  }
  return {
    doc, win, body, app, mounts, shellRoot, topbarMount, railMount, acctMount, notifyMount, confirmMount, identityMount,
    streamRoot, sseMount, streamMount, layer2Mount, composerMount, consoleMount, storage,
  }
}

function resetState() {
  state.layer = 'workroom'
  state.viewMode = 'workroom'
  state.definition = { id: 'generic-v1', displayName: '小书桌', canvasPolicy: { storefrontEnabled: false } }
  state.me = { authenticated: true, name: 'LOG Zhong', username: 'zhong', subject: 'usr_zhong', isGuest: false }
  state.projects = [
    { id: 'proj_main', title: '主助理', kind: 'main', status: 'active', fileCount: 0 },
    { id: 'space_a', title: '华东园区交付空间', kind: 'space', status: 'active', fileCount: 2, hasReadme: true },
    { id: 'space_b', title: '华南智算投标空间', kind: 'space', status: 'active', fileCount: 1, hasReadme: true },
  ]
  state.activeProjectId = 'proj_main'
  state.chatProjectId = 'proj_main'
  state.previewProjectId = 'proj_main'
  state.projectSwitchingId = null
  state.activeProject = state.projects[0]
  state.chatProject = state.projects[0]
  state.previewProject = state.projects[0]
  state.activeSpace = 'repo'
  state.activeFiles = []
  state.previewFiles = []
  state.previewArtifacts = []
  state.previewMasterDoc = null
  state.activeReadme = null
  state.events = []
  state.lastSeq = 0
  state.closeSse = null
  state.backgroundTasks = []
  state.crossProjectNotifications = []
  state.studioStatus = { state: 'idle', specialists: [] }
  state.pendingDecisions = []
  state.s2dProcessRowsById = {}
  state.s2dProcessRowOrder = []
  state.s2dTurnTracesById = {}
}

function makeMockEventSource() {
  const opened: string[] = []
  class MockEventSource {
    url: string
    onopen: (() => void) | null = null
    onerror: ((e: unknown) => void) | null = null
    closed = false
    constructor(url: string) {
      this.url = url
      opened.push(url)
    }
    addEventListener() {}
    close() { this.closed = true }
  }
  return { MockEventSource, opened }
}

describe('V6 Left-Sidebar Instant Responsiveness & Zero-Waterfall Switching', () => {
  beforeEach(() => resetState())
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('1. highlights clicked Space, updates topbar & segments, and renders inline loading state synchronously BEFORE network resolves', async () => {
    const env = createEnv()
    const { MockEventSource } = makeMockEventSource()
    vi.stubGlobal('EventSource', MockEventSource)
    vi.stubGlobal('window', env.win)

    const detailDeferred = deferred<ReturnType<typeof makeJsonResponse>>()
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url.endsWith('/projects/space_a')) return detailDeferred.promise
      if (url.endsWith('/master-doc')) return Promise.resolve(makeJsonResponse(200, { available: false }))
      if (url.endsWith('/readme')) return Promise.resolve(makeJsonResponse(404, { error: 'not_found' }))
      return Promise.resolve(makeJsonResponse(200, {}))
    }))

    const dock = createV5StreamDock({
      rootEl: env.streamRoot, sseMountEl: env.sseMount, streamMountEl: env.streamMount,
      layer2MountEl: env.layer2Mount, composerMountEl: env.composerMount, consoleMountEl: env.consoleMount,
      doc: env.doc, win: env.win, storageOverride: env.storage,
    })!

    let v6Ctrl: ReturnType<typeof createV6ShellController> | null = null
    const session = createProjectSession({
      v5Stream: dock,
      v5Integration: { sync: () => { v6Ctrl?.sync(); dock.syncFromState({ skipDrain: true }) } },
      cancelInlineProjectRename: vi.fn(),
      clearComposerQuote: vi.fn(),
      renderComposerAttachments: vi.fn(),
      showBanner: vi.fn(),
      enterWorkroomLayer: vi.fn(),
      setViewMode: vi.fn(),
      syncBrowserUrl: vi.fn(),
      renderWorkroomChrome: vi.fn(),
      renderComposerStagedBar: vi.fn(),
      renderTimeline: vi.fn(),
      refreshAccountAndProjectDrawers: vi.fn(),
      workspaceCanvas: { hasUnsavedChanges: () => false, setProjectContext: vi.fn(), isOpen: () => false },
    })

    v6Ctrl = createV6ShellController(
      {
        v5Shell: { sync: vi.fn(), renderPersonalSpaceInto: vi.fn() },
        v5Stream: dock,
        openProject: session.openProject,
        showToast: vi.fn(),
      },
      { doc: env.doc, win: env.win, autoFetchPendingDecisions: false, exposeGlobal: false },
    )
    v6Ctrl.mount()

    // Seed old conversation in 主助理 so we prove it NEVER stays frozen while switching to uncached Space A
    state.events = [
      { seq: 1, createdAt: '2026-12-31T08:00:00Z', actor: { role: 'customer' }, payload: { kind: 'text', body: '主助理旧消息' } },
    ]
    dock.syncFromState({ skipDrain: true })
    expect(env.streamMount.textContent).toContain('主助理旧消息')
    expect(env.doc.getElementById('v6-view-segments')?.hidden).toBe(true)

    // Click Space A while GET /projects/space_a is STILL PENDING!
    const spaceABtn = env.doc.querySelector('[data-space-project-id="space_a"]')!
    spaceABtn.click()

    // SYNCHRONOUSLY (before detailDeferred resolves!):
    expect(env.doc.querySelector('[data-space-project-id="space_a"]')?.classList.contains('is-active')).toBe(true)
    expect(env.doc.getElementById('v6-place-title')?.textContent).toBe('华东园区交付空间')
    expect(env.doc.getElementById('v6-view-segments')?.hidden).toBe(false)
    expect(env.doc.getElementById('v6-view-segments')?.classList.contains('hidden')).toBe(false)
    expect(env.streamMount.querySelector('[data-stream-loading="true"]')).not.toBeNull()
    expect(env.streamMount.textContent).not.toContain('主助理旧消息')

    // Resolve GET /projects/space_a -> loading placeholder clears and Space A messages appear
    detailDeferred.resolve(makeJsonResponse(200, {
      project: state.projects[1],
      files: [],
      annotations: [],
      events: [
        { seq: 1, createdAt: '2026-12-31T08:05:00Z', actor: { role: 'customer' }, payload: { kind: 'text', body: '华东园区首条消息' } },
      ],
      lastEventSeq: 1,
    }))
    await vi.waitFor(() => {
      expect(env.streamMount.querySelector('[data-stream-loading="true"]')).toBeNull()
      expect(env.streamMount.textContent).toContain('华东园区首条消息')
    })

    v6Ctrl.destroy()
    dock.destroy()
  })

  it('2. discards stale late responses on rapid click Space A -> Space B, caches snapshots for instant back-switch, and NEVER blocks openProject on slow masterDoc/readme', async () => {
    const env = createEnv()
    const { MockEventSource, opened } = makeMockEventSource()
    vi.stubGlobal('EventSource', MockEventSource)
    vi.stubGlobal('window', env.win)

    const defDetailA = deferred<ReturnType<typeof makeJsonResponse>>()
    const defDetailB = deferred<ReturnType<typeof makeJsonResponse>>()
    const defMasterB = deferred<ReturnType<typeof makeJsonResponse>>()
    const defReadmeB = deferred<ReturnType<typeof makeJsonResponse>>()
    const defRefreshB = deferred<ReturnType<typeof makeJsonResponse>>()
    let spaceBFetchCount = 0

    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url.endsWith('/projects/space_a')) return defDetailA.promise
      if (url.endsWith('/projects/space_b')) {
        spaceBFetchCount += 1
        return spaceBFetchCount === 1 ? defDetailB.promise : defRefreshB.promise
      }
      if (url.endsWith('/projects/space_b/master-doc')) return defMasterB.promise
      if (url.endsWith('/projects/space_b/readme')) return defReadmeB.promise
      if (url.endsWith('/master-doc')) return Promise.resolve(makeJsonResponse(200, { available: false }))
      if (url.endsWith('/readme')) return Promise.resolve(makeJsonResponse(404, { error: 'not_found' }))
      return Promise.resolve(makeJsonResponse(200, {}))
    }))

    const session = createProjectSession({
      v5Integration: { sync: vi.fn() },
      cancelInlineProjectRename: vi.fn(),
      clearComposerQuote: vi.fn(),
      renderComposerAttachments: vi.fn(),
      showBanner: vi.fn(),
      enterWorkroomLayer: vi.fn(),
      setViewMode: vi.fn(),
      syncBrowserUrl: vi.fn(),
      renderWorkroomChrome: vi.fn(),
      renderComposerStagedBar: vi.fn(),
      renderTimeline: vi.fn(),
      refreshAccountAndProjectDrawers: vi.fn(),
      workspaceCanvas: { hasUnsavedChanges: () => false, setProjectContext: vi.fn(), isOpen: () => false },
    })

    // Pre-hydrate proj_main into cache before rapid uncached clicks (proves rapid A -> B NEVER corrupts proj_main's cached snapshot!)
    await session.openProject('proj_main', {
      prefetched: {
        detail: {
          project: state.projects[0],
          files: [],
          annotations: [],
          events: [{ seq: 1, createdAt: '2026-12-31T08:00:00Z', actor: { role: 'customer' }, payload: { kind: 'text', body: '主助理缓存对话' } }],
          lastEventSeq: 1,
        },
        masterDoc: { available: false },
        readme: null,
      },
    })

    // Rapid click: start opening Space A (slow), then immediately open Space B (fast)!
    const openAPromise = session.openProject('space_a')
    const openBPromise = session.openProject('space_b')

    // Resolve ONLY Space B's getProjectDetail (while masterDoc & readme are STILL PENDING!)
    defDetailB.resolve(makeJsonResponse(200, {
      project: state.projects[2],
      files: [{ id: 'f_b', filename: '智算报价.xlsx', area: 'inputs' }],
      annotations: [],
      events: [{ seq: 1, createdAt: '2026-12-31T08:10:00Z', actor: { role: 'customer' }, payload: { kind: 'text', body: '空间B对话' } }],
      lastEventSeq: 1,
    }))

    // openProject('space_b') MUST resolve immediately WITHOUT blocking on slow masterDoc / readme!
    await expect(openBPromise).resolves.toBe(true)
    expect(state.activeProjectId).toBe('space_b')
    expect(state.events[0]?.payload?.body).toBe('空间B对话')

    // Now Space A resolves LATE -> MUST be cleanly discarded (zero snap-back to A!)
    defDetailA.resolve(makeJsonResponse(200, {
      project: state.projects[1],
      files: [],
      annotations: [],
      events: [{ seq: 1, createdAt: '2026-12-31T08:09:00Z', actor: { role: 'customer' }, payload: { kind: 'text', body: '过期空间A' } }],
      lastEventSeq: 1,
    }))
    await expect(openAPromise).resolves.toBe(false)
    expect(state.activeProjectId).toBe('space_b')
    expect(state.events[0]?.payload?.body).toBe('空间B对话')
    expect(opened[opened.length - 1]).toContain('/projects/space_b/')

    // Now Space B's slow masterDoc & readme finish lazily in background -> hydrated into state!
    defMasterB.resolve(makeJsonResponse(200, { available: true, docId: 'md_b', version: 'v1' }))
    defReadmeB.resolve(makeJsonResponse(200, { projectId: 'space_b', markdown: '# 华南智算', version: 'v0.1' }))
    await vi.waitFor(() => {
      expect(state.previewMasterDoc?.docId).toBe('md_b')
      expect(state.activeReadme?.markdown).toBe('# 华南智算')
    })

    // Switch to Space A (cache miss, let's resolve via fetch) then switch BACK to Space B -> instant cached render BEFORE defRefreshB resolves!
    const fastA = session.openProject('space_a')
    // defDetailA was already resolved, so re-opening A uses fresh promise; test returning to cached Space B directly:
    await fastA
    expect(state.activeProjectId).toBe('space_a')

    const backToB = session.openProject('space_b')
    // Space B resolves immediately from snapshot cache BEFORE defRefreshB resolves!
    await expect(backToB).resolves.toBe(true)
    expect(state.activeProjectId).toBe('space_b')
    expect(state.events[0]?.payload?.body).toBe('空间B对话')
    expect(spaceBFetchCount).toBe(2)

    // Silent background refresh brings a new event (seq 2) and merges cleanly!
    defRefreshB.resolve(makeJsonResponse(200, {
      project: state.projects[2],
      files: [{ id: 'f_b', filename: '智算报价.xlsx', area: 'inputs' }],
      annotations: [],
      events: [
        { seq: 1, createdAt: '2026-12-31T08:10:00Z', actor: { role: 'customer' }, payload: { kind: 'text', body: '空间B对话' } },
        { seq: 2, createdAt: '2026-12-31T08:12:00Z', actor: { role: 'agent' }, payload: { kind: 'text', body: '后台静默刷新新回复' } },
      ],
      lastEventSeq: 2,
    }))
    await vi.waitFor(() => {
      expect(state.events).toHaveLength(2)
      expect(state.events[1]?.payload?.body).toBe('后台静默刷新新回复')
    })

    // Switching back to proj_main MUST still have its cached conversation intact (NOT clobbered during rapid A->B switch!)
    await expect(session.openProject('proj_main')).resolves.toBe(true)
    expect(state.activeProjectId).toBe('proj_main')
    expect(state.events[0]?.payload?.body).toBe('主助理缓存对话')
  })

  it('3. skips ensureMainAssistant() when main project already exists in state.projects, and routes 小书桌 click to selectMain() when storefrontEnabled=false', async () => {
    const env = createEnv()
    const ensureMainFn = vi.fn()
    const openProject = vi.fn().mockResolvedValue(true)

    state.activeProjectId = 'space_a'
    state.chatProjectId = 'space_a'
    state.previewProjectId = 'space_a'
    state.activeProject = state.projects[1]
    state.previewProject = state.projects[1]

    const ctrl = createV6ShellController(
      { v5Shell: { sync: vi.fn() }, openProject, showToast: vi.fn() },
      { doc: env.doc, win: env.win, ensureMainFn, autoFetchPendingDecisions: false, exposeGlobal: false },
    )
    ctrl.mount()

    // Click 主助理 -> switches straight to existing proj_main without calling ensureMainFn!
    env.doc.getElementById('v6-nav-main-assistant')!.click()
    await Promise.resolve()
    expect(ensureMainFn).not.toHaveBeenCalled()
    expect(openProject).toHaveBeenCalledWith('proj_main')
    expect(env.doc.getElementById('v6-nav-main-assistant')?.classList.contains('is-active')).toBe(true)
    expect(env.doc.getElementById('v6-place-title')?.textContent).toBe('主助理')

    // Switch back to space_a, then click 小书桌 brand when storefrontEnabled === false -> cleanly routes to selectMain()!
    openProject.mockClear()
    env.doc.querySelector('[data-space-project-id="space_a"]')!.click()
    await Promise.resolve()
    expect(state.activeProjectId).toBe('space_a')

    env.doc.getElementById('v6-sidebar-brand')!.click()
    await Promise.resolve()
    expect(ensureMainFn).not.toHaveBeenCalled()
    expect(openProject).toHaveBeenLastCalledWith('proj_main')

    ctrl.destroy()
  })

  it('4. wires #v6-btn-new-chat (chat) vs #v6-btn-new-space (space), sets frame-1 aria-busy, passes prefetched into openProject (0 redundant GETs), and catches errors cleanly', async () => {
    const env = createEnv()
    const { MockEventSource } = makeMockEventSource()
    vi.stubGlobal('EventSource', MockEventSource)
    vi.stubGlobal('window', env.win)

    const fetchSpy = vi.fn(async () => makeJsonResponse(200, {}))
    vi.stubGlobal('fetch', fetchSpy)

    const createdDef = deferred<{ project: Record<string, unknown> }>()
    const createZeroFileProject = vi.fn((_payload?: Record<string, unknown>) => createdDef.promise)
    const showToast = vi.fn()

    const session = createProjectSession({
      v5Integration: { sync: vi.fn() },
      cancelInlineProjectRename: vi.fn(),
      clearComposerQuote: vi.fn(),
      renderComposerAttachments: vi.fn(),
      showBanner: vi.fn(),
      enterWorkroomLayer: vi.fn(),
      setViewMode: vi.fn(),
      syncBrowserUrl: vi.fn(),
      renderWorkroomChrome: vi.fn(),
      renderComposerStagedBar: vi.fn(),
      renderTimeline: vi.fn(),
      refreshAccountAndProjectDrawers: vi.fn(),
      workspaceCanvas: { hasUnsavedChanges: () => false, setProjectContext: vi.fn(), isOpen: () => false },
    })
    const openProjectSpy = vi.fn(session.openProject)

    const v5Shell = createV5ShellController(
      { openProject: openProjectSpy, showToast },
      {
        doc: env.doc, win: env.win, exposeGlobal: false,
        api: {
          createZeroFileProject,
          listEngineeringRepos: vi.fn().mockResolvedValue({ projects: [] }),
          listPersonalSpaceFiles: vi.fn().mockResolvedValue({ files: [] }),
        },
      },
    )
    v5Shell.mount()

    const ctrl = createV6ShellController(
      { v5Shell, openProject: openProjectSpy, showToast },
      { doc: env.doc, win: env.win, autoFetchPendingDecisions: false, exposeGlobal: false },
    )
    ctrl.mount()

    // Click 空间 + (#v6-btn-new-space) -> immediately sets aria-busy + .is-busy on frame 1!
    const newSpaceBtn = env.doc.getElementById('v6-btn-new-space')!
    newSpaceBtn.click()
    expect(newSpaceBtn.getAttribute('aria-busy')).toBe('true')
    expect(newSpaceBtn.classList.contains('is-busy')).toBe(true)
    expect(createZeroFileProject).toHaveBeenCalledWith(expect.objectContaining({ title: '未命名空间' }))
    expect(createZeroFileProject.mock.calls[0]?.[0]).not.toHaveProperty('kind', 'chat')

    // Resolve POST /api/projects -> passes prefetched into openProject -> ZERO redundant GET detail/master-doc/readme calls!
    createdDef.resolve({
      project: { id: 'space_new_1', title: '未命名空间', kind: 'space', status: 'open', hasReadme: true },
    })
    await vi.waitFor(() => {
      expect(openProjectSpy).toHaveBeenCalledWith(
        'space_new_1',
        expect.objectContaining({
          prefetched: expect.objectContaining({
            detail: expect.objectContaining({
              project: expect.objectContaining({ id: 'space_new_1' }),
              files: [],
              events: [],
            }),
            masterDoc: { available: false },
            readme: null,
          }),
        }),
      )
    })
    const fetchedUrls = fetchSpy.mock.calls.map((c: unknown[]) => String(c[0] || ''))
    expect(fetchedUrls.filter((u) => /\/projects\/space_new_1(?:$|\/(?:master-doc|readme))/.test(u))).toEqual([])
    expect(env.doc.getElementById('v6-btn-new-space')?.getAttribute('aria-busy')).toBeNull()
    expect(env.doc.getElementById('v6-btn-new-space')?.classList.contains('is-busy')).toBe(false)

    // Clicking #v6-btn-new-chat calls createZeroFileProject with kind='chat' and clean error toast on rejection
    createZeroFileProject.mockRejectedValueOnce(new Error('网络暂时不可用'))
    env.doc.getElementById('v6-btn-new-chat')!.click()
    await vi.waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(expect.stringContaining('网络暂时不可用'), 'warn', expect.any(Number))
    })
    expect(createZeroFileProject).toHaveBeenLastCalledWith(expect.objectContaining({ title: '新对话', kind: 'chat' }))
    expect(env.doc.getElementById('v6-btn-new-chat')?.getAttribute('aria-busy')).toBeNull()

    ctrl.destroy()
    v5Shell.destroy()
  })

  it('5. opens #v5-acct-popover anchored to sidebar footer on #v6-btn-profile click and preserves anchor across re-renders', () => {
    const env = createEnv()
    const v5Shell = createV5ShellController(
      { showToast: vi.fn() },
      { doc: env.doc, win: env.win, exposeGlobal: false },
    )
    v5Shell.mount()

    const ctrl = createV6ShellController(
      { v5Shell, showToast: vi.fn() },
      { doc: env.doc, win: env.win, autoFetchPendingDecisions: false, exposeGlobal: false },
    )
    ctrl.mount()

    const profileBtn = env.doc.getElementById('v6-btn-profile')!
    expect(profileBtn).not.toBeNull()
    profileBtn.click()

    const pop = env.doc.getElementById('v5-acct-popover')!
    expect(pop).not.toBeNull()
    expect(pop.classList.contains('is-v6-sidebar-anchored')).toBe(true)

    // Simulate async re-render of account popover (e.g. WeChat/IM status refresh) -> anchor class MUST persist!
    renderAccountPopoverInto(env.acctMount, { doc: env.doc })
    expect(env.doc.getElementById('v5-acct-popover')?.classList.contains('is-v6-sidebar-anchored')).toBe(true)

    // Second click closes popover cleanly
    profileBtn.click()
    expect(env.doc.getElementById('v5-acct-popover')).toBeNull()

    ctrl.destroy()
    v5Shell.destroy()
  })

  it('6. enforces all hard V6 repo guardrails (<=320L v6-shell JS, 0 unsafe sinks, styles.css tail, semantic CSS)', () => {
    const v6Dir = path.join(WEB_DIR, 'features/v6-shell')
    for (const file of readdirSync(v6Dir).filter((f) => f.endsWith('.js'))) {
      const src = readFileSync(path.join(v6Dir, file), 'utf8')
      expect(src.split('\n').length, `v6-shell/${file} <= 320L`).toBeLessThanOrEqual(320)
      expect(src).not.toMatch(/\.(?:innerHTML|outerHTML)\s*=|insertAdjacentHTML|window\.(?:confirm|alert|prompt)\b/)
    }

    const stylesManifest = readFileSync(path.join(WEB_DIR, 'styles.css'), 'utf8').trimEnd().split(/\r?\n/)
    expect(stylesManifest.at(-1)).toBe("@import './styles/viewers/ops-canvas/miniprogram-ops.css';")

    for (const rel of [
      'styles/features/v5-shell/v6-shell.css',
      'styles/features/v5-stream/d230-stream-tools.css',
    ]) {
      const css = readFileSync(path.join(WEB_DIR, rel), 'utf8')
      expect(css.split('\n').length).toBeLessThanOrEqual(800)
      expect(css.endsWith('\n')).toBe(true)
      expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
      expect(css).not.toMatch(/\brgba?\s*\(/i)
      expect(css.toLowerCase()).not.toContain('backdrop-filter')
      expect(css).not.toContain('::-webkit-scrollbar')
    }
  })
})
