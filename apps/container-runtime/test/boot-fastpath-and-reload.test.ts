import { readFile } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { JSON_GZIP_THRESHOLD_BYTES, sendJson } from '../server/routes/helpers.ts'
import { WEB_DIR } from './helpers/read-web-css.ts'
// @ts-expect-error Browser ESM module tested directly in Node
import * as extrasApi from '../web/features/v5-extras/api-extras.js'
import {
  RELOAD_RESTORE_STORAGE_KEY,
  RELOAD_RESTORE_TTL_MS,
  applyReloadRestoreState,
  consumeReloadRestoreSnapshot,
  detectBootMode,
  ensureSheetCanvasCssLoaded,
  hydrateStorefrontCoverImages,
  markBootReady,
  peekReloadRestoreSnapshot,
  reloadPreservingWorkspaceState,
  runStandalonePreviewFastPath,
  startParallelBootPrefetch,
// @ts-expect-error Browser ESM module tested directly in Node
} from '../web/modules/boot-fastpath.js'
// @ts-expect-error Browser ESM module tested directly in Node
import { createV5Integration } from '../web/features/v5-integration.js'
// @ts-expect-error Browser ESM module tested directly in Node
import { state, syncChatAndPreviewProject } from '../web/modules/state.js'

class MiniNode {
  tagName: string
  id = ''
  className = ''
  textContent = ''
  scrollTop = 0
  parentNode: MiniNode | null = null
  childNodes: MiniNode[] = []
  attrs = new Map<string, string>()
  dataset: Record<string, string> = {}
  listeners = new Map<string, Array<(e?: unknown) => void>>()
  content: MiniNode | null = null

  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase()
  }

  get classList() {
    const self = this
    const read = () => self.className.split(/\s+/).filter(Boolean)
    const write = (arr: string[]) => {
      self.className = Array.from(new Set(arr)).join(' ')
    }
    return {
      add: (...cls: string[]) => write([...read(), ...cls]),
      remove: (...cls: string[]) => write(read().filter((c) => !cls.includes(c))),
      contains: (c: string) => read().includes(c),
      toggle: (c: string, force?: boolean) => {
        const has = read().includes(c)
        const want = force === undefined ? !has : Boolean(force)
        if (want && !has) write([...read(), c])
        if (!want && has) write(read().filter((x) => x !== c))
        return want
      },
    }
  }

  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v))
    if (k === 'id') this.id = String(v)
    if (k === 'class') this.className = String(v)
    if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
      this.dataset[camel] = String(v)
    }
  }

  getAttribute(k: string) {
    if (k === 'id') return this.id || null
    if (k === 'class') return this.className || null
    return this.attrs.has(k) ? this.attrs.get(k)! : null
  }

  appendChild(child: MiniNode) {
    if (child.parentNode) {
      child.parentNode.childNodes = child.parentNode.childNodes.filter((n) => n !== child)
    }
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }

  append(...nodes: MiniNode[]) {
    for (const n of nodes) this.appendChild(n)
  }

  replaceChildren(...nodes: MiniNode[]) {
    for (const c of this.childNodes) c.parentNode = null
    this.childNodes = []
    for (const n of nodes) this.appendChild(n)
  }

  remove() {
    if (!this.parentNode) return
    this.parentNode.childNodes = this.parentNode.childNodes.filter((n) => n !== this)
    this.parentNode = null
  }

  addEventListener(type: string, fn: (e?: unknown) => void) {
    const arr = this.listeners.get(type) ?? []
    arr.push(fn)
    this.listeners.set(type, arr)
  }

  matchesSelector(sel: string): boolean {
    if (sel.startsWith('#')) return this.id === sel.slice(1)
    if (sel.startsWith('.')) {
      const parts = sel.split('.').filter(Boolean)
      return parts.every((p) => this.classList.contains(p))
    }
    if (sel === 'img[data-src]') return this.tagName === 'IMG' && this.attrs.has('data-src')
    if (sel === 'link[data-sheet-canvas-css="loaded"]') {
      return this.tagName === 'LINK' && this.getAttribute('data-sheet-canvas-css') === 'loaded'
    }
    if (sel === 'link[rel="stylesheet"][href*="/sheet-canvas.css"]') {
      return (
        this.tagName === 'LINK' &&
        this.getAttribute('rel') === 'stylesheet' &&
        String(this.getAttribute('href') || '').includes('/sheet-canvas.css')
      )
    }
    if (sel === 'link[href]') return this.tagName === 'LINK' && this.attrs.has('href')
    return false
  }

  querySelectorAll(sel: string): MiniNode[] {
    const out: MiniNode[] = []
    const walk = (node: MiniNode) => {
      for (const child of node.childNodes) {
        if (child.matchesSelector(sel)) out.push(child)
        walk(child)
      }
    }
    walk(this)
    return out
  }

  querySelector(sel: string): MiniNode | null {
    return this.querySelectorAll(sel)[0] ?? null
  }
}

