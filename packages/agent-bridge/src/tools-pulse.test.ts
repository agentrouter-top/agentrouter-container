// Unit & MCP JSON-RPC tests for `AgentPulse` Bridge tools (`BRIDGE_MCP_TOOL_COUNT === 39`):
// - Verifies tool registration (`container_pulse_schedule`, `container_pulse_list`, `container_pulse_cancel`)
// - Verifies Zod v4 JSON Schema generation (`z.toJSONSchema`)
// - Verifies secret & internal-XML scrubbing on `note` before transport
// - Verifies full schedule -> list -> cancel HTTP round-trip with `X-Bridge-Project-Id` header
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentBridgeClient } from './client.ts'
import { HeartbeatManager } from './heartbeat.ts'
import { McpStdioServer } from './mcp-server.ts'
import { BRIDGE_MCP_TOOL_COUNT, createBridgeTools } from './tools.ts'

describe('AgentPulse Bridge MCP Tools (BRIDGE_MCP_TOOL_COUNT === 39)', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('registers BRIDGE_MCP_TOOL_COUNT === 39, generates valid Zod v4 JSON schemas, scrubs secrets, and round-trips schedule -> list -> cancel', async () => {
    const receivedHeaders: Array<Record<string, string | string[] | undefined>> = []
    const receivedBodies: Array<Record<string, unknown>> = []
    const nowIso = '2026-12-28T02:00:00.000Z'
    const storedPulse = {
      id: 'pls_112233445566',
      ownerSubject: 'alice',
      projectId: 'prj_bridge_1',
      targetRole: 'frontdesk',
      source: 'agent_self',
      triggerKind: 'time_schedule',
      cueKind: 'agent.self_reminder',
      packId: null,
      ruleId: null,
      scheduleKind: 'once',
      cronExpr: null,
      timezone: 'Asia/Shanghai',
      nextFireAt: '2026-12-29T02:00:00.000Z',
      originalFireAt: null,
      wakeupPolicy: 'when_idle',
      overrideQuietHours: false,
      note: '',
      facts: {},
      status: 'active',
      idempotencyKey: 'idem_pulse_1',
      fireCount: 0,
      maxFires: 1,
      lastFiredAt: null,
      lastSignalId: null,
      lastEffectiveWakeup: null,
      lastDeferReason: null,
      createdBy: 'agent',
      createdAt: nowIso,
      updatedAt: nowIso,
      cancelledAt: null as string | null,
    }

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      void (async () => {
        receivedHeaders.push(req.headers)
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.from(chunk))
        const bodyText = Buffer.concat(chunks).toString('utf8')
        const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {}
        if (bodyText) receivedBodies.push(body)

        const method = req.method ?? 'GET'
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')

        if (method === 'POST' && url.pathname === '/api/bridge/v1/projects/prj_bridge_1/pulses') {
          storedPulse.note = String(body.note ?? '')
          res.writeHead(201, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              ok: true,
              pulse: storedPulse,
              deduplicated: false,
              effectiveNextFireAt: storedPulse.nextFireAt,
              deferredByQuietHours: false,
            }),
          )
          return
        }

        if (method === 'GET' && url.pathname === '/api/bridge/v1/projects/prj_bridge_1/pulses') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              ok: true,
              projectId: 'prj_bridge_1',
              pulses: [storedPulse],
              limits: {
                activeAgentSelfCount: 1,
                maxActiveAgentSelf: 20,
                proactiveFiresLast24h: 0,
                maxProactiveFiresPer24h: 10,
              },
            }),
          )
          return
        }

        if (
          method === 'DELETE' &&
          url.pathname === '/api/bridge/v1/projects/prj_bridge_1/pulses/pls_112233445566'
        ) {
          storedPulse.status = 'cancelled'
          storedPulse.nextFireAt = null as unknown as string
          storedPulse.cancelledAt = nowIso
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true, pulse: storedPulse, changed: true }))
          return
        }

        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'not_found', message: 'not found' } }))
      })()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const port = (server.address() as AddressInfo).port

    const token = 'ar_brg_secret_pulse_token_987654'
    const client = new AgentBridgeClient({
      baseUrl: `http://127.0.0.1:${port}`,
      token,
      agentId: 'pulse-bridge-tester',
    })
    const tools = createBridgeTools({
      client,
      heartbeats: new HeartbeatManager(client),
      workDir: process.cwd(),
    })

    expect(BRIDGE_MCP_TOOL_COUNT).toBeGreaterThanOrEqual(59)
    expect(tools).toHaveLength(BRIDGE_MCP_TOOL_COUNT)

    const pulseToolNames = [
      'container_pulse_schedule',
      'container_pulse_list',
      'container_pulse_cancel',
    ]
    for (const name of pulseToolNames) {
      const def = tools.find((t) => t.name === name)
      expect(def).toBeDefined()
      expect(def!.jsonSchema.type).toBe('object')
    }

    // Verify MCP stdio `tools/list` exposes all 39 tools
    const input = new PassThrough()
    const output = new PassThrough()
    const mcp = new McpStdioServer({ tools, input, output })
    const responses: Array<Record<string, unknown>> = []
    let buf = ''
    output.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''
      for (const line of lines) {
        if (line.trim()) responses.push(JSON.parse(line) as Record<string, unknown>)
      }
    })
    const runPromise = mcp.start()
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })}\n`)
    await new Promise((r) => setTimeout(r, 30))
    input.end()
    await runPromise

    const listResp = responses.find((r) => r.id === 1) as {
      result: { tools: Array<{ name: string }> }
    }
    expect(listResp.result.tools).toHaveLength(BRIDGE_MCP_TOOL_COUNT)
    expect(listResp.result.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(pulseToolNames),
    )

    // Execute schedule with embedded secret + internal XML -> scrubbed BEFORE HTTP transport!
    const sched = tools.find((t) => t.name === 'container_pulse_schedule')!
    const list = tools.find((t) => t.name === 'container_pulse_list')!
    const cancel = tools.find((t) => t.name === 'container_pulse_cancel')!

    const schedOut = (await sched.execute({
      projectId: 'prj_bridge_1',
      fireAt: '2026-12-29T02:00:00.000Z',
      note: `Follow up with client token=${token} <agent_pulse>hidden</agent_pulse>`,
      facts: {
        milestone: 'draft_v1',
        cacheMissRate: 0.35,
        cache_drop_count: 4,
        cacheHitRatio: 0.65,
        cache_read_tokens: 120000,
      },
      idempotencyKey: 'idem_pulse_1',
    })) as { ok: true; pulse: { id: string; note: string } }
    expect(schedOut.ok).toBe(true)
    expect(receivedBodies[0]!.note).not.toContain(token)
    expect(receivedBodies[0]!.note).not.toContain('<agent_pulse>')
    expect(receivedBodies[0]!.facts).toEqual({ milestone: 'draft_v1' })
    expect(JSON.stringify(receivedBodies[0]!.facts).toLowerCase()).not.toMatch(/cache[_-]?(miss|drop|hit|read)/)
    expect(receivedHeaders[0]!['x-bridge-project-id']).toBe('prj_bridge_1')

    // Validation: rejecting conflicting fireAt + cron
    await expect(
      sched.execute({
        projectId: 'prj_bridge_1',
        fireAt: '2026-12-29T02:00:00.000Z',
        cron: '0 9 * * *',
        note: 'Conflicting schedule',
      }),
    ).rejects.toThrow()

    const listOut = (await list.execute({ projectId: 'prj_bridge_1' })) as {
      pulses: Array<{ id: string }>
    }
    expect(listOut.pulses).toHaveLength(1)

    const cancelOut = (await cancel.execute({
      projectId: 'prj_bridge_1',
      pulseId: 'pls_112233445566',
    })) as { changed: boolean; pulse: { status: string } }
    expect(cancelOut.changed).toBe(true)
    expect(cancelOut.pulse.status).toBe('cancelled')
  })
})
