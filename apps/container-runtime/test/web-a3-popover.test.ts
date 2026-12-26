import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { WEB_DIR } from './helpers/read-web-css.ts'
import {
  setActiveSpace,
  state,
  syncChatAndPreviewProject,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/state.js'
import {
  createV5ArtifactsController,
  computeArtifactCategoryCounts,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-artifacts/index.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createDualSpaceRailController } from '../web/features/v5-shell/dual-space-rail.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV5CanvasController } from '../web/features/v5-canvas/index.js'

// ---- Lightweight Deterministic DOM Harness (Zero External Dependencies) --------------------------------

class MiniTextNode {
  nodeType = 3
  textContent: string
  parentNode: MiniElement | null = null
  constructor(text: string) {
    this.textContent = String(text)
  }
}

class MiniClassList {
  private set = new Set<string>()
  syncFromString(str: string) { this.set = new Set(String(str || '').split(/\s+/).filter(Boolean)) }
  add(...tokens: string[]) { for (const t of tokens) if (t) this.set.add(t) }
  remove(...tokens: string[]) { for (const t of tokens) this.set.delete(t) }
  toggle(token: string, force?: boolean) {
    const next = force !== undefined ? Boolean(force) : !this.set.has(token)
    if (next) this.set.add(token); else this.set.delete(token)
    return next
  }
  contains(token: string) { return this.set.has(token) }
  toString() { return Array.from(this.set).join(' ') }
}

class MiniElement {
  nodeType = 1
  tagName: string
  id = ''
  type = ''
  value = ''
  checked = false
  placeholder = ''
  title = ''
  href = ''
  src = ''
  download = ''
  rel = ''
  disabled = false
  hidden = false
  scrolledIntoView = false
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  childNodes: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  classList = new MiniClassList()
  private listeners = new Map<string, Array<{ fn: (e: unknown) => void; capture: boolean }>>()

  constructor(tagName = 'DIV') { this.tagName = tagName.toUpperCase() }
  get className() { return this.classList.toString() }
  set className(val: string) { this.classList.syncFromString(val) }
  get children(): MiniElement[] { return this.childNodes.filter((n): n is MiniElement => n.nodeType === 1) }
  get firstChild(): MiniElement | MiniTextNode | null { return this.childNodes[0] ?? null }
  get textContent(): string { return this.childNodes.map((c) => c.textContent).join('') }
  set textContent(val: string) { this.childNodes = val === '' ? [] : [new MiniTextNode(String(val))] }
  appendChild<T extends MiniElement | MiniTextNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this; this.childNodes.push(child); return child
  }
  insertBefore<T extends MiniElement | MiniTextNode>(child: T, ref: MiniElement | MiniTextNode | null): T {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    const idx = ref ? this.childNodes.indexOf(ref) : -1
    if (idx < 0) this.childNodes.push(child); else this.childNodes.splice(idx, 0, child)
    return child
  }
  removeChild<T extends MiniElement | MiniTextNode>(child: T): T {
    const idx = this.childNodes.indexOf(child)
    if (idx >= 0) this.childNodes.splice(idx, 1)
    child.parentNode = null; return child
  }
  replaceChildren(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (const c of [...this.childNodes]) c.parentNode = null
    this.childNodes = []
    for (const n of nodes) if (typeof n === 'string') this.appendChild(new MiniTextNode(n)); else if (n) this.appendChild(n)
  }
  remove() { this.parentNode?.removeChild(this) }
  contains(node: unknown): boolean {
    if (node === this) return true
    return this.childNodes.some((c) => c === node || (c instanceof MiniElement && c.contains(node)))
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value))
    if (name === 'id') this.id = String(value)
    if (name === 'class') this.className = String(value)
    if (name === 'type') this.type = String(value)
    if (name === 'title') this.title = String(value)
    if (name === 'href') this.href = String(value)
    if (name === 'src') this.src = String(value)
    if (name === 'download') this.download = String(value)
    if (name === 'rel') this.rel = String(value)
    if (name.startsWith('data-')) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
      this.dataset[camel] = String(value)
    }
  }
  getAttribute(name: string): string | null {
    if (name === 'id') return this.id || null
    if (name === 'class') return this.className || null
    return this.attributes.has(name) ? this.attributes.get(name)! : null
  }
  addEventListener(type: string, fn: (e: unknown) => void, opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
    const list = this.listeners.get(type) || []
    list.push({ fn, capture })
    this.listeners.set(type, list)
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    const list = this.listeners.get(type)
    if (!list) return
    this.listeners.set(type, list.filter((item) => item.fn !== fn))
  }
  dispatchEvent(evt: Record<string, unknown>) {
    const eventObj: Record<string, unknown> & {
      defaultPrevented: boolean
      propagationStopped: boolean
      immediateStopped: boolean
    } = {
      defaultPrevented: false,
      propagationStopped: false,
      immediateStopped: false,
      target: this,
      currentTarget: this,
      preventDefault() {
        this.defaultPrevented = true
      },
      stopPropagation() {
        this.propagationStopped = true
      },
      stopImmediatePropagation() {
        this.immediateStopped = true
        this.propagationStopped = true
      },
      ...evt,
    }
    const list = [...(this.listeners.get(String(eventObj.type ?? '')) || [])]
    // Run capture listeners first, then bubble listeners
    const ordered = [...list.filter((l) => l.capture), ...list.filter((l) => !l.capture)]
    for (const entry of ordered) {
      if (eventObj.immediateStopped) break
      entry.fn(eventObj)
    }
    return !eventObj.defaultPrevented
  }
  click() {
    if (!this.disabled) this.dispatchEvent({ type: 'click' })
  }
  focus() {}
  scrollIntoView() {
    this.scrolledIntoView = true
  }
  matches(selector: string): boolean {
    const parts = selector.split(',').map((s) => s.trim()).filter(Boolean)
    return parts.some((sel) => this.matchesSingle(sel))
  }
  private matchesSingle(sel: string): boolean {
    let rest = sel
    const notHidden = rest.includes(':not(.hidden)')
    if (notHidden) {
      if (this.classList.contains('hidden')) return false
      rest = rest.replace(/:not\(\.hidden\)/g, '')
    }
    const attrMatches = [...rest.matchAll(/\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g)]
    rest = rest.replace(/\[[^\]]+\]/g, '')
    for (const m of attrMatches) {
      const attr = m[1] ?? ''
      const expected = m[2]
      const actual = attr.startsWith('data-')
        ? this.dataset[attr.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())]
        : this.getAttribute(attr)
      if (expected !== undefined) {
        if (actual !== expected) return false
      } else if (actual === undefined || actual === null) {
        return false
      }
    }
    const tokens = rest.match(/([#.][^#.]+)|([^#.]+)/g) || []
    for (const tok of tokens) {
      if (tok.startsWith('#')) {
        if (this.id !== tok.slice(1)) return false
      } else if (tok.startsWith('.')) {
        if (!this.classList.contains(tok.slice(1))) return false
      } else if (tok && this.tagName !== tok.toUpperCase()) {
        return false
      }
    }
    return true
  }
  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = []
    const walk = (node: MiniElement) => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child)
        walk(child)
      }
    }
    walk(this)
    return out
  }
  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

