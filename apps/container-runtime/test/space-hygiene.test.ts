import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentBridgeClient } from '@agentrouter-top/agent-bridge'

import { startContainerRuntime } from '../server/index.ts'
// @ts-expect-error Untyped browser ESM module
import { createSpaceHygieneController } from '../web/features/v5-shell/space-hygiene-controller.js'
// @ts-expect-error Untyped browser ESM module
import { createRailHoverTooltipController } from '../web/features/v5-shell/rail-tooltip.js'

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
  title = ''
  type = ''
  disabled = false
  checked = false
  dataset: Record<string, string> = {}
  attrs = new Map<string, string>()
  childNodes: MiniChild[] = []
  parentNode: MiniNode | null = null
  listeners = new Map<string, Array<(evt: unknown) => void>>()

  constructor(tag: string) { this.tagName = tag.toUpperCase() }
  get firstChild(): MiniChild | null { return this.childNodes[0] ?? null }
  get classList() {
    const getSet = () => new Set(this.className.split(/\s+/).filter(Boolean))
    const apply = (s: Set<string>) => { this.className = [...s].join(' ') }
    return {
      add: (...cls: string[]) => { const s = getSet(); cls.forEach((c) => s.add(c)); apply(s) },
      remove: (...cls: string[]) => { const s = getSet(); cls.forEach((c) => s.delete(c)); apply(s) },
      contains: (c: string) => getSet().has(c),
      toggle: (c: string, force?: boolean) => { const s = getSet(); const n = force !== undefined ? force : !s.has(c); if (n) s.add(c); else s.delete(c); apply(s); return n },
    }
  }
  get textContent(): string { return this.childNodes.map((c) => (c.nodeType === 3 ? c.textContent : (c as MiniNode).textContent)).join('') }
  set textContent(v: string) { this.childNodes = [{ nodeType: 3, textContent: String(v ?? ''), parentNode: this }] }
  setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); if (k === 'id') this.id = String(v); if (k === 'class') this.className = String(v) }
  getAttribute(k: string) { return this.attrs.get(k) ?? null }
  appendChild<T extends MiniChild>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this; this.childNodes.push(child); return child
  }
  insertBefore(node: MiniNode, ref: MiniChild | null) {
    if (!ref) return this.appendChild(node)
    if (node.parentNode) node.parentNode.removeChild(node)
    const idx = this.childNodes.indexOf(ref)
    if (idx < 0) return this.appendChild(node)
    node.parentNode = this; this.childNodes.splice(idx, 0, node); return node
  }
  removeChild(child: MiniChild) { const i = this.childNodes.indexOf(child); if (i >= 0) this.childNodes.splice(i, 1); child.parentNode = null; return child }
  replaceChildren(...items: MiniChild[]) { for (const c of this.childNodes) c.parentNode = null; this.childNodes = []; for (const it of items) this.appendChild(it) }
  remove() { this.parentNode?.removeChild(this) }
  addEventListener(type: string, fn: (evt: unknown) => void) { const arr = this.listeners.get(type) ?? []; arr.push(fn); this.listeners.set(type, arr) }
  removeEventListener(type: string, fn: (evt: unknown) => void) { this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn)) }
  click() { for (const fn of [...(this.listeners.get('click') ?? [])]) fn({ target: this, currentTarget: this, preventDefault: () => {}, stopPropagation: () => {} }) }
  emitChange() { for (const fn of [...(this.listeners.get('change') ?? [])]) fn({ target: this, currentTarget: this }) }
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

