import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AgentBridgeClient,
  HeartbeatManager,
  createBridgeTools,
  syncProjectSandbox,
} from '@agentrouter-top/agent-bridge'
import { BID_DELIVERY_RECIPE_V1 } from '@agentrouter-top/container-protocol'
import { startContainerRuntime } from '../server/index.ts'
// @ts-expect-error Untyped browser ESM module tested in Node
import { selectPrimaryRigidA4Doc } from '../web/features/v5-canvas/dom-utils.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV5ShellController } from '../web/features/v5-shell/index.js'
import {
  buildPersonalFolderTreeNodes,
  computeFilesFastSignature,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-shell/space-filter.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { buildFourBucketRepoTree } from '../web/features/v5-shell/tree-taxonomy.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { resetV5TurnTelemetryState, state, syncChatAndPreviewProject } from '../web/modules/state.js'

async function createIsolatedDb() {
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const rawConn = socketServer.getServerConn()
  const portMatch = rawConn.match(/:(\d+)$/)
  if (!portMatch) throw new Error(`Unexpected PGLiteSocketServer conn: ${rawConn}`)
  return {
    databaseUrl: `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
    },
  }
}

class MiniTextNode {
  nodeType = 3
  textContent: string
  parentNode: MiniElement | null = null
  constructor(text: string) {
    this.textContent = String(text)
  }
}

class MiniClassList {
  private set = new Set<string>()
  syncFromString(str: string) {
    this.set = new Set(String(str || '').split(/\s+/).filter(Boolean))
  }
  add(...tokens: string[]) {
    for (const t of tokens) if (t) this.set.add(t)
  }
  remove(...tokens: string[]) {
    for (const t of tokens) this.set.delete(t)
  }
  toggle(token: string, force?: boolean) {
    const next = force !== undefined ? Boolean(force) : !this.set.has(token)
    if (next) this.set.add(token)
    else this.set.delete(token)
    return next
  }
  contains(token: string) {
    return this.set.has(token)
  }
  toString() {
    return Array.from(this.set).join(' ')
  }
}

class MiniElement {
  nodeType = 1
  tagName: string
  id = ''
  type = ''
  value = ''
  title = ''
  scrollTop = 0
  scrollWidth = 0
  clientWidth = 0
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  childNodes: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  classList = new MiniClassList()
  private listeners = new Map<string, Array<(e: unknown) => void>>()
  private _text = ''

  constructor(tagName = 'DIV') {
    this.tagName = tagName.toUpperCase()
  }
  get className() {
    return this.classList.toString()
  }
  set className(val: string) {
    this.classList.syncFromString(val)
  }
  get textContent(): string {
    return this.childNodes.length === 0 ? this._text : this.childNodes.map((c) => c.textContent).join('')
  }
  set textContent(val: string) {
    this._text = String(val ?? '')
    this.childNodes = []
  }
  setAttribute(name: string, val: string) {
    const s = String(val)
    this.attributes.set(name, s)
    if (name === 'id') this.id = s
    if (name === 'class') this.classList.syncFromString(s)
    if (name === 'title') this.title = s
    if (name.startsWith('data-')) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
      this.dataset[camel] = s
    }
  }
  getAttribute(name: string) {
    if (name === 'id') return this.id || null
    if (name === 'class') return this.className || null
    if (name === 'title') return this.title || this.attributes.get('title') || null
    return this.attributes.get(name) ?? null
  }
  appendChild<T extends MiniElement | MiniTextNode>(node: T): T {
    if (node.parentNode) {
      const idx = node.parentNode.childNodes.indexOf(node)
      if (idx >= 0) node.parentNode.childNodes.splice(idx, 1)
    }
    node.parentNode = this
    this.childNodes.push(node)
    return node
  }
  insertBefore<T extends MiniElement | MiniTextNode>(node: T, ref: MiniElement | MiniTextNode | null): T {
    if (!ref) return this.appendChild(node)
    const idx = this.childNodes.indexOf(ref)
    if (idx < 0) return this.appendChild(node)
    node.parentNode = this
    this.childNodes.splice(idx, 0, node)
    return node
  }
  replaceChildren(...nodes: Array<MiniElement | MiniTextNode | string>) {
    this.childNodes = []
    this._text = ''
    for (const n of nodes) this.appendChild(typeof n === 'string' ? new MiniTextNode(n) : n)
  }
  remove() {
    if (!this.parentNode) return
    const idx = this.parentNode.childNodes.indexOf(this)
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1)
    this.parentNode = null
  }
  contains(target: unknown): boolean {
    if (target === this) return true
    return this.childNodes.some((c) => c === target || (c instanceof MiniElement && c.contains(target)))
  }
  closest(sel: string): MiniElement | null {
    let cur: MiniElement | null = this
    while (cur) {
      if (cur.matchesSimpleSelector(sel)) return cur
      cur = cur.parentNode
    }
    return null
  }
  getBoundingClientRect() {
    return { top: 120, bottom: 146, left: 8, right: 220, width: 212, height: 26 }
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    const arr = this.listeners.get(type) ?? []
    arr.push(fn)
    this.listeners.set(type, arr)
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((l) => l !== fn))
  }
  dispatchEvent(evtOrType: string | Record<string, unknown>, payload: Record<string, unknown> = {}) {
    const type = typeof evtOrType === 'string' ? evtOrType : String(evtOrType.type)
    const evt =
      typeof evtOrType === 'string'
        ? { type, target: this, preventDefault() {}, stopPropagation() {}, ...payload }
        : { preventDefault() {}, stopPropagation() {}, target: this, ...evtOrType }
    for (const fn of (this.listeners.get(type) ?? []).slice()) fn(evt)
    return true
  }
  click() {
    this.dispatchEvent('click')
  }
  matchesSimpleSelector(simple: string): boolean {
    const trimmed = simple.trim()
    if (!trimmed) return false
    const attrEq = trimmed.match(/^\[([^=\]]+)="([^"]*)"\]$/)
    if (attrEq) {
      const k = attrEq[1]!
      const v = attrEq[2]!
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
        return this.dataset[camel] === v || this.getAttribute(k) === v
      }
      return this.getAttribute(k) === v
    }
    const parts = trimmed.match(/([#.][A-Za-z0-9_-]+|\[[^\]]+\]|[A-Za-z][A-Za-z0-9_-]*)/g) ?? []
    if (parts.length === 0) return false
    for (const part of parts) {
      if (part.startsWith('#') && this.id !== part.slice(1)) return false
      if (part.startsWith('.') && !this.classList.contains(part.slice(1))) return false
      if (part.startsWith('[') && !this.matchesSimpleSelector(part)) return false
      if (!part.startsWith('#') && !part.startsWith('.') && !part.startsWith('[')) {
        if (this.tagName.toLowerCase() !== part.toLowerCase()) return false
      }
    }
    return true
  }
  querySelectorAll(selector: string): MiniElement[] {
    const chain = selector.trim().split(/\s+/).filter(Boolean)
    if (chain.length === 0) return []
    const findAll = (root: MiniElement, simple: string): MiniElement[] => {
      const out: MiniElement[] = []
      const walk = (n: MiniElement) => {
        for (const ch of n.childNodes) {
          if (ch instanceof MiniElement) {
            if (ch.matchesSimpleSelector(simple)) out.push(ch)
            walk(ch)
          }
        }
      }
      walk(root)
      return out
    }
    let roots: MiniElement[] = [this]
    for (const step of chain) {
      const next = new Set<MiniElement>()
      for (const r of roots) for (const hit of findAll(r, step)) next.add(hit)
      roots = Array.from(next)
    }
    return roots
  }
  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

function createMiniDomEnv() {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const docListeners = new Map<string, Array<(e: unknown) => void>>()
  const winListeners = new Map<string, Array<(e: unknown) => void>>()
  const body = new MiniElement('body')
  const doc = {
    body,
    documentElement: new MiniElement('html'),
    activeElement: null as MiniElement | null,
    createElement: (tag: string) => new MiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (txt: string) => new MiniTextNode(txt),
    getElementById: (id: string) => body.querySelector(`#${id}`),
    querySelector: (sel: string) => body.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
    addEventListener(type: string, fn: (e: unknown) => void) {
      const arr = docListeners.get(type) ?? []
      arr.push(fn)
      docListeners.set(type, arr)
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      docListeners.set(type, (docListeners.get(type) ?? []).filter((x) => x !== fn))
    },
  }
  const appEl = new MiniElement('div')
  appEl.id = 'app'
  const mountsEl = new MiniElement('div')
  mountsEl.id = 'v5-workroom-mounts'
  const shellRoot = new MiniElement('div')
  shellRoot.id = 'v5-shell-root'
  for (const id of [
    'v5-shell-topbar-mount',
    'v5-shell-rail-mount',
    'v5-shell-identity-dialog-mount',
    'v5-shell-account-popover-mount',
    'v5-shell-notify-popover-mount',
    'v5-shell-confirm-popover-mount',
  ]) {
    const slot = new MiniElement('div')
    slot.id = id
    shellRoot.appendChild(slot)
  }
  mountsEl.appendChild(shellRoot)
  appEl.appendChild(mountsEl)
  body.appendChild(appEl)

  const win = {
    innerWidth: 1440,
    innerHeight: 900,
    location: { href: 'http://localhost:3000/', pathname: '/', search: '', hash: '' },
    addEventListener(type: string, fn: (e: unknown) => void) {
      const arr = winListeners.get(type) ?? []
      arr.push(fn)
      winListeners.set(type, arr)
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      winListeners.set(type, (winListeners.get(type) ?? []).filter((x) => x !== fn))
    },
    dispatchEvent(evt: { type: string; detail?: unknown }) {
      for (const fn of (winListeners.get(evt.type) ?? []).slice()) fn(evt)
      return true
    },
  }
  ;(globalThis as unknown as { document: unknown }).document = doc
  ;(globalThis as unknown as { window: unknown }).window = win
  return {
    doc,
    win,
    restore() {
      ;(globalThis as unknown as { document: unknown }).document = prevDoc
      ;(globalThis as unknown as { window: unknown }).window = prevWin
    },
  }
}

describe('sig_b632fac8ad11: Deliverable updatedAt monotonicity, Bridge exposure & Left Directory Tree Latest-Updated-First sort', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    vi.restoreAllMocks()
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
    syncChatAndPreviewProject({ project: null, files: [], annotations: [], masterDoc: null })
    resetV5TurnTelemetryState()
  })

  async function bootRuntime() {
    const prevPoolMax = process.env.PG_POOL_MAX
    process.env.PG_POOL_MAX = '1'
    cleanups.push(async () => {
      if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
      else process.env.PG_POOL_MAX = prevPoolMax
    })
    const db = await createIsolatedDb()
    cleanups.push(() => db.close())
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-sig-upd-store-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
    const runtime = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'brg_sig_upd_secret',
      ADMIN_TOKEN: 'adm_sig_upd_secret',
      AUTH_MODE: 'dev_header',
      CONTAINER_RECIPE: 'bid-delivery-v1',
      SSE_POLL_INTERVAL_MS: '60000',
      TRASH_REAPER_INTERVAL_MS: '0',
    })
    cleanups.push(() => runtime.close())
    return { runtime, base: runtime.baseUrl, bridgeToken: 'brg_sig_upd_secret' }
  }

  it(
    '1. Backend + Bridge E2E: in-place container_publish_deliverables advances updatedAt past createdAt across /files, /spaces, /sandbox, container_space_list, syncProjectSandbox, /projects, and /artifacts',
    { timeout: 30_000 },
    async () => {
      const { runtime, base, bridgeToken } = await bootRuntime()
      const hdr = { 'X-Subject': 'cust_sig_upd_1' }
      const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-sig-upd-work-'))
      const stageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-sig-upd-stage-'))
      cleanups.push(() => rm(workDir, { recursive: true, force: true }))
      cleanups.push(() => rm(stageDir, { recursive: true, force: true }))

      const createRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '交付更新排序验证工程', workflowMode: 'direct' }),
      })
      expect(createRes.status).toBe(201)
      const { project } = (await createRes.json()) as { project: { id: string } }

      const client = new AgentBridgeClient({ baseUrl: base, token: bridgeToken, agentId: 'agent-sig-upd' })
      const tools = createBridgeTools({ client, heartbeats: new HeartbeatManager(client), workDir })
      const publishTool = tools.find((t) => t.name === 'container_publish_deliverables')!
      const spaceListTool = tools.find((t) => t.name === 'container_space_list')!

      const docA = path.join(stageDir, 'z_架构设计方案.md')
      const docB = path.join(stageDir, 'a_预算明细清单.md')
      await writeFile(docA, '# 架构设计方案 v1\n初稿内容。\n', 'utf8')
      await writeFile(docB, '# 预算明细清单 v1\n初稿预算。\n', 'utf8')

      const pub1 = (await publishTool.execute({
        projectId: project.id,
        version: 'v1.0',
        title: '初稿 v1.0',
        summary: '发布初稿',
        files: [
          { localPath: docA, role: 'primary' },
          { localPath: docB, role: 'appendix' },
        ],
      })) as { deliverables: Array<{ fileId: string }> }
      const fileAId = pub1.deliverables[0]!.fileId
      const fileBId = pub1.deliverables[1]!.fileId

      // Simulate Day-1 / Day-2 historical timestamps (3 days old vs 1 day old)
      await runtime.store.pool.query(
        `UPDATE sandbox_files
         SET created_at = NOW() - INTERVAL '3 days', updated_at = NOW() - INTERVAL '3 days'
         WHERE id = $1`,
        [fileAId],
      )
      await runtime.store.pool.query(
        `UPDATE sandbox_files
         SET created_at = NOW() - INTERVAL '1 day', updated_at = NOW() - INTERVAL '1 day'
         WHERE id = $1`,
        [fileBId],
      )
      await runtime.store.pool.query(
        `UPDATE project_artifacts
         SET created_at = NOW() - INTERVAL '3 days', updated_at = NOW() - INTERVAL '3 days'
         WHERE file_id = $1`,
        [fileAId],
      )
      await runtime.store.pool.query(
        `UPDATE project_artifacts
         SET created_at = NOW() - INTERVAL '1 day', updated_at = NOW() - INTERVAL '1 day'
         WHERE file_id = $1`,
        [fileBId],
      )

      // Day-3 in-place update of z_架构设计方案.md via container_publish_deliverables
      await writeFile(docA, '# 架构设计方案 v2\n今天刚修订的最终核心交付稿！\n', 'utf8')
      const pub2 = (await publishTool.execute({
        projectId: project.id,
        version: 'v2.0',
        title: '修订稿 v2.0',
        summary: '原地更新架构设计方案',
        files: [{ localPath: docA, role: 'primary' }],
      })) as { deliverables: Array<{ fileId: string }> }
      expect(pub2.deliverables[0]!.fileId).toBe(fileAId)

      // 1. Customer GET /files orders freshly updated fileA FIRST with updatedAt >> createdAt
      const filesRes = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}/files`, { headers: hdr })
      ).json()) as { files: Array<{ id: string; createdAt: string; updatedAt: string; versionNum: number }> }
      expect(filesRes.files.map((f) => f.id)).toEqual([fileAId, fileBId])
      const metaA = filesRes.files[0]!
      const metaB = filesRes.files[1]!
      expect(metaA.versionNum).toBe(2)
      expect(Date.parse(metaA.updatedAt)).toBeGreaterThan(Date.parse(metaA.createdAt) + 2 * 86_400_000)
      expect(Date.parse(metaA.updatedAt)).toBeGreaterThan(Date.parse(metaB.updatedAt))

      // 2. Customer GET /projects/:id also returns latest-updated-first files
      const detailRes = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}`, { headers: hdr })
      ).json()) as { files: Array<{ id: string; updatedAt: string }> }
      expect(detailRes.files[0]!.id).toBe(fileAId)
      expect(detailRes.files[0]!.updatedAt).toBe(metaA.updatedAt)

      // 3. Customer GET /projects picks freshly updated fileA as primaryDocFileId
      const listRes = (await (
        await fetch(`${base}/api/container/v1/projects`, { headers: hdr })
      ).json()) as { projects: Array<{ id: string; primaryDocFileId: string | null }> }
      expect(listRes.projects.find((p) => p.id === project.id)?.primaryDocFileId).toBe(fileAId)

      // 4. Bridge MCP container_space_list reports NEW updatedAt (NEVER stuck at 3-day-old createdAt!)
      const listed = (await spaceListTool.execute({ projectId: project.id, scope: 'project' })) as {
        projectFiles: Array<{ fileId: string; updatedAt: string }>
      }
      expect(listed.projectFiles.map((f) => f.fileId)).toEqual([fileAId, fileBId])
      expect(listed.projectFiles[0]!.updatedAt).toBe(metaA.updatedAt)
      expect(listed.projectFiles[0]!.updatedAt).not.toBe(metaA.createdAt)

      // 5. syncProjectSandbox mirrors new bytes AND persists fresh updatedAt in .ar-sync-state.json
      const synced = await syncProjectSandbox(client, project.id, workDir)
      const syncStateRaw = JSON.parse(
        await readFile(path.join(synced.sandboxDir, '.ar-sync-state.json'), 'utf8'),
      ) as { files: Record<string, { createdAt?: string; updatedAt?: string }> }
      expect(syncStateRaw.files[fileAId]!.updatedAt).toBe(metaA.updatedAt)
      expect(Date.parse(syncStateRaw.files[fileAId]!.updatedAt!)).toBeGreaterThan(
        Date.parse(syncStateRaw.files[fileAId]!.createdAt!),
      )

      // 6. Artifacts endpoint ALSO orders freshly updated fileA's artifact FIRST
      const artRes = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}/artifacts`, { headers: hdr })
      ).json()) as { artifacts: Array<{ fileId: string; updatedAt: string }> }
      expect(artRes.artifacts.map((a) => a.fileId)).toEqual([fileAId, fileBId])
      expect(Date.parse(artRes.artifacts[0]!.updatedAt)).toBeGreaterThan(Date.parse(artRes.artifacts[1]!.updatedAt))
    },
  )

  it(
    '2. Backend monotonic updatedAt on container_space_write, container_space_patch, and customer /replace (while keeping byte-identical no-op untouched)',
    { timeout: 30_000 },
    async () => {
      const { base, bridgeToken } = await bootRuntime()
      const hdr = { 'X-Subject': 'cust_sig_upd_2' }
      const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-sig-upd2-work-'))
      cleanups.push(() => rm(workDir, { recursive: true, force: true }))

      const createRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '单调时间戳校验工程', workflowMode: 'direct' }),
      })
      const { project } = (await createRes.json()) as { project: { id: string } }
      const client = new AgentBridgeClient({ baseUrl: base, token: bridgeToken, agentId: 'agent-sig-upd2' })
      const tools = createBridgeTools({ client, heartbeats: new HeartbeatManager(client), workDir })
      const spaceWrite = tools.find((t) => t.name === 'container_space_write')!
      const spacePatch = tools.find((t) => t.name === 'container_space_patch')!

      // Create two deliverables: alpha first, then zeta
      const wAlpha1 = (await spaceWrite.execute({
        projectId: project.id,
        area: 'deliverables',
        path: 'alpha.md',
        content: '# Alpha v1\n',
      })) as { file: { id: string; createdAt: string; updatedAt: string } }
      const wZeta1 = (await spaceWrite.execute({
        projectId: project.id,
        area: 'deliverables',
        path: 'zeta.md',
        content: '# Zeta v1\n',
      })) as { file: { id: string; createdAt: string; updatedAt: string } }

      // Rapid back-to-back in-place updates on alpha.md -> strictly monotonic updatedAt!
      const wAlpha2 = (await spaceWrite.execute({
        projectId: project.id,
        area: 'deliverables',
        path: 'alpha.md',
        content: '# Alpha v2\n',
      })) as { file: { id: string; createdAt: string; updatedAt: string } }
      const wAlpha3 = (await spaceWrite.execute({
        projectId: project.id,
        area: 'deliverables',
        path: 'alpha.md',
        content: '# Alpha v3\n',
      })) as { file: { id: string; createdAt: string; updatedAt: string } }

      expect(wAlpha2.file.id).toBe(wAlpha1.file.id)
      expect(wAlpha3.file.id).toBe(wAlpha1.file.id)
      expect(Date.parse(wAlpha2.file.updatedAt)).toBeGreaterThan(Date.parse(wAlpha1.file.updatedAt))
      expect(Date.parse(wAlpha3.file.updatedAt)).toBeGreaterThan(Date.parse(wAlpha2.file.updatedAt))
      expect(Date.parse(wAlpha3.file.updatedAt)).toBeGreaterThan(Date.parse(wZeta1.file.updatedAt))

      // Byte-identical re-write on alpha.md stays no-op (updatedAt unchanged)
      const wAlphaNoop = (await spaceWrite.execute({
        projectId: project.id,
        area: 'deliverables',
        path: 'alpha.md',
        content: '# Alpha v3\n',
      })) as { file: { updatedAt: string }; unchanged?: boolean }
      expect(wAlphaNoop.unchanged).toBe(true)
      expect(wAlphaNoop.file.updatedAt).toBe(wAlpha3.file.updatedAt)

      // Working file space_write + space_patch advances updatedAt monotonically
      const wDraft1 = (await spaceWrite.execute({
        projectId: project.id,
        area: 'working',
        path: 'notes/plan.md',
        content: 'Line A\n',
      })) as { file: { id: string; createdAt: string; updatedAt: string } }
      const wDraft2 = (await spacePatch.execute({
        projectId: project.id,
        fileId: wDraft1.file.id,
        edits: [{ target: 'Line A', replacement: 'Line A (updated)' }],
      })) as { file: { id: string; updatedAt: string } }
      expect(Date.parse(wDraft2.file.updatedAt)).toBeGreaterThan(Date.parse(wDraft1.file.updatedAt))

      // Customer upload + in-place /replace advances updatedAt monotonically and moves to top of /files
      const upInput = await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: {
          ...hdr,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': encodeURIComponent('招标需求.md'),
          'X-Sandbox-Filename': encodeURIComponent('招标需求.md'),
          'X-Sandbox-Mime-Type': 'text/markdown',
        },
        body: '# 招标需求 v1\n',
      })
      expect(upInput.status).toBe(201)
      const { file: inputMeta } = (await upInput.json()) as {
        file: { id: string; createdAt: string; updatedAt: string }
      }
      const repRes = await fetch(
        `${base}/api/container/v1/projects/${project.id}/files/${inputMeta.id}/replace`,
        {
          method: 'POST',
          headers: {
            ...hdr,
            'Content-Type': 'application/octet-stream',
            'X-Sandbox-Mime-Type': 'text/markdown',
          },
          body: '# 招标需求 v2（更新版）\n',
        },
      )
      expect(repRes.status).toBe(200)
      const repBody = (await repRes.json()) as { file: { id: string; createdAt: string; updatedAt: string } }
      expect(Date.parse(repBody.file.updatedAt)).toBeGreaterThan(Date.parse(inputMeta.updatedAt))

      const listed = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}/files`, { headers: hdr })
      ).json()) as { files: Array<{ id: string }> }
      expect(listed.files[0]!.id).toBe(inputMeta.id)
    },
  )

  it('3. Frontend Left Directory Tree sorts deliverables/files by updatedAt DESC, bubbles nested folder timestamps, preserves canonical buckets & tooltips, and updates live on re-publish', () => {
    const tOld = '2026-12-20T08:00:00.000Z'
    const tMid = '2026-12-24T12:00:00.000Z'
    const tFresh = '2026-12-28T10:30:00.000Z'
    const tFreshest = '2026-12-28T10:38:00.000Z'

    const files = [
      { id: 'f_readme', area: 'deliverables', path: 'README.md', filename: 'README.md', createdAt: tOld, updatedAt: tOld },
      // Output bucket direct files: alphabetically z_ comes AFTER a_, but z_ was updated latest!
      { id: 'f_out_old', area: 'deliverables', path: 'a_早期初稿.docx', filename: 'a_早期初稿.docx', createdAt: tMid, updatedAt: tMid },
      { id: 'f_out_fresh', area: 'deliverables', path: 'z_最新修订稿.docx', filename: 'z_最新修订稿.docx', createdAt: tOld, updatedAt: tFreshest, versionNum: 3 },
      // Output bucket nested folders: `专项附件/二级目录/最新表.xlsx` must bubble tFresh up above `01-早期目录/`!
      { id: 'f_dir_old', area: 'deliverables', path: '01-早期目录/方案.md', filename: '方案.md', createdAt: tMid, updatedAt: tMid },
      { id: 'f_dir_deep_fresh', area: 'deliverables', path: '专项附件/二级目录/最新表.xlsx', filename: '最新表.xlsx', createdAt: tOld, updatedAt: tFresh },
      // Final bucket: tie-break by createdAt DESC when updatedAt missing, then filename
      { id: 'f_fin_old', area: 'deliverables', path: '正式交付/A_定稿.docx', filename: 'A_定稿.docx', createdAt: tOld, updatedAt: tOld },
      { id: 'f_fin_new', area: 'deliverables', path: '正式交付/Z_定稿.docx', filename: 'Z_定稿.docx', createdAt: tOld, updatedAt: tFresh },
      // Inputs bucket
      { id: 'f_in_old', area: 'inputs', path: '01_旧材料.pdf', filename: '01_旧材料.pdf', createdAt: tOld, updatedAt: tOld },
      { id: 'f_in_new', area: 'inputs', path: '99_最新补充.pdf', filename: '99_最新补充.pdf', createdAt: tMid, updatedAt: tFresh },
    ]

    // A. Pure tree-taxonomy verification
    const buckets = buildFourBucketRepoTree(files, [])
    // Canonical bucket hierarchy stays intact
    expect(buckets.map((b: { bucket: string }) => b.bucket)).toEqual(['input', 'process', 'output', 'final'])

    const outputBucket = buckets[2]!
    // Direct files in output bucket: latest updated first!
    expect(outputBucket.files.map((f: { id: string }) => f.id)).toEqual(['f_out_fresh', 'f_out_old'])
    // Nested folder timestamp bubbling: `专项附件` rises above `01-早期目录`!
    expect(outputBucket.folders.map((fld: { rawPath: string }) => fld.rawPath)).toEqual(['专项附件', '01-早期目录'])
    expect(outputBucket.folders[0]!.latestUpdatedAt).toBe(tFresh)

    const finalBucket = buckets[3]!
    expect(finalBucket.folders[0]!.files.map((f: { id: string }) => f.id)).toEqual(['f_fin_new', 'f_fin_old'])

    const inputBucket = buckets[0]!
    expect(inputBucket.files.map((f: { id: string }) => f.id)).toEqual(['f_in_new', 'f_in_old'])

    // B. Primary Rigid A4 Doc selector picks freshest updated deliverable (not older-updated one)
    const primary = selectPrimaryRigidA4Doc(files)
    expect(primary?.id).toBe('f_out_fresh')

    // C. Personal Space folder tree sorts freshest folder & files first
    const psRoots = buildPersonalFolderTreeNodes([
      {
        folder: '01-历史资质',
        latestAt: tOld,
        files: [{ id: 'ps_1', path: '01-历史资质/a.pdf', filename: 'a.pdf', createdAt: tOld, updatedAt: tOld }],
      },
      {
        folder: '99-最新资料',
        latestAt: tMid,
        files: [
          { id: 'ps_2', path: '99-最新资料/a_old.pdf', filename: 'a_old.pdf', createdAt: tOld, updatedAt: tOld },
          { id: 'ps_3', path: '99-最新资料/z_new.pdf', filename: 'z_new.pdf', createdAt: tOld, updatedAt: tFreshest },
        ],
      },
    ])
    expect(psRoots.map((r: { name: string }) => r.name)).toEqual(['99-最新资料', '01-历史资质'])
    expect(psRoots[0]!.files.map((f: { id: string }) => f.id)).toEqual(['ps_3', 'ps_2'])

    // D. Mounted Dual-Space Left Rail DOM order + tooltip + live re-sort on updatedAt bump
    const env = createMiniDomEnv()
    try {
      state.definition = BID_DELIVERY_RECIPE_V1
      state.layer = 'workroom'
      state.viewMode = 'workroom'
      state.activeSpace = 'repo'
      state.activeLeftTab = 'brief'
      state.me = { authenticated: true, isGuest: false, subject: 'usr_sort_1', name: 'Pilot User' }
      const repo = { id: 'prj_sort_ui', title: '排序测试工程', latestVersion: 'v3', status: 'in_progress' }
      state.projects = [repo]
      syncChatAndPreviewProject({ project: repo, files })

      const shell = createV5ShellController({}, { doc: env.doc, win: env.win })
      shell.mount()

      const outChildren = env.doc.querySelector('[data-folder-children="输出材料"]')!
      const outFolderNames = outChildren.querySelectorAll('.v5-tree-folder-btn').map((el) => el.dataset.rawPath)
      expect(outFolderNames.slice(0, 2)).toEqual(['专项附件', '01-早期目录'])
      const outDirectFileIds = outChildren.querySelectorAll('.v5-tree-leaf-btn').map((el) => el.dataset.fileId)
      expect(outDirectFileIds).toEqual(['f_out_fresh', 'f_out_old'])

      // Tooltip includes clean relative update time & solid-porcelain hover tooltip renders it when truncated
      const freshLeaf = env.doc.querySelector('[data-file-id="f_out_fresh"]')!
      expect(freshLeaf.dataset.updatedAt).toBe(tFreshest)
      expect(freshLeaf.getAttribute('title')).toContain('更新于')
      const labelSpan = freshLeaf.querySelector('.v5-tree-fname')!
      labelSpan.scrollWidth = 320
      labelSpan.clientWidth = 140
      expect(shell.railTooltip.showForButton(freshLeaf)).toBe(true)
      expect(env.doc.getElementById('v5-rail-hover-tip')?.textContent).toContain('更新于')

      // Live re-publish updates f_out_old's updatedAt -> fast signature changes & f_out_old jumps to top!
      const sigBefore = computeFilesFastSignature(state.previewFiles)
      const tNewest = '2026-12-28T11:00:00.000Z'
      state.previewFiles = state.previewFiles.map((f: { id: string }) =>
        f.id === 'f_out_old' ? { ...f, updatedAt: tNewest, versionNum: 2 } : f,
      )
      expect(computeFilesFastSignature(state.previewFiles)).not.toBe(sigBefore)
      shell.sync()

      const outAfterIds = env.doc
        .querySelector('[data-folder-children="输出材料"]')!
        .querySelectorAll('.v5-tree-leaf-btn')
        .map((el) => el.dataset.fileId)
      expect(outAfterIds).toEqual(['f_out_old', 'f_out_fresh'])

      shell.destroy()
    } finally {
      env.restore()
    }
  })
})
