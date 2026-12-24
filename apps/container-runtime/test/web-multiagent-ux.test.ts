import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  SSE_RECONNECT_DELAYS_MS,
  computeReconnectDelayMs,
  connectProjectSse,
  getProjectEvents,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/api.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { renderInteractiveCard, resolveCardContributors } from '../web/modules/cards.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { renderQuotaBanner } from '../web/modules/quota.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { renderStudioStrip } from '../web/modules/studio-status.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { getCleanHeadingText, normalizeMarkdownForDiff } from '../web/modules/viewers/doc-canvas-viewer.js'
import {
  NON_CHAT_EVENT_KINDS,
  computeFrontdeskWaiting,
  deriveStageDisplayLabel,
  isNonChatEventKind,
  isSubstantiveAgentReply,
  state as appState,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/state.js'
import {
  deriveTeamState,
  escapeHtml,
  renderCoordinatorReceiptCard,
  renderLiveOpsFeed,
  renderLiveTeamBar,
  sanitizeCustomerText,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/team-ops.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..', 'web')

// Lightweight DOM shim for testing pure DOM renderers in Node Vitest without jsdom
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
  private el: MiniElement
  constructor(el: MiniElement) {
    this.el = el
  }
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
  disabled = false
  checked = false
  value = ''
  placeholder = ''
  rows = 0
  multiple = false
  required = false
  style: Record<string, string> = {}
  dataset: Record<string, string> = {}
  attributes = new Map<string, string>()
  childNodes: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  classList: MiniClassList
  private listeners = new Map<string, Array<(e: unknown) => void>>()
  private _text = ''

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase()
    this.classList = new MiniClassList(this)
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
      if (typeof n === 'string') {
        this.appendChild(new MiniTextNode(n))
      } else {
        this.appendChild(n)
      }
    }
  }
  replaceChildren(...nodes: Array<MiniElement | MiniTextNode | string>) {
    this.childNodes = []
    this._text = ''
    this.append(...nodes)
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    const arr = this.listeners.get(type) ?? []
    arr.push(fn)
    this.listeners.set(type, arr)
  }
  click() {
    const arr = this.listeners.get('click') ?? []
    for (const fn of arr) {
      fn({ preventDefault() {}, stopPropagation() {}, target: this })
    }
  }
  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = []
    const cls = selector.startsWith('.') ? selector.slice(1) : null
    const walk = (node: MiniElement) => {
      for (const child of node.childNodes) {
        if (child instanceof MiniElement) {
          if (cls ? child.classList.contains(cls) : child.tagName.toLowerCase() === selector) {
            out.push(child)
          }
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
  ;(globalThis as unknown as { document: unknown }).document = {
    createElement: (tag: string) => new MiniElement(tag),
    createTextNode: (txt: string) => new MiniTextNode(txt),
  }
  return () => {
    ;(globalThis as unknown as { document: unknown }).document = prevDoc
  }
}

describe('M4 Multi-Agent Frontend Workroom & Canvas UX', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('restricts substantive reply gating strictly to agent text/card/annotation_resolution', () => {
    expect(isSubstantiveAgentReply({ actor: { role: 'agent' }, payload: { kind: 'text' } })).toBe(
      true,
    )
    expect(isSubstantiveAgentReply({ actor: { role: 'agent' }, payload: { kind: 'card' } })).toBe(
      true,
    )
    expect(
      isSubstantiveAgentReply({
        actor: { role: 'agent' },
        payload: { kind: 'annotation_resolution' },
      }),
    ).toBe(true)

    for (const kind of [
      'coordinator_receipt',
      'team_activity',
      'agent_handoff',
      'agent_challenge',
      'canvas_activity',
      'file_updated',
      'milestone',
    ]) {
      expect(isSubstantiveAgentReply({ actor: { role: 'agent' }, payload: { kind } })).toBe(false)
    }
    expect(
      isSubstantiveAgentReply({ actor: { role: 'customer' }, payload: { kind: 'text' } }),
    ).toBe(false)

    for (const nonChatKind of [
      'coordinator_receipt',
      'team_activity',
      'agent_handoff',
      'agent_challenge',
      'canvas_activity',
      'file_updated',
    ]) {
      expect(NON_CHAT_EVENT_KINDS.has(nonChatKind)).toBe(true)
      expect(isNonChatEventKind(nonChatKind)).toBe(true)
    }

    // Waiting stays true across non-chat & milestone events until substantive agent reply arrives
    const eventsBeforeReply = [
      { seq: 1, actor: { role: 'customer' }, payload: { kind: 'text', body: '修改第三章' } },
      { seq: 2, actor: { role: 'agent' }, payload: { kind: 'coordinator_receipt', stage: 'triaging' } },
      { seq: 3, actor: { role: 'agent' }, payload: { kind: 'team_activity', agentRole: 'writer', status: 'working', summary: '改写中' } },
      { seq: 4, actor: { role: 'agent' }, payload: { kind: 'agent_challenge', challengerRole: 'qa', targetRole: 'writer', outcome: 'rejected', issueSummary: '缺参数' } },
      { seq: 5, actor: { role: 'agent' }, payload: { kind: 'canvas_activity', agentRole: 'writer', action: 'editing' } },
      { seq: 6, actor: { role: 'agent' }, payload: { kind: 'file_updated', fileId: 'f2', filename: 'doc.md' } },
      { seq: 7, actor: { role: 'agent' }, payload: { kind: 'milestone', stageId: 'drafting', label: '草稿', status: 'in_progress' } },
    ]
    expect(computeFrontdeskWaiting(eventsBeforeReply, false)).toBe(true)

    const eventsAfterReply = [
      ...eventsBeforeReply,
      { seq: 8, actor: { role: 'agent' }, payload: { kind: 'text', body: '已完成修改并更新新版。' } },
    ]
    expect(computeFrontdeskWaiting(eventsAfterReply, false)).toBe(false)
  })

  it('implements exponential backoff reconnect, mutable cursor updates, and fallback events fetch in api.js', async () => {
    vi.useFakeTimers()

    expect(SSE_RECONNECT_DELAYS_MS).toEqual([1000, 2000, 4000, 8000, 15000, 30000])
    expect(computeReconnectDelayMs(0, () => 0)).toBe(850)
    expect(computeReconnectDelayMs(0, () => 1)).toBe(1000)
    expect(computeReconnectDelayMs(10, () => 1)).toBe(30000)

    const createdUrls: string[] = []
    const instances: MockEventSource[] = []

    class MockEventSource {
      url: string
      readyState = 0
      onopen: (() => void) | null = null
      onerror: ((err: unknown) => void) | null = null
      private listeners = new Map<string, Array<(msg: { data: string }) => void>>()

      constructor(url: string) {
        this.url = url
        createdUrls.push(url)
        instances.push(this)
      }
      addEventListener(name: string, fn: (msg: { data: string }) => void) {
        const list = this.listeners.get(name) ?? []
        list.push(fn)
        this.listeners.set(name, list)
      }
      emit(name: string, payload: unknown) {
        for (const fn of this.listeners.get(name) ?? []) {
          fn({ data: JSON.stringify(payload) })
        }
      }
      close() {
        this.readyState = 2
      }
    }

    const receivedSeqs: number[] = []
    const statuses: string[] = []
    const closeSse = connectProjectSse('prj_1', 5, {
      EventSourceImpl: MockEventSource,
      randomFn: () => 1,
      onStatusChange: (s: string) => statuses.push(s),
      onEvent: (evt: { seq: number }) => receivedSeqs.push(evt.seq),
    })

    expect(createdUrls[0]).toBe('/api/container/v1/projects/prj_1/events/stream?cursor=5&afterSeq=5')
    instances[0]!.onopen?.()
    instances[0]!.emit('project_event', { seq: 9, payload: { kind: 'text', body: 'hi' } })
    expect(receivedSeqs).toEqual([9])
    expect(closeSse.getCursor()).toBe(9)

    // Simulate network drop -> backoff reconnect from updated cursor 9
    instances[0]!.onerror?.(new Error('drop'))
    expect(statuses).toContain('reconnecting')
    expect(instances[0]!.readyState).toBe(2)

    await vi.advanceTimersByTimeAsync(1000)
    expect(createdUrls[1]).toBe('/api/container/v1/projects/prj_1/events/stream?cursor=9&afterSeq=9')

    // Fallback polling cursor advance updates SSE cursor for next reconnect (attempt 1 -> 2000ms)
    closeSse.updateCursor(14)
    expect(closeSse.getCursor()).toBe(14)
    instances[1]!.onerror?.(new Error('drop2'))
    await vi.advanceTimersByTimeAsync(1999)
    expect(createdUrls[2]).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(createdUrls[2]).toBe('/api/container/v1/projects/prj_1/events/stream?cursor=14&afterSeq=14')

    closeSse()
    expect(closeSse.isClosed()).toBe(true)

    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: () => 'application/json' },
      json: async () => ({ projectId: 'prj_1', events: [], lastSeq: 14, hasMore: false }),
    })
    vi.stubGlobal('fetch', fetchSpy)
    await getProjectEvents('prj_1', 14, 50)
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/container/v1/projects/prj_1/events?afterSeq=14&limit=50',
      expect.objectContaining({ credentials: 'same-origin' }),
    )
  })

  it('derives L1/L2 3-tier states, auto-dissolves L1 on substantive reply, and renders denoised team-ops UI', () => {
    const restoreDom = installMiniDom()
    try {
      const genericDefinition = {
        agentProfile: {
          coordinatorLabel: '项目总协调',
          qaLoopEnabled: true,
          specialists: [
            { id: 'researcher', label: '调研专员', tone: 'indigo', canChallenge: false },
            { id: 'qa_auditor', label: '质量审计员', tone: 'reject', canChallenge: true },
            { id: 'lead_author', label: '主撰稿人', tone: 'writing', canChallenge: false },
          ],
        },
      }

      const events = [
        {
          seq: 1,
          actor: { role: 'customer', id: 'u1' },
          createdAt: '2026-12-24T03:00:00.000Z',
          payload: { kind: 'text', body: '请重写第2章架构说明' },
        },
        {
          seq: 2,
          actor: { role: 'agent', id: 'bridge' },
          createdAt: '2026-12-24T03:00:01.000Z',
          payload: { kind: 'coordinator_receipt', stage: 'dispatching', specialistCount: 2, replyToSeq: 1 },
        },
        {
          seq: 3,
          actor: { role: 'agent', id: 'bridge', agentRole: 'lead_author', agentLabel: '主撰稿人' },
          createdAt: '2026-12-24T03:00:02.000Z',
          payload: {
            kind: 'team_activity',
            agentRole: 'lead_author',
            status: 'working',
            targetFileId: 'fil_main',
            targetSection: '第2章 架构说明',
            summary: '正在扩写高可用架构设计',
          },
        },
        {
          seq: 4,
          actor: { role: 'agent', id: 'bridge', agentRole: 'qa_auditor' },
          createdAt: '2026-12-24T03:00:04.000Z',
          payload: {
            kind: 'agent_challenge',
            challengerRole: 'qa_auditor',
            targetRole: 'lead_author',
            outcome: 'rejected',
            severity: 'major',
            round: 1,
            targetFileId: 'fil_main',
            targetSection: '第2章 架构说明',
            issueSummary: '缺少容灾指标数值',
            rewriteInstruction: '补充 RTO 与 RPO 具体指标表',
          },
        },
        {
          seq: 5,
          actor: { role: 'agent', id: 'bridge', agentRole: 'lead_author' },
          createdAt: '2026-12-24T03:00:05.000Z',
          payload: {
            kind: 'canvas_activity',
            agentRole: 'lead_author',
            action: 'editing',
            targetId: 'fil_main',
            filename: '方案正文.md',
            sectionTitle: '第2章 架构说明',
          },
        },
      ]

      const derived = deriveTeamState({
        definition: genericDefinition,
        studioStatus: {
          state: 'running',
          coordinatorStage: 'dispatching',
          specialists: [
            { role: 'researcher', label: '调研专员', state: 'done' },
            { role: 'qa_auditor', label: '质量审计员', state: 'reviewing', targetFileId: 'fil_main' },
            { role: 'lead_author', label: '主撰稿人', state: 'revising', targetFileId: 'fil_main', targetSection: '第2章 架构说明' },
          ],
        },
        events,
        awaitingFrontdesk: true,
      })

      expect(derived.coordinatorReceipt).toBeTruthy()
      expect(derived.coordinatorReceipt.stage).toBe('dispatching')
      expect(derived.coordinatorReceipt.coordinatorLabel).toBe('项目总协调')
      expect(derived.teamworkPhase).toBe('active')
      expect(derived.specialists.map((s: { role: string }) => s.role)).toEqual([
        'researcher',
        'qa_auditor',
        'lead_author',
      ])
      expect(derived.specialists[2].state).toBe('revising')
      // Calm twilight tone for challenger specialist during reviewing (not alarm red)
      expect(derived.specialists[1].tone).toBe('twilight')
      expect(derived.opsFeed).toHaveLength(3)
      expect(derived.canvasActivities).toHaveLength(2)

      // L1 Ephemeral Inline Status: zero 4-step grid, zero ticking timer, clickable jump
      const jumpedFromL1: string[] = []
      const receiptEl = renderCoordinatorReceiptCard({
        receipt: derived.coordinatorReceipt,
        onJumpToFile: (fileId: string) => jumpedFromL1.push(fileId),
      })
      expect(receiptEl.id).toBe('coordinator-receipt-card')
      expect(receiptEl.classList.contains('l1-inline-status')).toBe(true)
      expect(receiptEl.querySelectorAll('.crc-step')).toHaveLength(0)
      expect(receiptEl.querySelectorAll('.crc-stepper')).toHaveLength(0)
      expect(receiptEl.textContent).not.toMatch(/\d+m\s*\d+s|已耗时/)
      expect(receiptEl.textContent).toContain('正在协调')
      receiptEl.querySelector('.l1-status-jump')?.click()
      expect(jumpedFromL1).toEqual(['fil_main'])

      // Regression test for the `7m 29s` frozen card bug:
      // Once latestSubstantiveAgentSeq >= latestCustomerTurnSeq, L1 receipt MUST auto-dissolve to null
      // even if historical coordinator_receipt exists, studioStatus is still running, or stale receipt state remains.
      const eventsWithReply = [
        ...events,
        {
          seq: 6,
          actor: { role: 'agent', id: 'bridge' },
          createdAt: '2026-12-24T03:07:29.000Z',
          payload: { kind: 'text', body: '第2章已按要求重写并更新版本。' },
        },
      ]
      const afterReply = deriveTeamState({
        definition: genericDefinition,
        studioStatus: {
          state: 'running',
          coordinatorStage: 'dispatching',
          specialists: [
            { role: 'lead_author', label: '主撰稿人', state: 'working', targetFileId: 'fil_main' },
          ],
        },
        events: eventsWithReply,
        awaitingFrontdesk: false,
      })
      expect(afterReply.coordinatorReceipt).toBeNull()

      // Even if awaitingFrontdesk flag lingered with a stale non-inFlight receipt started before reply:
      const staleAfterReply = deriveTeamState({
        definition: genericDefinition,
        studioStatus: { state: 'idle' },
        events: eventsWithReply,
        awaitingFrontdesk: true,
        coordinatorReceiptState: {
          stage: 'received',
          inFlight: false,
          startedAt: '2026-12-24T03:00:00.000Z',
        },
      })
      expect(staleAfterReply.coordinatorReceipt).toBeNull()

      // L2 Live Team Bar: hidden with data-l2-state="hidden" when idle with no history
      const barEl = document.createElement('div') as unknown as MiniElement
      const idleRes = renderLiveTeamBar(barEl, {
        specialists: [{ role: 'researcher', label: '调研专员', state: 'idle' }],
        studioStatus: { state: 'idle' },
        opsFeed: [],
        sseStatus: 'connected',
        opsCount: 0,
      })
      expect(idleRes.shouldHide).toBe(true)
      expect(barEl.classList.contains('hidden')).toBe(true)
      expect(barEl.dataset.l2State).toBe('hidden')

      // L2 Active: 1-line summary + unified #btn-toggle-live-ops `协同轨迹 (N)` + clickable jump
      const jumped: string[] = []
      const activeRes = renderLiveTeamBar(barEl, {
        specialists: derived.specialists,
        studioStatus: { state: 'running' },
        opsFeed: derived.opsFeed,
        sseStatus: 'reconnecting',
        opsCount: derived.opsFeed.length,
        opsExpanded: false,
        onToggleOps: () => {},
        onJumpToFile: (fileId: string) => jumped.push(fileId),
      })
      expect(activeRes.shouldHide).toBe(false)
      expect(barEl.classList.contains('hidden')).toBe(false)
      expect(barEl.dataset.l2State).toBe('active')
      expect(barEl.textContent).toContain('2 位专才协同中')
      expect(barEl.textContent).toContain('主撰稿人修订第2章 架构说明')
      expect(barEl.textContent).toContain('复核 1 次')
      expect(barEl.textContent).toContain('实时通道重连中')
      const toggleBtn = barEl.querySelector('.live-ops-toggle-btn')
      expect(toggleBtn?.id).toBe('btn-toggle-live-ops')
      expect(toggleBtn?.textContent).toContain('协同轨迹 (3)')
      barEl.querySelector('.l2-summary-text')?.click()
      expect(jumped).toEqual(['fil_main'])

      // L2 Completed retrospective summary
      const completedRes = renderLiveTeamBar(barEl, {
        specialists: [{ role: 'lead_author', label: '主撰稿人', state: 'done' }],
        studioStatus: { state: 'idle' },
        opsFeed: derived.opsFeed,
        sseStatus: 'connected',
        opsCount: derived.opsFeed.length,
        opsExpanded: false,
        onToggleOps: () => {},
      })
      expect(completedRes.shouldHide).toBe(false)
      expect(barEl.dataset.l2State).toBe('completed')
      expect(barEl.textContent).toContain('已完成协同处理')
      expect(barEl.querySelector('.live-ops-toggle-btn')?.textContent).toContain('查看轨迹 (3)')

      // #live-ops-feed hidden unless expanded: true
      const feedEl = document.createElement('div') as unknown as MiniElement
      renderLiveOpsFeed(feedEl, {
        opsFeed: derived.opsFeed,
        expanded: false,
        onToggleExpand: () => {},
        onJumpToFile: () => {},
      })
      expect(feedEl.classList.contains('hidden')).toBe(true)

      renderLiveOpsFeed(feedEl, {
        opsFeed: derived.opsFeed,
        expanded: true,
        onToggleExpand: () => {},
        onJumpToFile: () => {},
      })
      expect(feedEl.classList.contains('hidden')).toBe(false)
      expect(feedEl.textContent).toContain('协同轨迹 (3)')
      expect(feedEl.textContent).toContain('质检退回')
      expect(feedEl.textContent).toContain('缺少容灾指标数值')
      expect(feedEl.textContent).toContain('补充 RTO 与 RPO 具体指标表')
      expect(feedEl.querySelector('.live-ops-close-btn')).toBeTruthy()

      // Fallback when agentProfile is omitted
      const noProfileDerived = deriveTeamState({
        definition: {},
        studioStatus: null,
        events: [events[2]!],
        awaitingFrontdesk: false,
      })
      expect(noProfileDerived.specialists[0].label).toBe('主撰稿人')

      // Stale canvasActivityByAgent clearing tests:
      // 1) team_activity transitions to done / error clears that specialist's canvasActivity
      const afterDone = deriveTeamState({
        definition: genericDefinition,
        studioStatus: null,
        events: [
          events[4]!, // canvas_activity editing by lead_author
          {
            seq: 6,
            actor: { role: 'agent', id: 'bridge' },
            createdAt: '2026-12-24T03:00:08.000Z',
            payload: { kind: 'team_activity', agentRole: 'lead_author', status: 'done', summary: '完成' },
          },
        ],
      })
      expect(afterDone.canvasActivities).toEqual([])

      // 2) studioStatus.specialists reporting done/idle/error clears canvasActivity even without new canvas_activity(idle)
      const afterSpecIdle = deriveTeamState({
        definition: genericDefinition,
        studioStatus: {
          state: 'running',
          specialists: [
            { role: 'lead_author', label: '主撰稿人', state: 'done' },
            { role: 'qa_auditor', label: '质量审计员', state: 'reviewing', targetFileId: 'fil_main' },
          ],
        },
        events: [events[4]!],
      })
      expect(afterSpecIdle.canvasActivities.map((a: { agentRole: string }) => a.agentRole)).toEqual([
        'qa_auditor',
      ])

      // 3) studioStatus.state === 'idle' clears all canvasActivities
      const afterWaveIdle = deriveTeamState({
        definition: genericDefinition,
        studioStatus: { state: 'idle' },
        events: [events[4]!],
      })
      expect(afterWaveIdle.canvasActivities).toEqual([])
    } finally {
      restoreDom()
    }
  })

  it('sanitizes customer-visible text against internal IDs, workspace paths, Wave/Safety-net/MCP leaks and role slugs', () => {
    const fileMap = new Map([['fil_a1b2c3-d4', '智慧园区运维技术标.md']])
    const raw =
      'Safety-net: customer requested revisions/analysis on existing project artifacts — Wave w_99 specialists completed. Merge outputs from working/specialists/tech_writer/ch3.md into deliverables/v0.2/fil_a1b2c3-d4 and publish via container_publish_deliverables (`tech_writer`), `bid_analyst`.'

    const cleaned = sanitizeCustomerText(raw, { fileMap })
    expect(cleaned).not.toContain('Safety-net')
    expect(cleaned).not.toContain('Wave')
    expect(cleaned).not.toContain('working/specialists')
    expect(cleaned).not.toContain('deliverables/')
    expect(cleaned).not.toContain('fil_a1b2c3-d4')
    expect(cleaned).not.toContain('container_publish_deliverables')
    expect(cleaned).not.toContain('tech_writer')
    expect(cleaned).not.toContain('bid_analyst')
    expect(cleaned).not.toContain('.md')
    expect(cleaned).toContain('智慧园区运维技术标')

    expect(sanitizeCustomerText('已更新 inputs/需求说明.md 与 fil_unmapped999')).toBe(
      '已更新 需求说明 与 当前文档',
    )

    // Stage 3 Polish: preserves \n\n paragraphs & \n list indentation while stripping ann_...,
    // file:///..., inputs/, v0.1/, and mapping primary_deliverable / qa_report / delivery_lead
    const definition = {
      agentProfile: {
        specialists: [{ id: 'delivery_lead', label: '交付总负责人' }],
      },
    }
    const multilineRaw = [
      '请查看 primary_deliverable 与 `qa_report`（由 `delivery_lead` 汇总）：',
      '',
      '- 已核对 file:///C:/tmp/inputs/招标要求.md 中的评分项',
      '  - 处理批注 ann_9918_xyz 与 inputs/补充清单.md',
      '  - 参考 v0.1/智慧园区运维技术标_范本.md 更新至 v1.0',
      '',
      '后续如有疑问请随时告知。',
    ].join('\n')

    const multilineCleaned = sanitizeCustomerText(multilineRaw, { definition })
    expect(multilineCleaned).toContain('主交付文件')
    expect(multilineCleaned).toContain('质量核验报告')
    expect(multilineCleaned).toContain('交付总负责人')
    expect(multilineCleaned).not.toContain('primary_deliverable')
    expect(multilineCleaned).not.toContain('qa_report')
    expect(multilineCleaned).not.toContain('delivery_lead')
    expect(multilineCleaned).not.toContain('ann_9918_xyz')
    expect(multilineCleaned).not.toContain('file:///')
    expect(multilineCleaned).not.toContain('inputs/')
    expect(multilineCleaned).not.toContain('v0.1/')
    expect(multilineCleaned).toContain('v1.0')
    expect(multilineCleaned).toContain('\n\n- 已核对 招标要求 中的评分项\n  - 处理批注 与 补充清单\n  - 参考 智慧园区运维技术标_范本 更新至 v1.0\n\n后续如有疑问请随时告知。')

    // Final Micro-Polish: strips contradictory free-trial phrases when container is PAYG
    const paygDef = { pricingPolicy: { billingMode: 'payg' } }
    expect(sanitizeCustomerText('已完成协同（当前内测期免费 ¥0）', { definition: paygDef })).toBe(
      '已完成协同',
    )
    expect(sanitizeCustomerText('内测体验期免费 ¥0 · 已交付', { definition: paygDef })).toBe(
      '· 已交付',
    )
  })

  it('prioritizes terminal/delivered/awaiting stage labels ahead of stale currentStageId in deriveStageDisplayLabel()', () => {
    const definition = {
      stages: [
        { id: 'intake', label: '文件接收' },
        { id: 'drafting', label: '全稿编制' },
      ],
    }

    expect(
      deriveStageDisplayLabel(definition, {
        id: 'p1',
        status: 'delivered',
        currentStageId: 'intake',
      }),
    ).toBe('成稿待验收')
    expect(
      deriveStageDisplayLabel(definition, {
        id: 'p2',
        status: 'delivered',
        currentStageId: 'drafting',
      }),
    ).toBe('成稿待验收')
    expect(
      deriveStageDisplayLabel(definition, {
        id: 'p3',
        status: 'awaiting_customer',
        currentStageId: 'intake',
      }),
    ).toBe('待确认')
    expect(
      deriveStageDisplayLabel(definition, {
        id: 'p4',
        status: 'completed',
        currentStageId: 'intake',
      }),
    ).toBe('已完成交付')
    expect(
      deriveStageDisplayLabel(definition, {
        id: 'p5',
        status: 'cancelled',
        currentStageId: 'drafting',
      }),
    ).toBe('已取消')
    expect(
      deriveStageDisplayLabel(definition, {
        id: 'p6',
        purgedAt: '2026-12-24T00:00:00.000Z',
        status: 'delivered',
        currentStageId: 'intake',
      }),
    ).toBe('已清理')
    expect(
      deriveStageDisplayLabel(definition, {
        id: 'p7',
        status: 'in_progress',
        currentStageId: 'intake',
        studioStatus: { state: 'running' },
      }),
    ).toBe('全稿编制')

    // Stage 3 Polish: fresh active v0.1 starter project -> '待完善' (NOT '成稿待验收'),
    // whereas post-starter v1.0+ deliverables -> '成稿待验收'
    const prevActiveId = appState.activeProjectId
    try {
      const starterProj = {
        id: 'p_starter_v01',
        status: 'in_progress',
        workflowMode: 'direct',
        currentStageId: 'intake',
        intakeData: { entry: 'template_first', starterTemplateFileId: 'fil_v01' },
      }
      const starterFiles = [
        {
          id: 'fil_v01',
          area: 'deliverables',
          version: 'v0.1',
          path: 'v0.1/智慧园区运维技术标_范本.md',
          filename: '智慧园区运维技术标_范本.md',
        },
      ]
      appState.activeProjectId = starterProj.id
      expect(deriveStageDisplayLabel(definition, starterProj, starterFiles)).toBe('待完善')

      const v10Files = [
        ...starterFiles,
        {
          id: 'fil_v10',
          area: 'deliverables',
          version: 'v1.0',
          path: 'v1.0/智慧园区运维技术标.md',
          filename: '智慧园区运维技术标.md',
        },
      ]
      expect(deriveStageDisplayLabel(definition, starterProj, v10Files)).toBe('成稿待验收')
    } finally {
      appState.activeProjectId = prevActiveId
    }
  })

  it('renders #quota-banner ONLY on warning or blocked_* states and hides it in healthy normal/PAYG states', () => {
    const restoreDom = installMiniDom()
    try {
      const bannerEl = document.createElement('div') as unknown as MiniElement
      const baseProject = { id: 'prj_q1', status: 'in_progress', workflowMode: 'direct' }

      // Healthy normal state -> hidden
      renderQuotaBanner(bannerEl, {
        project: baseProject,
        usageSummary: { quotaStatus: 'normal', billingMode: 'outcome', billableTokens: 1200, effectiveIncludedTokens: 50_000, usagePercent: 2 },
      })
      expect(bannerEl.classList.contains('hidden')).toBe(true)
      expect(bannerEl.dataset.state).toBe('normal')
      expect(bannerEl.getAttribute('aria-hidden')).toBe('true')

      // Healthy PAYG / metered state -> hidden
      renderQuotaBanner(bannerEl, {
        project: baseProject,
        usageSummary: { quotaStatus: 'metered_overage', billingMode: 'payg', billableTokens: 12_000, overageCreditsCharged: 120 },
      })
      expect(bannerEl.classList.contains('hidden')).toBe(true)

      // Warning (>= 80%) -> visible
      renderQuotaBanner(bannerEl, {
        project: baseProject,
        usageSummary: { quotaStatus: 'warning', usagePercent: 85, overageMode: 'metered_overage', overageUnitTokens: 10_000, overageCreditsPerUnit: 100 },
      })
      expect(bannerEl.classList.contains('hidden')).toBe(false)
      expect(bannerEl.dataset.state).toBe('warning')
      expect(bannerEl.textContent).toContain('85%')

      // Blocked states -> visible
      for (const [quotaStatus, expectedText] of [
        ['blocked_insufficient_credits', '余额不足请充值'],
        ['blocked_member_limit', '个人月限额已达上限'],
        ['blocked_hard_cap', '本项目算力额度已用完'],
      ] as const) {
        renderQuotaBanner(bannerEl, {
          project: baseProject,
          usageSummary: { quotaStatus, blocked: true },
        })
        expect(bannerEl.classList.contains('hidden')).toBe(false)
        expect(bannerEl.dataset.state).toBe(quotaStatus === 'blocked_hard_cap' ? 'blocked' : 'blocked')
        expect(bannerEl.textContent).toContain(expectedText)
      }

      // Closed project -> hidden even if usage was warning
      renderQuotaBanner(bannerEl, {
        project: { id: 'prj_q2', status: 'completed', workflowMode: 'direct' },
        usageSummary: { quotaStatus: 'warning', usagePercent: 90 },
      })
      expect(bannerEl.classList.contains('hidden')).toBe(true)
    } finally {
      restoreDom()
    }
  })

  it('strips canvas-heading-agent-badge in getCleanHeadingText and avoids duplicate prefix in studio strip', () => {
    const restoreDom = installMiniDom()
    try {
      const h2 = document.createElement('h2') as unknown as MiniElement
      h2.appendChild(new MiniTextNode('2. 故障分级与 SLA 响应矩阵'))
      const badge = document.createElement('span') as unknown as MiniElement
      badge.className = 'canvas-heading-agent-badge'
      badge.textContent = '技术主笔 · 正在修订'
      h2.appendChild(badge)
      expect(getCleanHeadingText(h2)).toBe('2. 故障分级与 SLA 响应矩阵')

      const stripEl = document.createElement('div') as unknown as MiniElement
      renderStudioStrip(stripEl, {
        project: { id: 'prj_1', workflowMode: 'direct', status: 'in_progress' },
        definition: { stages: [{ id: 'drafting', label: '全稿编制' }] },
        studioStatus: {
          state: 'running',
          taskType: 'multiagent_wave',
          specialists: [
            { role: 'a', label: 'A', state: 'working' },
            { role: 'b', label: 'B', state: 'reviewing' },
          ],
        },
      })
      const titleText = stripEl.querySelector('.studio-strip-title')?.textContent || ''
      expect(titleText).toContain('后台工作室制作中')
      expect(titleText.match(/后台工作室/g)?.length ?? 0).toBe(1)

      // ProseMirror ordered-list escape noise normalization in red/green diff
      const rawEscaped = '## 1\\. 总览与目标\n1\\. 第一项响应\n2\\. 第二项响应\n正文保留 2026\\.1'
      expect(normalizeMarkdownForDiff(rawEscaped)).toBe(
        '## 1. 总览与目标\n1. 第一项响应\n2. 第二项响应\n正文保留 2026\\.1',
      )
    } finally {
      restoreDom()
    }
  })

  it('derives specialist attribution badges and diff quick-jump button in cards.js', () => {
    const restoreDom = installMiniDom()
    try {
      const definition = {
        agentProfile: {
          specialists: [
            { id: 'writer_a', label: '方案主笔', tone: 'writing' },
            { id: 'qa_b', label: '合规审查', tone: 'reject' },
          ],
        },
      }
      const events = [
        {
          seq: 1,
          actor: { role: 'agent', id: 'w1', waveId: 'wave_1' },
          payload: {
            kind: 'team_activity',
            agentRole: 'writer_a',
            status: 'done',
            waveId: 'wave_1',
            summary: '完成修订',
          },
        },
        {
          seq: 2,
          actor: { role: 'agent', id: 'w2', waveId: 'wave_1' },
          payload: {
            kind: 'agent_challenge',
            challengerRole: 'qa_b',
            targetRole: 'writer_a',
            outcome: 'verified',
            waveId: 'wave_1',
            issueSummary: '核验通过',
          },
        },
        {
          seq: 3,
          actor: { role: 'agent', id: 'w3' },
          payload: {
            kind: 'file_updated',
            fileId: 'fil_v2',
            filename: '交付方案.md',
            previousFileId: 'fil_v1',
            version: 'v0.2',
          },
        },
      ]

      const resolved = resolveCardContributors({
        card: { type: 'deliverable_bundle' },
        actor: { role: 'agent', id: 'w3', waveId: 'wave_1' },
        eventSeq: 4,
        events,
        definition,
      })
      expect(resolved.map((r: { label: string }) => r.label)).toEqual(['方案主笔', '合规审查'])

      const openedCalls: Array<{ file: unknown; opts: unknown }> = []
      const cardEl = renderInteractiveCard({
        cardId: 'card_deliv_1',
        eventSeq: 4,
        actor: { role: 'agent', id: 'w3', waveId: 'wave_1' },
        isResponded: false,
        project: { id: 'prj_1', status: 'delivered', workflowMode: 'direct' },
        definition,
        events,
        credits: null,
        card: {
          type: 'deliverable_bundle',
          version: 'v0.2',
          title: '交付成稿包 v0.2',
          summary: '已完成修订',
          revisionNumber: 1,
          placeholderCount: 3,
          files: [
            {
              fileId: 'fil_v2',
              filename: '交付方案.md',
              path: 'v0.2/交付方案.md',
              mimeType: 'text/markdown',
              bytes: 2048,
              sha256: 'a'.repeat(64),
              placeholderCount: 3,
            },
          ],
        },
        onOpenFileInCanvas: (file: unknown, opts: unknown) => openedCalls.push({ file, opts }),
      })

      const contribDetails = cardEl.querySelector('.card-contributors-details')
      expect(contribDetails).toBeTruthy()
      expect(contribDetails?.tagName).toBe('DETAILS')
      expect(contribDetails?.textContent).toContain('协作详情（2 位专才参与）')
      expect(cardEl.textContent).toContain('协同产出：')
      expect(cardEl.textContent).toContain('方案主笔')
      expect(cardEl.textContent).toContain('合规审查')
      const placeholderNotice = cardEl.querySelector('.deliverable-placeholder-notice')
      expect(placeholderNotice?.textContent).toContain('3 处待完善项')
      const diffBtn = cardEl.querySelector('.deliverable-diff-btn')
      expect(diffBtn).toBeTruthy()
      diffBtn?.click()
      expect(openedCalls[0]?.opts).toEqual({ diff: true })
    } finally {
      restoreDom()
    }
  })

  it('contains zero hardcoded domain specialist names in generic workroom modules and keeps persistent retry in app.js/index.html', async () => {
    const genericModules = [
      'app.js',
      'modules/studio-status.js',
      'modules/team-ops.js',
      'modules/workspace-canvas.js',
      'modules/viewers/doc-canvas-viewer.js',
      'modules/viewers/image-preview.js',
      'modules/viewers/text-data-preview.js',
      'modules/cards.js',
      'modules/quota.js',
    ]
    const hardcodedBidSpecialists = ['审标拆解员', '合规质检', '技术主笔', '交付统筹']
    for (const rel of genericModules) {
      const src = await readFile(path.join(WEB_DIR, rel), 'utf8')
      for (const term of hardcodedBidSpecialists) {
        expect(src, `${rel} must not hardcode "${term}"`).not.toContain(term)
      }
    }

    const [appJs, indexHtml] = await Promise.all([
      readFile(path.join(WEB_DIR, 'app.js'), 'utf8'),
      readFile(path.join(WEB_DIR, 'index.html'), 'utf8'),
    ])

    expect(indexHtml).toContain('id="live-team-bar"')
    expect(indexHtml).toContain('id="live-ops-feed"')
    expect(indexHtml).toContain('id="composer-retry-bar"')
    expect(appJs).toContain('isSubstantiveAgentReply')
    expect(appJs).toContain('refreshActiveProjectMeta({ syncEvents: true })')
    expect(appJs).toContain('重新发送')
    expect(appJs).toContain('放弃')
  })

  it('treats subagent_tree as non-chat telemetry, keeps L0/L1 quiet, and renders sanitized tree inside L2+ expandable ops feed', () => {
    // 1. NON_CHAT_EVENT_KINDS & frontdesk waiting gating
    expect(NON_CHAT_EVENT_KINDS.has('subagent_tree')).toBe(true)
    expect(isNonChatEventKind('subagent_tree')).toBe(true)
    expect(
      isSubstantiveAgentReply({ actor: { role: 'agent' }, payload: { kind: 'subagent_tree' } }),
    ).toBe(false)

    const eventsWithTree = [
      { seq: 1, actor: { role: 'customer', id: 'u1' }, payload: { kind: 'text', body: '核查上游波动' } },
      {
        seq: 2,
        actor: { role: 'agent', id: 'bridge' },
        createdAt: '2026-12-24T04:00:01.000Z',
        payload: {
          kind: 'subagent_tree',
          rootConversationId: 'conv_root',
          tier: 'L2',
          totalNodes: 3,
          truncated: false,
          summary: '已启动子协作节点排查 C:\\Users\\ops\\secret.log 与 沙箱 节点 <think>internal</think>',
          nodes: [
            {
              conversationId: 'conv_root',
              parentConversationId: null,
              role: '主控协调',
              model: 'claude-sonnet-4-5',
              depth: 0,
              status: 'done',
              stepCount: 2,
              inputTokens: 1200,
              cacheReadTokens: 300,
              outputTokens: 450,
              toolNames: ['read_file', 'container_post_message'],
            },
            {
              conversationId: 'conv_child_1',
              parentConversationId: 'conv_root',
              role: '日志取证<script>alert(1)</script>',
              model: 'gemini-2.5-pro',
              depth: 1,
              status: 'running',
              stepCount: 3,
              inputTokens: 2000,
              cacheReadTokens: 0,
              outputTokens: 500,
              toolNames: ['search_logs', 'C:\\Users\\admin\\key.pem', '沙箱探针'],
            },
            {
              conversationId: 'conv_deep_6',
              parentConversationId: 'conv_child_1',
              role: '深度核验员',
              depth: 7,
              status: 'error',
              stepCount: 1,
              inputTokens: 0,
              cacheReadTokens: 0,
              outputTokens: 0,
              toolNames: ['probe_channel'],
            },
          ],
        },
      },
    ]

    expect(computeFrontdeskWaiting(eventsWithTree, false)).toBe(true)
    expect(
      computeFrontdeskWaiting(
        [
          ...eventsWithTree,
          { seq: 3, actor: { role: 'agent', id: 'bridge' }, payload: { kind: 'text', body: '已完成核查。' } },
        ],
        false,
      ),
    ).toBe(false)

    // 2. bid-delivery-v1 (L1) & L0 & omitted profile completely ignore subagent_tree
    for (const def of [
      { id: 'bid-delivery-v1', agentProfile: { cliStreamProfile: { tier: 'L1' } } },
      { id: 'bid-delivery-v1', agentProfile: {} },
      { id: 'minimal-v1', agentProfile: { cliStreamProfile: { tier: 'L0' } } },
    ]) {
      const l1Derived = deriveTeamState({
        definition: def,
        studioStatus: { state: 'idle' },
        events: eventsWithTree,
      })
      expect(l1Derived.subagentTree).toBeNull()
      expect(l1Derived.opsFeed).toEqual([])
      expect(l1Derived.teamworkPhase).toBe('idle')
    }

    // 3. supply-ops-v1 (L2) captures subagent_tree and renders restrained tree in expanded ops feed
    const restoreDom = installMiniDom()
    try {
      const l2Definition = {
        id: 'supply-ops-v1',
        agentProfile: {
          coordinatorLabel: '运维交付总控',
          cliStreamProfile: { tier: 'L2' },
          specialists: [
            { id: 'log_forensics', label: '日志取证员', tone: 'indigo' },
          ],
        },
      }
      const l2Derived = deriveTeamState({
        definition: l2Definition,
        studioStatus: { state: 'running' },
        events: eventsWithTree,
      })

      expect(l2Derived.subagentTree).toBeTruthy()
      expect(l2Derived.subagentTree.totalNodes).toBe(3)
      expect(l2Derived.subagentTree.nodes).toHaveLength(3)
      expect(l2Derived.subagentTree.summary).not.toContain('沙箱')
      expect(l2Derived.subagentTree.summary).not.toContain('C:\\Users')
      expect(l2Derived.subagentTree.summary).not.toContain('<think>')

      const barEl = document.createElement('div') as unknown as MiniElement
      const barRes = renderLiveTeamBar(barEl, {
        specialists: l2Derived.specialists,
        studioStatus: { state: 'running' },
        opsFeed: l2Derived.opsFeed,
        subagentTree: l2Derived.subagentTree,
        opsCount: l2Derived.opsFeed.length,
        opsExpanded: false,
        onToggleOps: () => {},
      })
      expect(barRes.shouldHide).toBe(false)
      const toggleBtn = barEl.querySelector('.live-ops-toggle-btn')
      expect(toggleBtn?.id).toBe('btn-toggle-live-ops')

      const feedEl = document.createElement('div') as unknown as MiniElement
      // Hidden when collapsed
      renderLiveOpsFeed(feedEl, {
        opsFeed: l2Derived.opsFeed,
        subagentTree: l2Derived.subagentTree,
        expanded: false,
        onToggleExpand: () => {},
      })
      expect(feedEl.classList.contains('hidden')).toBe(true)

      // Visible when expanded
      renderLiveOpsFeed(feedEl, {
        opsFeed: l2Derived.opsFeed,
        subagentTree: l2Derived.subagentTree,
        expanded: true,
        onToggleExpand: () => {},
      })
      expect(feedEl.classList.contains('hidden')).toBe(false)
      expect(feedEl.textContent).toContain('子协作链路')
      expect(feedEl.textContent).toContain('3 节点')
      expect(feedEl.textContent).toContain('主控协调')
      expect(feedEl.textContent).toContain('claude-sonnet-4-5')
      expect(feedEl.textContent).toContain('1.9k tokens')
      expect(feedEl.textContent).toContain('2.5k tokens')
      expect(feedEl.textContent).toContain('read_file')
      expect(feedEl.textContent).toContain('probe_channel')

      // Depth indentation is clamped at 4
      const nodeEls = feedEl.querySelectorAll('.team-subagent-tree-node')
      expect(nodeEls).toHaveLength(3)
      expect(nodeEls[0]?.dataset.depth).toBe('0')
      expect(nodeEls[1]?.dataset.depth).toBe('1')
      expect(nodeEls[2]?.dataset.depth).toBe('4')

      // XSS safety: <script> was never parsed into an element; escapeHtml escapes tags
      expect(feedEl.querySelectorAll('script')).toHaveLength(0)
      expect(escapeHtml('<script>alert(1)</script>')).toBe('&lt;script&gt;alert(1)&lt;/script&gt;')

      // Zero forbidden terms or raw paths or internal MCP names in rendered output
      const renderedText = feedEl.textContent
      for (const forbidden of [
        '沙箱',
        '本单文件',
        '应用项目',
        '中控台',
        '应用存储资源',
        '执行沙箱',
        'C:\\Users',
        'container_post_message',
        '<think>',
      ]) {
        expect(renderedText).not.toContain(forbidden)
      }
    } finally {
      restoreDom()
    }
  })
})
