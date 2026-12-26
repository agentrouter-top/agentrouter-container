import { createHash } from 'node:crypto'
import { access, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AgentBridgeClient,
  AgentWatchDaemon,
  HeartbeatManager,
  createBridgeTools,
  syncProjectSandbox,
  type WatchConfig,
} from '@agentrouter-top/agent-bridge'
import { startContainerRuntime } from '../server/index.ts'
// @ts-expect-error Untyped browser ESM viewer module
import { createDraftAndToolbarController } from '../web/modules/viewers/doc-canvas/draft-autosave-export.js'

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

function sha256(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex')
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p)
    return true
  } catch {
    return false
  }
}

describe('PR #96: Git-Like In-Place Deliverable Versioning & Same-SHA256 file_updated Guard (sig_0262b96db149)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function bootRuntime(extraEnv: Record<string, string> = {}) {
    const prevPoolMax = process.env.PG_POOL_MAX
    process.env.PG_POOL_MAX = '1'
    cleanups.push(async () => {
      if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
      else process.env.PG_POOL_MAX = prevPoolMax
    })
    const db = await createIsolatedDb()
    cleanups.push(() => db.close())
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-pr96-store-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
    const runtime = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'brg_pr96_secret',
      ADMIN_TOKEN: 'adm_pr96_secret',
      AUTH_MODE: 'dev_header',
      CONTAINER_RECIPE: 'bid-delivery-v1',
      SSE_POLL_INTERVAL_MS: '60000',
      TRASH_REAPER_INTERVAL_MS: '0',
      ...extraEnv,
    })
    cleanups.push(() => runtime.close())
    return { runtime, storageDir, base: runtime.baseUrl, bridgeToken: 'brg_pr96_secret' }
  }

  it(
    '1. container_publish_deliverables iterates v1.0 -> v2.0 -> v3.0 in place with zero vX.Y/ folders, preserves sandbox_file_versions for rollback, and syncProjectSandbox mirrors cleanly',
    { timeout: 30_000 },
    async () => {
      const { base, bridgeToken } = await bootRuntime()
      const hdr = { 'X-Subject': 'cust_pr96_inplace' }
      const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-pr96-work-'))
      cleanups.push(() => rm(workDir, { recursive: true, force: true }))

      const createRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '原地版本化工程', workflowMode: 'direct' }),
      })
      expect(createRes.status).toBe(201)
      const { project } = (await createRes.json()) as { project: { id: string } }

      const client = new AgentBridgeClient({
        baseUrl: base,
        token: bridgeToken,
        agentId: 'agent-pr96-pub',
      })
      const tools = createBridgeTools({
        client,
        heartbeats: new HeartbeatManager(client),
        workDir,
      })
      const publishTool = tools.find((t) => t.name === 'container_publish_deliverables')!

      const localStage = await mkdtemp(path.join(os.tmpdir(), 'ar-pr96-stage-'))
      cleanups.push(() => rm(localStage, { recursive: true, force: true }))
      const rootDocLocal = path.join(localStage, '可行性研究报告.md')
      const subDocLocal = path.join(localStage, '技术标方案.md')

      const v1Root = '# 可行性研究报告 v1.0\n\n初稿内容。\n'
      const v2Root = '# 可行性研究报告 v2.0\n\n补充算力测算与投资回收期。\n'
      const v3Root = '# 可行性研究报告 v3.0\n\n正式送审定稿。\n'
      const v1Sub = '# 技术标方案 v1.0\n'
      const v2Sub = '# 技术标方案 v2.0\n'

      // Publish v1.0 (root + explicit clean subfolder)
      await writeFile(rootDocLocal, v1Root, 'utf8')
      await writeFile(subDocLocal, v1Sub, 'utf8')
      const pub1 = (await publishTool.execute({
        projectId: project.id,
        version: 'v1.0',
        title: '初稿 v1.0',
        summary: '发布 v1.0 初稿',
        files: [
          { localPath: rootDocLocal, role: 'primary' },
          { localPath: subDocLocal, relativePath: '正式送审正件/技术标方案.md', role: 'appendix' },
        ],
      })) as { deliverables: Array<{ fileId: string; path: string; filename: string }> }
      expect(pub1.deliverables).toHaveLength(2)
      const rootFileId = pub1.deliverables[0]!.fileId
      const subFileId = pub1.deliverables[1]!.fileId
      expect(pub1.deliverables[0]!.path).toBe('可行性研究报告.md')
      expect(pub1.deliverables[1]!.path).toBe('正式送审正件/技术标方案.md')

      // Sync v1.0 locally
      const sync1 = await syncProjectSandbox(client, project.id, workDir)
      const localRootMirror = path.join(sync1.sandboxDir, 'deliverables', '可行性研究报告.md')
      const localSubMirror = path.join(sync1.sandboxDir, 'deliverables', '正式送审正件', '技术标方案.md')
      expect(await readFile(localRootMirror, 'utf8')).toBe(v1Root)
      expect(await readFile(localSubMirror, 'utf8')).toBe(v1Sub)

      // Publish v2.0 -> SAME fileIds, versionNum=2, sandbox_file_versions has v1.0
      await writeFile(rootDocLocal, v2Root, 'utf8')
      await writeFile(subDocLocal, v2Sub, 'utf8')
      const pub2 = (await publishTool.execute({
        projectId: project.id,
        version: 'v2.0',
        title: '修订稿 v2.0',
        summary: '发布 v2.0 修订稿',
        files: [
          { localPath: rootDocLocal, role: 'primary' },
          { localPath: subDocLocal, relativePath: '正式送审正件/技术标方案.md', role: 'appendix' },
        ],
      })) as { deliverables: Array<{ fileId: string; path: string }> }
      expect(pub2.deliverables[0]!.fileId).toBe(rootFileId)
      expect(pub2.deliverables[1]!.fileId).toBe(subFileId)

      // Publish v3.0 (root changed; sub unchanged -> sub stays v2.0 no-op!)
      await writeFile(rootDocLocal, v3Root, 'utf8')
      const pub3 = (await publishTool.execute({
        projectId: project.id,
        version: 'v3.0',
        title: '定稿 v3.0',
        summary: '发布 v3.0 定稿',
        files: [
          { localPath: rootDocLocal, role: 'primary' },
          { localPath: subDocLocal, relativePath: '正式送审正件/技术标方案.md', role: 'appendix' },
        ],
      })) as { deliverables: Array<{ fileId: string; path: string }> }
      expect(pub3.deliverables[0]!.fileId).toBe(rootFileId)
      expect(pub3.deliverables[1]!.fileId).toBe(subFileId)

      // Verify project file list has ONLY 2 active files, ZERO v1.0/ v2.0/ v3.0/ folders!
      const filesRes = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}/files`, { headers: hdr })
      ).json()) as {
        files: Array<{
          id: string
          path: string
          version: string
          versionNum: number
          versionCount: number
          sha256: string
        }>
      }
      expect(filesRes.files).toHaveLength(2)
      for (const f of filesRes.files) {
        expect(f.path).not.toMatch(/^v\d+\.\d+\//i)
      }
      const rootMeta = filesRes.files.find((f) => f.id === rootFileId)!
      expect(rootMeta).toMatchObject({
        id: rootFileId,
        path: '可行性研究报告.md',
        version: 'v3.0',
        versionNum: 3,
        versionCount: 3,
        sha256: sha256(v3Root),
      })
      const subMeta = filesRes.files.find((f) => f.id === subFileId)!
      expect(subMeta.versionNum).toBe(2) // unchanged in v3.0 publish -> NOT bumped to 3!

      // Verify sandbox_file_versions has 2 snapshots (v2.0, v1.0) and rollback to v1.0 works!
      const versRes = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}/files/${rootFileId}/versions`, {
          headers: hdr,
        })
      ).json()) as {
        currentVersionNum: number
        versions: Array<{ id: string; versionNum: number; versionLabel: string; sha256: string; isCurrent?: boolean }>
      }
      expect(versRes.currentVersionNum).toBe(3)
      expect(versRes.versions.map((v) => ({ num: v.versionNum, label: v.versionLabel }))).toEqual([
        { num: 3, label: 'v3.0' },
        { num: 2, label: 'v2.0' },
        { num: 1, label: 'v1.0' },
      ])

      // Verify file_updated SSE events emitted on v2 & v3 upgrades (with operation: 'replaced')
      const evtsPage = await client.getEvents(project.id, { afterSeq: 0, limit: 100 })
      const rootFileUpdatedEvts = evtsPage.events.filter(
        (e) => e.payload.kind === 'file_updated' && e.payload.fileId === rootFileId,
      )
      expect(rootFileUpdatedEvts).toHaveLength(2)
      expect(rootFileUpdatedEvts[0]!.payload).toMatchObject({
        kind: 'file_updated',
        fileId: rootFileId,
        previousVersion: 'v1.0',
        version: 'v2.0',
        versionNum: 2,
        operation: 'replaced',
      })
      expect(rootFileUpdatedEvts[1]!.payload).toMatchObject({
        kind: 'file_updated',
        fileId: rootFileId,
        previousVersion: 'v2.0',
        version: 'v3.0',
        versionNum: 3,
        operation: 'replaced',
      })

      // syncProjectSandbox mirrors updated v3.0 bytes cleanly in place with ZERO vX.Y/ folders!
      const sync3 = await syncProjectSandbox(client, project.id, workDir)
      expect(sync3.downloaded.map((d) => d.fileId).sort()).toEqual([rootFileId, subFileId].sort())
      expect(await readFile(localRootMirror, 'utf8')).toBe(v3Root)
      expect(await readFile(localSubMirror, 'utf8')).toBe(v2Sub)
      const delivDirEntries = await readdir(path.join(sync3.sandboxDir, 'deliverables'))
      expect(delivDirEntries.sort()).toEqual(['可行性研究报告.md', '正式送审正件'].sort())

      // Re-sync with unchanged bytes -> 0 downloads!
      const sync4 = await syncProjectSandbox(client, project.id, workDir)
      expect(sync4.downloaded).toHaveLength(0)

      // Rollback root file to v1.0 -> creates v4 with exact v1.0 bytes while keeping v3.0 archived!
      const v1Snap = versRes.versions.find((v) => v.versionNum === 1)!
      const rbRes = await fetch(
        `${base}/api/container/v1/projects/${project.id}/files/${rootFileId}/versions/${v1Snap.id}/rollback`,
        { method: 'POST', headers: hdr },
      )
      expect(rbRes.status).toBe(201)
      const rbJson = (await rbRes.json()) as { file: { id: string; versionNum: number; sha256: string }; newVersionNum: number }
      expect(rbJson.file.id).toBe(rootFileId)
      expect(rbJson.newVersionNum).toBe(4)
      expect(rbJson.file.sha256).toBe(sha256(v1Root))
      const dlRolled = await fetch(`${base}/api/container/v1/projects/${project.id}/files/${rootFileId}/download`, { headers: hdr })
      expect(await dlRolled.text()).toBe(v1Root)
    },
  )

  it(
    '2. sig_0262b96db149 guard: identical-sha256 saves/replaces/writes emit 0 file_updated events, keep version_num unchanged, clean temp blobs, and NEVER wake Watch Frontdesk',
    { timeout: 30_000 },
    async () => {
      const { runtime, storageDir, base, bridgeToken } = await bootRuntime()
      const hdr = { 'X-Subject': 'cust_pr96_noop' }
      const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-pr96-watch-'))
      cleanups.push(() => rm(workDir, { recursive: true, force: true }))

      const { project } = (await (
        await fetch(`${base}/api/container/v1/projects`, {
          method: 'POST',
          headers: { ...hdr, 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'No-Op Wakeup Guard Project', workflowMode: 'direct' }),
        })
      ).json()) as { project: { id: string } }

      const client = new AgentBridgeClient({
        baseUrl: base,
        token: bridgeToken,
        agentId: 'agent-pr96-noop',
      })

      // Seed deliverable + working + input files
      const delivBody = '# 核心方案\n\n稳定内容正文。\n'
      const workBody = '# 工作草稿\n\n草稿内容。\n'
      const inputBody = '原始材料文本'

      const delivUp = await client.uploadFile(project.id, {
        area: 'deliverables',
        path: '核心方案.md',
        filename: '核心方案.md',
        mimeType: 'text/markdown; charset=utf-8',
        version: 'v1.0',
        data: Buffer.from(delivBody, 'utf8'),
      })
      const workWrite = await client.writeSpaceFileText(project.id, {
        area: 'working',
        path: 'notes/draft.md',
        content: workBody,
      })
      const inputUpRes = await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: {
          ...hdr,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': encodeURIComponent('资料/参考.txt'),
          'X-Sandbox-Filename': encodeURIComponent('参考.txt'),
          'X-Sandbox-Mime-Type': 'text/plain; charset=utf-8',
          'X-Sandbox-Bucket': 'input',
        },
        body: Buffer.from(inputBody, 'utf8'),
      })
      expect(inputUpRes.status).toBe(201)
      const { file: inputFile } = (await inputUpRes.json()) as { file: { id: string; sha256: string } }

      // Boot Watch daemon & complete initial turn so Frontdesk is idle
      let frontdeskRuns = 0
      const watchCfg: WatchConfig = {
        url: base,
        token: bridgeToken,
        agentId: 'watch-pr96-noop',
        workDir,
        runner: 'custom',
        mode: 'dual',
        workspaceMode: 'cloud_mcp',
        pollIntervalMs: 1_000,
        leaseTtlSeconds: 120,
        once: true,
        maxConcurrentRuns: 1,
        maxConcurrentFrontdesk: 1,
        maxConcurrentWorkers: 1,
        runTimeoutMs: 30_000,
        frontdeskTimeoutMs: 30_000,
        agySkipPermissions: true,
        agyNoServer: true,
        useServer: false,
        useSse: false,
        smartStartupSeed: false,
        emitCoordinatorReceipts: false,
        logFile: '',
      }
      const daemon = new AgentWatchDaemon({
        config: watchCfg,
        logToStdout: false,
        runnerExecutor: async () => {
          frontdeskRuns += 1
          return { exitCode: 0, conversationId: 'conv_pr96_1', durationMs: 5 }
        },
      })
      cleanups.push(() => daemon.stop())

      await daemon.pollOnce({ waitForRuns: true })
      expect(frontdeskRuns).toBe(1)

      const evtsBefore = (await client.getEvents(project.id, { afterSeq: 0, limit: 200 })).events
      const countFileUpdated = (evts: typeof evtsBefore) =>
        evts.filter((e) => e.payload.kind === 'file_updated').length
      const initialFileUpdatedCount = countFileUpdated(evtsBefore)

      const countStorageFiles = async (dir: string): Promise<number> => {
        let total = 0
        for (const ent of await readdir(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name)
          if (ent.isDirectory()) total += await countStorageFiles(full)
          else total += 1
        }
        return total
      }
      const blobCountBefore = await countStorageFiles(storageDir)

      // A. Agent re-uploads identical bytes to deliverables -> 200 unchanged:true, 0 file_updated, 0 leaked blobs
      const reUpRes = await fetch(`${base}/api/bridge/v1/projects/${project.id}/sandbox/files`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${bridgeToken}`,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Area': 'deliverables',
          'X-Sandbox-Path': encodeURIComponent('核心方案.md'),
          'X-Sandbox-Filename': encodeURIComponent('核心方案.md'),
          'X-Sandbox-Mime-Type': 'text/markdown; charset=utf-8',
          'X-Sandbox-Version': 'v1.0',
        },
        body: Buffer.from(delivBody, 'utf8'),
      })
      expect(reUpRes.status).toBe(200)
      const reUpJson = (await reUpRes.json()) as { file: { id: string; versionNum?: number }; unchanged?: boolean }
      expect(reUpJson.unchanged).toBe(true)
      expect(reUpJson.file.id).toBe(delivUp.file.id)
      expect(reUpJson.file.versionNum).toBe(1)

      // B. Cloud-text PUT /space/files with identical bytes (deliverables + working) & no-op PATCH
      const noopWriteDeliv = await client.writeSpaceFileText(project.id, {
        area: 'deliverables',
        path: '核心方案.md',
        content: delivBody,
      })
      expect(noopWriteDeliv.unchanged).toBe(true)
      expect(noopWriteDeliv.event).toBeNull()

      const noopWriteWork = await client.writeSpaceFileText(project.id, {
        area: 'working',
        path: 'notes/draft.md',
        content: workBody,
      })
      expect(noopWriteWork.unchanged).toBe(true)
      expect(noopWriteWork.event).toBeNull()

      const noopPatchWork = await client.patchSpaceFileText(project.id, workWrite.file.id, {
        edits: [{ target: '草稿内容', replacement: '草稿内容' }],
      })
      expect(noopPatchWork.unchanged).toBe(true)
      expect(noopPatchWork.event).toBeNull()

      // C. Customer PUT /files/:id (saveWorkingDraftFile) with identical bytes on working & deliverables
      const putWorkNoop = await fetch(
        `${base}/api/container/v1/projects/${project.id}/files/${workWrite.file.id}`,
        {
          method: 'PUT',
          headers: { ...hdr, 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: workBody, expectedSha256: workWrite.file.sha256 }),
        },
      )
      expect(putWorkNoop.status).toBe(200)
      expect(((await putWorkNoop.json()) as { unchanged?: boolean }).unchanged).toBe(true)

      const putDelivNoop = await fetch(
        `${base}/api/container/v1/projects/${project.id}/files/${delivUp.file.id}`,
        {
          method: 'PUT',
          headers: { ...hdr, 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: delivBody, expectedSha256: delivUp.file.sha256 }),
        },
      )
      expect(putDelivNoop.status).toBe(200)
      const putDelivJson = (await putDelivNoop.json()) as { file: { id: string }; forkedFromArea: string | null; unchanged?: boolean }
      expect(putDelivJson.unchanged).toBe(true)
      expect(putDelivJson.forkedFromArea).toBeNull()
      expect(putDelivJson.file.id).toBe(delivUp.file.id)

      // D. Customer POST /files/:id/replace AND POST /files (collision=replace) with identical bytes!
      const repNoop1 = await fetch(
        `${base}/api/container/v1/projects/${project.id}/files/${inputFile.id}/replace`,
        {
          method: 'POST',
          headers: { ...hdr, 'Content-Type': 'application/octet-stream', 'X-Sandbox-Mime-Type': 'text/plain; charset=utf-8' },
          body: Buffer.from(inputBody, 'utf8'),
        },
      )
      expect(repNoop1.status).toBe(200)
      const repNoop1Json = (await repNoop1.json()) as {
        file: { versionNum: number }
        previousVersion: unknown
        unchanged?: boolean
      }
      expect(repNoop1Json.unchanged).toBe(true)
      expect(repNoop1Json.previousVersion).toBeNull()
      expect(repNoop1Json.file.versionNum).toBe(1)

      const repNoop2 = await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: {
          ...hdr,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': encodeURIComponent('资料/参考.txt'),
          'X-Sandbox-Filename': encodeURIComponent('参考.txt'),
          'X-Sandbox-Mime-Type': 'text/plain; charset=utf-8',
          'X-Sandbox-Bucket': 'input',
          'X-Sandbox-Collision': 'replace',
        },
        body: Buffer.from(inputBody, 'utf8'),
      })
      expect(repNoop2.status).toBe(200)
      expect(((await repNoop2.json()) as { unchanged?: boolean }).unchanged).toBe(true)

      // Assert ZERO new file_updated events, ZERO sandbox_file_versions rows, ZERO leaked blobs, ZERO Watch wakeups!
      const evtsAfter = (await client.getEvents(project.id, { afterSeq: 0, limit: 200 })).events
      expect(countFileUpdated(evtsAfter)).toBe(initialFileUpdatedCount)

      const verRows = await runtime.store.pool.query(
        `SELECT COUNT(*)::int AS cnt FROM sandbox_file_versions WHERE project_id = $1`,
        [project.id],
      )
      expect(verRows.rows[0]!.cnt).toBe(0)
      expect(await countStorageFiles(storageDir)).toBe(blobCountBefore)

      await daemon.pollOnce({ waitForRuns: true })
      expect(frontdeskRuns).toBe(1) // STILL 1 — Watch Frontdesk was NOT woken!

      // Cloud-text PUT /space/files on deliverables with genuinely NEW bytes DOES version in place & archive v1.0!
      const delivBodyV2 = '# 核心方案 v2.0\n\n新增高可用架构细节。\n'
      const writeV2 = await client.writeSpaceFileText(project.id, {
        area: 'deliverables',
        path: '核心方案.md',
        version: 'v2.0',
        content: delivBodyV2,
      })
      expect(writeV2.created).toBe(false)
      expect(writeV2.unchanged).toBeUndefined()
      expect(writeV2.file.id).toBe(delivUp.file.id)
      expect(writeV2.file.versionNum).toBe(2)
      expect(writeV2.event?.payload.kind).toBe('file_updated')

      const delivVers = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}/files/${delivUp.file.id}/versions`, {
          headers: hdr,
        })
      ).json()) as { versions: Array<{ versionNum: number; versionLabel: string }> }
      expect(delivVers.versions.map((v) => v.versionNum)).toEqual([2, 1])
    },
  )

  it(
    '3. enforces storage quota delta on in-place deliverable upgrade (succeeds when delta fits, 413 when oversized), protects pinned README.md, and enforces closed-project guards',
    { timeout: 30_000 },
    async () => {
      const { runtime, base, bridgeToken } = await bootRuntime({
        MAX_PROJECT_STORAGE_BYTES: '1500',
      })
      const hdr = { 'X-Subject': 'cust_pr96_quota' }
      const brgHdr = { Authorization: `Bearer ${bridgeToken}` }

      const createRes = await fetch(`${base}/api/projects`, {
        method: 'POST',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '配额与保护测试', workflowMode: 'direct', initReadme: true }),
      })
      expect(createRes.status).toBe(201)
      const { project, readme } = (await createRes.json()) as {
        project: { id: string }
        readme: { fileId: string }
      }

      // Pinned README.md protection: agent POST /sandbox/files cannot overwrite existing deliverables/README.md
      const hijackReadme = await fetch(`${base}/api/bridge/v1/projects/${project.id}/sandbox/files`, {
        method: 'POST',
        headers: {
          ...brgHdr,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Area': 'deliverables',
          'X-Sandbox-Path': 'README.md',
          'X-Sandbox-Filename': 'README.md',
        },
        body: Buffer.from('# Hijacked README', 'utf8'),
      })
      expect(hijackReadme.status).toBe(400)
      expect(((await hijackReadme.json()) as { error: { code: string } }).error.code).toBe('cannot_replace_readme')

      // Check current active usage (starter README.md bytes)
      const initFiles = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}/files`, { headers: hdr })
      ).json()) as { files: Array<{ id: string; bytes: number }> }
      const readmeBytes = initFiles.files.find((f) => f.id === readme.fileId)!.bytes
      const budget = 1500 - readmeBytes
      expect(budget).toBeGreaterThan(400)

      // Upload deliverable using 60% of remaining budget
      const sizeV1 = Math.floor(budget * 0.6)
      const up1 = await fetch(`${base}/api/bridge/v1/projects/${project.id}/sandbox/files`, {
        method: 'POST',
        headers: {
          ...brgHdr,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Area': 'deliverables',
          'X-Sandbox-Path': 'report.bin',
          'X-Sandbox-Filename': 'report.bin',
          'X-Sandbox-Version': 'v1.0',
        },
        body: Buffer.alloc(sizeV1, 0x41),
      })
      expect(up1.status).toBe(201)
      const { file: f1 } = (await up1.json()) as { file: { id: string } }

      // In-place upgrade to 95% of remaining budget (naive sum 60%+95%=155% > 100%, but net delta 95% <= 100% -> SUCCEEDS!)
      const sizeV2 = Math.floor(budget * 0.95)
      const up2 = await fetch(`${base}/api/bridge/v1/projects/${project.id}/sandbox/files`, {
        method: 'POST',
        headers: {
          ...brgHdr,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Area': 'deliverables',
          'X-Sandbox-Path': 'report.bin',
          'X-Sandbox-Filename': 'report.bin',
          'X-Sandbox-Version': 'v2.0',
        },
        body: Buffer.alloc(sizeV2, 0x42),
      })
      expect(up2.status).toBe(200)
      const up2Json = (await up2.json()) as { file: { id: string; versionNum: number; bytes: number } }
      expect(up2Json.file.id).toBe(f1.id)
      expect(up2Json.file.versionNum).toBe(2)
      expect(up2Json.file.bytes).toBe(sizeV2)

      // Oversized in-place upgrade (budget + 100 bytes > 1500) -> 413 project_storage_quota_exceeded!
      const upOver = await fetch(`${base}/api/bridge/v1/projects/${project.id}/sandbox/files`, {
        method: 'POST',
        headers: {
          ...brgHdr,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Area': 'deliverables',
          'X-Sandbox-Path': 'report.bin',
          'X-Sandbox-Filename': 'report.bin',
          'X-Sandbox-Version': 'v3.0',
        },
        body: Buffer.alloc(budget + 100, 0x43),
      })
      expect(upOver.status).toBe(413)
      expect(((await upOver.json()) as { error: { code: string } }).error.code).toBe(
        'project_storage_quota_exceeded',
      )

      // Closed-project guard: completed project rejects agent deliverable upload with 409 project_closed
      await runtime.store.pool.query(`UPDATE projects SET status = 'completed' WHERE id = $1`, [
        project.id,
      ])
      const upClosed = await fetch(`${base}/api/bridge/v1/projects/${project.id}/sandbox/files`, {
        method: 'POST',
        headers: {
          ...brgHdr,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Area': 'deliverables',
          'X-Sandbox-Path': 'report.bin',
          'X-Sandbox-Filename': 'report.bin',
          'X-Sandbox-Version': 'v3.0',
        },
        body: Buffer.alloc(10, 0x44),
      })
      expect(upClosed.status).toBe(409)
      expect(((await upClosed.json()) as { error: { code: string } }).error.code).toBe('project_closed')
    },
  )

  it('4. frontend draft-autosave-export skips redundant PUT calls on non-docChanged updates, reverted edits, and unmodified doc-switch flushes', async () => {
    vi.useFakeTimers()
    try {
      const makeStubEl = () => {
        const classes = new Set<string>()
        const listeners = new Map<string, Array<(e?: unknown) => void>>()
        return {
          id: '',
          textContent: '',
          disabled: false,
          href: '',
          className: '',
          style: {},
          classList: {
            add: (...c: string[]) => c.forEach((x) => classes.add(x)),
            remove: (...c: string[]) => c.forEach((x) => classes.delete(x)),
            toggle: (c: string, v?: boolean) => (v ? classes.add(c) : classes.delete(c)),
            contains: (c: string) => classes.has(c),
          },
          addEventListener: (t: string, fn: (e?: unknown) => void) => {
            const list = listeners.get(t) ?? []
            list.push(fn)
            listeners.set(t, list)
          },
          append: () => {},
          appendChild: () => {},
          insertBefore: () => {},
          querySelector: () => null,
          setAttribute: () => {},
          remove: () => {},
        }
      }

      const prevDoc = globalThis.document
      ;(globalThis as unknown as { document: unknown }).document = {
        createElement: () => makeStubEl(),
        createElementNS: () => makeStubEl(),
        body: makeStubEl(),
      }
      cleanups.push(async () => {
        ;(globalThis as unknown as { document: unknown }).document = prevDoc
      })

      let currentHtml = '<p>原始正文</p>'
      const updateHandlers: Array<(arg?: { transaction?: { docChanged?: boolean } }) => void> = []
      const fakeEditor = {
        getHTML: () => currentHtml,
        on: (evt: string, fn: (arg?: { transaction?: { docChanged?: boolean } }) => void) => {
          if (evt === 'update') updateHandlers.push(fn)
        },
      }
      const saveDraftFile = vi.fn(async ({ content }: { content: string }) => ({
        file: { id: 'fil_doc_1', sha256: sha256(content) },
        forkedFromArea: null,
      }))

      const ctrl = createDraftAndToolbarController({
        ctx: {
          file: { id: 'fil_doc_1', filename: '方案.md', sha256: sha256('原始正文') },
          saveDraftFile,
          getDocxExportUrl: () => '/export',
          getDownloadUrl: () => '/dl',
          showToast: vi.fn(),
        },
        bundle: {
          diffLines: () => [],
          diffWords: () => [],
          htmlToGfmMarkdown: (h: string) => h.replace(/<\/?p>/g, ''),
        },
        editor: fakeEditor,
        editorHost: makeStubEl(),
        paper: makeStubEl(),
        diffHost: makeStubEl(),
        actionsEl: makeStubEl(),
        tocBtn: makeStubEl(),
        isReadOnly: false,
        isSharedReadOnly: false,
        initialRawText: '原始正文',
        initialFileSha256: sha256('原始正文'),
        updatePaperMeta: () => {},
        rebuildToc: () => {},
        syncTocVisibility: () => {},
        getPopoverCtrl: () => null,
        getStatusCardCtrl: () => null,
        stripDiffBoilerplateComments: (s: string) => s,
        cleanDiffRaw: (s: string) => s,
        onSyncExportLinks: () => {},
      })

      // 1) Non-docChanged ProseMirror plugin transaction -> MUST NOT mark dirty or save!
      for (const h of updateHandlers) h({ transaction: { docChanged: false } })
      await vi.advanceTimersByTimeAsync(5000)
      expect(ctrl.hasUnsavedChanges()).toBe(false)
      expect(saveDraftFile).toHaveBeenCalledTimes(0)

      // 2) Doc-switch flush when unmodified -> 0 network PUTs!
      expect(await ctrl.flushPendingDraft()).toBe(true)
      expect(await ctrl.handleSaveDraft()).toMatchObject({ ok: true, skipped: true })
      expect(saveDraftFile).toHaveBeenCalledTimes(0)

      // 3) User types then reverts before debounce fires -> cancels timer, 0 network PUTs!
      currentHtml = '<p>临时改动</p>'
      for (const h of updateHandlers) h({ transaction: { docChanged: true } })
      expect(ctrl.hasUnsavedChanges()).toBe(true)
      currentHtml = '<p>原始正文</p>'
      for (const h of updateHandlers) h({ transaction: { docChanged: true } })
      expect(ctrl.hasUnsavedChanges()).toBe(false)
      await vi.advanceTimersByTimeAsync(5000)
      expect(saveDraftFile).toHaveBeenCalledTimes(0)

      // 4) Genuine edit -> saves ONCE, then subsequent doc-switch flush makes 0 extra PUTs!
      currentHtml = '<p>真正修改后的正文</p>'
      for (const h of updateHandlers) h({ transaction: { docChanged: true } })
      await vi.advanceTimersByTimeAsync(2000)
      expect(saveDraftFile).toHaveBeenCalledTimes(1)
      expect(await ctrl.flushPendingDraft()).toBe(true)
      expect(saveDraftFile).toHaveBeenCalledTimes(1)

      ctrl.destroy()
      expect(await exists(os.tmpdir())).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})
