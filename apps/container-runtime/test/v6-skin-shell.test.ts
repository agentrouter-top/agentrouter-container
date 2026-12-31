import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
// @ts-expect-error Untyped browser ESM module
import { createV5Integration } from '../web/features/v5-integration.js'
// @ts-expect-error Untyped browser ESM module
import { createV6ShellController, registerSpaceRenderer, unregisterSpaceRenderer } from '../web/features/v6-shell/index.js'
// @ts-expect-error Untyped browser ESM module
import { resolveV6BrandTitle } from '../web/features/v6-shell/icons.js'
// @ts-expect-error Untyped browser ESM module
import { V6_DRAWER_PIN_STORAGE_KEY } from '../web/features/v6-shell/preview-drawer.js'
// @ts-expect-error Untyped browser ESM module
import { state } from '../web/modules/state.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '../web')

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
  remove(...ts: string[]) { ts.forEach((x) => this.set.delete(x)) }
  toggle(t: string, f?: boolean) { const n = f !== undefined ? Boolean(f) : !this.set.has(t); if (n) this.set.add(t); else this.set.delete(t); return n }
  contains(t: string) { return this.set.has(t) }
  toString() { return [...this.set].join(' ') }
}

class FakeEl {
  nodeType = 1
  tagName: string
  id = ''; type = ''; value = ''; placeholder = ''; title = ''; name = ''; href = ''; autocomplete = ''
  hidden = false; disabled = false; multiple = false; checked = false; focused = false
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
  get className() { return this.classList.toString() }
  set className(v: string) { this.classList.sync(v) }
  get textContent(): string { return this.children.map((c) => c.textContent).join('') }
  set textContent(v: string) { this.children = []; if (v != null && v !== '') this.appendChild(new FakeText(String(v))) }
  private detach(n: FakeEl | FakeText) {
    if (n.parentNode) { const i = n.parentNode.children.indexOf(n); if (i >= 0) n.parentNode.children.splice(i, 1) }
  }
  appendChild<T extends FakeEl | FakeText>(n: T): T {
    if (n instanceof FakeEl && n.tagName === '#FRAGMENT') {
      const kids = [...n.children]
      for (const k of kids) this.appendChild(k)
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
  append(...ns: Array<FakeEl | FakeText | string>) { ns.forEach((n) => this.appendChild(typeof n === 'string' ? new FakeText(n) : n)) }
  replaceChildren(...ns: Array<FakeEl | FakeText | string>) { this.children.forEach((c) => { c.parentNode = null }); this.children = []; this.append(...ns) }
  remove() { this.detach(this); this.parentNode = null }
  setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); if (k === 'id') this.id = String(v); if (k === 'class') this.className = String(v) }
  getAttribute(k: string) { return this.attrs.get(k) ?? null }
  removeAttribute(k: string) { this.attrs.delete(k) }
  addEventListener(t: string, fn: (e: unknown) => void) { const a = this.listeners.get(t) ?? []; a.push(fn); this.listeners.set(t, a) }
  removeEventListener(t: string, fn: (e: unknown) => void) { this.listeners.set(t, (this.listeners.get(t) ?? []).filter((x) => x !== fn)) }
  dispatchEvent(e: Record<string, unknown>) {
    const p = { target: this, currentTarget: this, preventDefault: () => {}, stopPropagation: () => {}, ...e }
    ;[...(this.listeners.get(String(e.type || '')) ?? [])].forEach((fn) => fn(p)); return true
  }
  click() { if (!this.disabled) this.dispatchEvent({ type: 'click' }) }
  focus() { this.focused = true }
  matches(sel: string): boolean {
    if (sel.startsWith('#')) return this.id === sel.slice(1)
    if (sel.startsWith('.')) return this.classList.contains(sel.slice(1))
    return this.tagName.toLowerCase() === sel.toLowerCase()
  }
  querySelectorAll(sel: string): FakeEl[] {
    const out: FakeEl[] = []
    const walk = (n: FakeEl) => { for (const c of n.children) if (c instanceof FakeEl) { if (c.matches(sel)) out.push(c); walk(c) } }
    walk(this); return out
  }
  querySelector(sel: string): FakeEl | null { return this.querySelectorAll(sel)[0] ?? null }
}

