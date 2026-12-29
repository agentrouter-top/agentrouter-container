import { afterEach, describe, expect, it, vi } from 'vitest'

// @ts-expect-error Untyped browser ESM module tested in Node
import { createV5ExtrasController } from '../web/features/v5-extras/index.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { buildTiersSectionNode, hydrateEntitlementConfigFromApi } from '../web/features/v5-extras/plans-tier-cards.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createPlansViewController } from '../web/features/v5-extras/plans-view.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createSwarmGateController } from '../web/features/v5-extras/swarm-gate.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { state } from '../web/modules/state.js'

class MiniNode {
  nodeType = 1
  tagName: string
  id = ''
  type = ''
  href = ''
  target = ''
  rel = ''
  title = ''
  disabled = false
  scrollTop = 0
  className = ''
  style: Record<string, string> = {}
  dataset: Record<string, string> = {}
  attributes = new Map<string, string>()
  childNodes: MiniNode[] = []
  parentNode: MiniNode | null = null
  listeners = new Map<string, Array<(ev: Record<string, unknown>) => void>>()
  private _text = ''
  constructor(tag = 'DIV') { this.tagName = tag.toUpperCase() }
  get firstChild(): MiniNode | null { return this.childNodes[0] || null }
  get textContent(): string { return this.childNodes.length ? this.childNodes.map((c) => c.textContent).join('') : this._text }
  set textContent(v: string) { this._text = String(v ?? ''); this.childNodes = [] }
  classList = {
    add: (...cls: string[]) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); cls.forEach((c) => c && s.add(c)); this.className = Array.from(s).join(' ') },
    remove: (...cls: string[]) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); cls.forEach((c) => s.delete(c)); this.className = Array.from(s).join(' ') },
    toggle: (c: string, f?: boolean) => { const n = f !== undefined ? Boolean(f) : !this.classList.contains(c); if (n) this.classList.add(c); else this.classList.remove(c); return n },
    contains: (c: string) => this.className.split(/\s+/).includes(c),
  }
  appendChild(c: MiniNode) { c.parentNode = this; this.childNodes.push(c); return c }
  insertBefore(c: MiniNode, ref: MiniNode | null) { c.parentNode = this; const i = ref ? this.childNodes.indexOf(ref) : -1; if (i >= 0) this.childNodes.splice(i, 0, c); else this.childNodes.push(c); return c }
  removeChild(c: MiniNode) { const i = this.childNodes.indexOf(c); if (i >= 0) this.childNodes.splice(i, 1); c.parentNode = null; return c }
  setAttribute(k: string, v: string) {
    const sv = String(v)
    this.attributes.set(k, sv)
    if (k === 'id') this.id = sv
    if (k === 'href') this.href = sv
    if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = sv
  }
  getAttribute(k: string) { return this.attributes.get(k) ?? null }
  addEventListener(t: string, fn: (ev: Record<string, unknown>) => void) { this.listeners.set(t, [...(this.listeners.get(t) || []), fn]) }
  removeEventListener(t: string, fn: (ev: Record<string, unknown>) => void) { this.listeners.set(t, (this.listeners.get(t) || []).filter((f) => f !== fn)) }
  click() { for (const fn of this.listeners.get('click') || []) fn({ target: this, stopPropagation() {}, preventDefault() {} }) }
  matches(sel: string): boolean {
    if (sel.startsWith('#')) return this.id === sel.slice(1)
    if (sel.startsWith('.')) return this.classList.contains(sel.slice(1))
    const m = sel.match(/^\[data-([a-z-]+)="([^"]*)"\]$/i)
    if (m) return this.dataset[m[1]!.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] === m[2]
    return this.tagName === sel.toUpperCase()
  }
  querySelector(sel: string): MiniNode | null {
    for (const c of this.childNodes) { if (c.matches(sel)) return c; const hit = c.querySelector(sel); if (hit) return hit }
    return null
  }
  querySelectorAll(sel: string): MiniNode[] {
    const out: MiniNode[] = []
    for (const c of this.childNodes) { if (c.matches(sel)) out.push(c); out.push(...c.querySelectorAll(sel)) }
    return out
  }
}

