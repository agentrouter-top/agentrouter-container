import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { build } from 'esbuild'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { readResolvedWebCss, WEB_DIR } from './helpers/read-web-css.ts'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createImContactsModalController } from '../web/features/v5-shell/im-contacts-modal.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { IM_CONTACTS_COPY } from '../web/features/v5-shell/im-contacts-view.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createTopbarPopoversController } from '../web/features/v5-shell/topbar-popovers.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createS2dStream } from '../web/features/v5-stream/s2d-stream.js'
import {
  formatAudioDuration,
  isInlineAudioAttachment,
  renderInlineAudioBar,
  resolveSafeAudioUrl,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/inline-audio-bar.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { state, syncChatAndPreviewProject } from '../web/modules/state.js'

const BANNED_JARGON_RE =
  /\b(?:URI|MCP|Mesh|iLink|Token|IndexedDB|ASR|WAV|PCM|RMS|Webhook|SSRF|AES|Gotenberg|PGlite|k3s|subject|revision|KV-cache|agent_contacts)\b|human:\/\/|agent:\/\/|conv:dm|通道|租约|沙箱|分片|\b(?:prj|imc|mpl)_[a-z0-9_-]+/i

type MockContact = Record<string, unknown> & {
  id: string
  isOwnerSelf: boolean
  revision: number
}

class MiniText {
  nodeType = 3
  textContent: string
  parentNode: MiniEl | null = null
  constructor(t: string) { this.textContent = String(t) }
}

class MiniEl {
  nodeType = 1
  tagName: string
  id = ''; type = ''; value = ''; src = ''; preload = ''
  controls = false; disabled = false; scrollTop = 0; scrollHeight = 0; clientHeight = 0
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
    else if (k === 'type') this.type = s; else if (k === 'value') this.value = s; else if (k === 'src') this.src = s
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
  const body = new MiniEl('BODY'), topbarHost = new MiniEl('DIV'), acctHost = new MiniEl('DIV')
  topbarHost.id = 'v5-shell-topbar-mount'; acctHost.id = 'v5-shell-account-popover-mount'
  body.append(topbarHost, acctHost)
  type Entry = { fn: (e: unknown) => void; cap: boolean }
  const dl = new Map<string, Entry[]>(), wl = new Map<string, Entry[]>()
  const capOf = (o?: unknown) => (typeof o === 'boolean' ? o : Boolean((o as { capture?: boolean } | null)?.capture))
  const add = (m: Map<string, Entry[]>, t: string, fn: (e: unknown) => void, o?: unknown) => m.set(t, [...(m.get(t) ?? []), { fn, cap: capOf(o) }])
  const rem = (m: Map<string, Entry[]>, t: string, fn: (e: unknown) => void, o?: unknown) => { const c = capOf(o); m.set(t, (m.get(t) ?? []).filter((x) => !(x.fn === fn && x.cap === c))) }
  const confirmSpy = vi.fn(), clipboardWrite = vi.fn(async () => {})
  const doc = {
    body, createElement: (t: string) => new MiniEl(t), createElementNS: (_ns: string, t: string) => new MiniEl(t),
    createTextNode: (t: string) => new MiniText(t), getElementById: (id: string) => body.querySelector(`#${id}`),
    querySelector: (s: string) => body.querySelector(s), querySelectorAll: (s: string) => body.querySelectorAll(s),
    addEventListener: (t: string, f: (e: unknown) => void, o?: unknown) => add(dl, t, f, o),
    removeEventListener: (t: string, f: (e: unknown) => void, o?: unknown) => rem(dl, t, f, o),
  }
  const win = {
    document: doc, innerWidth: 1440, innerHeight: 900, confirm: confirmSpy,
    location: { origin: 'https://xuzhang.example.com', reload: vi.fn() },
    navigator: { clipboard: { writeText: clipboardWrite } },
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
  return { doc, win, body, topbarHost, acctHost, confirmSpy, clipboardWrite }
}

const jsonResp = (status: number, body: Record<string, unknown>) => ({ ok: status >= 200 && status < 300, status, json: async () => body })

const mkContacts = (): MockContact[] => [
  { id: 'imc_agent001', ownerSubject: 'usr_a', contactUri: 'agent://owner/usr_a/concierge', contactKind: 'peer_agent', displayName: '小序', avatarFileId: 'fil_ava1', alias: null, relationshipLabel: null, vibeNotes: null, isOwnerSelf: false, isAgentSelf: true, muted: false, blocked: false, friendshipStatus: 'none', friendRequestNote: null, revision: 1, updatedBy: 'agent' },
  { id: 'imc_selfweb', ownerSubject: 'usr_a', contactUri: 'human://web/usr_a', contactKind: 'human', displayName: null, avatarFileId: null, alias: '陛下', relationshipLabel: '本人', vibeNotes: '轻松幽默', isOwnerSelf: true, isAgentSelf: false, muted: false, blocked: false, friendshipStatus: 'none', friendRequestNote: null, revision: 2, updatedBy: 'agent' },
  { id: 'imc_selfwx', ownerSubject: 'usr_a', contactUri: 'human://wechat/wx_alice', contactKind: 'human', displayName: null, avatarFileId: null, alias: '陛下', relationshipLabel: '本人', vibeNotes: '轻松幽默', isOwnerSelf: true, isAgentSelf: false, muted: false, blocked: false, friendshipStatus: 'none', friendRequestNote: null, transportEndpointId: 'eep_wx1', revision: 2, updatedBy: 'agent' },
  { id: 'imc_peer01', ownerSubject: 'usr_a', contactUri: 'agent://owner/usr_b/concierge', contactKind: 'peer_agent', displayName: '李工的助手', avatarFileId: null, alias: '李工', relationshipLabel: '同事', vibeNotes: '简洁直接', isOwnerSelf: false, isAgentSelf: false, muted: false, blocked: false, friendshipStatus: 'accepted', friendRequestNote: null, revision: 1, updatedBy: 'owner' },
  { id: 'imc_pend01', ownerSubject: 'usr_a', contactUri: 'agent://owner/usr_c/concierge', contactKind: 'peer_agent', displayName: '王总的助手', avatarFileId: null, alias: null, relationshipLabel: null, vibeNotes: null, isOwnerSelf: false, isAgentSelf: false, muted: false, blocked: false, friendshipStatus: 'pending_inbound', friendRequestNote: '一起对接二期报价表', revision: 1, updatedBy: 'system' },
  { id: 'imc_pend02', ownerSubject: 'usr_a', contactUri: 'agent://owner/usr_d/concierge', contactKind: 'peer_agent', displayName: '周总助手', avatarFileId: null, alias: null, relationshipLabel: null, vibeNotes: null, isOwnerSelf: false, isAgentSelf: false, muted: false, blocked: false, friendshipStatus: 'pending_inbound', friendRequestNote: '同步进度', revision: 1, updatedBy: 'system' },
]

describe('V5.1 Agent QQ PR-Q2 · Owner Contacts Drawer & Inline Audio Playback Bar', () => {
  afterEach(() => {
    vi.restoreAllMocks(); state.me = null; state.projects = []
    syncChatAndPreviewProject({ project: null, files: [] })
  })

  it('1. Enforces line ceilings, zero blur/raw-HTML/native-dialog/jargon, CSS cascade & esbuild bundle', async () => {
    const files = [
      ['im-contacts-modal.js', path.join(WEB_DIR, 'features/v5-shell/im-contacts-modal.js'), 580],
      ['im-contacts-view.js', path.join(WEB_DIR, 'features/v5-shell/im-contacts-view.js'), 580],
      ['im-contacts.css', path.join(WEB_DIR, 'styles/features/v5-shell/im-contacts.css'), 240],
      ['notify-popover.js', path.join(WEB_DIR, 'features/v5-shell/notify-popover.js'), 200],
      ['account-popover.js', path.join(WEB_DIR, 'features/v5-shell/account-popover.js'), 800],
      ['topbar-popovers.js', path.join(WEB_DIR, 'features/v5-shell/topbar-popovers.js'), 800],
      ['inline-audio-bar.js', path.join(WEB_DIR, 'modules/inline-audio-bar.js'), 200],
      ['timeline-renderer.js', path.join(WEB_DIR, 'views/timeline-renderer.js'), 800],
      ['styles/features/v5-stream/index.css', path.join(WEB_DIR, 'styles/features/v5-stream/index.css'), 800],
    ] as const
    const bannedCode = [/\bbackdrop-filter\b/i, /-webkit-backdrop-filter/i, /\.innerHTML\s*=/, /\.outerHTML\s*=/, /\.insertAdjacentHTML\b/, /\bwindow\.(?:confirm|alert|prompt)\b/, /human:\/\//i, /agent:\/\//i, /conv:dm/i, /沙箱/, /租约/, /分片/]
    for (const [label, fp, maxL] of files) {
      const src = await readFile(fp, 'utf8')
      expect(src.split('\n').length, `${label} > ${maxL}L`).toBeLessThanOrEqual(maxL)
      for (const re of bannedCode) expect(re.test(src), `${label} matched ${re}`).toBe(false)
      if (label.endsWith('.css')) expect(src.endsWith('\n')).toBe(true)
    }
    for (const [k, v] of Object.entries(IM_CONTACTS_COPY as Record<string, string>)) {
      expect(BANNED_JARGON_RE.test(String(v)), `IM_CONTACTS_COPY.${k} jargon`).toBe(false)
    }
    const css = await readResolvedWebCss()
    expect(css).toContain('.v5-imc-modal')
    expect(css).toContain('width: min(480px, calc(100vw - 24px))')
    expect(css).toContain('.v5-audio-bar')
    expect(css).toContain('.v5-audio-player')
    const bundleRes = await build({
      entryPoints: [files[0][1], files[1][1], files[4][1], files[5][1], files[6][1]],
      bundle: true, format: 'esm', platform: 'browser', write: false, outdir: 'out',
    })
    expect(bundleRes.errors).toEqual([])
  })

  it('2. Runs 1-click reset, pending accept & reject, avatar fallback, inline edit, mute/block, two-tap unfriend & Esc flow', async () => {
    const env = createDomEnv()
    state.me = { authenticated: true, isGuest: false, subject: 'usr_a', name: 'Alice' }
    let list: MockContact[] = mkContacts()
    const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = []
    const toastSpy = vi.fn()

    const fetchMock = vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method || 'GET'
      const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : undefined
      calls.push({ url, method, body })
      if (url === '/api/container/v1/im/contacts' && method === 'GET') return jsonResp(200, { ok: true, contacts: list })
      if (url === '/api/container/v1/im/reset-owner-defaults' && method === 'POST') {
        list = list.map((c) => (c.isOwnerSelf ? { ...c, alias: null, vibeNotes: null, revision: c.revision + 1 } : c))
        return jsonResp(200, { ok: true, resetCount: 2, contacts: list.filter((c) => c.isOwnerSelf) })
      }
      const pm = url.match(/^\/api\/container\/v1\/im\/contacts\/([^/]+)$/)
      if (pm && method === 'PATCH') {
        list = list.map((c) => (c.id === pm[1] ? { ...c, ...body } : c))
        return jsonResp(200, { ok: true, contact: list.find((c) => c.id === pm[1]) })
      }
      const rm = url.match(/^\/api\/container\/v1\/im\/friend-requests\/([^/]+)\/respond$/)
      if (rm && method === 'POST') {
        const action = String(body?.action || '')
        const st = action === 'accept' ? 'accepted' : action === 'reject' ? 'rejected' : 'none'
        list = list.map((c) => (c.id === rm[1] ? { ...c, friendshipStatus: st } : c))
        return jsonResp(200, { ok: true, contact: list.find((c) => c.id === rm[1]), action })
      }
      return jsonResp(404, {})
    })

    const topbar = createTopbarPopoversController({
      topbarMountEl: env.topbarHost, accountMountEl: env.acctHost, doc: env.doc, win: env.win, fetchImpl: fetchMock, onShowToast: toastSpy,
    })
    topbar.openAccountPopover()
    await vi.waitFor(() => expect(env.doc.getElementById('v5-acct-settings-status')?.textContent).toContain('2 条申请'))
    const acctBtn = env.doc.getElementById('v5-acct-btn-settings-center')!
    expect(acctBtn.textContent).toContain('助手与设置')
    expect(BANNED_JARGON_RE.test(acctBtn.textContent)).toBe(false)

    acctBtn.click()
    await vi.waitFor(() => expect(topbar.imContactsModal.getState().viewMode).toBe('ready'))
    expect(topbar.settingsCenter.isOpen()).toBe(true)
    expect(topbar.settingsCenter.getActiveTab()).toBe('assistant')
    const modalEl = env.doc.getElementById('v5-sc-modal')!
    expect(modalEl.textContent).toContain('当前称呼：陛下 · 气氛：轻松幽默')
    expect(modalEl.textContent).toContain('称呼仅用于聊天互动，所有正式交付文档始终保持商务专业。')
    expect(modalEl.textContent).toContain('本人（网页）')
    expect(modalEl.textContent).toContain('本人（微信）')
    expect(modalEl.textContent).toContain('待处理好友申请（2）')
    expect(BANNED_JARGON_RE.test(modalEl.textContent)).toBe(false)

    const avaImg = modalEl.querySelector('img')!
    expect(avaImg.getAttribute('src')).toBe('/api/container/v1/im/contacts/imc_agent001/avatar')
    avaImg.dispatchEvent({ type: 'error' })
    expect(modalEl.querySelector('img')).toBeNull()
    expect(modalEl.querySelector('.v5-imc-avatar-mono')?.textContent).toBe('小')

    // 1-Click Anti-Embarrassment Reset (ZERO confirm!) preserves all non-owner contacts
    env.doc.getElementById('v5-imc-reset-btn')!.click()
    await vi.waitFor(() => expect(env.doc.getElementById('v5-imc-owner-summary')?.textContent).toBe('当前称呼：您（商务默认）'))
    expect(env.confirmSpy).not.toHaveBeenCalled()
    expect(toastSpy).toHaveBeenCalledWith('已恢复商务默认称呼，下一条回复立即生效', 'ok', 3200)
    expect(modalEl.textContent).toContain('李工的助手')

    // Accept & reject pending friend requests
    env.doc.querySelector('[data-imc-accept="imc_pend01"]')!.click()
    await vi.waitFor(() => expect(topbar.imContactsModal.getPendingCount()).toBe(1))
    env.doc.querySelector('[data-imc-reject="imc_pend02"]')!.click()
    await vi.waitFor(() => expect(env.doc.getElementById('v5-imc-pending-section')).toBeNull())

    // Esc cancels inline edit before closing modal; save updates agentSelf & peer alias/rel
    env.doc.querySelector('[data-imc-edit="imc_agent001"]')!.click()
    env.win.dispatchKeydown('Escape')
    expect(topbar.imContactsModal.isOpen()).toBe(true)
    expect(env.doc.getElementById('v5-imc-edit-name')).toBeNull()

    env.doc.querySelector('[data-imc-edit="imc_agent001"]')!.click()
    const nameIn = env.doc.getElementById('v5-imc-edit-name')!
    nameIn.value = '小序pro'; nameIn.dispatchEvent({ type: 'input' })
    env.doc.getElementById('v5-imc-edit-save')!.click()
    await vi.waitFor(() => expect(modalEl.textContent).toContain('小序pro'))

    env.doc.querySelector('[data-imc-edit="imc_peer01"]')!.click()
    const aliasIn = env.doc.getElementById('v5-imc-edit-alias')!, relIn = env.doc.getElementById('v5-imc-edit-rel')!
    aliasIn.value = '李总'; aliasIn.dispatchEvent({ type: 'input' })
    relIn.value = '合作伙伴'; relIn.dispatchEvent({ type: 'input' })
    env.doc.getElementById('v5-imc-edit-save')!.click()
    await vi.waitFor(() => expect(modalEl.textContent).toContain('李总'))

    // Mute, block, and inline two-tap unfriend (ZERO window.confirm!)
    env.doc.querySelector('[data-imc-mute="imc_peer01"]')!.click()
    await vi.waitFor(() => expect(env.doc.querySelector('[data-imc-mute="imc_peer01"]')?.textContent).toBe('取消静音'))
    env.doc.querySelector('[data-imc-block="imc_peer01"]')!.click()
    await vi.waitFor(() => expect(env.doc.querySelector('[data-imc-block="imc_peer01"]')?.textContent).toBe('解除屏蔽'))

    env.doc.querySelector('[data-imc-unfriend="imc_peer01"]')!.click()
    expect(env.confirmSpy).not.toHaveBeenCalled()
    const confirmUnfriend = env.doc.querySelector('[data-imc-unfriend-confirm="imc_peer01"]')!
    expect(confirmUnfriend.textContent).toBe('确认解除')
    confirmUnfriend.click()
    await vi.waitFor(() => expect(env.doc.querySelector('[data-imc-unfriend-confirm="imc_peer01"]')).toBeNull())
    expect(calls).toContainEqual({ url: '/api/container/v1/im/friend-requests/imc_peer01/respond', method: 'POST', body: { action: 'unfriend' } })

    env.win.dispatchKeydown('Escape')
    expect(topbar.imContactsModal.isOpen()).toBe(false)
    topbar.destroy()
  })

  it('3. Handles My Card copy, friend request paste submit, friendly error copy & guest 403 guidance', async () => {
    const env = createDomEnv()
    state.me = { authenticated: true, isGuest: false, subject: 'usr_a', name: 'Alice' }
    let cardMode: 'ok' | 'guest403' = 'ok'
    let reqMode: 'ok' | 'expired' | 'rate429' = 'ok'
    const toastSpy = vi.fn()

    const fetchMock = vi.fn(async (url: string, init?: { method?: string }) => {
      if (url === '/api/container/v1/im/contacts') return jsonResp(200, { ok: true, contacts: [] })
      if (url === '/api/container/v1/im/my-card') {
        return cardMode === 'guest403'
          ? jsonResp(403, { error: { code: 'guest_forbidden' } })
          : jsonResp(200, { ok: true, contactCard: 'arcard_v1.payload.sig', displayName: '小序' })
      }
      if (url === '/api/container/v1/im/friend-requests' && init?.method === 'POST') {
        if (reqMode === 'expired') return jsonResp(400, { error: { code: 'expired_contact_card' } })
        if (reqMode === 'rate429') return jsonResp(429, { error: { code: 'rate_limited' } })
        return jsonResp(200, { ok: true, contact: { id: 'imc_out1', ownerSubject: 'usr_a', contactUri: 'agent://owner/usr_z/concierge', contactKind: 'peer_agent', displayName: '对方助手', friendshipStatus: 'pending_outbound', isOwnerSelf: false, isAgentSelf: false, muted: false, blocked: false, revision: 1, updatedBy: 'owner' } })
      }
      return jsonResp(404, {})
    })

    const modal = createImContactsModalController({ doc: env.doc, win: env.win, fetchImpl: fetchMock, onShowToast: toastSpy, onOpenIdentityDialog: vi.fn() })
    await modal.open()
    env.doc.getElementById('v5-imc-copy-card-btn')!.click()
    await vi.waitFor(() => expect(env.clipboardWrite).toHaveBeenCalledWith('arcard_v1.payload.sig'))
    expect(toastSpy).toHaveBeenCalled()

    const cardIn = env.doc.getElementById('v5-imc-card-input')!, greetIn = env.doc.getElementById('v5-imc-greeting-input')!
    cardIn.value = 'arcard_v1.peer.sig'; cardIn.dispatchEvent({ type: 'input' })
    greetIn.value = '合作愉快'; greetIn.dispatchEvent({ type: 'input' })
    env.doc.getElementById('v5-imc-send-req-btn')!.click()
    await vi.waitFor(() => expect(env.doc.getElementById('v5-imc-req-feedback')?.textContent).toContain('好友申请已发送'))

    reqMode = 'expired'; cardIn.value = 'arcard_v1.old.sig'; cardIn.dispatchEvent({ type: 'input' })
    env.doc.getElementById('v5-imc-send-req-btn')!.click()
    await vi.waitFor(() => expect(env.doc.getElementById('v5-imc-req-feedback')?.textContent).toContain('名片码已过期'))

    reqMode = 'rate429'
    env.doc.getElementById('v5-imc-send-req-btn')!.click()
    await vi.waitFor(() => expect(env.doc.getElementById('v5-imc-req-feedback')?.textContent).toContain('过于频繁'))
    modal.destroy()

    cardMode = 'guest403'
    state.me = { authenticated: true, isGuest: true, subject: 'gst_1', name: '访客' }
    const guestModal = createImContactsModalController({ doc: env.doc, win: env.win, fetchImpl: fetchMock, onOpenIdentityDialog: vi.fn() })
    await guestModal.open()
    env.doc.getElementById('v5-imc-copy-card-btn')!.click()
    await vi.waitFor(() => expect(env.doc.getElementById('v5-imc-card-feedback')?.textContent).toContain('登录正式账号后可生成专属助手名片码'))
    expect(BANNED_JARGON_RE.test(env.doc.getElementById('v5-imc-modal')!.textContent)).toBe(false)
    guestModal.destroy()
  })

  it('4. Renders native porcelain inline <audio controls preload="metadata"> bar & blocks unsafe URLs', () => {
    const env = createDomEnv()
    const origin = 'https://xuzhang.example.com'
    expect(formatAudioDuration(12_000)).toBe('0:12')
    expect(formatAudioDuration(75_000)).toBe('1:15')
    expect(isInlineAudioAttachment({ kind: 'audio', url: '/api/a.mp3' })).toBe(true)
    expect(isInlineAudioAttachment({ mimeType: 'audio/mpeg', url: '/api/a.mp3' })).toBe(true)
    expect(isInlineAudioAttachment({ kind: 'voice', mimeType: 'audio/webm' })).toBe(false)

    expect(resolveSafeAudioUrl({ kind: 'audio', url: '/api/container/v1/projects/p1/files/f1/download?inline=1' }, { origin }))
      .toBe('/api/container/v1/projects/p1/files/f1/download?inline=1')
    expect(resolveSafeAudioUrl({ kind: 'audio', url: 'https://xuzhang.example.com/api/audio/1.mp3' }, { origin }))
      .toBe('https://xuzhang.example.com/api/audio/1.mp3')
    expect(resolveSafeAudioUrl({ kind: 'audio', fileId: 'fil_voice1' }, { projectId: 'prj_1' }))
      .toBe('/api/container/v1/projects/prj_1/files/fil_voice1/download?inline=1')
    for (const bad of ['javascript:alert(1)', 'JAVASCRIPT:void(0)', 'data:audio/mpeg;base64,AA', 'blob:https://xuzhang.example.com/1', '//evil.example/a.mp3', 'https://evil.example/a.mp3', '/static/x.mp3']) {
      expect(resolveSafeAudioUrl({ kind: 'audio', url: bad }, { origin }), `must block ${bad}`).toBeNull()
      expect(renderInlineAudioBar({ attachment: { kind: 'audio', url: bad }, doc: env.doc, origin })).toBeNull()
    }
    const fallbackBar = renderInlineAudioBar({ attachment: { kind: 'audio', url: '/api/a.mp3' }, doc: env.doc, origin })!
    expect(fallbackBar.textContent).toContain('语音回复')

    const mountEl = new MiniEl('DIV'); env.body.appendChild(mountEl)
    const stream = createS2dStream({ mountEl, doc: env.doc })
    stream.sync({
      projectId: 'prj_audio_1',
      events: [{
        seq: 1, actor: { role: 'agent' }, createdAt: '2026-12-28T01:00:00.000Z',
        payload: {
          kind: 'text', body: '已为您整理完毕。',
          attachments: [
            { kind: 'audio', url: '/api/container/v1/projects/prj_audio_1/files/fil_a1/download?inline=1', filename: '语音回复.mp3', mimeType: 'audio/mpeg', durationMs: 12_000 },
            { kind: 'audio', url: 'javascript:alert(1)', filename: 'evil.mp3', mimeType: 'audio/mpeg', durationMs: 5_000 },
          ],
        },
      }],
    })
    const audioEls = mountEl.querySelectorAll('audio')
    expect(audioEls).toHaveLength(1)
    expect(audioEls[0]!.getAttribute('controls')).toBe('')
    expect(audioEls[0]!.getAttribute('preload')).toBe('metadata')
    expect(audioEls[0]!.getAttribute('src')).toBe('/api/container/v1/projects/prj_audio_1/files/fil_a1/download?inline=1')
    expect(mountEl.textContent).toContain('语音回复.mp3')
    expect(mountEl.textContent).toContain('0:12')
    expect(BANNED_JARGON_RE.test(mountEl.textContent)).toBe(false)
    stream.destroy()
  })

  it('5. [P1-5 & P1-7] Clears cachedCard across sign-out/subject-switch/rename and excludes blocked pending_inbound contacts', async () => {
    const env = createDomEnv()
    let myCardFetches = 0
    const blockedPendingContacts = [
      {
        id: 'imc_self_agent', ownerSubject: 'usr_a', contactUri: 'agent://owner/usr_a/concierge', contactKind: 'peer_agent',
        displayName: '小序A', isOwnerSelf: false, isAgentSelf: true, muted: false, blocked: false, friendshipStatus: 'none', revision: 1, updatedBy: 'owner',
      },
      {
        id: 'imc_pend_blocked', ownerSubject: 'usr_a', contactUri: 'agent://owner/usr_spam/concierge', contactKind: 'peer_agent',
        displayName: '被屏蔽申请', isOwnerSelf: false, isAgentSelf: false, muted: false, blocked: true, friendshipStatus: 'pending_inbound', revision: 1, updatedBy: 'owner',
      },
      {
        id: 'imc_pend_live', ownerSubject: 'usr_a', contactUri: 'agent://owner/usr_good/concierge', contactKind: 'peer_agent',
        displayName: '正常申请', isOwnerSelf: false, isAgentSelf: false, muted: false, blocked: false, friendshipStatus: 'pending_inbound', revision: 1, updatedBy: 'system',
      },
    ]

    const fetchMock = vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      if (url === '/api/container/v1/im/contacts') {
        return jsonResp(200, { ok: true, contacts: blockedPendingContacts })
      }
      if (url === '/api/container/v1/im/contacts/imc_self_agent' && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body || '{}'))
        return jsonResp(200, { ok: true, contact: { ...blockedPendingContacts[0], displayName: body.displayName } })
      }
      if (url === '/api/container/v1/im/my-card') {
        myCardFetches += 1
        if (state.me?.isGuest) return jsonResp(403, { error: { code: 'guest_forbidden' } })
        return jsonResp(200, { ok: true, contactCard: `arcard_v1.${state.me?.subject}.v${myCardFetches}` })
      }
      return jsonResp(404, {})
    })

    // 1. P1-5: blocked pending_inbound is excluded from pending count & pending section, but stays visible in contacts list
    state.me = { authenticated: true, isGuest: false, subject: 'usr_a', name: 'Alice' }
    const modal = createImContactsModalController({ doc: env.doc, win: env.win, fetchImpl: fetchMock, onOpenIdentityDialog: vi.fn() })
    await modal.open()
    expect(modal.getPendingCount()).toBe(1)
    expect(env.doc.querySelector('[data-imc-pending-id="imc_pend_live"]')).toBeTruthy()
    expect(env.doc.querySelector('[data-imc-pending-id="imc_pend_blocked"]')).toBeNull()
    expect(env.doc.querySelector('[data-imc-contact-id="imc_pend_blocked"]')).toBeTruthy()

    // 2. P1-7: User A copies card -> cached -> rename invalidates cache -> re-fetches!
    env.doc.getElementById('v5-imc-copy-card-btn')!.click()
    await vi.waitFor(() => expect(env.clipboardWrite).toHaveBeenLastCalledWith('arcard_v1.usr_a.v1'))
    expect(myCardFetches).toBe(1)

    env.doc.querySelector('[data-imc-edit="imc_self_agent"]')!.click()
    const nameIn = env.doc.getElementById('v5-imc-edit-name')!
    nameIn.value = '小序新名'; nameIn.dispatchEvent({ type: 'input' })
    env.doc.getElementById('v5-imc-edit-save')!.click()
    await vi.waitFor(() => expect(env.doc.getElementById('v5-imc-inline-editor')).toBeNull())

    env.doc.getElementById('v5-imc-copy-card-btn')!.click()
    await vi.waitFor(() => expect(env.clipboardWrite).toHaveBeenLastCalledWith('arcard_v1.usr_a.v2'))
    expect(myCardFetches).toBe(2)

    // 3. P1-7: Sign out (`close()`) -> Guest logs into SAME SPA session -> MUST hit /my-card (403), NEVER copy User A's card!
    modal.close()
    state.me = { authenticated: true, isGuest: true, subject: 'gst_next', name: '访客' }
    await modal.open()
    env.doc.getElementById('v5-imc-copy-card-btn')!.click()
    await vi.waitFor(() => expect(env.doc.getElementById('v5-imc-card-feedback')?.textContent).toContain('登录正式账号后可生成专属助手名片码'))
    expect(myCardFetches).toBe(3)
    expect(env.clipboardWrite).toHaveBeenCalledTimes(2) // Guest never copied User A's card!

    // 4. P1-7: User B logs in without close() -> open() detects subject change and fetches User B's card!
    state.me = { authenticated: true, isGuest: false, subject: 'usr_b', name: 'Bob' }
    await modal.open()
    env.doc.getElementById('v5-imc-copy-card-btn')!.click()
    await vi.waitFor(() => expect(env.clipboardWrite).toHaveBeenLastCalledWith('arcard_v1.usr_b.v4'))
    expect(myCardFetches).toBe(4)
    modal.destroy()
  })
})
