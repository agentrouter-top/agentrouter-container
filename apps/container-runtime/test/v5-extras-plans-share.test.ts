import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { readResolvedWebCss, WEB_DIR } from './helpers/read-web-css.ts'
import {
  resetV5TurnTelemetryState,
  setActiveLeftTab,
  setActiveSpace,
  state,
  syncChatAndPreviewProject,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/state.js'
import {
  DEFAULT_ENTITLEMENT_CONFIG,
  PREFERENCES_STARTER_TEMPLATES,
  bootstrapV5Extras,
  createPlansViewController,
  createPreferencesEditorController,
  createQuotaGuardController,
  createShareGuestViewController,
  createSharePopoverController,
  createSwarmGateController,
  deriveQuotaGuardStatus,
  extractShareTokenFromLocation,
  hydrateEntitlementConfigFromApi,
  isShareRoute,
  isSwarmEntitled,
  renderPinnedPreferencesEntry,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-extras/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const EXTRAS_JS_DIR = path.join(WEB_DIR, 'features', 'v5-extras')
const EXTRAS_CSS_PATH = path.join(WEB_DIR, 'styles', 'features', 'v5-extras', 'index.css')

// ---- Lightweight Deterministic DOM Harness (Zero external DOM dependency) -------------------------------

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

function camelToKebab(s: string) {
  return s.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)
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
  alt = ''
  download = ''
  rel = ''
  disabled = false
  focused = false
  clientWidth = 1200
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

  get nextSibling(): MiniElement | MiniTextNode | null {
    if (!this.parentNode) return null
    const idx = this.parentNode.childNodes.indexOf(this)
    return idx >= 0 ? this.parentNode.childNodes[idx + 1] ?? null : null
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

  insertBefore<T extends MiniElement | MiniTextNode>(node: T, ref: MiniElement | MiniTextNode | null): T {
    if (node.parentNode) {
      const oldIdx = node.parentNode.childNodes.indexOf(node)
      if (oldIdx >= 0) node.parentNode.childNodes.splice(oldIdx, 1)
    }
    node.parentNode = this
    if (!ref) {
      this.childNodes.push(node)
      return node
    }
    const idx = this.childNodes.indexOf(ref)
    if (idx < 0) this.childNodes.push(node)
    else this.childNodes.splice(idx, 0, node)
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
    else if (k === 'src') this.src = s
    else if (k === 'download') this.download = s
    else if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
      this.dataset[camel] = s
    }
  }

  getAttribute(name: string): string | null {
    const k = name.toLowerCase()
    if (k === 'id') return this.id || null
    if (k === 'class') return this.className || null
    if (k === 'type') return this.type || null
    if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
      if (this.dataset[camel] !== undefined) return this.dataset[camel]
    }
    return this.attributes.has(k) ? this.attributes.get(k)! : null
  }

  removeAttribute(name: string) {
    this.attributes.delete(name.toLowerCase())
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
    this.listeners.set(
      type,
      list.filter((x) => x !== fn),
    )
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
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn(eventObj)
    }
    return true
  }

  click() {
    if (this.disabled) return
    this.dispatchEvent({ type: 'click' })
  }

  focus() {
    this.focused = true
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
        const attrName = m[1]!
        const expected = m[2]
        const actual = this.getAttribute(attrName)
        if (actual === null) return false
        if (expected !== undefined && actual !== expected) return false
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

function createMiniEnv(pathname = '/') {
  const body = new MiniElement('BODY')
  const docListeners = new Map<string, Array<(e: unknown) => void>>()
  const winListeners = new Map<string, Array<(e: unknown) => void>>()
  const dispatchedEvents: Array<{ type: string; detail: unknown }> = []
  const clipboardWrites: string[] = []
  const storageMap = new Map<string, string>()

  const doc = {
    body,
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

  const win: {
    location: { pathname: string; origin: string }
    navigator: { clipboard: { writeText: (txt: string) => Promise<void> } }
    addEventListener: (type: string, fn: (e: unknown) => void) => void
    removeEventListener: (type: string, fn: (e: unknown) => void) => void
    dispatchEvent: (evt: { type: string; detail?: unknown }) => boolean
    __v5Extras?: unknown
  } = {
    location: { pathname, origin: 'https://xuzhang.example.com' },
    navigator: {
      clipboard: {
        writeText: async (txt: string) => {
          clipboardWrites.push(String(txt))
        },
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
    dispatchEvent: (evt: { type: string; detail?: unknown }) => {
      dispatchedEvents.push({ type: evt.type, detail: evt.detail })
      for (const fn of [...(winListeners.get(evt.type) ?? [])]) fn(evt)
      return true
    },
  }

  const storage = {
    getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
    setItem: (k: string, v: string) => {
      storageMap.set(k, String(v))
    },
    removeItem: (k: string) => {
      storageMap.delete(k)
    },
  }

  return { doc, win, body, storage, dispatchedEvents, clipboardWrites }
}

function makeJsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  const map = new Map<string, string>([['content-type', 'application/json']])
  for (const [k, v] of Object.entries(headers)) map.set(k.toLowerCase(), v)
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k: string) => map.get(k.toLowerCase()) ?? null },
    json: async () => body,
    text: async () => JSON.stringify(body),
    arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(body)).buffer,
  }
}

