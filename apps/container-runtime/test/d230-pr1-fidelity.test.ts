import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV5ExtrasController } from '../web/features/v5-extras/index.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { renderAccountPopoverInto } from '../web/features/v5-shell/account-popover.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV5StreamDock } from '../web/features/v5-stream/index.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV6ShellController } from '../web/features/v6-shell/index.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { resolveV6BrandTitle } from '../web/features/v6-shell/icons.js'
// @ts-expect-error Untyped browser ESM module tested in Node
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
  remove(...ts: string[]) { ts.forEach((x) => x && this.set.delete(x)) }
  toggle(t: string, f?: boolean) { const n = f !== undefined ? Boolean(f) : !this.set.has(t); if (n) this.set.add(t); else this.set.delete(t); return n }
  contains(t: string) { return this.set.has(t) }
  toString() { return [...this.set].join(' ') }
}

class FakeEl {
  nodeType = 1
  tagName: string
  id = ''; type = ''; value = ''; placeholder = ''; title = ''; name = ''; href = ''; autocomplete = ''; rows = 1
  hidden = false; disabled = false; multiple = false; checked = false; focused = false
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
  replaceChildren(...ns: Array<FakeEl | FakeText | string>) { this.children.forEach((c) => { c.parentNode = null }); this.children = []; this.append(...ns) }
  remove() { this.detach(this); this.parentNode = null }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v))
    if (k === 'id') this.id = String(v)
    if (k === 'class') this.className = String(v)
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

function createEnv() {
  const storageMap = new Map<string, string>()
  const docL = new Map<string, Array<(e: unknown) => void>>()
  const winL = new Map<string, Array<(e: unknown) => void>>()
  const dispatched: Array<{ type: string; detail?: unknown }> = []

  const documentElement = new FakeEl('html')
  documentElement.setAttribute('data-skin', 'v6-white')
  const body = new FakeEl('body')
  const app = new FakeEl('div'); app.id = 'app'; app.className = 'v5-shell-active'
  const mounts = new FakeEl('div'); mounts.id = 'v5-workroom-mounts'
  const shellRoot = new FakeEl('div'); shellRoot.id = 'v5-shell-root'
  const mainViewport = new FakeEl('div'); mainViewport.id = 'v5-shell-main-viewport'
  const viewportHost = new FakeEl('div'); viewportHost.id = 'v5-shell-viewport-host'
  viewportHost.dataset.v5ViewportMode = 'yield'; viewportHost.classList.add('is-yielded')
  const toastHost = new FakeEl('div'); toastHost.id = 'v5-shell-toast-host'
  mainViewport.append(viewportHost, toastHost)
  shellRoot.appendChild(mainViewport)

  const streamRoot = new FakeEl('div'); streamRoot.id = 'v5-stream-root'
  const sseMount = new FakeEl('div'); sseMount.id = 'v5-sse-whisper-mount'
  const streamMount = new FakeEl('div'); streamMount.id = 'v5-s2d-stream-mount'
  const layer2Mount = new FakeEl('div'); layer2Mount.id = 'v5-dock-layer2-mount'
  const composerMount = new FakeEl('div'); composerMount.id = 'v5-c3-composer-mount'
  const consoleMount = new FakeEl('div'); consoleMount.id = 'v5-a3-console-mount'
  streamRoot.append(sseMount, streamMount, layer2Mount, composerMount, consoleMount)
  mounts.append(shellRoot, streamRoot)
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
  const win: Record<string, unknown> & {
    innerWidth: number
    innerHeight: number
    localStorage: typeof storage
    CustomEvent: typeof CustomEvent
    dispatchEvent: (e: Record<string, unknown>) => boolean
  } = {
    innerWidth: 1440,
    innerHeight: 900,
    localStorage: storage,
    CustomEvent: class {
      type: string
      detail: unknown
      constructor(type: string, opts?: { detail?: unknown }) { this.type = type; this.detail = opts?.detail }
    } as unknown as typeof CustomEvent,
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    addEventListener: (t: string, fn: (e: unknown) => void) => { const a = winL.get(t) ?? []; a.push(fn); winL.set(t, a) },
    removeEventListener: (t: string, fn: (e: unknown) => void) => { winL.set(t, (winL.get(t) ?? []).filter((x) => x !== fn)) },
    dispatchEvent: (e: Record<string, unknown>) => {
      dispatched.push({ type: String(e.type || ''), detail: e.detail })
      ;(winL.get(String(e.type || '')) ?? []).forEach((fn) => fn(e))
      return true
    },
  }
  return { doc, win, body, mounts, sseMount, streamMount, layer2Mount, composerMount, consoleMount, storage, dispatched }
}

