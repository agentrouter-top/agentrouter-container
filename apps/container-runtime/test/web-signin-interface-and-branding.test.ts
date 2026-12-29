import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BID_DELIVERY_RECIPE_V1 } from '@agentrouter-top/container-protocol'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createIdentityDialogController } from '../web/features/v5-shell/identity-dialog.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { resolveRecipeBranding } from '../web/modules/oidc-link-helper.js'
import {
  attemptSilentSessionJoin,
  completeSameOriginCallback,
  signOutUnifiedSession,
  validateSameOriginCallbackUrl,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/signin-interface.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { state } from '../web/modules/state.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..', 'web')

class MiniNode {
  nodeType = 1
  tagName: string
  id = ''
  type = ''
  name = ''
  href = ''
  value = ''
  placeholder = ''
  disabled = false
  className = ''
  dataset: Record<string, string> = {}
  attributes = new Map<string, string>()
  childNodes: MiniNode[] = []
  parentNode: MiniNode | null = null
  listeners = new Map<string, Array<(ev: Record<string, unknown>) => void>>()
  private _text = ''
  constructor(tag = 'DIV') { this.tagName = tag.toUpperCase() }
  get firstChild(): MiniNode | null { return this.childNodes[0] || null }
  get textContent(): string { return this.childNodes.length ? this.childNodes.map((c) => c.textContent).join('') : this._text }
  set textContent(v: string) { this._text = String(v ?? ''); this.childNodes = [] }
  classList = {
    add: (...cls: string[]) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); cls.forEach((c) => c && s.add(c)); this.className = Array.from(s).join(' ') },
    remove: (...cls: string[]) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); cls.forEach((c) => s.delete(c)); this.className = Array.from(s).join(' ') },
    toggle: (c: string, f?: boolean) => { const n = f !== undefined ? Boolean(f) : !this.classList.contains(c); if (n) this.classList.add(c); else this.classList.remove(c); return n },
    contains: (c: string) => this.className.split(/\s+/).includes(c),
  }
  appendChild(c: MiniNode) { c.parentNode = this; this.childNodes.push(c); return c }
  removeChild(c: MiniNode) { const i = this.childNodes.indexOf(c); if (i >= 0) this.childNodes.splice(i, 1); c.parentNode = null; return c }
  setAttribute(k: string, v: string) { this.attributes.set(k, String(v)); if (k === 'id') this.id = String(v) }
  getAttribute(k: string) { return this.attributes.get(k) ?? null }
  addEventListener(t: string, fn: (ev: Record<string, unknown>) => void) { this.listeners.set(t, [...(this.listeners.get(t) || []), fn]) }
  focus = vi.fn()
  trigger(type: string, ev: Record<string, unknown> = {}) { for (const fn of this.listeners.get(type) || []) fn({ target: this, preventDefault() {}, ...ev }) }
  matches(sel: string): boolean {
    if (sel.startsWith('#')) return this.id === sel.slice(1)
    if (sel.startsWith('.')) return this.classList.contains(sel.slice(1))
    return this.tagName === sel.toUpperCase()
  }
  querySelector(sel: string): MiniNode | null {
    for (const c of this.childNodes) { if (c.matches(sel)) return c; const hit = c.querySelector(sel); if (hit) return hit }
    return null
  }
}

function makeStubEnv(origin = 'https://desk.agentrouter.top') {
  const store = new Map<string, string>()
  const assign = vi.fn()
  const host = new MiniNode('DIV')
  host.id = 'v5-shell-identity-dialog-mount'
  const doc = {
    body: host,
    createElement: (tag: string) => new MiniNode(tag),
    createElementNS: (_ns: string, tag: string) => new MiniNode(tag),
    createTextNode: (t: string) => { const n = new MiniNode('#text'); n.textContent = t; return n },
    getElementById: (id: string) => (host.id === id ? host : host.querySelector(`#${id}`)),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }
  const win = {
    location: { origin, pathname: '/', search: '', hash: '', href: `${origin}/`, assign },
    history: { replaceState: vi.fn() },
    sessionStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, String(v)) },
      removeItem: (k: string) => { store.delete(k) },
    },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }
  return { doc, win, host, assign, store }
}

const origMe = state.me
const origDef = state.definition
afterEach(() => { state.me = origMe; state.definition = origDef })

function jsonRes(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) }
}

