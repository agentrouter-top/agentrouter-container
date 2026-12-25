import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  BID_DELIVERY_RECIPE_V1,
  FINANCE_COPILOT_RECIPE_V1,
  SUPPLY_OPS_RECIPE_V1,
} from '@agentrouter-top/container-protocol'

import {
  DEFAULT_CANVAS_PLUGIN_IDS,
  createBuiltInCanvasPlugins,
  createCanvasRegistry,
  getDefaultCanvasRegistry,
  listCanvasPlugins,
  mountDefaultCanvasPlugins,
  registerCanvasPlugin,
  resolveCanvasPlugin,
  unregisterCanvasPlugin,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/kit/canvas-registry.js'
import {
  createCommerceKit,
  defineCommerceElements,
  formatPlanCards,
  renderCommercePlanGrid,
  renderCommerceTopbarPill,
  resolveCommerceCapabilities,
  selectAccountSummary,
  selectBillingTabs,
  selectEntitlementGateState,
  selectQuotaSurfaceState,
  selectTeamSeatsSummary,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/kit/commerce-kit.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import * as accountDrawerMod from '../web/modules/account-drawer.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import * as billingModalMod from '../web/modules/billing-modal.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import * as quotaMod from '../web/modules/quota.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import * as teamOpsMod from '../web/modules/team-ops.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import * as workspaceCanvasMod from '../web/modules/workspace-canvas.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..', 'web')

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
    const has = this.set.has(token)
    const next = force !== undefined ? Boolean(force) : !has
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
  name = ''
  value = ''
  placeholder = ''
  autocomplete = ''
  href = ''
  target = ''
  rel = ''
  title = ''
  disabled = false
  required = false
  selected = false
  min = ''
  max = ''
  step = ''
  minLength = 0
  maxLength = 0
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, unknown> = { setProperty() {} }
  childNodes: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  classList = new MiniClassList()
  private listeners = new Map<string, Array<(e: unknown) => void>>()
  private _text = ''

  constructor(tagName = 'DIV') {
    this.tagName = tagName.toUpperCase()
  }
  get isConnected() {
    return true
  }
  get offsetWidth() {
    return 100
  }
  get className() {
    return this.classList.toString()
  }
  set className(val: string) {
    this.classList.syncFromString(val)
  }
  get textContent(): string {
    if (this.childNodes.length === 0) return this._text
    return this.childNodes.map((c) => c.textContent).join('')
  }
  set textContent(val: string) {
    this._text = String(val ?? '')
    this.childNodes = []
  }
  setAttribute(name: string, val: string) {
    this.attributes.set(name, String(val))
    if (name === 'id') this.id = String(val)
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null
  }
  appendChild<T extends MiniElement | MiniTextNode>(node: T): T {
    node.parentNode = this
    this.childNodes.push(node)
    return node
  }
  append(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (const n of nodes) {
      this.appendChild(typeof n === 'string' ? new MiniTextNode(n) : n)
    }
  }
  replaceChildren(...nodes: Array<MiniElement | MiniTextNode | string>) {
    this.childNodes = []
    this._text = ''
    this.append(...nodes)
  }
  replaceWith(nextNode: MiniElement) {
    if (!this.parentNode) return
    const idx = this.parentNode.childNodes.indexOf(this)
    if (idx >= 0) {
      nextNode.parentNode = this.parentNode
      this.parentNode.childNodes[idx] = nextNode
    }
  }
  remove() {
    if (!this.parentNode) return
    const idx = this.parentNode.childNodes.indexOf(this)
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1)
    this.parentNode = null
  }
  focus() {}
  addEventListener(type: string, fn: (e: unknown) => void) {
    const arr = this.listeners.get(type) ?? []
    arr.push(fn)
    this.listeners.set(type, arr)
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    const arr = this.listeners.get(type) ?? []
    const idx = arr.indexOf(fn)
    if (idx >= 0) arr.splice(idx, 1)
  }
  dispatchEvent(evtOrType: string | { type: string; detail?: unknown }, payload: Record<string, unknown> = {}) {
    const type = typeof evtOrType === 'string' ? evtOrType : evtOrType.type
    const evt =
      typeof evtOrType === 'string'
        ? { preventDefault() {}, stopPropagation() {}, target: this, ...payload }
        : evtOrType
    for (const fn of this.listeners.get(type) ?? []) {
      fn(evt)
    }
    return true
  }
  click() {
    if (this.disabled) return
    this.dispatchEvent('click')
  }
  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = []
    const isId = selector.startsWith('#')
    const isClass = selector.startsWith('.')
    const token = isId || isClass ? selector.slice(1) : selector
    const walk = (node: MiniElement) => {
      for (const child of node.childNodes) {
        if (child instanceof MiniElement) {
          const matched = isId
            ? child.id === token
            : isClass
              ? child.classList.contains(token)
              : child.tagName.toLowerCase() === token
          if (matched) out.push(child)
          walk(child)
        }
      }
    }
    walk(this)
    return out
  }
  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

