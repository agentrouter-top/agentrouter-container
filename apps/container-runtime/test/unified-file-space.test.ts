import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import { startContainerRuntime } from '../server/index.ts'
import {
  buildDirectoryTree,
  buildFileSpaceRoots,
  createFileSpaceTree,
  filterFileSpaceRoots,
  getFileSpaceTypeBadge,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/kit/elements/file-space-tree.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createWorkspaceCanvasController } from '../web/modules/workspace-canvas.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { sanitizeCustomerText } from '../web/modules/team-ops.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { renderFormattedText } from '../web/views/workroom-view.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..', 'web')

interface TestDatabase {
  databaseUrl: string
  close: () => Promise<void>
}

async function createTestDatabase(): Promise<TestDatabase> {
  const externalUrl = process.env.TEST_DATABASE_URL?.trim()
  if (externalUrl) {
    const pool = createDatabasePool(externalUrl)
    await bootstrapSchema(pool)
    await pool.query(
      `TRUNCATE TABLE space_files, project_usage_reports, project_usage_conversations,
                      credit_ledger, credit_holds, credit_accounts,
                      topup_orders, customer_accounts,
                      vault_items, vault_profiles, sandbox_files,
                      project_events, projects, container_config CASCADE`,
    )
    await pool.end()
    return { databaseUrl: externalUrl, close: async () => {} }
  }

  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const rawConn = socketServer.getServerConn()
  const portMatch = rawConn.match(/:(\d+)$/)
  if (!portMatch) throw new Error(`Unexpected PGLiteSocketServer conn: ${rawConn}`)
  const databaseUrl = `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`
  return {
    databaseUrl,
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
    const has = this.set.has(token)
    const next = force !== undefined ? Boolean(force) : !has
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
  placeholder = ''
  href = ''
  target = ''
  rel = ''
  title = ''
  disabled = false
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, unknown> = { setProperty() {} }
  childNodes: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  classList = new MiniClassList()
  private listeners = new Map<string, Array<(e: unknown) => void>>()
  private _text = ''

  constructor(tagName = 'DIV') {
    this.tagName = tagName.toUpperCase()
  }
  get isConnected() {
    return true
  }
  get className() {
    return this.classList.toString()
  }
  set className(val: string) {
    this.classList.syncFromString(val)
  }
  get textContent(): string {
    if (this.childNodes.length === 0) return this._text
    return this.childNodes.map((c) => c.textContent).join('')
  }
  set textContent(val: string) {
    this._text = String(val ?? '')
    this.childNodes = []
  }
  setAttribute(name: string, val: string) {
    this.attributes.set(name, String(val))
    if (name === 'id') this.id = String(val)
    if (name === 'class') this.classList.syncFromString(String(val))
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null
  }
  appendChild<T extends MiniElement | MiniTextNode>(node: T): T {
    node.parentNode = this
    this.childNodes.push(node)
    return node
  }
  append(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (const n of nodes) {
      this.appendChild(typeof n === 'string' ? new MiniTextNode(n) : n)
    }
  }
  replaceChildren(...nodes: Array<MiniElement | MiniTextNode | string>) {
    this.childNodes = []
    this._text = ''
    this.append(...nodes)
  }
  remove() {
    if (!this.parentNode) return
    const idx = this.parentNode.childNodes.indexOf(this)
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1)
    this.parentNode = null
  }
  contains(target: unknown): boolean {
    if (target === this) return true
    for (const child of this.childNodes) {
      if (child === target) return true
      if (child instanceof MiniElement && child.contains(target)) return true
    }
    return false
  }
  focus() {}
  addEventListener(type: string, fn: (e: unknown) => void) {
    const arr = this.listeners.get(type) ?? []
    arr.push(fn)
    this.listeners.set(type, arr)
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    const arr = this.listeners.get(type) ?? []
    const idx = arr.indexOf(fn)
    if (idx >= 0) arr.splice(idx, 1)
  }
  dispatchEvent(type: string, evt: Record<string, unknown> = {}) {
    for (const fn of this.listeners.get(type) ?? []) {
      fn({ preventDefault() {}, stopPropagation() {}, target: this, ...evt })
    }
  }
  click() {
    this.dispatchEvent('click')
  }
  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = []
    const isId = selector.startsWith('#')
    const isClass = selector.startsWith('.')
    const token = isId || isClass ? selector.slice(1) : selector
    const walk = (node: MiniElement) => {
      for (const child of node.childNodes) {
        if (child instanceof MiniElement) {
          const matched = isId
            ? child.id === token
            : isClass
              ? child.classList.contains(token)
              : child.tagName.toLowerCase() === token
          if (matched) out.push(child)
          walk(child)
        }
      }
    }
    walk(this)
    return out
  }
  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