function createV6Env(initialWidth = 1440) {
  let width = initialWidth
  const storageMap = new Map<string, string>()
  const docL = new Map<string, Array<(e: unknown) => void>>()
  const winL = new Map<string, Array<(e: unknown) => void>>()
  const mqL = new Set<() => void>()

  const documentElement = new FakeEl('html')
  documentElement.setAttribute('data-skin', 'v6-white')
  const body = new FakeEl('body')

  const app = new FakeEl('div'); app.id = 'app'; app.className = 'v5-shell-active'
  const mounts = new FakeEl('div'); mounts.id = 'v5-workroom-mounts'
  const shellRoot = new FakeEl('div'); shellRoot.id = 'v5-shell-root'
  const topbarMount = new FakeEl('div'); topbarMount.id = 'v5-shell-topbar-mount'
  const mainViewport = new FakeEl('div'); mainViewport.id = 'v5-shell-main-viewport'
  const viewportHost = new FakeEl('div'); viewportHost.id = 'v5-shell-viewport-host'
  viewportHost.dataset.v5ViewportMode = 'yield'; viewportHost.classList.add('is-yielded')
  const toastHost = new FakeEl('div'); toastHost.id = 'v5-shell-toast-host'
  mainViewport.append(viewportHost, toastHost)
  shellRoot.append(topbarMount, mainViewport)

  const canvasRoot = new FakeEl('div'); canvasRoot.id = 'v5-canvas-root'; canvasRoot.className = 'hidden'
  const swarmRoot = new FakeEl('div'); swarmRoot.id = 'v5-swarm-root'; swarmRoot.className = 'hidden'
  const streamRoot = new FakeEl('div'); streamRoot.id = 'v5-stream-root'
  const input = new FakeEl('textarea'); input.id = 'v5-c3-input'
  streamRoot.appendChild(input)
  const mobileSlot = new FakeEl('div'); mobileSlot.id = 'v6-mobile-mount'; mobileSlot.className = 'v6-mobile-mount hidden'
  mounts.append(shellRoot, canvasRoot, swarmRoot, streamRoot, mobileSlot)
  app.appendChild(mounts)
  body.appendChild(app)

  const doc = {
    documentElement,
    body,
    createElement: (t: string) => new FakeEl(t),
    createElementNS: (_: string, t: string) => new FakeEl(t),
    createDocumentFragment: () => new FakeEl('#fragment'),
    createTextNode: (t: string) => new FakeText(t),
    getElementById: (id: string) => (id === 'app' ? app : body.querySelector(`#${id}`)),
    addEventListener: (t: string, fn: (e: unknown) => void) => { const a = docL.get(t) ?? []; a.push(fn); docL.set(t, a) },
    removeEventListener: (t: string, fn: (e: unknown) => void) => { docL.set(t, (docL.get(t) ?? []).filter((x) => x !== fn)) },
    dispatchEvent: (e: Record<string, unknown>) => { (docL.get(String(e.type)) ?? []).forEach((fn) => fn(e)); return true },
  }
  const localStorage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => { storageMap.set(k, String(v)) },
    clear: () => storageMap.clear(),
  }
  const win: Record<string, unknown> & {
    innerWidth: number
    innerHeight: number
    localStorage: typeof localStorage
    dispatchEvent: (e: Record<string, unknown>) => boolean
  } = {
    get innerWidth() { return width },
    innerHeight: 900,
    localStorage,
    visualViewport: { height: 900, addEventListener: vi.fn(), removeEventListener: vi.fn() },
    navigator: { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } },
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    matchMedia: () => ({
      get matches() { return width <= 767 },
      addEventListener: (_: string, fn: () => void) => mqL.add(fn),
      removeEventListener: (_: string, fn: () => void) => mqL.delete(fn),
    }),
    addEventListener: (t: string, fn: (e: unknown) => void) => { const a = winL.get(t) ?? []; a.push(fn); winL.set(t, a) },
    removeEventListener: (t: string, fn: (e: unknown) => void) => { winL.set(t, (winL.get(t) ?? []).filter((x) => x !== fn)) },
    dispatchEvent: (e: Record<string, unknown>) => { (winL.get(String(e.type)) ?? []).forEach((fn) => fn(e)); return true },
  }
  const setViewportWidth = (w: number) => { width = w; mqL.forEach((f) => f()); win.dispatchEvent({ type: 'resize' }) }
  return { doc, win, app, mounts, canvasRoot, streamRoot, mobileSlot, localStorage, setViewportWidth }
}

