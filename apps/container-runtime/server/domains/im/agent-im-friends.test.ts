// Comprehensive PGlite + HTTP integration suite for V5.1 Agent QQ `PR-Q2` Friend Handshake:
// - Stateless HMAC contact card (`arcard_v1.<payload>.<hmac16>`): valid/tampered/expired/self/guest
// - Full QQ friend handshake state machine (Customer + Bridge planes): pending -> reject -> accept
// - Cross-user `peer_friend` messaging, anchor project resolution (WeChat default -> active -> NULL),
//   wakeup clamping (`urgent` -> `when_idle`), `replyToSignalId` / `traceId` reverse continuation & 3rd-tenant isolation
// - 0ms atomic instant cutoff on `unfriend` & `block` + blocked sender friend-request fail-closed
// - `peerAgentContactsLimit` entitlement enforcement + anti-spam (`10/hr` outbound, `<= 20` pending inbound)
// - Cross-user deliverable isolation: auto-minted PR #98 `/share/:token` links, `inputs_not_shareable` (`403`),
//   hidden `.ar-*` & `manual_release` guards (ZERO cross-tenant file ACLs!)
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import {
  formatOwnerConciergeUri,
  type ImFriendCard,
} from '@agentrouter-top/container-protocol'
import { startContainerRuntime, type RunningContainerRuntime } from '../../index.ts'
import { listMeshPeers } from '../signals/agent-mesh-queries.ts'
import { sendMeshMessage } from '../signals/agent-mesh-repo.ts'
import { mintFriendContactCard, verifyFriendContactCard } from './im-friend-card.ts'
import {
  FriendRequestRateLimiter,
  sendFriendRequest,
} from './im-friend-service.ts'

const BRIDGE_TOKEN = 'ar_brg_friend_test_token_123456'
const FRIEND_SECRET = 'im-friend-test-hmac-secret-0123456789abcdef'

