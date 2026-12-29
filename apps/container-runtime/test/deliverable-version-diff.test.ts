import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { diffLines, diffWords } from 'diff'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentBridgeClient } from '@agentrouter-top/agent-bridge'

import { markdownToDocxBuffer } from '../server/docx-export.ts'
import { computeDeliverableLineDiff, extractTextFromDocxBuffer } from '../server/domains/spaces/file-version-diff.ts'
import { startContainerRuntime } from '../server/index.ts'
// @ts-expect-error Untyped browser ESM module
import { createDeliverableDiffController } from '../web/modules/workspace-canvas/deliverable-diff-controller.js'
// @ts-expect-error Untyped browser ESM module
import { buildFocusedDiffRows, buildInlineWordDiffSegments, formatNumericDelta, resolveActiveDeliverableForDiff, tokenizeNumericHighlights } from '../web/modules/workspace-canvas/deliverable-diff-engine.js'
// @ts-expect-error Untyped browser ESM module
import { renderVersionDiffSurface } from '../web/modules/viewers/doc-canvas/version-diff.js'

const RUNTIME_DIR = path.resolve(import.meta.dirname, '..')

async function createIsolatedDb() {
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const match = socketServer.getServerConn().match(/:(\d+)$/)
  if (!match) throw new Error('Unexpected PGLiteSocketServer conn')
  return {
    databaseUrl: `postgres://postgres@127.0.0.1:${match[1]}/postgres`,
    close: async () => { await socketServer.stop(); await pglite.close() },
  }
}

type MiniChild = MiniNode | { nodeType: 3; textContent: string; parentNode: MiniNode | null }

class MiniNode {
  nodeType = 1
  tagName: string
  id = ''
  className = ''
  value = ''
  title = ''
  type = ''
  disabled = false
  selected = false
  dataset: Record<string, string> = {}
  attrs = new Map<string, string>()
  childNodes: MiniChild[] = []
  parentNode: MiniNode | null = null
  listeners = new Map<string, Array<(evt: unknown) => void>>()
  scrolled = false

  constructor(tag: string) { this.tagName = tag.toUpperCase() }
  get firstChild(): MiniChild | null { return this.childNodes[0] ?? null }
  get classList() {
    const getSet = () => new Set(this.className.split(/\s+/).filter(Boolean))
    const apply = (s: Set<string>) => { this.className = [...s].join(' ') }
    return {
      add: (...cls: string[]) => { const s = getSet(); cls.forEach((c) => s.add(c)); apply(s) },
      remove: (...cls: string[]) => { const s = getSet(); cls.forEach((c) => s.delete(c)); apply(s) },
      contains: (c: string) => getSet().has(c),
      toggle: (c: string, force?: boolean) => {
        const s = getSet(); const next = force !== undefined ? force : !s.has(c)
        if (next) s.add(c); else s.delete(c); apply(s); return next
      },
    }
  }
  get textContent(): string { return this.childNodes.map((c) => (c.nodeType === 3 ? c.textContent : (c as MiniNode).textContent)).join('') }
  set textContent(v: string) { this.childNodes = [{ nodeType: 3, textContent: String(v ?? ''), parentNode: this }] }
  setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); if (k === 'id') this.id = String(v); if (k === 'class') this.className = String(v) }
  getAttribute(k: string) { return this.attrs.get(k) ?? null }
  appendChild<T extends MiniChild>(child: T): T {
    if ((child as unknown as { isFrag?: boolean }).isFrag) {
      for (const item of [...(child as unknown as { childNodes: MiniChild[] }).childNodes]) this.appendChild(item)
      return child
    }
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }
  append(...items: Array<MiniChild | string>) {
    for (const item of items) this.appendChild(typeof item === 'string' ? { nodeType: 3, textContent: item, parentNode: null } : item)
  }
  insertBefore(node: MiniNode, ref: MiniChild | null) {
    if (!ref) return this.appendChild(node)
    if (node.parentNode) node.parentNode.removeChild(node)
    const idx = this.childNodes.indexOf(ref)
    if (idx < 0) return this.appendChild(node)
    node.parentNode = this; this.childNodes.splice(idx, 0, node); return node
  }
  removeChild(child: MiniChild) { const idx = this.childNodes.indexOf(child); if (idx >= 0) this.childNodes.splice(idx, 1); child.parentNode = null; return child }
  replaceChildren(...items: MiniChild[]) { for (const c of this.childNodes) c.parentNode = null; this.childNodes = []; for (const item of items) this.appendChild(item) }
  remove() { this.parentNode?.removeChild(this) }
  addEventListener(type: string, fn: (evt: unknown) => void) { const arr = this.listeners.get(type) ?? []; arr.push(fn); this.listeners.set(type, arr) }
  removeEventListener(type: string, fn: (evt: unknown) => void) { this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn)) }
  click() { for (const fn of [...(this.listeners.get('click') ?? [])]) fn({ target: this, currentTarget: this, preventDefault: () => {}, stopPropagation: () => {} }) }
  scrollIntoView() { this.scrolled = true }
  matches(sel: string): boolean {
    if (sel.startsWith('#')) return this.id === sel.slice(1)
    if (sel.startsWith('.')) return sel.slice(1).split('.').filter(Boolean).every((c) => this.classList.contains(c))
    const attrM = sel.match(/^\[data-([a-z0-9-]+)="([^"]+)"\]$/i)
    if (attrM) return this.dataset[attrM[1]!.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase())] === attrM[2]
    return this.tagName.toLowerCase() === sel.toLowerCase()
  }
  querySelectorAll(sel: string): MiniNode[] {
    const out: MiniNode[] = []
    const walk = (n: MiniNode) => { for (const c of n.childNodes) { if (c.nodeType !== 1) continue; const el = c as MiniNode; if (el.matches(sel)) out.push(el); walk(el) } }
    walk(this); return out
  }
  querySelector(sel: string): MiniNode | null { return this.querySelectorAll(sel)[0] ?? null }
}

