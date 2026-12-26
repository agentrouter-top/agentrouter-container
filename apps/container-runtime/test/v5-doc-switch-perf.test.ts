import http from 'node:http'
import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BID_DELIVERY_RECIPE_V1 } from '@agentrouter-top/container-protocol'
import { serveByteStreamWithRange } from '../server/routes/streaming.ts'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createCanvasDataCache } from '../web/features/v5-canvas/cache.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV5CanvasController } from '../web/features/v5-canvas/index.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { paginateMarkdownByDomMeasurement, mountRigidA4Viewer } from '../web/features/v5-canvas/a4-paper-viewer.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { mountV5SpreadsheetViewer } from '../web/features/v5-canvas/sheet-code-viewers.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV5ShellController } from '../web/features/v5-shell/index.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV5Integration } from '../web/features/v5-integration.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { setActiveLeftTab, setActiveSpace, state, syncChatAndPreviewProject } from '../web/modules/state.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
  syncChatAndPreviewProject({ project: null, files: [], annotations: [], masterDoc: null })
  state.projects = []
  state.personalSpaceFiles = []
  state.personalSpaceGroups = []
  state.personalSpaceLooseFiles = []
  state.activePreviewFile = null
  state.activeReadme = null
  state.activeSpace = 'repo'
  state.activeLeftTab = 'brief'
  state.railCollapsed = false
  state.railSearchQuery = ''
  state.layer = 'workroom'
  state.viewMode = 'workroom'
  state.definition = BID_DELIVERY_RECIPE_V1
})

// ---- Minimal Layout-Instrumented & Bubbling DOM Harness ----

class PerfTextNode {
  nodeType = 3
  textContent: string
  parentNode: PerfEl | null = null
  constructor(txt: string) { this.textContent = String(txt) }
}

class PerfClassList {
  private set = new Set<string>()
  sync(str: string) { this.set = new Set(String(str || '').split(/\s+/).filter(Boolean)) }
  add(...t: string[]) { for (const x of t) if (x) this.set.add(x) }
  remove(...t: string[]) { for (const x of t) this.set.delete(x) }
  toggle(t: string, f?: boolean) { const next = f !== undefined ? Boolean(f) : !this.set.has(t); if (next) this.set.add(t); else this.set.delete(t); return next }
  contains(t: string) { return this.set.has(t) }
  toString() { return Array.from(this.set).join(' ') }
}

class PerfFrag {
  nodeType = 11
  childNodes: Array<PerfEl | PerfTextNode> = []
  appendChild<T extends PerfEl | PerfTextNode>(n: T): T { this.childNodes.push(n); return n }
  append(...ns: Array<PerfEl | PerfTextNode | string>) { for (const n of ns) this.appendChild(typeof n === 'string' ? new PerfTextNode(n) : n) }
}

class PerfStyle {
  [key: string]: unknown
  private map = new Map<string, string>()
  setProperty(k: string, v: string) { this.map.set(k, String(v)); this[k] = String(v) }
  getPropertyValue(k: string) { return this.map.get(k) ?? '' }
}

interface LayoutTracker {
  dirty: boolean
  layoutCount: number
  tdClickListeners: number
  tbodyClickListeners: number
}

class PerfEl {
  nodeType = 1
  tagName: string
  id = ''; type = ''; href = ''; target = ''; rel = ''; title = ''; value = ''; src = ''; alt = ''
  hidden = false; disabled = false
  scrollTop = 0; scrollLeft = 0; clientWidth = 720; clientHeight = 0; offsetWidth = 720
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style = new PerfStyle()
  childNodes: Array<PerfEl | PerfTextNode> = []
  parentNode: PerfEl | null = null
  classList = new PerfClassList()
  private listeners = new Map<string, Array<(e: unknown) => void>>()
  private _text = ''
  private tracker: LayoutTracker
  private layoutEnabled: boolean

  constructor(tag: string, tracker: LayoutTracker, layoutEnabled = false) {
    this.tagName = tag.toUpperCase()
    this.tracker = tracker
    this.layoutEnabled = layoutEnabled
  }

  get firstChild(): PerfEl | PerfTextNode | null { return this.childNodes[0] ?? null }
  get className() { return this.classList.toString() }
  set className(v: string) { this.classList.sync(v) }
  get textContent(): string { return this.childNodes.length === 0 ? this._text : this.childNodes.map((c) => c.textContent).join('') }
  set textContent(v: string) { this._text = String(v ?? ''); this.childNodes = []; this.tracker.dirty = true }

  private recordLayoutRead() {
    if (this.layoutEnabled && this.tracker.dirty) {
      this.tracker.layoutCount += 1
      this.tracker.dirty = false
    }
  }