function resetState() {
  state.layer = 'workroom'
  state.definition = { id: 'generic-v1', displayName: '小书桌', canvasPolicy: { storefrontEnabled: true } }
  state.me = { authenticated: true, name: '林总', username: 'lin', subject: 'usr_lin', isGuest: false }
  state.activeProjectId = 'proj_1'
  state.previewProjectId = 'proj_1'
  state.activeSpace = 'repo'
  state.activeLeftTab = 'doc'
  state.activePreviewFile = null
  state.activeReadme = { projectId: 'proj_1', version: 'v2.4' }
  state.studioStatus = { state: 'idle', specialists: [] }
  state.backgroundTasks = []
  state.crossProjectNotifications = []
  state.previewUpdatedProjectIds = {}
  state.events = []
  state.projects = [
    { id: 'proj_1', title: '华东园区交付空间', status: 'active', fileCount: 3, hasReadme: true, updatedAt: new Date().toISOString() },
    { id: 'proj_2', title: '快速核对报价', status: 'active', fileCount: 0, hasReadme: false, intakeData: { entry: 'zero_file' } },
  ]
  state.activeProject = state.projects[0]
  state.activeFiles = [
    { id: 'f_v2', filename: '技术方案_v2.md', area: 'deliverables', bytes: 18400, updatedAt: new Date().toISOString(), latestDeliverable: true },
    { id: 'f_v1', filename: '技术方案_v1.md', area: 'deliverables', bytes: 15200, updatedAt: new Date(Date.now() - 3600_000).toISOString(), supersededBy: 'f_v2' },
    { id: 'f_src', filename: '客户需求清单.pdf', area: 'inputs', bytes: 42000, updatedAt: new Date().toISOString() },
  ]
  state.previewFiles = [...state.activeFiles]
  state.previewArtifacts = [
    { artifactId: 'art_1', fileId: 'f_v2', filename: '技术方案_v2.md', lifecycleBucket: 'official_deliverable', status: 'ready' },
    { artifactId: 'art_0', fileId: 'f_v1', filename: '技术方案_v1.md', lifecycleBucket: 'superseded_draft', status: 'archived', supersededBy: 'art_1' },
  ]
}