describe('Unified signin.agentrouter.top Browser Auth & Dynamic Recipe Branding', () => {
  it('1. silently joins shared cross-site session via /continue & falls back quietly on NO_SESSION', async () => {
    const { win } = makeStubEnv()
    const fetchOk = vi.fn(async (url: string, opts?: Record<string, unknown>) => {
      if (url === 'https://signin.agentrouter.top/session') {
        expect(opts?.credentials).toBe('include')
        return jsonRes({ signedIn: true })
      }
      if (url === '/api/container/v1/auth/oidc/start') return jsonRes({ authRequest: 'V2_12345', signinInterfaceUrl: 'https://signin.agentrouter.top' })
      if (url === 'https://signin.agentrouter.top/continue') {
        expect(opts?.credentials).toBe('include')
        return jsonRes({ callbackUrl: 'https://desk.agentrouter.top/api/container/v1/auth/oidc/callback?code=c1&state=s1' })
      }
      if (url.startsWith('https://desk.agentrouter.top/api/container/v1/auth/oidc/callback')) return jsonRes({ authenticated: true })
      throw new Error(`unexpected url ${url}`)
    })

    const joined = await attemptSilentSessionJoin({
      me: { authenticated: false, authMode: 'oidc', auth: { mode: 'oidc', signinInterfaceUrl: 'https://signin.agentrouter.top', signinHint: true } },
      win,
      fetchImpl: fetchOk,
      refreshMe: async () => ({ authenticated: true, subject: 'sub_1', displayName: '罗总' }),
    })
    expect(joined).toMatchObject({ joined: true, navigated: false, me: { authenticated: true, subject: 'sub_1' } })

    // DESK-4: Quiet 200 GET /session check (ZERO /oidc/start churn & ZERO 401 /continue console errors!)
    const { win: win2 } = makeStubEnv()
    const fetchNoSess = vi.fn(async (url: string) => {
      if (url === 'https://signin.agentrouter.top/session') return jsonRes({ signedIn: false })
      throw new Error(`must not call ${url} when /session returns signedIn:false`)
    })
    const first = await attemptSilentSessionJoin({
      me: { authenticated: false, authMode: 'oidc', auth: { mode: 'oidc', signinInterfaceUrl: 'https://signin.agentrouter.top', signinHint: false } },
      win: win2,
      fetchImpl: fetchNoSess,
    })
    expect(first).toEqual({ joined: false, reason: 'NO_SESSION' })
    const second = await attemptSilentSessionJoin({
      me: { authenticated: false, authMode: 'oidc', auth: { mode: 'oidc', signinInterfaceUrl: 'https://signin.agentrouter.top', signinHint: false } },
      win: win2,
      fetchImpl: fetchNoSess,
    })
    expect(second).toEqual({ joined: false, reason: 'already_probed' })
    expect(fetchNoSess).toHaveBeenCalledTimes(1)
  })

  it('2. completes in-app sign-in + email verification step inside porcelain IdentityDialog (zero ZITADEL redirect)', async () => {
    const { doc, win, host } = makeStubEnv()
    state.definition = { name: '小书桌', branding: { title: '小书桌 · 智能协作交付空间' }, canvasPolicy: { storefrontEnabled: true } }
    state.me = { authenticated: false, authMode: 'oidc', auth: { mode: 'oidc', signinInterfaceUrl: 'https://signin.agentrouter.top', signinHint: false } }

    const fetchImpl = vi.fn(async (url: string, opts?: Record<string, unknown>) => {
      if (url === '/api/container/v1/auth/oidc/start') return jsonRes({ authRequest: 'V2_req_1' })
      if (url === 'https://signin.agentrouter.top/sign-in') {
        expect(opts?.credentials).toBe('include')
        return jsonRes({ next: 'verify_email', email: 'luo@example.com' })
      }
      if (url === 'https://signin.agentrouter.top/verify-email') {
        expect(JSON.parse(String(opts?.body))).toEqual({ authRequest: 'V2_req_1', code: 'ABC123' })
        return jsonRes({ callbackUrl: 'https://desk.agentrouter.top/api/container/v1/auth/oidc/callback?code=ok&state=st' })
      }
      if (url.startsWith('https://desk.agentrouter.top/api/container/v1/auth/oidc/callback')) return jsonRes({ authenticated: true })
      throw new Error(`unexpected ${url}`)
    })

    const onAuthSuccess = vi.fn()
    const ctrl = createIdentityDialogController({
      mountEl: host, doc, win, fetchImpl, onAuthSuccess,
      authApi: { getMe: async () => ({ authenticated: true, subject: 'u_luo' }) },
    })

    ctrl.open('login')
    expect(host.textContent).toContain('「小书桌」个人工作台')
    expect(host.querySelector('#v5-ar-in-user')).toBeTruthy()
    expect(host.querySelector('#v5-ar-in-pass')).toBeTruthy()
    expect(host.textContent).not.toContain('前往统一身份认证登录')

    host.querySelector('#v5-ar-in-user')!.trigger('input', { target: { value: 'luo@example.com' } })
    host.querySelector('#v5-ar-in-pass')!.trigger('input', { target: { value: 'Secret123' } })
    host.querySelector('#v5-ar-auth-form')!.trigger('submit')

    await vi.waitFor(() => expect(host.querySelector('#v5-ar-in-code')).toBeTruthy())
    expect(host.textContent).toContain('luo@example.com')

    host.querySelector('#v5-ar-in-code')!.trigger('input', { target: { value: 'abc123' } })
    host.querySelector('#v5-ar-auth-form')!.trigger('submit')

    await vi.waitFor(() => expect(onAuthSuccess).toHaveBeenCalledWith({ authenticated: true, subject: 'u_luo' }, { mode: 'verify_email' }))
    expect(ctrl.isOpen()).toBe(false)
    ctrl.destroy()
  })

  it('3. strictly enforces same-origin callback validation & propagates unified /sign-out', async () => {
    const { win } = makeStubEnv()
    expect(validateSameOriginCallbackUrl('https://evil.example.com/api/container/v1/auth/oidc/callback?code=1', win)).toBe('')
    expect(validateSameOriginCallbackUrl('javascript:alert(1)', win)).toBe('')
    expect(validateSameOriginCallbackUrl('https://desk.agentrouter.top/other/path', win)).toBe('')
    expect(validateSameOriginCallbackUrl('https://desk.agentrouter.top/api/container/v1/auth/oidc/callback?code=1&state=2', win))
      .toBe('https://desk.agentrouter.top/api/container/v1/auth/oidc/callback?code=1&state=2')
    await expect(completeSameOriginCallback('https://evil.example.com/api/container/v1/auth/oidc/callback', { win })).rejects.toThrow('登录回调地址校验未通过')

    const signOutFetch = vi.fn(async () => ({ ok: true, status: 204, text: async () => '' }))
    const out = await signOutUnifiedSession({
      me: { authMode: 'oidc', auth: { mode: 'oidc', signinInterfaceUrl: 'https://signin.agentrouter.top' } },
      win,
      fetchImpl: signOutFetch,
    })
    expect(out).toEqual({ called: true, ok: true })
    expect(signOutFetch).toHaveBeenCalledWith('https://signin.agentrouter.top/sign-out', expect.objectContaining({ method: 'POST', credentials: 'include' }))
  })

  it('4. resolves dynamic recipe branding (小书桌 / 小工坊) cleanly without hardcoded 序章 prefix & keeps zero unsafe DOM sinks', async () => {
    expect(resolveRecipeBranding(BID_DELIVERY_RECIPE_V1)).toMatchObject({ fullTitle: '序章 · 智能协作交付空间', shortBrand: '序章' })
    expect(resolveRecipeBranding({ name: '小书桌', branding: { title: '小书桌 · 智能协作交付空间' }, canvasPolicy: { storefrontEnabled: true } }))
      .toMatchObject({ fullTitle: '小书桌 · 智能协作交付空间', wordmark: '智能协作交付空间', shortBrand: '小书桌' })
    expect(resolveRecipeBranding({ name: '小工坊', branding: { title: '小工坊 · 应用研发与运维工作台' }, canvasPolicy: { storefrontEnabled: false } }))
      .toMatchObject({ fullTitle: '小工坊 · 应用研发与运维工作台', shortBrand: '小工坊' })

    for (const rel of ['modules/signin-interface.js', 'features/v5-shell/identity-dialog-signin.js', 'features/v5-shell/identity-dialog.js']) {
      const src = await readFile(path.join(WEB_DIR, rel), 'utf8')
      expect(src.split(/\r?\n/).length, `${rel} must be <= 420L`).toBeLessThanOrEqual(420)
      expect(src).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|backdrop-filter|window\.(confirm|alert|prompt)/)
    }
  })
})