  private simHeight(): number {
    if (!this.layoutEnabled) return 0
    if (this.tagName === 'TR') return Math.max(36, Math.ceil(this.textContent.length / 36) * 20 + 16)
    if (this.tagName === 'THEAD' || this.tagName === 'TBODY') return this.childNodes.reduce((s, c) => s + (c instanceof PerfEl ? c.simHeight() : 0), 0)
    if (this.tagName === 'TABLE') return 28 + this.childNodes.reduce((s, c) => s + (c instanceof PerfEl ? c.simHeight() : 0), 0)
    if (this.tagName === 'LI') return Math.max(1, Math.ceil(this.textContent.length / 40)) * 24 + 6
    if (this.tagName === 'UL' || this.tagName === 'OL') return 14 + this.childNodes.reduce((s, c) => s + (c instanceof PerfEl ? c.simHeight() : 0), 0)
    if (this.tagName === 'PRE') return Math.max(1, this.textContent.split('\n').length) * 20 + 36
    if (this.tagName === 'H1') return 58
    if (this.tagName === 'H2') return 54
    if (this.tagName === 'H3' || this.tagName === 'H4') return 42
    if (this.tagName === 'HR') return 32
    if (this.tagName === 'P') return Math.max(1, Math.ceil(this.textContent.length / 42)) * 24 + 14
    if (this.classList.contains('v5-a4-running-head')) return 44
    if (this.classList.contains('v5-a4-running-foot')) return 40
    if (this.classList.contains('v5-a4-callout')) return Math.max(1, Math.ceil(this.textContent.length / 38)) * 22 + 30
    return this.childNodes.reduce((s, c) => s + (c instanceof PerfEl ? c.simHeight() : 0), 0)
  }

  get scrollHeight(): number { this.recordLayoutRead(); return this.simHeight() }
  get offsetHeight(): number { this.recordLayoutRead(); return this.simHeight() }
  getBoundingClientRect() { this.recordLayoutRead(); return { top: 0, left: 0, width: this.clientWidth, height: this.simHeight() || 32 } }

  setAttribute(name: string, val: string) {
    this.attributes.set(name, String(val))
    if (name === 'id') this.id = String(val)
    if (name === 'class') this.classList.sync(String(val))
    if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())] = String(val)
  }
  getAttribute(name: string) { return name === 'class' ? this.className : (this.attributes.get(name) ?? null) }

  appendChild<T extends PerfEl | PerfTextNode | PerfFrag>(n: T): T {
    this.tracker.dirty = true
    if (n instanceof PerfFrag) {
      for (const ch of n.childNodes) this.appendChild(ch)
      n.childNodes = []
      return n
    }
    if (n.parentNode) n.parentNode.removeChild(n)
    n.parentNode = this
    this.childNodes.push(n)
    return n
  }
  prepend(n: PerfEl | PerfTextNode) {
    this.tracker.dirty = true
    if (n.parentNode) n.parentNode.removeChild(n)
    n.parentNode = this
    this.childNodes.unshift(n)
  }
  insertBefore(n: PerfEl | PerfTextNode, ref: PerfEl | PerfTextNode | null) {
    this.tracker.dirty = true
    if (n.parentNode) n.parentNode.removeChild(n)
    n.parentNode = this
    if (!ref) { this.childNodes.push(n); return n }
    const idx = this.childNodes.indexOf(ref)
    if (idx < 0) this.childNodes.push(n)
    else this.childNodes.splice(idx, 0, n)
    return n
  }
  append(...ns: Array<PerfEl | PerfTextNode | PerfFrag | string>) { for (const n of ns) this.appendChild(typeof n === 'string' ? new PerfTextNode(n) : n) }
  removeChild(n: PerfEl | PerfTextNode) {
    this.tracker.dirty = true
    const idx = this.childNodes.indexOf(n)
    if (idx >= 0) this.childNodes.splice(idx, 1)
    n.parentNode = null
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this) }
  replaceChildren(...ns: Array<PerfEl | PerfTextNode | PerfFrag | string>) {
    this.tracker.dirty = true
    for (const ch of this.childNodes) ch.parentNode = null
    this.childNodes = []; this._text = ''; this.append(...ns)
  }

  addEventListener(type: string, fn: (e: unknown) => void) {
    if (type === 'click') {
      if (this.tagName === 'TD') this.tracker.tdClickListeners += 1
      if (this.tagName === 'TBODY') this.tracker.tbodyClickListeners += 1
    }
    const arr = this.listeners.get(type) ?? []; arr.push(fn); this.listeners.set(type, arr)
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    const arr = this.listeners.get(type) ?? []; const i = arr.indexOf(fn); if (i >= 0) arr.splice(i, 1)
  }
  dispatchEvent(evt: { type: string; target?: unknown; relatedTarget?: unknown; [k: string]: unknown }) {
    let stopped = false
    const eventObj = { preventDefault() {}, stopPropagation() { stopped = true }, target: this, ...evt }
    let cur: PerfEl | null = this
    while (cur && !stopped) {
      for (const fn of [...(cur.listeners.get(evt.type) ?? [])]) fn(eventObj)
      if (evt.type !== 'click' && evt.type !== 'mouseover' && evt.type !== 'mouseout') break
      cur = cur.parentNode
    }
    return true
  }
  click() { if (!this.disabled) this.dispatchEvent({ type: 'click', target: this }) }

  private matchesCompound(sel: string): boolean {
    let rest = sel.trim()
    if (!rest) return false
    const tagMatch = rest.match(/^([a-z0-9_-]+)/i)
    if (tagMatch) { if (this.tagName.toLowerCase() !== tagMatch[1]!.toLowerCase()) return false; rest = rest.slice(tagMatch[0].length) }
    const idMatch = rest.match(/#([a-z0-9_-]+)/i)
    if (idMatch) { if (this.id !== idMatch[1]) return false; rest = rest.replace(idMatch[0], '') }
    for (const m of rest.matchAll(/\.([a-z0-9_-]+)/gi)) if (!this.classList.contains(m[1]!)) return false
    for (const m of rest.matchAll(/\[([a-z0-9_-]+)(?:="([^"]*)")?\]/gi)) {
      const a = m[1] || ''; const v = m[2]
      const actual = a.startsWith('data-') ? this.dataset[a.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())] : this.attributes.get(a)
      if (actual === undefined || (v !== undefined && actual !== v)) return false
    }
    return true
  }
  querySelectorAll(selector: string): PerfEl[] {
    const out: PerfEl[] = []
    for (const rawPart of selector.split(',')) {
      const chain = rawPart.trim().split(/\s+/).filter(Boolean)
      if (chain.length === 0) continue
      const findMatch = (root: PerfEl, simple: string): PerfEl[] => {
        const hits: PerfEl[] = []
        const walk = (n: PerfEl) => {
          for (const ch of n.childNodes) {
            if (ch instanceof PerfEl) { if (ch.matchesCompound(simple)) hits.push(ch); walk(ch) }
          }
        }
        walk(root)
        return hits
      }
      let curRoots: PerfEl[] = [this]
      for (const step of chain) {
        const next = new Set<PerfEl>()
        for (const r of curRoots) for (const hit of findMatch(r, step)) next.add(hit)
        curRoots = Array.from(next)
      }
      for (const h of curRoots) if (!out.includes(h)) out.push(h)
    }
    return out
  }
  querySelector(sel: string): PerfEl | null { return this.querySelectorAll(sel)[0] ?? null }
}

