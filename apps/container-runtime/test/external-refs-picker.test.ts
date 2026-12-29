import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

// @ts-expect-error Untyped browser ESM module
import { createExternalRefsModalController, filterExternalRefCatalogItems, formatExternalRefSourceLabel, renderExternalRefsSection } from '../web/features/v5-shell/external-refs-ui.js'
// @ts-expect-error Untyped browser ESM module
import { state } from '../web/modules/state.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..', 'web')

type MiniChild = MiniEl | { nodeType: 3; textContent: string; parentNode: MiniEl | null }

class MiniEl {
  nodeType = 1; tagName: string; id = ''; className = ''; value = ''; disabled = false
  style: Record<string, string> = {}; attrs: Record<string, string> = {}; dataset: Record<string, string> = {}
  children: MiniChild[] = []; parentNode: MiniEl | null = null
  listeners = new Map<string, Array<(e?: unknown) => void>>()
  constructor(tag: string) { this.tagName = tag.toUpperCase() }
  get childNodes() { return this.children }
  get textContent(): string { return this.children.map((c) => c.textContent).join('') }
  set textContent(v: string) { this.children = v ? [{ nodeType: 3, textContent: String(v), parentNode: this }] : [] }
  setAttribute(k: string, v: string) {
    if (k === 'id') this.id = v
    else if (k === 'class') this.className = v
    else this.attrs[k] = String(v)
  }
  getAttribute(k: string) { return k === 'id' ? this.id : k === 'class' ? this.className : (this.attrs[k] ?? null) }
  appendChild<T extends MiniChild>(c: T): T {
    if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c
  }
  removeChild(c: MiniChild) { const i = this.children.indexOf(c); if (i >= 0) { this.children.splice(i, 1); c.parentNode = null }; return c }
  remove() { this.parentNode?.removeChild(this) }
  addEventListener(t: string, fn: (e?: unknown) => void) { const a = this.listeners.get(t) ?? []; a.push(fn); this.listeners.set(t, a) }
  removeEventListener(t: string, fn: (e?: unknown) => void) { this.listeners.set(t, (this.listeners.get(t) ?? []).filter((f) => f !== fn)) }
  click() { if (!this.disabled) (this.listeners.get('click') ?? []).forEach((fn) => fn({ target: this, stopPropagation() {} })) }
  emitInput(nextVal: string) {
    this.value = nextVal
    ;(this.listeners.get('input') ?? []).forEach((fn) => fn({ target: this }))
  }
  findAllByTestId(id: string): MiniEl[] {
    const out: MiniEl[] = []
    const walk = (n: MiniEl) => {
      if (n.dataset.testid === id) out.push(n)
      for (const c of n.children) if (c.nodeType === 1) walk(c as MiniEl)
    }
    walk(this); return out
  }
  findByTestId(id: string): MiniEl | null { return this.findAllByTestId(id)[0] ?? null }
  findByPrefix(prefix: string): MiniEl[] {
    const out: MiniEl[] = []
    const walk = (n: MiniEl) => {
      if (String(n.dataset.testid || '').startsWith(prefix)) out.push(n)
      for (const c of n.children) if (c.nodeType === 1) walk(c as MiniEl)
    }
    walk(this); return out
  }
}

function createEnv() {
  const body = new MiniEl('body')
  const doc = {
    body,
    createElement: (t: string) => new MiniEl(t),
    createElementNS: (_ns: string, t: string) => new MiniEl(t),
    createTextNode: (text: string) => ({ nodeType: 3 as const, textContent: String(text), parentNode: null }),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }
  const win = { document: doc, dispatchEvent: vi.fn() }
  return { doc, win, body }
}

