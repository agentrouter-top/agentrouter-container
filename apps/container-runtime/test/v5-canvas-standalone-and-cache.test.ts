import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

// @ts-expect-error Untyped browser ESM module tested in Node
import * as cacheExports from '../web/features/v5-canvas/cache.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import * as canvasExports from '../web/features/v5-canvas/index.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { state } from '../web/modules/state.js'

const {
  buildNewTabPreviewUrl, cloneBufferSafely, createCanvasDataCache, parseStandaloneParams,
} = cacheExports
const { createV5CanvasController } = canvasExports

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const CANVAS_DIR = path.resolve(__dirname, '..', 'web', 'features', 'v5-canvas')

class MiniNode {
  nodeType = 1
  tagName: string
  id = ''
  type = ''
  href = ''
  target = ''
  rel = ''
  title = ''
  hidden = false
  className = ''
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  attributes = new Map<string, string>()
  childNodes: MiniNode[] = []
  parentNode: MiniNode | null = null
  listeners = new Map<string, Array<(ev: Record<string, unknown>) => void>>()
  focused = false
  private _text = ''

  constructor(tag = 'DIV') { this.tagName = tag.toUpperCase() }
  get firstChild(): MiniNode | null { return this.childNodes[0] || null }
  get textContent(): string { return this.childNodes.length ? this.childNodes.map((c) => c.textContent).join('') : this._text }
  set textContent(v: string) { this._text = String(v ?? ''); this.childNodes = [] }
  classList = {
    add: (...cls: string[]) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); cls.forEach((c) => c && s.add(c)); this.className = Array.from(s).join(' ') },
    remove: (...cls: string[]) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); cls.forEach((c) => s.delete(c)); this.className = Array.from(s).join(' ') },
    toggle: (c: string, f?: boolean) => { const next = f !== undefined ? Boolean(f) : !this.classList.contains(c); if (next) this.classList.add(c); else this.classList.remove(c); return next },
    contains: (c: string) => this.className.split(/\s+/).includes(c),
  }
  appendChild(c: MiniNode) { if (c.tagName === '#FRAGMENT') { for (const k of [...c.childNodes]) this.appendChild(k); c.childNodes = []; return c } c.parentNode = this; this.childNodes.push(c); return c }
  append(...items: Array<MiniNode | string | null | undefined>) { for (const c of items) { if (c && typeof c === 'object') this.appendChild(c); else if (typeof c === 'string') { const t = new MiniNode('#text'); t.textContent = c; this.appendChild(t) } } }
  prepend(c: MiniNode) { c.parentNode = this; this.childNodes.unshift(c) }
  insertBefore(c: MiniNode, ref: MiniNode | null) { c.parentNode = this; const i = ref ? this.childNodes.indexOf(ref) : -1; if (i >= 0) this.childNodes.splice(i, 0, c); else this.childNodes.push(c); return c }
  after(c: MiniNode) { if (!this.parentNode) return; const i = this.parentNode.childNodes.indexOf(this); c.parentNode = this.parentNode; this.parentNode.childNodes.splice(i + 1, 0, c) }
  remove() { if (!this.parentNode) return; const i = this.parentNode.childNodes.indexOf(this); if (i >= 0) this.parentNode.childNodes.splice(i, 1); this.parentNode = null }
  replaceChildren(...items: MiniNode[]) { this.childNodes = []; items.forEach((c) => c && this.appendChild(c)) }
  setAttribute(k: string, v: string) {
    this.attributes.set(k, String(v))
    if (k === 'id') this.id = String(v)
    if (k === 'class') this.className = String(v)
    if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = String(v)
  }
  getAttribute(k: string) { return this.attributes.get(k) ?? null }
  addEventListener(type: string, fn: (ev: Record<string, unknown>) => void) { this.listeners.set(type, [...(this.listeners.get(type) || []), fn]) }
  removeEventListener(type: string, fn: (ev: Record<string, unknown>) => void) { this.listeners.set(type, (this.listeners.get(type) || []).filter((f) => f !== fn)) }
  focus = vi.fn(() => { this.focused = true })
  blur = vi.fn(() => { this.focused = false })
  matches(sel: string): boolean {
    if (sel.includes(',')) return sel.split(',').some((part) => this.matches(part.trim()))
    if (sel.startsWith('#')) return this.id === sel.slice(1)
    if (sel.startsWith('.')) return this.classList.contains(sel.slice(1).split(':')[0] || '')
    const m = sel.match(/^\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i)
    if (!m) return this.tagName === sel.toUpperCase()
    const attr = m[1] || ''
    const val = attr.startsWith('data-') ? this.dataset[attr.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] : this.attributes.get(attr)
    return m[2] === undefined ? val !== undefined : val === m[2]
  }
  querySelectorAll(sel: string): MiniNode[] {
    const out: MiniNode[] = []
    const walk = (n: MiniNode) => { for (const c of n.childNodes) { if (c.matches(sel)) out.push(c); walk(c) } }
    walk(this)
    return out
  }
  querySelector(sel: string): MiniNode | null { return this.querySelectorAll(sel)[0] || null }
}

