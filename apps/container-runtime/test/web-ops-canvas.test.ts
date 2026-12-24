import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BID_DELIVERY_RECIPE_V1, SUPPLY_OPS_RECIPE_V1 } from '@agentrouter-top/container-protocol'
// @ts-expect-error Untyped browser ESM module tested in Node
import { renderAccountSection, renderProjectSwitcher } from '../web/modules/account-drawer.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { renderInteractiveCard } from '../web/modules/cards.js'
import {
  computeFrontdeskWaiting,
  deriveProjectStatusLabel,
  deriveStageDisplayLabel,
  isBillingEnabled,
  isZeroCostContainer,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/state.js'
import {
  createWorkspaceCanvasController,
  registerCanvasViewer,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/workspace-canvas.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { textDataPreviewViewer } from '../web/modules/viewers/text-data-preview.js'
import {
  detectProbeType,
  filterAndSortVendors,
  normalizeOpsCanvasData,
  opsCanvasViewer,
  registerOpsViewers,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/viewers/ops-canvas-viewer.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..', 'web')

class MiniTextNode {
  nodeType = 3
  textContent: string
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
  href = ''
  target = ''
  rel = ''
  title = ''
  value = ''
  placeholder = ''
  rows = 0
  checked = false
  disabled = false
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, unknown> = { setProperty() {} }
  childNodes: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  classList = new MiniClassList()
  private listeners = new Map<string, Array<(e: unknown) => void>>()
  private _text = ''

  constructor(tagName: string) {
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
  set innerHTML(val: string) {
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
    if (node instanceof MiniElement) {
      node.parentNode = this
    }
    this.childNodes.push(node)
    return node
  }
  remove() {
    if (!this.parentNode) return
    const idx = this.parentNode.childNodes.indexOf(this)
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1)
    this.parentNode = null
  }
  focus() {}
  click() {
    if (this.disabled) return
    const arr = this.listeners.get('click') ?? []
    for (const fn of arr) {
      fn({ preventDefault() {}, stopPropagation() {}, target: this })
    }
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
  dispatchEvent(type: string, evt: Record<string, unknown> = {}) {
    const arr = this.listeners.get(type) ?? []
    for (const fn of arr) {
      fn({ preventDefault() {}, stopPropagation() {}, target: this, ...evt })
    }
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
  const findById = (node: MiniElement, id: string): MiniElement | null => {
    if (node.id === id) return node
    for (const child of node.childNodes) {
      if (child instanceof MiniElement) {
        const hit = findById(child, id)
        if (hit) return hit
      }
    }
    return null
  }
  ;(globalThis as unknown as { document: unknown }).document = {
    body,
    createElement: (tag: string) => new MiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (txt: string) => new MiniTextNode(txt),
    createDocumentFragment: () => new MiniElement('fragment'),
    getElementById: (id: string) => findById(body, id),
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  return () => {
    ;(globalThis as unknown as { document: unknown }).document = prevDoc
  }
}

describe('Pluggable Ops Canvas, Non-Billing Controls & Zero Hardcoded Branching', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('derives non-billing & signal/system event gating cleanly in state.js', () => {
    expect(isBillingEnabled(SUPPLY_OPS_RECIPE_V1)).toBe(false)
    expect(isZeroCostContainer(SUPPLY_OPS_RECIPE_V1)).toBe(true)
    expect(isBillingEnabled(BID_DELIVERY_RECIPE_V1)).toBe(true)
    expect(isZeroCostContainer(BID_DELIVERY_RECIPE_V1)).toBe(false)

    // signal_received & system callback events do not trap frontdesk in waiting state
    expect(
      computeFrontdeskWaiting(
        [
          {
            seq: 1,
            actor: { role: 'system', id: 'signal_intake', name: '外部信号接入' },
            payload: { kind: 'signal_received', eventType: 'supply.channel.degraded.v1' },
          },
          {
            seq: 2,
            actor: { role: 'system', id: 'callback', name: '系统通知' },
            payload: { kind: 'text', body: '已回执', meta: { callbackStatus: 'sent' } },
          },
        ],
        false,
      ),
    ).toBe(false)

    expect(
      deriveStageDisplayLabel(SUPPLY_OPS_RECIPE_V1, {
        status: 'open',
      }),
    ).toBe('待审批')
    expect(
      deriveStageDisplayLabel(SUPPLY_OPS_RECIPE_V1, {
        status: 'in_progress',
        intakeData: { signalCase: { status: 'mitigated' } },
      }),
    ).toBe('已批准')
    expect(
      deriveStageDisplayLabel(SUPPLY_OPS_RECIPE_V1, {
        status: 'completed',
      }),
    ).toBe('已回执')
    expect(
      deriveStageDisplayLabel(SUPPLY_OPS_RECIPE_V1, {
        status: 'completed',
        intakeData: { signalCase: { status: 'recovered_upstream' } },
      }),
    ).toBe('已上游恢复')
    expect(
      deriveProjectStatusLabel({
        status: 'completed',
        intakeData: { signalCase: { status: 'recovered_upstream' } },
      }),
    ).toBe('已上游恢复')
  })

  it('detects all 4 probe types, normalizes ops data, and filters/sorts candidate vendors', () => {
    for (const probeType of [
      'missing_message_stop',
      'fake_streaming_ttft',
      'system_prompt_drop',
      'cache_drop',
    ] as const) {
      const detected = detectProbeType({ latestPayload: { probeType } }, null)
      expect(detected).toBe(probeType)
    }
    expect(detectProbeType({ latestEventType: 'billing.zero_cache_spike.v1' }, null)).toBe('cache_drop')

    const vendors = [
      {
        id: 'v1',
        vendorName: '渠道A-直连',
        inputPrice: 12,
        peakMarginPct: 18,
        offPeakMarginPct: 24,
        realCacheHitPct: 86,
        ttftMs: 420,
        tps: 75,
        promptIntegrityOk: true,
        stopFrameOk: true,
        passedAllProbes: true,
        recommended: true,
      },
      {
        id: 'v2',
        vendorName: '渠道B-低价',
        inputPrice: 7,
        peakMarginPct: 28,
        offPeakMarginPct: 35,
        realCacheHitPct: 12,
        ttftMs: 2800,
        tps: 30,
        promptIntegrityOk: false,
        stopFrameOk: false,
        passedAllProbes: false,
        recommended: false,
      },
      {
        id: 'v3',
        vendorName: '渠道C-备用',
        inputPrice: 10,
        peakMarginPct: 21,
        offPeakMarginPct: 26,
        realCacheHitPct: 68,
        ttftMs: 650,
        tps: 55,
        promptIntegrityOk: true,
        stopFrameOk: true,
        passedAllProbes: true,
        recommended: false,
      },
    ]

    expect(
      filterAndSortVendors(vendors, { onlyPassed: true, sortKey: 'inputPrice', sortDir: 'asc' }).map(
        (v: { id: string }) => v.id,
      ),
    ).toEqual(['v3', 'v1'])

    expect(
      filterAndSortVendors(vendors, { onlyRecommended: true }).map((v: { id: string }) => v.id),
    ).toEqual(['v1'])

    expect(
      filterAndSortVendors(vendors, { searchQuery: '低价' }).map((v: { id: string }) => v.id),
    ).toEqual(['v2'])
  })

  it('mounts opsCanvasViewer, preserves table sort/filter across live updateContext, and supports approve/reject/shadow/recovered_upstream', async () => {
    const restoreDom = installMiniDom()
    try {
      const container = new MiniElement('div')
      const toolbarActionsEl = new MiniElement('div')
      const responses: Array<{ cardId: string; payload: unknown }> = []

      const baseArtifact = {
        signal: {
          probeType: 'fake_streaming_ttft',
          evidence: [{ label: '实测首字', value: '3900 ms', tone: 'critical' }],
        },
        candidateVendors: [
          {
            id: 'v_high',
            vendorName: '高真缓存渠道',
            inputPrice: 14,
            peakMarginPct: 19,
            offPeakMarginPct: 25,
            realCacheHitPct: 91,
            ttftMs: 380,
            tps: 80,
            promptIntegrityOk: true,
            stopFrameOk: true,
            passedAllProbes: true,
            recommended: true,
          },
          {
            id: 'v_cheap',
            vendorName: '低价问题渠道',
            inputPrice: 6,
            peakMarginPct: 30,
            offPeakMarginPct: 36,
            realCacheHitPct: 8,
            ttftMs: 3200,
            tps: 20,
            promptIntegrityOk: false,
            stopFrameOk: false,
            passedAllProbes: false,
            recommended: false,
          },
        ],
        routeDiff: {
          summary: '将 claude-sonnet 流量从 #12 切至 #19',
          diffLines: ['- weight(channel#12) = 100', '+ weight(channel#19) = 100'],
        },
        rollbackPlan: {
          summary: '一键回滚至 #12',
          targetChannelId: 12,
          estimatedRtoSeconds: 15,
          steps: ['恢复 #12 权重 100', '校验探针首字延迟'],
        },
      }

      const initialCtx = {
        definition: SUPPLY_OPS_RECIPE_V1,
        project: {
          id: 'prj_ops_1',
          status: 'open',
          intakeData: {
            signalCase: {
              caseId: 'case_1',
              dedupeKey: 'supply:ch12:fake_streaming_ttft',
              subject: 'channel:12',
              latestEventType: 'supply.channel.degraded.v1',
              severity: 'critical',
              status: 'open',
              occurrenceCount: 1,
              latestTraceId: 'tr_1',
              timeline: [
                { eventId: 'evt_1', eventType: 'supply.channel.degraded.v1', traceId: 'tr_1', occurredAt: '2026-12-24T10:00:00Z', coalesced: false },
              ],
            },
          },
        },
        file: { id: 'f_ops', filename: 'ops-decision.json', area: 'deliverables', bytes: 1024 },
        files: [{ id: 'f_raw', filename: 'probe-signal-001.json', area: 'inputs', bytes: 512 }],
        events: [
          {
            seq: 1,
            actor: { role: 'system', id: 'signal_intake', name: '外部信号接入' },
            createdAt: '2026-12-24T10:00:00Z',
            payload: {
              kind: 'signal_received',
              eventId: 'evt_1',
              eventType: 'supply.channel.degraded.v1',
              source: 'store_detector',
              severity: 'critical',
              subject: 'channel:12',
              dedupeKey: 'supply:ch12:fake_streaming_ttft',
              traceId: 'tr_1',
              occurredAt: '2026-12-24T10:00:00Z',
              caseId: 'case_1',
              coalesced: false,
              occurrenceCount: 1,
              payload: { probeType: 'fake_streaming_ttft' },
            },
          },
          {
            seq: 2,
            actor: { role: 'agent', id: 'ops_lead' },
            createdAt: '2026-12-24T10:01:00Z',
            payload: {
              kind: 'card',
              cardId: 'card_gate_1',
              status: 'open',
              card: {
                type: 'approval_gate',
                title: '切流审批门禁',
                summary: '请确认切流方案',
                scopeItems: [{ label: '切换渠道 #12 -> #19', included: true }],
                delegationLevel: 'approval_always',
                zeroSecretIsolated: true,
                approvalStatus: 'pending',
              },
            },
          },
        ],
        toolbarActionsEl,
        fetchFileText: async () => JSON.stringify(baseArtifact),
        getDownloadUrl: () => '/dl/f_ops',
        respondToCard: async (cardId: string, payload: unknown) => {
          responses.push({ cardId, payload })
        },
      }

      const handle = await opsCanvasViewer.mount(container, initialCtx)
      expect(container.querySelector('#ops-signal-card')).toBeTruthy()
      expect(container.querySelector('#ops-occurrence-count')?.textContent).toContain('共 1 次告警')
      expect(container.querySelectorAll('.ops-vendor-row')).toHaveLength(2)
      expect(container.querySelector('.ops-fail-pill')?.textContent).toBe('探针未通过')
      expect(container.querySelector('.ops-mobile-sortbar')).toBeTruthy()
      expect(container.querySelectorAll('.ops-mobile-sort-chip')).toHaveLength(7)
      expect(container.querySelector('.ops-vendor-row')?.querySelectorAll('td')[1]?.getAttribute('data-label')).toBe('进价')
      expect(container.querySelector('#ops-route-diff')?.textContent).toContain('weight(channel#19)')
      expect(container.querySelector('#ops-rollback-plan')?.textContent).toContain('恢复 #12 权重 100')

      // Toggle filter "仅看通过全部探针" & verify only v_high remains
      const passedToggle = container.querySelector('#ops-filter-passed')!
      passedToggle.checked = true
      passedToggle.dispatchEvent('change', { target: passedToggle })
      expect(container.querySelectorAll('.ops-vendor-row')).toHaveLength(1)

      // Live SSE updateContext increases occurrenceCount to 2 while preserving filter!
      handle.updateContext({
        ...initialCtx,
        project: {
          ...initialCtx.project,
          intakeData: {
            signalCase: {
              ...initialCtx.project.intakeData.signalCase,
              occurrenceCount: 2,
              latestTraceId: 'tr_2',
              timeline: [
                ...initialCtx.project.intakeData.signalCase.timeline,
                { eventId: 'evt_2', eventType: 'supply.channel.degraded.v1', traceId: 'tr_2', occurredAt: '2026-12-24T10:02:00Z', coalesced: true },
              ],
            },
          },
        },
      })
      expect(container.querySelector('#ops-occurrence-count')?.textContent).toContain('共 2 次告警')
      expect(container.querySelectorAll('.ops-tl-row')).toHaveLength(2)
      expect((container.querySelector('#ops-filter-passed') as MiniElement).checked).toBe(true)
      expect(container.querySelectorAll('.ops-vendor-row')).toHaveLength(1)

      // Enter approval reason and click 批准执行
      const reasonEl = container.querySelector('#ops-approval-reason')!
      reasonEl.value = '实测真缓存 91% 达标，批准切换'
      reasonEl.dispatchEvent('input', { target: reasonEl })
      container.querySelector('#btn-ops-approve')!.click()
      await Promise.resolve()
      expect(responses).toEqual([
        { cardId: 'card_gate_1', payload: { action: 'approve', comment: '实测真缓存 91% 达标，批准切换' } },
      ])

      // Shadow mode disables approve button
      handle.updateContext({
        ...initialCtx,
        definition: {
          ...SUPPLY_OPS_RECIPE_V1,
          gatePolicy: { ...SUPPLY_OPS_RECIPE_V1.gatePolicy!, delegationLevel: 'shadow' },
        },
        events: [
          initialCtx.events[0]!,
          {
            ...initialCtx.events[1]!,
            payload: {
              ...initialCtx.events[1]!.payload,
              card: { ...(initialCtx.events[1]!.payload as { card: Record<string, unknown> }).card, delegationLevel: 'shadow' },
            },
          },
        ],
      })
      expect(container.querySelector('#btn-ops-approve')?.disabled).toBe(true)
      expect(container.querySelector('#btn-ops-reject')?.disabled).toBe(false)

      // Recovered upstream supersedes gate & replaces interactive form with read-only audit receipt
      handle.updateContext({
        ...initialCtx,
        project: {
          ...initialCtx.project,
          status: 'completed',
          intakeData: {
            signalCase: {
              ...initialCtx.project.intakeData.signalCase,
              status: 'recovered_upstream',
            },
          },
        },
      })
      expect(container.querySelector('#btn-ops-approve')).toBeNull()
      expect(container.querySelector('#btn-ops-reject')).toBeNull()
      expect(container.querySelector('#ops-approval-reason')).toBeNull()
      expect(container.querySelector('.ops-approval-receipt')).toBeTruthy()
      expect(container.querySelector('#ops-approval-panel')?.textContent).toContain('已上游恢复')
      expect(container.querySelector('#ops-approval-panel')?.textContent).toContain(
        '上游探针已恢复正常，原待审批处置方案已自动归档失效。',
      )
    } finally {
      restoreDom()
    }
  })

  it('matches ops-canvas viewer by pluginId for ops-decision.json while keeping inputs/probe-signal-001.json on textDataPreviewViewer', async () => {
    const restoreDom = installMiniDom()
    try {
      registerOpsViewers(registerCanvasViewer)
      registerCanvasViewer(textDataPreviewViewer)

      const appEl = new MiniElement('div')
      const splitEl = new MiniElement('div')
      const resizerEl = new MiniElement('div')
      const paneEl = new MiniElement('aside')

      const ctrl = createWorkspaceCanvasController({
        appEl,
        splitEl,
        resizerEl,
        paneEl,
      })

      ctrl.setProjectContext({
        definition: SUPPLY_OPS_RECIPE_V1,
        project: {
          id: 'prj_ops_match',
          title: 'Ops Case',
          status: 'open',
          intakeData: { signalCase: { caseId: 'c1', occurrenceCount: 1, latestEventType: 'supply.channel.degraded.v1', severity: 'critical', subject: 'channel:12', dedupeKey: 'k1', latestTraceId: 't1', timeline: [] } },
        },
        files: [
          { id: 'f_probe', area: 'inputs', filename: 'probe-signal-001.json', mimeType: 'application/json', bytes: 120 },
        ],
        events: [],
      })

      // Default open file synthesizes virtual ops-decision.json and opens opsCanvasViewer
      const defaultFile = ctrl.getDefaultOpenFile()
      expect(defaultFile?.filename).toBe('ops-decision.json')
      await ctrl.openFile(defaultFile)
      expect(paneEl.querySelector('#ops-signal-card')).toBeTruthy()

      // Clicking inputs/probe-signal-001.json uses textDataPreviewViewer (raw probe JSON)
      expect(
        opsCanvasViewer.match(
          { id: 'f_probe', area: 'inputs', filename: 'probe-signal-001.json' },
          { definition: SUPPLY_OPS_RECIPE_V1 },
        ),
      ).toBe(false)
      expect(
        textDataPreviewViewer.match({ id: 'f_probe', area: 'inputs', filename: 'probe-signal-001.json' }),
      ).toBe(true)

      // Normalized data check for all 4 probe types
      const norm = normalizeOpsCanvasData({
        definition: SUPPLY_OPS_RECIPE_V1,
        project: {
          id: 'p',
          intakeData: { signalCase: { latestPayload: { probeType: 'system_prompt_drop', dropRatePct: 100 } } },
        },
        events: [],
        files: [],
      })
      expect(norm.signal.probeType).toBe('system_prompt_drop')
      expect(norm.signal.evidence.some((e: { value: string }) => e.value === '100%')).toBe(true)
    } finally {
      restoreDom()
    }
  })

  it('renders non-billing approval_gate card and operator_shared account drawer without payment/guest copy', () => {
    const restoreDom = installMiniDom()
    try {
      let focusCalled = 0
      const cardEl = renderInteractiveCard({
        cardId: 'card_1',
        card: {
          type: 'approval_gate',
          title: '路由切流确认',
          summary: '拟切换至高真缓存渠道',
          scopeItems: [{ label: '禁用问题渠道 #12', detail: 'expectedStatus=1 -> status=2', included: true }],
          delegationLevel: 'approval_always',
          zeroSecretIsolated: true,
          approvalStatus: 'pending',
        },
        isResponded: false,
        project: { id: 'prj_1', status: 'open', workflowMode: 'direct' },
        definition: SUPPLY_OPS_RECIPE_V1,
        events: [],
        credits: null,
        onRespondCard: async () => {},
        onFocusOpsApproval: () => {
          focusCalled += 1
        },
      })
      const cardText = cardEl.textContent
      expect(cardText).toContain('拟变更提案摘要')
      expect(cardText).toContain('Approval-Always · 默认锁定常开')
      expect(cardText).toContain('零生产密钥隔离')
      expect(cardText).toContain('待审批')
      expect(cardText).toContain('在成果画布中审批 →')
      expect(cardText).toContain('expectedStatus=1 → status=2')
      expect(cardEl.querySelector('.is-pending-dot')?.textContent).toBe('•')
      expect(cardText).not.toContain('付款')
      expect(cardText).not.toContain('下单')
      expect(cardText).not.toContain('托管')
      expect(cardText).not.toContain('¥')
      expect(cardEl.querySelector('#btn-ops-approve')).toBeNull()
      cardEl.querySelector('.ops-open-canvas-gate-btn')?.click()
      expect(focusCalled).toBe(1)

      // Post-callback decided card keeps distinct proposal summary without duplicating canvas instructional copy
      const decidedCardEl = renderInteractiveCard({
        cardId: 'card_1',
        card: {
          type: 'approval_gate',
          title: '路由切流确认',
          summary: '探针取证完成，请审核后决定是否放行。',
          scopeItems: [{ label: '禁用问题渠道 #12', included: true }],
          delegationLevel: 'approval_always',
          zeroSecretIsolated: true,
        },
        isResponded: true,
        project: { id: 'prj_1', status: 'completed', workflowMode: 'direct' },
        definition: SUPPLY_OPS_RECIPE_V1,
        events: [
          { seq: 1, actor: { role: 'customer' }, payload: { kind: 'card_response', cardId: 'card_1', action: 'approve' } },
          { seq: 2, actor: { role: 'system' }, payload: { kind: 'text', body: '已回执', meta: { callbackStatus: 'sent' } } },
        ],
        credits: null,
        onRespondCard: async () => {},
      })
      expect(decidedCardEl.textContent).toContain('拟变更提案摘要')
      expect(decidedCardEl.textContent).toContain('已回执')
      expect(decidedCardEl.textContent).toContain('已完成异常取证，建议禁用异常渠道并切换至高真缓存推荐渠道。')
      expect(decidedCardEl.querySelector('.is-done-mark')?.textContent).toBe('✓')
      expect(decidedCardEl.textContent).not.toContain('决定是否放行')

      // Non-billing approval_gate without ops-canvas plugin retains inline approve/reject buttons without payment copy
      const nonPluginCardEl = renderInteractiveCard({
        cardId: 'card_2',
        card: {
          type: 'approval_gate',
          title: '通用审批',
          summary: '非计费容器确认',
          scopeItems: [{ label: '确认执行', included: true }],
        },
        isResponded: false,
        project: { id: 'prj_2', status: 'open', workflowMode: 'direct' },
        definition: { ...SUPPLY_OPS_RECIPE_V1, canvasPluginId: 'generic-inline' },
        events: [],
        credits: null,
        onRespondCard: async () => {},
      })
      expect(nonPluginCardEl.textContent).toContain('批准执行')
      expect(nonPluginCardEl.textContent).toContain('驳回/维持现状')

      const accEl = new MiniElement('div')
      renderAccountSection(accEl, {
        me: { authenticated: false, isGuest: false, authMode: 'local_account' },
        definition: SUPPLY_OPS_RECIPE_V1,
        projects: [],
        credits: null,
        billing: null,
        onBindRegister: async () => {},
        onLogin: async () => {},
        onDevSession: async () => {},
        onLogout: async () => {},
        onOpenCredits: () => {},
      })
      expect(accEl.textContent).toContain('操作员')
      expect(accEl.textContent).not.toContain('体验账户')
      expect(accEl.textContent).not.toContain('计费与额度')

      const switcherEl = new MiniElement('div')
      renderProjectSwitcher(switcherEl, {
        projects: [],
        activeProjectId: null,
        definition: SUPPLY_OPS_RECIPE_V1,
        onRefreshProjects: () => {},
      })
      expect(switcherEl.textContent).toContain('等待外部告警信号接入')
      expect(switcherEl.textContent).not.toContain('老客户快捷上传')
    } finally {
      restoreDom()
    }
  })

  it('has zero hardcoded recipe-id branches and zero forbidden terminology in apps/container-runtime/web/**', async () => {
    const forbidden = ['应用项目', '中控台', '应用存储资源', '可选执行沙箱', '执行沙箱', '沙箱', '本单文件']
    const walk = async (dir: string): Promise<string[]> => {
      const out: string[] = []
      for (const e of await readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name)
        if (e.isDirectory()) {
          if (e.name === 'vendor' || e.name === 'assets') continue
          out.push(...(await walk(full)))
        } else if (/\.(html|js|mjs|css|ts)$/i.test(e.name)) {
          out.push(full)
        }
      }
      return out
    }
    for (const filePath of await walk(WEB_DIR)) {
      const src = await readFile(filePath, 'utf8')
      const rel = path.relative(WEB_DIR, filePath)
      for (const term of forbidden) {
        expect(src, `${rel} must not contain "${term}"`).not.toContain(term)
      }
      expect(src, `${rel} must not hardcode recipe id bid-delivery-v1`).not.toContain('bid-delivery-v1')
      expect(src, `${rel} must not hardcode recipe id supply-ops-v1`).not.toContain('supply-ops-v1')
    }
  })
})
