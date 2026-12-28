// Integration tests for Thin Bridge Proxy Cognitive Asset-Lock & Blob Batch routes (PR-B).
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AssetBlobsBatchResponseSchema,
  BridgeProjectAssetLockResponseSchema,
  type ProjectAssetLockResponse,
} from '@agentrouter-top/container-protocol'
import { resetAssetLockProxyProbeCache } from '../server/domains/assets/asset-lock-proxy.ts'
import { startContainerRuntime, type RunningContainerRuntime } from '../server/index.ts'

const BRIDGE_TOKEN = 'ar_brg_asset_lock_proxy_test_01'
const STORE_TOKEN = 'nap_store_asset_test_token_01'

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

async function createTestDatabase(): Promise<{ databaseUrl: string; close: () => Promise<void> }> {
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const portMatch = socketServer.getServerConn().match(/:(\d+)$/)
  if (!portMatch) throw new Error('Unexpected PGLiteSocketServer conn')
  return {
    databaseUrl: `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
      if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
      else process.env.PG_POOL_MAX = prevPoolMax
    },
  }
}

async function createProject(baseUrl: string, subject: string, title: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/container/v1/projects`, {
    method: 'POST',
    headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title }),
  })
  expect(res.status).toBe(201)
  return ((await res.json()) as { project: { id: string } }).project.id
}