function makeEnv() {
  const body = new MiniNode('BODY')
  const overlayHost = new MiniNode('DIV')
  overlayHost.id = 'v5-extras-viewport-mount'
  body.appendChild(overlayHost)
  const doc = {
    body,
    createElement: (t: string) => new MiniNode(t),
    createElementNS: (_ns: string, t: string) => new MiniNode(t),
    createTextNode: (t: string) => { const n = new MiniNode('#text'); n.textContent = t; return n },
    getElementById: (id: string) => (body.id === id ? body : body.querySelector(`#${id}`)),
    querySelector: (sel: string) => body.querySelector(sel),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }
  const winListeners = new Map<string, Array<(ev: unknown) => void>>()
  const win = {
    location: { origin: 'https://desk.agentrouter.top', href: 'https://desk.agentrouter.top/' },
    addEventListener: (t: string, fn: (ev: unknown) => void) => { winListeners.set(t, [...(winListeners.get(t) || []), fn]) },
    removeEventListener: (t: string, fn: (ev: unknown) => void) => { winListeners.set(t, (winListeners.get(t) || []).filter((f) => f !== fn)) },
    dispatchEvent: (ev: { type?: string }) => { for (const fn of winListeners.get(ev?.type || '') || []) fn(ev); return true },
  }
  const storage = { getItem: () => null, setItem: () => {} }
  return { doc, win, body, overlayHost, storage }
}

const origSpace = state.activeSpace
const origTab = state.activeLeftTab
afterEach(() => { state.activeSpace = origSpace; state.activeLeftTab = origTab })

