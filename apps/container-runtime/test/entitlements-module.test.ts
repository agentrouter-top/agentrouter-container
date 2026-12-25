import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadContainerDefinition } from '../server/config.ts'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import { startContainerRuntime } from '../server/index.ts'
import {
  createCommerceKit,
  formatPlanCards,
  formatPlanEntitlementBadges,
  getEntitlementDecision,
  hasEntitlement,
  registerCommerceAdapters,
  requireEntitlement,
  // @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/kit/commerce-kit.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import * as billingModalMod from '../web/modules/billing-modal.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')

async function createTestDatabase(): Promise<{
  databaseUrl: string
  close: () => Promise<void>
}> {
  const externalUrl = process.env.TEST_DATABASE_URL?.trim()
  if (externalUrl) {
    const pool = createDatabasePool(externalUrl)
    await bootstrapSchema(pool)
    await pool.query(
      `TRUNCATE TABLE approval_callbacks, signal_cases, signal_deliveries,
                      telemetry_outbox, project_usage_reports, project_usage_conversations,
                      billing_member_period_usage, billing_subscriptions, user_billing_context,
                      billing_account_members, billing_accounts,
                      credit_ledger, credit_holds, credit_accounts,
                      topup_orders, customer_accounts,
                      vault_items, vault_profiles, sandbox_files,
                      space_files, project_events, projects, container_config CASCADE`,
    )
    await pool.end()
    return { databaseUrl: externalUrl, close: async () => {} }
  }
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const rawConn = socketServer.getServerConn()
  const portMatch = rawConn.match(/:(\d+)$/)
  if (!portMatch) {
    throw new Error(`Unexpected PGLiteSocketServer conn: ${rawConn}`)
  }
  const databaseUrl = `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`
  return {
    databaseUrl,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
      if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
      else process.env.PG_POOL_MAX = prevPoolMax
    },
  }
}

function extractCookie(res: Response): string {
  const raw = res.headers.get('set-cookie') ?? ''
  return raw.split(';')[0] ?? ''
}

async function registerUser(
  base: string,
  username: string,
  name: string,
): Promise<{ cookie: string; subject: string }> {
  const res = await fetch(`${base}/api/container/v1/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: 'Password123!', name }),
  })
  expect(res.status).toBe(201)
  const data = (await res.json()) as { subject: string }
  return { cookie: extractCookie(res), subject: data.subject }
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
  disabled = false
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  childNodes: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  classList = new MiniClassList()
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
  addEventListener() {}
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
  ;(globalThis as unknown as { document: unknown }).document = {
    body,
    createElement: (tag: string) => new MiniElement(tag),
    createTextNode: (txt: string) => new MiniTextNode(txt),
    getElementById: (id: string) => body.querySelector(`#${id}`),
  }
  return {
    body,
    restore: () => {
      ;(globalThis as unknown as { document: unknown }).document = prevDoc
    },
  }
}

const DEVELOPER_PLANS = [
  {
    id: 'starter_monthly',
    label: '标准月卡',
    priceCredits: 9900,
    monthlyTokens: 100_000,
    tierOrder: 1,
    summary: '个人标准协同方案',
    entitlements: {
      maxActiveProjects: 3,
      collaborationModes: ['teamwork'],
      liveTeamBoard: false,
      customExport4k: false,
      maxTeamSeats: 5,
    },
    featureHighlights: ['免单次基础费'],
  },
  {
    id: 'pro_monthly',
    label: '专家团月卡',
    priceCredits: 29900,
    monthlyTokens: 500_000,
    tierOrder: 2,
    summary: '解锁多专才专家团作战与 4K 超清导出',
    entitlements: {
      maxActiveProjects: 0, // unlimited!
      collaborationModes: ['teamwork', 'swarm'],
      liveTeamBoard: true,
      customExport4k: true,
      maxTeamSeats: 20,
    },
    featureHighlights: ['不限并行工程数', '优先专家团调度'],
  },
]

