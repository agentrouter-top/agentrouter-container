import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  createTeamBoardKit,
  deriveTeamBoardModel,
  renderCollaborationModePill,
  renderLiveActivityTrace,
  renderTeamBoardDrawer,
  renderTeamBoardTicker,
  sanitizeTeamBoardText,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/kit/team-board-kit.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { deriveTeamState, sanitizeCustomerText } from '../web/modules/team-ops.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { hydrateV5EventIntoState } from '../web/modules/state/telemetry-hydrate.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { extractInlineActionBeat } from '../web/kit/elements/waterfall-feed.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { tickLiveActivityElapsed } from '../web/kit/elements/activity-trace.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createCommerceKit } from '../web/kit/commerce-kit.js'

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
  title = ''
  disabled = false
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  childNodes: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  classList = new MiniClassList()
  private listeners = new Map<string, Array<(e: unknown) => void>>()

  get firstChild(): MiniElement | MiniTextNode | null {
    return this.childNodes[0] ?? null
  }

  constructor(tagName = 'DIV') {
    this.tagName = tagName.toUpperCase()
  }
  get className() {
    return this.classList.toString()
  }
  set className(val: string) {
    this.classList.syncFromString(val)
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('')
  }
  set textContent(val: string) {
    this.childNodes = []
    if (val) this.appendChild(new MiniTextNode(val))
  }
  setAttribute(name: string, val: string) {
    this.attributes.set(name, String(val))
    if (name === 'id') this.id = String(val)
    if (name === 'class') this.classList.syncFromString(String(val))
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
      if (typeof n === 'string') this.appendChild(new MiniTextNode(n))
      else if (n) this.appendChild(n)
    }
  }
  replaceChildren(...nodes: Array<MiniElement | MiniTextNode | string>) {
    this.childNodes = []
    this.append(...nodes)
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    const arr = this.listeners.get(type) ?? []
    arr.push(fn)
    this.listeners.set(type, arr)
  }
  click() {
    const arr = this.listeners.get('click') ?? []
    for (const fn of arr) fn({ target: this, currentTarget: this, preventDefault() {} })
  }
  findAll(predicate: (el: MiniElement) => boolean): MiniElement[] {
    const out: MiniElement[] = []
    const walk = (node: MiniElement) => {
      if (predicate(node)) out.push(node)
      for (const ch of node.childNodes) {
        if (ch instanceof MiniElement) walk(ch)
      }
    }
    walk(this)
    return out
  }
  queryById(id: string): MiniElement | null {
    return this.findAll((el) => el.id === id)[0] ?? null
  }
  queryByClass(cls: string): MiniElement[] {
    return this.findAll((el) => el.classList.contains(cls))
  }
}

const origDocument = globalThis.document

function installMiniDom() {
  ;(globalThis as unknown as { document: unknown }).document = {
    createElement: (tag: string) => new MiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (text: string) => new MiniTextNode(text),
  }
}

afterEach(() => {
  ;(globalThis as unknown as { document: unknown }).document = origDocument
})

