import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import {
  MAX_USER_MEMORY_PROMPT_BYTES,
  PREFERENCES_FILENAME,
  USER_MEMORY_READ_ONLY_ERROR_CODE,
  putOwnerPreferences,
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

describe('Route C P0 Part 2: Layered Memory Anti-Pollution, Main Spaces Index & Side-Chat Read-Only Refs', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function bootRuntime() {
    const db = await createIsolatedDb()
    cleanups.push(() => db.close())
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-route-c-mem-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
    const bridgeToken = 'brg_route_c_memory_secret'
    const runtime = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: bridgeToken,
      ADMIN_TOKEN: 'adm_route_c_memory_secret',
      AUTH_MODE: 'dev_header',
      CONTAINER_RECIPE: 'bid-delivery-v1',
      SSE_POLL_INTERVAL_MS: '60000',
      TRASH_REAPER_INTERVAL_MS: '0',
    })
    cleanups.push(() => runtime.close())
    return {
      runtime,
      base: runtime.baseUrl,
      bridgeToken,
      brgHdr: { Authorization: `Bearer ${bridgeToken}` },
    }
  }

  it(
    '1. Hard Write-Gate on USER_MEMORY (偏好与规范.md): rejects ALL agent/bridge/worker mutations with 403 user_memory_read_only_for_agent while authenticated customer writes & bounded read-only reads succeed',
    { timeout: 30_000 },
    async () => {
      const { runtime, base, brgHdr } = await bootRuntime()
      const hdrA = { 'X-Subject': 'tenant_mem_alpha' }

      // Authenticated customer writes USER_MEMORY cleanly
      const originalPrefs =
        '# 个人长期偏好\n- 回复先给结论再给依据。\n- 使用简体中文，数字保留两位小数。\n'
      const putCustomer = await fetch(`${base}/api/personal-space/preferences`, {
        method: 'PUT',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: originalPrefs }),
      })
      expect(putCustomer.status).toBe(200)
      const prefDoc = (await putCustomer.json()) as { fileId: string; sha256: string; content: string }
      expect(prefDoc.fileId).toBeTruthy()
      expect(prefDoc.content).toBe(originalPrefs)

      // Direct service-level guard blocks non-customer actors
      for (const actorRole of ['agent', 'bridge', 'worker'] as const) {
        await expect(
          putOwnerPreferences(runtime.store, 'tenant_mem_alpha', { content: 'hacked' }, { actorRole }),
        ).rejects.toMatchObject({ status: 403, code: USER_MEMORY_READ_ONLY_ERROR_CODE })
      }

      // Create a project and a normal project file for Tenant A
      const projRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '测试专题空间', workflowMode: 'direct' }),
      })
      expect(projRes.status).toBe(201)
      const project = ((await projRes.json()) as { project: { id: string } }).project

      const normalWrite = await fetch(`${base}/api/bridge/v1/projects/${project.id}/space/files`, {
        method: 'PUT',
        headers: { ...brgHdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          area: 'working',
          path: 'notes/draft.md',
          content: '项目预算 380 万，绝不能污染个人偏好',
        }),
      })
      expect(normalWrite.status).toBe(201)
      const normalFileId = ((await normalWrite.json()) as { file: { id: string } }).file.id

      const expectReadOnly403 = async (res: Response, label: string) => {
        expect(res.status, label).toBe(403)
        const json = (await res.json()) as { error?: { code?: string } }
        expect(json.error?.code, label).toBe(USER_MEMORY_READ_ONLY_ERROR_CODE)
      }

      // Path A: Bridge token attempting PUT /api/personal-space/preferences (even WITH X-Subject!)
      await expectReadOnly403(
        await fetch(`${base}/api/personal-space/preferences`, {
          method: 'PUT',
          headers: { ...brgHdr, ...hdrA, 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: 'agent overwrite via preferences route' }),
        }),
        'bridge PUT /api/personal-space/preferences',
      )

      // Path B: Bridge token attempting PUT /api/container/v1/personal-space/preferences
      await expectReadOnly403(
        await fetch(`${base}/api/container/v1/personal-space/preferences`, {
          method: 'PUT',
          headers: { ...brgHdr, 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: 'agent overwrite via canonical preferences route' }),
        }),
        'bridge PUT /api/container/v1/personal-space/preferences',
      )

      // Path C: Bridge token attempting POST /api/personal-space/upload or DELETE /api/personal-space/files/:id
      await expectReadOnly403(
        await fetch(`${base}/api/personal-space/upload`, {
          method: 'POST',
          headers: {
            ...brgHdr,
            ...hdrA,
            'Content-Type': 'application/octet-stream',
            'X-Space-Path': encodeURIComponent(PREFERENCES_FILENAME),
            'X-Space-Filename': encodeURIComponent(PREFERENCES_FILENAME),
          },
          body: Buffer.from('polluted via upload', 'utf8'),
        }),
        'bridge POST /api/personal-space/upload',
      )
      await expectReadOnly403(
        await fetch(`${base}/api/personal-space/files/${prefDoc.fileId}`, {
          method: 'DELETE',
          headers: { ...brgHdr, ...hdrA },
        }),
        'bridge DELETE /api/personal-space/files/:id',
      )

      // Path D: Bridge token attempting shared space upload/delete targeting 偏好与规范.md
      await expectReadOnly403(
        await fetch(`${base}/api/container/v1/spaces/shared/files`, {
          method: 'POST',
          headers: {
            ...brgHdr,
            ...hdrA,
            'Content-Type': 'application/octet-stream',
            'X-Space-Path': encodeURIComponent(PREFERENCES_FILENAME),
            'X-Space-Filename': encodeURIComponent(PREFERENCES_FILENAME),
          },
          body: Buffer.from('polluted via shared files', 'utf8'),
        }),
        'bridge POST /api/container/v1/spaces/shared/files',
      )
      await expectReadOnly403(
        await fetch(`${base}/api/container/v1/spaces/shared/files/${prefDoc.fileId}`, {
          method: 'DELETE',
          headers: { ...brgHdr, ...hdrA },
        }),
        'bridge DELETE /api/container/v1/spaces/shared/files/:id',
      )

      // Path E: Bridge PUT /api/bridge/v1/projects/:id/space/files (root, subdir, case variant, filename)
      for (const payload of [
        { area: 'working', path: PREFERENCES_FILENAME, content: 'agent overwrite' },
        { area: 'working', path: `nested/${PREFERENCES_FILENAME}`, content: 'agent nested overwrite' },
        { area: 'deliverables', path: '偏好与规范.MD', content: 'agent uppercase ext overwrite' },
        { area: 'working', path: 'alias.md', filename: PREFERENCES_FILENAME, content: 'agent filename hijack' },
      ]) {
        await expectReadOnly403(
          await fetch(`${base}/api/bridge/v1/projects/${project.id}/space/files`, {
            method: 'PUT',
            headers: { ...brgHdr, 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          }),
          `bridge PUT /space/files ${JSON.stringify(payload)}`,
        )
      }

      // Path F: Bridge PATCH /api/bridge/v1/projects/:id/space/files/:fileId (direct prefFileId & targetPath hijack)
      await expectReadOnly403(
        await fetch(`${base}/api/bridge/v1/projects/${project.id}/space/files/${prefDoc.fileId}`, {
          method: 'PATCH',
          headers: { ...brgHdr, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            edits: [{ target: '简体中文', replacement: '预算 380 万' }],
          }),
        }),
        'bridge PATCH prefFileId',
      )
      await expectReadOnly403(
        await fetch(`${base}/api/bridge/v1/projects/${project.id}/space/files/${normalFileId}`, {
          method: 'PATCH',
          headers: { ...brgHdr, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            edits: [{ target: '380 万', replacement: '381 万' }],
            targetPath: PREFERENCES_FILENAME,
          }),
        }),
        'bridge PATCH targetPath=偏好与规范.md',
      )

      // Path G: Bridge binary upload POST /api/bridge/v1/projects/:id/sandbox/files & /files
      for (const endpoint of ['sandbox/files', 'files']) {
        await expectReadOnly403(
          await fetch(`${base}/api/bridge/v1/projects/${project.id}/${endpoint}`, {
            method: 'POST',
            headers: {
              ...brgHdr,
              'Content-Type': 'application/octet-stream',
              'X-Sandbox-Area': 'working',
              'X-Sandbox-Path': encodeURIComponent(PREFERENCES_FILENAME),
              'X-Sandbox-Filename': encodeURIComponent(PREFERENCES_FILENAME),
            },
            body: Buffer.from('binary upload hijack', 'utf8'),
          }),
          `bridge POST /${endpoint}`,
        )
      }

      // Path H: Bridge POST /api/bridge/v1/projects/:id/spaces/promote onto 偏好与规范.md (explicit targetPath AND implicit filename!)
      await expectReadOnly403(
        await fetch(`${base}/api/bridge/v1/projects/${project.id}/spaces/promote`, {
          method: 'POST',
          headers: { ...brgHdr, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileId: normalFileId,
            scope: 'shared_customer',
            targetPath: PREFERENCES_FILENAME,
          }),
        }),
        'bridge POST /spaces/promote targetPath=偏好与规范.md',
      )
      const custUploadPrefLike = await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: {
          ...hdrA,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Area': 'inputs',
          'X-Sandbox-Path': encodeURIComponent(PREFERENCES_FILENAME),
          'X-Sandbox-Filename': encodeURIComponent(PREFERENCES_FILENAME),
          'X-Sandbox-Mime-Type': 'text/markdown; charset=utf-8',
        },
        body: Buffer.from('customer uploaded file with same basename', 'utf8'),
      })
      expect(custUploadPrefLike.status).toBe(201)
      const custPrefLikeId = ((await custUploadPrefLike.json()) as { file: { id: string } }).file.id
      await expectReadOnly403(
        await fetch(`${base}/api/bridge/v1/projects/${project.id}/spaces/promote`, {
          method: 'POST',
          headers: { ...brgHdr, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileId: custPrefLikeId,
            scope: 'shared_customer',
          }),
        }),
        'bridge POST /spaces/promote implicit filename=偏好与规范.md',
      )

      // Path I: Bridge POST /api/bridge/v1/projects/:id/space/organize (targetFilename & prefFileId)
      await expectReadOnly403(
        await fetch(`${base}/api/bridge/v1/projects/${project.id}/space/organize`, {
          method: 'POST',
          headers: { ...brgHdr, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            operations: [{ fileId: normalFileId, targetFolder: '', targetFilename: PREFERENCES_FILENAME }],
          }),
        }),
        'bridge POST /space/organize targetFilename=偏好与规范.md',
      )
      await expectReadOnly403(
        await fetch(`${base}/api/bridge/v1/projects/${project.id}/space/organize`, {
          method: 'POST',
          headers: { ...brgHdr, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            operations: [{ fileId: prefDoc.fileId, targetFolder: 'hijacked' }],
          }),
        }),
        'bridge POST /space/organize prefFileId',
      )

      // Read-only Bridge text read & Handoff context STILL succeed cleanly with readOnly=true
      const readRes = await fetch(
        `${base}/api/bridge/v1/projects/${project.id}/space/files/${prefDoc.fileId}/text`,
        { headers: brgHdr },
      )
      expect(readRes.status).toBe(200)
      const readJson = (await readRes.json()) as { readOnly?: boolean; content: string }
      expect(readJson.readOnly).toBe(true)
      expect(readJson.content).toBe(originalPrefs)

      // Owner preferences in DB remain 100% intact after all blocked agent mutation attempts
      const verifyOwnerRes = await fetch(`${base}/api/personal-space/preferences`, { headers: hdrA })
      const verifyOwnerJson = (await verifyOwnerRes.json()) as { content: string }
      expect(verifyOwnerJson.content).toBe(originalPrefs)

      const handoffRes = await fetch(`${base}/api/bridge/v1/projects/${project.id}/handoff-context`, {
        headers: brgHdr,
      })
      expect(handoffRes.status).toBe(200)
      const handoffJson = (await handoffRes.json()) as {
        userMemory?: { readOnly: boolean; content: string; bytes: number; truncated: boolean }
      }
      expect(handoffJson.userMemory).toBeTruthy()
      expect(handoffJson.userMemory!.readOnly).toBe(true)
      expect(handoffJson.userMemory!.content).toContain('先给结论再给依据')
      expect(handoffJson.userMemory!.bytes).toBeLessThanOrEqual(MAX_USER_MEMORY_PROMPT_BYTES)
      expect(handoffJson.userMemory!.truncated).toBe(false)

      // Authenticated customer updating preferences to >4 KB succeeds & Handoff caps read-only excerpt <=4 KB
      const largePrefs = `# 规范\n${'偏好条目：输出保持清晰克制。\n'.repeat(300)}`
      const largePut = await fetch(`${base}/api/container/v1/personal-space/preferences`, {
        method: 'PUT',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: largePrefs }),
      })
      expect(largePut.status).toBe(200)
      const handoffBoundedRes = await fetch(
        `${base}/api/bridge/v1/projects/${project.id}/handoff-context`,
        { headers: brgHdr },
      )
      const handoffBounded = (await handoffBoundedRes.json()) as {
        userMemory?: { readOnly: boolean; content: string; bytes: number; truncated: boolean }
      }
      expect(handoffBounded.userMemory!.readOnly).toBe(true)
      expect(handoffBounded.userMemory!.truncated).toBe(true)
      expect(Buffer.byteLength(handoffBounded.userMemory!.content, 'utf8')).toBeLessThanOrEqual(
        MAX_USER_MEMORY_PROMPT_BYTES,
      )
    },
  )

  it(
    '2. Runtime-Derived Read-Only spaces-index.json: strictly tenant-isolated, excludes chat/main/archived/cancelled, caps at 30 spaces & <=3 lines, zero raw bodies/numbers/logs, and rejects non-GET writes',
    { timeout: 35_000 },
    async () => {
      const { runtime, base, brgHdr } = await bootRuntime()
      const hdrA = { 'X-Subject': 'tenant_idx_alpha' }
      const hdrB = { 'X-Subject': 'tenant_idx_beta' }

      // First verify defensive compatibility on unmodified base schema BEFORE `projects.kind` column exists!
      const preKindSpace = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '迁移前专题空间', workflowMode: 'direct' }),
      })
      expect(preKindSpace.status).toBe(201)
      const preKindProj = ((await preKindSpace.json()) as { project: { id: string } }).project
      const preKindIdxRes = await fetch(`${base}/api/bridge/v1/projects/${preKindProj.id}/spaces-index`, {
        headers: brgHdr,
      })
      expect(preKindIdxRes.status).toBe(200)
      const preKindIdx = (await preKindIdxRes.json()) as { spaces: Array<{ projectId: string }> }
      expect(preKindIdx.spaces.some((s) => s.projectId === preKindProj.id)).toBe(true)

      // Simulate sibling `route-c-core` migration adding `kind` column so we test real main/chat/space filtering
      await runtime.store.pool.query(
        `ALTER TABLE projects ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'space'`,
      )

      const createProj = async (headers: Record<string, string>, title: string) => {
        const res = await fetch(`${base}/api/container/v1/projects`, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ title, workflowMode: 'direct' }),
        })
        expect(res.status).toBe(201)
        return ((await res.json()) as { project: { id: string } }).project
      }

      const mainA = await createProj(hdrA, '置顶主助理')
      await runtime.store.pool.query(`UPDATE projects SET kind = 'main' WHERE id = $1`, [mainA.id])

      const chatA = await createProj(hdrA, '临时支线闲聊')
      await runtime.store.pool.query(`UPDATE projects SET kind = 'chat' WHERE id = $1`, [chatA.id])

      const archivedA = await createProj(hdrA, '已归档专题空间')
      await runtime.store.pool.query(`UPDATE projects SET archived_at = NOW() WHERE id = $1`, [archivedA.id])

      const cancelledA = await createProj(hdrA, '已取消专题空间')
      await runtime.store.pool.query(`UPDATE projects SET status = 'cancelled' WHERE id = $1`, [cancelledA.id])

      const spaceB = await createProj(hdrB, '竞争对手绝密空间_B')

      // Create 31 more active topic spaces (+1 preKindProj = 32 total) for Tenant A to verify 30-space cap
      const activeSpaceIds: string[] = [preKindProj.id]
      for (let i = 2; i <= 32; i += 1) {
        const sp = await createProj(hdrA, `专题空间_${String(i).padStart(2, '0')}`)
        activeSpaceIds.push(sp.id)
      }

      // Enrich latest space (#32) with deliverable, running background worker, annotation, AND secret raw body/numbers/chat!
      const topSpaceId = activeSpaceIds[activeSpaceIds.length - 1]!
      await fetch(`${base}/api/bridge/v1/projects/${topSpaceId}/space/files`, {
        method: 'PUT',
        headers: { ...brgHdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          area: 'deliverables',
          path: '品牌升级主方案.md',
          version: 'v1.2',
          content: 'RAW_SECRET_BODY_DO_NOT_LEAK 报价总额 3,888,000 元 联系人王总 13800138000',
        }),
      })
      await fetch(`${base}/api/container/v1/projects/${topSpaceId}/messages`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: 'RAW_CHAT_LOG_SECRET 客户底价 250 万元' }),
      })
      await runtime.store.pool.query(
        `UPDATE projects
         SET status = 'in_progress',
             current_stage_id = 'review',
             handoff_summary = 'RAW_HANDOFF_SECRET 内部毛利 68.5%',
             studio_status = $2::jsonb,
             updated_at = NOW() + INTERVAL '5 seconds'
         WHERE id = $1`,
        [
          topSpaceId,
          JSON.stringify({
            state: 'running',
            specialists: [
              { role: 'writer', label: '主笔', state: 'working' },
              { role: 'qa', label: '质检', state: 'reviewing' },
            ],
          }),
        ],
      )

      // Fetch GET /api/bridge/v1/projects/:mainId/spaces-index
      const idxRes1 = await fetch(`${base}/api/bridge/v1/projects/${mainA.id}/spaces-index`, {
        headers: brgHdr,
      })
      expect(idxRes1.status).toBe(200)
      expect(idxRes1.headers.get('x-spaces-index-readonly')).toBe('1')
      const idx1 = (await idxRes1.json()) as {
        readOnly: boolean
        source: string
        ownerSubject: string
        version: string
        totalActiveSpaces: number
        truncated: boolean
        spaces: Array<{
          projectId: string
          title: string
          runningBackgroundCount: number
          primaryDraft: { title: string; version: string | null } | null
          lines: string[]
        }>
      }

      expect(idx1.readOnly).toBe(true)
      expect(idx1.source).toBe('runtime_derived')
      expect(idx1.ownerSubject).toBe('tenant_idx_alpha')
      expect(idx1.totalActiveSpaces).toBe(32)
      expect(idx1.truncated).toBe(true)
      expect(idx1.spaces).toHaveLength(30)

      // Strictly excluded: main, chat, archived, cancelled, and other tenant B!
      const returnedIds = new Set(idx1.spaces.map((s) => s.projectId))
      expect(returnedIds.has(mainA.id)).toBe(false)
      expect(returnedIds.has(chatA.id)).toBe(false)
      expect(returnedIds.has(archivedA.id)).toBe(false)
      expect(returnedIds.has(cancelledA.id)).toBe(false)
      expect(returnedIds.has(spaceB.id)).toBe(false)

      // Top space carries deterministic metadata & <= 3 clean lines
      const topEntry = idx1.spaces.find((s) => s.projectId === topSpaceId)!
      expect(topEntry).toBeTruthy()
      expect(topEntry.primaryDraft?.title).toBe('品牌升级主方案.md')
      expect(topEntry.primaryDraft?.version).toBe('v1.2')
      expect(topEntry.runningBackgroundCount).toBe(2)
      for (const sp of idx1.spaces) {
        expect(sp.lines.length).toBeGreaterThanOrEqual(1)
        expect(sp.lines.length).toBeLessThanOrEqual(3)
        for (const line of sp.lines) {
          expect(line).not.toContain('\n')
        }
      }

      // Zero raw file bodies, zero financial numbers, zero chat logs, zero handoff prose!
      const serialized = JSON.stringify(idx1)
      expect(serialized).not.toContain('RAW_SECRET_BODY_DO_NOT_LEAK')
      expect(serialized).not.toContain('3,888,000')
      expect(serialized).not.toContain('13800138000')
      expect(serialized).not.toContain('RAW_CHAT_LOG_SECRET')
      expect(serialized).not.toContain('250 万')
      expect(serialized).not.toContain('RAW_HANDOFF_SECRET')
      expect(serialized).not.toContain('68.5%')
      expect(serialized).not.toContain('竞争对手绝密空间_B')

      // Deterministic version stays identical on repeated reads with no mutations
      const idxRes2 = await fetch(`${base}/api/bridge/v1/projects/${mainA.id}/spaces-index`, {
        headers: brgHdr,
      })
      const idx2 = (await idxRes2.json()) as { version: string }
      expect(idx2.version).toBe(idx1.version)

      // Read-only write protection on /spaces-index endpoint
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        const mutRes = await fetch(`${base}/api/bridge/v1/projects/${mainA.id}/spaces-index`, {
          method,
          headers: { ...brgHdr, 'Content-Type': 'application/json' },
          body: JSON.stringify({ spaces: [] }),
        })
        expect(mutRes.status, `spaces-index ${method}`).toBe(403)
        const mutJson = (await mutRes.json()) as { error?: { code?: string } }
        expect(mutJson.error?.code).toBe('spaces_index_read_only')
      }
    },
  )

  it(
    '3. MVP Side-Chat Read-Only File Refs (/external-refs/attach): attaches source space fileIds read-only and blocks ALL cross-tenant IDOR permutations',
    { timeout: 30_000 },
    async () => {
      const { runtime, base, brgHdr } = await bootRuntime()
      const hdrA = { 'X-Subject': 'tenant_ref_alpha' }
      const hdrB = { 'X-Subject': 'tenant_ref_beta' }

      const createProj = async (headers: Record<string, string>, title: string) => {
        const res = await fetch(`${base}/api/container/v1/projects`, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ title, workflowMode: 'direct' }),
        })
        expect(res.status).toBe(201)
        return ((await res.json()) as { project: { id: string } }).project
      }

      const spaceA = await createProj(hdrA, '原专题空间_A')
      const sideChatA = await createProj(hdrA, '空间内支线对话_A')
      const spaceB = await createProj(hdrB, '他租户空间_B')
      const sideChatB = await createProj(hdrB, '他租户支线对话_B')

      // Upload two files into spaceA and one file into spaceB
      const uploadText = async (headers: Record<string, string>, projectId: string, filename: string, body: string) => {
        const res = await fetch(`${base}/api/container/v1/projects/${projectId}/files`, {
          method: 'POST',
          headers: {
            ...headers,
            'Content-Type': 'application/octet-stream',
            'X-Sandbox-Area': 'inputs',
            'X-Sandbox-Path': encodeURIComponent(filename),
            'X-Sandbox-Filename': encodeURIComponent(filename),
            'X-Sandbox-Mime-Type': 'text/markdown; charset=utf-8',
          },
          body: Buffer.from(body, 'utf8'),
        })
        expect(res.status).toBe(201)
        return ((await res.json()) as { file: { id: string } }).file.id
      }

      const fileA1 = await uploadText(hdrA, spaceA.id, '架构方案.md', '# 架构方案 V1')
      const fileA2 = await uploadText(hdrA, spaceA.id, '接口清单.md', '# 接口清单 V1')
      const fileB1 = await uploadText(hdrB, spaceB.id, '绝密文档B.md', '# Tenant B Secret')

      // Cross-tenant IDOR #1: Tenant B tries to attach Tenant A's spaceA into sideChatB -> 403 forbidden
      const idor1 = await fetch(`${base}/api/container/v1/projects/${sideChatB.id}/external-refs/attach`, {
        method: 'POST',
        headers: { ...hdrB, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceProjectId: spaceA.id, fileIds: [fileA1] }),
      })
      expect(idor1.status).toBe(403)

      // Cross-tenant IDOR #2: Tenant B passes own spaceB but injects Tenant A's fileA1 -> 404 source_not_found
      const idor2 = await fetch(`${base}/api/container/v1/projects/${sideChatB.id}/external-refs/attach`, {
        method: 'POST',
        headers: { ...hdrB, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceProjectId: spaceB.id, fileIds: [fileA1] }),
      })
      expect(idor2.status).toBe(404)

      // Cross-tenant IDOR #3: Tenant B tries to attach into Tenant A's sideChatA -> 403 forbidden
      const idor3 = await fetch(`${base}/api/container/v1/projects/${sideChatA.id}/external-refs/attach`, {
        method: 'POST',
        headers: { ...hdrB, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceProjectId: spaceB.id, fileIds: [fileB1] }),
      })
      expect(idor3.status).toBe(403)

      // Self-mount rejected -> 400 cannot_mount_self
      const selfMount = await fetch(`${base}/api/container/v1/projects/${spaceA.id}/external-refs/attach`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceProjectId: spaceA.id, fileIds: [fileA1] }),
      })
      expect(selfMount.status).toBe(400)

      // Atomic validation: batch with one missing fileId rejects cleanly with zero partial rows created
      const partialInvalid = await fetch(
        `${base}/api/container/v1/projects/${sideChatA.id}/external-refs/attach`,
        {
          method: 'POST',
          headers: { ...hdrA, 'Content-Type': 'application/json' },
          body: JSON.stringify({ sourceProjectId: spaceA.id, fileIds: [fileA1, 'fil_does_not_exist'] }),
        },
      )
      expect(partialInvalid.status).toBe(404)
      const beforeRefs = await runtime.store.externalRefs.listExternalRefs(sideChatA.id, 'tenant_ref_alpha')
      expect(beforeRefs).toHaveLength(0)

      // Legitimate same-owner attach succeeds (201)
      const attachRes = await fetch(
        `${base}/api/container/v1/projects/${sideChatA.id}/external-refs/attach`,
        {
          method: 'POST',
          headers: { ...hdrA, 'Content-Type': 'application/json' },
          body: JSON.stringify({ sourceProjectId: spaceA.id, fileIds: [fileA1, fileA2, fileA1] }),
        },
      )
      expect(attachRes.status).toBe(201)
      const attachJson = (await attachRes.json()) as {
        attachedCount: number
        deduplicatedCount: number
        refs: Array<{ id: string; sourceFileId: string; sourceProjectId: string }>
      }
      expect(attachJson.attachedCount).toBe(2)
      expect(attachJson.deduplicatedCount).toBe(0)
      expect(attachJson.refs.map((r) => r.sourceFileId)).toEqual([fileA1, fileA2])

      // Re-attaching is cleanly idempotent (200)
      const dupRes = await fetch(
        `${base}/api/container/v1/projects/${sideChatA.id}/external-refs/attach`,
        {
          method: 'POST',
          headers: { ...hdrA, 'Content-Type': 'application/json' },
          body: JSON.stringify({ sourceProjectId: spaceA.id, fileIds: [fileA1, fileA2] }),
        },
      )
      expect(dupRes.status).toBe(200)
      const dupJson = (await dupRes.json()) as { attachedCount: number; deduplicatedCount: number }
      expect(dupJson.attachedCount).toBe(0)
      expect(dupJson.deduplicatedCount).toBe(2)

      // Bridge can read attached file read-only, and CANNOT patch/mutate it in place (403 readonly_external_ref)
      const bridgeRead = await fetch(
        `${base}/api/bridge/v1/projects/${sideChatA.id}/space/files/${fileA1}/text`,
        { headers: brgHdr },
      )
      expect(bridgeRead.status).toBe(200)
      const bridgeReadJson = (await bridgeRead.json()) as { scope: string; readOnly?: boolean; content: string }
      expect(bridgeReadJson.scope).toBe('external_ref')
      expect(bridgeReadJson.readOnly).toBe(true)
      expect(bridgeReadJson.content).toContain('# 架构方案 V1')

      const bridgePatch = await fetch(
        `${base}/api/bridge/v1/projects/${sideChatA.id}/space/files/${fileA1}`,
        {
          method: 'PATCH',
          headers: { ...brgHdr, 'Content-Type': 'application/json' },
          body: JSON.stringify({ edits: [{ target: 'V1', replacement: 'V2' }] }),
        },
      )
      expect(bridgePatch.status).toBe(403)
      const bridgePatchJson = (await bridgePatch.json()) as { error?: { code?: string } }
      expect(bridgePatchJson.error?.code).toBe('readonly_external_ref')
    },
  )
})
