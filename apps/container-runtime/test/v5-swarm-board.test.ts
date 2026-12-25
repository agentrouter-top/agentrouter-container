import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  createV5SwarmHybridBoard,
  deriveHybridSwarmModel,
  extractDocReferences,
  renderV5SwarmHybridBoard,
  tokenizeSwarmText,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-swarm/index.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createTeamBoardKit } from '../web/kit/team-board-kit.js'
import {
  hydrateV5EventIntoState,
  resetV5TurnTelemetryState,
  state,
  syncChatAndPreviewProject,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/state.js'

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

class MiniStyle {
  private props = new Map<string, string>()
  width = ''
  setProperty(name: string, val: string) {
    this.props.set(name, String(val))
  }
  getPropertyValue(name: string) {
    return this.props.get(name) ?? ''
  }
}

class MiniElement {
  nodeType = 1
  tagName: string
  id = ''
  type = ''
  title = ''
  disabled = false
  isContentEditable = false
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style = new MiniStyle()
  childNodes: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  classList = new MiniClassList()
  focused = false
  private listeners = new Map<string, Array<(e: unknown) => void>>()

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
    for (const fn of arr) {
      fn({
        target: this,
        currentTarget: this,
        preventDefault() {},
        stopPropagation() {},
      })
    }
  }
  focus() {
    this.focused = true
  }
  contains(target: unknown): boolean {
    if (target === this) return true
    for (const ch of this.childNodes) {
      if (ch === target) return true
      if (ch instanceof MiniElement && ch.contains(target)) return true
    }
    return false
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
  queryByClass(cls: string): MiniElement[] {
    return this.findAll((el) => el.classList.contains(cls))
  }
  querySelector(selector: string): MiniElement | null {
    if (selector === '[data-v5-swarm-board="true"]') {
      return this.findAll((el) => el.dataset.v5SwarmBoard === 'true')[0] ?? null
    }
    return null
  }
}

class MiniWindow {
  private listeners = new Map<string, Array<(e: unknown) => void>>()
  dispatched: Array<{ type: string; detail: unknown }> = []
  __v5Swarm: unknown = null

  addEventListener(type: string, fn: (e: unknown) => void) {
    const arr = this.listeners.get(type) ?? []
    arr.push(fn)
    this.listeners.set(type, arr)
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    const arr = this.listeners.get(type) ?? []
    this.listeners.set(
      type,
      arr.filter((item) => item !== fn),
    )
  }
  dispatchEvent(evt: { type: string; detail?: unknown }) {
    this.dispatched.push({ type: evt.type, detail: evt.detail })
    const arr = this.listeners.get(evt.type) ?? []
    for (const fn of [...arr]) fn(evt)
    return true
  }
}

const origDocument = globalThis.document
const origWindow = globalThis.window

function installTestEnv(nodesById: Record<string, MiniElement> = {}) {
  const win = new MiniWindow()
  ;(globalThis as unknown as { document: unknown }).document = {
    activeElement: null,
    createElement: (tag: string) => new MiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (text: string) => new MiniTextNode(text),
    getElementById: (id: string) => nodesById[id] ?? null,
  }
  ;(globalThis as unknown as { window: unknown }).window = win
  return win
}

function makeLiveSwarmSnapshot() {
  return {
    swarmId: 'sw_prod_01',
    title: '年度算力中心可研 · 多专才联审',
    postCount: 283,
    overview: {
      percent: 80,
      doneMilestones: 12,
      totalMilestones: 15,
      streams: [
        { name: '条款红线核查', done: 3, total: 3 },
        { name: '主稿章节修订', done: 4, total: 5 },
        { name: '佐证材料复核', done: 5, total: 7 },
      ],
    },
    roster: [
      { name: 'coordinator', model: 'Gemini Neon (High)', status: 'working', lastPostAgo: '12s ago' },
      { name: 'policy-auditor', model: 'Astra 6.3', status: 'working', lastPostAgo: '34s ago' },
      { name: 'main-drafter', model: 'Astra 6.3', status: 'waiting', lastPostAgo: '2m ago' },
      { name: 'data-verifier', model: 'Gemini Helium', status: 'done', lastPostAgo: '4m ago' },
    ],
    completedFolded: ['ocr-extractor', 'appendix-checker'],
    posts: [
      {
        seq: 280,
        time: '21:13',
        fullTime: 'Dec 26 21:13:12',
        who: 'data-verifier',
        ago: '7m ago',
        tag: '',
        preview: '@main-drafter 同步修正第 6 章投资测算表 1,842.60 万元',
        detail: '@main-drafter 已核对第 6 章投资测算明细，精度同步回写至 投资测算附表.xlsx P.12。',
      },
      {
        seq: 281,
        time: '21:16',
        fullTime: 'Dec 26 21:16:50',
        who: 'policy-auditor',
        ago: '4m ago',
        tag: 'stall',
        preview: '@coordinator [stall] §4.3 备品分仓缺租赁合同原件',
        detail: '@coordinator [stall] 全库未检出分仓租赁证明，可行性研究报告_v2.docx §4.3 暂挂起待补。',
      },
      {
        seq: 282,
        time: '21:18',
        fullTime: 'Dec 26 21:18:22',
        who: 'policy-auditor',
        ago: '2m ago',
        tag: 'pass',
        preview: '@main-drafter **PASS** §4.2 驻场与响应 SLA 条款全部对齐',
        detail: '@main-drafter **PASS** 逐条复审 可行性研究报告_v2.docx §4.2 与 README.md，零冲突放行。',
        docJump: {
          fileId: 'fil_main_doc',
          path: '05 交付成稿/可行性研究报告_v2.docx',
          basename: '可行性研究报告_v2.docx',
          section: '§4.2',
          page: 86,
          highlight: 'SLA 响应矩阵',
        },
      },
      {
        seq: 283,
        time: '21:20',
        fullTime: 'Dec 26 21:20:10',
        who: 'coordinator',
        ago: '刚刚',
        tag: 'done',
        preview: '✓ done 主稿核心章节与差异清单同步完成',
        detail: '✓ done 已完成主稿核心章节覆写，请查收最新版本。',
        docJump: {
          fileId: 'fil_main_doc',
          basename: '可行性研究报告_v2.docx',
          section: '§4.2',
          page: 86,
        },
      },
    ],
    updatedAt: '2026-12-26T21:20:10.000Z',
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  resetV5TurnTelemetryState()
  syncChatAndPreviewProject({ project: null, files: [], annotations: [], masterDoc: null })
  state.activeSpace = 'repo'
  state.activeLeftTab = 'brief'
  ;(globalThis as unknown as { document: unknown }).document = origDocument
  ;(globalThis as unknown as { window: unknown }).window = origWindow
})

describe('XuZhang V5 FE-3 Hybrid Swarm Board (web/features/v5-swarm/** + index.css)', () => {
  it('enforces zero XSS sinks, zero backdrop-filter, zero fake South-Grid demo content, and CSS manifest hygiene', async () => {
    const files = [
      path.join(WEB_DIR, 'features', 'v5-swarm', 'model.js'),
      path.join(WEB_DIR, 'features', 'v5-swarm', 'renderer.js'),
      path.join(WEB_DIR, 'features', 'v5-swarm', 'index.js'),
    ]
    const cssPath = path.join(WEB_DIR, 'styles', 'features', 'v5-swarm', 'index.css')
    const [jsContents, cssSrc, stylesManifest] = await Promise.all([
      Promise.all(files.map((f) => readFile(f, 'utf8'))),
      readFile(cssPath, 'utf8'),
      readFile(path.join(WEB_DIR, 'styles.css'), 'utf8'),
    ])

    const forbiddenDemoStrings = [
      '南网广东',
      '补遗#1',
      '陈总手写',
      '佛山配网',
      '江门蓬江',
      '模拟新帖',
      '应用项目',
      '中控台',
      '应用存储资源',
      '可选执行沙箱',
      '执行沙箱',
      '沙箱',
      '本单文件',
    ]

    for (const src of jsContents) {
      expect(src).not.toMatch(/\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML|document\.write/)
      expect(src.toLowerCase()).not.toContain('backdrop-filter')
      for (const bad of forbiddenDemoStrings) {
        expect(src).not.toContain(bad)
      }
    }

    expect(cssSrc.toLowerCase()).not.toContain('backdrop-filter')
    expect(cssSrc.split('\n').length).toBeLessThanOrEqual(800)
    expect(cssSrc.endsWith('\n')).toBe(true)
    expect(cssSrc).toContain('font-size: 36px;')
    expect(cssSrc).toContain('font-weight: 300;')
    expect(cssSrc).toContain('#EAE7F3')
    expect(cssSrc).toContain('#F3F0FA')
    expect(stylesManifest).toContain("@import './styles/features/v5-swarm/index.css';")

    // Balanced braces check
    const bare = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '')
    let depth = 0
    for (const ch of bare) {
      if (ch === '{') depth += 1
      else if (ch === '}') depth -= 1
      expect(depth).toBeGreaterThanOrEqual(0)
    }
    expect(depth).toBe(0)
  })

  it('renders a calm porcelain empty state with ZERO fake posts when no active Swarm exists', () => {
    installTestEnv()
    const mountEl = new MiniElement('DIV')
    const board = createV5SwarmHybridBoard({ mountEl, bindGlobalEvents: false })

    board.render()
    expect(board.getState().isEmpty).toBe(true)
    expect(mountEl.findAll((el) => el.dataset.v5SwarmEmpty === 'true')).toHaveLength(1)
    expect(mountEl.textContent).toContain('当前工程尚未启动专家团协作')
    expect(mountEl.textContent).toContain('Swarm')
    expect(mountEl.queryByClass('v5-sw-post-row')).toHaveLength(0)
    expect(mountEl.queryByClass('v5-sw-ros-row')).toHaveLength(0)

    // Idle Swarm with roster/posts but zero milestones renders sculptural '—' instead of fake %
    const dashModel = deriveHybridSwarmModel({
      swarmBoardState: {
        swarmId: 'sw_no_ms',
        title: '探索讨论',
        postCount: 1,
        overview: { percent: 0, doneMilestones: 0, totalMilestones: 0, streams: [] },
        roster: [{ name: 'coordinator', model: 'Gemini Neon', status: 'waiting', lastPostAgo: '1m ago' }],
        completedFolded: [],
        posts: [{ seq: 1, time: '10:00', who: 'coordinator', tag: '', preview: '初始化上下文', detail: '初始化上下文' }],
      },
    })
    expect(dashModel.isEmpty).toBe(false)
    expect(dashModel.percent).toBeNull()
    renderV5SwarmHybridBoard(mountEl, dashModel)
    const pctNode = mountEl.findAll((el) => el.dataset.v5SwarmPct === 'true')[0]!
    expect(pctNode.textContent).toBe('—')
    expect(pctNode.classList.contains('is-idle-dash')).toBe(true)

    board.destroy()
  })

  it('renders Magazine Editorial Top (live % + 3 hairline progress strips + follow toggle) and Paper-CLI Roster + Posts + Message', () => {
    installTestEnv()
    const mountEl = new MiniElement('DIV')
    state.swarmBoardState = makeLiveSwarmSnapshot()

    const board = createV5SwarmHybridBoard({ mountEl, bindGlobalEvents: false })
    board.render()

    // Upper Section: Magazine Editorial Top
    const pctNode = mountEl.findAll((el) => el.dataset.v5SwarmPct === 'true')[0]!
    expect(pctNode.textContent).toBe('80%')
    expect(mountEl.textContent).toContain('已完成 12 / 15 项里程碑')
    expect(mountEl.textContent).toContain('年度算力中心可研 · 多专才联审')

    const followBtn = mountEl.findAll((el) => el.dataset.v5SwarmAction === 'toggle-follow')[0]!
    expect(followBtn.textContent).toContain('实时跟随')
    expect(followBtn.getAttribute('aria-pressed')).toBe('true')

    const streamCols = mountEl.queryByClass('v5-swarm-stream-col')
    expect(streamCols).toHaveLength(3)
    expect(streamCols[0]!.textContent).toContain('3/3 已完成')
    expect(streamCols[0]!.queryByClass('v5-swarm-bar-fill')[0]!.classList.contains('is-done')).toBe(true)
    expect(streamCols[1]!.textContent).toContain('4/5')
    expect(streamCols[1]!.queryByClass('v5-swarm-bar-fill')[0]!.style.width).toBe('80%')

    // Lower Section: Roster rows + folded completed summary
    expect(mountEl.textContent).toContain('Roster· 6 members, 2 working, 1 waiting, 1 done')
    const rosterRows = mountEl.queryByClass('v5-sw-ros-row')
    expect(rosterRows).toHaveLength(4)
    expect(rosterRows[0]!.textContent).toContain('coordinator')
    expect(rosterRows[0]!.textContent).toContain('Gemini Neon (High)')
    expect(rosterRows[0]!.textContent).toContain('● working')
    expect(rosterRows[2]!.textContent).toContain('○ waiting')
    expect(rosterRows[3]!.textContent).toContain('✓ done')

    const folded = mountEl.queryByClass('v5-sw-ros-folded')[0]!
    expect(folded.textContent).toBe('• completed (2): ocr-extractor, appendix-checker')

    // Posts Waterfall: 4 rows, newest (#283) selected with '>' caret & '#F3F0FA' .is-sel
    const postRows = mountEl.queryByClass('v5-sw-post-row')
    expect(postRows).toHaveLength(4)
    expect(postRows[3]!.classList.contains('is-sel')).toBe(true)
    expect(postRows[3]!.queryByClass('v5-sw-p-car')[0]!.textContent).toBe('>')
    expect(postRows[2]!.queryByClass('v5-sw-tk-pass')[0]!.textContent).toBe('**PASS**')
    expect(postRows[2]!.queryByClass('v5-sw-tk-at')[0]!.textContent).toBe('@main-drafter')
    expect(postRows[1]!.queryByClass('v5-sw-tk-warn')[0]!.textContent).toBe('[stall]')

    // Footer reflects current row position & seq
    const footMeta = mountEl.queryByClass('v5-sw-foot-meta')[0]!
    expect(footMeta.textContent).toContain('Post 4/4 (seq #283 by coordinator')

    // Toggle follow OFF via click
    followBtn.click()
    expect(board.getState().follow).toBe(false)
    expect(mountEl.findAll((el) => el.dataset.v5SwarmAction === 'toggle-follow')[0]!.textContent).toContain('已暂停')

    board.destroy()
  })

  it('supports clicking Roster members to filter Posts, clicking Posts to update Message, and dispatching xuzhang:canvas-focus on inline doc links', () => {
    const win = installTestEnv()
    const mountEl = new MiniElement('DIV')
    syncChatAndPreviewProject({
      project: { id: 'prj_k1', title: '算力中心可研' },
      files: [
        { id: 'fil_main_doc', filename: '可行性研究报告_v2.docx', path: '05 交付成稿/可行性研究报告_v2.docx' },
        { id: 'fil_xlsx', filename: '投资测算附表.xlsx', path: '04 财务测算/投资测算附表.xlsx' },
      ],
    })
    state.swarmBoardState = makeLiveSwarmSnapshot()

    const board = createV5SwarmHybridBoard({ mountEl, bindGlobalEvents: true })
    board.render()

    // 1. Click Roster member `policy-auditor` -> filters Posts to #281 and #282
    const auditorRow = mountEl.findAll((el) => el.dataset.v5SwarmMember === 'policy-auditor')[0]!
    auditorRow.click()
    expect(board.getState().filterMember).toBe('policy-auditor')
    const filteredRows = mountEl.queryByClass('v5-sw-post-row')
    expect(filteredRows.map((r) => r.dataset.v5SwarmSeq)).toEqual(['281', '282'])
    expect(mountEl.textContent).toContain('filter: policy-auditor')

    // 2. Selected post is #282 with inline doc links for `可行性研究报告_v2.docx §4.2` AND `README.md`
    const jumpBtns = mountEl.findAll((el) => el.dataset.v5SwarmJump === 'true')
    expect(jumpBtns.length).toBeGreaterThanOrEqual(2)
    expect(jumpBtns[0]!.textContent).toContain('可行性研究报告_v2.docx §4.2')
    expect(jumpBtns[1]!.textContent).toContain('README.md')

    // Click primary doc link -> dispatches CustomEvent('xuzhang:canvas-focus') to open doc @ §4.2 P.86!
    jumpBtns[0]!.click()
    const focusEvts = win.dispatched.filter((e) => e.type === 'xuzhang:canvas-focus')
    expect(focusEvts).toHaveLength(1)
    expect(focusEvts[0]!.detail).toMatchObject({
      projectId: 'prj_k1',
      view: 'doc',
      fileId: 'fil_main_doc',
      basename: '可行性研究报告_v2.docx',
      section: '§4.2',
      page: 86,
      highlight: 'SLA 响应矩阵',
      source: 'v5-swarm',
    })

    // Click README.md link -> dispatches view: 'brief'
    jumpBtns[1]!.click()
    const readmeFocus = win.dispatched.filter((e) => e.type === 'xuzhang:canvas-focus').at(-1)!
    expect(readmeFocus.detail).toMatchObject({
      view: 'brief',
      basename: 'README.md',
    })

    // 3. Click [clear] restores all 4 posts
    mountEl.findAll((el) => el.dataset.v5SwarmAction === 'clear-filter')[0]!.click()
    expect(board.getState().filterMember).toBeNull()
    expect(mountEl.queryByClass('v5-sw-post-row')).toHaveLength(4)

    // 4. Click older post #280 -> updates Message & pauses follow; resolves fileId from projectFiles!
    mountEl.findAll((el) => el.dataset.v5SwarmSeq === '280')[0]!.click()
    expect(board.getState().selectedSeq).toBe(280)
    expect(board.getState().follow).toBe(false)
    const msgJump = mountEl.findAll((el) => el.dataset.v5SwarmJump === 'true')[0]!
    expect(msgJump.textContent).toContain('投资测算附表.xlsx P.12')
    msgJump.click()
    const xlsxFocus = win.dispatched.filter((e) => e.type === 'xuzhang:canvas-focus').at(-1)!
    expect(xlsxFocus.detail).toMatchObject({
      view: 'doc',
      fileId: 'fil_xlsx',
      basename: '投资测算附表.xlsx',
      page: 12,
    })

    board.destroy()
  })

  it('auto-follows incoming live posts from xuzhang:v5-state-sync when follow is ON and holds selection when follow is OFF', () => {
    const win = installTestEnv()
    const mountEl = new MiniElement('DIV')
    state.swarmBoardState = makeLiveSwarmSnapshot()

    const board = createV5SwarmHybridBoard({ mountEl, bindGlobalEvents: true })
    board.render()
    expect(board.getState().selectedSeq).toBe(283)
    expect(board.getState().follow).toBe(true)

    // Incoming live post #284 via foundation hydrateV5EventIntoState + xuzhang:v5-state-sync
    hydrateV5EventIntoState({
      seq: 50,
      createdAt: '2026-12-26T21:21:08.000Z',
      payload: {
        kind: 'team_activity',
        taskType: 'swarm_post',
        summary: JSON.stringify({
          seq: 284,
          time: '21:21',
          who: 'main-drafter',
          tag: 'done',
          preview: '[done] 已补全 §4.3 分仓佐证',
          detail: '[done] 已补全 可行性研究报告_v2.docx §4.3 分仓佐证',
        }),
      },
    })
    win.dispatchEvent({ type: 'xuzhang:v5-state-sync', detail: { kind: 'swarm_board' } })

    expect(board.getState().selectedSeq).toBe(284)
    expect(board.getState().freshSeq).toBe(284)
    const row284 = mountEl.findAll((el) => el.dataset.v5SwarmSeq === '284')[0]!
    expect(row284.classList.contains('is-sel')).toBe(true)
    expect(row284.classList.contains('is-fresh')).toBe(true)

    // Pause follow by selecting #281 -> incoming #285 must NOT steal reading selection
    board.selectSeq(281)
    expect(board.getState().follow).toBe(false)
    hydrateV5EventIntoState({
      seq: 51,
      createdAt: '2026-12-26T21:22:00.000Z',
      payload: {
        kind: 'team_activity',
        taskType: 'swarm_post',
        summary: JSON.stringify({
          seq: 285,
          time: '21:22',
          who: 'coordinator',
          tag: 'done',
          preview: '✓ done 全部里程碑闭环',
          detail: '✓ done 全部里程碑闭环',
        }),
      },
    })
    win.dispatchEvent({ type: 'xuzhang:v5-state-sync', detail: { kind: 'swarm_board' } })
    expect(board.getState().selectedSeq).toBe(281)

    // Re-enabling follow jumps immediately to newest (#285)
    board.setFollow(true)
    expect(board.getState().selectedSeq).toBe(285)

    board.destroy()
  })

  it('wires full keyboard shortcuts (p, f, z, Enter, ArrowUp/ArrowDown) when focused and ignores editable inputs', () => {
    const win = installTestEnv()
    const mountEl = new MiniElement('DIV')
    state.activeLeftTab = 'swarm'
    state.activeSpace = 'repo'
    state.swarmBoardState = makeLiveSwarmSnapshot()

    const board = createV5SwarmHybridBoard({ mountEl, bindGlobalEvents: true })
    board.render()
    const paperEl = mountEl.querySelector('[data-v5-swarm-board="true"]')!

    const fireKey = (key: string, target: unknown = paperEl) => {
      let prevented = false
      win.dispatchEvent({
        type: 'keydown',
        key,
        target,
        preventDefault() {
          prevented = true
        },
      } as unknown as { type: string })
      return prevented
    }

    // ArrowUp steps from #283 -> #282 and pauses follow
    expect(fireKey('ArrowUp')).toBe(true)
    expect(board.getState().selectedSeq).toBe(282)
    expect(board.getState().follow).toBe(false)

    // ArrowDown steps back to #283 and restores follow
    expect(fireKey('ArrowDown')).toBe(true)
    expect(board.getState().selectedSeq).toBe(283)
    expect(board.getState().follow).toBe(true)

    // 'f' toggles follow off/on
    expect(fireKey('f')).toBe(true)
    expect(board.getState().follow).toBe(false)
    expect(fireKey('f')).toBe(true)
    expect(board.getState().follow).toBe(true)

    // 'z' toggles zoom mode (hides Magazine Top & Roster via .is-zoomed)
    expect(fireKey('z')).toBe(true)
    expect(board.getState().zoomed).toBe(true)
    expect(mountEl.querySelector('[data-v5-swarm-board="true"]')!.classList.contains('is-zoomed')).toBe(true)

    // 'Enter' hides and shows Message detail section
    expect(fireKey('Enter')).toBe(true)
    expect(board.getState().hideMessage).toBe(true)
    expect(mountEl.findAll((el) => el.dataset.v5SwarmMessage === 'true')[0]!.classList.contains('is-collapsed')).toBe(true)
    expect(fireKey('Enter')).toBe(true)
    expect(board.getState().hideMessage).toBe(false)

    // 'p' cycles filter member -> Escape clears filter -> second Escape exits zoom
    expect(fireKey('p')).toBe(true)
    expect(board.getState().filterMember).toBe('coordinator')
    expect(fireKey('Escape')).toBe(true)
    expect(board.getState().filterMember).toBeNull()
    expect(fireKey('Escape')).toBe(true)
    expect(board.getState().zoomed).toBe(false)

    // Editable input MUST NOT trigger Swarm shortcuts!
    const composerInput = new MiniElement('INPUT')
    expect(fireKey('z', composerInput)).toBe(false)
    expect(board.getState().zoomed).toBe(false)

    const textarea = new MiniElement('TEXTAREA')
    expect(fireKey('p', textarea)).toBe(false)
    expect(board.getState().filterMember).toBeNull()

    board.destroy()
  })

  it('neutralizes XSS payloads and scrubs secrets/local paths across Roster, Posts, Message, and tokenizer', () => {
    installTestEnv()
    const mountEl = new MiniElement('DIV')
    const xss = '<script>alert(1)</script><img src=x onerror=alert(2)>'
    state.swarmBoardState = {
      swarmId: 'sw_xss',
      title: `联合审查 ${xss}`,
      postCount: 1,
      overview: {
        percent: 50,
        doneMilestones: 1,
        totalMilestones: 2,
        streams: [{ name: `流 ${xss}`, done: 1, total: 2 }],
      },
      roster: [{ name: `agent_${xss}`, model: `Model ${xss}`, status: 'working', lastPostAgo: '刚刚' }],
      completedFolded: [`done_${xss}`],
      posts: [
        {
          seq: 1,
          time: '12:00',
          who: `agent_${xss}`,
          tag: 'pass',
          preview: `@lead ${xss} sk-live1234567890 C:\\Users\\ops\\secret.env`,
          detail: `@lead ${xss} Bearer topsecret.token C:\\Users\\ops\\secret.env 报告_v1.docx §2.1`,
        },
      ],
    }

    const board = createV5SwarmHybridBoard({ mountEl, bindGlobalEvents: false })
    board.render()

    expect(mountEl.findAll((el) => el.tagName === 'SCRIPT')).toHaveLength(0)
    expect(mountEl.findAll((el) => el.tagName === 'IMG')).toHaveLength(0)
    expect(mountEl.textContent).not.toContain('sk-live1234567890')
    expect(mountEl.textContent).not.toContain('topsecret.token')
    expect(mountEl.textContent).not.toContain('C:\\Users\\ops')

    // Tokenizer + doc ref extraction handles clean filenames safely
    const refs = extractDocReferences('核验 报告_v1.docx §2.1 与 README.md')
    expect(refs.map((r: { jump: { basename?: string } }) => r.jump.basename)).toEqual([
      '报告_v1.docx',
      'README.md',
    ])
    expect(refs[0]!.jump.section).toBe('§2.1')
    expect(refs[1]!.jump.view).toBe('brief')

    const tokens = tokenizeSwarmText('@qa **PASS** [done] [stall] 完成', { enableDocLinks: false })
    expect(tokens.filter((t: { type: string }) => t.type !== 'text').map((t: { type: string }) => t.type)).toEqual([
      'mention',
      'pass',
      'done',
      'warn',
    ])

    board.destroy()
  })

  it('auto-wires through createTeamBoardKit into #v5-swarm-board-mount and reveals on xuzhang:canvas-focus view=swarm', () => {
    const rootEl = new MiniElement('DIV')
    rootEl.id = 'v5-swarm-root'
    rootEl.classList.add('hidden')
    const mountEl = new MiniElement('DIV')
    mountEl.id = 'v5-swarm-board-mount'
    const win = installTestEnv({
      'v5-swarm-root': rootEl,
      'v5-swarm-board-mount': mountEl,
    })

    const kit = createTeamBoardKit({
      hybridMountEl: mountEl,
      hybridRootEl: rootEl,
    })

    expect(kit.getHybridBoard()).not.toBeNull()
    expect(mountEl.textContent).toContain('当前工程尚未启动专家团协作')

    // Fallback hydration via team-board-kit swarm events when state.swarmBoardState is null
    kit.ingestEvent({
      kind: 'swarm_board_snapshot',
      swarmId: 'sw_fallback',
      collaborationMode: 'swarm',
      snapshot: {
        swarmId: 'sw_fallback',
        goalTitle: '合规条款联审',
        mode: 'swarm',
        rosterSnapshot: [{ name: 'reviewer-1', label: 'reviewer-1', state: 'working', role: 'reviewer-1' }],
        threadsSnapshot: [{ id: 't1', title: '条款核验', progress: 100, completedTasks: 2, totalTasks: 2 }],
      },
    })
    kit.ingestEvent({
      kind: 'swarm_board_post',
      swarmId: 'sw_fallback',
      collaborationMode: 'swarm',
      post: {
        seq: 7,
        fromAgent: 'reviewer-1',
        fromLabel: 'reviewer-1',
        toAgents: ['coordinator'],
        toLabels: ['coordinator'],
        tag: 'done',
        summary: '已完成合规条文复核',
        timestamp: '2026-12-26T10:00:00Z',
      },
    })

    expect(mountEl.textContent).toContain('合规条款联审')
    expect(mountEl.textContent).toContain('100%')
    expect(mountEl.textContent).toContain('#7')

    // Focusing swarm tab via xuzhang:canvas-focus reveals #v5-swarm-root
    win.dispatchEvent({ type: 'xuzhang:canvas-focus', detail: { view: 'swarm' } })
    expect(rootEl.classList.contains('hidden')).toBe(false)

    kit.destroy()
  })
})
