import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { describe, expect, it, vi } from 'vitest'
import { PlatformStoreClient } from '../server/domains/billing/platform-store-client.ts'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createPlansViewController, hydrateEntitlementConfigFromApi } from '../web/features/v5-extras/plans-view.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { sanitizeExternalCheckoutUrl } from '../web/features/v5-extras/plans-store-checkout.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { deriveQuotaGuardStatus } from '../web/features/v5-extras/quota-status.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { buildStreamQuotaNotice } from '../web/features/v5-stream/s2d-quota-notice.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..', 'web')
const SERVER_DIR = path.resolve(__dirname, '..', 'server')

class MiniText {
  nodeType = 3
  textContent: string
  parentNode: MiniEl | null = null
  constructor(t: string) { this.textContent = String(t) }
}

class MiniEl {
  nodeType = 1
  tagName: string
  id = ''
  className = ''
  type = ''
  href = ''
  target = ''
  rel = ''
  disabled = false
  scrollTop = 0
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  attrs = new Map<string, string>()
  childNodes: Array<MiniEl | MiniText> = []
  parentNode: MiniEl | null = null
  listeners = new Map<string, Array<(e?: unknown) => void>>()
  classList = {
    add: (c: string) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); s.add(c); this.className = [...s].join(' ') },
    remove: (c: string) => { this.className = this.className.split(/\s+/).filter((x) => x && x !== c).join(' ') },
    contains: (c: string) => this.className.split(/\s+/).includes(c),
  }
  constructor(tag: string) { this.tagName = tag.toUpperCase() }
  get firstChild(): MiniEl | MiniText | null { return this.childNodes[0] ?? null }
  get textContent(): string { return this.childNodes.map((c) => c.textContent).join('') }
  set textContent(v: string) { this.childNodes = v ? [new MiniText(v)] : [] }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v))
    if (k === 'id') this.id = String(v)
    if (k === 'class') this.className = String(v)
    if (k === 'href') this.href = String(v)
    if (k === 'target') this.target = String(v)
    if (k === 'rel') this.rel = String(v)
  }
  getAttribute(k: string) { return this.attrs.get(k) ?? null }
  appendChild<T extends MiniEl | MiniText>(n: T): T {
    if (n.parentNode) n.parentNode.removeChild(n)
    n.parentNode = this; this.childNodes.push(n); return n
  }
  removeChild(n: MiniEl | MiniText) {
    const i = this.childNodes.indexOf(n)
    if (i >= 0) { this.childNodes.splice(i, 1); n.parentNode = null }
  }
  remove() { this.parentNode?.removeChild(this) }
  addEventListener(type: string, fn: (e?: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn])
  }
  removeEventListener(type: string, fn: (e?: unknown) => void) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn))
  }
  click() {
    if (this.disabled) return
    for (const fn of [...(this.listeners.get('click') ?? [])]) fn({ target: this, currentTarget: this, stopPropagation: () => {} })
  }
  matchesSelector(sel: string): boolean {
    if (sel.startsWith('#')) return this.id === sel.slice(1)
    if (sel.startsWith('.')) return this.className.split(/\s+/).includes(sel.slice(1))
    return false
  }
  querySelector(sel: string): MiniEl | null {
    for (const c of this.childNodes) {
      if (c.nodeType === 1) {
        const el = c as MiniEl
        if (el.matchesSelector(sel)) return el
        const hit = el.querySelector(sel)
        if (hit) return hit
      }
    }
    return null
  }
  findByTestId(tid: string): MiniEl | null {
    if (this.dataset.testid === tid) return this
    for (const c of this.childNodes) {
      if (c.nodeType === 1) {
        const hit = (c as MiniEl).findByTestId(tid)
        if (hit) return hit
      }
    }
    return null
  }
}

function createEnv() {
  const body = new MiniEl('body')
  const dispatched: Array<{ type: string; detail?: Record<string, unknown> }> = []
  const doc = {
    body,
    createElement: (tag: string) => new MiniEl(tag),
    createTextNode: (t: string) => new MiniText(t),
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  const win = {
    document: doc,
    dispatchEvent: (evt: { type: string; detail?: Record<string, unknown> }) => { dispatched.push(evt); return true },
  }
  const store = new Map<string, string>()
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, String(v)),
  }
  return { doc, win, body, dispatched, storage }
}

