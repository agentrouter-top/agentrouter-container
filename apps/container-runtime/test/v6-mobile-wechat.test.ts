import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { WEB_DIR } from './helpers/read-web-css.ts'
// @ts-expect-error Untyped browser ESM module tested in Node
import { state } from '../web/modules/state.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV6MobileShell, MOBILE_BREAKPOINT_PX } from '../web/features/v6-mobile/index.js'

class MiniTextNode {
  nodeType = 3
  textContent: string
  parentNode: MiniEl | null = null
  constructor(t: string) { this.textContent = String(t) }
}
class MiniClassList {
  private set = new Set<string>()
  sync(s: string) { this.set = new Set(String(s || '').split(/\s+/).filter(Boolean)) }
  add(...t: string[]) { t.forEach((x) => x && this.set.add(x)) }
  remove(...t: string[]) { t.forEach((x) => this.set.delete(x)) }
  toggle(t: string, f?: boolean) { const n = f !== undefined ? Boolean(f) : !this.set.has(t); if (n) this.set.add(t); else this.set.delete(t); return n }
  contains(t: string) { return this.set.has(t) }
  toString() { return Array.from(this.set).join(' ') }
}
class MiniEl {
  nodeType = 1
  tagName: string
  id = ''; type = ''; value = ''; placeholder = ''; title = ''; accept = ''
  hidden = false; disabled = false; multiple = false; focused = false; scrolledIntoView = false
  scrollTop = 0; scrollHeight = 120; files: Array<{ name: string; size?: number }> = []
  style: Record<string, unknown> & { setProperty: (k: string, v: string) => void } = {
    setProperty(k: string, v: string) { (this as Record<string, unknown>)[k] = v },
  }
  dataset: Record<string, string> = {}
  attrs = new Map<string, string>()
  children: Array<MiniEl | MiniTextNode> = []
  parentNode: MiniEl | null = null
  listeners = new Map<string, Array<(e: unknown) => void>>()
  classList = new MiniClassList()
  constructor(tag: string) { this.tagName = tag.toUpperCase() }
  get className() { return this.classList.toString() }
  set className(v: string) { this.classList.sync(v) }
  get textContent(): string { return this.children.map((c) => c.textContent).join('') }
  set textContent(v: string) { this.children = []; if (v != null && v !== '') this.appendChild(new MiniTextNode(String(v))) }
  appendChild<T extends MiniEl | MiniTextNode>(n: T): T {
    if (n.parentNode) { const i = n.parentNode.children.indexOf(n); if (i >= 0) n.parentNode.children.splice(i, 1) }
    n.parentNode = this; this.children.push(n); return n
  }
  append(...ns: Array<MiniEl | MiniTextNode | string>) { ns.forEach((n) => this.appendChild(typeof n === 'string' ? new MiniTextNode(n) : n)) }
  replaceChildren(...ns: Array<MiniEl | MiniTextNode | string>) { this.children.forEach((c) => { c.parentNode = null }); this.children = []; this.append(...ns) }
  remove() { if (!this.parentNode) return; const i = this.parentNode.children.indexOf(this); if (i >= 0) this.parentNode.children.splice(i, 1); this.parentNode = null }
  setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); if (k === 'id') this.id = String(v); if (k === 'class') this.className = String(v) }
  getAttribute(k: string) { return this.attrs.get(k) ?? null }
  addEventListener(t: string, fn: (e: unknown) => void) { const a = this.listeners.get(t) ?? []; a.push(fn); this.listeners.set(t, a) }
  removeEventListener(t: string, fn: (e: unknown) => void) { this.listeners.set(t, (this.listeners.get(t) ?? []).filter((x) => x !== fn)) }
  dispatchEvent(e: Record<string, unknown>) {
    const p = { target: this, currentTarget: this, preventDefault: () => {}, ...e }
    ;[...(this.listeners.get(String(e.type || '')) ?? [])].forEach((fn) => fn(p)); return true
  }
  click() { if (!this.disabled) this.dispatchEvent({ type: 'click' }) }
  focus() { this.focused = true }
  scrollIntoView() { this.scrolledIntoView = true }
  matches(sel: string): boolean {
    if (sel.startsWith('#')) return this.id === sel.slice(1)
    if (sel.startsWith('.')) return this.classList.contains(sel.slice(1))
    const m = sel.match(/^\[([a-z0-9-]+)="([^"]*)"\]$/i)
    if (m) {
      const a = m[1]!
      if (a.startsWith('data-')) {
        const camel = a.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
        return this.dataset[camel] === m[2] || this.attrs.get(a) === m[2]
      }
      return this.attrs.get(a) === m[2]
    }
    return this.tagName.toLowerCase() === sel.toLowerCase()
  }
  querySelectorAll(sel: string): MiniEl[] {
    const out: MiniEl[] = []
    const walk = (n: MiniEl) => { for (const c of n.children) if (c instanceof MiniEl) { if (c.matches(sel)) out.push(c); walk(c) } }
    walk(this); return out
  }
  querySelector(sel: string): MiniEl | null { return this.querySelectorAll(sel)[0] ?? null }
}