function createMiniDom() {
  const body = new MiniNode('BODY')
  const subbarHost = new MiniNode('DIV'); subbarHost.id = 'v5-shell-subbar-host'
  const ribbonRight = new MiniNode('DIV'); ribbonRight.className = 'v5-canvas-ribbon-right'
  subbarHost.appendChild(ribbonRight); body.appendChild(subbarHost)
  const winListeners = new Map<string, Array<(evt: unknown) => void>>()
  const dispatched: Array<{ type: string; detail?: Record<string, unknown> }> = []
  const doc = {
    body,
    createElement: (tag: string) => new MiniNode(tag),
    createElementNS: (_ns: string, tag: string) => new MiniNode(tag),
    createTextNode: (text: string) => ({ nodeType: 3 as const, textContent: String(text), parentNode: null }),
    createDocumentFragment: () => { const f = new MiniNode('FRAGMENT'); (f as unknown as { isFrag: boolean }).isFrag = true; return f },
    getElementById: (id: string) => body.querySelector(`#${id}`),
    querySelector: (sel: string) => body.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
  }
  const win = {
    document: doc,
    addEventListener: (type: string, fn: (evt: unknown) => void) => { const arr = winListeners.get(type) ?? []; arr.push(fn); winListeners.set(type, arr) },
    removeEventListener: (type: string, fn: (evt: unknown) => void) => { winListeners.set(type, (winListeners.get(type) ?? []).filter((f) => f !== fn)) },
    dispatchEvent: (evt: { type: string; detail?: Record<string, unknown>; key?: string }) => {
      dispatched.push({ type: evt.type, detail: evt.detail })
      for (const fn of [...(winListeners.get(evt.type) ?? [])]) fn(evt)
      return true
    },
  }
  return { doc, win, body, ribbonRight, dispatched }
}

