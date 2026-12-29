import { afterEach, describe, expect, it, vi } from 'vitest'

// @ts-expect-error Untyped browser ESM module tested in Node
import { hydrateEntitlementConfigFromApi } from '../web/features/v5-extras/plans-tier-cards.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createPlansViewController } from '../web/features/v5-extras/plans-view.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createQuotaGuardController, deriveQuotaGuardStatus } from '../web/features/v5-extras/quota-guard.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { resolveAccountQuotaSnapshot } from '../web/features/v5-shell/account-popover.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { renderBillingSettingsPanel } from '../web/features/v5-shell/settings-center-panels.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { resolveRailQuotaU1Snapshot } from '../web/features/v5-shell/space-filter.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { renderStoreCheckoutCard } from '../web/modules/billing-modal/store-checkout-card.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { renderWalletMetricsAndPools } from '../web/modules/billing-modal/wallet-summary-sections.js'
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
  append(...items: Array<MiniNode | string>) { for (const x of items) this.appendChild(typeof x === 'string' ? Object.assign(new MiniNode('#text'), { textContent: x }) : x) }
  appendChild(c: MiniNode) { c.parentNode = this; this.childNodes.push(c); return c }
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

function makeDoc() {
  const body = new MiniNode('BODY')
  return {
    body,
    createElement: (t: string) => new MiniNode(t),
    createElementNS: (_ns: string, t: string) => new MiniNode(t),
    createTextNode: (t: string) => { const n = new MiniNode('#text'); n.textContent = t; return n },
    getElementById: (id: string) => body.querySelector(`#${id}`),
    querySelector: (s: string) => body.querySelector(s),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }
}

const LIVE_PASS_ONLY_BILLING = {
  billingAuthorityMode: 'platform_shared',
  allowWalletDraw: false,
  monthlyPassOnly: true,
  topupConfig: { epayEnabled: false, allowDevSelfTopup: false, allowWalletDraw: false },
  storeCheckout: { checkoutUrl: 'https://api.agentrouter.top/plans?appId=xuzhang', topUpUrl: null },
  billingSnapshot: {
    authorityMode: 'platform_shared',
    pointsPerYuan: 100,
    wallet: { localBalancePoints: 0, platformBalancePoints: 0, effectiveTotalBalancePoints: 0, heldPoints: 0, autoPlatformOverflow: false, allowWalletDraw: false },
    pools: [
      { poolId: 'welcome-trial', planId: 'welcome-trial', planLabel: '免费体验额度', scope: 'app_scoped', planKind: 'trial_welcome', resetPolicy: 'never', unit: 'points', totalAmount: 400, usedAmount: 120, remainingAmount: 280, priority: 10 },
    ],
  },
  monthlyPlans: [
    { id: 'month-1', offerId: 'month-1', label: '启航月卡', priceCny: 199, scope: 'universal' },
    { id: 'month-2', offerId: 'month-2', label: '巡航月卡', priceCny: 399, scope: 'universal', highlight: true },
    { id: 'month-3', offerId: 'month-3', label: '加速月卡', priceCny: 599, scope: 'universal' },
    { id: 'month-4', offerId: 'month-4', label: '跃迁月卡', priceCny: 1199, scope: 'universal' },
  ],
}

const origBilling = state.billing
const origDef = state.definition
const origQuota = state.v5QuotaStatus
afterEach(() => { state.billing = origBilling; state.definition = origDef; state.v5QuotaStatus = origQuota })