const origWindow = globalThis.window
const origDocument = globalThis.document
const activeCtrls: Array<{ destroy: () => void }> = []

function stubEnv(search = '') {
  const winListeners = new Map<string, Array<(ev: Record<string, unknown>) => void>>()
  const docListeners = new Map<string, Array<(ev: Record<string, unknown>) => void>>()
  const body = new MiniNode('BODY')
  const doc = {
    body,
    activeElement: null as MiniNode | null,
    createElement: (tag: string) => new MiniNode(tag),
    createDocumentFragment: () => new MiniNode('#fragment'),
    createElementNS: (_ns: string, tag: string) => new MiniNode(tag),
    createTextNode: (t: string) => { const n = new MiniNode('#TEXT'); n.nodeType = 3; n.textContent = t; return n },
    getElementById: (id: string) => body.querySelector(`#${id}`),
    addEventListener: (t: string, fn: (ev: Record<string, unknown>) => void) => docListeners.set(t, [...(docListeners.get(t) || []), fn]),
    removeEventListener: (t: string, fn: (ev: Record<string, unknown>) => void) => docListeners.set(t, (docListeners.get(t) || []).filter((f) => f !== fn)),
  }
  const win = {
    location: { origin: 'https://studio.example.com', search },
    addEventListener: (t: string, fn: (ev: Record<string, unknown>) => void) => winListeners.set(t, [...(winListeners.get(t) || []), fn]),
    removeEventListener: (t: string, fn: (ev: Record<string, unknown>) => void) => winListeners.set(t, (winListeners.get(t) || []).filter((f) => f !== fn)),
    dispatchEvent: vi.fn(),
  }
  ;(globalThis as Record<string, unknown>).document = doc
  ;(globalThis as Record<string, unknown>).window = win
  return { doc, win, body, docListeners }
}

afterEach(() => {
  while (activeCtrls.length) activeCtrls.pop()?.destroy()
  ;(globalThis as Record<string, unknown>).window = origWindow
  ;(globalThis as Record<string, unknown>).document = origDocument
  state.previewExternalRefs = []
  state.previewFiles = []
  state.personalSpaceFiles = []
})

