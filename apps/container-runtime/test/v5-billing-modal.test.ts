import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BillingAccountsDomain } from '../server/domains/billing/accounts-repo.ts'
import type { StoreDomainContext } from '../server/domains/shared/types.ts'
import { tryRouteCustomerBilling } from '../server/routes/billing.ts'
import type { CustomerRouteIdentity, RouteContext } from '../server/routes/helpers.ts'
import { readResolvedWebCss, WEB_DIR } from './helpers/read-web-css.ts'
// @ts-expect-error Untyped browser ESM module tested in Node
import { bootstrapV5Extras, createPlansViewController, hydrateEntitlementConfigFromApi } from '../web/features/v5-extras/index.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV5Integration } from '../web/features/v5-integration.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createDualSpaceRailController, resolveRailQuotaU1Snapshot } from '../web/features/v5-shell/dual-space-rail.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV5ShellController } from '../web/features/v5-shell/index.js'
import {
  resetV5TurnTelemetryState,
  setActiveLeftTab,
  setActiveSpace,
  state,
  syncChatAndPreviewProject,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/state.js'

// ---- Minimal Deterministic DOM Harness -------------------------------------------------------------------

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
  title = ''
  href = ''
  download = ''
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
    else if (k === 'title') this.title = s
    else if (k === 'href') this.href = s
    else if (k === 'download') this.download = s
    else if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
      this.dataset[camel] = s
    }
  }
  getAttribute(name: string): string | null {
    const k = name.toLowerCase()
    if (k === 'id') return this.id || null
    if (k === 'class') return this.className || null
    if (k === 'type') return this.type || null
    if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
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
    this.dispatchEvent({ type: 'click', target: this })
  }
  focus() {}
  getBoundingClientRect() {
    return { top: 0, bottom: 900, left: 0, right: 1440, width: 1440, height: 900 }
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
      } else if (this.tagName !== part.toUpperCase()) {
        return false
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

function createMiniEnv() {
  const body = new MiniElement('BODY')
  const documentElement = new MiniElement('HTML')
  const docListeners = new Map<string, Array<(e: unknown) => void>>()
  const winListeners = new Map<string, Array<(e: unknown) => void>>()
  const dispatchedEvents: Array<{ type: string; detail: unknown }> = []
  const storageMap = new Map<string, string>()

  const doc: Record<string, unknown> = {
    body,
    documentElement,
    defaultView: null as unknown,
    activeElement: null as MiniElement | null,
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
      for (const fn of [...(docListeners.get(type) ?? [])]) {
        fn({ preventDefault: () => {}, stopPropagation: () => {}, ...evt })
      }
      return true
    },
  }

  const win: Record<string, unknown> = {
    innerWidth: 1440,
    innerHeight: 900,
    location: { pathname: '/', origin: 'https://xuzhang.example.com', href: 'https://xuzhang.example.com/' },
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
    setItem: (k: string, v: string) => { storageMap.set(k, String(v)) },
    removeItem: (k: string) => { storageMap.delete(k) },
  }

  doc.defaultView = win
  return { doc: doc as {
    body: MiniElement
    documentElement: MiniElement
    defaultView: Record<string, unknown>
    activeElement: MiniElement | null
    createElement: (tag: string) => MiniElement
    createElementNS: (_ns: string, tag: string) => MiniElement
    createTextNode: (text: string) => MiniTextNode
    getElementById: (id: string) => MiniElement | null
    querySelector: (sel: string) => MiniElement | null
    querySelectorAll: (sel: string) => MiniElement[]
    addEventListener: (type: string, fn: (e: unknown) => void) => void
    removeEventListener: (type: string, fn: (e: unknown) => void) => void
    dispatchEvent: (evt: Record<string, unknown>) => boolean
  }, win, body, storage, dispatchedEvents }
}

function makeJsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k: string) => (k.toLowerCase() === 'content-type' ? 'application/json' : null) },
    json: async () => body,
    text: async () => JSON.stringify(body),
  }
}

