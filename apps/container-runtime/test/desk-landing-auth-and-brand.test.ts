import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

// @ts-expect-error Untyped browser ESM module tested in Node
import { createIdentityDialogController } from '../web/features/v5-shell/identity-dialog.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV5ExtrasController } from '../web/features/v5-extras/index.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createPlansViewController } from '../web/features/v5-extras/plans-view.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createStreamSubmitController } from '../web/features/v5-stream/stream-submit-controller.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { routeInitialBootView } from '../web/modules/boot-fastpath.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { applyStorefrontBrandDom, resolveRecipeBranding } from '../web/modules/oidc-link-helper.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { BID_DELIVERY_STOREFRONT_MANIFEST, createStorefrontController } from '../web/modules/storefront.js'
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
  value = ''
  href = ''
  disabled = false
  className = ''
  style: Record<string, string> = {}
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
  insertBefore(c: MiniNode, ref: MiniNode | null) { c.parentNode = this; const i = ref ? this.childNodes.indexOf(ref) : -1; if (i >= 0) this.childNodes.splice(i, 0, c); else this.childNodes.push(c); return c }
  removeChild(c: MiniNode) { const i = this.childNodes.indexOf(c); if (i >= 0) this.childNodes.splice(i, 1); c.parentNode = null; return c }
  setAttribute(k: string, v: string) {
    const sv = String(v)
    this.attributes.set(k, sv)
    if (k === 'id') this.id = sv
    if (k === 'href') this.href = sv
    if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = sv
  }
  getAttribute(k: string) { return this.attributes.get(k) ?? null }
  addEventListener(t: string, fn: (ev: Record<string, unknown>) => void) { this.listeners.set(t, [...(this.listeners.get(t) || []), fn]) }
  removeEventListener(t: string, fn: (ev: Record<string, unknown>) => void) { this.listeners.set(t, (this.listeners.get(t) || []).filter((f) => f !== fn)) }
  focus = vi.fn()
  trigger(type: string, ev: Record<string, unknown> = {}) { for (const fn of this.listeners.get(type) || []) fn({ target: this, preventDefault() {}, stopPropagation() {}, ...ev }) }
  click() { this.trigger('click') }
  matches(sel: string): boolean {
    if (sel.startsWith('#')) return this.id === sel.slice(1)
    if (sel.startsWith('.')) return this.classList.contains(sel.slice(1))
    const a = sel.match(/^a\.([a-z-]+)$/i)
    if (a) return this.tagName === 'A' && this.classList.contains(a[1]!)
    const attr = sel.match(/^([a-z]+)\[([a-z-]+)="([^"]*)"\]$/i)
    if (attr) return this.tagName === attr[1]!.toUpperCase() && this.getAttribute(attr[2]!) === attr[3]
    const d = sel.match(/^\[data-([a-z-]+)="([^"]*)"\]$/i)
    if (d) return this.dataset[d[1]!.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] === d[2]
    return this.tagName === sel.toUpperCase()
  }
  querySelector(sel: string): MiniNode | null {
    for (const c of this.childNodes) { if (c.matches(sel)) return c; const hit = c.querySelector(sel); if (hit) return hit }
    return null
  }
  querySelectorAll(sel: string): MiniNode[] {
    const out: MiniNode[] = []
    for (const c of this.childNodes) { if (c.matches(sel)) out.push(c); out.push(...c.querySelectorAll(sel)) }
    return out
  }
}

const origMe = state.me
const origDef = state.definition
const origLayer = state.layer
afterEach(() => { state.me = origMe; state.definition = origDef; state.layer = origLayer })