describe('Team Board Kit (web/kit/team-board-kit.js + team-board.css)', () => {
  it('enforces zero innerHTML/XSS sinks, zero hardcoded plan names, and CSS hygiene', async () => {
    const jsSrc = await readFile(path.join(WEB_DIR, 'kit', 'team-board-kit.js'), 'utf8')
    const actSrc = await readFile(
      path.join(WEB_DIR, 'kit', 'elements', 'activity-trace.js'),
      'utf8',
    )
    const cssSrc = await readFile(
      path.join(WEB_DIR, 'styles', 'features', 'workroom', 'team-board.css'),
      'utf8',
    )

    // Strict zero-innerHTML rule across both kit modules
    for (const src of [jsSrc, actSrc]) {
      expect(src).not.toMatch(/\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML|document\.write/)
      expect(src).not.toMatch(/旗舰版|尊享版|专业版|企业版|Pro\s*Plan|Enterprise\s*Plan/i)
    }

    // Zero forbidden customer terms (mirrors terminology-boundary.test.ts)
    for (const forbidden of ['应用项目', '中控台', '应用存储资源', '可选执行沙箱', '执行沙箱', '沙箱', '本单文件']) {
      expect(jsSrc).not.toContain(forbidden)
      expect(actSrc).not.toContain(forbidden)
      expect(cssSrc).not.toContain(forbidden)
    }

    // CSS self-containment & manifest limits
    expect(cssSrc.split('\n').length).toBeLessThanOrEqual(801)
    expect(cssSrc.endsWith('\n')).toBe(true)
    const bare = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '')
    let depth = 0
    for (const ch of bare) {
      if (ch === '{') depth += 1
      else if (ch === '}') depth -= 1
      expect(depth).toBeGreaterThanOrEqual(0)
    }
    expect(depth).toBe(0)
  })

  it('hides the breathing ticker completely when idle with zero posts (preserves clean UI)', () => {
    installMiniDom()
    const tickerEl = new MiniElement('DIV')
    const model = deriveTeamBoardModel({ events: [], studioStatus: null })
    expect(model.isVisible).toBe(false)
    expect(model.hasActivity).toBe(false)

    const rendered = renderTeamBoardTicker(tickerEl, model)
    expect(rendered).toBe(false)
    expect(tickerEl.classList.contains('hidden')).toBe(true)
    expect(tickerEl.childNodes).toHaveLength(0)

    const idleModel = deriveTeamBoardModel({
      events: [],
      studioStatus: { state: 'idle', taskType: null, summary: null },
    })
    expect(idleModel.isVisible).toBe(false)
    expect(renderTeamBoardTicker(tickerEl, idleModel)).toBe(false)
    expect(tickerEl.classList.contains('hidden')).toBe(true)
  })

  it('renders live breathing ticker and slide-over board from swarm_board_post & swarm_board_snapshot', () => {
    installMiniDom()
    const tickerEl = new MiniElement('DIV')
    const drawerHostEl = new MiniElement('DIV')
    const kit = createTeamBoardKit({ tickerEl, drawerHostEl })

    kit.ingestEvent({
      kind: 'swarm_board_snapshot',
      swarmId: 'sw_demo',
      collaborationMode: 'swarm',
      snapshot: {
        swarmId: 'sw_demo',
        goalTitle: '南网寻源方案联合攻坚',
        goalLine: '拆解核心条款并完成交叉复核',
        mode: 'swarm',
        activeCount: 2,
        totalCount: 3,
        rosterSnapshot: [
          { name: 'compliance_qa', label: '合规复核官', state: 'working', role: '合规复核官' },
          { name: 'tech_writer', label: '主笔撰稿', state: 'waiting', role: '主笔撰稿' },
          { name: 'bid_analyst', label: '需求分析师', state: 'done', role: '需求分析师' },
        ],
        threadsSnapshot: [
          { id: 't1', title: '招标条款拆解', progress: 100 },
          { id: 't2', title: '技术方案与交叉复核', progress: 65 },
        ],
        latestPostSeq: 2,
        updatedAt: '2026-12-25T10:10:00Z',
      },
    })

    kit.ingestEvent({
      kind: 'swarm_board_post',
      swarmId: 'sw_demo',
      collaborationMode: 'swarm',
      post: {
        seq: 1,
        fromAgent: 'bid_analyst',
        fromLabel: '需求分析师',
        toAgents: ['tech_writer'],
        toLabels: ['主笔撰稿'],
        tag: 'handoff',
        summary: '已完成 18 条核心评分点拆解，交接撰写正文。',
        timestamp: '2026-12-25T10:08:00Z',
        rosterSnapshot: [],
        threadsSnapshot: [],
      },
    })

    kit.ingestEvent({
      kind: 'swarm_board_post',
      swarmId: 'sw_demo',
      collaborationMode: 'swarm',
      post: {
        seq: 2,
        fromAgent: 'compliance_qa',
        fromLabel: '合规复核官',
        toAgents: ['tech_writer'],
        toLabels: ['主笔撰稿'],
        tag: 'challenge',
        summary: '发现 2 处口径冲突，付款节点与总价表不一致。',
        timestamp: '2026-12-25T10:10:00Z',
        rosterSnapshot: [],
        threadsSnapshot: [],
      },
    })

    // Ticker is visible, single-line pill, shows live count and latest post preview
    expect(tickerEl.classList.contains('hidden')).toBe(false)
    expect(tickerEl.textContent).toContain('专家团作战中')
    expect(tickerEl.textContent).toContain('2 位在线')
    expect(tickerEl.textContent).toContain('合规复核官 → @主笔撰稿：发现 2 处口径冲突')

    // Drawer initially closed
    expect(drawerHostEl.classList.contains('hidden')).toBe(true)

    // Clicking ticker opens slide-over Live Team Board Drawer
    const tickerBtn = tickerEl.queryById('btn-team-board-ticker')
    expect(tickerBtn).not.toBeNull()
    tickerBtn!.click()

    expect(kit.isDrawerOpen()).toBe(true)
    expect(drawerHostEl.classList.contains('hidden')).toBe(false)
    expect(drawerHostEl.textContent).toContain('南网寻源方案联合攻坚')
    expect(drawerHostEl.textContent).toContain('招标条款拆解')
    expect(drawerHostEl.textContent).toContain('100%')
    expect(drawerHostEl.textContent).toContain('65%')

    // Roster status dots: 干活中 / 待命 / 已完工
    const rosterChips = drawerHostEl.queryByClass('tb-roster-chip')
    expect(rosterChips).toHaveLength(3)
    expect(drawerHostEl.textContent).toContain('干活中')
    expect(drawerHostEl.textContent).toContain('待命')
    expect(drawerHostEl.textContent).toContain('已完工')

    // Post conversation cards with semantic badges (newest first!)
    const postCards = drawerHostEl.queryByClass('tb-post-card')
    expect(postCards).toHaveLength(2)
    expect(postCards[0]!.textContent).toContain('挑刺打回')
    expect(postCards[0]!.textContent).toContain('合规复核官')
    expect(postCards[0]!.textContent).toContain('@主笔撰稿')
    expect(postCards[1]!.textContent).toContain('交接')

    // Closing drawer hides cleanly
    drawerHostEl.queryById('btn-team-board-close')!.click()
    expect(kit.isDrawerOpen()).toBe(false)
    expect(drawerHostEl.classList.contains('hidden')).toBe(true)

    kit.destroy()
  })

  it('normalizes protocol-native SSE events (agent_handoff, agent_challenge, team_activity, studio_status) seamlessly', () => {
    installMiniDom()
    const model = deriveTeamBoardModel({
      studioStatus: {
        state: 'running',
        taskType: 'swarm',
        summary: '标书协同编制',
        activeWave: {
          waveId: 'swarm_abc',
          phase: 'executing',
          summary: '标书协同编制',
          totalJobs: 4,
          completedJobs: 2,
          rejectedCount: 1,
        },
        specialists: [
          { role: 'tech_writer', label: '主笔专员', state: 'working' },
          { role: 'compliance_qa', label: '质量核验专员', state: 'done' },
        ],
      },
      events: [
        {
          seq: 11,
          id: 'e11',
          createdAt: '2026-12-25T10:20:00Z',
          payload: {
            kind: 'agent_handoff',
            fromRole: 'bid_analyst',
            fromLabel: '需求分析专员',
            toRole: 'tech_writer',
            toLabel: '主笔专员',
            waveId: 'swarm_abc',
            reason: '已完成需求大纲交接',
          },
        },
        {
          seq: 12,
          id: 'e12',
          createdAt: '2026-12-25T10:21:00Z',
          payload: {
            kind: 'agent_challenge',
            challengerRole: 'compliance_qa',
            challengerLabel: '质量核验专员',
            targetRole: 'tech_writer',
            targetLabel: '主笔专员',
            outcome: 'verified',
            issueSummary: '条款核对全部通过',
          },
        },
        {
          seq: 13,
          id: 'e13',
          createdAt: '2026-12-25T10:22:00Z',
          payload: {
            kind: 'team_activity',
            agentRole: 'tech_writer',
            agentLabel: '主笔专员',
            status: 'done',
            taskType: 'swarm_board_post',
            targetSection: '@交付负责人',
            summary: '第三章全文已定稿',
          },
        },
      ],
    })

    expect(model.mode).toBe('swarm')
    expect(model.active).toBe(true)
    expect(model.posts.map((p: { tag: string }) => p.tag)).toEqual(['handoff', 'verified', 'done'])
    expect(model.threads[0]!.progress).toBe(50)
    expect(model.roster.some((m: { state: string }) => m.state === 'working')).toBe(true)
  })

  it('prevents XSS injection across all rendered text nodes (zero script/img elements)', () => {
    installMiniDom()
    const xssPayload = '<script>alert("xss")</script><img src=x onerror=alert(1)>'
    const drawerHostEl = new MiniElement('DIV')

    const model = deriveTeamBoardModel({
      boardSnapshot: {
        swarmId: 'sw_xss',
        goalTitle: `目标 ${xssPayload}`,
        goalLine: `说明 ${xssPayload}`,
        mode: 'swarm',
        rosterSnapshot: [
          { name: 'evil', label: `专才 ${xssPayload}`, state: 'working', role: xssPayload },
        ],
        threadsSnapshot: [{ id: 't_xss', title: `流程 ${xssPayload}`, progress: 50 }],
      },
      boardPosts: [
        {
          seq: 1,
          fromAgent: 'evil',
          fromLabel: `发件 ${xssPayload}`,
          toAgents: ['victim'],
          toLabels: [`收件 ${xssPayload}`],
          tag: 'challenge',
          summary: `发现问题 ${xssPayload} C:\\Users\\admin\\secret.env sk-live1234567890`,
          timestamp: '2026-12-25T10:00:00Z',
        },
      ],
    })

    renderTeamBoardDrawer(drawerHostEl, model, { open: true })

    // Zero injected <script> or <img> elements anywhere in DOM tree
    expect(drawerHostEl.findAll((el) => el.tagName === 'SCRIPT')).toHaveLength(0)
    expect(drawerHostEl.findAll((el) => el.tagName === 'IMG')).toHaveLength(0)
    // Literal text preserved safely via textContent, while local path & secret stripped
    expect(drawerHostEl.textContent).toContain('<script>alert("xss")</script>')
    expect(drawerHostEl.textContent).not.toContain('C:\\Users\\admin')
    expect(drawerHostEl.textContent).not.toContain('sk-live1234567890')
    expect(sanitizeTeamBoardText('Bearer abc.def.ghi C:\\Users\\x\\a.txt 正常内容')).toBe('正常内容')
  })

  it('delegates Collaboration Mode Pill 100% to CommerceKit.requireEntitlement with zero hardcoded plans', () => {
    installMiniDom()
    const hostEl = new MiniElement('DIV')
    const onChangeMode = vi.fn()
    const onEntitlementBlocked = vi.fn()

    // 1. Locked scenario: CommerceKit denies 'swarm' and returns dynamic requiredPlanId/Name
    const lockedDecision = {
      allowed: false,
      key: 'collaborationModes',
      requestedValue: 'swarm',
      requiredPlanId: 'plan_custom_studio_x',
      requiredPlanName: '自定义高阶协同包',
    }
    const lockedCommerceKit = {
      getEntitlementDecision: vi.fn(() => lockedDecision),
      requireEntitlement: vi.fn((_state, _key, _opts, callbacks) => {
        callbacks?.onBlocked?.(lockedDecision)
        return lockedDecision
      }),
    }

    renderCollaborationModePill(hostEl, {
      state: { me: { subject: 'usr_1' } },
      commerceKit: lockedCommerceKit,
      selectedMode: 'teamwork',
      onChangeMode,
      onEntitlementBlocked,
    })

    const swarmBtn = hostEl.queryById('btn-collab-mode-swarm')
    expect(swarmBtn).not.toBeNull()
    expect(swarmBtn!.dataset.locked).toBe('true')
    expect(swarmBtn!.textContent).toContain('专家团作战')
    expect(swarmBtn!.textContent).toContain('🔒')
    expect(swarmBtn!.title).toContain('自定义高阶协同包')

    swarmBtn!.click()
    expect(lockedCommerceKit.requireEntitlement).toHaveBeenCalledWith(
      { me: { subject: 'usr_1' } },
      'collaborationModes',
      { requestedValue: 'swarm' },
      expect.objectContaining({
        onAllowed: expect.any(Function),
        onBlocked: expect.any(Function),
      }),
    )
    expect(onChangeMode).not.toHaveBeenCalled()
    expect(onEntitlementBlocked).toHaveBeenCalledWith(lockedDecision, null)

    // 2. Unlocked scenario: CommerceKit allows 'swarm'
    const unlockedDecision = {
      allowed: true,
      key: 'collaborationModes',
      requestedValue: 'swarm',
      requiredPlanId: null,
      requiredPlanName: null,
    }
    const unlockedCommerceKit = {
      getEntitlementDecision: vi.fn(() => unlockedDecision),
      requireEntitlement: vi.fn((_state, _key, _opts, callbacks) => {
        callbacks?.onAllowed?.(unlockedDecision)
        return unlockedDecision
      }),
    }

    renderCollaborationModePill(hostEl, {
      state: { me: { subject: 'usr_vip' } },
      commerceKit: unlockedCommerceKit,
      selectedMode: 'teamwork',
      onChangeMode,
      onEntitlementBlocked,
    })

    const unlockedSwarmBtn = hostEl.queryById('btn-collab-mode-swarm')!
    expect(unlockedSwarmBtn.dataset.locked).toBe('false')
    expect(unlockedSwarmBtn.textContent).not.toContain('🔒')

    unlockedSwarmBtn.click()
    expect(onChangeMode).toHaveBeenCalledWith('swarm')
  })

  it('routes CLI and tool frames away from the specialist directory and team history', () => {
    const events = ['cli_thought', 'cli_action', 'tool_activity'].map((taskType, seq) => ({
      seq: seq + 1, actor: { role: 'agent', agentRole: 'coordinator' },
      payload: { kind: 'team_activity', taskType, agentRole: 'coordinator', status: 'working', summary: '核对' },
    }))
    const team = deriveTeamState({ events, studioStatus: { state: 'running', taskType: 'cli_action' } })
    expect(team.specialists).toEqual([])
    expect(team.opsFeed).toEqual([])
    expect(team.teamworkPhase).toBe('idle')
    expect(deriveTeamBoardModel({ events }).isVisible).toBe(false)
    const actual = deriveTeamState({ events: [...events, {
      seq: 4, payload: { kind: 'team_activity', agentRole: 'writer', status: 'working', summary: '起草' },
    }] })
    expect(actual.activeSpecialists).toMatchObject([{ role: 'writer' }])
    expect(actual.opsFeed).toHaveLength(1)
  })

  it('keeps one running caption across direct and encoded frames without repeating the target', () => {
    const target = '安全整改核查清单.xlsx'
    const action = {
      kind: 'cli_action', actionId: 'a', turnKey: 'turn', status: 'running', category: 'analyze',
      verb: '正在分析安全整改表…', target,
    }
    const model = deriveTeamBoardModel({ events: [
      { kind: 'cli_thought', thoughtId: 't', turnKey: 'turn', summary: '核对', fullText: '核对版本', status: 'done' },
      action,
      { createdAt: '2026-12-25T10:00:16Z', payload: {
        kind: 'team_activity', taskType: 'cli_action', waveId: 'turn', dispatchId: 'a',
        targetScope: 'analyze|正在分析安全整改表…|16000', targetSection: target, status: 'working',
      } },
    ] })
    expect(model.posts).toEqual([])
    expect(model.cliThoughts).toMatchObject([{ fullText: '核对版本', status: 'done' }])
    expect(model.cliActions).toMatchObject([{
      label: '正在分析安全整改表 · 安全整改核查清单.xlsx…', durationMs: 16000, status: 'running',
    }])
    for (const verb of ['分析', '正在分析' + target + '...']) {
      const direct = deriveTeamBoardModel({ events: [{ ...action, verb }] })
      expect(direct.cliActions[0].label).toBe('正在分析' + target + '…')
    }
  })

  it('ticks the original Text node and changes the headline only at 20s of silence', () => {
    installMiniDom()
    const host = new MiniElement()
    const start = Date.parse('2026-12-25T10:00:00Z')
    const events = [{
      kind: 'cli_action', turnKey: 'turn', actionId: 'a', category: 'read', verb: '查阅',
      target: '目录', status: 'running', startedAt: new Date(start).toISOString(),
      updatedAt: new Date(start + 5000).toISOString(),
    }]
    vi.useFakeTimers()
    vi.setSystemTime(start + 5000)
    const kit = createTeamBoardKit({ activityTraceEl: host })
    kit.sync({ events })
    const elapsed = host.queryByClass('cli-elapsed-sec')[0]!.firstChild
    const headline = host.queryByClass('tb-activity-headline')[0]!.firstChild
    const nodes = host.findAll(() => true).flatMap((node) => node.childNodes)
    const replace = vi.spyOn(host, 'replaceChildren')
    try {
      vi.advanceTimersByTime(19000)
      expect(elapsed?.textContent).toBe('24s')
      expect(headline?.textContent).toBe('正在查阅目录…')
      expect(host.queryByClass('is-stalled')).toHaveLength(0)
      tickLiveActivityElapsed(host, { nowMs: start + 25000 })
      expect(host.queryByClass('is-stalled')).toHaveLength(1)
      expect(headline?.textContent).toContain('响应偏慢')
      expect(elapsed?.textContent).toBe('25s')
      expect(replace).not.toHaveBeenCalled()
      const current = host.findAll(() => true).flatMap((node) => node.childNodes)
      expect(current).toHaveLength(nodes.length)
      nodes.forEach((node, index) => expect(current[index]).toBe(node))
    } finally {
      kit.destroy()
      vi.useRealTimers()
    }
  })

  it('renders inline CLI-transparency Live Activity Trace with rolling steps, amber >20s stall warning, and auto-collapse', () => {
    installMiniDom()
    const traceEl = new MiniElement('DIV')

    // 1. Active rolling steps
    const activeModel = deriveTeamBoardModel({
      events: [
        {
          seq: 1,
          createdAt: '2026-12-25T10:00:00Z',
          payload: {
            kind: 'tool_activity',
            lastActivityAt: '2026-12-25T10:00:01Z',
            staleWarning: false,
            step: {
              stepKey: 's1',
              label: '正在盘点项目目录…',
              status: 'done',
              startedAt: '2026-12-25T10:00:00Z',
              completedAt: '2026-12-25T10:00:01Z',
              durationMs: 600,
              lastActivityAt: '2026-12-25T10:00:01Z',
            },
          },
        },
        {
          seq: 2,
          createdAt: '2026-12-25T10:00:01Z',
          payload: {
            kind: 'tool_activity',
            lastActivityAt: '2026-12-25T10:00:02Z',
            staleWarning: false,
            step: {
              stepKey: 's2',
              label: '正在调取行业方法论…',
              status: 'running',
              startedAt: '2026-12-25T10:00:01Z',
              lastActivityAt: '2026-12-25T10:00:02Z',
            },
          },
        },
      ],
    })

    const baseMs = Date.parse('2026-12-25T10:00:05Z')
    renderLiveActivityTrace(traceEl, activeModel, { nowMs: baseMs })
    expect(traceEl.classList.contains('hidden')).toBe(false)
    expect(traceEl.textContent).toContain('正在盘点项目目录…')
    expect(traceEl.textContent).toContain('✓ 完成 · 0.6s')
    expect(traceEl.textContent).toContain('正在调取行业方法论…')
    expect(traceEl.queryByClass('is-stalled')).toHaveLength(0)

    // 2. >20s silence triggers visible amber stall warning
    const stalledMs = Date.parse('2026-12-25T10:00:26Z')
    renderLiveActivityTrace(traceEl, activeModel, { nowMs: stalledMs, staleThresholdMs: 20_000 })
    expect(traceEl.queryByClass('is-stalled')).toHaveLength(1)
    expect(traceEl.textContent).toContain('响应偏慢')
    expect(traceEl.textContent).toContain('无新动作')

    // 3. Once all steps complete -> auto-collapses into 1 sleek pill (`✓ 已完成 N 步 · 用时 Xs ▾`)
    const doneModel = deriveTeamBoardModel({
      studioStatus: { state: 'idle' },
      events: [
        {
          seq: 1,
          createdAt: '2026-12-25T10:00:00Z',
          payload: {
            kind: 'team_activity',
            agentRole: 'coordinator',
            status: 'done',
            dispatchId: 's1',
            taskType: 'tool_activity',
            summary: '正在盘点项目目录… ✓ 完成 · 0.6s',
          },
        },
        {
          seq: 2,
          createdAt: '2026-12-25T10:00:03Z',
          payload: {
            kind: 'team_activity',
            agentRole: 'coordinator',
            status: 'done',
            dispatchId: 's2',
            taskType: 'tool_activity',
            summary: '正在提取目标文档… ✓ 完成 · 2.1s',
          },
        },
      ],
    })

    let expanded = false
    renderLiveActivityTrace(traceEl, doneModel, {
      expanded,
      onToggleExpand: (next: boolean) => {
        expanded = next
      },
    })
    expect(traceEl.textContent).toContain('已完成 2 步')
    expect(traceEl.queryByClass('tb-activity-step-row')).toHaveLength(0) // collapsed by default!

    // Clicking summary pill expands step breakdown
    traceEl.queryById('btn-activity-trace-toggle')!.click()
    expect(expanded).toBe(true)
    renderLiveActivityTrace(traceEl, doneModel, { expanded })
    expect(traceEl.queryByClass('tb-activity-step-row')).toHaveLength(2)
  })

  it('integrates live with real CommerceKit.requireEntitlement and keeps index.html mount hosts hidden when idle', async () => {
    installMiniDom()
    const indexHtml = await readFile(path.join(WEB_DIR, 'index.html'), 'utf8')
    expect(indexHtml).toContain('id="team-board-ticker" class="team-board-ticker hidden"')
    expect(indexHtml).toContain('id="team-activity-trace" class="team-activity-trace-host hidden"')
    expect(indexHtml).toContain('id="composer-collab-mode-host" class="composer-collab-mode-host hidden"')
    expect(indexHtml).toContain('id="team-board-drawer-host" class="team-board-drawer-host hidden"')

    const plans = [
      {
        id: 'starter_custom',
        label: '入门档',
        priceCredits: 9900,
        monthlyTokens: 1_000_000,
        entitlements: { collaborationModes: ['teamwork'], liveTeamBoard: false },
      },
      {
        id: 'studio_custom_plus',
        label: '协同进阶档',
        priceCredits: 29900,
        monthlyTokens: 5_000_000,
        entitlements: { collaborationModes: ['teamwork', 'swarm'], liveTeamBoard: true },
      },
    ]

    const appState: {
      me: {
        authenticated: boolean
        isOperator: boolean
        entitlements: {
          planId: string
          planName: string
          values: Record<string, unknown>
          upgradePathByFeature: Record<string, { planId: string; planName: string }>
        }
      }
      billing: { monthlyPlans: typeof plans }
    } = {
      me: {
        authenticated: true,
        isOperator: false,
        entitlements: {
          planId: 'starter_custom',
          planName: '入门档',
          values: { collaborationModes: ['teamwork'], liveTeamBoard: false },
          upgradePathByFeature: {
            collaborationModes: { planId: 'studio_custom_plus', planName: '协同进阶档' },
          },
        },
      },
      billing: { monthlyPlans: plans },
    }

    const commerceKit = createCommerceKit({ getState: () => appState })
    const openBillingModal = vi.fn()
    const onModeChange = vi.fn()
    const pillHost = new MiniElement('DIV')

    const kit = createTeamBoardKit({
      modePillEl: pillHost,
      commerceKit,
      openBillingModal,
      onModeChange,
    })

    kit.sync({ state: appState, commerceKit, showModePill: true })
    const swarmBtn = pillHost.queryById('btn-collab-mode-swarm')!
    expect(swarmBtn.dataset.locked).toBe('true')
    expect(swarmBtn.title).toContain('协同进阶档')

    // Clicking locked Swarm invokes real CommerceKit.requireEntitlement -> opens billing modal on exact requiredPlanId!
    swarmBtn.click()
    expect(onModeChange).not.toHaveBeenCalled()
    expect(openBillingModal).toHaveBeenCalledWith(
      expect.objectContaining({
        tab: 'wallet',
        highlightPlanId: 'studio_custom_plus',
        unlockContext: expect.objectContaining({
          featureKey: 'collaborationModes',
          requestedValue: 'swarm',
          requiredPlanId: 'studio_custom_plus',
        }),
      }),
    )

    // After user upgrades to studio_custom_plus -> unlocked immediately!
    appState.me.entitlements = {
      planId: 'studio_custom_plus',
      planName: '协同进阶档',
      values: { collaborationModes: ['teamwork', 'swarm'], liveTeamBoard: true },
      upgradePathByFeature: {},
    }
    kit.sync({ state: appState, commerceKit, showModePill: true })
    const unlockedBtn = pillHost.queryById('btn-collab-mode-swarm')!
    expect(unlockedBtn.dataset.locked).toBe('false')
    unlockedBtn.click()
    expect(onModeChange).toHaveBeenCalledWith('swarm')
    expect(kit.getCollaborationMode()).toBe('swarm')

    kit.destroy()
  })

  it('XGF-2: never leaks raw V5 turn_trace / background_tasks / swarm_snapshot / swarm_post JSON into ticker, team-ops, or waterfall while preserving V5 telemetry hydration', () => {
    installMiniDom()
    const rawTurnTraceJson = JSON.stringify({
      v: 1,
      turnKey: '1:35:frontdesk',
      stats: { total: 4, read: 4, command: 0, search: 0, write: 0, collab: 0, other: 0 },
      rows: [
        {
          id: 'r1',
          kind: 'read',
          status: 'done',
          verb: '查阅了文件',
          target: 'README.md',
          summary: '查阅 README.md',
        },
      ],
    })
    const rawBgTasksJson = JSON.stringify({
      v: 1,
      tasks: [{ taskId: 'wk_1', name: '架构师', actionVerb: '正在梳理结构', state: 'running' }],
    })
    const rawSwarmSnapJson = JSON.stringify({
      v: 1,
      swarmId: 'sw_1',
      title: '专家团',
      overview: { percent: 50 },
      roster: [],
      posts: [],
    })
    const rawSwarmPostJson = JSON.stringify({
      seq: 7,
      time: '10:20:00',
      who: 'architect',
      tag: 'update',
      preview: '完成目录设计',
      detail: '已完成目录与接口设计',
    })

    const turnTraceEvt = {
      seq: 10,
      id: 'evt_trace_1',
      createdAt: '2026-12-29T10:00:00Z',
      actor: { role: 'agent', agentRole: 'frontdesk', agentLabel: '项目总控' },
      payload: {
        kind: 'team_activity',
        taskType: 'turn_trace',
        agentRole: 'frontdesk',
        agentLabel: '项目总控',
        status: 'working',
        dispatchId: 'trace_fd_1',
        waveId: '1:35:frontdesk',
        targetSection: '正在查看资料 · 已读 4 处',
        summary: rawTurnTraceJson,
      },
    }

    const internalEvents = [
      turnTraceEvt,
      {
        seq: 11,
        id: 'evt_bg_1',
        createdAt: '2026-12-29T10:00:01Z',
        actor: { role: 'agent', agentRole: 'coordinator' },
        payload: {
          kind: 'team_activity',
          taskType: 'background_tasks',
          agentRole: 'coordinator',
          status: 'working',
          summary: rawBgTasksJson,
        },
      },
      {
        seq: 12,
        id: 'evt_sws_1',
        createdAt: '2026-12-29T10:00:02Z',
        actor: { role: 'agent', agentRole: 'coordinator' },
        payload: {
          kind: 'team_activity',
          taskType: 'swarm_snapshot',
          agentRole: 'coordinator',
          status: 'working',
          summary: rawSwarmSnapJson,
        },
      },
      {
        seq: 13,
        id: 'evt_swp_1',
        createdAt: '2026-12-29T10:00:03Z',
        actor: { role: 'agent', agentRole: 'architect' },
        payload: {
          kind: 'team_activity',
          taskType: 'swarm_post',
          agentRole: 'architect',
          status: 'working',
          summary: rawSwarmPostJson,
        },
      },
      {
        seq: 14,
        id: 'evt_pe_1',
        createdAt: '2026-12-29T10:00:04Z',
        actor: { role: 'agent', agentRole: 'frontdesk' },
        payload: {
          kind: 'team_activity',
          taskType: 'process_event',
          agentRole: 'frontdesk',
          status: 'working',
          summary: '正在查阅 README.md',
        },
      },
    ]

    // 1. Team Board model & ticker must completely ignore internal telemetry frames
    const boardModel = deriveTeamBoardModel({ events: internalEvents })
    expect(boardModel.posts).toEqual([])
    expect(boardModel.latestPost).toBeNull()
    expect(boardModel.roster).toEqual([])
    expect(boardModel.isVisible).toBe(false)

    const tickerHost = new MiniElement('div')
    expect(renderTeamBoardTicker(tickerHost, boardModel)).toBe(false)
    expect(tickerHost.textContent).not.toContain('turnKey')
    expect(tickerHost.textContent).not.toContain('"v":1')

    // 2. team-ops state-deriver must keep all V5 internal telemetry out of opsFeed & specialists
    const teamState = deriveTeamState({
      events: internalEvents,
      studioStatus: { state: 'running', taskType: 'turn_trace' },
    })
    expect(teamState.opsFeed).toEqual([])
    expect(teamState.specialists).toEqual([])
    expect(teamState.teamworkPhase).toBe('idle')

    // 3. Waterfall feed must also ignore internal V5 telemetry team_activity frames
    for (const evt of internalEvents) {
      expect(extractInlineActionBeat(evt)).toBeNull()
    }

    // 4. Defense-in-depth: even unknown taskTypes carrying raw/truncated telemetry JSON are scrubbed
    const truncatedTurnTrace = '{"v":1,"turnKey":"1:35:frontdesk","stats":{"total":4,"read":4'
    expect(sanitizeTeamBoardText(rawTurnTraceJson)).toBe('')
    expect(sanitizeTeamBoardText(truncatedTurnTrace)).toBe('')
    expect(sanitizeTeamBoardText(rawSwarmPostJson)).toBe('')
    expect(sanitizeCustomerText(rawTurnTraceJson)).toBe('')
    expect(sanitizeCustomerText(truncatedTurnTrace)).toBe('')
    expect(sanitizeCustomerText(rawSwarmPostJson)).toBe('')
    expect(sanitizeCustomerText('已完成页面设计，请查收。')).toBe('已完成页面设计，请查收。')
    expect(sanitizeCustomerText('示例配置：\n```json\n{"v":1,"name":"demo"}\n```')).toContain('"name":"demo"')

    // 5. V5 live telemetry hydration remains 100% intact on raw turn_trace event
    const v5State: Record<string, unknown> = {}
    const hydrated = hydrateV5EventIntoState(turnTraceEvt, v5State)
    expect(hydrated).toMatchObject({ changed: true, kind: 'turn_trace', traceId: 'trace_fd_1' })
    const traces = v5State.s2dTurnTracesById as Record<string, { stats?: { read?: number }; rows?: unknown[] }>
    expect(traces.trace_fd_1?.stats?.read).toBe(4)
    expect(traces.trace_fd_1?.rows).toHaveLength(1)
  })
})
