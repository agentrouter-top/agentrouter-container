import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { build } from 'esbuild'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { readResolvedWebCss, WEB_DIR } from './helpers/read-web-css.ts'
// @ts-expect-error Untyped browser ESM module tested in Node
import { resolveAccountQuotaSnapshot } from '../web/features/v5-shell/account-popover.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createTopbarPopoversController } from '../web/features/v5-shell/topbar-popovers.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { state, syncChatAndPreviewProject } from '../web/modules/state.js'

const BANNED_JARGON_RE =
  /\b(?:URI|MCP|Mesh|iLink|Token|IndexedDB|ASR|WAV|PCM|RMS|Webhook|SSRF|AES|Gotenberg|PGlite|k3s|subject|revision|KV-cache|agent_contacts)\b|human:\/\/|agent:\/\/|conv:dm|通道|租约|沙箱|分片|\b(?:prj|imc|mpl)_[a-z0-9_-]+/i

const HARDCODED_PRICE_RE = /¥\s?(?:99|299|980|199|499)\b/

class MiniText {
  nodeType = 3
  textContent: string
  parentNode: MiniEl | null = null
  constructor(t: string) { this.textContent = String(t) }
}

class MiniEl {
  nodeType = 1
  tagName: string
  id = ''; type = ''; value = ''; disabled = false; selected = false; scrollTop = 0
  attrs = new Map<string, string>(); dataset: Record<string, string> = {}; style: Record<string, string> = {}
  childNodes: Array<MiniEl | MiniText> = []; parentNode: MiniEl | null = null
  private cls = new Set<string>(); private ls = new Map<string, Array<(e: unknown) => void>>()

  constructor(tag = 'DIV') { this.tagName = tag.toUpperCase() }
  get className() { return [...this.cls].join(' ') }
  set className(v: string) { this.cls = new Set(String(v || '').split(/\s+/).filter(Boolean)) }
  classList = {
    add: (...t: string[]) => t.forEach((x) => x && this.cls.add(x)),
    remove: (...t: string[]) => t.forEach((x) => this.cls.delete(x)),
    toggle: (t: string, f?: boolean) => { const n = f !== undefined ? Boolean(f) : !this.cls.has(t); n ? this.cls.add(t) : this.cls.delete(t); return n },
    contains: (t: string) => this.cls.has(t),
  }
  get children(): MiniEl[] { return this.childNodes.filter((n): n is MiniEl => n.nodeType === 1) }
  get textContent(): string { return this.childNodes.map((c) => c.textContent).join('') }
  set textContent(v: string) {
    this.childNodes = []
    if (v !== undefined && v !== null && String(v).length > 0) { const t = new MiniText(String(v)); t.parentNode = this; this.childNodes.push(t) }
  }
  appendChild<T extends MiniEl | MiniText>(n: T): T {
    if (n.parentNode) { const i = n.parentNode.childNodes.indexOf(n); if (i >= 0) n.parentNode.childNodes.splice(i, 1) }
    n.parentNode = this; this.childNodes.push(n); return n
  }
  append(...ns: Array<MiniEl | MiniText | string>) { ns.forEach((n) => this.appendChild(typeof n === 'string' ? new MiniText(n) : n)) }
  removeChild<T extends MiniEl | MiniText>(n: T): T { const i = this.childNodes.indexOf(n); if (i >= 0) { this.childNodes.splice(i, 1); n.parentNode = null } return n }
  remove() { this.parentNode?.removeChild(this) }
  replaceChildren(...ns: Array<MiniEl | MiniText | string>) { this.childNodes.forEach((c) => { c.parentNode = null }); this.childNodes = []; this.append(...ns) }
  setAttribute(name: string, val: string) {
    const k = name.toLowerCase(); const s = String(val); this.attrs.set(k, s)
    if (k === 'id') this.id = s; else if (k === 'class') this.className = s
    else if (k === 'type') this.type = s; else if (k === 'value') this.value = s
    else if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] = s
  }
  getAttribute(name: string): string | null {
    const k = name.toLowerCase()
    if (k === 'id') return this.id || null
    if (k === 'class') return this.className || null
    if (k.startsWith('data-')) { const cam = k.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase()); if (cam in this.dataset) return this.dataset[cam]! }
    return this.attrs.has(k) ? this.attrs.get(k)! : null
  }
  contains(t: unknown): boolean { return t === this || this.childNodes.some((c) => c === t || (c instanceof MiniEl && c.contains(t))) }
  addEventListener(t: string, fn: (e: unknown) => void) { this.ls.set(t, [...(this.ls.get(t) ?? []), fn]) }
  removeEventListener(t: string, fn: (e: unknown) => void) { this.ls.set(t, (this.ls.get(t) ?? []).filter((x) => x !== fn)) }
  dispatchEvent(evt: Record<string, unknown>) {
    const e = { target: this, currentTarget: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true }, stopPropagation() {}, stopImmediatePropagation() {}, ...evt }
    for (const fn of [...(this.ls.get(String(evt.type || '')) ?? [])]) fn(e)
    return !e.defaultPrevented
  }
  click() { if (!this.disabled) this.dispatchEvent({ type: 'click' }) }
  querySelectorAll(sel: string): MiniEl[] {
    const s = sel.trim(), out: MiniEl[] = []
    const hit = (el: MiniEl) => s.startsWith('#') ? el.id === s.slice(1) : s.startsWith('.') ? el.classList.contains(s.slice(1)) : s.startsWith('[') ? (() => { const m = s.match(/^\[([^=\]]+)="([^"]*)"\]$/); return Boolean(m && el.getAttribute(m[1]!) === m[2]) })() : el.tagName === s.toUpperCase()
    const walk = (n: MiniEl) => { for (const c of n.children) { if (hit(c)) out.push(c); walk(c) } }
    walk(this); return out
  }
  querySelector(sel: string): MiniEl | null { return this.querySelectorAll(sel)[0] ?? null }
}

