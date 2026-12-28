import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BID_DELIVERY_RECIPE_V1 } from '@agentrouter-top/container-protocol'
// @ts-expect-error Untyped browser ESM module tested in Node
import { renderCommsRichBlock } from '../web/features/v5-extras/comms-blocks.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV5ShellController } from '../web/features/v5-shell/index.js'
import {
  buildLatestBundleZipUrl,
  computeLatestDeliverableState,
  isLatestDeliverableBundleEvent,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-shell/latest-bundle-helper.js'
import {
  createInitialIgaState,
  formatIgaSelectionMessage,
  normalizeDesignComparisonSpec,
  renderIgaComparisonCard,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-stream/iga-comparison-card.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV5StreamDock } from '../web/features/v5-stream/index.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { renderInteractiveCard } from '../web/modules/cards.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { resetV5TurnTelemetryState, state, syncChatAndPreviewProject } from '../web/modules/state.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')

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
  src = ''
  alt = ''
  download = ''
  rel = ''
  target = ''
  placeholder = ''
  disabled = false
  scrollTop = 0
  scrollHeight = 400
  clientHeight = 400
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  childNodes: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  classList = new MiniClassList()
  private listeners = new Map<string, Array<(e: unknown) => void>>()
  private _text = ''

  constructor(tagName = 'DIV') {
    this.tagName = tagName.toUpperCase()
  }
  get className() {
    return this.classList.toString()
  }
  set className(val: string) {
    this.classList.syncFromString(val)
  }
  get firstChild(): MiniElement | MiniTextNode | null {
    return this.childNodes[0] ?? null
  }
  get children(): MiniElement[] {
    return this.childNodes.filter((c): c is MiniElement => c instanceof MiniElement)
  }
  get textContent(): string {
    return this.childNodes.length === 0 ? this._text : this.childNodes.map((c) => c.textContent).join('')
  }
  set textContent(val: string) {
    this._text = String(val ?? '')
    this.childNodes = []
  }
  setAttribute(name: string, val: string) {
    const s = String(val)
    this.attributes.set(name, s)
    if (name === 'id') this.id = s
    if (name === 'class') this.classList.syncFromString(s)
    if (name === 'title') this.title = s
    if (name === 'href') this.href = s
    if (name === 'src') this.src = s
    if (name.startsWith('data-')) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
      this.dataset[camel] = s
    }
  }
  getAttribute(name: string) {
    if (name === 'id') return this.id || null
    if (name === 'class') return this.className || null
    if (name === 'title') return this.title || this.attributes.get('title') || null
    if (name === 'href') return this.href || this.attributes.get('href') || null
    if (name === 'src') return this.src || this.attributes.get('src') || null
    return this.attributes.get(name) ?? null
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
    for (const n of nodes) this.appendChild(typeof n === 'string' ? new MiniTextNode(n) : n)
  }
  insertBefore<T extends MiniElement | MiniTextNode>(node: T, ref: MiniElement | MiniTextNode | null): T {
    if (!ref) return this.appendChild(node)
    const idx = this.childNodes.indexOf(ref)
    if (idx < 0) return this.appendChild(node)
    node.parentNode = this
    this.childNodes.splice(idx, 0, node)
    return node
  }
  replaceChildren(...nodes: Array<MiniElement | MiniTextNode | string>) {
    this.childNodes = []
    this._text = ''
    for (const n of nodes) this.appendChild(typeof n === 'string' ? new MiniTextNode(n) : n)
  }
  removeChild<T extends MiniElement | MiniTextNode>(node: T): T {
    const idx = this.childNodes.indexOf(node)
    if (idx >= 0) this.childNodes.splice(idx, 1)
    node.parentNode = null
    return node
  }
  remove() {
    if (!this.parentNode) return
    const idx = this.parentNode.childNodes.indexOf(this)
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1)
    this.parentNode = null
  }
  contains(target: unknown): boolean {
    if (target === this) return true
    return this.childNodes.some((c) => c === target || (c instanceof MiniElement && c.contains(target)))
  }
  closest(sel: string): MiniElement | null {
    let cur: MiniElement | null = this
    while (cur) {
      if (cur.matchesSimpleSelector(sel)) return cur
      cur = cur.parentNode
    }
    return null
  }
  focus() {}
  getBoundingClientRect() {
    return { top: 80, bottom: 110, left: 10, right: 240, width: 230, height: 30 }
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    const arr = this.listeners.get(type) ?? []
    arr.push(fn)
    this.listeners.set(type, arr)
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((l) => l !== fn))
  }
  dispatchEvent(evtOrType: string | Record<string, unknown>, payload: Record<string, unknown> = {}) {
    const type = typeof evtOrType === 'string' ? evtOrType : String(evtOrType.type)
    const evt =
      typeof evtOrType === 'string'
        ? { type, target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...payload }
        : { preventDefault() {}, stopPropagation() {}, target: this, currentTarget: this, ...evtOrType }
    for (const fn of (this.listeners.get(type) ?? []).slice()) fn(evt)
    return true
  }
  click() {
    if (this.disabled) return
    this.dispatchEvent('click')
  }
  matchesSimpleSelector(simple: string): boolean {
    const trimmed = simple.trim()
    if (!trimmed) return false
    const attrEq = trimmed.match(/^\[([^=\]]+)="([^"]*)"\]$/)
    if (attrEq) {
      const k = attrEq[1]!
      const v = attrEq[2]!
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
        return this.dataset[camel] === v || this.getAttribute(k) === v
      }
      return this.getAttribute(k) === v
    }
    const attrHas = trimmed.match(/^\[([^=\]]+)\]$/)
    if (attrHas) {
      const k = attrHas[1]!
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
        return camel in this.dataset || this.attributes.has(k)
      }
      return this.attributes.has(k)
    }
    const parts = trimmed.match(/([#.][A-Za-z0-9_-]+|\[[^\]]+\]|[A-Za-z][A-Za-z0-9_-]*)/g) ?? []
    if (parts.length === 0) return false
    for (const part of parts) {
      if (part.startsWith('#') && this.id !== part.slice(1)) return false
      if (part.startsWith('.') && !this.classList.contains(part.slice(1))) return false
      if (part.startsWith('[') && !this.matchesSimpleSelector(part)) return false
      if (!part.startsWith('#') && !part.startsWith('.') && !part.startsWith('[')) {
        if (this.tagName.toLowerCase() !== part.toLowerCase()) return false
      }
    }
    return true
  }
  querySelectorAll(selector: string): MiniElement[] {
    const chain = selector.trim().split(/\s+/).filter(Boolean)
    if (chain.length === 0) return []
    const findAll = (root: MiniElement, simple: string): MiniElement[] => {
      const out: MiniElement[] = []
      const walk = (n: MiniElement) => {
        for (const ch of n.childNodes) {
          if (ch instanceof MiniElement) {
            if (ch.matchesSimpleSelector(simple)) out.push(ch)
            walk(ch)
          }
        }
      }
      walk(root)
      return out
    }
    let roots: MiniElement[] = [this]
    for (const step of chain) {
      const next = new Set<MiniElement>()
      for (const r of roots) for (const hit of findAll(r, step)) next.add(hit)
      roots = Array.from(next)
    }
    return roots
  }
  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

function createMiniEnv() {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const docListeners = new Map<string, Array<(e: unknown) => void>>()
  const winListeners = new Map<string, Array<(e: unknown) => void>>()
  const body = new MiniElement('body')
  const doc = {
    body,
    documentElement: new MiniElement('html'),
    activeElement: null as MiniElement | null,
    createElement: (tag: string) => new MiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (txt: string) => new MiniTextNode(txt),
    getElementById: (id: string) => body.querySelector(`#${id}`),
    querySelector: (sel: string) => body.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
    addEventListener(type: string, fn: (e: unknown) => void) {
      const arr = docListeners.get(type) ?? []
      arr.push(fn)
      docListeners.set(type, arr)
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      docListeners.set(type, (docListeners.get(type) ?? []).filter((x) => x !== fn))
    },
  }
  const appEl = new MiniElement('div')
  appEl.id = 'app'
  const mountsEl = new MiniElement('div')
  mountsEl.id = 'v5-workroom-mounts'
  const shellRoot = new MiniElement('div')
  shellRoot.id = 'v5-shell-root'
  for (const id of [
    'v5-shell-topbar-mount',
    'v5-shell-rail-mount',
    'v5-shell-identity-dialog-mount',
    'v5-shell-account-popover-mount',
    'v5-shell-notify-popover-mount',
    'v5-shell-confirm-popover-mount',
  ]) {
    const slot = new MiniElement('div')
    slot.id = id
    shellRoot.appendChild(slot)
  }
  const streamRoot = new MiniElement('div')
  streamRoot.id = 'v5-stream-root'
  for (const id of [
    'v5-sse-whisper-mount',
    'v5-s2d-stream-mount',
    'v5-dock-layer2-mount',
    'v5-c3-composer-mount',
    'v5-a3-console-mount',
  ]) {
    const slot = new MiniElement('div')
    slot.id = id
    streamRoot.appendChild(slot)
  }
  mountsEl.append(shellRoot, streamRoot)
  appEl.appendChild(mountsEl)
  body.appendChild(appEl)

  const blobUrls: string[] = []
  const win = {
    innerWidth: 1440,
    innerHeight: 900,
    URL: {
      createObjectURL: () => {
        const u = `blob:mock-${blobUrls.length + 1}`
        blobUrls.push(u)
        return u
      },
      revokeObjectURL: () => {},
    },
    location: { href: 'http://localhost:3000/', pathname: '/', search: '', hash: '' },
    addEventListener(type: string, fn: (e: unknown) => void) {
      const arr = winListeners.get(type) ?? []
      arr.push(fn)
      winListeners.set(type, arr)
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      winListeners.set(type, (winListeners.get(type) ?? []).filter((x) => x !== fn))
    },
    dispatchEvent(evt: { type: string; detail?: unknown }) {
      for (const fn of (winListeners.get(evt.type) ?? []).slice()) fn(evt)
      return true
    },
  }
  ;(globalThis as unknown as { document: unknown }).document = doc
  ;(globalThis as unknown as { window: unknown }).window = win
  return {
    doc,
    win,
    blobUrls,
    restore() {
      ;(globalThis as unknown as { document: unknown }).document = prevDoc
      ;(globalThis as unknown as { window: unknown }).window = prevWin
    },
  }
}

const SAMPLE_EXCERPT_A =
  '本方案采用高密度评分对照表结构，开篇即以「9 大核心技术评分项 × 实测证据索引」总览表锁死评标专家第一印象。每一项响应严格附带可核验的验收口径、交付周期里程碑与边界条件清单，确保评审专家在 3 分钟内完成高分项核验，避免大段空泛描述带来的失分风险。在核心系统切换章节，我们进一步将业务停机窗口、双轨并行验证标准、回退触发阈值与责任人签字清单浓缩为单页执行矩阵，逐一对应招标文件第 4.2 至 4.9 条加分细则，并直接挂接历史同类项目的第三方压测报告编号与现场验收纪要页码，做到每一条技术承诺都有据可查、有数可算、有责可追，显著提升技术标评审得分稳定性。'
const SAMPLE_EXCERPT_B =
  '围绕甲方业务痛点与一线运维落地场景，本方案以「先讲清为什么改、再展示改完什么样」的直白叙事主线展开。先用一页管理层决策摘要给出总投入、见效周期与风险兜底措施，随后按业务角色逐层拆解操作闭环，让非技术背景的决策评委也能一眼看懂核心价值。'
const SAMPLE_EXCERPT_C =
  '面向严格合规审计场景，本方案以国家标准条文与行业监管基线为骨架，逐条映射等保、数据脱敏、双活容灾与审计留痕要求。所有架构图与配置清单均遵循零风险保守基线，优先保障零扣分与零合规瑕疵，适合评标权重偏向资质安全与稳定交付的项目。'

describe('Bucket 2 UX Craft Upgrades: Latest Deliverable Badge + 1-Click ZIP + IGA Coarse-to-Fine Comparison Card', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    syncChatAndPreviewProject({ project: null, files: [], annotations: [], masterDoc: null })
    state.previewArtifacts = []
    resetV5TurnTelemetryState()
  })

  it('1. Left Deliverables Directory Tree spotlights latest official deliverables with 「最新定稿」, dims & collapses archived/old versions, and triggers 1-click latest-bundle.zip download', async () => {
    const env = createMiniEnv()
    const prevFetch = globalThis.fetch
    const toastCalls: Array<{ msg: string; tone: string }> = []
    const fetchedUrls: string[] = []
    globalThis.fetch = vi.fn(async (url: string) => {
      fetchedUrls.push(String(url))
      return {
        ok: true,
        status: 200,
        headers: {
          get: (k: string) => {
            const lk = k.toLowerCase()
            if (lk === 'content-type') return 'application/zip'
            if (lk === 'content-disposition') {
              return `attachment; filename="bundle.zip"; filename*=UTF-8''${encodeURIComponent('标书项目-最新正式送审包.zip')}`
            }
            if (lk === 'x-pack-file-count') return '2'
            return null
          },
        },
        blob: async () => new Blob(['PK\x03\x04mock'], { type: 'application/zip' }),
        arrayBuffer: async () => new Uint8Array([80, 75, 3, 4]).buffer,
      } as unknown as Response
    }) as unknown as typeof fetch

    try {
      const files = [
        { id: 'f_v14', area: 'deliverables', path: '技术方案_V1.4.docx', filename: '技术方案_V1.4.docx', updatedAt: '2026-12-28T09:00:00.000Z' },
        { id: 'f_v15', area: 'deliverables', path: '正式交付/技术方案_V1.5.docx', filename: '技术方案_V1.5.docx', updatedAt: '2026-12-28T10:00:00.000Z' },
        { id: 'f_price', area: 'deliverables', path: '报价单.xlsx', filename: '报价单.xlsx', updatedAt: '2026-12-28T10:05:00.000Z' },
        { id: 'f_arch', area: 'deliverables', path: 'archived/技术方案_V1.3.docx', filename: '技术方案_V1.3.docx', updatedAt: '2026-12-27T08:00:00.000Z' },
        { id: 'f_facts', area: 'deliverables', path: '00-facts/facts.md', filename: 'facts.md', updatedAt: '2026-12-28T09:50:00.000Z' },
      ]

      // Pure classifier matches backend rules
      const latestState = computeLatestDeliverableState(files, [])
      expect(Array.from(latestState.latestFileIds).sort()).toEqual(['f_price', 'f_v15'])
      expect(Array.from(latestState.supersededFileIds).sort()).toEqual(['f_arch', 'f_v14'])

      state.definition = BID_DELIVERY_RECIPE_V1
      state.layer = 'workroom'
      state.viewMode = 'workroom'
      state.activeSpace = 'repo'
      state.activeLeftTab = 'brief'
      state.me = { authenticated: true, isGuest: false, subject: 'usr_ux_1', name: 'Pilot' }
      const repo = { id: 'prj_ux_bundle_1', title: '标书项目', latestVersion: 'v1.5', status: 'in_progress' }
      state.projects = [repo]
      syncChatAndPreviewProject({ project: repo, files })

      const shell = createV5ShellController(
        { showToast: (msg: string, tone: string) => toastCalls.push({ msg, tone }) },
        { doc: env.doc, win: env.win },
      )
      shell.mount()

      // Latest official files spotlighted with 「最新定稿」 badge
      const v15Leaf = env.doc.querySelector('[data-file-id="f_v15"]')!
      expect(v15Leaf.classList.contains('is-latest-official')).toBe(true)
      expect(v15Leaf.dataset.latestOfficial).toBe('true')
      expect(v15Leaf.querySelector('[data-testid="latest-badge-f_v15"]')?.textContent).toBe('最新定稿')

      // Older _V1.4 dimmed as superseded history (never gets 「最新定稿」!)
      const v14Leaf = env.doc.querySelector('[data-file-id="f_v14"]')!
      expect(v14Leaf.classList.contains('is-superseded-history')).toBe(true)
      expect(v14Leaf.querySelector('[data-testid="latest-badge-f_v14"]')).toBeNull()
      expect(v14Leaf.textContent).toContain('旧版')

      // `archived/` folder is dimmed AND collapsed by default so user never grabs old files
      const archivedFolderRow = env.doc.querySelector('[data-raw-path="archived"]')!
      expect(archivedFolderRow.classList.contains('is-archived-folder')).toBe(true)
      expect(archivedFolderRow.getAttribute('aria-expanded')).toBe('false')

      // 1-click 「一键打包下载最新送审包」 button calls /deliverables/latest-bundle.zip
      fetchedUrls.length = 0
      const zipBtn = env.doc.getElementById('v5-rail-latest-bundle-btn')!
      expect(zipBtn).not.toBeNull()
      expect(zipBtn.textContent).toContain('一键打包下载最新送审包')
      zipBtn.click()
      await vi.waitFor(() => expect(env.blobUrls).toHaveLength(1))
      expect(fetchedUrls).toContain(buildLatestBundleZipUrl('prj_ux_bundle_1'))
      expect(toastCalls.some((t) => t.tone === 'ok' && t.msg.includes('最新正式送审包.zip'))).toBe(true)

      shell.destroy()
    } finally {
      globalThis.fetch = prevFetch
      env.restore()
    }
  })

  it('2. deliverable_bundle cards (classic cards.js & V5 S2-D stream) spotlight latest bundle and dim superseded bundle', () => {
    const env = createMiniEnv()
    try {
      const events = [
        {
          seq: 10,
          createdAt: '2026-12-28T09:00:00.000Z',
          actor: { role: 'agent' },
          payload: {
            kind: 'card',
            cardId: 'crd_deliv_v14',
            status: 'open',
            card: {
              type: 'deliverable_bundle',
              version: 'v1.4',
              title: '阶段交付 v1.4',
              summary: '初版送审稿',
              files: [{ fileId: 'f14', filename: '技术方案_V1.4.docx', path: '技术方案_V1.4.docx', mimeType: 'application/docx', bytes: 2048, sha256: 'a'.repeat(64) }],
            },
          },
        },
        {
          seq: 20,
          createdAt: '2026-12-28T09:35:00.000Z',
          actor: { role: 'agent' },
          payload: {
            kind: 'card',
            cardId: 'crd_deliv_v15',
            status: 'open',
            card: {
              type: 'deliverable_bundle',
              version: 'v1.5',
              title: '终版交付 v1.5',
              summary: '已合入全部最新修改',
              files: [{ fileId: 'f15', filename: '技术方案_V1.5.docx', path: '技术方案_V1.5.docx', mimeType: 'application/docx', bytes: 4096, sha256: 'b'.repeat(64) }],
            },
          },
        },
      ]

      expect(isLatestDeliverableBundleEvent(events, 'crd_deliv_v14', 10)).toBe(false)
      expect(isLatestDeliverableBundleEvent(events, 'crd_deliv_v15', 20)).toBe(true)

      // A. Classic cards.js renderer
      const project = { id: 'prj_card_1', title: '测试工程', status: 'in_progress' }
      const oldCard = renderInteractiveCard({
        cardId: 'crd_deliv_v14',
        card: events[0]!.payload.card,
        isResponded: false,
        eventSeq: 10,
        project,
        definition: BID_DELIVERY_RECIPE_V1,
        events,
      })
      expect(oldCard.classList.contains('is-superseded-deliverable-bundle')).toBe(true)
      expect(oldCard.textContent).toContain('历史版本')
      expect(oldCard.querySelector('[data-action="download-latest-bundle"]')).toBeNull()

      const latestCard = renderInteractiveCard({
        cardId: 'crd_deliv_v15',
        card: events[1]!.payload.card,
        isResponded: false,
        eventSeq: 20,
        project,
        definition: BID_DELIVERY_RECIPE_V1,
        events,
      })
      expect(latestCard.classList.contains('is-latest-deliverable-bundle')).toBe(true)
      expect(latestCard.textContent).toContain('最新定稿')
      expect(latestCard.querySelector('[data-action="download-latest-bundle"]')?.textContent).toContain('一键打包下载最新送审包')

      // B. V5 S2-D Stream renderer
      state.activeProjectId = 'prj_card_1'
      state.activeProject = project
      state.events = events
      const dock = createV5StreamDock({
        doc: env.doc,
        win: env.win,
        onSendMessage: vi.fn(),
        onRespondCard: vi.fn(),
      })!
      dock.syncFromState()

      const strips = env.doc.querySelectorAll('.v5-decision-strip')
      expect(strips).toHaveLength(2)
      expect(strips[0]!.classList.contains('is-superseded-deliverable-bundle')).toBe(true)
      expect(strips[0]!.textContent).toContain('历史版本')
      expect(strips[1]!.classList.contains('is-latest-deliverable-bundle')).toBe(true)
      expect(strips[1]!.textContent).toContain('最新定稿')
      expect(strips[1]!.querySelector('[data-action="download-latest-bundle"]')?.textContent).toContain('一键打包下载最新送审包')

      dock.destroy()
    } finally {
      env.restore()
    }
  })

  it('3. IGA Comparison Card renders 3 side-by-side porcelain cards + mobile pill tabs, supports 1-click pick AND multi-direction mix note, never double-submits, and uses zero academic jargon', async () => {
    const env = createMiniEnv()
    try {
      const comparisonBlock = {
        type: 'design_comparison',
        id: 'cmp_bid_style_1',
        title: '技术标核心章节写作方向对比',
        summary: '先定基调再展开全文，避免整篇返工。',
        options: [
          {
            id: 'opt_dense',
            title: '高密度评分对照版',
            tag: '评分直击派',
            summary: '表格先行、证据锚定，方便评委快速打分。',
            pros: ['评分点覆盖最清晰', '数据密度高、说服力强'],
            tradeoffs: ['阅读节奏偏紧凑'],
            sampleExcerpt: SAMPLE_EXCERPT_A,
          },
          {
            id: 'opt_direct',
            title: '管理层直白叙事版',
            stance: '决策直白派',
            summary: '先讲价值与投入产出，再拆执行闭环。',
            pros: ['非技术评委易读懂', '语气自然不生硬'],
            tradeoffs: ['技术参数集中在附录'],
            sampleExcerpt: SAMPLE_EXCERPT_B,
          },
          {
            id: 'opt_strict',
            title: '合规审计稳健版',
            tag: '稳健合规派',
            summary: '紧扣国家标准与监管条款，零扣分优先。',
            pros: ['零合规瑕疵', '审计留痕完整'],
            tradeoffs: ['差异化亮点略保守'],
            sampleExcerpt: SAMPLE_EXCERPT_C,
          },
        ],
      }

      // A. Direct component test: 3-col desktop grid + mobile tabs + excerpt toggle + 1-click 「采用此方向」
      const spec = normalizeDesignComparisonSpec(comparisonBlock, { source: 'text_comparison' })!
      const st1 = createInitialIgaState(spec)
      const submitted1: Array<Record<string, unknown>> = []
      let el1: MiniElement | null = null
      const rerender1 = () => {
        el1 = renderIgaComparisonCard({
          doc: env.doc,
          existingEl: el1,
          spec,
          cardState: st1,
          onSubmitSelection: async (sel: Record<string, unknown>) => {
            submitted1.push(sel)
          },
          onRerender: rerender1,
        })
      }
      rerender1()

      expect(el1!.classList.contains('is-cols-3')).toBe(true)
      expect(el1!.querySelectorAll('.v5-iga-opt-card')).toHaveLength(3)
      // Mobile segmented pill tabs (`方向 A | 方向 B | 方向 C`)
      const tabs = el1!.querySelectorAll('.v5-iga-tab-btn')
      expect(tabs.map((t) => t.textContent)).toEqual(['方向 A', '方向 B', '方向 C'])
      expect(el1!.querySelectorAll('.v5-iga-opt-card')[0]!.classList.contains('is-mobile-active')).toBe(true)
      tabs[1]!.click()
      expect(el1!.querySelectorAll('.v5-iga-opt-card')[1]!.classList.contains('is-mobile-active')).toBe(true)

      // Sample excerpt rendered with expand/collapse toggle for 300+ char sketches
      expect(el1!.textContent).toContain('样稿节选')
      const excerptToggle = el1!.querySelector('[data-iga-excerpt-toggle="opt_dense"]')!
      expect(excerptToggle).not.toBeNull()
      expect(excerptToggle.textContent).toBe('展开完整样稿')
      excerptToggle.click()
      expect(el1!.querySelector('[data-iga-excerpt-toggle="opt_dense"]')?.textContent).toBe('收起样稿')

      // Click 1-click 「采用此方向」 on Direction B -> submits once, settles permanently
      const pickB = el1!.querySelector('[data-iga-pick="opt_direct"]')!
      expect(pickB.textContent).toBe('采用此方向')
      pickB.click()
      await vi.waitFor(() => expect(submitted1).toHaveLength(1))
      expect(String(submitted1[0]!.messageText)).toContain('方向 B')
      expect(String(submitted1[0]!.messageText)).toContain('管理层直白叙事版')
      expect(el1!.dataset.decisionState).toBe('confirmed')
      expect(el1!.textContent).toContain('已选定方向')
      // Zero academic jargon
      for (const banned of ['遗传算法', '交叉', '种群', '适应度', '染色体']) {
        expect(el1!.textContent).not.toContain(banned)
        expect(String(submitted1[0]!.messageText)).not.toContain(banned)
      }

      // B. S2-D stream integration: Hybrid Mix («混搭多个方向的优点») sends plain-language chat message & never double-submits
      const sentMessages: string[] = []
      state.activeProjectId = 'prj_iga_1'
      state.activeProject = { id: 'prj_iga_1', title: 'IGA 测试项目', status: 'in_progress' }
      state.events = [
        {
          seq: 1,
          createdAt: '2026-12-28T10:00:00.000Z',
          actor: { role: 'agent' },
          payload: {
            kind: 'text',
            body: '我先拟了 3 个写作方向的粗稿样段，你可以直接采纳其一，或者混搭优点：',
            meta: { designComparison: comparisonBlock },
          },
        },
      ]
      const dock = createV5StreamDock({
        doc: env.doc,
        win: env.win,
        onSendMessage: async (body: string) => {
          sentMessages.push(body)
        },
      })!
      dock.syncFromState()

      const igaCard = env.doc.querySelector('.v5-iga-card')!
      expect(igaCard).not.toBeNull()
      const mixToggle = igaCard.querySelector('[data-iga-mix-toggle="1"]')!
      expect(mixToggle.textContent).toContain('混搭多个方向的优点')
      mixToggle.click()

      // Submit button stays disabled with 0 or 1 selected directions
      expect(igaCard.querySelector('[data-iga-mix-submit="1"]')!.disabled).toBe(true)
      igaCard.querySelector('[data-iga-mix-pill="opt_dense"]')!.click()
      expect(igaCard.querySelector('[data-iga-mix-submit="1"]')!.disabled).toBe(true)
      igaCard.querySelector('[data-iga-mix-pill="opt_direct"]')!.click()
      expect(igaCard.querySelector('[data-iga-mix-submit="1"]')!.disabled).toBe(false)

      // Enter 1-line mix note & click submit twice rapidly -> sends ONCE & settles cleanly!
      const noteInput = igaCard.querySelector('[data-iga-mix-note="1"]')!
      noteInput.value = '要 A 的高密度表格 + B 的直白语气'
      noteInput.dispatchEvent('input')
      const mixSubmitBtn = igaCard.querySelector('[data-iga-mix-submit="1"]')!
      mixSubmitBtn.click()
      mixSubmitBtn.click()

      await vi.waitFor(() => expect(env.doc.querySelector('.v5-iga-settled')).not.toBeNull())
      expect(sentMessages).toHaveLength(1)
      expect(sentMessages[0]).toContain('方向 A')
      expect(sentMessages[0]).toContain('方向 B')
      expect(sentMessages[0]).toContain('要 A 的高密度表格 + B 的直白语气')
      for (const banned of ['遗传算法', '交叉', '种群', '适应度', '染色体']) {
        expect(sentMessages[0]).not.toContain(banned)
      }

      // Settled state persists across re-sync (even after customer reply event arrives — never reverts!)
      state.events = [...state.events, { seq: 2, createdAt: '2026-12-28T10:01:00.000Z', actor: { role: 'customer' }, payload: { kind: 'text', body: sentMessages[0] } }]
      dock.syncFromState()
      const settledEl = env.doc.querySelector('.v5-iga-settled')!
      expect(settledEl).not.toBeNull()
      expect(settledEl.dataset.decisionState).toBe('confirmed')
      expect(settledEl.textContent).toContain('要 A 的高密度表格 + B 的直白语气')

      // C. Backward compatibility with legacy comms-blocks.js design_comparison (label/pros/cons/unsafe imageUrl)
      const commsActions: Array<Record<string, unknown>> = []
      const legacyBlock = renderCommsRichBlock({
        type: 'design_comparison', id: 'dc_legacy', title: '旧版排版对比',
        options: [
          { id: 'l1', label: '方案一', summary: '紧凑布局', pros: ['清晰'], cons: ['偏密'], imageUrl: 'javascript:alert(1)' },
          { id: 'l2', label: '方案二', summary: '宽松留白', pros: ['舒适'], cons: ['页数多'], imageUrl: '/api/container/v1/files/img_1' },
        ],
      }, { doc: env.doc, onAction: (a: Record<string, unknown>) => commsActions.push(a) })!
      expect(legacyBlock.dataset.blockType).toBe('decision_picker')
      expect(legacyBlock.querySelectorAll('img')).toHaveLength(1)
      expect(legacyBlock.querySelector('img')?.src).toBe('/api/container/v1/files/img_1')
      legacyBlock.querySelector('[data-iga-pick="l2"]')?.click()
      await vi.waitFor(() => expect(commsActions).toHaveLength(1))
      expect(commsActions[0]).toMatchObject({ action: 'decide', selectedOptionId: 'l2' })

      // Verify plain-language formatter directly
      expect(formatIgaSelectionMessage({ mode: 'single', selectedOptions: [{ code: '方向 A', title: '高密度版', stance: '评分直击派' }] }))
        .toBe('我采用「方向 A · 高密度版（评分直击派）」，请按这个方向展开正式成稿。')

      dock.destroy()
    } finally {
      env.restore()
    }
  })

  it('4. Craft & Quality Gates: <= 800L per new module, 0 backdrop-filter, 0 .innerHTML=, 0 window.confirm, 0 banned jargon, 0px mobile overflow guards', async () => {
    const newFiles = [
      'apps/container-runtime/server/domains/projects/latest-deliverables-bundle.ts',
      'apps/container-runtime/web/features/v5-shell/latest-bundle-helper.js',
      'apps/container-runtime/web/features/v5-stream/iga-comparison-card.js',
      'apps/container-runtime/web/styles/features/v5-shell/latest-bundle-badge.css',
      'apps/container-runtime/web/styles/features/v5-stream/iga-comparison-card.css',
      'apps/container-runtime/web/styles/features/workroom/latest-bundle-cards.css',
    ]

    for (const rel of newFiles) {
      const src = await readFile(path.join(REPO_ROOT, rel), 'utf8')
      const lines = src.split(/\r?\n/).length
      expect(lines, `${rel} must be <= 800 lines`).toBeLessThanOrEqual(800)
      expect(src.toLowerCase(), `${rel} must have 0 backdrop-filter`).not.toContain('backdrop-filter')
      expect(src, `${rel} must have 0 .innerHTML =`).not.toMatch(/\.innerHTML\s*=/)
      expect(src, `${rel} must have 0 window.confirm`).not.toContain('window.confirm')
      expect(src, `${rel} must have 0 academic GA jargon`).not.toMatch(/遗传算法|染色体|适应度|种群/)
    }

    // Verify mobile 390x844 zero-overflow responsive rules exist in iga-comparison-card.css
    const igaCss = await readFile(
      path.join(REPO_ROOT, 'apps/container-runtime/web/styles/features/v5-stream/iga-comparison-card.css'),
      'utf8',
    )
    expect(igaCss).toContain('@media (max-width: 767px)')
    expect(igaCss).toContain('.v5-iga-mobile-tabs')
    expect(igaCss).toContain('overflow-x: clip')
    expect(igaCss).toContain('grid-template-columns: minmax(0, 1fr)')
    expect(igaCss).toContain('margin-top: auto')
  })
})
