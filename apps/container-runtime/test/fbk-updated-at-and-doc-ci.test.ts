// End-to-End regression tests for:
//   1. `fbk_c1d966339f2f`: In-place updates via `container_publish_deliverables` & `container_space_write`
//      always advance `updatedAt` monotonically (including `deliverables[i].updatedAt` & `versionNum`,
//      `GET /files`, `GET /artifacts`, `container_space_list`, and `project.updatedAt` even when
//      `emitFileUpdatedEvent: false`).
//   2. Full-stack Pre-Publish Document CI Gate against real PGlite `startContainerRuntime`.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AgentBridgeClient,
  HeartbeatManager,
  createBridgeTools,
  getProjectSandboxDir,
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

describe('fbk_c1d966339f2f updatedAt & Pre-Publish Document CI Gate Full-Stack Regressions', () => {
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
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-fbk-upd-store-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
    const runtime = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'brg_fbk_upd_secret',
      ADMIN_TOKEN: 'adm_fbk_upd_secret',
      AUTH_MODE: 'dev_header',
      CONTAINER_RECIPE: 'bid-delivery-v1',
      SSE_POLL_INTERVAL_MS: '60000',
      TRASH_REAPER_INTERVAL_MS: '0',
    })
    cleanups.push(() => runtime.close())
    return { runtime, base: runtime.baseUrl, bridgeToken: 'brg_fbk_upd_secret' }
  }

  it(
    'fbk_c1d966339f2f: in-place container_publish_deliverables returns refreshed deliverables[i].updatedAt & versionNum, and working container_space_write refreshes project.updatedAt even when emitFileUpdatedEvent=false',
    { timeout: 30_000 },
    async () => {
      const { runtime, base, bridgeToken } = await bootRuntime()
      const hdr = { 'X-Subject': 'cust_fbk_c1d9' }
      const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-fbk-work-'))
      const stageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-fbk-stage-'))
      cleanups.push(() => rm(workDir, { recursive: true, force: true }))
      cleanups.push(() => rm(stageDir, { recursive: true, force: true }))

      const createRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'fbk_c1d966339f2f 回归验证', workflowMode: 'direct' }),
      })
      expect(createRes.status).toBe(201)
      const { project } = (await createRes.json()) as { project: { id: string } }

      const client = new AgentBridgeClient({ baseUrl: base, token: bridgeToken, agentId: 'agent-fbk' })
      const tools = createBridgeTools({ client, heartbeats: new HeartbeatManager(client), workDir })
      const publishTool = tools.find((t) => t.name === 'container_publish_deliverables')!
      const spaceWrite = tools.find((t) => t.name === 'container_space_write')!

      const docPath = path.join(stageDir, '核心交付方案.md')
      await writeFile(docPath, '# 核心交付方案 v1\n\n初始正文。\n', 'utf8')

      const pub1 = (await publishTool.execute({
        projectId: project.id,
        version: 'v1.0',
        title: '初稿',
        summary: '发布初稿',
        files: [{ localPath: docPath, role: 'primary' }],
      })) as {
        deliverables: Array<{ fileId: string; updatedAt?: string; versionNum?: number }>
      }
      const fileId = pub1.deliverables[0]!.fileId
      expect(pub1.deliverables[0]!.updatedAt).toBeTruthy()
      expect(pub1.deliverables[0]!.versionNum).toBe(1)

      // Backdate file & project to 4 days ago
      await runtime.store.pool.query(
        `UPDATE sandbox_files
         SET created_at = NOW() - INTERVAL '4 days', updated_at = NOW() - INTERVAL '4 days'
         WHERE id = $1`,
        [fileId],
      )
      await runtime.store.pool.query(
        `UPDATE projects SET updated_at = NOW() - INTERVAL '4 days' WHERE id = $1`,
        [project.id],
      )

      // In-place overwrite via container_publish_deliverables MUST return refreshed updatedAt & versionNum=2!
      await writeFile(docPath, '# 核心交付方案 v2\n\n今日最新修订内容。\n', 'utf8')
      const pub2 = (await publishTool.execute({
        projectId: project.id,
        version: 'v2.0',
        title: '修订版',
        summary: '原地更新',
        files: [{ localPath: docPath, role: 'primary' }],
      })) as {
        deliverables: Array<{ fileId: string; updatedAt?: string; versionNum?: number }>
      }
      expect(pub2.deliverables[0]!.fileId).toBe(fileId)
      expect(pub2.deliverables[0]!.versionNum).toBe(2)
      expect(Date.parse(pub2.deliverables[0]!.updatedAt!)).toBeGreaterThan(Date.now() - 60_000)

      // Working file in-place overwrite with emitFileUpdatedEvent=false still advances BOTH file.updatedAt & project.updatedAt
      const w1 = (await spaceWrite.execute({
        projectId: project.id,
        area: 'working',
        path: 'chapters/ch1.md',
        content: '# 第一章 v1\n',
        emitFileUpdatedEvent: false,
      })) as { file: { id: string; updatedAt: string } }

      await runtime.store.pool.query(
        `UPDATE sandbox_files
         SET created_at = NOW() - INTERVAL '2 days', updated_at = NOW() - INTERVAL '2 days'
         WHERE id = $1`,
        [w1.file.id],
      )
      await runtime.store.pool.query(
        `UPDATE projects SET updated_at = NOW() - INTERVAL '2 days' WHERE id = $1`,
        [project.id],
      )

      const w2 = (await spaceWrite.execute({
        projectId: project.id,
        area: 'working',
        path: 'chapters/ch1.md',
        content: '# 第一章 v2（静默更新）\n',
        emitFileUpdatedEvent: false,
      })) as { file: { id: string; updatedAt: string } }
      expect(w2.file.id).toBe(w1.file.id)
      expect(Date.parse(w2.file.updatedAt)).toBeGreaterThan(Date.now() - 60_000)

      const projDetail = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}`, { headers: hdr })
      ).json()) as { project: { updatedAt: string } }
      expect(Date.parse(projDetail.project.updatedAt)).toBeGreaterThan(Date.now() - 60_000)

      // Full-stack Pre-Publish CI Gate: blocks bad update with zero server mutation, then succeeds after fix
      const sandboxDir = getProjectSandboxDir(workDir, project.id)
      await mkdir(sandboxDir, { recursive: true })
      await writeFile(
        path.join(sandboxDir, '.docci.json'),
        JSON.stringify({
          version: 1,
          prePublishGate: true,
          rules: [{ type: 'no_placeholder_tokens', severity: 'error' }],
        }),
        'utf8',
      )
      await writeFile(docPath, '# 核心交付方案 v3\n\n待确认指标：{{fact.pending}}\n', 'utf8')
      const blocked = (await publishTool.execute({
        projectId: project.id,
        version: 'v3.0',
        title: '带占位符应阻断',
        summary: '不应上传到服务端',
        files: [{ localPath: docPath, role: 'primary' }],
      })) as { blockedByDocCi?: boolean }
      expect(blocked.blockedByDocCi).toBe(true)

      // Server file versionNum MUST still be 2 (not bumped by blocked publish!)
      const filesAfterBlock = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}/files`, { headers: hdr })
      ).json()) as { files: Array<{ id: string; versionNum: number }> }
      expect(filesAfterBlock.files.find((f) => f.id === fileId)?.versionNum).toBe(2)

      // Fix placeholder -> publish succeeds and bumps versionNum to 3 with fresh updatedAt!
      await writeFile(docPath, '# 核心交付方案 v3\n\n已确认指标：99.95%\n', 'utf8')
      const pub3 = (await publishTool.execute({
        projectId: project.id,
        version: 'v3.0',
        title: 'CI 通过正式发布',
        summary: '所有 CI 规则通过',
        files: [{ localPath: docPath, role: 'primary' }],
      })) as {
        deliverables: Array<{ versionNum?: number; updatedAt?: string }>
        docCiGate: { status: string }
      }
      expect(pub3.docCiGate.status).toBe('passed')
      expect(pub3.deliverables[0]!.versionNum).toBe(3)
      expect(Date.parse(pub3.deliverables[0]!.updatedAt!)).toBeGreaterThan(
        Date.parse(pub2.deliverables[0]!.updatedAt!),
      )
    },
  )
})
