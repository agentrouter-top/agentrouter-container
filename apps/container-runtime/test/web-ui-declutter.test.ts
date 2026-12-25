import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  BID_DELIVERY_RECIPE_V1,
  FINANCE_COPILOT_RECIPE_V1,
  SUPPLY_OPS_RECIPE_V1,
} from '@agentrouter-top/container-protocol'

import { buildXlsxWorkbookBuffer } from '../web/modules/sheet-ooxml.js'
import {
  buildGenericSpreadsheetModel,
  isFinanceReconciliationMode,
  sheetCanvasViewer,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/sheet-canvas-viewer.js'
import {
  createWorkspaceCanvasController,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/workspace-canvas.js'
import {
  MAX_VISIBLE_PROJECT_TABS,
  renderProjectPreviewStrip,
  selectPreviewProjects,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/kit/preview-switcher-kit.js'
import {
  createStorefrontEngine,
  selectStorefrontViewModel,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/kit/storefront-engine.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createCanvasRegistry, mountDefaultCanvasPlugins } from '../web/kit/canvas-registry.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { state, syncChatAndPreviewProject } from '../web/modules/state.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createShellUi } from '../web/views/shell-ui.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createWorkroomView, renderFormattedText, shouldDisplayWorkroomPhase } from '../web/views/workroom-view.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createKpiStrip } from '../web/kit/elements/kpi-strip.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createStackedBar } from '../web/kit/elements/stacked-bar.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createBarList } from '../web/kit/elements/bar-list.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createActionCards } from '../web/kit/elements/action-cards.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createWorkflowSteps } from '../web/kit/elements/workflow-steps.js'
import {
  buildProjectOverviewModel,
  createProjectPanorama,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/kit/elements/project-panorama.js'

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
  hidden = false
  colSpan = 1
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
  contains(target: unknown): boolean {
    if (target === this) return true
    for (const child of this.childNodes) {
      if (child === target) return true
      if (child instanceof MiniElement && child.contains(target)) return true
    }
    return false
  }
  focus() {}
  setSelectionRange() {}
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
  matchesSimpleSelector(simple: string): boolean {
    const trimmed = simple.trim()
    if (!trimmed) return false
    const attrMatch = trimmed.match(/^\[([^=\]]+)="([^"]*)"\]$/)
    if (attrMatch) {
      const attrName = attrMatch[1]!
      const attrVal = attrMatch[2]!
      if (attrName.startsWith('data-')) {
        const camel = attrName.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
        return this.dataset[camel] === attrVal || this.getAttribute(attrName) === attrVal
      }
      return this.getAttribute(attrName) === attrVal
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
      } else {
        if (this.tagName.toLowerCase() !== part.toLowerCase()) return false
      }
    }
    return true
  }
  querySelectorAll(selector: string): MiniElement[] {
    const chain = selector.trim().split(/\s+/).filter(Boolean)
    if (chain.length === 0) return []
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
      for (const root of currentRoots) {
        for (const match of findAllMatching(root, step)) {
          next.add(match)
        }
      }
      currentRoots = Array.from(next)
    }
    return currentRoots
  }
  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

function installMiniEnv() {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const body = new MiniElement('body')
  const docListeners = new Map<string, Array<(e: unknown) => void>>()
  const doc = {
    body,
    documentElement: new MiniElement('html'),
    title: '',
    createElement: (tag: string) => new MiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (txt: string) => new MiniTextNode(txt),
    createDocumentFragment: () => new MiniElement('fragment'),
    getElementById: (id: string) => body.querySelector(`#${id}`),
    querySelector: (sel: string) => body.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      const arr = docListeners.get(type) ?? []
      arr.push(fn)
      docListeners.set(type, arr)
    },
    removeEventListener: (type: string, fn: (e: unknown) => void) => {
      const arr = docListeners.get(type) ?? []
      const idx = arr.indexOf(fn)
      if (idx >= 0) arr.splice(idx, 1)
    },
    dispatchEvent: (evt: { type: string; key?: string; target?: unknown }) => {
      for (const fn of docListeners.get(evt.type) ?? []) fn(evt)
    },
  }
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    scrollTo: () => {},
    requestAnimationFrame: (cb: () => void) => cb(),
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  ;(globalThis as unknown as { document: unknown }).document = doc
  ;(globalThis as unknown as { window: unknown }).window = win

  return {
    doc,
    body,
    restore() {
      ;(globalThis as unknown as { document: unknown }).document = prevDoc
      ;(globalThis as unknown as { window: unknown }).window = prevWin
    },
  }
}

function resetClientState() {
  syncChatAndPreviewProject({ project: null, files: [], annotations: [], masterDoc: null })
  state.definition = BID_DELIVERY_RECIPE_V1
  state.me = { authenticated: true, isGuest: false, subject: 'usr_returning', name: 'LOG Zhong', aiAccess: { allowed: true } }
  state.projects = []
  state.projectQuota = null
  state.studioStatus = null
  state.awaitingFrontdesk = false
  state.viewMode = 'workroom'
  state.layer = 'workroom'
  state.events = []
}