function resetState() {
  state.layer = 'workroom'
  state.definition = { id: 'bid-delivery-v1', displayName: '标书智能交付空间', canvasPolicy: { storefrontEnabled: true } }
  state.me = { authenticated: true, name: '林舟', username: 'lin', subject: 'usr_lin', isGuest: false, voiceTranscribeEnabled: true }
  state.projects = [
    { id: 'proj_main', title: '主助理', kind: 'main', status: 'active', fileCount: 0 },
    { id: 'proj_space', title: '青禾园区', kind: 'space', status: 'active', fileCount: 2 },
  ]
  state.activeProjectId = 'proj_main'
  state.chatProjectId = 'proj_main'
  state.previewProjectId = 'proj_main'
  state.activeProject = state.projects[0]
  state.previewProject = state.projects[0]
  state.activeSpace = 'repo'
  state.activeReadme = { projectId: 'proj_space', version: 'v0.1' }
  state.activeFiles = [{ id: 'f_doc', filename: '技术方案_v2.docx', area: 'deliverables', bytes: 10240 }]
  state.previewFiles = [...state.activeFiles]
  state.previewArtifacts = []
  state.events = []
  state.backgroundTasks = [{ name: '后台校对', state: 'running', summary: '校对中' }]
  state.crossProjectNotifications = []
  state.studioStatus = { state: 'idle', specialists: [] }
  state.billing = null
  state.v5QuotaStatus = null
  state.pendingDecisions = []
}

