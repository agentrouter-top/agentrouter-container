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
  WechatIlinkProtocolClient,
  aesEcbPaddedSize,
  createExternalIngestDomain,
  ensureExternalIngestSchema,
  isDisallowedOutboundAttachmentFile,
  loadExternalIngestConfig,
  uploadWechatIlinkFile,
  validateWechatCdnUploadUrl,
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

async function startFakeServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; origin: string }> {
  const server = createServer(handler)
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
    bridgeToken: 'bridge-secret-outbound-sec-999',
    sessionSecret: 'session-secret-outbound-sec-123456',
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
      masterKey: 'a'.repeat(64),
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

describe('WeChat Outbound File Attachments — Security Gates, SSRF Defense & Limits', () => {
  let pool: Pool
  let closeDb: () => Promise<void>
  let tmpDir: string
  let storage: SandboxStorage
  let store: ContainerStore

  beforeAll(async () => {
    const db = await createPglitePool()
    pool = db.pool
    closeDb = db.close
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-wx-outbound-sec-'))
    storage = new SandboxStorage(tmpDir)
    await storage.ensureWritable()
    store = new ContainerStore({ pool, storage, container: DEFAULT_GENERIC_CONTAINER })
    await store.syncContainerConfig()
  }, 30_000)

  afterAll(async () => {
    if (closeDb) await closeDb()
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true })
  })

  it('blocks non-Tencent upload_full_url targets, IP literals, userinfo, private DNS, and 302 redirect spoofing', async () => {
    const blockedUrls = [
      'http://127.0.0.1/upload',
      'https://127.0.0.1/upload',
      'https://[::1]/upload',
      'https://169.254.169.254/latest/meta-data',
      'https://evil.example/c2c/upload',
      'https://evil-weixin.qq.com/c2c/upload',
      'https://weixin.qq.com/c2c/upload',
      'http://novac2c.cdn.weixin.qq.com/c2c/upload',
      'https://novac2c.cdn.weixin.qq.com:8443/c2c/upload',
      'https://user:pass@novac2c.cdn.weixin.qq.com/c2c/upload',
    ]
    for (const badUrl of blockedUrls) {
      await expect(validateWechatCdnUploadUrl(badUrl)).rejects.toMatchObject({
        status: 400,
        code: 'wechat_cdn_ssrf_blocked',
      })
    }

    await expect(
      validateWechatCdnUploadUrl('https://novac2c.cdn.weixin.qq.com/c2c/upload', {
        lookupFn: async () => [{ address: '10.0.0.5', family: 4 }],
      }),
    ).rejects.toMatchObject({ status: 400, code: 'wechat_cdn_ssrf_blocked' })

    await expect(
      validateWechatCdnUploadUrl('https://novac2c.cdn.weixin.qq.com/c2c/upload?a=1', {
        lookupFn: async () => [{ address: '101.226.103.1', family: 4 }],
      }),
    ).resolves.toMatchObject({
      hostname: 'novac2c.cdn.weixin.qq.com',
      port: 443,
      pinnedAddress: '101.226.103.1',
      pinnedFamily: 4,
    })

    let hostileUploadFullUrl = 'http://127.0.0.1:9999/steal'
    const redirectServer = await startFakeServer((_req, res) => {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data' })
      res.end()
    })
    const hostileIlink = await startFakeServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ret: 0, upload_full_url: hostileUploadFullUrl }))
    })
    const protocolClient = new WechatIlinkProtocolClient({
      baseUrl: hostileIlink.origin,
      allowedOriginsForTest: new Set([hostileIlink.origin]),
    })

    try {
      for (const badTarget of ['http://127.0.0.1:9999/steal', 'https://evil.example/c2c/upload']) {
        hostileUploadFullUrl = badTarget
        await expect(
          uploadWechatIlinkFile({
            protocolClient,
            botToken: 'tok_ssrf_test',
            toUserId: 'usr@im.wechat',
            plaintext: Buffer.from('hello'),
            baseUrlOverride: hostileIlink.origin,
          }),
        ).rejects.toMatchObject({ status: 400, code: 'wechat_cdn_ssrf_blocked' })
      }

      hostileUploadFullUrl = `${redirectServer.origin}/c2c/upload`
      await expect(
        uploadWechatIlinkFile({
          protocolClient,
          botToken: 'tok_ssrf_test',
          toUserId: 'usr@im.wechat',
          plaintext: Buffer.from('hello'),
          baseUrlOverride: hostileIlink.origin,
          cdnUploadOptions: { allowedOriginsForTest: new Set([redirectServer.origin]), retryDelayMs: 0 },
        }),
      ).rejects.toMatchObject({ status: 400, code: 'wechat_cdn_ssrf_blocked' })
    } finally {
      await closeHttpServer(hostileIlink.server)
      await closeHttpServer(redirectServer.server)
    }
  })

  it('rejects hidden/internal/dotfile paths, cross-project IDOR, deleted files, >5/>3 attachment caps, and malicious publicBaseUrl while clamping env config', async () => {
    expect(isDisallowedOutboundAttachmentFile({ filename: 'clip.wav', path: '.ar-audio/clip.wav', mimeType: 'audio/wav' })).toBe(true)
    expect(isDisallowedOutboundAttachmentFile({ filename: '.ar-internal', path: '.ar-internal', mimeType: 'text/plain' })).toBe(true)
    expect(isDisallowedOutboundAttachmentFile({ filename: 'config', path: '.git/config', mimeType: 'text/plain' })).toBe(true)
    expect(isDisallowedOutboundAttachmentFile({ filename: '.env.production', path: '.env.production', mimeType: 'text/plain' })).toBe(true)
    expect(isDisallowedOutboundAttachmentFile({ filename: 'secret.txt', path: '../outside/secret.txt', mimeType: 'text/plain' })).toBe(true)
    expect(isDisallowedOutboundAttachmentFile({ filename: '报价表.xlsx', path: 'deliverables/报价表.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })).toBe(false)

    const okIlink = await startFakeServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ret: 0 }))
    })
    const clockMs = Date.parse('2026-12-27T17:00:00.000Z')
    const { project: projA } = await store.createProject('usr_sec_a', { title: '项目A' })
    const { project: projB } = await store.createProject('usr_sec_b', { title: '项目B' })

    const arAudio = await store.uploadFile({
      projectId: projA.id,
      expectedSubject: 'usr_sec_a',
      area: 'working',
      relativePath: '.ar-audio/clip.wav',
      filename: 'clip.wav',
      mimeType: 'audio/wav',
      uploadedBy: 'customer',
      data: Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'binary'),
    })
    const arInternal = await store.uploadFile({
      projectId: projA.id,
      expectedSubject: 'usr_sec_a',
      area: 'deliverables',
      relativePath: '.ar-internal',
      filename: '.ar-internal',
      mimeType: 'text/plain',
      uploadedBy: 'agent',
      data: Buffer.from('internal state', 'utf8'),
    })
    const dotEnv = await store.uploadFile({
      projectId: projA.id,
      expectedSubject: 'usr_sec_a',
      area: 'deliverables',
      relativePath: '.env.local',
      filename: '.env.local',
      mimeType: 'text/plain',
      uploadedBy: 'agent',
      data: Buffer.from('SECRET=123', 'utf8'),
    })
    const bobFile = await store.uploadFile({
      projectId: projB.id,
      expectedSubject: 'usr_sec_b',
      area: 'deliverables',
      relativePath: 'bob_confidential.pdf',
      filename: 'bob_confidential.pdf',
      mimeType: 'application/pdf',
      uploadedBy: 'agent',
      data: Buffer.from('%PDF-1.7 bob secret', 'utf8'),
    })
    const { artifact: bobArtifact } = await store.artifacts.upsertArtifact(
      projB.id,
      { fileId: bobFile.id, title: 'Bob Artifact' },
      { createdBy: 'agent', expectedAccess: 'usr_sec_b' },
    )
    const deletedFile = await store.uploadFile({
      projectId: projA.id,
      expectedSubject: 'usr_sec_a',
      area: 'deliverables',
      relativePath: 'deleted_draft.pdf',
      filename: 'deleted_draft.pdf',
      mimeType: 'application/pdf',
      uploadedBy: 'agent',
      data: Buffer.from('%PDF-1.7 deleted', 'utf8'),
    })
    await pool.query(`UPDATE sandbox_files SET deleted_at = NOW() WHERE id = $1`, [deletedFile.id])

    const validFiles: string[] = []
    for (let i = 1; i <= 4; i += 1) {
      const f = await store.uploadFile({
        projectId: projA.id,
        expectedSubject: 'usr_sec_a',
        area: 'deliverables',
        relativePath: `deliverable_${i}.pdf`,
        filename: `deliverable_${i}.pdf`,
        mimeType: 'application/pdf',
        uploadedBy: 'agent',
        data: Buffer.from(`%PDF-1.7 file ${i}`, 'utf8'),
      })
      validFiles.push(f.id)
    }

    const auth = new AuthService({
      authMode: 'dev_header',
      bridgeToken: 'bridge-secret-outbound-sec-999',
      sessionSecret: 'session-secret-outbound-sec-123456',
      cookieSecure: false,
    })
    const domain = createExternalIngestDomain({
      pool,
      store,
      storage,
      config: { masterKey: 'a'.repeat(64), batchPollIntervalMs: 0 },
      claimScanIntervalMs: 0,
      now: () => new Date(clockMs),
      replyRateLimiter: new ChannelReplyRateLimiter(20, 100),
      wechatIlink: {
        protocol: { baseUrl: okIlink.origin, allowedOriginsForTest: new Set([okIlink.origin]) },
        cdnBaseUrl: okIlink.origin,
      },
    })
    const epA = await domain.createEndpoint(
      'usr_sec_a',
      { kind: 'wechat_ilink', displayName: 'A 微信', status: 'active' },
      {
        bot_token: 'wx_tok_sec_a',
        ilink_bot_id: 'bot_sec_a@im.bot',
        baseurl: okIlink.origin,
        ilink_user_id: 'sec_a@im.wechat',
        cdn_baseurl: okIlink.origin,
        context_token: 'ctx_sec_a_789',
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
        fetch(`${baseUrl}/api/bridge/v1/external-endpoints/${epA.id}/reply`, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer bridge-secret-outbound-sec-999',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        })

      for (const badId of [arAudio.id, arInternal.id, dotEnv.id]) {
        const r = await postReply({ projectId: projA.id, text: 'try hidden', attachFileIds: [badId] })
        expect(r.status).toBe(403)
        expect(((await r.json()) as { error: { code: string } }).error.code).toBe(
          'hidden_file_not_attachable',
        )
      }

      const rFileIdor = await postReply({ projectId: projA.id, text: 'idor', attachFileIds: [bobFile.id] })
      expect(rFileIdor.status).toBe(403)
      expect(((await rFileIdor.json()) as { error: { code: string } }).error.code).toBe('forbidden')

      const rArtIdor = await postReply({ projectId: projA.id, text: 'idor art', attachArtifactIds: [bobArtifact.id] })
      expect(rArtIdor.status).toBe(403)
      expect(((await rArtIdor.json()) as { error: { code: string } }).error.code).toBe('forbidden')

      const rDel = await postReply({ projectId: projA.id, text: 'del', attachFileIds: [deletedFile.id] })
      expect(rDel.status).toBe(404)
      expect(((await rDel.json()) as { error: { code: string } }).error.code).toBe('file_not_found')

      const rOver5 = await postReply({
        projectId: projA.id,
        text: 'too many',
        attachFileIds: ['f1', 'f2', 'f3', 'f4', 'f5', 'f6'],
      })
      expect(rOver5.status).toBe(400)

      const rOver3 = await postReply({
        projectId: projA.id,
        text: 'over default 3',
        attachFileIds: validFiles,
      })
      expect(rOver3.status).toBe(400)
      expect(((await rOver3.json()) as { error: { code: string } }).error.code).toBe(
        'too_many_attachments',
      )

      await expect(
        domain.replyExternalChannel({
          endpointId: epA.id,
          rawBody: { projectId: projA.id, text: 'xss', attachFileIds: [validFiles[0]!] },
          publicBaseUrl: 'javascript:alert(1)',
        }),
      ).rejects.toMatchObject({ status: 400, code: 'invalid_public_base_url' })

      expect(loadExternalIngestConfig({}).wechatOutboundFileMaxBytes).toBe(20 * 1024 * 1024)
      expect(loadExternalIngestConfig({}).wechatOutboundMaxAttachments).toBe(3)
      expect(
        loadExternalIngestConfig({
          WECHAT_OUTBOUND_FILE_MAX_BYTES: String(999 * 1024 * 1024),
          WECHAT_OUTBOUND_MAX_ATTACHMENTS: '99',
        }),
      ).toMatchObject({
        wechatOutboundFileMaxBytes: 50 * 1024 * 1024,
        wechatOutboundMaxAttachments: 5,
      })
      expect([0, 1, 15, 16, 17, 32].map(aesEcbPaddedSize)).toEqual([16, 16, 16, 32, 32, 48])
    } finally {
      await server.stop({ maxDrainMs: 0 })
      await domain.stop()
      await closeHttpServer(okIlink.server)
    }
  })
})
