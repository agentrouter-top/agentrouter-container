import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterEach, describe, expect, it, vi } from 'vitest'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createDeliveryCloseoutController } from '../web/features/v5-shell/delivery-closeout.js'
import {
  countUnresolvedPlaceholdersInText,
  selectPrimaryDeliverable,
  // @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-shell/delivery-closeout-guards.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { computeLatestDeliverableState } from '../web/features/v5-shell/latest-bundle-helper.js'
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
  rel = ''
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
    if (k === 'href') this.href = String(v)
    if (k === 'download') this.download = String(v)
    if (k === 'rel') this.rel = String(v)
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
  click(evtOverrides: Record<string, unknown> = {}) {
    if (this.disabled) return
    const evt = { target: this, currentTarget: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true }, ...evtOverrides }
    for (const fn of [...(this.listeners.get('click') ?? [])]) fn(evt)
    return evt
  }
  findById(id: string): MiniEl | null {
    if (this.id === id) return this
    for (const c of this.childNodes) { if (c.nodeType === 1) { const hit = (c as MiniEl).findById(id); if (hit) return hit } }
    return null
  }
  findAllByTag(tag: string, out: MiniEl[] = []): MiniEl[] {
    if (this.tagName === tag.toUpperCase()) out.push(this)
    for (const c of this.childNodes) if (c.nodeType === 1) (c as MiniEl).findAllByTag(tag, out)
    return out
  }
}

function createEnv() {
  const body = new MiniEl('body')
  const mount = new MiniEl('div')
  mount.id = 'v5-shell-viewport-host'
  body.appendChild(mount)
  const openedDownloads: string[] = []
  const doc = {
    body,
    createElement: (tag: string) => {
      const el = new MiniEl(tag)
      if (tag === 'a') {
        const origClick = el.click.bind(el)
        el.click = (o) => {
          const evt = origClick(o)
          if (el.href && !evt?.defaultPrevented) openedDownloads.push(el.href)
          return evt
        }
      }
      return el
    },
    createTextNode: (t: string) => new MiniText(t),
    getElementById: (id: string) => body.findById(id),
  }
  const win = {
    document: doc,
    dispatchEvent: () => true,
    open: (url: string) => { openedDownloads.push(url); return null },
  }
  return { doc, win, mount, openedDownloads }
}

