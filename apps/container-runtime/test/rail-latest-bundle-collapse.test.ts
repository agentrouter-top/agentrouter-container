import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

// @ts-expect-error Untyped browser ESM module tested in Node
import { createDualSpaceRailController } from '../web/features/v5-shell/dual-space-rail.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import * as helperExports from '../web/features/v5-shell/latest-bundle-helper.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import * as barExports from '../web/features/v5-shell/latest-bundle-rail-bar.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { state, syncChatAndPreviewProject } from '../web/modules/state.js'

const {
  RAIL_LATEST_BUNDLE_COLLAPSED_KEY,
  buildLatestBundleZipUrl,
  readRailLatestBundleCollapsed,
  writeRailLatestBundleCollapsed,
} = barExports

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..', 'web')

type Listener = (ev: Record<string, unknown>) => void

class MiniNode {
  nodeType = 1
  tagName: string
  id = ''
  type = ''
  value = ''
  title = ''
  href = ''
  download = ''
  rel = ''
  disabled = false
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
  remove() { this.parentNode?.removeChild(this) }
  setAttribute(k: string, v: string) {
    this.attributes.set(k, String(v))
    if (k === 'id') this.id = String(v)
    if (k === 'class') this.className = String(v)
    if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = String(v)
  }
  getAttribute(k: string) { return this.attributes.get(k) ?? null }
  addEventListener(type: string, fn: Listener) { this.listeners.set(type, [...(this.listeners.get(type) || []), fn]) }
  removeEventListener(type: string, fn: Listener) { const a = this.listeners.get(type); if (a) this.listeners.set(type, a.filter((f) => f !== fn)) }
  click() {
    if (this.disabled) return
    const ev = { type: 'click', target: this, currentTarget: this, preventDefault: vi.fn(), stopPropagation: vi.fn() }
    for (const fn of this.listeners.get('click') || []) fn(ev)
  }
  matches(sel: string): boolean {
    if (sel.startsWith('#')) return this.id === sel.slice(1)
    if (sel.startsWith('.')) return this.classList.contains(sel.slice(1))
    const m = sel.match(/^\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i)
    if (!m) return this.tagName === sel.toUpperCase()
    const attr = m[1] || ''
    const val = attr.startsWith('data-')
      ? this.dataset[attr.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())]
      : this.attributes.get(attr)
    return m[2] === undefined ? val !== undefined : val === m[2]
  }
  querySelectorAll(sel: string): MiniNode[] {
    const out: MiniNode[] = []
    const walk = (n: MiniNode) => {
      for (const c of n.childNodes) {
        if (c.nodeType === 1) {
          if (c.matches(sel)) out.push(c)
          walk(c)
        }
      }
    }
    walk(this)
    return out
  }
  querySelector(sel: string): MiniNode | null { return this.querySelectorAll(sel)[0] || null }
}

function createHarness(storageMap = new Map<string, string>()) {
  const body = new MiniNode('BODY')
  const subbar = new MiniNode('DIV')
  const rail = new MiniNode('DIV')
  body.appendChild(subbar)
  body.appendChild(rail)

  const doc: Record<string, unknown> = {
    body,
    activeElement: null as MiniNode | null,
    defaultView: null as unknown,
    createElement: (tag: string) => new MiniNode(tag),
    createElementNS: (_ns: string, tag: string) => new MiniNode(tag),
    createTextNode: (t: string) => { const n = new MiniNode('#text'); n.nodeType = 3; n.textContent = t; return n },
    getElementById: (id: string) => body.querySelector(`#${id}`),
  }
  const blobUrls: string[] = []
  const win = {
    localStorage: {
      getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
      setItem: (k: string, v: string) => { storageMap.set(k, String(v)) },
      removeItem: (k: string) => { storageMap.delete(k) },
    },
    URL: {
      createObjectURL: () => { const u = `blob:mock-${blobUrls.length + 1}`; blobUrls.push(u); return u },
      revokeObjectURL: vi.fn(),
    },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
    setTimeout,
    clearTimeout,
  }
  doc.defaultView = win
  return { doc, win, subbar, rail, storageMap, blobUrls }
}

