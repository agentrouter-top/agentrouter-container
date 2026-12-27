// Comprehensive PGlite + HTTP test suite for V5.1 Agent QQ `PR-Q2` Outbound MP3 TTS Voice Reply:
// - LOCKED FOUNDER DECISION: WeChat ALWAYS delivers `.mp3` as native `FILE` bubble (`media_type: 3`,
//   `type: 4`, `deliveryMode: 'voice_mp3_file'`), NEVER `type: 3` `voice_item`! Automatic `/share/:token`
//   fallback if WeChat CDN upload fails!
// - Web persists verified `.mp3` and attaches `EventAttachment(kind: 'audio', mimeType: 'audio/mpeg', durationMs, url)`
// - Owner-scoped `audioFileId` validation (`<= 5 MiB`, MP3 magic OK; HTML/SVG/PE/ELF/dotfiles/IDOR blocked)
// - Peer Agent skips TTS completely (0 cost, plain text delivered directly)
// - PR #94 `reserve_only` guard & unconfigured TTS graceful skip (`deliveryMode: 'skipped'`, text succeeds)
// - Unified `tts_seconds` tariff metering (`project_usage_reports.objective_meters`)
// - OpenAI-compatible TTS strict HTTPS SSRF validation, MP3 magic-byte verification & rate caps (`15/hr`, `300s/day`)
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import {
  formatWebHumanUri,
  formatWechatHumanUri,
  type EventAttachment,
} from '@agentrouter-top/container-protocol'
import { startContainerRuntime, type RunningContainerRuntime } from '../../index.ts'
import { createExternalIngestDomain } from '../external-ingest/index.ts'
import { createMeshPeerLink } from '../signals/mesh-acl.ts'
import { sendImMessage } from './im-send-service.ts'
import {
  OpenAiCompatibleTtsSynthesizer,
  TtsUsageLimiter,
  validateTtsEndpointUrl,
  verifyMp3AudioBytes,
  type TtsSynthesizer,
} from './tts-voice-service.ts'

const BRIDGE_TOKEN = 'ar_brg_tts_test_token_123456'

/** Minimal valid MP3 with ID3v2 header + MPEG1 Layer3 128kbps frame sync (~32KB -> ~2s). */
function makeValidMp3Bytes(audioPayloadBytes = 32_000): Buffer {
  // ID3v2.3 header (10 bytes, size = 0)
  const id3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])
  // MPEG1 Layer3 128kbps 44.1kHz frame sync header: 0xFF 0xFB 0x90 0x00
  const payload = Buffer.alloc(audioPayloadBytes, 0x00)
  payload[0] = 0xff
  payload[1] = 0xfb
  payload[2] = 0x90
  payload[3] = 0x00
  return Buffer.concat([id3, payload])
}

/** Minimal valid raw MPEG frame sync MP3 (without ID3 tag). */
function makeRawSyncMp3Bytes(len = 16_000): Buffer {
  const buf = Buffer.alloc(len, 0x00)
  buf[0] = 0xff
  buf[1] = 0xfb
  buf[2] = 0x90
  buf[3] = 0x00
  return buf
}

async function createPgliteRuntime() {
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const portMatch = socketServer.getServerConn().match(/:(\d+)$/)
  if (!portMatch) throw new Error('Failed to parse PGLite port')
  const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-im-tts-'))
  const runtime = await startContainerRuntime({
    DATABASE_URL: `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`,
    STORAGE_DIR: storageDir,
    CONTAINER_RECIPE: 'bid-delivery-v1',
    AUTH_MODE: 'dev_header',
    AI_ACCESS_GATE_MODE: 'open',
    DELIVERY_RELEASE_MODE: 'auto',
    BRIDGE_TOKEN,
    OPERATOR_TOKEN: 'ar_op_tts_test_token_654321',
    SESSION_SECRET: 'im-tts-session-secret-0123456789abcdef',
    PUBLIC_BASE_URL: 'https://bid.example.com',
    PORT: '0',
    HOST: '127.0.0.1',
    AGENT_PULSE_WORKER_POLL_MS: '0',
  })
  return {
    runtime,
    close: async () => {
      await runtime.close({ preStopDelayMs: 0, maxDrainMs: 1000 })
      await socketServer.stop()
      await pglite.close()
      await rm(storageDir, { recursive: true, force: true })
      if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
      else process.env.PG_POOL_MAX = prevPoolMax
    },
  }
}