function createMobileEnv(initialWidth = 390) {
  let width = initialWidth
  const docL = new Map<string, Array<(e: unknown) => void>>()
  const winL = new Map<string, Array<(e: unknown) => void>>()
  const mqL = new Set<() => void>()
  const body = new MiniEl('body')
  const app = new MiniEl('div'); app.id = 'app'
  const hud = new MiniEl('div'); hud.id = 'voice-hud'
  body.append(app, hud)
  const doc = {
    body,
    createElement: (t: string) => new MiniEl(t),
    createElementNS: (_: string, t: string) => new MiniEl(t),
    createTextNode: (t: string) => new MiniTextNode(t),
    getElementById: (id: string) => (id === 'app' ? app : id === 'voice-hud' ? hud : body.querySelector(`#${id}`)),
    addEventListener: (t: string, fn: (e: unknown) => void) => { const a = docL.get(t) ?? []; a.push(fn); docL.set(t, a) },
    removeEventListener: (t: string, fn: (e: unknown) => void) => { docL.set(t, (docL.get(t) ?? []).filter((x) => x !== fn)) },
    dispatchEvent: (e: Record<string, unknown>) => { (docL.get(String(e.type)) ?? []).forEach((fn) => fn(e)); return true },
  }
  const win = {
    get innerWidth() { return width }, innerHeight: 844,
    visualViewport: { height: 844, addEventListener: vi.fn(), removeEventListener: vi.fn() },
    navigator: { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } },
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms), clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    matchMedia: () => ({ get matches() { return width <= MOBILE_BREAKPOINT_PX }, addEventListener: (_: string, fn: () => void) => mqL.add(fn), removeEventListener: (_: string, fn: () => void) => mqL.delete(fn) }),
    addEventListener: (t: string, fn: (e: unknown) => void) => { const a = winL.get(t) ?? []; a.push(fn); winL.set(t, a) },
    removeEventListener: (t: string, fn: (e: unknown) => void) => { winL.set(t, (winL.get(t) ?? []).filter((x) => x !== fn)) },
    dispatchEvent: (e: Record<string, unknown>) => { (winL.get(String(e.type)) ?? []).forEach((fn) => fn(e)); return true },
  }
  return { doc, win, app, setViewportWidth: (w: number) => { width = w; mqL.forEach((f) => f()); win.dispatchEvent({ type: 'resize' }) } }
}

