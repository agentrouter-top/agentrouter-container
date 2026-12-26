import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { build } from 'esbuild'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { readResolvedWebCss, WEB_DIR } from './helpers/read-web-css.ts'
import {
  CHANGELOG_CATEGORIES,
  countItemsByCategory,
  createChangelogPageController,
  filterReleasesByCategory,
  formatPublishedDateZh,
  normalizeReleasesPayload,
  parseChangelogLocation,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-changelog/index.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createTopbarPopoversController } from '../web/features/v5-shell/topbar-popovers.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { renderAccountPopoverInto } from '../web/features/v5-shell/account-popover.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { state } from '../web/modules/state.js'

const CHANGELOG_HTML_PATH = path.join(WEB_DIR, 'changelog.html')
const CHANGELOG_CSS_PATH = path.join(WEB_DIR, 'styles', 'changelog.css')
const CHANGELOG_JS_PATH = path.join(WEB_DIR, 'features', 'v5-changelog', 'index.js')
const UPDATE_PILL_JS_PATH = path.join(WEB_DIR, 'features', 'v5-shell', 'update-pill.js')

// ---- Lightweight Deterministic DOM Harness --------------------------------------------------------------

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
  syncFromString(str: string) {
    this.set = new Set(String(str || '').split(/\s+/).filter(Boolean))
  }
  add(...tokens: string[]) {
    for (const t of tokens) if (t) this.set.add(t)
  }
  remove(...tokens: string[]) {
    for (const t of tokens) this.set.delete(t)
  }
  toggle(token: string, force?: boolean) {
    const next = force !== undefined ? Boolean(force) : !this.set.has(token)
    if (next) this.set.add(token)
    else this.set.delete(token)
    return next
  }
  contains(token: string) {
    return this.set.has(token)
  }
  toString() {
    return Array.from(this.set).join(' ')
  }
}

class MiniElement {
  nodeType = 1
  tagName: string
  id = ''
  type = ''
  value = ''
  href = ''
  disabled = false
  scrolledIntoViewCount = 0
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  childNodes: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  classList = new MiniClassList()
  private listeners = new Map<string, Array<(e: unknown) => void>>()

  constructor(tagName = 'DIV') {
    this.tagName = tagName.toUpperCase()
  }