describe('1-Click Deliverable Version Diff & Numeric-Change Highlight View', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => { while (cleanups.length > 0) await cleanups.pop()!() })

  async function bootRuntime() {
    const prevPoolMax = process.env.PG_POOL_MAX
    process.env.PG_POOL_MAX = '1'
    cleanups.push(async () => { if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX; else process.env.PG_POOL_MAX = prevPoolMax })
    const db = await createIsolatedDb(); cleanups.push(() => db.close())
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-vdiff-store-')); cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
    const runtime = await startContainerRuntime({
      HOST: '127.0.0.1', PORT: '0', DATABASE_URL: db.databaseUrl, STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'brg_vdiff_secret', ADMIN_TOKEN: 'adm_vdiff_secret', AUTH_MODE: 'dev_header',
      CONTAINER_RECIPE: 'bid-delivery-v1', SSE_POLL_INTERVAL_MS: '60000', TRASH_REAPER_INTERVAL_MS: '0',
    })
    cleanups.push(() => runtime.close())
    return { base: runtime.baseUrl, bridgeToken: 'brg_vdiff_secret', store: runtime.store }
  }

  it('1. Backend API computes in-place version diff, numeric/amount deltas, first_version, binary, docx, and enforces tenant isolation', { timeout: 30_000 }, async () => {
    const { base, bridgeToken, store } = await bootRuntime()
    const custHdr = { 'X-Subject': 'cust_vdiff_owner' }
    const otherHdr = { 'X-Subject': 'cust_vdiff_stranger' }
    const bridge = new AgentBridgeClient({ baseUrl: base, token: bridgeToken, agentId: 'test-vdiff-agent' })

    const createRes = await fetch(`${base}/api/container/v1/projects`, {
      method: 'POST', headers: { ...custHdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '版本对比专项', workflowMode: 'direct' }),
    })
    expect(createRes.status).toBe(201)
    const { project } = (await createRes.json()) as { project: { id: string } }

    const publishFile = async (relPath: string, mimeType: string, version: string, data: Buffer, area: 'deliverables' | 'working' = 'deliverables') => {
      const res = await bridge.uploadFile(project.id, { area, path: relPath, filename: relPath.split('/').pop()!, mimeType, version, data })
      return res.file.id
    }

    const v1Text = ['# 智慧园区投标方案', '## 一、商务报价', '合同总价：128.50 万元', '毛利率：18.5%', '| 项目 | 金额 |', '| 实施服务费 | ¥1,250,000.00 |', '## 二、交付周期', '项目实施周期为 90 天。'].join('\n')
    const v2Text = ['# 智慧园区投标方案', '## 一、商务报价', '合同总价：135.80 万元', '毛利率：22.0%', '| 项目 | 金额 |', '| 实施服务费 | ¥1,180,000.00 |', '## 二、交付周期', '项目实施周期为 60 天。'].join('\n')
    const v3Text = v2Text.replace('135.80 万元', '142.00 万元').replace('60 天', '45 天')

    const fileId = await publishFile('投标方案.md', 'text/markdown; charset=utf-8', 'v1.0', Buffer.from(v1Text, 'utf8'))
    const firstJson = (await (await fetch(`${base}/api/container/v1/projects/${project.id}/files/${fileId}/versions/diff`, { headers: custHdr })).json()) as { status: string; fromVersion: unknown; versions: unknown[] }
    expect(firstJson.status).toBe('first_version')
    expect(firstJson.fromVersion).toBeNull()
    expect(firstJson.versions).toHaveLength(1)

    await publishFile('投标方案.md', 'text/markdown; charset=utf-8', 'v1.1', Buffer.from(v2Text, 'utf8'))
    await publishFile('投标方案.md', 'text/markdown; charset=utf-8', 'v1.2', Buffer.from(v3Text, 'utf8'))

    const defJson = (await (await fetch(`${base}/api/container/v1/projects/${project.id}/files/${fileId}/versions/diff`, { headers: custHdr })).json()) as {
      status: string; fromVersion: { id: string; versionLabel: string }; toVersion: { id: string; versionLabel: string }
      versions: Array<{ id: string; versionLabel: string }>; stats: { numericChanges: number; changedSections: number }
      numericChanges: Array<{ beforeRaw: string; afterRaw: string; direction: string }>
    }
    expect(defJson.status).toBe('ready')
    expect(defJson.fromVersion.versionLabel).toBe('v1.1')
    expect(defJson.toVersion.versionLabel).toBe('v1.2')
    expect(defJson.versions).toHaveLength(3)
    expect(defJson.stats.numericChanges).toBe(2)
    expect(defJson.numericChanges.map((n) => [n.beforeRaw, n.afterRaw, n.direction])).toEqual([
      ['135.80 万元', '142.00 万元', 'up'], ['60 天', '45 天', 'down'],
    ])

    const v1Rec = defJson.versions.find((v) => v.versionLabel === 'v1.0')!
    const fullSpan = (await (await fetch(`${base}/api/container/v1/projects/${project.id}/files/${fileId}/versions/diff?from=${encodeURIComponent(v1Rec.id)}&to=current`, { headers: custHdr })).json()) as { stats: { numericChanges: number; changedSections: number } }
    expect(fullSpan.stats.numericChanges).toBe(4)
    expect(fullSpan.stats.changedSections).toBe(2)

    const sameJson = (await (await fetch(`${base}/api/container/v1/projects/${project.id}/files/${fileId}/versions/diff?from=current&to=current`, { headers: custHdr })).json()) as { status: string }
    expect(sameJson.status).toBe('unchanged')

    const docxV1 = await markdownToDocxBuffer({ markdown: '# 报价单\n\n合同总价：280 万元\n', title: '报价单', version: 'v1.0' })
    const docxV2 = await markdownToDocxBuffer({ markdown: '# 报价单\n\n合同总价：315 万元\n', title: '报价单', version: 'v1.1' })
    expect(extractTextFromDocxBuffer(docxV1)).toContain('280 万元')
    // Verify <w:tab/> -> space and <w:br/> -> newline line split in OOXML extractor
    const xmlBytes = Buffer.from(`<w:document><w:body><w:p><w:r><w:t>总价</w:t><w:tab/><w:t>128万元</w:t></w:r></w:p><w:p><w:r><w:t>A</w:t><w:br/><w:t>B</w:t></w:r></w:p></w:body></w:document>`, 'utf8')
    const nameBytes = Buffer.from('word/document.xml', 'utf8')
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt32LE(xmlBytes.length, 18); lh.writeUInt32LE(xmlBytes.length, 22); lh.writeUInt16LE(nameBytes.length, 26)
    const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt32LE(xmlBytes.length, 20); cd.writeUInt32LE(xmlBytes.length, 24); cd.writeUInt16LE(nameBytes.length, 28)
    const cdOff = lh.length + nameBytes.length + xmlBytes.length
    const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10); eocd.writeUInt32LE(cd.length + nameBytes.length, 12); eocd.writeUInt32LE(cdOff, 16)
    const syntheticDocx = Buffer.concat([lh, nameBytes, xmlBytes, cd, nameBytes, eocd])
    expect(extractTextFromDocxBuffer(syntheticDocx)).toBe('总价 128万元\nA\nB')
    const docxId = await publishFile('报价单.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'v1.0', docxV1)
    await publishFile('报价单.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'v1.1', docxV2)
    const docxJson = (await (await fetch(`${base}/api/container/v1/projects/${project.id}/files/${docxId}/versions/diff`, { headers: custHdr })).json()) as { status: string; format: string; numericChanges: Array<{ beforeRaw: string; afterRaw: string; delta: number; deltaPct: number }> }
    expect(docxJson.status).toBe('ready')
    expect(docxJson.format).toBe('docx')
    expect(docxJson.numericChanges[0]).toMatchObject({ beforeRaw: '280 万元', afterRaw: '315 万元', delta: 35, deltaPct: 12.5 })

    const pngId = await publishFile('架构图.png', 'image/png', 'v1.0', Buffer.from([137, 80, 78, 71, 1]))
    await publishFile('架构图.png', 'image/png', 'v1.1', Buffer.from([137, 80, 78, 71, 2]))
    const pngJson = (await (await fetch(`${base}/api/container/v1/projects/${project.id}/files/${pngId}/versions/diff`, { headers: custHdr })).json()) as { status: string }
    expect(pngJson.status).toBe('binary_unsupported')

    // Security: hidden working area under manual_release -> 404, cross-tenant user blocked, unknown versionId -> 404
    const mrRes = await fetch(`${base}/api/container/v1/projects`, {
      method: 'POST', headers: { ...custHdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '托管隐藏工作区', deliveryReleaseMode: 'manual_release' }),
    })
    const { project: mrProj } = (await mrRes.json()) as { project: { id: string } }
    await store.pool.query("UPDATE projects SET delivery_release_mode = 'manual_release' WHERE id = $1", [mrProj.id])
    const workUp = await bridge.uploadFile(mrProj.id, { area: 'working', path: 'scratch.md', filename: 'scratch.md', mimeType: 'text/markdown', version: 'v1.0', data: Buffer.from('# internal', 'utf8') })
    const workRes = await fetch(`${base}/api/container/v1/projects/${mrProj.id}/files/${workUp.file.id}/versions/diff`, { headers: custHdr })
    expect(workRes.status).toBe(404)
    // Security: cross-tenant user blocked + unknown versionId -> 404
    const strangerRes = await fetch(`${base}/api/container/v1/projects/${project.id}/files/${fileId}/versions/diff`, { headers: otherHdr })
    expect([403, 404]).toContain(strangerRes.status)
    const badVerRes = await fetch(`${base}/api/container/v1/projects/${project.id}/files/${fileId}/versions/diff?from=sfv_missing`, { headers: custHdr })
    expect(badVerRes.status).toBe(404)
  })

  it('2. Pure client & server diff engines highlight quantitative numbers accurately without list/date noise', () => {
    const tokens = tokenizeNumericHighlights('1. 合同总价 ¥1,250,000.00，周期 60 天，版本 v1.14，日期 2026-05-15')
    const nums = tokens.filter((t: { type: string }) => t.type === 'num').map((t: { value: string }) => t.value.trim())
    expect(nums).toEqual(['¥1,250,000.00', '60 天'])

    const segs = buildInlineWordDiffSegments('总价 128.50 万元', '总价 135.80 万元')
    expect(segs.some((s: { type: string; text: string }) => s.type === 'del' && s.text.includes('128.50'))).toBe(true)
    expect(segs.some((s: { type: string; text: string }) => s.type === 'add' && s.text.includes('135.80'))).toBe(true)

    expect(formatNumericDelta({ delta: 7.3, deltaPct: 5.7, unit: '万元' })).toBe('+7.3 万元 (+5.7%)')
    expect(formatNumericDelta({ delta: -30, deltaPct: -33.3, unit: '天' })).toBe('−30 天 (-33.3%)')

    const diff = computeDeliverableLineDiff('# 报价\n总价 100 万元\n备注 A\n备注 B\n备注 C\n备注 D\n备注 E', '# 报价\n总价 120 万元\n备注 A\n备注 B\n备注 C\n备注 D\n备注 E')
    const focused = buildFocusedDiffRows(diff.lines, { mode: 'changes', contextLines: 1 })
    expect(focused.some((r: { kind: string }) => r.kind === 'collapsed')).toBe(true)
    expect(focused.some((r: { kind: string; hasNumericChange?: boolean }) => r.kind === 'pair' && r.hasNumericChange)).toBe(true)
  })

  it('3. Studio Canvas Ribbon 1-click pill, Diff Drawer interactions, XSS safety, rollback & doc-canvas numeric strip', async () => {
    const env = createMiniDom()
    const mockState = {
      activeSpace: 'repo',
      previewProject: { id: 'prj_ui_1', title: '测试项目', primaryDocFileId: 'f_bid' },
      previewFiles: [
        { id: 'f_readme', filename: 'README.md', area: 'deliverables', versionNum: 1 },
        { id: 'f_bid', filename: '<img src=x onerror=alert(1)>方案.md', area: 'deliverables', version: 'v1.14', versionNum: 15, versionCount: 15 },
      ],
      activePreviewFile: { id: 'f_bid', filename: '<img src=x onerror=alert(1)>方案.md', space: 'repo' },
    }
    const resolved = resolveActiveDeliverableForDiff({ state: mockState })
    expect(resolved?.hasHistory).toBe(true)
    expect(resolved?.versionLabel).toBe('v1.14')

    const fetchDiff = vi.fn(async (_pid: string, _fid: string, opts?: { from?: string }) => ({
      status: 'ready', projectId: 'prj_ui_1', fileId: 'f_bid',
      filename: '<img src=x onerror=alert(1)>方案.md', path: '方案.md', mimeType: 'text/markdown', format: 'text',
      fromVersion: { id: opts?.from === 'sfv_1' ? 'sfv_1' : 'sfv_14', versionNum: opts?.from === 'sfv_1' ? 1 : 14, versionLabel: opts?.from === 'sfv_1' ? 'v1.0' : 'v1.13', isCurrent: false, createdAt: new Date().toISOString() },
      toVersion: { id: 'current', versionNum: 15, versionLabel: 'v1.14', isCurrent: true, createdAt: new Date().toISOString() },
      versions: [
        { id: 'current', versionNum: 15, versionLabel: 'v1.14', isCurrent: true, createdAt: new Date().toISOString() },
        { id: 'sfv_14', versionNum: 14, versionLabel: 'v1.13', isCurrent: false, createdAt: new Date().toISOString() },
        { id: 'sfv_1', versionNum: 1, versionLabel: 'v1.0', isCurrent: false, createdAt: new Date().toISOString() },
      ],
      stats: { added: 1, removed: 1, changedSections: 1, numericChanges: 1 },
      sections: [{ title: '一、商务报价', added: 1, removed: 1, numericChanges: 1, firstLineIndex: 1 }],
      numericChanges: [{ id: 'num_1', section: '一、商务报价', contextLabel: '合同总价', beforeRaw: '128.50 万元', afterRaw: '135.80 万元', unit: '万元', kind: 'amount', beforeValue: 128.5, afterValue: 135.8, delta: 7.3, deltaPct: 5.7, direction: 'up', diffLineIndex: 2 }],
      lines: [
        { type: 'context', text: '# 一、商务报价', oldLine: 1, newLine: 1, section: '一、商务报价' },
        { type: 'del', text: '<script>alert(1)</script> 合同总价：128.50 万元', oldLine: 2, section: '一、商务报价', hasNumericChange: true },
        { type: 'add', text: '<script>alert(1)</script> 合同总价：135.80 万元', newLine: 2, section: '一、商务报价', hasNumericChange: true },
      ],
    }))
    const rollbackVersion = vi.fn(async () => ({ file: { id: 'f_bid', versionNum: 16 }, newVersionNum: 16 }))
    const ctrl = createDeliverableDiffController({ doc: env.doc, win: env.win, stateRef: mockState, fetchDiff, rollbackVersion, onShowToast: vi.fn(), exposeGlobal: false }).mount()

    const pill = env.ribbonRight.querySelector('#v5-btn-deliverable-diff-entry')!
    expect(pill.textContent).toContain('对比上一版 · v1.14')
    pill.click()
    await vi.waitFor(() => expect(env.body.querySelector('[data-testid="diff-numeric-panel"]')).toBeTruthy())
    expect(env.body.querySelectorAll('script')).toHaveLength(0)
    expect(env.body.querySelectorAll('img')).toHaveLength(0)

    env.body.querySelector('[data-testid="diff-num-card-num_1"]')!.click()
    const targetRow = env.body.querySelector('[data-diff-line-idx="2"]')!
    expect(targetRow.scrolled).toBe(true)
    expect(targetRow.classList.contains('is-pulse')).toBe(true)

    env.body.querySelector('[data-testid="diff-compare-first-btn"]')!.click()
    await vi.waitFor(() => expect(fetchDiff).toHaveBeenCalledWith('prj_ui_1', 'f_bid', { from: 'sfv_1', to: 'current' }, expect.any(Object)))

    env.body.querySelector('[data-testid="diff-arm-rollback-btn"]')!.click()
    env.body.querySelector('[data-testid="diff-confirm-rollback-btn"]')!.click()
    await vi.waitFor(() => expect(rollbackVersion).toHaveBeenCalledWith('prj_ui_1', 'f_bid', 'sfv_1'))
    expect(env.dispatched.some((e) => e.type === 'xuzhang:v5-file-replaced')).toBe(true)

    env.win.dispatchEvent({ type: 'keydown', key: 'Escape' })
    expect(ctrl.isOpen()).toBe(false)
    ctrl.destroy()

    // Regression (#1223): mount BEFORE #v5-shell-subbar-host exists, append later, wipe ribbon children -> MutationObserver re-injects pill
    const lateEnv = createMiniDom()
    const origSubbar = lateEnv.doc.getElementById('v5-shell-subbar-host')!
    origSubbar.remove()
    const observerRef: { cb: (() => void) | null } = { cb: null }
    const prevMO = (globalThis as { MutationObserver?: unknown }).MutationObserver
    ;(globalThis as { MutationObserver?: unknown }).MutationObserver = class {
      constructor(cb: () => void) { observerRef.cb = cb }
      observe() {}
      disconnect() { observerRef.cb = null }
    }
    try {
      const lateMountCtrl = createDeliverableDiffController({ doc: lateEnv.doc, win: lateEnv.win, stateRef: mockState, fetchDiff, rollbackVersion, exposeGlobal: false }).mount()
      expect(lateEnv.doc.querySelector('#v5-btn-deliverable-diff-entry')).toBeNull()
      lateEnv.body.appendChild(origSubbar)
      lateEnv.win.dispatchEvent({ type: 'xuzhang:v5-state-sync', detail: { kind: 'hydrated' } })
      expect(lateEnv.ribbonRight.querySelector('#v5-btn-deliverable-diff-entry')).toBeTruthy()
      // Simulate dual-space-rail re-render wiping ribbon children
      lateEnv.ribbonRight.replaceChildren()
      expect(lateEnv.ribbonRight.querySelector('#v5-btn-deliverable-diff-entry')).toBeNull()
      observerRef.cb?.()
      expect(lateEnv.ribbonRight.querySelector('#v5-btn-deliverable-diff-entry')).toBeTruthy()
      lateMountCtrl.destroy()
    } finally {
      ;(globalThis as { MutationObserver?: unknown }).MutationObserver = prevMO
    }

    const prevDoc = (globalThis as { document?: unknown }).document
    ;(globalThis as { document?: unknown }).document = env.doc
    try {
      const surface = renderVersionDiffSurface({
        olderText: '# 报价\n合同总价：128.50 万元\n', newerText: '# 报价\n合同总价：135.80 万元\n',
        olderLabel: 'v1.0', newerLabel: 'v1.1', diffLines, diffWords, onExitDiff: () => {},
      })
      expect(surface.querySelector('[data-testid="doc-diff-numeric-strip"]')?.textContent).toContain('135.80 万元')
    } finally {
      ;(globalThis as { document?: unknown }).document = prevDoc
    }
  })

  it('4. Craft & modularity invariants: all new/modified files < 450L, 0 .innerHTML, 0 backdrop-filter, 0 custom scrollbars', async () => {
    const jsTsFiles = [
      'server/domains/spaces/file-version-diff-engine.ts', 'server/domains/spaces/file-version-diff.ts',
      'server/routes/tree-crud.ts', 'web/modules/api-tree-crud.js',
      'web/modules/workspace-canvas/deliverable-diff-engine.js', 'web/modules/workspace-canvas/deliverable-diff-renderers.js',
      'web/modules/workspace-canvas/deliverable-diff-drawer.js', 'web/modules/workspace-canvas/deliverable-diff-controller.js',
      'web/modules/workspace-canvas/canvas-controller.js', 'web/modules/workspace-canvas/canvas-header-shell.js',
      'web/features/v5-shell/tree-context-modals.js', 'web/modules/viewers/doc-canvas/version-diff.js',
    ]
    for (const rel of jsTsFiles) {
      const src = await readFile(path.join(RUNTIME_DIR, rel), 'utf8')
      expect(src.split('\n').length, `${rel} >= 450L`).toBeLessThan(450)
      if (!rel.endsWith('tree-context-modals.js') && !rel.endsWith('canvas-controller.js') && !rel.endsWith('canvas-header-shell.js')) {
        expect(src, `${rel} must not use .innerHTML`).not.toMatch(/\.innerHTML\s*=|insertAdjacentHTML|outerHTML\s*=/)
      }
    }
    for (const rel of ['web/styles/features/v5-canvas/deliverable-diff.css', 'web/styles/viewers/doc-canvas/redline-diff.css']) {
      const src = await readFile(path.join(RUNTIME_DIR, rel), 'utf8')
      expect(src.split('\n').length, `${rel} >= 450L`).toBeLessThan(450)
      expect(src.toLowerCase(), `${rel} must not use backdrop-filter`).not.toContain('backdrop-filter')
      expect(src, `${rel} must not define custom scrollbars`).not.toMatch(/::-webkit-scrollbar|scrollbar-width\s*:\s*thin|scrollbar-color\s*:/)
    }
  })
})
