import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { build } from 'esbuild'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AuthService } from '../server/auth.ts'
import { loadRuntimeConfig } from '../server/config.ts'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import { createContainerRuntimeServer } from '../server/http.ts'
import { SandboxStorage } from '../server/storage.ts'
import { ContainerStore } from '../server/store.ts'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV5EvidenceLedgerController, deriveEvidencePillModel } from '../web/features/v5-evidence-ledger/index.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { state, syncChatAndPreviewProject } from '../web/modules/state.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..', 'web')
const SERVER_DIR = path.resolve(__dirname, '..', 'server')

interface Harness { baseUrl: string; store: ContainerStore; cleanup: () => Promise<void> }

async function createHarness(): Promise<Harness> {
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const port = socketServer.getServerConn().match(/:(\d+)$/)?.[1]
  if (!port) throw new Error('Failed to parse PGLiteSocketServer port')
  const databaseUrl = `postgres://postgres@127.0.0.1:${port}/postgres`

  const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-evidence-ledger-'))
  const config = loadRuntimeConfig({
    PORT: '0', HOST: '127.0.0.1', DATABASE_URL: databaseUrl, STORAGE_DIR: storageDir,
    BRIDGE_TOKEN: 'ar_brg_ev_ledger_test', AUTH_MODE: 'dev_header',
    AI_ACCESS_GATE_MODE: 'open', SSE_POLL_INTERVAL_MS: '60',
  })
  const pool = createDatabasePool(databaseUrl)
  await bootstrapSchema(pool)
  const storage = new SandboxStorage(storageDir)
  await storage.ensureWritable()
  const store = new ContainerStore({
    pool, storage, container: config.container,
    deliveryReleaseMode: config.deliveryReleaseMode, operatorSubjects: config.operatorSubjects,
  })
  const srv = createContainerRuntimeServer({ config, store, auth: new AuthService(config) })
  const baseUrl = await srv.start()
  return {
    baseUrl, store,
    cleanup: async () => {
      await srv.stop({ maxDrainMs: 200 }).catch(() => {})
      await pool.end().catch(() => {})
      await socketServer.stop().catch(() => {})
      await pglite.close().catch(() => {})
      await rm(storageDir, { recursive: true, force: true }).catch(() => {})
    },
  }
}

const headersFor = (subject: string): Record<string, string> => ({
  'content-type': 'application/json',
  'x-subject': subject,
  'x-subject-name': encodeURIComponent('客户罗'),
})