function makeMiniDom() {
  const htmlEl = new MiniNode('html')
  const head = new MiniNode('head')
  const body = new MiniNode('body')
  htmlEl.appendChild(head)
  htmlEl.appendChild(body)

  const byId = new Map<string, MiniNode>()
  const make = (tag: string, id = '', classes: string[] = []) => {
    const n = new MiniNode(tag)
    if (id) {
      n.id = id
      byId.set(id, n)
    }
    if (classes.length > 0) n.classList.add(...classes)
    return n
  }

  const bootSkeleton = make('div', 'boot-skeleton', ['boot-skeleton'])
  const storefront = make('div', 'layer-storefront', ['storefront-layer'])
  const app = make('div', 'app', ['studio-shell', 'hidden'])
  const mounts = make('div', 'v5-workroom-mounts', ['v5-workroom-mounts', 'hidden'])
  const canvasRoot = make('div', 'v5-canvas-root', ['v5-mount-slot', 'hidden'])
  const subbar = make('div', 'v5-canvas-subbar-mount')
  const viewport = make('div', 'v5-canvas-viewport-mount')
  const toast = make('div', 'v5-canvas-toast-mount')
  const idMount = make('div', 'v5-shell-identity-dialog-mount')
  const streamMount = make('div', 'v5-s2d-stream-mount')

  canvasRoot.append(subbar, viewport, toast)
  mounts.append(canvasRoot, idMount, streamMount)
  app.appendChild(mounts)
  body.append(bootSkeleton, storefront, app)

  const doc = {
    documentElement: htmlEl,
    head,
    body,
    title: '序章',
    createElement: (tag: string) => new MiniNode(tag),
    createTextNode: (txt: string) => {
      const n = new MiniNode('#text')
      n.textContent = txt
      return n
    },
    getElementById: (id: string) => byId.get(id) ?? null,
    querySelector: (sel: string) => htmlEl.querySelector(sel),
    querySelectorAll: (sel: string) => htmlEl.querySelectorAll(sel),
  }

  return {
    doc,
    nodes: { htmlEl, head, body, bootSkeleton, storefront, app, mounts, canvasRoot, viewport, idMount, streamMount },
    register: (n: MiniNode) => {
      if (n.id) byId.set(n.id, n)
      return n
    },
  }
}

function makeMemoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => {
      map.set(k, String(v))
    },
    removeItem: (k: string) => {
      map.delete(k)
    },
    clear: () => map.clear(),
  }
}

function makeJsonRes(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k: string) => (k.toLowerCase() === 'content-type' ? 'application/json' : null) },
    json: async () => body,
    text: async () => JSON.stringify(body),
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  syncChatAndPreviewProject({ project: null, files: [], annotations: [], masterDoc: null })
  state.activeSpace = 'repo'
  state.activeLeftTab = 'brief'
  state.activePreviewFile = null
  state.activeCanvasFileId = null
  state.personalSpaceFiles = []
  state.me = null
})

