import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { build } from 'esbuild'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ThreadRichBlockSchema } from '@agentrouter-top/container-protocol'
import {
  sanitizeThreadRichBlocks,
  summarizeRichBlocks,
} from '../server/domains/signals/platform-threads-helpers.ts'
import { readResolvedWebCss, WEB_DIR } from './helpers/read-web-css.ts'
import {
  resetV5TurnTelemetryState,
  state,
  syncChatAndPreviewProject,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/state.js'
import {
  COMMS_BLOCK_PRIMITIVES,
  bootstrapV5Extras,
  createCommsModalController,
  deriveBlockRenderState,
  extrasApi,
  isSafeRichImageUrl,
  renderCommsLightbox,
  renderCommsRichBlock,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-extras/index.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createTopbarPopoversController } from '../web/features/v5-shell/topbar-popovers.js'

const EXTRAS_JS_DIR = path.join(WEB_DIR, 'features', 'v5-extras')
const COMMS_BLOCKS_PATH = path.join(EXTRAS_JS_DIR, 'comms-blocks.js')
const COMMS_MODAL_PATH = path.join(EXTRAS_JS_DIR, 'comms-modal.js')
const COMMS_CSS_PATH = path.join(WEB_DIR, 'styles', 'features', 'v5-extras', 'comms-modal.css')

// ---- Lightweight Deterministic DOM Harness --------------------------------------------------------------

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
  checked = false
  hidden = false
  multiple = false
  placeholder = ''
  title = ''
  href = ''
  src = ''
  alt = ''
  rows = 1
  autocomplete = ''
  disabled = false
  focused = false
  scrollTop = 0
  scrollHeight = 420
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
  append(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (const n of nodes) {
      this.appendChild(typeof n === 'string' ? new MiniTextNode(n) : n)
    }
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
    else if (k === 'src') this.src = s
    else if (k === 'alt') this.alt = s
    else if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
      this.dataset[camel] = s
    }
  }
  getAttribute(name: string): string | null {
    const k = name.toLowerCase()
    if (k === 'id') return this.id || null
    if (k === 'class') return this.className || null
    if (k === 'src') return this.src || null
    if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
      if (this.dataset[camel] !== undefined) return this.dataset[camel]
    }
    return this.attributes.has(k) ? this.attributes.get(k)! : null
  }
  removeAttribute(name: string) {
    this.attributes.delete(name.toLowerCase())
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
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn(eventObj)
    }
    return true
  }
  click() {
    if (this.disabled) return
    this.dispatchEvent({ type: 'click' })
  }
  focus() {
    this.focused = true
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
      } else {
        if (this.tagName !== part.toUpperCase()) return false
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
  const docListeners = new Map<string, Array<(e: unknown) => void>>()
  const winListeners = new Map<string, Array<(e: unknown) => void>>()
  const dispatchedEvents: Array<{ type: string; detail: unknown }> = []

  const doc = {
    body,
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
      for (const fn of [...(docListeners.get(type) ?? [])]) fn(evt)
      return true
    },
  }

  const win: Record<string, unknown> & {
    location: { pathname: string; origin: string; reload: ReturnType<typeof vi.fn> }
    addEventListener: (type: string, fn: (e: unknown) => void) => void
    removeEventListener: (type: string, fn: (e: unknown) => void) => void
    dispatchEvent: (evt: { type: string; detail?: unknown }) => boolean
  } = {
    location: { pathname: '/', origin: 'https://xuzhang.example.com', reload: vi.fn() },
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

  return { doc, win, body, dispatchedEvents }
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
  state.me = null
  state.activeSpace = 'repo'
  state.activeLeftTab = 'brief'
  state.platformCommsUnreadCount = 0
}

// ==========================================================================================================

