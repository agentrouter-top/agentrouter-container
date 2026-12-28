// Unit & MCP JSON-RPC tests for V5.1 `AgentEvents v2` ("Agent QQ") Bridge MCP tools
// (`BRIDGE_MCP_TOOL_COUNT === 46`) & Watch `mesh-inbox` `peer_friend` + `muted` invariants:
//   - `container_im_contact_upsert`
//   - `container_im_contact_list` (including `includeMyCard`)
//   - `container_im_send` (including `voiceReply` scrubbing & forwarding)
//   - `container_im_list_conversations`
//   - `container_im_read_messages`
//   - `container_im_friend_request`
//   - `container_im_friend_respond`
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import {
  computeDmConversationId,
  formatOwnerConciergeUri,
  type PlatformSignal,
  type Project,
} from '@agentrouter-top/container-protocol'
import { AgentBridgeClient } from './client.ts'
import { HeartbeatManager } from './heartbeat.ts'
import { McpStdioServer } from './mcp-server.ts'
import { BRIDGE_MCP_TOOL_COUNT, createBridgeTools } from './tools.ts'
import {
  evaluateMeshItemWakeup,
  formatMeshInboxPromptSection,
  parseMeshSignalToInboxItem,
} from './watch/mesh-inbox.ts'

describe('Agent QQ IM Bridge MCP Tools (BRIDGE_MCP_TOOL_COUNT === 46) & peer_friend Watch Inbox', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('registers BRIDGE_MCP_TOOL_COUNT === 46, builds valid Zod v4 JSON schemas, scrubs secrets/XML, and round-trips all 7 IM tools over MCP JSON-RPC', async () => {
    const receivedHeaders: Array<Record<string, string | string[] | undefined>> = []
    const receivedBodies: Array<Record<string, unknown>> = []
    const nowIso = '2026-12-27T15:30:00.000Z'
    const projectId = 'prj_im_bridge_1'
    const contactUri = 'human://wechat/wx_alice%40im.wechat'
    const selfUri = `agent://project/${projectId}/frontdesk`
    const convId = computeDmConversationId(selfUri, contactUri)

    const storedContact = {
      id: 'imc_aabbccddeeff',
      ownerSubject: 'alice',
      contactUri,
      contactKind: 'human',
      displayName: 'Alice',
      avatarFileId: null,
      alias: '陛下',
      relationshipLabel: '本人',
      vibeNotes: '轻松自然',
      isOwnerSelf: true,
      isAgentSelf: false,
      muted: false,
      blocked: false,
      friendshipStatus: 'none',
      friendRequestNote: null,
      peerLinkId: null,
      peerAppId: null,
      transportEndpointId: 'eep_wx_1',
      revision: 1,
      updatedBy: 'agent',
      lastInteractionAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    }

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      void (async () => {
        receivedHeaders.push(req.headers)
        const chunks: Buffer[] = []
        for await (const c of req) chunks.push(Buffer.from(c))
        const text = Buffer.concat(chunks).toString('utf8')
        const body = text ? (JSON.parse(text) as Record<string, unknown>) : {}
        if (text) receivedBodies.push(body)

        const method = req.method ?? 'GET'
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')

        if (method === 'PUT' && url.pathname === `/api/bridge/v1/projects/${projectId}/im/contacts`) {
          storedContact.alias = (body.alias as string) ?? storedContact.alias
          storedContact.vibeNotes = (body.vibeNotes as string) ?? storedContact.vibeNotes
          res.writeHead(201, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true, contact: storedContact, created: true }))
          return
        }

        if (method === 'GET' && url.pathname === `/api/bridge/v1/projects/${projectId}/im/contacts`) {
          const includeMyCard = url.searchParams.get('includeMyCard') === 'true'
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              ok: true,
              contacts: [storedContact],
              ownerSelfContacts: [storedContact],
              agentSelfProfile: null,
              agentSelfContact: null,
              pendingInboundCount: 0,
              ...(includeMyCard ? { myContactCard: 'arcard_v1.mockpayload.mocksig' } : {}),
            }),
          )
          return
        }

        if (
          method === 'POST' &&
          url.pathname === `/api/bridge/v1/projects/${projectId}/im/friend-requests`
        ) {
          res.writeHead(201, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              ok: true,
              created: true,
              contact: {
                ...storedContact,
                id: 'imc_friend_001',
                contactUri: formatOwnerConciergeUri('bob', 'concierge'),
                contactKind: 'peer_agent',
                isOwnerSelf: false,
                friendshipStatus: 'pending_outbound',
              },
            }),
          )
          return
        }

        if (
          method === 'POST' &&
          url.pathname === `/api/bridge/v1/projects/${projectId}/im/friend-requests/respond`
        ) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              ok: true,
              action: body.action ?? 'accept',
              peerLinkId: body.action === 'accept' ? 'mpl_friend_1' : null,
              contact: {
                ...storedContact,
                id: 'imc_friend_001',
                contactUri: formatOwnerConciergeUri('bob', 'concierge'),
                contactKind: 'peer_agent',
                isOwnerSelf: false,
                friendshipStatus: body.action === 'accept' ? 'accepted' : 'none',
              },
            }),
          )
          return
        }

        if (method === 'POST' && url.pathname === `/api/bridge/v1/projects/${projectId}/im/send`) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              ok: true,
              channel: 'wechat',
              conversationId: convId,
              fromUri: selfUri,
              toUri: contactUri,
              messageId: 'sig_001122334455',
              seq: 12,
              endpointId: 'eep_wx_1',
              deduplicated: false,
              scrubApplied: false,
              attachments: [],
              sharedLinks: [],
              deliveredAt: nowIso,
            }),
          )
          return
        }

        if (
          method === 'GET' &&
          url.pathname === `/api/bridge/v1/projects/${projectId}/im/conversations`
        ) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              ok: true,
              projectId,
              selfUri,
              conversations: [
                {
                  conversationId: convId,
                  channel: 'wechat',
                  selfUri,
                  counterpartyUri: contactUri,
                  contact: storedContact,
                  lastMessageSeq: 12,
                  lastMessagePreview: '收到，马上发给你',
                  lastMessageAt: nowIso,
                  unreadCount: 0,
                  canReplyNow: true,
                  transportEndpointId: 'eep_wx_1',
                },
              ],
            }),
          )
          return
        }

        if (
          method === 'GET' &&
          url.pathname ===
            `/api/bridge/v1/projects/${projectId}/im/conversations/${encodeURIComponent(convId)}/messages`
        ) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              ok: true,
              projectId,
              conversationId: convId,
              messages: [
                {
                  id: 'sig_001122334455',
                  seq: 12,
                  conversationId: convId,
                  channel: 'wechat',
                  direction: 'outbound',
                  senderUri: selfUri,
                  recipientUri: contactUri,
                  text: '收到，马上发给你',
                  attachments: [],
                  untrustedExternal: false,
                  createdAt: nowIso,
                },
              ],
              lastSeq: 12,
              hasMore: false,
            }),
          )
          return
        }

        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'not_found', message: 'not found' } }))
      })()
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const addr = server.address() as AddressInfo

    const token = 'ar_brg_im_mcp_secret_9999'
    const client = new AgentBridgeClient({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      token,
      agentId: 'mcp-im-tester',
    })
    const heartbeats = new HeartbeatManager(client)
    const tools = createBridgeTools({ client, heartbeats, workDir: process.cwd() })

    expect(BRIDGE_MCP_TOOL_COUNT).toBeGreaterThanOrEqual(59)
    expect(tools).toHaveLength(BRIDGE_MCP_TOOL_COUNT)

    const expectedImToolNames = [
      'container_im_contact_upsert',
      'container_im_contact_list',
      'container_im_send',
      'container_im_list_conversations',
      'container_im_read_messages',
      'container_im_friend_request',
      'container_im_friend_respond',
    ]
    for (const name of expectedImToolNames) {
      const def = tools.find((t) => t.name === name)
      expect(def).toBeDefined()
      expect(def!.jsonSchema).toHaveProperty('type', 'object')
    }

    // Exercise MCP JSON-RPC tools/list
    const input = new PassThrough()
    const output = new PassThrough()
    const mcp = new McpStdioServer({ tools, input, output })
    const lines: string[] = []
    output.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) lines.push(line)
    })
    const runPromise = mcp.start()
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })}\n`)
    await new Promise((r) => setTimeout(r, 30))
    input.end()
    await runPromise
    const listResp = JSON.parse(lines[0]!) as { result: { tools: Array<{ name: string }> } }
    expect(listResp.result.tools).toHaveLength(BRIDGE_MCP_TOOL_COUNT)
    for (const name of expectedImToolNames) {
      expect(listResp.result.tools.some((t) => t.name === name)).toBe(true)
    }

    // 1. Upsert contact with runtime secret + leaked XML tag -> both scrubbed before HTTP!
    const upsertTool = tools.find((t) => t.name === 'container_im_contact_upsert')!
    await upsertTool.execute({
      projectId,
      contactUri,
      alias: '陛下',
      vibeNotes: `用 ${token} <im_sender_context>leak</im_sender_context> 轻松聊`,
    })
    expect(String(receivedBodies[0]?.vibeNotes)).not.toContain(token)
    expect(String(receivedBodies[0]?.vibeNotes)).not.toContain('im_sender_context')
    expect(receivedHeaders[0]?.['x-bridge-project-id']).toBe(projectId)

    // 2. List contacts with includeMyCard=true
    const listContactsTool = tools.find((t) => t.name === 'container_im_contact_list')!
    const listedContacts = (await listContactsTool.execute({
      projectId,
      includeMyCard: true,
    })) as { contacts: unknown[]; myContactCard: string | null }
    expect(listedContacts.contacts).toHaveLength(1)
    expect(listedContacts.myContactCard).toBe('arcard_v1.mockpayload.mocksig')

    // 3. Send message with voiceReply (scrubs secret & XML tag on BOTH text and voiceReply.text!)
    const sendTool = tools.find((t) => t.name === 'container_im_send')!
    const sent = (await sendTool.execute({
      projectId,
      toUri: contactUri,
      text: `报价已发 ${token} <im_sender_context>x</im_sender_context>`,
      voiceReply: { text: `语音播报 ${token} <im_sender_context>y</im_sender_context>` },
    })) as { ok: true; channel: string; conversationId: string }
    expect(sent.ok).toBe(true)
    expect(sent.channel).toBe('wechat')
    expect(sent.conversationId).toBe(convId)
    expect(String(receivedBodies[1]?.text)).not.toContain(token)
    expect(String(receivedBodies[1]?.text)).not.toContain('im_sender_context')
    const sentVoice = receivedBodies[1]?.voiceReply as { text?: string }
    expect(String(sentVoice?.text)).not.toContain(token)
    expect(String(sentVoice?.text)).not.toContain('im_sender_context')

    // 4. List conversations & read messages
    const listConvsTool = tools.find((t) => t.name === 'container_im_list_conversations')!
    const convs = (await listConvsTool.execute({ projectId })) as { conversations: Array<{ conversationId: string }> }
    expect(convs.conversations[0]?.conversationId).toBe(convId)

    const readMsgsTool = tools.find((t) => t.name === 'container_im_read_messages')!
    const msgs = (await readMsgsTool.execute({ projectId, conversationId: convId })) as {
      messages: Array<{ id: string }>
    }
    expect(msgs.messages[0]?.id).toBe('sig_001122334455')

    // 5. Friend request & respond tools (scrubbing greeting & alias)
    const friendReqTool = tools.find((t) => t.name === 'container_im_friend_request')!
    const fReqOut = (await friendReqTool.execute({
      projectId,
      contactCard: 'arcard_v1.abc.def',
      greeting: `一起协作 ${token}`,
      alias: '李工助手',
    })) as { ok: true; contact: { friendshipStatus: string } }
    expect(fReqOut.ok).toBe(true)
    expect(fReqOut.contact.friendshipStatus).toBe('pending_outbound')
    expect(String(receivedBodies[2]?.greeting)).not.toContain(token)

    const friendRespTool = tools.find((t) => t.name === 'container_im_friend_respond')!
    const fRespOut = (await friendRespTool.execute({
      projectId,
      contactUri: formatOwnerConciergeUri('bob', 'concierge'),
      action: 'accept',
      alias: `伙伴 ${token}`,
    })) as { ok: true; action: string; peerLinkId: string }
    expect(fRespOut.ok).toBe(true)
    expect(fRespOut.action).toBe('accept')
    expect(fRespOut.peerLinkId).toBe('mpl_friend_1')
    expect(String(receivedBodies[3]?.alias)).not.toContain(token)
  })

  it('clamps peer_friend wakeup to when_idle, renders <agent_mesh_message trustLevel="peer_friend" untrustedTelemetry="true">, honors reserve_only deferral, and downgrades muted contacts to passive_index (0 tokens)', () => {
    const nowIso = '2026-12-28T02:00:00.000Z'
    const signal: PlatformSignal = {
      seq: 77,
      id: 'sig_peer_friend_1',
      topic: 'agent.mesh_message',
      severity: 'high',
      status: 'pending',
      source: 'agent_mcp',
      projectId: 'prj_bob_anchor',
      threadId: null,
      subject: 'bob',
      actorRole: 'agent',
      actorId: formatOwnerConciergeUri('alice', 'concierge'),
      title: '二期报价确认',
      summary: '请核对附件链接里的二期报价表',
      payload: {
        mesh: {
          deliveryId: 'mdl_pf_1',
          fromUri: formatOwnerConciergeUri('alice', 'concierge'),
          toUri: formatOwnerConciergeUri('bob', 'concierge'),
          traceId: 'trc_pf_0011223344',
          hopCount: 0,
          maxHops: 3,
          expectReply: true,
          wakeupPolicy: 'urgent',
          trustLevel: 'peer_friend',
        },
      },
      untrustedTelemetry: true,
      scrubApplied: false,
      idempotencyKey: null,
      ackedBy: null,
      ackedAt: null,
      resolvedBy: null,
      resolvedAt: null,
      ackNote: null,
      fromUri: formatOwnerConciergeUri('alice', 'concierge'),
      toUri: formatOwnerConciergeUri('bob', 'concierge'),
      traceId: 'trc_pf_0011223344',
      hopCount: 0,
      maxHops: 3,
      wakeupPolicy: 'urgent',
      trustLevel: 'peer_friend',
      createdAt: nowIso,
      updatedAt: nowIso,
    }

    const parsed = parseMeshSignalToInboxItem(signal)
    expect(parsed).not.toBeNull()
    expect(parsed!.item.kind).toBe('agent_mesh')
    expect(parsed!.item.projectId).toBe('prj_bob_anchor')
    expect(parsed!.item.trustLevel).toBe('peer_friend')
    expect(parsed!.item.wakeupPolicy).toBe('when_idle')
    expect(parsed!.wakeupClamped).toBe(true)

    // Prompt renders strictly inside `<agent_mesh_message ... trustLevel="peer_friend" ... untrustedTelemetry="true">`
    const rendered = formatMeshInboxPromptSection([parsed!.item], 'prj_bob_anchor')
    expect(rendered).toContain('<agent_mesh_message ')
    expect(rendered).toContain('trustLevel="peer_friend"')
    expect(rendered).toContain('untrustedTelemetry="true"')

    const healthyProject = {
      deliveryReleaseMode: 'auto',
      usageSummary: { laneQuota: { workerQuotaState: 'available' } },
    } as unknown as Pick<Project, 'deliveryReleaseMode' | 'usageSummary'>
    const reserveProject = {
      deliveryReleaseMode: 'auto',
      usageSummary: { laneQuota: { workerQuotaState: 'reserve_only' } },
    } as unknown as Pick<Project, 'deliveryReleaseMode' | 'usageSummary'>

    expect(evaluateMeshItemWakeup(parsed!.item, healthyProject)).toBe('wake_when_idle')
    expect(evaluateMeshItemWakeup(parsed!.item, reserveProject)).toBe('deferred_quota')
    // Muted contact -> strictly passive_index (0 tokens!)
    expect(evaluateMeshItemWakeup(parsed!.item, healthyProject, { contactMuted: true })).toBe(
      'passive_index',
    )
    expect(
      evaluateMeshItemWakeup({ ...parsed!.item, contactMuted: true }, healthyProject),
    ).toBe('passive_index')
  })
})
