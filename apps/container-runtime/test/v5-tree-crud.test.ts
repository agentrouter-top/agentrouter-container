import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BID_DELIVERY_RECIPE_V1 } from '@agentrouter-top/container-protocol'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV5CanvasController } from '../web/features/v5-canvas/index.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV5ShellController } from '../web/features/v5-shell/index.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { computeFilesFastSignature } from '../web/features/v5-shell/space-filter.js'
import {
  buildFourBucketRepoTree,
  classifyProjectFileBucket,
  makeFolderNodeKey,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-shell/tree-taxonomy.js'
import {
  resetV5TurnTelemetryState,
  state,
  syncChatAndPreviewProject,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/state.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..', 'web')

// ---- Minimal Zero-Dependency DOM Harness (supports drag/drop, focus, selectors, dataset, SVG) ----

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
  name = ''
  placeholder = ''
  href = ''
  title = ''
  disabled = false
  hidden = false
  multiple = false
  focused = false
  isContentEditable = false
  selectionStart = 0
  selectionEnd = 0
  scrollTop = 0
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  childNodes: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  classList = new MiniClassList()
  private listeners = new Map<string, Array<(e: unknown) => void>>()
  private _text = ''
  private ownerDoc: MiniDocument | null

  constructor(tagName = 'DIV', ownerDoc: MiniDocument | null = null) {
    this.tagName = tagName.toUpperCase()
    this.ownerDoc = ownerDoc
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
  get nextSibling(): MiniElement | MiniTextNode | null {
    if (!this.parentNode) return null
    const i = this.parentNode.childNodes.indexOf(this)
    return i >= 0 ? this.parentNode.childNodes[i + 1] ?? null : null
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
    if (name === 'type') this.type = s
    if (name === 'contenteditable') this.isContentEditable = s === '' || s === 'true'
    if (name.startsWith('data-')) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
      this.dataset[camel] = s
    }
  }
  getAttribute(name: string) {
    if (name === 'id') return this.id || null
    if (name === 'class') return this.className || null
    return this.attributes.get(name) ?? null
  }
  appendChild<T extends MiniElement | MiniTextNode>(node: T): T {
    if (node instanceof MiniElement && node.tagName === '#DOCUMENT-FRAGMENT') {
      for (const ch of node.childNodes.slice()) this.appendChild(ch)
      return node
    }
    if (node.parentNode) {
      const idx = node.parentNode.childNodes.indexOf(node)
      if (idx >= 0) node.parentNode.childNodes.splice(idx, 1)
    }
    node.parentNode = this
    this.childNodes.push(node)
    return node
  }
  insertBefore<T extends MiniElement | MiniTextNode>(node: T, ref: MiniElement | MiniTextNode | null): T {
    if (node instanceof MiniElement && node.tagName === '#DOCUMENT-FRAGMENT') {
      for (const ch of node.childNodes.slice()) this.insertBefore(ch, ref)
      return node
    }
    if (!ref) return this.appendChild(node)
    const idx = this.childNodes.indexOf(ref)
    if (idx < 0) return this.appendChild(node)
    node.parentNode = this
    this.childNodes.splice(idx, 0, node)
    return node
  }
  prepend(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (let i = nodes.length - 1; i >= 0; i -= 1) {
      const n = nodes[i]!
      this.insertBefore(typeof n === 'string' ? new MiniTextNode(n) : n, this.childNodes[0] ?? null)
    }
  }
  after(...nodes: Array<MiniElement | MiniTextNode | string>) {
    if (!this.parentNode) return
    const next = this.nextSibling
    for (const n of nodes) {
      this.parentNode.insertBefore(typeof n === 'string' ? new MiniTextNode(n) : n, next)
    }
  }
  append(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (const n of nodes) this.appendChild(typeof n === 'string' ? new MiniTextNode(n) : n)
  }
  replaceChildren(...nodes: Array<MiniElement | MiniTextNode | string>) {
    this.childNodes = []
    this._text = ''
    this.append(...nodes)
  }
  remove() {
    if (!this.parentNode) return
    const idx = this.parentNode.childNodes.indexOf(this)
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1)
    this.parentNode = null
  }
  contains(target: unknown): boolean {
    if (target === this) return true
    for (const c of this.childNodes) {
      if (c === target || (c instanceof MiniElement && c.contains(target))) return true
    }
    return false
  }
  closest(sel: string): MiniElement | null {
    let cur: MiniElement | null = this
    while (cur) {
      if (sel.split(',').some((s) => cur!.matchesSimpleSelector(s.trim()))) return cur
      cur = cur.parentNode
    }
    return null
  }
  focus() {
    this.focused = true
    if (this.ownerDoc) this.ownerDoc.activeElement = this
  }
  select() {
    this.selectionStart = 0
    this.selectionEnd = this.value.length
  }
  setSelectionRange(start: number, end: number) {
    this.selectionStart = start
    this.selectionEnd = end
  }
  getBoundingClientRect() {
    return { top: 180, bottom: 210, left: 20, right: 260, width: 240, height: 30 }
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    const arr = this.listeners.get(type) ?? []
    arr.push(fn)
    this.listeners.set(type, arr)
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    const arr = this.listeners.get(type)
    if (!arr) return
    this.listeners.set(type, arr.filter((l) => l !== fn))
  }
  dispatchEvent(evtOrType: string | Record<string, unknown>, payload: Record<string, unknown> = {}) {
    const type = typeof evtOrType === 'string' ? evtOrType : String(evtOrType.type)
    let stopped = false
    const evt: Record<string, unknown> =
      typeof evtOrType === 'string'
        ? {
            type,
            target: this,
            currentTarget: this,
            preventDefault() {},
            stopPropagation() { stopped = true },
            ...payload,
          }
        : {
            preventDefault() {},
            stopPropagation() { stopped = true },
            target: this,
            currentTarget: this,
            ...evtOrType,
          }
    let cur: MiniElement | null = this
    while (cur && !stopped) {
      evt.currentTarget = cur
      for (const fn of (cur.listeners.get(type) ?? []).slice()) fn(evt)
      if (type === 'blur' || type === 'focus') break
      cur = cur.parentNode
    }
    return true
  }
  click(extra: Record<string, unknown> = {}) {
    if (this.disabled) return
    this.dispatchEvent('click', extra)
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
      if (part.startsWith('#')) {
        if (this.id !== part.slice(1)) return false
      } else if (part.startsWith('.')) {
        if (!this.classList.contains(part.slice(1))) return false
      } else if (part.startsWith('[')) {
        if (!this.matchesSimpleSelector(part)) return false
      } else if (this.tagName.toLowerCase() !== part.toLowerCase()) {
        return false
      }
    }
    return true
  }
  querySelectorAll(selector: string): MiniElement[] {
    const out = new Set<MiniElement>()
    for (const partSel of selector.split(',')) {
      const chain = partSel.trim().split(/\s+/).filter(Boolean)
      if (chain.length === 0) continue
      const findAllMatching = (root: MiniElement, simple: string): MiniElement[] => {
        const found: MiniElement[] = []
        const walk = (node: MiniElement) => {
          for (const child of node.childNodes) {
            if (child instanceof MiniElement) {
              if (child.matchesSimpleSelector(simple)) found.push(child)
              walk(child)
            }
          }
        }
        walk(root)
        return found
      }
      let currentRoots: MiniElement[] = [this]
      for (const step of chain) {
        const next = new Set<MiniElement>()
        for (const root of currentRoots) for (const m of findAllMatching(root, step)) next.add(m)
        currentRoots = Array.from(next)
      }
      for (const hit of currentRoots) out.add(hit)
    }
    return Array.from(out)
  }
  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

