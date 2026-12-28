import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EXTERNAL_INGEST_DEFAULTS } from '../../../packages/container-protocol/src/external-ingest.ts'
import { DEFAULT_GENERIC_CONTAINER } from '../server/config.ts'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import {
  WECHAT_OUTBOUND_LARGE_FILE_MAX_RETRIES,
  WECHAT_OUTBOUND_LARGE_FILE_THRESHOLD_BYTES,
  WECHAT_OUTBOUND_LARGE_FILE_TIMEOUT_MS,
  WECHAT_OUTBOUND_UPLOAD_TIMEOUT_MS,
  createExternalIngestDomain,
  ensureExternalIngestSchema,
  loadExternalIngestConfig,
  uploadWechatIlinkFile,
  WechatIlinkProtocolClient,
} from '../server/domains/external-ingest/index.ts'
import { SandboxStorage } from '../server/storage.ts'
import { ContainerStore } from '../server/store.ts'

async function createPglitePool(): Promise<{ pool: Pool; close: () => Promise<void> }> {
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

describe('WeChat iLink >=1 MiB Large-File CDN Upload Fast-Fallback', () => {
  let tmpDir: string
  let pool: Pool
  let closeDb: () => Promise<void>
  let storage: SandboxStorage
  let store: ContainerStore

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-wx-large-fastfb-'))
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

  it('exposes 1 MiB / 12s / single-attempt defaults and supports env overrides', () => {
    expect(WECHAT_OUTBOUND_UPLOAD_TIMEOUT_MS).toBe(45_000)
    expect(WECHAT_OUTBOUND_LARGE_FILE_THRESHOLD_BYTES).toBe(1024 * 1024)
    expect(WECHAT_OUTBOUND_LARGE_FILE_TIMEOUT_MS).toBe(12_000)
    expect(WECHAT_OUTBOUND_LARGE_FILE_MAX_RETRIES).toBe(1)
    expect(EXTERNAL_INGEST_DEFAULTS.WECHAT_OUTBOUND_LARGE_FILE_THRESHOLD_BYTES).toBe(1024 * 1024)
    expect(EXTERNAL_INGEST_DEFAULTS.WECHAT_OUTBOUND_LARGE_FILE_TIMEOUT_MS).toBe(12_000)

    const loaded = loadExternalIngestConfig({
      WECHAT_OUTBOUND_UPLOAD_TIMEOUT_MS: '30000',
      WECHAT_OUTBOUND_LARGE_FILE_THRESHOLD_BYTES: String(2 * 1024 * 1024),
      WECHAT_OUTBOUND_LARGE_FILE_TIMEOUT_MS: '10000',
    })
    expect(loaded.wechatOutboundUploadTimeoutMs).toBe(30_000)
    expect(loaded.wechatOutboundLargeFileThresholdBytes).toBe(2 * 1024 * 1024)
    expect(loaded.wechatOutboundLargeFileTimeoutMs).toBe(10_000)
  })

  it('fast-falls back >=1 MiB stalling uploads in <=largeFileTimeoutMs with 1 CDN attempt while preserving <1 MiB native delivery & security guards', async () => {
    let cdnAttemptCount = 0
    let cdnMode: 'stall_large_fast_small' | 'slow_small_ok' = 'stall_large_fast_small'
    let uploadUrlOverride: string | null = null

    const cdnServer = await startFakeHttpServer((req, res) => {
      cdnAttemptCount += 1
      const contentLen = Number(req.headers['content-length'] ?? '0')
      if (cdnMode === 'stall_large_fast_small' && contentLen >= 1024 * 1024) {
        // Simulate cross-border Tencent CDN stall on >=1 MiB payload
        const t = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'x-encrypted-param': 'enc_too_late' })
            res.end()
          }
        }, 10_000)
        t.unref?.()
        return
      }
      if (cdnMode === 'slow_small_ok') {
        // Slower than largeFileTimeoutMs (650ms) but well under small-file timeout (45s)
        const t = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'x-encrypted-param': 'enc_small_slow_ok' })
            res.end()
          }
        }, 900)
        t.unref?.()
        return
      }
      res.writeHead(200, { 'x-encrypted-param': 'enc_small_fast_ok' })
      res.end()
    })

    const ilinkServer = await startFakeHttpServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (u.pathname === '/ilink/bot/getuploadurl') {
        res.end(
          JSON.stringify({
            ret: 0,
            upload_full_url: uploadUrlOverride ?? `${cdnServer.origin}/c2c/upload?p=test`,
          }),
        )
        return
      }
      res.end(JSON.stringify({ ret: 0 }))
    })

    try {
      const { project } = await store.createProject('usr_wx_fastfb', {
        title: 'WeChat Large File Fast Fallback',
      })

      // 1.6 MiB PPTX payload (>= 1 MiB threshold)
      const largeBytes = Buffer.alloc(Math.floor(1.6 * 1024 * 1024), 0x50)
      largeBytes[0] = 0x50
      largeBytes[1] = 0x4b
      largeBytes[2] = 0x03
      largeBytes[3] = 0x04
      const largePptx = await store.uploadFile({
        projectId: project.id,
        expectedSubject: 'usr_wx_fastfb',
        area: 'deliverables',
        relativePath: '需求说明_V1.4.pptx',
        filename: '需求说明_V1.4.pptx',
        mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        uploadedBy: 'agent',
        data: largeBytes,
      })

      // 16 KB DOCX payload (< 1 MiB threshold)
      const smallBytes = Buffer.alloc(16 * 1024, 0x41)
      smallBytes[0] = 0x50
      smallBytes[1] = 0x4b
      smallBytes[2] = 0x03
      smallBytes[3] = 0x04
      const smallDocx = await store.uploadFile({
        projectId: project.id,
        expectedSubject: 'usr_wx_fastfb',
        area: 'deliverables',
        relativePath: '摘要_V1.4.docx',
        filename: '摘要_V1.4.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        uploadedBy: 'agent',
        data: smallBytes,
      })

      // Spoofed SVG disguised as large PNG (security guard must still reject 415 BEFORE CDN upload)
      const spoofedLargePng = await store.uploadFile({
        projectId: project.id,
        expectedSubject: 'usr_wx_fastfb',
        area: 'deliverables',
        relativePath: 'spoofed.png',
        filename: 'spoofed.png',
        mimeType: 'image/png',
        uploadedBy: 'agent',
        data: Buffer.concat([
          Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>x</script></svg>'),
          Buffer.alloc(1024 * 1024, 0x20),
        ]),
      })

      const domain = createExternalIngestDomain({
        pool,
        store,
        storage,
        config: { masterKey: 'f'.repeat(64), batchPollIntervalMs: 0 },
        claimScanIntervalMs: 0,
        wechatIlink: {
          protocol: {
            baseUrl: ilinkServer.origin,
            allowedOriginsForTest: new Set([ilinkServer.origin]),
          },
          cdnBaseUrl: cdnServer.origin,
          outboundUploadTimeoutMs: 45_000,
          outboundLargeFileThresholdBytes: 1024 * 1024,
          outboundLargeFileTimeoutMs: 650,
          cdnUploadOptions: {
            allowedOriginsForTest: new Set([cdnServer.origin]),
            retryDelayMs: 0,
          },
        },
      })

      const ep = await domain.createEndpoint(
        'usr_wx_fastfb',
        { kind: 'wechat_ilink', displayName: 'FastFB', status: 'active' },
        {
          bot_token: 'tok_fastfb',
          ilink_bot_id: 'bot_fastfb@im.bot',
          baseurl: ilinkServer.origin,
          ilink_user_id: 'u_fastfb@im.wechat',
          cdn_baseurl: cdnServer.origin,
          context_token: 'ctx_fastfb',
          context_token_updated_at: new Date().toISOString(),
        },
      )

      try {
        // 1. Mixed batch: [1.6 MiB stalling PPTX, 16 KB fast DOCX]
        // PPTX must fast-fallback to read-only share link (~650ms, 1 attempt) instead of stalling 45s;
        // DOCX must still succeed natively!
        cdnAttemptCount = 0
        cdnMode = 'stall_large_fast_small'
        const t0 = Date.now()
        const mixedRes = await domain.replyExternalChannel({
          endpointId: ep.id,
          rawBody: {
            projectId: project.id,
            text: '交付物已整理完毕',
            attachFileIds: [largePptx.id, smallDocx.id],
          },
          publicBaseUrl: 'https://app-bid.example.com',
        })
        const elapsedMs = Date.now() - t0
        expect(elapsedMs).toBeLessThan(3_000)
        // Exactly 1 attempt for large PPTX (no multi-attempt retry stall) + 1 attempt for small DOCX
        expect(cdnAttemptCount).toBe(2)
        expect(mixedRes.attachments[0]).toMatchObject({
          fileId: largePptx.id,
          mode: 'share_link_fallback',
          reason: 'cdn_upload_timeout',
        })
        expect(mixedRes.attachments[0]?.shareUrl).toMatch(/^https:\/\/app-bid\.example\.com\/share\//)
        expect(mixedRes.attachments[1]).toMatchObject({
          fileId: smallDocx.id,
          mode: 'native_attachment',
        })

        // 2. Small file (< 1 MiB) taking 900ms (> 650ms largeFileTimeoutMs) still succeeds natively!
        cdnMode = 'slow_small_ok'
        const smallSlowRes = await domain.replyExternalChannel({
          endpointId: ep.id,
          rawBody: {
            projectId: project.id,
            text: '小文件正常发送',
            attachFileIds: [smallDocx.id],
          },
          publicBaseUrl: 'https://app-bid.example.com',
        })
        expect(smallSlowRes.attachments[0]).toMatchObject({
          fileId: smallDocx.id,
          mode: 'native_attachment',
        })

        // 3. Security guard: spoofed large PNG rejected with HTTP 415 with ZERO CDN attempts
        const attemptsBeforeSpoof = cdnAttemptCount
        await expect(
          domain.replyExternalChannel({
            endpointId: ep.id,
            rawBody: {
              projectId: project.id,
              text: 'spoof',
              attachFileIds: [spoofedLargePng.id],
            },
            publicBaseUrl: 'https://app-bid.example.com',
          }),
        ).rejects.toMatchObject({ status: 415, code: 'invalid_image_magic' })
        expect(cdnAttemptCount).toBe(attemptsBeforeSpoof)

        // 4. Security guard: non-allowlisted CDN host on >=1 MiB file still throws SSRF block (no fallback!)
        uploadUrlOverride = 'https://evil.attacker.example/c2c/upload?p=1'
        const proto = new WechatIlinkProtocolClient({
          baseUrl: ilinkServer.origin,
          allowedOriginsForTest: new Set([ilinkServer.origin]),
        })
        await expect(
          uploadWechatIlinkFile({
            protocolClient: proto,
            botToken: 'tok_fastfb',
            toUserId: 'u_fastfb@im.wechat',
            plaintext: largeBytes,
            largeFileTimeoutMs: 650,
          }),
        ).rejects.toMatchObject({ status: 400, code: 'wechat_cdn_ssrf_blocked' })
      } finally {
        await domain.stop()
      }
    } finally {
      await closeHttpServer(ilinkServer.server)
      await closeHttpServer(cdnServer.server)
    }
  })
})
