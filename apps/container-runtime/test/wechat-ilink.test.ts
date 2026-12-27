import { createCipheriv } from 'node:crypto'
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
  ILINK_APP_ID,
  ILINK_CLIENT_VERSION,
  createExternalIngestDomain,
  ensureExternalIngestSchema,
  type ExternalIngestMeshEventInput,
} from '../server/domains/external-ingest/index.ts'
import { createContainerRuntimeServer } from '../server/http.ts'
import { SandboxStorage } from '../server/storage.ts'
import { ContainerStore } from '../server/store.ts'

const PNG_MAGIC_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
])
const PDF_VALID_BYTES = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'ascii')

function encryptAes128Ecb(plain: Uint8Array, key16: Buffer): Buffer {
  const cipher = createCipheriv('aes-128-ecb', key16, null)
  cipher.setAutoPadding(true)
  return Buffer.concat([cipher.update(plain), cipher.final()])
}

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

async function waitForCondition(fn: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`)
}

function readReqBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function startHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<{ server: Server; port: number; origin: string }> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: String(err) }))
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  return { server, port, origin: `http://127.0.0.1:${port}` }
}

function closeHttpServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  })
}

describe('WeChat ClawBot iLink QR Bind API & End-to-End Lease-Locked Poller', () => {
  let pool: Pool
  let closeDb: () => Promise<void>
  let tmpDir: string
  let storage: SandboxStorage
  let store: ContainerStore

  beforeAll(async () => {
    const db = await createPglitePool()
    pool = db.pool
    closeDb = db.close
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-wx-ilink-e2e-'))
    storage = new SandboxStorage(tmpDir)
    await storage.ensureWritable()
    store = new ContainerStore({ pool, storage, container: DEFAULT_GENERIC_CONTAINER })
    await store.syncContainerConfig()
  })

  afterAll(async () => {
    await closeDb()
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('handles all 8 empirical QR states, SSRF redirect rejection, fail-closed 503, auth/guest/bridge/cross-tenant gates, and zero token leakage via HTTP', async () => {
    const observedHeaders: Array<Record<string, string | string[] | undefined>> = []
    const observedVerifyCodes: string[] = []
    let redirectServerHits = 0
    let qrCounter = 0

    const redirectSrv = await startHttpServer((req, res) => {
      redirectServerHits += 1
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      const vc = u.searchParams.get('verify_code')
      if (vc) observedVerifyCodes.push(vc)

      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      if (vc === '999999') {
        res.end(JSON.stringify({ ret: 0, status: 'verify_code_blocked' }))
        return
      }
      if (vc === '654321') {
        res.end(
          JSON.stringify({
            ret: 0,
            status: 'confirmed',
            bot_token: 'wx_secret_bot_token_do_not_leak_001',
            ilink_bot_id: 'bot_001@im.bot',
            baseurl: redirectSrv.origin,
            ilink_user_id: 'alice_wx@im.wechat',
          }),
        )
        return
      }
      res.end(JSON.stringify({ ret: 0, status: 'need_verifycode' }))
    })

    let nextStatusSequence: Array<Record<string, unknown>> = []
    let primaryStatusPollCount = 0
    let delayNextStatusMs = 0
    const primarySrv = await startHttpServer(async (req, res) => {
      observedHeaders.push({ ...req.headers })
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')

      if (u.pathname === '/ilink/bot/get_bot_qrcode') {
        await readReqBody(req)
        qrCounter += 1
        const qrId = `qr_ticket_${qrCounter}`
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.end(
          JSON.stringify({
            ret: 0,
            qrcode: qrId,
            qrcode_img_content: `https://liteapp.weixin.qq.com/q/7GiQu1?qrcode=${qrId}`,
          }),
        )
        return
      }

      if (u.pathname === '/ilink/bot/get_qrcode_status') {
        primaryStatusPollCount += 1
        if (delayNextStatusMs > 0) {
          const d = delayNextStatusMs
          delayNextStatusMs = 0
          await new Promise((r) => setTimeout(r, d))
        }
        const nextPayload = nextStatusSequence.shift() ?? { ret: 0, status: 'wait' }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.end(JSON.stringify(nextPayload))
        return
      }

      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      res.end(JSON.stringify({ ret: 0 }))
    })

    const { project: projAlice } = await store.createProject('usr_alice', { title: '微信绑定项目' })
    const auth = new AuthService({
      authMode: 'dev_header',
      bridgeToken: 'bridge-secret-token-xyz',
      sessionSecret: 'session-secret-for-test-only-123456',
      cookieSecure: false,
    })

    const domain = createExternalIngestDomain({
      pool,
      store,
      storage,
      config: { masterKey: '1'.repeat(64), batchPollIntervalMs: 0 },
      claimScanIntervalMs: 0,
      wechatIlink: {
        protocol: {
          baseUrl: primarySrv.origin,
          allowedOriginsForTest: new Set([primarySrv.origin, redirectSrv.origin]),
        },
        cdnBaseUrl: primarySrv.origin,
      },
    })

    const server = createContainerRuntimeServer({
      config: {
        port: 0,
        host: '127.0.0.1',
        authMode: 'dev_header',
        bridgeToken: 'bridge-secret-token-xyz',
        sessionSecret: 'session-secret-for-test-only-123456',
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
      } as unknown as RuntimeConfig,
      store,
      auth,
      externalIngest: domain,
    })

    const baseUrl = await server.start()
    try {
      // Auth boundary gates: unauth 401, bridge token 401, guest 403
      expect((await fetch(`${baseUrl}/api/external-endpoints/wechat/qr-start`, { method: 'POST' })).status).toBe(
        401,
      )
      expect(
        (
          await fetch(`${baseUrl}/api/external-endpoints/wechat/qr-start`, {
            method: 'POST',
            headers: { Authorization: 'Bearer bridge-secret-token-xyz', 'X-Subject': 'usr_alice' },
          })
        ).status,
      ).toBe(401)
      expect(
        (
          await fetch(`${baseUrl}/api/external-endpoints/wechat/qr-start`, {
            method: 'POST',
            headers: { 'X-Subject': 'gst_anonymous' },
          })
        ).status,
      ).toBe(403)

      // Start QR session via V5 alias
      const startRes = await fetch(`${baseUrl}/api/external-endpoints/wechat/qr-start`, {
        method: 'POST',
        headers: { 'X-Subject': 'usr_alice', 'Content-Type': 'application/json' },
        body: JSON.stringify({ defaultProjectId: projAlice.id }),
      })
      expect(startRes.status).toBe(201)
      const started = (await startRes.json()) as { sessionId: string; qrUrl: string; expiresAt: string }
      expect(started.sessionId).toMatch(/^wqs_/)
      expect(started.qrUrl).toContain('https://liteapp.weixin.qq.com/q/7GiQu1?qrcode=')

      // Verify exact empirical headers sent to iLink upstream
      const firstHeaders = observedHeaders[0]!
      expect(firstHeaders['ilink-app-id']).toBe(ILINK_APP_ID)
      expect(firstHeaders['ilink-app-clientversion']).toBe(ILINK_CLIENT_VERSION)
      expect(firstHeaders['authorizationtype']).toBe('ilink_bot_token')
      expect(Number(Buffer.from(String(firstHeaders['x-wechat-uin']), 'base64').toString('utf8'))).toBeGreaterThanOrEqual(0)

      // Cross-tenant poll MUST be rejected 403!
      expect(
        (
          await fetch(`${baseUrl}/api/container/v1/external-endpoints/wechat/qr-status/${started.sessionId}`, {
            headers: { 'X-Subject': 'usr_bob' },
          })
        ).status,
      ).toBe(403)

      nextStatusSequence = [
        { ret: 0, status: 'wait' },
        { ret: 0, status: 'scaned' },
        { ret: 0, status: 'scaned_but_redirect', redirect_host: '169.254.169.254' },
        { ret: 0, status: 'scaned_but_redirect', redirect_host: `127.0.0.1:${redirectSrv.port}` },
      ]

      const poll = (sid: string, query = '') =>
        fetch(`${baseUrl}/api/external-endpoints/wechat/qr-status/${sid}${query}`, {
          headers: { 'X-Subject': 'usr_alice' },
        })

      // 1) wait -> 2) scaned (single n!) -> 3) SSRF redirect blocked -> 4) valid redirect
      expect((await (await poll(started.sessionId)).json())).toMatchObject({ rawStatus: 'wait', status: 'waiting' })
      expect((await (await poll(started.sessionId)).json())).toMatchObject({ rawStatus: 'scaned', status: 'scanned' })

      const rSsrf = await poll(started.sessionId)
      expect(rSsrf.status).toBe(400)
      expect(((await rSsrf.json()) as { error: { code: string } }).error.code).toBe('wechat_ilink_redirect_blocked')

      expect((await (await poll(started.sessionId)).json())).toMatchObject({
        rawStatus: 'scaned_but_redirect',
        status: 'scanned',
      })

      // 5) need_verifycode -> 6) verify_code_blocked -> 7) confirmed (ZERO secret leakage!)
      expect((await (await poll(started.sessionId)).json())).toMatchObject({
        rawStatus: 'need_verifycode',
        status: 'needs_verify_code',
      })
      expect(redirectServerHits).toBe(1)

      expect((await (await poll(started.sessionId, '?verifyCode=999999')).json())).toMatchObject({
        rawStatus: 'verify_code_blocked',
        status: 'blocked',
      })

      const rConfRes = await poll(started.sessionId, '?verifyCode=654321')
      expect(rConfRes.status).toBe(200)
      const rConfText = await rConfRes.text()
      // P1-2: ZERO plaintext bot_token AND ZERO plaintext ilink_bot_id leaked in HTTP DTOs!
      expect(rConfText).not.toContain('wx_secret_bot_token_do_not_leak_001')
      expect(rConfText).not.toContain('bot_001@im.bot')
      expect(rConfText).not.toContain('ilinkBotId')
      expect(rConfText).not.toContain('encryptedCredentialsJson')
      const rConf = JSON.parse(rConfText) as {
        status: string
        rawStatus: string
        endpoint: { id: string; kind: string; status: string; hasCredentials: boolean; defaultProjectId: string }
      }
      expect(rConf).toMatchObject({
        status: 'confirmed',
        rawStatus: 'confirmed',
        endpoint: {
          kind: 'wechat_ilink',
          status: 'active',
          hasCredentials: true,
          defaultProjectId: projAlice.id,
        },
      })
      expect(observedVerifyCodes).toEqual(['999999', '654321'])

      const dbRow = await pool.query(`SELECT encrypted_credentials_json FROM external_endpoints WHERE id = $1`, [
        rConf.endpoint.id,
      ])
      expect(String(dbRow.rows[0]?.encrypted_credentials_json)).not.toContain('wx_secret_bot_token_do_not_leak_001')

      // 8) Remaining 2 states: expired & binded_redirect
      const start2 = (await (
        await fetch(`${baseUrl}/api/container/v1/external-endpoints/wechat/qr-start`, {
          method: 'POST',
          headers: { 'X-Subject': 'usr_alice' },
        })
      ).json()) as { sessionId: string }
      nextStatusSequence = [{ ret: 0, status: 'expired' }]
      expect((await (await poll(start2.sessionId)).json())).toMatchObject({ rawStatus: 'expired', status: 'expired' })

      const start3 = (await (
        await fetch(`${baseUrl}/api/container/v1/external-endpoints/wechat/qr-start`, {
          method: 'POST',
          headers: { 'X-Subject': 'usr_alice' },
        })
      ).json()) as { sessionId: string }
      nextStatusSequence = [{ ret: 0, status: 'binded_redirect' }]
      expect((await (await poll(start3.sessionId)).json())).toMatchObject({
        rawStatus: 'binded_redirect',
        status: 'confirmed',
        alreadyBound: true,
        endpoint: { id: rConf.endpoint.id },
      })

      // Verify GET / PATCH / DELETE /api/container/v1/external-endpoints* via HTTP (zero token/bot-id leakage)
      const listRes = await fetch(`${baseUrl}/api/container/v1/external-endpoints`, {
        headers: { 'X-Subject': 'usr_alice' },
      })
      expect(listRes.status).toBe(200)
      const listText = await listRes.text()
      expect(listText).not.toContain('wx_secret_bot_token_do_not_leak_001')
      expect(listText).not.toContain('bot_001@im.bot')
      expect(listText).not.toContain('ilinkBotId')
      expect(JSON.parse(listText).endpoints.some((e: { id: string }) => e.id === rConf.endpoint.id)).toBe(true)

      // P1-5: Per-session single-flight coalescing — 8 concurrent qr-status calls open strictly 1 upstream poll!
      const startCoalesce = (await (
        await fetch(`${baseUrl}/api/external-endpoints/wechat/qr-start`, {
          method: 'POST',
          headers: { 'X-Subject': 'usr_alice' },
        })
      ).json()) as { sessionId: string }
      const pollsBeforeCoalesce = primaryStatusPollCount
      delayNextStatusMs = 120
      nextStatusSequence = [{ ret: 0, status: 'wait' }]
      const concurrentPolls = await Promise.all(
        Array.from({ length: 8 }, () => poll(startCoalesce.sessionId).then((r) => r.json())),
      )
      expect(primaryStatusPollCount - pollsBeforeCoalesce).toBe(1)
      expect(concurrentPolls.every((r) => r.status === 'waiting')).toBe(true)

      const delRes = await fetch(`${baseUrl}/api/container/v1/external-endpoints/${rConf.endpoint.id}`, {
        method: 'DELETE',
        headers: { 'X-Subject': 'usr_alice' },
      })
      expect(delRes.status).toBe(200)
      expect(await delRes.json()).toEqual({ ok: true, id: rConf.endpoint.id, status: 'revoked' })

      // Fail-closed 503 when prod master key is unset
      const prodUnconfigured = createExternalIngestDomain({
        pool,
        store,
        storage,
        config: { masterKey: null, isProduction: true, batchPollIntervalMs: 0 },
        claimScanIntervalMs: 0,
        wechatIlink: { protocol: { baseUrl: primarySrv.origin } },
        onWarn: () => {},
      })
      await expect(prodUnconfigured.startWechatQrSession('usr_alice', {})).rejects.toMatchObject({
        status: 503,
        code: 'credential_vault_unconfigured',
      })
    } finally {
      await server.stop({ maxDrainMs: 0 })
      await domain.stop()
      await closeHttpServer(primarySrv.server)
      await closeHttpServer(redirectSrv.server)
    }
  })

  it('runs lease-locked poller end-to-end: uint64 ingest, #项目名 + URL chain + dual AES media + 0-cost voice, single receipt, -14 reauth halt + mesh signal, and pause/unbind abort + wipe', async () => {
    const imgKeyHex = '0123456789abcdef0123456789abcdef'
    const fileKeyHex = 'fedcba9876543210fedcba9876543210'
    const encPng = encryptAes128Ecb(PNG_MAGIC_BYTES, Buffer.from(imgKeyHex, 'hex'))
    const encPdf = encryptAes128Ecb(PDF_VALID_BYTES, Buffer.from(fileKeyHex, 'hex'))

    const articleSrv = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end('<html><head><title>园区验收标准</title></head><body><article><h1>园区验收标准</h1><p>必须通过三级等保测评。</p></article></body></html>')
    })

    const cdnSrv = await startHttpServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      res.end(req.url?.includes('img_01') ? encPng : encPdf)
    })

    let pollCount = 0
    let notifyStartCount = 0
    let notifyStopCount = 0
    let phase: 'deliver_batch' | 'idle' | 'stale_token' | 'long_hold' = 'deliver_batch'
    const sentReceipts: Array<{ text: string; contextToken: string; toUserId: string }> = []
    const heldRef: { current: ServerResponse | null } = { current: null }

    const ilinkSrv = await startHttpServer(async (req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      const bodyStr = await readReqBody(req)

      if (u.pathname === '/ilink/bot/msg/notifystart') {
        notifyStartCount += 1
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.end(JSON.stringify({ ret: 0 }))
        return
      }
      if (u.pathname === '/ilink/bot/msg/notifystop') {
        notifyStopCount += 1
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.end(JSON.stringify({ ret: 0 }))
        return
      }
      if (u.pathname === '/ilink/bot/sendmessage') {
        const parsed = JSON.parse(bodyStr) as {
          msg: { to_user_id: string; context_token: string; item_list: Array<{ text_item: { text: string } }> }
        }
        sentReceipts.push({
          toUserId: parsed.msg.to_user_id,
          contextToken: parsed.msg.context_token,
          text: parsed.msg.item_list[0]?.text_item?.text ?? '',
        })
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.end(JSON.stringify({ ret: 0 }))
        return
      }
      if (u.pathname === '/ilink/bot/getupdates') {
        pollCount += 1
        if (phase === 'deliver_batch') {
          phase = 'idle'
          const rawJson = `{
            "ret": 0,
            "get_updates_buf": "cursor_buf_v2",
            "longpolling_timeout_ms": 2000,
            "msgs": [
              {
                "message_id": 18446744073709551614,
                "from_user_id": "",
                "message_type": 1,
                "item_list": [{ "type": 1, "text_item": { "text": "spoofed empty sender MUST be dropped" } }]
              },
              {
                "message_id": 18446744073709551613,
                "message_type": 1,
                "item_list": [{ "type": 1, "text_item": { "text": "omitted sender MUST be dropped" } }]
              },
              {
                "message_id": 18446744073709551615,
                "from_user_id": "owner_wx@im.wechat",
                "message_type": 1,
                "context_token": "fresh_ctx_tok_7788",
                "item_list": [
                  { "type": 1, "text_item": { "text": "#智慧园区 参考文档 http://spec.example.test:${articleSrv.port}/standard 请汇总" } },
                  { "type": 2, "image_item": { "aeskey": "${imgKeyHex}", "media": { "full_url": "${cdnSrv.origin}/img_01" } } },
                  { "type": 4, "file_item": { "file_name": "合同附件.pdf", "media": { "full_url": "${cdnSrv.origin}/doc_01", "aes_key": "${Buffer.from(fileKeyHex, 'ascii').toString('base64')}" } } },
                  { "type": 3, "voice_item": { "text": "下周三前完成终稿评审" } }
                ]
              }
            ]
          }`
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
          res.end(rawJson)
          return
        }
        if (phase === 'stale_token') {
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
          res.end(JSON.stringify({ ret: -14, errcode: -14, errmsg: 'session expired' }))
          return
        }
        heldRef.current = res
        req.on('close', () => {
          if (heldRef.current === res) heldRef.current = null
        })
        return
      }

      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      res.end(JSON.stringify({ ret: 0 }))
    })

    const { project: projDefault } = await store.createProject('usr_poller', { title: '默认项目' })
    const { project: projPark } = await store.createProject('usr_poller', { title: '智慧园区项目' })
    const emittedMeshEvents: ExternalIngestMeshEventInput[] = []

    const domain = createExternalIngestDomain({
      pool,
      store,
      storage,
      config: { masterKey: '2'.repeat(64), batchPollIntervalMs: 0 },
      claimScanIntervalMs: 0,
      fetchOptions: {
        allowedPorts: new Set([80, 443, articleSrv.port]),
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        connectAddressMapper: () => ({ address: '127.0.0.1', family: 4 }),
      },
      wechatIlink: {
        protocol: {
          baseUrl: ilinkSrv.origin,
          allowedOriginsForTest: new Set([ilinkSrv.origin]),
        },
        cdnBaseUrl: cdnSrv.origin,
        cdnDownloadOptions: { allowedOriginsForTest: new Set([cdnSrv.origin]) },
        getUpdatesTimeoutMs: 5_000,
      },
      emitMeshEvent: async (evt) => {
        emittedMeshEvents.push(evt)
        return { signalId: `sig_mock_${emittedMeshEvents.length}` }
      },
    })

    try {
      const ep = await domain.createEndpoint(
        'usr_poller',
        {
          kind: 'wechat_ilink',
          displayName: '我的微信助手',
          status: 'active',
          defaultProjectId: projDefault.id,
          debounceWindowMs: 20_000,
        },
        {
          bot_token: 'wx_live_tok_999',
          ilink_bot_id: 'bot_999@im.bot',
          baseurl: ilinkSrv.origin,
          ilink_user_id: 'owner_wx@im.wechat',
          cdn_baseurl: cdnSrv.origin,
        },
      )

      domain.start()
      expect(await domain.leaseManager.scanAndSpawnOnce()).toBe(1)

      await waitForCondition(async () => {
        const r = await pool.query(`SELECT cursor_state_json FROM external_endpoints WHERE id = $1`, [ep.id])
        return (r.rows[0]?.cursor_state_json as { getUpdatesBuf?: string } | undefined)?.getUpdatesBuf === 'cursor_buf_v2'
      })
      expect(notifyStartCount).toBe(1)

      const itemsRes = await pool.query(
        `SELECT external_msg_id FROM external_ingest_items WHERE endpoint_id = $1 ORDER BY created_at ASC`,
        [ep.id],
      )
      expect(itemsRes.rows.some((r) => String(r.external_msg_id).startsWith('wx:18446744073709551615:'))).toBe(true)
      expect(itemsRes.rows.length).toBe(5)

      const flushed = await domain.flushDueBatchesOnce(new Date(Date.now() + 30_000))
      expect(flushed.length).toBe(1)
      expect(flushed[0]).toMatchObject({ targetKind: 'project', targetProjectId: projPark.id, receiptSent: true })
      expect(flushed[0]!.archivedItems.length).toBe(5)

      const parkFiles = await store.listProjectFiles(projPark.id)
      expect(parkFiles.some((f) => f.path.startsWith('01-原始资料/外部收件/') && f.path.endsWith('.pdf'))).toBe(true)
      expect(parkFiles.some((f) => f.path.startsWith('01-原始资料/外部收件/') && f.path.endsWith('.png'))).toBe(true)

      expect(sentReceipts).toEqual([
        {
          toUserId: 'owner_wx@im.wechat',
          contextToken: 'fresh_ctx_tok_7788',
          text: '已收到 5 项资料，已存入《智慧园区项目》',
        },
      ])

      // Verify `-14` stale token immediately halts polling, marks `reauth_required`, & emits mesh signal!
      phase = 'stale_token'
      if (heldRef.current) {
        const resToFlush = heldRef.current
        heldRef.current = null
        resToFlush.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        resToFlush.end(JSON.stringify({ ret: -14, errcode: -14, errmsg: 'stale' }))
      }

      await waitForCondition(async () => {
        const cur = await domain.getEndpoint('usr_poller', ep.id)
        return cur.status === 'reauth_required' && domain.leaseManager.getActivePollerIds().length === 0
      })
      const pollsAtHalt = pollCount
      await new Promise((r) => setTimeout(r, 120))
      expect(pollCount).toBe(pollsAtHalt)
      expect(
        emittedMeshEvents.some(
          (e) => e.topic === 'external.endpoint.reauth_required' && e.payload.endpointId === ep.id,
        ),
      ).toBe(true)

      // Re-bind -> pause aborts poller -> resume -> delete/revoke aborts poller & wipes credentials!
      phase = 'long_hold'
      await domain.ingestService.endpoints.upsertWechatIlinkEndpoint({
        ownerSubject: 'usr_poller',
        displayName: '我的微信助手',
        defaultProjectId: projPark.id,
        wakeupPolicy: 'passive_index',
        debounceWindowMs: 20_000,
        credentials: {
          bot_token: 'wx_live_tok_rebound',
          ilink_bot_id: 'bot_999@im.bot',
          baseurl: ilinkSrv.origin,
          ilink_user_id: 'owner_wx@im.wechat',
          cdn_baseurl: cdnSrv.origin,
        },
      })
      expect(await domain.leaseManager.scanAndSpawnOnce()).toBe(1)
      await waitForCondition(() => domain.leaseManager.getActivePollerIds().includes(ep.id))

      expect((await domain.updateEndpoint('usr_poller', ep.id, { status: 'paused' })).status).toBe('paused')
      await waitForCondition(() => domain.leaseManager.getActivePollerIds().length === 0)
      expect(notifyStopCount).toBeGreaterThanOrEqual(1)

      await domain.updateEndpoint('usr_poller', ep.id, { status: 'active' })
      await waitForCondition(() => domain.leaseManager.getActivePollerIds().includes(ep.id))

      expect((await domain.revokeEndpoint('usr_poller', ep.id)).status).toBe('revoked')
      await waitForCondition(() => domain.leaseManager.getActivePollerIds().length === 0)

      const wipedRow = await pool.query(
        `SELECT status, encrypted_credentials_json, cursor_state_json, lease_owner FROM external_endpoints WHERE id = $1`,
        [ep.id],
      )
      expect(wipedRow.rows[0]).toMatchObject({
        status: 'revoked',
        encrypted_credentials_json: null,
        cursor_state_json: {},
        lease_owner: null,
      })

      // PATCH status='revoked' also wipes credentials cleanly
      const ep2 = await domain.createEndpoint(
        'usr_poller',
        { kind: 'wechat_ilink', displayName: 'Second', status: 'active' },
        {
          bot_token: 'tok_second',
          ilink_bot_id: 'b2@im.bot',
          baseurl: ilinkSrv.origin,
          ilink_user_id: 'u2@im.wechat',
          cdn_baseurl: cdnSrv.origin,
        },
      )
      const patchedRevoked = await domain.updateEndpoint('usr_poller', ep2.id, { status: 'revoked' })
      expect(patchedRevoked).toMatchObject({ status: 'revoked', hasCredentials: false })
      const wipedRow2 = await pool.query(`SELECT encrypted_credentials_json FROM external_endpoints WHERE id = $1`, [
        ep2.id,
      ])
      expect(wipedRow2.rows[0]?.encrypted_credentials_json).toBeNull()
    } finally {
      await domain.stop()
      await closeHttpServer(ilinkSrv.server)
      await closeHttpServer(cdnSrv.server)
      await closeHttpServer(articleSrv.server)
    }
  })
})
