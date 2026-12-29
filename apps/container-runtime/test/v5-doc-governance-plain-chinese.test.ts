import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'

// @ts-expect-error Untyped browser ESM module
import { createV5DocGovernanceController, DOC_CI_RULE_CATALOG } from '../web/features/v5-doc-governance/index.js'
// @ts-expect-error Untyped browser ESM module
import { createSseWhisperBar } from '../web/features/v5-stream/sse-whisper-bar.js'
// @ts-expect-error Untyped browser ESM module
import { state, syncChatAndPreviewProject } from '../web/modules/state.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..', 'web')

const FORBIDDEN_USER_JARGON = [
  '文档 CI', '项目 CI', '.docci.json', '0-Token', 'vault-links.json',
  'ref://vault/', 'SSE 连接中断', 'internal_draft', '(error)', '(warn)',
  '(forbid)', '(require)', '正则表达式', '确定性文档 CI',
] as const

type MiniNodeChild = MiniEl | { nodeType: 3; textContent: string; parentNode: MiniEl | null }

class MiniEl {
  nodeType = 1; tagName: string; id = ''; className = ''; value = ''; checked = false; disabled = false
  attrs: Record<string, string> = {}
  dataset: Record<string, string> = {}
  children: MiniNodeChild[] = []
  parentNode: MiniEl | null = null
  listeners = new Map<string, Array<(e?: unknown) => void>>()

  constructor(tag: string) { this.tagName = tag.toUpperCase() }
  get childNodes(): MiniNodeChild[] { return this.children }
  get firstChild(): MiniNodeChild | null { return this.children[0] ?? null }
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
  setAttribute(k: string, v: string) { if (k === 'id') this.id = v; else if (k === 'class') this.className = v; else this.attrs[k] = String(v) }
  getAttribute(k: string) { return k === 'id' ? this.id : k === 'class' ? this.className : (this.attrs[k] ?? null) }
  appendChild<T extends MiniNodeChild>(c: T): T {
    if (c.parentNode) c.parentNode.removeChild(c)
    c.parentNode = this; this.children.push(c); return c
  }
  append(...nodes: MiniNodeChild[]) { nodes.forEach((n) => this.appendChild(n)) }
  insertBefore<T extends MiniEl>(c: T, ref: MiniEl | null): T { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; const i = ref ? this.children.indexOf(ref) : -1; if (i >= 0) this.children.splice(i, 0, c); else this.children.push(c); return c }
  removeChild(c: MiniNodeChild) {
    const idx = this.children.indexOf(c)
    if (idx >= 0) { this.children.splice(idx, 1); c.parentNode = null }
    return c
  }
  replaceChildren(...nodes: MiniNodeChild[]) {
    this.children.forEach((c) => { c.parentNode = null })
    this.children = []
    nodes.forEach((n) => this.appendChild(n))
  }
  remove() { this.parentNode?.removeChild(this) }
  addEventListener(t: string, fn: (e?: unknown) => void) {
    const arr = this.listeners.get(t) ?? []; arr.push(fn); this.listeners.set(t, arr)
  }
  removeEventListener(t: string, fn: (e?: unknown) => void) {
    this.listeners.set(t, (this.listeners.get(t) ?? []).filter((f) => f !== fn))
  }
  click() { (this.listeners.get('click') ?? []).forEach((fn) => fn({ target: this, stopPropagation() {} })) }
  collectVisibleCopy(): string {
    const bag = [this.attrs.title || '', this.attrs.placeholder || '', this.attrs['aria-label'] || '']
    for (const c of this.children) {
      bag.push(c.nodeType === 3 ? c.textContent : (c as MiniEl).collectVisibleCopy())
    }
    return bag.filter(Boolean).join('\n')
  }
  queryById(id: string): MiniEl | null {
    if (this.id === id) return this
    for (const c of this.children) {
      if (c.nodeType === 1) { const hit = (c as MiniEl).queryById(id); if (hit) return hit }
    }
    return null
  }
  querySelector(sel: string): MiniEl | null {
    if (sel.startsWith('#')) return this.queryById(sel.slice(1))
    if (sel.startsWith('.')) {
      const cls = sel.slice(1)
      if (this.classList.contains(cls)) return this
      for (const c of this.children) {
        if (c.nodeType === 1) { const hit = (c as MiniEl).querySelector(sel); if (hit) return hit }
      }
    }
    return null
  }
}

