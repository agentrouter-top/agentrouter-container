import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { build } from 'esbuild'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AudiencePersonaCardSchema as BridgeAudiencePersonaSchema,
  DocCiFileConfigSchema as BridgeDocCiConfigSchema,
  VaultLinksFileSchema as BridgeVaultLinksSchema,
} from '@agentrouter-top/agent-bridge'
import { AuthService } from '../server/auth.ts'
import { loadRuntimeConfig } from '../server/config.ts'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import { createContainerRuntimeServer } from '../server/http.ts'
import { SandboxStorage } from '../server/storage.ts'
import { ContainerStore } from '../server/store.ts'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV5DocGovernanceController } from '../web/features/v5-doc-governance/index.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { state, syncChatAndPreviewProject } from '../web/modules/state.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..', 'web')

interface RuntimeHarness {
  baseUrl: string
  bridgeToken: string
  store: ContainerStore
  cleanup: () => Promise<void>
}

async function createRuntimeHarness(): Promise<RuntimeHarness> {
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const rawConn = socketServer.getServerConn()
  const port = rawConn.match(/:(\d+)$/)?.[1]
  if (!port) throw new Error(`Unexpected PGLiteSocketServer conn: ${rawConn}`)
  const databaseUrl = `postgres://postgres@127.0.0.1:${port}/postgres`

  const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-doc-gov-'))
  const bridgeToken = 'ar_brg_doc_gov_test'
  const config = loadRuntimeConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    DATABASE_URL: databaseUrl,
    STORAGE_DIR: storageDir,
    BRIDGE_TOKEN: bridgeToken,
    AUTH_MODE: 'dev_header',
    AI_ACCESS_GATE_MODE: 'open',
    SSE_POLL_INTERVAL_MS: '60',
  })
  const pool = createDatabasePool(databaseUrl)
  await bootstrapSchema(pool)
  const storage = new SandboxStorage(storageDir)
  await storage.ensureWritable()
  const store = new ContainerStore({
    pool,
    storage,
    container: config.container,
    deliveryReleaseMode: config.deliveryReleaseMode,
    operatorSubjects: config.operatorSubjects,
  })
  const auth = new AuthService(config)
  const srv = createContainerRuntimeServer({ config, store, auth })
  const baseUrl = await srv.start()

  return {
    baseUrl,
    bridgeToken,
    store,
    cleanup: async () => {
      await srv.stop({ maxDrainMs: 200 }).catch(() => {})
      await pool.end().catch(() => {})
      await socketServer.stop().catch(() => {})
      await pglite.close().catch(() => {})
      await rm(storageDir, { recursive: true, force: true }).catch(() => {})
    },
  }
}

function customerHeaders(subject: string, name = '测试用户'): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-subject': subject,
    'x-subject-name': encodeURIComponent(name),
  }
}