function installMiniDom() {
  const prevDoc = globalThis.document
  const body = new MiniElement('body')
  ;(globalThis as unknown as { document: unknown }).document = {
    body,
    createElement: (tag: string) => new MiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (txt: string) => new MiniTextNode(txt),
    createDocumentFragment: () => new MiniElement('fragment'),
    getElementById: (id: string) => body.querySelector(`#${id}`),
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  return () => {
    ;(globalThis as unknown as { document: unknown }).document = prevDoc
  }
}

describe('Pluggable Canvas Plugin Registry (`web/kit/canvas-registry.js`)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('mounts all 5 built-in canvas plugins and resolves recipe affinity vs priority fallback cleanly', () => {
    const registry = createCanvasRegistry()
    const registeredViewers: Array<{ id: string; pluginId?: string }> = []
    const res = mountDefaultCanvasPlugins(
      {
        registerViewer: (v: { id: string; pluginId?: string }) => registeredViewers.push(v),
      },
      { registry },
    )

    expect(DEFAULT_CANVAS_PLUGIN_IDS).toEqual([
      'doc-canvas',
      'sheet-canvas',
      'ops-canvas',
      'media-preview',
      'text-data-preview',
    ])
    expect(res.mountedIds).toHaveLength(5)
    expect(registry.listCanvasPlugins().map((p: { id: string }) => p.id)).toEqual([
      'ops-canvas',
      'sheet-canvas',
      'doc-canvas',
      'media-preview',
      'text-data-preview',
    ])
    expect(registeredViewers.map((v) => v.id)).toEqual(
      expect.arrayContaining([
        'ops-canvas',
        'sheet-canvas',
        'tiptap-markdown',
        'docx-preview',
        'pdfjs-preview',
        'image-preview',
        'text-data-preview',
      ]),
    )

    // 1. ops-canvas preferred affinity on ops-decision.json, while raw inputs JSON falls back to text-data-preview
    expect(
      registry.resolveCanvasPlugin({
        file: { id: 'f_ops', area: 'deliverables', filename: 'ops-decision.json', mimeType: 'application/json' },
        recipe: SUPPLY_OPS_RECIPE_V1,
      })?.id,
    ).toBe('ops-canvas')

    expect(
      registry.resolveCanvasPlugin({
        file: { id: 'f_raw', area: 'inputs', filename: 'raw-signal.json', mimeType: 'application/json' },
        recipe: SUPPLY_OPS_RECIPE_V1,
      })?.id,
    ).toBe('text-data-preview')

    // 2. sheet-canvas (alias 'sheet') matches xlsx/csv/sheet.json
    expect(
      registry.resolveCanvasPlugin({
        file: { id: 'f_xls', area: 'inputs', filename: 'ledger.xlsx' },
        recipe: FINANCE_COPILOT_RECIPE_V1,
      })?.id,
    ).toBe('sheet-canvas')

    // 3. doc-canvas matches markdown/pdf/docx
    expect(
      registry.resolveCanvasPlugin({
        file: { id: 'f_md', area: 'deliverables', filename: 'draft.md', mimeType: 'text/markdown' },
        recipe: BID_DELIVERY_RECIPE_V1,
      })?.id,
    ).toBe('doc-canvas')

    // 4. media-preview matches raster images and strictly rejects .svg and audio/*
    expect(
      registry.resolveCanvasPlugin({
        file: { id: 'f_img', area: 'inputs', filename: 'diagram.png', mimeType: 'image/png' },
        recipe: BID_DELIVERY_RECIPE_V1,
      })?.id,
    ).toBe('media-preview')

    expect(
      registry.resolveCanvasPlugin({
        file: { id: 'f_svg', area: 'inputs', filename: 'unsafe.svg', mimeType: 'image/svg+xml' },
        recipe: BID_DELIVERY_RECIPE_V1,
      }),
    ).toBeNull()

    expect(
      registry.resolveCanvasPlugin({
        file: { id: 'f_aud', area: 'inputs', filename: 'voice.webm', mimeType: 'audio/webm' },
        recipe: BID_DELIVERY_RECIPE_V1,
      }),
    ).toBeNull()

    // 5. Selective pluginIds lets a new vertical app pick a minimal subset
    const slimRegistry = createCanvasRegistry()
    const slim = mountDefaultCanvasPlugins(null, {
      registry: slimRegistry,
      pluginIds: ['doc-canvas', 'media-preview'],
    })
    expect(slim.plugins.map((p: { id: string }) => p.id)).toEqual(['doc-canvas', 'media-preview'])
    expect(
      slimRegistry.resolveCanvasPlugin({
        file: { id: 'f_xls', filename: 'ledger.xlsx' },
        recipe: FINANCE_COPILOT_RECIPE_V1,
      }),
    ).toBeNull()
  })

  it('registers, resolves, and mounts a custom 4th Canvas plugin in workspace-canvas without touching core shell logic', async () => {
    const restoreDom = installMiniDom()
    try {
      const registry = createCanvasRegistry()
      const paneEl = new MiniElement('aside')
      const appEl = new MiniElement('div')
      const splitEl = new MiniElement('div')
      const resizerEl = new MiniElement('div')

      const ctrl = workspaceCanvasMod.createWorkspaceCanvasController({
        appEl,
        splitEl,
        resizerEl,
        paneEl,
        canvasRegistry: registry,
      })
      mountDefaultCanvasPlugins(ctrl, { registry })

      const mountedPayloads: Array<{ fileId: string; filename: string }> = []
      let destroyedCount = 0

      // Register custom 4th vertical plugin via `{ id, match({ file, recipe, capabilities }), priority, register(workspaceCanvas) }`
      registry.registerCanvasPlugin({
        id: 'cad-blueprint-canvas',
        label: '图纸蓝图画布',
        priority: 115,
        capabilities: ['blueprint_preview'],
        defaultChatWidthPct: 35,
        primaryExtensions: ['.dxf', '.blueprint.json'],
        match({ file, recipe }: { file?: { filename?: string }; recipe?: { canvasPluginId?: string } }) {
          const name = String(file?.filename || '').toLowerCase()
          return name.endsWith('.dxf') || (recipe?.canvasPluginId === 'cad-blueprint-canvas' && name.endsWith('.blueprint.json'))
        },
        register(workspaceCanvas: { registerViewer: (v: Record<string, unknown>) => void }) {
          workspaceCanvas.registerViewer({
            id: 'cad-blueprint-viewer',
            pluginId: 'cad-blueprint-canvas',
            priority: 115,
            match: (file: { filename?: string }) => {
              const name = String(file?.filename || '').toLowerCase()
              return name.endsWith('.dxf') || name.endsWith('.blueprint.json')
            },
            mount(container: MiniElement, ctx: { file: { id: string; filename: string } }) {
              mountedPayloads.push({ fileId: ctx.file.id, filename: ctx.file.filename })
              const el = document.createElement('div') as unknown as MiniElement
              el.id = 'custom-cad-canvas-root'
              el.textContent = `CAD_PLUGIN_RENDERED:${ctx.file.filename}`
              container.replaceChildren(el)
              return {
                destroy() {
                  destroyedCount += 1
                },
              }
            },
          })
        },
      })

      const customRecipe = {
        id: 'synthetic-cad-app-v1',
        canvasPluginId: 'cad-blueprint-canvas',
        canvasPolicy: { primaryArtifactFilenames: [] },
        primitives: [{ id: 'billing_credits', enabled: true }],
      }

      expect(registry.listCanvasPlugins().some((p: { id: string }) => p.id === 'cad-blueprint-canvas')).toBe(true)
      expect(
        registry.resolveCanvasPlugin({
          file: { id: 'f_cad', filename: 'floorplan-01.dxf' },
          recipe: customRecipe,
        })?.id,
      ).toBe('cad-blueprint-canvas')

      ctrl.setProjectContext({
        definition: customRecipe,
        project: { id: 'prj_cad_1', title: 'Blueprint Review' },
        files: [
          { id: 'f_notes', area: 'inputs', filename: 'notes.txt', mimeType: 'text/plain', bytes: 64 },
          { id: 'f_cad', area: 'deliverables', filename: 'floorplan-01.dxf', mimeType: 'application/dxf', bytes: 4096 },
        ],
        events: [],
      })

      // Custom plugin extension is automatically treated as previewable & chosen as default open file
      expect(ctrl.getPreviewableFiles().map((f: { id: string }) => f.id)).toContain('f_cad')
      expect(ctrl.getDefaultOpenFile()?.id).toBe('f_cad')

      const opened = await ctrl.openFile('f_cad')
      expect(opened).toBe(true)
      expect(mountedPayloads).toEqual([{ fileId: 'f_cad', filename: 'floorplan-01.dxf' }])
      expect(paneEl.querySelector('#custom-cad-canvas-root')?.textContent).toBe(
        'CAD_PLUGIN_RENDERED:floorplan-01.dxf',
      )

      ctrl.close({ skipFlush: true })
      expect(destroyedCount).toBe(1)

      // Shorthand `mount` descriptor also registers cleanly on the default singleton helpers
      const defaultReg = getDefaultCanvasRegistry()
      registerCanvasPlugin(
        {
          id: 'diagram-shorthand-canvas',
          priority: 112,
          match: ({ file }: { file?: { filename?: string } }) =>
            String(file?.filename || '').toLowerCase().endsWith('.mmd'),
          mount: (container: MiniElement) => {
            container.textContent = 'DIAGRAM_OK'
            return { destroy() {} }
          },
        },
        defaultReg,
      )
      expect(listCanvasPlugins(undefined, defaultReg).some((p: { id: string }) => p.id === 'diagram-shorthand-canvas')).toBe(true)
      expect(
        resolveCanvasPlugin({ file: { id: 'f_mmd', filename: 'flow.mmd' } }, defaultReg)?.id,
      ).toBe('diagram-shorthand-canvas')
      expect(unregisterCanvasPlugin('diagram-shorthand-canvas', defaultReg)).toBe(true)
      expect(createBuiltInCanvasPlugins()).toHaveLength(5)
    } finally {
      restoreDom()
    }
  })
})

