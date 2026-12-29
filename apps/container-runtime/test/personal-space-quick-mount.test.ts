import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterEach, describe, expect, it, vi } from 'vitest'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createPersonalSpaceViewController } from '../web/features/v5-shell/personal-space-view.js'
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
  title = ''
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
    for (const fn of [...(this.listeners.get('click') ?? [])]) fn({ target: this, currentTarget: this, stopPropagation: () => {} })
  }
  findAllByTestId(tid: string, out: MiniEl[] = []): MiniEl[] {
    if (this.dataset.testid === tid) out.push(this)
    for (const c of this.childNodes) if (c.nodeType === 1) (c as MiniEl).findAllByTestId(tid, out)
    return out
  }
  findByTestId(tid: string): MiniEl | null { return this.findAllByTestId(tid)[0] ?? null }
  findById(id: string): MiniEl | null {
    if (this.id === id) return this
    for (const c of this.childNodes) { if (c.nodeType === 1) { const hit = (c as MiniEl).findById(id); if (hit) return hit } }
    return null
  }
}

function createDom() {
  const body = new MiniEl('body')
  const mount = new MiniEl('div')
  body.appendChild(mount)
  const doc = {
    body,
    createElement: (tag: string) => new MiniEl(tag),
    createElementNS: (_ns: string, tag: string) => new MiniEl(tag),
    createTextNode: (t: string) => new MiniText(t),
    getElementById: () => null,
  }
  const win = { document: doc, addEventListener: () => {}, removeEventListener: () => {} }
  return { doc, win, mount }
}

function seedPersonalFiles() {
  state.railSearchQuery = ''
  state.personalSpaceUploadErrors = []
  state.personalSpaceTotalBytes = 150_000
  const f1 = { id: 'pf_cert_1', path: '公司资质/ISO9001证书.pdf', filename: 'ISO9001证书.pdf', bytes: 80_000 }
  const f2 = { id: 'pf_loose_1', path: '财务审计报告_2025.pdf', filename: '财务审计报告_2025.pdf', bytes: 70_000 }
  state.personalSpaceFiles = [f1, f2]
  state.personalSpaceGroups = [{ folder: '公司资质', fileCount: 1, totalBytes: 80_000, files: [f1] }]
  state.personalSpaceLooseFiles = [f2]
}