  get className(): string {
    return this.classList.toString()
  }
  set className(val: string) {
    this.classList.syncFromString(val)
  }
  get children(): MiniElement[] {
    return this.childNodes.filter((n): n is MiniElement => n.nodeType === 1)
  }
  get firstChild(): MiniElement | MiniTextNode | null {
    return this.childNodes[0] ?? null
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('')
  }
  set textContent(val: string) {
    this.childNodes = []
    if (val !== undefined && val !== null && String(val).length > 0) {
      const t = new MiniTextNode(String(val))
      t.parentNode = this
      this.childNodes.push(t)
    }
  }
  get offsetWidth(): number {
    return 680
  }
  appendChild<T extends MiniElement | MiniTextNode>(node: T): T {
    if (node.parentNode) {
      const idx = node.parentNode.childNodes.indexOf(node)
      if (idx >= 0) node.parentNode.childNodes.splice(idx, 1)
    }
    node.parentNode = this
    this.childNodes.push(node)
    return node
  }
  removeChild<T extends MiniElement | MiniTextNode>(node: T): T {
    const idx = this.childNodes.indexOf(node)
    if (idx >= 0) {
      this.childNodes.splice(idx, 1)
      node.parentNode = null
    }
    return node
  }
  remove() {
    this.parentNode?.removeChild(this)
  }
  replaceChildren(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (const c of this.childNodes) c.parentNode = null
    this.childNodes = []
    for (const n of nodes) {
      if (typeof n === 'string') this.appendChild(new MiniTextNode(n))
      else if (n) this.appendChild(n)
    }
  }
  setAttribute(name: string, val: string) {
    const k = name.toLowerCase()
    const s = String(val)
    this.attributes.set(k, s)
    if (k === 'id') this.id = s
    else if (k === 'class') this.className = s
    else if (k === 'type') this.type = s
    else if (k === 'href') this.href = s
    else if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
      this.dataset[camel] = s
    }
  }
  getAttribute(name: string): string | null {
    const k = name.toLowerCase()
    if (k === 'id') return this.id || null
    if (k === 'class') return this.className || null
    if (k === 'href') return this.href || this.attributes.get('href') || null
    if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
      if (this.dataset[camel] !== undefined) return this.dataset[camel]
    }
    return this.attributes.has(k) ? this.attributes.get(k)! : null
  }
  scrollIntoView() {
    this.scrolledIntoViewCount += 1
  }
  contains(target: unknown): boolean {
    if (target === this) return true
    for (const c of this.childNodes) {
      if (c === target) return true
      if (c instanceof MiniElement && c.contains(target)) return true
    }
    return false
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    const list = this.listeners.get(type)
    if (!list) return
    this.listeners.set(type, list.filter((x) => x !== fn))
  }
  dispatchEvent(evt: Record<string, unknown>) {
    const type = String(evt.type || '')
    const eventObj = {
      target: this,
      currentTarget: this,
      preventDefault: () => {},
      stopPropagation: () => {},
      ...evt,
    }
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(eventObj)
    return true
  }
  click() {
    if (this.disabled) return
    this.dispatchEvent({ type: 'click' })
  }
  matchesSimple(sel: string): boolean {
    const trimmed = sel.trim()
    if (!trimmed) return false
    const parts = trimmed.match(/(#[\w-]+|\.[\w-]+|\[[^\]]+\]|[a-zA-Z0-9_-]+)/g) || []
    if (parts.length === 0) return false
    for (const part of parts) {
      if (part.startsWith('#')) {
        if (this.id !== part.slice(1)) return false
      } else if (part.startsWith('.')) {
        if (!this.classList.contains(part.slice(1))) return false
      } else if (part.startsWith('[')) {
        const m = part.match(/^\[([\w-]+)(?:=["']?([^"'\]]*)["']?)?\]$/)
        if (!m) return false
        const actual = this.getAttribute(m[1]!)
        if (actual === null) return false
        if (m[2] !== undefined && actual !== m[2]) return false
      } else {
        if (this.tagName !== part.toUpperCase()) return false
      }
    }
    return true
  }
  querySelectorAll(selector: string): MiniElement[] {
    const chain = selector.trim().split(/\s+/).filter(Boolean)
    const results: MiniElement[] = []
    const walk = (node: MiniElement, ancestors: MiniElement[]) => {
      for (const child of node.children) {
        const tail = chain[chain.length - 1]!
        if (child.matchesSimple(tail)) {
          if (chain.length === 1) {
            results.push(child)
          } else {
            let idx = chain.length - 2
            for (let a = ancestors.length - 1; a >= 0 && idx >= 0; a -= 1) {
              if (ancestors[a]!.matchesSimple(chain[idx]!)) idx -= 1
            }
            if (idx < 0) results.push(child)
          }
        }
        walk(child, [...ancestors, child])
      }
    }
    walk(this, [this])
    return results
  }
  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

function createChangelogEnv({ search = '', hash = '', opener = null }: { search?: string; hash?: string; opener?: unknown } = {}) {
  const body = new MiniElement('BODY')
  const root = new MiniElement('DIV')
  root.id = 'v5cl-root'
  body.appendChild(root)

  const docListeners = new Map<string, Array<(e: unknown) => void>>()
  const winListeners = new Map<string, Array<(e: unknown) => void>>()
  const copiedTexts: string[] = []
  const replaceStateCalls: string[] = []
  const closeSpy = vi.fn()
  const reloadSpy = vi.fn()

  const doc = {
    body,
    referrer: '',
    createElement: (tag: string) => new MiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (text: string) => new MiniTextNode(text),
    getElementById: (id: string) => body.querySelector(`#${id}`),
    querySelector: (sel: string) => body.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      const list = docListeners.get(type) ?? []
      list.push(fn)
      docListeners.set(type, list)
    },
    removeEventListener: (type: string, fn: (e: unknown) => void) => {
      const list = docListeners.get(type)
      if (!list) return
      docListeners.set(type, list.filter((x) => x !== fn))
    },
    dispatchEvent: (evt: Record<string, unknown>) => {
      const type = String(evt.type || '')
      for (const fn of [...(docListeners.get(type) ?? [])]) fn(evt)
      return true
    },
  }

  const win = {
    document: doc,
    opener,
    close: closeSpy,
    location: {
      origin: 'https://xuzhang.example.com',
      pathname: '/changelog',
      search,
      hash,
      reload: reloadSpy,
    },
    history: {
      length: 1,
      back: vi.fn(),
      replaceState: (_s: unknown, _t: string, url: string) => {
        replaceStateCalls.push(url)
        win.location.hash = url.startsWith('#') ? url : ''
      },
    },
    navigator: {
      clipboard: {
        writeText: vi.fn(async (txt: string) => {
          copiedTexts.push(txt)
        }),
      },
    },
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      const list = winListeners.get(type) ?? []
      list.push(fn)
      winListeners.set(type, list)
    },
    removeEventListener: (type: string, fn: (e: unknown) => void) => {
      const list = winListeners.get(type)
      if (!list) return
      winListeners.set(type, list.filter((x) => x !== fn))
    },
    dispatchEvent: (evt: { type: string }) => {
      for (const fn of [...(winListeners.get(evt.type) ?? [])]) fn(evt)
      return true
    },
  }

  return { doc, win, root, body, copiedTexts, replaceStateCalls, closeSpy, reloadSpy }
}

