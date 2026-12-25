import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import JSZip from 'jszip'
import { afterEach, describe, expect, it } from 'vitest'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import { startContainerRuntime } from '../server/index.ts'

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

function sha256Hex(buf: Buffer | Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex')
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

async function bridgeUpload(
  base: string,
  bridgeToken: string,
  projectId: string,
  area: 'inputs' | 'working' | 'deliverables',
  relPath: string,
  content: string | Buffer,
  mimeType = 'text/markdown; charset=utf-8',
): Promise<{ id: string; area: string; path: string; sha256: string; bytes: number }> {
  const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content
  const filename = relPath.split('/').pop() || 'file.bin'
  const res = await fetch(`${base}/api/bridge/v1/projects/${projectId}/sandbox/files`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bridgeToken}`,
      'Content-Type': 'application/octet-stream',
      'X-Sandbox-Area': area,
      'X-Sandbox-Path': encodeURIComponent(relPath),
      'X-Sandbox-Filename': encodeURIComponent(filename),
      'X-Sandbox-Mime-Type': mimeType,
      'X-Sandbox-Sha256': sha256Hex(buf),
    },
    body: new Uint8Array(buf),
  })
  expect(res.status).toBe(201)
  const json = (await res.json()) as {
    file: { id: string; area: string; path: string; sha256: string; bytes: number }
  }
  return json.file
}

describe('Stream 2: Active Project Quota, AUTO_RELEASE_SUBJECTS, Linked Master Doc & Operator clone-inputs', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn().catch(() => {})
    }
  })

  it(
    'enforces maxActiveProjects quota, archive/unarchive slot lifecycle, plan upgrades, and operator exemption',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-quota-test-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_quota_test',
        ADMIN_TOKEN: 'adm_quota_test',
        AUTH_MODE: 'local_account',
        SESSION_SECRET: 'quota-test-secret',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        OPERATOR_SUBJECTS: 'loc_op_admin',
        MAX_ACTIVE_PROJECTS_PER_ACCOUNT: '2',
        ALLOW_DEV_SELF_TOPUP: 'true',
        MONTHLY_PLANS_JSON: JSON.stringify([
          {
            id: 'pro_monthly',
            label: '专业月卡',
            priceCredits: 1000,
            monthlyTokens: 5_000_000,
            maxActiveProjects: 4,
            summary: '支持最多 4 个并行活跃工程',
          },
        ]),
      })
      cleanups.push(() => runtime.close())
      const base = runtime.baseUrl

      const cust = await registerUser(base, 'alice_quota', 'Alice')
      const other = await registerUser(base, 'bob_quota', 'Bob')
      const op = await registerUser(base, 'op_admin', 'Operator')

      // Create 2 active projects -> succeeds
      const createProject = (cookie: string, title: string) =>
        fetch(`${base}/api/container/v1/projects`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ title, workflowMode: 'direct' }),
        })

      const p1Res = await createProject(cust.cookie, '工程一')
      expect(p1Res.status).toBe(201)
      const p1 = ((await p1Res.json()) as { project: { id: string; archivedAt: string | null } }).project
      expect(p1.archivedAt).toBeNull()

      // Upload a file into p1 so we verify archived project files stay readable/downloadable
      const inputData = Buffer.from('important contract clause', 'utf8')
      const upRes = await fetch(`${base}/api/container/v1/projects/${p1.id}/files`, {
        method: 'POST',
        headers: {
          Cookie: cust.cookie,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': encodeURIComponent('contract.txt'),
          'X-Sandbox-Filename': encodeURIComponent('contract.txt'),
          'X-Sandbox-Mime-Type': 'text/plain',
        },
        body: new Uint8Array(inputData),
      })
      expect(upRes.status).toBe(201)
      const uploadedFile = ((await upRes.json()) as { file: { id: string } }).file

      const p2Res = await createProject(cust.cookie, '工程二')
      expect(p2Res.status).toBe(201)
      const p2 = ((await p2Res.json()) as { project: { id: string } }).project

      // GET /projects includes additive projectQuota + archivedAt on each summary
      const listBefore = (await (
        await fetch(`${base}/api/container/v1/projects`, { headers: { Cookie: cust.cookie } })
      ).json()) as {
        projects: Array<{ id: string; archivedAt: string | null }>
        projectQuota: {
          activeCount: number
          archivedCount: number
          maxActiveProjects: number
          exempt: boolean
        }
      }
      expect(listBefore.projects).toHaveLength(2)
      expect(listBefore.projects.every((p) => p.archivedAt === null)).toBe(true)
      expect(listBefore.projectQuota).toEqual({
        activeCount: 2,
        archivedCount: 0,
        maxActiveProjects: 2,
        exempt: false,
      })

      // 3rd project rejected with exact 403 active_project_limit_reached JSON contract
      const p3Blocked = await createProject(cust.cookie, '工程三')
      expect(p3Blocked.status).toBe(403)
      const blockedJson = (await p3Blocked.json()) as {
        error: string
        message: string
        activeCount: number
        archivedCount: number
        maxActiveProjects: number
      }
      expect(blockedJson.error).toBe('active_project_limit_reached')
      expect(typeof blockedJson.message).toBe('string')
      expect(blockedJson.activeCount).toBe(2)
      expect(blockedJson.archivedCount).toBe(0)
      expect(blockedJson.maxActiveProjects).toBe(2)

      // Cross-tenant archive attempt must fail with 403
      const forbiddenArchive = await fetch(`${base}/api/container/v1/projects/${p1.id}/archive`, {
        method: 'POST',
        headers: { Cookie: other.cookie },
      })
      expect(forbiddenArchive.status).toBe(403)

      // Owner archives p1 -> frees 1 slot while keeping files 100% readable/downloadable
      const archRes = await fetch(`${base}/api/container/v1/projects/${p1.id}/archive`, {
        method: 'POST',
        headers: { Cookie: cust.cookie },
      })
      expect(archRes.status).toBe(200)
      const archJson = (await archRes.json()) as {
        project: { id: string; archivedAt: string | null }
        projectQuota: { activeCount: number; archivedCount: number; maxActiveProjects: number }
      }
      expect(typeof archJson.project.archivedAt).toBe('string')
      expect(archJson.projectQuota.activeCount).toBe(1)
      expect(archJson.projectQuota.archivedCount).toBe(1)

      // Archived project's files remain 100% readable and downloadable
      const dlArchived = await fetch(
        `${base}/api/container/v1/projects/${p1.id}/files/${uploadedFile.id}/download`,
        { headers: { Cookie: cust.cookie } },
      )
      expect(dlArchived.status).toBe(200)
      expect(Buffer.from(await dlArchived.arrayBuffer()).toString('utf8')).toBe(
        'important contract clause',
      )

      // Bridge active queue skips archived project
      const bridgeList = (await (
        await fetch(`${base}/api/bridge/v1/projects`, {
          headers: { Authorization: 'Bearer brg_quota_test' },
        })
      ).json()) as { projects: Array<{ id: string }> }
      expect(bridgeList.projects.some((p) => p.id === p1.id)).toBe(false)
      expect(bridgeList.projects.some((p) => p.id === p2.id)).toBe(true)

      // Now creating p3 succeeds!
      const p3Ok = await createProject(cust.cookie, '工程三')
      expect(p3Ok.status).toBe(201)

      // Unarchiving p1 while activeCount=2/2 MUST reject with 403 active_project_limit_reached
      const unarchBlocked = await fetch(`${base}/api/container/v1/projects/${p1.id}/unarchive`, {
        method: 'POST',
        headers: { Cookie: cust.cookie },
      })
      expect(unarchBlocked.status).toBe(403)
      const unarchErr = (await unarchBlocked.json()) as {
        error: string
        activeCount: number
        archivedCount: number
        maxActiveProjects: number
      }
      expect(unarchErr.error).toBe('active_project_limit_reached')
      expect(unarchErr.activeCount).toBe(2)
      expect(unarchErr.archivedCount).toBe(1)
      expect(unarchErr.maxActiveProjects).toBe(2)

      // Subscribe customer to pro_monthly (maxActiveProjects: 4) -> effectiveLimit = max(2, 4) = 4
      const grantRes = await fetch(`${base}/api/container/v1/credits/grant`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer adm_quota_test',
        },
        body: JSON.stringify({
          subject: cust.subject,
          amountCredits: 2000,
          reason: 'test grant',
        }),
      })
      expect(grantRes.status).toBe(201)

      const subRes = await fetch(`${base}/api/container/v1/billing/subscriptions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cust.cookie },
        body: JSON.stringify({ planId: 'pro_monthly' }),
      })
      expect(subRes.status).toBe(201)

      // Now unarchiving p1 succeeds and quota reports maxActiveProjects: 4
      const unarchOk = await fetch(`${base}/api/container/v1/projects/${p1.id}/unarchive`, {
        method: 'POST',
        headers: { Cookie: cust.cookie },
      })
      expect(unarchOk.status).toBe(200)
      const unarchJson = (await unarchOk.json()) as {
        project: { archivedAt: string | null }
        projectQuota: { activeCount: number; archivedCount: number; maxActiveProjects: number }
      }
      expect(unarchJson.project.archivedAt).toBeNull()
      expect(unarchJson.projectQuota).toMatchObject({
        activeCount: 3,
        archivedCount: 0,
        maxActiveProjects: 4,
      })

      // Operator (OPERATOR_SUBJECTS) is exempt and can exceed limit freely
      for (let i = 1; i <= 4; i += 1) {
        const opProjRes = await createProject(op.cookie, `运营工程 ${i}`)
        expect(opProjRes.status).toBe(201)
      }
      const opList = (await (
        await fetch(`${base}/api/container/v1/projects`, { headers: { Cookie: op.cookie } })
      ).json()) as { projectQuota: { activeCount: number; exempt: boolean } }
      expect(opList.projectQuota.activeCount).toBe(4)
      expect(opList.projectQuota.exempt).toBe(true)
    },
  )

  it(
    'isolates manual_release pilot customer from AUTO_RELEASE_SUBJECTS live trial override across /me, working/ visibility, and Watch /bridge/v1/projects',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-autorelease-test-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const bridgeToken = 'brg_autorelease_test'
      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: bridgeToken,
        AUTH_MODE: 'local_account',
        SESSION_SECRET: 'autorelease-secret',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        DELIVERY_RELEASE_MODE: 'manual_release',
        AUTO_RELEASE_SUBJECTS: 'loc_trial_founder',
        OPERATOR_SUBJECTS: 'loc_ops_lead',
      })
      cleanups.push(() => runtime.close())
      const base = runtime.baseUrl

      const pilot = await registerUser(base, 'pilot_spg', 'Pilot Customer')
      const trial = await registerUser(base, 'trial_founder', 'Trial Founder')

      // /me reflects effective release mode per subject
      const pilotMe = (await (
        await fetch(`${base}/api/container/v1/me`, { headers: { Cookie: pilot.cookie } })
      ).json()) as { deliveryReleaseMode: string }
      const trialMe = (await (
        await fetch(`${base}/api/container/v1/me`, { headers: { Cookie: trial.cookie } })
      ).json()) as { deliveryReleaseMode: string }
      expect(pilotMe.deliveryReleaseMode).toBe('manual_release')
      expect(trialMe.deliveryReleaseMode).toBe('auto')

      // Create projects for both
      const pilotProj = (
        (await (
          await fetch(`${base}/api/container/v1/projects`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: pilot.cookie },
            body: JSON.stringify({ title: 'Pilot Customer Project', workflowMode: 'direct' }),
          })
        ).json()) as { project: { id: string; deliveryReleaseMode: string } }
      ).project
      expect(pilotProj.deliveryReleaseMode).toBe('manual_release')

      const trialProj = (
        (await (
          await fetch(`${base}/api/container/v1/projects`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: trial.cookie },
            body: JSON.stringify({ title: 'Live Trial Project', workflowMode: 'direct' }),
          })
        ).json()) as { project: { id: string; deliveryReleaseMode: string } }
      ).project
      expect(trialProj.deliveryReleaseMode).toBe('auto')

      // Simulate a pre-existing DB row owned by trial user still stamped `manual_release` in Postgres
      await runtime.store.pool.query(
        `UPDATE projects SET delivery_release_mode = 'manual_release' WHERE id = $1`,
        [trialProj.id],
      )

      // Upload working/ draft files to both projects
      const pilotWorking = await bridgeUpload(
        base,
        bridgeToken,
        pilotProj.id,
        'working',
        'internal-secret.md',
        '# Internal Pilot Draft',
      )
      const trialWorking = await bridgeUpload(
        base,
        bridgeToken,
        trialProj.id,
        'working',
        'live-draft.md',
        '# Live Trial Draft',
      )

      // Pilot customer MUST NOT see working/ files or download them
      const pilotFiles = (
        (await (
          await fetch(`${base}/api/container/v1/projects/${pilotProj.id}/files`, {
            headers: { Cookie: pilot.cookie },
          })
        ).json()) as { files: Array<{ id: string; area: string }> }
      ).files
      expect(pilotFiles.some((f) => f.area === 'working')).toBe(false)
      const pilotDlWorking = await fetch(
        `${base}/api/container/v1/projects/${pilotProj.id}/files/${pilotWorking.id}/download`,
        { headers: { Cookie: pilot.cookie } },
      )
      expect(pilotDlWorking.status).toBe(404)

      // Trial user (in AUTO_RELEASE_SUBJECTS) DOES see & download working/ even when DB row says manual_release!
      const trialFiles = (
        (await (
          await fetch(`${base}/api/container/v1/projects/${trialProj.id}/files`, {
            headers: { Cookie: trial.cookie },
          })
        ).json()) as { files: Array<{ id: string; area: string }> }
      ).files
      expect(trialFiles.some((f) => f.id === trialWorking.id && f.area === 'working')).toBe(true)
      const trialDlWorking = await fetch(
        `${base}/api/container/v1/projects/${trialProj.id}/files/${trialWorking.id}/download`,
        { headers: { Cookie: trial.cookie } },
      )
      expect(trialDlWorking.status).toBe(200)

      // Watch /api/bridge/v1/projects exposes effective release mode uniformly
      const bridgeProjects = (
        (await (
          await fetch(`${base}/api/bridge/v1/projects`, {
            headers: { Authorization: `Bearer ${bridgeToken}` },
          })
        ).json()) as { projects: Array<{ id: string; deliveryReleaseMode: string }> }
      ).projects
      const bridgePilot = bridgeProjects.find((p) => p.id === pilotProj.id)
      const bridgeTrial = bridgeProjects.find((p) => p.id === trialProj.id)
      expect(bridgePilot?.deliveryReleaseMode).toBe('manual_release')
      expect(bridgeTrial?.deliveryReleaseMode).toBe('auto')
    },
  )

  it(
    'resolves linked master documents with {{fact.*}} interpolation, blocks path traversal & manual_release leaks, and compiles valid OOXML .docx',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-masterdoc-test-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const bridgeToken = 'brg_masterdoc_test'
      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: bridgeToken,
        AUTH_MODE: 'local_account',
        SESSION_SECRET: 'masterdoc-secret',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        DELIVERY_RELEASE_MODE: 'manual_release',
        AUTO_RELEASE_SUBJECTS: 'loc_auto_author',
        OPERATOR_SUBJECTS: 'loc_master_op',
      })
      cleanups.push(() => runtime.close())
      const base = runtime.baseUrl

      const autoUser = await registerUser(base, 'auto_author', 'Auto Author')
      const manualUser = await registerUser(base, 'manual_cust', 'Manual Customer')
      const op = await registerUser(base, 'master_op', 'Master Operator')

      const createProj = async (cookie: string, title: string) => {
        const res = await fetch(`${base}/api/container/v1/projects`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ title, workflowMode: 'direct' }),
        })
        expect(res.status).toBe(201)
        return ((await res.json()) as { project: { id: string } }).project
      }

      const proj = await createProj(autoUser.cookie, '模块化方案工程')
      const manualProj = await createProj(manualUser.cookie, '人工把关客户工程')

      // 1. Empty project -> available: false
      const emptyDoc = (await (
        await fetch(`${base}/api/container/v1/projects/${proj.id}/master-doc`, {
          headers: { Cookie: autoUser.cookie },
        })
      ).json()) as {
        available: boolean
        manifestPath: string | null
        title: string | null
        markdown: string
        sourceMap: unknown[]
        facts: Record<string, string>
      }
      expect(emptyDoc.available).toBe(false)
      expect(emptyDoc.manifestPath).toBeNull()
      expect(emptyDoc.title).toBeNull()
      expect(emptyDoc.markdown).toBe('')
      expect(emptyDoc.sourceMap).toEqual([])
      expect(emptyDoc.facts).toEqual({})

      // 2. Seed modular docs tree in working/ for autoUser
      await bridgeUpload(
        base,
        bridgeToken,
        proj.id,
        'working',
        'doc-engineering/00-facts/project.yaml',
        `project_name: "星辰智慧园区一期"\nclient:\n  name: "星辰科技有限公司"\n  budget: "480万元"\n`,
        'text/yaml; charset=utf-8',
      )
      await bridgeUpload(
        base,
        bridgeToken,
        proj.id,
        'working',
        'doc-engineering/00-facts/metrics.yaml',
        `metrics:\n  - id: MET-011\n    name: "核心服务可用性"\n    value: "99.95%"\n`,
        'text/yaml; charset=utf-8',
      )
      await bridgeUpload(
        base,
        bridgeToken,
        proj.id,
        'working',
        'doc-engineering/02-modules/proposal/01-context.md',
        `---\nmodule_id: mod-context\ntitle: "项目背景与目标"\n---\n## 项目背景\n\n本项目为 **{{fact.client.name}}** 建设 {{fact.project_name}}，预算上限 {{fact.client.budget}}。\n\n- 统一数据底座\n- 零停机切换\n\n| 指标 | 目标值 |\n| :--- | :--- |\n| 可用性 | {{fact.MET-011.value}} |\n`,
      )
      await bridgeUpload(
        base,
        bridgeToken,
        proj.id,
        'working',
        'doc-engineering/02-modules/proposal/02-architecture.md',
        `## 技术架构\n\n服务 SLA 承诺为 {{fact.MET-011.value}}，未定义变量 {{fact.missing_sla}} 保留提示。\n\n\`\`\`ts\nconst sla = "{{fact.MET-011.value}}"\n\`\`\`\n`,
      )
      await bridgeUpload(
        base,
        bridgeToken,
        proj.id,
        'working',
        'doc-engineering/02-modules/proposal/document.yaml',
        `doc_id: smart-campus-proposal\ntitle: "{{fact.project_name}}技术方案"\nversion: "v2.1"\nfacts_import:\n  - ../../00-facts/project.yaml\n  - ../../00-facts/metrics.yaml\nsections:\n  - id: sec-context\n    title: "第一章 项目背景"\n    path: 01-context.md\n  - id: sec-arch\n    title: "第二章 技术架构"\n    path: 02-architecture.md\n`,
        'text/yaml; charset=utf-8',
      )

      // Resolve master doc and verify interpolation + exact sourceMap line alignment
      const resolved = (await (
        await fetch(`${base}/api/container/v1/projects/${proj.id}/master-doc`, {
          headers: { Cookie: autoUser.cookie },
        })
      ).json()) as {
        available: boolean
        manifestPath: string
        docId: string
        title: string
        version: string
        markdown: string
        sourceMap: Array<{
          moduleId: string
          path: string
          title: string
          startLine: number
          endLine: number
          factsUsed: string[]
        }>
        factsCount: number
        unresolvedRefs: string[]
      }

      expect(resolved.available).toBe(true)
      expect(resolved.manifestPath).toBe('working/doc-engineering/02-modules/proposal/document.yaml')
      expect(resolved.docId).toBe('smart-campus-proposal')
      expect(resolved.title).toBe('星辰智慧园区一期技术方案')
      expect(resolved.version).toBe('v2.1')
      expect(resolved.markdown).toContain('星辰科技有限公司')
      expect(resolved.markdown).toContain('480万元')
      expect(resolved.markdown).toContain('99.95%')
      expect(resolved.markdown).not.toContain('module_id: mod-context')
      expect(resolved.factsCount).toBeGreaterThanOrEqual(4)
      expect(resolved.unresolvedRefs).toContain('fact.missing_sla')
      expect(resolved.sourceMap).toHaveLength(2)
      expect(resolved.sourceMap[0]!.moduleId).toBe('sec-context')
      expect(resolved.sourceMap[0]!.factsUsed).toEqual(
        expect.arrayContaining(['client.name', 'project_name', 'client.budget', 'MET-011.value']),
      )
      expect(resolved.sourceMap[1]!.moduleId).toBe('sec-arch')
      expect(resolved.sourceMap[1]!.factsUsed).toEqual(['MET-011.value'])

      // Line numbers in sourceMap must align 1-for-1 with lines in markdown
      const mdLines = resolved.markdown.split('\n')
      const sec1Slice = mdLines
        .slice(resolved.sourceMap[0]!.startLine - 1, resolved.sourceMap[0]!.endLine)
        .join('\n')
      const sec2Slice = mdLines
        .slice(resolved.sourceMap[1]!.startLine - 1, resolved.sourceMap[1]!.endLine)
        .join('\n')
      expect(sec1Slice).toContain('master-doc:section moduleId="sec-context"')
      expect(sec1Slice).toContain('星辰科技有限公司')
      expect(sec2Slice).toContain('master-doc:section moduleId="sec-arch"')
      expect(sec2Slice).toContain('技术架构')

      // 3. Compile to binary .docx & verify genuine ZIP/OOXML structure + RFC 5987 filename
      const compileRes = await fetch(`${base}/api/container/v1/projects/${proj.id}/master-doc/compile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: autoUser.cookie },
        body: JSON.stringify({}),
      })
      expect(compileRes.status).toBe(200)
      expect(compileRes.headers.get('content-type')).toBe(
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      )
      const disp = compileRes.headers.get('content-disposition') ?? ''
      expect(disp).toContain("filename*=UTF-8''")
      expect(disp).toContain('.docx')

      const docxBuf = Buffer.from(await compileRes.arrayBuffer())
      expect(docxBuf.subarray(0, 4).toString('binary')).toBe('PK\x03\x04')
      const zip = await JSZip.loadAsync(docxBuf)
      expect(zip.file('[Content_Types].xml')).not.toBeNull()
      const docXml = await zip.file('word/document.xml')!.async('string')
      expect(docXml).toContain('星辰科技有限公司')
      expect(docXml).toContain('99.95%')
      expect(docXml).toContain('技术架构')

      // Compile with ?format=json saves into deliverables/ (auto mode) & returns downloadUrl
      const compileJsonRes = await fetch(
        `${base}/api/container/v1/projects/${proj.id}/master-doc/compile?format=json`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: autoUser.cookie },
          body: JSON.stringify({ saveToDeliverables: true }),
        },
      )
      expect(compileJsonRes.status).toBe(200)
      const compiledMeta = (await compileJsonRes.json()) as {
        file: { id: string; area: string; filename: string }
        downloadUrl: string
      }
      expect(compiledMeta.file.area).toBe('deliverables')
      expect(compiledMeta.downloadUrl).toContain(`/files/${compiledMeta.file.id}/download`)
      const dlCompiled = await fetch(`${base}${compiledMeta.downloadUrl}`, {
        headers: { Cookie: autoUser.cookie },
      })
      expect(dlCompiled.status).toBe(200)
      expect(Buffer.from(await dlCompiled.arrayBuffer()).subarray(0, 4).toString('binary')).toBe(
        'PK\x03\x04',
      )

      // 4. Path-traversal & forbidden-area attacks MUST be blocked
      const traversalQuery = await fetch(
        `${base}/api/container/v1/projects/${proj.id}/master-doc?manifestPath=${encodeURIComponent('../../etc/passwd')}`,
        { headers: { Cookie: autoUser.cookie } },
      )
      expect(traversalQuery.status).toBe(400)

      await bridgeUpload(
        base,
        bridgeToken,
        proj.id,
        'working',
        'evil-traversal/document.yaml',
        `title: "Evil"\nsections:\n  - id: leak\n    path: "../../../../../etc/passwd"\n`,
        'text/yaml; charset=utf-8',
      )
      const traversalSection = await fetch(
        `${base}/api/container/v1/projects/${proj.id}/master-doc?manifestPath=${encodeURIComponent('working/evil-traversal/document.yaml')}`,
        { headers: { Cookie: autoUser.cookie } },
      )
      expect(traversalSection.status).toBe(400)

      await bridgeUpload(
        base,
        bridgeToken,
        proj.id,
        'working',
        'evil-abs/document.yaml',
        `title: "Abs"\nfacts_import:\n  - "/etc/passwd"\nsections: []\n`,
        'text/yaml; charset=utf-8',
      )
      const absFact = await fetch(
        `${base}/api/container/v1/projects/${proj.id}/master-doc?manifestPath=${encodeURIComponent('working/evil-abs/document.yaml')}`,
        { headers: { Cookie: autoUser.cookie } },
      )
      expect(absFact.status).toBe(400)

      // 5. manual_release project MUST NEVER leak working/ master-doc to customer, while operator CAN resolve & compile into working/
      await bridgeUpload(
        base,
        bridgeToken,
        manualProj.id,
        'working',
        'doc-engineering/02-modules/draft/01-intro.md',
        '## 内部未发布草稿\n\n仅限交付团队可见。',
      )
      await bridgeUpload(
        base,
        bridgeToken,
        manualProj.id,
        'working',
        'doc-engineering/02-modules/draft/document.yaml',
        `title: "内部草稿总纲"\nsections:\n  - id: s1\n    path: 01-intro.md\n`,
        'text/yaml; charset=utf-8',
      )

      const custManualMaster = (await (
        await fetch(`${base}/api/container/v1/projects/${manualProj.id}/master-doc`, {
          headers: { Cookie: manualUser.cookie },
        })
      ).json()) as { available: boolean }
      expect(custManualMaster.available).toBe(false)

      const custExplicitWorking = await fetch(
        `${base}/api/container/v1/projects/${manualProj.id}/master-doc?manifestPath=${encodeURIComponent('working/doc-engineering/02-modules/draft/document.yaml')}`,
        { headers: { Cookie: manualUser.cookie } },
      )
      expect(custExplicitWorking.status).toBe(403)

      const opManualCompile = await fetch(
        `${base}/api/container/v1/projects/${manualProj.id}/master-doc/compile?format=json`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: op.cookie },
          body: JSON.stringify({ saveToDeliverables: true }),
        },
      )
      expect(opManualCompile.status).toBe(200)
      const opCompiledJson = (await opManualCompile.json()) as { file: { area: string } }
      expect(opCompiledJson.file.area).toBe('working')

      // 6. deliverables/ manifest takes precedence over working/ manifest when both exist
      await bridgeUpload(
        base,
        bridgeToken,
        proj.id,
        'deliverables',
        'release/01-exec.md',
        '## 正式发布摘要\n\n已定稿版本。',
      )
      await bridgeUpload(
        base,
        bridgeToken,
        proj.id,
        'deliverables',
        'release/document.yaml',
        `doc_id: official-release\ntitle: "正式交付总纲"\nversion: "v3.0"\nsections:\n  - id: exec\n    path: 01-exec.md\n`,
        'text/yaml; charset=utf-8',
      )
      const preferredDoc = (await (
        await fetch(`${base}/api/container/v1/projects/${proj.id}/master-doc`, {
          headers: { Cookie: autoUser.cookie },
        })
      ).json()) as { available: boolean; manifestPath: string; title: string; version: string }
      expect(preferredDoc.available).toBe(true)
      expect(preferredDoc.manifestPath).toBe('deliverables/release/document.yaml')
      expect(preferredDoc.title).toBe('正式交付总纲')
      expect(preferredDoc.version).toBe('v3.0')

      // 7. Customer message carries previewProjectId/moduleId/sectionTitle metadata end-to-end
      const ctxMsgRes = await fetch(`${base}/api/container/v1/projects/${proj.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: autoUser.cookie },
        body: JSON.stringify({
          body: '请优化这一章的 SLA 措辞',
          previewProjectId: proj.id,
          moduleId: 'sec-arch',
          modulePath: 'working/doc-engineering/02-modules/proposal/02-architecture.md',
          sectionTitle: '第二章 技术架构',
        }),
      })
      expect(ctxMsgRes.status).toBe(201)
      const ctxMsgJson = (await ctxMsgRes.json()) as {
        event: { payload: { meta?: Record<string, unknown> } }
      }
      expect(ctxMsgJson.event.payload.meta).toMatchObject({
        previewProjectId: proj.id,
        moduleId: 'sec-arch',
        modulePath: 'working/doc-engineering/02-modules/proposal/02-architecture.md',
        sectionTitle: '第二章 技术架构',
      })
    },
  )

  it(
    'enforces OPERATOR_SUBJECTS on clone-inputs and copies ONLY inputs/ into an isolated project with independent blobs',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-clone-inputs-test-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const bridgeToken = 'brg_clone_inputs_test'
      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: bridgeToken,
        AUTH_MODE: 'local_account',
        SESSION_SECRET: 'clone-secret',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        DELIVERY_RELEASE_MODE: 'manual_release',
        AUTO_RELEASE_SUBJECTS: 'loc_blind_tester',
        OPERATOR_SUBJECTS: 'loc_clone_op',
      })
      cleanups.push(() => runtime.close())
      const base = runtime.baseUrl

      const pilot = await registerUser(base, 'pilot_orig', 'Original Pilot')
      const tester = await registerUser(base, 'blind_tester', 'Blind Tester')
      const op = await registerUser(base, 'clone_op', 'Clone Operator')

      const srcProj = (
        (await (
          await fetch(`${base}/api/container/v1/projects`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: pilot.cookie },
            body: JSON.stringify({ title: '真实客户标书项目', workflowMode: 'direct' }),
          })
        ).json()) as { project: { id: string } }
      ).project

      // Populate inputs/, working/, deliverables/, and events on source project
      const in1 = await bridgeUpload(
        base,
        bridgeToken,
        srcProj.id,
        'inputs',
        'rfp/01-requirements.md',
        '# RFP Requirements\nMust support 99.95% SLA.',
      )
      const in2Bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x42, 0x99])
      const in2 = await bridgeUpload(
        base,
        bridgeToken,
        srcProj.id,
        'inputs',
        'diagrams/topology.png',
        in2Bytes,
        'image/png',
      )
      await bridgeUpload(
        base,
        bridgeToken,
        srcProj.id,
        'working',
        'secret-analysis.md',
        '# DO NOT CLONE WORKING',
      )
      await bridgeUpload(
        base,
        bridgeToken,
        srcProj.id,
        'deliverables',
        'v1.0/published.md',
        '# DO NOT CLONE DELIVERABLES',
      )

      const msgRes = await fetch(`${base}/api/container/v1/projects/${srcProj.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: pilot.cookie },
        body: JSON.stringify({ body: 'Private customer message on source project' }),
      })
      expect(msgRes.status).toBe(201)

      // Non-operators MUST receive 403
      for (const nonOpCookie of [pilot.cookie, tester.cookie]) {
        const denied = await fetch(
          `${base}/api/container/v1/operator/projects/${srcProj.id}/clone-inputs`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: nonOpCookie },
            body: JSON.stringify({ targetSubject: tester.subject }),
          },
        )
        expect(denied.status).toBe(403)
      }

      // Explicit operator clones ONLY inputs/ into blind_tester (auto release trial account)
      const cloneRes = await fetch(
        `${base}/api/container/v1/operator/projects/${srcProj.id}/clone-inputs`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: op.cookie },
          body: JSON.stringify({
            targetSubject: tester.subject,
            title: '盲测验证副本',
          }),
        },
      )
      expect(cloneRes.status).toBe(201)
      const cloned = (await cloneRes.json()) as {
        project: {
          id: string
          subject: string
          title: string
          deliveryReleaseMode: string
        }
        copiedFiles: number
        copiedBytes: number
      }
      expect(cloned.project.id).not.toBe(srcProj.id)
      expect(cloned.project.subject).toBe(tester.subject)
      expect(cloned.project.title).toBe('盲测验证副本')
      expect(cloned.project.deliveryReleaseMode).toBe('auto')
      expect(cloned.copiedFiles).toBe(2)
      expect(cloned.copiedBytes).toBe(in1.bytes + in2.bytes)

      // Verify cloned project has ONLY the 2 inputs/ files, ZERO working/, ZERO deliverables/, ZERO events
      const clonedDetail = (await (
        await fetch(`${base}/api/container/v1/projects/${cloned.project.id}`, {
          headers: { Cookie: tester.cookie },
        })
      ).json()) as {
        files: Array<{ id: string; area: string; path: string; filename: string; sha256: string; bytes: number }>
        events: unknown[]
      }
      expect(clonedDetail.events).toHaveLength(0)
      expect(clonedDetail.files).toHaveLength(2)
      expect(clonedDetail.files.every((f) => f.area === 'inputs')).toBe(true)
      expect(clonedDetail.files.map((f) => f.path).sort()).toEqual([
        'diagrams/topology.png',
        'rfp/01-requirements.md',
      ])
      expect(clonedDetail.files.find((f) => f.path === 'rfp/01-requirements.md')?.sha256).toBe(
        in1.sha256,
      )
      expect(clonedDetail.files.find((f) => f.path === 'diagrams/topology.png')?.sha256).toBe(
        in2.sha256,
      )

      // Verify blobs are independent: deleting cloned input file leaves source input intact
      const clonedIn1 = clonedDetail.files.find((f) => f.path === 'rfp/01-requirements.md')!
      const delCloned = await fetch(
        `${base}/api/container/v1/projects/${cloned.project.id}/files/${clonedIn1.id}`,
        { method: 'DELETE', headers: { Cookie: tester.cookie } },
      )
      expect(delCloned.status).toBe(200)

      const dlSourceStillIntact = await fetch(
        `${base}/api/container/v1/projects/${srcProj.id}/files/${in1.id}/download`,
        { headers: { Cookie: pilot.cookie } },
      )
      expect(dlSourceStillIntact.status).toBe(200)
      expect(Buffer.from(await dlSourceStillIntact.arrayBuffer()).toString('utf8')).toContain(
        'Must support 99.95% SLA.',
      )

      // Source project remains untouched in manual_release with its original events & areas
      const srcCheck = (await (
        await fetch(`${base}/api/container/v1/projects/${srcProj.id}`, {
          headers: { Cookie: op.cookie },
        })
      ).json()) as {
        project: { deliveryReleaseMode: string }
        files: Array<{ area: string }>
        events: unknown[]
      }
      expect(srcCheck.project.deliveryReleaseMode).toBe('manual_release')
      expect(srcCheck.files.map((f) => f.area).sort()).toEqual([
        'deliverables',
        'inputs',
        'inputs',
        'working',
      ])
      expect(srcCheck.events).toHaveLength(1)
    },
  )
})