describe('AgentRouter V6 Skin Decoupling, Chat-First Shell, Living Space & On-Demand Drawer', () => {
  beforeEach(() => resetState())
  afterEach(() => unregisterSpaceRenderer('custom_test_space'))

  it('enforces hard Base-vs-Skin separation, pure-white tokens, zero unsafe DOM/CSS, and <320L modular JS files', () => {
    const html = readFileSync(path.join(WEB_DIR, 'index.html'), 'utf8')
    expect(html).toContain('data-skin="v6-white"')
    expect(html).toContain('id="v6-mobile-mount"')
    expect(html).not.toContain('委托记录')
    expect(html).not.toContain('老客户快捷上传')
    expect(html).not.toContain('服务交付工作室')

    const skinCss = readFileSync(path.join(WEB_DIR, 'styles/skins/agentrouter-v6-white.css'), 'utf8')
    expect(skinCss).toContain('html[data-skin="v6-white"]')
    expect(skinCss).toContain('--ar-bg-canvas: #FFFFFF;')
    expect(skinCss).toContain('--ar-bg-sidebar: #F5F6F7;')
    expect(skinCss).toContain('--ar-ink-primary: #18191C;')
    expect(skinCss).toContain('--ar-accent: #2563EB;')
    expect(skinCss).toContain('--ar-live: #07C160;')
    expect(skinCss).not.toContain('#F6F5F9')
    expect(skinCss).not.toContain('#5B4D96')
    expect(skinCss.toLowerCase()).not.toContain('backdrop-filter')

    for (const rel of ['styles/features/v5-shell/v6-shell.css', 'styles/features/v5-shell/v6-shell-surfaces.css']) {
      const css = readFileSync(path.join(WEB_DIR, rel), 'utf8')
      expect(css.split('\n').length, `${rel} <= 800L`).toBeLessThanOrEqual(800)
      expect(css, `${rel} uses semantic skin tokens (0 raw hex colors)`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
      expect(css, `${rel} has 0 raw rgba() literals`).not.toMatch(/\brgba?\s*\(/i)
      expect(css.toLowerCase(), `${rel} has 0 backdrop-filter`).not.toContain('backdrop-filter')
      expect(css, `${rel} has 0 scrollbar slivers`).not.toContain('::-webkit-scrollbar')
    }

    const v6Dir = path.join(WEB_DIR, 'features/v6-shell')
    const jsFiles = readdirSync(v6Dir).filter((f) => f.endsWith('.js'))
    expect(jsFiles.length).toBeGreaterThanOrEqual(10)
    for (const file of jsFiles) {
      const src = readFileSync(path.join(v6Dir, file), 'utf8')
      expect(src.split('\n').length, `v6-shell/${file} <= 320L`).toBeLessThanOrEqual(320)
      expect(src).not.toMatch(/\.(?:innerHTML|outerHTML)\s*=|insertAdjacentHTML|window\.(?:confirm|alert|prompt)\b/)
    }
  })

  it('activates Chat-First V6 shell with Right Drawer CLOSED by default and dynamic brand resolution', () => {
    const { doc, win, app, mounts, canvasRoot, streamRoot } = createV6Env(1440)
    const openRigidA4Doc = vi.fn()
    const openBrief = vi.fn()
    const startZeroFileProject = vi.fn().mockResolvedValue(undefined)
    const openAccountPopover = vi.fn()

    const integration = createV5Integration(
      {
        v5Shell: { sync: vi.fn(), startZeroFileProject, openAccountPopover, renderPersonalSpaceInto: vi.fn() },
        workspaceCanvas: { getV5Canvas: () => ({ openRigidA4Doc, openBrief, openFile: vi.fn(), openVersions: vi.fn(), getState: () => ({}) }) },
        v5Stream: { syncFromState: vi.fn(), handleComposerSubmit: vi.fn() },
        v5Extras: { sync: vi.fn(), getActiveOverlay: () => null, openPreferences: vi.fn() },
      },
      { doc, win },
    )
    integration.mount()

    expect(app.classList.contains('v6-shell-active')).toBe(true)
    expect(mounts.classList.contains('v6-mode')).toBe(true)
    expect(streamRoot.classList.contains('hidden')).toBe(false)
    expect(canvasRoot.classList.contains('hidden')).toBe(true)
    expect(integration.getModuleHandles().v6Shell.isDrawerOpen()).toBe(false)
    expect(openRigidA4Doc).not.toHaveBeenCalled()
    expect(openBrief).not.toHaveBeenCalled()

    expect(doc.getElementById('v6-sidebar-brand')?.textContent).toContain('小书桌')
    expect(resolveV6BrandTitle(null)).toBe('AgentRouter')
    expect(resolveV6BrandTitle({ displayName: '小工坊' })).toBe('小工坊')
    expect(resolveV6BrandTitle({ displayName: '服务交付工作室' })).toBe('AgentRouter')

    doc.getElementById('v6-btn-new-chat')?.click()
    expect(startZeroFileProject).toHaveBeenCalledWith('新对话')

    doc.getElementById('v6-btn-profile')?.click()
    expect(openAccountPopover).toHaveBeenCalledTimes(1)

    doc.getElementById('v6-btn-toggle-sidebar')?.click()
    expect(mounts.classList.contains('is-sidebar-collapsed')).toBe(true)

    integration.destroy()
  })

  it('slides open Right Drawer on ar:open-preview-drawer, persists pin, and switches read/compare & archive tabs', () => {
    const { doc, win, mounts, localStorage } = createV6Env(1440)
    const openFile = vi.fn()
    const openVersions = vi.fn()
    const openDeliverableDiff = vi.fn()

    const ctrl = createV6ShellController(
      {
        v5Shell: { sync: vi.fn(), renderPersonalSpaceInto: vi.fn() },
        workspaceCanvas: { openDeliverableDiff, getV5Canvas: () => ({ openFile, openVersions, openRigidA4Doc: vi.fn(), getState: () => ({}) }) },
        v5Stream: { syncFromState: vi.fn() },
      },
      { doc, win },
    )
    ctrl.mount()

    expect(ctrl.isDrawerOpen()).toBe(false)
    expect(doc.getElementById('v6-doc-drawer')?.classList.contains('hidden')).toBe(true)

    win.dispatchEvent({
      type: 'ar:open-preview-drawer',
      detail: { projectId: 'proj_1', fileId: 'f_v2', filename: '技术方案_v2.md', mode: 'diff' },
    })
    expect(ctrl.isDrawerOpen()).toBe(true)
    expect(mounts.classList.contains('is-drawer-open')).toBe(true)
    expect(openDeliverableDiff).not.toHaveBeenCalled()
    expect(doc.body.querySelector('.v5-dd-overlay')).toBeNull()
    expect(doc.getElementById('v6-drawer-compare-pane')?.classList.contains('hidden')).toBe(false)

    doc.getElementById('v6-drawer-mode-read')?.click()
    expect(openFile).toHaveBeenCalled()

    doc.getElementById('v6-drawer-tab-history')?.click()
    expect(doc.getElementById('v6-drawer-archive-pane')?.classList.contains('hidden')).toBe(false)
    expect(doc.getElementById('v6-drawer-archive-pane')?.textContent).toContain('技术方案_v1.md')

    doc.getElementById('v6-drawer-pin')?.click()
    expect(ctrl.isDrawerPinned()).toBe(true)
    expect(localStorage.getItem(V6_DRAWER_PIN_STORAGE_KEY)).toBe('1')
    doc.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault: vi.fn() })
    expect(ctrl.isDrawerOpen()).toBe(true)

    ctrl.togglePin(false)
    expect(localStorage.getItem(V6_DRAWER_PIN_STORAGE_KEY)).toBe('0')
    doc.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault: vi.fn() })
    expect(ctrl.isDrawerOpen()).toBe(false)

    ctrl.destroy()
  })

  it('renders Living Space View with real metrics, collapsible archive, docked chat input, custom space renderer, and Phase 2 小工坊 DevOps panel', async () => {
    const { doc, win } = createV6Env(1440)
    const handleComposerSubmit = vi.fn().mockResolvedValue(undefined)
    state.backgroundTasks = [{ name: '核对清单', state: 'running', summary: '扫描 3 份文件' }]

    const ctrl = createV6ShellController(
      {
        v5Shell: { sync: vi.fn(), renderPersonalSpaceInto: vi.fn() },
        workspaceCanvas: { getV5Canvas: () => ({ openFile: vi.fn(), openVersions: vi.fn(), openRigidA4Doc: vi.fn() }) },
        v5Stream: { syncFromState: vi.fn(), handleComposerSubmit },
      },
      {
        doc,
        win,
        devopsFetchFn: vi.fn().mockResolvedValue({
          ok: true,
          json: async () => ({
            targets: [
              { id: 't1', kind: 'web_preview', label: 'Web 预览', status: 'running', previewUrl: 'https://preview.example.com' },
            ],
            previewUrl: 'https://preview.example.com',
          }),
        }),
      },
    )
    ctrl.mount()

    expect(doc.getElementById('v6-btn-tasks')).toBeNull()
    expect(doc.getElementById('v6-btn-files-drawer')).toBeNull()
    expect(doc.getElementById('v6-btn-pending-bell')).not.toBeNull()
    expect(doc.getElementById('v6-place-title')?.textContent).toBe('华东园区交付空间')

    doc.getElementById('v6-seg-space')?.click()
    expect(ctrl.getActiveView()).toBe('space')
    expect(doc.getElementById('v6-space-title')?.textContent).toBe('华东园区交付空间')
    expect(doc.getElementById('v6-space-metrics')?.textContent).toContain('当前主稿')
    expect(doc.getElementById('v6-space-primary-draft')?.textContent).toContain('技术方案_v2.md')

    expect(doc.getElementById('v6-space-archive-list')).toBeNull()
    doc.getElementById('v6-space-archive-toggle')?.click()
    expect(doc.getElementById('v6-space-archive-list')?.textContent).toContain('技术方案_v1.md')

    const dockInput = doc.getElementById('v6-space-dock-input')!
    dockInput.value = '把第三章预算表改成 2026 口径'
    dockInput.dispatchEvent({ type: 'input' })
    doc.getElementById('v6-space-dock-send')?.click()
    await Promise.resolve()
    expect(handleComposerSubmit).toHaveBeenCalledWith('把第三章预算表改成 2026 口径')
    expect(ctrl.getActiveView()).toBe('chat')

    registerSpaceRenderer('custom_test_space', ({ doc: d }: { doc: typeof doc }) => {
      const el = d.createElement('div')
      el.id = 'custom-space-plugin-node'
      el.textContent = 'Custom Plugin Ready'
      return [el]
    })
    state.definition = { id: 'custom-v1', displayName: '自定义工坊', metadata: { spaceRendererKind: 'custom_test_space' } }
    ctrl.setActiveView('space')
    expect(doc.getElementById('custom-space-plugin-node')?.textContent).toBe('Custom Plugin Ready')

    // Phase 2 miniprogram-devops-v1 (小工坊) embeds live DevOps targets inside `空间`
    const prevGlobalDoc = (globalThis as Record<string, unknown>).document
    ;(globalThis as Record<string, unknown>).document = doc
    try {
      state.definition = { id: 'miniprogram-devops-v1', displayName: '小工坊', metadata: { recipeFamily: 'miniprogram_devops' } }
      ctrl.sync()
      await new Promise((r) => setTimeout(r, 25))
      const devopsHost = doc.getElementById('v6-space-devops-host')
      expect(devopsHost).not.toBeNull()
      expect(devopsHost?.querySelector('#mp-devops-targets-panel')).not.toBeNull()
    } finally {
      if (prevGlobalDoc === undefined) delete (globalThis as Record<string, unknown>).document
      else (globalThis as Record<string, unknown>).document = prevGlobalDoc
    }

    ctrl.destroy()
  })

  it('exposes Track 4 mobile mount point & mounts v6Mobile cleanly on <768px without interfering on desktop >=768px', () => {
    const { doc, win, app, mobileSlot, setViewportWidth } = createV6Env(1440)
    const integration = createV5Integration(
      {
        v5Shell: { sync: vi.fn(), renderPersonalSpaceInto: vi.fn() },
        workspaceCanvas: { getV5Canvas: () => ({ openFile: vi.fn(), openVersions: vi.fn(), openRigidA4Doc: vi.fn() }) },
        v5Stream: { syncFromState: vi.fn() },
        v5Extras: { sync: vi.fn(), getActiveOverlay: () => null },
      },
      { doc, win },
    )
    integration.mount()

    expect(win.__v6MobileMountPoint).toBe(mobileSlot)
    expect(win.__v6MobileBridge).toBeTruthy()
    const handles = integration.getModuleHandles()
    expect(handles.v6Mobile).toBeTruthy()

    expect(handles.v6Mobile.isActive()).toBe(false)
    expect(app.classList.contains('v6m-active')).toBe(false)

    setViewportWidth(390)
    expect(handles.v6Mobile.isActive()).toBe(true)
    expect(app.classList.contains('v6m-active')).toBe(true)

    setViewportWidth(1440)
    expect(handles.v6Mobile.isActive()).toBe(false)
    expect(app.classList.contains('v6m-active')).toBe(false)

    integration.destroy()
  })
})