describe('P0: 0ms First-Paint Boot-Mode Gate & Deferred Storefront/Sheet Assets', () => {
  it('classifies share, standalone, workspace, and home routes accurately', () => {
    expect(detectBootMode({ pathname: '/share/tok_abc123', search: '', hash: '' })).toBe('share')
    expect(detectBootMode({ pathname: '/share/tok_abc123', search: '?standalone=preview', hash: '' })).toBe('share')
    expect(detectBootMode({ pathname: '/', search: '?project=prj_1&file=f1&standalone=preview', hash: '' })).toBe('standalone')
    expect(detectBootMode({ pathname: '/', search: '?view=workroom&space=personal&file=spf_1&standalone=preview', hash: '' })).toBe('standalone')
    expect(detectBootMode({ pathname: '/', search: '?project=prj_1', hash: '' })).toBe('workspace')
    expect(detectBootMode({ pathname: '/', search: '?view=workroom', hash: '' })).toBe('workspace')
    expect(detectBootMode({ pathname: '/', search: '?view=new', hash: '' })).toBe('workspace')
    expect(detectBootMode({ pathname: '/', search: '?intake=drop', hash: '' })).toBe('workspace')
    expect(detectBootMode({ pathname: '/', search: '?topupOrder=ord_1', hash: '' })).toBe('workspace')
    expect(detectBootMode({ pathname: '/', search: '', hash: '#workroom' })).toBe('workspace')
    expect(detectBootMode({ pathname: '/', search: '', hash: '' })).toBe('home')
    expect(detectBootMode({ pathname: '/', search: '?utm_source=demo', hash: '' })).toBe('home')
  })

  it('inlines synchronous boot-mode gate & solid-porcelain skeleton BEFORE styles.css, removes eager storefront covers, and defers sheet-canvas.css', async () => {
    const html = await readFile(path.join(WEB_DIR, 'index.html'), 'utf8')
    const baseCss = await readFile(path.join(WEB_DIR, 'styles', 'base.css'), 'utf8')
    const bootJs = await readFile(path.join(WEB_DIR, 'modules', 'boot-fastpath.js'), 'utf8')

    // Boot gate script + critical style appear BEFORE /styles.css
    const gateIdx = html.indexOf('id="boot-mode-gate"')
    const critCssIdx = html.indexOf('id="boot-mode-critical-css"')
    const stylesLinkIdx = html.indexOf('href="/styles.css"')
    expect(gateIdx).toBeGreaterThan(-1)
    expect(critCssIdx).toBeGreaterThan(gateIdx)
    expect(stylesLinkIdx).toBeGreaterThan(critCssIdx)

    // Zero eager Storefront cover downloads in initial HTML
    expect(html).not.toMatch(/<img[^>]*\ssrc="\/assets\/covers\/hush-0\d\.webp"/)
    expect(html).not.toContain('loading="eager"')
    expect(html.match(/data-src="\/assets\/covers\/hush-0\d\.webp"/g)).toHaveLength(8)

    // /sheet-canvas.css is wrapped in inert <template> (not render-blocking <link> in head)
    expect(html).toContain('<template id="sheet-canvas-css-template"><link rel="stylesheet" href="/sheet-canvas.css" /></template>')
    expect(html).not.toMatch(/^\s*<link\s+rel="stylesheet"\s+href="\/sheet-canvas\.css"/m)

    // Zero backdrop-filter and zero innerHTML across all boot-gate code & CSS
    expect(html.slice(gateIdx, stylesLinkIdx).toLowerCase()).not.toContain('backdrop-filter')
    expect(baseCss.toLowerCase()).not.toContain('backdrop-filter')
    expect(bootJs.toLowerCase()).not.toContain('backdrop-filter')
    expect(bootJs).not.toMatch(/\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML|document\.write/)

    // Execute the actual inline boot-mode script against sample URLs to verify exact DOM attributes
    const scriptMatch = html.match(/<script id="boot-mode-gate">([\s\S]*?)<\/script>/)
    expect(scriptMatch?.[1]).toBeTruthy()
    const runGate = (pathname: string, search: string, hash = '') => {
      let attr = ''
      const fn = new Function('window', 'document', 'URLSearchParams', scriptMatch![1]!)
      fn(
        { location: { pathname, search, hash } },
        { documentElement: { setAttribute: (k: string, v: string) => { if (k === 'data-boot-mode') attr = v } } },
        URLSearchParams,
      )
      return attr
    }
    expect(runGate('/', '')).toBe('home')
    expect(runGate('/', '?project=prj_1')).toBe('workspace')
    expect(runGate('/', '?project=prj_1&file=f_1&standalone=preview')).toBe('standalone')
    expect(runGate('/share/tok_99', '')).toBe('share')
  })

  it('hydrates deferred storefront covers on home activation and lazy-loads sheet-canvas.css on demand', () => {
    const { doc, nodes } = makeMiniDom()
    const img1 = new MiniNode('img')
    img1.setAttribute('data-src', '/assets/covers/hush-05.webp')
    const img2 = new MiniNode('img')
    img2.setAttribute('data-src', '/assets/covers/hush-04.webp')
    nodes.storefront.append(img1, img2)

    expect(hydrateStorefrontCoverImages(doc)).toBe(2)
    expect(img1.getAttribute('src')).toBe('/assets/covers/hush-05.webp')
    expect(img2.getAttribute('src')).toBe('/assets/covers/hush-04.webp')

    const tpl = new MiniNode('template')
    tpl.setAttribute('id', 'sheet-canvas-css-template')
    const linkInside = new MiniNode('link')
    linkInside.setAttribute('rel', 'stylesheet')
    linkInside.setAttribute('href', '/sheet-canvas.css?v=0123456789abcdef')
    tpl.content = new MiniNode('fragment')
    tpl.content.appendChild(linkInside)
    nodes.head.appendChild(tpl)
    // Register template by id in mini DOM
    const docWithTpl = {
      ...doc,
      getElementById: (id: string) => (id === 'sheet-canvas-css-template' ? tpl : doc.getElementById(id)),
    }

    expect(ensureSheetCanvasCssLoaded(docWithTpl)).toBe(true)
    const injected = nodes.head.querySelector('link[data-sheet-canvas-css="loaded"]')
    expect(injected?.getAttribute('href')).toBe('/sheet-canvas.css?v=0123456789abcdef')
    // Idempotent second call does not append duplicate link
    expect(ensureSheetCanvasCssLoaded(docWithTpl)).toBe(true)
    expect(nodes.head.querySelectorAll('link[data-sheet-canvas-css="loaded"]')).toHaveLength(1)

    markBootReady('workspace', doc)
    expect(nodes.htmlEl.getAttribute('data-boot-mode')).toBe('workspace')
    expect(nodes.htmlEl.getAttribute('data-boot-ready')).toBe('1')
    expect(nodes.bootSkeleton.classList.contains('hidden')).toBe(true)
  })
})