async function createCustomerProject(baseUrl: string, subject: string, title: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/container/v1/projects`, {
    method: 'POST',
    headers: customerHeaders(subject),
    body: JSON.stringify({ title, workflowMode: 'direct' }),
  })
  expect(res.status).toBe(201)
  const data = (await res.json()) as { project: { id: string } }
  return data.project.id
}

async function writeProjectDoc(
  store: ContainerStore,
  projectId: string,
  area: 'inputs' | 'working' | 'deliverables',
  relPath: string,
  content: string,
) {
  const filename = relPath.split('/').pop() || 'doc.md'
  return store.writeCloudSpaceTextFile(
    projectId,
    'test-agent',
    {
      area,
      path: relPath,
      filename,
      mimeType: filename.endsWith('.json') ? 'application/json; charset=utf-8' : 'text/markdown; charset=utf-8',
      content,
      emitFileUpdatedEvent: false,
    },
    5 * 1024 * 1024,
  )
}

// ---- Lightweight DOM Harness for Web UI Drawer & Pill Tests ----------------------------------------------

class MiniText {
  nodeType = 3
  textContent: string
  parentNode: MiniEl | null = null
  constructor(t: string) {
    this.textContent = String(t)
  }
}

class MiniEl {
  nodeType = 1
  tagName: string
  id = ''
  type = ''
  value = ''
  checked = false
  disabled = false
  placeholder = ''
  title = ''
  attrs = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  childNodes: Array<MiniEl | MiniText> = []
  parentNode: MiniEl | null = null
  private cls = new Set<string>()
  private ls = new Map<string, Array<(e: unknown) => void>>()

  constructor(tag = 'DIV') {
    this.tagName = tag.toUpperCase()
  }
  get className() {
    return [...this.cls].join(' ')
  }
  set className(v: string) {
    this.cls = new Set(String(v || '').split(/\s+/).filter(Boolean))
  }
  classList = {
    add: (...t: string[]) => t.forEach((x) => x && this.cls.add(x)),
    remove: (...t: string[]) => t.forEach((x) => this.cls.delete(x)),
    toggle: (t: string, f?: boolean) => {
      const n = f !== undefined ? Boolean(f) : !this.cls.has(t)
      if (n) this.cls.add(t)
      else this.cls.delete(t)
      return n
    },
    contains: (t: string) => this.cls.has(t),
  }
  get children(): MiniEl[] {
    return this.childNodes.filter((n): n is MiniEl => n.nodeType === 1)
  }
  get firstChild(): MiniEl | MiniText | null {
    return this.childNodes[0] ?? null
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('')
  }
  set textContent(v: string) {
    this.childNodes = []
    if (v !== undefined && v !== null && String(v).length > 0) {
      const t = new MiniText(String(v))
      t.parentNode = this
      this.childNodes.push(t)
    }
  }
  appendChild<T extends MiniEl | MiniText>(n: T): T {
    if (n.parentNode) {
      const i = n.parentNode.childNodes.indexOf(n)
      if (i >= 0) n.parentNode.childNodes.splice(i, 1)
    }
    n.parentNode = this
    this.childNodes.push(n)
    return n
  }
  insertBefore<T extends MiniEl | MiniText>(n: T, ref: MiniEl | MiniText | null): T {
    if (!ref) return this.appendChild(n)
    const idx = this.childNodes.indexOf(ref)
    if (idx < 0) return this.appendChild(n)
    if (n.parentNode) {
      const oldIdx = n.parentNode.childNodes.indexOf(n)
      if (oldIdx >= 0) n.parentNode.childNodes.splice(oldIdx, 1)
    }
    n.parentNode = this
    this.childNodes.splice(idx, 0, n)
    return n
  }
  removeChild<T extends MiniEl | MiniText>(n: T): T {
    const i = this.childNodes.indexOf(n)
    if (i >= 0) {
      this.childNodes.splice(i, 1)
      n.parentNode = null
    }
    return n
  }
  remove() {
    this.parentNode?.removeChild(this)
  }
  setAttribute(name: string, val: string) {
    const k = name.toLowerCase()
    const s = String(val)
    this.attrs.set(k, s)
    if (k === 'id') this.id = s
    else if (k === 'class') this.className = s
    else if (k === 'type') this.type = s
    else if (k === 'value') this.value = s
    else if (k.startsWith('data-')) {
      this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] = s
    }
  }
  getAttribute(name: string): string | null {
    const k = name.toLowerCase()
    if (k === 'id') return this.id || null
    if (k === 'class') return this.className || null
    return this.attrs.get(k) ?? null
  }
  addEventListener(t: string, fn: (e: unknown) => void) {
    this.ls.set(t, [...(this.ls.get(t) ?? []), fn])
  }
  removeEventListener(t: string, fn: (e: unknown) => void) {
    this.ls.set(t, (this.ls.get(t) ?? []).filter((x) => x !== fn))
  }
  dispatchEvent(evt: Record<string, unknown>) {
    const e = {
      target: this,
      currentTarget: this,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true
      },
      stopPropagation() {},
      stopImmediatePropagation() {},
      ...evt,
    }
    for (const fn of [...(this.ls.get(String(evt.type || '')) ?? [])]) fn(e)
    return !e.defaultPrevented
  }
  click() {
    if (!this.disabled) this.dispatchEvent({ type: 'click' })
  }
  querySelectorAll(sel: string): MiniEl[] {
    const s = sel.trim()
    const out: MiniEl[] = []
    const hit = (el: MiniEl) => {
      if (s.startsWith('#')) return el.id === s.slice(1)
      if (s.startsWith('.')) return el.classList.contains(s.slice(1))
      if (s.startsWith('[')) {
        const m = s.match(/^\[([^=\]]+)="([^"]*)"\]$/)
        if (!m) return false
        const attrKey = m[1]!
        if (attrKey.startsWith('data-')) {
          const camel = attrKey.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
          return el.dataset[camel] === m[2]
        }
        return el.getAttribute(attrKey) === m[2]
      }
      return el.tagName === s.toUpperCase()
    }
    const walk = (n: MiniEl) => {
      for (const c of n.children) {
        if (hit(c)) out.push(c)
        walk(c)
      }
    }
    walk(this)
    return out
  }
  querySelector(sel: string): MiniEl | null {
    return this.querySelectorAll(sel)[0] ?? null
  }
}

function createDomEnv() {
  const body = new MiniEl('BODY')
  const subbarHost = new MiniEl('DIV')
  subbarHost.id = 'v5-shell-subbar-host'
  const ribbonRight = new MiniEl('DIV')
  ribbonRight.className = 'v5-canvas-ribbon-right'
  const artifactsBtn = new MiniEl('BUTTON')
  artifactsBtn.id = 'v5-btn-artifacts-entry'
  const verChip = new MiniEl('BUTTON')
  verChip.id = 'v5-subbar-ver-chip'
  ribbonRight.appendChild(artifactsBtn)
  ribbonRight.appendChild(verChip)
  subbarHost.appendChild(ribbonRight)
  body.appendChild(subbarHost)

  const winListeners = new Map<string, Array<(e: unknown) => void>>()
  const dispatchedEvents: Array<{ type: string; detail?: unknown }> = []
  const doc = {
    body,
    createElement: (t: string) => new MiniEl(t),
    createElementNS: (_ns: string, t: string) => new MiniEl(t),
    createTextNode: (t: string) => new MiniText(t),
    getElementById: (id: string) => body.querySelector(`#${id}`),
    querySelector: (s: string) => body.querySelector(s),
    querySelectorAll: (s: string) => body.querySelectorAll(s),
  }
  const win = {
    document: doc,
    addEventListener: (t: string, fn: (e: unknown) => void) => {
      winListeners.set(t, [...(winListeners.get(t) ?? []), fn])
    },
    removeEventListener: (t: string, fn: (e: unknown) => void) => {
      winListeners.set(t, (winListeners.get(t) ?? []).filter((x) => x !== fn))
    },
    dispatchEvent: (evt: { type: string; detail?: unknown }) => {
      dispatchedEvents.push(evt)
      for (const fn of [...(winListeners.get(evt.type) ?? [])]) fn(evt)
      return true
    },
  }
  return { doc, win, body, ribbonRight, dispatchedEvents }
}

