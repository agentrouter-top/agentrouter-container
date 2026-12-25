import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  A4_HEIGHT_PX,
  A4_WIDTH_PX,
  enqueueQueuedMessage,
  state,
  syncChatAndPreviewProject,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/state.js'
import { buildXlsxWorkbookBuffer } from '../web/modules/sheet-ooxml.js'
import {
  computeResponsiveA4Layout,
  mountRigidA4Viewer,
  paginateMarkdownToA4Pages,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-canvas/a4-paper-viewer.js'
import {
  formatReadmeSubbarMeta,
  mountReadmeBriefing,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-canvas/readme-briefing.js'
import {
  columnIndexToExcelLetter,
  mountV5CodeMarkdownViewer,
  mountV5ImageViewer,
  mountV5PdfViewer,
  mountV5SpreadsheetViewer,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-canvas/non-word-viewers.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { mountVersionHistoryPanel } from '../web/features/v5-canvas/version-history-panel.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV5CanvasController } from '../web/features/v5-canvas/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..', 'web')

// ---- Lightweight Pure-Node DOM Harness (zero jsdom dependency) ----

class MiniTextNode {
  nodeType = 3
  textContent: string
  constructor(text: string) { this.textContent = String(text) }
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

class MiniFragment {
  nodeType = 11
  childNodes: Array<MiniElement | MiniTextNode> = []
  appendChild<T extends MiniElement | MiniTextNode>(node: T): T { this.childNodes.push(node); return node }
  append(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (const n of nodes) this.appendChild(typeof n === 'string' ? new MiniTextNode(n) : n)
  }
}

class MiniElement {
  nodeType = 1
  tagName: string
  id = ''; type = ''; src = ''; alt = ''; href = ''; target = ''; rel = ''; title = ''
  disabled = false
  clientWidth = 680; offsetWidth = 100; width = 0; height = 0; naturalWidth = 0; naturalHeight = 0
  scrolledIntoView = false
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  childNodes: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  classList = new MiniClassList()
  private listeners = new Map<string, Array<(e: unknown) => void>>()
  private _text = ''

  constructor(tagName: string) { this.tagName = tagName.toUpperCase() }
  get className() { return this.classList.toString() }
  set className(val: string) { this.classList.syncFromString(val) }
  get textContent(): string { return this.childNodes.length === 0 ? this._text : this.childNodes.map((c) => c.textContent).join('') }
  set textContent(val: string) { this._text = String(val ?? ''); this.childNodes = [] }
  setAttribute(name: string, val: string) {
    this.attributes.set(name, String(val))
    if (name === 'id') this.id = String(val)
    if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = String(val)
  }
  getAttribute(name: string) { return this.attributes.get(name) ?? null }
  appendChild<T extends MiniElement | MiniTextNode | MiniFragment>(node: T): T {
    if (node instanceof MiniFragment) {
      for (const ch of node.childNodes) this.appendChild(ch)
      node.childNodes = []
      return node
    }
    if (node instanceof MiniElement) node.parentNode = this
    this.childNodes.push(node as MiniElement | MiniTextNode)
    return node
  }
  append(...nodes: Array<MiniElement | MiniTextNode | MiniFragment | string>) {
    for (const n of nodes) this.appendChild(typeof n === 'string' ? new MiniTextNode(n) : n)
  }
  replaceChildren(...nodes: Array<MiniElement | MiniTextNode | MiniFragment | string>) {
    this.childNodes = []; this._text = ''; this.append(...nodes)
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    const arr = this.listeners.get(type) ?? []; arr.push(fn); this.listeners.set(type, arr)
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    const arr = this.listeners.get(type) ?? []; const idx = arr.indexOf(fn); if (idx >= 0) arr.splice(idx, 1)
  }
  click() { for (const fn of this.listeners.get('click') ?? []) fn({ preventDefault() {}, stopPropagation() {}, target: this }) }
  scrollIntoView() { this.scrolledIntoView = true }
  getBoundingClientRect() { return { top: 0, left: 0, width: this.clientWidth, height: 600 } }
  getContext() { return {} }
  private matchesCompoundSelector(sel: string): boolean {
    let rest = sel.trim()
    if (!rest) return false
    const tagMatch = rest.match(/^([a-z0-9_-]+)/i)
    if (tagMatch) {
      if (this.tagName.toLowerCase() !== tagMatch[1]!.toLowerCase()) return false
      rest = rest.slice(tagMatch[0].length)
    }
    const idMatch = rest.match(/#([a-z0-9_-]+)/i)
    if (idMatch) {
      if (this.id !== idMatch[1]) return false
      rest = rest.replace(idMatch[0], '')
    }
    for (const m of rest.matchAll(/\.([a-z0-9_-]+)/gi)) if (!this.classList.contains(m[1]!)) return false
    for (const m of rest.matchAll(/\[([a-z0-9_-]+)(?:="([^"]*)")?\]/gi)) {
      const attrName = m[1] || ''
      const attrVal = m[2]
      if (!attrName) return false
      const val = attrName.startsWith('data-')
        ? this.dataset[attrName.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())]
        : this.attributes.get(attrName)
      if (val === undefined || (attrVal !== undefined && val !== attrVal)) return false
    }
    return true
  }
  private matchesSimpleSelector(sel: string): boolean {
    const tokens = sel.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0 || !this.matchesCompoundSelector(tokens[tokens.length - 1]!)) return false
    let cur: MiniElement | null = this.parentNode
    for (let i = tokens.length - 2; i >= 0; i -= 1) {
      let matched = false
      while (cur) {
        if (cur.matchesCompoundSelector(tokens[i]!)) { matched = true; cur = cur.parentNode; break }
        cur = cur.parentNode
      }
      if (!matched) return false
    }
    return true
  }
  querySelectorAll(selector: string): MiniElement[] {
    const parts = selector.split(',').map((s) => s.trim()).filter(Boolean)
    const out: MiniElement[] = []
    const walk = (node: MiniElement) => {
      for (const child of node.childNodes) {
        if (child instanceof MiniElement) {
          if (parts.some((p) => child.matchesSimpleSelector(p))) out.push(child)
          walk(child)
        }
      }
    }
    walk(this)
    return out
  }
  querySelector(selector: string): MiniElement | null { return this.querySelectorAll(selector)[0] ?? null }
}

function installTestEnv(initialWidth = 1440) {
  const prevDoc = globalThis.document, prevWin = globalThis.window, prevRO = globalThis.ResizeObserver
  const body = new MiniElement('body')
  const winListeners = new Map<string, Array<(e: unknown) => void>>()
  const dispatched: Array<{ type: string; detail: unknown }> = []
  const winObj = {
    innerWidth: initialWidth,
    devicePixelRatio: 1,
    addEventListener(type: string, fn: (e: unknown) => void) { const a = winListeners.get(type) ?? []; a.push(fn); winListeners.set(type, a) },
    removeEventListener(type: string, fn: (e: unknown) => void) { const a = winListeners.get(type) ?? []; const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1) },
    dispatchEvent(evt: { type: string; detail?: unknown }) {
      dispatched.push({ type: evt.type, detail: evt.detail })
      for (const fn of [...(winListeners.get(evt.type) ?? [])]) fn(evt)
      return true
    },
  }
  ;(globalThis as unknown as { document: unknown }).document = {
    body,
    createElement: (tag: string) => new MiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (txt: string) => new MiniTextNode(txt),
    createDocumentFragment: () => new MiniFragment(),
    getElementById: (id: string) => body.querySelector(`#${id}`),
  }
  ;(globalThis as unknown as { window: unknown }).window = winObj
  ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class { observe() {} disconnect() {} }
  return {
    win: winObj,
    dispatched,
    restore() {
      ;(globalThis as unknown as { document: unknown }).document = prevDoc
      ;(globalThis as unknown as { window: unknown }).window = prevWin
      ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = prevRO
    },
  }
}

describe('XuZhang V5 FE-2 Canvas: Universal README, Rigid A4 (794×1123), SSE Canvas Focus, Non-Word Viewers & Version Diff', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    syncChatAndPreviewProject({ project: null, files: [], annotations: [], masterDoc: null })
    state.activeReadme = null
    state.activeSpace = 'repo'
    state.activeLeftTab = 'brief'
    state.railCollapsed = false
    state.personalSpaceFiles = []
    state.queuedMessages = []
    state.events = []
    state.closeSse = null
  })

  it('1. renders universal README.md Project Briefing via getProjectReadme with clickable internal links, amber/indigo quotes, zero bidding badges & zero XSS', async () => {
    const env = installTestEnv(1440)
    try {
      const host = new MiniElement('div')
      const openedLinks: unknown[] = []
      const openedVersions: string[] = []
      let subbarMeta = ''

      const sampleMarkdown = [
        '# 2026 广东人工智能算力中心可行性研究报告',
        '',
        '基于主对话目标直接立项建仓，按章节迭代交付。',
        '',
        '> **资料来源：**零参考件起草（可随时切换至「个人空间」补充参考资料）。',
        '',
        '> **待确认事项：**需补充机房 PUE 指标与绿电配比口径。',
        '',
        '## 报告目标与架构',
        '',
        '| 章节 | 规划要点 | 状态 |',
        '| --- | --- | ---: |',
        '| 第一章 | 算力缺口测算 | 起草中 |',
        '| 第二章 | 万卡集群拓扑 | 待撰写 |',
        '',
        '## 仓库文档',
        '',
        '- [可行性研究报告_v0.2.docx](02 正文初稿/可行性研究报告_v0.2.docx#§2.1) — 主体方案初稿',
        '- [xss链接](javascript:alert(1)) — <img src=x onerror=alert(1)>',
        '',
        '## 版本记录',
        '',
        '- v0.2 完成第一章测算并同步目录',
        '- v0.1 零参考件直接立项初始化',
      ].join('\n')

      const handle = mountReadmeBriefing(host, {
        projectId: 'prj_compute',
        projectTitle: '2026 广东算力中心可研报告',
        files: [
          { id: 'fil_main', filename: '可行性研究报告_v0.2.docx', path: '02 正文初稿/可行性研究报告_v0.2.docx' },
        ],
        fetchReadme: async (pid: string) => ({
          projectId: pid,
          title: '2026 广东人工智能算力中心可行性研究报告',
          markdown: sampleMarkdown,
          source: 'file',
          version: 'v0.2',
          updatedAt: new Date().toISOString(),
        }),
        onLoaded: (_data: unknown, meta: string) => {
          subbarMeta = meta
        },
        onOpenInternalLink: (info: unknown) => openedLinks.push(info),
        onOpenVersions: (ver: string) => openedVersions.push(ver),
      })

      // Allow async fetchReadme microtask to settle
      await new Promise((r) => setTimeout(r, 10))

      expect(subbarMeta).toBe('README.md · 自动维护 · v0.2')
      expect(formatReadmeSubbarMeta({ version: 'v0.3' })).toBe('README.md · 自动维护 · v0.3')
      expect(host.textContent).not.toContain('评分覆盖')
      expect(host.textContent).not.toContain('已核 356 份')

      // Headings, hairline table, indigo + amber 2px blockquotes
      expect(host.querySelector('h1')?.textContent).toBe('2026 广东人工智能算力中心可行性研究报告')
      expect(host.querySelectorAll('h2').map((h) => h.textContent)).toEqual(['报告目标与架构', '仓库文档', '版本记录'])
      expect(host.querySelectorAll('th').map((th) => th.textContent)).toEqual(['章节', '规划要点', '状态'])
      expect(host.querySelectorAll('blockquote')).toHaveLength(2)
      expect(host.querySelectorAll('blockquote')[0]?.classList.contains('is-indigo')).toBe(true)
      expect(host.querySelectorAll('blockquote')[1]?.classList.contains('is-amber')).toBe(true)

      // Clickable internal repo doc link resolves fileId & section
      const docLink = host.querySelector('.v5-md-link')
      expect(docLink?.textContent).toBe('可行性研究报告_v0.2.docx')
      docLink?.click()
      expect(openedLinks).toHaveLength(1)
      expect(openedLinks[0]).toMatchObject({
        fileId: 'fil_main',
        section: '§2.1',
      })

      // Clickable version changelog button
      const verBtns = host.querySelectorAll('.v5-md-ver-link')
      expect(verBtns.map((b) => b.textContent)).toEqual(['v0.2', 'v0.1'])
      verBtns[0]?.click()
      expect(openedVersions).toEqual(['v0.2'])

      // XSS payload rendered strictly as inert text (zero <img> tags, zero javascript: links)
      expect(host.querySelectorAll('img')).toHaveLength(0)
      expect(host.querySelectorAll('a')).toHaveLength(0)
      expect(host.textContent).toContain('<img src=x onerror=alert(1)>')

      handle.destroy()
    } finally {
      env.restore()
    }
  })

  it('2. renders Rigid Fixed-Size A4 (794×1123) stacked sheets with zero-reflow transform scaling, sticky zoom controls, Margin Notes scroll & 1280×800 compact folding (69% / 74%)', () => {
    const env = installTestEnv(1440)
    try {
      // Exact 1280×800 compact scaling math verification
      const compactRailOpen = computeResponsiveA4Layout({
        deskWidthPx: 572, // 60% of 1280 = 768, minus 196px rail = 572
        windowWidthPx: 1280,
        railCollapsed: false,
        hasMarginNotes: true,
        forceNotesOpenInCompact: false,
      })
      expect(compactRailOpen.shouldFoldMargins).toBe(true)
      expect(compactRailOpen.showNotesToggle).toBe(true)
      expect(compactRailOpen.fitScale).toBe(0.69)
      expect(compactRailOpen.outerWidthPx).toBe(Math.round(794 * 0.69))
      expect(compactRailOpen.outerHeightPx).toBe(Math.round(1123 * 0.69))

      const compactRailCollapsed = computeResponsiveA4Layout({
        deskWidthPx: 768, // rail collapsed -> full 60% width
        windowWidthPx: 1280,
        railCollapsed: true,
        hasMarginNotes: true,
        forceNotesOpenInCompact: false,
      })
      expect(compactRailCollapsed.shouldFoldMargins).toBe(false)
      expect(compactRailCollapsed.showMarginSideBySide).toBe(true)
      expect(compactRailCollapsed.fitScale).toBe(0.74)

      // Multi-page pagination via <!-- pagebreak -->
      const multiMd = [
        '# 第四章 本地化驻场组织',
        '',
        '## 4.2 驻场服务团队配置',
        '',
        '本项目在核心片区设立 18 人本地化全时驻场运维团队，实现 15 分钟远程响应。',
        '',
        '<!-- pagebreak -->',
        '',
        '## 4.3 备品备件周转库',
        '',
        '> 待确认：请补充西岸分仓租赁证明关键页。',
      ].join('\n')

      const pages = paginateMarkdownToA4Pages(multiMd, { filename: '方案总稿.docx' })
      expect(pages).toHaveLength(2)
      expect(pages[0]?.sectionCode).toBe('§4.2')
      expect(pages[1]?.sectionCode).toBe('§4.3')

      const host = new MiniElement('div')
      const a4 = mountRigidA4Viewer(host, {
        filename: '方案总稿.docx',
        docTitle: '技术方案总稿',
        versionLabel: 'v2.4',
        markdown: multiMd,
        annotations: [
          {
            id: 'ann_1',
            presetId: 'revise',
            presetLabel: '已同步',
            comment: '驻场已更新为 18 人',
            anchor: { locator: { page: 1, sectionTitle: '4.2 驻场服务团队配置', exact: '18 人本地化全时驻场运维团队' } },
          },
          {
            id: 'ann_2',
            presetId: 'verify',
            presetLabel: '待确认',
            comment: '缺西岸分仓证明',
            anchor: { locator: { page: 2, sectionTitle: '4.3 备品备件周转库', exact: '西岸分仓租赁证明' } },
          },
        ],
      })

      const pageNodes = host.querySelectorAll('.v5-a4-page')
      const boxNodes = host.querySelectorAll('.v5-a4-scale-box')
      expect(pageNodes).toHaveLength(2)
      expect(boxNodes).toHaveLength(2)

      // Locked 794×1123 coordinate plane + proportional transform scale
      expect(pageNodes[0]?.style.width).toBe(`${A4_WIDTH_PX}px`)
      expect(pageNodes[0]?.style.height).toBe(`${A4_HEIGHT_PX}px`)
      const initialScale = a4.getScale()
      expect(pageNodes[0]?.style.transform).toBe(`scale(${initialScale})`)
      expect(boxNodes[0]?.style.width).toBe(`${Math.round(A4_WIDTH_PX * initialScale)}px`)
      expect(boxNodes[0]?.style.height).toBe(`${Math.round(A4_HEIGHT_PX * initialScale)}px`)

      // Zoom controls (`+`, `100%`, `−`, `适配宽度`)
      const btn100 = host.querySelector('[data-zoom-action="100"]')
      const btnMinus = host.querySelector('[data-zoom-action="minus"]')
      const btnPlus = host.querySelector('[data-zoom-action="plus"]')
      const btnFit = host.querySelector('[data-zoom-action="fit"]')

      btn100?.click()
      expect(a4.getScale()).toBe(1.0)
      expect(boxNodes[0]?.style.width).toBe('794px')
      expect(boxNodes[0]?.style.height).toBe('1123px')

      btnMinus?.click()
      expect(a4.getScale()).toBe(0.9)
      btnPlus?.click()
      expect(a4.getScale()).toBe(1.0)
      btnFit?.click()
      expect(a4.getZoomMode()).toBe('fit')

      // Margin Notes click scrolls & pulses target paragraph inside A4 page
      const notes = host.querySelectorAll('.v5-mn-card')
      expect(notes).toHaveLength(2)
      expect(notes[1]?.classList.contains('is-amber')).toBe(true)
      notes[0]?.click()
      const focusedPara = pageNodes[0]?.querySelector('.is-v5-focus-pulse')
      expect(focusedPara).toBeTruthy()
      expect(focusedPara?.scrolledIntoView).toBe(true)

      // Switch to 1280×800 compact viewport -> margin notes fold behind `边注 · 2` toggle
      env.win.innerWidth = 1280
      const deskEl = host.querySelector('.v5-a4-desk')!
      deskEl.clientWidth = 572
      a4.setRailCollapsed(false)
      const toggleBtn = host.querySelector('.v5-a4-notes-toggle')!
      expect(toggleBtn.classList.contains('is-hidden')).toBe(false)
      expect(toggleBtn.textContent).toBe('边注 · 2')
      expect(a4.getScale()).toBe(0.69)
      expect(host.querySelector('.v5-a4-margin-col')?.classList.contains('is-folded')).toBe(true)

      // Clicking `边注 · 2` opens margin notes on demand
      toggleBtn.click()
      expect(host.querySelector('.v5-a4-margin-col')?.classList.contains('is-folded')).toBe(false)

      a4.destroy()
    } finally {
      env.restore()
    }
  })

  it('3. consumes live `xuzhang:canvas-focus` SSE events across brief/doc/swarm/personal without touching Right 40% conversation state', async () => {
    const env = installTestEnv(1440)
    try {
      const rootEl = new MiniElement('div')
      const subbarEl = new MiniElement('div')
      const viewportEl = new MiniElement('div')
      const toastEl = new MiniElement('div')

      const closeSseSpy = vi.fn()
      const rightEvents = [{ seq: 1, actor: { role: 'customer' }, payload: { kind: 'text', body: '主对话不能被打断' } }]
      syncChatAndPreviewProject({
        project: { id: 'prj_live', title: '算力中心可研', latestVersion: 'v0.3' },
        files: [
          { id: 'fil_doc', area: 'deliverables', filename: '技术方案总稿.md', path: '05 交付成稿/技术方案总稿.md', version: 'v2.4' },
        ],
        annotations: [],
      })
      state.events = rightEvents
      state.closeSse = closeSseSpy
      enqueueQueuedMessage({ id: 'q_keep', projectId: 'prj_live', body: '保留的排队指令' }, null)
      state.personalSpaceFiles = [
        { id: 'spf_img', filename: '手写批注.png', mimeType: 'image/png', bytes: 1024, previewKind: 'image' },
      ]

      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:personal-img')
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

      let delegatedSwarmFocus: unknown = null
      const ctrl = createV5CanvasController({
        rootEl,
        subbarEl,
        viewportEl,
        toastEl,
        apiClient: {
          getProjectReadme: async () => ({
            projectId: 'prj_live',
            title: '算力中心可研',
            markdown: '# 算力中心可研\n\n## §1.1 概述\n\n正文。',
            source: 'file',
            version: 'v0.3',
          }),
          fetchFileText: async () => '# 第四章 驻场方案\n\n## 4.2 驻场团队\n\n设立 18 人本地化全时驻场运维团队。\n\n<!-- pagebreak -->\n\n## 4.3 备品库\n\n第二页正文。',
          fetchFileArrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
          buildFileDownloadUrl: () => '/dl/fil_doc',
          fetchPersonalSpaceFileArrayBuffer: async () => new Uint8Array([137, 80, 78, 71]).buffer,
          fetchPersonalSpaceFileText: async () => '',
          buildPersonalSpaceContentUrl: () => '/api/personal-space/files/spf_img/content',
          getProjectVersions: async () => ({ currentVersion: 'v0.3', versions: [] }),
          getProjectVersionDiff: async () => ({ lines: [], stats: { added: 0, removed: 0 } }),
          restoreProjectVersion: async () => ({ ok: true, newVersion: 'v0.4' }),
        },
        onDelegateSwarmView: (focus: unknown) => {
          delegatedSwarmFocus = focus
        },
      })

      // 3a. Focus `doc` with page + section + highlight via CustomEvent('xuzhang:canvas-focus')
      env.win.dispatchEvent({
        type: 'xuzhang:canvas-focus',
        detail: {
          focusId: 'foc_1',
          projectId: 'prj_live',
          view: 'doc',
          fileId: 'fil_doc',
          page: 1,
          section: '§4.2',
          highlight: '18 人本地化全时驻场运维团队',
        },
      })
      await new Promise((r) => setTimeout(r, 15))
      expect(ctrl.getState().view).toBe('doc')
      expect(viewportEl.querySelector('.v5-a4-shell')).toBeTruthy()
      expect(viewportEl.querySelector('.is-v5-focus-pulse')).toBeTruthy()

      // 3b. Focus `brief`
      await ctrl.handleCanvasFocus({ view: 'brief', projectId: 'prj_live', section: '§1.1' })
      await new Promise((r) => setTimeout(r, 15))
      expect(ctrl.getState().view).toBe('brief')
      expect(viewportEl.querySelector('.v5-md-sheet')).toBeTruthy()

      // 3c. Focus `swarm`
      await ctrl.handleCanvasFocus({ view: 'swarm', projectId: 'prj_live' })
      expect(ctrl.getState().view).toBe('swarm')
      expect(delegatedSwarmFocus).toMatchObject({ view: 'swarm' })

      // 3d. Focus `personal` image file
      await ctrl.handleCanvasFocus({ view: 'personal', fileId: 'spf_img' })
      await new Promise((r) => setTimeout(r, 15))
      expect(state.activeSpace).toBe('personal')
      expect(viewportEl.querySelector('.v5-img-porcelain-frame')).toBeTruthy()

      // Right 40% stream & queue strictly untouched!
      expect(closeSseSpy).not.toHaveBeenCalled()
      expect(state.events).toBe(rightEvents)
      expect(state.queuedMessages).toHaveLength(1)
      expect(state.queuedMessages[0]?.body).toBe('保留的排队指令')

      ctrl.destroy()
    } finally {
      env.restore()
    }
  })

  it('4. renders all 4 Non-Word File Viewers (PDF stacked pages, Image porcelain mat + rotate, Excel/CSV hairline grid with real XLSX, Markdown/Code porcelain reader)', async () => {
    const env = installTestEnv(1440)
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:scan-1')
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    try {
      // 4a. PDF Rigid Stacked Virtualized Viewer
      const pdfHost = new MiniElement('div')
      const pdfHandle = await mountV5PdfViewer(pdfHost, {
        file: { id: 'f_pdf', filename: '第1号澄清补遗通知.pdf', bytes: 380_000 },
        fetchBuffer: async () => new Uint8Array([37, 80, 68, 70]).buffer,
        loadPdfJs: async () => ({
          getDocument: () => ({
            promise: Promise.resolve({
              numPages: 3,
              getPage: async () => ({
                getViewport: ({ scale }: { scale: number }) => ({ width: 595 * scale, height: 842 * scale }),
                render: () => ({ promise: Promise.resolve() }),
              }),
              destroy: () => Promise.resolve(),
            }),
          }),
        }),
      })
      expect(pdfHandle.getPageCount()).toBe(3)
      expect(pdfHost.querySelectorAll('.v5-pdf-pg-gutter').map((g) => g.textContent)).toEqual(['P.1', 'P.2', 'P.3'])
      pdfHandle.focusTarget({ page: 2 })
      expect(pdfHost.querySelector('.v5-vb-ind')?.textContent).toBe('第 2 / 3 页')
      pdfHandle.destroy()

      // 4b. Image / Scan Porcelain Mat + `- / % / + | 适配 | ↻ 旋转` + .svg rejection
      const imgHost = new MiniElement('div')
      const imgHandle = await mountV5ImageViewer(imgHost, {
        file: { id: 'f_img', filename: '现场批注.jpg', mimeType: 'image/jpeg', bytes: 1_400_000 },
        fetchBuffer: async () => new Uint8Array([255, 216, 255]).buffer,
        spaceLabel: '个人空间',
      })
      expect(createUrlSpy).toHaveBeenCalledTimes(1)
      expect(imgHost.querySelector('.v5-img-porcelain-frame')).toBeTruthy()
      imgHost.querySelector('[data-img-action="rotate"]')?.click()
      expect(imgHandle.getState().rotationDeg).toBe(90)
      imgHost.querySelector('[data-img-action="plus"]')?.click()
      expect(imgHandle.getState().scale).toBe(1.15)
      imgHost.querySelector('[data-img-action="fit"]')?.click()
      expect(imgHandle.getState()).toEqual({ scale: 1.0, rotationDeg: 0 })
      imgHandle.destroy()
      expect(revokeUrlSpy).toHaveBeenCalledWith('blob:scan-1')

      // .svg rejected safely
      const svgHost = new MiniElement('div')
      await mountV5ImageViewer(svgHost, {
        file: { id: 'f_svg', filename: 'evil.svg', mimeType: 'image/svg+xml' },
      })
      expect(svgHost.querySelectorAll('img')).toHaveLength(0)

      // 4c. Excel / CSV Serene Hairline Porcelain Grid with REAL .xlsx buffer
      expect(columnIndexToExcelLetter(0)).toBe('A')
      expect(columnIndexToExcelLetter(26)).toBe('AA')
      const xlsxBytes = await buildXlsxWorkbookBuffer([
        {
          name: '核心备品清单',
          rows: [
            ['编码', '备品名称', '数量', '小计'],
            ['01', '测控终端', '18', '334800'],
            ['02', '自动化终端', '22', '272800'],
          ],
        },
        {
          name: '税率汇总',
          rows: [
            ['分类', '税率'],
            ['增值税专票', '13%'],
          ],
        },
      ])
      const sheetHost = new MiniElement('div')
      const sheetHandle = await mountV5SpreadsheetViewer(sheetHost, {
        file: { id: 'f_xlsx', filename: '备品备件核价.xlsx', bytes: xlsxBytes.byteLength },
        fetchBuffer: async () => xlsxBytes.buffer.slice(xlsxBytes.byteOffset, xlsxBytes.byteOffset + xlsxBytes.byteLength),
      })
      expect(sheetHandle.getSheetCount()).toBe(2)
      expect(sheetHost.querySelectorAll('.v5-sheet-col-letters th').map((t) => t.textContent)).toEqual(['', 'A', 'B', 'C', 'D'])
      // Click numeric cell D2 (`334800`) -> Twilight Indigo focus + live SUM summary
      const targetCell = sheetHost.querySelector('td[data-cell-row="0"][data-cell-col="3"]')
      targetCell?.click()
      expect(targetCell?.classList.contains('is-cell-sel')).toBe(true)
      expect(sheetHost.querySelector('.v5-sheet-tabs-r')?.textContent).toContain('SUM')
      // Switch to second sheet tab
      sheetHost.querySelector('[data-sheet-idx="1"]')?.click()
      expect(sheetHandle.getActiveSheetIndex()).toBe(1)
      expect(sheetHost.textContent).toContain('增值税专票')
      sheetHandle.destroy()

      // 4d. Markdown & Code Porcelain Reader (safe DOM syntax tokens + line numbers)
      const codeHost = new MiniElement('div')
      const codeHandle = await mountV5CodeMarkdownViewer(codeHost, {
        file: { id: 'f_json', filename: 'sla_rules.json', mimeType: 'application/json' },
        rawText: '{"onsiteTeamMin":18,"safe":"<script>alert(1)</script>"}',
      })
      expect(codeHost.querySelectorAll('.v5-code-line').length).toBeGreaterThanOrEqual(4)
      expect(codeHost.querySelector('.v5-tok-k')?.textContent).toBe('"onsiteTeamMin"')
      expect(codeHost.querySelector('.v5-tok-n')?.textContent).toBe('18')
      expect(codeHost.querySelectorAll('script')).toHaveLength(0)
      codeHandle.destroy()
    } finally {
      env.restore()
    }
  })

  it('5. wires Non-Modal Version History, Calm Rose/Emerald Diff & Safe 1-Click Restore (ZERO window.confirm)', async () => {
    const env = installTestEnv(1440)
    try {
      const host = new MiniElement('div')
      const restoredCalls: Array<{ pid: string; vid: string }> = []
      const toasts: string[] = []
      let versionList = [
        { id: 'ver_3', version: 'v0.3', summary: '覆写 §4.2 18 人驻场', path: 'README.md', createdBy: 'agent', createdAt: new Date().toISOString() },
        { id: 'ver_2', version: 'v0.2', summary: '校准历史业绩金额', path: 'README.md', createdBy: 'customer', createdAt: new Date().toISOString() },
        { id: 'ver_1', version: 'v0.1', summary: '初始化仓库简报', path: 'README.md', createdBy: 'system', createdAt: new Date().toISOString() },
      ]

      const panel = mountVersionHistoryPanel(host, {
        projectId: 'prj_ver',
        fetchVersions: async () => ({
          projectId: 'prj_ver',
          currentVersion: versionList[0]!.version,
          versions: versionList,
        }),
        fetchVersionDiff: async (_pid: string, vid: string) => ({
          projectId: 'prj_ver',
          path: 'README.md',
          fromVersion: vid === 'ver_2' ? 'v0.2' : 'v0.1',
          toVersion: 'v0.3',
          stats: { added: 1, removed: 1 },
          lines: [
            { type: 'context', text: '## 核心口径' },
            { type: 'del', text: '驻场团队：15 人常驻' },
            { type: 'add', text: '驻场团队：18 人全时驻场' },
          ],
        }),
        restoreVersion: async (pid: string, vid: string) => {
          restoredCalls.push({ pid, vid })
          const snap = { id: 'ver_4', version: 'v0.4', summary: '从 v0.2 恢复', path: 'README.md', createdBy: 'customer', createdAt: new Date().toISOString() }
          versionList = [snap, ...versionList]
          return { ok: true, restoredFromVersion: 'v0.2', newVersion: 'v0.4', snapshot: snap }
        },
        onShowToast: (msg: string) => toasts.push(msg),
      })

      await new Promise((r) => setTimeout(r, 15))

      // 240px timeline lists all 3 snapshots and auto-selects v0.2 for informative diff
      expect(host.querySelectorAll('.v5-ver-item')).toHaveLength(3)
      expect(panel.getSelectedVersion()?.id).toBe('ver_2')

      // Inline prose rose/emerald diff rendered
      expect(host.querySelector('.v5-d-del')?.textContent).toContain('15')
      expect(host.querySelector('.v5-d-add')?.textContent).toContain('18')

      // Switch to line-by-line mode
      host.querySelector('[data-diff-mode="lines"]')?.click()
      expect(panel.getDiffMode()).toBe('lines')
      expect(host.querySelectorAll('.v5-dl-row')).toHaveLength(3)

      // Click `恢复至 v0.2` -> reveals inline non-modal restore confirmation strip (ZERO window.confirm!)
      expect(host.querySelector('.v5-restore-confirm-bar')).toBeNull()
      host.querySelector('.v5-ver-restore-trigger')?.click()
      const confirmBar = host.querySelector('.v5-restore-confirm-bar')
      expect(confirmBar).toBeTruthy()
      const confirmBtn = confirmBar?.querySelector('.v5-rc-btn-confirm')
      expect(confirmBtn?.textContent).toBe('确认恢复为 v0.4')

      // Confirm 1-click restore -> invokes restoreProjectVersion & updates timeline to v0.4
      confirmBtn?.click()
      await new Promise((r) => setTimeout(r, 15))
      expect(restoredCalls).toEqual([{ pid: 'prj_ver', vid: 'ver_2' }])
      expect(toasts.some((t) => t.includes('v0.4'))).toBe(true)
      expect(host.querySelectorAll('.v5-ver-item')).toHaveLength(4)

      panel.destroy()
    } finally {
      env.restore()
    }
  })

  it('6. enforces every XuZhang V5 strict ban across all FE-2 owned files (0 backdrop-filter, 0 window.confirm, 0 innerHTML XSS, 0 hardcoded bidding badges, <= 800 lines)', async () => {
    const ownedDirs = [
      path.join(WEB_DIR, 'features', 'v5-canvas'),
      path.join(WEB_DIR, 'styles', 'features', 'v5-canvas'),
    ]
    const extraFiles = [
      path.join(WEB_DIR, 'modules', 'viewers', 'image-preview.js'),
      path.join(WEB_DIR, 'modules', 'viewers', 'text-data-preview.js'),
      path.join(WEB_DIR, 'modules', 'viewers', 'doc-canvas', 'docx-preview-viewer.js'),
      path.join(WEB_DIR, 'modules', 'viewers', 'doc-canvas', 'pdf-preview-viewer.js'),
    ]

    const filesToAudit: string[] = [...extraFiles]
    for (const dir of ownedDirs) {
      const entries = await readdir(dir, { withFileTypes: true })
      for (const e of entries) {
        if (e.isFile() && /\.(js|css)$/.test(e.name)) {
          filesToAudit.push(path.join(dir, e.name))
        }
      }
    }

    expect(filesToAudit.length).toBeGreaterThanOrEqual(9)

    for (const filePath of filesToAudit) {
      const src = await readFile(filePath, 'utf8')
      const rel = path.relative(WEB_DIR, filePath).replace(/\\/g, '/')

      expect(src.toLowerCase(), `${rel} must NOT use backdrop-filter`).not.toContain('backdrop-filter')
      expect(src, `${rel} must NOT use window.confirm`).not.toMatch(/\bwindow\.confirm\s*\(/)
      expect(src, `${rel} must NOT use native confirm()`).not.toMatch(/(?:^|[^.\w])confirm\s*\(/)
      expect(src, `${rel} must NOT use innerHTML`).not.toMatch(/\.innerHTML\s*=/)
      expect(src, `${rel} must NOT use outerHTML`).not.toMatch(/\.outerHTML\s*=/)
      expect(src, `${rel} must NOT use insertAdjacentHTML`).not.toMatch(/\.insertAdjacentHTML\s*\(/)
      expect(src, `${rel} must NOT hardcode bidding metric 评分覆盖 98.4%`).not.toContain('评分覆盖 98.4%')
      expect(src, `${rel} must NOT hardcode bidding metric 已核 356 份`).not.toContain('已核 356 份')

      if (rel.startsWith('features/v5-canvas/') || rel.startsWith('styles/features/v5-canvas/')) {
        const lineCount = src.split('\n').length
        expect(lineCount, `${rel} (${lineCount} lines) should stay <= 800 lines`).toBeLessThanOrEqual(800)
      }
    }
  })

  it('7. prioritizes OOXML .docx > .md > .txt (deliverables > working > inputs) and never dumps binary .xlsx/.pdf/.doc bytes onto A4 sheets', async () => {
    const env = installTestEnv(1440)
    try {
      const rootEl = new MiniElement('div')
      const subbarEl = new MiniElement('div')
      const viewportEl = new MiniElement('div')
      const toastEl = new MiniElement('div')

      const xlsxBytes = await buildXlsxWorkbookBuffer([
        {
          name: '报价明细',
          rows: [
            ['序号', '设备名称', '单价'],
            ['1', '核心交换机', '128000'],
          ],
        },
      ])
      const xlsxAb = xlsxBytes.buffer.slice(xlsxBytes.byteOffset, xlsxBytes.byteOffset + xlsxBytes.byteLength)

      const fetchTextSpy = vi.fn(async () => 'PK\x03\x04BINARY_SHOULD_NEVER_BE_READ_AS_TEXT')
      const fetchBufferSpy = vi.fn(async (_pid: string, fid: string) =>
        fid === 'fil_xlsx' ? xlsxAb : new Uint8Array([80, 75, 3, 4]).buffer,
      )

      const ctrl = createV5CanvasController({
        rootEl,
        subbarEl,
        viewportEl,
        toastEl,
        apiClient: {
          getProjectReadme: async () => ({
            projectId: 'prj_mixed',
            title: '混合附件项目',
            markdown: '# 混合附件项目',
            source: 'generated',
            version: 'v0.1',
          }),
          fetchFileText: fetchTextSpy,
          fetchFileArrayBuffer: fetchBufferSpy,
          buildFileDownloadUrl: (_pid: string, fid: string) => `/dl/${fid}`,
        },
      })

      // (a) `.xlsx` appears BEFORE `.docx` (and legacy `.doc` / `.pdf`) -> strictly picks OOXML `.docx`
      syncChatAndPreviewProject({
        project: { id: 'prj_mixed', title: '混合附件项目', primaryDocFileId: 'fil_xlsx', latestVersion: 'v0.2' },
        files: [
          { id: 'fil_readme', area: 'deliverables', filename: 'README.md', createdAt: '2026-12-25T00:00:00Z' },
          { id: 'fil_xlsx', area: 'inputs', filename: '附录E：报价表（2025版）.xlsx', createdAt: '2026-12-25T01:00:00Z' },
          { id: 'fil_legacy_doc', area: 'inputs', filename: '旧版招标模板.doc', createdAt: '2026-12-25T01:05:00Z' },
          { id: 'fil_pdf', area: 'inputs', filename: '资质扫描件.pdf', createdAt: '2026-12-25T01:10:00Z' },
          { id: 'fil_docx', area: 'inputs', filename: '技术方案参考模板.docx', createdAt: '2026-12-25T01:15:00Z' },
        ],
        annotations: [],
      })

      await ctrl.openRigidA4Doc(null, { projectId: 'prj_mixed' })
      expect(ctrl.getState().view).toBe('doc')
      expect(ctrl.getState().file?.id).toBe('fil_docx')
      expect(fetchBufferSpy).toHaveBeenCalledWith('prj_mixed', 'fil_docx')
      expect(fetchTextSpy).not.toHaveBeenCalled()

      // (b) Project with ONLY `.xlsx` / `.pdf` / `.doc` / `README.md` -> calm empty state, zero fetchText()
      fetchBufferSpy.mockClear()
      fetchTextSpy.mockClear()
      syncChatAndPreviewProject({
        project: { id: 'prj_only_bin', title: '纯附件项目', primaryDocFileId: 'fil_xlsx', latestVersion: 'v0.1' },
        files: [
          { id: 'fil_readme', area: 'deliverables', filename: 'README.md', createdAt: '2026-12-25T00:00:00Z' },
          { id: 'fil_xlsx', area: 'inputs', filename: '附录E：报价表（2025版）.xlsx', createdAt: '2026-12-25T01:00:00Z' },
          { id: 'fil_pdf', area: 'inputs', filename: '招标公告.pdf', createdAt: '2026-12-25T01:10:00Z' },
          { id: 'fil_old_doc', area: 'inputs', filename: '旧版Word97.doc', createdAt: '2026-12-25T01:15:00Z' },
        ],
        annotations: [],
      })

      await ctrl.openRigidA4Doc(null, { projectId: 'prj_only_bin' })
      expect(ctrl.getState().view).toBe('doc')
      expect(ctrl.getState().file).toBeNull()
      expect(fetchTextSpy).not.toHaveBeenCalled()
      expect(fetchBufferSpy).not.toHaveBeenCalled()
      expect(viewportEl.textContent).toContain('尚未生成主文档成稿')
      expect(viewportEl.textContent).not.toContain('PK')

      // (c) Explicitly passing `.xlsx` to `openRigidA4Doc` delegates safely to spreadsheet preview, zero fetchText()
      fetchBufferSpy.mockClear()
      fetchTextSpy.mockClear()
      await ctrl.openRigidA4Doc(
        { id: 'fil_xlsx', area: 'inputs', filename: '附录E：报价表（2025版）.xlsx', bytes: xlsxBytes.byteLength },
        { projectId: 'prj_only_bin' },
      )
      expect(fetchTextSpy).not.toHaveBeenCalled()
      expect(ctrl.getState().view).toBe('file')
      expect(viewportEl.querySelector('.v5-sheet-table')).toBeTruthy()
      expect(viewportEl.textContent).toContain('核心交换机')

      ctrl.destroy()
    } finally {
      env.restore()
    }
  })
})
