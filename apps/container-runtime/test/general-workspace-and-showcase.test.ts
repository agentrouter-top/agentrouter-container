import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import {
  RemixWelcomeComponentPropsSchema,
  ShowcaseDetailResponseSchema,
  ShowcaseForkResponseSchema,
  ShowcaseListResponseSchema,
  ShowcasePublishResponseSchema,
  ShowcaseSnapshotManifestSchema,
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
  storageDir: string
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
    storageDir,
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

  it('requires auth for fork, creates real kind=space project with compact remix_welcome event + immediate preview hydration (visible even in manual_release), and increments forkCount', async () => {
    // Use AUTH_MODE=local_account + DELIVERY_RELEASE_MODE=manual_release to prove:
    // (a) unauthenticated POST .../fork returns 401
    // (b) authenticated POST .../fork succeeds, emits ONE compact remix_welcome ui_component (< 4 KB, zero materials_landed dump),
    //     and exposes webPreviews immediately on both fork response and GET /projects/:id!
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

    // Public read STILL works with AUTH_MODE=local_account and zero cookies!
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

    // 3. Authenticated fork creates a real kind='space' project + emits compact remix_welcome + seeds webPreviews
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
    expect(forkData.webPreviews.length).toBe(1)
    expect(forkData.webPreviews[0]!.url).toBe('https://dev-app-ad-aoe.agentrouter.art/')
    expect(forkData.webPreviews[0]!.source).toBe('showcase_fork')
    expect(forkData.welcomeEvent?.payload.kind).toBe('ui_component')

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

    // 5. Event timeline contains ONE compact `remix_welcome` ui_component (format=v2 compatible, ZERO materials_landed dump!)
    const eventsRes = await fetch(
      `${h.baseUrl}/api/container/v1/projects/${forkData.project.id}/events?format=v2`,
      { headers: { Cookie: cookieHeader } },
    )
    expect(eventsRes.status).toBe(200)
    const eventsJson = (await eventsRes.json()) as {
      events: Array<{ payload: Record<string, unknown> }>
    }
    expect(eventsJson.events).toHaveLength(1)
    expect(eventsJson.events.some((e) => e.payload.kind === 'materials_landed')).toBe(false)
    const welcome = eventsJson.events[0]!
    expect(welcome.payload.kind).toBe('ui_component')
    expect(welcome.payload.componentType).toBe('remix_welcome')
    expect(welcome.payload.interactive).toBe(false)
    expect(welcome.payload.requiresBell).toBe(false)
    const parsedProps = RemixWelcomeComponentPropsSchema.parse(welcome.payload.props)
    expect(parsedProps.slug).toBe('bronze-empire-rts')
    expect(parsedProps.hasPreview).toBe(true)
    expect(parsedProps.previewUrl).toBe('https://dev-app-ad-aoe.agentrouter.art/')
    expect(parsedProps.fileCount).toBe(forkData.seededFiles.length)
    expect(parsedProps.quickPrompts.length).toBeGreaterThanOrEqual(2)
    expect(Buffer.byteLength(JSON.stringify(welcome), 'utf8')).toBeLessThan(4096)

    // 5b. GET /projects/:id immediately exposes seeded external preview in webPreviews
    const projRes = await fetch(
      `${h.baseUrl}/api/container/v1/projects/${forkData.project.id}?format=v2`,
      { headers: { Cookie: cookieHeader } },
    )
    expect(projRes.status).toBe(200)
    const projJson = (await projRes.json()) as {
      webPreviews: Array<{ url: string; source: string }>
      events: Array<{ payload: Record<string, unknown> }>
    }
    expect(projJson.webPreviews.map((p) => p.url)).toContain('https://dev-app-ad-aoe.agentrouter.art/')
    expect(projJson.webPreviews[0]?.source).toBe('showcase_fork')
    expect(projJson.events.map((e) => e.payload.componentType)).toEqual(['remix_welcome'])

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

  it('publishes a Space into a sanitized read-only filesystem snapshot excluding private inputs/, chat logs, .git/, node_modules/, and .env/secret files', async () => {
    const h = await createRuntimeHarness({ DELIVERY_RELEASE_MODE: 'auto' })
    const owner = 'usr_publisher_alpha'

    const createRes = await fetch(`${h.baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': owner },
      body: JSON.stringify({ title: '自研交互数据工作台', kind: 'space' }),
    })
    expect(createRes.status).toBe(201)
    const { project } = (await createRes.json()) as { project: { id: string } }

    // Post private customer chat message that MUST NEVER appear in snapshot or showcase API
    const chatRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${project.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': owner },
      body: JSON.stringify({ body: 'TOP_SECRET_CUSTOMER_CHAT_TOKEN_998877' }),
    })
    expect(chatRes.status).toBe(201)

    const uploadFile = async (area: 'inputs' | 'working' | 'deliverables', relPath: string, content: string, mime = 'text/plain; charset=utf-8') => {
      const filename = relPath.split('/').pop()!
      const res = await fetch(
        `${h.baseUrl}/api/bridge/v1/projects/${encodeURIComponent(project.id)}/sandbox/files`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.bridgeToken}`,
            'X-Agent-Id': 'agent_pub_test',
            'X-Sandbox-Area': area,
            'X-Sandbox-Path': encodeURIComponent(relPath),
            'X-Sandbox-Filename': encodeURIComponent(filename),
            'X-Sandbox-Mime-Type': mime,
          },
          body: content,
        },
      )
      expect([200, 201], `upload ${area}/${relPath}`).toContain(res.status)
    }

    // Real publishable files (deliverables + working)
    await uploadFile('deliverables', 'preview.html', '<!doctype html><html><body><h1>Live Publish Preview</h1></body></html>', 'text/html; charset=utf-8')
    await uploadFile('deliverables', 'README.md', '# Published Demo\nSafe public readme.\n', 'text/markdown; charset=utf-8')
    await uploadFile('working', 'src/engine.ts', 'export const VERSION = 1\n', 'text/typescript; charset=utf-8')
    await uploadFile('working', 'assets/icon.webp', 'RIFF_FAKE_WEBP_BYTES', 'image/webp')

    // Strictly forbidden / private / secret files across ALL areas!
    await uploadFile('inputs', 'private-contract.txt', 'CONFIDENTIAL_CLIENT_NDA_ONLY_FOR_OWNER')
    await uploadFile('working', '.git/config', '[core]\nrepositoryformatversion = 0\n')
    await uploadFile('working', 'node_modules/evil/index.js', 'module.exports = 1\n')
    await uploadFile('working', '.env', 'DATABASE_PASSWORD=super_secret_pw')
    await uploadFile('deliverables', '.env.production', 'API_KEY=sk-live-secret')
    await uploadFile('working', 'config/secrets.json', '{"token":"secret"}')
    await uploadFile('deliverables', 'keys/server.key', '-----BEGIN PRIVATE KEY-----')
    await uploadFile('working', 'chat-log-export.txt', 'private chat log dump')
    // Also insert a pre-existing `.ar-*` internal metadata row directly (bridge blocks uploading `.ar-lease-context.json`)
    const arStored = await h.store.storage.writeProjectFile({
      subject: owner,
      projectId: project.id,
      area: 'working',
      fileId: 'fil_ar_internal_1',
      relativePath: '.ar-internal-meta.json',
      data: Buffer.from('{"leaseToken":"secret"}', 'utf8'),
      contentType: 'application/json',
    })
    await h.store.pool.query(
      `INSERT INTO sandbox_files (
         id, project_id, subject, area, path, filename, mime_type,
         bytes, sha256, version, uploaded_by, storage_rel_path, created_at, updated_at
       ) VALUES (
         'fil_ar_internal_1', $1, $2, 'working', '.ar-internal-meta.json', '.ar-internal-meta.json',
         'application/json', $3, $4, 'v0.1', 'agent', $5, NOW(), NOW()
       )`,
      [project.id, owner, arStored.bytes, arStored.sha256, arStored.storageRelPath],
    )

    // Unsafe external previewUrl MUST be rejected with 400
    const badPreviewRes = await fetch(
      `${h.baseUrl}/api/container/v1/projects/${project.id}/showcase/publish`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': owner },
        body: JSON.stringify({
          slug: 'bad-preview-pub',
          tagline: '非法预览域测试',
          description: '应被拒绝',
          category: 'app',
          previewUrl: 'https://desk.agentrouter.top/steal.html',
          starterPrompt: '继续扩展',
        }),
      },
    )
    expect(badPreviewRes.status).toBe(400)

    // Non-operator MUST NOT overwrite official slug (`bronze-empire-rts`)
    const hijackOfficialRes = await fetch(
      `${h.baseUrl}/api/container/v1/projects/${project.id}/showcase/publish`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': owner },
        body: JSON.stringify({
          slug: 'bronze-empire-rts',
          tagline: '劫持测试',
          description: '非管理员不可覆盖官方作品',
          category: 'game',
          starterPrompt: 'hijack',
        }),
      },
    )
    expect(hijackOfficialRes.status).toBe(403)

    // Valid publish succeeds and sanitizes snapshot cleanly
    const pubRes = await fetch(
      `${h.baseUrl}/api/container/v1/projects/${project.id}/showcase/publish`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': owner },
        body: JSON.stringify({
          slug: 'custom-published-workbench',
          tagline: '社区发布的实时预览与源码工作台',
          description: '包含 deliverables/preview.html 与 working/src 源码，已剔除所有敏感与私有输入文件。',
          category: 'app',
          tags: ['社区发布', '实时预览'],
          previewUrl: 'https://dev-app-ad-workbench.agentrouter.art/',
          starterPrompt: '基于这个工作台继续扩展新功能模块',
        }),
      },
    )
    expect(pubRes.status).toBe(201)
    const pubData = ShowcasePublishResponseSchema.parse(await pubRes.json())
    expect(pubData.snapshot.slug).toBe('custom-published-workbench')
    expect(pubData.snapshot.fileCount).toBe(4)
    expect(pubData.snapshot.excludedCount).toBe(9)

    // Verify on-disk manifest contains ONLY the 4 allowed files & ZERO secrets/private data
    const manifestPath = path.join(h.storageDir, 'showcase-snapshots', 'custom-published-workbench', 'manifest.json')
    const rawManifest = await readFile(manifestPath, 'utf8')
    expect(rawManifest).not.toContain('private-contract.txt')
    expect(rawManifest).not.toContain('.git')
    expect(rawManifest).not.toContain('node_modules')
    expect(rawManifest).not.toContain('.env')
    expect(rawManifest).not.toContain('secrets.json')
    expect(rawManifest).not.toContain('server.key')
    expect(rawManifest).not.toContain('chat-log')
    expect(rawManifest).not.toContain('.ar-internal')
    expect(rawManifest).not.toContain('.ar-lease')
    expect(rawManifest).not.toContain('TOP_SECRET_CUSTOMER_CHAT_TOKEN_998877')

    const manifest = ShowcaseSnapshotManifestSchema.parse(JSON.parse(rawManifest))
    expect(manifest.files.map((f) => `${f.area}/${f.path}`).sort()).toEqual([
      'deliverables/README.md',
      'deliverables/preview.html',
      'working/assets/icon.webp',
      'working/src/engine.ts',
    ])

    // Another user cannot overwrite owner's published slug
    const otherCreate = await fetch(`${h.baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'usr_other_attacker' },
      body: JSON.stringify({ title: 'Attacker Space', kind: 'space' }),
    })
    const { project: attackerProj } = (await otherCreate.json()) as { project: { id: string } }
    const hijackUserRes = await fetch(
      `${h.baseUrl}/api/container/v1/projects/${attackerProj.id}/showcase/publish`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'usr_other_attacker' },
        body: JSON.stringify({
          slug: 'custom-published-workbench',
          tagline: 'overwrite',
          description: 'overwrite',
          category: 'app',
          starterPrompt: 'overwrite',
        }),
      },
    )
    expect(hijackUserRes.status).toBe(403)

    // Forking the newly published snapshot clones all 4 files (preserving area) + immediate webPreviews & latestHtmlPreview!
    const forkRes = await fetch(
      `${h.baseUrl}/api/container/v1/showcase/custom-published-workbench/fork`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'usr_remixer_beta' },
        body: JSON.stringify({}),
      },
    )
    expect(forkRes.status).toBe(201)
    const forkData = ShowcaseForkResponseSchema.parse(await forkRes.json())
    expect(forkData.seededFiles.map((f) => `${f.area}/${f.path}`).sort()).toEqual([
      'deliverables/README.md',
      'deliverables/preview.html',
      'working/assets/icon.webp',
      'working/src/engine.ts',
    ])
    expect(forkData.webPreviews[0]?.url).toBe('https://dev-app-ad-workbench.agentrouter.art/')
    expect(forkData.latestHtmlPreview?.filename).toBe('preview.html')
  })

  it('batch-clones a 120-file real filesystem snapshot packed via scripts/pack-showcase-snapshot.mjs while emitting ONE compact (< 4 KB) remix_welcome event and exposing preview immediately', async () => {
    const h = await createRuntimeHarness({ DELIVERY_RELEASE_MODE: 'auto' })
    const fixtureDir = await mkdtemp(path.join(os.tmpdir(), 'ar-120-fixture-'))

    try {
      // Build a real 120-file source project + forbidden files (.git, node_modules, dist, deploy, .env)
      await mkdir(path.join(fixtureDir, 'src', 'core'), { recursive: true })
      await mkdir(path.join(fixtureDir, 'public', 'assets'), { recursive: true })
      await mkdir(path.join(fixtureDir, 'tests'), { recursive: true })
      await mkdir(path.join(fixtureDir, 'scripts'), { recursive: true })
      await mkdir(path.join(fixtureDir, '.git'), { recursive: true })
      await mkdir(path.join(fixtureDir, 'node_modules', 'dep'), { recursive: true })
      await mkdir(path.join(fixtureDir, 'dist'), { recursive: true })
      await mkdir(path.join(fixtureDir, 'deploy'), { recursive: true })

      await writeFile(path.join(fixtureDir, 'preview.html'), '<!doctype html><html><body><h1>120-file Game</h1></body></html>', 'utf8')
      await writeFile(path.join(fixtureDir, 'README.md'), '# Bronze Empire 120-File Snapshot\n', 'utf8')
      for (let i = 1; i <= 58; i += 1) {
        await writeFile(path.join(fixtureDir, 'src', 'core', `module-${String(i).padStart(3, '0')}.ts`), `export const m${i} = ${i}\n`, 'utf8')
      }
      for (let i = 1; i <= 35; i += 1) {
        await writeFile(path.join(fixtureDir, 'public', 'assets', `sprite-${String(i).padStart(3, '0')}.webp`), Buffer.from(`WEBP_DATA_${i}`))
      }
      for (let i = 1; i <= 15; i += 1) {
        await writeFile(path.join(fixtureDir, 'scripts', `tool-${String(i).padStart(2, '0')}.mjs`), `console.log(${i})\n`, 'utf8')
      }
      for (let i = 1; i <= 10; i += 1) {
        await writeFile(path.join(fixtureDir, 'tests', `spec-${String(i).padStart(2, '0')}.test.ts`), `export const t${i} = true\n`, 'utf8')
      }
      // Forbidden junk & secrets that pack-showcase-snapshot.mjs MUST exclude
      await writeFile(path.join(fixtureDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
      await writeFile(path.join(fixtureDir, 'node_modules', 'dep', 'index.js'), 'module.exports = 1\n', 'utf8')
      await writeFile(path.join(fixtureDir, 'dist', 'bundle.js'), 'console.log("dist")\n', 'utf8')
      await writeFile(path.join(fixtureDir, 'deploy', 'deploy-secret.ps1'), '$TOKEN="secret"\n', 'utf8')
      await writeFile(path.join(fixtureDir, '.env'), 'SECRET=12345\n', 'utf8')

      const packScript = path.resolve(process.cwd(), '..', '..', 'scripts', 'pack-showcase-snapshot.mjs')
      const outRaw = execFileSync(
        process.execPath,
        [packScript, '--source', fixtureDir, '--slug', 'bronze-empire-rts', '--sandbox-root', h.storageDir, '--area', 'deliverables'],
        { encoding: 'utf8' },
      )
      const packSummary = JSON.parse(outRaw) as { ok: boolean; fileCount: number }
      expect(packSummary.ok).toBe(true)
      expect(packSummary.fileCount).toBe(120)

      // Public detail reflects real 120-file snapshot count while staying capped <= 50 starterFiles
      const detailRes = await fetch(`${h.baseUrl}/api/container/v1/showcase/bronze-empire-rts`)
      expect(detailRes.status).toBe(200)
      const detailData = ShowcaseDetailResponseSchema.parse(await detailRes.json())
      expect(detailData.item.snapshotFileCount).toBe(120)
      expect(detailData.item.starterFiles.length).toBeLessThanOrEqual(50)

      // Fork clones ALL 120 files into the new Space!
      const forkRes = await fetch(`${h.baseUrl}/api/container/v1/showcase/bronze-empire-rts/fork`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'usr_heavy_forker' },
        body: JSON.stringify({ title: '我的 120 文件青铜帝国' }),
      })
      expect(forkRes.status).toBe(201)
      const forkData = ShowcaseForkResponseSchema.parse(await forkRes.json())
      expect(forkData.seededFiles).toHaveLength(120)
      expect(forkData.webPreviews[0]?.url).toBe('https://dev-app-ad-aoe.agentrouter.art/')
      expect(forkData.latestHtmlPreview?.filename).toBe('preview.html')

      // Verify ALL 120 files persisted and downloadable in the new Space
      const projRes = await fetch(
        `${h.baseUrl}/api/container/v1/projects/${forkData.project.id}?format=v2`,
        { headers: { 'X-Subject': 'usr_heavy_forker' } },
      )
      expect(projRes.status).toBe(200)
      const projJson = (await projRes.json()) as {
        files: Array<{ id: string; path: string; area: string }>
        events: Array<{ payload: Record<string, unknown> }>
        webPreviews: Array<{ url: string; source: string }>
        latestHtmlPreview: { filename: string; htmlPreviewUrl: string } | null
      }
      expect(projJson.files).toHaveLength(120)
      expect(projJson.files.some((f) => f.path === 'src/core/module-058.ts')).toBe(true)
      expect(projJson.files.some((f) => f.path === 'public/assets/sprite-035.webp')).toBe(true)
      expect(projJson.files.some((f) => f.path.includes('.env') || f.path.includes('node_modules'))).toBe(false)

      // Immediate preview hydration on GET /projects/:id
      expect(projJson.webPreviews[0]?.url).toBe('https://dev-app-ad-aoe.agentrouter.art/')
      expect(projJson.webPreviews[0]?.source).toBe('showcase_fork')
      expect(projJson.latestHtmlPreview?.filename).toBe('preview.html')

      // EXACTLY ONE compact `remix_welcome` event (< 4 KB, zero filename array dump, zero materials_landed!)
      expect(projJson.events).toHaveLength(1)
      const evt = projJson.events[0]!
      const evtJson = JSON.stringify(evt)
      expect(Buffer.byteLength(evtJson, 'utf8')).toBeLessThan(4096)
      expect(evt.payload.kind).toBe('ui_component')
      expect(evt.payload.componentType).toBe('remix_welcome')
      expect(evtJson).not.toContain('module-058.ts')
      expect(evtJson).not.toContain('sprite-035.webp')
      const props = RemixWelcomeComponentPropsSchema.parse(evt.payload.props)
      expect(props.fileCount).toBe(120)
      expect(props.hasPreview).toBe(true)
      expect(props.categorySummary.length).toBeGreaterThanOrEqual(4)
      expect(props.quickPrompts.length).toBe(3)

      // Spot-check real file content download integrity
      const sampleFile = projJson.files.find((f) => f.path === 'src/core/module-042.ts')!
      const dlRes = await fetch(
        `${h.baseUrl}/api/container/v1/projects/${forkData.project.id}/files/${sampleFile.id}/download`,
        { headers: { 'X-Subject': 'usr_heavy_forker' } },
      )
      expect(dlRes.status).toBe(200)
      expect(await dlRes.text()).toBe('export const m42 = 42\n')
    } finally {
      await rm(fixtureDir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('ships real interactive deliverables/preview.html for official seeds 2, 3, and 4 that render immediately in zero-trust HTML sandbox on fork', async () => {
    const h = await createRuntimeHarness({ DELIVERY_RELEASE_MODE: 'manual_release' })
    const runnableSlugs = [
      'interactive-product-launch-hub',
      'data-ops-toolbox',
      'executive-strategy-deck',
    ] as const

    for (const slug of runnableSlugs) {
      const forkRes = await fetch(`${h.baseUrl}/api/container/v1/showcase/${slug}/fork`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': `usr_seed_${slug}` },
        body: JSON.stringify({}),
      })
      expect(forkRes.status, `fork ${slug}`).toBe(201)
      const forkData = ShowcaseForkResponseSchema.parse(await forkRes.json())
      expect(forkData.latestHtmlPreview, `${slug} must have latestHtmlPreview`).toBeTruthy()
      expect(forkData.latestHtmlPreview!.filename).toBe('preview.html')
      expect(forkData.latestHtmlPreview!.area).toBe('deliverables')

      const props = RemixWelcomeComponentPropsSchema.parse(
        (forkData.welcomeEvent?.payload as { props?: unknown } | undefined)?.props,
      )
      expect(props.hasPreview).toBe(true)
      expect(props.previewUrl).toBeNull()
      expect(props.quickPrompts.length).toBeGreaterThanOrEqual(2)
      expect(Buffer.byteLength(JSON.stringify(forkData.welcomeEvent), 'utf8')).toBeLessThan(4096)

      // GET /projects/:id immediately exposes latestHtmlPreview even under manual_release
      const projRes = await fetch(
        `${h.baseUrl}/api/container/v1/projects/${forkData.project.id}?format=v2`,
        { headers: { 'X-Subject': `usr_seed_${slug}` } },
      )
      expect(projRes.status).toBe(200)
      const projJson = (await projRes.json()) as {
        latestHtmlPreview: { fileId: string; filename: string; htmlPreviewUrl: string } | null
      }
      expect(projJson.latestHtmlPreview?.filename).toBe('preview.html')

      // Zero-trust /html-preview endpoint serves real interactive self-contained HTML with strict CSP
      const htmlRes = await fetch(`${h.baseUrl}${projJson.latestHtmlPreview!.htmlPreviewUrl}`, {
        headers: { 'X-Subject': `usr_seed_${slug}` },
      })
      expect(htmlRes.status).toBe(200)
      expect(htmlRes.headers.get('content-security-policy')).toContain("sandbox allow-scripts; default-src 'none'")
      const htmlText = await htmlRes.text()
      expect(htmlText).toContain('<!doctype html>')
      expect(htmlText).toContain('<script>')
      expect(htmlText).not.toMatch(/https?:\/\//i)
      expect(htmlText.length).toBeGreaterThan(4000)
    }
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