describe('#1633 / #1636 Monthly-Pass + Free-Trial Only UI (allowWalletDraw: false)', () => {
  it('1. plans modal hides ALL pay-as-you-go top-up buttons/toggles, renders trial_welcome + 4 live Store passes, and shows pass-only exhausted guidance', () => {
    const doc = makeDoc()
    const win = { addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn() }
    const storage = { getItem: () => null, setItem: () => {} }

    const cfg = hydrateEntitlementConfigFromApi({ billing: LIVE_PASS_ONLY_BILLING, storage })
    expect(cfg.monthlyPassOnly).toBe(true)
    expect(cfg.allowWalletDraw).toBe(false)
    expect(cfg.autoBalanceFallback).toBe(false)
    expect(cfg.tiers).toHaveLength(4)

    const host = new MiniNode('DIV')
    const plans = createPlansViewController({ initialConfig: cfg, doc, win, storage })
    plans.render(host)

    expect(host.querySelector('[data-testid="v5x-store-topup-cta"]')).toBeNull()
    expect(host.querySelector('[data-testid="v5x-ribbon-store-topup"]')).toBeNull()
    expect(host.querySelector('#v5x-btn-toggle-fallback')).toBeNull()
    expect(host.querySelector('#v5x-qr-shared-balance')).toBeNull()
    expect(host.querySelector('#v5x-qr-pass-only-badge')).toBeTruthy()
    expect(host.querySelector('[data-testid="v5x-store-checkout-cta"]')).toBeTruthy()
    expect(host.querySelectorAll('.v5x-tier-card')).toHaveLength(4)
    expect(host.textContent).toContain('免费体验额度')
    expect(host.textContent).toContain('绝不扣除按量钱包')
    expect(host.textContent).not.toContain('前往充值')
    expect(host.textContent).not.toContain('补充算力额度')
    expect(host.textContent).not.toContain('充值 / 管理')

    // Exhausted trial/pass state shows calm pass-only guidance & Store monthly pass CTA
    const exhaustedCfg = hydrateEntitlementConfigFromApi({
      billing: {
        ...LIVE_PASS_ONLY_BILLING,
        billingSnapshot: {
          ...LIVE_PASS_ONLY_BILLING.billingSnapshot,
          pools: [{ ...LIVE_PASS_ONLY_BILLING.billingSnapshot.pools[0], usedAmount: 400, remainingAmount: 0 }],
        },
      },
      storage,
    })
    plans.setConfig(exhaustedCfg)
    plans.render(host)
    expect(host.textContent).toContain('体验额度或今日月卡额度已用完，开通或升级月卡继续使用 · 绝不扣除按量钱包')
    expect(host.querySelector('[data-testid="v5x-alert-store-pass"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="v5x-alert-store-topup"]')).toBeNull()
    plans.destroy()
  })

  it('2. quota-guard blocks wallet draw even with positive sharedBalanceCny and renders pass-only CTAs across all 3 hosts', () => {
    const doc = makeDoc()
    const win = { addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn() }
    const derived = deriveQuotaGuardStatus(
      {
        monthlyPassOnly: true,
        allowWalletDraw: false,
        autoBalanceFallback: true,
        usage: { used: 400, limit: 400, sharedBalanceCny: '248.60' },
        storeCheckout: { checkoutUrl: 'https://api.agentrouter.top/plans?appId=xuzhang', topUpUrl: 'https://api.agentrouter.top/topup' },
      },
      null,
    )
    expect(derived.monthlyPassOnly).toBe(true)
    expect(derived.hasSharedBalance).toBe(false)
    expect(derived.autoBalanceFallback).toBe(false)
    expect(derived.storeTopUpUrl).toBe('')
    expect(derived.state).toBe('exhausted')

    const wHost = new MiniNode('DIV')
    const pHost = new MiniNode('DIV')
    const rHost = new MiniNode('DIV')
    const guard = createQuotaGuardController({ whisperHostEl: wHost, pauseRowHostEl: pHost, resumeSlotHostEl: rHost, doc, win })
    guard.setStatus(derived)

    for (const hEl of [wHost, pHost, rHost]) {
      expect(hEl.textContent).toContain('绝不扣除按量钱包')
      expect(hEl.textContent).toContain('开通或升级月卡')
      expect(hEl.textContent).not.toContain('余额续接')
      expect(hEl.textContent).not.toContain('前往充值')
    }
  })

  it('3. rail U1, account popover, and settings center display 免费体验额度 / 月卡日池 cleanly without wallet balance or 充值 buttons', () => {
    state.definition = { billing: { enabled: true }, pricingPolicy: { enabled: true } }
    state.billing = LIVE_PASS_ONLY_BILLING
    state.v5QuotaStatus = null

    const railTrial = resolveRailQuotaU1Snapshot()
    expect(railTrial.label).toBe('免费体验额度')
    expect(railTrial.valText).toBe('剩 70%')
    expect(railTrial.valText).not.toContain('¥')

    const acctTrial = resolveAccountQuotaSnapshot()
    expect(acctTrial.monthlyPassOnly).toBe(true)
    expect(acctTrial.headlineLeft).toContain('免费体验剩余 280 / 400')
    expect(acctTrial.footText).toContain('绝不扣除按量钱包')

    const doc = makeDoc()
    const panel = new MiniNode('DIV')
    renderBillingSettingsPanel(panel, { doc, onOpenBillingModal: vi.fn(), onClose: vi.fn() })
    expect(panel.querySelector('#v5-sc-btn-open-wallet')).toBeNull()
    expect(panel.textContent).toContain('绝不扣除按量钱包')
    expect(panel.textContent).not.toContain('查看完整账单与充值')

    // Daily monthly-pass pool rendering
    state.billing = {
      ...LIVE_PASS_ONLY_BILLING,
      billingSnapshot: {
        ...LIVE_PASS_ONLY_BILLING.billingSnapshot,
        pools: [
          { poolId: 'pass-1', planId: 'month-1', planLabel: '启航月卡', scope: 'universal', planKind: 'daily_pass_compat', resetPolicy: 'daily', unit: 'points', totalAmount: 1000, usedAmount: 250, remainingAmount: 750, priority: 30 },
        ],
      },
    }
    const acctPass = resolveAccountQuotaSnapshot()
    expect(acctPass.headlineLeft).toContain('月卡日池剩余 750 / 1,000')
    expect(resolveRailQuotaU1Snapshot().label).toBe('月卡额度')
  })

  it('4. legacy billing-modal hides store top-up CTA & pay-as-you-go tiles when allowWalletDraw === false, while preserving normal pay-as-you-go UI when allowWalletDraw !== false', () => {
    const origDoc = (globalThis as Record<string, unknown>).document
    const doc = makeDoc()
    ;(globalThis as Record<string, unknown>).document = doc
    try {
      const passHost = new MiniNode('DIV')
      renderStoreCheckoutCard(passHost, {
        billing: { ...LIVE_PASS_ONLY_BILLING, storeCheckout: { checkoutUrl: 'https://api.agentrouter.top/plans', topUpUrl: 'https://api.agentrouter.top/topup' } },
        activeAccount: null,
      })
      expect(passHost.querySelector('.billing-store-checkout-link')).toBeTruthy()
      expect(passHost.querySelector('.billing-store-topup-link')).toBeNull()
      expect(passHost.textContent).toContain('绝不扣除按量钱包')

      const metricsHost = new MiniNode('DIV')
      renderWalletMetricsAndPools(metricsHost, { billing: LIVE_PASS_ONLY_BILLING, wallet: { balanceCredits: 0, heldCredits: 0 }, isOrg: false, zeroCost: false, cpy: 100 })
      expect(metricsHost.textContent).toContain('月卡专享')
      expect(metricsHost.textContent).not.toContain('按量计费单价')

      // Normal pay-as-you-go UI (allowWalletDraw !== false) remains 100% untouched
      const normalHost = new MiniNode('DIV')
      renderStoreCheckoutCard(normalHost, {
        billing: { billingAuthorityMode: 'platform_shared', allowWalletDraw: true, storeCheckout: { checkoutUrl: 'https://api.agentrouter.top/plans', topUpUrl: 'https://api.agentrouter.top/topup' } },
        activeAccount: null,
      })
      expect(normalHost.querySelector('.billing-store-topup-link')).toBeTruthy()
    } finally {
      ;(globalThis as Record<string, unknown>).document = origDoc
    }
  })
})