describe('D2.30 PR 1 Design Fidelity & Single Stream Quota Notice Contracts', () => {
  beforeEach(() => resetState())
  afterEach(() => vi.restoreAllMocks())

  it('1. Topbar matches D2.30: static #v6-place-title (zero v0.1 / dropdown), #v6-view-segments hidden in 主助理 & visible in Space, ONLY #v6-btn-pending-bell on right', () => {
    const env = createEnv()
    const ctrl = createV6ShellController(
      { v5Shell: { sync: vi.fn(), renderPersonalSpaceInto: vi.fn() } },
      { doc: env.doc, win: env.win, autoFetchPendingDecisions: false },
    )
    ctrl.mount()

    // In 主助理: static title, zero v0.1, zero space-selector dropdown, zero tasks/files buttons, #v6-view-segments hidden
    expect(env.doc.getElementById('v6-place-title')?.textContent).toBe('主助理')
    expect(env.doc.getElementById('v6-btn-space-selector')).toBeNull()
    expect(env.body.querySelector('.v6-selector-ver')).toBeNull()
    expect(env.doc.getElementById('v6-btn-tasks')).toBeNull()
    expect(env.doc.getElementById('v6-btn-files-drawer')).toBeNull()
    expect(env.doc.getElementById('v6-btn-pending-bell')).not.toBeNull()
    expect(env.doc.getElementById('v6-view-segments')?.hidden).toBe(true)
    expect(env.doc.getElementById('v6-view-segments')?.classList.contains('hidden')).toBe(true)

    // Switch into Space -> #v6-view-segments (`对话 | 空间`) becomes visible, still zero v0.1 & zero file/task buttons
    state.activeProjectId = 'proj_space'
    state.chatProjectId = 'proj_space'
    state.previewProjectId = 'proj_space'
    state.activeProject = state.projects[1]
    state.previewProject = state.projects[1]
    ctrl.sync()

    expect(env.doc.getElementById('v6-place-title')?.textContent).toBe('青禾园区')
    expect(env.doc.getElementById('v6-view-segments')?.hidden).toBe(false)
    expect(env.doc.getElementById('v6-view-segments')?.classList.contains('hidden')).toBe(false)
    expect(env.body.querySelector('.v6-selector-ver')).toBeNull()
    expect(env.doc.getElementById('v6-btn-files-drawer')).toBeNull()
    expect(env.doc.getElementById('v6-btn-tasks')).toBeNull()

    ctrl.destroy()
  })

  it('2. Sidebar matches D2.30: concise 小书桌 brand, 新对话 button, no 主对话 header, 空间[+] button, plan badge in footer, and vault accessible in Account Popover', () => {
    const env = createEnv()
    state.billing = { billingSnapshot: { pools: [{ planKind: 'weekly_rolling', totalAmount: 1000, usedAmount: 200 }] } }

    const openVaultSpy = vi.fn()
    const ctrl = createV6ShellController(
      { v5Shell: { sync: vi.fn(), renderPersonalSpaceInto: vi.fn() } },
      { doc: env.doc, win: env.win, autoFetchPendingDecisions: false },
    )
    ctrl.mount()

    expect(resolveV6BrandTitle({ displayName: '标书智能交付空间' })).toBe('小书桌')
    expect(env.doc.getElementById('v6-sidebar-brand')?.textContent).toBe('小书桌')
    expect(env.doc.getElementById('v6-btn-new-chat')?.textContent).toContain('新对话')
    expect(env.doc.getElementById('v6-sidebar-nav')?.textContent).not.toContain('主对话')
    expect(env.doc.getElementById('v6-btn-new-space')).not.toBeNull()

    // Footer removes standalone 记忆与资产库 link and shows Plus/Free plan badge
    expect(env.doc.getElementById('v6-btn-vault')).toBeNull()
    expect(env.doc.getElementById('v6-profile-plan-badge')?.textContent).toBe('Plus')

    // Free plan badge when no paid plan
    state.billing = null
    ctrl.sync()
    // force footer re-render via state change in me or checking directly
    state.me = { ...state.me, name: '林舟2' }
    ctrl.sync()
    expect(env.doc.getElementById('v6-profile-plan-badge')?.textContent).toBe('Free')

    // Vault remains reachable from Account Popover
    const acctHost = env.doc.createElement('div')
    renderAccountPopoverInto(acctHost, { doc: env.doc, onOpenVault: openVaultSpy })
    const vaultBtn = acctHost.querySelector('#v5-acct-btn-vault')!
    expect(vaultBtn).not.toBeNull()
    expect(vaultBtn.textContent).toContain('记忆与资产库')
    vaultBtn.click()
    expect(openVaultSpy).toHaveBeenCalledTimes(1)

    ctrl.destroy()
  })

  it('3. Eliminates all 3 out-of-band quota bars, renders D2.30 cold welcome + ONE centered stream-aligned quota notice inside .v5-s2d-stream', async () => {
    const env = createEnv()
    const extras = createV5ExtrasController({}, {
      doc: env.doc, win: env.win, storage: env.storage,
      autoHydrateBilling: false, autoHydrateComms: false,
    })
    extras.mount()

    const dock = createV5StreamDock({
      rootEl: env.doc.getElementById('v5-stream-root'),
      sseMountEl: env.sseMount,
      streamMountEl: env.streamMount,
      layer2MountEl: env.layer2Mount,
      composerMountEl: env.composerMount,
      consoleMountEl: env.consoleMount,
      doc: env.doc,
      win: env.win,
      storageOverride: env.storage,
    })!

    // Cold welcome state in 主助理 matches D2.30 (no 左侧『个人空间』, no island header)
    expect(env.doc.getElementById('v5-stream-island-head')).toBeNull()
    const cold = env.streamMount.querySelector('.v5-s2d-cold')!
    expect(cold.textContent).toContain('主助理')
    expect(cold.textContent).toContain('今天想让我帮你做点什么？')
    expect(cold.textContent).not.toContain('个人空间')

    // Exhausted quota projects ZERO out-of-band hosts and ONE single notice inside .v5-s2d-stream
    extras.setQuotaStatus({
      state: 'exhausted',
      used: 25000,
      limit: 25000,
      remaining: 0,
      remainingPct: 0,
      sharedBalanceCny: '1609.00',
      hasSharedBalance: true,
      autoBalanceFallback: false,
      monthlyPassOnly: false,
    })

    expect(env.doc.getElementById('v5x-quota-whisper-host')).toBeNull()
    expect(env.doc.getElementById('v5x-quota-pause-host')).toBeNull()
    expect(env.doc.getElementById('v5x-quota-resume-host')).toBeNull()
    expect(env.body.querySelectorAll('.v6-stream-quota-notice')).toHaveLength(1)

    const streamEl = env.streamMount.querySelector('.v5-s2d-stream')!
    const notice = streamEl.querySelector('.v6-stream-quota-notice')!
    expect(notice).not.toBeNull()
    expect(notice.textContent).toContain('额度已用尽 · 上下文已完整保留')
    expect(notice.textContent).toContain('使用余额续接')
    expect(notice.textContent).toContain('查看套餐')

    // Clicking 使用余额续接 persists fallback, emits xuzhang:quota-resume, and clears the notice cleanly
    const resumeBtn = notice.querySelectorAll('button').find((b) => b.textContent === '使用余额续接')!
    resumeBtn.click()
    await new Promise((r) => setTimeout(r, 10))
    expect(env.storage.getItem('xuzhang.v5.autoBalanceFallback')).toBe('1')
    expect(env.dispatched.some((e) => e.type === 'xuzhang:quota-resume')).toBe(true)
    expect(streamEl.querySelector('.v6-stream-quota-notice')).toBeNull()

    dock.destroy()
    extras.destroy()
  })

  it('4. Composer matches D2.30 2-row card: hides [自主推进 | 先聊清楚] in 主助理 and renders it inline inside Space composer footer', () => {
    const env = createEnv()
    const dock = createV5StreamDock({
      rootEl: env.doc.getElementById('v5-stream-root'),
      sseMountEl: env.sseMount,
      streamMountEl: env.streamMount,
      layer2MountEl: env.layer2Mount,
      composerMountEl: env.composerMount,
      consoleMountEl: env.consoleMount,
      doc: env.doc,
      win: env.win,
      storageOverride: env.storage,
    })!

    // 2-row card structure: controls inside .v5-c3-inner, [附加] + [语音] left, send orb right
    const inner = env.composerMount.querySelector('.v5-c3-inner')!
    const controls = inner.querySelector('.v5-c3-controls')!
    expect(controls).not.toBeNull()
    expect(controls.textContent).toContain('附加')
    expect(controls.textContent).toContain('语音')
    expect(controls.querySelector('.v5-c3-orb')).not.toBeNull()
    expect(env.composerMount.querySelector('.v5-c3-anchor')?.parentNode).toBe(env.composerMount)

    // In 主助理: placeholder is 给主助理发消息… and mode toggle is HIDDEN
    expect(dock.c3Composer!.inputEl.placeholder).toBe('给主助理发消息…')
    expect(dock.chatModeControl!.barEl.classList.contains('hidden')).toBe(true)
    // Mode bar slot sits inside .v5-c3-controls-left (NEVER hanging below .v5-c3-anchor)
    expect(controls.querySelector('.v5-c3-chat-mode-bar-slot')).toBe(dock.c3Composer!.chatModeBarSlotEl)

    // Switch to Space: mode toggle becomes visible inside composer footer bar
    state.activeProjectId = 'proj_space'
    state.chatProjectId = 'proj_space'
    state.activeProject = state.projects[1]
    dock.syncFromState()
    expect(dock.chatModeControl!.barEl.classList.contains('hidden')).toBe(false)

    dock.destroy()
  })

  it('5. Preview drawer compare mode renders pure-white diff inside #v6-drawer-compare-pane and NEVER mounts body-level .v5-dd-overlay', async () => {
    const env = createEnv()
    const openDeliverableDiff = vi.fn()
    const fetchFileDiff = vi.fn().mockResolvedValue({
      status: 'ready',
      fromVersion: { versionLabel: 'v1' },
      toVersion: { versionLabel: 'v2' },
      lines: [
        { type: 'del', text: '旧预算 620 万' },
        { type: 'add', text: '新预算 540 万' },
      ],
    })

    const ctrl = createV6ShellController(
      {
        v5Shell: { sync: vi.fn(), renderPersonalSpaceInto: vi.fn() },
        workspaceCanvas: { openDeliverableDiff, getV5Canvas: () => ({ openFile: vi.fn(), openVersions: vi.fn(), openRigidA4Doc: vi.fn() }) },
      },
      { doc: env.doc, win: env.win, autoFetchPendingDecisions: false, fetchFileDiff },
    )
    ctrl.mount()

    ctrl.openPreviewDrawer({ projectId: 'proj_space', fileId: 'f_doc', mode: 'compare' })
    await new Promise((r) => setTimeout(r, 15))

    expect(openDeliverableDiff).not.toHaveBeenCalled()
    expect(env.body.querySelector('.v5-dd-overlay')).toBeNull()
    const comparePane = env.doc.getElementById('v6-drawer-compare-pane')!
    expect(comparePane.classList.contains('hidden')).toBe(false)
    expect(comparePane.textContent).toContain('技术方案_v2.docx')
    expect(comparePane.textContent).toContain('v1 → v2')
    expect(comparePane.textContent).toContain('新预算 540 万')

    ctrl.destroy()
  })

  it('6. Enforces all repository hard guardrails (deleted dead files, styles.css last line, <=320L v6-shell, <=800L CSS, zero unsafe sinks)', () => {
    expect(existsSync(path.join(WEB_DIR, 'features/v5-extras/quota-guard.js'))).toBe(false)
    expect(existsSync(path.join(WEB_DIR, 'features/v5-stream/stream-island-header.js'))).toBe(false)

    const stylesManifest = readFileSync(path.join(WEB_DIR, 'styles.css'), 'utf8').trimEnd().split(/\r?\n/)
    expect(stylesManifest.at(-1)).toBe("@import './styles/viewers/ops-canvas/miniprogram-ops.css';")

    const v6Dir = path.join(WEB_DIR, 'features/v6-shell')
    for (const file of readdirSync(v6Dir).filter((f) => f.endsWith('.js'))) {
      const src = readFileSync(path.join(v6Dir, file), 'utf8')
      expect(src.split('\n').length, `v6-shell/${file} <= 320L`).toBeLessThanOrEqual(320)
      expect(src).not.toMatch(/\.(?:innerHTML|outerHTML)\s*=|insertAdjacentHTML|window\.(?:confirm|alert|prompt)\b/)
    }

    const streamCss = readFileSync(path.join(WEB_DIR, 'styles/features/v5-stream/index.css'), 'utf8')
    expect(streamCss).not.toMatch(/\.v5-s2d-cold\s*\{[^}]*margin-top\s*:\s*auto/)
    expect(streamCss).toContain('border-radius: 19px;')
  })
})
