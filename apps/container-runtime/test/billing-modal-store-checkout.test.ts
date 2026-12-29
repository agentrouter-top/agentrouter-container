import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
// @ts-expect-error Untyped browser ESM module tested in Node
import { buildPlanStoreCheckoutUrl, renderUnifiedBillingModal, sanitizeExternalHttpUrl } from '../web/modules/billing-modal.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const MODULES_DIR = path.resolve(__dirname, '..', 'web', 'modules')

class MiniText {
  nodeType = 3
  textContent: string
  constructor(text: string) { this.textContent = String(text) }
}

class MiniEl {
  nodeType = 1
  tagName: string
  id = ''
  type = ''
  value = ''
  href = ''
  target = ''
  rel = ''
  title = ''
  disabled = false
  required = false
  selected = false
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  childNodes: Array<MiniEl | MiniText> = []
  private classes = new Set<string>()
  private listeners = new Map<string, Array<(e: unknown) => void>>()
  classList = {
    add: (...t: string[]) => t.forEach((x) => x && this.classes.add(x)),
    remove: (...t: string[]) => t.forEach((x) => this.classes.delete(x)),
    toggle: (t: string, f?: boolean) => { const n = f ?? !this.classes.has(t); if (n) this.classes.add(t); else this.classes.delete(t); return n },
    contains: (t: string) => this.classes.has(t),
  }

  constructor(tag: string) { this.tagName = tag.toUpperCase() }
  get className(): string { return Array.from(this.classes).join(' ') }
  set className(v: string) { this.classes = new Set(String(v || '').split(/\s+/).filter(Boolean)) }
  get children(): MiniEl[] { return this.childNodes.filter((n): n is MiniEl => n.nodeType === 1) }
  get textContent(): string { return this.childNodes.map((c) => c.textContent).join('') }
  set textContent(v: string) { this.childNodes = v ? [new MiniText(String(v))] : [] }
  appendChild<T extends MiniEl | MiniText>(node: T): T { this.childNodes.push(node); return node }
  append(...nodes: Array<MiniEl | MiniText | string>) {
    for (const n of nodes) if (n) this.childNodes.push(typeof n === 'string' ? new MiniText(n) : n)
  }
  replaceChildren(...nodes: Array<MiniEl | MiniText | string>) { this.childNodes = []; this.append(...nodes) }
  setAttribute(name: string, val: string) {
    const k = name.toLowerCase(), s = String(val)
    this.attributes.set(k, s)
    if (k === 'id') this.id = s
    else if (k === 'class') this.className = s
    else if (k === 'href') this.href = s
    else if (k === 'target') this.target = s
    else if (k === 'rel') this.rel = s
    else if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] = s
  }
  getAttribute(name: string): string | null { return this.attributes.get(name.toLowerCase()) ?? null }
  addEventListener(type: string, fn: (e: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn])
  }
  click() { if (!this.disabled) for (const fn of this.listeners.get('click') ?? []) fn({ target: this, preventDefault() {} }) }
  walk(pred: (el: MiniEl) => boolean): MiniEl[] {
    const out: MiniEl[] = []
    const visit = (n: MiniEl) => { if (pred(n)) out.push(n); for (const c of n.children) visit(c) }
    visit(this)
    return out
  }
}

function installDom() {
  const prev = (globalThis as { document?: unknown }).document
  ;(globalThis as { document?: unknown }).document = { createElement: (tag: string) => new MiniEl(tag) }
  return () => { (globalThis as { document?: unknown }).document = prev }
}

const SAMPLE_PLANS = [
  { id: 'starter_monthly', label: '标准月卡', priceCredits: 9900, monthlyTokens: 500_000, summary: '轻量月度协作' },
  { id: 'pro_monthly', offerId: 'pro_univ', label: '专业月卡', priceCredits: 29900, monthlyTokens: 2_000_000, summary: '高频专家协作' },
]

function makeBilling(overrides: Record<string, unknown> = {}) {
  return {
    billingMode: 'payg',
    billingAuthorityMode: 'platform_shared',
    creditsPerYuan: 100,
    activeAccount: { id: 'acc_p1', type: 'personal', name: '个人账户', balanceCredits: 0 },
    accounts: [{ id: 'acc_p1', type: 'personal', name: '个人账户', balanceCredits: 0 }],
    activeWallet: { balanceCredits: 0, heldCredits: 0 },
    activeLedger: [],
    monthlyPlans: SAMPLE_PLANS,
    topupConfig: { epayEnabled: false, allowDevSimulatedPayment: false, allowDevSelfTopup: false },
    storeCheckout: {
      checkoutUrl: 'https://store.agentrouter.top/plans?appId=xuzhang&return_url=https%3A%2F%2Fapp.example.com',
      topUpUrl: 'https://store.agentrouter.top/plans?term=usage&appId=xuzhang',
    },
    ...overrides,
  }
}