function createEnv() {
  const body = new MiniEl('body')
  const subbar = new MiniEl('div'); subbar.id = 'v5-shell-subbar-host'
  const ribbonRight = new MiniEl('div'); ribbonRight.className = 'v5-canvas-ribbon-right'
  subbar.appendChild(ribbonRight); body.appendChild(subbar)
  const doc = {
    body,
    createElement: (t: string) => new MiniEl(t),
    createElementNS: (_ns: string, t: string) => new MiniEl(t),
    createTextNode: (text: string) => ({ nodeType: 3 as const, textContent: String(text), parentNode: null }),
    getElementById: (id: string) => body.queryById(id),
    querySelector: (sel: string) => body.querySelector(sel),
  }
  const winListeners = new Map<string, Array<(e: unknown) => void>>()
  const win = {
    document: doc,
    addEventListener: (t: string, fn: (e: unknown) => void) => { const a = winListeners.get(t) ?? []; a.push(fn); winListeners.set(t, a) },
    removeEventListener: (t: string, fn: (e: unknown) => void) => { winListeners.set(t, (winListeners.get(t) ?? []).filter((f) => f !== fn)) },
    dispatchEvent: (e: { type: string; detail?: Record<string, unknown> }) => {
      (winListeners.get(e.type) ?? []).forEach((fn) => fn(e)); return true
    },
  }
  return { doc, win, body }
}

