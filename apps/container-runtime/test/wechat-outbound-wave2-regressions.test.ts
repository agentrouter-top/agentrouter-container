import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_GENERIC_CONTAINER } from '../server/config.ts'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import {
  ExternalCredentialVault,
  ExternalIngestService,
  PollerLeaseManager,
  WECHAT_OUTBOUND_UPLOAD_TIMEOUT_MS,
  createExternalIngestDomain,
  ensureExternalIngestSchema,
  uploadWechatIlinkFile,
  validateAndResolveUrlHop,
  WechatIlinkProtocolClient,
} from '../server/domains/external-ingest/index.ts'
import { EXTERNAL_INGEST_DEFAULTS } from '../../../packages/container-protocol/src/external-ingest.ts'
import { SandboxStorage } from '../server/storage.ts'
import { ContainerStore } from '../server/store.ts'

async function createPglitePool(): Promise<{ pool: Pool; connStr: string; close: () => Promise<void> }> {
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const match = socketServer.getServerConn().match(/:(\d+)$/)
  if (!match) throw new Error('Failed to parse PGLiteSocketServer port')
  const connStr = `postgres://postgres@127.0.0.1:${match[1]}/postgres`
  const pool = createDatabasePool(connStr)
  await bootstrapSchema(pool)
  await ensureExternalIngestSchema(pool)
  return {
    pool,
    connStr,
    close: async () => {
      await pool.end()
      await socketServer.stop()
      await pglite.close()
    },
  }
}

async function startFakeHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<{ server: Server; origin: string }> {
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      void Promise.resolve(handler(req, res)).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: String(err) }))
        }
      })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as AddressInfo
  return { server, origin: `http://127.0.0.1:${addr.port}` }
}

async function closeHttpServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

