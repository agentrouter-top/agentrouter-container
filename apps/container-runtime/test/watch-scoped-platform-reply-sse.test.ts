import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentBridgeClient, AgentWatchDaemon, type RunnerTurnRequest, type WatchConfig } from '@agentrouter-top/agent-bridge'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import { startContainerRuntime } from '../server/index.ts'

async function createTestDatabase() {
  const externalUrl = process.env.TEST_DATABASE_URL?.trim()
  if (externalUrl) {
    const pool = createDatabasePool(externalUrl)
    await bootstrapSchema(pool)
    await pool.query(
      `TRUNCATE TABLE platform_thread_messages, platform_threads, platform_signals,
                      project_feedback, project_events, projects, container_config CASCADE`,
    )
    await pool.end()
    return { databaseUrl: externalUrl, close: async () => {} }
  }
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const portMatch = socketServer.getServerConn().match(/:(\d+)$/)
  if (!portMatch) throw new Error('Unexpected PGLiteSocketServer conn')
  return {
    databaseUrl: `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
      if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
      else process.env.PG_POOL_MAX = prevPoolMax
    },
  }
}

async function waitFor(pred: () => boolean, timeoutMs = 8_000): Promise<void> {
  const start = Date.now()
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timed out after ${timeoutMs}ms`)
    await new Promise((r) => setTimeout(r, 40))
  }
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

