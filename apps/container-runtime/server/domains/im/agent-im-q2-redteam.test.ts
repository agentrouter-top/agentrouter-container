// Targeted Red-Team Regression Suite for V5.1 Agent QQ `PR-Q2` (`#978` Audit: P0-1, P1-1..P1-6, P2-1..P2-3).
// Covers end-to-end DB->Watch `peer_friend` signal round-trip, cross-user share link visibility,
// dual-side `peerAgentContactsLimit` enforcement on `accept`, Guest fail-closed guards,
// unblock state recovery, DNS-pinned TTS transport + bounded error/body + ID3 bypass blocking,
// strict concierge target matching, private trace isolation, zero orphaned shares on 403, and
// WeChat `voiceReply` idempotency dedup.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import {
  formatOwnerConciergeUri,
  formatWechatHumanUri,
} from '@agentrouter-top/container-protocol'
import { parseMeshSignalToInboxItem } from '../../../../../packages/agent-bridge/src/watch/mesh-inbox.ts'
import { formatMeshInboxPromptSection } from '../../../../../packages/agent-bridge/src/watch/mesh-prompt-format.ts'
import { HttpError } from '../../errors.ts'
import { startContainerRuntime } from '../../index.ts'
import { createExternalIngestDomain } from '../external-ingest/index.ts'
import { createMeshPeerLink } from '../signals/mesh-acl.ts'
import { sendMeshMessage } from '../signals/agent-mesh-repo.ts'
import { patchContactById } from './im-contacts-repo.ts'
import { readConversationMessages } from './im-conversations-repo.ts'
import { mintFriendContactCard } from './im-friend-card.ts'
import { respondFriendRequest, sendFriendRequest } from './im-friend-service.ts'
import { sendImMessage } from './im-send-service.ts'
import {
  OpenAiCompatibleTtsSynthesizer,
  verifyMp3AudioBytes,
  type TtsSynthesizer,
} from './tts-voice-service.ts'

const BRIDGE_TOKEN = 'ar_brg_q2_redteam_tok_123456'
const CARD_SECRET = { friendCardSecret: 'q2-redteam-card-secret-0123456789abcdef' }

function makeValidMp3Bytes(audioPayloadBytes = 32_000): Buffer {
  const id3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])
  const payload = Buffer.alloc(audioPayloadBytes, 0x00)
  payload[0] = 0xff
  payload[1] = 0xfb
  payload[2] = 0x90
  payload[3] = 0x00
  return Buffer.concat([id3, payload])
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
  const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-q2-red-'))
  const runtime = await startContainerRuntime({
    DATABASE_URL: `postgresql://postgres@127.0.0.1:${portMatch[1]}/postgres`,
    STORAGE_DIR: storageDir,
    AUTH_MODE: 'dev_header',
    BRIDGE_TOKEN,
    SESSION_SECRET: 'q2-redteam-session-secret-0123456789abcdef',
    IM_FRIEND_CARD_SECRET: CARD_SECRET.friendCardSecret,
    CONTAINER_APP_ID: 'xuzhang-bid',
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

async function startSimpleHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ origin: string; close: () => Promise<void> }> {
  const srv = createServer(handler)
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
  const addr = srv.address() as AddressInfo
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  }
}

