// PR #96 Round-1 Red-Team Regression Tests (P1-1, P1-2, P1-3, P1-4)
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import { startContainerRuntime } from '../server/index.ts'

describe('PR #96 Round-1 Red-Team Regressions (P1-1..P1-4)', () => {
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
    const db = new PGlite()
    await db.waitReady
    const pgServer = new PGLiteSocketServer({ db, port: 0, host: '127.0.0.1' })
    await pgServer.start()
    const portMatch = pgServer.getServerConn().match(/:(\d+)$/)
    if (!portMatch) throw new Error(`Unexpected PGLiteSocketServer conn: ${pgServer.getServerConn()}`)
    cleanups.push(async () => {
      await pgServer.stop()
      await db.close()
    })
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-pr96-r1-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const runtime = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'ar_brg_pr96_r1',
      ADMIN_TOKEN: 'ar_adm_pr96_r1',
      AUTH_MODE: 'dev_header',
      CONTAINER_RECIPE: 'bid-delivery-v1',
      SSE_POLL_INTERVAL_MS: '60000',
      TRASH_REAPER_INTERVAL_MS: '0',
    })
    cleanups.push(() => runtime.close())
    return {
      baseUrl: runtime.baseUrl,
      bridgeHeaders: { Authorization: 'Bearer ar_brg_pr96_r1' },
      custHeaders: { 'X-Subject': 'cust_pr96_r1', 'X-User-Name': 'R1 Tester' },
      runtime,
    }
  }

  it('P1-1 & P1-2: rejects hostile paths/filenames (400, zero 500) on Bridge upload & cloud-text write, and seals deliverables/README.md', async () => {
    const { baseUrl, bridgeHeaders, custHeaders } = await bootRuntime()
    const { project } = (await (
      await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { ...custHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'P1-1 & P1-2 Hostile Path Test' }),
      })
    ).json()) as { project: { id: string } }

    // 1. Hostile POST /sandbox/files path & filename vectors MUST all return 400 (zero 201, zero 500)
    for (const [rawPath, rawFilename] of [
      ['C:evil.docx', 'evil.docx'],
      ['.ar-secret', '.ar-secret'],
      ['sub/.ar-secret', '.ar-secret'],
      ['sub/.AR-UPPER', 'doc.docx'],
      ['ok.docx', 'bad%00null.docx'],
      ['ok.docx', '../../escape.docx'],
      ['ok.docx', '.ar-secret'],
      ['ok.docx', 'C:evil.docx'],
      ['ok.docx', '..\\a'],
      ['ok.docx', `${'a'.repeat(260)}.docx`],
      ['deliverables/README.md', 'README.md'],
      ['DELIVERABLES/readme.md', 'README.md'],
    ] as const) {
      const res = await fetch(`${baseUrl}/api/bridge/v1/projects/${project.id}/sandbox/files`, {
        method: 'POST',
        headers: {
          ...bridgeHeaders,
          'X-Sandbox-Area': 'deliverables',
          'X-Sandbox-Path': rawPath,
          'X-Sandbox-Filename': rawFilename,
        },
        body: Buffer.from('probe', 'utf8'),
      })
      expect(res.status, `POST /sandbox/files (${rawPath}, ${rawFilename})`).toBe(400)
    }

    // 2. Hostile PUT /space/files paths & filenames MUST all return 400 (zero 201, zero 500)
    for (const payload of [
      { area: 'deliverables', path: 'C:evil.md', content: 'x' },
      { area: 'deliverables', path: '.ar-secret.md', content: 'x' },
      { area: 'working', path: 'sub/.ar-hidden.md', content: 'x' },
      { area: 'deliverables', path: 'ok.md', filename: '../../escape.md', content: 'x' },
      { area: 'deliverables', path: 'ok.md', filename: 'C:evil.md', content: 'x' },
      { area: 'deliverables', path: 'ok.md', filename: 'bad\0null.md', content: 'x' },
      { area: 'deliverables', path: 'ok.md', filename: `${'a'.repeat(260)}.md`, content: 'x' },
      { area: 'deliverables', path: 'deliverables/README.md', content: '# Hijack' },
    ]) {
      const res = await fetch(`${baseUrl}/api/bridge/v1/projects/${project.id}/space/files`, {
        method: 'PUT',
        headers: { ...bridgeHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      expect(res.status, `PUT /space/files (${JSON.stringify(payload)})`).toBe(400)
    }

    // 3. Initial README.md creation via POST /sandbox/files on initReadme:false project remains 201,
    //    while a second upload to README.md is blocked with 400 cannot_replace_readme
    const initReadme = await fetch(`${baseUrl}/api/bridge/v1/projects/${project.id}/sandbox/files`, {
      method: 'POST',
      headers: {
        ...bridgeHeaders,
        'X-Sandbox-Area': 'deliverables',
        'X-Sandbox-Path': 'README.md',
        'X-Sandbox-Filename': 'README.md',
      },
      body: Buffer.from('# Project Brief', 'utf8'),
    })
    expect(initReadme.status).toBe(201)

    const overwriteReadme = await fetch(`${baseUrl}/api/bridge/v1/projects/${project.id}/sandbox/files`, {
      method: 'POST',
      headers: {
        ...bridgeHeaders,
        'X-Sandbox-Area': 'deliverables',
        'X-Sandbox-Path': 'README.md',
        'X-Sandbox-Filename': 'README.md',
      },
      body: Buffer.from('# Overwritten', 'utf8'),
    })
    expect(overwriteReadme.status).toBe(400)
    expect(((await overwriteReadme.json()) as { error?: { code?: string } }).error?.code).toBe(
      'cannot_replace_readme',
    )
  })

  it('P1-3 & P1-4: cross-bucket soft-delete restore auto-renames without duplicate active paths, and byte-identical rollback returns HTTP 200', async () => {
    const { baseUrl, bridgeHeaders, custHeaders, runtime } = await bootRuntime()
    const { project } = (await (
      await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { ...custHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'P1-3 & P1-4 Restore + Rollback Test' }),
      })
    ).json()) as { project: { id: string } }

    // 1. Agent publishes deliverable at 正式送审正件/方案.docx
    const u1 = await fetch(`${baseUrl}/api/bridge/v1/projects/${project.id}/sandbox/files`, {
      method: 'POST',
      headers: {
        ...bridgeHeaders,
        'X-Sandbox-Area': 'deliverables',
        'X-Sandbox-Path': encodeURIComponent('正式送审正件/方案.docx'),
        'X-Sandbox-Filename': encodeURIComponent('方案.docx'),
        'X-Sandbox-Version': 'v1.0',
      },
      body: Buffer.from('V1-BYTES', 'utf8'),
    })
    expect(u1.status).toBe(201)
    const { file: f1 } = (await u1.json()) as { file: { id: string } }

    // 2. Customer moves it to `final` bucket, then soft-deletes it
    const moveRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/nodes/move`, {
      method: 'POST',
      headers: { ...custHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [{ kind: 'file', fileId: f1.id }],
        targetBucket: 'final',
        targetFolderPath: '正式送审正件',
      }),
    })
    expect(moveRes.status).toBe(200)

    const trashRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/trash`, {
      method: 'POST',
      headers: { ...custHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [{ kind: 'file', fileId: f1.id }] }),
    })
    expect(trashRes.status).toBe(200)

    // 3. Agent publishes a fresh 正式送审正件/方案.docx (default `output` bucket)
    const u2 = await fetch(`${baseUrl}/api/bridge/v1/projects/${project.id}/sandbox/files`, {
      method: 'POST',
      headers: {
        ...bridgeHeaders,
        'X-Sandbox-Area': 'deliverables',
        'X-Sandbox-Path': encodeURIComponent('正式送审正件/方案.docx'),
        'X-Sandbox-Filename': encodeURIComponent('方案.docx'),
        'X-Sandbox-Version': 'v2.0',
      },
      body: Buffer.from('V2-FRESH-BYTES', 'utf8'),
    })
    expect(u2.status).toBe(201)
    const { file: f2 } = (await u2.json()) as { file: { id: string } }
    expect(f2.id).not.toBe(f1.id)

    // 4. Customer restores trashed f1 (original_bucket='final') -> MUST auto-rename to avoid duplicate active path!
    const restoreRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/trash/restore`, {
      method: 'POST',
      headers: { ...custHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ restoreAll: true }),
    })
    expect(restoreRes.status).toBe(200)
    const restoreJson = (await restoreRes.json()) as {
      restoredFilesCount: number
      renamedItems: Array<{ from: string; to: string }>
    }
    expect(restoreJson.restoredFilesCount).toBe(1)
    expect(restoreJson.renamedItems).toHaveLength(1)
    expect(restoreJson.renamedItems[0]!.to).toBe('正式送审正件/方案 (恢复).docx')

    // Assert zero duplicate active paths at (project_id, 'deliverables', path)
    const dupRes = await runtime.store.pool.query(
      `SELECT path, COUNT(*)::int AS cnt
       FROM sandbox_files
       WHERE project_id = $1 AND area = 'deliverables' AND deleted_at IS NULL AND purged_at IS NULL
       GROUP BY path
       HAVING COUNT(*) > 1`,
      [project.id],
    )
    expect(dupRes.rows).toHaveLength(0)

    // 5. P1-4: Byte-identical rollback MUST return HTTP 200 with unchanged: true (not 201)
    const u2v2 = await fetch(`${baseUrl}/api/bridge/v1/projects/${project.id}/sandbox/files`, {
      method: 'POST',
      headers: {
        ...bridgeHeaders,
        'X-Sandbox-Area': 'deliverables',
        'X-Sandbox-Path': encodeURIComponent('正式送审正件/方案.docx'),
        'X-Sandbox-Filename': encodeURIComponent('方案.docx'),
        'X-Sandbox-Version': 'v2.1',
      },
      body: Buffer.from('V21-DIFF-BYTES', 'utf8'),
    })
    expect(u2v2.status).toBe(200)
    const u2v3 = await fetch(`${baseUrl}/api/bridge/v1/projects/${project.id}/sandbox/files`, {
      method: 'POST',
      headers: {
        ...bridgeHeaders,
        'X-Sandbox-Area': 'deliverables',
        'X-Sandbox-Path': encodeURIComponent('正式送审正件/方案.docx'),
        'X-Sandbox-Filename': encodeURIComponent('方案.docx'),
        'X-Sandbox-Version': 'v2.2',
      },
      body: Buffer.from('V2-FRESH-BYTES', 'utf8'), // identical to v1 snapshot!
    })
    expect(u2v3.status).toBe(200)

    const verJson = (await (
      await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/files/${f2.id}/versions`, {
        headers: custHeaders,
      })
    ).json()) as { versions: Array<{ id: string; versionNum: number }> }
    const v1Snap = verJson.versions.find((v) => v.versionNum === 1)!
    expect(v1Snap).toBeDefined()

    const eventsBeforeRollback = (await (
      await fetch(`${baseUrl}/api/bridge/v1/projects/${project.id}/events`, { headers: bridgeHeaders })
    ).json()) as { events: Array<{ payload: { kind: string } }> }

    const noopRollback = await fetch(
      `${baseUrl}/api/container/v1/projects/${project.id}/files/${f2.id}/versions/${v1Snap.id}/rollback`,
      { method: 'POST', headers: custHeaders },
    )
    expect(noopRollback.status).toBe(200)
    const noopRollbackJson = (await noopRollback.json()) as {
      unchanged?: boolean
      newVersionNum: number
      event?: unknown
    }
    expect(noopRollbackJson.unchanged).toBe(true)
    expect(noopRollbackJson.newVersionNum).toBe(3)
    expect(noopRollbackJson.event ?? null).toBeNull()

    const eventsAfterRollback = (await (
      await fetch(`${baseUrl}/api/bridge/v1/projects/${project.id}/events`, { headers: bridgeHeaders })
    ).json()) as { events: Array<{ payload: { kind: string } }> }
    expect(eventsAfterRollback.events.length).toBe(eventsBeforeRollback.events.length)
  })
})