function resetAppState() {
  syncChatAndPreviewProject({ project: null, files: [], annotations: [], masterDoc: null })
  resetV5TurnTelemetryState()
  state.layer = 'workroom'
  state.viewMode = 'workroom'
  state.activeSpace = 'repo'
  state.activeLeftTab = 'brief'
  state.railCollapsed = false
  state.railSearchQuery = ''
  state.me = { authenticated: true, isGuest: false, subject: 'usr_u1', name: '林致', authMode: 'local_account' }
  state.billing = null
  state.credits = null
  state.usageSummary = null
  state.v5QuotaStatus = null
  state.projects = []
  state.personalSpaceFiles = []
  state.personalSpaceGroups = []
  state.personalSpaceLooseFiles = []
}

// ==========================================================================================================

describe('Fixed-Geometry U1 Centered Billing Modal, Per-Project Usage API & Left-Rail Micro-Bar', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    resetAppState()
  })

  it('1. Server accounts-repo & GET /api/container/v1/billing/summary compute per-project usage rows directly from projects for caller subject', async () => {
    const queriedSql: Array<{ sql: string; params?: unknown[] }> = []
    const nowIso = '2026-12-26T10:30:00.000Z'
    const fakePool = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        queriedSql.push({ sql, params })
        if (sql.includes('FROM projects')) {
          return {
            rows: [
              {
                id: 'prj_01',
                title: '2028数据运营实施项目',
                status: 'in_progress',
                usage_turn_count: 14,
                usage_input_tokens: 1_240_000,
                usage_cache_read_tokens: 2_310_000,
                usage_output_tokens: 890_000,
                usage_billable_tokens: 2_680_000,
                overage_credits_charged: 36_840,
                usage_updated_at: new Date(nowIso),
              },
              {
                id: 'prj_02',
                title: '政务云等保测评回复',
                status: 'delivered',
                usage_turn_count: 0,
                usage_input_tokens: 0,
                usage_cache_read_tokens: 0,
                usage_output_tokens: 0,
                usage_billable_tokens: 0,
                overage_credits_charged: 0,
                usage_updated_at: '2026-12-24T08:00:00.000Z',
              },
            ],
          }
        }
        return { rows: [] }
      }),
    }

    const domain = new BillingAccountsDomain({
      pool: fakePool,
    } as unknown as StoreDomainContext)

    const rows = await domain.listProjectUsageForSubject('usr_alpha')
    expect(rows).toEqual([
      {
        projectId: 'prj_01',
        title: '2028数据运营实施项目',
        status: 'in_progress',
        turnCount: 14,
        inputTokens: 1_240_000,
        cacheReadTokens: 2_310_000,
        outputTokens: 890_000,
        billableTokens: 2_680_000,
        chargedCredits: 36_840,
        frontdeskBillableTokens: 0,
        workerBillableTokens: 0,
        frontdeskCreditsCharged: 0,
        workerCreditsCharged: 0,
        workerArrearsCredits: 0,
        workerQuotaState: 'available',
        usageByLane: {},
        updatedAt: nowIso,
      },
      {
        projectId: 'prj_02',
        title: '政务云等保测评回复',
        status: 'delivered',
        turnCount: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        billableTokens: 0,
        chargedCredits: 0,
        frontdeskBillableTokens: 0,
        workerBillableTokens: 0,
        frontdeskCreditsCharged: 0,
        workerCreditsCharged: 0,
        workerArrearsCredits: 0,
        workerQuotaState: 'available',
        usageByLane: {},
        updatedAt: '2026-12-24T08:00:00.000Z',
      },
    ])
    expect(queriedSql[0]?.sql).toContain('WHERE subject = $1')
    expect(queriedSql[0]?.sql).toContain('purged_at IS NULL')
    expect(queriedSql[0]?.params).toEqual(['usr_alpha'])

    // Verify GET /api/container/v1/billing/summary includes `projectUsage` in JSON payload
    let statusCode = 0
    let bodyStr = ''
    const fakeRes = {
      writeHead: (code: number) => { statusCode = code },
      end: (buf: Buffer | string) => { bodyStr = String(buf) },
    } as unknown as ServerResponse

    const handled = await tryRouteCustomerBilling(
      {
        config: { epay: null, allowDevSelfTopup: false, allowDevSimulatedPayment: false },
        auth: { authMode: 'local_account' },
        store: {
          getBillingSummary: vi.fn(async () => ({
            billingMode: 'outcome_hybrid',
            creditsPerYuan: 100,
            currency: 'CNY',
            activeAccount: { id: 'bac_p_1', type: 'personal', name: '个人账户', balanceCredits: 51550 },
            accounts: [],
            activeWallet: { subject: 'usr_alpha', balanceCredits: 51550, heldCredits: 0 },
            activeLedger: [],
            projectUsage: rows,
          })),
          resolveAccountEntitlements: vi.fn(async () => ({ planId: 'pro', values: {} })),
          getBillingSnapshot: vi.fn(async () => ({
            schemaVersion: '2.0',
            authorityMode: 'standalone',
            appId: 'bid-delivery-v1',
            subject: 'usr_alpha',
            storeAccountId: null,
            billingAccountId: 'bac_p_1',
            payerType: 'personal',
            currency: 'CNY',
            pointsPerYuan: 100,
            wallet: {
              localBalancePoints: 51550,
              platformBalancePoints: 0,
              effectiveTotalBalancePoints: 51550,
              heldPoints: 0,
              autoPlatformOverflow: true,
            },
            pools: [],
            activePlan: null,
            entitlements: { planId: 'pro', values: {}, sources: {}, upgradePathByFeature: {} },
            syncMeta: {
              fetchedAt: nowIso,
              staleAfterAt: nowIso,
              degraded: false,
              authoritativeSource: 'local_pg',
            },
          })),
          getEntitlementPlans: vi.fn(() => []),
          getPlanCatalog: vi.fn(() => []),
          getEntitlementDefinitions: vi.fn(() => []),
        },
      } as unknown as RouteContext,
      {
        identity: { subject: 'usr_alpha', name: 'Alpha' },
        subject: 'usr_alpha',
        isGuest: false,
        isExplicitOperator: false,
        access: { subject: 'usr_alpha', isOperator: false, isGuest: false },
      } as unknown as CustomerRouteIdentity,
      'GET',
      '/api/container/v1/billing/summary',
      new URL('http://localhost/api/container/v1/billing/summary'),
      {} as IncomingMessage,
      fakeRes,
    )

    expect(handled).toBe(true)
    expect(statusCode).toBe(200)
    const parsed = JSON.parse(bodyStr)
    expect(parsed.projectUsage).toHaveLength(2)
    expect(parsed.projectUsage[0].projectId).toBe('prj_01')
    expect(parsed.projectUsage[0].cacheReadTokens).toBe(2_310_000)
  })

  it('2. Renders Independent Fixed-Geometry 880x640 Centered Billing Modal with real per-project usage ledger, scrollTop preservation, XSS safety & x/Esc/scrim close', async () => {
    const env = createMiniEnv()
    const host = env.doc.createElement('div')
    env.body.appendChild(host)

    let closeCount = 0
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/container/v1/billing/summary') {
        return makeJsonResponse(200, {
          creditsPerYuan: 100,
          activeAccount: {
            balanceCredits: 51_550,
            activeSubscription: {
              planId: 'pro',
              monthlyTokensTotal: 1_000_000,
              monthlyTokensUsed: 570_000,
              periodEnd: '2026-12-31T00:00:00.000Z',
            },
          },
          projectUsage: [
            {
              projectId: 'prj_a',
              title: '数据运营实施方案 <img src=x onerror=alert(1)>',
              status: 'in_progress',
              turnCount: 12,
              inputTokens: 1_000_000,
              cacheReadTokens: 2_000_000,
              outputTokens: 600_000,
              billableTokens: 2_400_000,
              chargedCredits: 36_840,
              updatedAt: '2026-12-26T10:15:00.000Z',
            },
            {
              projectId: 'prj_empty',
              title: '空白占位项目',
              status: 'open',
              turnCount: 0,
              inputTokens: 0,
              cacheReadTokens: 0,
              outputTokens: 0,
              billableTokens: 0,
              chargedCredits: 0,
              updatedAt: '2026-12-25T09:00:00.000Z',
            },
          ],
        })
      }
      if (url === '/api/container/v1/billing/plans') {
        return makeJsonResponse(200, { entitlements: { planId: 'pro', values: { collaborationModes: ['teamwork', 'swarm'] } } })
      }
      return makeJsonResponse(404, {})
    })

    const plans = createPlansViewController({
      doc: env.doc,
      win: env.win,
      storage: env.storage,
      fetchImpl: fetchMock,
      onBack: () => { closeCount += 1 },
    })

    plans.render(host)
    await plans.hydrateFromServer()

    // Fixed-geometry modal structure
    const scrim = host.querySelector('#v5x-billing-scrim')!
    const modal = host.querySelector('#v5x-plans-sheet')!
    expect(scrim).not.toBeNull()
    expect(scrim.getAttribute('role')).toBe('dialog')
    expect(scrim.getAttribute('aria-modal')).toBe('true')
    expect(modal.dataset.fixedGeometry).toBe('880x640')
    expect(modal.classList.contains('v5x-billing-modal')).toBe(true)

    // Hydrated subscription + balance + cache efficiency
    expect(host.querySelector('#v5x-qr-usage-num')?.textContent).toBe('570,000 / 1,000,000')
    expect(host.querySelector('#v5x-qr-shared-balance')?.textContent).toBe('¥ 515.50')
    expect(host.querySelector('#v5x-qr-cache-rate')?.textContent).toBe('67%')

    // Zero XSS: malicious title stays literal textContent
    expect(host.querySelector('img')).toBeNull()
    expect(host.querySelector('.v5x-ledger-pname')?.textContent).toBe('数据运营实施方案 <img src=x onerror=alert(1)>')

    // Filter `含消耗` hides 0-usage project
    expect(host.querySelectorAll('.v5x-ledger-proj')).toHaveLength(2)
    host.querySelector('[data-ledger-filter="active"]')?.click()
    expect(host.querySelectorAll('.v5x-ledger-proj')).toHaveLength(1)

    // Expand project row -> reveals detailed token/cache/output breakdown table & preserves inner scrollTop!
    const bodyBefore = host.querySelector('.v5x-bm-body')!
    bodyBefore.scrollTop = 144
    host.querySelector('[data-toggle-project="prj_a"]')?.click()
    expect(host.querySelector('.v5x-bm-body')?.scrollTop).toBe(144)
    const details = host.querySelector('.v5x-ledger-details')!
    expect(details).not.toBeNull()
    expect(details.textContent).toContain('未命中输入 (Input)')
    expect(details.textContent).toContain('缓存命中 (Cache Read)')
    expect(details.textContent).toContain('1,000,000')
    expect(details.textContent).toContain('2,000,000')
    expect(details.textContent).toContain('¥368.40')

    // CSV export emits confirmation notice without throwing
    host.querySelector('[data-export-project-csv="prj_a"]')?.click()
    expect(host.querySelector('.v5x-plans-notice')?.textContent).toContain('已导出')

    // Collapse all & toggle split
    host.querySelector('#v5x-btn-collapse-all')?.click()
    expect(host.querySelector('.v5x-ledger-details')).toBeNull()
    host.querySelector('#v5x-btn-expand-all')?.click()
    expect(host.querySelector('.v5x-ledger-details')).not.toBeNull()

    // Low (<=10%) & Zero (0%) alert banners
    plans.setConfig({ usage: { used: 920_000, limit: 1_000_000, sharedBalanceCny: '42.00' } })
    expect(host.querySelector('#v5x-bm-quota-alert')?.classList.contains('is-low')).toBe(true)
    plans.setConfig({ usage: { used: 1_000_000, limit: 1_000_000, sharedBalanceCny: '0.00' } })
    expect(host.querySelector('#v5x-bm-quota-alert')?.classList.contains('is-zero')).toBe(true)

    // Close triggers: x button, footer done button, scrim click, and Escape key
    host.querySelector('#v5x-plans-back')?.click()
    expect(closeCount).toBe(1)

    plans.render(host)
    host.querySelector('#v5x-plans-done')?.click()
    expect(closeCount).toBe(2)

    plans.render(host)
    host.querySelector('#v5x-billing-scrim')?.click()
    expect(closeCount).toBe(3)

    plans.render(host)
    env.doc.dispatchEvent({ type: 'keydown', key: 'Escape' })
    expect(closeCount).toBe(4)

    // Also verify hydrateEntitlementConfigFromApi preserves normalized projectUsage
    const hydrated = hydrateEntitlementConfigFromApi({
      billing: {
        creditsPerYuan: 100,
        projectUsage: [{ projectId: 'p1', title: 'Test', status: 'open', turnCount: 3, inputTokens: 100, cacheReadTokens: 200, outputTokens: 50, billableTokens: 250, chargedCredits: 10, updatedAt: '' }],
      },
    })
    expect(hydrated.projectUsage).toHaveLength(1)
    expect(hydrated.projectUsage[0].cacheReadTokens).toBe(200)
  })

  it('3. Renders locked U1 1-line ultra-quiet left-rail bottom usage micro-bar (outside file tree) and opens Billing Modal on click', () => {
    const env = createMiniEnv()
    const subbarHost = env.doc.createElement('div')
    const railHost = env.doc.createElement('div')
    env.body.appendChild(subbarHost)
    env.body.appendChild(railHost)

    state.billing = {
      creditsPerYuan: 100,
      activeAccount: {
        balanceCredits: 51_550,
        activeSubscription: {
          planLabel: '专业协同版 · Pro',
          monthlyTokensTotal: 1_000_000,
          monthlyTokensUsed: 570_000,
        },
      },
    }

    const rail = createDualSpaceRailController({
      subbarMountEl: subbarHost,
      railMountEl: railHost,
      doc: env.doc,
      win: env.win,
    })
    rail.sync()

    const aside = railHost.querySelector('#v5-space-rail')!
    const railBody = railHost.querySelector('#v5-rail-body')!
    const u1Btn = railHost.querySelector('#v5-rail-quota-u1')!
    expect(u1Btn).not.toBeNull()
    // Strictly anchored at bottom of #v5-space-rail, NEVER inside #v5-rail-body file tree!
    expect(u1Btn.parentNode).toBe(aside)
    expect(railBody.contains(u1Btn)).toBe(false)
    expect(aside.children.indexOf(u1Btn)).toBeGreaterThan(aside.children.indexOf(railBody))

    expect(railHost.querySelector('#v5-rail-u1-val')?.textContent).toBe('¥515.50 · 43%')
    expect(railHost.querySelector('#v5-rail-u1-fill')?.style.width).toBe('43%')
    expect(u1Btn.dataset.quotaTone).toBe('ok')

    // Low (<=10%) and Zero (0%) semantic states
    state.billing.activeAccount.activeSubscription.monthlyTokensUsed = 920_000
    rail.renderRail()
    expect(railHost.querySelector('#v5-rail-quota-u1')?.dataset.quotaTone).toBe('low')
    expect(railHost.querySelector('#v5-rail-u1-val')?.classList.contains('is-low')).toBe(true)

    state.billing.activeAccount.activeSubscription.monthlyTokensUsed = 1_000_000
    rail.renderRail()
    expect(railHost.querySelector('#v5-rail-quota-u1')?.dataset.quotaTone).toBe('zero')
    expect(railHost.querySelector('#v5-rail-u1-fill')?.classList.contains('is-zero')).toBe(true)

    // Clicking U1 micro-bar dispatches xuzhang:open-plans directly
    railHost.querySelector('#v5-rail-quota-u1')?.click()
    expect(
      env.dispatchedEvents.some(
        (e) => e.type === 'xuzhang:open-plans' && (e.detail as { source?: string })?.source === 'rail-u1',
      ),
    ).toBe(true)

    // Snapshot falls back cleanly to v5QuotaStatus when state.billing is null
    state.billing = null
    state.v5QuotaStatus = { state: 'low', remainingPct: 8, sharedBalanceCny: '88.00' }
    expect(resolveRailQuotaU1Snapshot()).toMatchObject({
      valText: '¥88.00 · 8%',
      fillPct: 8,
      tone: 'low',
    })
  })

  it('4. Integrated BP-2 flow: clicking U1 left-rail bar opens independent centered Billing Modal WITHOUT collapsing left rail or hiding center document canvas', () => {
    const env = createMiniEnv()
    const appEl = env.doc.createElement('div')
    appEl.id = 'app'
    const mountsEl = env.doc.createElement('div')
    mountsEl.id = 'v5-workroom-mounts'
    const shellRoot = env.doc.createElement('div')
    shellRoot.id = 'v5-shell-root'
    for (const id of [
      'v5-shell-topbar-mount',
      'v5-shell-rail-mount',
      'v5-shell-identity-dialog-mount',
      'v5-shell-account-popover-mount',
      'v5-shell-notify-popover-mount',
      'v5-shell-confirm-popover-mount',
    ]) {
      const n = env.doc.createElement('div')
      n.id = id
      shellRoot.appendChild(n)
    }
    const canvasRoot = env.doc.createElement('div')
    canvasRoot.id = 'v5-canvas-root'
    const swarmRoot = env.doc.createElement('div')
    swarmRoot.id = 'v5-swarm-root'
    swarmRoot.classList.add('hidden')
    const streamRoot = env.doc.createElement('div')
    streamRoot.id = 'v5-stream-root'

    mountsEl.appendChild(shellRoot)
    mountsEl.appendChild(canvasRoot)
    mountsEl.appendChild(swarmRoot)
    mountsEl.appendChild(streamRoot)
    appEl.appendChild(mountsEl)
    env.body.appendChild(appEl)

    const repo = { id: 'prj_live', title: '智算中心投标方案', latestVersion: 'v1.0', status: 'in_progress' }
    state.projects = [repo]
    state.billing = {
      creditsPerYuan: 100,
      activeAccount: {
        balanceCredits: 24_860,
        activeSubscription: { planLabel: '专业协同版 · Pro', monthlyTokensTotal: 100_000, monthlyTokensUsed: 57_000 },
      },
    }
    syncChatAndPreviewProject({ project: repo, files: [] })
    setActiveSpace('repo')
    setActiveLeftTab('doc')

    const ctx: Record<string, unknown> = {
      workspaceCanvas: {
        getV5Canvas: () => ({
          openBrief: vi.fn(),
          openRigidA4Doc: vi.fn(),
          openVersions: vi.fn(),
          getState: () => ({ view: 'doc', file: { id: 'f1' } }),
        }),
      },
      v5Stream: { syncFromState: vi.fn() },
    }

    const shell = createV5ShellController(ctx, { doc: env.doc, win: env.win })
    ctx.v5Shell = shell
    shell.mount()

    const integration = createV5Integration(ctx, { doc: env.doc, win: env.win })
    integration.stitchDomSlots()
    const extras = bootstrapV5Extras(ctx, {
      doc: env.doc,
      win: env.win,
      storage: env.storage,
      viewportHostEl: integration.getExtrasViewportMount(),
      autoHydrateBilling: false,
    })
    ctx.v5Extras = extras
    integration.mount()

    // Initially: left rail expanded, center document canvas visible
    expect(state.railCollapsed).toBe(false)
    expect(canvasRoot.classList.contains('hidden')).toBe(false)

    // Click U1 micro-bar at bottom of left rail -> opens centered Billing Modal!
    const u1Btn = env.doc.getElementById('v5-rail-quota-u1')!
    expect(u1Btn).not.toBeNull()
    u1Btn.click()

    const extrasMount = integration.getExtrasViewportMount()!
    expect(extras.getActiveOverlay()).toBe('plans')
    expect(extrasMount.classList.contains('hidden')).toBe(false)
    expect(extrasMount.classList.contains('is-plans-modal-open')).toBe(true)
    expect(env.doc.getElementById('v5x-billing-scrim')).not.toBeNull()
    expect(env.doc.getElementById('v5x-plans-sheet')).not.toBeNull()

    // CRITICAL BP-2 INVARIANT: Left rail stays EXPANDED and center document canvas stays UNTOUCHED!
    expect(state.railCollapsed).toBe(false)
    expect(env.doc.getElementById('v5-shell-canvas-body')?.classList.contains('is-tree-collapsed')).toBe(false)
    expect(env.doc.getElementById('v5-space-rail')?.classList.contains('is-collapsed')).toBe(false)
    expect(canvasRoot.classList.contains('hidden')).toBe(false)
    expect(env.doc.getElementById('v5-shell-viewport-host')?.classList.contains('is-extras-overlay')).toBe(false)

    // Press Esc -> closes Billing Modal cleanly, keeping workroom completely untouched
    env.doc.dispatchEvent({ type: 'keydown', key: 'Escape' })
    expect(extras.getActiveOverlay()).toBeNull()
    expect(extrasMount.classList.contains('hidden')).toBe(true)
    expect(extrasMount.classList.contains('is-plans-modal-open')).toBe(false)
    expect(state.railCollapsed).toBe(false)
    expect(canvasRoot.classList.contains('hidden')).toBe(false)

    // Quota status event refreshes U1 left-rail bar live
    state.billing = null
    ;(env.win.dispatchEvent as (e: unknown) => void)({
      type: 'xuzhang:quota-status',
      detail: { state: 'low', remainingPct: 7, sharedBalanceCny: '32.50' },
    })
    expect(env.doc.getElementById('v5-rail-u1-val')?.textContent).toBe('¥32.50 · 7%')

    integration.destroy()
    extras.destroy()
    shell.destroy()
  })

  it('5. Enforces <=800 lines, 0 backdrop-filter, 0 innerHTML & strict fixed-geometry 880x640 CSS rules', async () => {
    const plansSrc = await readFile(path.join(WEB_DIR, 'features', 'v5-extras', 'plans-view.js'), 'utf8')
    const railSrc = await readFile(path.join(WEB_DIR, 'features', 'v5-shell', 'dual-space-rail.js'), 'utf8')
    const cssSrc = await readFile(path.join(WEB_DIR, 'styles', 'features', 'v5-extras', 'index.css'), 'utf8')

    expect(plansSrc.split('\n').length).toBeLessThanOrEqual(800)
    expect(railSrc.split('\n').length).toBeLessThanOrEqual(800)
    expect(cssSrc.split('\n').length).toBeLessThanOrEqual(800)

    for (const src of [plansSrc, railSrc, cssSrc]) {
      expect(/backdrop-filter/i.test(src)).toBe(false)
      expect(/\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|window\.confirm/.test(src)).toBe(false)
    }

    const resolvedCss = await readResolvedWebCss()
    expect(resolvedCss).toContain('width: min(880px, 92vw)')
    expect(resolvedCss).toContain('height: min(640px, 84vh)')
    expect(resolvedCss).toContain('rgba(24, 23, 37, 0.28)')
    expect(resolvedCss).toContain('.v5x-bm-body')
    expect(resolvedCss).toContain('overflow-y: auto')
    expect(resolvedCss).toContain('.v5-rail-quota-u1')
  })
})
