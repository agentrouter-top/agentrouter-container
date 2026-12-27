import { createHash } from 'node:crypto'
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
import { AgentBridgeClient } from '../../../packages/agent-bridge/src/client.ts'
import { AuthService } from '../server/auth.ts'
import { DEFAULT_GENERIC_CONTAINER, type RuntimeConfig } from '../server/config.ts'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import {
  ChannelReplyRateLimiter,
  ILINK_MESSAGE_ITEM_TYPE,
  ILINK_TYPING_STATUS,
  ILINK_UPLOAD_MEDIA_TYPE,
  WechatIlinkProtocolClient,
  aesEcbPaddedSize,
  classifyOutboundWechatAttachmentKind,
  createExternalIngestDomain,
  decryptWechatItemBytes,
  ensureExternalIngestSchema,
  loadExternalIngestConfig,
  sendWechatIlinkTyping,
  uploadWechatIlinkFile,
} from '../server/domains/external-ingest/index.ts'
import { createContainerRuntimeServer } from '../server/http.ts'
import { SandboxStorage } from '../server/storage.ts'
import { ContainerStore } from '../server/store.ts'

const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]),
  Buffer.alloc(128, 0x41),
])
const JPEG_BYTES = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]),
  Buffer.alloc(96, 0x42),
])
const WEBP_BYTES = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x40, 0x00, 0x00, 0x00]),
  Buffer.from('WEBPVP8 ', 'ascii'),
  Buffer.alloc(64, 0x43),
])
const GIF_BYTES = Buffer.concat([
  Buffer.from('GIF89a', 'ascii'),
  Buffer.from([0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00]),
  Buffer.alloc(64, 0x44),
])
const PDF_BYTES = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'utf8')

async function createPglitePool(): Promise<{ pool: Pool; close: () => Promise<void> }> {
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const match = socketServer.getServerConn().match(/:(\d+)$/)
  if (!match) throw new Error('Failed to parse PGLiteSocketServer port')
  const pool = createDatabasePool(`postgres://postgres@127.0.0.1:${match[1]}/postgres`)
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

function readRawBodyBuffer(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

async function startFakeHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: Buffer) => void | Promise<void>,
): Promise<{ server: Server; origin: string }> {
  const server = createServer((req, res) => {
    void readRawBodyBuffer(req)
      .then((body) => handler(req, res, body))
      .catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: String(err) }))
        }
      })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

const closeHttpServer = (server: Server): Promise<void> =>
  new Promise((resolve) => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  })