function createMiniEnv() {
  const body = new MiniElement('BODY')
  const docListeners = new Map<string, Array<{ fn: (e: unknown) => void; capture: boolean }>>()
  const winListeners = new Map<string, Array<(e: unknown) => void>>()

  const doc = {
    body,
    createElement: (tag: string) => new MiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (t: string) => new MiniTextNode(t),
    getElementById: (id: string) => body.querySelector(`#${id}`),
    querySelector: (sel: string) => body.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
    addEventListener(type: string, fn: (e: unknown) => void, opts?: boolean | { capture?: boolean }) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
      const list = docListeners.get(type) || []
      list.push({ fn, capture })
      docListeners.set(type, list)
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      const list = docListeners.get(type)
      if (!list) return
      docListeners.set(type, list.filter((x) => x.fn !== fn))
    },
    dispatchEvent(evt: Record<string, unknown>) {
      const e: Record<string, unknown> & { defaultPrevented: boolean; immediateStopped: boolean } = {
        defaultPrevented: false,
        immediateStopped: false,
        preventDefault() {
          this.defaultPrevented = true
        },
        stopPropagation() {},
        stopImmediatePropagation() {
          this.immediateStopped = true
        },
        ...evt,
      }
      const list = [...(docListeners.get(String(e.type ?? '')) || [])]
      const ordered = [...list.filter((l) => l.capture), ...list.filter((l) => !l.capture)]
      for (const entry of ordered) {
        if (e.immediateStopped) break
        entry.fn(e)
      }
      return !e.defaultPrevented
    },
  }

  const copiedTexts: string[] = []
  const win = {
    location: { origin: 'https://xuzhang.test', pathname: '/', search: '' },
    navigator: {
      clipboard: {
        writeText: vi.fn(async (txt: string) => {
          copiedTexts.push(txt)
        }),
      },
    },
    URL: {
      createObjectURL: vi.fn(() => 'blob:xuzhang-zip'),
      revokeObjectURL: vi.fn(),
    },
    addEventListener(type: string, fn: (e: unknown) => void) {
      const list = winListeners.get(type) || []
      list.push(fn)
      winListeners.set(type, list)
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      const list = winListeners.get(type)
      if (!list) return
      winListeners.set(type, list.filter((f) => f !== fn))
    },
    dispatchEvent(evt: { type: string; detail?: unknown }) {
      for (const fn of [...(winListeners.get(evt.type) || [])]) fn(evt)
      return true
    },
  }
  ;(doc as unknown as { defaultView: unknown }).defaultView = win

  return { doc, win, body, copiedTexts }
}

