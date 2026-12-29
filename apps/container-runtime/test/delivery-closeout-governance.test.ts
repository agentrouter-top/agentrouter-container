import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterEach, describe, expect, it, vi } from 'vitest'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createDeliveryCloseoutController } from '../web/features/v5-shell/delivery-closeout.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { deriveGovernanceChecklistRows } from '../web/features/v5-shell/delivery-closeout-governance.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { state, syncChatAndPreviewProject } from '../web/modules/state.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..', 'web')

class MiniText {
  nodeType = 3
  textContent: string
  parentNode: MiniEl | null = null
  constructor(t: string) { this.textContent = String(t) }
}

class MiniEl {
  nodeType = 1
  tagName: string
  id = ''
  className = ''
  type = ''
  href = ''
  download = ''
  disabled = false
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  attrs = new Map<string, string>()
  childNodes: Array<MiniEl | MiniText> = []
  parentNode: MiniEl | null = null
  listeners = new Map<string, Array<(e?: unknown) => void>>()
  constructor(tag: string) { this.tagName = tag.toUpperCase() }
  get firstChild(): MiniEl | MiniText | null { return this.childNodes[0] ?? null }
  get textContent(): string { return this.childNodes.map((c) => c.textContent).join('') }
  set textContent(v: string) { this.childNodes = v ? [new MiniText(v)] : [] }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v))
    if (k === 'id') this.id = String(v)
    if (k === 'class') this.className = String(v)
  }
  getAttribute(k: string) { return this.attrs.get(k) ?? null }
  appendChild<T extends MiniEl | MiniText>(n: T): T {
    if (n.parentNode) n.parentNode.removeChild(n)
    n.parentNode = this; this.childNodes.push(n); return n
  }
  removeChild(n: MiniEl | MiniText) {
    const i = this.childNodes.indexOf(n)
    if (i >= 0) { this.childNodes.splice(i, 1); n.parentNode = null }
  }
  remove() { this.parentNode?.removeChild(this) }
  addEventListener(type: string, fn: (e?: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn])
  }
  click() {
    if (this.disabled) return
    for (const fn of [...(this.listeners.get('click') ?? [])]) {
      fn({ target: this, currentTarget: this, stopPropagation: () => {} })
    }
  }
  matchesSelector(sel: string): boolean {
    if (sel.startsWith('#')) return this.id === sel.slice(1)
    if (sel.startsWith('.')) return this.className.split(/\s+/).includes(sel.slice(1))
    return false
  }
  querySelector(sel: string): MiniEl | null {
    for (const c of this.childNodes) {
      if (c.nodeType === 1) {
        const el = c as MiniEl
        if (el.matchesSelector(sel)) return el
        const hit = el.querySelector(sel)
        if (hit) return hit
      }
    }
    return null
  }
  findByTestId(tid: string): MiniEl | null {
    if (this.dataset.testid === tid) return this
    for (const c of this.childNodes) {
      if (c.nodeType === 1) {
        const hit = (c as MiniEl).findByTestId(tid)
        if (hit) return hit
      }
    }
    return null
  }
}

function createCloseoutEnv() {
  const body = new MiniEl('body')
  const mount = new MiniEl('div')
  mount.id = 'v5-shell-viewport-host'
  body.appendChild(mount)
  const dispatched: Array<{ type: string; detail?: Record<string, unknown> }> = []
  const doc = {
    body,
    createElement: (tag: string) => new MiniEl(tag),
    createTextNode: (t: string) => new MiniText(t),
    getElementById: (id: string) => body.querySelector(`#${id}`),
  }
  const win = {
    document: doc,
    dispatchEvent: (evt: { type: string; detail?: Record<string, unknown> }) => {
      dispatched.push(evt)
      return true
    },
  }
  return { doc, win, mount, dispatched }
}