function seedProjectState() {
  const proj = { id: 'prj_collapse_1', title: '智算中心投标方案', status: 'in_progress', updatedAt: '2026-12-29T07:00:00.000Z' }
  const files = [
    { id: 'f_del_1', area: 'deliverables', filename: '技术标书_V2.0.docx', path: '正式交付/技术标书_V2.0.docx', updatedAt: '2026-12-29T07:00:00.000Z' },
    { id: 'f_del_2', area: 'deliverables', filename: '报价汇总表_V2.0.xlsx', path: '报价汇总表_V2.0.xlsx', updatedAt: '2026-12-29T07:00:00.000Z' },
  ]
  state.activeSpace = 'repo'
  state.railCollapsed = false
  state.railSearchQuery = ''
  state.previewExternalRefs = []
  state.previewArtifacts = []
  state.projects = [proj]
  state.me = { authenticated: true, isGuest: false, subject: 'usr_collapse_1', name: 'Pilot' }
  state.entitlements = null
  syncChatAndPreviewProject({ project: proj, files })
}

describe('Left-Rail Latest Deliverables Bundle Bar — Calm Collapsible & Persisted UX', () => {
  afterEach(() => {
    state.projects = []
    state.activeProject = null
    state.previewProjectId = null
    state.previewProject = null
    state.previewFiles = []
    state.files = []
    state.railSearchQuery = ''
  })

  it('1. Collapses big emerald card into ultra-slim whisper strip, persists across reload, keeps compact download working, and re-expands cleanly', async () => {
    seedProjectState()
    const storageMap = new Map<string, string>()
    const h1 = createHarness(storageMap)
    const fetchedUrls: string[] = []
    const toasts: Array<{ msg: string; tone: string }> = []
    const fakeFetch = vi.fn(async (url: string) => {
      fetchedUrls.push(String(url))
      return {
        ok: true,
        status: 200,
        headers: {
          get: (k: string) => {
            const lk = k.toLowerCase()
            if (lk === 'content-disposition') return `attachment; filename*=UTF-8''${encodeURIComponent('智算中心投标方案-最新正式送审包.zip')}`
            if (lk === 'x-pack-file-count') return '2'
            return 'application/zip'
          },
        },
        blob: async () => new Blob([new Uint8Array([80, 75, 5, 6])], { type: 'application/zip' }),
      }
    })

    // Verify fresh browser storage with doc.defaultView present (even when win param is omitted) stays EXPANDED!
    const hDefaultView = createHarness(new Map<string, string>())
    const ctrlDv = createDualSpaceRailController({ subbarMountEl: hDefaultView.subbar, railMountEl: hDefaultView.rail, doc: hDefaultView.doc })
    ctrlDv.renderRail({ force: true })
    expect(hDefaultView.rail.querySelector('[data-testid="rail-latest-bundle-bar"]')?.classList.contains('is-collapsed')).toBe(false)
    expect((hDefaultView.doc as { getElementById: (id: string) => unknown }).getElementById('v5-rail-latest-bundle-btn')).not.toBeNull()
    ctrlDv.destroy()

    const ctrl1 = createDualSpaceRailController({
      subbarMountEl: h1.subbar,
      railMountEl: h1.rail,
      doc: h1.doc,
      win: h1.win,
      fetchImpl: fakeFetch,
      onShowToast: (msg: string, tone: string) => toasts.push({ msg, tone }),
    })
    ctrl1.renderRail({ force: true })

    // Fresh storage: expanded card renders with #v5-rail-latest-bundle-btn & quiet 「收起」 toggle
    const barExpanded = h1.rail.querySelector('[data-testid="rail-latest-bundle-bar"]')!
    expect(barExpanded).not.toBeNull()
    expect(barExpanded.classList.contains('is-collapsed')).toBe(false)
    expect(barExpanded.dataset.collapsed).toBe('false')
    expect((h1.doc as { getElementById: (id: string) => MiniNode | null }).getElementById('v5-rail-latest-bundle-btn')).not.toBeNull()

    const collapseBtn = h1.rail.querySelector('[data-testid="btn-rail-latest-bundle-collapse"]')!
    expect(collapseBtn).not.toBeNull()
    expect(collapseBtn.getAttribute('aria-expanded')).toBe('true')
    expect(collapseBtn.textContent).toBe('收起')

    // Click 「收起」 -> collapses immediately & persists to localStorage
    collapseBtn.click()
    expect(storageMap.get(RAIL_LATEST_BUNDLE_COLLAPSED_KEY)).toBe('1')
    const barCollapsed = h1.rail.querySelector('[data-testid="rail-latest-bundle-bar"]')!
    expect(barCollapsed.classList.contains('is-collapsed')).toBe(true)
    expect(barCollapsed.dataset.collapsed).toBe('true')
    expect((h1.doc as { getElementById: (id: string) => MiniNode | null }).getElementById('v5-rail-latest-bundle-btn')).toBeNull()
    expect(h1.rail.querySelector('[data-testid="btn-rail-latest-bundle-compact-dl"]')?.textContent).toContain('定稿打包 (2)')
    expect(h1.rail.querySelector('[data-testid="btn-rail-latest-bundle-expand"]')?.getAttribute('aria-expanded')).toBe('false')
    ctrl1.destroy()

    // Simulated reload: fresh controller reads persisted preference & starts collapsed
    const h2 = createHarness(storageMap)
    const ctrl2 = createDualSpaceRailController({
      subbarMountEl: h2.subbar,
      railMountEl: h2.rail,
      doc: h2.doc,
      win: h2.win,
      fetchImpl: fakeFetch,
      onShowToast: (msg: string, tone: string) => toasts.push({ msg, tone }),
    })
    ctrl2.renderRail({ force: true })

    const barReloaded = h2.rail.querySelector('[data-testid="rail-latest-bundle-bar"]')!
    expect(barReloaded.classList.contains('is-collapsed')).toBe(true)
    expect((h2.doc as { getElementById: (id: string) => MiniNode | null }).getElementById('v5-rail-latest-bundle-btn')).toBeNull()

    // Compact 1-click download still works cleanly while collapsed
    const compactDlBtn = h2.rail.querySelector('[data-testid="btn-rail-latest-bundle-compact-dl"]')!
    compactDlBtn.click()
    await vi.waitFor(() => expect(h2.blobUrls).toHaveLength(1))
    expect(fetchedUrls).toContain(buildLatestBundleZipUrl('prj_collapse_1'))
    expect(toasts.some((t) => t.tone === 'ok' && t.msg.includes('2 份最新定稿'))).toBe(true)

    // Click 「展开」 -> restores expanded card & clears localStorage key
    const expandBtn = h2.rail.querySelector('[data-testid="btn-rail-latest-bundle-expand"]')!
    expandBtn.click()
    expect(storageMap.has(RAIL_LATEST_BUNDLE_COLLAPSED_KEY)).toBe(false)
    expect(h2.rail.querySelector('[data-testid="rail-latest-bundle-bar"]')?.classList.contains('is-collapsed')).toBe(false)
    expect((h2.doc as { getElementById: (id: string) => MiniNode | null }).getElementById('v5-rail-latest-bundle-btn')).not.toBeNull()
    ctrl2.destroy()
  })

  it('2. Tolerates null/SSR window and throwing localStorage cleanly', () => {
    expect(readRailLatestBundleCollapsed(null)).toBe(false)
    expect(() => writeRailLatestBundleCollapsed(true, null)).not.toThrow()

    const throwingWin = {
      localStorage: {
        getItem: () => { throw new Error('SecurityError') },
        setItem: () => { throw new Error('QuotaExceededError') },
        removeItem: () => { throw new Error('SecurityError') },
      },
    }
    expect(readRailLatestBundleCollapsed(throwingWin)).toBe(false)
    expect(() => writeRailLatestBundleCollapsed(true, throwingWin)).not.toThrow()
    expect(() => writeRailLatestBundleCollapsed(false, throwingWin)).not.toThrow()
  })

  it('3. Preserves 100% export parity, <420L / <380L caps, 0 cycles, and pure-DOM / porcelain CSS hygiene', async () => {
    for (const key of [
      'RAIL_LATEST_BUNDLE_COLLAPSED_KEY',
      'buildLatestBundleZipUrl',
      'createRailLatestBundleBar',
      'downloadLatestDeliverablesBundle',
      'parseBundleZipFilename',
      'readRailLatestBundleCollapsed',
      'writeRailLatestBundleCollapsed',
    ]) {
      expect(helperExports[key], `latest-bundle-helper.js must re-export ${key}`).toBe(barExports[key])
    }

    const barSrc = await readFile(path.join(WEB_DIR, 'features/v5-shell/latest-bundle-rail-bar.js'), 'utf8')
    expect(barSrc).not.toContain('latest-bundle-helper.js')

    const checks: Array<[string, number]> = [
      ['features/v5-shell/latest-bundle-helper.js', 420],
      ['features/v5-shell/latest-bundle-rail-bar.js', 420],
      ['features/v5-shell/dual-space-rail.js', 380],
      ['features/v5-shell/dual-space-rail-tree.js', 380],
      ['styles/features/v5-shell/latest-bundle-badge.css', 420],
    ]
    for (const [rel, cap] of checks) {
      const src = await readFile(path.join(WEB_DIR, rel), 'utf8')
      const lines = src.trimEnd().split('\n').length
      expect(lines, `${rel} is ${lines}L (cap ${cap})`).toBeLessThan(cap)
      expect(src.toLowerCase()).not.toContain('backdrop-filter')
      expect(src).not.toContain('window.confirm')
      expect(src).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML/)
      expect(src).not.toContain('::-webkit-scrollbar')
    }
  })
})
