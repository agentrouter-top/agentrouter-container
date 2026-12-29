import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

// @ts-expect-error Untyped browser ESM module tested in Node
import * as railExports from '../web/features/v5-shell/dual-space-rail.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { state } from '../web/modules/state.js'

const { createDualSpaceRailController } = railExports
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SHELL_DIR = path.resolve(__dirname, '..', 'web', 'features', 'v5-shell')

type Listener = (ev: Record<string, unknown>) => void

class MiniNode {
  nodeType = 1
  tagName: string
  id = ''
  type = ''
  value = ''
  title = ''
  className = ''
  isConnected = true
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  attributes = new Map<string, string>()
  childNodes: MiniNode[] = []
  parentNode: MiniNode | null = null
  listeners = new Map<string, Listener[]>()
  private _text = ''

  constructor(tag = 'DIV') { this.tagName = tag.toUpperCase() }
  get children() { return this.childNodes.filter((c) => c.nodeType === 1) }
  get firstChild(): MiniNode | null { return this.childNodes[0] || null }
  get textContent(): string { return this.childNodes.length ? this.childNodes.map((c) => c.textContent).join('') : this._text }
  set textContent(v: string) { this._text = String(v ?? ''); this.childNodes = [] }
  classList = {
    add: (...cls: string[]) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); cls.forEach((c) => c && s.add(c)); this.className = Array.from(s).join(' ') },
    remove: (...cls: string[]) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); cls.forEach((c) => s.delete(c)); this.className = Array.from(s).join(' ') },
    contains: (c: string) => this.className.split(/\s+/).includes(c),
  }
  appendChild(c: MiniNode) { c.parentNode = this; this.childNodes.push(c); return c }
  removeChild(c: MiniNode) { const i = this.childNodes.indexOf(c); if (i >= 0) this.childNodes.splice(i, 1); c.parentNode = null; return c }
  setAttribute(k: string, v: string) {
    this.attributes.set(k, String(v))
    if (k === 'id') this.id = String(v)
    if (k === 'class') this.className = String(v)
    if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = String(v)
  }
  getAttribute(k: string) { return this.attributes.get(k) ?? null }
  addEventListener(type: string, fn: Listener) { this.listeners.set(type, [...(this.listeners.get(type) || []), fn]) }
  removeEventListener(type: string, fn: Listener) { const a = this.listeners.get(type); if (a) this.listeners.set(type, a.filter((f) => f !== fn)) }
  dispatch(type: string, extra: Record<string, unknown> = {}) {
    const ev = { type, target: this, currentTarget: this, preventDefault: vi.fn(), stopPropagation: vi.fn(), ...extra }
    for (const fn of this.listeners.get(type) || []) fn(ev)
    return ev
  }
  matches(sel: string): boolean {
    if (sel.startsWith('#')) return this.id === sel.slice(1)
    if (sel.startsWith('.')) return this.classList.contains(sel.slice(1))
    const m = sel.match(/^\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i)
    if (!m) return this.tagName === sel.toUpperCase()
    const attr = m[1] || ''; const val = attr.startsWith('data-') ? this.dataset[attr.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] : this.attributes.get(attr)
    return m[2] === undefined ? val !== undefined : val === m[2]
  }
  querySelectorAll(sel: string): MiniNode[] {
    const out: MiniNode[] = []
    const walk = (n: MiniNode) => { for (const c of n.childNodes) if (c.nodeType === 1) { if (c.matches(sel)) out.push(c); walk(c) } }
    walk(this)
    return out
  }
  querySelector(sel: string): MiniNode | null { return this.querySelectorAll(sel)[0] || null }
}