const DEVELOPER_DEFINITIONS = [
  {
    key: 'maxActiveProjects',
    kind: 'limit',
    label: '并行活跃工程',
    description: '同时保持活跃的工程上限（0 表示不限）',
    defaultValue: 1,
    unit: '个',
  },
  {
    key: 'collaborationModes',
    kind: 'enum_set',
    label: 'AI 协作模式',
    description: '支持的协作编排模式',
    defaultValue: ['teamwork'],
    valueLabels: { teamwork: '标准协同', swarm: '专家团作战' },
  },
  {
    key: 'liveTeamBoard',
    kind: 'boolean',
    label: '实时团队看板',
    description: '查看专才实时协作动态',
    defaultValue: false,
  },
  {
    key: 'customExport4k',
    kind: 'boolean',
    label: '4K 超清导出',
    description: '支持 4K 无损排版导出',
    defaultValue: false,
  },
  {
    key: 'maxTeamSeats',
    kind: 'limit',
    label: '团队协作席位',
    description: '团队共享协作人数上限',
    defaultValue: 2,
    unit: '席',
  },
]

describe('Developer-Customizable Plan Entitlements & Feature-Gate Platform Module', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    vi.restoreAllMocks()
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn().catch(() => {})
    }
  })

  it('keeps protocol core (`entitlements.ts`) and frontend kit (`commerce-kit.js`) 100% free of hardcoded Swarm or Doc Studio strings', async () => {
    const protocolSrc = await readFile(
      path.join(REPO_ROOT, 'packages/container-protocol/src/entitlements.ts'),
      'utf8',
    )
    const commerceKitSrc = await readFile(
      path.join(REPO_ROOT, 'apps/container-runtime/web/kit/commerce-kit.js'),
      'utf8',
    )

    for (const [label, src] of [
      ['container-protocol/src/entitlements.ts', protocolSrc],
      ['web/kit/commerce-kit.js', commerceKitSrc],
    ] as const) {
      expect(src, `${label} must not hardcode "swarm"`).not.toMatch(/swarm/i)
      expect(src, `${label} must not hardcode "doc studio"`).not.toMatch(/doc\s*studio/i)
      expect(src, `${label} must not hardcode "bid-delivery"`).not.toMatch(/bid-delivery/i)
    }
  })

  it('rejects prototype-pollution keys in PLAN_ENTITLEMENTS_OVERRIDES_JSON and DEFAULT_ENTITLEMENTS_JSON at config load time', () => {
    expect(() =>
      loadContainerDefinition({
        CONTAINER_RECIPE: 'bid-delivery-v1',
        PLAN_ENTITLEMENTS_OVERRIDES_JSON: '{"__proto__":{"customExport4k":true}}',
      }),
    ).toThrow(/Invalid PLAN_ENTITLEMENTS_OVERRIDES_JSON/)

    expect(() =>
      loadContainerDefinition({
        CONTAINER_RECIPE: 'bid-delivery-v1',
        DEFAULT_ENTITLEMENTS_JSON: '{"constructor":true}',
      }),
    ).toThrow(/Invalid DEFAULT_ENTITLEMENTS_JSON/)
  })

  it(
    'enforces declarative entitlements end-to-end across /me, /billing/plans, /events (403 entitlement_required + auto requiredPlanId), unified maxActiveProjects (0=unlimited), VIP subjectOverrides privacy, and operator exemption',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-entitlements-test-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_ent_test',
        ADMIN_TOKEN: 'adm_ent_test',
        AUTH_MODE: 'local_account',
        SESSION_SECRET: 'ent-test-secret',
        ALLOW_DEV_SIMULATED_PAYMENT: 'true',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        OPERATOR_SUBJECTS: 'loc_ops_boss',
        MAX_ACTIVE_PROJECTS_PER_ACCOUNT: '1',
        ENTITLEMENT_DEFINITIONS_JSON: JSON.stringify(DEVELOPER_DEFINITIONS),
        DEFAULT_ENTITLEMENTS_JSON: JSON.stringify({
          maxActiveProjects: 1,
          collaborationModes: ['teamwork'],
          liveTeamBoard: false,
          customExport4k: false,
          maxTeamSeats: 2,
        }),
        MONTHLY_PLANS_JSON: JSON.stringify(DEVELOPER_PLANS),
        PLAN_ENTITLEMENTS_OVERRIDES_JSON: JSON.stringify({
          loc_vip_trial: {
            collaborationModes: ['teamwork', 'swarm'],
            liveTeamBoard: true,
            customExport4k: true,
            maxActiveProjects: 5,
            maxTeamSeats: 50,
          },
        }),
      })
      cleanups.push(() => runtime.close())
      const base = runtime.baseUrl

      const alice = await registerUser(base, 'alice_ent', 'Alice')
      const vip = await registerUser(base, 'vip_trial', 'VIP Trial')
      const op = await registerUser(base, 'ops_boss', 'Ops Boss')

      // 1. SECURITY: Public endpoints and Alice's /me MUST NEVER leak subjectOverrides or `loc_vip_trial`!
      for (const publicPath of [
        '/api/container/v1/definition',
        '/api/container/v1/catalog',
        '/api/container/v1/billing/plans',
      ]) {
        const res = await fetch(`${base}${publicPath}`)
        expect(res.status).toBe(200)
        const rawText = await res.text()
        expect(rawText).not.toContain('loc_vip_trial')
        expect(rawText).not.toContain('subjectOverrides')
      }

      // 2. GET /api/container/v1/billing/plans exposes normalized entitlements + featureHighlights + user snapshot
      const plansRes = await fetch(`${base}/api/container/v1/billing/plans`, {
        headers: { Cookie: alice.cookie },
      })
      expect(plansRes.status).toBe(200)
      const plansJson = (await plansRes.json()) as {
        plans: Array<{
          id: string
          entitlements: Record<string, unknown>
          featureHighlights: string[]
        }>
        entitlementDefinitions: Array<{ key: string }>
        entitlements: {
          planId: string | null
          values: Record<string, unknown>
          upgradeTargets: Record<string, { planId: string; byValue?: Record<string, { planId: string }> }>
        }
      }
      expect(plansJson.plans).toHaveLength(2)
      expect(plansJson.plans[1]).toMatchObject({
        id: 'pro_monthly',
        entitlements: {
          maxActiveProjects: 0,
          collaborationModes: ['teamwork', 'swarm'],
          liveTeamBoard: true,
          customExport4k: true,
          maxTeamSeats: 20,
        },
        featureHighlights: ['不限并行工程数', '优先专家团调度'],
      })
      expect(plansJson.entitlementDefinitions.map((d) => d.key)).toEqual(
        expect.arrayContaining(['customExport4k', 'maxTeamSeats', 'collaborationModes', 'liveTeamBoard', 'maxActiveProjects']),
      )
      expect(plansJson.entitlements.planId).toBeNull()
      expect(plansJson.entitlements.values).toMatchObject({
        maxActiveProjects: 1,
        collaborationModes: ['teamwork'],
        liveTeamBoard: false,
        customExport4k: false,
        maxTeamSeats: 2,
      })
      expect(plansJson.entitlements.upgradeTargets.customExport4k?.planId).toBe('pro_monthly')
      expect(plansJson.entitlements.upgradeTargets.maxTeamSeats?.planId).toBe('starter_monthly')
      expect(plansJson.entitlements.upgradeTargets.collaborationModes?.byValue?.swarm?.planId).toBe('pro_monthly')

      // 3. GET /api/container/v1/me exposes resolved entitlements + upgradeTargets for Alice (no VIP leak!)
      const aliceMeRes = await fetch(`${base}/api/container/v1/me`, {
        headers: { Cookie: alice.cookie },
      })
      const aliceMeRaw = await aliceMeRes.text()
      expect(aliceMeRaw).not.toContain('loc_vip_trial')
      const aliceMe = JSON.parse(aliceMeRaw) as {
        entitlements: {
          planId: string | null
          values: Record<string, unknown>
          upgradeTargets: Record<string, { planId: string }>
        }
      }
      expect(aliceMe.entitlements.values.customExport4k).toBe(false)
      expect(aliceMe.entitlements.values.collaborationModes).toEqual(['teamwork'])
      expect(aliceMe.entitlements.upgradeTargets.liveTeamBoard?.planId).toBe('pro_monthly')

      // 4. Create 1st project for Alice (cap = 1) -> succeeds; 2nd project -> 403 with auto requiredPlanId!
      const p1Res = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({ title: 'Alice Project 1', workflowMode: 'direct' }),
      })
      expect(p1Res.status).toBe(201)
      const p1 = ((await p1Res.json()) as { project: { id: string } }).project

      const p2Blocked = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({ title: 'Alice Project 2', workflowMode: 'direct' }),
      })
      expect(p2Blocked.status).toBe(403)
      const p2BlockedJson = (await p2Blocked.json()) as {
        error: string
        featureKey: string
        requiredPlanId: string
        requiredPlanName: string
        upgradeSuggested: boolean
      }
      expect(p2BlockedJson).toMatchObject({
        error: 'active_project_limit_reached',
        featureKey: 'maxActiveProjects',
        requiredPlanId: 'starter_monthly',
        requiredPlanName: '标准月卡',
        upgradeSuggested: true,
      })

      // 5. POST /events with collaborationMode='teamwork' -> 201 and stored in event.payload.meta!
      const teamworkRes = await fetch(`${base}/api/container/v1/projects/${p1.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({
          body: '请按标准模式拆解招标文件',
          collaborationMode: 'teamwork',
        }),
      })
      expect(teamworkRes.status).toBe(201)
      const teamworkJson = (await teamworkRes.json()) as {
        event: { payload: { meta?: Record<string, unknown> } }
      }
      expect(teamworkJson.event.payload.meta?.collaborationMode).toBe('teamwork')

      // 6. POST /events with collaborationMode='swarm' for free Alice -> 403 entitlement_required with auto requiredPlanId!
      const swarmBlockedRes = await fetch(`${base}/api/container/v1/projects/${p1.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({
          body: '启动专家团模式',
          collaborationMode: 'swarm',
        }),
      })
      expect(swarmBlockedRes.status).toBe(403)
      const swarmBlocked = (await swarmBlockedRes.json()) as {
        error: string
        featureKey: string
        requestedValue: string
        currentPlanId: string | null
        requiredPlanId: string
        requiredPlanName: string
        message: string
      }
      expect(swarmBlocked).toMatchObject({
        error: 'entitlement_required',
        featureKey: 'collaborationModes',
        requestedValue: 'swarm',
        currentPlanId: null,
        requiredPlanId: 'pro_monthly',
        requiredPlanName: '专家团月卡',
      })
      expect(swarmBlocked.message).toContain('专家团月卡')

      // 7. Subscribe Alice to pro_monthly (entitlements.maxActiveProjects=0 unlimited + swarm + customExport4k)
      const subRes = await fetch(`${base}/api/container/v1/billing/subscriptions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({ planId: 'pro_monthly', simulated: true }),
      })
      expect(subRes.status).toBe(201)

      // Now swarm mode succeeds and persists collaborationMode in event.payload.meta (verified via POST & GET /events)!
      const swarmOkRes = await fetch(`${base}/api/container/v1/projects/${p1.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({
          body: '升级后启动专家团作战',
          collaborationMode: 'swarm',
        }),
      })
      expect(swarmOkRes.status).toBe(201)
      const swarmOkJson = (await swarmOkRes.json()) as {
        event: { seq: number; payload: { meta?: Record<string, unknown> } }
      }
      expect(swarmOkJson.event.payload.meta?.collaborationMode).toBe('swarm')

      const eventsRes = await fetch(`${base}/api/container/v1/projects/${p1.id}/events`, {
        headers: { Cookie: alice.cookie },
      })
      const eventsJson = (await eventsRes.json()) as {
        events: Array<{ seq: number; payload: { meta?: Record<string, unknown> } }>
      }
      const persistedSwarmEvt = eventsJson.events.find((e) => e.seq === swarmOkJson.event.seq)
      expect(persistedSwarmEvt?.payload.meta?.collaborationMode).toBe('swarm')

      // Pro plan sets entitlements.maxActiveProjects = 0 (unlimited), overriding MAX_ACTIVE_PROJECTS_PER_ACCOUNT=1!
      for (let i = 2; i <= 4; i += 1) {
        const extraRes = await fetch(`${base}/api/container/v1/projects`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
          body: JSON.stringify({ title: `Alice Unlimited ${i}`, workflowMode: 'direct' }),
        })
        expect(extraRes.status).toBe(201)
      }

      // 8. VIP subject override unlocks swarm, customExport4k, and 5 projects WITHOUT buying any plan!
      const vipMe = (await (
        await fetch(`${base}/api/container/v1/me`, { headers: { Cookie: vip.cookie } })
      ).json()) as {
        entitlements: {
          planId: string | null
          values: Record<string, unknown>
          sources: Record<string, string>
        }
      }
      expect(vipMe.entitlements.planId).toBeNull()
      expect(vipMe.entitlements.values).toMatchObject({
        customExport4k: true,
        liveTeamBoard: true,
        maxActiveProjects: 5,
        maxTeamSeats: 50,
        collaborationModes: ['teamwork', 'swarm'],
      })
      expect(vipMe.entitlements.sources.customExport4k).toBe('subject_override')

      const vipProj = (
        (await (
          await fetch(`${base}/api/container/v1/projects`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: vip.cookie },
            body: JSON.stringify({ title: 'VIP Project', workflowMode: 'direct' }),
          })
        ).json()) as { project: { id: string } }
      ).project
      const vipSwarmRes = await fetch(`${base}/api/container/v1/projects/${vipProj.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: vip.cookie },
        body: JSON.stringify({ body: 'VIP swarm run', collaborationMode: 'swarm' }),
      })
      expect(vipSwarmRes.status).toBe(201)

      // 9. OPERATOR_SUBJECTS account bypasses collaborationModes and maxActiveProjects freely
      const opProj = (
        (await (
          await fetch(`${base}/api/container/v1/projects`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: op.cookie },
            body: JSON.stringify({ title: 'Ops Project 1', workflowMode: 'direct' }),
          })
        ).json()) as { project: { id: string } }
      ).project
      const opProj2 = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: op.cookie },
        body: JSON.stringify({ title: 'Ops Project 2', workflowMode: 'direct' }),
      })
      expect(opProj2.status).toBe(201)

      const opSwarmRes = await fetch(`${base}/api/container/v1/projects/${opProj.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: op.cookie },
        body: JSON.stringify({ body: 'Operator swarm run', collaborationMode: 'swarm' }),
      })
      expect(opSwarmRes.status).toBe(201)

      // 10. SECURITY: Suspended org member IMMEDIATELY loses org plan entitlements even with stale user_billing_context!
      const orgOwner = await registerUser(base, 'org_boss_ent', 'Org Boss')
      const orgMember = await registerUser(base, 'org_emp_ent', 'Org Employee')

      const orgCreateRes = await fetch(`${base}/api/container/v1/billing/organizations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: orgOwner.cookie },
        body: JSON.stringify({ name: 'Acme Pro Org', switchContext: true }),
      })
      expect(orgCreateRes.status).toBe(201)
      const { organization } = (await orgCreateRes.json()) as { organization: { id: string } }

      const orgSubRes = await fetch(`${base}/api/container/v1/billing/subscriptions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: orgOwner.cookie },
        body: JSON.stringify({ planId: 'pro_monthly', billingAccountId: organization.id, simulated: true }),
      })
      expect(orgSubRes.status).toBe(201)

      const addMemRes = await fetch(
        `${base}/api/container/v1/billing/organizations/${organization.id}/members`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: orgOwner.cookie },
          body: JSON.stringify({ subject: orgMember.subject, role: 'member' }),
        },
      )
      expect(addMemRes.status).toBe(201)

      const switchCtxRes = await fetch(`${base}/api/container/v1/billing/context`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: orgMember.cookie },
        body: JSON.stringify({ billingAccountId: organization.id }),
      })
      expect(switchCtxRes.status).toBe(200)

      // Active org member inherits org's pro_monthly entitlements (swarm allowed)
      const empProj = (
        (await (
          await fetch(`${base}/api/container/v1/projects`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: orgMember.cookie },
            body: JSON.stringify({ title: 'Org Member Project', workflowMode: 'direct' }),
          })
        ).json()) as { project: { id: string } }
      ).project
      const activeEmpSwarm = await fetch(`${base}/api/container/v1/projects/${empProj.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: orgMember.cookie },
        body: JSON.stringify({ body: 'Active org member swarm', collaborationMode: 'swarm' }),
      })
      expect(activeEmpSwarm.status).toBe(201)

      // Org owner disables member (user_billing_context still points at org!) -> org entitlements revoked immediately!
      const disableRes = await fetch(
        `${base}/api/container/v1/billing/organizations/${organization.id}/members/${encodeURIComponent(orgMember.subject)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: orgOwner.cookie },
          body: JSON.stringify({ status: 'disabled' }),
        },
      )
      expect(disableRes.status).toBe(200)

      const disabledMe = (await (
        await fetch(`${base}/api/container/v1/me`, { headers: { Cookie: orgMember.cookie } })
      ).json()) as { entitlements: { planId: string | null; values: Record<string, unknown> } }
      expect(disabledMe.entitlements.planId).toBeNull()
      expect(disabledMe.entitlements.values.collaborationModes).toEqual(['teamwork'])
      expect(disabledMe.entitlements.values.maxActiveProjects).toBe(1)

      const disabledEmpSwarm = await fetch(`${base}/api/container/v1/projects/${empProj.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: orgMember.cookie },
        body: JSON.stringify({ body: 'Suspended member trying swarm', collaborationMode: 'swarm' }),
      })
      expect(disabledEmpSwarm.status).toBe(403)
      const disabledEmpErr = (await disabledEmpSwarm.json()) as { error: string; requiredPlanId: string }
      expect(disabledEmpErr.error).toBe('entitlement_required')
      expect(disabledEmpErr.requiredPlanId).toBe('pro_monthly')
    },
  )

  it(
    'allows default collaborationMode="teamwork" on non-bid-delivery recipes (e.g. finance-copilot-v1) while still blocking "swarm" and honoring explicit developer restrictions',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-ent-nonbid-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_nonbid_test',
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'finance-copilot-v1',
        MONTHLY_PLANS_JSON: JSON.stringify(DEVELOPER_PLANS),
      })
      cleanups.push(() => runtime.close())
      const base = runtime.baseUrl

      const proj = (
        (await (
          await fetch(`${base}/api/container/v1/projects`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Subject': 'fin_user_1' },
            body: JSON.stringify({ title: 'Finance Project', workflowMode: 'direct' }),
          })
        ).json()) as { project: { id: string } }
      ).project

      // Default teamwork works out of the box on finance-copilot-v1!
      const teamworkRes = await fetch(`${base}/api/container/v1/projects/${proj.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'fin_user_1' },
        body: JSON.stringify({ body: 'Standard finance check', collaborationMode: 'teamwork' }),
      })
      expect(teamworkRes.status).toBe(201)

      // Non-default swarm is properly blocked with 403 entitlement_required + auto requiredPlanId!
      const swarmRes = await fetch(`${base}/api/container/v1/projects/${proj.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'fin_user_1' },
        body: JSON.stringify({ body: 'Swarm finance check', collaborationMode: 'swarm' }),
      })
      expect(swarmRes.status).toBe(403)
      expect((await swarmRes.json()) as Record<string, unknown>).toMatchObject({
        error: 'entitlement_required',
        featureKey: 'collaborationModes',
        requestedValue: 'swarm',
        requiredPlanId: 'pro_monthly',
      })
    },
  )

  it('drives frontend Commerce Kit helpers (`hasEntitlement`, `getEntitlementDecision`, `requireEntitlement`, `formatPlanEntitlementBadges`) and highlights requiredPlanId + unlock banner in billing-modal with zero innerHTML XSS', () => {
    const dom = installMiniDom()
    try {
      const modalEl = new MiniElement('div')
      modalEl.setAttribute('id', 'credits-modal')
      modalEl.classList.add('hidden')
      const tabsEl = new MiniElement('div')
      tabsEl.setAttribute('id', 'credits-modal-tabs')
      const bodyEl = new MiniElement('div')
      bodyEl.setAttribute('id', 'credits-modal-body')
      modalEl.append(tabsEl, bodyEl)
      dom.body.appendChild(modalEl)

      registerCommerceAdapters({
        renderBillingModal: billingModalMod.renderUnifiedBillingModal,
      })

      const state = {
        definition: {
          id: 'custom-dev-app-v1',
          primitives: [{ id: 'billing_credits', enabled: true }],
          pricingPolicy: { billingMode: 'payg', creditsPerYuan: 100, monthlyPlans: DEVELOPER_PLANS },
        },
        me: {
          authenticated: true,
          isGuest: false,
          isExplicitOperator: false,
          entitlementDefinitions: DEVELOPER_DEFINITIONS,
          entitlements: {
            planId: 'starter_monthly',
            planName: '标准月卡',
            isOperator: false,
            values: {
              maxActiveProjects: 3,
              collaborationModes: ['teamwork'],
              liveTeamBoard: false,
              customExport4k: false,
              maxTeamSeats: 5,
            },
            upgradeTargets: {
              customExport4k: { planId: 'pro_monthly', planName: '专家团月卡', value: true },
              liveTeamBoard: { planId: 'pro_monthly', planName: '专家团月卡', value: true },
              maxTeamSeats: { planId: 'pro_monthly', planName: '专家团月卡', value: 20 },
              collaborationModes: {
                planId: 'pro_monthly',
                planName: '专家团月卡',
                value: ['teamwork', 'swarm'],
                byValue: {
                  swarm: { planId: 'pro_monthly', planName: '专家团月卡' },
                },
              },
            },
          },
        },
        billing: {
          billingMode: 'payg',
          creditsPerYuan: 100,
          activeAccount: {
            id: 'acc_1',
            type: 'personal',
            balanceCredits: 1000,
            activeSubscription: { planId: 'starter_monthly', planLabel: '标准月卡' },
          },
          accounts: [{ id: 'acc_1', type: 'personal', balanceCredits: 1000 }],
          activeWallet: { balanceCredits: 1000, heldCredits: 0 },
          activeLedger: [],
          monthlyPlans: [
            DEVELOPER_PLANS[0],
            {
              ...DEVELOPER_PLANS[1],
              label: '专家团月卡 <img src=x onerror=alert(1)>',
            },
          ],
          entitlementDefinitions: DEVELOPER_DEFINITIONS,
        },
      }

      // 1. Declarative checks work for custom developer flags & limits
      expect(hasEntitlement(state, 'customExport4k')).toBe(false)
      expect(hasEntitlement(state, 'collaborationModes', 'teamwork')).toBe(true)
      expect(hasEntitlement(state, 'collaborationModes', 'swarm')).toBe(false)
      expect(hasEntitlement(state, 'maxTeamSeats', { currentUsage: 4 })).toBe(true)
      expect(hasEntitlement(state, 'maxTeamSeats', { currentUsage: 5 })).toBe(false)

      const dec = getEntitlementDecision(state, 'customExport4k')
      expect(dec).toMatchObject({
        allowed: false,
        reason: 'feature_disabled',
        requiredPlanId: 'pro_monthly',
        upgradeSuggested: true,
      })

      // 2. formatPlanEntitlementBadges renders declaratively from plan entitlements + catalog + featureHighlights
      const badges = formatPlanEntitlementBadges(DEVELOPER_PLANS[1], DEVELOPER_DEFINITIONS)
      expect(badges.map((b: { text: string }) => b.text)).toEqual(
        expect.arrayContaining([
          '并行活跃工程: 不限',
          'AI 协作模式: 标准协同 / 专家团作战',
          '实时团队看板',
          '4K 超清导出',
          '团队协作席位: 20席',
          '不限并行工程数',
          '优先专家团调度',
        ]),
      )

      const cards = formatPlanCards({
        plans: DEVELOPER_PLANS,
        entitlementDefinitions: DEVELOPER_DEFINITIONS,
        highlightPlanId: 'pro_monthly',
      })
      expect(cards[1]?.isHighlighted).toBe(true)
      expect(cards[1]?.entitlementBadges.length).toBeGreaterThan(0)

      // 3. requireEntitlement when blocked -> calls onBlocked AND opens billing-modal with highlight + unlock banner!
      const onAllowed = vi.fn()
      const onBlocked = vi.fn()
      const guard = requireEntitlement(
        state,
        'collaborationModes',
        { requestedValue: 'swarm' },
        { onAllowed, onBlocked },
      )

      expect(guard.allowed).toBe(false)
      expect(onAllowed).not.toHaveBeenCalled()
      expect(onBlocked).toHaveBeenCalledTimes(1)
      expect(modalEl.classList.contains('hidden')).toBe(false)

      const unlockBanner = bodyEl.querySelector('.billing-unlock-banner')
      expect(unlockBanner).not.toBeNull()
      expect(unlockBanner?.dataset.featureKey).toBe('collaborationModes')
      expect(unlockBanner?.dataset.requiredPlanId).toBe('pro_monthly')
      expect(unlockBanner?.textContent).toContain('升级解锁')
      expect(unlockBanner?.textContent).toContain('专家团作战')

      // Exact requiredPlanId card is highlighted & XSS-safe (zero <img> tags injected!)
      const highlightedCards = bodyEl.querySelectorAll('.is-highlighted')
      expect(highlightedCards).toHaveLength(1)
      expect(highlightedCards[0]?.dataset.planId).toBe('pro_monthly')
      expect(highlightedCards[0]?.dataset.highlighted).toBe('true')
      expect(highlightedCards[0]?.textContent).toContain('推荐升级')
      expect(highlightedCards[0]?.textContent).toContain('4K 超清导出')
      expect(bodyEl.querySelectorAll('img')).toHaveLength(0)

      // 4. CommerceKit instance exposes the same helpers seamlessly
      const kit = createCommerceKit({ initialState: state })
      expect(kit.hasEntitlement('customExport4k')).toBe(false)
      expect(kit.hasEntitlement('collaborationModes', 'teamwork')).toBe(true)
      const okAllowed = vi.fn()
      const okRes = kit.requireEntitlement(
        'collaborationModes',
        { requestedValue: 'teamwork' },
        { onAllowed: okAllowed },
      )
      expect(okRes.allowed).toBe(true)
      expect(okAllowed).toHaveBeenCalledTimes(1)
    } finally {
      dom.restore()
    }
  })
})