function seedState() {
  state.layer = 'workroom'
  state.definition = { displayName: 'AgentRouter' }
  state.me = { authenticated: true, displayName: '罗宜超', email: 'luo@example.com', wechatBound: true }
  state.credits = { balance: 128.5 }
  state.projects = [
    { id: 'prj_1', title: '南网供应链寻源', latestMessage: '技术方案 v3 已更新', updatedAt: new Date().toISOString(), hasUnread: true },
    { id: 'prj_2', title: 'Q4 财务经营分析', latestMessage: '第四季度经营数据已汇总', updatedAt: new Date(Date.now() - 86_400_000).toISOString() },
  ]
  state.activeProjectId = 'prj_1'; state.chatProjectId = 'prj_1'; state.activeProject = state.projects[0]
  state.previewProjectId = 'prj_1'; state.previewProject = state.projects[0]; state.previewUpdatedProjectIds = { prj_1: Date.now() }
  state.previewFiles = [
    { id: 'f_doc', filename: '技术方案 v3.docx', bytes: 2_516_582, area: 'deliverables', diffs: [{ label: '总预算', before: '620万', after: '540万' }] },
    { id: 'f_pdf', filename: '2026有效资质.pdf', bytes: 420_000, area: 'inputs' },
    { id: 'f_old', filename: '2025旧版资质.pdf', bytes: 380_000, area: 'archive', archivedAt: '2026-01-01T00:00:00Z' },
  ]
  state.backgroundTasks = [
    { taskId: 't1', name: '商务报价核对', progress: 72, state: 'running', actionVerb: '逐项核对中' },
    { taskId: 't2', name: '全本复核', progress: 38, state: 'running', actionVerb: '交叉比对中' },
  ]
  state.vaultItems = [{ id: 'v1', title: '预算 540 万 · 实施周期 60 天', summary: '南网项目核心约束' }]
  state.personalSpaceFiles = [{ id: 'pf1', filename: '企业资质合集.pdf', bytes: 910_000 }]
  state.events = [
    { id: 'e1', seq: 1, actor: { role: 'customer' }, createdAt: new Date().toISOString(), payload: { kind: 'text', body: '把总预算从 620 万调到 540 万。' } },
    {
      id: 'e2', seq: 2, actor: { role: 'agent' }, createdAt: new Date().toISOString(),
      payload: {
        kind: 'text', body: '总预算已调至 540 万，商务报价表正在逐项核对。',
        replyToSeq: 1, replyToExcerpt: '把总预算从 620 万调到 540 万。',
        fileReceipts: [{ fileId: 'f_doc', filename: '技术方案 v3.docx', bytes: 2_516_582, area: 'deliverables' }],
      },
    },
    { id: 'e3', seq: 3, actor: { role: 'system' }, payload: { kind: 'receipt', body: '已同步至当前空间 · 1 份历史旧档已隔离' } },
  ]
}