describe('External Mounts Modal Quick-Search, Stale Cleanup & Split Craft', () => {
  const prevMe = state.me
  afterEach(() => { state.me = prevMe })

  it('1. instant trimmed quick-search filters large catalogs across tabs without recreating input node, plus empty-search recovery', async () => {
    state.me = { authenticated: true, isGuest: true, subject: 'gst_picker' }
    const env = createEnv()
    const apiClient = {
      getProjectExternalRefCatalog: vi.fn(async () => ({
        personalSpace: {
          folders: [{ path: '资质证书', fileCount: 12 }],
          files: [
            { id: 'pf_1', filename: 'ISO27001认证扫描件.pdf', path: '资质证书/ISO27001认证扫描件.pdf', bytes: 204800 },
            { id: 'pf_2', filename: '2026年财务审计报告.pdf', path: '财务/2026年财务审计报告.pdf', bytes: 512000 },
          ],
        },
        projects: [
          {
            projectId: 'prj_sib_1', title: '智慧园区标书',
            folders: [{ path: 'deliverables/报价', fileCount: 4 }],
            files: [{ id: 'sf_1', filename: 'SLA服务等级承诺.md', path: 'deliverables/SLA服务等级承诺.md', bytes: 4096 }],
          },
        ],
      })),
      mountProjectExternalRef: vi.fn(async (_pid: string, payload: Record<string, unknown>) => ({ ref: { id: 'ref_new', ...payload } })),
    }

    const ctrl = createExternalRefsModalController({ doc: env.doc, win: env.win, apiClient })
    await ctrl.openMountModal('prj_cur', [])

    const inputEl = env.body.findByTestId('mount-search-input')!
    expect(inputEl).toBeTruthy()
    expect(env.body.findByPrefix('catalog-row-')).toHaveLength(3)

    // Trimmed case-insensitive match preserves exact search input DOM node (never steals focus!)
    inputEl.emitInput('  iso27001  ')
    expect(env.body.findByTestId('mount-search-input')).toBe(inputEl)
    expect(env.body.findByPrefix('catalog-row-')).toHaveLength(1)
    expect(env.body.findByTestId('catalog-row-0')?.textContent).toContain('ISO27001认证扫描件.pdf')
    expect(env.body.findByTestId('mount-tab-personal')?.textContent).toBe('个人空间 (1/3)')

    // Cross-tab search matches sibling project by title/filename
    inputEl.emitInput('  智慧园区  ')
    expect(env.body.findByTestId('mount-search-empty')).toBeTruthy()
    expect(env.body.findByTestId('mount-tab-project')?.textContent).toBe('其他工程 (2/2)')
    env.body.findByTestId('mount-tab-project')!.click()
    expect(env.body.findByPrefix('catalog-row-')).toHaveLength(2)

    // Clear button restores full list cleanly
    inputEl.emitInput('完全不存在的关键词')
    expect(env.body.findByTestId('mount-search-empty')?.textContent).toContain('完全不存在的关键词')
    env.body.findByTestId('mount-search-clear')!.click()
    expect(inputEl.value).toBe('')
    expect(env.body.findByPrefix('catalog-row-')).toHaveLength(2)

    // Pure helper edge cases
    expect(filterExternalRefCatalogItems([{ displayName: '报价单.xlsx' }], '  报价单 ')).toHaveLength(1)
    ctrl.destroy()
  })

  it('2. surfaces calm stale-ref hint and 1-click 「移除失效引用」 in both Mount Modal and Source Info Modal', async () => {
    state.me = { authenticated: true, isGuest: true, subject: 'gst_stale' }
    const env = createEnv()
    const onMounted = vi.fn(async () => {})
    const onShowToast = vi.fn()
    const apiClient = {
      getProjectExternalRefCatalog: vi.fn(async () => ({ personalSpace: { folders: [], files: [] }, projects: [] })),
      unmountProjectExternalRef: vi.fn(async () => ({ ok: true })),
    }
    const staleRef = {
      id: 'ref_stale_1', projectId: 'prj_cur', sourceKind: 'personal_space', targetType: 'file',
      sourceFileId: 'pf_deleted', displayName: '旧版资质.pdf', stale: true,
    }
    const liveRef = {
      id: 'ref_live_1', projectId: 'prj_cur', sourceKind: 'personal_space', targetType: 'file',
      sourceFileId: 'pf_ok', displayName: '有效资质.pdf', stale: false,
    }

    const ctrl = createExternalRefsModalController({ doc: env.doc, win: env.win, apiClient, onMounted, onShowToast })
    await ctrl.openMountModal('prj_cur', [staleRef, liveRef])

    const strip = env.body.findByTestId('mount-stale-strip')
    expect(strip?.textContent).toContain('发现 1 项失效引用')
    env.body.findByTestId('mount-remove-stale-btn')!.click()
    await vi.waitFor(() => expect(apiClient.unmountProjectExternalRef).toHaveBeenCalledWith('prj_cur', 'ref_stale_1'))
    await vi.waitFor(() => expect(env.body.findByTestId('mount-stale-strip')).toBeNull())
    expect(onMounted).toHaveBeenCalledTimes(1)
    expect(onShowToast).toHaveBeenCalledWith('已移除 1 项失效引用', 'ok', 2800)

    // Source Info Modal also exposes 1-click 「移除失效引用」 for stale refs
    ctrl.openSourceInfoModal(staleRef)
    const rmBtn = env.body.findByTestId('source-info-remove-stale-btn')
    expect(rmBtn?.textContent).toBe('移除失效引用')
    rmBtn!.click()
    await vi.waitFor(() => expect(apiClient.unmountProjectExternalRef).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(ctrl.isOpen()).toBe(false))
    ctrl.destroy()
  })

  it('3. Export parity & craft invariants: all split modules < 350L, 0 .innerHTML, 0 backdrop-filter, 0 window.confirm', async () => {
    expect(typeof formatExternalRefSourceLabel).toBe('function')
    expect(typeof renderExternalRefsSection).toBe('function')
    expect(typeof createExternalRefsModalController).toBe('function')

    for (const rel of [
      'features/v5-shell/external-refs-ui.js',
      'features/v5-shell/external-refs-modal.js',
      'features/v5-shell/external-refs-catalog-helpers.js',
    ]) {
      const src = await readFile(path.join(WEB_DIR, rel), 'utf8')
      expect(src.split('\n').length, `${rel} must be < 350L`).toBeLessThan(350)
      expect(src).not.toMatch(/\.innerHTML|insertAdjacentHTML|outerHTML|backdrop-filter|window\.(confirm|alert|prompt)/i)
    }
  })
})