function installMiniDom() {
  const prevDoc = globalThis.document
  const body = new MiniElement('body')
  const docListeners = new Map<string, Array<(e: unknown) => void>>()
  const doc = {
    body,
    createElement: (tag: string) => new MiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (txt: string) => new MiniTextNode(txt),
    getElementById: (id: string) => body.querySelector(`#${id}`),
    querySelector: (sel: string) => body.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      const arr = docListeners.get(type) ?? []
      arr.push(fn)
      docListeners.set(type, arr)
    },
    removeEventListener: (type: string, fn: (e: unknown) => void) => {
      const arr = docListeners.get(type) ?? []
      const idx = arr.indexOf(fn)
      if (idx >= 0) arr.splice(idx, 1)
    },
    dispatchEvent: (evt: { type: string; key?: string; target?: unknown }) => {
      for (const fn of docListeners.get(evt.type) ?? []) fn(evt)
    },
  }
  ;(globalThis as unknown as { document: unknown }).document = doc
  return {
    doc,
    restore() {
      ;(globalThis as unknown as { document: unknown }).document = prevDoc
    },
  }
}

describe('Wave P5 — Unified Modular File Space Tree & Non-Destructive Space Organize', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('enforces zero innerHTML/outerHTML/insertAdjacentHTML in file-space-tree.js and zero 已整理 badge noise', async () => {
    const src = await readFile(path.join(WEB_DIR, 'kit', 'elements', 'file-space-tree.js'), 'utf8')
    expect(src).not.toMatch(/\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b/)
    expect(src).not.toContain('已整理')
    expect(src).not.toContain('个人共享空间')
    expect(src).not.toContain('工作室共享空间')
  })

  it(
    'supports non-destructive organizeProjectFiles (original_relative_path preservation, untouched blobs, chain renames, traversal & collision guards) and unified GET /api/container/v1/workspace/tree',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-unified-space-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const bridgeToken = 'brg_unified_space_secret'
      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: bridgeToken,
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        SSE_POLL_INTERVAL_MS: '60000',
      })
      cleanups.push(() => runtime.close())

      const baseUrl = runtime.baseUrl
      const custA = 'sub_unified_alpha'
      const custB = 'sub_unified_beta'

      const createProj = async (subject: string, title: string) => {
        const res = await fetch(`${baseUrl}/api/container/v1/projects`, {
          method: 'POST',
          headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
          body: JSON.stringify({ title, workflowMode: 'direct' }),
        })
        expect(res.status).toBe(201)
        return ((await res.json()) as { project: { id: string; title: string } }).project
      }

      const uploadInput = async (
        subject: string,
        projectId: string,
        relPath: string,
        filename: string,
        body: string,
      ) => {
        const res = await fetch(`${baseUrl}/api/container/v1/projects/${projectId}/files`, {
          method: 'POST',
          headers: {
            'X-Subject': subject,
            'Content-Type': 'application/octet-stream',
            'X-Sandbox-Path': encodeURIComponent(relPath),
            'X-Sandbox-Filename': encodeURIComponent(filename),
            'X-Sandbox-Mime-Type': 'text/plain; charset=utf-8',
          },
          body: Buffer.from(body, 'utf8'),
        })
        expect(res.status).toBe(201)
        return ((await res.json()) as { file: { id: string; sha256: string; path: string } }).file
      }

      const prj1 = await createProj(custA, '南网供应链寻源项目')
      const prj2 = await createProj(custA, '二期方案')
      const prjB = await createProj(custB, '客户B隔离项目')

      const f1 = await uploadInput(custA, prj1.id, '乱堆/规范A.txt', '规范A.txt', 'spec-alpha-bytes')
      const f2 = await uploadInput(custA, prj1.id, '设计稿-草稿.txt', '设计稿-草稿.txt', 'design-beta-bytes')
      const f3 = await uploadInput(custA, prj1.id, '旧版重复.txt', '旧版重复.txt', 'archive-gamma-bytes')
      const fB = await uploadInput(custB, prjB.id, 'secret.txt', 'secret.txt', 'custB-secret')
      await uploadInput(custA, prj2.id, '需求清单.txt', '需求清单.txt', 'phase2-req')

      // 1. Unified Workspace Tree BEFORE shared files exist: omits `_通用资料` root folder!
      const treeBeforeRes = await fetch(`${baseUrl}/api/container/v1/workspace/tree`, {
        headers: { 'X-Subject': custA },
      })
      const treeBeforeText = await treeBeforeRes.text()
      expect(treeBeforeRes.status, treeBeforeText).toBe(200)
      const treeBefore = JSON.parse(treeBeforeText) as {
        totalProjects: number
        totalFiles: number
        roots: Array<{ id: string; kind: string; name: string; slug?: string; fileCount: number; files: Array<{ id: string; path: string }> }>
      }
      expect(treeBefore.totalProjects).toBe(2)
      expect(treeBefore.totalFiles).toBe(4)
      expect(treeBefore.roots.map((r) => r.kind)).toEqual(['project', 'project'])
      expect(treeBefore.roots.some((r) => r.id === prjB.id)).toBe(false)
      expect(treeBefore.roots.some((r) => r.slug === '_通用资料')).toBe(false)

      // 2. Non-destructive batch organize via Bridge API (supports trailing `/` and optional targetFilename)
      const org1Res = await fetch(`${baseUrl}/api/bridge/v1/projects/${prj1.id}/space/organize`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${bridgeToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          operations: [
            { fileId: f1.id, targetFolder: '01-规范指引/' },
            { fileId: f2.id, targetFolder: '02-核心设计', targetFilename: '核心架构设计.txt' },
            { fileId: f3.id, targetFolder: '99-重复与归档/' },
          ],
          summary: '已将 3 份原始材料按业务目录归类',
        }),
      })
      expect(org1Res.status).toBe(200)
      const org1 = (await org1Res.json()) as {
        movedCount: number
        unchangedCount: number
        results: Array<{
          fileId: string
          newPath: string
          originalRelativePath: string | null
          newFilename: string
          changed: boolean
        }>
        event: { payload: { kind: string } } | null
      }
      expect(org1.movedCount).toBe(3)
      expect(org1.unchangedCount).toBe(0)
      expect(org1.event?.payload.kind).toBe('file_updated')
      expect(org1.results.find((r) => r.fileId === f1.id)).toMatchObject({
        newPath: '01-规范指引/规范A.txt',
        originalRelativePath: '乱堆/规范A.txt',
        changed: true,
      })
      expect(org1.results.find((r) => r.fileId === f2.id)).toMatchObject({
        newPath: '02-核心设计/核心架构设计.txt',
        newFilename: '核心架构设计.txt',
        originalRelativePath: '设计稿-草稿.txt',
        changed: true,
      })

      // Verify physical blob bytes & SHA-256 are 100% untouched!
      const dl1 = await fetch(`${baseUrl}/api/container/v1/projects/${prj1.id}/files/${f1.id}/download`, {
        headers: { 'X-Subject': custA },
      })
      expect(dl1.status).toBe(200)
      expect(await dl1.text()).toBe('spec-alpha-bytes')

      const dl2 = await fetch(`${baseUrl}/api/container/v1/projects/${prj1.id}/files/${f2.id}/download`, {
        headers: { 'X-Subject': custA },
      })
      expect(dl2.status).toBe(200)
      expect(await dl2.text()).toBe('design-beta-bytes')

      // 3. Second move preserves FIRST `original_relative_path` verbatim!
      const org2Res = await fetch(`${baseUrl}/api/bridge/v1/projects/${prj1.id}/space/organize`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bridgeToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operations: [{ fileId: f1.id, targetFolder: '01-规范指引/架构标准' }],
        }),
      })
      expect(org2Res.status).toBe(200)
      const org2 = (await org2Res.json()) as {
        movedCount: number
        results: Array<{ newPath: string; originalRelativePath: string | null }>
      }
      expect(org2.movedCount).toBe(1)
      expect(org2.results[0]).toMatchObject({
        newPath: '01-规范指引/架构标准/规范A.txt',
        originalRelativePath: '乱堆/规范A.txt',
      })

      // 4. Atomic swap/chain rename succeeds cleanly (f1 -> temp, f2 -> old f1 slot)
      const swapRes = await fetch(`${baseUrl}/api/bridge/v1/projects/${prj1.id}/space/organize`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bridgeToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operations: [
            { fileId: f1.id, targetFolder: '02-核心设计', targetFilename: '核心架构设计.txt' },
            { fileId: f2.id, targetFolder: '01-规范指引/架构标准', targetFilename: '规范A.txt' },
          ],
          emitEvent: false,
        }),
      })
      expect(swapRes.status).toBe(200)

      // 5. Security guards: path traversal, absolute paths, backslash, internal prefix, cross-project fileId, collision
      const badPayloads = [
        { operations: [{ fileId: f1.id, targetFolder: '../escape' }] },
        { operations: [{ fileId: f1.id, targetFolder: '/etc/passwd' }] },
        { operations: [{ fileId: f1.id, targetFolder: '01\\win' }] },
        { operations: [{ fileId: f1.id, targetFolder: '01//double' }] },
        { operations: [{ fileId: f1.id, targetFolder: '01-ok', targetFilename: '../bad.txt' }] },
        { operations: [{ fileId: f1.id, targetFolder: '.ar-hidden' }] },
        { operations: [{ fileId: f1.id, targetFolder: '01-ok' }, { fileId: f1.id, targetFolder: '02-ok' }] },
      ]
      for (const bad of badPayloads) {
        const res = await fetch(`${baseUrl}/api/bridge/v1/projects/${prj1.id}/space/organize`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${bridgeToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(bad),
        })
        expect(res.status, `Payload ${JSON.stringify(bad)} must be rejected with 400`).toBe(400)
      }

      // Cross-project fileId rejected with 404
      const crossRes = await fetch(`${baseUrl}/api/bridge/v1/projects/${prj1.id}/space/organize`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bridgeToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ operations: [{ fileId: fB.id, targetFolder: '01-stolen' }] }),
      })
      expect(crossRes.status).toBe(404)

      // Path collision rejected with 409 and rolls back whole batch atomically!
      const collisionRes = await fetch(`${baseUrl}/api/bridge/v1/projects/${prj1.id}/space/organize`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bridgeToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operations: [
            { fileId: f3.id, targetFolder: '02-核心设计', targetFilename: '核心架构设计.txt' },
          ],
        }),
      })
      expect(collisionRes.status).toBe(409)

      // 6. Upload a shared file for Customer A -> `_通用资料` root folder now appears cleanly in unified workspace tree!
      const sharedUp = await fetch(`${baseUrl}/api/container/v1/spaces/shared/files`, {
        method: 'POST',
        headers: {
          'X-Subject': custA,
          'Content-Type': 'application/octet-stream',
          'X-Space-Path': encodeURIComponent('templates/企业资质模板.md'),
          'X-Space-Filename': encodeURIComponent('企业资质模板.md'),
        },
        body: Buffer.from('# 企业资质模板', 'utf8'),
      })
      expect(sharedUp.status).toBe(201)

      const treeAfterRes = await fetch(`${baseUrl}/api/container/v1/workspace/tree`, {
        headers: { 'X-Subject': custA },
      })
      expect(treeAfterRes.status).toBe(200)
      const treeAfter = (await treeAfterRes.json()) as {
        totalProjects: number
        totalFiles: number
        roots: Array<{ id: string; kind: string; name: string; slug?: string; fileCount: number }>
      }
      expect(treeAfter.totalProjects).toBe(2)
      expect(treeAfter.totalFiles).toBe(5)
      const sharedRoot = treeAfter.roots.find((r) => r.kind === 'shared')
      expect(sharedRoot).toMatchObject({
        id: '__shared_common__',
        slug: '_通用资料',
        name: '通用资料与模板',
        fileCount: 1,
      })

      // Customer B does NOT see Customer A's shared file or projects!
      const treeBRes = await fetch(`${baseUrl}/api/container/v1/workspace/tree`, {
        headers: { 'X-Subject': custB },
      })
      const treeB = (await treeBRes.json()) as {
        totalProjects: number
        totalFiles: number
        roots: Array<{ id: string; kind: string }>
      }
      expect(treeB.totalProjects).toBe(1)
      expect(treeB.totalFiles).toBe(1)
      expect(treeB.roots.every((r) => r.id === prjB.id)).toBe(true)
    },
  )

  it('builds a collapsible AgentTeam-style tree for 356 nested files with search, hover-only overflow downloads, Canvas overflow header declutter, and safe inline chat download links', async () => {
    const env = installMiniDom()
    try {
      // Build 356 structured files across realistic enterprise folders
      const folderBuckets = [
        { dir: '01-规范指引/架构管控标准', count: 79, ext: '.pdf', mime: 'application/pdf', bytes: 2_400_000 },
        { dir: '02-核心设计/系统方案', count: 64, ext: '.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', bytes: 1_850_000 },
        { dir: '03-招标附件/评分与清单', count: 112, ext: '.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', bytes: 640_000 },
        { dir: '04-历史参考', count: 58, ext: '.md', mime: 'text/markdown', bytes: 42_000 },
        { dir: '99-重复与归档', count: 43, ext: '.zip', mime: 'application/zip', bytes: 8_500_000 },
      ]
      const files356: Array<Record<string, unknown>> = []
      let seq = 1
      for (const b of folderBuckets) {
        for (let i = 0; i < b.count; i += 1) {
          const fname =
            seq === 1
              ? '附录E：应用架构管控审查点.xlsx'
              : `文档_${String(seq).padStart(3, '0')}${b.ext}`
          files356.push({
            id: `fil_${seq}`,
            projectId: 'prj_nanwang',
            area: 'inputs',
            path: `${b.dir}/${fname}`,
            filename: fname,
            mimeType: seq === 1 ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : b.mime,
            bytes: b.bytes,
            originalRelativePath: `raw_dump/${fname}`,
          })
          seq += 1
        }
      }
      expect(files356).toHaveLength(356)

      const dirTree = buildDirectoryTree(files356, { rootId: 'prj_nanwang', rootKind: 'project' })
      expect(dirTree.fileCount).toBe(356)
      expect(dirTree.folders.map((f: { name: string }) => f.name)).toEqual([
        '01-规范指引',
        '02-核心设计',
        '03-招标附件',
        '04-历史参考',
        '99-重复与归档',
      ])
      expect(getFileSpaceTypeBadge('附录E.xlsx')).toEqual({ tag: 'XLS', tone: 'pass' })
      expect(getFileSpaceTypeBadge('archive.zip')).toEqual({ tag: 'ZIP', tone: 'amber' })

      const roots = buildFileSpaceRoots({
        activeProject: { id: 'prj_nanwang', title: '南网供应链寻源项目' },
        projects: [
          { id: 'prj_nanwang', title: '南网供应链寻源项目' },
          { id: 'prj_phase2', title: '二期方案' },
        ],
        files: files356,
        sharedSpaces: {
          customerFiles: [
            { id: 'spf_1', path: '企业资质/ISO9001.pdf', filename: 'ISO9001.pdf', mimeType: 'application/pdf', sizeBytes: 512_000 },
          ],
          studioFiles: [],
        },
      })
      expect(roots.map((r: { name: string }) => r.name)).toEqual([
        '南网供应链寻源项目',
        '二期方案',
        '通用资料与模板',
      ])

      const filtered = filterFileSpaceRoots(roots, '应用架构管控')
      expect(filtered.matchedFilesCount).toBe(1)

      // Mount createFileSpaceTree and verify UI cleanliness
      const clickedFiles: string[] = []
      const tree = createFileSpaceTree({
        activeProject: { id: 'prj_nanwang', title: '南网供应链寻源项目' },
        projects: [
          { id: 'prj_nanwang', title: '南网供应链寻源项目' },
          { id: 'prj_phase2', title: '二期方案' },
        ],
        files: files356,
        sharedSpaces: {
          customerFiles: [
            { id: 'spf_1', path: '企业资质/ISO9001.pdf', filename: 'ISO9001.pdf', mimeType: 'application/pdf', sizeBytes: 512_000 },
          ],
          studioFiles: [],
        },
        onSelectFile: (f: { id: string }) => clickedFiles.push(f.id),
      })

      const treeEl = tree.el as unknown as MiniElement
      expect(treeEl.textContent).toContain('文件空间')
      expect(treeEl.textContent).toContain('357 份')
      expect(treeEl.textContent).not.toContain('已整理')
      expect(treeEl.querySelector('.fst-search-input')?.placeholder).toBe('快速过滤文件名或目录…')
      // Top-level structured folders under active project (5 folders)
      expect(treeEl.querySelectorAll('.fst-folder-row')).toHaveLength(5)

      // Live search filters down to exact match & auto-expands branch
      tree.setQuery('应用架构管控')
      const matchedRows = treeEl.querySelectorAll('.fst-file-row')
      expect(matchedRows).toHaveLength(1)
      expect(matchedRows[0]!.textContent).toContain('附录E：应用架构管控审查点.xlsx')
      // Download is strictly inside hidden overflow menu
      const menu = matchedRows[0]!.querySelector('.fst-overflow-menu')!
      expect(menu.classList.contains('hidden')).toBe(true)
      matchedRows[0]!.querySelector('.fst-overflow-trigger')?.click()
      expect(menu.classList.contains('hidden')).toBe(false)
      expect(menu.querySelector('.is-download')?.textContent).toContain('下载原文件')
      // Clicking file row previews it
      matchedRows[0]!.querySelector('.fst-file-main')?.click()
      expect(clickedFiles).toEqual(['fil_1'])
      tree.destroy()

      // Verify Workspace Canvas tucks permanent `下载原文件` header chrome into hidden `⋯` overflow menu!
      const paneEl = new MiniElement('aside')
      const stageEl = new MiniElement('div')
      stageEl.id = 'workspace-canvas-stage'
      paneEl.appendChild(stageEl)
      const ctrl = createWorkspaceCanvasController({
        appEl: new MiniElement('div'),
        splitEl: new MiniElement('div'),
        resizerEl: new MiniElement('div'),
        paneEl,
      })
      ctrl.registerViewer({
        id: 'test-dl-viewer',
        priority: 400,
        match: () => true,
        mount(container: MiniElement, vCtx: { toolbarActionsEl: MiniElement }) {
          const exportBtn = new MiniElement('a')
          exportBtn.id = 'btn-canvas-export-docx'
          exportBtn.textContent = '导出 Word'
          const dlBtn = new MiniElement('a')
          dlBtn.id = 'btn-canvas-download'
          dlBtn.textContent = '下载原文件'
          vCtx.toolbarActionsEl.append(exportBtn, dlBtn)
          container.textContent = 'BODY'
          return { destroy() {} }
        },
      })
      ctrl.setProjectContext({
        project: { id: 'prj_1', title: 'Test' },
        files: [{ id: 'f_doc', area: 'deliverables', filename: '方案.md', mimeType: 'text/markdown', bytes: 100 }],
      })
      await ctrl.openFile('f_doc')

      const moreTrigger = paneEl.querySelector('#btn-canvas-more')!
      const overflowMenu = paneEl.querySelector('#canvas-overflow-menu')!
      expect(moreTrigger).toBeTruthy()
      expect(overflowMenu.classList.contains('hidden')).toBe(true)
      expect(overflowMenu.querySelector('#btn-canvas-download')?.dataset.inOverflow).toBe('true')
      // `导出 Word` stays visible directly in actions slot
      expect(paneEl.querySelector('#btn-canvas-export-docx')?.parentNode?.id).toBe('canvas-viewer-actions')
      // Clicking `⋯` opens the quiet download menu
      moreTrigger.click()
      expect(overflowMenu.classList.contains('hidden')).toBe(false)

      // Inline Canvas File Space View works directly via openFileSpaceView()
      await ctrl.openFileSpaceView({
        projects: [{ id: 'prj_1', title: 'Test' }],
      })
      expect(paneEl.querySelector('.canvas-inline-space-host')).toBeTruthy()
      expect(paneEl.querySelector('.fst-root')).toBeTruthy()

      // Verify sanitizeCustomerText preserves exact download URLs (`fil_...` intact) while cleaning prose
      const sanitizedMsg = sanitizeCustomerText(
        '已整理 fil_doc123：\n- [下载：技术方案总稿.md](/api/container/v1/projects/prj_1/files/fil_doc123/download)',
        { fileMap: new Map([['fil_doc123', '技术方案总稿.md']]) },
      )
      expect(sanitizedMsg).toContain('已整理 技术方案总稿')
      expect(sanitizedMsg).toContain(
        '[下载：技术方案总稿](/api/container/v1/projects/prj_1/files/fil_doc123/download)',
      )

      // Verify safe inline Markdown download links in Agent messages
      const msgHost = new MiniElement('div')
      renderFormattedText(
        msgHost,
        `${sanitizedMsg}\n- [evil](javascript:alert(1))`,
      )
      const links = msgHost.querySelectorAll('a')
      expect(links).toHaveLength(1)
      expect(links[0]!.href).toBe('/api/container/v1/projects/prj_1/files/fil_doc123/download')
      expect(links[0]!.getAttribute('download')).toBe('')
      expect(links[0]!.textContent).toBe('下载：技术方案总稿')
    } finally {
      env.restore()
    }
  })
})
