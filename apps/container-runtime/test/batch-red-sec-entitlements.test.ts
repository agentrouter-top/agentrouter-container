// Regression Suite (Part 1 — Entitlements & Concurrency) for Combined Batch Red-Team Audit #849:
//  1. [P0 #1] wechatChannelsLimit rebind bypass, confirmation race, POST /external-endpoints race & binded_redirect fingerprint bind
//  2. [P0 #2] meetingCaptureEnabled & meetingCaptureMaxMinutes (chunks, import-complete, retry, worker SUM + pre-ASR gate)
//  3. [P1 #4] liveTeamBoard=false HTTP polling & hydration filtering (lastSeq advances cleanly)
//  4. [P1 #5] maxActiveProjects cross-context (Personal vs Org) concurrent serialization
//  5. [P1 #6] peerAgentContactsLimit transactional advisory-lock race defense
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
  attachRuntimeEntitlementsConfig,
  buildRuntimeEntitlementsConfig,
} from '../server/domains/billing/entitlements-service.ts'
import {
  createExternalIngestDomain,
  ensureExternalIngestSchema,
} from '../server/domains/external-ingest/index.ts'
import { startMeetingWorker } from '../server/domains/meetings/meeting-worker.ts'
import { signMeetingImportToken } from '../server/domains/meetings/meetings-helpers.ts'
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
  handler: (req: IncomingMessage, res: ServerResponse, body: Buffer) => void | Promise<void>,
): Promise<{ server: Server; origin: string; port: number }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      void Promise.resolve(handler(req, res, Buffer.concat(chunks))).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: String(err) }))
        }
      })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  return { server, origin: `http://127.0.0.1:${port}`, port }
}

function closeHttpServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  })
}

