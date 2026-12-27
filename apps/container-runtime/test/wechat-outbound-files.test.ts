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
import { AuthService } from '../server/auth.ts'
import { DEFAULT_GENERIC_CONTAINER, type RuntimeConfig } from '../server/config.ts'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import {
  ChannelReplyRateLimiter,
  ILINK_MESSAGE_ITEM_TYPE,
  ILINK_UPLOAD_MEDIA_TYPE,
  aesEcbPaddedSize,
  createExternalIngestDomain,
  decryptWechatItemBytes,
  ensureExternalIngestSchema,
} from '../server/domains/external-ingest/index.ts'
import { createContainerRuntimeServer } from '../server/http.ts'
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
  const port = (server.address() as AddressInfo).port
  return { server, origin: `http://127.0.0.1:${port}` }
}

function closeHttpServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  })
}

function makeTestConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    authMode: 'dev_header',
    bridgeToken: 'bridge-secret-outbound-files-999',
    sessionSecret: 'session-secret-outbound-files-123456',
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
      masterKey: '6'.repeat(64),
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

describe('WeChat ClawBot Outbound Native File Attachment Delivery & PR #98 Share-Link Fallback', () => {
  let pool: Pool
  let closeDb: () => Promise<void>
  let tmpDir: string
  let storage: SandboxStorage
  let store: ContainerStore

  beforeAll(async () => {
    const db = await createPglitePool()
    pool = db.pool
    closeDb = db.close
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-wx-outbound-files-'))
    storage = new SandboxStorage(tmpDir)
    await storage.ensureWritable()
    store = new ContainerStore({ pool, storage, container: DEFAULT_GENERIC_CONTAINER })
    await store.syncContainerConfig()
  }, 30_000)

  afterAll(async () => {
    if (closeDb) await closeDb()
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true })
  })

  it('performs full round-trip AES-128-ECB upload & FILE sendmessage for .xlsx (attachFileIds) and .pdf (attachArtifactIds) decrypting byte-for-byte with PR #102 inbound decryptor', async () => {
    const xlsxOriginal = Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00]),
      Buffer.from('2026年度标书报价明细表-罗工终稿-row1=1280000.00\x00\xff\xfe', 'utf8'),
      Buffer.alloc(317, 0x5a),
    ])
    const pdfOriginal = Buffer.concat([
      Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n', 'utf8'),
      Buffer.alloc(256, 0xa5),
    ])

    const getUploadUrlReqs: Array<Record<string, unknown>> = []
    const cdnUploads: Array<{ url: string; contentType: string | undefined; ciphertext: Buffer }> = []
    const sendMessageReqs: Array<{
      msg: {
        from_user_id: string
        to_user_id: string
        client_id: string
        message_type: number
        message_state: number
        context_token: string
        item_list: Array<{
          type: number
          text_item?: { text: string }
          file_item?: {
            media: { encrypt_query_param: string; aes_key: string; encrypt_type: number }
            file_name: string
            len: string
          }
        }>
      }
      base_info: { channel_version: string; bot_agent: string }
    }> = []

    const cdn = await startFakeHttpServer((req, res, body) => {
      const idx = cdnUploads.length + 1
      cdnUploads.push({
        url: req.url ?? '',
        contentType: req.headers['content-type'],
        ciphertext: Buffer.from(body),
      })
      res.writeHead(200, { 'x-encrypted-param': `enc_dl_param_00${idx}` })
      res.end()
    })

    let uploadCallSeq = 0
    const ilink = await startFakeHttpServer((req, res, body) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      const parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      if (u.pathname === '/ilink/bot/getuploadurl') {
        uploadCallSeq += 1
        getUploadUrlReqs.push(parsed)
        if (uploadCallSeq === 1) {
          res.end(
            JSON.stringify({
              ret: 0,
              upload_full_url: `${cdn.origin}/c2c/upload?encrypted_query_param=up_full_1&filekey=${parsed.filekey}`,
              upload_param: 'ignored_when_full_url_present',
            }),
          )
        } else {
          res.end(JSON.stringify({ ret: 0, upload_param: 'up_param_2' }))
        }
        return
      }
      if (u.pathname === '/ilink/bot/sendmessage') {
        sendMessageReqs.push(parsed as (typeof sendMessageReqs)[number])
      }
      res.end(JSON.stringify({ ret: 0 }))
    })

    const clockMs = Date.parse('2026-12-27T16:00:00.000Z')
    const { project } = await store.createProject('usr_luogong', { title: '华东投标交付项目' })
    const xlsxFile = await store.uploadFile({
      projectId: project.id,
      expectedSubject: 'usr_luogong',
      area: 'deliverables',
      lifecycleBucket: 'final',
      relativePath: '报价明细终稿.xlsx',
      filename: '报价明细终稿.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      uploadedBy: 'agent',
      data: xlsxOriginal,
    })
    const pdfFile = await store.uploadFile({
      projectId: project.id,
      expectedSubject: 'usr_luogong',
      area: 'deliverables',
      lifecycleBucket: 'final',
      relativePath: '技术方案终稿.pdf',
      filename: '技术方案终稿.pdf',
      mimeType: 'application/pdf',
      uploadedBy: 'agent',
      data: pdfOriginal,
    })
    const { artifact: pdfArtifact } = await store.artifacts.upsertArtifact(
      project.id,
      { fileId: pdfFile.id, title: '技术方案终稿' },
      { createdBy: 'agent', expectedAccess: 'usr_luogong' },
    )

    const auth = new AuthService({
      authMode: 'dev_header',
      bridgeToken: 'bridge-secret-outbound-files-999',
      sessionSecret: 'session-secret-outbound-files-123456',
      cookieSecure: false,
    })
    const allowedOrigins = new Set([ilink.origin, cdn.origin])
    const domain = createExternalIngestDomain({
      pool,
      store,
      storage,
      config: { masterKey: 'e'.repeat(64), batchPollIntervalMs: 0 },
      claimScanIntervalMs: 0,
      now: () => new Date(clockMs),
      replyRateLimiter: new ChannelReplyRateLimiter(20, 100),
      wechatIlink: {
        protocol: { baseUrl: ilink.origin, allowedOriginsForTest: allowedOrigins },
        cdnBaseUrl: cdn.origin,
        cdnUploadOptions: { allowedOriginsForTest: allowedOrigins, retryDelayMs: 0 },
      },
    })

    const ep = await domain.createEndpoint(
      'usr_luogong',
      { kind: 'wechat_ilink', displayName: '罗工微信', status: 'active', wakeupPolicy: 'when_idle' },
      {
        bot_token: 'wx_bot_tok_luogong',
        ilink_bot_id: 'bot_luogong@im.bot',
        baseurl: ilink.origin,
        ilink_user_id: 'luogong@im.wechat',
        cdn_baseurl: cdn.origin,
        context_token: 'ctx_luogong_fresh_123',
        context_token_updated_at: new Date(clockMs - 5 * 60_000).toISOString(),
      },
    )

    const server = createContainerRuntimeServer({
      config: makeTestConfig({ publicBaseUrl: 'https://app-bid.example.com' }),
      store,
      auth,
      externalIngest: domain,
    })
    const baseUrl = await server.start()

    try {
      const postReply = (payload: Record<string, unknown>, extraHeaders: Record<string, string> = {}) =>
        fetch(`${baseUrl}/api/bridge/v1/external-endpoints/${ep.id}/reply`, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer bridge-secret-outbound-files-999',
            'Content-Type': 'application/json',
            ...extraHeaders,
          },
          body: JSON.stringify(payload),
        })

      const res = await postReply(
        {
          projectId: project.id,
          text: '罗工您好，**终稿文件**已生成，直接发您微信附件方便转发领导。',
          attachArtifactIds: [pdfArtifact.id],
          attachFileIds: [xlsxFile.id],
          idempotencyKey: 'idem_luogong_files_01',
        },
        { 'X-Bridge-Project-Id': project.id },
      )
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        ok: true
        deduplicated: boolean
        attachments: Array<{ fileId: string; artifactId?: string; filename: string; bytes: number; mode: string }>
      }
      expect(body.ok).toBe(true)
      expect(body.deduplicated).toBe(false)
      expect(body.attachments).toEqual([
        {
          fileId: pdfFile.id,
          artifactId: pdfArtifact.id,
          filename: '技术方案终稿.pdf',
          bytes: pdfOriginal.byteLength,
          mode: 'native_attachment',
        },
        {
          fileId: xlsxFile.id,
          filename: '报价明细终稿.xlsx',
          bytes: xlsxOriginal.byteLength,
          mode: 'native_attachment',
        },
      ])

      // Exact `getuploadurl` wire contract for both files
      expect(getUploadUrlReqs).toHaveLength(2)
      expect(getUploadUrlReqs[0]).toMatchObject({
        media_type: ILINK_UPLOAD_MEDIA_TYPE.FILE,
        to_user_id: 'luogong@im.wechat',
        rawsize: pdfOriginal.byteLength,
        rawfilemd5: createHash('md5').update(pdfOriginal).digest('hex'),
        filesize: aesEcbPaddedSize(pdfOriginal.byteLength),
        no_need_thumb: true,
      })
      expect(String(getUploadUrlReqs[0]!.aeskey)).toMatch(/^[a-f0-9]{32}$/)
      expect(String(getUploadUrlReqs[0]!.filekey)).toMatch(/^[a-f0-9]{32}$/)

      // CDN uploads: call 1 used upload_full_url; call 2 built `/c2c/upload` from upload_param
      expect(cdnUploads).toHaveLength(2)
      expect(cdnUploads[0]!.contentType).toBe('application/octet-stream')
      expect(cdnUploads[0]!.url).toContain('encrypted_query_param=up_full_1')
      expect(cdnUploads[1]!.url).toBe(
        `/c2c/upload?encrypted_query_param=up_param_2&filekey=${encodeURIComponent(String(getUploadUrlReqs[1]!.filekey))}`,
      )

      // Separate `sendmessage` calls: TEXT first, then FILE #1 (pdf), then FILE #2 (xlsx)
      expect(sendMessageReqs).toHaveLength(3)
      expect(sendMessageReqs[0]!.msg.item_list[0]!.type).toBe(ILINK_MESSAGE_ITEM_TYPE.TEXT)
      expect(sendMessageReqs[0]!.msg.context_token).toBe('ctx_luogong_fresh_123')
      expect(sendMessageReqs[0]!.msg.item_list[0]!.text_item?.text).toContain('终稿文件已生成')

      const sentPdfItem = sendMessageReqs[1]!.msg.item_list[0]!
      const sentXlsxItem = sendMessageReqs[2]!.msg.item_list[0]!
      expect(sentPdfItem).toEqual({
        type: ILINK_MESSAGE_ITEM_TYPE.FILE,
        file_item: {
          media: {
            encrypt_query_param: 'enc_dl_param_001',
            aes_key: Buffer.from(String(getUploadUrlReqs[0]!.aeskey), 'utf8').toString('base64'),
            encrypt_type: 1,
          },
          file_name: '技术方案终稿.pdf',
          len: String(pdfOriginal.byteLength),
        },
      })
      expect(sentXlsxItem).toEqual({
        type: ILINK_MESSAGE_ITEM_TYPE.FILE,
        file_item: {
          media: {
            encrypt_query_param: 'enc_dl_param_002',
            aes_key: Buffer.from(String(getUploadUrlReqs[1]!.aeskey), 'utf8').toString('base64'),
            encrypt_type: 1,
          },
          file_name: '报价明细终稿.xlsx',
          len: String(xlsxOriginal.byteLength),
        },
      })

      // ROUND-TRIP CRYPTO VERIFICATION: decrypt captured ciphertext using existing PR #102 decryptor!
      const decryptedPdf = decryptWechatItemBytes(
        cdnUploads[0]!.ciphertext,
        ILINK_MESSAGE_ITEM_TYPE.FILE,
        { mediaAesKeyBase64: sentPdfItem.file_item!.media.aes_key },
      )
      const decryptedXlsx = decryptWechatItemBytes(
        cdnUploads[1]!.ciphertext,
        ILINK_MESSAGE_ITEM_TYPE.FILE,
        { mediaAesKeyBase64: sentXlsxItem.file_item!.media.aes_key },
      )
      expect(Buffer.compare(Buffer.from(decryptedPdf), pdfOriginal)).toBe(0)
      expect(Buffer.compare(Buffer.from(decryptedXlsx), xlsxOriginal)).toBe(0)

      // Idempotency replay & payload conflict + pure-attachment reply without text
      const dupRes = await postReply({
        projectId: project.id,
        text: '罗工您好，**终稿文件**已生成，直接发您微信附件方便转发领导。',
        attachArtifactIds: [pdfArtifact.id],
        attachFileIds: [xlsxFile.id],
        idempotencyKey: 'idem_luogong_files_01',
      })
      expect(dupRes.status).toBe(200)
      expect(((await dupRes.json()) as { deduplicated: boolean }).deduplicated).toBe(true)
      expect(cdnUploads).toHaveLength(2)

      const conflictRes = await postReply({
        projectId: project.id,
        text: '罗工您好，**终稿文件**已生成，直接发您微信附件方便转发领导。',
        attachFileIds: [xlsxFile.id],
        idempotencyKey: 'idem_luogong_files_01',
      })
      expect(conflictRes.status).toBe(409)

      const fileOnlyRes = await postReply({ projectId: project.id, attachFileIds: [xlsxFile.id] })
      expect(fileOnlyRes.status).toBe(200)
      const fileOnlyBody = (await fileOnlyRes.json()) as {
        textPreviewLength: number
        attachments: Array<{ mode: string }>
      }
      expect(fileOnlyBody.textPreviewLength).toBe(0)
      expect(fileOnlyBody.attachments[0]!.mode).toBe('native_attachment')
      expect(sendMessageReqs).toHaveLength(4)
      expect(sendMessageReqs[3]!.msg.item_list[0]!.type).toBe(ILINK_MESSAGE_ITEM_TYPE.FILE)
    } finally {
      await server.stop({ maxDrainMs: 0 })
      await domain.stop()
      await closeHttpServer(ilink.server)
      await closeHttpServer(cdn.server)
    }
  })

  it('auto-falls back to PR #98 /share/:token on oversized files (> WECHAT_OUTBOUND_FILE_MAX_BYTES), transient CDN 502 errors, sendmessage(FILE) failure, and handles stale token (-14)', async () => {
    let cdnAttemptCount = 0
    let cdnMode: 'always_502' | 'flaky_then_200' | 'ok' = 'always_502'
    let ilinkMode: 'ok' | 'send_file_fail' | 'stale_token' = 'ok'
    let getUploadUrlCalls = 0
    const sentTexts: string[] = []
    const sentFileNames: string[] = []

    const cdn = await startFakeHttpServer((_req, res) => {
      cdnAttemptCount += 1
      if (cdnMode === 'always_502' || (cdnMode === 'flaky_then_200' && cdnAttemptCount === 1)) {
        res.writeHead(502, { 'x-error-message': 'upstream_cdn_502' })
        res.end('Bad Gateway')
        return
      }
      res.writeHead(200, { 'x-encrypted-param': 'enc_recovered_param' })
      res.end()
    })

    const ilink = await startFakeHttpServer((req, res, body) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      const parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      if (u.pathname === '/ilink/bot/getuploadurl') {
        getUploadUrlCalls += 1
        if (ilinkMode === 'stale_token') {
          res.end(JSON.stringify({ ret: -14, errcode: -14, errmsg: 'session expired' }))
          return
        }
        res.end(
          JSON.stringify({
            ret: 0,
            upload_full_url: `${cdn.origin}/c2c/upload?encrypted_query_param=p&filekey=${parsed.filekey}`,
          }),
        )
        return
      }
      if (u.pathname === '/ilink/bot/sendmessage') {
        const msg = parsed.msg as {
          item_list: Array<{ type: number; text_item?: { text: string }; file_item?: { file_name: string } }>
        }
        const item = msg.item_list[0]
        if (item?.type === ILINK_MESSAGE_ITEM_TYPE.FILE) {
          if (ilinkMode === 'send_file_fail') {
            res.end(JSON.stringify({ ret: -1, errcode: 50001, errmsg: 'transient send fail' }))
            return
          }
          if (item.file_item?.file_name) sentFileNames.push(item.file_item.file_name)
        }
        if (item?.type === ILINK_MESSAGE_ITEM_TYPE.TEXT && item.text_item?.text) {
          sentTexts.push(item.text_item.text)
        }
        res.end(JSON.stringify({ ret: 0 }))
        return
      }
      res.end(JSON.stringify({ ret: 0 }))
    })

    const clockMs = Date.parse('2026-12-27T16:30:00.000Z')
    const { project } = await store.createProject('usr_fallback_alice', { title: '大型投标打包' })
    const hugeDocx = await store.uploadFile({
      projectId: project.id,
      expectedSubject: 'usr_fallback_alice',
      area: 'deliverables',
      lifecycleBucket: 'final',
      relativePath: '完整投标书超大版.docx',
      filename: '完整投标书超大版.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      uploadedBy: 'agent',
      data: Buffer.alloc(8192, 0x42),
    })
    const smallPptx = await store.uploadFile({
      projectId: project.id,
      expectedSubject: 'usr_fallback_alice',
      area: 'deliverables',
      lifecycleBucket: 'final',
      relativePath: '高管汇报PPT.pptx',
      filename: '高管汇报PPT.pptx',
      mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      uploadedBy: 'agent',
      data: Buffer.alloc(1024, 0x33),
    })

    const auth = new AuthService({
      authMode: 'dev_header',
      bridgeToken: 'bridge-secret-outbound-files-999',
      sessionSecret: 'session-secret-outbound-files-123456',
      cookieSecure: false,
    })
    const allowedOrigins = new Set([ilink.origin, cdn.origin])
    const domain = createExternalIngestDomain({
      pool,
      store,
      storage,
      config: { masterKey: 'f'.repeat(64), batchPollIntervalMs: 0 },
      claimScanIntervalMs: 0,
      now: () => new Date(clockMs),
      replyRateLimiter: new ChannelReplyRateLimiter(20, 100),
      wechatIlink: {
        protocol: { baseUrl: ilink.origin, allowedOriginsForTest: allowedOrigins },
        cdnBaseUrl: cdn.origin,
        outboundFileMaxBytes: 4096,
        cdnUploadOptions: { allowedOriginsForTest: allowedOrigins, maxRetries: 2, retryDelayMs: 0 },
      },
    })

    const ep = await domain.createEndpoint(
      'usr_fallback_alice',
      { kind: 'wechat_ilink', displayName: 'Alice 微信', status: 'active' },
      {
        bot_token: 'wx_tok_fallback',
        ilink_bot_id: 'bot_fb@im.bot',
        baseurl: ilink.origin,
        ilink_user_id: 'alice_fb@im.wechat',
        cdn_baseurl: cdn.origin,
        context_token: 'ctx_fb_fresh_456',
        context_token_updated_at: new Date(clockMs - 60_000).toISOString(),
      },
    )

    const server = createContainerRuntimeServer({
      config: makeTestConfig({ publicBaseUrl: 'https://app-bid.example.com' }),
      store,
      auth,
      externalIngest: domain,
    })
    const baseUrl = await server.start()

    try {
      const postReply = (payload: Record<string, unknown>) =>
        fetch(`${baseUrl}/api/bridge/v1/external-endpoints/${ep.id}/reply`, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer bridge-secret-outbound-files-999',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        })

      // 1. Oversized file (> 4096 bytes) -> ZERO getuploadurl calls, auto-mints PR #98 /share/:token link
      const rHuge = await postReply({
        projectId: project.id,
        text: '标书终稿已整理完毕，请查收。',
        attachFileIds: [hugeDocx.id],
      })
      expect(rHuge.status).toBe(200)
      const hugeBody = (await rHuge.json()) as {
        attachments: Array<{ fileId: string; filename: string; mode: string; reason?: string; shareUrl?: string }>
        sharedLinks: Array<{ url: string; sharePath: string }>
      }
      expect(getUploadUrlCalls).toBe(0)
      expect(hugeBody.attachments[0]).toMatchObject({
        fileId: hugeDocx.id,
        filename: '完整投标书超大版.docx',
        mode: 'share_link_fallback',
        reason: 'file_too_large',
      })
      expect(hugeBody.attachments[0]!.shareUrl).toMatch(/^https:\/\/app-bid\.example\.com\/share\//)
      expect(sentTexts[0]).toContain(hugeBody.attachments[0]!.shareUrl!)
      const rawToken = hugeBody.sharedLinks[0]!.sharePath.replace(/^\/share\//, '')
      expect((await fetch(`${baseUrl}/api/public/v1/shares/${rawToken}`)).status).toBe(200)

      // 2. Oversized file with fallbackToShareLink: false -> skipped
      const rSkip = await postReply({
        projectId: project.id,
        text: '仅尝试直传附件。',
        attachFileIds: [hugeDocx.id],
        fallbackToShareLink: false,
      })
      expect(rSkip.status).toBe(200)
      expect(((await rSkip.json()) as { attachments: Array<Record<string, unknown>> }).attachments[0]).toMatchObject({
        mode: 'skipped',
        reason: 'file_too_large',
      })

      // 3. Transient CDN 502 error (exhausts retries) -> auto-falls back to /share/:token
      cdnMode = 'always_502'
      cdnAttemptCount = 0
      const r502 = await postReply({
        projectId: project.id,
        text: '汇报材料请查收。',
        attachFileIds: [smallPptx.id],
      })
      expect(r502.status).toBe(200)
      expect(cdnAttemptCount).toBe(2)
      const body502 = (await r502.json()) as {
        attachments: Array<{ mode: string; reason?: string; shareUrl?: string }>
      }
      expect(body502.attachments[0]).toMatchObject({
        mode: 'share_link_fallback',
        reason: 'cdn_upload_failed',
      })
      expect(sentTexts[sentTexts.length - 1]).toContain(body502.attachments[0]!.shareUrl!)

      // 4. Single CDN 502 followed by 200 -> retry recovers and delivers native attachment
      cdnMode = 'flaky_then_200'
      cdnAttemptCount = 0
      const rRecover = await postReply({
        projectId: project.id,
        text: '重试直传汇报材料。',
        attachFileIds: [smallPptx.id],
      })
      expect(rRecover.status).toBe(200)
      expect(cdnAttemptCount).toBe(2)
      expect(((await rRecover.json()) as { attachments: Array<{ mode: string }> }).attachments[0]!.mode).toBe(
        'native_attachment',
      )
      expect(sentFileNames).toContain('高管汇报PPT.pptx')

      // 5. Upload succeeds, FILE sendmessage returns transient ret=-1 -> follow-up share-link fallback
      cdnMode = 'ok'
      ilinkMode = 'send_file_fail'
      const rSendFail = await postReply({
        projectId: project.id,
        text: '再发一份PPT。',
        attachFileIds: [smallPptx.id],
      })
      expect(rSendFail.status).toBe(200)
      const sendFailBody = (await rSendFail.json()) as {
        attachments: Array<{ mode: string; reason?: string; shareUrl?: string }>
      }
      expect(sendFailBody.attachments[0]).toMatchObject({
        mode: 'share_link_fallback',
        reason: 'wechat_send_failed',
      })
      expect(sentTexts[sentTexts.length - 1]).toContain(sendFailBody.attachments[0]!.shareUrl!)

      // 6. getuploadurl returns -14 stale token -> 409 & marks endpoint reauth_required
      ilinkMode = 'stale_token'
      const rStale = await postReply({
        projectId: project.id,
        text: '会话过期测试。',
        attachFileIds: [smallPptx.id],
      })
      expect(rStale.status).toBe(409)
      expect(((await rStale.json()) as { error: { code: string } }).error.code).toBe(
        'external_channel_reauth_required',
      )
      expect((await domain.getEndpoint('usr_fallback_alice', ep.id)).status).toBe('reauth_required')
    } finally {
      await server.stop({ maxDrainMs: 0 })
      await domain.stop()
      await closeHttpServer(ilink.server)
      await closeHttpServer(cdn.server)
    }
  })
})