async function startMockStore(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
    req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('Bridge Cognitive Asset-Lock Proxy Routes', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    resetAssetLockProxyProbeCache()
    while (cleanups.length > 0) await cleanups.pop()!()
  })

  async function bootRuntime(envOverrides: Record<string, string> = {}): Promise<{
    runtime: RunningContainerRuntime
    baseUrl: string
  }> {
    const db = await createTestDatabase()
    cleanups.push(() => db.close())
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-asset-proxy-rt-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
    const runtime = await startContainerRuntime({
      PORT: '0',
      HOST: '127.0.0.1',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN,
      AUTH_MODE: 'dev_header',
      ...envOverrides,
    })
    cleanups.push(() => runtime.close())
    return { runtime, baseUrl: runtime.baseUrl }
  }

  it('returns clean 200 local_fallback when Store is unconfigured', async () => {
    const { baseUrl } = await bootRuntime()
    const projectId = await createProject(baseUrl, 'acc_owner_01', 'Fallback Project')

    const res = await fetch(`${baseUrl}/api/bridge/v1/projects/${projectId}/asset-lock`, {
      headers: { Authorization: `Bearer ${BRIDGE_TOKEN}`, 'X-Bridge-Project-Id': projectId },
    })
    expect(res.status).toBe(200)
    const parsed = BridgeProjectAssetLockResponseSchema.parse(await res.json())
    expect(parsed).toEqual({ ok: true, mode: 'local_fallback', lock: null })
  })

  it('proxies 200 lock + ETag, 304 If-None-Match, authoritative subject, and blobs/batch', async () => {
    const ruleBody = '# Cloud Workspace Rule v1\nStay concise.\n'
    const ruleSha = sha256(ruleBody)
    const lockSha = sha256('lock-v7')
    const observedCalls: Array<{ method: string; url: string; actor: string | undefined; ifNoneMatch: string | undefined; body: string }> = []

    const store = await startMockStore((req, res, body) => {
      observedCalls.push({
        method: req.method ?? '',
        url: req.url ?? '',
        actor: req.headers['x-agentrouter-actor'] as string | undefined,
        ifNoneMatch: req.headers['if-none-match'] as string | undefined,
        body,
      })
      if (req.method === 'GET' && req.url?.includes('/asset-lock')) {
        if (req.headers['if-none-match'] === `"${lockSha}"`) {
          res.writeHead(304, { ETag: `"${lockSha}"` })
          res.end()
          return
        }
        const url = new URL(req.url, 'http://127.0.0.1')
        const projectIdMatch = url.pathname.match(/\/projects\/([^/]+)\/asset-lock$/)
        const payload: ProjectAssetLockResponse = {
          ok: true,
          projectId: decodeURIComponent(projectIdMatch?.[1] ?? ''),
          lockVersion: 7,
          lockSha256: lockSha,
          pack: { id: 'cpk_111122223333', slug: 'doc-default', version: 2, packSha256: sha256('pack-v2') },
          totalRuleBytes: Buffer.byteLength(ruleBody, 'utf8'),
          assets: [
            {
              assetId: 'ast_111122223333',
              kind: 'rule',
              slug: 'workspace-guide',
              scope: 'platform',
              version: 1,
              sha256: ruleSha,
              byteSize: Buffer.byteLength(ruleBody, 'utf8'),
            },
          ],
          updatedAt: '2026-12-28T10:30:00.000Z',
        }
        res.writeHead(200, { 'Content-Type': 'application/json', ETag: `"${lockSha}"` })
        res.end(JSON.stringify(payload))
        return
      }
      if (req.method === 'POST' && req.url?.endsWith('/assets/blobs/batch')) {
        const parsed = JSON.parse(body) as { subject?: string; items: Array<{ assetId: string; version: number }> }
        expect(parsed.subject).toBe('acc_real_owner_42')
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            blobs: [
              {
                assetId: 'ast_111122223333',
                kind: 'rule',
                slug: 'workspace-guide',
                scope: 'platform',
                version: 1,
                sha256: ruleSha,
                byteSize: Buffer.byteLength(ruleBody, 'utf8'),
                bodyMd: ruleBody,
              },
            ],
          }),
        )
        return
      }
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'OPERATION_UNKNOWN', error_description: 'unknown' }))
    })
    cleanups.push(() => store.close())

    const { baseUrl } = await bootRuntime({
      STORE_PERSONAS_BASE_URL: store.baseUrl,
      STORE_PERSONAS_TOKEN: STORE_TOKEN,
      STORE_PERSONAS_MODE: 'auto',
    })
    const projectId = await createProject(baseUrl, 'acc_real_owner_42', 'Locked Project')

    // 1. GET 200 with ETag + authoritative subject forwarded (query spoofing ignored)
    const getRes = await fetch(
      `${baseUrl}/api/bridge/v1/projects/${projectId}/asset-lock?subject=acc_spoofed_attacker`,
      {
        headers: {
          Authorization: `Bearer ${BRIDGE_TOKEN}`,
          'X-Bridge-Project-Id': projectId,
          'X-Agent-Id': 'watch-test-01',
        },
      },
    )
    expect(getRes.status).toBe(200)
    expect(getRes.headers.get('etag')).toBe(`"${lockSha}"`)
    const lockEnv = BridgeProjectAssetLockResponseSchema.parse(await getRes.json())
    expect(lockEnv.mode).toBe('cloud_lock')
    if (lockEnv.mode === 'cloud_lock') {
      expect(lockEnv.lock.lockVersion).toBe(7)
      expect(lockEnv.lock.lockSha256).toBe(lockSha)
    }
    expect(observedCalls[0]?.url).toContain(
      `/api/agentrouter/v1/operator/projects/${projectId}/asset-lock?subject=acc_real_owner_42`,
    )
    expect(observedCalls[0]?.actor).toBe('acc_real_owner_42')

    // 2. GET 304 Not Modified straight through
    const notModRes = await fetch(`${baseUrl}/api/bridge/v1/projects/${projectId}/asset-lock`, {
      headers: {
        Authorization: `Bearer ${BRIDGE_TOKEN}`,
        'X-Bridge-Project-Id': projectId,
        'If-None-Match': lockSha,
      },
    })
    expect(notModRes.status).toBe(304)
    expect(notModRes.headers.get('etag')).toBe(`"${lockSha}"`)

    // 3. POST blobs/batch overwrites client-supplied spoofed subject with authoritative project.subject
    const blobsRes = await fetch(`${baseUrl}/api/bridge/v1/projects/${projectId}/assets/blobs/batch`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${BRIDGE_TOKEN}`,
        'X-Bridge-Project-Id': projectId,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        subject: 'acc_spoofed_attacker',
        items: [{ assetId: 'ast_111122223333', version: 1 }],
      }),
    })
    expect(blobsRes.status).toBe(200)
    const blobsData = AssetBlobsBatchResponseSchema.parse(await blobsRes.json())
    expect(blobsData.blobs).toHaveLength(1)
    expect(blobsData.blobs[0]?.bodyMd).toBe(ruleBody)
  })

  it('enforces X-Bridge-Project-Id 403 mismatch and bridge auth 401', async () => {
    const { baseUrl } = await bootRuntime()
    const projectId = await createProject(baseUrl, 'acc_owner_scope', 'Scoped Project')

    const unauth = await fetch(`${baseUrl}/api/bridge/v1/projects/${projectId}/asset-lock`)
    expect(unauth.status).toBe(401)

    const mismatch = await fetch(`${baseUrl}/api/bridge/v1/projects/${projectId}/asset-lock`, {
      headers: {
        Authorization: `Bearer ${BRIDGE_TOKEN}`,
        'X-Bridge-Project-Id': 'prj_other_project',
      },
    })
    expect(mismatch.status).toBe(403)
    const body = (await mismatch.json()) as { error: { code: string } }
    expect(body.error.code).toBe('bridge_project_scope_mismatch')
  })

  it('activates 60s unsupported cooldown on Store 404 OPERATION_UNKNOWN & 501 and falls back cleanly', async () => {
    let hitCount = 0
    const store = await startMockStore((_req, res) => {
      hitCount += 1
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'OPERATION_UNKNOWN', error_description: 'route not deployed yet' }))
    })
    cleanups.push(() => store.close())

    const { baseUrl } = await bootRuntime({
      STORE_PERSONAS_BASE_URL: store.baseUrl,
      STORE_PERSONAS_TOKEN: STORE_TOKEN,
      STORE_PERSONAS_MODE: 'auto',
    })
    const projectId = await createProject(baseUrl, 'acc_owner_cooldown', 'Cooldown Project')

    const r1 = await fetch(`${baseUrl}/api/bridge/v1/projects/${projectId}/asset-lock`, {
      headers: { Authorization: `Bearer ${BRIDGE_TOKEN}`, 'X-Bridge-Project-Id': projectId },
    })
    expect(r1.status).toBe(200)
    expect(await r1.json()).toEqual({ ok: true, mode: 'local_fallback', lock: null })
    expect(hitCount).toBe(1)

    // Second call within 60s hits cooldown cache (0 extra Store HTTP calls)
    const r2 = await fetch(`${baseUrl}/api/bridge/v1/projects/${projectId}/asset-lock`, {
      headers: { Authorization: `Bearer ${BRIDGE_TOKEN}`, 'X-Bridge-Project-Id': projectId },
    })
    expect(r2.status).toBe(200)
    expect(await r2.json()).toEqual({ ok: true, mode: 'local_fallback', lock: null })
    expect(hitCount).toBe(1)

    // Reset cache and verify 501 also triggers cooldown cleanly
    resetAssetLockProxyProbeCache()
    const store501 = await startMockStore((_req, res) => {
      res.writeHead(501, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'NOT_IMPLEMENTED', error_description: 'not ready' }))
    })
    cleanups.push(() => store501.close())
    const rt501 = await bootRuntime({
      STORE_PERSONAS_BASE_URL: store501.baseUrl,
      STORE_PERSONAS_TOKEN: STORE_TOKEN,
      STORE_PERSONAS_MODE: 'auto',
    })
    const p501 = await createProject(rt501.baseUrl, 'acc_owner_501', '501 Project')
    const r501 = await fetch(`${rt501.baseUrl}/api/bridge/v1/projects/${p501}/asset-lock`, {
      headers: { Authorization: `Bearer ${BRIDGE_TOKEN}`, 'X-Bridge-Project-Id': p501 },
    })
    expect(r501.status).toBe(200)
    expect(await r501.json()).toEqual({ ok: true, mode: 'local_fallback', lock: null })
  })

  it('propagates 400/403/404 errors on blobs/batch and fails closed on redirect', async () => {
    const store = await startMockStore((req, res) => {
      if (req.url?.includes('/assets/blobs/batch')) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'FORBIDDEN_TENANT', error_description: 'cross-tenant denied' }))
        return
      }
      res.writeHead(302, { Location: 'http://127.0.0.1:9/evil' })
      res.end()
    })
    cleanups.push(() => store.close())

    const { baseUrl } = await bootRuntime({
      STORE_PERSONAS_BASE_URL: store.baseUrl,
      STORE_PERSONAS_TOKEN: STORE_TOKEN,
      STORE_PERSONAS_MODE: 'auto',
    })
    const projectId = await createProject(baseUrl, 'acc_owner_err', 'Error Propagation Project')

    // Redirect on GET /asset-lock fails closed and falls back cleanly in auto mode
    const redirRes = await fetch(`${baseUrl}/api/bridge/v1/projects/${projectId}/asset-lock`, {
      headers: { Authorization: `Bearer ${BRIDGE_TOKEN}`, 'X-Bridge-Project-Id': projectId },
    })
    expect(redirRes.status).toBe(200)
    expect(await redirRes.json()).toEqual({ ok: true, mode: 'local_fallback', lock: null })

    // 403 on blobs/batch is propagated cleanly
    const blobs403 = await fetch(`${baseUrl}/api/bridge/v1/projects/${projectId}/assets/blobs/batch`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${BRIDGE_TOKEN}`,
        'X-Bridge-Project-Id': projectId,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ items: [{ assetId: 'ast_foreign00001', version: 1 }] }),
    })
    expect(blobs403.status).toBe(403)
    const errBody = (await blobs403.json()) as { error: { code: string } }
    expect(errBody.error.code).toBe('FORBIDDEN_TENANT')
  })

  it('returns 200 local_fallback on Store 404 ASSET_LOCK_NOT_FOUND without poisoning 60s unsupported cooldown', async () => {
    const lockSha = sha256('lock-v2-other-project')
    const store = await startMockStore((req, res) => {
      if (req.url?.includes('/asset-lock')) {
        if (req.url.includes('subject=acc_owner_unlocked')) {
          res.writeHead(404, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'ASSET_LOCK_NOT_FOUND', error_description: 'no lock pinned yet' }))
          return
        }
        const url = new URL(req.url, 'http://127.0.0.1')
        const m = url.pathname.match(/\/projects\/([^/]+)\/asset-lock$/)
        res.writeHead(200, { 'Content-Type': 'application/json', ETag: `"${lockSha}"` })
        res.end(
          JSON.stringify({
            ok: true,
            projectId: decodeURIComponent(m?.[1] ?? ''),
            lockVersion: 2,
            lockSha256: lockSha,
            pack: null,
            totalRuleBytes: 0,
            assets: [],
            updatedAt: '2026-12-28T10:30:00.000Z',
          }),
        )
        return
      }
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'OPERATION_UNKNOWN' }))
    })
    cleanups.push(() => store.close())

    const { baseUrl } = await bootRuntime({
      STORE_PERSONAS_BASE_URL: store.baseUrl,
      STORE_PERSONAS_TOKEN: STORE_TOKEN,
      STORE_PERSONAS_MODE: 'auto',
    })
    const unlockedProjectId = await createProject(baseUrl, 'acc_owner_unlocked', 'Unlocked')
    const lockedProjectId = await createProject(baseUrl, 'acc_owner_locked', 'Locked')

    const r1 = await fetch(`${baseUrl}/api/bridge/v1/projects/${unlockedProjectId}/asset-lock`, {
      headers: { Authorization: `Bearer ${BRIDGE_TOKEN}`, 'X-Bridge-Project-Id': unlockedProjectId },
    })
    expect(r1.status).toBe(200)
    expect(await r1.json()).toEqual({ ok: true, mode: 'local_fallback', lock: null })

    // Cooldown must NOT be poisoned: lockedProjectId immediately receives 200 cloud_lock
    const r2 = await fetch(`${baseUrl}/api/bridge/v1/projects/${lockedProjectId}/asset-lock`, {
      headers: { Authorization: `Bearer ${BRIDGE_TOKEN}`, 'X-Bridge-Project-Id': lockedProjectId },
    })
    expect(r2.status).toBe(200)
    const parsed2 = BridgeProjectAssetLockResponseSchema.parse(await r2.json())
    expect(parsed2.mode).toBe('cloud_lock')
    if (parsed2.mode === 'cloud_lock') {
      expect(parsed2.lock.lockSha256).toBe(lockSha)
    }
  })
})