function createHarness(extra: Record<string, unknown> = {}) {
  const body = new MiniNode('BODY')
  const subbar = new MiniNode('DIV')
  const rail = new MiniNode('DIV')
  body.appendChild(subbar); body.appendChild(rail)
  const doc = {
    body, activeElement: null as MiniNode | null,
    createElement: (tag: string) => new MiniNode(tag),
    createElementNS: (_ns: string, tag: string) => new MiniNode(tag),
    createTextNode: (t: string) => { const n = new MiniNode('#TEXT'); n.nodeType = 3; n.textContent = t; return n },
    getElementById: (id: string) => body.querySelector(`#${id}`),
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    defaultView: { addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn() },
  }
  state.activeSpace = 'repo'; state.railCollapsed = false; state.railSearchQuery = ''; state.activeLeftTab = 'brief'
  state.activePreviewFile = null; state.activeCanvasFileId = null; state.treeSelectedIds = new Set(); state.treeEditingNodeKey = ''
  state.previewFolders = ['inputs/财务底稿', 'inputs/合同扫描']; state.previewExternalRefs = []; state.previewArtifacts = []
  state.previewTrashCount = 0; state.previewUpdatedProjectIds = {}
  state.projects = [{ id: 'proj-1', title: '招投标示范工程', latestVersion: 'v1.2', status: 'active' }]
  state.previewProject = state.projects[0]; state.previewProjectId = 'proj-1'; state.activeProjectId = 'proj-1'
  state.previewFiles = [
    { id: 'f-fin', filename: '报价明细.xlsx', path: 'inputs/财务底稿/报价明细.xlsx', area: 'inputs', versionNum: 2 },
    { id: 'f-con', filename: '主合同.pdf', path: 'inputs/合同扫描/主合同.pdf', area: 'inputs', versionNum: 1 },
  ]
  const ctrl = createDualSpaceRailController({ subbarMountEl: subbar, railMountEl: rail, doc, win: doc.defaultView, ...extra })
  controllers.push(ctrl); ctrl.sync()
  return { doc, rail, ctrl }
}

const controllers: Array<{ destroy: () => void }> = []
afterEach(() => {
  while (controllers.length) controllers.pop()?.destroy()
  state.treeEditingNodeKey = ''; state.treeSelectedIds = new Set(); state.railSearchQuery = ''
})