describe('P1: Dedicated ?standalone=preview Fast-Path', () => {
  it('opens a repo file directly via listProjectFiles + openFile while skipping Storefront, billing, workspace detail, and SSE', async () => {
    const { doc, nodes } = makeMiniDom()
    const win = {
      location: {
        pathname: '/',
        search: '?project=prj_alpha&file=fil_plan&standalone=preview',
        hash: '',
        href: 'http://localhost/?project=prj_alpha&file=fil_plan&standalone=preview',
        origin: 'http://localhost',
      },
      __v5Canvas: null as unknown,
    }
    vi.stubGlobal('window', win)
    vi.stubGlobal('document', doc)

    const called: string[] = []
    const apiClient = {
      listProjectFiles: vi.fn(async (pid: string) => {
        called.push(`listProjectFiles:${pid}`)
        return { files: [{ id: 'fil_plan', filename: '技术方案v1.md', path: 'deliverables/技术方案v1.md', area: 'deliverables' }] }
      }),
      listPersonalSpaceFiles: vi.fn(async () => {
        called.push('listPersonalSpaceFiles')
        return { files: [] }
      }),
      getDefinition: vi.fn(async () => { called.push('getDefinition'); return {} }),
      getMe: vi.fn(async () => { called.push('getMe'); return {} }),
      getCredits: vi.fn(async () => { called.push('getCredits'); return {} }),
      getBillingSummary: vi.fn(async () => { called.push('getBillingSummary'); return {} }),
      listProjects: vi.fn(async () => { called.push('listProjects'); return { projects: [] } }),
      getProjectDetail: vi.fn(async () => { called.push('getProjectDetail'); return {} }),
      getProjectMasterDoc: vi.fn(async () => { called.push('getProjectMasterDoc'); return {} }),
      getProjectReadme: vi.fn(async () => { called.push('getProjectReadme'); return {} }),
      connectProjectSse: vi.fn(() => { called.push('connectProjectSse') }),
    }

    const openedFiles: Array<{ file: unknown; opts: unknown }> = []
    const createCanvasController = vi.fn((opts: { skipAutoStandalone?: boolean; viewportEl?: MiniNode }) => {
      expect(opts.skipAutoStandalone).toBe(true)
      return {
        openFile: vi.fn(async (file: unknown, openOpts: unknown) => {
          const slot = new MiniNode('div')
          slot.classList.add('v5-canvas-slot', 'is-active')
          opts.viewportEl?.appendChild(slot)
          openedFiles.push({ file, opts: openOpts })
        }),
        openBrief: vi.fn(),
      }
    })

    const res = await runStandalonePreviewFastPath({
      apiClient,
      state,
      doc,
      win,
      createCanvasController,
    })

    expect(res.ok).toBe(true)
    // Boot skeleton sibling MUST be removed before v5Canvas mounts its slot (prevents 50/50 split!)
    expect(nodes.viewport.childNodes).toHaveLength(1)
    expect(nodes.viewport.childNodes[0]!.classList.contains('v5-canvas-slot')).toBe(true)
    expect(nodes.viewport.querySelector('.v5-canvas-skeleton')).toBeNull()
    expect(called).toEqual(['listProjectFiles:prj_alpha'])
    expect(apiClient.getDefinition).not.toHaveBeenCalled()
    expect(apiClient.getMe).not.toHaveBeenCalled()
    expect(apiClient.getCredits).not.toHaveBeenCalled()
    expect(apiClient.getBillingSummary).not.toHaveBeenCalled()
    expect(apiClient.listProjects).not.toHaveBeenCalled()
    expect(apiClient.getProjectDetail).not.toHaveBeenCalled()
    expect(apiClient.getProjectMasterDoc).not.toHaveBeenCalled()
    expect(apiClient.getProjectReadme).not.toHaveBeenCalled()
    expect(apiClient.connectProjectSse).not.toHaveBeenCalled()

    expect(nodes.storefront.classList.contains('hidden')).toBe(true)
    expect(nodes.app.classList.contains('hidden')).toBe(false)
    expect(nodes.mounts.classList.contains('hidden')).toBe(false)
    expect(nodes.canvasRoot.classList.contains('hidden')).toBe(false)
    expect(nodes.canvasRoot.classList.contains('is-canvas-fullscreen')).toBe(true)
    expect(nodes.body.classList.contains('v5-canvas-standalone-mode')).toBe(true)
    expect(openedFiles).toHaveLength(1)
    expect((openedFiles[0]!.file as { id: string }).id).toBe('fil_plan')
    expect(openedFiles[0]!.opts).toEqual({ space: 'repo', projectId: 'prj_alpha' })
  })

  it('opens a personal-space file directly via listPersonalSpaceFiles and handles 401 cleanly without flashing Storefront or corrupting URL', async () => {
    const { doc, nodes } = makeMiniDom()
    const replaceStateSpy = vi.fn()
    const win = {
      location: {
        pathname: '/',
        search: '?view=workroom&space=personal&file=spf_doc1&standalone=preview',
        hash: '',
        href: 'http://localhost/?view=workroom&space=personal&file=spf_doc1&standalone=preview',
        origin: 'http://localhost',
      },
      history: { replaceState: replaceStateSpy },
      __v5Canvas: null as unknown,
    }
    vi.stubGlobal('window', win)
    vi.stubGlobal('document', doc)

    let attempt = 0
    const apiClient = {
      listPersonalSpaceFiles: vi.fn(async () => {
        attempt += 1
        if (attempt === 1) {
          const err = new Error('Unauthorized') as Error & { status?: number }
          err.status = 401
          throw err
        }
        return { files: [{ id: 'spf_doc1', filename: '资质清单.pdf', path: '资质清单.pdf' }] }
      }),
      getMe: vi.fn(async () => ({ authenticated: false, authMode: 'local_account' })),
    }

    const openFileSpy = vi.fn(async (_file: unknown, _opts: unknown) => {})
    let capturedOnAuthSuccess: (() => Promise<void>) | null = null
    const dialogOpenSpy = vi.fn()
    const dialogCloseSpy = vi.fn()
    const createIdentityDialog = vi.fn((opts: { onAuthSuccess?: () => Promise<void> }) => {
      capturedOnAuthSuccess = opts.onAuthSuccess ?? null
      return { open: dialogOpenSpy, close: dialogCloseSpy }
    })

    const res = await runStandalonePreviewFastPath({
      apiClient,
      state,
      doc,
      win,
      createCanvasController: () => ({ openFile: openFileSpy, openBrief: vi.fn() }),
      createIdentityDialog,
    })

    expect(res.ok).toBe(false)
    expect(res.reason).toBe('unauthorized')
    // Never flashed Storefront and never corrupted URL to ?intake=drop
    expect(nodes.storefront.classList.contains('hidden')).toBe(true)
    expect(replaceStateSpy).not.toHaveBeenCalled()
    expect(win.location.search).toBe('?view=workroom&space=personal&file=spf_doc1&standalone=preview')
    expect(nodes.idMount.parentNode).toBe(nodes.body)
    expect(dialogOpenSpy).toHaveBeenCalledWith('login', { reason: '请登录后查看此独立预览文档' })

    // After login completes, reloads target personal file in-place!
    expect(capturedOnAuthSuccess).toBeTruthy()
    await capturedOnAuthSuccess!()
    expect(dialogCloseSpy).toHaveBeenCalledTimes(1)
    expect(openFileSpy).toHaveBeenCalledTimes(1)
    expect(openFileSpy.mock.calls[0]?.[0]).toMatchObject({ id: 'spf_doc1' })
    expect(openFileSpy.mock.calls[0]?.[1]).toEqual({ space: 'personal', projectId: null })
  })
})