/** Generates a valid non-silent PCM WAV (8kHz 8-bit mono = 8000 B/s) with exact durationSec. */
function makePcmWavBytes(durationSec: number): Uint8Array {
  const sampleRate = 8000
  const dataBytes = Math.max(16, Math.round(durationSec * sampleRate))
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVEfmt ', 8, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate, 28)
  buf.writeUInt16LE(1, 32)
  buf.writeUInt16LE(8, 34)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(dataBytes, 40)
  for (let i = 0; i < dataBytes; i += 1) buf[44 + i] = i % 2 === 0 ? 180 : 80
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

function makeMinimalMp3Bytes(size = 512): Uint8Array {
  const buf = Buffer.alloc(Math.max(16, size), 0x11)
  buf.write('ID3', 0, 'ascii')
  buf[3] = 3
  buf[4] = 0
  buf[5] = 0
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

function makeTestConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    authMode: 'dev_header',
    bridgeToken: 'bridge-secret-batch-red-999',
    sessionSecret: 'session-secret-batch-red-123456',
    cookieSecure: false,
    operatorSubjects: ['ops_admin'],
    container: DEFAULT_GENERIC_CONTAINER,
    asrEnabled: true,
    asrBaseUrl: 'http://127.0.0.1:19999',
    asrApiKey: 'test-asr-key',
    asrModel: 'moss-transcribe-diarize',
    storage: { mode: 'local' },
    maxUploadBytes: 50 * 1024 * 1024,
    maxProjectStorageBytes: 0,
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
      masterKey: 'b'.repeat(64),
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

describe('Batch Red-Team Audit #849 Regressions — Entitlements & Concurrency (Track C)', () => {
  let pool: Pool
  let closeDb: () => Promise<void>
  let tmpDir: string
  let storage: SandboxStorage
  let store: ContainerStore

  beforeAll(async () => {
    const db = await createPglitePool()
    pool = db.pool
    closeDb = db.close
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-batch-red-ent-'))
    storage = new SandboxStorage(tmpDir)
    await storage.ensureWritable()
    const testContainer = { ...DEFAULT_GENERIC_CONTAINER }
    const entitlementsConfig = buildRuntimeEntitlementsConfig({
      container: testContainer,
      env: {
        DEFAULT_ENTITLEMENTS_JSON: JSON.stringify({
          maxActiveProjects: 1,
          collaborationModes: ['teamwork'],
          liveTeamBoard: false,
          meetingCaptureEnabled: true,
          meetingCaptureMaxMinutes: 1,
          wechatChannelsLimit: 1,
          peerAgentContactsLimit: 1,
        }),
        PLAN_ENTITLEMENTS_OVERRIDES_JSON: JSON.stringify({
          usr_meeting_disabled: { meetingCaptureEnabled: false },
          usr_live_board_ok: { liveTeamBoard: true, maxActiveProjects: 5 },
          usr_mesh_race: { maxActiveProjects: 5, peerAgentContactsLimit: 1 },
          usr_mtg_cap: { maxActiveProjects: 5, meetingCaptureEnabled: true, meetingCaptureMaxMinutes: 1 },
          usr_wx_limit: { maxActiveProjects: 5, wechatChannelsLimit: 1 },
          usr_proj_race: { maxActiveProjects: 1 },
        }),
      },
    })
    attachRuntimeEntitlementsConfig(testContainer, entitlementsConfig)
    store = new ContainerStore({
      pool,
      storage,
      container: testContainer,
      operatorSubjects: ['ops_admin'],
      entitlementsConfig,
    })
    await store.syncContainerConfig()
  }, 30_000)

  afterAll(async () => {
    if (closeDb) await closeDb()
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true })
  })

  it('[P0 #1] seals wechatChannelsLimit rebind bypass, confirmation-time race, POST /external-endpoints race & binded_redirect fingerprint bind', async () => {
    let qrSeq = 0
    const statusByQrcode = new Map<string, Record<string, unknown>>()
    const ilinkServer = await startFakeServer((req, res, body) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (u.pathname.includes('get_bot_qrcode')) {
        qrSeq += 1
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ qrcode: `qr_${qrSeq}`, qrcode_img_content: `https://wx.test/q/${qrSeq}` }))
        return
      }
      if (u.pathname.includes('get_qrcode_status')) {
        const qr = u.searchParams.get('qrcode') ?? ''
        const reply = statusByQrcode.get(qr) ?? { status: 'wait' }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(reply))
        return
      }
      void body
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ret: 0 }))
    })

    const recordedFps: Array<{ ownerSubject: string; ilinkBotFingerprint: string | null | undefined }> = []
    const origRecordFp = store.recordWechatFingerprintBind.bind(store)
    ;(store as unknown as { recordWechatFingerprintBind: typeof origRecordFp }).recordWechatFingerprintBind =
      async (arg) => {
        recordedFps.push(arg)
        return origRecordFp(arg)
      }

    const domain = createExternalIngestDomain({
      pool,
      store,
      storage,
      config: { masterKey: 'b'.repeat(64), batchPollIntervalMs: 0 },
      claimScanIntervalMs: 0,
      wechatIlink: {
        protocol: { baseUrl: ilinkServer.origin, allowedOriginsForTest: new Set([ilinkServer.origin]) },
        cdnBaseUrl: ilinkServer.origin,
      },
    })
    const auth = new AuthService({
      authMode: 'dev_header',
      bridgeToken: 'bridge-secret-batch-red-999',
      sessionSecret: 'session-secret-batch-red-123456',
      cookieSecure: false,
    })
    const server = createContainerRuntimeServer({
      config: makeTestConfig(),
      store,
      auth,
      externalIngest: domain,
    })
    const base = await server.start()
    const headers = { 'X-Subject': 'usr_wx_limit', 'Content-Type': 'application/json' }

    try {
      // 1. Two QR sessions started while count=0 -> first confirms, second MUST fail 403 inside tx!
      const startA = await fetch(`${base}/api/container/v1/external-endpoints/wechat/qr-start`, {
        method: 'POST',
        headers,
        body: '{}',
      })
      const startB = await fetch(`${base}/api/container/v1/external-endpoints/wechat/qr-start`, {
        method: 'POST',
        headers,
        body: '{}',
      })
      expect(startA.status).toBe(201)
      expect(startB.status).toBe(201)
      const sessA = (await startA.json()) as { sessionId: string }
      const sessB = (await startB.json()) as { sessionId: string }

      statusByQrcode.set('qr_1', {
        status: 'confirmed',
        bot_token: 'tok_wx_1',
        ilink_bot_id: 'BotOne@im.bot',
        ilink_user_id: 'UserOne@im.wechat',
        baseurl: ilinkServer.origin,
      })
      statusByQrcode.set('qr_2', {
        status: 'confirmed',
        bot_token: 'tok_wx_2',
        ilink_bot_id: 'BotTwo@im.bot',
        ilink_user_id: 'UserTwo@im.wechat',
        baseurl: ilinkServer.origin,
      })

      const pollA = await fetch(
        `${base}/api/container/v1/external-endpoints/wechat/qr-status/${sessA.sessionId}`,
        { headers },
      )
      expect(pollA.status).toBe(200)
      const ep1 = ((await pollA.json()) as { endpoint: { id: string } }).endpoint

      const pollB = await fetch(
        `${base}/api/container/v1/external-endpoints/wechat/qr-status/${sessB.sessionId}`,
        { headers },
      )
      expect(pollB.status).toBe(403)
      expect(((await pollB.json()) as { code: string }).code).toBe('entitlement_required')

      // 2. `{ rebind: true }` bypass is GONE -> 403!
      const fakeRebindBool = await fetch(`${base}/api/container/v1/external-endpoints/wechat/qr-start`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ rebind: true }),
      })
      expect(fakeRebindBool.status).toBe(403)

      // 3. Invalid rebindEndpointId -> 404; non-wechat endpoint -> 400
      const fakeIdRes = await fetch(`${base}/api/container/v1/external-endpoints/wechat/qr-start`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ rebindEndpointId: 'eep_does_not_exist' }),
      })
      expect(fakeIdRes.status).toBe(404)

      const urlEp = await domain.createEndpoint('usr_wx_limit', { kind: 'url_ingest', displayName: 'URL' })
      const wrongKindRes = await fetch(`${base}/api/container/v1/external-endpoints/wechat/qr-start`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ rebindEndpointId: urlEp.id }),
      })
      expect(wrongKindRes.status).toBe(400)

      // 4. Valid owned rebindEndpointId updates IN-PLACE even for a different WeChat account!
      const validRebindStart = await fetch(`${base}/api/container/v1/external-endpoints/wechat/qr-start`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ rebindEndpointId: ep1.id }),
      })
      expect(validRebindStart.status).toBe(201)
      const sessRebind = (await validRebindStart.json()) as { sessionId: string }
      statusByQrcode.set('qr_3', {
        status: 'confirmed',
        bot_token: 'tok_wx_rebound',
        ilink_bot_id: 'BotThree@im.bot',
        ilink_user_id: 'UserThree@im.wechat',
        baseurl: ilinkServer.origin,
      })
      const pollRebind = await fetch(
        `${base}/api/container/v1/external-endpoints/wechat/qr-status/${sessRebind.sessionId}`,
        { headers },
      )
      expect(pollRebind.status).toBe(200)
      expect(((await pollRebind.json()) as { endpoint: { id: string } }).endpoint.id).toBe(ep1.id)
      const allWx = (await domain.listEndpoints('usr_wx_limit')).filter((e) => e.kind === 'wechat_ilink')
      expect(allWx).toHaveLength(1)

      // 5. `binded_redirect` WITHOUT `bot_token` still invokes recordWechatFingerprintBind with normalized bot+user fps!
      recordedFps.length = 0
      const startRedirect = await fetch(`${base}/api/container/v1/external-endpoints/wechat/qr-start`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ rebindEndpointId: ep1.id }),
      })
      const sessRedir = (await startRedirect.json()) as { sessionId: string }
      statusByQrcode.set('qr_4', {
        status: 'binded_redirect',
        ilink_bot_id: 'MixedCaseBot@im.bot',
        ilink_user_id: 'MixedCaseUser@im.wechat',
      })
      const pollRedir = await fetch(
        `${base}/api/container/v1/external-endpoints/wechat/qr-status/${sessRedir.sessionId}`,
        { headers },
      )
      expect(pollRedir.status).toBe(200)
      expect(recordedFps.length).toBeGreaterThanOrEqual(2)

      // 6. Direct createEndpoint (POST /external-endpoints kind=wechat_ilink) blocked inside locked tx!
      await expect(
        domain.createEndpoint('usr_wx_limit', { kind: 'wechat_ilink', displayName: 'Extra WX' }),
      ).rejects.toMatchObject({ status: 403, code: 'entitlement_required' })
    } finally {
      ;(store as unknown as { recordWechatFingerprintBind: typeof origRecordFp }).recordWechatFingerprintBind = origRecordFp
      await server.stop({ maxDrainMs: 0 })
      await domain.stop()
      await closeHttpServer(ilinkServer.server)
    }
  })

  it('[P0 #2] seals meetingCaptureMaxMinutes & meetingCaptureEnabled across chunks, import-complete, retry & worker SUM/ASR gate', async () => {
    const auth = new AuthService({
      authMode: 'dev_header',
      bridgeToken: 'bridge-secret-batch-red-999',
      sessionSecret: 'session-secret-batch-red-123456',
      cookieSecure: false,
    })
    const cfg = makeTestConfig()
    const server = createContainerRuntimeServer({ config: cfg, store, auth })
    const base = await server.start()

    try {
      const { project } = await store.createProject('usr_mtg_cap', { title: 'Meeting Cap Project' })
      const hdrs = { 'X-Subject': 'usr_mtg_cap', 'Content-Type': 'application/json' }

      // (A) WAV chunk omitting X-Chunk-Duration-Ms (forged 0) blocked by magic.wavInfo.durationMs (90s > 60s cap)!
      const createRes = await fetch(`${base}/api/container/v1/projects/${project.id}/meetings`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ sourceKind: 'live_recording', title: 'Cap Test 1' }),
      })
      expect(createRes.status).toBe(201)
      const s1 = ((await createRes.json()) as { session: { id: string } }).session

      const wav90 = makePcmWavBytes(90)
      const chunkForged = await fetch(
        `${base}/api/container/v1/projects/${project.id}/meetings/${s1.id}/chunks/0`,
        {
          method: 'PUT',
          headers: {
            'X-Subject': 'usr_mtg_cap',
            'Content-Type': 'audio/wav',
            'X-Idempotency-Key': 'forged-wav-90s',
          },
          body: wav90 as BodyInit,
        },
      )
      expect(chunkForged.status).toBe(403)
      const chunkForgedBody = (await chunkForged.json()) as { code: string; asrPausedReason: string }
      expect(chunkForgedBody.code).toBe('entitlement_required')
      expect(chunkForgedBody.asrPausedReason).toBe('entitlement_duration_cap')

      // (B) Compressed chunks (forged duration 0): worker computes cumulative SUM (NOT GREATEST!)
      // and pauses BEFORE MOSS ASR once cumulative >= 60s; POST /retry CANNOT clear cap!
      const create2 = await fetch(`${base}/api/container/v1/projects/${project.id}/meetings`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ sourceKind: 'file_import', title: 'Compressed Sum Test' }),
      })
      expect(create2.status).toBe(201)
      const s2 = ((await create2.json()) as { session: { id: string } }).session

      const mp3 = makeMinimalMp3Bytes()
      for (let seq = 0; seq < 3; seq += 1) {
        const up = await fetch(
          `${base}/api/container/v1/projects/${project.id}/meetings/${s2.id}/chunks/${seq}`,
          {
            method: 'PUT',
            headers: {
              'X-Subject': 'usr_mtg_cap',
              'Content-Type': 'audio/mpeg',
              'X-Idempotency-Key': `mp3-chunk-${seq}`,
            },
            body: mp3 as BodyInit,
          },
        )
        expect(up.status).toBe(201)
      }

      let mossCalls = 0
      const mockAsrFetch: typeof fetch = async () => {
        mossCalls += 1
        return new Response(
          JSON.stringify({
            text: `第${mossCalls}段内容`,
            duration: 35,
            segments: [{ id: `seg_${mossCalls}`, start: 0, end: 35, speaker: 'S01', text: `第${mossCalls}段内容` }],
            usage: { input_audio_seconds: 35, prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      const worker = startMeetingWorker({
        pool,
        storage,
        store,
        config: cfg,
        pollIntervalMs: 0,
        autoNudge: false,
        concurrency: 1,
        fetchImpl: mockAsrFetch,
      })
      try {
        await worker.runOnce() // chunk 0 -> 35s
        await worker.runOnce() // chunk 1 -> cumulative SUM = 70s >= 60s
        await worker.runOnce() // chunk 2 -> PAUSED BEFORE MOSS ASR!
      } finally {
        await worker.stop()
      }

      expect(mossCalls).toBe(2)
      const afterWorker = await store.meetings.getSessionDetail(project.id, s2.id, 'usr_mtg_cap')
      expect(afterWorker.actualAudioSeconds).toBeGreaterThanOrEqual(70)
      expect(afterWorker.asrPausedReason).toBe('entitlement_duration_cap')

      // POST /retry MUST refuse clearing entitlement_duration_cap while usage >= cap!
      const retryBlocked = await fetch(
        `${base}/api/container/v1/projects/${project.id}/meetings/${s2.id}/retry`,
        { method: 'POST', headers: hdrs, body: '{}' },
      )
      expect(retryBlocked.status).toBe(403)
      const afterRetry = await store.meetings.getSessionDetail(project.id, s2.id, 'usr_mtg_cap')
      expect(afterRetry.asrPausedReason).toBe('entitlement_duration_cap')

      // (C) POST /import-complete enforces meetingCaptureMaxMinutes (authoritative WAV) AND meetingCaptureEnabled!
      const create3 = await fetch(`${base}/api/container/v1/projects/${project.id}/meetings`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ sourceKind: 'file_import', title: 'Import Complete Cap Test' }),
      })
      const s3 = ((await create3.json()) as { session: { id: string } }).session
      const importKey = `tenants/usr_mtg_cap/projects/${project.id}/meetings/${s3.id}/0-imp_test.wav`
      await storage.provider.putFile({
        key: importKey,
        data: wav90,
        contentType: 'audio/wav',
      })
      const tok = signMeetingImportToken(
        {
          v: 1,
          projectId: project.id,
          subject: 'usr_mtg_cap',
          sessionId: s3.id,
          key: importKey,
          filename: 'long.wav',
          mimeType: 'audio/wav',
          ext: '.wav',
          expectedBytes: wav90.byteLength,
          exp: Math.floor(Date.now() / 1000) + 600,
        },
        cfg.sessionSecret,
      )
      const completeBlocked = await fetch(
        `${base}/api/container/v1/projects/${project.id}/meetings/${s3.id}/import-complete`,
        {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({ uploadToken: tok }),
        },
      )
      expect(completeBlocked.status).toBe(403)
      expect(await storage.headStoredFile(importKey)).toBeNull()

      // Disabled user blocked on POST /import-complete and POST /retry
      const { project: pDis } = await store.createProject('usr_meeting_disabled', { title: 'Disabled' })
      const disComplete = await fetch(
        `${base}/api/container/v1/projects/${pDis.id}/meetings/mtg_any/import-complete`,
        {
          method: 'POST',
          headers: { 'X-Subject': 'usr_meeting_disabled', 'Content-Type': 'application/json' },
          body: '{}',
        },
      )
      expect(disComplete.status).toBe(403)
      const disRetry = await fetch(
        `${base}/api/container/v1/projects/${pDis.id}/meetings/mtg_any/retry`,
        {
          method: 'POST',
          headers: { 'X-Subject': 'usr_meeting_disabled', 'Content-Type': 'application/json' },
          body: '{}',
        },
      )
      expect(disRetry.status).toBe(403)
    } finally {
      await server.stop({ maxDrainMs: 0 })
    }
  })

  it('[P1 #4, #5, #6] filters liveTeamBoard on HTTP polling/hydration, serializes maxActiveProjects across Personal/Org & peerAgentContactsLimit races', async () => {
    const auth = new AuthService({
      authMode: 'dev_header',
      bridgeToken: 'bridge-secret-batch-red-999',
      sessionSecret: 'session-secret-batch-red-123456',
      cookieSecure: false,
    })
    const server = createContainerRuntimeServer({ config: makeTestConfig(), store, auth })
    const base = await server.start()

    try {
      // --- P1 #4: liveTeamBoard=false HTTP polling & hydration leak ---
      const { project: pBoard } = await store.createProject('usr_board_locked', { title: 'Locked Board' })
      const e1 = await store.postAgentEvent(pBoard.id, 'watch_1', {
        payload: { kind: 'text', body: 'Public visible text', format: 'plain', attachments: [] },
      })
      const e2 = await store.postAgentEvent(pBoard.id, 'watch_1', {
        payload: {
          kind: 'team_activity',
          agentRole: 'swarm_board',
          taskType: 'swarm_board_post',
          status: 'working',
          summary: 'Secret Swarm Board Post',
        },
      })
      const e3 = await store.postAgentEvent(pBoard.id, 'watch_1', {
        payload: {
          kind: 'team_activity',
          agentRole: 'swarm_board',
          taskType: 'swarm_snapshot',
          status: 'done',
          summary: '{"postCount":3}',
        },
      })

      const custDetail = (await (
        await fetch(`${base}/api/container/v1/projects/${pBoard.id}`, {
          headers: { 'X-Subject': 'usr_board_locked' },
        })
      ).json()) as { events: Array<{ seq: number }>; lastEventSeq: number }
      expect(custDetail.events.map((e) => e.seq)).toEqual([e1.event.seq])
      expect(custDetail.lastEventSeq).toBe(e3.event.seq)

      const custPoll = (await (
        await fetch(`${base}/api/container/v1/projects/${pBoard.id}/events?afterSeq=0`, {
          headers: { 'X-Subject': 'usr_board_locked' },
        })
      ).json()) as { events: Array<{ seq: number }>; lastSeq: number }
      expect(custPoll.events.map((e) => e.seq)).toEqual([e1.event.seq])
      expect(custPoll.lastSeq).toBe(e3.event.seq)

      // Explicit operator sees ALL 3 events including swarm_board_post & swarm_snapshot!
      const opsPoll = (await (
        await fetch(`${base}/api/container/v1/projects/${pBoard.id}/events?afterSeq=0`, {
          headers: { 'X-Subject': 'ops_admin' },
        })
      ).json()) as { events: Array<{ seq: number }> }
      expect(opsPoll.events.map((e) => e.seq)).toEqual([e1.event.seq, e2.event.seq, e3.event.seq])

      // --- P1 #5: maxActiveProjects cross-context (Personal vs Org) concurrent serialization ---
      const { project: pRace1 } = await store.createProject('usr_proj_race', { title: 'Archived First' })
      await store.archiveProject(pRace1.id, 'usr_proj_race')
      await store.createOrganization('usr_proj_race', null, { name: 'Race Org', switchContext: true })

      const [rCreate, rUnarchive] = await Promise.allSettled([
        store.createProject('usr_proj_race', { title: 'Org Concurrent Create' }),
        store.unarchiveProject(pRace1.id, 'usr_proj_race'),
      ])
      expect([rCreate, rUnarchive].filter((r) => r.status === 'fulfilled')).toHaveLength(1)
      expect([rCreate, rUnarchive].filter((r) => r.status === 'rejected')).toHaveLength(1)
      const activeAfter = (await store.listProjectsBySubject('usr_proj_race')).filter((p) => !p.archivedAt)
      expect(activeAfter).toHaveLength(1)

      // --- P1 #6: peerAgentContactsLimit transactional advisory-lock race ---
      const { project: mp1 } = await store.createProject('usr_mesh_race', { title: 'Mesh 1' })
      const { project: mp2 } = await store.createProject('usr_mesh_race', { title: 'Mesh 2' })
      const { project: mp3 } = await store.createProject('usr_mesh_race', { title: 'Mesh 3' })
      const meshHeaders = { 'X-Subject': 'usr_mesh_race', 'Content-Type': 'application/json' }
      const [mRes1, mRes2] = await Promise.all([
        fetch(`${base}/api/container/v1/mesh/links`, {
          method: 'POST',
          headers: meshHeaders,
          body: JSON.stringify({ sourceProjectId: mp1.id, targetProjectId: mp2.id }),
        }),
        fetch(`${base}/api/container/v1/mesh/links`, {
          method: 'POST',
          headers: meshHeaders,
          body: JSON.stringify({ sourceProjectId: mp1.id, targetProjectId: mp3.id }),
        }),
      ])
      expect([mRes1.status, mRes2.status].sort()).toEqual([201, 403])
    } finally {
      await server.stop({ maxDrainMs: 0 })
    }
  })
})
