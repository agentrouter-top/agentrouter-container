import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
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

describe('Doc Studio Pilot Ignition Pack (manual_release + Operator Inbox + #57 fixes)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn().catch(() => {})
    }
  })

  it(
    'enforces manual_release working/ hiding, Operator Inbox + 1-click Publish Release, no 429 on manual follow-ups, and 403 for non-operators',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-ignition-manual-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const bridgeToken = 'brg_ignition_test_token'
      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: bridgeToken,
        AUTH_MODE: 'local_account',
        SESSION_SECRET: 'ignition-session-secret',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        DELIVERY_RELEASE_MODE: 'manual_release',
        OPERATOR_SUBJECTS: 'loc_founder',
        AI_ACCESS_GATE_MODE: 'allowlist_or_invite',
        AI_INVITE_CODES: 'PILOT2026:10',
        CONCURRENT_TURN_LOCK_ENABLED: 'true',
      })
      cleanups.push(() => runtime.close())
      const base = runtime.baseUrl

      // 1. Register Founder (in OPERATOR_SUBJECTS) & Pilot Customer (regular user)
      const founderReg = await fetch(`${base}/api/container/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'founder', password: 'Password123!', name: '交付负责人' }),
      })
      expect(founderReg.status).toBe(201)
      const founderCookie = extractCookie(founderReg)

      const founderMe = (await (
        await fetch(`${base}/api/container/v1/me`, { headers: { Cookie: founderCookie } })
      ).json()) as {
        isExplicitOperator: boolean
        deliveryReleaseMode: string
        aiAccess: { allowed: boolean }
      }
      expect(founderMe.isExplicitOperator).toBe(true)
      expect(founderMe.deliveryReleaseMode).toBe('manual_release')
      expect(founderMe.aiAccess.allowed).toBe(true)

      const custReg = await fetch(`${base}/api/container/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'pilot_acme', password: 'Password123!', name: '星辰科技' }),
      })
      expect(custReg.status).toBe(201)
      const custCookie = extractCookie(custReg)

      const custMeBefore = (await (
        await fetch(`${base}/api/container/v1/me`, { headers: { Cookie: custCookie } })
      ).json()) as {
        isExplicitOperator: boolean
        deliveryReleaseMode: string
        aiAccess: { allowed: boolean }
      }
      expect(custMeBefore.isExplicitOperator).toBe(false)
      expect(custMeBefore.deliveryReleaseMode).toBe('manual_release')
      expect(custMeBefore.aiAccess.allowed).toBe(false)

      // 2. Non-operator MUST get 403 on ALL /api/container/v1/operator/* endpoints
      expect(
        (await fetch(`${base}/api/container/v1/operator/projects`, { headers: { Cookie: custCookie } })).status,
      ).toBe(403)

      // Customer redeems invite code
      const redeemRes = await fetch(`${base}/api/auth/redeem-invite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: custCookie },
        body: JSON.stringify({ code: 'PILOT2026' }),
      })
      expect(redeemRes.status).toBe(200)

      // 3. Customer tries to bypass manual_release on create -> forced to server default manual_release!
      const createRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: custCookie },
        body: JSON.stringify({
          title: '智慧医院投标资料包',
          workflowMode: 'direct',
          deliveryReleaseMode: 'auto',
          intakeData: { entry: 'concierge_drop' },
        }),
      })
      expect(createRes.status).toBe(201)
      const { project } = (await createRes.json()) as {
        project: { id: string; deliveryReleaseMode: string }
      }
      expect(project.deliveryReleaseMode).toBe('manual_release')

      // Non-operator blocked from release-mode toggle & publish-release
      expect(
        (
          await fetch(`${base}/api/container/v1/operator/projects/${project.id}/release-mode`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Cookie: custCookie },
            body: JSON.stringify({ deliveryReleaseMode: 'auto' }),
          })
        ).status,
      ).toBe(403)
      expect(
        (
          await fetch(`${base}/api/container/v1/operator/projects/${project.id}/publish-release`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: custCookie },
            body: JSON.stringify({ workingFileIds: ['fil_fake'] }),
          })
        ).status,
      ).toBe(403)

      // 4. Customer uploads input file & sends 3 consecutive follow-up messages -> ZERO 429 CONCURRENT_TURN_ACTIVE!
      const upInput = await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: {
          Cookie: custCookie,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': encodeURIComponent('招标文件.txt'),
          'X-Sandbox-Filename': encodeURIComponent('招标文件.txt'),
          'X-Sandbox-Mime-Type': 'text/plain',
          'X-Sandbox-Area': 'working', // non-operator header must be ignored -> inputs
        },
        body: Buffer.from('RFP content line 1', 'utf8'),
      })
      expect(upInput.status).toBe(201)
      const { file: inputFile } = (await upInput.json()) as { file: { id: string; area: string } }
      expect(inputFile.area).toBe('inputs')

      for (let i = 1; i <= 3; i += 1) {
        const msgRes = await fetch(`${base}/api/container/v1/projects/${project.id}/events`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: custCookie },
          body: JSON.stringify({ body: `补充要求第 ${i} 条` }),
        })
        expect(msgRes.status).toBe(201)
      }

      // 5. Operator uploads internal draft to working/ (and Bridge can also write working/)
      const upWorking = await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: {
          Cookie: founderCookie,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Area': 'working',
          'X-Sandbox-Path': encodeURIComponent('internal-draft-v1.md'),
          'X-Sandbox-Filename': encodeURIComponent('投标方案精修稿.md'),
          'X-Sandbox-Mime-Type': 'text/markdown; charset=utf-8',
        },
        body: Buffer.from('# 智慧医院技术方案\n\n内部把关定稿内容。', 'utf8'),
      })
      expect(upWorking.status).toBe(201)
      const { file: workingFile } = (await upWorking.json()) as {
        file: { id: string; area: string; path: string }
      }
      expect(workingFile.area).toBe('working')

      // 6. Regular customer MUST NOT see or download/export/edit/delete working/ files!
      const custDetail = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}`, {
          headers: { Cookie: custCookie },
        })
      ).json()) as { files: Array<{ id: string; area: string }> }
      expect(custDetail.files.some((f) => f.area === 'working')).toBe(false)
      expect(custDetail.files.map((f) => f.id)).toContain(inputFile.id)

      const custFiles = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
          headers: { Cookie: custCookie },
        })
      ).json()) as { files: Array<{ id: string; area: string }> }
      expect(custFiles.files.some((f) => f.area === 'working')).toBe(false)

      expect(
        (
          await fetch(`${base}/api/container/v1/projects/${project.id}/files/${workingFile.id}/download`, {
            headers: { Cookie: custCookie },
          })
        ).status,
      ).toBe(404)
      expect(
        (
          await fetch(`${base}/api/container/v1/projects/${project.id}/files/${workingFile.id}/export?format=docx`, {
            headers: { Cookie: custCookie },
          })
        ).status,
      ).toBe(404)
      expect(
        (
          await fetch(`${base}/api/container/v1/projects/${project.id}/files/${workingFile.id}`, {
            method: 'DELETE',
            headers: { Cookie: custCookie },
          })
        ).status,
      ).toBe(404)

      // 7. Operator Inbox sees customer's project with accurate counts & can inspect working/ files!
      const inboxRes = await fetch(`${base}/api/container/v1/operator/projects`, {
        headers: { Cookie: founderCookie },
      })
      expect(inboxRes.status).toBe(200)
      const inbox = (await inboxRes.json()) as {
        projects: Array<{
          id: string
          customerDisplayName: string
          inputsCount: number
          workingCount: number
          deliverablesCount: number
          deliveryReleaseMode: string
        }>
      }
      const listed = inbox.projects.find((p) => p.id === project.id)
      expect(listed).toBeDefined()
      expect(listed?.customerDisplayName).toBe('星辰科技')
      expect(listed?.inputsCount).toBe(1)
      expect(listed?.workingCount).toBe(1)
      expect(listed?.deliverablesCount).toBe(0)
      expect(listed?.deliveryReleaseMode).toBe('manual_release')

      const opDetail = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}`, {
          headers: { Cookie: founderCookie },
        })
      ).json()) as { files: Array<{ id: string; area: string }> }
      expect(opDetail.files.some((f) => f.id === workingFile.id && f.area === 'working')).toBe(true)

      // Bridge also sees working/ cleanly
      const bridgeManifest = (await (
        await fetch(`${base}/api/bridge/v1/projects/${project.id}/sandbox`, {
          headers: { Authorization: `Bearer ${bridgeToken}` },
        })
      ).json()) as { files: Array<{ id: string; area: string }> }
      expect(bridgeManifest.files.some((f) => f.id === workingFile.id)).toBe(true)

      // 8. Operator 1-click Publish Release -> promotes working/ draft into customer-visible deliverables/ + timeline!
      const pubRes = await fetch(
        `${base}/api/container/v1/operator/projects/${project.id}/publish-release`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: founderCookie },
          body: JSON.stringify({
            workingFileIds: [workingFile.id],
            message: '专属团队已完成人工把关与定稿，请查收右侧成稿。',
          }),
        },
      )
      expect(pubRes.status).toBe(201)
      const pubJson = (await pubRes.json()) as {
        project: { status: string }
        deliveredFiles: Array<{ id: string; area: string; filename: string }>
        event: { payload: { kind: string; card?: { type: string; summary?: string } } }
        textEvent: { payload: { body: string } } | null
      }
      expect(pubJson.project.status).toBe('delivered')
      expect(pubJson.deliveredFiles).toHaveLength(1)
      expect(pubJson.deliveredFiles[0]?.area).toBe('deliverables')
      expect(pubJson.event.payload.kind).toBe('card')
      expect(pubJson.event.payload.card?.type).toBe('deliverable_bundle')
      expect(pubJson.event.payload.card?.summary).toContain('人工把关与定稿')
      expect(pubJson.textEvent).toBeNull()

      // Customer now sees the deliverable (and can download it!), still NEVER sees working/!
      const custAfterPub = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}`, {
          headers: { Cookie: custCookie },
        })
      ).json()) as {
        files: Array<{ id: string; area: string }>
        events: Array<{ payload: { kind: string; card?: { type: string } } }>
      }
      expect(custAfterPub.files.some((f) => f.area === 'working')).toBe(false)
      expect(custAfterPub.files.some((f) => f.id === pubJson.deliveredFiles[0]!.id && f.area === 'deliverables')).toBe(
        true,
      )
      expect(
        custAfterPub.events.some(
          (e) => e.payload.kind === 'card' && e.payload.card?.type === 'deliverable_bundle',
        ),
      ).toBe(true)

      const dlDelivered = await fetch(
        `${base}/api/container/v1/projects/${project.id}/files/${pubJson.deliveredFiles[0]!.id}/download`,
        { headers: { Cookie: custCookie } },
      )
      expect(dlDelivered.status).toBe(200)
      expect(await dlDelivered.text()).toContain('内部把关定稿内容')

      // 9. Operator toggles project release-mode manual_release -> auto -> manual_release
      const toggleAuto = await fetch(
        `${base}/api/container/v1/operator/projects/${project.id}/release-mode`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: founderCookie },
          body: JSON.stringify({ deliveryReleaseMode: 'auto' }),
        },
      )
      expect(toggleAuto.status).toBe(200)
      expect(((await toggleAuto.json()) as { project: { deliveryReleaseMode: string } }).project.deliveryReleaseMode).toBe(
        'auto',
      )
    },
  )

  it(
    'supports single-file delete, shared-space import, project rename, and active-only updated_at DESC listing',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-ignition-57-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_57_test',
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'bid-delivery-v1',
      })
      cleanups.push(() => runtime.close())
      const base = runtime.baseUrl
      const hdrA = { 'X-Subject': 'cust_a' }
      const hdrB = { 'X-Subject': 'cust_b' }

      // Create 2 projects -> rename older one -> verify updated_at DESC puts renamed older project first!
      const p1 = (
        (await (
          await fetch(`${base}/api/container/v1/projects`, {
            method: 'POST',
            headers: { ...hdrA, 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: '旧项目一' }),
          })
        ).json()) as { project: { id: string } }
      ).project
      await new Promise((r) => setTimeout(r, 30))
      const p2 = (
        (await (
          await fetch(`${base}/api/container/v1/projects`, {
            method: 'POST',
            headers: { ...hdrA, 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: '新项目二' }),
          })
        ).json()) as { project: { id: string } }
      ).project
      await new Promise((r) => setTimeout(r, 30))

      // Rename p1
      const renameRes = await fetch(`${base}/api/container/v1/projects/${p1.id}`, {
        method: 'PATCH',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '已重命名项目一' }),
      })
      expect(renameRes.status).toBe(200)
      expect(((await renameRes.json()) as { project: { title: string } }).project.title).toBe(
        '已重命名项目一',
      )
      // Cross-subject rename blocked 403
      expect(
        (
          await fetch(`${base}/api/container/v1/projects/${p1.id}`, {
            method: 'PATCH',
            headers: { ...hdrB, 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: 'Hijack' }),
          })
        ).status,
      ).toBe(403)

      const listBeforePurge = (await (
        await fetch(`${base}/api/container/v1/projects`, { headers: hdrA })
      ).json()) as { projects: Array<{ id: string; title: string }> }
      expect(listBeforePurge.projects[0]?.id).toBe(p1.id)
      expect(listBeforePurge.projects[0]?.title).toBe('已重命名项目一')

      // Purge p2 -> excluded from listProjectsBySubject!
      expect(
        (await fetch(`${base}/api/container/v1/projects/${p2.id}/purge`, { method: 'DELETE', headers: hdrA }))
          .status,
      ).toBe(200)
      const listAfterPurge = (await (
        await fetch(`${base}/api/container/v1/projects`, { headers: hdrA })
      ).json()) as { projects: Array<{ id: string }> }
      expect(listAfterPurge.projects.map((p) => p.id)).toEqual([p1.id])

      // Single-file delete on inputs/ file
      const upBad = await fetch(`${base}/api/container/v1/projects/${p1.id}/files`, {
        method: 'POST',
        headers: {
          ...hdrA,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': encodeURIComponent('误传流水.csv'),
          'X-Sandbox-Filename': encodeURIComponent('误传流水.csv'),
          'X-Sandbox-Mime-Type': 'text/csv',
        },
        body: Buffer.from('date,amount\n2026-12-01,100\n', 'utf8'),
      })
      expect(upBad.status).toBe(201)
      const { file: badFile } = (await upBad.json()) as { file: { id: string } }

      // Cross-subject delete blocked 403
      expect(
        (
          await fetch(`${base}/api/container/v1/projects/${p1.id}/files/${badFile.id}`, {
            method: 'DELETE',
            headers: hdrB,
          })
        ).status,
      ).toBe(403)

      // Owner deletes mistaken file -> 200 and no longer listed or downloadable
      const delRes = await fetch(`${base}/api/container/v1/projects/${p1.id}/files/${badFile.id}`, {
        method: 'DELETE',
        headers: hdrA,
      })
      expect(delRes.status).toBe(200)
      const filesAfterDel = (await (
        await fetch(`${base}/api/container/v1/projects/${p1.id}/files`, { headers: hdrA })
      ).json()) as { files: Array<{ id: string }> }
      expect(filesAfterDel.files.map((f) => f.id)).not.toContain(badFile.id)

      // Shared space upload + import into project (with deduplication & cross-tenant isolation)
      const upSharedA = await fetch(`${base}/api/container/v1/spaces/shared/files`, {
        method: 'POST',
        headers: {
          ...hdrA,
          'Content-Type': 'application/octet-stream',
          'X-Space-Path': encodeURIComponent('企业资质清单.md'),
          'X-Space-Filename': encodeURIComponent('企业资质清单.md'),
          'X-Space-Mime-Type': 'text/markdown',
        },
        body: Buffer.from('# ISO 9001 & 等保三级资质', 'utf8'),
      })
      expect(upSharedA.status).toBe(201)
      const { file: sharedFileA } = (await upSharedA.json()) as { file: { id: string } }

      const upSharedB = await fetch(`${base}/api/container/v1/spaces/shared/files`, {
        method: 'POST',
        headers: {
          ...hdrB,
          'Content-Type': 'application/octet-stream',
          'X-Space-Path': encodeURIComponent('secret-b.md'),
          'X-Space-Filename': encodeURIComponent('secret-b.md'),
          'X-Space-Mime-Type': 'text/markdown',
        },
        body: Buffer.from('Private B', 'utf8'),
      })
      const { file: sharedFileB } = (await upSharedB.json()) as { file: { id: string } }

      // Cust A cannot import Cust B's private shared file
      expect(
        (
          await fetch(`${base}/api/container/v1/projects/${p1.id}/files/import-shared`, {
            method: 'POST',
            headers: { ...hdrA, 'Content-Type': 'application/json' },
            body: JSON.stringify({ spaceFileId: sharedFileB.id }),
          })
        ).status,
      ).toBe(404)

      // Cust A imports own shared file -> 201, second import deduplicates -> 200
      const imp1 = await fetch(`${base}/api/container/v1/projects/${p1.id}/files/import-shared`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ spaceFileId: sharedFileA.id }),
      })
      expect(imp1.status).toBe(201)
      const imp1Json = (await imp1.json()) as {
        file: { id: string; area: string; filename: string }
        deduplicated: boolean
      }
      expect(imp1Json.deduplicated).toBe(false)
      expect(imp1Json.file.area).toBe('inputs')
      expect(imp1Json.file.filename).toBe('企业资质清单.md')

      const imp2 = await fetch(`${base}/api/container/v1/projects/${p1.id}/files/import-shared`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ spaceFileId: sharedFileA.id }),
      })
      expect(imp2.status).toBe(200)
      expect(((await imp2.json()) as { deduplicated: boolean }).deduplicated).toBe(true)
    },
  )

  it(
    'seals manual_release working/ leaks across project_events, project_annotations, annotation target probes, and live SSE',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-ignition-seal-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const bridgeToken = 'brg_seal_manual_token'
      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: bridgeToken,
        AUTH_MODE: 'local_account',
        SESSION_SECRET: 'seal-session-secret',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        DELIVERY_RELEASE_MODE: 'manual_release',
        OPERATOR_SUBJECTS: 'loc_seal_founder',
        SSE_POLL_INTERVAL_MS: '50',
      })
      cleanups.push(() => runtime.close())
      const base = runtime.baseUrl

      // Register founder + customer
      const regFounder = await fetch(`${base}/api/container/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'seal_founder', password: 'Password123!', name: '把关人' }),
      })
      expect(regFounder.status).toBe(201)
      const founderCookie = extractCookie(regFounder)

      const regCust = await fetch(`${base}/api/container/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'seal_customer', password: 'Password123!', name: '客户' }),
      })
      expect(regCust.status).toBe(201)
      const custCookie = extractCookie(regCust)

      // Customer creates manual_release project + opens SSE stream
      const createRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: custCookie },
        body: JSON.stringify({ title: '绝密投标项目', workflowMode: 'direct' }),
      })
      expect(createRes.status).toBe(201)
      const { project } = (await createRes.json()) as { project: { id: string } }

      const sseAbort = new AbortController()
      cleanups.push(async () => sseAbort.abort())
      const sseChunks: string[] = []
      const sseRes = await fetch(`${base}/api/container/v1/projects/${project.id}/events/stream?afterSeq=0`, {
        headers: { Cookie: custCookie },
        signal: sseAbort.signal,
      })
      expect(sseRes.status).toBe(200)
      const sseReader = sseRes.body!.getReader()
      const sseDecoder = new TextDecoder()
      const pumpSse = (async () => {
        try {
          while (true) {
            const { value, done } = await sseReader.read()
            if (done) break
            if (value) sseChunks.push(sseDecoder.decode(value, { stream: true }))
          }
        } catch {
          // aborted on cleanup
        }
      })()

      // 1. Bridge writes a working/ draft with secret filename & summary (emits file_updated)
      const bridgeWrite = await fetch(`${base}/api/bridge/v1/projects/${project.id}/space/files`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${bridgeToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          area: 'working',
          path: 'SECRET_INTERNAL_COST_SHEET.md',
          content: '# 内部底价表\n\nSECRET_MARGIN_42_PERCENT',
          summary: 'SECRET_INTERNAL_SUMMARY',
        }),
      })
      expect([200, 201]).toContain(bridgeWrite.status)
      const { file: workingFile } = (await bridgeWrite.json()) as { file: { id: string } }

      // 2. Bridge emits internal pre-release trace event + studio_status
      await fetch(`${base}/api/bridge/v1/projects/${project.id}/events`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bridgeToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          payload: {
            kind: 'team_activity',
            agentRole: 'bid_analyst',
            agentLabel: '标书分析',
            phase: 'working',
            summary: 'SECRET_TEAM_TRACE_INTERNAL',
          },
        }),
      })
      await fetch(`${base}/api/bridge/v1/projects/${project.id}/studio-status`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bridgeToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          state: 'running',
          currentTaskType: 'draft',
          currentTaskSummary: 'SECRET_STUDIO_STATUS_SUMMARY',
          updatedAt: new Date().toISOString(),
        }),
      })

      // 3. Operator adds an internal annotation on the hidden working/ file
      const opAnnRes = await fetch(`${base}/api/container/v1/projects/${project.id}/annotations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: founderCookie },
        body: JSON.stringify({
          presetId: 'rewrite',
          comment: 'SECRET_OPERATOR_NOTE',
          anchor: {
            targetKind: 'file',
            targetId: workingFile.id,
            locator: { kind: 'text_quote', exact: 'SECRET_MARGIN_42_PERCENT' },
          },
        }),
      })
      expect(opAnnRes.status).toBe(201)
      const { annotation: opAnn } = (await opAnnRes.json()) as { annotation: { id: string } }

      // 4. Customer probing POST /annotations or PATCH /annotations/:id targeting working/ MUST get 404!
      const custProbeCreate = await fetch(`${base}/api/container/v1/projects/${project.id}/annotations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: custCookie },
        body: JSON.stringify({
          presetId: 'rewrite',
          comment: 'probe',
          anchor: {
            targetKind: 'file',
            targetId: workingFile.id,
            locator: { kind: 'text_quote', exact: 'probe' },
          },
        }),
      })
      expect(custProbeCreate.status).toBe(404)

      const custProbePatch = await fetch(
        `${base}/api/container/v1/projects/${project.id}/annotations/${opAnn.id}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: custCookie },
          body: JSON.stringify({ status: 'dismissed' }),
        },
      )
      expect(custProbePatch.status).toBe(404)

      // 5. Customer posts a normal message -> SSE should stream THIS customer message and ZERO secret working/ frames!
      const custMsgRes = await fetch(`${base}/api/container/v1/projects/${project.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: custCookie },
        body: JSON.stringify({ body: 'CUSTOMER_VISIBLE_PING_OK' }),
      })
      expect(custMsgRes.status).toBe(201)

      // Wait briefly for SSE to deliver the customer message
      for (let i = 0; i < 30; i += 1) {
        if (sseChunks.join('').includes('CUSTOMER_VISIBLE_PING_OK')) break
        await new Promise((r) => setTimeout(r, 40))
      }
      sseAbort.abort()
      await pumpSse

      const sseText = sseChunks.join('')
      expect(sseText).toContain('CUSTOMER_VISIBLE_PING_OK')
      expect(sseText).not.toContain('SECRET_INTERNAL_COST_SHEET')
      expect(sseText).not.toContain('SECRET_INTERNAL_SUMMARY')
      expect(sseText).not.toContain('SECRET_MARGIN_42_PERCENT')
      expect(sseText).not.toContain('SECRET_OPERATOR_NOTE')
      expect(sseText).not.toContain('SECRET_TEAM_TRACE_INTERNAL')
      expect(sseText).not.toContain('SECRET_STUDIO_STATUS_SUMMARY')
      expect(sseText).not.toContain('event: studio_status')
      expect(sseText).not.toContain('event: annotation_event')

      // 6. Customer REST endpoints (/projects/:id, /events, /annotations) contain ZERO leaked working/ traces!
      const [custDetailTxt, custEventsTxt, custAnnsTxt] = await Promise.all([
        fetch(`${base}/api/container/v1/projects/${project.id}`, { headers: { Cookie: custCookie } }).then((r) =>
          r.text(),
        ),
        fetch(`${base}/api/container/v1/projects/${project.id}/events`, { headers: { Cookie: custCookie } }).then((r) =>
          r.text(),
        ),
        fetch(`${base}/api/container/v1/projects/${project.id}/annotations`, { headers: { Cookie: custCookie } }).then(
          (r) => r.text(),
        ),
      ])
      for (const blob of [custDetailTxt, custEventsTxt, custAnnsTxt]) {
        expect(blob).not.toContain('SECRET_INTERNAL_COST_SHEET')
        expect(blob).not.toContain('SECRET_INTERNAL_SUMMARY')
        expect(blob).not.toContain('SECRET_MARGIN_42_PERCENT')
        expect(blob).not.toContain('SECRET_OPERATOR_NOTE')
        expect(blob).not.toContain('SECRET_TEAM_TRACE_INTERNAL')
      }

      // 7. Operator STILL sees all internal working/ files, events & annotations cleanly!
      const opDetailTxt = await fetch(`${base}/api/container/v1/projects/${project.id}`, {
        headers: { Cookie: founderCookie },
      }).then((r) => r.text())
      expect(opDetailTxt).toContain('SECRET_INTERNAL_COST_SHEET')
      expect(opDetailTxt).toContain('SECRET_OPERATOR_NOTE')
    },
  )

  it(
    'allows 0-credit invited guest customers to upload files and post follow-up messages under BILLING_MODE=payg when DELIVERY_RELEASE_MODE=manual_release',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-ignition-payg-manual-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_payg_manual',
        AUTH_MODE: 'local_account',
        SESSION_SECRET: 'payg-manual-secret',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        DELIVERY_RELEASE_MODE: 'manual_release',
        OPERATOR_SUBJECTS: 'loc_founder',
        BILLING_MODE: 'payg',
        STARTER_GRANT_CREDITS: '2000',
        USAGE_QUOTA_ENABLED: 'true',
        USAGE_QUOTA_INCLUDED_TOKENS: '0',
        USAGE_QUOTA_MIN_CREDITS_TO_CONTINUE: '100',
        USAGE_QUOTA_OVERAGE_MODE: 'metered_overage',
        AI_ACCESS_GATE_MODE: 'allowlist_or_invite',
        AI_INVITE_CODES: 'PILOTPAYG:5',
      })
      cleanups.push(() => runtime.close())
      const base = runtime.baseUrl

      // Mint fresh guest session (0 balance) + redeem invite code
      const guestRes = await fetch(`${base}/api/container/v1/auth/guest`, { method: 'POST' })
      expect(guestRes.status).toBe(201)
      const guestCookie = extractCookie(guestRes)

      const redeemRes = await fetch(`${base}/api/container/v1/auth/redeem-invite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: guestCookie },
        body: JSON.stringify({ code: 'PILOTPAYG' }),
      })
      expect(redeemRes.status).toBe(200)

      // Create manual_release project, upload file, and post multiple follow-up messages with 0 balance!
      const createRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: guestCookie },
        body: JSON.stringify({
          title: 'PAYG 零余额试点投料',
          workflowMode: 'direct',
          intakeData: { entry: 'concierge_drop' },
        }),
      })
      expect(createRes.status).toBe(201)
      const { project } = (await createRes.json()) as { project: { id: string; deliveryReleaseMode: string } }
      expect(project.deliveryReleaseMode).toBe('manual_release')

      const upRes = await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: {
          Cookie: guestCookie,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': encodeURIComponent('招标需求.txt'),
          'X-Sandbox-Filename': encodeURIComponent('招标需求.txt'),
          'X-Sandbox-Mime-Type': 'text/plain',
        },
        body: Buffer.from('试点投料内容', 'utf8'),
      })
      expect(upRes.status).toBe(201)

      const msgRes = await fetch(`${base}/api/container/v1/projects/${project.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: guestCookie },
        body: JSON.stringify({ body: '请专属团队帮我整理并打磨成稿。' }),
      })
      expect(msgRes.status).toBe(201)
    },
  )

  it(
    'exposes maxUploadBytes & maxProjectStorageBytes on /me + /definition and enforces project storage quota via streaming upload without losing prior files',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-ignition-quota-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_quota_test',
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        MAX_UPLOAD_BYTES: '209715200', // 200 MB
        MAX_PROJECT_STORAGE_BYTES: '1024', // tight 1 KB quota for fast test
      })
      cleanups.push(() => runtime.close())
      const base = runtime.baseUrl
      const hdr = { 'X-Subject': 'cust_quota' }

      const me = (await (await fetch(`${base}/api/container/v1/me`, { headers: hdr })).json()) as {
        maxUploadBytes: number
        maxProjectStorageBytes: number
      }
      expect(me.maxUploadBytes).toBe(209_715_200)
      expect(me.maxProjectStorageBytes).toBe(1024)

      const def = (await (await fetch(`${base}/api/container/v1/definition`)).json()) as {
        limits: { maxUploadBytes: number; maxProjectStorageBytes: number }
      }
      expect(def.limits.maxUploadBytes).toBe(209_715_200)
      expect(def.limits.maxProjectStorageBytes).toBe(1024)

      const { project } = (await (
        await fetch(`${base}/api/container/v1/projects`, {
          method: 'POST',
          headers: { ...hdr, 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: '20GB 额度测试项目', workflowMode: 'direct' }),
        })
      ).json()) as { project: { id: string } }

      // Upload 700 B -> succeeds
      const up1 = await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: {
          ...hdr,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': encodeURIComponent('part1.bin'),
          'X-Sandbox-Filename': encodeURIComponent('part1.bin'),
        },
        body: Buffer.alloc(700, 0x61),
      })
      expect(up1.status).toBe(201)
      const { file: file1 } = (await up1.json()) as { file: { id: string; bytes: number } }
      expect(file1.bytes).toBe(700)

      // Upload 500 B -> exceeds 1024 B quota -> 413 project_storage_quota_exceeded with friendly Chinese error!
      const up2 = await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: {
          ...hdr,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': encodeURIComponent('part2.bin'),
          'X-Sandbox-Filename': encodeURIComponent('part2.bin'),
        },
        body: Buffer.alloc(500, 0x62),
      })
      expect(up2.status).toBe(413)
      const up2Err = (await up2.json()) as { error: { code: string; message: string } }
      expect(up2Err.error.code).toBe('project_storage_quota_exceeded')
      expect(up2Err.error.message).toContain('项目存储空间已达到上限')

      // Prior file is still intact; deleting it reclaims quota so new upload succeeds!
      const listBefore = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}/files`, { headers: hdr })
      ).json()) as { files: Array<{ id: string }> }
      expect(listBefore.files.map((f) => f.id)).toEqual([file1.id])

      expect(
        (await fetch(`${base}/api/container/v1/projects/${project.id}/files/${file1.id}`, {
          method: 'DELETE',
          headers: hdr,
        })).status,
      ).toBe(200)

      const up3 = await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: {
          ...hdr,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': encodeURIComponent('part2.bin'),
          'X-Sandbox-Filename': encodeURIComponent('part2.bin'),
        },
        body: Buffer.alloc(500, 0x62),
      })
      expect(up3.status).toBe(201)

      // Shared-space import also enforces MAX_PROJECT_STORAGE_BYTES (500 + 600 > 1024 -> 413)
      const upShared = await fetch(`${base}/api/container/v1/spaces/shared/files`, {
        method: 'POST',
        headers: {
          ...hdr,
          'Content-Type': 'application/octet-stream',
          'X-Space-Path': encodeURIComponent('shared-big.txt'),
          'X-Space-Filename': encodeURIComponent('shared-big.txt'),
          'X-Space-Mime-Type': 'text/plain',
        },
        body: Buffer.alloc(600, 0x63),
      })
      expect(upShared.status).toBe(201)
      const { file: sharedBig } = (await upShared.json()) as { file: { id: string } }
      const impOver = await fetch(`${base}/api/container/v1/projects/${project.id}/files/import-shared`, {
        method: 'POST',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({ spaceFileId: sharedBig.id }),
      })
      expect(impOver.status).toBe(413)
      const impOverErr = (await impOver.json()) as { error: { code: string } }
      expect(impOverErr.error.code).toBe('project_storage_quota_exceeded')

      // POST /events accepts >100 stagedFileIds (up to 10,000) without ZodError
      const manyStagedIds = Array.from({ length: 150 }, (_, i) => `fil_bulk_${i + 1}`)
      const msgBulkRes = await fetch(`${base}/api/container/v1/projects/${project.id}/events`, {
        method: 'POST',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          body: '请处理我刚拖入的 150 份资料',
          stagedFileIds: manyStagedIds,
        }),
      })
      expect(msgBulkRes.status).toBe(201)
    },
  )

  it(
    'supports same-project instant-check (already_exists resume skip, instant_deduped independent blob copy + quota enforcement) with strict zero cross-project/tenant/working oracle',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-instant-check-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_instant_test',
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        DELIVERY_RELEASE_MODE: 'manual_release',
        OPERATOR_SUBJECTS: 'op_founder',
        MAX_PROJECT_STORAGE_BYTES: '1500', // tight quota: fits two 600B copies (1200B), blocks third (1800B > 1500B)
      })
      cleanups.push(() => runtime.close())
      const base = runtime.baseUrl
      const hdrA = { 'X-Subject': 'cust_alpha' }
      const hdrB = { 'X-Subject': 'cust_beta' }
      const hdrOp = { 'X-Subject': 'op_founder' }

      // Create Project A1 & Project A2 (same customer), Project B1 (other customer), and a locked consult project
      const createProj = async (headers: Record<string, string>, title: string, workflowMode = 'direct') =>
        (
          (await (
            await fetch(`${base}/api/container/v1/projects`, {
              method: 'POST',
              headers: { ...headers, 'Content-Type': 'application/json' },
              body: JSON.stringify({ title, workflowMode }),
            })
          ).json()) as { project: { id: string } }
        ).project

      const projA1 = await createProj(hdrA, '项目A1')
      const projA2 = await createProj(hdrA, '项目A2')
      const projB1 = await createProj(hdrB, '项目B1')
      const projLocked = await createProj(hdrA, '未解锁咨询项目', 'consult')

      const payload = Buffer.alloc(600, 0x41) // 600 bytes of 'A'
      const payloadSha = createHash('sha256').update(payload).digest('hex')

      // Upload Copy A into Project A1 inputs/
      const upA = await fetch(`${base}/api/container/v1/projects/${projA1.id}/files`, {
        method: 'POST',
        headers: {
          ...hdrA,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': encodeURIComponent('pkg/folder1/deerflow.zip'),
          'X-Sandbox-Filename': encodeURIComponent('folder1__deerflow.zip'),
          'X-Sandbox-Mime-Type': 'application/zip',
          'X-Sandbox-Sha256': payloadSha,
        },
        body: payload,
      })
      expect(upA.status).toBe(201)
      const { file: fileA } = (await upA.json()) as { file: { id: string; sha256: string; bytes: number } }
      expect(fileA.sha256).toBe(payloadSha)

      // Operator uploads an internal working/ file to Project A1 -> MUST NEVER be discoverable via instant-check!
      const secretPayload = Buffer.from('SECRET_WORKING_CONTENT_ONLY', 'utf8')
      const secretSha = createHash('sha256').update(secretPayload).digest('hex')
      const upWork = await fetch(`${base}/api/container/v1/projects/${projA1.id}/files`, {
        method: 'POST',
        headers: {
          ...hdrOp,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Area': 'working',
          'X-Sandbox-Path': encodeURIComponent('internal-draft.txt'),
          'X-Sandbox-Filename': encodeURIComponent('internal-draft.txt'),
          'X-Sandbox-Mime-Type': 'text/plain',
        },
        body: secretPayload,
      })
      expect(upWork.status).toBe(201)

      // 1. Case A (already_exists) + Case B (instant_deduped) + Case C (upload_required) + quota_exceeded + working/ isolation
      const checkA1 = await fetch(`${base}/api/container/v1/projects/${projA1.id}/files/instant-check`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [
            // Exact resume skip (same path + bytes)
            {
              clientKey: 'resume_exact',
              filename: 'folder1__deerflow.zip',
              relativePath: 'pkg/folder1/deerflow.zip',
              bytes: 600,
            },
            // Same filename/path but modified bytes -> upload_required
            {
              clientKey: 'modified_bytes',
              filename: 'folder1__deerflow.zip',
              relativePath: 'pkg/folder1/deerflow.zip',
              bytes: 601,
            },
            // Different subfolder + matching sha256 & bytes -> instant_deduped (600 + 600 = 1200 <= 1500)
            {
              clientKey: 'dedup_copy_b',
              filename: 'folder2__deerflow.zip',
              relativePath: 'pkg/folder2/deerflow.zip',
              bytes: 600,
              sha256: payloadSha,
              mimeType: 'application/zip',
            },
            // Third copy pushes over 1500 B quota (1200 + 600 = 1800 > 1500) -> quota_exceeded!
            {
              clientKey: 'dedup_copy_c_over_quota',
              filename: 'folder3__deerflow.zip',
              relativePath: 'pkg/folder3/deerflow.zip',
              bytes: 600,
              sha256: payloadSha,
            },
            // Probing hidden working/ file hash MUST return upload_required (never leaks working/)
            {
              clientKey: 'probe_working',
              filename: 'probe.txt',
              relativePath: 'probe.txt',
              bytes: secretPayload.byteLength,
              sha256: secretSha,
            },
          ],
        }),
      })
      expect(checkA1.status).toBe(200)
      const checkA1Json = (await checkA1.json()) as {
        results: Array<{
          clientKey: string
          status: string
          file?: { id: string; filename: string; path: string; sha256: string; bytes: number }
          error?: string
        }>
      }
      const byKey = new Map(checkA1Json.results.map((r) => [r.clientKey, r]))
      expect(byKey.get('resume_exact')?.status).toBe('already_exists')
      expect(byKey.get('resume_exact')?.file?.id).toBe(fileA.id)
      expect(byKey.get('modified_bytes')?.status).toBe('upload_required')
      expect(byKey.get('dedup_copy_b')?.status).toBe('instant_deduped')
      expect(byKey.get('dedup_copy_b')?.file?.id).toBeTruthy()
      expect(byKey.get('dedup_copy_b')?.file?.id).not.toBe(fileA.id)
      expect(byKey.get('dedup_copy_b')?.file?.path).toBe('pkg/folder2/deerflow.zip')
      expect(byKey.get('dedup_copy_c_over_quota')?.status).toBe('quota_exceeded')
      expect(byKey.get('dedup_copy_c_over_quota')?.error).toContain('项目存储空间已达到上限')
      expect(byKey.get('probe_working')?.status).toBe('upload_required')

      const fileBId = byKey.get('dedup_copy_b')!.file!.id

      // 2. Dedicated blob isolation: deleting Copy A MUST keep Copy B 100% downloadable & SHA-256 verified!
      const delA = await fetch(`${base}/api/container/v1/projects/${projA1.id}/files/${fileA.id}`, {
        method: 'DELETE',
        headers: hdrA,
      })
      expect(delA.status).toBe(200)

      const dlB = await fetch(`${base}/api/container/v1/projects/${projA1.id}/files/${fileBId}/download`, {
        headers: hdrA,
      })
      expect(dlB.status).toBe(200)
      const dlBBytes = Buffer.from(await dlB.arrayBuffer())
      expect(dlBBytes.equals(payload)).toBe(true)

      // 3. Strict cross-project & cross-tenant isolation (ZERO SHA-256 existence oracle!)
      const checkA2 = await fetch(`${base}/api/container/v1/projects/${projA2.id}/files/instant-check`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [
            {
              clientKey: 'same_user_other_proj',
              filename: 'folder2__deerflow.zip',
              relativePath: 'pkg/folder2/deerflow.zip',
              bytes: 600,
              sha256: payloadSha,
            },
          ],
        }),
      })
      expect(checkA2.status).toBe(200)
      const checkA2Json = (await checkA2.json()) as { results: Array<{ status: string }> }
      expect(checkA2Json.results[0]?.status).toBe('upload_required')

      const checkB1 = await fetch(`${base}/api/container/v1/projects/${projB1.id}/files/instant-check`, {
        method: 'POST',
        headers: { ...hdrB, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [
            {
              clientKey: 'other_tenant_proj',
              filename: 'steal.zip',
              relativePath: 'steal.zip',
              bytes: 600,
              sha256: payloadSha,
            },
          ],
        }),
      })
      expect(checkB1.status).toBe(200)
      const checkB1Json = (await checkB1.json()) as { results: Array<{ status: string }> }
      expect(checkB1Json.results[0]?.status).toBe('upload_required')

      // Unauthorized cross-tenant call against Project A1 -> 403 forbidden
      const crossAccess = await fetch(`${base}/api/container/v1/projects/${projA1.id}/files/instant-check`, {
        method: 'POST',
        headers: { ...hdrB, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [{ clientKey: 'x', filename: 'a.zip', bytes: 600, sha256: payloadSha }],
        }),
      })
      expect(crossAccess.status).toBe(403)

      // 4. Guards: locked consult project -> 403 upload_locked; purged project -> 409 project_purged; >500 items -> 400
      const lockedRes = await fetch(`${base}/api/container/v1/projects/${projLocked.id}/files/instant-check`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [{ clientKey: 'k', filename: 'a.pdf', bytes: 10 }],
        }),
      })
      expect(lockedRes.status).toBe(403)
      expect(((await lockedRes.json()) as { error: { code: string } }).error.code).toBe('upload_locked')

      const tooManyItems = Array.from({ length: 501 }, (_, i) => ({
        clientKey: `k_${i}`,
        filename: `f_${i}.txt`,
        bytes: 10,
      }))
      const overLimitRes = await fetch(`${base}/api/container/v1/projects/${projA1.id}/files/instant-check`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: tooManyItems }),
      })
      expect(overLimitRes.status).toBe(400)

      expect(
        (await fetch(`${base}/api/container/v1/projects/${projA2.id}/purge`, {
          method: 'DELETE',
          headers: hdrA,
        })).status,
      ).toBe(200)
      const purgedCheck = await fetch(`${base}/api/container/v1/projects/${projA2.id}/files/instant-check`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [{ clientKey: 'p', filename: 'a.pdf', bytes: 10 }],
        }),
      })
      expect(purgedCheck.status).toBe(409)
      expect(((await purgedCheck.json()) as { error: { code: string } }).error.code).toBe('project_purged')
    },
  )
})
