import { mkdtemp, rm, writeFile } from 'node:fs/promises'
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

describe('sig_b632fac8ad11 Round-2 regressions: P1 mixed-batch artifact sync & P2 legacy synthetic versions', () => {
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
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-r2-sort-store-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
    const runtime = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'brg_r2_sort_secret',
      ADMIN_TOKEN: 'adm_r2_sort_secret',
      AUTH_MODE: 'dev_header',
      CONTAINER_RECIPE: 'bid-delivery-v1',
      SSE_POLL_INTERVAL_MS: '60000',
      TRASH_REAPER_INTERVAL_MS: '0',
    })
    cleanups.push(() => runtime.close())
    return { runtime, base: runtime.baseUrl, bridgeToken: 'brg_r2_sort_secret' }
  }

  it(
    'P1: mixed-batch container_publish_deliverables does NOT bump updatedAt or emit SSE for unchanged artifacts, while preserving metadata & file-newer updates',
    { timeout: 30_000 },
    async () => {
      const { runtime, base, bridgeToken } = await bootRuntime()
      const hdr = { 'X-Subject': 'cust_r2_p1' }
      const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-r2-p1-work-'))
      const stageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-r2-p1-stage-'))
      cleanups.push(() => rm(workDir, { recursive: true, force: true }))
      cleanups.push(() => rm(stageDir, { recursive: true, force: true }))

      const createRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '混合批次交付排序验证', workflowMode: 'direct' }),
      })
      expect(createRes.status).toBe(201)
      const { project } = (await createRes.json()) as { project: { id: string } }

      const client = new AgentBridgeClient({ baseUrl: base, token: bridgeToken, agentId: 'agent-r2-p1' })
      const tools = createBridgeTools({ client, heartbeats: new HeartbeatManager(client), workDir })
      const publishTool = tools.find((t) => t.name === 'container_publish_deliverables')!
      const spaceWriteTool = tools.find((t) => t.name === 'container_space_write')!

      const docA = path.join(stageDir, '主技术方案.md')
      const docB = path.join(stageDir, '附件参数表.md')
      await writeFile(docA, '# 主技术方案 v1\n初稿内容。\n', 'utf8')
      await writeFile(docB, '# 附件参数表 v1\n保持不变的附件。\n', 'utf8')

      const pub1 = (await publishTool.execute({
        projectId: project.id,
        version: 'v1.0',
        title: '初稿 v1.0',
        summary: '首次交付两份成果',
        files: [
          { localPath: docA, role: 'primary', artifactSummary: '核心方案初稿' },
          { localPath: docB, role: 'appendix', artifactSummary: '标准参数附件' },
        ],
      })) as {
        deliverables: Array<{ fileId: string }>
        artifacts: Array<{ id: string; fileId: string; updatedAt: string }>
      }
      const fileAId = pub1.deliverables[0]!.fileId
      const fileBId = pub1.deliverables[1]!.fileId

      // Backdate docA (-3d) and docB (-1d) in both sandbox_files and project_artifacts
      await runtime.store.pool.query(
        `UPDATE sandbox_files
         SET created_at = NOW() - INTERVAL '3 days', updated_at = NOW() - INTERVAL '3 days'
         WHERE id = $1`,
        [fileAId],
      )
      await runtime.store.pool.query(
        `UPDATE sandbox_files
         SET created_at = NOW() - INTERVAL '1 day', updated_at = NOW() - INTERVAL '1 day'
         WHERE id = $1`,
        [fileBId],
      )
      await runtime.store.pool.query(
        `UPDATE project_artifacts
         SET created_at = NOW() - INTERVAL '3 days', updated_at = NOW() - INTERVAL '3 days'
         WHERE file_id = $1`,
        [fileAId],
      )
      await runtime.store.pool.query(
        `UPDATE project_artifacts
         SET created_at = NOW() - INTERVAL '1 day', updated_at = NOW() - INTERVAL '1 day'
         WHERE file_id = $1`,
        [fileBId],
      )

      const beforeArts = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}/artifacts`, { headers: hdr })
      ).json()) as { artifacts: Array<{ id: string; fileId: string; updatedAt: string }> }
      const docBBeforeUpdatedAt = beforeArts.artifacts.find((a) => a.fileId === fileBId)!.updatedAt

      // Capture all artifact_upserted SSE events emitted during mixed-batch v2.0 publish
      const sseEvents: Array<{ reason: string; artifact: { fileId: string; updatedAt: string } }> = []
      const sseListener = (payload: { reason: string; artifact: { fileId: string; updatedAt: string } }) => {
        sseEvents.push(payload)
      }
      runtime.store.eventsBus.on(`artifact_upserted:${project.id}`, sseListener)

      // Modify ONLY docA; pass BOTH [docA, docB] in v2.0 (exact P1 repro where docB runs second!)
      await writeFile(docA, '# 主技术方案 v2\n今天刚修改的核心正文。\n', 'utf8')
      const pub2 = (await publishTool.execute({
        projectId: project.id,
        version: 'v2.0',
        title: '修订稿 v2.0',
        summary: '仅更新主技术方案，附件保持原样',
        files: [
          { localPath: docA, role: 'primary', artifactSummary: '核心方案初稿' },
          { localPath: docB, role: 'appendix', artifactSummary: '标准参数附件' },
        ],
      })) as {
        artifacts: Array<{ id: string; fileId: string; updatedAt: string }>
      }

      // 1. Untouched docB MUST keep its exact -1d updatedAt & emit ZERO SSE events!
      const pub2B = pub2.artifacts.find((a) => a.fileId === fileBId)!
      expect(pub2B.updatedAt).toBe(docBBeforeUpdatedAt)
      expect(sseEvents.filter((e) => e.artifact.fileId === fileBId)).toHaveLength(0)

      // 2. Modified docA MUST be #1 in BOTH publish response AND GET /artifacts!
      expect(sseEvents.some((e) => e.artifact.fileId === fileAId && e.reason === 'version_bumped')).toBe(true)
      expect(pub2.artifacts.map((a) => a.fileId)).toEqual([fileAId, fileBId])
      expect(Date.parse(pub2.artifacts[0]!.updatedAt)).toBeGreaterThan(Date.parse(docBBeforeUpdatedAt))

      const afterV2Arts = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}/artifacts`, { headers: hdr })
      ).json()) as { artifacts: Array<{ fileId: string; updatedAt: string }> }
      expect(afterV2Arts.artifacts.map((a) => a.fileId)).toEqual([fileAId, fileBId])
      expect(afterV2Arts.artifacts[1]!.updatedAt).toBe(docBBeforeUpdatedAt)

      // 3. Explicit metadata change on byte-identical docB STILL updates docB's artifact & emits SSE
      sseEvents.length = 0
      const pub3 = (await publishTool.execute({
        projectId: project.id,
        version: 'v2.1',
        title: '更新附件说明',
        summary: '仅更新附件摘要元数据',
        files: [
          { localPath: docA, role: 'primary', artifactSummary: '核心方案初稿' },
          { localPath: docB, role: 'appendix', artifactSummary: '已核对最新参数表（含说明）' },
        ],
      })) as {
        artifacts: Array<{ fileId: string; summary: string; updatedAt: string }>
      }
      expect(sseEvents.map((e) => e.artifact.fileId)).toEqual([fileBId])
      expect(pub3.artifacts[0]!.fileId).toBe(fileBId)
      expect(pub3.artifacts[0]!.summary).toBe('已核对最新参数表（含说明）')
      expect(Date.parse(pub3.artifacts[0]!.updatedAt)).toBeGreaterThan(Date.parse(docBBeforeUpdatedAt))

      // 4. Updating docA via container_space_write (sandbox_files.updated_at > project_artifacts.updated_at)
      //    and then re-publishing catches up project_artifacts(docA) via fileNewer without touching docB!
      const docBAfterV21 = pub3.artifacts[0]!.updatedAt
      sseEvents.length = 0
      const writeRes = (await spaceWriteTool.execute({
        projectId: project.id,
        area: 'deliverables',
        path: '主技术方案.md',
        content: '# 主技术方案 v2.2\n通过空间直写更新正文。\n',
      })) as { file: { id: string } }
      expect(writeRes.file.id).toBe(fileAId)
      const pub4Res = await fetch(`${base}/api/bridge/v1/projects/${project.id}/deliverables`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${bridgeToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          version: 'v2.2',
          title: '空间直写后重新发布',
          summary: '同步空间直写到交付成果',
          files: [
            { fileId: fileBId, role: 'appendix', artifactSummary: '已核对最新参数表（含说明）' },
            { fileId: fileAId, role: 'primary', artifactSummary: '核心方案初稿' },
          ],
        }),
      })
      expect(pub4Res.status).toBe(201)
      const pub4 = (await pub4Res.json()) as {
        artifacts: Array<{ fileId: string; updatedAt: string }>
      }
      expect(sseEvents.map((e) => e.artifact.fileId)).toEqual([fileAId])
      expect(pub4.artifacts.map((a) => a.fileId)).toEqual([fileAId, fileBId])
      expect(pub4.artifacts[1]!.updatedAt).toBe(docBAfterV21)

      runtime.store.eventsBus.off(`artifact_upserted:${project.id}`, sseListener)
    },
  )

  it(
    'P2: legacy synthetic GET /versions returns the 5 NEWEST inputs (not oldest) and sorts prioritized deliverables by updatedAt DESC',
    { timeout: 30_000 },
    async () => {
      const { runtime, base, bridgeToken } = await bootRuntime()
      const hdr = { 'X-Subject': 'cust_r2_p2' }

      // Create a legacy-like project with ONLY 7 inputs/ files (no project_repo_versions, no README, no deliverables)
      const createRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '历史仓库合成版本测试', workflowMode: 'direct' }),
      })
      expect(createRes.status).toBe(201)
      const { project } = (await createRes.json()) as { project: { id: string } }

      // Clear any auto-generated README files to simulate a pure legacy inputs-only project (no repo versions)
      await runtime.store.pool.query(`DELETE FROM sandbox_files WHERE project_id = $1`, [project.id])

      const uploadFile = async (area: 'inputs' | 'deliverables', relPath: string, content: string) => {
        const res = await fetch(`${base}/api/bridge/v1/projects/${project.id}/sandbox/files`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${bridgeToken}`,
            'X-Agent-Id': 'agent-r2-p2',
            'X-Sandbox-Area': area,
            'X-Sandbox-Path': encodeURIComponent(relPath),
            'X-Sandbox-Filename': encodeURIComponent(relPath.split('/').pop()!),
            'X-Sandbox-Mime-Type': relPath.endsWith('.md')
              ? 'text/markdown; charset=utf-8'
              : 'text/plain; charset=utf-8',
          },
          body: content,
        })
        expect([200, 201]).toContain(res.status)
        return ((await res.json()) as { file: { id: string; path: string } }).file
      }

      const fileIds: string[] = []
      for (let i = 1; i <= 7; i += 1) {
        const file = await uploadFile('inputs', `input_${i}.txt`, `Input payload #${i}`)
        fileIds.push(file.id)
        const hoursAgo = 8 - i // input_1 = 7h ago (oldest) ... input_7 = 1h ago (newest)
        await runtime.store.pool.query(
          `UPDATE sandbox_files
           SET created_at = NOW() - ($2 * INTERVAL '1 hour'),
               updated_at = NOW() - ($2 * INTERVAL '1 hour')
           WHERE id = $1`,
          [file.id, hoursAgo],
        )
      }

      // 1. Fallback synthetic versions MUST return the 5 NEWEST inputs [input_7 .. input_3], newest-first!
      const versRes1 = await fetch(`${base}/api/container/v1/projects/${project.id}/versions`, { headers: hdr })
      expect(versRes1.status).toBe(200)
      const vers1 = (await versRes1.json()) as {
        versions: Array<{ id: string; path: string; synthetic?: boolean; createdAt: string }>
      }
      expect(vers1.versions).toHaveLength(5)
      expect(vers1.versions.every((v) => v.synthetic === true)).toBe(true)
      expect(vers1.versions.map((v) => v.path)).toEqual([
        'input_7.txt',
        'input_6.txt',
        'input_5.txt',
        'input_4.txt',
        'input_3.txt',
      ])

      // 2. Updating oldest input_1.txt advances its updated_at -> jumps to #1 in synthetic versions!
      const freshTs = new Date().toISOString()
      await runtime.store.pool.query(
        `UPDATE sandbox_files SET updated_at = $2::timestamptz WHERE id = $1`,
        [fileIds[0]!, freshTs],
      )
      const versRes2 = await fetch(`${base}/api/container/v1/projects/${project.id}/versions`, { headers: hdr })
      const vers2 = (await versRes2.json()) as {
        versions: Array<{ path: string; createdAt: string }>
      }
      expect(vers2.versions.map((v) => v.path)).toEqual([
        'input_1.txt',
        'input_7.txt',
        'input_6.txt',
        'input_5.txt',
        'input_4.txt',
      ])
      expect(Date.parse(vers2.versions[0]!.createdAt)).toBe(Date.parse(freshTs))

      // 3. Prioritized branch (legacy deliverables without project_repo_versions) sorts by updatedAt DESC!
      const oldFile = await uploadFile(
        'deliverables',
        'old_created_fresh_updated.md',
        '# Old Created Fresh Updated',
      )
      const midFile = await uploadFile(
        'deliverables',
        'newer_created_older_updated.md',
        '# Newer Created Older Updated',
      )
      await runtime.store.pool.query(
        `UPDATE sandbox_files
         SET created_at = NOW() - INTERVAL '5 days', updated_at = NOW()
         WHERE id = $1`,
        [oldFile.id],
      )
      await runtime.store.pool.query(
        `UPDATE sandbox_files
         SET created_at = NOW() - INTERVAL '1 day', updated_at = NOW() - INTERVAL '1 day'
         WHERE id = $1`,
        [midFile.id],
      )

      const versRes3 = await fetch(`${base}/api/container/v1/projects/${project.id}/versions`, { headers: hdr })
      const vers3 = (await versRes3.json()) as {
        versions: Array<{ path: string; synthetic?: boolean }>
      }
      expect(vers3.versions.map((v) => v.path)).toEqual([
        'old_created_fresh_updated.md',
        'newer_created_older_updated.md',
      ])
    },
  )
})
