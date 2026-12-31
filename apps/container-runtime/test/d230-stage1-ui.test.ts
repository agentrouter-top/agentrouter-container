import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
// @ts-expect-error Untyped browser ESM module
import { createV5Integration } from '../web/features/v5-integration.js'
// @ts-expect-error Untyped browser ESM module
import { createS2dStream } from '../web/features/v5-stream/s2d-stream.js'
// @ts-expect-error Untyped browser ESM module
import { createV6MobileShell, MOBILE_BREAKPOINT_PX } from '../web/features/v6-mobile/index.js'
// @ts-expect-error Untyped browser ESM module
import { createV6ShellController } from '../web/features/v6-shell/index.js'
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
  id = ''; type = ''; value = ''; placeholder = ''; title = ''; name = ''; href = ''; autocomplete = ''; accept = ''
  hidden = false; disabled = false; multiple = false; checked = false; focused = false
  selectionStart = 0; selectionEnd = 0; selectionDirection = 'none'
  scrollTop = 0; scrollHeight = 200; clientHeight = 200; offsetHeight = 20
  files: Array<Record<string, unknown>> = []
  lastSelectionRange: [number, number, string] | null = null
  style: Record<string, unknown> & { setProperty: (k: string, v: string) => void } = {
    setProperty(k: string, v: string) { (this as Record<string, unknown>)[k] = v },
  }
  dataset: Record<string, string> = {}
  attrs = new Map<string, string>()
  children: Array<FakeEl | FakeText> = []
  parentNode: FakeEl | null = null
  listeners = new Map<string, Array<(e: unknown) => void>>()
  classList = new FakeClassList()
  ownerDoc: { activeElement: FakeEl | null } | null = null
  constructor(tag: string, ownerDoc: { activeElement: FakeEl | null } | null = null) {
    this.tagName = tag.toUpperCase()
    this.ownerDoc = ownerDoc
  }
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
  replaceChildren(...ns: Array<FakeEl | FakeText | string>) { this.children.forEach((c) => { c.parentNode = null }); this.children = []; this.append(...ns) }
  remove() { this.detach(this); this.parentNode = null }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v))
    if (k === 'id') this.id = String(v)
    if (k === 'class') this.className = String(v)
    if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
      this.dataset[camel] = String(v)
    }
  }
  getAttribute(k: string) { return this.attrs.get(k) ?? null }
  removeAttribute(k: string) { this.attrs.delete(k) }
  addEventListener(t: string, fn: (e: unknown) => void) { const a = this.listeners.get(t) ?? []; a.push(fn); this.listeners.set(t, a) }
  removeEventListener(t: string, fn: (e: unknown) => void) { this.listeners.set(t, (this.listeners.get(t) ?? []).filter((x) => x !== fn)) }
  dispatchEvent(e: Record<string, unknown>) {
    let defaultPrevented = false
    const p = {
      target: this, currentTarget: this,
      get defaultPrevented() { return defaultPrevented },
      preventDefault: () => { defaultPrevented = true },
      stopPropagation: () => {},
      ...e,
    }
    ;[...(this.listeners.get(String(e.type || '')) ?? [])].forEach((fn) => fn(p))
    return !defaultPrevented
  }
  click(extra: Record<string, unknown> = {}) { if (!this.disabled) this.dispatchEvent({ type: 'click', detail: 1, ...extra }) }
  focus() { this.focused = true; if (this.ownerDoc) this.ownerDoc.activeElement = this }
  setSelectionRange(start: number, end: number, dir = 'none') {
    this.selectionStart = start; this.selectionEnd = end; this.selectionDirection = dir
    this.lastSelectionRange = [start, end, dir]
  }
  scrollIntoView() {}
  matches(sel: string): boolean {
    if (sel.startsWith('#')) return this.id === sel.slice(1)
    if (sel.startsWith('.')) return this.classList.contains(sel.slice(1))
    const m = sel.match(/^\[([a-z0-9-]+)="([^"]*)"\]$/i)
    if (m) {
      const a = m[1]!
      if (a.startsWith('data-')) {
        const camel = a.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
        return this.dataset[camel] === m[2] || this.attrs.get(a) === m[2]
      }
      return this.attrs.get(a) === m[2]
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

function createStageEnv(initialWidth = 1440) {
  let width = initialWidth
  const storageMap = new Map<string, string>()
  const docL = new Map<string, Array<(e: unknown) => void>>()
  const winL = new Map<string, Array<(e: unknown) => void>>()
  const mqL = new Set<() => void>()

  const docState: { activeElement: FakeEl | null } = { activeElement: null }
  const documentElement = new FakeEl('html', docState)
  documentElement.setAttribute('data-skin', 'v6-white')
  const body = new FakeEl('body', docState)
  const app = new FakeEl('div', docState); app.id = 'app'; app.className = 'v5-shell-active'
  const mounts = new FakeEl('div', docState); mounts.id = 'v5-workroom-mounts'
  const shellRoot = new FakeEl('div', docState); shellRoot.id = 'v5-shell-root'
  const mainViewport = new FakeEl('div', docState); mainViewport.id = 'v5-shell-main-viewport'
  const viewportHost = new FakeEl('div', docState); viewportHost.id = 'v5-shell-viewport-host'
  viewportHost.dataset.v5ViewportMode = 'yield'; viewportHost.classList.add('is-yielded')
  const toastHost = new FakeEl('div', docState); toastHost.id = 'v5-shell-toast-host'
  mainViewport.append(viewportHost, toastHost)
  shellRoot.append(mainViewport)

  const canvasRoot = new FakeEl('div', docState); canvasRoot.id = 'v5-canvas-root'; canvasRoot.className = 'hidden'
  const swarmRoot = new FakeEl('div', docState); swarmRoot.id = 'v5-swarm-root'; swarmRoot.className = 'hidden'
  const streamRoot = new FakeEl('div', docState); streamRoot.id = 'v5-stream-root'
  const streamMount = new FakeEl('div', docState); streamMount.id = 'v5-s2d-stream-mount'
  const composerInput = new FakeEl('textarea', docState); composerInput.id = 'v5-c3-input'
  streamRoot.append(streamMount, composerInput)
  const mobileSlot = new FakeEl('div', docState); mobileSlot.id = 'v6-mobile-mount'; mobileSlot.className = 'v6-mobile-mount hidden'
  const hud = new FakeEl('div', docState); hud.id = 'voice-hud'
  mounts.append(shellRoot, canvasRoot, swarmRoot, streamRoot, mobileSlot)
  app.appendChild(mounts)
  body.append(app, hud)

  const doc = {
    documentElement,
    body,
    get activeElement() { return docState.activeElement },
    set activeElement(el: FakeEl | null) { docState.activeElement = el },
    createElement: (t: string) => new FakeEl(t, docState),
    createElementNS: (_: string, t: string) => new FakeEl(t, docState),
    createDocumentFragment: () => new FakeEl('#fragment', docState),
    createTextNode: (t: string) => new FakeText(t),
    getElementById: (id: string) => (id === 'app' ? app : id === 'voice-hud' ? hud : body.querySelector(`#${id}`)),
    addEventListener: (t: string, fn: (e: unknown) => void) => { const a = docL.get(t) ?? []; a.push(fn); docL.set(t, a) },
    removeEventListener: (t: string, fn: (e: unknown) => void) => { docL.set(t, (docL.get(t) ?? []).filter((x) => x !== fn)) },
    dispatchEvent: (e: Record<string, unknown>) => {
      let defaultPrevented = false
      const payload = {
        get defaultPrevented() { return defaultPrevented },
        preventDefault: () => { defaultPrevented = true },
        ...e,
      }
      ;(docL.get(String(e.type)) ?? []).forEach((fn) => fn(payload))
      return !defaultPrevented
    },
  }
  const localStorage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => { storageMap.set(k, String(v)) },
    clear: () => storageMap.clear(),
  }
  const win = {
    get innerWidth() { return width },
    innerHeight: 900,
    localStorage,
    visualViewport: { height: 900, addEventListener: vi.fn(), removeEventListener: vi.fn() },
    navigator: { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } },
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    matchMedia: () => ({
      get matches() { return width <= MOBILE_BREAKPOINT_PX },
      addEventListener: (_: string, fn: () => void) => mqL.add(fn),
      removeEventListener: (_: string, fn: () => void) => mqL.delete(fn),
    }),
    addEventListener: (t: string, fn: (e: unknown) => void) => { const a = winL.get(t) ?? []; a.push(fn); winL.set(t, a) },
    removeEventListener: (t: string, fn: (e: unknown) => void) => { winL.set(t, (winL.get(t) ?? []).filter((x) => x !== fn)) },
    dispatchEvent: (e: Record<string, unknown>) => { (winL.get(String(e.type)) ?? []).forEach((fn) => fn(e)); return true },
  }
  return {
    doc, win, app, mounts, streamMount, composerInput, localStorage,
    setViewportWidth: (w: number) => { width = w; mqL.forEach((f) => f()); win.dispatchEvent({ type: 'resize' }) },
  }
}

