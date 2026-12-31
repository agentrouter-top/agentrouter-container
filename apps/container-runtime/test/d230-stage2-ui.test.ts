import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CardResponseInputSchema } from '@agentrouter-top/container-protocol'
// @ts-expect-error Untyped browser ESM module
import { createS2dStream } from '../web/features/v5-stream/s2d-stream.js'
import {
  QA_DRAFT_STORAGE_KEY,
  clearQaDraft,
  hasUnfinishedQaDraft,
  listUnfinishedQaDraftKeys,
  loadQaDraft,
  saveQaDraft,
  // @ts-expect-error Untyped browser ESM module
} from '../web/features/v5-stream/qa-draft-store.js'
// @ts-expect-error Untyped browser ESM module
import { createV6ShellController } from '../web/features/v6-shell/index.js'
// @ts-expect-error Untyped browser ESM module
import { state } from '../web/modules/state.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '../web')

class FakeText {
  nodeType = 3
  textContent: string
  parentNode: FakeEl | null = null
  constructor(t: string) { this.textContent = String(t) }
}

class FakeClassList {
  private set = new Set<string>()
  sync(s: string) { this.set = new Set(String(s || '').split(/\s+/).filter(Boolean)) }
  add(...ts: string[]) { ts.forEach((x) => x && this.set.add(x)) }
  remove(...ts: string[]) { ts.forEach((x) => this.set.delete(x)) }
  toggle(t: string, f?: boolean) { const n = f !== undefined ? Boolean(f) : !this.set.has(t); if (n) this.set.add(t); else this.set.delete(t); return n }
  contains(t: string) { return this.set.has(t) }
  toString() { return [...this.set].join(' ') }
}

class FakeEl {
  nodeType = 1
  tagName: string
  id = ''; type = ''; value = ''; placeholder = ''; title = ''; name = ''; href = ''; rows = 1
  hidden = false; disabled = false; focused = false; scrolledIntoView = false
  scrollTop = 0; scrollHeight = 200; clientHeight = 200; offsetHeight = 20
  style: Record<string, unknown> & { setProperty: (k: string, v: string) => void } = {
    setProperty(k: string, v: string) { (this as Record<string, unknown>)[k] = v },
  }
  dataset: Record<string, string> = {}
  attrs = new Map<string, string>()
  children: Array<FakeEl | FakeText> = []
  parentNode: FakeEl | null = null
  listeners = new Map<string, Array<(e: unknown) => void>>()
  classList = new FakeClassList()
  constructor(tag: string) { this.tagName = tag.toUpperCase() }
  get childNodes() { return this.children }
  get className() { return this.classList.toString() }
  set className(v: string) { this.classList.sync(v) }
  get textContent(): string { return this.children.map((c) => c.textContent).join('') }
  set textContent(v: string) { this.children = []; if (v != null && v !== '') this.appendChild(new FakeText(String(v))) }
  private detach(n: FakeEl | FakeText) {
    if (n.parentNode) { const i = n.parentNode.children.indexOf(n); if (i >= 0) n.parentNode.children.splice(i, 1) }
  }
  appendChild<T extends FakeEl | FakeText>(n: T): T { this.detach(n); n.parentNode = this; this.children.push(n); return n }
  insertBefore<T extends FakeEl | FakeText>(n: T, ref: FakeEl | FakeText | null): T {
    this.detach(n); n.parentNode = this
    const idx = ref ? this.children.indexOf(ref) : -1
    if (idx >= 0) this.children.splice(idx, 0, n); else this.children.push(n)
    return n
  }
  removeChild<T extends FakeEl | FakeText>(n: T): T { this.detach(n); n.parentNode = null; return n }
  append(...ns: Array<FakeEl | FakeText | string>) { ns.forEach((n) => this.appendChild(typeof n === 'string' ? new FakeText(n) : n)) }
  replaceChildren(...ns: Array<FakeEl | FakeText | string>) { this.children.forEach((c) => { c.parentNode = null }); this.children = []; this.append(...ns) }
  remove() { this.detach(this); this.parentNode = null }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v))
    if (k === 'id') this.id = String(v)
    if (k === 'class') this.className = String(v)
    if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())] = String(v)
  }
  getAttribute(k: string) { return this.attrs.get(k) ?? null }
  removeAttribute(k: string) { this.attrs.delete(k) }
  addEventListener(t: string, fn: (e: unknown) => void) { const a = this.listeners.get(t) ?? []; a.push(fn); this.listeners.set(t, a) }
  removeEventListener(t: string, fn: (e: unknown) => void) { this.listeners.set(t, (this.listeners.get(t) ?? []).filter((x) => x !== fn)) }
  dispatchEvent(e: Record<string, unknown>) {
    let defaultPrevented = false
    const p = { target: this, currentTarget: this, get defaultPrevented() { return defaultPrevented }, preventDefault: () => { defaultPrevented = true }, stopPropagation: () => {}, ...e }
    ;[...(this.listeners.get(String(e.type || '')) ?? [])].forEach((fn) => fn(p))
    return !defaultPrevented
  }
  click() { if (!this.disabled) this.dispatchEvent({ type: 'click' }) }
  focus() { this.focused = true }
  scrollIntoView() { this.scrolledIntoView = true }
  getBoundingClientRect() { return { left: 120, top: 180, right: 260, bottom: 204, width: 140, height: 24 } }
  matches(sel: string): boolean {
    const parts = sel.split(',').map((s) => s.trim()).filter(Boolean)
    if (parts.length > 1) return parts.some((p) => this.matches(p))
    if (sel.startsWith('#')) return this.id === sel.slice(1)
    if (sel.startsWith('.')) return this.classList.contains(sel.slice(1))
    const eq = sel.match(/^\[([a-z0-9-]+)="([^"]*)"\]$/i)
    if (eq) {
      const a = eq[1]!
      return a.startsWith('data-')
        ? this.dataset[a.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] === eq[2] || this.attrs.get(a) === eq[2]
        : this.attrs.get(a) === eq[2]
    }
    const has = sel.match(/^\[([a-z0-9-]+)\]$/i)
    if (has) {
      const a = has[1]!
      return a.startsWith('data-')
        ? this.dataset[a.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] !== undefined || this.attrs.has(a)
        : this.attrs.has(a)
    }
    return this.tagName.toLowerCase() === sel.toLowerCase()
  }
  querySelectorAll(sel: string): FakeEl[] {
    const out: FakeEl[] = []
    const walk = (n: FakeEl) => { for (const c of n.children) if (c instanceof FakeEl) { if (c.matches(sel)) out.push(c); walk(c) } }
    walk(this); return out
  }
  querySelector(sel: string): FakeEl | null { return this.querySelectorAll(sel)[0] ?? null }
}