function createRailMiniDom() {
  const body = new MiniNode('BODY')
  const railHost = new MiniNode('DIV'); railHost.id = 'v5-shell-rail-host'
  const footer = new MiniNode('DIV'); footer.id = 'v5-rail-footer'
  const trashBtn = new MiniNode('BUTTON'); trashBtn.id = 'v5-rail-trash-trigger'
  footer.appendChild(trashBtn); railHost.appendChild(footer); body.appendChild(railHost)
  const winListeners = new Map<string, Array<(evt: unknown) => void>>()
  const doc = {
    body,
    createElement: (tag: string) => new MiniNode(tag),
    createElementNS: (_ns: string, tag: string) => new MiniNode(tag),
    createTextNode: (text: string) => ({ nodeType: 3 as const, textContent: String(text), parentNode: null }),
    getElementById: (id: string) => body.querySelector(`#${id}`),
    querySelector: (sel: string) => body.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
  }
  const win = {
    document: doc,
    addEventListener: (type: string, fn: (evt: unknown) => void) => { const a = winListeners.get(type) ?? []; a.push(fn); winListeners.set(type, a) },
    removeEventListener: (type: string, fn: (evt: unknown) => void) => { winListeners.set(type, (winListeners.get(type) ?? []).filter((f) => f !== fn)) },
    dispatchEvent: (evt: { type: string; detail?: Record<string, unknown>; key?: string }) => {
      for (const fn of [...(winListeners.get(evt.type) ?? [])]) fn(evt)
      return true
    },
  }
  return { doc, win, body, railHost, footer, trashBtn }
}

