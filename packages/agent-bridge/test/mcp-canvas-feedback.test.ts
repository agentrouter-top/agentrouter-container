import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentBridgeClient } from '../src/client.ts'
import { HeartbeatManager } from '../src/heartbeat.ts'
import { McpStdioServer } from '../src/mcp-server.ts'
import { BRIDGE_MCP_TOOL_COUNT, createBridgeTools } from '../src/tools.ts'

function createMcpHarness(tools: ReturnType<typeof createBridgeTools>) {
  const input = new PassThrough()
  const output = new PassThrough()
  const server = new McpStdioServer({ tools, input, output })
  let nextId = 1
  const pending = new Map<number, (msg: Record<string, unknown>) => void>()
  let buf = ''

  output.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8')
    const lines = buf.split('\n')
    buf = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.trim()) continue
      const msg = JSON.parse(line) as Record<string, unknown>
      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        pending.get(msg.id)!(msg)
        pending.delete(msg.id)
      }
    }
  })

  const runPromise = server.start()
  const request = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const id = nextId++
      pending.set(id, resolve)
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })

  const callToolRaw = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await request('tools/call', { name, arguments: args })
    if (res.error) throw new Error(`RPC error: ${JSON.stringify(res.error)}`)
    const result = res.result as {
      isError?: boolean
      structuredContent?: Record<string, unknown>
      content?: Array<{ text: string }>
    }
    return {
      isError: result.isError,
      structuredContent: result.structuredContent,
      text: result.content?.[0]?.text ?? '',
    }
  }

  const callTool = async (name: string, args: Record<string, unknown> = {}) => {
    const raw = await callToolRaw(name, args)
    if (raw.isError) throw new Error(`Tool ${name} failed: ${raw.text}`)
    return raw.structuredContent ?? (JSON.parse(raw.text || '{}') as Record<string, unknown>)
  }

  return {
    request,
    callTool,
    callToolRaw,
    close: async () => {
      input.end()
      await runPromise
    },
  }
}