const SAMPLE_PAYLOAD = {
  ok: true,
  releases: [
    {
      id: 'rel_20261226_pr82',
      versionTag: 'v2026.12.26 · 20:18',
      publishedAt: '2026-12-26T12:18:00.000Z',
      title: '文档秒切 60fps 顺滑体验',
      summary: '多文档热切换进入毫秒级响应。',
      prNumber: 82,
      buildHash: 'b3d6f39b0fba9163',
      items: [
        {
          anchorId: 'rel-82-lru',
          category: 'improvement',
          title: '多文档热切换 LRU 缓存加速',
          summary: '工程目录内切换文档无需重复挂载旧视图。',
        },
        {
          anchorId: 'rel-82-layout',
          category: 'fix',
          title: '修复长文档重绘抖动',
          summary: '统一排版管线，消除滚动条偶发跳动。',
        },
      ],
    },
    {
      id: 'rel_20261226_pr81',
      versionTag: 'v2026.12.26 · 19:44',
      publishedAt: '2026-12-26T11:44:00.000Z',
      title: '全屏预览与 Excel 宽表缩放',
      summary: '释放宽表格与长标书阅读视野。',
      prNumber: 81,
      buildHash: 'a1b2c3d4e5f60708',
      items: [
        {
          anchorId: 'rel-81-excel',
          category: 'feature',
          title: 'Excel 宽表支持拖拽列宽 <img src=x onerror=alert(1)>',
          summary: '支持自由拖动列宽与 75%-150% 缩放调节。',
        },
      ],
    },
  ],
}