describe('Unified Billing Modal — Store Checkout Dead-End Fix & Modular Split', () => {
  it('renders Official AgentRouter Billing Center CTAs and routes plan cards to Store checkout in platform_shared prod', () => {
    const restore = installDom()
    try {
      const tabsEl = new MiniEl('div'), bodyEl = new MiniEl('div'), onSubscribePlan = vi.fn()
      renderUnifiedBillingModal({ tabsEl, bodyEl, activeTab: 'wallet', billing: makeBilling(), onSubscribePlan })

      const storeCard = bodyEl.walk((e) => e.classList.contains('billing-store-checkout-card'))[0]
      expect(storeCard?.textContent).toContain('AgentRouter 官方账单中心')
      expect(storeCard?.dataset.billingAuthorityMode).toBe('platform_shared')

      const checkoutLink = bodyEl.walk((e) => e.tagName === 'A' && e.dataset.storeCta === 'checkout')[0]
      expect(checkoutLink?.textContent).toBe('前往升级 / 选购套餐')
      expect(checkoutLink?.getAttribute('href')).toBe('https://store.agentrouter.top/plans?appId=xuzhang&return_url=https%3A%2F%2Fapp.example.com')
      expect(checkoutLink?.getAttribute('target')).toBe('_blank')
      expect(checkoutLink?.getAttribute('rel')).toBe('noopener noreferrer')

      const topUpLink = bodyEl.walk((e) => e.tagName === 'A' && e.dataset.storeCta === 'topup')[0]
      expect(topUpLink?.textContent).toBe('前往充值余额')
      expect(topUpLink?.getAttribute('href')).toBe('https://store.agentrouter.top/plans?term=usage&appId=xuzhang')
      expect(topUpLink?.getAttribute('target')).toBe('_blank')
      expect(topUpLink?.getAttribute('rel')).toBe('noopener noreferrer')

      const planLinks = bodyEl.walk((e) => e.tagName === 'A' && e.dataset.storeCta === 'plan')
      expect(planLinks).toHaveLength(2)
      expect(planLinks[0]?.getAttribute('href')).toContain('offerId=starter_monthly')
      expect(planLinks[1]?.getAttribute('href')).toContain('offerId=pro_univ')
      expect(planLinks[1]?.getAttribute('href')).toContain('appId=xuzhang')
      expect(planLinks[1]?.getAttribute('target')).toBe('_blank')
      expect(planLinks[1]?.getAttribute('rel')).toBe('noopener noreferrer')
      expect(onSubscribePlan).not.toHaveBeenCalled()
    } finally {
      restore()
    }
  })

  it('strictly rejects javascript:/data:/relative/credentialed URLs and never emits unsafe <a> links', () => {
    for (const bad of [
      'javascript:alert(1)',
      '  JAVASCRIPT:void(0)  ',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      '/plans?appId=xuzhang',
      '//evil.example.com/plans',
      'https://user:pass@store.agentrouter.top/plans',
      'https://store.agentrouter.top/plans\nfoo',
    ]) {
      expect(sanitizeExternalHttpUrl(bad), `must reject ${bad}`).toBeNull()
    }
    expect(sanitizeExternalHttpUrl('https://store.agentrouter.top/plans?appId=x')).toBe('https://store.agentrouter.top/plans?appId=x')
    expect(buildPlanStoreCheckoutUrl('javascript:alert(1)', SAMPLE_PLANS[0])).toBeNull()

    const restore = installDom()
    try {
      const tabsEl = new MiniEl('div'), bodyEl = new MiniEl('div')
      renderUnifiedBillingModal({
        tabsEl,
        bodyEl,
        activeTab: 'wallet',
        billing: makeBilling({
          storeCheckout: { checkoutUrl: 'javascript:alert(document.cookie)', topUpUrl: 'data:text/html,<h1>xss</h1>' },
        }),
      })
      expect(bodyEl.walk((e) => e.tagName === 'A')).toHaveLength(0)
      expect(bodyEl.walk((e) => e.classList.contains('billing-store-checkout-unavailable'))).toHaveLength(1)
    } finally {
      restore()
    }
  })

  it('preserves standalone simulated/Epay flows, hybrid mixed balance routing, and non-admin org guard', () => {
    const restore = installDom()
    try {
      // 1. Standalone + dev simulated + Epay -> 100% local controls, zero Store Checkout card
      const tabs1 = new MiniEl('div'), body1 = new MiniEl('div'), onSubscribe = vi.fn()
      renderUnifiedBillingModal({
        tabsEl: tabs1,
        bodyEl: body1,
        activeTab: 'wallet',
        billing: makeBilling({
          billingAuthorityMode: 'standalone',
          activeAccount: { id: 'acc_s1', type: 'personal', name: '个人账户', balanceCredits: 50_000 },
          accounts: [{ id: 'acc_s1', type: 'personal', name: '个人账户', balanceCredits: 50_000 }],
          activeWallet: { balanceCredits: 50_000, heldCredits: 0 },
          topupConfig: { allowDevSimulatedPayment: true, epayEnabled: true },
          storeCheckout: undefined,
        }),
        onSubscribePlan: onSubscribe,
      })
      expect(body1.walk((e) => e.classList.contains('billing-store-checkout-card'))).toHaveLength(0)
      expect(body1.walk((e) => e.classList.contains('billing-preset-btn'))).toHaveLength(3)
      expect(body1.walk((e) => e.tagName === 'FORM')).toHaveLength(1)
      const localBtns = body1.walk((e) => e.tagName === 'BUTTON' && Boolean(e.dataset.planId))
      expect(localBtns).toHaveLength(2)
      localBtns[0]?.click()
      expect(onSubscribe).toHaveBeenCalledWith({ planId: 'starter_monthly', billingAccountId: 'acc_s1', simulated: true })

      // 2. Hybrid with Epay enabled + localBalance=12000: starter (9900) stays local button; pro (29900) routes to Store <a>
      const tabs2 = new MiniEl('div'), body2 = new MiniEl('div')
      renderUnifiedBillingModal({
        tabsEl: tabs2,
        bodyEl: body2,
        activeTab: 'wallet',
        billing: makeBilling({
          billingAuthorityMode: 'hybrid',
          activeAccount: { id: 'acc_h1', type: 'personal', name: '个人账户', balanceCredits: 12_000 },
          accounts: [{ id: 'acc_h1', type: 'personal', name: '个人账户', balanceCredits: 12_000 }],
          activeWallet: { balanceCredits: 12_000, heldCredits: 0 },
          billingSnapshot: { authorityMode: 'hybrid', wallet: { localBalancePoints: 12_000 }, pools: [] },
          topupConfig: { epayEnabled: true },
        }),
      })
      expect(body2.walk((e) => e.classList.contains('billing-store-checkout-card'))).toHaveLength(1)
      expect(body2.walk((e) => e.tagName === 'FORM')).toHaveLength(1)
      expect(body2.walk((e) => e.tagName === 'BUTTON' && e.dataset.planId === 'starter_monthly')).toHaveLength(1)
      expect(body2.walk((e) => e.tagName === 'A' && e.dataset.planId === 'pro_monthly')[0]?.getAttribute('href')).toContain('offerId=pro_univ')

      // 3. Regular org member (canManageActive=false) sees no topup/Store CTAs and disabled plan buttons
      const tabs3 = new MiniEl('div'), body3 = new MiniEl('div')
      renderUnifiedBillingModal({
        tabsEl: tabs3,
        bodyEl: body3,
        activeTab: 'wallet',
        billing: makeBilling({
          activeAccount: { id: 'org_1', type: 'organization', name: '某集团', role: 'member', balanceCredits: 0 },
          accounts: [{ id: 'org_1', type: 'organization', name: '某集团', role: 'member', balanceCredits: 0 }],
        }),
      })
      expect(body3.walk((e) => e.classList.contains('billing-store-checkout-card'))).toHaveLength(0)
      const memberBtns = body3.walk((e) => e.tagName === 'BUTTON' && Boolean(e.dataset.planId))
      expect(memberBtns).toHaveLength(2)
      expect(memberBtns.every((b) => b.disabled && b.textContent === '仅企业管理员可开通')).toBe(true)
    } finally {
      restore()
    }
  })

  it('keeps billing-modal.js facade <220L, all submodules <380L, 0 circular imports, and 0 unsafe DOM sinks', async () => {
    const facadePath = path.join(MODULES_DIR, 'billing-modal.js')
    const subDir = path.join(MODULES_DIR, 'billing-modal')
    const subFiles = (await readdir(subDir)).filter((f) => f.endsWith('.js')).map((f) => path.join(subDir, f))
    const allFiles = [facadePath, ...subFiles]

    expect((await readFile(facadePath, 'utf8')).split('\n').length).toBeLessThan(220)

    const graph = new Map<string, string[]>()
    for (const filePath of allFiles) {
      const src = await readFile(filePath, 'utf8')
      expect(src.split('\n').length, `${path.basename(filePath)} must be <380L`).toBeLessThan(380)
      expect(
        /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write|backdrop-filter|window\.confirm/i.test(src),
        `${path.basename(filePath)} must not use unsafe DOM sinks or backdrop-filter`,
      ).toBe(false)
      const deps: string[] = []
      for (const m of src.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
        const resolved = path.resolve(path.dirname(filePath), m[1]!)
        if (allFiles.includes(resolved)) deps.push(resolved)
      }
      graph.set(filePath, deps)
    }

    const visiting = new Set<string>(), visited = new Set<string>()
    const hasCycle = (node: string): boolean => {
      if (visiting.has(node)) return true
      if (visited.has(node)) return false
      visiting.add(node)
      for (const next of graph.get(node) ?? []) if (hasCycle(next)) return true
      visiting.delete(node)
      visited.add(node)
      return false
    }
    for (const f of allFiles) expect(hasCycle(f), `Cycle at ${path.basename(f)}`).toBe(false)
  })
})
