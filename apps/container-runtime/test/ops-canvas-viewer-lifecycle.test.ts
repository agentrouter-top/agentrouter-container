import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// @ts-expect-error Untyped browser ESM module tested in Node
import * as opsMod from '../web/modules/viewers/ops-canvas-viewer.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const VIEWERS_DIR = path.resolve(__dirname, '..', 'web', 'modules', 'viewers')

class FakeClassList {
  private set = new Set<string>()
  add(...tokens: string[]) { for (const t of tokens) if (t) this.set.add(t) }
  remove(...tokens: string[]) { for (const t of tokens) this.set.delete(t) }
  toggle(token: string, force?: boolean) {
    const next = force !== undefined ? Boolean(force) : !this.set.has(token)
    if (next) this.set.add(token)
    else this.set.delete(token)
    return next
  }
  contains(token: string) { return this.set.has(token) }
}

class FakeNode {
  tagName: string
  id = ''
  type = ''
  title = ''
  href = ''
  target = ''
  rel = ''
  value = ''
  placeholder = ''
  rows = 0
  checked = false
  disabled = false
  className = ''
  dataset: Record<string, string> = {}
  attrs: Record<string, string> = {}
  classList = new FakeClassList()
  children: FakeNode[] = []
  parentNode: FakeNode | null = null
  selectionStart: number | null = null
  selectionEnd: number | null = null
  selectionDirection: string | undefined = undefined
  listeners: Record<string, Array<(e: unknown) => void>> = {}
  private _text = ''
  private doc: FakeDocument

  constructor(tag: string, doc: FakeDocument) {
    this.tagName = tag.toUpperCase()
    this.doc = doc
  }
  get textContent(): string { return this._text || this.children.map((c) => c.textContent).join(' ') }
  set textContent(v: string) { this._text = String(v ?? ''); if (this._text === '') this.children = [] }
  setAttribute(k: string, v: string) { this.attrs[k] = String(v) }
  appendChild(child: FakeNode) {
    if (child.tagName === '#FRAGMENT') {
      for (const grand of child.children) this.appendChild(grand)
      child.children = []
      return child
    }
    child.parentNode = this
    this.children.push(child)
    return child
  }
  append(...nodes: FakeNode[]) { for (const n of nodes) this.appendChild(n) }
  replaceChildren(...nodes: FakeNode[]) {
    for (const c of this.children) c.parentNode = null
    this.children = []
    this._text = ''
    for (const n of nodes) this.appendChild(n)
  }
  contains(target: FakeNode | null): boolean {
    if (!target) return false
    if (target === this) return true
    return this.children.some((c) => c.contains(target))
  }
  querySelector(sel: string): FakeNode | null {
    const isId = sel.startsWith('#')
    const key = sel.slice(1)
    const walk = (n: FakeNode): FakeNode | null => {
      if (isId ? n.id === key : n.className.split(/\s+/).includes(key)) return n
      for (const c of n.children) {
        const hit = walk(c)
        if (hit) return hit
      }
      return null
    }
    return walk(this)
  }
  addEventListener(ev: string, fn: (e: unknown) => void) { (this.listeners[ev] ||= []).push(fn) }
  dispatch(ev: string, payload?: unknown) { for (const fn of this.listeners[ev] || []) fn(payload) }
  click() { this.dispatch('click', { target: this }) }
  focus() { this.doc.activeElement = this }
  setSelectionRange(start: number, end: number, dir?: string) {
    this.selectionStart = start
    this.selectionEnd = end
    this.selectionDirection = dir
  }
}

class FakeDocument {
  activeElement: FakeNode | null = null
  createElement(tag: string) { return new FakeNode(tag, this) }
  createDocumentFragment() { return new FakeNode('#FRAGMENT', this) }
}

function installFakeDom() {
  const prev = (globalThis as { document?: unknown }).document
  const doc = new FakeDocument()
  ;(globalThis as { document?: unknown }).document = doc
  return {
    doc,
    restore() {
      if (prev === undefined) delete (globalThis as { document?: unknown }).document
      else (globalThis as { document?: unknown }).document = prev
    },
  }
}