function installPerfDomEnv({ layoutEnabled = false } = {}) {
  state.layer = 'workroom'
  state.viewMode = 'workroom'
  state.definition = BID_DELIVERY_RECIPE_V1
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevRO = globalThis.ResizeObserver
  const tracker: LayoutTracker = { dirty: true, layoutCount: 0, tdClickListeners: 0, tbodyClickListeners: 0 }
  const docListeners = new Map<string, Array<(e: unknown) => void>>()
  const winListeners = new Map<string, Array<(e: unknown) => void>>()
  const dispatched: Array<{ type: string; detail?: unknown }> = []

  const body = new PerfEl('body', tracker, layoutEnabled)
  const doc = {
    body,
    documentElement: new PerfEl('html', tracker, layoutEnabled),
    activeElement: null as PerfEl | null,
    createElement: (tag: string) => new PerfEl(tag, tracker, layoutEnabled),
    createElementNS: (_ns: string, tag: string) => new PerfEl(tag, tracker, layoutEnabled),
    createTextNode: (t: string) => new PerfTextNode(t),
    createDocumentFragment: () => new PerfFrag(),
    getElementById: (id: string) => body.querySelector(`#${id}`),
    querySelector: (sel: string) => body.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
    addEventListener: (t: string, fn: (e: unknown) => void) => { const a = docListeners.get(t) ?? []; a.push(fn); docListeners.set(t, a) },
    removeEventListener: (t: string, fn: (e: unknown) => void) => { docListeners.set(t, (docListeners.get(t) ?? []).filter((x) => x !== fn)) },
    dispatchEvent: (e: { type: string }) => { for (const fn of [...(docListeners.get(e.type) ?? [])]) fn(e); return true },
  }

  const win = {
    innerWidth: 1440,
    innerHeight: 900,
    location: { origin: 'https://dev-app.agentrouter.art', href: 'https://dev-app.agentrouter.art/', pathname: '/', search: '', hash: '' },
    addEventListener: (t: string, fn: (e: unknown) => void) => { const a = winListeners.get(t) ?? []; a.push(fn); winListeners.set(t, a) },
    removeEventListener: (t: string, fn: (e: unknown) => void) => { winListeners.set(t, (winListeners.get(t) ?? []).filter((x) => x !== fn)) },
    dispatchEvent: (e: { type: string; detail?: unknown }) => {
      dispatched.push({ type: e.type, detail: e.detail })
      for (const fn of [...(winListeners.get(e.type) ?? [])]) fn(e)
      return true
    },
  }

  // Mount complete V5 workroom anchors
  const appEl = doc.createElement('div'); appEl.id = 'app'
  const mountsEl = doc.createElement('div'); mountsEl.id = 'v5-workroom-mounts'
  const shellRoot = doc.createElement('div'); shellRoot.id = 'v5-shell-root'
  for (const id of [
    'v5-shell-topbar-mount', 'v5-shell-rail-mount', 'v5-shell-identity-dialog-mount',
    'v5-shell-account-popover-mount', 'v5-shell-notify-popover-mount', 'v5-shell-confirm-popover-mount',
  ]) { const n = doc.createElement('div'); n.id = id; shellRoot.appendChild(n) }

  const canvasRoot = doc.createElement('div'); canvasRoot.id = 'v5-canvas-root'
  const subbarEl = doc.createElement('div'); subbarEl.id = 'v5-canvas-subbar-mount'
  const viewportEl = doc.createElement('div'); viewportEl.id = 'v5-canvas-viewport-mount'
  const toastEl = doc.createElement('div'); toastEl.id = 'v5-canvas-toast-mount'
  canvasRoot.append(subbarEl, viewportEl, toastEl)

  const swarmRoot = doc.createElement('div'); swarmRoot.id = 'v5-swarm-root'
  const streamRoot = doc.createElement('div'); streamRoot.id = 'v5-stream-root'
  mountsEl.append(shellRoot, canvasRoot, swarmRoot, streamRoot)
  appEl.appendChild(mountsEl)
  body.appendChild(appEl)

  ;(globalThis as unknown as { document: unknown }).document = doc
  ;(globalThis as unknown as { window: unknown }).window = win
  ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class { observe() {} disconnect() {} }

  const restore = () => {
    ;(globalThis as unknown as { document: unknown }).document = prevDoc
    ;(globalThis as unknown as { window: unknown }).window = prevWin
    ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = prevRO
  }
  cleanups.push(restore)
  return { doc, win, tracker, dispatched, appEl, canvasRoot, subbarEl, viewportEl, toastEl, restore }
}