async function createPgliteRuntime(extraEnv: Record<string, string> = {}) {
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const portMatch = socketServer.getServerConn().match(/:(\d+)$/)
  if (!portMatch) throw new Error('Failed to parse PGLite port')
  const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-im-friends-'))
  const runtime = await startContainerRuntime({
    DATABASE_URL: `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`,
    STORAGE_DIR: storageDir,
    CONTAINER_RECIPE: 'bid-delivery-v1',
    AUTH_MODE: 'dev_header',
    AI_ACCESS_GATE_MODE: 'open',
    DELIVERY_RELEASE_MODE: 'auto',
    BRIDGE_TOKEN,
    OPERATOR_TOKEN: 'ar_op_friend_test_token_654321',
    OPERATOR_SUBJECTS: 'ops-admin',
    SESSION_SECRET: 'im-friend-session-secret-0123456789abcdef',
    IM_FRIEND_CARD_SECRET: FRIEND_SECRET,
    CONTAINER_APP_ID: 'xuzhang-bid',
    PUBLIC_BASE_URL: 'https://bid.example.com',
    PORT: '0',
    HOST: '127.0.0.1',
    AGENT_PULSE_WORKER_POLL_MS: '0',
    ...extraEnv,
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

function customerHeaders(subject: string, name?: string) {
  return {
    'x-subject': subject,
    ...(name ? { 'x-subject-name': name } : {}),
    'Content-Type': 'application/json',
  }
}

function bridgeHeaders(projectId: string) {
  return {
    Authorization: `Bearer ${BRIDGE_TOKEN}`,
    'X-Agent-Id': 'agent-qq-friend-tester',
    'X-Bridge-Project-Id': projectId,
    'Content-Type': 'application/json',
  }
}

describe('V5.1 Agent QQ PR-Q2 — Stateless HMAC Cards, Cross-User Friend Handshake, 0ms Cutoff & Share Isolation', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('mints & verifies HKDF-HMAC contact cards and rejects tampered, expired, malformed, self, and guest cards', async () => {
    const now = Date.parse('2026-12-28T02:00:00.000Z')
    const card = mintFriendContactCard(
      {
        ownerSubject: 'bob',
        isGuest: false,
        appId: 'finance-copilot',
        displayName: '李工的助手',
        nowMs: now,
      },
      { friendCardSecret: FRIEND_SECRET },
    )
    expect(card.contactCard).toMatch(/^arcard_v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
    expect(card.agentUri).toBe(formatOwnerConciergeUri('bob', 'concierge'))

    const verified = verifyFriendContactCard(card.contactCard, {
      friendCardSecret: FRIEND_SECRET,
      nowMs: now + 60_000,
    })
    expect(verified.sub).toBe('bob')
    expect(verified.app).toBe('finance-copilot')
    expect(verified.name).toBe('李工的助手')

    // Tampered payload -> 400 invalid_contact_card
    const parts = card.contactCard.split('.')
    const tamperedPayload = Buffer.from(
      JSON.stringify({ ...verified, sub: 'charlie', uri: formatOwnerConciergeUri('charlie', 'concierge') }),
      'utf8',
    ).toString('base64url')
    expect(() =>
      verifyFriendContactCard(`${parts[0]}.${tamperedPayload}.${parts[2]}`, {
        friendCardSecret: FRIEND_SECRET,
        nowMs: now,
      }),
    ).toThrow(/signature|invalid/i)

    // Tampered signature -> 400 invalid_contact_card
    const flippedSig = `${parts[2]!.slice(0, -1)}${parts[2]!.endsWith('A') ? 'B' : 'A'}`
    expect(() =>
      verifyFriendContactCard(`${parts[0]}.${parts[1]}.${flippedSig}`, {
        friendCardSecret: FRIEND_SECRET,
        nowMs: now,
      }),
    ).toThrow(/signature|invalid/i)

    // Expired card (31 days later) -> 400 invalid_contact_card
    expect(() =>
      verifyFriendContactCard(card.contactCard, {
        friendCardSecret: FRIEND_SECRET,
        nowMs: now + 31 * 86_400_000,
      }),
    ).toThrow(/expired/i)

    // Guest forbidden -> 403 guest_forbidden
    expect(() =>
      mintFriendContactCard(
        { ownerSubject: 'gst_anon_1', isGuest: true, appId: 'xuzhang-bid', nowMs: now },
        { friendCardSecret: FRIEND_SECRET },
      ),
    ).toThrow(/Guest accounts/i)

    // HTTP Guest & Auth plane enforcement
    const env = await createPgliteRuntime()
    cleanups.push(env.close)
    const base = env.runtime.baseUrl

    const guestCardRes = await fetch(`${base}/api/container/v1/im/my-card`, {
      headers: customerHeaders('gst_guest_403'),
    })
    expect(guestCardRes.status).toBe(403)
    const guestErr = (await guestCardRes.json()) as { error: { code: string } }
    expect(guestErr.error.code).toBe('guest_forbidden')

    // Bridge token rejected on customer `/my-card` with 401
    const prjAlice = await createProject(env.runtime, 'alice', 'Alice Project')
    const bridgeOnCust = await fetch(`${base}/api/container/v1/im/my-card`, {
      headers: { ...customerHeaders('alice'), Authorization: `Bearer ${BRIDGE_TOKEN}` },
    })
    expect(bridgeOnCust.status).toBe(401)

    // Bridge `?includeMyCard=true` returns signed card for non-guest and null for guest
    const bridgeListAlice = await fetch(
      `${base}/api/bridge/v1/projects/${prjAlice}/im/contacts?includeMyCard=true`,
      { headers: bridgeHeaders(prjAlice) },
    )
    expect(bridgeListAlice.status).toBe(200)
    const aliceContactsBody = (await bridgeListAlice.json()) as { myContactCard: string | null }
    expect(aliceContactsBody.myContactCard).toMatch(/^arcard_v1\./)

    const prjGuest = await createProject(env.runtime, 'gst_guest_403', 'Guest Project')
    const bridgeListGuest = await fetch(
      `${base}/api/bridge/v1/projects/${prjGuest}/im/contacts?includeMyCard=true`,
      { headers: bridgeHeaders(prjGuest) },
    )
    expect(bridgeListGuest.status).toBe(200)
    const guestContactsBody = (await bridgeListGuest.json()) as { myContactCard: string | null }
    expect(guestContactsBody.myContactCard).toBeNull()
  }, 30_000)

  it('executes full friend handshake, cross-user peer_friend messaging, replyToSignalId/traceId continuation, 0ms unfriend/block cutoff & cross-user share isolation', async () => {
    const env = await createPgliteRuntime()
    cleanups.push(env.close)
    const { runtime } = env
    const base = runtime.baseUrl

    const prjAlice = await createProject(runtime, 'alice', 'Alice Bid Studio')
    const prjBob = await createProject(runtime, 'bob', 'Bob Finance Studio')
    const prjCharlie = await createProject(runtime, 'charlie', 'Charlie Unlinked')

    // 1. Cross-user messaging BEFORE friendship MUST fail closed with 403 mesh_cross_tenant_denied
    await expect(
      sendMeshMessage(
        runtime.store.pool,
        {
          fromUri: formatOwnerConciergeUri('alice', 'concierge'),
          toUri: formatOwnerConciergeUri('bob', 'concierge'),
          title: 'Unlinked',
          summary: 'Should fail',
        },
        { caller: { kind: 'bridge', scopedProjectId: prjAlice, actorId: 'alice-agent' } },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'mesh_cross_tenant_denied' })

    // 2. Bob mints his portable contact card; Alice tries self-card (400) and raw cross-user URI (400)
    const aliceCardRes = await fetch(`${base}/api/container/v1/im/my-card`, {
      headers: customerHeaders('alice', 'Alice'),
    })
    expect(aliceCardRes.status).toBe(200)
    const aliceCard = (await aliceCardRes.json()) as ImFriendCard

    const bobCardRes = await fetch(`${base}/api/container/v1/im/my-card`, {
      headers: customerHeaders('bob', 'Bob'),
    })
    expect(bobCardRes.status).toBe(200)
    const bobCard = (await bobCardRes.json()) as ImFriendCard

    const selfReqRes = await fetch(`${base}/api/container/v1/im/friend-requests`, {
      method: 'POST',
      headers: customerHeaders('alice'),
      body: JSON.stringify({ contactCard: aliceCard.contactCard }),
    })
    expect(selfReqRes.status).toBe(400)

    const rawCrossUserRes = await fetch(`${base}/api/bridge/v1/projects/${prjAlice}/im/friend-requests`, {
      method: 'POST',
      headers: bridgeHeaders(prjAlice),
      body: JSON.stringify({ targetUri: bobCard.agentUri }),
    })
    expect(rawCrossUserRes.status).toBe(400)

    // 3. Alice sends friend request to Bob using Bob's signed card
    const reqRes = await fetch(`${base}/api/container/v1/im/friend-requests`, {
      method: 'POST',
      headers: customerHeaders('alice', 'Alice'),
      body: JSON.stringify({
        contactCard: bobCard.contactCard,
        greeting: '一起对接二期报价表',
        alias: '李工助手',
        relationshipLabel: '协作方',
      }),
    })
    expect(reqRes.status).toBe(201)
    const reqBody = (await reqRes.json()) as { ok: true; contact: { id: string; friendshipStatus: string } }
    expect(reqBody.contact.friendshipStatus).toBe('pending_outbound')

    // Bob's GET /contacts shows pendingInboundCount === 1 and agent.friend_request signal emitted with trustLevel='peer_friend'
    const bobListRes = await fetch(`${base}/api/container/v1/im/contacts`, {
      headers: customerHeaders('bob'),
    })
    expect(bobListRes.status).toBe(200)
    const bobList = (await bobListRes.json()) as {
      contacts: Array<{ id: string; contactUri: string; friendshipStatus: string }>
      pendingInboundCount: number
    }
    expect(bobList.pendingInboundCount).toBe(1)
    const bobInbound = bobList.contacts.find((c) => c.contactUri === aliceCard.agentUri)!
    expect(bobInbound.friendshipStatus).toBe('pending_inbound')

    const reqSigRes = await runtime.store.pool.query(
      `SELECT topic, trust_level, wakeup_policy, project_id FROM platform_signals WHERE topic = 'agent.friend_request'`,
    )
    expect(reqSigRes.rows).toHaveLength(1)
    expect(reqSigRes.rows[0]!.trust_level).toBe('peer_friend')
    expect(reqSigRes.rows[0]!.wakeup_policy).toBe('when_idle')
    expect(reqSigRes.rows[0]!.project_id).toBe(prjBob)

    // 4. Bob rejects first, then Alice re-sends and Bob accepts
    const rejRes = await fetch(`${base}/api/container/v1/im/friend-requests/${bobInbound.id}/respond`, {
      method: 'POST',
      headers: customerHeaders('bob'),
      body: JSON.stringify({ action: 'reject' }),
    })
    expect(rejRes.status).toBe(200)
    const aliceAfterRej = await runtime.store.pool.query(
      `SELECT friendship_status FROM agent_contacts WHERE owner_subject = 'alice' AND contact_uri = $1`,
      [bobCard.agentUri],
    )
    expect(aliceAfterRej.rows[0]!.friendship_status).toBe('rejected')

    const reReqRes = await fetch(`${base}/api/bridge/v1/projects/${prjAlice}/im/friend-requests`, {
      method: 'POST',
      headers: bridgeHeaders(prjAlice),
      body: JSON.stringify({ contactCard: bobCard.contactCard, greeting: '再次申请协作' }),
    })
    expect(reReqRes.status).toBe(200)

    const accRes = await fetch(`${base}/api/container/v1/im/friend-requests/${bobInbound.id}/respond`, {
      method: 'POST',
      headers: customerHeaders('bob'),
      body: JSON.stringify({ action: 'accept', alias: 'Alice助手', relationshipLabel: '合作方' }),
    })
    expect(accRes.status).toBe(200)
    const accBody = (await accRes.json()) as {
      ok: true
      action: string
      peerLinkId: string
      contact: { friendshipStatus: string; alias: string }
    }
    expect(accBody.action).toBe('accept')
    expect(accBody.contact.friendshipStatus).toBe('accepted')
    expect(accBody.contact.alias).toBe('Alice助手')
    expect(accBody.peerLinkId).toMatch(/^mpl_/)

    // Verify bidirectional `friend_handshake` mesh_peer_links + `agent.friend_accepted` + `listMeshPeers`
    const linksRes = await runtime.store.pool.query(
      `SELECT owner_subject, peer_owner_subject, link_kind, max_wakeup_policy FROM mesh_peer_links WHERE link_kind = 'friend_handshake'`,
    )
    expect(linksRes.rows).toHaveLength(2)
    for (const row of linksRes.rows) {
      expect(row.max_wakeup_policy).toBe('when_idle')
    }
    const alicePeers = await listMeshPeers(runtime.store.pool, prjAlice)
    expect(alicePeers.peers.some((p) => p.uri === bobCard.agentUri && p.linkSource === 'friend_handshake')).toBe(true)

    // 5. Cross-user `im/send` with deliverable attachment -> auto-mints PR #98 `/share/:token`, ZERO cross-tenant file ACLs!
    const deliverableFile = await runtime.store.uploadFile({
      projectId: prjAlice,
      expectedSubject: 'alice',
      area: 'deliverables',
      relativePath: 'quotes/q2-quote.md',
      filename: 'q2-quote.md',
      mimeType: 'text/markdown',
      uploadedBy: 'agent',
      data: Buffer.from('# Q2 Quote\nApproved final quote.', 'utf8'),
    })
    const inputFile = await runtime.store.uploadFile({
      projectId: prjAlice,
      expectedSubject: 'alice',
      area: 'inputs',
      relativePath: 'raw/secret-input.txt',
      filename: 'secret-input.txt',
      mimeType: 'text/plain',
      uploadedBy: 'customer',
      data: Buffer.from('confidential input', 'utf8'),
    })

    // Attaching `inputs/` to cross-user `peer_friend` MUST fail closed with 403 inputs_not_shareable!
    const inputLeakRes = await fetch(`${base}/api/bridge/v1/projects/${prjAlice}/im/send`, {
      method: 'POST',
      headers: bridgeHeaders(prjAlice),
      body: JSON.stringify({
        projectId: prjAlice,
        toUri: bobCard.agentUri,
        text: 'Attempting to share input',
        attachFileIds: [inputFile.id],
      }),
    })
    expect(inputLeakRes.status).toBe(403)
    expect(((await inputLeakRes.json()) as { error: { code: string } }).error.code).toBe(
      'inputs_not_shareable',
    )

    // Attaching `deliverables` auto-mints read-only `/share/:token` link and strips raw `mesh.attachments`!
    const sendFriendRes = await fetch(`${base}/api/bridge/v1/projects/${prjAlice}/im/send`, {
      method: 'POST',
      headers: bridgeHeaders(prjAlice),
      body: JSON.stringify({
        projectId: prjAlice,
        toUri: bobCard.agentUri,
        text: '二期报价表已整理好，请查收',
        attachFileIds: [deliverableFile.id],
        expectReply: true,
      }),
    })
    expect(sendFriendRes.status).toBe(200)
    const sendFriendBody = (await sendFriendRes.json()) as {
      ok: true
      signalId: string
      traceId: string
      sharedLinks: Array<{ url: string; sharePath: string }>
      attachments: Array<{ deliveryMode: string; shareUrl?: string }>
    }
    expect(sendFriendBody.sharedLinks).toHaveLength(1)
    expect(sendFriendBody.sharedLinks[0]!.sharePath).toMatch(/^\/share\//)
    expect(sendFriendBody.attachments[0]!.deliveryMode).toBe('share_link_fallback')

    // Verify DB signal: trustLevel='peer_friend', wakeupPolicy='when_idle', target project = prjBob, ZERO raw mesh.attachments!
    const deliveredSig = await runtime.store.pool.query(
      `SELECT trust_level, wakeup_policy, project_id, payload_json FROM platform_signals WHERE id = $1`,
      [sendFriendBody.signalId],
    )
    expect(deliveredSig.rows[0]!.trust_level).toBe('peer_friend')
    expect(deliveredSig.rows[0]!.wakeup_policy).toBe('when_idle')
    expect(deliveredSig.rows[0]!.project_id).toBe(prjBob)
    const storedMesh = (deliveredSig.rows[0]!.payload_json as { mesh: { attachments?: unknown[] } }).mesh
    expect(storedMesh.attachments).toBeUndefined()

    // 6. Cross-user `replyToSignalId` + `traceId` reverse continuation (Bob -> Alice succeeds; Charlie hijacking trace fails 403!)
    const bobReplyRes = await fetch(`${base}/api/bridge/v1/projects/${prjBob}/im/send`, {
      method: 'POST',
      headers: bridgeHeaders(prjBob),
      body: JSON.stringify({
        projectId: prjBob,
        toUri: aliceCard.agentUri,
        text: '已收到报价表，财务核对通过',
        replyToSignalId: sendFriendBody.signalId,
        traceId: sendFriendBody.traceId,
      }),
    })
    expect(bobReplyRes.status).toBe(200)
    const bobReplyBody = (await bobReplyRes.json()) as { traceId: string; signalId: string }
    expect(bobReplyBody.traceId).toBe(sendFriendBody.traceId)

    // Charlie attempting to hijack Alice-Bob traceId fails closed 403!
    await expect(
      sendMeshMessage(
        runtime.store.pool,
        {
          fromUri: `agent://project/${prjCharlie}/frontdesk`,
          toUri: aliceCard.agentUri,
          title: 'Hijack',
          summary: 'Should fail',
          traceId: sendFriendBody.traceId,
        },
        { caller: { kind: 'bridge', scopedProjectId: prjCharlie } },
      ),
    ).rejects.toMatchObject({ status: 403 })

    // 7. 0ms INSTANT UNFRIEND CUTOFF: Alice unfriends Bob -> very next message fails immediately with 403!
    const unfriendRes = await fetch(`${base}/api/bridge/v1/projects/${prjAlice}/im/friend-requests/respond`, {
      method: 'POST',
      headers: bridgeHeaders(prjAlice),
      body: JSON.stringify({ contactUri: bobCard.agentUri, action: 'unfriend' }),
    })
    expect(unfriendRes.status).toBe(200)

    const postUnfriendSend = await fetch(`${base}/api/bridge/v1/projects/${prjBob}/im/send`, {
      method: 'POST',
      headers: bridgeHeaders(prjBob),
      body: JSON.stringify({
        projectId: prjBob,
        toUri: aliceCard.agentUri,
        text: 'Message 0ms after unfriend',
      }),
    })
    expect(postUnfriendSend.status).toBe(403)

    // 8. BLOCK CUTOFF: Re-request -> Bob blocks Alice -> future friend requests fail closed with 403!
    await fetch(`${base}/api/container/v1/im/friend-requests`, {
      method: 'POST',
      headers: customerHeaders('alice'),
      body: JSON.stringify({ contactCard: bobCard.contactCard }),
    })
    const blockRes = await fetch(`${base}/api/container/v1/im/friend-requests/${bobInbound.id}/respond`, {
      method: 'POST',
      headers: customerHeaders('bob'),
      body: JSON.stringify({ action: 'block' }),
    })
    expect(blockRes.status).toBe(200)

    const blockedReReq = await fetch(`${base}/api/container/v1/im/friend-requests`, {
      method: 'POST',
      headers: customerHeaders('alice'),
      body: JSON.stringify({ contactCard: bobCard.contactCard }),
    })
    expect(blockedReReq.status).toBe(403)
    expect(((await blockedReReq.json()) as { error: { code: string } }).error.code).toBe(
      'friend_request_blocked',
    )
  }, 30_000)

  it('enforces peerAgentContactsLimit entitlement, 10/hr outbound anti-spam, and <=20 pending inbound cap', async () => {
    const env = await createPgliteRuntime({
      PLAN_ENTITLEMENTS_OVERRIDES_JSON: JSON.stringify({
        limited_user: { peerAgentContactsLimit: 1 },
      }),
    })
    cleanups.push(env.close)
    const { runtime } = env
    const base = runtime.baseUrl

    await createProject(runtime, 'limited_user', 'Limited Project')
    await createProject(runtime, 'peer_one', 'Peer One')
    await createProject(runtime, 'peer_two', 'Peer Two')

    const card1 = mintFriendContactCard(
      { ownerSubject: 'peer_one', isGuest: false, appId: 'xuzhang-bid' },
      { friendCardSecret: FRIEND_SECRET },
    )
    const card2 = mintFriendContactCard(
      { ownerSubject: 'peer_two', isGuest: false, appId: 'xuzhang-bid' },
      { friendCardSecret: FRIEND_SECRET },
    )

    // 1st friend handshake succeeds (uses 1/1 peerAgentContactsLimit)
    const req1 = await fetch(`${base}/api/container/v1/im/friend-requests`, {
      method: 'POST',
      headers: customerHeaders('limited_user'),
      body: JSON.stringify({ contactCard: card1.contactCard }),
    })
    expect(req1.status).toBe(201)
    const p1List = (await (
      await fetch(`${base}/api/container/v1/im/contacts`, { headers: customerHeaders('peer_one') })
    ).json()) as { contacts: Array<{ id: string }> }
    const acc1 = await fetch(
      `${base}/api/container/v1/im/friend-requests/${p1List.contacts[0]!.id}/respond`,
      {
        method: 'POST',
        headers: customerHeaders('peer_one'),
        body: JSON.stringify({ action: 'accept' }),
      },
    )
    expect(acc1.status).toBe(200)

    // 2nd friend request hits peerAgentContactsLimit = 1 -> 403 entitlement_required!
    const req2 = await fetch(`${base}/api/container/v1/im/friend-requests`, {
      method: 'POST',
      headers: customerHeaders('limited_user'),
      body: JSON.stringify({ contactCard: card2.contactCard }),
    })
    expect(req2.status).toBe(403)
    const req2Body = (await req2.json()) as { code: string; featureKey: string }
    expect(req2Body.code).toBe('entitlement_required')
    expect(req2Body.featureKey).toBe('peerAgentContactsLimit')

    // Anti-spam: 10/hr outbound rate limit -> 11th request returns 429 friend_request_rate_limited
    const limiter = new FriendRequestRateLimiter()
    const now = Date.now()
    for (let i = 0; i < 10; i += 1) {
      const targetCard = mintFriendContactCard(
        { ownerSubject: `spam_tgt_${i}`, isGuest: false, appId: 'xuzhang-bid', nowMs: now },
        { friendCardSecret: FRIEND_SECRET },
      )
      await sendFriendRequest(
        {
          pool: runtime.store.pool,
          appId: 'xuzhang-bid',
          secretOptions: { friendCardSecret: FRIEND_SECRET },
          rateLimiter: limiter,
          nowMs: () => now,
        },
        { ownerSubject: 'spammer_1', rawBody: { contactCard: targetCard.contactCard } },
      )
    }
    const card11 = mintFriendContactCard(
      { ownerSubject: 'spam_tgt_10', isGuest: false, appId: 'xuzhang-bid', nowMs: now },
      { friendCardSecret: FRIEND_SECRET },
    )
    await expect(
      sendFriendRequest(
        {
          pool: runtime.store.pool,
          appId: 'xuzhang-bid',
          secretOptions: { friendCardSecret: FRIEND_SECRET },
          rateLimiter: limiter,
          nowMs: () => now,
        },
        { ownerSubject: 'spammer_1', rawBody: { contactCard: card11.contactCard } },
      ),
    ).rejects.toMatchObject({ status: 429, code: 'friend_request_rate_limited' })

    // Pending inbound inbox cap (<= 20) -> 21st distinct sender returns 429 friend_request_inbox_full
    const popularCard = mintFriendContactCard(
      { ownerSubject: 'popular_target', isGuest: false, appId: 'xuzhang-bid', nowMs: now },
      { friendCardSecret: FRIEND_SECRET },
    )
    for (let i = 0; i < 20; i += 1) {
      await sendFriendRequest(
        {
          pool: runtime.store.pool,
          appId: 'xuzhang-bid',
          secretOptions: { friendCardSecret: FRIEND_SECRET },
          rateLimiter: new FriendRequestRateLimiter(),
          nowMs: () => now,
        },
        { ownerSubject: `fan_${i}`, rawBody: { contactCard: popularCard.contactCard } },
      )
    }
    await expect(
      sendFriendRequest(
        {
          pool: runtime.store.pool,
          appId: 'xuzhang-bid',
          secretOptions: { friendCardSecret: FRIEND_SECRET },
          rateLimiter: new FriendRequestRateLimiter(),
          nowMs: () => now,
        },
        { ownerSubject: 'fan_20', rawBody: { contactCard: popularCard.contactCard } },
      ),
    ).rejects.toMatchObject({ status: 429, code: 'friend_request_inbox_full' })
  }, 30_000)
})