async function waitForCondition(fn: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`)
}

function makeTestConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    authMode: 'dev_header',
    bridgeToken: 'bridge-secret-fast-image-999',
    sessionSecret: 'session-secret-fast-image-123456',
    cookieSecure: false,
    operatorSubjects: [],
    container: DEFAULT_GENERIC_CONTAINER,
    aiAccessGate: {
      mode: 'open',
      allowlistAccounts: [],
      inviteCodes: [],
      rateLimitTurnsPerMinute: 100,
      rateLimitIpTurnsPerMinute: 100,
      concurrentTurnLockEnabled: false,
      inFlightTurnTtlSeconds: 60,
      dailyAccountTokenCap: 0,
      dailyProjectTurnCap: 0,
      globalDailyTokenCap: 0,
    },
    meshSameTenantPolicy: 'explicit_links_only',
    meshRateLimitPairPerMin: 20,
    wechatAllowFundedPilotGuests: false,
    externalIngest: {
      masterKey: '7'.repeat(64),
      previousMasterKeys: null,
      batchPollIntervalMs: 0,
      urlIngestMaxBytes: 5 * 1024 * 1024,
      urlIngestTimeoutMs: 15_000,
      urlIngestAllowedPorts: new Set([80, 443]),
      isProduction: false,
    },
    ...overrides,
  } as unknown as RuntimeConfig
}

describe('WeChat 5s Fast Debounce, Native Typing Indicator, Native Image/Sticker Bubbles & Large-File CDN Fix', () => {
  let pool: Pool
  let closeDb: () => Promise<void>
  let tmpDir: string
  let storage: SandboxStorage
  let store: ContainerStore

  beforeAll(async () => {
    const db = await createPglitePool()
    pool = db.pool
    closeDb = db.close
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-wx-fast-image-'))
    storage = new SandboxStorage(tmpDir)
    await storage.ensureWritable()
    store = new ContainerStore({ pool, storage, container: DEFAULT_GENERIC_CONTAINER })
    await store.syncContainerConfig()
  }, 30_000)

  afterAll(async () => {
    if (closeDb) await closeDb()
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true })
  })

  it('uploads & sends verified .png/.jpg/.webp/.gif as native image_item (type:2, media_type:1) with PR #102 round-trip decrypt fidelity, keeps .pdf as FILE, and rejects spoofed HTML/SVG', async () => {
    expect(classifyOutboundWechatAttachmentKind('chart.png', PNG_BYTES)).toBe('image')
    expect(classifyOutboundWechatAttachmentKind('PHOTO.JPEG', JPEG_BYTES)).toBe('image')
    expect(classifyOutboundWechatAttachmentKind('sticker.webp', WEBP_BYTES)).toBe('image')
    expect(classifyOutboundWechatAttachmentKind('party.gif', GIF_BYTES)).toBe('image')
    expect(classifyOutboundWechatAttachmentKind('report.pdf', PDF_BYTES)).toBe('file')
    expect(classifyOutboundWechatAttachmentKind('vector.svg', Buffer.from('<svg></svg>'))).toBe('file')

    for (const [badName, badData] of [
      ['spoof.png', Buffer.from('<svg onload="alert(1)"></svg>', 'utf8')],
      ['spoof.jpg', Buffer.from('<!DOCTYPE html><script>alert(1)</script>', 'utf8')],
      ['spoof.webp', Buffer.from('<?xml version="1.0"?><svg></svg>', 'utf8')],
      ['fake.gif', Buffer.from('NOT_A_GIF_HEADER', 'utf8')],
      ['wrong_ext.png', JPEG_BYTES],
    ] as const) {
      expect(() => classifyOutboundWechatAttachmentKind(badName, badData)).toThrowError(
        expect.objectContaining({ status: 415, code: 'invalid_image_magic' }),
      )
    }

    const getUploadUrlReqs: Array<Record<string, unknown>> = []
    const cdnUploads: Array<{ ciphertext: Buffer; contentLength: string | undefined; transferEncoding: string | undefined }> = []
    const sendMessageReqs: Array<{
      msg: {
        item_list: Array<{
          type: number
          image_item?: { media: { encrypt_query_param: string; aes_key: string; encrypt_type: number }; mid_size: number }
        }>
      }
    }> = []

    const cdn = await startFakeHttpServer((req, res, body) => {
      cdnUploads.push({
        ciphertext: Buffer.from(body),
        contentLength: req.headers['content-length'],
        transferEncoding: req.headers['transfer-encoding'],
      })
      res.writeHead(200, { 'x-encrypted-param': `enc_img_param_${cdnUploads.length}` })
      res.end()
    })

    const ilink = await startFakeHttpServer((req, res, body) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      const parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      if (u.pathname === '/ilink/bot/getuploadurl') {
        getUploadUrlReqs.push(parsed)
        res.end(JSON.stringify({ ret: 0, upload_full_url: `${cdn.origin}/c2c/upload?filekey=${parsed.filekey}` }))
        return
      }
      if (u.pathname === '/ilink/bot/sendmessage') {
        sendMessageReqs.push(parsed as (typeof sendMessageReqs)[number])
      }
      res.end(JSON.stringify({ ret: 0 }))
    })

    const clockMs = Date.parse('2026-12-27T18:00:00.000Z')
    const { project } = await store.createProject('usr_wx_img', { title: '图表与表情包交付' })
    const upload = (filename: string, mimeType: string, data: Buffer) =>
      store.uploadFile({
        projectId: project.id,
        expectedSubject: 'usr_wx_img',
        area: 'deliverables',
        lifecycleBucket: 'final',
        relativePath: filename,
        filename,
        mimeType,
        uploadedBy: 'agent',
        data,
      })

    const pngFile = await upload('架构图.png', 'image/png', PNG_BYTES)
    const { artifact: pngArtifact } = await store.artifacts.upsertArtifact(
      project.id,
      { fileId: pngFile.id, title: '架构图' },
      { createdBy: 'agent', expectedAccess: 'usr_wx_img' },
    )
    const gifFile = await upload('庆祝动图.gif', 'image/gif', GIF_BYTES)
    const webpFile = await upload('贴纸.webp', 'image/webp', WEBP_BYTES)
    const pdfFile = await upload('说明文档.pdf', 'application/pdf', PDF_BYTES)
    const spoofedPng = await upload(
      'spoofed.png',
      'image/png',
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>', 'utf8'),
    )

    const auth = new AuthService({
      authMode: 'dev_header',
      bridgeToken: 'bridge-secret-fast-image-999',
      sessionSecret: 'session-secret-fast-image-123456',
      cookieSecure: false,
    })
    const allowedOrigins = new Set([ilink.origin, cdn.origin])
    const domain = createExternalIngestDomain({
      pool,
      store,
      storage,
      config: { masterKey: '7'.repeat(64), batchPollIntervalMs: 0 },
      claimScanIntervalMs: 0,
      now: () => new Date(clockMs),
      replyRateLimiter: new ChannelReplyRateLimiter(20, 100),
      wechatIlink: {
        protocol: { baseUrl: ilink.origin, allowedOriginsForTest: allowedOrigins },
        cdnBaseUrl: cdn.origin,
        outboundMaxAttachments: 5,
        cdnUploadOptions: { allowedOriginsForTest: allowedOrigins, retryDelayMs: 0 },
      },
    })
    const ep = await domain.createEndpoint(
      'usr_wx_img',
      { kind: 'wechat_ilink', displayName: '图片测试微信', status: 'active' },
      {
        bot_token: 'wx_img_bot_tok',
        ilink_bot_id: 'bot_img@im.bot',
        baseurl: ilink.origin,
        ilink_user_id: 'img_owner@im.wechat',
        cdn_baseurl: cdn.origin,
        context_token: 'ctx_img_fresh_001',
        context_token_updated_at: new Date(clockMs - 30_000).toISOString(),
      },
    )

    const server = createContainerRuntimeServer({
      config: makeTestConfig({ publicBaseUrl: 'https://app-img.example.com' }),
      store,
      auth,
      externalIngest: domain,
    })
    const baseUrl = await server.start()

    try {
      const postReply = (payload: Record<string, unknown>) =>
        fetch(`${baseUrl}/api/bridge/v1/external-endpoints/${ep.id}/reply`, {
          method: 'POST',
          headers: { Authorization: 'Bearer bridge-secret-fast-image-999', 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        })

      const res = await postReply({
        projectId: project.id,
        text: '这是架构图、表情动图和文档，请查收！',
        attachArtifactIds: [pngArtifact.id],
        attachFileIds: [gifFile.id, webpFile.id, pdfFile.id],
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        attachments: Array<{ fileId: string; mode: string; mediaKind?: string }>
      }
      expect(body.attachments).toEqual([
        expect.objectContaining({ fileId: pngFile.id, mode: 'native_attachment', mediaKind: 'image' }),
        expect.objectContaining({ fileId: gifFile.id, mode: 'native_attachment', mediaKind: 'image' }),
        expect.objectContaining({ fileId: webpFile.id, mode: 'native_attachment', mediaKind: 'image' }),
        expect.objectContaining({ fileId: pdfFile.id, mode: 'native_attachment' }),
      ])
      expect(body.attachments[3]!.mediaKind).toBeUndefined()
      expect(getUploadUrlReqs.map((r) => r.media_type)).toEqual([
        ILINK_UPLOAD_MEDIA_TYPE.IMAGE,
        ILINK_UPLOAD_MEDIA_TYPE.IMAGE,
        ILINK_UPLOAD_MEDIA_TYPE.IMAGE,
        ILINK_UPLOAD_MEDIA_TYPE.FILE,
      ])
      expect(getUploadUrlReqs[0]).toMatchObject({
        rawsize: PNG_BYTES.byteLength,
        rawfilemd5: createHash('md5').update(PNG_BYTES).digest('hex'),
        filesize: aesEcbPaddedSize(PNG_BYTES.byteLength),
        no_need_thumb: true,
      })

      expect(sendMessageReqs).toHaveLength(5)
      expect(sendMessageReqs[0]!.msg.item_list[0]!.type).toBe(ILINK_MESSAGE_ITEM_TYPE.TEXT)

      for (const [idx, expected] of [PNG_BYTES, GIF_BYTES, WEBP_BYTES].entries()) {
        const sentItem = sendMessageReqs[idx + 1]!.msg.item_list[0]!
        expect(sentItem.type).toBe(ILINK_MESSAGE_ITEM_TYPE.IMAGE)
        expect(sentItem.image_item).toMatchObject({
          media: { encrypt_query_param: `enc_img_param_${idx + 1}`, encrypt_type: 1 },
          mid_size: aesEcbPaddedSize(expected.byteLength),
        })
        const decrypted = decryptWechatItemBytes(cdnUploads[idx]!.ciphertext, ILINK_MESSAGE_ITEM_TYPE.IMAGE, {
          mediaAesKeyBase64: sentItem.image_item!.media.aes_key,
        })
        expect(Buffer.compare(Buffer.from(decrypted), expected)).toBe(0)
        expect(cdnUploads[idx]!.transferEncoding).toBeUndefined()
        expect(Number(cdnUploads[idx]!.contentLength)).toBe(aesEcbPaddedSize(expected.byteLength))
      }
      expect(sendMessageReqs[4]!.msg.item_list[0]!.type).toBe(ILINK_MESSAGE_ITEM_TYPE.FILE)

      // Spoofed SVG disguised as .png -> 415 invalid_image_magic, ZERO CDN upload or sendmessage!
      const uploadsBefore = cdnUploads.length
      const sendsBefore = sendMessageReqs.length
      const rSpoof = await postReply({ projectId: project.id, text: '伪装图', attachFileIds: [spoofedPng.id] })
      expect(rSpoof.status).toBe(415)
      expect(((await rSpoof.json()) as { error: { code: string } }).error.code).toBe('invalid_image_magic')
      expect(cdnUploads.length).toBe(uploadsBefore)
      expect(sendMessageReqs.length).toBe(sendsBefore)
    } finally {
      await server.stop({ maxDrainMs: 0 })
      await domain.stop()
      await closeHttpServer(ilink.server)
      await closeHttpServer(cdn.server)
    }
  })

  it('fixes sig_c4a42f4fda66: uploads 2 MB binary via DNS-pinned executePinnedCdnPost with explicit Content-Length (zero chunked) and falls back cleanly on slow CDN hang before Bridge client timeout', async () => {
    const twoMbPlain = Buffer.alloc(2 * 1024 * 1024, 0x5b)
    const expectedCipherLen = aesEcbPaddedSize(twoMbPlain.byteLength)
    let seenTransferEncoding: string | undefined
    let seenContentLength = 0
    let capturedCipher: Buffer = Buffer.alloc(0)

    const strictCdn = await startFakeHttpServer((req, res, body) => {
      seenTransferEncoding = req.headers['transfer-encoding']
      seenContentLength = Number(req.headers['content-length'] ?? 0)
      if (seenTransferEncoding || seenContentLength !== expectedCipherLen) {
        res.writeHead(400, { 'x-error-message': 'chunked_or_bad_content_length' })
        res.end()
        return
      }
      capturedCipher = body
      res.writeHead(200, { 'x-encrypted-param': 'enc_2mb_ok' })
      res.end()
    })
    const ilink2Mb = await startFakeHttpServer((_req, res, body) => {
      const parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ret: 0, upload_full_url: `${strictCdn.origin}/c2c/upload?filekey=${parsed.filekey}` }))
    })

    try {
      const protocolClient = new WechatIlinkProtocolClient({
        baseUrl: ilink2Mb.origin,
        allowedOriginsForTest: new Set([ilink2Mb.origin, strictCdn.origin]),
      })
      const uploaded = await uploadWechatIlinkFile({
        protocolClient,
        botToken: 'tok_2mb',
        toUserId: 'pilot@im.wechat',
        plaintext: twoMbPlain,
        baseUrlOverride: ilink2Mb.origin,
        cdnBaseUrl: strictCdn.origin,
        cdnUploadOptions: { allowedOriginsForTest: new Set([strictCdn.origin]), retryDelayMs: 0 },
      })
      expect(uploaded.downloadEncryptedQueryParam).toBe('enc_2mb_ok')
      expect(seenTransferEncoding).toBeUndefined()
      expect(seenContentLength).toBe(expectedCipherLen)
      const decrypted2Mb = decryptWechatItemBytes(capturedCipher, ILINK_MESSAGE_ITEM_TYPE.FILE, {
        mediaAesKeyBase64: uploaded.mediaAesKeyBase64,
      })
      expect(Buffer.compare(Buffer.from(decrypted2Mb), twoMbPlain)).toBe(0)
    } finally {
      await closeHttpServer(ilink2Mb.server)
      await closeHttpServer(strictCdn.server)
    }

    // Slow CDN hang exceeding server per-file timeout -> clean /share/:token fallback WELL before Bridge timeout!
    const hangingSockets: ServerResponse[] = []
    const hangingCdn = createServer((req, res) => {
      hangingSockets.push(res)
      req.resume()
    })
    await new Promise<void>((resolve) => hangingCdn.listen(0, '127.0.0.1', () => resolve()))
    const hangingCdnOrigin = `http://127.0.0.1:${(hangingCdn.address() as AddressInfo).port}`

    const sentTexts: string[] = []
    const ilinkHang = await startFakeHttpServer((req, res, body) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      const parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      if (u.pathname === '/ilink/bot/getuploadurl') {
        res.end(JSON.stringify({ ret: 0, upload_full_url: `${hangingCdnOrigin}/c2c/upload?filekey=${parsed.filekey}` }))
        return
      }
      if (u.pathname === '/ilink/bot/sendmessage') {
        const msg = parsed.msg as { item_list: Array<{ text_item?: { text: string } }> }
        if (msg.item_list[0]?.text_item?.text) sentTexts.push(msg.item_list[0].text_item.text)
      }
      res.end(JSON.stringify({ ret: 0 }))
    })

    const clockMs = Date.parse('2026-12-27T18:30:00.000Z')
    const { project } = await store.createProject('usr_hang_pilot', { title: '大文件超时兜底测试' })
    const bigDocx = await store.uploadFile({
      projectId: project.id,
      expectedSubject: 'usr_hang_pilot',
      area: 'deliverables',
      lifecycleBucket: 'final',
      relativePath: '完整方案_1.7MB.docx',
      filename: '完整方案_1.7MB.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      uploadedBy: 'agent',
      data: Buffer.alloc(64 * 1024, 0x37),
    })
    const secondDocx = await store.uploadFile({
      projectId: project.id,
      expectedSubject: 'usr_hang_pilot',
      area: 'deliverables',
      lifecycleBucket: 'final',
      relativePath: '附录报价.docx',
      filename: '附录报价.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      uploadedBy: 'agent',
      data: Buffer.alloc(16 * 1024, 0x38),
    })

    const auth = new AuthService({
      authMode: 'dev_header',
      bridgeToken: 'bridge-secret-fast-image-999',
      sessionSecret: 'session-secret-fast-image-123456',
      cookieSecure: false,
    })
    const allowedOrigins = new Set([ilinkHang.origin, hangingCdnOrigin])
    const domain = createExternalIngestDomain({
      pool,
      store,
      storage,
      config: { masterKey: '8'.repeat(64), batchPollIntervalMs: 0 },
      claimScanIntervalMs: 0,
      now: () => new Date(clockMs),
      replyRateLimiter: new ChannelReplyRateLimiter(20, 100),
      wechatIlink: {
        protocol: { baseUrl: ilinkHang.origin, allowedOriginsForTest: allowedOrigins },
        cdnBaseUrl: hangingCdnOrigin,
        outboundUploadTimeoutMs: 500,
        outboundTotalUploadBudgetMs: 700,
        cdnUploadOptions: { allowedOriginsForTest: allowedOrigins, maxRetries: 2, retryDelayMs: 0 },
      },
    })
    const ep = await domain.createEndpoint(
      'usr_hang_pilot',
      { kind: 'wechat_ilink', displayName: '超时兜底微信', status: 'active' },
      {
        bot_token: 'wx_hang_tok',
        ilink_bot_id: 'bot_hang@im.bot',
        baseurl: ilinkHang.origin,
        ilink_user_id: 'hang_pilot@im.wechat',
        cdn_baseurl: hangingCdnOrigin,
        context_token: 'ctx_hang_fresh',
        context_token_updated_at: new Date(clockMs - 30_000).toISOString(),
      },
    )

    const server = createContainerRuntimeServer({
      config: makeTestConfig({ publicBaseUrl: 'https://app-pilot.example.com' }),
      store,
      auth,
      externalIngest: domain,
    })
    const baseUrl = await server.start()

    try {
      const bridgeClient = new AgentBridgeClient({
        baseUrl,
        token: 'bridge-secret-fast-image-999',
        agentId: 'pilot-frontdesk',
        requestTimeoutMs: 200,
      })
      const t0 = Date.now()
      const reply = await bridgeClient.replyExternalChannel(ep.id, {
        projectId: project.id,
        text: '请查收完整方案文档。',
        attachFileIds: [bigDocx.id, secondDocx.id],
      })
      expect(Date.now() - t0).toBeLessThan(3_000)
      expect(reply.ok).toBe(true)
      expect(reply.attachments).toHaveLength(2)
      expect(reply.attachments[0]).toMatchObject({
        fileId: bigDocx.id,
        mode: 'share_link_fallback',
        reason: 'cdn_upload_timeout',
      })
      expect(reply.attachments[1]).toMatchObject({
        fileId: secondDocx.id,
        mode: 'share_link_fallback',
        reason: 'upload_budget_exhausted',
      })
      expect(sentTexts[0]).toContain(reply.attachments[0]!.shareUrl!)
      expect(sentTexts[0]).toContain(reply.attachments[1]!.shareUrl!)
    } finally {
      for (const r of hangingSockets) r.socket?.destroy()
      await server.stop({ maxDrainMs: 0 })
      await domain.stop()
      await closeHttpServer(ilinkHang.server)
      await closeHttpServer(hangingCdn)
    }
  })

  it('uses 5s default debounce, flushes at exact due-time via setTimeout (no 0-2s poll lag), and fires best-effort non-blocking sendtyping with ticket caching & silent error no-op', async () => {
    expect(EXTERNAL_INGEST_DEFAULTS.DEBOUNCE_WINDOW_MS).toBe(5_000)
    expect(loadExternalIngestConfig({}).defaultDebounceWindowMs).toBe(5_000)
    expect(loadExternalIngestConfig({ EXTERNAL_INGEST_DEBOUNCE_MS: '8000' }).defaultDebounceWindowMs).toBe(8_000)

    const getConfigUsers: string[] = []
    let typingFailMode: 'ok' | 'getconfig_500' | 'sendtyping_500' = 'ok'
    let sendTypingErrorHits = 0
    const typingReqs: Array<{ ilink_user_id: string; typing_ticket: string; status: number }> = []

    const ilink = await startFakeHttpServer((req, res, body) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      const parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>
      if (u.pathname === '/ilink/bot/getconfig') {
        getConfigUsers.push(String(parsed.ilink_user_id ?? ''))
        if (typingFailMode === 'getconfig_500') {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ret: -1, errmsg: 'internal error' }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.end(JSON.stringify({ ret: 0, typing_ticket: 'b64_typing_ticket_abc' }))
        return
      }
      if (u.pathname === '/ilink/bot/sendtyping') {
        if (typingFailMode === 'sendtyping_500') {
          sendTypingErrorHits += 1
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ret: -1 }))
          return
        }
        typingReqs.push(parsed as (typeof typingReqs)[number])
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.end(JSON.stringify({ ret: 0 }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      res.end(JSON.stringify({ ret: 0 }))
    })

    const { project } = await store.createProject('usr_fast_wake', { title: '极速回复项目' })
    const emittedSignals: string[] = []

    // 60s safety-net poll proves flush is driven strictly by exact earliest-due setTimeout!
    const domain = createExternalIngestDomain({
      pool,
      store,
      storage,
      config: { masterKey: '9'.repeat(64), batchPollIntervalMs: 60_000 },
      claimScanIntervalMs: 0,
      emitMeshEvent: async (evt) => {
        emittedSignals.push(evt.idempotencyKey)
        return { signalId: `sig_fast_${emittedSignals.length}` }
      },
      wechatIlink: {
        protocol: { baseUrl: ilink.origin, allowedOriginsForTest: new Set([ilink.origin]) },
        cdnBaseUrl: ilink.origin,
      },
    })

    try {
      const defaultEp = await domain.createEndpoint(
        'usr_fast_wake',
        { kind: 'wechat_ilink', displayName: '默认5秒微信', status: 'active', defaultProjectId: project.id, wakeupPolicy: 'when_idle' },
        {
          bot_token: 'wx_fast_tok_default',
          ilink_bot_id: 'bot_fast_def@im.bot',
          baseurl: ilink.origin,
          ilink_user_id: 'fast_def@im.wechat',
          cdn_baseurl: ilink.origin,
          context_token: 'ctx_fast_def',
          context_token_updated_at: new Date().toISOString(),
        },
      )
      expect(defaultEp.debounceWindowMs).toBe(5_000)

      const fastEp = await domain.createEndpoint(
        'usr_fast_wake',
        { kind: 'wechat_ilink', displayName: '事件驱动唤醒微信', status: 'active', defaultProjectId: project.id, wakeupPolicy: 'when_idle', debounceWindowMs: 180 },
        {
          bot_token: 'wx_fast_tok',
          ilink_bot_id: 'bot_fast@im.bot',
          baseurl: ilink.origin,
          ilink_user_id: 'fast_owner@im.wechat',
          cdn_baseurl: ilink.origin,
          context_token: 'ctx_fast_001',
          context_token_updated_at: new Date().toISOString(),
        },
      )

      domain.start()
      const tEnqueue = Date.now()
      const staged = await domain.enqueueItem({
        endpointId: fastEp.id,
        ownerSubject: 'usr_fast_wake',
        externalMsgId: 'wx_due_timer_1',
        contentKind: 'text',
        filename: 'hello.md',
        mimeType: 'text/markdown; charset=utf-8',
        data: Buffer.from('为什么回我这么慢', 'utf8'),
      })
      expect(staged.flushed).toBe(false)

      await waitForCondition(() => emittedSignals.length === 1 && typingReqs.length === 1, 2_500)
      const flushElapsed = Date.now() - tEnqueue
      expect(flushElapsed).toBeGreaterThanOrEqual(150)
      expect(flushElapsed).toBeLessThan(2_000)
      expect(getConfigUsers).toEqual(['fast_owner@im.wechat'])
      expect(typingReqs[0]).toMatchObject({
        ilink_user_id: 'fast_owner@im.wechat',
        typing_ticket: 'b64_typing_ticket_abc',
        status: ILINK_TYPING_STATUS.TYPING,
      })

      // Second flush reuses cached typing_ticket (no extra getconfig call!)
      await domain.enqueueItem({
        endpointId: fastEp.id,
        ownerSubject: 'usr_fast_wake',
        externalMsgId: 'wx_due_timer_2',
        contentKind: 'text',
        filename: 'hello2.md',
        mimeType: 'text/markdown; charset=utf-8',
        data: Buffer.from('第二条消息复用票据', 'utf8'),
      })
      await waitForCondition(() => emittedSignals.length === 2 && typingReqs.length === 2, 2_500)
      expect(getConfigUsers).toHaveLength(1)

      // sendWechatIlinkTyping supports CANCEL (status: 2)
      const cancelRes = await sendWechatIlinkTyping({
        protocolClient: domain.wechatProtocol,
        botToken: 'wx_fast_tok',
        ilinkUserId: 'fast_owner@im.wechat',
        typingTicket: 'b64_typing_ticket_abc',
        status: ILINK_TYPING_STATUS.CANCEL,
        baseUrlOverride: ilink.origin,
      })
      expect(cancelRes.ok).toBe(true)
      expect(typingReqs[2]!.status).toBe(ILINK_TYPING_STATUS.CANCEL)

      // Silent no-op on getconfig 500 error (NEVER blocks ingest or flush!)
      typingFailMode = 'getconfig_500'
      const errEp = await domain.createEndpoint(
        'usr_fast_wake',
        { kind: 'wechat_ilink', displayName: '容错微信', status: 'active', defaultProjectId: project.id, wakeupPolicy: 'when_idle', debounceWindowMs: 100 },
        {
          bot_token: 'wx_err_tok',
          ilink_bot_id: 'bot_err@im.bot',
          baseurl: ilink.origin,
          ilink_user_id: 'err_owner@im.wechat',
          cdn_baseurl: ilink.origin,
          context_token: 'ctx_err_001',
          context_token_updated_at: new Date().toISOString(),
        },
      )
      const errFlushed = await domain.enqueueItem({
        endpointId: errEp.id,
        ownerSubject: 'usr_fast_wake',
        externalMsgId: 'wx_typing_err_1',
        contentKind: 'text',
        filename: 'ok_despite_typing_fail.md',
        mimeType: 'text/markdown; charset=utf-8',
        data: Buffer.from('即使getconfig失败也照常入库唤醒', 'utf8'),
        flushImmediately: true,
      })
      expect(errFlushed.flushed).toBe(true)
      expect(errFlushed.meshSignalId).toBeTruthy()
      await waitForCondition(() => getConfigUsers.includes('err_owner@im.wechat'), 2_000)
      expect(typingReqs.some((r) => r.ilink_user_id === 'err_owner@im.wechat')).toBe(false)

      // Silent no-op on sendtyping 500 error
      typingFailMode = 'sendtyping_500'
      const errSendFlushed = await domain.enqueueItem({
        endpointId: fastEp.id,
        ownerSubject: 'usr_fast_wake',
        externalMsgId: 'wx_sendtyping_err_1',
        contentKind: 'text',
        filename: 'ok_despite_sendtyping_500.md',
        mimeType: 'text/markdown; charset=utf-8',
        data: Buffer.from('即使sendtyping 500也照常成功', 'utf8'),
        flushImmediately: true,
      })
      expect(errSendFlushed.flushed).toBe(true)
      await waitForCondition(() => sendTypingErrorHits === 1, 2_000)

      // passive_index does NOT fire sendtyping
      typingFailMode = 'ok'
      const typingBeforePassive = typingReqs.length
      await domain.updateEndpoint('usr_fast_wake', fastEp.id, { wakeupPolicy: 'passive_index' })
      await domain.enqueueItem({
        endpointId: fastEp.id,
        ownerSubject: 'usr_fast_wake',
        externalMsgId: 'wx_passive_no_typing',
        contentKind: 'text',
        filename: 'passive.md',
        mimeType: 'text/markdown; charset=utf-8',
        data: Buffer.from('静默收纳不发typing', 'utf8'),
        flushImmediately: true,
      })
      await new Promise((r) => setTimeout(r, 80))
      expect(typingReqs.length).toBe(typingBeforePassive)
    } finally {
      await domain.stop()
      await closeHttpServer(ilink.server)
    }
  })
})