describe('AgentRouter V6 Native-Feel Mobile WeChat UX (<768px)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    state.layer = 'storefront'; state.projects = []; state.events = []; state.backgroundTasks = []
    state.previewFiles = []; state.activeProjectId = null; state.chatProjectId = null
    state.activeProject = null; state.activeQuote = null; state.previewUpdatedProjectIds = {}
  })

  it('enforces quality gates (<320L per file, 0 innerHTML, 0 backdrop-filter, 0 native dialogs)', async () => {
    const files = ['features/v6-mobile/index.js', 'features/v6-mobile/mobile-list.js', 'features/v6-mobile/mobile-chat.js', 'features/v6-mobile/mobile-sheets.js', 'styles/features/v6-mobile/index.css'].map((r) => path.join(WEB_DIR, r))
    for (const full of files) {
      const src = await readFile(full, 'utf8')
      expect(src.split('\n').length, `${full} must be < 320 lines`).toBeLessThan(320)
      if (full.endsWith('.js')) { expect(src).not.toMatch(/\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML/); expect(src).not.toMatch(/\bwindow\.(?:confirm|alert|prompt)\s*\(/) }
      else expect(src.toLowerCase()).not.toContain('backdrop-filter')
    }
  })

  it('renders Page 1 flat WeChat list, 3-tab switching, search filter & 2-pane nav with zero desktop interference', () => {
    seedState()
    const env = createMobileEnv(1280)
    const openProject = vi.fn(), openBilling = vi.fn(), openWechatBind = vi.fn()
    const shell = createV6MobileShell({ openProject, openBilling, openWechatBind }, { doc: env.doc, win: env.win })!
    shell.mount()

    expect(shell.isActive()).toBe(false)
    expect(shell.getRootEl().hidden).toBe(true)
    expect(env.app.classList.contains('v6m-active')).toBe(false)

    env.setViewportWidth(390)
    expect(shell.isActive()).toBe(true)
    const root = shell.getRootEl()
    expect(root.querySelector('.v6m-home-brand')?.textContent).toBe('AgentRouter')
    const rows = root.querySelectorAll('.v6m-inbox-row')
    expect(rows.length).toBe(3)
    expect(rows[0]!.classList.contains('is-pinned')).toBe(true)
    expect(rows[0]!.textContent).toContain('主助理')
    expect(rows[1]!.textContent).toContain('[2项后台运行中]')
    expect(rows[1]!.querySelector('.v6m-unread-dot')).not.toBeNull()

    root.querySelector('[data-action="search"]')!.click()
    const searchInput = root.querySelector('.v6m-search-input')!
    searchInput.value = '财务'; searchInput.dispatchEvent({ type: 'input' })
    expect(root.querySelectorAll('.v6m-inbox-row').length).toBe(1)
    root.querySelector('.v6m-search-cancel')!.click()
    expect(root.querySelectorAll('.v6m-inbox-row').length).toBe(3)

    root.querySelector('[data-tab="spaces"]')!.click()
    expect(root.querySelector('.v6m-home-brand')?.textContent).toBe('空间')
    expect(root.querySelectorAll('.v6m-inbox-row').length).toBe(2)

    root.querySelector('[data-tab="mine"]')!.click()
    expect(root.textContent).toContain('共享记忆与资产库')
    expect(root.textContent).toContain('可用额度 128.50')
    root.querySelector('[data-action="billing"]')!.click()
    root.querySelector('[data-action="wechat-bind"]')!.click()
    expect(openBilling).toHaveBeenCalledTimes(1)
    expect(openWechatBind).toHaveBeenCalledTimes(1)

    root.querySelector('[data-tab="messages"]')!.click()
    root.querySelector('[data-thread-id="prj_2"]')!.click()
    expect(openProject).toHaveBeenCalledWith('prj_2')
    expect(shell.getState().view).toBe('chat')
    root.querySelector('[data-action="back"]')!.click()
    expect(shell.getState().view).toBe('list')

    env.setViewportWidth(1024)
    expect(shell.isActive()).toBe(false)
    expect(env.app.classList.contains('v6m-active')).toBe(false)
    shell.destroy()
  })

  it('supports voice 按住 说话, + 4-item grid, quote-reply jump & send, file preview slide-up & honest offline notice', () => {
    seedState()
    const env = createMobileEnv(390)
    const sendMessage = vi.fn(), sendVoice = vi.fn()
    const voiceRecSpy = vi.fn((cfg: { onSendVoice: (p: unknown) => void }) => ({
      cancelActive: vi.fn(), destroy: vi.fn(),
      trigger: () => cfg.onSendVoice({ blob: {}, mimeType: 'audio/webm', durationMs: 2400 }),
    }))
    const shell = createV6MobileShell({ sendMessage, sendVoice }, { doc: env.doc, win: env.win, initialView: 'chat', voiceRecorderFactory: voiceRecSpy })!
    shell.mount()
    const root = shell.getRootEl()

    expect(root.querySelector('.v6m-chat-heading')?.textContent).toBe('南网供应链寻源')
    expect(root.querySelector('.v6m-chat-status')?.textContent).toContain('在线 · 后台2项运行中')
    expect(root.querySelector('.v6m-chat-receipt')?.textContent).toContain('已同步至当前空间')
    expect(root.querySelector('.v6m-task-strip')?.textContent).toContain('商务报价核对 72%')

    // Tap quote-reply strip -> jumps & highlights referenced user message
    root.querySelector('.v6m-chat-quote')!.click()
    expect(root.querySelector('#v6m-msg-e1')?.scrolledIntoView).toBe(true)
    expect(root.querySelector('#v6m-msg-e1')?.querySelector('.v6m-bubble')?.classList.contains('is-highlight')).toBe(true)

    // Tap bubble -> quote action -> sends replyToSeq + replyToExcerpt
    root.querySelector('#v6m-msg-e1')!.querySelector('.v6m-bubble')!.click()
    root.querySelector('[data-action="quote-msg"]')!.click()
    expect(root.querySelector('.v6m-quote-chip')).not.toBeNull()
    const textarea = root.querySelector('.v6m-textarea')!
    const sendBtn = root.querySelector('.v6m-send-btn')!
    expect(sendBtn.hidden).toBe(true)
    textarea.value = '请核对第三章'; textarea.dispatchEvent({ type: 'input' })
    expect(sendBtn.hidden).toBe(false)
    sendBtn.click()
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ text: '请核对第三章', replyToSeq: 1 }))

    // Tap File Card -> full-screen slide-up doc preview with < 返回 + 历史归档 tab
    root.querySelector('.v6m-chat-file')!.click()
    expect(root.querySelector('.v6m-doc-sheet')).not.toBeNull()
    expect(root.querySelector('.v6m-doc-return')?.textContent).toContain('返回')
    const tabs = root.querySelectorAll('.v6m-sheet-tab')
    tabs[1]!.click()
    expect(root.querySelector('.v6m-doc-sheet')?.textContent).toContain('2025旧版资质.pdf')
    root.querySelector('.v6m-doc-return')!.click()
    expect(root.querySelector('.v6m-doc-sheet')).toBeNull()

    // Voice toggle -> 按住 说话 wired to voice-recorder
    root.querySelector('[data-action="toggle-voice"]')!.click()
    expect(root.querySelector('.v6m-hold-btn')?.hidden).toBe(false)
    expect(textarea.hidden).toBe(true)
    voiceRecSpy.mock.results[0]!.value.trigger()
    expect(sendVoice).toHaveBeenCalledWith({ blob: {}, mimeType: 'audio/webm', durationMs: 2400 })

    // + 4-item WeChat grid -> 空间面板 & 资产库 sheets
    root.querySelector('[data-action="toggle-tools"]')!.click()
    const grid = root.querySelector('.v6m-tool-grid')!
    expect(grid.hidden).toBe(false)
    expect(grid.querySelectorAll('.v6m-grid-btn').map((b: MiniEl) => b.textContent)).toEqual(['传文件', '拍照', '空间面板', '资产库'])
    grid.querySelector('[data-tool="vault"]')!.click()
    expect(root.querySelector('[data-sheet-type="vault"]')?.textContent).toContain('预算 540 万')
    env.doc.dispatchEvent({ type: 'keydown', key: 'Escape' })
    expect(root.querySelector('[data-sheet-type="vault"]')).toBeNull()

    // Collapsible task strip + honest offline whisper (no complex self-rescue card)
    root.querySelector('.v6m-task-strip-close')!.click()
    expect(root.querySelector('.v6m-task-strip-host')?.hidden).toBe(true)
    state.projects[0].executorOnline = false
    env.win.dispatchEvent({ type: 'xuzhang:v5-state-sync' })
    expect(root.textContent).toContain('已自动通知平台排查')
    shell.destroy()
  })

  it('escapes untrusted strings safely via textContent (100% XSS-safe pure DOM)', () => {
    seedState()
    const xss = '<img src=x onerror="window.__pwned=1"><script>alert(1)</script>'
    state.definition = { displayName: xss }
    state.projects = [{ id: 'p_xss', title: xss, latestMessage: xss }]
    state.events = [{ id: 'ex1', seq: 1, actor: { role: 'agent' }, payload: { kind: 'text', body: xss, fileReceipts: [{ fileId: 'fx', filename: `${xss}.docx`, bytes: 1024 }] } }]
    const env = createMobileEnv(390)
    const shell = createV6MobileShell({}, { doc: env.doc, win: env.win })!
    shell.mount()
    const root = shell.getRootEl()
    expect(root.querySelectorAll('script').length).toBe(0)
    expect(root.querySelectorAll('img').length).toBe(0)
    expect(root.querySelector('.v6m-home-brand')?.textContent).toBe(xss)
    shell.openChat('p_xss')
    expect(root.querySelector('.v6m-copy-text')?.textContent).toBe(xss)
    expect(root.querySelector('.v6m-chat-file')?.textContent).toContain(xss)
    shell.destroy()
  })
})