describe('60fps Document-Switching Smoothness & Zero-Jank Optimizations (PR #82)', () => {
  it('1. Fix #1 (P0): eliminates Phantom V4 double-viewer openFileInWorkspaceCanvas calls in V5 mode while preserving non-V5 fallback', () => {
    const env = installPerfDomEnv()
    const legacyV4OpenSpy = vi.fn()
    const repo = { id: 'prj_no_v4', title: '零双开测试仓', latestVersion: 'v1.0', status: 'in_progress' }
    state.projects = [repo]
    syncChatAndPreviewProject({
      project: repo,
      files: [
        { id: 'f_docx', area: 'deliverables', path: '正式交付/附录G.docx', filename: '附录G.docx' },
        { id: 'f_xlsx', area: 'deliverables', path: '正式交付/附录E.xlsx', filename: '附录E.xlsx' },
        { id: 'f_pdf', area: 'deliverables', path: '正式交付/评审证明.pdf', filename: '评审证明.pdf' },
      ],
    })

    const shell = createV5ShellController(
      { openFileInWorkspaceCanvas: legacyV4OpenSpy },
      { doc: env.doc, win: env.win },
    )
    shell.mount()
    expect(env.appEl.classList.contains('v5-shell-active')).toBe(true)

    // Clicking DOCX, XLSX, PDF in V5 mode triggers 0 legacy V4 double-viewer opens!
    env.doc.querySelector('[data-file-id="f_docx"]')?.click()
    env.doc.querySelector('[data-file-id="f_xlsx"]')?.click()
    env.doc.querySelector('[data-file-id="f_pdf"]')?.click()
    expect(legacyV4OpenSpy).not.toHaveBeenCalled()
    expect(env.dispatched.filter((e) => e.type === 'xuzhang:canvas-focus')).toHaveLength(3)

    // Non-V5 recipe (sheet plugin) still safely delegates to legacy canvas
    state.definition = { ...BID_DELIVERY_RECIPE_V1, canvasPluginId: 'sheet' }
    shell.sync()
    shell.selectFilePreview({ id: 'f_xlsx', filename: '附录E.xlsx' }, 'repo')
    expect(legacyV4OpenSpy).toHaveBeenCalledTimes(1)

    shell.destroy()
  })

  it('2. Fix #2 (P0): Keep-Alive LRU Pool (6 slots) + 48MB Shared Data Cache yields 0-fetch warm switches, preserves scrollTop, evicts LRU, and invalidates on file_updated', async () => {
    const env = installPerfDomEnv()
    const files = Array.from({ length: 8 }, (_, i) => ({
      id: `f_md_${i + 1}`,
      area: 'deliverables',
      path: `正式交付/doc-${i + 1}.md`,
      filename: `doc-${i + 1}.md`,
      sha256: `sha_doc_${i + 1}`,
      version: 'v1.0',
    }))
    syncChatAndPreviewProject({ project: { id: 'prj_lru', title: '缓存仓', latestVersion: 'v1.0' }, files, annotations: [] })

    const fetchCounts = new Map<string, number>()
    const ctrl = createV5CanvasController({
      rootEl: env.canvasRoot, subbarEl: env.subbarEl, viewportEl: env.viewportEl, toastEl: env.toastEl,
      maxKeepAliveSlots: 6,
      apiClient: {
        fetchFileText: vi.fn(async (_pid: string, fid: string) => {
          fetchCounts.set(fid, (fetchCounts.get(fid) ?? 0) + 1)
          return `# 文档 ${fid}\n\n正文内容 ${fid}。`
        }),
        fetchFileArrayBuffer: vi.fn(async () => new Uint8Array([1, 2, 3]).buffer),
        buildFileDownloadUrl: (_p: string, fid: string) => `/dl/${fid}`,
      },
    })

    // Cold open Doc 1 & set scrollTop = 420
    await ctrl.openRigidA4Doc(files[0], { projectId: 'prj_lru' })
    const doc1Shell = env.viewportEl.querySelector('.v5-a4-shell')!
    const doc1Desk = env.viewportEl.querySelector('.v5-a4-desk')!
    doc1Desk.scrollTop = 420
    expect(fetchCounts.get('f_md_1')).toBe(1)

    // Switch to Doc 2 -> Doc 1 stays parked (hidden) inside #v5-canvas-viewport-mount
    await ctrl.openRigidA4Doc(files[1], { projectId: 'prj_lru' })
    expect(env.viewportEl.querySelectorAll('.v5-canvas-slot')).toHaveLength(2)
    expect(env.viewportEl.querySelectorAll('.v5-canvas-slot.is-parked')).toHaveLength(1)

    // Warm return to Doc 1 -> 0 network fetches, exact same DOM node reused, scrollTop === 420 preserved!
    await ctrl.openRigidA4Doc(files[0], { projectId: 'prj_lru' })
    expect(fetchCounts.get('f_md_1')).toBe(1)
    expect(env.viewportEl.querySelector('.v5-a4-shell')).toBe(doc1Shell)
    expect(env.viewportEl.querySelector('.v5-a4-desk')?.scrollTop).toBe(420)
    expect(ctrl.getCacheStats().pool.warmHits).toBe(1)

    // Open Docs 3..8 (exceeding 6 slots) -> pool stays capped at 6 slots & evicts oldest
    for (let i = 2; i < 8; i += 1) {
      await ctrl.openRigidA4Doc(files[i], { projectId: 'prj_lru' })
    }
    expect(ctrl.getCacheStats().pool.size).toBe(6)
    expect(ctrl.getCacheStats().pool.evictions).toBeGreaterThanOrEqual(2)

    // Revisit evicted Doc 2 -> still hits 48MB shared dataCache (0 extra HTTP fetch!)
    await ctrl.openRigidA4Doc(files[1], { projectId: 'prj_lru' })
    expect(fetchCounts.get('f_md_2')).toBe(1)

    // Emit file_updated for f_md_1 -> invalidates both slot & dataCache, forcing fresh fetch on next open
    env.win.dispatchEvent({ type: 'xuzhang:v5-state-sync', detail: { kind: 'file_updated', projectId: 'prj_lru', fileId: 'f_md_1' } })
    await ctrl.openRigidA4Doc(files[0], { projectId: 'prj_lru' })
    expect(fetchCounts.get('f_md_1')).toBe(2)

    // Verify ArrayBuffer safe cloning in createCanvasDataCache (mutating returned buffer never mutates cache)
    const dc = createCanvasDataCache({ maxBytes: 1024 * 1024, maxEntries: 4 })
    const orig = new Uint8Array([10, 20, 30, 40]).buffer
    dc.set('k_buf', orig, { fileId: 'f1', projectId: 'p1' })
    const copy1 = new Uint8Array(dc.get('k_buf') as ArrayBuffer)
    copy1[0] = 99
    const copy2 = new Uint8Array(dc.get('k_buf') as ArrayBuffer)
    expect(copy2[0]).toBe(10)

    ctrl.destroy()
  })

  it('3. Fix #3 (P0): single-pass batched MD A4 pagination triggers <= 2 Layouts (vs 179 thrash), preserves续表/<ol start>, and reuses pre-built DOM nodes', () => {
    const env = installPerfDomEnv({ layoutEnabled: true })
    // Generate realistic 16-table ~35KB report (comparable to live 40.5KB MD #1)
    const sections = Array.from({ length: 16 }, (_, s) => [
      `## ${s + 1}.1 核验维度 ${s + 1}`,
      '',
      `第 ${s + 1} 节详细说明：依据等保三级与供应链合规基线要求，逐项核查全部技术条款并形成完整闭环台账。`,
      '',
      '| 序号 | 检查项 | 状态 | 问题描述与整改要求 |',
      '| :-: | :--- | :-: | :--- |',
      ...Array.from({ length: 12 }, (_, r) =>
        `| ${r + 1} | 条款 ${s + 1}.${r + 1} | 缺口 | 第 ${s + 1}.${r + 1} 项需要跨页自动续表并保留表头与列宽比例，绝不能出现截断。 |`,
      ),
      '',
    ].join('\n'))
    const bigMd = `# 验收齐套综合诊断报告\n\n${sections.join('\n')}`

    env.tracker.layoutCount = 0
    env.tracker.dirty = true
    const pages = paginateMarkdownByDomMeasurement(bigMd, { docTitle: '诊断报告', budgetPx: 760 })
    const paginationLayouts = env.tracker.layoutCount

    expect(pages).not.toBeNull()
    expect(pages!.length).toBeGreaterThanOrEqual(10)
    // SINGLE batched layout pass (1 Layout vs 179 interleaved Layouts!)
    expect(paginationLayouts).toBeLessThanOrEqual(2)
    expect(env.doc.body.querySelector('.v5-a4-measure-mirror')).toBeNull()

    // Verify continuation tables keep cloned <thead> + `（续表）` and pre-built `_domNode` references!
    const allTables = pages!.flatMap((p: { blocks: Array<{ type: string; isContinuation?: boolean; _domNode?: PerfEl }> }) =>
      p.blocks.filter((b) => b.type === 'table'),
    )
    expect(allTables.some((t: { isContinuation?: boolean }) => t.isContinuation)).toBe(true)
    const firstPrebuiltTblNode = allTables[0]._domNode
    expect(firstPrebuiltTblNode).toBeTruthy()

    // Mounting into Rigid A4 Viewer moves the exact pre-built DOM node directly onto `.v5-a4-page`!
    const host = env.doc.createElement('div')
    env.tracker.layoutCount = 0
    const viewer = mountRigidA4Viewer(host, { filename: '诊断报告.md', pages })
    expect(host.querySelector('table.v5-a4-table')).toBe(firstPrebuiltTblNode)
    expect(host.querySelector('.v5-a4-cont-badge')?.textContent).toBe('（续表）')
    // Total mount layouts (enforceZeroTruncationHeight batched read-then-write + applyScale) stays <= 2!
    expect(env.tracker.layoutCount).toBeLessThanOrEqual(2)
    viewer.destroy()
  })

  it('4. Fix #4 (P0): serveByteStreamWithRange emits ETag + Cache-Control + 304 Not Modified + Gzip (>1KB text) while keeping binary & 206 Range intact', async () => {
    const mdBytes = Buffer.from('# 大型技术方案\n\n' + '核心架构合规核验与性能压测明细段落说明。'.repeat(260), 'utf8')
    const smallBytes = Buffer.from('tiny text < 1KB', 'utf8')
    const pdfBytes = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(4096, 0x41)])
    let billedBytes = 0

    const srv = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      const onSend = async (n: number) => { billedBytes += n }
      if (url.pathname === '/md') {
        await serveByteStreamWithRange(req, res, req.method || 'GET', url, { filename: '方案.md', mimeType: 'text/markdown; charset=utf-8', sha256: 'sha_md_123' }, mdBytes, onSend)
      } else if (url.pathname === '/small') {
        await serveByteStreamWithRange(req, res, req.method || 'GET', url, { filename: 'tiny.txt', mimeType: 'text/plain', sha256: 'sha_small' }, smallBytes, onSend)
      } else {
        await serveByteStreamWithRange(req, res, req.method || 'GET', url, { filename: 'doc.pdf', mimeType: 'application/pdf', sha256: 'sha_pdf' }, pdfBytes, onSend)
      }
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
    const port = (srv.address() as { port: number }).port
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())))

    const rawReq = (reqPath: string, headers: Record<string, string> = {}) =>
      new Promise<{ status: number; headers: http.IncomingHttpHeaders; buf: Buffer }>((resolve, reject) => {
        const r = http.request({ hostname: '127.0.0.1', port, path: reqPath, method: 'GET', headers, agent: false }, (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, buf: Buffer.concat(chunks) }))
        })
        r.on('error', reject); r.end()
      })

    // 4a. Compressible >1KB Markdown with Accept-Encoding: gzip -> gzipped + ETag + Cache-Control + Content-Disposition
    const r1 = await rawReq('/md', { 'Accept-Encoding': 'gzip' })
    expect(r1.status).toBe(200)
    expect(r1.headers['content-encoding']).toBe('gzip')
    expect(r1.headers['etag']).toBe('"sha_md_123"')
    expect(r1.headers['cache-control']).toBe('private, max-age=300, must-revalidate')
    expect(r1.headers['vary']).toBe('Accept-Encoding')
    expect(String(r1.headers['content-disposition'])).toContain('attachment;')
    expect(r1.buf.byteLength).toBeLessThan(mdBytes.byteLength * 0.25)
    expect(gunzipSync(r1.buf).toString('utf8')).toBe(mdBytes.toString('utf8'))

    // 4b. Conditional If-None-Match -> HTTP 304 Not Modified & 0 extra billed bytes!
    const billedBefore304 = billedBytes
    const r304 = await rawReq('/md', { 'Accept-Encoding': 'gzip', 'If-None-Match': '"sha_md_123"' })
    expect(r304.status).toBe(304)
    expect(r304.buf.byteLength).toBe(0)
    expect(billedBytes).toBe(billedBefore304)

    // 4c. Small text (<1KB) & binary PDF are NOT gzipped, still emit ETag + Cache-Control
    const rSmall = await rawReq('/small', { 'Accept-Encoding': 'gzip' })
    expect(rSmall.status).toBe(200)
    expect(rSmall.headers['content-encoding']).toBeUndefined()
    expect(rSmall.headers['etag']).toBe('"sha_small"')

    const rPdf = await rawReq('/pdf', { 'Accept-Encoding': 'gzip' })
    expect(rPdf.status).toBe(200)
    expect(rPdf.headers['content-encoding']).toBeUndefined()
    expect(rPdf.headers['etag']).toBe('"sha_pdf"')

    // 4d. Binary Range request -> 206 Partial Content intact
    const rRange = await rawReq('/pdf', { Range: 'bytes=0-127', 'Accept-Encoding': 'gzip' })
    expect(rRange.status).toBe(206)
    expect(rRange.headers['content-encoding']).toBeUndefined()
    expect(rRange.headers['content-range']).toBe(`bytes 0-127/${pdfBytes.byteLength}`)
    expect(rRange.buf.byteLength).toBe(128)
  })

  it('5. Fix #5 (P1): O(1) Left-Rail .is-active toggle causes 0 full rebuilds on 360-file tree, keeps activeLeftTab=file lit, and dedupes selectLeftTab to 1x openBrief/openDoc', async () => {
    const env = installPerfDomEnv()
    const repo = { id: 'prj_360', title: '超大规模360文件仓库', latestVersion: 'v1.2', status: 'in_progress' }
    const bigFiles = Array.from({ length: 360 }, (_, i) => ({
      id: `f_${i}`,
      area: 'deliverables',
      path: `正式交付/文件-${String(i + 1).padStart(3, '0')}.${i % 3 === 0 ? 'xlsx' : i % 3 === 1 ? 'pdf' : 'md'}`,
      filename: `文件-${String(i + 1).padStart(3, '0')}.${i % 3 === 0 ? 'xlsx' : i % 3 === 1 ? 'pdf' : 'md'}`,
    }))
    state.projects = [repo]
    syncChatAndPreviewProject({ project: repo, files: bigFiles, annotations: [] })

    const openBriefSpy = vi.fn(async (_pid?: string) => ({ destroy() {} }))
    const openDocSpy = vi.fn(async (_f?: unknown, _opts?: unknown) => ({ destroy() {} }))
    const fakeCanvas = {
      openBrief: openBriefSpy,
      openRigidA4Doc: openDocSpy,
      openVersions: vi.fn(),
      getState: () => ({ view: state.activeLeftTab, file: state.activePreviewFile }),
    }

    const shell = createV5ShellController({}, { doc: env.doc, win: env.win })
    shell.mount()
    const integration = createV5Integration(
      { v5Shell: shell, workspaceCanvas: { getV5Canvas: () => fakeCanvas } },
      { doc: env.doc, win: env.win },
    )
    integration.mount()

    // Register canvas listener matching real v5-canvas behavior on xuzhang:canvas-focus
    const canvasListener = (e: unknown) => {
      const d = (e as { detail?: { view?: string; projectId?: string } })?.detail || {}
      if (d.view === 'brief') void fakeCanvas.openBrief(d.projectId)
      else if (d.view === 'doc') void fakeCanvas.openRigidA4Doc(null, { projectId: d.projectId })
    }
    env.win.addEventListener('xuzhang:canvas-focus', canvasListener)

    const railAsideBefore = env.doc.getElementById('v5-space-rail')!
    const leaf0 = env.doc.querySelector('[data-file-id="f_0"]')!
    const leaf1 = env.doc.querySelector('[data-file-id="f_1"]')!
    const readmeLeaf = env.doc.querySelector('[data-tree-node="readme"]')!

    // Click f_0 (.xlsx), simulate openFile setting activeLeftTab = 'file', click f_1, click README -> 0 rail rebuilds!
    leaf0.click()
    expect(env.doc.getElementById('v5-space-rail')).toBe(railAsideBefore)
    expect(leaf0.classList.contains('is-active')).toBe(true)

    setActiveLeftTab('file')
    shell.sync()
    expect(env.doc.getElementById('v5-space-rail')).toBe(railAsideBefore)
    expect(leaf0.classList.contains('is-active')).toBe(true)

    leaf1.click()
    expect(env.doc.getElementById('v5-space-rail')).toBe(railAsideBefore)
    expect(leaf0.classList.contains('is-active')).toBe(false)
    expect(leaf1.classList.contains('is-active')).toBe(true)

    // Dedupe check: clicking README.md calls openBrief EXACTLY 1x (NOT 4x!)
    openBriefSpy.mockClear()
    openDocSpy.mockClear()
    readmeLeaf.click()
    expect(env.doc.getElementById('v5-space-rail')).toBe(railAsideBefore)
    expect(readmeLeaf.classList.contains('is-active')).toBe(true)
    expect(leaf1.classList.contains('is-active')).toBe(false)
    expect(openBriefSpy).toHaveBeenCalledTimes(1)

    // Clicking 主文档 tab calls openRigidA4Doc EXACTLY 1x!
    shell.selectLeftTab('doc')
    expect(openDocSpy).toHaveBeenCalledTimes(1)

    env.win.removeEventListener('xuzhang:canvas-focus', canvasListener)
    integration.destroy()
    shell.destroy()
  })

  it('6. Fix #6 (P1): Optimistic <16ms Skeleton, AbortController race cancellation, 120ms hover-intent prefetch & XLSX 1 delegated tbody click listener', async () => {
    const env = installPerfDomEnv()
    const repo = { id: 'prj_race', title: '并发竞态仓', latestVersion: 'v1.0', status: 'in_progress' }
    const fSlow = { id: 'f_slow', area: 'deliverables', path: '正式交付/慢文档.md', filename: '慢文档.md', bytes: 8192 }
    const fFast = { id: 'f_fast', area: 'deliverables', path: '正式交付/快文档.md', filename: '快文档.md', bytes: 4096 }
    const fHover = { id: 'f_hover', area: 'deliverables', path: '正式交付/悬停预热.md', filename: '悬停预热.md', bytes: 2048 }
    state.projects = [repo]
    syncChatAndPreviewProject({ project: repo, files: [fSlow, fFast, fHover], annotations: [] })

    let slowSignal: AbortSignal | undefined
    let resolveSlow!: (v: string) => void
    const fetchedIds: string[] = []

    const ctrl = createV5CanvasController({
      rootEl: env.canvasRoot, subbarEl: env.subbarEl, viewportEl: env.viewportEl, toastEl: env.toastEl,
      apiClient: {
        fetchFileText: vi.fn((_pid: string, fid: string, opts?: { signal?: AbortSignal }) => {
          fetchedIds.push(fid)
          if (fid === 'f_slow') {
            slowSignal = opts?.signal
            return new Promise<string>((r) => { resolveSlow = r })
          }
          return Promise.resolve(`# ${fid}\n\n即时返回正文。`)
        }),
        buildFileDownloadUrl: (_p: string, fid: string) => `/dl/${fid}`,
      },
    })

    // 6a. Start slow open -> optimistic porcelain skeleton mounts synchronously BEFORE network settles!
    const pSlow = ctrl.openRigidA4Doc(fSlow, { projectId: 'prj_race' })
    expect(env.viewportEl.querySelector('.v5-canvas-skeleton')).toBeTruthy()
    expect(slowSignal?.aborted).toBe(false)

    // 6b. Rapidly click f_fast -> immediately aborts stale f_slow HTTP signal & renders f_fast cleanly!
    await ctrl.openRigidA4Doc(fFast, { projectId: 'prj_race' })
    expect(slowSignal?.aborted).toBe(true)
    resolveSlow('# 旧响应不应覆盖')
    await pSlow
    expect(ctrl.getState().file?.id).toBe('f_fast')
    expect(env.viewportEl.querySelector('.v5-a4-shell')?.textContent).toContain('f_fast')

    // 6c. 120ms hover-intent prefetch on #v5-shell-rail-host -> prefetches f_hover into dataCache (0 fetch on click!)
    vi.useFakeTimers()
    const shell = createV5ShellController(
      { workspaceCanvas: { getV5Canvas: () => ctrl } },
      { doc: env.doc, win: env.win },
    )
    shell.mount()
    const hoverBtn = env.doc.querySelector('[data-file-id="f_hover"]')!
    hoverBtn.dispatchEvent({ type: 'mouseover', target: hoverBtn })
    // Moving away before 120ms cancels prefetch
    vi.advanceTimersByTime(60)
    hoverBtn.dispatchEvent({ type: 'mouseout', target: hoverBtn, relatedTarget: env.doc.body })
    vi.advanceTimersByTime(100)
    expect(fetchedIds.filter((id) => id === 'f_hover')).toHaveLength(0)

    // Dwelling >= 120ms fires prefetch into dataCache
    hoverBtn.dispatchEvent({ type: 'mouseover', target: hoverBtn })
    vi.advanceTimersByTime(150)
    await vi.runAllTimersAsync()
    expect(fetchedIds.filter((id) => id === 'f_hover')).toHaveLength(1)

    // Now opening f_hover hits prefetched dataCache with 0 extra HTTP requests!
    await ctrl.openRigidA4Doc(fHover, { projectId: 'prj_race' })
    expect(fetchedIds.filter((id) => id === 'f_hover')).toHaveLength(1)

    // 6d. XLSX 1 delegated tbody click listener (0 per-cell td click listeners on 200x8 = 1,600 cells!)
    vi.useRealTimers()
    env.tracker.tdClickListeners = 0
    env.tracker.tbodyClickListeners = 0
    const sheetHost = env.doc.createElement('div')
    const rows = [
      ['序号', '设备', '单价', '数量', '小计', '厂商', '状态', '备注'],
      ...Array.from({ length: 200 }, (_, i) => [String(i + 1), `节点-${i + 1}`, '1000', '2', '2000', '厂商A', '通过', `行${i + 1}`]),
    ]
    const sheetHandle = await mountV5SpreadsheetViewer(sheetHost, {
      file: { id: 'f_big_sheet', filename: '设备台账.xlsx' },
      sheets: [{ name: '清单', rows, merges: [] }],
    })
    expect(env.tracker.tdClickListeners).toBe(0)
    expect(env.tracker.tbodyClickListeners).toBe(1)

    const cell00 = sheetHost.querySelector('td[data-cell-row="0"][data-cell-col="0"]')!
    const cell53 = sheetHost.querySelector('td[data-cell-row="5"][data-cell-col="3"]')!
    expect(cell00.classList.contains('is-cell-sel')).toBe(true)
    cell53.click()
    expect(cell00.classList.contains('is-cell-sel')).toBe(false)
    expect(cell53.classList.contains('is-cell-sel')).toBe(true)
    expect(sheetHandle.getSelectedCell()).toEqual({ row: 5, col: 3 })
    expect(sheetHandle.getDetailBarState().cellRef).toBe('D7')

    sheetHandle.destroy()
    shell.destroy()
    ctrl.destroy()
  })
})
