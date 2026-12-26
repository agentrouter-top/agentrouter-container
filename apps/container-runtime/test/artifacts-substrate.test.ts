import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import JSZip from 'jszip'
import { afterEach, describe, expect, it } from 'vitest'
import { AuthService } from '../server/auth.ts'
import { loadRuntimeConfig } from '../server/config.ts'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import { createContainerRuntimeServer } from '../server/http.ts'
import { SandboxStorage } from '../server/storage.ts'
import { ContainerStore } from '../server/store.ts'
import { sanitizeZipEntryName } from '../server/domains/artifacts/zip-pack.ts'

interface RuntimeHarness {
  baseUrl: string
  bridgeToken: string
  store: ContainerStore
  cleanup: () => Promise<void>
}

async function createRuntimeHarness(envOverrides: Record<string, string> = {}): Promise<RuntimeHarness> {
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const rawConn = socketServer.getServerConn()
  const port = rawConn.match(/:(\d+)$/)?.[1]
  if (!port) throw new Error(`Unexpected PGLiteSocketServer conn: ${rawConn}`)
  const databaseUrl = `postgres://postgres@127.0.0.1:${port}/postgres`

  const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-art-sub-'))
  const bridgeToken = 'ar_brg_art_sub_test'
  const config = loadRuntimeConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    DATABASE_URL: databaseUrl,
    STORAGE_DIR: storageDir,
    BRIDGE_TOKEN: bridgeToken,
    AUTH_MODE: 'dev_header',
    AI_ACCESS_GATE_MODE: 'open',
    SSE_POLL_INTERVAL_MS: '60',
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
  const auth = new AuthService(config)
  const srv = createContainerRuntimeServer({ config, store, auth })
  const baseUrl = await srv.start()

  return {
    baseUrl,
    bridgeToken,
    store,
    cleanup: async () => {
      await srv.stop({ maxDrainMs: 200 }).catch(() => {})
      await pool.end().catch(() => {})
      await socketServer.stop().catch(() => {})
      await pglite.close().catch(() => {})
      await rm(storageDir, { recursive: true, force: true }).catch(() => {})
    },
  }
}