describe('XuZhang V5 Standalone /changelog (CP-A) & Lightweight Workspace Entries', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
    state.me = null
    state.availableUpdateBuildHash = null
  })

  it('1. Enforces strict craft & security invariants across changelog.html, changelog.css, and v5-changelog/index.js', async () => {
    const [htmlSrc, cssSrc, jsSrc, pillSrc] = await Promise.all([
      readFile(CHANGELOG_HTML_PATH, 'utf8'),
      readFile(CHANGELOG_CSS_PATH, 'utf8'),
      readFile(CHANGELOG_JS_PATH, 'utf8'),
      readFile(UPDATE_PILL_JS_PATH, 'utf8'),
    ])

    expect(cssSrc.split('\n').length).toBeLessThanOrEqual(800)
    expect(jsSrc.split('\n').length).toBeLessThanOrEqual(800)
    expect(pillSrc.split('\n').length).toBeLessThanOrEqual(800)
    expect(cssSrc.endsWith('\n')).toBe(true)

    expect(htmlSrc).toContain('/styles/changelog.css')
    expect(htmlSrc).toContain('/features/v5-changelog/index.js')
    expect(htmlSrc).not.toMatch(/(?:src|href)=["']https?:\/\//i)
    expect(htmlSrc).not.toMatch(/\.png\b/i)

    const banned = [
      /\bbackdrop-filter\b/i,
      /-webkit-backdrop-filter/i,
      /\.innerHTML\b/,
      /\.outerHTML\b/,
      /\.insertAdjacentHTML\b/,
      /\bwindow\.(?:confirm|alert|prompt)\b/,
    ]
    for (const re of banned) {
      expect(re.test(cssSrc), `changelog.css matched ${re}`).toBe(false)
      expect(re.test(jsSrc), `v5-changelog/index.js matched ${re}`).toBe(false)
      expect(re.test(pillSrc), `v5-shell/update-pill.js matched ${re}`).toBe(false)
    }

    // Included cleanly in resolved styles.css manifest & compiles cleanly with esbuild
    const resolvedCss = await readResolvedWebCss()
    expect(resolvedCss).toContain('.v5cl-release')
    expect(resolvedCss).toContain('grid-template-columns: 180px minmax(0, 680px)')
    expect(resolvedCss).toContain('@media (max-width: 768px)')

    const bundleRes = await build({
      entryPoints: [CHANGELOG_JS_PATH],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      write: false,
      outdir: 'out',
    })
    expect(bundleRes.errors).toEqual([])
  })

  it('2. Pure helpers normalize, format, count, filter, and parse location cleanly', () => {
    expect(CHANGELOG_CATEGORIES.map((c: { id: string }) => c.id)).toEqual(['all', 'feature', 'improvement', 'fix'])
    const normalized = normalizeReleasesPayload(SAMPLE_PAYLOAD)
    expect(normalized).toHaveLength(2)
    expect(formatPublishedDateZh('2026-12-26T12:18:00.000Z')).toMatch(/^2026年12月26日$/)

    const counts = countItemsByCategory(normalized)
    expect(counts).toEqual({ all: 3, feature: 1, improvement: 1, fix: 1 })

    const featuresOnly = filterReleasesByCategory(normalized, 'feature')
    expect(featuresOnly).toHaveLength(1)
    expect(featuresOnly[0].id).toBe('rel_20261226_pr81')
    expect(featuresOnly[0].items).toHaveLength(1)

    expect(parseChangelogLocation({ search: '?from=comms', hash: '#rel-81-excel' })).toEqual({
      fromComms: true,
      anchorId: 'rel-81-excel',
    })
    expect(parseChangelogLocation({ search: '', hash: '' })).toEqual({
      fromComms: false,
      anchorId: '',
    })
  })

  it('3. Fetches live /api/changelog, filters categories, copies permanent anchor links, highlights hash targets, and renders ?from=comms arrival bar', async () => {
    const focusSpy = vi.fn()
    const env = createChangelogEnv({
      search: '?from=comms',
      hash: '#rel-81-excel',
      opener: { closed: false, focus: focusSpy },
    })
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => SAMPLE_PAYLOAD,
    }))

    const ctrl = createChangelogPageController({
      mountEl: env.root,
      doc: env.doc,
      win: env.win,
      fetchImpl: fetchMock,
    })

    await ctrl.mount()
    expect(fetchMock).toHaveBeenCalledWith('/api/changelog', { headers: { Accept: 'application/json' } })

    // Whisper-quiet ?from=comms arrival bar visible with target anchor & close-to-opener back button
    const arrival = env.doc.getElementById('v5cl-arrival-banner')!
    expect(arrival).not.toBeNull()
    expect(arrival.textContent).toContain('已定位至对应更新条目')
    expect(arrival.textContent).toContain('#rel-81-excel')

    // Target item is highlighted with .is-anchor-target and scrolled into view, with XSS inert!
    const excelItem = env.doc.querySelector('[data-anchor-id="rel-81-excel"]')!
    expect(excelItem).not.toBeNull()
    expect(excelItem.classList.contains('is-anchor-target')).toBe(true)
    expect(excelItem.scrolledIntoViewCount).toBeGreaterThanOrEqual(1)
    expect(env.root.querySelectorAll('img')).toHaveLength(0)

    // Filter to `问题修复` -> only PR #82 fix item remains
    env.root.querySelector('[data-cl-cat="fix"]')?.click()
    expect(ctrl.getState().categoryFilter).toBe('fix')
    expect(env.root.querySelectorAll('.v5cl-item')).toHaveLength(1)
    expect(env.root.querySelector('[data-anchor-id="rel-82-layout"]')).not.toBeNull()

    // Hashchange to an item hidden by current category resets filter to `all` and highlights target!
    env.win.location.hash = '#rel-81-excel'
    env.win.dispatchEvent({ type: 'hashchange' })
    expect(ctrl.getState().categoryFilter).toBe('all')
    expect(env.root.querySelector('[data-anchor-id="rel-81-excel"]')?.classList.contains('is-anchor-target')).toBe(true)

    // Click permanent anchor chip -> copies URL, updates history hash, displays toast
    env.root.querySelector('[data-copy-anchor="rel-82-lru"]')?.click()
    await vi.waitFor(() => expect(env.copiedTexts).toContain('https://xuzhang.example.com/changelog#rel-82-lru'))
    expect(env.replaceStateCalls).toContain('#rel-82-lru')
    expect(env.doc.getElementById('v5cl-toast')?.textContent).toContain('/changelog#rel-82-lru')

    // Clicking `← 返回工作台` when opened from comms focuses opener & closes tab cleanly
    env.doc.getElementById('v5cl-arrival-back')?.click()
    expect(focusSpy).toHaveBeenCalledTimes(1)
    expect(env.closeSpy).toHaveBeenCalledTimes(1)

    // Dismiss arrival banner cleanly
    env.doc.getElementById('v5cl-arrival-dismiss')?.click()
    expect(env.doc.getElementById('v5cl-arrival-banner')).toBeNull()

    ctrl.destroy()
  })

  it('4. Renders graceful porcelain empty and error states with retry (zero fake hardcoded releases)', async () => {
    const env = createChangelogEnv()
    let attempt = 0
    const fetchMock = vi.fn(async () => {
      attempt += 1
      if (attempt === 1) return { ok: false, status: 503, json: async () => ({}) }
      return { ok: true, status: 200, json: async () => ({ ok: true, releases: [] }) }
    })

    const ctrl = createChangelogPageController({
      mountEl: env.root,
      doc: env.doc,
      win: env.win,
      fetchImpl: fetchMock,
    })

    await ctrl.mount()
    expect(env.doc.getElementById('v5cl-error')).not.toBeNull()
    expect(env.root.querySelectorAll('.v5cl-release')).toHaveLength(0)

    // Click retry -> transitions cleanly to porcelain empty state (still 0 fake releases!)
    env.doc.getElementById('v5cl-retry-btn')?.click()
    await vi.waitFor(() => expect(env.doc.getElementById('v5cl-empty')).not.toBeNull())
    expect(env.root.querySelectorAll('.v5cl-release')).toHaveLength(0)

    ctrl.destroy()
  })

  it('5. Exposes U1-A pill hover-to-open/mouseleave-to-collapse preview popover, direct-click 更新, and Account Popover /changelog link', async () => {
    vi.useFakeTimers()
    const env = createChangelogEnv()
    const topbarHost = env.doc.createElement('div')
    topbarHost.id = 'v5-shell-topbar-mount'
    const acctHost = env.doc.createElement('div')
    acctHost.id = 'v5-shell-account-popover-mount'
    env.body.appendChild(topbarHost)
    env.body.appendChild(acctHost)

    state.me = { authenticated: true, isGuest: false, subject: 'usr_1', name: 'Lin', username: 'lin@example.com' }

    const changelogFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => SAMPLE_PAYLOAD,
    }))

    const topbar = createTopbarPopoversController({
      topbarMountEl: topbarHost,
      accountMountEl: acctHost,
      doc: env.doc,
      win: env.win,
      fetchImpl: changelogFetch,
    })
    topbar.bind()
    topbar.sync()
    topbar.showUpdateAvailable({ latestBuildHash: 'hash_pr83' })

    const stage = env.doc.getElementById('v5-u1-update-stage')!
    const updateBtn = env.doc.getElementById('v5-u1-update-btn')!
    const popover = env.doc.getElementById('v5-u1-update-popover')!

    // Primary button strictly says `更新` (never `查看更新` / `收起`)
    expect(updateBtn.textContent).toBe('更新')
    expect(stage.textContent).not.toContain('查看更新')
    expect(stage.textContent).not.toContain('收起')
    expect(stage.classList.contains('is-preview-open')).toBe(false)
    expect(popover.getAttribute('aria-hidden')).toBe('true')

    // Whisper-quiet `更新内容 ↗` link on pill
    const u1Link = env.doc.getElementById('v5-u1-changelog-link')!
    expect(u1Link).not.toBeNull()
    expect(u1Link.textContent).toBe('更新内容 ↗')
    expect(u1Link.getAttribute('href')).toBe('/changelog')
    expect(u1Link.getAttribute('target')).toBe('_blank')
    expect(u1Link.getAttribute('rel')).toContain('noopener')

    // Hovering (`mouseenter`) opens preview popover & lazy-loads latest release summary from /api/changelog?limit=1
    stage.dispatchEvent({ type: 'mouseenter' })
    expect(stage.classList.contains('is-preview-open')).toBe(true)
    expect(popover.getAttribute('aria-hidden')).toBe('false')
    expect(topbar.getUpdateState().previewOpen).toBe(true)
    // Button STILL says `更新` while open (never switches to `收起`!)
    expect(updateBtn.textContent).toBe('更新')
    expect(stage.textContent).not.toContain('收起')

    await Promise.resolve()
    await Promise.resolve()
    expect(changelogFetch).toHaveBeenCalledWith('/api/changelog?limit=1', { headers: { Accept: 'application/json' } })
    expect(popover.textContent).toContain('v2026.12.26 · 20:18')
    expect(popover.textContent).toContain('文档秒切 60fps 顺滑体验')
    const popClLink = env.doc.getElementById('v5-u1-pop-changelog-link')!
    expect(popClLink.textContent).toBe('完整更新日志 ↗')
    expect(popClLink.getAttribute('href')).toBe('/changelog')
    expect(popClLink.getAttribute('target')).toBe('_blank')
    expect(popClLink.getAttribute('rel')).toContain('noopener')

    // Direct click on `更新` immediately triggers window.location.reload()
    updateBtn.click()
    expect(env.reloadSpy).toHaveBeenCalledTimes(1)

    // Mouseleave has 180ms anti-flicker grace timer: re-entering at 100ms keeps it open!
    stage.dispatchEvent({ type: 'mouseleave' })
    vi.advanceTimersByTime(100)
    expect(stage.classList.contains('is-preview-open')).toBe(true)
    stage.dispatchEvent({ type: 'mouseenter' })
    vi.advanceTimersByTime(250)
    expect(stage.classList.contains('is-preview-open')).toBe(true)

    // Leaving and waiting >= 180ms collapses cleanly with zero `收起` button needed!
    stage.dispatchEvent({ type: 'mouseleave' })
    vi.advanceTimersByTime(200)
    expect(stage.classList.contains('is-preview-open')).toBe(false)
    expect(popover.getAttribute('aria-hidden')).toBe('true')
    expect(topbar.getUpdateState().previewOpen).toBe(false)

    // Keyboard accessibility: focusin opens, focusout to inside child stays open, Escape closes immediately
    stage.dispatchEvent({ type: 'focusin' })
    expect(stage.classList.contains('is-preview-open')).toBe(true)
    stage.dispatchEvent({ type: 'focusout', relatedTarget: popClLink })
    vi.advanceTimersByTime(250)
    expect(stage.classList.contains('is-preview-open')).toBe(true)
    env.doc.dispatchEvent({ type: 'keydown', key: 'Escape' })
    expect(stage.classList.contains('is-preview-open')).toBe(false)

    // Focusout outside stage collapses cleanly after grace timer
    stage.dispatchEvent({ type: 'focusin' })
    expect(stage.classList.contains('is-preview-open')).toBe(true)
    stage.dispatchEvent({ type: 'focusout', relatedTarget: acctHost })
    vi.advanceTimersByTime(200)
    expect(stage.classList.contains('is-preview-open')).toBe(false)

    // Account popover renders subtle `更新日志 ↗` link
    const closeSpy = vi.fn()
    renderAccountPopoverInto(acctHost, { doc: env.doc, onClose: closeSpy })
    const acctLink = env.doc.getElementById('v5-acct-link-changelog')!
    expect(acctLink).not.toBeNull()
    expect(acctLink.textContent).toContain('更新日志')
    expect(acctLink.textContent).toContain('↗')
    expect(acctLink.getAttribute('href')).toBe('/changelog')
    expect(acctLink.getAttribute('target')).toBe('_blank')
    expect(acctLink.getAttribute('rel')).toContain('noopener')
    acctLink.click()
    expect(closeSpy).toHaveBeenCalledTimes(1)

    topbar.destroy()
  })
})