describe('V5 Canvas Standalone External-Ref, Type-Preserving LRU & Esc Focus Return', () => {
  it('1. preserves Uint8Array vs ArrayBuffer view types and mutation isolation across LRU cache hits', () => {
    const cache = createCanvasDataCache()
    const rawView = new Uint8Array([10, 20, 30, 40, 50]).subarray(1, 4) // [20, 30, 40] with non-zero byteOffset
    cache.set('k_u8', rawView)
    rawView[0] = 99 // mutate original after set

    const hit1 = cache.get('k_u8')
    expect(hit1).toBeInstanceOf(Uint8Array)
    expect(Array.from(hit1 as Uint8Array)).toEqual([20, 30, 40])
    ;(hit1 as Uint8Array)[1] = 88 // mutate returned clone

    const hit2 = cache.get('k_u8')
    expect(hit2).toBeInstanceOf(Uint8Array)
    expect(Array.from(hit2 as Uint8Array)).toEqual([20, 30, 40])

    const ab = new Uint8Array([7, 8, 9]).buffer
    cache.set('k_ab', ab)
    const abHit = cache.get('k_ab')
    expect(abHit).toBeInstanceOf(ArrayBuffer)
    expect(Array.from(new Uint8Array(abHit as ArrayBuffer))).toEqual([7, 8, 9])
    expect(cloneBufferSafely(new ArrayBuffer(0))).toBeInstanceOf(ArrayBuffer)
  })

  it('2. builds & opens standalone preview URL for mounted external-ref files cleanly', async () => {
    stubEnv('?project=prj_1&space=external_ref&ref=ref_42&file=src_9&standalone=preview')
    const url = buildNewTabPreviewUrl({
      space: 'external_ref',
      projectId: 'prj_1',
      activeFile: { id: 'src_9', refId: 'ref_42', sourceFileId: 'src_9', isExternalRef: true, filename: '参考标准.md' },
      activeView: 'file',
      repoFiles: [],
    })
    expect(url).toBe('https://studio.example.com/?project=prj_1&space=external_ref&ref=ref_42&file=src_9&standalone=preview')
    expect(parseStandaloneParams()).toEqual({
      active: true, fileId: 'src_9', space: 'external_ref', projectId: 'prj_1', refId: 'ref_42',
    })

    state.activeProjectId = 'prj_1'
    state.previewProjectId = 'prj_1'
    state.previewExternalRefs = [
      { id: 'ref_42', sourceFileId: 'src_9', displayName: '参考标准.md', sourcePath: '企业库/参考标准.md', refKind: 'file' },
    ]
    const rootEl = new MiniNode('DIV')
    const subbarEl = new MiniNode('DIV')
    const viewportEl = new MiniNode('DIV')
    const fetchExternalRefText = vi.fn(async () => '# 参考标准\n\n第一条 通用要求')
    const ctrl = createV5CanvasController({
      rootEl, subbarEl, viewportEl,
      apiClient: {
        fetchExternalRefText,
        fetchExternalRefArrayBuffer: vi.fn(),
        buildExternalRefDownloadUrl: () => '/api/ext/ref_42/src_9',
      },
    })
    activeCtrls.push(ctrl)

    await vi.waitFor(() => expect(viewportEl.querySelector('[data-testid="canvas-ro-banner"]')).toBeTruthy())
    expect(fetchExternalRefText).toHaveBeenCalledWith('prj_1', 'ref_42', 'src_9', expect.anything())
    expect(ctrl.getState().file).toMatchObject({ refId: 'ref_42', sourceFileId: 'src_9', isExternalRef: true })
  })

  it('2b. hydrates cold-tab external-ref folder mounts via API when state.previewExternalRefs is empty', async () => {
    stubEnv('?project=prj_9&space=external_ref&ref=ref_dir&file=child_7&standalone=preview')
    state.activeProjectId = 'prj_9'; state.previewProjectId = 'prj_9'; state.previewExternalRefs = []
    const listProjectExternalRefs = vi.fn(async () => ({
      externalRefs: [{ id: 'ref_dir', targetType: 'folder', sourceKind: 'personal_space', displayName: '历史底稿' }],
    }))
    const listExternalRefFiles = vi.fn(async () => ({
      files: [{ id: 'child_7', filename: '说明.md', path: '历史底稿/说明.md' }],
    }))
    const fetchExternalRefText = vi.fn(async () => '# 说明\n\n只读引用正文')
    const rootEl = new MiniNode('DIV'), subbarEl = new MiniNode('DIV'), viewportEl = new MiniNode('DIV')
    const ctrl = createV5CanvasController({
      rootEl, subbarEl, viewportEl,
      apiClient: { listProjectExternalRefs, listExternalRefFiles, fetchExternalRefText, fetchExternalRefArrayBuffer: vi.fn(), buildExternalRefDownloadUrl: () => '/api/ext/ref_dir/child_7' },
    })
    activeCtrls.push(ctrl)
    await vi.waitFor(() => expect(viewportEl.querySelector('[data-testid="canvas-ro-banner"]')).toBeTruthy())
    expect(fetchExternalRefText).toHaveBeenCalledWith('prj_9', 'ref_dir', 'child_7', expect.anything())
    expect(listProjectExternalRefs).toHaveBeenCalledWith('prj_9')
    expect(listExternalRefFiles).toHaveBeenCalledWith('prj_9', 'ref_dir')
    expect(ctrl.getState().file).toMatchObject({ id: 'child_7', refId: 'ref_dir', isExternalRef: true, sourceLabel: '个人空间' })
  })

  it('3. returns focus to [data-canvas-action="toggle-fullscreen"] when exiting fullscreen via Esc', async () => {
    const { docListeners } = stubEnv('')
    state.activeProjectId = 'prj_2'
    state.previewProjectId = 'prj_2'
    state.previewFiles = [{ id: 'f_md', filename: '总纲.md', path: 'deliverables/总纲.md', area: 'deliverables' }]
    const rootEl = new MiniNode('DIV')
    const subbarEl = new MiniNode('DIV')
    const viewportEl = new MiniNode('DIV')
    const ctrl = createV5CanvasController({
      rootEl, subbarEl, viewportEl,
      apiClient: {
        fetchFileText: vi.fn(async () => '# 总纲\n\n正文'),
        buildFileDownloadUrl: () => '/api/dl/f_md',
      },
    })
    activeCtrls.push(ctrl)

    await ctrl.openFile(state.previewFiles[0], { space: 'repo', projectId: 'prj_2' })
    const fsBtn = viewportEl.querySelector('[data-canvas-action="toggle-fullscreen"]')!
    expect(fsBtn).toBeTruthy()

    ctrl.setFullscreen(true)
    expect(ctrl.isFullscreen()).toBe(true)
    fsBtn.focus.mockClear()

    const escEv = { key: 'Escape', defaultPrevented: false, preventDefault: vi.fn() }
    for (const fn of docListeners.get('keydown') || []) fn(escEv)

    expect(ctrl.isFullscreen()).toBe(false)
    expect(escEv.preventDefault).toHaveBeenCalled()
    expect(fsBtn.focus).toHaveBeenCalledWith({ preventScroll: true })
  })

  it('4. enforces export parity, strict line budgets & zero forbidden tokens across split v5-canvas files', async () => {
    expect(typeof canvasExports.createV5CanvasController).toBe('function')
    expect(typeof canvasExports.initV5CanvasRuntime).toBe('function')
    for (const k of ['createCanvasDataCache', 'createKeepAliveViewerPool', 'createHoverPrefetchCoordinator', 'parseStandaloneParams', 'buildNewTabPreviewUrl']) {
      expect(typeof (cacheExports as Record<string, unknown>)[k]).toBe('function')
    }
    const caps: Array<[string, number]> = [
      ['cache.js', 60], ['cache-data-lru.js', 260], ['cache-viewer-pool.js', 260], ['canvas-window-chrome.js', 260],
      ['index.js', 240], ['open-viewers.js', 340], ['canvas-events.js', 340],
    ]
    for (const [name, cap] of caps) {
      const src = await readFile(path.join(CANVAS_DIR, name), 'utf8')
      expect(src.split(/\r?\n/).length, `${name} must stay <= ${cap}L`).toBeLessThanOrEqual(cap)
      expect(src).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|backdrop-filter|window\.(confirm|alert|prompt)/)
    }
  })
})