function seedDesktopState() {
  state.layer = 'workroom'
  state.definition = { id: 'generic-v1', displayName: '小书桌', canvasPolicy: { storefrontEnabled: true } }
  state.me = { authenticated: true, name: '林总', displayName: '林总', subject: 'usr_lin', isGuest: false }
  state.projects = [
    { id: 'proj_space', title: '华东园区交付空间', kind: 'space', status: 'active', fileCount: 2, updatedAt: new Date().toISOString() },
    { id: 'proj_main', title: '主助理', kind: 'main', status: 'active', fileCount: 0, updatedAt: new Date().toISOString() },
  ]
  state.activeProjectId = 'proj_space'
  state.chatProjectId = 'proj_space'
  state.previewProjectId = 'proj_space'
  state.activeProject = state.projects[0]
  state.previewProject = state.projects[0]
  state.activeSpace = 'repo'
  state.activeFiles = [
    { id: 'f_v2', filename: '技术方案_v2.docx', area: 'deliverables', bytes: 24000, updatedAt: new Date().toISOString(), latestDeliverable: true },
    { id: 'f_in', filename: '招标参数表.xlsx', area: 'inputs', bytes: 12000, updatedAt: new Date().toISOString() },
  ]
  state.previewFiles = [...state.activeFiles]
  state.previewArtifacts = [
    { artifactId: 'art_2', fileId: 'f_v2', filename: '技术方案_v2.docx', lifecycleBucket: 'official_deliverable', status: 'ready' },
  ]
  state.events = []
  state.awaitingFrontdesk = false
  state.backgroundTasks = []
  state.previewUpdatedProjectIds = {}
}