async function startMockWechatServer(opts: { failCdn?: boolean } = {}) {
  const sentMessages: Array<Record<string, unknown>> = []
  const getUploadUrlCalls: Array<Record<string, unknown>> = []
  let cdnUploads = 0

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.from(c))
      const rawBuf = Buffer.concat(chunks)
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')

      if (url.pathname === '/ilink/bot/getuploadurl') {
        const body = JSON.parse(rawBuf.toString('utf8')) as Record<string, unknown>
        getUploadUrlCalls.push(body)
        const addr = server.address() as AddressInfo
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            ret: 0,
            upload_full_url: `http://127.0.0.1:${addr.port}/c2c/upload?filekey=${encodeURIComponent(String(body.filekey ?? 'fk'))}`,
          }),
        )
        return
      }

      if (url.pathname === '/c2c/upload') {
        cdnUploads += 1
        if (opts.failCdn) {
          res.writeHead(502, { 'Content-Type': 'text/plain' })
          res.end('cdn error')
          return
        }
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'x-encrypted-param': `enc_voice_${cdnUploads}`,
        })
        res.end('ok')
        return
      }

      if (url.pathname === '/ilink/bot/sendmessage') {
        const body = JSON.parse(rawBuf.toString('utf8')) as Record<string, unknown>
        sentMessages.push(body)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ret: 0, errcode: 0 }))
        return
      }

      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ret: -1 }))
    })()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as AddressInfo
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    sentMessages,
    getUploadUrlCalls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

function makeStubSynthesizer(mp3Bytes: Buffer, durationMs = 3_400): TtsSynthesizer & { calls: number } {
  const synth = {
    providerName: 'stub_tts',
    calls: 0,
    isConfigured: () => true,
    synthesize: async () => {
      synth.calls += 1
      return {
        audioBytes: new Uint8Array(mp3Bytes),
        mimeType: 'audio/mpeg' as const,
        durationMs,
        model: 'tts-1',
        voice: 'alloy',
      }
    },
  }
  return synth
}

async function seedWechatEndpoint(
  rt: RunningContainerRuntime,
  origin: string,
  ownerSubject: string,
  ilinkUserId: string,
  now: Date,
) {
  const domain = createExternalIngestDomain({
    pool: rt.store.pool,
    store: rt.store,
    storage: rt.store.storage,
    config: { masterKey: 'tts-test-master-key-0123456789abcdef', batchPollIntervalMs: 0, isProduction: false },
    wechatIlink: {
      protocol: {
        baseUrl: origin,
        allowedOriginsForTest: new Set([origin]),
      },
      cdnBaseUrl: origin,
      cdnUploadOptions: {
        allowedOriginsForTest: new Set([origin]),
        maxRetries: 1,
        retryDelayMs: 0,
      },
    },
    now: () => now,
  })
  const ep = await domain.createEndpoint(
    ownerSubject,
    { kind: 'wechat_ilink', displayName: 'WeChat TTS Test' },
    {
      bot_token: 'bot_tok_tts_12345',
      ilink_bot_id: 'bot_id_tts_1',
      ilink_user_id: ilinkUserId,
      baseurl: origin,
      cdn_baseurl: origin,
      context_token: 'ctx_tok_fresh_tts',
      context_token_updated_at: now.toISOString(),
    },
  )
  return { domain, endpointId: ep.id }
}