describe('Production #1610 Fixes: Plans Modal Stability & Live Store Catalog Rendering', () => {
  it('1. keeps #v5x-billing-scrim open when clicking upgrade from locked swarm tab (across sync rail-toggle + async hydrate) and restores swarm-gate on close', async () => {
    const { doc, win, overlayHost, storage } = makeEnv()
    state.activeSpace = 'repo'
    state.activeLeftTab = 'swarm'

    const fetchImpl = vi.fn(async (url: string) => ({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => url.includes('/summary') ? {
        billingAuthorityMode: 'platform_shared',
        topupConfig: { epayEnabled: false, allowDevSelfTopup: false },
        storeCheckout: { checkoutUrl: 'https://api.agentrouter.top/plans?return_url=https%3A%2F%2Fdesk.agentrouter.top' },
        monthlyPlans: [],
      } : {
        plans: [
          { id: 'month-1', offerId: 'month-1', label: '启航月卡', monthlyPrice: 199 },
          { id: 'month-2', offerId: 'month-2', label: '巡航月卡', monthlyPrice: 399, entitlements: { collaborationModes: ['direct', 'swarm'] } },
        ],
        entitlements: { values: { collaborationModes: ['direct'] } },
      },
    }))

    const extras = createV5ExtrasController({}, { doc, win, storage, fetchImpl, viewportHostEl: overlayHost })
    win.addEventListener('xuzhang:rail-toggle', () => extras.sync())

    extras.sync()
    expect(extras.getActiveOverlay()).toBe('swarm-gate')
    const upgradeBtn = overlayHost.querySelector('#v5x-gate-btn-upgrade')!
    expect(upgradeBtn).toBeTruthy()

    upgradeBtn.click()
    expect(extras.getActiveOverlay()).toBe('plans')
    expect(overlayHost.querySelector('#v5x-billing-scrim')).toBeTruthy()
    extras.sync()
    await new Promise((r) => setTimeout(r, 25))
    expect(extras.getActiveOverlay()).toBe('plans')
    expect(overlayHost.querySelector('#v5x-billing-scrim')).toBeTruthy()
    expect(overlayHost.querySelector('#v5x-swarm-gate-sheet')).toBeNull()
    expect(overlayHost.textContent).toContain('启航月卡')
    expect(overlayHost.textContent).toContain('巡航月卡')

    const closeBtn = overlayHost.querySelector('#v5x-plans-back')!
    expect(closeBtn).toBeTruthy()
    closeBtn.click()
    expect(extras.getActiveOverlay()).toBe('swarm-gate')
    expect(overlayHost.querySelector('#v5x-swarm-gate-sheet')).toBeTruthy()
    extras.destroy()
  })

  it('2. renders ALL 4 live Store offers (month-1..4) even when summary monthlyPlans is [] and /plans supplies live offers', () => {
    const { doc, win, storage } = makeEnv()
    const hydrated = hydrateEntitlementConfigFromApi({
      billing: {
        billingAuthorityMode: 'platform_shared',
        topupConfig: { epayEnabled: false, allowDevSelfTopup: false },
        storeCheckout: { checkoutUrl: 'https://api.agentrouter.top/plans?return_url=https%3A%2F%2Fdesk.agentrouter.top' },
        monthlyPlans: [],
      },
      entitlements: {
        plans: [
          { id: 'month-1', offerId: 'month-1', label: '启航月卡', priceCny: 199, scope: 'universal' },
          { id: 'month-2', offerId: 'month-2', label: '巡航月卡', priceCny: 399, scope: 'universal', highlight: true },
          { id: 'month-3', offerId: 'month-3', label: '加速月卡', priceCny: 599, scope: 'universal' },
          { id: 'month-4', offerId: 'month-4', label: '跃迁月卡', priceCny: 1199, scope: 'universal' },
        ],
      },
      storage,
    })

    expect(hydrated.tiers).toHaveLength(4)
    const section = buildTiersSectionNode(doc, hydrated, { isAnnual: false, highlightTierId: null, busyTierId: null, onSelectTier: vi.fn() })
    const cards = section.querySelectorAll('.v5x-tier-card')
    expect(cards).toHaveLength(4)
    expect(section.textContent).toContain('启航月卡')
    expect(section.textContent).toContain('199')
    expect(section.textContent).toContain('跃迁月卡')
    expect(section.textContent).toContain('1199')
    expect(section.textContent).not.toContain('基础版')
    expect(section.textContent).not.toContain('980')
    const fourthCta = section.querySelector('[data-testid="v5x-store-tier-cta-month-4"]')!
    expect(fourthCta.getAttribute('href')).toContain('offerId=month-4')
    expect(win).toBeTruthy()
  })

  it('3. never fabricates hardcoded RMB prices in platform_shared when Store catalog is empty (plans modal + swarm gate stay crash-free)', () => {
    const { doc, win, storage } = makeEnv()
    const host = new MiniNode('DIV')
    const hydrated = hydrateEntitlementConfigFromApi({
      billing: {
        billingAuthorityMode: 'platform_shared',
        topupConfig: { epayEnabled: false, allowDevSelfTopup: false },
        storeCheckout: { checkoutUrl: 'https://api.agentrouter.top/plans?return_url=https%3A%2F%2Fdesk.agentrouter.top' },
        monthlyPlans: [],
      },
      storage,
    })
    expect(hydrated.tiers).toEqual([])

    const plans = createPlansViewController({ initialConfig: hydrated, doc, win, storage })
    plans.render(host)
    expect(host.textContent).not.toContain('99')
    expect(host.textContent).not.toContain('299')
    expect(host.textContent).not.toContain('980')
    const emptyCta = host.querySelector('[data-testid="v5x-store-empty-catalog-cta"]')!
    expect(emptyCta).toBeTruthy()
    expect(emptyCta.getAttribute('href')).toContain('https://api.agentrouter.top/plans')
    plans.destroy()

    const gateHost = new MiniNode('DIV')
    const gate = createSwarmGateController({ getConfig: () => hydrated, doc, win })
    gate.render(gateHost)
    expect(gateHost.textContent).toContain('查看升级方案')
    expect(gateHost.textContent).not.toContain('299')
  })
})
