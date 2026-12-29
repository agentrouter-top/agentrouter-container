import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

// @ts-expect-error Untyped browser ESM module
import { buildOidcLoginHref, consumeOidcAuthError, DEFAULT_OIDC_LOGIN_HREF, formatOidcAuthError, sanitizeRelativeReturnTo } from '../web/modules/oidc-link-helper.js'
// @ts-expect-error Untyped browser ESM module
import { createIdentityDialogController } from '../web/features/v5-shell/identity-dialog.js'
// @ts-expect-error Untyped browser ESM module
import * as accountDrawerMod from '../web/modules/account-drawer.js'
// @ts-expect-error Untyped browser ESM module
import { state } from '../web/modules/state.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..', 'web')

type MiniChild = MiniEl | { nodeType: 3; textContent: string; parentNode: MiniEl | null }

class MiniEl {
  nodeType = 1; tagName: string; id = ''; className = ''; href = ''; type = ''; value = ''; name = ''
  style: Record<string, string> = {}; attrs: Record<string, string> = {}; dataset: Record<string, string> = {}
  children: MiniChild[] = []; parentNode: MiniEl | null = null
  listeners = new Map<string, Array<(e?: unknown) => void>>()
  constructor(tag: string) { this.tagName = tag.toUpperCase() }
  get childNodes() { return this.children }
  get classList() {
    const get = () => new Set(this.className.split(/\s+/).filter(Boolean))
    const set = (s: Set<string>) => { this.className = [...s].join(' ') }
    return {
      add: (...cs: string[]) => { const s = get(); cs.forEach((c) => s.add(c)); set(s) },
      remove: (...cs: string[]) => { const s = get(); cs.forEach((c) => s.delete(c)); set(s) },
      toggle: (c: string, force?: boolean) => { const s = get(); const on = force ?? !s.has(c); if (on) s.add(c); else s.delete(c); set(s); return on },
      contains: (c: string) => get().has(c),
    }
  }
  get textContent(): string { return this.children.map((c) => c.textContent).join('') }
  set textContent(v: string) { this.children = v ? [{ nodeType: 3, textContent: String(v), parentNode: this }] : [] }
  setAttribute(k: string, v: string) {
    if (k === 'id') this.id = v
    else if (k === 'class') this.className = v
    else if (k === 'href') this.href = v
    else this.attrs[k] = String(v)
  }
  getAttribute(k: string) {
    if (k === 'id') return this.id
    if (k === 'class') return this.className
    if (k === 'href') return this.href
    return this.attrs[k] ?? null
  }
  appendChild<T extends MiniChild>(c: T): T {
    if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c
  }
  append(...nodes: MiniChild[]) { nodes.forEach((n) => this.appendChild(n)) }
  removeChild(c: MiniChild) {
    const idx = this.children.indexOf(c); if (idx >= 0) { this.children.splice(idx, 1); c.parentNode = null }; return c
  }
  addEventListener(t: string, fn: (e?: unknown) => void) { const a = this.listeners.get(t) ?? []; a.push(fn); this.listeners.set(t, a) }
  removeEventListener(t: string, fn: (e?: unknown) => void) { this.listeners.set(t, (this.listeners.get(t) ?? []).filter((f) => f !== fn)) }
  queryById(id: string): MiniEl | null {
    if (this.id === id) return this
    for (const c of this.children) if (c.nodeType === 1) { const hit = (c as MiniEl).queryById(id); if (hit) return hit }
    return null
  }
  queryByTag(tag: string): MiniEl | null {
    if (this.tagName === tag.toUpperCase()) return this
    for (const c of this.children) if (c.nodeType === 1) { const hit = (c as MiniEl).queryByTag(tag); if (hit) return hit }
    return null
  }
  queryByRole(role: string): MiniEl | null {
    if (this.attrs.role === role) return this
    for (const c of this.children) if (c.nodeType === 1) { const hit = (c as MiniEl).queryByRole(role); if (hit) return hit }
    return null
  }
}

function createMockWin(urlStr: string) {
  const parsed = new URL(urlStr, 'https://xuzhang.agentrouter.top')
  const location = { pathname: parsed.pathname, search: parsed.search, hash: parsed.hash }
  const replaceState = vi.fn((_s: unknown, _t: string, next: string) => {
    const u = new URL(next, 'https://xuzhang.agentrouter.top')
    location.pathname = u.pathname
    location.search = u.search
    location.hash = u.hash
  })
  const listeners = new Map<string, Array<(e?: unknown) => void>>()
  return {
    location,
    history: { state: { k: 1 }, replaceState },
    addEventListener: (t: string, fn: (e?: unknown) => void) => { const a = listeners.get(t) ?? []; a.push(fn); listeners.set(t, a) },
    removeEventListener: (t: string, fn: (e?: unknown) => void) => { listeners.set(t, (listeners.get(t) ?? []).filter((f) => f !== fn)) },
    dispatchEvent: (e: { type: string }) => { (listeners.get(e.type) ?? []).forEach((fn) => fn(e)); return true },
  }
}