async function createProject(baseUrl: string, subject: string, title: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/container/v1/projects`, {
    method: 'POST', headers: headersFor(subject), body: JSON.stringify({ title, workflowMode: 'direct' }),
  })
  expect(res.status).toBe(201)
  return ((await res.json()) as { project: { id: string } }).project.id
}

async function writeFileInProject(
  store: ContainerStore, projectId: string, area: 'working' | 'deliverables', relPath: string, content: string,
) {
  const filename = relPath.split('/').pop() || 'file.json'
  return store.writeCloudSpaceTextFile(
    projectId, 'test-agent',
    {
      area, path: relPath, filename,
      mimeType: filename.endsWith('.json') ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
      content, emitFileUpdatedEvent: false,
    },
    5 * 1024 * 1024,
  )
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
  id = ''
  className = ''
  type = ''
  value = ''
  placeholder = ''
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
  insertBefore<T extends MiniEl | MiniText>(n: T, ref: MiniEl | MiniText | null): T {
    if (n.parentNode) n.parentNode.removeChild(n)
    n.parentNode = this
    const idx = ref ? this.childNodes.indexOf(ref) : -1
    if (idx >= 0) this.childNodes.splice(idx, 0, n); else this.childNodes.push(n)
    return n
  }
  removeChild(n: MiniEl | MiniText) {
    const i = this.childNodes.indexOf(n)
    if (i >= 0) { this.childNodes.splice(i, 1); n.parentNode = null }
  }
  remove() { this.parentNode?.removeChild(this) }
  addEventListener(type: string, fn: (e?: unknown) => void) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]) }
  removeEventListener(type: string, fn: (e?: unknown) => void) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn))
  }
  emit(type: string, evt: Record<string, unknown> = {}) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn({ target: this, currentTarget: this, stopPropagation: () => {}, ...evt })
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
  findAllByTestId(tid: string, out: MiniEl[] = []): MiniEl[] {
    if (this.dataset.testid === tid) out.push(this)
    for (const c of this.childNodes) if (c.nodeType === 1) (c as MiniEl).findAllByTestId(tid, out)
    return out
  }
  findByTestId(tid: string): MiniEl | null { return this.findAllByTestId(tid)[0] ?? null }
}

function createMiniStudioDom() {
  const body = new MiniEl('body')
  const subbarHost = new MiniEl('div'); subbarHost.id = 'v5-shell-subbar-host'
  const ribbonRight = new MiniEl('div'); ribbonRight.className = 'v5-canvas-ribbon-right'
  subbarHost.appendChild(ribbonRight)
  const viewportHost = new MiniEl('div'); viewportHost.id = 'v5-shell-viewport-host'
  body.appendChild(subbarHost); body.appendChild(viewportHost)

  const docListeners = new Map<string, Array<(e?: unknown) => void>>()
  const winListeners = new Map<string, Array<(e?: unknown) => void>>()
  const dispatched: Array<{ type: string; detail?: Record<string, unknown> }> = []

  const doc = {
    body, createElement: (tag: string) => new MiniEl(tag), createTextNode: (t: string) => new MiniText(t),
    getElementById: (id: string) => (id === 'v5-shell-subbar-host' ? subbarHost : id === 'v5-shell-viewport-host' ? viewportHost : body.querySelector(`#${id}`)),
    addEventListener: (t: string, fn: (e?: unknown) => void) => docListeners.set(t, [...(docListeners.get(t) ?? []), fn]),
    removeEventListener: (t: string, fn: (e?: unknown) => void) => docListeners.set(t, (docListeners.get(t) ?? []).filter((f) => f !== fn)),
    dispatchKey: (key: string) => { for (const fn of docListeners.get('keydown') ?? []) fn({ key }) },
  }
  const win = {
    document: doc,
    addEventListener: (t: string, fn: (e?: unknown) => void) => winListeners.set(t, [...(winListeners.get(t) ?? []), fn]),
    removeEventListener: (t: string, fn: (e?: unknown) => void) => winListeners.set(t, (winListeners.get(t) ?? []).filter((f) => f !== fn)),
    dispatchEvent: (evt: { type: string; detail?: Record<string, unknown> }) => {
      dispatched.push(evt); for (const fn of winListeners.get(evt.type) ?? []) fn(evt); return true
    },
  }
  return { doc, win, body, ribbonRight, viewportHost, dispatched }
}

