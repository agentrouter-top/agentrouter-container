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
import { renderStudioStrip } from '../web/modules/studio-status.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { getCleanHeadingText, normalizeMarkdownForDiff } from '../web/modules/viewers/doc-canvas-viewer.js'
import {
  NON_CHAT_EVENT_KINDS,
  computeFrontdeskWaiting,
  isNonChatEventKind,
  isSubstantiveAgentReply,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/state.js'
import {
  deriveTeamState,
  renderCoordinatorReceiptCard,
  renderLiveOpsFeed,
  renderLiveTeamBar,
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

  it('derives generic specialist states, coordinator receipt, QA challenge ops feed, and renders team-ops UI', () => {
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
      expect(derived.specialists.map((s: { role: string }) => s.role)).toEqual([
        'researcher',
        'qa_auditor',
        'lead_author',
      ])
      expect(derived.specialists[2].state).toBe('revising')
      expect(derived.opsFeed).toHaveLength(3)
      expect(derived.canvasActivities).toHaveLength(2)

      // Render coordinator receipt card
      const receiptEl = renderCoordinatorReceiptCard({
        receipt: derived.coordinatorReceipt,
        onJumpToFile: () => {},
      })
      expect(receiptEl.id).toBe('coordinator-receipt-card')
      expect(receiptEl.textContent).toContain('项目总协调')
      expect(receiptEl.textContent).toContain('调度专才协同')

      // Render Live Team Bar and click specialist to jump to targetFileId
      const jumped: string[] = []
      const barEl = document.createElement('div') as unknown as MiniElement
      renderLiveTeamBar(barEl, {
        specialists: derived.specialists,
        sseStatus: 'reconnecting',
        opsCount: derived.opsFeed.length,
        opsExpanded: false,
        onToggleOps: () => {},
        onJumpToFile: (fileId: string) => jumped.push(fileId),
      })
      expect(barEl.textContent).toContain('调研专员')
      expect(barEl.textContent).toContain('打回重写')
      expect(barEl.textContent).toContain('实时通道重连中')
      const clickableChip = barEl.querySelectorAll('.live-team-chip')[2]
      clickableChip?.click()
      expect(jumped).toEqual(['fil_main'])

      // Render expanded Live Ops Feed showing QA rejection + rewrite instruction
      const feedEl = document.createElement('div') as unknown as MiniElement
      renderLiveOpsFeed(feedEl, {
        opsFeed: derived.opsFeed,
        expanded: true,
        onToggleExpand: () => {},
        onJumpToFile: () => {},
      })
      expect(feedEl.textContent).toContain('质检打回')
      expect(feedEl.textContent).toContain('缺少容灾指标数值')
      expect(feedEl.textContent).toContain('补充 RTO 与 RPO 具体指标表')
      // When expanded, redundant summary-bar "收起" button is omitted (single collapse toggle in Live Team Bar)
      expect(feedEl.querySelector('.live-ops-expand-btn')).toBeNull()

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
          files: [
            {
              fileId: 'fil_v2',
              filename: '交付方案.md',
              path: 'v0.2/交付方案.md',
              mimeType: 'text/markdown',
              bytes: 2048,
              sha256: 'a'.repeat(64),
            },
          ],
        },
        onOpenFileInCanvas: (file: unknown, opts: unknown) => openedCalls.push({ file, opts }),
      })

      expect(cardEl.textContent).toContain('协同产出：')
      expect(cardEl.textContent).toContain('方案主笔')
      expect(cardEl.textContent).toContain('合规审查')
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
      'modules/cards.js',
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
})