describe('P2: State-Preserving 更新 Reload Snapshot Save/Restore & 30s TTL', () => {
  it('saves exact active file, space, tab, and scroll positions, preserves ?project= URL, and restores them on boot', async () => {
    const { doc, nodes } = makeMiniDom()
    const storage = makeMemoryStorage()

    const slot = new MiniNode('div')
    slot.classList.add('v5-canvas-slot', 'is-active')
    const desk = new MiniNode('div')
    desk.classList.add('v5-a4-desk')
    desk.scrollTop = 642
    slot.appendChild(desk)
    nodes.viewport.appendChild(slot)
    nodes.streamMount.scrollTop = 1185

    syncChatAndPreviewProject({
      project: { id: 'prj_99', title: '测试工程' },
      files: [
        { id: 'fil_readme', filename: 'README.md', path: 'README.md' },
        { id: 'fil_plan_v1', filename: '技术方案v1.md', path: 'deliverables/技术方案v1.md' },
      ],
    })
    state.activeSpace = 'repo'
    state.activeLeftTab = 'doc'
    state.activePreviewFile = { id: 'fil_plan_v1', filename: '技术方案v1.md', path: 'deliverables/技术方案v1.md' }

    const replaceState = vi.fn()
    const reload = vi.fn()
    const win = {
      location: { href: 'http://localhost/?view=workroom', reload },
      history: { replaceState },
      requestAnimationFrame: (cb: () => void) => cb(),
    }

    const baseNow = 1_700_000_000_000
    const saved = reloadPreservingWorkspaceState({
      state,
      doc,
      win,
      storage,
      canvas: { getState: () => ({ view: 'doc', file: state.activePreviewFile }) },
      now: baseNow,
    })

    expect(reload).toHaveBeenCalledTimes(1)
    expect(replaceState).toHaveBeenCalledWith({}, '', '/?project=prj_99')
    expect(saved).toMatchObject({
      chatProjectId: 'prj_99',
      previewProjectId: 'prj_99',
      activeSpace: 'repo',
      activeLeftTab: 'doc',
      activeFileId: 'fil_plan_v1',
      canvasScrollTop: 642,
      streamScrollTop: 1185,
      timestamp: baseNow,
    })

    // Fresh snapshot within 30s TTL is peekable and consumable once
    const peeked = peekReloadRestoreSnapshot({ storage, now: baseNow + 12_000 })
    expect(peeked?.activeFileId).toBe('fil_plan_v1')
    const consumed = consumeReloadRestoreSnapshot({ storage, now: baseNow + 15_000 })
    expect(consumed?.activeFileId).toBe('fil_plan_v1')
    expect(storage.getItem(RELOAD_RESTORE_STORAGE_KEY)).toBeNull()

    // Reset scrollTops to simulate fresh post-reload DOM and restore exact file + scrollTops
    desk.scrollTop = 0
    nodes.streamMount.scrollTop = 0
    const openRigidA4Doc = vi.fn(async (_file: unknown, _opts?: unknown) => {})
    const openBrief = vi.fn(async () => {})
    const syncSpy = vi.fn()

    await applyReloadRestoreState({
      snapshot: consumed,
      ctx: {
        workspaceCanvas: { getV5Canvas: () => ({ openRigidA4Doc, openBrief }) },
        v5Integration: { sync: syncSpy },
      },
      state,
      doc,
      win,
    })

    expect(openRigidA4Doc).toHaveBeenCalledTimes(1)
    expect(openRigidA4Doc.mock.calls[0]?.[0]).toMatchObject({ id: 'fil_plan_v1' })
    expect(openBrief).not.toHaveBeenCalled()
    expect(desk.scrollTop).toBe(642)
    expect(nodes.streamMount.scrollTop).toBe(1185)
  })

  it('preserves non-A4 repo file viewer mode (view=file for .json/.pdf/.xlsx/.png) across 更新 reload and background v5Integration.sync()', async () => {
    const { doc, nodes, register } = makeMiniDom()
    const storage = makeMemoryStorage()

    const slot = new MiniNode('div')
    slot.classList.add('v5-canvas-slot', 'is-active')
    const readerDesk = new MiniNode('div')
    readerDesk.classList.add('v5-reader-desk')
    readerDesk.scrollTop = 480
    slot.appendChild(readerDesk)
    nodes.viewport.appendChild(slot)

    const shellViewportHost = new MiniNode('div')
    shellViewportHost.id = 'v5-shell-viewport-host'
    shellViewportHost.dataset.v5ViewportMode = 'yield'
    shellViewportHost.classList.add('is-yielded')
    register(shellViewportHost)
    nodes.app.classList.add('v5-shell-active')
    state.layer = 'workroom'

    const jsonFile = { id: 'fil_json', filename: '报价参数清单.json', path: 'inputs/报价参数清单.json', mimeType: 'application/json' }
    syncChatAndPreviewProject({ project: { id: 'prj_json', title: '报价工程' }, files: [jsonFile] })
    state.activeSpace = 'repo'
    // Mirrors real runtime: setActiveLeftTab('file') is rejected by state.js, so activeLeftTab stays 'doc' while canvas view is 'file'
    state.activeLeftTab = 'doc'
    state.activePreviewFile = jsonFile

    const reload = vi.fn()
    const win = {
      location: { href: 'http://localhost/?project=prj_json', reload },
      history: { replaceState: vi.fn() },
      requestAnimationFrame: (cb: () => void) => cb(),
    }

    const baseNow = 1_700_000_000_000
    const saved = reloadPreservingWorkspaceState({
      state,
      doc,
      win,
      storage,
      canvas: { getState: () => ({ view: 'file', file: jsonFile }) },
      now: baseNow,
    })
    expect(saved.activeCanvasView).toBe('file')
    expect(saved.activeFileId).toBe('fil_json')
    expect(saved.canvasScrollTop).toBe(480)

    const consumed = consumeReloadRestoreSnapshot({ storage, now: baseNow + 1000 })
    readerDesk.scrollTop = 0

    let currentCanvasState: { view: string; file: unknown } = { view: 'brief', file: null }
    const openFile = vi.fn(async (file: unknown) => {
      currentCanvasState = { view: 'file', file }
    })
    const openRigidA4Doc = vi.fn(async (file: unknown) => {
      currentCanvasState = { view: 'doc', file }
    })
    const openBrief = vi.fn(async () => {
      currentCanvasState = { view: 'brief', file: null }
    })
    const mockCanvas = {
      openFile,
      openRigidA4Doc,
      openBrief,
      getState: () => currentCanvasState,
    }
    const integration = createV5Integration(
      { workspaceCanvas: { getV5Canvas: () => mockCanvas }, v5Shell: { sync: vi.fn() }, v5Stream: { syncFromState: vi.fn() } },
      { doc, win, exposeGlobal: false },
    )

    await applyReloadRestoreState({
      snapshot: consumed,
      ctx: { workspaceCanvas: { getV5Canvas: () => mockCanvas }, v5Integration: integration },
      state,
      doc,
      win,
    })

    expect(openFile).toHaveBeenCalledTimes(1)
    expect(openFile.mock.calls[0]?.[0]).toMatchObject({ id: 'fil_json' })
    expect(openRigidA4Doc).not.toHaveBeenCalled()
    expect(readerDesk.scrollTop).toBe(480)

    // Subsequent background hydration sync() MUST NOT downgrade view='file' back into openRigidA4Doc/openBrief!
    integration.sync()
    expect(openRigidA4Doc).not.toHaveBeenCalled()
    expect(openBrief).not.toHaveBeenCalled()
    expect(currentCanvasState.view).toBe('file')
  })

  it('ignores and cleans up stale reload snapshots older than 30s TTL', () => {
    const storage = makeMemoryStorage()
    const baseNow = 1_700_000_000_000
    storage.setItem(
      RELOAD_RESTORE_STORAGE_KEY,
      JSON.stringify({
        chatProjectId: 'prj_old',
        previewProjectId: 'prj_old',
        activeSpace: 'repo',
        activeLeftTab: 'doc',
        activeFileId: 'fil_old',
        canvasScrollTop: 300,
        streamScrollTop: 500,
        timestamp: baseNow,
      }),
    )

    expect(peekReloadRestoreSnapshot({ storage, now: baseNow + RELOAD_RESTORE_TTL_MS + 1 })).toBeNull()
    expect(storage.getItem(RELOAD_RESTORE_STORAGE_KEY)).toBeNull()

    storage.setItem(
      RELOAD_RESTORE_STORAGE_KEY,
      JSON.stringify({ chatProjectId: 'prj_old', timestamp: baseNow }),
    )
    expect(consumeReloadRestoreSnapshot({ storage, now: baseNow + RELOAD_RESTORE_TTL_MS + 5000 })).toBeNull()
    expect(storage.getItem(RELOAD_RESTORE_STORAGE_KEY)).toBeNull()
  })

  it('fires critical workspace boot fetches in parallel at t=0 and restores personal-space active file on reload', async () => {
    const started: string[] = []
    const apiClient = {
      getDefinition: vi.fn(async () => { started.push('definition'); return { container: { id: 'bid' } } }),
      getMe: vi.fn(async () => { started.push('me'); return { authenticated: true, subject: 'u_1' } }),
      getProjectDetail: vi.fn(async (pid: string) => { started.push(`detail:${pid}`); return { project: { id: pid }, files: [], events: [] } }),
      getProjectMasterDoc: vi.fn(async (pid: string) => { started.push(`masterDoc:${pid}`); return { available: false } }),
      getProjectReadme: vi.fn(async (pid: string) => { started.push(`readme:${pid}`); return { markdown: '# Brief' } }),
      listPersonalSpaceFiles: vi.fn(async () => {
        started.push('personalSpace')
        return { files: [{ id: 'spf_9', filename: '企业资质.pdf', path: '企业资质.pdf' }] }
      }),
    }

    const { requestedProjectId, prefetchProjectId, promise } = startParallelBootPrefetch({
      apiClient,
      params: new URLSearchParams('?project=prj_fast'),
      pendingRestore: { activeSpace: 'personal', chatProjectId: 'prj_fast' },
    })
    expect(requestedProjectId).toBe('prj_fast')
    expect(prefetchProjectId).toBe('prj_fast')
    // All 6 calls started synchronously before awaiting a single RTT!
    expect(started).toEqual([
      'definition',
      'me',
      'detail:prj_fast',
      'masterDoc:prj_fast',
      'readme:prj_fast',
      'personalSpace',
    ])
    const [defRes, meRes, projRes, psRes] = await promise
    expect(defRes.container.id).toBe('bid')
    expect(meRes.authenticated).toBe(true)
    expect(projRes.detail.project.id).toBe('prj_fast')
    expect(psRes.files).toHaveLength(1)

    // Restore personal-space active file + scrollTop cleanly
    const { doc } = makeMiniDom()
    state.personalSpaceFiles = psRes.files
    const openFile = vi.fn(async (_file: unknown, _opts?: unknown) => {})
    const setPersonalPreview = vi.fn()
    await applyReloadRestoreState({
      snapshot: {
        chatProjectId: 'prj_fast',
        previewProjectId: 'prj_fast',
        activeSpace: 'personal',
        activeLeftTab: 'file',
        activeFileId: 'spf_9',
        canvasScrollTop: 0,
        streamScrollTop: 0,
        timestamp: Date.now(),
      },
      ctx: {
        workspaceCanvas: { getV5Canvas: () => ({ openFile }) },
        v5Integration: { setPersonalFilePreviewActive: setPersonalPreview, sync: vi.fn() },
      },
      state,
      doc,
      win: {},
    })
    expect(setPersonalPreview).toHaveBeenCalledWith(true)
    expect(openFile).toHaveBeenCalledTimes(1)
    expect(openFile.mock.calls[0]?.[0]).toMatchObject({ id: 'spf_9' })
    expect(openFile.mock.calls[0]?.[1]).toMatchObject({ space: 'personal' })
  })
})