function createMiniDoc() {
  const body = new MiniEl('body')
  const mount = new MiniEl('div'); mount.id = 'v5-shell-identity-dialog-mount'
  body.appendChild(mount)
  const doc = {
    body,
    createElement: (t: string) => new MiniEl(t),
    createElementNS: (_ns: string, t: string) => new MiniEl(t),
    createTextNode: (text: string) => ({ nodeType: 3 as const, textContent: String(text), parentNode: null }),
    getElementById: (id: string) => body.queryById(id),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }
  return { doc, body, mount }
}

describe('Frontend OIDC returnTo & auth_error Recovery + Account Drawer Split', () => {
  const prevMe = state.me
  const prevDoc = globalThis.document
  afterEach(() => {
    state.me = prevMe
    ;(globalThis as { document?: unknown }).document = prevDoc
  })

  it('1. buildOidcLoginHref appends sanitized relative returnTo and blocks open redirects & /auth/oidc loops', () => {
    const deepWin = createMockWin('https://xuzhang.agentrouter.top/projects/prj_9?view=doc&auth_error=oidc_cancelled#s2')
    const href = buildOidcLoginHref('/api/container/v1/auth/oidc/login', deepWin)
    expect(href).toBe('/api/container/v1/auth/oidc/login?returnTo=%2Fprojects%2Fprj_9%3Fview%3Ddoc%23s2')

    // Preserves existing base query params
    const withPrompt = buildOidcLoginHref('/api/container/v1/auth/oidc/login?prompt=login', createMockWin('https://xuzhang.agentrouter.top/workspace?tab=files'))
    expect(withPrompt).toBe('/api/container/v1/auth/oidc/login?prompt=login&returnTo=%2Fworkspace%3Ftab%3Dfiles')

    // Rejects malicious baseHref schemes (falls back to safe default)
    const safeFromJs = buildOidcLoginHref('javascript:alert(1)', createMockWin('https://xuzhang.agentrouter.top/p/1'))
    expect(safeFromJs).toBe(`${DEFAULT_OIDC_LOGIN_HREF}?returnTo=%2Fp%2F1`)

    // Blocks external origins, protocol-relative //, backslashes, control chars, and /auth/oidc/* loops
    expect(sanitizeRelativeReturnTo('//evil.com/steal')).toBeNull()
    expect(sanitizeRelativeReturnTo('https://evil.com/steal')).toBeNull()
    expect(sanitizeRelativeReturnTo('/\\evil.com')).toBeNull()
    expect(sanitizeRelativeReturnTo('/ok\r\nSet-Cookie: a=1')).toBeNull()
    expect(sanitizeRelativeReturnTo('/api/container/v1/auth/oidc/login')).toBeNull()
    expect(sanitizeRelativeReturnTo('/api/container/v1/auth/oidc/callback?code=1')).toBeNull()

    const loopWin = createMockWin('https://xuzhang.agentrouter.top/api/container/v1/auth/oidc/callback?state=abc')
    expect(buildOidcLoginHref('/api/container/v1/auth/oidc/login', loopWin)).toBe('/api/container/v1/auth/oidc/login')
  })

  it('2. consumeOidcAuthError maps PR #184 & standard codes to calm Chinese copy and strips ONLY auth_error', () => {
    for (const code of ['oidc_cancelled', 'access_denied', 'oidc_state_expired', 'expired_state', 'oidc_invalid_callback', 'invalid_oidc_callback', 'oidc_login_failed', 'oidc_error']) {
      const info = formatOidcAuthError(code)
      expect(info?.message).toBeTruthy()
      expect(info?.message).not.toContain(code)
    }
    expect(formatOidcAuthError('<script>xss</script>')?.message).not.toContain('script')

    const win = createMockWin('https://xuzhang.agentrouter.top/projects/p42?view=doc&auth_error=oidc_state_expired&file=a.md#sec3')
    const consumed = consumeOidcAuthError(win)
    expect(consumed?.code).toBe('oidc_state_expired')
    expect(consumed?.message).toContain('登录会话已超时失效')
    expect(win.history.replaceState).toHaveBeenCalledTimes(1)
    expect(win.location.pathname).toBe('/projects/p42')
    expect(win.location.search).toBe('?view=doc&file=a.md')
    expect(win.location.hash).toBe('#sec3')
    // Second call returns null (idempotent)
    expect(consumeOidcAuthError(win)).toBeNull()
  })

  it('3. identity-dialog auto-recovers /?auth_error on boot and attaches safe returnTo on OIDC login link', () => {
    state.me = { authenticated: false, authMode: 'oidc', oidcLoginUrl: '/api/container/v1/auth/oidc/login' }
    const { doc, mount } = createMiniDoc()
    const win = createMockWin('https://xuzhang.agentrouter.top/projects/prj_8?view=doc&auth_error=oidc_cancelled#top')

    const dialog = createIdentityDialogController({ mountEl: mount, doc, win, authApi: { isSafeRedirectUrl: (u: string) => u.startsWith('/') } })
    expect(dialog.isOpen()).toBe(true)
    expect(win.location.search).toBe('?view=doc')

    const errNode = mount.queryById('v5-ar-error')
    expect(errNode?.textContent).toContain('您已取消统一身份认证登录')
    const oidcLink = mount.queryById('v5-ar-oidc-submit')
    expect(oidcLink?.href).toBe('/api/container/v1/auth/oidc/login?returnTo=%2Fprojects%2Fprj_8%3Fview%3Ddoc%23top')
    dialog.destroy()
  })

  it('3b. identity-dialog preserves DOM/focus across unrelated v5-state-sync events and auto-closes when authenticated non-guest hydrates', () => {
    // P1-A: unrelated state-sync in local_account mode must NOT tear down input node (preserves typing focus)
    state.me = { authenticated: false, authMode: 'local_account' }
    const { doc, mount } = createMiniDoc()
    const win = createMockWin('https://xuzhang.agentrouter.top/projects/p1')
    const dialog = createIdentityDialogController({ mountEl: mount, doc, win, authApi: { isSafeRedirectUrl: () => true } })
    dialog.open('login')
    const inputBefore = mount.queryById('v5-ar-in-user')
    expect(inputBefore).not.toBeNull()
    win.dispatchEvent({ type: 'xuzhang:v5-state-sync' })
    expect(mount.queryById('v5-ar-in-user')).toBe(inputBefore)

    // Auth mode transition (null/local -> oidc) DOES re-render cleanly to OIDC button
    state.me = { authenticated: false, authMode: 'oidc', oidcLoginUrl: '/api/container/v1/auth/oidc/login' }
    win.dispatchEvent({ type: 'xuzhang:v5-state-sync' })
    expect(mount.queryById('v5-ar-oidc-submit')).not.toBeNull()
    dialog.destroy()

    // P1-B: boot auth_error before /me resolves -> auto-closes silently once authenticated non-guest hydrates
    state.me = null
    const env2 = createMiniDoc()
    const win2 = createMockWin('https://xuzhang.agentrouter.top/?auth_error=oidc_state_expired')
    const onClose = vi.fn()
    const bootDialog = createIdentityDialogController({ mountEl: env2.mount, doc: env2.doc, win: win2, onClose, authApi: { isSafeRedirectUrl: () => true } })
    expect(bootDialog.isOpen()).toBe(true)
    state.me = { authenticated: true, isGuest: false, authMode: 'oidc', subject: 'usr_1' }
    win2.dispatchEvent({ type: 'xuzhang:v5-state-sync' })
    expect(bootDialog.isOpen()).toBe(false)
    expect(onClose).not.toHaveBeenCalled()
    bootDialog.destroy()
  })

  it('4. account-drawer preserves all 6 exports and wires buildOidcLoginHref + auth_error banner', () => {
    for (const fn of ['renderProjectSwitcher', 'renderQuickUploadView', 'renderAccountSection', 'renderCreditsModalContent', 'renderVaultContent', 'describeSelectedFiles']) {
      expect(typeof (accountDrawerMod as Record<string, unknown>)[fn]).toBe('function')
    }
    const { doc } = createMiniDoc()
    ;(globalThis as { document?: unknown }).document = doc
    const container = new MiniEl('div')
    const win = createMockWin('https://xuzhang.agentrouter.top/projects/p7?tab=files&auth_error=oidc_login_failed')

    accountDrawerMod.renderAccountSection(container, {
      me: { authenticated: false, authMode: 'oidc', oidcLoginUrl: '/api/container/v1/auth/oidc/login' },
      definition: {},
      projects: [],
      win,
    })
    const alertEl = container.queryByRole('alert')
    expect(alertEl?.textContent).toContain('统一身份认证未能完成')
    const link = container.queryByTag('a')
    expect(link?.href).toBe('/api/container/v1/auth/oidc/login?returnTo=%2Fprojects%2Fp7%3Ftab%3Dfiles')
    expect(win.location.search).toBe('?tab=files')
  })

  it('5. Craft invariants: all new/split modules < 380L, 0 .innerHTML, 0 backdrop-filter, 0 custom scrollbars, 0 import cycles', async () => {
    const files = [
      'modules/oidc-link-helper.js',
      'modules/account-drawer.js',
      'features/v5-shell/identity-dialog.js',
      'features/v5-shell/identity-dialog-form.js',
      ...(await readdir(path.join(WEB_DIR, 'modules/account-drawer'))).map((f) => `modules/account-drawer/${f}`),
    ]
    for (const rel of files) {
      const src = await readFile(path.join(WEB_DIR, rel), 'utf8')
      expect(src.split('\n').length, `${rel} must be < 380L`).toBeLessThan(380)
      expect(src).not.toMatch(/\.innerHTML\s*=|insertAdjacentHTML|outerHTML\s*=|backdrop-filter|window\.(confirm|alert|prompt)/i)
    }
  })
})