describe('Live Server E2E: Watch BRIDGE_TOKEN Scoped Reverse-SSE (#1586 + #184)', () => {
  it('delivers platform.agent_reply over scoped SSE to claimed project while keeping container-wide BRIDGE_TOKEN SSE 403', async () => {
    const db = await createTestDatabase()
    cleanups.push(() => db.close())
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-live-scoped-sse-st-'))
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-live-scoped-sse-wd-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const bridgeToken = 'brg_live_scoped_sse_tok'
    const operatorToken = 'op_live_scoped_sse_tok'
    const rt = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      AUTH_MODE: 'dev_header',
      BRIDGE_TOKEN: bridgeToken,
      OPERATOR_TOKEN: operatorToken,
      ADMIN_TOKEN: 'adm_live_scoped_sse_tok',
      SSE_POLL_INTERVAL_MS: '60000',
    })
    cleanups.push(() => rt.close())

    // 1. Container-wide unscoped BRIDGE_TOKEN SSE MUST remain 403 operator_forbidden
    const unscopedRes = await fetch(`${rt.baseUrl}/api/bridge/v1/signals/stream`, {
      headers: { Authorization: `Bearer ${bridgeToken}`, Accept: 'text/event-stream' },
    })
    expect(unscopedRes.status).toBe(403)
    expect(((await unscopedRes.json()) as { error: { code: string } }).error.code).toBe('operator_forbidden')

    // 2. Create projA & projB; claim projB under another agent so Watch only owns projA
    const createProj = async (subject: string, title: string) => {
      const r = await fetch(`${rt.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ title }),
      })
      expect(r.status).toBe(201)
      return ((await r.json()) as { project: { id: string } }).project.id
    }
    const projA = await createProj('cust_a', 'Tenant Alpha')
    const projB = await createProj('cust_b', 'Tenant Beta')

    const otherClient = new AgentBridgeClient({ baseUrl: rt.baseUrl, token: bridgeToken, agentId: 'other-agent' })
    await otherClient.claimProject(projB)

    // Seed initial customer event on projA so Watch claims & subscribes to projA
    const msgRes = await fetch(`${rt.baseUrl}/api/container/v1/projects/${projA}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_a' },
      body: JSON.stringify({ body: 'Hello from Alpha' }),
    })
    expect(msgRes.status).toBe(201)

    // 3. Start real AgentWatchDaemon with least-privilege BRIDGE_TOKEN
    const logs: string[] = []
    const turns: RunnerTurnRequest[] = []
    const daemon = new AgentWatchDaemon({
      config: {
        url: rt.baseUrl,
        token: bridgeToken,
        agentId: 'watch-alpha',
        workDir,
        runner: 'codex',
        mode: 'single',
        workspaceMode: 'cloud_mcp',
        pollIntervalMs: 500,
        leaseTtlSeconds: 120,
        maxConcurrentRuns: 2,
        runTimeoutMs: 30_000,
        agySkipPermissions: true,
        agyNoServer: true,
        useSse: true,
        smartStartupSeed: false,
        once: false,
      },
      logToStdout: false,
      onLog: (line) => logs.push(line),
      runnerExecutor: async (req) => {
        turns.push(req)
        return { exitCode: 0, conversationId: `conv_${req.project.id}`, durationMs: 10 }
      },
    })

    const startPromise = daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await startPromise
    })

    // Wait for initial turn + scoped reverse-SSE subscription on projA (ZERO fatal 403 stop!)
    await waitFor(
      () =>
        turns.length >= 1 &&
        daemon.isPlatformReplySseActive() &&
        logs.some((l) => l.includes('platform_reply_sse_project_subscribe') && l.includes(projA)),
    )
    expect(logs.some((l) => l.includes('platform_reply_sse_stop_fatal'))).toBe(false)

    // 4. Emit signals & Operator replies for BOTH projB (other agent) and projA (ours)
    const bridgeAlpha = new AgentBridgeClient({ baseUrl: rt.baseUrl, token: bridgeToken, agentId: 'watch-alpha' })
    const sigA = await bridgeAlpha.emitSignal({
      topic: 'agent.custom',
      projectId: projA,
      title: 'Need ops guidance on Alpha',
      summary: 'Alpha question',
    })
    const sigB = await otherClient.emitSignal({
      topic: 'agent.custom',
      projectId: projB,
      title: 'Need ops guidance on Beta',
      summary: 'Beta secret question',
    })

    for (const [sigId, text] of [
      [sigB.signal.id, 'TOP_SECRET_BETA_REPLY'],
      [sigA.signal.id, 'APPROVED_ALPHA_GUIDANCE_1586'],
    ] as const) {
      const rep = await fetch(`${rt.baseUrl}/api/bridge/v1/signals/${sigId}/reply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Operator-Token': operatorToken,
        },
        body: JSON.stringify({
          message: text,
          audience: 'agent_only',
          notifyCustomer: 'when_idle',
          expectAgentReply: false,
          maxAutoHops: 2,
        }),
      })
      expect(rep.status).toBe(201)
    }

    // 5. Watch receives Alpha's reply over scoped SSE & NEVER receives Beta's secret reply!
    await waitFor(() =>
      turns.some((t) => t.project.id === projA && t.promptText.includes('APPROVED_ALPHA_GUIDANCE_1586')),
    )
    expect(turns.some((t) => t.promptText.includes('TOP_SECRET_BETA_REPLY'))).toBe(false)
    expect(logs.some((l) => l.includes('platform_reply_sse_stop_fatal'))).toBe(false)

    // 6. Complete bidirectional A2A thread round-trip under least-privilege BRIDGE_TOKEN (#1599 #4)
    const threadsRes = await bridgeAlpha.listProjectPlatformThreads(projA)
    expect(threadsRes.threads.length).toBeGreaterThanOrEqual(1)
    const threadId = threadsRes.threads[0]!.id
    const detailRes = await bridgeAlpha.readProjectPlatformThread(projA, threadId)
    expect(detailRes.messages.some((m) => m.body.includes('APPROVED_ALPHA_GUIDANCE_1586'))).toBe(true)
    const agentReply = await bridgeAlpha.replyProjectPlatformThread(projA, threadId, {
      message: 'Acknowledged under least-privilege BRIDGE_TOKEN',
    })
    expect(agentReply.ok).toBe(true)
    expect(agentReply.message.body).toContain('BRIDGE_TOKEN')
  })
})