describe('Dual-Space Rail Keyboard Accessibility, Collapse-All & Split Parity', () => {
  it('handles ArrowRight/ArrowLeft, Enter/Space, and F2 on folders & file leaves without hijacking rename inputs', () => {
    const onSelectFile = vi.fn()
    const treeCrud = {
      expandedRefIds: new Set(), refFolderFilesMap: new Map(),
      startInlineRename: vi.fn((key: string) => { state.treeEditingNodeKey = key }),
      commitNodeRename: vi.fn(), cancelInlineRename: vi.fn(),
      openFileContextMenu: vi.fn(), openFolderContextMenu: vi.fn(), openBucketContextMenu: vi.fn(),
      triggerUploadToBucket: vi.fn(), openNewFolderDialog: vi.fn(), openTrashModal: vi.fn(),
    }
    const { doc, rail, ctrl } = createHarness({ treeCrud, onSelectFile })

    expect(doc.getElementById('v5-left-subbar')).toBeTruthy()
    expect(doc.getElementById('v5-space-rail')).toBeTruthy()
    expect(doc.getElementById('v5-btn-toggle-rail')).toBeTruthy()
    expect(doc.getElementById('v5-subbar-ver-chip')).toBeTruthy()
    expect(rail.querySelector('[data-testid="btn-rail-collapse-expanded"]')).toBeNull()

    const finFolder = rail.querySelector('[data-raw-path="财务底稿"]')!
    expect(finFolder.getAttribute('aria-expanded')).toBe('false')
    expect(finFolder.dispatch('keydown', { key: 'ArrowRight' }).preventDefault).toHaveBeenCalled()
    expect(rail.querySelector('[data-raw-path="财务底稿"]')?.getAttribute('aria-expanded')).toBe('true')

    const leaf = rail.querySelector('[data-file-id="f-fin"]')!
    leaf.dispatch('keydown', { key: 'Enter' })
    leaf.dispatch('keydown', { key: ' ' })
    expect(onSelectFile).toHaveBeenCalledTimes(2)
    expect(onSelectFile).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'f-fin' }), 'repo')

    leaf.dispatch('keydown', { key: 'F2' })
    expect(treeCrud.startInlineRename).toHaveBeenCalledWith('file:f-fin')
    state.treeEditingNodeKey = ''; ctrl.renderRail({ force: true })

    const finExpanded = rail.querySelector('[data-raw-path="财务底稿"]')!
    finExpanded.dispatch('keydown', { key: 'F2' })
    expect(treeCrud.startInlineRename).toHaveBeenCalledWith(finExpanded.dataset.nodeKey)

    // Inline rename active: ArrowLeft/Enter from input must NOT collapse folder
    ctrl.renderRail({ force: true })
    const finRenaming = rail.querySelector('[data-raw-path="财务底稿"]')!
    const inputEl = new MiniNode('INPUT')
    finRenaming.dispatch('keydown', { key: 'ArrowLeft', target: inputEl })
    finRenaming.dispatch('keydown', { key: 'Enter', target: inputEl })
    expect(rail.querySelector('[data-raw-path="财务底稿"]')?.getAttribute('aria-expanded')).toBe('true')

    // Bucket row ignores F2 rename; subfolder collapses via ArrowLeft and re-expands via Space
    state.treeEditingNodeKey = ''; ctrl.renderRail({ force: true })
    const bucketRow = rail.querySelector('.is-bucket-head')!
    const renameCallsBefore = treeCrud.startInlineRename.mock.calls.length
    bucketRow.dispatch('keydown', { key: 'F2' })
    expect(treeCrud.startInlineRename.mock.calls.length).toBe(renameCallsBefore)

    rail.querySelector('[data-raw-path="财务底稿"]')!.dispatch('keydown', { key: 'ArrowLeft' })
    expect(rail.querySelector('[data-raw-path="财务底稿"]')?.getAttribute('aria-expanded')).toBe('false')
    rail.querySelector('[data-raw-path="财务底稿"]')!.dispatch('keydown', { key: ' ' })
    expect(rail.querySelector('[data-raw-path="财务底稿"]')?.getAttribute('aria-expanded')).toBe('true')
  })

  it('shows quiet 「收起全部」 only when repo subfolders are expanded and collapses all on click', () => {
    const { rail } = createHarness()
    expect(rail.querySelector('[data-testid="btn-rail-collapse-expanded"]')).toBeNull()

    rail.querySelector('[data-raw-path="财务底稿"]')!.dispatch('keydown', { key: 'ArrowRight' })
    rail.querySelector('[data-raw-path="合同扫描"]')!.dispatch('keydown', { key: 'Enter' })

    const collapseBtn = rail.querySelector('[data-testid="btn-rail-collapse-expanded"]')
    expect(collapseBtn?.textContent).toBe('收起全部')

    collapseBtn!.dispatch('click')
    expect(rail.querySelector('[data-raw-path="财务底稿"]')?.getAttribute('aria-expanded')).toBe('false')
    expect(rail.querySelector('[data-raw-path="合同扫描"]')?.getAttribute('aria-expanded')).toBe('false')
    expect(rail.querySelector('[data-testid="btn-rail-collapse-expanded"]')).toBeNull()
  })

  it('preserves dual-space-rail export parity, <380L caps, and zero forbidden tokens across split modules', async () => {
    for (const key of [
      'createDualSpaceRailController', 'buildPersonalFolderTreeNodes', 'filterPersonalSpaceData',
      'filterRepoTreeNodes', 'groupRepoFilesForTree', 'resolveRailQuotaU1Snapshot',
    ]) {
      expect(typeof (railExports as Record<string, unknown>)[key]).toBe('function')
    }
    for (const name of ['dual-space-rail.js', 'dual-space-rail-tree.js', 'dual-space-rail-subbar.js']) {
      const src = await readFile(path.join(SHELL_DIR, name), 'utf8')
      expect(src.split(/\r?\n/).length, `${name} must stay < 380L`).toBeLessThan(380)
      expect(src).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|backdrop-filter|window\.(confirm|alert|prompt)/)
    }
  })
})