describe('V5.1 Agent QQ PR-Q2 — Outbound MP3 TTS Voice Reply (WeChat FILE Bubble, Web Audio, Peer Skip, Metering & Guards)', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('delivers WeChat voiceReply STRICTLY as native .mp3 FILE bubble (media_type: 3, type: 4, NEVER type: 3 voice_item), meters tts_seconds, and falls back to /share/:token on CDN error', async () => {
    const env = await createPgliteRuntime()
    cleanups.push(env.close)
    const { runtime } = env
    const { project } = await runtime.store.createProject('alice', { title: 'WeChat Voice Bid', workflowMode: 'direct' })
    const now = new Date('2026-12-28T02:00:00.000Z')
    const wxUser = 'o9cq80tts@im.wechat'

    // 1. Happy path: WeChat native `.mp3` FILE bubble (`media_type: 3`, `type: 4`)
    const mockWx = await startMockWechatServer()
    cleanups.push(mockWx.close)
    const { domain, endpointId } = await seedWechatEndpoint(runtime, mockWx.origin, 'alice', wxUser, now)
    const synth = makeStubSynthesizer(makeValidMp3Bytes(48_000), 3_400)

    const res = await sendImMessage(
      {
        pool: runtime.store.pool,
        store: runtime.store,
        storage: runtime.store.storage,
        externalIngest: domain,
        ttsSynthesizer: synth,
        now: () => now,
      },
      {
        projectId: project.id,
        rawBody: {
          projectId: project.id,
          toUri: formatWechatHumanUri(wxUser),
          endpointId,
          text: '文字说明',
          voiceReply: { text: '你好，二期报价表已经帮你核对完毕，可以直接发给客户。' },
        },
        caller: { kind: 'bridge', scopedProjectId: project.id, actorId: 'agent-tts' },
        publicBaseUrl: 'https://bid.example.com',
      },
    )

    expect(res.ok).toBe(true)
    expect(synth.calls).toBe(1)
    expect(res.voiceDelivery?.deliveryMode).toBe('voice_mp3_file')
    expect(res.voiceDelivery?.ttsSeconds).toBe(4) // Math.ceil(3400 / 1000)
    expect(res.attachments.some((a) => a.kind === 'voice' && a.deliveryMode === 'voice_mp3_file')).toBe(true)

    // LOCKED FOUNDER DECISION ASSERTION: media_type MUST be 3 (FILE), NEVER 4 (VOICE);
    // item type MUST be 4 (FILE / file_item), NEVER 3 (VOICE / voice_item)!
    expect(mockWx.getUploadUrlCalls).toHaveLength(1)
    expect(mockWx.getUploadUrlCalls[0]!.media_type).toBe(3)
    const allItems = mockWx.sentMessages.flatMap(
      (m) => ((m.msg as { item_list?: Array<Record<string, unknown>> })?.item_list ?? []),
    )
    expect(allItems.some((it) => it.type === 3 || 'voice_item' in it)).toBe(false)
    const fileItem = allItems.find((it) => it.type === 4)
    expect(fileItem).toBeDefined()
    expect((fileItem!.file_item as { file_name: string }).file_name).toBe('语音回复.mp3')

    // Unified `tts_seconds` tariff metering recorded in `project_usage_reports`
    const repRes = await runtime.store.pool.query(
      `SELECT lane, objective_meters, metadata FROM project_usage_reports WHERE project_id = $1 AND lane = 'im_tts'`,
      [project.id],
    )
    expect(repRes.rows).toHaveLength(1)
    const meters = repRes.rows[0]!.objective_meters as Array<{ meterKey: string; quantity: number }>
    expect(meters).toEqual(
      expect.arrayContaining([expect.objectContaining({ meterKey: 'tts_seconds', quantity: 4 })]),
    )

    // 2. CDN Failure -> Automatic PR #98 `/share/:token` fallback!
    const failingWx = await startMockWechatServer({ failCdn: true })
    cleanups.push(failingWx.close)
    const { domain: failDomain, endpointId: failEpId } = await seedWechatEndpoint(
      runtime,
      failingWx.origin,
      'alice',
      'o9cq80cdnfail@im.wechat',
      now,
    )
    const fbRes = await sendImMessage(
      {
        pool: runtime.store.pool,
        store: runtime.store,
        storage: runtime.store.storage,
        externalIngest: failDomain,
        ttsSynthesizer: synth,
        now: () => now,
      },
      {
        projectId: project.id,
        rawBody: {
          projectId: project.id,
          toUri: formatWechatHumanUri('o9cq80cdnfail@im.wechat'),
          endpointId: failEpId,
          voiceReply: { text: 'CDN 故障回退测试语音' },
          fallbackToShareLink: true,
        },
        caller: { kind: 'bridge', scopedProjectId: project.id, actorId: 'agent-tts' },
        publicBaseUrl: 'https://bid.example.com',
      },
    )
    expect(fbRes.voiceDelivery?.deliveryMode).toBe('share_link_fallback')
    expect(fbRes.voiceDelivery?.shareUrl).toMatch(/^https:\/\/bid\.example\.com\/share\//)
    expect(fbRes.sharedLinks).toHaveLength(1)
  }, 30_000)

  it('attaches Web inline audio EventAttachment (kind: audio, mimeType: audio/mpeg, url), validates audioFileId security, skips Peer Agent (0 cost), and honors reserve_only & unconfigured skips', async () => {
    const env = await createPgliteRuntime()
    cleanups.push(env.close)
    const { runtime } = env
    const { project } = await runtime.store.createProject('alice', { title: 'Web Audio Project', workflowMode: 'direct' })
    const { project: sibling } = await runtime.store.createProject('alice', { title: 'Sibling Peer', workflowMode: 'direct' })
    const { project: bobProject } = await runtime.store.createProject('bob', { title: 'Bob Project', workflowMode: 'direct' })
    await createMeshPeerLink(runtime.store.pool, 'alice', {
      sourceProjectId: project.id,
      targetProjectId: sibling.id,
    })

    const synth = makeStubSynthesizer(makeValidMp3Bytes(32_000), 2_200)

    // 1. Web inline audio EventAttachment
    const webRes = await sendImMessage(
      {
        pool: runtime.store.pool,
        store: runtime.store,
        storage: runtime.store.storage,
        ttsSynthesizer: synth,
      },
      {
        projectId: project.id,
        rawBody: {
          projectId: project.id,
          toUri: formatWebHumanUri('alice'),
          text: '请点击收听摘要',
          voiceReply: { text: '这是给网页端的语音摘要回复。' },
        },
        caller: { kind: 'bridge', scopedProjectId: project.id },
      },
    )
    expect(webRes.voiceDelivery?.deliveryMode).toBe('web_attachment')
    expect(webRes.voiceDelivery?.fileId).toMatch(/^fil_/)
    expect(synth.calls).toBe(1)

    const evRes = await runtime.store.pool.query(
      `SELECT payload FROM project_events WHERE id = $1`,
      [webRes.messageId],
    )
    const attachments = (evRes.rows[0]!.payload as { attachments: EventAttachment[] }).attachments
    expect(attachments).toHaveLength(1)
    expect(attachments[0]!.kind).toBe('audio')
    expect(attachments[0]!.mimeType).toBe('audio/mpeg')
    expect(attachments[0]!.durationMs).toBe(2_200)
    expect(attachments[0]!.url).toMatch(/^\/api\//)
    expect(attachments[0]!.url).toContain(`/api/container/v1/projects/${project.id}/files/${webRes.voiceDelivery!.fileId}/download`)

    // Verify customer can actually play/stream the persisted `.mp3` via the attachment URL
    // with full browser `<audio>` headers (Content-Type, nosniff, Accept-Ranges, Content-Length, inline) + HTTP 206 Range!
    const dlRes = await fetch(`${runtime.baseUrl}${attachments[0]!.url}`, {
      headers: { 'x-subject': 'alice' },
    })
    expect(dlRes.status).toBe(200)
    expect(dlRes.headers.get('content-type')).toBe('audio/mpeg')
    expect(dlRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(dlRes.headers.get('accept-ranges')).toBe('bytes')
    const expectedBytes = attachments[0]!.bytes
    expect(expectedBytes).toBeGreaterThan(32_000)
    expect(Number(dlRes.headers.get('content-length'))).toBe(expectedBytes)
    expect(dlRes.headers.get('content-disposition')).toContain('inline')

    const rangeRes = await fetch(`${runtime.baseUrl}${attachments[0]!.url}`, {
      headers: { 'x-subject': 'alice', range: 'bytes=0-99' },
    })
    expect(rangeRes.status).toBe(206)
    expect(rangeRes.headers.get('content-type')).toBe('audio/mpeg')
    expect(rangeRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(rangeRes.headers.get('accept-ranges')).toBe('bytes')
    expect(rangeRes.headers.get('content-range')).toBe(`bytes 0-99/${expectedBytes}`)
    expect((await rangeRes.arrayBuffer()).byteLength).toBe(100)

    // Cross-tenant isolation: Bob cannot fetch Alice's inline voice attachment
    const bobDlRes = await fetch(`${runtime.baseUrl}${attachments[0]!.url}`, {
      headers: { 'x-subject': 'bob' },
    })
    expect([403, 404]).toContain(bobDlRes.status)

    // 2. Owner-scoped `audioFileId` validation: valid MP3 works (0 synth calls), SVG/PE/dotfile/IDOR blocked!
    const validAudio = await runtime.store.uploadFile({
      projectId: project.id,
      expectedSubject: 'alice',
      area: 'deliverables',
      relativePath: 'clips/ok.mp3',
      filename: 'ok.mp3',
      mimeType: 'audio/mpeg',
      uploadedBy: 'agent',
      data: makeRawSyncMp3Bytes(16_000),
    })
    const fakeSvgAudio = await runtime.store.uploadFile({
      projectId: project.id,
      expectedSubject: 'alice',
      area: 'deliverables',
      relativePath: 'clips/evil.mp3',
      filename: 'evil.mp3',
      mimeType: 'audio/mpeg',
      uploadedBy: 'agent',
      data: Buffer.from('<svg onload=alert(1)></svg>', 'utf8'),
    })
    const bobAudio = await runtime.store.uploadFile({
      projectId: bobProject.id,
      expectedSubject: 'bob',
      area: 'deliverables',
      relativePath: 'clips/bob.mp3',
      filename: 'bob.mp3',
      mimeType: 'audio/mpeg',
      uploadedBy: 'agent',
      data: makeValidMp3Bytes(16_000),
    })

    const audioIdRes = await sendImMessage(
      { pool: runtime.store.pool, store: runtime.store, storage: runtime.store.storage, ttsSynthesizer: synth },
      {
        projectId: project.id,
        rawBody: {
          projectId: project.id,
          toUri: formatWebHumanUri('alice'),
          voiceReply: { audioFileId: validAudio.id },
        },
        caller: { kind: 'bridge', scopedProjectId: project.id },
      },
    )
    expect(audioIdRes.voiceDelivery?.deliveryMode).toBe('web_attachment')
    expect(synth.calls).toBe(1) // unchanged!

    await expect(
      sendImMessage(
        { pool: runtime.store.pool, store: runtime.store, storage: runtime.store.storage, ttsSynthesizer: synth },
        {
          projectId: project.id,
          rawBody: { projectId: project.id, toUri: formatWebHumanUri('alice'), voiceReply: { audioFileId: fakeSvgAudio.id } },
          caller: { kind: 'bridge', scopedProjectId: project.id },
        },
      ),
    ).rejects.toMatchObject({ status: 415, code: 'invalid_audio_magic' })

    await expect(
      sendImMessage(
        { pool: runtime.store.pool, store: runtime.store, storage: runtime.store.storage, ttsSynthesizer: synth },
        {
          projectId: project.id,
          rawBody: { projectId: project.id, toUri: formatWebHumanUri('alice'), voiceReply: { audioFileId: bobAudio.id } },
          caller: { kind: 'bridge', scopedProjectId: project.id },
        },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'forbidden' })

    // 3. Peer Agent skips TTS completely (0 calls, 0 cost) and delivers plain text directly!
    const peerRes = await sendImMessage(
      { pool: runtime.store.pool, store: runtime.store, storage: runtime.store.storage, ttsSynthesizer: synth },
      {
        projectId: project.id,
        rawBody: {
          projectId: project.id,
          toUri: `agent://project/${sibling.id}/frontdesk`,
          voiceReply: { text: '给协作助手的纯文本指令' },
        },
        caller: { kind: 'bridge', scopedProjectId: project.id },
      },
    )
    expect(peerRes.voiceDelivery?.deliveryMode).toBe('skipped')
    expect(peerRes.voiceDelivery?.skippedReason).toBe('peer_agent_text_only')
    expect(synth.calls).toBe(1) // STILL 1 — ZERO TTS cost for peer agents!

    // 4. Unconfigured TTS fails closed gracefully (`deliveryMode: 'skipped'`, text reply STILL succeeds!)
    const uncfgRes = await sendImMessage(
      { pool: runtime.store.pool, store: runtime.store, storage: runtime.store.storage, ttsSynthesizer: null },
      {
        projectId: project.id,
        rawBody: {
          projectId: project.id,
          toUri: formatWebHumanUri('alice'),
          text: '文字兜底依然正常送达',
          voiceReply: { text: '未配置 TTS 时优雅跳过' },
        },
        caller: { kind: 'bridge', scopedProjectId: project.id },
      },
    )
    expect(uncfgRes.ok).toBe(true)
    expect(uncfgRes.voiceDelivery?.deliveryMode).toBe('skipped')
    expect(uncfgRes.voiceDelivery?.skippedReason).toBe('tts_not_configured')

    // 5. PR #94 `reserve_only` guard -> 0 TTS calls & graceful skip!
    const origGetProj = runtime.store.getProjectOrThrow.bind(runtime.store)
    const reserveStore = Object.create(runtime.store) as typeof runtime.store
    reserveStore.getProjectOrThrow = async (pid: string) => {
      const p = await origGetProj(pid)
      return {
        ...p,
        usageSummary: {
          ...(p.usageSummary ?? ({} as NonNullable<typeof p.usageSummary>)),
          laneQuota: {
            ...(p.usageSummary?.laneQuota ?? ({} as NonNullable<NonNullable<typeof p.usageSummary>['laneQuota']>)),
            workerQuotaState: 'reserve_only' as const,
          },
        },
      }
    }
    const resOnlyOut = await sendImMessage(
      { pool: runtime.store.pool, store: reserveStore, storage: runtime.store.storage, ttsSynthesizer: synth },
      {
        projectId: project.id,
        rawBody: {
          projectId: project.id,
          toUri: formatWebHumanUri('alice'),
          text: '保底期文字回复',
          voiceReply: { text: '保底期禁止合成语音' },
        },
        caller: { kind: 'bridge', scopedProjectId: project.id },
      },
    )
    expect(resOnlyOut.ok).toBe(true)
    expect(resOnlyOut.voiceDelivery?.deliveryMode).toBe('skipped')
    expect(resOnlyOut.voiceDelivery?.skippedReason).toBe('reserve_only')
    expect(synth.calls).toBe(1) // STILL 1 — ZERO TTS cost in reserve_only!
  }, 30_000)

  it('enforces strict HTTPS SSRF validation, MP3 magic-byte checks, and per-subject hourly/daily TTS caps', async () => {
    // 1. SSRF checks on TTS provider endpoint
    await expect(validateTtsEndpointUrl('http://api.openai.com/v1/audio/speech')).rejects.toMatchObject({
      status: 400,
      code: 'tts_ssrf_blocked',
    })
    await expect(validateTtsEndpointUrl('https://127.0.0.1/v1/audio/speech')).rejects.toMatchObject({
      status: 400,
      code: 'tts_ssrf_blocked',
    })
    await expect(validateTtsEndpointUrl('https://169.254.169.254/latest/meta-data')).rejects.toMatchObject({
      status: 400,
      code: 'tts_ssrf_blocked',
    })
    await expect(validateTtsEndpointUrl('https://api.example.com:8443/v1/audio/speech')).rejects.toMatchObject({
      status: 400,
      code: 'tts_ssrf_blocked',
    })

    // 3xx redirect blocked as SSRF!
    const redirectTts = new OpenAiCompatibleTtsSynthesizer({
      baseUrl: 'https://tts.example.com/v1',
      apiKey: 'sk-test-secret-key-9999',
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async () => new Response(null, { status: 302, headers: { Location: 'http://127.0.0.1/admin' } }),
    })
    await expect(redirectTts.synthesize({ text: 'hello', maxDurationSec: 30 })).rejects.toMatchObject({
      status: 400,
      code: 'tts_ssrf_blocked',
    })

    // Provider returning HTML instead of MP3 -> 415 invalid_audio_magic
    const htmlTts = new OpenAiCompatibleTtsSynthesizer({
      baseUrl: 'https://tts.example.com/v1',
      apiKey: 'sk-test-secret-key-9999',
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async () => new Response('<html>not audio</html>', { status: 200 }),
    })
    await expect(htmlTts.synthesize({ text: 'hello', maxDurationSec: 30 })).rejects.toMatchObject({
      status: 415,
      code: 'invalid_audio_magic',
    })

    // Valid ID3 & raw MPEG sync pass; PE/ELF/HTML/SVG fail
    expect(verifyMp3AudioBytes(makeValidMp3Bytes(8_000)).hasId3).toBe(true)
    expect(verifyMp3AudioBytes(makeRawSyncMp3Bytes(8_000)).hasId3).toBe(false)
    expect(() => verifyMp3AudioBytes(Buffer.from([0x4d, 0x5a, 0x90, 0x00]))).toThrow(/dangerous|magic/i) // PE
    expect(() => verifyMp3AudioBytes(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))).toThrow(/dangerous|magic/i) // ELF

    // Per-subject caps: 15 calls/hr & 300s/day
    const limiter = new TtsUsageLimiter()
    const t0 = Date.parse('2026-12-28T03:00:00.000Z')
    for (let i = 0; i < 15; i += 1) {
      limiter.checkBeforeSynthesizeOrThrow('user_cap_hr', t0 + i * 1000)
      limiter.recordSynthesis('user_cap_hr', 5, t0 + i * 1000)
    }
    expect(() => limiter.checkBeforeSynthesizeOrThrow('user_cap_hr', t0 + 20_000)).toThrow(
      /hourly call limit/i,
    )

    // 300s/day cap
    for (let i = 0; i < 5; i += 1) {
      limiter.checkBeforeSynthesizeOrThrow('user_cap_day', t0 + i * 1000)
      limiter.recordSynthesis('user_cap_day', 60, t0 + i * 1000)
    }
    expect(() => limiter.checkBeforeSynthesizeOrThrow('user_cap_day', t0 + 10_000)).toThrow(
      /daily duration limit/i,
    )
  })
})