describe('P3: Zero 404 Billing Probes, Boot Deduplication & Conditional JSON Gzip Compression', () => {
  it('v5-integration skips duplicate /api/projects and /api/personal-space/files fetches when already freshly hydrated', () => {
    const { doc } = makeMiniDom()
    state.me = { authenticated: true, subject: 'usr_dedup' }
    state.__projectsHydratedAt = Date.now()
    state.__personalSpaceHydratedAt = Date.now()
    const refreshReposSpy = vi.fn(async () => {})
    const integration = createV5Integration(
      { v5Shell: { refreshReposAndPersonalSpace: refreshReposSpy, sync: vi.fn() } },
      { doc, win: {}, exposeGlobal: false },
    )
    integration.sync()
    expect(refreshReposSpy).not.toHaveBeenCalled()

    // When only projects are fresh, refreshes personal space ONLY (`skipRepos: true`)
    state.__personalSpaceHydratedAt = 0
    const integration2 = createV5Integration(
      { v5Shell: { refreshReposAndPersonalSpace: refreshReposSpy, sync: vi.fn() } },
      { doc, win: {}, exposeGlobal: false },
    )
    state.me = { authenticated: true, subject: 'usr_dedup_2' }
    integration2.sync()
    expect(refreshReposSpy).toHaveBeenCalledWith({ skipRepos: true, skipPersonal: false })
    state.__projectsHydratedAt = 0
    state.__personalSpaceHydratedAt = 0
  })
  it('api-extras.js makes ZERO calls to /billing/me or /entitlements and reuses cachedBilling when provided', async () => {
    const requestedUrls: string[] = []
    const fetchMock = vi.fn(async (url: string) => {
      requestedUrls.push(url)
      if (url === '/api/container/v1/billing/summary') {
        return makeJsonRes(200, { creditsPerYuan: 100, activeAccount: { balanceCredits: 5000 } })
      }
      if (url === '/api/container/v1/billing/plans') {
        return makeJsonRes(200, { plans: [], entitlements: { values: { collaborationModes: ['teamwork'] } } })
      }
      return makeJsonRes(404, { error: 'not_found' })
    })

    const snap = await extrasApi.fetchBillingAndEntitlementsSnapshot({ fetchImpl: fetchMock })
    expect(snap.billing).toBeTruthy()
    expect(snap.entitlements).toBeTruthy()
    expect(requestedUrls).toEqual(['/api/container/v1/billing/summary', '/api/container/v1/billing/plans'])
    expect(requestedUrls.some((u) => u.includes('/billing/me') || u.includes('/entitlements'))).toBe(false)

    // Reusing already-hydrated state.billing avoids duplicate /billing/summary fetch
    requestedUrls.length = 0
    const cachedSnap = await extrasApi.fetchBillingAndEntitlementsSnapshot({
      fetchImpl: fetchMock,
      cachedBilling: { creditsPerYuan: 100, activeAccount: { balanceCredits: 8800 } },
      skipPlansFetch: true,
    })
    expect(cachedSnap.billing).toEqual({ creditsPerYuan: 100, activeAccount: { balanceCredits: 8800 } })
    expect(requestedUrls).toEqual([])

    // persistAutoBalanceFallback never fires dead PATCH /billing/me
    const storage = makeMemoryStorage()
    await extrasApi.persistAutoBalanceFallback(false, { storage, fetchImpl: fetchMock })
    expect(requestedUrls).toEqual([])
    expect(storage.getItem(extrasApi.AUTO_FALLBACK_STORAGE_KEY)).toBe('0')
  })

  it('sendJson gzips JSON > 1024 bytes when Accept-Encoding includes gzip, and leaves small or non-gzip responses uncompressed', async () => {
    const largePayload = {
      ok: true,
      items: Array.from({ length: 40 }, (_, i) => ({
        id: `item_${i}`,
        description: 'Repeatable JSON payload for conditional gzip compression verification',
      })),
    }
    const smallPayload = { ok: true, id: 'tiny' }

    const server = http.createServer((req, res) => {
      if (req.url === '/large') {
        sendJson(res, 200, largePayload)
      } else if (req.url === '/custom-cache') {
        sendJson(res, 200, smallPayload, { 'Cache-Control': 'no-cache' })
      } else if (req.url === '/preset-cache') {
        res.setHeader('Cache-Control', 'public, max-age=60')
        sendJson(res, 200, smallPayload)
      } else {
        sendJson(res, 200, smallPayload)
      }
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as AddressInfo).port

    const rawGet = (reqPath: string, headers: Record<string, string> = {}) =>
      new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
        const req = http.request(
          { hostname: '127.0.0.1', port, path: reqPath, method: 'GET', headers, agent: false },
          (res) => {
            const chunks: Buffer[] = []
            res.on('data', (c: Buffer) => chunks.push(c))
            res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
          },
        )
        req.on('error', reject)
        req.end()
      })

    try {
      const rawExpected = Buffer.from(JSON.stringify(largePayload))
      expect(rawExpected.byteLength).toBeGreaterThan(JSON_GZIP_THRESHOLD_BYTES)

      // 1. Large payload + Accept-Encoding: gzip -> compressed + Vary: Accept-Encoding
      const gzRes = await rawGet('/large', { 'Accept-Encoding': 'gzip, deflate' })
      expect(gzRes.status).toBe(200)
      expect(gzRes.headers['content-encoding']).toBe('gzip')
      expect(gzRes.headers.vary).toBe('Accept-Encoding')
      expect(gzRes.body.byteLength).toBeLessThan(rawExpected.byteLength / 3)
      expect(JSON.parse(gunzipSync(gzRes.body).toString('utf8'))).toEqual(largePayload)

      // 2. Large payload WITHOUT gzip header (or gzip;q=0) -> uncompressed + Vary: Accept-Encoding
      const plainRes = await rawGet('/large', { 'Accept-Encoding': 'gzip;q=0, identity' })
      expect(plainRes.status).toBe(200)
      expect(plainRes.headers['content-encoding']).toBeUndefined()
      expect(plainRes.headers.vary).toBe('Accept-Encoding')
      expect(JSON.parse(plainRes.body.toString('utf8'))).toEqual(largePayload)

      // 3. Small payload (< 1024 bytes) even WITH Accept-Encoding: gzip -> uncompressed + default private, no-store
      const tinyRes = await rawGet('/small', { 'Accept-Encoding': 'gzip' })
      expect(tinyRes.status).toBe(200)
      expect(tinyRes.headers['content-encoding']).toBeUndefined()
      expect(tinyRes.headers['cache-control']).toBe('private, no-store')
      expect(JSON.parse(tinyRes.body.toString('utf8'))).toEqual(smallPayload)

      // 4. Large dynamic JSON also defaults to Cache-Control: private, no-store
      expect(gzRes.headers['cache-control']).toBe('private, no-store')

      // 5. Explicit Cache-Control via extraHeaders or res.setHeader is preserved verbatim (e.g. public /api/changelog)
      const customCacheRes = await rawGet('/custom-cache')
      expect(customCacheRes.status).toBe(200)
      expect(customCacheRes.headers['cache-control']).toBe('no-cache')

      const presetCacheRes = await rawGet('/preset-cache')
      expect(presetCacheRes.status).toBe(200)
      expect(presetCacheRes.headers['cache-control']).toBe('public, max-age=60')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