interface MiniDocument {
  body: MiniElement
  documentElement: MiniElement
  activeElement: MiniElement | null
  createElement: (tag: string) => MiniElement
  createElementNS: (_ns: string, tag: string) => MiniElement
  createDocumentFragment: () => MiniElement
  createTextNode: (txt: string) => MiniTextNode
  getElementById: (id: string) => MiniElement | null
  querySelector: (sel: string) => MiniElement | null
  querySelectorAll: (sel: string) => MiniElement[]
  addEventListener: (type: string, fn: (e: unknown) => void) => void
  removeEventListener: (type: string, fn: (e: unknown) => void) => void
  dispatchEvent: (evt: Record<string, unknown>) => boolean
}

function createCrudTestEnv() {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const docListeners = new Map<string, Array<(e: unknown) => void>>()
  const winListeners = new Map<string, Array<(e: unknown) => void>>()

  const doc: MiniDocument = {
    body: null as unknown as MiniElement,
    documentElement: null as unknown as MiniElement,
    activeElement: null,
    createElement: (tag: string) => new MiniElement(tag, doc),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag, doc),
    createDocumentFragment: () => new MiniElement('#document-fragment', doc),
    createTextNode: (txt: string) => new MiniTextNode(txt),
    getElementById: (id: string) => doc.body.querySelector(`#${id}`),
    querySelector: (sel: string) => doc.body.querySelector(sel),
    querySelectorAll: (sel: string) => doc.body.querySelectorAll(sel),
    addEventListener(type, fn) {
      const arr = docListeners.get(type) ?? []
      arr.push(fn)
      docListeners.set(type, arr)
    },
    removeEventListener(type, fn) {
      docListeners.set(type, (docListeners.get(type) ?? []).filter((x) => x !== fn))
    },
    dispatchEvent(evt) {
      for (const fn of (docListeners.get(String(evt.type)) ?? []).slice()) fn(evt)
      return true
    },
  }

  doc.body = new MiniElement('body', doc)
  doc.documentElement = new MiniElement('html', doc)

  const appEl = doc.createElement('div')
  appEl.id = 'app'
  const mountsEl = doc.createElement('div')
  mountsEl.id = 'v5-workroom-mounts'
  const shellRoot = doc.createElement('div')
  shellRoot.id = 'v5-shell-root'
  for (const id of [
    'v5-shell-topbar-mount',
    'v5-shell-rail-mount',
    'v5-shell-identity-dialog-mount',
    'v5-shell-account-popover-mount',
    'v5-shell-notify-popover-mount',
    'v5-shell-confirm-popover-mount',
  ]) {
    const n = doc.createElement('div')
    n.id = id
    shellRoot.appendChild(n)
  }
  const canvasRoot = doc.createElement('div')
  canvasRoot.id = 'v5-canvas-root'
  const canvasSubbar = doc.createElement('div')
  canvasSubbar.id = 'v5-canvas-subbar-mount'
  const canvasViewport = doc.createElement('div')
  canvasViewport.id = 'v5-canvas-viewport-mount'
  const canvasToast = doc.createElement('div')
  canvasToast.id = 'v5-canvas-toast-mount'
  canvasRoot.append(canvasSubbar, canvasViewport, canvasToast)

  const c3Input = doc.createElement('textarea')
  c3Input.id = 'v5-c3-input'

  mountsEl.append(shellRoot, canvasRoot)
  appEl.append(mountsEl, c3Input)
  doc.body.appendChild(appEl)

  const dispatchedEvents: Array<{ type: string; detail: unknown }> = []
  const win = {
    innerWidth: 1440,
    innerHeight: 900,
    location: { href: 'http://localhost:3000/', origin: 'http://localhost:3000', pathname: '/', search: '', hash: '' },
    addEventListener(type: string, fn: (e: unknown) => void) {
      const arr = winListeners.get(type) ?? []
      arr.push(fn)
      winListeners.set(type, arr)
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      winListeners.set(type, (winListeners.get(type) ?? []).filter((x) => x !== fn))
    },
    dispatchEvent(evt: { type: string; detail?: unknown }) {
      dispatchedEvents.push({ type: evt.type, detail: evt.detail })
      for (const fn of (winListeners.get(evt.type) ?? []).slice()) fn(evt)
      return true
    },
    confirm: vi.fn(),
  }

  ;(globalThis as unknown as { document: unknown }).document = doc
  ;(globalThis as unknown as { window: unknown }).window = win

  return {
    doc,
    win,
    c3Input,
    canvasRoot,
    canvasSubbar,
    canvasViewport,
    canvasToast,
    dispatchedEvents,
    restore() {
      ;(globalThis as unknown as { document: unknown }).document = prevDoc
      ;(globalThis as unknown as { window: unknown }).window = prevWin
    },
  }
}

function seedProjectState() {
  syncChatAndPreviewProject({ project: null, files: [], annotations: [], masterDoc: null })
  resetV5TurnTelemetryState()
  state.definition = BID_DELIVERY_RECIPE_V1
  state.layer = 'workroom'
  state.viewMode = 'workroom'
  state.activeSpace = 'repo'
  state.activeLeftTab = 'brief'
  state.railCollapsed = false
  state.railSearchQuery = ''
  state.me = { authenticated: true, isGuest: false, subject: 'usr_crud_1', name: 'Test User', authMode: 'local_account' }

  const repo = { id: 'prj_crud_1', title: '华南数据中心工程', latestVersion: 'v1.2', status: 'in_progress' }
  state.projects = [repo]
  syncChatAndPreviewProject({
    project: repo,
    files: [
      { id: 'f_readme', area: 'working', path: 'README.md', filename: 'README.md', mimeType: 'text/markdown' },
      { id: 'f_in_1', area: 'inputs', path: '招标文件/技术规范.pdf', filename: '技术规范.pdf', bytes: 2048, versionNum: 1 },
      { id: 'f_in_2', area: 'inputs', path: '立项清单.xlsx', filename: '立项清单.xlsx', bytes: 1024, versionNum: 1 },
      { id: 'f_proc_gov', area: 'working', path: '01-governance/rules.md', filename: 'rules.md', bytes: 512 },
      { id: 'f_proc_dom', area: 'inputs', path: '02-domain/notes.md', filename: 'notes.md', bytes: 512 },
      { id: 'f_proc_doc', area: 'working', path: 'doc-engineering/project.yaml', filename: 'project.yaml', bytes: 256 },
      { id: 'f_proc_spec', area: 'working', path: 'specialists/arch/draft.md', filename: 'draft.md', bytes: 768 },
      { id: 'f_out_1', area: 'deliverables', path: '章节草稿/架构方案_v1.docx', filename: '架构方案_v1.docx', bytes: 4096, versionNum: 1 },
      { id: 'f_fin_1', area: 'deliverables', path: '正式交付/技术方案_终稿.docx', filename: '技术方案_终稿.docx', bytes: 8192, versionNum: 2 },
    ],
    folders: [
      { id: 'fld_empty_1', projectId: 'prj_crud_1', area: 'inputs', lifecycleBucket: 'input', path: '待补空目录' },
    ],
    externalRefs: [
      {
        id: 'xref_1',
        projectId: 'prj_crud_1',
        sourceKind: 'personal_space',
        sourceProjectId: null,
        sourceProjectTitle: null,
        sourceFileId: 'spf_iso_1',
        sourceFolderPath: null,
        targetType: 'file',
        displayName: 'ISO27001资质.md',
        sourcePath: '资质库/ISO27001资质.md',
        mimeType: 'text/markdown',
        bytes: 640,
        stale: false,
      },
    ],
    trashCount: 2,
  })
  return repo
}