describe('Wave P1 — Editorial UI Declutter & 6 Real Screenshot Bug Fixes', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    resetClientState()
  })

  it('Fix 1: gates Finance Reconciliation Canvas strictly to sheet recipes and renders a clean read-only spreadsheet table in Doc Studio', async () => {
    const env = installMiniEnv()
    try {
      expect(isFinanceReconciliationMode({ definition: FINANCE_COPILOT_RECIPE_V1 })).toBe(true)
      expect(isFinanceReconciliationMode({ definition: BID_DELIVERY_RECIPE_V1 })).toBe(false)
      expect(isFinanceReconciliationMode({ definition: SUPPLY_OPS_RECIPE_V1 })).toBe(false)

      const xlsxBytes = await buildXlsxWorkbookBuffer([
        {
          name: '审查点汇总',
          rows: [
            ['应用架构管控审查点清单'],
            ['编号', '审查域', '管控要求', '审查方式'],
            ['ARCH-01', '服务治理', '核心服务须支持灰度发布与熔断降级', '架构评审'],
            ['ARCH-02', '数据合规', '敏感字段落盘须采用国密加密存储', '代码核查'],
          ],
        },
        {
          name: '接口规范明细',
          rows: [
            ['接口名称', '协议', 'SLA'],
            ['统一身份认证', 'HTTPS/OIDC', '99.95%'],
          ],
        },
      ])

      const genericModel = buildGenericSpreadsheetModel([
        {
          sheetName: '审查点汇总',
          rows: [
            ['应用架构管控审查点清单'],
            ['编号', '审查域', '管控要求', '审查方式'],
            ['ARCH-01', '服务治理', '核心服务须支持灰度发布与熔断降级', '架构评审'],
          ],
        },
      ])
      expect(genericModel.tabs[0]?.titleBanner).toBe('应用架构管控审查点清单')
      expect(genericModel.tabs[0]?.headers).toEqual(['编号', '审查域', '管控要求', '审查方式'])
      expect(genericModel.tabs[0]?.rows).toHaveLength(1)

      // 1. Mount in Doc Studio (`bid-delivery-v1`) -> CLEAN generic read-only table, ZERO finance dashboard!
      const docContainer = new MiniElement('div')
      const docToolbarSlot = new MiniElement('div')
      const docHandle = await sheetCanvasViewer.mount(docContainer, {
        definition: BID_DELIVERY_RECIPE_V1,
        project: { id: 'prj_bid', title: '架构管控方案' },
        file: {
          id: 'fil_xlsx_1',
          filename: '附录E：应用架构管控审查点.xlsx',
          area: 'inputs',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        },
        toolbarActionsEl: docToolbarSlot,
        fetchFileBuffer: async () => xlsxBytes.buffer.slice(xlsxBytes.byteOffset, xlsxBytes.byteOffset + xlsxBytes.byteLength),
        getDownloadUrl: (id: string) => `/dl/${id}`,
      })

      const docText = docContainer.textContent
      expect(docContainer.querySelector('#sheet-workbench')?.classList.contains('is-generic-sheet')).toBe(true)
      expect(docContainer.querySelector('#sheet-kpi-strip')).toBeNull()
      expect(docContainer.querySelector('#sheet-filter-pills')).toBeNull()
      expect(docContainer.querySelector('#btn-sheet-upload')).toBeNull()
      expect(docContainer.querySelector('#btn-sheet-export-xlsx')).toBeTruthy()
      expect(docContainer.querySelector('#btn-sheet-export-csv')).toBeTruthy()
      expect(docContainer.querySelector('#sheet-search-input')?.placeholder).toBe('搜索表格内容…')

      // Preserves ALL sheets including `审查点汇总` (never dropped by finance shouldSkipSheetName!)
      expect(docContainer.querySelectorAll('.sheet-tab-btn')).toHaveLength(2)
      expect(docText).toContain('审查点汇总')
      expect(docText).toContain('ARCH-01')
      expect(docText).toContain('核心服务须支持灰度发布与熔断降级')

      // ZERO finance reconciliation strings leaked!
      for (const forbiddenFinanceTerm of [
        '¥0.00',
        '数据汇总金额',
        '发票/报销总额',
        '已平账金额',
        '未平账净差额',
        '核对状态',
        '未匹配',
        '标记待核',
        '支持拖拽 .csv / .xlsx 到工作区直接对账',
      ]) {
        expect(docText, `Generic Excel view must NOT contain "${forbiddenFinanceTerm}"`).not.toContain(
          forbiddenFinanceTerm,
        )
      }

      // Live search filter narrows rows cleanly
      const searchInput = docContainer.querySelector('#sheet-search-input')!
      searchInput.value = '国密加密'
      searchInput.dispatchEvent('input')
      expect(docContainer.querySelectorAll('tbody tr')).toHaveLength(1)
      expect(docContainer.textContent).toContain('ARCH-02')
      expect(docContainer.textContent).not.toContain('ARCH-01')

      docHandle.destroy()

      // 2. Mount in Finance Copilot (`finance-copilot-v1`) -> FULL reconciliation dashboard preserved!
      const finXlsx = await buildXlsxWorkbookBuffer([
        {
          name: '银行流水明细',
          rows: [
            ['流水号', '交易日期', '对方户名', '支出金额'],
            ['B-1', '2026-12-01', '阿里云', '1280.00'],
          ],
        },
      ])
      const finContainer = new MiniElement('div')
      const finHandle = await sheetCanvasViewer.mount(finContainer, {
        definition: FINANCE_COPILOT_RECIPE_V1,
        project: { id: 'prj_fin', title: '12月对账' },
        file: {
          id: 'fil_fin_1',
          filename: '月度对账.xlsx',
          area: 'deliverables',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        },
        toolbarActionsEl: new MiniElement('div'),
        fetchFileBuffer: async () => finXlsx.buffer.slice(finXlsx.byteOffset, finXlsx.byteOffset + finXlsx.byteLength),
        getDownloadUrl: (id: string) => `/dl/${id}`,
      })

      expect(finContainer.querySelector('#sheet-workbench')?.classList.contains('is-generic-sheet')).toBe(false)
      expect(finContainer.querySelector('#sheet-kpi-strip')).toBeTruthy()
      expect(finContainer.querySelector('#sheet-filter-pills')).toBeTruthy()
      expect(finContainer.querySelector('#btn-sheet-upload')).toBeTruthy()
      expect(finContainer.textContent).toContain('标记待核')
      finHandle.destroy()
    } finally {
      env.restore()
    }
  })

  it('Fix 2: collapses chrome into 2-tier editorial layout (hides topbar upload/back/idle-phase, fixes double-plus, caps 15 tabs at 4 + dropdown, hides single-file tab strip & redundant sub-bar)', async () => {
    const env = installMiniEnv()
    resetClientState()
    try {
      // 1. Topbar declutter for logged-in returning user in workroom
      const btnQuickUpload = new MiniElement('button')
      btnQuickUpload.id = 'btn-quick-upload'
      const btnBackStorefront = new MiniElement('button')
      btnBackStorefront.id = 'btn-back-storefront'
      const drawerProjectsFooter = new MiniElement('div')
      drawerProjectsFooter.id = 'drawer-projects-footer'
      const btnDrawerBack = new MiniElement('button')
      btnDrawerBack.id = 'btn-drawer-back-storefront'
      drawerProjectsFooter.appendChild(btnDrawerBack)
      const btnOpenCanvas = new MiniElement('button')
      btnOpenCanvas.id = 'btn-open-canvas'
      const phaseEl = new MiniElement('span')
      phaseEl.id = 'workroom-phase-text'
      const titleEl = new MiniElement('h2')
      titleEl.id = 'workroom-title'
      env.body.append(btnQuickUpload, btnBackStorefront, drawerProjectsFooter, btnOpenCanvas, phaseEl, titleEl)

      const returnToStorefrontLayer = vi.fn()
      const shellUi = createShellUi({
        returnToStorefrontLayer,
        workspaceCanvas: { isOpen: () => false },
      })
      shellUi.bindShellUiListeners()
      shellUi.applyBranding(BID_DELIVERY_RECIPE_V1)

      // Logged-in returning user inside workroom -> topbar quick-upload & back-storefront hidden; drawer link stays accessible!
      expect(btnQuickUpload.classList.contains('hidden')).toBe(true)
      expect(btnBackStorefront.classList.contains('hidden')).toBe(true)
      expect(drawerProjectsFooter.classList.contains('hidden')).toBe(false)

      btnDrawerBack.click()
      expect(returnToStorefrontLayer).toHaveBeenCalledTimes(1)

      // Guest user in welcome view -> back-storefront & quick-upload remain visible
      state.viewMode = 'welcome'
      state.me = { authenticated: true, isGuest: true }
      shellUi.syncWorkroomTopbarVisibility(BID_DELIVERY_RECIPE_V1)
      expect(btnBackStorefront.classList.contains('hidden')).toBe(false)
      expect(btnQuickUpload.classList.contains('hidden')).toBe(false)

      // Idle open Doc Studio project hides confusing `• 文件接收` status; active running shows clean working status!
      state.viewMode = 'workroom'
      state.me = { authenticated: true, isGuest: false, name: 'LOG Zhong' }
      const idleProj = { id: 'p_idle', title: '企业架构方案', status: 'open', currentStageId: 'intake' }
      expect(
        shouldDisplayWorkroomPhase({
          definition: BID_DELIVERY_RECIPE_V1,
          project: idleProj,
          studioStatus: { state: 'idle' },
          awaitingFrontdesk: false,
        }),
      ).toBe(false)
      expect(
        shouldDisplayWorkroomPhase({
          definition: BID_DELIVERY_RECIPE_V1,
          project: idleProj,
          studioStatus: { state: 'running' },
          awaitingFrontdesk: false,
        }),
      ).toBe(true)

      const workroomView = createWorkroomView({
        syncWorkroomTopbarVisibility: shellUi.syncWorkroomTopbarVisibility,
        renderOperatorControlBar: vi.fn(),
        renderConciergeManualBanner: vi.fn(),
        refreshFrontdeskIndicator: vi.fn(),
        renderQuotaSurfaces: vi.fn(),
        updateComposerLockAndDisabled: vi.fn(),
        updateOpenCanvasButton: vi.fn(),
        updateSpaceTriggerBadges: vi.fn(),
        renderCurrentStudioDrawer: vi.fn(),
        ensureFallbackPolling: vi.fn(),
        showBanner: vi.fn(),
      })
      state.activeProject = idleProj
      state.chatProject = idleProj
      state.studioStatus = { state: 'idle' }
      state.awaitingFrontdesk = false
      workroomView.syncWorkroomPhaseBadge(idleProj)
      expect(phaseEl.classList.contains('hidden')).toBe(true)
      expect(phaseEl.textContent).toBe('')

      state.studioStatus = { state: 'running' }
      workroomView.syncWorkroomPhaseBadge(idleProj)
      expect(phaseEl.classList.contains('hidden')).toBe(false)
      expect(phaseEl.classList.contains('is-working')).toBe(true)
      expect(phaseEl.textContent).not.toBe('文件接收')

      // 2. Project Preview Tabs: fix double-plus (`+ + 新工程` -> single `+ 新工程`) & cap 15 projects to 4 + `全部 (15) ▾` popover!
      const fifteenProjects = Array.from({ length: 15 }, (_, idx) => ({
        id: `prj_${idx + 1}`,
        title: `重点工程项目 ${idx + 1}`,
        status: 'in_progress',
        archivedAt: null,
      }))
      const stripEl = new MiniElement('div')
      const selectedIds: string[] = []
      const previewModel = renderProjectPreviewStrip(stripEl, {
        projects: fifteenProjects,
        previewProjectId: 'prj_12',
        chatProjectId: 'prj_1',
        onSelectPreviewProject: (id: string) => selectedIds.push(id),
      })

      expect(MAX_VISIBLE_PROJECT_TABS).toBe(4)
      expect(previewModel.visibleActiveTabs).toHaveLength(4)
      expect(previewModel.visibleActiveTabs.some((t: { id: string }) => t.id === 'prj_12')).toBe(true)
      expect(stripEl.querySelectorAll('.preview-project-tab')).toHaveLength(4)

      // Single crisp `+ 新工程` button (ZERO duplicate SVG `+` icon!)
      const newBtn = stripEl.querySelector('#btn-preview-new-project')!
      expect(newBtn.textContent.trim()).toBe('+ 新工程')
      expect(newBtn.querySelectorAll('svg')).toHaveLength(0)

      // `全部 (15) ▾` popover opens and switches to any of the 15 projects
      const allBtn = stripEl.querySelector('#btn-preview-all-projects')!
      expect(allBtn.textContent).toBe('全部 (15) ▾')
      const popover = stripEl.querySelector('#preview-projects-popover')!
      expect(popover.classList.contains('hidden')).toBe(true)
      allBtn.click()
      expect(popover.classList.contains('hidden')).toBe(false)
      expect(popover.querySelectorAll('.preview-popover-item')).toHaveLength(15)
      popover.querySelector('[data-popover-project-id="prj_9"]')?.click()
      expect(selectedIds).toEqual(['prj_9'])
      expect(popover.classList.contains('hidden')).toBe(true)

      // Single-project uncluttered case hides `#canvas-project-tabs`
      const singleStrip = new MiniElement('div')
      renderProjectPreviewStrip(singleStrip, {
        projects: [fifteenProjects[0]],
        previewProjectId: 'prj_1',
        chatProjectId: 'prj_1',
      })
      expect(singleStrip.classList.contains('hidden')).toBe(true)

      // Also verify pure selector handles overflow cleanly
      const sel = selectPreviewProjects({ projects: fifteenProjects, previewProjectId: 'prj_15' })
      expect(sel.visibleActiveTabs).toHaveLength(4)
      expect(sel.hasOverflowTabs).toBe(true)
      expect(sel.overflowActiveTabs).toHaveLength(11)

      // 3. Single unified Canvas bar: NO `.canvas-tools-row` sub-bar, NO open-file tab strip for 1 file, appears for >= 2 open files!
      const paneEl = new MiniElement('aside')
      const stageEl = new MiniElement('div')
      stageEl.id = 'workspace-canvas-stage'
      paneEl.appendChild(stageEl)

      const ctrl = createWorkspaceCanvasController({
        appEl: new MiniElement('div'),
        splitEl: new MiniElement('div'),
        resizerEl: new MiniElement('div'),
        paneEl,
      })
      ctrl.registerViewer({
        id: 'mock-file-viewer',
        priority: 300,
        match: () => true,
        mount(container: MiniElement, vCtx: { toolbarActionsEl: MiniElement; file: { id: string } }) {
          const dl = new MiniElement('a')
          dl.id = 'btn-canvas-download'
          dl.textContent = '下载原文件'
          vCtx.toolbarActionsEl.appendChild(dl)
          container.textContent = `VIEW:${vCtx.file.id}`
          return { destroy() {} }
        },
      })
      const manyFiles = Array.from({ length: 12 }, (_, i) => ({
        id: `f_${i + 1}`,
        area: 'inputs',
        filename: `材料_${i + 1}.txt`,
        mimeType: 'text/plain',
        bytes: 100,
      }))
      ctrl.setProjectContext({
        definition: BID_DELIVERY_RECIPE_V1,
        project: { id: 'prj_single_bar', title: '单栏验证' },
        files: manyFiles,
      })

      // Open 1 file -> NO `.canvas-tools-row`, NO `.canvas-file-tabs` (12 files NOT dumped into tab bar!), `下载原文件` lives in single bar!
      await ctrl.openFile('f_1')
      expect(paneEl.querySelector('.canvas-tools-row')).toBeNull()
      expect(paneEl.querySelector('.canvas-file-tabs')).toBeNull()
      expect(paneEl.querySelector('.canvas-tabs-row.is-unified-canvas-bar')).toBeTruthy()
      expect(paneEl.querySelector('.canvas-tabs-row')?.querySelector('#btn-canvas-download')?.textContent).toBe(
        '下载原文件',
      )

      // Open a 2nd file side-by-side -> `.canvas-file-tabs` now appears showing ONLY the 2 actively open files!
      await ctrl.openFile('f_2')
      expect(paneEl.querySelector('.canvas-file-tabs')).toBeTruthy()
      expect(paneEl.querySelectorAll('.canvas-file-tab')).toHaveLength(2)
    } finally {
      env.restore()
    }
  })

  it('Fix 3: never auto-opens random inputs/ raw files in Doc Studio and shows calm editorial empty state with 356-file Space CTA', () => {
    const env = installMiniEnv()
    try {
      const registry = createCanvasRegistry()
      const paneEl = new MiniElement('aside')
      const stageEl = new MiniElement('div')
      stageEl.id = 'workspace-canvas-stage'
      paneEl.appendChild(stageEl)

      const openedDrawerTabs: string[] = []
      const ctrl = createWorkspaceCanvasController({
        appEl: new MiniElement('div'),
        splitEl: new MiniElement('div'),
        resizerEl: new MiniElement('div'),
        paneEl,
        canvasRegistry: registry,
        onOpenSpaceDrawer: (tab: string) => openedDrawerTabs.push(tab),
      })
      mountDefaultCanvasPlugins(ctrl, { registry })

      const inputs356 = Array.from({ length: 356 }, (_, idx) => ({
        id: `in_${idx + 1}`,
        area: 'inputs',
        filename: idx === 0 ? '附录E：应用架构管控审查点.xlsx' : `规范资料_${idx + 1}.pdf`,
        mimeType: idx === 0 ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'application/pdf',
        bytes: 4096,
      }))

      // Doc Studio with 356 raw `inputs/`, 0 `deliverables/`, no Master Doc -> getDefaultOpenFile() MUST return null!
      ctrl.setProjectContext({
        definition: BID_DELIVERY_RECIPE_V1,
        project: { id: 'prj_inputs_only', title: '356 份原始资料工程' },
        files: inputs356,
        masterDoc: { available: false },
      })
      expect(ctrl.getDefaultOpenFile()).toBeNull()

      // Empty preview shows calm editorial state + CTA `打开项目空间查看 356 份原件`
      ctrl.openEmptyProjectPreview({ id: 'prj_inputs_only', title: '356 份原始资料工程' })
      expect(paneEl.querySelector('#canvas-empty-state')).toBeTruthy()
      expect(paneEl.querySelector('.canvas-empty-title')?.textContent).toBe('主文档与成果待生成')
      const ctaBtn = paneEl.querySelector('#btn-canvas-empty-open-space')!
      expect(ctaBtn.textContent).toBe('打开项目空间查看 356 份原件')
      ctaBtn.click()
      expect(openedDrawerTabs).toEqual(['project'])

      // Finance Copilot STILL defaults to opening `inputs/` spreadsheet so finance workflow is 100% preserved!
      ctrl.setProjectContext({
        definition: FINANCE_COPILOT_RECIPE_V1,
        project: { id: 'prj_fin_inputs', title: '月度流水' },
        files: [
          { id: 'in_bank', area: 'inputs', filename: '银行流水.csv', mimeType: 'text/csv', bytes: 1024 },
        ],
      })
      expect(ctrl.getDefaultOpenFile()?.id).toBe('in_bank')
    } finally {
      env.restore()
    }
  })

  it('Fix 4: replaces contradictory starter card, ghost button & 3 boxes with clean editorial card + 2 clickable prompt pills', () => {
    const env = installMiniEnv()
    resetClientState()
    try {
      const chatInput = new MiniElement('textarea')
      chatInput.id = 'chat-input'
      env.body.appendChild(chatInput)

      const sentPrompts: string[] = []
      const workroomView = createWorkroomView({
        sendingMessage: false,
        setComposerMode: vi.fn(),
        handleSendTextMessage: vi.fn(async (msg: string) => {
          sentPrompts.push(msg)
        }),
      })

      // Case A: Project with 356 uploaded input files
      state.activeFiles = Array.from({ length: 356 }, (_, i) => ({
        id: `f_${i + 1}`,
        area: 'inputs',
        filename: `材料_${i + 1}.pdf`,
        mimeType: 'application/pdf',
        bytes: 1024,
      }))
      const cardWithFiles = workroomView.buildBlankProjectEmptyState()
      expect(cardWithFiles.id).toBe('blank-workroom-empty')
      expect(cardWithFiles.textContent).toContain('已收齐 356 份项目材料，随时开始')
      expect(cardWithFiles.textContent).not.toContain('空白项目已就绪')
      expect(cardWithFiles.textContent).not.toContain('一并交给团队')
      expect(cardWithFiles.querySelectorAll('.blank-workroom-tile')).toHaveLength(0)

      const pills = cardWithFiles.querySelectorAll('.blank-prompt-pill')
      expect(pills).toHaveLength(2)
      expect(pills[0]?.textContent).toContain('先 30 秒摸排这批材料并给出推进方案')
      expect(pills[1]?.textContent).toContain('帮我梳理材料里的核心规范与缺口')

      // Clicking a quick-start prompt pill genuinely sends it immediately!
      pills[0]?.click()
      expect(sentPrompts).toEqual(['先 30 秒摸排这批材料并给出推进方案'])

      // Case B: Project with 0 files
      state.activeFiles = []
      const cardEmpty = workroomView.buildBlankProjectEmptyState()
      expect(cardEmpty.textContent).toContain('直接开始您的专属项目')
      expect(cardEmpty.textContent).not.toContain('空白项目已就绪')
      expect(cardEmpty.textContent).not.toContain('一并交给团队')
      expect(cardEmpty.querySelectorAll('.blank-workroom-tile')).toHaveLength(0)
      expect(cardEmpty.querySelectorAll('.blank-prompt-pill')).toHaveLength(2)
    } finally {
      env.restore()
    }
  })

  it('Fix 5: deduplicates returning-user Storefront CTAs (zero duplicate 新建项目 or 进入工作台 buttons)', () => {
    const env = installMiniEnv()
    try {
      const returningState = {
        isReturningUser: true,
        latestProject: { id: 'prj_latest', title: '智慧电网技术方案', status: 'in_progress' },
        recentProjects: [{ id: 'prj_latest', title: '智慧电网技术方案', status: 'in_progress' }],
        totalCount: 15,
      }

      // Headless view model keeps topbar free of duplicate 新建项目
      const vm = selectStorefrontViewModel({
        definition: BID_DELIVERY_RECIPE_V1,
        returningState,
      })
      expect(vm.nav.showNewProjectButton).toBe(false)
      expect(vm.hero.showNewProjectSecondary).toBe(true)
      expect(vm.hero.primaryAction.mode).toBe('resume')

      // Host DOM update keeps #btn-nav-new-project, #btn-resume-new-project, #btn-resume-workspace hidden
      const nav = new MiniElement('header')
      nav.className = 'sf-nav'
      const navNew = new MiniElement('button')
      navNew.id = 'btn-nav-new-project'
      navNew.textContent = '新建项目'
      const navWorkroom = new MiniElement('button')
      navWorkroom.id = 'btn-nav-workroom'
      navWorkroom.textContent = '进入工作间'
      nav.append(navNew, navWorkroom)

      const heroStart = new MiniElement('button')
      heroStart.id = 'btn-hero-start'
      const heroNew = new MiniElement('button')
      heroNew.id = 'btn-hero-new-project'
      heroNew.className = 'hidden'
      heroNew.textContent = '新建项目'
      const heroCases = new MiniElement('a')
      heroCases.id = 'btn-hero-cases'

      const resumeSec = new MiniElement('section')
      resumeSec.id = 'sf-resume-section'
      const resumeNew = new MiniElement('button')
      resumeNew.id = 'btn-resume-new-project'
      const resumeWs = new MiniElement('button')
      resumeWs.id = 'btn-resume-workspace'
      const resumeGrid = new MiniElement('div')
      resumeGrid.id = 'sf-resume-grid'
      resumeSec.append(resumeNew, resumeWs, resumeGrid)

      env.body.append(nav, heroStart, heroNew, heroCases, resumeSec)

      const engine = createStorefrontEngine({
        doc: env.doc,
        win: globalThis.window,
        definition: BID_DELIVERY_RECIPE_V1,
        bindShellEvents: false,
      })
      engine.updateReturningUserView({
        me: { authenticated: true },
        projects: [{ id: 'prj_latest', title: '智慧电网技术方案', status: 'in_progress', updatedAt: '2026-12-25T10:00:00Z' }],
        definition: BID_DELIVERY_RECIPE_V1,
      })

      expect(navNew.classList.contains('hidden')).toBe(true)
      expect(navWorkroom.textContent).toBe('进入工作台')
      expect(heroStart.textContent).toContain('继续上次项目：')
      expect(heroNew.classList.contains('hidden')).toBe(false)
      expect(resumeNew.classList.contains('hidden')).toBe(true)
      expect(resumeWs.classList.contains('hidden')).toBe(true)
      engine.destroy()
    } finally {
      env.restore()
    }
  })

  it('Atomic Elements Kit + Project Panorama: renders zero-compute 356-file dashboard & 0-file workflow steps purely from data', () => {
    const env = installMiniEnv()
    try {
      // 1. Standalone atomic elements are domain-agnostic & pure-data driven
      const kpi = createKpiStrip({
        doc: env.doc,
        items: [
          { label: '文件数', value: '356 份', sub: '6 个目录' },
          { label: '总体积', value: '248 MB', sub: '均值 712 KB' },
        ],
      })
      expect(kpi.querySelectorAll('.kit-kpi-tile')).toHaveLength(2)

      const stacked = createStackedBar({
        doc: env.doc,
        total: 10,
        segments: [
          { key: 'word', label: 'Word', value: 6, pct: 60 },
          { key: 'pdf', label: 'PDF', value: 4, pct: 40 },
        ],
      })
      expect(stacked.querySelectorAll('.kit-stacked-seg')).toHaveLength(2)
      expect(stacked.querySelectorAll('.kit-stacked-legend-chip')).toHaveLength(2)

      const bars = createBarList({
        doc: env.doc,
        title: '目录分布',
        items: [
          { label: '01_核心规范', value: 120, barPct: 100, statText: '120 份' },
          { label: '02_参考图纸', value: 40, barPct: 33, statText: '40 份', muted: true },
        ],
      })
      expect(bars.querySelectorAll('.kit-bar-row')).toHaveLength(2)
      expect(bars.querySelectorAll('.kit-bar-row.is-muted')).toHaveLength(1)

      const clickedActions: string[] = []
      const cards = createActionCards({
        doc: env.doc,
        title: '推荐行动',
        items: [
          { id: 'act-1', tag: '步骤一', heading: '快速摸排', description: '盘点结构', prompt: '开始摸排' },
        ],
        onAction: (it: { prompt: string }) => clickedActions.push(it.prompt),
      })
      cards.querySelector('#act-1')?.click()
      expect(clickedActions).toEqual(['开始摸排'])

      const steps = createWorkflowSteps({
        doc: env.doc,
        steps: [
          { no: '01', label: '拖入资料' },
          { no: '02', label: '智能摸排' },
        ],
      })
      expect(steps.querySelectorAll('.kit-wf-step')).toHaveLength(2)
      expect(steps.querySelectorAll('.kit-wf-arrow')).toHaveLength(1)

      // 2. Project Panorama with 356 nested inputs + archive package (single-root unwrapped!)
      const nestedFiles = [
        ...Array.from({ length: 180 }, (_, i) => ({
          id: `doc_${i}`,
          area: 'inputs',
          path: `inputs/项目资料总包/01_核心规范/技术要求_${i}.docx`,
          filename: `技术要求_${i}.docx`,
          bytes: 250_000,
        })),
        ...Array.from({ length: 120 }, (_, i) => ({
          id: `xls_${i}`,
          area: 'inputs',
          path: `inputs/项目资料总包/02_审查清单/审查表_${i}.xlsx`,
          filename: `审查表_${i}.xlsx`,
          bytes: 120_000,
        })),
        ...Array.from({ length: 55 }, (_, i) => ({
          id: `pdf_${i}`,
          area: 'inputs',
          path: `inputs/项目资料总包/03_接口标准/标准_${i}.pdf`,
          filename: `标准_${i}.pdf`,
          bytes: 800_000,
        })),
        {
          id: 'zip_1',
          area: 'inputs',
          path: 'inputs/项目资料总包/04_历史归档/历史备份全量包.zip',
          filename: '历史备份全量包.zip',
          bytes: 45_000_000,
        },
      ]
      const model = buildProjectOverviewModel(nestedFiles)
      expect(model.totalFiles).toBe(356)
      expect(model.sharedRoot).toBe('项目资料总包')
      expect(model.archiveCount).toBe(1)
      expect(model.folderBreakdown.some((f: { name: string }) => f.name === '01_核心规范')).toBe(true)

      const openedFiles: string[] = []
      const sentPrompts: string[] = []
      const panorama = createProjectPanorama({
        doc: env.doc,
        project: { id: 'prj_356', title: '356 份项目材料' },
        files: nestedFiles,
        isPreviewable: (f: { filename: string }) => !f.filename.endsWith('.zip'),
        onOpenFile: (f: { id: string }) => openedFiles.push(f.id),
        onQuickPrompt: (p: string) => sentPrompts.push(p),
      })
      expect(panorama.classList.contains('canvas-overview-dashboard')).toBe(true)
      expect(panorama.querySelector('#overview-format-bar')).toBeTruthy()
      expect(panorama.querySelector('#overview-folder-bars')).toBeTruthy()
      expect(panorama.textContent).toContain('自动跳过归档')
      expect(panorama.querySelectorAll('.kit-action-card')).toHaveLength(3)

      // Clicking a previewable notable file opens it; clicking an action card sends quick prompt
      panorama.querySelector('.overview-file-row.is-clickable')?.click()
      expect(openedFiles).toHaveLength(1)
      panorama.querySelector('#btn-overview-action-triage')?.click()
      expect(sentPrompts).toHaveLength(1)
      expect(sentPrompts[0]).toContain('30 秒摸排')

      // 3. Project Panorama with 0 files renders sleek 4-step workflow diagram
      const zeroView = createProjectPanorama({
        doc: env.doc,
        project: { id: 'prj_empty', title: '新工程' },
        files: [],
      })
      expect(zeroView.classList.contains('is-zero-files')).toBe(true)
      expect(zeroView.querySelectorAll('.kit-wf-step')).toHaveLength(4)
    } finally {
      env.restore()
    }
  })

  it('Editorial Markdown Chat Renderer: renders GFM tables, fenced code/tree blocks, headings & callouts with ZERO XSS', () => {
    const env = installMiniEnv()
    resetClientState()
    try {
      const md = [
        '### 1. 资料摸排结论',
        '',
        '| 目录 | 文件数 | 状态 |',
        '| --- | ---: | --- |',
        '| 核心规范 | 180 | 已就绪 |',
        '| 历史归档 | 1 | 自动跳过 |',
        '',
        '```text',
        'inputs/',
        '├── 01_核心规范/ (180)',
        '└── 02_审查清单/ (120)',
        '```',
        '',
        '> ⚠️ 注意：压缩包将自动跳过，避免干扰正文解析 <script>alert("xss")</script>',
      ].join('\n')

      const host = new MiniElement('div')
      renderFormattedText(host, md)
      expect(host.querySelector('.msg-heading.msg-h4')?.textContent).toBe('1. 资料摸排结论')
      expect(host.querySelectorAll('.msg-md-table th')).toHaveLength(3)
      expect(host.querySelectorAll('.msg-md-table tbody tr')).toHaveLength(2)
      expect(host.querySelector('pre.msg-code-pre')?.textContent).toContain('├── 01_核心规范/')
      const callout = host.querySelector('.msg-quote-block.tone-warn')
      expect(callout).toBeTruthy()
      // XSS payload stays inert literal text — zero <script> element created!
      expect(host.querySelector('script')).toBeNull()
      expect(callout?.textContent).toContain('<script>alert("xss")</script>')
    } finally {
      env.restore()
    }
  })

  it('guarantees ZERO raw innerHTML XSS across all edited UI declutter & atomic kit modules and preserves backward-compat DOM IDs', async () => {
    const editedJsFiles = [
      'sheet-canvas-viewer.js',
      'modules/workspace-canvas.js',
      'kit/preview-switcher-kit.js',
      'kit/storefront-engine.js',
      'kit/elements/kpi-strip.js',
      'kit/elements/stacked-bar.js',
      'kit/elements/bar-list.js',
      'kit/elements/action-cards.js',
      'kit/elements/workflow-steps.js',
      'kit/elements/project-panorama.js',
      'views/shell-ui.js',
      'views/workroom-view.js',
      'views/welcome-view.js',
      'views/project-session.js',
    ]
    for (const rel of editedJsFiles) {
      const src = await readFile(path.join(WEB_DIR, rel), 'utf8')
      expect(src, `${rel} must not assign .innerHTML`).not.toMatch(/\.innerHTML\s*=/)
      expect(src, `${rel} must not assign .outerHTML`).not.toMatch(/\.outerHTML\s*=/)
      expect(src, `${rel} must not call insertAdjacentHTML`).not.toMatch(/insertAdjacentHTML/)
      if (rel.startsWith('kit/elements/')) {
        expect(src, `${rel} must remain recipe-agnostic`).not.toMatch(/bid-delivery-v1|finance-copilot-v1|supply-ops-v1/)
      }
    }

    const indexHtml = await readFile(path.join(WEB_DIR, 'index.html'), 'utf8')
    for (const id of [
      'btn-quick-upload',
      'btn-back-storefront',
      'btn-drawer-back-storefront',
      'btn-nav-new-project',
      'btn-nav-workroom',
      'btn-hero-start',
      'btn-hero-new-project',
      'btn-resume-new-project',
      'btn-resume-workspace',
      'workroom-phase-text',
      'canvas-project-tabs',
      'workspace-canvas-stage',
    ]) {
      expect(indexHtml, `index.html must preserve id="${id}"`).toContain(`id="${id}"`)
    }
  })
})