describe('XuZhang Prod Store Checkout CTAs & Quota Guard ¥0.00 Hardening', () => {
  it('1. PlatformStoreClient emits /plans?term=usage for topUpUrl (never 404 /top-ups) preserving appId, amount, and return_url', () => {
    const client = new PlatformStoreClient({
      baseUrl: 'https://store.example.test',
      checkoutOrigin: 'https://api.agentrouter.top',
      appId: 'xuzhang',
      appSecret: 'test_secret_123',
    })
    const links = client.buildCheckoutLinks({
      offerId: 'pro_monthly',
      revision: 'r2',
      topUpAmountYuan: 199.8,
      returnUrl: 'https://xuzhang.agentrouter.top/projects/prj_1',
    })

    expect(links.topUpUrl).toBeTruthy()
    const topUp = new URL(links.topUpUrl!)
    expect(topUp.origin).toBe('https://api.agentrouter.top')
    expect(topUp.pathname).toBe('/plans')
    expect(topUp.searchParams.get('term')).toBe('usage')
    expect(topUp.searchParams.get('appId')).toBe('xuzhang')
    expect(topUp.searchParams.get('amount')).toBe('199')
    expect(topUp.searchParams.get('return_url')).toBe('https://xuzhang.agentrouter.top/projects/prj_1')

    const checkout = new URL(links.checkoutUrl)
    expect(checkout.pathname).toBe('/plans')
    expect(checkout.searchParams.get('offerId')).toBe('pro_monthly')
    expect(checkout.searchParams.get('revision')).toBe('r2')
    expect(sanitizeExternalCheckoutUrl('javascript:alert(1)')).toBe('')
    expect(sanitizeExternalCheckoutUrl('https://api.agentrouter.top/plans?term=usage')).toBe('https://api.agentrouter.top/plans?term=usage')
  })

  it('2. Plans modal renders safe Store checkout & top-up CTAs in platform_shared prod mode (zero 402 dead-end) and rejects unsafe URLs', () => {
    const env = createEnv()
    const host = new MiniEl('div')
    env.body.appendChild(host)

    const hydrated = hydrateEntitlementConfigFromApi({
      billing: {
        billingAuthorityMode: 'platform_shared',
        topupConfig: { epayEnabled: false, allowDevSelfTopup: false },
        storeCheckout: {
          checkoutUrl: 'https://api.agentrouter.top/plans?appId=xuzhang&return_url=https%3A%2F%2Fxuzhang.agentrouter.top',
          topUpUrl: 'https://api.agentrouter.top/plans?term=usage&appId=xuzhang',
        },
        usage: { used: 6000, limit: 6000, sharedBalanceCny: '0.00' },
        currentTierId: 'basic',
        monthlyPlans: [
          { id: 'basic', offerId: 'basic', label: '基础版', monthlyPrice: 99 },
          { id: 'pro', offerId: 'pro', label: '专业协同版', monthlyPrice: 299, entitlements: { collaborationModes: ['direct', 'swarm'] } },
        ],
      },
    })

    expect(hydrated.billingAuthorityMode).toBe('platform_shared')
    expect(hydrated.localPaymentAvailable).toBe(false)
    expect(hydrated.storeCheckout?.topUpUrl).toContain('/plans?term=usage')

    const ctrl = createPlansViewController({ initialConfig: hydrated, doc: env.doc, win: env.win, storage: env.storage })
    ctrl.render(host)

    const checkoutCta = host.findByTestId('v5x-store-checkout-cta')!
    const topUpCta = host.findByTestId('v5x-store-topup-cta')!
    const proTierLink = host.findByTestId('v5x-store-tier-cta-pro')!
    expect(checkoutCta.tagName).toBe('A')
    expect(checkoutCta.rel).toBe('noopener noreferrer')
    expect(checkoutCta.target).toBe('_blank')
    expect(checkoutCta.href).toContain('https://api.agentrouter.top/plans?appId=xuzhang')
    expect(topUpCta.href).toBe('https://api.agentrouter.top/plans?term=usage&appId=xuzhang')
    expect(proTierLink.tagName).toBe('A')
    expect(proTierLink.href).toContain('offerId=pro')

    // Malicious javascript: storeCheckout URL is stripped cleanly
    const xssCfg = hydrateEntitlementConfigFromApi({
      billing: {
        billingAuthorityMode: 'platform_shared',
        storeCheckout: { checkoutUrl: 'javascript:alert(1)', topUpUrl: 'data:text/html,boom' },
      },
    })
    expect(xssCfg.storeCheckout).toBeNull()
  })

  it('3. Stream Quota Notice blocks ¥0.00 fake resume, renders Store top-up CTA, and opens plans on 查看套餐', async () => {
    const env = createEnv()

    const zeroStatus = deriveQuotaGuardStatus(
      {
        autoBalanceFallback: false,
        usage: { used: 6000, limit: 6000, sharedBalanceCny: '0.00' },
        storeCheckout: { topUpUrl: 'https://api.agentrouter.top/plans?term=usage&appId=xuzhang' },
      },
      { blocked: true, quotaStatus: 'blocked_insufficient_credits' },
    )
    expect(zeroStatus.hasSharedBalance).toBe(false)
    expect(zeroStatus.storeTopUpUrl).toContain('/plans?term=usage')

    const notice = buildStreamQuotaNotice({
      doc: env.doc, win: env.win, storageOverride: env.storage, quotaStatus: zeroStatus,
    })

    // ¥0.00 users never see fake "使用余额续接"
    expect(notice.textContent).not.toContain('使用余额续接')
    expect(notice.textContent).toContain('前往充值')
    expect((notice.querySelector('.v6-stream-quota-link') as MiniEl | null)?.href).toContain('/plans?term=usage')
    expect(env.dispatched.some((e) => e.type === 'xuzhang:quota-resume')).toBe(false)

    // Clicking 查看套餐 dispatches xuzhang:open-plans cleanly
    const plansBtn = (notice.childNodes[1] as MiniEl).childNodes[1] as MiniEl
    plansBtn.click()
    expect(env.dispatched.some((e) => e.type === 'xuzhang:open-plans')).toBe(true)
  })

  it('4. Hydrates top-level sharedBalanceCny/usedQuota, preserves usage.sharedBalanceCny across null credits, and reads entitlements.storeCheckout', () => {
    const nullSafe = hydrateEntitlementConfigFromApi({
      billing: {
        usage: { used: 120, limit: 6000, sharedBalanceCny: '42.50' },
        activeAccount: { balanceCredits: null },
        balanceCredits: null,
      },
      entitlements: {
        values: {},
        storeCheckout: {
          checkoutUrl: 'https://api.agentrouter.top/plans?appId=xuzhang',
          topUpUrl: 'https://api.agentrouter.top/plans?term=usage&appId=xuzhang',
        },
      },
    })
    expect(nullSafe.usage.sharedBalanceCny).toBe('42.50')
    expect(nullSafe.storeCheckout?.checkoutUrl).toContain('appId=xuzhang')
    expect(nullSafe.storeCheckout?.topUpUrl).toContain('term=usage')

    const topLevel = hydrateEntitlementConfigFromApi({
      billing: {
        sharedBalanceCny: 88.5,
        usedQuota: 1234,
        currentTierId: 'basic',
      },
    })
    expect(topLevel.usage.sharedBalanceCny).toBe('88.50')
    expect(topLevel.usage.used).toBe(1234)
  })

  it('5. Enforces <420L modularity, zero innerHTML/backdrop-filter/window.confirm, and clean esbuild bundle', async () => {
    const files = [
      path.join(SERVER_DIR, 'domains/billing/platform-store-client.ts'),
      path.join(WEB_DIR, 'features/v5-extras/plans-store-checkout.js'),
      path.join(WEB_DIR, 'features/v5-extras/plans-tier-cards.js'),
      path.join(WEB_DIR, 'features/v5-extras/plans-modal-sections.js'),
      path.join(WEB_DIR, 'features/v5-extras/plans-view.js'),
      path.join(WEB_DIR, 'features/v5-extras/quota-status.js'),
      path.join(WEB_DIR, 'features/v5-stream/s2d-quota-notice.js'),
    ]
    for (const f of files) {
      const src = await readFile(f, 'utf8')
      const lines = src.trimEnd().split('\n').length
      expect(lines, `${path.basename(f)} has ${lines} lines`).toBeLessThan(420)
      if (f.endsWith('.js')) {
        expect(src).not.toMatch(/\.innerHTML\s*=|outerHTML|insertAdjacentHTML|backdrop-filter|\bwindow\.confirm\s*\(/i)
      }
    }
    const bundle = await build({
      entryPoints: [path.join(WEB_DIR, 'features/v5-extras/plans-view.js')],
      bundle: true, format: 'esm', platform: 'browser', target: ['es2022'], write: false,
    })
    expect(bundle.outputFiles[0]!.contents.byteLength).toBeGreaterThan(500)
  })
})