describe('XuZhang Personal Space 1-Click Quick-Mount & Modular Split', () => {
  afterEach(() => {
    syncChatAndPreviewProject({ project: null, files: [] })
    state.previewExternalRefs = []
    state.personalSpaceFiles = []
    state.personalSpaceGroups = []
    state.personalSpaceLooseFiles = []
    state.personalSpaceUploadErrors = []
  })

  it('1. Hides quick-mount controls when no active project exists, and shows 1-click mount + already-mounted pills when an active project exists', async () => {
    seedPersonalFiles()
    const env = createDom()
    const toasts: Array<{ msg: string; tone: string }> = []
    const mountCalls: Array<{ pid: string; payload: Record<string, unknown> }> = []

    const mockApi = {
      mountProjectExternalRef: vi.fn(async (pid: string, payload: Record<string, unknown>) => {
        mountCalls.push({ pid, payload })
        return { externalRef: { id: `ref_${mountCalls.length}`, ...payload } }
      }),
      listProjectExternalRefs: vi.fn(async () => ({
        externalRefs: [
          ...state.previewExternalRefs,
          ...mountCalls.map((c, idx) => ({ id: `ref_srv_${idx}`, ...c.payload })),
        ],
      })),
    }

    const ctrl = createPersonalSpaceViewController({
      viewportMountEl: env.mount,
      doc: env.doc,
      win: env.win,
      personalApi: mockApi,
      onShowToast: (msg: string, tone: string) => toasts.push({ msg, tone }),
    })

    // A. No active project -> zero quick-mount buttons rendered
    ctrl.renderPersonalSpace(env.mount)
    expect(env.mount.findAllByTestId('ps-quick-mount-file')).toHaveLength(0)
    expect(env.mount.findAllByTestId('ps-quick-mount-folder')).toHaveLength(0)

    // B. Active project with one pre-mounted file (`pf_loose_1`) -> shows `已引用` pill for loose file, mount buttons for folder + grouped file
    syncChatAndPreviewProject({ project: { id: 'prj_active_1', title: '智算投标' }, files: [] })
    state.previewExternalRefs = [
      { id: 'ref_pre', sourceKind: 'personal_space', targetType: 'file', sourceFileId: 'pf_loose_1', displayName: '财务审计报告_2025.pdf' },
    ]
    ctrl.renderPersonalSpace(env.mount)
    expect(env.mount.findByTestId('ps-mounted-pill-file')?.textContent).toBe('已引用')
    expect(env.mount.findAllByTestId('ps-quick-mount-file')).toHaveLength(1)
    expect(env.mount.findAllByTestId('ps-quick-mount-folder')).toHaveLength(1)

    // C. 1-click mount folder -> calls API, updates state.previewExternalRefs, flips to `已引用` pill, shows ok toast
    env.mount.findByTestId('ps-quick-mount-folder')!.click()
    await vi.waitFor(() => expect(env.mount.findByTestId('ps-mounted-pill-folder')?.textContent).toBe('已引用'))
    expect(mountCalls[0]).toEqual({
      pid: 'prj_active_1',
      payload: { sourceKind: 'personal_space', targetType: 'folder', sourceFolderPath: '公司资质', displayName: '公司资质' },
    })
    expect(toasts.at(-1)?.tone).toBe('ok')
    expect(toasts.at(-1)?.msg).toContain('只读引用至当前工程')

    // D. 1-click mount grouped file -> transitions to `已引用`
    env.mount.findByTestId('ps-quick-mount-file')!.click()
    await vi.waitFor(() => expect(env.mount.findAllByTestId('ps-mounted-pill-file')).toHaveLength(2))
    expect(mountCalls[1]?.payload).toMatchObject({ sourceKind: 'personal_space', targetType: 'file', sourceFileId: 'pf_cert_1' })
  })

  it('2. Enforces single-flight per-item busy guard against double-clicks and surfaces honest warning toast on error', async () => {
    seedPersonalFiles()
    syncChatAndPreviewProject({ project: { id: 'prj_active_2', title: '项目B' }, files: [] })
    const env = createDom()
    const toasts: Array<{ msg: string; tone: string }> = []

    let resolveMount!: (v: unknown) => void
    const slowMount = vi.fn(() => new Promise((r) => { resolveMount = r }))
    const ctrl = createPersonalSpaceViewController({
      viewportMountEl: env.mount,
      doc: env.doc,
      win: env.win,
      personalApi: { mountProjectExternalRef: slowMount },
      onShowToast: (msg: string, tone: string) => toasts.push({ msg, tone }),
    })

    ctrl.renderPersonalSpace(env.mount)
    const btn = env.mount.findByTestId('ps-quick-mount-folder')!
    btn.click()
    // Second rapid click while in-flight must be ignored
    env.mount.findByTestId('ps-quick-mount-folder')?.click()
    expect(slowMount).toHaveBeenCalledTimes(1)
    expect(env.mount.findByTestId('ps-quick-mount-folder')?.disabled).toBe(true)

    resolveMount({ externalRef: { id: 'ref_done', sourceKind: 'personal_space', targetType: 'folder', sourceFolderPath: '公司资质' } })
    await vi.waitFor(() => expect(env.mount.findByTestId('ps-mounted-pill-folder')?.textContent).toBe('已引用'))

    // Failure case -> honest warn toast & button re-enabled
    const failCtrl = createPersonalSpaceViewController({
      viewportMountEl: env.mount,
      doc: env.doc,
      win: env.win,
      personalApi: { mountProjectExternalRef: vi.fn(async () => { throw new Error('网络超时') }) },
      onShowToast: (msg: string, tone: string) => toasts.push({ msg, tone }),
    })
    state.previewExternalRefs = []
    failCtrl.renderPersonalSpace(env.mount)
    env.mount.findByTestId('ps-quick-mount-folder')!.click()
    await vi.waitFor(() => expect(toasts.at(-1)?.tone).toBe('warn'))
    expect(toasts.at(-1)?.msg).toContain('网络超时')
    expect(env.mount.findByTestId('ps-quick-mount-folder')?.disabled).toBe(false)
  })

  it('2b. Preserves styled fault/resolved strip classes, file_too_large/message reasons, and empty-workspace drag veil', async () => {
    const env = createDom()
    const retryFile = new File(['x'], 'retry.pdf')
    let attempt = 0
    const ctrl = createPersonalSpaceViewController({
      viewportMountEl: env.mount, doc: env.doc, win: env.win,
      personalApi: {
        listPersonalSpaceFiles: vi.fn(async () => attempt >= 2 ? { files: [{ id: 'spf_ok', path: 'retry.pdf', filename: 'retry.pdf', bytes: 128 }], groups: [], looseFiles: [{ id: 'spf_ok', path: 'retry.pdf', filename: 'retry.pdf', bytes: 128 }], totalBytes: 128 } : { files: [], groups: [], looseFiles: [], totalBytes: 0 }),
        uploadPersonalSpaceFiles: vi.fn(async () => {
          attempt += 1
          if (attempt === 1) {
            return {
              uploaded: [],
              errors: [
                { id: 'e_big', filename: 'huge.zip', code: 'file_too_large', retryable: false, bytes: 60 * 1024 * 1024 },
                { id: 'e_msg', filename: 'retry.pdf', message: '临时限流', retryable: true, file: retryFile, bytes: 128 },
              ],
            }
          }
          return { uploaded: [{ id: 'spf_ok', filename: 'retry.pdf' }], errors: [] }
        }),
      },
      onDataChanged: () => ctrl.renderPersonalSpace(env.mount),
    })

    ctrl.setDragVeilForTest(true, 4)
    ctrl.renderEmptyWorkspace(env.mount)
    expect(env.mount.findById('v5-personal-drop-veil')?.textContent).toContain('4 份')
    ctrl.setDragVeilForTest(false)

    await ctrl.uploadFiles([retryFile])
    const strip = env.mount.findById('v5-upload-fault-strip')!
    expect(strip.textContent).toContain('超过单文件上限 (50 MB)')
    expect(strip.textContent).toContain('临时限流')
    expect(env.mount.findById('v5-btn-upload-retry-all')?.className).toContain('v5-uf-retry-all')
    expect(env.mount.findById('v5-btn-upload-dismiss-all')?.className).toContain('v5-uf-dismiss')

    ctrl.removeUploadError('e_big')
    await ctrl.retryUploadError(null)
    ctrl.renderPersonalSpace(env.mount)
    const resolved = env.mount.findById('v5-upload-fault-strip')
    expect(resolved?.className).toContain('is-resolved')
    expect(resolved?.textContent).toContain('收起')
    ctrl.destroy()
  })

  it('3. Enforces <350L modularity, zero innerHTML/backdrop-filter/window.confirm, and clean esbuild bundle', async () => {
    for (const rel of [
      'features/v5-shell/personal-space-view.js',
      'features/v5-shell/personal-space-memo.js',
      'features/v5-shell/personal-space-rail-list.js',
      'features/v5-shell/personal-space-drag-veil.js',
    ]) {
      const src = await readFile(path.join(WEB_DIR, rel), 'utf8')
      const lines = src.trimEnd().split('\n').length
      expect(lines, `${rel} has ${lines} lines`).toBeLessThan(350)
      expect(src).not.toMatch(/\.innerHTML\s*=|outerHTML|insertAdjacentHTML|backdrop-filter|\bwindow\.(?:confirm|alert|prompt)\s*\(/i)
    }
    const bundle = await build({
      entryPoints: [path.join(WEB_DIR, 'features/v5-shell/personal-space-view.js')],
      bundle: true, format: 'esm', platform: 'browser', target: ['es2022'], write: false,
    })
    expect(bundle.outputFiles[0]!.contents.byteLength).toBeGreaterThan(500)
  })
})