describe('XuZhang Delivery Close-Out Latest Primary Download & Soft Pre-Export Guard', () => {
  afterEach(() => {
    syncChatAndPreviewProject({ project: null, files: [] })
    state.activeProject = null
    state.activeReadme = null
    state.previewMasterDoc = null
    state.events = []
  })

  it('1. Picks primaryDownload from latestState.latestFiles (latest official .docx/.md) instead of stale deliverableFiles[0]', () => {
    const files = [
      { id: 'f_old_v1', area: 'deliverables', path: 'archived/方案_v1.md', filename: '方案_v1.md', updatedAt: '2026-01-01T00:00:00Z' },
      { id: 'f_xlsx', area: 'deliverables', path: '预算明细_v2.xlsx', filename: '预算明细_v2.xlsx', updatedAt: '2026-01-03T00:00:00Z' },
      { id: 'f_latest_md', area: 'deliverables', path: '技术方案_v2.md', filename: '技术方案_v2.md', updatedAt: '2026-01-03T00:00:00Z' },
      { id: 'f_latest_docx', area: 'deliverables', path: '技术方案_v2.docx', filename: '技术方案_v2.docx', updatedAt: '2026-01-02T00:00:00Z' },
    ]
    const latestState = computeLatestDeliverableState(files, [])
    const picked = selectPrimaryDeliverable(files, latestState)
    expect(picked?.id).toBe('f_latest_docx')

    // Confirmed closeout footer links #v5-del-primary-download to f_latest_docx (never archived f_old_v1!)
    const proj = { id: 'prj_primary_1', title: '智算方案', latestVersion: 'v2.0', status: 'delivered' }
    state.activeProject = proj
    syncChatAndPreviewProject({ project: proj, files })
    const env = createEnv()
    const ctrl = createDeliveryCloseoutController({
      viewportMountEl: env.mount, doc: env.doc, win: env.win,
      fetchImpl: vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })),
    })
    ctrl.render(env.mount, { skipGovernanceFetch: true })

    const primaryLink = env.mount.findById('v5-del-primary-download')!
    expect(primaryLink.dataset.fileId).toBe('f_latest_docx')
    expect(primaryLink.href).toContain('/files/f_latest_docx/download')
    expect(primaryLink.href).not.toContain('f_old_v1')
  })

  it('2. Wires non-blocking pre-export guard before .docx download when unresolved placeholders exist (and skips when clean)', async () => {
    // Placeholder counter covers #181 patterns while ignoring fenced code blocks and Markdown links
    const sample = [
      '配置人数 [待替换：15人]，审批单【待补充】，复核项【待确认】，预算 XX万元，日期 XXXX年XX月XX日。',
      '参考链接 [架构图](https://example.com/a) 不应误报。',
      '```md',
      '代码块内 [待替换：示例] 与 TODO 不应误报',
      '```',
    ].join('\n')
    expect(countUnresolvedPlaceholdersInText(sample)).toBe(5)

    const proj = { id: 'prj_guard_1', title: '投标方案', latestVersion: 'v1.0', status: 'in_progress' }
    const files = [
      { id: 'f_dirty_md', area: 'deliverables', path: '技术方案.md', filename: '技术方案.md', bytes: 12000 },
      { id: 'f_clean_md', area: 'deliverables', path: '商务承诺书.md', filename: '商务承诺书.md', bytes: 6000 },
    ]
    state.activeProject = proj
    syncChatAndPreviewProject({ project: proj, files })
    state.previewMasterDoc = {
      available: true,
      markdown: '# 投标主文档\n\n项目负责人 [待替换：张三]，上线周期【待补充】。',
      unresolvedRefs: ['placeholder:[待替换：张三]', 'placeholder:【待补充】'],
    }
    state.events = [
      {
        payload: {
          kind: 'card',
          cardType: 'deliverable_bundle',
          files: [{ fileId: 'f_dirty_md', filename: '技术方案.md', placeholderCount: 3 }],
        },
      },
    ]

    const guardCalls: Array<{ placeholderCount: number; filename: string; onConfirm?: () => void }> = []
    const env = createEnv()
    const ctrl = createDeliveryCloseoutController({
      viewportMountEl: env.mount, doc: env.doc, win: env.win,
      fetchImpl: vi.fn(async () => ({
        ok: true,
        json: async () => ({
          lastCiRun: {
            passed: false,
            errorCount: 0,
            warnCount: 3,
            findings: [
              { ruleId: 'no_placeholder_tokens', fileId: 'f_dirty_md', file: 'deliverables/技术方案.md' },
            ],
          },
        }),
      })),
      showPreExportGuard: (opts: { placeholderCount: number; filename: string; onConfirm?: () => void }) => {
        guardCalls.push(opts)
      },
    })
    ctrl.render(env.mount, { skipGovernanceFetch: true })

    // Dirty .md -> .docx link intercepts click with soft guard & proceeds cleanly on confirm!
    const links = env.mount.findAllByTag('a')
    const dirtyDocxLink = links.find((a) => a.href.includes('/f_dirty_md/export?format=docx'))!
    const cleanDocxLink = links.find((a) => a.href.includes('/f_clean_md/export?format=docx'))!
    expect(dirtyDocxLink.dataset.placeholderCount).toBe('3')
    expect(cleanDocxLink.dataset.placeholderCount).toBeUndefined()

    const evtDirty = dirtyDocxLink.click()
    expect(evtDirty?.defaultPrevented).toBe(true)
    expect(guardCalls).toHaveLength(1)
    expect(guardCalls[0]?.placeholderCount).toBe(3)
    expect(guardCalls[0]?.filename).toBe('技术方案.md')
    expect(env.openedDownloads).toHaveLength(0)

    // Non-blocking: confirming soft guard triggers actual .docx download
    guardCalls[0]?.onConfirm?.()
    expect(env.openedDownloads).toHaveLength(1)
    expect(env.openedDownloads[0]).toContain('/f_dirty_md/export?format=docx')

    // Clean .md -> .docx link does NOT trigger guard
    const evtClean = cleanDocxLink.click()
    expect(evtClean?.defaultPrevented).toBe(false)
    expect(guardCalls).toHaveLength(1)

    // Master Doc `.docx` compile button also opens soft guard when masterDoc has placeholders
    const masterBtn = env.mount.findById('v5-del-dl-master-docx')!
    expect(masterBtn.dataset.placeholderCount).toBe('2')
    masterBtn.click()
    expect(guardCalls).toHaveLength(2)
    expect(guardCalls[1]?.placeholderCount).toBe(2)
  })

  it('3. Enforces <380L modularity, zero unsafe DOM sinks / window.confirm / backdrop-filter, and clean esbuild bundle', async () => {
    const files = [
      path.join(WEB_DIR, 'features/v5-shell/delivery-closeout.js'),
      path.join(WEB_DIR, 'features/v5-shell/delivery-closeout-exports.js'),
      path.join(WEB_DIR, 'features/v5-shell/delivery-closeout-guards.js'),
      path.join(WEB_DIR, 'features/v5-shell/delivery-closeout-governance.js'),
    ]
    for (const f of files) {
      const src = await readFile(f, 'utf8')
      const lines = src.trimEnd().split('\n').length
      expect(lines, `${path.basename(f)} has ${lines}L`).toBeLessThan(380)
      expect(src).not.toMatch(/\.innerHTML|outerHTML|insertAdjacentHTML|backdrop-filter|\bwindow\.confirm\s*\(/i)
    }
    const bundle = await build({
      entryPoints: [path.join(WEB_DIR, 'features/v5-shell/delivery-closeout.js')],
      bundle: true, format: 'esm', platform: 'browser', target: ['es2022'], write: false,
    })
    expect(bundle.outputFiles[0]!.contents.byteLength).toBeGreaterThan(500)
  })
})