function createDomEnv() {
  const body = new MiniEl('BODY')
  const topbarHost = new MiniEl('DIV'); topbarHost.id = 'v5-shell-topbar-mount'
  const acctHost = new MiniEl('DIV'); acctHost.id = 'v5-shell-account-popover-mount'
  const notifyHost = new MiniEl('DIV'); notifyHost.id = 'v5-shell-notify-popover-mount'
  body.append(topbarHost, acctHost, notifyHost)
  type Entry = { fn: (e: unknown) => void; cap: boolean }
  const dl = new Map<string, Entry[]>(), wl = new Map<string, Entry[]>()
  const capOf = (o?: unknown) => (typeof o === 'boolean' ? o : Boolean((o as { capture?: boolean } | null)?.capture))
  const add = (m: Map<string, Entry[]>, t: string, fn: (e: unknown) => void, o?: unknown) => m.set(t, [...(m.get(t) ?? []), { fn, cap: capOf(o) }])
  const rem = (m: Map<string, Entry[]>, t: string, fn: (e: unknown) => void, o?: unknown) => { const c = capOf(o); m.set(t, (m.get(t) ?? []).filter((x) => !(x.fn === fn && x.cap === c))) }
  const doc = {
    body, createElement: (t: string) => new MiniEl(t), createElementNS: (_ns: string, t: string) => new MiniEl(t),
    createTextNode: (t: string) => new MiniText(t), getElementById: (id: string) => body.querySelector(`#${id}`),
    querySelector: (s: string) => body.querySelector(s), querySelectorAll: (s: string) => body.querySelectorAll(s),
    addEventListener: (t: string, f: (e: unknown) => void, o?: unknown) => add(dl, t, f, o),
    removeEventListener: (t: string, f: (e: unknown) => void, o?: unknown) => rem(dl, t, f, o),
  }
  const win = {
    document: doc, innerWidth: 1280, innerHeight: 800,
    location: { origin: 'https://xuzhang.example.com', reload: vi.fn() },
    addEventListener: (t: string, f: (e: unknown) => void, o?: unknown) => add(wl, t, f, o),
    removeEventListener: (t: string, f: (e: unknown) => void, o?: unknown) => rem(wl, t, f, o),
    dispatchEvent: (evt: { type: string; detail?: unknown }) => { for (const x of [...(wl.get(evt.type) ?? [])]) x.fn(evt); return true },
    dispatchKeydown: (key: string) => {
      let stopped = false
      const ev = { type: 'keydown', key, defaultPrevented: false, preventDefault() { this.defaultPrevented = true }, stopPropagation() { stopped = true }, stopImmediatePropagation() { stopped = true } }
      const w = wl.get('keydown') ?? [], d = dl.get('keydown') ?? []
      for (const ph of [w.filter((x) => x.cap), d.filter((x) => x.cap), d.filter((x) => !x.cap), w.filter((x) => !x.cap)]) {
        if (stopped) break
        for (const x of [...ph]) { if (stopped) break; x.fn(ev) }
      }
    },
  }
  return { doc, win, body, topbarHost, acctHost, notifyHost }
}