describe('Wave-2 Red-Team Regressions: WeChat 1.7MB CDN Upload (P1-1, P2-1, P2-2, P2-3)', () => {
  let tmpDir: string
  let pool: Pool
  let closeDb: () => Promise<void>
  let storage: SandboxStorage
  let store: ContainerStore

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-wx-wave2-'))
    const db = await createPglitePool()
    pool = db.pool
    closeDb = db.close
    storage = new SandboxStorage(tmpDir)
    await storage.ensureWritable()
    store = new ContainerStore({ pool, storage, container: DEFAULT_GENERIC_CONTAINER })
    await store.syncContainerConfig()
  })

  afterAll(async () => {
    await closeDb()
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('P1-1 & P2-3: 45s/60s budgets, IPv4-first multi-IP retry rotation, cdn_upload_timeout & pre-upload 415 check', async () => {
    expect(WECHAT_OUTBOUND_UPLOAD_TIMEOUT_MS).toBe(45_000)
    expect(EXTERNAL_INGEST_DEFAULTS.WECHAT_OUTBOUND_TOTAL_UPLOAD_BUDGET_MS).toBe(60_000)

    const hop = await validateAndResolveUrlHop('https://novac2c.cdn.weixin.qq.com/c2c/upload', {
      lookupFn: async () => [
        { address: '240e:928:1400:10::1', family: 6 },
        { address: '183.3.226.35', family: 4 },
        { address: '183.3.226.36', family: 4 },
      ],
    })
    expect(hop.pinnedAddress).toBe('183.3.226.35')
    expect(hop.pinnedFamily).toBe(4)
    expect(hop.pinnedAddresses?.map((a) => a.address)).toEqual([
      '183.3.226.35',
      '183.3.226.36',
      '240e:928:1400:10::1',
    ])

    let hits = 0
    const rotatingCdn = await startFakeHttpServer((_req, res) => {
      hits += 1
      if (hits === 1) {
        res.writeHead(502)
        res.end('ip1 fail')
        return
      }
      res.writeHead(200, { 'x-encrypted-param': 'enc_rotated_ok' })
      res.end()
    })
    const rotatingPort = new URL(rotatingCdn.origin).port
    let ilinkUploadTarget = `http://novac2c.cdn.weixin.qq.com:${rotatingPort}/c2c/upload?p=1`
    const ilink = await startFakeHttpServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (u.pathname === '/ilink/bot/getuploadurl') {
        res.end(JSON.stringify({ ret: 0, upload_full_url: ilinkUploadTarget }))
        return
      }
      res.end(JSON.stringify({ ret: 0 }))
    })
    const slowCdn = await startFakeHttpServer((_req, res) => {
      const t = setTimeout(() => {
        res.writeHead(200)
        res.end()
      }, 1_500)
      t.unref?.()
    })
    const seenMappedIps: string[] = []
    try {
      const proto = new WechatIlinkProtocolClient({
        baseUrl: ilink.origin,
        allowedOriginsForTest: new Set([ilink.origin]),
      })
      const rotated = await uploadWechatIlinkFile({
        protocolClient: proto,
        botToken: 'tok_rotate',
        toUserId: 'u_rot',
        plaintext: Buffer.from('hello-rotate'),
        cdnUploadOptions: {
          allowedOriginsForTest: new Set([`http://novac2c.cdn.weixin.qq.com:${rotatingPort}`]),
          lookupFn: async () => [
            { address: '240e:928:1400:10::1', family: 6 },
            { address: '183.3.226.35', family: 4 },
            { address: '183.3.226.36', family: 4 },
          ],
          connectAddressMapper: (ip) => {
            seenMappedIps.push(ip)
            return { address: '127.0.0.1', family: 4 }
          },
          maxRetries: 2,
          retryDelayMs: 0,
        },
      })
      expect(rotated.downloadEncryptedQueryParam).toBe('enc_rotated_ok')
      expect(seenMappedIps).toEqual(['183.3.226.35', '183.3.226.36'])

      // P2-3: [good.docx, spoofed.png] rejects 415 with 0 CDN uploads; P1-1 timeout surfaces cdn_upload_timeout
      const { project } = await store.createProject('usr_preval', { title: 'Pre-validate & Timeout' })
      const goodDocx = await store.uploadFile({
        projectId: project.id,
        expectedSubject: 'usr_preval',
        area: 'deliverables',
        relativePath: 'ok.docx',
        filename: 'ok.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        uploadedBy: 'agent',
        data: Buffer.from('PK\x03\x04valid-docx'),
      })
      const spoofedPng = await store.uploadFile({
        projectId: project.id,
        expectedSubject: 'usr_preval',
        area: 'deliverables',
        relativePath: 'evil.png',
        filename: 'evil.png',
        mimeType: 'image/png',
        uploadedBy: 'agent',
        data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      })
      const hitsBefore = hits
      const domain = createExternalIngestDomain({
        pool,
        store,
        storage,
        config: { masterKey: 'd'.repeat(64), batchPollIntervalMs: 0 },
        claimScanIntervalMs: 0,
        wechatIlink: {
          protocol: { baseUrl: ilink.origin, allowedOriginsForTest: new Set([ilink.origin]) },
          cdnBaseUrl: slowCdn.origin,
          outboundUploadTimeoutMs: 550,
          cdnUploadOptions: {
            allowedOriginsForTest: new Set([slowCdn.origin, rotatingCdn.origin]),
            maxRetries: 1,
            retryDelayMs: 0,
          },
        },
      })
      const ep = await domain.createEndpoint(
        'usr_preval',
        { kind: 'wechat_ilink', displayName: 'Preval', status: 'active' },
        {
          bot_token: 'tok_pv',
          ilink_bot_id: 'bot_pv@im.bot',
          baseurl: ilink.origin,
          ilink_user_id: 'pv@im.wechat',
          cdn_baseurl: slowCdn.origin,
          context_token: 'ctx_pv',
          context_token_updated_at: new Date().toISOString(),
        },
      )
      try {
        await expect(
          domain.replyExternalChannel({
            endpointId: ep.id,
            rawBody: { projectId: project.id, text: 'files', attachFileIds: [goodDocx.id, spoofedPng.id] },
            publicBaseUrl: 'https://app-bid.example.com',
          }),
        ).rejects.toMatchObject({ status: 415 })
        expect(hits).toBe(hitsBefore)

        ilinkUploadTarget = `${slowCdn.origin}/c2c/upload?p=slow`
        const timeoutRes = await domain.replyExternalChannel({
          endpointId: ep.id,
          rawBody: { projectId: project.id, text: 'slow', attachFileIds: [goodDocx.id] },
          publicBaseUrl: 'https://app-bid.example.com',
        })
        expect(timeoutRes.attachments[0]).toMatchObject({
          mode: 'share_link_fallback',
          reason: 'cdn_upload_timeout',
        })
      } finally {
        await domain.stop()
      }
    } finally {
      await closeHttpServer(ilink.server)
      await closeHttpServer(rotatingCdn.server)
      await closeHttpServer(slowCdn.server)
    }
  })

  it('P2-1: ExternalIngestService preserves fromDueTimer on coalesced rerun so collecting batches are never dropped', async () => {
    const vault = new ExternalCredentialVault({ masterKey: 'e'.repeat(64) })
    const leaseManager = new PollerLeaseManager(pool, { claimScanIntervalMs: 0 })
    const batcher = new ExternalIngestService({
      pool,
      store,
      storage,
      vault,
      leaseManager,
      batchPollIntervalMs: 0,
    })
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let flushCalls = 0
    let rescheduleCalls = 0
    const internal = batcher as unknown as {
      flushDueBatchesOnce: () => Promise<unknown[]>
      rescheduleNextDueBatchFromDb: () => Promise<void>
      triggerFlushTick: (fromDueTimer?: boolean) => void
    }
    internal.flushDueBatchesOnce = async () => {
      flushCalls += 1
      if (flushCalls === 1) await firstGate
      return []
    }
    internal.rescheduleNextDueBatchFromDb = async () => {
      rescheduleCalls += 1
    }

    batcher.start()
    try {
      // Non-timer flush starts first; due-timer fires while it is still in flight
      internal.triggerFlushTick(false)
      internal.triggerFlushTick(true)
      releaseFirst()
      await new Promise((resolve) => setTimeout(resolve, 40))
      expect(flushCalls).toBe(2)
      expect(rescheduleCalls).toBe(1)
    } finally {
      await batcher.stop()
    }
  })

  it('P2-2: ensureExternalIngestSchema scopes information_schema.columns probe to current_schema()', async () => {
    const freshPglite = new PGlite()
    await freshPglite.waitReady
    const freshSock = new PGLiteSocketServer({ db: freshPglite, host: '127.0.0.1', port: 0 })
    await freshSock.start()
    const portMatch = freshSock.getServerConn().match(/:(\d+)$/)
    if (!portMatch) throw new Error('Failed to parse PGLiteSocketServer port')
    const connStr = `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`
    const setupPool = createDatabasePool(connStr)
    try {
      await bootstrapSchema(setupPool)
      await ensureExternalIngestSchema(setupPool)
      await setupPool.query(`CREATE SCHEMA IF NOT EXISTS decoy_p22`)
      await setupPool.query(
        `CREATE TABLE decoy_p22.external_endpoints (id TEXT PRIMARY KEY, debounce_window_ms INTEGER NOT NULL DEFAULT 5000)`,
      )
      await setupPool.query(`ALTER TABLE public.external_endpoints ALTER COLUMN debounce_window_ms SET DEFAULT 20000`)
    } finally {
      await setupPool.end()
    }
    const probePool = createDatabasePool(connStr)
    try {
      await ensureExternalIngestSchema(probePool)
      const col = await probePool.query(
        `SELECT column_default FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'external_endpoints' AND column_name = 'debounce_window_ms'`,
      )
      expect(String(col.rows[0]?.column_default ?? '')).toContain('5000')
    } finally {
      await probePool.end()
      await freshSock.stop()
      await freshPglite.close()
    }
  })
})