describe('Round 1 Black-Box QA Fixes: DESK-1, DESK-2, DESK-5', () => {
  it('DESK-1a: routeInitialBootView opens login dialog on storefront for unauth OIDC ?view=workroom and ?view=new (never dead workroom)', async () => {
    state.me = { authenticated: false, authMode: 'oidc', auth: { mode: 'oidc', signinInterfaceUrl: 'https://signin.agentrouter.top' } }
    state.definition = { canvasPolicy: { storefrontEnabled: true } }

    for (const view of ['workroom', 'new']) {
      const openIdentityDialog = vi.fn()
      const showStorefront = vi.fn()
      const enterWorkroomSmart = vi.fn()
      const startFreshConsultationView = vi.fn()
      const doc = { documentElement: { dataset: {} as Record<string, string>, setAttribute: vi.fn() }, body: new MiniNode('BODY') }

      await routeInitialBootView({
        params: new URLSearchParams(`view=${view}`),
        requestedProjectId: '',
        prefetchedProject: null,
        restoreSnap: null,
        ctx: { openIdentityDialog, enterWorkroomSmart, startFreshConsultationView, checkReturningTopupOrder: vi.fn() },
        state,
        apiClient: { isSafeRedirectUrl: () => false },
        isDocStudioBlankProjectSupported: () => true,
        ensureStorefrontController: () => ({ showStorefront }),
        enterWorkroomLayer: vi.fn(),
        setViewMode: vi.fn(),
        renderStorefrontNavCta: vi.fn(),
        el: () => null,
        doc,
        win: { location: { hash: '' } },
      })

      expect(state.layer).toBe('storefront')
      expect(showStorefront).toHaveBeenCalledTimes(1)
      expect(openIdentityDialog).toHaveBeenCalledWith('login')
      expect(enterWorkroomSmart).not.toHaveBeenCalled()
      expect(startFreshConsultationView).not.toHaveBeenCalled()
    }
  })

  it('DESK-1b: v5-extras mount skips unauth /billing/summary 401 & unauth OIDC upgrade opens IdentityDialog without POST 401', async () => {
    state.me = { authenticated: false, authMode: 'oidc', auth: { mode: 'oidc', signinInterfaceUrl: 'https://signin.agentrouter.top' } }
    const fetchImpl = vi.fn(async (url: string) => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ plans: [] }) }))
    const openIdentityDialog = vi.fn()
    const body = new MiniNode('BODY')
    const doc = {
      body,
      createElement: (t: string) => new MiniNode(t),
      createElementNS: (_n: string, t: string) => new MiniNode(t),
      createTextNode: (t: string) => { const n = new MiniNode('#text'); n.textContent = t; return n },
      getElementById: (id: string) => body.querySelector(`#${id}`),
      querySelector: (s: string) => body.querySelector(s),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }
    const win = { location: { pathname: '/', origin: 'https://desk.agentrouter.top' }, __v5Shell: { openIdentityDialog }, addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn() }

    const extras = createV5ExtrasController({}, { doc, win, fetchImpl, storage: { getItem: () => null, setItem: () => {} } })
    extras.mount()
    await new Promise((r) => setTimeout(r, 10))
    expect(fetchImpl).not.toHaveBeenCalled()

    const host = new MiniNode('DIV')
    const plans = createPlansViewController({ doc, win, fetchImpl, storage: { getItem: () => null, setItem: () => {} } })
    plans.render(host)
    host.querySelector('[data-select-tier="pro"]')?.click()
    await new Promise((r) => setTimeout(r, 10))
    expect(openIdentityDialog).toHaveBeenCalledWith('login')
    expect(fetchImpl).not.toHaveBeenCalled()
    plans.destroy()
    extras.destroy()
  })

  it('DESK-2: zero stale 序章 branding in index.html, BID_DELIVERY_STOREFRONT_MANIFEST, and dynamic applyStorefrontBrandDom', async () => {
    const html = await readFile(path.join(WEB_DIR, 'index.html'), 'utf8')
    expect(html).not.toContain('<span class="sf-brand-name">序章</span>')
    expect(html).not.toContain('<span class="sf-footer-brand">序章</span>')
    expect(html).not.toContain('© 2026 序章')
    expect(html).not.toContain('序章')
    expect(html).toContain('<span class="sf-brand-name">小书桌</span>')
    expect(html).toContain('aria-label="小书桌 · 智能协作交付空间，四位专业 Agent 实时协同"')
    expect(BID_DELIVERY_STOREFRONT_MANIFEST.brand.name).toBe('小书桌')
    expect(BID_DELIVERY_STOREFRONT_MANIFEST.ctaActions.footerBrand).toBe('小书桌')
    expect(BID_DELIVERY_STOREFRONT_MANIFEST.ctaActions.footerLegal).toContain('小书桌')

    const def = { name: '小书桌', branding: { title: '小书桌 · 智能协作交付空间' }, canvasPolicy: { storefrontEnabled: true } }
    expect(resolveRecipeBranding(def)).toMatchObject({ shortBrand: '小书桌', wordmark: '智能协作交付空间' })

    const root = new MiniNode('DIV')
    const a = new MiniNode('A'); a.className = 'sf-brand'
    const bn = new MiniNode('SPAN'); bn.className = 'sf-brand-name'; bn.textContent = '序章'
    const bw = new MiniNode('SPAN'); bw.className = 'sf-brand-wordmark'; bw.textContent = 'old'
    const fb = new MiniNode('SPAN'); fb.className = 'sf-footer-brand'; fb.textContent = '序章'
    const fl = new MiniNode('DIV'); fl.className = 'sf-footer-legal'; fl.textContent = '© 2026 序章'
    const stage = new MiniNode('DIV'); stage.id = 'hero-teamwork-stage'; stage.setAttribute('aria-label', '序章 · 智能协作交付空间，四位专业 Agent 实时协同')
    const meta = new MiniNode('META'); meta.setAttribute('name', 'description'); meta.setAttribute('content', '序章 · 智能协作交付空间：多 Agent 实时协同')
    a.appendChild(bn); a.appendChild(bw); root.appendChild(a); root.appendChild(fb); root.appendChild(fl); root.appendChild(stage); root.appendChild(meta)

    applyStorefrontBrandDom(root, def)
    expect(bn.textContent).toBe('小书桌')
    expect(bw.textContent).toBe('智能协作交付空间')
    expect(fb.textContent).toBe('小书桌')
    expect(fl.textContent).toBe('© 2026 小书桌 · 所有案例均已脱敏处理，仅用于展示交付标准')
    expect(a.getAttribute('aria-label')).toBe('小书桌 · 智能协作交付空间 首页')
    expect(stage.getAttribute('aria-label')).toBe('小书桌 · 智能协作交付空间，四位专业 Agent 实时协同')
    expect(meta.getAttribute('content')).toBe('小书桌 · 智能协作交付空间：多 Agent 实时协同')
    expect(typeof createStorefrontController).toBe('function')
  })

  it('DESK-1c: unauth OIDC composer submit opens IdentityDialog without clearing draft or calling onSendMessage', async () => {
    state.me = { authenticated: false, authMode: 'oidc', auth: { mode: 'oidc', signinInterfaceUrl: 'https://signin.agentrouter.top' } }
    const openIdentityDialog = vi.fn()
    const origWin = (globalThis as Record<string, unknown>).window
    ;(globalThis as Record<string, unknown>).window = { __v5Shell: { openIdentityDialog } }
    try {
      const onSendMessage = vi.fn()
      const setValue = vi.fn()
      const clearDraft = vi.fn()
      const submitCtrl = createStreamSubmitController({
        doc: { getElementById: () => null },
        state,
        storageOverride: null,
        nowFn: () => Date.now(),
        getComposer: () => ({ setValue, getTone: () => 'project', focus: vi.fn() }),
        getRating: () => null,
        getSlashPalette: () => null,
        getDraftStore: () => ({ clear: clearDraft }),
        isEngineRunning: () => false,
        setUserStopped: vi.fn(),
        onSendMessage,
        onStopGeneration: vi.fn(),
        syncFromState: vi.fn(),
      })
      const res = await submitCtrl.handleComposerSubmit('你好')
      expect(res).toEqual({ handled: true })
      expect(openIdentityDialog).toHaveBeenCalledWith('login')
      expect(onSendMessage).not.toHaveBeenCalled()
      expect(setValue).not.toHaveBeenCalled()
      expect(clearDraft).not.toHaveBeenCalled()
    } finally {
      ;(globalThis as Record<string, unknown>).window = origWin
    }
  })

  it('DESK-5: toggling #v5-ar-mode-switch clears stale password & prior error text', () => {
    state.definition = { name: '小书桌', branding: { title: '小书桌 · 智能协作交付空间' }, canvasPolicy: { storefrontEnabled: true } }
    state.me = { authenticated: false, authMode: 'oidc', auth: { mode: 'oidc', signinInterfaceUrl: 'https://signin.agentrouter.top' } }
    const host = new MiniNode('DIV'); host.id = 'v5-shell-identity-dialog-mount'
    const doc = {
      body: host,
      createElement: (t: string) => new MiniNode(t),
      createElementNS: (_n: string, t: string) => new MiniNode(t),
      createTextNode: (t: string) => { const n = new MiniNode('#text'); n.textContent = t; return n },
      getElementById: (id: string) => (host.id === id ? host : host.querySelector(`#${id}`)),
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }
    const win = { location: { origin: 'https://desk.agentrouter.top', pathname: '/', search: '', hash: '' }, history: { replaceState: vi.fn() }, addEventListener: vi.fn(), removeEventListener: vi.fn() }

    const dlg = createIdentityDialogController({ mountEl: host, doc, win })
    dlg.open('login')
    host.querySelector('#v5-ar-in-user')!.trigger('input', { target: { value: 'fresh@example.com' } })
    host.querySelector('#v5-ar-in-pass')!.trigger('input', { target: { value: 'OldPass123' } })
    // Switch to register -> password MUST be cleared so empty submit asks for password, not password mismatch
    host.querySelector('#v5-ar-mode-switch')!.click()
    expect(host.querySelector('#v5-ar-in-pass')!.value).toBe('')
    expect(host.querySelector('#v5-ar-in-confirm')!.value).toBe('')
    host.querySelector('#v5-ar-auth-form')!.trigger('submit')
    expect(host.querySelector('#v5-ar-error')!.textContent).toBe('请输入密码')
    expect(host.querySelector('#v5-ar-error')!.textContent).not.toContain('两次密码不一致')
    dlg.destroy()
  })
})
