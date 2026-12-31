// Real PGlite + live HTTP runtime contract tests for Stage 3A:
// Separating In-Progress Draft Writes (`versionMode: 'draft'`) from Official Deliverable Versions
// (`versionMode: 'release'`), covering:
//   - Full draft -> draft -> draft -> release (identical bytes) -> draft -> draft (patch) -> release (changed bytes) -> rollback v1 lifecycle
//   - Zero version-number spam (`sandbox_file_versions` only snapshots official releases, never drafts)
//   - Event suppression during draft writes (with explicit `emitFileUpdatedEvent: true` override)
//   - Physical blob cleanup of replaced drafts ONLY when unreferenced by `sandbox_file_versions` (official `v1` blob 100% preserved)
//   - Binary upload (`POST /sandbox/files` with `X-Sandbox-Version-Mode: draft | release`) + `container_publish_deliverables` promoting draft fileId
//   - 100% backward compatibility when `versionMode` is omitted
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AgentBridgeClient,
  HeartbeatManager,
  createBridgeTools,
} from '@agentrouter-top/agent-bridge'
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

function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

async function countStorageFiles(dir: string): Promise<number> {
  let total = 0
  for (const ent of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) total += await countStorageFiles(full)
    else total += 1
  }
  return total
}

describe('Stage 3A: Separate In-Progress Draft Writes from Official Deliverable Versions', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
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
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-stage3a-store-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
    const runtime = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'brg_stage3a_secret',
      ADMIN_TOKEN: 'adm_stage3a_secret',
      AUTH_MODE: 'dev_header',
      CONTAINER_RECIPE: 'bid-delivery-v1',
      SSE_POLL_INTERVAL_MS: '60000',
      TRASH_REAPER_INTERVAL_MS: '0',
    })
    cleanups.push(() => runtime.close())
    return { runtime, storageDir, base: runtime.baseUrl, bridgeToken: 'brg_stage3a_secret' }
  }

  it(
    '1. full draft -> draft -> draft -> release (identical bytes) -> draft -> draft (patch) -> release (changed bytes) -> rollback v1 lifecycle with zero version spam and intact v1 blob',
    { timeout: 30_000 },
    async () => {
      const { runtime, storageDir, base, bridgeToken } = await bootRuntime()
      const custHdr = { 'X-Subject': 'cust_stage3a_full' }
      const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-stage3a-work-'))
      cleanups.push(() => rm(workDir, { recursive: true, force: true }))

      const createRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { ...custHdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '长文档草稿与正式版本分离验证', workflowMode: 'direct' }),
      })
      expect(createRes.status).toBe(201)
      const { project } = (await createRes.json()) as { project: { id: string } }

      const client = new AgentBridgeClient({
        baseUrl: base,
        token: bridgeToken,
        agentId: 'agent-stage3a',
      })
      const tools = createBridgeTools({
        client,
        heartbeats: new HeartbeatManager(client),
        workDir,
      })
      const spaceWrite = tools.find((t) => t.name === 'container_space_write')!
      const spacePatch = tools.find((t) => t.name === 'container_space_patch')!

      const docPath = '智慧政务总体建设方案.md'
      const draft1 = '# 智慧政务总体建设方案\n\n## 第一章 背景\n初稿内容。\n'
      const draft2 = `${draft1}\n## 第二章 架构设计\n多活双中心架构。\n`
      const draft3 = `${draft2}\n## 第三章 验收标准\nSLA 99.99%。\n`

      // Step 1: New deliverable created with versionMode: 'draft' -> v1-draft, versionNum=1, process bucket, 0 file_updated
      const w1 = (await spaceWrite.execute({
        projectId: project.id,
        area: 'deliverables',
        path: docPath,
        content: draft1,
        versionMode: 'draft',
      })) as {
        file: { id: string; version?: string; versionNum?: number; lifecycleBucket?: string }
        created: boolean
        event: unknown
      }
      expect(w1.created).toBe(true)
      expect(w1.file.version).toBe('v1-draft')
      expect(w1.file.versionNum).toBe(1)
      expect(w1.file.lifecycleBucket).toBe('process')
      expect(w1.event).toBeNull()
      const fileId = w1.file.id

      const blobsAfterDraft1 = await countStorageFiles(storageDir)
      expect(blobsAfterDraft1).toBe(1)

      // Step 2 & 3: Subsequent draft writes update IN PLACE (same versionNum=1, v1-draft, 0 version snapshots, 0 file_updated, replaced draft blobs cleaned!)
      const w2 = (await spaceWrite.execute({
        projectId: project.id,
        area: 'deliverables',
        path: docPath,
        content: draft2,
        versionMode: 'draft',
      })) as {
        file: { id: string; version?: string; versionNum?: number; lifecycleBucket?: string }
        created: boolean
        event: unknown
      }
      expect(w2.created).toBe(false)
      expect(w2.file.id).toBe(fileId)
      expect(w2.file.version).toBe('v1-draft')
      expect(w2.file.versionNum).toBe(1)
      expect(w2.file.lifecycleBucket).toBe('process')
      expect(w2.event).toBeNull()
      expect(await countStorageFiles(storageDir)).toBe(1) // old draft1 blob cleaned up!

      const w3 = (await spaceWrite.execute({
        projectId: project.id,
        area: 'deliverables',
        path: docPath,
        content: draft3,
        versionMode: 'draft',
      })) as {
        file: { id: string; version?: string; versionNum?: number; lifecycleBucket?: string }
        event: unknown
      }
      expect(w3.file.id).toBe(fileId)
      expect(w3.file.version).toBe('v1-draft')
      expect(w3.file.versionNum).toBe(1)
      expect(w3.file.lifecycleBucket).toBe('process')
      expect(w3.event).toBeNull()
      expect(await countStorageFiles(storageDir)).toBe(1)

      // Verify ZERO sandbox_file_versions rows and ZERO file_updated events so far
      const verRowsAfterDrafts = await runtime.store.pool.query(
        `SELECT * FROM sandbox_file_versions WHERE file_id = $1`,
        [fileId],
      )
      expect(verRowsAfterDrafts.rows).toHaveLength(0)

      const evtsAfterDrafts = (await client.getEvents(project.id, { afterSeq: 0, limit: 100 })).events
      expect(evtsAfterDrafts.filter((e) => e.payload.kind === 'file_updated')).toHaveLength(0)

      // Step 4: Promote draft3 -> official release v1 with IDENTICAL bytes!
      // MUST promote in place (NOT unchanged no-op, NOT bumping versionNum to 2, NOT snapshotting draft, emitting 1 official file_updated).
      const rel1 = (await spaceWrite.execute({
        projectId: project.id,
        area: 'deliverables',
        path: docPath,
        content: draft3,
        versionMode: 'release',
      })) as {
        file: { id: string; version?: string; versionNum?: number; lifecycleBucket?: string; sha256: string }
        unchanged?: boolean
        event: { payload: { kind: string; version?: string; versionNum?: number; previousVersion?: string } } | null
      }
      expect(rel1.unchanged).toBeUndefined()
      expect(rel1.file.id).toBe(fileId)
      expect(rel1.file.version).toBe('v1')
      expect(rel1.file.versionNum).toBe(1)
      expect(rel1.file.lifecycleBucket).toBe('output')
      expect(rel1.file.sha256).toBe(sha256(draft3))
      expect(rel1.event?.payload).toMatchObject({
        kind: 'file_updated',
        version: 'v1',
        versionNum: 1,
      })
      expect(rel1.event?.payload.previousVersion).toBeUndefined()
      expect(await countStorageFiles(storageDir)).toBe(1)

      const verRowsAfterRel1 = await runtime.store.pool.query(
        `SELECT * FROM sandbox_file_versions WHERE file_id = $1`,
        [fileId],
      )
      expect(verRowsAfterRel1.rows).toHaveLength(0)

      // Step 5: Begin v2 iterative drafting on official v1 -> snapshots v1 ONCE into sandbox_file_versions,
      // moves live row to v2-draft (versionNum=2, process bucket), preserves v1 blob, suppresses file_updated!
      const v2DraftA = `${draft3}\n## 第四章 成本测算（草稿A）\n预算待核对。\n`
      const w4 = (await spaceWrite.execute({
        projectId: project.id,
        area: 'deliverables',
        path: docPath,
        content: v2DraftA,
        versionMode: 'draft',
      })) as {
        file: { id: string; version?: string; versionNum?: number; lifecycleBucket?: string }
        event: unknown
      }
      expect(w4.file.id).toBe(fileId)
      expect(w4.file.version).toBe('v2-draft')
      expect(w4.file.versionNum).toBe(2)
      expect(w4.file.lifecycleBucket).toBe('process')
      expect(w4.event).toBeNull()
      expect(await countStorageFiles(storageDir)).toBe(2) // v1 snapshot blob + live v2-draft blob

      // Step 6: Iterative patch & write edits on v2-draft -> stays v2-draft (versionNum=2),
      // ZERO extra version rows, v1 blob preserved, replaced v2-draft blob cleaned up!
      const p1 = (await spacePatch.execute({
        projectId: project.id,
        fileId,
        edits: [{ target: '预算待核对。', replacement: '预算 380 万元（草稿B）。' }],
        versionMode: 'draft',
      })) as {
        file: { id: string; version?: string; versionNum?: number; lifecycleBucket?: string }
        forkedFromArea: string | null
        event: unknown
      }
      expect(p1.forkedFromArea).toBeNull()
      expect(p1.file.id).toBe(fileId)
      expect(p1.file.version).toBe('v2-draft')
      expect(p1.file.versionNum).toBe(2)
      expect(p1.file.lifecycleBucket).toBe('process')
      expect(p1.event).toBeNull()
      expect(await countStorageFiles(storageDir)).toBe(2) // old v2-draft blob cleaned; v1 + new v2-draft = 2

      // Explicit emitFileUpdatedEvent: true on draft DOES emit when requested
      const p2ExplicitEvt = (await spacePatch.execute({
        projectId: project.id,
        fileId,
        edits: [{ target: '预算 380 万元（草稿B）。', replacement: '预算 380 万元（草稿C）。' }],
        versionMode: 'draft',
        emitFileUpdatedEvent: true,
      })) as {
        file: { id: string; version?: string; versionNum?: number }
        event: { payload: { kind: string; version?: string } } | null
      }
      expect(p2ExplicitEvt.file.version).toBe('v2-draft')
      expect(p2ExplicitEvt.file.versionNum).toBe(2)
      expect(p2ExplicitEvt.event?.payload.kind).toBe('file_updated')
      expect(p2ExplicitEvt.event?.payload.version).toBe('v2-draft')
      expect(await countStorageFiles(storageDir)).toBe(2)

      // Step 7: Promote v2-draft -> official v2.0 with CHANGED bytes!
      const v2Final = `${draft3}\n## 第四章 成本测算（定稿）\n总预算 380 万元，投资回收期 2.1 年。\n`
      const rel2 = (await spaceWrite.execute({
        projectId: project.id,
        area: 'deliverables',
        path: docPath,
        content: v2Final,
        version: 'v2.0',
        versionMode: 'release',
      })) as {
        file: { id: string; version?: string; versionNum?: number; lifecycleBucket?: string; sha256: string }
        event: { payload: { kind: string; previousVersion?: string; version?: string; versionNum?: number } } | null
      }
      expect(rel2.file.id).toBe(fileId)
      expect(rel2.file.version).toBe('v2.0')
      expect(rel2.file.versionNum).toBe(2)
      expect(rel2.file.lifecycleBucket).toBe('output')
      expect(rel2.file.sha256).toBe(sha256(v2Final))
      expect(rel2.event?.payload).toMatchObject({
        kind: 'file_updated',
        previousVersion: 'v1',
        version: 'v2.0',
        versionNum: 2,
      })
      expect(await countStorageFiles(storageDir)).toBe(2) // v1 snapshot + promoted v2.0 (draftC blob cleaned!)

      // Inspect version history API: ONLY [v2.0 (current), v1 (archived)] — ZERO draft spam!
      const versRes = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}/files/${fileId}/versions`, {
          headers: custHdr,
        })
      ).json()) as {
        currentVersionNum: number
        versions: Array<{ id: string; versionNum: number; versionLabel: string; sha256: string }>
      }
      expect(versRes.currentVersionNum).toBe(2)
      expect(versRes.versions.map((v) => ({ num: v.versionNum, label: v.versionLabel }))).toEqual([
        { num: 2, label: 'v2.0' },
        { num: 1, label: 'v1' },
      ])

      // Step 8: Rollback to archived v1 proves v1's physical blob was NEVER deleted!
      const v1Snap = versRes.versions.find((v) => v.versionNum === 1)!
      const rbRes = await fetch(
        `${base}/api/container/v1/projects/${project.id}/files/${fileId}/versions/${v1Snap.id}/rollback`,
        { method: 'POST', headers: custHdr },
      )
      expect(rbRes.status).toBe(201)
      const rbJson = (await rbRes.json()) as { file: { sha256: string }; newVersionNum: number }
      expect(rbJson.newVersionNum).toBe(3)
      expect(rbJson.file.sha256).toBe(sha256(draft3))

      const dlText = await (
        await fetch(`${base}/api/container/v1/projects/${project.id}/files/${fileId}/download`, {
          headers: custHdr,
        })
      ).text()
      expect(dlText).toBe(draft3)
    },
  )

  it(
    '2. supports X-Sandbox-Version-Mode header on binary upload, promotes draft fileId on container_publish_deliverables, and rejects invalid header with 400',
    { timeout: 30_000 },
    async () => {
      const { runtime, storageDir, base, bridgeToken } = await bootRuntime()
      const custHdr = { 'X-Subject': 'cust_stage3a_upload' }
      const brgHdr = { Authorization: `Bearer ${bridgeToken}` }
      const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-stage3a-up-work-'))
      cleanups.push(() => rm(workDir, { recursive: true, force: true }))

      const { project } = (await (
        await fetch(`${base}/api/container/v1/projects`, {
          method: 'POST',
          headers: { ...custHdr, 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: '二进制上传草稿模式验证', workflowMode: 'direct' }),
        })
      ).json()) as { project: { id: string } }

      const client = new AgentBridgeClient({
        baseUrl: base,
        token: bridgeToken,
        agentId: 'agent-stage3a-up',
      })
      const tools = createBridgeTools({
        client,
        heartbeats: new HeartbeatManager(client),
        workDir,
      })
      const publishTool = tools.find((t) => t.name === 'container_publish_deliverables')!

      // Invalid X-Sandbox-Version-Mode header rejected cleanly with HTTP 400
      const badModeRes = await fetch(`${base}/api/bridge/v1/projects/${project.id}/sandbox/files`, {
        method: 'POST',
        headers: {
          ...brgHdr,
          'X-Sandbox-Area': 'deliverables',
          'X-Sandbox-Path': 'proposal.docx',
          'X-Sandbox-Filename': 'proposal.docx',
          'X-Sandbox-Version-Mode': 'invalid_mode',
        },
        body: Buffer.from('DATA', 'utf8'),
      })
      expect(badModeRes.status).toBe(400)

      // Binary draft upload #1 (with custom version label -> normalized to v1.0-draft)
      const up1 = await client.uploadFile(project.id, {
        area: 'deliverables',
        path: 'proposal.docx',
        filename: 'proposal.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        version: 'v1.0',
        versionMode: 'draft',
        data: Buffer.from('DOCX-DRAFT-1', 'utf8'),
      })
      expect(up1.file.version).toBe('v1.0-draft')
      expect(up1.file.versionNum).toBe(1)
      expect(up1.file.lifecycleBucket).toBe('process')
      expect(await countStorageFiles(storageDir)).toBe(1)

      // Binary draft upload #2 -> updates IN PLACE, same fileId, same versionNum=1, 0 file_updated, old draft blob cleaned!
      const up2 = await client.uploadFile(project.id, {
        area: 'deliverables',
        path: 'proposal.docx',
        filename: 'proposal.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        versionMode: 'draft',
        data: Buffer.from('DOCX-DRAFT-2', 'utf8'),
      })
      expect(up2.file.id).toBe(up1.file.id)
      expect(up2.file.version).toBe('v1.0-draft')
      expect(up2.file.versionNum).toBe(1)
      expect(up2.file.lifecycleBucket).toBe('process')
      expect(await countStorageFiles(storageDir)).toBe(1)

      const evtsBeforeRelease = (await client.getEvents(project.id, { afterSeq: 0, limit: 100 })).events
      expect(evtsBeforeRelease.filter((e) => e.payload.kind === 'file_updated')).toHaveLength(0)

      // Promote via binary upload with versionMode: 'release' (or omitted)
      const upRel = await client.uploadFile(project.id, {
        area: 'deliverables',
        path: 'proposal.docx',
        filename: 'proposal.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        version: 'v1.0',
        versionMode: 'release',
        data: Buffer.from('DOCX-OFFICIAL-V1', 'utf8'),
      })
      expect(upRel.file.id).toBe(up1.file.id)
      expect(upRel.file.version).toBe('v1.0')
      expect(upRel.file.versionNum).toBe(1)
      expect(upRel.file.lifecycleBucket).toBe('output')
      expect(await countStorageFiles(storageDir)).toBe(1)

      const evtsAfterRelease = (await client.getEvents(project.id, { afterSeq: 0, limit: 100 })).events
      const fileUpdated = evtsAfterRelease.filter((e) => e.payload.kind === 'file_updated')
      expect(fileUpdated).toHaveLength(1)
      expect(fileUpdated[0]!.payload).toMatchObject({
        kind: 'file_updated',
        fileId: up1.file.id,
        version: 'v1.0',
        versionNum: 1,
      })

      const verRows = await runtime.store.pool.query(
        `SELECT * FROM sandbox_file_versions WHERE file_id = $1`,
        [up1.file.id],
      )
      expect(verRows.rows).toHaveLength(0)

      // Publishing a cloud draft fileId directly via container_publish_deliverables promotes it cleanly to output!
      const mdDraft = await client.writeSpaceFileText(project.id, {
        area: 'deliverables',
        path: 'summary.md',
        content: '# 交付摘要草稿\n',
        versionMode: 'draft',
      })
      expect(mdDraft.file.version).toBe('v1-draft')
      expect(mdDraft.file.lifecycleBucket).toBe('process')

      await publishTool.execute({
        projectId: project.id,
        version: 'v1.0',
        title: '正式交付 v1.0',
        summary: '发布正式版交付包',
        files: [{ fileId: mdDraft.file.id, role: 'primary' }],
      })

      const filesRes = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}/files`, { headers: custHdr })
      ).json()) as {
        files: Array<{ id: string; version?: string; versionNum?: number; lifecycleBucket?: string }>
      }
      const promotedMd = filesRes.files.find((f) => f.id === mdDraft.file.id)!
      expect(promotedMd.version).toBe('v1.0')
      expect(promotedMd.versionNum).toBe(1)
      expect(promotedMd.lifecycleBucket).toBe('output')
    },
  )
})
