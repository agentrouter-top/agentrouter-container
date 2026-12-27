// Unit & MCP JSON-RPC tests for V5.1 `AgentEvents v2` ("Agent QQ") Bridge MCP tools
// (`BRIDGE_MCP_TOOL_COUNT === 44`):
//   - `container_im_contact_upsert`
//   - `container_im_contact_list`
//   - `container_im_send`
//   - `container_im_list_conversations`
//   - `container_im_read_messages`
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { computeDmConversationId } from '@agentrouter-top/container-protocol'
import { AgentBridgeClient } from './client.ts'
import { HeartbeatManager } from './heartbeat.ts'
import { McpStdioServer } from './mcp-server.ts'
import { BRIDGE_MCP_TOOL_COUNT, createBridgeTools } from './tools.ts'

describe('Agent QQ IM Bridge MCP Tools (BRIDGE_MCP_TOOL_COUNT === 44)', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('registers BRIDGE_MCP_TOOL_COUNT === 44, builds valid Zod v4 JSON schemas, scrubs secrets/XML, and round-trips all 5 IM tools over MCP JSON-RPC', async () => {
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
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              ok: true,
              contacts: [storedContact],
              ownerSelfContacts: [storedContact],
              agentSelfProfile: null,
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

    expect(BRIDGE_MCP_TOOL_COUNT).toBe(44)
    expect(tools).toHaveLength(BRIDGE_MCP_TOOL_COUNT)

    const expectedImToolNames = [
      'container_im_contact_upsert',
      'container_im_contact_list',
      'container_im_send',
      'container_im_list_conversations',
      'container_im_read_messages',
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
    expect(listResp.result.tools).toHaveLength(44)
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

    // 2. List contacts
    const listContactsTool = tools.find((t) => t.name === 'container_im_contact_list')!
    const listedContacts = (await listContactsTool.execute({ projectId })) as { contacts: unknown[] }
    expect(listedContacts.contacts).toHaveLength(1)

    // 3. Send message (scrubs secret & XML tag!)
    const sendTool = tools.find((t) => t.name === 'container_im_send')!
    const sent = (await sendTool.execute({
      projectId,
      toUri: contactUri,
      text: `报价已发 ${token} <im_sender_context>x</im_sender_context>`,
    })) as { ok: true; channel: string; conversationId: string }
    expect(sent.ok).toBe(true)
    expect(sent.channel).toBe('wechat')
    expect(sent.conversationId).toBe(convId)
    expect(String(receivedBodies[1]?.text)).not.toContain(token)
    expect(String(receivedBodies[1]?.text)).not.toContain('im_sender_context')

    // 4. List conversations & read messages
    const listConvsTool = tools.find((t) => t.name === 'container_im_list_conversations')!
    const convs = (await listConvsTool.execute({ projectId })) as { conversations: Array<{ conversationId: string }> }
    expect(convs.conversations[0]?.conversationId).toBe(convId)

    const readMsgsTool = tools.find((t) => t.name === 'container_im_read_messages')!
    const msgs = (await readMsgsTool.execute({ projectId, conversationId: convId })) as {
      messages: Array<{ id: string }>
    }
    expect(msgs.messages[0]?.id).toBe('sig_001122334455')
  })
})
