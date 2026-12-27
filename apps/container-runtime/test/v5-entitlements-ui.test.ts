import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { readResolvedWebCss, WEB_DIR } from './helpers/read-web-css.ts'
import {
  createPlansViewController,
  createSwarmGateController,
  deriveEntitlementMatrixRows,
  hydrateEntitlementConfigFromApi,
  normalizeBillingSnapshotFromApi,
  // @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-extras/index.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { renderUnifiedBillingModal } from '../web/modules/billing-modal.js'

class MiniTextNode {
  nodeType = 3
  textContent: string
  parentNode: MiniElement | null = null
  constructor(text: string) { this.textContent = String(text) }
}

class MiniClassList {
  private set = new Set<string>()
  syncFromString(str: string) { this.set = new Set(String(str || '').split(/\s+/).filter(Boolean)) }
  add(...t: string[]) { for (const x of t) if (x) this.set.add(x) }
  remove(...t: string[]) { for (const x of t) this.set.delete(x) }
  toggle(t: string, f?: boolean) { const n = f !== undefined ? Boolean(f) : !this.set.has(t); if (n) this.set.add(t); else this.set.delete(t); return n }
  contains(t: string) { return this.set.has(t) }
  toString() { return Array.from(this.set).join(' ') }
}

class MiniElement {
  nodeType = 1
  tagName: string
  id = ''
  type = ''
  value = ''
  title = ''
  disabled = false
  checked = false
  scrollTop = 0
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  childNodes: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  classList = new MiniClassList()
  private listeners = new Map<string, Array<(e: unknown) => void>>()

  constructor(tagName = 'DIV') { this.tagName = tagName.toUpperCase() }
  get className(): string { return this.classList.toString() }
  set className(v: string) { this.classList.syncFromString(v) }
  get children(): MiniElement[] { return this.childNodes.filter((n): n is MiniElement => n.nodeType === 1) }
  get firstChild(): MiniElement | MiniTextNode | null { return this.childNodes[0] ?? null }
  get textContent(): string { return this.childNodes.map((c) => c.textContent).join('') }
  set textContent(v: string) {
    this.childNodes = []
    if (v !== undefined && v !== null && String(v).length > 0) {
      const t = new MiniTextNode(String(v))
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
  append(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (const n of nodes) {
      if (typeof n === 'string') this.appendChild(new MiniTextNode(n))
      else if (n) this.appendChild(n)
    }
  }
  removeChild<T extends MiniElement | MiniTextNode>(node: T): T {
    const idx = this.childNodes.indexOf(node)
    if (idx >= 0) { this.childNodes.splice(idx, 1); node.parentNode = null }
    return node
  }
  remove() { this.parentNode?.removeChild(this) }
  replaceChildren(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (const c of this.childNodes) c.parentNode = null
    this.childNodes = []
    this.append(...nodes)
  }
  setAttribute(name: string, val: string) {
    const k = name.toLowerCase()
    const s = String(val)
    this.attributes.set(k, s)
    if (k === 'id') this.id = s
    else if (k === 'class') this.className = s
    else if (k === 'type') this.type = s
    else if (k.startsWith('data-')) {
      this.dataset[k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())] = s
    }
  }
  getAttribute(name: string): string | null {
    const k = name.toLowerCase()
    if (k === 'id') return this.id || null
    if (k === 'class') return this.className || null
    if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
      if (this.dataset[camel] !== undefined) return this.dataset[camel]
    }
    return this.attributes.has(k) ? this.attributes.get(k)! : null
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    const list = this.listeners.get(type)
    if (list) this.listeners.set(type, list.filter((x) => x !== fn))
  }
  dispatchEvent(evt: Record<string, unknown>) {
    const list = [...(this.listeners.get(String(evt.type || '')) ?? [])]
    for (const fn of list) fn({ target: this, currentTarget: this, preventDefault: () => {}, stopPropagation: () => {}, ...evt })
    return true
  }
  click() { if (!this.disabled) this.dispatchEvent({ type: 'click', target: this }) }
  matchesSimple(sel: string): boolean {
    const parts = sel.trim().match(/(#[\w-]+|\.[\w-]+|\[[^\]]+\]|[a-zA-Z0-9_-]+)/g) || []
    if (parts.length === 0) return false
    for (const p of parts) {
      if (p.startsWith('#')) { if (this.id !== p.slice(1)) return false }
      else if (p.startsWith('.')) { if (!this.classList.contains(p.slice(1))) return false }
      else if (p.startsWith('[')) {
        const m = p.match(/^\[([\w-]+)(?:=["']?([^"'\]]*)["']?)?\]$/)
        if (!m) return false
        const actual = this.getAttribute(m[1]!)
        if (actual === null) return false
        if (m[2] !== undefined && actual !== m[2]) return false
      } else if (this.tagName !== p.toUpperCase()) return false
    }
    return true
  }
  querySelectorAll(selector: string): MiniElement[] {
    const chain = selector.trim().split(/\s+/).filter(Boolean)
    const out: MiniElement[] = []
    const walk = (node: MiniElement, ancestors: MiniElement[]) => {
      for (const child of node.children) {
        if (child.matchesSimple(chain[chain.length - 1]!)) {
          if (chain.length === 1) out.push(child)
          else {
            let idx = chain.length - 2
            for (let a = ancestors.length - 1; a >= 0 && idx >= 0; a -= 1) {
              if (ancestors[a]!.matchesSimple(chain[idx]!)) idx -= 1
            }
            if (idx < 0) out.push(child)
          }
        }
        walk(child, [...ancestors, child])
      }
    }
    walk(this, [this])
    return out
  }
  querySelector(selector: string): MiniElement | null { return this.querySelectorAll(selector)[0] ?? null }
}

function createMiniEnv() {
  const body = new MiniElement('BODY')
  const dispatched: Array<{ type: string; detail: unknown }> = []
  const doc = {
    body,
    documentElement: new MiniElement('HTML'),
    defaultView: null as unknown,
    createElement: (tag: string) => new MiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (text: string) => new MiniTextNode(text),
    getElementById: (id: string) => body.querySelector(`#${id}`),
    querySelector: (sel: string) => body.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  const win = {
    dispatchEvent: (evt: { type: string; detail?: unknown }) => {
      dispatched.push({ type: evt.type, detail: evt.detail })
      return true
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  doc.defaultView = win
  return { doc, win, body, dispatched }
}

function makeHybridTrialBillingPayload() {
  return {
    creditsPerYuan: 100,
    billingMode: 'payg',
    billingAuthorityMode: 'hybrid',
    activeAccount: { id: 'bac_p_1', type: 'personal', name: '个人账户', balanceCredits: 3200, heldCredits: 0 },
    accounts: [{ id: 'bac_p_1', type: 'personal', name: '个人账户', balanceCredits: 3200, heldCredits: 0 }],
    activeWallet: { subject: 'usr_trial', balanceCredits: 3200, heldCredits: 0 },
    activeLedger: [],
    laneQuota: {
      enabled: true,
      totalBalanceCredits: 3200,
      targetReserveCredits: 1000,
      protectedFloorCredits: 1000,
      workerSpendableCredits: 2200,
      workerQuotaState: 'available',
      activeWorkerLeases: 0,
      activeLeasedCredits: 0,
      passReserveTargetTokens: 0,
      workerArrearsCredits: 0,
      policyMeta: {
        source: 'active_plan_snapshot',
        reserveMode: 'fixed',
        protectedLanes: ['frontdesk'],
        gatedLanes: ['worker', 'meeting_asr'],
        messages: {},
      },
    },
    billingSnapshot: {
      schemaVersion: '2.0',
      authorityMode: 'hybrid',
      appId: 'bid-delivery-v1',
      subject: 'usr_trial',
      storeAccountId: 'acc_usr_trial',
      billingAccountId: 'bac_p_1',
      payerType: 'personal',
      currency: 'CNY',
      pointsPerYuan: 100,
      wallet: {
        localBalancePoints: 1200,
        platformBalancePoints: 2000,
        effectiveTotalBalancePoints: 3200,
        heldPoints: 0,
        autoPlatformOverflow: true,
      },
      pools: [
        {
          poolId: 'pool_trial_1',
          sourceAuthority: 'local',
          scope: 'app_scoped',
          planKind: 'trial_welcome',
          planId: 'trial_welcome',
          planLabel: '新人体验版',
          priority: 100,
          unit: 'points',
          totalAmount: 2000,
          usedAmount: 800,
          remainingAmount: 1200,
          resetPolicy: 'never',
          expiresAt: '2027-01-10T00:00:00.000Z',
          softSpillOnLimit: true,
          workerPoolCapAmount: 1400,
          workerPoolUsedAmount: 800,
          workerFrozenReason: null,
        },
        {
          poolId: 'pool_pack_1',
          sourceAuthority: 'local',
          scope: 'app_scoped',
          planKind: 'project_pack',
          planId: 'pack_bid_1',
          planLabel: '重点标书加量包',
          priority: 200,
          unit: 'points',
          totalAmount: 5000,
          usedAmount: 1000,
          remainingAmount: 4000,
          resetPolicy: 'never',
          expiresAt: '2027-03-31T00:00:00.000Z',
          softSpillOnLimit: true,
          workerPoolCapAmount: null,
          workerPoolUsedAmount: 0,
          workerFrozenReason: null,
        },
        {
          poolId: 'pool_daily_compat_1',
          sourceAuthority: 'platform_store',
          scope: 'platform_universal',
          planKind: 'daily_pass_compat',
          planId: 'daily_cruise',
          planLabel: '通用巡航日卡',
          priority: 300,
          unit: 'points',
          totalAmount: 3000,
          usedAmount: 500,
          remainingAmount: 2500,
          resetPolicy: 'daily_soft_spill',
          expiresAt: '2027-01-25T00:00:00.000Z',
          softSpillOnLimit: true,
          workerPoolCapAmount: null,
          workerPoolUsedAmount: 0,
          workerFrozenReason: null,
        },
      ],
      activePlan: {
        subscriptionId: 'sub_trial_1',
        planId: 'trial_welcome',
        planLabel: '新人体验版',
        scope: 'app_scoped',
        planKind: 'trial_welcome',
        periodStart: '2026-12-27T00:00:00.000Z',
        periodEnd: '2027-01-10T00:00:00.000Z',
      },
      entitlements: {
        planId: 'trial_welcome',
        planName: '新人体验版',
        isOperator: false,
        values: {
          collaborationModes: ['teamwork'],
          maxActiveProjects: 2,
          liveTeamBoard: false,
          meetingCaptureEnabled: true,
          meetingCaptureMaxMinutes: 15,
          wechatChannelsLimit: 1,
          peerAgentContactsLimit: 2,
        },
        upgradeTargets: {
          collaborationModes: {
            planId: 'pro',
            planName: '专业协同版 · Pro',
            byValue: { swarm: { planId: 'pro', planName: '专业协同版 · Pro' } },
          },
          liveTeamBoard: { planId: 'pro', planName: '专业协同版 · Pro' },
          maxActiveProjects: { planId: 'basic', planName: '基础版' },
        },
      },
      syncMeta: { degraded: false, authoritativeSource: 'hybrid_merged' },
    },
    projectUsage: [],
  }
}

describe('V5 880x640 Δ0px BillingSnapshot & 7-Capability Entitlements Matrix UI', () => {
  it('1. Hydrates normalized BillingSnapshot v2.0 (Trial / Project Pack / Universal Daily Soft-Spill / Hybrid Wallet) & renders all 7 capabilities with calm inline upgrade guidance and zero XSS', () => {
    const env = createMiniEnv()
    const host = env.doc.createElement('div')
    env.body.appendChild(host)

    const payload = makeHybridTrialBillingPayload()
    const hydrated = hydrateEntitlementConfigFromApi({ billing: payload })
    expect(hydrated.billingSnapshot?.authorityMode).toBe('hybrid')
    expect(hydrated.billingSnapshot?.pools).toHaveLength(3)
    expect(hydrated.usage.sharedBalanceCny).toBe('32.00')

    const rows = deriveEntitlementMatrixRows(hydrated.billingSnapshot)
    expect(rows).toHaveLength(7)
    expect(rows.find((r: { key: string }) => r.key === 'collaborationModes')).toMatchObject({
      status: 'limited',
      statusText: '标准已开',
    })
    expect(rows.find((r: { key: string }) => r.key === 'liveTeamBoard')).toMatchObject({
      status: 'locked',
      statusText: '升级解锁',
    })

    const plans = createPlansViewController({
      initialConfig: hydrated,
      doc: env.doc,
      win: env.win,
      fetchImpl: vi.fn(),
    })
    plans.render(host)

    // Fixed-geometry 880x640 outer container intact
    const modal = host.querySelector('#v5x-plans-sheet')!
    expect(modal.dataset.fixedGeometry).toBe('880x640')

    // PR #94 Dual-Pool card + BillingSnapshot 4-tier pool card + 7-capability matrix all rendered inside `.v5x-bm-body`
    expect(host.querySelector('#v5x-dual-pool-card')).not.toBeNull()
    expect(host.querySelector('#v5x-dual-pool-breakdown')?.textContent).toContain('专才推进可用 ¥22.00')
    expect(host.querySelector('#v5x-dual-pool-breakdown')?.textContent).toContain('主顾问常驻保护 ¥10.00')

    const poolsCard = host.querySelector('#v5x-snapshot-pools-card')!
    expect(poolsCard).not.toBeNull()
    expect(poolsCard.dataset.authorityMode).toBe('hybrid')
    expect(poolsCard.textContent).toContain('应用方案 + 平台余额协同')
    expect(poolsCard.textContent).toContain('真实总余额 ¥32.00')
    expect(poolsCard.textContent).toContain('应用余额 ¥12.00')
    expect(poolsCard.textContent).toContain('平台统一余额 ¥20.00')
    expect(poolsCard.textContent).toContain('专才体验剩 ¥6.00 · 主顾问常驻保护 ¥6.00')
    expect(poolsCard.textContent).toContain('单日满额自动顺延')
    expect(poolsCard.querySelectorAll('.v5x-sp-pool-row')).toHaveLength(3)

    const matrix = host.querySelector('#v5x-entitlements-matrix')!
    expect(matrix).not.toBeNull()
    expect(matrix.querySelectorAll('.v5x-ent-item')).toHaveLength(7)

    // Clicking upgrade link on locked `liveTeamBoard` reveals calm inline guidance & highlights target `pro` tier
    host.querySelector('[data-entitlement-upgrade-key="liveTeamBoard"]')?.click()
    const guidance = host.querySelector('#v5x-entitlement-guidance')!
    expect(guidance).not.toBeNull()
    expect(guidance.textContent).toContain('专业协同版 · Pro')
    expect(host.querySelector('[data-tier-id="pro"]')?.classList.contains('is-highlighted')).toBe(true)

    // Zero banned jargon or internal identifiers in user-facing modal copy
    const modalText = modal.textContent
    for (const banned of [
      '沙箱', '本单文件', '应用项目', '中控台', 'NewAPI', 'PGlite', 'JSONB',
      'reserve_only', 'trial_welcome', 'daily_pass_compat', 'ilinkBotFingerprint',
    ]) {
      expect(modalText, `Found banned jargon "${banned}" in modal text`).not.toContain(banned)
    }

    // XSS safety: hostile planName stays literal textContent
    const hostileSnap = normalizeBillingSnapshotFromApi({
      billing: {
        ...payload,
        billingSnapshot: {
          ...payload.billingSnapshot,
          entitlements: {
            ...payload.billingSnapshot.entitlements,
            planName: '<img src=x onerror=alert(1)>',
          },
        },
      },
    })
    plans.setConfig({ billingSnapshot: hostileSnap })
    expect(host.querySelector('img')).toBeNull()
    expect(host.querySelector('#v5x-entitlements-matrix')?.textContent).toContain('<img src=x onerror=alert(1)>')
  })

  it('2. Swarm gate & legacy billing-modal surface dynamic upgrade target, BillingSnapshot pools, and PR #94 inline reserve breakdown cleanly', () => {
    const env = createMiniEnv()
    const gateHost = env.doc.createElement('div')
    env.body.appendChild(gateHost)

    const hydrated = hydrateEntitlementConfigFromApi({ billing: makeHybridTrialBillingPayload() })
    let upgradeDetail: unknown = null
    const gate = createSwarmGateController({
      getConfig: () => hydrated,
      doc: env.doc,
      win: env.win,
      onUpgradeToPro: (_id: string, detail: unknown) => { upgradeDetail = detail },
    })
    gate.render(gateHost)
    gateHost.querySelector('#v5x-gate-btn-upgrade')?.click()
    expect(upgradeDetail).toMatchObject({ highlightTierId: 'pro', featureKey: 'collaborationModes' })

    // Verify unified `billing-modal.js` renders BillingSnapshot pools, capabilities & PR #94 reserve breakdown
    const prevDoc = globalThis.document
    ;(globalThis as unknown as { document: unknown }).document = env.doc
    try {
      const tabsEl = env.doc.createElement('div')
      const bodyEl = env.doc.createElement('div')
      bodyEl.id = 'credits-modal-body'
      env.body.appendChild(tabsEl)
      env.body.appendChild(bodyEl)

      renderUnifiedBillingModal({
        tabsEl,
        bodyEl,
        activeTab: 'wallet',
        billing: makeHybridTrialBillingPayload(),
        credits: null,
        definition: null,
        selectedOrgId: null,
        orgUsage: null,
      })

      expect(bodyEl.querySelector('.billing-dual-pool-summary')?.textContent).toContain('专才推进可用 ¥22.00')
      expect(bodyEl.querySelector('.billing-snapshot-pools')?.dataset.authorityMode).toBe('hybrid')
      expect(bodyEl.querySelectorAll('.billing-snapshot-pools [data-pool-id]')).toHaveLength(3)
      expect(bodyEl.querySelectorAll('.billing-entitlements-summary [data-entitlement-key]')).toHaveLength(7)
    } finally {
      ;(globalThis as unknown as { document: unknown }).document = prevDoc
    }
  })

  it('3. Enforces <=800L on all owned V5 UI modules, 0 backdrop-filter, 0 innerHTML/window.confirm, and 0 warm beige/yellow hexes in V5 billing/entitlements CSS', async () => {
    const checkedFiles = [
      path.join(WEB_DIR, 'features', 'v5-extras', 'plans-view.js'),
      path.join(WEB_DIR, 'features', 'v5-extras', 'dual-pool-meter.js'),
      path.join(WEB_DIR, 'features', 'v5-extras', 'entitlements-matrix.js'),
      path.join(WEB_DIR, 'features', 'v5-extras', 'swarm-gate.js'),
      path.join(WEB_DIR, 'styles', 'features', 'v5-extras', 'index.css'),
    ]

    for (const file of checkedFiles) {
      const src = await readFile(file, 'utf8')
      expect(src.split('\n').length, `${path.basename(file)} exceeds 800 lines`).toBeLessThanOrEqual(800)
      expect(/backdrop-filter/i.test(src), `${path.basename(file)} must have 0 backdrop-filter`).toBe(false)
      expect(
        /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|window\.confirm/.test(src),
        `${path.basename(file)} must have 0 innerHTML/window.confirm`,
      ).toBe(false)
    }

    const cssSrc = await readFile(path.join(WEB_DIR, 'styles', 'features', 'v5-extras', 'index.css'), 'utf8')
    const lowerCss = cssSrc.toLowerCase()
    for (const bannedWarmHex of [
      '#fff9ec', '#faf8f4', '#f7eedd', '#fffdf8', '#fcf9f2',
      '#fdf9f1', '#fbf0d9', '#f4ede0', '#fefce8', '#fffbeb', '#f5f5dc',
    ]) {
      expect(lowerCss, `Found banned warm beige/yellow hex ${bannedWarmHex} in v5-extras/index.css`).not.toContain(bannedWarmHex)
    }

    const resolvedCss = await readResolvedWebCss()
    expect(resolvedCss).toContain('.v5x-snapshot-pools-card')
    expect(resolvedCss).toContain('.v5x-ent-grid')
    expect(resolvedCss).toContain('.v5x-ent-guidance')
  })
})
