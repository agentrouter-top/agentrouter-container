import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { listCssImports, readResolvedWebCss, WEB_DIR } from './helpers/read-web-css.ts'
// @ts-expect-error Untyped browser ESM module
import { createV5Integration } from '../web/features/v5-integration.js'
// @ts-expect-error Untyped browser ESM module
import { createS2dStream } from '../web/features/v5-stream/s2d-stream.js'
// @ts-expect-error Untyped browser ESM module
import { createV6ShellController } from '../web/features/v6-shell/index.js'
// @ts-expect-error Untyped browser ESM module
import { createDeliverableDiffDrawer } from '../web/modules/workspace-canvas/deliverable-diff-drawer.js'
// @ts-expect-error Untyped browser ESM module
import { state } from '../web/modules/state.js'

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
  id = ''; type = ''; value = ''; placeholder = ''; title = ''; name = ''; href = ''
  hidden = false; disabled = false; focused = false
  scrollTop = 0; scrollHeight = 200; clientHeight = 200; offsetHeight = 20; offsetWidth = 280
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
    this.children.forEach((c) => { c.parentNode = null })
    this.children = []
    this.append(...ns)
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
  click() { if (!this.disabled) this.dispatchEvent({ type: 'click' }) }
  focus() { this.focused = true }
  scrollIntoView() {}
  getBoundingClientRect() { return { left: 1080, top: 12, right: 1120, bottom: 44, width: 40, height: 32 } }
  matches(sel: string): boolean {
    const parts = sel.split(',').map((s) => s.trim()).filter(Boolean)
    if (parts.length > 1) return parts.some((p) => this.matches(p))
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
  const mainViewport = new FakeEl('div'); mainViewport.id = 'v5-shell-main-viewport'
  const viewportHost = new FakeEl('div'); viewportHost.id = 'v5-shell-viewport-host'
  viewportHost.dataset.v5ViewportMode = 'yield'; viewportHost.classList.add('is-yielded')
  const toastHost = new FakeEl('div'); toastHost.id = 'v5-shell-toast-host'
  mainViewport.append(viewportHost, toastHost)
  shellRoot.appendChild(mainViewport)

  const canvasRoot = new FakeEl('div'); canvasRoot.id = 'v5-canvas-root'; canvasRoot.className = 'hidden'
  const swarmRoot = new FakeEl('div'); swarmRoot.id = 'v5-swarm-root'; swarmRoot.className = 'hidden'
  const streamRoot = new FakeEl('div'); streamRoot.id = 'v5-stream-root'
  const streamMount = new FakeEl('div'); streamMount.id = 'v5-s2d-stream-mount'
  const composerInput = new FakeEl('textarea'); composerInput.id = 'v5-c3-input'
  streamRoot.append(streamMount, composerInput)
  const mobileSlot = new FakeEl('div'); mobileSlot.id = 'v6-mobile-mount'; mobileSlot.className = 'v6-mobile-mount hidden'
  const hud = new FakeEl('div'); hud.id = 'voice-hud'
  mounts.append(shellRoot, canvasRoot, swarmRoot, streamRoot, mobileSlot)
  app.appendChild(mounts)
  body.append(app, hud)

  const doc = {
    documentElement, body,
    createElement: (t: string) => new FakeEl(t),
    createElementNS: (_ns: string, t: string) => new FakeEl(t),
    createDocumentFragment: () => new FakeEl('#fragment'),
    createTextNode: (t: string) => new FakeText(t),
    getElementById: (id: string) => (id === 'app' ? app : id === 'voice-hud' ? hud : body.querySelector(`#${id}`)),
    querySelector: (sel: string) => body.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
    addEventListener: (t: string, fn: (e: unknown) => void) => { const a = docL.get(t) ?? []; a.push(fn); docL.set(t, a) },
    removeEventListener: (t: string, fn: (e: unknown) => void) => { docL.set(t, (docL.get(t) ?? []).filter((x) => x !== fn)) },
    dispatchEvent: (e: Record<string, unknown>) => {
      let defaultPrevented = false
      const payload = { get defaultPrevented() { return defaultPrevented }, preventDefault: () => { defaultPrevented = true }, ...e }
      ;(docL.get(String(e.type)) ?? []).forEach((fn) => fn(payload))
      return !defaultPrevented
    },
  }
  const storage = {
    getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
    setItem: (k: string, v: string) => { storageMap.set(k, String(v)) },
    removeItem: (k: string) => { storageMap.delete(k) },
    clear: () => storageMap.clear(),
  }
  const win = {
    innerWidth: 1440,
    innerHeight: 900,
    localStorage: storage,
    visualViewport: { height: 900, addEventListener: vi.fn(), removeEventListener: vi.fn() },
    navigator: { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } },
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    matchMedia: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
    addEventListener: (t: string, fn: (e: unknown) => void) => { const a = winL.get(t) ?? []; a.push(fn); winL.set(t, a) },
    removeEventListener: (t: string, fn: (e: unknown) => void) => { winL.set(t, (winL.get(t) ?? []).filter((x) => x !== fn)) },
    dispatchEvent: (e: Record<string, unknown>) => { (winL.get(String(e.type)) ?? []).forEach((fn) => fn(e)); return true },
  }
  return { doc, win, body, app, mounts, streamRoot, streamMount, storage }
}

