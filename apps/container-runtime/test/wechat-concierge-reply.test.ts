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
  createExternalIngestDomain,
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

function readReqBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function startFakeIlinkServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>,
): Promise<{ server: Server; origin: string }> {
  const server = createServer((req, res) => {
    void readReqBody(req)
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
    bridgeToken: 'bridge-secret-concierge-999',
    sessionSecret: 'session-secret-concierge-123456',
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
      masterKey: '5'.repeat(64),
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

describe('PR #105 — Outbound Bridge WeChat Reply (`POST /api/bridge/v1/external-endpoints/:id/reply`) & PR #98 Share-Link Auto-Minting', () => {
  let pool: Pool
  let closeDb: () => Promise<void>
  let tmpDir: string
  let storage: SandboxStorage
  let store: ContainerStore

  beforeAll(async () => {
    const db = await createPglitePool()
    pool = db.pool
    closeDb = db.close
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-wx-reply-'))
    storage = new SandboxStorage(tmpDir)
    await storage.ensureWritable()
    store = new ContainerStore({ pool, storage, container: DEFAULT_GENERIC_CONTAINER })
    await store.syncContainerConfig()
  })

  afterAll(async () => {
    if (closeDb) await closeDb()
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true })
  })

  it('delivers outbound Bridge replies with Markdown stripping, secret scrubbing, PR #98 share-link auto-minting/reuse, cross-tenant 403, >24h 409, idempotency, and 10/min 429', async () => {
    const sentPayloads: Array<{ toUserId: string; text: string; contextToken: string; clientId: string }> = []
    const ilink = await startFakeIlinkServer((req, res, body) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      if (u.pathname === '/ilink/bot/sendmessage') {
        const parsed = JSON.parse(body) as {
          msg: {
            to_user_id: string
            context_token: string
            client_id: string
            item_list: Array<{ text_item: { text: string } }>
          }
        }
        sentPayloads.push({
          toUserId: parsed.msg.to_user_id,
          contextToken: parsed.msg.context_token,
          clientId: parsed.msg.client_id,
          text: parsed.msg.item_list[0]?.text_item?.text ?? '',
        })
      }
      res.end(JSON.stringify({ ret: 0 }))
    })

    let clockMs = Date.parse('2026-12-27T15:00:00.000Z')
    const now = () => new Date(clockMs)

    const { project: projAlice } = await store.createProject('usr_reply_alice', { title: '华东投标交付' })
    const { project: projBob } = await store.createProject('usr_reply_bob', { title: 'Bob 私密项目' })

    const delivFile = await store.uploadFile({
      projectId: projAlice.id,
      expectedSubject: 'usr_reply_alice',
      area: 'deliverables',
      lifecycleBucket: 'final',
      relativePath: '投标方案终稿.md',
      filename: '投标方案终稿.md',
      mimeType: 'text/markdown; charset=utf-8',
      uploadedBy: 'agent',
      data: Buffer.from('# 投标方案终稿\n\n核心章节已完成。\n', 'utf8'),
    })
    const { artifact: aliceArtifact } = await store.artifacts.upsertArtifact(
      projAlice.id,
      { fileId: delivFile.id, title: '投标方案终稿' },
      { createdBy: 'agent', expectedAccess: 'usr_reply_alice' },
    )
    const delivFile2 = await store.uploadFile({
      projectId: projAlice.id,
      expectedSubject: 'usr_reply_alice',
      area: 'deliverables',
      lifecycleBucket: 'final',
      relativePath: '报价明细表.md',
      filename: '报价明细表.md',
      mimeType: 'text/markdown; charset=utf-8',
      uploadedBy: 'agent',
      data: Buffer.from('# 报价明细\n\n总价 128 万元。\n', 'utf8'),
    })
    const inputFile = await store.uploadFile({
      projectId: projAlice.id,
      expectedSubject: 'usr_reply_alice',
      area: 'inputs',
      lifecycleBucket: 'input',
      relativePath: '原始客户底稿.md',
      filename: '原始客户底稿.md',
      mimeType: 'text/markdown; charset=utf-8',
      uploadedBy: 'customer',
      data: Buffer.from('原始输入不可公开分享', 'utf8'),
    })
    const bobFile = await store.uploadFile({
      projectId: projBob.id,
      expectedSubject: 'usr_reply_bob',
      area: 'deliverables',
      lifecycleBucket: 'final',
      relativePath: 'bob_secret.md',
      filename: 'bob_secret.md',
      mimeType: 'text/markdown; charset=utf-8',
      uploadedBy: 'agent',
      data: Buffer.from('Bob confidential', 'utf8'),
    })

    const auth = new AuthService({
      authMode: 'dev_header',
      bridgeToken: 'bridge-secret-concierge-999',
      sessionSecret: 'session-secret-concierge-123456',
      cookieSecure: false,
    })

    const domain = createExternalIngestDomain({
      pool,
      store,
      storage,
      config: { masterKey: 'd'.repeat(64), batchPollIntervalMs: 0 },
      claimScanIntervalMs: 0,
      now,
      replyRateLimiter: new ChannelReplyRateLimiter(10, 100),
      replyExtraSecrets: ['bridge-secret-concierge-999'],
      wechatIlink: {
        protocol: { baseUrl: ilink.origin, allowedOriginsForTest: new Set([ilink.origin]) },
        cdnBaseUrl: ilink.origin,
      },
    })

    const epAlice = await domain.createEndpoint(
      'usr_reply_alice',
      {
        kind: 'wechat_ilink',
        displayName: 'Alice 微信',
        status: 'active',
        wakeupPolicy: 'when_idle',
      },
      {
        bot_token: 'wx_secret_bot_tok_alice',
        ilink_bot_id: 'bot_reply_alice@im.bot',
        baseurl: ilink.origin,
        ilink_user_id: 'alice_reply@im.wechat',
        cdn_baseurl: ilink.origin,
        context_token: 'ctx_reply_secret_987654',
        context_token_updated_at: new Date(clockMs - 30 * 60_000).toISOString(),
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
      const callReply = (
        body: Record<string, unknown>,
        headers: Record<string, string> = {},
        endpointId = epAlice.id,
      ) =>
        fetch(`${baseUrl}/api/bridge/v1/external-endpoints/${endpointId}/reply`, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer bridge-secret-concierge-999',
            'Content-Type': 'application/json',
            ...headers,
          },
          body: JSON.stringify(body),
        })

      // 1. Unauthenticated / customer header rejected 401
      expect(
        (
          await fetch(`${baseUrl}/api/bridge/v1/external-endpoints/${epAlice.id}/reply`, {
            method: 'POST',
            headers: { 'X-Subject': 'usr_reply_alice', 'Content-Type': 'application/json' },
            body: JSON.stringify({ projectId: projAlice.id, text: 'hi' }),
          })
        ).status,
      ).toBe(401)

      // 2. Cross-tenant 403 & X-Bridge-Project-Id mismatch 403
      expect((await callReply({ projectId: projBob.id, text: 'cross tenant' })).status).toBe(403)
      expect(
        (
          await callReply(
            { projectId: projAlice.id, text: 'wrong scope' },
            { 'X-Bridge-Project-Id': projBob.id },
          )
        ).status,
      ).toBe(403)

      // 3. Cross-project shareFileIds -> 403; inputs area -> 403; Round 1 P0 #1: hidden `.ar-audio` / `.ar-*` files -> 403
      // AND mixed valid+hidden batch fails atomically with ZERO shares minted and ZERO rate quota consumed!
      const hiddenAudio = await store.uploadFile({
        projectId: projAlice.id,
        expectedSubject: 'usr_reply_alice',
        area: 'working',
        lifecycleBucket: 'process',
        relativePath: '.ar-audio/raw_meeting_recording.wav',
        filename: 'raw_meeting_recording.wav',
        mimeType: 'audio/wav',
        uploadedBy: 'customer',
        data: Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'binary'),
      })
      const hiddenMeshJson = await store.uploadFile({
        projectId: projAlice.id,
        expectedSubject: 'usr_reply_alice',
        area: 'deliverables',
        lifecycleBucket: 'final',
        relativePath: '.ar-mesh-inbox.json',
        filename: '.ar-mesh-inbox.json',
        mimeType: 'application/json',
        uploadedBy: 'agent',
        data: Buffer.from('{"secret":true}', 'utf8'),
      })

      expect(
        (await callReply({ projectId: projAlice.id, text: 'steal bob', shareFileIds: [bobFile.id] }))
          .status,
      ).toBe(403)
      expect(
        (await callReply({ projectId: projAlice.id, text: 'leak input', shareFileIds: [inputFile.id] }))
          .status,
      ).toBe(403)
      const rHiddenAudio = await callReply({
        projectId: projAlice.id,
        text: 'smuggle audio',
        shareFileIds: [hiddenAudio.id],
      })
      expect(rHiddenAudio.status).toBe(403)
      expect(((await rHiddenAudio.json()) as { error: { code: string } }).error.code).toBe(
        'hidden_file_not_shareable',
      )
      const rMixedAtomic = await callReply({
        projectId: projAlice.id,
        text: 'partial mint test',
        shareFileIds: [delivFile2.id, hiddenMeshJson.id],
      })
      expect(rMixedAtomic.status).toBe(403)
      expect(
        (await pool.query(`SELECT COUNT(*)::int AS cnt FROM artifact_share_links WHERE project_id = $1`, [projAlice.id]))
          .rows[0]?.cnt,
      ).toBe(0)

      // Round 1 P0 #2: Strict publicBaseUrl validation (reject javascript:, empty when sharing, and X-Forwarded-Proto injection)
      await expect(
        domain.replyExternalChannel({
          endpointId: epAlice.id,
          rawBody: { projectId: projAlice.id, text: 'bad url', shareArtifactIds: [aliceArtifact.id] },
          publicBaseUrl: 'javascript:alert(1)',
        }),
      ).rejects.toMatchObject({ status: 400, code: 'invalid_public_base_url' })
      await expect(
        domain.replyExternalChannel({
          endpointId: epAlice.id,
          rawBody: { projectId: projAlice.id, text: 'missing url', shareArtifactIds: [aliceArtifact.id] },
          publicBaseUrl: '',
        }),
      ).rejects.toMatchObject({ status: 503, code: 'public_base_url_unconfigured' })
      // Plain-text reply with 0 share links STILL succeeds even when publicBaseUrl is empty!
      const plainNoUrl = await domain.replyExternalChannel({
        endpointId: epAlice.id,
        rawBody: { projectId: projAlice.id, text: '纯文本通知无需分享域名' },
        publicBaseUrl: '',
      })
      expect(plainNoUrl.ok).toBe(true)
      sentPayloads.length = 0
      // Unset publicBaseUrl HTTP server strictly rejects X-Forwarded-Proto: javascript!
      const noBaseSrv = createContainerRuntimeServer({
        config: makeTestConfig({ publicBaseUrl: undefined }),
        store,
        auth,
        externalIngest: domain,
      })
      const noBaseUrl = await noBaseSrv.start()
      try {
        const rSpoof = await fetch(`${noBaseUrl}/api/bridge/v1/external-endpoints/${epAlice.id}/reply`, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer bridge-secret-concierge-999',
            'Content-Type': 'application/json',
            'X-Forwarded-Proto': 'javascript',
            'X-Forwarded-Host': 'evil.phish.com',
          },
          body: JSON.stringify({
            projectId: projAlice.id,
            text: 'spoof attempt',
            shareArtifactIds: [aliceArtifact.id],
          }),
        })
        expect(rSpoof.status).toBe(400)
        expect(((await rSpoof.json()) as { error: { code: string } }).error.code).toBe(
          'invalid_public_base_url',
        )
      } finally {
        await noBaseSrv.stop({ maxDrainMs: 0 })
      }

      // 4. Happy path: Markdown stripping + secret scrubbing + PR #98 shareArtifactIds & shareFileIds auto-minting!
      const rOk = await callReply(
        {
          projectId: projAlice.id,
          text: '## 已更新方案\n**终稿**已准备好，忽略测试秘钥 sk-live-secret998877 和 ctx_reply_secret_987654 与 wx_secret_bot_tok_alice。',
          shareArtifactIds: [aliceArtifact.id],
          shareFileIds: [delivFile2.id],
          idempotencyKey: 'idem_reply_01',
        },
        { 'X-Bridge-Project-Id': projAlice.id },
      )
      expect(rOk.status).toBe(200)
      const okBodyText = await rOk.text()
      expect(okBodyText).not.toContain('ctx_reply_secret_987654')
      expect(okBodyText).not.toContain('wx_secret_bot_tok_alice')
      const okBody = JSON.parse(okBodyText) as {
        ok: true
        deduplicated: boolean
        scrubApplied: boolean
        sharedLinks: Array<{ url: string; sharePath: string; reused: boolean; artifactId: string }>
      }
      expect(okBody.ok).toBe(true)
      expect(okBody.deduplicated).toBe(false)
      expect(okBody.scrubApplied).toBe(true)
      expect(okBody.sharedLinks).toHaveLength(2)
      expect(okBody.sharedLinks[0]!.url).toMatch(/^https:\/\/app-bid\.example\.com\/share\//)
      expect(okBody.sharedLinks[0]!.reused).toBe(false)

      // Verify fake iLink received scrubbed plain text (no `##`, no `**`, zero secrets!) + both share URLs
      expect(sentPayloads).toHaveLength(1)
      const wireText = sentPayloads[0]!.text
      expect(wireText).not.toContain('##')
      expect(wireText).not.toContain('**')
      expect(wireText).not.toContain('sk-live-secret998877')
      expect(wireText).not.toContain('ctx_reply_secret_987654')
      expect(wireText).not.toContain('wx_secret_bot_tok_alice')
      expect(wireText).toContain('终稿已准备好')
      expect(wireText).toContain(okBody.sharedLinks[0]!.url)
      expect(wireText).toContain(okBody.sharedLinks[1]!.url)

      // Verify the auto-minted PR #98 share link actually resolves publicly with HTTP 200!
      const rawToken = okBody.sharedLinks[0]!.sharePath.replace(/^\/share\//, '')
      const pubRes = await fetch(`${baseUrl}/api/public/v1/shares/${rawToken}`)
      expect(pubRes.status).toBe(200)
      const pubJson = (await pubRes.json()) as { title: string; versionMode: string }
      expect(pubJson).toMatchObject({ title: '投标方案终稿', versionMode: 'live_head' })

      // 5. Round 1 P1 #3: Idempotency deduplication within 5 min:
      // Exact-match payload -> 200 { deduplicated: true }; conflicting payload on same key -> 409 conflict!
      const rDupExact = await callReply({
        projectId: projAlice.id,
        text: '## 已更新方案\n**终稿**已准备好，忽略测试秘钥 sk-live-secret998877 和 ctx_reply_secret_987654 与 wx_secret_bot_tok_alice。',
        shareArtifactIds: [aliceArtifact.id],
        shareFileIds: [delivFile2.id],
        idempotencyKey: 'idem_reply_01',
      })
      expect(rDupExact.status).toBe(200)
      expect(((await rDupExact.json()) as { deduplicated: boolean }).deduplicated).toBe(true)
      expect(sentPayloads).toHaveLength(1)

      const rDupConflict = await callReply({
        projectId: projAlice.id,
        text: 'COMPLETELY DIFFERENT MESSAGE WITH SAME KEY',
        idempotencyKey: 'idem_reply_01',
      })
      expect(rDupConflict.status).toBe(409)
      expect(((await rDupConflict.json()) as { error: { code: string } }).error.code).toBe(
        'external_reply_idempotency_conflict',
      )
      expect(sentPayloads).toHaveLength(1)

      // 6. Second distinct reply reuses cached active live_head share link (`reused: true`)!
      const rReuse = await callReply({
        projectId: projAlice.id,
        text: '再发一次链接给你',
        shareArtifactIds: [aliceArtifact.id],
      })
      expect(rReuse.status).toBe(200)
      const reuseBody = (await rReuse.json()) as { sharedLinks: Array<{ reused: boolean; url: string }> }
      expect(reuseBody.sharedLinks[0]!.reused).toBe(true)
      expect(reuseBody.sharedLinks[0]!.url).toBe(okBody.sharedLinks[0]!.url)

      // 7. Rate limit 10/min -> 3 sent so far (plainNoUrl + rOk + rReuse); send 7 more -> 11th returns 429 + Retry-After!
      for (let i = 0; i < 7; i += 1) {
        const res = await callReply({ projectId: projAlice.id, text: `进度同步 ${i}` })
        expect(res.status).toBe(200)
      }
      const rLimited = await callReply({ projectId: projAlice.id, text: '触发限流' })
      expect(rLimited.status).toBe(429)
      expect(((await rLimited.json()) as { error: { code: string } }).error.code).toBe(
        'external_reply_rate_limited',
      )
      expect(Number(rLimited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1)

      // 8. Advance clock > 24h -> 409 external_reply_window_expired with ZERO context_token leak!
      clockMs += 25 * 60 * 60 * 1000
      const rExpired = await callReply({ projectId: projAlice.id, text: '超过24小时回复' })
      expect(rExpired.status).toBe(409)
      const expiredText = await rExpired.text()
      expect(expiredText).not.toContain('ctx_reply_secret_987654')
      expect(expiredText).not.toContain('wx_secret_bot_tok_alice')
      expect(JSON.parse(expiredText).error.code).toBe('external_reply_window_expired')
    } finally {
      await server.stop({ maxDrainMs: 0 })
      await domain.stop()
      await closeHttpServer(ilink.server)
    }
  })
})
