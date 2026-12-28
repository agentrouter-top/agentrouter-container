import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  BID_DELIVERY_RECIPE_V1,
  FINANCE_COPILOT_RECIPE_V1,
  ProjectSchema,
  SUPPLY_OPS_RECIPE_V1,
} from '@agentrouter-top/container-protocol'
import {
  buildFrontdeskPrompt,
  buildWatchPrompt,
  renderCloudWorkspaceAgentsMd,
} from '@agentrouter-top/agent-bridge'

import {
  DEFAULT_REVEAL_STEP_MS,
  DEFAULT_WATERFALL_VARIANT,
  WATERFALL_VARIANTS,
  applyWaterfallProgressiveReveal,
  applyWaterfallVariant,
  buildWaterfallSpeakerKey,
  coalesceInlineActionBeats,
  createWaterfallActionGroup,
  createWaterfallFeed,
  createWaterfallOptionStrip,
  extractInlineActionBeat,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/kit/elements/waterfall-feed.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { buildProjectOverviewModel } from '../web/kit/elements/project-panorama.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createTimelineRenderer } from '../web/views/timeline-renderer.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { renderFormattedText } from '../web/views/workroom-view.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { state, syncChatAndPreviewProject } from '../web/modules/state.js'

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
  syncFromString(str: string) { this.set = new Set(String(str || '').split(/\s+/).filter(Boolean)) }
  add(...tokens: string[]) { for (const t of tokens) if (t) this.set.add(t) }
  remove(...tokens: string[]) { for (const t of tokens) this.set.delete(t) }
  toggle(token: string, force?: boolean) {
    const next = force !== undefined ? Boolean(force) : !this.set.has(token)
    if (next) this.set.add(token); else this.set.delete(token)
    return next
  }
  contains(token: string) { return this.set.has(token) }
  toString() { return Array.from(this.set).join(' ') }
}

class MiniStyle {
  props = new Map<string, string>()
  setProperty(name: string, value: string) { this.props.set(name, String(value)) }
  getPropertyValue(name: string) { return this.props.get(name) ?? '' }
}

class MiniElement {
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
  scrollTop = 0
  scrollHeight = 400
  clientHeight = 400
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style = new MiniStyle()
  childNodes: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  classList = new MiniClassList()
  private listeners = new Map<string, Array<(e: unknown) => void>>()
  private _text = ''