function makeBaseCtx(doc: FakeDocument, overrides: Record<string, unknown> = {}) {
  return {
    definition: { canvasPluginId: 'ops-canvas', gatePolicy: { delegationLevel: 'approval_always' } },
    project: { id: 'prj_ops', status: 'running', intakeData: { signalCase: { occurrenceCount: 1, timeline: [] } } },
    file: { id: 'fil_ops_1', filename: 'ops-decision.json', area: 'deliverables', updatedAt: '2026-01-01T00:00:00Z' },
    files: [],
    events: [{
      seq: 1, createdAt: '2026-01-01T00:00:00Z',
      payload: { kind: 'card', cardId: 'card_1', status: 'open', card: { type: 'approval_gate', title: '审批门禁' } },
    }],
    toolbarActionsEl: doc.createElement('div'),
    fetchFileText: async () => JSON.stringify({ candidateVendors: [{ id: 'v1', vendorName: '渠道A', realCacheHitPct: 90 }] }),
    getDownloadUrl: (id: string) => `/dl/${id}`,
    respondToCard: async () => {},
    ...overrides,
  }
}

describe('ops-canvas-viewer lifecycle, focus preservation & architecture', () => {
  it('guards destroy() against in-flight respondToCard and stale fetchFileText without clobbering toolbarActionsEl', async () => {
    const { doc, restore } = installFakeDom()
    try {
      let resolveRespond!: () => void
      const respondPromise = new Promise<void>((r) => { resolveRespond = r })
      const resolvers = new Map<string, (v: string) => void>()

      const ctx = makeBaseCtx(doc, {
        fetchFileText: (id: string) =>
          id === 'fil_ops_1'
            ? Promise.resolve(JSON.stringify({ routeDiff: { summary: '方案V1' }, candidateVendors: [{ id: 'v1', vendorName: '一版商家' }] }))
            : new Promise<string>((r) => { resolvers.set(id, r) }),
        respondToCard: () => respondPromise,
      })
      const container = doc.createElement('div')
      const handle = await opsMod.opsCanvasViewer.mount(container, ctx)
      const root = container.children[0]!

      // Stale file load race: fil_2 (slow) then fil_3 (fast) -> fil_3 wins, stale fil_2 ignored
      handle.updateContext({ file: { ...ctx.file, id: 'fil_2', updatedAt: '2026-01-01T00:01:00Z' } })
      handle.updateContext({ file: { ...ctx.file, id: 'fil_3', updatedAt: '2026-01-01T00:02:00Z' } })
      resolvers.get('fil_3')!(JSON.stringify({ routeDiff: { summary: '方案V3最新' } }))
      await new Promise((r) => setTimeout(r, 0))
      expect(container.querySelector('#ops-route-diff')?.textContent).toContain('方案V3最新')
      resolvers.get('fil_2')!(JSON.stringify({ routeDiff: { summary: '过期方案V2' } }))
      await new Promise((r) => setTimeout(r, 0))
      expect(container.querySelector('#ops-route-diff')?.textContent).toContain('方案V3最新')

      // Trigger in-flight respondToCard + another fetch, then destroy() and mount next viewer toolbar sentinel
      container.querySelector('#btn-ops-approve')!.click()
      handle.updateContext({ file: { ...ctx.file, id: 'fil_4', updatedAt: '2026-01-01T00:03:00Z' } })
      handle.destroy()

      const nextViewerBtn = doc.createElement('button')
      nextViewerBtn.id = 'other-viewer-sentinel'
      ctx.toolbarActionsEl.replaceChildren(nextViewerBtn)

      resolveRespond()
      resolvers.get('fil_4')!(JSON.stringify({ routeDiff: { summary: '销毁后不应写入' } }))
      await new Promise((r) => setTimeout(r, 0))

      expect(root.children).toHaveLength(0)
      expect(ctx.toolbarActionsEl.querySelector('#other-viewer-sentinel')).toBe(nextViewerBtn)
      expect(ctx.toolbarActionsEl.querySelector('#btn-canvas-download')).toBeNull()
    } finally {
      restore()
    }
  })

  it('preserves focus and caret position in #ops-approval-reason and #ops-vendor-search across SSE updateContext', async () => {
    const { doc, restore } = installFakeDom()
    try {
      const ctx = makeBaseCtx(doc)
      const container = doc.createElement('div')
      const handle = await opsMod.opsCanvasViewer.mount(container, ctx)

      // 1. Focus & type in #ops-approval-reason mid-SSE
      const reasonEl = container.querySelector('#ops-approval-reason')!
      reasonEl.value = '核实渠道108缓存达标'
      reasonEl.dispatch('input', { target: reasonEl })
      reasonEl.focus()
      reasonEl.setSelectionRange(2, 5, 'forward')

      handle.updateContext({
        project: { id: 'prj_ops', status: 'running', intakeData: { signalCase: { occurrenceCount: 3, timeline: [] } } },
      })
      const nextReason = container.querySelector('#ops-approval-reason')!
      expect(container.querySelector('#ops-occurrence-count')?.textContent).toContain('共 3 次告警')
      expect(doc.activeElement).toBe(nextReason)
      expect(nextReason.value).toBe('核实渠道108缓存达标')
      expect(nextReason.selectionStart).toBe(2)
      expect(nextReason.selectionEnd).toBe(5)

      // 2. Focus & type in #ops-vendor-search mid-SSE
      const searchEl = container.querySelector('#ops-vendor-search')!
      searchEl.value = '渠道A'
      searchEl.dispatch('input', { target: searchEl })
      searchEl.focus()
      searchEl.setSelectionRange(1, 3)

      handle.updateContext({
        project: { id: 'prj_ops', status: 'running', intakeData: { signalCase: { occurrenceCount: 4, timeline: [] } } },
      })
      const nextSearch = container.querySelector('#ops-vendor-search')!
      expect(doc.activeElement).toBe(nextSearch)
      expect(nextSearch.value).toBe('渠道A')
      expect(nextSearch.selectionStart).toBe(1)
      expect(nextSearch.selectionEnd).toBe(3)
    } finally {
      restore()
    }
  })

  it('enforces <140L controller, <320L submodules, 0 dead formatBytes import, 0 cycles, and 0 unsafe sinks', async () => {
    expect(typeof opsMod.PROBE_TYPE_META).toBe('object')
    expect(typeof opsMod.detectProbeType).toBe('function')
    expect(typeof opsMod.normalizeOpsCanvasData).toBe('function')
    expect(typeof opsMod.filterAndSortVendors).toBe('function')
    expect(typeof opsMod.opsCanvasViewer?.mount).toBe('function')
    expect(typeof opsMod.registerOpsViewers).toBe('function')

    const subFiles = (await readdir(path.join(VIEWERS_DIR, 'ops-canvas')))
      .filter((f) => f.endsWith('.js'))
      .sort()
      .map((f) => `ops-canvas/${f}`)
    const allFiles = ['ops-canvas-viewer.js', ...subFiles]
    expect(subFiles.length).toBeGreaterThanOrEqual(4)

    const graph = new Map<string, string[]>()
    for (const rel of allFiles) {
      const src = await readFile(path.join(VIEWERS_DIR, rel), 'utf8')
      const lines = src.split('\n').length
      if (rel === 'ops-canvas-viewer.js') expect(lines, `${rel} controller must be <140L`).toBeLessThan(140)
      else expect(lines, `${rel} submodule must be <320L`).toBeLessThan(320)

      expect(src, `${rel} dead formatBytes import`).not.toContain('formatBytes')
      expect(src, `${rel} unsafe HTML sink`).not.toMatch(/\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML|document\.write/)
      expect(src, `${rel} forbidden visual/scrollbar`).not.toMatch(/backdrop-filter|::-webkit-scrollbar|scrollbar-width|scrollbar-color/)

      const deps: string[] = []
      for (const m of src.matchAll(/(?:import|export)\s+[^'"]*?from\s+['"]([^'"]+)['"]/g)) {
        const spec = m[1]
        if (spec && (spec.startsWith('./') || spec.startsWith('../'))) {
          const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec))
          if (allFiles.includes(resolved)) deps.push(resolved)
        }
      }
      graph.set(rel, deps)
    }

    const visiting = new Set<string>()
    const visited = new Set<string>()
    const dfs = (n: string) => {
      expect(visiting.has(n), `Cycle at ${n}`).toBe(false)
      if (visited.has(n)) return
      visiting.add(n)
      for (const d of graph.get(n) || []) dfs(d)
      visiting.delete(n)
      visited.add(n)
    }
    for (const f of allFiles) dfs(f)
  })
})