describe('Studio Plain-Chinese De-Jargon & v5-doc-governance Modular Craft', () => {
  it('1. renders plain Chinese copy across all 3 doc-governance tabs, header, footer, pill, toasts & SSE whisper bar (0 engineering jargon)', async () => {
    const env = createEnv()
    const toasts: string[] = []
    syncChatAndPreviewProject({ project: { id: 'prj_zh_1', title: '省属国企数字化标书' }, files: [] })
    state.activeSpace = 'repo'

    const allEnabledRules = DOC_CI_RULE_CATALOG.map((m: Record<string, unknown>) => ({
      id: m.defaultId, type: m.type, severity: m.defaultSeverity, enabled: true, options: m.defaultOptions,
    }))
    const snap: Record<string, unknown> = {
      projectId: 'prj_zh_1',
      configured: { docCi: true, audiencePersona: false, vaultLinks: false },
      docCi: { version: 1, prePublishGate: true, targets: [], rules: allEnabledRules },
      audiencePersona: null,
      vaultLinks: { version: 1, links: [] as Array<Record<string, unknown>> },
      lastCiRun: null,
      availableDocuments: [{ path: 'deliverables/方案正文.md' }],
    }
    const fetchMock = vi.fn(async (url: string, init?: { method?: string }) => {
      if (url.endsWith('/doc-governance') && (!init?.method || init.method === 'GET')) {
        return { ok: true, status: 200, json: async () => snap }
      }
      if (url.endsWith('/doc-governance') && init?.method === 'PUT') {
        return { ok: true, status: 200, json: async () => ({ snapshot: snap }) }
      }
      if (url.endsWith('/run-ci')) {
        const report = {
          passed: false, ok: false, errorCount: 1, warnCount: 0,
          summary: { errors: 1, warnings: 0, total: 1 },
          filesChecked: ['deliverables/方案正文.md'], rulesExecuted: ['no-placeholder-tokens'],
          findings: [{ ruleId: 'no-placeholder-tokens', rule: 'no_placeholder_tokens', severity: 'error', file: 'deliverables/方案正文.md', line: 9, message: '存在未替换占位标记' }],
          durationMs: 3, ranAt: '2026-12-29T06:00:00Z',
        }
        snap.lastCiRun = report
        return { ok: true, status: 200, json: async () => report }
      }
      return { ok: false, status: 404, json: async () => ({}) }
    })

    const ctrl = createV5DocGovernanceController({}, { doc: env.doc, win: env.win, fetchImpl: fetchMock, onShowToast: (m: string) => toasts.push(m) })
    ctrl.mount()
    await ctrl.refreshGovernance('prj_zh_1', { force: true })
    await ctrl.openDrawer({ projectId: 'prj_zh_1', projectTitle: '省属国企数字化标书' })

    const collected: string[] = [env.body.collectVisibleCopy()]
    expect(collected[0]).toContain('项目文档合规质检')
    expect(collected[0]).toContain('项目质检规则')
    expect(collected[0]).toContain('个人资料库只读引用')

    ctrl.drawer.switchTab('rules')
    collected.push(env.body.collectVisibleCopy())

    ctrl.drawer.switchTab('report')
    const emptyReportText = env.body.collectVisibleCopy()
    expect(emptyReportText).toContain('免费自动化规则核验（不消耗额度）')
    expect(emptyReportText).toContain('个人资料库只读引用')
    expect(emptyReportText).toContain('立即运行合规质检')
    collected.push(emptyReportText)

    await ctrl.drawer.saveNow()
    await ctrl.drawer.runCiNow()
    snap.vaultLinks = {
      version: 1,
      links: [{ id: 'std-2026', title: '集团安全标准', authority: 'official_issued', readOnly: true, version: 'V2', localSnapshotPath: 'inputs/std.md', snapshotExists: true, snapshotShaMatches: true }],
    }
    await ctrl.openDrawer({ projectId: 'prj_zh_1', tab: 'report' })
    const populatedReport = env.body.collectVisibleCopy()
    expect(populatedReport).toContain('个人资料库只读引用 · 编号 std-2026')
    expect(populatedReport).toContain('未替换占位符清理')
    collected.push(populatedReport, toasts.join('\n'))

    const host = new MiniEl('div')
    const whisper = createSseWhisperBar({ mountEl: host, doc: env.doc, win: env.win, recoveredCollapseMs: 50 })!
    env.win.dispatchEvent({ type: 'xuzhang:sse-status', detail: { state: 'reconnecting', remainingSeconds: 4 } })
    const reconnectingText = whisper.el.textContent
    expect(reconnectingText).toContain('实时同步连接中断 · 正在重连 (4s)…')
    env.win.dispatchEvent({ type: 'xuzhang:sse-status', detail: { state: 'connected', recovered: true } })
    expect(whisper.el.textContent).toContain('连接已恢复')
    collected.push(reconnectingText, whisper.el.textContent)

    const combined = collected.join('\n')
    for (const term of FORBIDDEN_USER_JARGON) {
      expect(combined, `User-facing UI leaked engineering jargon "${term}"`).not.toContain(term)
    }
    whisper.destroy()
    ctrl.destroy()
  })

  it('2. v5-doc-governance decomposition craft invariants: all modules < 380L, 0 .innerHTML, 0 backdrop-filter, 0 import cycles', async () => {
    const dgDir = path.join(WEB_DIR, 'features/v5-doc-governance')
    const jsFiles = (await readdir(dgDir)).filter((f) => f.endsWith('.js')).sort()
    expect(jsFiles.length).toBeGreaterThanOrEqual(8)

    const graph = new Map<string, string[]>()
    for (const name of jsFiles) {
      const src = await readFile(path.join(dgDir, name), 'utf8')
      expect(src.split('\n').length, `${name} must be < 380L`).toBeLessThan(380)
      expect(src).not.toMatch(/\.innerHTML\s*=|insertAdjacentHTML|outerHTML\s*=|backdrop-filter/i)
      graph.set(name, [...src.matchAll(/from\s+['"]\.\/([^'"]+\.js)['"]/g)].map((m) => m[1]!))
    }

    const visiting = new Set<string>(), visited = new Set<string>()
    const dfs = (node: string) => {
      if (visited.has(node)) return
      expect(visiting.has(node), `Import cycle detected at ${node}`).toBe(false)
      visiting.add(node)
      for (const dep of graph.get(node) ?? []) dfs(dep)
      visiting.delete(node); visited.add(node)
    }
    for (const name of jsFiles) dfs(name)

    const sseSrc = await readFile(path.join(WEB_DIR, 'features/v5-stream/sse-whisper-bar.js'), 'utf8')
    expect(sseSrc.split('\n').length).toBeLessThan(380)
    expect(sseSrc).not.toMatch(/\.innerHTML\s*=|insertAdjacentHTML|outerHTML\s*=|backdrop-filter/i)
  })
})