describe('XuZhang V5 Universal Platform Comms Fixed-Geometry Modal (920x640) & 8-Block Kit', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    resetAppState()
  })

  // ---- 1. Static Craft, Line Budget, Fixed-Geometry CSS & ESM Bundle Audit ----
  it('enforces line budgets, 0 innerHTML, 0 backdrop-filter, fixed 920x640px CSS geometry, and clean ESM bundle', async () => {
    const [blocksSrc, modalSrc, cssSrc] = await Promise.all([
      readFile(COMMS_BLOCKS_PATH, 'utf8'),
      readFile(COMMS_MODAL_PATH, 'utf8'),
      readFile(COMMS_CSS_PATH, 'utf8'),
    ])

    expect(blocksSrc.split('\n').length).toBeLessThanOrEqual(650)
    expect(modalSrc.split('\n').length).toBeLessThanOrEqual(750)
    expect(cssSrc.split('\n').length).toBeLessThanOrEqual(650)
    expect(cssSrc.endsWith('\n')).toBe(true)

    const banned = [
      /\bbackdrop-filter\b/i,
      /-webkit-backdrop-filter/i,
      /\.innerHTML\b/,
      /\.outerHTML\b/,
      /\.insertAdjacentHTML\b/,
      /\bwindow\.(?:confirm|alert|prompt)\b/,
    ]
    for (const re of banned) {
      expect(re.test(blocksSrc), `comms-blocks.js matched ${re}`).toBe(false)
      expect(re.test(modalSrc), `comms-modal.js matched ${re}`).toBe(false)
      expect(re.test(cssSrc), `comms-modal.css matched ${re}`).toBe(false)
    }

    // Strict Fixed-Geometry 920x640px Modal CSS assertions (Delta-W=0, Delta-H=0)
    expect(cssSrc).toContain('width: min(920px, 92vw);')
    expect(cssSrc).toContain('height: min(640px, 84vh);')
    expect(cssSrc).toContain('flex-direction: column;')
    expect(cssSrc).toContain('overflow: hidden;')
    expect(cssSrc).toContain('width: 244px;')
    expect(cssSrc).toContain('.v5x-cw-stream')
    expect(cssSrc).toContain('overflow-y: auto;')
    expect(cssSrc).toContain('.v5x-cw-composer-wrap.is-tone-feedback')
    expect(cssSrc).toContain('.v5x-cw-composer-wrap.is-tone-iteration')

    // Included in resolved stylesheet manifest
    const resolvedCss = await readResolvedWebCss()
    expect(resolvedCss).toContain('.v5x-comms-window')
    expect(resolvedCss).toContain('.v5-top-comms-btn')

    // Clean esbuild compilation of comms-modal.js & v5-extras/index.js
    const bundleRes = await build({
      entryPoints: [COMMS_MODAL_PATH, COMMS_BLOCKS_PATH],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      write: false,
      outdir: 'out',
    })
    expect(bundleRes.errors).toEqual([])
  })

  // ---- 2. All 8 Reusable Comms Block Primitives (pending / settled / archived) ----
  it('renders all 8 reusable block primitives + markdown across pending/settled/archived states with safe callbacks', () => {
    const env = createMiniEnv()
    const actions: Array<Record<string, unknown>> = []
    const onAction = (a: Record<string, unknown>) => actions.push(a)

    expect(COMMS_BLOCK_PRIMITIVES).toEqual([
      'status_timeline',
      'rating_scale',
      'decision_picker',
      'kv_spec_table',
      'media_evidence',
      'action_gate',
      'quote_citation',
      'iteration_dispatch',
      'release_ref',
    ])

    // 01. status_timeline
    const tl = renderCommsRichBlock(
      {
        type: 'status_timeline',
        id: 'tl_1',
        title: '修复流水线进度',
        steps: [
          { id: 's1', label: '信号已送达', detail: '16:42', state: 'done' },
          { id: 's2', label: 'Swarm 修复', detail: 'PR #84', state: 'active' },
          { id: 's3', label: '用户验收', detail: '待确认', state: 'pending' },
        ],
      },
      { doc: env.doc, onAction },
    )!
    expect(tl.dataset.blockType).toBe('status_timeline')
    expect(tl.dataset.blockState).toBe('pending')
    expect(tl.textContent).toContain('1/3 阶段')
    expect(tl.querySelectorAll('.v5x-ck-st-step')).toHaveLength(3)

    // 02. rating_scale (pending -> click -> settled -> archived)
    const ratePending = renderCommsRichBlock(
      { type: 'rating_scale', min: 1, max: 5, prompt: '交付体验打分' },
      { doc: env.doc, onAction },
    )!
    expect(ratePending.dataset.blockState).toBe('pending')
    ratePending.querySelector('[data-rate-value="5"]')?.click()
    expect(actions.at(-1)).toMatchObject({ action: 'rate', value: 5 })

    const rateSettled = renderCommsRichBlock(
      { type: 'rating_scale', min: 1, max: 5, value: 5, prompt: '交付体验打分' },
      { doc: env.doc, onAction },
    )!
    expect(rateSettled.dataset.blockState).toBe('settled')
    expect(rateSettled.textContent).toContain('5 / 5 分')
    expect(rateSettled.querySelectorAll('.v5x-ck-rate-pip.is-on')).toHaveLength(5)

    // 03. decision_picker (choice_group multi + design_comparison)
    const decMulti = renderCommsRichBlock(
      {
        type: 'choice_group',
        id: 'cg_1',
        mode: 'multi',
        prompt: '请选择优先优化项',
        options: [
          { id: 'opt_a', label: 'A. 自适应行高', description: '单页完整呈现' },
          { id: 'opt_b', label: 'B. 自动续页', description: '保持固定字号' },
        ],
        selectedIds: [],
      },
      { doc: env.doc, onAction },
    )!
    expect(decMulti.dataset.blockType).toBe('decision_picker')
    decMulti.querySelector('[data-option-id="opt_a"]')?.click()
    decMulti.querySelector('[data-option-id="opt_b"]')?.click()
    decMulti.querySelector('.v5x-ck-btn.is-primary')?.click()
    expect(actions.at(-1)).toMatchObject({
      action: 'decide',
      selectedIds: ['opt_a', 'opt_b'],
    })

    const decComp = renderCommsRichBlock(
      {
        type: 'design_comparison',
        id: 'dc_1',
        title: '排版方案对比',
        options: [
          {
            id: 'c1',
            label: '瓷白紧凑版',
            summary: '更高信息密度',
            imageUrl: '/api/container/v1/files/fil_a',
            pros: ['信息直观'],
            cons: ['留白较少'],
          },
        ],
        selectedOptionId: 'c1',
      },
      { doc: env.doc, threadStatus: 'resolved', onAction },
    )!
    expect(decComp.dataset.blockState).toBe('settled')
    expect(decComp.textContent).toContain('✓ 已选定：瓷白紧凑版')

    // 04. kv_spec_table (maps metadata_pills)
    const kv = renderCommsRichBlock(
      {
        type: 'metadata_pills',
        items: [
          { label: '运行环境', value: 'Web v5.4.2', tone: 'info' },
          { label: '状态', value: '正常', tone: 'success' },
        ],
      },
      { doc: env.doc },
    )!
    expect(kv.dataset.blockType).toBe('kv_spec_table')
    expect(kv.querySelectorAll('.v5x-ck-kv-cell')).toHaveLength(2)

    // 05. media_evidence (SafeRichImageUrl guard + zoom allowed even in archived!)
    expect(isSafeRichImageUrl('https://cdn.agentrouter.top/a.png')).toBe(true)
    expect(isSafeRichImageUrl('/api/container/v1/files/f1')).toBe(true)
    expect(isSafeRichImageUrl('javascript:alert(1)')).toBe(false)
    expect(isSafeRichImageUrl('data:image/svg+xml,<svg/>')).toBe(false)

    const media = renderCommsRichBlock(
      {
        type: 'media_evidence',
        id: 'med_1',
        mode: 'before_after',
        title: 'Slide 07 对比',
        items: [
          { id: 'b', label: '修复前', badge: 'v5.4.1', tone: 'before', imageUrl: '/api/files/b.png' },
          { id: 'a', label: '修复后', badge: 'PR #84', tone: 'after', imageUrl: 'https://cdn.example.com/a.png' },
          { id: 'xss', label: '恶意链接', imageUrl: 'javascript:alert(1)' },
        ],
      },
      { doc: env.doc, threadStatus: 'archived', onAction },
    )!
    expect(media.dataset.blockState).toBe('archived')
    expect(media.querySelectorAll('.v5x-ck-media-card')).toHaveLength(2)
    media.querySelector('[data-media-index="1"]')?.click()
    expect(actions.at(-1)).toMatchObject({ action: 'zoom_media', index: 1 })

    const lb = renderCommsLightbox(
      {
        title: 'Slide 07 对比',
        activeIdx: 0,
        items: [
          { badge: '修复前', label: '截断', imageUrl: '/api/files/b.png' },
          { badge: '修复后', label: '正常', imageUrl: 'https://cdn.example.com/a.png' },
        ],
      },
      { doc: env.doc, onSwitch: vi.fn(), onClose: vi.fn() },
    )!
    expect(lb.querySelector('img')?.src).toBe('/api/files/b.png')

    // 06. action_gate (maps acceptance_check)
    const gate = renderCommsRichBlock(
      {
        type: 'acceptance_check',
        id: 'ac_1',
        title: 'Dev 修复验收',
        releaseRef: 'PR #84',
        items: [
          { id: 'k1', label: '表格底行完整', checked: false },
          { id: 'k2', label: '双格式一致', checked: true },
        ],
        verdict: 'pending',
      },
      { doc: env.doc, onAction },
    )!
    expect(gate.dataset.blockType).toBe('action_gate')
    gate.querySelector('[data-check-item-id="k1"]')?.click()
    expect(gate.textContent).toContain('待验收 (2/2)')
    gate.querySelector('[data-gate-action="accept"]')?.click()
    expect(actions.at(-1)).toMatchObject({ action: 'gate_verdict', verdict: 'accepted' })

    // 07. quote_citation (error_log + unsafe jumpHref stripped)
    const quote = renderCommsRichBlock(
      {
        type: 'quote_citation',
        id: 'cit_1',
        sourceKind: 'error_log',
        sourceRef: 'Slide 07 · table[2]',
        excerpt: 'overflow_clip detected',
        jumpHref: '#doc:slide-07',
      },
      { doc: env.doc, onAction },
    )!
    expect(quote.dataset.blockType).toBe('quote_citation')
    quote.querySelector('.v5x-ck-quote-jump')?.click()
    expect(actions.at(-1)).toMatchObject({ action: 'jump_citation' })

    const quoteBadJump = renderCommsRichBlock(
      {
        type: 'quote_citation',
        id: 'cit_2',
        sourceKind: 'doc_passage',
        sourceRef: 'doc',
        excerpt: 'safe text',
        jumpHref: 'javascript:alert(1)',
      },
      { doc: env.doc },
    )!
    expect(quoteBadJump.querySelector('.v5x-ck-quote-jump')).toBeNull()

    // 08. iteration_dispatch (Owner warm-amber card + 5-stage rail)
    const disp = renderCommsRichBlock(
      {
        type: 'iteration_dispatch',
        id: 'disp_1',
        signalId: 'sig_iter_001',
        topic: 'owner.iteration_request',
        worker: 'ui-comms-modal-kit',
        prNumber: 'PR #89',
        releaseChannel: 'dev',
        stage: 'deployed_dev',
        summary: '定框平台联络浮窗上线',
      },
      { doc: env.doc, onAction },
    )!
    expect(disp.dataset.blockType).toBe('iteration_dispatch')
    expect(disp.classList.contains('is-dispatch')).toBe(true)
    expect(disp.querySelectorAll('.v5x-ck-disp-stg')).toHaveLength(5)
    expect(deriveBlockRenderState({ type: 'iteration_dispatch', stage: 'verified' })).toBe('settled')

    // 09. release_ref (multi-item anchor URLs, safe DOM, zero XSS, fallback behaviors)
    const rref = renderCommsRichBlock(
      {
        type: 'release_ref',
        id: 'rref_1',
        releaseId: 'rel_20261226_pr81',
        versionTag: 'v2026.12.26 · 19:44',
        releaseTitle: '全屏预览与表格拖拽缩放',
        anchorIds: ['rel-81-excel', 'rel-81-fullscreen'],
        items: [
          {
            anchorId: 'rel-81-excel',
            category: 'feature',
            title: 'Excel 宽表拖拽列宽 <script>alert(1)</script>',
            summary: '支持自由拖拽表头列宽与 75%–150% 缩放。',
          },
          {
            anchorId: 'rel-81-fullscreen',
            category: 'improvement',
            title: '全屏与新标签页预览',
            summary: '右上角一键展开整屏阅读视野。',
          },
        ],
      },
      { doc: env.doc },
    )!
    expect(rref.dataset.blockType).toBe('release_ref')
    expect(rref.classList.contains('is-release-ref')).toBe(true)
    expect(rref.textContent).toContain('引用自更新日志 · v2026.12.26 · 19:44')
    expect(rref.querySelector('script')).toBeNull()
    const fullLink = rref.querySelector('.v5x-rref-full-link')!
    expect(fullLink.getAttribute('href')).toBe('/changelog?from=comms')
    expect(fullLink.getAttribute('target')).toBe('_blank')
    expect(fullLink.getAttribute('rel')).toContain('noopener')
    const jumps = rref.querySelectorAll('.v5x-rref-jump')
    expect(jumps).toHaveLength(2)
    expect(jumps[0]?.getAttribute('href')).toBe('/changelog?from=comms#rel-81-excel')
    expect(jumps[1]?.getAttribute('href')).toBe('/changelog?from=comms#rel-81-fullscreen')
    expect(jumps[0]?.getAttribute('target')).toBe('_blank')

    // release_ref fallback when items is empty but anchorIds exist
    const rrefAnchorFallback = renderCommsRichBlock(
      {
        type: 'release_ref',
        versionTag: 'v2026.12.26',
        anchorIds: ['#rel-82-lru', 'rel-82-switch'],
        items: [],
      },
      { doc: env.doc },
    )!
    expect(rrefAnchorFallback.querySelectorAll('.v5x-rref-jump')).toHaveLength(2)
    expect(rrefAnchorFallback.querySelectorAll('.v5x-rref-jump')[0]?.getAttribute('href')).toBe('/changelog?from=comms#rel-82-lru')

    // release_ref fallback when both items and anchorIds are empty
    const rrefEmptyFallback = renderCommsRichBlock(
      { type: 'release_ref', versionTag: '', items: [], anchorIds: [] },
      { doc: env.doc },
    )!
    expect(rrefEmptyFallback.textContent).toContain('查看完整更新日志')
    expect(rrefEmptyFallback.querySelector('.v5x-rref-fallback')).not.toBeNull()

    // action_gate paired with release_ref (prompt + actions without checklist items)
    const pairedGate = renderCommsRichBlock(
      {
        type: 'action_gate',
        prompt: '此更新已上线，刷新页面即可体验',
        actions: [
          { id: 'refresh_now', label: '刷新立即体验', style: 'primary' },
          { id: 'confirm_resolved', label: '确认已解决', style: 'secondary' },
          { id: 'follow_up', label: '仍有问题继续补充', style: 'ghost' },
        ],
      },
      { doc: env.doc, onAction },
    )!
    expect(pairedGate.textContent).toContain('此更新已上线，刷新页面即可体验')
    expect(pairedGate.querySelector('.v5x-ck-gate-checks')).toBeNull()
    pairedGate.querySelector('[data-action-id="refresh_now"]')?.click()
    expect(actions.at(-1)).toMatchObject({ action: 'gate_refresh', actionId: 'refresh_now' })
    pairedGate.querySelector('[data-action-id="follow_up"]')?.click()
    expect(actions.at(-1)).toMatchObject({ action: 'gate_followup', actionId: 'follow_up' })
    pairedGate.querySelector('[data-action-id="confirm_resolved"]')?.click()
    expect(actions.at(-1)).toMatchObject({ action: 'gate_verdict', verdict: 'accepted' })

    // Markdown block renders safely without XSS
    const mdBlock = renderCommsRichBlock(
      { type: 'markdown', text: '## 提案\n\n安全正文 <script>alert(1)</script>' },
      { doc: env.doc },
    )!
    expect(mdBlock.querySelector('script')).toBeNull()
    expect(mdBlock.textContent).toContain('提案')
  })

  // ---- 3. Backend v2.1 Sanitization & Summarization Parity ----
  it('sanitizes secrets/PII and summarizes all 4 additive v2.1 ThreadRichBlock variants cleanly', () => {
    const blocks = [
      ThreadRichBlockSchema.parse({
        type: 'status_timeline',
        id: 'tl_s',
        title: '联系 ops@example.com 进度',
        steps: [
          { id: 's1', label: '受理', detail: 'Bearer sk-1234567890abcdef1234567890', state: 'done' },
          { id: 's2', label: '验收', state: 'active' },
        ],
      }),
      ThreadRichBlockSchema.parse({
        type: 'media_evidence',
        id: 'med_s',
        mode: 'before_after',
        title: '截图证据',
        items: [
          { label: '修复前 user@company.com', badge: 'v1', imageUrl: '/api/container/v1/files/f1' },
          { label: '修复后', badge: 'v2', imageUrl: 'https://cdn.agentrouter.top/f2.png' },
        ],
      }),
      ThreadRichBlockSchema.parse({
        type: 'quote_citation',
        id: 'cit_s',
        sourceKind: 'error_log',
        sourceRef: 'Slide 07',
        excerpt: 'Error with token sk-ant-secret12345678901234567890',
        jumpHref: '#doc:slide-07',
      }),
      ThreadRichBlockSchema.parse({
        type: 'iteration_dispatch',
        id: 'disp_s',
        signalId: 'sig_abcdef123456',
        worker: 'ui-comms-modal-kit',
        prNumber: 'PR #89',
        stage: 'swarm_working',
        summary: '通知 founder@example.com 验收',
      }),
    ]

    const sanitized = sanitizeThreadRichBlocks(blocks)
    expect(sanitized.scrubApplied).toBe(true)
    const serialized = JSON.stringify(sanitized.richBlocks)
    expect(serialized).not.toContain('ops@example.com')
    expect(serialized).not.toContain('user@company.com')
    expect(serialized).not.toContain('founder@example.com')
    expect(serialized).not.toContain('sk-ant-secret')

    const summary = summarizeRichBlocks(sanitized.richBlocks)
    expect(summary).toContain('(1/2)')
    expect(summary).toContain('截图证据')
    expect(summary).toContain('Slide 07')
    expect(summary).toContain('sig_abcdef123456')
  })

  // ---- 4. Full Comms Modal Lifecycle, Scoped C3Composer Tone, Owner Gate & Live API ----
  it('wires fixed-geometry Comms Modal to live /api/container/v1/threads, mounts scoped C3Composer with feedback/iteration tones, and enforces Owner gate', async () => {
    const env = createMiniEnv()
    // Simulate existing background workroom composer `#v5-c3-input` so we verify ZERO ID collision!
    const bgInput = env.doc.createElement('textarea')
    bgInput.id = 'v5-c3-input'
    env.body.appendChild(bgInput)

    let isExplicitOperator = false
    const requests: Array<{ method: string; url: string; body?: Record<string, unknown> }> = []
    const now = '2026-12-26T10:30:00.000Z'

    const threadsDb: Array<{
      id: string
      subject: string
      projectId: string | null
      kind: string
      status: string
      title: string
      priority: string
      unreadByUserCount: number
      unreadByPlatformCount: number
      lastMessageSeq: number
      lastMessageAt: string
      metadata: Record<string, unknown>
      untrustedTelemetry: true
      createdAt: string
      updatedAt: string
    }> = [
      {
        id: 'thr_fbk001aabbcc',
        subject: 'usr_1',
        projectId: 'prj_2028',
        kind: 'feedback',
        status: 'awaiting_user',
        title: 'PPTX 渲染修复验收 · Slide 07',
        priority: 'high',
        unreadByUserCount: 2,
        unreadByPlatformCount: 0,
        lastMessageSeq: 1,
        lastMessageAt: now,
        metadata: {},
        untrustedTelemetry: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'thr_itr002ddeeff',
        subject: 'usr_1',
        projectId: 'prj_2028',
        kind: 'iteration_request',
        status: 'open',
        title: '通用 Comms Kit 自迭代闭环',
        priority: 'high',
        unreadByUserCount: 0,
        unreadByPlatformCount: 1,
        lastMessageSeq: 1,
        lastMessageAt: now,
        metadata: {},
        untrustedTelemetry: true,
        createdAt: now,
        updatedAt: now,
      },
    ]

    const messagesDb: Record<string, Array<Record<string, unknown>>> = {
      thr_fbk001aabbcc: [
        {
          seq: 1,
          id: 'tmg_1',
          threadId: 'thr_fbk001aabbcc',
          authorRole: 'platform_agent',
          authorId: 'bridge',
          authorName: '序章渲染团队',
          body: '已部署 `PR #84`，请确认验收：',
          richBlocks: [
            {
              type: 'media_evidence',
              id: 'med_modal_1',
              mode: 'before_after',
              title: '修复前后对比',
              items: [
                { id: 'b', badge: '修复前', tone: 'before', label: '底行截断', imageUrl: '/api/files/b.png' },
                { id: 'a', badge: '修复后', tone: 'after', label: '自适应行高', imageUrl: '/api/files/a.png' },
              ],
            },
            {
              type: 'acceptance_check',
              id: 'acc_modal_1',
              title: 'Slide 07 渲染验收',
              releaseRef: 'PR #84',
              items: [{ id: 'c1', label: '表格无截断', checked: true }],
              verdict: 'pending',
            },
          ],
          signalId: null,
          untrustedTelemetry: true,
          scrubApplied: false,
          idempotencyKey: null,
          createdAt: now,
        },
      ],
      thr_itr002ddeeff: [
        {
          seq: 1,
          id: 'tmg_2',
          threadId: 'thr_itr002ddeeff',
          authorRole: 'operator',
          authorId: 'usr_1',
          authorName: 'Founder',
          body: '追踪 Swarm 自迭代进度',
          richBlocks: [
            {
              type: 'iteration_dispatch',
              id: 'disp_modal_1',
              signalId: 'sig_iter_8812aa',
              topic: 'owner.iteration_request',
              worker: 'ui-comms-modal-kit',
              prNumber: 'PR #89',
              releaseChannel: 'dev',
              stage: 'swarm_working',
              summary: '920x640 定框联络浮窗与 8 大原子块',
            },
          ],
          signalId: 'sig_iter_8812aa',
          untrustedTelemetry: true,
          scrubApplied: false,
          idempotencyKey: null,
          createdAt: now,
        },
      ],
    }

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method || 'GET'
      const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined
      requests.push({ method, url, body: parsedBody })

      if (url.startsWith('/api/container/v1/threads?') || url === '/api/container/v1/threads') {
        if (method === 'GET') {
          const unreadTotal = threadsDb.reduce((s, t) => s + t.unreadByUserCount, 0)
          return makeJsonResponse(200, {
            threads: threadsDb,
            unreadTotal,
            pagination: { limit: 50, offset: 0, hasMore: false },
          })
        }
        if (method === 'POST') {
          const createdThread = {
            id: 'thr_new003112233',
            subject: 'usr_1',
            projectId: (parsedBody?.projectId as string) || null,
            kind: (parsedBody?.kind as string) || 'feedback',
            status: parsedBody?.kind === 'iteration_request' ? 'open' : 'awaiting_platform',
            title: String(parsedBody?.title || ''),
            priority: String(parsedBody?.priority || 'medium'),
            unreadByUserCount: 0,
            unreadByPlatformCount: 1,
            lastMessageSeq: 1,
            lastMessageAt: now,
            metadata: {},
            untrustedTelemetry: true as const,
            createdAt: now,
            updatedAt: now,
          }
          const createdMsg = {
            seq: 1,
            id: 'tmg_new_1',
            threadId: createdThread.id,
            authorRole: parsedBody?.kind === 'iteration_request' ? 'operator' : 'user',
            authorId: 'usr_1',
            authorName: 'Founder',
            body: String(parsedBody?.body || ''),
            richBlocks: Array.isArray(parsedBody?.richBlocks) ? parsedBody.richBlocks : [],
            signalId: 'sig_new_1',
            untrustedTelemetry: true,
            scrubApplied: false,
            idempotencyKey: null,
            createdAt: now,
          }
          threadsDb.unshift(createdThread)
          messagesDb[createdThread.id] = [createdMsg]
          return makeJsonResponse(201, {
            ok: true,
            thread: createdThread,
            message: createdMsg,
            signal: null,
            deduplicated: false,
          })
        }
      }

      const msgMatch = url.match(/^\/api\/container\/v1\/threads\/([^/?]+)\/messages/)
      if (msgMatch) {
        const tid = decodeURIComponent(msgMatch[1]!)
        const thr = threadsDb.find((t) => t.id === tid)!
        if (method === 'GET') {
          if (url.includes('markRead=1')) thr.unreadByUserCount = 0
          return makeJsonResponse(200, {
            thread: thr,
            messages: messagesDb[tid] || [],
            lastSeq: (messagesDb[tid] || []).length,
            hasMore: false,
          })
        }
        if (method === 'POST') {
          const list = messagesDb[tid] || []
          const msg = {
            seq: list.length + 1,
            id: `tmg_post_${list.length + 1}`,
            threadId: tid,
            authorRole: parsedBody?.requestIteration ? 'operator' : 'user',
            authorId: 'usr_1',
            authorName: 'User',
            body: String(parsedBody?.body || ''),
            richBlocks: Array.isArray(parsedBody?.richBlocks) ? parsedBody.richBlocks : [],
            signalId: 'sig_post_1',
            untrustedTelemetry: true,
            scrubApplied: false,
            idempotencyKey: null,
            createdAt: now,
          }
          list.push(msg)
          messagesDb[tid] = list
          return makeJsonResponse(201, {
            ok: true,
            thread: thr,
            message: msg,
            signal: null,
            deduplicated: false,
          })
        }
      }
      return makeJsonResponse(404, { error: 'not_found' })
    })

    const unreadUpdates: number[] = []
    const modal = createCommsModalController({
      doc: env.doc,
      win: env.win,
      fetchImpl: fetchMock,
      getUserContext: () => ({
        authenticated: true,
        subject: 'usr_1',
        displayName: 'Lin',
        isExplicitOperator,
      }),
      getActiveProjectContext: () => ({ projectId: 'prj_2028', projectTitle: '2028数据运营项目' }),
      onUnreadChange: (n: number) => unreadUpdates.push(n),
      onShowToast: vi.fn(),
    })

    // 1. Open modal as non-operator customer
    await modal.open()
    expect(modal.isOpen()).toBe(true)
    expect(env.doc.getElementById('v5x-comms-window')).not.toBeNull()
    expect(env.doc.getElementById('v5x-comms-new-btn')).not.toBeNull()
    // Non-operator MUST NOT see Owner iteration toggle!
    expect(env.doc.getElementById('v5x-comms-new-iter-btn')).toBeNull()

    // Background #v5-c3-input remains untouched; modal composer uses dedicated #v5x-comms-c3-input!
    expect(env.doc.getElementById('v5-c3-input')).toBe(bgInput)
    const modalInput = env.doc.getElementById('v5x-comms-c3-input')!
    expect(modalInput).not.toBeNull()
    expect(modalInput).not.toBe(bgInput)

    // Feedback thread mounts scoped composer with tone="feedback" + CSS fallback class
    const wrap = env.doc.getElementById('v5x-comms-c3-wrap')!
    expect(wrap.dataset.tone).toBe('feedback')
    expect(wrap.classList.contains('is-tone-feedback')).toBe(true)

    // Opening thread called GET /messages?markRead=1 -> unread cleared from 2 -> 0
    expect(requests.some((r) => r.method === 'GET' && r.url.includes('/thr_fbk001aabbcc/messages?markRead=1'))).toBe(true)
    expect(unreadUpdates).toContain(2)
    expect(unreadUpdates.at(-1)).toBe(0)

    // Submit reply via scoped modal C3Composer -> POST /threads/:id/messages
    modalInput.value = '已验证 Slide 07 显示完整'
    modalInput.dispatchEvent({ type: 'input' })
    modalInput.dispatchEvent({ type: 'keydown', key: 'Enter', shiftKey: false, isComposing: false })
    await vi.waitFor(() =>
      expect(
        requests.some(
          (r) =>
            r.method === 'POST' &&
            r.url.endsWith('/thr_fbk001aabbcc/messages') &&
            r.body?.body === '已验证 Slide 07 显示完整',
        ),
      ).toBe(true),
    )

    // Zoom media evidence -> opens solid-porcelain Lightbox; first Esc closes Lightbox (modal stays open!)
    env.doc.querySelector('[data-media-index="0"]')?.click()
    expect(env.doc.getElementById('v5x-comms-lightbox-modal')).not.toBeNull()
    env.doc.dispatchEvent({ type: 'keydown', key: 'Escape' })
    expect(env.doc.getElementById('v5x-comms-lightbox-modal')).toBeNull()
    expect(modal.isOpen()).toBe(true)

    // Switch to Owner iteration thread as Owner (isExplicitOperator = true)
    isExplicitOperator = true
    await modal.selectThread('thr_itr002ddeeff')
    expect(env.doc.getElementById('v5x-comms-new-iter-btn')).not.toBeNull()
    const iterWrap = env.doc.getElementById('v5x-comms-c3-wrap')!
    expect(iterWrap.dataset.tone).toBe('iteration')
    expect(iterWrap.classList.contains('is-tone-iteration')).toBe(true)

    // Reply in iteration thread passes requestIteration: true
    const iterInput = env.doc.getElementById('v5x-comms-c3-input')!
    iterInput.value = '请同步补充 E2E 断言'
    iterInput.dispatchEvent({ type: 'input' })
    iterInput.dispatchEvent({ type: 'keydown', key: 'Enter', shiftKey: false, isComposing: false })
    await vi.waitFor(() =>
      expect(env.doc.getElementById('v5x-cs-timeline')?.textContent).toContain('请同步补充 E2E 断言'),
    )
    expect(
      requests.some(
        (r) =>
          r.method === 'POST' &&
          r.url.endsWith('/thr_itr002ddeeff/messages') &&
          r.body?.requestIteration === true,
      ),
    ).toBe(true)

    // Click Owner `⚡ 发起产品迭代` -> creates real iteration_request thread via POST /threads
    env.doc.getElementById('v5x-comms-new-iter-btn')?.click()
    const titleInp = env.doc.getElementById('v5x-comms-create-title')!
    titleInp.value = '升级 8-Block 渲染性能'
    titleInp.dispatchEvent({ type: 'input' })
    const bodyInp = env.doc.getElementById('v5x-comms-create-body')!
    bodyInp.value = '请优化长列表渲染'
    bodyInp.dispatchEvent({ type: 'input' })
    env.doc.getElementById('v5x-comms-create-form')?.dispatchEvent({ type: 'submit' })
    await vi.waitFor(() =>
      expect(
        requests.some(
          (r) =>
            r.method === 'POST' &&
            r.url === '/api/container/v1/threads' &&
            r.body?.kind === 'iteration_request' &&
            r.body?.title === '升级 8-Block 渲染性能',
        ),
      ).toBe(true),
    )

    // Verify seamless upgrade when C3Composer exposes `setTone(tone, opts)` (from @ui-slash-c3-tones)
    const setToneCalls: Array<{ tone: string; opts: unknown }> = []
    modal.close()
    const upgradeModal = createCommsModalController({
      doc: env.doc,
      win: env.win,
      fetchImpl: fetchMock,
      getUserContext: () => ({ authenticated: true, subject: 'usr_1', displayName: 'M', isExplicitOperator: true }),
      createComposerImpl: ({ mountEl, doc: d }: { mountEl: MiniElement; doc: typeof env.doc }) => {
        const inp = d.createElement('textarea')
        inp.id = 'v5-c3-input'
        mountEl.appendChild(inp)
        return {
          el: mountEl,
          inputEl: inp,
          setTone: (tone: string, opts: unknown) => setToneCalls.push({ tone, opts }),
          update: vi.fn(),
          setValue: vi.fn(),
          focus: vi.fn(),
          destroy: () => mountEl.replaceChildren(),
        }
      },
    })
    await upgradeModal.open({ threadId: 'thr_itr002ddeeff' })
    expect(setToneCalls.some((c) => c.tone === 'iteration')).toBe(true)
    expect(env.doc.getElementById('v5x-comms-tone-bar')?.classList.contains('hidden')).toBe(true)

    // Second Esc closes the modal cleanly
    env.doc.dispatchEvent({ type: 'keydown', key: 'Escape' })
    expect(upgradeModal.isOpen()).toBe(false)
    expect(env.doc.getElementById('v5x-comms-window')).toBeNull()
    upgradeModal.destroy()
    modal.destroy()
  })

  // ---- 5. Plan A Decluttered Topbar + Unread Whisper Sync + Account Popover & Settings Center Entry ----
  it('routes 「平台联络与反馈」 cleanly through Account Popover & Settings Center with unread whisper sync on Bell & Avatar', async () => {
    const env = createMiniEnv()
    const topbarMount = env.doc.createElement('div')
    topbarMount.id = 'v5-shell-topbar-mount'
    const acctMount = env.doc.createElement('div')
    acctMount.id = 'v5-shell-account-popover-mount'
    env.body.appendChild(topbarMount)
    env.body.appendChild(acctMount)

    state.me = { authenticated: true, subject: 'usr_1', name: 'Lin', isGuest: false }

    const topbar = createTopbarPopoversController({
      topbarMountEl: topbarMount,
      accountMountEl: acctMount,
      doc: env.doc,
      win: env.win,
    })
    topbar.bind()
    topbar.sync()

    // Plan A: wide text button `#v5-btn-platform-comms` is removed from the topbar
    expect(env.doc.getElementById('v5-btn-platform-comms')).toBeNull()
    expect(env.doc.getElementById('v5-notify-dot')?.classList.contains('is-hidden')).toBe(true)

    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('/api/container/v1/threads')) {
        return makeJsonResponse(200, {
          threads: [],
          unreadTotal: 3,
          pagination: { limit: 50, offset: 0, hasMore: false },
        })
      }
      return makeJsonResponse(404, {})
    })

    const extras = bootstrapV5Extras({}, {
      doc: env.doc,
      win: env.win,
      fetchImpl: fetchMock,
      autoHydrateBilling: false,
      autoHydrateComms: true,
    })

    // Unread count hydrates from GET /api/container/v1/threads -> lights up Bell whisper dot (Avatar dot stays decoupled for IM/WeChat status only!)
    await vi.waitFor(() => expect(topbar.getCommsUnreadCount()).toBe(3))
    expect(env.doc.getElementById('v5-notify-dot')?.classList.contains('is-hidden')).toBe(false)
    expect(env.doc.getElementById('v5-avatar-status-dot')).toBeNull()

    // Slim Account Popover hosts 「平台联络与反馈」 with `3 条新回复` pill & opens Comms Modal!
    topbar.openAccountPopover()
    const acctCommsBtn = env.doc.getElementById('v5-acct-btn-comms')!
    expect(acctCommsBtn).not.toBeNull()
    expect(acctCommsBtn.textContent).toContain('平台联络与反馈')
    expect(acctCommsBtn.textContent).toContain('3 条新回复')
    acctCommsBtn.click()
    await vi.waitFor(() => expect(extras.commsModal.isOpen()).toBe(true))
    expect(env.doc.getElementById('v5x-comms-window')).not.toBeNull()

    extras.closeCommsModal()
    expect(extras.commsModal.isOpen()).toBe(false)

    // Quiet footer link inside Settings Center also shows unread dot & opens Comms Modal!
    await topbar.openSettingsCenter({ tab: 'billing' })
    expect(env.doc.getElementById('v5-sc-util-comms-dot')).not.toBeNull()
    env.doc.getElementById('v5-sc-util-comms')?.click()
    await vi.waitFor(() => expect(extras.commsModal.isOpen()).toBe(true))
    expect(topbar.settingsCenter.isOpen()).toBe(false)
    extras.closeCommsModal()

    // Verify api-extras listPlatformThreads helper directly
    const listed = await extrasApi.listPlatformThreads({ kind: 'feedback', limit: 10 }, { fetchImpl: fetchMock })
    expect(listed.unreadTotal).toBe(3)

    extras.destroy()
    topbar.destroy()
  })

  // ---- 6. Paired release_ref + action_gate inside Comms Modal ----
  it('handles release_ref + action_gate buttons seamlessly inside Comms Modal (reload, resolve with safe items, follow-up focus)', async () => {
    const env = createMiniEnv()
    const now = '2026-12-26T12:20:00.000Z'
    const postedBodies: Array<Record<string, unknown>> = []
    const threadsDb = [
      {
        id: 'thr_rref_01',
        subject: 'usr_1',
        projectId: 'prj_1',
        kind: 'feedback',
        status: 'awaiting_user',
        title: 'Excel 宽表与全屏预览已上线',
        priority: 'medium',
        unreadByUserCount: 1,
        unreadByPlatformCount: 0,
        lastMessageSeq: 1,
        lastMessageAt: now,
        metadata: {},
        untrustedTelemetry: true as const,
        createdAt: now,
        updatedAt: now,
      },
    ]
    const messagesDb: Array<Record<string, unknown>> = [
      {
        seq: 1,
        id: 'tmg_rref_1',
        threadId: 'thr_rref_01',
        authorRole: 'platform_agent',
        authorId: 'bridge',
        authorName: '序章平台发版联动',
        body: '你反馈的改进已随新版上线：',
        richBlocks: [
          {
            type: 'release_ref',
            releaseId: 'rel_20261226_pr81',
            versionTag: 'v2026.12.26 · 19:44',
            anchorIds: ['rel-81-excel'],
            items: [
              {
                anchorId: 'rel-81-excel',
                category: 'feature',
                title: 'Excel 宽表拖拽列宽',
                summary: '支持拖动表头分隔线与平滑缩放。',
              },
            ],
          },
          {
            type: 'action_gate',
            prompt: '此更新已上线，刷新页面即可体验',
            actions: [
              { id: 'refresh_now', label: '刷新立即体验', style: 'primary' },
              { id: 'confirm_resolved', label: '确认已解决', style: 'secondary' },
              { id: 'follow_up', label: '仍有问题继续补充', style: 'ghost' },
            ],
          },
        ],
        createdAt: now,
      },
    ]

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method || 'GET'
      if (url.startsWith('/api/container/v1/threads?')) {
        return makeJsonResponse(200, { threads: threadsDb, unreadTotal: 1, pagination: { limit: 50, offset: 0, hasMore: false } })
      }
      if (url.includes('/thr_rref_01/messages') && method === 'GET') {
        return makeJsonResponse(200, { thread: threadsDb[0], messages: messagesDb, lastSeq: messagesDb.length, hasMore: false })
      }
      if (url.includes('/thr_rref_01/messages') && method === 'POST') {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
        postedBodies.push(body)
        const nextMsg = { seq: messagesDb.length + 1, id: `tmg_post_${messagesDb.length + 1}`, threadId: 'thr_rref_01', authorRole: 'user', authorId: 'usr_1', authorName: '我', body: body.body, richBlocks: body.richBlocks, createdAt: now }
        messagesDb.push(nextMsg)
        return makeJsonResponse(201, { ok: true, thread: threadsDb[0], message: nextMsg, signal: null, deduplicated: false })
      }
      return makeJsonResponse(404, {})
    })

    const modal = createCommsModalController({
      doc: env.doc,
      win: env.win,
      fetchImpl: fetchMock,
      getUserContext: () => ({ authenticated: true, subject: 'usr_1', displayName: 'Lin', isExplicitOperator: false }),
      onShowToast: vi.fn(),
    })

    await modal.open()
    expect(env.doc.querySelector('.v5x-ck-block.is-release-ref')).not.toBeNull()
    expect(env.doc.querySelector('[data-rref-jump="rel-81-excel"]')?.getAttribute('href')).toBe('/changelog?from=comms#rel-81-excel')

    // 1. 刷新立即体验 -> calls window.location.reload()
    env.doc.querySelector('[data-action-id="refresh_now"]')?.click()
    expect(env.win.location.reload).toHaveBeenCalledTimes(1)

    // 2. 仍有问题继续补充 -> focuses scoped modal composer without shifting modal frame
    const modalInput = env.doc.getElementById('v5x-comms-c3-input')!
    modalInput.focused = false
    env.doc.querySelector('[data-action-id="follow_up"]')?.click()
    expect(modalInput.focused).toBe(true)

    // 3. 确认已解决 -> posts accepted reply with valid non-empty acceptance_check.items
    env.doc.querySelector('[data-action-id="confirm_resolved"]')?.click()
    await vi.waitFor(() => expect(postedBodies).toHaveLength(1))
    const sentBlocks = postedBodies[0]?.richBlocks as Array<{ type: string; items?: unknown[]; verdict?: string }>
    expect(sentBlocks?.[0]?.type).toBe('acceptance_check')
    expect(sentBlocks?.[0]?.verdict).toBe('accepted')
    expect((sentBlocks?.[0]?.items || []).length).toBeGreaterThanOrEqual(1)

    modal.destroy()
  })
})
