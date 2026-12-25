import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  BID_DELIVERY_RECIPE_V1,
  FINANCE_COPILOT_RECIPE_V1,
  SUPPLY_OPS_RECIPE_V1,
} from '@agentrouter-top/container-protocol'

// @ts-expect-error Untyped browser ESM module tested in Node
import * as api from '../web/modules/api.js'
import {
  clearPreviewProjectUpdated,
  deriveProjectQuotaSummary,
  getChatProjectId,
  getPreviewFiles,
  getPreviewProjectId,
  isPreviewDetachedFromChat,
  markPreviewProjectUpdated,
  state,
  syncChatAndPreviewProject,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/state.js'
import {
  createWorkspaceCanvasController,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/workspace-canvas.js'
import {
  buildMasterDocDisplayModel,
  buildPreviewContextPayload,
  extractProjectLimitInfo,
  isActiveProjectLimitError,
  mountLinkedMasterDocView,
  renderProjectPreviewStrip,
  resolveMasterDocModuleForHeading,
  selectPreviewProjects,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/kit/preview-switcher-kit.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createCommerceKit } from '../web/kit/commerce-kit.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createProjectSession } from '../web/views/project-session.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createWorkroomView } from '../web/views/workroom-view.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { buildQuotedMessageBody, createComposerUi } from '../web/views/composer-ui.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createComposerController } from '../web/views/composer-controller.js'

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
  value = ''
  placeholder = ''
  href = ''
  download = ''
  target = ''
  rel = ''
  title = ''
  disabled = false
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, unknown> = { setProperty() {} }
  childNodes: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  classList = new MiniClassList()
  private listeners = new Map<string, Array<(e: unknown) => void>>()
  private _text = ''

  constructor(tagName = 'DIV') {
    this.tagName = tagName.toUpperCase()
  }
  get isConnected() {
    return true
  }
  get offsetWidth() {
    return 120
  }
  get scrollWidth() {
    return 120
  }
  get clientWidth() {
    return 120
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
    node.parentNode = this
    this.childNodes.push(node)
    return node
  }
  insertBefore<T extends MiniElement | MiniTextNode>(node: T, ref: MiniElement | MiniTextNode | null): T {
    node.parentNode = this
    const idx = ref ? this.childNodes.indexOf(ref) : -1
    if (idx >= 0) this.childNodes.splice(idx, 0, node)
    else this.childNodes.push(node)
    return node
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
  remove() {
    if (!this.parentNode) return
    const idx = this.parentNode.childNodes.indexOf(this)
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1)
    this.parentNode = null
  }
  focus() {}
  scrollIntoView() {}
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
  dispatchEvent(evtOrType: string | { type: string }, payload: Record<string, unknown> = {}) {
    const type = typeof evtOrType === 'string' ? evtOrType : evtOrType.type
    const evt =
      typeof evtOrType === 'string'
        ? { preventDefault() {}, stopPropagation() {}, target: this, ...payload }
        : evtOrType
    for (const fn of this.listeners.get(type) ?? []) {
      fn(evt)
    }
    return true
  }
  click() {
    if (this.disabled) return
    this.dispatchEvent('click')
  }
  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = []
    const attrMatch = selector.match(/^\[([^=\]]+)="([^"]*)"\]$/)
    const isId = selector.startsWith('#')
    const isClass = selector.startsWith('.')
    const token = isId || isClass ? selector.slice(1) : selector
    const walk = (node: MiniElement) => {
      for (const child of node.childNodes) {
        if (child instanceof MiniElement) {
          let matched = false
          if (attrMatch) {
            const attrName = attrMatch[1]!
            const attrVal = attrMatch[2]!
            if (attrName.startsWith('data-')) {
              const camel = attrName.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
              matched = child.dataset[camel] === attrVal || child.getAttribute(attrName) === attrVal
            } else {
              matched = child.getAttribute(attrName) === attrVal
            }
          } else if (isId) {
            matched = child.id === token
          } else if (isClass) {
            matched = child.classList.contains(token)
          } else {
            matched = child.tagName.toLowerCase() === token
          }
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

function installMiniEnv() {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevFetch = globalThis.fetch
  const body = new MiniElement('body')
  const doc = {
    body,
    createElement: (tag: string) => new MiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (txt: string) => new MiniTextNode(txt),
    createDocumentFragment: () => new MiniElement('fragment'),
    getElementById: (id: string) => body.querySelector(`#${id}`),
    querySelector: (sel: string) => body.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  const win = {
    innerWidth: 1440,
    location: { href: 'http://localhost/', pathname: '/', search: '', hash: '' },
    history: { replaceState: () => {} },
    dispatchEvent: () => true,
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  ;(globalThis as unknown as { document: unknown }).document = doc
  ;(globalThis as unknown as { window: unknown }).window = win

  return {
    body,
    restore() {
      ;(globalThis as unknown as { document: unknown }).document = prevDoc
      ;(globalThis as unknown as { window: unknown }).window = prevWin
      ;(globalThis as unknown as { fetch: unknown }).fetch = prevFetch
    },
  }
}

function resetClientState() {
  syncChatAndPreviewProject({ project: null, files: [], annotations: [], masterDoc: null })
  state.definition = BID_DELIVERY_RECIPE_V1
  state.me = { authenticated: true, isGuest: false, subject: 'usr_pilot', aiAccess: { allowed: true } }
  state.projects = []
  state.projectQuota = null
  state.previewShowArchived = false
  state.previewUpdatedProjectIds = {}
  state.previewLimitError = null
  state.events = []
  state.lastSeq = 0
  state.closeSse = null
  state.activeQuote = null
  state.composerPendingFiles = []
  state.stagedFilesByProject = {}
  state.dismissedStagedAnnotationIdsByProject = {}
  state.failedMessages = []
  state.viewMode = 'workroom'
  state.layer = 'workroom'
}

function makeJsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  const hdrs = new Map<string, string>([['content-type', 'application/json']])
  for (const [k, v] of Object.entries(headers)) hdrs.set(k.toLowerCase(), v)
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k: string) => hdrs.get(k.toLowerCase()) ?? null },
    json: async () => body,
    text: async () => JSON.stringify(body),
  }
}

describe('Stream 3: Multi-Project Preview Switcher, Linked Master Doc & Quota/Archive UX', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    resetClientState()
  })

  it('switches preview tabs to update previewProjectId + Canvas + Space Drawer WITHOUT touching chatProjectId, timeline, SSE, or composer draft', async () => {
    const env = installMiniEnv()
    resetClientState()
    try {
      const appEl = new MiniElement('div')
      appEl.id = 'app'
      const splitEl = new MiniElement('div')
      splitEl.id = 'workspace-split'
      const resizerEl = new MiniElement('div')
      resizerEl.id = 'workspace-resizer'
      const paneEl = new MiniElement('aside')
      paneEl.id = 'workspace-canvas-pane'
      const tabsEl = new MiniElement('div')
      tabsEl.id = 'canvas-project-tabs'
      const stageEl = new MiniElement('div')
      stageEl.id = 'workspace-canvas-stage'
      paneEl.append(tabsEl, stageEl)

      const timelineEl = new MiniElement('div')
      timelineEl.id = 'timeline'
      const initialMsgNode = new MiniElement('div')
      initialMsgNode.textContent = 'Chief Agent persistent conversation bubble #1'
      timelineEl.appendChild(initialMsgNode)

      const chatInput = new MiniElement('textarea')
      chatInput.id = 'chat-input'
      chatInput.value = '这是我还没发出去的草稿内容'

      const quoteBar = new MiniElement('div')
      quoteBar.id = 'composer-quote-bar'

      env.body.append(appEl, splitEl, resizerEl, paneEl, timelineEl, chatInput, quoteBar)

      const projA = { id: 'prj_alpha', title: '工程 Alpha 主对话', status: 'in_progress', archivedAt: null }
      const projB = { id: 'prj_beta', title: '工程 Beta 方案交付', status: 'delivered', archivedAt: null }
      state.projects = [projA, projB]
      state.projectQuota = { activeCount: 2, archivedCount: 0, maxActiveProjects: 3, exempt: false }
      syncChatAndPreviewProject({
        project: projA,
        files: [{ id: 'f_a1', area: 'deliverables', filename: 'alpha.md', mimeType: 'text/markdown', bytes: 120 }],
        annotations: [],
        masterDoc: null,
      })
      const existingEvents = [
        { seq: 1, actor: { role: 'customer', id: 'u1', name: '我' }, payload: { kind: 'text', body: '启动主对话' } },
      ]
      state.events = existingEvents
      state.lastSeq = 1
      const closeSseSpy = vi.fn()
      state.closeSse = closeSseSpy

      // Mark Beta as having fresh background outputs -> update dot should render and clear after switch
      markPreviewProjectUpdated('prj_beta')
      expect(state.previewUpdatedProjectIds.prj_beta).toBeTruthy()

      const masterDocB = {
        available: true,
        manifestPath: 'deliverables/document.yaml',
        docId: 'doc_beta_v1',
        title: '工程 Beta 总方案',
        version: 'v1.2',
        markdown: '# 1. 总体架构\n\n采用分层解耦设计。\n\n# 2. 实施保障\n\n提供全周期运维支持。',
        sourceMap: [
          { moduleId: 'mod_arch', path: 'sections/01-arch.md', title: '1. 总体架构', startLine: 1, endLine: 3, factsUsed: ['sla_target'] },
          { moduleId: 'mod_ops', path: 'sections/02-ops.md', title: '2. 实施保障', startLine: 5, endLine: 7, factsUsed: [] },
        ],
        factsCount: 1,
        unresolvedRefs: [],
      }

      const fetchMock = vi.fn(async (url: string) => {
        if (url === '/api/container/v1/projects/prj_beta') {
          return makeJsonResponse(200, {
            project: projB,
            files: [
              { id: 'f_b1', area: 'deliverables', filename: '01-arch.md', path: 'sections/01-arch.md', mimeType: 'text/markdown', bytes: 256 },
            ],
            events: [{ seq: 99, actor: { role: 'agent' }, payload: { kind: 'text', body: 'Beta 内部事件' } }],
            annotations: [],
          })
        }
        if (url === '/api/container/v1/projects/prj_beta/master-doc') {
          return makeJsonResponse(200, masterDocB)
        }
        return makeJsonResponse(404, { error: { code: 'not_found', message: 'Not found' } })
      })
      ;(globalThis as unknown as { fetch: unknown }).fetch = fetchMock

      const drawerRenders: Array<{ projectId: string | null; fileIds: string[] }> = []
      const ctx: Record<string, unknown> = {
        commerceKit: createCommerceKit({ initialState: { definition: BID_DELIVERY_RECIPE_V1 } }),
        showToast: vi.fn(),
        showBanner: vi.fn(),
        closeAllDrawers: vi.fn(),
        updateOpenCanvasButton: vi.fn(),
        updateSpaceTriggerBadges: vi.fn(),
        renderCurrentStudioDrawer: vi.fn(() => {
          drawerRenders.push({
            projectId: getPreviewProjectId(),
            fileIds: getPreviewFiles().map((f: { id: string }) => f.id),
          })
        }),
        renderTimeline: vi.fn(),
        renderWorkroomChrome: vi.fn(),
        refreshAccountAndProjectDrawers: vi.fn(),
        refreshProjectsOnly: vi.fn(),
        refreshCreditsAndSync: vi.fn(),
        renderComposerAttachments: vi.fn(),
        renderComposerStagedBar: vi.fn(),
        refreshFrontdeskIndicator: vi.fn(),
        clearComposerQuote: vi.fn(),
        cancelInlineProjectRename: vi.fn(),
        enterWorkroomLayer: vi.fn(),
        setViewMode: vi.fn(),
        syncBrowserUrl: vi.fn(),
        renderOperatorControlBar: vi.fn(),
        renderConciergeManualBanner: vi.fn(),
        renderQuotaSurfaces: vi.fn(),
        updateComposerLockAndDisabled: vi.fn(),
        ensureGuestAuthenticated: vi.fn(),
        openCreditsModal: vi.fn(),
        seenTimelineEventKeys: new Set(),
      }
      const composerUi = createComposerUi(ctx)
      Object.assign(ctx, composerUi)
      ctx.workspaceCanvas = createWorkspaceCanvasController({
        appEl,
        splitEl,
        resizerEl,
        paneEl,
        fetchMasterDoc: (pid: string) => api.getProjectMasterDoc(pid),
        compileMasterDoc: (pid: string, opts: unknown) => api.compileProjectMasterDoc(pid, opts as never),
        onQuoteToChat: (q: unknown) => (ctx.setComposerQuote as (arg: unknown) => void)(q),
        onShowToast: ctx.showToast,
      })
      const workroomView = createWorkroomView(ctx)
      const session = createProjectSession(ctx)
      Object.assign(ctx, workroomView, session)

      // Initial render of preview strip before switching
      ;(ctx.renderCanvasProjectTabs as () => void)()
      const betaTabBefore = tabsEl.querySelector('[data-project-id="prj_beta"]')
      expect(betaTabBefore).toBeTruthy()
      expect(betaTabBefore?.classList.contains('has-update')).toBe(true)
      expect(tabsEl.querySelector('#preview-quota-pill')?.textContent).toBe('活跃工程 2/3')

      // Click Beta tab to switch preview ONLY
      await (ctx.switchPreviewProject as (id: string) => Promise<boolean>)('prj_beta')

      // Preview switched to Beta + Master Doc rendered + Space Drawer updated to Beta
      expect(getPreviewProjectId()).toBe('prj_beta')
      expect(isPreviewDetachedFromChat()).toBe(true)
      expect(state.previewUpdatedProjectIds.prj_beta).toBeUndefined()
      expect(paneEl.querySelector('#master-doc-paper')?.textContent).toContain('工程 Beta 总方案')
      expect(paneEl.querySelector('#btn-compile-master-docx')?.textContent).toContain('编译导出 Word')
      expect(drawerRenders.at(-1)).toEqual({ projectId: 'prj_beta', fileIds: ['f_b1'] })
      expect(tabsEl.querySelector('#preview-detached-strip')?.textContent).toContain('工程 Beta 方案交付')

      // Chief Agent chat thread stayed 100% ROCK-SOLID untouched!
      expect(getChatProjectId()).toBe('prj_alpha')
      expect(state.activeProjectId).toBe('prj_alpha')
      expect(state.events).toBe(existingEvents)
      expect(state.lastSeq).toBe(1)
      expect(closeSseSpy).not.toHaveBeenCalled()
      expect(ctx.renderTimeline).not.toHaveBeenCalled()
      expect(timelineEl.textContent).toContain('Chief Agent persistent conversation bubble #1')
      expect(chatInput.value).toBe('这是我还没发出去的草稿内容')
    } finally {
      env.restore()
    }
  })

  it('auto-tags annotations and "在对话中讨论此章节" messages with { previewProjectId, moduleId, sectionTitle } while keeping chat on chatProjectId', async () => {
    const env = installMiniEnv()
    resetClientState()
    try {
      const appEl = new MiniElement('div')
      const splitEl = new MiniElement('div')
      const resizerEl = new MiniElement('div')
      const paneEl = new MiniElement('aside')
      const stageEl = new MiniElement('div')
      stageEl.id = 'workspace-canvas-stage'
      paneEl.appendChild(stageEl)

      const chatInput = new MiniElement('textarea')
      chatInput.id = 'chat-input'
      const sendBtn = new MiniElement('button')
      sendBtn.id = 'btn-chat-send'
      const quoteBar = new MiniElement('div')
      quoteBar.id = 'composer-quote-bar'
      const stagedBar = new MiniElement('div')
      stagedBar.id = 'composer-staged-bar'
      const retryBar = new MiniElement('div')
      retryBar.id = 'composer-retry-bar'
      const attachStrip = new MiniElement('div')
      attachStrip.id = 'composer-attachments-strip'

      env.body.append(appEl, splitEl, resizerEl, paneEl, chatInput, sendBtn, quoteBar, stagedBar, retryBar, attachStrip)

      // Chat stays on prj_chat; right-hand Canvas previews prj_preview
      state.chatProjectId = 'prj_chat'
      state.chatProject = { id: 'prj_chat', title: '主控对话工程', status: 'in_progress' }
      state.activeProjectId = 'prj_chat'
      state.activeProject = state.chatProject
      state.previewProjectId = 'prj_preview'
      state.previewProject = { id: 'prj_preview', title: '预览工程 B', status: 'delivered' }

      const postedRequests: Array<{ url: string; body: Record<string, unknown> }> = []
      const fetchMock = vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
        if (init?.method === 'POST') {
          postedRequests.push({
            url,
            body: init.body ? (JSON.parse(init.body) as Record<string, unknown>) : {},
          })
        }
        if (url.endsWith('/annotations')) {
          return makeJsonResponse(201, {
            annotation: {
              id: 'ann_1',
              projectId: 'prj_preview',
              targetId: 'f_sec1',
              presetId: 'revise',
              presetLabel: '需修订',
              status: 'open',
              metadata: { previewProjectId: 'prj_preview', moduleId: 'mod_sec_1' },
            },
          })
        }
        if (url.endsWith('/events')) {
          return makeJsonResponse(201, {
            event: { seq: 5, actor: { role: 'customer' }, payload: { kind: 'text', body: 'ok' } },
          })
        }
        return makeJsonResponse(200, { project: state.chatProject, files: [], events: [], annotations: [] })
      })
      ;(globalThis as unknown as { fetch: unknown }).fetch = fetchMock

      const ctx: Record<string, unknown> = {
        sendingMessage: false,
        ensureAiAccessBeforeAction: async () => true,
        createOrGetConsultProject: async () => ({ project: state.chatProject, isNewlyCreated: false }),
        applyIncomingProjectEvent: vi.fn(),
        syncL1InlineStatusInPlace: vi.fn(),
        renderComposerStagedBar: vi.fn(),
        renderTimeline: vi.fn(),
        refreshActiveProjectMeta: vi.fn(async () => {}),
        refreshFrontdeskIndicator: vi.fn(),
        ensureFallbackPolling: vi.fn(),
        showToast: vi.fn(),
      }
      const composerUi = createComposerUi(ctx)
      const composerCtrl = createComposerController({ ...ctx, ...composerUi })
      Object.assign(ctx, composerUi, composerCtrl)

      const canvas = createWorkspaceCanvasController({
        appEl,
        splitEl,
        resizerEl,
        paneEl,
        onQuoteToChat: (q: unknown) => composerUi.setComposerQuote(q),
        onShowToast: ctx.showToast,
      })

      await canvas.switchPreviewProject(state.previewProject, {
        chatProjectId: 'prj_chat',
        files: [
          { id: 'f_sec1', area: 'deliverables', filename: '01-design.md', path: 'working/sections/01-design.md', mimeType: 'text/markdown', bytes: 200 },
        ],
        masterDoc: {
          available: true,
          manifestPath: 'working/document.yaml',
          docId: 'doc_prev',
          title: '技术交付总稿',
          version: 'v2.0',
          markdown: '<!-- master-doc:section moduleId="mod_sec_1" path="working/sections/01-design.md" -->\n## 1. 核心架构\n\n详细说明核心架构方案。',
          sourceMap: [
            { moduleId: 'mod_sec_1', path: 'working/sections/01-design.md', title: '1. 核心架构', startLine: 1, endLine: 4, factsUsed: ['team_size'] },
          ],
          factsCount: 1,
          unresolvedRefs: [],
        },
      })

      // Stream 2 HTML comment section anchors must NEVER render visibly or leak working/ paths
      const paperText = paneEl.querySelector('#master-doc-paper')?.textContent || ''
      expect(paperText).not.toContain('master-doc:section')
      expect(paperText).not.toContain('working/sections/')
      expect(paperText).toContain('详细说明核心架构方案。')

      // 1. Click quick section annotation button ("标记此节") -> posts to prj_preview with { previewProjectId, moduleId, sectionTitle }
      // AND immediately renders `.master-doc-ann-chip` in place via setAnnotations() without switching tabs!
      expect(paneEl.querySelectorAll('.master-doc-ann-chip')).toHaveLength(0)
      const markBtn = paneEl.querySelector('.is-mark')
      expect(markBtn).toBeTruthy()
      markBtn?.click()
      await vi.waitFor(() => {
        expect(postedRequests.some((r) => r.url === '/api/container/v1/projects/prj_preview/annotations')).toBe(true)
      })
      await vi.waitFor(() => {
        expect(paneEl.querySelectorAll('.master-doc-ann-chip')).toHaveLength(1)
      })
      expect(paneEl.querySelector('.master-doc-ann-chip')?.textContent).toContain('需修订')
      const annPost = postedRequests.find((r) => r.url.endsWith('/annotations'))!
      expect(annPost.body.metadata).toMatchObject({
        previewProjectId: 'prj_preview',
        moduleId: 'mod_sec_1',
        sectionTitle: '1. 核心架构',
        chatProjectId: 'prj_chat',
      })
      expect((annPost.body.anchor as { targetId: string; locator: { custom: Record<string, unknown> } }).targetId).toBe('f_sec1')
      expect((annPost.body.anchor as { locator: { custom: Record<string, unknown> } }).locator.custom).toMatchObject({
        previewProjectId: 'prj_preview',
        moduleId: 'mod_sec_1',
      })

      // 2. Click "在对话中讨论此章节" -> populates quote bar without changing chatProjectId
      const discussBtn = paneEl.querySelector('.is-discuss')
      expect(discussBtn?.textContent).toBe('在对话中讨论此章节')
      discussBtn?.click()

      expect(state.activeQuote).toMatchObject({
        previewProjectId: 'prj_preview',
        previewProjectTitle: '预览工程 B',
        moduleId: 'mod_sec_1',
        sectionTitle: '1. 核心架构',
      })
      expect(quoteBar.classList.contains('hidden')).toBe(false)
      expect(quoteBar.textContent).toContain('跨工程讨论')
      expect(quoteBar.textContent).toContain('预览工程 B')
      expect(quoteBar.textContent).toContain('#mod_sec_1')

      // 3. Send message in composer -> routes to chatProjectId ('prj_chat') carrying exact Stream 2/1 parity fields!
      await composerCtrl.handleSendTextMessage('请把这一节的响应时间改成 15 分钟')
      const msgPost = postedRequests.find((r) => r.url === '/api/container/v1/projects/prj_chat/events')
      expect(msgPost).toBeTruthy()
      expect(msgPost?.body).toMatchObject({
        previewProjectId: 'prj_preview',
        moduleId: 'mod_sec_1',
        modulePath: 'working/sections/01-design.md',
        sectionTitle: '1. 核心架构',
        meta: {
          previewProjectId: 'prj_preview',
          moduleId: 'mod_sec_1',
          modulePath: 'working/sections/01-design.md',
          sectionTitle: '1. 核心架构',
        },
      })
      // Section discussion without text highlight omits invalid empty-selectedText quote (strict Zod parity)
      expect(msgPost?.body.quote).toBeUndefined()
      expect(String(msgPost?.body.body)).toContain('讨论章节')
      expect(String(msgPost?.body.body)).toContain('1. 核心架构')
      expect(getChatProjectId()).toBe('prj_chat')

      // Pure helper sanity checks
      expect(
        resolveMasterDocModuleForHeading({
          sourceMap: [{ moduleId: 'm2', title: '2. 实施保障', startLine: 10, endLine: 20 }],
          sectionTitle: '实施保障',
        })?.moduleId,
      ).toBe('m2')
      expect(
        buildPreviewContextPayload({
          previewProjectId: 'prj_2',
          moduleId: 'm2',
          sectionTitle: '实施保障',
          chatProjectId: 'prj_1',
        }),
      ).toMatchObject({
        previewProjectId: 'prj_2',
        moduleId: 'm2',
        sectionTitle: '实施保障',
        isCrossProject: true,
      })
      expect(
        buildQuotedMessageBody('优化语气', {
          filename: '方案.md',
          sectionTitle: '第1章',
          selectedText: '原文片段',
          spaceScope: 'project',
        }),
      ).toContain('【引用修订】')
    } finally {
      env.restore()
    }
  })

  it('renders HTML-like stitched Master Document, triggers 1-click Word (.docx) compile download, and falls back gracefully when available=false or 404', async () => {
    const env = installMiniEnv()
    resetClientState()
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:compiled-docx-1')
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    try {
      const appEl = new MiniElement('div')
      const splitEl = new MiniElement('div')
      const resizerEl = new MiniElement('div')
      const paneEl = new MiniElement('aside')
      const stageEl = new MiniElement('div')
      stageEl.id = 'workspace-canvas-stage'
      paneEl.appendChild(stageEl)

      const docxBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])
      const fetchMock = vi.fn(async (url: string) => {
        if (url.endsWith('/master-doc/compile')) {
          const hdrs = new Map<string, string>([
            ['content-type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
            ['content-disposition', "attachment; filename*=UTF-8''%E6%80%BB%E6%96%B9%E6%A1%88_v1.docx"],
          ])
          return {
            ok: true,
            status: 200,
            headers: { get: (k: string) => hdrs.get(k.toLowerCase()) ?? null },
            blob: async () => new Blob([docxBytes], { type: hdrs.get('content-type')! }),
            arrayBuffer: async () => docxBytes.buffer,
          }
        }
        return makeJsonResponse(404, { error: { code: 'not_found', message: 'Not found' } })
      })
      ;(globalThis as unknown as { fetch: unknown }).fetch = fetchMock

      const toasts: string[] = []
      const canvas = createWorkspaceCanvasController({
        appEl,
        splitEl,
        resizerEl,
        paneEl,
        fetchMasterDoc: async (pid: string) => {
          if (pid === 'prj_has_master') {
            return {
              available: true,
              manifestPath: 'deliverables/document.yaml',
              docId: 'doc_1',
              title: '综合方案总稿',
              version: 'v1.0',
              markdown: '# 1. 概述\n\n核心参数表：\n\n| 指标 | 数值 |\n| --- | --- |\n| 可用性 | 99.95% |\n\n# 2. 计划\n\n- 阶段一\n- 阶段二',
              sourceMap: [
                { moduleId: 'm_intro', path: '01-intro.md', title: '1. 概述', startLine: 1, endLine: 7, factsUsed: ['sla'] },
                { moduleId: 'm_plan', path: '02-plan.md', title: '2. 计划', startLine: 9, endLine: 12, factsUsed: [] },
              ],
              factsCount: 3,
              unresolvedRefs: ['fact.pending_budget'],
            }
          }
          if (pid === 'prj_no_master') {
            return { available: false, manifestPath: null, title: null, markdown: '', sourceMap: [] }
          }
          throw Object.assign(new Error('Not Found'), { status: 404 })
        },
        compileMasterDoc: (pid: string, opts: unknown) => api.compileProjectMasterDoc(pid, opts as never),
        onShowToast: (msg: string) => toasts.push(msg),
      })

      // 1. Available Master Doc -> stitched preview + TOC + module indicators + unresolved refs + 1-click Word compile
      await canvas.switchPreviewProject({ id: 'prj_has_master', title: '工程一' }, { files: [] })
      expect(paneEl.querySelector('#master-doc-layout')).toBeTruthy()
      expect(paneEl.querySelectorAll('.master-doc-section')).toHaveLength(2)
      expect(paneEl.querySelectorAll('.master-doc-toc-item')).toHaveLength(2)
      expect(paneEl.querySelector('.master-doc-table')?.textContent).toContain('99.95%')
      expect(paneEl.querySelector('.master-doc-unresolved-bar')?.textContent).toContain('fact.pending_budget')

      const compileBtn = paneEl.querySelector('#btn-compile-master-docx')
      expect(compileBtn?.textContent).toContain('编译导出 Word')
      compileBtn?.click()

      await vi.waitFor(() => {
        expect(createUrlSpy).toHaveBeenCalledTimes(1)
      })
      expect(toasts.some((t) => t.includes('总方案_v1.docx'))).toBe(true)
      expect(api.parseContentDispositionFilename("attachment; filename*=UTF-8''%E6%80%BB%E6%96%B9%E6%A1%88_v1.docx")).toBe('总方案_v1.docx')

      // 2. available: false -> falls back seamlessly to normal file preview
      const fallbackViewerMounted: string[] = []
      canvas.registerViewer({
        id: 'test-normal-md',
        priority: 200,
        match: (f: { filename?: string }) => String(f?.filename || '').endsWith('.md'),
        mount: (container: MiniElement, vCtx: { file: { id: string } }) => {
          fallbackViewerMounted.push(vCtx.file.id)
          container.textContent = `NORMAL_FILE_VIEW:${vCtx.file.id}`
          return { destroy() {} }
        },
      })
      await canvas.switchPreviewProject(
        { id: 'prj_no_master', title: '普通工程' },
        {
          files: [{ id: 'f_norm_1', area: 'deliverables', filename: '普通文稿.md', mimeType: 'text/markdown', bytes: 80 }],
        },
      )
      expect(paneEl.querySelector('#master-doc-layout')).toBeNull()
      expect(fallbackViewerMounted).toEqual(['f_norm_1'])

      // 3. 404 error on /master-doc -> fail-soft fallback without throwing
      await canvas.switchPreviewProject(
        { id: 'prj_404_master', title: '旧版后端工程' },
        {
          files: [{ id: 'f_legacy_1', area: 'deliverables', filename: '旧版文稿.md', mimeType: 'text/markdown', bytes: 80 }],
        },
      )
      expect(paneEl.querySelector('#master-doc-layout')).toBeNull()
      expect(fallbackViewerMounted).toEqual(['f_norm_1', 'f_legacy_1'])
      expect(revokeSpy).toBeDefined()
    } finally {
      env.restore()
    }
  })

  it('handles 403 active_project_limit_reached, displays 活跃工程 X/Y pill, and supports archive/unarchive + CommerceKit upgrade gating', async () => {
    const env = installMiniEnv()
    resetClientState()
    try {
      // Test BOTH flat contract 403 shape AND nested HttpError 403 shape in apiFetch
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          makeJsonResponse(403, {
            error: 'active_project_limit_reached',
            message: '活跃工程数量已达上限',
            activeCount: 2,
            archivedCount: 1,
            maxActiveProjects: 2,
          }),
        )
        .mockResolvedValueOnce(
          makeJsonResponse(403, {
            error: {
              code: 'active_project_limit_reached',
              message: '已达上限',
              details: { activeCount: 2, archivedCount: 1, maxActiveProjects: 2 },
            },
          }),
        )
        .mockResolvedValueOnce(makeJsonResponse(200, { project: { id: 'p1', archivedAt: '2026-12-25T10:00:00Z' } }))
        .mockResolvedValueOnce(makeJsonResponse(200, { project: { id: 'p3', archivedAt: null } }))
      ;(globalThis as unknown as { fetch: unknown }).fetch = fetchMock

      let flatErr: unknown = null
      try {
        await api.createProject({ title: '超限工程' })
      } catch (e) {
        flatErr = e
      }
      expect(isActiveProjectLimitError(flatErr)).toBe(true)
      expect(extractProjectLimitInfo(flatErr)).toMatchObject({
        activeCount: 2,
        archivedCount: 1,
        maxActiveProjects: 2,
      })

      let nestedErr: unknown = null
      try {
        await api.createProject({ title: '超限工程2' })
      } catch (e) {
        nestedErr = e
      }
      expect(isActiveProjectLimitError(nestedErr)).toBe(true)
      expect(extractProjectLimitInfo(nestedErr)).toMatchObject({
        activeCount: 2,
        archivedCount: 1,
        maxActiveProjects: 2,
      })

      // archiveProject & unarchiveProject hit exact contract endpoints
      await api.archiveProject('p1')
      await api.unarchiveProject('p3')
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/container/v1/projects/p1/archive',
        expect.objectContaining({ method: 'POST' }),
      )
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/container/v1/projects/p3/unarchive',
        expect.objectContaining({ method: 'POST' }),
      )

      // Render Preview Strip with quota limit reached + archived shelf
      const container = new MiniElement('div')
      const archivedIds: string[] = []
      const unarchivedIds: string[] = []
      let upgraded = 0
      let toggledArchived: boolean | null = null

      const projects = [
        { id: 'p1', title: '工程一（已完成）', status: 'completed', archivedAt: null },
        { id: 'p2', title: '工程二（进行中）', status: 'in_progress', archivedAt: null },
        { id: 'p3', title: '历史归档工程', status: 'completed', archivedAt: '2026-12-20T00:00:00Z' },
      ]
      const projectQuota = { activeCount: 2, archivedCount: 1, maxActiveProjects: 2, exempt: false }

      const paidCommerce = createCommerceKit({ initialState: { definition: FINANCE_COPILOT_RECIPE_V1 } })
      renderProjectPreviewStrip(container, {
        projects,
        projectQuota,
        previewProjectId: 'p2',
        chatProjectId: 'p2',
        showArchived: true,
        limitError: flatErr,
        canUpgradePlan: paidCommerce.getCapabilities().billingEnabled,
        onArchiveProject: (id: string) => archivedIds.push(id),
        onUnarchiveProject: (id: string) => unarchivedIds.push(id),
        onToggleShowArchived: (next: boolean) => {
          toggledArchived = next
        },
        onUpgradePlan: () => {
          upgraded += 1
        },
      })

      const quotaPill = container.querySelector('#preview-quota-pill')
      expect(quotaPill?.textContent).toBe('活跃工程 2/2')
      expect(quotaPill?.classList.contains('is-at-limit')).toBe(true)

      // Limit banner recommends archiving completed project FIRST (p1) + offers upgrade CTA
      const quickArchiveBtn = container.querySelector('#btn-limit-quick-archive')
      expect(quickArchiveBtn?.dataset.archiveProjectId).toBe('p1')
      quickArchiveBtn?.click()
      expect(archivedIds).toEqual(['p1'])

      const upgradeBtn = container.querySelector('#btn-limit-upgrade-plan')
      expect(upgradeBtn?.textContent).toBe('升级套餐扩容')
      upgradeBtn?.click()
      expect(upgraded).toBe(1)

      expect(container.querySelector('#btn-preview-new-project')?.textContent.trim()).toBe('+ 新工程')
      expect(container.querySelector('#btn-preview-new-project')?.querySelectorAll('svg')).toHaveLength(0)

      // Archive current button & archived shelf restore button
      container.querySelector('#btn-preview-archive-current')?.click()
      expect(archivedIds).toEqual(['p1', 'p2'])

      const restoreBtn = container.querySelector('[data-unarchive-project-id="p3"]')
      expect(restoreBtn).toBeTruthy()
      restoreBtn?.click()
      expect(unarchivedIds).toEqual(['p3'])

      container.querySelector('#btn-preview-toggle-archived')?.click()
      expect(toggledArchived).toBe(false)

      // Free internal recipe (SUPPLY_OPS_RECIPE_V1) hides upgrade button cleanly via CommerceKit
      const freeCommerce = createCommerceKit({ initialState: { definition: SUPPLY_OPS_RECIPE_V1 } })
      renderProjectPreviewStrip(container, {
        projects,
        projectQuota,
        previewProjectId: 'p2',
        chatProjectId: 'p2',
        limitError: flatErr,
        canUpgradePlan: freeCommerce.getCapabilities().billingEnabled,
        onUpgradePlan: () => {
          upgraded += 1
        },
      })
      expect(container.querySelector('#btn-limit-upgrade-plan')).toBeNull()

      // Exempt or unlimited quota (maxActiveProjects = 0) hides quota pill
      const exemptModel = selectPreviewProjects({
        projects,
        projectQuota: { activeCount: 2, archivedCount: 1, maxActiveProjects: 2, exempt: true },
      })
      expect(exemptModel.quota.showQuotaPill).toBe(false)
      expect(deriveProjectQuotaSummary(projects, { activeCount: 2, archivedCount: 1, maxActiveProjects: 0, exempt: false }).isLimitReached).toBe(false)
    } finally {
      env.restore()
    }
  })

  it('guarantees ZERO raw innerHTML XSS on untrusted titles/manifest/markdown and ZERO vertical hardcoding or forbidden terminology', async () => {
    const env = installMiniEnv()
    resetClientState()
    try {
      const xssTitle = '<script>alert("xss")</script><img src=x onerror=alert(1)>'
      const stripEl = new MiniElement('div')
      renderProjectPreviewStrip(stripEl, {
        projects: [
          { id: 'p_xss_1', title: xssTitle, status: 'in_progress', archivedAt: null },
          { id: 'p_xss_2', title: xssTitle, status: 'completed', archivedAt: '2026-12-20T00:00:00Z' },
        ],
        projectQuota: { activeCount: 1, archivedCount: 1, maxActiveProjects: 3, exempt: false },
        previewProjectId: 'p_xss_1',
        chatProjectId: 'p_xss_1',
        showArchived: true,
        limitError: { code: 'active_project_limit_reached', message: xssTitle, activeCount: 3, maxActiveProjects: 3 },
      })
      expect(stripEl.querySelectorAll('script')).toHaveLength(0)
      expect(stripEl.querySelectorAll('img')).toHaveLength(0)
      expect(stripEl.textContent).toContain('<script>alert')

      const docEl = new MiniElement('div')
      const toolbarEl = new MiniElement('div')
      const maliciousDoc = {
        available: true,
        manifestPath: 'deliverables/document.yaml',
        docId: 'doc_xss',
        title: `主文档 ${xssTitle}`,
        version: 'v1.0',
        markdown: `# 标题 ${xssTitle}\n\n正文 **加粗${xssTitle}** \`code${xssTitle}\`\n\n| 列1 | 列2 |\n| --- | --- |\n| ${xssTitle} | ok |`,
        sourceMap: [
          {
            moduleId: `mod_${xssTitle}`,
            path: `sections/${xssTitle}.md`,
            title: `章节 ${xssTitle}`,
            startLine: 1,
            endLine: 7,
            factsUsed: [xssTitle],
          },
        ],
        factsCount: 1,
        unresolvedRefs: [xssTitle],
      }
      expect(buildMasterDocDisplayModel(maliciousDoc).available).toBe(true)
      mountLinkedMasterDocView(docEl, {
        project: { id: 'p_xss_1', title: xssTitle },
        masterDoc: maliciousDoc,
        toolbarActionsEl: toolbarEl,
      })
      expect(docEl.querySelectorAll('script')).toHaveLength(0)
      expect(docEl.querySelectorAll('img')).toHaveLength(0)
      expect(docEl.textContent).toContain('<script>alert("xss")</script>')

      // Static security & industry-agnostic hygiene verification
      const kitSrc = await readFile(path.join(WEB_DIR, 'kit', 'preview-switcher-kit.js'), 'utf8')
      const masterRendererSrc = await readFile(path.join(WEB_DIR, 'kit', 'master-doc-renderer.js'), 'utf8')
      const cssSrc = await readFile(
        path.join(WEB_DIR, 'styles', 'features', 'workroom', 'preview-project-tabs.css'),
        'utf8',
      )
      const masterCssSrc = await readFile(
        path.join(WEB_DIR, 'styles', 'features', 'workroom', 'master-doc-canvas.css'),
        'utf8',
      )
      const indexHtml = await readFile(path.join(WEB_DIR, 'index.html'), 'utf8')

      for (const [label, src] of [
        ['preview-switcher-kit.js', kitSrc],
        ['master-doc-renderer.js', masterRendererSrc],
      ] as const) {
        expect(src, `${label} must not use .innerHTML`).not.toMatch(/\.innerHTML\s*=/)
        expect(src, `${label} must not use .outerHTML`).not.toMatch(/\.outerHTML\s*=/)
        expect(src, `${label} must not use insertAdjacentHTML`).not.toMatch(/insertAdjacentHTML/)
      }

      const forbiddenVerticalOrInternalTerms = [
        '南方电网',
        '国网',
        'prj_8b829145',
        '应用项目',
        '中控台',
        '应用存储资源',
        '执行沙箱',
        '沙箱',
        '本单文件',
      ]
      for (const term of forbiddenVerticalOrInternalTerms) {
        expect(kitSrc, `preview-switcher-kit.js must not contain "${term}"`).not.toContain(term)
        expect(masterRendererSrc, `master-doc-renderer.js must not contain "${term}"`).not.toContain(term)
        expect(cssSrc, `preview-project-tabs.css must not contain "${term}"`).not.toContain(term)
        expect(masterCssSrc, `master-doc-canvas.css must not contain "${term}"`).not.toContain(term)
      }

      // 100% Backward-compat DOM IDs preserved in web/index.html
      expect(indexHtml).toContain('id="canvas-project-tabs"')
      expect(indexHtml).toContain('id="workspace-canvas-stage"')
      expect(indexHtml).toContain('id="workspace-canvas-pane"')
      expect(indexHtml).toContain('id="drop-intake-resume-strip"')
      clearPreviewProjectUpdated('p_xss_1')
    } finally {
      env.restore()
    }
  })
})