function makeTextResponse(status: number, text: string, contentType = 'text/markdown; charset=utf-8') {
  const bytes = new TextEncoder().encode(text)
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k: string) => (k.toLowerCase() === 'content-type' ? contentType : null) },
    text: async () => text,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  }
}

function resetAppState() {
  syncChatAndPreviewProject({ project: null, files: [], annotations: [], masterDoc: null })
  resetV5TurnTelemetryState()
  state.me = null
  state.billing = null
  state.usageSummary = null
  state.activeSpace = 'repo'
  state.activeLeftTab = 'brief'
  state.railCollapsed = false
}

// ==========================================================================================================

describe('XuZhang V5 FE-5 (Plans, Swarm Gate, Quota Guard, #3 Preferences, #4 Share)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
    resetAppState()
  })

  // ---- 0. Static Design, XSS & Bundle Hygiene Audit ----
  it('enforces 0 backdrop-filter, 0 window.confirm, 0 innerHTML XSS sinks, 0 forbidden terms & clean ESM bundle', async () => {
    const jsFiles = (await readdir(EXTRAS_JS_DIR)).filter((f) => f.endsWith('.js'))
    expect(jsFiles.length).toBeGreaterThanOrEqual(8)

    const forbiddenTerms = ['应用项目', '中控台', '应用存储资源', '可选执行沙箱', '执行沙箱', '沙箱', '本单文件']
    const bannedPatterns = [
      /\bbackdrop-filter\b/i,
      /-webkit-backdrop-filter/i,
      /\bwindow\.confirm\b/,
      /\bwindow\.alert\b/,
      /\bwindow\.prompt\b/,
      /\.innerHTML\b/,
      /\.outerHTML\b/,
      /\.insertAdjacentHTML\b/,
    ]

    for (const file of jsFiles) {
      const full = path.join(EXTRAS_JS_DIR, file)
      const src = await readFile(full, 'utf8')
      expect(src.split('\n').length, `${file} exceeds 800 lines`).toBeLessThanOrEqual(800)
      for (const re of bannedPatterns) {
        expect(re.test(src), `${file} matched banned pattern ${re}`).toBe(false)
      }
      for (const term of forbiddenTerms) {
        expect(src.includes(term), `${file} contains forbidden term ${term}`).toBe(false)
      }
    }

    const cssSrc = await readFile(EXTRAS_CSS_PATH, 'utf8')
    expect(cssSrc.split('\n').length).toBeLessThanOrEqual(800)
    expect(cssSrc.endsWith('\n')).toBe(true)
    expect(/backdrop-filter/i.test(cssSrc)).toBe(false)
    for (const term of forbiddenTerms) {
      expect(cssSrc.includes(term), `index.css contains forbidden term ${term}`).toBe(false)
    }

    // Stylesheet manifest includes v5-extras cleanly
    const resolvedCss = await readResolvedWebCss()
    expect(resolvedCss).toContain('.v5x-plans-sheet')
    expect(resolvedCss).toContain('.v5x-share-popover')
    expect(resolvedCss).toContain('.v5x-a4-page')

    // Esbuild compiles v5-extras/index.js cleanly with zero syntax or import errors
    const bundleRes = await build({
      entryPoints: [path.join(EXTRAS_JS_DIR, 'index.js')],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      write: false,
      external: ['../../vendor/*'],
    })
    expect(bundleRes.errors).toEqual([])
    expect(bundleRes.outputFiles[0]!.contents.byteLength).toBeGreaterThan(2000)
  })

  // ---- 1. Modular Plans, Monthly Tiers & Entitlements ----
  it('hydrates config-driven ENTITLEMENT_CONFIG from billing/entitlement APIs with graceful fallback & interactive toggles', async () => {
    const env = createMiniEnv('/')
    const host = env.doc.createElement('div')
    env.body.appendChild(host)

    const calls: Array<{ url: string; method: string; body?: string }> = []
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method || 'GET', body: init?.body ? String(init.body) : undefined })
      if (url === '/api/container/v1/billing/me' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse(404, { error: 'not_found' })
      }
      if (url === '/api/container/v1/billing/summary') {
        return makeJsonResponse(200, {
          creditsPerYuan: 100,
          activeAccount: {
            balanceCredits: 24860,
            activeSubscription: {
              planId: 'pro',
              monthlyTokensIncluded: 25000,
              monthlyTokensRemaining: 6580,
              currentPeriodEnd: '2027-01-01T00:00:00.000Z',
            },
          },
        })
      }
      if (url === '/api/container/v1/entitlements') {
        return makeJsonResponse(200, {
          entitlements: { planId: 'pro', values: { collaborationModes: ['teamwork', 'swarm'] } },
        })
      }
      if (url === '/api/container/v1/billing/subscriptions' && init?.method === 'POST') {
        return makeJsonResponse(201, { ok: true, planId: 'enterprise' })
      }
      if (url === '/api/container/v1/billing/me' && init?.method === 'PATCH') {
        return makeJsonResponse(200, { ok: true })
      }
      return makeJsonResponse(404, { error: 'not_found' })
    })

    const plansCtrl = createPlansViewController({
      doc: env.doc,
      win: env.win,
      storage: env.storage,
      fetchImpl: fetchMock,
    })

    plansCtrl.render(host)
    await plansCtrl.hydrateFromServer()

    expect(host.querySelector('#v5x-qr-usage-num')?.textContent).toBe('18,420 / 25,000')
    expect(host.querySelector('#v5x-qr-shared-balance')?.textContent).toBe('¥ 248.60')
    expect(host.querySelector('#v5x-qr-bar-fill')?.style.width).toBe('73.7%')
    expect(host.querySelectorAll('.v5x-tier-card')).toHaveLength(3)

    // Toggle Monthly -> Annual updates displayed prices cleanly
    host.querySelector('#v5x-cycle-annual')?.click()
    const annualPrices = host.querySelectorAll('.v5x-tier-price').map((n) => n.textContent)
    expect(annualPrices).toEqual(['82', '249', '820'])

    // Toggle autoBalanceFallback persists to storage & emits xuzhang:quota-status
    const switchBtn = host.querySelector('#v5x-btn-toggle-fallback')
    expect(switchBtn?.getAttribute('aria-checked')).toBe('true')
    switchBtn?.click()
    await Promise.resolve()
    await Promise.resolve()
    expect(env.storage.getItem('xuzhang.v5.autoBalanceFallback')).toBe('0')
    expect(env.dispatchedEvents.some((e) => e.type === 'xuzhang:quota-status')).toBe(true)

    // Upgrade to enterprise calls POST /api/container/v1/billing/subscriptions
    const entBtn = host.querySelector('[data-select-tier="enterprise"]')
    entBtn?.click()
    await new Promise((r) => setTimeout(r, 10))
    expect(calls.some((c) => c.url === '/api/container/v1/billing/subscriptions' && c.method === 'POST')).toBe(true)
    expect(plansCtrl.getConfig().currentTierId).toBe('enterprise')

    // Graceful fallback when billing endpoint returns minimal/basic payload
    const basicCfg = hydrateEntitlementConfigFromApi({
      billing: { currentTierId: 'basic', balanceCredits: 0 },
      entitlements: { entitlements: { values: { collaborationModes: ['teamwork'] } } },
    })
    expect(basicCfg.currentTierId).toBe('basic')
    expect(isSwarmEntitled(basicCfg, null)).toBe(false)
  })

  // ---- 2. Calm Swarm Entitlement Gate ----
  it('renders non-modal Swarm Entitlement Gate for Basic tier with 11px tab lock glyph & smooth actions', () => {
    const env = createMiniEnv('/')
    const host = env.doc.createElement('div')
    const swarmTab = env.doc.createElement('button')
    swarmTab.setAttribute('data-left-tab', 'swarm')
    swarmTab.textContent = '专家白板'
    env.body.appendChild(swarmTab)
    env.body.appendChild(host)

    let continuedSingle = false
    let upgradedTier = ''
    const gateCtrl = createSwarmGateController({
      getConfig: () => ({ ...DEFAULT_ENTITLEMENT_CONFIG, currentTierId: 'basic' }),
      doc: env.doc,
      win: env.win,
      onContinueSingleAgent: () => {
        continuedSingle = true
      },
      onUpgradeToPro: (tierId: string) => {
        upgradedTier = tierId
      },
    })

    gateCtrl.decorateSwarmTabLock(swarmTab, false, env.doc)
    expect(swarmTab.querySelector('.v5x-tab-lock-glyph')).not.toBeNull()
    expect(swarmTab.dataset.swarmLocked).toBe('1')

    gateCtrl.render(host)
    expect(host.querySelector('#v5x-swarm-gate-sheet')).not.toBeNull()
    expect(host.textContent).toContain('开启专家团多角色并行协同')
    expect(host.textContent).toContain('并行分工推进')
    expect(host.textContent).toContain('白板全程透明')
    expect(host.textContent).toContain('数据无损延续')

    host.querySelector('#v5x-gate-btn-single')?.click()
    expect(continuedSingle).toBe(true)

    host.querySelector('#v5x-gate-btn-upgrade')?.click()
    expect(upgradedTier).toBe('pro')

    // Pro tier removes lock glyph
    gateCtrl.decorateSwarmTabLock(swarmTab, true, env.doc)
    expect(swarmTab.querySelector('.v5x-tab-lock-glyph')).toBeNull()
    expect(swarmTab.dataset.swarmLocked).toBe('0')
  })

  // ---- 3. Graceful Quota Low (8%) & Quota Exhausted Pause ----
  it('renders non-blocking 32px Quota Low (8%) whisper strip and Exhausted in-place S2-D pause + above-C3 resume bar', async () => {
    const env = createMiniEnv('/')
    const whisperHost = env.doc.createElement('div')
    const pauseHost = env.doc.createElement('div')
    const resumeHost = env.doc.createElement('div')
    env.body.appendChild(whisperHost)
    env.body.appendChild(pauseHost)
    env.body.appendChild(resumeHost)

    let resumed = false
    const guard = createQuotaGuardController({
      whisperHostEl: whisperHost,
      pauseRowHostEl: pauseHost,
      resumeSlotHostEl: resumeHost,
      doc: env.doc,
      win: env.win,
      storage: env.storage,
      fetchImpl: vi.fn(async () => makeJsonResponse(404, {})),
      onResumeWithBalance: () => {
        resumed = true
      },
    })

    // 8% remaining -> low whisper strip only (NO pause row, NO resume slot)
    const lowDerived = deriveQuotaGuardStatus(
      { autoBalanceFallback: false, usage: { used: 23000, limit: 25000, sharedBalanceCny: '248.60' } },
      null,
    )
    expect(lowDerived.state).toBe('low')
    expect(lowDerived.remainingPct).toBe(8)

    guard.setStatus(lowDerived)
    const lowBar = whisperHost.querySelector('#v5x-quota-whisper-bar')
    expect(lowBar).not.toBeNull()
    expect(lowBar?.classList.contains('is-exhausted')).toBe(false)
    expect(lowBar?.textContent).toContain('8%')
    expect(pauseHost.querySelector('#v5x-s2d-quota-pause-wrap')).toBeNull()
    expect(resumeHost.querySelector('#v5x-quota-resume-slot')).toBeNull()

    // Dismiss low strip cleanly
    whisperHost.querySelector('#v5x-qwb-dismiss')?.click()
    expect(whisperHost.querySelector('#v5x-quota-whisper-bar')).toBeNull()

    // Exhausted -> top crimson-whisper strip + borderless S2-D ◐ pause row + pure-white above-C3 resume slot
    const exhDerived = deriveQuotaGuardStatus(
      { autoBalanceFallback: false, usage: { used: 25000, limit: 25000, sharedBalanceCny: '248.60' } },
      { blocked: true, quotaStatus: 'blocked_insufficient_credits' },
    )
    expect(exhDerived.state).toBe('exhausted')

    guard.setStatus(exhDerived)
    expect(whisperHost.querySelector('#v5x-quota-whisper-bar')?.classList.contains('is-exhausted')).toBe(true)
    expect(pauseHost.querySelector('#v5x-s2d-quota-pause-wrap')?.textContent).toContain('◐')
    expect(pauseHost.querySelector('#v5x-s2d-quota-pause-wrap')?.textContent).toContain('额度已用尽')
    expect(resumeHost.querySelector('#v5x-quota-resume-slot')?.textContent).toContain('余额续接并继续')

    // Clicking above-C3 resume button enables fallback, clears pause & emits xuzhang:quota-resume
    resumeHost.querySelector('#v5x-dock-resume-btn')?.click()
    await new Promise((r) => setTimeout(r, 15))
    expect(resumed).toBe(true)
    expect(env.storage.getItem('xuzhang.v5.autoBalanceFallback')).toBe('1')
    expect(pauseHost.querySelector('#v5x-s2d-quota-pause-wrap')).toBeNull()
    expect(env.dispatchedEvents.some((e) => e.type === 'xuzhang:quota-resume')).toBe(true)
  })

  // ---- 4. #3 Personal Long-Term Preferences Doc (`偏好与规范.md`) ----
  it('loads, edits, inserts all 3 starter templates, blocks >100KB, escapes XSS & debounces PUT /api/personal-space/preferences', async () => {
    vi.useFakeTimers()
    const env = createMiniEnv('/')
    const railHost = env.doc.createElement('div')
    const editorHost = env.doc.createElement('div')
    env.body.appendChild(railHost)
    env.body.appendChild(editorHost)

    let openedFromPin = false
    renderPinnedPreferencesEntry(railHost, {
      active: true,
      doc: env.doc,
      onOpen: () => {
        openedFromPin = true
      },
    })
    expect(railHost.textContent).toContain('偏好与规范.md')
    expect(railHost.textContent).toContain('常驻')
    railHost.querySelector('#v5x-rail-pinned-prefs')?.click()
    expect(openedFromPin).toBe(true)

    const savedPayloads: string[] = []
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/personal-space/preferences' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse(200, {
          exists: true,
          filename: '偏好与规范.md',
          markdown: '## 初始规范\n- <img src=x onerror=alert(1)> 保持严谨',
          bytes: 58,
          updatedAt: new Date().toISOString(),
        })
      }
      if (url === '/api/personal-space/preferences' && init?.method === 'PUT') {
        const parsed = JSON.parse(String(init.body || '{}'))
        savedPayloads.push(parsed.markdown)
        return makeJsonResponse(200, {
          exists: true,
          filename: '偏好与规范.md',
          markdown: parsed.markdown,
          bytes: new TextEncoder().encode(parsed.markdown).byteLength,
          updatedAt: new Date().toISOString(),
        })
      }
      return makeJsonResponse(404, {})
    })

    const editor = createPreferencesEditorController({
      doc: env.doc,
      fetchImpl: fetchMock,
      debounceMs: 300,
    })
    editor.render(editorHost)
    await editor.load()

    // XSS payload must be rendered strictly as text — ZERO injected <img> elements!
    expect(editorHost.querySelector('img')).toBeNull()
    expect(editorHost.querySelector('#v5x-prefs-preview-box')?.textContent).toContain('<img src=x onerror=alert(1)>')
    expect(editorHost.querySelector('#v5x-prefs-saved-pill')?.textContent).toContain('已保存')

    // Click all 3 starter template chips -> switches to edit & debounces real PUT
    expect(PREFERENCES_STARTER_TEMPLATES).toHaveLength(3)
    for (const tpl of PREFERENCES_STARTER_TEMPLATES) {
      editorHost.querySelector(`[data-tpl-id="${tpl.id}"]`)?.click()
    }
    expect(editor.getMode()).toBe('edit')
    expect(savedPayloads).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(350)
    expect(savedPayloads).toHaveLength(1)
    expect(savedPayloads[0]).toContain('## 文风与排版规范')
    expect(savedPayloads[0]).toContain('## 公司通用介绍')
    expect(savedPayloads[0]).toContain('## 合规与审批红线')
    expect(editorHost.querySelector('#v5x-prefs-byte-counter')?.textContent).toContain('/ 100 KB')

    // Exceeding 100 KB blocks save cleanly without sending PUT
    editor.setMarkdown('甲'.repeat(40000), { save: true })
    await vi.advanceTimersByTimeAsync(350)
    expect(editor.getSaveState()).toBe('oversize')
    expect(savedPayloads).toHaveLength(1)
    editor.destroy()
  })

  // ---- 5. #4A Pure Porcelain 312px Read-Only Share Popover ----
  it('creates, copies, lists & 1-click revokes share links via real /api/projects/:id/shares* endpoints (zero window.confirm)', async () => {
    const env = createMiniEnv('/')
    const anchorHost = env.doc.createElement('div')
    env.body.appendChild(anchorHost)

    let inRepo = false
    const serverShares = [
      {
        id: 'shr_existing',
        projectId: 'prj_123',
        scope: 'readme',
        fileId: null,
        title: 'README.md · 项目简报',
        includeMarginNotes: false,
        hasPasscode: false,
        status: 'active',
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        revokedAt: null,
        viewCount: 2,
        createdAt: new Date().toISOString(),
      },
    ]
    const calls: Array<{ url: string; method: string; body?: unknown }> = []
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method || 'GET'
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ url, method, body })

      if (url === '/api/projects/prj_123/shares' && method === 'GET') {
        return makeJsonResponse(200, { projectId: 'prj_123', shares: [...serverShares] })
      }
      if (url === '/api/projects/prj_123/shares' && method === 'POST') {
        const created = {
          id: 'shr_new_01',
          projectId: 'prj_123',
          scope: body.scope,
          fileId: body.fileId ?? null,
          title: body.title || '技术方案总稿_v2.4.docx',
          includeMarginNotes: body.includeMarginNotes,
          hasPasscode: Boolean(body.passcode),
          status: 'active',
          expiresAt: new Date(Date.now() + (body.expiresInHours || 168) * 3_600_000).toISOString(),
          revokedAt: null,
          viewCount: 0,
          createdAt: new Date().toISOString(),
        }
        serverShares.unshift(created)
        return makeJsonResponse(201, {
          share: created,
          token: 'tok_secret_256bit',
          shareUrl: '/share/tok_secret_256bit',
        })
      }
      if (url === '/api/projects/prj_123/shares/shr_existing' && method === 'DELETE') {
        const idx = serverShares.findIndex((s) => s.id === 'shr_existing')
        if (idx >= 0) serverShares.splice(idx, 1)
        return makeJsonResponse(200, { revoked: true, id: 'shr_existing', revokedAt: new Date().toISOString() })
      }
      return makeJsonResponse(404, {})
    })

    const popover = createSharePopoverController({
      getProjectContext: () => ({
        inRepo,
        projectId: inRepo ? 'prj_123' : null,
        projectTitle: '南网广东配网标书',
        fileId: 'fil_doc1',
        fileTitle: '技术方案总稿_v2.4.docx',
      }),
      doc: env.doc,
      win: env.win,
      fetchImpl: fetchMock,
    })

    // Hidden outside Engineering Repo
    popover.render(anchorHost)
    expect(anchorHost.classList.contains('is-hidden')).toBe(true)

    // Visible inside Engineering Repo
    inRepo = true
    popover.render(anchorHost)
    expect(anchorHost.classList.contains('is-hidden')).toBe(false)
    expect(anchorHost.querySelector('#v5x-btn-share-trigger')?.textContent).toContain('分享')

    // Open popover -> loads GET /api/projects/prj_123/shares
    await popover.open()
    expect(anchorHost.querySelector('#v5x-share-popover')).not.toBeNull()
    expect(anchorHost.querySelector('#v5x-sp-active-cnt')?.textContent).toBe('1 条')

    // Invalid short passcode (<4 chars) rejected cleanly inline
    const passInput = anchorHost.querySelector('#v5x-sp-pass-input')!
    passInput.value = '12'
    passInput.dispatchEvent({ type: 'input' })
    anchorHost.querySelector('#v5x-btn-sp-copy')?.click()
    expect(anchorHost.querySelector('#v5x-sp-error')?.textContent).toContain('4 至 8 位')

    // Valid 4-char passcode + 30d expiry -> POST /api/projects/prj_123/shares + clipboard copy
    anchorHost.querySelector('[data-sp-exp="30d"]')?.click()
    const passInput2 = anchorHost.querySelector('#v5x-sp-pass-input')!
    passInput2.value = '8426'
    passInput2.dispatchEvent({ type: 'input' })
    anchorHost.querySelector('#v5x-btn-sp-copy')?.click()
    await new Promise((r) => setTimeout(r, 10))

    const postCall = calls.find((c) => c.method === 'POST')
    expect(postCall?.body).toMatchObject({
      scope: 'doc',
      fileId: 'fil_doc1',
      includeMarginNotes: true,
      expiresInHours: 720,
      passcode: '8426',
    })
    expect(env.clipboardWrites[0]).toBe('https://xuzhang.example.com/share/tok_secret_256bit')
    expect(anchorHost.querySelector('#v5x-sp-copy-label')?.textContent).toBe('✓ 已复制只读链接')
    expect(anchorHost.querySelector('#v5x-sp-active-cnt')?.textContent).toBe('2 条')

    // Instant 1-click revoke -> DELETE /api/projects/prj_123/shares/shr_existing
    anchorHost.querySelector('[data-revoke-share="shr_existing"]')?.click()
    await new Promise((r) => setTimeout(r, 10))
    expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/shr_existing'))).toBe(true)
    expect(anchorHost.querySelector('#v5x-sp-active-cnt')?.textContent).toBe('1 条')
    popover.destroy()
  })

  // ---- 6. #4B & #4C Standalone Guest Share Page (/share/:token) ----
  it('detects /share/:token on boot, handles 404/410, passcode 403/200 unlock, rigid 794x1123 A4 + Margin Notes & README mode', async () => {
    expect(isShareRoute('/share/abc_123')).toBe(true)
    expect(isShareRoute('/')).toBe(false)
    expect(extractShareTokenFromLocation('/share/tok%20encoded?foo=1')).toBe('tok encoded')

    // 6A. Expired (410) & Revoked (404) standalone views suppress workroom shells cleanly
    const env410 = createMiniEnv('/share/expired-tok')
    const storefrontEl = env410.doc.createElement('div')
    storefrontEl.id = 'layer-storefront'
    const appEl = env410.doc.createElement('div')
    appEl.id = 'app'
    env410.body.appendChild(storefrontEl)
    env410.body.appendChild(appEl)

    const extras410 = bootstrapV5Extras({}, {
      doc: env410.doc,
      win: env410.win,
      fetchImpl: vi.fn(async () => makeJsonResponse(410, { error: { code: 'share_expired', message: '分享链接已过期' } })),
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(extras410.isGuestShareRoute()).toBe(true)
    expect(storefrontEl.classList.contains('v5x-standalone-suppressed')).toBe(true)
    expect(appEl.classList.contains('v5x-standalone-suppressed')).toBe(true)
    expect(env410.body.textContent).toContain('分享链接已过期')
    extras410.destroy()

    // 6B. Passcode unlock (403 -> inline error -> 200 -> rigid 794x1123 A4 + synced Margin Notes)
    const envDoc = createMiniEnv('/share/prot_tok_1')
    const guestHost = envDoc.doc.createElement('div')
    envDoc.body.appendChild(guestHost)

    let unlocked = false
    const seenAuthHeaders: string[] = []
    const fetchDocMock = vi.fn(async (url: string, init?: RequestInit) => {
      const hdrs = (init?.headers || {}) as Record<string, string>
      if (hdrs['X-Share-Access-Token']) seenAuthHeaders.push(hdrs['X-Share-Access-Token'])

      if (url === '/api/shares/prot_tok_1' && (!init?.method || init.method === 'GET')) {
        if (!unlocked) {
          return makeJsonResponse(200, {
            title: '技术方案总稿_v2.4.docx',
            scope: 'doc',
            requiresPasscode: true,
            unlocked: false,
            expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
          })
        }
        return makeJsonResponse(200, {
          title: '技术方案总稿_v2.4.docx',
          scope: 'doc',
          requiresPasscode: true,
          unlocked: true,
          expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
          document: {
            fileId: 'fil_1',
            filename: '技术方案总稿_v2.4.md',
            mimeType: 'text/markdown',
            previewKind: 'markdown',
            bytes: 4096,
            sha256: 'abc',
            version: 'v2.4',
            createdAt: new Date().toISOString(),
            exportDocxUrl: '/api/shares/prot_tok_1/export?format=docx',
          },
          marginNotes: [
            {
              id: 'ann_1',
              presetLabel: '§4.2 补遗#1 已同步',
              intent: 'citation',
              comment: '驻场人数已按补遗调至 18 人 <script>alert(1)</script>',
              status: 'resolved',
              anchor: { page: 1, sectionTitle: '补遗#1 P.19' },
              resolutionNote: null,
              createdAt: new Date().toISOString(),
            },
          ],
          downloadUrl: '/api/shares/prot_tok_1/content?download=1',
        })
      }
      if (url === '/api/shares/prot_tok_1/unlock' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body || '{}'))
        if (body.passcode !== '8426') {
          return makeJsonResponse(403, { error: { code: 'invalid_passcode', message: '访问密码不正确' } })
        }
        unlocked = true
        return makeJsonResponse(200, {
          ok: true,
          unlocked: true,
          shareAccessToken: 'sat_signed_xyz',
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        })
      }
      if (url.startsWith('/api/shares/prot_tok_1/content')) {
        return makeTextResponse(
          200,
          `# 第四章 本地化驻场保障方案\n\n${'第一页完整正文内容段落，含 18 人全时驻场与 30 分钟响应 SLA。'.repeat(28)}\n\n## 4.3 备品备件保障\n\n${'第二页内容确保触发多页固定 A4 堆叠渲染。'.repeat(28)}`,
        )
      }
      return makeJsonResponse(404, {})
    })

    const guestCtrl = createShareGuestViewController({
      token: 'prot_tok_1',
      hostEl: guestHost,
      doc: envDoc.doc,
      win: envDoc.win,
      fetchImpl: fetchDocMock,
    })
    await guestCtrl.mount(guestHost)

    // Initially renders centered 392px Passcode Unlock Card
    expect(guestCtrl.getViewState()).toBe('passcode')
    expect(guestHost.querySelector('#v5x-guest-passcode-view')).not.toBeNull()

    // Eye toggle flips password -> text
    const pcInput0 = guestHost.querySelector('#v5x-pc-input')!
    expect(pcInput0.type).toBe('password')
    guestHost.querySelector('#v5x-btn-pc-eye')?.click()
    expect(guestHost.querySelector('#v5x-pc-input')?.type).toBe('text')

    // Wrong passcode -> 403 calm inline error
    const pcInput1 = guestHost.querySelector('#v5x-pc-input')!
    pcInput1.value = '0000'
    pcInput1.dispatchEvent({ type: 'input' })
    guestHost.querySelector('#v5x-pc-form')?.dispatchEvent({ type: 'submit' })
    await new Promise((r) => setTimeout(r, 10))
    expect(guestHost.querySelector('#v5x-pc-error')?.textContent).toContain('密码不正确')

    // Correct passcode -> unlocks & renders rigid 794x1123 stacked A4 sheets + Margin Notes
    const pcInput2 = guestHost.querySelector('#v5x-pc-input')!
    pcInput2.value = '8426'
    pcInput2.dispatchEvent({ type: 'input' })
    guestHost.querySelector('#v5x-pc-form')?.dispatchEvent({ type: 'submit' })
    await new Promise((r) => setTimeout(r, 20))

    expect(guestCtrl.getViewState()).toBe('unlocked')
    expect(seenAuthHeaders).toContain('sat_signed_xyz')
    const pages = guestHost.querySelectorAll('.v5x-a4-page')
    expect(pages.length).toBeGreaterThanOrEqual(2)
    expect(pages[0]!.style.transform).toContain('scale(')
    expect(guestHost.querySelector('script')).toBeNull()
    expect(guestHost.querySelector('.v5x-mn-card')?.textContent).toContain('§4.2 补遗#1 已同步')

    // Toggle 隐藏边注 hides margin notes column cleanly
    guestHost.querySelector('#v5x-btn-guest-notes')?.click()
    expect(guestCtrl.isNotesVisible()).toBe(false)
    expect(guestHost.querySelector('#v5x-btn-guest-notes')?.textContent).toBe('显示边注')

    // Zoom 100% updates rigid A4 scale to 1
    guestHost.querySelector('#v5x-g-zoom-100')?.click()
    expect(guestCtrl.getZoomScale()).toBe(1)
    expect(guestHost.querySelector('#v5x-g-zoom-pct')?.textContent).toBe('100%')
    guestCtrl.destroy()

    // 6C. Unlocked scope === 'readme' renders serene porcelain README.md sheet
    const envReadme = createMiniEnv('/share/readme_tok')
    const readmeHost = envReadme.doc.createElement('div')
    envReadme.body.appendChild(readmeHost)
    const readmeGuest = createShareGuestViewController({
      token: 'readme_tok',
      hostEl: readmeHost,
      doc: envReadme.doc,
      win: envReadme.win,
      fetchImpl: vi.fn(async () =>
        makeJsonResponse(200, {
          title: '算力中心可研报告',
          scope: 'readme',
          requiresPasscode: false,
          unlocked: true,
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          readme: {
            title: '算力中心可研报告',
            markdown: '# 算力中心可研报告\n\n- 已关联个人偏好与规范.md',
            source: 'file',
            version: 'v0.3',
            updatedAt: new Date().toISOString(),
          },
          marginNotes: [],
          downloadUrl: '/api/shares/readme_tok/content?download=1',
        }),
      ),
    })
    await readmeGuest.mount(readmeHost)
    expect(readmeHost.querySelector('#v5x-guest-readme-sheet')).not.toBeNull()
    expect(readmeHost.querySelector('#v5x-guest-a4-view')).toBeNull()
    expect(readmeHost.textContent).toContain('算力中心可研报告')
    expect(readmeHost.textContent).toContain('已关联个人偏好与规范.md')
    readmeGuest.destroy()
  })

  // ---- 7. End-to-End Orchestrator Bootstrap (`window.__v5Extras` & CustomEvents) ----
  it('mounts cleanly via bootstrapV5Extras, exposes window.__v5Extras, and coordinates open-plans & swarm-gate events', () => {
    const env = createMiniEnv('/')
    const topbar = env.doc.createElement('header')
    topbar.id = 'v5-topbar'
    const topRight = env.doc.createElement('div')
    topRight.className = 'v5-top-right'
    const exportBtn = env.doc.createElement('button')
    exportBtn.id = 'v5-btn-export'
    topRight.appendChild(exportBtn)
    topbar.appendChild(topRight)

    const viewport = env.doc.createElement('div')
    viewport.id = 'v5-shell-viewport-host'
    env.body.appendChild(topbar)
    env.body.appendChild(viewport)

    syncChatAndPreviewProject({
      project: { id: 'prj_99', title: '测试工程' },
      files: [{ id: 'fil_99', filename: '总稿.docx', area: 'deliverables' }],
    })
    setActiveSpace('repo')
    setActiveLeftTab('brief')

    const extras = bootstrapV5Extras({}, {
      doc: env.doc,
      win: env.win,
      storage: env.storage,
      autoHydrateBilling: false,
    })

    expect(env.win.__v5Extras).toBe(extras)
    expect(topRight.querySelector('#v5x-share-anchor')).not.toBeNull()

    // xuzhang:open-plans opens plans sheet and auto-collapses Left Rail
    env.win.dispatchEvent({ type: 'xuzhang:open-plans', detail: {} })
    expect(extras.getActiveOverlay()).toBe('plans')
    expect(state.railCollapsed).toBe(true)
    expect(viewport.querySelector('#v5x-plans-sheet')).not.toBeNull()

    // Returning from plans restores Left Rail state
    extras.closePlans()
    expect(extras.getActiveOverlay()).toBeNull()
    expect(state.railCollapsed).toBe(false)

    // Basic tier switching to Swarm tab triggers calm Swarm Gate automatically
    setActiveLeftTab('swarm')
    env.win.dispatchEvent({ type: 'xuzhang:v5-state-sync', detail: {} })
    expect(extras.getActiveOverlay()).toBe('swarm-gate')
    expect(viewport.querySelector('#v5x-swarm-gate-sheet')).not.toBeNull()

    extras.destroy()
  })
})
