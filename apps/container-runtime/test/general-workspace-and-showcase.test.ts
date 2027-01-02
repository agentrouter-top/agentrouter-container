import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ShowcaseDetailResponseSchema,
  ShowcaseForkResponseSchema,
  ShowcaseListResponseSchema,
} from '@agentrouter-top/container-protocol'
import { AuthService } from '../server/auth.ts'
import { loadRuntimeConfig } from '../server/config.ts'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import { ensureShowcaseSchema } from '../server/domains/showcase/showcase-schema.ts'
import { createContainerRuntimeServer } from '../server/http.ts'
import { SandboxStorage } from '../server/storage.ts'
import { ContainerStore } from '../server/store.ts'

interface TestHarness {
  baseUrl: string
  bridgeToken: string
  store: ContainerStore
  cleanup: () => Promise<void>
}

const harnesses: TestHarness[] = []

afterEach(async () => {
  while (harnesses.length > 0) {
    const h = harnesses.pop()!
    await h.cleanup()
  }
})

async function createRuntimeHarness(envOverrides: Record<string, string> = {}): Promise<TestHarness> {
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const rawConn = socketServer.getServerConn()
  const port = rawConn.match(/:(\d+)$/)?.[1]
  if (!port) throw new Error(`Unexpected PGLiteSocketServer conn: ${rawConn}`)
  const databaseUrl = `postgres://postgres@127.0.0.1:${port}/postgres`

  const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-showcase-st-'))
  const webDir = await mkdtemp(path.join(os.tmpdir(), 'ar-showcase-web-'))
  await writeFile(path.join(webDir, 'index.html'), '<!doctype html><html><body>Studio SPA</body></html>', 'utf8')

  const bridgeToken = 'ar_brg_showcase_test_token'
  const config = loadRuntimeConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    DATABASE_URL: databaseUrl,
    STORAGE_DIR: storageDir,
    WEB_DIR: webDir,
    BRIDGE_TOKEN: bridgeToken,
    CONTAINER_RECIPE: 'general-workspace-v1',
    AUTH_MODE: 'dev_header',
    AI_ACCESS_GATE_MODE: 'open',
    OPERATOR_SUBJECTS: 'op_admin',
    PUBLIC_BASE_URL: 'https://dev-app-ad-doc.agentrouter.art',
    ...envOverrides,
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
  await store.syncContainerConfig()
  const auth = new AuthService(config)
  const srv = createContainerRuntimeServer({ config, store, auth })
  const baseUrl = await srv.start()

  const harness: TestHarness = {
    baseUrl,
    bridgeToken,
    store,
    cleanup: async () => {
      await srv.stop({ maxDrainMs: 200 }).catch(() => {})
      await pool.end().catch(() => {})
      await socketServer.stop().catch(() => {})
      await pglite.close().catch(() => {})
      await rm(storageDir, { recursive: true, force: true }).catch(() => {})
      await rm(webDir, { recursive: true, force: true }).catch(() => {})
    },
  }
  harnesses.push(harness)
  return harness
}

