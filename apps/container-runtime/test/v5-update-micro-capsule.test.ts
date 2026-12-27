import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { build } from 'esbuild'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { readResolvedWebCss, WEB_DIR } from './helpers/read-web-css.ts'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createChangelogModalController } from '../web/features/v5-shell/changelog-modal.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createTopbarPopoversController } from '../web/features/v5-shell/topbar-popovers.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { state } from '../web/modules/state.js'

const UPDATE_PILL_JS_PATH = path.join(WEB_DIR, 'features', 'v5-shell', 'update-pill.js')
const UPDATE_PILL_CSS_PATH = path.join(WEB_DIR, 'styles', 'features', 'v5-shell', 'update-pill.css')
const TOPBAR_JS_PATH = path.join(WEB_DIR, 'features', 'v5-shell', 'topbar-popovers.js')
const CM3_MODAL_JS_PATH = path.join(WEB_DIR, 'features', 'v5-shell', 'changelog-modal.js')
const CM3_MODAL_CSS_PATH = path.join(WEB_DIR, 'styles', 'features', 'v5-shell', 'changelog-modal.css')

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
  href = ''
  disabled = false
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
    let immediateStopped = false
    const eventObj = {
      target: this,
      currentTarget: this,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true
      },
      stopPropagation() {},
      stopImmediatePropagation() {
        immediateStopped = true
      },
      ...evt,
    }
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      if (immediateStopped) break
      fn(eventObj)
    }
    return !eventObj.defaultPrevented
  }
  click() {
    if (this.disabled) return
    this.dispatchEvent({ type: 'click' })
  }
  querySelectorAll(selector: string): MiniElement[] {
    const trimmed = selector.trim()
    const results: MiniElement[] = []
    const matchOne = (el: MiniElement) => {
      if (trimmed.startsWith('#')) return el.id === trimmed.slice(1)
      if (trimmed.startsWith('.')) return el.classList.contains(trimmed.slice(1))
      return el.tagName === trimmed.toUpperCase()
    }
    const walk = (node: MiniElement) => {
      for (const child of node.children) {
        if (matchOne(child)) results.push(child)
        walk(child)
      }
    }
    walk(this)
    return results
  }
  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

type DocListenerEntry = { fn: (e: unknown) => void; capture: boolean }

function createEnv(innerWidth = 1440) {
  const body = new MiniElement('BODY')
  const topbarHost = new MiniElement('DIV')
  topbarHost.id = 'v5-shell-topbar-mount'
  const acctHost = new MiniElement('DIV')
  acctHost.id = 'v5-shell-account-popover-mount'
  body.appendChild(topbarHost)
  body.appendChild(acctHost)

  const docListeners = new Map<string, DocListenerEntry[]>()
  const winListeners = new Map<string, Array<(e: unknown) => void>>()
  const reloadSpy = vi.fn()

  const doc = {
    body,
    createElement: (tag: string) => new MiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (text: string) => new MiniTextNode(text),
    getElementById: (id: string) => body.querySelector(`#${id}`),
    querySelector: (sel: string) => body.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
    addEventListener: (type: string, fn: (e: unknown) => void, opts?: unknown) => {
      const capture = typeof opts === 'boolean' ? opts : Boolean((opts as { capture?: boolean } | null)?.capture)
      const list = docListeners.get(type) ?? []
      list.push({ fn, capture })
      docListeners.set(type, list)
    },
    removeEventListener: (type: string, fn: (e: unknown) => void, opts?: unknown) => {
      const capture = typeof opts === 'boolean' ? opts : Boolean((opts as { capture?: boolean } | null)?.capture)
      const list = docListeners.get(type)
      if (!list) return
      docListeners.set(type, list.filter((x) => !(x.fn === fn && x.capture === capture)))
    },
    dispatchEvent: (evt: Record<string, unknown>) => {
      const type = String(evt.type || '')
      let immediateStopped = false
      let propagationStopped = false
      const eventObj = {
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true
        },
        stopPropagation() {
          propagationStopped = true
        },
        stopImmediatePropagation() {
          propagationStopped = true
          immediateStopped = true
        },
        ...evt,
      }
      const all = docListeners.get(type) ?? []
      // Faithful capture-before-bubble order so Esc capture tests are 100% realistic
      const ordered = [...all.filter((l) => l.capture), ...all.filter((l) => !l.capture)]
      for (const entry of ordered) {
        if (immediateStopped) break
        if (!entry.capture && propagationStopped) break
        entry.fn(eventObj)
      }
      return { eventObj, propagationStopped }
    },
  }

  const win = {
    document: doc,
    innerWidth,
    innerHeight: 900,
    location: { origin: 'https://xuzhang.example.com', reload: reloadSpy },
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
    dispatchEvent: (evt: { type: string; detail?: unknown }) => {
      for (const fn of [...(winListeners.get(evt.type) ?? [])]) fn(evt)
      return true
    },
  }

  return { doc, win, body, topbarHost, acctHost, reloadSpy }
}