describe('Capability-Driven Commerce & Entitlement Kit (`web/kit/commerce-kit.js`)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('drives paid external app chrome, dynamic plan cards, entitlement gates & XSS-safe billing modal', () => {
    const restoreDom = installMiniDom()
    try {
      const caps = resolveCommerceCapabilities(FINANCE_COPILOT_RECIPE_V1, {
        billing: {
          billingMode: 'payg',
          creditsPerYuan: 100,
          topupConfig: { allowDevSimulatedPayment: true, epayEnabled: false },
          monthlyPlans: FINANCE_COPILOT_RECIPE_V1.pricingPolicy?.monthlyPlans,
        },
        me: { authenticated: true, isGuest: false, authMode: 'local_account' },
      })

      expect(caps.billingEnabled).toBe(true)
      expect(caps.isPayg).toBe(true)
      expect(caps.showBillingChrome).toBe(true)
      expect(caps.showQuotaBanner).toBe(true)
      expect(caps.showAccountWalletRow).toBe(true)
      expect(selectBillingTabs(caps).map((t: { id: string }) => t.id)).toEqual([
        'wallet',
        'team',
        'pricing',
      ])

      const planCards = formatPlanCards({
        plans: [
          {
            id: 'starter_pass',
            label: '标准月卡',
            priceCredits: 9900,
            monthlyTokens: 100_000,
            summary: '适合个人高频使用',
          },
          {
            id: 'team_pass',
            label: '团队月卡<img src=x onerror=alert(1)>',
            priceCredits: 39900,
            monthlyTokens: 500_000,
            summary: '多成员共享算力池',
          },
        ],
        activeSubscription: { planId: 'starter_pass' },
        creditsPerYuan: 100,
        canManageActive: true,
        allowSimulated: false,
      })

      expect(planCards).toHaveLength(2)
      expect(planCards[0]).toMatchObject({
        id: 'starter_pass',
        priceFormatted: '¥99 / 月',
        quotaLabel: '含 10万 计费算力',
        isCurrent: true,
        ctaLabel: '余额续费叠加',
        ctaVariant: 'secondary',
      })
      expect(planCards[1]).toMatchObject({
        id: 'team_pass',
        priceFormatted: '¥399 / 月',
        quotaLabel: '含 50万 计费算力',
        isCurrent: false,
        ctaLabel: '余额立即开通',
        ctaVariant: 'primary',
      })

      // Non-admin org member sees disabled plan buttons
      const nonAdminCards = formatPlanCards({
        plans: [{ id: 'p1', label: '月卡', priceCredits: 9900, monthlyTokens: 100_000 }],
        canManageActive: false,
      })
      expect(nonAdminCards[0]?.disabled).toBe(true)
      expect(nonAdminCards[0]?.ctaLabel).toBe('仅企业管理员可开通')

      // Entitlement gate states for paid external app
      const paidProject = { id: 'prj_paid', status: 'in_progress', workflowMode: 'direct' }
      const paidUser = { authenticated: true, isGuest: false, aiAccess: { allowed: true } }

      const warnGate = selectEntitlementGateState({
        definition: BID_DELIVERY_RECIPE_V1,
        me: paidUser,
        project: paidProject,
        usageSummary: { quotaStatus: 'warning', usagePercent: 85, overageMode: 'metered_overage', overageUnitTokens: 10_000, overageCreditsPerUnit: 100 },
      })
      expect(warnGate.gateKind).toBe('quota_warning')
      expect(warnGate.allowed).toBe(true)
      expect(warnGate.showQuotaBanner).toBe(true)
      expect(warnGate.canDownloadAssets).toBe(true)

      const memberBlockGate = selectEntitlementGateState({
        definition: BID_DELIVERY_RECIPE_V1,
        me: paidUser,
        project: paidProject,
        usageSummary: { quotaStatus: 'blocked_member_limit', blocked: true },
      })
      expect(memberBlockGate.gateKind).toBe('quota_blocked_member_limit')
      expect(memberBlockGate.quotaBlocked).toBe(true)
      expect(memberBlockGate.ctaTab).toBe('team')
      expect(memberBlockGate.canDownloadAssets).toBe(true)

      const creditBlockGate = selectEntitlementGateState({
        definition: BID_DELIVERY_RECIPE_V1,
        me: paidUser,
        project: paidProject,
        usageSummary: { quotaStatus: 'blocked_insufficient_credits', blocked: true },
      })
      expect(creditBlockGate.gateKind).toBe('quota_blocked_insufficient_credits')
      expect(creditBlockGate.ctaTab).toBe('wallet')
      expect(creditBlockGate.canDownloadAssets).toBe(true)

      // Render unified billing modal & verify XSS safety on untrusted org/plan names
      const tabsEl = new MiniElement('div')
      const bodyEl = new MiniElement('div')
      billingModalMod.renderUnifiedBillingModal({
        tabsEl,
        bodyEl,
        activeTab: 'wallet',
        definition: FINANCE_COPILOT_RECIPE_V1,
        billing: {
          billingMode: 'payg',
          creditsPerYuan: 100,
          activeAccount: {
            id: 'org_1',
            type: 'organization',
            name: 'ACME <script>alert(1)</script>',
            role: 'owner',
            balanceCredits: 5000,
          },
          accounts: [
            { id: 'org_1', type: 'organization', name: 'ACME <script>alert(1)</script>', role: 'owner', balanceCredits: 5000 },
          ],
          activeWallet: { balanceCredits: 5000, heldCredits: 0 },
          activeLedger: [],
          monthlyPlans: [
            { id: 'p_xss', label: 'Pro <img onerror=alert(1)>', priceCredits: 19900, monthlyTokens: 200_000, summary: '按月抵扣' },
          ],
          topupConfig: { allowDevSimulatedPayment: true, epayEnabled: true },
        },
      })
      expect(tabsEl.querySelectorAll('button')).toHaveLength(3)
      expect(bodyEl.querySelectorAll('script')).toHaveLength(0)
      expect(bodyEl.querySelectorAll('img')).toHaveLength(0)
      expect(bodyEl.textContent).toContain('ACME <script>alert(1)</script>')
      expect(bodyEl.textContent).toContain('Pro <img onerror=alert(1)>')

      // Pricing tab uses safe DOM nodes (zero innerHTML) and keeps 3-layer waterfall heading
      billingModalMod.renderUnifiedBillingModal({
        tabsEl,
        bodyEl,
        activeTab: 'pricing',
        definition: FINANCE_COPILOT_RECIPE_V1,
        billing: {
          billingMode: 'payg',
          creditsPerYuan: 100,
          usageQuotaPolicy: { includedTokensPerProject: 0, overageUnitTokens: 10_000, overageCreditsPerUnit: 100 },
          monthlyPlans: [],
        },
      })
      expect(bodyEl.textContent).toContain('三层自动扣费顺序')
    } finally {
      restoreDom()
    }
  })

  it('cleanly hides all billing and compute chrome for free internal ops apps (`billing_credits` & `model_compute` disabled)', () => {
    const restoreDom = installMiniDom()
    try {
      const caps = resolveCommerceCapabilities(SUPPLY_OPS_RECIPE_V1, {
        me: { authenticated: true, isGuest: false, isOperator: true, name: '值班操作员' },
      })

      expect(caps.billingEnabled).toBe(false)
      expect(caps.modelComputeEnabled).toBe(false)
      expect(caps.billingMode).toBe('disabled')
      expect(caps.showBillingChrome).toBe(false)
      expect(caps.showQuotaBanner).toBe(false)
      expect(caps.showQuotaMeter).toBe(false)
      expect(caps.showAccountWalletRow).toBe(false)
      expect(caps.showComputeTelemetry).toBe(false)
      expect(selectBillingTabs(caps)).toEqual([])

      // Unauthorized guest on operator_shared app -> blocked by operator_auth_required gate
      const guestGate = selectEntitlementGateState({
        definition: SUPPLY_OPS_RECIPE_V1,
        me: { authenticated: true, isGuest: true, isOperator: false },
      })
      expect(guestGate.gateKind).toBe('operator_auth_required')
      expect(guestGate.allowed).toBe(false)
      expect(guestGate.showBillingChrome).toBe(false)

      // Authorized operator -> open, zero billing chrome, never quota-blocked even with stale usage payload
      const opGate = selectEntitlementGateState({
        definition: SUPPLY_OPS_RECIPE_V1,
        me: { authenticated: true, isGuest: false, isOperator: true },
        project: { id: 'prj_ops', status: 'open', workflowMode: 'direct' },
        usageSummary: { quotaStatus: 'blocked_insufficient_credits', blocked: true },
      })
      expect(opGate.gateKind).toBe('open')
      expect(opGate.allowed).toBe(true)
      expect(opGate.quotaBlocked).toBe(false)
      expect(opGate.showQuotaBanner).toBe(false)
      expect(opGate.showBillingChrome).toBe(false)

      // DOM renderers hide billing/quota/wallet chrome completely
      const tabsEl = new MiniElement('div')
      const bodyEl = new MiniElement('div')
      billingModalMod.renderUnifiedBillingModal({
        tabsEl,
        bodyEl,
        activeTab: 'wallet',
        definition: SUPPLY_OPS_RECIPE_V1,
        billing: { billingMode: 'payg', monthlyPlans: [{ id: 'x', label: 'X', priceCredits: 1000, monthlyTokens: 1000 }] },
      })
      expect(tabsEl.childNodes).toHaveLength(0)
      expect(bodyEl.childNodes).toHaveLength(0)

      const bannerEl = new MiniElement('div')
      quotaMod.renderQuotaBanner(bannerEl, {
        definition: SUPPLY_OPS_RECIPE_V1,
        project: { id: 'prj_ops', status: 'open', workflowMode: 'direct' },
        usageSummary: { quotaStatus: 'blocked_insufficient_credits', blocked: true },
      })
      expect(bannerEl.classList.contains('hidden')).toBe(true)
      expect(bannerEl.childNodes).toHaveLength(0)

      const meterEl = new MiniElement('div')
      quotaMod.renderQuotaDrawerSection(meterEl, {
        definition: SUPPLY_OPS_RECIPE_V1,
        project: { id: 'prj_ops', status: 'open', workflowMode: 'direct' },
        usageSummary: { quotaStatus: 'warning', usagePercent: 90, billableTokens: 50000, effectiveIncludedTokens: 55000 },
      })
      expect(meterEl.childNodes).toHaveLength(0)

      const accEl = new MiniElement('div')
      accountDrawerMod.renderAccountSection(accEl, {
        definition: SUPPLY_OPS_RECIPE_V1,
        me: { authenticated: true, isGuest: false, isOperator: true, name: '值班操作员' },
        billing: { activeAccount: { id: 'a1', type: 'personal', balanceCredits: 9999 } },
      })
      expect(accEl.textContent).not.toContain('计费与额度')
      expect(accEl.textContent).not.toContain('余额')
    } finally {
      restoreDom()
    }
  })

  it('handles invited pilot guests (before invite vs redeemed manual_release guest with 0 credits)', () => {
    const restoreDom = installMiniDom()
    try {
      // Uninvited guest -> gated by invite_required
      const uninvited = selectEntitlementGateState({
        definition: BID_DELIVERY_RECIPE_V1,
        me: {
          authenticated: true,
          isGuest: true,
          deliveryReleaseMode: 'manual_release',
          aiAccess: { allowed: false, reason: 'AI_ACCESS_REQUIRES_INVITE' },
        },
        project: { id: 'prj_pilot', status: 'open', workflowMode: 'direct', deliveryReleaseMode: 'manual_release' },
      })
      expect(uninvited.gateKind).toBe('invite_required')
      expect(uninvited.requiresInvite).toBe(true)
      expect(uninvited.canRunAi).toBe(false)
      expect(uninvited.ctaAction).toBe('redeem_invite')

      // Invited pilot guest in manual_release mode with 0 credits -> allowed & never quota-blocked!
      const invited = selectEntitlementGateState({
        definition: BID_DELIVERY_RECIPE_V1,
        me: {
          authenticated: true,
          isGuest: true,
          deliveryReleaseMode: 'manual_release',
          aiAccess: { allowed: true, source: 'invite' },
        },
        project: { id: 'prj_pilot', status: 'open', workflowMode: 'direct', deliveryReleaseMode: 'manual_release' },
        usageSummary: { quotaStatus: 'blocked_insufficient_credits', blocked: true },
      })
      expect(invited.gateKind).toBe('open')
      expect(invited.allowed).toBe(true)
      expect(invited.isInvitedGuest).toBe(true)
      expect(invited.isManualRelease).toBe(true)
      expect(invited.quotaBlocked).toBe(false)
      expect(invited.showQuotaBanner).toBe(false)
      expect(invited.canBindAccount).toBe(true)

      // Quota banner stays hidden for manual_release pilot projects
      const bannerEl = new MiniElement('div')
      quotaMod.renderQuotaBanner(bannerEl, {
        definition: BID_DELIVERY_RECIPE_V1,
        project: { id: 'prj_pilot', status: 'open', workflowMode: 'direct', deliveryReleaseMode: 'manual_release' },
        usageSummary: { quotaStatus: 'blocked_insufficient_credits', blocked: true },
      })
      expect(bannerEl.classList.contains('hidden')).toBe(true)
    } finally {
      restoreDom()
    }
  })

  it('supports Headless Commerce Kit reactive controller, mountable adapters, and SSR-safe Custom Elements', async () => {
    const restoreDom = installMiniDom()
    try {
      const redeemSpy = vi.fn().mockResolvedValue({ aiAccess: { allowed: true, source: 'invite' } })
      const kit = createCommerceKit({
        initialState: {
          definition: FINANCE_COPILOT_RECIPE_V1,
          me: { authenticated: true, isGuest: true, aiAccess: { allowed: false } },
          billing: {
            billingMode: 'payg',
            creditsPerYuan: 100,
            activeAccount: { id: 'p_1', type: 'personal', balanceCredits: 2500 },
            accounts: [{ id: 'p_1', type: 'personal', balanceCredits: 2500 }],
            monthlyPlans: FINANCE_COPILOT_RECIPE_V1.pricingPolicy?.monthlyPlans || [],
          },
        },
        transport: { redeemInviteCode: redeemSpy },
      })

      const updates: string[] = []
      const unsub = kit.subscribe(({ entitlement }: { entitlement: { gateKind: string } }) => {
        updates.push(entitlement.gateKind)
      })

      expect(kit.getEntitlementState().gateKind).toBe('invite_required')
      await kit.actions.redeemInvite('PILOT2026')
      expect(redeemSpy).toHaveBeenCalledWith('PILOT2026')
      expect(kit.getEntitlementState().gateKind).toBe('open')
      expect(updates).toEqual(['open'])

      // Account summary & topbar pill rendering
      const accSummary = selectAccountSummary({
        me: kit.getState().me,
        definition: FINANCE_COPILOT_RECIPE_V1,
        billing: kit.getState().billing,
      })
      expect(accSummary.pillText).toBe('体验账户 · ¥25')
      const pillEl = new MiniElement('span')
      renderCommerceTopbarPill(pillEl, accSummary)
      expect(pillEl.textContent).toBe('体验账户 · ¥25')

      // Team seats selector
      const teamSummary = selectTeamSeatsSummary({
        billing: {
          activeAccount: { id: 'org_9', type: 'organization', name: '星辰团队', role: 'admin', balanceCredits: 10000 },
          accounts: [{ id: 'org_9', type: 'organization', name: '星辰团队', role: 'admin', balanceCredits: 10000 }],
        },
        orgUsage: {
          members: [
            { subject: 'gst_abcdef123456', role: 'member', monthlyTokenLimit: 100000, monthlyTokensUsed: 100000 },
          ],
        },
      })
      expect(teamSummary.isAdmin).toBe(true)
      expect(teamSummary.members[0]?.capReached).toBe(true)
      expect(teamSummary.members[0]?.discreetHandle).toBe('账号尾号 3456')

      // Standalone plan grid mount
      const gridHost = new MiniElement('div')
      const selectedPlans: string[] = []
      renderCommercePlanGrid(gridHost, kit.getPlanCards(), {
        onSelectPlan: (p: { id: string }) => selectedPlans.push(p.id),
      })
      gridHost.querySelector('button')?.click()
      expect(selectedPlans).toHaveLength(1)

      // SSR-safe Custom Elements when customElements is absent
      expect(defineCommerceElements({ registry: null, BaseElement: null })).toMatchObject({
        supported: false,
        defined: [],
      })

      // Custom Elements registration & idempotency with mock registry
      const defs = new Map<string, unknown>()
      const mockRegistry = {
        get: (tag: string) => defs.get(tag),
        define: (tag: string, ctor: unknown) => defs.set(tag, ctor),
      }
      const firstReg = defineCommerceElements({
        registry: mockRegistry,
        BaseElement: MiniElement,
        prefix: 'ar',
      })
      expect(firstReg.supported).toBe(true)
      expect(firstReg.defined).toEqual([
        'ar-quota-banner',
        'ar-billing-modal',
        'ar-account-panel',
        'ar-plan-grid',
      ])
      // Calling again is idempotent
      expect(
        defineCommerceElements({ registry: mockRegistry, BaseElement: MiniElement, prefix: 'ar' }).defined,
      ).toEqual([])

      // Instantiate <ar-plan-grid> custom element & verify event dispatch
      const PlanGridCtor = defs.get('ar-plan-grid') as new () => MiniElement & { data: unknown }
      const ce = new PlanGridCtor()
      const eventsFired: string[] = []
      ce.addEventListener('ar-select-plan', (e: unknown) => {
        const detail = (e as { detail?: { plan?: { id?: string } } }).detail
        if (detail?.plan?.id) eventsFired.push(detail.plan.id)
      })
      ce.data = {
        plans: [{ id: 'ce_plan_1', label: '云端月卡', priceCredits: 5000, monthlyTokens: 50_000, summary: '通用套餐' }],
        creditsPerYuan: 100,
      }
      ce.querySelector('button')?.click()
      expect(eventsFired).toEqual(['ce_plan_1'])

      // Quota surface selector smoke check
      expect(
        selectQuotaSurfaceState({
          definition: BID_DELIVERY_RECIPE_V1,
          project: { id: 'p1', status: 'in_progress' },
          usageSummary: { quotaStatus: 'normal', billableTokens: 100, effectiveIncludedTokens: 50_000 },
        }).banner.visible,
      ).toBe(false)

      unsub()
      kit.destroy()
    } finally {
      restoreDom()
    }
  })

  it('enforces zero hardcoded vertical copy, zero forbidden terms, zero raw innerHTML in kit modules, and preserves all backward-compatible exports', async () => {
    const kitFiles = ['kit/commerce-kit.js', 'kit/canvas-registry.js']
    const forbiddenVerticalCopy = [
      'bid-delivery-v1',
      'finance-copilot-v1',
      'supply-ops-v1',
      '标书',
      '招标',
      '投标',
      '财务',
      '对账',
      '报销',
      '发票',
      '供给',
      '探针',
      '运维',
      '审标拆解员',
      '合规质检',
      '技术主笔',
      '交付统筹',
    ]
    const forbiddenControlTerms = [
      '应用项目',
      '中控台',
      '应用存储资源',
      '可选执行沙箱',
      '执行沙箱',
      '沙箱',
      '本单文件',
    ]

    for (const rel of kitFiles) {
      const src = await readFile(path.join(WEB_DIR, rel), 'utf8')
      for (const term of [...forbiddenVerticalCopy, ...forbiddenControlTerms]) {
        expect(src, `${rel} must not contain "${term}"`).not.toContain(term)
      }
      expect(src, `${rel} must not use raw innerHTML`).not.toContain('.innerHTML')
    }

    // Updated commerce/canvas modules must also remain free of unsafe innerHTML assignments
    for (const rel of [
      'modules/billing-modal.js',
      'modules/account-drawer.js',
      'modules/quota.js',
      'modules/workspace-canvas.js',
    ]) {
      const src = await readFile(path.join(WEB_DIR, rel), 'utf8')
      expect(src, `${rel} must not assign raw .innerHTML`).not.toContain('.innerHTML =')
    }

    // app.js wires both CanvasRegistry and CommerceKit cleanly
    const appSrc = await readFile(path.join(WEB_DIR, 'app.js'), 'utf8')
    expect(appSrc).toContain('createCanvasRegistry')
    expect(appSrc).toContain('mountDefaultCanvasPlugins')
    expect(appSrc).toContain('createCommerceKit')

    // Backward-compatible exports contract
    expect(typeof billingModalMod.renderUnifiedBillingModal).toBe('function')
    expect(typeof accountDrawerMod.renderProjectSwitcher).toBe('function')
    expect(typeof accountDrawerMod.renderQuickUploadView).toBe('function')
    expect(typeof accountDrawerMod.renderAccountSection).toBe('function')
    expect(typeof accountDrawerMod.renderCreditsModalContent).toBe('function')
    expect(typeof accountDrawerMod.renderVaultContent).toBe('function')
    expect(typeof accountDrawerMod.describeSelectedFiles).toBe('function')
    expect(typeof quotaMod.renderQuotaBanner).toBe('function')
    expect(typeof quotaMod.renderQuotaDrawerSection).toBe('function')
    expect(typeof teamOpsMod.deriveTeamState).toBe('function')
    expect(typeof teamOpsMod.renderCoordinatorReceiptCard).toBe('function')
    expect(typeof teamOpsMod.renderLiveTeamBar).toBe('function')
    expect(typeof teamOpsMod.renderLiveOpsFeed).toBe('function')
    expect(typeof teamOpsMod.sanitizeCustomerText).toBe('function')
    expect(typeof teamOpsMod.escapeHtml).toBe('function')
    expect(typeof workspaceCanvasMod.registerCanvasViewer).toBe('function')
    expect(typeof workspaceCanvasMod.createWorkspaceCanvasController).toBe('function')
    expect(typeof workspaceCanvasMod.buildFileCatalog).toBe('function')
    expect(typeof workspaceCanvasMod.buildSpaceTreeSections).toBe('function')
    expect(typeof workspaceCanvasMod.attachGlobalSpaceDropController).toBe('function')
    expect(typeof workspaceCanvasMod.isCanvasPreviewableFile).toBe('function')
    expect(typeof workspaceCanvasMod.showPreExportGuardDialog).toBe('function')
  })
})