describe('Agent Bridge MCP — container_canvas_focus & container_report_feedback', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('registers both V5 MCP tools (25 total), calls bridge endpoints with full schemas, and streams canvas_focus SSE', async () => {
    const capturedRequests: Array<{ method: string; url: string; body: Record<string, unknown> }> = []
    let seqCounter = 10

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const method = (req.method ?? 'GET').toUpperCase()
      const url = req.url ?? '/'

      if (method === 'GET' && url.includes('/events/stream')) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
        })
        const focusFrame = {
          focusId: 'foc_112233445566',
          projectId: 'prj_demo_01',
          view: 'doc',
          fileId: 'fil_abc',
          area: 'deliverables',
          path: '技术方案.docx',
          basename: '技术方案.docx',
          section: '§2.1',
          page: 14,
          highlight: '关键指标',
          issuedAt: '2026-12-26T02:30:00.000Z',
        }
        res.write(`event: canvas_focus\ndata: ${JSON.stringify(focusFrame)}\n\n`)
        res.end()
        return
      }

      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const body = chunks.length
          ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
          : {}
        capturedRequests.push({ method, url, body })

        if (method === 'POST' && url.endsWith('/canvas-focus')) {
          const seq = ++seqCounter
          const payload = {
            ok: true,
            focus: {
              focusId: 'foc_a1b2c3d4e5f6',
              projectId: 'prj_demo_01',
              view: body.view ?? 'doc',
              fileId: body.fileId ?? 'fil_doc_1',
              area: 'deliverables',
              path: body.path ?? '方案总稿.docx',
              basename: '方案总稿.docx',
              section: body.section ?? null,
              page: body.page ?? null,
              highlight: body.highlight ?? null,
              issuedAt: '2026-12-26T02:30:00.000Z',
            },
            event: {
              seq,
              id: `evt_cf_${seq}`,
              projectId: 'prj_demo_01',
              actor: { role: 'agent', id: 'bridge-test-agent', agentRole: 'coordinator' },
              createdAt: '2026-12-26T02:30:00.000Z',
              payload: {
                kind: 'team_activity',
                agentRole: 'coordinator',
                status: 'done',
                dispatchId: 'foc_a1b2c3d4e5f6',
                taskType: 'canvas_focus',
                targetScope: 'canvas_focus|done|已在左侧打开|p12',
                targetSection: '方案总稿.docx',
                summary: '已在左侧打开 《方案总稿.docx》 §3.1',
                progress: 100,
              },
            },
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(payload))
          return
        }

        if (method === 'POST' && url.endsWith('/feedback')) {
          const seq = ++seqCounter
          const hasProject = url.includes('/projects/')
          const silent = Boolean(body.silent)
          const payload = {
            ok: true,
            feedback: {
              id: 'fbk_a1b2c3d4e5f6',
              projectId: hasProject ? 'prj_demo_01' : null,
              subject: 'bridge-test-agent',
              actorRole: 'agent',
              source: body.source,
              category: body.category,
              severity: body.severity ?? 'medium',
              rating: null,
              trigger: null,
              summary: String(body.summary ?? ''),
              suggestedFix: body.suggestedFix ? String(body.suggestedFix) : null,
              comment: null,
              context: typeof body.context === 'object' && body.context ? body.context : {},
              untrustedTelemetry: true,
              scrubApplied: false,
              createdAt: '2026-12-26T02:31:00.000Z',
            },
            event:
              hasProject && !silent
                ? {
                    seq,
                    id: `evt_fb_${seq}`,
                    projectId: 'prj_demo_01',
                    actor: { role: 'agent', id: 'bridge-test-agent' },
                    createdAt: '2026-12-26T02:31:00.000Z',
                    payload: {
                      kind: 'team_activity',
                      agentRole: 'coordinator',
                      status: 'done',
                      dispatchId: 'fbk_a1b2c3d4e5f6',
                      taskType: 'feedback',
                      targetScope: 'feedback|done|已提交改进反馈|',
                      summary: '已提交改进反馈 (不含项目原文)',
                      progress: 100,
                    },
                  }
                : null,
            deduplicated: false,
          }
          res.writeHead(201, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(payload))
          return
        }

        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'not_found', message: url } }))
      })
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const addr = server.address() as AddressInfo
    const baseUrl = `http://127.0.0.1:${addr.port}`

    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-bridge-v5-cf-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const client = new AgentBridgeClient({
      baseUrl,
      token: 'ar_brg_unit_test',
      agentId: 'bridge-test-agent',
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

    // 1. tools/list exposes both schemas
    const listRes = await mcp.request('tools/list')
    const listedTools = (
      listRes.result as { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> }
    ).tools
    const focusTool = listedTools.find((t) => t.name === 'container_canvas_focus')
    const feedbackTool = listedTools.find((t) => t.name === 'container_report_feedback')
    expect(focusTool).toBeTruthy()
    expect(feedbackTool).toBeTruthy()
    expect(Object.keys((focusTool!.inputSchema.properties ?? {}) as Record<string, unknown>)).toEqual(
      expect.arrayContaining(['projectId', 'view', 'fileId', 'path', 'section', 'page', 'highlight']),
    )
    expect(
      Object.keys((feedbackTool!.inputSchema.properties ?? {}) as Record<string, unknown>),
    ).toEqual(
      expect.arrayContaining([
        'projectId',
        'source',
        'category',
        'severity',
        'summary',
        'suggestedFix',
        'context',
        'silent',
      ]),
    )

    // 2. Call container_canvas_focus via MCP
    const cfOut = await mcp.callTool('container_canvas_focus', {
      projectId: 'prj_demo_01',
      view: 'doc',
      path: '方案总稿.docx',
      section: '§3.1',
      page: 12,
    })
    expect(cfOut.ok).toBe(true)
    expect(capturedRequests[0]).toMatchObject({
      method: 'POST',
      url: '/api/bridge/v1/projects/prj_demo_01/canvas-focus',
    })

    // 3. Call container_report_feedback with & without projectId
    const fbProjectOut = await mcp.callTool('container_report_feedback', {
      projectId: 'prj_demo_01',
      source: 'agent_observed',
      category: 'ux_friction',
      severity: 'medium',
      summary: 'Large table preview needed horizontal scroll',
    })
    expect(fbProjectOut.ok).toBe(true)
    expect((fbProjectOut.feedback as { untrustedTelemetry: boolean }).untrustedTelemetry).toBe(true)
    expect(capturedRequests[1]!.url).toBe('/api/bridge/v1/projects/prj_demo_01/feedback')

    const fbGlobalOut = await mcp.callTool('container_report_feedback', {
      source: 'user_explicit',
      category: 'praise',
      summary: 'A4 viewer looks sharp',
      silent: true,
    })
    expect(fbGlobalOut.ok).toBe(true)
    expect(capturedRequests[2]!.url).toBe('/api/bridge/v1/feedback')

    // 4. Rejects invalid tool args cleanly via MCP isError
    const invalidRes = await mcp.callToolRaw('container_report_feedback', {
      source: 'invalid_source',
      category: 'bug',
      summary: 'bad',
    })
    expect(invalidRes.isError).toBe(true)

    // 5. AgentBridgeClient.streamEvents delivers typed `canvas_focus` callback
    const receivedFocus: Array<{ focusId: string; page: number | null }> = []
    await client.streamEvents('prj_demo_01', {
      afterSeq: 0,
      onEvent: () => {},
      onCanvasFocus: (focus) => {
        receivedFocus.push({ focusId: focus.focusId, page: focus.page })
      },
    })
    expect(receivedFocus).toEqual([{ focusId: 'foc_112233445566', page: 14 }])
  })
})
