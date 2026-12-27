// Red-Team Regression Suite for V5.1 `AgentEvents v2` ("Agent QQ" PR-Q1, Audit #961):
// - P0-1: WeChat `blocked = true` cutoff cannot be bypassed via fake toUri, explicit endpointId,
//         or legacy `replyExternalChannel`; multi-WeChat endpoints NEVER fall back to another recipient.
// - P1-1: Same-tenant cross-project isolation (`X-Bridge-Project-Id`) in `readConversationMessages`
//         and `resolveConversationCounterparty` (zero leakage / zero cross-project send).
// - P1-2: Strict `Content-Security-Policy: default-src 'none'; sandbox` & `Referrer-Policy: no-referrer`
//         on inline `/api/container/v1/im/contacts/:contactId/avatar` responses.
// - P1-3: Zero-read oversized image rejection (`413`) & WeChat share-link fallback bypass (`0` storage
//         reads) + `headStoredFile` DB-vs-storage drift protection on avatars & images.
// - P2-2: Invalid `?contactUri=` query returns `400 validation_error` (never `500`).
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import {
  computeDmConversationId,
  formatEndpointUri,
  formatWechatHumanUri,
} from '@agentrouter-top/container-protocol'
import { HttpError } from '../../errors.ts'
import { startContainerRuntime, type RunningContainerRuntime } from '../../index.ts'
import {
  createExternalIngestDomain,
  type ExternalIngestMeshEventInput,
} from '../external-ingest/index.ts'
import { sendMeshMessage } from '../signals/agent-mesh-repo.ts'
import { upsertContact } from './im-contacts-repo.ts'
import { sendImMessage } from './im-send-service.ts'

const MINIMAL_VALID_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)
const BRIDGE_TOKEN = 'ar_brg_im_sec_token_123456'