  constructor(tagName = 'DIV') {
    this.tagName = tagName.toUpperCase()
  }
  get children(): MiniElement[] {
    return this.childNodes.filter((c): c is MiniElement => c instanceof MiniElement)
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
    if (name === 'class') this.classList.syncFromString(String(val))
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null
  }
  appendChild<T extends MiniElement | MiniTextNode>(node: T): T {
    if (node instanceof MiniElement && node.tagName === 'FRAGMENT') {
      for (const ch of [...node.childNodes]) {
        this.appendChild(ch)
      }
      node.childNodes = []
      return node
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
    if (this.disabled) return
    for (const fn of this.listeners.get('click') ?? []) {
      fn({ target: this, currentTarget: this, preventDefault() {} })
    }
  }
  focus() {}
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

function installMiniEnv({ reducedMotion = false } = {}) {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const body = new MiniElement('body')
  const doc = {
    body,
    createElement: (tag: string) => new MiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (text: string) => new MiniTextNode(text),
    createDocumentFragment: () => new MiniElement('fragment'),
    getElementById: (id: string) => body.queryById(id),
    querySelector: (sel: string) => {
      if (sel.startsWith('#')) return body.queryById(sel.slice(1))
      if (sel.startsWith('.')) return body.queryByClass(sel.slice(1))[0] ?? null
      return null
    },
  }
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: (query: string) => ({
      matches: query.includes('prefers-reduced-motion') ? reducedMotion : false,
      addEventListener() {},
      removeEventListener() {},
    }),
  }
  ;(globalThis as unknown as { document: unknown }).document = doc
  ;(globalThis as unknown as { window: unknown }).window = win

  return {
    doc,
    body,
    win,
    restore() {
      ;(globalThis as unknown as { document: unknown }).document = prevDoc
      ;(globalThis as unknown as { window: unknown }).window = prevWin
    },
  }
}

function resetClientState() {
  syncChatAndPreviewProject({ project: null, files: [], annotations: [], masterDoc: null })
  state.definition = BID_DELIVERY_RECIPE_V1
  state.me = { authenticated: true, isGuest: false, subject: 'usr_wf_1', name: 'Test User' }
  state.projects = []
  state.studioStatus = null
  state.awaitingFrontdesk = false
  state.events = []
  state.annotations = []
  state.timelineVariant = undefined
}

describe('Wave P4 — Reusable Borderless CLI Waterfall Stream Element', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    resetClientState()
  })

  it('enforces zero innerHTML/XSS sinks, recipe-agnostic kit isolation, CSS hygiene, and styles.css manifest wiring', async () => {
    const [wfJs, wfCss, timelineJs, timelineCss, manifestCss] = await Promise.all([
      readFile(path.join(WEB_DIR, 'kit', 'elements', 'waterfall-feed.js'), 'utf8'),
      readFile(path.join(WEB_DIR, 'styles', 'features', 'workroom', 'waterfall-feed.css'), 'utf8'),
      readFile(path.join(WEB_DIR, 'views', 'timeline-renderer.js'), 'utf8'),
      readFile(path.join(WEB_DIR, 'styles', 'features', 'workroom', 'timeline.css'), 'utf8'),
      readFile(path.join(WEB_DIR, 'styles.css'), 'utf8'),
    ])

    // Strict zero-innerHTML across both JS files
    for (const [label, src] of [['waterfall-feed.js', wfJs], ['timeline-renderer.js', timelineJs]]) {
      expect(src, `${label} must not use raw HTML sinks`).not.toMatch(/\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML|document\.write/)
    }

    // Standalone kit element must be 100% recipe-agnostic
    expect(wfJs).not.toMatch(/bid-delivery-v1|finance-copilot-v1|supply-ops-v1/)

    // Zero forbidden customer terms
    for (const forbidden of ['应用项目', '中控台', '应用存储资源', '可选执行沙箱', '执行沙箱', '沙箱', '本单文件']) {
      expect(wfJs).not.toContain(forbidden)
      expect(wfCss).not.toContain(forbidden)
      expect(timelineJs).not.toContain(forbidden)
      expect(timelineCss).not.toContain(forbidden)
    }

    // CSS manifest & hygiene checks
    const wfImportIdx = manifestCss.indexOf("@import './styles/features/workroom/waterfall-feed.css';")
    const tbImportIdx = manifestCss.indexOf("@import './styles/features/workroom/team-board.css';")
    expect(wfImportIdx).toBeGreaterThan(tbImportIdx)
    expect(wfCss.split('\n').length).toBeLessThanOrEqual(801)
    expect(wfCss.endsWith('\n')).toBe(true)
    const bare = wfCss.replace(/\/\*[\s\S]*?\*\//g, '')
    let depth = 0
    for (const ch of bare) {
      if (ch === '{') depth += 1
      else if (ch === '}') depth -= 1
      expect(depth).toBeGreaterThanOrEqual(0)
    }
    expect(depth).toBe(0)
  })

  it('coalesces direct and SSE updates into safe native thought and category disclosures', () => {
    const env = installMiniEnv()
    try {
      const thought = {
        kind: 'cli_thought', turnKey: 'turn', thoughtId: 't', status: 'thinking', summary: '正在核对',
      }
      const reads = ['目录', '草稿', '说明', '清单'].map((target, i) => ({
        kind: 'cli_action', turnKey: 'turn', actionId: String(i), category: 'read',
        verb: '查阅', target, status: 'done', durationMs: 400,
      }))
      const wire = { kind: 'team_activity', waveId: 'turn', status: 'done' }
      const feed: MiniElement = createWaterfallFeed({ items: [
        thought,
        { payload: { ...wire, taskType: 'cli_thought', dispatchId: 't', targetScope: 'ms:65000',
          targetSection: '已核对版本', summary: '保留最新版 <think>private</think> /home/demo/private' } },
        ...reads,
        { payload: { ...wire, taskType: 'cli_action', dispatchId: '3', targetScope: 'read|查阅|1200',
          targetSection: '清单', summary: '查阅 清单\n核对 <img src=x> Bearer fake-token C:\\Users\\demo\\private' } },
        { ...reads[0], category: 'search', actionId: 's', verb: '搜索' },
        { ...reads[0], actionId: 'last' },
      ] })
      const rows = feed.queryByClass('cli-disclosure')
      expect(rows.map((row) => row.className)).toEqual([
        'cli-disclosure cli-thought', 'cli-disclosure cli-read',
        'cli-disclosure cli-search', 'cli-disclosure cli-read',
      ])
      for (const row of rows) {
        expect(row.tagName).toBe('DETAILS')
        expect(row.children[0]?.tagName).toBe('SUMMARY')
      }
      expect(rows[0]!.children[0]?.textContent).toContain('思考了 1m 5s')
      expect(rows[0]!.queryByClass('cli-detail')[0]?.textContent).toBe('保留最新版')
      expect(rows[1]!.children[0]?.textContent).toMatch(/●\s*查阅 4 份文件\s*\(\+1 · 草稿 · 说明 · 清单\)/)
      expect(rows[1]!.queryByClass('cli-item')).toHaveLength(4)
      expect(rows[1]!.queryByClass('cli-duration')[3]?.textContent).toBe('1.2s')
      expect(rows[1]!.queryByClass('cli-item-detail')[0]?.textContent).toBe('核对 <img src=x>')
      expect(feed.findAll((node) => node.tagName === 'IMG')).toHaveLength(0)
      expect(feed.textContent).not.toMatch(/private|Bearer|fake-token|Users|\/home/)
    } finally {
      env.restore()
    }
  })

  it('suppresses only default frontdesk headers in the CLI variant', async () => {
    const env = installMiniEnv()
    try {
      const feed: MiniElement = createWaterfallFeed({ items: [
        { text: '一' }, { text: '二', senderName: '专属顾问' },
        { text: '三', senderName: '协调员' }, { text: '四', lane: 'worker' },
      ] })
      expect(feed.queryByClass('wf-beat-header')).toHaveLength(4)
      const defaults = feed.queryByClass('is-frontdesk-default')
      expect(defaults).toHaveLength(2)
      expect(defaults[1]?.classList.contains('is-continuation')).toBe(true)
      const css = await readFile(path.join(WEB_DIR, 'styles/features/workroom/waterfall-feed.css'), 'utf8')
      expect(css).toMatch(/\.wf-variant-cli-waterfall \.event-sender-row\.is-frontdesk-default\s*\{\s*display:\s*none/)
      applyWaterfallVariant(feed, 'editorial-cards')
      expect(feed.classList.contains('wf-variant-cli-waterfall')).toBe(false)
    } finally {
      env.restore()
    }
  })

  it('reuses the overview across ticks and invalidates an in-place change in the middle', () => {
    const files = Array.from({ length: 356 }, (_, i) => ({ id: String(i), filename: i + '.pdf', bytes: 10 }))
    const first = buildProjectOverviewModel(files)
    expect(buildProjectOverviewModel(files)).toBe(first)
    files[172]!.bytes = 110
    const next = buildProjectOverviewModel(files)
    expect(next.totalBytes).toBe(3660)
    expect(next.notableFiles[0].id).toBe('172')
    expect(buildProjectOverviewModel(files)).toBe(next)
  })

  it('renders standalone switchable Waterfall Feed (cli-waterfall & editorial-cards), groups consecutive beats, interleaves action beats, and prevents XSS', () => {
    const env = installMiniEnv({ reducedMotion: false })
    try {
      const selectedOptions: string[] = []
      const openedFiles: string[] = []
      const xss = '<script>alert(1)</script><img src=x onerror=alert(1)>'

      const feed = createWaterfallFeed({
        id: 'standalone-wf',
        doc: env.doc,
        renderContent: (el: MiniElement, txt: string) => renderFormattedText(el, txt),
        onSelectOption: (opt: { id: string }) => selectedOptions.push(opt.id),
        onOpenFile: (fileId: string) => openedFiles.push(fileId),
        items: [
          {
            type: 'prompt',
            seq: 1,
            time: '19:14',
            text: `先 30 秒摸排这批材料 ${xss}`,
          },
          {
            type: 'action',
            id: 'a1',
            stepKey: 'scan_dir',
            status: 'running',
            label: '盘点 356 份目录',
          },
          {
            type: 'action',
            id: 'a1_done',
            stepKey: 'scan_dir',
            status: 'done',
            label: '盘点 356 份目录',
            durationMs: 600,
          },
          {
            type: 'beat',
            seq: 2,
            role: 'agent',
            lane: 'frontdesk',
            senderName: '专属顾问',
            time: '19:15',
            text: '**已完成快速摸排**，共识别 `356` 份资料：\n\n| 类别 | 数量 |\n| --- | ---: |\n| 核心规范 | 79 |\n| 历史归档 | 1 |',
          },
          {
            type: 'action',
            id: 'a2',
            status: 'handoff',
            label: `后台专才交接 ${xss}`,
            detail: '核查 79 份接口规范',
            fileId: 'fil_spec_01',
          },
          {
            type: 'beat',
            seq: 3,
            role: 'agent',
            lane: 'frontdesk',
            senderName: '专属顾问',
            time: '19:15',
            text: `**下一步建议**：可直接启动合规核查 ${xss}`,
            options: [
              { id: 'opt_1', tag: '01', label: '核查核心规范', description: '标出废标与缺口风险', prompt: '开始核查核心规范' },
              { id: 'opt_2', tag: '02', label: '生成目录大纲', prompt: '生成技术方案目录' },
            ],
          },
        ],
      })

      // Default variant is cli-waterfall
      expect(DEFAULT_WATERFALL_VARIANT).toBe('cli-waterfall')
      expect(feed.dataset.waterfallVariant).toBe(WATERFALL_VARIANTS.CLI_WATERFALL)
      expect(feed.classList.contains('wf-variant-cli-waterfall')).toBe(true)

      // Prompt anchor (`›` chevron + time)
      const promptChevron = feed.queryByClass('wf-prompt-chevron')
      expect(promptChevron).toHaveLength(1)
      expect(promptChevron[0]!.textContent).toBe('›')
      expect(feed.queryByClass('wf-prompt-time')[0]!.textContent).toBe('19:14')

      // Action beat deduplication (`scan_dir` running -> done collapsed into 1 row with `0.6s`)
      const actionGroups = feed.queryByClass('wf-action-group')
      expect(actionGroups).toHaveLength(2)
      expect(actionGroups[0]!.queryByClass('wf-action-beat')).toHaveLength(1)
      expect(actionGroups[0]!.textContent).toContain('✓')
      expect(actionGroups[0]!.textContent).toContain('盘点 356 份目录')
      expect(actionGroups[0]!.textContent).toContain('0.6s')

      // Handoff action beat with clickable file jump
      expect(actionGroups[1]!.textContent).toContain('⚡')
      actionGroups[1]!.queryByClass('wf-action-jump')[0]!.click()
      expect(openedFiles).toEqual(['fil_spec_01'])

      // Speaker grouping: Beat 2 from same speaker (`专属顾问`) is marked continuation
      const agentRows = feed.findAll((el: MiniElement) => el.classList.contains('role-agent'))
      expect(agentRows).toHaveLength(2)
      expect(agentRows[0]!.classList.contains('wf-beat-continuation')).toBe(false)
      expect(agentRows[1]!.classList.contains('wf-beat-continuation')).toBe(true)
      expect(agentRows[1]!.queryByClass('is-continuation')).toHaveLength(1)

      // Hairline table & clickable option pills
      expect(feed.queryByClass('msg-md-table')).toHaveLength(1)
      const optPills = feed.queryByClass('wf-option-pill')
      expect(optPills).toHaveLength(2)
      optPills[0]!.click()
      expect(selectedOptions).toEqual(['opt_1'])

      // Runtime variant switch to `editorial-cards` and back
      applyWaterfallVariant(feed, 'editorial-cards')
      expect(feed.dataset.waterfallVariant).toBe('editorial-cards')
      expect(feed.classList.contains('wf-variant-editorial-cards')).toBe(true)
      expect(feed.classList.contains('wf-variant-cli-waterfall')).toBe(false)
      applyWaterfallVariant(feed, 'cli-waterfall')
      expect(feed.classList.contains('wf-variant-cli-waterfall')).toBe(true)

      // Strict XSS safety: zero injected <script> or <img> nodes
      expect(feed.findAll((el: MiniElement) => el.tagName === 'SCRIPT')).toHaveLength(0)
      expect(feed.findAll((el: MiniElement) => el.tagName === 'IMG')).toHaveLength(0)
    } finally {
      env.restore()
    }
  })

  it('applies smooth staggered progressive reveal ONLY on brand-new live messages and respects history & prefers-reduced-motion', () => {
    const env = installMiniEnv({ reducedMotion: false })
    try {
      const container = new MiniElement('div')
      renderFormattedText(
        container,
        '### 摸排结论\n\n第一段说明。\n\n| 项 | 值 |\n| --- | --- |\n| 规范 | 79 |\n\n> ✓ 结论：可直接推进',
      )
      expect(container.children).toHaveLength(4)

      // 1. Historical load (`isNew: false`) -> 0 animated blocks, 0 delay
      const histRes = applyWaterfallProgressiveReveal(container, { isNew: false })
      expect(histRes.animatedCount).toBe(0)
      expect(container.queryByClass('wf-reveal-block')).toHaveLength(0)

      // 2. Reduced motion -> 0 animated blocks even when `isNew: true`
      const reducedRes = applyWaterfallProgressiveReveal(container, {
        isNew: true,
        reducedMotion: true,
      })
      expect(reducedRes.animatedCount).toBe(0)
      expect(reducedRes.skippedReason).toBe('reduced-motion')
      expect(container.queryByClass('wf-reveal-block')).toHaveLength(0)

      // 3. Brand-new live message (`isNew: true`, motion allowed) -> rapid staggered ~45ms waterfall beats
      const liveRes = applyWaterfallProgressiveReveal(container, {
        isNew: true,
        reducedMotion: false,
      })
      expect(liveRes.animatedCount).toBe(4)
      expect(liveRes.stepMs).toBe(DEFAULT_REVEAL_STEP_MS)
      const blocks = container.queryByClass('wf-reveal-block')
      expect(blocks).toHaveLength(4)
      expect(blocks.map((b) => b.dataset.wfRevealDelayMs)).toEqual(['0', '45', '90', '135'])
      expect(blocks[2]!.style.getPropertyValue('--wf-beat-delay')).toBe('90ms')
    } finally {
      env.restore()
    }
  })

  it('coalesces and collapses long inline action bursts cleanly via toggle button', () => {
    const env = installMiniEnv()
    try {
      const rawBeats = Array.from({ length: 8 }, (_, idx) =>
        extractInlineActionBeat({
          seq: idx + 1,
          payload: {
            kind: 'tool_activity',
            step: {
              stepKey: `step_${idx + 1}`,
              label: `执行步骤 ${idx + 1}`,
              status: 'done',
              durationMs: (idx + 1) * 200,
            },
          },
        }),
      )
      expect(coalesceInlineActionBeats(rawBeats)).toHaveLength(8)

      const group = createWaterfallActionGroup(rawBeats, { maxVisible: 4, doc: env.doc })
      const toggle = group.queryByClass('wf-action-overflow-btn')[0]!
      const collapsedWrap = group.queryByClass('wf-action-collapsed')[0]!
      expect(toggle.textContent).toContain('展开前 4 条执行轨迹')
      expect(collapsedWrap.classList.contains('hidden')).toBe(true)

      toggle.click()
      expect(collapsedWrap.classList.contains('hidden')).toBe(false)
      expect(toggle.textContent).toContain('收起前 4 条执行轨迹')

      // Speaker key helper behavior
      expect(buildWaterfallSpeakerKey({ role: 'customer', lane: 'customer', senderName: '我' })).toBeNull()
      expect(buildWaterfallSpeakerKey({ role: 'agent', lane: 'frontdesk', senderName: '专属顾问' })).toBe(
        'agent:frontdesk:专属顾问',
      )

      // Empty option strip returns null
      expect(createWaterfallOptionStrip({ items: [], doc: env.doc })).toBeNull()
    } finally {
      env.restore()
    }
  })

  it('wires createTimelineRenderer with live-only progressive reveal, speaker grouping, interleaved action beats, and 100% compatibility across all 3 recipes', () => {
    const env = installMiniEnv({ reducedMotion: false })
    resetClientState()
    try {
      const timelineEl = new MiniElement('div')
      timelineEl.id = 'timeline'
      const scrollEl = new MiniElement('div')
      scrollEl.id = 'timeline-scroll'
      const chatInput = new MiniElement('textarea')
      chatInput.id = 'chat-input'
      scrollEl.appendChild(timelineEl)
      env.body.append(scrollEl, chatInput)

      const sentMessages: string[] = []
      const openedFiles: unknown[] = []

      const ctx = {
        seenTimelineProjectId: null as string | null,
        seenTimelineEventKeys: new Set<string>(),
        sendingMessage: false,
        setComposerMode: vi.fn(),
        handleSendTextMessage: vi.fn(async (msg: string) => {
          sentMessages.push(msg)
        }),
        renderComposerRetryBar: vi.fn(),
        renderTeamOpsSurfaces: vi.fn(() => ({
          specialists: [],
          activeSpecialists: [],
          coordinatorReceipt: null,
          opsFeed: [],
          canvasActivities: [],
        })),
        getFailedMessagesForCurrentView: vi.fn(() => []),
        buildConciergeReceiptCard: vi.fn(() => new MiniElement('div')),
        buildBlankProjectEmptyState: vi.fn(() => new MiniElement('div')),
        buildFailedMessageCard: vi.fn(() => new MiniElement('div')),
        openFileInWorkspaceCanvas: vi.fn((f: unknown) => openedFiles.push(f)),
        handleRespondCard: vi.fn(),
        handleDevSimulatedCheckout: vi.fn(),
        handleEpayPayForCard: vi.fn(),
        openCreditsModal: vi.fn(),
        workspaceCanvas: { openAndFocus: vi.fn(), getDefaultOpenFile: vi.fn() },
      }

      const renderer = createTimelineRenderer(ctx)

      // --- 1. bid-delivery-v1: initial history load renders instantly (0 progressive reveal delay) ---
      state.definition = BID_DELIVERY_RECIPE_V1
      state.activeProjectId = 'prj_bid_wf'
      state.activeProject = {
        id: 'prj_bid_wf',
        title: '智慧园区技术标',
        status: 'in_progress',
        workflowMode: 'direct',
        intakeData: { starterTemplateFileId: 'fil_tpl_1' },
      }
      state.activeFiles = [
        { id: 'fil_tpl_1', area: 'deliverables', filename: '技术标底稿.md', version: 'v0.1', bytes: 8192 },
      ]
      state.events = [
        {
          seq: 1,
          id: 'e1',
          createdAt: '2026-12-25T11:14:00Z',
          actor: { role: 'customer', id: 'u1' },
          payload: { kind: 'text', body: '先 30 秒摸排这批材料并给出推进方案' },
        },
        {
          seq: 2,
          id: 'e2',
          createdAt: '2026-12-25T11:14:02Z',
          actor: { role: 'agent', id: 'coord' },
          payload: {
            kind: 'tool_activity',
            step: { stepKey: 'inv', label: '盘点 356 份目录', status: 'done', durationMs: 600 },
          },
        },
        {
          seq: 3,
          id: 'e3',
          createdAt: '2026-12-25T11:15:00Z',
          actor: { role: 'agent', id: 'coord' },
          payload: {
            kind: 'text',
            lane: 'frontdesk',
            body: '**已摸排完毕**，识别出 3 大目录：\n\n| 板块 | 数量 |\n| --- | ---: |\n| 核心规范 | 79 |',
            meta: { starterFileId: 'fil_tpl_1' },
          },
        },
        {
          seq: 4,
          id: 'e4',
          createdAt: '2026-12-25T11:15:05Z',
          actor: { role: 'agent', id: 'coord' },
          payload: {
            kind: 'agent_handoff',
            fromRole: 'delivery_lead',
            fromLabel: '专属顾问',
            toRole: 'compliance_qa',
            toLabel: '合规质检',
            reason: '交叉核查 79 份规范缺口',
          },
        },
        {
          seq: 5,
          id: 'e5',
          createdAt: '2026-12-25T11:15:10Z',
          actor: { role: 'agent', id: 'coord' },
          payload: {
            kind: 'text',
            lane: 'frontdesk',
            body: '**结论**：已排除 1 个历史备份压缩包，请确认下一步方向。',
            meta: {
              quickOptions: [
                { id: 'q1', label: '优先输出合规缺口表', prompt: '请先输出合规缺口表' },
              ],
            },
          },
        },
      ]

      renderer.renderTimeline()
      expect(timelineEl.dataset.waterfallVariant).toBe('cli-waterfall')
      // Historical load -> ZERO progressive reveal blocks!
      expect(timelineEl.queryByClass('wf-reveal-block')).toHaveLength(0)
      expect(timelineEl.queryByClass('wf-action-group')).toHaveLength(2)
      expect(timelineEl.queryByClass('template-launch-card')).toHaveLength(1)

      // Beat 2 is same speaker (`专属顾问`) -> grouped continuation!
      const bidAgentRows = timelineEl.findAll((el) => el.classList.contains('role-agent'))
      expect(bidAgentRows).toHaveLength(2)
      expect(bidAgentRows[0]!.classList.contains('wf-beat-continuation')).toBe(false)
      expect(bidAgentRows[1]!.classList.contains('wf-beat-continuation')).toBe(true)

      // Clicking quick option pill sends prompt
      timelineEl.queryByClass('wf-option-pill')[0]!.click()
      expect(sentMessages).toEqual(['请先输出合规缺口表'])

      // --- 2. Brand-new live SSE Agent beat arrives -> progressive reveal ONLY on new beat ---
      state.events.push({
        seq: 6,
        id: 'e6',
        createdAt: '2026-12-25T11:16:00Z',
        actor: { role: 'agent', id: 'coord' },
        payload: {
          kind: 'text',
          lane: 'frontdesk',
          body: '### 合规核查结果\n\n发现 2 处资质年限缺口。\n\n> ⚠️ 注意：需补充近三年审计报告',
        },
      })
      renderer.renderTimeline()

      const seq6Row = timelineEl.findAll((el) => el.dataset.eventSeq === '6')[0]!
      expect(seq6Row.classList.contains('is-new-event')).toBe(true)
      expect(seq6Row.classList.contains('wf-has-progressive-reveal')).toBe(true)
      expect(seq6Row.queryByClass('wf-reveal-block')).toHaveLength(3)
      // Earlier historical row seq 3 STILL has 0 reveal blocks
      const seq3Row = timelineEl.findAll((el) => el.dataset.eventSeq === '3')[0]!
      expect(seq3Row.queryByClass('wf-reveal-block')).toHaveLength(0)

      // Subsequent re-render NEVER re-animates seq 6
      renderer.renderTimeline()
      const seq6After = timelineEl.findAll((el) => el.dataset.eventSeq === '6')[0]!
      expect(seq6After.queryByClass('wf-reveal-block')).toHaveLength(0)

      // Variant switch API works cleanly
      expect(renderer.setWaterfallVariant('editorial-cards')).toBe('editorial-cards')
      expect(timelineEl.dataset.waterfallVariant).toBe('editorial-cards')
      expect(renderer.getWaterfallVariant()).toBe('editorial-cards')
      renderer.setWaterfallVariant('cli-waterfall')

      // --- 3. finance-copilot-v1 backward compatibility ---
      state.definition = FINANCE_COPILOT_RECIPE_V1
      state.activeProjectId = 'prj_fin_wf'
      state.activeProject = { id: 'prj_fin_wf', title: '12月对账', status: 'in_progress', workflowMode: 'direct' }
      state.annotations = [
        { id: 'ann_open', status: 'open', anchor: { targetId: 'f_sheet', locator: { exact: '行1' } } },
        { id: 'ann_done', status: 'resolved', anchor: { targetId: 'f_sheet', locator: { exact: '行2' } } },
      ]
      state.events = [
        {
          seq: 1,
          id: 'f1',
          createdAt: '2026-12-25T11:20:00Z',
          actor: { role: 'customer', id: 'u1' },
          payload: { kind: 'annotation', annotationId: 'ann_open', presetId: 'verify', presetLabel: '待核', status: 'open' },
        },
        {
          seq: 2,
          id: 'f2',
          createdAt: '2026-12-25T11:21:00Z',
          actor: { role: 'customer', id: 'u1' },
          payload: { kind: 'annotation', annotationId: 'ann_done', presetId: 'verify', presetLabel: '待核', status: 'resolved' },
        },
      ]
      renderer.renderTimeline()
      const finAnnCards = timelineEl.queryByClass('annotation-timeline-card')
      expect(finAnnCards).toHaveLength(1)
      expect(finAnnCards[0]!.dataset.annotationId).toBe('ann_done')
      expect(finAnnCards[0]!.textContent).toContain('定位到该行')

      // --- 4. supply-ops-v1 backward compatibility ---
      state.definition = SUPPLY_OPS_RECIPE_V1
      state.activeProjectId = 'prj_ops_wf'
      state.activeProject = { id: 'prj_ops_wf', title: '渠道异常工单', status: 'open', workflowMode: 'direct' }
      state.events = [
        {
          seq: 1,
          id: 'o1',
          createdAt: '2026-12-25T11:25:00Z',
          actor: { role: 'system', name: '外部信号接入' },
          payload: {
            kind: 'signal_received',
            severity: 'critical',
            eventType: 'upstream_5xx_spike',
            subject: 'channel-a',
            traceId: 'tr_901',
          },
        },
        {
          seq: 2,
          id: 'o2',
          createdAt: '2026-12-25T11:26:00Z',
          actor: { role: 'system', name: '审批回执' },
          payload: { kind: 'text', body: '已回执：渠道切换成功', meta: { callbackStatus: 'sent' } },
        },
      ]
      renderer.renderTimeline()
      expect(timelineEl.queryByClass('signal-timeline-card')).toHaveLength(1)
      expect(timelineEl.textContent).toContain('渠道切换成功')
      expect(timelineEl.textContent).not.toContain('已回执：渠道切换成功')
    } finally {
      env.restore()
    }
  })

  it('includes crisp multi-beat waterfall rhythm discipline in plain-file workspace AGENTS.md while keeping per-turn prompts lean', () => {
    const agentsMd = renderCloudWorkspaceAgentsMd({
      projectId: 'prj_wf_prompt',
      projectTitle: 'Compliance Audit',
      container: BID_DELIVERY_RECIPE_V1,
    })
    expect(agentsMd).toContain('Multi-Beat Waterfall Rhythm')
    expect(agentsMd).toContain('opaque wall of text')

    const mockProject = ProjectSchema.parse({
      id: 'prj_wf_prompt',
      containerId: 'bid-delivery-v1',
      subject: 'usr_1',
      title: 'Compliance Audit',
      status: 'in_progress',
      workflowMode: 'direct',
      uploadUnlocked: true,
      paymentStatus: 'waived',
      intakeData: {},
      lastEventSeq: 1,
      createdAt: '2026-12-25T11:00:00Z',
      updatedAt: '2026-12-25T11:00:00Z',
    })
    const syncResult = {
      projectId: mockProject.id,
      sandboxDir: '/tmp/wf-test',
      projectMetadataPath: '/tmp/wf-test/project.json',
      vaultProfilePath: null,
      vaultItemsPath: null,
      downloaded: [],
      skipped: [],
      vaultItemsCount: 0,
      lastEventSeq: 1,
      cloudMode: true,
    }

    const frontdeskPrompt = buildFrontdeskPrompt({
      container: BID_DELIVERY_RECIPE_V1,
      project: mockProject,
      sandboxDir: '/tmp/wf-test',
      syncResult,
      reason: 'customer_events',
      newCustomerEvents: [],
      conversationId: null,
      priorHandledSeq: 0,
      studioStatus: {
        state: 'idle',
        currentTaskType: null,
        currentTaskSummary: null,
        startedAt: null,
        lastCompletedSummary: null,
        lastCompletedAt: null,
        lastStatus: null,
        lastError: null,
        workerTurnCount: 0,
        queuedDispatch: false,
        updatedAt: '2026-12-25T11:00:00Z',
      },
      workerRunningNow: false,
      customInstructions: null,
    })
    expect(frontdeskPrompt).toContain('prj_wf_prompt')
    expect(frontdeskPrompt).toContain('container_wait_reply')
    expect(frontdeskPrompt).not.toContain('Multi-Beat Waterfall Updates')

    const watchPrompt = buildWatchPrompt({
      container: BID_DELIVERY_RECIPE_V1,
      project: mockProject,
      sandboxDir: '/tmp/wf-test',
      syncResult,
      reason: 'customer_events',
      newCustomerEvents: [],
      conversationId: null,
      priorHandledSeq: 0,
      customInstructions: null,
    })
    expect(watchPrompt).toContain('prj_wf_prompt')
    expect(watchPrompt).toContain('container_wait_reply')
    expect(watchPrompt).not.toContain('Multi-Beat Waterfall Updates')
  })
})