function resetState() {
  state.layer = 'workroom'
  state.definition = { id: 'generic-v1', displayName: '小书桌', canvasPolicy: { storefrontEnabled: true } }
  state.me = { authenticated: true, name: '林总', subject: 'usr_lin', isGuest: false }
  state.projects = [
    { id: 'space_a', title: '华东园区交付空间', kind: 'space', status: 'active', fileCount: 2 },
    { id: 'space_b', title: '华南智算投标空间', kind: 'space', status: 'active', fileCount: 1 },
  ]
  state.activeProjectId = 'space_a'
  state.chatProjectId = 'space_a'
  state.previewProjectId = 'space_a'
  state.activeProject = state.projects[0]
  state.previewProject = state.projects[0]
  state.activeSpace = 'repo'
  state.activeFiles = [
    { id: 'f_v2', filename: '技术方案_v2.docx', area: 'deliverables', bytes: 24000, updatedAt: new Date().toISOString(), latestDeliverable: true },
  ]
  state.previewFiles = [...state.activeFiles]
  state.previewArtifacts = [
    { artifactId: 'art_2', fileId: 'f_v2', filename: '技术方案_v2.docx', lifecycleBucket: 'official_deliverable', status: 'ready' },
  ]
  state.events = []
  state.backgroundTasks = []
  state.crossProjectNotifications = []
  state.studioStatus = { state: 'idle', specialists: [] }
  state.pendingDecisions = null
}

function parseCssRules(css: string): Array<{ selector: string; body: string }> {
  const bare = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const rules: Array<{ selector: string; body: string }> = []
  const re = /([^{}@]+)\{([^{}]+)\}/g
  let m: RegExpExecArray | null
  while ((m = re.exec(bare))) {
    const body = m[2]!.trim()
    for (const sel of m[1]!.split(',').map((s) => s.trim()).filter(Boolean)) {
      rules.push({ selector: sel, body })
    }
  }
  return rules
}

function collectGlobalTokenMap(css: string): Map<string, string> {
  const tokens = new Map<string, string>()
  for (const r of parseCssRules(css)) {
    if (r.selector === ':root' || r.selector === 'html[data-skin="v6-white"]') {
      for (const decl of r.body.split(';')) {
        const idx = decl.indexOf(':')
        if (idx <= 0) continue
        const prop = decl.slice(0, idx).trim()
        const val = decl.slice(idx + 1).trim()
        if (prop.startsWith('--')) tokens.set(prop, val)
      }
    }
  }
  return tokens
}