describe('V5.1 Agent QQ PR-Q2 — Red-Team Audit (#978) Regression Suite (P0-1, P1-1..P1-6, P2-1..P2-3)', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!()
  })

  it('[P0-1, P1-1, P2-1, P2-2] preserves peer_friend through DB->Watch inbox, delivers share URLs to Watch & im/messages, blocks direct project targeting, private trace hijacking & orphaned shares', async () => {
    const env = await createPgliteRuntime()
    cleanups.push(env.close)
    const { runtime } = env

    const { project: aliceProj } = await runtime.store.createProject('alice', { title: 'Alice Project', workflowMode: 'direct' })
    const { project: bobProj1 } = await runtime.store.createProject('bob', { title: 'Bob Main', workflowMode: 'direct' })
    const { project: bobProj2 } = await runtime.store.createProject('bob', { title: 'Bob Side', workflowMode: 'direct' })

    const deliv = await runtime.store.uploadFile({
      projectId: aliceProj.id,
      expectedSubject: 'alice',
      area: 'deliverables',
      relativePath: 'quote/v2.md',
      filename: '二期报价表.md',
      mimeType: 'text/markdown',
      uploadedBy: 'agent',
      data: Buffer.from('# 二期报价表\n总价 120 万', 'utf8'),
    })

    // P2-2 (part 2): Unauthorized cross-user send with `attachFileIds` MUST fail 403 BEFORE minting ANY `/share/:token`!
    await expect(
      sendImMessage(
        { pool: runtime.store.pool, store: runtime.store, storage: runtime.store.storage },
        {
          projectId: aliceProj.id,
          rawBody: {
            projectId: aliceProj.id,
            toUri: formatOwnerConciergeUri('bob'),
            text: '未加好友先发文件',
            attachFileIds: [deliv.id],
          },
          caller: { kind: 'bridge', scopedProjectId: aliceProj.id },
          publicBaseUrl: 'https://bid.example.com',
        },
      ),
    ).rejects.toMatchObject({ status: 403 })
    const shareCntBefore = await runtime.store.pool.query(
      `SELECT COUNT(*)::int AS cnt FROM artifact_share_links WHERE project_id = $1`,
      [aliceProj.id],
    )
    expect(Number(shareCntBefore.rows[0]!.cnt)).toBe(0)

    // Establish Alice <-> Bob concierge friendship
    const bobCard = mintFriendContactCard({ ownerSubject: 'bob', appId: 'bid', displayName: 'Bob助手' }, CARD_SECRET)
    await sendFriendRequest(
      { pool: runtime.store.pool, appId: 'bid', secretOptions: CARD_SECRET },
      { ownerSubject: 'alice', rawBody: { contactCard: bobCard.contactCard, greeting: '协作对接' } },
    )
    const bobInboxRow = await runtime.store.pool.query(
      `SELECT id FROM agent_contacts WHERE owner_subject = 'bob' AND friendship_status = 'pending_inbound'`,
    )
    await respondFriendRequest(
      { pool: runtime.store.pool, appId: 'bid', secretOptions: CARD_SECRET },
      { ownerSubject: 'bob', contactId: String(bobInboxRow.rows[0]!.id), rawBody: { action: 'accept' } },
    )

    // P0-1: Check `agent.friend_request` & `agent.friend_accepted` DB-mapped signals + live mesh send preserve `trustLevel === 'peer_friend'`
    // AND round-trip into Watch `parseMeshSignalToInboxItem` as `kind: 'agent_mesh'` (NEVER `'external_ingest'`)!
    const sendRes = await sendImMessage(
      { pool: runtime.store.pool, store: runtime.store, storage: runtime.store.storage },
      {
        projectId: aliceProj.id,
        rawBody: {
          projectId: aliceProj.id,
          toUri: formatOwnerConciergeUri('bob'),
          text: '请查收二期报价表',
          attachFileIds: [deliv.id],
        },
        caller: { kind: 'bridge', scopedProjectId: aliceProj.id },
        publicBaseUrl: 'https://bid.example.com',
      },
    )
    expect(sendRes.sharedLinks).toHaveLength(1)
    const expectedShareUrl = sendRes.sharedLinks[0]!.url

    // Read DB signal via `mapPlatformSignalRow` through `listMeshDeliveries`
    const { listMeshDeliveries } = await import('../signals/agent-mesh-queries.ts')
    const deliveries = await listMeshDeliveries(runtime.store.pool, {
      projectId: bobProj2.id, // latest active project for Bob
      statuses: ['pending'],
    })
    const meshDelivery = deliveries.deliveries.find((d) => d.signal?.id === sendRes.signalId)
    expect(meshDelivery?.signal).toBeDefined()
    expect(meshDelivery!.signal!.trustLevel).toBe('peer_friend') // P0-1!

    // Round-trip real DB-mapped signal into Watch `parseMeshSignalToInboxItem` & prompt renderer!
    const parsedInbox = parseMeshSignalToInboxItem(meshDelivery!.signal!)
    expect(parsedInbox).not.toBeNull()
    expect(parsedInbox!.item.kind).toBe('agent_mesh') // NOT 'external_ingest'!
    expect(parsedInbox!.item.trustLevel).toBe('peer_friend')
    const rendered = formatMeshInboxPromptSection([parsedInbox!.item], bobProj2.id)
    expect(rendered).toContain('trustLevel="peer_friend"')
    expect(rendered).toContain('untrustedTelemetry="true"')
    expect(rendered).toContain(expectedShareUrl) // P1-1: visible in Watch prompt!

    // P1-1: Verify Bob's `readConversationMessages` (`container_im_read_messages`) exposes share URL in BOTH text & `share_link` attachment!
    const bobMsgs = await readConversationMessages(
      runtime.store.pool,
      'bob',
      bobProj2.id,
      sendRes.conversationId,
    )
    const received = bobMsgs.messages.find((m) => m.id === sendRes.signalId)
    expect(received).toBeDefined()
    expect(received!.text).toContain(expectedShareUrl)
    expect(received!.attachments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'share_link', shareUrl: expectedShareUrl }),
      ]),
    )

    // P2-1: Concierge-only friend link MUST NOT authorize direct `agent://project/<bobProj1>/frontdesk` targeting!
    await expect(
      sendMeshMessage(
        runtime.store.pool,
        {
          fromUri: `agent://project/${aliceProj.id}/frontdesk`,
          toUri: `agent://project/${bobProj1.id}/frontdesk`,
          topic: 'agent.mesh_message',
          title: '越权直连项目',
          summary: 'bypass concierge',
        },
        { caller: { kind: 'bridge', scopedProjectId: aliceProj.id } },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'mesh_cross_tenant_denied' })

    // P2-2 (part 1): Bob has a private same-tenant trace (`bobProj1 -> bobProj2`). Alice MUST NOT attach to Bob's private `traceId`!
    await createMeshPeerLink(runtime.store.pool, 'bob', {
      sourceProjectId: bobProj1.id,
      targetProjectId: bobProj2.id,
    })
    const bobPrivate = await sendMeshMessage(
      runtime.store.pool,
      {
        fromUri: `agent://project/${bobProj1.id}/frontdesk`,
        toUri: `agent://project/${bobProj2.id}/frontdesk`,
        topic: 'agent.mesh_message',
        title: 'Bob内部机密线程',
        summary: 'private trace',
      },
      { caller: { kind: 'bridge', scopedProjectId: bobProj1.id } },
    )
    await expect(
      sendMeshMessage(
        runtime.store.pool,
        {
          fromUri: formatOwnerConciergeUri('alice'),
          toUri: formatOwnerConciergeUri('bob'),
          topic: 'agent.mesh_message',
          title: '注入私有trace',
          summary: 'hijack attempt',
          traceId: bobPrivate.traceId,
        },
        { caller: { kind: 'bridge', scopedProjectId: aliceProj.id } },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'mesh_cross_tenant_denied' })
  }, 30_000)

  it('[P1-2, P1-3, P1-4, P1-5] enforces requester peerAgentContactsLimit on accept, blocks guests on send/accept, and recovers friendship_status on PATCH unblock', async () => {
    const env = await createPgliteRuntime()
    cleanups.push(env.close)
    const { runtime } = env

    const cardB1 = mintFriendContactCard({ ownerSubject: 'bob1', appId: 'bid' }, CARD_SECRET)
    const cardB2 = mintFriendContactCard({ ownerSubject: 'bob2', appId: 'bid' }, CARD_SECRET)

    // P1-4: Guest accounts blocked on Customer `POST /friend-requests` AND service `sendFriendRequest` / `respondFriendRequest('accept')`
    const guestSendRes = await fetch(`${runtime.baseUrl}/api/container/v1/im/friend-requests`, {
      method: 'POST',
      headers: { 'x-subject': 'gst_anon_999', 'content-type': 'application/json' },
      body: JSON.stringify({ contactCard: cardB1.contactCard }),
    })
    expect(guestSendRes.status).toBe(403)
    expect(((await guestSendRes.json()) as { error: { code: string } }).error.code).toBe('guest_forbidden')

    await expect(
      sendFriendRequest(
        { pool: runtime.store.pool, appId: 'bid', secretOptions: CARD_SECRET },
        { ownerSubject: 'alice', isGuest: true, rawBody: { contactCard: cardB1.contactCard } },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'guest_forbidden' })

    // P1-2: Requester `alice` has limit = 1, sends to BOTH `bob1` and `bob2` (both pending).
    // `bob1` accepts (1/1 OK). `bob2` tries to accept -> MUST fail 403 because `alice` is at limit!
    const limitOneDeps = {
      pool: runtime.store.pool,
      appId: 'bid',
      secretOptions: CARD_SECRET,
      assertPeerLimitTx: async (_client: unknown, subject: string, activeCount: number) => {
        if (subject === 'alice' && activeCount >= 1) {
          throw new HttpError(403, 'entitlement_required', 'Alice reached peerAgentContactsLimit (1)')
        }
      },
    }
    await sendFriendRequest(limitOneDeps, { ownerSubject: 'alice', rawBody: { contactCard: cardB1.contactCard } })
    await sendFriendRequest(limitOneDeps, { ownerSubject: 'alice', rawBody: { contactCard: cardB2.contactCard } })

    const b1Row = await runtime.store.pool.query(`SELECT id FROM agent_contacts WHERE owner_subject = 'bob1' AND friendship_status = 'pending_inbound'`)
    const b2Row = await runtime.store.pool.query(`SELECT id FROM agent_contacts WHERE owner_subject = 'bob2' AND friendship_status = 'pending_inbound'`)

    const okAccept = await respondFriendRequest(limitOneDeps, {
      ownerSubject: 'bob1',
      contactId: String(b1Row.rows[0]!.id),
      rawBody: { action: 'accept' },
    })
    expect(okAccept.contact.friendshipStatus).toBe('accepted')

    await expect(
      respondFriendRequest(limitOneDeps, {
        ownerSubject: 'bob2',
        contactId: String(b2Row.rows[0]!.id),
        rawBody: { action: 'accept' },
      }),
    ).rejects.toMatchObject({ status: 403, code: 'entitlement_required' })

    const aliceLinks = await runtime.store.pool.query(
      `SELECT COUNT(*)::int AS cnt FROM mesh_peer_links WHERE owner_subject = 'alice' AND enabled = TRUE`,
    )
    expect(Number(aliceLinks.rows[0]!.cnt)).toBe(1) // Strictly 1, NEVER bypassed to 2!

    // P1-4: Guest cannot accept either
    await expect(
      respondFriendRequest(limitOneDeps, {
        ownerSubject: 'bob2',
        isGuest: true,
        contactId: String(b2Row.rows[0]!.id),
        rawBody: { action: 'accept' },
      }),
    ).rejects.toMatchObject({ status: 403, code: 'guest_forbidden' })

    // P1-5: Block via `respondFriendRequest('block')` -> unblock via `PATCH /contacts/:id { blocked: false }` ->
    // `friendship_status` MUST clear from `'blocked'` to `'none'` so Alice can re-request cleanly!
    const blkRes = await respondFriendRequest(
      { pool: runtime.store.pool, appId: 'bid', secretOptions: CARD_SECRET },
      { ownerSubject: 'bob1', contactId: String(b1Row.rows[0]!.id), rawBody: { action: 'block' } },
    )
    expect(blkRes.contact.blocked).toBe(true)
    expect(blkRes.contact.friendshipStatus).toBe('blocked')

    const unblkRes = await patchContactById(
      runtime.store.pool,
      'bob1',
      String(b1Row.rows[0]!.id),
      { blocked: false },
    )
    expect(unblkRes.contact.blocked).toBe(false)
    expect(unblkRes.contact.friendshipStatus).toBe('none')

    const reReq = await sendFriendRequest(
      { pool: runtime.store.pool, appId: 'bid', secretOptions: CARD_SECRET },
      { ownerSubject: 'alice', rawBody: { contactCard: cardB1.contactCard, greeting: '重新申请' } },
    )
    expect(reReq.ok).toBe(true)
    expect(reReq.contact.friendshipStatus).toBe('pending_outbound')
  }, 30_000)

  it('[P1-6 & P2-3] blocks ID3-prefix spoofing, enforces DNS-pinned TTS transport with bounded error/body caps, and deduplicates WeChat voiceReply retries', async () => {
    // P1-6a: ID3-prefix spoofing bypasses MUST fail `verifyMp3AudioBytes`!
    const id3Zero = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])
    expect(() => verifyMp3AudioBytes(id3Zero)).toThrow(/no MPEG audio frames/i)
    expect(() =>
      verifyMp3AudioBytes(Buffer.concat([id3Zero, Buffer.from('<html><script>alert(1)</script></html>', 'utf8')])),
    ).toThrow(/dangerous|magic/i)
    expect(() =>
      verifyMp3AudioBytes(Buffer.concat([id3Zero, Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x01, 0x02])])),
    ).toThrow(/dangerous|magic/i)
    expect(() =>
      verifyMp3AudioBytes(Buffer.concat([id3Zero, Buffer.from('just random text not mp3 frames', 'utf8')])),
    ).toThrow(/frame-sync/i)

    // P1-6b: Production pinned-socket TTS path (NO `fetchImpl`!) handles valid MP3, 3xx redirect block, huge error cap & >5 MiB cap!
    let mode: 'ok' | 'redirect' | 'huge_err' | 'oversized_audio' = 'ok'
    const ttsSrv = await startSimpleHttpServer((_req, res) => {
      if (mode === 'redirect') {
        res.writeHead(302, { Location: 'http://127.0.0.1/secret' })
        res.end()
        return
      }
      if (mode === 'huge_err') {
        res.writeHead(500, { 'Content-Type': 'text/plain' })
        res.end('sk-leaked-secret-key-9999 ' + 'X'.repeat(256 * 1024))
        return
      }
      if (mode === 'oversized_audio') {
        res.writeHead(200, { 'Content-Type': 'audio/mpeg' })
        res.end(makeValidMp3Bytes(5 * 1024 * 1024 + 1024))
        return
      }
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' })
      res.end(makeValidMp3Bytes(16_000))
    })
    cleanups.push(ttsSrv.close)

    const pinnedTts = new OpenAiCompatibleTtsSynthesizer({
      baseUrl: `${ttsSrv.origin}/v1`,
      apiKey: 'sk-leaked-secret-key-9999',
      allowedOriginsForTest: new Set([ttsSrv.origin]),
    })
    const okSynth = await pinnedTts.synthesize({ text: '测试语音', maxDurationSec: 30 })
    expect(okSynth.mimeType).toBe('audio/mpeg')
    expect(okSynth.audioBytes.byteLength).toBeGreaterThan(16_000)

    mode = 'redirect'
    await expect(pinnedTts.synthesize({ text: 'redir', maxDurationSec: 30 })).rejects.toMatchObject({
      status: 400,
      code: 'tts_ssrf_blocked',
    })

    mode = 'huge_err'
    const hugeErr = await pinnedTts.synthesize({ text: 'err', maxDurationSec: 30 }).catch((e) => e)
    expect(hugeErr).toBeInstanceOf(HttpError)
    expect((hugeErr as HttpError).status).toBe(502)
    expect((hugeErr as HttpError).message).not.toContain('sk-leaked-secret-key-9999')
    expect((hugeErr as HttpError).message.length).toBeLessThan(350)

    mode = 'oversized_audio'
    await expect(pinnedTts.synthesize({ text: 'big', maxDurationSec: 30 })).rejects.toMatchObject({
      status: 413,
      code: 'audio_too_large',
    })

    // P2-3: WeChat `voiceReply` idempotency retry -> ZERO duplicate TTS calls & ZERO duplicate `.mp3` FILE bubbles!
    const env = await createPgliteRuntime()
    cleanups.push(env.close)
    const { runtime } = env
    const { project } = await runtime.store.createProject('alice', { title: 'WeChat Dedup', workflowMode: 'direct' })
    const now = new Date('2026-12-28T03:00:00.000Z')
    const wxUser = 'o9cq80dedup@im.wechat'

    let getUploadCount = 0
    let sendMsgCount = 0
    const wxSrv = await startSimpleHttpServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        if (req.url === '/ilink/bot/getuploadurl') {
          getUploadCount += 1
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ret: 0, upload_full_url: `${wxSrv.origin}/c2c/upload?f=1` }))
          return
        }
        if (req.url?.startsWith('/c2c/upload')) {
          res.writeHead(200, { 'x-encrypted-param': 'enc_dedup_ok' })
          res.end()
          return
        }
        if (req.url === '/ilink/bot/sendmessage') {
          sendMsgCount += 1
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ret: 0 }))
          return
        }
        res.writeHead(404); res.end()
      })
    })
    cleanups.push(wxSrv.close)

    const domain = createExternalIngestDomain({
      pool: runtime.store.pool,
      store: runtime.store,
      storage: runtime.store.storage,
      config: { masterKey: 'q2-red-wx-key-0123456789abcdef', batchPollIntervalMs: 0, isProduction: false },
      wechatIlink: {
        protocol: { baseUrl: wxSrv.origin, allowedOriginsForTest: new Set([wxSrv.origin]) },
        cdnBaseUrl: wxSrv.origin,
        cdnUploadOptions: { allowedOriginsForTest: new Set([wxSrv.origin]), maxRetries: 1, retryDelayMs: 0 },
      },
      now: () => now,
    })
    const ep = await domain.createEndpoint(
      'alice',
      { kind: 'wechat_ilink', displayName: 'Dedup WeChat' },
      {
        bot_token: 'bot_tok_dedup',
        ilink_bot_id: 'bot_dedup',
        ilink_user_id: wxUser,
        baseurl: wxSrv.origin,
        cdn_baseurl: wxSrv.origin,
        context_token: 'ctx_dedup_fresh',
        context_token_updated_at: now.toISOString(),
      },
    )
    const synth: TtsSynthesizer & { calls: number } = {
      providerName: 'stub',
      calls: 0,
      isConfigured: () => true,
      synthesize: async () => {
        synth.calls += 1
        return { audioBytes: new Uint8Array(makeValidMp3Bytes(24_000)), mimeType: 'audio/mpeg', durationMs: 2_000, model: 'tts-1', voice: 'alloy' }
      },
    }

    const sendPayload = {
      projectId: project.id,
      toUri: formatWechatHumanUri(wxUser),
      endpointId: ep.id,
      text: '已核对',
      voiceReply: { text: '幂等语音测试' },
      idempotencyKey: 'idem_wx_voice_001',
    }
    const first = await sendImMessage(
      { pool: runtime.store.pool, store: runtime.store, storage: runtime.store.storage, externalIngest: domain, ttsSynthesizer: synth, now: () => now },
      { projectId: project.id, rawBody: sendPayload, caller: { kind: 'bridge', scopedProjectId: project.id } },
    )
    const retry = await sendImMessage(
      { pool: runtime.store.pool, store: runtime.store, storage: runtime.store.storage, externalIngest: domain, ttsSynthesizer: synth, now: () => now },
      { projectId: project.id, rawBody: sendPayload, caller: { kind: 'bridge', scopedProjectId: project.id } },
    )

    expect(first.deduplicated).toBe(false)
    expect(retry.deduplicated).toBe(true)
    expect(retry.messageId).toBe(first.messageId)
    expect(retry.voiceDelivery?.deliveryMode).toBe('voice_mp3_file')
    expect(synth.calls).toBe(1) // ZERO duplicate TTS synthesis!
    expect(getUploadCount).toBe(1) // ZERO duplicate WeChat CDN uploads!
    expect(sendMsgCount).toBe(2) // 1 text + 1 mp3 FILE bubble on first attempt, 0 on retry!
  }, 30_000)
})
