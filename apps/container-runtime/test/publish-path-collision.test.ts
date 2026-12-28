import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import { startContainerRuntime } from '../server/index.ts'
import {
  hasLikelyFileExtension,
  normalizeSafeUploadRelativePath,
} from '../server/domains/spaces/tree-crud-schemas.ts'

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

describe('Server-Side Deliverable RelativePath Collision Guard', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('normalizeSafeUploadRelativePath auto-joins bare directory paths with uploaded filename while preserving full paths and extensionless names', () => {
    expect(hasLikelyFileExtension('需求说明_V1.4.pptx')).toBe(true)
    expect(hasLikelyFileExtension('deliverables')).toBe(false)
    expect(hasLikelyFileExtension('01.正式件')).toBe(false)
    expect(hasLikelyFileExtension('v1.4')).toBe(false)

    // Bare directory & trailing slash auto-join
    expect(normalizeSafeUploadRelativePath('deliverables', 'a.docx')).toBe('deliverables/a.docx')
    expect(normalizeSafeUploadRelativePath('deliverables', 'b.pptx')).toBe('deliverables/b.pptx')
    expect(normalizeSafeUploadRelativePath('deliverables/', 'a.docx')).toBe('deliverables/a.docx')
    expect(normalizeSafeUploadRelativePath('deliverables\\', 'b.pptx')).toBe('deliverables/b.pptx')
    expect(normalizeSafeUploadRelativePath('正式件', 'a.docx')).toBe('正式件/a.docx')
    expect(normalizeSafeUploadRelativePath('01.正式件', 'b.pptx')).toBe('01.正式件/b.pptx')

    // Explicit full file paths preserved untouched
    expect(normalizeSafeUploadRelativePath('deliverables/custom.docx', 'a.docx')).toBe(
      'deliverables/custom.docx',
    )
    expect(normalizeSafeUploadRelativePath('正式件/方案.pptx', '方案.pptx')).toBe('正式件/方案.pptx')

    // Extensionless intentional names preserved cleanly
    expect(normalizeSafeUploadRelativePath('LICENSE', 'LICENSE')).toBe('LICENSE')
    expect(normalizeSafeUploadRelativePath('docs/Makefile', 'Makefile')).toBe('docs/Makefile')
    expect(normalizeSafeUploadRelativePath('docs/', 'Makefile')).toBe('docs/Makefile')

    // Empty / traversal / reserved segments rejected cleanly
    for (const bad of ['', '   ', '../evil', 'a/../b', '/etc/passwd', '.ar-hidden']) {
      expect(() => normalizeSafeUploadRelativePath(bad, 'a.docx')).toThrow()
    }
    expect(() => normalizeSafeUploadRelativePath('deliverables', '.ar-evil.docx')).toThrow()
  })

  it('POST /api/bridge/v1/projects/:id/sandbox/files and store.uploadFile prevent silent fileId overwrite on bare directory relativePath', async () => {
    const prevPoolMax = process.env.PG_POOL_MAX
    process.env.PG_POOL_MAX = '1'
    cleanups.push(async () => {
      if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
      else process.env.PG_POOL_MAX = prevPoolMax
    })

    const db = await createIsolatedDb()
    cleanups.push(() => db.close())

    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-srv-path-guard-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const runtime = await startContainerRuntime({
      PORT: '0',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'brg_srv_path_guard',
      AUTH_MODE: 'dev_header',
      CONTAINER_SLUG: 'test-path-guard',
    })
    cleanups.push(() => runtime.close())

    const createRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'sub_srv_path' },
      body: JSON.stringify({ title: 'Server Path Collision Test' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }

    // Upload two distinct files via Bridge HTTP endpoint passing bare directory "deliverables"
    const up1 = await fetch(
      `${runtime.baseUrl}/api/bridge/v1/projects/${project.id}/sandbox/files`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer brg_srv_path_guard',
          'X-Sandbox-Area': 'deliverables',
          'X-Sandbox-Path': 'deliverables',
          'X-Sandbox-Filename': encodeURIComponent('a.docx'),
          'X-Sandbox-Mime-Type':
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        },
        body: Buffer.from('BYTES-OF-A-DOCX', 'utf8'),
      },
    )
    const up2 = await fetch(
      `${runtime.baseUrl}/api/bridge/v1/projects/${project.id}/sandbox/files`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer brg_srv_path_guard',
          'X-Sandbox-Area': 'deliverables',
          'X-Sandbox-Path': 'deliverables',
          'X-Sandbox-Filename': encodeURIComponent('b.pptx'),
          'X-Sandbox-Mime-Type':
            'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        },
        body: Buffer.from('BYTES-OF-B-PPTX', 'utf8'),
      },
    )
    expect(up1.status).toBe(201)
    expect(up2.status).toBe(201)
    const j1 = (await up1.json()) as { file: { id: string; path: string; filename: string } }
    const j2 = (await up2.json()) as { file: { id: string; path: string; filename: string } }

    expect(j1.file.path).toBe('deliverables/a.docx')
    expect(j2.file.path).toBe('deliverables/b.pptx')
    expect(j1.file.id).not.toBe(j2.file.id)

    // Verify trailing slash "deliverables/" maps to the SAME normalized path as "deliverables"
    const up1Updated = await fetch(
      `${runtime.baseUrl}/api/bridge/v1/projects/${project.id}/sandbox/files`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer brg_srv_path_guard',
          'X-Sandbox-Area': 'deliverables',
          'X-Sandbox-Path': 'deliverables/',
          'X-Sandbox-Filename': encodeURIComponent('a.docx'),
        },
        body: Buffer.from('BYTES-OF-A-DOCX-V2', 'utf8'),
      },
    )
    expect(up1Updated.status).toBe(200)
    const j1v2 = (await up1Updated.json()) as { file: { id: string; path: string } }
    expect(j1v2.file.id).toBe(j1.file.id)
    expect(j1v2.file.path).toBe('deliverables/a.docx')

    // Verify b.pptx was NOT overwritten
    const bDownload = await runtime.store.getFileForDownload(project.id, j2.file.id)
    expect(Buffer.from(bDownload.bytes).toString('utf8')).toBe('BYTES-OF-B-PPTX')

    // Direct store.uploadFile with bare CJK directory also separates distinct files cleanly
    const s1 = await runtime.store.uploadFile({
      projectId: project.id,
      area: 'deliverables',
      relativePath: '正式件',
      filename: '需求说明_V1.4.pptx',
      mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      uploadedBy: 'agent',
      data: Buffer.from('PPTX-V14', 'utf8'),
    })
    const s2 = await runtime.store.uploadFile({
      projectId: project.id,
      area: 'deliverables',
      relativePath: '正式件',
      filename: '报价明细_V1.4.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      uploadedBy: 'agent',
      data: Buffer.from('XLSX-V14', 'utf8'),
    })
    expect(s1.path).toBe('正式件/需求说明_V1.4.pptx')
    expect(s2.path).toBe('正式件/报价明细_V1.4.xlsx')
    expect(s1.id).not.toBe(s2.id)

    // Explicit full path and extensionless intentional name remain untouched
    const sCustom = await runtime.store.uploadFile({
      projectId: project.id,
      area: 'deliverables',
      relativePath: 'deliverables/custom.docx',
      filename: 'a.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      uploadedBy: 'agent',
      data: Buffer.from('CUSTOM-DOCX', 'utf8'),
    })
    expect(sCustom.path).toBe('deliverables/custom.docx')

    const sLicense = await runtime.store.uploadFile({
      projectId: project.id,
      area: 'deliverables',
      relativePath: 'LICENSE',
      filename: 'LICENSE',
      mimeType: 'text/plain',
      uploadedBy: 'agent',
      data: Buffer.from('MIT', 'utf8'),
    })
    expect(sLicense.path).toBe('LICENSE')
  })
})