describe('general-workspace-v1 runtime config, brand overrides & legacy bid-delivery-v1 compatibility', () => {
  it('keeps STORE_BILLING_APP_ID and PUBLIC_BASE_URL-derived containerAppId invariant when switching recipe from bid-delivery-v1 to general-workspace-v1', () => {
    const baseEnv = {
      DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/postgres',
      BRIDGE_TOKEN: 'ar_brg_billing_stability',
      PUBLIC_BASE_URL: 'https://dev-app-ad-doc.agentrouter.art',
    }
    const bidCfg = loadRuntimeConfig({ ...baseEnv, CONTAINER_RECIPE: 'bid-delivery-v1' })
    const genCfg = loadRuntimeConfig({
      ...baseEnv,
      CONTAINER_RECIPE: 'general-workspace-v1',
      CONTAINER_BRAND_TITLE: '极光协同工作台',
    })
    expect(bidCfg.containerAppId).toBe('ad-doc')
    expect(genCfg.containerAppId).toBe('ad-doc')
    expect(genCfg.storeBilling.appId).toBe(bidCfg.storeBilling.appId)
    expect(genCfg.container.branding.title).toBe('极光协同工作台')
    expect(genCfg.container.metadata.brandName).toBe('极光协同工作台')

    const explicitBid = loadRuntimeConfig({
      ...baseEnv,
      CONTAINER_RECIPE: 'bid-delivery-v1',
      STORE_BILLING_APP_ID: 'app_prod_desk_fixed',
    })
    const explicitGen = loadRuntimeConfig({
      ...baseEnv,
      CONTAINER_RECIPE: 'general-workspace-v1',
      STORE_BILLING_APP_ID: 'app_prod_desk_fixed',
    })
    expect(explicitGen.storeBilling.appId).toBe('app_prod_desk_fixed')
    expect(explicitGen.storeBilling.appId).toBe(explicitBid.storeBilling.appId)
  })

  it('serves legacy bid-delivery-v1 projects, accepts all 5 legacy annotationPresets without 400, and lists cross-recipe projects for operators', async () => {
    const h = await createRuntimeHarness()
    const legacySubject = 'usr_luoyichao'

    // Seed a legacy bid-delivery-v1 project row & file directly (simulating pre-switch state)
    const legacyProjectId = 'prj_legacy_bid01'
    const legacyFileId = 'fil_legacy_doc01'
    const stored = await h.store.storage.writeProjectFile({
      subject: legacySubject,
      projectId: legacyProjectId,
      area: 'deliverables',
      fileId: legacyFileId,
      relativePath: 'v1.0/方案正文.md',
      data: Buffer.from('# 技术方案\n第一段正文内容。\n', 'utf8'),
    })
    await h.store.pool.query(
      `INSERT INTO projects (
         id, container_id, subject, title, kind, status, workflow_mode,
         delivery_release_mode, payment_status, upload_unlocked, quota_status,
         intake_data, last_event_seq, created_at, updated_at
       ) VALUES (
         $1, 'bid-delivery-v1', $2, '历史招投标项目', 'space', 'open', 'direct',
         'auto', 'waived', TRUE, 'normal',
         '{"bid_deadline":"2027-02-01"}'::jsonb, 0, NOW(), NOW()
       )`,
      [legacyProjectId, legacySubject],
    )
    await h.store.pool.query(
      `INSERT INTO sandbox_files (
         id, project_id, subject, area, path, filename, mime_type,
         bytes, sha256, version, uploaded_by, storage_rel_path, created_at, updated_at
       ) VALUES ($1, $2, $3, 'deliverables', 'v1.0/方案正文.md', '方案正文.md', 'text/markdown; charset=utf-8', $4, $5, 'v1.0', 'agent', $6, NOW(), NOW())`,
      [legacyFileId, legacyProjectId, legacySubject, stored.bytes, stored.sha256, stored.storageRelPath],
    )

    // Create a new general-workspace-v1 project for another user
    const newProjRes = await fetch(`${h.baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Subject': 'usr_new_creator',
      },
      body: JSON.stringify({ title: '通用创作空间', kind: 'space' }),
    })
    expect(newProjRes.status).toBe(201)
    const { project: newProject } = (await newProjRes.json()) as { project: { id: string; containerId: string } }
    expect(newProject.containerId).toBe('general-workspace-v1')

    // Legacy user still sees their bid-delivery-v1 project
    const legacyListRes = await fetch(`${h.baseUrl}/api/container/v1/projects`, {
      headers: { 'X-Subject': legacySubject },
    })
    expect(legacyListRes.status).toBe(200)
    const legacyList = (await legacyListRes.json()) as { projects: Array<{ id: string }> }
    expect(legacyList.projects.map((p) => p.id)).toContain(legacyProjectId)

    // Legacy user can post annotations using ALL 5 bid-delivery-v1 preset IDs with zero 400s!
    for (const presetId of ['rewrite', 'verify_fact', 'risk_flag', 'need_evidence', 'confirm_ok']) {
      const annRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${legacyProjectId}/annotations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Subject': legacySubject,
        },
        body: JSON.stringify({
          presetId,
          comment: `legacy preset ${presetId}`,
          anchor: {
            targetKind: 'file',
            targetId: legacyFileId,
            locator: { kind: 'text_quote', exact: '第一段正文内容' },
          },
        }),
      })
      expect(annRes.status, `preset ${presetId} must not 400 under general-workspace-v1`).toBe(201)
    }

    // Operator inbox lists BOTH legacy bid-delivery-v1 and new general-workspace-v1 projects by default
    const opAllRes = await fetch(`${h.baseUrl}/api/container/v1/operator/projects`, {
      headers: { 'X-Subject': 'op_admin' },
    })
    expect(opAllRes.status).toBe(200)
    const opAll = (await opAllRes.json()) as { projects: Array<{ id: string; containerId: string }> }
    const opAllIds = opAll.projects.map((p) => p.id)
    expect(opAllIds).toContain(legacyProjectId)
    expect(opAllIds).toContain(newProject.id)

    // Optional `?recipe=bid-delivery-v1` filter scopes operator listing cleanly
    const opBidRes = await fetch(`${h.baseUrl}/api/container/v1/operator/projects?recipe=bid-delivery-v1`, {
      headers: { 'X-Subject': 'op_admin' },
    })
    expect(opBidRes.status).toBe(200)
    const opBid = (await opBidRes.json()) as { projects: Array<{ id: string; containerId: string }> }
    expect(opBid.projects.map((p) => p.id)).toEqual([legacyProjectId])
  })
})

describe('Showcase Gallery public read, security isolation & authenticated Fork/Remix kernel', () => {
  it('serves public showcase catalog & detail without auth, filters by category, and blocks private data & unsafe/XSS preview URLs', async () => {
    const h = await createRuntimeHarness()

    // Create a private customer space with sensitive text to verify zero leakage on public showcase
    const privRes = await fetch(`${h.baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'usr_private_secret' },
      body: JSON.stringify({ title: 'PRIVATE_CONFIDENTIAL_SPACE_XYZ', kind: 'space' }),
    })
    expect(privRes.status).toBe(201)

    // 1. Public list requires NO auth headers
    const listRes = await fetch(`${h.baseUrl}/api/container/v1/showcase`)
    expect(listRes.status).toBe(200)
    const listRaw = await listRes.text()
    expect(listRaw).not.toContain('PRIVATE_CONFIDENTIAL_SPACE_XYZ')
    expect(listRaw).not.toContain('usr_private_secret')

    const listData = ShowcaseListResponseSchema.parse(JSON.parse(listRaw))
    expect(listData.items.map((i) => i.slug)).toEqual([
      'bronze-empire-rts',
      'interactive-product-launch-hub',
      'data-ops-toolbox',
      'executive-strategy-deck',
    ])
    expect(listData.categories.map((c) => c.id)).toEqual(['game', 'app', 'tool', 'deck'])

    const aoe = listData.items[0]!
    expect(aoe.previewMode).toBe('iframe_sandbox')
    expect(aoe.previewUrl).toBe('https://dev-app-ad-aoe.agentrouter.art/')
    expect(aoe.featured).toBe(true)

    // 2. Category filter & invalid category 400
    const gameRes = await fetch(`${h.baseUrl}/api/container/v1/showcase?category=game`)
    expect(gameRes.status).toBe(200)
    const gameData = ShowcaseListResponseSchema.parse(await gameRes.json())
    expect(gameData.items.map((i) => i.slug)).toEqual(['bronze-empire-rts'])

    const badCatRes = await fetch(`${h.baseUrl}/api/container/v1/showcase?category=bidding`)
    expect(badCatRes.status).toBe(400)

    // 3. Public detail includes sanitized starterFiles metadata (area='inputs', NO raw content/secrets)
    const detailRes = await fetch(`${h.baseUrl}/api/container/v1/showcase/bronze-empire-rts`)
    expect(detailRes.status).toBe(200)
    const detailJson = (await detailRes.json()) as Record<string, unknown>
    const detailData = ShowcaseDetailResponseSchema.parse(detailJson)
    expect(detailData.item.starterFiles.length).toBeGreaterThanOrEqual(3)
    for (const sf of detailData.item.starterFiles) {
      expect(sf.area).toBe('inputs')
      expect(sf.bytes).toBeGreaterThan(0)
      expect('content' in (sf as Record<string, unknown>)).toBe(false)
    }

    const notFoundRes = await fetch(`${h.baseUrl}/api/container/v1/showcase/non-existent-slug`)
    expect(notFoundRes.status).toBe(404)

    // 4. XSS / unsafe-origin defense-in-depth directly against DB rows
    await h.store.pool.query(
      `INSERT INTO showcase_items (
         slug, title, tagline, description, category, tags_json,
         preview_url, preview_mode, starter_prompt, published
       ) VALUES
         ('xss-js-scheme', 'XSS JS', 'bad', 'bad', 'game', '[]'::jsonb, 'javascript:alert(1)', 'iframe_sandbox', 'hi', TRUE),
         ('xss-desk-origin', 'XSS Desk', 'bad', 'bad', 'game', '[]'::jsonb, 'https://desk.agentrouter.top/evil.html', 'iframe_sandbox', 'hi', TRUE),
         ('xss-self-origin', 'XSS Self', 'bad', 'bad', 'game', '[]'::jsonb, 'https://dev-app-ad-doc.agentrouter.art/evil.html', 'iframe_sandbox', 'hi', TRUE),
         ('xss-data-uri', 'XSS Data', 'bad', 'bad', 'app', '[]'::jsonb, 'data:text/html,<script>alert(1)</script>', 'iframe_sandbox', 'hi', TRUE),
         ('unpublished-draft', 'Draft', 'hidden', 'hidden', 'app', '[]'::jsonb, NULL, 'markdown', 'hi', FALSE)`,
    )

    const filteredListRes = await fetch(`${h.baseUrl}/api/container/v1/showcase`)
    expect(filteredListRes.status).toBe(200)
    const filteredList = ShowcaseListResponseSchema.parse(await filteredListRes.json())
    const slugs = filteredList.items.map((i) => i.slug)
    expect(slugs).not.toContain('xss-js-scheme')
    expect(slugs).not.toContain('xss-desk-origin')
    expect(slugs).not.toContain('xss-self-origin')
    expect(slugs).not.toContain('xss-data-uri')
    expect(slugs).not.toContain('unpublished-draft')

    for (const blockedSlug of ['xss-js-scheme', 'xss-desk-origin', 'xss-self-origin', 'xss-data-uri']) {
      const blockedRes = await fetch(`${h.baseUrl}/api/container/v1/showcase/${blockedSlug}`)
      expect(blockedRes.status, `${blockedSlug} must be blocked`).toBe(403)
    }
    const unpubRes = await fetch(`${h.baseUrl}/api/container/v1/showcase/unpublished-draft`)
    expect(unpubRes.status).toBe(404)
  })

  it('requires auth for fork, creates real kind=space project with inputs/ starter files + materials_landed event (visible even in manual_release), and increments forkCount', async () => {
    // Use AUTH_MODE=local + DELIVERY_RELEASE_MODE=manual_release to prove:
    // (a) unauthenticated POST .../fork returns 401
    // (b) authenticated POST .../fork succeeds and starter files in `inputs/` stay visible even in manual_release mode!
    const h = await createRuntimeHarness({
      AUTH_MODE: 'local_account',
      DELIVERY_RELEASE_MODE: 'manual_release',
    })

    // 1. Unauthenticated fork MUST be rejected with 401
    const unauthFork = await fetch(`${h.baseUrl}/api/container/v1/showcase/bronze-empire-rts/fork`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(unauthFork.status).toBe(401)

    // Public read STILL works with AUTH_MODE=local and zero cookies!
    const publicRead = await fetch(`${h.baseUrl}/api/container/v1/showcase/bronze-empire-rts`)
    expect(publicRead.status).toBe(200)

    // 2. Register a real local customer account to get an authentic session cookie
    const regRes = await fetch(`${h.baseUrl}/api/container/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'remix_creator',
        password: 'StrongPassword123!',
        displayName: 'Remix 创作者',
      }),
    })
    expect(regRes.status).toBe(201)
    const setCookie = regRes.headers.get('set-cookie')
    expect(setCookie).toBeTruthy()
    const cookieHeader = setCookie!.split(';')[0]!

    // 3. Authenticated fork creates a real kind='space' project + seeds starter files into inputs/ + emits materials_landed
    const forkRes = await fetch(`${h.baseUrl}/api/container/v1/showcase/bronze-empire-rts/fork`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookieHeader,
      },
      body: JSON.stringify({ title: '我的青铜帝国魔改版' }),
    })
    expect(forkRes.status).toBe(201)
    const forkData = ShowcaseForkResponseSchema.parse(await forkRes.json())
    expect(forkData.forkedFromSlug).toBe('bronze-empire-rts')
    expect(forkData.project.kind).toBe('space')
    expect(forkData.project.title).toBe('我的青铜帝国魔改版')
    expect(forkData.project.intakeData.forkedFromSlug).toBe('bronze-empire-rts')
    expect(forkData.starterPrompt.length).toBeGreaterThan(10)
    expect(forkData.forkCount).toBe(1)
    expect(forkData.seededFiles.length).toBeGreaterThanOrEqual(3)
    expect(forkData.seededFiles.every((f) => f.area === 'inputs')).toBe(true)

    // 4. Even under manual_release mode, caller sees ALL seeded starter files and can download real content
    const filesRes = await fetch(
      `${h.baseUrl}/api/container/v1/projects/${forkData.project.id}/files`,
      { headers: { Cookie: cookieHeader } },
    )
    expect(filesRes.status).toBe(200)
    const filesJson = (await filesRes.json()) as {
      files: Array<{ id: string; path: string; area: string }>
    }
    expect(filesJson.files.map((f) => f.path).sort()).toEqual([
      'README.md',
      'config/units-and-tech.json',
      'design/game-mechanics.md',
    ])
    expect(filesJson.files.every((f) => f.area === 'inputs')).toBe(true)

    const unitsFile = filesJson.files.find((f) => f.path === 'config/units-and-tech.json')!
    const dlRes = await fetch(
      `${h.baseUrl}/api/container/v1/projects/${forkData.project.id}/files/${unitsFile.id}/download`,
      { headers: { Cookie: cookieHeader } },
    )
    expect(dlRes.status).toBe(200)
    const unitsJson = JSON.parse(await dlRes.text()) as { units: Array<{ id: string }> }
    expect(unitsJson.units.map((u) => u.id)).toContain('bronze_spearman')

    // 5. Event timeline contains the emitted `materials_landed` event (format=v2 allowlist compatible!)
    const eventsRes = await fetch(
      `${h.baseUrl}/api/container/v1/projects/${forkData.project.id}/events?format=v2`,
      { headers: { Cookie: cookieHeader } },
    )
    expect(eventsRes.status).toBe(200)
    const eventsJson = (await eventsRes.json()) as {
      events: Array<{ payload: { kind: string; fileCount?: number; files?: Array<{ relativePath?: string }> } }>
    }
    const landed = eventsJson.events.find((e) => e.payload.kind === 'materials_landed')
    expect(landed, 'fork must emit a customer-visible materials_landed event').toBeTruthy()
    expect(landed!.payload.fileCount).toBe(forkData.seededFiles.length)

    // 6. Fork count persisted and increments atomically across forks
    const afterDetailRes = await fetch(`${h.baseUrl}/api/container/v1/showcase/bronze-empire-rts`)
    const afterDetail = ShowcaseDetailResponseSchema.parse(await afterDetailRes.json())
    expect(afterDetail.item.forkCount).toBe(1)

    const fork2Res = await fetch(`${h.baseUrl}/api/container/v1/showcase/bronze-empire-rts/fork`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookieHeader,
      },
      body: JSON.stringify({}),
    })
    expect(fork2Res.status).toBe(201)
    const fork2Data = ShowcaseForkResponseSchema.parse(await fork2Res.json())
    expect(fork2Data.forkCount).toBe(2)
    expect(fork2Data.project.id).not.toBe(forkData.project.id)
  })

  it('honors custom SHOWCASE_ALLOWED_PREVIEW_ORIGINS end-to-end across list, detail, and fork while still blocking unlisted/forbidden origins', async () => {
    const prevAllowed = process.env.SHOWCASE_ALLOWED_PREVIEW_ORIGINS
    process.env.SHOWCASE_ALLOWED_PREVIEW_ORIGINS =
      'https://play.partner-sandbox.example,https://desk.agentrouter.top'
    try {
      const h = await createRuntimeHarness()
      // Prime schema via public read first
      const initRes = await fetch(`${h.baseUrl}/api/container/v1/showcase`)
      expect(initRes.status).toBe(200)

      // Insert 3 test showcase rows:
      // 1) custom allowlisted HTTPS origin -> MUST be served & forkable!
      // 2) unlisted external HTTPS origin -> MUST be omitted from list & 403 on detail/fork!
      // 3) forbidden primary desk origin even though listed in env -> MUST STILL be blocked!
      await h.store.pool.query(
        `INSERT INTO showcase_items (
           slug, title, tagline, description, category, tags_json,
           preview_url, preview_mode, starter_prompt, starter_files_json, published
         ) VALUES
           (
             'partner-sandbox-game', '伙伴沙盒演示', '外部受信任预览域', '自定义白名单预览测试', 'game', '["Sandbox"]'::jsonb,
             'https://play.partner-sandbox.example/demo/', 'iframe_sandbox', '继续优化伙伴沙盒演示',
             '[{"path":"README.md","area":"inputs","mimeType":"text/markdown; charset=utf-8","summary":"说明","content":"# Partner Demo\\n"}]'::jsonb,
             TRUE
           ),
           (
             'unlisted-origin-game', '未加白外部域', '未授权域', '应被拦截', 'game', '[]'::jsonb,
             'https://unlisted.other-domain.example/demo/', 'iframe_sandbox', 'hi', '[]'::jsonb, TRUE
           ),
           (
             'forbidden-desk-even-in-env', '禁止主站回环', '禁止主站', '即使加入环境变量也必须拦截', 'game', '[]'::jsonb,
             'https://desk.agentrouter.top/game.html', 'iframe_sandbox', 'hi', '[]'::jsonb, TRUE
           )`,
      )

      const listRes = await fetch(`${h.baseUrl}/api/container/v1/showcase?category=game`)
      expect(listRes.status).toBe(200)
      const listData = ShowcaseListResponseSchema.parse(await listRes.json())
      const gameSlugs = listData.items.map((i) => i.slug)
      expect(gameSlugs).toContain('bronze-empire-rts')
      expect(gameSlugs).toContain('partner-sandbox-game')
      expect(gameSlugs).not.toContain('unlisted-origin-game')
      expect(gameSlugs).not.toContain('forbidden-desk-even-in-env')

      const customDetailRes = await fetch(
        `${h.baseUrl}/api/container/v1/showcase/partner-sandbox-game`,
      )
      expect(customDetailRes.status).toBe(200)
      const customDetail = ShowcaseDetailResponseSchema.parse(await customDetailRes.json())
      expect(customDetail.item.previewUrl).toBe('https://play.partner-sandbox.example/demo/')

      const customForkRes = await fetch(
        `${h.baseUrl}/api/container/v1/showcase/partner-sandbox-game/fork`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': 'usr_partner_tester' },
          body: JSON.stringify({}),
        },
      )
      expect(customForkRes.status).toBe(201)
      const customFork = ShowcaseForkResponseSchema.parse(await customForkRes.json())
      expect(customFork.forkedFromSlug).toBe('partner-sandbox-game')
      expect(customFork.seededFiles).toHaveLength(1)

      // Unlisted & forbidden desk origin MUST stay blocked (403)
      const unlistedDetail = await fetch(
        `${h.baseUrl}/api/container/v1/showcase/unlisted-origin-game`,
      )
      expect(unlistedDetail.status).toBe(403)
      const forbiddenDetail = await fetch(
        `${h.baseUrl}/api/container/v1/showcase/forbidden-desk-even-in-env`,
      )
      expect(forbiddenDetail.status).toBe(403)

      // Idempotent cold-boot advisory-locked bootstrap on an already-seeded DB preserves fork_count
      await expect(ensureShowcaseSchema(h.store.pool)).resolves.toBeUndefined()
      const verifyCountRes = await fetch(
        `${h.baseUrl}/api/container/v1/showcase/partner-sandbox-game`,
      )
      const verifyCount = ShowcaseDetailResponseSchema.parse(await verifyCountRes.json())
      expect(verifyCount.item.forkCount).toBe(1)
    } finally {
      if (prevAllowed === undefined) {
        delete process.env.SHOWCASE_ALLOWED_PREVIEW_ORIGINS
      } else {
        process.env.SHOWCASE_ALLOWED_PREVIEW_ORIGINS = prevAllowed
      }
    }
  })
})