describe('XuZhang Delivery Close-Out Doc-CI & Governance Pre-Flight Strip', () => {
  afterEach(() => {
    syncChatAndPreviewProject({ project: null, files: [] })
    state.activeProject = null
    state.activeReadme = null
    state.previewMasterDoc = { available: false }
  })

  it('1. Derives calm non-blocking Doc-CI and Audience Persona / Vault Links rows cleanly across all states', () => {
    // Offline / null snapshot -> zero noise
    expect(deriveGovernanceChecklistRows(null)).toEqual([])

    // Unrun Doc-CI, no persona, no vault links -> single quiet row (persona/vault hidden)
    const unrun = deriveGovernanceChecklistRows({
      configured: { audiencePersona: false, vaultLinks: false },
      vaultLinks: { links: [] },
      lastCiRun: null,
    })
    expect(unrun).toHaveLength(1)
    expect(unrun[0]!.meta).toBe('尚未运行质检')
    expect(unrun[0]!.ok).toBe(true)

    // Passed Doc-CI + configured persona + verified official vault link -> 2 green rows
    const passed = deriveGovernanceChecklistRows({
      configured: { audiencePersona: true, vaultLinks: true },
      vaultLinks: { links: [{ id: 'v1', authority: 'official_issued', snapshotExists: true, snapshotShaMatches: true }] },
      lastCiRun: { passed: true, errorCount: 0, warnCount: 0 },
    })
    expect(passed).toHaveLength(2)
    expect(passed[0]!.ok).toBe(true)
    expect(passed[0]!.label).toContain('已通过')
    expect(passed[1]!.ok).toBe(true)
    expect(passed[1]!.label).toContain('目标受众洞悉已配置')
    expect(passed[1]!.label).toContain('1 项个人空间只读引用')

    // Failing Doc-CI + internal_draft link -> soft amber rows, still exportable
    const warn = deriveGovernanceChecklistRows({
      configured: { audiencePersona: false, vaultLinks: true },
      vaultLinks: { links: [{ id: 'v2', authority: 'internal_draft', localSnapshotPath: 'refs/a.md', snapshotExists: false }] },
      lastCiRun: { passed: false, errorCount: 2, warnCount: 3 },
    })
    expect(warn).toHaveLength(2)
    expect(warn[0]!.ok).toBe(false)
    expect(warn[0]!.label).toContain('发现 5 项待核（含 2 项错误）· 仍可导出审校版')
    expect(warn[1]!.ok).toBe(false)
    expect(warn[1]!.label).toContain('含 1 项内部草稿')
    expect(warn[1]!.label).toContain('1 项快照缺失')
  })

  it('2. Hydrates lazily, runs 1-click quick Doc-CI without blocking export/confirm, dispatches xuzhang:open-doc-governance, and degrades cleanly on network failure', async () => {
    const env = createCloseoutEnv()
    const proj = { id: 'prj_del_gov_1', title: '智算中心投标方案', latestVersion: 'v2.0', status: 'in_progress' }
    syncChatAndPreviewProject({
      project: proj,
      files: [{ id: 'f_del_1', area: 'deliverables', filename: '技术方案_v2.0.md', bytes: 88_000, version: 'v2.0' }],
      annotations: [],
    })
    state.activeProject = proj
    state.previewMasterDoc = { available: true }

    const fetchMock = vi.fn(async (url: string, init?: { method?: string }) => {
      if (init?.method === 'POST' && url.endsWith('/doc-governance/run-ci')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ passed: false, errorCount: 1, warnCount: 1, summary: { errors: 1, warnings: 1, total: 2 } }),
        }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          projectId: proj.id,
          configured: { audiencePersona: true, vaultLinks: true },
          vaultLinks: { links: [{ id: 'v1', authority: 'official_issued', snapshotExists: true, snapshotShaMatches: true }] },
          lastCiRun: null,
        }),
      }
    })

    const toastSpy = vi.fn()
    const ctrl = createDeliveryCloseoutController({
      viewportMountEl: env.mount,
      doc: env.doc,
      win: env.win,
      fetchImpl: fetchMock,
      onShowToast: toastSpy,
    })
    ctrl.open()

    // Immediate synchronous render + inline rating trigger
    expect(env.mount.querySelector('#v5-delivery-closeout-sheet')).not.toBeNull()
    expect(env.mount.querySelector('#v5-del-dl-master-docx')).not.toBeNull()
    expect(env.dispatched.some((e) => e.type === 'xuzhang:trigger-inline-rating')).toBe(true)

    // Lazy governance rows appear
    await vi.waitFor(() => {
      expect(env.mount.findByTestId('v5-del-gov-row-doc-ci')?.textContent).toContain('尚未运行质检')
      expect(env.mount.findByTestId('v5-del-gov-row-persona-vault')?.textContent).toContain('目标受众洞悉已配置')
    })

    // 1-click 「快速体检」 updates live to soft advisory without disabling export or confirm!
    env.mount.findByTestId('v5-del-quick-ci-btn')!.click()
    await vi.waitFor(() => {
      expect(env.mount.findByTestId('v5-del-gov-row-doc-ci')?.textContent).toContain('发现 2 项待核（含 1 项错误）· 仍可导出审校版')
    })
    expect(env.mount.querySelector('#v5-del-dl-master-docx')?.disabled).toBe(false)
    expect(env.mount.querySelector('#v5-del-confirm-btn')?.disabled).toBe(false)

    // 「查看详情」 dispatches xuzhang:open-doc-governance cleanly
    env.mount.findByTestId('v5-del-open-gov-doc-ci')!.click()
    expect(env.dispatched.some((e) => e.type === 'xuzhang:open-doc-governance' && e.detail?.projectId === proj.id && e.detail?.tab === 'report')).toBe(true)

    // Offline / fetch rejection degrades silently without crashing or blocking closeout
    const offlineEnv = createCloseoutEnv()
    const offlineCtrl = createDeliveryCloseoutController({
      viewportMountEl: offlineEnv.mount,
      doc: offlineEnv.doc,
      win: offlineEnv.win,
      fetchImpl: vi.fn(async () => { throw new Error('offline') }),
    })
    offlineCtrl.open()
    expect(offlineEnv.mount.querySelector('#v5-delivery-closeout-sheet')).not.toBeNull()
    await vi.waitFor(() => {
      expect(offlineEnv.mount.findByTestId('v5-del-gov-row-doc-ci')).toBeNull()
    })
    expect(offlineEnv.mount.querySelector('#v5-del-confirm-btn')?.disabled).toBe(false)
  })

  it('3. Enforces <380L modularity, zero innerHTML/backdrop-filter/window.confirm, and clean esbuild bundle', async () => {
    const checks: Array<[string, number]> = [
      ['features/v5-shell/delivery-closeout.js', 380],
      ['features/v5-shell/delivery-closeout-governance.js', 300],
      ['features/v5-shell/delivery-closeout-exports.js', 280],
    ]
    for (const [rel, maxLines] of checks) {
      const src = await readFile(path.join(WEB_DIR, rel), 'utf8')
      const lines = src.trimEnd().split('\n').length
      expect(lines, `${rel} has ${lines} lines (max ${maxLines})`).toBeLessThan(maxLines)
      expect(src).not.toMatch(/\.innerHTML\s*=|outerHTML|insertAdjacentHTML|backdrop-filter|\bwindow\.(?:confirm|alert|prompt)\s*\(/i)
    }

    const bundle = await build({
      entryPoints: [path.join(WEB_DIR, 'features/v5-shell/delivery-closeout.js')],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: ['es2022'],
      write: false,
    })
    expect(bundle.outputFiles[0]!.contents.byteLength).toBeGreaterThan(500)
  })
})