describe('D2.30 Stage 1 UI Contracts: Whole-Chat Drop, Floating Personalization, Dual-Mode Preview & Mobile Parity', () => {
  beforeEach(() => seedDesktopState())
  afterEach(() => { vi.restoreAllMocks() })

  it('1. whole-chat-area drag & drop lands into active Space OR Main Assistant 我的资料, preserves composer draft, and renders quiet receipt chips', async () => {
    const env = createStageEnv(1440)
    env.composerInput.value = '正在起草第三章说明，绝对不要清空'

    const uploadProjectFilesFn = vi.fn().mockResolvedValue({
      uploaded: [{ id: 'f_drop_1', filename: '招标清单.pdf', path: '原始资料/招标清单.pdf', bytes: 4096, mimeType: 'application/pdf' }],
    })
    const uploadPersonalFilesFn = vi.fn().mockResolvedValue({
      uploaded: [{ id: 'pf_drop_1', filename: '公司资质.pdf', path: '公司资质.pdf', bytes: 8192, mimeType: 'application/pdf' }],
    })
    const notifyLandedFn = vi.fn().mockImplementation(async (_pid: string, body: Record<string, unknown>) => ({
      deduplicated: false,
      event: {
        id: 'evt_land_1', seq: 11, actor: { role: 'customer' }, createdAt: new Date().toISOString(),
        payload: {
          kind: 'text',
          body: `已直接放入 ${(body.files as unknown[]).length} 份资料至「${body.destinationLabel}」`,
          attachments: body.destination === 'project' ? body.files : [],
          meta: { eventKind: 'materials_landed', ...body },
        },
      },
    }))

    const ctrl = createV6ShellController(
      { v5Shell: { sync: vi.fn(), refreshReposAndPersonalSpace: vi.fn().mockResolvedValue(undefined) }, showToast: vi.fn() },
      {
        doc: env.doc, win: env.win,
        chatDropOpts: {
          extractFilesFn: vi.fn(async (dt: { files: unknown[] }) => ({ files: dt.files })),
          uploadProjectFilesFn,
          uploadPersonalFilesFn,
          notifyLandedFn,
        },
      },
    )
    ctrl.mount()

    const stage = env.doc.getElementById('v6-workspace-stage')!
    const droppedFile = { name: '招标清单.pdf', size: 4096, type: 'application/pdf', uploadRelativePath: '原始资料/招标清单.pdf' }
    stage.dispatchEvent({ type: 'dragenter', dataTransfer: { types: ['Files'] } })
    const veil = env.doc.getElementById('v6-chat-drop-veil')!
    expect(veil.classList.contains('hidden')).toBe(false)
    expect(veil.textContent).toContain('华东园区交付空间')

    stage.dispatchEvent({ type: 'drop', dataTransfer: { types: ['Files'], files: [droppedFile] } })
    await new Promise((r) => setTimeout(r, 15))

    expect(veil.classList.contains('hidden')).toBe(true)
    expect(uploadProjectFilesFn).toHaveBeenCalledWith('proj_space', [droppedFile], { area: 'inputs' })
    expect(uploadPersonalFilesFn).not.toHaveBeenCalled()
    expect(notifyLandedFn).toHaveBeenCalledWith(
      'proj_space',
      expect.objectContaining({
        destination: 'project',
        destinationLabel: '华东园区交付空间',
        folderNames: ['原始资料'],
      }),
    )
    expect(env.composerInput.value).toBe('正在起草第三章说明，绝对不要清空')
    expect(state.awaitingFrontdesk).toBe(true)

    // Quiet desktop receipt rendering in S2-D stream (clicks chip -> light-modal preview)
    const openSpy = vi.fn()
    const stream = createS2dStream({ mountEl: env.streamMount, doc: env.doc, win: env.win, onOpenFileDrawer: openSpy })!
    stream.sync({ projectId: 'proj_space', projectTitle: '华东园区交付空间', events: state.events })
    const receipt = env.streamMount.querySelector('.v6-landed-receipt')!
    expect(receipt).not.toBeNull()
    expect(receipt.textContent).toContain('已收件')
    expect(receipt.textContent).toContain('华东园区交付空间')
    expect(env.streamMount.querySelector('.v6-user-bubble')).toBeNull()
    const chip = receipt.querySelector('.v6-landed-chip')!
    expect(chip.textContent).toContain('招标清单.pdf')
    chip.click()
    expect(openSpy).toHaveBeenCalledWith(expect.objectContaining({ fileId: 'f_drop_1', filename: '招标清单.pdf', source: 'chat' }))

    // Switch to Main Assistant -> drop routes directly to 「我的资料」 and preserves composer draft
    state.activeProjectId = 'proj_main'
    state.chatProjectId = 'proj_main'
    state.activeProject = state.projects[1]
    const psFile = { name: '公司资质.pdf', size: 8192, type: 'application/pdf' }
    stage.dispatchEvent({ type: 'drop', dataTransfer: { types: ['Files'], files: [psFile] } })
    await new Promise((r) => setTimeout(r, 15))

    expect(uploadPersonalFilesFn).toHaveBeenCalledWith([psFile], { source: 'chat_drop' })
    expect(notifyLandedFn).toHaveBeenLastCalledWith(
      'proj_main',
      expect.objectContaining({ destination: 'personal_space', destinationLabel: '我的资料' }),
    )
    expect(env.composerInput.value).toBe('正在起草第三章说明，绝对不要清空')

    stream.destroy()
    ctrl.destroy()
  })

  it('2. desktop right-mid floating personalization drawer restores exact textarea selection on mouse close vs FAB focus on keyboard, and Escape closes personalization before preview drawer', async () => {
    const env = createStageEnv(1440)
    const fetchPersonalizationFn = vi.fn().mockResolvedValue({
      global: { displayName: '主助理', replyStyle: 'brief', instruction: '全局说明', reviewFirst: false },
      space: { scope: 'inherit', followStyle: true, followInstruction: false, displayName: '', replyStyle: 'balanced', instruction: '' },
      effective: { displayName: '华东园区交付空间', replyStyle: 'brief', instruction: '', reviewFirst: false },
      followers: [],
    })
    const saveProjectFn = vi.fn().mockResolvedValue({
      global: { displayName: '主助理', replyStyle: 'brief', instruction: '全局说明', reviewFirst: false },
      space: { scope: 'own', followStyle: false, followInstruction: false, displayName: '园区专员', replyStyle: 'steps', instruction: '独立要求' },
      effective: { displayName: '园区专员', replyStyle: 'steps', instruction: '独立要求', reviewFirst: false },
      followers: [],
    })

    const ctrl = createV6ShellController(
      { v5Shell: { sync: vi.fn() }, showToast: vi.fn() },
      { doc: env.doc, win: env.win, personalizationOpts: { fetchPersonalizationFn, saveProjectFn } },
    )
    ctrl.mount()

    // Open a preview drawer in the background to verify Escape priority order
    ctrl.openPreviewDrawer({ fileId: 'f_v2', source: 'artifact-card' })
    expect(ctrl.isDrawerOpen()).toBe(true)

    // Focus composer textarea with an active selection range
    env.composerInput.value = '把第三章预算金额改为540万'
    env.composerInput.focus()
    env.composerInput.setSelectionRange(3, 8, 'forward')

    // Mouse click FAB -> opens drawer, captures exact cursor
    const fab = env.doc.getElementById('v6-personalization-fab')!
    expect(fab).not.toBeNull()
    fab.click({ detail: 1 })
    await new Promise((r) => setTimeout(r, 10))
    expect(ctrl.getPersonalizationOpen()).toBe(true)
    expect(fetchPersonalizationFn).toHaveBeenCalledWith('proj_space')

    // First Escape closes personalization drawer ONLY (preview drawer stays open) and restores exact textarea cursor
    env.doc.dispatchEvent({ type: 'keydown', key: 'Escape' })
    expect(ctrl.getPersonalizationOpen()).toBe(false)
    expect(ctrl.isDrawerOpen()).toBe(true)
    expect(env.doc.activeElement).toBe(env.composerInput)
    expect(env.composerInput.lastSelectionRange).toEqual([3, 8, 'forward'])

    // Second Escape closes the unpinned light-modal preview drawer
    env.doc.dispatchEvent({ type: 'keydown', key: 'Escape' })
    expect(ctrl.isDrawerOpen()).toBe(false)

    // Keyboard open (detail === 0) -> closing returns focus to FAB trigger (NOT textarea)
    env.composerInput.lastSelectionRange = null
    fab.click({ detail: 0 })
    await new Promise((r) => setTimeout(r, 10))
    expect(ctrl.getPersonalizationOpen()).toBe(true)
    env.doc.getElementById('v6-pers-close')!.click()
    expect(ctrl.getPersonalizationOpen()).toBe(false)
    expect(env.doc.activeElement).toBe(fab)
    expect(env.composerInput.lastSelectionRange).toBeNull()

    // CSS contract: fixed right-mid FAB, hidden on mobile, 0 raw hex / rgba / backdrop-filter
    for (const rel of ['styles/features/v5-shell/v6-personalization.css', 'styles/features/v5-shell/v6-drop-intake.css']) {
      const css = readFileSync(path.join(WEB_DIR, rel), 'utf8')
      expect(css, rel).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
      expect(css, rel).not.toMatch(/\brgba?\s*\(/i)
      expect(css.toLowerCase(), rel).not.toContain('backdrop-filter')
    }
    const persCss = readFileSync(path.join(WEB_DIR, 'styles/features/v5-shell/v6-personalization.css'), 'utf8')
    expect(persCss).toContain('position: fixed;')
    expect(persCss).toContain('right: 0;')
    expect(persCss).toContain('top: 50%;')
    expect(persCss).toContain('transform: translateY(-50%);')
    expect(persCss).toContain('@media (max-width: 767px)')
    expect(persCss).toContain('prefers-reduced-motion: reduce')

    ctrl.destroy()
  })

  it('3. dual-mode document opening: artifact-card -> light-modal -> scrim closes / 打开完整版 upgrades to full; Space file click opens directly in full', () => {
    const env = createStageEnv(1440)
    const openFile = vi.fn()
    const integration = createV5Integration(
      {
        v5Shell: { sync: vi.fn(), renderPersonalSpaceInto: vi.fn() },
        workspaceCanvas: { openDeliverableDiff: vi.fn(), getV5Canvas: () => ({ openFile, openVersions: vi.fn(), openRigidA4Doc: vi.fn(), getState: () => ({}) }) },
        v5Stream: { syncFromState: vi.fn() },
        v5Extras: { sync: vi.fn(), getActiveOverlay: () => null },
      },
      { doc: env.doc, win: env.win },
    )
    integration.mount()
    const v6Shell = integration.getModuleHandles().v6Shell

    // Chat artifact card opens centered light-modal (and subsequent canvas-focus with source preserves it!)
    env.win.dispatchEvent({
      type: 'ar:open-preview-drawer',
      detail: { projectId: 'proj_space', fileId: 'f_v2', filename: '技术方案_v2.docx', mode: 'diff', source: 'artifact-card' },
    })
    env.win.dispatchEvent({
      type: 'xuzhang:canvas-focus',
      detail: { projectId: 'proj_space', view: 'doc', fileId: 'f_v2', basename: '技术方案_v2.docx', mode: 'diff', source: 'artifact-card' },
    })
    const drawer = env.doc.getElementById('v6-doc-drawer')!
    expect(v6Shell.isDrawerOpen()).toBe(true)
    expect(v6Shell.getDrawerState().presentation).toBe('light-modal')
    expect(drawer.classList.contains('is-light-modal')).toBe(true)
    expect(drawer.querySelector('.v6-drawer-head')?.textContent).not.toContain('null')
    expect(env.doc.getElementById('v6-drawer-expand-full')?.textContent).toContain('打开完整版')

    // Click scrim -> closes light-modal
    env.doc.getElementById('v6-drawer-scrim')!.click()
    expect(v6Shell.isDrawerOpen()).toBe(false)

    // Re-open in light-modal -> click 打开完整版 -> upgrades smoothly to full editor mode
    v6Shell.openPreviewDrawer({ fileId: 'f_v2', source: 'trust-receipt' })
    expect(v6Shell.getDrawerState().presentation).toBe('light-modal')
    env.doc.getElementById('v6-drawer-expand-full')!.click()
    expect(v6Shell.getDrawerState().presentation).toBe('full')
    expect(drawer.classList.contains('is-full-editor')).toBe(true)
    expect(env.doc.getElementById('v6-drawer-back-space')?.textContent).toContain('返回')
    env.doc.getElementById('v6-drawer-back-space')!.click()
    expect(v6Shell.isDrawerOpen()).toBe(false)

    // Switch to Space View & click primary draft -> opens DIRECTLY in full editor mode
    v6Shell.setActiveView('space')
    env.doc.getElementById('v6-space-primary-draft')!.click()
    expect(v6Shell.isDrawerOpen()).toBe(true)
    expect(v6Shell.getDrawerState().presentation).toBe('full')
    expect(drawer.classList.contains('is-full-editor')).toBe(true)

    integration.destroy()
  })

  it('4. mobile chat-title personalization page preserves composer draft without desktop FAB, renders quiet landed receipt, and uses directIntakeFiles when injected', async () => {
    const env = createStageEnv(390)
    state.events = [
      {
        id: 'ev_m1', seq: 1, actor: { role: 'customer' }, createdAt: new Date().toISOString(),
        payload: {
          kind: 'text', body: '已直接放入 2 份资料',
          meta: {
            eventKind: 'materials_landed', destination: 'project', destinationLabel: '华东园区交付空间',
            files: [{ filename: '清单A.xlsx' }, { filename: '资质B.pdf' }],
          },
        },
      },
    ]

    const fetchPersonalizationFn = vi.fn().mockResolvedValue({
      global: { displayName: '主助理', replyStyle: 'brief', instruction: '', reviewFirst: false },
      space: { scope: 'inherit', followStyle: true, followInstruction: false, displayName: '', replyStyle: 'balanced', instruction: '' },
      effective: { displayName: '华东园区交付空间', replyStyle: 'brief', instruction: '' },
      followers: [],
    })
    const directIntakeFiles = vi.fn().mockResolvedValue({ files: [{ filename: '手机拍照.jpg' }] })

    const mobile = createV6MobileShell(
      { directIntakeFiles },
      { doc: env.doc, win: env.win, initialView: 'chat', fetchPersonalizationFn },
    )!
    mobile.mount()
    const root = mobile.getRootEl()

    // Quiet receipt instead of bulky customer bubble; no desktop FAB inside mobile shell
    expect(root.querySelector('#v6-personalization-fab')).toBeNull()
    const receipt = root.querySelector('.v6m-chat-receipt')!
    expect(receipt).not.toBeNull()
    expect(receipt.textContent).toContain('华东园区交付空间')
    expect(receipt.textContent).toContain('清单A.xlsx')
    expect(root.querySelector('.v6m-bubble')).toBeNull()

    // Type composer draft -> open personalization from chat title -> close -> draft preserved & textarea not force-focused
    const textarea = root.querySelector('.v6m-textarea')!
    textarea.value = '移动端草稿内容，必须保留'
    textarea.dispatchEvent({ type: 'input' })
    textarea.focused = false

    root.querySelector('[data-action="open-personalization"]')!.click()
    await new Promise((r) => setTimeout(r, 10))
    expect(mobile.isPersonalizationOpen()).toBe(true)
    expect(root.querySelector('#v6m-personalization-page')?.hidden).toBe(false)
    expect(fetchPersonalizationFn).toHaveBeenCalledWith('proj_space')

    root.querySelector('[data-action="close-personalization"]')!.click()
    expect(mobile.isPersonalizationOpen()).toBe(false)
    expect(textarea.value).toBe('移动端草稿内容，必须保留')
    expect(mobile.getState().chat.draft).toBe('移动端草稿内容，必须保留')
    expect(textarea.focused).toBe(false)

    // Pick files via 传文件 -> directly lands via directIntakeFiles without clearing draft or queueing pendingFiles
    const fileInput = root.querySelectorAll('input').find((el: FakeEl) => el.type === 'file' && el.multiple)!
    fileInput.files = [{ name: '现场照片.jpg', size: 2048 }]
    fileInput.dispatchEvent({ type: 'change' })
    await new Promise((r) => setTimeout(r, 10))
    expect(directIntakeFiles).toHaveBeenCalledWith([{ name: '现场照片.jpg', size: 2048 }])
    expect(mobile.getState().pendingFiles).toEqual([])
    expect(textarea.value).toBe('移动端草稿内容，必须保留')

    mobile.destroy()
  })
})
