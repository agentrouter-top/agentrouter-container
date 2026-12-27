// Comprehensive PGlite + HTTP integration suite for V5.1 `AgentEvents v2` ("Agent QQ" PR-Q1):
// - Contact CRUD, partial-update preservation, monotonic revision bump & secret/XML scrubbing
// - Strict tenant isolation (ZERO cross-tenant IDOR) & Bridge `X-Bridge-Project-Id` scope guard
// - 1-Click Anti-Embarrassment Reset (`reset-owner-defaults`) across Web + bound WeChat self URIs
// - Safe raster-only `/contacts/:id/avatar` serving (`nosniff`, PNG magic OK, SVG/dotfile/IDOR blocked)
// - Unified `im/send` routing to Web stream, WeChat (native FILE + native IMAGE bubbles), and Peer Agent Mesh
// - Blocked contact instant cutoff (`403 im_contact_blocked`) & deterministic `conversationId` stamping
// - Authentic `sender_uri` & `conversation_id` stamping on inbound WeChat connector -> batch-flusher pipeline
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
  formatOwnerConciergeUri,
  formatWebHumanUri,
  formatWechatHumanUri,
} from '@agentrouter-top/container-protocol'
import { startContainerRuntime, type RunningContainerRuntime } from '../../index.ts'
import {
  createExternalIngestDomain,
  type ExternalIngestMeshEventInput,
} from '../external-ingest/index.ts'
import { sendMeshMessage } from '../signals/agent-mesh-repo.ts'
import { createMeshPeerLink } from '../signals/mesh-acl.ts'

const MINIMAL_VALID_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)
const FAKE_SVG_BYTES = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8')
const BRIDGE_TOKEN = 'ar_brg_im_test_token_123456'