function makeJsonResponse(status: number, body: unknown, extraHeaders: Record<string, string> = {}) {
  const hdrs = new Map<string, string>([['content-type', 'application/json; charset=utf-8']])
  for (const [k, v] of Object.entries(extraHeaders)) hdrs.set(k.toLowerCase(), v)
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k: string) => hdrs.get(k.toLowerCase()) ?? null },
    json: async () => body,
    text: async () => JSON.stringify(body),
  }
}

function makeSampleArtifacts() {
  return [
    {
      id: 'art_html01',
      projectId: 'prj_demo',
      fileId: 'fil_ppt_html',
      kind: 'design_draft',
      title: 'PPT排版设计稿.html',
      summary: '3 套评审答辩版式交互比稿',
      status: 'active',
      fileState: 'available',
      filename: 'PPT排版设计稿.html',
      path: 'deliverables/设计稿/PPT排版设计稿.html',
      previewKind: 'html_draft',
      effectiveVersionNum: 4,
      versionLabel: 'v4',
      includeInPack: false,
      activeShareCount: 1,
      hasActiveShare: true,
    },
    {
      id: 'art_doc01',
      projectId: 'prj_demo',
      fileId: 'fil_feasibility',
      kind: 'official',
      title: '智慧政务云可研报告.docx',
      summary: '128 页 · 建设必要性、技术路线与投资回报研究',
      status: 'active',
      fileState: 'available',
      filename: '智慧政务云可研报告.docx',
      path: 'deliverables/正式交付/智慧政务云可研报告.docx',
      previewKind: 'a4_doc',
      effectiveVersionNum: 4,
      versionLabel: 'v4',
      includeInPack: true,
      activeShareCount: 1,
      hasActiveShare: true,
    },
    {
      id: 'art_aux01',
      projectId: 'prj_demo',
      fileId: 'fil_speech',
      kind: 'companion',
      title: '汇报演讲提纲.docx',
      summary: '内部辅助 · 15 分钟评标口播稿',
      status: 'active',
      fileState: 'available',
      filename: '汇报演讲提纲.docx',
      path: 'deliverables/辅助参考/汇报演讲提纲.docx',
      previewKind: 'a4_doc',
      effectiveVersionNum: 3,
      versionLabel: 'v3',
      includeInPack: false,
      activeShareCount: 0,
      hasActiveShare: false,
    },
  ]
}