describe('Calm 1-Click Space Hygiene Drawer (Duplicates & Superseded Versions)', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => { while (cleanups.length > 0) await cleanups.pop()!() })

  async function bootRuntime() {
    const prevPoolMax = process.env.PG_POOL_MAX
    process.env.PG_POOL_MAX = '1'
    cleanups.push(async () => { if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX; else process.env.PG_POOL_MAX = prevPoolMax })
    const db = await createIsolatedDb(); cleanups.push(() => db.close())
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-hygiene-store-')); cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
    const runtime = await startContainerRuntime({
      HOST: '127.0.0.1', PORT: '0', DATABASE_URL: db.databaseUrl, STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'brg_hygiene_secret', ADMIN_TOKEN: 'adm_hygiene_secret', AUTH_MODE: 'dev_header',
      CONTAINER_RECIPE: 'bid-delivery-v1', SSE_POLL_INTERVAL_MS: '60000', TRASH_REAPER_INTERVAL_MS: '0',
    })
    cleanups.push(() => runtime.close())
    return { base: runtime.baseUrl, bridgeToken: 'brg_hygiene_secret', store: runtime.store }
  }

  it('1. GET /space/hygiene detects exact duplicates & superseded version clusters, protects canonical copies, enforces auth & hidden-working isolation, and integrates with reversible Trash & Archive', { timeout: 30_000 }, async () => {
    const { base, bridgeToken, store } = await bootRuntime()
    const custHdr = { 'X-Subject': 'cust_hygiene_1' }
    const otherHdr = { 'X-Subject': 'cust_hygiene_other' }
    const bridge = new AgentBridgeClient({ baseUrl: base, token: bridgeToken, agentId: 'test-hygiene-agent' })

    const createRes = await fetch(`${base}/api/container/v1/projects`, {
      method: 'POST', headers: { ...custHdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '大项目空间整理测试', workflowMode: 'direct' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }

    // Clean project -> actionableCount === 0
    const emptyJson = (await (await fetch(`${base}/api/container/v1/projects/${project.id}/space/hygiene`, { headers: custHdr })).json()) as { summary: { actionableCount: number } }
    expect(emptyJson.summary.actionableCount).toBe(0)

    // Upload exact duplicate pair (clean path vs copy path)
    const dupBuf = Buffer.from('# 招标需求规范书\n重复内容测试数据'.repeat(8), 'utf8')
    const fOrig = await bridge.uploadFile(project.id, { area: 'inputs', path: '招标需求.md', filename: '招标需求.md', mimeType: 'text/markdown', data: dupBuf })
    const fCopy = await bridge.uploadFile(project.id, { area: 'inputs', path: '备份/招标需求 (1).md', filename: '招标需求 (1).md', mimeType: 'text/markdown', data: dupBuf })

    // Upload superseded version cluster (v1 vs v2)
    const fV1 = await bridge.uploadFile(project.id, { area: 'inputs', path: '报价测算_v1.md', filename: '报价测算_v1.md', mimeType: 'text/markdown', data: Buffer.from('总价 100 万元', 'utf8') })
    await new Promise((r) => setTimeout(r, 20))
    const fV2 = await bridge.uploadFile(project.id, { area: 'inputs', path: '报价测算_v2.md', filename: '报价测算_v2.md', mimeType: 'text/markdown', data: Buffer.from('总价 120 万元', 'utf8') })

    const hygRes = await fetch(`${base}/api/container/v1/projects/${project.id}/space/hygiene`, { headers: custHdr })
    expect(hygRes.status).toBe(200)
    const hyg = (await hygRes.json()) as {
      summary: { duplicateGroupCount: number; versionClusterCount: number; actionableCount: number; reclaimableBytes: number }
      duplicateGroups: Array<{ canonicalFileId: string; members: Array<{ fileId: string; isCanonical: boolean }> }>
      versionClusters: Array<{ canonicalFileId: string; members: Array<{ fileId: string; isCanonical: boolean }> }>
    }

    expect(hyg.summary.duplicateGroupCount).toBe(1)
    expect(hyg.summary.versionClusterCount).toBe(1)
    expect(hyg.summary.actionableCount).toBe(2)
    expect(hyg.summary.reclaimableBytes).toBeGreaterThan(0)

    // Canonical protection: clean original & newest v2 are locked!
    expect(hyg.duplicateGroups[0]!.canonicalFileId).toBe(fOrig.file.id)
    expect(hyg.duplicateGroups[0]!.members.find((m) => m.fileId === fCopy.file.id)?.isCanonical).toBe(false)
    expect(hyg.versionClusters[0]!.canonicalFileId).toBe(fV2.file.id)
    expect(hyg.versionClusters[0]!.members.find((m) => m.fileId === fV1.file.id)?.isCanonical).toBe(false)

    // Reversible trash of redundant copy drops duplicateGroupCount to 0!
    const trashRes = await fetch(`${base}/api/container/v1/projects/${project.id}/trash`, {
      method: 'POST', headers: { ...custHdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [{ kind: 'file', fileId: fCopy.file.id }] }),
    })
    expect(trashRes.status).toBe(200)
    const afterTrash = (await (await fetch(`${base}/api/container/v1/projects/${project.id}/space/hygiene`, { headers: custHdr })).json()) as { summary: { duplicateGroupCount: number; actionableCount: number } }
    expect(afterTrash.summary.duplicateGroupCount).toBe(0)
    expect(afterTrash.summary.actionableCount).toBe(1)

    // Reversible archive of superseded v1 into archived/
    const moveRes = await fetch(`${base}/api/container/v1/projects/${project.id}/nodes/move`, {
      method: 'POST', headers: { ...custHdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [{ kind: 'file', fileId: fV1.file.id }], targetBucket: 'input', targetFolderPath: 'archived', collisionStrategy: 'copy' }),
    })
    expect(moveRes.status).toBe(200)

    // Security: cross-tenant rejected & manual_release hides working duplicates
    const strangerRes = await fetch(`${base}/api/container/v1/projects/${project.id}/space/hygiene`, { headers: otherHdr })
    expect([403, 404]).toContain(strangerRes.status)

    const mrRes = await fetch(`${base}/api/container/v1/projects`, {
      method: 'POST', headers: { ...custHdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '托管工作区隐藏测试' }),
    })
    const { project: mrProj } = (await mrRes.json()) as { project: { id: string } }
    await store.pool.query("UPDATE projects SET delivery_release_mode = 'manual_release' WHERE id = $1", [mrProj.id])
    await bridge.uploadFile(mrProj.id, { area: 'working', path: 'draft_a.md', filename: 'draft_a.md', mimeType: 'text/markdown', data: dupBuf })
    await bridge.uploadFile(mrProj.id, { area: 'working', path: 'draft_b.md', filename: 'draft_b.md', mimeType: 'text/markdown', data: dupBuf })
    const mrHyg = (await (await fetch(`${base}/api/container/v1/projects/${mrProj.id}/space/hygiene`, { headers: custHdr })).json()) as { summary: { actionableCount: number } }
    expect(mrHyg.summary.actionableCount).toBe(0)
  })

  it('2. Rail pill stays hidden when clean (actionableCount=0), appears when clutter exists, locks canonical copy, and executes reversible Trash & Archive with XSS safety', async () => {
    const env = createRailMiniDom()
    const mockState = { activeSpace: 'repo', previewProject: { id: 'prj_h1' }, previewFiles: [{ id: 'f1', updatedAt: '2026-12-29T01:00:00Z' }] }

    // A. Clean project -> pill NOT rendered
    const fetchClean = vi.fn(async () => ({
      projectId: 'prj_h1', filesSignature: '0'.repeat(24),
      summary: { totalFiles: 1, totalBytes: 100, duplicateGroupCount: 0, duplicateRedundantCount: 0, duplicateReclaimableBytes: 0, versionClusterCount: 0, supersededFileCount: 0, supersededReclaimableBytes: 0, actionableCount: 0, reclaimableBytes: 0, flaggedCount: 0, flaggedBytes: 0 },
      duplicateGroups: [], versionClusters: [], flaggedItems: [],
    }))
    const cleanCtrl = createSpaceHygieneController({ railHostEl: env.railHost, doc: env.doc, win: env.win, stateRef: mockState, fetchHygiene: fetchClean, exposeGlobal: false }).mount()
    await cleanCtrl.probeActiveProject({ force: true })
    expect(env.footer.querySelector('#v5-rail-hygiene-trigger')).toBeNull()
    cleanCtrl.destroy()

    // B. Project with clutter + XSS filename -> pill shown, canonical locked (no checkbox), candidate trash/archive works
    const fetchClutter = vi.fn(async () => ({
      projectId: 'prj_h1', filesSignature: 'a'.repeat(24),
      summary: { totalFiles: 4, totalBytes: 4096, duplicateGroupCount: 1, duplicateRedundantCount: 1, duplicateReclaimableBytes: 1024, versionClusterCount: 1, supersededFileCount: 1, supersededReclaimableBytes: 1024, actionableCount: 2, reclaimableBytes: 2048, flaggedCount: 0, flaggedBytes: 0 },
      duplicateGroups: [{
        id: 'dup_abc', sha256Prefix: 'abcdef123456', bytes: 1024, count: 2, redundantCount: 1, reclaimableBytes: 1024, truncatedFilesCount: 0, canonicalFileId: 'f_keep',
        members: [
          { fileId: 'f_keep', filename: '正本.md', path: '正本.md', bucket: 'output', bytes: 1024, createdAt: '', updatedAt: '', inArchived: false, isCanonical: true, protectReason: '保留正本（已自动保护）', suggestedAction: 'keep' },
          { fileId: 'f_dup', filename: '<img src=x onerror=alert(1)>副本.md', path: '备份/副本.md', bucket: 'input', bytes: 1024, createdAt: '', updatedAt: '', inArchived: false, isCanonical: false, protectReason: null, suggestedAction: 'trash' },
        ],
      }],
      versionClusters: [{
        id: 'ver_1', stem: '报价', extension: '.md', fileCount: 2, supersededCount: 1, reclaimableBytes: 1024, truncatedFilesCount: 0, canonicalFileId: 'f_v2',
        members: [
          { fileId: 'f_v2', filename: '报价_v2.md', path: '报价_v2.md', bucket: 'output', bytes: 1024, createdAt: '', updatedAt: '', inArchived: false, isCanonical: true, protectReason: '最新版本（已自动保护）', suggestedAction: 'keep' },
          { fileId: 'f_v1', filename: '报价_v1.md', path: '报价_v1.md', bucket: 'output', bytes: 1024, createdAt: '', updatedAt: '', inArchived: false, isCanonical: false, protectReason: null, suggestedAction: 'archive' },
        ],
      }],
      flaggedItems: [],
    }))
    const onTrashFiles = vi.fn(async () => ({ trashedCount: 1 }))
    const onArchiveFiles = vi.fn(async () => ({ movedFiles: 1, undoSnapshots: [] }))
    const refreshProjectFiles = vi.fn(async () => ({ files: mockState.previewFiles, trashCount: 1 }))

    const ctrl = createSpaceHygieneController({
      railHostEl: env.railHost, doc: env.doc, win: env.win, stateRef: mockState,
      fetchHygiene: fetchClutter, onTrashFiles, onArchiveFiles, refreshProjectFiles, onShowToast: vi.fn(), exposeGlobal: false,
    }).mount()
    await ctrl.probeActiveProject({ force: true })

    const trigger = env.footer.querySelector('#v5-rail-hygiene-trigger')!
    expect(trigger).toBeTruthy()
    expect(trigger.textContent).toContain('2')

    trigger.click()
    await vi.waitFor(() => expect(env.body.querySelector('[data-testid="hygiene-canonical-f_keep"]')).toBeTruthy())
    expect(env.body.querySelectorAll('img')).toHaveLength(0)
    // Canonical copy has NO checkbox (cannot be selected/deleted!)
    expect(env.body.querySelector('[data-testid="hygiene-check-f_keep"]')).toBeNull()

    // Select redundant duplicate & move to 7-day Trash
    const dupCheck = env.body.querySelector('[data-testid="hygiene-check-f_dup"]')!
    dupCheck.emitChange()
    env.body.querySelector('[data-testid="hygiene-trash-btn"]')!.click()
    await vi.waitFor(() => expect(onTrashFiles).toHaveBeenCalledWith('prj_h1', ['f_dup']))

    // Wait for post-trash reload cycle to finish before switching tabs
    await vi.waitFor(() => expect(refreshProjectFiles).toHaveBeenCalledWith('prj_h1'))
    await vi.waitFor(() => expect(env.body.querySelector('[data-testid="hygiene-trash-btn"]')?.textContent).toBe('移入回收站'))

    // Switch to Superseded Versions tab, select v1 & archive to archived/
    env.body.querySelector('[data-testid="hygiene-tab-versions"]')!.click()
    env.body.querySelector('[data-testid="hygiene-check-f_v1"]')!.emitChange()
    env.body.querySelector('[data-testid="hygiene-archive-btn"]')!.click()
    await vi.waitFor(() => expect(onArchiveFiles).toHaveBeenCalledWith('prj_h1', [expect.objectContaining({ fileId: 'f_v1' })]))

    await vi.waitFor(() => expect(env.body.querySelector('[data-testid="hygiene-archive-btn"]')?.textContent).toBe('归档至 archived/'))
    env.win.dispatchEvent({ type: 'keydown', key: 'Escape' })
    expect(ctrl.isOpen()).toBe(false)
    ctrl.destroy()
  })

  it('2b. Cross-tab canonical conflict safety: identical-SHA copies across buckets + older version never expose both copies of latest version (server + modal)', { timeout: 30_000 }, async () => {
    const { base, bridgeToken, store } = await bootRuntime()
    const custHdr = { 'X-Subject': 'cust_hygiene_conflict' }
    const bridge = new AgentBridgeClient({ baseUrl: base, token: bridgeToken, agentId: 'test-hygiene-agent' })

    const { project } = (await (await fetch(`${base}/api/container/v1/projects`, {
      method: 'POST', headers: { ...custHdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '跨标签正本保护回归', workflowMode: 'direct' }),
    })).json()) as { project: { id: string } }

    const latestBody = Buffer.from('# 报价方案 v2 最终版\n总价 128 万元\n'.repeat(10), 'utf8')
    const olderBody = Buffer.from('# 报价方案 v1 初稿\n总价 110 万元\n'.repeat(10), 'utf8')
    const delivV2 = await bridge.uploadFile(project.id, { area: 'deliverables', path: '报价_v2.md', filename: '报价_v2.md', mimeType: 'text/markdown', data: latestBody })
    const inputV2 = await bridge.uploadFile(project.id, { area: 'inputs', path: '报价_v2.md', filename: '报价_v2.md', mimeType: 'text/markdown', data: latestBody })
    const inputV1 = await bridge.uploadFile(project.id, { area: 'inputs', path: '报价_v1.md', filename: '报价_v1.md', mimeType: 'text/markdown', data: olderBody })

    // Make inputs/报价_v2.md NEWER than deliverables/报价_v2.md to reproduce cross-bucket rank inversion
    await store.pool.query(`UPDATE sandbox_files SET updated_at = '2026-12-28T08:00:00Z' WHERE id = $1`, [inputV1.file.id])
    await store.pool.query(`UPDATE sandbox_files SET updated_at = '2026-12-28T09:00:00Z' WHERE id = $1`, [delivV2.file.id])
    await store.pool.query(`UPDATE sandbox_files SET updated_at = '2026-12-28T10:00:00Z' WHERE id = $1`, [inputV2.file.id])

    const res = (await (await fetch(`${base}/api/container/v1/projects/${project.id}/space/hygiene`, { headers: custHdr })).json()) as {
      duplicateGroups: Array<{ canonicalFileId: string; members: Array<{ fileId: string; isCanonical: boolean }> }>
      versionClusters: Array<{ canonicalFileId: string; members: Array<{ fileId: string; isCanonical: boolean }> }>
    }

    expect(res.duplicateGroups).toHaveLength(1)
    expect(res.duplicateGroups[0]!.canonicalFileId).toBe(delivV2.file.id)
    expect(res.versionClusters).toHaveLength(1)
    expect(res.versionClusters[0]!.canonicalFileId).toBe(delivV2.file.id)
    expect(res.versionClusters[0]!.members.map((m) => m.fileId)).not.toContain(inputV2.file.id)

    const canonicalIds = new Set<string>()
    const selectableIds = new Set<string>()
    for (const grp of [...res.duplicateGroups, ...res.versionClusters]) {
      for (const m of grp.members) (m.isCanonical ? canonicalIds : selectableIds).add(m.fileId)
    }
    expect([...canonicalIds].filter((id) => selectableIds.has(id))).toEqual([])
    expect(canonicalIds.has(delivV2.file.id)).toBe(true)
    expect(selectableIds.has(inputV2.file.id)).toBe(true)
    expect(selectableIds.has(inputV1.file.id)).toBe(true)

    // Defense-in-depth: modal locks any file marked canonical in EITHER tab even on synthetic conflicting payload
    const env = createRailMiniDom()
    const mockState = { activeSpace: 'repo', previewProject: { id: 'prj_conf' }, previewFiles: [{ id: 'f_deliv_v2', updatedAt: '2026-12-28T09:00:00Z' }] }
    const conflictingFetch = vi.fn(async () => ({
      projectId: 'prj_conf', filesSignature: 'c1',
      summary: { totalFiles: 3, totalBytes: 300, duplicateGroupCount: 1, duplicateRedundantCount: 1, duplicateReclaimableBytes: 100, versionClusterCount: 1, supersededFileCount: 1, supersededReclaimableBytes: 100, actionableCount: 2, reclaimableBytes: 200, flaggedCount: 0, flaggedBytes: 0 },
      duplicateGroups: [{ id: 'dup_1', sha256Prefix: 'aa', bytes: 100, count: 2, redundantCount: 1, reclaimableBytes: 100, truncatedFilesCount: 0, canonicalFileId: 'f_deliv_v2', members: [
        { fileId: 'f_deliv_v2', filename: '报价_v2.md', path: '报价_v2.md', bucket: 'output', bytes: 100, createdAt: '', updatedAt: '', inArchived: false, isCanonical: true, protectReason: '保留正本', suggestedAction: 'keep' },
        { fileId: 'f_in_v2', filename: '报价_v2.md', path: '报价_v2.md', bucket: 'input', bytes: 100, createdAt: '', updatedAt: '', inArchived: false, isCanonical: false, protectReason: null, suggestedAction: 'trash' },
      ] }],
      versionClusters: [{ id: 'ver_1', stem: '报价', extension: '.md', fileCount: 2, supersededCount: 1, reclaimableBytes: 100, truncatedFilesCount: 0, canonicalFileId: 'f_in_v2', members: [
        { fileId: 'f_in_v2', filename: '报价_v2.md', path: '报价_v2.md', bucket: 'input', bytes: 100, createdAt: '', updatedAt: '', inArchived: false, isCanonical: true, protectReason: '最新版本', suggestedAction: 'keep' },
        { fileId: 'f_deliv_v2', filename: '报价_v2.md', path: '报价_v2.md', bucket: 'output', bytes: 100, createdAt: '', updatedAt: '', inArchived: false, isCanonical: false, protectReason: null, suggestedAction: 'archive' },
      ] }],
      flaggedItems: [],
    }))
    const ctrl = createSpaceHygieneController({ railHostEl: env.railHost, doc: env.doc, win: env.win, stateRef: mockState, fetchHygiene: conflictingFetch, exposeGlobal: false }).mount()
    await ctrl.openModal('prj_conf')
    env.body.querySelector('[data-testid="hygiene-tab-versions"]')!.click()
    expect(env.body.querySelector('[data-testid="hygiene-check-f_deliv_v2"]')).toBeNull()
    expect(env.body.querySelector('[data-testid="hygiene-canonical-f_deliv_v2"]')).toBeTruthy()
    ctrl.destroy()
  })

  it('2c. Production rail-tooltip wiring: createRailHoverTooltipController.bind() mounts spaceHygiene so pill and open-space-hygiene event work', async () => {
    const env = createRailMiniDom()
    const mockState = { activeSpace: 'repo', previewProject: { id: 'prj_bind_1' }, previewFiles: [{ id: 'f1', updatedAt: '2026-12-29T00:00:00Z' }] }
    const fetchHygiene = vi.fn(async () => ({
      projectId: 'prj_bind_1', filesSignature: 's_bind',
      summary: { totalFiles: 2, totalBytes: 2048, duplicateGroupCount: 1, duplicateRedundantCount: 1, duplicateReclaimableBytes: 1024, versionClusterCount: 0, supersededFileCount: 0, supersededReclaimableBytes: 0, actionableCount: 1, reclaimableBytes: 1024, flaggedCount: 0, flaggedBytes: 0 },
      duplicateGroups: [{ id: 'dup_b', sha256Prefix: 'bb', bytes: 1024, count: 2, redundantCount: 1, reclaimableBytes: 1024, truncatedFilesCount: 0, canonicalFileId: 'f_keep', members: [
        { fileId: 'f_keep', filename: '正文.md', path: '正文.md', bucket: 'output', bytes: 1024, createdAt: '', updatedAt: '', inArchived: false, isCanonical: true, protectReason: '保留正本', suggestedAction: 'keep' },
        { fileId: 'f_dup', filename: '正文副本.md', path: '正文副本.md', bucket: 'input', bytes: 1024, createdAt: '', updatedAt: '', inArchived: false, isCanonical: false, protectReason: null, suggestedAction: 'trash' },
      ] }],
      versionClusters: [],
      flaggedItems: [],
    }))

    const tooltip = createRailHoverTooltipController({
      railHostEl: env.railHost, doc: env.doc, win: env.win,
      spaceHygieneOpts: { stateRef: mockState, fetchHygiene, exposeGlobal: false },
    }).bind()

    await vi.waitFor(() => expect(env.footer.querySelector('#v5-rail-hygiene-trigger')).toBeTruthy())
    env.win.dispatchEvent({ type: 'xuzhang:open-space-hygiene', detail: { projectId: 'prj_bind_1' } })
    await vi.waitFor(() => expect(env.body.querySelector('[data-testid="space-hygiene-modal"]')).toBeTruthy())
    tooltip.destroy()
    expect(env.footer.querySelector('#v5-rail-hygiene-trigger')).toBeNull()
    expect(env.body.querySelector('[data-testid="space-hygiene-modal"]')).toBeNull()
  })

  it('3. Craft invariants: all new/modified files < 450L, 0 .innerHTML, 0 backdrop-filter, 0 custom scrollbars', async () => {
    for (const rel of [
      'server/domains/spaces/space-hygiene-service.ts', 'server/routes/spaces.ts',
      'web/features/v5-shell/space-hygiene-api.js', 'web/features/v5-shell/space-hygiene-modal.js',
      'web/features/v5-shell/space-hygiene-controller.js', 'web/features/v5-shell/rail-tooltip.js',
    ]) {
      const src = await readFile(path.join(RUNTIME_DIR, rel), 'utf8')
      expect(src.split('\n').length, `${rel} >= 450L`).toBeLessThan(450)
      expect(src, `${rel} must not use .innerHTML`).not.toMatch(/\.innerHTML\s*=|insertAdjacentHTML|outerHTML\s*=/)
    }
    const css = await readFile(path.join(RUNTIME_DIR, 'web/styles/features/v5-shell/space-hygiene.css'), 'utf8')
    expect(css.split('\n').length).toBeLessThan(450)
    expect(css.toLowerCase()).not.toContain('backdrop-filter')
    expect(css).not.toMatch(/::-webkit-scrollbar|scrollbar-width\s*:\s*thin|scrollbar-color\s*:/)
  })
})