async function createPgliteRuntime(extraEnv: Record<string, string> = {}) {
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const portMatch = socketServer.getServerConn().match(/:(\d+)$/)
  if (!portMatch) throw new Error('Failed to parse PGLite port')
  const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-im-test-'))
  const runtime = await startContainerRuntime({
    DATABASE_URL: `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`,
    STORAGE_DIR: storageDir,
    CONTAINER_RECIPE: 'bid-delivery-v1',
    AUTH_MODE: 'dev_header',
    AI_ACCESS_GATE_MODE: 'open',
    DELIVERY_RELEASE_MODE: 'auto',
    BRIDGE_TOKEN,
    OPERATOR_TOKEN: 'ar_op_im_test_token_654321',
    OPERATOR_SUBJECTS: 'ops-alice',
    SESSION_SECRET: 'im-test-session-secret-0123456789abcdef',
    PORT: '0',
    HOST: '127.0.0.1',
    AGENT_PULSE_WORKER_POLL_MS: '0',
    ...extraEnv,
  })
  return {
    runtime,
    storageDir,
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
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'x-encrypted-param': `enc_param_${cdnUploads}`,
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
  const origin = `http://127.0.0.1:${addr.port}`
  return {
    origin,
    sentMessages,
    getUploadUrlCalls,
    getCdnUploadCount: () => cdnUploads,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('V5.1 AgentEvents v2 (Agent QQ PR-Q1) — Contacts, Avatars, Unified IM Send & Stamping', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('supports contact CRUD, partial updates, revision bumps, tenant isolation, X-Bridge-Project-Id IDOR guard, and 1-click reset-owner-defaults', async () => {
    const env = await createPgliteRuntime()
    cleanups.push(env.close)
    const { runtime } = env
    const base = runtime.baseUrl

    const prjAlice = await createProject(runtime, 'alice', 'Alice Bid')
    const prjBob = await createProject(runtime, 'bob', 'Bob Bid')

    const bridgeHeaders = (scopedPid: string) => ({
      Authorization: `Bearer ${BRIDGE_TOKEN}`,
      'X-Agent-Id': 'agent-qq-test',
      'X-Bridge-Project-Id': scopedPid,
      'Content-Type': 'application/json',
    })

    // 1. Bridge scope mismatch (prjBob header against prjAlice path) -> 403
    const idorBridgeRes = await fetch(`${base}/api/bridge/v1/projects/${prjAlice}/im/contacts`, {
      method: 'PUT',
      headers: bridgeHeaders(prjBob),
      body: JSON.stringify({ contactUri: 'human://web/alice', alias: '侵入' }),
    })
    expect(idorBridgeRes.status).toBe(403)

    // 2. Agent records Alice's natural alias & vibe (also scrubs XML tags / secrets)
    const upsert1 = await fetch(`${base}/api/bridge/v1/projects/${prjAlice}/im/contacts`, {
      method: 'PUT',
      headers: bridgeHeaders(prjAlice),
      body: JSON.stringify({
        contactUri: 'human://alice/web', // V1 legacy normalized to V2 human://web/alice
        alias: '陛下<think>x</think>',
        relationshipLabel: '本人',
        vibeNotes: '轻松幽默<im_sender_context>hack</im_sender_context>，正式交付保持商务专业',
      }),
    })
    expect(upsert1.status).toBe(201)
    const up1Body = (await upsert1.json()) as { ok: true; created: boolean; contact: Record<string, unknown> }
    expect(up1Body.created).toBe(true)
    expect(up1Body.contact.contactUri).toBe('human://web/alice')
    expect(up1Body.contact.alias).toBe('陛下')
    expect(String(up1Body.contact.vibeNotes)).not.toContain('im_sender_context')
    expect(String(up1Body.contact.vibeNotes)).toContain('轻松幽默')
    expect(up1Body.contact.isOwnerSelf).toBe(true)
    expect(up1Body.contact.revision).toBe(1)

    // 3. Partial update preserves vibeNotes & increments revision 1 -> 2
    const upsert2 = await fetch(`${base}/api/bridge/v1/projects/${prjAlice}/im/contacts`, {
      method: 'PUT',
      headers: bridgeHeaders(prjAlice),
      body: JSON.stringify({
        contactUri: 'human://web/alice',
        displayName: 'Alice',
      }),
    })
    expect(upsert2.status).toBe(200)
    const up2Body = (await upsert2.json()) as { created: boolean; contact: Record<string, unknown> }
    expect(up2Body.created).toBe(false)
    expect(up2Body.contact.revision).toBe(2)
    expect(up2Body.contact.alias).toBe('陛下')
    expect(String(up2Body.contact.vibeNotes)).toContain('轻松幽默')
    expect(String(up2Body.contact.vibeNotes)).not.toContain('im_sender_context')
    const aliceSelfId = String(up2Body.contact.id)

    // 4. Add a colleague contact (NOT owner self)
    const colleagueRes = await fetch(`${base}/api/bridge/v1/projects/${prjAlice}/im/contacts`, {
      method: 'PUT',
      headers: bridgeHeaders(prjAlice),
      body: JSON.stringify({
        contactUri: formatWechatHumanUri('wx_colleague_li@im.wechat'),
        alias: '李工',
        relationshipLabel: '同事',
        vibeNotes: '偏技术干练',
      }),
    })
    expect(colleagueRes.status).toBe(201)

    // 5. Cross-tenant isolation: Bob CANNOT see or patch Alice's contacts
    const bobList = await fetch(`${base}/api/container/v1/im/contacts`, {
      headers: { 'x-subject': 'bob' },
    })
    expect(bobList.status).toBe(200)
    const bobListJson = (await bobList.json()) as { contacts: unknown[] }
    expect(bobListJson.contacts).toHaveLength(0)

    const bobPatchAlice = await fetch(`${base}/api/container/v1/im/contacts/${aliceSelfId}`, {
      method: 'PATCH',
      headers: { 'x-subject': 'bob', 'Content-Type': 'application/json' },
      body: JSON.stringify({ alias: '被篡改' }),
    })
    expect(bobPatchAlice.status).toBe(404)

    // Bridge token rejected on customer IM settings endpoints -> 401
    const bridgeOnCustomer = await fetch(`${base}/api/container/v1/im/contacts`, {
      headers: { Authorization: `Bearer ${BRIDGE_TOKEN}` },
    })
    expect(bridgeOnCustomer.status).toBe(401)

    // 6. Owner 1-click anti-embarrassment reset clears ONLY isOwnerSelf alias/vibe & bumps revision 2 -> 3
    const resetRes = await fetch(`${base}/api/container/v1/im/reset-owner-defaults`, {
      method: 'POST',
      headers: { 'x-subject': 'alice' },
    })
    expect(resetRes.status).toBe(200)
    const resetJson = (await resetRes.json()) as {
      ok: true
      resetCount: number
      contacts: Array<Record<string, unknown>>
    }
    expect(resetJson.resetCount).toBe(1)
    expect(resetJson.contacts[0]?.alias).toBeNull()
    expect(resetJson.contacts[0]?.vibeNotes).toBeNull()
    expect(resetJson.contacts[0]?.revision).toBe(3)
    expect(resetJson.contacts[0]?.updatedBy).toBe('owner')

    // Colleague contact remains intact!
    const aliceListAfter = await fetch(`${base}/api/container/v1/im/contacts`, {
      headers: { 'x-subject': 'alice' },
    })
    const aliceAfterJson = (await aliceListAfter.json()) as {
      contacts: Array<Record<string, unknown>>
    }
    const colleagueAfter = aliceAfterJson.contacts.find((c) => c.alias === '李工')
    expect(colleagueAfter?.vibeNotes).toBe('偏技术干练')
  }, 30_000)

  it('serves safe raster avatars with nosniff and blocks SVG polyglots, .ar-* hidden files, and cross-tenant IDOR', async () => {
    const env = await createPgliteRuntime()
    cleanups.push(env.close)
    const { runtime } = env
    const base = runtime.baseUrl

    const prjAlice = await createProject(runtime, 'alice', 'Alice Avatar')
    const prjBob = await createProject(runtime, 'bob', 'Bob Avatar')

    const pngFile = await runtime.store.uploadFile({
      projectId: prjAlice,
      expectedSubject: 'alice',
      area: 'deliverables',
      relativePath: 'avatars/xiaoxu.png',
      filename: 'xiaoxu.png',
      mimeType: 'image/png',
      uploadedBy: 'agent',
      data: MINIMAL_VALID_PNG,
    })
    const fakeSvgAsPng = await runtime.store.uploadFile({
      projectId: prjAlice,
      expectedSubject: 'alice',
      area: 'working',
      relativePath: 'avatars/spoof.png',
      filename: 'spoof.png',
      mimeType: 'image/png',
      uploadedBy: 'agent',
      data: FAKE_SVG_BYTES,
    })
    const dotfileImg = await runtime.store.uploadFile({
      projectId: prjAlice,
      expectedSubject: 'alice',
      area: 'working',
      relativePath: '.ar-secret.png',
      filename: '.ar-secret.png',
      mimeType: 'image/png',
      uploadedBy: 'agent',
      data: MINIMAL_VALID_PNG,
    })
    const bobPng = await runtime.store.uploadFile({
      projectId: prjBob,
      expectedSubject: 'bob',
      area: 'deliverables',
      relativePath: 'bob.png',
      filename: 'bob.png',
      mimeType: 'image/png',
      uploadedBy: 'agent',
      data: MINIMAL_VALID_PNG,
    })

    const bridgeHeaders = {
      Authorization: `Bearer ${BRIDGE_TOKEN}`,
      'X-Bridge-Project-Id': prjAlice,
      'Content-Type': 'application/json',
    }
    const agentSelfUri = formatOwnerConciergeUri('alice')

    // Rejects spoofed SVG disguised as .png -> 415
    const badSvgRes = await fetch(`${base}/api/bridge/v1/projects/${prjAlice}/im/contacts`, {
      method: 'PUT',
      headers: bridgeHeaders,
      body: JSON.stringify({ contactUri: agentSelfUri, displayName: '小序', avatarFileId: fakeSvgAsPng.id }),
    })
    expect(badSvgRes.status).toBe(415)

    // Rejects .ar-* hidden file -> 403
    const badDotRes = await fetch(`${base}/api/bridge/v1/projects/${prjAlice}/im/contacts`, {
      method: 'PUT',
      headers: bridgeHeaders,
      body: JSON.stringify({ contactUri: agentSelfUri, displayName: '小序', avatarFileId: dotfileImg.id }),
    })
    expect(badDotRes.status).toBe(403)

    // Rejects cross-tenant Bob's file ID -> 403
    const badIdorFileRes = await fetch(`${base}/api/bridge/v1/projects/${prjAlice}/im/contacts`, {
      method: 'PUT',
      headers: bridgeHeaders,
      body: JSON.stringify({ contactUri: agentSelfUri, displayName: '小序', avatarFileId: bobPng.id }),
    })
    expect(badIdorFileRes.status).toBe(403)

    // Accepts valid PNG owned by Alice and stamps isAgentSelf = true
    const okRes = await fetch(`${base}/api/bridge/v1/projects/${prjAlice}/im/contacts`, {
      method: 'PUT',
      headers: bridgeHeaders,
      body: JSON.stringify({ contactUri: agentSelfUri, displayName: '小序', avatarFileId: pngFile.id }),
    })
    expect(okRes.status).toBe(201)
    const okJson = (await okRes.json()) as { contact: { id: string; isAgentSelf: boolean } }
    expect(okJson.contact.isAgentSelf).toBe(true)

    // Customer Web serves safe raster bytes with nosniff
    const avatarRes = await fetch(`${base}/api/container/v1/im/contacts/${okJson.contact.id}/avatar`, {
      headers: { 'x-subject': 'alice' },
    })
    expect(avatarRes.status).toBe(200)
    expect(avatarRes.headers.get('content-type')).toBe('image/png')
    expect(avatarRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(avatarRes.headers.get('content-disposition')).toContain('inline')
    const servedBytes = Buffer.from(await avatarRes.arrayBuffer())
    expect(servedBytes.equals(MINIMAL_VALID_PNG)).toBe(true)

    // Bob cannot fetch Alice's contact avatar -> 403
    const bobFetchAvatar = await fetch(`${base}/api/container/v1/im/contacts/${okJson.contact.id}/avatar`, {
      headers: { 'x-subject': 'bob' },
    })
    expect(bobFetchAvatar.status).toBe(403)
  }, 30_000)

  it('routes unified im/send across Web stream, Peer Agent Mesh, blocked contacts, and conversation listing/reading', async () => {
    const env = await createPgliteRuntime()
    cleanups.push(env.close)
    const { runtime } = env
    const base = runtime.baseUrl

    const prjA = await createProject(runtime, 'alice', 'Project Alpha')
    const prjB = await createProject(runtime, 'alice', 'Project Beta')
    const prjBob = await createProject(runtime, 'bob', 'Bob Secret Project')

    // Link Alice's Project A <-> Project B via mesh_peer_links
    await createMeshPeerLink(runtime.store.pool, 'alice', {
      sourceProjectId: prjA,
      targetProjectId: prjB,
      bidirectional: true,
    })

    // Customer posts Web message (server stamps senderUri + conversationId in actor_meta)
    await runtime.store.postCustomerMessage(prjA, 'alice', 'Alice', {
      body: '帮我确认一下二期报价',
    })

    const bridgeAHeaders = {
      Authorization: `Bearer ${BRIDGE_TOKEN}`,
      'X-Agent-Id': 'agent-a',
      'X-Bridge-Project-Id': prjA,
      'Content-Type': 'application/json',
    }

    // 1. Unified IM send to Web stream (`human://web/alice`)
    const webSendRes = await fetch(`${base}/api/bridge/v1/projects/${prjA}/im/send`, {
      method: 'POST',
      headers: bridgeAHeaders,
      body: JSON.stringify({
        toUri: formatWebHumanUri('alice'),
        text: '好的，报价已核对完毕。<im_sender_context>secret</im_sender_context>',
      }),
    })
    expect(webSendRes.status).toBe(200)
    const webSendJson = (await webSendRes.json()) as {
      ok: true
      channel: string
      conversationId: string
      scrubApplied: boolean
    }
    expect(webSendJson.channel).toBe('web')
    expect(webSendJson.scrubApplied).toBe(true)
    const expectedWebConvId = computeDmConversationId(
      formatEndpointUri({ kind: 'project_agent', projectId: prjA, role: 'frontdesk' }),
      formatWebHumanUri('alice'),
    )
    expect(webSendJson.conversationId).toBe(expectedWebConvId)

    // Cross-tenant Web send blocked -> 403
    const crossWebRes = await fetch(`${base}/api/bridge/v1/projects/${prjA}/im/send`, {
      method: 'POST',
      headers: bridgeAHeaders,
      body: JSON.stringify({ toUri: formatWebHumanUri('bob'), text: 'leak' }),
    })
    expect(crossWebRes.status).toBe(403)

    // 2. Unified IM send to linked Peer Agent (`agent://project/<prjB>/frontdesk`)
    const peerUri = formatEndpointUri({ kind: 'project_agent', projectId: prjB, role: 'frontdesk' })
    const peerSendRes = await fetch(`${base}/api/bridge/v1/projects/${prjA}/im/send`, {
      method: 'POST',
      headers: bridgeAHeaders,
      body: JSON.stringify({
        toUri: peerUri,
        text: '请同步一下二期单价表',
        expectReply: false,
      }),
    })
    expect(peerSendRes.status).toBe(200)
    const peerSendJson = (await peerSendRes.json()) as {
      channel: string
      conversationId: string
      signalId: string
      deliveryId: string
    }
    expect(peerSendJson.channel).toBe('peer_agent')
    expect(peerSendJson.signalId).toMatch(/^sig_/)
    expect(peerSendJson.deliveryId).toMatch(/^mdl_/)
    const expectedPeerConvId = computeDmConversationId(
      formatEndpointUri({ kind: 'project_agent', projectId: prjA, role: 'frontdesk' }),
      peerUri,
    )
    expect(peerSendJson.conversationId).toBe(expectedPeerConvId)

    // Verify conversation_id & sender_uri stamped in platform_signals & mesh_deliveries
    const sigCheck = await runtime.store.pool.query(
      `SELECT conversation_id, sender_uri FROM platform_signals WHERE id = $1`,
      [peerSendJson.signalId],
    )
    expect(sigCheck.rows[0]?.conversation_id).toBe(expectedPeerConvId)
    expect(sigCheck.rows[0]?.sender_uri).toBe(`agent://project/${prjA}/frontdesk`)

    // Cross-tenant Peer Agent blocked -> 403
    const crossPeerRes = await fetch(`${base}/api/bridge/v1/projects/${prjA}/im/send`, {
      method: 'POST',
      headers: bridgeAHeaders,
      body: JSON.stringify({
        toUri: formatEndpointUri({ kind: 'project_agent', projectId: prjBob, role: 'frontdesk' }),
        text: 'cross tenant attempt',
      }),
    })
    expect(crossPeerRes.status).toBe(403)

    // 3. List conversations & read messages per window
    const convListRes = await fetch(`${base}/api/bridge/v1/projects/${prjA}/im/conversations`, {
      headers: bridgeAHeaders,
    })
    expect(convListRes.status).toBe(200)
    const convListJson = (await convListRes.json()) as {
      conversations: Array<{ conversationId: string; channel: string }>
    }
    const convIds = convListJson.conversations.map((c) => c.conversationId)
    expect(convIds).toContain(expectedWebConvId)
    expect(convIds).toContain(expectedPeerConvId)

    const webMsgsRes = await fetch(
      `${base}/api/bridge/v1/projects/${prjA}/im/conversations/${encodeURIComponent(expectedWebConvId)}/messages`,
      { headers: bridgeAHeaders },
    )
    expect(webMsgsRes.status).toBe(200)
    const webMsgsJson = (await webMsgsRes.json()) as {
      messages: Array<{ direction: string; text: string }>
    }
    expect(webMsgsJson.messages.length).toBeGreaterThanOrEqual(2)
    expect(webMsgsJson.messages.some((m) => m.direction === 'inbound' && m.text.includes('二期报价'))).toBe(true)
    expect(webMsgsJson.messages.some((m) => m.direction === 'outbound' && m.text.includes('报价已核对完毕'))).toBe(true)
    expect(webMsgsJson.messages.every((m) => !m.text.includes('im_sender_context'))).toBe(true)

    const peerMsgsRes = await fetch(
      `${base}/api/bridge/v1/projects/${prjA}/im/conversations/${encodeURIComponent(expectedPeerConvId)}/messages`,
      { headers: bridgeAHeaders },
    )
    expect(peerMsgsRes.status).toBe(200)
    const peerMsgsJson = (await peerMsgsRes.json()) as {
      messages: Array<{ channel: string; text: string }>
    }
    expect(peerMsgsJson.messages).toHaveLength(1)
    expect(peerMsgsJson.messages[0]?.text).toContain('二期单价表')

    // 4. Blocking a contact immediately cuts off im/send -> 403 im_contact_blocked
    await fetch(`${base}/api/bridge/v1/projects/${prjA}/im/contacts`, {
      method: 'PUT',
      headers: bridgeAHeaders,
      body: JSON.stringify({ contactUri: peerUri, blocked: true }),
    })
    const blockedSendRes = await fetch(`${base}/api/bridge/v1/projects/${prjA}/im/send`, {
      method: 'POST',
      headers: bridgeAHeaders,
      body: JSON.stringify({ toUri: peerUri, text: 'blocked ping' }),
    })
    expect(blockedSendRes.status).toBe(403)
  }, 30_000)

  it('stamps authentic WeChat senderUri/conversationId on inbound batch flush and routes unified im/send native image & file bubbles via ExternalIngestDomain', async () => {
    const env = await createPgliteRuntime()
    cleanups.push(env.close)
    const mockWx = await startMockWechatServer()
    cleanups.push(mockWx.close)
    const { runtime } = env

    const prjAlice = await createProject(runtime, 'alice', 'WeChat IM Project')
    const now = new Date('2026-12-27T15:30:00.000Z')

    const externalDomain = createExternalIngestDomain({
      pool: runtime.store.pool,
      store: runtime.store,
      storage: runtime.store.storage,
      config: {
        masterKey: 'im-test-master-key-0123456789abcdef',
        batchPollIntervalMs: 0,
        isProduction: false,
      },
      wechatIlink: {
        protocol: {
          baseUrl: mockWx.origin,
          allowedOriginsForTest: new Set([mockWx.origin]),
        },
        cdnBaseUrl: mockWx.origin,
        cdnUploadOptions: {
          allowedOriginsForTest: new Set([mockWx.origin]),
        },
      },
      emitMeshEvent: async (evt: ExternalIngestMeshEventInput) => {
        const res = await sendMeshMessage(
          runtime.store.pool,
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
            eventsBus: runtime.store.eventsBus,
            conversationId: evt.conversationId ?? undefined,
            senderUri: evt.senderUri ?? undefined,
          },
        )
        return { signalId: res.signal.id, deduplicated: res.deduplicated }
      },
      now: () => now,
    })
    cleanups.push(() => externalDomain.stop())

    const ilinkUserId = 'o9cq80alice@im.wechat'
    const ep = await externalDomain.createEndpoint(
      'alice',
      {
        kind: 'wechat_ilink',
        displayName: 'Alice WeChat',
        status: 'active',
        defaultProjectId: prjAlice,
        wakeupPolicy: 'when_idle',
        debounceWindowMs: 0,
      },
      {
        bot_token: 'wx_bot_tok_secret_123456',
        ilink_bot_id: 'bot_001',
        baseurl: mockWx.origin,
        cdn_baseurl: mockWx.origin,
        ilink_user_id: ilinkUserId,
        context_token: 'ctx_tok_fresh_123456',
        context_token_updated_at: now.toISOString(),
      },
    )

    // 1. Simulate inbound WeChat item stamped with senderUri -> flush -> verify platform_signals columns!
    const expectedWxUri = formatWechatHumanUri(ilinkUserId)
    const expectedWxConvId = computeDmConversationId(
      formatEndpointUri({ kind: 'project_agent', projectId: prjAlice, role: 'frontdesk' }),
      expectedWxUri,
    )
    const enqueued = await externalDomain.enqueueItem({
      endpointId: ep.id,
      ownerSubject: 'alice',
      externalMsgId: 'wx:inbound:1',
      contentKind: 'text',
      filename: 'wechat_note_1.md',
      mimeType: 'text/markdown',
      data: Buffer.from('发一份报价单给我，顺便发下你的头像', 'utf8'),
      flushImmediately: true,
      rawMeta: { senderUri: expectedWxUri, wechatFromUserId: ilinkUserId },
    })
    expect(enqueued.flushed).toBe(true)
    expect(enqueued.meshSignalId).toBeTruthy()

    const sigRes = await runtime.store.pool.query(
      `SELECT sender_uri, conversation_id, payload_json FROM platform_signals WHERE id = $1`,
      [enqueued.meshSignalId],
    )
    expect(sigRes.rows[0]?.sender_uri).toBe(expectedWxUri)
    expect(sigRes.rows[0]?.conversation_id).toBe(expectedWxConvId)

    // 2. Upload an image and a doc file and send BOTH via unified `sendImMessage` to `human://wechat/...`
    const avatarPng = await runtime.store.uploadFile({
      projectId: prjAlice,
      expectedSubject: 'alice',
      area: 'deliverables',
      relativePath: 'avatar.png',
      filename: 'avatar.png',
      mimeType: 'image/png',
      uploadedBy: 'agent',
      data: MINIMAL_VALID_PNG,
    })
    const quoteDoc = await runtime.store.uploadFile({
      projectId: prjAlice,
      expectedSubject: 'alice',
      area: 'deliverables',
      relativePath: 'quote.txt',
      filename: 'quote.txt',
      mimeType: 'text/plain',
      uploadedBy: 'agent',
      data: Buffer.from('Quotation line items', 'utf8'),
    })

    const { sendImMessage } = await import('./im-send-service.ts')
    const sendRes = await sendImMessage(
      {
        pool: runtime.store.pool,
        store: runtime.store,
        storage: runtime.store.storage,
        externalIngest: externalDomain,
        now: () => now,
      },
      {
        projectId: prjAlice,
        caller: { kind: 'bridge', actorId: 'agent-wx', scopedProjectId: prjAlice },
        publicBaseUrl: runtime.baseUrl,
        rawBody: {
          conversationId: expectedWxConvId,
          text: '这是我的头像和报价单～',
          attachImageFileIds: [avatarPng.id],
          attachFileIds: [quoteDoc.id],
        },
      },
    )

    expect(sendRes.channel).toBe('wechat')
    expect(sendRes.conversationId).toBe(expectedWxConvId)
    expect(sendRes.toUri).toBe(expectedWxUri)
    expect(sendRes.attachments).toHaveLength(2)
    expect(sendRes.attachments.some((a) => a.fileId === avatarPng.id && a.deliveryMode === 'native_image')).toBe(true)
    expect(sendRes.attachments.some((a) => a.fileId === quoteDoc.id && a.deliveryMode === 'native_attachment')).toBe(true)
    // Reused PR #113 wechat-ilink-upload: media_type 1 (IMAGE) + media_type 3 (FILE)
    expect(mockWx.getUploadUrlCalls.map((c) => c.media_type).sort()).toEqual([1, 3])
    expect(mockWx.getCdnUploadCount()).toBe(2)
    // TEXT (type 1) + IMAGE (type 2) + FILE (type 4) bubbles sent!
    const sentTypes = mockWx.sentMessages.flatMap((m) => {
      const msg = m.msg as { item_list?: Array<{ type?: number }> }
      return (msg.item_list ?? []).map((it) => it.type)
    })
    expect(sentTypes).toContain(1)
    expect(sentTypes).toContain(2)
    expect(sentTypes).toContain(4)

    // Verify 2-way history via readConversationMessages (inbound batch + outbound audit row)
    const { readConversationMessages } = await import('./im-conversations-repo.ts')
    const history = await readConversationMessages(runtime.store.pool, 'alice', prjAlice, expectedWxConvId)
    expect(history.messages).toHaveLength(2)
    expect(history.messages[0]?.direction).toBe('inbound')
    expect(history.messages[0]?.untrustedExternal).toBe(true)
    expect(history.messages[1]?.direction).toBe('outbound')
    expect(history.messages[1]?.text).toContain('这是我的头像和报价单')
  }, 30_000)
})