function resolveVarChain(expr: string, tokens: Map<string, string>, depth = 0): string {
  if (depth > 8) return ''
  const trimmed = expr.trim()
  if (!trimmed.startsWith('var(') || !trimmed.endsWith(')')) return trimmed
  const inner = trimmed.slice(4, -1).trim()
  let paren = 0
  let commaIdx = -1
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] === '(') paren += 1
    else if (inner[i] === ')') paren -= 1
    else if (inner[i] === ',' && paren === 0) { commaIdx = i; break }
  }
  const varName = (commaIdx >= 0 ? inner.slice(0, commaIdx) : inner).trim()
  const fallback = commaIdx >= 0 ? inner.slice(commaIdx + 1).trim() : ''
  const hit = tokens.get(varName)
  if (hit) return resolveVarChain(hit, tokens, depth + 1)
  return fallback ? resolveVarChain(fallback, tokens, depth + 1) : ''
}

function relativeLuminance(hex: string): number {
  const clean = hex.replace('#', '')
  const norm = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(norm.slice(i, i + 2), 16) / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
}

function contrastRatio(hexA: string, hexB: string): number {
  const l1 = relativeLuminance(hexA)
  const l2 = relativeLuminance(hexB)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

function cssSpecificity(selector: string): [number, number, number] {
  const clean = selector
    .replace(/:where\([^)]*\)/g, '')
    .replace(/::[a-z-]+/gi, '')
    .trim()
  let ids = 0
  let classes = 0
  let types = 0
  for (const part of clean.split(/[\s>+~]+/).filter(Boolean)) {
    const noAttr = part.replace(/\[[^\]]+\]/g, () => { classes += 1; return '' })
    const noIds = noAttr.replace(/#[a-z0-9_-]+/gi, () => { ids += 1; return '' })
    const noClasses = noIds.replace(/\.[a-z0-9_-]+/gi, () => { classes += 1; return '' })
    const noPseudos = noClasses.replace(/:[a-z-]+(?:\([^)]*\))?/gi, () => { classes += 1; return '' })
    if (/^[a-z][a-z0-9-]*$/i.test(noPseudos)) types += 1
  }
  return [ids, classes, types]
}

function compareSpecificity(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i]! - b[i]!
  return 0
}