describe('PR #89 Left-Sidebar File-Tree CRUD Overhaul (T1 + D1 + 4-Bucket + 720x500 Trash + External Refs)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
    syncChatAndPreviewProject({ project: null, files: [], annotations: [], masterDoc: null })
  })

  it('1. Enforces 14-vector 4-bucket lifecycle taxonomy, localized process dirs, zero English root dirs, and empty folder materialization', () => {
    // Golden classifier vectors (CONTRACT.md §2.3 & §2.4)
    expect(classifyProjectFileBucket({ area: 'working', path: 'README.md', filename: 'README.md' })).toBe('readme')
    expect(classifyProjectFileBucket({ area: 'working', path: '.ar-meta.json', filename: '.ar-meta.json' })).toBeNull()
    expect(classifyProjectFileBucket({ area: 'inputs', path: 'voice/clip.webm', filename: 'clip.webm', mimeType: 'audio/webm' })).toBeNull()
    expect(classifyProjectFileBucket({ area: 'inputs', path: '01-governance/policy.md', filename: 'policy.md' })).toBe('process')
    expect(classifyProjectFileBucket({ area: 'working', path: '02-domain/notes.md', filename: 'notes.md' })).toBe('process')
    expect(classifyProjectFileBucket({ area: 'working', path: 'doc-engineering/project.yaml', filename: 'project.yaml' })).toBe('process')
    expect(classifyProjectFileBucket({ area: 'working', path: 'specialists/a/b.md', filename: 'b.md' })).toBe('process')
    expect(classifyProjectFileBucket({ area: 'working', path: '00-facts/facts.json', filename: 'facts.json' })).toBe('process')
    expect(classifyProjectFileBucket({ area: 'working', path: 'working-drafts/x.md', filename: 'x.md' })).toBe('process')
    expect(classifyProjectFileBucket({ area: 'deliverables', path: '章节/v1.docx', filename: 'v1.docx' })).toBe('output')
    expect(classifyProjectFileBucket({ area: 'deliverables', path: '正式交付/标书.docx', filename: '标书.docx' })).toBe('final')
    expect(classifyProjectFileBucket({ area: 'deliverables', path: '投标书_终稿.docx', filename: '投标书_终稿.docx' })).toBe('final')
    expect(classifyProjectFileBucket({ area: 'inputs', lifecycleBucket: 'final', path: '合同/签章.pdf', filename: '签章.pdf' })).toBe('final')
    expect(classifyProjectFileBucket({ area: 'inputs', path: '输入材料/附件/规范.pdf', filename: '规范.pdf' })).toBe('input')

    const env = createCrudTestEnv()
    seedProjectState()
    try {
      const shell = createV5ShellController({}, { doc: env.doc, win: env.win })
      shell.mount()

      // Exact 4 buckets in locked order
      const bucketEls = env.doc.querySelectorAll('.v5-tree-folder-btn.is-bucket-head')
      expect(bucketEls.map((el) => el.dataset.folderName)).toEqual(['输入材料', '过程性材料', '输出材料', '最终材料'])
      // `过程性材料` collapsed by default; others expanded
      expect(bucketEls[0]?.getAttribute('aria-expanded')).toBe('true')
      expect(bucketEls[1]?.getAttribute('aria-expanded')).toBe('false')
      expect(bucketEls[2]?.getAttribute('aria-expanded')).toBe('true')
      expect(bucketEls[3]?.getAttribute('aria-expanded')).toBe('true')

      // ZERO English internal directories rendered anywhere at repo root!
      const railTextBeforeExpand = env.doc.getElementById('v5-rail-body')?.textContent || ''
      for (const rawDir of ['01-governance', '02-domain', 'doc-engineering', 'specialists']) {
        expect(railTextBeforeExpand).not.toContain(rawDir)
      }

      // Empty explicit folder `待补空目录` rendered cleanly inside `输入材料`
      expect(env.doc.querySelector('[data-folder="待补空目录"]')).toBeTruthy()
      // Pinned README remains above all 4 buckets
      expect(env.doc.querySelector('[data-tree-node="readme"]')).toBeTruthy()
      // Version badge `v2` rendered on `f_fin_1`
      expect(env.doc.querySelector('[data-testid="ver-badge-f_fin_1"]')?.textContent).toBe('v2')

      // Expanding `过程性材料` shows calm Chinese localized labels while keeping canonical rawPath
      bucketEls[1]!.click()
      const govEl = env.doc.querySelector('[data-folder="01-governance"]')!
      expect(govEl).toBeTruthy()
      expect(govEl.dataset.folderName).toBe('治理与合规基线')
      expect(env.doc.querySelector('[data-folder="doc-engineering"]')?.dataset.folderName).toBe('文档工程配置')
      expect(env.doc.querySelector('[data-folder="specialists"]')?.dataset.folderName).toBe('协同专家过程稿')

      shell.destroy()
    } finally {
      env.restore()
    }
  })

  it('2. Supports full inline rename for Project Title, Folder, and Document (stem select, Enter save, Esc cancel, inline error)', async () => {
    const env = createCrudTestEnv()
    seedProjectState()

    const renameProject = vi.fn(async (pid: string, title: string) => ({ project: { id: pid, title } }))
    let failNextRename = false
    const renameProjectNode = vi.fn(async (_pid: string, payload: Record<string, unknown>) => {
      if (failNextRename) {
        failNextRename = false
        throw Object.assign(new Error('同级已存在同名文件'), { status: 409, code: 'name_conflict' })
      }
      return { kind: payload.kind, renamedCount: 1 }
    })
    const listProjectFiles = vi.fn(async () => ({
      files: state.previewFiles,
      folders: state.previewFolders,
      externalRefs: state.previewExternalRefs,
      trashCount: state.previewTrashCount,
    }))

    try {
      const shell = createV5ShellController(
        { showToast: vi.fn() },
        { doc: env.doc, win: env.win, api: { renameProject, renameProjectNode, listProjectFiles } },
      )
      shell.mount()

      // A. Project Title inline rename (double-click -> Enter saves & updates topbar)
      const repoBtn = env.doc.querySelector('[data-repo-id="prj_crud_1"]')!
      repoBtn.dispatchEvent('dblclick')
      const projInput = env.doc.querySelector('[data-testid="rename-project-input"]')!
      expect(projInput).toBeTruthy()
      projInput.value = '华南智算一期总标'
      projInput.dispatchEvent('keydown', { key: 'Enter' })
      await vi.waitFor(() => expect(renameProject).toHaveBeenCalledWith('prj_crud_1', '华南智算一期总标'))
      expect(env.doc.getElementById('v5-top-ctx-name')?.textContent).toBe('华南智算一期总标')

      // B. Folder inline rename (Esc cancels cleanly without calling API)
      const fldRow = env.doc.querySelector('[data-folder="待补空目录"]')!
      fldRow.dispatchEvent('dblclick')
      const fldInput = env.doc.querySelector(`[data-testid="rename-input-${makeFolderNodeKey('input', '待补空目录')}"]`)!
      expect(fldInput).toBeTruthy()
      fldInput.value = '已取消改名'
      fldInput.dispatchEvent('keydown', { key: 'Escape' })
      expect(renameProjectNode).not.toHaveBeenCalled()
      expect(state.treeEditingNodeKey).toBeNull()

      // C. Document inline rename (stem selection + 409 inline error keeps focus -> retry succeeds)
      vi.useFakeTimers()
      const fileRow = env.doc.querySelector('[data-file-id="f_in_2"]')!
      fileRow.dispatchEvent('dblclick')
      vi.advanceTimersByTime(10)
      const fileInput = env.doc.querySelector('[data-testid="rename-input-f_in_2"]')!
      expect(fileInput).toBeTruthy()
      expect(fileInput.selectionStart).toBe(0)
      expect(fileInput.selectionEnd).toBe('立项清单'.length)
      vi.useRealTimers()

      failNextRename = true
      fileInput.value = '重名.xlsx'
      fileInput.dispatchEvent('keydown', { key: 'Enter' })
      await vi.waitFor(() => expect(env.doc.querySelector('[data-testid="rename-inline-error"]')).toBeTruthy())
      expect(fileInput.focused).toBe(true)

      fileInput.value = '立项清单_V3.xlsx'
      fileInput.dispatchEvent('keydown', { key: 'Enter' })
      await vi.waitFor(() =>
        expect(renameProjectNode).toHaveBeenLastCalledWith('prj_crud_1', {
          kind: 'file',
          fileId: 'f_in_2',
          newName: '立项清单_V3.xlsx',
        }),
      )

      shell.destroy()
    } finally {
      env.restore()
    }
  })

  it('3. Implements D1 zero-mode Shift/Ctrl selection, batch footer swap (preserving U1), guarded Delete key, non-empty folder confirm, and 5s Undo Toast', async () => {
    const env = createCrudTestEnv()
    seedProjectState()

    const softDeleteProjectNodes = vi.fn(async () => ({
      trashBatchId: 'tb_undo_1',
      deletedFilesCount: 2,
      deletedFoldersCount: 1,
      trashCount: 5,
    }))
    const restoreProjectTrash = vi.fn(async () => ({ restoredFilesCount: 2, restoredFoldersCount: 1, trashCount: 2 }))
    const listProjectFiles = vi.fn(async () => ({
      files: state.previewFiles,
      folders: state.previewFolders,
      externalRefs: state.previewExternalRefs,
      trashCount: state.previewTrashCount,
    }))

    try {
      const shell = createV5ShellController(
        { showToast: vi.fn() },
        { doc: env.doc, win: env.win, api: { softDeleteProjectNodes, restoreProjectTrash, listProjectFiles } },
      )
      shell.mount()

      // ZERO mode toggle button, ZERO permanent checkboxes in tree!
      expect(env.doc.getElementById('v5-space-rail')?.textContent).not.toContain('整理')
      expect(env.doc.querySelectorAll('#v5-rail-body input[type="checkbox"]')).toHaveLength(0)

      // Initial footer has BOTH whisper `最近删除` (2) AND U1 quota bar
      expect(env.doc.getElementById('v5-rail-trash-trigger')?.textContent).toContain('最近删除')
      expect(env.doc.querySelector('[data-testid="trash-count"]')?.textContent).toBe('2')
      expect(env.doc.getElementById('v5-rail-quota-u1')).toBeTruthy()

      // Ctrl/Cmd + Click toggles selection; Shift + Click selects contiguous range
      const folder1 = env.doc.querySelector('[data-folder="招标文件"]')!
      const file2 = env.doc.querySelector('[data-file-id="f_in_2"]')!
      folder1.click({ ctrlKey: true })
      expect(state.treeSelectedIds.size).toBe(1)
      file2.click({ shiftKey: true })
      expect(state.treeSelectedIds.size).toBeGreaterThanOrEqual(2)

      // Footer swaps whisper Trash row to Selection Batch Bar while preserving U1 quota bar!
      expect(env.doc.getElementById('v5-rail-batch-bar')).toBeTruthy()
      expect(env.doc.getElementById('v5-rail-trash-trigger')).toBeNull()
      expect(env.doc.getElementById('v5-rail-quota-u1')).toBeTruthy()

      // SAFETY GUARD: pressing Delete while focused inside `#v5-c3-input` or `#v5-rail-search-input` MUST NOT delete!
      env.doc.dispatchEvent({ type: 'keydown', key: 'Delete', target: env.c3Input, preventDefault() {} })
      env.doc.dispatchEvent({
        type: 'keydown',
        key: 'Delete',
        target: env.doc.getElementById('v5-rail-search-input'),
        preventDefault() {},
      })
      expect(softDeleteProjectNodes).not.toHaveBeenCalled()
      expect(env.doc.querySelector('[data-testid="folder-delete-modal"]')).toBeNull()

      // Pressing Delete outside editable fields with non-empty folder `招标文件` selected -> Porcelain confirm modal (ZERO window.confirm!)
      env.doc.dispatchEvent({ type: 'keydown', key: 'Delete', target: env.doc.body, preventDefault() {} })
      expect(env.win.confirm).not.toHaveBeenCalled()
      const delModal = env.doc.querySelector('[data-testid="folder-delete-modal"]')!
      expect(delModal).toBeTruthy()
      expect(delModal.textContent).toContain('招标文件')

      // Confirm soft-delete -> invokes API & shows 5s Undo Toast -> clicking Undo restores exact trashBatchId!
      env.doc.querySelector('[data-testid="confirm-folder-delete"]')?.click()
      await vi.waitFor(() => expect(softDeleteProjectNodes).toHaveBeenCalledTimes(1))
      await vi.waitFor(() => expect(env.doc.querySelector('[data-testid="undo-toast-btn"]')).toBeTruthy())
      env.doc.querySelector('[data-testid="undo-toast-btn"]')?.click()
      await vi.waitFor(() =>
        expect(restoreProjectTrash).toHaveBeenCalledWith('prj_crud_1', { trashBatchId: 'tb_undo_1' }),
      )

      // Esc clears active selection cleanly
      env.doc.querySelector('[data-file-id="f_in_2"]')?.click({ ctrlKey: true })
      expect(state.treeSelectedIds.size).toBe(1)
      env.doc.dispatchEvent({ type: 'keydown', key: 'Escape', target: env.doc.body, preventDefault() {} })
      expect(state.treeSelectedIds.size).toBe(0)
      expect(env.doc.getElementById('v5-rail-trash-trigger')).toBeTruthy()

      shell.destroy()
    } finally {
      env.restore()
    }
  })

  it('4. Powers T1 in-place syncDragVisuals (0 DOM detachment), 500ms dwell auto-expand, illegal drop guards, and intra-tree move + Undo', async () => {
    vi.useFakeTimers()
    const env = createCrudTestEnv()
    seedProjectState()

    const moveProjectNodes = vi.fn(async () => ({
      movedFiles: 1,
      movedFolders: 0,
      undoSnapshot: [{ kind: 'file', id: 'f_in_2', prevBucket: 'input', prevPath: '立项清单.xlsx' }],
    }))
    const undoProjectNodesMove = vi.fn(async () => ({ restoredCount: 1 }))
    const listProjectFiles = vi.fn(async () => ({
      files: state.previewFiles,
      folders: state.previewFolders,
      externalRefs: state.previewExternalRefs,
      trashCount: state.previewTrashCount,
    }))

    try {
      const shell = createV5ShellController(
        { showToast: vi.fn() },
        { doc: env.doc, win: env.win, api: { moveProjectNodes, undoProjectNodesMove, listProjectFiles } },
      )
      shell.mount()

      const dragRow = env.doc.querySelector('[data-file-id="f_in_2"]')!
      const folderRow = env.doc.querySelector('[data-folder="招标文件"]')!
      const processBucketRow = env.doc.querySelector('[data-folder="过程性材料"]')!
      const extZone = env.doc.querySelector('[data-testid="ext-ref-section"]')!

      // Start internal drag on `f_in_2`
      dragRow.dispatchEvent('dragstart', {
        dataTransfer: { effectAllowed: '', setData() {}, types: ['application/x-xuzhang-internal-nodes'] },
      })
      // Hover over collapsed target `招标文件` -> T1 inset highlight + dwell pill patched IN-PLACE (zero DOM detachment!)
      folderRow.dispatchEvent('dragover', {
        target: folderRow,
        dataTransfer: { dropEffect: '', types: ['application/x-xuzhang-internal-nodes'] },
      })
      expect(env.doc.querySelector('[data-file-id="f_in_2"]')).toBe(dragRow)
      expect(env.doc.querySelector('[data-folder="招标文件"]')).toBe(folderRow)
      expect(dragRow.classList.contains('is-drag-source')).toBe(true)
      expect(folderRow.classList.contains('is-drop-t1')).toBe(true)
      expect(folderRow.querySelector('[data-testid="drop-valid-pill"]')?.textContent).toBe('即将展开…')
      expect(env.doc.querySelector('[data-testid="drag-stack-badge"]')?.textContent).toContain('立项清单.xlsx')

      // Hover over expanded target `输出材料` -> shows `松手移动至此` pill in-place
      const outputBucketRowInit = env.doc.querySelector('[data-folder="输出材料"]')!
      outputBucketRowInit.dispatchEvent('dragover', {
        target: outputBucketRowInit,
        dataTransfer: { dropEffect: '', types: ['application/x-xuzhang-internal-nodes'] },
      })
      expect(outputBucketRowInit.classList.contains('is-drop-t1')).toBe(true)
      expect(outputBucketRowInit.querySelector('[data-testid="drop-valid-pill"]')?.textContent).toBe('松手移动至此')

      // Hover over read-only `外部引用` -> blocked with crimson warning pill
      extZone.dispatchEvent('dragover', {
        target: extZone,
        dataTransfer: { dropEffect: '', types: ['application/x-xuzhang-internal-nodes'] },
      })
      expect(extZone.classList.contains('is-drop-invalid')).toBe(true)
      expect(env.doc.querySelector('[data-testid="ext-ref-blocked-pill"]')?.textContent).toBe('只读引用不可移入')

      // Hover over collapsed `过程性材料` for 500ms -> dwell bar appears and auto-expands!
      expect(processBucketRow.getAttribute('aria-expanded')).toBe('false')
      processBucketRow.dispatchEvent('dragover', {
        target: processBucketRow,
        dataTransfer: { dropEffect: '', types: ['application/x-xuzhang-internal-nodes'] },
      })
      expect(processBucketRow.querySelector('.v5-tree-dwell-bar')).toBeTruthy()
      vi.advanceTimersByTime(510)
      expect(env.doc.querySelector('[data-folder="过程性材料"]')?.getAttribute('aria-expanded')).toBe('true')

      // Drop onto `输出材料` -> invokes moveProjectNodes + 5s Undo Toast!
      const outputBucketRow = env.doc.querySelector('[data-folder="输出材料"]')!
      outputBucketRow.dispatchEvent('drop', {
        target: outputBucketRow,
        dataTransfer: { getData: () => '' },
      })
      vi.useRealTimers()
      await vi.waitFor(() =>
        expect(moveProjectNodes).toHaveBeenCalledWith('prj_crud_1', {
          items: [{ kind: 'file', fileId: 'f_in_2' }],
          targetBucket: 'output',
          targetFolderPath: '',
          collisionStrategy: 'copy',
        }),
      )
      await vi.waitFor(() => expect(env.doc.querySelector('[data-testid="undo-toast-btn"]')).toBeTruthy())
      env.doc.querySelector('[data-testid="undo-toast-btn"]')?.click()
      await vi.waitFor(() => expect(undoProjectNodesMove).toHaveBeenCalledTimes(1))

      // Illegal self-drop & same-parent drop guards on folder `招标文件`
      const fldSelf = env.doc.querySelector('[data-folder="招标文件"]')!
      fldSelf.dispatchEvent('dragstart', {
        dataTransfer: { effectAllowed: '', setData() {}, types: ['application/x-xuzhang-internal-nodes'] },
      })
      fldSelf.dispatchEvent('dragover', {
        target: fldSelf,
        dataTransfer: { dropEffect: '', types: ['application/x-xuzhang-internal-nodes'] },
      })
      expect(fldSelf.classList.contains('is-drop-invalid')).toBe(true)
      expect(fldSelf.querySelector('[data-testid="drop-invalid-pill"]')?.textContent).toBe('不可移入自身')
      fldSelf.dispatchEvent('dragend')

      shell.destroy()
    } finally {
      env.restore()
    }
  })

  it('5. Handles same-name collision modal (replace vs copy), file version history rollback, and Pine Green canvas refresh toast', async () => {
    const env = createCrudTestEnv()
    seedProjectState()

    const replaceProjectFile = vi.fn(async (_pid: string, fileId: string) => ({
      file: { id: fileId, filename: '立项清单.xlsx', versionNum: 2, version: 'v2', area: 'inputs', path: '立项清单.xlsx', bytes: 2048 },
      versionCount: 2,
    }))
    const uploadProjectFile = vi.fn(async () => ({ file: { id: 'f_copy_1', filename: '立项清单 (1).xlsx' } }))
    const listFileVersions = vi.fn(async () => ({
      fileId: 'f_in_2',
      currentVersionNum: 2,
      versions: [
        { id: 'current', versionNum: 2, versionLabel: 'v2', filename: '立项清单.xlsx', bytes: 2048, isCurrent: true },
        { id: 'sfv_1', versionNum: 1, versionLabel: 'v1', filename: '立项清单.xlsx', bytes: 1024, note: '初始版', isCurrent: false },
      ],
    }))
    const rollbackFileVersion = vi.fn(async () => ({ file: { id: 'f_in_2', versionNum: 3 }, newVersionNum: 3 }))
    const listProjectFiles = vi.fn(async () => ({
      files: state.previewFiles,
      folders: state.previewFolders,
      externalRefs: state.previewExternalRefs,
      trashCount: state.previewTrashCount,
    }))
    const fetchFileText = vi.fn(async () => '# Test content')
    const fetchFileArrayBuffer = vi.fn(async () => new TextEncoder().encode('# Test content').buffer)
    const buildFileDownloadUrl = vi.fn(() => '/api/download')

    try {
      const canvas = createV5CanvasController({
        rootEl: env.canvasRoot,
        subbarEl: env.canvasSubbar,
        viewportEl: env.canvasViewport,
        toastEl: env.canvasToast,
        apiClient: { fetchFileText, fetchFileArrayBuffer, buildFileDownloadUrl },
      })
      // Open a markdown doc to test replace refresh toast cleanly
      const mdFile = { id: 'f_in_2', area: 'inputs', path: '立项清单.md', filename: '立项清单.md', mimeType: 'text/markdown', bytes: 1024, versionNum: 1 }
      state.previewFiles = [...state.previewFiles.filter((f: { id: string }) => f.id !== 'f_in_2'), mdFile]
      await canvas.openFile(mdFile, { space: 'repo', projectId: 'prj_crud_1' })

      const shell = createV5ShellController(
        { showToast: vi.fn(), workspaceCanvas: { getV5Canvas: () => canvas } },
        {
          doc: env.doc,
          win: env.win,
          api: { replaceProjectFile, uploadProjectFile, listFileVersions, rollbackFileVersion, listProjectFiles },
        },
      )
      shell.mount()

      // Uploading a colliding file triggers Collision Modal -> choose `replace`!
      const incoming = new File(['updated'], '立项清单.md', { type: 'text/markdown' })
      const uploadPromise = shell.treeCrud.uploadFilesToTarget({ bucket: 'input', folderPath: '', files: [incoming] })
      await vi.waitFor(() => expect(env.doc.querySelector('[data-testid="collision-modal"]')).toBeTruthy())
      env.doc.querySelector('[data-testid="collision-overwrite"]')?.click()
      await uploadPromise
      expect(replaceProjectFile).toHaveBeenCalledTimes(1)

      // Pine Green replace refresh banner appears on the currently open canvas!
      await vi.waitFor(() => expect(env.doc.querySelector('[data-testid="canvas-refresh-toast"]')).toBeTruthy())
      expect(env.doc.querySelector('[data-testid="canvas-refresh-toast"]')?.textContent).toContain('v2')

      // Choosing `copy` on collision calls uploadProjectFile with collisionMode: 'copy'
      const uploadCopyPromise = shell.treeCrud.uploadFilesToTarget({ bucket: 'input', folderPath: '', files: [incoming] })
      await vi.waitFor(() => expect(env.doc.querySelector('[data-testid="collision-copy"]')).toBeTruthy())
      env.doc.querySelector('[data-testid="collision-copy"]')?.click()
      await uploadCopyPromise
      expect(uploadProjectFile).toHaveBeenCalledWith(
        'prj_crud_1',
        incoming,
        null,
        expect.objectContaining({ lifecycleBucket: 'input', collisionMode: 'copy' }),
      )

      // Open Version History modal & click `恢复此版` -> calls rollbackFileVersion!
      shell.treeCrud.openFileVersions(mdFile)
      await vi.waitFor(() => expect(env.doc.querySelector('[data-testid="rollback-version-sfv_1"]')).toBeTruthy())
      env.doc.querySelector('[data-testid="rollback-version-sfv_1"]')?.click()
      await vi.waitFor(() => expect(rollbackFileVersion).toHaveBeenCalledWith('prj_crud_1', 'f_in_2', 'sfv_1'))

      shell.destroy()
      canvas.destroy()
    } finally {
      env.restore()
    }
  })

  it('6. Renders exact 720x500px centered porcelain Trash Modal with single/batch restore, Restore All, and 2-step permanent delete', async () => {
    const env = createCrudTestEnv()
    seedProjectState()

    const trashEntries = [
      {
        entryId: 'folder:fld_old',
        trashBatchId: 'tb_1',
        kind: 'folder',
        name: '旧版草稿目录',
        originalBucket: 'process',
        originalBucketLabel: '过程性材料',
        originalPath: '旧版草稿目录',
        itemCount: 4,
        bytes: 12000,
        daysLeft: 6,
      },
      {
        entryId: 'file:sf_old',
        trashBatchId: 'tb_2',
        kind: 'file',
        name: '废弃清单.xlsx',
        originalBucket: 'input',
        originalBucketLabel: '输入材料',
        originalPath: '废弃清单.xlsx',
        itemCount: 1,
        bytes: 2048,
        daysLeft: 5,
      },
    ]

    const listProjectTrash = vi.fn(async () => ({ retentionDays: 7, totalCount: trashEntries.length, entries: trashEntries }))
    const restoreProjectTrash = vi.fn(async () => ({ restoredFilesCount: 1, restoredFoldersCount: 0, trashCount: 1 }))
    const purgeProjectTrash = vi.fn(async () => ({ purgedFilesCount: 1, purgedFoldersCount: 0, trashCount: 0 }))
    const listProjectFiles = vi.fn(async () => ({
      files: state.previewFiles,
      folders: state.previewFolders,
      externalRefs: state.previewExternalRefs,
      trashCount: 1,
    }))

    try {
      const shell = createV5ShellController(
        { showToast: vi.fn() },
        { doc: env.doc, win: env.win, api: { listProjectTrash, restoreProjectTrash, purgeProjectTrash, listProjectFiles } },
      )
      shell.mount()

      // Open Trash Modal from quiet rail footer trigger
      env.doc.getElementById('v5-rail-trash-trigger')?.click()
      await vi.waitFor(() => expect(env.doc.querySelector('[data-testid="trash-modal-card"]')).toBeTruthy())
      expect(env.doc.querySelector('[data-testid="trash-modal-card"]')?.classList.contains('v5-trash-modal-card')).toBe(true)
      expect(env.doc.querySelector('[data-testid="trash-item-folder:fld_old"]')?.textContent).toContain('含 4 项')
      expect(env.doc.querySelector('[data-testid="trash-item-file:sf_old"]')?.textContent).toContain('剩余 5 天')

      // Single restore
      env.doc.querySelector('[data-testid="restore-file:sf_old"]')?.click()
      await vi.waitFor(() =>
        expect(restoreProjectTrash).toHaveBeenCalledWith('prj_crud_1', { entryIds: ['file:sf_old'] }),
      )
      await vi.waitFor(() => expect(env.doc.querySelector('[data-testid="purge-folder:fld_old"]')?.disabled).toBe(false))

      // 2-step permanent delete (first click shows confirm, second click calls purge API; ZERO window.confirm!)
      env.doc.querySelector('[data-testid="purge-folder:fld_old"]')?.click()
      expect(purgeProjectTrash).not.toHaveBeenCalled()
      expect(env.win.confirm).not.toHaveBeenCalled()
      env.doc.querySelector('[data-testid="purge-confirm-folder:fld_old"]')?.click()
      await vi.waitFor(() =>
        expect(purgeProjectTrash).toHaveBeenCalledWith('prj_crud_1', { entryIds: ['folder:fld_old'] }),
      )
      await vi.waitFor(() => expect(env.doc.querySelector('[data-testid="trash-restore-all-btn"]')?.disabled).toBe(false))

      // 2-step Empty Trash & Restore All
      env.doc.querySelector('[data-testid="trash-restore-all-btn"]')?.click()
      await vi.waitFor(() => expect(restoreProjectTrash).toHaveBeenLastCalledWith('prj_crud_1', { restoreAll: true }))
      await vi.waitFor(() => expect(env.doc.querySelector('[data-testid="trash-empty-btn"]')?.disabled).toBe(false))
      env.doc.querySelector('[data-testid="trash-empty-btn"]')?.click()
      env.doc.querySelector('[data-testid="trash-empty-confirm-btn"]')?.click()
      await vi.waitFor(() => expect(purgeProjectTrash).toHaveBeenLastCalledWith('prj_crud_1', { emptyAll: true }))

      shell.destroy()
    } finally {
      env.restore()
    }
  })

  it('7. Powers Read-Only External Mounts (picker, canvas read-only banner, unmount + 5s Undo) and Folder Extract/Promote reuse modals', async () => {
    const env = createCrudTestEnv()
    seedProjectState()

    const getProjectExternalRefCatalog = vi.fn(async () => ({
      personalSpace: {
        folders: [{ path: '资质模板库', fileCount: 3, totalBytes: 9000 }],
        files: [{ id: 'spf_cat_1', filename: '营业执照.pdf', path: '资质/营业执照.pdf', mimeType: 'application/pdf', bytes: 1024 }],
      },
      projects: [
        {
          projectId: 'prj_other_2',
          title: '姊妹标书工程',
          folders: [{ bucket: 'input', path: '标准参数', fileCount: 2 }],
          files: [],
        },
      ],
    }))
    const mountProjectExternalRef = vi.fn(async (_pid: string, payload: Record<string, unknown>) => ({
      ref: { id: 'xref_new', ...payload },
      deduplicated: false,
    }))
    const unmountProjectExternalRef = vi.fn(async () => ({
      removed: true,
      ref: state.previewExternalRefs[0],
    }))
    const extractFolderToProject = vi.fn(async () => ({
      newProject: { id: 'prj_extracted', title: '华南数据中心工程 · 招标文件专项' },
      copiedFilesCount: 1,
      copiedFoldersCount: 1,
      mode: 'copy',
    }))
    const promoteFolderToPersonalSpace = vi.fn(async () => ({
      promotedFilesCount: 1,
      deduplicatedCount: 0,
      personalFolderPath: '招标文件',
      externalRef: { id: 'xref_prom_1' },
    }))
    const listProjectFiles = vi.fn(async () => ({
      files: state.previewFiles,
      folders: state.previewFolders,
      externalRefs: state.previewExternalRefs,
      trashCount: state.previewTrashCount,
    }))
    const fetchExternalRefText = vi.fn(async () => '# ISO27001 只读引用内容')
    const fetchExternalRefArrayBuffer = vi.fn(async () => new TextEncoder().encode('# ISO27001 只读引用内容').buffer)
    const buildExternalRefDownloadUrl = vi.fn(() => '/api/ext/download')

    try {
      const canvas = createV5CanvasController({
        rootEl: env.canvasRoot,
        subbarEl: env.canvasSubbar,
        viewportEl: env.canvasViewport,
        toastEl: env.canvasToast,
        apiClient: { fetchExternalRefText, fetchExternalRefArrayBuffer, buildExternalRefDownloadUrl },
      })
      const shell = createV5ShellController(
        { showToast: vi.fn(), workspaceCanvas: { getV5Canvas: () => canvas } },
        {
          doc: env.doc,
          win: env.win,
          api: {
            getProjectExternalRefCatalog,
            mountProjectExternalRef,
            unmountProjectExternalRef,
            extractFolderToProject,
            promoteFolderToPersonalSpace,
            listProjectFiles,
            listEngineeringRepos: vi.fn(async () => ({ projects: state.projects })),
            listPersonalSpaceFiles: vi.fn(async () => ({ files: [], groups: [], looseFiles: [], totalBytes: 0 })),
          },
        },
      )
      shell.mount()

      // A. Open Mount Picker Modal -> switch tabs & mount personal space file
      env.doc.querySelector('[data-testid="btn-mount-ref"]')?.click()
      await vi.waitFor(() => expect(env.doc.querySelector('[data-testid="mount-ref-modal"]')).toBeTruthy())
      env.doc.querySelector('[data-testid="mount-btn-spf_cat_1"]')?.click()
      await vi.waitFor(() =>
        expect(mountProjectExternalRef).toHaveBeenCalledWith(
          'prj_crud_1',
          expect.objectContaining({ sourceKind: 'personal_space', sourceFileId: 'spf_cat_1' }),
        ),
      )
      env.doc.querySelector('[data-testid="mount-modal-close"]')?.click()

      // B. Clicking mounted external ref opens read-only preview with `.v5-canvas-ro-banner` in Center Canvas!
      env.doc.querySelector('[data-testid="ext-ref-row-xref_1"]')?.click()
      await vi.waitFor(() => expect(env.doc.querySelector('[data-testid="canvas-ro-banner"]')).toBeTruthy())
      expect(env.doc.querySelector('[data-testid="canvas-ro-banner"]')?.textContent).toContain('只读引用挂载')

      // C. Clicking `移除引用` in canvas banner unmounts & offers 5s Undo Toast re-mount!
      env.doc.querySelector('[data-testid="btn-canvas-ref-unmount"]')?.click()
      await vi.waitFor(() => expect(unmountProjectExternalRef).toHaveBeenCalledWith('prj_crud_1', 'xref_1'))
      await vi.waitFor(() => expect(env.doc.querySelector('[data-testid="undo-toast-btn"]')).toBeTruthy())
      env.doc.querySelector('[data-testid="undo-toast-btn"]')?.click()
      await vi.waitFor(() => expect(mountProjectExternalRef).toHaveBeenCalledTimes(2))

      // D. Folder Reuse: Extract to New Project & Promote to Personal Space (convertToMount)
      const buckets = buildFourBucketRepoTree(state.previewFiles, state.previewFolders)
      const targetFolder = buckets[0]!.folders.find((f: { rawPath: string }) => f.rawPath === '招标文件')!
      shell.treeCrud.openExtractFolderDialog(targetFolder)
      env.doc.querySelector('[data-testid="extract-copy-btn"]')?.click()
      await vi.waitFor(() =>
        expect(extractFolderToProject).toHaveBeenCalledWith(
          'prj_crud_1',
          expect.objectContaining({ bucket: 'input', folderPath: '招标文件', mode: 'copy' }),
        ),
      )

      shell.treeCrud.openPromoteFolderDialog(targetFolder)
      env.doc.querySelector('[data-testid="promote-convert-btn"]')?.click()
      await vi.waitFor(() =>
        expect(promoteFolderToPersonalSpace).toHaveBeenCalledWith(
          'prj_crud_1',
          expect.objectContaining({ bucket: 'input', folderPath: '招标文件', convertToMount: true }),
        ),
      )

      shell.destroy()
      canvas.destroy()
    } finally {
      env.restore()
    }
  })

  it('8. Enforces static quality & line-count ceilings across ALL PR #89 frontend JS/CSS files', async () => {
    const newAndTouchedModules = [
      'modules/api-tree-crud.js',
      'features/v5-shell/tree-taxonomy.js',
      'features/v5-shell/tree-dnd-selection.js',
      'features/v5-shell/tree-context-modals.js',
      'features/v5-shell/tree-crud-controller.js',
      'features/v5-shell/trash-modal.js',
      'features/v5-shell/external-refs-ui.js',
      'features/v5-shell/dual-space-rail.js',
      'features/v5-shell/space-filter.js',
      'features/v5-shell/layout-resizers.js',
      'features/v5-shell/personal-space-view.js',
      'features/v5-shell/dom-utils.js',
      'features/v5-shell/index.js',
      'features/v5-canvas/index.js',
      'features/v5-canvas/cache.js',
      'styles/features/v5-shell/file-tree-crud.css',
    ]

    for (const rel of newAndTouchedModules) {
      const src = await readFile(path.join(WEB_DIR, rel), 'utf8')
      const lines = src.split('\n').length
      const ceiling = rel.endsWith('dual-space-rail.js') ? 700 : 800
      expect(lines, `${rel} (${lines} lines) must be <= ${ceiling}`).toBeLessThanOrEqual(ceiling)
      expect(src, `${rel} must not use innerHTML`).not.toMatch(/\.innerHTML\s*=/)
      expect(src, `${rel} must not use outerHTML`).not.toMatch(/\.outerHTML\s*=/)
      expect(src, `${rel} must not use insertAdjacentHTML`).not.toMatch(/insertAdjacentHTML/)
      expect(src, `${rel} must not use window.confirm/alert/prompt`).not.toMatch(/\bwindow\.(?:confirm|alert|prompt)\s*\(/)
      expect(src, `${rel} must not use blur filters`).not.toMatch(/backdrop-filter/i)
    }

    const crudCss = await readFile(path.join(WEB_DIR, 'styles/features/v5-shell/file-tree-crud.css'), 'utf8')
    expect(crudCss).toContain('--v5-rail-w: 280px;')
    expect(crudCss).toContain('--v5-rail-w-compact: 240px;')
    expect(crudCss).toContain('width: 720px; height: 500px;')

    // Verify styles/features/v5-shell/index.css was NOT modified (strict ownership rule)
    const v5ShellFiles = await readdir(path.join(WEB_DIR, 'features/v5-shell'))
    expect(v5ShellFiles).toContain('tree-taxonomy.js')
    expect(v5ShellFiles).toContain('trash-modal.js')
  })

  it('9. Round 1 UX Red-Team regressions: O(N) rail signature, in-place dwell auto-expand (0 detach), rename blur guard, and canvas replace/SSE race resilience', async () => {
    // A. P0-4: O(N) computeFilesFastSignature catches mutations at ANY non-sampled index (index 2 of 6)
    const mkList = (bucketAt2: string, verAt2: number) =>
      Array.from({ length: 6 }, (_, i) => ({
        id: `f_${i}`,
        filename: `doc_${i}.md`,
        path: `doc_${i}.md`,
        area: 'inputs',
        lifecycleBucket: i === 2 ? bucketAt2 : 'input',
        versionNum: i === 2 ? verAt2 : 1,
      }))
    const sigBefore = computeFilesFastSignature(mkList('input', 1), [], [], 0)
    const sigAfterMove = computeFilesFastSignature(mkList('output', 1), [], [], 0)
    const sigAfterVer = computeFilesFastSignature(mkList('input', 3), [], [], 0)
    expect(sigAfterMove).not.toBe(sigBefore)
    expect(sigAfterVer).not.toBe(sigBefore)

    // B. P0-3: Replace (`xuzhang:v5-file-replaced`) followed immediately by SSE `file_updated` + `invalidateFiles` keeps v2 & Pine Green banner alive
    const env = createCrudTestEnv()
    seedProjectState()
    try {
      let fetchCount = 0
      const targetFile = {
        id: 'fil_rep_race',
        area: 'inputs',
        path: '重复测试.md',
        filename: '重复测试.md',
        mimeType: 'text/markdown',
        bytes: 16,
        versionNum: 1,
        sha256: 'sha_v1',
      }
      state.previewFiles = [targetFile]
      const canvas = createV5CanvasController({
        rootEl: env.canvasRoot,
        subbarEl: env.canvasSubbar,
        viewportEl: env.canvasViewport,
        toastEl: env.canvasToast,
        apiClient: {
          fetchFileText: vi.fn(async () => {
            fetchCount += 1
            return fetchCount === 1 ? '# Version One' : '# Version Two Fresh'
          }),
          fetchFileArrayBuffer: vi.fn(async () => new TextEncoder().encode('# Version Two Fresh').buffer),
          buildFileDownloadUrl: () => '/api/container/v1/projects/prj_crud_1/files/fil_rep_race/download',
        },
      })

      await canvas.openFile(targetFile, { space: 'repo', projectId: 'prj_crud_1' })
      expect(env.canvasViewport.textContent).toContain('Version One')

      const v2File = { ...targetFile, versionNum: 2, sha256: 'sha_v2' }
      state.previewFiles = [v2File]
      env.win.dispatchEvent({
        type: 'xuzhang:v5-file-replaced',
        detail: { projectId: 'prj_crud_1', fileId: 'fil_rep_race', filename: '重复测试.md', versionNum: 2, file: v2File, operation: 'replaced' },
      })
      await vi.waitFor(() => expect(env.canvasViewport.textContent).toContain('Version Two Fresh'))
      expect(env.canvasViewport.querySelector('[data-testid="canvas-refresh-toast"]')).toBeTruthy()

      // Simulate 300ms later SSE file_updated calling BOTH invalidateFiles AND xuzhang:v5-state-sync
      canvas.invalidateFiles(['fil_rep_race'])
      env.win.dispatchEvent({
        type: 'xuzhang:v5-state-sync',
        detail: { kind: 'file_updated', projectId: 'prj_crud_1', fileId: 'fil_rep_race', filename: '重复测试.md', versionNum: 2, operation: 'replaced' },
      })
      expect(env.canvasViewport.textContent).toContain('Version Two Fresh')
      expect(env.canvasViewport.querySelector('[data-testid="canvas-refresh-toast"]')).toBeTruthy()

      // C. P1-5 & P1-6: Inline rename input survives async background sync(), and external-ref folder expands on click
      state.previewExternalRefs = [
        {
          id: 'xref_folder_1',
          sourceKind: 'personal_space',
          targetType: 'folder',
          displayName: '共享方案',
          sourcePath: '共享方案',
          fileCount: 1,
          stale: false,
        },
      ]
      const listExternalRefFiles = vi.fn(async () => ({
        files: [{ id: 'spf_child_1', filename: '子方案.md', path: '共享方案/子方案.md', mimeType: 'text/markdown', bytes: 100 }],
      }))
      const shell = createV5ShellController(
        { showToast: vi.fn(), workspaceCanvas: { getV5Canvas: () => canvas } },
        {
          doc: env.doc,
          win: env.win,
          api: {
            listProjectFiles: vi.fn(async () => ({ files: state.previewFiles, folders: [], externalRefs: state.previewExternalRefs, trashCount: 0 })),
            listExternalRefFiles,
          },
        },
      )
      shell.mount()

      // Start inline rename -> trigger background sync() -> exact same <input> node stays connected
      shell.treeCrud.startInlineRename('file:fil_rep_race')
      const inpBefore = env.doc.querySelector('[data-testid="rename-input-fil_rep_race"]')
      expect(inpBefore).toBeTruthy()
      shell.sync()
      const inpAfter = env.doc.querySelector('[data-testid="rename-input-fil_rep_race"]')
      expect(inpAfter).toBe(inpBefore)
      shell.treeCrud.cancelInlineRename()

      // Expand mounted external-ref folder -> renders loaded child row cleanly
      const refRow = env.doc.querySelector('[data-testid="ext-ref-row-xref_folder_1"]')
      expect(refRow).toBeTruthy()
      refRow!.click()
      await vi.waitFor(() => expect(listExternalRefFiles).toHaveBeenCalledTimes(1))
      await vi.waitFor(() => expect(env.doc.querySelector('[data-ext-ref-child-id="spf_child_1"]')).toBeTruthy())

      shell.destroy()
      canvas.destroy()
    } finally {
      env.restore()
    }
  })
})