const jsonResp = (status: number, body: Record<string, unknown>) => ({
  ok: status >= 200 && status < 300, status, json: async () => body,
})

describe('Plan A · 4-Item Topbar, Slim Weekly-Quota Account Popover & Unified 4-Tab Settings Center', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
    state.me = null
    state.billing = null
    state.credits = null
    state.projects = []
    state.activeSpace = 'repo'
    state.platformCommsUnreadCount = 0
    state.crossProjectNotifications = []
    syncChatAndPreviewProject({ project: null, files: [] })
  })

  it('1. Enforces <=800L ceilings, zero backdrop-filter, zero innerHTML/confirm, zero hardcoded prices, CSS manifest & esbuild bundle', async () => {
    const files = [
      ['settings-center-modal.js', path.join(WEB_DIR, 'features/v5-shell/settings-center-modal.js'), 400],
      ['settings-center-panels.js', path.join(WEB_DIR, 'features/v5-shell/settings-center-panels.js'), 400],
      ['settings-center.css', path.join(WEB_DIR, 'styles/features/v5-shell/settings-center.css'), 500],
      ['account-popover.js', path.join(WEB_DIR, 'features/v5-shell/account-popover.js'), 650],
      ['topbar-popovers.js', path.join(WEB_DIR, 'features/v5-shell/topbar-popovers.js'), 700],
      ['notify-popover.js', path.join(WEB_DIR, 'features/v5-shell/notify-popover.js'), 200],
      ['im-contacts-modal.js', path.join(WEB_DIR, 'features/v5-shell/im-contacts-modal.js'), 580],
      ['wechat-bind-modal.js', path.join(WEB_DIR, 'features/v5-shell/wechat-bind-modal.js'), 800],
    ] as const
    const banned = [
      /\bbackdrop-filter\b/i,
      /-webkit-backdrop-filter/i,
      /\.innerHTML\s*=/,
      /\.outerHTML\s*=/,
      /\.insertAdjacentHTML\b/,
      /\bwindow\.(?:confirm|alert|prompt)\b/,
      HARDCODED_PRICE_RE,
    ]
    for (const [label, fp, maxL] of files) {
      const src = await readFile(fp, 'utf8')
      expect(src.split('\n').length, `${label} exceeds ${maxL}L`).toBeLessThanOrEqual(maxL)
      for (const re of banned) expect(re.test(src), `${label} matched ${re}`).toBe(false)
      if (label.endsWith('.css')) expect(src.endsWith('\n')).toBe(true)
    }

    const css = await readResolvedWebCss()
    expect(css).toContain('.v5-sc-modal')
    expect(css).toContain('width: min(740px, calc(100vw - 32px))')
    expect(css).toContain('height: min(560px, 84vh)')
    expect(css).toContain('grid-template-columns: 192px minmax(0, 1fr)')
    expect(css).toContain('@media (max-width: 680px)')
    // #1: Scoped resets defeat upload-fields.css min-height: 44px on compact modal inputs & selects
    expect(css).toMatch(/#v5-sc-overlay\s+select\.v5-wx-select/)
    expect(css).toMatch(/#v5-sc-overlay\s+input\[type="text"\]\.v5-imc-input/)
    // #4: Mobile 680px topbar grid prevents left/right overlap
    expect(css).toContain('grid-template-columns: minmax(0, 1fr) auto auto')
    // #11: Toast z-index floats above Settings Center (1245) & custom compact scrollbar covers stage body
    expect(css).toContain('.v5-sc-stage-body::-webkit-scrollbar')
    const toastCss = await readFile(path.join(WEB_DIR, 'styles/features/workroom/composer-toast.css'), 'utf8')
    const zMatch = toastCss.match(/\.studio-toast\s*\{[\s\S]*?z-index:\s*(\d+)/)
    expect(Number(zMatch?.[1] || 0)).toBeGreaterThanOrEqual(1350)

    const res = await build({
      entryPoints: [
        path.join(WEB_DIR, 'features/v5-shell/settings-center-modal.js'),
        path.join(WEB_DIR, 'features/v5-shell/settings-center-panels.js'),
        path.join(WEB_DIR, 'features/v5-shell/account-popover.js'),
        path.join(WEB_DIR, 'features/v5-shell/topbar-popovers.js'),
      ],
      bundle: true, format: 'esm', platform: 'browser', write: false, outdir: 'out',
    })
    expect(res.errors).toEqual([])
  })

  it('2. Renders clean 4-item active-repo topbar & slim weekly-rolling Account Popover with zero jargon', async () => {
    const env = createDomEnv()
    state.me = {
      authenticated: true, isGuest: false, subject: 'usr_chen', name: '陈工',
      email: 'chen@studio.cn', wechatBindEligible: true, wechatVaultConfigured: true,
      entitlements: { collaborationModes: ['teamwork', 'swarm'] },
    }
    state.billing = {
      creditsPerYuan: 100,
      activeAccount: {
        type: 'personal', name: '陈工', balanceCredits: 4200,
        activeSubscription: {
          planLabel: '专业协同周套餐', resetPeriod: 'weekly', periodDays: 7,
          weeklyPointsIncluded: 10000, weeklyPointsRemaining: 6600,
          nextResetAt: '2026-12-31T01:00:00.000Z',
        },
      },
    }
    syncChatAndPreviewProject({ project: { id: 'prj_dc1', title: '数据中心运营方案', latestVersion: 'v1.4' }, files: [] })

    const quota = resolveAccountQuotaSnapshot()
    expect(quota.isWeekly).toBe(true)
    expect(quota.pct).toBe(34)
    expect(quota.headlineLeft).toBe('本周已用 34%')
    expect(quota.cycleLabel).toBe('每 7 天滚动刷新')

    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/container/v1/external-endpoints') {
        return jsonResp(200, {
          endpoints: [{ id: 'eep_1', kind: 'wechat_ilink', displayName: '主工作微信', status: 'active', appScope: 'platform_shared', hasCredentials: true, defaultProjectId: null }],
        })
      }
      if (url === '/api/container/v1/im/contacts') {
        return jsonResp(200, {
          ok: true,
          contacts: [
            { id: 'imc_self', ownerSubject: 'usr_chen', contactUri: 'human://web/usr_chen', contactKind: 'human', alias: '陛下', vibeNotes: '轻松幽默', isOwnerSelf: true, isAgentSelf: false, muted: false, blocked: false, friendshipStatus: 'none', revision: 1 },
            { id: 'imc_p1', ownerSubject: 'usr_chen', contactUri: 'agent://owner/usr_li/concierge', contactKind: 'peer_agent', displayName: '李工的助手', isOwnerSelf: false, isAgentSelf: false, muted: false, blocked: false, friendshipStatus: 'pending_inbound', friendRequestNote: '一起对接报价', revision: 1 },
          ],
        })
      }
      return jsonResp(404, {})
    })

    const topbar = createTopbarPopoversController({
      topbarMountEl: env.topbarHost, accountMountEl: env.acctHost, notifyMountEl: env.notifyHost,
      doc: env.doc, win: env.win, fetchImpl: fetchMock,
    })
    topbar.bind()
    topbar.sync()

    // Active repo topbar right has strictly the 4 clean items (NO #v5-btn-platform-comms!)
    expect(env.doc.getElementById('v5-btn-export')).not.toBeNull()
    expect(env.doc.getElementById('v5-btn-deliver')).not.toBeNull()
    expect(env.doc.getElementById('v5-btn-notify-bell')).not.toBeNull()
    expect(env.doc.getElementById('v5-btn-account-monogram')).not.toBeNull()
    expect(env.doc.getElementById('v5-btn-platform-comms')).toBeNull()

    topbar.setCommsUnreadCount(1)
    expect(env.doc.getElementById('v5-notify-dot')?.classList.contains('is-hidden')).toBe(false)
    // #9: Bell owns commsUnread; Avatar dot stays hidden until IM pending or WeChat status hydrates
    expect(env.doc.getElementById('v5-avatar-status-dot')).toBeNull()

    // Notify popover exposes calm unread platform reply strip when commsUnread > 0
    topbar.openNotifyPopover()
    expect(env.doc.getElementById('v5-np-comms-strip')?.textContent).toContain('1 条新回复')

    // Account Popover shows slimmed 3-item menu + weekly quota + concise 1-line subtitle
    topbar.openAccountPopover()
    await vi.waitFor(() => expect(env.doc.getElementById('v5-acct-settings-status')?.textContent).toContain('1 条申请'))
    const pop = env.doc.getElementById('v5-acct-popover')!
    expect(pop.textContent).toContain('陈工')
    expect(pop.textContent).toContain('称呼：陛下 · 微信已连接')
    expect(pop.textContent).toContain('本周已用 34%')
    expect(pop.textContent).toContain('5 小时窗口充足')
    expect(pop.textContent).toContain('额度详情 →')
    expect(pop.textContent).toContain('助手与设置')
    expect(pop.textContent).toContain('平台联络与反馈')
    expect(pop.textContent).toContain('1 条新回复')
    expect(pop.textContent).toContain('更新日志')
    expect(pop.textContent).toContain('退出登录')
    expect(BANNED_JARGON_RE.test(pop.textContent)).toBe(false)
    expect(HARDCODED_PRICE_RE.test(pop.textContent)).toBe(false)

    // Clicking `额度详情 →` opens Settings Center directly on Tab 3 (`billing`)
    env.doc.getElementById('v5-acct-billing-link')?.click()
    await vi.waitFor(() => expect(topbar.settingsCenter.isOpen()).toBe(true))
    expect(topbar.settingsCenter.getActiveTab()).toBe('billing')
    expect(env.doc.getElementById('v5-sc-billing-headline')?.textContent).toBe('本周已用 34%')
    expect(env.doc.getElementById('v5-sc-billing-cycle-pill')?.textContent).toContain('每 7 天滚动刷新')
    expect(BANNED_JARGON_RE.test(env.doc.getElementById('v5-sc-modal')!.textContent)).toBe(false)

    topbar.destroy()
  })

  it('3. Switches all 4 Settings Center tabs, halts Tab 2 QR polling on tab switch & close, wires deep-link events & sign-out cleanup', async () => {
    const env = createDomEnv()
    state.me = {
      authenticated: true, isGuest: false, subject: 'usr_chen', name: '陈工',
      email: 'chen@studio.cn', wechatBindEligible: true, wechatVaultConfigured: true,
      entitlements: { collaborationModes: ['teamwork', 'swarm'] },
    }
    state.billing = {
      creditsPerYuan: 100,
      activeAccount: {
        type: 'personal', name: '陈工', balanceCredits: 4200,
        activeSubscription: { planLabel: '专业协同周套餐', resetPeriod: 'weekly', periodDays: 7, weeklyPointsIncluded: 10000, weeklyPointsRemaining: 6600 },
      },
    }

    let qrPollCount = 0
    const billingSpy = vi.fn()
    const drawerSpy = vi.fn()
    const signOutSpy = vi.fn(async () => {})
    const fetchMock = vi.fn(async (url: string, init?: { method?: string }) => {
      if (url === '/api/container/v1/im/contacts') return jsonResp(200, { ok: true, contacts: [] })
      if (url === '/api/container/v1/external-endpoints') return jsonResp(200, { endpoints: [] })
      if (url === '/api/external-endpoints/wechat/qr-start' && init?.method === 'POST') {
        return jsonResp(200, { sessionId: 'qrs_1', qrUrl: 'https://liteapp.weixin.qq.com/q/test123', expiresAt: '2026-12-31T00:00:00Z' })
      }
      if (url.startsWith('/api/external-endpoints/wechat/qr-status/qrs_1')) {
        qrPollCount += 1
        return jsonResp(200, { status: 'waiting' })
      }
      return jsonResp(404, {})
    })

    const topbar = createTopbarPopoversController({
      topbarMountEl: env.topbarHost, accountMountEl: env.acctHost,
      doc: env.doc, win: env.win, fetchImpl: fetchMock,
      onOpenBillingModal: billingSpy, onOpenAccountDrawer: drawerSpy, onSignOut: signOutSpy,
    })
    topbar.bind()

    // Backwards-compatible deep-link event `xuzhang:open-wechat-bind` opens Settings Center directly on Tab 2 (`wechat`)
    env.win.dispatchEvent({ type: 'xuzhang:open-wechat-bind', detail: {} })
    await vi.waitFor(() => expect(topbar.wechatBindModal.getState().qrState).toBe('waiting'))
    expect(topbar.settingsCenter.isOpen()).toBe(true)
    expect(topbar.settingsCenter.getActiveTab()).toBe('wechat')
    expect(env.doc.getElementById('v5-wx-qr-frame')).not.toBeNull()

    // Switching away from Tab 2 (`wechat`) -> Tab 3 (`billing`) IMMEDIATELY halts QR polling!
    const pollsBeforeSwitch = qrPollCount
    env.doc.getElementById('v5-sc-tab-billing')?.click()
    await vi.waitFor(() => expect(topbar.settingsCenter.getActiveTab()).toBe('billing'))
    expect(topbar.wechatBindModal.isOpen()).toBe(false)
    await new Promise((r) => setTimeout(r, 600))
    expect(qrPollCount).toBe(pollsBeforeSwitch)

    // Tab 3 action buttons call onOpenBillingModal('wallet') and onOpenBillingModal('plans')
    env.doc.getElementById('v5-sc-btn-open-wallet')?.click()
    expect(billingSpy).toHaveBeenCalledWith('wallet')
    expect(topbar.settingsCenter.isOpen()).toBe(false)

    await topbar.openSettingsCenter({ tab: 'billing' })
    env.doc.getElementById('v5-sc-btn-open-plans')?.click()
    expect(billingSpy).toHaveBeenCalledWith('plans')
    expect(topbar.settingsCenter.isOpen()).toBe(false)

    // Deep-link `xuzhang:open-im-contacts` opens Settings Center directly on Tab 1 (`assistant`)
    env.win.dispatchEvent({ type: 'xuzhang:open-im-contacts', detail: {} })
    await vi.waitFor(() => expect(topbar.imContactsModal.getState().viewMode).toBe('ready'))
    expect(topbar.settingsCenter.getActiveTab()).toBe('assistant')

    // Switch to Tab 4 (`account`) -> identity card, vault button & sign-out cleanup
    env.doc.getElementById('v5-sc-tab-account')?.click()
    await vi.waitFor(() => expect(topbar.settingsCenter.getActiveTab()).toBe('account'))
    const modalText = env.doc.getElementById('v5-sc-modal')!.textContent
    expect(modalText).toContain('陈工')
    expect(modalText).toContain('已安全绑定 AgentRouter')
    expect(modalText).toContain('打开资料库 →')
    expect(BANNED_JARGON_RE.test(modalText)).toBe(false)

    env.doc.getElementById('v5-sc-btn-open-vault')?.click()
    expect(drawerSpy).toHaveBeenCalledTimes(1)
    expect(topbar.settingsCenter.isOpen()).toBe(false)

    await topbar.openSettingsCenter({ tab: 'account' })
    env.doc.getElementById('v5-sc-btn-signout')?.click()
    await vi.waitFor(() => expect(signOutSpy).toHaveBeenCalledTimes(1))
    expect(topbar.settingsCenter.isOpen()).toBe(false)

    topbar.destroy()
  })

  it('4. Renders healthy emerald barTone for PAYG & non-billing workspaces (never crimson is-zero!) (#2)', () => {
    // Healthy PAYG with positive balance
    state.definition = { primitives: [{ id: 'billing_credits', enabled: true }] }
    state.me = { authenticated: true, isGuest: false, subject: 'usr_payg', name: '周工' }
    state.billing = { creditsPerYuan: 100, activeAccount: { type: 'personal', name: '周工', balanceCredits: 2500 } }
    const paygHealthy = resolveAccountQuotaSnapshot()
    expect(paygHealthy.mode).toBe('payg')
    expect(paygHealthy.isUsagePct).toBe(false)
    expect(paygHealthy.barTone).toBe('is-healthy')

    // Depleted PAYG (0 balance) legitimately triggers is-zero
    state.billing = { creditsPerYuan: 100, activeAccount: { type: 'personal', name: '周工', balanceCredits: 0 } }
    const paygEmpty = resolveAccountQuotaSnapshot()
    expect(paygEmpty.barTone).toBe('is-zero')

    // Non-billing workspace mode gets healthy emerald barTone
    state.definition = { primitives: [{ id: 'billing_credits', enabled: false }] }
    state.billing = null
    const wsHealthy = resolveAccountQuotaSnapshot()
    expect(wsHealthy.mode).toBe('workspace')
    expect(wsHealthy.barTone).toBe('is-healthy')
    state.definition = null
  })

  it('5. Enforces complete cross-account session hygiene on sign-out & in-flight races across all 4 leak vectors (#3, #11)', async () => {
    const env = createDomEnv()
    state.me = {
      authenticated: true, isGuest: false, subject: 'usr_alice', name: 'Alice',
      wechatBindEligible: true, wechatVaultConfigured: true,
    }

    const deferred: { wechat?: (v: unknown) => void; contacts?: (v: unknown) => void } = {}
    let mode: 'alice' | 'race' | 'bob_500' = 'alice'
    let endpointFetchCount = 0

    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/container/v1/external-endpoints') {
        endpointFetchCount += 1
        if (mode === 'race') {
          return new Promise((r) => { deferred.wechat = r })
        }
        if (mode === 'alice') {
          return jsonResp(200, {
            endpoints: [{ id: 'eep_alice', kind: 'wechat_ilink', displayName: 'Alice 微信', status: 'active', appScope: 'platform_shared', hasCredentials: true }],
          })
        }
        return jsonResp(500, { error: 'boom' })
      }
      if (url === '/api/container/v1/im/contacts') {
        if (mode === 'race') {
          return new Promise((r) => { deferred.contacts = r })
        }
        if (mode === 'alice') {
          return jsonResp(200, {
            ok: true,
            contacts: [
              { id: 'imc_a_self', ownerSubject: 'usr_alice', contactUri: 'human://web/usr_alice', contactKind: 'human', alias: '爱丽丝殿下', isOwnerSelf: true, isAgentSelf: false, muted: false, blocked: false, friendshipStatus: 'none', revision: 1 },
              { id: 'imc_a_pend', ownerSubject: 'usr_alice', contactUri: 'agent://owner/usr_x/concierge', contactKind: 'peer_agent', displayName: '秘密联系人', isOwnerSelf: false, isAgentSelf: false, muted: false, blocked: false, friendshipStatus: 'pending_inbound', revision: 1 },
            ],
          })
        }
        return jsonResp(500, { error: 'temporary_outage' })
      }
      return jsonResp(404, {})
    })

    const topbar = createTopbarPopoversController({
      topbarMountEl: env.topbarHost, accountMountEl: env.acctHost, notifyMountEl: env.notifyHost,
      doc: env.doc, win: env.win, fetchImpl: fetchMock,
    })
    topbar.bind()

    // #11: Opening Tab 2 (`wechat`) does NOT double-fetch `/external-endpoints`
    endpointFetchCount = 0
    await topbar.openSettingsCenter({ tab: 'wechat' })
    expect(endpointFetchCount).toBe(1)

    // #11: Overlay click after mousedown INSIDE modal (text-selection drag-out) does NOT close Settings Center
    const overlay = env.doc.getElementById('v5-sc-overlay')!
    const modal = env.doc.getElementById('v5-sc-modal')!
    overlay.dispatchEvent({ type: 'mousedown', target: modal })
    overlay.dispatchEvent({ type: 'click', target: overlay })
    expect(topbar.settingsCenter.isOpen()).toBe(true)
    // Clicking directly on scrim (mousedown + click both on overlay) DOES close Settings Center
    overlay.dispatchEvent({ type: 'mousedown', target: overlay })
    overlay.dispatchEvent({ type: 'click', target: overlay })
    expect(topbar.settingsCenter.isOpen()).toBe(false)

    // Populate Alice's commsUnread, WeChat, and IM contacts
    topbar.setCommsUnreadCount(4)
    await topbar.openSettingsCenter({ tab: 'assistant' })
    expect(topbar.imContactsModal.getContacts().length).toBe(2)
    expect(topbar.getCommsUnreadCount()).toBe(4)

    // Start in-flight refreshes for Alice, then immediately sign out via resetForSignOut()!
    mode = 'race'
    const lateWechatPromise = topbar.wechatBindModal.refreshStatus()
    const lateContactsPromise = topbar.imContactsModal.refreshPendingCount()

    // Sign out Alice (also simulates `handleSignOut` clearing `state.me`)
    topbar.resetForSignOut()
    state.me = { authenticated: false, isGuest: true, subject: '' }
    topbar.sync()

    // Vector 1: commsUnread is immediately 0 (even before User B logs in)
    expect(topbar.getCommsUnreadCount()).toBe(0)
    expect(state.platformCommsUnreadCount).toBe(0)
    expect(env.doc.getElementById('v5-notify-dot')?.classList.contains('is-hidden')).toBe(true)
    expect(env.doc.getElementById('v5-avatar-status-dot')).toBeNull()

    // Vector 4: In-flight Alice responses resolving while logged out (`subject: ''`) are dropped (no '' wildcard leak!)
    deferred.wechat?.(jsonResp(200, {
      endpoints: [{ id: 'eep_alice_late', kind: 'wechat_ilink', displayName: 'Alice 迟到微信', status: 'active', appScope: 'platform_shared', hasCredentials: true }],
    }))
    deferred.contacts?.(jsonResp(200, {
      ok: true,
      contacts: [{ id: 'imc_a_late', ownerSubject: 'usr_alice', contactUri: 'agent://owner/usr_x/concierge', contactKind: 'peer_agent', displayName: '迟到申请', isOwnerSelf: false, isAgentSelf: false, muted: false, blocked: false, friendshipStatus: 'pending_inbound', revision: 1 }],
    }))
    await Promise.all([lateWechatPromise, lateContactsPromise])
    expect(topbar.wechatBindModal.getEndpoints()).toEqual([])
    expect(topbar.imContactsModal.getContacts()).toEqual([])

    // Now Bob logs in; backend suffers a transient 500 on `/im/contacts` — Bob MUST NEVER see Alice's contacts/alias/WeChat/comms!
    mode = 'bob_500'
    state.me = { authenticated: true, isGuest: false, subject: 'usr_bob', name: 'Bob', wechatBindEligible: true, wechatVaultConfigured: true }
    topbar.sync()
    expect(topbar.getCommsUnreadCount()).toBe(0)
    expect(env.doc.getElementById('v5-avatar-status-dot')).toBeNull()

    await topbar.openSettingsCenter({ tab: 'assistant' })
    const bobStageText = env.doc.getElementById('v5-sc-modal')!.textContent
    expect(bobStageText).not.toContain('爱丽丝殿下')
    expect(bobStageText).not.toContain('秘密联系人')
    expect(topbar.imContactsModal.getContacts()).toEqual([])

    topbar.destroy()
  })
})