function createStage2Env() {
  const storageMap = new Map<string, string>()
  const docL = new Map<string, Array<(e: unknown) => void>>()
  const winL = new Map<string, Array<(e: unknown) => void>>()
  const dispatched: Array<{ type: string; detail?: unknown }> = []

  const documentElement = new FakeEl('html'); documentElement.setAttribute('data-skin', 'v6-white')
  const body = new FakeEl('body')
  const app = new FakeEl('div'); app.id = 'app'; app.className = 'v5-shell-active'
  const mounts = new FakeEl('div'); mounts.id = 'v5-workroom-mounts'
  const shellRoot = new FakeEl('div'); shellRoot.id = 'v5-shell-root'
  const mainViewport = new FakeEl('div'); mainViewport.id = 'v5-shell-main-viewport'
  const toastHost = new FakeEl('div'); toastHost.id = 'v5-shell-toast-host'
  mainViewport.appendChild(toastHost); shellRoot.appendChild(mainViewport)

  const streamRoot = new FakeEl('div'); streamRoot.id = 'v5-stream-root'
  const streamMount = new FakeEl('div'); streamMount.id = 'v5-s2d-stream-mount'
  const composerInput = new FakeEl('textarea'); composerInput.id = 'v5-c3-input'
  streamRoot.append(streamMount, composerInput)
  mounts.append(shellRoot, streamRoot); app.appendChild(mounts); body.appendChild(app)

  const doc = {
    documentElement, body,
    createElement: (t: string) => new FakeEl(t),
    createElementNS: (_ns: string, t: string) => new FakeEl(t),
    createDocumentFragment: () => new FakeEl('#fragment'),
    createTextNode: (t: string) => new FakeText(t),
    getElementById: (id: string) => (id === 'app' ? app : body.querySelector(`#${id}`)),
    querySelector: (sel: string) => body.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
    addEventListener: (t: string, fn: (e: unknown) => void) => { const a = docL.get(t) ?? []; a.push(fn); docL.set(t, a) },
    removeEventListener: (t: string, fn: (e: unknown) => void) => { docL.set(t, (docL.get(t) ?? []).filter((x) => x !== fn)) },
    dispatchEvent: (e: Record<string, unknown>) => {
      let defaultPrevented = false
      const payload = { get defaultPrevented() { return defaultPrevented }, preventDefault: () => { defaultPrevented = true }, ...e }
      ;(docL.get(String(e.type)) ?? []).forEach((fn) => fn(payload))
      return !defaultPrevented
    },
  }
  const storage = {
    getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
    setItem: (k: string, v: string) => {
      storageMap.set(k, String(v))
    },
    removeItem: (k: string) => {
      storageMap.delete(k)
    },
    clear: () => storageMap.clear(),
  }
  const win = {
    innerWidth: 1440,
    innerHeight: 900,
    localStorage: storage,
    navigator: { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } },
    addEventListener: (t: string, fn: (e: unknown) => void) => {
      const a = winL.get(t) ?? []
      a.push(fn)
      winL.set(t, a)
    },
    removeEventListener: (t: string, fn: (e: unknown) => void) => {
      winL.set(
        t,
        (winL.get(t) ?? []).filter((x) => x !== fn),
      )
    },
    dispatchEvent: (e: Record<string, unknown>) => {
      dispatched.push({ type: String(e.type || ''), detail: e.detail })
      ;(winL.get(String(e.type || '')) ?? []).forEach((fn) => fn(e))
      return true
    },
  }
  return { doc, win, body, streamRoot, streamMount, storage, dispatched }
}