async function createPgliteRuntime() {
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const portMatch = socketServer.getServerConn().match(/:(\d+)$/)
  if (!portMatch) throw new Error('Failed to parse PGLite port')
  const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-im-sec-'))
  const runtime = await startContainerRuntime({
    DATABASE_URL: `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`,
    STORAGE_DIR: storageDir,
    CONTAINER_RECIPE: 'bid-delivery-v1',
    AUTH_MODE: 'dev_header',
    AI_ACCESS_GATE_MODE: 'open',
    DELIVERY_RELEASE_MODE: 'auto',
    BRIDGE_TOKEN,
    OPERATOR_TOKEN: 'ar_op_im_sec_token_654321',
    OPERATOR_SUBJECTS: 'ops-alice',
    SESSION_SECRET: 'im-sec-session-secret-0123456789abcdef',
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

async function createProject(rt: RunningContainerRuntime, subject: string, title: string): Promise<string> {
  const { project } = await rt.store.createProject(subject, { title, workflowMode: 'direct' })
  return project.id
}

async function startMockWechatServer() {
  const sentMessages: Array<Record<string, unknown>> = []
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.from(c))
      const rawBuf = Buffer.concat(chunks)
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/ilink/bot/sendmessage') {
        sentMessages.push(JSON.parse(rawBuf.toString('utf8')) as Record<string, unknown>)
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
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

function makeExternalDomain(rt: RunningContainerRuntime, origin: string, now: Date) {
  return createExternalIngestDomain({
    pool: rt.store.pool,
    store: rt.store,
    storage: rt.store.storage,
    config: {
      masterKey: 'im-sec-master-key-0123456789abcdef',
      batchPollIntervalMs: 0,
      isProduction: false,
    },
    wechatIlink: {
      protocol: { baseUrl: origin, allowedOriginsForTest: new Set([origin]) },
      cdnBaseUrl: origin,
      cdnUploadOptions: { allowedOriginsForTest: new Set([origin]) },
    },
    emitMeshEvent: async (evt: ExternalIngestMeshEventInput) => {
      const res = await sendMeshMessage(
        rt.store.pool,
        {
          fromUri: evt.fromUri,
          toUri: evt.toUri,
          topic: evt.topic,
          severity: evt.severity,
          title: evt.title,
          summary: evt.summary,
          payload: evt.payload as Record<string, unknown>,
          attachments: evt.attachments,
          wakeupPolicy: evt.wakeupPolicy,
          idempotencyKey: evt.idempotencyKey,
        },
        {
          caller: { kind: 'internal', actorId: evt.fromUri },
          eventsBus: rt.store.eventsBus,
          conversationId: evt.conversationId ?? undefined,
          senderUri: evt.senderUri ?? undefined,
        },
      )
      return { signalId: res.signal.id, deduplicated: res.deduplicated }
    },
    now: () => now,
  })
}

async function expectHttpError(promise: Promise<unknown>, status: number, code: string) {
  try {
    await promise
    expect.unreachable(`Expected HttpError(${status}, ${code})`)
  } catch (err) {
    expect(err).toBeInstanceOf(HttpError)
    const he = err as HttpError
    expect(he.status).toBe(status)
    expect(he.code).toBe(code)
  }
}

describe('Agent QQ PR-Q1 Red-Team Security Regressions (#961)', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('P0-1: blocks WeChat blocked=true bypass via fake toUri/endpointId/legacy reply & prevents multi-WeChat cross-recipient fallback', async () => {
    const mockWx = await startMockWechatServer()
    cleanups.push(mockWx.close)
    const env = await createPgliteRuntime()
    cleanups.push(env.close)
    const { runtime } = env
    const now = new Date('2026-12-27T16:00:00.000Z')
    const prjAlice = await createProject(runtime, 'alice', 'Alice Multi-WeChat')
    const externalDomain = makeExternalDomain(runtime, mockWx.origin, now)
    cleanups.push(() => externalDomain.stop())

    const wxAlice = 'wx_alice_owner@im.wechat'
    const wxColleague = 'wx_colleague_li@im.wechat'
    const epAlice = await externalDomain.createEndpoint(
      'alice',
      {
        kind: 'wechat_ilink',
        displayName: 'Alice Primary',
        status: 'active',
        defaultProjectId: prjAlice,
        wakeupPolicy: 'when_idle',
        debounceWindowMs: 0,
      },
      {
        bot_token: 'bot_tok_alice_123456',
        ilink_bot_id: 'bot_alice',
        baseurl: mockWx.origin,
        cdn_baseurl: mockWx.origin,
        ilink_user_id: wxAlice,
        context_token: 'ctx_alice_123456',
        context_token_updated_at: now.toISOString(),
      },
    )
    await externalDomain.createEndpoint(
      'alice',
      {
        kind: 'wechat_ilink',
        displayName: 'Colleague Li',
        status: 'active',
        defaultProjectId: prjAlice,
        wakeupPolicy: 'when_idle',
        debounceWindowMs: 0,
      },
      {
        bot_token: 'bot_tok_colleague_123456',
        ilink_bot_id: 'bot_colleague',
        baseurl: mockWx.origin,
        cdn_baseurl: mockWx.origin,
        ilink_user_id: wxColleague,
        context_token: 'ctx_colleague_123456',
        context_token_updated_at: now.toISOString(),
      },
    )

    // Block wxAlice in agent_contacts
    await upsertContact(runtime.store.pool, 'alice', {
      contactUri: formatWechatHumanUri(wxAlice),
      alias: 'Blocked Alice',
      blocked: true,
    })

    const sendDeps = {
      pool: runtime.store.pool,
      store: runtime.store,
      storage: runtime.store.storage,
      externalIngest: externalDomain,
      now: () => now,
    }
    const caller = { kind: 'bridge' as const, actorId: 'agent-wx', scopedProjectId: prjAlice }

    // 1. Fake unblocked toUri WITHOUT endpointId -> MUST NOT fall back to active epAlice/epColleague!
    await expectHttpError(
      sendImMessage(sendDeps, {
        projectId: prjAlice,
        caller,
        rawBody: { toUri: formatWechatHumanUri('wx_unblocked_fake@im.wechat'), text: 'bypass1' },
      }),
      404,
      'endpoint_not_found',
    )

    // 2. Fake unblocked toUri WITH explicit epAlice.id -> MUST reject 403 endpoint_recipient_mismatch!
    await expectHttpError(
      sendImMessage(sendDeps, {
        projectId: prjAlice,
        caller,
        rawBody: {
          toUri: formatWechatHumanUri('wx_unblocked_fake@im.wechat'),
          endpointId: epAlice.id,
          text: 'bypass2',
        },
      }),
      403,
      'endpoint_recipient_mismatch',
    )

    // 3. Direct legacy `replyExternalChannel(epAlice.id)` -> MUST reject 403 im_contact_blocked!
    await expectHttpError(
      externalDomain.replyExternalChannel({
        endpointId: epAlice.id,
        rawBody: { projectId: prjAlice, text: 'bypass3' },
        scopedProjectId: prjAlice,
      }),
      403,
      'im_contact_blocked',
    )
    expect(mockWx.sentMessages).toHaveLength(0)

    // 4. Unblock wxAlice, mark epAlice reauth_required while epColleague stays active ->
    //    MUST fail closed (409 endpoint_not_active), NEVER misdeliver to epColleague!
    await upsertContact(runtime.store.pool, 'alice', {
      contactUri: formatWechatHumanUri(wxAlice),
      blocked: false,
    })
    await runtime.store.pool.query(
      `UPDATE external_endpoints SET status = 'reauth_required' WHERE id = $1`,
      [epAlice.id],
    )
    await expectHttpError(
      sendImMessage(sendDeps, {
        projectId: prjAlice,
        caller,
        rawBody: { toUri: formatWechatHumanUri(wxAlice), text: 'private msg for alice only' },
      }),
      409,
      'endpoint_not_active',
    )
    expect(mockWx.sentMessages).toHaveLength(0)

    // 5. Sending explicitly to active wxColleague succeeds and delivers strictly to wxColleague
    const okRes = await sendImMessage(sendDeps, {
      projectId: prjAlice,
      caller,
      rawBody: { toUri: formatWechatHumanUri(wxColleague), text: 'hello colleague' },
    })
    expect(okRes.ok).toBe(true)
    expect(mockWx.sentMessages).toHaveLength(1)
    expect((mockWx.sentMessages[0]?.msg as { to_user_id?: string })?.to_user_id).toBe(wxColleague)
  }, 30_000)

  it('P1-1, P1-2, P1-3 & P2-2: enforces same-tenant cross-project isolation, avatar CSP/Referrer headers, zero-read oversized image/avatar caps, and 400 invalid contactUri', async () => {
    const mockWx = await startMockWechatServer()
    cleanups.push(mockWx.close)
    const env = await createPgliteRuntime()
    cleanups.push(env.close)
    const { runtime } = env
    const base = runtime.baseUrl
    const now = new Date('2026-12-27T16:10:00.000Z')

    const prjA = await createProject(runtime, 'alice', 'Project A')
    const prjB = await createProject(runtime, 'alice', 'Project B')
    const externalDomain = makeExternalDomain(runtime, mockWx.origin, now)
    cleanups.push(() => externalDomain.stop())

    const wxAlice = 'wx_alice_iso@im.wechat'
    const wxUri = formatWechatHumanUri(wxAlice)
    const ep = await externalDomain.createEndpoint(
      'alice',
      {
        kind: 'wechat_ilink',
        displayName: 'Alice WeChat',
        status: 'active',
        defaultProjectId: prjB,
        wakeupPolicy: 'when_idle',
        debounceWindowMs: 0,
      },
      {
        bot_token: 'bot_tok_iso_123456',
        ilink_bot_id: 'bot_iso',
        baseurl: mockWx.origin,
        cdn_baseurl: mockWx.origin,
        ilink_user_id: wxAlice,
        context_token: 'ctx_iso_123456',
        context_token_updated_at: now.toISOString(),
      },
    )

    // --- P1-1: prjB receives WeChat inbound + sends WeChat outbound ---
    const convB = computeDmConversationId(
      formatEndpointUri({ kind: 'project_agent', projectId: prjB, role: 'frontdesk' }),
      wxUri,
    )
    await externalDomain.enqueueItem({
      endpointId: ep.id,
      ownerSubject: 'alice',
      externalMsgId: 'wx:iso:1',
      contentKind: 'text',
      filename: 'secret_b.md',
      mimeType: 'text/markdown',
      data: Buffer.from('Confidential Project B message', 'utf8'),
      flushImmediately: true,
      rawMeta: { senderUri: wxUri, wechatFromUserId: wxAlice },
    })
    await sendImMessage(
      { pool: runtime.store.pool, store: runtime.store, storage: runtime.store.storage, externalIngest: externalDomain, now: () => now },
      {
        projectId: prjB,
        caller: { kind: 'bridge', actorId: 'agent-b', scopedProjectId: prjB },
        rawBody: { conversationId: convB, text: 'Project B outbound reply' },
      },
    )

    const bridgeHeaders = (pid: string) => ({
      Authorization: `Bearer ${BRIDGE_TOKEN}`,
      'X-Bridge-Project-Id': pid,
      'Content-Type': 'application/json',
    })

    // prjA caller MUST NOT read prjB's convB messages!
    const leakReadRes = await fetch(
      `${base}/api/bridge/v1/projects/${prjA}/im/conversations/${encodeURIComponent(convB)}/messages`,
      { headers: bridgeHeaders(prjA) },
    )
    expect(leakReadRes.status).toBe(200)
    const leakReadBody = (await leakReadRes.json()) as { messages: unknown[] }
    expect(leakReadBody.messages).toHaveLength(0)

    // prjA caller MUST NOT resolve prjB's convB in im/send -> 404 conversation_not_found
    const leakSendRes = await fetch(`${base}/api/bridge/v1/projects/${prjA}/im/send`, {
      method: 'POST',
      headers: bridgeHeaders(prjA),
      body: JSON.stringify({ conversationId: convB, text: 'cross-project probe' }),
    })
    expect(leakSendRes.status).toBe(404)

    // prjB caller sees its own 2 messages normally
    const ownReadRes = await fetch(
      `${base}/api/bridge/v1/projects/${prjB}/im/conversations/${encodeURIComponent(convB)}/messages`,
      { headers: bridgeHeaders(prjB) },
    )
    expect(ownReadRes.status).toBe(200)
    expect(((await ownReadRes.json()) as { messages: unknown[] }).messages).toHaveLength(2)

    // --- P2-2: malformed ?contactUri= returns 400 validation_error (never 500) ---
    const badUriRes = await fetch(
      `${base}/api/bridge/v1/projects/${prjA}/im/contacts?contactUri=not-a-valid-uri`,
      { headers: bridgeHeaders(prjA) },
    )
    expect(badUriRes.status).toBe(400)
    expect(((await badUriRes.json()) as { error: { code: string } }).error.code).toBe('validation_error')

    // --- P1-2: avatar endpoint emits strict sandbox CSP + Referrer-Policy ---
    const pngFile = await runtime.store.uploadFile({
      projectId: prjA,
      expectedSubject: 'alice',
      area: 'deliverables',
      relativePath: 'face.png',
      filename: 'face.png',
      mimeType: 'image/png',
      uploadedBy: 'agent',
      data: MINIMAL_VALID_PNG,
    })
    const upAvatar = await fetch(`${base}/api/bridge/v1/projects/${prjA}/im/contacts`, {
      method: 'PUT',
      headers: bridgeHeaders(prjA),
      body: JSON.stringify({ contactUri: 'human://web/alice', avatarFileId: pngFile.id }),
    })
    expect(upAvatar.status).toBe(201)
    const contactId = ((await upAvatar.json()) as { contact: { id: string } }).contact.id
    const avatarGet = await fetch(`${base}/api/container/v1/im/contacts/${contactId}/avatar`, {
      headers: { 'x-subject': 'alice' },
    })
    expect(avatarGet.status).toBe(200)
    expect(avatarGet.headers.get('x-content-type-options')).toBe('nosniff')
    expect(avatarGet.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
    expect(avatarGet.headers.get('referrer-policy')).toBe('no-referrer')

    // --- P1-3: Zero-read oversized image & storage-drift avatar rejection ---
    const bigPng = await runtime.store.uploadFile({
      projectId: prjA,
      expectedSubject: 'alice',
      area: 'deliverables',
      relativePath: 'huge.png',
      filename: 'huge.png',
      mimeType: 'image/png',
      uploadedBy: 'agent',
      data: MINIMAL_VALID_PNG,
    })
    const badExt = await runtime.store.uploadFile({
      projectId: prjA,
      expectedSubject: 'alice',
      area: 'deliverables',
      relativePath: 'not-image.txt',
      filename: 'not-image.txt',
      mimeType: 'text/plain',
      uploadedBy: 'agent',
      data: Buffer.from('plain text', 'utf8'),
    })
    await runtime.store.pool.query(`UPDATE sandbox_files SET bytes = $2 WHERE id = $1`, [
      bigPng.id,
      25 * 1024 * 1024,
    ])

    let readCalls = 0
    const spyStorage = Object.create(runtime.store.storage) as typeof runtime.store.storage
    spyStorage.readStoredFile = async (...args: Parameters<typeof runtime.store.storage.readStoredFile>) => {
      readCalls += 1
      return runtime.store.storage.readStoredFile(...args)
    }

    // 1. Oversized image on Web -> 413 image_too_large with 0 storage reads
    await expectHttpError(
      sendImMessage(
        { pool: runtime.store.pool, store: runtime.store, storage: spyStorage, externalIngest: externalDomain, now: () => now },
        {
          projectId: prjA,
          caller: { kind: 'bridge', actorId: 'agent-a', scopedProjectId: prjA },
          rawBody: { toUri: 'human://web/alice', text: 'big web img', attachImageFileIds: [bigPng.id] },
        },
      ),
      413,
      'image_too_large',
    )
    expect(readCalls).toBe(0)

    // 2. Oversized image on WeChat with fallbackToShareLink=false -> 413 with 0 reads
    await expectHttpError(
      sendImMessage(
        { pool: runtime.store.pool, store: runtime.store, storage: spyStorage, externalIngest: externalDomain, now: () => now },
        {
          projectId: prjA,
          caller: { kind: 'bridge', actorId: 'agent-a', scopedProjectId: prjA },
          rawBody: {
            toUri: wxUri,
            text: 'big wx strict',
            attachImageFileIds: [bigPng.id],
            fallbackToShareLink: false,
          },
        },
      ),
      413,
      'image_too_large',
    )
    expect(readCalls).toBe(0)

    // 3. Non-image extension in attachImageFileIds -> 415 invalid_image_magic with 0 reads
    await expectHttpError(
      sendImMessage(
        { pool: runtime.store.pool, store: runtime.store, storage: spyStorage, externalIngest: externalDomain, now: () => now },
        {
          projectId: prjA,
          caller: { kind: 'bridge', actorId: 'agent-a', scopedProjectId: prjA },
          rawBody: { toUri: 'human://web/alice', text: 'bad ext', attachImageFileIds: [badExt.id] },
        },
      ),
      415,
      'invalid_image_magic',
    )
    expect(readCalls).toBe(0)

    // 4. Oversized image (>20 MiB) on WeChat with fallbackToShareLink=true -> mints share link with 0 reads!
    const wxFallbackRes = await sendImMessage(
      { pool: runtime.store.pool, store: runtime.store, storage: spyStorage, externalIngest: externalDomain, now: () => now },
      {
        projectId: prjA,
        caller: { kind: 'bridge', actorId: 'agent-a', scopedProjectId: prjA },
        publicBaseUrl: base,
        rawBody: {
          toUri: wxUri,
          text: 'big wx fallback',
          attachImageFileIds: [bigPng.id],
          fallbackToShareLink: true,
        },
      },
    )
    expect(wxFallbackRes.ok).toBe(true)
    expect(wxFallbackRes.attachments[0]?.deliveryMode).toBe('share_link_fallback')
    expect(readCalls).toBe(0)

    // 5. Avatar DB-vs-storage drift (DB says 68B, storage headStoredFile reports 6 MiB) -> 413 with 0 reads!
    const driftStorage = Object.create(spyStorage) as typeof spyStorage
    driftStorage.headStoredFile = async (relPath: string) => ({ key: relPath, bytes: 6 * 1024 * 1024 })
    await expectHttpError(
      upsertContact(
        runtime.store.pool,
        'alice',
        { contactUri: 'human://web/alice', avatarFileId: pngFile.id },
        { storage: driftStorage },
      ),
      413,
      'avatar_too_large',
    )
    expect(readCalls).toBe(0)
  }, 30_000)
})
