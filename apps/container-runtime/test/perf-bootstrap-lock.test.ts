import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import type { Pool, PoolClient } from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import { isTransientDbError, startContainerRuntime } from '../server/index.ts'

async function createTestDatabase(): Promise<{ databaseUrl: string; close: () => Promise<void> }> {
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const rawConn = socketServer.getServerConn()
  const portMatch = rawConn.match(/:(\d+)$/)
  if (!portMatch) throw new Error(`Unexpected PGLiteSocketServer conn: ${rawConn}`)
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

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn().catch(() => {})
  }
})

describe('Rolling-deploy DDL deadlock elimination (`bootstrapSchema`) & parallel read-only project/me routes', () => {
  it(
    'uses session-level pg_advisory_lock/unlock, executes zero DDL on steady-state restarts, and releases lock on failure',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const pool = createDatabasePool(db.databaseUrl)
      cleanups.push(() => pool.end())

      // 1. Initial cold bootstrap creates full schema cleanly
      await bootstrapSchema(pool)

      // 2. Second (steady-state) bootstrap records every SQL statement sent to PG
      const executedSql: string[] = []
      let released = false
      const instrumentedPool = {
        connect: async () => {
          const realClient = await pool.connect()
          const wrappedClient = new Proxy(realClient, {
            get(target, prop, receiver) {
              if (prop === 'query') {
                return (text: unknown, values?: unknown[]) => {
                  const sql = typeof text === 'string' ? text : String((text as { text?: string })?.text ?? '')
                  executedSql.push(sql.trim())
                  return target.query(text as never, values as never)
                }
              }
              if (prop === 'release') {
                return () => {
                  released = true
                  return target.release()
                }
              }
              return Reflect.get(target, prop, receiver)
            },
          })
          return wrappedClient as PoolClient
        },
      } as unknown as Pool

      await bootstrapSchema(instrumentedPool)

      expect(released).toBe(true)
      // Must acquire and release session-level advisory lock
      expect(executedSql.some((s) => /SELECT\s+pg_advisory_lock\(\$1,\s*\$2\)/i.test(s))).toBe(true)
      expect(executedSql.some((s) => /SELECT\s+pg_advisory_unlock\(\$1,\s*\$2\)/i.test(s))).toBe(true)
      // Must NOT wrap the entire bootstrap in a single giant BEGIN/COMMIT transaction
      expect(executedSql.some((s) => /^BEGIN$/i.test(s))).toBe(false)
      expect(executedSql.some((s) => /^COMMIT$/i.test(s))).toBe(false)
      // Must execute ZERO CREATE TABLE / CREATE INDEX / ALTER TABLE on steady-state DB
      const ddlStatements = executedSql.filter((s) =>
        /^(CREATE\s+TABLE|CREATE\s+(?:UNIQUE\s+)?INDEX|ALTER\s+TABLE)\b/i.test(s),
      )
      expect(ddlStatements).toEqual([])

      // 3. Even if a statement fails mid-bootstrap, pg_advisory_unlock & client.release MUST still run
      let unlockCalledOnFailure = false
      let releaseCalledOnFailure = false
      const failingPool = {
        connect: async () =>
          ({
            query: async (sql: string) => {
              if (/pg_advisory_lock\(/i.test(sql)) return { rows: [] }
              if (/pg_advisory_unlock\(/i.test(sql)) {
                unlockCalledOnFailure = true
                return { rows: [] }
              }
              throw new Error('simulated_mid_bootstrap_failure')
            },
            release: () => {
              releaseCalledOnFailure = true
            },
          }) as unknown as PoolClient,
      } as unknown as Pool

      await expect(bootstrapSchema(failingPool)).rejects.toThrow('simulated_mid_bootstrap_failure')
      expect(unlockCalledOnFailure).toBe(true)
      expect(releaseCalledOnFailure).toBe(true)

      // 4. Deadlock (40P01) and lock_not_available (55P03) are classified as transient DB errors
      expect(isTransientDbError({ code: '40P01' })).toBe(true)
      expect(isTransientDbError({ code: '55P03' })).toBe(true)
    },
  )

  it(
    'preserves full payload fidelity on parallelized GET /projects/:id?format=v2, GET /projects, and GET /me',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-perf-detail-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_perf_detail',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        AUTH_MODE: 'local_account',
        AI_ACCESS_GATE_MODE: 'open',
        SSE_POLL_INTERVAL_MS: '60000',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      cleanups.push(() => runtime.close())
      const base = runtime.baseUrl

      const guestRes = await fetch(`${base}/api/container/v1/auth/guest`, { method: 'POST' })
      const { accessToken } = (await guestRes.json()) as { accessToken: string }
      const authHeaders = {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      }

      // Create space, folder, 2 files (soft-delete 1 to trash), message event, annotation
      const projRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ title: 'Parallel Detail Space' }),
      })
      const { project } = (await projRes.json()) as { project: { id: string } }

      const folderRes = await fetch(`${base}/api/container/v1/projects/${project.id}/folders`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ bucket: 'input', parentPath: '', name: 'specs' }),
      })
      expect(folderRes.status).toBe(201)

      const up1 = await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': encodeURIComponent('inputs/specs/keep.md'),
          'X-Sandbox-Filename': encodeURIComponent('keep.md'),
          'X-Sandbox-Mime-Type': 'text/markdown',
        },
        body: '# Keep File\nLine 2\n',
      })
      expect(up1.status).toBe(201)
      const { file: keepFile } = (await up1.json()) as { file: { id: string } }

      const up2 = await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': encodeURIComponent('inputs/trashme.txt'),
          'X-Sandbox-Filename': encodeURIComponent('trashme.txt'),
          'X-Sandbox-Mime-Type': 'text/plain',
        },
        body: 'delete me',
      })
      const { file: trashFile } = (await up2.json()) as { file: { id: string } }
      await fetch(`${base}/api/container/v1/projects/${project.id}/files/${trashFile.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${accessToken}` },
      })

      await fetch(`${base}/api/container/v1/projects/${project.id}/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ body: '请核对 keep.md' }),
      })

      const annRes = await fetch(`${base}/api/container/v1/projects/${project.id}/annotations`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          anchor: {
            targetKind: 'file',
            targetId: keepFile.id,
            locator: { kind: 'text_quote', exact: 'Keep File' },
          },
          presetId: 'verify_fact',
          comment: 'Check heading',
        }),
      })
      expect(annRes.status).toBe(201)

      // Verify GET /projects/:id?format=v2
      const detailRes = await fetch(`${base}/api/container/v1/projects/${project.id}?format=v2`, {
        headers: authHeaders,
      })
      expect(detailRes.status).toBe(200)
      const detail = (await detailRes.json()) as {
        project: { id: string; title: string }
        files: Array<{ id: string }>
        folders: Array<{ path: string }>
        externalRefs: unknown[]
        trashCount: number
        events: Array<{ payload: { kind: string } }>
        annotations: Array<{ id: string }>
        artifacts: unknown[]
        lastEventSeq: number
      }
      expect(detail.project.id).toBe(project.id)
      expect(detail.files.some((f) => f.id === keepFile.id)).toBe(true)
      expect(detail.folders.some((f) => f.path === 'specs')).toBe(true)
      expect(detail.trashCount).toBe(1)
      expect(detail.events.some((e) => e.payload.kind === 'text')).toBe(true)
      expect(detail.annotations.length).toBe(1)
      expect(detail.lastEventSeq).toBeGreaterThanOrEqual(1)

      // Verify GET /projects & GET /me
      const listRes = await fetch(`${base}/api/container/v1/projects`, { headers: authHeaders })
      expect(listRes.status).toBe(200)
      const list = (await listRes.json()) as { projects: Array<{ id: string }>; projectQuota: unknown }
      expect(list.projects.some((p) => p.id === project.id)).toBe(true)
      expect(list.projectQuota).toBeTruthy()

      const meRes = await fetch(`${base}/api/container/v1/me`, { headers: authHeaders })
      expect(meRes.status).toBe(200)
      const me = (await meRes.json()) as { authenticated: boolean; aiAccess: { allowed: boolean } }
      expect(me.authenticated).toBe(true)
      expect(me.aiAccess.allowed).toBe(true)
    },
  )
})
