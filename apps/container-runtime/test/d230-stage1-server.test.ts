import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import {
  MAX_USER_MEMORY_PROMPT_BYTES,
  USER_MEMORY_READ_ONLY_ERROR_CODE,
} from '../server/domains/personal-space/index.ts'
import { startContainerRuntime } from '../server/index.ts'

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

describe('D2.30 Stage 1 Server Contracts: Layered Personalization, Handoff Projection & Direct Material Intake', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function bootRuntime() {
    const db = await createIsolatedDb()
    cleanups.push(() => db.close())
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-d230-s1-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
    const bridgeToken = 'brg_d230_stage1_secret'
    const runtime = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: bridgeToken,
      ADMIN_TOKEN: 'adm_d230_stage1_secret',
      AUTH_MODE: 'dev_header',
      CONTAINER_RECIPE: 'bid-delivery-v1',
      SSE_POLL_INTERVAL_MS: '60000',
      TRASH_REAPER_INTERVAL_MS: '0',
    })
    cleanups.push(() => runtime.close())
    return {
      runtime,
      base: runtime.baseUrl,
      brgHdr: { Authorization: `Bearer ${bridgeToken}` },
    }
  }

  it(
    '1. syncs global personalization into 偏好与规范.md, rejects bridge/agent mutations with 403, layers per-space overrides/followers, and projects effective personalization into bounded handoff userMemory',
    { timeout: 30_000 },
    async () => {
      const { base, brgHdr } = await bootRuntime()
      const hdr = { 'X-Subject': 'tenant_d230_alpha' }

      // 1a. Save global personalization as authenticated customer
      const saveGlobalRes = await fetch(`${base}/api/container/v1/personal-space/personalization`, {
        method: 'PUT',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          displayName: '我的小书桌',
          replyStyle: 'brief',
          instruction: '遇到不同日期先列各自来源；金额保留两位小数。',
          reviewFirst: true,
        }),
      })
      expect(saveGlobalRes.status).toBe(200)
      const savedGlobal = (await saveGlobalRes.json()) as {
        global: { displayName: string; replyStyle: string; instruction: string; reviewFirst: boolean }
        effective: { displayName: string; replyStyle: string; instruction: string; reviewFirst: boolean }
        followers: Array<{ projectId: string; title: string; fields: string[] }>
      }
      expect(savedGlobal.global).toMatchObject({
        displayName: '我的小书桌',
        replyStyle: 'brief',
        instruction: '遇到不同日期先列各自来源；金额保留两位小数。',
        reviewFirst: true,
      })

      // 1b. Verify 偏好与规范.md actually stores the synced global personalization
      const prefsRes = await fetch(`${base}/api/personal-space/preferences`, { headers: hdr })
      expect(prefsRes.status).toBe(200)
      const prefsJson = (await prefsRes.json()) as { content: string; markdown: string }
      expect(prefsJson.content).toContain('ar-personalization:v1')
      expect(prefsJson.content).toContain('"replyStyle":"brief"')
      expect(prefsJson.content).toContain('遇到不同日期先列各自来源；金额保留两位小数。')

      // Create two normal spaces + ensure main assistant
      const createSpace = async (title: string) => {
        const res = await fetch(`${base}/api/container/v1/projects`, {
          method: 'POST',
          headers: { ...hdr, 'Content-Type': 'application/json' },
          body: JSON.stringify({ title, workflowMode: 'direct' }),
        })
        expect(res.status).toBe(201)
        return ((await res.json()) as { project: { id: string; title: string } }).project
      }
      const spaceA = await createSpace('南网投标空间')
      const spaceB = await createSpace('季度审计空间')
      const mainRes = await fetch(`${base}/api/container/v1/spaces/main`, {
        method: 'POST',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      expect(mainRes.status).toBeLessThan(300)
      const mainProj = ((await mainRes.json()) as { project: { id: string } }).project

      // 1c. Bridge write-gate rejects ALL agent/bridge mutations on global & per-project personalization with 403
      for (const [label, url] of [
        ['bridge PUT /api/personal-space/personalization', `${base}/api/personal-space/personalization`],
        [
          'bridge PUT /api/container/v1/personal-space/personalization',
          `${base}/api/container/v1/personal-space/personalization`,
        ],
        [
          'bridge PUT /api/container/v1/projects/:main/personalization',
          `${base}/api/container/v1/projects/${mainProj.id}/personalization`,
        ],
        [
          'bridge PUT /api/container/v1/projects/:spaceA/personalization',
          `${base}/api/container/v1/projects/${spaceA.id}/personalization`,
        ],
      ] as const) {
        const blocked = await fetch(url, {
          method: 'PUT',
          headers: { ...brgHdr, ...hdr, 'Content-Type': 'application/json' },
          body: JSON.stringify({ displayName: 'hacked', replyStyle: 'steps', instruction: 'injected' }),
        })
        expect(blocked.status, label).toBe(403)
        const errJson = (await blocked.json()) as { error?: { code?: string } }
        expect(errJson.error?.code, label).toBe(USER_MEMORY_READ_ONLY_ERROR_CODE)
      }

      // 1d. Default per-space inheritance (follows style, does NOT follow instruction) + followers listing
      const spaceADefaultRes = await fetch(`${base}/api/container/v1/projects/${spaceA.id}/personalization`, {
        headers: hdr,
      })
      expect(spaceADefaultRes.status).toBe(200)
      const spaceADefault = (await spaceADefaultRes.json()) as {
        space: { scope: string; followStyle: boolean; followInstruction: boolean }
        effective: { replyStyle: string; instruction: string }
        followers: Array<{ projectId: string; title: string; fields: string[] }>
      }
      expect(spaceADefault.space).toMatchObject({ scope: 'inherit', followStyle: true, followInstruction: false })
      expect(spaceADefault.effective.replyStyle).toBe('brief')
      expect(spaceADefault.effective.instruction).toBe('')
      expect(spaceADefault.followers.map((f) => f.projectId)).toEqual(
        expect.arrayContaining([spaceA.id, spaceB.id]),
      )

      // Follow both style & instruction on Space A -> followers records both fields
      const followBothRes = await fetch(`${base}/api/container/v1/projects/${spaceA.id}/personalization`, {
        method: 'PUT',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'inherit', followStyle: true, followInstruction: true }),
      })
      expect(followBothRes.status).toBe(200)
      const followBoth = (await followBothRes.json()) as {
        effective: { replyStyle: string; instruction: string }
        followers: Array<{ projectId: string; title: string; fields: string[] }>
      }
      expect(followBoth.effective.replyStyle).toBe('brief')
      expect(followBoth.effective.instruction).toBe('遇到不同日期先列各自来源；金额保留两位小数。')
      expect(followBoth.followers.find((f) => f.projectId === spaceA.id)?.fields).toEqual(['回复方式', '补充说明'])

      // 1e. Unchecking the LAST inherited item on Space B auto-switches to `own` & drops from followers
      const uncheckLastRes = await fetch(`${base}/api/container/v1/projects/${spaceB.id}/personalization`, {
        method: 'PUT',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: 'inherit',
          followStyle: false,
          followInstruction: false,
          displayName: '审计专员',
          replyStyle: 'steps',
          instruction: '审计口径：优先列出凭证差异表。',
        }),
      })
      expect(uncheckLastRes.status).toBe(200)
      const spaceBOwn = (await uncheckLastRes.json()) as {
        space: { scope: string; followStyle: boolean; followInstruction: boolean; displayName: string }
        effective: { displayName: string; replyStyle: string; instruction: string }
        followers: Array<{ projectId: string }>
      }
      expect(spaceBOwn.space).toMatchObject({
        scope: 'own',
        followStyle: false,
        followInstruction: false,
        displayName: '审计专员',
      })
      expect(spaceBOwn.effective).toMatchObject({
        displayName: '审计专员',
        replyStyle: 'steps',
        instruction: '审计口径：优先列出凭证差异表。',
      })
      expect(spaceBOwn.followers.some((f) => f.projectId === spaceB.id)).toBe(false)
      expect(spaceBOwn.followers.some((f) => f.projectId === spaceA.id)).toBe(true)

      // 1f. Handoff userMemory projection carries effective style & independent instruction (bounded & read-only)
      const handoffBRes = await fetch(`${base}/api/bridge/v1/projects/${spaceB.id}/handoff-context`, {
        headers: brgHdr,
      })
      expect(handoffBRes.status).toBe(200)
      const handoffB = (await handoffBRes.json()) as {
        userMemory?: { content: string; bytes: number; readOnly: boolean }
      }
      expect(handoffB.userMemory).toBeTruthy()
      expect(handoffB.userMemory!.readOnly).toBe(true)
      expect(handoffB.userMemory!.bytes).toBeLessThanOrEqual(MAX_USER_MEMORY_PROMPT_BYTES)
      expect(handoffB.userMemory!.content).toContain('分点阅读')
      expect(handoffB.userMemory!.content).toContain('审计口径：优先列出凭证差异表。')

      const handoffARes = await fetch(`${base}/api/bridge/v1/projects/${spaceA.id}/handoff-context`, {
        headers: brgHdr,
      })
      expect(handoffARes.status).toBe(200)
      const handoffA = (await handoffARes.json()) as {
        userMemory?: { content: string; bytes: number; readOnly: boolean }
      }
      expect(handoffA.userMemory!.content).toContain('先给结论')
      expect(handoffA.userMemory!.content).toContain('遇到不同日期先列各自来源')

      // Reset on Space B restores default inheritance (`scope: 'inherit', followStyle: true`)
      const resetBRes = await fetch(`${base}/api/container/v1/projects/${spaceB.id}/personalization`, {
        method: 'PUT',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reset: true }),
      })
      expect(resetBRes.status).toBe(200)
      const resetB = (await resetBRes.json()) as { space: { scope: string; followStyle: boolean } }
      expect(resetB.space).toMatchObject({ scope: 'inherit', followStyle: true })
    },
  )

  it(
    '2. POST /intake-landed appends real idempotent customer text event with meta.eventKind=materials_landed & real attachments',
    { timeout: 30_000 },
    async () => {
      const { base } = await bootRuntime()
      const hdr = { 'X-Subject': 'tenant_d230_intake' }

      const projRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '华东园区招标项目', workflowMode: 'direct' }),
      })
      expect(projRes.status).toBe(201)
      const project = ((await projRes.json()) as { project: { id: string; title: string } }).project

      // Upload a real input file first
      const uploadRes = await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: {
          ...hdr,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': encodeURIComponent('招标资料/技术规范书.pdf'),
          'X-Sandbox-Filename': encodeURIComponent('技术规范书.pdf'),
          'X-Sandbox-Mime-Type': 'application/pdf',
          'X-Sandbox-Area': 'inputs',
        },
        body: Buffer.from('%PDF-1.4 sample tender content', 'utf8'),
      })
      expect(uploadRes.status).toBe(201)
      const uploadedFile = ((await uploadRes.json()) as { file: { id: string; bytes: number } }).file

      const payload = {
        batchId: 'drop_batch_2026_001',
        destination: 'project',
        destinationLabel: '华东园区招标项目',
        folderNames: ['招标资料'],
        files: [
          {
            fileId: uploadedFile.id,
            filename: '技术规范书.pdf',
            relativePath: '招标资料/技术规范书.pdf',
            bytes: uploadedFile.bytes,
            mimeType: 'application/pdf',
            area: 'inputs',
          },
        ],
      }

      // First call -> 201 created with structured materials_landed meta + real attachment
      const firstRes = await fetch(`${base}/api/container/v1/projects/${project.id}/intake-landed`, {
        method: 'POST',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      expect(firstRes.status).toBe(201)
      const firstJson = (await firstRes.json()) as {
        deduplicated: boolean
        batchId: string
        event: {
          seq: number
          actor: { role: string }
          payload: {
            kind: string
            body: string
            attachments: Array<{ fileId: string; filename: string }>
            meta: {
              eventKind: string
              batchId: string
              destination: string
              destinationLabel: string
              fileCount: number
              folderNames: string[]
            }
          }
        }
      }
      expect(firstJson.deduplicated).toBe(false)
      expect(firstJson.batchId).toBe('drop_batch_2026_001')
      expect(firstJson.event.actor.role).toBe('customer')
      expect(firstJson.event.payload.kind).toBe('text')
      expect(firstJson.event.payload.body).toContain('华东园区招标项目')
      expect(firstJson.event.payload.body).toContain('技术规范书.pdf')
      expect(firstJson.event.payload.attachments).toHaveLength(1)
      expect(firstJson.event.payload.attachments[0]).toMatchObject({
        fileId: uploadedFile.id,
        filename: '技术规范书.pdf',
      })
      expect(firstJson.event.payload.meta).toMatchObject({
        eventKind: 'materials_landed',
        batchId: 'drop_batch_2026_001',
        destination: 'project',
        destinationLabel: '华东园区招标项目',
        fileCount: 1,
        folderNames: ['招标资料'],
      })

      // Second call with identical batchId -> strict 200 idempotent dedup (same seq, no duplicate event)
      const dupRes = await fetch(`${base}/api/container/v1/projects/${project.id}/intake-landed`, {
        method: 'POST',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      expect(dupRes.status).toBe(200)
      const dupJson = (await dupRes.json()) as { deduplicated: boolean; event: { seq: number } }
      expect(dupJson.deduplicated).toBe(true)
      expect(dupJson.event.seq).toBe(firstJson.event.seq)

      // Personal-space landing event (Main Assistant -> 我的资料)
      const mainRes = await fetch(`${base}/api/container/v1/spaces/main`, {
        method: 'POST',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      const mainProj = ((await mainRes.json()) as { project: { id: string } }).project
      const psLandRes = await fetch(`${base}/api/container/v1/projects/${mainProj.id}/intake-landed`, {
        method: 'POST',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          batchId: 'drop_ps_001',
          destination: 'personal_space',
          destinationLabel: '我的资料',
          files: [{ filename: '企业资质扫描.pdf', bytes: 4096, mimeType: 'application/pdf', area: 'personal' }],
        }),
      })
      expect(psLandRes.status).toBe(201)
      const psLand = (await psLandRes.json()) as {
        event: { payload: { attachments: unknown[]; meta: { eventKind: string; destination: string } } }
      }
      expect(psLand.event.payload.attachments).toEqual([])
      expect(psLand.event.payload.meta).toMatchObject({
        eventKind: 'materials_landed',
        destination: 'personal_space',
      })

      // Hydration snapshot shows exactly 1 materials_landed event for the deduplicated batch
      const projGet = await fetch(`${base}/api/container/v1/projects/${project.id}`, { headers: hdr })
      const projDetail = (await projGet.json()) as {
        events: Array<{ payload?: { meta?: { eventKind?: string; batchId?: string } } }>
      }
      const landedEvents = projDetail.events.filter(
        (e) => e.payload?.meta?.eventKind === 'materials_landed' && e.payload?.meta?.batchId === 'drop_batch_2026_001',
      )
      expect(landedEvents).toHaveLength(1)
    },
  )
})