function resetState() {
  state.layer = 'workroom'
  state.definition = { id: 'generic-v1', displayName: '小书桌', canvasPolicy: { storefrontEnabled: true } }
  state.me = { authenticated: true, name: '林总', subject: 'usr_lin', isGuest: false }
  state.projects = [
    { id: 'space_a', title: '华东园区交付空间', kind: 'space', status: 'active', fileCount: 2 },
    { id: 'space_b', title: '华南智算投标空间', kind: 'space', status: 'active', fileCount: 1 },
  ]
  state.activeProjectId = 'space_a'
  state.chatProjectId = 'space_a'
  state.previewProjectId = 'space_a'
  state.activeProject = state.projects[0]
  state.previewProject = state.projects[0]
  state.activeSpace = 'repo'
  state.activeFiles = []
  state.previewFiles = []
  state.previewArtifacts = []
  state.events = []
  state.backgroundTasks = []
  state.crossProjectNotifications = []
  state.studioStatus = { state: 'idle', specialists: [] }
  state.pendingDecisions = null
}

describe('D2.30 Stage 2 UI Contracts: Decision Forms, Line Citations, Pending Bell & Off-Screen Locator Dock', () => {
  beforeEach(() => resetState())
  afterEach(() => vi.restoreAllMocks())

  it('1. persists qa_stepper drafts across space switches, shares draft across 逐项回答/一页确认 toggle, clears on submit, and separates instant → vs confirm ○ semantics', async () => {
    const env = createStage2Env()
    const cardResponses: Array<{ cardId: string; payload: Record<string, unknown> }> = []
    const quickReplies: string[] = []

    const stream = createS2dStream({
      mountEl: env.streamMount,
      offscreenHostEl: env.streamRoot,
      doc: env.doc,
      win: env.win,
      storageOverride: env.storage,
      onRespondCard: async (cardId: string, payload: Record<string, unknown>) => {
        cardResponses.push({ cardId, payload })
      },
      onQuickOptionSelect: async (text: string) => {
        quickReplies.push(text)
      },
    })!

    const qaCardEvent = {
      seq: 2,
      createdAt: '2026-12-31T08:00:00.000Z',
      actor: { role: 'agent' },
      payload: {
        kind: 'card',
        cardId: 'crd_qa_draft_1',
        status: 'open',
        card: {
          type: 'clarification_form',
          title: '补充项目口径',
          fields: [
            {
              id: 'scope',
              label: '优先输出范围',
              type: 'select',
              required: true,
              options: [
                { value: 'full', label: '全本方案' },
                { value: 'outline', label: '核心大纲' },
              ],
            },
            {
              id: 'deadline',
              label: '期望交付日期',
              type: 'text',
              required: true,
            },
          ],
        },
      },
    }
    const instantGateEvent = {
      seq: 3,
      createdAt: '2026-12-31T08:00:01.000Z',
      actor: { role: 'agent' },
      payload: {
        kind: 'card',
        cardId: 'crd_instant_gate',
        status: 'open',
        card: {
          type: 'approval_gate',
          title: '审批执行大纲',
          summary: '直接批准进入编制',
          scopeItems: [{ label: '大纲编制' }],
        },
      },
    }
    const confirmChoiceEvent = {
      seq: 4,
      createdAt: '2026-12-31T08:00:02.000Z',
      actor: { role: 'agent' },
      payload: {
        kind: 'card',
        cardId: 'crd_confirm_choice',
        status: 'open',
        card: {
          type: 'option_list',
          title: '确认归档策略',
          confirmBeforeSubmit: true,
          options: [
            { id: 'keep_all', label: '保留所有历史版本' },
            { id: 'archive_old', label: '仅保留最新定稿' },
          ],
        },
      },
    }

    const spaceAEvents = [
      { seq: 1, createdAt: '2026-12-31T07:59:59.000Z', actor: { role: 'customer' }, payload: { kind: 'text', body: '启动方案编写' } },
      qaCardEvent,
      instantGateEvent,
      confirmChoiceEvent,
    ]
    stream.sync({ projectId: 'space_a', projectTitle: '华东园区交付空间', events: spaceAEvents })

    // 1a. Multi-step QA stepper: select Q1, switch to `一页确认` (never submits!), fill Q2, verify shared draft persisted
    const stepper = env.streamMount.querySelector('[data-card-id="crd_qa_draft_1"]')!
    expect(stepper.querySelector('[data-qa-layout="step"]')?.textContent).toBe('逐项回答')
    expect(stepper.querySelector('[data-qa-layout="all"]')?.textContent).toBe('一页确认')
    stepper.querySelectorAll('.v5-qa-opt')[0]!.click()
    expect(cardResponses).toHaveLength(0)

    // Switch layout to 一页确认 -> shares Q1 selection without submitting
    stepper.querySelector('[data-qa-layout="all"]')!.click()
    expect(cardResponses).toHaveLength(0)
    expect(stepper.dataset.qaLayoutMode).toBe('all')
    expect(stepper.querySelectorAll('.v5-qa-all-item')).toHaveLength(2)
    expect(stepper.querySelectorAll('.v5-qa-opt')[0]!.classList.contains('is-selected')).toBe(true)

    const q2Input = stepper.querySelector('[data-qa-field-id="deadline"]')!
    q2Input.value = '本周五 18:00'
    q2Input.dispatchEvent({ type: 'input' })

    // Draft is saved in localStorage under ar_v6_qa_drafts_v1
    expect(env.storage.getItem(QA_DRAFT_STORAGE_KEY)).toBeTruthy()
    expect(hasUnfinishedQaDraft('space_a', 'crd_qa_draft_1', env.storage)).toBe(true)
    expect(listUnfinishedQaDraftKeys(env.storage)).toContain('space_a::crd_qa_draft_1')
    const saved = loadQaDraft('space_a', 'crd_qa_draft_1', env.storage)!
    expect(saved.layoutMode).toBe('all')
    expect(saved.answers.scope?.selectedValues).toEqual(['full'])
    expect(saved.answers.deadline?.customText).toBe('本周五 18:00')

    // 1b. Switch away to space_b (resets DOM & in-memory state), then return to space_a -> draft restored automatically!
    stream.sync({
      projectId: 'space_b',
      projectTitle: '华南智算投标空间',
      events: [{ seq: 1, createdAt: '2026-12-31T08:01:00.000Z', actor: { role: 'customer' }, payload: { kind: 'text', body: '另一个空间' } }],
    })
    stream.sync({ projectId: 'space_a', projectTitle: '华东园区交付空间', events: spaceAEvents })

    const restoredStepper = env.streamMount.querySelector('[data-card-id="crd_qa_draft_1"]')!
    expect(restoredStepper.dataset.qaLayoutMode).toBe('all')
    expect(restoredStepper.querySelectorAll('.v5-qa-opt')[0]!.classList.contains('is-selected')).toBe(true)
    expect(restoredStepper.querySelector('[data-qa-field-id="deadline"]')?.value).toBe('本周五 18:00')

    // Toggle back to `逐项回答` -> still preserves Q1 & Q2 answers without submitting
    restoredStepper.querySelector('[data-qa-layout="step"]')!.click()
    expect(cardResponses).toHaveLength(0)
    expect(restoredStepper.dataset.qaLayoutMode).toBe('step')
    expect(restoredStepper.querySelectorAll('.v5-qa-opt')[0]!.classList.contains('is-selected')).toBe(true)
    restoredStepper.querySelector('[data-qa-action="next"]')!.click()
    expect(restoredStepper.querySelector('[data-qa-field-id="deadline"]')?.value).toBe('本周五 18:00')

    // Submit -> Zod-valid payload, clears draft immediately, collapses to crisp 1-line ✓ strip with ZERO edit/re-choose buttons
    restoredStepper.querySelector('[data-qa-action="submit"]')!.click()
    await Promise.resolve()
    await Promise.resolve()
    expect(cardResponses).toHaveLength(1)
    expect(CardResponseInputSchema.parse(cardResponses[0]!.payload)).toMatchObject({
      action: 'submit',
      values: { scope: 'full', deadline: '本周五 18:00' },
    })
    expect(hasUnfinishedQaDraft('space_a', 'crd_qa_draft_1', env.storage)).toBe(false)
    expect(restoredStepper.classList.contains('v5-decision-confirmed')).toBe(true)
    expect(restoredStepper.textContent).toContain('✓')
    expect(restoredStepper.textContent).toContain('已确认：')
    expect(restoredStepper.textContent).not.toContain('更改')
    expect(restoredStepper.textContent).not.toContain('重新选择')
    expect(restoredStepper.querySelectorAll('button')).toHaveLength(0)

    // 1c. Instant-execute strip keeps `→` and executes immediately on click
    const instantStrip = env.streamMount.querySelector('[data-card-id="crd_instant_gate"]')!
    expect(instantStrip.dataset.choiceSemantics).toBe('instant')
    expect(instantStrip.querySelector('.v5-dec-arrow')?.textContent).toBe('→')
    expect(instantStrip.querySelector('.v5-dec-circle')).toBeNull()
    instantStrip.querySelector('.v5-dec-item')!.click()
    await Promise.resolve()
    expect(cardResponses).toHaveLength(2)
    expect(cardResponses[1]!.cardId).toBe('crd_instant_gate')
    expect(instantStrip.classList.contains('v5-decision-confirmed')).toBe(true)
    expect(instantStrip.querySelectorAll('button')).toHaveLength(0)

    // 1d. Confirm-submit strip renders radio circle `○` (NO `→`) + `确认提交` button; clicking selects without submitting!
    const confirmStrip = env.streamMount.querySelector('[data-card-id="crd_confirm_choice"]')!
    expect(confirmStrip.dataset.choiceSemantics).toBe('confirm')
    expect(confirmStrip.querySelector('.v5-dec-arrow')).toBeNull()
    expect(confirmStrip.querySelector('.v5-dec-circle')?.textContent).toBe('○')
    const confirmBtnBefore = confirmStrip.querySelector('[data-decision-action="confirm-submit"]')!
    expect(confirmBtnBefore.disabled).toBe(true)

    confirmStrip.querySelectorAll('.v5-dec-item')[1]!.click()
    expect(cardResponses).toHaveLength(2) // Did NOT submit prematurely!
    expect(confirmStrip.querySelectorAll('.v5-dec-circle')[1]?.textContent).toBe('✓')
    const confirmBtnAfter = confirmStrip.querySelector('[data-decision-action="confirm-submit"]')!
    expect(confirmBtnAfter.disabled).toBe(false)

    confirmBtnAfter.click()
    await Promise.resolve()
    expect(cardResponses).toHaveLength(3)
    expect(cardResponses[2]).toEqual({
      cardId: 'crd_confirm_choice',
      payload: { action: 'submit', values: { selection: 'archive_old' }, comment: '仅保留最新定稿' },
    })
    expect(confirmStrip.classList.contains('v5-decision-confirmed')).toBe(true)
    expect(confirmStrip.textContent).toContain('已确认：仅保留最新定稿')
    expect(confirmStrip.querySelectorAll('button')).toHaveLength(0)

    expect(quickReplies).toEqual([])
    stream.destroy()
  })

  it('2. renders zero citation pills on ordinary text, opens single popover for Markdown & CSV table citations, fires ar:open-preview-drawer, and dismisses via Esc & backdrop', async () => {
    const env = createStage2Env()
    const openedDrawer: Array<Record<string, unknown>> = []
    const fetchFileLines = vi.fn(async (_pid: string, fileId: string, q: Record<string, unknown>) => {
      if (fileId === 'fil_md_spec') {
        return {
          fileId,
          filename: '技术规格.md',
          path: 'inputs/技术规格.md',
          startLine: 2,
          endLine: 3,
          totalLines: 10,
          lines: ['设计 PUE <= 1.15', '单柜功率 40kW'],
        }
      }
      if (fileId === 'fil_csv_good') {
        return {
          fileId,
          filename: '报价清单.csv',
          path: 'inputs/报价清单.csv',
          startLine: 3,
          endLine: 4,
          totalLines: 10,
          headerLine: 1,
          headerText: '分项名称,数量,金额',
          lines: ['"液冷机柜,核心型",12,1800000', '配电列头柜,4,420000'],
        }
      }
      return {
        fileId,
        filename: '破损表.csv',
        path: 'inputs/破损表.csv',
        startLine: Number(q.startLine || 2),
        endLine: Number(q.endLine || 2),
        totalLines: 5,
        headerLine: 1,
        headerText: '列A,列B,列C',
        lines: ['缺少列的行'],
      }
    })

    const stream = createS2dStream({
      mountEl: env.streamMount,
      offscreenHostEl: env.streamRoot,
      doc: env.doc,
      win: env.win,
      storageOverride: env.storage,
      fetchFileLines,
      onOpenFileDrawer: (detail: Record<string, unknown>) => openedDrawer.push(detail),
    })!

    stream.sync({
      projectId: 'space_a',
      projectTitle: '华东园区交付空间',
      events: [
        { seq: 1, createdAt: '2026-12-31T08:10:00.000Z', actor: { role: 'customer' }, payload: { kind: 'text', body: '普通问候' } },
        { seq: 2, createdAt: '2026-12-31T08:10:02.000Z', actor: { role: 'agent' }, payload: { kind: 'text', body: '你好，这是一条没有来源引用的普通答复。' } },
        { seq: 3, createdAt: '2026-12-31T08:11:00.000Z', actor: { role: 'customer' }, payload: { kind: 'text', body: '核对液冷参数和报价' } },
        {
          seq: 4,
          createdAt: '2026-12-31T08:11:05.000Z',
          actor: { role: 'agent' },
          payload: {
            kind: 'text',
            body: '已从原始规范与报价清单中核对完毕。',
            citations: [
              { fileId: 'fil_md_spec', filename: '技术规格.md', startLine: 2, endLine: 3 },
              { fileId: 'fil_csv_good', filename: '报价清单.csv', startLine: 3, endLine: 4, headerLine: 1 },
              { fileId: 'fil_csv_bad', filename: '破损表.csv', startLine: 2, endLine: 2, headerLine: 1 },
              // Invalid citation (endLine < startLine) MUST be dropped silently
              { fileId: 'fil_invalid', filename: '无效.md', startLine: 5, endLine: 2 },
            ],
          },
        },
      ],
    })

    // Ordinary text turn renders ZERO citation pills; cited turn renders strictly 3 valid pills
    const agentMsgs = env.streamMount.querySelectorAll('.v6-agent-msg')
    expect(agentMsgs).toHaveLength(2)
    expect(agentMsgs[0]!.querySelectorAll('.v6-cite-pill')).toHaveLength(0)
    const pills = agentMsgs[1]!.querySelectorAll('.v6-cite-pill')
    expect(pills).toHaveLength(3)

    // Click Markdown pill -> fetches lines & renders single blockquote popover
    pills[0]!.click()
    await Promise.resolve()
    await Promise.resolve()
    expect(fetchFileLines).toHaveBeenCalledWith('space_a', 'fil_md_spec', { startLine: 2, endLine: 3 })
    expect(env.body.querySelectorAll('.v6-cite-peek')).toHaveLength(1)
    const mdPop = env.body.querySelector('.v6-cite-peek')!
    expect(mdPop.textContent).toContain('技术规格.md')
    expect(mdPop.textContent).toContain('第 2–3 行')
    expect(mdPop.querySelector('blockquote')).not.toBeNull()
    expect(mdPop.textContent).toContain('设计 PUE <= 1.15')

    // Click [打开原件] -> closes popover and opens preview drawer with source: 'chat'
    mdPop.querySelector('[data-action="open-citation-source"]')!.click()
    expect(env.body.querySelectorAll('.v6-cite-peek')).toHaveLength(0)
    expect(openedDrawer).toHaveLength(1)
    expect(openedDrawer[0]).toMatchObject({
      projectId: 'space_a',
      fileId: 'fil_md_spec',
      filename: '技术规格.md',
      mode: 'read',
      source: 'chat',
      startLine: 2,
      endLine: 3,
    })

    // Click CSV pill -> replaces popover (strictly 1!) and renders structured table with quoted comma intact
    pills[1]!.click()
    await Promise.resolve()
    await Promise.resolve()
    expect(env.body.querySelectorAll('.v6-cite-peek')).toHaveLength(1)
    const csvPop = env.body.querySelector('.v6-cite-peek')!
    const table = csvPop.querySelector('table')
    expect(table).not.toBeNull()
    expect(table!.textContent).toContain('分项名称')
    expect(table!.textContent).toContain('液冷机柜,核心型')
    expect(table!.textContent).toContain('1800000')

    // Click malformed CSV pill while previous is open -> still strictly 1 popover, falls back cleanly to <blockquote>
    pills[2]!.click()
    await Promise.resolve()
    await Promise.resolve()
    expect(env.body.querySelectorAll('.v6-cite-peek')).toHaveLength(1)
    const badPop = env.body.querySelector('.v6-cite-peek')!
    expect(badPop.querySelector('table')).toBeNull()
    expect(badPop.querySelector('blockquote')).not.toBeNull()

    // Dismiss via Escape
    env.doc.dispatchEvent({ type: 'keydown', key: 'Escape' })
    expect(env.body.querySelectorAll('.v6-cite-peek')).toHaveLength(0)

    // Re-open & dismiss via backdrop click
    pills[0]!.click()
    await Promise.resolve()
    await Promise.resolve()
    expect(env.body.querySelectorAll('.v6-cite-peek')).toHaveLength(1)
    env.body.querySelector('.v6-cite-peek-backdrop')!.click()
    expect(env.body.querySelectorAll('.v6-cite-peek')).toHaveLength(0)

    stream.destroy()
  })

  it('3. top-right Pending-Decision Bell counts ONLY open human decisions, shows 草稿未提交 badge, and jumps/focuses target card across spaces', async () => {
    const env = createStage2Env()
    const openedProjects: string[] = []

    // Seed background tasks, cross-project info notifications, and ordinary text/receipt events -> bell stays at 0!
    state.backgroundTasks = [{ name: '后台扫描中', state: 'running', summary: '扫描 4 份文档' }]
    state.crossProjectNotifications = [{ id: 'n1', projectId: 'space_b', summary: '后台整理已完成', read: false }]
    state.events = [
      { seq: 1, actor: { role: 'customer' }, payload: { kind: 'text', body: '已上传', meta: { eventKind: 'materials_landed' } } },
      { seq: 2, actor: { role: 'agent' }, payload: { kind: 'text', body: '已收到资料' } },
    ]
    state.pendingDecisions = []

    // Pre-place target card node inside streamMount to verify scroll/focus jump
    const targetCardNode = env.doc.createElement('div')
    targetCardNode.setAttribute('data-card-id', 'crd_cross_b')
    const targetFocusBtn = env.doc.createElement('button')
    targetCardNode.appendChild(targetFocusBtn)
    env.streamMount.appendChild(targetCardNode)

    // Save an unfinished local QA draft for space_b::crd_cross_b
    saveQaDraft('space_b', 'crd_cross_b', { currentIdx: 1, layoutMode: 'step', answers: { q1: { selectedValues: ['a'], customText: '' } } }, env.storage)

    const ctrl = createV6ShellController(
      {
        v5Shell: { sync: vi.fn(), renderPersonalSpaceInto: vi.fn() },
        openProject: async (pid: string) => {
          openedProjects.push(pid)
          state.activeProjectId = pid
          state.chatProjectId = pid
        },
      },
      { doc: env.doc, win: env.win, storageOverride: env.storage, autoFetchPendingDecisions: false },
    )
    ctrl.mount()

    // With 0 open decisions (even with running background tasks & unread info notifications), bell has ZERO red badge!
    const bellZero = env.doc.getElementById('v6-btn-pending-bell')!
    expect(bellZero).not.toBeNull()
    expect(bellZero.dataset.pendingCount).toBe('0')
    expect(env.doc.getElementById('v6-pending-bell-badge')).toBeNull()
    // D2.30 topbar keeps ONLY pending bell in topbar right (zero #v6-btn-tasks / #v6-btn-files-drawer)
    expect(env.doc.getElementById('v6-btn-tasks')).toBeNull()
    expect(env.doc.getElementById('v6-btn-files-drawer')).toBeNull()

    // Populate 2 real pending decisions across spaces
    state.pendingDecisions = [
      {
        cardId: 'crd_cross_b',
        projectId: 'space_b',
        projectTitle: '华南智算投标空间',
        cardType: 'clarification_form',
        title: '确认液冷架构参数',
        summary: '还有 2 个问题待确认',
        seq: 8,
        createdAt: '2026-12-31T08:15:00.000Z',
      },
      {
        cardId: 'crd_local_a',
        projectId: 'space_a',
        projectTitle: '华东园区交付空间',
        cardType: 'approval_gate',
        title: '批准初稿编制计划',
        summary: '按三章结构输出',
        seq: 5,
        createdAt: '2026-12-31T08:14:00.000Z',
      },
    ]
    ctrl.sync()

    const bellTwo = env.doc.getElementById('v6-btn-pending-bell')!
    expect(bellTwo.dataset.pendingCount).toBe('2')
    expect(env.doc.getElementById('v6-pending-bell-badge')?.textContent).toBe('2')

    // Click bell -> opens #v6-popover-pending with ONLY the 2 decisions + `草稿未提交` badge on crd_cross_b
    bellTwo.click()
    const popover = env.doc.getElementById('v6-popover-pending')!
    expect(popover).not.toBeNull()
    const items = popover.querySelectorAll('.v6-pending-item')
    expect(items).toHaveLength(2)
    expect(items[0]!.textContent).toContain('华南智算投标空间')
    expect(items[0]!.textContent).toContain('确认液冷架构参数')
    expect(items[0]!.textContent).toContain('草稿未提交')
    expect(items[1]!.textContent).not.toContain('草稿未提交')
    expect(popover.textContent).not.toContain('后台扫描中')
    expect(popover.textContent).not.toContain('后台整理已完成')

    // Click cross-space pending item -> switches space & scrolls/focuses target card immediately!
    items[0]!.click()
    await Promise.resolve()
    await Promise.resolve()
    expect(openedProjects).toEqual(['space_b'])
    expect(targetCardNode.scrolledIntoView).toBe(true)
    expect(targetCardNode.classList.contains('is-pending-focus-flash')).toBe(true)
    expect(targetFocusBtn.focused).toBe(true)

    clearQaDraft('space_b', 'crd_cross_b', env.storage)
    ctrl.destroy()
  })

  it('4. off-screen new-activity locator dock appears when scrolled up >96px on incoming messages/receipts and dismisses on click or manual scroll-to-bottom', () => {
    const env = createStage2Env()
    const stream = createS2dStream({
      mountEl: env.streamMount,
      offscreenHostEl: env.streamRoot,
      doc: env.doc,
      win: env.win,
      storageOverride: env.storage,
    })!

    // Initial hydration at bottom -> dock stays hidden
    env.streamMount.clientHeight = 500
    env.streamMount.scrollHeight = 1200
    env.streamMount.scrollTop = 700
    const evts = [
      { seq: 1, createdAt: '2026-12-31T08:20:00.000Z', actor: { role: 'customer' }, payload: { kind: 'text', body: '第一条历史消息' } },
      { seq: 2, createdAt: '2026-12-31T08:20:05.000Z', actor: { role: 'agent' }, payload: { kind: 'text', body: '第一条答复' } },
    ]
    stream.sync({ projectId: 'space_a', projectTitle: '华东园区交付空间', events: evts })
    const dockEl = env.doc.getElementById('v6-offscreen-signal-dock')!
    expect(dockEl).not.toBeNull()
    expect(dockEl.classList.contains('hidden')).toBe(true)

    // User scrolls UP reading history (distance = 1200 - 300 - 500 = 400 > 96)
    env.streamMount.scrollTop = 300

    // New agent reply arrives at bottom while scrolled up -> does NOT hijack scrollTop; reveals quiet locator dock!
    env.streamMount.scrollHeight = 1500
    const evts2 = [
      ...evts,
      { seq: 3, createdAt: '2026-12-31T08:21:00.000Z', actor: { role: 'agent' }, payload: { kind: 'text', body: '新的回复消息到达底部' } },
    ]
    stream.sync({ projectId: 'space_a', projectTitle: '华东园区交付空间', events: evts2 })
    expect(env.streamMount.scrollTop).toBe(300)
    expect(dockEl.classList.contains('hidden')).toBe(false)
    expect(dockEl.textContent).toContain('新动态 · 查看这条消息 ↓')

    // Click locator dock -> scrolls to bottom and dismisses
    dockEl.querySelector('[data-action="locate-latest"]')!.click()
    expect(env.streamMount.scrollTop).toBe(1500)
    expect(dockEl.classList.contains('hidden')).toBe(true)

    // Scroll up again and receive a materials_landed receipt -> dock appears, then manual scroll-to-bottom auto-dismisses
    env.streamMount.scrollTop = 200
    env.streamMount.scrollHeight = 1700
    const evts3 = [
      ...evts2,
      {
        seq: 4,
        createdAt: '2026-12-31T08:22:00.000Z',
        actor: { role: 'customer' },
        payload: {
          kind: 'text',
          body: '已直接放入 1 份资料',
          meta: { eventKind: 'materials_landed', destination: 'project', destinationLabel: '华东园区交付空间', files: [{ filename: '补充.md' }] },
        },
      },
    ]
    stream.sync({ projectId: 'space_a', projectTitle: '华东园区交付空间', events: evts3 })
    expect(dockEl.classList.contains('hidden')).toBe(false)

    // Manually scroll back near bottom (distance = 1700 - 1180 - 500 = 20 <= 96) -> auto-dismisses!
    env.streamMount.scrollTop = 1180
    env.streamMount.dispatchEvent({ type: 'scroll' })
    expect(dockEl.classList.contains('hidden')).toBe(true)

    stream.destroy()
  })

  it('5. enforces strict Stage 2 repo hygiene gates (<=320L v6-shell JS, 0 unsafe sinks, semantic CSS tokens, 0 backdrop-filter)', () => {
    const v6Dir = path.join(WEB_DIR, 'features/v6-shell')
    for (const file of readdirSync(v6Dir).filter((f) => f.endsWith('.js'))) {
      const src = readFileSync(path.join(v6Dir, file), 'utf8')
      expect(src.split('\n').length, `v6-shell/${file} <= 320L`).toBeLessThanOrEqual(320)
      expect(src).not.toMatch(/\.(?:innerHTML|outerHTML)\s*=|insertAdjacentHTML|window\.(?:confirm|alert|prompt)\b/)
    }

    for (const rel of [
      'features/v5-stream/qa-draft-store.js',
      'features/v5-stream/citation-peek.js',
      'features/v5-stream/offscreen-signal-dock.js',
    ]) {
      const src = readFileSync(path.join(WEB_DIR, rel), 'utf8')
      expect(src).not.toMatch(/\.(?:innerHTML|outerHTML)\s*=|insertAdjacentHTML|window\.(?:confirm|alert|prompt)\b/)
    }

    const css = readFileSync(path.join(WEB_DIR, 'styles/features/v5-stream/d230-stream-tools.css'), 'utf8')
    expect(css.split('\n').length).toBeLessThanOrEqual(800)
    expect(css.endsWith('\n')).toBe(true)
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(css).not.toMatch(/\brgba?\s*\(/i)
    expect(css.toLowerCase()).not.toContain('backdrop-filter')
    expect(css).not.toContain('::-webkit-scrollbar')
  })
})