function mountShellDom(env: ReturnType<typeof createMiniEnv>) {
  const centerIsland = env.doc.createElement('section')
  centerIsland.id = 'v5-shell-center-island'
  const subbarHost = env.doc.createElement('div')
  subbarHost.id = 'v5-shell-subbar-host'
  const ribbon = env.doc.createElement('div')
  ribbon.id = 'v5-left-subbar'
  ribbon.className = 'v5-pane-ribbon'
  const ribbonRight = env.doc.createElement('div')
  ribbonRight.className = 'v5-canvas-ribbon-right'
  const verChip = env.doc.createElement('button')
  verChip.id = 'v5-subbar-ver-chip'
  verChip.textContent = 'v4 · 版本记录'
  ribbonRight.appendChild(verChip)
  ribbon.appendChild(ribbonRight)
  subbarHost.appendChild(ribbon)
  centerIsland.appendChild(subbarHost)
  env.body.appendChild(centerIsland)
  return { centerIsland, subbarHost, ribbonRight, verChip }
}

afterEach(() => {
  syncChatAndPreviewProject({ project: null, files: [], annotations: [] })
  state.projects = []
  setActiveSpace('repo')
})

describe('XuZhang V5 Track Blue-3: Locked A3-3 Floating Popover, Share Modal & Left-Rail Locate', () => {
  it('enforces hard craft & security gates (0 backdrop-filter, 0 innerHTML, 0 window.confirm, 0 yellow/beige, <=800 lines, 580x440px)', async () => {
    const filesToAudit = [
      'features/v5-artifacts/api-artifacts.js',
      'features/v5-artifacts/a3-popover.js',
      'features/v5-artifacts/share-modal.js',
      'features/v5-artifacts/index.js',
      'features/v5-artifacts/share-guest-artifact-view.js',
      'features/v5-canvas/html-draft-viewer.js',
      'styles/features/v5-artifacts/index.css',
    ]
    const bannedYellowBeige = [
      '#faf8f4', '#f7eedd', '#fffdf8', '#fcf9f2', '#fdf9f1', '#fbf0d9', '#f4ede0', '#fefce8', '#fffbeb', '#f5f5dc',
    ]

    for (const rel of filesToAudit) {
      const src = await readFile(path.join(WEB_DIR, rel), 'utf8')
      const lineCount = src.trimEnd().split('\n').length
      expect(lineCount, `${rel} must be <= 800 lines`).toBeLessThanOrEqual(800)
      expect(src.toLowerCase(), `${rel} must have 0 backdrop-filter`).not.toContain('backdrop-filter')
      expect(src, `${rel} must have 0 innerHTML/outerHTML/insertAdjacentHTML`).not.toMatch(
        /\.(?:innerHTML|outerHTML)\s*=|insertAdjacentHTML|document\.write\s*\(/,
      )
      expect(src, `${rel} must have 0 window.confirm/alert/prompt`).not.toMatch(
        /\bwindow\.(?:confirm|alert|prompt)\s*\(/,
      )
      for (const hex of bannedYellowBeige) {
        expect(src.toLowerCase(), `${rel} must have 0 yellow/beige hex (${hex})`).not.toContain(hex)
      }
    }

    const css = await readFile(path.join(WEB_DIR, 'styles/features/v5-artifacts/index.css'), 'utf8')
    expect(css).toContain('width: 580px')
    expect(css).toContain('height: 440px')
    expect(css).toContain('max-width: calc(100% - 24px)')
    expect(css).toContain('max-height: calc(100% - 56px)')
    expect(css).toContain('#v5-shell-center-island { position: relative; }')
  })

  it('mounts #v5-btn-artifacts-entry before #v5-subbar-ver-chip in repo space ONLY, navigates all 5 categories, and honors SSE fresh dot', async () => {
    const env = createMiniEnv()
    const { centerIsland, ribbonRight, verChip } = mountShellDom(env)
    const sampleArtifacts = makeSampleArtifacts()

    syncChatAndPreviewProject({
      project: { id: 'prj_demo', title: '智慧政务云一期' },
      files: [],
    })
    state.previewArtifacts = sampleArtifacts
    setActiveSpace('repo')

    const ctrl = createV5ArtifactsController(
      {},
      { doc: env.doc, win: env.win, autoHydrate: false, exposeGlobal: false },
    )
    ctrl.mount()

    // Trigger mounted immediately to the left of #v5-subbar-ver-chip
    const trigger = ribbonRight.querySelector('#v5-btn-artifacts-entry')
    expect(trigger).not.toBeNull()
    expect(ribbonRight.children[0]).toBe(trigger)
    expect(ribbonRight.children[1]).toBe(verChip)
    expect(trigger!.querySelector('#v5-a3-entry-count')?.textContent).toBe('3')
    expect(trigger!.querySelector('#v5-a3-fresh-dot')).toBeNull()

    // SSE artifact_upserted lights #v5-a3-fresh-dot and updates count
    env.win.dispatchEvent({
      type: 'xuzhang:artifact-upserted',
      detail: {
        projectId: 'prj_demo',
        reason: 'created',
        artifact: {
          id: 'art_html02',
          projectId: 'prj_demo',
          fileId: 'fil_dash',
          kind: 'design_draft',
          title: '仪表盘大屏布局方案.html',
          summary: '监控大屏交互原型',
          status: 'active',
          fileState: 'available',
          filename: '仪表盘大屏布局方案.html',
          previewKind: 'html_draft',
          effectiveVersionNum: 1,
          versionLabel: 'v1',
          includeInPack: false,
          activeShareCount: 0,
          hasActiveShare: false,
        },
      },
    })
    expect(trigger!.querySelector('#v5-a3-entry-count')?.textContent).toBe('4')
    expect(trigger!.querySelector('#v5-a3-fresh-dot')).not.toBeNull()

    // Clicking trigger opens .v5-a3-popover inside #v5-shell-center-island & clears fresh dot
    trigger!.click()
    expect(ctrl.isPopoverOpen()).toBe(true)
    expect(trigger!.querySelector('#v5-a3-fresh-dot')).toBeNull()
    const popover = centerIsland.querySelector('.v5-a3-popover')
    expect(popover).not.toBeNull()
    expect(popover!.classList.contains('hidden')).toBe(false)

    // Verify all 5 categories filter accurately
    expect(popover!.querySelectorAll('.v5-a3-cat-btn').length).toBe(5)
    expect(popover!.querySelectorAll('.v5-a3-row').length).toBe(4)

    popover!.querySelector('[data-artifact-cat="design_draft"]')?.click()
    expect(popover!.querySelectorAll('.v5-a3-row').length).toBe(2)

    popover!.querySelector('[data-artifact-cat="official"]')?.click()
    expect(popover!.querySelectorAll('.v5-a3-row').length).toBe(1)

    popover!.querySelector('[data-artifact-cat="companion"]')?.click()
    expect(popover!.querySelectorAll('.v5-a3-row').length).toBe(1)

    popover!.querySelector('[data-artifact-cat="shared"]')?.click()
    expect(popover!.querySelectorAll('.v5-a3-row').length).toBe(2)

    // SSE artifact_archived removes item & decrements count
    env.win.dispatchEvent({
      type: 'xuzhang:artifact-archived',
      detail: { projectId: 'prj_demo', reason: 'trashed', artifactId: 'art_aux01', fileId: 'fil_speech' },
    })
    expect(trigger!.querySelector('#v5-a3-entry-count')?.textContent).toBe('3')

    // Switching to Personal Space hides trigger & closes popover
    setActiveSpace('personal')
    ctrl.sync()
    expect(ribbonRight.querySelector('#v5-btn-artifacts-entry')).toBeNull()
    expect(ctrl.isPopoverOpen()).toBe(false)

    ctrl.destroy()
  })

  it('wires row click -> canvas focus, [定位] -> dualSpaceRail.locateFile pulse, and [一键打包正件 .zip]', async () => {
    const env = createMiniEnv()
    mountShellDom(env)

    const railMount = env.doc.createElement('div')
    const subbarMount = env.doc.createElement('div')
    env.body.appendChild(railMount)
    env.body.appendChild(subbarMount)

    const repoFiles = [
      { id: 'fil_ppt_html', filename: 'PPT排版设计稿.html', path: 'deliverables/设计稿/PPT排版设计稿.html', area: 'deliverables', lifecycleBucket: 'output' },
      { id: 'fil_feasibility', filename: '智慧政务云可研报告.docx', path: 'deliverables/正式交付/智慧政务云可研报告.docx', area: 'deliverables', lifecycleBucket: 'final' },
    ]
    const proj = { id: 'prj_demo', title: '智慧政务云一期' }
    state.projects = [proj]
    syncChatAndPreviewProject({ project: proj, files: repoFiles })
    state.previewArtifacts = makeSampleArtifacts()
    state.railCollapsed = true

    const dualSpaceRail = createDualSpaceRailController({
      subbarMountEl: subbarMount,
      railMountEl: railMount,
      doc: env.doc,
      win: env.win,
    })
    dualSpaceRail.sync()

    const canvasFocusEvents: unknown[] = []
    env.win.addEventListener('xuzhang:canvas-focus', (e: unknown) => {
      canvasFocusEvents.push((e as { detail?: unknown })?.detail)
    })

    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/artifacts/pack.zip')) {
        return {
          ok: true,
          status: 200,
          headers: {
            get: (k: string) =>
              k.toLowerCase() === 'content-disposition'
                ? "attachment; filename=\"pack.zip\"; filename*=UTF-8''%E6%AD%A3%E5%BC%8F%E6%AD%A3%E4%BB%B6.zip"
                : k.toLowerCase() === 'x-pack-file-count'
                  ? '1'
                  : 'application/zip',
          },
          blob: async () => new Blob(['PK\x03\x04'], { type: 'application/zip' }),
          arrayBuffer: async () => new Uint8Array([0x50, 0x4b, 0x03, 0x04]).buffer,
        }
      }
      return makeJsonResponse(200, { artifacts: state.previewArtifacts })
    })

    const toasts: string[] = []
    const ctrl = createV5ArtifactsController(
      { v5Shell: { dualSpaceRail } },
      {
        doc: env.doc,
        win: env.win,
        fetchImpl: fetchMock,
        autoHydrate: false,
        exposeGlobal: false,
        onShowToast: (m: string) => toasts.push(m),
      },
    )
    ctrl.mount()
    ctrl.openPopover()

    // Click HTML row -> closes popover & dispatches xuzhang:canvas-focus with previewKind: 'html_draft'
    const htmlRow = env.doc.querySelector('[data-artifact-id="art_html01"]')
    expect(htmlRow).not.toBeNull()
    htmlRow!.click()
    expect(ctrl.isPopoverOpen()).toBe(false)
    expect(canvasFocusEvents.length).toBe(1)
    expect((canvasFocusEvents[0] as Record<string, unknown>).previewKind).toBe('html_draft')
    expect((canvasFocusEvents[0] as Record<string, unknown>).artifactId).toBe('art_html01')

    // Re-open & click [定位] -> expands collapsed rail & pulses .is-located on target leaf
    ctrl.openPopover()
    const locBtn = env.doc.querySelector('[data-action="locate-artifact"][data-file-id="fil_ppt_html"]')
    expect(locBtn).not.toBeNull()
    locBtn!.click()
    expect(ctrl.isPopoverOpen()).toBe(false)
    expect(state.railCollapsed).toBe(false)
    const locatedLeaf = railMount.querySelector('[data-file-id="fil_ppt_html"]')
    expect(locatedLeaf).not.toBeNull()
    expect(locatedLeaf!.classList.contains('is-located')).toBe(true)
    expect(locatedLeaf!.querySelector('.v5-tree-loc-pill')?.textContent).toBe('已定位')

    // Re-open & click [一键打包正件 .zip (1)] -> real fetch to pack.zip?kind=official
    ctrl.openPopover()
    const zipBtn = env.doc.querySelector('#v5-a3-btn-pack-zip')
    expect(zipBtn).not.toBeNull()
    zipBtn!.click()
    await new Promise((r) => setTimeout(r, 10))
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/container/v1/projects/prj_demo/artifacts/pack.zip?kind=official'),
      expect.any(Object),
    )
    expect(toasts.some((t) => t.includes('正式正件'))).toBe(true)

    ctrl.destroy()
    dualSpaceRail.destroy()
  })

  it('supports Share Modal CRUD (POST/GET/PATCH/DELETE with 2-click inline revoke) and enforces strict Esc priority: Share Modal -> A3-3 Popover -> Canvas Fullscreen', async () => {
    const env = createMiniEnv()
    mountShellDom(env)

    const canvasRoot = env.doc.createElement('div')
    canvasRoot.id = 'v5-canvas-root'
    const viewport = env.doc.createElement('div')
    canvasRoot.appendChild(viewport)
    env.body.appendChild(canvasRoot)

    const proj = { id: 'prj_demo', title: '智慧政务云一期' }
    syncChatAndPreviewProject({ project: proj, files: [] })
    state.previewArtifacts = makeSampleArtifacts()

    const shareStore: Array<Record<string, unknown>> = []
    const fetchMock = vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      const method = (init?.method || 'GET').toUpperCase()
      if (url.includes('/artifacts/shares') && method === 'POST') {
        const body = JSON.parse(init?.body || '{}')
        const created = {
          id: 'shr_new01',
          projectId: 'prj_demo',
          tokenPrefix: 'ab12cd34',
          scope: body.scope,
          artifactId: body.artifactId || null,
          versionMode: body.versionMode || 'live_head',
          allowDownload: body.allowDownload !== false,
          hasPasscode: Boolean(body.passcode),
          status: 'active',
          expiresAt: body.expiresInDays ? new Date(Date.now() + body.expiresInDays * 86_400_000).toISOString() : null,
          viewCount: 0,
        }
        shareStore.push(created)
        return makeJsonResponse(201, { share: created, token: 'ab12cd34_secret_token', shareUrl: '/share/ab12cd34_secret_token' })
      }
      if (url.includes('/artifacts/shares/') && method === 'PATCH') {
        const patch = JSON.parse(init?.body || '{}') as Record<string, unknown>
        const share = shareStore[0]!
        Object.assign(share, patch)
        if (patch.versionMode === 'locked_snapshot') share.lockedVersionLabel = 'v4'
        return makeJsonResponse(200, { share })
      }
      if (url.includes('/artifacts/shares/') && method === 'DELETE') {
        shareStore.splice(0, 1)
        return makeJsonResponse(200, { revoked: true, id: 'shr_new01' })
      }
      if (url.includes('/artifacts/shares') && method === 'GET') {
        return makeJsonResponse(200, { projectId: 'prj_demo', shares: [...shareStore] })
      }
      return makeJsonResponse(200, { projectId: 'prj_demo', artifacts: state.previewArtifacts })
    })

    // Simulate Canvas Fullscreen listener bound in bubble phase on document (just like v5-canvas/index.js)
    const canvasCtrl = createV5CanvasController({
      rootEl: canvasRoot,
      viewportEl: viewport,
      skipAutoStandalone: true,
    })
    canvasCtrl.setFullscreen(true)
    expect(canvasCtrl.isFullscreen()).toBe(true)

    const ctrl = createV5ArtifactsController(
      {},
      { doc: env.doc, win: env.win, fetchImpl: fetchMock, autoHydrate: false, exposeGlobal: false },
    )
    ctrl.mount()
    ctrl.openPopover()

    // Open Share Modal from A3-3 popover row
    const shareBtn = env.doc.querySelector('[data-action="share-artifact"][data-artifact-id="art_doc01"]')
    expect(shareBtn).not.toBeNull()
    shareBtn!.click()
    await new Promise((r) => setTimeout(r, 10))
    expect(ctrl.isShareModalOpen()).toBe(true)
    expect(ctrl.isPopoverOpen()).toBe(true)

    // Create share link (POST) + auto-copy URL
    env.doc.querySelector('#v5-art-sh-create-btn')?.click()
    await new Promise((r) => setTimeout(r, 20))
    expect(env.copiedTexts[0]).toBe('https://xuzhang.test/share/ab12cd34_secret_token')
    expect(env.doc.querySelector('.v5-art-sh-row')).not.toBeNull()

    // Toggle live_head -> locked_snapshot (PATCH)
    env.doc.querySelector('[data-action="toggle-share-mode"]')?.click()
    await new Promise((r) => setTimeout(r, 15))
    expect(shareStore[0]?.versionMode).toBe('locked_snapshot')

    // Toggle allowDownload (PATCH)
    env.doc.querySelector('[data-action="toggle-share-download"]')?.click()
    await new Promise((r) => setTimeout(r, 15))
    expect(shareStore[0]?.allowDownload).toBe(false)

    // 2-click inline revoke (ZERO window.confirm!)
    env.doc.querySelector('[data-action="revoke-share"]')?.click()
    expect(shareStore.length).toBe(1) // 1st click only enters inline confirm state!
    env.doc.querySelector('[data-action="confirm-revoke-share"]')?.click()
    await new Promise((r) => setTimeout(r, 15))
    expect(shareStore.length).toBe(0)

    // Verify deterministic Esc stack:
    // Attach bubble-phase fullscreen exit listener mirroring v5-canvas/index.js:onEscapeKeyDown
    env.doc.addEventListener('keydown', (e: unknown) => {
      const ke = e as { key: string; defaultPrevented: boolean }
      if (ke.key !== 'Escape' || ke.defaultPrevented) return
      if (env.doc.body.querySelector('.v5-art-share-scrim:not(.hidden), .v5-a3-popover:not(.hidden)')) return
      canvasCtrl.setFullscreen(false)
    })

    // Esc #1 -> closes Share Modal ONLY (Popover & Fullscreen stay open!)
    env.doc.dispatchEvent({ type: 'keydown', key: 'Escape' })
    expect(ctrl.isShareModalOpen()).toBe(false)
    expect(ctrl.isPopoverOpen()).toBe(true)
    expect(canvasCtrl.isFullscreen()).toBe(true)

    // Esc #2 -> closes A3-3 Popover ONLY (Fullscreen stays open!)
    env.doc.dispatchEvent({ type: 'keydown', key: 'Escape' })
    expect(ctrl.isPopoverOpen()).toBe(false)
    expect(canvasCtrl.isFullscreen()).toBe(true)

    // Esc #3 -> exits Canvas Fullscreen!
    env.doc.dispatchEvent({ type: 'keydown', key: 'Escape' })
    expect(canvasCtrl.isFullscreen()).toBe(false)

    // Verify counts helper excludes trashed items
    const counts = computeArtifactCategoryCounts([
      ...makeSampleArtifacts(),
      { id: 'art_trashed', kind: 'official', status: 'active', fileState: 'trashed', includeInPack: true },
    ])
    expect(counts.all).toBe(3)
    expect(counts.officialPackCount).toBe(1)

    ctrl.destroy()
    canvasCtrl.destroy()
  })
})