async function uploadBridgeFile(
  baseUrl: string,
  bridgeToken: string,
  projectId: string,
  opts: {
    area?: 'inputs' | 'working' | 'deliverables'
    relPath: string
    filename?: string
    mimeType?: string
    version?: string
    content: string | Buffer
  },
) {
  const filename = opts.filename ?? opts.relPath.split('/').pop()!
  const res = await fetch(`${baseUrl}/api/bridge/v1/projects/${encodeURIComponent(projectId)}/sandbox/files`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bridgeToken}`,
      'X-Agent-Id': 'agent_test',
      'X-Sandbox-Area': opts.area ?? 'deliverables',
      'X-Sandbox-Path': encodeURIComponent(opts.relPath),
      'X-Sandbox-Filename': encodeURIComponent(filename),
      'X-Sandbox-Mime-Type': opts.mimeType ?? 'application/octet-stream',
      ...(opts.version ? { 'X-Sandbox-Version': encodeURIComponent(opts.version) } : {}),
    },
    body: typeof opts.content === 'string' ? opts.content : new Uint8Array(opts.content),
  })
  const json = (await res.json()) as { file: { id: string; versionNum?: number; sha256: string }; unchanged?: boolean }
  return { status: res.status, json }
}

describe('Artifact Substrate Lifecycle, PR #96 Versioning, ZIP Streaming & SSE', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    delete process.env.ARTIFACT_PACK_MAX_BYTES
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => {})
    }
  })

  it('preserves stable art_... ID across PR #96 v1->v2->v4 upgrades, rename/move/rollback/trash/restore/purge with 0 500s', async () => {
    const h = await createRuntimeHarness()
    cleanups.push(h.cleanup)

    const custHeaders = { 'Content-Type': 'application/json', 'X-Subject': 'usr_owner' }
    const bridgeHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${h.bridgeToken}`, 'X-Agent-Id': 'agent_test' }

    const createRes = await fetch(`${h.baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: custHeaders,
      body: JSON.stringify({ title: '智慧政务云一期' }),
    })
    expect(createRes.status).toBe(201)
    const { project } = (await createRes.json()) as { project: { id: string } }
    const pid = project.id

    // 1. Upload deliverable v1 and publish -> auto-upserts official artifact
    const upV1 = await uploadBridgeFile(h.baseUrl, h.bridgeToken, pid, {
      relPath: '智慧政务云可研报告.md',
      mimeType: 'text/markdown; charset=utf-8',
      version: 'v1',
      content: '# 可研报告 v1 内容',
    })
    expect(upV1.status).toBe(201)
    const fileId = upV1.json.file.id

    const pubRes = await fetch(`${h.baseUrl}/api/bridge/v1/projects/${pid}/deliverables`, {
      method: 'POST',
      headers: bridgeHeaders,
      body: JSON.stringify({
        version: 'v1',
        title: '首版交付',
        summary: '可研报告首版',
        files: [{ fileId, artifactSummary: '核心可研报告正式正件' }],
      }),
    })
    expect(pubRes.status).toBe(201)
    const pubJson = (await pubRes.json()) as { artifacts: Array<{ id: string; fileId: string; kind: string; includeInPack: boolean; effectiveVersionNum: number }> }
    expect(pubJson.artifacts).toHaveLength(1)
    const artId = pubJson.artifacts[0]!.id
    expect(artId).toMatch(/^art_/)
    expect(pubJson.artifacts[0]!.kind).toBe('official')
    expect(pubJson.artifacts[0]!.includeInPack).toBe(true)

    // 2. PR #96 in-place v2, v3, v4 upgrades -> fileId AND artId remain identical!
    for (const [ver, body] of [
      ['v2', '# 可研报告 v2 补充投资测算'],
      ['v3', '# 可研报告 v3 补充等保三级方案'],
      ['v4', '# 可研报告 v4 终审定稿'],
    ] as const) {
      const up = await uploadBridgeFile(h.baseUrl, h.bridgeToken, pid, {
        relPath: '智慧政务云可研报告.md',
        mimeType: 'text/markdown; charset=utf-8',
        version: ver,
        content: body,
      })
      expect(up.status).toBe(200)
      expect(up.json.file.id).toBe(fileId)
    }

    // Same-sha256 no-op stays at v4
    const upNoop = await uploadBridgeFile(h.baseUrl, h.bridgeToken, pid, {
      relPath: '智慧政务云可研报告.md',
      mimeType: 'text/markdown; charset=utf-8',
      content: '# 可研报告 v4 终审定稿',
    })
    expect(upNoop.json.unchanged).toBe(true)

    // Verify GET /projects/:id initial hydration AND /api/projects/:id/artifacts V5 alias
    const projGetRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}`, {
      headers: { 'X-Subject': 'usr_owner' },
    })
    const projGet = (await projGetRes.json()) as {
      artifacts: Array<{ id: string; effectiveVersionNum: number; versionCount: number; versionLabel: string }>
      artifactCounts: { all: number; byKind: Record<string, number> }
    }
    expect(projGet.artifacts).toHaveLength(1)
    expect(projGet.artifacts[0]!.id).toBe(artId)
    expect(projGet.artifacts[0]!.effectiveVersionNum).toBe(4)
    expect(projGet.artifacts[0]!.versionCount).toBe(4)
    expect(projGet.artifactCounts.all).toBe(1)

    // 3. Rename file -> auto-syncs title when not customized
    const renRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/nodes/rename`, {
      method: 'PATCH',
      headers: custHeaders,
      body: JSON.stringify({ kind: 'file', fileId, newName: '智慧政务云可研报告-定稿.md' }),
    })
    expect(renRes.status).toBe(200)
    const afterRenRes = await fetch(`${h.baseUrl}/api/projects/${pid}/artifacts`, {
      headers: { 'X-Subject': 'usr_owner' },
    })
    const afterRen = (await afterRenRes.json()) as { artifacts: Array<{ id: string; title: string; filename: string }> }
    expect(afterRen.artifacts[0]!.id).toBe(artId)
    expect(afterRen.artifacts[0]!.title).toBe('智慧政务云可研报告-定稿.md')
    expect(afterRen.artifacts[0]!.filename).toBe('智慧政务云可研报告-定稿.md')

    // Custom title via PATCH survives subsequent rename
    const patchRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/artifacts/${artId}`, {
      method: 'PATCH',
      headers: custHeaders,
      body: JSON.stringify({ title: '政务云主报告（评审专用）' }),
    })
    expect(patchRes.status).toBe(200)
    await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/nodes/rename`, {
      method: 'PATCH',
      headers: custHeaders,
      body: JSON.stringify({ kind: 'file', fileId, newName: '智慧政务云可研报告.md' }),
    })
    const afterRen2 = (await (await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/artifacts`, {
      headers: { 'X-Subject': 'usr_owner' },
    })).json()) as { artifacts: Array<{ title: string; filename: string }> }
    expect(afterRen2.artifacts[0]!.title).toBe('政务云主报告（评审专用）')
    expect(afterRen2.artifacts[0]!.filename).toBe('智慧政务云可研报告.md')

    // 4. Move file into subfolder & undo move -> artifact stays valid with 0 500s
    const moveRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/nodes/move`, {
      method: 'POST',
      headers: custHeaders,
      body: JSON.stringify({
        items: [{ kind: 'file', fileId }],
        targetBucket: 'final',
        targetFolderPath: '正式交付',
      }),
    })
    expect(moveRes.status).toBe(200)
    const { undoSnapshot } = (await moveRes.json()) as { undoSnapshot: unknown[] }
    const undoRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/nodes/move/undo`, {
      method: 'POST',
      headers: custHeaders,
      body: JSON.stringify({ undoSnapshot }),
    })
    expect(undoRes.status).toBe(200)

    // 5. Rollback v4 -> v2 (creates monotonic v5); verify live_head follows to v5
    const versRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/files/${fileId}/versions`, {
      headers: { 'X-Subject': 'usr_owner' },
    })
    const { versions } = (await versRes.json()) as { versions: Array<{ id: string; versionNum: number }> }
    const v2Entry = versions.find((v) => v.versionNum === 2)!
    expect(v2Entry).toBeDefined()
    const rbRes = await fetch(
      `${h.baseUrl}/api/container/v1/projects/${pid}/files/${fileId}/versions/${v2Entry.id}/rollback`,
      { method: 'POST', headers: custHeaders, body: '{}' },
    )
    expect(rbRes.status).toBe(201)
    const afterRb = (await (await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/artifacts`, {
      headers: { 'X-Subject': 'usr_owner' },
    })).json()) as { artifacts: Array<{ effectiveVersionNum: number; versionCount: number }> }
    expect(afterRb.artifacts[0]!.effectiveVersionNum).toBe(5)
    expect(afterRb.artifacts[0]!.versionCount).toBe(5)

    // 6. Soft-delete to 7-day trash -> hidden by default, shown as 'trashed' with includeStale=true, 0 500s
    const delRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/files/${fileId}`, {
      method: 'DELETE',
      headers: { 'X-Subject': 'usr_owner' },
    })
    expect(delRes.status).toBe(200)
    const { trashBatchId } = (await delRes.json()) as { trashBatchId: string }

    const activeAfterTrash = (await (await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/artifacts`, {
      headers: { 'X-Subject': 'usr_owner' },
    })).json()) as { artifacts: unknown[]; counts: { all: number } }
    expect(activeAfterTrash.artifacts).toHaveLength(0)
    expect(activeAfterTrash.counts.all).toBe(0)

    const staleAfterTrash = (await (await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/artifacts?includeStale=true`, {
      headers: { 'X-Subject': 'usr_owner' },
    })).json()) as { artifacts: Array<{ id: string; fileState: string }> }
    expect(staleAfterTrash.artifacts).toHaveLength(1)
    expect(staleAfterTrash.artifacts[0]!.id).toBe(artId)
    expect(staleAfterTrash.artifacts[0]!.fileState).toBe('trashed')

    // 7. Restore from trash -> revives original art_... ID!
    const restoreRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/trash/restore`, {
      method: 'POST',
      headers: custHeaders,
      body: JSON.stringify({ trashBatchId }),
    })
    expect(restoreRes.status).toBe(200)
    const afterRestore = (await (await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/artifacts`, {
      headers: { 'X-Subject': 'usr_owner' },
    })).json()) as { artifacts: Array<{ id: string; fileState: string }>; counts: { all: number } }
    expect(afterRestore.artifacts).toHaveLength(1)
    expect(afterRestore.artifacts[0]!.id).toBe(artId)
    expect(afterRestore.artifacts[0]!.fileState).toBe('available')
    expect(afterRestore.counts.all).toBe(1)

    // 8. Soft-delete again + permanent purge -> archives artifact & revokes single-artifact shares!
    const shareRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/artifacts/shares`, {
      method: 'POST',
      headers: custHeaders,
      body: JSON.stringify({ scope: 'single_artifact', artifactId: artId }),
    })
    expect(shareRes.status).toBe(201)
    const { share: createdShare } = (await shareRes.json()) as { share: { id: string } }

    await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/files/${fileId}`, {
      method: 'DELETE',
      headers: { 'X-Subject': 'usr_owner' },
    })
    const purgeRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/trash`, {
      method: 'DELETE',
      headers: custHeaders,
      body: JSON.stringify({ emptyAll: true, confirmPermanent: true }),
    })
    expect(purgeRes.status).toBe(200)

    const artRow = await h.store.pool.query(`SELECT status FROM project_artifacts WHERE id = $1`, [artId])
    expect(artRow.rows[0]?.status).toBe('archived')
    const shareRow = await h.store.pool.query(`SELECT revoked_at FROM artifact_share_links WHERE id = $1`, [
      createdShare.id,
    ])
    expect(shareRow.rows[0]?.revoked_at).not.toBeNull()

    // 9. Customer direct POST /artifacts upsert + DELETE /artifacts/:aid archive + cross-tenant defense
    const extraFile = await uploadBridgeFile(h.baseUrl, h.bridgeToken, pid, {
      relPath: '客户自选附件.md',
      mimeType: 'text/markdown; charset=utf-8',
      content: '# Extra artifact',
    })
    const custUpsert = await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/artifacts`, {
      method: 'POST',
      headers: custHeaders,
      body: JSON.stringify({ fileId: extraFile.json.file.id, kind: 'companion', title: '客户补充材料' }),
    })
    expect(custUpsert.status).toBe(201)
    const custUpsertJson = (await custUpsert.json()) as { artifact: { id: string; createdBy: string } }
    expect(custUpsertJson.artifact.createdBy).toBe('customer')

    // Cross-tenant customer cannot upsert or archive
    const intruderDel = await fetch(
      `${h.baseUrl}/api/container/v1/projects/${pid}/artifacts/${custUpsertJson.artifact.id}`,
      { method: 'DELETE', headers: { 'X-Subject': 'usr_intruder' } },
    )
    expect([403, 404]).toContain(intruderDel.status)

    const custDel = await fetch(
      `${h.baseUrl}/api/container/v1/projects/${pid}/artifacts/${custUpsertJson.artifact.id}`,
      { method: 'DELETE', headers: custHeaders },
    )
    expect(custDel.status).toBe(200)
    const custDelJson = (await custDel.json()) as { archived: boolean; artifact: { status: string } }
    expect(custDelJson.archived).toBe(true)
    expect(custDelJson.artifact.status).toBe('archived')
  })

  it('RT-08: streams valid UTF-8 ZIP packs with duplicate dedup, traversal stripping, area/trash isolation & 413 pre-flight cap', async () => {
    const h = await createRuntimeHarness()
    cleanups.push(h.cleanup)

    // Direct traversal sanitizer unit proof
    expect(sanitizeZipEntryName('../../evil.txt')).toBe('evil.txt')
    expect(sanitizeZipEntryName('..\\..\\windows\\system32\\bad:name?.docx')).toBe('bad_name_.docx')

    const custHeaders = { 'Content-Type': 'application/json', 'X-Subject': 'usr_zip' }
    const bridgeHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${h.bridgeToken}`, 'X-Agent-Id': 'agent_zip' }

    const { project } = (await (
      await fetch(`${h.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: custHeaders,
        body: JSON.stringify({ title: '智慧政务云招标交付' }),
      })
    ).json()) as { project: { id: string } }
    const pid = project.id

    // Two official files in different folders with identical basename `报告.docx`
    const f1 = await uploadBridgeFile(h.baseUrl, h.bridgeToken, pid, {
      relPath: 'A/报告.docx',
      filename: '报告.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      content: 'DOCX-CONTENT-ONE-主报告',
    })
    const f2 = await uploadBridgeFile(h.baseUrl, h.bridgeToken, pid, {
      relPath: 'B/报告.docx',
      filename: '报告.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      content: 'DOCX-CONTENT-TWO-分册报告',
    })
    // Official markdown (compressible via DEFLATE)
    const fMd = await uploadBridgeFile(h.baseUrl, h.bridgeToken, pid, {
      relPath: '技术方案总览.md',
      mimeType: 'text/markdown; charset=utf-8',
      content: '# 技术方案总览\n' + '重复高压缩率段落内容。'.repeat(80),
    })
    // Companion aid (includeInPack=false -> MUST be excluded from ?kind=official)
    const fCompanion = await uploadBridgeFile(h.baseUrl, h.bridgeToken, pid, {
      relPath: '辅助参考/讲标提词.md',
      mimeType: 'text/markdown; charset=utf-8',
      content: '内部演讲词（不可进入正件包）',
    })
    // HTML design draft (includeInPack=false -> excluded from ?kind=official)
    const fDraft = await uploadBridgeFile(h.baseUrl, h.bridgeToken, pid, {
      relPath: '设计稿/封面排版.html',
      mimeType: 'text/html; charset=utf-8',
      content: '<!doctype html><html><body>封面设计稿</body></html>',
    })
    // Input file (MUST NEVER enter ANY pack!)
    const fInput = await uploadBridgeFile(h.baseUrl, h.bridgeToken, pid, {
      area: 'inputs',
      relPath: '客户招标原件.pdf',
      mimeType: 'application/pdf',
      content: 'RAW-INPUT-SECRET',
    })
    // Official file that will be soft-deleted before pack
    const fTrashed = await uploadBridgeFile(h.baseUrl, h.bridgeToken, pid, {
      relPath: '废弃方案.md',
      mimeType: 'text/markdown; charset=utf-8',
      content: '已移入回收站的文件',
    })

    for (const payload of [
      { fileId: f1.json.file.id, kind: 'official', includeInPack: true },
      { fileId: f2.json.file.id, kind: 'official', includeInPack: true },
      { fileId: fMd.json.file.id, kind: 'official', includeInPack: true },
      { fileId: fCompanion.json.file.id, kind: 'companion', includeInPack: false },
      { fileId: fDraft.json.file.id, kind: 'design_draft', includeInPack: false },
      { fileId: fInput.json.file.id, kind: 'official', includeInPack: true },
      { fileId: fTrashed.json.file.id, kind: 'official', includeInPack: true },
    ]) {
      const r = await fetch(`${h.baseUrl}/api/bridge/v1/projects/${pid}/artifacts/upsert`, {
        method: 'POST',
        headers: bridgeHeaders,
        body: JSON.stringify(payload),
      })
      expect(r.status).toBe(201)
    }

    // Soft-delete `废弃方案.md`
    await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/files/${fTrashed.json.file.id}`, {
      method: 'DELETE',
      headers: { 'X-Subject': 'usr_zip' },
    })

    // Download official pack
    const zipRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/artifacts/pack.zip?kind=official`, {
      headers: { 'X-Subject': 'usr_zip' },
    })
    expect(zipRes.status).toBe(200)
    expect(zipRes.headers.get('content-type')).toBe('application/zip')
    expect(zipRes.headers.get('cache-control')).toBe('private, no-store')
    expect(zipRes.headers.get('x-pack-file-count')).toBe('3')

    const zipBuf = Buffer.from(await zipRes.arrayBuffer())
    // Verify PKZIP UTF-8 general purpose bit 0x0800 on first local header (offset 6, uint16 LE)
    expect(zipBuf.readUInt32LE(0)).toBe(0x04034b50)
    expect(zipBuf.readUInt16LE(6) & 0x0800).toBe(0x0800)

    const loaded = await JSZip.loadAsync(zipBuf)
    const names = Object.keys(loaded.files).sort()
    expect(names).toEqual(['报告 (2).docx', '报告.docx', '技术方案总览.md'].sort())
    expect(await loaded.file('报告.docx')!.async('string')).toBe('DOCX-CONTENT-ONE-主报告')
    expect(await loaded.file('报告 (2).docx')!.async('string')).toBe('DOCX-CONTENT-TWO-分册报告')
    expect(await loaded.file('技术方案总览.md')!.async('string')).toContain('重复高压缩率段落内容')

    // Download `kind=all` pack -> includes category subfolders, STILL excludes inputs/ & trashed!
    const allZipRes = await fetch(`${h.baseUrl}/api/projects/${pid}/artifacts/pack.zip?kind=all`, {
      headers: { 'X-Subject': 'usr_zip' },
    })
    expect(allZipRes.status).toBe(200)
    const allZip = await JSZip.loadAsync(Buffer.from(await allZipRes.arrayBuffer()))
    const allNames = Object.keys(allZip.files).filter((n) => !n.endsWith('/')).sort()
    expect(allNames).toEqual([
      'HTML 设计稿/封面排版.html',
      '个人辅助/讲标提词.md',
      '正式正件/报告 (2).docx',
      '正式正件/报告.docx',
      '正式正件/技术方案总览.md',
    ].sort())

    // Enforce size cap BEFORE stream starts -> HTTP 413 JSON
    process.env.ARTIFACT_PACK_MAX_BYTES = '128'
    const capRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/artifacts/pack.zip?kind=official`, {
      headers: { 'X-Subject': 'usr_zip' },
    })
    expect(capRes.status).toBe(413)
    const capBody = (await capRes.json()) as { error: { code: string } }
    expect(capBody.error.code).toBe('pack_size_limit_exceeded')
  })

  it('emits real-time SSE artifact_upserted & artifact_archived frames and isolates working/ under manual_release', async () => {
    const h = await createRuntimeHarness({ DELIVERY_RELEASE_MODE: 'manual_release' })
    cleanups.push(h.cleanup)

    const custHeaders = { 'Content-Type': 'application/json', 'X-Subject': 'usr_sse' }
    const bridgeHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${h.bridgeToken}`, 'X-Agent-Id': 'agent_sse' }

    const { project } = (await (
      await fetch(`${h.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: custHeaders,
        body: JSON.stringify({ title: 'SSE 实时推送隔离测试', deliveryReleaseMode: 'manual_release' }),
      })
    ).json()) as { project: { id: string } }
    const pid = project.id

    const ac = new AbortController()
    cleanups.push(async () => ac.abort())

    const sseRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/events/stream`, {
      headers: { 'X-Subject': 'usr_sse', Accept: 'text/event-stream' },
      signal: ac.signal,
    })
    expect(sseRes.status).toBe(200)
    const reader = sseRes.body!.getReader()
    const decoder = new TextDecoder()
    const receivedFrames: Array<{ event: string; data: Record<string, unknown> }> = []

    const pumpPromise = (async () => {
      let buf = ''
      let curEvt = 'message'
      let dataLines: string[] = []
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buf += decoder.decode(value, { stream: true })
          const lines = buf.split(/\r?\n/)
          buf = lines.pop() ?? ''
          for (const line of lines) {
            if (line === '') {
              if (dataLines.length > 0) {
                try {
                  receivedFrames.push({ event: curEvt, data: JSON.parse(dataLines.join('\n')) })
                } catch {
                  // ignore non-json comments
                }
              }
              curEvt = 'message'
              dataLines = []
            } else if (line.startsWith('event:')) {
              curEvt = line.slice(6).trim()
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trimStart())
            }
          }
        }
      } catch {
        // expected on abort
      }
    })()

    const waitForFrame = async (predicate: (f: { event: string; data: Record<string, unknown> }) => boolean) => {
      const deadline = Date.now() + 4000
      while (Date.now() < deadline) {
        const hit = receivedFrames.find(predicate)
        if (hit) return hit
        await new Promise((r) => setTimeout(r, 30))
      }
      throw new Error(`Timed out waiting for SSE frame; got: ${JSON.stringify(receivedFrames.map((f) => f.event))}`)
    }

    await waitForFrame((f) => f.event === 'sse_synced')

    // 1. Upsert a hidden working/ artifact -> MUST NOT be pushed to manual_release customer SSE!
    const workFile = await uploadBridgeFile(h.baseUrl, h.bridgeToken, pid, {
      area: 'working',
      relPath: 'design/内部工作草稿.html',
      mimeType: 'text/html; charset=utf-8',
      content: '<html><body>Internal working draft</body></html>',
    })
    await fetch(`${h.baseUrl}/api/bridge/v1/projects/${pid}/artifacts/upsert`, {
      method: 'POST',
      headers: bridgeHeaders,
      body: JSON.stringify({ fileId: workFile.json.file.id, kind: 'design_draft' }),
    })

    // 2. Upsert a deliverable artifact -> customer SSE receives `artifact_upserted` with counts.all === 1 (hiding working/!)
    const delivFile = await uploadBridgeFile(h.baseUrl, h.bridgeToken, pid, {
      area: 'deliverables',
      relPath: '正式交付件.md',
      mimeType: 'text/markdown; charset=utf-8',
      content: '# 正式交付件',
    })
    const upRes = await fetch(`${h.baseUrl}/api/bridge/v1/projects/${pid}/artifacts/upsert`, {
      method: 'POST',
      headers: bridgeHeaders,
      body: JSON.stringify({ fileId: delivFile.json.file.id, kind: 'official' }),
    })
    const { artifact: delivArt } = (await upRes.json()) as { artifact: { id: string } }

    const upFrame = await waitForFrame(
      (f) =>
        f.event === 'artifact_upserted' &&
        (f.data.artifact as { id?: string } | undefined)?.id === delivArt.id,
    )
    expect((upFrame.data.counts as { all: number }).all).toBe(1)

    // Ensure working/ artifact was NEVER leaked over customer SSE
    const leakedWorking = receivedFrames.some(
      (f) =>
        f.event === 'artifact_upserted' &&
        (f.data.artifact as { area?: string } | undefined)?.area === 'working',
    )
    expect(leakedWorking).toBe(false)

    // 3. Archive deliverable artifact -> customer SSE receives `artifact_archived` with counts.all === 0
    await fetch(`${h.baseUrl}/api/bridge/v1/projects/${pid}/artifacts/${delivArt.id}/archive`, {
      method: 'POST',
      headers: bridgeHeaders,
      body: JSON.stringify({ status: 'archived' }),
    })
    const archFrame = await waitForFrame(
      (f) => f.event === 'artifact_archived' && f.data.artifactId === delivArt.id,
    )
    expect((archFrame.data.counts as { all: number }).all).toBe(0)

    ac.abort()
    await pumpPromise
  })
})