const RELEASE_PLAIN = {
  ok: true,
  releases: [
    {
      id: 'rel_pr100',
      versionTag: 'v2026.12.27 · 11:00',
      publishedAt: '2026-12-27T03:00:00.000Z',
      title: '版本提醒轻收起与无损更新',
      items: [
        { anchorId: 'rel-100-micro', category: 'improvement', title: '关闭更新弹窗后收起为角落轻胶囊', summary: '不打扰阅读，悬停随时查看摘要。' },
      ],
    },
  ],
}

const RELEASE_WITH_FEEDBACK = {
  ok: true,
  myLatestMatchedAnchors: ['rel-100-micro'],
  releases: [
    {
      ...RELEASE_PLAIN.releases[0],
      myMatchedAnchors: ['rel-100-micro'],
    },
  ],
}

describe('PR #100 · Persistent Update Micro-Capsule (`• 有新版本`) + Clamped F4 + CM-3 Inline Update', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
    state.me = null
    state.availableUpdateBuildHash = null
  })

  it('1. Enforces <=800 lines, 0 backdrop-filter, 0 innerHTML, 0 window.confirm, Misty Alabaster palette & CM-3 600x520px contract', async () => {
    const files = [
      ['update-pill.js', UPDATE_PILL_JS_PATH],
      ['update-pill.css', UPDATE_PILL_CSS_PATH],
      ['topbar-popovers.js', TOPBAR_JS_PATH],
      ['changelog-modal.js', CM3_MODAL_JS_PATH],
      ['changelog-modal.css', CM3_MODAL_CSS_PATH],
    ] as const
    const banned = [
      /\bbackdrop-filter\b/i,
      /-webkit-backdrop-filter/i,
      /\.innerHTML\b/,
      /\.outerHTML\b/,
      /\.insertAdjacentHTML\b/,
      /\bwindow\.(?:confirm|alert|prompt)\b/,
    ]
    for (const [label, filePath] of files) {
      const src = await readFile(filePath, 'utf8')
      expect(src.split('\n').length, `${label} must stay <= 800 lines`).toBeLessThanOrEqual(800)
      for (const re of banned) {
        expect(re.test(src), `${label} matched banned pattern ${re}`).toBe(false)
      }
      if (label.endsWith('.css')) {
        expect(src.endsWith('\n'), `${label} must end with newline`).toBe(true)
      }
    }

    const microCss = await readFile(UPDATE_PILL_CSS_PATH, 'utf8')
    expect(microCss).toContain('.v5-u1-micro-pill')
    expect(microCss).toContain('height: 24px')
    expect(microCss).toContain('padding: 0 9px')
    expect(microCss).toContain('background: #FFFFFF')
    expect(microCss).toContain('background: #397D68')
    expect(microCss).toContain('color: #2B2542')
    expect(microCss).toContain('border-color: #5B4D96')
    expect(microCss).toContain('background: #F5F3FA')

    const resolvedCss = await readResolvedWebCss()
    expect(resolvedCss).toContain('.v5-u1-micro-pill')
    expect(resolvedCss).toContain('.v5-cm3-update-btn')
    expect(resolvedCss).toContain('width: min(600px, calc(100vw - 24px))')
    expect(resolvedCss).toContain('height: min(520px, calc(100vh - 32px))')

    const bundleRes = await build({
      entryPoints: [UPDATE_PILL_JS_PATH, TOPBAR_JS_PATH, CM3_MODAL_JS_PATH],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      write: false,
      outdir: 'out',
    })
    expect(bundleRes.errors).toEqual([])
  })

  it('2. Collapses dismissed U1-A into `#v5-u1-micro-pill`, clamps F4 inside 1280/1440 viewports, protects Canvas Fullscreen from Esc, reloads on click, and re-expands on newer buildHash', async () => {
    vi.useFakeTimers()
    const env = createEnv(1280)
    state.me = { authenticated: true, isGuest: false, subject: 'usr_1', name: 'Lin', username: 'lin@example.com' }

    const onReloadSpy = vi.fn()
    let payload: Record<string, unknown> = RELEASE_WITH_FEEDBACK
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => payload }))

    // Register a bubble-phase Canvas Fullscreen Esc listener BEFORE topbar mounts (hardest ordering!)
    let canvasFullscreen = true
    const canvasEscHandler = (e: unknown) => {
      const evt = e as { key?: string; defaultPrevented?: boolean }
      if (evt.key === 'Escape' && !evt.defaultPrevented) canvasFullscreen = false
    }
    env.doc.addEventListener('keydown', canvasEscHandler, false)

    const topbar = createTopbarPopoversController({
      topbarMountEl: env.topbarHost,
      accountMountEl: env.acctHost,
      doc: env.doc,
      win: env.win,
      fetchImpl: fetchMock,
      onReloadForUpdate: onReloadSpy,
    })
    topbar.bind()
    topbar.sync()

    // Before update: both full U1-A and micro-pill hidden
    expect(env.doc.getElementById('v5-u1-update-stage')).toBeNull()
    expect(env.doc.getElementById('v5-u1-micro-pill')).toBeNull()

    // First buildHash -> Full U1-A appears, micro-pill stays hidden
    topbar.showUpdateAvailable({ latestBuildHash: 'hash_v100_a' })
    await Promise.resolve()
    await Promise.resolve()
    expect(env.doc.getElementById('v5-u1-update-stage')).not.toBeNull()
    expect(env.doc.getElementById('v5-u1-micro-pill')).toBeNull()

    // Click `×` -> collapses full U1-A into `#v5-u1-micro-pill` (`• 有新版本` + `✦` accent)
    env.doc.getElementById('v5-u1-dismiss-btn')?.click()
    expect(env.doc.getElementById('v5-u1-update-stage')).toBeNull()
    expect(env.doc.getElementById('v5-topbar-update-slot')?.dataset.updateState).toBe('hidden')

    const microSlot = env.doc.getElementById('v5-topbar-micro-slot')!
    const microStage = env.doc.getElementById('v5-u1-micro-stage')!
    const microPill = env.doc.getElementById('v5-u1-micro-pill')!
    const popover = env.doc.getElementById('v5-u1-update-popover')!
    expect(microSlot.dataset.updateState).toBe('minimized')
    expect(microPill.classList.contains('v5-u1-micro-pill')).toBe(true)
    expect(microPill.textContent).toContain('有新版本')
    expect(env.doc.getElementById('v5-u1-micro-fb-star')?.textContent).toBe('✦')

    // Re-emitting same buildHash + sync() stays collapsed and reuses cached summary
    const fetchesBefore = fetchMock.mock.calls.length
    topbar.showUpdateAvailable({ latestBuildHash: 'hash_v100_a' })
    topbar.sync()
    expect(env.doc.getElementById('v5-u1-update-stage')).toBeNull()
    expect(env.doc.getElementById('v5-u1-micro-pill')).not.toBeNull()
    expect(fetchMock.mock.calls.length).toBe(fetchesBefore)

    // Hover near right viewport edge at 1280px -> F4 clamps so right <= 1270 & left >= 10
    ;(microStage as unknown as { getBoundingClientRect: () => Record<string, number> }).getBoundingClientRect = () => ({
      left: 1185,
      right: 1271,
      top: 11,
      bottom: 35,
      width: 86,
      height: 24,
    })
    Object.defineProperty(popover, 'offsetWidth', { value: 256, configurable: true })

    microStage.dispatchEvent({ type: 'mouseenter' })
    expect(microStage.classList.contains('is-preview-open')).toBe(true)
    expect(microPill.getAttribute('aria-expanded')).toBe('true')
    expect(popover.getAttribute('aria-hidden')).toBe('false')
    expect(popover.textContent).toContain('版本提醒轻收起与无损更新')
    expect(popover.textContent).toContain('含你反馈的 1 项改进')
    expect(Number(popover.dataset.clampedLeft)).toBeGreaterThanOrEqual(10)
    expect(Number(popover.dataset.clampedRight)).toBeLessThanOrEqual(1270)
    expect(Number(popover.dataset.clampedShiftX)).toBeLessThan(0)

    // Also verify left-edge clamp when anchor sits near left edge at 1440px
    env.win.innerWidth = 1440
    ;(microStage as unknown as { getBoundingClientRect: () => Record<string, number> }).getBoundingClientRect = () => ({
      left: 12,
      right: 98,
      top: 12,
      bottom: 36,
      width: 86,
      height: 24,
    })
    topbar.updatePill.clampPopoverPosition()
    expect(Number(popover.dataset.clampedLeft)).toBeGreaterThanOrEqual(10)
    expect(Number(popover.dataset.clampedShiftX)).toBeGreaterThan(0)

    // Capture-phase Esc closes F4 WITHOUT exiting Canvas Fullscreen!
    const escRes = env.doc.dispatchEvent({ type: 'keydown', key: 'Escape' })
    expect(microStage.classList.contains('is-preview-open')).toBe(false)
    expect(microPill.getAttribute('aria-expanded')).toBe('false')
    expect(escRes.propagationStopped).toBe(true)
    expect(canvasFullscreen).toBe(true)

    // Next Esc (F4 already closed) reaches Canvas Fullscreen normally
    env.doc.dispatchEvent({ type: 'keydown', key: 'Escape' })
    expect(canvasFullscreen).toBe(false)

    // Focusin opens F4, 180ms mouseleave grace timer holds until >=180ms
    microStage.dispatchEvent({ type: 'focusin' })
    expect(microStage.classList.contains('is-preview-open')).toBe(true)
    microStage.dispatchEvent({ type: 'mouseleave' })
    vi.advanceTimersByTime(100)
    expect(microStage.classList.contains('is-preview-open')).toBe(true)
    vi.advanceTimersByTime(90)
    expect(microStage.classList.contains('is-preview-open')).toBe(false)

    // Clicking `#v5-u1-micro-pill` triggers state-preserving `onReloadForUpdate` immediately
    microPill.click()
    expect(onReloadSpy).toHaveBeenCalledTimes(1)
    expect(onReloadSpy).toHaveBeenLastCalledWith({ latestBuildHash: 'hash_v100_a' })

    // Even-newer `buildHash` automatically re-expands to full U1-A & hides micro-pill
    payload = RELEASE_PLAIN
    topbar.showUpdateAvailable({ latestBuildHash: 'hash_v100_b' })
    await Promise.resolve()
    await Promise.resolve()
    expect(env.doc.getElementById('v5-u1-update-stage')?.dataset.latestBuildHash).toBe('hash_v100_b')
    expect(env.doc.getElementById('v5-u1-micro-pill')).toBeNull()
    expect(env.doc.getElementById('v5-topbar-micro-slot')?.dataset.updateState).toBe('hidden')

    // Dismissing plain release hides optional `✦` accent on micro-pill
    env.doc.getElementById('v5-u1-dismiss-btn')?.click()
    expect(env.doc.getElementById('v5-u1-micro-pill')?.textContent).toContain('有新版本')
    expect(env.doc.getElementById('v5-u1-micro-fb-star')).toBeNull()

    env.doc.removeEventListener('keydown', canvasEscHandler, false)
    topbar.destroy()
  })

  it('3. Renders calm inline `立即更新` inside CM-3 modal whenever an update is pending (and hides when up-to-date)', async () => {
    const env = createEnv(1440)
    const onReloadSpy = vi.fn()
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => RELEASE_PLAIN }))

    let pendingHash = ''
    const modal = createChangelogModalController({
      doc: env.doc,
      win: env.win,
      fetchImpl: fetchMock,
      getPendingUpdateHash: () => pendingHash,
      onReloadForUpdate: onReloadSpy,
    })

    // No pending update -> no `立即更新` button
    await modal.open()
    expect(env.doc.getElementById('v5-cm3-modal')).not.toBeNull()
    expect(env.doc.getElementById('v5-cm3-update-btn')).toBeNull()
    expect(modal.getState().hasPendingUpdate).toBe(false)

    // Pending buildHash arrives while CM-3 is open -> calm inline `立即更新` appears immediately
    pendingHash = 'hash_cm3_ready'
    modal.syncPendingUpdate()
    const updateBtn = env.doc.getElementById('v5-cm3-update-btn')!
    expect(updateBtn).not.toBeNull()
    expect(updateBtn.textContent).toContain('立即更新')
    expect(updateBtn.dataset.latestBuildHash).toBe('hash_cm3_ready')

    // Esc closes CM-3 in capture phase without exiting Canvas Fullscreen
    let fullscreenStillOn = true
    const fsEsc = (e: unknown) => {
      const evt = e as { key?: string; defaultPrevented?: boolean }
      if (evt.key === 'Escape' && !evt.defaultPrevented) fullscreenStillOn = false
    }
    env.doc.addEventListener('keydown', fsEsc, false)
    env.doc.dispatchEvent({ type: 'keydown', key: 'Escape' })
    expect(modal.isOpen()).toBe(false)
    expect(fullscreenStillOn).toBe(true)
    env.doc.removeEventListener('keydown', fsEsc, false)

    // Re-open with pendingHash active -> clicking `立即更新` closes CM-3 & invokes onReloadForUpdate
    await modal.open()
    env.doc.getElementById('v5-cm3-update-btn')?.click()
    expect(modal.isOpen()).toBe(false)
    expect(onReloadSpy).toHaveBeenCalledTimes(1)
    expect(onReloadSpy).toHaveBeenLastCalledWith({ latestBuildHash: 'hash_cm3_ready', source: 'cm3_modal' })

    modal.destroy()
  })
})