describe('XuZhang Studio Evidence Ledger & Personal Vault Read-Only Links', () => {
  let harness: Harness | null = null
  afterEach(async () => { syncChatAndPreviewProject({ project: null, files: [] }); if (harness) { await harness.cleanup(); harness = null } })

  it('1. Serves graceful empty state, merges facts-ledger + flat facts + vault-links with provenance & SHA check, tolerates malformed JSON, and enforces strict customer auth', async () => {
    harness = await createHarness()
    const owner = 'usr_customer_luo'
    const pid = await createProject(harness.baseUrl, owner, '市政工程清单核验')

    const emptyRes = await fetch(`${harness.baseUrl}/api/container/v1/projects/${pid}/evidence-ledger`, { headers: headersFor(owner) })
    expect(emptyRes.status).toBe(200)
    const emptyBody = (await emptyRes.json()) as Record<string, any>
    expect(emptyBody.facts).toEqual([])
    expect(emptyBody.vaultLinks).toEqual([])
    expect(emptyBody.summary.hasEvidence).toBe(false)

    const otherRes = await fetch(`${harness.baseUrl}/api/container/v1/projects/${pid}/evidence-ledger`, { headers: headersFor('usr_other_tenant') })
    expect([403, 404]).toContain(otherRes.status)
    const anonRes = await fetch(`${harness.baseUrl}/api/container/v1/projects/${pid}/evidence-ledger`)
    expect([401, 403, 404]).toContain(anonRes.status)

    const sourceDoc = await writeFileInProject(harness.store, pid, 'working', 'sources/招标文件.txt', '共计106项分部分项工作')
    const snapText = '正式发布版技术规范正文 v2.1'
    const snapSha = createHash('sha256').update(Buffer.from(snapText, 'utf8')).digest('hex')
    const snapDoc = await writeFileInProject(harness.store, pid, 'working', 'refs/spec-v2.1.md', snapText)

    await writeFileInProject(harness.store, pid, 'working', 'facts-ledger.json', JSON.stringify({
      version: 1, updatedAt: '2026-12-29T04:10:00.000Z',
      facts: [{
        key: 'work_item_count', label: '分部分项工作总数', value: '106', unit: '项',
        category: '工程量', authority: 'official_issued',
        source: { path: 'sources/招标文件.txt', locator: '第12页 · 清单表3-1', quote: '共计106项分部分项工作' },
        updatedAt: '2026-12-29T04:10:00.000Z',
        history: [{ previousValue: '102', changedAt: '2026-12-28T10:00:00.000Z' }],
      }],
    }))
    await writeFileInProject(harness.store, pid, 'working', 'facts.json', JSON.stringify({ work_item_count: '999', project_city: '成都' }))
    await writeFileInProject(harness.store, pid, 'working', 'vault-links.json', JSON.stringify({
      version: 1,
      links: [
        { id: 'std-2026', title: '公司质量保证体系标准', vaultScope: 'shared_customer', vaultPath: '标准库/质量保证体系.docx', version: 'v2.1', authority: 'official_issued', readOnly: true, sha256: snapSha, localSnapshotPath: 'refs/spec-v2.1.md' },
        { id: 'draft-pricing', title: '内部测算底稿', vaultScope: 'shared_customer', version: 'draft-0.3', authority: 'internal_draft', readOnly: true, localSnapshotPath: 'refs/missing-draft.md' },
      ],
    }))

    const richRes = await fetch(`${harness.baseUrl}/api/container/v1/projects/${pid}/evidence-ledger`, { headers: headersFor(owner) })
    expect(richRes.status).toBe(200)
    const rich = (await richRes.json()) as Record<string, any>
    expect(rich.summary).toMatchObject({
      factCount: 2, officialFactCount: 1, assumptionFactCount: 1,
      vaultLinkCount: 2, officialVaultLinkCount: 1, draftVaultLinkCount: 1, missingSnapshotCount: 1, hasEvidence: true,
    })
    const workFact = rich.facts.find((f: any) => f.key === 'work_item_count')
    expect(workFact).toMatchObject({ value: '106', origin: 'facts_ledger', historyCount: 1 })
    expect(workFact.source).toMatchObject({ fileId: sourceDoc.file.id, locator: '第12页 · 清单表3-1' })
    expect(rich.facts.find((f: any) => f.key === 'project_city')).toMatchObject({ value: '成都', origin: 'flat_facts' })

    expect(rich.vaultLinks.find((l: any) => l.id === 'std-2026')).toMatchObject({ snapshotExists: true, snapshotShaMatches: true, snapshotFileId: snapDoc.file.id })
    expect(rich.vaultLinks.find((l: any) => l.id === 'draft-pricing')).toMatchObject({ authority: 'internal_draft', snapshotExists: false })

    await writeFileInProject(harness.store, pid, 'working', 'vault-links.json', '{broken json')
    const badRes = await fetch(`${harness.baseUrl}/api/container/v1/projects/${pid}/evidence-ledger`, { headers: headersFor(owner) })
    expect(badRes.status).toBe(200)
    const bad = (await badRes.json()) as Record<string, any>
    expect(bad.vaultLinks).toEqual([])
    expect(bad.warnings.length).toBeGreaterThan(0)
  })

  it('2. Renders quiet empty pill, scannable facts & draft warning cards, live search filter, source-file jump, and Esc collapse', async () => {
    expect(deriveEvidencePillModel(null).tone).toBe('quiet')
    const env = createMiniStudioDom()
    const locatedFiles: string[] = []
    syncChatAndPreviewProject({ project: { id: 'prj_luo_1', title: '测试项目' }, files: [{ id: 'file_bid_1', area: 'inputs', path: '招标文件.pdf', filename: '招标文件.pdf' }] })
    state.activeSpace = 'repo'

    const mockSnapshot = {
      projectId: 'prj_luo_1', updatedAt: '2026-12-29T04:10:00.000Z',
      summary: { factCount: 2, officialFactCount: 1, vaultLinkCount: 2, draftVaultLinkCount: 1, missingSnapshotCount: 0, hasEvidence: true },
      facts: [
        { key: 'work_item_count', label: '分部分项工作总数', value: '106', unit: '项', authority: 'official_issued', origin: 'facts_ledger', source: { fileId: 'file_bid_1', path: 'inputs/招标文件.pdf', locator: '第12页 · 清单表3-1', quote: '共计106项工作' }, historyCount: 0, history: [] },
        { key: 'project_city', label: '实施城市', value: '成都', authority: 'client_confirmed', origin: 'facts_ledger', source: { path: 'working/facts.json' }, historyCount: 0, history: [] },
      ],
      vaultLinks: [
        { id: 'v1', title: '企业标准工艺手册', version: 'v2.0', vaultScope: 'shared_customer', authority: 'official_issued', readOnly: true, snapshotExists: true, snapshotShaMatches: true },
        { id: 'v2', title: '成本估算初稿', version: 'draft-1', vaultScope: 'shared_customer', authority: 'internal_draft', readOnly: true, snapshotExists: true, snapshotShaMatches: null },
      ],
      warnings: [],
    }
    const ctrl = createV5EvidenceLedgerController(
      { v5Shell: { dualSpaceRail: { locateFile: (fid: string) => locatedFiles.push(fid) } } },
      { doc: env.doc, win: env.win, fetchImpl: vi.fn(async () => ({ ok: true, status: 200, json: async () => mockSnapshot })), exposeGlobal: false },
    )
    ctrl.mount()

    await vi.waitFor(() => {
      const pill = env.ribbonRight.findByTestId('v5-evidence-ledger-pill')
      expect(pill?.textContent).toContain('事实 2 · 引用 2')
      expect(pill?.dataset.elTone).toBe('warn')
    })
    expect(ctrl.isOpen()).toBe(false)

    env.ribbonRight.findByTestId('v5-evidence-ledger-pill')!.emit('click')
    await vi.waitFor(() => expect(env.viewportHost.findByTestId('evidence-ledger-panel')).not.toBeNull())
    const panel = env.viewportHost.findByTestId('evidence-ledger-panel')!
    expect(panel.textContent).toContain('106 项')
    expect(panel.textContent).toContain('第12页 · 清单表3-1')
    expect(panel.textContent).toContain('正式依据')

    panel.findByTestId('el-fact-source-btn')!.emit('click')
    expect(env.dispatched.some((e) => e.type === 'xuzhang:canvas-focus' && e.detail?.fileId === 'file_bid_1')).toBe(true)
    expect(locatedFiles).toEqual(['file_bid_1'])

    const searchInput = panel.findByTestId('el-search-input')!
    searchInput.value = '106'; searchInput.emit('input')
    expect(env.viewportHost.findByTestId('evidence-ledger-panel')).toBe(panel)
    expect(panel.findByTestId('el-search-input')).toBe(searchInput)
    expect(panel.findAllByTestId('el-fact-card')).toHaveLength(1)

    env.viewportHost.findByTestId('el-tab-vault')!.emit('click')
    const s2 = env.viewportHost.findByTestId('el-search-input')!
    s2.value = ''; s2.emit('input')
    const vaultPanel = env.viewportHost.findByTestId('evidence-ledger-panel')!
    expect(vaultPanel.textContent).toContain('正式发布')
    expect(vaultPanel.textContent).toContain('内部草稿')
    expect(vaultPanel.findByTestId('el-vault-draft-warn')).not.toBeNull()

    env.doc.dispatchKey('Escape')
    expect(ctrl.isOpen()).toBe(false)
    expect(env.viewportHost.findByTestId('evidence-ledger-panel')).toBeNull()
    ctrl.destroy()
  })

  it('3. Enforces <420L modularity, zero innerHTML/backdrop-filter/custom-scrollbar, zero jargon, and clean esbuild bundle', async () => {
    const newFiles = [
      path.join(SERVER_DIR, 'domains/projects/evidence-ledger-types.ts'),
      path.join(SERVER_DIR, 'domains/projects/evidence-ledger-service.ts'),
      path.join(WEB_DIR, 'features/v5-evidence-ledger/api.js'),
      path.join(WEB_DIR, 'features/v5-evidence-ledger/renderer.js'),
      path.join(WEB_DIR, 'features/v5-evidence-ledger/index.js'),
      path.join(WEB_DIR, 'styles/features/v5-evidence-ledger/index.css'),
    ]
    const bannedJargonRe = /端点|连接器|长轮询|租约|分片|ilink|webhook|沙箱|ssrf/i
    for (const f of newFiles) {
      const src = await readFile(f, 'utf8')
      const lines = src.trimEnd().split('\n').length
      expect(lines, `${path.basename(f)} has ${lines} lines`).toBeLessThan(420)
      if (f.includes('evidence-ledger-service.ts')) expect(lines).toBeLessThan(300)
      if (f.endsWith('.js')) {
        expect(src).not.toMatch(/\.innerHTML\s*=|outerHTML|insertAdjacentHTML|backdrop-filter/i)
        expect(src).not.toMatch(bannedJargonRe)
      }
      if (f.endsWith('.css')) {
        expect(src).not.toMatch(/::-webkit-scrollbar|scrollbar-width|scrollbar-color|backdrop-filter/i)
      }
    }
    const bundle = await build({
      entryPoints: [path.join(WEB_DIR, 'features/v5-evidence-ledger/index.js')],
      bundle: true, format: 'esm', platform: 'browser', target: ['es2022'], write: false,
    })
    expect(bundle.outputFiles[0]!.contents.byteLength).toBeGreaterThan(500)
  })
})