describe('XuZhang Studio Document Governance & Audience Persona API + UI', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    vi.restoreAllMocks()
    state.activeSpace = 'repo'
    syncChatAndPreviewProject({ project: null, files: [] })
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it('1. GET/PUT /doc-governance returns graceful defaults, validates strictly, persists atomically & stays 100% schema-compatible with PR #135', async () => {
    const h = await createRuntimeHarness()
    cleanups.push(h.cleanup)

    const subject = 'usr_gov_alpha'
    const projectId = await createCustomerProject(h.baseUrl, subject, '智慧园区升级方案')

    // Graceful defaults before any governance files exist
    const initRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${projectId}/doc-governance`, {
      headers: customerHeaders(subject),
    })
    expect(initRes.status).toBe(200)
    const initSnap = (await initRes.json()) as Record<string, any>
    expect(initSnap.projectId).toBe(projectId)
    expect(initSnap.configured).toEqual({
      docCi: false,
      docProject: false,
      audiencePersona: false,
      vaultLinks: false,
    })
    expect(initSnap.lastCiRun).toBeNull()
    expect(Array.isArray(initSnap.docCi.rules)).toBe(true)

    // Strict Zod & path-traversal rejection
    const traversalRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${projectId}/doc-governance`, {
      method: 'PUT',
      headers: customerHeaders(subject),
      body: JSON.stringify({
        docCi: {
          version: 1,
          targets: ['../secrets/env.txt'],
          rules: [],
        },
      }),
    })
    expect(traversalRes.status).toBe(400)

    const invalidRuleRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${projectId}/doc-governance`, {
      method: 'PUT',
      headers: customerHeaders(subject),
      body: JSON.stringify({
        docCi: {
          version: 1,
          rules: [{ type: 'unknown_rule_xyz', severity: 'error', enabled: true, options: {} }],
        },
      }),
    })
    expect(invalidRuleRes.status).toBe(400)

    // Cross-tenant access blocked with 403
    const forbiddenRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${projectId}/doc-governance`, {
      headers: customerHeaders('usr_other_tenant'),
    })
    expect(forbiddenRes.status).toBe(403)

    // Seed an existing doc-project.json with modular sources & facts to prove non-destructive merge
    await writeProjectDoc(
      h.store,
      projectId,
      'working',
      'doc-project.json',
      JSON.stringify({
        version: 1,
        title: '智慧园区升级方案',
        facts: { 预算上限: '480万元' },
        sources: [{ id: 's1', path: 'deliverables/proposal.md', kind: 'chapter', optional: false }],
      }),
    )

    const personaCard = {
      name: '政企评标专家组',
      targetAudience: '省级国企信息部负责人与外部评标专家',
      evaluators: ['技术评审组长', '财务合规审核员'],
      tone: '务实克制、数据支撑、零空泛口号',
      structurePreferences: ['每章先给核心结论表'],
      decisionCriteria: ['合规性零瑕疵', '可量化运维 SLA'],
      redLines: ['不得引用未正式发布内部草稿'],
      forbiddenTerms: ['赋能', '抓手'],
      allowedTerms: ['画像'],
      requiredFocusKeywords: ['SLA', '合规'],
    }

    const docCiPayload = {
      version: 1,
      prePublishGate: true,
      targets: ['deliverables/proposal.md'],
      rules: [
        { id: 'no-placeholder', type: 'no_placeholder_tokens', severity: 'error', enabled: true, options: {} },
        {
          id: 'no-dup',
          type: 'no_duplicate_blocks',
          severity: 'error',
          enabled: true,
          options: { minChars: 30, similarityThreshold: 0.85, crossFile: true },
        },
        {
          id: 'req-sec',
          type: 'required_sections',
          severity: 'error',
          enabled: true,
          options: { sections: ['执行摘要', '预算与里程碑'] },
        },
        {
          id: 'terms',
          type: 'terminology_consistency',
          severity: 'warn',
          enabled: true,
          options: {
            terms: [{ canonical: '智慧园区网络平台', forbiddenVariants: ['老园区网'] }],
            forbiddenTerms: ['颠覆性'],
            allowedTerms: ['画像'],
          },
        },
        {
          id: 'nums',
          type: 'numeric_consistency',
          severity: 'error',
          enabled: true,
          options: { facts: { 预算上限: '480万元' }, autoDetectContradictions: true },
        },
        {
          id: 'vault-refs',
          type: 'vault_ref_integrity',
          severity: 'error',
          enabled: true,
          options: { forbidDraftCitation: true, verifyLocalSnapshot: true },
        },
        {
          id: 'persona',
          type: 'audience_persona_check',
          severity: 'warn',
          enabled: true,
          options: { requirePersonaCard: true, enforceForbiddenTerms: true, enforceRequiredKeywords: true },
        },
        {
          id: 'no-watermark',
          type: 'custom_regex',
          severity: 'warn',
          enabled: true,
          options: { pattern: '内部草稿', mode: 'forbid', message: '交付正文不得保留内部草稿字样' },
        },
      ],
    }

    const snapText = '第4.2条要求核心数据全量加密落盘。'
    const snapSha = createHash('sha256').update(snapText, 'utf8').digest('hex')
    await writeProjectDoc(h.store, projectId, 'working', 'refs/iso-27001.md', snapText)

    const vaultLinksPayload = {
      version: 1,
      links: [
        {
          id: 'iso-27001',
          title: '信息安全管理制度 V3.2',
          vaultScope: 'shared_customer',
          version: 'v3.2',
          authority: 'official_issued',
          readOnly: true,
          sha256: snapSha,
          localSnapshotPath: 'refs/iso-27001.md',
        },
        {
          id: 'draft-pricing',
          title: '内部未定稿报价草稿',
          vaultScope: 'shared_customer',
          authority: 'internal_draft',
          readOnly: true,
        },
      ],
    }

    const putRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${projectId}/doc-governance`, {
      method: 'PUT',
      headers: customerHeaders(subject),
      body: JSON.stringify({
        docCi: docCiPayload,
        audiencePersona: personaCard,
        vaultLinks: vaultLinksPayload,
      }),
    })
    expect(putRes.status).toBe(200)
    const putData = (await putRes.json()) as Record<string, any>
    expect(putData.snapshot.configured).toEqual({
      docCi: true,
      docProject: true,
      audiencePersona: true,
      vaultLinks: true,
    })
    // Preserved existing modular sources & facts on doc-project.json!
    expect(putData.snapshot.docProject.sources).toHaveLength(1)
    expect(putData.snapshot.docProject.facts['预算上限']).toBe('480万元')
    expect(putData.snapshot.vaultLinks.links[0].snapshotExists).toBe(true)
    expect(putData.snapshot.vaultLinks.links[0].snapshotShaMatches).toBe(true)

    // Cross-package PR #135 schema parity proof!
    expect(() => BridgeDocCiConfigSchema.parse(putData.snapshot.docCi)).not.toThrow()
    expect(() => BridgeAudiencePersonaSchema.parse(putData.snapshot.audiencePersona)).not.toThrow()
    expect(() => BridgeVaultLinksSchema.parse(vaultLinksPayload)).not.toThrow()
  })

  it('2. POST /doc-governance/run-ci executes all 8 deterministic rules, resolves fileId & caches lastCiRun', async () => {
    const h = await createRuntimeHarness()
    cleanups.push(h.cleanup)

    const subject = 'usr_ci_runner'
    const projectId = await createCustomerProject(h.baseUrl, subject, '多规则质检验证项目')

    const duplicateParagraph =
      '本方案基于双活核心交换架构与零信任边界隔离策略实现全园区高可用网络接入服务与统一安全审计管理。'

    const docWrite = await writeProjectDoc(
      h.store,
      projectId,
      'deliverables',
      'proposal.md',
      [
        '# 一、执行摘要',
        '',
        duplicateParagraph,
        '',
        '本方案预算上限：520万元，同时引用了老园区网的历史设计并强调全面赋能业务增长。',
        '依据 ref://vault/draft-memo 和 ref://vault/nonexistent-ref 形成初步测算（TODO 补齐明细）。',
        '此处仍残留内部草稿标注。',
        '',
        '## 二、重复验证',
        '',
        duplicateParagraph,
      ].join('\n'),
    )

    await fetch(`${h.baseUrl}/api/container/v1/projects/${projectId}/doc-governance`, {
      method: 'PUT',
      headers: customerHeaders(subject),
      body: JSON.stringify({
        audiencePersona: {
          name: '国企评审组',
          targetAudience: '信息化主管与专家组',
          evaluators: ['技术专家'],
          decisionCriteria: ['预算口径一致'],
          redLines: ['不引用内部草稿'],
          forbiddenTerms: ['赋能'],
          requiredFocusKeywords: ['SLA'],
        },
        vaultLinks: {
          version: 1,
          links: [
            {
              id: 'draft-memo',
              title: '未发布测算草稿',
              vaultScope: 'shared_customer',
              authority: 'internal_draft',
              readOnly: true,
            },
          ],
        },
        docCi: {
          version: 1,
          prePublishGate: true,
          targets: ['deliverables/proposal.md'],
          rules: [
            { id: 'r-ph', type: 'no_placeholder_tokens', severity: 'error', enabled: true, options: {} },
            {
              id: 'r-dup',
              type: 'no_duplicate_blocks',
              severity: 'error',
              enabled: true,
              options: { minChars: 30, similarityThreshold: 0.85 },
            },
            {
              id: 'r-sec',
              type: 'required_sections',
              severity: 'error',
              enabled: true,
              options: { sections: ['执行摘要', '运维SLA'] },
            },
            {
              id: 'r-term',
              type: 'terminology_consistency',
              severity: 'warn',
              enabled: true,
              options: { terms: [{ canonical: '智慧园区网', forbiddenVariants: ['老园区网'] }] },
            },
            {
              id: 'r-num',
              type: 'numeric_consistency',
              severity: 'error',
              enabled: true,
              options: { facts: { 预算上限: '480万元' } },
            },
            {
              id: 'r-vault',
              type: 'vault_ref_integrity',
              severity: 'error',
              enabled: true,
              options: { forbidDraftCitation: true },
            },
            {
              id: 'r-persona',
              type: 'audience_persona_check',
              severity: 'warn',
              enabled: true,
              options: { requirePersonaCard: true, enforceForbiddenTerms: true, enforceRequiredKeywords: true },
            },
            {
              id: 'r-regex',
              type: 'custom_regex',
              severity: 'warn',
              enabled: true,
              options: { pattern: '内部草稿', mode: 'forbid', message: '请移除内部草稿字样' },
            },
          ],
        },
      }),
    })

    const runRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${projectId}/doc-governance/run-ci`, {
      method: 'POST',
      headers: customerHeaders(subject),
      body: JSON.stringify({}),
    })
    expect(runRes.status).toBe(200)
    const report = (await runRes.json()) as Record<string, any>
    expect(report.passed).toBe(false)
    expect(report.blocked).toBe(true)
    expect(report.rulesExecuted).toHaveLength(8)
    expect(report.errorCount).toBeGreaterThanOrEqual(5)
    expect(report.warnCount).toBeGreaterThanOrEqual(3)

    const hitRules = new Set(report.findings.map((f: any) => f.rule))
    expect(hitRules.has('no_placeholder_tokens')).toBe(true)
    expect(hitRules.has('no_duplicate_blocks')).toBe(true)
    expect(hitRules.has('required_sections')).toBe(true)
    expect(hitRules.has('terminology_consistency')).toBe(true)
    expect(hitRules.has('numeric_consistency')).toBe(true)
    expect(hitRules.has('vault_ref_integrity')).toBe(true)
    expect(hitRules.has('audience_persona_check')).toBe(true)
    expect(hitRules.has('custom_regex')).toBe(true)

    // Every document finding resolves exact fileId + Chinese actionable suggestion
    const placeholderFinding = report.findings.find((f: any) => f.rule === 'no_placeholder_tokens')
    expect(placeholderFinding.fileId).toBe(docWrite.file.id)
    expect(placeholderFinding.suggestion.length).toBeGreaterThan(5)

    // Cached lastCiRun is returned automatically on subsequent GET
    const afterGet = await fetch(`${h.baseUrl}/api/container/v1/projects/${projectId}/doc-governance`, {
      headers: customerHeaders(subject),
    })
    const afterSnap = (await afterGet.json()) as Record<string, any>
    expect(afterSnap.lastCiRun).not.toBeNull()
    expect(afterSnap.lastCiRun.errorCount).toBe(report.errorCount)
    expect(afterSnap.lastCiRun.warnCount).toBe(report.warnCount)
  })

  it('3. GET/POST/DELETE /vault/audience-personas persists reusable templates in Personal Vault and applies cleanly to another project', async () => {
    const h = await createRuntimeHarness()
    cleanups.push(h.cleanup)

    const alice = 'usr_alice_vault'
    const bob = 'usr_bob_vault'

    const createRes = await fetch(`${h.baseUrl}/api/container/v1/vault/audience-personas`, {
      method: 'POST',
      headers: customerHeaders(alice),
      body: JSON.stringify({
        title: '省级财政评审委员会',
        tags: ['政府采购', '标书'],
        persona: {
          name: '省级财政评审委员会',
          targetAudience: '财政厅评审专家与采购人代表',
          evaluators: ['商务评审组长', '技术评审专家'],
          tone: '严谨规范、逐条响应',
          decisionCriteria: ['评分点全覆盖', '预算测算无缺口'],
          redLines: ['严禁出现未响应废标条款'],
          forbiddenTerms: ['抓手'],
          requiredFocusKeywords: ['预算', '合规'],
        },
      }),
    })
    expect(createRes.status).toBe(201)
    const created = ((await createRes.json()) as { persona: Record<string, any> }).persona
    expect(created.id).toMatch(/^vit_/)
    expect(created.tags).toContain('audience_persona')

    // Alice sees her saved template; Bob does NOT
    const aliceListRes = await fetch(`${h.baseUrl}/api/container/v1/vault/audience-personas`, {
      headers: customerHeaders(alice),
    })
    const aliceList = ((await aliceListRes.json()) as { personas: any[] }).personas
    expect(aliceList).toHaveLength(1)
    expect(aliceList[0].title).toBe('省级财政评审委员会')

    const bobListRes = await fetch(`${h.baseUrl}/api/container/v1/vault/audience-personas`, {
      headers: customerHeaders(bob),
    })
    expect(((await bobListRes.json()) as { personas: any[] }).personas).toHaveLength(0)

    // Bob cannot delete Alice's template
    const bobDelRes = await fetch(`${h.baseUrl}/api/container/v1/vault/audience-personas/${created.id}`, {
      method: 'DELETE',
      headers: customerHeaders(bob),
    })
    expect(bobDelRes.status).toBe(403)

    // Apply Alice's Vault template to a brand-new second project with one PUT
    const project2 = await createCustomerProject(h.baseUrl, alice, '第二期财政信息化投标')
    const applyRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${project2}/doc-governance`, {
      method: 'PUT',
      headers: customerHeaders(alice),
      body: JSON.stringify({ audiencePersona: aliceList[0].persona }),
    })
    expect(applyRes.status).toBe(200)
    const appliedSnap = ((await applyRes.json()) as { snapshot: Record<string, any> }).snapshot
    expect(appliedSnap.audiencePersona.name).toBe('省级财政评审委员会')
    expect(appliedSnap.audiencePersona.requiredFocusKeywords).toEqual(['预算', '合规'])

    // Alice can cleanly delete her own template
    const aliceDelRes = await fetch(`${h.baseUrl}/api/container/v1/vault/audience-personas/${created.id}`, {
      method: 'DELETE',
      headers: customerHeaders(alice),
    })
    expect(aliceDelRes.status).toBe(200)
  })

  it('4. Studio Web UI mounts status pill, opens 3-tab drawer, applies starter pack, imports Vault persona & jumps to clickable findings', async () => {
    // Craft & hygiene invariants (<=800 lines, 0 backdrop-filter, 0 innerHTML, 0 forbidden terms, clean esbuild)
    const webFiles = [
      'features/v5-doc-governance/api-doc-governance.js',
      'features/v5-doc-governance/doc-governance-presets.js',
      'features/v5-doc-governance/doc-governance-tabs.js',
      'features/v5-doc-governance/doc-governance-drawer.js',
      'features/v5-doc-governance/index.js',
      'styles/features/v5-doc-governance/index.css',
    ]
    const bannedPatterns = [/backdrop-filter/i, /\.innerHTML\s*=/, /\.outerHTML\s*=/, /沙箱/]
    for (const rel of webFiles) {
      const src = await readFile(path.join(WEB_DIR, rel), 'utf8')
      expect(src.split('\n').length, `${rel} exceeds 800 lines`).toBeLessThanOrEqual(800)
      for (const re of bannedPatterns) {
        expect(re.test(src), `${rel} matched banned pattern ${re}`).toBe(false)
      }
      if (rel.endsWith('.css')) expect(src.endsWith('\n')).toBe(true)
    }

    const bundleRes = await build({
      entryPoints: [path.join(WEB_DIR, 'features/v5-doc-governance/index.js')],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      write: false,
      outdir: 'out',
    })
    expect(bundleRes.errors).toEqual([])

    const env = createDomEnv()
    syncChatAndPreviewProject({
      project: { id: 'prj_ui_1', title: '智慧政务交付案' },
      files: [{ id: 'fil_prop_1', area: 'deliverables', path: 'proposal.md', filename: 'proposal.md' }],
    })
    state.activeSpace = 'repo'

    let currentSnap: Record<string, any> = {
      projectId: 'prj_ui_1',
      configured: { docCi: false, docProject: false, audiencePersona: false, vaultLinks: false },
      paths: { docCi: null, docProject: null, audiencePersona: null, vaultLinks: null },
      docCi: { version: 1, prePublishGate: false, targets: [], rules: [] },
      docProject: null,
      audiencePersona: null,
      vaultLinks: {
        version: 1,
        links: [
          {
            id: 'std-1',
            title: '安全规范 V2',
            vaultScope: 'shared_customer',
            authority: 'official_issued',
            readOnly: true,
            snapshotExists: true,
            snapshotShaMatches: true,
          },
        ],
      },
      availableDocuments: [
        { fileId: 'fil_prop_1', area: 'deliverables', path: 'deliverables/proposal.md', filename: 'proposal.md', bytes: 500, updatedAt: '2026-12-28T00:00:00Z' },
      ],
      lastCiRun: null,
    }

    const fetchMock = vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method || 'GET'
      if (url === '/api/container/v1/projects/prj_ui_1/doc-governance' && method === 'GET') {
        return { ok: true, status: 200, json: async () => currentSnap }
      }
      if (url === '/api/container/v1/projects/prj_ui_1/doc-governance' && method === 'PUT') {
        const body = JSON.parse(init?.body || '{}')
        currentSnap = {
          ...currentSnap,
          configured: { ...currentSnap.configured, docCi: true, audiencePersona: Boolean(body.audiencePersona) },
          docCi: body.docCi ?? currentSnap.docCi,
          audiencePersona: body.audiencePersona ?? currentSnap.audiencePersona,
        }
        return { ok: true, status: 200, json: async () => ({ snapshot: currentSnap, writtenFiles: ['working/.docci.json'] }) }
      }
      if (url === '/api/container/v1/projects/prj_ui_1/doc-governance/run-ci' && method === 'POST') {
        const report = {
          passed: false,
          ok: false,
          blocked: true,
          failOnWarn: false,
          configLoaded: true,
          configPath: 'working/.docci.json',
          errorCount: 1,
          warnCount: 0,
          summary: { errors: 1, warnings: 0, total: 1 },
          filesChecked: ['deliverables/proposal.md'],
          rulesExecuted: ['no-placeholder-tokens'],
          findings: [
            {
              ruleId: 'no-placeholder-tokens',
              rule: 'no_placeholder_tokens',
              severity: 'error',
              file: 'deliverables/proposal.md',
              fileId: 'fil_prop_1',
              line: 14,
              message: '检测到未替换占位符：「TODO」',
              suggestion: '请补齐正文并移除 TODO',
              snippet: 'TODO 补充预算明细',
            },
          ],
          durationMs: 4,
          ranAt: '2026-12-28T19:55:00.000Z',
        }
        currentSnap = { ...currentSnap, lastCiRun: report }
        return { ok: true, status: 200, json: async () => report }
      }
      if (url === '/api/container/v1/vault/audience-personas' && method === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            personas: [
              {
                id: 'vit_tpl_1',
                profileId: 'vpf_1',
                title: '国企评审专家模板',
                summary: '务实克制',
                tags: ['audience_persona'],
                persona: {
                  name: '国企评审专家模板',
                  targetAudience: '国企信息部评审专家',
                  evaluators: ['技术组长'],
                  tone: '务实克制',
                  decisionCriteria: ['合规零瑕疵'],
                  redLines: ['严禁虚标'],
                  forbiddenTerms: ['赋能'],
                  requiredFocusKeywords: ['SLA'],
                },
              },
            ],
          }),
        }
      }
      return { ok: false, status: 404, json: async () => ({ error: { message: 'not found' } }) }
    })

    const ctrl = createV5DocGovernanceController({}, { doc: env.doc, win: env.win, fetchImpl: fetchMock })
    ctrl.mount()
    await ctrl.refreshGovernance('prj_ui_1', { force: true })

    // Pill mounted in .v5-canvas-ribbon-right BEFORE #v5-btn-artifacts-entry
    const pill = env.doc.getElementById('v5-btn-doc-governance-entry')
    expect(pill).not.toBeNull()
    expect(pill?.textContent).toContain('待配置')

    // Open drawer -> Tab 1 Persona -> Import Vault template
    await ctrl.openDrawer({ projectId: 'prj_ui_1', projectTitle: '智慧政务交付案' })
    expect(ctrl.drawer.isOpen()).toBe(true)
    expect(env.doc.getElementById('v5-docgov-modal')).not.toBeNull()

    env.doc.getElementById('v5-dg-btn-import-vault')?.click()
    await new Promise((r) => setTimeout(r, 10))
    const applyTplBtn = env.doc.querySelector('[data-apply-template-id="vit_tpl_1"]')
    expect(applyTplBtn).not.toBeNull()
    applyTplBtn?.click()
    expect((env.doc.getElementById('v5-dg-persona-name') as any)?.value).toBe('国企评审专家模板')

    // Switch to Tab 2 CI Rules -> apply "长文标书防重复" starter pack
    env.doc.getElementById('v5-docgov-tab-rules')?.click()
    const bidPackBtn = env.doc.querySelector('[data-starter-pack="bid-anti-dup"]')
    expect(bidPackBtn).not.toBeNull()
    bidPackBtn?.click()

    // Save & Run CI -> auto-switches to Tab 3 Report & updates pill to "1 项阻断"
    await ctrl.drawer.runCiNow()
    expect(ctrl.drawer.getActiveTab()).toBe('report')
    expect(env.doc.getElementById('v5-btn-doc-governance-entry')?.textContent).toContain('1 项阻断')
    expect(env.doc.querySelector('[data-vault-link-id="std-1"]')).not.toBeNull()

    // Click finding row -> closes drawer & dispatches xuzhang:canvas-focus with exact fileId + line!
    const findingBtn = env.doc.querySelector('[data-finding-index="0"]')
    expect(findingBtn).not.toBeNull()
    findingBtn?.click()
    expect(ctrl.drawer.isOpen()).toBe(false)
    const focusEvt = env.dispatchedEvents.find((e) => e.type === 'xuzhang:canvas-focus')
    expect(focusEvt).toBeDefined()
    expect((focusEvt?.detail as any)?.fileId).toBe('fil_prop_1')
    expect((focusEvt?.detail as any)?.line).toBe(14)

    ctrl.destroy()
  })
})