describe('D2.30 EU-Dev Live Defects Regression Suite (5 Fixes)', () => {
  beforeEach(() => resetState())
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('Bug 1: Pending Bell auto-fetches /api/container/v1/pending-decisions on mount in real browser runtime even when v5-integration passes { doc: document, win: window }', async () => {
    const env = createEnv()
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({
        items: [
          {
            cardId: 'crd_auto_1',
            projectId: 'space_b',
            projectTitle: '华南智算投标空间',
            cardType: 'approval_gate',
            title: '确认初版报价汇总',
            summary: '需确认 1 项报价',
            seq: 12,
            createdAt: '2026-12-31T08:00:00.000Z',
          },
        ],
      }),
    }))

    vi.stubGlobal('document', env.doc)
    vi.stubGlobal('window', env.win)
    vi.stubGlobal('fetch', fetchSpy)

    // Production browser path: createV5Integration passes { doc: document, win: window } into createV6ShellController
    const integration = createV5Integration(
      {
        v5Shell: { sync: vi.fn(), renderPersonalSpaceInto: vi.fn() },
        workspaceCanvas: { getV5Canvas: () => ({ openFile: vi.fn(), openVersions: vi.fn(), openRigidA4Doc: vi.fn(), getState: () => ({}) }) },
        v5Stream: { syncFromState: vi.fn() },
        v5Extras: { sync: vi.fn(), getActiveOverlay: () => null },
      },
      { doc: env.doc, win: env.win },
    )
    integration.mount()
    await new Promise((r) => setTimeout(r, 15))

    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/container/v1/pending-decisions',
      expect.objectContaining({ credentials: 'same-origin' }),
    )
    expect(env.doc.getElementById('v6-btn-pending-bell')?.dataset.pendingCount).toBe('1')
    expect(env.doc.getElementById('v6-pending-bell-badge')?.textContent).toBe('1')
    integration.destroy()

    // Opt-out guard: explicit autoFetchPending: false prevents auto-fetch even in real browser runtime
    fetchSpy.mockClear()
    state.pendingDecisions = null
    const ctrlNoAuto = createV6ShellController(
      { v5Shell: { sync: vi.fn() } },
      { doc: env.doc, win: env.win, autoFetchPending: false },
    )
    ctrlNoAuto.mount()
    await new Promise((r) => setTimeout(r, 15))
    expect(fetchSpy).not.toHaveBeenCalled()
    ctrlNoAuto.destroy()

    // Synthetic-doc guard: unit tests passing a synthetic doc !== globalThis.document stay deterministic (no surprise fetch)
    fetchSpy.mockClear()
    const syntheticEnv = createEnv()
    const ctrlSynthetic = createV6ShellController(
      { v5Shell: { sync: vi.fn() } },
      { doc: syntheticEnv.doc, win: syntheticEnv.win },
    )
    ctrlSynthetic.mount()
    await new Promise((r) => setTimeout(r, 15))
    expect(fetchSpy).not.toHaveBeenCalled()
    ctrlSynthetic.destroy()
  })

  it('Bug 2: Pending Bell 1st-click popover shows loading state and re-renders IN PLACE once async fetch resolves (and clears cleanly on empty/error)', async () => {
    const env = createEnv()
    let resolvePending!: (val: unknown) => void
    let rejectPending!: (err: Error) => void
    const fetchPendingDecisionsFn = vi.fn(
      () =>
        new Promise((resolve, reject) => {
          resolvePending = resolve
          rejectPending = reject
        }),
    )

    const ctrl = createV6ShellController(
      { v5Shell: { sync: vi.fn() } },
      {
        doc: env.doc,
        win: env.win,
        storageOverride: env.storage,
        fetchPendingDecisionsFn,
        autoFetchPendingDecisions: false,
      },
    )
    ctrl.mount()

    // 1st click while state.pendingDecisions === null -> opens immediately with clean loading copy (NOT stale empty!)
    const bellBtn = env.doc.getElementById('v6-btn-pending-bell')!
    bellBtn.click()
    const popoverBefore = env.doc.getElementById('v6-popover-pending')!
    expect(popoverBefore).not.toBeNull()
    expect(popoverBefore.querySelector('[data-pending-loading="true"]')).not.toBeNull()
    expect(popoverBefore.textContent).toContain('正在获取待确认事项')
    expect(fetchPendingDecisionsFn).toHaveBeenCalledTimes(1)

    // Async fetch resolves with 2 items -> ALREADY-OPEN popover re-renders IN PLACE without needing a 2nd click!
    resolvePending({
      items: [
        {
          cardId: 'crd_live_1',
          projectId: 'space_b',
          projectTitle: '华南智算投标空间',
          cardType: 'clarification_form',
          title: '确认液冷架构参数',
          summary: '2 项必填待确认',
          seq: 8,
          createdAt: '2026-12-31T08:15:00.000Z',
        },
        {
          cardId: 'crd_live_2',
          projectId: 'space_a',
          projectTitle: '华东园区交付空间',
          cardType: 'approval_gate',
          title: '批准初稿编制计划',
          summary: '按三章结构输出',
          seq: 5,
          createdAt: '2026-12-31T08:14:00.000Z',
        },
      ],
    })
    await new Promise((r) => setTimeout(r, 15))

    const popoverAfter = env.doc.getElementById('v6-popover-pending')!
    expect(popoverAfter).toBe(popoverBefore)
    expect(popoverAfter.querySelector('[data-pending-loading="true"]')).toBeNull()
    expect(popoverAfter.querySelectorAll('.v6-pending-item')).toHaveLength(2)
    expect(popoverAfter.textContent).toContain('确认液冷架构参数')
    expect(popoverAfter.textContent).toContain('批准初稿编制计划')
    expect(env.doc.getElementById('v6-pending-bell-badge')?.textContent).toBe('2')

    // Close and verify failed fetch exits loading state cleanly (never stuck spinning)
    env.doc.getElementById('v6-btn-pending-bell')!.click()
    expect(env.doc.getElementById('v6-popover-pending')).toBeNull()
    state.pendingDecisions = null
    env.doc.getElementById('v6-btn-pending-bell')!.click()
    expect(env.doc.getElementById('v6-popover-pending')?.querySelector('[data-pending-loading="true"]')).not.toBeNull()
    rejectPending(new Error('network error'))
    await new Promise((r) => setTimeout(r, 15))
    const popoverErr = env.doc.getElementById('v6-popover-pending')!
    expect(popoverErr.querySelector('[data-pending-loading="true"]')).toBeNull()
    expect(popoverErr.textContent).toContain('当前没有待你拍板的事项')

    ctrl.destroy()
  })

  it('Bug 3: #v6-pending-bell-badge and .v6-cite-peek-error resolve danger tokens at :root / html[data-skin="v6-white"] with contrast >= 4.5:1', async () => {
    const resolvedCss = await readResolvedWebCss()
    const globalTokens = collectGlobalTokenMap(resolvedCss)
    const rules = parseCssRules(resolvedCss)

    // --v6-fault and --v6-fault-ink MUST resolve globally outside .v5-stream-root
    expect(resolveVarChain('var(--v6-fault)', globalTokens)).toMatch(/^#[0-9a-fA-F]{6}$/)
    expect(resolveVarChain('var(--v6-fault-ink)', globalTokens)).toMatch(/^#[0-9a-fA-F]{6}$/)

    const badgeRule = rules.find((r) => r.selector === '.v6-pending-badge')
    expect(badgeRule, 'missing .v6-pending-badge rule').toBeTruthy()
    const bgMatch = badgeRule!.body.match(/\bbackground\s*:\s*([^;]+)/)
    const fgMatch = badgeRule!.body.match(/(?:^|;)\s*color\s*:\s*([^;]+)/)
    expect(bgMatch).toBeTruthy()
    expect(fgMatch).toBeTruthy()

    const resolvedBg = resolveVarChain(bgMatch![1]!, globalTokens)
    const resolvedFg = resolveVarChain(fgMatch![1]!, globalTokens)
    expect(resolvedBg, 'badge background must resolve to solid hex at root').toMatch(/^#[0-9a-fA-F]{6}$/)
    expect(resolvedFg, 'badge text color must resolve to solid hex at root').toMatch(/^#[0-9a-fA-F]{6}$/)
    expect(contrastRatio(resolvedFg, resolvedBg)).toBeGreaterThanOrEqual(4.5)

    // Body-mounted citation peek error also resolves cleanly at root
    const citeErrRule = rules.find((r) => r.selector === '.v6-cite-peek-error')
    expect(citeErrRule).toBeTruthy()
    const citeColorMatch = citeErrRule!.body.match(/\bcolor\s*:\s*([^;]+)/)
    const resolvedCiteErr = resolveVarChain(citeColorMatch![1]!, globalTokens)
    expect(resolvedCiteErr).toMatch(/^#[0-9a-fA-F]{6}$/)
    expect(contrastRatio(resolvedCiteErr, '#FFFFFF')).toBeGreaterThanOrEqual(4.5)
  })

  it('Bug 4: Chat artifact card opens clean centered light-modal preview without mounting blocking .v5-dd-overlay, and 打开完整版 transitions cleanly to full mode', async () => {
    const env = createEnv()
    const openFile = vi.fn()
    const openVersions = vi.fn()
    const diffDrawer = createDeliverableDiffDrawer({
      doc: env.doc,
      win: env.win,
      fetchDiff: vi.fn(async () => ({ status: 'ready', filename: '技术方案_v2.docx', versions: [], lines: [] })),
    })
    const openDeliverableDiff = vi.fn((file: Record<string, unknown>, opts: { projectId?: string } = {}) =>
      diffDrawer.open({ projectId: opts.projectId || 'space_a', file }),
    )

    const integration = createV5Integration(
      {
        v5Shell: { sync: vi.fn(), renderPersonalSpaceInto: vi.fn() },
        workspaceCanvas: {
          openDeliverableDiff,
          getV5Canvas: () => ({ openFile, openVersions, openRigidA4Doc: vi.fn(), getState: () => ({}) }),
        },
        v5Stream: { syncFromState: vi.fn() },
        v5Extras: { sync: vi.fn(), getActiveOverlay: () => null },
      },
      { doc: env.doc, win: env.win },
    )
    integration.mount()
    const v6Shell = integration.getModuleHandles().v6Shell

    const stream = createS2dStream({
      mountEl: env.streamMount,
      offscreenHostEl: env.streamRoot,
      doc: env.doc,
      win: env.win,
      storageOverride: env.storage,
      onOpenFileDrawer: (detail: Record<string, unknown>) => {
        env.win.dispatchEvent({ type: 'ar:open-preview-drawer', detail })
      },
    })!

    stream.sync({
      projectId: 'space_a',
      projectTitle: '华东园区交付空间',
      events: [
        { seq: 1, createdAt: '2026-12-31T08:00:00.000Z', actor: { role: 'customer' }, payload: { kind: 'text', body: '更新技术方案' } },
        {
          seq: 2,
          createdAt: '2026-12-31T08:00:05.000Z',
          actor: { role: 'agent', name: '主助理' },
          payload: {
            kind: 'text',
            body: '已更新技术方案至 v2。',
            fileReceipts: [{ action: 'write', fileId: 'f_v2', filename: '技术方案_v2.docx', summary: 'v2' }],
          },
        },
      ],
    })

    // Click real .v6-artifact-card in chat -> centered light-modal preview, ZERO .v5-dd-overlay!
    const card = env.streamMount.querySelector('.v6-artifact-card')!
    expect(card).not.toBeNull()
    card.click()
    await Promise.resolve()

    const drawer = env.doc.getElementById('v6-doc-drawer')!
    expect(v6Shell.isDrawerOpen()).toBe(true)
    expect(v6Shell.getDrawerState().presentation).toBe('light-modal')
    expect(v6Shell.getDrawerState().viewMode).toBe('read')
    expect(drawer.classList.contains('is-light-modal')).toBe(true)
    expect(openFile).toHaveBeenCalledWith(expect.objectContaining({ id: 'f_v2' }), expect.any(Object))
    expect(openDeliverableDiff).not.toHaveBeenCalled()
    expect(env.body.querySelector('.v5-dd-overlay')).toBeNull()

    // Clicking 打开完整版 upgrades smoothly into full editor mode (unobstructed!)
    const expandBtn = env.doc.getElementById('v6-drawer-expand-full')!
    expect(expandBtn.textContent).toContain('打开完整版')
    expandBtn.click()
    expect(v6Shell.getDrawerState().presentation).toBe('full')
    expect(drawer.classList.contains('is-full-editor')).toBe(true)
    expect(drawer.classList.contains('is-light-modal')).toBe(false)
    expect(env.body.querySelector('.v5-dd-overlay')).toBeNull()

    // Even if an explicit event dispatches { mode: 'diff', source: 'artifact-card' }, light-modal STILL refuses to stack .v5-dd-overlay!
    v6Shell.closePreviewDrawer()
    openFile.mockClear()
    openDeliverableDiff.mockClear()
    env.win.dispatchEvent({
      type: 'ar:open-preview-drawer',
      detail: { projectId: 'space_a', fileId: 'f_v2', filename: '技术方案_v2.docx', mode: 'diff', source: 'artifact-card' },
    })
    env.win.dispatchEvent({
      type: 'xuzhang:canvas-focus',
      detail: { projectId: 'space_a', view: 'doc', fileId: 'f_v2', basename: '技术方案_v2.docx', mode: 'diff', source: 'artifact-card' },
    })
    await Promise.resolve()
    expect(v6Shell.getDrawerState().presentation).toBe('light-modal')
    expect(v6Shell.getDrawerState().viewMode).toBe('read')
    expect(openFile).toHaveBeenCalledTimes(1)
    expect(openDeliverableDiff).not.toHaveBeenCalled()
    expect(env.body.querySelector('.v5-dd-overlay')).toBeNull()

    // Clicking `变更对比` from inside light-modal upgrades out of light-modal into full mode FIRST and renders inline pure-white compare pane (ZERO .v5-dd-overlay!)
    env.doc.getElementById('v6-drawer-mode-compare')!.click()
    await Promise.resolve()
    expect(v6Shell.getDrawerState().presentation).toBe('full')
    expect(drawer.classList.contains('is-light-modal')).toBe(false)
    expect(openDeliverableDiff).not.toHaveBeenCalled()
    expect(env.body.querySelector('.v5-dd-overlay')).toBeNull()
    expect(env.doc.getElementById('v6-drawer-compare-pane')?.classList.contains('hidden')).toBe(false)

    diffDrawer.destroy()
    stream.destroy()
    integration.destroy()
  })

  it('Bug 5: Mobile personalization controls strictly beat .v6m-shell button/input/textarea (0,1,1) reset specificity', async () => {
    const manifest = await readFile(path.join(WEB_DIR, 'styles.css'), 'utf8')
    const imports = listCssImports(manifest)
    expect(imports.indexOf('./styles/features/v6-mobile/personalization.css')).toBeGreaterThan(
      imports.indexOf('./styles/features/v6-mobile/index.css'),
    )

    const persCss = await readFile(path.join(WEB_DIR, 'styles/features/v6-mobile/personalization.css'), 'utf8')
    expect(persCss.toLowerCase()).not.toContain('backdrop-filter')
    expect(persCss.endsWith('\n')).toBe(true)

    const resetSpec = cssSpecificity('.v6m-shell button')
    expect(resetSpec).toEqual([0, 1, 1])

    const rules = parseCssRules(persCss)
    const requiredControls: Array<{ className: string; expectedProps: RegExp[] }> = [
      { className: '.v6m-chat-heading-btn', expectedProps: [/\bpadding\s*:/, /\bcolor\s*:/] },
      { className: '.v6m-pers-back', expectedProps: [/\bcolor\s*:/, /\bpadding\s*:/] },
      { className: '.v6m-pers-save', expectedProps: [/\bbackground\s*:/, /\bcolor\s*:/, /\bpadding\s*:/] },
      { className: '.v6m-pers-pill', expectedProps: [/\bborder\s*:/, /\bbackground\s*:/, /\bpadding\s*:/, /\bcolor\s*:/] },
      { className: '.v6m-pers-pill.is-active', expectedProps: [/\bborder-color\s*:/, /\bbackground\s*:/, /\bcolor\s*:/] },
      { className: '.v6m-pers-input', expectedProps: [/\bborder\s*:/, /\bbackground\s*:/, /\bpadding\s*:/, /\bcolor\s*:/] },
      { className: '.v6m-pers-textarea', expectedProps: [/\bborder\s*:/, /\bbackground\s*:/, /\bpadding\s*:/, /\bcolor\s*:/] },
      { className: '.v6m-pers-reset', expectedProps: [/\bbackground\s*:/, /\bcolor\s*:/] },
    ]

    for (const ctrl of requiredControls) {
      const matching = rules.filter((r) => r.selector.endsWith(ctrl.className))
      expect(matching.length, `missing rule for ${ctrl.className}`).toBeGreaterThan(0)
      for (const propRe of ctrl.expectedProps) {
        const provider = matching.find((r) => propRe.test(r.body))
        expect(provider, `${ctrl.className} missing declaration ${propRe}`).toBeTruthy()
        expect(
          compareSpecificity(cssSpecificity(provider!.selector), resetSpec),
          `selector "${provider!.selector}" (${cssSpecificity(provider!.selector)}) must beat .v6m-shell button (${resetSpec})`,
        ).toBeGreaterThan(0)
      }
    }
  })
})
