import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentBridgeClient } from '../src/client.ts'
import { parseCliArgs } from '../src/cli.ts'
import { HeartbeatManager } from '../src/heartbeat.ts'
import { McpStdioServer } from '../src/mcp-server.ts'
import { executeSignalAck } from '../src/sidecar/wait.ts'
import {
  BRIDGE_MCP_TOOL_COUNT,
  createBridgeTools,
  type BridgeToolDefinition,
} from '../src/tools.ts'
import {
  ContainerEmitSignalInputSchema,
  scrubPlatformSignal,
  scrubSignalPayload,
  scrubSignalText,
  type PlatformSignal,
} from '../src/tools-signals.ts'

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim()
        resolve(text ? (JSON.parse(text) as Record<string, unknown>) : {})
      } catch (err) {
        reject(err)
      }
    })
    req.on('error', reject)
  })
}

function createMcpHarness(tools: BridgeToolDefinition[]) {
  const input = new PassThrough()
  const output = new PassThrough()
  const server = new McpStdioServer({ tools, input, output })
  const pending = new Map<number, (msg: Record<string, unknown>) => void>()
  let buffer = ''
  let nextId = 1

  output.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8')
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.trim()) continue
      const parsed = JSON.parse(line) as Record<string, unknown>
      if (typeof parsed.id === 'number') {
        const resolve = pending.get(parsed.id)
        if (resolve) {
          pending.delete(parsed.id)
          resolve(parsed)
        }
      }
    }
  })
  void server.start()

  const request = (method: string, params?: Record<string, unknown>) => {
    const id = nextId++
    return new Promise<Record<string, unknown>>((resolve) => {
      pending.set(id, resolve)
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  return {
    request,
    async callTool(name: string, args: Record<string, unknown>) {
      const res = await request('tools/call', { name, arguments: args })
      const result = res.result as
        | { content: Array<{ type: string; text: string }>; isError?: boolean }
        | undefined
      if (!result) {
        throw new Error(`Unexpected MCP response: ${JSON.stringify(res)}`)
      }
      const text = result.content[0]?.text ?? ''
      if (result.isError) {
        throw new Error(text)
      }
      return JSON.parse(text) as Record<string, unknown>
    },
    close() {
      input.end()
    },
  }
}

function makeSignal(overrides: Partial<PlatformSignal> = {}): PlatformSignal {
  const now = new Date().toISOString()
  return {
    seq: 1,
    id: 'sig_000000000001',
    topic: 'agent.custom',
    severity: 'high',
    status: 'pending',
    source: 'agent_mcp',
    projectId: 'prj_test',
    threadId: null,
    subject: null,
    actorRole: 'agent',
    actorId: 'bridge-test-agent',
    title: 'Test signal',
    summary: 'Signal summary',
    payload: {},
    untrustedTelemetry: true,
    scrubApplied: false,
    idempotencyKey: null,
    ackedBy: null,
    ackedAt: null,
    resolvedBy: null,
    resolvedAt: null,
    ackNote: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

describe('Signal Bus v1 MCP Tool (`container_emit_signal`) & AgentBridgeClient Signal Endpoints', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('validates ContainerEmitSignalInputSchema and scrubs secrets/tokens/DSNs/PEM/JWT/forbidden keys', () => {
    // Valid canonical & extensible dot-delimited topics
    expect(
      ContainerEmitSignalInputSchema.safeParse({
        topic: 'ops.supply_alert',
        title: 'Supply latency elevated',
        summary: 'P95 > 4s on prod-line-1',
        severity: 'critical',
      }).success,
    ).toBe(true)

    expect(
      ContainerEmitSignalInputSchema.safeParse({
        topic: 'billing.quota.warning',
        title: 'Quota low',
        summary: 'Remaining balance under threshold',
      }).success,
    ).toBe(true)

    // Invalid topics rejected
    for (const badTopic of ['INVALID', 'singleword', 'a.b.c.d.e', 'has space.topic', '1bad.topic']) {
      expect(
        ContainerEmitSignalInputSchema.safeParse({
          topic: badTopic,
          title: 'x',
          summary: 'y',
        }).success,
      ).toBe(false)
    }

    // Secret scrubbing text checks
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEifQ.signature12345678'
    const pem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n-----END PRIVATE KEY-----'
    const dirty = [
      'key sk-proj1234567890abcdef',
      'bridge ar_brg_liveSecretToken999',
      'store art_telemetryToken1234',
      'gh ghp_abcdefghijklmnopqrstuvwxyz1234',
      `jwt ${jwt}`,
      'hdr Bearer superSecretBearer999 and Basic dXNlcjpwYXNzMTIzNA==',
      'dsn postgres://admin:superpass@db.internal:5432/prod',
      `pem ${pem}`,
      'explicit my_runtime_secret_value',
    ].join(' | ')

    const cleaned = scrubSignalText(dirty, ['my_runtime_secret_value'])
    expect(cleaned).not.toContain('sk-proj1234567890abcdef')
    expect(cleaned).not.toContain('ar_brg_liveSecretToken999')
    expect(cleaned).not.toContain('art_telemetryToken1234')
    expect(cleaned).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz1234')
    expect(cleaned).not.toContain(jwt)
    expect(cleaned).not.toContain('superSecretBearer999')
    expect(cleaned).not.toContain('dXNlcjpwYXNzMTIzNA==')
    expect(cleaned).not.toContain('superpass')
    expect(cleaned).not.toContain('BEGIN PRIVATE KEY')
    expect(cleaned).not.toContain('my_runtime_secret_value')
    expect(cleaned).toContain('[REDACTED]')
    expect(cleaned).toContain('[REDACTED_DSN]')
    expect(cleaned).toContain('[REDACTED_PRIVATE_KEY]')

    // Forbidden secret keys dropped from payload while preserving safe metadata
    const { payload, scrubApplied } = scrubSignalPayload(
      {
        safeField: 'latency=120ms',
        nested: {
          note: 'leaked sk-secret1234567890',
          apiKey: 'should-be-dropped',
          password: 'also-dropped',
        },
        authorization: 'Bearer hidden',
        token: 'ar_brg_should_not_appear',
      },
      [],
    )
    expect(scrubApplied).toBe(true)
    expect(payload).toEqual({
      safeField: 'latency=120ms',
      nested: { note: 'leaked [REDACTED]' },
    })

    // PlatformSignal scrubbing guarantees untrustedTelemetry=true
    const scrubbedSig = scrubPlatformSignal(
      makeSignal({
        title: 'Alert with sk-1234567890abcdef',
        summary: 'Use Bearer topSecretToken123',
        payload: { token: 'drop-me', info: 'ghp_1234567890abcdefghij' },
      }),
    )
    expect(scrubbedSig.untrustedTelemetry).toBe(true)
    expect(scrubbedSig.scrubApplied).toBe(true)
    expect(scrubbedSig.title).not.toContain('sk-1234567890abcdef')
    expect(scrubbedSig.summary).not.toContain('topSecretToken123')
    expect(scrubbedSig.payload).toEqual({ info: '[REDACTED]' })
  })

  it('registers container_emit_signal (tool #26), scrubs secrets before HTTP POST /api/bridge/v1/signals, and supports list/ack/stream/thread client calls', async () => {
    const receivedPosts: Array<{ path: string; auth: string; agentId: string; body: Record<string, unknown> }> = []
    const receivedQueries: string[] = []
    const receivedStreamHeaders: Array<{ url: string; lastEventId: string | undefined }> = []
    let nextSeq = 10

    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const auth = String(req.headers.authorization ?? '')
      const agentId = String(req.headers['x-agent-id'] ?? '')

      if (req.method === 'POST' && url.pathname === '/api/bridge/v1/signals') {
        const body = await readJsonBody(req)
        receivedPosts.push({ path: url.pathname, auth, agentId, body })
        const seq = nextSeq++
        const sig = makeSignal({
          seq,
          id: `sig_0000000000${seq}`,
          topic: String(body.topic),
          severity: (body.severity as PlatformSignal['severity']) ?? 'medium',
          source: (body.source as PlatformSignal['source']) ?? 'agent_mcp',
          projectId: (body.projectId as string | undefined) ?? null,
          threadId: (body.threadId as string | undefined) ?? null,
          actorRole: (body.actorRole as PlatformSignal['actorRole']) ?? 'agent',
          actorId: (body.actorId as string | undefined) ?? agentId,
          title: String(body.title),
          summary: String(body.summary),
          payload: (body.payload as Record<string, unknown>) ?? {},
          idempotencyKey: (body.idempotencyKey as string | undefined) ?? null,
          untrustedTelemetry: true,
        })
        res.writeHead(201, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, signal: sig, deduplicated: false }))
        return
      }

      if (req.method === 'GET' && url.pathname === '/api/bridge/v1/signals') {
        receivedQueries.push(url.search)
        const sig = makeSignal({ seq: 11, id: 'sig_list_11', topic: 'user.feedback', severity: 'high' })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ signals: [sig], lastSeq: 11, hasMore: false }))
        return
      }

      if (req.method === 'POST' && url.pathname === '/api/bridge/v1/signals/sig_list_11/ack') {
        const body = await readJsonBody(req)
        receivedPosts.push({ path: url.pathname, auth, agentId, body })
        const sig = makeSignal({
          seq: 11,
          id: 'sig_list_11',
          status: (body.status as 'acked' | 'resolved') ?? 'acked',
          ackedBy: String(body.actorId ?? agentId),
          ackedAt: new Date().toISOString(),
          ackNote: typeof body.note === 'string' ? body.note : null,
        })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, signal: sig, changed: true }))
        return
      }

      if (req.method === 'GET' && url.pathname === '/api/bridge/v1/signals/stream') {
        receivedStreamHeaders.push({
          url: req.url ?? '',
          lastEventId:
            typeof req.headers['last-event-id'] === 'string'
              ? req.headers['last-event-id']
              : undefined,
        })
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        })
        res.write(`event: server_hello\ndata: ${JSON.stringify({ channel: 'platform_signals', afterSeq: 11 })}\n\n`)
        res.write(': keepalive\n\n')
        const sig12 = makeSignal({ seq: 12, id: 'sig_sse_12', topic: 'owner.iteration_request', severity: 'critical' })
        res.write(`id: 12\nevent: platform_signal\ndata: ${JSON.stringify(sig12)}\n\n`)
        const sig12Acked = makeSignal({ ...sig12, status: 'acked' })
        res.write(`id: 12\nevent: platform_signal_updated\ndata: ${JSON.stringify(sig12Acked)}\n\n`)
        res.write(`event: server_restarting\ndata: ${JSON.stringify({ reason: 'deploy', retryMs: 250 })}\n\n`)
        res.end()
        return
      }

      if (req.method === 'POST' && url.pathname === '/api/container/v1/threads/thr_abc123/messages') {
        const body = await readJsonBody(req)
        receivedPosts.push({ path: url.pathname, auth, agentId, body })
        res.writeHead(201, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, thread: { id: 'thr_abc123' }, message: { id: 'tmg_1', body: body.body } }))
        return
      }

      res.writeHead(404)
      res.end('not found')
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const addr = server.address() as AddressInfo
    const baseUrl = `http://127.0.0.1:${addr.port}`
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-bridge-sig-mcp-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const token = 'ar_brg_super_secret_bridge_token_42'
    const client = new AgentBridgeClient({
      baseUrl,
      token,
      agentId: 'signal-mcp-agent',
    })
    const tools = createBridgeTools({
      client,
      heartbeats: new HeartbeatManager(client),
      workDir,
    })

    expect(tools).toHaveLength(BRIDGE_MCP_TOOL_COUNT)
    expect(BRIDGE_MCP_TOOL_COUNT).toBeGreaterThanOrEqual(59)

    const mcp = createMcpHarness(tools)
    cleanups.push(() => mcp.close())

    // 1. tools/list exposes container_emit_signal schema
    const listRes = await mcp.request('tools/list')
    const listedTools = (
      listRes.result as { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> }
    ).tools
    const emitTool = listedTools.find((t) => t.name === 'container_emit_signal')
    expect(emitTool).toBeTruthy()
    expect(Object.keys((emitTool!.inputSchema.properties ?? {}) as Record<string, unknown>)).toEqual(
      expect.arrayContaining([
        'topic',
        'title',
        'summary',
        'severity',
        'projectId',
        'threadId',
        'subject',
        'payload',
        'idempotencyKey',
      ]),
    )

    // 2. Call container_emit_signal with embedded secrets -> scrubbed BEFORE POST /api/bridge/v1/signals
    const emitRes = await mcp.callTool('container_emit_signal', {
      topic: 'ops.supply_alert',
      severity: 'critical',
      projectId: 'prj_prod1',
      title: `Upstream failure with ${token}`,
      summary: 'Key sk-live998877665544 failed on postgres://ops:pw123@db.local:5432/app',
      payload: {
        supplier: 'prod-line-1',
        token: 'should-be-stripped',
        apiKey: 'sk-also-stripped',
        detail: 'Bearer leaked_header_value_xyz',
      },
      idempotencyKey: 'ops-alert-001',
    })

    expect(emitRes.ok).toBe(true)
    const sent = receivedPosts[0]!
    expect(sent.path).toBe('/api/bridge/v1/signals')
    expect(sent.auth).toBe(`Bearer ${token}`)
    expect(sent.agentId).toBe('signal-mcp-agent')
    expect(sent.body.source).toBe('agent_mcp')
    expect(sent.body.actorRole).toBe('agent')
    expect(sent.body.idempotencyKey).toBe('ops-alert-001')
    expect(String(sent.body.title)).not.toContain(token)
    expect(String(sent.body.summary)).not.toContain('sk-live998877665544')
    expect(String(sent.body.summary)).not.toContain('pw123')
    expect(sent.body.payload).toEqual({
      supplier: 'prod-line-1',
      detail: 'Bearer [REDACTED]',
    })

    // 3. Invalid topic via MCP returns tool error
    await expect(
      mcp.callTool('container_emit_signal', {
        topic: 'INVALID TOPIC',
        title: 'Bad',
        summary: 'Should fail validation',
      }),
    ).rejects.toThrow()

    // 4. listSignals query params
    const listed = await client.listSignals({
      afterSeq: 5,
      topics: ['user.feedback', 'ops.supply_alert'],
      status: ['pending'],
      severity: ['high', 'critical'],
      projectId: 'prj_prod1',
      limit: 20,
    })
    expect(listed.signals).toHaveLength(1)
    expect(listed.lastSeq).toBe(11)
    expect(receivedQueries[0]).toContain('afterSeq=5')
    expect(receivedQueries[0]).toContain('topics=user.feedback%2Cops.supply_alert')
    expect(receivedQueries[0]).toContain('status=pending')
    expect(receivedQueries[0]).toContain('severity=high%2Ccritical')
    expect(receivedQueries[0]).toContain('projectId=prj_prod1')
    expect(receivedQueries[0]).toContain('limit=20')

    // 5. ackSignal + signal-ack CLI helper
    const parsedAck = parseCliArgs(
      ['signal-ack', 'sig_list_11', '--status', 'resolved', '--note', 'triaged'],
      { AR_BRIDGE_URL: baseUrl, AR_BRIDGE_TOKEN: token, AR_AGENT_ID: 'triage-bot' },
    )
    expect(parsedAck.mode).toBe('signal-ack')
    if (parsedAck.mode === 'signal-ack') {
      const ackRes = await executeSignalAck(parsedAck.config)
      expect(ackRes.ok).toBe(true)
      expect(ackRes.changed).toBe(true)
      expect(ackRes.signal.status).toBe('resolved')
      expect(ackRes.signal.ackNote).toBe('triaged')
    }

    // 6. streamSignals sends Last-Event-ID & handles hello / platform_signal / updated / server_restarting
    const receivedLive: PlatformSignal[] = []
    const receivedUpdates: PlatformSignal[] = []
    const hellos: Record<string, unknown>[] = []
    const restarts: Array<{ reason: string; retryMs: number }> = []

    await client.streamSignals({
      afterSeq: 11,
      topics: ['owner.iteration_request'],
      onServerHello: (info) => {
        hellos.push(info)
      },
      onSignal: (sig) => {
        receivedLive.push(sig)
      },
      onSignalUpdated: (sig) => {
        receivedUpdates.push(sig)
      },
      onServerRestarting: (info) => {
        restarts.push(info)
      },
    })
    expect(receivedStreamHeaders[0]?.lastEventId).toBe('11')
    expect(receivedStreamHeaders[0]?.url).toContain('afterSeq=11')
    expect(receivedStreamHeaders[0]?.url).toContain('topics=owner.iteration_request')
    expect(hellos).toHaveLength(1)
    expect(receivedLive.map((s) => s.id)).toEqual(['sig_sse_12'])
    expect(receivedUpdates[0]?.status).toBe('acked')
    expect(restarts).toEqual([{ reason: 'deploy', retryMs: 250 }])

    // 7. postThreadMessage posts to /api/container/v1/threads/:id/messages
    const threadRes = await client.postThreadMessage('thr_abc123', {
      body: 'Thanks, we shipped the fix!',
      authorRole: 'platform_agent',
      threadStatus: 'awaiting_user',
    })
    expect(threadRes.ok).toBe(true)
    const threadPost = receivedPosts.find((p) => p.path === '/api/container/v1/threads/thr_abc123/messages')
    expect(threadPost?.body).toMatchObject({
      body: 'Thanks, we shipped the fix!',
      authorRole: 'platform_agent',
      threadStatus: 'awaiting_user',
    })
  })
})
